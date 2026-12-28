import type { KernelHandle } from 'unkernel/web';

interface GuestFetchMessage {
  type: 'UNKERNEL_GUEST_FETCH';
  port: number;
  path: string;
  method: string;
  headers: Record<string, string>;
  body: ArrayBuffer | null;
}

const SW_SCRIPT = '/preview-sw.js';
const SW_SCOPE = '/preview/';

async function waitForActiveWorker(reg: ServiceWorkerRegistration): Promise<void> {
  if (reg.active?.state === 'activated') return;
  const worker = reg.installing || reg.waiting || reg.active;
  if (!worker) return;
  await new Promise<void>((resolve, reject) => {
    const onStateChange = () => {
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', onStateChange);
        resolve();
      } else if (worker.state === 'redundant') {
        worker.removeEventListener('statechange', onStateChange);
        reject(new Error('Service Worker 安装失败 (redundant)'));
      }
    };
    worker.addEventListener('statechange', onStateChange);
    // 防止在注册监听器前已完成激活
    if (worker.state === 'activated') {
      worker.removeEventListener('statechange', onStateChange);
      resolve();
    }
  });
}

/**
 * 注册用于同浏览器多标签页预览虚拟 Linux 端口的 Service Worker。
 */
export async function ensurePreviewServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }
  const reg = await navigator.serviceWorker.register(SW_SCRIPT, { scope: SW_SCOPE });
  // 注意：当前页面在 "/"，不在 "/preview/" scope 内，不能 await navigator.serviceWorker.ready（会永久挂起）
  await waitForActiveWorker(reg);
  return reg;
}

/**
 * 监听来自 preview-sw.js 的端口请求，并通过 kernel.fetch() 转发给 guest 内的 HTTP 服务。
 */
export function attachPreviewBridge(getKernel: () => KernelHandle | null): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {};
  }

  const handler = async (event: MessageEvent<GuestFetchMessage>) => {
    const data = event.data;
    const replyPort = event.ports?.[0];
    if (!data || data.type !== 'UNKERNEL_GUEST_FETCH' || !replyPort) {
      return;
    }

    const vm = getKernel();
    if (!vm) {
      replyPort.postMessage({ skipped: true });
      return;
    }

    try {
      const targetUrl = `http://127.0.0.1:${data.port}${data.path}`;
      const init: RequestInit = {
        method: data.method,
        headers: data.headers,
      };
      if (data.body && data.method !== 'GET' && data.method !== 'HEAD') {
        init.body = data.body;
      }

      const res = await vm.fetch(targetUrl, init);
      const body =
        data.method === 'HEAD' || res.status === 204 || res.status === 304
          ? null
          : await res.arrayBuffer();

      const headers: Array<[string, string]> = [];
      res.headers.forEach((value, key) => {
        headers.push([key, value]);
      });

      const reply = {
        status: res.status,
        statusText: res.statusText,
        headers,
        body,
      };
      if (body) {
        replyPort.postMessage(reply, [body]);
      } else {
        replyPort.postMessage(reply);
      }
    } catch (err) {
      replyPort.postMessage({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  navigator.serviceWorker.addEventListener('message', handler);
  return () => {
    navigator.serviceWorker.removeEventListener('message', handler);
  };
}
