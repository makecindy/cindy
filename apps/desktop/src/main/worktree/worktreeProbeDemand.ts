import { AsyncLocalStorage } from 'node:async_hooks';

export const STORAGE_PROBE_CANDIDATES = 6;
export const STORAGE_OVERVIEW_PROBE_CANDIDATES = 3;
export const STORAGE_CHECKOUT_SAMPLE = 24;
const VIEW_PROBE_BUDGET_MS = 15_000;
const MAX_VIEWS = 32;

const views = new Map<string, AbortController>();

export function beginWorktreeProbeDemand(owner: string, viewId: string): AbortSignal {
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
  return AbortSignal.any([controller.signal, AbortSignal.timeout(VIEW_PROBE_BUDGET_MS)]);
}

export function cancelWorktreeProbeDemand(owner: string, viewId: string): void {
  const key = JSON.stringify([owner, viewId]);
  if (!views.has(key)) beginWorktreeProbeDemand(owner, viewId);
  views.get(key)?.abort();
}

type ProbeEntry = 'candidates' | 'overview' | 'clutter' | 'auto-cleanup' | 'removal';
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
