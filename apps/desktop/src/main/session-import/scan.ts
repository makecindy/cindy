import os from 'node:os';
import path from 'node:path';


import { activeOwnerScopeKey } from '../appSessionState.js';
import { importExecution, importRuntime } from './sessionImportOwnership.js';

import { getCurrentDbClientSnapshot, getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { defaultClassifyEnv, groupFor, hiddenCategoryFor, isManagedDialogueRootPath, isOwnEditionDialoguePath, isPeerEditionDialoguePath, type ClassifyEnv } from './classify.js';
import { scanDeadline, waitUntil } from './directoryProbe.js';
import { peerEditionUserDataDirs } from './peerEditions.js';
import { directoryKey, scanCandidateDirectories } from './scanCandidateDirectories.js';
import { SOURCE_ADAPTERS } from './sources/index.js';
import { isTimestampTitle } from './sources/common.js';
import type { ImportCandidate, ImportScanResult, ImportSourceId, SourceSession } from './types.js';

const log = createLogger('session-import-scan');
const CACHE_TTL_MS = 30_000;
const RESCAN_REPLY_MS = 25_000;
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
  const pluginEngineKeys = SOURCE_ADAPTERS.filter(adapter => adapter.preferredPluginEngine).map(adapter => candidateKey(adapter.id, id));
  if (agentKind === 'acp') return pluginEngineKeys;
  return [`claude:${id}`, `codex:${id.toLowerCase()}`, ...pluginEngineKeys];
}

interface ScanSnapshot {
  scope: string;
  expiresAt: number;
  result: ImportScanResult;
  sessions: Map<string, SourceSession>;
  imported: Set<string>;
  listedAt: number;
  generation: number;
  decodedProjects: Map<string, string>;
}

let cached: ScanSnapshot | null = null;
let cacheGeneration = 0;
let inFlight: { scope: string; force: boolean; recheckOf?: ScanSnapshot; promise: Promise<ScanSnapshot> } | null = null;

export function invalidateImportScan(): void {
  cached = null;
  cacheGeneration += 1;
}

function scope(): string {
  return JSON.stringify([activeOwnerScopeKey(), getCurrentDbClientUserId(), getCurrentDbClientSnapshot()?.clientEpoch]);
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
    WHERE i.source != 'shared'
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

  const classifySession = (scanned: SourceSession) => {
    const normalizedCwd = normalizeWorkingDirForStorage(scanned.cwd);
    const peerDialogue = !!normalizedCwd && isPeerEditionDialoguePath(normalizedCwd, env);
    const cindyDialogue = peerDialogue
      || (!!normalizedCwd && isOwnEditionDialoguePath(normalizedCwd, env))
      || (!!normalizedCwd && isManagedDialogueRootPath(normalizedCwd, env));
    const group = groupFor(normalizedCwd, scanned.dialogue === true || cindyDialogue, env);
    const session = group.dialogue && scanned.dialogue !== true ? { ...scanned, dialogue: true } : scanned;
    return { session, peerDialogue, group };
  };

  const registerCandidate = (scanned: SourceSession, key: string) => {
    const { session: s, peerDialogue, group } = classifySession(scanned);
    sessions.set(key, s);
    if (imported.has(key)) {
      hiddenCounts.imported += 1;
      return;
    }
    const isDeletedCindyNative = existing.nativeDeleted.has(key);
    const sharedClaudeDialogue = s.source === 'claude' && peerDialogue;
    const ranByThisEdition = s.ranByCindy === true && s.peerEdition !== true && !sharedClaudeDialogue;
    const hidden = ranByThisEdition || isDeletedCindyNative ? 'cindy' : hiddenCategoryFor(s.cwd, env);
    if (hidden) hiddenCounts[hidden] += 1;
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
      missingDir: s.cwd && !group.dialogue ? null : false,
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
      sessions.set(key, classifySession(s).session);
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

function scanEnvironment() {
  const paths = importRuntime().scanPaths();
  const peerDirs = peerEditionUserDataDirs(paths.userData);
  const env = defaultClassifyEnv({ appDataDir: paths.appData, dialogueRoots: paths.dialogues, peerEditionDirs: peerDirs, ownEditionDir: paths.userData });
  return { paths, peerDirs, env };
}

async function runScan(scopeKey: string, force: boolean, deadline: number, previous?: ScanSnapshot): Promise<ScanSnapshot> {
  const startedAt = Date.now();
  const listedAt = performance.now();
  const generation = cacheGeneration;
  const decodedProjects = new Map(previous?.decodedProjects);
  const { paths, peerDirs, env } = scanEnvironment();
  const ctx = {
    homeDir: paths.homeDir ?? os.homedir(), cindyUserDataDir: paths.userData, peerEditionUserDataDirs: peerDirs,
    probeDeadline: deadline, decodedProjects,
  };
  const [settled, existing] = await Promise.all([
    Promise.all((importExecution.getStore()?.sources ?? (paths.readsHostHistory === false ? [] : SOURCE_ADAPTERS)).map(async (adapter) => {
      try {
        return { adapter, result: await adapter.list(ctx), error: null as string | null };
      } catch (err) {
        return { adapter, result: null, error: err instanceof Error ? err.message : String(err) };
      }
    })),
    readExistingKeys(scopeKey),
  ]);
  const { result, sessions, imported } = mergeScannedSessions({ settled, existing, env });
  const checked = new Map<string, ImportCandidate>();
  for (const candidate of previous?.result.candidates ?? []) {
    if (candidate.cwd && !candidate.dialogue) checked.set(directoryKey(candidate.cwd, env), candidate);
  }
  for (const candidate of result.candidates) {
    const before = candidate.cwd && !candidate.dialogue ? checked.get(directoryKey(candidate.cwd, env)) : undefined;
    if (!before) continue;
    const { missingDir, groupKey, groupName, groupPath } = before;
    Object.assign(candidate, { missingDir, groupKey, groupName, groupPath });
  }
  await scanCandidateDirectories(result.candidates, env, force, deadline);
  log.info('session import scan complete', {
    ms: Date.now() - startedAt,
    candidates: result.candidates.length,
    hidden: result.hiddenCounts,
    errors: result.sourceErrors.map((e) => e.id),
  });
  return { scope: scopeKey, expiresAt: Date.now() + CACHE_TTL_MS, result, sessions, imported, listedAt, generation, decodedProjects };
}

function publish(s: string, force: boolean, work: Promise<ScanSnapshot>, recheckOf?: ScanSnapshot): Promise<ScanSnapshot> {
  const promise = work.then((snap) => {
    if (scope() !== s) throw Error('account changed during import scan');
    importExecution.getStore()?.preSend();
    if (snap.generation === cacheGeneration) cached = snap;
    return snap;
  }).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { scope: s, force, recheckOf, promise };
  return promise;
}

async function recheckDirectories(snap: ScanSnapshot, deadline: number): Promise<ScanSnapshot> {
  const candidates = snap.result.candidates.map(candidate => ({ ...candidate }));
  await scanCandidateDirectories(candidates, scanEnvironment().env, true, deadline);
  return { ...snap, expiresAt: Date.now() + CACHE_TTL_MS, result: { ...snap.result, candidates } };
}

async function snapshot(force: boolean, deadline: number, previous?: ScanSnapshot): Promise<ScanSnapshot> {
  const s = scope();
  importExecution.getStore()?.preSend();
  if (!force && cached && cached.scope === s && cached.expiresAt > Date.now()) return cached;
  if (inFlight?.scope !== s) return publish(s, force, runScan(s, force, deadline, previous));
  const active = inFlight;
  const joined = await active.promise;
  if (s !== scope()) throw Error('account changed during import scan');
  importExecution.getStore()?.preSend();
  if (performance.now() >= deadline) return joined;
  if (previous && joined.listedAt <= previous.listedAt) return snapshot(force, deadline, joined);
  if (!force || active.force || joined.result.candidates.every(c => c.missingDir !== null)) return joined;
  if (inFlight?.scope === s) return inFlight.recheckOf === joined ? inFlight.promise : joined;
  return publish(s, true, recheckDirectories(joined, deadline), joined);
}

export async function scanImportSources(force = false): Promise<ImportScanResult> {
  const owner = scope();
  const snap = await snapshot(force, scanDeadline());
  if (scope() !== owner) throw Error('account changed during import scan');
  importExecution.getStore()?.preSend();
  return snap.result;
}

export async function resolveSourceSessions(
  keys: string[],
  options: { includeImported?: boolean } = {},
): Promise<Map<string, SourceSession>> {
  const usable = (snap: ScanSnapshot, k: string) =>
    snap.sessions.has(k) && (options.includeImported === true || !snap.imported.has(k));
  const replyBy = performance.now() + RESCAN_REPLY_MS;
  const deadline = scanDeadline();
  const first = await snapshot(false, deadline);
  let latest = first;
  if (performance.now() < deadline && keys.some((k) => !usable(first, k))) {
    const rescan = snapshot(true, deadline, first);
    latest = await waitUntil(importExecution.getStore()?.track(rescan) ?? rescan, replyBy) ?? first;
  }
  const out = new Map<string, SourceSession>();
  for (const k of keys) {
    const session = latest.sessions.get(k) ?? first.sessions.get(k);
    const imported = latest.imported.has(k) || latest.imported.has(session?.underlyingNativeKey ?? k);
    if (session && (options.includeImported === true || !imported)) out.set(k, session);
  }
  return out;
}
