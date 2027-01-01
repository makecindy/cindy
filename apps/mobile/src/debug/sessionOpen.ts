import { mobileDebugEnabled, mobileDebugLog } from './mobileDebugLog';

let sequence = 0;
let current: ReturnType<typeof createTrace> | undefined;

function createTrace(deviceId: string, sessionId: string, start: number) {
  const openId = ++sequence;
  const now = () => Math.round(performance.now() - start);
  let visible = false;
  let receipt: object | undefined;
  const times: Partial<Record<'linkOpenAtMs' | 'linkReadyAtMs' | 'cacheAtMs', number>> = {};
  type ReadTimes = Partial<Record<'requestAtMs' | 'queuedAtMs' | 'dispatchAtMs' | 'responseAtMs' | 'snapshotAtMs' | 'replyOpeningAtMs', number>> & { measuredWithoutToken?: true };
  let pending: ReadTimes | undefined;
  let published: ReadTimes | undefined;
  function record(stage: 'tap' | 'visible' | 'latest' | 'left') {
    const pendingLink = times.linkOpenAtMs === undefined && times.linkReadyAtMs === undefined;
    mobileDebugLog('debug', 'performance', 'session open', {
      openId, stage, elapsedMs: now(), ...times, ...(published ?? pending),
      ...(stage === 'latest' && pendingLink ? { linkPendingAtLatest: true } : {}),
      ...(stage === 'left' && pendingLink ? { linkPendingAtLeft: true } : {}),
    });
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
      if (current !== trace) return;
      const read: ReadTimes = { requestAtMs: now() };
      pending = read;
      return {
        queued() { read.queuedAtMs ??= now(); },
        dispatch() { read.dispatchAtMs ??= now(); },
        response() { read.responseAtMs = now(); },
      };
    },
    published(next?: object) {
      if (current !== trace || !next || pending?.responseAtMs === undefined) return;
      receipt = next;
      published = { ...pending, snapshotAtMs: now() };
      pending = undefined;
    },
    replyOpeningShown(rendered?: object) {
      if (current === trace && published && receipt === rendered) published.replyOpeningAtMs ??= now();
    },
    shown(rendered?: object, measuredWithoutToken = false) {
      if (current !== trace) return;
      if (!visible) {
        visible = true;
        record('visible');
      }
      if (receipt && receipt === rendered) {
        if (published && measuredWithoutToken) published.measuredWithoutToken = true;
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
  visibility: {
    subscribe(key: string, listener: () => void): () => void;
    isOnScreen(key: string): boolean;
    onViewportChange?(listener: () => void): () => void;
  },
  rows?: { openingKey?: string; measure(key: string): boolean | undefined },
) {
  const trace = sessionOpenFor(deviceId, sessionId);
  if (!trace || !key) return;
  let frame: number | undefined;
  let opening = rows?.openingKey;
  let layoutRechecks = rows && receipt ? 2 : 0;
  const check = () => {
    if (current !== trace || frame !== undefined || (!rows && !visibility.isOnScreen(key))) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (current !== trace) return;
      if (opening && (rows?.measure(opening) ?? visibility.isOnScreen(opening))) {
        trace.replyOpeningShown(receipt);
        opening = undefined;
      }
      const listed = visibility.isOnScreen(key);
      const measured = rows?.measure(key);
      if (measured ?? listed) trace.shown(receipt, measured === true && !listed);
      else if (layoutRechecks > 0) {
        layoutRechecks--;
        check();
      }
    });
  };
  const unsubscribe = visibility.subscribe(key, check);
  const stopOpening = opening ? visibility.subscribe(opening, check) : undefined;
  const stopViewport = rows && visibility.onViewportChange?.(check);
  check();
  return () => {
    unsubscribe();
    stopOpening?.();
    stopViewport?.();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}
