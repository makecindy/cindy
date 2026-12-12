import { useEffect, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { useStartupSplash } from '@/components/StartupSplashOverlay';

const DEFAULT_FALLBACK_MS = 250;

export interface DeferredStartupMountOptions {
  waitForSplash?: boolean;
  fallbackMs?: number;
}

function isBackgroundLaunch(): boolean {
  const state = AppState?.currentState;
  return typeof state === 'string' && state !== 'active';
}

export function useDeferredStartupMount({
  waitForSplash = true,
  fallbackMs = DEFAULT_FALLBACK_MS,
}: DeferredStartupMountOptions = {}): boolean {
  const { splashActive } = useStartupSplash();
  const [ready, setReady] = useState(isBackgroundLaunch);
  const waitingOnSplash = waitForSplash && splashActive;

  useEffect(() => {
    if (ready) return undefined;
    if (isBackgroundLaunch()) {
      setReady(true);
      return undefined;
    }

    let cancelled = false;
    let firstFrameId: number | null = null;
    let secondFrameId: number | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const clearScheduled = () => {
      if (firstFrameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(firstFrameId);
      }
      firstFrameId = null;
      if (secondFrameId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(secondFrameId);
      }
      secondFrameId = null;
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      fallbackTimer = null;
    };

    const unlock = () => {
      if (cancelled) return;
      cancelled = true;
      clearScheduled();
      setReady(true);
    };

    const subscription = AppState?.addEventListener?.('change', (nextState) => {
      if (nextState !== 'active') unlock();
    });

    if (!waitingOnSplash) {
      if (typeof requestAnimationFrame === 'function') {
        firstFrameId = requestAnimationFrame(() => {
          firstFrameId = null;
          if (cancelled) return;
          secondFrameId = requestAnimationFrame(() => {
            secondFrameId = null;
            unlock();
          });
        });
      } else {
        fallbackTimer = setTimeout(unlock, 0);
      }
      if (fallbackTimer === null) {
        fallbackTimer = setTimeout(unlock, fallbackMs);
      }
    }

    return () => {
      cancelled = true;
      subscription?.remove?.();
      clearScheduled();
    };
  }, [fallbackMs, ready, waitingOnSplash]);

  return ready;
}

export function DeferredStartupMount({
  waitForSplash = true,
  fallbackMs = DEFAULT_FALLBACK_MS,
  children,
}: DeferredStartupMountOptions & { children: ReactNode }) {
  const ready = useDeferredStartupMount({ waitForSplash, fallbackMs });
  return ready ? children : null;
}
