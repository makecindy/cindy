import * as path from 'node:path';
import * as fsSync from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import type Database from 'better-sqlite3';

import { MemoryFts } from './fts.js';
import { resolveExistingMemoryFilename } from './existing-filename.js';
import { MakerMemoryStore, memoryScopeDirName, parseFilename } from './store.js';
import { MemoryStorage, parseBotMemoryScopeKey } from './storage.js';
import {
  MemoryError,
  type MemoryConfig,
  type WriteOptions,
} from './types.js';
import type { BaseAgent, OneShotOptions } from '../agents/base-agent.js';
import { NotSupportedError } from '../types/capabilities.js';
import type { AgentKind } from '../types/common.js';
import type { Logger } from '../interfaces/logger.js';

export type SqliteFactory = (filePath: string) => Database.Database;

const REVIEW_ONE_SHOT_OPTS = { maxTokens: 800, timeoutMs: 60_000 } as const;

export interface MakerMemoryManagerDeps {
  basePath: string;
  resolveBasePath?: () => string | null;
  ownerScopeKey?: () => string;
  reloadEnabled?: () => boolean;
  resolveStorageDir?: (scopeKey: string, ownerRoot: string) => string | null;
  isIndependentScope?: (scopeKey: string) => boolean;
  sqliteFactory: SqliteFactory;
  agents: Partial<Record<AgentKind, BaseAgent>>;
  reviewAgent?: AgentKind;
  isOneShotRouteDisabled?: (agent: AgentKind) => Promise<boolean>;
  reviewOneShot?: (
    prompt: string,
    opts: { maxTokens: number; timeoutMs: number },
  ) => Promise<string | null>;
  reviewAgentOneShot?: (agent: AgentKind, prompt: string, opts: OneShotOptions) => Promise<string>;
  logger: Logger;
  config?: Partial<MemoryConfig>;
  initialEnabled?: boolean;
}

export interface MakerMemoryState {
  enabled: boolean;
  activeWorkdirs: string[];
}

export interface SetEnabledResult {
  effective: 'next-session';
  affectedAgents?: Array<{ kind: AgentKind; effective: 'immediate' | 'next-session' | 'unsupported' }>;
}

interface PooledEntry {
  store: MakerMemoryStore;
  db: Database.Database;
  independent: boolean;
  storageDir: string;
  generation: number;
}

const MEMORY_SUBDIR = 'maker-memory';
const FTS_DB_FILENAME = 'fts.db';
export const MEMORY_STORAGE_MIGRATION_RECEIPT = '.cindy-memory-migration-v1.json';
const STORAGE_MIGRATION_RECEIPT = MEMORY_STORAGE_MIGRATION_RECEIPT;
const LEGACY_BOT_MEMORY_DIR = /^bot-.{0,24}-[a-f0-9]{16}$/;

async function isLegacyBotMemoryDir(dir: string): Promise<boolean> {
  const name = path.basename(dir);
  if (!LEGACY_BOT_MEMORY_DIR.test(name)) return false;
  try {
    const meta: unknown = JSON.parse(await fsSync.promises.readFile(path.join(dir, 'meta.json'), 'utf8'));
    const scope = meta && typeof meta === 'object' && 'absPath' in meta ? meta.absPath : undefined;
    if (typeof scope === 'string' && scope && memoryScopeDirName(scope) === name) {
      return parseBotMemoryScopeKey(scope) !== null;
    }
  } catch {
  }
  throw new MemoryError('not-ready', `cannot determine memory scope for ${name}; reset incomplete, data preserved`);
}

function copyLegacyMemoryShardsSync(sourceDir: string, targetDir: string): void {
  fsSync.mkdirSync(targetDir, { recursive: true });
  for (const entry of fsSync.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || !parseFilename(entry.name)) continue;
    const source = path.join(sourceDir, entry.name);
    if (fsSync.lstatSync(source).isSymbolicLink()) continue;
    const target = path.join(targetDir, entry.name);
    try {
      fsSync.copyFileSync(source, target, fsSync.constants.COPYFILE_EXCL);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

function removeLinkedDatabaseFilesSync(dbPath: string): void {
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    try {
      if (fsSync.lstatSync(file).isSymbolicLink()) fsSync.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export class MakerMemoryManager {
  private readonly writeAdmission = new AsyncLocalStorage<() => void>();

  withWriteAdmission<T>(assertWritable: () => void, operation: () => Promise<T>): Promise<T> {
    const outer = this.writeAdmission.getStore();
    return this.writeAdmission.run(outer ? () => { outer(); assertWritable(); } : assertWritable, operation);
  }

  async repairDeferredIndexes(assertWritable: () => void): Promise<void> {
    await this.withWriteAdmission(assertWritable, async () => {
      for (const { store } of this.stores.values()) await store.repairDeferredIndexes();
    });
  }

  readStore(scope: string, projectDirs?: readonly string[],
    extraSources: readonly { directory: string; filenames: readonly string[] }[] = [],
    prepareRead?: (file: string) => (bytes: Buffer) => boolean): Pick<MakerMemoryStore, 'list' | 'read' | 'search'> {
    this.ensureOwnerScope();
    const root = this.resolvedBasePath!;
    const previous = path.join(root, MEMORY_SUBDIR, memoryScopeDirName(scope));
    const target = projectDirs?.[0] ?? (this.deps.resolveStorageDir?.(scope, root) || previous);
    const dirs = projectDirs ? [...projectDirs] : [target];
    if (!projectDirs && previous !== target && !fsSync.existsSync(path.join(target, STORAGE_MIGRATION_RECEIPT))) dirs.push(previous);
    const sources = new Map<string, readonly string[] | undefined>(dirs.map(dir => [dir, undefined]));
    for (const { directory, filenames } of extraSources) if (!sources.has(directory)) sources.set(directory, filenames);
    const native = !!projectDirs || this.getProjectMemoryDirectory(scope) !== undefined;
    const readers = [...sources].map(([dir, filenames]) => ({
      storage: new MemoryStorage(dir, undefined, undefined, native, prepareRead), filenames,
    }));
    const list = async () => {
      const records = new Map<string, Awaited<ReturnType<MemoryStorage['read']>>>();
      for (const { storage, filenames } of readers) {
        for (const record of await storage.list(filenames)) if (!records.has(record.filename)) records.set(record.filename, record);
      }
      return [...records.values()];
    };
    return {
      list,
      async read(filename) {
        let name = filename;
        for (const { storage, filenames } of readers) {
          const existing = await resolveExistingMemoryFilename(storage.dir, name);
          if (!existing || (filenames && !filenames.includes(existing))) continue;
          name = existing;
          try { return await storage.read(existing); }
          catch (error) { if (!(error instanceof MemoryError && error.code === 'not-found')) throw error; }
        }
        throw new MemoryError('not-found', 'Memory not found');
      },
      search: async (query, options) => {
        const records = await list();
        const db = this.deps.sqliteFactory(':memory:');
        try {
          const fts = new MemoryFts(db);
          fts.init();
          fts.rebuild(records);
          return await fts.search(query, options);
        } finally { db.close(); }
      },
    };
  }

  getProjectMemoryDirectory(scopeKey: string): string | undefined {
    this.ensureOwnerScope();
    if (!path.isAbsolute(scopeKey)) return undefined;
    const dir = this.deps.resolveStorageDir?.(scopeKey, this.resolvedBasePath!);
    if (!dir) return undefined;
    const relative = path.relative(scopeKey, dir);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? dir : undefined;
  }
  private enabled: boolean;
  private readonly stores = new Map<string, PooledEntry>();
  private readonly logger: Logger;
  private activeScopeKey: string | null = null;
  private poolGeneration = 0;
  private resetInFlight = 0;
  private readonly openingStores = new Map<Database.Database, boolean>();

  constructor(private readonly deps: MakerMemoryManagerDeps) {
    this.enabled = deps.initialEnabled ?? false;
    this.logger = deps.logger;
    this.logger.info('MakerMemoryManager initialized', {
      enabled: this.enabled,
      basePath: deps.basePath,
      reviewAgent: deps.reviewAgent ?? 'claude-code',
    });
  }

  private get resolvedBasePath(): string | null {
    return this.deps.resolveBasePath ? this.deps.resolveBasePath() : this.deps.basePath;
  }

  private syncOwnerScope(): void {
    if (!this.deps.ownerScopeKey) return;
    const key = this.deps.ownerScopeKey();
    if (this.activeScopeKey === null) {
      this.activeScopeKey = key;
      this.rebindEnabled();
    } else if (key !== this.activeScopeKey) {
      this.logger.warn('maker memory owner scope changed — closing stores and rebinding root', {
        fromScope: this.activeScopeKey,
        toScope: key,
      });
      this.closeAllStores();
      this.activeScopeKey = key;
      this.rebindEnabled();
    }
  }

  private ensureOwnerScope(): void {
    this.syncOwnerScope();
    if (this.resolvedBasePath === null) {
      this.logger.warn('maker memory owner scope unavailable — refusing ephemeral fallback', {
        scopeKey: this.activeScopeKey,
      });
      throw new MemoryError(
        'not-ready',
        'owner scope unavailable (signed-out or auth not settled); refusing to fall back to ephemeral storage',
      );
    }
  }

  currentOwnerScopeKey(): string | null {
    return this.deps.ownerScopeKey?.() ?? null;
  }

  private rebindEnabled(): void {
    if (!this.deps.reloadEnabled) return;
    const next = this.deps.reloadEnabled();
    if (next !== this.enabled) {
      this.logger.info('maker memory enabled rebound after owner scope change', { enabled: next });
      this.enabled = next;
    }
  }

  private assertStoreOperable(
    scopeAtEntry: string | null,
    generationAtCreation: number,
    independent: boolean,
  ): void {
    if (!independent && this.resetInFlight > 0) {
      throw new MemoryError(
        'not-ready',
        'memory reset in progress; store operation aborted',
      );
    }
    if (!independent && this.poolGeneration !== generationAtCreation) {
      throw new MemoryError(
        'not-ready',
        'memory was reset after this store was created; retry with a fresh store',
      );
    }
    this.assertScopeUnchanged(scopeAtEntry);
  }

  private closeAllStores(): void {
    for (const [workdir, { db }] of this.stores) {
      try {
        db.close();
      } catch (e) {
        this.logger.warn('close store db failed', { workdir, error: String(e) });
      }
    }
    this.stores.clear();
    for (const db of this.openingStores.keys()) {
      try {
        db.close();
      } catch (e) {
        this.logger.warn('close opening db failed', { error: String(e) });
      }
    }
    this.openingStores.clear();
  }

  private closeResettableStores(): void {
    for (const [scopeKey, entry] of this.stores) {
      if (entry.independent) continue;
      try {
        entry.db.close();
      } catch (e) {
        this.logger.warn('close resettable store db failed', { scopeKey, error: String(e) });
      }
      this.stores.delete(scopeKey);
    }
    for (const [db, independent] of this.openingStores) {
      if (independent) continue;
      try {
        db.close();
      } catch (e) {
        this.logger.warn('close opening resettable db failed', { error: String(e) });
      }
      this.openingStores.delete(db);
    }
  }

  private assertScopeUnchanged(scopeAtEntry: string | null): void {
    if (!this.deps.ownerScopeKey) return;
    if (this.deps.ownerScopeKey() !== scopeAtEntry) {
      throw new MemoryError(
        'not-ready',
        'owner scope changed during async memory operation; aborting (retry against current scope)',
      );
    }
  }

  setAgents(agents: Partial<Record<AgentKind, BaseAgent>>): void {
    this.deps.agents = agents;
  }

  getState(): MakerMemoryState {
    return {
      enabled: this.enabled,
      activeWorkdirs: Array.from(this.stores.keys()).filter(
        (scopeKey) => !this.deps.isIndependentScope?.(scopeKey),
      ),
    };
  }

  isEnabled(scopeKey?: string): boolean {
    this.syncOwnerScope();
    return this.enabled || (scopeKey !== undefined && this.deps.isIndependentScope?.(scopeKey) === true);
  }

  async enable(opts?: { skipAgentSync?: boolean }): Promise<SetEnabledResult> {
    this.enabled = true;
    if (opts?.skipAgentSync) {
      this.logger.info('maker memory enabled (agent sync deferred by caller)');
      return { effective: 'next-session' };
    }
    const affected = await this.syncNativeAgentsOff();
    this.logger.info('maker memory enabled', { affectedAgents: affected });
    return { effective: 'next-session', affectedAgents: affected };
  }

  async syncNativeAgentsOff(
    kinds?: AgentKind[],
  ): Promise<NonNullable<SetEnabledResult['affectedAgents']>> {
    const affected: NonNullable<SetEnabledResult['affectedAgents']> = [];
    for (const [kind, agent] of Object.entries(this.deps.agents) as Array<[AgentKind, BaseAgent]>) {
      if (kinds && !kinds.includes(kind)) continue;
      try {
        const r = await agent.setMemory(false);
        affected.push({ kind, effective: r.effective });
      } catch (e) {
        if (e instanceof NotSupportedError) {
          affected.push({ kind, effective: 'unsupported' });
        } else {
          this.logger.warn('enable: agent.setMemory(false) failed', { kind, error: String(e) });
        }
      }
    }
    return affected;
  }

  async disable(): Promise<SetEnabledResult> {
    this.enabled = false;
    this.logger.info('maker memory disabled (native memory unchanged)');
    return { effective: 'next-session' };
  }

  async getStore(
    absWorkdir: string,
    opts?: { skipDisabledCheck?: boolean; projectMemoryDir?: string },
  ): Promise<MakerMemoryStore> {
    this.writeAdmission.getStore()?.();
    if (!absWorkdir || absWorkdir.length === 0) {
      throw new Error('MakerMemoryManager.getStore: absWorkdir required');
    }
    this.ensureOwnerScope();
    const independentScope = !!opts?.projectMemoryDir || this.deps.isIndependentScope?.(absWorkdir) === true;
    if (
      !opts?.skipDisabledCheck
      && this.deps.reloadEnabled
      && !this.enabled
      && !independentScope
    ) {
      throw new MemoryError(
        'not-ready',
        'maker memory disabled for current owner scope; refusing to open store',
      );
    }
    if (!independentScope && this.resetInFlight > 0) {
      throw new MemoryError('not-ready', 'memory reset in progress; retry shortly');
    }
    const sanitized = memoryScopeDirName(absWorkdir);
    const legacyStorageDir = path.join(this.resolvedBasePath!, MEMORY_SUBDIR, sanitized);
    const resolvedStorageDir = opts?.projectMemoryDir ?? this.deps.resolveStorageDir?.(absWorkdir, this.resolvedBasePath!);
    const storageDir = resolvedStorageDir?.trim() || legacyStorageDir;
    const cached = this.stores.get(absWorkdir);
    if (cached) {
      if (cached.storageDir === storageDir && (cached.independent || cached.generation === this.poolGeneration)) return cached.store;
      try {
        cached.db.close();
      } catch {
      }
      this.stores.delete(absWorkdir);
    }

    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const generationAtEntry = this.poolGeneration;

    const dbPath = path.join(storageDir, FTS_DB_FILENAME);

    const fs = await import('node:fs');
    this.assertScopeUnchanged(scopeAtEntry);
    this.writeAdmission.getStore()?.();
    if (!independentScope && this.resetInFlight > 0) {
      throw new MemoryError('not-ready', 'memory reset started; retry shortly');
    }
    if (!independentScope && this.poolGeneration !== generationAtEntry) {
      throw new MemoryError('not-ready', 'memory reset completed; retry against current state');
    }
    if (
      storageDir !== legacyStorageDir
      && fs.existsSync(legacyStorageDir)
      && !fs.existsSync(path.join(storageDir, STORAGE_MIGRATION_RECEIPT))
    ) {
      try {
        fs.mkdirSync(storageDir, { recursive: true });
        this.assertScopeUnchanged(scopeAtEntry);
        copyLegacyMemoryShardsSync(legacyStorageDir, storageDir);
        const receipt = path.join(storageDir, STORAGE_MIGRATION_RECEIPT);
        const receiptTmp = `${receipt}.tmp-${process.pid}`;
        fs.rmSync(receiptTmp, { force: true });
        fs.writeFileSync(
          receiptTmp,
          `${JSON.stringify({ schemaVersion: 1, migratedAt: new Date().toISOString() })}\n`,
          { encoding: 'utf8', flag: 'wx' },
        );
        fs.renameSync(receiptTmp, receipt);
      } catch (error) {
        if (!fs.existsSync(path.join(storageDir, STORAGE_MIGRATION_RECEIPT))) throw error;
      }
    }
    fs.mkdirSync(storageDir, { recursive: true });
    removeLinkedDatabaseFilesSync(dbPath);

    const db = this.deps.sqliteFactory(dbPath);
    this.openingStores.set(db, independentScope);
    const store = new MakerMemoryStore({
      storageDir,
      absWorkdir,
      nativeFileEdits: !!opts?.projectMemoryDir || this.getProjectMemoryDirectory(absWorkdir) !== undefined,
      db,
      logger: this.logger.child(`memory:${sanitized}`),
      ...(this.deps.config ? { config: this.deps.config } : {}),
      scopeCheck: () => {
        if (this.deps.ownerScopeKey) this.assertStoreOperable(scopeAtEntry, generationAtEntry, independentScope);
        this.writeAdmission.getStore()?.();
      },
    });
    try {
      await store.init();
    } catch (e) {
      try {
        db.close();
      } catch {
      }
      this.openingStores.delete(db);
      throw e;
    }
    this.openingStores.delete(db);
    if (this.deps.ownerScopeKey && this.deps.ownerScopeKey() !== scopeAtEntry) {
      try {
        db.close();
      } catch {
      }
      this.logger.warn('getStore aborted: owner scope changed during async init', {
        scopeAtEntry,
        activeScope: this.activeScopeKey,
      });
      throw new MemoryError(
        'not-ready',
        'owner scope changed during store init; retry against current scope',
      );
    }
    if (!independentScope && this.resetInFlight > 0) {
      try {
        db.close();
      } catch {
      }
      throw new MemoryError(
        'not-ready',
        'memory reset started during store init; retry against current state',
      );
    }
    if (!independentScope && this.poolGeneration !== generationAtEntry) {
      try {
        db.close();
      } catch {
      }
      throw new MemoryError(
        'not-ready',
        'memory reset completed during store init; retry against current state',
      );
    }
    const existing = this.stores.get(absWorkdir);
    if (existing) {
      if (existing.storageDir === storageDir && (existing.independent || existing.generation === this.poolGeneration)) {
        try {
          db.close();
        } catch {
        }
        return existing.store;
      }
      try {
        existing.db.close();
      } catch {
      }
    }
    this.stores.set(absWorkdir, {
      store,
      db,
      independent: independentScope,
      storageDir,
      generation: this.poolGeneration,
    });
    this.logger.debug('memory store opened', { workdir: absWorkdir, sanitized });
    return store;
  }

  hasStore(absWorkdir: string): boolean {
    return this.stores.has(absWorkdir);
  }

  async resetWorkdir(absWorkdir: string): Promise<{ removedCount: number }> {
    const store = await this.getStore(absWorkdir, { skipDisabledCheck: true });
    return store.resetAll();
  }

  async resetDigests(): Promise<{ removedCount: number }> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const memoryRoot = path.join(this.resolvedBasePath!, MEMORY_SUBDIR);
    let total = 0;
    const activeDirs = new Set<string>();
    const storeSnapshot = [...this.stores.entries()];
    for (const [workdir, { store }] of storeSnapshot) {
      if (this.deps.isIndependentScope?.(workdir)) continue;
      this.assertScopeUnchanged(scopeAtEntry);
      activeDirs.add(memoryScopeDirName(workdir));
      total += (await store.resetType('digest')).removedCount;
    }

    const fs = await import('node:fs/promises');
    this.assertScopeUnchanged(scopeAtEntry);
    let entries: string[];
    try {
      entries = await fs.readdir(memoryRoot);
    } catch {
      this.assertScopeUnchanged(scopeAtEntry);
      return { removedCount: total };
    }
    for (const entry of entries) {
      if (activeDirs.has(entry)) continue;
      const dir = path.join(memoryRoot, entry);
      let filenames: string[];
      try {
        if (!(await fs.stat(dir)).isDirectory()) continue;
        this.assertScopeUnchanged(scopeAtEntry);
        filenames = await fs.readdir(dir);
      } catch {
        continue;
      }
      const botOwned = await isLegacyBotMemoryDir(dir);
      this.assertScopeUnchanged(scopeAtEntry);
      if (botOwned) continue;
      for (const filename of filenames) {
        if (parseFilename(filename)?.type !== 'digest') continue;
        try {
          this.assertScopeUnchanged(scopeAtEntry);
          await fs.unlink(path.join(dir, filename));
          total += 1;
        } catch (error) {
          if (error instanceof MemoryError && error.code === 'not-ready') throw error;
          this.logger.warn('resetDigests: failed to remove digest', {
            filename,
            error: String(error),
          });
        }
      }
    }
    if (this.deps.ownerScopeKey && this.deps.ownerScopeKey() !== scopeAtEntry) {
      this.logger.warn('resetDigests crossed owner boundary; aborting as not-ready', {
        scopeAtEntry,
      });
      throw new MemoryError(
        'not-ready',
        'owner scope changed during resetDigests; result is partial and must not be trusted',
      );
    }
    return { removedCount: total };
  }

  async resetAll(): Promise<{ removedCount: number }> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    this.resetInFlight += 1;
    try {
      this.closeResettableStores();
      const memoryRoot = path.join(this.resolvedBasePath!, MEMORY_SUBDIR);
      let total = 0;
      const fs = await import('node:fs/promises');
      this.assertScopeUnchanged(scopeAtEntry);
      let entries: string[] = [];
      try {
        entries = await fs.readdir(memoryRoot);
      } catch {
        this.assertScopeUnchanged(scopeAtEntry);
        return { removedCount: 0 };
      }
      for (const entry of entries) {
        const dir = path.join(memoryRoot, entry);
        try {
          const stat = await fs.stat(dir);
          if (!stat.isDirectory()) continue;
          const botOwned = await isLegacyBotMemoryDir(dir);
          this.assertScopeUnchanged(scopeAtEntry);
          if (botOwned) continue;
          await fs.rm(dir, { recursive: true, force: true });
          total += 1;
        } catch (e) {
          if (e instanceof MemoryError && e.code === 'not-ready') throw e;
          this.logger.warn('resetAll: failed to remove workdir memory dir', {
            dir,
            error: String(e),
          });
        }
      }
      if (this.deps.ownerScopeKey && this.deps.ownerScopeKey() !== scopeAtEntry) {
        this.logger.warn('resetAll crossed owner boundary; aborting as not-ready', {
          scopeAtEntry,
        });
        throw new MemoryError(
          'not-ready',
          'owner scope changed during resetAll; result is partial and must not be trusted',
        );
      }
      return { removedCount: total };
    } finally {
      this.poolGeneration += 1;
      this.resetInFlight -= 1;
    }
  }

  async runReview(absWorkdir: string): Promise<{ suggestions: string }> {
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const store = await this.getStore(absWorkdir);
    const records = await store.list();
    if (records.length === 0) {
      return { suggestions: 'No memories in this workdir yet.' };
    }
    const reviewAgentKind = this.deps.reviewAgent ?? 'claude-code';
    if (await this.deps.isOneShotRouteDisabled?.(reviewAgentKind)) {
      throw new Error(
        `runReview: one-shot route for '${reviewAgentKind}' is disabled in settings`,
      );
    }
    this.assertScopeUnchanged(scopeAtEntry);

    const REVIEW_DUMP_MAX_CHARS = 48_000;
    const TRUNCATION_NOTICE = '\n\n_(entry truncated due to review size budget)_';
    const sorted = [...records].sort((a, b) => b.frontmatter.updatedAt.localeCompare(a.frontmatter.updatedAt));
    const chunks: string[] = [];
    let usedChars = 0;
    for (const r of sorted) {
      const entry = `### ${r.filename}\n- title: ${r.frontmatter.title}\n- description: ${r.frontmatter.description}\n- updatedAt: ${r.frontmatter.updatedAt}\n\n${r.body}`;
      const sepLen = chunks.length > 0 ? 7 : 0;
      if (usedChars + sepLen + entry.length > REVIEW_DUMP_MAX_CHARS) {
        if (chunks.length === 0) {
          const allowed = Math.max(0, REVIEW_DUMP_MAX_CHARS - TRUNCATION_NOTICE.length);
          chunks.push(entry.slice(0, allowed) + TRUNCATION_NOTICE);
          usedChars = chunks[0].length;
        }
        break;
      }
      chunks.push(entry);
      usedChars += sepLen + entry.length;
    }
    const omitted = sorted.length - chunks.length;
    const summary = chunks.join('\n\n---\n\n')
      + (omitted > 0 ? `\n\n---\n\n_(${omitted} older entries omitted due to review size budget)_` : '');
    const prompt = [
      'You are reviewing a memory store for consistency.',
      'For each potential issue, classify as: contradiction / outdated / duplicate / fine.',
      'Output a concise plan (<= 200 words) listing which files to delete or merge and why.',
      '',
      `Memory dump (${chunks.length}/${records.length} entries):`,
      '',
      summary,
    ].join('\n');

    const injectedChain = this.deps.reviewOneShot !== undefined;
    const custom = injectedChain
      ? await this.deps.reviewOneShot!(prompt, REVIEW_ONE_SHOT_OPTS)
      : null;
    this.assertScopeUnchanged(scopeAtEntry);
    if (custom && custom.trim().length > 0) {
      return { suggestions: custom };
    }
    if (injectedChain) {
      throw new Error(
        'runReview: auxiliary model chain produced no text; configure an available auxiliary model in Settings',
      );
    }
    const agent = this.deps.agents[reviewAgentKind];
    if (!agent) {
      throw new Error(`runReview: review agent '${reviewAgentKind}' not registered`);
    }
    const suggestions = this.deps.reviewAgentOneShot
      ? await this.deps.reviewAgentOneShot(reviewAgentKind, prompt, REVIEW_ONE_SHOT_OPTS)
      : await agent.oneShot(prompt, REVIEW_ONE_SHOT_OPTS);
    this.assertScopeUnchanged(scopeAtEntry);
    return { suggestions };
  }

  async write(absWorkdir: string, opts: WriteOptions) {
    const store = await this.getStore(absWorkdir);
    return store.write(opts);
  }

  dispose(): void {
    this.closeAllStores();
    this.logger.info('MakerMemoryManager disposed');
  }
}
