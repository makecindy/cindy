import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listIsoBackups, pruneIsoBackupsToBudget } from '../backup';
import { configureBetaBackupPin, releaseBetaBackupPin } from '../betaBackupPin';
import { prepareBackupDiskSpace, runMigrations } from '../migrate';
import { readSchemaVersion } from '../migrationRunner';
import { configureMigrationRuntime } from '../migrationRuntime';

const tables = `
  CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE migration_history(seq INTEGER PRIMARY KEY, file_name TEXT, content_hash TEXT, applied_at INTEGER);
  CREATE TABLE messages(body TEXT);
`;
const zeroBudget = { maxCount: 0, maxTotalBytes: 0, keepNewest: false };

let root: string;
let file: string;
let drizzleDir: string;
let db: Database.Database;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-beta-backup-'));
  file = path.join(root, 'owner.db');
  drizzleDir = path.join(root, 'drizzle');
  fs.mkdirSync(drizzleDir);
  configureMigrationRuntime({ drizzleDir, isPackaged: true });
  db = new Database(file);
  db.pragma('journal_mode=WAL');
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
});

afterEach(() => {
  configureBetaBackupPin(() => false);
  vi.useRealTimers();
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function seed() {
  db.exec(tables + `
    INSERT INTO migration_meta VALUES('schema_version', '110');
    INSERT INTO messages VALUES('before beta');
  `);
}

async function migrate(seq: number, sql = `INSERT INTO messages VALUES('version ${seq}')`) {
  fs.writeFileSync(path.join(drizzleDir, `0${seq}_fixture.sql`), sql);
  await runMigrations(db, file);
}

function snapshotVersion(backupPath: string) {
  const copy = path.join(root, 'probe-' + path.basename(backupPath));
  fs.copyFileSync(backupPath, copy);
  const snapshot = new Database(copy, { readonly: true, fileMustExist: true });
  try {
    expect(snapshot.pragma('quick_check', { simple: true })).toBe('ok');
    expect(snapshot.prepare('SELECT body FROM messages LIMIT 1').pluck().get()).toBe('before beta');
    return readSchemaVersion(snapshot);
  } finally {
    snapshot.close();
  }
}

it('protects the original WAL snapshot across repeated Beta migrations, including timestamp collisions', async () => {
  seed();
  configureBetaBackupPin(() => true);
  await migrate(111);
  const [first] = listIsoBackups(file);
  const bytes = fs.readFileSync(first);
  await migrate(112);
  await migrate(113);
  await migrate(114);
  const backups = listIsoBackups(file);
  expect(backups).toHaveLength(3);
  expect(backups.map(snapshotVersion)).toEqual([110, 112, 113]);
  expect(fs.readFileSync(first)).toEqual(bytes);
  expect(readSchemaVersion(db)).toBe(114);

  configureBetaBackupPin(() => false);
  const size = fs.statSync(first).size;
  expect(pruneIsoBackupsToBudget(file, { maxCount: 3, maxTotalBytes: size * 2 })).toEqual([backups[1]]);
  expect(listIsoBackups(file)).toEqual([first, backups[2]]);
  releaseBetaBackupPin(file);
  releaseBetaBackupPin(file);
  expect(listIsoBackups(file)).toEqual([first, backups[2]]);
  expect(pruneIsoBackupsToBudget(file, { ...zeroBudget, keepNewest: true })).toEqual([first]);
});

it('preserves both pinned and newest backups on low disk and keeps the original backup failure', async () => {
  seed();
  configureBetaBackupPin(() => true);
  await migrate(111);
  await migrate(112);
  await migrate(113);
  const [first, , newest] = listIsoBackups(file);
  fs.writeFileSync(newest + '-wal', '');
  vi.spyOn(fs, 'statfsSync').mockReturnValue({ bsize: 4096, bavail: 0 } as fs.StatsFs);
  expect(prepareBackupDiskSpace(file)).toContain('磁盘空间不足');
  expect(listIsoBackups(file)).toEqual([first, newest]);
  const failure = Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' });
  vi.spyOn(db, 'backup').mockRejectedValueOnce(failure);
  await expect(migrate(114)).rejects.toMatchObject({
    message: expect.stringContaining('磁盘空间不足'),
    code: failure.code,
    cause: failure,
  });
  expect(listIsoBackups(file)).toEqual([first, newest]);
  expect(snapshotVersion(first)).toBe(110);
  expect(snapshotVersion(newest)).toBe(112);
  expect(readSchemaVersion(db)).toBe(113);
});

it('does not clobber a previous backup if the first Beta online backup fails at the same timestamp', async () => {
  seed();
  await migrate(111);
  const [previous] = listIsoBackups(file);
  const bytes = fs.readFileSync(previous);
  configureBetaBackupPin(() => true);
  const failure = Object.assign(new Error('backup read failed'), { code: 'SQLITE_IOERR_READ' });
  vi.spyOn(db, 'backup').mockRejectedValueOnce(failure);
  await expect(migrate(112)).rejects.toMatchObject({ cause: failure, code: failure.code });
  expect(fs.readFileSync(previous)).toEqual(bytes);
  expect(readSchemaVersion(db)).toBe(111);
  await migrate(112);
  expect(pruneIsoBackupsToBudget(file, zeroBudget)).toEqual([previous]);
  expect(listIsoBackups(file).map(snapshotVersion)).toEqual([111]);
});

it('releases only this database’s marker and tolerates release errors', async () => {
  seed();
  configureBetaBackupPin(() => true);
  await migrate(111);
  const [first] = listIsoBackups(file);
  const unrelated = path.join(root, 'other.db.beta-backup-pin.2026-01-01T00-00-00-000Z');
  const unknown = file + '.beta-backup-pin.2026-01-01T00-00-00-999Z';
  fs.writeFileSync(unrelated, '');
  fs.writeFileSync(unknown, 'unrelated content');
  vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('busy'); });
  releaseBetaBackupPin(file);
  expect(pruneIsoBackupsToBudget(file, zeroBudget)).toEqual([]);
  releaseBetaBackupPin(file);
  expect(pruneIsoBackupsToBudget(file, zeroBudget)).toEqual([first]);
  expect(fs.existsSync(unrelated)).toBe(true);
  expect(fs.readFileSync(unknown, 'utf8')).toBe('unrelated content');
});

it('retains the first snapshot if the migration rolls back and is retried', async () => {
  seed();
  configureBetaBackupPin(() => true);
  await expect(migrate(111, 'INSERT INTO absent_table VALUES(1)')).rejects.toMatchObject({ code: 'SQLITE_ERROR' });
  const [first] = listIsoBackups(file);
  expect(readSchemaVersion(db)).toBe(110);
  await migrate(111);
  pruneIsoBackupsToBudget(file, zeroBudget);
  expect(listIsoBackups(file)).toEqual([first]);
  expect(snapshotVersion(first)).toBe(110);
  expect(readSchemaVersion(db)).toBe(111);
});

it('does not pin a new database even if setting WAL mode has already created a file', async () => {
  configureBetaBackupPin(() => true);
  await migrate(111, tables + 'CREATE TABLE task_tags(id TEXT,name TEXT,color TEXT,revision INTEGER,favorite_order INTEGER,sort_order INTEGER)');
  expect(readSchemaVersion(db)).toBe(111);
  expect(pruneIsoBackupsToBudget(file, zeroBudget)).toHaveLength(1);
  expect(listIsoBackups(file)).toEqual([]);
});

it.each(['disabled', 'configuration error', 'marker write error'])(
  'keeps normal backup and migration semantics with %s',
  async scenario => {
    seed();
    if (scenario === 'configuration error') configureBetaBackupPin(() => { throw new Error('unavailable'); });
    if (scenario === 'marker write error') {
      configureBetaBackupPin(() => true);
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((name, data, options) => {
        if (String(name).startsWith(file + '.beta-backup-pin.')) throw new Error('access denied');
        write(name, data, options);
      });
    }
    await migrate(111);
    expect(readSchemaVersion(db)).toBe(111);
    expect(listIsoBackups(file).map(snapshotVersion)).toEqual([110]);
    expect(pruneIsoBackupsToBudget(file, zeroBudget)).toHaveLength(1);
  },
);
