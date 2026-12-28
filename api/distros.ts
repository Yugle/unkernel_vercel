import { get, list } from '@vercel/blob';

const ISOLATION_HEADERS: Record<string, string> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

interface GlobalWithProcess {
  process?: {
    env?: Record<string, string | undefined>;
  };
}

function getEnvVar(key: string): string {
  return (globalThis as GlobalWithProcess).process?.env?.[key]?.trim() ?? '';
}

function isAllowedDistroPath(pathname: string): boolean {
  if (!pathname || pathname.startsWith('/') || pathname.includes('..') || pathname.includes('\\')) {
    return false;
  }
  return /\.(erofs|ext4)$/i.test(pathname);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...ISOLATION_HEADERS,
    },
  });
}

function isBlobConfigured(): boolean {
  // @vercel/blob v3 同时支持传统 BLOB_READ_WRITE_TOKEN 和新版 Vercel OIDC (BLOB_STORE_ID)
  return Boolean(getEnvVar('BLOB_READ_WRITE_TOKEN') || getEnvVar('BLOB_STORE_ID'));
}

/**
 * Vercel Serverless Function: /api/distros
 * 受 middleware.ts 鉴权保护（未登录请求已在边缘层被 401 拦截）。
 *
 * - GET /api/distros                    -> 列出 Private Blob Store 中的 .erofs/.ext4 镜像
 * - GET /api/distros?pathname=<path>    -> 从 Private Blob Store 读取单个镜像流（支持 ETag / 304）
 */
export async function GET(request: Request): Promise<Response> {
  if (!isBlobConfigured()) {
    return jsonResponse({ enabled: false, items: [] });
  }

  const url = new URL(request.url);
  const pathname = url.searchParams.get('pathname');

  // 列出镜像
  if (!pathname) {
    try {
      const result = await list({ limit: 100 });
      const items = result.blobs
        .filter((b) => isAllowedDistroPath(b.pathname))
        .map((b) => ({
          pathname: b.pathname,
          size: b.size,
          uploadedAt: b.uploadedAt instanceof Date ? b.uploadedAt.toISOString() : String(b.uploadedAt),
        }))
        .sort((a, b) => {
          const aAlpine = /alpine/i.test(a.pathname) ? 0 : 1;
          const bAlpine = /alpine/i.test(b.pathname) ? 0 : 1;
          if (aAlpine !== bAlpine) return aAlpine - bAlpine;
          return a.pathname.localeCompare(b.pathname);
        });

      return jsonResponse({ enabled: true, items });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse({ enabled: true, items: [], error: message }, 500);
    }
  }

  // 读取单个私有镜像
  if (!isAllowedDistroPath(pathname)) {
    return jsonResponse({ error: '无效的镜像路径（仅允许 .erofs / .ext4）' }, 400);
  }

  try {
    const ifNoneMatch = request.headers.get('if-none-match') ?? undefined;
    const result = await get(pathname, {
      access: 'private',
      ifNoneMatch,
    });

    if (!result) {
      return jsonResponse({ error: `未找到镜像: ${pathname}` }, 404);
    }

    const etag = result.headers.get('etag');

    if (result.statusCode === 304) {
      const headers = new Headers({
        'Cache-Control': 'private, max-age=3600',
        ...ISOLATION_HEADERS,
      });
      if (etag) headers.set('ETag', etag);
      return new Response(null, { status: 304, headers });
    }

    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
      ...ISOLATION_HEADERS,
    });
    // Vercel Blob 开启 Brotli/chunked 传输时，result.blob.size 可能为 0；
    // 绝不能下发 Content-Length: 0，否则浏览器会把响应截断为空文件。
    if (result.blob.size > 0) {
      headers.set('Content-Length', String(result.blob.size));
    }
    if (etag) headers.set('ETag', etag);

    return new Response(result.stream, {
      status: 200,
      headers,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonResponse({ error: `读取私有镜像失败: ${message}` }, 500);
  }
}
