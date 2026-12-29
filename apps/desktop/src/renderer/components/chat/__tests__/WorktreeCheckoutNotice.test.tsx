// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, expect, it, vi } from 'vitest';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import common from '@/i18n/locales/en/common.json';
import { WorktreeCheckoutNotice } from '../WorktreeCheckoutNotice';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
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

it('keeps the project readable on failure and checks out only the currently displayed recovery', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: common } } });
  const meta = (generation: string) => ({
    sessionId: 'task', path: '/repo/.cindy-worktrees/old', name: 'old', branch: 'cindy/old',
    pendingCommit: 'a'.repeat(40), generation, recoveryKey: 'recovered-project-' + generation,
  });
  let current = meta('first');
  let notify: ((event: { sessionId: string }) => void) | undefined;
  let finish!: (reply: { ok: boolean }) => void;
  const checkout = vi.fn().mockRejectedValueOnce(new Error('busy'))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('electronAPI', {
    worktreeListAll: async () => [current], worktreeGetForSession: async () => current,
    worktreeCheckoutRecovered: checkout,
    onWorktreeChanged: (listener: typeof notify) => { notify = listener; return () => { notify = undefined; }; },
  });
  const view = (busy = false) => <WorktreeProvider><I18nextProvider i18n={i18n}>
    <WorktreeCheckoutNotice sessionId="task" busy={busy} />
  </I18nextProvider></WorktreeProvider>;
  const first = render(view());
  const button = () => screen.getByRole('button', { name: 'Create new worktree now' });
  expect((await screen.findByRole('status')).textContent).toContain('main project folder');
  fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
  expect(screen.queryByRole('status')).toBeNull();
  expect(checkout).not.toHaveBeenCalled();
  first.unmount();
  const next = render(view(true));
  await act(async () => notify?.({ sessionId: 'task' }));
  expect(screen.queryByRole('status')).toBeNull();
  current = meta('second');
  await act(async () => notify?.({ sessionId: 'task' }));
  expect(button().hasAttribute('disabled')).toBe(true);
  next.rerender(view());
  fireEvent.click(button());
  expect(await screen.findByText(common.chat.recoveredWorktree.failed)).toBeTruthy();
  fireEvent.click(button());
  fireEvent.click(button());
  expect(checkout.mock.calls).toEqual([['task', 'second'], ['task', 'second']]);
  await act(async () => finish({ ok: true }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
});
