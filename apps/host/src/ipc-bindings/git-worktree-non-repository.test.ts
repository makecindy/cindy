import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import type { PathLike } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { recentWorkdirs, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { gitWorktreeIpcBindings } from './git-worktree.ts';

type Entry = { kind?: 'directory' | 'file' | 'link'; lstat?: string; access?: string };

const owner = { dataOwnerId: 'synthetic-a', ownerGeneration: 1 };
const repo = path.join(os.tmpdir(), 'cindy-synthetic-project');
const healthy: Record<string, Entry> = {
  '.git': { kind: 'directory' }, HEAD: { kind: 'file' }, objects: { kind: 'directory' }, refs: { kind: 'directory' },
};

function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const db = new Database(':memory:');
  t.after(() => db.close());
  for (const table of [sessions, recentWorkdirs]) {
    db.exec('CREATE TABLE ' + getTableName(table) + ' (' + Object.values(getTableColumns(table))
      .map(column => column.name + ' ' + column.getSQLType()).join(',') + ')');
  }
  db.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, 1)').run(repo);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(client, owner.dataOwnerId);
  t.after(() => clearCurrentDbClient(client));

  const state = { entries: {} as Record<string, Entry>, touched: [] as string[], beforeRead: async () => {} };
  const inside = (target: PathLike) => String(target) === repo || String(target).startsWith(repo + path.sep);
  const find = (target: PathLike) => {
    state.touched.push(path.relative(repo, String(target)));
    return state.entries[path.basename(String(target))];
  };
  const fail = (code: string) => { throw Object.assign(new Error('synthetic'), { code }); };
  const { lstat, access, realpath } = fsp;
  const { spawn, execFile } = childProcess;
  const nonRepositoryGit = ['-e', "process.stderr.write('fatal: not a git repository (or any of the parent directories): .git\\n');process.exitCode=128"];
  const mocks = [
    context.mock.method(fsp, 'realpath', async (target: PathLike) => inside(target) ? String(target) : realpath(target)),
    context.mock.method(fsp, 'lstat', async (target: PathLike) => {
      if (!inside(target)) return lstat(target);
      const entry = find(target);
      await state.beforeRead();
      if (!entry || entry.lstat) return fail(entry?.lstat ?? 'ENOENT');
      return { isDirectory: () => entry.kind === 'directory', isFile: () => entry.kind === 'file', isSymbolicLink: () => entry.kind === 'link' };
    }),
    context.mock.method(fsp, 'access', async (target: PathLike, mode?: number) => {
      if (!inside(target)) return access(target, mode);
      const code = find(target)?.access;
      if (code) fail(code);
    }),
    context.mock.method(childProcess, 'spawn', (file: string, args: readonly string[], options: childProcess.SpawnOptions) =>
      path.basename(file) === 'git'
        ? spawn(process.execPath, nonRepositoryGit, { ...options, cwd: os.tmpdir() })
        : spawn(file, args, options)),
    context.mock.method(childProcess, 'execFile', (file: string, args: readonly string[], options: childProcess.ExecFileOptions,
      callback: (error: childProcess.ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => void) =>
      path.basename(file) === 'git'
        ? execFile(process.execPath, nonRepositoryGit, { ...options, cwd: os.tmpdir() }, callback)
        : execFile(file, args, options, callback)),
  ];
  syncBuiltinESMExports();
  t.after(() => { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); });

  const unexpected = () => { throw new Error('unexpected worktree access'); };
  const bindings = gitWorktreeIpcBindings({
    assertWritable: unexpected, profileHoldGeneration: () => 0, listWorktreeProvisioning: unexpected,
    getWorktree: () => ({ browse: {
      checkoutAdmission: () => async () => true,
      storageOverview: async () => ({ repos: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false }),
    } }),
    isOwnerCurrent: () => true, isOwnerBoundaryPending: () => false,
  } as unknown as Parameters<typeof gitWorktreeIpcBindings>[0]);
  const overview = async (entries: Record<string, Entry>, cacheOnly = false) => {
    state.entries = entries;
    state.touched = [];
    const context = { owner, signal: new AbortController().signal } as Parameters<(typeof bindings)[string]>[1];
    return await bindings['worktree:storage-overview:v3']([true, cacheOnly, 'synthetic-view', repo, { forceRefresh: true }], context) as
      { repos: unknown[]; unavailableCount?: number };
  };
  return { t, state, overview };
}

test('Host reports a selected project as unchecked when Git could not read its metadata', { timeout: 30_000 }, async context => {
  const { overview } = fixture(context);
  const denied: Record<string, Record<string, Entry>> = {
    'closed .git': { '.git': { kind: 'directory' }, HEAD: { lstat: 'EACCES' }, objects: { lstat: 'EACCES' }, refs: { lstat: 'EACCES' } },
    'unreadable HEAD': { ...healthy, HEAD: { kind: 'file', access: 'EACCES' } },
    'closed objects': { ...healthy, objects: { kind: 'directory', access: 'EACCES' } },
    'closed refs': { ...healthy, refs: { kind: 'directory', access: 'EPERM' } },
  };
  for (const [state, entries] of Object.entries(denied)) {
    const result = await overview(entries);
    assert.equal(result.unavailableCount, 1, state);
    assert.ok(!JSON.stringify(result).includes(repo), state);
  }
});

test('Host keeps a confirmed non-repository out of the unchecked count without following links', { timeout: 30_000 }, async context => {
  const { state, overview } = fixture(context);
  const plain: Record<string, Record<string, Entry>> = {
    'no .git': {}, 'empty .git': { '.git': { kind: 'directory' } }, 'invalid .git': healthy,
    '.git link': { ...healthy, '.git': { kind: 'link' }, HEAD: { lstat: 'EACCES' } },
  };
  for (const [name, entries] of Object.entries(plain)) {
    assert.equal((await overview(entries)).unavailableCount, undefined, name);
    assert.equal(state.touched[0], '.git', name);
    if (name === '.git link') assert.deepEqual(state.touched, ['.git']);
  }
});

test('Host stops waiting for a hanging metadata check when the view closes', { timeout: 30_000 }, async context => {
  const { t, state, overview } = fixture(context);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  state.beforeRead = () => { started.resolve(); return release.promise; };
  const pending = overview(healthy);
  await Promise.race([started.promise, pending.then(() => { throw new Error('metadata was not checked'); })]);
  await overview(healthy, true);
  assert.equal((await pending).unavailableCount, 1);
});
