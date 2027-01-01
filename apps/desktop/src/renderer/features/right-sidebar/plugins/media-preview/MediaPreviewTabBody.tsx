import { useEffect, useRef, useState } from 'react';
import { useModelViewer } from '@/components/chat/useModelViewer';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { withOpenedShareKey } from '@/lib/localPathResolver';
import { registerMedia } from '@/lib/mediaPlaybackBus';
import { freshMediaUrl } from '../../../../../shared/mediaReload';
import { isRemoteMediaUrl, toRequestedRemoteMediaUrl } from '../../../../../shared/remoteMediaUrl';
import type { SidebarMediaPreview } from '../../../../../shared/sidebarMediaPreview';
import type { TabKindBodyProps } from '../../types';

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
  state, active = true, shellVisible = true,
}: TabKindBodyProps<SidebarMediaPreview | null>) {
  const { t } = useTranslation();
  const [actualSize, setActualSize] = useState(false);
  const [failed, setFailed] = useState(false);
  const [posterFailed, setPosterFailed] = useState(false);
  const [reloaded, setReloaded] = useState<{ src: string; url: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const visible = active && shellVisible;
  const shared = state && withOpenedShareKey(state.src);
  const src = state && reloaded?.src === state.src ? reloaded.url : shared;
  const poster = state?.kind === 'model' && !posterFailed && state.poster ? withOpenedShareKey(state.poster) : undefined;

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

  if (!state || !src || failed) {
    const retryControl = state && (
      <Button variant="secondary" size="sm" onClick={() => {
        if (isRemoteMediaUrl(state.src) || state.kind === 'audio' || state.kind === 'video') {
          setReloaded({ src: state.src, url: freshMediaUrl(withOpenedShareKey(state.src)) });
        }
        setFailed(false);
      }}>
        {t('attachmentPreview.retry')}
      </Button>
    );
    if (state?.kind === 'model' && poster) {
      return (
        <div className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden p-4">
          <img
            src={poster}
            alt={state.name}
            className="max-h-full max-w-full rounded-xl object-contain"
            onError={() => setPosterFailed(true)}
          />
          <div
            role="status"
            className="absolute bottom-6 flex items-center gap-3 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2 text-sm text-[var(--text-secondary)] shadow-[shadow:var(--shadow-menu)]"
          >
            <span>{t(unavailable.model)}</span>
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
          aria-label={state.name}
          className={state.kind === 'audio' ? 'm-auto w-full max-w-lg px-4' : 'm-auto max-h-full w-full object-contain'}
          controls
          playsInline
          loop={state.kind === 'video'}
          preload="metadata"
          onLoadedMetadata={(event) => {
            if (state.time) event.currentTarget.currentTime = state.time;
          }}
          onError={() => setFailed(true)}
        />
      ) : (
        <Tip text={zoomLabel}>
          <button
            type="button"
            aria-label={zoomLabel}
            className={actualSize ? 'm-auto shrink-0 cursor-zoom-out' : 'h-full w-full cursor-zoom-in'}
            onClick={() => setActualSize(!actualSize)}
          >
            <img
              src={toRequestedRemoteMediaUrl(src)}
              alt={state.name}
              className={actualSize ? 'max-w-none' : 'h-full w-full object-contain'}
              onError={() => setFailed(true)}
            />
          </button>
        </Tip>
      )}
    </div>
  );
}
