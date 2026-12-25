// 单元测试：路由解析、HTML 链接重写、静态资源转发、鉴权/Range 头、debug 模式、CORS 与错误兜底。
// 全部 mock 全局 fetch 与 env.ASSETS，不产生任何出站网络请求。
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import worker, { resolveTarget, rewriteHtml, rewriteUrls } from '../public/_worker.js';

const realFetch = globalThis.fetch;
let calls = [];

// 替换全局 fetch：记录调用参数，按注入的 handler 返回响应
function mockFetch(handler) {
  globalThis.fetch = async (target, init) => {
    calls.push({ target, init });
    return handler(target, init);
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
});

// 默认 env：ASSETS 恒 404，等价于输出目录里没有命中任何静态文件
function makeEnv(overrides = {}) {
  return {
    ASSETS: { fetch: async () => new Response('no asset', { status: 404 }) },
    ...overrides,
  };
}

// 构造指向 pages.dev 入口的请求
const req = (path, init) => new Request('https://gh-proxy.pages.dev' + path, init);

test('根路径返回用法提示与 CORS，且不发起上游请求', async () => {
  const res = await worker.fetch(req('/'), makeEnv());
  assert.equal(res.status, 200);
  assert.match(await res.text(), /GitHub Proxy OK/);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.equal(calls.length, 0);
});

test('静态资源命中时直接返回，不进代理', async () => {
  const env = makeEnv({ ASSETS: { fetch: async () => new Response('robots-body', { status: 200 }) } });
  const res = await worker.fetch(req('/robots.txt'), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'robots-body');
  assert.equal(calls.length, 0);
});

test('静态资源未命中（404）时继续走代理', async () => {
  mockFetch(() => new Response('upstream'));
  const res = await worker.fetch(req('/torvalds/linux'), makeEnv());
  assert.equal(res.status, 200);
  assert.equal(calls[0].target, 'https://github.com/torvalds/linux');
});

test('整链代理保留查询串', async () => {
  mockFetch(() => new Response('zip'));
  await worker.fetch(req('/https://github.com/owner/repo/releases/download/v1/a.zip?foo=1'), makeEnv());
  assert.equal(calls[0].target, 'https://github.com/owner/repo/releases/download/v1/a.zip?foo=1');
});

test('编码整链先解码再转发', async () => {
  mockFetch(() => new Response('md'));
  await worker.fetch(req('/https%3A%2F%2Fraw.githubusercontent.com%2Fo%2Fr%2Fmain%2Ff.md'), makeEnv());
  assert.equal(calls[0].target, 'https://raw.githubusercontent.com/o/r/main/f.md');
});

test('/api/* 命名空间映射到 api.github.com', async () => {
  mockFetch(() => new Response('{}'));
  await worker.fetch(req('/api/repos/owner/repo/releases/latest'), makeEnv());
  assert.equal(calls[0].target, 'https://api.github.com/repos/owner/repo/releases/latest');
});

test('/repos/* 旧别名仍映射到 api.github.com', async () => {
  mockFetch(() => new Response('{}'));
  await worker.fetch(req('/repos/owner/repo'), makeEnv());
  assert.equal(calls[0].target, 'https://api.github.com/repos/owner/repo');
});

test('白名单域名按路径首段直连', async () => {
  mockFetch(() => new Response('raw'));
  await worker.fetch(req('/raw.githubusercontent.com/o/r/main/README.md'), makeEnv());
  assert.equal(calls[0].target, 'https://raw.githubusercontent.com/o/r/main/README.md');
});

test('EXTRA_HOSTS 环境变量可扩展白名单', async () => {
  mockFetch(() => new Response('pkg'));

  // 未配置时首段不是白名单，兜底到 github.com
  await worker.fetch(req('/registry.npmjs.org/lodash'), makeEnv());
  assert.equal(calls[0].target, 'https://github.com/registry.npmjs.org/lodash');

  // 配置后（含逗号分隔与空白）直连该域名
  await worker.fetch(req('/registry.npmjs.org/lodash'), makeEnv({ EXTRA_HOSTS: ' registry.npmjs.org , example.com ' }));
  assert.equal(calls[1].target, 'https://registry.npmjs.org/lodash');
});

test('GITHUB_TOKEN 写入 Authorization，未配置时不带该头', async () => {
  mockFetch(() => new Response('{}'));

  await worker.fetch(req('/api/rate_limit'), makeEnv({ GITHUB_TOKEN: 'secret-token' }));
  assert.equal(calls[0].init.headers.get('authorization'), 'Bearer secret-token');

  await worker.fetch(req('/api/rate_limit'), makeEnv());
  assert.equal(calls[1].init.headers.get('authorization'), null);
});

test('Range 请求头透传，支持断点续传', async () => {
  mockFetch(() => new Response('partial', { status: 206 }));
  const res = await worker.fetch(
    req('/https://github.com/owner/repo/releases/download/v1/big.zip', { headers: { Range: 'bytes=0-99' } }),
    makeEnv()
  );
  assert.equal(calls[0].init.headers.get('range'), 'bytes=0-99');
  assert.equal(res.status, 206);
});

test('debug=1 只返回状态与耗时 JSON，且强制 GET', async () => {
  mockFetch(() => new Response('big-body'));
  const res = await worker.fetch(req('/https://github.com/a/b?debug=1'), makeEnv());
  const json = await res.json();
  assert.equal(json.route, 'full-chain');
  assert.equal(json.target, 'https://github.com/a/b?debug=1');
  assert.equal(json.status, 200);
  assert.equal(typeof json.ms, 'number');
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(calls[0].init.method, 'GET');
});

test('剥离传输头、保留业务头并合并 CORS', async () => {
  mockFetch(
    () =>
      new Response('body', {
        status: 206,
        headers: {
          'content-length': '4',
          'content-encoding': 'gzip',
          'content-range': 'bytes 0-3/10',
          'x-github': 'yes',
        },
      })
  );
  const res = await worker.fetch(req('/https://github.com/a/b'), makeEnv());
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-length'), null);
  assert.equal(res.headers.get('content-encoding'), null);
  assert.equal(res.headers.get('content-range'), 'bytes 0-3/10');
  assert.equal(res.headers.get('x-github'), 'yes');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('上游抛错返回 502 与错误文案', async () => {
  mockFetch(() => {
    throw new Error('boom');
  });
  const res = await worker.fetch(req('/https://github.com/a/b'), makeEnv());
  assert.equal(res.status, 502);
  assert.match(await res.text(), /Upstream error: boom/);
});

test('OPTIONS 预检返回 CORS 头', async () => {
  const res = await worker.fetch(req('/', { method: 'OPTIONS' }), makeEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
  assert.equal(calls.length, 0);
});

test('resolveTarget：根路径返回 root 分支且 target 为 null', () => {
  const r = resolveTarget(new URL('https://x.pages.dev/'));
  assert.equal(r.route, 'root');
  assert.equal(r.target, null);
});

test('resolveTarget：白名单命中、API 命名空间与 github.com 兜底', () => {
  assert.deepEqual(resolveTarget(new URL('https://x.pages.dev/api.github.com/x')), {
    route: 'whitelist',
    target: 'https://api.github.com/x',
  });
  assert.deepEqual(resolveTarget(new URL('https://x.pages.dev/api/graphql')), {
    route: 'api',
    target: 'https://api.github.com/graphql',
  });
  assert.deepEqual(resolveTarget(new URL('https://x.pages.dev/torvalds/linux')), {
    route: 'github-fallback',
    target: 'https://github.com/torvalds/linux',
  });
  // /api 前缀按边界匹配，/apiary 之类不应被吞进 API 命名空间
  assert.deepEqual(resolveTarget(new URL('https://x.pages.dev/apiary')), {
    route: 'github-fallback',
    target: 'https://github.com/apiary',
  });
});

test('X-Proxy-Route 响应头标示路由分支（区分直连与代理）', async () => {
  mockFetch(() => new Response('x'));

  const fallback = await worker.fetch(req('/torvalds/linux'), makeEnv());
  assert.equal(fallback.headers.get('x-proxy-route'), 'github-fallback');

  const chain = await worker.fetch(req('/https://github.com/a/b'), makeEnv());
  assert.equal(chain.headers.get('x-proxy-route'), 'full-chain');

  const root = await worker.fetch(req('/'), makeEnv());
  assert.equal(root.headers.get('x-proxy-route'), 'root');

  const asset = await worker.fetch(
    req('/robots.txt'),
    makeEnv({ ASSETS: { fetch: async () => new Response('r', { status: 200 }) } })
  );
  assert.equal(asset.headers.get('x-proxy-route'), 'asset');

  // 上游异常时也标示分支，便于判断是路由问题还是网络问题
  mockFetch(() => {
    throw new Error('down');
  });
  const err = await worker.fetch(req('/api/rate_limit'), makeEnv());
  assert.equal(err.status, 502);
  assert.equal(err.headers.get('x-proxy-route'), 'api');
});

test('debug=1 返回 JSON 且含 route 分支与诊断字段', async () => {
  mockFetch(() => new Response('x'));
  const res = await worker.fetch(req('/raw.githubusercontent.com/o/r/main/f.md?debug=1'), makeEnv());
  const json = await res.json();
  assert.equal(json.route, 'whitelist');
  assert.equal(json.target, 'https://raw.githubusercontent.com/o/r/main/f.md?debug=1');
  assert.equal(json.status, 200);
  assert.equal(typeof json.ms, 'number');
  assert.equal(json.token, false);
  assert.equal(json.range, null);
  assert.equal(res.headers.get('x-proxy-route'), 'whitelist');
});

test('debug=1 命中静态资源时返回 asset 分支 JSON', async () => {
  const env = makeEnv({ ASSETS: { fetch: async () => new Response('robots', { status: 200 }) } });
  const res = await worker.fetch(req('/robots.txt?debug=1'), env);
  const json = await res.json();
  assert.equal(json.route, 'asset');
  assert.equal(json.status, 200);
});

test('debug=1 根路径返回 root 分支 JSON', async () => {
  const res = await worker.fetch(req('/?debug=1'), makeEnv());
  const json = await res.json();
  assert.equal(json.route, 'root');
  assert.match(json.hint, /GitHub Proxy OK/);
});

test('debug=1 且配置 GITHUB_TOKEN 时 token 字段为 true', async () => {
  mockFetch(() => new Response('{}'));
  const res = await worker.fetch(req('/api/rate_limit?debug=1'), makeEnv({ GITHUB_TOKEN: 'tk' }));
  const json = await res.json();
  assert.equal(json.route, 'api');
  assert.equal(json.token, true);
  assert.equal(calls[0].init.headers.get('authorization'), 'Bearer tk');
});

// ——— HTML 链接/资源重写 ———

test('rewriteUrls：绝对与协议相对链接改写为代理根相对路径', () => {
  const html =
    '<a href="https://github.com/a/b">repo</a>' +
    '<script src="https://github.githubassets.com/assets/app.js"></script>' +
    '<img srcset="//avatars.githubusercontent.com/u/1 1x, https://avatars.githubusercontent.com/u/2 2x">' +
    '<a href="https://api.github.com/repos/a/b">api</a>' +
    '<a href="//gist.github.com/x">gist</a>' +
    '<a href="http://raw.githubusercontent.com/o/r/main/f.md">raw</a>';
  const out = rewriteUrls(html);
  // github.com 落到根路径，其余域名作路径首段（与 resolveTarget 的路由对偶）
  assert.match(out, /href="\/a\/b"/);
  assert.match(out, /src="\/github\.githubassets\.com\/assets\/app\.js"/);
  assert.match(out, /srcset="\/avatars\.githubusercontent\.com\/u\/1 1x/);
  assert.match(out, /, \/avatars\.githubusercontent\.com\/u\/2 2x/); // srcset 里的每个 URL 都应被改写
  assert.match(out, /href="\/api\/repos\/a\/b"/);
  assert.match(out, /href="\/gist\.github\.com\/x"/);
  assert.match(out, /href="\/raw\.githubusercontent\.com\/o\/r\/main\/f\.md"/);
  // 改写结果不含写死的源，也不残留 github 绝对地址
  assert.doesNotMatch(out, /gh-proxy\.pages\.dev/);
  assert.doesNotMatch(out, /https:\/\/github\.com|https:\/\/api\.github\.com|\/\/github\.githubassets\.com/);
});

test('rewriteUrls：裸域名与根斜杠补上域名路径，相似域名与第三方域名不误伤', () => {
  const out = rewriteUrls(
    '<a href="https://github.com">home</a>' +
      '<a href="https://github.com/">logo</a>' +
      '<a href="https://github.com/?tab=repositories">tabs</a>' +
      '<a href="https://github.com.cnpmjs.org/x">mirror</a>' +
      '<a href="https://example.com/x">other</a>'
  );
  // 无路径时不能落 `/`（那是用法提示页，点 GitHub 主页会看到用法提示），要落白名单直连格式
  assert.match(out, /href="\/github\.com"/);
  assert.match(out, /href="\/github\.com\/"/);
  assert.match(out, /href="\/github\.com\/\?tab=repositories"/);
  assert.match(out, /href="https:\/\/github\.com\.cnpmjs\.org\/x"/); // 相似域名不动
  assert.match(out, /href="https:\/\/example\.com\/x"/); // 不在名单内的域名不动
  // 改写结果必须能被路由接住（互为逆运算）：裸域名 → whitelist → https://github.com
  for (const p of ['/github.com', '/github.com/', '/github.com/?tab=repositories']) {
    const r = resolveTarget(new URL('https://x.pages.dev' + p));
    assert.equal(r.route, 'whitelist');
    assert.match(r.target, /^https:\/\/github\.com(\/|\?|$)/);
  }
});

test('rewriteHtml：删除内联 CSP meta 标签且属性顺序无关', () => {
  const a = rewriteHtml('<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"></head>');
  const b = rewriteHtml('<head><meta content="default-src \'none\'" http-equiv="content-security-policy" /></head>');
  assert.doesNotMatch(a, /content-security-policy/i);
  assert.doesNotMatch(b, /content-security-policy/i);
  // 非 CSP 的 meta 保留
  assert.match(rewriteHtml('<meta charset="utf-8">'), /charset="utf-8"/);
});

test('rewriteHtml：根相对 href="/" 补域名前缀（GitHub 页头 logo 就是这种）', () => {
  const html =
    '<a href="/" aria-label="Homepage">logo</a>' +
    '<a href="/?tab=repositories">tabs</a>' +
    '<a href="/#anchor">anchor</a>' +
    "<form action='/'>form</form>" +
    '<a href="/torvalds/linux">repo</a>' + // 非根相对：本就能被 github-fallback 接住，不动
    '<script>var u = "/"; el.href = "/";</script>'; // script 内的字面量：不能当标签属性改写
  const out = rewriteHtml(html);
  assert.match(out, /href="\/github\.com\/"/); // 根路径不能落 `/`（那是用法提示页）
  assert.match(out, /href="\/github\.com\/\?tab=repositories"/);
  assert.match(out, /href="\/github\.com\/#anchor"/);
  assert.match(out, /action='\/github\.com\/'/);
  assert.match(out, /href="\/torvalds\/linux"/); // 非根相对保持原样
  assert.match(out, /var u = "\/";/); // script 段原样保留
  assert.match(out, /el\.href = "\/";/);
});

test('rewriteHtml：根相对前缀跟上游主机名走，非名单主机保持原样', () => {
  const hosts = ['github.com', 'gist.github.com'];
  const page = '<a href="/">home</a>';
  assert.match(rewriteHtml(page, hosts, 'github.com'), /href="\/github\.com\/"/);
  assert.match(rewriteHtml(page, hosts, 'GITHUB.COM'), /href="\/github\.com\/"/); // 主机名大小写不敏感
  assert.match(rewriteHtml(page, hosts, 'gist.github.com'), /href="\/gist\.github\.com\/"/);
  // 不在改写名单的主机（如用户 Pages）：改写了路由也接不住，保持原样
  assert.match(rewriteHtml(page, hosts, 'user.github.io'), /href="\/"/);
});

test('rewriteHtml：gist 等非 github.com 域名的非根根相对链接补域名前缀，且不二次加前缀', () => {
  const hosts = ['github.com', 'gist.github.com'];
  const html =
    '<a href="/user/id">gist</a>' + // 根相对 → 补 /gist.github.com
    '<a href="https://gist.github.com/user/id">abs</a>' + // 绝对 → 同样落到 /gist.github.com（顺序保证不重复前缀）
    '<a href="//gist.github.com/z">proto</a>' + // 协议相对归 rewriteUrls
    '<img src="/assets/a.png" srcset="/u/1 1x, /u/2 2x">' + // 资源属性与 srcset 逐个 URL
    '<a href="/torvalds/linux">repo</a>'; // gist 页面上这同样是根相对 → 也补 /gist.github.com（打对主机）
  const out = rewriteHtml(html, hosts, 'gist.github.com');
  assert.match(out, /href="\/gist\.github\.com\/user\/id"/);
  assert.doesNotMatch(out, /gist\.github\.com\/gist\.github\.com/); // 绝对改写的产物不再被二次加前缀
  assert.match(out, /href="\/gist\.github\.com\/z"/);
  assert.match(out, /src="\/gist\.github\.com\/assets\/a\.png"/);
  assert.match(out, /srcset="\/gist\.github\.com\/u\/1 1x, \/gist\.github\.com\/u\/2 2x"/); // 描述符与分隔保留
  assert.match(out, /href="\/gist\.github\.com\/torvalds\/linux"/);

  // github.com 页面：除根路径外一律原样（它的命名空间就是根路径）
  const gh = rewriteHtml('<a href="/a/b">x</a><a href="/">home</a>', hosts, 'github.com');
  assert.match(gh, /href="\/a\/b"/);
  assert.match(gh, /href="\/github\.com\/"/);
  // 协议相对外部域名不被当成根相对（// 开头交给 rewriteUrls，不在名单则原样）
  assert.match(rewriteHtml('<a href="//evil.example/x">e</a>', hosts, 'github.com'), /href="\/\/evil\.example\/x"/);
  // 文本节点（代码示例）与 script 段不碰
  const code = rewriteHtml('<code>href="/sample"</code><script>var u = "/sample";</script>', hosts, 'gist.github.com');
  assert.match(code, /<code>href="\/sample"<\/code>/);
  assert.match(code, /var u = "\/sample";/);
});

test('HTML 响应重写绝对链接并剥离 CSP/etag，带 X-Proxy-Rewrite 标示', async () => {
  mockFetch(
    () =>
      new Response('<html><a href="https://github.com/a/b">x</a><script src="https://github.githubassets.com/i.js"></script></html>', {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'none'; script-src github.githubassets.com",
          etag: 'W/"abc"',
          'x-github': 'yes',
        },
      })
  );
  const res = await worker.fetch(req('/torvalds/linux'), makeEnv());
  const body = await res.text();
  assert.match(body, /href="\/a\/b"/);
  assert.match(body, /src="\/github\.githubassets\.com\/i\.js"/);
  // CSP 与 etag 剥离，业务头与路由头保留
  assert.equal(res.headers.get('content-security-policy'), null);
  assert.equal(res.headers.get('etag'), null);
  assert.equal(res.headers.get('x-github'), 'yes');
  assert.equal(res.headers.get('x-proxy-route'), 'github-fallback');
  assert.equal(res.headers.get('x-proxy-rewrite'), 'html');
});

test('HTML 响应把根相对 href="/" 改写成 /github.com/（页头 logo 场景）', async () => {
  mockFetch(
    () =>
      new Response('<html><a href="/" aria-label="Homepage">logo</a><a href="/torvalds/linux">repo</a></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
  );
  const res = await worker.fetch(req('/torvalds/linux'), makeEnv());
  const body = await res.text();
  assert.match(body, /href="\/github\.com\/"/); // 根路径不能落代理根，否则点 logo 跳回用法提示页
  assert.match(body, /href="\/torvalds\/linux"/); // 普通根相对链接不动
  assert.equal(res.headers.get('x-proxy-rewrite'), 'html');
});

test('非 HTML 响应不重写', async () => {
  mockFetch(() => new Response('{"url":"https://github.com/a"}', { headers: { 'content-type': 'application/json' } }));
  const res = await worker.fetch(req('/api/rate_limit'), makeEnv());
  assert.equal(res.headers.get('x-proxy-rewrite'), null);
  assert.match(await res.text(), /https:\/\/github\.com\/a/); // JSON 原样透传
});

test('整链代理第三方站点的 HTML 不重写', async () => {
  mockFetch(() => new Response('<a href="https://github.com/a">x</a>', { headers: { 'content-type': 'text/html' } }));
  const res = await worker.fetch(req('/https://example.com/page'), makeEnv());
  assert.equal(res.headers.get('x-proxy-rewrite'), null);
  assert.match(await res.text(), /https:\/\/github\.com\/a/);
});

test('HEAD 请求无内容体时不重写', async () => {
  mockFetch(() => new Response(null, { headers: { 'content-type': 'text/html' } }));
  const res = await worker.fetch(req('/torvalds/linux', { method: 'HEAD' }), makeEnv());
  assert.equal(res.headers.get('x-proxy-rewrite'), null);
  assert.equal(res.headers.get('x-proxy-route'), 'github-fallback');
});

test('debug=1 返回 rewrite 字段标示是否会重写 HTML', async () => {
  mockFetch(() => new Response('x', { headers: { 'content-type': 'text/html' } }));
  const res = await worker.fetch(req('/torvalds/linux?debug=1'), makeEnv());
  const json = await res.json();
  assert.equal(json.rewrite, true);
});

test('POST 请求体与 Content-Type 透传（表单提交可用）', async () => {
  mockFetch(() => new Response('ok'));
  await worker.fetch(
    req('/search', {
      method: 'POST',
      body: 'q=proxy',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    }),
    makeEnv()
  );
  assert.ok(calls[0].init.body); // 请求体已透传
  assert.equal(calls[0].init.headers.get('content-type'), 'application/x-www-form-urlencoded');
});

test('浏览器请求头透传，协议头与 Cookie/Origin 剥离', async () => {
  mockFetch(() => new Response('{}', { headers: { 'content-type': 'application/json' } }));
  await worker.fetch(
    req('/Syncplay/syncplay/latest-commit/master', {
      headers: {
        // GitHub 页面数据端点强校验的浏览器专用头，丢了会上游 400/HTML（骨架屏刷不出的根因）
        'GitHub-Verified-Fetch': 'true',
        'GitHub-Is-React': 'true',
        'X-Requested-With': 'XMLHttpRequest',
        'X-Fetch-Nonce': 'abc123',
        Accept: 'application/json',
        Cookie: 'session=secret',
        Origin: 'https://gh-proxy.pages.dev',
        'Accept-Encoding': 'gzip, br',
        Host: 'gh-proxy.pages.dev',
      },
    }),
    makeEnv()
  );
  const h = calls[0].init.headers;
  // 依赖的浏览器专用头必须原样到达上游
  assert.equal(h.get('github-verified-fetch'), 'true');
  assert.equal(h.get('github-is-react'), 'true');
  assert.equal(h.get('x-requested-with'), 'XMLHttpRequest');
  assert.equal(h.get('x-fetch-nonce'), 'abc123');
  assert.equal(h.get('accept'), 'application/json'); // 不能被覆盖成 */*
  // 协议头与刻意不转发的头必须剔除
  assert.equal(h.get('cookie'), null);
  assert.equal(h.get('origin'), null);
  assert.equal(h.get('accept-encoding'), null);
  assert.equal(h.get('host'), null);
});

test('无 UA 的客户端补默认 User-Agent', async () => {
  mockFetch(() => new Response('{}'));
  await worker.fetch(req('/api/rate_limit'), makeEnv());
  assert.equal(calls[0].init.headers.get('user-agent'), 'cf-pages-github-proxy');
});
