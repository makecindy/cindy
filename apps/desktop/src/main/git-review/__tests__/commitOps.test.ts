import { beforeEach, describe, expect, it, vi } from 'vitest';

import { commitStagedChanges } from '../commitOps.js';
import { GitRunError, runGit } from '../gitRunner.js';
import type { ReviewScope, ReviewStatus } from '../types.js';

vi.mock('../gitRunner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gitRunner.js')>()),
  runGit: vi.fn(),
}));

const scope: ReviewScope = {
  vcs: 'git',
  sessionId: 's1',
  workdir: '/repo',
  worktreePath: null,
  workingDir: '/repo',
  repoRoot: '/repo',
  branch: 'main',
  headOid: '1111111111111111111111111111111111111111',
  isDetached: false,
  isUnborn: false,
  source: 'workingDir',
  aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
  disabledReason: null,
  disabledMessage: null,
  resolutionChain: [],
};

const status: ReviewStatus = {
  scope,
  files: [],
  stagedCount: 1,
  unstagedCount: 0,
  untrackedCount: 0,
  unmergedCount: 0,
  inProgress: [],
  writeDisabledReasons: [],
  dirty: true,
};

function rejectCommit(failure: { stdout: string; stderr: string; timeoutMs?: number; message?: string }) {
  vi.mocked(runGit).mockRejectedValueOnce(
    new GitRunError({ args: ['commit', '-F', '-'], exitCode: failure.timeoutMs ? null : 1, ...failure }),
  );
  return commitStagedChanges(scope, status, 'message');
}

describe('commit failure output', () => {
  beforeEach(() => vi.mocked(runGit).mockReset());

  it('keeps both output streams when a check writes to each', async () => {
    await expect(
      rejectCommit({ stdout: 'file.txt: 1 problem\n', stderr: 'check failed\n' }),
    ).rejects.toMatchObject({ kind: 'commit-failed', message: 'file.txt: 1 problem\ncheck failed' });
  });

  it('uses whichever stream has content', async () => {
    await expect(rejectCommit({ stdout: 'only stdout\n', stderr: ' \n' })).rejects.toMatchObject({
      message: 'only stdout',
    });
    await expect(rejectCommit({ stdout: '', stderr: 'only stderr\n' })).rejects.toMatchObject({
      message: 'only stderr',
    });
  });

  it('reports the timeout together with the output collected before it', async () => {
    await expect(
      rejectCommit({ stdout: '', stderr: 'running checks\n', timeoutMs: 120_000, message: 'git commit timed out' }),
    ).rejects.toMatchObject({ kind: 'commit-failed', message: 'git commit timed out\nrunning checks' });
  });

  it('falls back to the git error when nothing was printed', async () => {
    await expect(rejectCommit({ stdout: '', stderr: '', message: 'git commit exited' })).rejects.toMatchObject({
      message: 'git commit exited',
    });
  });

  it('keeps git add failures and spawn failures as generic errors', async () => {
    vi.mocked(runGit).mockRejectedValueOnce(
      new GitRunError({ args: ['add', '-A', '--', ':/'], exitCode: 1, stdout: '', stderr: 'add failed\n' }),
    );
    await expect(
      commitStagedChanges(scope, status, 'message', { includeUnstaged: true }),
    ).rejects.toMatchObject({ kind: 'generic', message: 'add failed' });

    vi.mocked(runGit).mockRejectedValueOnce(
      new GitRunError({ args: ['commit', '-F', '-'], exitCode: null, stdout: '', stderr: '', message: 'spawn ENOENT' }),
    );
    await expect(commitStagedChanges(scope, status, 'message')).rejects.toMatchObject({
      kind: 'generic',
      message: 'spawn ENOENT',
    });
  });
});
