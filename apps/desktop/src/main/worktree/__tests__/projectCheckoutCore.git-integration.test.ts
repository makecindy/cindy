import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createOrcaLifecycleService, type OrcaLifecycleDeps } from '../../maker-ipc/orcaLifecycleService';
import { buildOrcaLeadSessionSnapshot, createOrcaWorkerCreationService, type OrcaWorkerCreationDeps } from '../../maker-ipc/orcaWorkerCreationService';
import { createOrcaRemoteWorkers } from '../../maker-ipc/orcaRemoteWorkers';
import { getActiveTeamByLead } from '../../localDb/orcaTeamStore';
import type { OpenOwnedWorker } from '../../maker-ipc/orcaRemoteWorkerWorktreeCore.js';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { CreateSessionOptions } from '@cindy/maker-core';
import { withProjectCheckout } from '../../../../../../packages/maker-core/src/agents/shared/project-checkout';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../appSessionState';
import { markSharedGuestSteer } from '../../maker-host/sharedGuestTurnRegistry';
import { assertLegacyOwnedWorkerMutationAllowed, captureDesktopOwnedWorkerAccount, createOwnedWorkerReceiverHandler } from '../../maker-ipc/orcaRemoteWorkerWorktreeReceiverCore';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { isPersistedOrcaWorkerSessionSync, notePersistedOrcaWorkerSession, resetSessionFlagRegistryForTesting } from '../../localDb/sessionFlagRegistry';
import { clearOrcaManualInterruptTestingState, isKnownOrcaWorkerSession, markKnownOrcaWorkerSession } from '../../maker-ipc/orcaManualInterrupt';
import { createOwnedWorkerLedger, ownedWorkerRecoveryKey } from '../../maker-ipc/orcaRemoteWorkerWorktreeCore';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import * as schema from '../../localDb/schema';
import { applyRemoteDirectoryGrantUpdate } from '../../maker-ipc/remoteDirectoryGrantUpdate';
import { sendToSessionLocks, withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import { sessionCreateToRow } from '../../localDb/mapper';
import { createScopedDesktopRecycler } from '../managedRecycle';
import { restoreRecordedWorktreeWith } from '../restoreRecoveryCore';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { checkReservation, resolveCanonicalProjectSubdir } from '../checkoutReservationCore';
import { createPrecreatedCancellation } from '../precreatedCancellationCore';
import { prepareProjectCheckout, sameProjectWorkingDir } from '../projectCheckoutCore';
import { createWorktree, discardPrecreatedWorktree, ensureBackgroundCheckoutReady, removeWorktreeForSession, restoreReservation } from '../WorktreeManager';
import { GitExecError } from '../gitExec';
import { configureWorktreeManagerPorts } from '../WorktreeManagerPorts';
import { getForRead, set as registerWorktree } from '../worktreeStore';
import { getManagedWorktreeReadinessForSession } from '../restore';
import { readRecycleRecord } from '../recycleJournal';

vi.mock('../liveSessionRefs', async (load) => ({
  ...await load<typeof import('../liveSessionRefs')>(),
  loadLiveSessionPathKeys: async () => new Set<string>(),
}));
vi.mock('../legacyRuntimeGuard', () => ({
  withLegacyWorktreeRuntimeGuard: <T>(task: (isHeld: () => boolean) => Promise<T>) => task(() => true),
}));
vi.mock('../WorktreeManagerPorts.desktop.js', () => ({}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const failure = vi.hoisted(() => ({
  onAdd: null as ((args: readonly string[], cwd: string) => void) | null,
  onRemove: null as ((args: readonly string[], cwd: string) => void) | null,
  onWithdrawBranch: null as ((args: readonly string[], cwd: string) => void) | null,
  hideHookCommand: false,
  createWorktreeOverride: null as ((...args: unknown[]) => unknown) | null,
}));
vi.mock('../WorktreeManager', async (load) => {
  const actual = await load<typeof import('../WorktreeManager')>();
  return {
    ...actual,
    createWorktree: (...args: Parameters<typeof actual.createWorktree>) => {
      if (failure.createWorktreeOverride) {
        return failure.createWorktreeOverride(...args) as ReturnType<typeof actual.createWorktree>;
      }
      return actual.createWorktree(...args);
    },
  };
});
vi.mock('../gitExec', async (load) => {
  const actual = await load<typeof import('../gitExec')>();
  return { ...actual, gitExec: (...args: Parameters<typeof actual.gitExec>) => {
    if (failure.hideHookCommand && args[0][0] === '--list-cmds=builtins') {
      return Promise.resolve({ stdout: 'checkout\n', stderr: '' });
    }
    if (args[0].includes('worktree') && args[0].includes('add')) failure.onAdd?.(args[0], args[1] ?? '');
    if (args[0].includes('worktree') && args[0].includes('remove')) failure.onRemove?.(args[0], args[1] ?? '');
    if (args[0][0] === 'update-ref' && args[0][1] === '-d' && args[0][2]?.startsWith('refs/heads/')) {
      failure.onWithdrawBranch?.(args[0], args[1] ?? '');
    }
    return actual.gitExec(...args);
  } };
});

let root: string;
const owner = 'project-checkout-test';
const guard = () => {};
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-project-checkout-')));
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  configureUserDataDir(root);
  configureAppDataDir(root);
  commitVolatileAppSession('cloud', owner);
  configureWorktreeManagerPorts({
    ...createPrecreatedCancellation({ app: { getPath: () => root }, readOwnerId: () => owner }),
    recycleManagedWorktree: async () => { throw new Error('Unexpected recycle'); },
  });
});

afterAll(async () => {
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function initProject() {
  const id = randomUUID();
  const repo = path.join(root, 'repo-' + id);
  await fs.mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  await fs.writeFile(path.join(repo, 'project.txt'), 'original');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'original');
  return { id, repo };
}

async function reserve(onCheckout?: (sessionId: string) => void) {
  const { id, repo } = await initProject();
  const head = git(repo, 'rev-parse', 'HEAD');
  const request = {
    sessionId: id, baseRepo: repo, name: 'eager-archimedes', sourceBranch: 'main',
    onDemand: true, agentKind: 'codex' as const, recoveryKey: randomUUID(),
  };
  const options = { awaitFullCheckout: true, deferDbSync: true, assertWriteAllowed: guard };
  const response = await createWorktree(request, options);
  if (!response.ok) throw new Error(response.error.message);
  const { meta } = response;
  expect(meta.pendingCommit).toBe(head);
  expect(getForRead(id)).toEqual(meta);
  expect(await fs.readdir(meta.path)).toEqual(['.git']);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  const opts = { workingDir: meta.path, agentKind: request.agentKind } as CreateSessionOptions;
  await prepareProjectCheckout(id, opts, guard, onCheckout);
  expect(opts.readOnlyTools).toBe(true);
  const snapshot = opts.imProjectQuery?.snapshot;
  if (!snapshot) throw new Error('Missing project snapshot');
  return { id, repo, meta, head, snapshot, request, options };
}

it('withdraws access to the owner permission mode during a guest turn', async () => {
  const { id, snapshot } = await reserve();
  expect(snapshot.isOwnerTurn?.()).toBe(true);
  const release = markSharedGuestSteer({ id, instanceId: 'guest-turn' });
  try {
    expect(snapshot.isOwnerTurn?.()).toBe(false);
  } finally { release(); }
  expect(snapshot.isOwnerTurn?.()).toBe(true);
}, 30_000);

it('reads the pinned project without a Git checkout until activation, even when the source moved', async () => {
  const onCheckout = vi.fn((id: string) => expect(getForRead(id)?.pendingCommit).toBeUndefined());
  const { id, repo, meta, head, snapshot, request, options } = await reserve(onCheckout);
  expect(await createWorktree(request, options)).toMatchObject({ ok: true, meta: { generation: meta.generation } });
  await fs.writeFile(path.join(repo, 'project.txt'), 'new contents');
  git(repo, 'commit', '-qam', 'moved');
  const result = JSON.parse(await snapshot.read('snapshot_read', { path: 'project.txt' }));
  expect(result.items[0].text).toBe('original');
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
  expect(onCheckout).not.toHaveBeenCalled();
  await snapshot.activate(new AbortController().signal);
  expect(onCheckout).toHaveBeenCalledExactlyOnceWith(id);
  expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(meta.path, 'branch', '--show-current')).toBe(meta.branch);
  expect(await fs.readFile(path.join(meta.path, 'project.txt'), 'utf8')).toBe('original');
  expect(await fs.readFile(path.join(repo, 'project.txt'), 'utf8')).toBe('new contents');
  expect(getForRead(id)).toMatchObject({ path: meta.path, sourceBranch: 'main', branch: meta.branch, ownerStamp: { dataOwnerId: owner } });
  expect(getForRead(id)?.pendingCommit).toBeUndefined();
  expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
}, 30_000);

it('applies a library grant queued during checkout without terminating the task', async () => {
  const { id, snapshot } = await reserve();
  const query = { requested: false, snapshot };
  const initial = {
    id, agentKind: 'codex' as const, model: 'test', async send() { query.requested = true; },
    async steer() {}, async abort() {}, async close() {}, setInteractionResolver() {},
    async setExtraDirs() {},
    async *events() { yield { type: 'done' as const, data: {} }; },
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
  };
  const next = { ...initial, send: vi.fn(async () => {}), setExtraDirs: vi.fn(async () => {}) };
  const handle = withProjectCheckout(initial, query, async () => next);
  const terminate = vi.fn(() => handle.close());
  const activate = snapshot.activate;
  let sync: Promise<unknown> | undefined;
  snapshot.activate = async signal => {
    sync = withSendToSessionLock(id, () => applyRemoteDirectoryGrantUpdate('extraDirs', ['/library'], {
      setExtraDirs: dirs => handle.setExtraDirs!(dirs),
      setWritableDirs: async () => {},
    }, {
      validate: async valid => ({ valid, rejected: [] }),
      readExtraDirs: async () => [], readWritableDirs: async () => [],
      excludeConflicts: async dirs => [...dirs], persist: async () => {}, terminate,
    })).catch(error => error);
    await activate(signal);
  };
  try {
    await handle.send({ type: 'user', content: 'Edit project' });
    for await (const event of handle.events()) {
      expect(event.type).not.toBe('error');
      if (event.type === 'status') {
        await expect(handle.send({ type: 'user', content: 'Another edit' })).rejects.toThrow('Project checkout in progress');
      }
    }
    expect(await sync).toMatchObject({ dirs: ['/library'] });
    expect(terminate).not.toHaveBeenCalled();
    expect(next.send).toHaveBeenCalledOnce();
    expect(next.setExtraDirs).toHaveBeenCalledWith(['/library']);
  } finally { await handle.close(); }
}, 30_000);

it.each(['.DS_Store', '._.git', 'keep.txt', 'during-unlink', 'during-rmdir'])(
  'reports a safe checkout conflict for %s and retries at the pinned commit',
  async entry => {
    const { id, repo, meta, head, snapshot } = await reserve();
    const added = path.join(meta.path, entry);
    const writeExtra = () => fs.writeFile(added, 'private bytes');
    const unlink = fs.unlink.bind(fs);
    const rmdir = fs.rmdir.bind(fs);
    const inject = entry === 'during-unlink' ? vi.spyOn(fs, 'unlink').mockImplementation(async file => {
      await unlink(file);
      if (file === path.join(meta.path, '.git')) await writeExtra();
    }) : entry === 'during-rmdir' ? vi.spyOn(fs, 'rmdir').mockImplementation(async dir => {
      if (dir === meta.path) await writeExtra();
      await rmdir(dir);
    }) : undefined;
    if (!inject) await writeExtra();
    const query = { requested: false, snapshot };
    const handle = withProjectCheckout({
      id, agentKind: 'codex', model: 'test', async send() { query.requested = true; },
      async steer() {}, async abort() {}, async close() {}, setInteractionResolver() {},
      async *events() { yield { type: 'done' as const, data: {} }; },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    }, query, async () => { throw new Error('Unexpected resume'); });
    try {
      await handle.send({ type: 'user', content: 'Edit project' });
      const events = [];
      for await (const event of handle.events()) events.push(event);
      expect(events.at(-1)).toMatchObject({
        type: 'error', data: { reason: 'worktree-reservation-conflict', message: expect.stringContaining('contains files') },
      });
      const failure = JSON.stringify(events.at(-1));
      for (const value of [repo, entry, 'private bytes']) expect(failure).not.toContain(value);
    } finally {
      inject?.mockRestore();
      await handle.close();
    }
    expect(await fs.readFile(added, 'utf8')).toBe('private bytes');
    await checkReservation(meta);
    expect(getForRead(id)?.generation).toBe(meta.generation);
    await fs.rename(added, path.join(repo, 'saved'));
    await snapshot.activate(new AbortController().signal);
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(getForRead(id)?.pendingCommit).toBeUndefined();
  }, 30_000,
);

it.skipIf(process.platform !== 'darwin')('withholds recovery guidance when a sidecar prevents restoring the marker', async () => {
  const { meta, snapshot } = await reserve();
  const file = path.join(meta.path, '.git');
  const sidecar = path.join(meta.path, '._.git');
  const unlink = fs.unlink.bind(fs);
  const remove = vi.spyOn(fs, 'unlink').mockImplementation(async target => {
    await unlink(target);
    if (target === file) await fs.writeFile(sidecar, 'keep', { flag: 'wx' });
  });
  try {
    await expect(snapshot.activate(new AbortController().signal)).rejects.toThrow('reservation changed');
    await expect(fs.lstat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(sidecar, 'utf8')).toBe('keep');
  } finally {
    remove.mockRestore();
  }
}, 30_000);

it('withholds recovery guidance when the marker changes as the extra file is discovered', async () => {
  const { meta, snapshot } = await reserve();
  const file = path.join(meta.path, '.git');
  const extra = path.join(meta.path, 'keep.txt');
  await fs.writeFile(extra, 'keep');
  const readdir = fs.readdir.bind(fs);
  let replaced = false;
  const read = vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
    if (!replaced && args[0] === meta.path) {
      replaced = true;
      await fs.writeFile(file, 'replacement');
    }
    return readdir(...args);
  });
  try {
    await expect(snapshot.activate(new AbortController().signal)).rejects.toThrow('reservation changed');
    expect(replaced).toBe(true);
    expect(await fs.readFile(file, 'utf8')).toBe('replacement');
    expect(await fs.readFile(extra, 'utf8')).toBe('keep');
  } finally {
    read.mockRestore();
  }
}, 30_000);

it.each(['abort', 'failure'])('allows retry after %s while provisioning the checkout', async mode => {
  const { id, repo, meta, head, snapshot } = await reserve();
  const controller = new AbortController();
  failure.onAdd = () => {
    if (mode === 'abort') controller.abort();
    else throw new Error('checkout failed');
  };
  try {
    await expect(snapshot.activate(controller.signal)).rejects.toThrow();
  } finally {
    failure.onAdd = null;
  }
  expect(getForRead(id)?.generation).toBe(meta.generation);
  await checkReservation(meta);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  await snapshot.activate(new AbortController().signal);
  expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(getForRead(id)?.pendingCommit).toBeUndefined();
}, 30_000);

it('discards a reserved project without creating or deleting a real branch', async () => {
  const { id, repo, meta, head } = await reserve();
  git(repo, 'branch', meta.branch, head);
  await removeWorktreeForSession(id, { canRemove: async () => true });
  expect(getForRead(id)).toBeNull();
  await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  const { readRecycleRecord } = await import('../recycleJournal');
  expect(await readRecycleRecord(meta.path)).toBeNull();
}, 30_000);

it('refuses to resume or activate a modified reservation and leaves the replacement in place', async () => {
  const { id, repo, meta, snapshot, request, options } = await reserve();
  const marker = path.join(meta.path, '.git');
  await fs.writeFile(marker, 'replacement');
  await expect(snapshot.read('snapshot_read', { path: 'project.txt' })).rejects.toThrow();
  await expect(snapshot.activate(new AbortController().signal)).rejects.toThrow();
  expect((await createWorktree(request, options)).ok).toBe(false);
  expect(getForRead(id)?.generation).toBe(meta.generation);
  expect(await fs.readFile(marker, 'utf8')).toBe('replacement');
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
}, 30_000);

it('preserves sanitized git summary and incomplete checkout warning when createWorktree returns ok:false', async () => {
  const { id, meta, request } = await reserve();
  const secretPath = path.join(meta.baseRepo, 'private-dir', 'secret.txt');
  const rawError = {
    kind: 'unknown' as const,
    message: '操作失败',
    rawStderr: `fatal: unable to read sha1 file of ${secretPath} token=ghp_supersecret123`,
  };
  failure.createWorktreeOverride = async () => ({ ok: false, error: rawError });
  try {
    const opts = { workingDir: meta.path, agentKind: request.agentKind, reviewMode: true } as CreateSessionOptions;
    let caught: unknown;
    try {
      await prepareProjectCheckout(id, opts, guard);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('fatal: unable to read sha1 file');
    expect(message).toContain('隔离工作区未完整检出');
    expect(message).toContain('请勿在该目录继续修改代码');
    expect(message).not.toContain(secretPath);
    expect(message).not.toContain('ghp_supersecret123');
    await checkReservation(meta);
    expect(getForRead(id)?.generation).toBe(meta.generation);
  } finally {
    failure.createWorktreeOverride = null;
  }
}, 30_000);

it('preserves built-in hints when formatting incomplete checkout errors', async () => {
  const { id, meta, request } = await reserve();
  const cases = [
    {
      error: {
        kind: 'git-not-installed' as const,
        message: '未检测到 git 命令',
        hint: '请先安装 git(https://git-scm.com/downloads)后重试',
      },
    },
    {
      error: {
        kind: 'lfs-error' as const,
        message: 'LFS 操作失败',
        hint: '请检查 git-lfs 安装与认证(git lfs install / git lfs pull)',
      },
    },
    {
      error: {
        kind: 'permission-denied' as const,
        message: '文件或目录权限不足或被占用',
        hint: '请关闭可能占用文件的程序(编辑器/终端/杀毒软件)后重试',
      },
    },
  ];
  try {
    for (const { error } of cases) {
      failure.createWorktreeOverride = async () => ({ ok: false, error });
      const opts = { workingDir: meta.path, agentKind: request.agentKind, reviewMode: true } as CreateSessionOptions;
      await expect(prepareProjectCheckout(id, opts, guard)).rejects.toThrow(error.hint);
    }
  } finally {
    failure.createWorktreeOverride = null;
  }
}, 30_000);

it('surfaces timeout reason and incomplete checkout warning when git worktree add times out', async () => {
  const { id, repo, meta, snapshot } = await reserve();
  failure.onAdd = () => {
    throw new GitExecError({
      args: ['worktree', 'add', '-b', meta.branch, meta.path, meta.pendingCommit!],
      exitCode: null,
      stdout: '',
      stderr: 'timed out after 120000ms; process tree terminated',
      timedOut: true,
    });
  };
  try {
    let caught: unknown;
    try {
      await snapshot.activate(new AbortController().signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('隔离工作区未完整检出');
    expect(message).toContain('超时');
    expect(message).toContain('timed out after 120000ms');
  } finally {
    failure.onAdd = null;
  }
  await checkReservation(meta);
  expect(getForRead(id)?.generation).toBe(meta.generation);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
}, 30_000);

it.each(['branch-and-dir', 'branch-only'] as const)(
  'rolls back partial %s and restores reservation when git worktree add fails',
  async (kind) => {
    const { id, repo, meta, head, snapshot } = await reserve();
    failure.onAdd = (_args, repoDir) => {
      git(repoDir, 'branch', meta.branch, head);
      if (kind === 'branch-and-dir') {
        fsSync.mkdirSync(meta.path, { recursive: true });
      }
      throw new Error('simulated worktree add failure');
    };
    try {
      const direct = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(direct.ok).toBe(false);
    } finally {
      failure.onAdd = null;
    }
    expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
    expect(getForRead(id)?.generation).toBe(meta.generation);
    await checkReservation(meta);
    const promoted = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(promoted).toMatchObject({ ok: true, meta: { ownerStamp: { dataOwnerId: owner } } });
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(getForRead(id)?.pendingCommit).toBeUndefined();
    expect(getForRead(id)?.ownerStamp).toEqual({ dataOwnerId: owner });
  },
  30_000,
);

it.each(['restore', 'direct-retry'] as const)(
  'recovers reservation and retries activation via %s when branch cleanup throws once during rollback',
  async (mode) => {
    const { id, repo, meta, head } = await reserve();
    failure.onAdd = (_args, repoDir) => {
      git(repoDir, 'branch', meta.branch, head);
      throw new Error('simulated worktree add failure');
    };
    failure.onWithdrawBranch = () => {
      throw new Error('transient ref lock');
    };
    try {
      const direct = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(direct.ok).toBe(false);
      await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
      expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    } finally {
      failure.onAdd = null;
      failure.onWithdrawBranch = null;
    }
    if (mode === 'restore') {
      await restoreReservation(meta, guard);
      await checkReservation(meta);
      expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
      expect(getForRead(id)?.activatingBranch).toBeUndefined();
    }
    const promoted = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(promoted).toMatchObject({ ok: true, meta: { ownerStamp: { dataOwnerId: owner } } });
    expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    expect(getForRead(id)?.pendingCommit).toBeUndefined();
    expect(getForRead(id)?.activatingBranch).toBeUndefined();
  },
  30_000,
);

it('does not recreate reservation placeholder when created branch moved away from sourceCommit during rollback', async () => {
  const { id, repo, meta, head } = await reserve();
  await fs.writeFile(path.join(repo, 'project.txt'), 'moved head');
  git(repo, 'commit', '-qam', 'second');
  const second = git(repo, 'rev-parse', 'HEAD');
  failure.onAdd = (_args, repoDir) => {
    git(repoDir, 'branch', meta.branch, second);
    throw new Error('simulated worktree add failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
  } finally {
    failure.onAdd = null;
  }
  await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  await expect(restoreReservation(meta, guard)).rejects.toThrow('The reserved branch is in use');
  await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  await removeWorktreeForSession(id, { canRemove: async () => true });
  expect(getForRead(id)).toBeNull();
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
}, 30_000);

it('rolls back partial registered checkout directory and restores reservation when git worktree add fails mid-checkout', async () => {
  const { id, repo, meta, head, snapshot } = await reserve();
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'worktree', 'add', '--no-checkout', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'original');
    throw new Error('simulated mid-checkout failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
  } finally {
    failure.onAdd = null;
  }
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
  expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
  await checkReservation(meta);
  expect(getForRead(id)?.activatingBranch).toBeUndefined();
  await snapshot.activate(new AbortController().signal);
  expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
  expect(getForRead(id)?.pendingCommit).toBeUndefined();
}, 30_000);

it.each(['restore-and-retry', 'direct-retry', 'remove'] as const)(
  'handles a partial registered worktree left with activatingBranch during %s',
  async (mode) => {
    const { id, repo, meta, head } = await reserve();
    let seeded = false;
    failure.onAdd = (_args, repoDir) => {
      if (seeded) return;
      seeded = true;
      git(repoDir, 'worktree', 'add', '--no-checkout', '-b', meta.branch, meta.path, head);
      fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'original');
      throw new Error('simulated mid-checkout failure');
    };
    failure.onRemove = () => {
      throw new Error('simulated transient worktree remove failure');
    };
    try {
      const direct = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(direct.ok).toBe(false);
      expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
      expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
      expect(await fs.stat(meta.path)).toBeTruthy();
    } finally {
      failure.onAdd = null;
      failure.onRemove = null;
    }
    if (mode === 'restore-and-retry' || mode === 'direct-retry') {
      if (mode === 'restore-and-retry') {
        await restoreReservation(meta, guard);
        await checkReservation(meta);
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
        expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
        expect(getForRead(id)?.activatingBranch).toBeUndefined();
      }
      const promoted = await createWorktree({
        sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
        recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
      }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
      expect(promoted).toMatchObject({ ok: true, meta: { ownerStamp: { dataOwnerId: owner } } });
      expect(git(meta.path, 'rev-parse', 'HEAD')).toBe(head);
    } else {
      await removeWorktreeForSession(id, { canRemove: async () => true });
      expect(getForRead(id)).toBeNull();
      await expect(fs.stat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
      expect(git(repo, 'branch', '--list', meta.branch)).toBe('');
      expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
    }
  },
  30_000,
);

it('preserves activation branch and unregistered non-empty directory when incomplete cleanup fails', async () => {
  const { id, repo, meta, head } = await reserve();
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'branch', meta.branch, head);
    fsSync.mkdirSync(meta.path, { recursive: true });
    fsSync.writeFileSync(path.join(meta.path, 'leftover.txt'), 'preserve-me');
    throw new Error('simulated mid-checkout failure');
  };
  failure.onWithdrawBranch = () => {
    throw new Error('transient ref lock');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
    expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
    expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');
  } finally {
    failure.onAdd = null;
    failure.onWithdrawBranch = null;
  }

  await expect(restoreReservation(meta, guard)).rejects.toThrow('Failed to clean up incomplete checkout reservation');
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');
  expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });

  const retried = await createWorktree({
    sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
    recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
  }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
  expect(retried.ok).toBe(false);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');

  await expect(removeWorktreeForSession(id, { canRemove: async () => true })).rejects.toThrow(
    'Failed to clean up incomplete checkout reservation',
  );
  expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
  expect(await fs.readFile(path.join(meta.path, 'leftover.txt'), 'utf8')).toBe('preserve-me');
  expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
}, 30_000);

it('preserves a registered checkout with uncommitted local work while the branch is still at the pending commit', async () => {
  const { id, repo, meta, head } = await reserve();
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'worktree', 'add', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'notes.txt'), 'uncommitted-work');
    throw new Error('simulated mid-checkout failure');
  };
  failure.onRemove = () => {
    throw new Error('simulated transient worktree remove failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
  } finally {
    failure.onAdd = null;
    failure.onRemove = null;
  }
  const expectPreserved = async () => {
    expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
    expect(git(repo, 'rev-parse', meta.branch)).toBe(head);
    expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');
  };
  await expectPreserved();

  await expect(restoreReservation(meta, guard)).rejects.toThrow('Failed to clean up incomplete checkout reservation');
  await expectPreserved();

  const retried = await createWorktree({
    sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
    recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
  }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
  expect(retried.ok).toBe(false);
  await expectPreserved();

  await expect(removeWorktreeForSession(id, { canRemove: async () => true })).rejects.toThrow(
    'Failed to clean up incomplete checkout reservation',
  );
  await expectPreserved();

  await fs.rm(path.join(meta.path, 'notes.txt'));
  await restoreReservation(meta, guard);
  await checkReservation(meta);
  expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(meta.name);
}, 30_000);

it('preserves a registered checkout and moved branch when recovery runs after the branch advanced', async () => {
  const { id, repo, meta, head } = await reserve();
  let second = '';
  let seeded = false;
  failure.onAdd = (_args, repoDir) => {
    if (seeded) return;
    seeded = true;
    git(repoDir, 'worktree', 'add', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'committed-work');
    git(meta.path, 'add', 'project.txt');
    git(meta.path, 'commit', '-m', 'advance activation branch');
    second = git(meta.path, 'rev-parse', 'HEAD');
    fsSync.writeFileSync(path.join(meta.path, 'notes.txt'), 'uncommitted-work');
    throw new Error('simulated mid-checkout failure');
  };
  try {
    const direct = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(direct.ok).toBe(false);
    expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
    expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
    expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');
  } finally {
    failure.onAdd = null;
  }

  await expect(restoreReservation(meta, guard)).rejects.toThrow('The reserved branch is in use');
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');

  const retried = await createWorktree({
    sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
    recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
  }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
  expect(retried.ok).toBe(false);
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');

  await expect(removeWorktreeForSession(id, { canRemove: async () => true })).rejects.toThrow(
    'The reserved branch is in use',
  );
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(meta.name);
  expect(git(repo, 'rev-parse', meta.branch)).toBe(second);
  expect(await fs.readFile(path.join(meta.path, 'notes.txt'), 'utf8')).toBe('uncommitted-work');
  expect(getForRead(id)).toMatchObject({ generation: meta.generation, pendingCommit: head, activatingBranch: true });
}, 30_000);

it('keeps a failed creation recoverable when its branch is checked out in another worktree', async () => {
  const { repo, head, options } = await reserve();
  const sessionId = randomUUID();
  const other = path.join(root, 'other-' + sessionId);
  const branch = 'cindy/held-elsewhere';
  const onRollbackConfirmed = vi.fn();
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  failure.onRemove = () => { git(repo, 'worktree', 'add', '--force', '--no-checkout', other, branch); };
  try {
    const result = await createWorktree({
      sessionId, baseRepo: repo, sourceBranch: 'main', name: 'held-elsewhere', recoveryKey: randomUUID(),
    }, { ...options, onRollbackConfirmed });
    expect(git(other, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${branch}`);
    expect(git(other, 'rev-parse', 'HEAD')).toBe(head);
    expect(result).toMatchObject({ ok: false, recoverable: true });
    expect(onRollbackConfirmed).not.toHaveBeenCalled();
  } finally {
    failure.onRemove = null;
  }
}, 30_000);

it('keeps a branch redirected to the same commit before rollback checks ownership', async () => {
  const { repo, head, options } = await reserve();
  const branchRef = 'refs/heads/cindy/alias-rollback';
  const onRollbackConfirmed = vi.fn();
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  const redirect = vi.fn(() => { git(repo, 'symbolic-ref', branchRef, 'refs/heads/main'); });
  failure.onRemove = redirect;
  try {
    const result = await createWorktree({
      sessionId: randomUUID(), baseRepo: repo, sourceBranch: 'main', name: 'alias-rollback', recoveryKey: randomUUID(),
    }, { ...options, onRollbackConfirmed });
    expect(redirect).toHaveBeenCalled();
    expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(git(repo, 'symbolic-ref', branchRef)).toBe('refs/heads/main');
    expect(result).toMatchObject({ ok: false, recoverable: true });
    expect(onRollbackConfirmed).not.toHaveBeenCalled();
  } finally {
    failure.onRemove = null;
  }
}, 30_000);

it('does not delete the destination of a branch redirected during rollback', async () => {
  const { repo, head, options } = await reserve();
  const sessionId = randomUUID();
  const branchRef = 'refs/heads/cindy/redirected';
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  const redirect = vi.fn(() => { git(repo, 'symbolic-ref', branchRef, 'refs/heads/main'); });
  failure.onWithdrawBranch = redirect;
  try {
    const result = await createWorktree({
      sessionId, baseRepo: repo, sourceBranch: 'main', name: 'redirected', recoveryKey: randomUUID(),
    }, options);
    expect(result.ok).toBe(false);
    expect(redirect).toHaveBeenCalled();
    expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(head);
  } finally {
    failure.onWithdrawBranch = null;
  }
}, 30_000);

it('keeps a precreated branch redirected before cleanup even if its tip is unchanged', async () => {
  const { repo, head, options } = await reserve();
  const sessionId = randomUUID();
  const result = await createWorktree({
    sessionId, baseRepo: repo, sourceBranch: 'main', name: 'precreated-alias', recoveryKey: randomUUID(),
  }, options);
  if (!result.ok) throw new Error(result.error.message);
  const branchRef = 'refs/heads/' + result.meta.branch;
  const redirect = vi.fn(() => { git(repo, 'symbolic-ref', branchRef, 'refs/heads/main'); });
  failure.onRemove = redirect;
  try {
    const discarded = await discardPrecreatedWorktree(sessionId, result.meta.path, { canRemove: async () => true });
    expect(redirect).toHaveBeenCalled();
    expect(git(repo, 'rev-parse', 'refs/heads/main')).toBe(head);
    expect(git(repo, 'symbolic-ref', branchRef)).toBe('refs/heads/main');
    expect(discarded).toEqual({ status: 'discarded', branchDeleted: false });
  } finally {
    failure.onRemove = null;
  }
}, 30_000);

it('preserves a precreated branch checked out in another worktree when discarding its directory', async () => {
  const { repo, head, options } = await reserve();
  const sessionId = randomUUID();
  const other = path.join(root, 'other-' + sessionId);
  const result = await createWorktree({
    sessionId, baseRepo: repo, sourceBranch: 'main', name: 'precreated-held', recoveryKey: randomUUID(),
  }, options);
  if (!result.ok) throw new Error(result.error.message);
  const { branch, path: worktreePath } = result.meta;
  git(repo, 'worktree', 'add', '--force', '--no-checkout', other, branch);

  const discarded = await discardPrecreatedWorktree(sessionId, worktreePath, { canRemove: async () => true });
  expect(discarded).toEqual({ status: 'discarded', branchDeleted: false });
  expect(fsSync.existsSync(worktreePath)).toBe(false);
  expect(git(other, 'rev-parse', 'HEAD')).toBe(head);
}, 30_000);

it('deletes a precreated generated branch when its source branch matches an earlier tag', async () => {
  const { id: sessionId, repo } = await initProject();
  git(repo, 'tag', 'main');
  await fs.writeFile(path.join(repo, 'project.txt'), 'updated');
  git(repo, 'commit', '-qam', 'advance main');
  const refs = () => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const beforeRefs = refs();
  const beforeWorktrees = git(repo, 'worktree', 'list', '--porcelain');

  const created = await createWorktree(
    { sessionId, baseRepo: repo, sourceBranch: 'main', name: 'tag-collision', recoveryKey: randomUUID() },
    { trackBackgroundCheckout: true, strictSelectiveCheckout: true, refreshDefaultSource: true, deferDbSync: true },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  await ensureBackgroundCheckoutReady(sessionId);

  await expect(discardPrecreatedWorktree(sessionId, created.meta.path, { canRemove: async () => true }))
    .resolves.toEqual({ status: 'discarded', branchDeleted: true });
  expect(refs()).toBe(beforeRefs);
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(beforeWorktrees);
  expect(await fs.readdir(path.dirname(created.meta.path))).toEqual([]);
}, 30_000);

it('deletes a precreated generated branch when its branch name matches a tag outside its source branch', async () => {
  const { id: sessionId, repo } = await initProject();
  const baseCommit = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '--detach', '-q');
  await fs.writeFile(path.join(repo, 'project.txt'), 'tag-only commit');
  git(repo, 'commit', '-qam', 'tag commit');
  git(repo, 'tag', 'cindy/branch-tag-collision');
  git(repo, 'checkout', '-q', 'main');
  expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseCommit);
  const refs = () => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const beforeRefs = refs();
  const beforeWorktrees = git(repo, 'worktree', 'list', '--porcelain');

  const created = await createWorktree(
    { sessionId, baseRepo: repo, sourceBranch: 'main', name: 'branch-tag-collision', recoveryKey: randomUUID() },
    { trackBackgroundCheckout: true, strictSelectiveCheckout: true, refreshDefaultSource: true, deferDbSync: true },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  await ensureBackgroundCheckoutReady(sessionId);

  await expect(discardPrecreatedWorktree(sessionId, created.meta.path, { canRemove: async () => true }))
    .resolves.toEqual({ status: 'discarded', branchDeleted: true });
  expect(refs()).toBe(beforeRefs);
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(beforeWorktrees);
  expect(await fs.readdir(path.dirname(created.meta.path))).toEqual([]);
}, 30_000);

it('preserves a precreated generated branch when only an earlier same-named tag remains for its source branch', async () => {
  const { id: sessionId, repo } = await initProject();
  git(repo, 'tag', 'release');
  git(repo, 'checkout', '-qb', 'release');
  await fs.writeFile(path.join(repo, 'project.txt'), 'updated');
  git(repo, 'commit', '-qam', 'advance release');
  const created = await createWorktree(
    { sessionId, baseRepo: repo, sourceBranch: 'release', name: 'tag-only-source', recoveryKey: randomUUID() },
    { trackBackgroundCheckout: true, strictSelectiveCheckout: true, refreshDefaultSource: true, deferDbSync: true },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  await ensureBackgroundCheckoutReady(sessionId);
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'branch', '-D', 'release');

  await expect(discardPrecreatedWorktree(sessionId, created.meta.path, { canRemove: async () => true }))
    .resolves.toEqual({ status: 'discarded', branchDeleted: false });
  expect(git(repo, 'rev-parse', `refs/heads/${created.meta.branch}`))
    .not.toBe(git(repo, 'rev-parse', 'refs/tags/release'));
}, 30_000);

it('preserves a reservation branch claimed by another worktree during activation rollback', async () => {
  const { id, repo, meta, head } = await reserve();
  const other = path.join(root, 'activation-other');
  failure.onAdd = (_args, repoDir) => {
    git(repoDir, 'worktree', 'add', '--no-checkout', '-b', meta.branch, meta.path, head);
    fsSync.writeFileSync(path.join(meta.path, 'project.txt'), 'original');
    throw new Error('simulated mid-checkout failure');
  };
  failure.onRemove = () => { git(repo, 'worktree', 'add', '--force', '--no-checkout', other, meta.branch); };
  try {
    const result = await createWorktree({
      sessionId: id, name: meta.name, sourceBranch: head, baseRepo: repo,
      recoveryKey: meta.recoveryKey, sparseProfile: meta.sparseProfile,
    }, { awaitFullCheckout: true, deferDbSync: true, activateReservation: meta, assertWriteAllowed: guard });
    expect(result).toMatchObject({ ok: false, recoverable: true });
    expect(git(other, 'symbolic-ref', 'HEAD')).toBe(`refs/heads/${meta.branch}`);
    expect(git(other, 'rev-parse', 'HEAD')).toBe(head);
  } finally {
    failure.onAdd = null;
    failure.onRemove = null;
  }
}, 30_000);

async function withOwnedWorkerReceiver<T>(
  run: (receiver: ReturnType<typeof createOwnedWorkerReceiverHandler>, db: Database.Database, isRunning: () => boolean,
    setRuntime: (id: string, running: boolean) => void) => Promise<T>,
  beforeStart?: () => void,
  archive?: { publishArchive: Parameters<typeof createOwnedWorkerReceiverHandler>[0]['publishArchive']; deferRecycle: boolean },
): Promise<T> {
  const sqlite = new Database(':memory:');
  for (const table of [schema.sessions, schema.orcaTeams, schema.orcaWorkers]) {
    const columns = Object.values(getTableColumns(table)).map(({ name }) =>
      name === 'id' ? 'id TEXT PRIMARY KEY' : '"' + name + '"',
    );
    sqlite.exec('CREATE TABLE ' + getTableName(table) + ' (' + columns.join(', ') + ')');
  }
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
  setCurrentDbClient(client, owner);

  try {
    const controllerId = 'lead-desktop';
    const running = new Map<string, object>();
    const receiver = createOwnedWorkerReceiverHandler({
      caller: () => ({ controllerDeviceId: controllerId, assertAccess: guard, assertProject: async () => {} }),
      admitWrite: () => guard,
      readPreference: async () => null,
      recycle: async (meta, options, check) => {
        if (archive?.deferRecycle) return false;
        return createScopedDesktopRecycler(check).recycleManagedWorktree(meta, options);
      },
      async start(request, checkout, check, insert) {
        check();
        beforeStart?.();
        const row = sessionCreateToRow(request.sessionId, {
          title: request.title, agentKind: 'codex', model: 'test-model',
          workingDir: checkout.path, workspaceKind: 'project',
          orcaRemoteLead: { ownedWorktree: 1, leadDeviceId: controllerId, leadDeviceName: 'Lead',
            leadSessionId: 'lead', leadTitle: request.title, workerLabel: 'developer' },
        }, Date.now());
        insert({ ...row, model: 'test-model' });
        running.set(request.sessionId, {});
        return { sessionId: request.sessionId, workingDir: checkout.path, agentKind: 'codex', model: 'test-model' };
      },
      async stop(id, check) { check(); running.delete(id); },
      runtimeIdentity: id => running.get(id),
      isRuntimeAlive: id => running.has(id),
      publishArchive: archive?.publishArchive ?? (() => {}),
    });
    return await run(receiver, sqlite, () => running.size > 0, (id, alive) => {
      if (alive) running.set(id, {});
      else running.delete(id);
    });
  } finally {
    resetSessionFlagRegistryForTesting();
    clearOrcaManualInterruptTestingState();
    clearCurrentDbClient(client);
    sqlite.close();
  }
}

async function ordinaryCheckout(sparseProfile?: string) {
  const { id, repo } = await initProject();
  await fs.writeFile(path.join(repo, 'AGENTS.md'), 'instructions');
  if (sparseProfile) {
    await fs.mkdir(path.join(repo, '.cindy'));
    await fs.writeFile(path.join(repo, '.cindy', 'worktree-profiles.json'), JSON.stringify({
      schema_version: 1, profiles: { [sparseProfile]: { sparse_paths: ['src'] } },
    }));
  }
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'checkout inputs');
  const name = 'ordinary';
  const branch = 'cindy/' + name;
  const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
  const target = path.join(repo, '.cindy-worktrees', name);
  const create = () => createWorktree({ sessionId: id, baseRepo: repo, name, sourceBranch: 'main', sparseProfile }, {
    trackBackgroundCheckout: true, strictSelectiveCheckout: true, refreshDefaultSource: true, deferDbSync: true,
  });
  return { id, repo, hook, target, branch, create };
}

it.each([undefined, 'lite'])('rolls back ordinary checkout failure and permits retry with profile %s', async (profile) => {
  const { id, repo, hook, target, branch, create } = await ordinaryCheckout(profile);
  const refs = () => git(repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');
  const before = refs();
  const worktrees = git(repo, 'worktree', 'list', '--porcelain');
  await fs.writeFile(hook, '#!/bin/sh\necho checkout-refused >&2\nexit 17\n', { mode: 0o755 });
  await expect(create()).resolves.toMatchObject({ ok: false, error: { rawStderr: expect.stringContaining('checkout-refused') } });
  expect(getForRead(id)).toBeFalsy();
  expect(git(repo, 'worktree', 'list', '--porcelain')).toBe(worktrees);
  expect(await fs.readdir(path.dirname(target))).toEqual([]);
  expect(refs()).toBe(before);

  await fs.unlink(hook);
  await expect(create()).resolves.toMatchObject({ ok: true, meta: { branch, path: target } });
  await ensureBackgroundCheckoutReady(id);
  expect(git(target, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'));
}, 30_000);

it('does not claim a branch created by a competitor just before ordinary worktree add', async () => {
  const { repo, branch, create } = await ordinaryCheckout();
  failure.onAdd = () => { git(repo, 'branch', branch, 'main'); };
  try {
    await expect(create()).resolves.toMatchObject({ ok: false });
  } finally {
    failure.onAdd = null;
  }
  expect(git(repo, 'rev-parse', branch)).toBe(git(repo, 'rev-parse', 'main'));
}, 30_000);

it('preserves an ordinary checkout when the failing hook moved the branch', async () => {
  const { repo, hook, target, branch, create } = await ordinaryCheckout();
  await fs.writeFile(hook, '#!/bin/sh\ngit update-ref HEAD HEAD^ || exit 1\nexit 17\n', { mode: 0o755 });
  await expect(create()).resolves.toMatchObject({ ok: false });
  expect(git(repo, 'rev-parse', branch)).toBe(git(repo, 'rev-parse', 'main^'));
  expect(git(target, 'symbolic-ref', '--short', 'HEAD')).toBe(branch);
}, 30_000);

it.each(['.worktree-keep', 'user.txt'])('keeps an ordinary checkout protected by %s', async (file) => {
  const { repo, hook, target, branch, create } = await ordinaryCheckout();
  await fs.writeFile(hook, '#!/bin/sh\necho saved > ' + file + '\nexit 17\n', { mode: 0o755 });
  await expect(create()).resolves.toMatchObject({ ok: false });
  expect((await fs.readFile(path.join(target, file), 'utf8')).trim()).toBe('saved');
  expect(git(repo, 'rev-parse', branch)).toBe(git(repo, 'rev-parse', 'main'));
}, 30_000);

it('keeps the ordinary branch when the original source ref moved after add', async () => {
  const { repo, hook, branch, create } = await ordinaryCheckout();
  const original = git(repo, 'rev-parse', 'main');
  await fs.writeFile(hook, '#!/bin/sh\ngit update-ref refs/heads/main HEAD^\nexit 17\n', { mode: 0o755 });
  await expect(create()).resolves.toMatchObject({ ok: false });
  expect(git(repo, 'rev-parse', 'main')).not.toBe(original);
  expect(git(repo, 'rev-parse', branch)).toBe(original);
}, 30_000);

it('preserves the ordinary branch if its tip moves just before conditional deletion', async () => {
  const { repo, hook, branch, create } = await ordinaryCheckout();
  const other = git(repo, 'rev-parse', 'main^');
  await fs.writeFile(hook, '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  failure.onWithdrawBranch = () => { git(repo, 'update-ref', 'refs/heads/' + branch, other); };
  try {
    await expect(create()).resolves.toMatchObject({ ok: false });
  } finally {
    failure.onWithdrawBranch = null;
  }
  expect(git(repo, 'rev-parse', branch)).toBe(other);
}, 30_000);

it('keeps the ordinary branch if another worktree takes it over during rollback', async () => {
  const { repo, hook, branch, create } = await ordinaryCheckout();
  await fs.writeFile(hook, '#!/bin/sh\nexit 17\n', { mode: 0o755 });
  const other = path.join(repo, 'other');
  failure.onRemove = () => { git(repo, 'worktree', 'add', '-q', '--force', '--no-checkout', other, branch); };
  try {
    await expect(create()).resolves.toMatchObject({ ok: false });
  } finally {
    failure.onRemove = null;
  }
  expect(git(other, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'));
}, 30_000);

it('Desktop worktree:create runs post-checkout once with branch-checkout arguments', async () => {
  const source = await reserve();
  const hook = path.join(source.repo, '.git', 'hooks', 'post-checkout');
  const trace = path.join(source.repo, '.git', 'ordinary-create.trace');
  await fs.writeFile(hook, '#!/bin/sh\nprintf "%s %s %s\\n" "$1" "$2" "$3" >> post-checkout.args\n', { mode: 0o755 });
  const { registerWorktreeIpc } = await import('../index');
  const ipc = { handle: vi.fn(), removeHandler: vi.fn() };
  registerWorktreeIpc(ipc as unknown as Electron.IpcMain);
  const create = ipc.handle.mock.calls.find(([channel]) => channel === 'worktree:create')?.[1];
  if (!create) throw new Error('Missing Desktop worktree:create handler');
  const previousTrace = process.env.GIT_TRACE;
  process.env.GIT_TRACE = trace;
  try {
    const result = await create({ sender: { isDestroyed: () => true } }, {
      sessionId: 'desktop-ordinary-hook', baseRepo: source.repo, sourceBranch: source.head, name: 'desktop-hook',
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    await ensureBackgroundCheckoutReady('desktop-ordinary-hook');
    const commands = await fs.readFile(trace, 'utf8');
    expect(commands).toMatch(/built-in: git checkout /);
    expect(commands.match(/run_command: .*post-checkout/g)).toHaveLength(1);
    expect(commands).toMatch(/built-in: git hook run/);
    expect(await fs.readFile(path.join(source.repo, '.cindy-worktrees', 'desktop-hook', 'post-checkout.args'), 'utf8'))
      .toBe(`${source.head} ${source.head} 1\n`);
  } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previousTrace;
  }
}, 30_000);

it('Desktop current-size measures a borrowed registered checkout without accepting a renderer path', async () => {
  const { id, repo } = await initProject();
  const linked = path.join(repo, '.cindy-worktrees', 'size-checkout');
  const borrower = randomUUID();
  git(repo, 'worktree', 'add', '-qb', 'cindy/size-checkout', linked);
  await registerWorktree(id, {
    sessionId: id, path: linked, baseRepo: repo, name: 'size-checkout',
    branch: 'cindy/size-checkout', sourceBranch: 'main', createdAt: new Date().toISOString(),
  });
  const trust = await import('../../security/trustedAppRenderer');
  const trusted = vi.spyOn(trust, 'assertTrustedAppRendererEvent').mockImplementation(() => {});
  const load = vi.spyOn(os, 'loadavg').mockReturnValue([0, 0, 0]);
  const { registerWorktreeIpc } = await import('../index');
  const ipc = { handle: vi.fn(), removeHandler: vi.fn() };
  registerWorktreeIpc(ipc as unknown as Electron.IpcMain);
  const handler = ipc.handle.mock.calls.find(([channel]) => channel === 'worktree:current-size:v1')?.[1];
  if (!handler) throw new Error('Missing Desktop worktree:current-size:v1 handler');
  const currentSize = ipc.handle.mock.calls.find(([channel]) => channel === 'worktree:current-size:v2')?.[1];
  if (!currentSize) throw new Error('Missing Desktop worktree:current-size:v2 handler');

  try {
    await withOwnedWorkerReceiver(async (_receiver, db) => {
      const insert = db.prepare('INSERT INTO sessions (id, status, working_dir, worktree_path, project_dir) VALUES (?, ?, ?, ?, ?)');
      insert.run(id, 'active', linked, linked, repo);
      insert.run(borrower, 'active', linked, null, linked);
      const event = { sender: { id: 1 } };
      const measure = (sessionId: string, viewId: string) => handler(event, { sessionId, viewId });
      await expect(handler(event, { sessionId: borrower, viewId: 'untrusted', path: linked }))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      const borrowed = await measure(borrower, 'borrowed');
      expect(borrowed?.bytes).toBeGreaterThan(0);
      expect(borrowed).not.toHaveProperty('approximate');
      await expect(currentSize(event, { sessionId: borrower, viewId: 'v2-borrowed' }))
        .resolves.toEqual({ ...borrowed, approximate: false });
      const estimates = await import('../idleWorktreeCleanup');
      const partial = { bytes: 42, measuredAt: 123, approximate: true };
      const estimate = vi.spyOn(estimates, 'estimateYieldingDiskBytes').mockResolvedValueOnce(partial);
      try {
        await expect(currentSize(event, { sessionId: id, viewId: 'partial' })).resolves.toEqual(partial);
      } finally {
        estimate.mockRestore();
      }
      expect(await measure(id, 'registered')).toEqual(borrowed);
      const projectDir = path.join(repo, 'apps', 'first');
      await fs.mkdir(projectDir, { recursive: true });
      db.prepare('UPDATE sessions SET project_dir = ? WHERE id = ?').run(projectDir, id);
      expect(await measure(id, 'subproject')).toEqual(borrowed);
      db.prepare('UPDATE sessions SET project_dir = ? WHERE id = ?').run(projectDir, borrower);
      expect(await measure(borrower, 'borrowed-subproject')).toEqual(borrowed);
      const finishBoundary = beginAppSessionBoundary();
      try {
        expect(await measure(borrower, 'owner-boundary')).toBeNull();
      } finally {
        finishBoundary();
      }

      db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(repo, borrower);
      expect(await measure(borrower, 'unregistered')).toBeNull();
      db.prepare('UPDATE sessions SET working_dir = ?, project_dir = NULL WHERE id = ?').run(linked, borrower);
      expect(await measure(borrower, 'no-project')).toEqual(borrowed);
      const { getUserDataDir } = await import('../../userDataPath');
      const registryPath = path.join(getUserDataDir(), 'worktrees.json');
      const previousRegistry = await fs.readFile(registryPath, 'utf8');
      const parsed = JSON.parse(previousRegistry) as { worktrees: Record<string, unknown> };
      const validEntry = parsed.worktrees[id] as Record<string, unknown>;
      const shadowedEntries = {
        'shadow-quarantined': { ...validEntry, sessionId: 'shadow-quarantined', quarantinePath: linked + '-quarantine' },
        'shadow-foreign': { ...validEntry, sessionId: 'shadow-foreign', ownerStamp: { dataOwnerId: 'other-owner' } },
        'shadow-null-stamp': { ...validEntry, sessionId: 'shadow-null-stamp', ownerStamp: null },
      };
      for (const sid of Object.keys(shadowedEntries)) insert.run(sid, 'active', linked, linked, repo);
      try {
        await fs.writeFile(registryPath, JSON.stringify({ worktrees: { ...shadowedEntries, ...parsed.worktrees } }));
        expect(await measure(borrower, 'shadowed-borrowed')).toEqual(borrowed);
        const withoutValid: Record<string, unknown> = { ...shadowedEntries, ...parsed.worktrees };
        delete withoutValid[id];
        await fs.writeFile(registryPath, JSON.stringify({ worktrees: withoutValid }));
        expect(await measure(borrower, 'shadowed-invalid-only')).toBeNull();
      } finally {
        await fs.writeFile(registryPath, previousRegistry);
      }
      db.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(id);
      expect(await measure(borrower, 'archived-owner')).toBeNull();
    });
  } finally {
    load.mockRestore();
    trusted.mockRestore();
  }
}, 30_000);

it('reports sanitized git summary and hint when remote worker full checkout fails', async () => {
  const source = await reserve();
  const open: OpenOwnedWorker = {
    sessionId: 'remote-checkout-fails', workerId: 'worker-checkout-fails', teamId: 'team', leadSessionId: 'lead',
    action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo, title: 'Worker',
    lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
  };
  const secretPath = path.join(source.repo, 'private', 'secret.txt');
  failure.createWorktreeOverride = async (...args: unknown[]) => {
    const options = args[1] as { onRollbackConfirmed?: () => void } | undefined;
    options?.onRollbackConfirmed?.();
    return {
      ok: false,
      error: {
        kind: 'unknown',
        message: '操作失败',
        rawStderr: `fatal: unable to read sha1 file of ${secretPath} token=ghp_remote_secret`,
        hint: '请检查仓库完整性或部分克隆远端连接后重试',
      },
    };
  };
  try {
    await withOwnedWorkerReceiver(async (receive) => {
      const receipt = await receive(open);
      expect(receipt).toMatchObject({
        state: 'abandoned',
        creationFailure: expect.stringContaining('fatal: unable to read sha1 file of <path>'),
      });
      const failureText = (receipt as { creationFailure?: string }).creationFailure ?? '';
      expect(failureText).toContain('请检查仓库完整性或部分克隆远端连接后重试');
      expect(failureText).not.toContain(secretPath);
      expect(failureText).not.toContain('ghp_remote_secret');
    });
  } finally {
    failure.createWorktreeOverride = null;
  }
}, 30_000);

it('reports a cleaned-up remote checkout hook failure without READY and accepts a new attempt with the same label', async () => {
  const source = await reserve();
  const hook = path.join(source.repo, '.git', 'hooks', 'post-checkout');
  const hookLog = path.join(source.repo, 'hook.log');
  const configScript = await fs.mkdtemp(path.join(root, 'hook-'));
  const script = path.join(configScript, 'hook.cjs');
  const writeHook = async (exitCode: number) => {
    await fs.writeFile(script, `require('node:fs').appendFileSync(${JSON.stringify(hookLog)}, 'checkout\\n'); if (${exitCode}) process.stderr.write('hook-private-output'); process.exit(${exitCode});`);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const shell = ['', 'bin', 'sh'].join('/');
    await fs.writeFile(hook, `#!${shell}\nexec ${quote(process.execPath)} ${quote(script)}\n`, { mode: 0o755 });
  };
  const open: OpenOwnedWorker = {
    sessionId: 'remote-hook-first', workerId: 'worker-first', teamId: 'team', leadSessionId: 'lead',
    action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo, title: 'Worker',
    lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
  };
  await withOwnedWorkerReceiver(async (receive, sqlite) => {
    await writeHook(0);
    const ordinary = await createWorktree({
      sessionId: 'local-hook-first', baseRepo: source.repo, sourceBranch: source.head, name: 'local-hook-first',
    }, source.options);
    expect(ordinary.ok).toBe(true);
    await expect(receive(open)).resolves.toMatchObject({ state: 'ready' });
    expect((await fs.readFile(hookLog, 'utf8')).trim().split('\n')).toEqual(['checkout', 'checkout']);

    const worktrees = git(source.repo, 'worktree', 'list', '--porcelain');
    const branches = git(source.repo, 'branch', '--list');
    await writeHook(17);
    const failed = { ...open, sessionId: 'remote-hook-fails', workerId: 'worker-second' };
    const failedReceipt = await receive(failed);
    expect(failedReceipt).toMatchObject({ state: 'abandoned', creationFailure: expect.stringContaining('post-checkout 钩子执行失败（退出码 17）') });
    expect(JSON.stringify(failedReceipt)).not.toContain('hook-private-output');
    const { sessionId, teamId, leadSessionId, workerId } = failed;
    await expect(receive({ action: 'status', sessionId, teamId, leadSessionId, workerId })).resolves.toEqual(failedReceipt);
    expect(sqlite.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId)).toBeUndefined();
    expect(getForRead(sessionId)).toBeFalsy();
    expect(git(source.repo, 'worktree', 'list', '--porcelain')).toBe(worktrees);
    expect(git(source.repo, 'branch', '--list')).toBe(branches);

    const retained = { ...open, sessionId: 'remote-hook-kept', workerId: 'worker-kept' };
    failure.onRemove = () => { throw new Error('fixture refused worktree removal'); };
    try {
      await expect(receive(retained)).rejects.toThrow(/post-checkout 钩子执行失败（退出码 17）/);
      await expect(receive({ action: 'status', sessionId: retained.sessionId, teamId, leadSessionId, workerId: retained.workerId }))
        .resolves.toMatchObject({ state: 'pending' });
      expect(sqlite.prepare('SELECT id FROM sessions WHERE id=?').get(retained.sessionId)).toBeUndefined();
      expect(getForRead(retained.sessionId)).toBeDefined();
    } finally {
      failure.onRemove = null;
    }
    await writeHook(0);
    await expect(receive(failed)).resolves.toEqual(failedReceipt);
    expect(sqlite.prepare('SELECT id FROM sessions WHERE id=?').get(sessionId)).toBeUndefined();
    failure.hideHookCommand = true;
    try {
      await expect(receive({ ...open, sessionId: 'remote-hook-retry', workerId: 'worker-third' }))
        .resolves.toMatchObject({ state: 'ready' });
      expect((await fs.readFile(hookLog, 'utf8')).trim().split('\n')).toHaveLength(5);
    } finally {
      failure.hideHookCommand = false;
    }
  });
}, 30_000);

it('confirms that a missing remote source branch did not open a Worker or create a checkout', async () => {
  const source = await reserve();
  await withOwnedWorkerReceiver(async (receive, sqlite) => {
    const request: OpenOwnedWorker = {
      sessionId: 'remote-missing-source', workerId: 'worker-missing-source', teamId: 'team', leadSessionId: 'lead',
      action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo, sourceRef: 'missing-branch',
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
    };
    const worktrees = git(source.repo, 'worktree', 'list', '--porcelain');
    await expect(receive(request)).resolves.toMatchObject({
      state: 'abandoned', creationFailure: expect.stringContaining('源分支或提交不存在'),
    });
    expect(sqlite.prepare('SELECT id FROM sessions WHERE id=?').get(request.sessionId)).toBeUndefined();
    expect(git(source.repo, 'worktree', 'list', '--porcelain')).toBe(worktrees);
  });
});

it('rechecks the project identity after waiting for the Worker lock', async () => {
  const original = await reserve();
  const replacement = await reserve();
  await withOwnedWorkerReceiver(async (receiver, sqlite) => {
    const identity = { sessionId: 'swapped-project', workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    let unlock!: () => void;
    let locked!: () => void;
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const held = withSendToSessionLock(identity.sessionId, async () => {
      locked();
      await new Promise<void>(resolve => { unlock = resolve; });
    });
    await acquired;
    const firstLock = sendToSessionLocks.get(identity.sessionId);
    const opening = receiver({ ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: original.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'developer' } });
    const backup = original.repo + '-original';
    try {
      await vi.waitFor(() => expect(sendToSessionLocks.get(identity.sessionId)).not.toBe(firstLock));
      await fs.rename(original.repo, backup);
      await fs.rename(replacement.repo, original.repo);
      unlock();
      await expect(opening).rejects.toThrow('Worker project changed');
      expect(sqlite.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(0);
      expect(getForRead(identity.sessionId)).toBeFalsy();
    } finally {
      unlock();
      await held;
      await opening.catch(() => undefined);
    }
  });
}, 30_000);

it('matches the stored working directory without relaxing the Worker checkout registration', async () => {
  const source = await reserve();
  await withOwnedWorkerReceiver(async (receiver, sqlite) => {
    const identity = { sessionId: 'stored-path', workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const reply = await receiver({
      ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'developer' },
    });
    if (reply.state !== 'ready') throw new Error('Expected Worker worktree');
    const status = { ...identity, action: 'status' };
    const checkout = reply.worker.workingDir;
    const stored = checkout.split(path.sep).join('/') + '/';
    const update = sqlite.prepare('UPDATE sessions SET working_dir = ?, worktree_path = ? WHERE id = ?');
    update.run(stored, checkout, identity.sessionId);
    await expect(receiver(status)).resolves.toEqual(reply);
    update.run(checkout + '-other', checkout, identity.sessionId);
    await expect(receiver(status)).resolves.toMatchObject({ state: 'pending' });
    update.run(stored, checkout + '-other', identity.sessionId);
    await expect(receiver(status)).resolves.toMatchObject({ state: 'pending' });
  });
}, 30_000);

it('does not replay a READY receipt for a missing checkout or a lost runtime', async () => {
  const source = await reserve();
  await withOwnedWorkerReceiver(async (receiver, sqlite, isRunning, setRuntime) => {
    const identity = { sessionId: 'replay-owned', workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const open = { ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'developer' } };
    const reply = await receiver(open);
    if (reply.state !== 'ready') throw new Error('Expected Worker worktree');
    const status = { ...identity, action: 'status' };
    const moved = reply.worker.workingDir + '-offline';
    await fs.rename(reply.worker.workingDir, moved);
    try {
      await expect(receiver(status)).resolves.toMatchObject({ state: 'pending' });
      await expect(receiver(open)).resolves.toMatchObject({ state: 'pending' });
      await fs.cp(moved, reply.worker.workingDir, { recursive: true });
      await expect(receiver(open)).resolves.toMatchObject({ state: 'pending' });
    } finally {
      await fs.rm(reply.worker.workingDir, { recursive: true, force: true });
      await fs.rename(moved, reply.worker.workingDir);
    }
    setRuntime(identity.sessionId, false);
    await expect(receiver(status)).resolves.toMatchObject({ state: 'pending' });
    await expect(receiver(open)).resolves.toMatchObject({ state: 'pending' });
    expect(isRunning()).toBe(false);
    setRuntime(identity.sessionId, true);
    await expect(receiver(open)).resolves.toMatchObject({ state: 'ready' });
    expect(sqlite.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(1);
  });
}, 30_000);

it('reattaches the original Lead member with no database writes or first task after the target loses its runtime', async () => {
  const source = await reserve();
  await withOwnedWorkerReceiver(async (receiver, sqlite, _isRunning, setRuntime) => {
    const identity = { sessionId: 'restart-recover', workerId: 'worker-recover', teamId: 'team-recover', leadSessionId: 'lead' };
    const opened = await receiver({
      ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
    });
    if (opened.state !== 'ready') throw new Error('Expected completed checkout');
    setRuntime(identity.sessionId, false);
    await expect(receiver({ ...identity, action: 'status' })).resolves.toMatchObject({ state: 'pending' });

    const proxySessionId = 'attached-proxy';
    const deviceId = 'worker-desktop';
    sqlite.prepare("INSERT INTO sessions (id,status) VALUES (?,'active')").run(proxySessionId);
    sqlite.prepare("INSERT INTO orca_teams (id,lead_session_id,status) VALUES (?,?,'active')").run(identity.teamId, identity.leadSessionId);
    sqlite.prepare(`INSERT INTO orca_workers
      (id,team_id,session_id,execution_device_id,remote_session_id,label,worktree_branch,status)
      VALUES (?,?,?,?,?,'dev',?,'idle')`).run(identity.workerId, identity.teamId, proxySessionId, deviceId, identity.sessionId, opened.branch);
    const before = sqlite.prepare('SELECT total_changes()').pluck().get();

    const ledger = createOwnedWorkerLedger(captureDesktopOwnedWorkerAccount().file, guard);
    ledger.update(draft => {
      draft.lead[identity.sessionId] = {
        ...identity, deviceId, proxySessionId, label: 'dev', phase: 'opening', signature: 'original-request', ready: opened,
      };
    }, guard);
    const invoke = vi.fn(async (_device, request, check) => {
      check();
      return { ok: true as const, result: await receiver(request) };
    });
    const workers = createOrcaRemoteWorkers({
      ownedWorktrees: { ledger: () => ledger, captureWrite: () => guard, withLeadLock: withSendToSessionLock, invoke },
      remoteInvoke: vi.fn(async () => { throw new Error('Reattachment must not need the execution computer'); }),
      listDevices: async () => ({ devices: [] }),
      getTeamService: () => null, notifyBlockedInput: vi.fn(), broadcastOrcaWorkerChanged: vi.fn(),
      readLeadTitle: async () => 'Lead', log: { info: vi.fn(), warn: vi.fn() },
    });
    const creationPorts = {
      getActiveTeamByLead, getLeadSessionRow: async () => buildOrcaLeadSessionSnapshot({
        id: identity.leadSessionId, agentKind: 'codex', workingDir: source.repo, permissionMode: 'auto',
        workspaceKind: 'project', model: 'test-model', effort: null,
      }),
      readCollaborationSettings: async () => ({ workerSoftLimit: 5, workerHardLimit: 10 }),
      findPendingOwnedWorker: workers.findPendingOwnedWorker, admitRemoteWorktreeCreation: () => guard,
      openRemoteWorker: workers.openRemoteWorker, recordRemoteWorker: workers.recordRemoteWorker, discardRemoteWorker: workers.discardRemoteWorker,
    } satisfies Pick<OrcaWorkerCreationDeps, 'getActiveTeamByLead' | 'getLeadSessionRow' | 'readCollaborationSettings' |
      'findPendingOwnedWorker' | 'admitRemoteWorktreeCreation' | 'openRemoteWorker' | 'recordRemoteWorker' | 'discardRemoteWorker'>;
    const creation = createOrcaWorkerCreationService(creationPorts as unknown as OrcaWorkerCreationDeps);
    const dispatchWorkerTask = vi.fn<OrcaLifecycleDeps['dispatchWorkerTask']>();
    const lifecyclePorts = {
      getActiveTeamByLead, getWorkerPermissionMode: () => 'auto',
      createWorkerInTeam: (params, check) => creation.createWorker(params, check),
      dispatchWorkerTask,
    } satisfies Pick<OrcaLifecycleDeps, 'getActiveTeamByLead' | 'getWorkerPermissionMode' | 'createWorkerInTeam' | 'dispatchWorkerTask'>;
    const lifecycle = createOrcaLifecycleService(lifecyclePorts as unknown as OrcaLifecycleDeps);

    await expect(lifecycle.createWorker({
      leadSessionId: identity.leadSessionId, role: 'developer', label: 'dev', agent: 'codex',
      executionDeviceId: deviceId, workingDir: source.repo, worktree: {}, initialTask: 'Review the project',
    })).resolves.toMatchObject({ ok: true, recovered: true, workerSessionId: proxySessionId, workerId: identity.workerId });
    expect(ledger.read().lead[identity.sessionId]?.phase).toBe('attached');
    expect(sqlite.prepare('SELECT total_changes()').pluck().get()).toBe(before);
    expect(invoke).not.toHaveBeenCalled();
    expect(dispatchWorkerTask).not.toHaveBeenCalled();
  });
}, 30_000);

it.each(['archive', 'abandon'] as const)('preserves a directory substituted at the same path before %s', async action => {
  const source = await reserve();
  const failStart = action === 'abandon' ? () => { throw new Error('Start interrupted'); } : undefined;
  await withOwnedWorkerReceiver(async (receiver, sqlite) => {
    const identity = { sessionId: 'substituted-' + action, workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const request = {
      ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
    };
    if (failStart) await expect(receiver(request)).rejects.toThrow('Start interrupted');
    else await expect(receiver(request)).resolves.toMatchObject({ state: 'ready' });
    const meta = getForRead(identity.sessionId)!;
    const moved = meta.path + '-original';
    await fs.rename(meta.path, moved);
    await fs.mkdir(meta.path);
    await fs.writeFile(path.join(meta.path, 'foreign.txt'), 'preserve replacement bytes');
    const refs = git(source.repo, 'for-each-ref', 'refs/cindy/worktree-recovery/');
    await expect(receiver({ ...identity, action })).resolves.toEqual(action === 'archive'
      ? { ...identity, state: 'pending', reason: 'checkout-identity-unconfirmed' }
      : { ...identity, state: 'abandoned', retainedWorktreePath: meta.path });
    expect(await fs.readdir(meta.path)).toEqual(['foreign.txt']);
    expect(await fs.readFile(path.join(meta.path, 'foreign.txt'), 'utf8')).toBe('preserve replacement bytes');
    expect(await fs.readFile(path.join(moved, 'project.txt'), 'utf8')).toBe('original');
    expect(await readRecycleRecord(meta.path, identity.sessionId)).toBeNull();
    expect(git(source.repo, 'for-each-ref', 'refs/cindy/worktree-recovery/')).toBe(refs);
    expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').pluck().get(identity.sessionId))
      .toBe(action === 'archive' ? 'active' : undefined);
    if (action === 'abandon') {
      await expect(receiver(request)).resolves.toEqual({ ...identity, state: 'abandoned', retainedWorktreePath: meta.path });
    }
  }, failStart);
}, 30_000);

it.each(['matching', 'mismatched', 'kept', 'without-identity', 'replaced'] as const)('settles a %s precreated Worker checkout after losing its runtime', async registration => {
  const source = await reserve();
  const beforeStart = vi.fn(() => { throw new Error('Interrupted before session creation'); });
  await withOwnedWorkerReceiver(async (receive, db, isRunning) => {
    const identity = { sessionId: 'precreated-' + registration, workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const open: OpenOwnedWorker = {
      ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
    };
    await expect(receive(open)).rejects.toThrow('Interrupted before session creation');
    const account = captureDesktopOwnedWorkerAccount();
    const ledger = createOwnedWorkerLedger(account.file, account.check);
    ledger.update(draft => {
      const entry = draft.target[identity.sessionId]!;
      if (registration === 'without-identity' || registration === 'replaced') delete entry.checkout;
      entry.phase = 'archiving';
      const [commonDir, ...stamps] = JSON.parse(entry.project!.gitStamp);
      entry.project!.gitStamp = JSON.stringify([commonDir + path.sep, ...stamps]);
    }, guard);
    const prepared = getForRead(identity.sessionId)!;
    await registerWorktree(identity.sessionId, {
      ...prepared, backgroundCheckoutPending: true,
      ...(registration === 'mismatched' ? { recoveryKey: 'unrelated-precreated-checkout' } : {}),
    }, undefined, { syncDb: false });
    if (registration === 'replaced') {
      const moved = prepared.path + '-original';
      git(source.repo, 'worktree', 'move', prepared.path, moved);
      git(moved, 'checkout', '--detach');
      git(source.repo, 'worktree', 'add', prepared.path, prepared.branch);
      expect(git(prepared.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/' + prepared.branch);
    }
    await fs.writeFile(path.join(prepared.path, 'project.txt'), 'unsaved edit');
    await fs.writeFile(path.join(prepared.path, 'untracked.txt'), 'untracked edit');
    if (registration === 'kept') await fs.writeFile(path.join(prepared.path, '.worktree-keep'), '');
    if (registration === 'replaced') {
      ledger.update(draft => {
        draft.lead[identity.sessionId] = {
          ...identity, deviceId: 'worker-desktop', proxySessionId: 'unattached-proxy', label: 'dev',
          phase: 'archiving', signature: 'original-request',
        };
      }, guard);
      const workers = createOrcaRemoteWorkers({
        ownedWorktrees: { ledger: () => ledger, captureWrite: () => guard, withLeadLock: withSendToSessionLock,
          invoke: async (_device, request, check) => {
            check();
            return { ok: true, result: await receive(request) };
          },
        },
        remoteInvoke: vi.fn(async () => { throw new Error('Unexpected ordinary remote request'); }),
        listDevices: async () => ({ devices: [] }),
        getTeamService: () => null, notifyBlockedInput: vi.fn(), broadcastOrcaWorkerChanged: vi.fn(),
        readLeadTitle: async () => 'Lead', log: { info: vi.fn(), warn: vi.fn() },
      });
      const name = { teamId: identity.teamId, label: 'dev' };
      await expect(workers.findPendingOwnedWorker(name)).rejects.toThrow(identity.workerId);
      await expect(workers.retryOwnedArchive(identity.leadSessionId, identity.workerId, async () => {}))
        .resolves.toEqual({ ok: true, workerId: identity.workerId, retainedWorktreePath: prepared.path });
      await expect(workers.findPendingOwnedWorker(name)).resolves.toBeUndefined();
    }
    const receipt = await receive({ ...identity, action: 'archive' });
    const journal = await readRecycleRecord(prepared.path, identity.sessionId);
    if (registration === 'matching') {
      expect(receipt).toEqual({ ...identity, state: 'archived' });
      expect(journal).toMatchObject({ phase: 'removed', generation: prepared.generation, snapshot: { untracked: true } });
      const snapshot = journal!.snapshot!.commit;
      expect(git(source.repo, 'show', snapshot + ':project.txt')).toBe('unsaved edit');
      expect(git(source.repo, 'show', snapshot + ':untracked.txt')).toBe('untracked edit');
      await expect(fs.stat(prepared.path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(getForRead(identity.sessionId)).toBeNull();
    } else {
      expect(receipt).toEqual({ ...identity, state: 'abandoned', retainedWorktreePath: prepared.path });
      expect(await fs.readFile(path.join(prepared.path, 'project.txt'), 'utf8')).toBe('unsaved edit');
      expect(await fs.readFile(path.join(prepared.path, 'untracked.txt'), 'utf8')).toBe('untracked edit');
      expect(journal).toEqual(registration === 'kept' ? expect.objectContaining({ reason: 'keep-sentinel' }) : null);
    }
    await expect(receive(open)).resolves.toEqual(receipt);
    await expect(receive({ ...identity, action: 'status' })).resolves.toEqual(receipt);
    expect(beforeStart).toHaveBeenCalledOnce();
    expect(isRunning()).toBe(false);
    expect(db.prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0);
    expect(await fs.readFile(path.join(source.repo, 'project.txt'), 'utf8')).toBe('original');
  }, beforeStart);
}, 30_000);

it('protects a prepared Worker checkout when its ledger cannot be read', async () => {
  const source = await reserve();
  await withOwnedWorkerReceiver(async () => {
    const identity = { sessionId: 'prepared-owned', workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const account = captureDesktopOwnedWorkerAccount();
    const ledger = createOwnedWorkerLedger(account.file, account.check);
    ledger.update(draft => { draft.target[identity.sessionId] = { ...identity, controllerId: 'lead-desktop', phase: 'opening' }; }, guard);
    const created = await createWorktree({
      sessionId: identity.sessionId, baseRepo: source.repo, sourceBranch: source.head, name: '',
      recoveryKey: ownedWorkerRecoveryKey('lead-desktop', identity),
    }, { ...source.options, deferDbSync: true });
    expect(created.ok).toBe(true);
    const original = await fs.readFile(account.file, 'utf8');
    try {
      await fs.writeFile(account.file, '{');
      expect(() => assertLegacyOwnedWorkerMutationAllowed(identity.sessionId)).toThrow('Use the Worker worktree operation');
      expect(() => assertLegacyOwnedWorkerMutationAllowed('ordinary-remote-new')).not.toThrow();
    } finally {
      await fs.writeFile(account.file, original);
    }
  });
}, 30_000);

it.each(['direct', 'retry'])('archives the real execution task, restores dirty data, and detaches it from its Lead (%s)', async mode => {
  const source = await reserve();
  const publishArchive = vi.fn();
  const archive = { publishArchive, deferRecycle: mode === 'retry' };
  await withOwnedWorkerReceiver(async (receiver, sqlite, isRunning, setRuntime) => {
    const identity = { sessionId: `end-to-end-owned-${mode}`, workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const reply = await receiver({
      ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'developer' },
    });
    expect(reply.state).toBe('ready');
    if (reply.state !== 'ready') throw new Error('Expected Worker worktree');
    const actual = reply.worker.workingDir;
    const originalLink = sqlite.prepare('SELECT orca_remote_lead FROM sessions WHERE id=?').pluck().get(identity.sessionId);
    await fs.writeFile(path.join(actual, 'project.txt'), 'unsaved edit');
    await fs.writeFile(path.join(actual, 'untracked.txt'), 'new file');
    setRuntime(identity.sessionId, false);
    expect(isRunning()).toBe(false);

    if (archive.deferRecycle) {
      expect(await receiver({ ...identity, action: 'archive' })).toMatchObject({ ...identity, state: 'pending' });
      expect(publishArchive.mock.calls).toEqual([[identity.sessionId, { status: 'archived' }]]);
      expect(sqlite.prepare('SELECT status, orca_remote_lead AS lead FROM sessions WHERE id=?').get(identity.sessionId))
        .toEqual({ status: 'archived', lead: expect.any(String) });
      archive.deferRecycle = false;
    }
    expect(await receiver({ ...identity, action: 'archive' })).toEqual({ ...identity, state: 'archived' });
    expect(publishArchive.mock.calls).toEqual([
      [identity.sessionId, { status: 'archived' }],
      [identity.sessionId, { status: 'archived', orcaRemoteLead: null }],
    ]);
    expect(isRunning()).toBe(false);
    expect(sqlite.prepare('SELECT status, orca_remote_lead AS lead FROM sessions WHERE id=?').get(identity.sessionId))
      .toEqual({ status: 'archived', lead: null });
    await expect(fs.stat(actual)).rejects.toMatchObject({ code: 'ENOENT' });
    await restoreRecordedWorktreeWith(identity.sessionId, actual, {
      extractRecoveryArchive: async () => { throw new Error('Unexpected external archive'); },
      inventoryWorktree: async () => ({}),
      verifyRecoveryArchive: async () => {},
      withRuntimeGuard: run => run(() => true),
    });
    expect(await fs.readFile(path.join(actual, 'project.txt'), 'utf8')).toBe('unsaved edit');
    expect(await fs.readFile(path.join(actual, 'untracked.txt'), 'utf8')).toBe('new file');
    const ledger = createOwnedWorkerLedger(captureDesktopOwnedWorkerAccount().file, guard);
    ledger.update(draft => { draft.target[identity.sessionId] = { ...draft.target[identity.sessionId]!, phase: 'archiving' }; }, guard);
    sqlite.prepare('UPDATE sessions SET orca_remote_lead=? WHERE id=?').run(originalLink, identity.sessionId);
    expect(await receiver({ ...identity, action: 'archive' })).toEqual({ ...identity, state: 'archived' });
    expect(sqlite.prepare('SELECT orca_remote_lead FROM sessions WHERE id=?').pluck().get(identity.sessionId)).toBeNull();
    expect(await fs.readFile(path.join(actual, 'untracked.txt'), 'utf8')).toBe('new file');
  }, undefined, archive);
}, 30_000);

it('clears remote Worker identity after an owned Worker is archived and detached from its Lead', async () => {
  const source = await reserve();
  await withOwnedWorkerReceiver(async (receiver, sqlite) => {
    const identity = { sessionId: 'detached-owned-worker', workerId: 'worker', teamId: 'team', leadSessionId: 'lead' };
    const reply = await receiver({
      ...identity, action: 'open', agentKind: 'codex', permissionMode: 'auto', workingDir: source.repo,
      title: 'Worker', lead: { leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'developer' },
    });
    expect(reply.state).toBe('ready');
    const account = captureDesktopOwnedWorkerAccount();
    markKnownOrcaWorkerSession(identity.sessionId);
    notePersistedOrcaWorkerSession(identity.sessionId, true, account.client);
    expect(isKnownOrcaWorkerSession(identity.sessionId)).toBe(true);
    expect(isPersistedOrcaWorkerSessionSync(identity.sessionId)).toBe(true);

    expect(await receiver({ ...identity, action: 'archive' })).toEqual({ ...identity, state: 'archived' });
    expect(sqlite.prepare('SELECT status, orca_remote_lead AS lead, orca_role AS role FROM sessions WHERE id=?').get(identity.sessionId))
      .toEqual({ status: 'archived', lead: null, role: null });
    expect(isKnownOrcaWorkerSession(identity.sessionId)).toBe(false);
    expect(isPersistedOrcaWorkerSessionSync(identity.sessionId)).toBe(false);
  });
}, 30_000);

it.each([false, true])('refuses a missing subproject before publishing a worktree (onDemand=%s)', async onDemand => {
  const { repo, id } = await initProject();
  const project = path.join(repo, 'untracked');
  await fs.mkdir(project);
  const response = await createWorktree({
    sessionId: id, baseRepo: project, name: 'missing-app', sourceBranch: 'main', onDemand, agentKind: 'codex',
  }, { refreshDefaultSource: true, deferDbSync: true, assertWriteAllowed: guard });
  expect(response.ok).toBe(false);
  expect(getForRead(id)).toBeFalsy();
  expect(git(repo, 'branch', '--list', 'cindy/missing-app')).toBe('');
  expect(git(repo, 'for-each-ref', 'refs/cindy/pending')).toBe('');
  expect(await fs.readdir(project)).toEqual([]);
}, 30_000);

async function createNestedCheckout(onDemand: boolean) {
  const { id, repo } = await initProject();
  const project = path.join(repo, 'group', 'app');
  await fs.mkdir(project, { recursive: true });
  const file = path.join(project, 'entry.txt');
  await fs.writeFile(file, 'original entry');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'nested project');
  const commit = git(repo, 'rev-parse', 'HEAD');
  await fs.writeFile(file, 'local change');
  const response = await createWorktree({
    sessionId: id, baseRepo: project, name: 'nested-app', sourceBranch: 'main', onDemand, agentKind: 'codex',
  }, { refreshDefaultSource: true, deferDbSync: true, assertWriteAllowed: guard });
  if (!response.ok) throw new Error(response.error.message);
  const { meta } = response;
  const workingDir = path.join(meta.path, 'group', 'app');
  expect(meta.baseRepo).toBe(repo);
  expect(meta).toMatchObject({ projectSubdir: 'group/app' });
  return { id, meta, workingDir, commit, file, project };
}

it.each(['leaf', 'chain', 'cleanup', 'link'])('recovers interrupted subproject release (%s)', async scenario => {
  const { id, meta, workingDir, commit } = await createNestedCheckout(true);
  const group = path.dirname(workingDir);
  await registerWorktree(id, { ...meta, activatingBranch: true }, guard, { syncDb: false, expectedGeneration: meta.generation });
  await fs.rmdir(workingDir);
  if (scenario !== 'leaf') await fs.rmdir(group);
  const preflight = () => withOwnedWorkerReceiver(async (_, sqlite) => {
    await drizzle(sqlite, { schema }).insert(schema.sessions).values({
      id, title: 'nested', agentKind: 'codex', workingDir, worktreePath: meta.path,
      status: 'active', source: 'desktop', createdAt: Date.now(), updatedAt: Date.now(),
    });
    return getManagedWorktreeReadinessForSession(id, workingDir);
  });
  if (scenario === 'link') {
    const outside = path.join(meta.baseRepo, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, group, 'junction');
    expect(await preflight()).toBe('retry');
    await expect(restoreReservation(meta, guard)).rejects.toThrow('project directory changed');
    expect(await fs.readdir(outside)).toEqual([]);
    expect(getForRead(id)?.activatingBranch).toBe(true);
    return;
  }
  if (scenario === 'cleanup') {
    await removeWorktreeForSession(id, { canRemove: async () => true });
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(getForRead(id)).toBeNull();
    return;
  }
  expect(await preflight()).toBe('ready');
  await checkReservation(meta);
  const opts = { workingDir, agentKind: 'codex' } as CreateSessionOptions;
  await prepareProjectCheckout(id, opts, guard);
  expect(getForRead(id)?.activatingBranch).toBeUndefined();
  await checkReservation(meta);
  const snapshot = opts.imProjectQuery!.snapshot!;
  expect(JSON.parse(await snapshot.read('snapshot_read', { path: 'entry.txt' })).items[0].text).toBe('original entry');
  await snapshot.activate(new AbortController().signal);
  expect(git(workingDir, 'rev-parse', 'HEAD')).toBe(commit);
}, 30_000);

it.each([false, true])('preserves the selected subproject across checkout (onDemand=%s)', async onDemand => {
  const { id, meta, workingDir, commit, file, project } = await createNestedCheckout(onDemand);
  if (onDemand) {
    const opts = { workingDir, agentKind: 'codex' } as CreateSessionOptions;
    await prepareProjectCheckout(id, opts, guard);
    const snapshot = opts.imProjectQuery!.snapshot!;
    expect(await fs.readdir(workingDir)).toEqual([]);
    const listing = JSON.parse(await snapshot.read('snapshot_list', {}));
    expect(listing).toMatchObject({ commit, sourceBranch: 'main', projectSubdir: 'group/app', includesUncommittedChanges: false });
    expect(listing.items).toEqual([{ path: 'entry.txt', kind: 'file' }]);
    expect(JSON.parse(await snapshot.read('snapshot_search', { query: 'original' })).items)
      .toEqual([{ path: 'entry.txt', line: 1, text: 'original entry' }]);
    expect(JSON.parse(await snapshot.read('snapshot_read', { path: 'entry.txt' })).items[0].text).toBe('original entry');
    await expect(snapshot.read('snapshot_read', { path: '../project.txt' })).rejects.toThrow();
    await expect(snapshot.read('snapshot_read', { path: 'project.txt' })).rejects.toThrow();
    await expect(snapshot.activate(AbortSignal.abort())).rejects.toThrow();
    await checkReservation(meta);
    const extra = path.join(workingDir, 'keep.txt');
    await fs.writeFile(extra, 'keep');
    await expect(snapshot.activate(new AbortController().signal)).rejects.toThrow();
    expect(await fs.readFile(extra, 'utf8')).toBe('keep');
    await fs.unlink(extra);
    const parked = workingDir + '-parked';
    await fs.rename(workingDir, parked);
    await fs.symlink(project, workingDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(snapshot.read('snapshot_list', {})).rejects.toThrow();
    await expect(snapshot.activate(new AbortController().signal)).rejects.toThrow();
    await fs.unlink(workingDir);
    await fs.rename(parked, workingDir);
    await checkReservation(meta);
    await snapshot.activate(new AbortController().signal);
  }
  expect(git(workingDir, 'rev-parse', 'HEAD')).toBe(commit);
  expect(git(workingDir, 'branch', '--show-current')).toBe(meta.branch);
  expect(await fs.readFile(path.join(workingDir, 'entry.txt'), 'utf8')).toBe('original entry');
  expect(await fs.readFile(file, 'utf8')).toBe('local change');
}, 30_000);

it('hydrates promised trees for immediate subproject checkout while keeping deferred snapshots no-fetch', async () => {
  const { repo: origin } = await initProject();
  git(origin, 'config', 'uploadpack.allowfilter', 'true');
  const originProject = path.join(origin, 'group', 'app');
  await fs.mkdir(originProject, { recursive: true });
  await fs.writeFile(path.join(originProject, 'entry.txt'), 'main entry');
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'main subproject');
  git(origin, 'checkout', '-qb', 'feature');
  await fs.writeFile(path.join(originProject, 'entry.txt'), 'feature entry');
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'feature subproject');
  const featureCommit = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-qb', 'deferred-feature', 'main');
  await fs.writeFile(path.join(originProject, 'entry.txt'), 'deferred entry');
  git(origin, 'add', '.');
  git(origin, 'commit', '-qm', 'deferred subproject');
  git(origin, 'checkout', '-q', 'main');

  const clone = path.join(root, 'partial-' + randomUUID());
  execFileSync('git', ['clone', '-q', '--filter=tree:0', pathToFileURL(origin).href, clone], { encoding: 'utf8' });
  const subproject = path.join(clone, 'group', 'app');

  const deferredId = randomUUID();
  const deferred = await createWorktree({
    sessionId: deferredId, baseRepo: subproject, name: 'partial-deferred', sourceBranch: 'origin/deferred-feature',
    onDemand: true, agentKind: 'codex',
  }, { refreshDefaultSource: true, deferDbSync: true });
  expect(deferred.ok).toBe(false);
  expect(getForRead(deferredId)).toBeFalsy();

  const immediateId = randomUUID();
  const immediate = await createWorktree({
    sessionId: immediateId, baseRepo: subproject, name: 'partial-immediate', sourceBranch: 'origin/feature',
    onDemand: false, agentKind: 'codex',
  }, { refreshDefaultSource: true, deferDbSync: true });
  if (!immediate.ok) throw new Error(immediate.error.message);
  const workingDir = path.join(immediate.meta.path, 'group', 'app');
  expect(immediate.meta).toMatchObject({ baseRepo: clone, projectSubdir: 'group/app' });
  expect(git(workingDir, 'rev-parse', 'HEAD')).toBe(featureCommit);
  expect(await fs.readFile(path.join(workingDir, 'entry.txt'), 'utf8')).toBe('feature entry');
}, 30_000);

it('matches subproject working directories case-insensitively on Windows only', () => {
  expect(sameProjectWorkingDir(
    'C:\\Repo\\.cindy-worktrees\\task\\group\\app',
    'C:\\Repo\\.cindy-worktrees\\task',
    'Group/App',
    'win32',
  )).toBe(true);
  expect(sameProjectWorkingDir(
    'c:/repo/.cindy-worktrees/task/group/app/',
    'C:\\Repo\\.cindy-worktrees\\task',
    'Group/App',
    'win32',
  )).toBe(true);
  expect(sameProjectWorkingDir(
    'C:\\Repo\\.cindy-worktrees\\task\\other',
    'C:\\Repo\\.cindy-worktrees\\task',
    'Group/App',
    'win32',
  )).toBe(false);
  expect(sameProjectWorkingDir(
    '/repo/.cindy-worktrees/task/group/app',
    '/repo/.cindy-worktrees/task',
    'Group/App',
    'linux',
  )).toBe(false);
  expect(sameProjectWorkingDir(
    '/repo/.cindy-worktrees/task/Group/App',
    '/repo/.cindy-worktrees/task',
    'Group/App',
    'linux',
  )).toBe(true);
});

it('canonicalizes Windows subproject casing while rejecting symlink aliases and POSIX case drift', async () => {
  const allowDir = async () => {};
  const winMap = new Map<string, string>([
    ['C:\\Repo', 'C:\\Repo'],
    ['C:/Repo/group/app', 'C:\\Repo\\Group\\App'],
    ['c:\\repo\\group\\app\\', 'C:\\Repo\\Group\\App'],
    ['C:\\Repo\\alias', 'C:\\Repo\\Group\\App'],
    ['\\\\server\\share\\Repo', '\\\\server\\share\\Repo'],
    ['\\\\SERVER\\share\\repo\\group\\app', '\\\\server\\share\\Repo\\Group\\App'],
  ]);
  const winRealpath = async (target: string) => winMap.get(target) ?? target;

  expect(await resolveCanonicalProjectSubdir('C:\\Repo', 'c:/repo/', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).toBeUndefined();
  expect(await resolveCanonicalProjectSubdir('C:\\Repo', 'C:/Repo/group/app', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).toBe('Group/App');
  expect(await resolveCanonicalProjectSubdir('C:\\Repo', 'c:\\repo\\group\\app\\', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).toBe('Group/App');
  expect(await resolveCanonicalProjectSubdir('\\\\server\\share\\Repo', '\\\\SERVER\\share\\repo\\group\\app', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).toBe('Group/App');
  await expect(resolveCanonicalProjectSubdir('C:\\Repo', 'C:\\Repo\\alias', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).rejects.toThrow('The worktree project directory changed');
  await expect(resolveCanonicalProjectSubdir('C:\\Repo', 'C:\\Other\\link', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).rejects.toThrow('Invalid worktree project directory');
  await expect(resolveCanonicalProjectSubdir('C:\\Repo', 'D:\\Link', {
    platform: 'win32', realpath: winRealpath, checkDirectory: allowDir,
  })).rejects.toThrow('Invalid worktree project directory');

  const posixRealpath = async (target: string) => (target === '/repo/group/app' ? '/repo/Group/App' : target);
  await expect(resolveCanonicalProjectSubdir('/repo', '/repo/group/app', {
    platform: 'linux', realpath: posixRealpath, checkDirectory: allowDir,
  })).rejects.toThrow('The worktree project directory changed');
  await expect(resolveCanonicalProjectSubdir('/repo', '/repo/group/app', {
    platform: 'darwin', realpath: posixRealpath, checkDirectory: allowDir,
  })).rejects.toThrow('The worktree project directory changed');
  expect(await resolveCanonicalProjectSubdir('/repo', '/repo/Group/App', {
    platform: 'linux', realpath: posixRealpath, checkDirectory: allowDir,
  })).toBe('Group/App');
});

it('rejects embedded symlinked subproject aliases and canonicalizes Windows subproject casing end to end', async () => {
  const { id, repo } = await initProject();
  const project = path.join(repo, 'Group', 'App');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'entry.txt'), 'canonical entry');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'mixed case project');

  const alias = path.join(repo, 'alias');
  await fs.symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const rejected = await createWorktree({
    sessionId: randomUUID(), baseRepo: alias, name: 'alias-rejected', sourceBranch: 'main', onDemand: false, agentKind: 'codex',
  }, { refreshDefaultSource: true, deferDbSync: true, assertWriteAllowed: guard });
  expect(rejected.ok).toBe(false);

  const requested = process.platform === 'win32'
    ? project.replace(/Group[\\/]App$/, 'group/app').replaceAll('\\', '/')
    : project;
  for (const onDemand of [false, true]) {
    const sessionId = onDemand ? id : randomUUID();
    const response = await createWorktree({
      sessionId, baseRepo: requested, name: onDemand ? 'mixed-case-deferred' : 'mixed-case-immediate',
      sourceBranch: 'main', onDemand, agentKind: 'codex',
    }, { refreshDefaultSource: true, deferDbSync: true, assertWriteAllowed: guard });
    if (!response.ok) throw new Error(response.error.message);
    expect(response.meta).toMatchObject({ baseRepo: repo, projectSubdir: 'Group/App' });
    const workingDir = process.platform === 'win32'
      ? path.join(response.meta.path, 'group', 'app')
      : path.join(response.meta.path, 'Group', 'App');
    if (onDemand) {
      const opts = { workingDir, agentKind: 'codex' } as CreateSessionOptions;
      await prepareProjectCheckout(sessionId, opts, guard);
      const snapshot = opts.imProjectQuery!.snapshot!;
      const listing = JSON.parse(await snapshot.read('snapshot_list', {}));
      expect(listing).toMatchObject({ projectSubdir: 'Group/App', items: [{ path: 'entry.txt', kind: 'file' }] });
      await snapshot.activate(new AbortController().signal);
    }
    expect(await fs.readFile(path.join(workingDir, 'entry.txt'), 'utf8')).toBe('canonical entry');
  }
}, 30_000);
