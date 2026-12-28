import { F_RO, probeDistro, type BlockDevice } from 'unkernel/web';

/**
 * 基于浏览器 File.slice() 的只读块设备封装。
 * 无需将整个 .erofs/.ext4 镜像一次性读入内存，按需读取指定字节区间。
 */
export class FileSliceDisk implements BlockDevice {
  readonly file: File;
  readonly size: number;
  readonly readOnly = true;
  readonly flags = F_RO;
  readonly blockSize = 512;

  constructor(file: File) {
    this.file = file;
    // BlockDevice.size 必须是 512 字节的整数倍
    this.size = Math.floor(file.size / 512) * 512;
  }

  async read(off: number, views: Uint8Array[]): Promise<void> {
    const total = views.reduce((sum, v) => sum + v.byteLength, 0);
    if (total === 0) return;

    const end = Math.min(off + total, this.file.size);
    const slice = end > off ? new Uint8Array(await this.file.slice(off, end).arrayBuffer()) : new Uint8Array(0);

    let cursor = 0;
    for (const view of views) {
      const len = view.byteLength;
      if (cursor >= slice.byteLength) {
        view.fill(0);
      } else {
        const take = Math.min(len, slice.byteLength - cursor);
        view.set(slice.subarray(cursor, cursor + take), 0);
        if (take < len) {
          view.fill(0, take);
        }
      }
      cursor += len;
    }
  }

  write(): never {
    throw new Error('FileSliceDisk is read-only');
  }
}

/**
 * 读取本地镜像文件头部 64 KiB，校验是否为 unkernel 支持的 erofs / ext4 文件系统。
 */
export async function inspectLocalImage(file: File): Promise<{
  fs: 'erofs' | 'ext4';
  label: string;
  uuid: string;
} | null> {
  const headSize = Math.min(file.size, 65536);
  const buf = new Uint8Array(await file.slice(0, headSize).arrayBuffer());
  return probeDistro(buf);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

/**
 * 基于内存 Uint8Array 的只读块设备封装（用于从 Private Vercel Blob 拉取后的镜像）。
 */
export class MemoryBlockDisk implements BlockDevice {
  readonly data: Uint8Array;
  readonly size: number;
  readonly readOnly = true;
  readonly flags = F_RO;
  readonly blockSize = 512;

  constructor(data: Uint8Array) {
    this.data = data;
    this.size = Math.floor(data.byteLength / 512) * 512;
  }

  read(off: number, views: Uint8Array[]): void {
    let cursor = off;
    for (const view of views) {
      const len = view.byteLength;
      if (cursor >= this.data.byteLength) {
        view.fill(0);
      } else {
        const take = Math.min(len, this.data.byteLength - cursor);
        view.set(this.data.subarray(cursor, cursor + take), 0);
        if (take < len) {
          view.fill(0, take);
        }
      }
      cursor += len;
    }
  }

  write(): never {
    throw new Error('MemoryBlockDisk is read-only');
  }
}

/**
 * 流式拉取私有镜像并实时上报下载进度。
 */
export async function fetchImageWithProgress(
  url: string,
  expectedSize: number,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const res = await fetch(url, { signal, cache: 'no-store' });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) detail = data.error;
    } catch {
      // ignore
    }
    throw new Error(`下载镜像失败: ${detail}`);
  }

  const headerLen = Number(res.headers.get('content-length') ?? '0');
  const total = headerLen > 0 ? headerLen : expectedSize;

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    onProgress(buf.byteLength, total || buf.byteLength);
    return buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, total);
    }
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (merged.byteLength === 0) {
    const ct = res.headers.get('content-type') ?? 'unknown';
    const cl = res.headers.get('content-length') ?? 'none';
    const dist = res.headers.get('x-distro-path') ?? 'none';
    throw new Error(
      `下载到的镜像为空（0 字节，status=${res.status}, content-type=${ct}, content-length=${cl}, x-distro-path=${dist}）`,
    );
  }
  return merged;
}
