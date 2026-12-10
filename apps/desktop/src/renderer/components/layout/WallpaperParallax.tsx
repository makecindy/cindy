import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
  clampParallaxIntensity,
  computeParallaxLayerTransform,
  dampParallaxInput,
  parseParallaxWallpaperScene,
  type ParallaxInput,
  type ParallaxLayerSpec,
  type ParallaxWallpaperScene,
} from '@cindy/maker-shared/parallax-wallpaper';
import type { WallpaperMotion } from '@/../shared/appearanceSettings';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { createLogger } from '@/lib/logger';

const log = createLogger('wallpaper-parallax');
const SETTLE_EPSILON = 0.0005;

function hasContinuousMotion(scene: ParallaxWallpaperScene): boolean {
  if (scene.camera.breatheAmplitude > 0) return true;
  return scene.layers.some((layer) => Boolean(layer.motion));
}

function formatLayerTransform(
  scene: ParallaxWallpaperScene,
  layer: ParallaxLayerSpec,
  input: ParallaxInput,
  timeSec: number,
  viewportWidth: number,
  viewportHeight: number,
  intensity: number,
): { transform: string; opacity: string } {
  const result = computeParallaxLayerTransform(
    scene,
    layer,
    input,
    timeSec,
    viewportWidth,
    viewportHeight,
    intensity,
  );
  const rotate = Math.abs(result.rotateDeg) > 0.001 ? ` rotate(${result.rotateDeg.toFixed(3)}deg)` : '';
  return {
    transform: `translate3d(${result.translateX.toFixed(2)}px, ${result.translateY.toFixed(2)}px, 0) scale(${result.scale.toFixed(4)})${rotate}`,
    opacity: result.opacity.toFixed(3),
  };
}

export function WallpaperParallax({
  sceneUrl,
  inlineScene,
  motion,
  intensity = PARALLAX_WALLPAPER_DEFAULT_INTENSITY,
  onFailure,
  onReady,
}: {
  sceneUrl?: string;
  inlineScene?: ParallaxWallpaperScene | null;
  motion: WallpaperMotion;
  intensity?: number;
  onFailure?: () => void;
  onReady?: () => void;
}) {
  const reducedMotion = useReducedMotion();
  const effectiveIntensity = clampParallaxIntensity(intensity);
  const playing =
    (motion === 'dynamic' || motion === 'parallax') && !reducedMotion && effectiveIntensity > 0;
  const [loadedScene, setLoadedScene] = useState<ParallaxWallpaperScene | null>(inlineScene ?? null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const layerRefs = useRef<Array<HTMLImageElement | null>>([]);
  const intensityRef = useRef(effectiveIntensity);
  intensityRef.current = effectiveIntensity;
  const reapplyFrameRef = useRef<(() => void) | null>(null);
  const onFailureRef = useRef(onFailure);
  const onReadyRef = useRef(onReady);
  onFailureRef.current = onFailure;
  onReadyRef.current = onReady;

  const scene = inlineScene ?? loadedScene;

  useEffect(() => {
    if (inlineScene) {
      setLoadedScene(inlineScene);
      setFailed(false);
      return;
    }
    if (!sceneUrl) {
      setLoadedScene(null);
      setReady(false);
      setFailed(false);
      return;
    }
    const controller = new AbortController();
    setReady(false);
    setFailed(false);
    void (async () => {
      try {
        const response = await fetch(sceneUrl, { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const raw: unknown = await response.json();
        const parsed = parseParallaxWallpaperScene(raw, { fileMode: 'cindy-media' });
        if (!parsed) throw new Error('Invalid parallax wallpaper scene');
        if (!controller.signal.aborted) setLoadedScene(parsed);
      } catch (error) {
        if (controller.signal.aborted) return;
        log.warn('Failed to load parallax wallpaper scene', { error: String(error) });
        setFailed(true);
        onFailureRef.current?.();
      }
    })();
    return () => {
      controller.abort();
    };
  }, [inlineScene, sceneUrl]);

  useEffect(() => {
    if (!scene || failed) return;
    let active = true;
    setReady(false);
    const images = scene.layers.map((layer) => {
      const image = new Image();
      image.src = layer.file;
      return image;
    });
    void Promise.all(
      images.map((image) =>
        typeof image.decode === 'function'
          ? image.decode()
          : new Promise<void>((resolve, reject) => {
              if (image.complete) {
                resolve();
                return;
              }
              image.onload = () => resolve();
              image.onerror = () => reject(new Error('Layer load failed'));
            }),
      ),
    )
      .then(() => {
        if (!active) return;
        setReady(true);
        onReadyRef.current?.();
      })
      .catch((error) => {
        if (!active) return;
        log.warn('Failed to decode parallax wallpaper layer', { error: String(error) });
        setFailed(true);
        onFailureRef.current?.();
      });
    return () => {
      active = false;
    };
  }, [scene, failed]);

  useLayoutEffect(() => {
    if (!ready || failed) return;
    document.documentElement.dataset.wallpaperMotion = 'dynamic';
    return () => {
      delete document.documentElement.dataset.wallpaperMotion;
    };
  }, [ready, failed]);

  useEffect(() => {
    if (!scene || failed) return;
    const isHidden = () =>
      document.hidden || document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR);
    let current: ParallaxInput = { x: 0, y: 0 };
    let target: ParallaxInput = { x: 0, y: 0 };
    let elapsedSec = 0;
    let lastTimestamp: number | null = null;
    let rafId: number | undefined;

    const applyFrame = (input: ParallaxInput, timeSec: number) => {
      const vw = Math.max(window.innerWidth, 1);
      const vh = Math.max(window.innerHeight, 1);
      const activeIntensity = intensityRef.current;
      for (let i = 0; i < scene.layers.length; i++) {
        const element = layerRefs.current[i];
        if (!element) continue;
        const { transform, opacity } = formatLayerTransform(
          scene,
          scene.layers[i],
          input,
          timeSec,
          vw,
          vh,
          activeIntensity,
        );
        element.style.transform = transform;
        element.style.opacity = opacity;
      }
    };
    reapplyFrameRef.current = () => {
      applyFrame(playing ? current : { x: 0, y: 0 }, playing ? elapsedSec : 0);
    };

    const stopLoop = () => {
      if (rafId !== undefined) {
        window.cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      lastTimestamp = null;
    };

    const continuous = hasContinuousMotion(scene);

    const step = (timestamp: number) => {
      rafId = undefined;
      if (!playing || isHidden()) {
        lastTimestamp = null;
        return;
      }
      const dtSec =
        lastTimestamp === null ? 1 / 60 : Math.min(0.05, Math.max(0.001, (timestamp - lastTimestamp) / 1000));
      lastTimestamp = timestamp;
      current = dampParallaxInput(current, target, dtSec, 7);
      if (continuous) elapsedSec += dtSec;
      applyFrame(current, elapsedSec);
      const settled =
        Math.abs(target.x - current.x) < SETTLE_EPSILON &&
        Math.abs(target.y - current.y) < SETTLE_EPSILON;
      if (continuous || !settled) {
        rafId = window.requestAnimationFrame(step);
      } else {
        lastTimestamp = null;
      }
    };

    const startLoop = () => {
      if (!playing || isHidden() || rafId !== undefined) return;
      rafId = window.requestAnimationFrame(step);
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!playing || isHidden()) return;
      const vw = Math.max(window.innerWidth, 1);
      const vh = Math.max(window.innerHeight, 1);
      target = {
        x: Math.max(-1, Math.min(1, (event.clientX / vw - 0.5) * 2)),
        y: Math.max(-1, Math.min(1, (event.clientY / vh - 0.5) * 2)),
      };
      startLoop();
    };

    const resetPointer = () => {
      target = { x: 0, y: 0 };
      if (playing && !isHidden()) startLoop();
    };

    const onResize = () => {
      applyFrame(playing ? current : { x: 0, y: 0 }, playing ? elapsedSec : 0);
    };

    const syncVisibility = () => {
      if (!playing || isHidden()) {
        stopLoop();
        if (!playing) applyFrame({ x: 0, y: 0 }, 0);
      } else {
        startLoop();
      }
    };

    applyFrame({ x: 0, y: 0 }, 0);
    if (!playing) return;

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('blur', resetPointer);
    window.addEventListener('resize', onResize, { passive: true });
    document.documentElement.addEventListener('pointerleave', resetPointer);
    document.addEventListener('visibilitychange', syncVisibility);
    const observer = new MutationObserver(syncVisibility);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [HIDDEN_ANIMATION_ATTR],
    });
    if (continuous && !isHidden()) startLoop();

    return () => {
      reapplyFrameRef.current = null;
      stopLoop();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('blur', resetPointer);
      window.removeEventListener('resize', onResize);
      document.documentElement.removeEventListener('pointerleave', resetPointer);
      document.removeEventListener('visibilitychange', syncVisibility);
      observer.disconnect();
    };
  }, [scene, playing, failed]);

  useEffect(() => {
    reapplyFrameRef.current?.();
  }, [effectiveIntensity]);

  if (failed || !scene) return null;

  return createPortal(
    <div
      className="app-wallpaper-parallax"
      aria-hidden="true"
      data-parallax-playing={playing ? 'true' : 'false'}
      data-parallax-intensity={effectiveIntensity.toFixed(2)}
      style={{ opacity: ready ? 1 : 0 }}
    >
      <div className="app-wallpaper-parallax-stage">
        {scene.layers.map((layer, index) => (
          <img
            key={`${layer.file}:${index}`}
            ref={(node) => {
              layerRefs.current[index] = node;
            }}
            className="app-wallpaper-parallax-layer"
            src={layer.file}
            alt=""
            draggable={false}
            style={{
              objectPosition: `${Math.round(scene.focus * 100)}% 50%`,
              ...(layer.blur ? { filter: `blur(${layer.blur}px)` } : {}),
              ...(layer.motion?.rotPivot
                ? {
                    transformOrigin: `${Math.round(layer.motion.rotPivot[0] * 100)}% ${Math.round(layer.motion.rotPivot[1] * 100)}%`,
                  }
                : {}),
            }}
          />
        ))}
      </div>
    </div>,
    document.body,
  );
}
