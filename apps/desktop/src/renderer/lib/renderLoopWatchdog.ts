import { createLogger } from '@/lib/logger';

const log = createLogger('render-watchdog');

const CHECK_INTERVAL_MS = 5_000;
const TIMER_STALL_THRESHOLD_MS = 3_000;
const FRAME_PROBE_TIMEOUT_MS = 2_000;

const RENDER_LOOP_WATCHDOG_DISPOSER_KEY = '__xdtRenderLoopWatchdogDisposer';

export interface RenderLoopWatchdogTarget {
  document: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>;
  window: Pick<Window, 'setInterval' | 'clearInterval' | 'setTimeout' | 'clearTimeout'> & {
    requestAnimationFrame: (cb: FrameRequestCallback) => number;
    cancelAnimationFrame: (id: number) => void;
    __xdtRenderLoopWatchdogDisposer?: () => void;
    __xdtRenderLoopWatchdogNativeState?: { hidden: boolean; receivedAt: number };
    electronAPI?: {
      onWindowHiddenChange?: (callback: (hidden: boolean) => void) => () => void;
    };
  };
  now: () => number;
}

function defaultTarget(): RenderLoopWatchdogTarget {
  return { document, window, now: () => Date.now() };
}

export function installRenderLoopWatchdog(
  target: RenderLoopWatchdogTarget = defaultTarget(),
): () => void {
  target.window[RENDER_LOOP_WATCHDOG_DISPOSER_KEY]?.();

  let lastTickAt = target.now();
  const isVisible = (): boolean =>
    target.document.visibilityState === 'visible' &&
    target.window.__xdtRenderLoopWatchdogNativeState?.hidden !== true;
  const diagnosticContext = () => ({
    observedAt: target.now(),
    documentVisibility: target.document.visibilityState,
    nativeHidden: target.window.__xdtRenderLoopWatchdogNativeState?.hidden ?? null,
    nativeStateReceivedAt: target.window.__xdtRenderLoopWatchdogNativeState?.receivedAt ?? null,
  });
  let skipNextDriftCheck = false;
  let probeState: 'idle' | 'probing' | 'stalled' = 'idle';
  let stalledSinceMs: number | null = null;
  let probeRafId: number | null = null;
  let probeTimeoutId: number | null = null;

  const clearProbe = (): void => {
    if (probeRafId !== null) {
      target.window.cancelAnimationFrame(probeRafId);
      probeRafId = null;
    }
    if (probeTimeoutId !== null) {
      target.window.clearTimeout(probeTimeoutId);
      probeTimeoutId = null;
    }
  };

  const onProbeFrame = (): void => {
    probeRafId = null;
    if (probeTimeoutId !== null) {
      target.window.clearTimeout(probeTimeoutId);
      probeTimeoutId = null;
    }
    if (probeState === 'stalled' && stalledSinceMs !== null) {
      log.warn('动画帧回调恢复', {
        ...diagnosticContext(),
        probeStartedAt: stalledSinceMs,
        stalledDurationMs: Math.max(0, Math.round(target.now() - stalledSinceMs)),
      });
    }
    probeState = 'idle';
    stalledSinceMs = null;
  };

  const onProbeTimeout = (probeStartedAt: number): void => {
    probeTimeoutId = null;
    if (!isVisible()) {
      clearProbe();
      probeState = 'idle';
      stalledSinceMs = null;
      return;
    }
    if (probeState === 'probing') {
      probeState = 'stalled';
      stalledSinceMs = probeStartedAt;
      log.warn('可见状态下动画帧探针超时', {
        ...diagnosticContext(),
        probeStartedAt,
        probeTimeoutMs: FRAME_PROBE_TIMEOUT_MS,
      });
    }
  };

  const startProbe = (): void => {
    if (probeRafId !== null || !isVisible()) return;
    const startedAt = target.now();
    if (probeState === 'idle') probeState = 'probing';
    probeRafId = target.window.requestAnimationFrame(onProbeFrame);
    if (probeState === 'probing') {
      probeTimeoutId = target.window.setTimeout(
        () => onProbeTimeout(startedAt),
        FRAME_PROBE_TIMEOUT_MS,
      );
    }
  };

  const onTick = (): void => {
    const now = target.now();
    const driftMs = now - lastTickAt - CHECK_INTERVAL_MS;
    lastTickAt = now;
    const shouldCheckDrift = !skipNextDriftCheck && isVisible();
    skipNextDriftCheck = false;
    if (driftMs >= TIMER_STALL_THRESHOLD_MS && shouldCheckDrift) {
      log.warn('renderer 定时器漂移(主线程曾阻塞或系统睡眠)', {
        ...diagnosticContext(),
        driftMs: Math.round(driftMs),
      });
    }
    startProbe();
  };

  const onVisibilityChange = (): void => {
    if (isVisible()) {
      lastTickAt = target.now();
      skipNextDriftCheck = true;
      startProbe();
    } else {
      clearProbe();
      probeState = 'idle';
      stalledSinceMs = null;
    }
  };

  const intervalId = target.window.setInterval(onTick, CHECK_INTERVAL_MS);
  target.document.addEventListener('visibilitychange', onVisibilityChange);
  const unsubscribeWindowHidden = target.window.electronAPI?.onWindowHiddenChange?.((hidden) => {
    target.window.__xdtRenderLoopWatchdogNativeState = { hidden, receivedAt: target.now() };
    onVisibilityChange();
  });

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    target.window.clearInterval(intervalId);
    target.document.removeEventListener('visibilitychange', onVisibilityChange);
    unsubscribeWindowHidden?.();
    clearProbe();
    if (target.window[RENDER_LOOP_WATCHDOG_DISPOSER_KEY] === dispose) {
      delete target.window[RENDER_LOOP_WATCHDOG_DISPOSER_KEY];
    }
  };
  target.window[RENDER_LOOP_WATCHDOG_DISPOSER_KEY] = dispose;
  return dispose;
}
