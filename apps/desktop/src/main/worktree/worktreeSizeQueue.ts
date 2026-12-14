import { WorktreeProbeCache, WorktreeProbeQueue, worktreeProbeQueue } from './worktreeProbeQueue.js';

const CACHE_TTL_MS = 6 * 60 * 60_000;
const RETRY_AFTER_FAILURE_MS = 5 * 60_000;

export type WorktreeSizeMode = 'background' | 'manual' | 'before-removal';

interface Size {
  bytes: number;
  approximate: boolean;
}

export interface WorktreeSizeEstimate extends Size {
  measuredAt: number;
}

export async function measureWorktreeSize(
  mode: WorktreeSizeMode,
  platform: NodeJS.Platform,
  du: () => Promise<Size | null>,
  walk: () => Promise<Size>,
): Promise<Size | null> {
  if (platform === 'win32') return walk();
  const measured = await du();
  return measured ?? (mode === 'background' ? null : walk());
}

interface Dependencies {
  identify(directory: string): Promise<string | null>;
  measure(directory: string, mode: WorktreeSizeMode): Promise<Size | null>;
  queue?: WorktreeProbeQueue;
  isBusy?(): boolean;
  now?(): number;
}

export class WorktreeSizeQueue {
  private readonly cache: WorktreeProbeCache<WorktreeSizeEstimate>;

  constructor(private readonly deps: Dependencies) {
    const queue = deps.queue ?? (deps.isBusy ? new WorktreeProbeQueue(deps.isBusy) : worktreeProbeQueue);
    this.cache = new WorktreeProbeCache(queue, CACHE_TTL_MS, RETRY_AFTER_FAILURE_MS, deps.now);
  }

  async read(key: string, directory: string, mode: WorktreeSizeMode): Promise<WorktreeSizeEstimate | null> {
    const identity = await this.deps.identify(directory);
    if (!identity) {
      this.cache.invalidate(key);
      return null;
    }
    if (mode === 'before-removal') return this.cache.peek(key, identity);
    return this.cache.read(key, identity, async () => {
      if (await this.deps.identify(directory) !== identity) return null;
      const value = await this.deps.measure(directory, mode);
      if (!value || await this.deps.identify(directory) !== identity) return null;
      return { ...value, measuredAt: this.deps.now?.() ?? Date.now() };
    }, { refresh: mode === 'manual' });
  }

  invalidate(key?: string): void {
    this.cache.invalidate(key);
  }
}
