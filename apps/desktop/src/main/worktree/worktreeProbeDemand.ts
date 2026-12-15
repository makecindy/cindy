import { waitForWorktreeProbe, WorktreeProbeSubscribers } from './worktreeProbeQueue.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const STORAGE_PROBE_CANDIDATES = 6;
export const STORAGE_OVERVIEW_PROBE_CANDIDATES = 3;
export const STORAGE_CHECKOUT_SAMPLE = 24;
const VIEW_PROBE_BUDGET_MS = 15_000;
export const CURRENT_WORKTREE_SIZE_BUDGET_MS = 60_000;
const MAX_VIEWS = 32;
const SCAN_RESULT_GRACE_MS = 250;

export function boundedWorktreeProbeSignal(): AbortSignal {
  return AbortSignal.timeout(VIEW_PROBE_BUDGET_MS);
}

const views = new Map<string, AbortController>();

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

type ProbeEntry = 'candidates' | 'overview' | 'clutter' | 'current-size' | 'auto-cleanup' | 'removal';
const entryScope = new AsyncLocalStorage<ProbeEntry>();
const totals = new Map<string, { count: number; elapsedMs: number }>();

export function withWorktreeProbeEntry<T>(entry: ProbeEntry, run: () => T): T {
  return entryScope.getStore() ? run() : entryScope.run(entry, run);
}

export const worktreeProbeMetrics = {
  snapshot: () => Array.from(totals, ([key, value]) => ({ key, ...value })),
  reset: () => totals.clear(),
};

export function startWorktreeProbeMetric(command: string): (() => void) | undefined {
  const entry = entryScope.getStore();
  if (!entry) return;
  const key = `${entry}:${command}`;
  const sample = totals.get(key) ?? { count: 0, elapsedMs: 0 };
  sample.count += 1;
  totals.set(key, sample);
  const start = performance.now();
  return () => { sample.elapsedMs += performance.now() - start; };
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
