// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from '@/lib/toast';
import { worktreeRestoreRecheckKey } from '@cindy/maker-shared/agent-input-projection';
import { sharedTaskHostPeer } from '@cindy/device-link';

const mocks = vi.hoisted(() => ({
  addSessionAttention: vi.fn(),
  refreshWorktreeForSession: vi.fn(),
  restoreForSession: vi.fn(),
  restoreStatus: vi.fn(),
  retry: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string; message?: string }) => {
      if (options?.name !== undefined) return `${key}|${options.name}`;
      if (options?.message !== undefined) return `${key}|${options.message}`;
      return key;
    },
  }),
}));
vi.mock('@/contexts/WorktreeContext', () => ({
  useRefreshWorktreeForSession: () => mocks.refreshWorktreeForSession,
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  addSessionAttention: mocks.addSessionAttention,
  clearSessionAttention: vi.fn(),
}));
vi.mock('@/hooks/usePendingAlertAttention', () => ({
  refreshPendingAlerts: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeRestoreBanner } from '../WorktreeRestoreBanner';

const WORKTREE_PATH = '/repo/.cindy-worktrees/bold-hertz';
const RECYCLED = { state: 'restorable', worktreePath: WORKTREE_PATH, hasSnapshot: false };

function banner(sessionId: string, deviceId?: string, online = true, recheckKey?: string | null, eligible?: boolean) {
  return (
    <Tooltip.Provider>
      <WorktreeRestoreBanner sessionId={sessionId} deviceId={deviceId} online={online} recheckKey={recheckKey} canContinueInTemporaryWorkspace={eligible} />
    </Tooltip.Provider>
  );
}

function mountBanner(sessionId = 's1', deviceId?: string) {
  return render(banner(sessionId, deviceId));
}

async function expectNoBannerAfterStatusCheck(callCount: number) {
  await waitFor(() => expect(mocks.restoreStatus).toHaveBeenCalledTimes(callCount));
  await Promise.resolve();
  expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
}

describe('WorktreeRestoreBanner', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.restoreStatus.mockResolvedValue(RECYCLED);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: { input: { retryLastError: mocks.retry } },
      worktreeRestoreStatus: mocks.restoreStatus,
      worktreeRestoreForSession: mocks.restoreForSession,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('hides temporary continuation when the base repository or branch inventory cannot be verified', async () => {
    mocks.restoreStatus.mockResolvedValue({ state: 'gone', worktreePath: WORKTREE_PATH });
    render(banner('s1', undefined, true, 'attempt', true));
    await expectNoBannerAfterStatusCheck(1);
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('requires explicit eligibility even on the local desktop and hides a revoked offer', async () => {
    mocks.restoreStatus.mockResolvedValue({ state: 'gone', worktreePath: WORKTREE_PATH, confirmedMissing: true });
    const view = render(banner('s1', undefined, true, 'attempt'));
    await expectNoBannerAfterStatusCheck(1);
    view.rerender(banner('s1', undefined, true, 'attempt', true));
    await screen.findByText('chat.worktreeRestoreBanner.temporaryAction');
    view.rerender(banner('s1', undefined, true, 'attempt', false));
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('rechecks the latest blocked send immediately when the initial status check is still deferred', async () => {
    vi.useFakeTimers();
    try {
      mocks.restoreStatus.mockResolvedValue({ state: 'gone', worktreePath: WORKTREE_PATH, confirmedMissing: true });
      const view = render(banner('s1', undefined, true, 'first', true));
      view.rerender(banner('s2', undefined, true, 'second', true));
      expect(mocks.restoreStatus).not.toHaveBeenCalled();

      view.rerender(banner('s2', undefined, true, 'latest', true));
      expect(mocks.restoreStatus.mock.calls).toEqual([['s2']]);
      await act(async () => { await vi.advanceTimersByTimeAsync(32); });
      expect(mocks.restoreStatus).toHaveBeenCalledTimes(1);
      expect(mocks.retry).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(screen.getByText('chat.worktreeRestoreBanner.temporaryAction')); });
      expect(mocks.retry.mock.calls).toEqual([['s2', { temporaryWorktreeFailureId: 'latest' }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers a temporary workspace only after a local blocked send and waits for a click', async () => {
    mocks.restoreStatus.mockResolvedValue({ state: 'gone', worktreePath: WORKTREE_PATH, confirmedMissing: true });
    const view = mountBanner();
    await expectNoBannerAfterStatusCheck(1);
    view.rerender(banner('s1', undefined, true, 'attempt', true));
    const action = await screen.findByText('chat.worktreeRestoreBanner.temporaryAction');
    expect(mocks.retry).not.toHaveBeenCalled();
    mocks.retry.mockRejectedValueOnce(new Error('failed'));
    fireEvent.click(action);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('chat.worktreeRestoreBanner.temporaryFailed'));
    expect(mocks.retry.mock.calls).toEqual([['s1', { temporaryWorktreeFailureId: 'attempt' }]]);
    fireEvent.click(action);
    await waitFor(() => expect(screen.queryByTestId('worktree-restore-banner')).toBeNull());
    expect(mocks.restoreForSession).not.toHaveBeenCalled();
  });

  it('keeps the queue untouched on dismissal or when connected to a separate Host', async () => {
    mocks.restoreStatus.mockResolvedValue({ state: 'gone', worktreePath: WORKTREE_PATH, confirmedMissing: true });
    const view = render(banner('s1', undefined, true, 'attempt', true));
    fireEvent.click(await screen.findByLabelText('chat.worktreeRestoreBanner.dismissTitle'));
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
    window.electronAPI.hostClientMode = true;
    view.rerender(banner('s1', undefined, true, 'new-attempt', true));
    await expectNoBannerAfterStatusCheck(2);
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('queries and restores on the device that owns the session', async () => {
    const invoke = vi.fn().mockResolvedValueOnce(RECYCLED).mockResolvedValueOnce({ ok: true });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    mountBanner('s1', 'home-pc');
    fireEvent.click(await screen.findByText('chat.worktreeRestoreBanner.restoreAction'));
    await waitFor(() => expect(screen.queryByTestId('worktree-restore-banner')).toBeNull());
    expect(invoke.mock.calls).toEqual([
      ['home-pc', 'worktree:restore-status', ['s1']],
      ['home-pc', 'worktree:restore-for-session', ['s1']],
    ]);
    expect(mocks.restoreStatus).not.toHaveBeenCalled();
  });

  it('never checks a shared-task host or this computer for the guest\'s worktree', async () => {
    const invoke = vi.fn().mockResolvedValue(RECYCLED);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    const view = render(banner('s1', peer, false));
    view.rerender(banner('s1', peer, true, 'workdir-failure'));
    await act(async () => {});
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(mocks.restoreStatus).not.toHaveBeenCalled();
  });

  it('delivers reversed restore replies to their original task banners', async () => {
    const first = Promise.withResolvers<{ ok: false; reason: string }>();
    const second = Promise.withResolvers<{ ok: true }>();
    mocks.restoreForSession.mockImplementation((id: string) => id === 'first' ? first.promise : second.promise);
    const a = mountBanner('first');
    const b = mountBanner('second');
    for (const view of [a, b]) {
      fireEvent.click(await within(view.container).findByText('chat.worktreeRestoreBanner.restoreAction'));
    }
    await act(async () => second.resolve({ ok: true }));
    expect(within(b.container).queryByTestId('worktree-restore-banner')).toBeNull();
    await act(async () => first.resolve({ ok: false, reason: 'references-unverified' }));
    expect(within(a.container).getByText('chat.worktreeRestoreBanner.restoreAction')).toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith(
      'chat.worktreeRestoreBanner.failed|chat.worktreeRestoreBanner.failures.referencesUnverified',
    );
    expect(mocks.refreshWorktreeForSession.mock.calls).toEqual([['second']]);
    expect(mocks.restoreForSession.mock.calls).toEqual([['first'], ['second']]);
  });

  it.each([
    ['WORKTREE_REFERENCES_UNVERIFIED', 'referencesUnverified'],
    ['WORKTREE_IN_USE', 'inUse'],
    ['WORKTREE_STATE_CHANGED', 'stateChanged'],
  ])('reports the Host refusal %s after Electron serializes the IPC error', async (code, failureKey) => {
    mocks.restoreForSession.mockRejectedValueOnce(new Error(
      `Error invoking remote method 'worktree:restore-for-session': Error: [${code}] Host refused the restore`,
    ));
    mountBanner();
    fireEvent.click(await screen.findByText('chat.worktreeRestoreBanner.restoreAction'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      `chat.worktreeRestoreBanner.failed|chat.worktreeRestoreBanner.failures.${failureKey}`,
    ));
    expect(screen.getByText('chat.worktreeRestoreBanner.restoreAction')).toBeTruthy();
  });

  it('shows the restore action when the device reconnects with the same session open', async () => {
    const invoke = vi.fn().mockResolvedValue(RECYCLED);
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const view = render(banner('s1', 'home-pc', false));
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();

    view.rerender(banner('s1', 'home-pc', true));
    expect(await screen.findByText('chat.worktreeRestoreBanner.restoreAction')).toBeTruthy();
    expect(invoke.mock.calls).toEqual([['home-pc', 'worktree:restore-status', ['s1']]]);
  });

  it('ignores a restore timeout after reconnect confirms the worktree is present', async () => {
    let failRestore!: (error: Error) => void;
    const pendingRestore = new Promise((_, reject) => { failRestore = reject; });
    const invoke = vi.fn()
      .mockResolvedValueOnce(RECYCLED)
      .mockReturnValueOnce(pendingRestore)
      .mockResolvedValueOnce({ state: 'present', worktreePath: WORKTREE_PATH });
    Object.assign(window.electronAPI, { deviceLink: { invoke } });
    const view = mountBanner('s1', 'home-pc');
    fireEvent.click(await screen.findByText('chat.worktreeRestoreBanner.restoreAction'));
    view.rerender(banner('s1', 'home-pc', false));
    await act(async () => view.rerender(banner('s1', 'home-pc', true)));
    expect(invoke.mock.calls).toEqual([
      ['home-pc', 'worktree:restore-status', ['s1']],
      ['home-pc', 'worktree:restore-for-session', ['s1']],
      ['home-pc', 'worktree:restore-status', ['s1']],
    ]);
    await act(async () => failRestore(new Error('timeout')));
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('names the recycled worktree and stays closed after the user dismisses it', async () => {
    const first = mountBanner();
    const banner = await screen.findByTestId('worktree-restore-banner');
    expect(banner.textContent).toContain('chat.worktreeRestoreBanner.text|bold-hertz');
    expect(mocks.addSessionAttention).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText('chat.worktreeRestoreBanner.dismissTitle'));
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
    first.unmount();

    mountBanner();
    await expectNoBannerAfterStatusCheck(2);
    expect(mocks.addSessionAttention).toHaveBeenCalledTimes(1);

    cleanup();
    mountBanner('s2');
    expect(await screen.findByTestId('worktree-restore-banner')).toBeTruthy();
  });

  it('shows the notice again when the worktree is recycled again after being restored', async () => {
    const first = mountBanner();
    await screen.findByTestId('worktree-restore-banner');
    fireEvent.click(screen.getByLabelText('chat.worktreeRestoreBanner.dismissTitle'));
    first.unmount();

    mocks.restoreStatus.mockResolvedValue({ state: 'present', worktreePath: WORKTREE_PATH });
    const restored = mountBanner();
    await expectNoBannerAfterStatusCheck(2);
    restored.unmount();

    mocks.restoreStatus.mockResolvedValue(RECYCLED);
    mountBanner();
    expect(await screen.findByTestId('worktree-restore-banner')).toBeTruthy();
  });

  it('still surfaces an unapplied snapshot after the missing-directory notice was dismissed', async () => {
    const first = mountBanner();
    await screen.findByTestId('worktree-restore-banner');
    fireEvent.click(screen.getByLabelText('chat.worktreeRestoreBanner.dismissTitle'));
    first.unmount();

    mocks.restoreStatus.mockResolvedValue({
      state: 'present',
      worktreePath: WORKTREE_PATH,
      hasSnapshot: true,
    });
    mountBanner();
    const banner = await screen.findByTestId('worktree-restore-banner');
    expect(banner.textContent).toContain(
      'chat.worktreeRestoreBanner.textPendingSnapshot|bold-hertz',
    );
  });

  it('restores locally, hides the banner, and refreshes the session worktree on success', async () => {
    mocks.restoreForSession.mockResolvedValueOnce({ ok: true, snapshotApplied: true });
    mountBanner('s1');

    fireEvent.click(await screen.findByText('chat.worktreeRestoreBanner.restoreAction'));

    await waitFor(() => expect(screen.queryByTestId('worktree-restore-banner')).toBeNull());
    expect(mocks.restoreForSession).toHaveBeenCalledWith('s1');
    expect(mocks.refreshWorktreeForSession).toHaveBeenCalledWith('s1');
    expect(toast.success).toHaveBeenCalledWith('chat.worktreeRestoreBanner.restored');
  });

  it('switches to pending snapshot state and keeps retry available when snapshot apply fails', async () => {
    mocks.restoreForSession
      .mockResolvedValueOnce({ ok: true, snapshotApplied: false })
      .mockResolvedValueOnce({ ok: true, snapshotApplied: true });
    mountBanner('s1');

    fireEvent.click(await screen.findByText('chat.worktreeRestoreBanner.restoreAction'));

    const retryButton = await screen.findByText('chat.worktreeRestoreBanner.applySnapshotAction');
    const banner = screen.getByTestId('worktree-restore-banner');
    expect(banner.textContent).toContain(
      'chat.worktreeRestoreBanner.textPendingSnapshot|bold-hertz',
    );
    expect(toast.warning).toHaveBeenCalledWith('chat.worktreeRestoreBanner.restoredNoSnapshot');
    expect(mocks.refreshWorktreeForSession).toHaveBeenCalledWith('s1');

    fireEvent.click(retryButton);

    await waitFor(() => expect(screen.queryByTestId('worktree-restore-banner')).toBeNull());
    expect(mocks.restoreForSession).toHaveBeenNthCalledWith(2, 's1');
    expect(toast.success).toHaveBeenCalledWith('chat.worktreeRestoreBanner.restored');
  });

  it('keeps the banner visible and shows the mapped error when local restore fails or rejects', async () => {
    mocks.restoreForSession
      .mockRejectedValueOnce(new Error('DbClient not ready'))
      .mockResolvedValueOnce({ ok: false, reason: 'git-error' });
    mountBanner('s1');

    fireEvent.click(await screen.findByText('chat.worktreeRestoreBanner.restoreAction'));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'chat.worktreeRestoreBanner.failed|chat.worktreeRestoreBanner.failures.unknown',
      ),
    );
    expect(screen.getByTestId('worktree-restore-banner')).toBeTruthy();
    expect(mocks.refreshWorktreeForSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('chat.worktreeRestoreBanner.restoreAction'));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'chat.worktreeRestoreBanner.failed|chat.worktreeRestoreBanner.failures.gitError',
      ),
    );
    expect(screen.getByTestId('worktree-restore-banner')).toBeTruthy();
    expect(mocks.refreshWorktreeForSession).not.toHaveBeenCalled();
  });

  it('stays hidden for a recycled worktree that sending a message can rebuild', async () => {
    mocks.restoreStatus.mockResolvedValue({ ...RECYCLED, autoRestoreFailed: false });
    mountBanner();
    await expectNoBannerAfterStatusCheck(1);
    expect(mocks.addSessionAttention).not.toHaveBeenCalled();
  });

  it('rechecks after a refused send and shows why the automatic rebuild failed, despite an old dismissal', async () => {
    const legacy = mountBanner();
    await screen.findByTestId('worktree-restore-banner');
    fireEvent.click(screen.getByLabelText('chat.worktreeRestoreBanner.dismissTitle'));
    legacy.unmount();

    mocks.restoreStatus.mockResolvedValue({ ...RECYCLED, autoRestoreFailed: false });
    const view = render(banner('s1', undefined, true, null));
    await expectNoBannerAfterStatusCheck(2);

    mocks.restoreStatus.mockResolvedValue({ ...RECYCLED, autoRestoreFailed: true });
    const error = 'WORKDIR_MISSING: working directory is missing for session s1';
    const recovery = { kind: 'queue-head', clientId: 'message', workdirFailureId: 'first' };
    view.rerender(banner('s1', undefined, true, worktreeRestoreRecheckKey(error, recovery)));
    const shown = await screen.findByTestId('worktree-restore-banner');
    expect(shown.textContent).toContain('chat.worktreeRestoreBanner.textAutoRestoreFailed|bold-hertz');
    expect(screen.getByText('chat.worktreeRestoreBanner.restoreAction')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('chat.worktreeRestoreBanner.dismissTitle'));
    expect(screen.queryByTestId('worktree-restore-banner')).toBeNull();
    view.rerender(banner('s1', undefined, true, worktreeRestoreRecheckKey(error, { ...recovery })));
    await expectNoBannerAfterStatusCheck(3);
    view.rerender(banner('s1', undefined, true, worktreeRestoreRecheckKey(error, { ...recovery, workdirFailureId: 'second' })));
    expect(await screen.findByTestId('worktree-restore-banner')).toBeTruthy();
    view.unmount();
    mountBanner();
    expect(await screen.findByTestId('worktree-restore-banner')).toBeTruthy();
  });

  it('cancels deferred status check on rapid session switch and falls back when rAF is paused in background windows', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 99));
      vi.stubGlobal('cancelAnimationFrame', vi.fn());

      const view = render(banner('rapid-s1'));
      expect(mocks.restoreStatus).not.toHaveBeenCalled();

      view.rerender(banner('rapid-s2'));
      expect(mocks.restoreStatus).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(32);
      });
      expect(mocks.restoreStatus).toHaveBeenCalledTimes(1);
      expect(mocks.restoreStatus).toHaveBeenCalledWith('rapid-s2');
      expect(screen.getByTestId('worktree-restore-banner')).toBeTruthy();
      expect(mocks.addSessionAttention).toHaveBeenCalledWith('rapid-s2', 'error');
      view.unmount();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
