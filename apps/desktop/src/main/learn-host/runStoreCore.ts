import type { LearnRunPublic } from '../../shared/learnTypes';

const MAX_STORED_RUNS = 50;

interface RunsFileShape {
  schemaVersion: 1;
  runs: LearnRunPublic[];
}

type EmbeddedRunFile = {
  read(): Promise<string>;
  warn(...args: unknown[]): void;
  write(payload: RunsFileShape): Promise<void>;
};
type HostRunFile = {
  read(): Promise<string | null>;
  assertReadable(): void;
  update(transform: (committed: string | null) => RunsFileShape): void;
};

export class LearnRunStore {
  constructor(private readonly file: EmbeddedRunFile | HostRunFile) {}

  private runs = new Map<string, LearnRunPublic>();
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  load(): Promise<void> {
    const file = this.file;
    if ('update' in file) return this.loadCommitted(file);
    if (!this.loadPromise) this.loadPromise = this.loadEmbedded(file);
    return this.loadPromise;
  }

  private async loadCommitted(file: HostRunFile): Promise<void> {
    file.assertReadable();
    if (!this.loadPromise) {
      this.loadPromise = file.read().then(raw => {
        file.assertReadable();
        this.runs = parseCommittedRuns(raw);
      }).catch(error => {
        this.loadPromise = null;
        throw error;
      });
    }
    await this.loadPromise;
    file.assertReadable();
  }

  private async loadEmbedded(file: EmbeddedRunFile): Promise<void> {
    try {
      const raw = await file.read();
      const parsed = JSON.parse(raw) as RunsFileShape;
      if (parsed?.schemaVersion === 1 && Array.isArray(parsed.runs)) {
        for (const run of parsed.runs) {
          if (run && typeof run.runId === 'string') this.runs.set(run.runId, run);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        file.warn('load runs.json failed (starting empty):', err);
      }
    }
  }

  list(): LearnRunPublic[] {
    const file = this.file;
    if ('update' in file) file.assertReadable();
    const runs = [...this.runs.values()].sort(byNewest);
    return 'update' in file ? structuredClone(runs) : runs;
  }

  get(runId: string): LearnRunPublic | undefined {
    const file = this.file;
    if ('update' in file) file.assertReadable();
    const run = this.runs.get(runId);
    return 'update' in file && run ? structuredClone(run) : run;
  }

  async put(run: LearnRunPublic, beforeCommit?: () => void): Promise<void> {
    const file = this.file;
    if ('update' in file) {
      if (this.loadPromise) await this.loadPromise;
      let next = this.runs;
      file.update(raw => {
        beforeCommit?.();
        next = parseCommittedRuns(raw).set(run.runId, structuredClone(run));
        this.evict(next);
        return { schemaVersion: 1, runs: [...next.values()].sort(byNewest) };
      });
      this.runs = next;
      return;
    }
    this.runs.set(run.runId, run);
    this.evict(this.runs);
    const payload: RunsFileShape = { schemaVersion: 1, runs: this.list() };
    this.writeChain = this.writeChain.then(() => file.write(payload));
    await this.writeChain;
  }

  private evict(runs: Map<string, LearnRunPublic>): void {
    if (runs.size <= MAX_STORED_RUNS) return;
    const terminal = ['applied', 'discarded', 'failed', 'cancelled', 'expired'];
    const evictable = [...runs.values()]
      .filter((r) => terminal.includes(r.status))
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const r of evictable) {
      if (runs.size <= MAX_STORED_RUNS) break;
      runs.delete(r.runId);
    }
  }
}

function parseCommittedRuns(raw: string | null): Map<string, LearnRunPublic> {
  const runs = new Map<string, LearnRunPublic>();
  if (raw === null) return runs;
  const parsed = JSON.parse(raw) as RunsFileShape;
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.runs)) throw new Error('Invalid Learn history');
  for (const run of parsed.runs) {
    if (!run || typeof run.runId !== 'string' || !run.runId || runs.has(run.runId)) {
      throw new Error('Invalid Learn run record');
    }
    runs.set(run.runId, run);
  }
  return runs;
}

function byNewest(a: LearnRunPublic, b: LearnRunPublic): number {
  return b.createdAt - a.createdAt;
}
