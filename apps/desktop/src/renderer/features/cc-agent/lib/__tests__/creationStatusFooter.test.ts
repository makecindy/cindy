import { describe, expect, it } from 'vitest';
import { resolveCreationStatusFooterMode } from '../creationStatusFooter';

describe('resolveCreationStatusFooterMode', () => {
  it('shows live worktree progress instead of static preview status for local worktree previews', () => {
    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: true,
        localCreationPreviewKind: 'worktree',
        worktreeCreation: {
          status: 'creating',
          name: 'earnest-mirzakhani',
          progress: {
            phase: 'cloning',
            percent: 45,
            filesDone: 135_000,
            filesTotal: 300_000,
            bytesText: '36.8/81.7 GiB',
          },
        },
      }),
    ).toBe('worktree-progress');
  });

  it('falls back to preview status once worktree creation finishes or for non-worktree previews', () => {
    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: true,
        localCreationPreviewKind: 'worktree',
        worktreeCreation: undefined,
      }),
    ).toBe('preview-status');

    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: true,
        localCreationPreviewKind: 'task',
        worktreeCreation: { status: 'creating', name: 'ignored' },
      }),
    ).toBe('preview-status');

    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: true,
        localCreationPreviewKind: undefined,
        worktreeCreation: undefined,
      }),
    ).toBe('preview-status');
  });

  it('keeps standard worktree progress and failed/idle fallthrough intact', () => {
    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: false,
        worktreeCreation: { status: 'creating', name: 'feat-a' },
      }),
    ).toBe('worktree-progress');

    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: false,
        worktreeCreation: { status: 'failed', name: 'feat-a', error: 'boom' },
      }),
    ).toBe('none');

    expect(
      resolveCreationStatusFooterMode({
        showCreationStatusFooter: false,
        worktreeCreation: undefined,
      }),
    ).toBe('none');
  });
});
