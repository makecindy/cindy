import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { getBranchName } from '../../shared/managedWorktreeBranches';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths';
import { _resetInMemoryBackgroundCheckoutStateForTests, ensureBackgroundCheckoutReady } from '../worktree/WorktreeManager';
import { ensureLocalTurnCheckout } from '../worktree/turnCheckoutCore';
import { clearBackgroundCheckoutFailure, recordBackgroundCheckoutFailure } from '../worktree/backgroundCheckoutFailure';
import * as gitCommands from '../worktree/gitExec';
import { releaseWorktreeRuntimeLease } from '../worktree/runtimeLeases';
import * as store from '../worktree/worktreeStore';
import type { WorktreeMeta } from '../worktree/types';

const registry = vi.hoisted(() => new Map<string, WorktreeMeta>());
vi.mock('../worktree/worktreeStore', () => ({
  get: (id: string) => registry.get(id),
  getForRead: (id: string) => registry.get(id),
  captureOwnerStamp: () => ({ dataOwnerId: 'active', ownerGeneration: 1 }),
  set: async (id: string, meta: WorktreeMeta) => { registry.set(id, meta); },
}));
vi.mock('../worktree/runtimeLeases', () => ({
  acquireWorktreeRuntimeLease: async () => ({}),
  recordWorktreeRuntimeLeaseChild: vi.fn(),
  releaseWorktreeRuntimeLease: vi.fn(),
}));

const exec = promisify(execFile);
const id = 'retry-long-path';
const longFile = ['source', 'a'.repeat(112), 'b'.repeat(112), 'file with space.txt'].join('/');
const secondLongFile = ['source', 'c'.repeat(112), 'd'.repeat(112), 'second file with space.txt'].join('/');
let root: string;
let tree: string;
const git = (cwd: string, ...args: string[]) => exec('git', ['-c', 'core.longpaths=true', ...args], { cwd, windowsHide: true });

beforeEach(async () => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', process.platform === 'win32' ? 'NUL' : os.devNull);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-checkout-')));
  vi.spyOn(app, 'getPath').mockReturnValue(root);
  const name = 'retry';
  const branch = getBranchName(name);
  tree = path.join(root, MANAGED_WORKTREE_DIR_NAME, name);
  await git(root, 'init', '-b', 'main');
  await fs.mkdir(path.dirname(path.join(root, longFile)), { recursive: true });
  await fs.writeFile(path.join(root, longFile), 'missing contents');
  await fs.mkdir(path.dirname(path.join(root, secondLongFile)), { recursive: true });
  await fs.writeFile(path.join(root, secondLongFile), 'second missing contents');
  await fs.writeFile(path.join(root, 'short.txt'), 'original');
  await git(root, 'add', '--', longFile, secondLongFile, 'short.txt');
  await git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
  await git(root, 'worktree', 'add', '--no-checkout', '-b', branch, tree, 'HEAD');
  await git(tree, 'read-tree', 'HEAD');
  await git(tree, 'checkout-index', '-u', '--', 'short.txt');
  await fs.writeFile(path.join(tree, 'short.txt'), 'my edits');
  await fs.writeFile(path.join(tree, 'notes.txt'), 'untracked notes');
  registry.set(id, {
    sessionId: id, baseRepo: root, path: tree, name, branch, sourceBranch: 'main', generation: 'first',
    createdAt: new Date().toISOString(), creationMs: 25, backgroundCheckoutPending: true,
    ownerStamp: { dataOwnerId: 'active' },
  });
  vi.spyOn(os, 'platform').mockReturnValue('win32');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  registry.clear();
  _resetInMemoryBackgroundCheckoutStateForTests();
  if (root) await fs.rm(root, { force: true, recursive: true });
});

function checkoutFailure(stderr: string) {
  return new gitCommands.GitExecError({
    args: ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'],
    exitCode: 255, stdout: '', stderr,
  });
}

it.each(['cached', 'restart'])('repairs only never-written long files after %s failure', async (mode) => {
  if (mode === 'cached') recordBackgroundCheckoutFailure(id, checkoutFailure('error: unable to create file ' + longFile + ': Filename too long'));
  await Promise.all([ensureBackgroundCheckoutReady(id), ensureBackgroundCheckoutReady(id)]);
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('missing contents');
  expect(await fs.readFile(path.join(tree, secondLongFile), 'utf8')).toBe('second missing contents');
  expect(await fs.readFile(path.join(tree, 'short.txt'), 'utf8')).toBe('my edits');
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('untracked notes');
  expect((await git(tree, 'diff', '--cached', '--name-only')).stdout).toBe('');
  expect(registry.get(id)).not.toHaveProperty('backgroundCheckoutPending');
  await expect(ensureBackgroundCheckoutReady(id)).resolves.toBeUndefined();
});

it('allows a local turn after recovering missing long paths without overwriting edits', async () => {
  const local = { id, workDir: tree, agentKind: 'codex', agentDeviceId: null, remoteHostId: null } as const;
  await ensureLocalTurnCheckout(local);
  expect(registry.get(id)).not.toHaveProperty('backgroundCheckoutPending');
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('missing contents');
  expect(await fs.readFile(path.join(tree, 'short.txt'), 'utf8')).toBe('my edits');
  await expect(ensureLocalTurnCheckout(local)).resolves.toBeUndefined();
});

it('preserves a failed post-checkout hook after restart even when all long paths are present', async () => {
  const hooks = path.join(root, 'custom hooks');
  await fs.mkdir(hooks);
  await git(root, 'config', 'core.hooksPath', hooks);
  await fs.writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\nprintf ran >> hook-ran\nexit 1\n', { mode: 0o755 });
  await expect(git(tree, 'checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'))
    .rejects.toMatchObject({ code: 1 });
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('missing contents');
  expect(await fs.readFile(path.join(tree, secondLongFile), 'utf8')).toBe('second missing contents');
  _resetInMemoryBackgroundCheckoutStateForTests();
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/did not complete/);
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
  expect(await fs.readFile(path.join(tree, 'hook-ran'), 'utf8')).toBe('ran');
});

async function installPostCheckout(action: string) {
  const hooks = path.join(root, 'custom hooks');
  await fs.mkdir(hooks);
  await git(root, 'config', 'core.hooksPath', hooks);
  await fs.writeFile(path.join(hooks, 'post-checkout'), [
    '#!/bin/sh',
    'state=missing',
    'deleted=$(git -c core.longpaths=true ls-files --deleted) || exit 1',
    'test -z "$deleted" && state=restored',
    'echo "$1 $2 $3 $state" >> hook-runs',
    action,
  ].join('\n') + '\n', { mode: 0o755 });
}

it('reruns post-checkout with head head 0 after restoring missing long paths', async () => {
  await installPostCheckout('exit 0');
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  await Promise.all([ensureBackgroundCheckoutReady(id), ensureBackgroundCheckoutReady(id)]);
  expect(await fs.readFile(path.join(tree, 'hook-runs'), 'utf8')).toBe(`${head} ${head} 0 restored\n`);
  expect(registry.get(id)).not.toHaveProperty('backgroundCheckoutPending');
  expect(registry.get(id)).not.toHaveProperty('longPathRecovery');
});

it('keeps recovery pending when the rerun hook fails quietly and finishes later without writing files again', async () => {
  await installPostCheckout('test -f hook-ready');
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  const commands = vi.spyOn(gitCommands, 'gitExec');
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toBeInstanceOf(gitCommands.GitExecError);
  expect(registry.get(id)).toMatchObject({ backgroundCheckoutPending: true, longPathRecovery: { generation: 'first', head } });
  await fs.writeFile(path.join(tree, 'hook-ready'), '');
  await ensureBackgroundCheckoutReady(id);
  expect(commands.mock.calls.filter(([args]) => args.includes('checkout-index'))).toHaveLength(1);
  expect(await fs.readFile(path.join(tree, 'hook-runs'), 'utf8')).toBe(`${head} ${head} 0 restored\n`.repeat(2));
  expect(registry.get(id)).not.toHaveProperty('backgroundCheckoutPending');
  expect(registry.get(id)).not.toHaveProperty('longPathRecovery');
});

it('keeps recovery pending if post-checkout changes a verified index flag', async () => {
  await installPostCheckout('git update-index --skip-worktree -- short.txt');
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/did not complete/);
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
  expect(registry.get(id)?.longPathRecovery?.generation).toBe('first');
  expect((await git(tree, 'ls-files', '-v', '--', 'short.txt')).stdout.trim()).toBe('S short.txt');
});

it('keeps the lease and blocks another checkout when cleanup is unconfirmed', async () => {
  recordBackgroundCheckoutFailure(id, checkoutFailure('error: unable to create file ' + longFile + ': Filename too long'));
  const failure = new gitCommands.GitExecError({ args: ['checkout-index'], exitCode: null, stdout: '', stderr: '', cleanupUnconfirmed: true });
  const run = gitCommands.gitExec;
  const commands = vi.spyOn(gitCommands, 'gitExec').mockImplementation(async (args, cwd, opts) => {
    if (args.includes('checkout-index')) throw failure;
    return run(args, cwd, opts);
  });
  vi.mocked(releaseWorktreeRuntimeLease).mockClear();
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toBe(failure);
  commands.mockClear();
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toBe(failure);
  expect(commands).not.toHaveBeenCalled();
  clearBackgroundCheckoutFailure(id);
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/cleanup unconfirmed/);
  expect(commands).not.toHaveBeenCalled();
  expect(releaseWorktreeRuntimeLease).not.toHaveBeenCalled();
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
});

it('does not write long paths before recording which checkout is being recovered', async () => {
  vi.spyOn(store, 'set').mockRejectedValueOnce(new Error('registry unavailable'));
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow('registry unavailable');
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
  expect(registry.get(id)).not.toHaveProperty('longPathRecovery');
  await expect(fs.stat(path.join(tree, longFile))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(path.join(tree, secondLongFile))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['generation', 'head'])('leaves a complete tree pending with a different recovery %s', async mismatch => {
  await git(tree, 'checkout-index', '-u', '--', longFile, secondLongFile);
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  const longPathRecovery = { generation: 'first', head, [mismatch]: 'other' };
  registry.set(id, { ...registry.get(id)!, longPathRecovery });
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/did not complete/);
  expect(registry.get(id)).toMatchObject({ backgroundCheckoutPending: true, longPathRecovery });
});

it.each(['cancelled', 'store failure'])('finishes an already restored checkout after %s without writing files again', async (reason) => {
  const controller = new AbortController();
  const run = gitCommands.gitExec;
  const commands = vi.spyOn(gitCommands, 'gitExec').mockImplementation(async (args, cwd, opts) => {
    const result = await run(args, cwd, opts);
    if (args.includes('checkout-index') && reason === 'cancelled') controller.abort(new Error(reason));
    return result;
  });
  if (reason === 'store failure') {
    const write = store.set;
    vi.spyOn(store, 'set').mockImplementationOnce(write).mockRejectedValueOnce(new Error(reason));
  }
  await expect(ensureBackgroundCheckoutReady(id, controller.signal)).rejects.toThrow(reason);
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
  expect(registry.get(id)?.longPathRecovery).toEqual({ generation: 'first', head: (await git(tree, 'rev-parse', 'HEAD')).stdout.trim() });
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('missing contents');
  _resetInMemoryBackgroundCheckoutStateForTests();
  await ensureBackgroundCheckoutReady(id);
  expect(commands.mock.calls.filter(([args]) => args.includes('checkout-index'))).toHaveLength(1);
  expect(registry.get(id)).not.toHaveProperty('backgroundCheckoutPending');
  expect(registry.get(id)).not.toHaveProperty('longPathRecovery');
  expect(await fs.readFile(path.join(tree, 'short.txt'), 'utf8')).toBe('my edits');
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('untracked notes');
});

it.each(['missing', 'restored'])('retries after an interrupted index update when the other long file is %s', async state => {
  await git(tree, 'config', 'diff.autoRefreshIndex', 'false');
  await fs.writeFile(path.join(tree, '.gitattributes'), '*.txt -diff\n');
  const run = gitCommands.gitExec;
  const interrupted = vi.spyOn(gitCommands, 'gitExec').mockImplementation(async (args, cwd, opts) => {
    if (!args.includes('checkout-index')) return run(args, cwd, opts);
    await git(tree, 'checkout-index', '--', longFile);
    if (state === 'restored') await git(tree, 'checkout-index', '--', secondLongFile);
    throw new Error('index update interrupted');
  });
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow('index update interrupted');
  interrupted.mockRestore();
  _resetInMemoryBackgroundCheckoutStateForTests();
  expect((await git(tree, 'diff-files', '--name-only', '-z', '--', longFile)).stdout).toBe(longFile + '\0');
  const commands = vi.spyOn(gitCommands, 'gitExec');
  await ensureBackgroundCheckoutReady(id);
  expect(commands.mock.calls.filter(([args]) => args.includes('checkout-index')).map(([, , opts]) => opts?.input))
    .toEqual(state === 'missing' ? [secondLongFile + '\0'] : []);
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('missing contents');
  expect(await fs.readFile(path.join(tree, secondLongFile), 'utf8')).toBe('second missing contents');
  expect(await fs.readFile(path.join(tree, 'short.txt'), 'utf8')).toBe('my edits');
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('untracked notes');
  expect((await git(tree, 'diff', '--cached', '--name-only')).stdout).toBe('');
  expect((await git(tree, 'config', 'diff.autoRefreshIndex')).stdout.trim()).toBe('false');
  expect(registry.get(id)).not.toHaveProperty('backgroundCheckoutPending');
});

it.each(['missing', 'restored'])('rejects a manual replacement when the other long file is %s', async state => {
  if (state === 'restored') await git(tree, 'checkout-index', '-u', '--', secondLongFile);
  await fs.mkdir(path.dirname(path.join(tree, longFile)), { recursive: true });
  await fs.writeFile(path.join(tree, longFile), 'my correction', { flag: 'wx' });
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/did not complete/);
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('my correction');
  if (state === 'missing') await expect(fs.stat(path.join(tree, secondLongFile))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
});

it.each([
  { flag: 'skip-worktree', file: longFile, marker: 'S' },
  { flag: 'assume-unchanged', file: secondLongFile, marker: 'h' },
])('refuses mixed missing long paths when one index entry has $flag', async ({ flag, file, marker }) => {
  await git(tree, 'update-index', '--' + flag, '--', file);
  await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/did not complete/);
  expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
  await expect(fs.stat(path.join(tree, longFile))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(fs.stat(path.join(tree, secondLongFile))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fs.readFile(path.join(tree, 'short.txt'), 'utf8')).toBe('my edits');
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('untracked notes');
  expect((await git(tree, 'diff', '--cached', '--name-only')).stdout).toBe('');
  expect((await git(tree, 'ls-files', '-v', '--', file)).stdout).toBe(`${marker} ${file}\n`);
});

it.each(['staged', 'short deletion', 'deliberate deletion', 'skipped', 'unrelated error', 'different owner', 'different branch'])(
  'leaves pending checkout alone for %s', async (reason) => {
    if (reason === 'staged') await git(tree, 'add', '--', 'short.txt');
    if (reason === 'skipped') {
      await git(tree, 'checkout-index', '-u', '--', secondLongFile);
      await git(tree, 'update-index', '--skip-worktree', '--', longFile);
    }
    if (reason === 'short deletion') await fs.unlink(path.join(tree, 'short.txt'));
    if (reason === 'deliberate deletion') {
      await git(tree, 'checkout-index', '-u', '--', longFile);
      await fs.unlink(path.join(tree, longFile));
    }
    if (reason === 'unrelated error') recordBackgroundCheckoutFailure(id, checkoutFailure('error: smudge filter failed'));
    if (reason === 'different owner') registry.set(id, { ...registry.get(id)!, ownerStamp: { dataOwnerId: 'other' } });
    if (reason === 'different branch') await git(tree, 'branch', '-m', 'different');
    await expect(ensureBackgroundCheckoutReady(id)).rejects.toThrow(/did not complete|smudge filter failed/);
    expect(registry.get(id)?.backgroundCheckoutPending).toBe(true);
    await expect(fs.stat(path.join(tree, longFile))).rejects.toMatchObject({ code: 'ENOENT' });
  },
);
