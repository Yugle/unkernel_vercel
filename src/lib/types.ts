import type { BootProgress, SupportReport } from 'unkernel/web';

export type KernelStatus = 'idle' | 'loading' | 'running' | 'exited' | 'error';

export type DistroMode = 'blob' | 'local-default' | 'url' | 'file' | 'base';

export interface BlobDistroItem {
  pathname: string;
  size: number;
  uploadedAt: string;
}

export interface LogEntry {
  id: number;
  time: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface EnvCapabilities {
  support: SupportReport;
  crossOriginIsolated: boolean;
  sharedMemory: boolean;
  workerCpuBlocker?: string;
}

export interface DefaultImageProbe {
  state: 'checking' | 'found' | 'missing';
  size?: number;
  detail?: string;
}

export interface BootStateMeta {
  progressLabel: string;
  progressPercent: number | null;
  memoryMiB?: number;
  memory64?: boolean;
  mode?: 'worker' | 'inline';
  distroLabel?: string;
  cmdline?: string;
  cpus?: number;
}

export function formatBootProgress(p: BootProgress): { label: string; percent: number | null } {
  switch (p.stage) {
    case 'worker':
      return {
        label: p.jspi ? 'Worker 已就绪 (JSPI 启用)' : 'Worker 已就绪 (无 JSPI)',
        percent: null,
      };
    case 'download': {
      const target = p.what === 'kernel' ? '内核 WASM' : 'initrd';
      if (p.total > 0) {
        const pct = Math.min(100, Math.round((p.loaded / p.total) * 100));
        const loadedMb = (p.loaded / (1024 * 1024)).toFixed(1);
        const totalMb = (p.total / (1024 * 1024)).toFixed(1);
        return { label: `下载${target} ${loadedMb}/${totalMb} MiB (${pct}%)`, percent: pct };
      }
      const loadedMb = (p.loaded / (1024 * 1024)).toFixed(1);
      return { label: `下载${target} ${loadedMb} MiB…`, percent: null };
    }
    case 'compile':
      return { label: '正在编译 WebAssembly 模块…', percent: null };
    case 'compiled':
      return {
        label: `编译完成 (${Math.round(p.ms)} ms, ${p.memory64 ? 'memory64' : 'memory32'})`,
        percent: null,
      };
    case 'memory':
      return { label: `分配内存 ${p.mib} MiB (${p.memory64 ? '64-bit' : '32-bit'})`, percent: null };
    case 'instantiate':
      return { label: '实例化内核模块…', percent: null };
    case 'start':
      return { label: '正在引导 Linux 内核…', percent: 100 };
  }
}
