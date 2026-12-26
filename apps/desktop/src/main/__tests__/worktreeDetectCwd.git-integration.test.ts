import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AcpAgent, type AcpLineTransport, type Logger } from '@cindy/maker-core';

import { readProjectSnapshot } from '../worktree/projectSnapshotCore';
import { createCheckoutService } from '../worktree/checkout';
import '../worktree/WorktreeManagerPorts.desktop';
import { awaitBackgroundCheckout, createWorktree, createWorktreeForHandoff, detectCwd, ensureBackgroundCheckoutReady } from '../worktree/WorktreeManager';
import { createWorkerWorktree } from '../maker-ipc/orcaWorkerProject';
import { AgentInputCoordinator } from '../maker-ipc/agent-input-coordinator';
import { createHandoffProvisioningService, WORKTREE_PROVISIONING_LOCK_ID } from '../worktree/handoffProvisioning';
import { app } from 'electron';
import type { WorktreeMeta } from '../worktree/types';
import type { Scheduler } from '@cindy/maker-scheduler';
import { ProjectAutomationLoader } from '../scheduler-host/project-automation-loader';
import { projectAutomationConsents, recentWorkdirs, schedules, sessions } from '../localDb/schema';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths';

const metadata = vi.hoisted(() => new Map<string, WorktreeMeta>());
vi.mock('../worktree/worktreeStore', () => ({
  get: (id: string) => metadata.get(id),
  getAll: () => [...metadata.values()],
  getAllPaths: () => [...metadata.values()].map((m) => m.path),
  set: async (id: string, meta: WorktreeMeta) => {
    metadata.set(id, meta);
  },
  captureOwnerStamp: () => ({ dataOwnerId: 'test-owner', ownerGeneration: 1 }),
  del: (id: string) => metadata.delete(id),
}));
vi.mock('../worktree/runtimeLeases', () => ({
  acquireWorktreeRuntimeLease: async () => ({}),
  reapAbandonedWorktreeRuntimeLeases: async () => 0,
  recordWorktreeRuntimeLeaseChild: () => {},
  releaseWorktreeRuntimeLease: async () => {},
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const exec = promisify(execFile);
let fixture: string | undefined;

it.each(['relative', 'absolute', 'inherited', 'unset'] as const)(
  'preserves hooks configuration and execution when creating a worktree: %s',
  async (mode) => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-create-hooks-'));
    vi.spyOn(app, 'getPath').mockReturnValue(fixture);
    const repo = path.join(fixture, 'repo');
    await fs.mkdir(repo);
    const globalConfig = path.join(fixture, 'global-config');
    await fs.writeFile(globalConfig, '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    const git = async (cwd: string, ...args: string[]) =>
      (await exec('git', args, { cwd, windowsHide: true, timeout: 10_000 })).stdout.trim();
    await git(repo, 'init', '--initial-branch=main');
    await git(repo, 'config', 'user.name', 'Test');
    await git(repo, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'fixture');
    await git(repo, 'add', 'tracked.txt');
    const hooks = mode === 'unset' ? path.join(repo, '.git', 'hooks')
      : mode === 'relative' ? path.join(repo, '.custom-hooks') : path.join(fixture, 'custom hooks');
    await fs.mkdir(hooks, { recursive: true });
    await fs.writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nprintf ran > hook-ran\n', { mode: 0o755 });
    if (mode !== 'unset') {
      await git(repo, 'config', mode === 'inherited' ? '--global' : '--local',
        'core.hooksPath', mode === 'relative' ? '.custom-hooks' : hooks);
    }
    if (mode === 'relative') {
      await git(repo, 'add', '.custom-hooks/pre-commit');
      await git(repo, 'update-index', '--chmod=+x', '.custom-hooks/pre-commit');
    }
    await git(repo, 'commit', '--allow-empty', '-m', 'fixture');
    expect(await fs.readFile(path.join(repo, 'hook-ran'), 'utf8')).toBe('ran');
    await fs.unlink(path.join(repo, 'hook-ran'));
    const sibling = path.join(fixture, 'sibling');
    await git(repo, 'worktree', 'add', '-b', 'sibling', sibling);
    const configBefore = await fs.readFile(path.join(repo, '.git', 'config'), 'utf8');
    const globalBefore = await fs.readFile(globalConfig, 'utf8');
    const created = await createWorktree(
      { sessionId: `hooks-${mode}`, baseRepo: repo, name: `hooks-${mode}`, sourceBranch: 'main' },
      { awaitFullCheckout: true },
    );
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    expect(await fs.readFile(path.join(repo, '.git', 'config'), 'utf8')).toBe(configBefore);
    expect(await fs.readFile(globalConfig, 'utf8')).toBe(globalBefore);
    for (const cwd of [repo, sibling, created.meta.path]) {
      await git(cwd, 'commit', '--allow-empty', '-m', 'verify hook');
      expect(await fs.readFile(path.join(cwd, 'hook-ran'), 'utf8')).toBe('ran');
    }
  },
  30_000,
);

afterEach(async () => {
  vi.restoreAllMocks();
  metadata.clear();
  vi.unstubAllEnvs();
  if (fixture) await fs.rm(fixture, { recursive: true, force: true });
});

beforeEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', process.platform === 'win32' ? 'NUL' : os.devNull);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});

it('discovers registered projects but skips an unregistered temporary review worktree', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-discovery-git-'));
  const repo = path.join(fixture, 'repo');
  const review = path.join(fixture, 'review');
  const registered = path.join(fixture, 'registered');
  const saved = path.join(fixture, 'saved');
  await fs.mkdir(repo);
  const git = (...args: string[]) => exec('git', args, { cwd: repo, windowsHide: true, timeout: 10_000 });
  await git('init', '--initial-branch=main');
  const file = path.join(repo, ...PROJECT_AUTOMATION_REL_SEGMENTS);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ version: 1, schedules: [
    { id: 'daily', name: 'Daily', prompt: 'Run checks', cronExpr: '0 9 * * *' },
  ] }));
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  for (const dir of [review, registered, saved]) await git('worktree', 'add', '--detach', dir);

  const loader = new ProjectAutomationLoader({
    scheduler: {} as Scheduler,
    storage: { list: async () => [] } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['storage'],
    getDb: () => ({
      select: () => ({ from: (table: unknown) => {
        if (table === sessions) {
          return { where: async () => [review, repo, registered, saved].map(workingDir => ({ workingDir, projectDir: null, remoteHostId: null })) };
        }
        if (table === schedules) return { where: async () => [{ workingDir: saved }] };
        if (table === recentWorkdirs) return { orderBy: async () => [{ path: registered }] };
        if (table === projectAutomationConsents) return { where: () => ({ limit: async () => [] }) };
        throw new Error('Unexpected discovery table');
      } }),
    }) as unknown as ReturnType<ConstructorParameters<typeof ProjectAutomationLoader>[0]['getDb']>,
    logger: {},
  });
  const expected = [repo, registered, saved].sort();
  expect((await loader.listPendingImports()).map(item => item.workingDir).sort()).toEqual(expected);
  const emitted: string[] = [];
  loader.onEvent(event => { if (event.type === 'import-required') emitted.push(event.pendingImport.workingDir); });
  await loader.reconcileAll();
  expect(emitted.sort()).toEqual(expected);
}, 30_000);

it('distinguishes a multi-repo directory inside an outer checkout from its nested repositories', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-nested-repos-'));
  const outer = await fs.realpath(fixture);
  const workspace = path.join(outer, 'src', 'search-workspace');
  const tracked = path.join(outer, 'packages');
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
  const init = async (cwd: string, file: string) => {
    await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
    await git(cwd, 'init', '--initial-branch=main');
    await fs.writeFile(path.join(cwd, file), 'fixture');
    await git(cwd, 'add', file);
    await git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  };
  await init(outer, 'packages/tracked.ts');
  for (const name of ['api', 'web']) {
    const nested = path.join(workspace, name);
    await init(nested, 'index.ts');
    expect((await detectCwd(nested)).repoRoot).toBe(nested);
  }
  expect((await detectCwd(tracked)).repoRoot).toBe(outer);
  expect((await detectCwd(workspace)).repoRoot).toBe(outer);
  const commit = await git(outer, 'rev-parse', 'HEAD');
  const snapshot = JSON.parse(await readProjectSnapshot(outer, commit, 'snapshot_list', {}));
  expect(snapshot.items).toEqual([{ path: 'packages', kind: 'directory' }]);
});

it('preserves real Git snapshots for attached, detached, unborn, missing and nested directories', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-detect-cwd-'));
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(repo);
  const git = (...args: string[]) => exec('git', args, { cwd: repo, windowsHide: true });
  await git('init', '--initial-branch=main');
  const unborn = await detectCwd(repo);
  expect(unborn.currentBranch).toBeUndefined();
  expect(await createCheckoutService(async () => []).status(repo)).toMatchObject({ current: 'HEAD', head: '' });
  expect(unborn).toMatchObject({
    isGitRepo: true,
    isInsideWorktree: false,
    gitInstalled: true,
  });
  await git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  expect(await detectCwd(repo)).toMatchObject({ currentBranch: 'main', isInsideWorktree: false });

  const linked = path.join(fixture, 'linked');
  await git('worktree', 'add', '-b', 'feature', linked);
  const snapshot = await detectCwd(linked);
  expect(snapshot).toMatchObject({
    isGitRepo: true,
    isInsideWorktree: true,
    currentBranch: 'feature',
  });
  const subdir = path.join(linked, 'nested');
  await fs.mkdir(subdir);
  expect(await detectCwd(subdir)).toEqual(snapshot);
  await git('-C', linked, 'checkout', '--detach');
  expect(await detectCwd(linked)).toEqual({ ...snapshot, currentBranch: undefined });
  await git('worktree', 'remove', '--force', linked);
  await git('checkout', '--detach');
  const detached = await detectCwd(repo);
  expect(detached.isGitRepo).toBe(true);
  expect(detached.currentBranch).toBeUndefined();
  expect(await detectCwd(linked)).toMatchObject({
    isGitRepo: false,
    isInsideWorktree: false,
    gitInstalled: true,
  });
  expect(await detectCwd(fixture)).toMatchObject({
    isGitRepo: false,
    isInsideWorktree: false,
    gitInstalled: true,
  });

  if (process.platform !== 'win32') {
    const spaced = path.join(fixture, 'repo ');
    await fs.mkdir(spaced);
    await git('-C', spaced, 'init', '--initial-branch=main');
    expect((await detectCwd(spaced)).repoRoot).toBe(await fs.realpath(spaced));
    await git(
      '-C',
      spaced,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'fixture',
    );
    expect((await detectCwd(spaced)).repoRoot).toBe(await fs.realpath(spaced));
    const newlinePath = path.join(fixture, 'line\nbreak');
    await git('worktree', 'add', '--detach', newlinePath);
    const newlineSnapshot = await detectCwd(newlinePath);
    expect(newlineSnapshot).toMatchObject({ isGitRepo: true, isInsideWorktree: true });
    expect(newlineSnapshot.repoRoot).toBe(await fs.realpath(newlinePath));
  }
}, 30_000);

it.for(['unborn', 'committed'] as const)(
  'does not label a symlink into a %s ordinary repository as a linked worktree',
  async (state, context) => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-detect-cwd-symlink-'));
    const repoA = path.join(fixture, 'A');
    const repoB = path.join(fixture, 'B');
    const nested = path.join(repoB, 'workspace', 'project');
    await fs.mkdir(repoA);
    await fs.mkdir(nested, { recursive: true });
    const git = (...args: string[]) => exec('git', args, { cwd: repoB, windowsHide: true });
    await git('-C', repoA, 'init', '--initial-branch=main');
    await git('init', '--initial-branch=main');
    if (state === 'committed') {
      await git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      );
    }
    const link = path.join(repoA, 'link');
    try {
      await fs.symlink(nested, link, 'dir');
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        context.skip();
        return;
      }
      throw error;
    }
    expect(await detectCwd(link)).toMatchObject({
      isGitRepo: true,
      isInsideWorktree: false,
      gitInstalled: true,
      repoRoot: await fs.realpath(repoB),
    });
  },
);

it.each(['fresh', 'offline', 'other-source', 'legacy', 'checkout-fails'] as const)(
  'creates from the expected source with default refresh: %s',
  async (mode) => {
    fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-create-default-'));
    vi.spyOn(app, 'getPath').mockReturnValue(fixture);
    const remote = path.join(fixture, 'remote.git');
    const seed = path.join(fixture, 'seed');
    const repo = path.join(fixture, 'repo');
    await fs.mkdir(seed);
    const git = async (cwd: string, ...args: string[]) =>
      (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
    await git(seed, 'init', '--initial-branch=main');
    await git(seed, 'config', 'user.name', 'Test');
    await git(seed, 'config', 'user.email', 'test@example.invalid');
    await fs.writeFile(path.join(seed, 'tracked.txt'), 'old');
    await git(seed, 'add', '.');
    await git(seed, 'commit', '-m', 'old');
    await git(fixture, 'clone', '--bare', seed, remote);
    await git(fixture, 'clone', remote, repo);
    const old = await git(repo, 'rev-parse', 'HEAD');
    await git(repo, 'switch', '-c', 'feature');
    await fs.writeFile(path.join(seed, 'tracked.txt'), 'new');
    await fs.writeFile(path.join(seed, 'marker.txt'), 'selected branch only');
    await fs.writeFile(path.join(seed, '.gitattributes'), 'marker.txt filter=fixture-marker\n');
    await git(seed, 'add', 'marker.txt', '.gitattributes');
    await git(seed, 'commit', '-am', 'new');
    await git(seed, 'push', remote, 'main');
    const latest = await git(seed, 'rev-parse', 'HEAD');
    if (mode === 'offline')
      await git(repo, 'remote', 'set-url', 'origin', path.join(fixture, 'missing.git'));
    await git(repo, 'remote', 'add', 'upstream', path.join(fixture, 'missing-upstream.git'));
    if (mode === 'checkout-fails') {
      await git(repo, 'config', 'filter.fixture-marker.smudge', 'false');
      await git(repo, 'config', 'filter.fixture-marker.required', 'true');
    }
    const sourceBranch = mode === 'other-source' ? 'feature' : 'refs/remotes/origin/main';
    const created = await createWorktree(
      { sessionId: mode, baseRepo: repo, name: mode, sourceBranch },
      {
        refreshDefaultSource: mode !== 'legacy',
        awaitFullCheckout: true,
      },
    );
    await expect(fs.access(path.join(repo, 'marker.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(repo, 'branch', '--show-current')).toBe('feature');
    if (mode === 'checkout-fails') {
      expect(created).toMatchObject({ ok: false, error: { rawStderr: expect.stringContaining('fixture-marker') } });
      expect(metadata.has(mode)).toBe(false);
      return;
    }
    expect(created.ok, JSON.stringify(created)).toBe(true);
    if (!created.ok) return;
    const expected = mode === 'fresh' ? latest : old;
    expect(await git(created.meta.path, 'rev-parse', 'HEAD')).toBe(expected);
    expect(await fs.readFile(path.join(created.meta.path, 'tracked.txt'), 'utf8')).toBe(
      mode === 'fresh' ? 'new' : 'old',
    );
    if (mode === 'fresh') {
      const read = Promise.withResolvers<{ cwd: string; prompt: unknown; marker: string }>();
      const logger: Logger = {
        trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
      };
      let onLine: ((line: string) => void) | undefined;
      let pluginCwd: string;
      const transport: AcpLineTransport = {
        write(line) {
          const { id, method, params } = JSON.parse(line);
          const reply = (result: object) => queueMicrotask(() => {
            onLine?.(JSON.stringify({ jsonrpc: '2.0', id, result }));
          });
          if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
          if (method === 'session/new') {
            pluginCwd = params.cwd;
            reply({ sessionId: 'fixture-session' });
          }
          if (method === 'session/prompt') {
            void fs.readFile(path.join(pluginCwd, 'marker.txt'), 'utf8').then((marker) => {
              read.resolve({ cwd: pluginCwd, prompt: params.prompt, marker });
              reply({ stopReason: 'end_turn' });
            }, read.reject);
          }
        },
        onLine(listener) {
          onLine = listener;
          return () => { onLine = undefined; };
        },
        onClose: () => () => {},
        close: async () => {},
      };
      const agent = new AcpAgent({
        auth: {
          getState: async () => ({ authenticated: true }),
          triggerLogin: async () => ({ authenticated: true }),
          logout: async () => {},
          getAuthEnv: async () => ({}),
        },
        binaryPath: '', runtimeConfig: {}, logger, clientInfo: { name: 'fixture', version: '1' },
        endpoints: { connect: async () => transport },
      });
      const session = await agent.startSession({
        workingDir: created.meta.path, providerId: 'acp-plugin:fixture:marker', model: '',
      });
      try {
        await session.send({ type: 'user', content: 'Read marker.txt' });
        await expect(read.promise).resolves.toEqual({
          cwd: created.meta.path.split(path.sep).join('/'),
          prompt: [{ type: 'text', text: 'Read marker.txt' }],
          marker: 'selected branch only',
        });
      } finally {
        await session.close();
      }
    } else {
      await expect(fs.readFile(path.join(created.meta.path, 'marker.txt'), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(created.meta.sourceBranch).toBe(sourceBranch);
  },
  30_000,
);

it.each([
  { sparse: false, userFile: false },
  { sparse: true, userFile: false },
  { sparse: true, userFile: true },
])('rolls back queued checkout and preserves user changes (sparse=$sparse userFile=$userFile)', async ({ sparse, userFile }) => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-queued-wt-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const refs = await import('../worktree/liveSessionRefs');
  vi.spyOn(refs, 'loadLiveSessionPathKeys').mockResolvedValue(new Set());
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(repo);
  const git = (...args: string[]) => exec('git', args, { cwd: repo, windowsHide: true });
  await git('init', '-b', 'main');
  await fs.writeFile(path.join(repo, 'AGENTS.md'), 'tracked');
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init');
  if (sparse) await git('sparse-checkout', 'set', '--no-cone', '/AGENTS.md');

  const queue = await import('../worktree/worktreeConcurrency');
  const hold = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const enqueue = queue.withCheckoutQueue;
  const occupied = [enqueue(() => hold.promise), enqueue(() => hold.promise)];
  vi.spyOn(queue, 'withCheckoutQueue').mockImplementation((fn, signal, onWait) => {
    const result = enqueue(fn, signal, onWait);
    entered.resolve();
    return result;
  });
  const controller = new AbortController();
  const creating = createWorktree(
    { sessionId: 'queued', baseRepo: repo, name: 'queued', sourceBranch: 'main' },
    { signal: controller.signal },
  );
  const worktree = path.join(repo, '.cindy-worktrees', 'queued');
  try {
    await Promise.race([entered.promise, creating.then(() => { throw new Error('creation ended before checkout'); })]);
    if (userFile) await fs.writeFile(path.join(worktree, 'notes'), 'keep');
    controller.abort();
    expect(await creating).toMatchObject({ ok: false });
    expect(metadata.has('queued')).toBe(false);
    const { stdout } = await git('worktree', 'list', '--porcelain');
    expect(stdout.includes('branch refs/heads/cindy/queued')).toBe(userFile);
    if (userFile) expect(await fs.readFile(path.join(worktree, 'notes'), 'utf8')).toBe('keep');
    else await expect(fs.access(worktree)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    controller.abort();
    hold.resolve();
    await Promise.allSettled([creating, ...occupied]);
  }
});

it.each([false, true])('batches missing blobs and dispatches once in a complete worktree (offline first: %s)', async offline => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-partial-wt-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const source = path.join(fixture, 'source');
  const repo = path.join(fixture, 'repo');
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
  await git(fixture, 'init', '-b', 'main', source);
  await git(source, 'config', 'uploadpack.allowFilter', 'true');
  await git(source, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const files = ['first', 'second', 'third', 'fourth'];
  for (const file of files) await fs.writeFile(path.join(source, file), file);
  await git(source, 'add', '.');
  await git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init');
  await git(fixture, 'clone', '--filter=blob:none', '--no-checkout', pathToFileURL(source).href, repo);
  const missing = await git(repo, 'rev-list', '--objects', '--missing=print', 'HEAD');
  expect(missing.match(/^[?]/gm)).toHaveLength(files.length);
  const sessionId = 'partial';
  const owner = {};
  const sendToAgent = vi.fn(async () => ({ kind: 'session-dispatch', source: 'test', dispatched: true } as const));
  const queue = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {}, sendToAgent, steerToAgent: vi.fn(), abortSession: vi.fn(),
    isTurnRunning: () => false, hasPendingInteraction: () => false, getAgentKind: () => null,
    getSdkSessionId: async () => 'sdk-session', createUserMessage: vi.fn().mockResolvedValue(undefined),
    touchUserSend: async () => {}, emitProjection: vi.fn(),
  });
  const userData = path.join(fixture, 'data');
  const service = createHandoffProvisioningService({
    getUserDataDir: () => userData, getOwnerScopeKey: () => 'test', captureOwnerToken: () => owner,
    isOwnerTokenCurrent: token => token === owner, isQueueBusy: async () => false,
    readSessionLifecycle: async () => ({ state: 'active' }),
    bindWorktreeToSession: async (_id, meta) => {
      for (const file of files) expect(await fs.readFile(path.join(meta.path, file), 'utf8')).toBe(file);
      expect(await git(meta.path, 'status', '--porcelain')).toBe('');
    },
    setProvisioningLock: (id, locked) => queue.setInteractionLock(id, WORKTREE_PROVISIONING_LOCK_ID, locked),
    updateQueuedWorkingDir: (id, dir) => queue.updateQueuedWorkingDir(id, dir),
    discardOrphanWorktree: vi.fn(),
    createWorktree: async ({ signal }) => {
      const created = await createWorktreeForHandoff({ sessionId, baseRepo: repo, name: 'partial', sourceBranch: 'main' }, { signal });
      return created.ok ? { ok: true, sessionId, meta: created.meta } : { ok: false, message: created.error.kind };
    },
  });
  const trace = path.join(fixture, 'trace');
  if (offline) await git(repo, 'remote', 'set-url', 'origin', pathToFileURL(path.join(fixture, 'offline')).href);
  else vi.stubEnv('GIT_TRACE2_EVENT', trace);
  await service.beginProvisioning({ sessionId, baseRepo: repo, workingDir: repo, fastWaitMs: 0 });
  queue.enqueue(sessionId, {
    clientId: 'first', text: 'hello', persistedContent: 'hello', model: 'test', effort: 'medium',
    permissionMode: 'default', workingDir: repo,
    chatMessage: { clientId: 'first', role: 'user', content: 'hello', isStreaming: false, createdAt: new Date().toISOString() },
    createOpts: { agentKind: 'codex', workingDir: repo, model: 'test', effort: 'medium', permissionMode: 'default',
      userPrompt: '', makerMemoryEnabled: true, displayReasoning: 'summarized' },
  });
  if (offline) {
    await service.whenIdle();
    expect(service.getSnapshot(sessionId)?.status).toBe('failed');
    expect(sendToAgent).not.toHaveBeenCalled();
    expect(queue.getProjection(sessionId).pendingQueue.map(item => item.clientId)).toEqual(['first']);
    expect(metadata.has(sessionId)).toBe(false);
    await git(repo, 'remote', 'set-url', 'origin', pathToFileURL(source).href);
    vi.stubEnv('GIT_TRACE2_EVENT', trace);
    expect(await service.retryProvisioning(sessionId)).toMatchObject({ ok: true });
  }
  await service.whenIdle();
  expect(service.getSnapshot(sessionId)).toBeNull();
  expect(metadata.get(sessionId)?.path).toBeTruthy();
  await vi.waitFor(() => expect(sendToAgent).toHaveBeenCalledOnce());
  expect(sendToAgent).toHaveBeenCalledWith(sessionId, expect.anything(),
    expect.objectContaining({ workingDir: metadata.get(sessionId)?.path }), expect.anything());
  expect(queue.getProjection(sessionId).pendingQueue).toHaveLength(0);
  const events = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(events.filter(event => event.event === 'cmd_name' && event.name === 'fetch')).toHaveLength(1);
  for (const file of files) await expect(fs.access(path.join(repo, file))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([false, true])('preserves sparse scope when awaitFullCheckout=%s', async (awaitFullCheckout) => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sparse-wt-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(repo);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
  await git(repo, 'init', '-b', 'main');
  await fs.mkdir(path.join(repo, '.agents'));
  await fs.writeFile(path.join(repo, '.agents', 'excluded'), 'outside');
  await fs.writeFile(path.join(repo, 'AGENTS.md'), 'inside');
  await git(repo, 'add', '.');
  await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init');
  await git(repo, 'sparse-checkout', 'set', '--no-cone', '/AGENTS.md');

  const hookDir = path.join(fixture, 'custom hooks');
  await fs.mkdir(hookDir);
  await git(repo, 'config', 'core.hooksPath', hookDir);
  const hook = path.join(hookDir, 'post-checkout');
  const shellHeader = '#!' + '/bin' + '/sh';
  const hookBody = [shellHeader, 'test -f AGENTS.md && test ! -e .agents/excluded || exit 12', 'echo "$@" >> hook-calls'];
  await fs.writeFile(hook, hookBody.join('\n') + '\n', { mode: 0o755 });
  const head = await git(repo, 'rev-parse', 'HEAD');

  const created = await createWorktree(
    { sessionId: 'sparse', baseRepo: repo, name: 'sparse', sourceBranch: 'main' },
    { awaitFullCheckout, trackBackgroundCheckout: true },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  expect(await fs.readFile(path.join(created.meta.path, 'hook-calls'), 'utf8')).toBe(`${head} ${head} 0\n`);
  await ensureBackgroundCheckoutReady('sparse');
  expect(await fs.readFile(path.join(created.meta.path, 'AGENTS.md'), 'utf8')).toBe('inside');
  await expect(fs.access(path.join(created.meta.path, '.agents', 'excluded'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await git(created.meta.path, 'ls-files', '-t', '.agents/excluded')).toBe('S .agents/excluded');

  if (awaitFullCheckout) {
    await fs.writeFile(hook, [shellHeader, 'exit 7', ''].join('\n'));
    const failed = await createWorktree(
      { sessionId: 'hook-failure', baseRepo: repo, name: 'hook-failure', sourceBranch: 'main' },
      { awaitFullCheckout },
    );
    expect(failed.ok).toBe(false);
    expect(metadata.has('hook-failure')).toBe(false);
  }
});

it('keeps checkout pending when a post-checkout hook fails on the only tracked config directory', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-checkout-hook-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const git = (...args: string[]) => exec('git', args, { cwd: fixture, windowsHide: true });
  await git('init', '-b', 'main');
  await fs.mkdir(path.join(fixture, '.claude'));
  await fs.writeFile(path.join(fixture, '.claude', 'rule'), 'rule');
  await git('add', '-f', '.claude/rule');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'init');
  const hooks = path.join(fixture, '.git', 'hooks');
  await fs.mkdir(hooks, { recursive: true });
  await git('config', 'core.hooksPath', hooks);
  await fs.writeFile(path.join(hooks, 'post-checkout'), '#!/bin/sh\nprintf ran > hook-ran\nexit 1\n', { mode: 0o755 });
  const sessionId = 'checkout-hook';
  const created = await createWorktree(
    { sessionId, baseRepo: fixture, name: 'scope', sourceBranch: 'main' },
    { trackBackgroundCheckout: true },
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  if (!created.ok) return;
  expect(await fs.readFile(path.join(created.meta.path, 'hook-ran'), 'utf8')).toBe('ran');
  await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toThrow(/failed with exit code 1/);
  expect(metadata.get(sessionId)?.backgroundCheckoutPending).toBe(true);
}, 30_000);

it.each(['.', '.claude'])('keeps a real smudge failure in %s visible at first send', async (directory) => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-smudge-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const git = (...args: string[]) => exec('git', args, { cwd: fixture, windowsHide: true, timeout: 10_000 });
  await git('init', '-b', 'main');
  const trackedDirectory = path.join(fixture, directory);
  await fs.mkdir(trackedDirectory, { recursive: true });
  await fs.writeFile(path.join(trackedDirectory, '.gitattributes'), 'broken.txt filter=fixture-failure\n');
  await fs.writeFile(path.join(trackedDirectory, 'broken.txt'), 'tracked');
  await git('add', '.');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  await git('config', 'filter.fixture-failure.smudge', 'false');
  await git('config', 'filter.fixture-failure.required', 'true');

  const sessionId = 'smudge-failure';
  const created = await createWorktree(
    { sessionId, baseRepo: fixture, name: sessionId, sourceBranch: 'main' },
    { trackBackgroundCheckout: true },
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toThrow('fixture-failure');
  await awaitBackgroundCheckout(sessionId);
  expect(metadata.get(sessionId)?.backgroundCheckoutPending).toBe(true);
  await expect(ensureBackgroundCheckoutReady(sessionId)).rejects.toThrow('fixture-failure');
}, 30_000);

it.each([
  { name: 'empty', files: [] },
  { name: 'one exclusion', files: ['.sivi/rules'] },
  { name: 'excluded', files: ['.claude/settings.json', '.sivi/rules'] },
  { name: 'ordinary', files: ['marker.txt'] },
  { name: 'mixed', files: ['.claude/settings.json', 'AGENTS.md', 'marker.txt'] },
])('checks out $name HEAD synchronously and before the first local ACP prompt', async ({ files }) => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-acp-deferred-wt-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(repo);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.com');
  for (const file of files) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), file);
  }
  await git(repo, 'add', '.');
  await git(repo, 'commit', '--allow-empty', '-m', 'init');

  const verifyCheckout = async (cwd: string) => {
    const indexPath = await git(cwd, 'rev-parse', '--git-path', 'index');
    expect((await fs.stat(path.resolve(cwd, indexPath))).isFile()).toBe(true);
    expect(await git(cwd, 'ls-files', '-z')).toBe(files.map(file => file + '\0').join(''));
    await git(cwd, 'diff', '--cached', '--quiet', 'HEAD');
    for (const file of files) expect(await fs.readFile(path.join(cwd, file), 'utf8')).toBe(file);
  };
  const sync = await createWorktree(
    { sessionId: 'sync', baseRepo: repo, name: 'sync', sourceBranch: 'main' },
    { awaitFullCheckout: true },
  );
  expect(sync.ok, JSON.stringify(sync)).toBe(true);
  if (!sync.ok) return;
  await verifyCheckout(sync.meta.path);

  const created = await createWorktree(
    { sessionId: 'local-acp-deferred', baseRepo: repo, name: 'local-acp', sourceBranch: 'main' },
    { trackBackgroundCheckout: true },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  if (files.includes('AGENTS.md')) {
    expect(await fs.readFile(path.join(created.meta.path, 'AGENTS.md'), 'utf8')).toBe('AGENTS.md');
  }

  const checked = Promise.withResolvers<void>();
  const prompt = vi.fn((cwd: string) => {
    void verifyCheckout(cwd).then(checked.resolve, checked.reject);
  });
  const logger: Logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
  };
  let onLine: ((line: string) => void) | undefined;
  let pluginCwd = '';
  const transport: AcpLineTransport = {
    write(line) {
      const { id, method, params } = JSON.parse(line);
      const reply = (result: object) => queueMicrotask(() => {
        onLine?.(JSON.stringify({ jsonrpc: '2.0', id, result }));
      });
      if (method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      if (method === 'session/new') {
        pluginCwd = params.cwd;
        reply({ sessionId: 'deferred-fixture-session' });
      }
      if (method === 'session/prompt') {
        prompt(pluginCwd);
        reply({ stopReason: 'end_turn' });
      }
    },
    onLine(listener) {
      onLine = listener;
      return () => { onLine = undefined; };
    },
    onClose: () => () => {},
    close: async () => {},
  };
  const agent = new AcpAgent({
    auth: {
      getState: async () => ({ authenticated: true }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({}),
    },
    binaryPath: '', runtimeConfig: {}, logger, clientInfo: { name: 'fixture', version: '1' },
    endpoints: { connect: async () => transport },
  });
  const session = await agent.startSession({
    workingDir: created.meta.path, providerId: 'acp-plugin:fixture:marker', model: '',
  });
  try {
    await ensureBackgroundCheckoutReady('local-acp-deferred');
    expect(metadata.get('local-acp-deferred')).toMatchObject({ path: created.meta.path });
    expect(metadata.get('local-acp-deferred')).not.toHaveProperty('backgroundCheckoutPending');
    await Promise.all([session.send({ type: 'user', content: 'Check the worktree' }), checked.promise]);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(created.meta.path.split(path.sep).join('/'));
  } finally {
    await session.close();
  }
}, 30_000);

it('creates an Orca Worker from the freshly fetched origin default', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worker-default-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const remote = path.join(fixture, 'remote.git');
  const seed = path.join(fixture, 'seed');
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(seed);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true, timeout: 10_000 })).stdout.trim();
  await git(seed, 'init', '--initial-branch=main');
  await git(seed, 'config', 'user.name', 'Test');
  await git(seed, 'config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(seed, 'tracked.txt'), 'old');
  await git(seed, 'add', '.');
  await git(seed, 'commit', '-m', 'old');
  await git(fixture, 'clone', '--bare', seed, remote);
  await git(fixture, 'clone', remote, repo);
  const old = await git(repo, 'rev-parse', 'HEAD');
  await git(repo, 'branch', 'origin/main');
  await fs.writeFile(path.join(seed, 'tracked.txt'), 'new');
  await git(seed, 'commit', '-am', 'new');
  await git(seed, 'push', remote, 'main');
  const latest = await git(seed, 'rev-parse', 'HEAD');

  const desktop = await createWorktree(
    { sessionId: 'desktop-local', baseRepo: repo, name: 'desktop-local', sourceBranch: 'origin/main' },
    { refreshDefaultSource: true, awaitFullCheckout: true },
  );
  expect(desktop.ok, JSON.stringify(desktop)).toBe(true);
  if (!desktop.ok) return;
  expect(await git(desktop.meta.path, 'rev-parse', 'HEAD')).toBe(old);
  expect(desktop.meta.sourceBranch).toBe('refs/heads/origin/main');
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(old);

  const localWorker = await createWorkerWorktree('orca-local', repo, 'refs/heads/origin/main');
  await awaitBackgroundCheckout('orca-local');
  expect(await git(localWorker, 'rev-parse', 'HEAD')).toBe(old);
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(old);

  const workerDir = await createWorkerWorktree('orca-worker', repo, 'origin/main');
  await awaitBackgroundCheckout('orca-worker');
  expect(await git(workerDir, 'rev-parse', 'HEAD')).toBe(latest);
  expect(await fs.readFile(path.join(workerDir, 'tracked.txt'), 'utf8')).toBe('new');
  expect(metadata.get('orca-worker')?.sourceBranch).toBe('refs/remotes/origin/main');

  await git(repo, 'update-ref', 'refs/remotes/origin/trunk', latest);
  await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  await git(seed, 'commit', '--allow-empty', '-m', 'after the default changed');
  await git(seed, 'push', remote, 'main');
  const nonDefaultWorker = await createWorkerWorktree('orca-non-default', repo, 'origin/main');
  await awaitBackgroundCheckout('orca-non-default');
  expect(await git(nonDefaultWorker, 'rev-parse', 'HEAD')).toBe(latest);
  expect(metadata.get('orca-non-default')?.sourceBranch).toBe('refs/remotes/origin/main');

  await git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  await expect(createWorkerWorktree('orca-missing-remote', repo, 'origin/main'))
    .rejects.toThrow('Worker worktree creation failed');
  expect(metadata.has('orca-missing-remote')).toBe(false);
}, 30_000);

it('completes staged checkout with inherited submodule recursion', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-submodule-trial-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, timeout: 10_000 })).stdout.trim();
  const repo = path.join(fixture, 'repo');
  const sub = path.join(fixture, 'sub');
  for (const dir of [repo, sub]) {
    await fs.mkdir(dir);
    await git(dir, 'init', '-b', 'main');
    await git(dir, 'config', 'user.name', 'Cindy fixture');
    await git(dir, 'config', 'user.email', 'fixture@example.invalid');
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'fixture\n');
    await fs.writeFile(path.join(dir, 'tracked.txt'), 'fixture\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-m', 'fixture');
  }
  await git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'deps/sub');
  await git(repo, 'commit', '-m', 'add local fixture submodule');
  await git(repo, 'config', 'submodule.recurse', 'true');
  const result = await createWorktree(
    { sessionId: 'submodule', baseRepo: repo, name: 'submodule', sourceBranch: 'main' },
    { trackBackgroundCheckout: true },
  );
  await awaitBackgroundCheckout('submodule');
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) return;
  expect(await git(result.meta.path, 'ls-files')).toBe(
    await git(repo, 'ls-tree', '-r', '--name-only', 'HEAD'),
  );
  expect(await git(result.meta.path, 'status', '--porcelain=v1')).toBe('');
  expect(await fs.readFile(path.join(result.meta.path, 'tracked.txt'), 'utf8')).toBe('fixture\n');
  expect(await git(repo, 'config', '--local', 'submodule.recurse')).toBe('true');
});

it('cuts a task worktree from an explicit base, fetching a remote branch another computer just pushed', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-explicit-base-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true, timeout: 10_000 })).stdout.trim();
  const identify = async (cwd: string) => {
    await git(cwd, 'config', 'user.name', 'Test');
    await git(cwd, 'config', 'user.email', 'test@example.invalid');
  };
  const seed = path.join(fixture, 'seed');
  await fs.mkdir(seed);
  await git(seed, 'init', '--initial-branch=main');
  await identify(seed);
  await fs.writeFile(path.join(seed, 'tracked.txt'), 'base');
  await git(seed, 'add', 'tracked.txt');
  await git(seed, 'commit', '-m', 'base');
  const remote = path.join(fixture, 'remote.git');
  await git(fixture, 'clone', '--bare', seed, remote);
  const repo = path.join(fixture, 'repo');
  const other = path.join(fixture, 'other');
  await git(fixture, 'clone', remote, repo);
  await git(fixture, 'clone', remote, other);
  await identify(other);
  const push = async (branch: string, content: string) => {
    await git(other, 'checkout', '-B', branch);
    await fs.writeFile(path.join(other, 'tracked.txt'), content);
    await git(other, 'commit', '-am', content);
    await git(other, 'push', 'origin', branch);
    return git(other, 'rev-parse', 'HEAD');
  };
  const { prepareHandoffWorktree } = await import('../maker-ipc/handoffWorktree');
  const { resolveExplicitSourceRef } = await import('../worktree/freshBase');
  const { listBranches, revParseCommit } = await import('../worktree/WorktreeManager');
  let sequence = 0;
  const prepare = (sourceRef: string) => prepareHandoffWorktree({
    getForSession: () => null, listAll: () => [], detectCwd, listBranches, resolveCommit: revParseCommit,
    suggestName: async () => `base-${++sequence}`, createId: () => `explicit-base-${sequence}`,
    createWorktree: (request) => createWorktree(request, { awaitFullCheckout: true }),
    resolveExplicitSource: resolveExplicitSourceRef,
  }, undefined, repo, { sourceRef });

  await push('team/work', 'first push');
  await git(repo, 'fetch', 'origin');
  const latest = await push('team/work', 'second push');
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/team/work')).not.toBe(latest);
  const created = await prepare('origin/team/work');
  expect(created.ok, JSON.stringify(created)).toBe(true);
  if (!created.ok) return;
  expect(created.meta.sourceBranch).toBe('refs/remotes/origin/team/work');
  expect(created.staleBaseReason).toBeUndefined();
  expect(await git(created.meta.path, 'rev-parse', 'HEAD')).toBe(latest);
  expect(await fs.readFile(path.join(created.meta.path, 'tracked.txt'), 'utf8')).toBe('second push');
  expect(await git(repo, 'branch', '--show-current')).toBe('main');

  const fresh = await push('team/fresh', 'never fetched');
  expect(await resolveExplicitSourceRef(repo, 'origin/team/fresh'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/fresh', fetched: true });
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/team/fresh')).toBe(fresh);

  const before = metadata.size;
  const bare = await prepare('team/fresh');
  expect(bare.ok === false && bare.message).toContain('pass it as "origin/<branch>"');
  const missing = await prepare('origin/team/missing');
  expect(missing.ok === false && missing.message).toContain('The remote has no such branch');
  expect(metadata.size).toBe(before);

  await git(repo, 'update-ref', 'refs/remotes/origin/team/gone', latest);
  expect(await resolveExplicitSourceRef(repo, 'origin/team/gone'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/gone', fetched: false, reason: 'not-on-remote' });
  const cached = await prepare('origin/team/gone');
  expect(cached).toMatchObject({ ok: true, staleBaseReason: 'not-on-remote' });
  if (cached.ok) expect(await git(cached.meta.path, 'rev-parse', 'HEAD')).toBe(latest);

  await git(repo, 'branch', 'origin/team/work', 'main');
  for (const ref of ['main', latest, 'origin/team/work', 'refs/heads/main', 'origin/HEAD', 'origin/team/fresh~0']) {
    expect(await resolveExplicitSourceRef(repo, ref)).toEqual({ sourceBranch: ref });
  }
  expect(await resolveExplicitSourceRef(repo, 'refs/remotes/origin/team/work'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/work', fetched: true });

  await git(repo, 'remote', 'set-url', 'origin', path.join(fixture, 'unreachable.git'));
  expect(await resolveExplicitSourceRef(repo, 'refs/remotes/origin/team/work'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/work', fetched: false, reason: 'fetch-failed' });
});

it('reports real checkout progress while the background full checkout runs slow smudge filters', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bg-checkout-progress-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(repo);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  await git(repo, 'config', 'filter.slow.smudge', 'sleep 0.1; cat');
  await git(repo, 'config', 'filter.slow.clean', 'cat');
  await git(repo, 'config', 'filter.slow.required', 'true');
  await fs.writeFile(path.join(repo, '.gitattributes'), '*.slow filter=slow\n');
  await fs.mkdir(path.join(repo, '.claude'));
  await fs.writeFile(path.join(repo, '.claude', 'rule'), 'tracked rule');
  await fs.writeFile(path.join(repo, 'AGENTS.md'), 'agents');
  for (let index = 0; index < 6; index += 1) {
    await fs.writeFile(path.join(repo, `file-${index}.slow`), `content ${index}`);
  }
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'fixture');
  await fs.writeFile(path.join(repo, '.claude', 'local.json'), 'local rule');
  const hooks = path.join(repo, '.git', 'hooks');
  await git(repo, 'config', 'core.hooksPath', hooks);
  await fs.writeFile(path.join(hooks, 'post-checkout'),
    '#!/bin/sh\nif test ! -f file-0.slow; then printf changed-by-hook > .claude/rule; fi\n', { mode: 0o755 });
  vi.stubEnv('GIT_PROGRESS_DELAY', '0');

  const progress: Array<import('../../shared/worktreeProvisioning').WorktreeProvisioningProgress> = [];
  const created = await createWorktree(
    { sessionId: 'bg-progress-real', baseRepo: repo, name: 'bg-progress-real', sourceBranch: 'main' },
    { trackBackgroundCheckout: true, onProgress: (update) => progress.push(update) },
  );
  expect(created.ok, JSON.stringify(created)).toBe(true);
  if (!created.ok) return;
  await ensureBackgroundCheckoutReady('bg-progress-real');

  const checkoutProgress = progress.filter((update) => update.phase === 'checkout');
  expect(checkoutProgress.length).toBeGreaterThan(0);
  expect(checkoutProgress.some((update) => update.percent !== undefined && update.percent < 100)).toBe(true);
  expect(checkoutProgress.at(-1)).toMatchObject({ phase: 'checkout', percent: 100 });
  for (let index = 0; index < 6; index += 1) {
    expect(await fs.readFile(path.join(created.meta.path, `file-${index}.slow`), 'utf8')).toBe(`content ${index}`);
  }
  expect(await fs.readFile(path.join(created.meta.path, 'AGENTS.md'), 'utf8')).toBe('agents');
  expect(await fs.readFile(path.join(created.meta.path, '.claude', 'rule'), 'utf8')).toBe('changed-by-hook');
  expect(await fs.readFile(path.join(created.meta.path, '.claude', 'local.json'), 'utf8')).toBe('local rule');
}, 30_000);
