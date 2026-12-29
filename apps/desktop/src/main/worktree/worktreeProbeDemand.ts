import { createLogger } from '../logger.js';
import { waitForWorktreeProbe, WorktreeProbeSubscribers } from './worktreeProbeQueue.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const STORAGE_PROBE_CANDIDATES = 6;
export const STORAGE_OVERVIEW_PROBE_CANDIDATES = 3;
export const STORAGE_CHECKOUT_SAMPLE = 24;
const VIEW_PROBE_BUDGET_MS = 15_000;
export const CURRENT_WORKTREE_SIZE_BUDGET_MS = 60_000;
export const WINDOWS_PASSIVE_SIZE_BUDGET_MS = 15_000;
export const CANDIDATE_SIZE_BUDGET_MS = 130_000;
const MAX_VIEWS = 32;
const SCAN_RESULT_GRACE_MS = 250;

export function boundedWorktreeProbeSignal(): AbortSignal {
  return AbortSignal.timeout(VIEW_PROBE_BUDGET_MS);
}

const views = new Map<string, AbortController>();
const viewPaths = new WeakMap<AbortController, ReadonlySet<string>>();

export function beginWorktreeProbeDemand(owner: string, viewId: string, budgetMs = VIEW_PROBE_BUDGET_MS): AbortSignal {
  const key = JSON.stringify([owner, viewId]);
  const existing = views.get(key);
  const controller = existing?.signal.aborted ? existing : new AbortController();
  if (!existing?.signal.aborted) existing?.abort();
  views.delete(key);
  views.set(key, controller);
  if (views.size > MAX_VIEWS) {
    const first = views.keys().next().value!;
    views.get(first)?.abort();
    views.delete(first);
  }
  return AbortSignal.any([controller.signal, AbortSignal.timeout(budgetMs)]);
}

export function cancelWorktreeProbeDemand(owner: string, viewId: string): void {
  const key = JSON.stringify([owner, viewId]);
  if (!views.has(key)) beginWorktreeProbeDemand(owner, viewId);
  views.get(key)?.abort();
}

export function admitWorktreeViewPaths(owner: string, viewId: string, paths: Iterable<string>): void {
  const controller = views.get(JSON.stringify([owner, viewId]));
  if (controller && !controller.signal.aborted) viewPaths.set(controller, new Set(paths));
}

export function worktreeViewSignal(owner: string, viewId: string, directory: string): AbortSignal | null {
  const controller = views.get(JSON.stringify([owner, viewId]));
  return controller && !controller.signal.aborted && viewPaths.get(controller)?.has(directory) ? controller.signal : null;
}

type ProbeEntry = 'candidates' | 'overview' | 'clutter' | 'current-size' | 'candidate-size' | 'unmerged-status' | 'auto-cleanup' | 'removal';
const entryScope = new AsyncLocalStorage<ProbeEntry>();
const totals = new Map<string, { count: number; elapsedMs: number }>();

export function withWorktreeProbeEntry<T>(entry: ProbeEntry, run: () => T): T {
  return entryScope.getStore() ? run() : entryScope.run(entry, run);
}

export const worktreeProbeMetrics = {
  snapshot: () => Array.from(totals, ([key, value]) => ({ key, ...value })),
  reset: () => totals.clear(),
};

const PROBE_BUDGET_WINDOW_MS = 60_000;
const PROBE_BUDGET_SLICE_MS = 5_000;
const PROBE_BUDGET_PROCESSES = 300;
const PROBE_BUDGET_BUSY_MS = 180_000;
const PROBE_BUDGET_WARN_INTERVAL_MS = 10 * 60_000;
const PROBE_BUDGET_TOP_KEYS = 5;
const budgetLog = createLogger('worktree-probe-budget');

type ProbeUsage = { count: number; elapsedMs: number };

export class WorktreeProbeBudget {
  private readonly slices = new Map<number, Map<string, ProbeUsage>>();
  private lastWarnAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly warn: (message: string, details: Record<string, unknown>) => void =
      (message, details) => budgetLog.warn(message, details),
  ) {}

  record(key: string, elapsedMs: number): void {
    const at = this.now();
    const slice = Math.floor(at / PROBE_BUDGET_SLICE_MS);
    const oldest = slice - PROBE_BUDGET_WINDOW_MS / PROBE_BUDGET_SLICE_MS + 1;
    for (const index of this.slices.keys()) {
      if (index < oldest) this.slices.delete(index);
    }
    const usage = this.slices.get(slice) ?? new Map<string, ProbeUsage>();
    this.slices.set(slice, usage);
    addUsage(usage, key, 1, elapsedMs);
    if (at - this.lastWarnAt < PROBE_BUDGET_WARN_INTERVAL_MS) return;
    const window = new Map<string, ProbeUsage>();
    let processes = 0;
    let busyMs = 0;
    for (const sliceUsage of this.slices.values()) {
      for (const [sliceKey, value] of sliceUsage) {
        addUsage(window, sliceKey, value.count, value.elapsedMs);
        processes += value.count;
        busyMs += value.elapsedMs;
      }
    }
    if (processes < PROBE_BUDGET_PROCESSES && busyMs < PROBE_BUDGET_BUSY_MS) return;
    this.lastWarnAt = at;
    this.warn('worktree probes exceeded budget', {
      windowMs: PROBE_BUDGET_WINDOW_MS,
      processes,
      busyMs: Math.round(busyMs),
      top: Array.from(window)
        .sort((a, b) => b[1].elapsedMs - a[1].elapsedMs)
        .slice(0, PROBE_BUDGET_TOP_KEYS)
        .map(([topKey, value]) => ({ key: topKey, count: value.count, busyMs: Math.round(value.elapsedMs) })),
    });
  }
}

function addUsage(usage: Map<string, ProbeUsage>, key: string, count: number, elapsedMs: number): void {
  const sample = usage.get(key) ?? { count: 0, elapsedMs: 0 };
  sample.count += count;
  sample.elapsedMs += elapsedMs;
  usage.set(key, sample);
}

const probeBudget = new WorktreeProbeBudget();

export function startWorktreeProbeMetric(command: string): () => void {
  const entry = entryScope.getStore();
  const key = `${entry ?? 'untagged'}:${command}`;
  const sample = entry ? totals.get(key) ?? { count: 0, elapsedMs: 0 } : undefined;
  if (sample) {
    sample.count += 1;
    totals.set(key, sample);
  }
  const start = performance.now();
  return () => {
    const elapsedMs = performance.now() - start;
    if (sample) sample.elapsedMs += elapsedMs;
    probeBudget.record(key, elapsedMs);
  };
}

const cursors = new Map<string, { scope: string; after: string }>();

export function readWorktreeStorageCursor(scope: string, cursor?: string): string | undefined {
  const entry = cursor ? cursors.get(cursor) : undefined;
  return entry?.scope === scope ? entry.after : undefined;
}

export function writeWorktreeStorageCursor(scope: string, after: string): string {
  const cursor = randomUUID();
  cursors.set(cursor, { scope, after });
  if (cursors.size > 128) cursors.delete(cursors.keys().next().value!);
  return cursor;
}

const sharedScans = new Map<string, { subscribers: WorktreeProbeSubscribers; promise: Promise<unknown> }>();

async function readPartialScan<T>(promise: Promise<T>, view: AbortSignal): Promise<T | null> {
  const result = await waitForWorktreeProbe(promise, view);
  if (result === null && view.reason?.name === 'TimeoutError') {
    return waitForWorktreeProbe(promise, AbortSignal.timeout(SCAN_RESULT_GRACE_MS));
  }
  return result;
}

export function shareWorktreeProbeScan<T>(
  key: string,
  view: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T | null> {
  if (view.aborted) return Promise.resolve(null);
  const existing = sharedScans.get(key);
  if (existing && !existing.subscribers.signal.aborted) {
    existing.subscribers.add(view);
    return readPartialScan(existing.promise as Promise<T>, view);
  }
  const subscribers = new WorktreeProbeSubscribers();
  subscribers.add(view);
  const promise = run(subscribers.signal).finally(() => {
    subscribers.detach();
    if (sharedScans.get(key)?.promise === promise) sharedScans.delete(key);
  });
  sharedScans.set(key, { subscribers, promise });
  return readPartialScan(promise, view);
}
