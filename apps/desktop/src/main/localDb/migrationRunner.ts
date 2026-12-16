import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getEnvironmentData, setEnvironmentData } from 'node:worker_threads';
import type Database from 'better-sqlite3';

export const MIGRATION_SQL_FILE_RE = /^\d{4}_.*\.sql$/;

const WORKER_MIGRATION_SNAPSHOT_ENV_KEY = 'cindy:localDb:migrationDirectorySnapshot';
const WORKER_SNAPSHOT_DEV_TTL_MS = 30_000;

export interface MigrationFile {
  seq: number;
  fileName: string;
  sqlPath: string;
  tsScriptPath?: string;
}

export interface MigrationReplayResult {
  currentVersion: number;
  finalVersion: number;
  applied: MigrationFile[];
}

export interface MigrationHistoryWriteFailure {
  seq: number;
  fileName: string;
  contentHash: string;
  error: unknown;
}

export interface MigrationRuntimeIdentity {
  seq: number;
  fileName: string;
  sqlHash: string;
  scriptHash: string | null;
}

export interface MigrationRuntimeManifest {
  version: 1 | 2;
  legacyBaselineVersion: number;
  migrations: MigrationRuntimeIdentity[];
}

export type MigrationRuntimeManifestErrorCode =
  | 'applied-migration-missing-from-application';

export class MigrationRuntimeManifestError extends Error {
  readonly name = 'MigrationRuntimeManifestError';

  constructor(
    readonly code: MigrationRuntimeManifestErrorCode,
    readonly seq: number,
    readonly fileName: string,
  ) {
    super(
      `current application is missing applied migration at seq ${seq} (${fileName}); `
      + 'verify that the application package contains this migration',
    );
  }
}

export type MigrationCompatibilityIssue =
  | {
      kind: 'schema-version-behind' | 'schema-version-ahead';
      databaseVersion: number;
      checkoutVersion: number;
    }
  | { kind: 'history-unavailable'; error: string }
  | { kind: 'manifest-unavailable'; error: string }
  | { kind: 'runtime-manifest-unavailable'; error: string }
  | { kind: 'runtime-manifest-mismatch' }
  | { kind: 'history-entry-missing'; seq: number; fileName: string }
  | { kind: 'history-entry-unexpected'; seq: number; fileName: string }
  | {
      kind: 'history-entry-mismatch';
      seq: number;
      expectedFileName: string;
      actualFileName: string;
      hashMatches: boolean;
    };

export interface MigrationCompatibilityReport {
  compatible: boolean;
  databaseVersion: number;
  checkoutVersion: number;
  issues: MigrationCompatibilityIssue[];
}

export interface RunMigrationReplayOptions {
  drizzleDir: string;
  currentVersion?: number;
  pending?: MigrationFile[];
  scriptLoader?: (scriptPath: string) => unknown;
  onMigrationStart?: (migration: MigrationFile) => void;
  onMigrationApplied?: (migration: MigrationFile, durationMs: number) => void;
  onMigrationHistoryWriteFailed?: (failure: MigrationHistoryWriteFailure) => void;
}

export interface MigrationFileStatSignature {
  size: number;
  mtimeNs: string;
  ctimeNs: string;
}

export interface MigrationDirectorySnapshot {
  drizzleDir: string;
  dirMtimeMs: number;
  dirMtimeNs: string;
  scriptsDirMtimeNs: string | null;
  sqlFileCount: number;
  sqlFileNames: string[];
  migrations: MigrationFile[];
  sqlHashesByFileName: Record<string, string>;
  sqlFileStatsByFileName: Record<string, MigrationFileStatSignature>;
  scriptHashesByFileName: Record<string, string | null>;
  scriptFileStatsByFileName: Record<string, MigrationFileStatSignature | null>;
  includeScriptHashes: boolean;
}

export interface WorkerMigrationSnapshot extends MigrationDirectorySnapshot {
  dbFilePath: string;
  publishedAtMs: number;
  isPackaged: boolean;
}

export type MigrationStartupSnapshotScope = Map<string, MigrationDirectorySnapshot>;

let activeStartupSnapshotScope: MigrationStartupSnapshotScope | null = null;

export function beginMigrationStartupSnapshotScope(): {
  scope: MigrationStartupSnapshotScope;
  restore: () => void;
} {
  const previous = activeStartupSnapshotScope;
  const scope: MigrationStartupSnapshotScope = new Map();
  activeStartupSnapshotScope = scope;
  let restored = false;
  return {
    scope,
    restore: () => {
      if (restored) return;
      restored = true;
      if (activeStartupSnapshotScope === scope) {
        activeStartupSnapshotScope = previous;
      }
    },
  };
}

export function hashMigrationContent(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function hashMigrationFile(filePath: string): string {
  return hashMigrationContent(fs.readFileSync(filePath, 'utf-8'));
}

export function listMigrationSqlFileNames(drizzleDir: string): string[] {
  return fs
    .readdirSync(drizzleDir)
    .filter((fileName) => MIGRATION_SQL_FILE_RE.test(fileName))
    .sort();
}

function parseMigrationSeq(fileName: string): number {
  return parseInt(fileName.slice(0, 4), 10);
}

function readMigrationScriptNames(drizzleDir: string): Set<string> | null {
  const scriptsDir = path.join(drizzleDir, 'scripts');
  try {
    return new Set(fs.readdirSync(scriptsDir));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function toMigrationFile(
  drizzleDir: string,
  fileName: string,
  scriptNames: Set<string> | null,
): MigrationFile {
  const seq = parseMigrationSeq(fileName);
  const sqlPath = path.join(drizzleDir, fileName);
  const tsBaseName = fileName.replace(/\.sql$/, '.ts');
  const tsScriptPath = scriptNames?.has(tsBaseName)
    ? path.join(drizzleDir, 'scripts', tsBaseName)
    : undefined;
  return {
    seq,
    fileName,
    sqlPath,
    tsScriptPath,
  };
}

function readFileStatSignature(filePath: string): MigrationFileStatSignature {
  const stat = fs.statSync(filePath, { bigint: true });
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
  };
}

function readDirectoryMtimeNs(dirPath: string): string | null {
  try {
    return fs.statSync(dirPath, { bigint: true }).mtimeNs.toString();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function isFileStatSignature(value: unknown): value is MigrationFileStatSignature {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<MigrationFileStatSignature>;
  return (
    typeof candidate.size === 'number' &&
    typeof candidate.mtimeNs === 'string' &&
    typeof candidate.ctimeNs === 'string'
  );
}

function fileStatSignatureMatches(
  filePath: string,
  expected: MigrationFileStatSignature | undefined,
): boolean {
  if (!isFileStatSignature(expected)) return false;
  let actual: MigrationFileStatSignature;
  try {
    actual = readFileStatSignature(filePath);
  } catch {
    return false;
  }
  return (
    actual.size === expected.size &&
    actual.mtimeNs === expected.mtimeNs &&
    actual.ctimeNs === expected.ctimeNs
  );
}

function isSnapshotDirectoryCurrent(
  snapshot: MigrationDirectorySnapshot,
  resolvedDir: string,
  liveSqlFileNames?: readonly string[],
): boolean {
  if (snapshot.drizzleDir !== resolvedDir) return false;
  let currentDirMtimeNs: string;
  try {
    currentDirMtimeNs = fs.statSync(resolvedDir, { bigint: true }).mtimeNs.toString();
  } catch {
    return false;
  }
  if (currentDirMtimeNs !== snapshot.dirMtimeNs) return false;
  if (liveSqlFileNames) {
    if (liveSqlFileNames.length !== snapshot.sqlFileCount) return false;
    for (let i = 0; i < liveSqlFileNames.length; i += 1) {
      if (liveSqlFileNames[i] !== snapshot.sqlFileNames[i]) return false;
    }
  }
  if (snapshot.sqlFileCount > 0) {
    let currentScriptsDirMtimeNs: string | null;
    try {
      currentScriptsDirMtimeNs = readDirectoryMtimeNs(path.join(resolvedDir, 'scripts'));
    } catch {
      return false;
    }
    if (currentScriptsDirMtimeNs !== snapshot.scriptsDirMtimeNs) return false;
  }
  for (const fileName of snapshot.sqlFileNames) {
    if (
      !fileStatSignatureMatches(
        path.join(resolvedDir, fileName),
        snapshot.sqlFileStatsByFileName[fileName],
      )
    ) {
      return false;
    }
  }
  if (snapshot.includeScriptHashes) {
    for (const migration of snapshot.migrations) {
      const expectedScriptStat = snapshot.scriptFileStatsByFileName[migration.fileName];
      if (migration.tsScriptPath) {
        if (
          !fileStatSignatureMatches(
            path.join(resolvedDir, 'scripts', path.basename(migration.tsScriptPath)),
            expectedScriptStat ?? undefined,
          )
        ) {
          return false;
        }
      } else if (expectedScriptStat !== null) {
        return false;
      }
    }
  }
  return true;
}

export function createMigrationDirectorySnapshot(
  drizzleDir: string,
  options: { includeScriptHashes?: boolean } = {},
): MigrationDirectorySnapshot {
  const includeScriptHashes = options.includeScriptHashes ?? false;
  const resolvedDir = path.resolve(drizzleDir);
  const dirStat = fs.statSync(resolvedDir, { bigint: true });
  const dirMtimeMs = Number(dirStat.mtimeMs);
  const dirMtimeNs = dirStat.mtimeNs.toString();
  const sqlFileNames = listMigrationSqlFileNames(resolvedDir);
  const scriptsDir = path.join(resolvedDir, 'scripts');
  const scriptsDirMtimeNs = sqlFileNames.length > 0 ? readDirectoryMtimeNs(scriptsDir) : null;
  const scriptNames = scriptsDirMtimeNs !== null ? readMigrationScriptNames(resolvedDir) : null;
  const migrations = sqlFileNames.map<MigrationFile>((fileName) =>
    toMigrationFile(drizzleDir, fileName, scriptNames),
  );
  const sqlHashesByFileName: Record<string, string> = {};
  const sqlFileStatsByFileName: Record<string, MigrationFileStatSignature> = {};
  const scriptHashesByFileName: Record<string, string | null> = {};
  const scriptFileStatsByFileName: Record<string, MigrationFileStatSignature | null> = {};
  for (const migration of migrations) {
    sqlFileStatsByFileName[migration.fileName] = readFileStatSignature(migration.sqlPath);
    sqlHashesByFileName[migration.fileName] = hashMigrationFile(migration.sqlPath);
    if (includeScriptHashes) {
      if (migration.tsScriptPath) {
        scriptFileStatsByFileName[migration.fileName] = readFileStatSignature(
          migration.tsScriptPath,
        );
        scriptHashesByFileName[migration.fileName] = hashMigrationFile(migration.tsScriptPath);
      } else {
        scriptFileStatsByFileName[migration.fileName] = null;
        scriptHashesByFileName[migration.fileName] = null;
      }
    }
  }
  return {
    drizzleDir: resolvedDir,
    dirMtimeMs,
    dirMtimeNs,
    scriptsDirMtimeNs,
    sqlFileCount: sqlFileNames.length,
    sqlFileNames,
    migrations,
    sqlHashesByFileName,
    sqlFileStatsByFileName,
    scriptHashesByFileName,
    scriptFileStatsByFileName,
    includeScriptHashes,
  };
}

function getOrCreateStartupSnapshot(
  drizzleDir: string,
  includeScriptHashes: boolean,
): MigrationDirectorySnapshot {
  const resolvedDir = path.resolve(drizzleDir);
  if (activeStartupSnapshotScope) {
    const cached = activeStartupSnapshotScope.get(resolvedDir);
    if (cached && isSnapshotDirectoryCurrent(cached, resolvedDir)) {
      if (includeScriptHashes && !cached.includeScriptHashes) {
        for (const migration of cached.migrations) {
          if (migration.tsScriptPath) {
            cached.scriptFileStatsByFileName[migration.fileName] = readFileStatSignature(
              migration.tsScriptPath,
            );
            cached.scriptHashesByFileName[migration.fileName] = hashMigrationFile(
              migration.tsScriptPath,
            );
          } else {
            cached.scriptFileStatsByFileName[migration.fileName] = null;
            cached.scriptHashesByFileName[migration.fileName] = null;
          }
        }
        cached.includeScriptHashes = true;
      }
      return cached;
    }
    if (cached) {
      activeStartupSnapshotScope.delete(resolvedDir);
    }
  }
  const snapshot = createMigrationDirectorySnapshot(drizzleDir, { includeScriptHashes });
  if (activeStartupSnapshotScope) {
    activeStartupSnapshotScope.set(resolvedDir, snapshot);
  }
  return snapshot;
}

export function getReusableMigrationDirectorySnapshot(
  drizzleDir: string,
  liveSqlFileNames?: readonly string[],
): MigrationDirectorySnapshot | null {
  if (!activeStartupSnapshotScope) return null;
  const resolvedDir = path.resolve(drizzleDir);
  const cached = activeStartupSnapshotScope.get(resolvedDir);
  if (!cached) return null;
  if (!isSnapshotDirectoryCurrent(cached, resolvedDir, liveSqlFileNames)) {
    activeStartupSnapshotScope.delete(resolvedDir);
    return null;
  }
  return cached;
}

export function publishWorkerMigrationSnapshot(
  snapshot: MigrationDirectorySnapshot,
  dbFilePath: string,
  isPackaged: boolean,
): void {
  const payload: WorkerMigrationSnapshot = {
    ...snapshot,
    dbFilePath: path.resolve(dbFilePath),
    publishedAtMs: Date.now(),
    isPackaged,
  };
  try {
    setEnvironmentData(WORKER_MIGRATION_SNAPSHOT_ENV_KEY, payload);
  } catch {
  }
}

export function clearWorkerMigrationSnapshot(): void {
  try {
    setEnvironmentData(WORKER_MIGRATION_SNAPSHOT_ENV_KEY, undefined);
  } catch {
  }
}

export function readWorkerMigrationSnapshot(
  drizzleDir: string,
  dbFilePath: string,
  liveSqlFileNames?: readonly string[],
): WorkerMigrationSnapshot | null {
  let raw: unknown;
  try {
    raw = getEnvironmentData(WORKER_MIGRATION_SNAPSHOT_ENV_KEY);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<WorkerMigrationSnapshot>;
  if (
    typeof candidate.drizzleDir !== 'string' ||
    typeof candidate.dbFilePath !== 'string' ||
    typeof candidate.dirMtimeMs !== 'number' ||
    typeof candidate.dirMtimeNs !== 'string' ||
    (candidate.scriptsDirMtimeNs !== null && typeof candidate.scriptsDirMtimeNs !== 'string') ||
    typeof candidate.sqlFileCount !== 'number' ||
    !Array.isArray(candidate.sqlFileNames) ||
    !Array.isArray(candidate.migrations) ||
    !candidate.sqlHashesByFileName ||
    typeof candidate.sqlHashesByFileName !== 'object' ||
    !candidate.sqlFileStatsByFileName ||
    typeof candidate.sqlFileStatsByFileName !== 'object' ||
    !candidate.scriptHashesByFileName ||
    typeof candidate.scriptHashesByFileName !== 'object' ||
    !candidate.scriptFileStatsByFileName ||
    typeof candidate.scriptFileStatsByFileName !== 'object' ||
    typeof candidate.includeScriptHashes !== 'boolean' ||
    typeof candidate.publishedAtMs !== 'number' ||
    typeof candidate.isPackaged !== 'boolean'
  ) {
    return null;
  }
  const resolvedDir = path.resolve(drizzleDir);
  const resolvedDbPath = path.resolve(dbFilePath);
  if (candidate.drizzleDir !== resolvedDir || candidate.dbFilePath !== resolvedDbPath) {
    return null;
  }
  if (!candidate.isPackaged && Date.now() - candidate.publishedAtMs > WORKER_SNAPSHOT_DEV_TTL_MS) {
    return null;
  }
  const snapshot = candidate as WorkerMigrationSnapshot;
  if (!isSnapshotDirectoryCurrent(snapshot, resolvedDir, liveSqlFileNames)) {
    return null;
  }
  return snapshot;
}

function buildRuntimeManifestFromSnapshot(
  snapshot: MigrationDirectorySnapshot,
): MigrationRuntimeManifest {
  return {
    version: 1,
    legacyBaselineVersion: -1,
    migrations: snapshot.migrations.map((migration) => ({
      seq: migration.seq,
      fileName: migration.fileName,
      sqlHash: snapshot.sqlHashesByFileName[migration.fileName],
      scriptHash: snapshot.includeScriptHashes
        ? (snapshot.scriptHashesByFileName[migration.fileName] ?? null)
        : (migration.tsScriptPath ? hashMigrationFile(migration.tsScriptPath) : null),
    })),
  };
}

export function createMigrationRuntimeManifest(
  drizzleDir: string,
  precomputedSnapshot?: MigrationDirectorySnapshot,
): MigrationRuntimeManifest {
  const snapshot =
    precomputedSnapshot && precomputedSnapshot.includeScriptHashes
      ? precomputedSnapshot
      : getOrCreateStartupSnapshot(drizzleDir, true);
  return buildRuntimeManifestFromSnapshot(snapshot);
}

export function migrationRuntimeManifestPath(dbFilePath: string): string {
  return `${dbFilePath}.migration-runtime.json`;
}

function writeMigrationRuntimeManifestFile(
  dbFilePath: string,
  manifest: MigrationRuntimeManifest,
): void {
  const targetPath = migrationRuntimeManifestPath(dbFilePath);
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(manifest)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
    flush: true,
  });
  try {
    fs.renameSync(tempPath, targetPath);
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch {
    }
  }
}

function sameRuntimeIdentity(
  left: MigrationRuntimeIdentity,
  right: MigrationRuntimeIdentity,
): boolean {
  return (
    left.seq === right.seq &&
    left.fileName === right.fileName &&
    left.sqlHash === right.sqlHash &&
    left.scriptHash === right.scriptHash
  );
}

function isKnownRuntimeIdentityRepair(
  applied: MigrationRuntimeIdentity,
  canonical: MigrationRuntimeIdentity,
): boolean {
  return (
    applied.seq === 62 &&
    applied.fileName === '0062_flaky_mimic.sql' &&
    applied.sqlHash === '77b8741ac31c159eb422746c0165d102ad65693236c80d0ff055fd70cd43fe68' &&
    applied.scriptHash === '0ea82003cac0419a4a483b0afc1743d6fdba0b50085104720d5b2561e721072d' &&
    canonical.seq === applied.seq &&
    canonical.fileName === applied.fileName &&
    canonical.sqlHash === applied.sqlHash &&
    canonical.scriptHash === '0a72ba2d89237b4b7322ffbbeb644c94e01be7d159851e220f51c03edfa80b78'
  );
}

export function runtimeIdentityMatches(
  applied: MigrationRuntimeIdentity,
  canonical: MigrationRuntimeIdentity,
): boolean {
  return (
    sameRuntimeIdentity(applied, canonical) || isKnownRuntimeIdentityRepair(applied, canonical)
  );
}

function runtimeIdentityListsMatch(
  applied: MigrationRuntimeIdentity[],
  canonical: MigrationRuntimeIdentity[],
): boolean {
  return (
    applied.length === canonical.length &&
    applied.every((identity, index) => {
      const expected = canonical[index];
      return expected !== undefined && runtimeIdentityMatches(identity, expected);
    })
  );
}

function readMigrationRuntimeManifest(dbFilePath: string): MigrationRuntimeManifest | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(migrationRuntimeManifestPath(dbFilePath), 'utf8'),
    ) as MigrationRuntimeManifest;
    if (
      (parsed.version !== 1 && parsed.version !== 2) ||
      !Number.isSafeInteger(parsed.legacyBaselineVersion) ||
      !Array.isArray(parsed.migrations)
    ) {
      throw new Error('invalid migration runtime manifest');
    }
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function prepareMigrationRuntimeManifest(
  dbFilePath: string,
  drizzleDir: string,
  databaseVersion: number,
  hostWriter = false,
  publish = writeMigrationRuntimeManifestFile,
  db?: Database.Database,
): { bootstrappedLegacyBaseline: boolean } {
  if (!Number.isSafeInteger(databaseVersion) || databaseVersion < -1) {
    throw new Error(`invalid database schema_version for runtime manifest: ${databaseVersion}`);
  }
  const expected = createMigrationRuntimeManifest(drizzleDir);
  if (hostWriter && databaseVersion > (expected.migrations.at(-1)?.seq ?? -1)) {
    throw new Error('WRITER_UPGRADE_REQUIRED: 请升级 Cindy 后重新启动。');
  }
  const existing = readMigrationRuntimeManifest(dbFilePath);
  if (existing?.version === 2 && !hostWriter) throw new Error('HOST_PROFILE_ADOPTED: 请使用新版 Cindy 客户端连接本机 Host。');
  if (!existing && db && (databaseVersion === 177 || databaseVersion === 178)) {
    const first = db.prepare('SELECT seq,file_name,content_hash FROM migration_history WHERE seq=177').get() as PreviewRow | undefined;
    if (first && isScriptedPreview(first)) throw new Error('Missing scripted team fork preview manifest');
  }
  if (existing) {
    const expectedBySeq = new Map(expected.migrations.map((identity) => [identity.seq, identity]));
    const previewStart = existing.migrations.find(m => isPreviewStart(m.seq, m.fileName))?.seq;
    if (db && previewStart && databaseVersion >= previewStart) {
      const rows = previewHistory(db, previewStart, databaseVersion);
      for (const row of rows) {
        const canonical = expectedBySeq.get(181 + row.seq - previewStart);
        if (!canonical || canonical.scriptHash !== null || !matchesPreview(row, canonical.fileName, canonical.sqlHash))
          throw new Error('Unexpected team fork preview migration identity');
        expectedBySeq.set(row.seq, {
          ...canonical, seq: row.seq, fileName: row.file_name, sqlHash: row.content_hash,
          scriptHash: isScriptedPreview(row) ? SCRIPTED_PREVIEW_SCRIPT_HASH : null,
        });
      }
    }
    const existingBySeq = new Map(existing.migrations.map((identity) => [identity.seq, identity]));
    for (const identity of existing.migrations) {
      if (identity.seq > databaseVersion) continue;
      const current = expectedBySeq.get(identity.seq);
      if (!current) {
        throw new MigrationRuntimeManifestError(
          'applied-migration-missing-from-application',
          identity.seq,
          identity.fileName,
        );
      }
      if (!runtimeIdentityMatches(identity, current)) {
        throw new Error(
          `applied migration runtime identity changed at seq ${identity.seq} (${identity.fileName})`,
        );
      }
    }
    for (const identity of expectedBySeq.values()) {
      if (identity.seq > databaseVersion) continue;
      const applied = existingBySeq.get(identity.seq);
      if (!applied || !runtimeIdentityMatches(applied, identity)) {
        throw new Error(`applied migration runtime identity missing at seq ${identity.seq}`);
      }
    }
  }

  const next: MigrationRuntimeManifest = {
    version: hostWriter ? 2 : 1,
    legacyBaselineVersion: existing?.legacyBaselineVersion ?? databaseVersion,
    migrations: expected.migrations,
  };
  if (!existing || JSON.stringify(existing) !== JSON.stringify(next)) {
    publish(dbFilePath, next);
  }
  return { bootstrappedLegacyBaseline: existing === null };
}

export function listMigrations(drizzleDir: string): MigrationFile[] {
  const files = listMigrationSqlFileNames(drizzleDir);
  if (files.length === 0) return [];
  const scriptNames = readMigrationScriptNames(drizzleDir);
  return files.map<MigrationFile>((fileName) => toMigrationFile(drizzleDir, fileName, scriptNames));
}

export function readSchemaVersion(db: Database.Database): number {
  try {
    const row = db.prepare(`SELECT value FROM migration_meta WHERE key='schema_version'`).get() as
      { value: string } | undefined;
    return row ? parseInt(row.value, 10) : -1;
  } catch {
    return -1;
  }
}

export function readMigrationStartVersion(db: Database.Database): number {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_meta'").get()) {
    return -1;
  }
  const version = readRecordedSchemaVersion(db);
  if (version === null) throw new Error('invalid migration_meta schema_version');
  return version;
}

function readRecordedSchemaVersion(db: Database.Database): number | null {
  const row = db.prepare(`SELECT value FROM migration_meta WHERE key='schema_version'`).get() as
    { value: unknown } | undefined;
  if (!row || typeof row.value !== 'string' || !/^(?:0|[1-9]\d*)$/.test(row.value)) {
    return null;
  }
  const version = Number(row.value);
  return Number.isSafeInteger(version) ? version : null;
}

function readSchemaVersionStrict(db: Database.Database): number | null {
  try {
    return readRecordedSchemaVersion(db);
  } catch {
    return null;
  }
}

export function listPendingMigrations(
  drizzleDir: string,
  currentVersion: number,
  sqlFileNames?: readonly string[],
): MigrationFile[] {
  const pendingFiles = (sqlFileNames ?? listMigrationSqlFileNames(drizzleDir)).filter(
    (fileName) => parseMigrationSeq(fileName) > currentVersion,
  );
  if (pendingFiles.length === 0) return [];
  const scriptNames = readMigrationScriptNames(drizzleDir);
  return pendingFiles.map<MigrationFile>((fileName) =>
    toMigrationFile(drizzleDir, fileName, scriptNames),
  );
}

export function checkMigrationCompatibility(
  db: Database.Database,
  drizzleDir: string,
  dbFilePath?: string,
): MigrationCompatibilityReport {
  const strictDatabaseVersion = readSchemaVersionStrict(db);
  const databaseVersion = strictDatabaseVersion ?? -1;
  let snapshot: MigrationDirectorySnapshot;
  try {
    snapshot = getOrCreateStartupSnapshot(drizzleDir, Boolean(dbFilePath));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      compatible: false,
      databaseVersion,
      checkoutVersion: -1,
      issues: [{ kind: 'manifest-unavailable', error }],
    };
  }
  const migrations = snapshot.migrations;
  const expectedHashes = new Map(
    migrations.map((migration) => [
      migration.seq,
      snapshot.sqlHashesByFileName[migration.fileName],
    ]),
  );

  const checkoutVersion = migrations.at(-1)?.seq ?? -1;
  const issues: MigrationCompatibilityIssue[] = [];
  if (strictDatabaseVersion === null) {
    issues.push({
      kind: 'history-unavailable',
      error: 'migration_meta.schema_version is missing or invalid',
    });
  }
  if (databaseVersion < checkoutVersion) {
    issues.push({ kind: 'schema-version-behind', databaseVersion, checkoutVersion });
  } else if (databaseVersion > checkoutVersion) {
    issues.push({ kind: 'schema-version-ahead', databaseVersion, checkoutVersion });
  }

  let historyRows: Array<{ seq: number; file_name: string; content_hash: string }>;
  try {
    historyRows = db
      .prepare(
        `SELECT seq, file_name, content_hash
         FROM migration_history
         ORDER BY seq`,
      )
      .all() as Array<{ seq: number; file_name: string; content_hash: string }>;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    issues.push({ kind: 'history-unavailable', error });
    return { compatible: false, databaseVersion, checkoutVersion, issues };
  }

  const expectedBySeq = new Map(migrations.map((migration) => [migration.seq, migration]));
  const actualBySeq = new Map(historyRows.map((row) => [Number(row.seq), row]));
  for (const migration of migrations) {
    const actual = actualBySeq.get(migration.seq);
    if (!actual) {
      issues.push({
        kind: 'history-entry-missing',
        seq: migration.seq,
        fileName: migration.fileName,
      });
      continue;
    }
    const expectedHash = expectedHashes.get(migration.seq);
    const hashMatches = expectedHash !== undefined && actual.content_hash === expectedHash;
    if (actual.file_name !== migration.fileName || !hashMatches) {
      issues.push({
        kind: 'history-entry-mismatch',
        seq: migration.seq,
        expectedFileName: migration.fileName,
        actualFileName: actual.file_name,
        hashMatches,
      });
    }
  }
  for (const row of historyRows) {
    const seq = Number(row.seq);
    if (!expectedBySeq.has(seq)) {
      issues.push({
        kind: 'history-entry-unexpected',
        seq,
        fileName: row.file_name,
      });
    }
  }

  if (dbFilePath) {
    try {
      const raw = fs.readFileSync(migrationRuntimeManifestPath(dbFilePath), 'utf8');
      const actual = JSON.parse(raw) as MigrationRuntimeManifest;
      const expected = createMigrationRuntimeManifest(drizzleDir, snapshot);
      if (
        actual.version !== 1 ||
        !Array.isArray(actual.migrations) ||
        !runtimeIdentityListsMatch(actual.migrations, expected.migrations)
      ) {
        issues.push({ kind: 'runtime-manifest-mismatch' });
      }
    } catch (err) {
      issues.push({
        kind: 'runtime-manifest-unavailable',
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    compatible: issues.length === 0,
    databaseVersion,
    checkoutVersion,
    issues,
  };
}

const FROZEN_REPLAY_DEFECT_GUARDS: Record<string, (db: Database.Database) => boolean> = {
  '0084_small_gwen_stacy.sql': (db) => {
    const columns = db
      .prepare(`PRAGMA table_info('schedules')`)
      .all() as Array<{ name: string }>;
    if (columns.length === 0) return true;
    return columns.some((column) => column.name === 'notify_wecom_group');
  },
};

function runMigrationCompanion(
  db: Database.Database,
  migration: MigrationFile,
  run: (db: Database.Database) => void,
): void {
  if (
    migration.fileName !== '0085_skinny_iron_man.sql' ||
    !db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'agent_meta'").get()
  ) {
    run(db);
    return;
  }

  db.exec(`CREATE TEMP VIEW messages AS SELECT * FROM main.messages
    WHERE CASE WHEN json_valid(agent_meta)
      THEN json_extract(agent_meta, '$.turnCost.kind') IS NOT 'value-estimate'
      ELSE 0 END`);
  run(db);
  db.exec('DROP VIEW temp.messages');
}

const SCRIPTED_PREVIEW_SQL_HASH = '6b4ca0236a6043d67a16d2d86b0da57e00288b7239c0bd8941cf95fcee392f61';
const SCRIPTED_PREVIEW_SCRIPT_HASH = 'ea6b10ccbe42659a79d80c5a7a8cc29370750ab0e538b9c86e5c3df66f0bea77';

type PreviewRow = { seq: number; file_name: string; content_hash: string };

function isPreviewStart(seq: number, name: string): boolean {
  return (seq === 177 || seq === 178) && name === String(seq).padStart(4, '0') + '_orca_fork_checkpoints.sql';
}

function previewHistory(db: Database.Database, start: number, version: number): PreviewRow[] {
  const rows = db.prepare('SELECT seq,file_name,content_hash FROM migration_history WHERE seq>=? ORDER BY seq')
    .all(start) as PreviewRow[];
  if (version > (start === 177 ? 179 : 181) || rows.length !== version - start + 1 ||
    rows.some((r, i) => r.seq !== start + i)) throw new Error('Unexpected team fork preview migration history');
  return rows;
}

function isScriptedPreview(row: PreviewRow): boolean {
  return row.seq === 177 && row.file_name === '0177_orca_fork_checkpoints.sql' && row.content_hash === SCRIPTED_PREVIEW_SQL_HASH;
}

function matchesPreview(row: PreviewRow, name: string, hash: string): boolean {
  return row.file_name === String(row.seq).padStart(4, '0') + name.slice(4) && (row.content_hash === hash || isScriptedPreview(row));
}

function reconcileTeamForkPreview(db: Database.Database, options: RunMigrationReplayOptions, version: number): number {
  if (version < 177 || version > 181) return version;
  const candidates = db.prepare('SELECT seq,file_name FROM migration_history WHERE seq IN (177,178) ORDER BY seq')
    .all() as PreviewRow[];
  const start = candidates.find(r => isPreviewStart(r.seq, r.file_name))?.seq;
  if (!start) return version;
  const rows = previewHistory(db, start, version);
  const migrations = listPendingMigrations(options.drizzleDir, start - 1);
  const official = migrations.filter(m => m.seq <= 180);
  if (official.length !== 181 - start) throw new Error('Unexpected team fork migration sequence');
  db.transaction(() => {
    for (const row of rows.reverse()) {
      const target = migrations.find(m => m.seq === 181 + row.seq - start);
      if (!target || target.tsScriptPath || !matchesPreview(row, target.fileName, hashMigrationFile(target.sqlPath)))
        throw new Error('Unexpected team fork preview migration identity');
      db.prepare('UPDATE migration_history SET seq=?,file_name=?,content_hash=? WHERE seq=?').run(target.seq, target.fileName, hashMigrationFile(target.sqlPath), row.seq);
    }
    runMigrationReplay(db, { ...options, currentVersion: 176, pending: official });
    writeSchemaVersion(db, version + 181 - start);
  })();
  return version + 181 - start;
}

export function runMigrationReplay(
  db: Database.Database,
  options: RunMigrationReplayOptions,
): MigrationReplayResult {
  const currentVersion = options.currentVersion ?? readSchemaVersion(db);
  const reconciled = reconcileTeamForkPreview(db, options, currentVersion);
  const pending = (options.pending ?? listPendingMigrations(options.drizzleDir, reconciled)).filter(m => m.seq > reconciled);
  const scriptLoader = options.scriptLoader ?? loadScriptWithRequire;

  for (const migration of pending) {
    options.onMigrationStart?.(migration);
    const startedAt = Date.now();
    const sql = fs.readFileSync(migration.sqlPath, 'utf-8');
    const contentHash = hashMigrationContent(sql);
    const tx = db.transaction(() => {
      if (!FROZEN_REPLAY_DEFECT_GUARDS[migration.fileName]?.(db)) {
        db.exec(sql);
      }
      if (migration.tsScriptPath) {
        const script = scriptLoader(migration.tsScriptPath) as {
          run?: (db: Database.Database) => void;
        };
        if (typeof script?.run !== 'function') {
          throw new Error(`${migration.fileName} 同名 TS 脚本未导出 run()`);
        }
        runMigrationCompanion(db, migration, script.run);
      }
      writeSchemaVersion(db, migration.seq);
      writeMigrationHistory(
        db,
        migration.seq,
        migration.fileName,
        contentHash,
        options.onMigrationHistoryWriteFailed,
      );
    });
    tx();
    options.onMigrationApplied?.(migration, Date.now() - startedAt);
  }

  return {
    currentVersion,
    finalVersion: pending.at(-1)?.seq ?? reconciled,
    applied: pending,
  };
}

function loadScriptWithRequire(scriptPath: string): unknown {
  return createRequire(import.meta.url)(scriptPath);
}

function writeSchemaVersion(db: Database.Database, seq: number): void {
  db.prepare(
    `INSERT INTO migration_meta (key, value)
     VALUES ('schema_version', ?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
  ).run(String(seq));
}

function writeMigrationHistory(
  db: Database.Database,
  seq: number,
  fileName: string,
  contentHash: string,
  onFailure?: (failure: MigrationHistoryWriteFailure) => void,
): void {
  try {
    db.prepare(
      `INSERT OR REPLACE INTO migration_history (seq, file_name, content_hash, applied_at)
       VALUES (?, ?, ?, ?)`,
    ).run(seq, fileName, contentHash, Date.now());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!(seq < 26 && msg === 'no such table: migration_history')) {
      onFailure?.({ seq, fileName, contentHash, error: err });
    }
  }
}
