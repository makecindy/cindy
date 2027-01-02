import { useCallback, useEffect, useRef, useState } from 'react';
import { RemoteFileWaiting } from '@/components/chat/RemoteFileWaiting';
import { useImageThumbnail } from '@/components/chat/useImageThumbnail';
import { useModelViewer } from '@/components/chat/useModelViewer';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { withOpenedShareKey } from '@/lib/localPathResolver';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { imageThumbnailUrl, remoteVideoCoverUrl } from '@/lib/mediaThumbnail';
import { FIRST_FRAME_TIMEOUT_MS, releaseMediaElement } from '@/lib/remoteVideoPlayback';
import { freshMediaUrl } from '../../../../../shared/mediaReload';
import { isRemoteMediaUrl, toRequestedRemoteMediaUrl } from '../../../../../shared/remoteMediaUrl';
import type { SidebarMediaPreview } from '../../../../../shared/sidebarMediaPreview';
import type { TabKindBodyProps } from '../../types';
import { useRemotePlaybackCopy } from './useRemotePlaybackCopy';

const unavailable = {
  image: 'chat.media.imageMissing',
  video: 'chat.media.videoUnavailable',
  audio: 'chat.media.audioUnavailable',
  model: 'chat.media.modelLoadFailed',
} as const;

function ModelPreview({
  src,
  name,
  poster,
  setFailed,
}: {
  src: string;
  name: string;
  poster?: string;
  setFailed: (failed: boolean) => void;
}) {
  const { viewerReady, modelViewerRef } = useModelViewer(setFailed);
  return viewerReady ? (
    <model-viewer
      ref={modelViewerRef}
      src={src}
      {...(poster ? { poster } : {})}
      alt={name}
      camera-controls
      interaction-prompt="none"
      shadow-intensity={0.8}
      loading="eager"
      style={{ width: '100%', height: '100%' }}
    />
  ) : poster ? (
    <div className="relative flex h-full w-full items-center justify-center">
      <img src={poster} alt={name} className="h-full w-full object-contain" />
      <Spinner size={20} className="absolute" />
    </div>
  ) : (
    <Spinner size={20} className="m-auto" />
  );
}

export function MediaPreviewTabBody({
  state, ctx, active = true, shellVisible = true,
}: TabKindBodyProps<SidebarMediaPreview | null>) {
  const { t } = useTranslation();
  const [actualSize, setActualSize] = useState(false);
  const [failed, setFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [reloaded, setReloaded] = useState<{ src: string; url: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const visible = active && shellVisible;
  const shared = state && withOpenedShareKey(state.src);
  const copy = useRemotePlaybackCopy(state, ctx.workdir, useCallback(() => setFailed(true), []));
  const src = copy.url ?? (state && reloaded?.src === state.src ? reloaded.url : shared);
  const [readySrc, setReadySrc] = useState<string | null>(null);
  const poster = state?.kind === 'model' && !posterFailed && state.poster ? withOpenedShareKey(state.poster) : undefined;

  const thumbnail = useImageThumbnail(
    state?.src ?? '',
    state?.kind === 'image' ? imageThumbnailUrl(state.src) : undefined,
    imageRef,
  );
  const zoomed = actualSize && !thumbnail.size;

  useEffect(() => {
    setPosterFailed(false);
  }, [state?.poster]);

  useEffect(() => {
    const video = videoRef.current;
    if (video) return registerMedia(video);
  }, [src, failed]);

  useEffect(() => {
    if (!visible) videoRef.current?.pause();
  }, [visible]);

  const ready = readySrc === src;
  const downloadInstead = !ready && copy.request ? () => {
    releaseMediaElement(videoRef.current);
    copy.request?.();
  } : undefined;
  const downloadInsteadRef = useRef(downloadInstead);
  downloadInsteadRef.current = downloadInstead;
  const waiting = Boolean(downloadInstead) && visible && !failed;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => downloadInsteadRef.current?.(), FIRST_FRAME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waiting, src]);

  if (!state || !src || failed) {
    const retryControl = state && (
      <Button variant="secondary" size="sm" onClick={() => {
        if (isRemoteMediaUrl(state.src) || state.kind === 'audio' || state.kind === 'video') {
          setReloaded({ src: state.src, url: freshMediaUrl(withOpenedShareKey(state.src)) });
        }
        copy.reset();
        setReadySrc(null);
        setFailed(false);
      }}>
        {t('attachmentPreview.retry')}
      </Button>
    );
    const still = poster ?? (thumbnail.size ? thumbnail.url : undefined);
    if (state && still) {
      return (
        <div className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden p-4">
          <img
            src={still}
            alt={state.name}
            className="max-h-full max-w-full rounded-xl object-contain"
            onError={poster ? () => setPosterFailed(true) : undefined}
          />
          <div
            role="status"
            className="absolute bottom-6 flex items-center gap-3 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2 text-sm text-[var(--text-secondary)] shadow-[shadow:var(--shadow-menu)]"
          >
            <span>{t(unavailable[state.kind])}</span>
            {retryControl}
          </div>
        </div>
      );
    }
    return (
      <div role="status" className="m-auto flex flex-col items-center gap-3 text-sm text-[var(--text-secondary)]">
        {t(unavailable[state?.kind ?? 'image'])}
        {retryControl}
      </div>
    );
  }

  if (copy.progress) {
    return (
      <div className="min-h-0 min-w-0 flex-1">
        <RemoteFileWaiting name={state.name} coverUrl={remoteVideoCoverUrl(state.src)} progress={copy.progress} />
      </div>
    );
  }

  const Player = state.kind === 'audio' ? 'audio' : 'video';
  const zoomLabel = t(actualSize ? 'attachmentPreview.fit' : 'attachmentPreview.actualSize');
  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain">
      {state.kind === 'model' ? (
        visible && <ModelPreview src={src} name={state.name} poster={poster} setFailed={setFailed} />
      ) : state.kind === 'video' || state.kind === 'audio' ? (
        <Player
          ref={videoRef}
          src={src}
          {...(state.kind === 'video' ? { poster: remoteVideoCoverUrl(state.src) } : {})}
          aria-label={state.name}
          className={state.kind === 'audio' ? 'm-auto w-full max-w-lg px-4' : 'm-auto max-h-full w-full object-contain'}
          controls
          playsInline
          loop={state.kind === 'video'}
          preload="metadata"
          onLoadedMetadata={(event) => {
            if (state.time) event.currentTarget.currentTime = state.time;
            if (state.kind === 'audio') setReadySrc(src);
          }}
          onLoadedData={() => setReadySrc(src)}
          onError={() => {
            if (downloadInstead) downloadInstead();
            else setFailed(true);
          }}
        />
      ) : (
        <Tip text={zoomLabel}>
          <button
            type="button"
            aria-label={zoomLabel}
            className={zoomed ? 'm-auto shrink-0 cursor-zoom-out' : 'relative h-full w-full cursor-zoom-in'}
            onClick={() => setActualSize(!actualSize)}
          >
            <img
              ref={imageRef}
              src={toRequestedRemoteMediaUrl(src)}
              alt={state.name}
              className={zoomed ? 'max-w-none' : 'h-full w-full object-contain'}
              style={{ visibility: thumbnail.size ? 'hidden' : undefined }}
              onLoad={(event) => thumbnail.onFullImageLoad(event.currentTarget)}
              onError={() => setFailed(true)}
            />
            {thumbnail.url ? (
              <img
                key={thumbnail.url}
                data-image-thumbnail
                src={thumbnail.url}
                alt=""
                aria-hidden
                className="absolute inset-0 h-full w-full object-contain"
                style={{ visibility: thumbnail.size ? 'visible' : 'hidden' }}
                onLoad={(event) => thumbnail.onThumbnailLoad(event.currentTarget)}
              />
            ) : null}
          </button>
        </Tip>
      )}
    </div>
  );
}
