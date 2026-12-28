import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { prepareTaskWorktree } from '../maker-ipc/handoffWorktree';
import { recycleJournalRoot } from '../worktree/recycleJournal';
import { physicalWorktreeKey, worktreeResourceId } from '../worktree/resourceLock';
import { hasNothingToRestore, restoreWorktreeForSession } from '../worktree/restore';
import type { WorktreeMeta } from '../worktree/types';

const state = vi.hoisted(() => ({
  registry: new Map<string, WorktreeMeta>(),
  binding: { workingDir: '', worktreePath: '' },
}));

vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: { select: () => ({ from: () => ({ where: () => [state.binding] }) }) },
  }),
}));
vi.mock('../worktree/worktreeStore', () => ({
  get: (id: string) => state.registry.get(id) ?? null,
  getAll: () => [...state.registry.values()],
  set: async (id: string, meta: WorktreeMeta) => { state.registry.set(id, meta); },
  del: async (id: string) => { state.registry.delete(id); },
}));
vi.mock('../worktree/includePatternsEngine', () => ({ applyWorktreeIncludeFile: async () => [] }));
vi.mock('../worktree/WorktreeManager', () => ({ copyClaudeSiviDirs: async () => undefined }));

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

let repo: string;
let original: string;
let journal: string | undefined;

beforeEach(() => {
  state.registry.clear();
  repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'task-recovery-')));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'base\n');
  git(repo, 'add', 'file.txt');
  git(repo, 'commit', '--no-gpg-sign', '-qm', 'initial');
  original = path.join(repo, '.cindy-worktrees', 'original');
  git(repo, 'worktree', 'add', '-q', '-b', 'cindy/original', original);
  state.binding = { workingDir: repo, worktreePath: original };
});

afterEach(() => {
  if (journal) fs.rmSync(journal, { force: true });
  journal = undefined;
  fs.rmSync(repo, { recursive: true, force: true });
});

function removeOriginal() {
  git(repo, 'worktree', 'remove', '--force', original);
  git(repo, 'branch', '-D', 'cindy/original');
}

function prepare() {
  return prepareTaskWorktree({
    getForSession: id => state.registry.get(id) ?? null,
    listAll: () => [...state.registry.values()],
    detectCwd: async cwd => ({
      gitInstalled: true, isGitRepo: true, isInsideWorktree: cwd === original, repoRoot: cwd,
    }),
    suggestName: async () => 'fresh',
    listBranches: async () => ({ current: 'main', branches: ['main'] }),
    restore: id => restoreWorktreeForSession(id),
    nothingToRestore: id => hasNothingToRestore(id),
    createWorktree: async ({ baseRepo, sessionId, name, sourceBranch }) => {
      const dir = path.join(baseRepo, '.cindy-worktrees', name);
      const branch = 'cindy/' + name;
      git(baseRepo, 'worktree', 'add', '-q', '-b', branch, dir, sourceBranch);
      const meta = { baseRepo, sessionId, name, sourceBranch, branch, path: dir, createdAt: new Date().toISOString() };
      state.registry.set(sessionId, meta);
      return { ok: true, meta };
    },
  }, { sessionId: 'task', caller: { ...state.binding, status: 'active', source: null } });
}

it('creates a new worktree when the directory, branch and snapshot are gone', async () => {
  removeOriginal();
  const fresh = path.join(repo, '.cindy-worktrees', 'fresh');
  expect(await prepare()).toMatchObject({ ok: true, created: true, meta: { path: fresh } });
  expect(git(fresh, 'branch', '--show-current')).toBe('cindy/fresh');
  expect(state.registry.get('task')?.path).toBe(fresh);
});

it('keeps the pending snapshot when the directory and branch are gone', async () => {
  fs.writeFileSync(path.join(original, 'file.txt'), 'unsaved\n');
  const snapshot = git(original, 'stash', 'create', 'pending');
  git(repo, 'update-ref', 'refs/xdt/snapshots/task', snapshot);
  removeOriginal();
  expect(await prepare()).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
  expect(state.registry.size).toBe(0);
  expect(git(repo, 'rev-parse', 'refs/xdt/snapshots/task')).toBe(snapshot);
  expect(git(repo, 'show', 'refs/xdt/snapshots/task:file.txt')).toBe('unsaved');
});

it('blocks replacement when the recovery record cannot be read', async () => {
  const id = worktreeResourceId(await physicalWorktreeKey(original));
  removeOriginal();
  journal = path.join(recycleJournalRoot(), id + '.json');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, '{broken', { flag: 'wx' });
  expect(await prepare()).toMatchObject({ ok: false, errorCode: 'WORKTREE_UNAVAILABLE' });
  expect(state.registry.size).toBe(0);
  expect(fs.readFileSync(journal, 'utf8')).toBe('{broken');
});

it('creates a separate worktree without taking over another task’s registration', async () => {
  const owner = {
    sessionId: 'other', name: 'original', path: original, baseRepo: repo,
    branch: 'cindy/original', sourceBranch: 'main', createdAt: new Date().toISOString(),
  };
  state.registry.set('other', { ...owner });
  state.binding.workingDir = original;
  fs.writeFileSync(path.join(original, 'file.txt'), 'other task\n');
  const fresh = path.join(repo, '.cindy-worktrees', 'fresh');
  expect(await prepare()).toMatchObject({ ok: true, created: true, meta: { path: fresh } });
  expect(state.registry.get('other')).toEqual(owner);
  expect(state.registry.get('task')?.path).toBe(fresh);
  expect(fs.readFileSync(path.join(original, 'file.txt'), 'utf8')).toBe('other task\n');
  expect(fs.readFileSync(path.join(fresh, 'file.txt'), 'utf8')).toBe('base\n');
});
