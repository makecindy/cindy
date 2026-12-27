import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  execGit: vi.fn(),
  hasActiveGitOperation: vi.fn(),
}));

vi.mock('../gitExec', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gitExec')>();
  return { ...actual, gitExec: (...args: unknown[]) => mocks.execGit(...args) };
});
vi.mock('../conflictSnapshot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../conflictSnapshot')>();
  return { ...actual, hasActiveGitOperation: (...args: unknown[]) => mocks.hasActiveGitOperation(...args) };
});

import {
  cleanupIdleWorktrees,
  listWorktreeCleanupCandidates,
  type IdleCleanupDeps,
} from '../idleWorktreeCleanup';
import { WorktreeProbeQueue } from '../worktreeProbeQueue';

let root: string;
let seq = 0;

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-idle-cleanup-git-prompt-')));
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function porcelainEntry(wtPath: string, branch?: string, head = 'deadbeef'): string {
  const lines = [`worktree ${wtPath}`, `HEAD ${head}`];
  if (branch) lines.push(`branch refs/heads/${branch}`);
  else lines.push('detached');
  return `${lines.join('\0')}\0\0`;
}

function makeRepo() {
  const repo = path.join(root, `repo-${++seq}`);
  const wt = path.join(repo, '.cindy-worktrees', 'wt');
  fs.mkdirSync(path.join(wt, '.git'), { recursive: true });
  return { repo, wt };
}

describe('idle cleanup Git prompt avoidance', () => {
  let repo: string;
  let wt: string;
  let porcelain: string;

  beforeEach(() => {
    mocks.execGit.mockReset();
    mocks.hasActiveGitOperation.mockReset().mockResolvedValue(true);
    ({ repo, wt } = makeRepo());
    porcelain = [porcelainEntry(repo, 'main'), porcelainEntry(wt, 'cindy/wt')].join('');
    mocks.execGit.mockImplementation(async (args: readonly string[]) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { stdout: porcelain, stderr: '' };
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: path.join(repo, '.git'), stderr: '' };
      }
      if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) return { stdout: repo, stderr: '' };
      if (args[0] === 'status') return { stdout: '', stderr: '' };
      if (args[0] === 'merge-base') return { stdout: '', stderr: '' };
      if (args[0] === 'log') return { stdout: '0', stderr: '' };
      if (args[0] === 'reflog') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    });
  });

  function baseDeps(): IdleCleanupDeps {
    return {
      probeScope: repo,
      probeQueue: new WorktreeProbeQueue(() => false),
      primaryRepoResolved: true,
      readActiveSessionPaths: async () => [],
      loadLiveSessionKeys: async () => new Set<string>(),
      listFailedRecyclePaths: async () => [],
      listKeptRecyclePaths: async () => [],
      hasKeepSentinel: () => false,
      estimateDiskBytes: async () => ({ bytes: 1, approximate: false }),
      readDefaultRef: async () => 'refs/heads/main',
      readDiskSpace: async () => null,
      withLock: async (_p, fn) => fn(),
      withLegacyGuard: (fn) => fn(() => true),
      now: () => Date.UTC(2026, 11, 25),
    };
  }

  it('storage overview probe checks active Git operations without launching Apple Git', async () => {
    await listWorktreeCleanupCandidates(repo, baseDeps(), { includeSizeTimestamp: true });
    await vi.waitFor(() => expect(mocks.hasActiveGitOperation).toHaveBeenCalled());
    for (const call of mocks.hasActiveGitOperation.mock.calls) {
      expect(call[0]).toBe(wt);
      expect(call[1]).toEqual(expect.objectContaining({ avoidMacGitInstallPrompt: true }));
    }
  });

  it('idle cleanup recheck checks active Git operations without launching Apple Git', async () => {
    const result = await cleanupIdleWorktrees({ baseRepo: repo, paths: [wt] }, baseDeps());
    expect(result.results[0]).toMatchObject({ ok: false, skippedReason: 'dirty' });
    expect(mocks.hasActiveGitOperation).toHaveBeenCalled();
    for (const call of mocks.hasActiveGitOperation.mock.calls) {
      expect(call[0]).toBe(wt);
      expect(call[1]).toEqual(expect.objectContaining({ avoidMacGitInstallPrompt: true }));
    }
  });
});
