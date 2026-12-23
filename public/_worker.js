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
//   /owner/repo                                                其余路径兜底到 github.com
//   任意路径 + ?debug=1                                        诊断模式：一律返回 JSON
//
// 路由可观测性（用于区分「直连」与「代理」）：
//   1. 每个响应都带 X-Proxy-Route 头，值为路由分支名（见 resolveTarget 的 route 枚举）；
//   2. ?debug=1 时返回 JSON，额外含 target/status/ms/url/token/range 等诊断字段。
//
// 可用环境变量（Pages 项目 → Settings → Variables and Secrets）：
//   GITHUB_TOKEN  可选，提升 GitHub API 速率限制（建议设为 Secret）
//   EXTRA_HOSTS   可选，逗号分隔的额外白名单域名，如 registry.npmjs.org,cdn.jsdelivr.net

const TIMEOUT = 30; // 上游请求超时（秒）
const API_ORIGIN = 'https://api.github.com';
const API_PREFIX = '/api'; // API 专用命名空间，避免与 github.com 同名页面路径冲突
const ROUTE_HEADER = 'X-Proxy-Route'; // 路由分支响应头，供 DevTools / curl 直接观测

// 白名单域名：请求路径首段精确命中即用该域名直连（不支持通配，整链格式可代理任意域名）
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
];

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

    const headers = new Headers({ 'User-Agent': 'cf-pages-github-proxy', 'Accept': '*/*' });
    const token = env.GITHUB_TOKEN || '';
    if (token) headers.set('Authorization', `Bearer ${token}`);
    // 透传 Range，支持大文件断点续传（Release 附件常见）
    const range = request.headers.get('Range');
    if (range) headers.set('Range', range);

    try {
      const t0 = Date.now();
      const res = await fetch(target, {
        method: debug ? 'GET' : request.method,
        headers,
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT * 1000), // 超时自动断开，避免卡死
      });
      const ms = Date.now() - t0;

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
        });
      }

      const out = new Headers();
      for (const [k, v] of res.headers) {
        const key = k.toLowerCase();
        // 丢弃可能导致卡死/解码错误的传输头
        if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) {
          continue;
        }
        out.set(k, v);
      }
      out.set(ROUTE_HEADER, route); // 标示走了哪条分支
      for (const [k, v] of Object.entries(cors())) {
        out.set(k, v);
      }

      return new Response(res.body, { status: res.status, headers: out });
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
