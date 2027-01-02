import fs from 'node:fs';
import promisesFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetRepositoryCheckWarningsForTest,
  _setWorktreeAutoCleanupPolicyStoreForTest,
  cleanupIdleWorktrees,
  configureMacImportantCapacityNativePath,
  getWorktreeAutoCleanupPolicy,
  estimateYieldingDiskBytes,
  invalidateWorktreeSizeCache,
  listWorktreeCleanupCandidates,
  listWorktreeStorageOverview,
  logRepositoryCheckFailure,
  readCandidateWorktreeSize,
  readWorktreeDiskSnapshot,
  readVolumeDiskSpace,
  runIdleWorktreeAutoCleanupIfEnabled,
  setWorktreeAutoCleanupPolicy,
  type IdleCleanupDeps,
} from '../idleWorktreeCleanup';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { GitExecError } from '../gitExec';
import { GIT_LISTING_MAX_BUFFER } from '../gitOutputLimits';
import { readDirectoryIdentity } from '../residualRecovery';
import * as worktreeStore from '../worktreeStore';
import type { WorktreeMeta } from '../types';
import { admitWorktreeViewPaths, beginWorktreeProbeDemand, cancelWorktreeProbeDemand, worktreeProbeMetrics, withWorktreeProbeEntry } from '../worktreeProbeDemand';
import { WorktreeProbeCache, WorktreeProbeQueue, currentWorktreeProbeSignal } from '../worktreeProbeQueue';

const logMocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger')>();
  return { ...original, createLogger: (scope: string) => ({ ...original.createLogger(scope), warn: logMocks.warn }) };
});

let root: string;
let seq = 0;

type PolicyStoreParam = NonNullable<Parameters<typeof _setWorktreeAutoCleanupPolicyStoreForTest>[0]>;

function makeMemoryPolicyStore() {
  const data = new Map<string, unknown>();
  return {
    get: (key: string, fallback?: unknown) => (data.has(key) ? data.get(key) : fallback),
    set: (key: string, value: unknown) => {
      data.set(key, value);
    },
    _dump: () => Object.fromEntries(data.entries()),
  } as unknown as PolicyStoreParam & { _dump: () => Record<string, unknown> };
}

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-idle-cleanup-unit-')));
});

describe('readVolumeDiskSpace', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses macOS important-usage capacity when available', async () => {
    vi.spyOn(promisesFs, 'statfs').mockResolvedValue({ bsize: 1n, blocks: 200n, bavail: 16n } as never);
    const readImportantCapacity = vi.fn(() => 160);

    await expect(readVolumeDiskSpace('/repo', { platform: 'darwin', readImportantCapacity }))
      .resolves.toEqual({ freeBytes: 160, totalBytes: 200 });
    expect(readImportantCapacity).toHaveBeenCalledExactlyOnceWith('/repo');
  });

  it('falls back to statfs when the macOS API is unavailable', async () => {
    vi.spyOn(promisesFs, 'statfs').mockResolvedValue({ bsize: 1n, blocks: 200n, bavail: 16n } as never);

    await expect(readVolumeDiskSpace('/repo', { platform: 'darwin', readImportantCapacity: () => null }))
      .resolves.toEqual({ freeBytes: 16, totalBytes: 200 });
  });

  it('keeps the macOS reader usable across query failures and warns only once', async () => {
    vi.spyOn(promisesFs, 'statfs').mockResolvedValue({ bsize: 1n, blocks: 200n, bavail: 16n } as never);
    const addon = path.join(root, 'disk-space-fixture.cjs');
    fs.writeFileSync(addon, `
      let failures = 0;
      exports.volumeAvailableCapacityForImportantUsage = (dir) => {
        if (dir === '/repo' && failures++ < 2) {
          throw Object.assign(new Error('query failed'), { code: 'CINDY_MACOS_DISK_SPACE_QUERY_FAILED' });
        }
        return 160;
      };
    `);
    configureMacImportantCapacityNativePath(addon);
    const read = (dir: string) => readVolumeDiskSpace(dir, { platform: 'darwin' });
    try {
      await expect(read('/repo')).resolves.toMatchObject({ freeBytes: 16 });
      await expect(read('/other')).resolves.toMatchObject({ freeBytes: 160 });
      await expect(read('/repo')).resolves.toMatchObject({ freeBytes: 16 });
      await expect(read('/repo')).resolves.toMatchObject({ freeBytes: 160 });
      expect(logMocks.warn).toHaveBeenCalledExactlyOnceWith('macOS disk-space native module fallback', {
        stage: 'invoke',
        reason: 'capacity-query-failed',
      });
    } finally {
      configureMacImportantCapacityNativePath(undefined);
    }
  });

  it('keeps statfs as the non-macOS fallback', async () => {
    vi.spyOn(promisesFs, 'statfs').mockResolvedValue({ bsize: 1n, blocks: 200n, bavail: 16n } as never);
    const readImportantCapacity = vi.fn(() => 160);

    await expect(readVolumeDiskSpace('/repo', { platform: 'linux', readImportantCapacity }))
      .resolves.toEqual({ freeBytes: 16, totalBytes: 200 });
    expect(readImportantCapacity).not.toHaveBeenCalled();
  });
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(os, 'loadavg').mockReturnValue([0, 0, 0]);
  _resetRepositoryCheckWarningsForTest();
  invalidateWorktreeSizeCache();
  _setWorktreeAutoCleanupPolicyStoreForTest(makeMemoryPolicyStore());
  worktreeStore._setStoreForTests({
    get: () => ({}),
    set: () => {},
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  _setWorktreeAutoCleanupPolicyStoreForTest(null);
  worktreeStore._setStoreForTests(null);
});

function makeFixtureRepo() {
  const repo = path.join(root, `repo-${++seq}`);
  const managedRoot = path.join(repo, '.cindy-worktrees');
  fs.mkdirSync(managedRoot, { recursive: true });
  return { repo, managedRoot };
}

function porcelainEntry(wtPath: string, branch?: string, head = 'deadbeef'): string {
  const lines = [`worktree ${wtPath}`, `HEAD ${head}`];
  if (branch) lines.push(`branch refs/heads/${branch}`);
  else lines.push('detached');
  return `${lines.join('\0')}\0\0`;
}

describe('listWorktreeCleanupCandidates & cleanupIdleWorktrees', () => {
  it('shares pending Git probes across listings and checks the target again under the removal lock', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const first = path.join(managedRoot, 'first');
    const second = path.join(managedRoot, 'second');
    for (const dir of [first, second]) fs.mkdirSync(dir);
    const porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(first), porcelainEntry(second)].join('');
    let dirty = false;
    let locked = false;
    const releases: Array<() => void> = [];
    const status = vi.fn(async (cwd: string | undefined) => {
      if (locked) return dirty && cwd === first ? '?? new-file\0' : '';
      await new Promise<void>(resolve => { releases.push(resolve); });
      return '';
    });
    const exec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args, cwd) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') return { stdout: await status(cwd), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const probeQueue = new WorktreeProbeQueue(() => false);
    const deps: IdleCleanupDeps = {
      gitExec: exec,
      probeScope: repo,
      probeQueue,
      primaryRepoResolved: true,
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
      estimateDiskBytes: async () => null,
      withLock: async (_dir, run) => {
        locked = true;
        try { return await run(); }
        finally { locked = false; }
      },
    };
    const snapshots = await Promise.all([
      listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true }),
      listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true, sizeMode: 'cache-only' }),
    ]);
    expect(snapshots[0].probesPending).toBe(true);
    expect(snapshots.flatMap(snapshot => snapshot.items).map(item => item.category))
      .toEqual(['caution', 'caution', 'caution', 'caution']);
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    releases.shift()!();
    await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    releases.shift()!();
    await probeQueue.enqueue(async () => {});
    const cached = await listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true, sizeMode: 'cache-only' });
    expect(cached.probesPending).toBeUndefined();
    expect(cached.items.map(item => item.category)).toEqual(['safe', 'safe']);
    expect(status).toHaveBeenCalledTimes(2);

    dirty = true;
    const deletion = await cleanupIdleWorktrees({ baseRepo: repo, paths: [first] }, deps);
    expect(deletion.results).toMatchObject([{ path: first, ok: false, skippedReason: 'dirty' }]);
    expect(status).toHaveBeenCalledTimes(3);
    expect(exec.mock.calls.some(([args]) => args[0] === 'worktree' && args[1] === 'remove')).toBe(false);
  });

  it.each([true, false])('reports reclaimed space from a cold explicit removal when estimation works (%s)', async (canMeasure) => {
    const { repo, managedRoot } = makeFixtureRepo();
    const dir = path.join(managedRoot, 'cold');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'payload'), Buffer.alloc(8192, 1));
    const worktrees = [porcelainEntry(repo, 'main'), porcelainEntry(dir)].join('');
    const result = await cleanupIdleWorktrees({ baseRepo: repo, paths: [dir] }, {
      gitExec: async (args) => ({ stdout: args[0] === 'worktree' && args[1] === 'list' ? worktrees : '', stderr: '' }),
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      withLock: async (_dir, run) => run(),
      ...(canMeasure ? {} : { estimateDiskBytes: async () => null }),
    });
    expect(result.removedCount).toBe(1);
    if (canMeasure) expect(result.reclaimedBytes).toBeGreaterThan(0);
    else expect(result.reclaimedBytes).toBeNull();
    expect(result.results[0].reclaimedBytes).toBe(result.reclaimedBytes);
  });

  it('reports a bounded sample for an open repository and skips its locked and kept checkouts', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const paths = Array.from({ length: 30 }, (_, i) => path.join(managedRoot, `sample-${i}`));
    paths.forEach(dir => fs.mkdirSync(dir));
    const locked = porcelainEntry(paths[0]).replace(/\0\0$/, '\0locked\0\0');
    const listing = [porcelainEntry(repo, 'main'), locked, ...paths.slice(1).map(dir => porcelainEntry(dir))].join('');
    const gitExec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args) => ({
      stdout: args[0] === 'worktree' ? listing : '', stderr: '',
    }));
    const demand = beginWorktreeProbeDemand(repo, 'sample');
    const result = await listWorktreeCleanupCandidates(repo, {
      gitExec,
      probeScope: repo,
      probeQueue: new WorktreeProbeQueue(() => false),
      primaryRepoResolved: true,
      readActiveSessionPaths: async () => [{ path: paths[2], running: true }],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [paths[1]],
      readDefaultRef: async () => 'refs/heads/main',
      estimateDiskBytes: async () => null,
    }, { includeSizeTimestamp: true, demand });
    cancelWorktreeProbeDemand(repo, 'sample');
    expect(result.candidateCount).toBe(24);
    expect(result.measuredCount).toBe(0);
    expect(result.items).toHaveLength(24);
    expect(result.items.filter(item => item.unchecked)).toHaveLength(15);
    expect(result.nextCursor).toEqual(expect.any(String));
    expect(result.items.filter(item => item.category === 'protected')).toHaveLength(3);
    expect(gitExec.mock.calls.filter(([args]) => args[0] === 'status').map(([, dir]) => dir).sort())
      .toEqual(paths.slice(3, 9).sort());
  });

  it('reuses a known size on a plain settings scan and measures again when the user rescans', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const managed = path.join(managedRoot, 'rescanned');
    fs.mkdirSync(managed);
    fs.writeFileSync(path.join(managed, '.git'), 'gitdir: elsewhere');
    fs.writeFileSync(path.join(managed, 'payload'), Buffer.alloc(4_096, 1));
    const listing = porcelainEntry(repo, 'main') + porcelainEntry(managed);
    const deps: IdleCleanupDeps = {
      gitExec: async args => ({ stdout: args[0] === 'worktree' ? listing : '', stderr: '' }),
      probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
    };
    const scan = async (forceRefresh: boolean) => (await listWorktreeCleanupCandidates(repo, deps, {
      includeSizeTimestamp: true, skipCautionDetails: true, sizeMode: 'background',
      demand: new AbortController().signal, page: { forceRefresh },
    })).items[0].sizeBytes!;
    const known = (await estimateYieldingDiskBytes(managed, new AbortController().signal))!.bytes;
    fs.writeFileSync(path.join(managed, 'added'), Buffer.alloc(4 * 1024 * 1024, 1));
    expect(await scan(false)).toBe(known);
    expect(await scan(true)).toBeGreaterThanOrEqual(known + 4 * 1024 * 1024);
    expect(await scan(false)).toBeGreaterThanOrEqual(known + 4 * 1024 * 1024);
  }, 60_000);

  it('checks external checkouts in an opened panel without offering them for cleanup or measuring them inline', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const managed = path.join(managedRoot, 'managed');
    const clean = path.join(root, `external-clean-${++seq}`);
    const dirty = path.join(root, `external-dirty-${++seq}`);
    for (const dir of [managed, clean, dirty]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere');
      fs.writeFileSync(path.join(dir, 'payload'), Buffer.alloc(4_096, 1));
    }
    const listing = [porcelainEntry(repo, 'main'), porcelainEntry(managed), porcelainEntry(clean, 'ext/clean'), porcelainEntry(dirty, 'ext/dirty')].join('');
    const gitExec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args, cwd) => ({
      stdout: args[0] === 'worktree' ? listing : args[0] === 'status' && cwd === dirty ? ' M a\0?? b\0' : '', stderr: '',
    }));
    const deps: IdleCleanupDeps = {
      gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
    };
    const demand = beginWorktreeProbeDemand(repo, 'external');
    const result = await listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true, sizeMode: 'deferred', demand });
    const byPath = new Map(result.items.map(item => [item.path, item]));
    expect(byPath.get(managed)).toMatchObject({ category: 'safe' });
    expect(byPath.get(managed)?.sizeBytes).toBeUndefined();
    expect(byPath.get(clean)).toMatchObject({ managed: false, category: 'caution', dirtyFiles: 0 });
    expect(byPath.get(dirty)).toMatchObject({ managed: false, category: 'caution', dirtyFiles: 2 });
    for (const dir of [clean, dirty]) {
      expect(byPath.get(dir)?.unchecked).toBeUndefined();
      expect(byPath.get(dir)?.sizeBytes).toBeUndefined();
    }
    expect(result.retryLater).toBeUndefined();
    expect(result.nextCursor).toBeUndefined();

    expect(await readCandidateWorktreeSize(repo, { viewId: 'external', path: clean })).toBeNull();
    admitWorktreeViewPaths(repo, 'external', result.items.map(item => item.path));
    expect(await readCandidateWorktreeSize(repo, { viewId: 'external', path: root })).toBeNull();
    expect(await readCandidateWorktreeSize('another-owner', { viewId: 'external', path: clean })).toBeNull();
    const beforeCleanup = readCandidateWorktreeSize(repo, { viewId: 'external', path: clean });
    const guarded = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cleaning = cleanupIdleWorktrees({ baseRepo: repo, paths: [] }, {
      ...deps, withLegacyGuard: async run => {
        guarded.resolve();
        await release.promise;
        return run(() => true);
      },
    });
    await expect(beforeCleanup).resolves.toBeNull();
    await guarded.promise;
    expect(await readCandidateWorktreeSize(repo, { viewId: 'external', path: clean })).toBeNull();
    release.resolve();
    await cleaning;
    const currentTask = estimateYieldingDiskBytes(clean, new AbortController().signal);
    await listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true, sizeMode: 'deferred', demand: new AbortController().signal });
    await expect(currentTask).resolves.toBeNull();
    expect((await readCandidateWorktreeSize(repo, { viewId: 'external', path: clean }))?.bytes).toBeGreaterThanOrEqual(4_096);
    cancelWorktreeProbeDemand(repo, 'external');
    expect(await readCandidateWorktreeSize(repo, { viewId: 'external', path: clean })).toBeNull();
  }, 60_000);

  it('keeps hidden checkouts out of the page quota and prioritizes the current checkout on subsequent reads', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const hidden = Array.from({ length: 25 }, (_, i) => path.join(repo, `hidden-${i}`));
    const allowed = Array.from({ length: 30 }, (_, i) => path.join(managedRoot, `allowed-${i}`));
    allowed.forEach(dir => fs.mkdirSync(dir));
    const listing = [porcelainEntry(repo, 'main'), ...[...hidden, ...allowed].map(dir => porcelainEntry(dir))].join('');
    const status = vi.fn();
    const gitExec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args, cwd) => {
      if (args[0] === 'status') status(cwd);
      return { stdout: args[0] === 'worktree' ? listing : '', stderr: '' };
    });
    const opts = {
      gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      resolveCheckout: async (directory: string) => allowed.includes(directory) ? directory : null,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes: async () => null,
    };
    const active = allowed[29];
    const a = await listWorktreeCleanupCandidates(repo, opts, { includeSizeTimestamp: true,
      demand: beginWorktreeProbeDemand(repo, 'first'), page: { currentPath: active } });
    expect(status.mock.calls[0]).toEqual([active]);
    expect(a.items).toHaveLength(24);
    expect(a.items.every(item => allowed.includes(item.path))).toBe(true);
    expect(a.candidateCount).toBe(24);
    expect(a.nextCursor).toEqual(expect.any(String));
    const b = await listWorktreeCleanupCandidates(repo, opts, { includeSizeTimestamp: true,
      demand: beginWorktreeProbeDemand(repo, 'second'), page: { currentPath: active, cursor: a.nextCursor } });
    expect(b.items[0].path).toBe(active);
    expect(status.mock.calls.filter(([dir]) => dir === active)).toHaveLength(1);
    expect(status.mock.calls.slice(6).flat()).toEqual(expect.arrayContaining(allowed.slice(5, 11)));
    expect(status.mock.calls.filter(([dir]) => allowed.slice(23, 29).includes(dir))).toHaveLength(0);
  }, 10_000);

  it.each([false, true])('resumes the first unfinished checkout after an explicit refresh (overview: %s)', async overview => {
    const { repo, managedRoot } = makeFixtureRepo();
    const paths = Array.from({ length: 27 }, (_, i) => path.join(managedRoot, 'remaining-' + i));
    paths.forEach(dir => fs.mkdirSync(dir));
    const listing = [porcelainEntry(repo, 'main'), ...paths.map(dir => porcelainEntry(dir))].join('');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const checked: string[] = [];
    const limit = overview ? 3 : 6;
    const gitExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      if (args[0] === 'status' && cwd) {
        checked.push(cwd);
        if (checked.length === 1) { started.resolve(); await release.promise; }
      }
      return { stdout: args[0] === 'worktree' ? listing : '', stderr: '' };
    };
    const deps: IdleCleanupDeps = {
      gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes: async () => null,
    };
    const read = (cursor?: string, forceRefresh = false) => listWorktreeCleanupCandidates(repo, deps, {
      includeSizeTimestamp: true, demand: new AbortController().signal, skipCautionDetails: overview, page: { cursor, forceRefresh },
    });
    const initial = read();
    await started.promise;
    expect(checked).toHaveLength(1);
    release.resolve();
    const first = await initial;
    expect(checked).toHaveLength(limit);
    const initialChecked = new Set(checked);
    const forced = await read(undefined, true);
    expect(new Set(checked.slice(limit))).toEqual(initialChecked);
    expect(first.nextCursor).toEqual(expect.any(String));
    for (let cursor = forced.nextCursor, remaining = paths.length; cursor && remaining > 0; remaining -= 1) {
      const page = await read(cursor);
      cursor = page.nextCursor;
      if (new Set(checked).size === paths.length) break;
    }
    expect(new Set(checked)).toEqual(new Set(paths));
  }, 25_000);

  it('reserves overview probe slots in list order when later index reads finish first', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const paths = Array.from({ length: 5 }, (_, i) => path.join(managedRoot, 'ordered-' + i));
    paths.forEach(dir => fs.mkdirSync(dir));
    const listing = [porcelainEntry(repo, 'main'), ...paths.map(dir => porcelainEntry(dir))].join('');
    const releaseFirst = Promise.withResolvers<void>();
    const laterReadsReady = Promise.withResolvers<void>();
    const laterReads = new Set<string>();
    const checked: string[] = [];
    const gitExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      if (args[0] === 'status' && cwd) checked.push(cwd);
      return { stdout: args[0] === 'worktree' ? listing : '', stderr: '' };
    };
    const deps: IdleCleanupDeps = {
      gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes: async () => null,
      readProbeIndexIdentity: async directory => {
        if (directory === paths[0]) await releaseFirst.promise;
        else {
          laterReads.add(directory);
          if (laterReads.size === 3) laterReadsReady.resolve();
        }
        return 'test-index';
      },
    };
    const view = new AbortController();
    const scan = listWorktreeCleanupCandidates(repo, deps, {
      demand: view.signal, includeSizeTimestamp: true, skipCautionDetails: true,
    });
    try {
      await laterReadsReady.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(laterReads).toEqual(new Set(paths.slice(1, 4)));
      expect(checked).toEqual([]);
      releaseFirst.resolve();
      const first = await scan;
      expect(checked).toEqual(paths.slice(0, 3));
      expect(first.items.filter(item => item.unchecked).map(item => item.path)).toEqual(paths.slice(3));
      const next = await listWorktreeCleanupCandidates(repo, deps, {
        demand: view.signal, includeSizeTimestamp: true, skipCautionDetails: true,
        page: { cursor: first.nextCursor },
      });
      expect(checked).toEqual(paths);
      expect(next.items.map(item => item.path)).toEqual(paths.slice(3));
    } finally {
      releaseFirst.resolve();
      view.abort();
      await scan;
    }
  }, 10_000);

  it.each([
    { overview: false, timeout: false },
    { overview: false, timeout: true },
    { overview: true, timeout: false },
    { overview: true, timeout: true },
  ])('releases stalled ordered scans (overview: $overview, timeout: $timeout)', async ({ overview, timeout }) => {
    const { repo, managedRoot } = makeFixtureRepo();
    const paths = Array.from({ length: 6 }, (_, i) => path.join(managedRoot, 'stalled-' + i));
    paths.forEach(dir => fs.mkdirSync(dir));
    const listing = [porcelainEntry(repo, 'main'), ...paths.map(dir => porcelainEntry(dir))].join('');
    const releaseFirst = Promise.withResolvers<void>();
    const readsStarted = Promise.withResolvers<void>();
    const checked: string[] = [];
    const estimateDiskBytes = vi.fn(async () => null);
    const readProbeIndexIdentity = vi.fn(async (directory: string): Promise<string> => {
      if (readProbeIndexIdentity.mock.calls.length === 4) readsStarted.resolve();
      if (directory === paths[0]) await releaseFirst.promise;
      return 'test-index';
    });
    const gitExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      if (args[0] === 'status' && cwd) checked.push(cwd);
      const stdout = args[0] === 'worktree' ? listing
        : args.includes('--git-common-dir') ? path.join(repo, '.git') : '';
      return { stdout, stderr: '' };
    };
    const probeQueue = new WorktreeProbeQueue(() => false);
    const enqueue = vi.spyOn(probeQueue, 'enqueue');
    const deps: IdleCleanupDeps = {
      gitExec, probeScope: repo, probeQueue, primaryRepoResolved: true,
      listKnownBaseRepos: async () => [repo], readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes, readProbeIndexIdentity,
    };
    const view = new AbortController();
    const options = { demand: view.signal, includeSizeTimestamp: true };
    const scan = overview ? listWorktreeStorageOverview(deps, undefined, { ...options, requestedRepo: repo })
      : listWorktreeCleanupCandidates(repo, deps, options);
    const published = vi.fn();
    const result = scan.then(value => { published(); return value; });
    try {
      await readsStarted.promise;
      if (timeout) view.abort(new DOMException('View budget exhausted', 'TimeoutError'));
      else view.abort();
      await vi.waitFor(() => expect(published).toHaveBeenCalledOnce());
      const response = await result;
      if ('repos' in response) {
        expect(response.unavailableCount).toBe(paths.length);
        expect(response.repos[0]).toMatchObject({
          candidateCount: paths.length, safePaths: [], nextCursor: expect.any(String),
        });
        expect(response.repos[0].retryLater).toBe(timeout ? true : undefined);
      } else if (timeout) {
        expect(response.items.map(item => [item.path, item.unchecked])).toEqual(paths.map(dir => [dir, true]));
        expect(response).toMatchObject({ nextCursor: expect.any(String), retryLater: true });
      } else {
        expect(response.items).toEqual([]);
      }
      expect(enqueue).not.toHaveBeenCalled();
      expect(checked).toEqual([]);
      expect(estimateDiskBytes).not.toHaveBeenCalled();
      expect(readProbeIndexIdentity).toHaveBeenCalledTimes(4);
    } finally {
      releaseFirst.resolve();
      await result;
    }
  }, 5_000);

  it.each(['busy', 'full'] as const)('keeps deferred checkouts at the cursor when the queue is %s', async reason => {
    const { repo, managedRoot } = makeFixtureRepo();
    const paths = Array.from({ length: 27 }, (_, i) => path.join(managedRoot, 'deferred-' + i));
    paths.forEach(dir => fs.mkdirSync(dir));
    const listing = [porcelainEntry(repo, 'main'), ...paths.map(dir => porcelainEntry(dir))].join('');
    let busy = reason === 'busy';
    const queue = new WorktreeProbeQueue(() => busy);
    const blockers = new AbortController();
    const running = Promise.withResolvers<null>();
    if (busy) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    else {
      void queue.enqueue(() => running.promise);
      for (let i = 0; i < 16; i += 1) void queue.enqueue(async () => null, blockers.signal);
    }
    const attempts = vi.spyOn(queue, 'enqueue');
    let resuming = false;
    const firstStarted = Promise.withResolvers<void>();
    const checked: string[] = [];
    const gitExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      if (args[0] === 'status' && cwd) {
        checked.push(cwd);
        if (cwd === paths[0]) {
          firstStarted.resolve();
          throw new Error('broken index');
        }
      }
      return { stdout: args[0] === 'worktree' ? listing : '', stderr: '' };
    };
    const deps: IdleCleanupDeps = {
      gitExec, probeScope: repo, probeQueue: queue, primaryRepoResolved: true,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes: async () => null,
      readProbeIndexIdentity: async directory => {
        if (resuming && directory !== paths[0]) await firstStarted.promise;
        return 'test-index';
      },
    };
    const view = new AbortController();
    const limit = busy ? 3 : 6;
    const read = (demand: AbortSignal, cursor?: string, forceRefresh = false) => listWorktreeCleanupCandidates(repo, deps, {
      demand, includeSizeTimestamp: true, skipCautionDetails: reason === 'busy', page: { cursor, forceRefresh },
    });
    try {
      const stalled = read(view.signal);
      if (busy) {
        await vi.waitFor(() => expect(attempts.mock.calls.length).toBeGreaterThan(0));
        view.abort(new DOMException('View budget exhausted', 'TimeoutError'));
      }
      const first = await stalled;
      expect(checked).toEqual([]);
      expect(first.items).toHaveLength(24);
      expect(first.items.every(item => item.unchecked)).toBe(true);
      expect(first.retryLater).toBe(true);
      expect(first.nextCursor).toEqual(expect.any(String));

      blockers.abort();
      running.resolve(null);
      if (busy) {
        busy = false;
        await vi.advanceTimersByTimeAsync(10_000);
        vi.useRealTimers();
      }
      resuming = true;
      const recovered = await read(new AbortController().signal, first.nextCursor);
      expect(checked).toHaveLength(limit);
      expect(checked[0]).toBe(paths[0]);
      expect(recovered.retryLater).toBeUndefined();
      expect(recovered.items.find(item => item.path === paths[0])).toMatchObject({ unchecked: true });
      const next = await read(new AbortController().signal, recovered.nextCursor);
      expect(checked).toHaveLength(limit * 2);
      expect(next.items.some(item => item.path === paths[0])).toBe(false);
      await read(new AbortController().signal, first.nextCursor, true);
      expect(checked.filter(directory => directory === paths[0])).toHaveLength(1);
    } finally {
      firstStarted.resolve();
      view.abort();
      blockers.abort();
      running.resolve(null);
      vi.useRealTimers();
      attempts.mockRestore();
    }
  }, 10_000);

  it.each([true, false])('lets either view start a shared Git read without owning its cancellation (settings first: %s)', async settingsFirst => {
    const { repo, managedRoot } = makeFixtureRepo();
    const worktree = path.join(managedRoot, 'shared-probe');
    fs.mkdirSync(worktree);
    const listing = porcelainEntry(repo, 'main') + porcelainEntry(worktree);
    const statusStarted = Promise.withResolvers<void>();
    const releaseStatus = Promise.withResolvers<void>();
    const statusSignals: Array<{ direct?: AbortSignal; shared?: AbortSignal }> = [];
    const gitExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, _cwd, opts) => {
      const output = args[0] === 'worktree' ? listing
        : args.includes('--git-common-dir') ? path.join(repo, '.git')
        : args.includes('--show-toplevel') ? repo : '';
      if (args[0] === 'status') {
        const shared = currentWorktreeProbeSignal();
        statusSignals.push({ direct: opts?.signal, shared });
        statusStarted.resolve();
        await releaseStatus.promise;
        opts?.signal?.throwIfAborted();
        shared?.throwIfAborted();
      }
      return { stdout: output, stderr: '' };
    };
    const deps: IdleCleanupDeps = {
      gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      listKnownBaseRepos: async () => [repo], readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes: async () => null,
    };
    const first = new AbortController();
    const second = new AbortController();
    const cacheReads = vi.spyOn(WorktreeProbeCache.prototype, 'read');
    const settings = async (demand: AbortSignal) =>
      (await listWorktreeStorageOverview(deps, undefined, { includeSizeTimestamp: true, requestedRepo: repo, demand })).repos[0]?.safePaths;
    const popup = async (demand: AbortSignal) =>
      (await listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true, demand })).items
        .filter(item => item.category === 'safe').map(item => item.path);
    const a = (settingsFirst ? settings : popup)(first.signal);
    let b: Promise<string[] | undefined> | undefined;
    try {
      await statusStarted.promise;
      b = (settingsFirst ? popup : settings)(second.signal);
      await vi.waitFor(() => expect(cacheReads).toHaveBeenCalledTimes(2));
      first.abort();
      releaseStatus.resolve();
      await expect(b).resolves.toEqual([worktree]);
      expect(statusSignals).toHaveLength(1);
      expect(statusSignals[0].direct?.aborted).not.toBe(true);
      expect(statusSignals[0].shared?.aborted).toBe(false);
    } finally {
      releaseStatus.resolve();
      await Promise.allSettled(b ? [a, b] : [a]);
      cacheReads.mockRestore();
    }
  }, 10_000);

  it('keeps residuals unchecked until an explicit budgeted recheck', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const worktree = path.join(managedRoot, 'residual');
    fs.mkdirSync(worktree);
    const listing = [porcelainEntry(repo, 'main'), porcelainEntry(worktree).replace(/\0\0$/, '\0prunable\0\0')].join('');
    const verify = vi.fn(async () => ({ identity: 'current', covered: true }));
    const deps: IdleCleanupDeps = {
      gitExec: async args => ({ stdout: args[0] === 'worktree' ? listing : '', stderr: '' }),
      probeQueue: new WorktreeProbeQueue(() => false), primaryRepoResolved: true,
      readActiveSessionPaths: async () => [], listFailedRecyclePaths: async () => [worktree], listKeptRecyclePaths: async () => [],
      estimateDiskBytes: async () => null, verifyFailedRecycleResidual: verify,
    };
    const initial = await listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true, demand: new AbortController().signal });
    expect(initial.items[0]).toMatchObject({ category: 'caution', unchecked: true });
    expect(verify).not.toHaveBeenCalled();
    const explicit = await listWorktreeCleanupCandidates(repo, deps, { includeSizeTimestamp: true,
      demand: new AbortController().signal, page: { forceRefresh: true } });
    expect(explicit.items[0].category).toBe('safe');
    expect(verify).toHaveBeenCalledOnce();
  });

  it.each([
    { state: 'git-missing', unavailable: 1 },
    { state: 'spawn-denied', unavailable: 1 },
    { state: 'unsafe-repository', unavailable: 1 },
    { state: 'unreadable-repository', unavailable: 1 },
    { state: 'missing-gitdir', unavailable: 1 },
    { state: 'missing-directory', unavailable: 1 },
    { state: 'listing-failed', unavailable: 1 },
    { state: 'budget-before-root', unavailable: 1 },
    { state: 'budget-during-root', unavailable: 1 },
    { state: 'budget-after-listing', unavailable: 1 },
    { state: 'not-a-repository', unavailable: undefined },
    { state: 'no-worktrees', unavailable: undefined },
    { state: 'all-active', unavailable: undefined },
  ])('marks a selected project overview only when its check is incomplete ($state)', async ({ state, unavailable }) => {
    const { repo, managedRoot } = makeFixtureRepo();
    const active = path.join(managedRoot, 'active');
    fs.mkdirSync(active);
    const view = new AbortController();
    const expire = () => view.abort(new DOMException('View budget exhausted', 'TimeoutError'));
    if (state === 'budget-before-root') expire();
    const fail = (args: readonly string[], exitCode: number | null, stderr: string, code?: string) => new GitExecError({
      args, exitCode, stdout: '', stderr, ...(code ? { cause: Object.assign(new Error(code), { code }) } : {}),
    });
    const gitExec: NonNullable<IdleCleanupDeps['gitExec']> = async args => {
      if (state === 'git-missing') throw fail(args, null, '', 'ENOENT');
      if (state === 'spawn-denied') throw fail(args, null, '', 'EACCES');
      if (state === 'unsafe-repository') throw fail(args, 128, 'fatal: detected dubious ownership in repository');
      if (state === 'unreadable-repository') throw fail(args, 128, 'fatal: not a git repository: missing/worktrees/linked');
      if (state === 'missing-gitdir') throw fail(args, 128, 'fatal: gitfile does not point to a valid repository: missing');
      if (state === 'not-a-repository') throw fail(args, 128, 'fatal: not a git repository (or any of the parent directories): .git');
      if (state === 'budget-during-root') {
        expire();
        throw new GitExecError({ args, exitCode: null, stdout: '', stderr: '', aborted: true });
      }
      if (args.includes('--git-common-dir')) return { stdout: path.join(repo, '.git'), stderr: '' };
      if (args[0] === 'worktree') {
        if (state === 'listing-failed') throw fail(args, 128, 'fatal: unable to read worktree metadata');
        if (state === 'budget-after-listing') expire();
        return { stdout: porcelainEntry(repo, 'main') + (state === 'no-worktrees' ? '' : porcelainEntry(active)), stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    const overview = await listWorktreeStorageOverview({
      gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false),
      listKnownBaseRepos: async () => [], readActiveSessionPaths: async () => [{ path: active, running: true }],
      listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main', estimateDiskBytes: async () => null,
    }, undefined, {
      includeSizeTimestamp: true, demand: view.signal,
      requestedRepo: state === 'missing-directory' ? path.join(repo, 'missing') : repo,
    });
    expect(overview.unavailableCount).toBe(unavailable);
    expect(overview.repos.map(item => [item.idleCount, item.activeCount, item.candidateCount]))
      .toEqual(state === 'all-active' ? [[0, 1, 1]] : []);
    expect(overview.repos.flatMap(item => item.safePaths)).toEqual([]);
  });

  it.each([
    { state: 'damaged config', stderr: 'fatal: bad config line 1 in file SECRET/.git/config', unavailable: 1, logged: true },
    { state: 'missing gitdir', stderr: 'fatal: not a git repository: SECRET/worktrees/linked', unavailable: 1, logged: true },
    { state: 'confirmed non-repository', stderr: 'fatal: not a git repository (or any of the parent directories): .git', unavailable: undefined, logged: false },
    { state: 'closed view', stderr: 'cancelled; process tree terminated', unavailable: 1, logged: false, aborted: true },
  ])('logs only the command and exit code when the selected project cannot be checked ($state)', async ({ stderr, unavailable, logged, aborted }) => {
    const { repo } = makeFixtureRepo();
    const overview = await listWorktreeStorageOverview({
      gitExec: async args => { throw new GitExecError({ args, exitCode: aborted ? null : 128, stdout: 'SECRET', stderr, aborted }); },
      probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false),
      listKnownBaseRepos: async () => [], readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
    }, undefined, { includeSizeTimestamp: true, demand: new AbortController().signal, requestedRepo: repo });
    expect(overview.unavailableCount).toBe(unavailable);
    expect(logMocks.warn.mock.calls).toEqual(logged
      ? [['worktree repository check failed', { command: 'rev-parse', exitCode: 128 }]] : []);
  });

  describe('repeated repository check failures', () => {
    const message = 'worktree repository check failed';
    const failure = (exitCode: number, command = 'rev-parse') =>
      new GitExecError({ args: [command, 'SECRET'], exitCode, stdout: 'SECRET', stderr: 'fatal: SECRET' });

    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 }); });
    afterEach(() => { vi.useRealTimers(); });

    it('logs one line per interval while every check still runs and counts as unavailable', async () => {
      const gitExec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async args => {
        throw new GitExecError({ args, exitCode: 128, stdout: 'SECRET', stderr: 'fatal: bad config line 1 in file SECRET' });
      });
      const check = async () => {
        gitExec.mockClear();
        const { repo } = makeFixtureRepo();
        const overview = await listWorktreeStorageOverview({
          gitExec, probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false),
          listKnownBaseRepos: async () => [], readActiveSessionPaths: async () => [],
          listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
        }, undefined, { includeSizeTimestamp: true, demand: new AbortController().signal, requestedRepo: repo });
        return [overview.unavailableCount, gitExec.mock.calls.length];
      };
      const first = await check();
      expect(first[0]).toBe(1);
      expect(first[1]).toBeGreaterThan(0);
      expect(await check()).toEqual(first);
      vi.setSystemTime(1_029_999);
      expect(await check()).toEqual(first);
      expect(logMocks.warn.mock.calls).toEqual([[message, { command: 'rev-parse', exitCode: 128 }]]);
      vi.setSystemTime(1_030_000);
      expect(await check()).toEqual(first);
      expect(logMocks.warn.mock.calls.slice(1)).toEqual([[message, { command: 'rev-parse', exitCode: 128, suppressed: 2 }]]);
      vi.setSystemTime(1_000_000);
      expect(await check()).toEqual(first);
      expect(logMocks.warn.mock.calls.slice(2)).toEqual([[message, { command: 'rev-parse', exitCode: 128 }]]);
    });

    it('keeps a different command or exit code visible while another failure repeats', () => {
      for (let round = 0; round < 3; round++) {
        logRepositoryCheckFailure(failure(128));
        logRepositoryCheckFailure(failure(128, 'worktree'));
        logRepositoryCheckFailure(failure(1));
      }
      expect(logMocks.warn.mock.calls).toEqual([
        [message, { command: 'rev-parse', exitCode: 128 }],
        [message, { command: 'worktree', exitCode: 128 }],
        [message, { command: 'rev-parse', exitCode: 1 }],
      ]);
    });

    it('logs the first failure again after the data owner changes', () => {
      const client = {} as Parameters<typeof setCurrentDbClient>[0];
      logRepositoryCheckFailure(failure(128));
      logRepositoryCheckFailure(failure(128));
      setCurrentDbClient(client, 'synthetic-owner');
      try {
        logRepositoryCheckFailure(failure(128));
        logRepositoryCheckFailure(failure(128));
      } finally {
        clearCurrentDbClient(client);
      }
      expect(logMocks.warn.mock.calls).toEqual(Array(2).fill([message, { command: 'rev-parse', exitCode: 128 }]));
    });

    it('remembers only the most recent kinds of failure', () => {
      for (let exitCode = 1; exitCode <= 17; exitCode++) logRepositoryCheckFailure(failure(exitCode));
      logMocks.warn.mockClear();
      logRepositoryCheckFailure(failure(17));
      logRepositoryCheckFailure(failure(2));
      expect(logMocks.warn).not.toHaveBeenCalled();
      logRepositoryCheckFailure(failure(1));
      expect(logMocks.warn.mock.calls).toEqual([[message, { command: 'rev-parse', exitCode: 1 }]]);
    });
  });

  it('reads the system volume snapshot without spawning worktree probes', async () => {
    worktreeProbeMetrics.reset();
    const { repo } = makeFixtureRepo();
    const snapshot = await withWorktreeProbeEntry('candidates', () => readWorktreeDiskSnapshot(repo));
    expect(snapshot.items).toEqual([]);
    expect(snapshot.diskTotalBytes).toBeGreaterThan(0);
    expect(worktreeProbeMetrics.snapshot()).toEqual([]);
  });

  it('reads main and default branches from a disk snapshot when the repository path goes through a symlink', async () => {
    const { repo } = makeFixtureRepo();
    const gitDir = path.join(repo, '.git');
    fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true });
    fs.mkdirSync(path.join(gitDir, 'refs', 'remotes', 'origin'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature/demo\n');
    fs.writeFileSync(path.join(gitDir, 'refs', 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/main\n');
    fs.writeFileSync(path.join(gitDir, 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`);
    const link = path.join(root, `repo-link-${++seq}`);
    fs.symlinkSync(repo, link, process.platform === 'win32' ? 'junction' : 'dir');

    const snapshot = await readWorktreeDiskSnapshot(link);
    expect(snapshot.mainBranch).toBe('feature/demo');
    expect(snapshot.defaultBranch).toBe('main');

    const repoWithSymlinkGit = path.join(root, `repo-git-link-${++seq}`);
    fs.mkdirSync(repoWithSymlinkGit, { recursive: true });
    fs.symlinkSync(gitDir, path.join(repoWithSymlinkGit, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
    const rejected = await readWorktreeDiskSnapshot(repoWithSymlinkGit);
    expect(rejected.mainBranch).toBeUndefined();
    expect(rejected.defaultBranch).toBeUndefined();
  });

  it('keeps a vanished managed checkout safe without treating a file as a checkout', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const missing = path.join(managedRoot, 'missing');
    const nonDirectory = path.join(managedRoot, 'file');
    fs.writeFileSync(nonDirectory, 'not a checkout');
    const worktrees = [porcelainEntry(repo, 'main'), porcelainEntry(missing, 'cindy/missing'), porcelainEntry(nonDirectory, 'cindy/file')].join('');
    const result = await listWorktreeCleanupCandidates(repo, {
      gitExec: async (args) => ({ stdout: args[0] === 'worktree' ? worktrees : '', stderr: '' }),
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
    });
    expect(result.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: missing, category: 'safe' }),
      expect.objectContaining({ path: nonDirectory, category: 'caution' }),
    ]));
    expect(result.usesMultibox).toBeUndefined();

    const multiboxResult = await listWorktreeCleanupCandidates(repo, {
      gitExec: async (args) => ({ stdout: args[0] === 'worktree' ? worktrees : '', stderr: '' }),
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
      usesMultibox: true,
    });
    expect(multiboxResult.usesMultibox).toBe(true);
  });
  it.each(['removed', 'refused', 'rebound'] as const)('cleans aliased registry records only after successful removal: %s', async (outcome) => {
    const { repo, managedRoot } = makeFixtureRepo();
    const target = path.join(managedRoot, 'target');
    const unrelated = path.join(managedRoot, 'unrelated');
    fs.mkdirSync(target);
    fs.mkdirSync(unrelated);
    const alias = path.join(root, `registry-alias-${++seq}`, '.cindy-worktrees', 'target');
    const meta = (sessionId: string, p: string): WorktreeMeta => ({
      sessionId, path: p, baseRepo: repo, name: sessionId, branch: 'cindy/target',
      sourceBranch: 'main', createdAt: '2026-12-01T00:00:00.000Z',
    });
    let records = { aliased: meta('aliased', alias), physical: meta('physical', target), other: meta('other', unrelated) };
    worktreeStore._setStoreForTests({
      get: () => structuredClone(records),
      set: (_key, value) => { records = value as typeof records; },
    });
    const porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(alias, 'cindy/target')].join('');
    const exec: NonNullable<IdleCleanupDeps['gitExec']> = async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'remove') {
        expect(worktreeStore.get('aliased')?.path).toBe(alias);
        if (outcome === 'refused') throw new Error('Git refused removal');
        fs.rmdirSync(target);
        if (outcome === 'rebound') records.aliased = meta('aliased', unrelated);
      }
      return { stdout: '', stderr: '' };
    };
    const result = await cleanupIdleWorktrees({ baseRepo: repo, paths: [target] }, {
      gitExec: exec,
      realpath: async (p) => {
        if (p !== alias) return p;
        if (fs.existsSync(target)) return target;
        throw new Error('alias leaf no longer exists');
      },
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
      estimateDiskBytes: async () => null,
      withLock: async (_p, fn) => fn(),
    });
    expect(result.removedCount).toBe(outcome === 'refused' ? 0 : 1);
    expect(worktreeStore.get('aliased')?.path ?? null).toBe(outcome === 'removed' ? null : outcome === 'refused' ? alias : unrelated);
    expect(worktreeStore.get('physical')?.path ?? null).toBe(outcome === 'refused' ? target : null);
    expect(worktreeStore.get('other')?.path).toBe(unrelated);
  });

  it.each([false, true])('rechecks physical targets registered through an alias (dirty after scan: %s)', async (dirtyAfterScan) => {
    const { repo, managedRoot } = makeFixtureRepo();
    const target = path.join(managedRoot, 'target');
    const unrelated = path.join(managedRoot, 'unrelated');
    fs.mkdirSync(target);
    fs.mkdirSync(unrelated);
    const alias = path.join(root, `alias-${++seq}`, '.cindy-worktrees', 'target');
    const porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(alias, 'cindy/target'), porcelainEntry(unrelated, 'cindy/unrelated')].join('');
    let underLock = false;
    const removed: string[] = [];
    const exec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args, cwd) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status' && cwd === target && underLock && dirtyAfterScan) {
        return { stdout: '?? local-notes.txt\0', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') removed.push(args[2]);
      return { stdout: '', stderr: '' };
    });
    const deps: IdleCleanupDeps = {
      gitExec: exec,
      realpath: async (p) => p === alias ? target : p,
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
      estimateDiskBytes: async () => ({ bytes: 10, approximate: false }),
      withLock: async (p, fn) => {
        expect(p).toBe(target);
        underLock = true;
        return fn();
      },
    };
    const scan = await listWorktreeCleanupCandidates(repo, deps);
    expect(scan.items.find((item) => item.path === target)?.category).toBe('safe');
    exec.mockClear();
    const result = await cleanupIdleWorktrees({ baseRepo: repo, paths: [target] }, deps);
    expect(result.removedCount).toBe(dirtyAfterScan ? 0 : 1);
    expect(result.results[0]).toMatchObject(dirtyAfterScan
      ? { path: target, ok: false, skippedReason: 'dirty' }
      : { path: target, ok: true });
    expect(removed).toEqual(dirtyAfterScan ? [] : [target]);
    expect(exec.mock.calls.some(([, cwd]) => cwd === unrelated)).toBe(false);
  });

  it('classifies managed and external worktrees accurately into safe, caution, and protected tiers', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const safeWt = path.join(managedRoot, 'safe-merged');
    const unpushedWt = path.join(managedRoot, 'unpushed-task');
    const dirtyWt = path.join(managedRoot, 'dirty-task');
    const activeWt = path.join(managedRoot, 'active-task');
    const keepWt = path.join(managedRoot, 'kept-task');
    const externalWt = path.join(root, `external-${++seq}`);

    for (const dir of [safeWt, unpushedWt, dirtyWt, activeWt, keepWt, externalWt]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const porcelain = [
      porcelainEntry(repo, 'main'),
      porcelainEntry(safeWt, 'cindy/safe-merged'),
      porcelainEntry(unpushedWt, 'cindy/unpushed-task'),
      porcelainEntry(dirtyWt, 'cindy/dirty-task'),
      porcelainEntry(activeWt, 'cindy/active-task'),
      porcelainEntry(keepWt, 'cindy/kept-task'),
      porcelainEntry(externalWt, 'feat/ext'),
    ].join('');

    const nowMs = Date.UTC(2026, 11, 3, 12, 0, 0);
    const oldCommitEpoch = Math.floor((nowMs - 20 * 24 * 60 * 60 * 1000) / 1000);

    const gitExecMock = vi.fn(async (args: readonly string[], cwd?: string) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') {
        if (cwd === dirtyWt) return { stdout: ' M dirty.ts\0?? extra.ts\0', stderr: '' };
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        if (cwd === safeWt) return { stdout: '', stderr: '' };
        throw new Error('not ancestor');
      }
      if (args[0] === 'rev-list') {
        if (cwd === unpushedWt) return { stdout: '2\n', stderr: '' };
        return { stdout: '0\n', stderr: '' };
      }
      if (args[0] === 'log') {
        return { stdout: `${oldCommitEpoch}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const deps: IdleCleanupDeps = {
      gitExec: gitExecMock as unknown as IdleCleanupDeps['gitExec'],
      readActiveSessionPaths: async () => [{ path: activeWt, running: true }],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: (p) => p === keepWt,
      estimateDiskBytes: async () => ({ bytes: 100 * 1024 * 1024, approximate: false }),
      readDefaultRef: async () => 'refs/remotes/origin/main',
      now: () => nowMs,
      isMacOs: false,
    };

    const res = await listWorktreeCleanupCandidates(repo, deps);
    const byPath = new Map(res.items.map((item) => [item.path, item]));

    expect(byPath.get(safeWt)).toMatchObject({
      managed: true,
      category: 'safe',
      merged: true,
      dirtyFiles: 0,
      unpushedCommits: 0,
    });
    expect(byPath.get(unpushedWt)).toMatchObject({
      managed: true,
      category: 'caution',
      unpushedCommits: 2,
    });
    expect(byPath.get(dirtyWt)).toMatchObject({
      managed: true,
      category: 'caution',
      dirtyFiles: 2,
    });
    expect(byPath.get(externalWt)).toMatchObject({
      managed: false,
      category: 'caution',
    });
    expect(byPath.get(activeWt)).toMatchObject({
      managed: true,
      category: 'protected',
      protectedReason: 'running-session',
    });
    expect(byPath.get(keepWt)).toMatchObject({
      managed: true,
      category: 'protected',
      protectedReason: 'keep-sentinel',
    });
    expect(res.safeReclaimableBytes).toBe(100 * 1024 * 1024);
  });

  it('enforces fail-closed cleanup gates: refuses dirty, active, keep, external, and symlink escapes; snapshots unpushed only on opt-in', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const safeWt = path.join(managedRoot, 'safe-one');
    const unpushedWt = path.join(managedRoot, 'unpushed-one');
    const dirtyWt = path.join(managedRoot, 'dirty-one');
    const activeWt = path.join(managedRoot, 'active-one');
    const keepWt = path.join(managedRoot, 'keep-one');
    const externalWt = path.join(root, `External-Worktree-${++seq}`);
    const symlinkTarget = path.join(root, `symlink-target-${++seq}`);
    const symlinkWt = path.join(managedRoot, 'symlink-escape');

    for (const dir of [safeWt, unpushedWt, dirtyWt, activeWt, keepWt, externalWt, symlinkTarget]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.symlinkSync(symlinkTarget, symlinkWt, 'junction');

    const porcelain = [
      porcelainEntry(repo, 'main'),
      porcelainEntry(safeWt, 'cindy/safe-one'),
      porcelainEntry(unpushedWt, 'cindy/unpushed-one'),
      porcelainEntry(dirtyWt, 'cindy/dirty-one'),
      porcelainEntry(activeWt, 'cindy/active-one'),
      porcelainEntry(keepWt, 'cindy/keep-one'),
      porcelainEntry(externalWt, 'feat/ext'),
      porcelainEntry(symlinkWt, 'cindy/symlink-escape'),
    ].join('');

    const removedPaths: string[] = [];
    const deletedBranches: string[] = [];
    const snapshots: Array<{ wtPath: string; ref: string }> = [];

    const gitExecMock = vi.fn(async (args: readonly string[], cwd?: string) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') {
        if (cwd === dirtyWt) return { stdout: ' M file.ts\0', stderr: '' };
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        if (cwd === safeWt) return { stdout: '', stderr: '' };
        throw new Error('not merged');
      }
      if (args[0] === 'rev-list') {
        if (cwd === unpushedWt) return { stdout: '1\n', stderr: '' };
        return { stdout: '0\n', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removedPaths.push(args[args.length - 1]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '-d') {
        deletedBranches.push(args[2]);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const deps: IdleCleanupDeps = {
      gitExec: gitExecMock as unknown as IdleCleanupDeps['gitExec'],
      readActiveSessionPaths: async () => [{ path: activeWt, running: false }],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: (p) => p === keepWt,
      estimateDiskBytes: async () => ({ bytes: 50 * 1024 * 1024, approximate: false }),
      readDefaultRef: async () => 'refs/remotes/origin/main',
      captureRecoverySnapshot: async (wtPath, ref) => {
        snapshots.push({ wtPath, ref });
      },
      withLock: async (_wt, fn) => fn(),
      isMacOs: false,
    };

    const res1 = await cleanupIdleWorktrees(
      {
        baseRepo: repo,
        paths: [safeWt, unpushedWt, dirtyWt, activeWt, keepWt, externalWt, symlinkWt],
        allowUnpushed: false,
        deleteMergedBranches: true,
      },
      deps,
    );
    const r1 = new Map(res1.results.map((item) => [item.path, item]));
    expect(res1.removedCount).toBe(1);
    expect(r1.get(safeWt)).toMatchObject({ ok: true, branchDeleted: true });
    expect(r1.get(unpushedWt)).toMatchObject({ ok: false, skippedReason: 'unpushed' });
    expect(r1.get(dirtyWt)).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(r1.get(activeWt)).toMatchObject({ ok: false, skippedReason: 'active-session' });
    expect(r1.get(keepWt)).toMatchObject({ ok: false, skippedReason: 'keep-sentinel' });
    expect(r1.get(externalWt)).toMatchObject({ ok: false, skippedReason: 'not-managed' });
    expect(r1.get(symlinkWt) ?? r1.get(symlinkTarget)).toMatchObject({
      ok: false,
      skippedReason: 'not-managed',
    });
    expect(removedPaths).toEqual([safeWt]);
    expect(deletedBranches).toEqual(['cindy/safe-one']);
    expect(snapshots).toEqual([]);

    const res2 = await cleanupIdleWorktrees(
      {
        baseRepo: repo,
        paths: [unpushedWt],
        allowUnpushed: true,
        deleteMergedBranches: true,
      },
      deps,
    );
    expect(res2.removedCount).toBe(1);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].wtPath).toBe(unpushedWt);
    expect(snapshots[0].ref).toMatch(/^refs\/cindy\/worktree-recovery\/direct-cleanup\//);
    expect(removedPaths).toEqual([safeWt, unpushedWt]);
    expect(deletedBranches).toEqual(['cindy/safe-one']);
  });
});

describe('auto-cleanup policy & background sweep', () => {
  it('rejects policy reads and writes when the Desktop store is not bound', () => {
    _setWorktreeAutoCleanupPolicyStoreForTest(null);
    expect(() => getWorktreeAutoCleanupPolicy()).toThrow('Worktree auto-cleanup policy store is not configured');
    expect(() => setWorktreeAutoCleanupPolicy({ enabled: true })).toThrow('Worktree auto-cleanup policy store is not configured');
  });

  it.each(['spawn ENOENT during discovery', 'directory disappears after scanning'] as const)(
    'continues to the next repository after %s',
    async (failure) => {
      const first = makeFixtureRepo();
      const second = makeFixtureRepo();
      const firstWorktree = path.join(first.managedRoot, 'first');
      const secondWorktree = path.join(second.managedRoot, 'second');
      const old = new Date(Date.UTC(2026, 10, 1));
      for (const worktree of [firstWorktree, secondWorktree]) {
        fs.mkdirSync(worktree);
        fs.utimesSync(worktree, old, old);
      }
      setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 7 });
      const removed: string[] = [];
      const spawnError = new GitExecError({
        args: ['rev-parse'],
        exitCode: null,
        stdout: '',
        stderr: '',
        cause: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT', syscall: 'spawn' }),
      });
      let firstRepoMoved = false;
      const gitExecMock = vi.fn(async (args: readonly string[], cwd?: string) => {
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
          if (cwd === first.repo && failure === 'spawn ENOENT during discovery') throw spawnError;
          return { stdout: path.join(cwd!, '.git'), stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          if (cwd === second.repo && failure === 'directory disappears after scanning' && !firstRepoMoved) {
            fs.renameSync(first.repo, path.join(root, path.basename(first.repo) + '-moved'));
            firstRepoMoved = true;
          }
          const worktree = cwd === first.repo ? firstWorktree : secondWorktree;
          return { stdout: porcelainEntry(cwd!, 'main') + porcelainEntry(worktree, 'cindy/idle'), stderr: '' };
        }
        if (args[0] === 'reflog') return { stdout: 'HEAD@{' + old.getTime() / 1000 + '}', stderr: '' };
        if (args[0] === 'worktree' && args[1] === 'remove') removed.push(args[args.length - 1]);
        return { stdout: '', stderr: '' };
      });

      const originalPath = process.env.PATH;
      try {
        process.env.PATH = root;
        const sweep = await runIdleWorktreeAutoCleanupIfEnabled({
          gitExec: gitExecMock,
          listKnownBaseRepos: async () => [first.repo, second.repo],
          readActiveSessionPaths: async () => [],
          listFailedRecyclePaths: async () => [],
          listKeptRecyclePaths: async () => [],
          hasKeepSentinel: () => false,
          estimateDiskBytes: async () => ({ bytes: 0, approximate: false }),
          readDefaultRef: async () => 'refs/heads/main',
          withLock: async (_worktreePath, fn) => fn(),
          now: () => Date.UTC(2026, 11, 3),
        });
        expect(sweep).toBe(1);
        expect(removed).toEqual([secondWorktree]);
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    },
  );

  it('stores override-only policy (default OFF / 14d) and only sweeps safe worktrees older than idleDays', async () => {
    const mockStore = makeMemoryPolicyStore();
    _setWorktreeAutoCleanupPolicyStoreForTest(mockStore);

    expect(getWorktreeAutoCleanupPolicy()).toEqual({
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false,
    });
    expect(mockStore._dump()).toEqual({});

    const listRepos = vi.fn(async () => ['/never-called']);
    const disabledSweep = await runIdleWorktreeAutoCleanupIfEnabled({ listKnownBaseRepos: listRepos });
    expect(disabledSweep).toBe(0);
    expect(listRepos).not.toHaveBeenCalled();

    const updated = setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 7 });
    expect(updated).toEqual({
      enabled: true,
      idleDays: 7,
      deleteMergedBranches: true,
      customized: true,
    });

    const { repo, managedRoot } = makeFixtureRepo();
    const oldSafe = path.join(managedRoot, 'old-safe');
    const recentSafe = path.join(managedRoot, 'recent-safe');
    const oldMasked = path.join(managedRoot, 'old-masked');
    const recentlyReset = path.join(managedRoot, 'recently-reset');
    const resetDuringCleanup = path.join(managedRoot, 'reset-during-cleanup');
    const noReflog = path.join(managedRoot, 'no-reflog');
    fs.mkdirSync(oldSafe, { recursive: true });
    fs.mkdirSync(recentSafe, { recursive: true });
    fs.mkdirSync(oldMasked, { recursive: true });
    fs.writeFileSync(path.join(oldMasked, 'notes.txt'), 'masked local edits');

    const nowMs = Date.UTC(2026, 11, 3, 12, 0, 0);
    const tenDaysAgo = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
    const twoDaysAgo = new Date(nowMs - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldSafe, tenDaysAgo, tenDaysAgo);
    fs.utimesSync(recentSafe, twoDaysAgo, twoDaysAgo);
    fs.utimesSync(oldMasked, tenDaysAgo, tenDaysAgo);
    for (const dir of [recentlyReset, resetDuringCleanup, noReflog]) {
      fs.mkdirSync(dir);
      const gitLink = path.join(dir, '.git');
      fs.writeFileSync(gitLink, 'gitdir: fixture\n');
      fs.utimesSync(gitLink, tenDaysAgo, tenDaysAgo);
      fs.utimesSync(dir, tenDaysAgo, tenDaysAgo);
    }

    const oldSafeAlias = path.join(root, `auto-alias-${++seq}`, '.cindy-worktrees', 'old-safe');
    const porcelain = [
      porcelainEntry(repo, 'main'),
      porcelainEntry(oldSafeAlias, 'cindy/old-safe'),
      porcelainEntry(recentSafe, 'cindy/recent-safe'),
      porcelainEntry(oldMasked, 'cindy/old-masked'),
      porcelainEntry(recentlyReset, 'cindy/recently-reset'),
      porcelainEntry(resetDuringCleanup, 'cindy/reset-during-cleanup'),
      porcelainEntry(noReflog, 'cindy/no-reflog'),
    ].join('');

    const removed: string[] = [];
    let cleanupStatusReads = 0;
    let cleaningUnderLock = false;
    const gitExecMock = vi.fn(async (args: readonly string[], cwd?: string) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') {
        if (cwd === resetDuringCleanup && cleaningUnderLock) cleanupStatusReads++;
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'reflog') {
        if (cwd === noReflog) return { stdout: '', stderr: '' };
        const recent = cwd === recentlyReset || (cwd === resetDuringCleanup && cleanupStatusReads >= 2);
        const epoch = (recent ? twoDaysAgo : tenDaysAgo).getTime() / 1000;
        return { stdout: 'HEAD@{' + epoch + '}', stderr: '' };
      }
      if (args[0] === 'ls-files' && cwd === oldMasked) return { stdout: 'h notes.txt\0', stderr: '' };
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return { stdout: '', stderr: '' };
      if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
      if (args[0] === 'log') {
        const epoch = Math.floor((cwd === recentSafe ? twoDaysAgo : tenDaysAgo).getTime() / 1000);
        return { stdout: `${epoch}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removed.push(args[args.length - 1]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '-d') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const sweep = await runIdleWorktreeAutoCleanupIfEnabled({
      gitExec: gitExecMock as unknown as IdleCleanupDeps['gitExec'],
      realpath: async (p) => p === oldSafeAlias ? oldSafe : p,
      listKnownBaseRepos: async () => [repo],
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 42 * 1024 * 1024, approximate: false }),
      readDefaultRef: async () => 'refs/remotes/origin/main',
      withLock: async (_worktreePath, fn) => {
        cleaningUnderLock = true;
        try {
          return await fn();
        } finally {
          cleaningUnderLock = false;
        }
      },
      now: () => nowMs,
      isMacOs: false,
    });

    expect(sweep).toBe(1);
    expect(removed).toEqual([oldSafe]);
  });

  it('protects git-locked worktrees, active git operations, fails closed on null liveSessionKeys, and isolates lock-busy errors', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const lockedWt = path.join(managedRoot, 'locked-wt');
    const rebaseWt = path.join(managedRoot, 'rebase-wt');
    const busyWt = path.join(managedRoot, 'Busy-Worktree');
    const okWt = path.join(managedRoot, 'ok-wt');
    for (const dir of [lockedWt, rebaseWt, busyWt, okWt]) fs.mkdirSync(dir, { recursive: true });

    const porcelain = [
      porcelainEntry(repo, 'main'),
      `worktree ${lockedWt}\0HEAD aaaa\0branch refs/heads/cindy/locked-wt\0locked\0\0`,
      porcelainEntry(rebaseWt, 'cindy/rebase-wt'),
      porcelainEntry(busyWt, 'cindy/busy-wt'),
      porcelainEntry(okWt, 'cindy/ok-wt'),
    ].join('');

    const removed: string[] = [];
    const gitExecMock = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') return { stdout: '', stderr: '' };
      if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removed.push(args[args.length - 1]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'branch' && args[1] === '-d') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    });

    const failClosed = await listWorktreeCleanupCandidates(repo, {
      gitExec: gitExecMock as unknown as IdleCleanupDeps['gitExec'],
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => null,
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 10, approximate: false }),
      readDefaultRef: async () => 'refs/remotes/origin/main',
    });
    expect(failClosed.items.every((i) => i.category === 'protected')).toBe(true);

    const deps: IdleCleanupDeps = {
      gitExec: gitExecMock as unknown as IdleCleanupDeps['gitExec'],
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set<string>(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      hasActiveGitOperation: async (p) => p === rebaseWt,
      estimateDiskBytes: async () => ({ bytes: 10, approximate: false }),
      readDefaultRef: async () => 'refs/remotes/origin/main',
      withLock: async (p, fn) => {
        if (p === busyWt) throw new Error('worktree resource is busy');
        return fn();
      },
      withLegacyGuard: (fn) => fn(() => true),
    };

    const res = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [lockedWt, rebaseWt, busyWt, okWt, okWt], allowUnpushed: false },
      deps,
    );
    const byPath = new Map(res.results.map((r) => [r.path, r]));
    expect(byPath.get(lockedWt)).toMatchObject({ ok: false, skippedReason: 'locked' });
    expect(byPath.get(rebaseWt)).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(byPath.get(busyWt)).toMatchObject({ ok: false, skippedReason: 'busy' });
    expect(byPath.get(okWt)).toMatchObject({ ok: true });
    expect(res.results).toHaveLength(4);
    expect(removed).toEqual([okWt]);
  });

  it.each([{ enabled: false }, { idleDays: 30 as const }])('honors a policy change during the same repository batch: %j', async patch => {
    _setWorktreeAutoCleanupPolicyStoreForTest(makeMemoryPolicyStore());
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 7 });
    const { repo, managedRoot } = makeFixtureRepo();
    const first = path.join(managedRoot, 'first');
    const second = path.join(managedRoot, 'second');
    const now = Date.UTC(2026, 11, 3);
    const lastActivity = new Date(now - 10 * 86_400_000);
    for (const dir of [first, second]) {
      fs.mkdirSync(dir);
      fs.utimesSync(dir, lastActivity, lastActivity);
    }
    const porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(first, 'cindy/first'), porcelainEntry(second, 'cindy/second')].join('');
    const removed: string[] = [];
    const deletedBranches: string[] = [];
    const exec: NonNullable<IdleCleanupDeps['gitExec']> = async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'reflog') return { stdout: 'HEAD@{' + lastActivity.getTime() / 1000 + '}', stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removed.push(args[2]);
        setWorktreeAutoCleanupPolicy(patch);
      }
      if (args[0] === 'branch' && args[1] === '-d') deletedBranches.push(args[2]);
      return { stdout: '', stderr: '' };
    };
    const count = await runIdleWorktreeAutoCleanupIfEnabled({
      gitExec: exec,
      listKnownBaseRepos: async () => [repo],
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      estimateDiskBytes: async () => null,
      readDefaultRef: async () => 'refs/heads/main',
      withLock: async (_path, fn) => fn(),
      now: () => now,
    });
    expect(count).toBe(1);
    expect(removed).toEqual([first]);
    expect(deletedBranches).toEqual([]);
  });

  it.each([
    { label: 'assume-unchanged', listing: 'h notes.txt\0', firstProbeClean: false, present: true, protected: true },
    { label: 'skip-worktree added before removal', listing: 'S notes.txt\0', firstProbeClean: true, present: true, protected: true },
    { label: 'absent sparse entry', listing: 'S notes.txt\0', firstProbeClean: false, present: false, protected: false },
    { label: 'unreadable index', listing: null, firstProbeClean: false, present: true, protected: true },
  ])('does not mistake $label for a clean checkout', async ({ listing, firstProbeClean, present, protected: preserve }) => {
    const { repo, managedRoot } = makeFixtureRepo();
    const target = path.join(managedRoot, 'target');
    const notes = path.join(target, 'notes.txt');
    fs.mkdirSync(target);
    if (present) fs.writeFileSync(notes, 'local edits');
    const porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(target, 'cindy/target')].join('');
    const remove = vi.fn();
    let indexReads = 0;
    const exec: NonNullable<IdleCleanupDeps['gitExec']> = async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'ls-files') {
        if (listing === null) throw new Error('cannot read index');
        const clean = firstProbeClean && indexReads++ === 0;
        return { stdout: clean ? 'H notes.txt\0' : listing, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') remove();
      return { stdout: '', stderr: '' };
    };
    const result = await cleanupIdleWorktrees({ baseRepo: repo, paths: [target] }, {
      gitExec: exec,
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
      estimateDiskBytes: async () => null,
      withLock: async (_path, fn) => fn(),
    });
    expect(result.removedCount).toBe(preserve ? 0 : 1);
    expect(remove).toHaveBeenCalledTimes(preserve ? 0 : 1);
    if (preserve) expect(result.results[0]?.skippedReason).toBe('dirty');
  });

  it('preserves a directory when Git refuses removal and does not probe non-target worktrees', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const target = path.join(managedRoot, 'target');
    const unrelated = path.join(managedRoot, 'unrelated');
    for (const dir of [target, unrelated]) fs.mkdirSync(dir);
    const porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(target, 'cindy/target'), porcelainEntry(unrelated, 'cindy/unrelated')].join('');
    const exec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'remove') throw new Error('worktree is locked');
      return { stdout: '', stderr: '' };
    });
    const estimateDiskBytes = vi.fn(async () => ({ bytes: 10, approximate: false }));
    const result = await cleanupIdleWorktrees({ baseRepo: repo, paths: [target] }, {
      gitExec: exec,
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
      estimateDiskBytes,
      withLock: async (_path, fn) => fn(),
    });
    expect(result.results).toEqual([expect.objectContaining({ path: target, ok: false })]);
    expect(fs.existsSync(target)).toBe(true);
    expect(exec.mock.calls.some(([, cwd]) => cwd === unrelated)).toBe(false);
    expect(estimateDiskBytes).toHaveBeenCalledExactlyOnceWith(target);
  });

  it('skips missing/non-git repos with zero ENOENTs, shares snapshot once, passes GIT_LISTING_MAX_BUFFER, and bounds concurrency & probing', async () => {
    const repoA = makeFixtureRepo();
    const repoB = makeFixtureRepo();
    const bareRepo = path.join(root, `bare-repo-${++seq}.git`);
    const bareManagedRoot = path.join(bareRepo, '.cindy-worktrees');
    fs.mkdirSync(bareManagedRoot, { recursive: true });
    const missingDir = path.join(root, `missing-repo-${++seq}`);
    const plainFile = path.join(root, `not-a-dir-${++seq}.txt`);
    const nonGitDir = path.join(root, `non-git-${++seq}`);
    fs.writeFileSync(plainFile, 'x');
    fs.mkdirSync(nonGitDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 6, 12, 0, 0);
    const oldDate = new Date(nowMs - 20 * 24 * 60 * 60 * 1000);
    const recentDate = new Date(nowMs - 1 * 24 * 60 * 60 * 1000);

    const makeWt = (parent: string, name: string, mtime: Date) => {
      const dir = path.join(parent, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.utimesSync(dir, mtime, mtime);
      return dir;
    };

    const aProtected = makeWt(repoA.managedRoot, 'active-a', oldDate);
    const aLocked = makeWt(repoA.managedRoot, 'locked-a', oldDate);
    const aUnmanaged = makeWt(root, `ext-a-${++seq}`, oldDate);
    const aRecent = makeWt(repoA.managedRoot, 'recent-a', recentDate);
    const aOldSafe1 = makeWt(repoA.managedRoot, 'old-safe-a1', oldDate);
    const aOldSafe2 = makeWt(repoA.managedRoot, 'old-safe-a2', oldDate);

    const bProtected = makeWt(repoB.managedRoot, 'active-b', oldDate);
    const bOldSafe1 = makeWt(repoB.managedRoot, 'old-safe-b1', oldDate);
    const bOldSafe2 = makeWt(repoB.managedRoot, 'old-safe-b2', oldDate);
    const bOldSafe3 = makeWt(repoB.managedRoot, 'old-safe-b3', oldDate);
    const bareOldSafe = makeWt(bareManagedRoot, 'old-safe-bare', oldDate);

    const porcelainByRepo = new Map<string, string>([
      [
        repoA.repo,
        [
          porcelainEntry(repoA.repo, 'main'),
          porcelainEntry(aProtected, 'cindy/active-a'),
          `worktree ${aLocked}\0HEAD aaaa\0branch refs/heads/cindy/locked-a\0locked\0\0`,
          porcelainEntry(aUnmanaged, 'feat/ext-a'),
          porcelainEntry(aRecent, 'cindy/recent-a'),
          porcelainEntry(aOldSafe1, 'cindy/old-safe-a1'),
          porcelainEntry(aOldSafe2, 'cindy/old-safe-a2'),
        ].join(''),
      ],
      [
        repoB.repo,
        [
          porcelainEntry(repoB.repo, 'main'),
          porcelainEntry(bProtected, 'cindy/active-b'),
          porcelainEntry(bOldSafe1, 'cindy/old-safe-b1'),
          porcelainEntry(bOldSafe2, 'cindy/old-safe-b2'),
          porcelainEntry(bOldSafe3, 'cindy/old-safe-b3'),
        ].join(''),
      ],
      [
        bareRepo,
        [
          `worktree ${bareRepo}\0bare\0\0`,
          porcelainEntry(bareOldSafe, 'cindy/old-safe-bare'),
        ].join(''),
      ],
    ]);

    let activeGitCalls = 0;
    let peakGitConcurrency = 0;
    const lsFilesMaxBuffers: Array<number | undefined> = [];

    const gitExecMock = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args, cwd, opts) => {
      activeGitCalls += 1;
      peakGitConcurrency = Math.max(peakGitConcurrency, activeGitCalls);
      try {
        await Promise.resolve();
        await Promise.resolve();
        if (cwd === nonGitDir) {
          throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' });
        }
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir') && cwd) {
          if (cwd === bareRepo) return { stdout: `${bareRepo}\n`, stderr: '' };
          return { stdout: `${path.join(cwd, '.git')}\n`, stderr: '' };
        }
        if (args[0] === 'rev-parse' && args.includes('--show-toplevel') && cwd === bareRepo) {
          throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'fatal: this operation must be run in a work tree' });
        }
        if (args[0] === 'symbolic-ref' && args[1] === 'refs/remotes/origin/HEAD') {
          return { stdout: 'refs/remotes/origin/main\n', stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === '--verify') {
          return { stdout: 'deadbeef\n', stderr: '' };
        }
        if (args[0] === 'worktree' && args[1] === 'list' && cwd) {
          return { stdout: porcelainByRepo.get(cwd) ?? '', stderr: '' };
        }
        if (args[0] === 'ls-files' && args.includes('-v')) {
          lsFilesMaxBuffers.push(opts?.maxBuffer);
          return { stdout: 'H tracked.txt\0', stderr: '' };
        }
        if (args[0] === 'status') return { stdout: '', stderr: '' };
        if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
        if (args[0] === 'log') return { stdout: `${Math.floor(oldDate.getTime() / 1000)}\n`, stderr: '' };
        if (args[0] === 'reflog') return { stdout: `HEAD@{${Math.floor(oldDate.getTime() / 1000)}}`, stderr: '' };
        return { stdout: '', stderr: '' };
      } finally {
        activeGitCalls -= 1;
      }
    });

    const readActiveSessionPaths = vi.fn(async () => [
      { path: aProtected, running: true },
      { path: bProtected, running: false },
    ]);
    const loadLiveSessionKeys = vi.fn(async () => new Set<string>());
    const listFailedRecyclePaths = vi.fn(async () => []);
    const listKeptRecyclePaths = vi.fn(async () => []);
    const estimateDiskBytes = vi.fn(async (_p: string) => ({ bytes: 1024, approximate: false }));

    const baseDeps: IdleCleanupDeps = {
      gitExec: gitExecMock,
      listKnownBaseRepos: async () => [missingDir, plainFile, nonGitDir, repoA.repo, repoB.repo, bareRepo],
      readActiveSessionPaths,
      loadLiveSessionKeys,
      listFailedRecyclePaths,
      listKeptRecyclePaths,
      hasKeepSentinel: () => false,
      estimateDiskBytes,
      withLock: async (_p, fn) => fn(),
      now: () => nowMs,
      isMacOs: false,
    };

    const overview = await listWorktreeStorageOverview(baseDeps);
    expect(overview.repos).toHaveLength(3);
    expect(overview.repos.map((r) => r.baseRepo)).toContain(bareRepo);
    expect(gitExecMock.mock.calls.some(([, cwd]) => cwd === missingDir || cwd === plainFile)).toBe(false);
    expect(gitExecMock.mock.calls.filter(([, cwd]) => cwd === nonGitDir)).toHaveLength(1);
    expect(gitExecMock.mock.calls.some(([, cwd]) => cwd === aProtected || cwd === aLocked || cwd === bProtected)).toBe(false);
    expect(gitExecMock.mock.calls.some(([, cwd]) => cwd === aUnmanaged)).toBe(false);
    expect(estimateDiskBytes.mock.calls.some(([p]) => p === aProtected || p === aLocked || p === bProtected)).toBe(false);
    expect(readActiveSessionPaths).toHaveBeenCalledTimes(1);
    expect(loadLiveSessionKeys).toHaveBeenCalledTimes(1);
    expect(listFailedRecyclePaths).toHaveBeenCalledTimes(1);
    expect(listKeptRecyclePaths).toHaveBeenCalledTimes(1);
    expect(lsFilesMaxBuffers.length).toBeGreaterThan(0);
    expect(lsFilesMaxBuffers.every((buf) => (buf ?? 0) >= GIT_LISTING_MAX_BUFFER)).toBe(true);
    expect(peakGitConcurrency).toBeLessThanOrEqual(4);

    gitExecMock.mockClear();
    estimateDiskBytes.mockClear();
    peakGitConcurrency = 0;
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 7 });

    const pending: WorktreeMeta = {
      sessionId: 'pending', path: aOldSafe2, baseRepo: repoA.repo, name: 'old-safe-a2',
      branch: 'cindy/old-safe-a2', sourceBranch: 'main', createdAt: oldDate.toISOString(), pendingCommit: 'a'.repeat(40),
    };
    worktreeStore._setStoreForTests({ get: () => ({ pending }), set() {} });
    const removedCount = await runIdleWorktreeAutoCleanupIfEnabled(baseDeps);
    expect(removedCount).toBe(5);
    expect(gitExecMock.mock.calls.some(([args]) => args[1] === 'remove' && args.includes(aOldSafe2))).toBe(false);
    expect(estimateDiskBytes).not.toHaveBeenCalled();
    expect(gitExecMock.mock.calls.some(([, cwd]) =>
      cwd === missingDir || cwd === plainFile || cwd === aProtected || cwd === aLocked
      || cwd === bProtected || cwd === aUnmanaged || cwd === aRecent,
    )).toBe(false);
    expect(peakGitConcurrency).toBeLessThanOrEqual(2);
  });

  it('includes volume disk space and multibox flag in cleanup candidate listings when provided', async () => {
    const { repo } = makeFixtureRepo();
    const res = await listWorktreeCleanupCandidates(repo, {
      primaryRepoResolved: true,
      gitExec: async (args) => ({ stdout: args[0] === 'worktree' ? porcelainEntry(repo, 'main') : '', stderr: '' }),
      usesMultibox: true,
      readDiskSpace: async () => ({ freeBytes: 12_000_000_000, totalBytes: 200_000_000_000 }),
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
    });
    expect(res.usesMultibox).toBe(true);
    expect(res.diskFreeBytes).toBe(12_000_000_000);
    expect(res.diskTotalBytes).toBe(200_000_000_000);
  });

  it('allows explicit force removal of dirty, locked, keep-sentinel, and registered external worktrees while blocking running sessions, main repo, and unregistered paths', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const dirtyWt = path.join(managedRoot, 'dirty-force');
    const lockedWt = path.join(managedRoot, 'locked-force');
    const keepWt = path.join(managedRoot, 'keep-force');
    const runningWt = path.join(managedRoot, 'running-force');
    const externalWt = path.join(root, `external-force-${++seq}`);
    const unregisteredDir = path.join(root, `unregistered-${++seq}`);

    for (const dir of [dirtyWt, lockedWt, keepWt, runningWt, externalWt, unregisteredDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const porcelain = [
      porcelainEntry(repo, 'main'),
      porcelainEntry(dirtyWt, 'cindy/dirty-force'),
      `worktree ${lockedWt}\0HEAD deadbeef\0branch refs/heads/cindy/locked-force\0locked\0\0`,
      porcelainEntry(keepWt, 'cindy/keep-force'),
      porcelainEntry(runningWt, 'cindy/running-force'),
      porcelainEntry(externalWt, 'perf/external-force'),
    ].join('');

    const removeCommands: string[][] = [];
    const snapshots: string[] = [];

    const gitExecMock = vi.fn(async (args: readonly string[], cwd?: string) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') {
        if (cwd === dirtyWt || cwd === externalWt) return { stdout: ' M file.ts\0', stderr: '' };
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') throw new Error('not merged');
      if (args[0] === 'rev-list') return { stdout: '1\n', stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removeCommands.push([...args]);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await cleanupIdleWorktrees(
      {
        baseRepo: repo,
        paths: [repo, unregisteredDir, runningWt, dirtyWt, lockedWt, keepWt, externalWt],
        allowUnpushed: true,
        force: true,
        deleteMergedBranches: false,
      },
      {
        gitExec: gitExecMock as unknown as IdleCleanupDeps['gitExec'],
        readActiveSessionPaths: async () => [{ path: runningWt, running: true }],
        loadLiveSessionKeys: async () => new Set(),
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        hasKeepSentinel: (p) => p === keepWt,
        estimateDiskBytes: async () => ({ bytes: 20 * 1024 * 1024, approximate: false }),
        readDefaultRef: async () => 'refs/remotes/origin/main',
        captureRecoverySnapshot: async (wtPath) => {
          snapshots.push(wtPath);
        },
        withLock: async (_wt, fn) => fn(),
        isMacOs: false,
      },
    );

    const byPath = new Map(result.results.map((item) => [item.path, item]));
    expect(result.removedCount).toBe(4);
    expect(byPath.get(repo)).toMatchObject({ ok: false, skippedReason: 'not-managed' });
    expect(byPath.get(unregisteredDir)).toMatchObject({ ok: false, skippedReason: 'missing' });
    expect(byPath.get(runningWt)).toMatchObject({ ok: false, skippedReason: 'active-session' });
    expect(byPath.get(dirtyWt)).toMatchObject({ ok: true });
    expect(byPath.get(lockedWt)).toMatchObject({ ok: true });
    expect(byPath.get(keepWt)).toMatchObject({ ok: true });
    expect(byPath.get(externalWt)).toMatchObject({ ok: true });
    expect(removeCommands).toEqual([
      ['worktree', 'remove', '--force', dirtyWt],
      ['worktree', 'remove', '--force', '--force', lockedWt],
      ['worktree', 'remove', '--force', keepWt],
      ['worktree', 'remove', '--force', externalWt],
    ]);
    expect(snapshots).toContain(dirtyWt);
    expect(snapshots).toContain(externalWt);
  });

  it('returns an empty candidate listing instead of throwing for non-git directories', async () => {
    const plainDir = path.join(root, `not-a-git-repo-${++seq}`);
    fs.mkdirSync(plainDir, { recursive: true });
    const res = await listWorktreeCleanupCandidates(plainDir, {
      gitExec: async (args) => {
        throw new GitExecError({
          args,
          exitCode: 128,
          stdout: '',
          stderr: 'fatal: not a git repository (or any of the parent directories): .git',
        });
      },
      isMacOs: false,
    });
    expect(res).toEqual({
      baseRepo: plainDir,
      items: [],
      totalIdleBytes: 0,
      safeReclaimableBytes: 0,
      isMacOs: false,
    });
  });

  it('avoids parent-repo dirty bleed for prunable failed-recycle residuals, requires recovery proof for non-force cleanup, and classifies file-locked and busy failures', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const residualDir = path.join(managedRoot, 'bold-edison');
    const nestedFile = path.join(residualDir, 'client', 'Plugins', 'HarkenEngineDev.dll');
    fs.mkdirSync(path.dirname(nestedFile), { recursive: true });
    fs.writeFileSync(nestedFile, 'dll-bytes');

    const prunablePorcelain = [
      porcelainEntry(repo, 'main'),
      `worktree ${residualDir}\0HEAD deadbeef\0branch refs/heads/cindy/bold-edison\0prunable gitdir file points to non-existent location\0\0`,
    ].join('');

    const gitCalls: Array<{ args: readonly string[]; cwd?: string }> = [];
    const exec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      gitCalls.push({ args, cwd });
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: prunablePorcelain, stderr: '' };
      }
      if (args[0] === 'status') {
        return { stdout: ' M parent-dirty-1\0 M parent-dirty-2\0', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        throw new Error('should not call git worktree remove on prunable residual');
      }
      return { stdout: '', stderr: '' };
    };

    const unverifiedListed = await listWorktreeCleanupCandidates(repo, {
      gitExec: exec,
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [residualDir],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
    });

    expect(unverifiedListed.items).toHaveLength(1);
    expect(unverifiedListed.items[0]).toMatchObject({
      path: residualDir,
      dirtyFiles: 0,
      unpushedCommits: 0,
      failedRecycle: true,
      category: 'caution',
    });
    expect(gitCalls.some((c) => c.args[0] === 'status')).toBe(false);

    const refusedWithoutRecoveryProof = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [residualDir] },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        listFailedRecyclePaths: async () => [residualDir],
        listKeptRecyclePaths: async () => [],
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async (_p, fn) => fn(),
      },
    );
    expect(refusedWithoutRecoveryProof.removedCount).toBe(0);
    expect(refusedWithoutRecoveryProof.results[0]).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(fs.existsSync(residualDir)).toBe(true);

    const verifiedResidual = async (wtPath: string) => ({
      covered: true,
      identity: await readDirectoryIdentity(wtPath),
    });

    const listed = await listWorktreeCleanupCandidates(repo, {
      gitExec: exec,
      readActiveSessionPaths: async () => [],
      listFailedRecyclePaths: async () => [residualDir],
      listKeptRecyclePaths: async () => [],
      verifyFailedRecycleResidual: verifiedResidual,
      readDefaultRef: async () => 'refs/heads/main',
    });
    expect(listed.items[0]).toMatchObject({
      path: residualDir,
      dirtyFiles: 0,
      unpushedCommits: 0,
      failedRecycle: true,
      category: 'safe',
    });

    const busyRes = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [residualDir] },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        listFailedRecyclePaths: async () => [residualDir],
        listKeptRecyclePaths: async () => [],
        verifyFailedRecycleResidual: verifiedResidual,
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async () => {
          throw new Error('worktree resource is busy');
        },
      },
    );
    expect(busyRes.removedCount).toBe(0);
    expect(busyRes.results[0]).toMatchObject({ ok: false, skippedReason: 'busy' });

    const rmSpy = vi.spyOn(fs.promises, 'rm').mockRejectedValue(
      Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }),
    );
    try {
      const lockedRes = await cleanupIdleWorktrees(
        { baseRepo: repo, paths: [residualDir] },
        {
          gitExec: exec,
          readActiveSessionPaths: async () => [],
          listFailedRecyclePaths: async () => [residualDir],
          listKeptRecyclePaths: async () => [],
          verifyFailedRecycleResidual: verifiedResidual,
          withLegacyGuard: async (fn) => fn(() => true),
          withLock: async (_p, fn) => fn(),
        },
      );
      expect(lockedRes.removedCount).toBe(0);
      expect(lockedRes.results[0]).toMatchObject({ ok: false, skippedReason: 'file-locked' });
      expect(rmSpy).toHaveBeenCalledTimes(3);
      for (const call of rmSpy.mock.calls) {
        expect(call[1]).toEqual({ recursive: true, force: true });
      }
    } finally {
      rmSpy.mockRestore();
    }

    gitCalls.length = 0;
    const cleaned = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [residualDir] },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        listFailedRecyclePaths: async () => [residualDir],
        listKeptRecyclePaths: async () => [],
        verifyFailedRecycleResidual: verifiedResidual,
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async (_p, fn) => fn(),
      },
    );
    expect(cleaned.removedCount).toBe(1);
    expect(cleaned.results[0]).toMatchObject({ ok: true });
    expect(fs.existsSync(residualDir)).toBe(false);
    expect(gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'prune')).toBe(true);
    expect(gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove')).toBe(false);
  });

  it('blocks force cleanup when a runtime lease or live running session is active or unverifiable, and captures recovery backup when force-removing a protected dirty worktree', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const leasedWt = path.join(managedRoot, 'leased-wt');
    const lockedDirtyWt = path.join(managedRoot, 'locked-dirty-wt');
    fs.mkdirSync(leasedWt, { recursive: true });
    fs.mkdirSync(lockedDirtyWt, { recursive: true });

    const porcelain = [
      porcelainEntry(repo, 'main'),
      porcelainEntry(leasedWt, 'cindy/leased-wt'),
      `worktree ${lockedDirtyWt}\0HEAD deadbeef\0branch refs/heads/cindy/locked-dirty-wt\0locked\0\0`,
    ].join('');

    const removedPaths: string[] = [];
    const exec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: porcelain, stderr: '' };
      }
      if (args[0] === 'status' && cwd === lockedDirtyWt) {
        return { stdout: ' M dirty.ts\0', stderr: '' };
      }
      if (args[0] === 'rev-list') {
        return { stdout: '0\n', stderr: '' };
      }
      if (args[0] === 'merge-base') {
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removedPaths.push(args[args.length - 1]);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const listedWithLease = await listWorktreeCleanupCandidates(repo, {
      gitExec: exec,
      readActiveSessionPaths: async () => [],
      readRuntimeLeasePaths: async () => new Set([leasedWt]),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      readDefaultRef: async () => 'refs/heads/main',
    });
    expect(listedWithLease.items.find((i) => i.path === leasedWt)).toMatchObject({
      category: 'protected',
      protectedReason: 'running-session',
    });
    expect(listedWithLease.items.find((i) => i.path === lockedDirtyWt)).toMatchObject({
      category: 'protected',
      protectedReason: 'locked',
      dirtyFiles: 0,
    });

    const leaseBlocked = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [leasedWt], force: true },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        readRuntimeLeasePaths: async () => new Set([leasedWt]),
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async (_p, fn) => fn(),
      },
    );
    expect(leaseBlocked.removedCount).toBe(0);
    expect(leaseBlocked.results[0]).toMatchObject({ ok: false, skippedReason: 'active-session' });

    const unavailableBlocked = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [leasedWt], force: true },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        readRuntimeLeasePaths: async () => null,
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async (_p, fn) => fn(),
      },
    );
    expect(unavailableBlocked.removedCount).toBe(0);
    expect(unavailableBlocked.results[0]).toMatchObject({ ok: false, skippedReason: 'failed' });

    let leaseReadCount = 0;
    const midFlightLeaseBlocked = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [leasedWt], force: true },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        readRuntimeLeasePaths: async () => {
          leaseReadCount += 1;
          return leaseReadCount >= 2 ? new Set([leasedWt]) : new Set<string>();
        },
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async (_p, fn) => fn(),
      },
    );
    expect(midFlightLeaseBlocked.removedCount).toBe(0);
    expect(midFlightLeaseBlocked.results[0]).toMatchObject({ ok: false, skippedReason: 'active-session' });

    const capturedBackups: string[] = [];
    const forceLockedRes = await cleanupIdleWorktrees(
      { baseRepo: repo, paths: [lockedDirtyWt], force: true },
      {
        gitExec: exec,
        readActiveSessionPaths: async () => [],
        readRuntimeLeasePaths: async () => new Set<string>(),
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        readDefaultRef: async () => 'refs/heads/main',
        captureRecoverySnapshot: async (wtPath) => {
          capturedBackups.push(wtPath);
        },
        withLegacyGuard: async (fn) => fn(() => true),
        withLock: async (_p, fn) => fn(),
      },
    );
    expect(forceLockedRes.removedCount).toBe(1);
    expect(capturedBackups).toEqual([lockedDirtyWt]);
    expect(removedPaths).toEqual([lockedDirtyWt]);
  });

  it('trips consecutive status timeout circuit per scan with fail-closed results and disables fsmonitor on cold probes', async () => {
    const { repo, managedRoot } = makeFixtureRepo();
    const totalWorktrees = 39;
    const worktrees = Array.from({ length: totalWorktrees }, (_, index) => {
      const dir = path.join(managedRoot, `wt-${String(index).padStart(2, '0')}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const porcelain = [
      porcelainEntry(repo, 'main'),
      ...worktrees.map((dir, index) => porcelainEntry(dir, `cindy/wt-${index}`)),
    ].join('');

    const statusOpts: Array<{ disableFsMonitor?: boolean } | undefined> = [];
    const statusArgsFirst: string[] = [];
    let statusCalls = 0;

    const timeoutExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, _cwd, opts) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'status') {
        statusCalls += 1;
        statusArgsFirst.push(args[0]);
        statusOpts.push(opts as { disableFsMonitor?: boolean } | undefined);
        await Promise.resolve();
        throw new GitExecError({ args, exitCode: null, stdout: '', stderr: 'timed out after 5000ms', timedOut: true });
      }
      if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
      if (args[0] === 'log') return { stdout: `${Math.floor(Date.UTC(2026, 10, 1) / 1000)}\n`, stderr: '' };
      if (args[0] === 'reflog') return { stdout: `HEAD@{${Math.floor(Date.UTC(2026, 10, 1) / 1000)}}`, stderr: '' };
      return { stdout: '', stderr: '' };
    };

    const start = Date.now();
    const candidates = await listWorktreeCleanupCandidates(repo, {
      now: () => start,
      primaryRepoResolved: true,
      gitExec: timeoutExec,
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set<string>(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 1024, approximate: false }),
      readDefaultRef: async () => 'refs/heads/main',
      isMacOs: false,
    });

    expect(statusCalls).toBeLessThanOrEqual(4);
    expect(statusArgsFirst.every((arg) => arg === 'status')).toBe(true);
    expect(statusOpts.every((opts) => opts?.disableFsMonitor === true)).toBe(true);
    expect(candidates.items).toHaveLength(totalWorktrees);
    expect(candidates.items.every((item) => item.category === 'caution' && item.dirtyFiles === 1)).toBe(true);

    statusCalls = 0;
    const hostCandidates = await listWorktreeCleanupCandidates(repo, {
      now: () => start + 60_000,
      primaryRepoResolved: true,
      protectUninspectable: true,
      gitExec: timeoutExec,
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set<string>(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 1024, approximate: false }),
      readDefaultRef: async () => 'refs/heads/main',
      isMacOs: false,
    });

    expect(statusCalls).toBeLessThanOrEqual(4);
    expect(hostCandidates.items).toHaveLength(totalWorktrees);
    expect(
      hostCandidates.items.every(
        (item) => item.category === 'protected' && item.protectedReason === 'check-unavailable',
      ),
    ).toBe(true);

    let healthyStatusCalls = 0;
    const healthyRes = await listWorktreeCleanupCandidates(repo, {
      now: () => start + 120_000,
      primaryRepoResolved: true,
      gitExec: async (args) => {
        if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
        if (args[0] === 'status') {
          healthyStatusCalls += 1;
          return { stdout: '', stderr: '' };
        }
        if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
        return { stdout: '', stderr: '' };
      },
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set<string>(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 1024, approximate: false }),
      readDefaultRef: async () => 'refs/heads/main',
      isMacOs: false,
    });
    expect(healthyStatusCalls).toBe(totalWorktrees);
    expect(healthyRes.items.every((item) => item.category === 'safe')).toBe(true);
  });

  it('isolates breaker across repos, resets on non-timeout outcomes, skips auto-cleanup log/reflog after tripping, and never short-circuits single-target cleanup checks', async () => {
    const slowRepo = makeFixtureRepo();
    const healthyRepo = makeFixtureRepo();
    const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const oldDate = new Date(nowMs - 20 * 24 * 60 * 60 * 1000);
    const oldEpoch = Math.floor(oldDate.getTime() / 1000);

    const slowWorktrees = Array.from({ length: 12 }, (_, index) => {
      const dir = path.join(slowRepo.managedRoot, `slow-${String(index).padStart(2, '0')}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.utimesSync(dir, oldDate, oldDate);
      return dir;
    });
    const healthyWorktrees = Array.from({ length: 6 }, (_, index) => {
      const dir = path.join(healthyRepo.managedRoot, `ok-${index}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.utimesSync(dir, oldDate, oldDate);
      return dir;
    });

    const slowPorcelain = [
      porcelainEntry(slowRepo.repo, 'main'),
      ...slowWorktrees.map((dir, index) => porcelainEntry(dir, `cindy/slow-${index}`)),
    ].join('');
    const healthyPorcelain = [
      porcelainEntry(healthyRepo.repo, 'main'),
      ...healthyWorktrees.map((dir, index) => porcelainEntry(dir, `cindy/ok-${index}`)),
    ].join('');

    let slowStatusCalls = 0;
    let slowLogCalls = 0;
    let healthyStatusCalls = 0;
    const removed: string[] = [];
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 7 });

    const autoExec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd) => {
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir') && cwd) {
        return { stdout: `${path.join(cwd, '.git')}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: cwd === slowRepo.repo ? slowPorcelain : healthyPorcelain, stderr: '' };
      }
      if (args[0] === 'status' && cwd) {
        if (cwd.startsWith(slowRepo.managedRoot)) {
          slowStatusCalls += 1;
          await Promise.resolve();
          throw new GitExecError({ args, exitCode: null, stdout: '', stderr: 'timed out', timedOut: true });
        }
        healthyStatusCalls += 1;
        if (cwd === healthyWorktrees[0] || cwd === healthyWorktrees[1]) {
          throw new GitExecError({ args, exitCode: null, stdout: '', stderr: 'timed out', timedOut: true });
        }
        if (cwd === healthyWorktrees[2]) {
          throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'fatal: corrupt index' });
        }
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'log' && cwd?.startsWith(slowRepo.managedRoot)) {
        slowLogCalls += 1;
        return { stdout: `${oldEpoch}\n`, stderr: '' };
      }
      if (args[0] === 'log') return { stdout: `${oldEpoch}\n`, stderr: '' };
      if (args[0] === 'reflog') return { stdout: `HEAD@{${oldEpoch}}`, stderr: '' };
      if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removed.push(args[args.length - 1]);
        return { stdout: '', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const removedCount = await runIdleWorktreeAutoCleanupIfEnabled({
      gitExec: autoExec,
      listKnownBaseRepos: async () => [slowRepo.repo, healthyRepo.repo],
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set<string>(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 0, approximate: false }),
      readDefaultRef: async () => 'refs/heads/main',
      withLock: async (_p, fn) => fn(),
      now: () => nowMs,
      isMacOs: false,
    });

    expect(slowStatusCalls).toBe(3);
    expect(slowLogCalls).toBeLessThanOrEqual(4);
    expect(healthyStatusCalls).toBe(healthyWorktrees.length + 6);
    expect(removedCount).toBe(3);
    expect(removed.every((p) => p.startsWith(healthyRepo.managedRoot))).toBe(true);

    let singleTargetStatusCalls = 0;
    const singleResult = await cleanupIdleWorktrees(
      { baseRepo: slowRepo.repo, paths: slowWorktrees.slice(0, 5) },
      {
        gitExec: async (args, cwd) => {
          if (args[0] === 'rev-parse' && args.includes('--git-common-dir') && cwd) {
            return { stdout: `${path.join(cwd, '.git')}\n`, stderr: '' };
          }
          if (args[0] === 'worktree' && args[1] === 'list') {
            return { stdout: slowPorcelain, stderr: '' };
          }
          if (args[0] === 'status') {
            singleTargetStatusCalls += 1;
            throw new GitExecError({ args, exitCode: null, stdout: '', stderr: 'timed out', timedOut: true });
          }
          return { stdout: '', stderr: '' };
        },
        readActiveSessionPaths: async () => [],
        loadLiveSessionKeys: async () => new Set<string>(),
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
        hasKeepSentinel: () => false,
        readDefaultRef: async () => 'refs/heads/main',
        withLock: async (_p, fn) => fn(),
        isMacOs: false,
      },
    );
    expect(singleTargetStatusCalls).toBe(5);
    expect(singleResult.removedCount).toBe(0);
    expect(singleResult.results.every((item) => item.skippedReason === 'dirty')).toBe(true);
  });

  function makeStuckFixture(count: number, prefix: string, mtime?: Date) {
    const fixture = makeFixtureRepo();
    const worktrees = Array.from({ length: count }, (_, index) => {
      const dir = path.join(fixture.managedRoot, `${prefix}-${String(index).padStart(2, '0')}`);
      fs.mkdirSync(dir, { recursive: true });
      if (mtime) fs.utimesSync(dir, mtime, mtime);
      return dir;
    });
    const porcelain = [
      porcelainEntry(fixture.repo, 'main'),
      ...worktrees.map((dir, index) => porcelainEntry(dir, `cindy/${prefix}-${index}`)),
    ].join('');
    return { ...fixture, worktrees, porcelain };
  }

  function countingExec(
    porcelain: string,
    respond: (args: readonly string[], cwd: string | undefined) => Promise<{ stdout: string; stderr: string }>,
  ) {
    const spawns = new Map<string, number>();
    const spawnedWorktrees = new Set<string>();
    const exec: NonNullable<IdleCleanupDeps['gitExec']> = async (args, cwd, opts) => {
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir') && cwd) {
        return { stdout: `${path.join(cwd, '.git')}\n`, stderr: '' };
      }
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      opts?.assertBeforeSpawn?.();
      spawns.set(args[0], (spawns.get(args[0]) ?? 0) + 1);
      if (cwd) spawnedWorktrees.add(cwd);
      await Promise.resolve();
      return respond(args, cwd);
    };
    const total = () => [...spawns.values()].reduce((sum, value) => sum + value, 0);
    return { exec, spawns, spawnedWorktrees, total };
  }

  const timedOut = (args: readonly string[]) =>
    new GitExecError({ args, exitCode: null, stdout: '', stderr: 'timed out after 5000ms', timedOut: true });

  const listDeps = (exec: NonNullable<IdleCleanupDeps['gitExec']>): IdleCleanupDeps => ({
    primaryRepoResolved: true,
    gitExec: exec,
    readActiveSessionPaths: async () => [],
    loadLiveSessionKeys: async () => new Set<string>(),
    listFailedRecyclePaths: async () => [],
    listKeptRecyclePaths: async () => [],
    hasKeepSentinel: () => false,
    estimateDiskBytes: async () => ({ bytes: 1024, approximate: false }),
    readDefaultRef: async () => 'refs/heads/main',
    isMacOs: false,
  });

  it('cools only the timed-out repository before root discovery and retries at the deadline', async () => {
    const slow = makeStuckFixture(1, 'slow');
    const other = makeFixtureRepo();
    let now = Date.now();
    const estimateDiskBytes = vi.fn(async () => ({ bytes: 12, approximate: false }));
    const exec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async (args, cwd) => {
      if (args.includes('--git-common-dir')) return { stdout: path.join(cwd!, '.git'), stderr: '' };
      if (args[0] === 'worktree') return { stdout: cwd === slow.repo ? slow.porcelain : '', stderr: '' };
      if (args[0] === 'status') throw timedOut(args);
      return { stdout: '', stderr: '' };
    });
    const deps = { ...listDeps(exec), primaryRepoResolved: false, now: () => now, estimateDiskBytes };
    await listWorktreeCleanupCandidates(slow.repo, deps);
    expect(estimateDiskBytes).not.toHaveBeenCalled();
    exec.mockClear();
    now += 59_999;
    await expect(listWorktreeCleanupCandidates(slow.repo, deps)).rejects.toThrow('cooling down');
    expect(exec).not.toHaveBeenCalled();
    await expect(listWorktreeCleanupCandidates(other.repo, deps)).resolves.toMatchObject({ items: [] });
    expect(exec).toHaveBeenCalled();
    now += 1;
    await expect(listWorktreeCleanupCandidates(slow.repo, deps)).resolves.toMatchObject({ items: [{ category: 'caution' }] });
  });

  it('isolates listing timeouts by owner and ignores ordinary Git errors', async () => {
    const { repo } = makeFixtureRepo();
    const exec = vi.fn<NonNullable<IdleCleanupDeps['gitExec']>>(async () => ({ stdout: '', stderr: '' }));
    const deps = { ...listDeps(exec), probeScope: 'owner-a' };
    exec.mockRejectedValueOnce(new Error('unavailable')).mockRejectedValueOnce(timedOut(['worktree', 'list']));
    await expect(listWorktreeCleanupCandidates(repo, deps)).rejects.toThrow('unavailable');
    await expect(listWorktreeCleanupCandidates(repo, deps)).rejects.toMatchObject({ timedOut: true });
    await expect(listWorktreeCleanupCandidates(repo, deps)).rejects.toThrow('cooling down');
    await expect(listWorktreeCleanupCandidates(repo, { ...deps, probeScope: 'owner-b' })).resolves.toMatchObject({ items: [] });
    expect(exec).toHaveBeenCalledTimes(3);
  });

  it('stops merge and idle git probes for every remaining worktree once the cleanup candidate scan circuit trips', async () => {
    const stuck = makeStuckFixture(60, 'stuck', new Date(Date.UTC(2026, 9, 1)));
    const stuckGit = countingExec(stuck.porcelain, async (args) => {
      throw timedOut(args);
    });

    const start = Date.now();
    const res = await listWorktreeCleanupCandidates(stuck.repo, { ...listDeps(stuckGit.exec), now: () => start });

    expect(stuckGit.spawns.get('status') ?? 0).toBeLessThanOrEqual(4);
    expect(stuckGit.spawnedWorktrees.size).toBeLessThanOrEqual(4);
    expect(stuckGit.total()).toBeLessThanOrEqual(3 * 6);
    expect(res.items).toHaveLength(60);
    expect(
      res.items.every(
        (item) =>
          item.category === 'caution' &&
          item.dirtyFiles === 1 &&
          item.merged === false &&
          item.unpushedCommits === 1 &&
          item.idleDays === 0,
      ),
    ).toBe(true);

    const healthyEpoch = Math.floor(Date.UTC(2026, 10, 1) / 1000);
    const healthyGit = countingExec(stuck.porcelain, async (args) => {
      if (args[0] === 'log') return { stdout: `${healthyEpoch}\n`, stderr: '' };
      if (args[0] === 'reflog') return { stdout: `HEAD@{${healthyEpoch}}`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const healthy = await listWorktreeCleanupCandidates(stuck.repo, { ...listDeps(healthyGit.exec), now: () => start + 60_000 });
    expect(Object.fromEntries(healthyGit.spawns)).toEqual({ status: 60, 'ls-files': 60, 'merge-base': 60, log: 60, reflog: 60 });
    expect(healthy.items.every((item) => item.category === 'safe' && item.merged && item.idleDays > 0)).toBe(true);
  });

  it('fails the candidate scan closed once merge-base alone times out consecutively while upstream and rev-list probes keep succeeding', async () => {
    const mergeStuck = makeStuckFixture(30, 'merge');
    const mergeGit = countingExec(mergeStuck.porcelain, async (args) => {
      if (args[0] === 'merge-base') throw timedOut(args);
      if (args[0] === 'rev-parse') return { stdout: 'origin/feature\n', stderr: '' };
      if (args[0] === 'rev-list') return { stdout: '0\n', stderr: '' };
      if (args[0] === 'log' || args[0] === 'reflog') throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'fatal' });
      return { stdout: '', stderr: '' };
    });

    const listed = await listWorktreeCleanupCandidates(mergeStuck.repo, listDeps(mergeGit.exec));

    expect(mergeGit.spawns.get('merge-base') ?? 0).toBeLessThanOrEqual(4);
    expect(listed.items).toHaveLength(30);
    expect(listed.items.filter((item) => item.category === 'safe').length).toBeLessThanOrEqual(4);
    expect(
      listed.items
        .filter((item) => item.category !== 'safe')
        .every((item) => item.category === 'caution' && item.merged === false && item.unpushedCommits + item.dirtyFiles > 0),
    ).toBe(true);
  });

  it('stops auto-cleanup idle probes once git log alone times out consecutively while reflog keeps answering', async () => {
    const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const oldDate = new Date(nowMs - 20 * 24 * 60 * 60 * 1000);
    const recentReflog = Math.floor((nowMs - 24 * 60 * 60 * 1000) / 1000);
    const logStuck = makeStuckFixture(16, 'log', oldDate);
    const logGit = countingExec(logStuck.porcelain, async (args) => {
      if (args[0] === 'log') throw timedOut(args);
      if (args[0] === 'reflog') return { stdout: `HEAD@{${recentReflog}}`, stderr: '' };
      return { stdout: '', stderr: '' };
    });
    setWorktreeAutoCleanupPolicy({ enabled: true, idleDays: 7 });

    const removedCount = await runIdleWorktreeAutoCleanupIfEnabled({
      ...listDeps(logGit.exec),
      primaryRepoResolved: undefined,
      listKnownBaseRepos: async () => [logStuck.repo],
      withLock: async (_p, fn) => fn(),
      now: () => nowMs,
    });

    expect(removedCount).toBe(0);
    expect(logGit.spawns.get('log') ?? 0).toBeLessThanOrEqual(4);
    expect(logGit.spawns.get('status') ?? 0).toBe(0);
  });
});
