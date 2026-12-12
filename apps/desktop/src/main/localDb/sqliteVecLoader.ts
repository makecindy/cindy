import type Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';

import { createLogger } from '../logger';

const log = createLogger('localDb/sqliteVec');

export interface SqliteVecLoadResult {
  loaded: boolean;
  version?: string;
  error?: string;
  expectedPath?: string;
}

let _lastResult: SqliteVecLoadResult | null = null;

function platformDir(): string {
  return `${process.platform}-${process.arch}`;
}

function libFilename(): string {
  if (process.platform === 'win32') return 'vec0.dll';
  if (process.platform === 'linux') return 'vec0.so';
  return 'vec0.dylib';
}

export function resolveDesktopSqliteVecExtPath(isPackaged: boolean): string {
  const relPath = path.join('native', 'sqlite-vec', platformDir(), libFilename());
  if (isPackaged) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', relPath);
  }
  return path.resolve(__dirname, '..', '..', relPath);
}

let configuredExtPath: string | null = null;

export function configureSqliteVecExtPath(extPath: string): void {
  configuredExtPath = extPath;
}

export function resolveSqliteVecExtPath(): string {
  if (!configuredExtPath) {
    throw new Error(
      'sqlite-vec extension path is not configured; call configureSqliteVecExtPath() during startup',
    );
  }
  return configuredExtPath;
}

export function loadSqliteVec(db: Database.Database): SqliteVecLoadResult {
  const extPath = resolveSqliteVecExtPath();

  if (!fs.existsSync(extPath)) {
    const result: SqliteVecLoadResult = {
      loaded: false,
      error: `sqlite-vec binary not found at expected path`,
      expectedPath: extPath,
    };
    _lastResult = result;
    return result;
  }

  try {
    db.loadExtension(extPath);
    const row = db.prepare('SELECT vec_version() as v').get() as { v: string } | undefined;
    const version = row?.v ?? 'unknown';
    const result: SqliteVecLoadResult = { loaded: true, version };
    _lastResult = result;
    return result;
  } catch (err) {
    const result: SqliteVecLoadResult = {
      loaded: false,
      error: err instanceof Error ? err.message : String(err),
      expectedPath: extPath,
    };
    _lastResult = result;
    log.error(
      JSON.stringify({
        event: 'localDb.sqliteVec.loadError',
        extPath,
        error: result.error,
      }),
    );
    return result;
  }
}

export function getSqliteVecState(): SqliteVecLoadResult | null {
  return _lastResult;
}

export function isSqliteVecAvailable(): boolean {
  return _lastResult?.loaded === true;
}

export function getSqliteVecVersion(): string | undefined {
  return _lastResult?.loaded ? _lastResult.version : undefined;
}

export function resetSqliteVecState(): void {
  _lastResult = null;
}
