import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WorktreeMeta } from '../worktree/types';

const state = vi.hoisted(() => ({
  root: '',
  registry: new Map<string, WorktreeMeta>(),
  sessionStatus: undefined as string | undefined,
}));
vi.mock('../userDataPath', () => ({ getUserDataDir: () => state.root, getAppDataDir: () => state.root }));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({ readLocalWorktreeReferences: async () => [] }),
  getCurrentDbClientSnapshot: () => ({
    client: {
      drizzle: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => (state.sessionStatus ? [{ status: state.sessionStatus }] : []),
            }),
          }),
        }),
      },
    },
  }),
}));
vi.mock('../worktree/worktreeStore', () => ({
  get: (id: string) => state.registry.get(id) ?? null,
  getForRead: (id: string) => state.registry.get(id) ?? null,
  getAll: () => [...state.registry.values()],
  getAllPaths: () => [...state.registry.values()].map(meta => meta.path),
  captureOwnerStamp: () => ({ dataOwnerId: 'fixture-owner', ownerGeneration: 1 }),
  set: async (id: string, meta: WorktreeMeta, guard?: () => void) => { guard?.(); state.registry.set(id, meta); },
}));

import * as appSessionState from '../appSessionState';
import { configureWorktreeManagerPorts } from '../worktree/WorktreeManagerPorts';
import {
  _resetInMemoryBackgroundCheckoutStateForTests, awaitBackgroundCheckout, createWorktree,
  ensureBackgroundCheckoutReady, ensureLocalTurnCheckoutReady, hasActiveBackgroundCheckout,
  removeWorktreeForSession,
} from '../worktree/WorktreeManager';
import { getBackgroundCheckoutFailure, recordBackgroundCheckoutFailure } from '../worktree/backgroundCheckoutFailure';
import {
  _resetWorktreeDependencyPrepForTests, scheduleWorktreeDependencyPrep,
} from '../worktree/dependencyPrepCore';
import * as commands from '../worktree/gitExec';
import * as store from '../worktree/worktreeStore';
import * as leases from '../worktree/runtimeLeases';
import * as operation from '../utils/operationBudget';
import * as queues from '../worktree/worktreeConcurrency';

const exec = promisify(execFile);
let repo: string;
const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd, windowsHide: true });
const sessionId = 'timeout-task';

beforeEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', process.platform === 'win32' ? 'NUL' : os.devNull);
  state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checkout-timeout-')));
  repo = path.join(state.root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '-b', 'main');
  await fs.mkdir(path.join(repo, '.git', 'hooks'), { recursive: true });
  await git(repo, 'config', 'user.name', 'Fixture');
  await git(repo, 'config', 'user.email', 'fixture@example.invalid');
  await fs.writeFile(path.join(repo, 'file.txt'), 'contents\n');
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'fixture');
  configureWorktreeManagerPorts({
    withPrecreatedSessionOperationLock: async (_id, run) => run(),
    assertPrecreatedSessionNotCancelled: () => {}, sealPrecreatedSessionCancellation: () => {},
    recycleManagedWorktree: async () => {},
  });
});

afterEach(async () => {
  await _resetWorktreeDependencyPrepForTests();
  await awaitBackgroundCheckout(sessionId);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  state.sessionStatus = undefined;
  state.registry.clear();
  _resetInMemoryBackgroundCheckoutStateForTests();
  await fs.rm(state.root, { recursive: true, force: true });
});

async function cleanPendingTree() {
  const name = 'timeout-retry';
  const tree = path.join(repo, '.cindy-worktrees', name);
  await git(repo, 'worktree', 'add', '-b', 'cindy/' + name, tree, 'HEAD');
  state.registry.set(sessionId, {
    sessionId, name, path: tree, baseRepo: repo, branch: 'cindy/' + name, sourceBranch: 'main',
    generation: 'first', createdAt: new Date().toISOString(), creationMs: 10,
    backgroundCheckoutPending: true, ownerStamp: { dataOwnerId: 'fixture-owner' },
  });
  return tree;
}

it('revalidates the same task after a confirmed timeout and a complete manual repair', async () => {
  const tree = await cleanPendingTree();
  await fs.writeFile(path.join(tree, 'notes.txt'), 'untracked notes');
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({
    args: ['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'],
    exitCode: null, stdout: '', stderr: 'timed out', timedOut: true,
  }));
  await ensureBackgroundCheckoutReady(sessionId);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(getBackgroundCheckoutFailure(sessionId)).toBeUndefined();
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('untracked notes');
  await ensureLocalTurnCheckoutReady({ id: sessionId, agentKind: 'acp', workDir: tree, remoteHostId: null, agentDeviceId: null });
});

it.each(['retry', 'restart'])('cleans up its owned lock and revalidates manual repair after a real timeout on %s', async mode => {
  const smudge = path.join(state.root, 'smudge.cjs');
  await fs.writeFile(smudge, "process.stdin.resume(); setInterval(() => {}, 1000);\n");
  await git(repo, 'config', 'filter.slow.smudge', `\"${process.execPath.replaceAll('\\', '/')}\" \"${smudge.replaceAll('\\', '/')}\"`);
  await fs.writeFile(path.join(repo, '.gitattributes'), 'file.txt filter=slow\n');
  await git(repo, 'add', '.gitattributes');
  await git(repo, 'commit', '-m', 'slow filter');
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), [
    '#!/bin/sh', 'if test "$3" = 1; then',
    'marker=$(git rev-parse --git-path checkout-initialized) || exit 1',
    'printf "%s" "$3" > "$marker"', 'fi',
  ].join('\n') + '\n', { mode: 0o755 });
  const run = commands.gitExec;
  vi.spyOn(commands, 'gitExec').mockImplementation((args, cwd, opts) => run(args, cwd,
    args.includes('checkout') || args.includes('read-tree') ? { ...opts, idleTimeoutMs: 1_000 } : opts));
  const result = await createWorktree({ sessionId, baseRepo: repo, name: 'timeout', sourceBranch: 'main' });
  expect(result.ok).toBe(true);
  await awaitBackgroundCheckout(sessionId);
  expect(getBackgroundCheckoutFailure(sessionId)).toMatchObject({ timedOut: true, cleanupUnconfirmed: false });
  const tree = state.registry.get(sessionId)!.path;
  const index = (await git(tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).stdout.trim();
  await expect(fs.lstat(index + '.lock')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.generation).toBe(state.registry.get(sessionId)?.generation);
  await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toThrow();
  await git(repo, 'config', '--unset', 'filter.slow.smudge');
  await git(tree, 'checkout', 'HEAD', '--', '.');
  expect((await git(tree, 'status', '--porcelain')).stdout).toBe('');
  if (mode === 'restart') {
    const disk = JSON.stringify([...state.registry]);
    _resetInMemoryBackgroundCheckoutStateForTests();
    state.registry.clear();
    for (const [id, meta] of JSON.parse(disk)) state.registry.set(id, meta);
  }
  await Promise.all([ensureBackgroundCheckoutReady(sessionId), ensureBackgroundCheckoutReady(sessionId)]);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(state.registry.get(sessionId)).not.toHaveProperty('checkoutTimeoutRecovery');
  expect(await fs.readFile(path.join(path.dirname(index), 'checkout-initialized'), 'utf8')).toBe('1');
  expect((await git(tree, 'status', '--porcelain')).stdout).toBe('');
});

it.each(['modified', 'deleted', 'staged', 'skip-worktree', 'foreign lock', 'owner', 'head', 'generation', 'unconfirmed'])('preserves an unsafe %s tree and refuses dispatch', async kind => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head } });
  const failure = new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: 'timed out', timedOut: true, cleanupUnconfirmed: kind === 'unconfirmed' });
  recordBackgroundCheckoutFailure(sessionId, failure);
  await fs.writeFile(path.join(tree, 'notes.txt'), 'keep notes');
  if (kind === 'modified' || kind === 'staged') await fs.writeFile(path.join(tree, 'file.txt'), 'local edit');
  if (kind === 'staged') await git(tree, 'add', 'file.txt');
  if (kind === 'deleted') await fs.unlink(path.join(tree, 'file.txt'));
  if (kind === 'skip-worktree') await git(tree, 'update-index', '--skip-worktree', 'file.txt');
  if (kind === 'foreign lock') {
    const index = (await git(tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).stdout.trim();
    await fs.writeFile(index + '.lock', 'foreign lock');
  }
  if (kind === 'owner') state.registry.set(sessionId, { ...state.registry.get(sessionId)!, ownerStamp: { dataOwnerId: 'other' } });
  if (kind === 'head') await git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'other head');
  if (kind === 'generation') state.registry.set(sessionId, { ...state.registry.get(sessionId)!, generation: 'other' });
  await expect(ensureLocalTurnCheckoutReady({ id: sessionId, workDir: tree, agentKind: 'acp', remoteHostId: null, agentDeviceId: null })).rejects.toThrow();
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('keep notes');
  if (kind === 'modified' || kind === 'staged') expect(await fs.readFile(path.join(tree, 'file.txt'), 'utf8')).toBe('local edit');
  if (kind === 'foreign lock') {
    const index = (await git(tree, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).stdout.trim();
    expect(await fs.readFile(index + '.lock', 'utf8')).toBe('foreign lock');
  }
});

it.each([false, true])('publishes a complete clean index after successful background checkout with selective paths=%s', async selective => {
  if (selective) {
    await fs.mkdir(path.join(repo, '.claude'));
    await fs.writeFile(path.join(repo, '.claude', 'rules.md'), 'tracked rules');
    await git(repo, 'add', '.claude');
    await git(repo, 'commit', '-m', 'rules');
  }
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), [
    '#!/bin/sh', 'test -z "$GIT_INDEX_FILE" || exit 1',
    selective ? 'test "$3" = 0 || exit 1' : 'test "$3" = 1 || exit 1',
    'if test -f file.txt; then', 'git diff --cached --quiet HEAD || exit 1',
    'git ls-files --error-unmatch file.txt >/dev/null || exit 1', 'fi',
  ].join('\n') + '\n', { mode: 0o755 });
  const result = await createWorktree({ sessionId, baseRepo: repo, name: 'success', sourceBranch: 'main' });
  expect(result.ok).toBe(true);
  await awaitBackgroundCheckout(sessionId);
  await ensureBackgroundCheckoutReady(sessionId);
  const tree = state.registry.get(sessionId)!.path;
  expect(await fs.readFile(path.join(tree, 'file.txt'), 'utf8')).toBe('contents\n');
  if (selective) expect(await fs.readFile(path.join(tree, '.claude', 'rules.md'), 'utf8')).toBe('tracked rules');
  expect((await git(tree, 'status', '--porcelain')).stdout).toBe('');
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
});

it.each([0, 7])('replays post-index-change on the published index and preserves native hook exit %s', async exitCode => {
  const control = path.join(state.root, 'control');
  await git(repo, 'worktree', 'add', '--no-checkout', '-b', 'control', control, 'HEAD');
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-index-change'), [
    '#!/bin/sh', 'marker=$(git rev-parse --git-path index-notification) || exit 1',
    'tracked=$(git ls-files --error-unmatch file.txt) || exit 1',
    'printf "%s %s %s %s\\n" "$1" "$2" "${GIT_INDEX_FILE:-live}" "$tracked" >> "$marker"',
    `exit ${exitCode}`,
  ].join('\n') + '\n', { mode: 0o755 });
  await git(control, 'checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD');
  const notification = async (cwd: string) => fs.readFile((await git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index-notification')).stdout.trim(), 'utf8');
  const native = await notification(control);
  expect(native).toBe('1 0 live file.txt\n');
  const result = await createWorktree({ sessionId, baseRepo: repo, name: 'index-hook', sourceBranch: 'main' });
  expect(result.ok).toBe(true);
  await awaitBackgroundCheckout(sessionId);
  await ensureBackgroundCheckoutReady(sessionId);
  expect(await notification(state.registry.get(sessionId)!.path)).toBe(native);
});

it.runIf(process.platform === 'win32').each(['post-index-change', 'post-checkout'])('preserves native Windows long-path configuration for %s', async hook => {
  await git(repo, 'config', 'core.longpaths', 'false');
  const control = path.join(state.root, 'control');
  await git(repo, 'worktree', 'add', '--no-checkout', '-b', 'control', control, 'HEAD');
  await fs.writeFile(path.join(repo, '.git', 'hooks', hook), [
    '#!/bin/sh', 'marker=$(git rev-parse --git-path hook-longpaths) || exit 1',
    'git config --bool core.longpaths > "$marker"',
  ].join('\n') + '\n', { mode: 0o755 });
  await commands.gitExec(['checkout', '--progress', '--no-recurse-submodules', '--force', 'HEAD'], control, { enableLongPaths: true });
  const configuration = async (cwd: string) => fs.readFile((await git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'hook-longpaths')).stdout.trim(), 'utf8');
  const native = await configuration(control);
  expect(native).toBe('true\n');
  expect((await createWorktree({ sessionId, baseRepo: repo, name: 'hook-config', sourceBranch: 'main' })).ok).toBe(true);
  await awaitBackgroundCheckout(sessionId);
  await ensureBackgroundCheckoutReady(sessionId);
  expect(await configuration(state.registry.get(sessionId)!.path)).toBe(native);
});

it.each(['timedOut', 'aborted', 'cleanupUnconfirmed'] as const)('does not ignore post-index-change %s failures', async failureKind => {
  const acquire = leases.acquireWorktreeRuntimeLease;
  const held: leases.WorktreeRuntimeLease[] = [];
  vi.spyOn(leases, 'acquireWorktreeRuntimeLease').mockImplementation(async (...args) => {
    const lease = await acquire(...args);
    if (lease) held.push(lease);
    return lease;
  });
  const run = commands.gitExec;
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (args.includes('post-index-change')) throw new commands.GitExecError({
      args, exitCode: 1, stdout: '', stderr: '', [failureKind]: true,
    });
    return run(args, cwd, options);
  });
  try {
    expect((await createWorktree({ sessionId, baseRepo: repo, name: 'index-hook-failure', sourceBranch: 'main' })).ok).toBe(true);
    await awaitBackgroundCheckout(sessionId);
    await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toMatchObject({ [failureKind]: true });
    expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  } finally {
    for (const lease of held) await leases.releaseWorktreeRuntimeLease(lease);
  }
});

it.each([
  { selective: false, reload: false }, { selective: true, reload: false },
  { selective: false, reload: true }, { selective: true, reload: true },
])('preserves long-path recovery index with selective=$selective and reload=$reload', async ({ selective, reload }) => {
  const longFile = ['source', 'p'.repeat(72), 'f'.repeat(112) + '.txt'].join('/');
  await fs.mkdir(path.dirname(path.join(repo, longFile)), { recursive: true });
  await fs.writeFile(path.join(repo, longFile), 'long contents');
  if (selective) {
    await fs.mkdir(path.join(repo, '.claude'));
    await fs.writeFile(path.join(repo, '.claude', 'rules.md'), 'tracked rules');
  }
  await git(repo, '-c', 'core.longpaths=true', 'add', '.');
  await git(repo, 'commit', '-m', 'long path');
  vi.spyOn(os, 'platform').mockReturnValue('win32');
  const run = commands.gitExec;
  let failure: commands.GitExecError | undefined;
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (!failure && options?.extraEnv?.GIT_INDEX_FILE && (args.includes('checkout') || args.includes('read-tree'))) {
      await run(['read-tree', 'HEAD'], cwd, options);
      await run(['checkout-index', '-u', '--', 'file.txt'], cwd, options);
      failure = new commands.GitExecError({ args, exitCode: 255, stdout: '', stderr: `error: unable to create file ${longFile}: Filename too long` });
      throw failure;
    }
    return run(args, cwd, options);
  });
  expect((await createWorktree({ sessionId, baseRepo: repo, name: 'long-failure', sourceBranch: 'main' })).ok).toBe(true);
  await awaitBackgroundCheckout(sessionId);
  expect(getBackgroundCheckoutFailure(sessionId)).toBe(failure);
  const tree = state.registry.get(sessionId)!.path;
  expect(path.join(tree, longFile).length).toBeGreaterThanOrEqual(260);
  await fs.writeFile(path.join(tree, 'file.txt'), 'manual edit');
  await fs.writeFile(path.join(tree, 'notes.txt'), 'untracked notes');
  if (reload) {
    const saved = JSON.stringify([...state.registry]);
    _resetInMemoryBackgroundCheckoutStateForTests();
    state.registry.clear();
    for (const [id, meta] of JSON.parse(saved)) state.registry.set(id, meta);
  }
  await ensureBackgroundCheckoutReady(sessionId);
  expect(await fs.readFile(path.join(tree, longFile), 'utf8')).toBe('long contents');
  expect(await fs.readFile(path.join(tree, 'file.txt'), 'utf8')).toBe('manual edit');
  expect(await fs.readFile(path.join(tree, 'notes.txt'), 'utf8')).toBe('untracked notes');
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
});

it('keeps a timeout pending when the post-checkout hook fails and recovers when it is repaired', async () => {
  const tree = await cleanPendingTree();
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const hooks = path.join(repo, '.git', 'hooks');
  await fs.writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\ntest "$3" = 1 && test -f hook-ready\n', { mode: 0o755 });
  await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toBeInstanceOf(commands.GitExecError);
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  await fs.writeFile(path.join(tree, 'hook-ready'), '');
  await ensureBackgroundCheckoutReady(sessionId);
  expect(await fs.readFile(path.join(tree, 'hook-ready'), 'utf8')).toBe('');
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
});

it('checks the generation again after waiting for Git and before clearing the pending marker', async () => {
  await cleanPendingTree();
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  vi.spyOn(store, 'set').mockImplementationOnce(async (_id, _meta, guard) => {
    state.registry.set(sessionId, { ...state.registry.get(sessionId)!, generation: 'replacement' });
    guard?.();
  });
  await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toThrow();
  expect(state.registry.get(sessionId)).toMatchObject({ generation: 'replacement', backgroundCheckoutPending: true });
});

it.each(['read', 'hook'])('does not retry after unconfirmed %s cleanup and metadata reload', async phase => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const acquire = leases.acquireWorktreeRuntimeLease;
  const held: leases.WorktreeRuntimeLease[] = [];
  vi.spyOn(leases, 'acquireWorktreeRuntimeLease').mockImplementation(async (...args) => {
    const lease = await acquire(...args);
    if (lease) held.push(lease);
    return lease;
  });
  const run = commands.gitExec;
  let attempts = 0;
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (args[0] === (phase === 'read' ? 'rev-parse' : 'hook')) {
      attempts += 1;
      throw new commands.GitExecError({ args, exitCode: null, stdout: '', stderr: '', cleanupUnconfirmed: true });
    }
    return run(args, cwd, options);
  });
  try {
    await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toMatchObject({ cleanupUnconfirmed: true });
    expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBe(true);
    const disk = JSON.stringify([...state.registry]);
    _resetInMemoryBackgroundCheckoutStateForTests();
    state.registry.clear();
    for (const [id, meta] of JSON.parse(disk)) state.registry.set(id, meta);
    vi.spyOn(operation, 'assertGitDirectoryReady').mockImplementation(() => {});
    await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toThrow();
    expect(attempts).toBe(1);
    expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  } finally {
    for (const lease of held) await leases.releaseWorktreeRuntimeLease(lease);
  }
});

it.each(['queue', 'git'])('allows retry after confirmed cancellation during %s and metadata reload', async phase => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const controller = new AbortController();
  if (phase === 'queue') vi.spyOn(queues, 'withCheckoutQueue').mockImplementationOnce(async () => {
    controller.abort(new Error('cancelled'));
    throw controller.signal.reason;
  });
  const run = commands.gitExec;
  let completed = 0;
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    const result = await run(args, cwd, options);
    completed += 1;
    if (phase === 'git' && !controller.signal.aborted) controller.abort(new Error('cancelled'));
    return result;
  });
  await expect(ensureBackgroundCheckoutReady(sessionId, controller.signal)).rejects.toThrow('cancelled');
  expect(completed).toBe(phase === 'queue' ? 0 : 1);
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).not.toBe(true);
  const saved = JSON.stringify([...state.registry]);
  _resetInMemoryBackgroundCheckoutStateForTests();
  state.registry.clear();
  for (const [id, meta] of JSON.parse(saved)) state.registry.set(id, meta);
  await ensureBackgroundCheckoutReady(sessionId);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
});

it.each(['owner', 'generation'])('keeps the retry marker if %s changes during cancellation', async changed => {
  await cleanPendingTree();
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const controller = new AbortController();
  vi.spyOn(queues, 'withCheckoutQueue').mockImplementationOnce(async () => {
    if (changed === 'owner') vi.spyOn(store, 'captureOwnerStamp').mockReturnValue({ dataOwnerId: 'fixture-owner', ownerGeneration: 2 });
    else state.registry.set(sessionId, { ...state.registry.get(sessionId)!, generation: 'replacement' });
    controller.abort(new Error('cancelled'));
    throw controller.signal.reason;
  });
  await expect(ensureBackgroundCheckoutReady(sessionId, controller.signal)).rejects.toThrow();
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBe(true);
  if (changed === 'generation') expect(state.registry.get(sessionId)?.generation).toBe('replacement');
});

it('rolls back retryBlocked after cancellation so a later retry still recovers', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  const controller = new AbortController();
  const setMeta = store.set;
  vi.spyOn(store, 'set').mockImplementationOnce(async (id, meta, guard, options) => {
    await setMeta(id, meta, guard, options);
    controller.abort(new Error('user-stopped'));
  });
  await expect(ensureBackgroundCheckoutReady(sessionId, controller.signal)).rejects.toThrow('user-stopped');
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBeUndefined();
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  await ensureBackgroundCheckoutReady(sessionId);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(state.registry.get(sessionId)).not.toHaveProperty('checkoutTimeoutRecovery');
});

it('waits for an in-flight timeout revalidation instead of failing concurrent callers while retryBlocked is set', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const run = commands.gitExec;
  let hookCalls = 0;
  let enteredHook!: () => void;
  const hookEntered = new Promise<void>(resolve => { enteredHook = resolve; });
  let releaseHook!: () => void;
  const hookGate = new Promise<void>(resolve => { releaseHook = resolve; });
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (args[0] === 'hook') {
      hookCalls += 1;
      enteredHook();
      await hookGate;
    }
    return run(args, cwd, options);
  });

  const first = ensureBackgroundCheckoutReady(sessionId);
  await hookEntered;
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBe(true);

  const second = ensureBackgroundCheckoutReady(sessionId);
  releaseHook();
  await Promise.all([first, second]);
  expect(hookCalls).toBe(1);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(state.registry.get(sessionId)).not.toHaveProperty('checkoutTimeoutRecovery');
});

it('allows a waiting concurrent caller to recover after the first caller aborts mid-revalidation', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const controller1 = new AbortController();
  const run = commands.gitExec;
  let enteredFirst = false;
  let entered!: () => void;
  const firstEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    const result = await run(args, cwd, options);
    if (!enteredFirst && args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
      enteredFirst = true;
      entered();
      await gate;
      controller1.abort(new Error('cancelled-first'));
    }
    return result;
  });

  const first = ensureBackgroundCheckoutReady(sessionId, controller1.signal);
  await firstEntered;
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBe(true);

  const second = ensureBackgroundCheckoutReady(sessionId);
  release();
  await expect(first).rejects.toThrow('cancelled-first');
  await expect(second).resolves.toBeUndefined();
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(state.registry.get(sessionId)).not.toHaveProperty('checkoutTimeoutRecovery');
});

it('does not fail a concurrent caller between clearing backgroundCheckoutPending and clearing priorFailure', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const setMeta = store.set;
  let publishedClear!: () => void;
  const clearPublished = new Promise<void>(resolve => { publishedClear = resolve; });
  let releaseClear!: () => void;
  const clearGate = new Promise<void>(resolve => { releaseClear = resolve; });
  vi.spyOn(store, 'set').mockImplementation(async (id, meta, guard, options) => {
    await setMeta(id, meta, guard, options);
    if (!meta.backgroundCheckoutPending) {
      publishedClear();
      await clearGate;
    }
  });

  const first = ensureBackgroundCheckoutReady(sessionId);
  await clearPublished;
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBeUndefined();

  const second = ensureBackgroundCheckoutReady(sessionId);
  releaseClear();
  await Promise.all([first, second]);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
});

it('lets a waiting concurrent caller abort independently without cancelling the active revalidation', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const run = commands.gitExec;
  let enteredHook!: () => void;
  const hookEntered = new Promise<void>(resolve => { enteredHook = resolve; });
  let releaseHook!: () => void;
  const hookGate = new Promise<void>(resolve => { releaseHook = resolve; });
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (args[0] === 'hook') {
      enteredHook();
      await hookGate;
    }
    return run(args, cwd, options);
  });

  const first = ensureBackgroundCheckoutReady(sessionId);
  await hookEntered;

  const controller2 = new AbortController();
  const second = ensureBackgroundCheckoutReady(sessionId, controller2.signal);
  controller2.abort(new Error('cancelled-waiter'));
  await expect(second).rejects.toThrow('cancelled-waiter');

  releaseHook();
  await expect(first).resolves.toBeUndefined();
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(state.registry.get(sessionId)).not.toHaveProperty('checkoutTimeoutRecovery');
});

it('propagates a failing post-checkout hook error to waiting concurrent callers before cached timeout failure and recovers once fixed', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  const hookPath = path.join(repo, '.git', 'hooks', 'post-checkout');
  await fs.writeFile(hookPath, '#!/bin/sh\necho "post-checkout-failed" >&2\nexit 1\n', { mode: 0o755 });
  state.registry.set(sessionId, { ...state.registry.get(sessionId)!, checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' } });
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  const run = commands.gitExec;
  let hookCalls = 0;
  let enteredHook!: () => void;
  const hookEntered = new Promise<void>(resolve => { enteredHook = resolve; });
  let releaseHook!: () => void;
  const hookGate = new Promise<void>(resolve => { releaseHook = resolve; });
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (args[0] === 'hook') {
      hookCalls += 1;
      if (hookCalls === 1) {
        enteredHook();
        await hookGate;
      }
    }
    return run(args, cwd, options);
  });

  const first = ensureBackgroundCheckoutReady(sessionId);
  await hookEntered;
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBe(true);

  const second = ensureBackgroundCheckoutReady(sessionId);
  const settled = Promise.allSettled([first, second]);
  releaseHook();
  const [firstResult, secondResult] = await settled;

  expect(firstResult.status).toBe('rejected');
  expect(secondResult.status).toBe('rejected');
  if (firstResult.status === 'rejected' && secondResult.status === 'rejected') {
    expect(firstResult.reason).toBeInstanceOf(commands.GitExecError);
    expect(secondResult.reason).toBeInstanceOf(commands.GitExecError);
    expect(firstResult.reason).toMatchObject({ timedOut: false, exitCode: 1 });
    expect(secondResult.reason).toMatchObject({ timedOut: false, exitCode: 1 });
    expect((firstResult.reason as commands.GitExecError).stderr).toContain('post-checkout-failed');
    expect((secondResult.reason as commands.GitExecError).stderr).toContain('post-checkout-failed');
  }
  expect(hookCalls).toBe(1);
  expect(state.registry.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  expect(state.registry.get(sessionId)?.checkoutTimeoutRecovery?.retryBlocked).toBeUndefined();

  await fs.writeFile(hookPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await ensureBackgroundCheckoutReady(sessionId);
  expect(hookCalls).toBe(2);
  expect(state.registry.get(sessionId)).not.toHaveProperty('backgroundCheckoutPending');
  expect(state.registry.get(sessionId)).not.toHaveProperty('checkoutTimeoutRecovery');
});

it('cancels dependency-prep owned checkout retry before awaiting it during worktree removal', async () => {
  const tree = await cleanPendingTree();
  const head = (await git(tree, 'rev-parse', 'HEAD')).stdout.trim();
  const meta = {
    ...state.registry.get(sessionId)!,
    checkoutTimeoutRecovery: { generation: 'first', head, checkoutFlag: '1' as const },
  };
  state.registry.set(sessionId, meta);
  state.sessionStatus = 'active';
  recordBackgroundCheckoutFailure(sessionId, new commands.GitExecError({ args: ['checkout'], exitCode: null, stdout: '', stderr: '', timedOut: true }));
  vi.spyOn(appSessionState, 'getActiveDataOwnerPushStamp').mockReturnValue({ dataOwnerId: 'fixture-owner', ownerGeneration: 1 });
  const recycled = vi.fn(async () => {});
  configureWorktreeManagerPorts({
    withPrecreatedSessionOperationLock: async (_id, run) => run(),
    assertPrecreatedSessionNotCancelled: () => {}, sealPrecreatedSessionCancellation: () => {},
    recycleManagedWorktree: recycled,
  });

  const run = commands.gitExec;
  let retryEntered!: () => void;
  const entered = new Promise<void>(resolve => { retryEntered = resolve; });
  let retryAborted = false;
  vi.spyOn(commands, 'gitExec').mockImplementation(async (args, cwd, options) => {
    if (args[0] === 'hook') {
      retryEntered();
      await new Promise<never>((_, reject) => {
        const onAbort = () => {
          retryAborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (options?.signal?.aborted) onAbort();
        else options?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    return run(args, cwd, options);
  });

  scheduleWorktreeDependencyPrep(meta, (signal) => ensureBackgroundCheckoutReady(sessionId, signal));
  await entered;
  expect(hasActiveBackgroundCheckout(sessionId)).toBe(true);

  await removeWorktreeForSession(sessionId, { canRemove: async () => true });

  expect(retryAborted).toBe(true);
  expect(hasActiveBackgroundCheckout(sessionId)).toBe(false);
  expect(recycled).toHaveBeenCalledTimes(1);
});
