import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * 仅在本地 `pnpm dev` 期间代理 /api/distros，方便本地联调 Private Vercel Blob。
 * 线上部署由 Vercel 原生运行 api/distros.ts。
 */
function localBlobApiPlugin(): Plugin {
  return {
    name: 'local-blob-api',
    apply: 'serve',
    configureServer(server) {
      const env = loadEnv(server.config.mode, process.cwd(), '');
      for (const key of ['BLOB_READ_WRITE_TOKEN', 'BLOB_STORE_ID', 'VERCEL_OIDC_TOKEN']) {
        if (env[key] && !process.env[key]) {
          process.env[key] = env[key];
        }
      }

      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/api/distros')) {
          return next();
        }
        try {
          const { GET } = await import('./api/distros');
          const host = req.headers.host ?? 'localhost:5173';
          const requestHeaders = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === 'string') requestHeaders.set(k, v);
            else if (Array.isArray(v)) requestHeaders.set(k, v.join(', '));
          }
          const webReq = new Request(`http://${host}${req.url}`, {
            method: req.method ?? 'GET',
            headers: requestHeaders,
          });
          const webRes = await GET(webReq);
          res.statusCode = webRes.status;
          webRes.headers.forEach((value, key) => {
            res.setHeader(key, value);
          });
          if (!webRes.body) {
            res.end();
            return;
          }
          const reader = webRes.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) res.write(value);
          }
          res.end();
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localBlobApiPlugin()],
  optimizeDeps: {
    // 排除 unkernel 预打包，确保其内部的 new URL("./unkernel.wasm", import.meta.url) 与内联 Worker 路径正常解析
    exclude: ['unkernel'],
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    // unkernel.wasm 约 13MB，保持单独静态资源文件输出，不内联为 base64
    assetsInlineLimit: 4096,
  },
  server: {
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
});
