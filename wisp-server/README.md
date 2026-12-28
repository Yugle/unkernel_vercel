# unkernel Wisp Server（Render 免费部署）

用于给浏览器里的 `unkernel` 提供可直连、无 Cloudflare IP 限制的 Wisp WebSocket 代理（支持所有 HTTP/HTTPS 站点与 `apk update` / `apt update`）。

## Render 一键部署步骤

1. 登录 [Render](https://render.com/) → **New + → Web Service**。
2. 选择仓库 **`Yugle/unkernel_vercel`**。
3. 填写关键配置：
   - **Root Directory**: `wisp-server`
   - **Language / Runtime**: `Docker`
   - **Instance Type**: `Free`
4. 可选环境变量（强烈建议加 `ALLOWED_ORIGINS` 防止别人白嫖）：
   - `ALLOWED_ORIGINS`: `https://unkernel-vercel.vercel.app`
   - `WISP_PATH`: 自定义秘密路径（例如 `/my-secret-123/`），填了后前端 `VITE_WISP_URL` 需填 `wss://<你的-render-域名>/my-secret-123/`
5. 点 **Deploy Web Service**，完成后会得到地址：
   ```text
   https://<你的服务名>.onrender.com
   ```
6. 把它换成 **`wss://`** 加末尾 `/` 填入 Vercel 环境变量 **`VITE_WISP_URL`** 并 **Redeploy**：
   ```text
   wss://<你的服务名>.onrender.com/
   ```
