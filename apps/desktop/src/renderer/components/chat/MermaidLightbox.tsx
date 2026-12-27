import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { usePreviewFocusReturn } from './PreviewChrome';
import { PlaintextEditor } from '@/components/markdown/PlaintextEditor';

import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { FocusScope } from '@radix-ui/react-focus-scope';
import {
  PREVIEW_PANEL_CLASS,
  PREVIEW_PANEL_STYLE,
  PreviewHeader,
  PreviewFooter,
  PreviewButton as ToolbarButton,
  PreviewScrim,
} from './PreviewChrome';
import { ActivePreviewCollection } from './AttachmentCollectionContext';
import { useChatSessionFile } from './ChatSessionFileContext';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { createPortal } from 'react-dom';
import { Check, Copy, Minus, Pen, Plus, Maximize } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { standaloneMermaidSvg } from '@/lib/mermaidDiagram';
import { resolveExportBackground, svgToPngBlob } from '@/lib/rasterizeToImage';
import { blobToDataUrl } from '@/lib/annotationBurnIn';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { getMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import { MediaSidebarAction, openMediaInSidebar } from './MediaSidebarAction';
import { useAutoOpenInSidebar, useAutoSidebarPreviewDisabled } from './SidebarPreviewAction';
import { useCopyAsImage } from './useCopyAsImage';
import {
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_WHEEL_IDLE_MS,
  LIGHTBOX_ZOOM_STEP,
  clampScale,
  type LightboxViewport,
  normalizeWheelDelta,
  wheelZoomFactor,
  zoomAtPoint,
} from './lightboxGestures';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

interface MermaidLightboxProps {
  svg: string;
  source?: string;
  menu?: ReactNode;
  onAnnotate?: () => void;
  onClose: () => void;
  forceModal?: boolean;
}

export function MermaidLightbox(props: MermaidLightboxProps) {
  const collection = useContext(ActivePreviewCollection);
  const disabled = useAutoSidebarPreviewDisabled();
  const file = useChatSessionFile();
  const target = useSidebarTargetSessionId(file.disableFileSidebar ? undefined : file.sessionId);
  const suppressModal = useAutoOpenInSidebar({
    enabled:
      !props.forceModal &&
      !disabled &&
      !collection &&
      getMediaPreviewOpenPreference() === 'sidebar' &&
      Boolean(target),
    open: async (isCurrent) => {
      const blob = await svgToPngBlob(props.svg, {
        background: resolveExportBackground(null),
        fontFamily: window.getComputedStyle(document.body).fontFamily,
      });
      if (!isCurrent()) return undefined;
      const dataUrl = await blobToDataUrl(blob);
      if (!isCurrent()) return undefined;
      return openMediaInSidebar({
        target: target!,
        kind: 'image',
        src: dataUrl,
        filename: 'Mermaid.png',
        isCurrent,
        fallbackName: 'Mermaid.png',
      });
    },
    onOpened: props.onClose,
  });
  if (suppressModal) return null;
  return <MermaidLightboxContent {...props} />;
}

function MermaidLightboxContent({ svg, source, menu, onAnnotate, onClose }: MermaidLightboxProps) {
  const restorePreviewFocus = usePreviewFocusReturn();
  const { t } = useTranslation();
  const [showSource, setShowSource] = useState(false);
  const [isVisible, setIsVisible] = useState(false);
  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isWheeling, setIsWheeling] = useState(false);
  const dragStartRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  const isClosingRef = useRef(false);
  const isWheelingRef = useRef(false);
  const wheelIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  useLightboxLayerPresence();
  const stageRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<LightboxViewport>({ scale: 1, tx: 0, ty: 0 });

  const exportImage = () => svgToPngBlob(svg, {
    background: resolveExportBackground(cardRef.current),
    fontFamily: window.getComputedStyle(cardRef.current ?? document.body).fontFamily,
  });
  const { copiedImage, copyAsImage } = useCopyAsImage(async () => ({
    blob: await exportImage(),
    plainText: source,
  }));

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  const applyViewport = useCallback((next: LightboxViewport) => {
    viewportRef.current = next;
    setScale(next.scale);
    setTranslate({ x: next.tx, y: next.ty });
  }, []);

  const markWheeling = useCallback(() => {
    if (!isWheelingRef.current) {
      isWheelingRef.current = true;
      setIsWheeling(true);
    }
    if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current);
    wheelIdleTimerRef.current = setTimeout(() => {
      isWheelingRef.current = false;
      setIsWheeling(false);
      wheelIdleTimerRef.current = null;
    }, LIGHTBOX_WHEEL_IDLE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current);
    };
  }, []);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsVisible(false);
    setTimeout(() => onClose(), 200);
  }, [onClose]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
      const overlay = overlayRef.current;
      if (!overlay || isLightboxCovered(overlay)) return;
      e.preventDefault();
      e.stopPropagation();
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
    const onWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      const current = viewportRef.current;

      const isZoomGesture = e.ctrlKey || e.metaKey;
      if (isZoomGesture) {
        markWheeling();
        const rect = stage.getBoundingClientRect();
        const point = {
          cx: e.clientX - rect.left - rect.width / 2,
          cy: e.clientY - rect.top - rect.height / 2,
        };
        const next = zoomAtPoint(
          current,
          point,
          wheelZoomFactor(e.deltaY, e.deltaMode),
          LIGHTBOX_MIN_SCALE,
          LIGHTBOX_MAX_SCALE,
        );
        if (next !== current) applyViewport(next);
        return;
      }

      if (current.scale <= 1 || (e.deltaX === 0 && e.deltaY === 0)) return;
      markWheeling();
      applyViewport({
        ...current,
        tx: current.tx - normalizeWheelDelta(e.deltaX, e.deltaMode),
        ty: current.ty - normalizeWheelDelta(e.deltaY, e.deltaMode),
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [applyViewport, markWheeling]);

  function handleMouseDown(e: React.MouseEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    setIsDragging(true);
    const current = viewportRef.current;
    dragStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      tx: current.tx,
      ty: current.ty,
    };
  }

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: globalThis.MouseEvent) => {
      const start = dragStartRef.current;
      if (!start) return;
      applyViewport({
        scale: viewportRef.current.scale,
        tx: start.tx + (e.clientX - start.x),
        ty: start.ty + (e.clientY - start.y),
      });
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

  function reset() {
    applyViewport({ scale: 1, tx: 0, ty: 0 });
  }

  function zoomBy(factor: number) {
    const current = viewportRef.current;
    const nextScale = clampScale(
      current.scale * factor,
      LIGHTBOX_MIN_SCALE,
      LIGHTBOX_MAX_SCALE,
    );
    if (nextScale === current.scale) return;
    applyViewport({ ...current, scale: nextScale });
  }

  function handleOverlayClick(e: React.MouseEvent) {
    if (e.target === e.currentTarget) handleClose();
  }

  const overlay = (
    <>
    <PreviewScrim onClose={handleClose} />
    <FocusScope onUnmountAutoFocus={restorePreviewFocus} trapped loop asChild
      onMountAutoFocus={(event) => { event.preventDefault(); overlayRef.current?.focus(); }}
    >
      <div
      ref={overlayRef}
      data-mermaid-lightbox-overlay
      data-lightbox-layer
      className={PREVIEW_PANEL_CLASS}
      style={{
        ...PREVIEW_PANEL_STYLE,
        zIndex: Z_INDEX_LAYERS.fullscreen,
        transition: 'opacity 200ms ease',
        opacity: isVisible ? 1 : 0,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
      }}
      onClick={handleOverlayClick}
    >
        {showSource ? (
          <div className="absolute inset-x-0 bottom-16 top-16 flex bg-[var(--surface)]">
            <PlaintextEditor readOnly initialValue={source ?? svg} showLineNumbers />
          </div>
        ) : null}
        <div
        ref={stageRef}
        style={{
          position: 'absolute',
          inset: 0,
          display: showSource ? 'none' : 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: isDragging ? 'grabbing' : 'grab',
        }}
        onMouseDown={handleMouseDown}
        onDoubleClick={reset}
      >
        <div
          ref={cardRef}
          className={cn(
            'rounded-xl border border-[var(--msg-code-block-border)]',
            'bg-[var(--msg-code-block-bg)]',
            'p-6',
            '[&>svg]:!w-full [&>svg]:!h-full [&>svg]:!max-w-none [&>svg]:!max-h-none',
          )}
          style={{
            transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})`,
            transformOrigin: 'center center',
            transition: isDragging || isWheeling ? 'none' : 'transform 80ms ease-out',
            width: 'calc(var(--preview-width) - 80px)',
            height: 'calc(var(--preview-height) - 140px)',
            userSelect: 'none',
            pointerEvents: 'none',
            boxShadow: 'var(--shadow-menu)',
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>

        <PreviewHeader
          name="Mermaid"
          actions={!showSource && (
            <MediaSidebarAction kind="image" filename="Mermaid.png"
              resolveSrc={async () => blobToDataUrl(await exportImage())} onOpened={handleClose} />
          )}
          onClose={handleClose}
          onSave={() => {
            const reader = new FileReader();
            reader.onload = () => {
              if (typeof reader.result === 'string')
                void window.electronAPI
                  .saveMediaAs({ url: reader.result })
                  .catch(() => toast.error(t('chat.media.saveFailed')));
            };
            reader.readAsDataURL(new Blob([standaloneMermaidSvg(svg)], { type: 'image/svg+xml' }));
          }}
          menu={
            source ? (
              <>
                {menu}
                <DropdownMenuItem onClick={() => setShowSource((value) => !value)}>
                  {t(showSource ? 'attachmentPreview.rendered' : 'attachmentPreview.source')}
                </DropdownMenuItem>
              </>
            ) : undefined
          }
        />
        <PreviewFooter>
          <ToolbarButton label={t('attachmentPreview.fit')}
        onClick={reset}>
            <Maximize className="h-4 w-4" />
          </ToolbarButton>
        <ToolbarButton
          onClick={() => zoomBy(1 / LIGHTBOX_ZOOM_STEP)}
          label={t('chat.mermaidLightbox.zoomOut')}
        >
          <Minus className="h-4 w-4" />
        </ToolbarButton>
        <span className="px-2 text-12 tabular-nums text-[var(--lightbox-toolbar-fg)] select-none">
          {Math.round(scale * 100)}%
          </span>
        <ToolbarButton
          onClick={() => zoomBy(LIGHTBOX_ZOOM_STEP)}
          label={t('chat.mermaidLightbox.zoomIn')}
        >
          <Plus className="h-4 w-4" />
        </ToolbarButton>
        <div className="mx-1 h-5 w-px bg-[var(--lightbox-toolbar-border)]" />
        {onAnnotate ? (
          <ToolbarButton onClick={onAnnotate} label={t('chat.mermaid.annotate')}>
            <Pen className="h-4 w-4" />
          </ToolbarButton>
        ) : null}
        <ToolbarButton
          onClick={copyAsImage}
          label={copiedImage ? t('chat.mermaid.copied') : t('chat.mermaid.copy')}
        >
          {copiedImage ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </ToolbarButton>
      </PreviewFooter>
      </div>
    </FocusScope>
    </>
  );

  return createPortal(overlay, document.body);
}
