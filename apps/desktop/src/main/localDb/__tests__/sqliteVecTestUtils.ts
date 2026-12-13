import type Database from 'better-sqlite3';
import path from 'node:path';

const vecLibraries: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'vec0.dylib',
  win32: 'vec0.dll',
  linux: process.arch === 'x64' || process.arch === 'arm64' ? 'vec0.so' : undefined,
};
const vecLibrary = vecLibraries[process.platform];

export const supportsBundledSqliteVec = vecLibrary !== undefined;

export function loadSqliteVec(db: Database.Database): void {
  const platformDir = `${process.platform}-${process.arch}`;
  if (!vecLibrary) throw new Error(`No bundled sqlite-vec for ${platformDir}`);
  db.loadExtension(path.resolve(__dirname, '../../../..', 'native', 'sqlite-vec', platformDir, vecLibrary));
}
