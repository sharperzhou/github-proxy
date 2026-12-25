// Cloudflare Pages 高级模式入口（_worker.js）—— GitHub 代理（免费版）
//
// 本文件既是源码也是部署产物：必须命名为 _worker.js 且位于构建输出目录（public/）根部。
// 高级模式不做打包，禁止相对路径 import，所有逻辑必须写在本单文件内。
//
// 入口域名：https://<项目名>.pages.dev（绕开被 DNS 污染的 *.workers.dev）
// 用法：
//   /                                                          返回用法提示
//   /https://github.com/owner/repo/releases/download/tag/a.zip 整链代理（任意域名可用）
//   /https%3A%2F%2Fgithub.com%2F...                            编码整链
//   /api/repos/owner/repo/releases/latest                      GitHub API（/api/* → api.github.com）
//   /repos/owner/repo                                          旧版 API 别名（保持兼容）
//   /raw.githubusercontent.com/owner/repo/main/README.md       白名单域名直连
//   /owner/repo                                                其余路径兜底到 github.com（HTML 自动重写）
//   任意路径 + ?debug=1                                        诊断模式：一律返回 JSON
//
// HTML 浏览支持（解决「页面内部跳转不了 / JS 不生效」）：
//   上游返回 text/html 且目标为 GitHub 域名时，读全文把 GitHub 系绝对/协议相对链接
//   改写为本代理的根相对路径（规则与 resolveTarget 互为逆运算，改写后必能被路由接住），
//   并把标签属性里的根相对 URL 补上该主机的命名空间前缀——GitHub 页头 logo 的 href="/"（根路径
//   被用法提示占用，特化成 /github.com/）、gist 等非 github.com 域名的 href="/user/id"（补 /<域名>），
//   同时剥离 Content-Security-Policy 响应头与内联 CSP meta——GitHub 的 CSP 是
//   default-src 'none' 且 script-src 不含 'self'，不剥离则改写到本源的脚本/样式会被浏览器直接拦截。
//
// 路由可观测性（用于区分「直连」与「代理」）：
//   1. 每个响应都带 X-Proxy-Route 头，值为路由分支名（见 resolveTarget 的 route 枚举）；
//   2. HTML 重写过的响应额外带 X-Proxy-Rewrite: html；
//   3. ?debug=1 时返回 JSON，额外含 target/status/ms/url/token/range/rewrite 等诊断字段。
//
// 可用环境变量（Pages 项目 → Settings → Variables and Secrets）：
//   GITHUB_TOKEN  可选，提升 GitHub API 速率限制（建议设为 Secret）
//   EXTRA_HOSTS   可选，逗号分隔的额外白名单域名，如 registry.npmjs.org,cdn.jsdelivr.net

const TIMEOUT = 30; // 上游请求超时（秒）
const API_ORIGIN = 'https://api.github.com';
const API_PREFIX = '/api'; // API 专用命名空间，避免与 github.com 同名页面路径冲突
const ROUTE_HEADER = 'X-Proxy-Route'; // 路由分支响应头，供 DevTools / curl 直接观测
const REWRITE_HEADER = 'X-Proxy-Rewrite'; // HTML 重写标示头（值 html 表示已改写链接并剥离 CSP）

// 白名单域名：请求路径首段精确命中即用该域名直连（不支持通配，整链格式可代理任意域名）
// 同一份名单也驱动 HTML 链接重写（见 rewriteUrls），两个方向共用、互为逆运算。
const DEFAULT_HOSTS = [
  'github.com',
  'api.github.com',
  'gist.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'avatars.githubusercontent.com',
  'github.githubassets.com',
  'opengraph.githubassets.com',
  'camo.githubusercontent.com',
  // 以下为 GitHub 页面 HTML 里高频引用的图片/资源域名（CSP img-src 清单），漏了会导致图片裂图
  'user-images.githubusercontent.com',
  'private-user-images.githubusercontent.com',
  'secured-user-images.githubusercontent.com',
  'private-avatars.githubusercontent.com',
  'repository-images.githubusercontent.com',
  'marketplace-screenshots.githubusercontent.com',
  'media.githubusercontent.com',
  'identicons.github.com',
];

// URL 改写前缀映射：github.com 的链接落到根路径，api.github.com 走 /api 命名空间；
// 未列出的域名统一写成「域名作路径首段」，正好命中 resolveTarget 的 whitelist 直连分支。
const HOST_PREFIX = { 'github.com': '', 'api.github.com': '/api' };

/**
 * 解析路由分支与上游目标地址（纯函数、不出网，便于 Node 单测直接断言）。
 *
 * route 枚举：
 *   root                根路径，target 为 null（由调用方返回用法提示）
 *   full-chain          /https://... 整链代理（任意域名）
 *   full-chain-encoded  /https%3A%2F%2F... 编码整链
 *   api                 /api/* → api.github.com（API 命名空间）
 *   api-alias           /repos/* → api.github.com（旧别名）
 *   whitelist           路径首段命中白名单 → 该域名直连
 *   github-fallback     其余路径兜底到 github.com
 *
 * @param {URL} url 请求 URL
 * @param {string[]} extraHosts 环境变量 EXTRA_HOSTS 解析出的额外白名单
 * @returns {{ route: string, target: string|null }}
 */
export function resolveTarget(url, extraHosts = []) {
  const pathname = url.pathname;

  if (pathname === '/') return { route: 'root', target: null };
  if (/^\/https?:\/\//i.test(pathname)) {
    return { route: 'full-chain', target: pathname.slice(1) + url.search }; // 整链代理
  }
  if (/^\/https?%3A%2F%2F/i.test(pathname)) {
    return { route: 'full-chain-encoded', target: decodeURIComponent(pathname.slice(1)) + url.search }; // 编码整链
  }

  // GitHub API 命名空间：/api/* → https://api.github.com/*（GraphQL 走 /api/graphql）
  if (pathname === API_PREFIX || pathname.startsWith(API_PREFIX + '/')) {
    return { route: 'api', target: API_ORIGIN + pathname.slice(API_PREFIX.length) + url.search };
  }

  // 旧版别名：/repos/* → api.github.com（与既有调用保持兼容）
  if (pathname === '/repos' || pathname.startsWith('/repos/')) {
    return { route: 'api-alias', target: API_ORIGIN + pathname + url.search };
  }

  const host = pathname.slice(1).split('/')[0].toLowerCase();
  if (DEFAULT_HOSTS.includes(host) || extraHosts.includes(host)) {
    // 注意：pathname.slice(1) 已含域名本身，须跳过 host 全长再拼，否则域名重复两次成非法 URL
    return { route: 'whitelist', target: 'https://' + host + pathname.slice(1 + host.length) + url.search };
  }
  return { route: 'github-fallback', target: 'https://github.com' + pathname + url.search };
}

/**
 * 把文本中的 GitHub 系绝对/协议相对链接改写为本代理的根相对路径（纯函数，不出网，便于单测）。
 *
 * 改写规则与 resolveTarget 互为逆运算，保证改写后的 URL 一定被现有路由接住：
 *   https://github.com/a/b              → /a/b                        （github-fallback）
 *   https://github.com                  → /github.com                 （whitelist 直连，不能落 `/`——那是用法提示页）
 *   https://api.github.com/x            → /api/x                      （api）
 *   https://github.githubassets.com/x   → /github.githubassets.com/x  （whitelist 直连）
 *   //gist.github.com/x                 → /gist.github.com/x          （whitelist 直连）
 *
 * 输出根相对路径而非绝对 URL：不把源写死，换域名、自定义域名、本地调试都不受影响
 * （对比 likunqi/github-proxy 的 rewriteGitHubLinks 直接拼 origin 的做法）。
 *
 * @param {string} text 任意文本（HTML 正文、Link 响应头等）
 * @param {string[]} hosts 参与改写的域名列表（默认白名单，调用方并入 EXTRA_HOSTS）
 * @returns {string}
 */
export function rewriteUrls(text, hosts = DEFAULT_HOSTS) {
  let out = text;
  // 长域名优先匹配，避免短域名模式先吃掉长域名的一部分
  const list = [...new Set(hosts)].sort((a, b) => b.length - a.length);
  for (const host of list) {
    const prefix = Object.prototype.hasOwnProperty.call(HOST_PREFIX, host) ? HOST_PREFIX[host] : '/' + host;
    // 同时匹配 https://host、http://host、//host 三种前缀；
    // 后视边界防止误伤 github.com.cnpmjs.org 这类相似域名（'.' 不在边界字符集内）
    const re = new RegExp(`(?:https?:)?//${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[/?#)\\s"'<]|$)`, 'gi');
    out = out.replace(re, (match, offset, str) => {
      // 去掉紧跟域名的部分（可能带一个根斜杠），看剩下的是不是真正的路径
      const rest = str.slice(offset + match.length);
      const after = rest.startsWith('/') ? rest.slice(1) : rest;
      // 后视边界已保证 rest 只会以 / ? # ) 空白 ' " < 或结尾开头，
      // 故只要 after 非空且不是这些分隔符，就说明带了真实路径
      const hasPath = after !== '' && !/^[?#)\s"'<]/.test(after);
      // 带路径时只替换域名前缀（路径自带的斜杠保留）；
      // 无路径（裸域名 / 根斜杠 / 根斜杠+查询串）必须给出能落到该域名的路径：
      // github.com 的前缀是根路径，但 `/` 在本代理是用法提示页而非 GitHub 主页，
      // 直接落 `/` 会让「点击 GitHub 主页」显示用法提示——故退化成白名单直连格式 /github.com
      return hasPath ? prefix : prefix || '/' + host;
    });
  }
  return out;
}

/**
 * HTML 页面重写：改写 GitHub 系链接/资源地址、补根相对链接的域名前缀，并删除内联 CSP meta 标签。
 *
 * 必须删 CSP：GitHub 下发 default-src 'none'，且 script-src / style-src / font-src
 * 均不含 'self'——资源被改写到本代理源后会被浏览器按 CSP 直接拦截，表现为「JS 不生效、样式丢失」。
 *
 * @param {string} html 上游 HTML 文本
 * @param {string[]} hosts 参与改写的域名列表
 * @param {string} hostname 上游实际主机名（决定根相对链接补哪个域名的前缀）
 * @returns {string}
 */
export function rewriteHtml(html, hosts = DEFAULT_HOSTS, hostname = 'github.com') {
  // 顺序必须「先根相对、后绝对」：绝对改写的产物本身就是根相对（如 /gist.github.com/x），
  // 若先改绝对再改根相对，会被二次加前缀变成 /gist.github.com/gist.github.com/x
  const out = rewriteUrls(rewriteRelativeUrls(html, hosts, hostname), hosts);
  // 属性顺序不固定（content 可能在 http-equiv 前），故用宽松匹配；i 标签忽略大小写
  return out.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');
}

// script / style / 注释段的分隔正则（只有一个捕获组，供 String.split 使用：
// 偶数下标是标签段、奇数下标是这些原始段）。这些段里的 href="..." 可能是 JS 字面量，不能按标签属性改写。
const RAW_SEG_RE = /(<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->)/gi;
// 只在标签内部改属性，避免改到 <code>/<pre> 里的示例文本
const TAG_RE = /<[^>]*>/g;
const ATTR_RE = /\b([a-zA-Z]+)(\s*=\s*)(["'])([^"']*)\3/g;
// 可携带根相对 URL 的标签属性（值形如 /path）；srcset 系是「URL + 描述符」的逗号列表，单独处理
const REL_ATTRS = new Set([
  'href', 'src', 'action', 'formaction', 'poster', 'data', 'background', 'cite', 'manifest', 'profile', 'usemap',
]);
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);

/**
 * 把标签属性里的**根相对** URL（`/path`）补上该上游域名的命名空间前缀（纯函数）。
 *
 * 两类真实故障：
 *   1. GitHub 新版页头/页脚 logo 是根相对 `<a href="/" aria-label="Homepage">`，不是
 *      `https://github.com/`——绝对地址改写覆盖不到，浏览器按代理源解析成代理根路径，
 *      撞 root 用法提示（「点左上角图标跳回代理首页」）；
 *   2. gist.github.com 这类非 github.com 白名单域名的页面里，`href="/user/id"` 同样按
 *      代理源解析 → 落 github-fallback 打成 github.com/user/id（打错主机）。
 *
 * 规则（与 resolveTarget 对偶）：
 *   github.com       href="/"     → /github.com/          （根路径被用法提示占用，退到白名单直连）
 *   github.com       href="/a/b"  → /a/b                  （命名空间就是根路径，原样即可）
 *   gist.github.com  href="/user/id" → /gist.github.com/user/id
 *   非名单主机名     原样保留（改写了路由也接不住，反而更糟）
 *
 * 边界：只匹配带引号的标签属性、且值以单个 `/` 开头（`//` 是协议相对，归 rewriteUrls）；
 * script/style/注释整段跳过（JS 里的 `el.href = "/x"` 是字面量，语义不明）；文本节点不碰。
 *
 * @param {string} text 原始 HTML
 * @param {string[]} hosts 参与改写的域名列表
 * @param {string} hostname 上游主机名
 * @returns {string}
 */
function rewriteRelativeUrls(text, hosts, hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!hosts.some((x) => String(x).toLowerCase() === h)) return text; // 不在名单：路由接不住，保持原样
  const ns = Object.prototype.hasOwnProperty.call(HOST_PREFIX, h) ? HOST_PREFIX[h] : '/' + h;
  const root = ns || '/' + h; // github.com 的命名空间是空串，根路径必须落白名单直连格式

  // 改写单个根相对 URL；返回 null 表示不动
  const prefixOne = (v) => {
    if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//')) return null;
    // 根路径（可带查询串/片段）必须带域名，否则落用法提示页
    if (v === '/' || v.startsWith('/?') || v.startsWith('/#')) return root + v;
    return ns ? ns + v : null; // github.com 命名空间为空，/a/b 原样
  };

  return text
    .split(RAW_SEG_RE)
    .map((seg, i) => {
      if (i % 2 === 1) return seg; // script/style/注释段：原样保留
      return seg.replace(TAG_RE, (tag) =>
        tag.replace(ATTR_RE, (m, attr, eq, q, val) => {
          const name = attr.toLowerCase();
          let next = null;
          if (SRCSET_ATTRS.has(name)) {
            // 逐个 URL 处理并保留原分隔与描述符（1x/2x）
            next = val.replace(/(^|,\s*)(\S+)/g, (mm, sep, url) => {
              const p = prefixOne(url);
              return p ? sep + p : mm;
            });
            if (next === val) next = null;
          } else if (REL_ATTRS.has(name)) {
            next = prefixOne(val);
          }
          return next ? `${attr}${eq}${q}${next}${q}` : m;
        })
      );
    })
    .join('');
}

/**
 * 判断上游目标是否 GitHub 自有域名：只有 GitHub 页面才做 HTML 重写，
 * 整链代理的第三方站点 HTML 一律原样透传，避免误改别人页面里的链接。
 *
 * @param {string} hostname 上游 URL 的 hostname
 * @returns {boolean}
 */
function isGitHubHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return ['github.com', 'github.io', 'githubusercontent.com', 'githubassets.com'].some(
    (d) => h === d || h.endsWith('.' + d)
  );
}

export default {
  /**
   * @param {Request} request
   * @param {{ ASSETS?: { fetch(req: Request): Promise<Response> }, GITHUB_TOKEN?: string, EXTRA_HOSTS?: string }} env
   */
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    const debug = url.searchParams.get('debug') === '1'; // 诊断模式：一律返回 JSON

    // CORS 预检
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors() });
    }

    // 先尝试静态资源（robots.txt / 未来的落地页、文档），未命中（404）才继续走代理。
    // 高级模式要求 Function 显式转发静态资源请求，否则静态文件永远取不到。
    if ((request.method === 'GET' || request.method === 'HEAD') && env.ASSETS) {
      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) {
        if (debug) {
          await asset.body?.cancel(); // 诊断模式不返回内容体
          return debugJson({ route: 'asset', status: asset.status });
        }
        // 给静态响应补路由头（个别运行时响应头不可变，失败则保持原样返回）
        try {
          asset.headers.set(ROUTE_HEADER, 'asset');
        } catch {
          /* 忽略 */
        }
        return asset;
      }
    }

    const extraHosts = String(env.EXTRA_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const { route, target } = resolveTarget(url, extraHosts);

    if (target === null) {
      // 根路径：返回用法提示
      const hint = 'GitHub Proxy OK. Usage: https://<项目名>.pages.dev/https://github.com/...';
      if (debug) return debugJson({ route, hint });
      return new Response(hint, {
        headers: { ...cors(), 'Content-Type': 'text/plain; charset=utf-8', [ROUTE_HEADER]: route },
      });
    }

    // 请求头策略：以浏览器请求头为基础透传，再叠加本代理的鉴权/断点续传逻辑。
    // 起因：GitHub 页面的数据端点（如 /<owner>/<repo>/latest-commit/<branch>）强校验
    // GitHub-Verified-Fetch / GitHub-Is-React / X-Requested-With / X-Fetch-Nonce / Accept 等
    // 浏览器专用头——早期版本自建请求头把这些全丢了，上游返回 400/HTML，
    // 页面 JS 拿不到 JSON，表现为骨架屏刷不出、"Cannot retrieve latest commit"。
    const DROP_REQ_HEADERS = [
      'host', // 由 fetch 指定
      'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'trailers', // 逐跳头
      'content-length', // 流式转发时由运行时重新计算
      'accept-encoding', // 解压交给运行时，响应侧已剥离 content-encoding
      'cookie', // 刻意不转发：不支持登录，且浏览器发来的是本域 cookie，对 GitHub 无意义
      'origin', // 浏览器发来的是代理源，转发给 github.com 会被 CSRF 校验拒绝
    ];
    const headers = new Headers();
    for (const [k, v] of request.headers) {
      if (!DROP_REQ_HEADERS.includes(k.toLowerCase())) headers.set(k, v);
    }
    // 无 UA/Accept 的客户端（curl 默认不带 UA）补默认值，GitHub API 缺 UA 会 403
    if (!headers.has('User-Agent')) headers.set('User-Agent', 'cf-pages-github-proxy');
    if (!headers.has('Accept')) headers.set('Accept', '*/*');
    const token = env.GITHUB_TOKEN || '';
    if (token) headers.set('Authorization', `Bearer ${token}`);
    // 透传 Range，支持大文件断点续传（Release 附件常见；已随上面的透传带上，此处显式兜底）
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);
    // 表单提交等带体请求：透传请求体与 Content-Type（此前不透传体，POST 必然失败）
    // debug 强制改用 GET，不能再带请求体
    const hasBody = !debug && request.method !== 'GET' && request.method !== 'HEAD' && Boolean(request.body);
    if (hasBody && !headers.has('Content-Type')) {
      const ct = request.headers.get('Content-Type');
      if (ct) headers.set('Content-Type', ct);
    }

    try {
      const t0 = Date.now();
      const init = {
        method: debug ? 'GET' : request.method,
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT * 1000), // 超时自动断开，避免卡死
      };
      if (hasBody) {
        init.body = request.body;
        init.duplex = 'half'; // 流式请求体需声明半双工；运行时忽略不认识的选项
      }
      const res = await fetch(target, init);
      const ms = Date.now() - t0;

      // HTML 重写判定：仅 GitHub 域名的 HTML 文档需要改写
      //（HEAD / 204 / 304 无内容体，重建 Response 会因空体状态码报错；
      //  debug 分支在读内容体之前就返回，rewrite 字段仅用于预判「正常请求会不会重写」）
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      const rewrite =
        Boolean(res.body) &&
        request.method !== 'HEAD' &&
        ctype.includes('text/html') &&
        isGitHubHost(new URL(target).hostname);

      if (debug) {
        // 诊断模式：只返回路由与状态，不返回内容体（测连通性用）
        await res.body?.cancel();
        return debugJson({
          route,
          target,
          status: res.status,
          ms,
          url: res.url,
          token: Boolean(token), // 是否已附带 GITHUB_TOKEN（排查 API 速率限制用）
          range: range || null, // 是否透传了断点续传头
          rewrite, // 是否会做 HTML 链接重写（按上游 content-type 与目标域名判定）
        });
      }

      const rewriteHosts = [...DEFAULT_HOSTS, ...extraHosts]; // 与路由白名单同源，改写结果必能被路由接住
      // 上游可能重定向到别的主机，用最终 URL 的主机名决定根相对链接补哪个域名的前缀
      let upstreamHost = '';
      try {
        upstreamHost = new URL(res.url || target).hostname;
      } catch {
        upstreamHost = new URL(target).hostname;
      }
      const body = rewrite ? rewriteHtml(await res.text(), rewriteHosts, upstreamHost) : res.body;

      const out = new Headers();
      for (const [k, v] of res.headers) {
        const key = k.toLowerCase();
        // 丢弃可能导致卡死/解码错误的传输头
        if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) {
          continue;
        }
        if (rewrite) {
          // 重写后：CSP 会拦截改写到本源的资源，etag 也随内容变化而失效，一并剥离
          if (['content-security-policy', 'content-security-policy-report-only', 'etag'].includes(key)) {
            continue;
          }
          // Link 预载头里同样可能是绝对 URL，按同一规则改写
          if (key === 'link') {
            out.set(k, rewriteUrls(v, rewriteHosts));
            continue;
          }
        }
        out.set(k, v);
      }
      out.set(ROUTE_HEADER, route); // 标示走了哪条分支
      if (rewrite) out.set(REWRITE_HEADER, 'html'); // 标示做过 HTML 链接/资源重写
      for (const [k, v] of Object.entries(cors())) {
        out.set(k, v);
      }

      return new Response(body, { status: res.status, headers: out });
    } catch (e) {
      return new Response('Upstream error: ' + (e && e.message ? e.message : e), {
        status: 502,
        headers: { ...cors(), 'Content-Type': 'text/plain; charset=utf-8', [ROUTE_HEADER]: route },
      });
    }
  },
};

// 诊断模式的统一 JSON 响应（route 字段同时写入响应头）
function debugJson(payload) {
  return new Response(JSON.stringify(payload, null, 2), {
    headers: { ...cors(), 'Content-Type': 'application/json; charset=utf-8', [ROUTE_HEADER]: payload.route },
  });
}

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
  };
}
