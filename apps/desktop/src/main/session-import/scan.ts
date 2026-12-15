import os from 'node:os';
import path from 'node:path';


import { isAntigravityPluginId } from '@cindy/maker-shared/branding';
import { effectiveSubscriptionSessionSharing } from '../../shared/subscriptionAccounts.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { readPluginEnginePools } from '../plugin-engine-accounts/store.js';
import { readSubscriptionSessionSharing } from '../subscription-accounts/store.js';
import { importExecution, importRuntime } from './sessionImportOwnership.js';

import { getCurrentDbClientSnapshot, getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import { defaultClassifyEnv, groupFor, hiddenCategoryFor, type ClassifyEnv } from './classify.js';
import { scanCandidateDirectories } from './scanCandidateDirectories.js';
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
  imported: Set<string>;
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
  sessions: Map<string, SourceSession>;
  imported: Set<string>;
}

let cached: ScanSnapshot | null = null;
let inFlight: { scope: string; force: boolean; promise: Promise<ScanSnapshot> } | null = null;

export function invalidateImportScan(): void {
  cached = null;
}

function disabledInboundSources(): Set<ImportSourceId> {
  const disabled = new Set<ImportSourceId>();
  try {
    if (readSubscriptionSessionSharing('openai').inbound === 'off') disabled.add('codex');
  } catch { }
  try {
    if (readSubscriptionSessionSharing('anthropic').inbound === 'off') disabled.add('claude');
  } catch { }
  try {
    for (const [engineKey, pool] of Object.entries(readPluginEnginePools())) {
      const split = engineKey.indexOf(':');
      const ghostId = split > 0 ? engineKey.slice(0, split) : engineKey;
      if (isAntigravityPluginId(ghostId) && effectiveSubscriptionSessionSharing(pool.sessionSharing).inbound === 'off') {
        disabled.add('antigravity');
      }
    }
  } catch { }
  return disabled;
}

function scope(includeDisabled = false): string {
  return JSON.stringify([
    activeOwnerScopeKey(),
    getCurrentDbClientUserId(),
    getCurrentDbClientSnapshot()?.clientEpoch,
    includeDisabled ? [] : [...disabledInboundSources()].sort(),
  ]);
}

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
  const db = importExecution.getStore()?.client ?? getDbClient();
  const dbEpoch = getCurrentDbClientSnapshot()?.clientEpoch ?? null;
  if (!historicalSdkCache || historicalSdkCache.scopeKey !== scopeKey || historicalSdkCache.dbEpoch !== dbEpoch) {
    historicalSdkCache = { scopeKey, dbEpoch, lastRowid: 0, bySession: new Map() };
  }
  return readExistingKeysFromDb(db, historicalSdkCache);
}

export function mergeScannedSessions(params: {
  settled: Array<{ adapter: { id: ImportSourceId; label: string }; result: { sessions: SourceSession[]; internalCount: number } | null; error: string | null }>;
  existing: ExistingKeyIndex;
  env: ClassifyEnv;
}): {
  result: ImportScanResult;
  sessions: Map<string, SourceSession>;
  imported: Set<string>;
} {
  const { settled, existing, env } = params;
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
    const group = groupFor(s.cwd, s.dialogue === true, env);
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
      missingDir: false,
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

async function runScan(scopeKey: string, force: boolean, includeDisabled: boolean): Promise<ScanSnapshot> {
  const startedAt = Date.now();
  const paths = importRuntime().scanPaths();
  const env = defaultClassifyEnv({ appDataDir: paths.appData, dialogueRoots: paths.dialogues });
  const ctx = { homeDir: paths.homeDir ?? os.homedir(), cindyUserDataDir: paths.userData };
  const disabled = includeDisabled ? new Set<ImportSourceId>() : disabledInboundSources();
  const adapters = (importExecution.getStore()?.sources ?? SOURCE_ADAPTERS)
    .filter((adapter) => !disabled.has(adapter.id));
  const [settled, existing] = await Promise.all([
    Promise.all(adapters.map(async (adapter) => {
      try {
        return { adapter, result: await adapter.list(ctx), error: null as string | null };
      } catch (err) {
        return { adapter, result: null, error: err instanceof Error ? err.message : String(err) };
      }
    })),
    readExistingKeys(scopeKey),
  ]);
  const { result, sessions, imported } = mergeScannedSessions({ settled, existing, env });
  await scanCandidateDirectories(result.candidates, env, force);
  log.info('session import scan complete', {
    ms: Date.now() - startedAt,
    candidates: result.candidates.length,
    hidden: result.hiddenCounts,
    errors: result.sourceErrors.map((e) => e.id),
  });
  return { scope: scopeKey, expiresAt: Date.now() + CACHE_TTL_MS, result, sessions, imported };
}

async function snapshot(force: boolean, includeDisabled = false): Promise<ScanSnapshot> {
  const s = scope(includeDisabled);
  importExecution.getStore()?.preSend();
  if (!force && cached && cached.scope === s && cached.expiresAt > Date.now()) return cached;
  if (inFlight?.scope === s) {
    const active = inFlight;
    const snapshotResult = await active.promise;
    if (force && !active.force && scope(includeDisabled) === s && snapshotResult.result.candidates.some(c => c.missingDir === null)) {
      return snapshot(true, includeDisabled);
    }
    if (s !== scope(includeDisabled)) throw Error('account changed during import scan');
    importExecution.getStore()?.preSend();
    return snapshotResult;
  }
  const promise = runScan(s, force, includeDisabled).then((snap) => {
    if (scope(includeDisabled) !== s) throw Error('account changed during import scan');
    importExecution.getStore()?.preSend();
    cached = snap;
    return snap;
  }).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { scope: s, force, promise };
  return promise;
}

export async function scanImportSources(force = false): Promise<ImportScanResult> {
  const owner = scope(false);
  const snap = await snapshot(force, false);
  if (scope(false) !== owner) throw Error('account changed during import scan');
  importExecution.getStore()?.preSend();
  return snap.result;
}

export async function resolveSourceSessions(
  keys: string[],
  options: { includeImported?: boolean } = {},
): Promise<Map<string, SourceSession>> {
  const includeDisabled = options.includeImported === true;
  const usable = (snap: ScanSnapshot, k: string) =>
    snap.sessions.has(k) && (options.includeImported === true || !snap.imported.has(k));
  let snap = await snapshot(false, includeDisabled);
  if (keys.some((k) => !usable(snap, k))) snap = await snapshot(true, includeDisabled);
  const out = new Map<string, SourceSession>();
  for (const k of keys) {
    const s = snap.sessions.get(k);
    if (s && usable(snap, k)) out.set(k, s);
  }
  return out;
}
