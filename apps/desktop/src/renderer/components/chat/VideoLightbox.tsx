import { usePreviewFocusReturn } from './PreviewChrome';
import { AttachmentCollectionPreview, useOpeningCollection } from './AttachmentCollection';
import { ActivePreviewCollection } from './AttachmentCollectionContext';

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { Copy, FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { getMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import { useChatSessionFile } from './ChatSessionFileContext';
import { useVideoContextMenu } from './useVideoContextMenu';
import {
  canOpenMediaInSidebar,
  MediaSidebarAction,
  mediaSidebarFallbackKey,
  openMediaInSidebar,
} from './MediaSidebarAction';
import { useAutoOpenInSidebar, useAutoSidebarPreviewDisabled } from './SidebarPreviewAction';
import { PREVIEW_PANEL_CLASS, PREVIEW_PANEL_STYLE, PreviewHeader, PreviewFooter, PreviewScrim } from './PreviewChrome';
import { RemoteFileWaiting } from './RemoteFileWaiting';
import { hasVideoCover, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import {
  isRemoteMediaUrl,
  nextRemoteMediaManualRetryToken,
  parseRemoteMediaUrl,
  toRemoteMediaManualRetryUrl,
} from '../../../shared/remoteMediaUrl';
import { videoCoverUrl } from '../../../shared/videoCoverUrl';

const FIRST_FRAME_TIMEOUT_MS = 8_000;

interface VideoLightboxProps {
  trackPresence?: boolean;
  src: string;
  filename?: string;
  sessionId?: string;
  kind?: 'video' | 'audio';
  initialTime?: number;
  forceModal?: boolean;
  onClose: (time?: number) => void;
  onUnplayable?: () => void;
}

export function VideoLightbox(props: VideoLightboxProps) {
  const { t } = useTranslation();
  const collection = useContext(ActivePreviewCollection);
  const disabled = useAutoSidebarPreviewDisabled();
  const file = useChatSessionFile();
  const target = useSidebarTargetSessionId(file.disableFileSidebar ? undefined : props.sessionId ?? file.sessionId);
  const kind = props.kind ?? 'video';
  const suppressModal = useAutoOpenInSidebar({
    enabled:
      !props.forceModal &&
      !disabled &&
      !collection &&
      getMediaPreviewOpenPreference() === 'sidebar' &&
      Boolean(target) &&
      canOpenMediaInSidebar({ kind, src: props.src }),
    open: (isCurrent) =>
      openMediaInSidebar({
        target: target!,
        kind,
        src: props.src,
        filename: props.filename,
        time: props.initialTime && props.initialTime > 0 ? props.initialTime : undefined,
        isCurrent,
        fallbackName: t(mediaSidebarFallbackKey(kind)),
      }),
    onOpened: () => props.onClose(props.initialTime),
  });
  const items = useOpeningCollection(props.src);
  if (suppressModal) return null;
  return items ? (
    <AttachmentCollectionPreview
      items={items}
      source={props.src}
      onClose={props.onClose}
      initial={<VideoLightboxContent {...props} trackPresence={false} />}
    />
  ) : (
    <VideoLightboxContent {...props} />
  );
}

function releaseMediaElement(el: HTMLMediaElement | null): void {
  if (!el || (!el.hasAttribute('src') && !el.srcObject)) return;
  try {
    el.pause();
  } catch {
  }
  if (el.srcObject) el.srcObject = null;
  el.removeAttribute('src');
  el.load();
}

function VideoLightboxContent({
  src,
  filename,
  sessionId,
  kind = 'video',
  initialTime = 0, onClose, trackPresence, onUnplayable }: VideoLightboxProps) {
  const restorePreviewFocus = usePreviewFocusReturn();
  const { t } = useTranslation();
  const Media = kind === 'audio' ? 'audio' : 'video';
  const [isVisible, setIsVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const [manualRetry, setManualRetry] = useState<{ src: string; token: string } | null>(null);
  const mediaSrc =
    manualRetry?.src === src && isRemoteMediaUrl(src)
      ? toRemoteMediaManualRetryUrl(src, manualRetry.token)
      : src;
  const isClosingRef = useRef(false);
  const [readySrc, setReadySrc] = useState<string | null>(null);
  const waiting = isRemoteMediaUrl(src) && !failed && readySrc !== mediaSrc;
  const remoteSource = parseRemoteMediaUrl(src);
  const coverUrl =
    remoteSource?.origin.kind === 'device' && hasVideoCover(remoteSource.origUrl) ? videoCoverUrl(src) : undefined;
  const displayName = filename ?? previewSourceName(src, t('attachmentPreview.video'));
  const onUnplayableRef = useRef(onUnplayable);
  onUnplayableRef.current = onUnplayable;
  useEffect(() => {
    if (!waiting || !onUnplayableRef.current) return;
    const timer = setTimeout(() => {
      if (!isClosingRef.current) onUnplayableRef.current?.();
    }, FIRST_FRAME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting, mediaSrc]);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useLightboxLayerPresence(trackPresence);
  const { menuPos, setMenuPos, portalContainer, restoreVideoFocus } = useVideoContextMenu(videoRef, src);
  const lastMenuCloseAt = useRef(0);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    const time = videoRef.current?.currentTime;
    releaseMediaElement(videoRef.current);
    setIsVisible(false);
    setTimeout(() => onClose(time), 200);
  }, [onClose]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || isClosingRef.current) return;
    const unregister = registerMedia(el);
    el.setAttribute('src', mediaSrc);
    return () => {
      unregister();
      releaseMediaElement(el);
    };
  }, [kind, mediaSrc]);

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

  const canRevealInFolder = src.startsWith('xdt-video://') || src.startsWith('cindy-media://');

  async function handleRevealInFolder(): Promise<void> {
    const res = await window.electronAPI.showItemInFolder({ url: src });
    if (!res.success) {
      toast.error(res.error ?? t('chat.media.openFolderFailed'));
    }
    setMenuPos(null);
  }

  async function handleCopyVideo(): Promise<void> {
    const res = await window.electronAPI.copyMediaToClipboard({ url: src });
    if (res.success) {
      toast.success(t('chat.media.videoCopied'));
    } else {
      toast.error(res.error ?? t('chat.media.copyFailed'));
    }
    setMenuPos(null);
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
        videoRef.current?.focus();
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
          name={displayName}
          actions={
            <MediaSidebarAction
              kind={kind}
              src={src}
              filename={filename}
              sessionId={sessionId}
              mediaRef={videoRef}
              onOpened={handleClose}
            />
          }
          onClose={handleClose}
          onMenuClose={() => {
            lastMenuCloseAt.current = performance.now();
          }}
          onSave={
            /^(https?|cindy-remote-media|cindy-media|xdt-video|xdt-file|xdt-audio):/.test(src)
              ? () => {
                  void window.electronAPI
                    .saveMediaAs({ url: src.replace('xdt-audio:', 'xdt-file:') })
                    .catch(() => toast.error(t('chat.userMessage.attachmentSaveFailed')));
                }
              : undefined
          }
          menu={
            canRevealInFolder ? (
              <>
                <DropdownMenuItem onClick={handleCopyVideo}>
                  <Copy className="mr-2 h-4 w-4" />
                  {t('chat.media.copyVideo')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={handleRevealInFolder}>
                  <FolderOpen className="mr-2 h-4 w-4" />
                  {t('chat.media.revealVideo')}
                </DropdownMenuItem>
              </>
            ) : undefined
          }
        />
      {waiting ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 top-16 z-raised">
          <RemoteFileWaiting name={displayName} coverUrl={coverUrl} />
        </div>
      ) : null}
      <Media
          ref={videoRef}
        controls
        autoPlay
        loop={kind !== 'audio'}
        preload="metadata"
          playsInline
          onLoadedMetadata={() => {
            if (videoRef.current) videoRef.current.currentTime = initialTime;
          }}
          onLoadedData={() => setReadySrc(mediaSrc)}
        tabIndex={0}
        style={{
            width: kind === 'audio' ? 'min(640px, calc(var(--preview-width) - 80px))' : 'calc(var(--preview-width) - 80px)',
            maxWidth: 'calc(var(--preview-width) - 80px)',
          maxHeight: 'calc(var(--preview-height) - 160px)',
          objectFit: 'contain',
          cursor: 'default',
          position: 'relative',
          zIndex: 1,
          opacity: waiting ? 0 : 1,
        }}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => {
          if (!canRevealInFolder) return;
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
        onError={() => {
          if (isClosingRef.current) return;
          if (waiting && onUnplayable) onUnplayable();
          else setFailed(true);
        }}
      />
        {failed ? (
          <PreviewFooter>
            <span className="text-sm text-[var(--text-secondary)]">
              {t('chat.media.videoUnavailable')}
            </span>
            <button
              type="button"
              className="rounded-full border border-[var(--border-default)] px-4 py-2 text-sm"
              onClick={() => {
                setFailed(false);
                if (isRemoteMediaUrl(src)) {
                  setManualRetry({ src, token: nextRemoteMediaManualRetryToken() });
                } else {
                  videoRef.current?.load();
                }
              }}
            >
              {t('attachmentPreview.retry')}
            </button>
          </PreviewFooter>
        ) : (
          <PreviewFooter collectionOnly />
        )}
        {canRevealInFolder ? (
        <DropdownMenu
          modal={!portalContainer}
          open={menuPos !== null}
          onOpenChange={(open) => {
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
          <DropdownMenuContent
            align="start" sideOffset={2}
            portalContainer={portalContainer}
            style={portalContainer ? { pointerEvents: 'auto' } : undefined}
            onCloseAutoFocus={restoreVideoFocus}
          >
            <DropdownMenuItem onClick={handleCopyVideo}>
              <Copy className="mr-2 h-4 w-4" />
              {t('chat.media.copyVideo')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={handleRevealInFolder}>
              <FolderOpen className="mr-2 h-4 w-4" />
              {t('chat.media.revealVideo')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
    </FocusScope>
    </>
  );

  return createPortal(overlay, document.body);
}
