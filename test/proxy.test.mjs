// 单元测试：路由解析、静态资源转发、鉴权/Range 头、debug 模式、CORS 与错误兜底。
// 全部 mock 全局 fetch 与 env.ASSETS，不产生任何出站网络请求。
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import worker, { resolveTarget } from '../public/_worker.js';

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
