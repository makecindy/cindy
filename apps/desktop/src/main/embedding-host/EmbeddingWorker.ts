import type { EmbeddingClient } from '@cindy/embedding-client';
import { EmbeddingError } from '@cindy/embedding-client';

import type { createLogger } from '../logger';
import type { DbClient } from '../localDb/client/DbClient';
import {
  getProvider,
  isProviderPaused,
  isProviderSuspended,
  listPausedProviderSources,
  listSuspendedProviderSources,
  setProviderSuspended,
  type EmbeddingJobForProvider,
} from './providers';

const TICK_INTERVAL_MS = 5_000;
const BATCH_SIZE = 32;

interface JobRow {
  rowid: number;
  source: string;
  source_id: string;
  chunk_index: number;
  model_id: string;
  vec_table: string;
  attempts: number;
}

export interface EmbeddingWorkerOptions {
  getDbClient: () => DbClient;
  getClient: () => EmbeddingClient;
  isVecAvailable: () => boolean;
  isRouteSuspended?: (modelId?: string) => boolean;
  log: ReturnType<typeof createLogger>;
}

export interface EmbeddingWorkerStatus {
  running: boolean;
  lastTickAt: number | null;
  lastTickProcessed: number | null;
}

export class EmbeddingWorker {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private lastTickAt: number | null = null;
  private lastTickProcessed: number | null = null;
  private vecWarned = false;
  private suspendedWarned = false;
  private aborted = false;
  private abortResolve: (() => void) | null = null;
  private readonly abortPromise: Promise<void>;

  constructor(private readonly opts: EmbeddingWorkerOptions) {
    this.abortPromise = new Promise<void>((resolve) => {
      this.abortResolve = resolve;
    });
  }

  start(): void {
    if (this.timer) return;
    this.opts.log.info(JSON.stringify({ event: 'embeddingWorker.start' }));
    void this.tickSafe();
    this.timer = setInterval(() => void this.tickSafe(), TICK_INTERVAL_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.aborted = true;
    this.abortResolve?.();
    this.abortResolve = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.opts.log.info(JSON.stringify({ event: 'embeddingWorker.stop' }));
  }

  getStatus(): EmbeddingWorkerStatus {
    return {
      running: this.timer !== null,
      lastTickAt: this.lastTickAt,
      lastTickProcessed: this.lastTickProcessed,
    };
  }

  private async tickSafe(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      await Promise.race([this.tick(), this.abortPromise]);
    } catch (err) {
      this.opts.log.error(
        JSON.stringify({
          event: 'embeddingWorker.tick.fatal',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      this.inFlight = false;
    }
  }

  private async tick(): Promise<void> {
    if (!this.opts.isVecAvailable()) {
      if (!this.vecWarned) {
        this.opts.log.warn(
          JSON.stringify({
            event: 'embeddingWorker.tick.skip.vecUnavailable',
            reason: 'sqlite-vec extension not loaded; worker will sit idle',
          }),
        );
        this.vecWarned = true;
      }
      this.lastTickAt = Date.now();
      this.lastTickProcessed = 0;
      return;
    }
    if (this.opts.isRouteSuspended?.()) {
      if (!this.suspendedWarned) {
        this.opts.log.warn(
          JSON.stringify({
            event: 'embeddingWorker.tick.skip.providerSuspended',
            reason: 'embedding provider disabled in settings; jobs stay pending',
          }),
        );
        this.suspendedWarned = true;
      }
      this.lastTickAt = Date.now();
      this.lastTickProcessed = 0;
      return;
    }
    this.suspendedWarned = false;

    const now = Date.now();
    const excludedSources = [
      ...new Set([...listSuspendedProviderSources(), ...listPausedProviderSources()]),
    ];
    const sourceFilter =
      excludedSources.length === 0
        ? ''
        : ` AND source NOT IN (${excludedSources.map(() => '?').join(',')})`;

    const jobs = await this.opts.getDbClient().query<JobRow>(
      `SELECT rowid, source, source_id, chunk_index, model_id, vec_table, attempts
           FROM embedding_jobs
          WHERE status = 'pending' AND scheduled_at <= ?${sourceFilter}
          ORDER BY scheduled_at ASC
          LIMIT ?`,
      [now, ...excludedSources, BATCH_SIZE],
    );

    this.lastTickAt = now;
    this.lastTickProcessed = jobs.length;

    if (jobs.length === 0) {
      this.opts.log.debug?.(
        JSON.stringify({ event: 'embeddingWorker.tick', processed: 0 }),
      );
      return;
    }

    this.opts.log.info(
      JSON.stringify({ event: 'embeddingWorker.tick.begin', processed: jobs.length }),
    );

    const bySource = groupBy(jobs, (j) => j.source);

    let doneCount = 0;
    let failCount = 0;

    for (const [source, sourceJobs] of bySource.entries()) {
      if (this.aborted) return;
      if (isProviderSuspended(source) || isProviderPaused(source)) continue;
      const provider = getProvider(source);
      if (!provider) {
        this.opts.log.warn(
          JSON.stringify({
            event: 'embeddingWorker.tick.skip.noProvider',
            source,
            count: sourceJobs.length,
          }),
        );
        continue;
      }

      let texts: Array<{ rowid: number; text: string | null }>;
      try {
        const arg: EmbeddingJobForProvider[] = sourceJobs.map((j) => ({
          rowid: j.rowid,
          sourceId: j.source_id,
          chunkIndex: j.chunk_index,
        }));
        texts = await provider.getTextsForJobs(arg);
      } catch (err) {
        if (isProviderSuspended(source) || isProviderPaused(source)) continue;
        this.opts.log.error(
          JSON.stringify({
            event: 'embeddingWorker.provider.failed',
            source,
            error: err instanceof Error ? err.message : String(err),
            jobCount: sourceJobs.length,
          }),
        );
        const fc = await this.recordFailureBatch(
          sourceJobs,
          err instanceof Error ? err.message : String(err),
        );
        failCount += fc;
        continue;
      }
      if (this.aborted) return;
      if (isProviderSuspended(source) || isProviderPaused(source)) continue;
      const textByRowid = new Map(texts.map((t) => [t.rowid, t.text]));

      const noTextJobs = sourceJobs.filter((j) => (textByRowid.get(j.rowid) ?? null) === null);
      if (noTextJobs.length > 0) {
        await this.markDoneNoVector(noTextJobs);
        doneCount += noTextJobs.length;
        if (this.aborted) return;
        if (isProviderSuspended(source)) continue;
      }

      const liveJobs = sourceJobs.filter((j) => (textByRowid.get(j.rowid) ?? null) !== null);
      if (liveJobs.length === 0) continue;

      let sendBlocked = false;
      const canSend = (): boolean => {
        sendBlocked ||= this.aborted || isProviderSuspended(source) || isProviderPaused(source);
        return !sendBlocked;
      };
      const byModel = groupBy(liveJobs, (j) => j.model_id);
      for (const [modelId, modelJobs] of byModel.entries()) {
        if (this.opts.isRouteSuspended?.(modelId as string)) {
          this.opts.log.warn(
            JSON.stringify({
              event: 'embeddingWorker.tick.skip.modelDisabled',
              modelId,
              count: modelJobs.length,
            }),
          );
          continue;
        }
        if (!canSend()) break;
        const inputs = modelJobs.map((j) => textByRowid.get(j.rowid) as string);
        try {
          const res = await this.opts.getClient().embed(
            { texts: inputs, model: modelId as never },
            canSend,
          );
          if (res.embeddings.length !== modelJobs.length) {
            throw new Error(
              `embedding count mismatch: got ${res.embeddings.length}, want ${modelJobs.length}`,
            );
          }
          if (this.aborted) return;
          if (isProviderSuspended(source)) break;
          await this.commitEmbeddings(modelJobs, res.embeddings);
          doneCount += modelJobs.length;
          this.opts.log.info(
            JSON.stringify({
              event: 'embeddingWorker.batch.ok',
              source,
              modelId,
              count: modelJobs.length,
              tokensUsed: res.tokensUsed,
              cacheHits: res.cacheHits,
            }),
          );
        } catch (err) {
          if (!canSend()) break;
          const code = err instanceof EmbeddingError ? err.code : 'UNKNOWN';
          const msg = err instanceof Error ? err.message : String(err);
          this.opts.log.error(
            JSON.stringify({
              event: 'embeddingWorker.batch.failed',
              source,
              modelId,
              code,
              error: msg,
              count: modelJobs.length,
            }),
          );
          const terminal =
            code === 'INVALID_MODEL'
              ? await this.probeModelLevelInvalidModel(source, modelId as string, canSend)
              : false;
          if (!canSend()) break;
          const fc = await this.recordFailureBatch(modelJobs, `[${code}] ${msg}`, terminal, code === 'NETWORK_ERROR');
          failCount += fc;
          if (terminal && !isProviderSuspended(source)) {
            setProviderSuspended(source, true);
            this.opts.log.error(
              JSON.stringify({
                event: 'embeddingWorker.source.suspendedTerminal',
                source,
                modelId,
                code,
                reason: 'deterministic embedding failure; suspending source until restart or manual resume',
              }),
            );
          }
        }
      }
      if (this.aborted) return;
    }

    this.opts.log.info(
      JSON.stringify({
        event: 'embeddingWorker.tick.end',
        processed: jobs.length,
        doneCount,
        failCount,
      }),
    );
  }

  private async probeModelLevelInvalidModel(
    source: string,
    modelId: string,
    canSend: () => boolean,
  ): Promise<boolean> {
    try {
      await this.opts.getClient().embed({
        texts: [`cindy embedding probe ${Date.now()}`],
        model: modelId as never,
      }, canSend);
      this.opts.log.warn(
        JSON.stringify({
          event: 'embeddingWorker.invalidModelProbe.requestLevel',
          source,
          modelId,
          reason: 'probe input embedded fine; batch failure is input-specific, keeping backoff semantics',
        }),
      );
      return false;
    } catch (probeErr) {
      const probeCode = probeErr instanceof EmbeddingError ? probeErr.code : 'UNKNOWN';
      if (probeCode === 'INVALID_MODEL') return true;
      this.opts.log.warn(
        JSON.stringify({
          event: 'embeddingWorker.invalidModelProbe.inconclusive',
          source,
          modelId,
          probeCode,
          reason: 'probe failed with a different code; not suspending',
        }),
      );
      return false;
    }
  }

  private async markDoneNoVector(jobs: JobRow[]): Promise<void> {
    await this.opts.getDbClient().tx('embedding.markDone', {
      rowids: jobs.map((job) => job.rowid),
    });
  }

  private async commitEmbeddings(jobs: JobRow[], embeddings: number[][]): Promise<void> {
    const items = jobs.map((job, index) => ({
      rowid: job.rowid,
      vecTable: job.vec_table,
      embedding: Float32Array.from(embeddings[index]),
    }));
    await this.opts.getDbClient().tx(
      'embedding.commit',
      { items },
      items.map((item) => item.embedding.buffer),
    );
  }

  private async recordFailureBatch(
    jobs: JobRow[],
    errMsg: string,
    terminal = false,
    offline = false,
  ): Promise<number> {
    const now = Date.now();
    const result = await this.opts.getDbClient().tx('embedding.recordFailures', {
      jobs: jobs.map((job) => ({ rowid: job.rowid, attempts: job.attempts })),
      errMsg: truncate(errMsg, 2000),
      now,
      terminal,
      ...(offline ? { offline } : {}),
    });
    return result.failCount;
  }
}

function groupBy<T, K>(items: T[], keyFn: (x: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const x of items) {
    const k = keyFn(x);
    const arr = out.get(k);
    if (arr) arr.push(x);
    else out.set(k, [x]);
  }
  return out;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}
