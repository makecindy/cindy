import { beforeEach, describe, expect, it, vi } from 'vitest';

import { commitStagedChanges } from '../commitOps.js';
import { GitRunError, runGit } from '../gitRunner.js';
import type { ReviewScope, ReviewStatus } from '../types.js';

vi.mock('../gitRunner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gitRunner.js')>()),
  runGit: vi.fn(),
}));

const scope = { repoRoot: '/repo', disabledReason: null } as unknown as ReviewScope;
const status = { writeDisabledReasons: [], stagedCount: 1, dirty: true } as unknown as ReviewStatus;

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
});
