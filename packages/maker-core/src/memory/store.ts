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
  target: WriteOptions;
}

export interface ConsolidateResult {
  ok: true;
  filename: string;
  deletedSources: string[];
  warning?: WriteResult['warning'];
  warningDetail?: WriteResult['warningDetail'];
}

export class MakerMemoryStore {
  private readonly storage: MemoryStorage;
  private readonly fts: MemoryFts;
  private readonly logger: Logger;
  private initialized = false;
  private readonly pendingIndexUpdates = new Set<string>();
  private syncedFileStats: Map<string, { mtimeMs: number; size: number }> | null = null;

  constructor(private readonly deps: MakerMemoryStoreDeps) {
    const config = { ...DEFAULT_MEMORY_CONFIG, ...(deps.config ?? {}) };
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

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.storage.serializeInitialization((initializeStorage) => this.initUnqueued(initializeStorage));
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
    this.fts.rebuild(all);
    if (this.deps.nativeFileEdits) {
      this.syncedFileStats = await this.storage.statEntries();
    }
    this.assertScopeOk();
    this.initialized = true;
  }

  async list(): Promise<MemoryRecord[]> {
    this.assertScopeOk();
    await this.init();
    const records = await this.storage.list();
    this.assertScopeOk();
    return records;
  }

  async read(filename: string): Promise<MemoryRecord> {
    this.assertScopeOk();
    await this.init();
    const rec = await this.storage.read(filename);
    this.assertScopeOk();
    return rec;
  }

  async getIndex(): Promise<string> {
    this.assertScopeOk();
    await this.init();
    const index = await this.storage.getIndex();
    this.assertScopeOk();
    return index;
  }

  async getIndexSize(): Promise<number> {
    this.assertScopeOk();
    await this.init();
    const size = await this.storage.getIndexSize();
    this.assertScopeOk();
    return size;
  }

  async write(opts: WriteOptions): Promise<WriteResult> {
    this.assertScopeOk();
    await this.init();
    this.syncedFileStats = null;
    return this.syncWrite(await this.storage.write(opts));
  }

  async writeRaw(filename: string, raw: string): Promise<void> {
    this.assertScopeOk();
    await this.init();
    this.syncedFileStats = null;
    await this.storage.writeRaw(filename, raw);
    this.assertScopeOk();
    if (filename !== 'MEMORY.md') {
      await this.syncWrite({ ok: true, filename });
    }
  }

  async update(
    filename: string,
    expectedUpdatedAt: string,
    changes: Pick<WriteOptions, 'title' | 'description' | 'body'>,
    deferIndexWrites?: (error: unknown) => boolean,
  ): Promise<MemoryRecord> {
    this.assertScopeOk();
    await this.init();
    this.syncedFileStats = null;
    const saved = await this.storage.update(filename, expectedUpdatedAt, changes,
      deferIndexWrites ? () => { this.pendingIndexUpdates.add(filename); } : undefined);
    if (deferIndexWrites) await this.settleCommittedIndexes(deferIndexWrites);
    else if (filename !== 'MEMORY.md') {
      await this.syncWrite({ ok: true, filename });
    }
    return saved;
  }

  private async syncWrite(result: WriteResult): Promise<WriteResult> {
    this.assertScopeOk();
    const rec = await this.storage.read(result.filename).catch(e => {
      this.logger.warn('memory fts source read failed (file written ok, will rebuild on next sanity)', {
        filename: result.filename,
        error: String(e),
      });
      return null;
    });
    this.assertScopeOk();
    if (!rec) return result;
    try {
      this.syncedFileStats = null;
      this.fts.upsert(rec);
    } catch (e) {
      if (e instanceof MemoryError && e.code === 'not-ready') throw e;
      this.logger.warn('memory fts upsert failed (file written ok, will rebuild on next sanity)', {
        filename: result.filename,
        error: String(e),
      });
    }
    return result;
  }

  async delete(filename: string, expectedUpdatedAt?: string, deferIndexWrites?: (error: unknown) => boolean): Promise<void> {
    this.assertScopeOk();
    await this.init();
    this.syncedFileStats = null;
    await this.storage.delete(filename, expectedUpdatedAt,
      deferIndexWrites ? () => { this.pendingIndexUpdates.add(filename); } : undefined);
    if (deferIndexWrites) {
      await this.settleCommittedIndexes(deferIndexWrites);
      return;
    }
    this.assertScopeOk();
    this.syncedFileStats = null;
    if (filename === 'MEMORY.md') return;
    try {
      this.fts.delete(filename);
    } catch (e) {
      this.logger.warn('memory fts delete failed (file already removed, will rebuild on next sanity)', {
        filename,
        error: String(e),
      });
    }
  }

  private async settleCommittedIndexes(deferIndexWrites: (error: unknown) => boolean): Promise<void> {
    try {
      await this.repairDeferredIndexes();
    } catch (error) {
      if (!deferIndexWrites(error)) throw error;
    }
  }

  async repairDeferredIndexes(): Promise<void> {
    if (!this.pendingIndexUpdates.size) return;
    await this.storage.repairIndexIfDirty(async () => {
      for (const filename of this.pendingIndexUpdates) {
        if (filename !== 'MEMORY.md') {
          const record = await this.storage.read(filename).catch(error => {
            if (error instanceof MemoryError && error.code === 'not-found') return null;
            throw error;
          });
          this.assertScopeOk();
          if (record) this.fts.upsert(record);
          else this.fts.delete(filename);
          this.syncedFileStats = null;
        }
        this.pendingIndexUpdates.delete(filename);
      }
    });
  }

  async resetType(type: MemoryType): Promise<{ removedCount: number }> {
    this.assertScopeOk();
    await this.init();
    const matching = (await this.storage.list()).filter((record) => record.frontmatter.type === type);
    for (const record of matching) {
      await this.delete(record.filename);
    }
    return { removedCount: matching.length };
  }

  async search(query: string, opts?: SearchOptions): Promise<SearchHit[]> {
    this.assertScopeOk();
    await this.init();
    if (this.deps.nativeFileEdits) {
      const currentStats = await this.storage.statEntries();
      this.assertScopeOk();
      if (!this.syncedFileStats) {
        const records = await this.storage.list();
        this.assertScopeOk();
        this.fts.rebuild(records);
        this.syncedFileStats = currentStats;
      } else {
        for (const filename of this.syncedFileStats.keys()) {
          if (!currentStats.has(filename)) {
            this.fts.delete(filename);
          }
        }
        for (const [filename, cur] of currentStats) {
          const prev = this.syncedFileStats.get(filename);
          if (prev && prev.mtimeMs === cur.mtimeMs && prev.size === cur.size) continue;
          try {
            const rec = await this.storage.read(filename);
            this.assertScopeOk();
            this.fts.upsert(rec);
          } catch (e) {
            if (e instanceof MemoryError && e.code === 'not-ready') throw e;
            this.fts.delete(filename);
          }
        }
        this.syncedFileStats = currentStats;
      }
    }
    const hits = await this.fts.search(query, opts);
    this.assertScopeOk();
    return hits;
  }

  async consolidate(opts: ConsolidateOptions): Promise<ConsolidateResult> {
    this.assertScopeOk();
    await this.init();
    this.syncedFileStats = null;
    const targetFilename = await this.storage.resolveFilename(
      opts.target.type,
      opts.target.name,
    );
    const sourcesToDelete = opts.sources.filter((s) => s !== targetFilename);

    const writeOpts: WriteOptions = { ...opts.target };
    const targetExists = await this.tryReadRaw(targetFilename);
    if (targetExists) {
      writeOpts.mode = 'update';
    } else {
      writeOpts.mode = 'create';
    }
    this.assertScopeOk();
    const writeRes = await this.storage.write(writeOpts);

    const deleted: string[] = [];
    for (const src of sourcesToDelete) {
      if (src === writeRes.filename) continue;
      try {
        this.assertScopeOk();
        await this.storage.delete(src);
        this.assertScopeOk();
        deleted.push(src);
      } catch (e) {
        if (e instanceof MemoryError && e.code === 'not-ready') throw e;
        if (e instanceof MemoryError && e.code === 'not-found') continue;
        this.logger.warn('consolidate: failed to delete source (continuing)', {
          source: src,
          error: String(e),
        });
      }
    }

    this.assertScopeOk();
    try {
      const all = await this.storage.list();
      this.assertScopeOk();
      this.syncedFileStats = null;
      this.fts.rebuild(all);
    } catch (e) {
      if (e instanceof MemoryError && e.code === 'not-ready') throw e;
      this.logger.warn('consolidate fts rebuild failed', { error: String(e) });
    }

    let finalDetail = writeRes.warningDetail;
    try {
      finalDetail = await this.storage.assessWarning(writeRes.filename);
    } catch (e) {
      this.logger.warn('consolidate: reassess warning failed, using write-time detail', {
        error: String(e),
      });
    }

    return {
      ok: true,
      filename: writeRes.filename,
      deletedSources: deleted,
      ...(finalDetail ? { warning: finalDetail.kind, warningDetail: finalDetail } : {}),
    };
  }

  async resetAll(): Promise<{ removedCount: number }> {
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
    try { this.fts.rebuild([]); } catch { }
    return { removedCount: all.length };
  }

  private async sanityCheck(): Promise<void> {
    const fileCount = (await this.storage.list()).length;
    this.assertScopeOk();
    const ftsCount = this.fts.count();
    if (ftsCount === -1 || ftsCount !== fileCount) {
      this.logger.info('memory fts inconsistent, rebuilding', { fileCount, ftsCount });
      const all = await this.storage.list();
      this.assertScopeOk();
      this.fts.rebuild(all);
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
