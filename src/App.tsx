import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import {
  checkSupport,
  createKernel,
  dataDiskInfo,
  resetDataDisk,
  sharedMemoryAvailable,
  webCpuBlocker,
  type CreateKernelOptions,
  type DisplayMode,
  type KernelHandle,
} from 'unkernel/web';
import { DisplayPanel } from './components/DisplayPanel';
import { downloadFileFromGuest, uploadFileToGuest } from './lib/guestFiles';
import {
  FileSliceDisk,
  MemoryBlockDisk,
  fetchImageWithProgress,
  formatBytes,
  inspectLocalImage,
} from './lib/fileDisk';
import { attachPreviewBridge, ensurePreviewServiceWorker } from './lib/guestPreview';
import { normalizeRelayBaseUrl, startShareTunnel, type ShareSession } from './lib/guestShare';
import {
  formatBootProgress,
  type BlobDistroItem,
  type BootStateMeta,
  type DefaultImageProbe,
  type DistroMode,
  type EnvCapabilities,
  type KernelStatus,
  type LogEntry,
} from './lib/types';

const CONFIGURED_DISTRO_URL = (import.meta.env.VITE_DEFAULT_DISTRO_URL as string | undefined)?.trim() ?? '';
const DEFAULT_DISTRO_URL = CONFIGURED_DISTRO_URL || '/distros/alpine.erofs';
const IS_REMOTE_DEFAULT = /^https?:\/\//i.test(CONFIGURED_DISTRO_URL);
const CONFIGURED_WISP_URL = (import.meta.env.VITE_WISP_URL as string | undefined)?.trim() ?? '';
const CONFIGURED_SHARE_RELAY_URL = (import.meta.env.VITE_SHARE_RELAY_URL as string | undefined)?.trim() ?? '';
const WISP_STORAGE_KEY = 'unkernel_wisp_url';
const SHARE_RELAY_STORAGE_KEY = 'unkernel_share_relay_url';
const PERSIST_STORAGE_KEY = 'unkernel_persist_data';
const DISPLAY_STORAGE_KEY = 'unkernel_enable_display';
const GPU_STORAGE_KEY = 'unkernel_enable_gpu';
const DISPLAY_SPLIT_STORAGE_KEY = 'unkernel_display_split_pct';
const LAST_DOWNLOAD_PATH_KEY = 'unkernel_last_download_path';
const MAX_LOG_ENTRIES = 400;

const STATUS_LABEL: Record<KernelStatus, string> = {
  idle: '未启动',
  loading: '加载内核中',
  running: '运行中',
  exited: '已退出',
  error: '启动失败',
};

function nowStamp(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function normalizeWispUrl(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https:\/\//i.test(trimmed)) {
    trimmed = trimmed.replace(/^https:\/\//i, 'wss://');
  } else if (/^http:\/\//i.test(trimmed)) {
    trimmed = trimmed.replace(/^http:\/\//i, 'ws://');
  } else if (!/^wss?:\/\//i.test(trimmed)) {
    trimmed = `wss://${trimmed}`;
  }
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

export function App() {
  const termMountRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const kernelRef = useRef<KernelHandle | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef(0);
  const logIdRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const blobCacheRef = useRef<Map<string, Uint8Array>>(new Map());
  const shareSessionRef = useRef<ShareSession | null>(null);

  const [status, setStatus] = useState<KernelStatus>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [showConfig, setShowConfig] = useState(true);

  const [distroMode, setDistroMode] = useState<DistroMode>(IS_REMOTE_DEFAULT ? 'url' : 'local-default');
  const [customUrl, setCustomUrl] = useState(IS_REMOTE_DEFAULT ? CONFIGURED_DISTRO_URL : '');
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [localFileInfo, setLocalFileInfo] = useState<string | null>(null);
  const [useWorker, setUseWorker] = useState(true);
  const [cpuCount, setCpuCount] = useState(1);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [persistData, setPersistData] = useState(() => {
    try {
      const saved = localStorage.getItem(PERSIST_STORAGE_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [diskUsageBytes, setDiskUsageBytes] = useState<number | null>(null);
  const [diskExists, setDiskExists] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [shareConnecting, setShareConnecting] = useState(false);
  const [activeShare, setActiveShare] = useState<{ url: string; port: number } | null>(null);
  const [enableDisplay, setEnableDisplay] = useState(() => {
    try {
      return localStorage.getItem(DISPLAY_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [enableGpu, setEnableGpu] = useState(() => {
    try {
      const saved = localStorage.getItem(GPU_STORAGE_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [showDisplay, setShowDisplay] = useState(false);
  const [displayMode, setDisplayMode] = useState<DisplayMode | null>(null);
  const [displayPct, setDisplayPct] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(DISPLAY_SPLIT_STORAGE_KEY));
      return Number.isFinite(saved) && saved >= 20 && saved <= 80 ? saved : 46;
    } catch {
      return 46;
    }
  });
  const [resizingSplit, setResizingSplit] = useState(false);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [netEnabled, setNetEnabled] = useState(() => Boolean(CONFIGURED_WISP_URL));
  const [wispUrl, setWispUrl] = useState(() => {
    // 若环境变量已指定 VITE_WISP_URL，优先使用线上配置，避免被浏览器旧的 localStorage 覆盖
    if (CONFIGURED_WISP_URL) return CONFIGURED_WISP_URL;
    try {
      return localStorage.getItem(WISP_STORAGE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [blobEnabled, setBlobEnabled] = useState(false);
  const [blobItems, setBlobItems] = useState<BlobDistroItem[]>([]);
  const [selectedBlob, setSelectedBlob] = useState('');
  const [blobProbeState, setBlobProbeState] = useState<'checking' | 'ready' | 'unavailable'>('checking');

  const [caps, setCaps] = useState<EnvCapabilities | null>(null);
  const [defaultProbe, setDefaultProbe] = useState<DefaultImageProbe>({ state: 'checking' });
  const [meta, setMeta] = useState<BootStateMeta>({ progressLabel: '', progressPercent: null });

  const appendLog = useCallback((message: string, level: LogEntry['level'] = 'info') => {
    logIdRef.current += 1;
    const entry: LogEntry = {
      id: logIdRef.current,
      time: nowStamp(),
      level,
      message,
    };
    setLogs((prev) => {
      const next = [...prev, entry];
      return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next;
    });
  }, []);

  const writeHostBanner = useCallback((term: Terminal, lines: string[]) => {
    for (const line of lines) {
      term.writeln(line);
    }
  }, []);

  const refreshDiskInfo = useCallback(async () => {
    try {
      const info = await dataDiskInfo({ backend: 'idb' });
      setDiskExists(Boolean(info.exists));
      if (info.exists && typeof info.bytes === 'number') {
        setDiskUsageBytes(info.bytes);
      } else if (info.exists && typeof info.blocks === 'number') {
        setDiskUsageBytes(info.blocks * 4096);
      } else {
        setDiskUsageBytes(null);
      }
    } catch {
      setDiskExists(false);
      setDiskUsageBytes(null);
    }
  }, []);

  const teardownKernel = useCallback(async (syncBeforeStop = false) => {
    if (shareSessionRef.current) {
      shareSessionRef.current.stop();
      shareSessionRef.current = null;
      setActiveShare(null);
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const active = kernelRef.current;
    kernelRef.current = null;
    if (active) {
      if (syncBeforeStop) {
        try {
          await active.sync({ timeout: 3000 });
        } catch {
          // 忽略停止前同步超时
        }
      }
      try {
        await active.stop({ reason: 'user restart/unmount' });
      } catch {
        // 忽略重复停止时的异常
      }
    }
  }, []);

  // 初始化 xterm.js 与自适应缩放
  useEffect(() => {
    const mountEl = termMountRef.current;
    if (!mountEl) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontSize: 13.5,
      lineHeight: 1.25,
      scrollback: 5000,
      convertEol: false,
      fontFamily:
        '"JetBrains Mono", "Fira Code", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      theme: {
        background: '#090c10',
        foreground: '#e6edf3',
        cursor: '#3fb950',
        cursorAccent: '#090c10',
        selectionBackground: 'rgba(88, 166, 255, 0.3)',
        black: '#484f58',
        red: '#ff7b72',
        green: '#3fb950',
        yellow: '#d29922',
        blue: '#58a6ff',
        magenta: '#bc8cff',
        cyan: '#39c5cf',
        white: '#b1bac4',
        brightBlack: '#6e7681',
        brightRed: '#ffa198',
        brightGreen: '#56d364',
        brightYellow: '#e3b341',
        brightBlue: '#79c0ff',
        brightMagenta: '#d2a8ff',
        brightCyan: '#56d4dd',
        brightWhite: '#f0f6fc',
      },
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(mountEl);

    const safeFitAndResize = () => {
      try {
        if (mountEl.clientWidth === 0 || mountEl.clientHeight === 0) return;
        fitAddon.fit();
        if (kernelRef.current) {
          kernelRef.current.resize(term.cols, term.rows);
        }
      } catch {
        // 忽略隐藏状态下的 fit 错误
      }
    };

    // 首帧完成尺寸自适应
    let rafId = requestAnimationFrame(safeFitAndResize);

    const resizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(safeFitAndResize);
    });
    resizeObserver.observe(mountEl);

    // 双向绑定：终端键盘输入 -> 当前内核实例 stdin/console
    const dataDisposable = term.onData((data) => {
      kernelRef.current?.write(data);
    });

    // 支持常见的 Ctrl+V / Cmd+V 粘贴，以及有选中文本时的 Ctrl+C / Cmd+C 复制
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      const key = ev.key.toLowerCase();
      const mod = ev.ctrlKey || ev.metaKey;

      if (mod && key === 'v') {
        // 返回 false 让浏览器触发原生 paste 事件，交给 xterm.js 处理（支持 bracketed paste）
        return false;
      }

      if (mod && key === 'c' && term.hasSelection()) {
        const selection = term.getSelection();
        if (selection) {
          void navigator.clipboard.writeText(selection).catch(() => {
            // ignore clipboard permission error
          });
        }
        return false;
      }

      return true;
    });

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    writeHostBanner(term, [
      '\x1b[1;32m  unkernel Web Terminal\x1b[0m  \x1b[90m— Linux Kernel on WebAssembly\x1b[0m',
      '\x1b[90m  在上方选择镜像来源（默认 /distros/alpine.erofs、外部 URL、本地文件 或 Base Shell），然后点击「启动」。\x1b[0m',
      '',
    ]);

    return () => {
      cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      dataDisposable.dispose();
      // React StrictMode 卸载或页面退出时确保销毁 kernel 实例
      sessionIdRef.current += 1;
      void teardownKernel();
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
  }, [teardownKernel, writeHostBanner]);

  // 检测浏览器能力 (JSPI / Cross-Origin Isolation / SharedArrayBuffer / Worker)
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const support = await checkSupport();
        if (cancelled) return;
        const workerCpuBlocker = webCpuBlocker({ worker: true });
        const result: EnvCapabilities = {
          support,
          crossOriginIsolated: Boolean(window.crossOriginIsolated),
          sharedMemory: sharedMemoryAvailable(),
          workerCpuBlocker,
        };
        setCaps(result);
        appendLog(
          `环境检测完成: wasm=${support.wasm}, jspi=${support.jspi}, memory64=${support.memory64}, crossOriginIsolated=${result.crossOriginIsolated}, sharedMemory=${result.sharedMemory}`,
          support.ok ? 'info' : 'warn',
        );
        if (workerCpuBlocker) {
          appendLog(`Worker 多核受限: ${workerCpuBlocker}`, 'warn');
        }
      } catch (err) {
        if (cancelled) return;
        appendLog(`环境检测失败: ${err instanceof Error ? err.message : String(err)}`, 'warn');
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [appendLog]);

  // 检测 Vercel Edge Middleware 鉴权状态（本地 vite dev 返回 404 时自动忽略）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/auth', { cache: 'no-store' });
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { enabled?: boolean; authenticated?: boolean };
        if (cancelled) return;
        if (data.enabled) {
          setAuthEnabled(true);
          if (!data.authenticated) {
            window.location.reload();
          }
        }
      } catch {
        // 本地开发或无中间件环境忽略
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 初始化查询本地 IndexedDB 数据盘占用
  useEffect(() => {
    void refreshDiskInfo();
  }, [refreshDiskInfo]);

  // 挂载同浏览器多标签页端口预览桥（/preview/<port>/ -> vm.fetch）
  useEffect(() => {
    const detach = attachPreviewBridge(() => kernelRef.current);
    void ensurePreviewServiceWorker().catch(() => {
      // 浏览器不支持或禁用 Service Worker 时静默忽略
    });
    return detach;
  }, []);

  // 探测 Private Vercel Blob Store 中的镜像列表（本地 vite dev 返回 404 时自动忽略）
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/distros', { cache: 'no-store' });
        if (!res.ok || cancelled) {
          if (!cancelled) {
            setBlobProbeState('unavailable');
            appendLog(`未启用 /api/distros (HTTP ${res.status})`, 'warn');
          }
          return;
        }
        const data = (await res.json()) as { enabled?: boolean; items?: BlobDistroItem[]; error?: string };
        if (cancelled) return;
        if (data.error) {
          appendLog(`查询 Vercel Blob 镜像失败: ${data.error}`, 'warn');
        } else if (!data.enabled) {
          appendLog('Vercel Blob 未配置 BLOB_STORE_ID / BLOB_READ_WRITE_TOKEN（如刚绑定请在 Vercel 执行 Redeploy）', 'warn');
        }
        const items = Array.isArray(data.items) ? data.items : [];
        setBlobEnabled(Boolean(data.enabled));
        setBlobItems(items);
        setBlobProbeState('ready');
        if (items.length > 0) {
          setSelectedBlob((prev) => prev || items[0].pathname);
          if (!IS_REMOTE_DEFAULT) {
            setDistroMode((prev) => (prev === 'local-default' ? 'blob' : prev));
          }
          appendLog(`已从 Vercel Blob 检测到 ${items.length} 个镜像: ${items.map((i) => i.pathname).join(', ')}`);
        }
      } catch {
        if (!cancelled) {
          setBlobProbeState('unavailable');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appendLog]);

  // 探测默认路径 /distros/alpine.erofs 是否存在
  useEffect(() => {
    if (IS_REMOTE_DEFAULT) {
      setDefaultProbe({ state: 'found' });
      return;
    }
    const controller = new AbortController();
    (async () => {
      try {
        const res = await fetch(DEFAULT_DISTRO_URL, {
          method: 'HEAD',
          signal: controller.signal,
          cache: 'no-cache',
        });
        if (controller.signal.aborted) return;

        const contentType = res.headers.get('content-type') ?? '';
        const contentLength = Number(res.headers.get('content-length') ?? '0');
        // 避免 SPA 回退返回 index.html 被误判为镜像存在
        if (res.ok && !contentType.includes('text/html')) {
          setDefaultProbe({
            state: 'found',
            size: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined,
          });
          appendLog(
            `已检测到默认镜像 ${DEFAULT_DISTRO_URL}${contentLength > 0 ? ` (${formatBytes(contentLength)})` : ''}`,
          );
        } else {
          setDefaultProbe({
            state: 'missing',
            detail: res.status === 404 ? '404 Not Found' : `HTTP ${res.status}`,
          });
          appendLog(
            `未检测到 ${DEFAULT_DISTRO_URL}，可放入本地镜像、填入 CORS URL、选择本地文件或使用 Base Shell 启动。`,
            'warn',
          );
        }
      } catch {
        if (controller.signal.aborted) return;
        setDefaultProbe({ state: 'missing', detail: '网络或请求受限' });
      }
    })();

    return () => {
      controller.abort();
    };
  }, [appendLog]);

  const handleSelectLocalFile = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      // 清空 value 以允许重复选择同一文件
      e.target.value = '';
      if (!file) return;

      setLocalFile(file);
      setDistroMode('file');
      setErrorMsg(null);
      setLocalFileInfo('正在检查镜像头…');

      try {
        const info = await inspectLocalImage(file);
        if (info) {
          const desc = `${info.fs.toUpperCase()}${info.label ? ` · ${info.label}` : ''} · ${formatBytes(file.size)}`;
          setLocalFileInfo(desc);
          appendLog(`已选择本地镜像: ${file.name} (${desc})`);
        } else {
          const warnText = `无法识别为 erofs/ext4 文件系统 (${formatBytes(file.size)})`;
          setLocalFileInfo(warnText);
          appendLog(`本地文件 ${file.name}: ${warnText}`, 'warn');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLocalFileInfo(`读取失败: ${msg}`);
        appendLog(`检查本地镜像失败: ${msg}`, 'error');
      }
    },
    [appendLog],
  );

  const handleStartKernel = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;

    // 检查浏览器 JSPI 支持
    if (caps && !caps.support.ok) {
      const msg =
        '当前浏览器不支持 unkernel 所需的 WebAssembly JSPI / BigInt。请使用最新版 Chrome / Edge（或支持 JSPI 的内核）。';
      setErrorMsg(msg);
      setStatus('error');
      appendLog(msg, 'error');
      return;
    }

    // 校验镜像来源
    if (distroMode === 'blob') {
      if (!selectedBlob) {
        setErrorMsg(
          blobEnabled
            ? 'Private Vercel Blob Store 中暂无 .erofs/.ext4 镜像，请先运行 pnpm upload:distro alpine 上传。'
            : '尚未检测到 BLOB_STORE_ID / BLOB_READ_WRITE_TOKEN，请在 Vercel 点击 Connect to Project 并重新部署。',
        );
        return;
      }
    } else if (distroMode === 'url') {
      const trimmed = customUrl.trim();
      if (!trimmed) {
        setErrorMsg('请先填入有效的 .erofs / .ext4 镜像 URL。');
        return;
      }
    } else if (distroMode === 'file' && !localFile) {
      setErrorMsg('请先选择一个本地 .erofs / .ext4 镜像文件。');
      return;
    } else if (distroMode === 'local-default' && defaultProbe.state === 'missing') {
      setErrorMsg(
        '未找到 public/distros/alpine.erofs。请放置镜像后刷新，或切换为「本地文件」「外部 URL」「Base Shell（无镜像）」。',
      );
      return;
    }

    // 校验并自动规范化 Wisp 联网地址（兼容 https:// 或裸域名写法）
    let normalizedWispUrl = '';
    if (netEnabled) {
      normalizedWispUrl = normalizeWispUrl(wispUrl);
      if (!normalizedWispUrl || !/^wss?:\/\/[^/]+\//i.test(normalizedWispUrl)) {
        setErrorMsg('启用联网时，请输入有效的 Wisp 地址（例如 wss://wisp.ourdecade.dpdns.org/）。');
        return;
      }
      if (!CONFIGURED_WISP_URL) {
        try {
          localStorage.setItem(WISP_STORAGE_KEY, normalizedWispUrl);
        } catch {
          // ignore
        }
      }
    }

    setErrorMsg(null);
    setStatus('loading');
    setMeta({ progressLabel: '准备启动内核…', progressPercent: null });

    // 先同步并中止清理旧实例，配合 sessionIdRef 避免竞态
    await teardownKernel(persistData);
    const mySession = ++sessionIdRef.current;
    const controller = new AbortController();
    abortRef.current = controller;

    // 重新 fit 获取准确列/行数
    try {
      fitAddonRef.current?.fit();
    } catch {
      // ignore
    }

    term.reset();
    term.writeln('\x1b[90m[unkernel] 正在初始化 WebAssembly Linux 内核...\x1b[0m');

    // 本地 File 与已拉取的 Blob 内存盘包含方法，无法跨 Worker structured clone，使用 inline 模式
    const effectiveWorker = distroMode === 'file' || distroMode === 'blob' ? false : useWorker;
    const distroLabel =
      distroMode === 'blob'
        ? `Vercel Blob: ${selectedBlob}`
        : distroMode === 'local-default'
          ? DEFAULT_DISTRO_URL
          : distroMode === 'url'
            ? customUrl.trim()
            : distroMode === 'file'
              ? localFile?.name ?? 'local-file'
              : 'Base Shell (built-in initramfs)';

    const baseOpts: CreateKernelOptions = {
      consoleSize: { cols: term.cols || 80, rows: term.rows || 24 },
      cpus: effectiveWorker ? cpuCount : 1,
      signal: controller.signal,
      onOutput: (bytes: Uint8Array) => {
        if (sessionIdRef.current !== mySession) return;
        term.write(bytes);
      },
      onProgress: (p) => {
        if (sessionIdRef.current !== mySession) return;
        const formatted = formatBootProgress(p);
        setMeta((prev) => ({
          ...prev,
          progressLabel: formatted.label,
          progressPercent: formatted.percent,
        }));
      },
      log: (msg: string) => {
        if (sessionIdRef.current !== mySession) return;
        appendLog(msg, msg.toLowerCase().includes('error') || msg.toLowerCase().includes('panic') ? 'error' : 'info');
      },
    };

    if (distroMode === 'blob') {
      const targetItem = blobItems.find((i) => i.pathname === selectedBlob);
      const cached = blobCacheRef.current.get(selectedBlob);
      if (cached) {
        appendLog(`复用已缓存镜像 ${selectedBlob} (${formatBytes(cached.byteLength)})`);
        baseOpts.distro = new MemoryBlockDisk(cached);
      } else {
        try {
          setMeta({ progressLabel: `正在从 Vercel Blob 下载 ${selectedBlob}…`, progressPercent: 0 });
          const blobUrl = `/api/distros?pathname=${encodeURIComponent(selectedBlob)}&v=2`;
          const bytes = await fetchImageWithProgress(
            blobUrl,
            targetItem?.size ?? 0,
            (loaded, total) => {
              if (sessionIdRef.current !== mySession) return;
              const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null;
              setMeta({
                progressLabel:
                  total > 0
                    ? `下载 Blob 镜像 ${formatBytes(loaded)} / ${formatBytes(total)} (${pct}%)`
                    : `下载 Blob 镜像 ${formatBytes(loaded)}…`,
                progressPercent: pct,
              });
            },
            controller.signal,
          );
          if (sessionIdRef.current !== mySession || controller.signal.aborted) {
            return;
          }
          blobCacheRef.current.set(selectedBlob, bytes);
          appendLog(`Blob 镜像下载完成: ${selectedBlob} (${formatBytes(bytes.byteLength)})`);
          baseOpts.distro = new MemoryBlockDisk(bytes);
        } catch (err) {
          if (sessionIdRef.current !== mySession || controller.signal.aborted) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          setStatus('error');
          setErrorMsg(message);
          setMeta({ progressLabel: '', progressPercent: null });
          appendLog(message, 'error');
          term.writeln(`\r\n\x1b[31m[unkernel] ${message}\x1b[0m`);
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          return;
        }
      }
    } else if (distroMode === 'local-default') {
      baseOpts.distro = DEFAULT_DISTRO_URL;
    } else if (distroMode === 'url') {
      const targetUrl = customUrl.trim();
      baseOpts.distro = {
        kind: 'http',
        url: targetUrl,
        readOnly: true,
        ignoreValidator: true,
      };
    } else if (distroMode === 'file' && localFile) {
      baseOpts.distro = new FileSliceDisk(localFile);
    }

    if (persistData) {
      baseOpts.disks = [
        {
          kind: 'data',
          template: 'bundled',
          backend: 'idb',
          mode: 'persistent',
          optional: true,
        },
      ];
    }

    if (enableDisplay) {
      baseOpts.display = { width: 1024, height: 640, dpi: 96 };
      if (enableGpu) {
        baseOpts.gpu = true;
        baseOpts.gl = true;
      }
      baseOpts.onDisplay = (mode) => {
        if (sessionIdRef.current !== mySession) return;
        setDisplayMode(mode);
        if (mode) {
          setShowDisplay(true);
          appendLog(
            `Linux 程序打开了图形显示 (${mode.width}×${mode.height}${enableGpu ? ', virtio-gpu + WebGL2' : ', /dev/fb0'})`,
          );
        } else {
          appendLog('Linux 程序已关闭图形显示');
        }
      };
    } else {
      setDisplayMode(null);
      setShowDisplay(false);
    }

    if (normalizedWispUrl) {
      baseOpts.net = {
        kind: 'net',
        backend: {
          kind: 'wisp',
          servers: normalizedWispUrl,
        },
      };
    }

    appendLog(
      `启动内核: mode=${effectiveWorker ? 'worker' : 'inline'}, cpus=${baseOpts.cpus}, distro=${distroLabel}, persist=${persistData ? 'idb(/data)' : 'off'}, display=${enableDisplay ? (enableGpu ? 'gpu+gl' : 'fb0') : 'off'}, net=${normalizedWispUrl ? 'wisp' : 'off'}`,
    );

    try {
      const vm = effectiveWorker
        ? await createKernel({ ...baseOpts, worker: true })
        : await createKernel({ ...baseOpts, worker: false });

      // 若在启动 await 期间被 StrictMode 卸载或用户重新启动，立即销毁新实例
      if (sessionIdRef.current !== mySession || controller.signal.aborted) {
        await vm.stop({ reason: 'stale boot session' });
        return;
      }

      kernelRef.current = vm;
      setStatus('running');
      setShowConfig(false);

      // 确保运行中尺寸与终端同步
      vm.resize(term.cols, term.rows);
      term.focus();

      const stats = vm.stats();
      setMeta({
        progressLabel: '',
        progressPercent: null,
        memoryMiB: vm.memoryMiB,
        memory64: vm.memory64,
        mode: effectiveWorker ? 'worker' : 'inline',
        distroLabel: vm.distro ? `${vm.distro.fs} (${vm.distro.label || vm.distro.name})` : 'Base Shell',
        cmdline: vm.cmdline,
        cpus: stats.cpus,
      });

      appendLog(
        `内核已启动: mem=${vm.memoryMiB} MiB (${vm.memory64 ? '64-bit' : '32-bit'}), cpus=${stats.cpus}, cmdline="${vm.cmdline}"`,
      );
      if (persistData) {
        void refreshDiskInfo();
      }
      if (stats.cpuLimit) {
        appendLog(`CPU 限制: 请求 ${stats.cpuLimit.requested}，实际 ${stats.cpus} (${stats.cpuLimit.reason})`, 'warn');
      }

      // 监听内核退出
      vm.exited.then((exit) => {
        if (sessionIdRef.current !== mySession) return;
        kernelRef.current = null;
        setStatus('exited');
        setShowConfig(true);
        const level: LogEntry['level'] = exit.kind === 'halt' || exit.kind === 'stopped' ? 'info' : 'error';
        appendLog(`内核已退出: kind=${exit.kind}, code=${exit.code}, reason="${exit.reason}"`, level);
        term.writeln(`\r\n\x1b[90m[unkernel] 内核已退出 (${exit.kind}, code=${exit.code}): ${exit.reason}\x1b[0m`);
        if (exit.kind === 'panic' || exit.kind === 'trap' || exit.kind === 'fatal') {
          setErrorMsg(`内核异常退出 (${exit.kind}): ${exit.reason}`);
        }
      });
    } catch (err) {
      if (sessionIdRef.current !== mySession || controller.signal.aborted) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      setStatus('error');
      setErrorMsg(message);
      setMeta((prev) => ({ ...prev, progressLabel: '', progressPercent: null }));
      appendLog(`启动失败: ${message}`, 'error');
      term.writeln(`\r\n\x1b[31m[unkernel] 启动失败: ${message}\x1b[0m`);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [
    appendLog,
    blobEnabled,
    blobItems,
    caps,
    cpuCount,
    customUrl,
    defaultProbe.state,
    distroMode,
    enableDisplay,
    enableGpu,
    localFile,
    netEnabled,
    persistData,
    refreshDiskInfo,
    selectedBlob,
    teardownKernel,
    useWorker,
    wispUrl,
  ]);

  const handleStop = useCallback(async () => {
    appendLog('正在停止内核…', 'warn');
    await teardownKernel(persistData);
    setStatus('exited');
    setMeta((prev) => ({ ...prev, progressLabel: '', progressPercent: null }));
    termRef.current?.writeln('\r\n\x1b[33m[unkernel] 已手动停止内核。\x1b[0m');
    if (persistData) {
      void refreshDiskInfo();
    }
  }, [appendLog, persistData, refreshDiskInfo, teardownKernel]);

  const handleSyncDisk = useCallback(async () => {
    const active = kernelRef.current;
    if (!active || syncing) return;
    setSyncing(true);
    try {
      const flushed = await active.sync({ timeout: 5000 });
      appendLog(flushed ? '数据盘已同步保存到本地 IndexedDB。' : '同步完成（无持久化磁盘或待刷写数据）。');
      await refreshDiskInfo();
    } catch (err) {
      appendLog(`同步数据盘失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setSyncing(false);
    }
  }, [appendLog, refreshDiskInfo, syncing]);

  const handleStopShare = useCallback(() => {
    if (shareSessionRef.current) {
      shareSessionRef.current.stop();
      shareSessionRef.current = null;
    }
    setActiveShare(null);
    appendLog('已停止公网分享隧道。', 'warn');
  }, [appendLog]);

  const handleStartShare = useCallback(async () => {
    if (!kernelRef.current || shareConnecting) return;

    let relayBase = CONFIGURED_SHARE_RELAY_URL;
    if (!relayBase) {
      let saved = '';
      try {
        saved = localStorage.getItem(SHARE_RELAY_STORAGE_KEY) || '';
      } catch {
        // ignore
      }
      const input = window.prompt(
        '请输入公网分享中继域名（例如 https://share.ourdecade.dpdns.org）',
        saved,
      );
      if (!input) return;
      relayBase = normalizeRelayBaseUrl(input);
      if (!relayBase) {
        setErrorMsg('请输入有效的分享中继域名。');
        return;
      }
      try {
        localStorage.setItem(SHARE_RELAY_STORAGE_KEY, relayBase);
      } catch {
        // ignore
      }
    }

    const rawPort = window.prompt('输入要共享到公网的 Linux 端口号（默认 8080）', '8080');
    if (!rawPort) return;
    const port = Number(rawPort.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setErrorMsg('请输入 1~65535 之间的有效端口号。');
      return;
    }

    if (shareSessionRef.current) {
      shareSessionRef.current.stop();
      shareSessionRef.current = null;
      setActiveShare(null);
    }

    setErrorMsg(null);
    setShareConnecting(true);
    try {
      const session = await startShareTunnel({
        relayBaseUrl: relayBase,
        port,
        getKernel: () => kernelRef.current,
        onLog: appendLog,
        onClosed: () => {
          shareSessionRef.current = null;
          setActiveShare(null);
        },
      });
      shareSessionRef.current = session;
      setActiveShare({ url: session.shareUrl, port: session.port });
      appendLog(`公网分享已开启 (端口 ${port}): ${session.shareUrl}`);
      try {
        await navigator.clipboard.writeText(session.shareUrl);
      } catch {
        // ignore
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(`开启公网分享失败: ${msg}`);
      appendLog(`开启公网分享失败: ${msg}`, 'error');
    } finally {
      setShareConnecting(false);
    }
  }, [appendLog, shareConnecting]);

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const vm = kernelRef.current;
      if (!vm) {
        setErrorMsg('请先启动 Linux 内核后再上传文件。');
        return;
      }
      const list = Array.from(files);
      if (list.length === 0) return;

      setErrorMsg(null);
      setFileBusy(true);
      try {
        for (const file of list) {
          const result = await uploadFileToGuest(vm, file, `~/${file.name}`);
          appendLog(`已上传文件: ${file.name} (${formatBytes(result.bytes)}) -> ${result.path}`);
          termRef.current?.writeln(
            `\r\n\x1b[32m[upload] ${file.name} (${formatBytes(result.bytes)}) -> ${result.path}\x1b[0m`,
          );
        }
        if (persistData) {
          void refreshDiskInfo();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setErrorMsg(`上传文件失败: ${msg}`);
        appendLog(`上传文件失败: ${msg}`, 'error');
      } finally {
        setFileBusy(false);
      }
    },
    [appendLog, persistData, refreshDiskInfo],
  );

  const handleDownloadFile = useCallback(async () => {
    const vm = kernelRef.current;
    if (!vm || fileBusy) return;

    let saved = '~/test.txt';
    try {
      saved = localStorage.getItem(LAST_DOWNLOAD_PATH_KEY) || '~/test.txt';
    } catch {
      // ignore
    }
    const remotePath = window.prompt('输入要从 Linux 下载的文件路径（支持 ~/）', saved);
    if (!remotePath) return;
    try {
      localStorage.setItem(LAST_DOWNLOAD_PATH_KEY, remotePath.trim());
    } catch {
      // ignore
    }

    setErrorMsg(null);
    setFileBusy(true);
    try {
      const result = await downloadFileFromGuest(vm, remotePath);
      appendLog(`已下载文件: ${remotePath} -> ${result.filename} (${formatBytes(result.bytes)})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(`下载文件失败: ${msg}`);
      appendLog(`下载文件失败: ${msg}`, 'error');
    } finally {
      setFileBusy(false);
    }
  }, [appendLog, fileBusy]);

  const handleOpenPreview = useCallback(async () => {
    if (!kernelRef.current) return;
    const raw = window.prompt('输入 Linux 内监听的 HTTP 端口号（新标签页打开 /preview/<端口>/）', '8080');
    if (!raw) return;
    const port = Number(raw.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setErrorMsg('请输入 1~65535 之间的有效端口号。');
      return;
    }
    try {
      const reg = await ensurePreviewServiceWorker();
      if (!reg) {
        setErrorMsg('当前浏览器不支持 Service Worker，无法开启端口预览。');
        return;
      }
      const previewUrl = `/preview/${port}/`;
      appendLog(`打开端口预览标签页: ${previewUrl}`);
      window.open(previewUrl, '_blank');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(`启动端口预览失败: ${msg}`);
      appendLog(`启动端口预览失败: ${msg}`, 'error');
    }
  }, [appendLog]);

  const handleResetDisk = useCallback(async () => {
    const ok = window.confirm('确定要清空本地 IndexedDB 中的 /data 持久化数据盘吗？里面的文件将全部丢失（不会影响 Vercel 上的镜像）。');
    if (!ok) return;
    try {
      if (kernelRef.current) {
        await teardownKernel(false);
        setStatus('exited');
      }
      await resetDataDisk({ backend: 'idb' });
      await refreshDiskInfo();
      appendLog('已重置本地 IndexedDB 数据盘，下次启动将从初始模板重新创建 /data。', 'warn');
      termRef.current?.writeln('\r\n\x1b[33m[unkernel] 已清空本地 /data 持久化数据盘。\x1b[0m');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMsg(`重置数据盘失败: ${msg}`);
      appendLog(`重置数据盘失败: ${msg}`, 'error');
    }
  }, [appendLog, refreshDiskInfo, teardownKernel]);

  const handleClear = useCallback(() => {
    termRef.current?.clear();
    termRef.current?.focus();
  }, []);

  const handlePaste = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    term.focus();
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        term.paste(text);
      }
    } catch {
      appendLog('无法直接读取剪贴板，请使用 Ctrl+V / Ctrl+Shift+V 或右键粘贴', 'warn');
    }
  }, [appendLog]);

  const handleLogout = useCallback(async () => {
    await teardownKernel();
    try {
      await fetch('/api/auth', { method: 'DELETE' });
    } catch {
      // ignore
    }
    window.location.reload();
  }, [teardownKernel]);

  const handleCopyLogs = useCallback(async () => {
    const text = logs.map((l) => `[${l.time}] [${l.level.toUpperCase()}] ${l.message}`).join('\n');
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 忽略剪贴板权限错误
    }
  }, [logs]);

  const isBusy = status === 'loading';
  const isRunning = status === 'running';
  const canStart = !isBusy;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <span className={`status-dot ${status}`} />
            <span>unkernel</span>
          </div>

          <span
            className={`pill ${
              status === 'running'
                ? 'ok'
                : status === 'loading'
                  ? 'warn'
                  : status === 'error'
                    ? 'danger'
                    : 'info'
            }`}
          >
            {STATUS_LABEL[status]}
          </span>

          {caps && (
            <span
              className={`pill hide-sm ${caps.crossOriginIsolated ? 'ok' : 'warn'}`}
              title={
                caps.crossOriginIsolated
                  ? '已启用 COOP/COEP 跨域隔离，SharedArrayBuffer 可用'
                  : '未启用跨域隔离，请检查 COOP/COEP 响应头'
              }
            >
              {caps.crossOriginIsolated ? 'COI: ON' : 'COI: OFF'}
            </span>
          )}

          {caps && (
            <span
              className={`pill hide-sm ${caps.support.jspi ? 'ok' : 'danger'}`}
              title="WebAssembly JSPI (JavaScript Promise Integration) 检测状态"
            >
              {caps.support.jspi ? 'JSPI' : '无 JSPI'}
            </span>
          )}

          {isRunning && meta.memoryMiB && (
            <span className="pill hide-sm">
              {meta.mode === 'worker' ? 'Worker' : 'Inline'} · {meta.cpus ?? 1}C · {meta.memoryMiB} MiB
            </span>
          )}

          {isRunning && enableDisplay && enableGpu && (
            <span className="pill ok hide-sm" title="已启用 virtio-gpu + virglrenderer (WebGL2) 硬件加速">
              GPU
            </span>
          )}

          {isRunning && persistData && (
            <span className="pill ok hide-sm" title="/data 目录已挂载本地 IndexedDB 持久化数据盘，刷新页面不丢文件">
              IDB
            </span>
          )}

          {isRunning && netEnabled && wispUrl.trim() && (
            <span className="pill ok hide-sm" title="已启用 Wisp 联网">
              NET: WISP
            </span>
          )}
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className={`btn ${showConfig ? 'active' : ''}`}
            onClick={() => setShowConfig((v) => !v)}
            title="展开或收起镜像配置栏"
          >
            镜像
          </button>

          <button
            type="button"
            className="btn primary"
            onClick={() => void handleStartKernel()}
            disabled={!canStart}
          >
            {isRunning || status === 'exited' || status === 'error' ? '重启' : '启动'}
          </button>

          {(isRunning || isBusy) && (
            <button type="button" className="btn danger" onClick={() => void handleStop()}>
              停止
            </button>
          )}

          {isRunning && (
            <>
              <input
                ref={uploadInputRef}
                type="file"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    void handleUploadFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                className="btn"
                disabled={fileBusy}
                onClick={() => uploadInputRef.current?.click()}
                title="上传本地文件到 Linux 家目录 ~/（也支持直接拖拽文件到终端区域）"
              >
                {fileBusy ? '传输中…' : '传文件'}
              </button>
              <button
                type="button"
                className="btn"
                disabled={fileBusy}
                onClick={() => void handleDownloadFile()}
                title="从 Linux 指定路径下载文件到本地电脑"
              >
                下载
              </button>
              {enableDisplay && (
                <button
                  type="button"
                  className={`btn ${showDisplay ? 'active' : ''}`}
                  onClick={() => setShowDisplay((v) => !v)}
                  title="显示或隐藏 /dev/fb0 图形画面"
                >
                  画面{displayMode ? ' ●' : ''}
                </button>
              )}
            </>
          )}

          {isRunning && (
            <button
              type="button"
              className="btn"
              onClick={() => void handleOpenPreview()}
              title="在同一浏览器的新标签页打开 /preview/<端口>/，直接访问 Linux 内的 HTTP 服务"
            >
              预览端口
            </button>
          )}

          {isRunning && (
            <button
              type="button"
              className={`btn ${activeShare ? 'active' : ''}`}
              disabled={shareConnecting}
              onClick={() => (activeShare ? handleStopShare() : void handleStartShare())}
              title="通过 Cloudflare 中继生成临时公网链接，让同事访问该端口（关闭标签页即失效）"
            >
              {shareConnecting ? '连接中…' : activeShare ? '停止分享' : '公网分享'}
            </button>
          )}

          {isRunning && persistData && (
            <button
              type="button"
              className="btn"
              disabled={syncing}
              onClick={() => void handleSyncDisk()}
              title="将 Linux 缓存立即刷入浏览器本地 IndexedDB"
            >
              {syncing ? '保存中…' : '保存'}
            </button>
          )}

          <button type="button" className="btn" onClick={() => void handlePaste()} title="从剪贴板粘贴到终端 (Ctrl+V / Shift+Insert)">
            粘贴
          </button>

          <button type="button" className="btn" onClick={handleClear}>
            清屏
          </button>

          <button
            type="button"
            className={`btn ${showLogs ? 'active' : ''}`}
            onClick={() => setShowLogs((v) => !v)}
          >
            日志 ({logs.length})
          </button>

          {authEnabled && (
            <button
              type="button"
              className="btn"
              onClick={() => void handleLogout()}
              title="清除会话 Cookie 并退出登录"
            >
              退出
            </button>
          )}
        </div>
      </header>

      {showConfig && (
        <section className="config-bar" aria-label="镜像与启动配置">
          <div className="config-row">
            <div className="mode-tabs" role="tablist">
              {(blobEnabled || blobProbeState === 'checking') && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={distroMode === 'blob'}
                  className={`mode-tab ${distroMode === 'blob' ? 'selected' : ''}`}
                  onClick={() => {
                    setDistroMode('blob');
                    setErrorMsg(null);
                  }}
                >
                  Vercel Blob
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={distroMode === 'local-default'}
                className={`mode-tab ${distroMode === 'local-default' ? 'selected' : ''}`}
                onClick={() => {
                  setDistroMode('local-default');
                  setErrorMsg(null);
                }}
              >
                默认镜像
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={distroMode === 'url'}
                className={`mode-tab ${distroMode === 'url' ? 'selected' : ''}`}
                onClick={() => {
                  setDistroMode('url');
                  setErrorMsg(null);
                }}
              >
                外部 URL
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={distroMode === 'file'}
                className={`mode-tab ${distroMode === 'file' ? 'selected' : ''}`}
                onClick={() => {
                  setDistroMode('file');
                  setErrorMsg(null);
                }}
              >
                本地文件
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={distroMode === 'base'}
                className={`mode-tab ${distroMode === 'base' ? 'selected' : ''}`}
                onClick={() => {
                  setDistroMode('base');
                  setErrorMsg(null);
                }}
              >
                Base Shell
              </button>
            </div>

            {distroMode === 'blob' && (
              <>
                {blobProbeState === 'checking' && (
                  <span className="inline-hint">正在查询 Private Blob Store…</span>
                )}
                {blobProbeState === 'ready' && blobItems.length > 0 && (
                  <>
                    <select
                      className="select-input"
                      aria-label="选择 Vercel Blob 镜像"
                      value={selectedBlob}
                      onChange={(e) => setSelectedBlob(e.target.value)}
                    >
                      {blobItems.map((item) => (
                        <option key={item.pathname} value={item.pathname}>
                          {item.pathname} ({formatBytes(item.size)})
                        </option>
                      ))}
                    </select>
                    <span className="inline-hint ok">
                      受鉴权保护 · 仅下载 1 次（重启直接复用本地内存缓存）
                    </span>
                  </>
                )}
                {blobProbeState === 'ready' && blobItems.length === 0 && (
                  <span className="inline-hint warn">
                    Blob Store 为空，请在本地运行 <code>pnpm upload:distro alpine</code> 上传镜像
                  </span>
                )}
                {blobProbeState === 'unavailable' && (
                  <span className="inline-hint warn">
                    当前环境未启用 <code>/api/distros</code>（请部署至 Vercel 并绑定 Blob Store）
                  </span>
                )}
              </>
            )}

            {distroMode === 'local-default' && (
              <span className={`inline-hint ${defaultProbe.state === 'found' ? 'ok' : 'warn'}`}>
                {defaultProbe.state === 'checking' && (
                  <>
                    正在检测 <code>{DEFAULT_DISTRO_URL}</code>…
                  </>
                )}
                {defaultProbe.state === 'found' && (
                  <>
                    已检测到 <code>{DEFAULT_DISTRO_URL}</code>
                    {defaultProbe.size ? ` (${formatBytes(defaultProbe.size)})` : ''}
                  </>
                )}
                {defaultProbe.state === 'missing' && (
                  <>
                    未找到 <code>public{DEFAULT_DISTRO_URL}</code>（{defaultProbe.detail}），可改选「本地文件」/「外部 URL」/「Base Shell」
                  </>
                )}
              </span>
            )}

            {distroMode === 'url' && (
              <input
                type="url"
                className="text-input url-input"
                placeholder="https://example.com/alpine.erofs（需支持 CORS + HTTP Range + CORP）"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
              />
            )}

            {distroMode === 'file' && (
              <>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".erofs,.ext4,.img,application/octet-stream"
                  style={{ display: 'none' }}
                  onChange={(e) => void handleSelectLocalFile(e)}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {localFile ? '更换镜像文件…' : '选择 .erofs / .ext4 文件…'}
                </button>
                <span className="inline-hint">
                  {localFile ? `${localFile.name} — ${localFileInfo ?? ''}` : '本地按块读取，不上传服务器（Inline 模式运行）'}
                </span>
              </>
            )}

            {distroMode === 'base' && (
              <span className="inline-hint ok">
                直接引导 <code>unkernel.wasm</code> 内置 initramfs（无需额外 `.erofs` 镜像）
              </span>
            )}
          </div>

          <div className="config-row">
            <label className="checkbox-label" title="本地文件与 Blob 内存盘模式会自动切换为 Inline 模式">
              <input
                type="checkbox"
                checked={distroMode === 'file' || distroMode === 'blob' ? false : useWorker}
                disabled={distroMode === 'file' || distroMode === 'blob'}
                onChange={(e) => setUseWorker(e.target.checked)}
              />
              Worker 线程运行
            </label>

            <label className="inline-hint" htmlFor="cpu-select">
              CPU:
            </label>
            <select
              id="cpu-select"
              className="select-input"
              value={cpuCount}
              disabled={!useWorker || distroMode === 'file' || distroMode === 'blob'}
              onChange={(e) => setCpuCount(Number(e.target.value))}
            >
              <option value={1}>1 核</option>
              <option value={2}>2 核</option>
              <option value={4}>4 核</option>
            </select>

            <label className="checkbox-label" title="将 /data 持久化到当前浏览器的 IndexedDB（不走 Vercel 流量或存储）">
              <input
                type="checkbox"
                checked={persistData}
                onChange={(e) => {
                  const next = e.target.checked;
                  setPersistData(next);
                  try {
                    localStorage.setItem(PERSIST_STORAGE_KEY, next ? '1' : '0');
                  } catch {
                    // ignore
                  }
                }}
              />
              持久化 /data (IndexedDB)
            </label>

            {diskExists && (
              <>
                <span className="inline-hint">
                  本地已存 <code>{diskUsageBytes !== null ? formatBytes(diskUsageBytes) : '—'}</code>
                </span>
                <button
                  type="button"
                  className="log-btn"
                  onClick={() => void handleResetDisk()}
                  title="清空浏览器 IndexedDB 中的 /data 数据盘"
                >
                  重置 /data
                </button>
              </>
            )}

            <label className="checkbox-label" title="为 Linux 提供图形显示与键鼠设备（重启后生效）">
              <input
                type="checkbox"
                checked={enableDisplay}
                onChange={(e) => {
                  const next = e.target.checked;
                  setEnableDisplay(next);
                  try {
                    localStorage.setItem(DISPLAY_STORAGE_KEY, next ? '1' : '0');
                  } catch {
                    // ignore
                  }
                }}
              />
              图形显示
            </label>

            {enableDisplay && (
              <label className="checkbox-label" title="启用 virtio-gpu + virgl (WebGL2) 硬件加速并支持动态分辨率（重启后生效）">
                <input
                  type="checkbox"
                  checked={enableGpu}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setEnableGpu(next);
                    try {
                      localStorage.setItem(GPU_STORAGE_KEY, next ? '1' : '0');
                    } catch {
                      // ignore
                    }
                  }}
                />
                GPU 加速 (WebGL2)
              </label>
            )}

            <label className="checkbox-label" title="通过 Wisp WebSocket 代理为 Linux 提供 eth0 网卡">
              <input
                type="checkbox"
                checked={netEnabled}
                onChange={(e) => setNetEnabled(e.target.checked)}
              />
              联网 (Wisp)
            </label>

            {netEnabled && !CONFIGURED_WISP_URL && (
              <input
                type="url"
                className="text-input url-input"
                placeholder="wss://wisp-rs.<你的子域>.workers.dev/"
                value={wispUrl}
                onChange={(e) => setWispUrl(e.target.value)}
              />
            )}

            {meta.distroLabel && isRunning && (
              <span className="inline-hint">
                当前挂载: <code>{meta.distroLabel}</code>
              </span>
            )}
          </div>
        </section>
      )}

      {isBusy && (
        <div className="progress-strip">
          <div className="progress-info">
            <span>{meta.progressLabel || '加载内核中…'}</span>
            <span>{meta.progressPercent !== null ? `${meta.progressPercent}%` : ''}</span>
          </div>
          <div className="progress-track">
            <div
              className={`progress-fill ${meta.progressPercent === null ? 'indeterminate' : ''}`}
              style={meta.progressPercent !== null ? { width: `${meta.progressPercent}%` } : undefined}
            />
          </div>
        </div>
      )}

      {activeShare && (
        <div className="share-banner" role="status">
          <span className="share-banner-text">
            公网分享中（端口 {activeShare.port}）：
            <a href={activeShare.url} target="_blank" rel="noreferrer">
              {activeShare.url}
            </a>
          </span>
          <div className="log-actions">
            <button
              type="button"
              className="log-btn"
              onClick={() => void navigator.clipboard.writeText(activeShare.url).catch(() => {})}
            >
              复制链接
            </button>
            <button type="button" className="log-btn" onClick={handleStopShare}>
              停止分享
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="error-banner" role="alert">
          <span className="error-banner-text" title={errorMsg}>
            {errorMsg}
          </span>
          <button type="button" className="log-btn" onClick={() => setErrorMsg(null)}>
            关闭
          </button>
        </div>
      )}

      <div
        ref={splitRef}
        className={`workspace-split ${resizingSplit ? 'is-resizing' : ''}`}
      >
        <main
          className={`terminal-stage ${dragOver ? 'drag-over' : ''}`}
          onClick={() => termRef.current?.focus()}
          onDragOver={(e) => {
            if (!kernelRef.current) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) {
              setDragOver(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              void handleUploadFiles(e.dataTransfer.files);
            }
          }}
        >
          <div ref={termMountRef} className="terminal-mount" />
          {dragOver && (
            <div className="drop-overlay">松开即可上传文件到 Linux 家目录 ~/</div>
          )}
        </main>

        {showDisplay && isRunning && (
          <>
            <div
              className="split-divider"
              role="separator"
              aria-label="拖动调整终端与图形画面大小"
              onPointerDown={(e) => {
                e.preventDefault();
                e.currentTarget.setPointerCapture(e.pointerId);
                setResizingSplit(true);
              }}
              onPointerMove={(e) => {
                if (!resizingSplit || !splitRef.current) return;
                const rect = splitRef.current.getBoundingClientRect();
                const isStacked = window.innerWidth <= 900;
                const nextPct = isStacked
                  ? ((rect.bottom - e.clientY) / rect.height) * 100
                  : ((rect.right - e.clientX) / rect.width) * 100;
                const clamped = Math.max(20, Math.min(80, Math.round(nextPct * 10) / 10));
                setDisplayPct(clamped);
              }}
              onPointerUp={(e) => {
                if (!resizingSplit) return;
                setResizingSplit(false);
                try {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                } catch {
                  // ignore
                }
                try {
                  localStorage.setItem(DISPLAY_SPLIT_STORAGE_KEY, String(displayPct));
                } catch {
                  // ignore
                }
              }}
              onPointerCancel={() => {
                setResizingSplit(false);
              }}
            />
            <div
              className="display-slot"
              style={{ flexBasis: `${displayPct}%` }}
            >
              <DisplayPanel
                kernel={kernelRef.current}
                mode={displayMode}
                gpuEnabled={enableGpu}
                onClose={() => setShowDisplay(false)}
              />
            </div>
          </>
        )}
      </div>

      {showLogs && (
        <section className="log-drawer" aria-label="内核宿主日志">
          <div className="log-header">
            <span>HOST LOGS ({logs.length})</span>
            <div className="log-actions">
              <button type="button" className="log-btn" onClick={() => void handleCopyLogs()}>
                复制
              </button>
              <button type="button" className="log-btn" onClick={() => setLogs([])}>
                清空
              </button>
              <button type="button" className="log-btn" onClick={() => setShowLogs(false)}>
                收起
              </button>
            </div>
          </div>
          <div className="log-body">
            {logs.length === 0 ? (
              <div className="log-empty">暂无日志</div>
            ) : (
              logs.map((entry) => (
                <div key={entry.id} className="log-line">
                  <span className="log-time">{entry.time}</span>
                  <span className={`log-msg ${entry.level}`}>{entry.message}</span>
                </div>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
}
export default App;
