import { CHAT_FOCUS_CLASS } from './chatChrome';
import { useEffect, useRef, useState } from 'react';
import { FolderOpen, VideoOff, Copy, Maximize2, Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { Tooltip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { useRemoteMediaErrorRetry } from '@/hooks/useRemoteMediaErrorRetry';
import { isRemoteMediaUrl, toRemoteMediaManualRetryUrl } from '../../../shared/remoteMediaUrl';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { useVideoContextMenu } from './useVideoContextMenu';
import { VideoLightbox } from './VideoLightbox';
import { PreviewButton } from './PreviewChrome';
import { MediaSidebarAction } from './MediaSidebarAction';

export type ChatVideoVariant = 'tool-output';

interface ChatVideoViewProps {
  src: string;
  filename: string;
  variant: ChatVideoVariant;
  sessionId?: string;
}

const VARIANT_STYLES: Record<
  ChatVideoVariant,
  {
    style: React.CSSProperties;
    className: string;
  }
> = {
  'tool-output': {
    style: { maxWidth: 'min(100%, 50vw, 480px)', maxHeight: 'min(40vh, 420px)', height: 'auto' },
    className: 'rounded-xl border border-[var(--msg-tool-card-border)] object-contain',
  },
};

export function ChatVideoView({ src, filename, variant, sessionId }: ChatVideoViewProps) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [previewTime, setPreviewTime] = useState<number | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const displaySrc = useRemoteMediaUrl(src, sessionId);
  const isRemote = isRemoteMediaUrl(displaySrc);
  const remoteRetry = useRemoteMediaErrorRetry(displaySrc);
  const isFailed = isRemote ? remoteRetry.errored : failedSrc === displaySrc;
  const { menuPos, setMenuPos, portalContainer, restoreVideoFocus } = useVideoContextMenu(
    videoRef,
    displaySrc,
  );
  useEffect(() => {
    setFailedSrc(null);
  }, [displaySrc]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const unregister = registerMedia(video);
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && document.fullscreenElement !== video) video.pause();
    });
    let wasFullscreen = document.fullscreenElement === video;
    const onFullscreenChange = () => {
      const isFullscreen = document.fullscreenElement === video;
      if (wasFullscreen && !isFullscreen) {
        observer.unobserve(video);
        observer.observe(video);
      }
      wasFullscreen = isFullscreen;
    };
    const onVisibility = () => {
      if (document.hidden) video.pause();
    };
    observer.observe(video);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unregister();
      observer.disconnect();
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('visibilitychange', onVisibility);
      video.pause();
    };
  }, [displaySrc, isFailed]);

  useEffect(() => {
    if (isRemote || failedSrc !== displaySrc) return;
    const retry = () => setFailedSrc(null);
    window.addEventListener('online', retry);
    window.addEventListener('focus', retry);
    return () => {
      window.removeEventListener('online', retry);
      window.removeEventListener('focus', retry);
    };
  }, [displaySrc, failedSrc, isRemote]);

  const canRevealInFolder =
    displaySrc.startsWith('xdt-video://') || displaySrc.startsWith('cindy-media://');

  async function handleRevealInFolder(): Promise<void> {
    const res = await window.electronAPI.showItemInFolder({ url: displaySrc });
    if (!res.success) {
      toast.error(res.error ?? t('chat.media.openFolderFailed'));
    }
    setMenuPos(null);
  }

  if (isFailed) {
    return (
      <VideoUnavailablePlaceholder
        filename={filename}
        onRetry={isRemote ? remoteRetry.retry : () => setFailedSrc(null)}
        onReveal={canRevealInFolder ? handleRevealInFolder : undefined}
      />
    );
  }

  const { style, className } = VARIANT_STYLES[variant];
  const videoSrc =
    isRemote && remoteRetry.manualRetryToken
      ? toRemoteMediaManualRetryUrl(displaySrc, remoteRetry.manualRetryToken)
      : displaySrc;

  async function handleCopyVideo(): Promise<void> {
    const res = await window.electronAPI.copyMediaToClipboard({ url: displaySrc });
    if (res.success) {
      toast.success(t('chat.media.videoCopied'));
    } else {
      toast.error(res.error ?? t('chat.media.copyFailed'));
    }
    setMenuPos(null);
  }

  return (
    <>
      <div
        data-chat-video-preview
        className="relative inline-block self-start min-w-0 rounded-xl"
        style={{ maxWidth: style.maxWidth, maxHeight: style.maxHeight }}
        onContextMenu={(e) => {
          if (!canRevealInFolder) return;
          e.preventDefault();
          e.stopPropagation();
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
      >
        <video
          key={displaySrc}
          ref={videoRef}
          src={videoSrc}
          aria-label={filename}
          tabIndex={0}
          preload="metadata"
          controls
          controlsList="nodownload"
          playsInline
          style={style}
          className={cn(className, 'block', CHAT_FOCUS_CLASS)}
          onError={() => {
            if (isRemote) remoteRetry.onLoadError();
            else setFailedSrc(displaySrc);
          }}
        />
        <div className="absolute right-2 top-2 flex rounded-full bg-[var(--surface-elevated)]">
          <MediaSidebarAction kind="video" src={displaySrc} filename={filename} sessionId={sessionId} mediaRef={videoRef} />
          <PreviewButton label={t('chat.media.saveAs')} onClick={() => {
            void window.electronAPI.saveMediaAs({ url: displaySrc })
              .catch(() => toast.error(t('chat.userMessage.attachmentSaveFailed')));
          }}>
            <Download className="h-4 w-4" />
          </PreviewButton>
          <PreviewButton
            label={t('attachmentPreview.open')}
            onClick={() => {
              videoRef.current?.pause();
              setPreviewTime(videoRef.current?.currentTime ?? 0);
            }}
          >
            <Maximize2 className="h-4 w-4" />
          </PreviewButton>
        </div>
      </div>
      {previewTime !== null ? (
        <VideoLightbox
          src={displaySrc}
          sessionId={sessionId}
          filename={filename}
          initialTime={previewTime}
          forceModal
          onClose={(time) => {
            setPreviewTime(null);
            if (videoRef.current) {
              if (time !== undefined) videoRef.current.currentTime = time;
              videoRef.current.focus({ preventScroll: true });
            }
          }}
        />
      ) : null}
      {canRevealInFolder ? (
        <DropdownMenu
          modal={!portalContainer}
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) setMenuPos(null);
          }}
        >
          <DropdownMenuFixedAnchor
            x={menuPos?.x ?? 0}
            y={menuPos?.y ?? 0}
            portalContainer={portalContainer}
          />
          <DropdownMenuContent
            align="start"
            sideOffset={2}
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
    </>
  );
}

interface VideoUnavailablePlaceholderProps {
  filename: string;
  onRetry: () => void;
  onReveal?: () => void;
}

function VideoUnavailablePlaceholder({
  filename,
  onRetry,
  onReveal,
}: VideoUnavailablePlaceholderProps) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-2',
        'rounded-xl border border-dashed',
        'border-border bg-muted',
        'p-4 text-muted-foreground',
      )}
      style={{ maxWidth: 280, minHeight: 140 }}
    >
      <VideoOff className="h-8 w-8 text-[var(--text-tertiary)]" aria-hidden="true" />
      <div className="text-xs font-medium">{t('chat.media.videoUnavailable')}</div>
      <Tooltip.Root>
        <Tooltip.Trigger asChild>
          <div className="max-w-full truncate text-11 text-[var(--text-tertiary)]">{filename}</div>
        </Tooltip.Trigger>
        <Tooltip.Content variant="mono">{filename}</Tooltip.Content>
      </Tooltip.Root>
      <Button variant="secondary" size="sm" compact onClick={onRetry}>
        {t('chat.errorBanner.retry')}
      </Button>
      {onReveal ? (
        <Button variant="secondary" size="sm" compact onClick={onReveal}>
          {t('chat.media.revealVideo')}
        </Button>
      ) : null}
    </div>
  );
}
