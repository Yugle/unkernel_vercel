# unkernel 公网临时分享中继（Cloudflare Workers + Durable Objects）

使用 Cloudflare **免费版**即可运行（`new_sqlite_classes` SQLite-backed Durable Object）。

## 部署步骤

1. 在此目录部署（复用你之前登录过 Cloudflare 的 `wrangler`）：
   ```bash
   cd /root/.gemini/antigravity/scratch/unkernel-web/share-relay
   npx --prefix /root/.gemini/antigravity/scratch/wisp-rs/test wrangler deploy
   ```
2. 因为国内直连 `*.workers.dev` 会被污染，部署完在 Cloudflare 控制台：
   - **Workers & Pages → `unkernel-share` → Settings → Domains & Routes → Add → Custom Domain**
   - 绑定一个子域名，例如：**`share.ourdecade.dpdns.org`**
3. 等 SSL 证书签发变 `Active` 后，打开 `https://share.ourdecade.dpdns.org/` 看到 `unkernel share relay ok` 即成功。
4. 在 Vercel 项目 **Settings → Environment Variables** 新增（Type 选 `Config`）：
   ```text
   VITE_SHARE_RELAY_URL=https://share.ourdecade.dpdns.org
   ```
   然后 Redeploy 一次。

## 使用方法

1. 在 `linux.ourdecade.cn` 启动你的服务（如 `python -m http.server 8080`）。
2. 点顶部工具栏 **「公网分享」** → 输入 `8080`。
3. 界面顶部会显示临时公网链接 `https://share.ourdecade.dpdns.org/s/<随机ID>/`，直接复制发给同事即可访问（保持终端标签页开着；关掉或点「停止分享」链接立刻失效）。

## 限制

- 单次响应体上限 **5 MiB**（适合临时预览网页、调试 API、分享小文件）。
- 仅在发起分享的终端标签页在线期间有效。
