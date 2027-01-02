import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import * as fsSync from 'node:fs';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

import { MakerMemoryStore, memoryScopeDirName, parseFilename } from './store.js';
import {
  isUserMemoryScopeKey,
  MEMORY_INDEX_HEADING,
  parseBotMemoryScopeKey,
  renderMemoryIndex,
  sanitizeWorkdir,
  SSH_SCOPE_KEY_PREFIX,
  USER_MEMORY_SCOPE_KEY,
} from './storage.js';
import {
  activeMemoryScopeDirNames, assertLocalScopeDirectory, localScopeDirectory, prepareLocalScopeDirectory, readStoredScope,
  SUBSCOPE_MERGE_RECEIPT, unknownMemoryScope,
} from './scope-directory.js';
import { localMemoryPathIdentity, normalizeLocalMemoryPath, resolveMemoryScopeKey } from './scope-resolver.js';
import {
  approvedUserMemories, isShareableUserMemory, readSharedApprovals, sharedMemoryFingerprint, writeSharedApprovals,
} from './shared-approvals.js';
import {
  MemoryError,
  type MemoryConfig,
  type MemoryRecord,
  type WriteOptions,
} from './types.js';
import type { BaseAgent, OneShotOptions } from '../agents/base-agent.js';
import { NotSupportedError } from '../types/capabilities.js';
import type { AgentKind } from '../types/common.js';
import type { Logger } from '../interfaces/logger.js';

export type SqliteFactory = (filePath: string) => Database.Database;

const REVIEW_ONE_SHOT_OPTS = { maxTokens: 800, timeoutMs: 60_000 } as const;
const REVIEW_DUMP_MAX_CHARS = 48_000;
const REVIEW_PREVIEW_MIN_CHARS = 2_048;
const REVIEW_SEPARATOR = '\n\n---\n\n';
const TRUNCATION_NOTICE = '\n\n_(entry truncated due to review size budget)_';

function omissionNotice(count: number): string {
  if (!count) return '';
  return `${REVIEW_SEPARATOR}_(${count} ${count === 1 ? 'entry' : 'entries'} omitted due to review size budget)_`;
}

function reviewPreview(entry: string, limit: number): string {
  if (entry.length <= limit) return entry;
  let end = limit - TRUNCATION_NOTICE.length;
  const last = entry.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return entry.slice(0, end) + TRUNCATION_NOTICE;
}

function buildReviewDump(entries: readonly string[]) {
  const total = entries.reduce((sum, entry) => sum + entry.length, (entries.length - 1) * REVIEW_SEPARATOR.length);
  if (total <= REVIEW_DUMP_MAX_CHARS) {
    return { count: entries.length, summary: entries.join(REVIEW_SEPARATOR) };
  }

  const newestBudget = Math.min(entries[0].length, REVIEW_PREVIEW_MIN_CHARS);
  const selected = new Map([[0, entries[0]]]);
  let remaining = REVIEW_DUMP_MAX_CHARS - newestBudget;
  const shortestFirst = [...entries.keys()].slice(1).sort((a, b) => entries[a].length - entries[b].length);
  for (const i of shortestFirst) {
    const cost = REVIEW_SEPARATOR.length + entries[i].length;
    const omitted = entries.length - selected.size - 1;
    if (cost + omissionNotice(omitted).length > remaining) break;
    selected.set(i, entries[i]);
    remaining -= cost;
  }

  const omitted = entries.length - selected.size;
  const available = newestBudget + remaining;
  const newestLimit = available - omissionNotice(omitted).length;
  if (entries[0].length > newestLimit) {
    selected.set(0, reviewPreview(entries[0], newestLimit));
  } else if (omitted > 0) {
    const limit = available - entries[0].length - REVIEW_SEPARATOR.length - omissionNotice(omitted - 1).length;
    if (limit >= REVIEW_PREVIEW_MIN_CHARS) {
      const i = entries.findIndex((_, index) => !selected.has(index));
      selected.set(i, reviewPreview(entries[i], limit));
    }
  }

  const chunks = [...selected.keys()].sort((a, b) => a - b).map(i => selected.get(i)!);
  return {
    count: chunks.length,
    summary: chunks.join(REVIEW_SEPARATOR) + omissionNotice(entries.length - chunks.length),
  };
}

export interface MakerMemoryManagerDeps {
  basePath: string;
  resolveBasePath?: () => string | null;
  ownerScopeKey?: () => string;
  reloadEnabled?: () => boolean;
  resolveStorageDir?: (scopeKey: string, ownerRoot: string) => string | null;
  isIndependentScope?: (scopeKey: string) => boolean;
  isProjectlessScope?: (scopeKey: string) => boolean;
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
  maxOpenStores?: number;
  homeDir?: () => string;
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
  retireMergedSource: () => void;
  scopeKey: string;
  storageDir: string;
  localProject: boolean;
  store: MakerMemoryStore;
  db: Database.Database;
  independent: boolean;
  generation: number;
  evictWhenIdle?: boolean;
  reacquiredWhileBusy?: boolean;
}

const MEMORY_SUBDIR = 'maker-memory';
const USER_MEMORY_SUBDIR = 'user-memory';
export { SUBSCOPE_MERGE_RECEIPT };
const FTS_DB_FILENAME = 'fts.db';
export const MEMORY_STORAGE_MIGRATION_RECEIPT = '.cindy-memory-migration-v1.json';
const STORAGE_MIGRATION_RECEIPT = MEMORY_STORAGE_MIGRATION_RECEIPT;

async function isLegacyBotMemoryDir(dir: string): Promise<boolean> {
  const scope = await readStoredScope(dir, { includeMerged: true });
  if (!scope) throw unknownMemoryScope(dir);
  return parseBotMemoryScopeKey(scope) !== null;
}

async function resetLegacyRootFiles(
  root: string, entries: readonly fsSync.Dirent[], digestsOnly: boolean, admit: () => void,
): Promise<number> {
  const candidates = entries.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
  const files = candidates.filter((name) => {
    const shard = parseFilename(name);
    if (digestsOnly) return shard?.type === 'digest';
    return shard !== null || name === 'MEMORY.md' || name === SUBSCOPE_MERGE_RECEIPT || /^fts\.db(?:-wal|-shm|-journal)?$/.test(name);
  });
  if (!files.length && (digestsOnly || !candidates.includes('meta.json'))) return 0;
  if (!(await readStoredScope(root, { name: '', includeMerged: true }))) throw unknownMemoryScope(root);
  if (!digestsOnly) files.push('meta.json');
  for (const name of files) {
    const file = path.join(root, name);
    if (!(await fsSync.promises.lstat(file, { bigint: true })).isFile()) throw unknownMemoryScope(root);
    admit();
    await fsSync.promises.unlink(file);
  }
  return digestsOnly ? files.length : 1;
}

function copyLegacyMemoryShardsSync(sourceDir: string, targetDir: string): void {
  fsSync.mkdirSync(targetDir, { recursive: true });
  for (const entry of fsSync.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isFile() || !parseFilename(entry.name)) continue;
    const source = path.join(sourceDir, entry.name);
    if (fsSync.lstatSync(source, { bigint: true }).isSymbolicLink()) continue;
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
      if (fsSync.lstatSync(file, { bigint: true }).isSymbolicLink()) fsSync.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

const MAX_LEGACY_NAME_ATTEMPTS = 10_000;

function publishLegacyShardSync(staged: string, target: string): void {
  try {
    fsSync.linkSync(staged, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTSUP' && code !== 'EPERM' && code !== 'ENOSYS') throw error;
    fsSync.copyFileSync(staged, target, fsSync.constants.COPYFILE_EXCL);
  }
}

function matchesRegularShardSync(file: string, content: Buffer): boolean {
  const stat = fsSync.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.size !== BigInt(content.length)) return false;
  const fd = fsSync.openSync(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fsSync.fstatSync(fd, { bigint: true });
    return opened.isFile() && opened.dev === stat.dev && opened.ino === stat.ino && fsSync.readFileSync(fd).equals(content);
  } finally {
    fsSync.closeSync(fd);
  }
}

function mergeLegacyShardsSync(sourceDir: string, targetDir: string): number {
  let merged = 0;
  for (const entry of fsSync.readdirSync(sourceDir, { withFileTypes: true })) {
    const parsed = entry.isFile() ? parseFilename(entry.name) : null;
    if (!parsed) continue;
    const source = path.join(sourceDir, entry.name);
    if (fsSync.lstatSync(source, { bigint: true }).isSymbolicLink()) continue;
    const content = fsSync.readFileSync(source);
    const staged = path.join(targetDir, `.cindy-merge-${randomUUID()}.tmp`);
    fsSync.writeFileSync(staged, content, { flag: 'wx', mode: 0o600 });
    try {
      let settled = false;
      for (let n = 1; n <= MAX_LEGACY_NAME_ATTEMPTS; n += 1) {
        const suffix = n === 1 ? '' : `-${n}`;
        const name = `${parsed.type}_${parsed.slug.slice(0, 64 - suffix.length)}${suffix}.md`;
        const target = path.join(targetDir, name);
        try {
          publishLegacyShardSync(staged, target);
          merged += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (!matchesRegularShardSync(target, content)) continue;
        }
        settled = true;
        break;
      }
      if (!settled) throw new Error(`no free filename to preserve legacy memory shard ${entry.name}`);
    } finally {
      fsSync.unlinkSync(staged);
    }
  }
  return merged;
}

function hasLegacyShardsSync(dir: string): boolean {
  try {
    for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !parseFilename(entry.name)) continue;
      if (fsSync.lstatSync(path.join(dir, entry.name), { bigint: true }).isSymbolicLink()) continue;
      return true;
    }
  } catch {
  }
  return false;
}

async function countCuratedShards(dir: string): Promise<number> {
  try {
    return (await fsSync.promises.readdir(dir, { withFileTypes: true })).filter((entry) => {
      if (!entry.isFile()) return false;
      const parsed = parseFilename(entry.name);
      return parsed !== null && parsed.type !== 'digest';
    }).length;
  } catch {
    return 0;
  }
}

export const USER_INDEX_HEADING = `${MEMORY_INDEX_HEADING} — user (scope "user": applies in every project)`;
const PROJECT_INDEX_HEADING = `${MEMORY_INDEX_HEADING} — project (scope "project": this repository or folder)`;
const WITHHELD_USER_INDEX = [
  USER_INDEX_HEADING,
  '',
  '_(not listed in this conversation: people other than the account\'s user can talk to you here. Look entries up with `memory_list` / `memory_search` (scope "user") when they are needed; a lookup made for anyone else waits for the account\'s user to confirm, not for whoever is speaking.)_',
  '',
].join('\n');
const PROJECT_ONLY_USER_INDEX = [
  USER_INDEX_HEADING,
  '',
  '_(unavailable in this task: account-level ("user") and cross-project memories stay on this computer when running on a shared provider; only this project\'s memory (scope "project") is available here.)_',
  '',
].join('\n');
const PROJECT_ONLY_APPROVED_NOTE =
  '_(running on a shared provider: only the account-level entries the user approved for trusted shared providers are listed. They are read-only here; the other account-level and all cross-project memories stay on this computer.)_';

export const memoryNameKey = (filename: string): string => filename.toLowerCase().replace(/[-_]+/g, '-');

function parentIndexHeading(parentKey: string): string {
  return `${MEMORY_INDEX_HEADING} — parent folder (scope "parent": ${JSON.stringify(path.basename(parentKey))}, the folder that contains this project; read-only here)`;
}

type MemoryRequestAdmission = (directory?: string, opening?: boolean) => void;
const requestAdmission = new AsyncLocalStorage<{ check?: MemoryRequestAdmission }>();

export class MakerMemoryManager {
  static async withRequestAdmission<T>(check: MemoryRequestAdmission, run: () => Promise<T>): Promise<T> {
    const outer = requestAdmission.getStore()?.check;
    const combined: MemoryRequestAdmission = outer
      ? (directory, opening) => {
          outer(directory, opening);
          check(directory, opening);
        }
      : check;
    const admission: { check?: MemoryRequestAdmission } = { check: combined };
    combined();
    try { return await requestAdmission.run(admission, run); }
    finally { admission.check = undefined; }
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
  private readonly mergedSubScopes = new Set<string>();
  private readonly mergedAllSubScopesRoots = new Set<string>();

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
      activeWorkdirs: [...this.stores.values()]
        .filter(({ scopeKey }) => !this.deps.isIndependentScope?.(scopeKey))
        .map(({ scopeKey }) => scopeKey),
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
    opts?: { skipDisabledCheck?: boolean; createIfMissing?: true },
  ): Promise<MakerMemoryStore>;
  async getStore(
    absWorkdir: string,
    opts: { skipDisabledCheck?: boolean; createIfMissing: false },
  ): Promise<MakerMemoryStore | null>;
  async getStore(
    absWorkdir: string,
    opts?: { skipDisabledCheck?: boolean; createIfMissing?: boolean },
  ): Promise<MakerMemoryStore | null>;
  async getStore(
    absWorkdir: string,
    opts?: { skipDisabledCheck?: boolean; createIfMissing?: boolean },
  ): Promise<MakerMemoryStore | null> {
    if (!absWorkdir || absWorkdir.length === 0) {
      throw new Error('MakerMemoryManager.getStore: absWorkdir required');
    }
    requestAdmission.getStore()?.check?.();
    const createIfMissing = opts?.createIfMissing !== false;
    this.ensureOwnerScope();
    const scopePath = normalizeLocalMemoryPath(absWorkdir);
    const independentScope = this.deps.isIndependentScope?.(scopePath) === true;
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
    const storeKey = localMemoryPathIdentity(scopePath);
    const cached = this.stores.get(storeKey);
    if (cached) {
      if (cached.independent || cached.generation === this.poolGeneration) {
        cached.evictWhenIdle = false;
        if (cached.store.isBusy()) {
          cached.reacquiredWhileBusy = true;
          cached.store.notifyWhenIdle(() => {
            cached.reacquiredWhileBusy = false;
          });
        }
        this.stores.delete(storeKey);
        this.stores.set(storeKey, cached);
        return cached.store;
      }
      try {
        cached.db.close();
      } catch {
      }
      this.stores.delete(storeKey);
    }

    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const generationAtEntry = this.poolGeneration;
    const rootAtEntry = this.resolvedBasePath!;

    const userScope = isUserMemoryScopeKey(absWorkdir);
    const sanitized = userScope ? USER_MEMORY_SUBDIR : memoryScopeDirName(scopePath);
    const memoryRoot = path.join(rootAtEntry, MEMORY_SUBDIR);
    const customDir = userScope ? undefined : this.deps.resolveStorageDir?.(scopePath, rootAtEntry)?.trim();
    const localProject = !customDir && path.isAbsolute(scopePath);
    const legacyStorageDir = userScope
      ? path.join(rootAtEntry, USER_MEMORY_SUBDIR)
      : path.join(memoryRoot, customDir && path.isAbsolute(scopePath) ? sanitizeWorkdir(scopePath) : sanitized);
    const storageDir = localProject
      ? localScopeDirectory(memoryRoot, scopePath, requestAdmission.getStore()?.check)
      : customDir || legacyStorageDir;
    const checkDirectory = (opening = false) => requestAdmission.getStore()?.check?.(storageDir, opening);
    checkDirectory(true);
    const dbPath = path.join(storageDir, FTS_DB_FILENAME);

    const fs = await import('node:fs');
    this.assertScopeUnchanged(scopeAtEntry);
    if (!independentScope && this.resetInFlight > 0) {
      throw new MemoryError('not-ready', 'memory reset started; retry shortly');
    }
    if (!independentScope && this.poolGeneration !== generationAtEntry) {
      throw new MemoryError('not-ready', 'memory reset completed; retry against current state');
    }

    checkDirectory();
    const storageDirExists = fs.existsSync(storageDir);
    const needsCustomMigration =
      !!customDir && storageDir !== legacyStorageDir
      && fs.existsSync(legacyStorageDir)
      && !fs.existsSync(path.join(storageDir, STORAGE_MIGRATION_RECEIPT));

    let legacyMergePlan: { sources: string[]; onceKey: string; mergedInto: string } | null = null;
    if (!independentScope && !absWorkdir.startsWith(SSH_SCOPE_KEY_PREFIX)) {
      legacyMergePlan = userScope
        ? await this.findProjectlessLegacySources(rootAtEntry)
        : await this.findLegacySubScopeSources(scopePath, rootAtEntry, storageDir);
      this.assertScopeUnchanged(scopeAtEntry);
      if (this.resetInFlight > 0) {
        throw new MemoryError('not-ready', 'memory reset started; retry shortly');
      }
      if (this.poolGeneration !== generationAtEntry) {
        throw new MemoryError('not-ready', 'memory reset completed; retry against current state');
      }
    }

    if (!createIfMissing && !storageDirExists && !needsCustomMigration) {
      const hasLegacyShards = legacyMergePlan !== null
        && legacyMergePlan.sources.some((dir) => hasLegacyShardsSync(dir));
      if (!hasLegacyShards) {
        if (legacyMergePlan && legacyMergePlan.sources.length === 0) {
          this.mergedSubScopes.add(legacyMergePlan.onceKey);
        }
        return null;
      }
    }

    checkDirectory(true);
    if (needsCustomMigration) requestAdmission.getStore()?.check?.(legacyStorageDir, true);
    for (const source of legacyMergePlan?.sources ?? []) requestAdmission.getStore()?.check?.(source, true);
    if (needsCustomMigration) {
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
    if (localProject) prepareLocalScopeDirectory(storageDir, scopePath);
    else fs.mkdirSync(storageDir, { recursive: true });
    removeLinkedDatabaseFilesSync(dbPath);

    if (legacyMergePlan) {
      this.mergeScopeDirsSync(legacyMergePlan.sources, storageDir, legacyMergePlan.mergedInto);
      this.mergedSubScopes.add(legacyMergePlan.onceKey);
    }

    const db = this.deps.sqliteFactory(dbPath);
    this.openingStores.set(db, independentScope);
    let mergedSource = false;
    const store = new MakerMemoryStore({
      storageDir,
      absWorkdir: scopePath,
      nativeFileEdits: this.getProjectMemoryDirectory(scopePath) !== undefined,
      db,
      logger: this.logger.child(`memory:${sanitized}`),
      ...(independentScope
        ? { config: { ...(this.deps.config ?? {}), hardIndexBytes: 0 } }
        : this.deps.config ? { config: this.deps.config } : {}),
      scopeCheck: () => {
        checkDirectory();
        if (mergedSource) throw unknownMemoryScope(storageDir);
        if (this.deps.ownerScopeKey) this.assertStoreOperable(scopeAtEntry, generationAtEntry, independentScope);
      },
    });
    try {
      await store.init();
      checkDirectory();
      if (localProject && fs.existsSync(path.join(storageDir, SUBSCOPE_MERGE_RECEIPT))) {
        throw unknownMemoryScope(storageDir);
      }
    } catch (e) {
      try {
        db.close();
      } catch {
      }
      this.openingStores.delete(db);
      throw e;
    }
    this.openingStores.delete(db);
    if (db.open === false) throw new MemoryError('not-ready', 'memory store was closed while opening; retry');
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
    const existing = this.stores.get(storeKey);
    if (existing) {
      if (existing.independent || existing.generation === this.poolGeneration) {
        existing.evictWhenIdle = false;
        if (existing.store.isBusy()) {
          existing.reacquiredWhileBusy = true;
          existing.store.notifyWhenIdle(() => {
            existing.reacquiredWhileBusy = false;
          });
        }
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
    this.stores.delete(storeKey);
    this.stores.set(storeKey, {
      retireMergedSource: () => { mergedSource = true; },
      scopeKey: scopePath,
      storageDir,
      localProject,
      store,
      db,
      independent: independentScope,
      generation: this.poolGeneration,
    });
    this.evictExcessStores(storeKey);
    this.logger.debug('memory store opened', { workdir: absWorkdir, sanitized });
    return store;
  }

  private evictExcessStores(keepKey: string): void {
    const rawLimit = this.deps.maxOpenStores;
    const limit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.floor(rawLimit)
      : 32;
    const userKey = localMemoryPathIdentity(normalizeLocalMemoryPath(USER_MEMORY_SCOPE_KEY));
    const pickIdleVictim = (allowUser: boolean): string | undefined => {
      for (const [candidate, entry] of this.stores) {
        if (candidate === keepKey) continue;
        if (!allowUser && candidate === userKey) continue;
        if (entry.store.isBusy()) continue;
        return candidate;
      }
      return undefined;
    };
    while (this.stores.size > limit) {
      const victimKey = pickIdleVictim(false) ?? pickIdleVictim(true);
      if (victimKey === undefined) break;
      const victim = this.stores.get(victimKey);
      this.stores.delete(victimKey);
      if (victim) {
        try {
          victim.db.close();
        } catch {
        }
      }
    }
    if (this.stores.size > limit) {
      for (const [candidate, entry] of this.stores) {
        if (candidate === keepKey || !entry.store.isBusy() || entry.reacquiredWhileBusy) continue;
        entry.evictWhenIdle = true;
        entry.store.notifyWhenIdle(() => {
          if (!entry.evictWhenIdle) return;
          if (this.stores.get(candidate) !== entry) return;
          if (this.stores.size <= limit || entry.store.isBusy()) return;
          entry.evictWhenIdle = false;
          this.stores.delete(candidate);
          try {
            entry.db.close();
          } catch {
          }
        });
      }
    }
  }

  memoryScopesFor(scopeKey: string): { user: string | null; project: string | null } {
    if (isUserMemoryScopeKey(scopeKey)) return { user: USER_MEMORY_SCOPE_KEY, project: null };
    if (parseBotMemoryScopeKey(scopeKey) !== null) return { user: null, project: scopeKey };
    if (this.deps.isIndependentScope?.(scopeKey) === true) {
      this.syncOwnerScope();
      return { user: this.enabled ? USER_MEMORY_SCOPE_KEY : null, project: scopeKey };
    }
    if (this.deps.isProjectlessScope?.(scopeKey) === true) {
      return { user: USER_MEMORY_SCOPE_KEY, project: null };
    }
    return { user: USER_MEMORY_SCOPE_KEY, project: scopeKey };
  }

  async getPromptIndex(scopeKey: string, options: { withholdUser?: boolean; projectOnly?: boolean } = {}): Promise<string> {
    const scopes = this.memoryScopesFor(scopeKey);
    const projectInFolder = scopes.project !== null && this.getProjectMemoryDirectory(scopes.project) !== undefined;
    if (options.projectOnly === true) {
      if (!scopes.project || projectInFolder) return '';
      this.ensureOwnerScope();
      const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
      const projectStore = await this.getStore(scopes.project, { createIfMissing: false });
      const project = (projectStore ? await projectStore.getIndex() : renderMemoryIndex([])).replace(
        MEMORY_INDEX_HEADING,
        PROJECT_INDEX_HEADING,
      );
      const approved = await this.listSharedUserMemories();
      this.assertScopeUnchanged(scopeAtEntry);
      const account = approved.length === 0
        ? PROJECT_ONLY_USER_INDEX
        : renderMemoryIndex(approved).replace(
            MEMORY_INDEX_HEADING, `${USER_INDEX_HEADING}\n\n${PROJECT_ONLY_APPROVED_NOTE}`,
          );
      return `${account.trimEnd()}\n\n${project}`;
    }
    if (!scopes.user) {
      if (projectInFolder) return '';
      const store = await this.getStore(scopeKey, { createIfMissing: false });
      return store ? store.getIndex() : renderMemoryIndex([]);
    }
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const userStore = options.withholdUser === true
      ? null
      : await this.getStore(scopes.user, { createIfMissing: false });
    const user = options.withholdUser === true
      ? WITHHELD_USER_INDEX
      : (userStore ? await userStore.getIndex() : renderMemoryIndex([])).replace(
          MEMORY_INDEX_HEADING,
          USER_INDEX_HEADING,
        );
    if (!scopes.project || projectInFolder) {
      this.assertScopeUnchanged(scopeAtEntry);
      return user;
    }
    const projectStore = await this.getStore(scopes.project, { createIfMissing: false });
    const project = (projectStore ? await projectStore.getIndex() : renderMemoryIndex([])).replace(
      MEMORY_INDEX_HEADING,
      PROJECT_INDEX_HEADING,
    );
    const sections = [user, project];
    const shadowed = new Set<string>();
    if (options.withholdUser !== true && projectStore) {
      for (const record of await projectStore.list()) shadowed.add(memoryNameKey(record.filename));
    }
    for (const key of options.withholdUser === true ? [] : await this.findParentScopes(scopes.project)) {
      const store = await this.getStore(key, { createIfMissing: false });
      if (!store) continue;
      const own = await store.list();
      const visible = own.filter((record) => !shadowed.has(memoryNameKey(record.filename)));
      const text = visible.length === own.length ? await store.getIndex() : renderMemoryIndex(visible);
      sections.push(text.replace(MEMORY_INDEX_HEADING, () => parentIndexHeading(key)));
      for (const record of own) shadowed.add(memoryNameKey(record.filename));
    }
    this.assertScopeUnchanged(scopeAtEntry);
    return sections.map((text, i) => (i < sections.length - 1 ? text.trimEnd() : text)).join('\n\n');
  }

  async findParentScopes(projectKey: string): Promise<string[]> {
    const found: string[] = [];
    if (!path.isAbsolute(projectKey) || this.deps.isIndependentScope?.(projectKey) === true) return found;
    this.ensureOwnerScope();
    const memoryRoot = path.join(this.resolvedBasePath!, MEMORY_SUBDIR);
    const home = localMemoryPathIdentity(normalizeLocalMemoryPath((this.deps.homeDir ?? homedir)()));
    let child = normalizeLocalMemoryPath(projectKey);
    if (localMemoryPathIdentity(child) === home) return found;
    for (;;) {
      const dir = path.dirname(child);
      if (dir === child || dir === path.parse(dir).root || localMemoryPathIdentity(dir) === home) return found;
      child = dir;
      if (this.deps.isProjectlessScope?.(dir) === true || this.deps.isIndependentScope?.(dir) === true) continue;
      for (const name of activeMemoryScopeDirNames(memoryRoot, dir)) {
        const stored = await readStoredScope(path.join(memoryRoot, name));
        if (!stored || localMemoryPathIdentity(stored) !== localMemoryPathIdentity(dir)) continue;
        if (await countCuratedShards(path.join(memoryRoot, name)) === 0) continue;
        found.push(stored);
        break;
      }
    }
  }

  async listSharedUserMemories(): Promise<MemoryRecord[]> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const approvals = readSharedApprovals(path.join(this.resolvedBasePath!, USER_MEMORY_SUBDIR));
    if (approvals.size === 0) return [];
    const store = await this.getStore(USER_MEMORY_SCOPE_KEY, { createIfMissing: false, skipDisabledCheck: true });
    const approved = store ? approvedUserMemories(await store.list(), approvals) : [];
    this.assertScopeUnchanged(scopeAtEntry);
    return approved;
  }

  async setUserMemorySharing(
    input: { filename: string; expectedUpdatedAt: string; shared: boolean },
    assertWritable?: () => void,
  ): Promise<MemoryRecord[]> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const userDir = path.join(this.resolvedBasePath!, USER_MEMORY_SUBDIR);
    const store = await this.getStore(USER_MEMORY_SCOPE_KEY, { createIfMissing: false, skipDisabledCheck: true });
    if (!store) throw new MemoryError('not-found', `memory not found: ${input.filename}`);
    const record = await store.read(input.filename);
    if (record.frontmatter.updatedAt !== input.expectedUpdatedAt) {
      throw new MemoryError('version-conflict', 'Memory changed since it was opened');
    }
    if (input.shared && !isShareableUserMemory(record)) {
      throw new MemoryError('invalid-type', `${record.filename} cannot be used with shared providers`);
    }
    const records = await store.list();
    this.assertScopeUnchanged(scopeAtEntry);
    assertWritable?.();
    const kept = approvedUserMemories(records, readSharedApprovals(userDir))
      .filter((item) => item.filename !== record.filename);
    const next = input.shared ? [...kept, record] : kept;
    writeSharedApprovals(userDir, new Map(next.map((item) => [item.filename, sharedMemoryFingerprint(item)])));
    return next;
  }

  async listScopes(): Promise<Array<{ scopeKey: string; kind: 'user' | 'project'; count: number }>> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const generationAtEntry = this.poolGeneration;
    const root = this.resolvedBasePath!;
    const userDir = path.join(root, USER_MEMORY_SUBDIR);
    if (this.deps.isProjectlessScope && this.resetInFlight === 0) {
      const plan = await this.findProjectlessLegacySources(root);
      if (plan) {
        this.assertStoreOperable(scopeAtEntry, generationAtEntry, false);
        if (plan.sources.some((dir) => hasLegacyShardsSync(dir))) {
          fsSync.mkdirSync(userDir, { recursive: true });
          this.mergeScopeDirsSync(plan.sources, userDir, plan.mergedInto);
        }
        this.mergedSubScopes.add(plan.onceKey);
      }
    }
    const scopes: Array<{ scopeKey: string; kind: 'user' | 'project'; count: number }> = [
      { scopeKey: USER_MEMORY_SCOPE_KEY, kind: 'user', count: await countCuratedShards(userDir) },
    ];
    const memoryRoot = path.join(root, MEMORY_SUBDIR);
    let entries: string[] = [];
    try {
      entries = await fsSync.promises.readdir(memoryRoot);
    } catch {
    }
    if (this.resetInFlight === 0 && !this.mergedAllSubScopesRoots.has(root) && entries.length > 0) {
      const mergedAny = await this.mergeLegacyRepoSubScopesForList(
        root, memoryRoot, entries, scopeAtEntry, generationAtEntry,
      );
      this.assertStoreOperable(scopeAtEntry, generationAtEntry, false);
      this.mergedAllSubScopesRoots.add(root);
      if (mergedAny) {
        try {
          entries = await fsSync.promises.readdir(memoryRoot);
        } catch {
          entries = [];
        }
      }
    }
    if (entries.includes('meta.json')) entries.push('');
    for (const entry of entries) {
      const dir = path.join(memoryRoot, entry);
      const absPath = await readStoredScope(dir, { name: entry });
      if (!absPath || parseBotMemoryScopeKey(absPath) !== null || this.deps.isProjectlessScope?.(absPath) === true) continue;
      if (this.deps.isIndependentScope?.(absPath) === true) continue;
      const count = await countCuratedShards(dir);
      if (count > 0) scopes.push({ scopeKey: absPath, kind: 'project', count });
    }
    this.assertScopeUnchanged(scopeAtEntry);
    return scopes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'user' ? -1 : 1;
      return a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0;
    });
  }

  private async findLegacySubScopeSources(
    scopeKey: string,
    ownerRoot: string,
    storageDir: string,
  ): Promise<{ sources: string[]; onceKey: string; mergedInto: string } | null> {
    const scopeIdentity = localMemoryPathIdentity(scopeKey);
    const onceKey = `${ownerRoot}\n${scopeIdentity}`;
    if (this.mergedSubScopes.has(onceKey)) return null;
    const memoryRoot = path.join(ownerRoot, MEMORY_SUBDIR);
    requestAdmission.getStore()?.check?.(memoryRoot);
    let entries: string[];
    try {
      entries = await fsSync.promises.readdir(memoryRoot);
    } catch {
      return null;
    }
    const isRepositoryRoot = fsSync.existsSync(path.join(scopeKey, '.git'));
    const storageIdentity = localMemoryPathIdentity(storageDir);
    const sources: string[] = [];
    for (const entry of entries) {
      const dir = path.join(memoryRoot, entry);
      if (localMemoryPathIdentity(dir) === storageIdentity) continue;
      const admission = requestAdmission.getStore()?.check;
      if (admission) {
        if (fsSync.lstatSync(dir, { bigint: true, throwIfNoEntry: false })?.isFile()) continue;
        admission(dir);
      }
      const absPath = await readStoredScope(dir);
      if (absPath === null || !path.isAbsolute(absPath)) continue;
      if (this.deps.isIndependentScope?.(absPath) === true || this.deps.isProjectlessScope?.(absPath) === true) continue;
      const relative = path.relative(scopeIdentity, localMemoryPathIdentity(absPath));
      if (!relative) {
        sources.push(dir);
        continue;
      }
      const outsideRoot = relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
      let probe = normalizeLocalMemoryPath(absPath);
      if (outsideRoot) {
        if (!isRepositoryRoot || !hasLegacyShardsSync(dir) || !fsSync.existsSync(probe)) continue;
      } else if (isRepositoryRoot) {
        while (localMemoryPathIdentity(probe) !== scopeIdentity && !fsSync.existsSync(probe)) {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
      }
      const resolved = await resolveMemoryScopeKey(probe).catch(() => probe);
      if (localMemoryPathIdentity(resolved) === scopeIdentity) sources.push(dir);
    }
    return { sources, onceKey, mergedInto: scopeKey };
  }

  private async findProjectlessLegacySources(
    ownerRoot: string,
  ): Promise<{ sources: string[]; onceKey: string; mergedInto: string } | null> {
    const isProjectless = this.deps.isProjectlessScope;
    const onceKey = `${ownerRoot}\n${USER_MEMORY_SCOPE_KEY}`;
    if (!isProjectless || this.mergedSubScopes.has(onceKey)) return null;
    const memoryRoot = path.join(ownerRoot, MEMORY_SUBDIR);
    requestAdmission.getStore()?.check?.(memoryRoot);
    let entries: string[];
    try {
      entries = await fsSync.promises.readdir(memoryRoot);
    } catch {
      return null;
    }
    const sources: string[] = [];
    for (const entry of entries) {
      const dir = path.join(memoryRoot, entry);
      const admission = requestAdmission.getStore()?.check;
      if (admission) {
        if (fsSync.lstatSync(dir, { bigint: true, throwIfNoEntry: false })?.isFile()) continue;
        admission(dir);
      }
      const absPath = await readStoredScope(dir);
      if (absPath !== null && isProjectless(absPath)) sources.push(dir);
    }
    return { sources, onceKey, mergedInto: USER_MEMORY_SCOPE_KEY };
  }

  private async mergeLegacyRepoSubScopesForList(
    ownerRoot: string,
    memoryRoot: string,
    entries: readonly string[],
    scopeAtEntry: string | null,
    generationAtEntry: number,
  ): Promise<boolean> {
    const grouped = new Map<string, { resolvedRoot: string; sources: string[] }>();
    for (const entry of entries) {
      const dir = path.join(memoryRoot, entry);
      const absPath = await readStoredScope(dir);
      if (absPath === null || parseBotMemoryScopeKey(absPath) !== null || absPath.startsWith('ssh:')) continue;
      if (this.deps.isProjectlessScope?.(absPath) === true || this.deps.isIndependentScope?.(absPath) === true) continue;
      if (!hasLegacyShardsSync(dir)) continue;

      const normalizedPath = normalizeLocalMemoryPath(absPath);
      let probe = normalizedPath;
      if (!fsSync.existsSync(probe)) {
        while (!fsSync.existsSync(probe)) {
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
        if (!fsSync.existsSync(probe)) continue;
      }
      const resolved = await resolveMemoryScopeKey(probe).catch(() => normalizedPath);
      const resolvedIdentity = localMemoryPathIdentity(resolved);
      const resolvedRepo = resolvedIdentity !== localMemoryPathIdentity(normalizedPath)
        && fsSync.existsSync(path.join(resolved, '.git'));
      const target = resolvedRepo ? resolved : normalizedPath;
      const targetIdentity = localMemoryPathIdentity(target);
      if (!resolvedRepo && normalizedPath === absPath && entry === memoryScopeDirName(absPath)) continue;
      const targetDir = localScopeDirectory(memoryRoot, target);
      if (localMemoryPathIdentity(dir) === localMemoryPathIdentity(targetDir)) continue;
      if (this.deps.isProjectlessScope?.(target) === true || this.deps.isIndependentScope?.(target) === true) continue;
      if (this.stores.has(targetIdentity) || this.mergedSubScopes.has(`${ownerRoot}\n${targetIdentity}`)) continue;
      const group = grouped.get(targetIdentity) ?? { resolvedRoot: target, sources: [] };
      group.sources.push(dir);
      grouped.set(targetIdentity, group);
    }
    if (grouped.size === 0) return false;
    this.assertStoreOperable(scopeAtEntry, generationAtEntry, false);
    let mergedAny = false;
    for (const [resolvedIdentity, { resolvedRoot, sources }] of grouped) {
      const targetDir = localScopeDirectory(memoryRoot, resolvedRoot);
      try {
        prepareLocalScopeDirectory(targetDir, resolvedRoot);
        this.mergeScopeDirsSync(sources, targetDir, resolvedRoot);
        this.mergedSubScopes.add(`${ownerRoot}\n${resolvedIdentity}`);
        mergedAny = true;
      } catch (e) {
        this.logger.warn('listScopes legacy repo sub-scope merge failed', {
          error: String(e),
        });
      }
    }
    return mergedAny;
  }

  private mergeScopeDirsSync(sources: readonly string[], storageDir: string, mergedInto: string): void {
    for (const dir of sources) {
      try {
        const merged = mergeLegacyShardsSync(dir, storageDir);
        fsSync.writeFileSync(
          path.join(dir, SUBSCOPE_MERGE_RECEIPT),
          `${JSON.stringify({ schemaVersion: 1, mergedInto, mergedAt: new Date().toISOString() })}\n`,
          'utf8',
        );
        const source = localMemoryPathIdentity(dir);
        for (const [key, entry] of this.stores) {
          if (!entry.localProject || localMemoryPathIdentity(entry.storageDir) !== source) continue;
          entry.retireMergedSource();
          this.stores.delete(key);
          entry.db.close();
        }
        this.logger.info('memory scope merged', { merged });
      } catch (e) {
        this.logger.warn('memory scope merge failed (source kept, will retry next launch)', {
          error: String(e),
        });
      }
    }
  }

  closeStoresUnder(directory: string): void {
    const locate = (dir: string) => {
      try { return localMemoryPathIdentity(fsSync.realpathSync.native(dir)); } catch { return localMemoryPathIdentity(path.resolve(dir)); }
    };
    const root = locate(directory);
    const inside = (storageDir: string) => {
      const relative = path.relative(root, locate(storageDir));
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    for (const [key, { storageDir, db }] of this.stores) {
      if (!inside(storageDir)) continue;
      db.close();
      this.stores.delete(key);
    }
    for (const db of this.openingStores.keys()) if (inside(path.dirname(db.name))) db.close();
  }

  hasStore(absWorkdir: string): boolean {
    return this.stores.has(localMemoryPathIdentity(absWorkdir));
  }

  async resetWorkdir(absWorkdir: string): Promise<{ removedCount: number }> {
    const store = await this.getStore(absWorkdir, { skipDisabledCheck: true, createIfMissing: false });
    if (!store) return { removedCount: 0 };
    const entry = this.stores.get(localMemoryPathIdentity(absWorkdir));
    if (entry?.localProject) assertLocalScopeDirectory(entry.storageDir, entry.scopeKey);
    return store.resetAll();
  }

  async resetDigests(): Promise<{ removedCount: number }> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const memoryRoot = path.join(this.resolvedBasePath!, MEMORY_SUBDIR);
    let total = 0;
    const activeDirs = new Set<string>();
    const storeSnapshot = [...this.stores.values()];
    for (const { scopeKey, storageDir, localProject, store } of storeSnapshot) {
      if (this.deps.isIndependentScope?.(scopeKey)) continue;
      this.assertScopeUnchanged(scopeAtEntry);
      if (localProject) assertLocalScopeDirectory(storageDir, scopeKey);
      activeDirs.add(localMemoryPathIdentity(storageDir));
      total += (await store.resetType('digest')).removedCount;
    }

    const fs = await import('node:fs/promises');
    this.assertScopeUnchanged(scopeAtEntry);
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(memoryRoot, { withFileTypes: true });
    } catch {
      this.assertScopeUnchanged(scopeAtEntry);
      return { removedCount: total };
    }
    if (!activeDirs.has(localMemoryPathIdentity(memoryRoot))) {
      total += await resetLegacyRootFiles(memoryRoot, entries, true, () => this.assertScopeUnchanged(scopeAtEntry));
    }
    for (const entry of entries) {
      if (entry.isFile()) continue;
      const dir = path.join(memoryRoot, entry.name);
      if (activeDirs.has(localMemoryPathIdentity(dir))) continue;
      let filenames: string[];
      try {
        if (!(await fs.stat(dir, { bigint: true })).isDirectory()) continue;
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

  async resetAll(assertWritable?: () => void): Promise<{ removedCount: number }> {
    this.ensureOwnerScope();
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    let total = 0;
    let revoked: { error: unknown } | null = null;
    const admitRemoval = () => {
      try {
        assertWritable?.();
      } catch (error) {
        revoked = { error };
        this.logger.warn('resetAll: writer revoked; remaining directories kept', { removedCount: total });
        throw error;
      }
    };
    this.resetInFlight += 1;
    try {
      this.closeResettableStores();
      const memoryRoot = path.join(this.resolvedBasePath!, MEMORY_SUBDIR);
      const fs = await import('node:fs/promises');
      this.assertScopeUnchanged(scopeAtEntry);
      const userDir = path.join(path.dirname(memoryRoot), USER_MEMORY_SUBDIR);
      try {
        if ((await fs.stat(userDir, { bigint: true })).isDirectory()) {
          this.assertScopeUnchanged(scopeAtEntry);
          admitRemoval();
          await fs.rm(userDir, { recursive: true, force: true });
          total += 1;
        }
      } catch (e) {
        if (revoked || (e instanceof MemoryError && e.code === 'not-ready')) throw e;
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          this.logger.warn('resetAll: failed to remove user memory dir', { error: String(e) });
        }
      }
      this.mergedSubScopes.clear();
      this.mergedAllSubScopesRoots.clear();
      let entries: fsSync.Dirent[] = [];
      try {
        entries = await fs.readdir(memoryRoot, { withFileTypes: true });
      } catch {
        this.assertScopeUnchanged(scopeAtEntry);
        return { removedCount: total };
      }
      total += await resetLegacyRootFiles(memoryRoot, entries, false, () => {
        this.assertScopeUnchanged(scopeAtEntry);
        admitRemoval();
      });
      for (const entry of entries) {
        if (entry.isFile()) continue;
        const dir = path.join(memoryRoot, entry.name);
        try {
          const stat = await fs.stat(dir, { bigint: true });
          if (!stat.isDirectory()) continue;
          const botOwned = await isLegacyBotMemoryDir(dir);
          this.assertScopeUnchanged(scopeAtEntry);
          if (botOwned) continue;
          admitRemoval();
          await fs.rm(dir, { recursive: true, force: true });
          total += 1;
        } catch (e) {
          if (revoked || (e instanceof MemoryError && e.code === 'not-ready')) throw e;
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

  async runReview(absWorkdir: string, options: { projectOnly?: boolean } = {}): Promise<{ suggestions: string }> {
    const scopeAtEntry = this.deps.ownerScopeKey?.() ?? null;
    const scopes = this.memoryScopesFor(absWorkdir);
    const records: Array<MemoryRecord & { scope: 'user' | 'project' }> = [];
    const targetScopes = options.projectOnly === true
      ? ([['project', scopes.project]] as const)
      : ([['user', scopes.user], ['project', scopes.project]] as const);
    for (const [scope, key] of targetScopes) {
      if (!key) continue;
      const store = await this.getStore(key, { createIfMissing: false });
      if (!store) continue;
      for (const record of await store.list()) records.push({ ...record, scope });
    }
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

    const entries = records
      .sort((a, b) => b.frontmatter.updatedAt.localeCompare(a.frontmatter.updatedAt))
      .map(r => `### ${r.filename} (scope: ${r.scope})\n- title: ${r.frontmatter.title}\n- description: ${r.frontmatter.description}\n- updatedAt: ${r.frontmatter.updatedAt}\n\n${r.body}`);
    const { count, summary } = buildReviewDump(entries);
    const prompt = [
      'You are reviewing a memory store for consistency.',
      'For each potential issue, classify as: contradiction / outdated / duplicate / fine.',
      'Output a concise plan (<= 200 words) listing which files to delete or merge and why.',
      '',
      `Memory dump (${count}/${records.length} entries):`,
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
