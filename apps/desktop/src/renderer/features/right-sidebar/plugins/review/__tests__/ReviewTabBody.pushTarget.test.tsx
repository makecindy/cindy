// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ReviewTabBody } from '../ReviewTabBody';

const h = vi.hoisted(() => ({
  confirm: vi.fn(),
  confirmThree: vi.fn(),
  shown: null as unknown,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { branch?: string; upstream?: string }) =>
      [key, options?.branch, options?.upstream].filter(Boolean).join(' '),
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm, confirmThree: h.confirmThree }),
}));
vi.mock('../useReviewSource', async (original) => ({
  ...(await original<object>()),
  useReviewSource: () => ({
    diffs: [], capped: null, loading: false, error: null, refresh: vi.fn(), isPartial: false,
    partialReasons: [], rawDiffCount: 0, lastTurnCount: 0, reviewData: h.shown, commitData: null,
    branchData: null, gitLoading: false, gitError: null, gitErrorCode: null,
    refreshGit: vi.fn(), setReviewData: vi.fn(),
  }),
}));

function review(branch: string, upstream: string | null) {
  return {
    scope: { vcs: 'git', sessionId: 's1', repoRoot: '/repo', branch, disabledReason: null,
      aheadBehind: { ahead: 1, behind: 0, upstream, stale: false } },
    status: { writeDisabledReasons: [], stagedCount: 1, unstagedCount: 0 },
    diffs: { staged: [], unstaged: [], capped: null },
    summary: { totalFiles: 1, stagedFiles: 1, unstagedFiles: 0 },
  };
}

const api = { get: vi.fn(), push: vi.fn(), commit: vi.fn(), commits: vi.fn(async () => ({ commits: [] })) };

beforeEach(() => {
  h.shown = review('x', 'origin/x');
  api.push.mockImplementation(async () => ({ kind: 'pushed', data: h.shown }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(window, { electronAPI: { ...window.electronAPI, platform: 'linux', gitReview: api } });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function openMenu() {
  render(
    <ReviewTabBody
      state={{ descriptor: { kind: 'staged' } } as never}
      ctx={{ sessionId: 's1', workdir: '/repo', patchState: vi.fn() } as never}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.review.topAction.label' }));
  return screen.findByRole('menuitem', { name: /review\.push\.submit/ });
}

it.each([
  ['x', 'origin/main'],
  ['x', 'origin/release'],
  ['x', 'origin/team/x'],
])('asks before pushing %s to %s and stops when declined', async (branch, upstream) => {
  api.get.mockResolvedValue(review(branch, upstream));
  h.confirm.mockResolvedValue(false);
  fireEvent.click(await openMenu());
  await waitFor(() => expect(h.confirm).toHaveBeenCalledOnce());
  expect(h.confirm.mock.calls[0][0].description).toContain(`${branch} ${upstream}`);
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(api.push).not.toHaveBeenCalled();

  h.confirm.mockResolvedValue(true);
  cleanup();
  fireEvent.click(await openMenu());
  await waitFor(() => expect(api.push).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1' }));
});

it.each([
  ['x', 'origin/x'],
  ['team/x', 'origin/team/x'],
  ['x', 'fork/x'],
  ['x', null],
])('pushes %s to %s without asking', async (branch, upstream) => {
  api.get.mockResolvedValue(review(branch, upstream));
  fireEvent.click(await openMenu());
  await waitFor(() => expect(api.push).toHaveBeenCalledOnce());
  expect(h.confirm).not.toHaveBeenCalled();
});

it('asks again when the target changes while the confirmation is open', async () => {
  api.get
    .mockResolvedValueOnce(review('x', 'origin/main'))
    .mockResolvedValue(review('x', 'origin/release'));
  h.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  fireEvent.click(await openMenu());
  await waitFor(() => expect(h.confirm).toHaveBeenCalledTimes(2));
  expect(h.confirm.mock.calls[1][0].description).toContain('x origin/release');
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  expect(api.push).not.toHaveBeenCalled();
});

it('keeps the commit but asks before the push of commit-and-push', async () => {
  const data = review('x', 'origin/main');
  api.commit.mockResolvedValue({ data, commitOid: 'abc', stdout: '', stderr: '' });
  h.confirm.mockResolvedValue(false);
  await openMenu();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'message' } });
  fireEvent.click(screen.getByRole('menuitem', { name: /submitAndPush/ }));
  await waitFor(() => expect(h.confirm).toHaveBeenCalledOnce());
  expect(api.commit).toHaveBeenCalledOnce();
  expect(api.push).not.toHaveBeenCalled();
});
