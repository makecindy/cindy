import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recoverInterruptedRestore } from '../restoreSnapshotCore';
import { getCleanBackupPath, tryRestoreWithFallback } from '../backup';

let root: string;
let file: string;
let drizzle: string;
const suffixes = ['', '-journal', '-wal', '-shm'];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-restore-'));
  file = path.join(root, 'owner.db');
  drizzle = path.join(root, 'drizzle');
  fs.mkdirSync(drizzle);
  fs.writeFileSync(path.join(drizzle, '0000_init.sql'), 'SELECT 1;\n');
  const db = new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY);
      CREATE TABLE messages (id TEXT PRIMARY KEY);
      INSERT INTO migration_meta VALUES ('schema_version', '0');
      INSERT INTO messages VALUES ('backup');
    `);
    await db.backup(getCleanBackupPath(file));
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec("INSERT INTO messages VALUES ('wal-only')");
    const snapshot = ['', '-wal', '-shm'].map(suffix => fs.readFileSync(file + suffix));
    db.close();
    fs.writeFileSync(file, snapshot[0]);
    fs.writeFileSync(file + '-wal', snapshot[1]);
    fs.writeFileSync(file + '-shm', snapshot[2]);
    fs.writeFileSync(file + '-journal', 'rollback');
  } finally {
    if (db.open) db.close();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function originals() {
  return suffixes.map(suffix => fs.readFileSync(file + suffix));
}

function failRename(block: (from: string, to: string) => boolean) {
  const rename = fs.renameSync;
  return vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (block(String(from), String(to))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    rename(from, to);
  });
}

it.each(['-shm', 'main'])('preserves committed WAL data when moving %s fails', failure => {
  const before = originals();
  const iso = file + '.bak.2026-01-01T00-00-00-000Z';
  fs.copyFileSync(getCleanBackupPath(file), iso);
  let attempts = 0;
  failRename((from, to) => {
    if (failure === 'main' ? to !== file : from !== file + '-shm') return false;
    attempts++;
    return true;
  });
  expect(tryRestoreWithFallback(file, drizzle)).toBeNull();
  expect(attempts).toBe(4);
  expect(originals()).toEqual(before);
  const reopened = new Database(file, { fileMustExist: true });
  try {
    expect(reopened.prepare('SELECT id FROM messages ORDER BY id').pluck().all()).toEqual(['backup', 'wal-only']);
  } finally {
    reopened.close();
  }
});

it('rejects a corrupt clean backup without touching the target or its sidecars', () => {
  const before = originals();
  fs.writeFileSync(getCleanBackupPath(file), Buffer.alloc(2048, 0xee));
  expect(tryRestoreWithFallback(file, drizzle)).toBeNull();
  expect(originals()).toEqual(before);
});

it('retries a blocked rollback only with a writer lease and never overwrites new sidecars', () => {
  const before = originals();
  const blocked = failRename((_from, to) => to === file || to === file + '-wal');
  expect(tryRestoreWithFallback(file, drizzle)).toBeNull();
  blocked.mockRestore();
  expect(() => recoverInterruptedRestore(file, false)).toThrow('DB_RESTORE_UNVERIFIED');
  expect(fs.existsSync(file + '-wal')).toBe(false);
  fs.writeFileSync(file + '-wal', 'other writer');
  expect(() => recoverInterruptedRestore(file, true)).toThrow('DB_RESTORE_UNVERIFIED');
  expect(fs.readFileSync(file + '-wal', 'utf8')).toBe('other writer');
  fs.unlinkSync(file + '-wal');
  recoverInterruptedRestore(file, true);
  recoverInterruptedRestore(file, true);
  expect(originals()).toEqual(before);
  expect(fs.existsSync(file + '.restore-pending')).toBe(false);
});

it('isolates the old WAL if startup stops after installing the replacement', () => {
  const before = originals();
  expect(tryRestoreWithFallback(file, drizzle)?.source).toBe('clean');
  recoverInterruptedRestore(file, true);
  const archive = fs.readdirSync(root).find(name => name.startsWith('owner.db.restore-archive-'));
  expect(archive).toBeDefined();
  expect(suffixes.map(suffix => fs.readFileSync(path.join(root, archive!, 'original' + suffix)))).toEqual(before);
  expect(fs.existsSync(file + '-wal')).toBe(false);
  const db = new Database(file, { readonly: true });
  try {
    expect(db.prepare('SELECT id FROM messages').pluck().all()).toEqual(['backup']);
  } finally {
    db.close();
  }
});

it('discards the original only after reopen and leaves the new WAL untouched', () => {
  const restored = tryRestoreWithFallback(file, drizzle);
  expect(restored?.source).toBe('clean');
  const db = new Database(file);
  try {
    db.exec("INSERT INTO messages VALUES ('new')");
    const wal = fs.readFileSync(file + '-wal');
    restored!.finish();
    expect(fs.readFileSync(file + '-wal')).toEqual(wal);
    expect(fs.existsSync(file + '.restore-pending')).toBe(false);
  } finally {
    db.close();
  }
});
