import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createWorktreeResolver,
  defaultClassifyEnv,
  parentDirectoryForGitSearch,
  parseGitWorktreeRoot,
  parseWindowsUncPath,
  probePathKey,
  type ClassifyEnv,
} from '../classify';
import {
  createSessionPathProber,
  resolveScannedSessionPaths,
  type PathStatOutcome,
  type SessionPathProbeIo,
} from '../pathProbe';
import { mergeScannedSessions } from '../scan';
import type { SourceSession } from '../types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeWinEnv(overrides: Partial<ClassifyEnv> = {}): ClassifyEnv {
  return {
    homeDir: 'C:\\Users\\alice',
    appDataDir: 'C:\\Users\\alice\\AppData\\Roaming',
    dialogueRoots: [],
    tempRoots: ['C:\\Users\\alice\\AppData\\Local\\Temp'],
    platform: 'win32',
    exists: () => false,
    readFile: () => null,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SourceSession> & Pick<SourceSession, 'sourceSessionId'>): SourceSession {
  return {
    source: 'codex',
    title: 'Test Session',
    cwd: 'F:\\projects\\demo',
    createdAt: 1_000,
    updatedAt: 2_000,
    archived: false,
    sizeBytes: 128,
    locator: 'rollout.jsonl',
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Windows UNC path boundaries in classify', () => {
  it('parses standard, forward-slash, extended UNC, and WSL paths while rejecting local and device paths', () => {
    expect(parseWindowsUncPath('\\\\?\\UNC\\192.0.2.10\\projects\\repo-a')).toEqual({
      host: '192.0.2.10',
      share: 'projects',
      hasSubPath: true,
    });
    expect(parseWindowsUncPath('\\\\?\\unc\\192.0.2.10\\projects\\')).toEqual({
      host: '192.0.2.10',
      share: 'projects',
      hasSubPath: false,
    });
    expect(parseWindowsUncPath('\\\\192.0.2.10\\projects\\repo-a')).toEqual({
      host: '192.0.2.10',
      share: 'projects',
      hasSubPath: true,
    });
    expect(parseWindowsUncPath('//192.0.2.10/projects/repo-a')).toEqual({
      host: '192.0.2.10',
      share: 'projects',
      hasSubPath: true,
    });
    expect(parseWindowsUncPath('\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo')).toEqual({
      host: 'wsl.localhost',
      share: 'Ubuntu',
      hasSubPath: true,
    });
    expect(parseWindowsUncPath('\\\\?\\UNC\\192.0.2.10')).toEqual({
      host: '192.0.2.10',
      share: null,
      hasSubPath: false,
    });
    expect(parseWindowsUncPath('C:\\Users\\alice\\repo')).toBeNull();
    expect(parseWindowsUncPath('\\\\?\\C:\\Users\\alice\\repo')).toBeNull();
    expect(parseWindowsUncPath('\\\\.\\pipe\\demo')).toBeNull();
    expect(parseWindowsUncPath('/Users/alice/repo')).toBeNull();

    expect(probePathKey('\\\\?\\unc\\192.0.2.10\\projects\\repo-a', 'win32'))
      .toBe('//192.0.2.10/projects/repo-a');
    expect(probePathKey('\\\\192.0.2.10\\projects\\repo-a\\', 'win32'))
      .toBe('//192.0.2.10/projects/repo-a');
    expect(parseGitWorktreeRoot(
      'gitdir: \\\\?\\UNC\\nas\\code\\repo\\.git\\worktrees\\wt-1\n',
      '\\\\?\\UNC\\nas\\code\\wt-1',
      'win32',
    )).toBe('//nas/code/repo');
  });

  it('stops parent directory walk at the Windows UNC share root instead of probing host or \\\\?\\UNC\\', () => {
    expect(parentDirectoryForGitSearch('\\\\?\\UNC\\192.0.2.10\\projects\\repo-a', 'win32'))
      .toBe('\\\\?\\UNC\\192.0.2.10\\projects');
    expect(parentDirectoryForGitSearch('\\\\?\\UNC\\192.0.2.10\\projects', 'win32')).toBeNull();
    expect(parentDirectoryForGitSearch('\\\\192.0.2.10\\projects\\repo-a', 'win32'))
      .toBe('\\\\192.0.2.10\\projects\\');
    expect(parentDirectoryForGitSearch('\\\\192.0.2.10\\projects\\', 'win32')).toBeNull();
    expect(parentDirectoryForGitSearch('\\\\?\\UNC\\192.0.2.10', 'win32')).toBeNull();

    const readCalls: string[] = [];
    const env = makeWinEnv({
      readFile: (p) => {
        readCalls.push(p);
        return null;
      },
    });
    const resolveWorktree = createWorktreeResolver(env);
    expect(resolveWorktree('\\\\?\\UNC\\192.0.2.10\\projects\\repo-a')).toBeNull();
    expect(readCalls).toEqual([
      '\\\\?\\UNC\\192.0.2.10\\projects\\repo-a\\.git',
      '\\\\?\\UNC\\192.0.2.10\\projects\\.git',
    ]);
    expect(resolveWorktree('\\\\?\\UNC\\192.0.2.10')).toBeNull();
    expect(readCalls).toHaveLength(2);
  });
});

describe('session-import async path probing', () => {
  it('times out an unreachable UNC host without blocking local paths, caps stuck kernel probes, and recovers after cooldown', async () => {
    vi.useFakeTimers();
    const firstUncGate = deferred<PathStatOutcome>();
    const statCalls: string[] = [];
    let host192Online = false;

    const io: SessionPathProbeIo = {
      statKind: async (p) => {
        statCalls.push(p);
        if (p === '\\\\?\\UNC\\192.0.2.10\\projects\\repo-a') {
          if (!host192Online) return firstUncGate.promise;
          return 'directory';
        }
        if (p === '\\\\?\\UNC\\192.0.2.10\\projects\\repo-a\\.git') return 'directory';
        if (p === '\\\\192.0.2.11\\share\\repo') return 'directory';
        if (p === '\\\\192.0.2.11\\share\\repo\\.git') return 'directory';
        if (p === 'F:\\projects\\local-app') return 'directory';
        if (p === 'F:\\projects\\local-app\\.git') return 'directory';
        return 'missing';
      },
      readFile: async () => null,
    };

    const prober = createSessionPathProber({
      io,
      uncTimeoutMs: 1_500,
      localTimeoutMs: 2_000,
      bucketCooldownMs: 60_000,
      maxStuckUncKernelProbes: 1,
    });
    const baseEnv = makeWinEnv();

    const sessions: SourceSession[] = [
      makeSession({ sourceSessionId: 'u1', cwd: '\\\\?\\UNC\\192.0.2.10\\projects\\repo-a' }),
      makeSession({ sourceSessionId: 'u1-dup', cwd: '\\\\192.0.2.10\\projects\\repo-a' }),
      makeSession({ sourceSessionId: 'u2', cwd: '\\\\?\\UNC\\192.0.2.10\\projects\\repo-b' }),
      makeSession({ sourceSessionId: 'u3', cwd: '\\\\?\\UNC\\192.0.2.10\\projects\\repo-c' }),
      makeSession({ sourceSessionId: 'u-other-host', cwd: '\\\\192.0.2.11\\share\\repo' }),
      makeSession({ sourceSessionId: 'local-1', cwd: 'F:\\projects\\local-app' }),
    ];
    const settled = [{ adapter: { id: 'codex' as const, label: 'Codex' }, result: { sessions, internalCount: 0 }, error: null }];
    const existing = { imported: new Set<string>(), nativeDeleted: new Set<string>() };

    const scanPromise = resolveScannedSessionPaths({ settled, existing, env: baseEnv, prober });
    await vi.advanceTimersByTimeAsync(1_500);
    const resolved = await scanPromise;

    expect(resolved.stats).toEqual({ probed: 2, timedOut: 1, unreachable: 0, skipped: 3 });
    expect(prober.getStuckKernelProbeCounts()).toEqual({ unc: 1, total: 1 });
    expect([...statCalls].sort()).toEqual([
      'F:\\projects\\local-app',
      'F:\\projects\\local-app\\.git',
      '\\\\?\\UNC\\192.0.2.10\\projects\\repo-a',
    ].sort());

    const merged = mergeScannedSessions({
      settled,
      existing,
      env: resolved.env,
      resolveWorktree: resolved.resolveWorktree,
    });
    const byId = new Map(merged.result.candidates.map((c) => [c.id, c]));
    expect(byId.get('local-1')?.missingDir).toBe(false);
    expect(byId.get('u1')?.missingDir).toBe(true);
    expect(byId.get('u1-dup')?.missingDir).toBe(true);
    expect(byId.get('u2')?.missingDir).toBe(true);
    expect(byId.get('u-other-host')?.missingDir).toBe(true);

    firstUncGate.resolve('missing');
    await vi.advanceTimersByTimeAsync(0);
    expect(prober.getStuckKernelProbeCounts()).toEqual({ unc: 0, total: 0 });

    statCalls.length = 0;
    const second = await prober.probeCwds(
      ['\\\\?\\UNC\\192.0.2.10\\projects\\repo-a', '\\\\192.0.2.11\\share\\repo'],
      baseEnv,
    );
    expect(statCalls).toEqual(['\\\\192.0.2.11\\share\\repo', '\\\\192.0.2.11\\share\\repo\\.git']);
    expect(second.stats).toEqual({ probed: 1, timedOut: 0, unreachable: 0, skipped: 1 });
    expect(second.existsByKey.get('//192.0.2.11/share/repo')).toBe(true);
    expect(second.existsByKey.get('//192.0.2.10/projects/repo-a')).toBe(false);

    host192Online = true;
    await vi.advanceTimersByTimeAsync(60_000);
    statCalls.length = 0;
    const third = await prober.probeCwds(['\\\\?\\UNC\\192.0.2.10\\projects\\repo-a'], baseEnv);
    expect(third.existsByKey.get('//192.0.2.10/projects/repo-a')).toBe(true);
    expect(third.stats).toEqual({ probed: 1, timedOut: 0, unreachable: 0, skipped: 0 });
  });

  it('trips a UNC host immediately on fast unreachable errors without waiting for timeout', async () => {
    const statCalls: string[] = [];
    const prober = createSessionPathProber({
      io: {
        statKind: async (p) => {
          statCalls.push(p);
          return 'unreachable';
        },
        readFile: async () => null,
      },
    });
    const res = await prober.probeCwds(
      ['\\\\192.0.2.10\\share\\a', '\\\\192.0.2.10\\share\\b'],
      makeWinEnv(),
    );
    expect(statCalls).toEqual(['\\\\192.0.2.10\\share\\a']);
    expect(res.stats).toEqual({ probed: 1, timedOut: 0, unreachable: 1, skipped: 1 });
  });

  it('resolves online UNC worktrees with a single stat on directory .git markers and preserves distinct managed worktree existence', async () => {
    const statCalls: string[] = [];
    const readCalls: string[] = [];
    const prober = createSessionPathProber({
      io: {
        statKind: async (p) => {
          statCalls.push(p);
          if (p === '\\\\nas\\code\\repo') return 'directory';
          if (p === '\\\\nas\\code\\repo\\.git') return 'directory';
          if (p === '\\\\nas\\code\\wt-1\\sub-a') return 'directory';
          if (p === '\\\\nas\\code\\wt-1\\sub-b') return 'directory';
          if (p === '\\\\nas\\code\\wt-1\\.git') return 'file';
          if (p === 'F:\\repo') return 'directory';
          if (p === 'F:\\repo\\.git') return 'directory';
          if (p === 'F:\\repo\\.cindy-worktrees\\gone') return 'missing';
          return 'missing';
        },
        readFile: async (p) => {
          readCalls.push(p);
          if (p === '\\\\nas\\code\\wt-1\\.git') {
            return 'gitdir: //nas/code/repo/.git/worktrees/wt-1\n';
          }
          return null;
        },
      },
    });

    const baseEnv = makeWinEnv();
    const sessions: SourceSession[] = [
      makeSession({ sourceSessionId: 's-repo', cwd: '\\\\nas\\code\\repo' }),
      makeSession({ sourceSessionId: 's-wt-a', cwd: '\\\\nas\\code\\wt-1\\sub-a' }),
      makeSession({ sourceSessionId: 's-wt-b', cwd: '\\\\nas\\code\\wt-1\\sub-b' }),
      makeSession({ sourceSessionId: 's-main', cwd: 'F:\\repo' }),
      makeSession({ sourceSessionId: 's-gone-wt', cwd: 'F:\\repo\\.cindy-worktrees\\gone' }),
    ];
    const settled = [{ adapter: { id: 'codex' as const, label: 'Codex' }, result: { sessions, internalCount: 0 }, error: null }];
    const existing = { imported: new Set<string>(), nativeDeleted: new Set<string>() };

    const resolved = await resolveScannedSessionPaths({ settled, existing, env: baseEnv, prober });
    const merged = mergeScannedSessions({
      settled,
      existing,
      env: resolved.env,
      resolveWorktree: resolved.resolveWorktree,
    });
    const byId = new Map(merged.result.candidates.map((c) => [c.id, c]));

    expect(byId.get('s-repo')?.missingDir).toBe(false);
    expect(byId.get('s-wt-a')?.missingDir).toBe(false);
    expect(byId.get('s-wt-a')?.groupKey).toBe('//nas/code/repo');
    expect(byId.get('s-wt-b')?.groupKey).toBe('//nas/code/repo');
    expect(readCalls).toEqual(['\\\\nas\\code\\wt-1\\.git']);
    expect(statCalls.filter((p) => p === '\\\\nas\\code\\wt-1\\.git')).toHaveLength(1);
    expect(byId.get('s-main')?.missingDir).toBe(false);
    expect(byId.get('s-gone-wt')?.missingDir).toBe(true);
  });

  it('trips stale mapped Windows drives and macOS /Volumes mounts after timeout without affecting local home paths', async () => {
    vi.useFakeTimers();
    const z1 = deferred<PathStatOutcome>();
    const z2 = deferred<PathStatOutcome>();
    const zCalls: string[] = [];

    const winProber = createSessionPathProber({
      io: {
        statKind: async (p) => {
          zCalls.push(p);
          if (p === 'Z:\\repo1') return z1.promise;
          if (p === 'Z:\\repo2') return z2.promise;
          if (p === 'C:\\Users\\alice\\app') return 'directory';
          if (p === 'C:\\Users\\alice\\app\\.git') return 'directory';
          return 'missing';
        },
        readFile: async () => null,
      },
      localTimeoutMs: 500,
      maxConcurrentLocal: 1,
      driveTimeoutTripThreshold: 2,
      maxStuckTotalKernelProbes: 4,
    });

    const winPromise = winProber.probeCwds(['Z:\\repo1', 'Z:\\repo2', 'Z:\\repo3', 'C:\\Users\\alice\\app'], makeWinEnv());
    await vi.advanceTimersByTimeAsync(1_000);
    const winResult = await winPromise;
    expect(zCalls).toEqual(['Z:\\repo1', 'Z:\\repo2', 'C:\\Users\\alice\\app', 'C:\\Users\\alice\\app\\.git']);
    expect(winResult.stats).toEqual({ probed: 3, timedOut: 2, unreachable: 0, skipped: 1 });
    expect(winResult.existsByKey.get('c:/users/alice/app')).toBe(true);
    z1.resolve('missing');
    z2.resolve('missing');

    const volGate = deferred<PathStatOutcome>();
    const macCalls: string[] = [];
    const macProber = createSessionPathProber({
      io: {
        statKind: async (p) => {
          macCalls.push(p);
          if (p === '/Volumes/CorpNAS/a') return volGate.promise;
          if (p === '/Users/alice/app') return 'directory';
          if (p === '/Users/alice/app/.git') return 'directory';
          return 'missing';
        },
        readFile: async () => null,
      },
      localTimeoutMs: 500,
      maxConcurrentLocal: 1,
    });
    const macPromise = macProber.probeCwds(
      ['/Volumes/CorpNAS/a', '/Volumes/CorpNAS/b', '/Users/alice/app'],
      { platform: 'darwin', homeDir: '/Users/alice' },
    );
    await vi.advanceTimersByTimeAsync(500);
    const macResult = await macPromise;
    expect(macCalls).toEqual(['/Volumes/CorpNAS/a', '/Users/alice/app', '/Users/alice/app/.git']);
    expect(macResult.stats).toEqual({ probed: 2, timedOut: 1, unreachable: 0, skipped: 1 });
    expect(macResult.existsByKey.get('/users/alice/app')).toBe(true);
    volGate.resolve('missing');
  });

  it('skips filesystem probes for imported, dialogue, and Codex dated-chat sessions', async () => {
    const statCalls: string[] = [];
    const prober = createSessionPathProber({
      io: {
        statKind: async (p) => {
          statCalls.push(p);
          return 'directory';
        },
        readFile: async () => null,
      },
    });
    const baseEnv = makeWinEnv();
    const sessions: SourceSession[] = [
      makeSession({ sourceSessionId: 'already-imported', cwd: '\\\\192.0.2.10\\share\\imported' }),
      makeSession({ sourceSessionId: 'dialogue-only', cwd: '\\\\192.0.2.10\\share\\dialogue', dialogue: true }),
      makeSession({ sourceSessionId: 'dated-chat', cwd: 'C:\\Users\\alice\\Documents\\Codex\\2026-12-10' }),
    ];
    const settled = [{ adapter: { id: 'codex' as const, label: 'Codex' }, result: { sessions, internalCount: 0 }, error: null }];
    const existing = { imported: new Set(['codex:already-imported']), nativeDeleted: new Set<string>() };

    const resolved = await resolveScannedSessionPaths({ settled, existing, env: baseEnv, prober });
    expect(statCalls).toEqual([]);
    expect(resolved.stats).toEqual({ probed: 0, timedOut: 0, unreachable: 0, skipped: 0 });
  });

  it('resolves real temporary git repositories and linked worktrees asynchronously', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-path-probe-'));
    try {
      const mainRepo = path.join(root, 'main-repo');
      const worktreeDir = path.join(root, 'wt-branch');
      const worktreeSubdir = path.join(worktreeDir, 'packages', 'app');
      const missingDir = path.join(root, 'deleted-repo');
      await mkdir(path.join(mainRepo, '.git', 'worktrees', 'wt-branch'), { recursive: true });
      await mkdir(worktreeSubdir, { recursive: true });
      await writeFile(
        path.join(worktreeDir, '.git'),
        `gitdir: ${path.join(mainRepo, '.git', 'worktrees', 'wt-branch')}\n`,
        'utf-8',
      );

      const baseEnv = { ...defaultClassifyEnv({ appDataDir: null, dialogueRoots: [] }), homeDir: root };
      const sessions: SourceSession[] = [
        makeSession({ sourceSessionId: 'main', cwd: mainRepo }),
        makeSession({ sourceSessionId: 'wt', cwd: worktreeSubdir }),
        makeSession({ sourceSessionId: 'gone', cwd: missingDir }),
      ];
      const settled = [{ adapter: { id: 'codex' as const, label: 'Codex' }, result: { sessions, internalCount: 0 }, error: null }];
      const existing = { imported: new Set<string>(), nativeDeleted: new Set<string>() };

      const prober = createSessionPathProber();
      const resolved = await resolveScannedSessionPaths({ settled, existing, env: baseEnv, prober });
      const merged = mergeScannedSessions({
        settled,
        existing,
        env: resolved.env,
        resolveWorktree: resolved.resolveWorktree,
      });
      const byId = new Map(merged.result.candidates.map((c) => [c.id, c]));
      expect(byId.get('main')?.missingDir).toBe(false);
      expect(byId.get('wt')?.missingDir).toBe(false);
      expect(byId.get('wt')?.groupKey).toBe(byId.get('main')?.groupKey);
      expect(byId.get('gone')?.missingDir).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
