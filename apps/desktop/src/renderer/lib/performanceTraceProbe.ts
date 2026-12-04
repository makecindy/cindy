import type { PerformanceTraceEvent } from '../../shared/performanceTrace';

let operationSink: ((event: PerformanceTraceEvent) => void) | null = null;
/** A detached completion from a previous recording must not enter the next recording. */
export function beginCompanionEntryTrace(): (outcome: 'ok' | 'error' | 'cancelled') => void {
  return beginOperation('companion.entry.read');
}

function beginOperation(label: 'companion.entry.read' | 'composer.submit.prepare' | 'composer.submit.handoff'): (outcome: 'ok' | 'error' | 'cancelled') => void {
  const sink = operationSink;
  if (!sink) return () => {};
  const start = performance.now();
  let ended = false;
  return outcome => {
    if (ended) return;
    ended = true;
    if (operationSink !== sink) return;
    try {
      sink({ at: performance.timeOrigin + start, kind: 'operation', label,
        durationMs: performance.now() - start, outcome });
    } catch { /* Diagnostics cannot change the send outcome. */ }
  };
}

/** Dispatch preparation and callback settlement, NOT Main acceptance or model completion. */
export function beginComposerSubmitTrace() {
  const endPrepare = beginOperation('composer.submit.prepare');
  // Bind both stages to the recording present at dispatch, including the disabled case.
  const sink = operationSink;
  let endHandoff: ReturnType<typeof beginOperation> | undefined;
  return {
    handoff() {
      endPrepare('ok');
      if (!endHandoff && operationSink === sink) endHandoff = beginOperation('composer.submit.handoff');
    },
    settled(outcome: 'ok' | 'error') { endHandoff?.(outcome); },
    failed() { endPrepare('error'); endHandoff?.('error'); },
    close() { endPrepare('cancelled'); endHandoff?.('cancelled'); },
  };
}

/** No key values, DOM target/text, URLs or composition data are read. */
export function installPerformanceTraceProbe(
  send: (events: PerformanceTraceEvent[]) => void,
  operationsOnly = false,
): () => void {
  let pending: PerformanceTraceEvent[] = [];
  const observers: PerformanceObserver[] = [];
  const flush = () => {
    if (pending.length) {
      const batch = pending;
      pending = [];
      send(batch);
    }
  };
  const record = (event: PerformanceTraceEvent) => {
    pending.push(event);
    if (pending.length >= 100) flush();
  };
  operationSink = record;
  if (operationsOnly) {
    const timer = setInterval(flush, 1000);
    return () => {
      if (operationSink === record) operationSink = null;
      clearInterval(timer);
      flush();
    };
  }
  const observe = (type: string, callback: (entries: PerformanceEntry[]) => void) => {
    try {
      const observer = new PerformanceObserver((list) => callback(list.getEntries()));
      observer.observe({ type, buffered: false, durationThreshold: 16 } as PerformanceObserverInit);
      observers.push(observer);
    } catch {
      /* Unsupported entry types do not disable the other probes. */
    }
  };
  observe('longtask', (entries) => {
    for (const entry of entries)
      record({
        at: performance.timeOrigin + entry.startTime,
        kind: 'long-task',
        label: 'main-thread',
        durationMs: entry.duration,
      });
  });
  observe('event', (entries) => {
    for (const entry of entries)
      if (['click', 'pointerdown', 'keydown'].includes(entry.name)) {
        const timing = entry as PerformanceEventTiming;
        record({
          at: performance.timeOrigin + entry.startTime,
          kind: 'input',
          label: entry.name,
          durationMs: entry.duration,
          inputDelayMs: timing.processingStart - entry.startTime,
          processingMs: timing.processingEnd - timing.processingStart,
        });
      }
  });
  const visibility = () =>
    record({
      at: Date.now(),
      kind: 'visibility',
      label: document.visibilityState === 'hidden' ? 'hidden' : 'visible',
      durationMs: 0,
    });
  const focus = () =>
    record({ at: Date.now(), kind: 'visibility', label: 'focused', durationMs: 0 });
  const blur = () =>
    record({ at: Date.now(), kind: 'visibility', label: 'blurred', durationMs: 0 });
  const compositionStart = () =>
    record({ at: Date.now(), kind: 'composition', label: 'start', durationMs: 0 });
  const compositionEnd = () =>
    record({ at: Date.now(), kind: 'composition', label: 'end', durationMs: 0 });
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('focus', focus);
  window.addEventListener('blur', blur);
  document.addEventListener('compositionstart', compositionStart);
  document.addEventListener('compositionend', compositionEnd);
  visibility();
  const timer = setInterval(flush, 1000);
  return () => {
    if (operationSink === record) operationSink = null;
    clearInterval(timer);
    for (const observer of observers) observer.disconnect();
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('focus', focus);
    window.removeEventListener('blur', blur);
    document.removeEventListener('compositionstart', compositionStart);
    document.removeEventListener('compositionend', compositionEnd);
    flush();
  };
}
