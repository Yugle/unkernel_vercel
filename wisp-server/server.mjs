import http from 'node:http';
import { server as wisp } from '@mercuryworkshop/wisp-js/server';

const PORT = Number(process.env.PORT || 8080);
const HOST = '0.0.0.0';

// 可选：限制允许的 WebSocket 路径（如 "/my-secret/"），留空则允许所有路径
const RAW_WISP_PATH = (process.env.WISP_PATH || '').trim();
const WISP_PATH = RAW_WISP_PATH
  ? `/${RAW_WISP_PATH.replace(/^\/+|\/+$/g, '')}/`
  : '';

// 可选：限制允许的来源域名，逗号分隔（如 "https://unkernel-vercel.vercel.app"）
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

// 安全默认配置：禁止代理到服务器内网与本机回环地址
wisp.options.allow_direct_ip = true;
wisp.options.allow_private_ips = false;
wisp.options.allow_loopback_ips = false;
wisp.options.allow_tcp_streams = true;
wisp.options.allow_udp_streams = true;
// 使用 Wisp v1 握手（首包直接发送 CONTINUE stream 0），与 unkernel 浏览器客户端完全兼容
wisp.options.wisp_version = 1;

function rejectUpgrade(socket, statusLine) {
  socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

const httpServer = http.createServer((req, res) => {
  if (req.url === '/healthz' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('wisp ok\n');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found\n');
});

httpServer.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  if (WISP_PATH && !url.pathname.startsWith(WISP_PATH)) {
    rejectUpgrade(socket, '404 Not Found');
    return;
  }

  if (ALLOWED_ORIGINS.length > 0) {
    const origin = (req.headers.origin || '').replace(/\/+$/, '');
    if (!ALLOWED_ORIGINS.includes(origin)) {
      rejectUpgrade(socket, '403 Forbidden');
      return;
    }
  }

  wisp.routeRequest(req, socket, head);
});

httpServer.listen(PORT, HOST, () => {
  console.log(
    `[wisp-server] listening on ${HOST}:${PORT} (path=${WISP_PATH || '/*'}, origins=${ALLOWED_ORIGINS.length ? ALLOWED_ORIGINS.join(',') : '*'})`,
  );
});
