import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AcpAgent, type AcpLineTransport, type Logger } from '@cindy/maker-core';

import { createCheckoutService } from '../worktree/checkout';
import '../worktree/WorktreeManagerPorts.desktop';
import { awaitBackgroundCheckout, createWorktree, detectCwd, ensureBackgroundCheckoutReady } from '../worktree/WorktreeManager';
import { createWorkerWorktree } from '../maker-ipc/orcaWorkerProject';
import { app } from 'electron';
import type { WorktreeMeta } from '../worktree/types';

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
  recordWorktreeRuntimeLeaseChild: () => {},
  releaseWorktreeRuntimeLease: async () => {},
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const exec = promisify(execFile);
let fixture: string | undefined;

// #11157: createWorktree must preserve repository/inherited hooks and Git's unset
// default. Mocked creation tests cannot observe shared config or hook execution.
// Minimal failure: a repo with core.hooksPath=.custom-hooks, then one creation.
// Real Git config + main/sibling/new-checkout commits belong in git-integration.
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

// #6409: existing snapshots never crossed a directory symlink. Exercise detectCwd
// with A/link -> B/workspace/project, where Git can mix absolute git-dir and
// physical-cwd-relative common-dir. Real Git belongs in the git-integration tier.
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

// Rule C: Desktop creation refreshes its selected remote default before checkout;
// automatic/mobile paths keep the old behavior. Existing detection tests never
// exercised the created tree. Real Git + local bare remote, git-integration tier.
// #11956 / git-integration: HEAD alone is insufficient. Have a synthetic
// ACP endpoint read a file absent from the base checkout on its first prompt,
// and exercise a real Git checkout error after ref resolution succeeds.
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
    // A fork's upstream must never silently replace the selected origin default.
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
          cwd: created.meta.path,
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

// #14547 review: a cancelled native creation has no index yet and Git refuses
// normal removal. Exercise the real create/rollback path with two occupied slots;
// successful sparse creation alone cannot show a leaked registration or lost files.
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

// #14532: the existing createWorktree git-integration cases start with dense indexes.
// A single excluded file must stay absent and tracked after either startup mode is ready.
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

  // #14547: read-tree must finish the same configured post-checkout hook as a path
  // checkout before the caller can use the sparse tree, including when the hook fails.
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

// 测试价值
// - 生产入口与可观察结果：真实 Git 仓库下 createWorktree({ trackBackgroundCheckout: true }) +
//   AcpAgent.startSession(session/new) + ensureBackgroundCheckoutReady + session.send(session/prompt)；
//   验证本机 ACP 可在后台 full checkout 期间提前启动，并在首轮 prompt 前等到完整树落盘。
// - 规则依据：#11956 叠加本机 ACP 延迟全量检出到 session/prompt 前。
// - 现有覆盖缺口：上方用例走 awaitFullCheckout: true，未覆盖 trackBackgroundCheckout + ensureBackgroundCheckoutReady。
// - 最小失败输入：仅通过 stageCheckout 创建 worktree 后，若不在 prompt 前等 ensureBackgroundCheckoutReady，
//   或后台检出失败被吞掉，则 marker.txt 读取会缺文件或静默失败。
// - tier：git-integration（真实 Git 仓库与 AcpAgent 传输层）。
it('defers local ACP full checkout until ensureBackgroundCheckoutReady before session/prompt', async () => {
  fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-acp-deferred-wt-'));
  vi.spyOn(app, 'getPath').mockReturnValue(fixture);
  const repo = path.join(fixture, 'repo');
  await fs.mkdir(repo);
  const git = async (cwd: string, ...args: string[]) =>
    (await exec('git', args, { cwd, windowsHide: true })).stdout.trim();
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Test');
  await git(repo, 'config', 'user.email', 'test@example.com');
  await fs.writeFile(path.join(repo, 'AGENTS.md'), '# rules\n');
  await fs.writeFile(path.join(repo, 'marker.txt'), 'deferred full checkout content');
  await git(repo, 'add', 'AGENTS.md', 'marker.txt');
  await git(repo, 'commit', '-m', 'init');

  const { createWorktree, ensureBackgroundCheckoutReady } = await import('../worktree/WorktreeManager');
  const created = await createWorktree(
    { sessionId: 'local-acp-deferred', baseRepo: repo, name: 'local-acp', sourceBranch: 'main' },
    { trackBackgroundCheckout: true },
  );
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  // Startup instruction file is checked out synchronously during stageCheckout.
  expect(await fs.readFile(path.join(created.meta.path, 'AGENTS.md'), 'utf8')).toBe('# rules\n');

  const read = Promise.withResolvers<string>();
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
        void fs.readFile(path.join(pluginCwd, 'marker.txt'), 'utf8').then((content) => {
          read.resolve(content);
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
    await ensureBackgroundCheckoutReady('local-acp-deferred');
    await session.send({ type: 'user', content: 'Read marker.txt' });
    await expect(read.promise).resolves.toBe('deferred full checkout content');
  } finally {
    await session.close();
  }
}, 30_000);

// Orca Workers based on the origin default used to skip the refresh, so whole
// batches started behind main. Tool calls name it as `origin/main`, which the
// Desktop-only refresh did not recognize. Minimal failure: the remote advances
// after the local fetch. Real Git + local bare remote, git-integration tier.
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

  // #12391 P1: the Desktop source picker supplies a local short name while
  // the Orca tool uses the same string as a remote default shorthand.
  const desktop = await createWorktree(
    { sessionId: 'desktop-local', baseRepo: repo, name: 'desktop-local', sourceBranch: 'origin/main' },
    { refreshDefaultSource: true, awaitFullCheckout: true },
  );
  expect(desktop.ok, JSON.stringify(desktop)).toBe(true);
  if (!desktop.ok) return;
  expect(await git(desktop.meta.path, 'rev-parse', 'HEAD')).toBe(old);
  expect(desktop.meta.sourceBranch).toBe('refs/heads/origin/main');
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(old);

  // #12391 review: a colliding local branch made the short remote name
  // ambiguous at checkout. A full local ref must still select the local branch.
  const localWorker = await createWorkerWorktree('orca-local', repo, 'refs/heads/origin/main');
  await awaitBackgroundCheckout('orca-local');
  expect(await git(localWorker, 'rev-parse', 'HEAD')).toBe(old);
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(old);

  const workerDir = await createWorkerWorktree('orca-worker', repo, 'origin/main');
  await awaitBackgroundCheckout('orca-worker');
  expect(await git(workerDir, 'rev-parse', 'HEAD')).toBe(latest);
  expect(await fs.readFile(path.join(workerDir, 'tracked.txt'), 'utf8')).toBe('new');
  expect(metadata.get('orca-worker')?.sourceBranch).toBe('refs/remotes/origin/main');

  // #12391: once origin's default changes, keep the selected tracking ref
  // and its local commit. The same-named local branch remains at the old commit.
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

// #6792: createWorktree must populate the linked worktree's full index after
// background checkout. Existing checks use ordinary repositories. Reproduce
// with a local submodule and inherited recursion before its linked gitdir exists.
// Real Git configuration and index behavior belong in git-integration.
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

// 测试价值
// - 生产入口与可观察结果：prepareHandoffWorktree（send_to_session 与 create_task_worktree 的 base_ref
//   共用入口）+ 真实 resolveExplicitSourceRef + createWorktree；观察新 worktree 的 HEAD、登记的源引用、
//   是否回报「没能刷新」，以及解析不了时的报错。
// - 规则依据：2026-11-28 多机协作复盘。工作分支不是默认分支的项目里，新任务只能从默认分支起步再
//   整树切一次分支；另一台电脑刚 push 的分支在任务电脑上还没 fetch 时，本地引用缺失或停在旧提交。
// - 现有覆盖缺口：单测把 git 换成 mock，看不到 fetch 是否真的取回刚 push 的提交、git 对「远端没有
//   这条分支」的报错是否被识别、同名本地分支是否仍然优先。
// - 最小失败输入：一个 bare 远端、一份在 push 之前克隆的仓库、另一份负责 push 的仓库。
// - tier：git-integration（真实 Git 引用与 fetch 语义；远端是本地路径，不联网）。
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
  // `repo` 是任务所在电脑的检出；`other` 是另一台电脑。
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

  // 任务电脑拿到过旧提交，之后另一台电脑又 push 了一次：必须从新提交切出。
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
  // 主检出不动：仍在默认分支，没有被切走。
  expect(await git(repo, 'branch', '--show-current')).toBe('main');

  // 任务电脑从没见过的分支：fetch 之后才存在。
  const fresh = await push('team/fresh', 'never fetched');
  expect(await resolveExplicitSourceRef(repo, 'origin/team/fresh'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/fresh', fetched: true });
  expect(await git(repo, 'rev-parse', 'refs/remotes/origin/team/fresh')).toBe(fresh);

  // 解析不了的基线不回退默认分支，也不留下工作区；报错带下一步。
  const before = metadata.size;
  const bare = await prepare('team/fresh');
  expect(bare.ok === false && bare.message).toContain('pass it as "origin/<branch>"');
  const missing = await prepare('origin/team/missing');
  expect(missing.ok === false && missing.message).toContain('The remote has no such branch');
  expect(metadata.size).toBe(before);

  // 远端已删除、本机还留着旧副本：沿用副本，并说明原因。
  await git(repo, 'update-ref', 'refs/remotes/origin/team/gone', latest);
  expect(await resolveExplicitSourceRef(repo, 'origin/team/gone'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/gone', fetched: false, reason: 'not-on-remote' });

  // 本地分支、提交和同名本地分支按 git 自己的解析顺序使用，不联网、不改写。
  await git(repo, 'branch', 'origin/team/work', 'main');
  for (const ref of ['main', latest, 'origin/team/work', 'refs/heads/main', 'origin/HEAD', 'origin/team/fresh~0']) {
    expect(await resolveExplicitSourceRef(repo, ref)).toEqual({ sourceBranch: ref });
  }
  // 写全名时仍指远端分支。
  expect(await resolveExplicitSourceRef(repo, 'refs/remotes/origin/team/work'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/work', fetched: true });

  // 远端连不上：沿用本机副本并回报没能刷新，不阻塞创建。
  await git(repo, 'remote', 'set-url', 'origin', path.join(fixture, 'unreachable.git'));
  expect(await resolveExplicitSourceRef(repo, 'refs/remotes/origin/team/work'))
    .toEqual({ sourceBranch: 'refs/remotes/origin/team/work', fetched: false, reason: 'fetch-failed' });
});
