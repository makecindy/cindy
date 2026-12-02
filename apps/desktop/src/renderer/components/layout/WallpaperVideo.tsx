import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { WallpaperId, WallpaperMotion } from '@/../shared/appearanceSettings';
import {
  isCustomWallpaperVideo,
  normalizeCustomWallpaperUrl,
} from '@/../shared/appearanceSettings';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { isSceneWallpaper } from '@/lib/wallpaper';
import { createLogger } from '@/lib/logger';

const log = createLogger('wallpaper-video');

/** One decoder and one viewport canvas. Custom videos retain a paused frame in static mode. */
export function WallpaperVideo({
  wallpaperId,
  motion,
  customWallpaperUrl,
  officialVideoUrl,
  onFailure,
  onReady,
}: {
  wallpaperId: WallpaperId;
  motion: WallpaperMotion;
  customWallpaperUrl?: string;
  officialVideoUrl?: string | null;
  onFailure?: () => void;
  onReady?: () => void;
}) {
  const reducedMotion = useReducedMotion();
  if (wallpaperId === 'custom' && isCustomWallpaperVideo(customWallpaperUrl)) {
    const src = normalizeCustomWallpaperUrl(customWallpaperUrl);
    return (
      <PlayingWallpaper
        key={src}
        src={src}
        active
        playing={motion === 'dynamic' && !reducedMotion}
        onFailure={onFailure}
        onReady={onReady}
      />
    );
  }
  const src = officialVideoUrl;
  if (reducedMotion || !isSceneWallpaper(wallpaperId) || !src) return null;
  return <WallpaperPlayback key={wallpaperId} src={src} active={motion === 'dynamic'} />;
}

function WallpaperPlayback({ src, active }: { src: string; active: boolean }) {
  const [retained, setRetained] = useState(active);
  const onExited = useCallback(() => setRetained(false), []);
  useEffect(() => {
    if (active) setRetained(true);
  }, [active]);
  if (!active && !retained) return null;
  return <PlayingWallpaper key={src} src={src} active={active} onExited={onExited} />;
}

function PlayingWallpaper({
  src,
  onFailure,
  active,
  onExited,
  playing = true,
  onReady,
}: {
  src: string;
  onFailure?: () => void;
  active: boolean;
  onExited?: () => void;
  playing?: boolean;
  onReady?: () => void;
}) {
  const renderOnCanvas = window.electronAPI?.platform === 'darwin';
  const ref = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const onFailureRef = useRef(onFailure);
  onFailureRef.current = onFailure;
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const syncPlaybackRef = useRef<() => void>(() => {});
  const syncCanvasPumpRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (active) return;
    if (!ready || failed || !layerRef.current) {
      onExited?.();
      return;
    }
    // Bound decoder retention even when transitionend is suppressed (e.g. hidden
    // windows). Read the CSS token's resolved duration rather than duplicating it.
    const duration = getComputedStyle(layerRef.current).transitionDuration;
    const ms = (parseFloat(duration) || 0) * (duration.endsWith('ms') ? 1 : 1000);
    const timeout = window.setTimeout(() => onExited?.(), ms);
    return () => window.clearTimeout(timeout);
  }, [active, ready, failed, onExited]);

  useLayoutEffect(() => {
    if (!ready || failed) return;
    // A paused custom frame still lives on the video canvas; keep the composer
    // transparent instead of painting the image-only fallback over that frame.
    document.documentElement.dataset.wallpaperMotion = 'dynamic';
    return () => {
      delete document.documentElement.dataset.wallpaperMotion;
    };
  }, [ready, failed]);

  useEffect(() => {
    syncPlaybackRef.current();
    syncCanvasPumpRef.current();
    if (!playing && (ref.current?.readyState ?? 0) >= 2) setReady(true);
  }, [playing]);

  useEffect(() => {
    const video = ref.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || failed) return;
    const context = canvas.getContext('2d', { alpha: false, colorSpace: 'display-p3' });
    if (!context) {
      log.warn('Wallpaper canvas is unavailable');
      setFailed(true);
      onFailureRef.current?.();
      return;
    }

    let frameRequest: number | undefined;
    let lastPresentedFrames: number | undefined;
    const isHidden = () =>
      document.hidden || document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR);
    const shouldPump = () => playingRef.current && !isHidden();

    const paintFrame = () => {
      const { videoWidth, videoHeight } = video;
      if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !videoWidth || !videoHeight)
        return;
      if (canvas.width !== videoWidth) canvas.width = videoWidth;
      if (canvas.height !== videoHeight) canvas.height = videoHeight;
      context.drawImage(video, 0, 0);
    };
    const cancelPump = () => {
      if (frameRequest !== undefined) {
        video.cancelVideoFrameCallback(frameRequest);
        frameRequest = undefined;
      }
    };
    const onFrame: VideoFrameRequestCallback = (_now, metadata) => {
      frameRequest = undefined;
      if (!shouldPump()) return;
      const presentedFrames = metadata?.presentedFrames;
      if (typeof presentedFrames !== 'number' || presentedFrames !== lastPresentedFrames) {
        lastPresentedFrames = presentedFrames;
        paintFrame();
      }
      if (shouldPump()) {
        frameRequest = video.requestVideoFrameCallback(onFrame);
      }
    };
    const syncPump = () => {
      if (shouldPump()) {
        if (frameRequest === undefined) {
          frameRequest = video.requestVideoFrameCallback(onFrame);
        }
      } else {
        cancelPump();
      }
    };
    syncCanvasPumpRef.current = syncPump;
    // A custom video in static mode needs its first decoded frame even without playback.
    const onLoadedData = () => {
      lastPresentedFrames = undefined;
      paintFrame();
    };
    const onPlaying = () => {
      paintFrame();
      syncPump();
    };
    const onPause = () => {
      // Media pause events queue asynchronously; ignore a stale pause after a
      // rapid resume already re-armed playback and the frame pump.
      if (video.paused || !shouldPump()) cancelPump();
    };
    video.addEventListener('loadeddata', onLoadedData);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('pause', onPause);
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) paintFrame();
    syncPump();
    return () => {
      syncCanvasPumpRef.current = () => {};
      cancelPump();
      video.removeEventListener('loadeddata', onLoadedData);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('pause', onPause);
    };
  }, [failed]);

  useEffect(() => {
    const video = ref.current;
    if (!video || failed) return;
    // Effect replay (StrictMode/HMR) may follow a cleanup on the same element.
    video.src = src;
    let generation = 0;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let waitingTimer: ReturnType<typeof setTimeout> | undefined;
    let recoveryAttempts = 0;
    let interrupted = false;
    const hidden = () =>
      document.hidden || document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR);
    const cancelWaiting = () => {
      clearTimeout(waitingTimer);
      waitingTimer = undefined;
    };
    const cancelRecovery = () => {
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
    };
    const recover = () => {
      if (recoveryTimer !== undefined || hidden() || !playingRef.current || recoveryAttempts >= 2)
        return;
      // Only interrupted playback owns a timer. No polling/decoder work while
      // hidden, and a broken source cannot cause an unbounded reload loop.
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        if (hidden() || !playingRef.current) return;
        recoveryAttempts++;
        log.warn('Reloading interrupted wallpaper playback', {
          attempt: recoveryAttempts,
          readyState: video.readyState,
          networkState: video.networkState,
          mediaError: video.error?.code ?? null,
        });
        video.src = src;
        video.load();
        sync();
        recover();
      }, 5_000);
    };
    const onInterrupted = (event: Event) => {
      // A stalled download can still have a valid paused/current frame. Keep it
      // unless the decoder is actually waiting or has discarded its data.
      if (event.type === 'stalled' && video.readyState >= 2) return;
      if (!playingRef.current && video.readyState >= 2) return;
      interrupted = true;
      // Native loop seeks can wait for just one frame. Keep the last canvas and
      // its composer CSS marker until waiting persists; repeated events must not
      // extend the grace period. Discarded data still falls back immediately.
      if (event.type === 'waiting' && playingRef.current && !hidden()) {
        if (waitingTimer === undefined) {
          waitingTimer = setTimeout(() => {
            waitingTimer = undefined;
            setReady(false);
          }, 500);
        }
      } else {
        cancelWaiting();
        setReady(false);
      }
      recover();
    };
    const onPlaying = () => {
      interrupted = false;
      cancelWaiting();
      cancelRecovery();
    };
    const sync = () => {
      const current = ++generation;
      // The shared gate also covers Electron minimize/hide with throttling disabled.
      if (
        !playingRef.current ||
        document.hidden ||
        document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR)
      ) {
        cancelWaiting();
        cancelRecovery();
        // Static/reduced-motion custom video keeps its decoded frame. A prior
        // playback wait no longer applies, including on later hide/show syncs.
        if (!playingRef.current && video.readyState >= 2) interrupted = false;
        if (interrupted) setReady(false);
        video.pause();
      } else {
        if (interrupted) recover();
        void video.play().catch(() => {
          if (generation === current) {
            log.warn('Wallpaper playback rejected', { mediaError: video.error?.code ?? null });
            setFailed(true);
            onFailureRef.current?.();
          }
        });
      }
      syncCanvasPumpRef.current();
    };
    syncPlaybackRef.current = sync;
    for (const event of ['waiting', 'emptied', 'stalled'])
      video.addEventListener(event, onInterrupted);
    video.addEventListener('playing', onPlaying);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [HIDDEN_ANIMATION_ATTR],
    });
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      generation++;
      cancelWaiting();
      cancelRecovery();
      for (const event of ['waiting', 'emptied', 'stalled'])
        video.removeEventListener(event, onInterrupted);
      video.removeEventListener('playing', onPlaying);
      syncPlaybackRef.current = () => {};
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [failed, src]);

  if (failed) return null;
  return createPortal(
    <div
      ref={layerRef}
      className="app-wallpaper-video"
      aria-hidden="true"
      style={{ opacity: ready && active ? 1 : 0 }}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === 'opacity' && !active)
          onExited?.();
      }}
    >
      {/* A visible wallpaper video can keep the macOS display awake through Chromium.
          Keep the decoder out of layout and present its frames on the wallpaper layer. */}
      {renderOnCanvas && <canvas ref={canvasRef} />}
      <video
        ref={ref}
        hidden={renderOnCanvas}
        src={src}
        muted
        loop
        playsInline
        preload="auto"
        disablePictureInPicture
        onLoadedData={() => {
          if (!playingRef.current) setReady(true);
          onReady?.();
        }}
        onPlaying={() => {
          setReady(true);
          onReady?.();
        }}
        onError={() => {
          log.warn('Wallpaper media failed', { mediaError: ref.current?.error?.code ?? null });
          setFailed(true);
          onFailureRef.current?.();
        }}
      />
    </div>,
    document.body,
  );
}
