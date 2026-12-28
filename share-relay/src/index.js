/**
 * unkernel 公网临时分享中继（Cloudflare Worker + SQLite Durable Object）
 *
 * 1. 终端标签页连接: GET /__tunnel/connect?id=<roomId>&token=<secret> (WebSocket)
 * 2. 同事公网访问:   ANY /s/<roomId>/<path>
 *
 * 安全说明：
 * - roomId 使用前端生成的随机短 ID；host token 用于防止别人顶掉你的房间。
 * - 响应体采用 base64 在 WebSocket 文本帧中传输，单次上限 5 MiB。
 * - 终端标签页关闭后连接自动断开，链接即刻失效。
 */

const SHARE_PREFIX = '/s/';
const REQUEST_TIMEOUT_MS = 20000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function htmlError(title, message, status = 502) {
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#090c10;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  .box{max-width:460px;margin:16px;padding:24px;border:1px solid #232c3b;border-radius:10px;background:#11161f;line-height:1.6}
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
    },
  });
}

function parseSharePath(pathname) {
  if (!pathname.startsWith(SHARE_PREFIX)) return null;
  const rest = pathname.slice(SHARE_PREFIX.length);
  const slash = rest.indexOf('/');
  const roomId = slash === -1 ? rest : rest.slice(0, slash);
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(roomId)) return null;
  return {
    roomId,
    needsTrailingSlash: slash === -1,
    path: slash === -1 ? '/' : rest.slice(slash),
  };
}

export class TunnelRoom {
  constructor(state) {
    this.state = state;
    this.hostSocket = null;
    this.hostToken = null;
    this.pending = new Map();
    this.seq = 0;
  }

  clearPending(reason) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  async fetch(request) {
    const url = new URL(request.url);

    // 1. Host 终端标签页建立反向隧道 WebSocket
    if (url.pathname === '/__tunnel/connect') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('WebSocket upgrade required', { status: 426 });
      }
      const token = url.searchParams.get('token') || '';
      if (!token || token.length < 8) {
        return new Response('Invalid token', { status: 400 });
      }
      if (this.hostSocket && this.hostToken && this.hostToken !== token) {
        return new Response('Room already owned by another session', { status: 403 });
      }

      if (this.hostSocket) {
        try {
          this.hostSocket.close(1000, 'replaced');
        } catch {
          // ignore
        }
        this.clearPending('tunnel replaced');
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      this.hostSocket = server;
      this.hostToken = token;

      server.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (msg.type === 'ping') {
          try {
            server.send(JSON.stringify({ type: 'pong' }));
          } catch {
            // ignore
          }
          return;
        }
        if (msg.type === 'res' && msg.id != null) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          entry.resolve(msg);
        }
      });

      const onClose = () => {
        if (this.hostSocket === server) {
          this.hostSocket = null;
          this.hostToken = null;
          this.clearPending('host disconnected');
        }
      };
      server.addEventListener('close', onClose);
      server.addEventListener('error', onClose);

      try {
        server.send(JSON.stringify({ type: 'ready' }));
      } catch {
        // ignore
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. 同事公网 HTTP 请求 -> 转发给在线终端标签页
    const parsed = parseSharePath(url.pathname);
    if (!parsed) {
      return new Response('Not Found', { status: 404 });
    }
    if (parsed.needsTrailingSlash) {
      return Response.redirect(`${SHARE_PREFIX}${parsed.roomId}/${url.search}`, 302);
    }

    if (!this.hostSocket) {
      return htmlError(
        '分享会话未在线',
        '发起分享的 <code>unkernel</code> 终端标签页已关闭或尚未连接，请确认对方页面仍在运行。',
        503,
      );
    }

    let bodyBase64 = '';
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength > MAX_BODY_BYTES) {
        return new Response('Payload Too Large (max 5 MiB)', { status: 413 });
      }
      bodyBase64 = bytesToBase64(buf);
    }

    const headers = {};
    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (
        lower !== 'host' &&
        lower !== 'cookie' &&
        lower !== 'origin' &&
        lower !== 'referer' &&
        !lower.startsWith('cf-') &&
        !lower.startsWith('x-forwarded-')
      ) {
        headers[key] = value;
      }
    });

    this.seq += 1;
    const reqId = this.seq;

    let reply;
    try {
      reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(reqId);
          reject(new Error('请求超时（终端页未及时响应）'));
        }, REQUEST_TIMEOUT_MS);

        this.pending.set(reqId, { resolve, reject, timer });

        try {
          this.hostSocket.send(
            JSON.stringify({
              type: 'req',
              id: reqId,
              method: request.method,
              path: `${parsed.path}${url.search}`,
              headers,
              bodyBase64,
            }),
          );
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(reqId);
          reject(err);
        }
      });
    } catch (err) {
      return htmlError(
        '转发请求失败',
        `错误：<code>${err instanceof Error ? err.message : String(err)}</code>`,
        504,
      );
    }

    if (reply.error) {
      return htmlError(
        '无法连接到终端内服务',
        `错误：<code>${reply.error}</code><br/>请确认 Linux 内的服务正在监听对应端口。`,
        502,
      );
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
    resHeaders.set('Cache-Control', 'no-store');

    const noBodyStatus = reply.status === 204 || reply.status === 304 || request.method === 'HEAD';
    const body = noBodyStatus ? null : base64ToBytes(reply.bodyBase64 || '');

    return new Response(body, {
      status: reply.status || 200,
      statusText: reply.statusText || '',
      headers: resHeaders,
    });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/' || url.pathname === '/healthz') {
      return new Response('unkernel share relay ok\n', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    if (url.pathname === '/__tunnel/connect') {
      const roomId = url.searchParams.get('id') || '';
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(roomId)) {
        return new Response('Invalid room id', { status: 400 });
      }
      const id = env.TUNNELS.idFromName(roomId);
      return env.TUNNELS.get(id).fetch(request);
    }

    const parsed = parseSharePath(url.pathname);
    if (parsed) {
      const id = env.TUNNELS.idFromName(parsed.roomId);
      return env.TUNNELS.get(id).fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
