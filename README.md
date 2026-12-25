# github-proxy · GitHub 代理（Cloudflare Pages）

> 绕开 `*.workers.dev` 被 DNS 污染的问题：代理入口跑在 `*.pages.dev` 上，push 到 GitHub 由 Cloudflare Pages 自动构建部署。
> 单文件、零依赖，免费版即可运行；覆盖 GitHub 代码与 Release 附件下载、GitHub API 转发、GitHub 网页浏览（页面内跳转与资源加载），并支持任意域名整链代理。

![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-F38020?logo=cloudflare&logoColor=white)
![Node](https://img.shields.io/badge/Node.js-%E2%89%A520-5FA04E?logo=nodedotjs&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

## 为什么是 Pages 而不是独立 Worker

DNS 污染只影响**入站解析**（浏览器 → `*.workers.dev`），服务器**出站**访问 GitHub 完全不受影响。因此只需把入口换到可达的 `*.pages.dev`：

| 方案 | 对外入口 | 项目数 | 说明 |
| --- | --- | --- | --- |
| 独立 Worker | `*.workers.dev` ❌ 受污染 | 1 | 原始 worker.js 形态 |
| Pages + Service Binding | `*.pages.dev` ✅ | 2 | MergeInvoice-web 采用：Pages Functions 内部转发给 Worker |
| **Pages 高级模式（本项目）** | `*.pages.dev` ✅ | **1** | `_worker.js` 直接跑在 Pages 上，无需独立 Worker 与 Binding |

三种方案在免费版下均不产生费用（见「计费与限制」）。本项目已用 `npx wrangler pages dev public` 本地实测：静态资源分支、整链代理、GitHub API 命名空间、真实出站请求全部通过。

## 用法

部署后入口为 `https://<项目名>.pages.dev`：

| 请求路径 | 上游目标 | 说明 |
| --- | --- | --- |
| `/` | — | 返回用法提示 |
| `/https://github.com/owner/repo/releases/download/tag/file.zip` | 同路径去首斜杠 | **整链代理**，任意域名可用 |
| `/https%3A%2F%2Fgithub.com%2F...` | 解码后同上 | 编码整链 |
| `/api/repos/owner/repo/releases/latest` | `https://api.github.com/repos/...` | **GitHub API** 命名空间 |
| `/repos/owner/repo` | `https://api.github.com/repos/...` | 旧别名，保持兼容 |
| `/raw.githubusercontent.com/owner/repo/main/README.md` | `https://raw.githubusercontent.com/...` | 白名单域名直连 |
| `/owner/repo` | `https://github.com/owner/repo` | 其余路径兜底到 github.com（HTML 页面自动重写链接/资源，见「网页浏览」） |
| 任意路径 + `?debug=1` | — | **诊断模式**：一律返回 JSON（`route`/`target`/`status`/`ms`/`token`/`range`/`rewrite`），不下载内容 |

示例：

```text
https://gh-proxy.pages.dev/https://github.com/owner/repo/releases/download/v1.0/app.zip
https://gh-proxy.pages.dev/api/repos/owner/repo/releases/latest
https://gh-proxy.pages.dev/raw.githubusercontent.com/owner/repo/main/README.md
https://gh-proxy.pages.dev/?debug=1
```

- 支持 `Range` 请求头透传，大文件可断点续传；
- 支持表单提交：POST 请求体与 `Content-Type` 透传（不转发 Cookie，即不支持登录）；
- 浏览器请求头（含 GitHub 页面数据端点专用头）原样透传，仓库页文件列表、最新提交等异步数据可正常加载；
- 所有响应带 `Access-Control-Allow-Origin: *`，浏览器可直接跨域调用；
- 上游超时 30 秒自动断开，异常返回 `502 Upstream error: ...`。

## 网页浏览（页面内跳转与资源加载）

直接把 GitHub 页面 URL 丢给代理时，页面里的**绝对链接**（`https://github.com/...`、`https://github.githubassets.com/...`）会被浏览器解析回原域名——在被 DNS 污染的网络里点不动、JS/CSS 也加载不出来。本代理对 GitHub 的 HTML 响应做了一层重写：

1. **链接/资源改写**：`https://github.com/a/b` → `/a/b`、`https://api.github.com/x` → `/api/x`、其余 GitHub 域名（`github.githubassets.com`、`avatars`、`raw` 等）→ `/<域名>/<路径>`，正好落回上表的路由规则（github.com 兜底 / API 命名空间 / 白名单直连），**重写与路由互为逆运算**；`http://`、协议相对 `//` 前缀、`srcset`/表单 `action`/内联样式一并覆盖。输出为根相对路径，不写死源域名。无路径的裸域名（`https://github.com`、`https://github.com/`、`https://github.com/?tab=x`，如页头 logo 指向的 GitHub 主页）改写为 `/github.com…` 走白名单直连——根路径 `/` 在本代理是用法提示页，落 `/` 会点不出主页。**根相对链接单独处理**（必须先根相对、后绝对，否则绝对改写的产物会被二次加前缀）：GitHub 页头/页脚 logo 输出的是根相对 `href="/"`（不是绝对地址），按上游主机名补前缀成 `/github.com/`，否则点 logo 会跳回代理首页；gist 等非 github.com 白名单域名的页面里 `href="/user/id"` 这类**非根**根相对链接补成 `/gist.github.com/user/id`（否则会打到 github.com 上）。只改带引号的标签属性与文本外的标签内部，`<code>` 示例、script/style 内的 JS 字面量、`//` 协议相对地址一律不碰。
2. **剥离 CSP**：GitHub 下发 `default-src 'none'` 且 `script-src` 不含 `'self'`，改写到本源的脚本/样式会被浏览器按 CSP 直接拦掉（「JS 不生效」的根因）——重写时同步删除 `Content-Security-Policy` 响应头与内联 CSP `<meta>`，并丢弃失效的 `etag`。
3. **请求头透传**：以浏览器请求头为基础转发（`GitHub-Verified-Fetch`、`GitHub-Is-React`、`X-Requested-With`、`X-Fetch-Nonce`、`Accept` 等），GitHub 的异步数据端点（文件列表提交信息、最新提交等）强校验这些头，丢弃会返回 400，页面就只剩骨架屏。只剔除协议头与 `Cookie`/`Origin`（因此**不支持登录**）。
4. **可观测**：重写过的响应带 `X-Proxy-Rewrite: html`；`?debug=1` 的 JSON 含 `rewrite` 字段预判是否会重写。

只对 GitHub 自有域名的 HTML 生效：非 HTML（API JSON、附件）、`HEAD`、第三方站点（整链代理）一律原样透传。图片等资源经白名单域名直连，`curl -I "https://gh-proxy.pages.dev/github.githubassets.com/assets/<文件>.js"` 应返回 200。

已知边界：页面内 **JS 运行时动态构造**的绝对 URL（`fetch`/跳转）不会被静态重写覆盖——GitHub 前端大多用相对路径，实测页面可正常浏览；不转发 Cookie，因此不支持登录；GitHub 注册的 Service Worker 未做特殊处理。

## 如何判断走了哪条路径（直连还是代理）

两种方式任选其一：

**方式一：响应头 `X-Proxy-Route`**（每个响应都带，请求不用改）

浏览器 DevTools → Network → Response Headers，或命令行：

```bash
curl -sI "https://gh-proxy.pages.dev/torvalds/linux" | grep -i x-proxy-route
```

**方式二：`?debug=1` 诊断模式**（一律返回 JSON，不下载内容体）

```bash
curl "https://gh-proxy.pages.dev/api.github.com/rate_limit?debug=1"
```

```json
{
  "route": "whitelist",
  "target": "https://api.github.com/rate_limit",
  "status": 200,
  "ms": 97,
  "url": "https://api.github.com/rate_limit",
  "token": false,
  "range": null,
  "rewrite": false
}
```

`route` 取值与含义：

| route | 含义 | 直连 / 代理 |
| --- | --- | --- |
| `whitelist` | 路径首段命中白名单域名 | **直连**该域名 |
| `full-chain` | `/https://...` 整链转发 | 代理（目标由请求指定） |
| `full-chain-encoded` | `/https%3A%2F%2F...` 编码整链 | 代理（目标由请求指定） |
| `api` | `/api/*` → api.github.com | 代理到 GitHub API |
| `api-alias` | `/repos/*` → api.github.com | 代理到 GitHub API |
| `github-fallback` | 其余路径兜底 | 代理到 github.com |
| `asset` | 命中静态资源（robots.txt 等） | 不经代理 |
| `root` | 根路径用法提示 | 不经代理 |

其他诊断字段：`target`（实际上游地址）、`status` / `ms` / `url`（上游状态、耗时、跟随重定向后的最终 URL）、`token`（是否已附带 `GITHUB_TOKEN`，排查 API 速率限制先看它）、`range`（是否透传了断点续传头）、`rewrite`（该上游响应是否会被重写为 HTML，判定依据是 `content-type` 与目标域名）。

对比同一上游域名的两个分支即可直观看到差异：`/api.github.com/rate_limit` 走 `whitelist`（直连），`/api/rate_limit` 走 `api`（代理到同一域名），两者的 `ms` 可直接比较。

## 快速开始（本地）

```bash
npm run check   # 一键校验：lint（node --check）+ test（node --test，全部 mock 不出网）
npm run dev     # 本地预览 Pages 高级模式：http://127.0.0.1:8888
```

Windows PowerShell 下须用 `npm.cmd run check` / `npm.cmd run dev`（执行策略禁止 `npm.ps1`）。
`npm run dev` 首次运行需联网下载 wrangler。

本地验证四件套：访问 `/` 应返回用法提示、`/robots.txt` 应返回静态资源、`/torvalds/linux?debug=1` 应返回 JSON 且 `status: 200`、`/torvalds/linux` 应返回 HTML 且响应头带 `X-Proxy-Rewrite: html`。

## 部署（GitHub → Cloudflare 自动构建）

**1. 推送到 GitHub**

```bash
git init -b main
git add .
git commit -m "chore: 初始化 GitHub 代理项目（Pages 高级模式）"
git remote add origin <你的仓库地址>
git push -u origin main
```

**2. Cloudflare Pages 连接仓库**

Workers & Pages → Create → Pages → **Connect to Git** → 选择仓库 → 构建设置：

| 设置项 | 值 |
| --- | --- |
| Framework preset | None |
| Build command | `npm run check` |
| Build output directory | `public` |
| Root directory | 留空 |

本项目零依赖，无需安装步骤；`npm run check` 非零退出即构建失败，天然充当质量门禁（与 MergeInvoice-web 的 `npm run check` 同思路）。

**3. 自动构建**：push 到 `main` 即自动部署；Pull Request 会生成独立的 preview 预览地址。

**4. 环境变量（可选）**：项目 → Settings → Variables and Secrets

| 变量 | 类型 | 说明 |
| --- | --- | --- |
| `GITHUB_TOKEN` | Secret | 提升 GitHub API 速率限制：无 token 60 次/时（按出口 IP），有 token 5,000 次/时 |
| `EXTRA_HOSTS` | Plaintext | 逗号分隔的额外白名单域名，如 `registry.npmjs.org,cdn.jsdelivr.net`，免改码放开新域名 |

改动在**下一次部署**生效。

本方案不需要：独立 Worker、Service Binding、`wrangler.toml`、付费计划。

## 项目结构

```text
github-proxy/
├── public/                 # 构建输出目录 = 源码目录（无构建步骤，直接上传）
│   ├── _worker.js          # 高级模式入口（单文件，含全部代理逻辑）
│   └── robots.txt          # 静态资源占位（防空目录部署失败，兼测静态分支）
├── test/proxy.test.mjs     # node --test 单测（路由/头部/错误场景，全部 mock 不出网）
├── package.json            # 零依赖；lint / test / check / dev 脚本
├── README.md               # 本文件
├── AGENTS.md               # AI 协作规范与平台约束
└── .gitignore
```

## 计费与限制

- 免费版：**100,000 Functions 请求/天**（超限限流报错，**不会自动扣费**）、CPU 10 ms/次（网络等待不计）、**无出站流量费**、构建 500 次/月、`_worker.js` ≤ 1 MB；
- 静态资源请求免费且不限量；
- 日均请求稳定超过 10 万次才需要 Workers Paid（$5/月，含 1,000 万次/月），可先设置 spending limit 防止意外计费。

## 扩展路线（代码 / API / 其他）

1. **GitHub API**：`/api/*` 已天然映射 `https://api.github.com/*`，覆盖 REST（`/api/repos/...`、`/api/search/repositories`）与 GraphQL（`POST /api/graphql`）；配置 `GITHUB_TOKEN` 后 5,000 次/时。**注意**：不要把 `/search/`、`/users/` 这类裸前缀映射到 API——github.com 存在同名页面路径，一律走 `/api/` 前缀。
2. **代码与 Release 下载**：白名单已含 `raw` / `codeload` / `release-assets` / `objects` / `gist` 等域名；整链格式可代理任意域名。
3. **更多站点**（npm、jsdelivr、github.io 等）：先用 `EXTRA_HOSTS` 免改码放开；要进默认白名单改 `_worker.js` 的 `DEFAULT_HOSTS`。白名单是**路径首段精确匹配**，不支持 `*.github.io` 通配，这类请用整链格式。`EXTRA_HOSTS` 同时驱动 HTML 链接重写——新域名放进白名单后，页面里的绝对引用会自动改写为 `/<域名>/...` 直连。
4. **落地页**：在 `public/` 放 `index.html` 即可，静态资源分支会接管 `/`（用法提示变为落地页）。
5. **缓存与限流**：需要时可加 Cache API 或 KV 计数（免费版均有额度），当前刻意保持零存储。

## 关键约束

- `_worker.js` **必须单文件**：高级模式不做打包，相对路径 `import` 会运行时报错；新逻辑写进同文件，抽纯函数并 `export` 供测试；
- 文件必须叫 `_worker.js` 且位于 `public/` 根部；
- 不要同时创建 `functions/` 目录（高级模式下整个目录被忽略，两者二选一）。

## 测试

`npm run check`。用例覆盖：路由优先级、静态资源转发、白名单与 `EXTRA_HOSTS`、API 命名空间、`Authorization`/`Range` 头、请求头透传与剥离、debug 模式、传输头剥离、HTML 链接重写与 CSP 剥离、POST 请求体透传、CORS 预检、上游异常 502 兜底。

## License

[MIT](LICENSE) © 2026 Sharper
