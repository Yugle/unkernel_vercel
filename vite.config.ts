import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export default defineConfig({
  plugins: [react()],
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
