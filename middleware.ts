import { next } from '@vercel/functions';

const COOKIE_NAME = 'unkernel_session';
const SESSION_MAX_AGE_S = 60 * 60 * 24 * 7; // 7 天

const ISOLATION_HEADERS: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const encoder = new TextEncoder();

interface GlobalWithProcess {
  process?: {
    env?: Record<string, string | undefined>;
  };
}

function getEnvVar(key: string): string {
  const proc = (globalThis as GlobalWithProcess).process;
  return proc?.env?.[key]?.trim() ?? '';
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function sha256(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return new Uint8Array(digest);
}

async function hmacSign(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return toBase64Url(new Uint8Array(sig));
}

async function verifyPassword(input: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(input), sha256(expected)]);
  return timingSafeEqualBytes(a, b);
}

async function createSessionToken(secret: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_S;
  const payload = String(exp);
  const sig = await hmacSign(payload, secret);
  return `${payload}.${sig}`;
}

async function verifySessionToken(token: string | null, secret: string): Promise<boolean> {
  if (!token) return false;
  const dot = token.indexOf('.');
  if (dot <= 0) return false;

  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const exp = Number(payload);
  if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) {
    return false;
  }

  const expectedSig = await hmacSign(payload, secret);
  return timingSafeEqualBytes(encoder.encode(sig), encoder.encode(expectedSig));
}

function getCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

function buildCookieHeader(value: string, maxAge: number, isHttps: boolean): string {
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...ISOLATION_HEADERS,
      ...extraHeaders,
    },
  });
}

function loginPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>登录 · unkernel Web Terminal</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0; height: 100%; width: 100%;
      background: #090c10; color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      display: flex; align-items: center; justify-content: center;
    }
    .card {
      width: min(360px, 92vw);
      padding: 26px 24px;
      background: #11161f;
      border: 1px solid #232c3b;
      border-radius: 12px;
      box-shadow: 0 20px 60px rgba(0,0,0,0.45);
    }
    .brand {
      display: flex; align-items: center; gap: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 16px; font-weight: 700; margin-bottom: 6px;
    }
    .dot {
      width: 9px; height: 9px; border-radius: 50%;
      background: #3fb950; box-shadow: 0 0 8px rgba(63,185,80,0.75);
    }
    .sub {
      margin: 0 0 18px; font-size: 12.5px; color: #8b98ab; line-height: 1.5;
    }
    label {
      display: block; font-size: 12px; color: #8b98ab; margin-bottom: 6px;
    }
    input[type="password"] {
      width: 100%; height: 38px; padding: 0 12px;
      border-radius: 8px; border: 1px solid #324056;
      background: #0c1017; color: #e6edf3;
      font-size: 14px; outline: none;
    }
    input[type="password"]:focus { border-color: #58a6ff; }
    button {
      width: 100%; height: 38px; margin-top: 14px;
      border: 1px solid #2ea043; border-radius: 8px;
      background: #1f6f36; color: #f0fff4;
      font-size: 13.5px; font-weight: 600; cursor: pointer;
    }
    button:hover:not(:disabled) { background: #268441; }
    button:disabled { opacity: 0.6; cursor: wait; }
    .err {
      min-height: 18px; margin-top: 10px;
      font-size: 12px; color: #ff7b72;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand"><span class="dot"></span><span>unkernel Web Terminal</span></div>
    <p class="sub">该站点已启用访问鉴权，输入访问口令后即可加载内核与终端。</p>
    <form id="login-form">
      <label for="pw">访问口令</label>
      <input id="pw" type="password" autocomplete="current-password" autofocus required placeholder="输入口令…" />
      <button id="submit-btn" type="submit">进入终端</button>
      <div id="err" class="err" role="alert"></div>
    </form>
  </main>
  <script>
    const form = document.getElementById('login-form');
    const pw = document.getElementById('pw');
    const btn = document.getElementById('submit-btn');
    const err = document.getElementById('err');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      try {
        const res = await fetch('/api/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: pw.value }),
        });
        if (res.ok) {
          location.replace('/');
          return;
        }
        const data = await res.json().catch(() => ({}));
        err.textContent = data.error || '口令错误，请重试';
        pw.select();
      } catch {
        err.textContent = '请求失败，请检查网络连接';
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

function isProtectedAssetPath(pathname: string): boolean {
  return (
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/distros/') ||
    /\.(wasm|erofs|ext4|js|mjs|css|map|png|svg|ico|woff2?)$/i.test(pathname)
  );
}

export default async function middleware(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const password = getEnvVar('AUTH_PASSWORD');
  const isHttps = url.protocol === 'https:';

  // 未配置 AUTH_PASSWORD 时自动关闭鉴权（兼容本地开发与公开演示）
  if (!password) {
    if (url.pathname === '/api/auth' && request.method === 'GET') {
      return jsonResponse({ enabled: false, authenticated: true });
    }
    return next({ headers: ISOLATION_HEADERS });
  }

  const secret = getEnvVar('AUTH_SECRET') || `unkernel-auth:${password}`;
  const token = getCookieValue(request.headers.get('cookie'), COOKIE_NAME);
  const authenticated = await verifySessionToken(token, secret);

  // 登录 / 登出 / 会话查询接口
  if (url.pathname === '/api/auth') {
    if (request.method === 'GET') {
      return jsonResponse({ enabled: true, authenticated });
    }
    if (request.method === 'DELETE') {
      return jsonResponse(
        { ok: true },
        200,
        { 'Set-Cookie': buildCookieHeader('', 0, isHttps) },
      );
    }
    if (request.method === 'POST') {
      let body: { password?: unknown } = {};
      try {
        body = (await request.json()) as { password?: unknown };
      } catch {
        return jsonResponse({ error: '无效的请求格式' }, 400);
      }
      const input = typeof body.password === 'string' ? body.password : '';
      if (!input || !(await verifyPassword(input, password))) {
        return jsonResponse({ error: '口令错误' }, 401);
      }
      const sessionToken = await createSessionToken(secret);
      return jsonResponse(
        { ok: true },
        200,
        { 'Set-Cookie': buildCookieHeader(sessionToken, SESSION_MAX_AGE_S, isHttps) },
      );
    }
    return jsonResponse({ error: 'Method Not Allowed' }, 405);
  }

  // 已通过鉴权：正常放行并附带跨域隔离头
  if (authenticated) {
    return next({ headers: ISOLATION_HEADERS });
  }

  // 未通过鉴权：静态资源（含 13MB unkernel.wasm 与 .erofs）直接返回 401，防止消耗流量
  const accept = request.headers.get('accept') ?? '';
  if (isProtectedAssetPath(url.pathname) || !accept.includes('text/html')) {
    return new Response('Unauthorized', {
      status: 401,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        ...ISOLATION_HEADERS,
      },
    });
  }

  // 浏览器页面导航：返回轻量暗色登录页（不加载任何前端 bundle 或 WASM）
  return new Response(loginPageHtml(), {
    status: 401,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      ...ISOLATION_HEADERS,
    },
  });
}
