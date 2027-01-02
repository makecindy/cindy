import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureUserDataDir } from '../../userDataPath.js';
import { getCleanBackupPath } from '../backup';
import { configureLocalDbHostUi } from '../hostUi.js';
import { closeDb, ensureReady, getDbPathForUser, getRawDb } from '../index.js';
import { configureMigrationRuntime } from '../migrationRuntime.js';
import { migrationRuntimeManifestPath, readMigrationStartVersion } from '../migrationRunner';
import { configureSqliteVecExtPath } from '../sqliteVecLoader.js';

vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }), maskPath: (value: string) => value }));

const owner = 'synthetic-restore-owner';
let root: string;
let file: string;

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-restore-startup-')));
  configureUserDataDir(root);
  configureMigrationRuntime({ drizzleDir: path.resolve('drizzle'), isPackaged: true });
  const library = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so';
  configureSqliteVecExtPath(path.resolve('native/sqlite-vec', process.platform + '-' + process.arch, library));
  configureLocalDbHostUi({
    isPackaged: () => true, reportFatal: vi.fn(), broadcast: vi.fn(), exitApp: vi.fn(),
    showMessageBoxSync: () => 1, showInfo: vi.fn(),
  });
  file = getDbPathForUser(owner);
  expect(await ensureReady(owner)).toEqual({ ready: true });
});

afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('restores a clean message instead of replaying the later delete after startup detects a damaged page size', async () => {
  const db = getRawDb();
  db.exec(`
    INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','title',1,1);
    INSERT INTO messages(id,client_id,session_id,role,content,created_at) VALUES('m','m','s','user','backup',1);
  `);
  await db.backup(getCleanBackupPath(file));
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec("DELETE FROM messages WHERE id='m'");
  const main = fs.readFileSync(file);
  const wal = fs.readFileSync(file + '-wal');
  const shm = fs.readFileSync(file + '-shm');
  closeDb({ skipOptimize: true });
  main.writeUInt16BE(main.readUInt16BE(16) / 2, 16);
  fs.writeFileSync(file, main);
  fs.writeFileSync(file + '-wal', wal);
  fs.writeFileSync(file + '-shm', shm);

  expect(await ensureReady(owner)).toEqual({ ready: true });
  expect(getRawDb().prepare("SELECT content FROM messages WHERE id='m'").pluck().get()).toBe('backup');
  expect(getRawDb().pragma('integrity_check', { simple: true })).toBe('ok');
  expect(fs.existsSync(file + '.restore-pending')).toBe(false);
});

it.each(['ahead', 'malformed'])('does not publish a runtime manifest for a database with %s version', async kind => {
  const db = getRawDb();
  const current = readMigrationStartVersion(db);
  const value = kind === 'ahead' ? String(current + 1) : current + 'invalid';
  db.prepare("UPDATE migration_meta SET value=? WHERE key='schema_version'").run(value);
  closeDb({ skipOptimize: true });
  const manifest = migrationRuntimeManifestPath(file);
  fs.unlinkSync(manifest);
  expect(await ensureReady(owner)).toMatchObject({ ready: false, error: { code: 'MIGRATE_FAILED' } });
  expect(fs.existsSync(manifest)).toBe(false);
});
