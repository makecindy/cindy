import type { LearnRunPublic } from '../../shared/learnTypes';

/** 保留的历史 run 上限 —— 超出按 createdAt 淘汰最旧的终态 run。 */
const MAX_STORED_RUNS = 50;

interface RunsFileShape {
  schemaVersion: 1;
  runs: LearnRunPublic[];
}

type RunFile = {
  read(): Promise<string>;
  warn(...args: unknown[]): void;
} & ({ write(payload: RunsFileShape): Promise<void> } | { commit(payload: RunsFileShape): void });

export class LearnRunStore {
  constructor(private readonly file: RunFile) {}

  private runs = new Map<string, LearnRunPublic>();
  /** 加载单飞:所有调用共享同一个 promise,await 返回时文件必已读完。
   *  (review 修正:此前先置 loaded 再异步读,首个 load 未完成时第二个调用
   *  立即返回空内存,随后 put() 落盘会丢掉尚未载入的历史 run。) */
  private loadPromise: Promise<void> | null = null;
  /** 写串行化:并发 put()(如多个 revision watcher)排队落盘,避免共用
   *  tmp 文件互相 rename 覆盖(review 修正)。 */
  private writeChain: Promise<void> = Promise.resolve();

  /** 启动时载入;文件缺失/损坏按空处理(run 不是关键数据,损坏不阻断)。幂等。 */
  load(): Promise<void> {
    if (!this.loadPromise) this.loadPromise = this.doLoad();
    return this.loadPromise;
  }

  private async doLoad(): Promise<void> {
    try {
      const raw = await this.file.read();
      const parsed = JSON.parse(raw) as RunsFileShape;
      if (parsed?.schemaVersion === 1 && Array.isArray(parsed.runs)) {
        for (const run of parsed.runs) {
          if (run && typeof run.runId === 'string') this.runs.set(run.runId, run);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.file.warn('load runs.json failed (starting empty):', err);
      }
    }
  }

  list(): LearnRunPublic[] {
    return [...this.runs.values()].sort(byNewest);
  }

  get(runId: string): LearnRunPublic | undefined {
    return this.runs.get(runId);
  }

  /** upsert + 落盘(原子写)。淘汰超量的最旧终态 run。 */
  async put(run: LearnRunPublic): Promise<void> {
    if ('commit' in this.file) {
      const next = new Map(this.runs).set(run.runId, run);
      this.evict(next);
      this.file.commit({ schemaVersion: 1, runs: [...next.values()].sort(byNewest) });
      this.runs = next;
      return;
    }
    this.runs.set(run.runId, run);
    this.evict(this.runs);
    const payload: RunsFileShape = { schemaVersion: 1, runs: this.list() };
    const file = this.file;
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

function byNewest(a: LearnRunPublic, b: LearnRunPublic): number {
  return b.createdAt - a.createdAt;
}
