import type { KernelHandle } from 'unkernel/web';

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  if (!b64) return new Uint8Array(new ArrayBuffer(0));
  const binary = atob(b64);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function randomId(length: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

export function normalizeRelayBaseUrl(raw: string): string {
  let trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^wss:\/\//i.test(trimmed)) {
    trimmed = trimmed.replace(/^wss:\/\//i, 'https://');
  } else if (/^ws:\/\//i.test(trimmed)) {
    trimmed = trimmed.replace(/^ws:\/\//i, 'http://');
  } else if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  return trimmed;
}

export interface ShareSession {
  shareUrl: string;
  port: number;
  stop: () => void;
}

interface RelayRequestMsg {
  type: 'req';
  id: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

/**
 * 与 Cloudflare Durable Object 中继建立反向 WebSocket 隧道，
 * 把公网 /s/<roomId>/* 请求转发到当前浏览器内 Linux 的 127.0.0.1:<port>。
 */
export async function startShareTunnel(opts: {
  relayBaseUrl: string;
  port: number;
  getKernel: () => KernelHandle | null;
  onLog?: (msg: string, level?: 'info' | 'warn' | 'error') => void;
  onClosed?: () => void;
}): Promise<ShareSession> {
  const httpBase = normalizeRelayBaseUrl(opts.relayBaseUrl);
  if (!httpBase) {
    throw new Error('请输入有效的分享中继域名');
  }

  const wsBase = httpBase.replace(/^http/i, 'ws');
  const roomId = randomId(12);
  const token = randomId(24);
  const wsUrl = `${wsBase}/__tunnel/connect?id=${roomId}&token=${token}`;
  const shareUrl = `${httpBase}/s/${roomId}/`;

  const ws = new WebSocket(wsUrl);
  let closedByUser = false;
  let pingTimer: number | null = null;

  const cleanup = () => {
    if (pingTimer !== null) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error('连接分享中继超时，请检查域名是否可达'));
      }
    }, 10000);

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg: Partial<Omit<RelayRequestMsg, 'type'>> & { type?: string };
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'ready' && !settled) {
        settled = true;
        window.clearTimeout(timer);
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
        resolve();
        return;
      }

      if (msg.type === 'req' && typeof msg.id === 'number' && typeof msg.method === 'string' && typeof msg.path === 'string') {
        void (async () => {
          const vm = opts.getKernel();
          if (!vm) {
            ws.send(JSON.stringify({ type: 'res', id: msg.id, error: '内核尚未运行' }));
            return;
          }
          try {
            const init: RequestInit = {
              method: msg.method,
              headers: msg.headers ?? {},
            };
            if (msg.bodyBase64 && msg.method !== 'GET' && msg.method !== 'HEAD') {
              init.body = base64ToBytes(msg.bodyBase64);
            }
            const res = await vm.fetch(`http://127.0.0.1:${opts.port}${msg.path}`, init);
            const headers: Array<[string, string]> = [];
            res.headers.forEach((value, key) => {
              headers.push([key, value]);
            });
            let bodyBase64 = '';
            if (msg.method !== 'HEAD' && res.status !== 204 && res.status !== 304) {
              const bytes = new Uint8Array(await res.arrayBuffer());
              if (bytes.byteLength > MAX_RESPONSE_BYTES) {
                ws.send(
                  JSON.stringify({
                    type: 'res',
                    id: msg.id,
                    status: 502,
                    headers: [['Content-Type', 'text/plain; charset=utf-8']],
                    bodyBase64: bytesToBase64(new TextEncoder().encode('Response too large (max 5 MiB)')),
                  }),
                );
                return;
              }
              bodyBase64 = bytesToBase64(bytes);
            }
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'res',
                  id: msg.id,
                  status: res.status,
                  statusText: res.statusText,
                  headers,
                  bodyBase64,
                }),
              );
            }
          } catch (err) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'res',
                  id: msg.id,
                  error: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          }
        })();
      }
    };

    ws.onerror = () => {
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        reject(new Error('无法连接到分享中继 WebSocket'));
      }
    };

    ws.onclose = () => {
      cleanup();
      if (!settled) {
        settled = true;
        window.clearTimeout(timer);
        reject(new Error('分享中继连接已关闭'));
      } else if (!closedByUser) {
        opts.onLog?.('公网分享隧道已断开', 'warn');
        opts.onClosed?.();
      }
    };
  });

  return {
    shareUrl,
    port: opts.port,
    stop: () => {
      closedByUser = true;
      cleanup();
      try {
        ws.close(1000, 'user stopped');
      } catch {
        // ignore
      }
    },
  };
}
