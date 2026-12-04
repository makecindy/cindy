import type { ProcessMetric, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { captureCollectionScope, collectionEnabled, metric, observeCollection, withCollectionScope } from './collection-context';

const INTERVAL_MS = 30_000;
const DEADLINE_MS = 1_000;
const HEAP_FIELDS = ['usedSize', 'totalSize', 'backingStorageSize'] as const;
type HeapUsage = Partial<Record<typeof HEAP_FIELDS[number], unknown>>;
type Status = 'collected' | 'zero-ambiguous' | 'unsupported-field' | 'invalid-value'
  | 'debugger-busy' | 'attach-failed' | 'command-failed' | 'deadline'
  | 'target-changed' | 'closed' | 'late-completion' | 'process-identity-unavailable';
export interface RendererHeapProbeReceipt {
  probeId: string; status: Status; webContentsId: number; probeWallMs: number; ownDebuggerReleased: boolean;
}

/** Explicit diagnostic only. No trace, Runtime.evaluate, heap snapshot or frame data.
 * Categories are overlapping isolate counters, never summed as process memory.
 * CppHeap is not all Blink memory; backing storage includes external strings/buffers.
 * Injected ports are the real host WebContents and app.getAppMetrics in production.
 */
export function startRendererHeapProbe(getTarget: () => WebContents | null,
  getMetrics: () => ProcessMetric[], options: { enabled?: boolean;
    manual?: boolean;
    onSample?: (receipt: RendererHeapProbeReceipt) => void;
    beforeDriver?: (receipt: RendererHeapProbeReceipt) => void } = {}) {
  const admitted = () => collectionEnabled('D01', 'desktop.renderer');
  if (options.enabled !== true || !admitted()) return { sample: async () => {}, close() {} };
  let stopped = false, generation = 0, sampledBeforeDriver = false;
  let watched: { target: WebContents; dispose(): void } | undefined;
  let pending: { receipt: Promise<void>; finish(status: Status): void } | undefined;

  const watch = (target: WebContents) => {
    if (watched?.target === target) return;
    watched?.dispose(); generation++;
    const invalidate = () => { generation++; pending?.finish('target-changed'); };
    const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
      if (mainFrame && !inPlace) invalidate();
    };
    target.on('destroyed', invalidate);
    target.on('render-process-gone', invalidate);
    target.on('did-start-navigation', navigate);
    watched = { target, dispose() {
      target.removeListener('destroyed', invalidate);
      target.removeListener('render-process-gone', invalidate);
      target.removeListener('did-start-navigation', navigate);
    } };
  };

  function sample(): Promise<void> {
    if (stopped || !admitted()) return Promise.resolve();
    // A timed-out native command may still settle. Never accumulate outstanding
    // commands by starting another request merely because its receipt timed out.
    if (pending) return pending.receipt;
    if (sampledBeforeDriver) return Promise.resolve();
    let target: WebContents | null;
    try { target = getTarget(); if (!target || target.isDestroyed()) return Promise.resolve(); }
    catch { return Promise.resolve(); }
    if (options.beforeDriver) sampledBeforeDriver = true;
    watch(target);
    const scope = captureCollectionScope(), probeId = randomUUID();
    const started = performance.now(), targetGeneration = generation;
    const webContentsId = target.id;
    let pid = 0, processCreatedAt: number | null = null;
    try {
      pid = target.getOSProcessId();
      const matches = getMetrics().filter(item => item.pid === pid);
      if (matches.length === 1 && Number.isFinite(matches[0].creationTime) && matches[0].creationTime > 0)
        processCreatedAt = matches[0].creationTime;
    } catch { /* No guessed PID generation. */ }
    let ownDebuggerReleased = true;
    const emit = (status: Status, bytes: number | null = null, usage?: HeapUsage) => {
      const ended = performance.now();
      withCollectionScope(scope, () => observeCollection('renderer.heap-probe', 'D01', [
        metric('embedderHeapUsedSize', bytes, 'bytes', status),
        ...HEAP_FIELDS.map(name => {
          const value = usage?.[name];
          const valid = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
          return metric(name, valid ? value : null, 'bytes', usage
            ? value === undefined ? 'unsupported-field' : 'invalid-value' : status);
        }),
        metric('probeWall', ended - started, 'ms'), metric('deadline', DEADLINE_MS, 'ms'),
      ], { webContentsId, pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        processCreatedAt, targetGeneration, probeId, probeStartedAt: started, probeEndedAt: ended,
        boundary: 'cdp-isolate-cppgc-brief-not-all-blink-memory', status,
        lateCompletion: status === 'late-completion' ? true : status === 'deadline' || status === 'closed' || status === 'target-changed' ? null : false,
      }));
      const result={probeId,status,webContentsId,probeWallMs:ended - started,ownDebuggerReleased};
      try { options.onSample?.(result); } catch { /* Host observation cannot change the target. */ }
      if (status !== 'late-completion') options.beforeDriver?.(result);
    };
    if (!Number.isSafeInteger(pid) || pid <= 0 || processCreatedAt === null) {
      emit('process-identity-unavailable'); return Promise.resolve();
    }
    const debug = target.debugger;
    if (debug.isAttached()) { emit('debugger-busy'); return Promise.resolve(); }
    let owned = false, finished = false, nativePending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolve!: () => void;
    const receipt = new Promise<void>(done => { resolve = done; });
    const detached = () => { owned = false; finish('command-failed'); };
    const detachOwned = () => {
      // A detach event revokes ownership, even if someone else attaches while
      // this native command is pending. Never detach that later session.
      if (owned) {
        owned = false;
        try {
          if (debug.isAttached()) debug.detach();
          if (options.beforeDriver || options.onSample) ownDebuggerReleased = !debug.isAttached();
        } catch {
          // A one-shot driver must not attach if release cannot be confirmed.
          ownDebuggerReleased = false;
        }
      }
      debug.removeListener('detach', detached);
    };
    const finish = (status: Status, bytes: number | null = null, usage?: HeapUsage) => {
      if (finished) return;
      finished = true; if (timer) clearTimeout(timer); detachOwned();
      emit(status, bytes, usage); resolve();
      if (!nativePending) pending = undefined;
    };
    const request = { receipt, finish };
    pending = request;
    debug.on('detach', detached);
    try { debug.attach('1.3'); owned = true; }
    catch { finish('attach-failed'); return receipt; }
    const remaining = DEADLINE_MS - (performance.now() - started);
    if (remaining <= 0) { finish('deadline'); return receipt; }
    timer = setTimeout(() => finish('deadline'), remaining); timer.unref?.();
    nativePending = true;
    let command: Promise<unknown>;
    try { command = debug.sendCommand('Runtime.getHeapUsage'); }
    catch { nativePending = false; finish('command-failed'); return receipt; }
    const unchanged = () => {
      try {
        return !target.isDestroyed() && generation === targetGeneration && target.getOSProcessId() === pid
          && getMetrics().some(item => item.pid === pid && item.creationTime === processCreatedAt);
      } catch { return false; }
    };
    void command.then(raw => {
      if (finished) { if (!stopped) emit('late-completion'); return; }
      if (!unchanged()) { finish('target-changed'); return; }
      const usage = raw && typeof raw === 'object' ? raw as HeapUsage & { embedderHeapUsedSize?: unknown } : {};
      const bytes = usage.embedderHeapUsedSize;
      if (bytes === undefined) finish('unsupported-field', null, usage);
      else if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0 || !Number.isSafeInteger(bytes)) finish('invalid-value', null, usage);
      // V8 also returns zero when no CppHeap is attached. No capability inference.
      else if (bytes === 0) finish('zero-ambiguous', null, usage);
      else finish('collected', bytes, usage);
    }, () => {
      if (finished) { if (!stopped) emit('late-completion'); }
      else finish('command-failed');
    }).finally(() => { if (pending === request) pending = undefined; });
    return receipt;
  }
  const timer = options.beforeDriver || options.manual ? undefined : setInterval(() => { void sample(); }, INTERVAL_MS);
  timer?.unref?.();
  return { sample, close() {
    if (stopped) return;
    // Emit cancellation against its captured scope before the host freezes sink.
    pending?.finish('closed'); stopped = true; if (timer) clearInterval(timer);
    watched?.dispose(); watched = undefined;
    // Late native completion cannot submit data after this collector closes.
  } };
}
