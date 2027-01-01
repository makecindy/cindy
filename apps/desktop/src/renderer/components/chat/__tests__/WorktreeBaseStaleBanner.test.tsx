// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from '@/lib/toast';
import type { WorktreeMeta } from '@/lib/worktree.types';
import type { WorktreeBaseStaleCode, WorktreeBaseStatus } from '../../../../shared/worktreeBaseRefresh';

const mocks = vi.hoisted(() => ({
  worktree: null as WorktreeMeta | null,
  refreshWorktreeForSession: vi.fn(),
  baseStatus: vi.fn(),
  refreshBase: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { target?: string; count?: number }) => {
      const parts = [key];
      if (options?.target !== undefined) parts.push(options.target);
      if (options?.count !== undefined) parts.push(String(options.count));
      return parts.join('|');
    },
  }),
}));

vi.mock('@/contexts/WorktreeContext', () => ({
  useWorktreeForSession: () => mocks.worktree,
  useRefreshWorktreeForSession: () => mocks.refreshWorktreeForSession,
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeBaseStaleBanner } from '../WorktreeBaseStaleBanner';

const DEMO_WORKTREE: WorktreeMeta = {
  sessionId: 'sess-demo',
  name: 'calm-otter',
  path: '/workspace/demo/.cindy-worktrees/calm-otter',
  baseRepo: '/workspace/demo',
  branch: 'cindy/calm-otter',
  sourceBranch: 'refs/remotes/origin/main',
  createdAt: '2026-12-28T00:00:00.000Z',
};

function staleStatus(code: WorktreeBaseStaleCode, overrides?: Partial<Extract<WorktreeBaseStatus, { state: 'stale' }>>): WorktreeBaseStatus {
  return {
    state: 'stale',
    sourceBranch: 'refs/remotes/origin/main',
    branch: 'cindy/calm-otter',
    name: 'calm-otter',
    staleBase: {
      code,
      remote: 'origin',
      remoteBranch: 'main',
      targetRef: 'refs/remotes/origin/main',
      baseCommit: '1111111111111111111111111111111111111111',
      errorSummary: "fatal: unable to access 'https://[REDACTED]@git.example.test/org/app.git': Could not resolve host",
      recordedAt: '2026-12-28T00:00:00.000Z',
    },
    ...overrides,
  };
}

function mount(props?: { sessionId?: string; busy?: boolean }) {
  return render(
    <Tooltip.Provider>
      <WorktreeBaseStaleBanner sessionId={props?.sessionId ?? 'sess-demo'} busy={props?.busy ?? false} />
    </Tooltip.Provider>,
  );
}

describe('WorktreeBaseStaleBanner', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocks.worktree = DEMO_WORKTREE;
    mocks.baseStatus.mockResolvedValue(staleStatus('network'));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      worktreeBaseStatus: mocks.baseStatus,
      worktreeRefreshBase: mocks.refreshBase,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('skips IPC query and renders nothing when session has no worktree', () => {
    mocks.worktree = null;
    mount();
    expect(mocks.baseStatus).not.toHaveBeenCalled();
    expect(screen.queryByTestId('worktree-base-stale-banner')).toBeNull();
  });

  it.each([
    ['network', 'chat.worktreeBaseStaleBanner.reasons.network', 'chat.worktreeBaseStaleBanner.hints.network'],
    ['auth', 'chat.worktreeBaseStaleBanner.reasons.auth', 'chat.worktreeBaseStaleBanner.hints.auth'],
    ['timeout', 'chat.worktreeBaseStaleBanner.reasons.timeout', 'chat.worktreeBaseStaleBanner.hints.timeout'],
    ['not-on-remote', 'chat.worktreeBaseStaleBanner.reasons.notOnRemote', 'chat.worktreeBaseStaleBanner.hints.notOnRemote'],
    ['local-ahead', 'chat.worktreeBaseStaleBanner.reasons.localAhead', 'chat.worktreeBaseStaleBanner.hints.localAhead'],
  ] as const)('renders reason, remediation hint, and collapsible error details for %s', async (code, reasonKey, hintKey) => {
    mocks.baseStatus.mockResolvedValue(staleStatus(code));
    mount();

    const banner = await screen.findByTestId('worktree-base-stale-banner');
    expect(banner.textContent).toContain(`${reasonKey}|origin/main`);
    expect(banner.textContent).toContain(`${hintKey}|origin/main`);

    fireEvent.click(screen.getByText('chat.worktreeBaseStaleBanner.showDetails'));
    expect(banner.textContent).toContain('Could not resolve host');
  });

  it('fast-forwards on retry, clears banner, refreshes worktree, and shows success toast', async () => {
    mocks.refreshBase.mockResolvedValue({
      ok: true,
      status: 'updated',
      updatedCommits: 3,
      targetRef: 'refs/remotes/origin/main',
    });
    mount();

    fireEvent.click(await screen.findByText('chat.worktreeBaseStaleBanner.retryAction'));
    await waitFor(() => expect(screen.queryByTestId('worktree-base-stale-banner')).toBeNull());
    expect(mocks.refreshBase).toHaveBeenCalledWith('sess-demo');
    expect(mocks.refreshWorktreeForSession).toHaveBeenCalledWith('sess-demo');
    expect(toast.success).toHaveBeenCalledWith('chat.worktreeBaseStaleBanner.updatedWithCount|origin/main|3');
  });

  it('shows blocked explanation inline when fetch succeeds but worktree has local changes', async () => {
    mocks.refreshBase.mockResolvedValue({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'dirty',
      targetRef: 'refs/remotes/origin/main',
      behindCommits: 2,
    });
    mount();

    fireEvent.click(await screen.findByText('chat.worktreeBaseStaleBanner.retryAction'));
    await waitFor(() => {
      const banner = screen.getByTestId('worktree-base-stale-banner');
      expect(banner.textContent).toContain('chat.worktreeBaseStaleBanner.fetchedNotFastForwardedTitle|origin/main');
      expect(banner.textContent).toContain('chat.worktreeBaseStaleBanner.blocked.dirty');
    });
    expect(toast.warning).toHaveBeenCalledWith('chat.worktreeBaseStaleBanner.blocked.dirty');
  });

  it('updates displayed reason when retry fetch fails with a new classification', async () => {
    mocks.refreshBase.mockResolvedValue({
      ok: false,
      status: 'fetch-failed',
      staleBase: {
        code: 'auth',
        remote: 'origin',
        remoteBranch: 'main',
        targetRef: 'refs/remotes/origin/main',
        errorSummary: 'fatal: Authentication failed',
        recordedAt: '2026-12-28T00:05:00.000Z',
      },
    });
    mount();

    fireEvent.click(await screen.findByText('chat.worktreeBaseStaleBanner.retryAction'));
    await waitFor(() => {
      expect(screen.getByTestId('worktree-base-stale-banner').textContent).toContain(
        'chat.worktreeBaseStaleBanner.reasons.auth|origin/main',
      );
    });
    expect(toast.error).toHaveBeenCalledWith('chat.worktreeBaseStaleBanner.reasons.auth|origin/main');
  });

  it('disables retry while session is busy and remembers dismissal for the same stale signature', async () => {
    mount({ busy: true });
    const retryBtn = (await screen.findByText('chat.worktreeBaseStaleBanner.retryAction')).closest('button')!;
    expect(retryBtn.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('chat.worktreeBaseStaleBanner.dismissTitle'));
    expect(screen.queryByTestId('worktree-base-stale-banner')).toBeNull();

    cleanup();
    mount({ busy: false });
    await waitFor(() => expect(mocks.baseStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId('worktree-base-stale-banner')).toBeNull();
  });

  it('resets retrying state when switching sessions while a retry request is still in flight', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    mocks.refreshBase
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: 'up-to-date',
        targetRef: 'refs/remotes/origin/main',
      });

    const view = mount({ sessionId: 'sess-a' });
    fireEvent.click(await screen.findByText('chat.worktreeBaseStaleBanner.retryAction'));
    expect(await screen.findByText('chat.worktreeBaseStaleBanner.retrying')).toBeTruthy();

    view.rerender(
      <Tooltip.Provider>
        <WorktreeBaseStaleBanner sessionId="sess-b" busy={false} />
      </Tooltip.Provider>,
    );

    const retryBtnB = (await screen.findByText('chat.worktreeBaseStaleBanner.retryAction')).closest('button')!;
    expect(retryBtnB.disabled).toBe(false);

    resolveFirst?.({
      ok: false,
      status: 'fetched-not-fast-forwarded',
      blockedReason: 'dirty',
      targetRef: 'refs/remotes/origin/main',
    });

    fireEvent.click(retryBtnB);
    await waitFor(() => expect(mocks.refreshBase).toHaveBeenCalledWith('sess-b'));
    await waitFor(() => expect(screen.queryByTestId('worktree-base-stale-banner')).toBeNull());
  });
});
