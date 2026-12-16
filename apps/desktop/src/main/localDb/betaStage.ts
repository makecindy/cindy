import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createBetterSqliteDatabase } from './betterSqliteFactory';
import { migrateBetaStage } from './betaStageCore';
import { migrationRuntimeManifestPath } from './migrationRunner';
import { getMigrationRuntimeConfig } from './migrationRuntime';
import { resolveSqliteVecExtPath } from './sqliteVecLoader';

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('BETA_RECOVERY_UNSAFE_STAGE');
}

function checkNoJournals(file: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    check(!fs.lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false }));
  }
}

function checkIsolated(target: string) {
  checkNoJournals(target);
  check(!fs.lstatSync(migrationRuntimeManifestPath(target), { bigint: true, throwIfNoEntry: false }));
  check(!fs.lstatSync(target + '.native-usd-estimates.json', { bigint: true, throwIfNoEntry: false }));
}

function verifyIdentity(file: string, expected: fs.BigIntStats) {
  const actual = fs.lstatSync(file, { bigint: true });
  check(actual.isFile() && actual.nlink === 1n && actual.ino &&
    actual.dev === expected.dev && actual.ino === expected.ino);
  return actual;
}

async function copySnapshot(backup: string, output: fs.promises.FileHandle) {
  check(path.isAbsolute(backup));
  checkNoJournals(backup);
  const before = fs.lstatSync(backup, { bigint: true });
  check(before.isFile() && before.nlink === 1n && before.size > 0n);
  const source = await fs.promises.open(backup, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    verifyIdentity(backup, await source.stat({ bigint: true }));
    await pipeline(source.createReadStream(), output.createWriteStream());
    const after = verifyIdentity(backup, before);
    check(after.size === before.size && after.mtimeNs === before.mtimeNs);
    checkNoJournals(backup);
    return before.size;
  } finally {
    await source.close();
  }
}

export async function stageBetaDatabase(target: string, backup: string | null, schema: number): Promise<void> {
  check(path.isAbsolute(target) && target === target.trim() && Number.isSafeInteger(schema) && schema >= 0);
  const { drizzleDir } = getMigrationRuntimeConfig();
  const extension = resolveSqliteVecExtPath();
  checkIsolated(target);
  const output = await fs.promises.open(target, 'wx', 0o600);
  let created: fs.BigIntStats;
  let size: bigint;
  try {
    created = await output.stat({ bigint: true });
    size = backup === null ? 0n : await copySnapshot(backup, output);
  } finally {
    await output.close();
  }
  check(verifyIdentity(target, created).size === size);
  checkIsolated(target);
  const db = createBetterSqliteDatabase(target, { fileMustExist: true });
  try {
    db.loadExtension(extension);
    migrateBetaStage(db, drizzleDir, schema, backup !== null);
  } finally {
    db.close();
  }
  verifyIdentity(target, created);
  checkIsolated(target);
}
