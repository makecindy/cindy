import { addAbortListener } from 'node:events';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type Database from 'better-sqlite3';
import { brandUserDataDirName } from '@cindy/maker-shared/brand-identity';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';

import type { DbClient } from '../localDb/client/DbClient.js';
import { getCurrentDbClientSnapshot, getDbClient, type CurrentDbClientSnapshot } from '../localDb/client/current.js';

import { carryForwardSkillUsageSources } from '../localDb/skillUsageCarryForward.js';
import { piSessionRoots } from '../session-import/piSessionRoots.js';
import { acpSourcePath, analyzeAcpSession, listRecentAcpSessions, type UsageRowReader } from './usageAcpSessions';
import {
  analyzeSkillUsageTranscript,
  createSkillUsageTranscriptAnalyzer,
  hashSkillContent,
  parseFrontmatterName,
  type SkillUsageAgentKind,
  type SkillUsageAnalysisResult,
} from './usageAnalyzer';
import {
  carryForwardSkillUsageSourcesWithClient,
  deleteSkillUsageRecordsBefore,
  deleteSkillUsageRecordsBeforeWithClient,
  getSkillUsageDiagnosisContextFromClient,
  getSkillUsageDiagnosisContextFromDb,
  getSkillUsageSummaryFromClient,
  getSkillUsageSummaryFromDb,
  listSkillUsageSourcesWithRecentExposures,
  listSkillUsageSourcesWithRecentExposuresFromClient,
  markSkillUsageSourceFailed,
  markSkillUsageSourceFailedWithClient,
  persistSkillUsageAnalysis,
  persistSkillUsageAnalysisWithClient,
  promoteSkillUsageAnalyzerVersionWithClient,
  type SkillUsageDiagnosisContext,
  type SkillUsageRecentSourceRecord,
  type SkillUsageSummary,
} from './usageStore';
import { recentWindowStartMs } from './usageWindow';

export interface TranscriptSource {
  agentKind: SkillUsageAgentKind;
  rawFilePath: string;
  sessionId: string;
  sdkSessionId: string;
  mtimeMs: number;
  sizeBytes: number;
  parentSessionId?: string;
}

export interface TranscriptDiscoveryOptions {
  homeDir?: string;
  appDataDir?: string;
  userDataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  maxSourcesPerRefresh?: number;
  maxDiscoveredTranscriptFiles?: number;
  nowMs?: number;
  statSource?: StatSource;
}

export interface SkillUsageRefreshOptions extends TranscriptDiscoveryOptions {
  canWrite?: () => boolean;
  signal?: AbortSignal;
  readTranscriptFile?: (file: string, signal?: AbortSignal) => Promise<string>;
}

interface TranscriptDiscoveryContext {
  homeDir: string;
  appDataDir: string;
  userDataDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

type StatSource = (file: string) => Promise<SourceStat | 'missing' | null>;

interface SourceStat {
  mtimeMs: number;
  sizeBytes: number;
}

interface TranscriptFileCollection {
  files: string[];
  hadIncompleteDiscovery: boolean;
}

interface JsonlFileCollectionOptions {
  maxFiles?: number;
}

interface CachedSourceStat {
  analyzerVersion: string;
  mtimeMs: number;
  sizeBytes: number;
  status: string;
}

type SkillUsageDatabase = Database.Database | DbClient;

export interface SkillUsageSummaryResult {
  success: true;
  summary: SkillUsageSummary;
  refreshing: boolean;
}

export interface SkillUsageDiagnosisContextResult {
  success: true;
  context: SkillUsageDiagnosisContext;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MAX_SOURCES_PER_REFRESH = 1_000;
const MAX_DISCOVERED_TRANSCRIPT_FILES = 100_000;
const TRANSCRIPT_STAT_CONCURRENCY = 32;
const ANALYZER_VERSION_META_KEY = 'skill_usage_analyzer_version';
const MIN_BACKGROUND_REFRESH_INTERVAL_MS = 15_000;
const ANALYZER_VERSION = '8';
interface SkillUsageRefreshState {
  promise: Promise<void> | null;
  lastBackgroundRefreshFinishedAt: number;
  completedAt: number | null;
}
const refreshStateByDatabase = new WeakMap<object, SkillUsageRefreshState>();
let activeRefreshCount = 0;

export async function getLocalSkillUsageSummary(params: {
  skillName: string;
  currentSkillContent?: string | null;
  builtIn?: boolean;
  db?: Database.Database;
  client?: DbClient;
}): Promise<SkillUsageSummaryResult> {
  const currentDocumentHash = params.currentSkillContent
    ? hashSkillContent(params.currentSkillContent)
    : null;
  const skillAliases = skillUsageAliases(params.skillName, params.currentSkillContent, params.builtIn);
  const database = params.db ?? params.client ?? getDbClient();
  const analyzerVersion = await readActiveAnalyzerVersion(database);
  return {
    success: true,
    summary: isRawDatabase(database)
      ? getSkillUsageSummaryFromDb(database, {
          skillName: params.skillName,
          skillAliases,
          currentDocumentHash,
          currentDocumentContent: params.currentSkillContent ?? null,
          analyzerVersion,
        })
      : await getSkillUsageSummaryFromClient(database, {
          skillName: params.skillName,
          skillAliases,
          currentDocumentHash,
          currentDocumentContent: params.currentSkillContent ?? null,
          analyzerVersion,
        }),
    refreshing: isLocalSkillUsageAnalyticsRefreshing(database),
  };
}

function skillUsageAliases(
  skillName: string,
  content: string | null | undefined,
  builtIn?: boolean,
): string[] {
  const aliases = new Set<string>();
  const declared = content ? parseFrontmatterName(content.trimStart()) : null;
  if (declared) aliases.add(declared);
  if (builtIn) {
    for (const candidate of [skillName, ...(declared ? [declared] : [])]) {
      const baseName = candidate.startsWith('cindy:') ? candidate.slice('cindy:'.length) : candidate;
      if (!baseName) continue;
      aliases.add(baseName);
      aliases.add(`cindy:${baseName}`);
    }
  }
  return [...aliases];
}

export async function getLocalSkillUsageDiagnosisContext(params: {
  skillName: string;
  currentSkillContent?: string | null;
  skillPath?: string | null;
  builtIn?: boolean;
  db?: Database.Database;
  client?: DbClient;
  readOnly?: boolean;
}): Promise<SkillUsageDiagnosisContextResult> {
  const currentDocumentHash = params.currentSkillContent
    ? hashSkillContent(params.currentSkillContent)
    : null;
  const skillAliases = skillUsageAliases(params.skillName, params.currentSkillContent, params.builtIn);
  const database = params.db ?? params.client ?? getDbClient();
  if (!params.readOnly) await refreshLocalSkillUsageAnalytics(database);
  const analyzerVersion = await readActiveAnalyzerVersion(database);
  return {
    success: true,
    context: isRawDatabase(database)
      ? getSkillUsageDiagnosisContextFromDb(database, {
          skillName: params.skillName,
          skillAliases,
          currentDocumentHash,
          currentDocumentContent: params.currentSkillContent ?? null,
          analyzerVersion,
          skillPath: params.skillPath ?? null,
        })
      : await getSkillUsageDiagnosisContextFromClient(database, {
          skillName: params.skillName,
          skillAliases,
          currentDocumentHash,
          currentDocumentContent: params.currentSkillContent ?? null,
          analyzerVersion,
          skillPath: params.skillPath ?? null,
        }),
  };
}

export function isLocalSkillUsageAnalyticsRefreshing(database?: SkillUsageDatabase): boolean {
  return database
    ? getRefreshState(database).promise !== null
    : activeRefreshCount > 0;
}

export function localSkillUsageCompletedAt(database: SkillUsageDatabase): number | null {
  return getRefreshState(database).completedAt;
}

export function requestLocalSkillUsageAnalyticsRefresh(
  database: SkillUsageDatabase = getDbClient(),
  options: SkillUsageRefreshOptions = {},
): Promise<void> | null {
  const state = getRefreshState(database);
  if (state.promise) return state.promise;
  const now = Date.now();
  if (now - state.lastBackgroundRefreshFinishedAt < MIN_BACKGROUND_REFRESH_INTERVAL_MS) return null;
  return startLocalSkillUsageAnalyticsRefresh(database, options);
}

export function refreshLocalSkillUsageAnalytics(
  database: SkillUsageDatabase = getDbClient(),
  options: SkillUsageRefreshOptions = {},
): Promise<void> {
  return startLocalSkillUsageAnalyticsRefresh(database, options);
}

function startLocalSkillUsageAnalyticsRefresh(
  database: SkillUsageDatabase,
  options: SkillUsageRefreshOptions = {},
): Promise<void> {
  const state = getRefreshState(database);
  if (!state.promise) {
    activeRefreshCount += 1;
    state.promise = runLocalSkillUsageAnalyticsRefresh(database, options).then(completed => {
      if (completed) state.lastBackgroundRefreshFinishedAt = Date.now();
    }, error => {
      if (!options.signal?.aborted) {
        state.lastBackgroundRefreshFinishedAt = Date.now();
        throw error;
      }
    }).finally(() => {
      state.promise = null;
      activeRefreshCount -= 1;
    });
  }
  return state.promise;
}

function getRefreshState(database: SkillUsageDatabase): SkillUsageRefreshState {
  const existing = refreshStateByDatabase.get(database);
  if (existing) return existing;
  const state: SkillUsageRefreshState = {
    promise: null,
    lastBackgroundRefreshFinishedAt: 0,
    completedAt: null,
  };
  refreshStateByDatabase.set(database, state);
  return state;
}

async function readWhileRefreshing<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  let abort: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = addAbortListener(signal, () => reject(signal.reason));
  });
  try {
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read();
    });
    return await Promise.race([pending, cancelled]);
  } finally {
    abort?.[Symbol.dispose]();
  }
}

async function analyzeSkillUsageTranscriptFromFile(
  source: TranscriptSource,
  signal?: AbortSignal,
): Promise<SkillUsageAnalysisResult> {
  signal?.throwIfAborted();
  const analyzer = createSkillUsageTranscriptAnalyzer({
    agentKind: source.agentKind,
    sessionId: source.sessionId,
    sdkSessionId: source.sdkSessionId,
    rawFilePath: source.rawFilePath,
  });
  const stream = createReadStream(source.rawFilePath, { encoding: 'utf-8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const abort = signal
    ? addAbortListener(signal, () => {
        lines.close();
        stream.destroy();
      })
    : undefined;
  try {
    for await (const line of lines) {
      signal?.throwIfAborted();
      analyzer.pushLine(line);
    }
    signal?.throwIfAborted();
    return analyzer.finish();
  } finally {
    abort?.[Symbol.dispose]();
    lines.close();
    stream.destroy();
  }
}

async function analyzeAcpSource(
  database: SkillUsageDatabase,
  source: TranscriptSource,
  recentSince: number,
  signal?: AbortSignal,
): Promise<SkillUsageAnalysisResult> {
  const analyzer = createSkillUsageTranscriptAnalyzer(source);
  const read: UsageRowReader = (sql, params) => {
    signal?.throwIfAborted();
    return readRows(database, sql, params);
  };
  await analyzeAcpSession(read, analyzer, source.sessionId, recentSince);
  return analyzer.finish();
}

async function discoverAcpSources(
  database: SkillUsageDatabase,
  transcripts: readonly TranscriptSource[],
  recentSince: number,
): Promise<TranscriptSource[]> {
  const nativeSessionIds = new Set(transcripts.map((source) => source.sdkSessionId));
  const sessions = await listRecentAcpSessions((sql, params) => readRows(database, sql, params), recentSince);
  return sessions
    .filter(({ sdkSessionId }) => !sdkSessionId || !nativeSessionIds.has(sdkSessionId))
    .map(({ sessionId, sdkSessionId, mtimeMs, sizeBytes }) => ({
      agentKind: 'acp',
      rawFilePath: acpSourcePath(sessionId),
      sessionId,
      sdkSessionId: sdkSessionId || sessionId,
      mtimeMs,
      sizeBytes,
    }));
}

async function onlyOwnSubagentRuns(
  database: SkillUsageDatabase,
  sources: TranscriptSource[],
): Promise<TranscriptSource[]> {
  const parentIds = new Set(sources.flatMap(({ parentSessionId }) => parentSessionId ?? []));
  if (parentIds.size === 0) return sources;
  const rows = await readRows<{ id: string }>(database, `
    SELECT id FROM sessions WHERE id IN (SELECT CAST(value AS TEXT) FROM json_each(?))
  `, [JSON.stringify([...parentIds])]);
  const ownIds = new Set(rows.map(({ id }) => id));
  return sources.filter(({ parentSessionId }) => !parentSessionId || ownIds.has(parentSessionId));
}

async function readRows<T>(database: SkillUsageDatabase, sql: string, params: unknown[]): Promise<T[]> {
  return isRawDatabase(database)
    ? database.prepare(sql).all(...params) as T[]
    : database.query<T>(sql, params);
}

async function runLocalSkillUsageAnalyticsRefresh(
  database: SkillUsageDatabase,
  options: SkillUsageRefreshOptions = {},
): Promise<boolean> {
  const snapshot = captureRefreshSnapshot(database);
  const { signal } = options;
  const canWrite = () => !signal?.aborted && isRefreshDatabaseStable(snapshot) && (options.canWrite?.() ?? true);
  if (!canWrite()) return false;
  const activeBeforeRefresh = await readWhileRefreshing(() => readActiveAnalyzerVersion(database), signal);
  if (!canWrite()) return false;
  let versionInitialized = false;
  async function initializeVersion() {
    if (versionInitialized || !canWrite()) return;
    await ensureActiveAnalyzerVersionMeta(database, activeBeforeRefresh);
    versionInitialized = true;
  }
  const nowMs = options.nowMs ?? Date.now();
  const recentSince = recentWindowStartMs(nowMs);
  const platform = options.platform ?? process.platform;
  const discovery = await readWhileRefreshing(() => discoverTranscriptSourcesForRefresh({ ...options, nowMs }), signal);
  const transcripts = await readWhileRefreshing(() => onlyOwnSubagentRuns(database, discovery.sources), signal);
  const acpSources = await readWhileRefreshing(() => discoverAcpSources(database, transcripts, recentSince), signal);
  const cachedRecent = await readWhileRefreshing(() => statCachedRecentSources(
    database,
    activeBeforeRefresh,
    recentSince,
    options.statSource ?? statSource,
  ), signal);
  if (!canWrite()) return false;
  const readTranscriptFile = options.readTranscriptFile;
  const sourceBatchSize = Math.max(1, options.maxSourcesPerRefresh ?? MAX_SOURCES_PER_REFRESH);
  const sources = mergeTranscriptSources([...transcripts, ...acpSources], cachedRecent.sources, platform);
  const cachedSourceStats = await readWhileRefreshing(() => readCachedSourceStats(database, sources.map(source => source.rawFilePath)), signal);
  const dirtySources = sources.filter((source) => !isCachedSourceFresh(cachedSourceStats, source));
  const scannedAt = Date.now();
  let failedCount = 0;
  for (let start = 0; start < dirtySources.length; start += sourceBatchSize) {
    const batch = dirtySources.slice(start, start + sourceBatchSize);
    for (const source of batch) {
      if (!canWrite()) return false;
      try {
        const analysis = source.agentKind === 'acp'
          ? await readWhileRefreshing(() => analyzeAcpSource(database, source, recentSince, signal), signal)
          : readTranscriptFile
          ? analyzeSkillUsageTranscript({
              agentKind: source.agentKind,
              sessionId: source.sessionId,
              sdkSessionId: source.sdkSessionId,
              rawFilePath: source.rawFilePath,
              lines: (await readWhileRefreshing(() => readTranscriptFile(source.rawFilePath, signal), signal)).split(/\r?\n/),
            })
          : await readWhileRefreshing(() => analyzeSkillUsageTranscriptFromFile(source, signal), signal);
        if (!versionInitialized) await initializeVersion();
        if (!canWrite()) return false;
        await persistSkillUsageAnalysisInDatabase(database, {
          rawFilePath: source.rawFilePath,
          analyzerVersion: ANALYZER_VERSION,
          agentKind: source.agentKind,
          sessionId: source.sessionId,
          sdkSessionId: source.sdkSessionId,
          mtimeMs: source.mtimeMs,
          sizeBytes: source.sizeBytes,
          scannedAt,
        }, analysis);
      } catch (err) {
        failedCount += 1;
        if (!versionInitialized) await initializeVersion();
        if (!canWrite()) return false;
        await markSkillUsageSourceFailedInDatabase(database, {
          rawFilePath: source.rawFilePath,
          analyzerVersion: ANALYZER_VERSION,
          agentKind: source.agentKind,
          sessionId: source.sessionId,
          sdkSessionId: source.sdkSessionId,
          mtimeMs: source.mtimeMs,
          sizeBytes: source.sizeBytes,
          scannedAt,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (start + sourceBatchSize < dirtySources.length) await yieldToEventLoop();
  }
  if (!versionInitialized) await initializeVersion();
  if (!canWrite()) return false;
  if (!discovery.hadDiscoveryFailure && !cachedRecent.hadStatFailure) {
    await deleteSkillUsageRecordsBeforeInDatabase(database, ANALYZER_VERSION, recentSince);
  }
  if (canWrite() && !discovery.hadDiscoveryFailure && !cachedRecent.hadStatFailure && failedCount === 0) {
    const analyzedPaths = new Set(sources.map((source) => source.rawFilePath));
    const goneSources = cachedRecent.missingPaths.filter((rawFilePath) => !analyzedPaths.has(rawFilePath));
    if (activeBeforeRefresh !== ANALYZER_VERSION && goneSources.length > 0) {
      await carryForwardInDatabase(database, activeBeforeRefresh, goneSources);
      if (!canWrite()) return false;
    }
    await promoteAnalyzerVersion(database, ANALYZER_VERSION);
  }
  if (!canWrite()) return false;
  getRefreshState(database).completedAt = !discovery.hadDiscoveryFailure && failedCount === 0 ? Date.now() : null;
  return true;
}

type RefreshSnapshot = CurrentDbClientSnapshot | null;

function captureRefreshSnapshot(database: SkillUsageDatabase): RefreshSnapshot {
  if (isRawDatabase(database)) return null;
  const snapshot = getCurrentDbClientSnapshot();
  return snapshot?.client === database ? snapshot : null;
}

function isRefreshDatabaseStable(snapshot: RefreshSnapshot): boolean {
  if (!snapshot) return true;
  const current = getCurrentDbClientSnapshot();
  return current?.client === snapshot.client
    && current.userId === snapshot.userId
    && current.clientEpoch === snapshot.clientEpoch;
}

async function readActiveAnalyzerVersion(database: SkillUsageDatabase): Promise<string> {
  const row = isRawDatabase(database)
    ? database.prepare('SELECT value FROM migration_meta WHERE key = ?').get(ANALYZER_VERSION_META_KEY) as
      | { value: string | null }
      | undefined
    : await database.queryOne<{ value: string | null }>(
        'SELECT value FROM migration_meta WHERE key = ?', [ANALYZER_VERSION_META_KEY],
      );
  if (row?.value) return row.value;
  const previousSql = `
    SELECT analyzer_version AS analyzerVersion
    FROM skill_usage_exposures
    WHERE analyzer_version <> ?
    ORDER BY seen_at DESC
    LIMIT 1
  `;
  const latestPreviousExposure = isRawDatabase(database)
    ? database.prepare(previousSql).get(ANALYZER_VERSION) as { analyzerVersion: string | null } | undefined
    : await database.queryOne<{ analyzerVersion: string | null }>(previousSql, [ANALYZER_VERSION]);
  if (latestPreviousExposure?.analyzerVersion) return latestPreviousExposure.analyzerVersion;
  const latestSql = `
    SELECT analyzer_version AS analyzerVersion
    FROM skill_usage_exposures
    ORDER BY seen_at DESC
    LIMIT 1
  `;
  const latestExposure = isRawDatabase(database)
    ? database.prepare(latestSql).get() as { analyzerVersion: string | null } | undefined
    : await database.queryOne<{ analyzerVersion: string | null }>(latestSql);
  return latestExposure?.analyzerVersion || ANALYZER_VERSION;
}

async function ensureActiveAnalyzerVersionMeta(
  database: SkillUsageDatabase,
  analyzerVersion: string,
): Promise<void> {
  const sql = `
    INSERT INTO migration_meta (key, value)
    VALUES (?, ?)
    ON CONFLICT(key) DO NOTHING
  `;
  if (isRawDatabase(database)) {
    database.prepare(sql).run(ANALYZER_VERSION_META_KEY, analyzerVersion);
  } else {
    await database.exec(sql, [ANALYZER_VERSION_META_KEY, analyzerVersion]);
  }
}

async function promoteAnalyzerVersion(
  database: SkillUsageDatabase,
  analyzerVersion: string,
): Promise<void> {
  if (!isRawDatabase(database)) {
    await promoteSkillUsageAnalyzerVersionWithClient(database, analyzerVersion);
    return;
  }
  const tx = database.transaction(() => {
    database.prepare(`
      INSERT INTO migration_meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(ANALYZER_VERSION_META_KEY, analyzerVersion);
    database.prepare('DELETE FROM skill_usage_exposures WHERE analyzer_version <> ?').run(analyzerVersion);
  });
  tx();
}

function isRawDatabase(database: SkillUsageDatabase): database is Database.Database {
  return 'prepare' in database && typeof database.prepare === 'function';
}

async function persistSkillUsageAnalysisInDatabase(
  database: SkillUsageDatabase,
  source: Parameters<typeof persistSkillUsageAnalysis>[1],
  analysis: Parameters<typeof persistSkillUsageAnalysis>[2],
): Promise<void> {
  if (isRawDatabase(database)) persistSkillUsageAnalysis(database, source, analysis);
  else await persistSkillUsageAnalysisWithClient(database, source, analysis);
}

async function markSkillUsageSourceFailedInDatabase(
  database: SkillUsageDatabase,
  source: Parameters<typeof markSkillUsageSourceFailed>[1],
): Promise<void> {
  if (isRawDatabase(database)) markSkillUsageSourceFailed(database, source);
  else await markSkillUsageSourceFailedWithClient(database, source);
}

async function carryForwardInDatabase(
  database: SkillUsageDatabase,
  fromVersion: string,
  rawFilePaths: readonly string[],
): Promise<void> {
  if (isRawDatabase(database)) carryForwardSkillUsageSources(database, fromVersion, ANALYZER_VERSION, rawFilePaths);
  else await carryForwardSkillUsageSourcesWithClient(database, fromVersion, ANALYZER_VERSION, rawFilePaths);
}

async function deleteSkillUsageRecordsBeforeInDatabase(
  database: SkillUsageDatabase,
  analyzerVersion: string,
  recentSince: number,
): Promise<void> {
  if (isRawDatabase(database)) deleteSkillUsageRecordsBefore(database, analyzerVersion, recentSince);
  else await deleteSkillUsageRecordsBeforeWithClient(database, analyzerVersion, recentSince);
}

export async function discoverTranscriptSources(options: TranscriptDiscoveryOptions = {}): Promise<TranscriptSource[]> {
  const result = await discoverTranscriptSourcesForRefresh(options);
  return result.sources;
}

async function discoverTranscriptSourcesForRefresh(options: TranscriptDiscoveryOptions = {}): Promise<{
  sources: TranscriptSource[];
  hadDiscoveryFailure: boolean;
}> {
  const context = resolveTranscriptDiscoveryContext(options);
  const recentSince = recentWindowStartMs(options.nowMs ?? Date.now());
  const maxDiscoveredTranscriptFiles = Math.max(
    1,
    options.maxDiscoveredTranscriptFiles ?? MAX_DISCOVERED_TRANSCRIPT_FILES,
  );
  const [claudeHomes, codexHomes] = await Promise.all([
    uniqueExistingDirectories(claudeHomeCandidates(context), context.platform),
    uniqueExistingDirectories(codexHomeCandidates(context), context.platform),
  ]);
  const piHome = path.join(context.userDataDir, 'pi-agent-home');
  const piRoots = [...piSessionRoots(context.homeDir, context.env, context.platform), path.join(piHome, 'sessions')];
  const piSubagentRoot = path.join(piHome, 'runtime', 'pi-subagent-runs');
  const [claudeFileGroups, codexFileGroups, piFileGroups, piSubagentFiles] = await Promise.all([
    Promise.all(claudeHomes.map((home) => collectJsonlFiles(
      path.join(home, 'projects'),
      { maxFiles: maxDiscoveredTranscriptFiles },
    ))),
    Promise.all(codexHomes.flatMap((home) => [
      collectJsonlFiles(path.join(home, 'sessions'), { maxFiles: maxDiscoveredTranscriptFiles }),
      collectJsonlFiles(path.join(home, 'archived_sessions'), { maxFiles: maxDiscoveredTranscriptFiles }),
    ])),
    Promise.all(piRoots.map((root) => collectJsonlFiles(root, { maxFiles: maxDiscoveredTranscriptFiles }))),
    collectJsonlFiles(piSubagentRoot, { maxFiles: maxDiscoveredTranscriptFiles }),
  ]);
  const hadIncompleteDiscovery = [...claudeFileGroups, ...codexFileGroups, ...piFileGroups, piSubagentFiles]
    .some((group) => group.hadIncompleteDiscovery);
  const claudeFiles = uniquePaths(claudeFileGroups.flatMap((group) => group.files), context.platform);
  const codexFiles = uniquePaths(codexFileGroups.flatMap((group) => group.files), context.platform);
  const piFiles = uniquePaths(piFileGroups.flatMap((group) => group.files), context.platform);
  const candidates = [
    ...claudeFiles.map((file): Omit<TranscriptSource, 'mtimeMs' | 'sizeBytes'> => {
      const sdkSessionId = claudeSdkSessionIdFromFile(file);
      return {
        agentKind: 'claude-code',
        rawFilePath: file,
        sessionId: `claude-${sdkSessionId}`,
        sdkSessionId,
      };
    }),
    ...codexFiles.map((file): Omit<TranscriptSource, 'mtimeMs' | 'sizeBytes'> => {
      const sdkSessionId = threadIdFromFile(file);
      return {
        agentKind: 'codex',
        rawFilePath: file,
        sessionId: `codex-${sdkSessionId}`,
        sdkSessionId,
      };
    }),
    ...piFiles.map(piTranscriptCandidate),
    ...piSubagentFiles.files.flatMap((file) => {
      const [parentSessionId, , folder] = path.relative(piSubagentRoot, file).split(path.sep);
      return folder === 'sessions' ? [{ ...piTranscriptCandidate(file), parentSessionId }] : [];
    }),
  ];
  const result = await statTranscriptSources(
    candidates,
    options.statSource ?? statSource,
    recentSince,
  );
  return {
    sources: result.sources,
    hadDiscoveryFailure: hadIncompleteDiscovery || result.hadStatFailure,
  };
}

function piTranscriptCandidate(file: string): Omit<TranscriptSource, 'mtimeMs' | 'sizeBytes'> {
  const sdkSessionId = threadIdFromFile(file);
  return { agentKind: 'pi', rawFilePath: file, sessionId: `pi-${sdkSessionId}`, sdkSessionId };
}

function claudeSdkSessionIdFromFile(file: string): string {
  const basename = path.basename(file, '.jsonl');
  if (path.basename(path.dirname(file)) !== 'subagents') return basename;
  const suffix = createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 12);
  return `${basename}-${suffix}`;
}

function resolveTranscriptDiscoveryContext(options: TranscriptDiscoveryOptions): TranscriptDiscoveryContext {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const appDataDir = options.appDataDir ?? env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming');
  return {
    homeDir,
    appDataDir,
    userDataDir: options.userDataDir ?? env.XDT_USER_DATA_DIR ?? defaultXdtUserDataDir(platform, homeDir, appDataDir, env),
    env,
    platform,
  };
}

function defaultXdtUserDataDir(
  platform: NodeJS.Platform,
  homeDir: string,
  appDataDir: string,
  env: NodeJS.ProcessEnv,
): string {
  const dirName = brandUserDataDirName(CURRENT_CINDY_REGION);
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', dirName);
  if (platform === 'win32') return path.join(appDataDir, dirName);
  return path.join(env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config'), dirName);
}

function claudeHomeCandidates(context: TranscriptDiscoveryContext): string[] {
  return [
    context.env.CLAUDE_CONFIG_DIR ?? '',
    path.join(context.homeDir, '.claude'),
    path.join(context.userDataDir, 'claude-home'),
  ];
}

function codexHomeCandidates(context: TranscriptDiscoveryContext): string[] {
  const candidates = [
    context.env.CODEX_HOME ?? '',
    path.join(context.homeDir, '.codex'),
    path.join(context.userDataDir, 'codex-home'),
  ];
  if (context.platform === 'darwin') {
    const appSupport = path.join(context.homeDir, 'Library', 'Application Support');
    candidates.push(path.join(appSupport, 'Codex', 'codex-home'), path.join(appSupport, 'Codex'));
  } else if (context.platform === 'win32') {
    candidates.push(path.join(context.appDataDir, 'Codex', 'codex-home'), path.join(context.appDataDir, 'Codex'));
  } else {
    candidates.push(path.join(context.env.XDG_CONFIG_HOME ?? path.join(context.homeDir, '.config'), 'codex'));
  }
  return candidates;
}

async function uniqueExistingDirectories(candidates: string[], platform: NodeJS.Platform): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!candidate.trim()) continue;
    const real = await realDirectoryPath(candidate);
    if (!real) continue;
    const key = normalizePathForCompare(real, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(real);
  }
  return out;
}

async function realDirectoryPath(candidate: string): Promise<string | null> {
  try {
    const real = await fs.realpath(candidate);
    const stat = await fs.stat(real);
    return stat.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function uniquePaths(files: string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of files) {
    const key = normalizePathForCompare(file, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(file);
  }
  return out;
}

function normalizePathForCompare(filePath: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(filePath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function collectJsonlFiles(
  root: string,
  options: JsonlFileCollectionOptions = {},
): Promise<TranscriptFileCollection> {
  const files: string[] = [];
  let hadIncompleteDiscovery = false;
  const maxFiles = Math.max(1, options.maxFiles ?? MAX_DISCOVERED_TRANSCRIPT_FILES);
  const stack = [root];
  while (stack.length > 0 && files.length < maxFiles) {
    const dir = stack.pop();
    if (!dir) break;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (!isMissingCollectionRoot(root, dir, err)) hadIncompleteDiscovery = true;
      continue;
    }
    const sortedEntries = [...entries].sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of sortedEntries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        files.push(fullPath);
        if (files.length >= maxFiles) {
          hadIncompleteDiscovery = true;
          break;
        }
      }
    }
    if (files.length >= maxFiles) break;
    for (const entry of [...sortedEntries].reverse()) {
      if (!entry.isDirectory()) continue;
      const childDir = path.join(dir, entry.name);
      stack.push(childDir);
    }
  }
  if (stack.length > 0) hadIncompleteDiscovery = true;
  return { files, hadIncompleteDiscovery };
}

function isMissingCollectionRoot(root: string, dir: string, err: unknown): boolean {
  return dir === root && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

interface StatResult {
  sources: TranscriptSource[];
  missingPaths: string[];
  hadStatFailure: boolean;
}

async function statCachedRecentSources(
  database: SkillUsageDatabase,
  analyzerVersion: string,
  recentSince: number,
  statFile: StatSource,
): Promise<StatResult> {
  const cachedSources = isRawDatabase(database)
    ? listSkillUsageSourcesWithRecentExposures(database, analyzerVersion, recentSince)
    : await listSkillUsageSourcesWithRecentExposuresFromClient(database, analyzerVersion, recentSince);
  if (cachedSources.length === 0) return { sources: [], missingPaths: [], hadStatFailure: false };
  const result = await statTranscriptSourcesWithoutRecentFilter(cachedSources, statFile);
  return result;
}

async function statTranscriptSourcesWithoutRecentFilter(
  cachedSources: SkillUsageRecentSourceRecord[],
  statFile: StatSource,
): Promise<StatResult> {
  const sources: TranscriptSource[] = [];
  const missingPaths: string[] = [];
  let hadStatFailure = false;
  for (const cached of cachedSources) {
    try {
      const stat = cached.agentKind === 'acp' ? 'missing' : await statFile(cached.rawFilePath);
      if (stat === 'missing') {
        missingPaths.push(cached.rawFilePath);
        continue;
      }
      if (!stat) {
        hadStatFailure = true;
        continue;
      }
      sources.push({ ...cached, ...stat });
    } catch {
      hadStatFailure = true;
    }
  }
  return { sources, missingPaths, hadStatFailure };
}

async function statTranscriptSources(
  candidates: Array<Omit<TranscriptSource, 'mtimeMs' | 'sizeBytes'>>,
  statFile: StatSource,
  recentSince: number,
): Promise<StatResult> {
  if (candidates.length === 0) {
    return { sources: [], missingPaths: [], hadStatFailure: false };
  }

  const sources: TranscriptSource[] = [];
  let nextIndex = 0;
  let hadStatFailure = false;
  const workerCount = Math.min(TRANSCRIPT_STAT_CONCURRENCY, candidates.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < candidates.length) {
      const candidate = candidates[nextIndex];
      nextIndex += 1;
      try {
        const stat = await statFile(candidate.rawFilePath);
        if (stat === 'missing') continue;
        if (!stat) {
          hadStatFailure = true;
          continue;
        }
        if (stat.mtimeMs < recentSince) continue;
        sources.push({ ...candidate, ...stat });
      } catch {
        hadStatFailure = true;
      }
    }
  });
  await Promise.all(workers);
  sources.sort(compareTranscriptSourcesByRecency);
  return { sources, missingPaths: [], hadStatFailure };
}

function mergeTranscriptSources(
  discoveredSources: TranscriptSource[],
  cachedSources: TranscriptSource[],
  platform: NodeJS.Platform,
): TranscriptSource[] {
  const byPath = new Map<string, TranscriptSource>();
  for (const source of cachedSources) {
    byPath.set(normalizePathForCompare(source.rawFilePath, platform), source);
  }
  for (const source of discoveredSources) {
    byPath.set(normalizePathForCompare(source.rawFilePath, platform), source);
  }
  return [...byPath.values()].sort(compareTranscriptSourcesByRecency);
}

function compareTranscriptSourcesByRecency(a: TranscriptSource, b: TranscriptSource): number {
  return b.mtimeMs - a.mtimeMs || a.rawFilePath.localeCompare(b.rawFilePath);
}

function isCachedSourceFresh(
  cachedSourceStats: ReadonlyMap<string, CachedSourceStat>,
  source: TranscriptSource,
): boolean {
  const cached = cachedSourceStats.get(source.rawFilePath);
  return (
    cached?.status === 'ok' &&
    cached.analyzerVersion === ANALYZER_VERSION &&
    cached.mtimeMs === source.mtimeMs &&
    cached.sizeBytes === source.sizeBytes
  );
}

async function statSource(file: string): Promise<SourceStat | 'missing' | null> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    return { mtimeMs: Math.round(stat.mtimeMs), sizeBytes: stat.size };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : null;
  }
}

async function readCachedSourceStats(
  database: SkillUsageDatabase,
  rawFilePaths: string[],
): Promise<Map<string, CachedSourceStat>> {
  if (rawFilePaths.length === 0) return new Map();
  const sql = `
    SELECT
      s.raw_file_path AS rawFilePath,
      s.analyzer_version AS analyzerVersion,
      s.mtime_ms AS mtimeMs,
      s.size_bytes AS sizeBytes,
      s.status
    FROM json_each(?) wanted
    JOIN skill_usage_sources s
      ON s.raw_file_path = CAST(wanted.value AS TEXT)
  `;
  const params = [JSON.stringify(rawFilePaths)];
  const rows = isRawDatabase(database)
    ? database.prepare(sql).all(...params) as Array<CachedSourceStat & { rawFilePath: string }>
    : await database.query<CachedSourceStat & { rawFilePath: string }>(sql, params);
  return new Map(rows.map((row) => [row.rawFilePath, row]));
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function threadIdFromFile(file: string): string {
  const name = path.basename(file, '.jsonl');
  return UUID_RE.exec(name)?.[0] ?? name;
}
