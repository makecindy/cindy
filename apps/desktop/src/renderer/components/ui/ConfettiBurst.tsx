/**
 * Shared one-shot confetti engine for Desktop: GitHub Star burst and
 * small upward quota reveal.
 *
 * Renders on a tight bounded `<canvas>` transferred to an OffscreenCanvas Web
 * Worker so the entire flight runs off the renderer main thread at native
 * display refresh rate (60Hz / 120Hz / 144Hz) with color-batched drawing and
 * dirty-rect clearing. Automatically falls back to the same lightweight engine
 * on the main thread when Worker / OffscreenCanvas is unavailable.
 */
import { useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { parseCssColor, toHex } from '../../../shared/theme-import/color';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import {
  computeConfettiCanvasBounds,
  runConfettiAnimation,
  type ConfettiPreset,
  type ConfettiRunConfig,
} from './confettiEngine';
import type { ConfettiWorkerRequest, ConfettiWorkerResponse } from './confetti.worker';
import ConfettiWorker from './confetti.worker?worker&inline';

const QUOTA_COLOR_TOKENS = [
  '--card-status-done',
  '--card-status-awaiting',
  '--warning-accent',
  '--card-status-error',
];

function readQuotaColors(): string[] {
  const styles = getComputedStyle(document.documentElement);
  return QUOTA_COLOR_TOKENS.flatMap((token) => {
    const color = parseCssColor(styles.getPropertyValue(token).trim());
    return color ? [toHex(color)] : [];
  });
}

function isReducedMotion(): boolean {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

export interface ConfettiBurstProps {
  /** Original activation position in viewport CSS pixels, not the current cursor. */
  origin: { x: number; y: number };
  onDone: () => void;
  zIndex?: number;
  preset?: ConfettiPreset;
}

export function ConfettiBurst({
  origin,
  onDone,
  zIndex = Z_INDEX_LAYERS['toast-top'],
  preset = 'star',
}: ConfettiBurstProps) {
  const originRef = useRef(origin);
  const presetRef = useRef(preset);
  const hostRef = useRef<HTMLDivElement>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const bounds = useMemo(
    () =>
      computeConfettiCanvasBounds(
        originRef.current,
        {
          width: typeof window !== 'undefined' ? window.innerWidth : 1,
          height: typeof window !== 'undefined' ? window.innerHeight : 1,
        },
        presetRef.current,
      ),
    [],
  );

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let canvas: HTMLCanvasElement | null = null;

    const finish = () => {
      if (disposed) return;
      disposed = true;
      stop?.();
      stop = undefined;
      onDoneRef.current();
    };

    if (isReducedMotion() || document.hidden) {
      finish();
      return;
    }

    const host = hostRef.current;
    if (!host) {
      finish();
      return;
    }

    const activePreset = presetRef.current;
    const colors = activePreset === 'quota' ? readQuotaColors() : undefined;
    // Skip a malformed theme rather than introducing unrelated fallback colors.
    if (colors && colors.length !== QUOTA_COLOR_TOKENS.length) {
      finish();
      return;
    }

    // Create a fresh canvas per effect mount so transferControlToOffscreen()
    // never collides with React StrictMode's mount -> cleanup -> mount cycle.
    canvas = document.createElement('canvas');
    canvas.className = 'block h-full w-full';
    host.appendChild(canvas);

    const config: ConfettiRunConfig = {
      width: bounds.width,
      height: bounds.height,
      dpr: Math.min(2, window.devicePixelRatio || 1),
      originX: bounds.originX,
      originY: bounds.originY,
      preset: activePreset,
      ...(colors ? { colors } : {}),
    };

    const onVisibilityChange = () => {
      if (document.hidden) finish();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    // Offload to a dedicated Worker + OffscreenCanvas whenever supported.
    // Construct the Worker BEFORE transferring canvas control so a synchronous
    // Worker construction error leaves the canvas intact for main-thread fallback.
    let startedInWorker = false;
    if (
      typeof Worker === 'function' &&
      typeof canvas.transferControlToOffscreen === 'function'
    ) {
      let worker: Worker | null = null;
      let transferred = false;
      try {
        worker = new ConfettiWorker();
        const offscreen = canvas.transferControlToOffscreen();
        transferred = true;
        const activeWorker = worker;
        let terminated = false;
        let startFrameId = 0;
        const terminateWorker = () => {
          if (terminated) return;
          terminated = true;
          if (startFrameId && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(startFrameId);
            startFrameId = 0;
          }
          try {
            activeWorker.postMessage({ type: 'stop' } satisfies ConfettiWorkerRequest);
          } catch {
            // Worker may already be closing.
          }
          activeWorker.terminate();
        };
        stop = terminateWorker;
        activeWorker.onmessage = (event: MessageEvent<ConfettiWorkerResponse>) => {
          if (event.data?.type === 'done') finish();
        };
        activeWorker.onerror = () => {
          finish();
        };
        activeWorker.onmessageerror = () => {
          finish();
        };
        const launch = () => {
          startFrameId = 0;
          if (disposed || terminated) return;
          try {
            activeWorker.postMessage(
              { type: 'start', canvas: offscreen, config } satisfies ConfettiWorkerRequest,
              [offscreen],
            );
          } catch {
            finish();
          }
        };
        // Warm the worker immediately, but wait one main-thread animation frame
        // before starting its clock so the browser has committed the new
        // <canvas> layer and heavy mount commits never swallow the launch half.
        if (typeof requestAnimationFrame === 'function') {
          startFrameId = requestAnimationFrame(launch);
        } else {
          launch();
        }
        startedInWorker = true;
      } catch {
        worker?.terminate();
        if (transferred) {
          // A transferred canvas cannot obtain a 2D context; replace it before fallback.
          canvas.remove();
          canvas = document.createElement('canvas');
          canvas.className = 'block h-full w-full';
          host.appendChild(canvas);
        }
      }
    }

    if (!startedInWorker) {
      const handle = runConfettiAnimation(canvas, config, finish);
      stop = () => handle.stop();
    }

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      disposed = true;
      stop?.();
      stop = undefined;
      canvas?.remove();
      canvas = null;
    };
  }, [bounds]);

  return createPortal(
    <div
      ref={hostRef}
      data-confetti-burst
      data-confetti-preset={preset}
      aria-hidden="true"
      className="pointer-events-none fixed"
      style={{
        left: bounds.left,
        top: bounds.top,
        width: bounds.width,
        height: bounds.height,
        zIndex,
      }}
    />,
    document.body,
  );
}
