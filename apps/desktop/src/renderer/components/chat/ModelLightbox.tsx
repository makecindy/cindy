import { usePreviewFocusReturn } from './PreviewChrome';
import { ActivePreviewCollection } from './AttachmentCollectionContext';
import {
  canOpenMediaInSidebar,
  MediaSidebarAction,
  mediaSidebarFallbackKey,
  openMediaInSidebar,
} from './MediaSidebarAction';
import { useAutoOpenInSidebar, useAutoSidebarPreviewDisabled } from './SidebarPreviewAction';
import { useChatSessionFile } from './ChatSessionFileContext';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { getMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import {
  PREVIEW_PANEL_CLASS,
  PREVIEW_PANEL_STYLE,
  PreviewHeader,
  PreviewFooter,
  PreviewButton,
  PreviewScrim,
} from './PreviewChrome';
import { previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useModelViewer } from './useModelViewer';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { Box, FolderOpen, RotateCcw, Minus, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { toLocalFileUrl } from '@/lib/localPathResolver';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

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
  sessionId?: string;
  trackPresence?: boolean;
  source: ModelLightboxSource;
  onClose: () => void;
  filename?: string;
  forceModal?: boolean;
}

export function ModelLightbox(props: ModelLightboxProps) {
  const { t } = useTranslation();
  const collection = useContext(ActivePreviewCollection);
  const disabled = useAutoSidebarPreviewDisabled();
  const file = useChatSessionFile();
  const target = useSidebarTargetSessionId(file.disableFileSidebar ? undefined : props.sessionId ?? file.sessionId);
  const modelUrl = props.source.kind === 'local' ? toLocalFileUrl(props.source.absPath) : props.source.url;
  const poster = props.source.kind === 'blob' ? props.source.poster : undefined;
  const suppressModal = useAutoOpenInSidebar({
    enabled:
      !props.forceModal &&
      !disabled &&
      !collection &&
      getMediaPreviewOpenPreference() === 'sidebar' &&
      Boolean(target) &&
      canOpenMediaInSidebar({ kind: 'model', src: modelUrl }),
    open: (isCurrent) =>
      openMediaInSidebar({
        target: target!,
        kind: 'model',
        src: modelUrl,
        filename: props.filename,
        poster,
        isCurrent,
        fallbackName: t(mediaSidebarFallbackKey('model')),
      }),
    onOpened: props.onClose,
  });
  if (suppressModal) return null;
  return <ModelLightboxContent {...props} />;
}

function ModelLightboxContent({ source, onClose, filename, trackPresence, sessionId }: ModelLightboxProps) {
  const restorePreviewFocus = usePreviewFocusReturn();
  const { t } = useTranslation();
  const [isVisible, setIsVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const { viewerReady, modelViewerRef } = useModelViewer(setFailed, retry);
  const isClosingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const lastMenuCloseAt = useRef(0);
  const [modelUrl] = useState<string | null>(
    source.kind === 'local' ? toLocalFileUrl(source.absPath) : source.url,
  );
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
      if (
        e.defaultPrevented ||
        e.key !== 'Escape' ||
        e.repeat ||
        e.isComposing ||
        e.keyCode === 229 ||
        document.fullscreenElement
      ) {
        return;
      }
      const overlay = overlayRef.current;
      if (overlay && isLightboxCovered(overlay)) return;
      if (performance.now() - lastMenuCloseAt.current < 150) return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleClose]);

  useEffect(() => {
    const container = document.querySelector(
      '[data-scroll-container]',
    ) as HTMLElement | null;
    if (container) container.style.overflowY = 'hidden';
    return () => {
      if (container) container.style.overflowY = '';
    };
  }, []);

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

  const overlay = (
    <>
    <PreviewScrim
      onClose={() => {
        if (performance.now() - lastMenuCloseAt.current < 150) return;
        handleClose();
      }}
    />
    <FocusScope
      onUnmountAutoFocus={restorePreviewFocus}
      asChild
      trapped
      loop
      onMountAutoFocus={(event) => {
        event.preventDefault();
        overlayRef.current?.focus();
      }}
    >
    <div
      ref={overlayRef}
      data-lightbox-layer
      className={PREVIEW_PANEL_CLASS}
      style={{
        ...PREVIEW_PANEL_STYLE,
        zIndex: Z_INDEX_LAYERS.fullscreen,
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
          actions={modelUrl && (
            <MediaSidebarAction kind="model" src={modelUrl} filename={filename} poster={poster} sessionId={sessionId} onOpened={handleClose} />
          )}
          name={
            filename ??
            previewSourceName(
              source.kind === 'local' ? source.absPath : source.url,
              t('chat.media.modelPreviewAlt'),
            )
          }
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
    </div>
    </FocusScope>
    </>
  );

  return createPortal(overlay, document.body);
}
