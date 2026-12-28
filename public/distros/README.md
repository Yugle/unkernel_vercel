# Distro 镜像目录 (`public/distros/`)

## 官方镜像实际体积（`v0.3.0-261211-8c60aa6`）

| 发行版 | 文件名 | 大小 | 建议托管方式 |
| --- | --- | --- | --- |
| Alpine Linux 3.24.4 | `alpine.erofs` | **3.86 MiB** | 可直接放 `public/distros/alpine.erofs`，或放 R2 |
| Debian 13.7 | `debian.erofs` | **74.2 MiB** | **推荐放 Cloudflare R2 / S3**，不要塞进 Git/Vercel |

官方 Release 地址：
`https://github.com/pithings/unkernel/releases/download/v0.3.0-261211-8c60aa6/`

## 推荐方案

1. **轻量省心（推荐入门）**：只下载 `alpine.erofs`（仅 ~3.9 MiB）放入 `public/distros/alpine.erofs`，前端默认即会自动加载。
2. **零 Vercel 大文件流量（推荐长期）**：将 `alpine.erofs` / `debian.erofs` 上传到 **Cloudflare R2**（免费 10 GB 存储 + **$0 出站流量**），并配置以下响应头：
   - `Access-Control-Allow-Origin: https://<你的 Vercel 域名>`（或 `*`）
   - `Access-Control-Expose-Headers: Content-Length, Content-Range, ETag, Accept-Ranges`
   - `Accept-Ranges: bytes`
   - `Cross-Origin-Resource-Policy: cross-origin`（因为本站启用了 `COEP: require-corp`）
   然后在 Vercel 环境变量中设置 `VITE_DEFAULT_DISTRO_URL=https://<你的 R2 域名>/alpine.erofs`。
3. **免托管方案**：不放任何镜像，直接选择「**Base Shell**」运行内置 initramfs，或用「**本地文件**」直接读取你电脑上的 `.erofs`（按块读取，不上传服务器）。
