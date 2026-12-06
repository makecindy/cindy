import type { LearnRunPublic } from '../../shared/learnTypes';

/** 保留的历史 run 上限 —— 超出按 createdAt 淘汰最旧的终态 run。 */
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
  /** 加载单飞:所有调用共享同一个 promise,await 返回时文件必已读完。
   *  (review 修正:此前先置 loaded 再异步读,首个 load 未完成时第二个调用
   *  立即返回空内存,随后 put() 落盘会丢掉尚未载入的历史 run。) */
  private loadPromise: Promise<void> | null = null;
  /** 写串行化:并发 put()(如多个 revision watcher)排队落盘,避免共用
   *  tmp 文件互相 rename 覆盖(review 修正)。 */
  private writeChain: Promise<void> = Promise.resolve();
  private commitRevision = 0;

  load(): Promise<void> {
    const file = this.file;
    if ('update' in file) return this.loadCommitted(file);
    if (!this.loadPromise) this.loadPromise = this.loadEmbedded(file);
    return this.loadPromise;
  }

  private async loadCommitted(file: HostRunFile): Promise<void> {
    file.assertReadable();
    if (!this.loadPromise) {
      const revision = this.commitRevision;
      this.loadPromise = file.read().then(raw => {
        file.assertReadable();
        const committed = parseCommittedRuns(raw);
        if (revision === this.commitRevision) this.runs = committed;
      }).catch(error => {
        this.loadPromise = null;
        throw error;
      });
    }
    await this.loadPromise;
    file.assertReadable();
  }

  /** Embedded startup keeps its historical treatment of absent and unreadable files. */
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

  /** upsert + 落盘(原子写)。淘汰超量的最旧终态 run。 */
  async put(run: LearnRunPublic): Promise<void> {
    const file = this.file;
    if ('update' in file) {
      let next = this.runs;
      file.update(raw => {
        next = parseCommittedRuns(raw).set(run.runId, structuredClone(run));
        this.evict(next);
        return { schemaVersion: 1, runs: [...next.values()].sort(byNewest) };
      });
      this.runs = next;
      this.commitRevision++;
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
