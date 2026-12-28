/* eslint-disable no-restricted-globals */
/**
 * 轻量同源 Service Worker：
 * 拦截 /preview/<port>/<path> 请求，转发给当前浏览器中正在运行 unkernel 的标签页，
 * 由该标签页调用 vm.fetch("http://127.0.0.1:<port><path>") 并通过 MessageChannel 回传响应。
 * 全程纯浏览器本地通信，零服务端流量。
 */

const PREVIEW_PREFIX = '/preview/';
const REQUEST_TIMEOUT_MS = 20000;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function parsePreviewTarget(pathname) {
  if (!pathname.startsWith(PREVIEW_PREFIX)) return null;
  const rest = pathname.slice(PREVIEW_PREFIX.length);
  const slash = rest.indexOf('/');
  const portStr = slash === -1 ? rest : rest.slice(0, slash);
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return {
    port,
    needsTrailingSlash: slash === -1,
    path: slash === -1 ? '/' : rest.slice(slash),
  };
}

function htmlError(title, message, status = 502) {
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#090c10;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  .box{max-width:460px;padding:24px;border:1px solid #232c3b;border-radius:10px;background:#11161f;line-height:1.6}
  h2{margin:0 0 8px;font-size:16px;color:#ff7b72}
  p{margin:0;font-size:13px;color:#8b98ab}
  code{background:#0c1017;padding:2px 6px;border-radius:4px;color:#79c0ff}
</style></head>
<body><div class="box"><h2>${title}</h2><p>${message}</p></div></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}

async function queryWindowClient(client, payload) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new Error('timeout'));
    }, REQUEST_TIMEOUT_MS);

    channel.port1.onmessage = (ev) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ev.data);
    };

    try {
      client.postMessage(payload, [channel.port2]);
    } catch (err) {
      clearTimeout(timer);
      channel.port1.close();
      reject(err);
    }
  });
}

async function forwardToKernelTab(request, target) {
  const url = new URL(request.url);
  if (target.needsTrailingSlash) {
    return Response.redirect(`${PREVIEW_PREFIX}${target.port}/${url.search}`, 302);
  }

  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const candidateClients = clients.filter((c) => {
    try {
      return !new URL(c.url).pathname.startsWith(PREVIEW_PREFIX);
    } catch {
      return false;
    }
  });

  if (candidateClients.length === 0) {
    return htmlError(
      '未找到运行中的 unkernel 终端标签页',
      '请先保持 <code>unkernel</code> 终端标签页打开并启动内核，然后刷新本页面。',
      503,
    );
  }

  const headers = {};
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower !== 'host' && lower !== 'cookie' && lower !== 'origin' && lower !== 'referer') {
      headers[key] = value;
    }
  });

  let body = null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    try {
      body = await request.arrayBuffer();
    } catch {
      body = null;
    }
  }

  const payload = {
    type: 'UNKERNEL_GUEST_FETCH',
    port: target.port,
    path: `${target.path}${url.search}`,
    method: request.method,
    headers,
    body,
  };

  let lastError = '没有检测到正在运行的 Linux 内核实例';
  for (const client of candidateClients) {
    try {
      const reply = await queryWindowClient(client, payload);
      if (!reply || reply.skipped) continue;
      if (reply.error) {
        lastError = reply.error;
        continue;
      }

      const resHeaders = new Headers();
      if (Array.isArray(reply.headers)) {
        for (const [k, v] of reply.headers) {
          const lower = String(k).toLowerCase();
          if (
            lower === 'content-length' ||
            lower === 'content-encoding' ||
            lower === 'transfer-encoding' ||
            lower === 'connection'
          ) {
            continue;
          }
          resHeaders.append(k, v);
        }
      }
      resHeaders.set('Cross-Origin-Resource-Policy', 'same-origin');
      resHeaders.set('Cross-Origin-Embedder-Policy', 'require-corp');
      resHeaders.set('Cross-Origin-Opener-Policy', 'same-origin');
      resHeaders.set('Cache-Control', 'no-store');

      const noBodyStatus = reply.status === 204 || reply.status === 304 || request.method === 'HEAD';
      return new Response(noBodyStatus ? null : reply.body, {
        status: reply.status || 200,
        statusText: reply.statusText || '',
        headers: resHeaders,
      });
    } catch (err) {
      lastError = err && err.message ? err.message : String(err);
    }
  }

  return htmlError(
    `无法连接到 Linux 端口 ${target.port}`,
    `错误：<code>${lastError}</code><br/>请确认终端内服务正在监听 <code>0.0.0.0:${target.port}</code> 或 <code>127.0.0.1:${target.port}</code>。`,
    502,
  );
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  const target = parsePreviewTarget(url.pathname);
  if (!target) return;
  event.respondWith(forwardToKernelTab(event.request, target));
});
