import type Database from 'better-sqlite3';

import { MemoryFts } from './fts.js';
import { MemoryStorage, sanitizeWorkdir, buildFilename, parseFilename } from './storage.js';
import {
  DEFAULT_MEMORY_CONFIG,
  MemoryError,
  type MemoryConfig,
  type MemoryRecord,
  type MemoryType,
  type SearchHit,
  type SearchOptions,
  type WriteOptions,
  type WriteResult,
} from './types.js';
import type { Logger } from '../interfaces/logger.js';

export interface MakerMemoryStoreDeps {
  storageDir: string;
  absWorkdir: string;
  db: Database.Database;
  logger: Logger;
  config?: Partial<MemoryConfig>;
  nativeFileEdits?: boolean;
  scopeCheck?: () => void;
}

export interface ConsolidateOptions {
  sources: string[];
  sourceVersions?: ReadonlyMap<string, string>;
  target: WriteOptions;
  targetMustBeNew?: boolean;
}

export interface ConsolidateResult {
  ok: true;
  filename: string;
  deletedSources: string[];
  retainedSources?: string[];
  warning?: WriteResult['warning'];
  warningDetail?: WriteResult['warningDetail'];
}

export class MakerMemoryStore {
  private readonly storage: MemoryStorage;
  private readonly fts: MemoryFts;
  private readonly logger: Logger;
  private initialized = false;
  private syncedFileStats: Map<string, { mtimeMs: number; size: number }> | null = null;
  private ftsGeneration = 0;
  private ftsStale = false;
  private ftsRepairWarned = false;
  private ftsRepair: Promise<MemoryRecord[] | undefined> | null = null;
  private activeOps = 0;
  private pendingEvictClose: (() => void) | null = null;
  readonly config: MemoryConfig;

  constructor(private readonly deps: MakerMemoryStoreDeps) {
    const config = { ...DEFAULT_MEMORY_CONFIG, ...(deps.config ?? {}) };
    this.config = config;
    this.storage = new MemoryStorage(
      deps.storageDir,
      config,
      deps.scopeCheck ? () => this.assertScopeOk() : undefined,
      deps.nativeFileEdits === true,
    );
    this.fts = new MemoryFts(deps.db);
    this.logger = deps.logger;
  }

  private assertScopeOk(): void {
    this.deps.scopeCheck?.();
  }

  isBusy(): boolean {
    return this.activeOps > 0;
  }

  closeWhenIdle(close: () => void): void {
    if (this.activeOps === 0) {
      close();
      return;
    }
    const previous = this.pendingEvictClose;
    this.pendingEvictClose = () => {
      previous?.();
      close();
    };
  }

  private async withActiveOp<T>(fn: () => Promise<T>): Promise<T> {
    this.activeOps += 1;
    try {
      return await fn();
    } finally {
      this.activeOps -= 1;
      if (this.activeOps === 0 && this.pendingEvictClose) {
        const close = this.pendingEvictClose;
        this.pendingEvictClose = null;
        close();
      }
    }
  }

  async resolveFilename(type: WriteOptions['type'], name: string): Promise<string> {
    this.assertScopeOk();
    return this.storage.resolveFilename(type, name);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.withActiveOp(() =>
      this.storage.serializeInitialization((initializeStorage) => this.initUnqueued(initializeStorage)),
    );
  }

  private async initUnqueued(initializeStorage: (absWorkdir: string) => Promise<void>): Promise<void> {
    if (this.initialized) return;
    this.assertScopeOk();
    await initializeStorage(this.deps.absWorkdir);
    this.assertScopeOk();
    this.fts.init();
    await this.sanityCheck();
    const all = await this.storage.list();
    this.assertScopeOk();
    this.ftsRebuild(all);
    if (this.deps.nativeFileEdits) {
      this.syncedFileStats = await this.storage.statEntries();
    }
    this.assertScopeOk();
    this.initialized = true;
  }

  async list(): Promise<MemoryRecord[]> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const records = await this.storage.list();
      this.assertScopeOk();
      return records;
    });
  }

  async readCoreMemory(): Promise<MemoryRecord | null> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const record = await this.storage.readCoreMemory();
      this.assertScopeOk();
      return record;
    });
  }

  async read(filename: string, opts?: { allowSeparatorFallback?: boolean }): Promise<MemoryRecord> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const rec = await this.storage.read(filename, opts);
      this.assertScopeOk();
      return rec;
    });
  }

  async getIndex(): Promise<string> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const index = await this.storage.getIndex();
      this.assertScopeOk();
      return index;
    });
  }

  async getIndexSize(): Promise<number> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const size = await this.storage.getIndexSize();
      this.assertScopeOk();
      return size;
    });
  }

  private async mutateShard<T>(mutate: () => Promise<T>): Promise<T> {
    this.syncedFileStats = null;
    try {
      return await mutate();
    } catch (error) {
      if (this.storage.isIndexDirty()) this.markFtsStale();
      throw error;
    }
  }

  async write(opts: WriteOptions): Promise<WriteResult> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      return this.syncWrite(await this.mutateShard(() => this.storage.write(opts)));
    });
  }

  async writeRaw(filename: string, raw: string): Promise<void> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      await this.mutateShard(() => this.storage.writeRaw(filename, raw));
      this.assertScopeOk();
      if (filename !== 'MEMORY.md') {
        await this.syncWrite({ ok: true, filename });
      }
    });
  }

  async update(
    filename: string,
    expectedUpdatedAt: string,
    changes: Pick<WriteOptions, 'title' | 'description' | 'body'>,
    canIndex?: () => boolean,
  ): Promise<MemoryRecord> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const saved = await this.mutateShard(() => this.storage.update(filename, expectedUpdatedAt, changes, canIndex));
      if (filename !== 'MEMORY.md') {
        await this.syncWrite({ ok: true, filename }, canIndex);
      }
      return saved;
    });
  }

  private markFtsStale(): void {
    this.ftsGeneration++;
    this.ftsStale = true;
  }

  private skipHeldIndex(canIndex?: () => boolean): boolean {
    if (!canIndex || canIndex()) return false;
    this.markFtsStale();
    return true;
  }

  private async syncWrite(result: WriteResult, canIndex?: () => boolean): Promise<WriteResult> {
    if (this.skipHeldIndex(canIndex)) return result;
    this.assertScopeOk();
    try {
      const rec = await this.storage.read(result.filename);
      if (this.skipHeldIndex(canIndex)) return result;
      this.assertScopeOk();
      this.syncedFileStats = null;
      this.ftsUpsert(rec);
    } catch (e) {
      if (e instanceof MemoryError && e.code === 'not-ready') throw e;
      this.markFtsStale();
      this.logger.warn('memory fts upsert failed (file written ok, will rebuild on next search)', {
        filename: result.filename,
        error: String(e),
      });
    }
    return result;
  }

  async delete(filename: string, expectedUpdatedAt?: string, canIndex?: () => boolean): Promise<void> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      await this.mutateShard(() => this.storage.delete(filename, expectedUpdatedAt, canIndex));
      if (this.skipHeldIndex(canIndex)) return;
      this.assertScopeOk();
      this.syncedFileStats = null;
      if (filename === 'MEMORY.md') return;
      try {
        this.ftsDelete(filename);
      } catch (e) {
        this.markFtsStale();
        this.logger.warn('memory fts delete failed (file already removed, will rebuild on next search)', {
          filename,
          error: String(e),
        });
      }
    });
  }

  async deleteConsolidationSource(filename: string, expectedUpdatedAt?: string): Promise<void> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      this.syncedFileStats = null;
      await this.storage.deleteConsolidationSource(filename, expectedUpdatedAt);
      this.assertScopeOk();
      this.syncedFileStats = null;
      if (filename === 'MEMORY.md') return;
      try {
        this.ftsDelete(filename);
      } catch (e) {
        this.ftsStale = true;
        this.logger.warn('memory fts delete failed (file already removed, will rebuild on next sanity)', {
          filename,
          error: String(e),
        });
      }
    });
  }

  async repairIndexIfDirty(): Promise<void> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.storage.repairIndexIfDirty();
      this.assertScopeOk();
    });
  }

  async resetType(type: MemoryType): Promise<{ removedCount: number }> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      const matching = (await this.storage.list()).filter((record) => record.frontmatter.type === type);
      for (const record of matching) {
        await this.delete(record.filename);
      }
      return { removedCount: matching.length };
    });
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchHit[]> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      if (this.deps.nativeFileEdits && !this.ftsStale) {
        await this.syncNativeFts();
      }
      const fallback = await this.repairStaleFts();
      this.assertScopeOk();
      const hits = this.fts.search(query, opts);
      const results = fallback ? this.fts.filterUnchanged(hits, fallback) : hits;
      this.assertScopeOk();
      return results;
    });
  }

  private async syncNativeFts(): Promise<void> {
    if (!this.syncedFileStats) return this.markFtsStale();
    const currentStats = await this.storage.statEntries();
    this.assertScopeOk();
    const previous = this.syncedFileStats;
    if (!previous) return this.markFtsStale();
    try {
      for (const filename of previous.keys()) {
        if (!currentStats.has(filename)) this.ftsDelete(filename);
      }
      for (const [filename, cur] of currentStats) {
        const prev = previous.get(filename);
        if (prev && prev.mtimeMs === cur.mtimeMs && prev.size === cur.size) continue;
        let rec: MemoryRecord | undefined;
        try {
          rec = await this.storage.read(filename);
        } catch (e) {
          if (e instanceof MemoryError && e.code === 'not-ready') throw e;
        }
        this.assertScopeOk();
        if (this.syncedFileStats !== previous) return this.markFtsStale();
        if (rec) this.ftsUpsert(rec);
        else this.ftsDelete(filename);
      }
      this.syncedFileStats = currentStats;
    } catch (e) {
      if (!(e instanceof MemoryError && e.code === 'io-error')) throw e;
      this.markFtsStale();
      this.logger.warn('memory fts file sync failed, rebuilding', { code: e.code });
    }
  }

  private async repairStaleFts(): Promise<MemoryRecord[] | undefined> {
    while (this.ftsStale) {
      this.ftsRepair ??= this.rebuildStaleFts().finally(() => { this.ftsRepair = null; });
      const fallback = await this.ftsRepair;
      if (fallback) return fallback;
    }
  }

  private async rebuildStaleFts(): Promise<MemoryRecord[] | undefined> {
    const generation = this.ftsGeneration;
    const stats = this.deps.nativeFileEdits ? await this.storage.statEntries() : null;
    this.assertScopeOk();
    const records = await this.storage.list();
    this.assertScopeOk();
    if (this.ftsGeneration !== generation) return;
    try {
      this.ftsRebuild(records);
    } catch (e) {
      if (!(e instanceof MemoryError && e.code === 'io-error')) throw e;
      if (!this.ftsRepairWarned) {
        this.ftsRepairWarned = true;
        this.logger.warn('memory fts rebuild failed, checking existing hits against shards', { code: e.code });
      }
      return records;
    }
    this.syncedFileStats = stats;
    this.ftsStale = false;
  }

  private ftsUpsert(record: MemoryRecord): void {
    this.ftsGeneration++;
    this.fts.upsert(record);
  }

  private ftsDelete(filename: string): void {
    this.ftsGeneration++;
    this.fts.delete(filename);
  }

  private ftsRebuild(records: MemoryRecord[]): void {
    this.ftsGeneration++;
    this.fts.rebuild(records);
    this.ftsRepairWarned = false;
  }

  async consolidate(opts: ConsolidateOptions): Promise<ConsolidateResult> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      this.syncedFileStats = null;
      const targetFilename = await this.storage.resolveFilename(
        opts.target.type,
        opts.target.name,
      );
      const sourcesToDelete = [...new Set(opts.sources)].filter((s) => s !== targetFilename);

      const writeOpts: WriteOptions = { ...opts.target };
      const targetExists = !opts.targetMustBeNew && await this.tryReadRaw(targetFilename);
      if (targetExists) {
        writeOpts.mode = 'update';
      } else {
        writeOpts.mode = 'create';
      }
      this.assertScopeOk();
      const writeRes = await this.mutateShard(() =>
        this.storage.write(writeOpts, sourcesToDelete, opts.sourceVersions?.get(targetFilename)));

      const deleted: string[] = [];
      const retained: string[] = [];
      for (const src of sourcesToDelete) {
        if (src === writeRes.filename) continue;
        try {
          this.assertScopeOk();
          await this.storage.deleteConsolidationSource(src, opts.sourceVersions?.get(src));
          this.assertScopeOk();
          deleted.push(src);
        } catch (e) {
          if (e instanceof MemoryError && e.code === 'not-ready') throw e;
          if (e instanceof MemoryError && e.code === 'not-found') continue;
          retained.push(src);
          this.logger.warn('consolidate: source retained', { code: e instanceof MemoryError ? e.code : 'unknown' });
        }
      }

      this.assertScopeOk();
      try {
        await this.storage.repairIndexIfDirty();
      } catch (e) {
        if (e instanceof MemoryError && e.code === 'not-ready') throw e;
        this.logger.warn('consolidate: index refresh failed', { code: e instanceof MemoryError ? e.code : 'unknown' });
      }

      this.assertScopeOk();
      try {
        const all = await this.storage.list();
        this.assertScopeOk();
        this.syncedFileStats = null;
        this.ftsRebuild(all);
      } catch (e) {
        if (e instanceof MemoryError && e.code === 'not-ready') throw e;
        this.ftsStale = true;
        this.logger.warn('consolidate fts rebuild failed', { code: e instanceof MemoryError ? e.code : 'unknown' });
      }

      let finalDetail = writeRes.warningDetail;
      try {
        finalDetail = await this.storage.assessWarning(writeRes.filename);
      } catch (e) {
        if (e instanceof MemoryError && e.code === 'not-ready') throw e;
        this.logger.warn('consolidate: reassess warning failed', { code: e instanceof MemoryError ? e.code : 'unknown' });
      }

      this.assertScopeOk();
      return {
        ok: true,
        filename: writeRes.filename,
        deletedSources: deleted,
        ...(retained.length > 0 ? { retainedSources: retained } : {}),
        ...(finalDetail ? { warning: finalDetail.kind, warningDetail: finalDetail } : {}),
      };
    });
  }

  async resetAll(): Promise<{ removedCount: number }> {
    return this.withActiveOp(async () => {
      this.assertScopeOk();
      await this.init();
      this.syncedFileStats = null;
      const all = await this.storage.list();
      for (const r of all) {
        try {
          this.assertScopeOk();
          await this.storage.delete(r.filename);
          this.assertScopeOk();
        } catch (e) {
          if (e instanceof MemoryError && e.code === 'not-ready') throw e;
        }
      }
      this.assertScopeOk();
      this.syncedFileStats = null;
      try {
        this.ftsRebuild([]);
      } catch (e) {
        this.markFtsStale();
        this.logger.warn('memory fts reset failed', { code: e instanceof MemoryError ? e.code : 'unknown' });
      }
      return { removedCount: all.length };
    });
  }

  private async sanityCheck(): Promise<void> {
    const fileCount = (await this.storage.list()).length;
    this.assertScopeOk();
    const ftsCount = this.fts.count();
    if (ftsCount === -1 || ftsCount !== fileCount) {
      this.logger.info('memory fts inconsistent, rebuilding', { fileCount, ftsCount });
      const all = await this.storage.list();
      this.assertScopeOk();
      this.ftsRebuild(all);
    }
  }

  private async tryReadRaw(filename: string): Promise<boolean> {
    if (!parseFilename(filename)) return false;
    try {
      await this.storage.read(filename);
      return true;
    } catch {
      return false;
    }
  }
}

export { sanitizeWorkdir, buildFilename, parseFilename };
export { memoryScopeDirName } from './storage.js';
