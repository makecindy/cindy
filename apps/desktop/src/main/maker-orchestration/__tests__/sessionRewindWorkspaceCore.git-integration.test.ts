import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import Database from 'better-sqlite3';
import path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { TestDirectoryTemplate } from '../../../test/vitest/testDirectoryTemplate';

const testHooks = vi.hoisted(() => ({
  duringMarker: undefined as (() => Promise<void>) | undefined,
  afterRestore: undefined as (() => Promise<void>) | undefined,
}));

vi.mock('../../git-snapshot/gitSnapshotService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../git-snapshot/gitSnapshotService')>();
  return {
    ...actual,
    async createShadowMarker(repoPath: string, input: Parameters<typeof actual.createShadowMarker>[1]) {
      const result = await actual.createShadowMarker(repoPath, input);
      if (input.meta.kind === 'rollback') await testHooks.duringMarker?.();
      return result;
    },
  };
});

vi.mock('../../worktree/gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../worktree/gitExec')>();
  return {
    ...actual,
    async gitExec(args: readonly string[], cwd?: string, options?: Parameters<typeof actual.gitExec>[2]) {
      const result = await actual.gitExec(args, cwd, options);
      if (args[0] === 'restore') await testHooks.afterRestore?.();
      return result;
    },
  };
});

import { gitExec } from '../../worktree/gitExec';
import { createShadowSavepoint, createSnapshot } from '../../git-snapshot/gitSnapshotService';
import { enqueueGitRepoWrite } from '../../git-snapshot/gitRepoWriteQueue';
import { prepareSessionRewindWorkspace } from '../sessionRewindWorkspaceCore';

const roots: string[] = [];
afterEach(async () => {
  testHooks.duringMarker = undefined;
  testHooks.afterRestore = undefined;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const sessionId = 'session-1';
const anchor = 'client-1';
const shadow = new TestDirectoryTemplate('rewind-shadow-', root => seed(root, 'shadow'));
afterAll(() => shadow.dispose());

async function seed(root: string, kind: 'shadow' | 'legacy' | 'none') {
  const workDir = path.join(root, 'work');
  const dir = path.join(workDir, 'src');
  const file = path.join(dir, 'value.txt');
  const git = (...args: string[]) => gitExec(args, workDir);
  await mkdir(dir, { recursive: true });
  await git('init');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'test@example.org');
  await git('config', 'commit.gpgsign', 'false');
  await writeFile(file, 'before');
  await git('add', '.');
  await git('commit', '-m', 'base');
  const baselineCommit = kind === 'shadow' ? (await createShadowSavepoint(workDir, {
    sessionId, label: 'start', meta: { kind: 'turn-start', anchor },
  })).commit : undefined;
  await writeFile(file, 'after');
  if (kind === 'shadow') {
    if (!baselineCommit) throw new Error('Missing baseline');
    await createShadowSavepoint(workDir, {
      sessionId, label: 'edit', meta: { kind: 'after-edit', anchor, baselineCommit },
    });
  } else if (kind === 'legacy') {
    await createSnapshot(workDir, { label: 'edit', meta: { sessionId, kind: 'after-edit', anchor } });
  }
}

async function fixture(kind: 'legacy' | 'shadow' | 'none' = 'shadow') {
  const root = await realpath(kind === 'shadow' ? await shadow.createCopy() : await mkdtemp(path.join(os.tmpdir(), 'cindy-rewind-')));
  roots.push(root);
  const workDir = path.join(root, 'work');
  const dir = path.join(workDir, 'src');
  const file = path.join(dir, 'value.txt');
  const git = (...args: string[]) => gitExec(args, workDir);
  if (kind !== 'shadow') await seed(root, kind);
  const original = { id: sessionId, workDir, sdkSessionId: 'codex', isTurnRunning: () => false };
  const input = {
    original, current: () => original, ownerRoot: root, targetMessageClientId: anchor,
    userMessages: () => [{ clientId: anchor, createdAt: 12 }], assertCurrent: vi.fn<() => void>(),
  };
  const read = () => readFile(file, 'utf8');
  const effects = {
    beforeWrite: vi.fn<() => void>(),
    native: vi.fn(async (check: () => void) => {
      check();
      expect(await read()).toBe('before');
      original.sdkSessionId = 'new-thread';
      return { sdkSessionId: original.sdkSessionId };
    }),
    history: vi.fn(async (receipt: { sdkSessionId: string }, check: () => void) => {
      check();
      expect(receipt.sdkSessionId).toBe('new-thread');
      return ['message-1'];
    }),
    onCompensationError: vi.fn(),
  };
  return { input, effects, read, root, workDir, file, dir, git, prepare: () => prepareSessionRewindWorkspace(input) };
}

it.each(['shadow', 'legacy'] as const)('restores %s files once before native rollback and history', async kind => {
  const f = await fixture(kind);
  const p = await f.prepare();
  expect(await p.commit(p.revision, f.effects)).toEqual(['message-1']);
  expect(await f.read()).toBe('before');
  f.effects.beforeWrite.mockClear();
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(f.effects.beforeWrite).not.toHaveBeenCalled();
  expect(f.effects.native).toHaveBeenCalledOnce();
  expect(f.effects.history).toHaveBeenCalledOnce();
}, 60_000);

it('accepts a restore that leaves a file ignored by the baseline in place', async () => {
  const f = await fixture('none');
  await f.git('config', 'core.autocrlf', 'false');
  const ignoreFile = path.join(f.workDir, '.gitignore');
  const dataFile = path.join(f.workDir, 'data.json');
  await writeFile(ignoreFile, 'data.json\n');
  await writeFile(f.file, 'before');
  await writeFile(dataFile, 'user data');
  const { commit: baselineCommit } = await createShadowSavepoint(f.workDir, {
    sessionId, label: 'start', meta: { kind: 'turn-start', anchor },
  });
  if (!baselineCommit) throw new Error('Missing baseline');
  await writeFile(ignoreFile, '');
  await writeFile(f.file, 'after');
  await createShadowSavepoint(f.workDir, {
    sessionId, label: 'edit', meta: { kind: 'after-edit', anchor, baselineCommit },
  });
  const p = await f.prepare();
  expect(await p.commit(p.revision, f.effects)).toEqual(['message-1']);
  expect(await readFile(dataFile, 'utf8')).toBe('user data');
  expect(await readFile(ignoreFile, 'utf8')).toBe('data.json\n');
  expect((await f.git('for-each-ref', 'refs/cindy/pre-rollback')).stdout).toBe('');
}, 60_000);

it.each(['native', 'history'] as const)('compensates only files once on %s rejection', async stage => {
  const f = await fixture();
  const p = await f.prepare();
  const error = new Error(stage);
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE history(id INTEGER PRIMARY KEY); INSERT INTO history VALUES (1)');
    if (stage === 'history') f.effects.history.mockImplementation(async () => db.transaction(() => {
      db.exec('DELETE FROM history');
      throw error;
    })());
    else f.effects.native.mockRejectedValueOnce(error);
    await expect(p.commit(p.revision, f.effects)).rejects.toBe(error);
    expect(db.prepare('SELECT id FROM history').all()).toEqual([{ id: 1 }]);
  } finally {
    db.close();
  }
  expect(f.effects.onCompensationError).not.toHaveBeenCalled();
  expect(f.effects.native).toHaveBeenCalledOnce();
  expect(f.effects.history).toHaveBeenCalledTimes(stage === 'history' ? 1 : 0);
  expect(await f.read()).toBe('after');
  const log = await f.git('log', '--format=%B', 'refs/cindy/savepoints/' + f.input.original.id);
  expect(log.stdout.match(/^X-Cindy-Kind: rollback-undo$/gm)).toHaveLength(1);
}, 60_000);

it('rejects an unavailable plan without trimming history', async () => {
  const f = await fixture('none');
  await expect(f.prepare()).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });
  expect(f.effects.history).not.toHaveBeenCalled();
}, 60_000);

it('refuses a stale revision, another engine and a busy turn', async () => {
  const f = await fixture();
  const p = await f.prepare();
  await expect(p.commit('stale', f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  const other = await f.prepare();
  f.input.current = () => ({ ...f.input.original });
  await expect(other.commit(other.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  f.input.current = () => f.input.original;
  f.input.original.isTurnRunning = () => true;
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
  expect(f.effects.native).not.toHaveBeenCalled();
  expect(await f.read()).toBe('after');
}, 60_000);

it('checks file revisions after acquiring the repository queue', async () => {
  const f = await fixture();
  const p = await f.prepare();
  const edit = enqueueGitRepoWrite(f.workDir, () => writeFile(f.file, 'later'));
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  await edit;
  expect(await f.read()).toBe('later');
  expect(f.effects.native).not.toHaveBeenCalled();
}, 60_000);

it('rejects a changed timeline or a revoked writer before rollback', async () => {
  const f = await fixture();
  const p = await f.prepare();
  f.input.userMessages = () => [{ clientId: 'client-1', createdAt: 13 }];
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  const next = await f.prepare();
  f.effects.beforeWrite.mockImplementation(() => { throw new Error('revoked'); });
  await expect(next.commit(next.revision, f.effects)).rejects.toThrow('revoked');
  expect(f.effects.native).not.toHaveBeenCalled();
  expect(await f.read()).toBe('after');
}, 60_000);

it('refuses changes outside the physical session directory and a replaced parent', async () => {
  const f = await fixture();
  const inner = path.join(f.workDir, 'inner');
  await mkdir(inner);
  f.input.original.workDir = inner;
  await expect(f.prepare()).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  f.input.original.workDir = f.workDir;
  const p = await f.prepare();
  const outside = path.join(f.root, 'outside');
  await rename(f.dir, outside);
  await symlink(outside, f.dir, 'junction');
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  await expect(f.prepare()).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(await f.read()).toBe('after');
  expect(f.effects.native).not.toHaveBeenCalled();
}, 60_000);

it('does not compensate over a concurrent edit while awaiting history', async () => {
  const f = await fixture();
  const p = await f.prepare();
  f.effects.history.mockImplementation(async () => {
    await writeFile(f.file, 'external');
    throw new Error('history failed');
  });
  await expect(p.commit(p.revision, f.effects)).rejects.toThrow('history failed');
  expect(f.effects.onCompensationError).toHaveBeenCalledOnce();
  expect(await f.read()).toBe('external');
}, 60_000);

it('requires final native admission before history and compensates an unguarded result', async () => {
  const f = await fixture();
  const p = await f.prepare();
  f.effects.native.mockResolvedValueOnce({ sdkSessionId: 'unchecked' });
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(f.effects.history).not.toHaveBeenCalled();
  expect(await f.read()).toBe('after');
}, 60_000);

it('refuses a workspace replaced at the same path before reading its repository', async () => {
  const f = await fixture();
  const p = await f.prepare();
  await rename(f.workDir, path.join(f.root, 'old'));
  await mkdir(f.workDir);
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(f.effects.native).not.toHaveBeenCalled();
  expect(f.effects.beforeWrite).not.toHaveBeenCalled();
}, 60_000);

it('rejects and does not compensate over an edit saved while awaiting createShadowMarker', async () => {
  const f = await fixture();
  const p = await f.prepare();
  testHooks.duringMarker = async () => {
    await writeFile(f.file, 'user-during-marker');
  };
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(f.effects.native).not.toHaveBeenCalled();
  expect(f.effects.history).not.toHaveBeenCalled();
  expect(f.effects.onCompensationError).toHaveBeenCalledOnce();
  expect(await f.read()).toBe('user-during-marker');
}, 60_000);

it('rejects and does not compensate over an edit saved right after file restore before marker', async () => {
  const f = await fixture();
  const p = await f.prepare();
  testHooks.afterRestore = async () => {
    testHooks.afterRestore = undefined;
    await writeFile(f.file, 'user-after-restore');
  };
  await expect(p.commit(p.revision, f.effects)).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(f.effects.native).not.toHaveBeenCalled();
  expect(f.effects.history).not.toHaveBeenCalled();
  expect(f.effects.onCompensationError).toHaveBeenCalledOnce();
  expect(await f.read()).toBe('user-after-restore');
}, 60_000);

it.each(['shadow', 'legacy'] as const)('rejects %s restore of a tracked symlink before mutating files', async kind => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-rewind-link-')));
  roots.push(root);
  const workDir = path.join(root, 'work');
  const dir = path.join(workDir, 'src');
  const linkFile = path.join(dir, 'link');
  const targetFile = path.join(dir, 'value.txt');
  const git = (...args: string[]) => gitExec(args, workDir);
  await mkdir(dir, { recursive: true });
  await git('init');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'test@example.org');
  await git('config', 'commit.gpgsign', 'false');
  await git('config', 'core.symlinks', 'false');
  await writeFile(targetFile, 'before');
  const targetRef = path.join(root, 'target-ref.txt');
  await writeFile(targetRef, 'value.txt');
  const blobSha = (await git('hash-object', '-w', targetRef)).stdout.trim();
  await git('add', 'src/value.txt');
  await git('update-index', '--add', '--cacheinfo', `120000,${blobSha},src/link`);
  await git('commit', '-m', 'base-with-symlink');
  await git('checkout', '--', 'src/link');
  const baselineCommit = kind === 'shadow' ? (await createShadowSavepoint(workDir, {
    sessionId, label: 'start', meta: { kind: 'turn-start', anchor },
  })).commit : undefined;
  await git('rm', '--cached', 'src/link');
  await writeFile(linkFile, 'regular-now');
  await git('add', 'src/link');
  if (kind === 'shadow') {
    if (!baselineCommit) throw new Error('Missing baseline');
    expect((await git('ls-tree', baselineCommit, 'src/link')).stdout).toContain('120000 blob');
    await createShadowSavepoint(workDir, {
      sessionId, label: 'edit', meta: { kind: 'after-edit', anchor, baselineCommit },
    });
  } else {
    await createSnapshot(workDir, { label: 'edit', meta: { sessionId, kind: 'after-edit', anchor } });
  }
  const original = { id: sessionId, workDir, sdkSessionId: 'codex', isTurnRunning: () => false };
  await expect(prepareSessionRewindWorkspace({
    original, current: () => original, ownerRoot: root, targetMessageClientId: anchor,
    userMessages: () => [{ clientId: anchor, createdAt: 12 }], assertCurrent: vi.fn<() => void>(),
  })).rejects.toMatchObject({ code: 'REWIND_GIT_CONFLICT' });
  expect(await readFile(linkFile, 'utf8')).toBe('regular-now');
}, 60_000);
