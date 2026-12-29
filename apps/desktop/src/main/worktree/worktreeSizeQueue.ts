import { WorktreeProbeCache, WorktreeProbeQueue, worktreeProbeQueue } from './worktreeProbeQueue.js';

export const WORKTREE_SIZE_TTL_MS = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;
const INTERRUPTED_MEASUREMENT_RETRY_MS = 10_000;

export type WorktreeSizeMode = 'background' | 'manual' | 'cache-only' | 'before-removal' | 'quick';
export type WorktreeListingSizeMode = WorktreeSizeMode | 'deferred';

interface Size {
  bytes: number;
  approximate: boolean;
}

export interface WorktreeSizeEstimate extends Size {
  measuredAt: number;
}

export function preferredEstimate(
  measured: WorktreeSizeEstimate | null,
  quick: WorktreeSizeEstimate | null,
): WorktreeSizeEstimate | null {
  if (!measured || !quick) return measured ?? quick;
  return !quick.approximate && quick.measuredAt > measured.measuredAt ? quick : measured;
}

export async function measureWorktreeSize(
  mode: WorktreeSizeMode,
  platform: NodeJS.Platform,
  du: () => Promise<Size | null>,
  walk: () => Promise<Size | null>,
): Promise<Size | null> {
  if (mode === 'quick' || (platform === 'win32' && mode === 'before-removal')) return walk();
  const measured = await du();
  return measured ?? (mode === 'background' ? null : walk());
}

interface Dependencies {
  identify(directory: string): Promise<string | null>;
  measure(directory: string, mode: WorktreeSizeMode, signal?: AbortSignal, onStart?: () => void): Promise<Size | null>;
  queue?: WorktreeProbeQueue;
  isBusy?(): boolean;
  now?(): number;
}

export class WorktreeSizeQueue {
  private readonly cache: WorktreeProbeCache<WorktreeSizeEstimate>;

  constructor(private readonly deps: Dependencies) {
    const queue = deps.queue ?? (deps.isBusy ? new WorktreeProbeQueue(deps.isBusy) : worktreeProbeQueue);
    this.cache = new WorktreeProbeCache(queue, WORKTREE_SIZE_TTL_MS, RETRY_AFTER_FAILURE_MS, deps.now, INTERRUPTED_MEASUREMENT_RETRY_MS);
  }

  lastEstimate(key: string): WorktreeSizeEstimate | null {
    return this.cache.lastValue(key);
  }

  needsProbe(key: string, identity: string): boolean {
    return this.cache.needsProbe(key, identity);
  }

  wouldSchedule(key: string, identity: string, refresh?: boolean): boolean {
    return this.cache.wouldSchedule(key, identity, refresh);
  }

  async read(key: string, directory: string, mode: WorktreeSizeMode, onPending?: () => void, signal?: AbortSignal, refresh = false, expectedIdentity?: string, admit?: () => Promise<boolean>, retryInterrupted = false): Promise<WorktreeSizeEstimate | null> {
    if (signal?.aborted) return null;
    if (mode === 'cache-only' && !this.cache.has(key)) return null;
    const identity = await this.deps.identify(directory);
    if (signal?.aborted) return null;
    if (!identity) {
      this.cache.invalidate(key);
      return null;
    }
    if (expectedIdentity !== undefined && expectedIdentity !== identity) return null;
    const measure = async (probeSignal?: AbortSignal, hasAdmission?: () => Promise<boolean>, onStart?: () => void) => {
      if (await this.deps.identify(directory) !== identity || probeSignal?.aborted) return;
      if (hasAdmission && (!(await hasAdmission()) || await this.deps.identify(directory) !== identity)) return;
      if (probeSignal?.aborted) return;
      const value = await this.deps.measure(directory, mode, probeSignal, onStart);
      if (!value || await this.deps.identify(directory) !== identity) return null;
      return { ...value, measuredAt: this.deps.now?.() ?? Date.now() };
    };
    if (mode === 'before-removal') {
      return this.cache.peek(key, identity) ?? (await measure().catch(() => null)) ?? null;
    }
    return this.cache.read(key, identity, measure, { refresh: refresh || mode === 'manual', cacheOnly: mode === 'cache-only', onPending, signal, wait: mode !== 'cache-only' && !!signal, admit, retryInterrupted });
  }

  invalidate(key?: string): void {
    this.cache.invalidate(key);
  }
}
