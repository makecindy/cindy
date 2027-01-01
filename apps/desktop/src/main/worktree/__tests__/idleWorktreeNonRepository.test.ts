import nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { runBoundedWorkdirOperation } from '../../workdir-probe-host';
import { GitExecError } from '../gitExec';
import { _resetRepositoryCheckWarningsForTest, isConfirmedNonRepository, listWorktreeStorageOverview } from '../idleWorktreeCleanup';
import { WorktreeProbeQueue } from '../worktreeProbeQueue';

const logMocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../logger')>();
  return { ...original, createLogger: (scope: string) => ({ ...original.createLogger(scope), warn: logMocks.warn }) };
});

type Kind = 'directory' | 'file' | 'link';
type Entry = { kind?: Kind; lstat?: string; access?: string };

const repo = os.tmpdir();
const gitDir = path.join(repo, '.git');
const healthy: Record<string, Entry> = {
  '.git': { kind: 'directory' }, HEAD: { kind: 'file' }, objects: { kind: 'directory' }, refs: { kind: 'directory' },
};
const touched: string[] = [];

function mockMetadata(entries: Record<string, Entry>, beforeRead: () => Promise<void> = async () => {}) {
  const find = (target: unknown) => {
    touched.push(path.relative(repo, String(target)));
    return entries[path.basename(String(target))];
  };
  const reject = (code: string) => { throw Object.assign(new Error('synthetic'), { code }); };
  vi.spyOn(nodeFs, 'lstat').mockImplementation((async (target: unknown) => {
    const entry = find(target);
    await beforeRead();
    if (!entry || entry.lstat) return reject(entry?.lstat ?? 'ENOENT');
    return {
      isDirectory: () => entry.kind === 'directory', isFile: () => entry.kind === 'file', isSymbolicLink: () => entry.kind === 'link',
    };
  }) as unknown as typeof nodeFs.lstat);
  vi.spyOn(nodeFs, 'access').mockImplementation(async (target) => {
    const code = find(target)?.access;
    if (code) reject(code);
  });
}

function overview(demand = new AbortController().signal, requested = true) {
  return listWorktreeStorageOverview({
    gitExec: async args => {
      throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' });
    },
    realpath: async value => value, probeScope: 'synthetic', probeQueue: new WorktreeProbeQueue(() => false),
    listKnownBaseRepos: async () => [repo], readActiveSessionPaths: async () => [],
    listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
  }, undefined, { includeSizeTimestamp: true, demand, ...(requested ? { requestedRepo: repo } : {}) });
}

beforeEach(() => {
  touched.length = 0;
  logMocks.warn.mockClear();
  _resetRepositoryCheckWarningsForTest();
});
afterEach(() => { vi.restoreAllMocks(); });

it.each<{ state: string; entries: Record<string, Entry> }>([
  { state: 'closed .git', entries: { '.git': { kind: 'directory' }, HEAD: { lstat: 'EACCES' }, objects: { lstat: 'EACCES' }, refs: { lstat: 'EACCES' } } },
  { state: 'unreadable HEAD', entries: { ...healthy, HEAD: { kind: 'file', access: 'EACCES' } } },
  { state: 'closed objects', entries: { ...healthy, objects: { kind: 'directory', access: 'EACCES' } } },
  { state: 'closed refs', entries: { ...healthy, refs: { kind: 'directory', access: 'EPERM' } } },
  { state: 'failing disk', entries: { '.git': { lstat: 'EIO' } } },
])('reports a project as unchecked when Git could not read its metadata ($state)', async ({ entries }) => {
  mockMetadata(entries);
  expect(await overview()).toMatchObject({ repos: [], unavailableCount: 1 });
  expect(logMocks.warn.mock.calls).toEqual([['worktree repository check failed', { command: 'rev-parse', exitCode: 128 }]]);
});

it.each<{ state: string; entries: Record<string, Entry> }>([
  { state: 'no .git', entries: {} },
  { state: 'empty .git', entries: { '.git': { kind: 'directory' } } },
  { state: 'readable but invalid .git', entries: healthy },
  { state: '.git link', entries: { ...healthy, '.git': { kind: 'link' }, HEAD: { lstat: 'EACCES' } } },
  { state: 'linked objects', entries: { ...healthy, objects: { kind: 'link', access: 'EACCES' } } },
])('keeps a confirmed non-repository out of the unchecked count ($state)', async ({ state, entries }) => {
  mockMetadata(entries);
  expect((await overview()).unavailableCount).toBeUndefined();
  expect(logMocks.warn).not.toHaveBeenCalled();
  expect(touched[0]).toBe('.git');
  if (state === '.git link') expect(touched).toEqual(['.git']);
  expect(touched.every(entry => path.join(repo, entry).startsWith(gitDir))).toBe(true);
});

it('does not inspect metadata of projects the user did not select', async () => {
  mockMetadata({ ...healthy, HEAD: { kind: 'file', access: 'EACCES' } });
  expect((await overview(undefined, false)).unavailableCount).toBeUndefined();
  expect(touched).toEqual([]);
});

it('stops waiting for a hanging metadata check when the view closes', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  mockMetadata(healthy, () => { started.resolve(); return release.promise; });
  const view = new AbortController();
  const pending = overview(view.signal);
  try {
    await Promise.race([started.promise, pending.then(() => { throw new Error('metadata was not checked'); })]);
    view.abort();
    expect(await pending).toMatchObject({ repos: [], unavailableCount: 1 });
    expect(logMocks.warn).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});

const notRepo = () => new GitExecError({
  args: ['rev-parse'], exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git',
});

it('leaves a slot for a foreground check and evaluates each project independently', async () => {
  const first = path.join(repo, 'first');
  const second = path.join(repo, 'second');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  const reads: string[] = [];
  vi.spyOn(nodeFs, 'lstat').mockImplementation(async target => {
    reads.push(String(target));
    if (String(target) === path.join(first, '.git')) {
      started.resolve();
      await release.promise;
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    }
    next.resolve();
    throw Object.assign(new Error('absent'), { code: 'ENOENT' });
  });
  const a = isConfirmedNonRepository(notRepo(), first);
  await started.promise;
  const b = isConfirmedNonRepository(notRepo(), second);
  const foreground = runBoundedWorkdirOperation(repo, Symbol(), 1_000, async () => 'ready');
  try {
    expect(await Promise.race([foreground, next.promise.then(() => 'occupied')])).toBe('ready');
  } finally {
    release.resolve();
    await Promise.allSettled([a, b, foreground]);
  }
  expect(await a).toBe(false);
  expect(await b).toBe(true);
  expect(reads).toEqual([path.join(first, '.git'), path.join(second, '.git')]);
});

it('does not start a cancelled metadata read after another project releases its slot', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const view = new AbortController();
  mockMetadata(healthy, () => { started.resolve(); return release.promise; });
  const a = isConfirmedNonRepository(notRepo(), repo, view.signal);
  await started.promise;
  const other = new AbortController();
  const b = isConfirmedNonRepository(notRepo(), path.join(repo, 'other'), other.signal);
  try {
    other.abort();
    expect(await b).toBe(false);
    view.abort();
    expect(await a).toBe(false);
  } finally {
    release.resolve();
  }
  await isConfirmedNonRepository(notRepo(), path.join(repo, 'active'));
  expect(touched.filter(name => !name.startsWith('active' + path.sep))).toEqual(['.git']);
});
