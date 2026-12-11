import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';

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

export function hashMigrationFile(filePath: string): string {
  const raw = fs.readFileSync(filePath, 'utf-8');
  const normalized = raw.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function createMigrationRuntimeManifest(drizzleDir: string): MigrationRuntimeManifest {
  return {
    version: 1,
    legacyBaselineVersion: -1,
    migrations: listMigrations(drizzleDir).map((migration) => ({
      seq: migration.seq,
      fileName: migration.fileName,
      sqlHash: hashMigrationFile(migration.sqlPath),
      scriptHash: migration.tsScriptPath ? hashMigrationFile(migration.tsScriptPath) : null,
    })),
  };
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

function runtimeIdentityMatches(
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
  if (existing) {
    const expectedBySeq = new Map(expected.migrations.map((identity) => [identity.seq, identity]));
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
    for (const identity of expected.migrations) {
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
  const files = fs
    .readdirSync(drizzleDir)
    .filter((fileName) => /^\d{4}_.*\.sql$/.test(fileName))
    .sort();

  return files.map<MigrationFile>((fileName) => {
    const seq = parseInt(fileName.slice(0, 4), 10);
    const sqlPath = path.join(drizzleDir, fileName);
    const tsBaseName = fileName.replace(/\.sql$/, '.ts');
    const tsScriptPath = path.join(drizzleDir, 'scripts', tsBaseName);
    return {
      seq,
      fileName,
      sqlPath,
      tsScriptPath: fs.existsSync(tsScriptPath) ? tsScriptPath : undefined,
    };
  });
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

export function listPendingMigrations(drizzleDir: string, currentVersion: number): MigrationFile[] {
  return listMigrations(drizzleDir).filter((migration) => migration.seq > currentVersion);
}

export function checkMigrationCompatibility(
  db: Database.Database,
  drizzleDir: string,
  dbFilePath?: string,
): MigrationCompatibilityReport {
  const strictDatabaseVersion = readSchemaVersionStrict(db);
  const databaseVersion = strictDatabaseVersion ?? -1;
  let migrations: MigrationFile[];
  let expectedHashes: Map<number, string>;
  try {
    migrations = listMigrations(drizzleDir);
    expectedHashes = new Map(
      migrations.map((migration) => [migration.seq, hashMigrationFile(migration.sqlPath)]),
    );
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return {
      compatible: false,
      databaseVersion,
      checkoutVersion: -1,
      issues: [{ kind: 'manifest-unavailable', error }],
    };
  }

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
      const expected = createMigrationRuntimeManifest(drizzleDir);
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

export function runMigrationReplay(
  db: Database.Database,
  options: RunMigrationReplayOptions,
): MigrationReplayResult {
  const currentVersion = options.currentVersion ?? readSchemaVersion(db);
  const pending = options.pending ?? listPendingMigrations(options.drizzleDir, currentVersion);
  const scriptLoader = options.scriptLoader ?? loadScriptWithRequire;

  for (const migration of pending) {
    options.onMigrationStart?.(migration);
    const startedAt = Date.now();
    const sql = fs.readFileSync(migration.sqlPath, 'utf-8');
    const contentHash = hashMigrationFile(migration.sqlPath);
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
    finalVersion: pending.at(-1)?.seq ?? currentVersion,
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
