import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetRepositoryCheckWarningsForTest,
  _setWorktreeAutoCleanupPolicyStoreForTest,
  invalidateWorktreeSizeCache,
  listWorktreeStorageOverview,
} from '../idleWorktreeCleanup';
import { gitExec, type GitExecOpts } from '../gitExec';
import * as worktreeStore from '../worktreeStore';
import { WorktreeProbeQueue } from '../worktreeProbeQueue';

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
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-idle-cleanup-git-')));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  _resetRepositoryCheckWarningsForTest();
  invalidateWorktreeSizeCache();
  _setWorktreeAutoCleanupPolicyStoreForTest(makeMemoryPolicyStore());
  worktreeStore._setStoreForTests({
    get: () => ({}),
    set: () => {},
  });
});

afterEach(() => {
  _setWorktreeAutoCleanupPolicyStoreForTest(null);
  worktreeStore._setStoreForTests(null);
});

function makeFixtureRepo() {
  const repo = path.join(root, `repo-${++seq}`);
  const managedRoot = path.join(repo, '.cindy-worktrees');
  fs.mkdirSync(managedRoot, { recursive: true });
  return { repo, managedRoot };
}

describe('listWorktreeCleanupCandidates & cleanupIdleWorktrees', () => {
  describe('repository check failures from the real Git runner', () => {
    const repositoryLine = (exitCode: number | null) => ['worktree repository check failed', { command: 'rev-parse', exitCode }];
    const processLine = (gitCommand: string, detail: object) =>
      ['execFile call failed', expect.objectContaining({ source: 'worktree.git', gitCommand, ...detail })];
    const cases: Array<{ state: string; script?: string; mode?: number; opts?: GitExecOpts; lines: unknown[] }> = [
      { state: 'missing', lines: [processLine('rev-parse', { code: 'ENOENT' }), ...(process.platform === 'win32' ? [] : [processLine('--version', { code: 'ENOENT' })])] },
      { state: 'expired before launch', opts: { deadlineAtMs: 0 }, lines: [repositoryLine(null)] },
      ...(process.platform === 'win32' ? [] : [
        { state: 'not executable', script: '#!/bin/sh\n', mode: 0o644, lines: [processLine('rev-parse', { code: 'EACCES' })] },
        { state: 'timed out', script: '#!/bin/sh\nexec /bin/sleep 30\n', opts: { timeoutMs: 100 }, lines: [processLine('rev-parse', { timedOut: true })] },
        { state: 'killed', script: '#!/bin/sh\nkill -9 $$\n', lines: [processLine('rev-parse', { signal: 'SIGKILL' })] },
        { state: 'exited with an error', script: '#!/bin/sh\necho "fatal: SECRET" >&2\nexit 128\n', lines: [repositoryLine(128)] },
      ]),
    ];

    it.each(cases)('records each failed process once ($state)', async ({ script, mode, opts, lines }) => {
      const { repo } = makeFixtureRepo();
      const bin = path.join(root, `SECRET-bin-${++seq}`);
      fs.mkdirSync(bin);
      if (script) fs.writeFileSync(path.join(bin, 'git'), script, { mode: mode ?? 0o755 });
      vi.stubEnv('PATH', bin);
      try {
        const overview = await listWorktreeStorageOverview({
          gitExec: (args, cwd, options) => gitExec(args, cwd, { ...options, ...opts }),
          probeScope: repo, probeQueue: new WorktreeProbeQueue(() => false),
          listKnownBaseRepos: async () => [], readActiveSessionPaths: async () => [],
          listFailedRecyclePaths: async () => [], listKeptRecyclePaths: async () => [],
        }, undefined, { includeSizeTimestamp: true, demand: new AbortController().signal, requestedRepo: repo });
        expect(overview).toMatchObject({ repos: [], unavailableCount: 1 });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(logMocks.warn.mock.calls).toEqual(lines);
      const logged = JSON.stringify(logMocks.warn.mock.calls);
      for (const value of ['SECRET', repo, root]) expect(logged).not.toContain(value);
    });
  });
});

describe('managed directory access during overview scans', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0 || process.getuid === undefined)(
    'reports a selected project as incomplete when its managed directory cannot be entered',
    async () => {
      const repo = path.join(root, `denied-${++seq}`);
      fs.mkdirSync(repo);
      const git = (...args: string[]) => execFileSync('git', [
        '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', ...args,
      ], { cwd: repo, encoding: 'utf8' });
      git('init', '-b', 'main');
      git('commit', '--allow-empty', '-m', 'initial');
      const managed = path.join(repo, '.cindy-worktrees');
      fs.mkdirSync(managed);
      const overview = () => listWorktreeStorageOverview({
        probeScope: repo,
        probeQueue: new WorktreeProbeQueue(() => false),
        listKnownBaseRepos: async () => [repo],
        readActiveSessionPaths: async () => [],
        listFailedRecyclePaths: async () => [],
        listKeptRecyclePaths: async () => [],
      }, undefined, { includeSizeTimestamp: true, demand: new AbortController().signal, requestedRepo: repo });
      expect((await overview()).unavailableCount).toBeUndefined();
      fs.chmodSync(managed, 0);
      try {
        expect(await overview()).toMatchObject({ repos: [], unavailableCount: 1 });
      } finally {
        fs.chmodSync(managed, 0o700);
      }
    },
  );
});
