/**
 * 扫描服务：并行跑所有来源适配器，合并成界面候选。
 *
 * - 只读：不写数据库、不改任何来源文件；
 * - 单个来源失败只记在 sourceErrors，不影响其它来源；
 * - 已在 Cindy 里的（来源记录或同一原生编号的任务）只计数；
 * - Cindy 自己运行过的、临时目录里的，标记 hidden，由界面决定是否显示；
 * - 结果按账号缓存 30 秒，导入时按 key 取回含 locator 的完整来源记录。
 */

import os from 'node:os';
import path from 'node:path';

import { app } from 'electron';

import { getCurrentDbClientSnapshot, getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import { dialogueWorkspaceRoots } from '../localDb/dialogueWorkspace.js';
import { createLogger } from '../logger.js';
import { createWorktreeResolver, defaultClassifyEnv, groupFor, hiddenCategoryFor, type ClassifyEnv } from './classify.js';
import { SOURCE_ADAPTERS } from './sources/index.js';
import { isTimestampTitle } from './sources/common.js';
import type { ImportCandidate, ImportScanResult, ImportSourceId, SourceSession } from './types.js';

const log = createLogger('session-import-scan');
const CACHE_TTL_MS = 30_000;
const HISTORY_SLICE_ROWS = 100_000;
const GENERIC_NATIVE_TITLES = new Set(['Claude Code', 'Codex', 'Codex Session', 'Pi']);

export function candidateKey(source: ImportSourceId, id: string): string {
  return `${source}:${id}`;
}

export interface ExistingKeyIndex {
  /** 仍在 Cindy 里的来源键（未删除任务当前或历史使用过，以及有效 session_imports）：不再列出。 */
  imported: Set<string>;
  /** 已被用户删除的 Cindy 原生任务（非导入来源）的底层编号：归入 cindy 隐藏分类，不冒充外部任务回流。 */
  nativeDeleted: Set<string>;
}

export interface HistoricalSdkCacheState {
  scopeKey: string;
  dbEpoch: number | null;
  lastRowid: number;
  bySession: Map<string, Array<{ agentKind: string | null; sdkSessionId: string }>>;
}

interface ExistingKeysDb {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

let historicalSdkCache: HistoricalSdkCacheState | null = null;

/** 把一条 Cindy 任务或消息上的 (agentKind, sdkSessionId) 映射成所有可能碰撞的外部来源键。 */
export function sdkKeysFor(agentKind: string | null | undefined, sdkSessionId: string): string[] {
  const id = sdkSessionId.trim();
  if (!id) return [];
  if (agentKind === 'cc') return [`claude:${id}`];
  if (agentKind === 'codex') return [`codex:${id.toLowerCase()}`];
  if (agentKind === 'pi') {
    const out = [`pi:${id}`];
    if (id.endsWith('.jsonl')) {
      const base = path.basename(id, '.jsonl');
      const sep = base.lastIndexOf('_');
      if (sep >= 0 && sep + 1 < base.length) out.push(`pi:${base.slice(sep + 1)}`);
      else if (base) out.push(`pi:${base}`);
    }
    return out;
  }
  if (agentKind === 'acp') {
    return [`antigravity:${id}`, `deepseek:${id}`];
  }
  return [`claude:${id}`, `codex:${id.toLowerCase()}`, `antigravity:${id}`];
}

interface ScanSnapshot {
  scope: string;
  expiresAt: number;
  result: ImportScanResult;
  /** 本机全部来源记录，含已在 Cindy 里的（续做未完成的导入、旧版任务补历史、换文件夹都要读原记录）。 */
  sessions: Map<string, SourceSession>;
  /** 已在 Cindy 里的来源 key：不进候选，用户发起的导入也不再重复导入它们。 */
  imported: Set<string>;
}

let cached: ScanSnapshot | null = null;
let inFlight: { scope: string; promise: Promise<ScanSnapshot> } | null = null;

export function invalidateImportScan(): void {
  cached = null;
}

function scope(): string {
  return getCurrentDbClientUserId() ?? '__no-user__';
}

/**
 * 读取已在 Cindy 里的来源键：
 * 1. `session_imports`（未删除的导入任务）；
 * 2. `sessions.sdk_session_id`（覆盖 cc / codex / pi / acp）；
 * 3. `messages.agent_meta` 里的历史 `$.sdkSessionId`（按 rowid 增量切片缓存，解决切引擎或压缩换号后旧 ID 回流）；
 * 4. 已被删除的 Cindy 原生任务（非外部导入）归入 `nativeDeleted` → 默认按 `cindy` 隐藏。
 */
export async function readExistingKeysFromDb(
  db: ExistingKeysDb,
  cache: HistoricalSdkCacheState,
): Promise<ExistingKeyIndex> {
  const imported = new Set<string>();
  const nativeDeleted = new Set<string>();

  const importRecords = await db.query<{ sessionId: string; source: string; sourceSessionId: string; status: string }>(`
    SELECT i.session_id AS sessionId, i.source, i.source_session_id AS sourceSessionId, s.status AS status
    FROM session_imports i JOIN sessions s ON s.id = i.session_id
  `);
  const importedSessionIds = new Set<string>();
  for (const r of importRecords) {
    importedSessionIds.add(r.sessionId);
    if (r.status !== 'deleted') imported.add(`${r.source}:${r.sourceSessionId}`);
  }

  const sessionRows = await db.query<{
    id: string;
    agentKind: string | null;
    sdkSessionId: string | null;
    status: string;
  }>(`
    SELECT id, agent_kind AS agentKind, sdk_session_id AS sdkSessionId, status
    FROM sessions
  `);
  const sessionStatus = new Map<string, { status: string; agentKind: string | null; fromImport: boolean }>();
  const recordSdk = (sessionId: string, agentKind: string | null, sdkSessionId: string) => {
    const info = sessionStatus.get(sessionId);
    const keys = sdkKeysFor(agentKind ?? info?.agentKind, sdkSessionId);
    if (info?.status === 'deleted') {
      if (!info.fromImport) {
        for (const k of keys) nativeDeleted.add(k);
      }
      return;
    }
    for (const k of keys) imported.add(k);
  };

  for (const r of sessionRows) {
    sessionStatus.set(r.id, {
      status: r.status,
      agentKind: r.agentKind,
      fromImport: importedSessionIds.has(r.id),
    });
  }
  for (const r of sessionRows) {
    if (r.sdkSessionId) recordSdk(r.id, r.agentKind, r.sdkSessionId);
  }

  // 增量分片扫 messages.agent_meta 里的历史 sdkSessionId，避免在大库上一次性阻塞 DB worker。
  try {
    const maxRows = await db.query<{ maxRowid: number }>('SELECT COALESCE(MAX(rowid), 0) AS maxRowid FROM messages');
    const maxRowid = Number(maxRows[0]?.maxRowid ?? 0);
    if (maxRowid < cache.lastRowid) {
      cache.lastRowid = 0;
      cache.bySession.clear();
    }
    for (let lo = cache.lastRowid; lo < maxRowid; lo += HISTORY_SLICE_ROWS) {
      const hi = Math.min(lo + HISTORY_SLICE_ROWS, maxRowid);
      const rows = await db.query<{ sessionId: string; agentKind: string | null; sdkSessionId: string | null }>(`
        SELECT DISTINCT
          session_id AS sessionId,
          agent_kind AS agentKind,
          json_extract(agent_meta, '$.sdkSessionId') AS sdkSessionId
        FROM messages
        WHERE rowid > ? AND rowid <= ?
          AND agent_meta IS NOT NULL
          AND instr(agent_meta, 'sdkSessionId') > 0
          AND json_valid(agent_meta) = 1
      `, [lo, hi]);
      for (const row of rows) {
        if (!row.sdkSessionId) continue;
        let list = cache.bySession.get(row.sessionId);
        if (!list) {
          list = [];
          cache.bySession.set(row.sessionId, list);
        }
        if (!list.some((item) => item.agentKind === row.agentKind && item.sdkSessionId === row.sdkSessionId)) {
          list.push({ agentKind: row.agentKind, sdkSessionId: row.sdkSessionId });
        }
      }
      cache.lastRowid = hi;
    }
  } catch (err) {
    log.debug('historical sdkSessionId scan skipped', { error: err instanceof Error ? err.message : String(err) });
  }

  for (const [sessionId, entries] of cache.bySession) {
    if (!sessionStatus.has(sessionId)) continue;
    for (const entry of entries) recordSdk(sessionId, entry.agentKind, entry.sdkSessionId);
  }

  return { imported, nativeDeleted };
}

async function readExistingKeys(scopeKey: string): Promise<ExistingKeyIndex> {
  const db = getDbClient();
  const dbEpoch = getCurrentDbClientSnapshot()?.clientEpoch ?? null;
  if (!historicalSdkCache || historicalSdkCache.scopeKey !== scopeKey || historicalSdkCache.dbEpoch !== dbEpoch) {
    historicalSdkCache = { scopeKey, dbEpoch, lastRowid: 0, bySession: new Map() };
  }
  return readExistingKeysFromDb(db, historicalSdkCache);
}

function classifyEnv(): ClassifyEnv {
  let appData: string | null = null;
  try {
    appData = app.getPath('appData');
  } catch {
    appData = null;
  }
  return defaultClassifyEnv({ appDataDir: appData, dialogueRoots: dialogueWorkspaceRoots() });
}

/**
 * 合并各适配器扫描结果：
 * 1. 先写入独立原生来源，再处理编排外壳（带 underlyingNativeKey）；
 * 2. 外壳指向的底层原生任务若已在 Cindy 或已由原生适配器扫出，自动跨源去重（绝不重复列出），
 *    并在原生仅剩占位标题时借用外壳更清晰的标题。
 */
export function mergeScannedSessions(params: {
  settled: Array<{ adapter: { id: ImportSourceId; label: string }; result: { sessions: SourceSession[]; internalCount: number } | null; error: string | null }>;
  existing: ExistingKeyIndex;
  env: ClassifyEnv;
  resolveWorktree: (cwd: string) => string | null;
}): {
  result: ImportScanResult;
  sessions: Map<string, SourceSession>;
  imported: Set<string>;
} {
  const { settled, existing, env, resolveWorktree } = params;
  const imported = new Set(existing.imported);
  const sessions = new Map<string, SourceSession>();
  const candidatesByKey = new Map<string, ImportCandidate>();
  const hiddenCounts = { cindy: 0, temp: 0, internal: 0, imported: 0 };
  const sourceCounts = new Map<ImportSourceId, number>();
  const sourceErrors: ImportScanResult['sourceErrors'] = [];
  const wrappers: SourceSession[] = [];

  const registerCandidate = (s: SourceSession, key: string) => {
    sessions.set(key, s);
    if (imported.has(key)) {
      hiddenCounts.imported += 1;
      return;
    }
    const isDeletedCindyNative = existing.nativeDeleted.has(key);
    const hidden = s.ranByCindy || isDeletedCindyNative ? 'cindy' : hiddenCategoryFor(s.cwd, env);
    if (hidden) hiddenCounts[hidden] += 1;
    const group = groupFor(s.cwd, s.dialogue === true, env, resolveWorktree);
    const candidate: ImportCandidate = {
      key,
      source: s.source,
      id: s.sourceSessionId,
      title: s.title,
      cwd: s.cwd,
      ...group,
      updatedAt: s.updatedAt,
      archived: s.archived,
      sizeBytes: s.sizeBytes,
      missingDir: !!s.cwd && !group.dialogue && !env.exists(s.cwd),
      hidden,
      unsupportedVersion: s.unsupportedVersion ?? null,
    };
    candidatesByKey.set(key, candidate);
    sourceCounts.set(s.source, (sourceCounts.get(s.source) ?? 0) + 1);
  };

  for (const { adapter, result, error } of settled) {
    if (error || !result) {
      sourceErrors.push({ id: adapter.id, message: error ?? 'unknown error' });
      continue;
    }
    hiddenCounts.internal += result.internalCount;
    for (const s of result.sessions) {
      if (s.underlyingNativeKey) wrappers.push(s);
    }
  }

  for (const source of wrappers) {
    if (existing.imported.has(candidateKey(source.source, source.sourceSessionId)) && source.underlyingNativeKey) {
      imported.add(source.underlyingNativeKey);
    }
  }
  for (const { result, error } of settled) {
    if (error || !result) continue;
    for (const source of result.sessions) {
      if (!source.underlyingNativeKey) registerCandidate(source, candidateKey(source.source, source.sourceSessionId));
    }
  }

  const fallbackWrappers = new Map<string, SourceSession>();
  for (const s of wrappers) {
    const key = candidateKey(s.source, s.sourceSessionId);
    const nativeKey = s.underlyingNativeKey!;
    if (imported.has(key) || imported.has(nativeKey)) {
      sessions.set(key, s);
      imported.add(key);
      hiddenCounts.imported += 1;
      continue;
    }
    const nativeCandidate = candidatesByKey.get(nativeKey);
    if (nativeCandidate) {
      // 底层原生记录已扫出：保留原生项（具备原样续做能力），仅在原生标题为占位名或纯时间戳时借用外壳标题。
      if (s.title && (GENERIC_NATIVE_TITLES.has(nativeCandidate.title) || isTimestampTitle(nativeCandidate.title))) {
        nativeCandidate.title = s.title;
        const nativeSession = sessions.get(nativeKey);
        if (nativeSession) nativeSession.title = s.title;
      }
      continue;
    }
    if (s.unsupportedVersion === 'metadata-only') continue;
    const candidate = existing.nativeDeleted.has(nativeKey) ? { ...s, ranByCindy: true } : s;
    const previous = fallbackWrappers.get(nativeKey);
    if (!previous || (previous.unsupportedVersion && !candidate.unsupportedVersion)) {
      fallbackWrappers.set(nativeKey, candidate);
    }
  }
  for (const source of fallbackWrappers.values()) {
    registerCandidate(source, candidateKey(source.source, source.sourceSessionId));
  }

  const candidates = [...candidatesByKey.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const adapterMeta = new Map(settled.map((s) => [s.adapter.id, s.adapter.label]));
  const result: ImportScanResult = {
    candidates,
    hiddenCounts,
    sources: [...sourceCounts.entries()]
      .filter(([, count]) => count > 0)
      .map(([id, count]) => ({ id, label: adapterMeta.get(id) ?? id, count })),
    sourceErrors,
    scannedAt: Date.now(),
  };
  return { result, sessions, imported };
}

async function runScan(scopeKey: string): Promise<ScanSnapshot> {
  const startedAt = Date.now();
  const env = classifyEnv();
  const resolveWorktree = createWorktreeResolver(env);
  const ctx = { homeDir: os.homedir(), cindyUserDataDir: safeUserData() };
  const [settled, existing] = await Promise.all([
    Promise.all(SOURCE_ADAPTERS.map(async (adapter) => {
      try {
        return { adapter, result: await adapter.list(ctx), error: null as string | null };
      } catch (err) {
        return { adapter, result: null, error: err instanceof Error ? err.message : String(err) };
      }
    })),
    readExistingKeys(scopeKey),
  ]);
  const { result, sessions, imported } = mergeScannedSessions({ settled, existing, env, resolveWorktree });
  log.info('session import scan complete', {
    ms: Date.now() - startedAt,
    candidates: result.candidates.length,
    hidden: result.hiddenCounts,
    errors: result.sourceErrors.map((e) => e.id),
  });
  return { scope: scopeKey, expiresAt: Date.now() + CACHE_TTL_MS, result, sessions, imported };
}

function safeUserData(): string | null {
  try {
    return app.getPath('userData');
  } catch {
    return null;
  }
}

async function snapshot(force: boolean): Promise<ScanSnapshot> {
  const s = scope();
  if (!force && cached && cached.scope === s && cached.expiresAt > Date.now()) return cached;
  if (inFlight && inFlight.scope === s) return inFlight.promise;
  const promise = runScan(s).then((snap) => {
    if (scope() === s) cached = snap;
    return snap;
  }).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { scope: s, promise };
  return promise;
}

export async function scanImportSources(force = false): Promise<ImportScanResult> {
  return (await snapshot(force)).result;
}

/**
 * 按 key 取回来源记录；缓存过期则重新扫描一次。用户发起的新导入（默认）不返回已在 Cindy 里的记录；
 * 续做中断的导入、旧版任务补历史与换文件夹传 includeImported 读取已登记来源的原记录。
 */
export async function resolveSourceSessions(
  keys: string[],
  options: { includeImported?: boolean } = {},
): Promise<Map<string, SourceSession>> {
  const usable = (snap: ScanSnapshot, k: string) =>
    snap.sessions.has(k) && (options.includeImported === true || !snap.imported.has(k));
  let snap = await snapshot(false);
  if (keys.some((k) => !usable(snap, k))) snap = await snapshot(true);
  const out = new Map<string, SourceSession>();
  for (const k of keys) {
    const s = snap.sessions.get(k);
    if (s && usable(snap, k)) out.set(k, s);
  }
  return out;
}
