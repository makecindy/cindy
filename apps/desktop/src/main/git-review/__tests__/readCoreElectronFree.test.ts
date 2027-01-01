import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  throw new Error('git review read core must not load electron');
});

describe('git review read core module graph', () => {
  it('loads the read core, scope resolver core and SSH backend core without electron', async () => {
    const [readCore, scopeCore, sshCore, isolation, guestReview] = await Promise.all([
      import('../readCore.js'),
      import('../scopeResolverCore.js'),
      import('../sshReviewBackendCore.js'),
      import('../../git-snapshot/isolatedGitExec.js'),
      import('../guestReviewCore.js'),
    ]);

    expect(typeof readCore.readReviewData).toBe('function');
    expect(typeof readCore.resolveReviewOpenTarget).toBe('function');
    expect(typeof scopeCore.resolveReviewScope).toBe('function');
    expect(typeof sshCore.withSessionReviewExecution).toBe('function');
    expect(typeof isolation.snapshotGitIsolationArgs).toBe('function');
    expect(typeof guestReview.guestReviewReply).toBe('function');
    expect(typeof guestReview.guestReviewResult).toBe('function');
    expect(typeof guestReview.throwGuestReviewError).toBe('function');
  });

  it('reads a disabled scope through explicit dependencies', async () => {
    const { readReviewData } = await import('../readCore.js');
    const scope = {
      sessionId: 's1',
      source: 'none',
      repoRoot: null,
      disabledReason: 'no-repo',
      disabledMessage: 'No repository',
    } as never;
    const readStatus = vi.fn();

    const data = await readReviewData('s1', {}, {
      resolveScope: async () => scope,
      readStatus,
      readDiffs: vi.fn(),
    });

    expect(readStatus).not.toHaveBeenCalled();
    expect(data.status).toBeNull();
    expect(data.summary).toMatchObject({ sessionId: 's1', disabledReason: 'no-repo', dirty: false, totalFiles: 0 });
  });
});
