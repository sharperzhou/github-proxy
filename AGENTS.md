# AGENTS.md — Agent 工作指南

## 项目简介

github-proxy：Cloudflare Pages 高级模式的 GitHub 代理。解决 `*.workers.dev` 在部分网络（如国内）被 DNS 污染打不开的问题——只影响入站解析，服务器出站访问 GitHub 不受影响，因此把入口换到可达的 `*.pages.dev` 即可。

全部代理逻辑在 `public/_worker.js` 单文件内；push 到 GitHub 由 Cloudflare Pages 自动构建部署（构建命令 `npm run check`、输出 `public`）。零依赖、无构建步骤、免费版可用；**不需要**独立 Worker、Service Binding、`wrangler.toml`、付费计划。

能力：GitHub 代码与 Release 附件下载（白名单直连 / 整链代理）、GitHub API（`/api/*` → api.github.com，含 GraphQL）、任意域名转发、`Range` 断点续传、`?debug=1` 连通性测试。

## 常用命令（win32 / PowerShell，npm/npx 必须用 `npm.cmd` / `npx.cmd`）

```powershell
npm.cmd run lint       # node --check 语法校验（_worker.js 与测试文件）
npm.cmd test           # node --test 单测（全部 mock，不出网）
npm.cmd run check      # 一键校验 = lint + test；Cloudflare Pages 的构建命令即此
npm.cmd run dev        # 本地预览：npx wrangler pages dev public → http://127.0.0.1:8888
```

**改动后的必跑验证**：`npm.cmd run check`。若改动了路由或静态资源分支，再 `npm.cmd run dev` 手测三件套：`/` 返回用法提示、`/robots.txt` 返回静态资源、`/torvalds/linux?debug=1` 返回 JSON。

> PowerShell 执行策略禁止 `npm.ps1` / `npx.ps1`（报"未数字签名"），必须带 `.cmd` 后缀；npm scripts 内部由 cmd.exe 执行，脚本里写 `npx` 与 `&&` 不受影响。

## 目录结构

| 文件 | 职责 |
| --- | --- |
| `public/_worker.js` | 高级模式入口（源码即产物）：CORS 预检 → 静态资源分支 → `resolveTarget` 路由解析 → 上游 fetch → 响应头处理；导出 `default.fetch` 与纯函数 `resolveTarget` |
| `public/robots.txt` | 静态资源占位：防空目录部署失败，兼作静态资源分支的验证对象 |
| `test/proxy.test.mjs` | 单测：mock `globalThis.fetch` 与 `env.ASSETS`，覆盖路由、头部、错误兜底等场景 |
| `package.json` | 零依赖；`lint` / `test` / `check` / `dev`；`type: module` |
| `README.md` | 用户文档：用法、部署步骤、计费、扩展路线 |
| `AGENTS.md` | 本文件 |
| `LICENSE` | MIT 许可证（版权署名与 MergeInvoice-web 一致：`Copyright (c) 2026 zhouxc`） |

## 关键约束（Pages 高级模式平台规则，勿违反）

- **`_worker.js` 必须单文件**：高级模式不做打包，相对路径 `import` 会运行时报错；新逻辑写进同文件，抽成纯函数并 `export` 供测试。
- **文件名与位置固定**：必须叫 `_worker.js`、必须在构建输出目录 `public/` 根部；改名或挪动即失效。
- **`public/` 既是源码也是产物**：项目无构建步骤，Pages 直接上传该目录，不要往里放无关文件。
- **禁止创建 `functions/` 目录**：高级模式下整个 `functions/` 目录被忽略，与 `_worker.js` 二选一。
- **静态资源分支不可删**：`env.ASSETS.fetch(request)` 必须保留——平台要求 Function 显式转发静态资源请求，否则 `robots.txt` 与未来落地页永远取不到；404 时继续走代理是既定语义。
- **`index.html` 慎放**：放了 `/` 就返回落地页而非用法提示（这是期望行为，但要知道）。
- 免费版配额：100,000 请求/天（超限限流报错，不扣费）、CPU 10 ms/次（`await` 网络等待不计）、无出站流量费、`_worker.js` ≤ 1 MB、构建 500 次/月。
- **无存储**：不用 KV/D1/R2，不落盘；密钥只经 Pages 环境变量（`GITHUB_TOKEN` 设为 Secret）注入，**禁止**硬编码进 `_worker.js`。

## 路由规则（勿擅自改动）

优先级从上到下：

1. `OPTIONS` → CORS 预检；
2. `GET`/`HEAD` → 先查静态资源，命中（非 404）直接返回；
3. `/` → 用法提示；
4. `/https://...` → 整链代理（任意域名）；`/https%3A%2F%2F...` → 解码后整链；
5. `/api/*` → `https://api.github.com/*`（API 专用命名空间）；
6. `/repos/*` → `https://api.github.com/repos/*`（旧别名，保持兼容）；
7. 路径首段 ∈ 白名单（`DEFAULT_HOSTS` ∪ `EXTRA_HOSTS`）→ 该域名直连；
8. 其余 → `https://github.com` + 原路径兜底。

- **`/api/` 是唯一 API 命名空间**：不要把 `/search/`、`/users/`、`/login/` 等裸前缀映射到 api.github.com——github.com 存在同名页面路径，会被吃掉；新增 API 端点一律加 `/api/` 前缀。
- 白名单是**路径首段精确匹配**，不支持通配（`*.github.io` 这类走整链格式或 `EXTRA_HOSTS`）。
- **`resolveTarget` 返回 `{ route, target }` 对象**（不是字符串）：`route` 枚举 = `root` / `full-chain` / `full-chain-encoded` / `api` / `api-alias` / `whitelist` / `github-fallback`，静态资源分支为 `asset`。其中 `whitelist` 即「直连」，`github-fallback` 与整链类即「代理」。
- **路由观测勿删**：每个响应都带 `X-Proxy-Route` 头，`?debug=1` 一律返回 JSON（`route` / `target` / `status` / `ms` / `url` / `token` / `range`，且不返回内容体）——这是区分直连与代理的手段；改动路由时必须同步更新该头、debug 字段与测试。
- `?debug=1` 会连同查询串发给上游（既定行为，勿"顺手优化"掉）。
- `Range` 头透传（断点续传）与 4 个传输头剥离（`content-encoding` / `content-length` / `transfer-encoding` / `connection`）勿删。

## 踩过的坑

- **原版 work.js 白名单分支拼接错误**：`'https://' + host + pathname.slice(1)` 把域名拼了两次（`https://raw.githubusercontent.comraw.githubusercontent.com/...`），生成非法 URL 必然 502——即原版的白名单直连其实从未正常工作过（整链格式与 github.com 兜底不受影响）。正确写法是 `pathname.slice(1 + host.length)`（跳过首斜杠 + 域名全长），单测已覆盖，**勿回退**。
- **静态资源响应头可能不可变**：给 asset 补 `X-Proxy-Route` 必须用 try/catch 包裹，失败就原样返回，绝不能因此让请求失败。
- **强杀 `npm run dev` 会留下孤儿 workerd**：wrangler 会自动重启被杀的运行时（日志表现 "crash #1, being restarted"），须先按命令行匹配 `wrangler|pages dev` 杀掉 node 父进程，再清 workerd，否则端口一直被占。
- **PowerShell 的 npm/npx**：必须 `npm.cmd` / `npx.cmd`，见「常用命令」。
- **`AbortSignal.timeout(30000)` 不会拖住 `node --test` 退出**（定时器不持有事件循环，实测 0.1s 结束），测试里无需清理。
- **测试禁止真实出网**：`worker.fetch` 裸调全局 `fetch`，用 `mockFetch` 替换 `globalThis.fetch` 并在 `afterEach` 还原；`env.ASSETS` 用假对象注入。
- 本地 `npm run dev` 首次运行需联网下载 wrangler（已缓存于 npx 缓存）。

## 代码风格与编码

- **注释一律用中文**（源码与测试都要有注释）。
- **文件编码 UTF-8 无 BOM**：中文 Windows 默认 GBK，禁止依赖默认编码读写文件；PowerShell 写文件必须显式 `-Encoding utf8`。
- **换行**：仓库本地 `core.autocrlf=true`，提交时规范化为 LF 入库（与 MergeInvoice-web 一致），不加 `.gitattributes`，不要手动强制转换工作区换行。
- **语法基线为 Cloudflare Workers 运行时**（现代 V8）：可用 ES2022+；但 `public/_worker.js` 中**禁止 Node 专属 API**（`node:*` 模块、`process` 等，运行时不存在），测试文件跑在 Node 上不受限。
- 测试文件命名 `*.test.mjs`，由 `node --test` 自动发现。

## 部署（自动构建）

- Cloudflare Pages 连 GitHub 仓库 `main` 分支，构建设置：Build command `npm run check`、Build output directory `public`、Root directory 留空、Framework preset None。
- push `main` → 自动部署；Pull Request → 独立 preview 预览地址。
- 环境变量在项目 Settings → Variables and Secrets：`GITHUB_TOKEN`（Secret，提升 API 速率限制）、`EXTRA_HOSTS`（额外白名单，逗号分隔）；改动在下一次部署生效。
- 方案背景与三方案对比见 `README.md`「为什么是 Pages 而不是独立 Worker」。

## Git

分支 `main`；`.gitignore` 忽略 `node_modules/`、`.wrangler/`，不提交依赖与本地缓存。**未经用户明确要求不要 commit/push**。

### 提交消息规范（Conventional Commits，摘要用中文）

```text
<type>(<scope>): <摘要，中文，≤50字，不加句号>

<可选正文：以 - 列出关键要点>
```

- `type`：`feat`（新功能/行为变化）、`fix`（缺陷修复）、`docs`（仅文档）、`refactor`（无行为变化重构）、`test`（测试增改）、`chore`（构建/依赖/杂项）、`style`（格式/注释）
- `scope` 可选：`proxy`（路由与转发逻辑）/ `api` / `deploy` / `test` / `docs`
- 摘要精确描述"做了什么"，不写"更新/修改"等模糊词；一次提交只表达一个主题
- 提交消息文件须为 UTF-8（用 `git commit -F` 传入文件可避免命令行转码问题）
