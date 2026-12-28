# unkernel Web Terminal

基于 **Vite + React + TypeScript + xterm.js** 构建的纯前端 Web 终端，用于在浏览器中运行 [`unkernel`](https://github.com/pithings/unkernel)（WebAssembly Linux 内核），已内置 **Vercel Edge Middleware 鉴权** 与 **Private Vercel Blob** 私有镜像接入。

## 功能特性

- 严格基于当前安装的 `unkernel/web` API 与 `@vercel/blob@3` API
- `@xterm/xterm` + `@xterm/addon-fit` 暗色极客终端，占满视口且随窗口自动 `fit()` 并同步内核 `SIGWINCH`
- 支持五种镜像来源：
  1. **Vercel Blob**（推荐，绑定 `BLOB_READ_WRITE_TOKEN` 后自动出现）：通过 [`api/distros.ts`](./api/distros.ts) 从你的 **Private Vercel Blob Store** 读取列表并按流下载（支持 `ETag` / `304`，标签页内缓存，点击「重启」零重复流量）
  2. **默认镜像**：自动检测 `public/distros/alpine.erofs`（可通过 `VITE_DEFAULT_DISTRO_URL` 改指向外部 CDN/R2）
  3. **外部 URL**：填入支持 CORS + HTTP `Range` + `CORP` 的 `.erofs` / `.ext4` 镜像地址
  4. **本地文件**：通过 `File.slice()` 按块只读本地 `.erofs` / `.ext4` 文件，无需上传
  5. **Base Shell**：无需镜像，直接引导 `unkernel.wasm` 内置最小 Linux initramfs
- **Vercel 边缘鉴权**（[`middleware.ts`](./middleware.ts)）：
  - 在 Vercel 环境变量配置 `AUTH_PASSWORD` 后自动启用；未登录请求连 `13 MB` 的 `unkernel.wasm`、`/distros/*` 和 `/api/distros` 都会在边缘层被直接返回 `401`。
  - 未配置 `AUTH_PASSWORD`（如本地 `pnpm dev`）时自动关闭鉴权。

## 上传镜像到 Private Vercel Blob

1. 在 Vercel 控制台打开你的 Private Blob Store（例如 `unkernel_wasm`），点击右上角 **`Connect to Project`** 绑定本项目（会自动注入 `BLOB_READ_WRITE_TOKEN`）。
2. 本地拉取环境变量：
   ```bash
   vercel link
   vercel env pull .env.local
   ```
3. 使用内置脚本一键上传官方镜像（或上传本地 `.erofs` / `.ext4` 文件）：
   ```bash
   # 自动从对应版本的 GitHub Release 下载 Alpine (3.86 MiB) 并上传到 distros/alpine.erofs
   pnpm upload:distro alpine

   # 如需 Debian (74.2 MiB)：
   pnpm upload:distro debian

   # 或上传本地文件：
   pnpm upload:distro ./alpine.erofs
   ```
4. 重新部署或刷新页面，登录后顶部会自动出现 **Vercel Blob** 选项并列出已上传的镜像。

> **说明**：Private Blob 每次读取通过 `/api/distros` 整文件流式返回（不支持 Range），对于 `alpine.erofs`（3.86 MiB）非常快且只消耗 1 次 Blob 读取操作；前端会缓存字节数据并配合 `ETag` / `304`。若频繁使用 `debian.erofs`（74.2 MiB），建议配合浏览器缓存或按需托管在 Cloudflare R2（免费 10 GB + $0 出站流量）。

## 本地开发与构建

```bash
pnpm install
pnpm dev
pnpm run build
pnpm preview
```

（本地 `pnpm dev` / `pnpm preview` 不执行 Vercel `middleware.ts` 与 `api/distros.ts`，前端会自动隐藏/降级相关选项；如需本地联调 Vercel Serverless / Middleware，可使用 `vercel dev`。）

## 环境变量说明（参考 [`.env.example`](./.env.example)）

| 变量名 | 作用 |
| --- | --- |
| `AUTH_PASSWORD` | 访问口令（设置后开启边缘鉴权） |
| `AUTH_SECRET` | Cookie HMAC 签名密钥（可选，建议填写随机串） |
| `BLOB_READ_WRITE_TOKEN` | Vercel Private Blob Store 读写令牌（`Connect to Project` 自动注入） |
| `VITE_DEFAULT_DISTRO_URL` | 可选，指定外部镜像默认 URL |

## 响应头与路由说明

[`vercel.json`](./vercel.json) 已自动配置全局 `COOP` / `COEP` / `CORP`、`.wasm` 的 `Content-Type: application/wasm`，以及排除 `/api/`、`/assets/`、`/distros/` 和带后缀静态文件的 SPA 重写规则。
