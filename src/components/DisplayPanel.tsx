import { useEffect, useRef, useState } from 'react';
import {
  domButtonToLinux,
  domCodeToLinux,
  type DisplayMode,
  type KernelHandle,
} from 'unkernel/web';

interface DisplayPanelProps {
  kernel: KernelHandle | null;
  mode: DisplayMode | null;
  gpuEnabled?: boolean;
  onClose: () => void;
}

export function DisplayPanel({ kernel, mode, gpuEnabled = false, onClose }: DisplayPanelProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [frameSize, setFrameSize] = useState<{ w: number; h: number } | null>(null);
  const [inputInfo, setInputInfo] = useState<{ kbd: boolean; tab: boolean; ptr: boolean }>({
    kbd: false,
    tab: false,
    ptr: false,
  });

  // GPU 模式下随面板尺寸变化自动通知 virtio-gpu 更新建议分辨率（防抖 250ms）
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !kernel || !gpuEnabled) return;

    let timer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const w = Math.max(320, Math.min(2560, Math.floor((el.clientWidth - 16) / 2) * 2));
        const h = Math.max(240, Math.min(1600, Math.floor((el.clientHeight - 16) / 2) * 2));
        if (w >= 320 && h >= 240) {
          try {
            kernel.updateDisplaySize({ width: w, height: h, dpi: 96 });
          } catch {
            // ignore
          }
        }
      }, 250);
    });
    observer.observe(el);

    return () => {
      if (timer !== null) window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [kernel, gpuEnabled]);

  // 定时抓取 framebuffer / virtio-gpu 画面并绘制到 Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !kernel) {
      setHasFrame(false);
      return;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let stopped = false;
    let rafId = 0;
    let lastDraw = 0;
    let imageData: ImageData | null = null;
    let scratch: Uint8ClampedArray<ArrayBuffer> | null = null;

    const tick = (now: number) => {
      if (stopped) return;
      rafId = requestAnimationFrame(tick);
      if (now - lastDraw < 33) return; // ~30 FPS
      lastDraw = now;

      try {
        const frame = scratch ? kernel.frame(scratch) : kernel.frame();
        if (!frame) return;

        if (
          !imageData ||
          imageData.width !== frame.width ||
          imageData.height !== frame.height
        ) {
          canvas.width = frame.width;
          canvas.height = frame.height;
          const needed = frame.width * frame.height * 4;
          scratch = new Uint8ClampedArray(new ArrayBuffer(needed));
          const copy = new Uint8ClampedArray(new ArrayBuffer(needed));
          copy.set(frame.data);
          imageData = new ImageData(copy, frame.width, frame.height);
          setFrameSize({ w: frame.width, h: frame.height });
        } else {
          imageData.data.set(frame.data);
        }

        ctx.putImageData(imageData, 0, 0);
        setHasFrame(true);
        const ev = kernel.evdev;
        if (ev) {
          setInputInfo((prev) =>
            prev.kbd === ev.keyboardOpen && prev.tab === ev.tabletOpen && prev.ptr === ev.mouseOpen
              ? prev
              : { kbd: ev.keyboardOpen, tab: ev.tabletOpen, ptr: ev.mouseOpen },
          );
        }
      } catch {
        // 忽略退出瞬间的读取错误
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      kernel.evdev?.releaseAll();
    };
  }, [kernel]);

  const sendTabletCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    const evdev = kernel?.evdev;
    if (!canvas || !evdev) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    // unkernel evdev.moveTo() 接收 [0, 1] 归一化坐标，内部再乘以 32768
    evdev.moveTo(nx, ny);
  };

  return (
    <section
      className={`display-panel ${isFullscreen ? 'is-fullscreen' : ''}`}
      aria-label="Linux 图形画面"
    >
      <div className="display-header">
        <span>
          {gpuEnabled ? 'GPU (virtio-gpu + WebGL2)' : 'DISPLAY (/dev/fb0)'}
          {frameSize ? ` · ${frameSize.w}×${frameSize.h}` : mode ? ` · ${mode.width}×${mode.height}` : ' · 等待程序打开'}
          {` · KBD:${inputInfo.kbd ? 'ON' : 'OFF'} PTR:${inputInfo.tab || inputInfo.ptr ? 'ON' : 'OFF'}`}
        </span>
        <div className="log-actions">
          <button
            type="button"
            className="log-btn"
            onClick={() => setIsFullscreen((v) => !v)}
          >
            {isFullscreen ? '退出全屏' : '全屏'}
          </button>
          <button
            type="button"
            className="log-btn"
            onClick={() => canvasRef.current?.focus()}
          >
            聚焦键鼠
          </button>
          <button
            type="button"
            className="log-btn"
            onClick={() => {
              setIsFullscreen(false);
              onClose();
            }}
          >
            收起
          </button>
        </div>
      </div>

      <div ref={bodyRef} className="display-body">
        {!hasFrame && (
          <div className="display-empty">
            <div>当前没有程序向 <code>/dev/fb0</code> 输出画面</div>
            <div className="display-hint">
              点击画面可聚焦键盘与鼠标；在 Linux 中运行图形程序（如 Xorg / framebuffer 工具）即可在此实时显示。
            </div>
          </div>
        )}
        <canvas
          ref={canvasRef}
          tabIndex={0}
          className={`display-canvas ${hasFrame ? '' : 'hidden'}`}
          onContextMenu={(e) => e.preventDefault()}
          onPointerMove={(e) => {
            sendTabletCoords(e);
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.focus();
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
            sendTabletCoords(e);
            const btn = domButtonToLinux(e.button);
            if (btn !== undefined) {
              kernel?.evdev?.tabletButton(btn, true);
            }
          }}
          onPointerUp={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const btn = domButtonToLinux(e.button);
            if (btn !== undefined) {
              kernel?.evdev?.tabletButton(btn, false);
            }
            try {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            } catch {
              // ignore
            }
          }}
          onPointerCancel={(e) => {
            const btn = domButtonToLinux(e.button);
            if (btn !== undefined) {
              kernel?.evdev?.tabletButton(btn, false);
            }
          }}
          onWheel={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!kernel?.evdev) return;
            const clicks = e.deltaY === 0 ? 0 : e.deltaY > 0 ? -1 : 1;
            if (clicks !== 0) kernel.evdev.tabletWheel(clicks);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            const code = domCodeToLinux(e.code);
            if (code !== undefined) {
              e.preventDefault();
              kernel?.evdev?.key(code, true);
            }
          }}
          onKeyUp={(e) => {
            e.stopPropagation();
            const code = domCodeToLinux(e.code);
            if (code !== undefined) {
              e.preventDefault();
              kernel?.evdev?.key(code, false);
            }
          }}
          onBlur={() => {
            kernel?.evdev?.releaseAll();
          }}
        />
      </div>
    </section>
  );
}
