import { mobileDebugEnabled, mobileDebugLog } from './mobileDebugLog';

let sequence = 0;
let current: ReturnType<typeof createTrace> | undefined;

function createTrace(deviceId: string, sessionId: string, start: number) {
  const openId = ++sequence;
  const now = () => Math.round(performance.now() - start);
  let visible = false;
  let receipt: object | undefined;
  const times: Partial<Record<'linkOpenAtMs' | 'linkReadyAtMs' | 'requestAtMs' | 'queuedAtMs' | 'dispatchAtMs' | 'responseAtMs' | 'snapshotAtMs' | 'cacheAtMs', number>> = {};
  function record(stage: 'tap' | 'visible' | 'latest' | 'left') {
    mobileDebugLog('debug', 'performance', 'session open', { openId, stage, elapsedMs: now(), ...times });
  }
  record('tap');
  const trace = {
    deviceId, sessionId,
    leave() {
      if (current !== trace) return;
      record('left');
      current = undefined;
    },
    linkOpened() { times.linkOpenAtMs ??= now(); },
    linkReady() { times.linkReadyAtMs ??= now(); },
    cached() {
      if (current === trace) times.cacheAtMs ??= now();
    },
    request() {
      if (current !== trace || receipt) return;
      times.requestAtMs = now();
      delete times.queuedAtMs;
      delete times.dispatchAtMs;
      delete times.responseAtMs;
      return {
        queued() { times.queuedAtMs ??= now(); },
        dispatch() { times.dispatchAtMs ??= now(); },
        response() { times.responseAtMs = now(); },
      };
    },
    published(next?: object) {
      if (current !== trace || !next || times.responseAtMs === undefined) return;
      receipt = next;
      times.snapshotAtMs ??= now();
    },
    shown(rendered?: object) {
      if (current !== trace) return;
      if (!visible) {
        visible = true;
        record('visible');
      }
      if (receipt && receipt === rendered) {
        record('latest');
        current = undefined;
      }
    },
  };
  return trace;
}

export function startSessionOpen({ deviceId, sessionId }: { deviceId: string; sessionId: string }, start = performance.now()) {
  current?.leave();
  if (mobileDebugEnabled()) current = createTrace(deviceId, sessionId, start);
}

export function sessionOpenFor(deviceId?: string | null, sessionId?: string | null) {
  return current && current.deviceId === deviceId && current.sessionId === sessionId ? current : undefined;
}

export function observeSessionTail(
  deviceId: string | undefined, sessionId: string | undefined,
  key: string | undefined, receipt: object | undefined,
  visibility: { subscribe(key: string, listener: () => void): () => void; isVisible(key: string): boolean },
) {
  const trace = sessionOpenFor(deviceId, sessionId);
  if (!trace || !key) return;
  let frame: number | undefined;
  const check = () => {
    if (current !== trace || frame !== undefined || !visibility.isVisible(key)) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (visibility.isVisible(key)) trace.shown(receipt);
    });
  };
  const unsubscribe = visibility.subscribe(key, check);
  check();
  return () => {
    unsubscribe();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
