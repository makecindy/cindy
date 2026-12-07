import { PreviewHeader, PreviewFooter, PreviewButton } from './PreviewChrome';
import { PreviewWindow } from './PreviewWindow';
import { claimPreviewWindowEscape } from './previewWindowKeyOwnership';
import { previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Box, FolderOpen, RotateCcw, Minus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { toLocalFileUrl } from '@/lib/localPathResolver';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export type ModelLightboxSource =
  | {
      kind: 'blob';
      url: string;
      poster?: string;
    }
  | {
      kind: 'local';
      absPath: string;
    };

interface ModelLightboxProps {
  trackPresence?: boolean;
  source: ModelLightboxSource;
  onClose: () => void;
  filename?: string;
}

let modelViewerModule: Promise<unknown> | null = null;

function loadModelViewer(): Promise<unknown> {
  modelViewerModule ??= import('@google/model-viewer').catch((err: unknown) => {
    modelViewerModule = null;
    throw err;
  });
  return modelViewerModule;
}

function isModelViewerDefined(): boolean {
  return customElements.get('model-viewer') !== undefined;
}

export function ModelLightbox({ source, onClose, filename, trackPresence }: ModelLightboxProps) {
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [viewerReady, setViewerReady] = useState(isModelViewerDefined);
  const isClosingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const lastMenuCloseAt = useRef(0);
  const [modelUrl] = useState<string | null>(
    source.kind === 'local' ? toLocalFileUrl(source.absPath) : source.url,
  );
  const modelViewerRef = useRef<HTMLElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useLightboxLayerPresence(trackPresence);
  const [modelPending, setModelPending] = useState<'open' | 'reveal' | null>(null);

  const zoomModel = (factor: number) => {
    const viewer = modelViewerRef.current as
      (HTMLElement & { getCameraOrbit?(): { theta: number; phi: number; radius: number } }) | null;
    const orbit = viewer?.getCameraOrbit?.();
    if (orbit)
      viewer!.setAttribute(
        'camera-orbit',
        `${orbit.theta}rad ${orbit.phi}rad ${orbit.radius * factor}m`,
      );
  };

  const poster = source.kind === 'blob' ? source.poster : undefined;

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    (document.activeElement as HTMLElement | null)?.blur?.();
    setIsVisible(false);
    setTimeout(() => onCloseRef.current(), 200);
  }, []);

  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.fullscreenElement) return;
      if (performance.now() - lastMenuCloseAt.current < 150) return;
      if (!claimPreviewWindowEscape(e, overlayRef.current)) return;
      handleClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleClose]);

  useLayoutEffect(() => {
    const el = modelViewerRef.current;
    if (!el) return;
    const onError = () => {
      setFailed(true);
    };
    el.addEventListener('error', onError);
    return () => el.removeEventListener('error', onError);
  }, [retry, viewerReady]);

  useEffect(() => {
    if (viewerReady) return;
    let cancelled = false;
    loadModelViewer().then(
      () => {
        if (!cancelled) setViewerReady(true);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [viewerReady, retry]);

  async function handleModelAction(action: 'open' | 'reveal'): Promise<void> {
    if (modelPending) return;
    setModelPending(action);
    try {
      if (source.kind === 'blob') {
        if (action === 'open') {
          await window.electronAPI.openMediaWithDefaultApp({ url: source.url });
        } else {
          const res = await window.electronAPI.showItemInFolder({ url: source.url });
          if (!res.success) {
            toast.error(res.error ?? t('chat.media.openFolderFailed'));
          }
        }
      } else {
        const res =
          action === 'open'
            ? await window.electronAPI.openPath(source.absPath)
            : await window.electronAPI.showItemInFolder({ filePath: source.absPath });
        if (shouldShowOpenPathError(res)) {
          toast.error(
            res.error ??
              (action === 'open'
                ? t('chat.media.openModelFailed', 'Failed to open model')
                : t('chat.media.openFolderFailed')),
          );
        }
      }
    } catch (err) {
      toast.error(
        extractIpcError(err)?.message ??
          (action === 'open'
            ? t('chat.media.openModelFailed', 'Failed to open model')
            : t('chat.media.openFolderFailed')),
      );
    } finally {
      setModelPending(null);
      setMenuPos(null);
    }
  }

  const previewName =
    filename ??
    previewSourceName(
      source.kind === 'local' ? source.absPath : source.url,
      t('chat.media.modelPreviewAlt'),
    );

  const overlay = (
    <PreviewWindow
      ariaLabel={previewName}
      panelRef={overlayRef}
      onBackgroundClick={() => {
        if (performance.now() - lastMenuCloseAt.current < 150) return;
        handleClose();
      }}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        transition: 'opacity 200ms ease',
        opacity: isVisible ? 1 : 0,
        cursor: 'default',
      }}
    >
      <button
        type="button"
          tabIndex={-1}
          aria-hidden="true"
          style={{
          position: 'absolute',
          inset: 0,
          border: 0,
          padding: 0,
          background: 'transparent',
          cursor: 'default',
        }}
        onClick={() => {
          if (performance.now() - lastMenuCloseAt.current < 150) return;
          handleClose();
        }}
      />
        <PreviewHeader
          name={previewName}
          onClose={handleClose}
          onSave={() => {
            void window.electronAPI
              .saveMediaAs({
                url: source.kind === 'local' ? toLocalFileUrl(source.absPath) : source.url,
              })
              .catch(() => toast.error(t('chat.media.saveFailed')));
          }}
          onMenuClose={() => {
            lastMenuCloseAt.current = performance.now();
          }}
          menu={
            <>
              <DropdownMenuItem
                disabled={modelPending !== null}
                onClick={() => void handleModelAction('open')}
              >
                <Box className="mr-2 h-4 w-4" />
                {t('chat.media.openModel')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={modelPending !== null}
                onClick={() => void handleModelAction('reveal')}
              >
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealModel')}
              </DropdownMenuItem>
            </>
          }
        />
      <div
        style={{
          width: 'min(calc(var(--preview-width) - 80px), 1024px)',
          height: 'calc(var(--preview-height) - 160px)',
          position: 'relative',
          zIndex: 1,
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuPos({ x: e.clientX, y: e.clientY });
      }}
      >
        {viewerReady ? (
        <model-viewer
            key={retry}
            ref={modelViewerRef}
          {...(modelUrl ? { src: modelUrl } : {})}
          {...(poster ? { poster } : {})}
          alt={t('chat.media.modelPreviewAlt')}
          autoplay
          camera-controls
          interaction-prompt="none"
          shadow-intensity={0.8}
          exposure={1}
          loading="eager"
          reveal="auto"
          style={{
            width: '100%',
            height: '100%',
            backgroundColor: 'transparent',
          }}
        />
        ) : null}
        {modelUrl === null || (!viewerReady && !failed) ? (
          <div
            style={{
              position: 'absolute',
              top: '50%',
              left: '50%',
              transform: 'translate(-50%, -50%)',
              color: 'rgba(255,255,255,0.85)',
              pointerEvents: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--space-2)',
              fontSize: 13,
            }}
          >
            <Spinner size={16} />
            <span>{t('chat.media.modelLoading', '正在加载 3D 模型…')}</span>
          </div>
        ) : null}
      </div>

        {failed ? (
          <div className="absolute inset-x-0 top-20 z-raised flex items-center justify-center gap-3 bg-[var(--surface)] p-3 text-sm">
            <span>{t('chat.media.modelLoadFailed')}</span>
            <button
              type="button"
              onClick={() => {
                setFailed(false);
                setRetry((value) => value + 1);
              }}
            >
              {t('attachmentPreview.retry')}
            </button>
          </div>
        ) : null}
        <PreviewFooter>
          <PreviewButton label={t('attachmentPreview.zoomOut')} onClick={() => zoomModel(1.25)}>
            <Minus className="h-4 w-4" />
          </PreviewButton>
          <PreviewButton
            label={t('attachmentPreview.reset')}
            onClick={() => {
              const viewer = modelViewerRef.current;
              if (!viewer) return;
              viewer.setAttribute('camera-orbit', '0deg 75deg auto');
              viewer.setAttribute('camera-target', 'auto auto auto');
              viewer.setAttribute('field-of-view', 'auto');
            }}
          >
            <RotateCcw className="h-4 w-4" />
          </PreviewButton>
          <PreviewButton label={t('attachmentPreview.zoomIn')} onClick={() => zoomModel(0.8)}>
            <Plus className="h-4 w-4" />
          </PreviewButton>
        </PreviewFooter>

      <DropdownMenu
        open={menuPos !== null}
        onOpenChange={(open) => {
          if (!open && modelPending) return;
          if (!open) {
            setMenuPos(null);
            lastMenuCloseAt.current = performance.now();
          }
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: menuPos?.x ?? 0,
              top: menuPos?.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={2}>
          <DropdownMenuItem
            disabled={modelPending !== null}
            onSelect={(e) => {
              e.preventDefault();
              void handleModelAction('open');
            }}
          >
            {modelPending === 'open' ? (
              <Spinner size={16} className="mr-2" />
            ) : (
              <Box className="mr-2 h-4 w-4" />
            )}
            {t('chat.media.openModel', 'Open model')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={modelPending !== null}
            onSelect={(e) => {
              e.preventDefault();
              void handleModelAction('reveal');
            }}
          >
            {modelPending === 'reveal' ? (
              <Spinner size={16} className="mr-2" />
            ) : (
              <FolderOpen className="mr-2 h-4 w-4" />
            )}
            {t('chat.media.revealModel', 'Reveal model in folder')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </PreviewWindow>
  );

  return overlay;
}
