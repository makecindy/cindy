import { AttachmentCollectionPreview, useOpeningCollection } from './AttachmentCollection';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { useVideoContextMenu } from './useVideoContextMenu';
import { PreviewHeader, PreviewFooter } from './PreviewChrome';
import { PreviewWindow } from './PreviewWindow';
import { claimPreviewWindowEscape } from './previewWindowKeyOwnership';
import { previewSourceName } from '@cindy/maker-shared/attachment-preview';
import {
  isRemoteMediaUrl,
  nextRemoteMediaManualRetryToken,
  toRemoteMediaManualRetryUrl,
} from '../../../shared/remoteMediaUrl';

interface VideoLightboxProps {
  trackPresence?: boolean;
  src: string;
  filename?: string;
  kind?: 'video' | 'audio';
  initialTime?: number;
  onClose: (time?: number) => void;
}

export function VideoLightbox(props: VideoLightboxProps) {
  const items = useOpeningCollection(props.src);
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
  kind = 'video',
  initialTime = 0, onClose, trackPresence }: VideoLightboxProps) {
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
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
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
      if (e.key !== 'Escape' || document.fullscreenElement) return;
      if (performance.now() - lastMenuCloseAt.current < 150) return;
      if (!claimPreviewWindowEscape(e, panelRef.current)) return;
      handleClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleClose]);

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
    <PreviewWindow
      ariaLabel={filename ?? previewSourceName(src, t('attachmentPreview.video'))}
      initialFocusRef={videoRef}
      panelRef={panelRef}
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
          name={filename ?? previewSourceName(src, t('attachmentPreview.video'))}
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
        tabIndex={0}
        style={{
            width: kind === 'audio' ? 'min(640px, calc(var(--preview-width) - 80px))' : 'calc(var(--preview-width) - 80px)',
            maxWidth: 'calc(var(--preview-width) - 80px)',
          maxHeight: 'calc(var(--preview-height) - 160px)',
          objectFit: 'contain',
          cursor: 'default',
          position: 'relative',
          zIndex: 1,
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
            setFailed(true);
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
    </PreviewWindow>
  );

  return overlay;
}
