import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createTaskWorktreeHost } from '../mcp-integrations/createTaskWorktree';
import { captureWorktreeContent } from '../worktree/contentSnapshot';
import { newRecycleRecord, recycleJournalRoot } from '../worktree/recycleJournal';
import type { WorktreeMeta } from '../worktree/types';
import * as registry from '../worktree/worktreeStoreCore';

const h = vi.hoisted(() => ({
  root: '', checkout: '', owner: 'A', switchAt: '', shared: false, direct: false, consumedAtSync: 'unset',
  map: {} as Record<string, WorktreeMeta>, sync: vi.fn(),
}));
vi.mock('../userDataPath', () => ({ getUserDataDir: () => h.root, getAppDataDir: () => h.root }));
vi.mock('../localDb/ipc/sessions', () => ({ broadcastWorktreeChanged: vi.fn() }));
vi.mock('../maker-ipc/handoffSourceResolvers', () => ({ handoffSourceResolvers: {} }));
vi.mock('../worktree/worktreeStore', () => import('../worktree/worktreeStoreCore'));
vi.mock('../worktree/liveSessionRefs', async importOriginal => ({
  ...await importOriginal<typeof import('../worktree/liveSessionRefs')>(),
  loadLiveSessionPathKeys: async () => new Set(),
}));
vi.mock('../worktree/legacyRuntimeGuard', () => ({
  withLegacyWorktreeRuntimeGuard: async (run: (held: () => boolean) => Promise<unknown>) => {
    if (h.switchAt === 'record') h.owner = 'B';
    return run(() => true);
  },
}));
vi.mock('../worktree/includePatternsEngine', async importOriginal => {
  const engine = await importOriginal<typeof import('../worktree/includePatternsEngine')>();
  return {
    ...engine,
    applyWorktreeIncludeFile: async (...args: Parameters<typeof engine.applyWorktreeIncludeFile>) => {
      const result = await engine.applyWorktreeIncludeFile(...args);
      if (h.switchAt === 'include') {
        h.owner = 'B';
        if (fs.existsSync(path.join(h.checkout, '.sivi'))) {
          fs.writeFileSync(path.join(h.checkout, '.sivi', 'during.txt'), 'B');
        }
      }
      return result;
    },
  };
});
vi.mock('../worktree/index', async () => {
  const store = await import('../worktree/worktreeStoreCore');
  return {
    ...await import('../worktree/restore'),
    WorktreeManager: { getForSession: store.get, listAll: store.getAll, createWorktree: vi.fn() },
  };
});
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({
    readLocalWorktreeReferences: async () => [],
    drizzle: { select: (fields: { id?: unknown }) => ({ from: () => ({ where: () => {
      const task = { id: 'task', workingDir: h.direct ? h.checkout : h.root, worktreePath: h.checkout, status: 'active', source: null };
      const rows = fields.id && h.shared ? [task, { ...task, id: 'original', status: 'archived' }] : [task];
      return Object.assign(rows, { limit: () => rows });
    } }) }) },
  }),
}));
vi.mock('../mcp-integrations/createProject', async () => {
  const { getDbClient } = await import('../localDb/client/current');
  return { withLocalProjectContext: async (_id: string, run: (context: unknown) => Promise<unknown>) => {
    const owner = { dataOwnerId: h.owner, ownerGeneration: 1 };
    const assertCurrent = () => { if (h.owner !== owner.dataOwnerId) throw new Error('changed account'); };
    try { return await run({ owner, assertCurrent, client: getDbClient() }); }
    catch (error) {
      if (error instanceof Error && error.message === 'changed account') return { ok: false };
      throw error;
    }
  } };
});

function git(...args: string[]) {
  return execFileSync('git', args, { cwd: h.root, encoding: 'utf8', windowsHide: true }).trim();
}

beforeEach(() => {
  h.owner = 'A';
  h.map = {};
  h.sync.mockReset();
  h.consumedAtSync = 'unset';
  h.switchAt = '';
  h.shared = false;
  h.direct = false;
  const backend: registry.WorktreesStoreBackend = {
    get: () => ({ ...h.map }),
    set: (_, map, beforeWrite) => {
      if (h.switchAt === 'io') throw new Error('simulated registry write failure');
      if (h.switchAt === 'publish') h.owner = 'B';
      beforeWrite?.();
      h.map = map;
    },
  };
  registry.configureWorktreeStorePorts({
    getStore: () => backend, getSnapshotStore: () => backend,
    getOwnerStamp: () => ({ dataOwnerId: h.owner, ownerGeneration: 1 }),
    getCleanupStore: () => { throw new Error('unexpected cleanup'); },
  });
  registry.configureWorktreeStoreDbSync(async (id, dir) => { h.sync(h.owner, id, dir); });
  h.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'restore-owner-')));
  h.checkout = path.join(h.root, '.cindy-worktrees', 'original');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(h.root, 'file.txt'), 'base\n');
  git('add', 'file.txt');
  git('commit', '--no-gpg-sign', '-qm', 'initial');
  git('worktree', 'add', '-q', '-b', 'cindy/original', h.checkout);
});
afterEach(() => { fs.rmSync(h.root, { recursive: true, force: true }); });

async function archive(sessionId: string, snapshot: boolean) {
  const record = await newRecycleRecord({
    sessionId, name: 'original', path: h.checkout, baseRepo: h.root, branch: 'cindy/original',
    sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: 'A' },
  });
  if (snapshot) {
    fs.writeFileSync(path.join(h.checkout, 'file.txt'), 'unsaved\n');
    record.snapshot = await captureWorktreeContent(h.checkout, 'refs/cindy/worktree-recovery/' + record.id + '/original', { includeUntracked: true });
  }
  git('worktree', 'remove', '--force', h.checkout);
  record.phase = 'removed';
  fs.mkdirSync(recycleJournalRoot(), { recursive: true });
  const file = path.join(recycleJournalRoot(), record.id + '.json');
  const bytes = JSON.stringify(record);
  fs.writeFileSync(file, bytes);
  return { file, bytes, snapshot: record.snapshot };
}

const restore = () => createTaskWorktreeHost()({ callerSessionId: 'task' });

it.each(['include', 'publish'])('stops recovery when the account changes at %s', async switchAt => {
  const { file, bytes } = await archive('task', false);
  h.switchAt = switchAt;
  expect(await restore()).toMatchObject({ ok: false });
  expect(h.owner).toBe('B');
  expect.soft(registry.getAll()).toEqual([]);
  expect.soft(h.sync).not.toHaveBeenCalled();
  expect.soft(fs.existsSync(h.checkout)).toBe(false);
  expect(git('show', 'cindy/original:file.txt')).toBe('base');
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  h.owner = 'A';
  h.switchAt = '';
  expect(await restore()).toMatchObject({ ok: true, created: false });
  expect(registry.get('task')?.ownerStamp?.dataOwnerId).toBe('A');
  expect(h.sync).toHaveBeenCalledWith('A', 'task', h.checkout);
  expect(fs.readFileSync(path.join(h.checkout, 'file.txt'), 'utf8')).toBe('base\n');
});

it('keeps the original recovery record and restores its edits after switching back', async () => {
  const { file, bytes, snapshot } = await archive('task', true);
  h.switchAt = 'record';
  expect(await restore()).toMatchObject({ ok: false });
  expect(h.owner).toBe('B');
  expect(registry.getAll()).toEqual([]);
  expect(h.sync).not.toHaveBeenCalled();
  expect(fs.existsSync(h.checkout)).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  expect(git('show', snapshot!.ref + ':file.txt')).toBe('unsaved');
  h.owner = 'A';
  h.switchAt = '';
  expect(await restore()).toMatchObject({ ok: true, created: false });
  expect(registry.get('task')?.ownerStamp?.dataOwnerId).toBe('A');
  expect(h.sync).toHaveBeenCalledWith('A', 'task', h.checkout);
  expect(fs.readFileSync(path.join(h.checkout, 'file.txt'), 'utf8')).toBe('unsaved\n');
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).phase).toBe('restored');
});

it('refuses to take over an archived owner’s checkout and saved edits', async () => {
  const { file, bytes, snapshot } = await archive('original', true);
  expect.soft(await restore()).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
  expect.soft(fs.existsSync(h.checkout)).toBe(false);
  expect.soft(registry.getAll()).toEqual([]);
  expect.soft(h.sync).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  expect(git('show', snapshot!.ref + ':file.txt')).toBe('unsaved');
});

it('refuses a shared branch when the archived binding remains but no journal identifies its owner', async () => {
  const { file } = await archive('original', false);
  fs.unlinkSync(file);
  h.shared = true;
  expect.soft(await restore()).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
  expect.soft(registry.getAll()).toEqual([]);
  expect.soft(h.sync).not.toHaveBeenCalled();
  expect(fs.existsSync(h.checkout)).toBe(false);
  expect(git('show', 'cindy/original:file.txt')).toBe('base');
  expect(fs.existsSync(file)).toBe(false);
});

function stashLegacyEdits() {
  const file = path.join(h.checkout, 'file.txt');
  fs.writeFileSync(file, 'unsaved\n');
  git('-C', h.checkout, 'stash', 'push', '--include-untracked', '-m',
    'xdt-auto-stash op=review: xdt-auto-stash: session task worktree=original');
  const sha = git('rev-parse', 'stash@{0}');
  git('worktree', 'remove', h.checkout);
  return { sha, file };
}

async function interruptLegacyRestore(at: string) {
  const { sha, file } = stashLegacyEdits();
  h.switchAt = at;
  expect(await restore()).toMatchObject({ ok: false });
  expect(h.owner).toBe(at === 'io' ? 'A' : 'B');
  expect(registry.getAll()).toEqual([]);
  expect(h.sync).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, 'utf8')).toBe('unsaved\n');
  expect(git('show', sha + ':file.txt')).toBe('unsaved');
  expect(consumed()).toBe('');
  h.switchAt = '';
  h.owner = 'A';
  return { sha, file };
}

const consumed = () => git('for-each-ref', '--format=%(objectname)', 'refs/xdt/snapshots-consumed/task');

it.each(['io', 'include', 'publish'])('finishes an applied legacy stash after interruption at %s', async at => {
  const { sha, file } = await interruptLegacyRestore(at);
  h.sync.mockImplementationOnce(() => { h.consumedAtSync = consumed(); });
  expect(await restore()).toMatchObject({ ok: true, created: false });
  expect(registry.get('task')?.ownerStamp?.dataOwnerId).toBe('A');
  expect(h.sync).toHaveBeenCalledExactlyOnceWith('A', 'task', h.checkout);
  expect(h.consumedAtSync).toBe('');
  expect(consumed()).toBe(sha);
  expect(fs.readFileSync(file, 'utf8')).toBe('unsaved\n');
});

it('does not recreate an interrupted checkout that was moved before retry', async () => {
  const { sha } = await interruptLegacyRestore('io');
  const moved = h.checkout + '-moved';
  fs.renameSync(h.checkout, moved);
  expect(await restore()).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
  expect(fs.existsSync(h.checkout)).toBe(false);
  expect(fs.readFileSync(path.join(moved, 'file.txt'), 'utf8')).toBe('unsaved\n');
  expect(registry.getAll()).toEqual([]);
  expect(h.sync).not.toHaveBeenCalled();
  expect(consumed()).toBe('');
  expect(git('show', sha + ':file.txt')).toBe('unsaved');
});

it.each(['user edit', 'undo', 'untracked', 'index', 'HEAD', 'directory', 'stash', 'account'])(
  'stops without changing an interrupted legacy restore after a change to %s', async change => {
    const { sha, file } = await interruptLegacyRestore('io');
    const note = path.join(h.checkout, 'note.txt');
    if (change === 'user edit') fs.writeFileSync(file, 'new edit\n');
    if (change === 'undo') fs.writeFileSync(file, 'base\n');
    if (change === 'untracked') fs.writeFileSync(note, 'new note\n');
    if (change === 'index') git('-C', h.checkout, 'add', 'file.txt');
    if (change === 'HEAD') git('-C', h.checkout, 'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'move');
    if (change === 'directory') {
      fs.renameSync(h.checkout, h.checkout + '-old');
      fs.cpSync(h.checkout + '-old', h.checkout, { recursive: true });
    }
    if (change === 'stash') {
      fs.writeFileSync(path.join(h.root, 'file.txt'), 'another stash\n');
      git('stash', 'push', '-m', 'xdt-auto-stash op=next: xdt-auto-stash: session task worktree=original');
    }
    if (change === 'account') h.owner = 'B';
    const before = fs.readFileSync(file, 'utf8');
    const index = git('-C', h.checkout, 'ls-files', '--stage');
    const stash = git('rev-parse', 'stash@{0}');
    expect.soft(await restore()).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
    expect(registry.getAll()).toEqual([]);
    expect(h.sync).not.toHaveBeenCalled();
    expect(consumed()).toBe('');
    expect(git('show', sha + ':file.txt')).toBe('unsaved');
    expect(git('rev-parse', 'stash@{0}')).toBe(stash);
    expect(git('-C', h.checkout, 'ls-files', '--stage')).toBe(index);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    if (change === 'untracked') expect(fs.readFileSync(note, 'utf8')).toBe('new note\n');
  },
);

it.each(['unchanged', 'edited copy', 'new sibling', 'edited include', 'switched edit'])(
  'checks actual extra copies before retrying registration: %s', async change => {
    fs.mkdirSync(path.join(h.root, '.sivi'));
    fs.writeFileSync(path.join(h.root, '.sivi', 'fixture.txt'), 'synthetic');
    fs.mkdirSync(path.join(h.root, 'extra', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'extra', 'nested', 'fixture'), 'nested');
    fs.writeFileSync(path.join(h.root, '.worktreeinclude'), '.env\nextra/nested/fixture\n');
    fs.writeFileSync(path.join(h.root, '.env'), 'fixture');
    const copy = path.join(h.checkout, '.sivi', 'fixture.txt');
    const include = path.join(h.checkout, '.env');
    const sibling = path.join(h.checkout, '.sivi', 'other.txt');
    expect(fs.existsSync(copy)).toBe(false);
    const { sha, file } = await interruptLegacyRestore(change === 'switched edit' ? 'include' : 'io');
    expect(fs.readFileSync(copy, 'utf8')).toBe('synthetic');
    expect(fs.readFileSync(include, 'utf8')).toBe('fixture');
    expect(fs.readFileSync(path.join(h.checkout, 'extra', 'nested', 'fixture'), 'utf8')).toBe('nested');
    if (change === 'edited copy') fs.writeFileSync(copy, 'user');
    if (change === 'new sibling') fs.writeFileSync(sibling, 'user');
    if (change === 'edited include') fs.writeFileSync(include, 'user');
    const success = change === 'unchanged';
    expect((await restore()).ok).toBe(success);
    expect(consumed()).toBe(success ? sha : '');
    expect(registry.getAll().map(meta => meta.ownerStamp?.dataOwnerId)).toEqual(success ? ['A'] : []);
    expect(h.sync).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(fs.readFileSync(copy, 'utf8')).toBe(change === 'edited copy' ? 'user' : 'synthetic');
    expect(fs.readFileSync(include, 'utf8')).toBe(change === 'edited include' ? 'user' : 'fixture');
    if (change === 'new sibling') expect(fs.readFileSync(sibling, 'utf8')).toBe('user');
    expect(fs.readFileSync(file, 'utf8')).toBe('unsaved\n');
    if (change === 'switched edit') expect(fs.readFileSync(path.join(h.checkout, '.sivi', 'during.txt'), 'utf8')).toBe('B');
  },
);

it.each(['direct', 'attached', 'edited', 'wrong owner'])(
  'checks a registered checkout before finishing consumption after switching back: %s', async mode => {
    h.direct = mode === 'direct';
    const { sha, file } = stashLegacyEdits();
    h.sync.mockImplementationOnce(() => { h.owner = 'B'; });
    expect((await restore()).ok).toBe(false);
    expect(h.owner).toBe('B');
    expect(consumed()).toBe('');
    h.owner = 'A';
    const meta = registry.get('task')!;
    expect(meta.ownerStamp?.dataOwnerId).toBe('A');
    if (mode === 'edited') fs.writeFileSync(file, 'user');
    if (mode === 'wrong owner') h.map.task = { ...meta, ownerStamp: { dataOwnerId: 'B' } };
    const success = mode === 'direct' || mode === 'attached';
    expect((await restore()).ok).toBe(success);
    expect(consumed()).toBe(success ? sha : '');
    expect(h.sync).toHaveBeenCalledExactlyOnceWith('A', 'task', h.checkout);
    expect(fs.readFileSync(file, 'utf8')).toBe(mode === 'edited' ? 'user' : 'unsaved\n');
    if (success) {
      const { ensureImWorktreeReady, restoreWorktreeForSession } = await import('../worktree/restore');
      expect(await ensureImWorktreeReady('task', h.direct ? h.checkout : h.root)).toBe(true);
      expect((await restoreWorktreeForSession('task')).ok).toBe(true);
    }
  },
);

it.each(['io', 'sync', 'io edit', 'sync edit'])(
  'verifies the copied path as stored on disk after interrupting registration: %s', async scenario => {
    const sync = scenario.startsWith('sync');
    const edited = scenario.endsWith('edit');
    const tracked = path.join(h.checkout, 'Extra', 'tracked.txt');
    fs.mkdirSync(path.dirname(tracked));
    fs.writeFileSync(tracked, 'tracked');
    git('-C', h.checkout, 'add', 'Extra/tracked.txt');
    git('-C', h.checkout, 'commit', '--no-gpg-sign', '-qm', 'tracked parent');
    fs.mkdirSync(path.join(h.root, 'extra', 'nest'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'extra', 'nest', 'fixture'), 'nested');
    fs.writeFileSync(path.join(h.root, '.worktreeinclude'), 'extra/nest/fixture\n');
    fs.mkdirSync(path.join(h.root, '.sivi'));
    fs.writeFileSync(path.join(h.root, '.sivi', 'fixture'), 'side');
    const { sha, file } = stashLegacyEdits();
    if (sync) h.sync.mockImplementationOnce(() => { h.owner = 'B'; });
    else h.switchAt = 'io';
    expect((await restore()).ok).toBe(false);
    expect(h.owner).toBe(sync ? 'B' : 'A');
    expect(consumed()).toBe('');
    expect(registry.getAll().length).toBe(sync ? 1 : 0);
    const copy = path.join(h.checkout, 'extra', 'nest', 'fixture');
    expect(fs.readdirSync(h.checkout)).toContain('Extra');
    expect(fs.readFileSync(copy, 'utf8')).toBe('nested');
    expect(fs.readFileSync(path.join(h.checkout, '.sivi', 'fixture'), 'utf8')).toBe('side');
    if (edited) fs.writeFileSync(copy, 'user');
    h.owner = 'A';
    h.switchAt = '';
    expect((await restore()).ok).toBe(!edited);
    expect(consumed()).toBe(edited ? '' : sha);
    const registered = sync || !edited;
    expect(registry.getAll().map(meta => meta.ownerStamp?.dataOwnerId)).toEqual(registered ? ['A'] : []);
    if (registered) expect(h.sync).toHaveBeenCalledExactlyOnceWith('A', 'task', h.checkout);
    else expect(h.sync).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('unsaved\n');
    expect(fs.readFileSync(copy, 'utf8')).toBe(edited ? 'user' : 'nested');
    expect(fs.readFileSync(tracked, 'utf8')).toBe('tracked');
    expect(git('show', sha + ':file.txt')).toBe('unsaved');
  },
);
