// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { WorktreeCheckoutNotice } from '../WorktreeCheckoutNotice';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { branch: string }) => options?.branch ?? key,
  }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows only the selected reservation from the workspace snapshot and clears it after checkout', async () => {
  const pending = {
    sessionId: 'pending',
    path: '/repo/.cindy-worktrees/pending',
    branch: 'cindy/reserved',
    pendingCommit: 'a'.repeat(40),
  };
  const immediate = {
    sessionId: 'immediate',
    path: '/repo/.cindy-worktrees/immediate',
    branch: 'cindy/immediate',
  };
  const worktreeListAll = vi.fn().mockResolvedValue([pending, immediate]);
  const worktreeGetForSession = vi.fn().mockResolvedValue({
    sessionId: pending.sessionId,
    path: pending.path,
    branch: pending.branch,
  });
  let notify: ((event: { sessionId: string }) => void) | undefined;
  vi.stubGlobal('electronAPI', {
    worktreeListAll,
    worktreeGetForSession,
    onWorktreeChanged: (listener: typeof notify) => {
      notify = listener;
      return () => { notify = undefined; };
    },
  });

  const notice = (sessionId: string) => (
    <WorktreeProvider>
      <WorktreeCheckoutNotice sessionId={sessionId} />
    </WorktreeProvider>
  );
  const view = render(notice('pending'));
  expect((await screen.findByRole('status')).textContent).toContain('cindy/reserved');
  view.rerender(notice('immediate'));
  expect(screen.queryByRole('status')).toBeNull();
  view.rerender(notice('pending'));
  expect(screen.getByRole('status').textContent).toContain('cindy/reserved');

  view.unmount();
  expect(notify).toBeUndefined();
  render(notice('pending'));
  expect((await screen.findByRole('status')).textContent).toContain('cindy/reserved');
  await act(async () => notify?.({ sessionId: 'pending' }));
  expect(screen.queryByRole('status')).toBeNull();
  expect(worktreeListAll).toHaveBeenCalledTimes(2);
  expect(worktreeGetForSession).toHaveBeenCalledExactlyOnceWith('pending');
});
