/**
 * SvgOriginalLightbox — 「查看原图」 for a ```svg fence.
 *
 * Shows the reply's original SVG as-is through `<img src="data:image/svg+xml,…">`:
 * the browser treats it as a static picture (no scripts, no external loads), so the
 * model's markup never becomes part of the page. Follows mainstream SVG viewers:
 * zoom and drag, fit / 1:1, light / dark / checkerboard background, intrinsic size
 * and file size, copy and download.
 *
 * Frame and gestures reuse the preview chrome and lightbox gesture math of the
 * other full-screen viewers.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { Check, Copy, Download, Minus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatSvgBytes, svgDataUrl, svgSourceInfo } from '@cindy/maker-shared/svg-to-rich-vector';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import {
  PREVIEW_PANEL_CLASS,
  PREVIEW_PANEL_STYLE,
  PreviewButton,
  PreviewFooter,
  PreviewHeader,
  PreviewScrim,
  usePreviewFocusReturn,
} from './PreviewChrome';
import {
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_WHEEL_IDLE_MS,
  LIGHTBOX_ZOOM_STEP,
  clampScale,
  normalizeWheelDelta,
  wheelZoomFactor,
  zoomAtPoint,
  type LightboxViewport,
} from './lightboxGestures';

type Backdrop = 'light' | 'dark' | 'checker';
type SizeMode = 'fit' | 'actual';

/**
 * Backdrops stay the same in both app modes, like an image editor's canvas: the
 * lightbox tokens are the only theme colors fixed to white / black in both modes.
 */
const WHITE = 'var(--lightbox-toolbar-fg-hover)';
const CHECKER_SQUARE = 'color-mix(in srgb, var(--overlay-lightbox) 12%, transparent)';
const BACKDROP_STYLE: Record<Backdrop, CSSProperties> = {
  light: { backgroundColor: WHITE },
  dark: { backgroundColor: 'var(--overlay-lightbox)' },
  checker: {
    backgroundColor: WHITE,
    backgroundImage: [
      `linear-gradient(45deg, ${CHECKER_SQUARE} 25%, transparent 25%)`,
      `linear-gradient(-45deg, ${CHECKER_SQUARE} 25%, transparent 25%)`,
      `linear-gradient(45deg, transparent 75%, ${CHECKER_SQUARE} 75%)`,
      `linear-gradient(-45deg, transparent 75%, ${CHECKER_SQUARE} 75%)`,
    ].join(', '),
    backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
    backgroundSize: '16px 16px',
  },
};

/** Stage padding around the picture, matching the other viewers' breathing room. */
const STAGE_INSET = { x: 80, y: 140 };

export function SvgOriginalLightbox({
  source,
  title,
  onClose,
}: {
  source: string;
  title?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const restorePreviewFocus = usePreviewFocusReturn();
  useLightboxLayerPresence();
  const src = useMemo(() => svgDataUrl(source), [source]);
  const info = useMemo(() => svgSourceInfo(source), [source]);
  const [backdrop, setBackdrop] = useState<Backdrop>('light');
  const [mode, setMode] = useState<SizeMode>('fit');
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(
    info.width && info.height ? { width: info.width, height: info.height } : null,
  );
  const [failed, setFailed] = useState(false);
  const [isVisible, setIsVisible] = useState(false);
  const [viewport, setViewport] = useState<LightboxViewport>({ scale: 1, tx: 0, ty: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isWheeling, setIsWheeling] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [copied, setCopied] = useState(false);
  const viewportRef = useRef(viewport);
  const dragStartRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const wheelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isClosingRef = useRef(false);
  const overlayRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const applyViewport = useCallback((next: LightboxViewport) => {
    viewportRef.current = next;
    setViewport(next);
  }, []);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => {
      cancelAnimationFrame(raf);
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsVisible(false);
    setTimeout(onClose, 200);
  }, [onClose]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const overlay = overlayRef.current;
      if (!overlay || isLightboxCovered(overlay)) return;
      event.preventDefault();
      event.stopPropagation();
      handleClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleClose]);

  useEffect(() => {
    const container = document.querySelector('[data-scroll-container]') as HTMLElement | null;
    if (container) container.style.overflowY = 'hidden';
    return () => {
      if (container) container.style.overflowY = '';
    };
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => setStageSize({ width: stage.clientWidth, height: stage.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  // Pinch / ctrl / ⌘ + wheel zooms at the cursor; plain wheel pans.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault();
      const current = viewportRef.current;
      setIsWheeling(true);
      if (wheelTimerRef.current) clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = setTimeout(() => setIsWheeling(false), LIGHTBOX_WHEEL_IDLE_MS);
      if (event.ctrlKey || event.metaKey) {
        const rect = stage.getBoundingClientRect();
        const next = zoomAtPoint(
          current,
          { cx: event.clientX - rect.left - rect.width / 2, cy: event.clientY - rect.top - rect.height / 2 },
          wheelZoomFactor(event.deltaY, event.deltaMode),
          LIGHTBOX_MIN_SCALE,
          LIGHTBOX_MAX_SCALE,
        );
        if (next !== current) applyViewport(next);
        return;
      }
      if (event.deltaX === 0 && event.deltaY === 0) return;
      applyViewport({
        ...current,
        tx: current.tx - normalizeWheelDelta(event.deltaX, event.deltaMode),
        ty: current.ty - normalizeWheelDelta(event.deltaY, event.deltaMode),
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [applyViewport]);

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (event: globalThis.MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      applyViewport({ scale: viewportRef.current.scale, tx: start.tx + event.clientX - start.x, ty: start.ty + event.clientY - start.y });
    };
    const onUp = () => {
      setIsDragging(false);
      dragStartRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [applyViewport, isDragging]);

  const showMode = (next: SizeMode) => {
    setMode(next);
    applyViewport({ scale: 1, tx: 0, ty: 0 });
  };
  const zoomBy = (factor: number) => {
    const current = viewportRef.current;
    const scale = clampScale(current.scale * factor, LIGHTBOX_MIN_SCALE, LIGHTBOX_MAX_SCALE);
    if (scale !== current.scale) applyViewport({ ...current, scale });
  };

  // Base size of the picture before zoom: fitted into the stage, or its own pixels.
  const fitWidth = Math.max(1, stageSize.width - STAGE_INSET.x);
  const fitHeight = Math.max(1, stageSize.height - STAGE_INSET.y);
  const baseRatio =
    mode === 'actual' || !natural ? 1 : Math.min(fitWidth / natural.width, fitHeight / natural.height);
  const base = natural ? { width: natural.width * baseRatio, height: natural.height * baseRatio } : null;

  async function copySource() {
    try {
      await navigator.clipboard.writeText(source);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  function download() {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string')
        void window.electronAPI.saveMediaAs({ url: reader.result }).catch(() => toast.error(t('chat.media.saveFailed')));
    };
    reader.readAsDataURL(new Blob([source], { type: 'image/svg+xml' }));
  }

  const size = info.width && info.height ? `${info.width} × ${info.height}` : null;
  const detail = [size, formatSvgBytes(info.bytes)].filter(Boolean).join(' · ');
  const segment = (active: boolean) =>
    cn(
      'h-8 rounded-full px-3 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
      active && 'bg-[var(--surface-hover)] text-[var(--text-primary)]',
    );

  const overlay = (
    <>
      <PreviewScrim onClose={handleClose} />
      <FocusScope
        onUnmountAutoFocus={restorePreviewFocus}
        trapped
        loop
        asChild
        onMountAutoFocus={(event) => {
          event.preventDefault();
          overlayRef.current?.focus();
        }}
      >
        <div
          ref={overlayRef}
          data-svg-original-lightbox
          data-lightbox-layer
          tabIndex={-1}
          className={PREVIEW_PANEL_CLASS}
          style={{
            ...PREVIEW_PANEL_STYLE,
            zIndex: Z_INDEX_LAYERS.fullscreen,
            transition: 'opacity 200ms ease',
            opacity: isVisible ? 1 : 0,
          }}
        >
          <div
            ref={stageRef}
            data-svg-original-stage
            data-backdrop={backdrop}
            className="absolute inset-x-0 bottom-16 top-16 overflow-hidden"
            style={{ ...BACKDROP_STYLE[backdrop], cursor: isDragging ? 'grabbing' : 'grab' }}
            onMouseDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              setIsDragging(true);
              const current = viewportRef.current;
              dragStartRef.current = { x: event.clientX, y: event.clientY, tx: current.tx, ty: current.ty };
            }}
            onDoubleClick={() => applyViewport({ scale: 1, tx: 0, ty: 0 })}
          >
            {failed ? (
              <div className="flex h-full items-center justify-center text-13 text-[var(--text-secondary)]">
                {t('chat.svg.unsupported')}
              </div>
            ) : (
              <div className="flex h-full w-full items-center justify-center">
                <img
                  src={src}
                  alt={title ?? ''}
                  draggable={false}
                  onLoad={(event) => {
                    const img = event.currentTarget;
                    if (!natural && img.naturalWidth > 0 && img.naturalHeight > 0)
                      setNatural({ width: img.naturalWidth, height: img.naturalHeight });
                  }}
                  onError={() => setFailed(true)}
                  style={{
                    width: base ? `${base.width}px` : undefined,
                    height: base ? `${base.height}px` : undefined,
                    maxWidth: 'none',
                    transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`,
                    transformOrigin: 'center center',
                    transition: isDragging || isWheeling ? 'none' : 'transform 80ms ease-out',
                    userSelect: 'none',
                    pointerEvents: 'none',
                  }}
                />
              </div>
            )}
          </div>

          <PreviewHeader
            name={title || 'SVG'}
            detail={detail}
            onClose={handleClose}
            actions={
              <>
                <PreviewButton label={copied ? t('chat.svg.copied') : t('chat.svg.copy')} onClick={() => void copySource()}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                </PreviewButton>
                <PreviewButton label={t('chat.svg.download')} onClick={download}>
                  <Download className="h-4 w-4" />
                </PreviewButton>
              </>
            }
          />
          <PreviewFooter>
            <div role="group" aria-label={t('chat.svg.background')} className="flex items-center gap-1">
              {(['light', 'dark', 'checker'] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={backdrop === value}
                  onClick={() => setBackdrop(value)}
                  className={segment(backdrop === value)}
                >
                  {t(
                    value === 'light'
                      ? 'chat.svg.backgroundLight'
                      : value === 'dark'
                        ? 'chat.svg.backgroundDark'
                        : 'chat.svg.backgroundChecker',
                  )}
                </button>
              ))}
            </div>
            <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
            <button type="button" aria-pressed={mode === 'fit'} onClick={() => showMode('fit')} className={segment(mode === 'fit')}>
              {t('chat.svg.fit')}
            </button>
            <button type="button" aria-pressed={mode === 'actual'} onClick={() => showMode('actual')} className={segment(mode === 'actual')}>
              {t('chat.svg.actualSize')}
            </button>
            <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
            <PreviewButton label={t('chat.svg.zoomOut')} onClick={() => zoomBy(1 / LIGHTBOX_ZOOM_STEP)}>
              <Minus className="h-4 w-4" />
            </PreviewButton>
            <span className="min-w-12 px-1 text-center text-12 tabular-nums text-[var(--text-secondary)] select-none">
              {Math.round(baseRatio * viewport.scale * 100)}%
            </span>
            <PreviewButton label={t('chat.svg.zoomIn')} onClick={() => zoomBy(LIGHTBOX_ZOOM_STEP)}>
              <Plus className="h-4 w-4" />
            </PreviewButton>
          </PreviewFooter>
        </div>
      </FocusScope>
    </>
  );

  return createPortal(overlay, document.body);
}
