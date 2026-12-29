// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { parseGitDiffs } from '../../../../../../main/git-review/diffParser';
import { discardTargetFromDiff } from '../../../../../../shared/gitReviewDiscardSnapshot';
import type { ReviewState } from '..';
import { ReviewTabBody } from '../ReviewTabBody';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows every discard failure and the parked link name even when Git returns stderr', async () => {
  const files = ['blocked.txt', 'nested/config.txt'];
  const patch = files.map((file) => [
    'diff --git a/' + file + ' b/' + file,
    '--- a/' + file,
    '+++ b/' + file,
    '@@ -1 +1 @@',
    '-before',
    '+after',
    '',
  ].join('\n')).join('');
  const unstaged = parseGitDiffs(patch, { source: 'unstaged' });
  const data = {
    scope: { vcs: 'git', repoRoot: '/fixture', workdir: '/fixture', branch: 'main', aheadBehind: { ahead: 0, behind: 0, upstream: null } },
    status: { files: [], writeDisabledReasons: [], unstagedCount: 2, stagedCount: 0 },
    diffs: { unstaged, staged: [] },
    summary: { dirty: true },
  };
  const parked = '.cindy-link-12345678-1234-1234-1234-123456789abc';
  const discardAll = vi.fn().mockResolvedValue({
    data,
    operation: {
      action: 'discard',
      succeeded: [],
      partial: false,
      failed: [
        { path: files[0], error: 'restore blocked: blocked.txt is a directory with files in it' },
        {
          path: files[1],
          error: 'the original link was not put back and is kept as ' + parked,
          stderr: 'fatal: index.lock is already present\nGit stopped',
        },
      ],
    },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    gitReview: {
      get: async () => data,
      commits: async () => ({ commits: [], branchBaseCandidates: [] }),
      discardAll,
    },
  });

  const state: ReviewState = {
    descriptor: { kind: 'unstaged' },
    messageSnapshot: null,
    jumpTarget: null,
    diffsExpanded: false,
    diffViewMode: 'unified',
    fileTreeVisible: false,
    wordWrap: false,
    wordDiff: false,
    hideWhitespace: false,
    richMarkdownPreview: false,
    branchBaseRef: null,
  };
  const { container } = render(
    <ConfirmDialogProvider>
      <ReviewTabBody state={state} ctx={{
        tabId: 'review',
        sessionId: 'discard-review-fixture',
        workdir: '/fixture',
        remoteHostId: null,
        patchState: vi.fn(),
        onVisibilityChange: vi.fn(),
        setCloseInterceptor: () => vi.fn(),
      }} />
    </ConfirmDialogProvider>,
  );

  fireEvent.click(await screen.findByRole('button', { name: 'rightSidebar.review.actions.discardAll' }));
  fireEvent.click(await screen.findByRole('button', { name: 'rightSidebar.review.discard.confirm.confirm' }));
  fireEvent.click(await screen.findByRole('button', { name: 'chat.errorBanner.networkShowRaw' }));
  expect(discardAll).toHaveBeenCalledWith({
    sessionId: 'discard-review-fixture',
    targets: unstaged.map(discardTargetFromDiff),
    expectedRepoRoot: '/fixture',
    ignoreWhitespace: false,
  });
  const details = container.querySelector('header pre');
  expect(details?.classList.contains('overflow-auto')).toBe(true);
  expect(details?.textContent?.split('\n')).toEqual([
    'blocked.txt: restore blocked: blocked.txt is a directory with files in it',
    'nested/config.txt: the original link was not put back and is kept as ' + parked + ' (fatal: index.lock is already present Git stopped)',
  ]);
});
