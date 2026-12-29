// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, expect, it, vi } from 'vitest';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import common from '@/i18n/locales/en/common.json';
import { WorktreeCheckoutNotice } from '../WorktreeCheckoutNotice';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows only the selected reservation from the workspace snapshot and clears it after checkout', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: common } }, interpolation: { escapeValue: false } });
  const pending = {
    name: 'reserved',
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
      <I18nextProvider i18n={i18n}>
        <WorktreeCheckoutNotice sessionId={sessionId} />
      </I18nextProvider>
    </WorktreeProvider>
  );
  const view = render(notice('pending'));
  expect((await screen.findByRole('status')).textContent).toContain('cindy/reserved');
  expect(screen.getByRole('status').textContent).toContain('Workspace reserved');
  expect(screen.getByRole('status').textContent).toContain('desktop actions');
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
