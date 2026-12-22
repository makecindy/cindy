import type {
  EmbedDocumentsResponse,
  EmbedResponse,
  EmbeddingClient,
  EmbeddingInputType,
  EmbeddingModelId,
} from '@cindy/embedding-client';

import type { createLogger } from '../logger';
import type { DbClient } from '../localDb/client/DbClient';
import {
  isProviderModelRouteDisabled,
  isProviderRouteSuspended,
} from '../maker-host/model-route-availability.js';
import { EmbeddingWorker } from './EmbeddingWorker';
import { VecTableRegistry, type VecTableSpec } from './VecTableRegistry';
import {
  listProviderSources,
  registerProvider as registerProviderImpl,
  type EmbeddingProvider,
} from './providers';

export interface EnqueueJobsArgs {
  source: string;
  items: Array<{
    sourceId: string;
    chunkIndex?: number;
    modelId: EmbeddingModelId;
    vecTable: string;
  }>;
}

export interface EnqueueJobsResult {
  inserted: number;
  skipped: number;
}

export interface SearchVectorsArgs {
  vecTable: string;
  queryEmbedding: number[];
  topK: number;
}

export interface SearchVectorsHit {
  rowid: number;
  distance: number;
}

export interface EmbeddingHostStatus {
  totalJobs: number;
  pendingCount: number;
  runningCount: number;
  doneCount: number;
  failedCount: number;
  bySource: Record<string, { pending: number; done: number; failed: number }>;
  lastTickAt: number | null;
  workerRunning: boolean;
  sqliteVecAvailable: boolean;
  registeredProviders: string[];
  registeredVecTables: string[];
}

export interface EmbeddingServiceDeps {
  getDbClient: () => DbClient;
  getClient: () => EmbeddingClient;
  isVecAvailable: () => boolean;
  log: ReturnType<typeof createLogger>;
}

function embeddingDisabledError(modelId: string): Error & { code: string } {
  return Object.assign(
    new Error(`embedding provider or model disabled in settings: ${modelId}`),
    { code: 'DISABLED' as const },
  );
}

export class EmbeddingService {
  private readonly registry: VecTableRegistry;
  private readonly worker: EmbeddingWorker;

  constructor(private readonly deps: EmbeddingServiceDeps) {
    this.registry = new VecTableRegistry(deps.getDbClient, deps.log);
    this.worker = new EmbeddingWorker({
      getDbClient: deps.getDbClient,
      getClient: deps.getClient,
      isVecAvailable: deps.isVecAvailable,
      isRouteSuspended: (modelId) =>
        modelId ? isProviderModelRouteDisabled('xd', modelId) : isProviderRouteSuspended('xd'),
      log: deps.log,
    });
  }

  start(): void {
    this.registry.preload();
    this.worker.start();
  }

  async stop(): Promise<void> {
    await this.worker.stop();
  }

  registerProvider(provider: EmbeddingProvider): void {
    registerProviderImpl(provider);
    this.deps.log.info(
      JSON.stringify({
        event: 'embeddingHost.providerRegistered',
        source: provider.source,
      }),
    );
  }

  registerVecTable(spec: VecTableSpec): void {
    this.registry.registerVecTable(spec);
  }

  async enqueueJobs(args: EnqueueJobsArgs): Promise<EnqueueJobsResult> {
    if (args.items.length === 0) return { inserted: 0, skipped: 0 };
    const now = Date.now();
    const result = await this.deps.getDbClient().tx('embedding.enqueue', {
      source: args.source,
      now,
      items: args.items,
    });
    this.deps.log.info(
      JSON.stringify({
        event: 'embeddingHost.enqueueJobs',
        source: args.source,
        total: args.items.length,
        inserted: result.inserted,
        skipped: result.skipped,
      }),
    );
    return result;
  }

  async embedSync(
    texts: string[],
    opts: {
      modelId: EmbeddingModelId;
      inputType?: EmbeddingInputType;
      dimensions?: number;
      timeoutMs?: number;
    },
  ): Promise<EmbedResponse> {
    if (isProviderModelRouteDisabled('xd', opts.modelId)) {
      throw embeddingDisabledError(opts.modelId);
    }
    return this.deps.getClient().embed({
      texts,
      model: opts.modelId,
      ...(opts.inputType !== undefined ? { inputType: opts.inputType } : {}),
      ...(opts.dimensions !== undefined ? { dimensions: opts.dimensions } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  async embedDocumentsSync(
    documents: string[][],
    opts: {
      modelId: EmbeddingModelId;
      inputType?: EmbeddingInputType;
      dimensions?: number;
      timeoutMs?: number;
    },
  ): Promise<EmbedDocumentsResponse> {
    if (isProviderModelRouteDisabled('xd', opts.modelId)) {
      throw embeddingDisabledError(opts.modelId);
    }
    return this.deps.getClient().embedDocuments({
      documents,
      model: opts.modelId,
      ...(opts.inputType !== undefined ? { inputType: opts.inputType } : {}),
      ...(opts.dimensions !== undefined ? { dimensions: opts.dimensions } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
  }

  async searchVectors(args: SearchVectorsArgs): Promise<SearchVectorsHit[]> {
    if (!this.deps.isVecAvailable()) {
      throw new Error('sqlite-vec extension not loaded; searchVectors unavailable');
    }
    const meta = this.registry.getVecTableMeta(args.vecTable);
    if (!meta) {
      throw new Error(
        `vec_table '${args.vecTable}' not registered (call registerVecTable first)`,
      );
    }
    if (args.queryEmbedding.length !== meta.dim) {
      throw new Error(
        `query embedding dim ${args.queryEmbedding.length} != registered dim ${meta.dim} for ${args.vecTable}`,
      );
    }
    if (!/^[A-Za-z0-9_]+$/.test(args.vecTable)) {
      throw new Error(`invalid vec_table identifier: ${args.vecTable}`);
    }
    if (!Number.isInteger(args.topK) || args.topK <= 0) {
      throw new Error(`topK must be a positive integer, got ${args.topK}`);
    }
    const f32 = Float32Array.from(args.queryEmbedding);
    const rows = await this.deps.getDbClient().query<{ rowid: bigint | number; distance: number }>(
        `SELECT rowid, distance
           FROM "${args.vecTable}"
          WHERE embedding MATCH ?
          ORDER BY distance
          LIMIT ?`,
      [f32, args.topK],
    );
    return rows.map((r) => ({
      rowid: typeof r.rowid === 'bigint' ? Number(r.rowid) : r.rowid,
      distance: r.distance,
    }));
  }

  async getStatus(): Promise<EmbeddingHostStatus> {
    const counts = await this.deps.getDbClient().query<{ status: string; count: number }>(
        `SELECT status, COUNT(*) as count FROM embedding_jobs GROUP BY status`,
    );
    let pending = 0,
      running = 0,
      done = 0,
      failed = 0;
    for (const c of counts) {
      if (c.status === 'pending') pending = c.count;
      else if (c.status === 'running') running = c.count;
      else if (c.status === 'done') done = c.count;
      else if (c.status === 'failed') failed = c.count;
    }
    const bySourceRows = await this.deps.getDbClient().query<{
      source: string;
      status: string;
      count: number;
    }>(
        `SELECT source, status, COUNT(*) as count FROM embedding_jobs GROUP BY source, status`,
    );
    const bySource: EmbeddingHostStatus['bySource'] = {};
    for (const r of bySourceRows) {
      if (!bySource[r.source]) bySource[r.source] = { pending: 0, done: 0, failed: 0 };
      if (r.status === 'pending') bySource[r.source].pending = r.count;
      else if (r.status === 'done') bySource[r.source].done = r.count;
      else if (r.status === 'failed') bySource[r.source].failed = r.count;
    }
    const w = this.worker.getStatus();
    return {
      totalJobs: pending + running + done + failed,
      pendingCount: pending,
      runningCount: running,
      doneCount: done,
      failedCount: failed,
      bySource,
      lastTickAt: w.lastTickAt,
      workerRunning: w.running,
      sqliteVecAvailable: this.deps.isVecAvailable(),
      registeredProviders: listProviderSources(),
      registeredVecTables: this.registry.list().map((s) => s.vecTable),
    };
  }
}
