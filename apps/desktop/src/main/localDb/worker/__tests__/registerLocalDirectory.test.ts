import { drizzle } from 'drizzle-orm/better-sqlite3';
import { createDbClientForHandle } from '../../client/createDbClientForHandle.js';
import { verifyRelocatedTaskWorkdir } from '../../relocatedTaskWorkdir.js';
import Database from 'better-sqlite3';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { registerLocalDirectory } from '../opHandlers/registerLocalDirectory.js';
import { tx } from '../opHandlers/tx.js';

let root: string;
let oldPath: string;
let newPath: string;
let db: Database.Database;

function register(path: string, configuredKeys: string[] = []) {
  const stat = lstatSync(path, { bigint: true });
  return tx(db, { name: 'recentWorkdirs.registerDirectory', args: {
    path, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':'), lastUsedAt: 123, foldCase: false, configuredKeys,
  } });
}

function projectFor(id: string) {
  return db.prepare('SELECT project_dir FROM sessions WHERE id = ?').pluck().get(id);
}

function aliasPath() {
  return db.prepare("SELECT project_key FROM project_aliases WHERE alias = 'Studio'").pluck().get();
}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'cindy-project-rename-'));
  oldPath = join(root, 'Original');
  newPath = join(root, 'Renamed');
  mkdirSync(oldPath);
  db = new Database(join(root, 'catalog.sqlite'));
  db.exec(`CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY, directory_identity TEXT, last_used_at INTEGER);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, project_dir TEXT, working_dir TEXT,
      remote_host_id TEXT, workspace_kind TEXT DEFAULT 'project');
    CREATE TABLE relocated_task_workdirs(relocated INTEGER DEFAULT 0 NOT NULL, session_id TEXT PRIMARY KEY, working_dir TEXT NOT NULL, directory_identity TEXT);
    CREATE TABLE project_aliases(project_key TEXT PRIMARY KEY, alias TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, content TEXT);`);
  register(oldPath);
  const task = db.prepare('INSERT INTO sessions(id, project_dir, working_dir, remote_host_id) VALUES (?, ?, ?, ?)');
  task.run('history', oldPath, oldPath, null);
  task.run('worktree', null, join(oldPath, '.cindy-worktrees', 'branch'), null);
  task.run('remote', oldPath, oldPath, 'other-host');
  db.prepare('INSERT INTO project_aliases VALUES (?, ?)').run('local:' + oldPath, 'Studio');
  db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run('message', 'history', 'original text');
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it('reopens a renamed project after restart, retaining task, message, alias and independent execution paths', () => {
  db.close();
  renameSync(oldPath, newPath);
  db = new Database(join(root, 'catalog.sqlite'));
  expect(register(newPath)).toEqual(['history', 'worktree']);
  expect(register(newPath)).toBeNull();
  expect(projectFor('history')).toBe(newPath);
  expect(projectFor('worktree')).toBe(newPath);
  expect(projectFor('remote')).toBe(oldPath);
  expect(aliasPath()).toBe('local:' + newPath);
  expect(db.prepare('SELECT path FROM recent_workdirs').pluck().all()).toEqual([newPath]);
  expect(db.prepare('SELECT * FROM messages').get()).toEqual({ id: 'message', session_id: 'history', content: 'original text' });
  expect(db.prepare("SELECT working_dir FROM sessions WHERE id = 'worktree'").pluck().get())
    .toBe(join(oldPath, '.cindy-worktrees', 'branch'));
});

it.each(['legacy', 'multiple candidates', 'different directory', 'occupied destination', 'reused source'] as const)(
  'retains the original project and alias for %s', (scenario) => {
    renameSync(oldPath, newPath);
    if (scenario === 'legacy') db.exec('UPDATE recent_workdirs SET directory_identity = NULL');
    if (scenario === 'multiple candidates') db.prepare(`INSERT INTO recent_workdirs
      SELECT ?, directory_identity, last_used_at FROM recent_workdirs`).run(join(root, 'Other'));
    if (scenario === 'different directory') {
      renameSync(newPath, join(root, 'Offline'));
      mkdirSync(newPath);
    }
    if (scenario === 'occupied destination') {
      db.prepare("INSERT INTO sessions(id,project_dir) VALUES ('another',?)").run(newPath);
    }
    if (scenario === 'reused source') {
      mkdirSync(oldPath);
      register(oldPath);
      db.prepare("INSERT INTO sessions(id,project_dir) VALUES ('replacement',?)").run(oldPath);
      renameSync(oldPath, join(root, 'other-folder'));
    }
    expect(register(newPath)).toBeNull();
    expect(projectFor('history')).toBe(oldPath);
    expect(aliasPath()).toBe('local:' + oldPath);
    expect(db.prepare('SELECT path FROM recent_workdirs').pluck().all()).toEqual(expect.arrayContaining([oldPath, newPath]));
  },
);

it('recognizes a spelling-only rename when the filesystem still resolves the old spelling', () => {
  const lower = join(root, 'original');
  renameSync(oldPath, lower);
  expect(register(lower)).toEqual(['history', 'worktree']);
  expect(aliasPath()).toBe('local:' + lower);
});

it.each(['source', 'destination'])('keeps both projects separate when the %s has path-scoped settings', side => {
  renameSync(oldPath, newPath);
  const configured = side === 'source' ? oldPath : newPath;
  expect(register(newPath, ['local:' + configured])).toBeNull();
  expect(projectFor('history')).toBe(oldPath);
  expect(aliasPath()).toBe('local:' + oldPath);
  expect(db.prepare('SELECT count(*) FROM relocated_task_workdirs').pluck().get()).toBe(0);
});

it('blocks resume in a missing or replaced directory and preserves the original worktree binding', async () => {
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  const independent = join(root, 'separate');
  mkdirSync(independent);
  db.prepare("UPDATE sessions SET project_dir = ?, working_dir = ? WHERE id = 'worktree'").run(oldPath, independent);
  expect(await verifyRelocatedTaskWorkdir('worktree', independent, client)).toBe(false);
  renameSync(oldPath, newPath);
  expect(register(newPath)).toContain('history');
  await expect(verifyRelocatedTaskWorkdir('history', oldPath, client)).rejects.toThrow('已不存在');
  mkdirSync(oldPath);
  await expect(verifyRelocatedTaskWorkdir('history', oldPath, client)).rejects.toThrow('已指向其他目录');
  expect(await verifyRelocatedTaskWorkdir('worktree', independent, client)).toBe(true);
  renameSync(independent, join(root, 'original-worktree'));
  mkdirSync(independent);
  await expect(verifyRelocatedTaskWorkdir('worktree', independent, client)).rejects.toThrow('已指向其他目录');
});

it('leaves an independent directory unconfirmed when first seen after the rename', async () => {
  const independent = join(root, 'unconfirmed');
  mkdirSync(independent);
  db.prepare("UPDATE sessions SET project_dir = ?, working_dir = ? WHERE id = 'worktree'").run(oldPath, independent);
  renameSync(oldPath, newPath);
  expect(register(newPath)).toContain('worktree');
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  await expect(verifyRelocatedTaskWorkdir('worktree', independent, client)).rejects.toThrow('身份无法确认');
});

it('matches Windows worktree separators independently of case folding', () => {
  const source = String.raw`Q:\Projects\Original`;
  const destination = 'Q:/Projects/Renamed';
  const cwd = source + String.raw`\.cindy-worktrees\branch`;
  db.prepare('UPDATE recent_workdirs SET path = ? WHERE path = ?').run(source, oldPath);
  db.prepare("UPDATE sessions SET working_dir = ? WHERE id = 'worktree'").run(cwd);
  const stat = lstatSync(oldPath, { bigint: true });
  const relocated = registerLocalDirectory(db, {
    path: destination, identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':'), lastUsedAt: 124, foldCase: false,
  }, candidate => {
    if (candidate === destination) return stat;
    throw Object.assign(new Error('Missing original directory'), { code: 'ENOENT' });
  }, candidate => candidate, ['.cindy-worktrees']);
  expect(relocated).toEqual(['worktree']);
  expect(projectFor('worktree')).toBe(destination);
  expect(db.prepare("SELECT working_dir FROM sessions WHERE id = 'worktree'").pluck().get()).toBe(cwd);
});
