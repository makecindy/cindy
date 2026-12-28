// @vitest-environment jsdom
import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BranchWorktreeChip, WorktreeChipsRow, type CheckoutBranchView } from '../WorktreeChipsRow';
import { useCheckout } from '@/hooks/useCheckout';
import { WorkspaceCleanupEntryRow } from '../BranchWorkspaceSubpanes';
import type { WorkspaceClutterSummary } from '../../../../shared/worktreeWorkspaceClutter';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import { Tooltip } from '@/components/ui/tooltip';
import { writeWorktreeSparseProfilePref } from '@/lib/worktreeSparseProfilePref';
const render = (element: React.ReactElement) =>
  rtlRender(element, {
    wrapper: ({ children }) => <Tooltip.Provider>{children}</Tooltip.Provider>,
  });
const mocks = vi.hoisted(() => ({
  running: new Map<string, { isRunning: boolean }>(),
  activityListeners: new Set<() => void>(),
  toast: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  dismiss: vi.fn(),
  update: vi.fn(),
  t: (key: string, args?: object) => key + (args ? JSON.stringify(args) : ''),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    getRunningSnapshot: () => mocks.running,
    subscribeAll: (listener: () => void) => {
      mocks.activityListeners.add(listener);
      return () => mocks.activityListeners.delete(listener);
    },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@/lib/toast', () => ({
  toast: {
    error: mocks.toast,
    warning: mocks.warning,
    success: mocks.success,
    info: mocks.info,
    dismiss: mocks.dismiss,
    update: mocks.update,
  },
}));
vi.mock('../FolderPickerPopover', () => ({
  FolderPickerPopover: () => null,
  addRecentFolder: vi.fn(),
}));
vi.mock('@/hooks/useProjectPickerOptions', () => ({ getProjectPickerDisplayName: () => '' }));
const baseStatus = {
  branch: 'main',
  remote: 'origin',
  remoteBranch: 'main',
  remoteOnly: false,
  ahead: 0,
  behind: 3,
  dirtyFiles: 2,
  checkoutPath: '/repo',
};
const status = vi.fn();
const sync = vi.fn();
const invoke = vi.fn();
const props = {
  baseRepo: '/repo',
  branchLabel: 'main',
  branches: ['main', 'origin/main'],
  branchesLoading: false,
  branchesFailed: false,
  onRetryBranches: vi.fn(),
  checked: true,
  branchSourceSelected: true,
  branchInteractive: true,
  onPick: vi.fn(),
  onOpenRequested: vi.fn(),
  onToggle: vi.fn(),
  remoteDefaultBranch: 'refs/remotes/origin/main',
};
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.clearAllMocks();
  mocks.running.clear();
  mocks.activityListeners.clear();
  mocks.success.mockReturnValue('checkout-success-toast');
  mocks.info.mockReturnValue('checkout-info-toast');
  mocks.toast.mockReturnValue('checkout-error-toast');
  status.mockResolvedValue(baseStatus);
  sync.mockResolvedValue({ status: { ...baseStatus, behind: 0 }, updated: 3 });
  Object.assign(window, {
    electronAPI: {
      worktreeBranchSyncStatus: status,
      worktreeSyncBranch: sync,
      deviceLink: { invoke },
    },
  });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const branchButton = () => screen.getByRole('button', { name: 'newChat.branchChip.label' });
const branchName = () => screen.getByTestId('create-agent-branch-name').textContent;
const openPopover = async () => {
  if (branchButton().getAttribute('aria-expanded') !== 'true') {
    await act(async () => {
      fireEvent.click(branchButton());
    });
  }
};
const toggleWorktreeSwitch = async () => {
  await openPopover();
  await act(async () => {
    fireEvent.click(screen.getByTestId('create-agent-worktree-chip'));
  });
};
const cleanupSummary = (overrides: Partial<WorkspaceClutterSummary> = {}): WorkspaceClutterSummary => ({
  localBranchCount: 8,
  cindyBranchCount: 4,
  worktreeCount: 5,
  idleWorktreeCount: 4,
  activeWorktreeCount: 1,
  failedCleanupCount: 0,
  protectedWorktreePaths: [],
  estimatedIdleBytes: 36 * 1024,
  measuredCount: 3,
  countsPartial: true,
  tier: 'suggest',
  ...overrides,
});
const refreshButton = () => screen.getByTestId('workspace-sync-header-btn');
const syncButton = () => screen.getByRole('button', { name: 'newChat.workspaceCapsule.syncNow' });
it('changes the global worktree default separately from the current project and can restore following it', async () => {
  const defaults = { mode: 'main' as const, overridden: true, onChange: vi.fn(), onReset: vi.fn() };
  const view = render(<BranchWorktreeChip {...props} perProjectScope worktreeDefaults={defaults} />);
  await openPopover();
  const select = screen.getByRole('combobox', { name: 'newChat.workspaceCapsule.globalDefault' });
  fireEvent.keyDown(select, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: 'newChat.workspaceCapsule.isolateOnDemand' }));
  expect(defaults.onChange).toHaveBeenCalledWith('on-demand');
  expect(defaults.onReset).not.toHaveBeenCalled();
  expect(screen.getByText('newChat.workspaceCapsule.projectOverride')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.workspaceCapsule.followDefault' }));
  expect(defaults.onReset).toHaveBeenCalledOnce();
  expect(props.onToggle).not.toHaveBeenCalled();
  view.rerender(<BranchWorktreeChip {...props} perProjectScope worktreeDefaults={{ ...defaults, mode: 'on-demand', overridden: false }} />);
  expect(screen.getByText('newChat.workspaceCapsule.followsDefault')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'newChat.workspaceCapsule.followDefault' })).toBeNull();
});

it('keeps the global worktree default out of one-off and remote choices', async () => {
  const defaults = { mode: 'main' as const, overridden: false, onChange: vi.fn(), onReset: vi.fn() };
  const view = render(<BranchWorktreeChip {...props} perProjectScope isOneOff worktreeDefaults={defaults} />);
  await openPopover();
  expect(screen.queryByLabelText('newChat.workspaceCapsule.globalDefault')).toBeNull();
  await act(async () => {
    view.rerender(<BranchWorktreeChip {...props} perProjectScope deviceId="other" worktreeDefaults={defaults} />);
  });
  expect(screen.queryByLabelText('newChat.workspaceCapsule.globalDefault')).toBeNull();
  expect(screen.getByText('newChat.workspaceCapsule.perProjectScopeHint')).toBeTruthy();
});

it('continues waiting for the same remote fetch and shows its final result', async () => {
  const operationId = '8a7768e7-e652-4458-9c15-96af310bc9cb';
  const replies = [
    { pending: true, operationId },
    { pending: true, operationId },
    { status: baseStatus, updated: 3 },
  ];
  invoke.mockImplementation(async (_device, channel) =>
    channel === 'worktree:sync-branch' ? replies.shift() : baseStatus,
  );
  render(<BranchWorktreeChip {...props} deviceId="remote-a" />);
  await openPopover();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(syncButton());
  await waitFor(() => expect(invoke.mock.calls.filter((call) => call[1] === 'worktree:sync-branch')).toHaveLength(3));
  const writes = invoke.mock.calls.filter((call) => call[1] === 'worktree:sync-branch');
  expect(writes.map((call) => call[2])).toEqual([
    [{ baseRepo: '/repo', branch: 'main', waitForResult: true, strategy: 'ff-only' }],
    [{ baseRepo: '/repo', branch: 'main', waitForResult: true, strategy: 'ff-only', operationId }],
    [{ baseRepo: '/repo', branch: 'main', waitForResult: true, strategy: 'ff-only', operationId }],
  ]);
  expect(mocks.toast).not.toHaveBeenCalled();
});

it.each(['transport', 'terminal', 'selection-change'] as const)(
  'retries after a %s failure with the correct operation identity',
  async (failure) => {
    const operationId = '8a7768e7-e652-4458-9c15-96af310bc9cb';
    let polls = 0;
    invoke.mockImplementation(async (_device, channel) => {
      if (channel !== 'worktree:sync-branch') return baseStatus;
      if (++polls === 1) return { pending: true, operationId };
      if (polls === 2)
        throw new Error(failure === 'terminal' ? 'branch-sync:changed' : 'connection lost');
      return { status: baseStatus, updated: 3 };
    });
    const view = render(<BranchWorktreeChip {...props} deviceId="remote-a" />);
    await openPopover();
    await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
    fireEvent.click(syncButton());
    await waitFor(() => expect(polls).toBe(2));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled());
    let retry = syncButton();
    await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
    expect(polls).toBe(2);
    if (failure === 'selection-change') {
      view.rerender(<BranchWorktreeChip {...props} branchLabel="next" deviceId="remote-a" />);
      await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
      retry = syncButton();
    }
    fireEvent.click(retry);
    await waitFor(() => expect(polls).toBe(3));
    expect(invoke.mock.calls.filter((call) => call[1] === 'worktree:sync-branch')[2][2]).toEqual([
      {
        baseRepo: '/repo',
        branch: failure === 'selection-change' ? 'next' : 'main',
        waitForResult: true,
        strategy: 'ff-only',
        ...(failure === 'transport' ? { operationId } : {}),
      },
    ]);
  },
);

it('shares counts with the selected row and keeps full remote refs distinct during keyboard search', async () => {
  render(<BranchWorktreeChip {...props} />);
  await waitFor(() => expect(status).toHaveBeenCalledOnce());
  await act(async () => {
    fireEvent.click(branchButton());
  });
  expect(screen.getByRole('group', { name: 'newChat.branchSync.remoteGroup' })).toBeTruthy();
  expect(screen.getByText(/newChat.branchSync.behind/).textContent).toContain(
    'newChat.branchSync.dirty',
  );
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: 'origin/main' } });
  expect(screen.getAllByRole('option')).toHaveLength(2);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(props.onPick).toHaveBeenCalledWith('refs/remotes/origin/main');
  await act(async () => {
    fireEvent.click(branchButton());
  });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'origin/main' } });
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
  expect(props.onPick).toHaveBeenLastCalledWith('origin/main');
});

it('shows partial measurement progress once in the subtitle and a compact accessible count badge', () => {
  const progressText = mocks.t('ccAgent.worktreeStorage.measurementProgress', { measured: 3, total: 4 });
  render(
    <WorkspaceCleanupEntryRow
      summary={cleanupSummary()}
      tier="suggest"
      showRedDot={false}
      onOpen={vi.fn()}
    />,
  );

  const entry = screen.getByTestId('workspace-cleanup-entry');
  const badge = entry.querySelector('span.rounded-full');
  expect(entry.textContent?.split(progressText)).toHaveLength(2);
  expect(badge?.textContent).toBe(mocks.t('newChat.workspaceCleanup.statCount', { count: 4 }));
  expect(entry.textContent).not.toContain('3/4');
  expect(badge?.getAttribute('aria-hidden')).toBe('true');
  expect(
    screen.getByRole('button', {
      name: (name) => name.split(progressText).length - 1 === 1,
    }),
  ).toBe(entry);
});

it.each([
  { measuredCount: 0, estimatedIdleBytes: 0 },
  { measuredCount: undefined, estimatedIdleBytes: undefined },
])('shows a zero-progress badge even when the registry omits measurements ($measuredCount)', (measurements) => {
  render(
    <WorkspaceCleanupEntryRow
      summary={cleanupSummary(measurements)}
      tier="suggest"
      showRedDot={false}
      onOpen={vi.fn()}
    />,
  );

  const entry = screen.getByTestId('workspace-cleanup-entry');
  const badge = entry.querySelector('span.rounded-full');
  expect(entry.textContent).toContain(mocks.t('ccAgent.worktreeStorage.notChecked'));
  expect(badge?.textContent).toBe('0/4');
  expect(
    screen.getByRole('button', { name: (name) => name.includes('notChecked') && name.includes('0/4') }),
  ).toBe(entry);
});

it.each([0, 36864])('shows a fully measured partial registry once for %i bytes', (estimatedIdleBytes) => {
  const progress = mocks.t('ccAgent.worktreeStorage.measurementProgress', { measured: 4, total: 4 });
  render(
    <WorkspaceCleanupEntryRow
      summary={cleanupSummary({ measuredCount: 4, estimatedIdleBytes })}
      tier="urgent"
      showRedDot={true}
      onOpen={vi.fn()}
    />,
  );
  const button = screen.getByRole('button', { name: (name) => name.split(progress).length === 2 });
  expect(button.textContent?.split(progress)).toHaveLength(2);
  expect(button.querySelector('span.rounded-full')?.textContent)
    .toBe(mocks.t('newChat.workspaceCleanup.statCount', { count: 4 }));
});

it('keeps the complete-count badge unchanged when all measurements are complete', () => {
  render(
    <WorkspaceCleanupEntryRow
      summary={cleanupSummary({ countsPartial: false, measuredCount: 4 })}
      tier="suggest"
      showRedDot={false}
      onOpen={vi.fn()}
    />,
  );

  const entry = screen.getByTestId('workspace-cleanup-entry');
  const badge = entry.querySelector('span.rounded-full');
  expect(badge?.textContent).toContain('newChat.workspaceCleanup.entryCountBadgeWithSize');
  expect(screen.getByRole('button', { name: /entryCountBadgeWithSize/ })).toBe(entry);
});

it.each([false, true])(
  'keeps the current branch visible without moving notices (below=%s)',
  async (below) => {
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const top =
          this.getAttribute('role') === 'option' &&
          this.getAttribute('aria-selected') === 'true' &&
          below
            ? 300
            : 0;
        const height = this.getAttribute('role') === 'listbox' ? 200 : 30;
        return {
          x: 0,
          y: top,
          top,
          bottom: top + height,
          left: 0,
          right: 280,
          width: 280,
          height,
          toJSON: () => ({}),
        };
      });
    try {
      render(
        <BranchWorktreeChip
          {...props}
          branches={below ? ['feature', 'main'] : ['main', 'feature']}
          remoteDefaultBranch={undefined}
          menuHeader={<p>Notice</p>}
        />,
      );
      await act(async () => {
        fireEvent.click(branchButton());
      });
      await waitFor(() => expect(screen.getByRole('listbox').scrollTop).toBe(below ? 130 : 0));
      expect(screen.getByText('Notice').getBoundingClientRect().top).toBe(0);
      expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    } finally {
      bounds.mockRestore();
    }
  },
);

it.each(['wheel', 'search'])(
  'keeps the current branch visible after resize until %s',
  async (gesture) => {
    const callbacks = new Set<ResizeObserverCallback>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe() {
          callbacks.add(this.callback);
        }
        unobserve() {}
        disconnect() {
          callbacks.delete(this.callback);
        }
      },
    );
    let height = 200;
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const list = screen.queryByRole('listbox');
        const top =
          this.getAttribute('aria-selected') === 'true' ? 300 - (list?.scrollTop ?? 0) : 0;
        const h = this.getAttribute('role') === 'listbox' ? height : 30;
        return {
          x: 0,
          y: top,
          top,
          bottom: top + h,
          left: 0,
          right: 280,
          width: 280,
          height: h,
          toJSON: () => ({}),
        };
      });
    const resize = () => {
      for (const callback of callbacks) callback([], {} as ResizeObserver);
    };
    try {
      render(
        <BranchWorktreeChip
          {...props}
          branches={['feature', 'main']}
          remoteDefaultBranch={undefined}
        />,
      );
      fireEvent.click(branchButton());
      const list = await screen.findByRole('listbox');
      await waitFor(() => expect(list.scrollTop).toBe(130));
      height = 120;
      act(resize);
      await waitFor(() => expect(list.scrollTop).toBe(210));
      if (gesture === 'wheel') fireEvent.wheel(list, { deltaY: -60 });
      else fireEvent.change(screen.getByRole('combobox'), { target: { value: 'main' } });
      height = 80;
      act(resize);
      await act(async () => {
        await new Promise(requestAnimationFrame);
      });
      expect(list.scrollTop).toBe(210);
    } finally {
      cleanup();
      bounds.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

it('combines diverged counts into one status segment and keeps dirty files', async () => {
  status.mockResolvedValue({ ...baseStatus, ahead: 1, behind: 1, blocked: 'diverged' });
  render(<BranchWorktreeChip {...props} />);
  await waitFor(() => expect(status).toHaveBeenCalledOnce());
  await act(async () => {
    fireEvent.click(branchButton());
  });
  const expected = [
    mocks.t('newChat.branchSync.diverging', {
      remote: 'origin/main',
      ahead: 1,
      behind: 1,
      count: 1,
    }),
    mocks.t('newChat.branchSync.dirty', { count: 2 }),
  ].join(' · ');
  expect(screen.getByText(expected)).toBeTruthy();
  expect(screen.queryByText(/newChat.branchSync.ahead/)).toBeNull();
  expect(screen.queryByText(/newChat.branchSync.behind/)).toBeNull();
});
it('offers origin sources and remote refresh while unchecked', async () => {
  render(<BranchWorktreeChip {...props} checked={false} />);
  await openPopover();
  expect(screen.getByRole('group', { name: 'newChat.branchSync.remoteGroup' })).toBeTruthy();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(refreshButton());
  await waitFor(() => expect(status).toHaveBeenCalledTimes(3));
  expect(sync).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('option', { name: /origin\/main/ })[0]);
  expect(props.onPick).toHaveBeenCalledWith('refs/remotes/origin/main');
});
it('hides the action when an old controlled host rejects the status channel', async () => {
  invoke.mockRejectedValue(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Old host'));
  render(<BranchWorktreeChip {...props} remoteDefaultBranch={undefined} deviceId="old-pc" />);
  await openPopover();
  await waitFor(() => expect(screen.queryByTestId('workspace-sync-header-btn')).toBeNull());
  expect(status).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith('old-pc', 'worktree:branch-sync-status', [
    { baseRepo: '/repo', branch: 'main' },
  ]);
  expect(sync).not.toHaveBeenCalled();
});
it('blocks duplicate refresh clicks while leaving branch selection usable', async () => {
  let resolve!: (value: unknown) => void;
  sync.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  render(<BranchWorktreeChip {...props} />);
  await openPopover();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(syncButton());
  fireEvent.click(refreshButton());
  expect(screen.getByRole('combobox')).toBeTruthy();
  expect(sync).toHaveBeenCalledOnce();
  await act(async () => resolve({ status: baseStatus, updated: 3 }));
  expect(refreshButton()).toBeTruthy();
});
it('explains a disabled conflict, then rechecks locally on hover', async () => {
  status.mockResolvedValue({ ...baseStatus, blocked: 'conflict' });
  render(<BranchWorktreeChip {...props} />);
  await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
  await openPopover();
  const notice = await screen.findByText(/newChat.branchSync.conflict/);
  expect(notice).toBeTruthy();
  expect(mocks.warning).not.toHaveBeenCalled();
  status.mockResolvedValue(baseStatus);
  vi.useFakeTimers();
  fireEvent.mouseEnter(branchButton());
  await act(async () => vi.advanceTimersByTime(250));
  expect(status).toHaveBeenCalledTimes(3);
  expect(refreshButton().hasAttribute('disabled')).toBe(false);
  expect(mocks.warning).not.toHaveBeenCalled();
});
it('reports failed fetches in a toast and permits retry without selecting anything', async () => {
  sync.mockRejectedValueOnce(new Error('[INTERNAL] Authentication failed'));
  render(<BranchWorktreeChip {...props} />);
  await openPopover();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(syncButton());
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
  const retry = syncButton();
  await waitFor(() => expect(retry.hasAttribute('disabled')).toBe(false));
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(retry.hasAttribute('disabled')).toBe(false);
  fireEvent.click(retry);
  await waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  expect(props.onPick).not.toHaveBeenCalled();
});
it('routes to the selected device and discards a late status from the previous branch', async () => {
  let resolve!: (value: unknown) => void;
  invoke
    .mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    )
    .mockResolvedValue({ ...baseStatus, branch: 'next' });
  const view = render(<BranchWorktreeChip {...props} deviceId="pc" />);
  view.rerender(<BranchWorktreeChip {...props} deviceId="pc" branchLabel="next" />);
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('pc', 'worktree:branch-sync-status', [
      { baseRepo: '/repo', branch: 'next' },
    ]),
  );
  await act(async () => resolve({ ...baseStatus, blocked: 'conflict' }));
  await openPopover();
  expect(screen.queryByRole('button', { name: /newChat.branchSync.conflict/ })).toBeNull();
  fireEvent.click(refreshButton());
  await waitFor(() =>
    expect(invoke).toHaveBeenLastCalledWith('pc', 'worktree:branch-sync-status', [
      { baseRepo: '/repo', branch: 'next' },
    ]),
  );
  expect(status).not.toHaveBeenCalled();
  expect(invoke.mock.calls.some((call) => call[1] === 'worktree:sync-branch')).toBe(false);
});

it('keeps a fetched missing-remote result disabled across local rechecks, but clears it after changing branch', async () => {
  sync.mockResolvedValue({ status: { ...baseStatus, blocked: 'missing-remote' }, updated: 0 });
  const view = render(<BranchWorktreeChip {...props} />);
  await openPopover();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(syncButton());
  const blocked = await screen.findByText(/newChat.branchSync.missing-remote/);
  expect(blocked).toBeTruthy();
  expect(mocks.toast).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(branchButton());
  });
  await openPopover();
  await waitFor(() => expect(status).toHaveBeenCalledTimes(3));
  expect(screen.getByText(/newChat.branchSync.missing-remote/)).toBeTruthy();
  view.rerender(<BranchWorktreeChip {...props} branchLabel="other" />);
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
});

it('does not warn for a blocked click result after changing branch or project', async () => {
  let resolve!: (value: unknown) => void;
  sync.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const view = render(<BranchWorktreeChip {...props} />);
  await openPopover();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(refreshButton());
  view.rerender(<BranchWorktreeChip {...props} baseRepo="/other" branchLabel="other" />);
  await act(async () => resolve({ status: { ...baseStatus, blocked: 'conflict' }, updated: 0 }));
  expect(mocks.warning).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();
});

const checkoutStatus = {
  current: 'main',
  head: 'head',
  fingerprint: 'fingerprint',
  files: [],
  sessions: [],
  occupied: [],
  carryAllowed: true,
  stashes: [],
};
function setupCheckout(supportsCheckout = true, overrides = {}) {
  const checkout = vi.fn().mockResolvedValue({ status: { ...checkoutStatus, ...overrides } });
  Object.assign(window.electronAPI, {
    worktreeDetectCwd: vi.fn().mockResolvedValue({
      isGitRepo: true,
      gitInstalled: true,
      isInsideWorktree: false,
      repoRoot: '/repo',
      currentBranch: 'main',
      supportsCheckout,
    }),
    worktreeListBranches: vi.fn().mockResolvedValue({
      current: 'main',
      branches: ['main', 'feature'],
      remoteDefaultBranch: 'refs/remotes/origin/main',
    }),
    worktreeSuggestName: vi.fn().mockResolvedValue({ name: 'test' }),
    worktreeCheckout: checkout,
  });
  return checkout;
}
it('defaults to the local branch for a subproject without persisting a preference', async () => {
  setupCheckout(true, { current: 'feature' });
  vi.mocked(window.electronAPI.worktreeListBranches).mockResolvedValue({
    current: 'feature', branches: ['main', 'feature'], remoteDefaultBranch: 'refs/remotes/origin/main',
  });
  const defaultSource = vi.fn();
  const onSourceChange = vi.fn();
  render(<CheckoutRow cwd="/repo/group/app" remembered="" defaultEnabled defaultSource={defaultSource} onSourceChange={onSourceChange} />);
  await waitFor(() => expect(defaultSource).toHaveBeenLastCalledWith({
    baseRepo: '/repo', deviceId: null, sourceBranch: 'feature',
  }));
  expect(onSourceChange).not.toHaveBeenCalled();
});

function CheckoutRow({
  deviceId,
  onEnabledChange,
  onSourceChange,
  remembered = 'remembered-source',
  defaultEnabled = false,
  defaultSource,
  branchView,
  cwd = '/repo',
  checkboxDisabled,
  branchDisabled,
}: {
  deviceId?: string;
  cwd?: string;
  onEnabledChange?: (enabled: boolean) => void;
  onSourceChange?: (branch: string) => void;
  remembered?: string;
  defaultEnabled?: boolean;
  defaultSource?: (value: { sourceBranch: string }) => void;
  branchView?: (value: CheckoutBranchView | null) => void;
  checkboxDisabled?: boolean;
  branchDisabled?: boolean;
} = {}) {
  const [enabled, setEnabled] = React.useState(defaultEnabled);
  const [source, setSource] = React.useState(remembered);
  return (
    <WorktreeChipsRow
      cwd={cwd}
      deviceLinkDeviceId={deviceId}
      enabled={enabled}
      onEnabledChange={(next) => {
        onEnabledChange?.(next);
        setEnabled(next);
      }}
      sourceBranch={source}
      onDefaultSourceBranchChange={defaultSource}
      onCheckoutBranchViewChange={branchView}
      onSourceBranchChange={(branch) => {
        onSourceChange?.(branch);
        setSource(branch);
      }}
      checkboxDisabled={checkboxDisabled}
      branchDisabled={branchDisabled}
      variant="advancedOnly"
    />
  );
}
it('shows the SSH branch read-only and drops old results across host and directory switches', async () => {
  setupCheckout();
  const detect = vi.mocked(window.electronAPI.worktreeDetectCwd);
  const pending = Promise.withResolvers<{ kind: 'branch'; branch: string; shortSha: null }>();
  const getForSshDraft = vi.fn()
    .mockResolvedValueOnce({ kind: 'branch', branch: 'feature/remote', shortSha: null })
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({ kind: 'detached', branch: null, shortSha: '1234abcd' })
    .mockRejectedValueOnce(new Error('SSH unavailable'));
  Object.assign(window.electronAPI, { gitContext: { getForSshDraft } });
  const onEnabledChange = vi.fn();
  const row = (hostId: string, cwd: string) => {
    const sshProps = { sshHostId: hostId };
    return <WorktreeChipsRow {...sshProps} cwd={cwd} worktreeDisabled enabled={false}
      sourceBranch="" onSourceBranchChange={vi.fn()} onEnabledChange={onEnabledChange}
      variant="advancedOnly" />;
  };

  const { rerender } = render(row('host-a', '/repo'));
  expect(await screen.findByText('feature/remote')).toBeTruthy();
  expect(getForSshDraft).toHaveBeenCalledWith({ remoteHostId: 'host-a', workingDir: '/repo' });
  expect(screen.getByTestId('create-agent-branch-chip').getAttribute('aria-disabled')).toBe('true');

  rerender(row('host-b', '/repo'));
  expect(screen.queryByText('feature/remote')).toBeNull();
  rerender(row('host-b', '/other-repo'));
  expect(await screen.findByText('1234abcd')).toBeTruthy();
  await act(async () => pending.resolve({ kind: 'branch', branch: 'stale', shortSha: null }));
  expect(branchName()).toBe('1234abcd');

  await act(async () => rerender(row('host-b', '/unavailable')));
  expect(screen.queryByTestId('create-agent-branch-name')).toBeNull();
  expect(detect).not.toHaveBeenCalled();
  expect(onEnabledChange).not.toHaveBeenCalled();
});

it('refreshes the selected SSH HEAD on a ready edge and keeps the remembered worktree off switch', async () => {
  const getForSshDraft = vi.fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ kind: 'branch', branch: 'ready-branch', shortSha: null });
  const onStatusChanged = vi.fn();
  const unsubscribe = vi.fn();
  onStatusChanged.mockReturnValue(unsubscribe);
  Object.assign(window.electronAPI, { gitContext: { getForSshDraft }, remoteSsh: { onStatusChanged } });
  const onEnabledChange = vi.fn();
  const { unmount } = render(<WorktreeChipsRow cwd="/repo" sshHostId="host-a" worktreeDisabled
    enabled sourceBranch="remembered" onSourceBranchChange={vi.fn()} onEnabledChange={onEnabledChange}
    variant="advancedOnly" />);
  const push = onStatusChanged.mock.calls[0][0];
  expect(screen.queryByTestId('create-agent-branch-name')).toBeNull();
  await act(async () => {
    push({ config: { id: 'other-host' }, status: 'ready' });
    push({ config: { id: 'host-a' }, status: 'ready' });
    push({ config: { id: 'host-a' }, status: 'ready' });
  });
  expect(branchName()).toBe('ready-branch');
  expect(getForSshDraft).toHaveBeenCalledTimes(2);
  await act(async () => push({ config: { id: 'host-a' }, status: 'disconnected' }));
  expect(screen.queryByTestId('create-agent-branch-name')).toBeNull();
  expect(screen.getByTestId('create-agent-worktree-indicator')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.workspaceCapsule.popoverTitle' }));
  fireEvent.click(screen.getByRole('switch', { name: 'newChat.worktree.toggleAria' }));
  expect(onEnabledChange).toHaveBeenCalledExactlyOnceWith(false);
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('shows pending checkout until its reply arrives and prevents duplicate branch picks', async () => {
  const checkout = setupCheckout();
  let resolve!: (reply: unknown) => void;
  checkout.mockImplementation(async (req) => {
    if (req.action === 'switch')
      return new Promise((done) => {
        resolve = done;
      });
    return { status: checkoutStatus };
  });
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  await act(async () => {
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  });
  await waitFor(() => expect(branchButton().getAttribute('aria-busy')).toBe('true'));
  expect(branchButton().getAttribute('aria-disabled')).toBe('true');
  expect(branchName()).toBe('main');
  fireEvent.click(branchButton());
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(checkout.mock.calls.filter(([req]) => req.action === 'switch')).toHaveLength(1);
  await act(async () => resolve({ status: { ...checkoutStatus, current: 'feature' } }));
  await waitFor(() => expect(branchButton().getAttribute('aria-busy')).toBeNull());
  expect(branchButton().getAttribute('aria-disabled')).toBe('false');
  expect(branchName()).toBe('feature');
});
it('keeps remote refresh available while worktree is off and disables capsule during checkout', async () => {
  const checkout = setupCheckout();
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  await waitFor(() => expect(refreshButton().hasAttribute('disabled')).toBe(false));
  fireEvent.click(refreshButton());
  await waitFor(() => expect(status).toHaveBeenCalledTimes(3));
  expect(sync).not.toHaveBeenCalled();

  let resolve!: (reply: unknown) => void;
  checkout.mockImplementation(async (req) => {
    if (req.action === 'switch')
      return new Promise((done) => {
        resolve = done;
      });
    return { status: checkoutStatus };
  });
  await act(async () => {
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  });
  await waitFor(() => expect(branchButton().getAttribute('aria-busy')).toBe('true'));
  expect(branchButton().getAttribute('aria-disabled')).toBe('true');
  await act(async () => resolve({ status: { ...checkoutStatus, current: 'feature' } }));
});
it('distinguishes a successful empty branch list from a failed refresh and recovers after the first commit', async () => {
  const checkout = setupCheckout(true, { current: '', head: '' });
  vi.mocked(window.electronAPI.worktreeDetectCwd).mockResolvedValue({
    isGitRepo: true,
    gitInstalled: true,
    isInsideWorktree: false,
    repoRoot: '/repo',
    supportsCheckout: true,
  });
  const list = vi.mocked(window.electronAPI.worktreeListBranches).mockResolvedValue({ current: '', branches: [] });
  render(<CheckoutRow defaultEnabled remembered="" />);
  await waitFor(() => expect(list).toHaveBeenCalled());
  await openPopover();
  const refresh = await screen.findByRole('button', { name: 'newChat.branchChip.empty' });
  expect(screen.queryByText('newChat.branchChip.loadFailed')).toBeNull();
  list.mockRejectedValue(new Error('offline'));
  fireEvent.click(refresh);
  const retry = await screen.findByRole('button', { name: 'newChat.branchChip.loadFailed' });
  expect(screen.queryByText('newChat.branchChip.empty')).toBeNull();
  list.mockResolvedValue({ current: 'main', branches: ['main'] });
  fireEvent.click(retry);
  await screen.findByRole('option', { name: 'main' });
  expect(screen.queryByText('newChat.branchChip.loadFailed')).toBeNull();
  expect(checkout.mock.calls.every(([request]) => request.action === 'status')).toBe(true);
});

it('lazy-loads branches on menu open and does not refetch them on focus', async () => {
  const checkout = setupCheckout();
  const listBranches = vi.mocked(window.electronAPI.worktreeListBranches);
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('main'));
  expect(listBranches).not.toHaveBeenCalled();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(listBranches).not.toHaveBeenCalled();
  await openPopover();
  await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(1));
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(listBranches).toHaveBeenCalledTimes(1);
  expect(checkout).toHaveBeenCalled();
});
it('distinguishes a failed request from an empty branch list and refreshes after the first commit', async () => {
  setupCheckout(true, { current: 'HEAD', head: '' });
  const retry = Promise.withResolvers<{ current: string; branches: string[] }>();
  vi.mocked(window.electronAPI.worktreeListBranches)
    .mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(retry.promise)
    .mockResolvedValueOnce({ current: 'main', branches: ['main'] });
  const onEnabledChange = vi.fn();
  render(<CheckoutRow onEnabledChange={onEnabledChange} />);
  await waitFor(() => expect(branchName()).toBe('HEAD'));
  await openPopover();
  fireEvent.click(await screen.findByRole('button', { name: 'newChat.branchChip.loadFailed' }));
  expect(screen.getByText('newChat.branchChip.loading')).toBeTruthy();
  await act(async () => retry.resolve({ current: '', branches: [] }));
  expect(screen.queryByText('newChat.branchChip.loadFailed')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.branchChip.empty' }));
  expect(await screen.findByRole('option', { name: 'main' })).toBeTruthy();
  expect(screen.queryByText('newChat.branchChip.empty')).toBeNull();
  expect(onEnabledChange).not.toHaveBeenCalled();
});

it.each([
  { remoteDefaultBranch: 'refs/remotes/origin/main', linkedWorktrees: [] },
  {
    remoteDefaultBranch: undefined,
    linkedWorktrees: [
      { branch: 'feature', path: '/repo/feature', managed: true, dirtyFiles: 0, sessions: [] },
    ],
  },
])('keeps the only available candidate searchable without local branches %j', async (options) => {
  render(<BranchWorktreeChip {...props} branches={[]} {...options} />);
  await openPopover();
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'missing' } });
  expect(screen.getByText('newChat.branchChip.noMatch')).toBeTruthy();
  expect(screen.queryByText('newChat.branchChip.empty')).toBeNull();
});

it('shows actual checkout when off and the remembered source when on; toggles never mutate Git', async () => {
  const checkout = setupCheckout();
  const branchView = vi.fn();
  render(<CheckoutRow branchView={branchView} />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await toggleWorktreeSwitch();
  await waitFor(() => expect(branchName()).toBe('remembered-source'));
  await toggleWorktreeSwitch();
  expect(branchName()).toBe('main');
  expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
  expect(branchView.mock.lastCall?.[0]?.displayedBranch).toBe(branchName());
  checkout.mockResolvedValue({ status: { ...checkoutStatus, current: 'feature' } });
  await act(async () => branchView.mock.lastCall?.[0]?.refresh());
  await waitFor(() => expect(branchName()).toBe('feature'));
  expect(branchView.mock.lastCall?.[0]?.displayedBranch).toBe('feature');
});
it.each([
  {
    name: 'busy main repo activates one-off worktree on picking origin/main without mutating default',
    overrides: {
      current: 'cindy/old-branch',
      blocked: 'busy',
      sessions: [{ id: 'a', name: 'Active', running: true }],
    },
    pickOption: /^origin\/main/,
    expectedBranch: 'refs/remotes/origin/main',
    expectedLabel: 'origin/main',
  },
  {
    name: 'merge/rebase operation activates one-off worktree on picking origin/main',
    overrides: { blocked: 'operation' },
    pickOption: /^origin\/main/,
    expectedBranch: 'refs/remotes/origin/main',
    expectedLabel: 'origin/main',
  },
  {
    name: 'occupied branch activates one-off worktree on picking origin/main when main is occupied',
    overrides: { current: 'feature', occupied: ['main'] },
    pickOption: /^origin\/main/,
    expectedBranch: 'refs/remotes/origin/main',
    expectedLabel: 'origin/main',
  },
  {
    name: 'occupied local branch activates one-off worktree on picking it when no linkedWorktrees metadata is present',
    overrides: { current: 'main', occupied: ['feature'] },
    pickOption: 'feature',
    expectedBranch: 'feature',
    expectedLabel: 'feature',
  },
])('$name', async ({ overrides, pickOption, expectedBranch, expectedLabel }) => {
  const checkout = setupCheckout(true, overrides);
  const onEnabledChange = vi.fn();
  const onSourceChange = vi.fn();
  render(<CheckoutRow onEnabledChange={onEnabledChange} onSourceChange={onSourceChange} />);
  await waitFor(() => expect(branchName()).toBe(overrides.current ?? 'main'));
  await openPopover();
  const option = await screen.findByRole('option', { name: pickOption });
  expect(option.getAttribute('aria-disabled')).toBe('false');
  if (expectedBranch === 'refs/remotes/origin/main') {
    expect(option.textContent).toContain('newChat.checkout.remoteAutoWorktreeSub');
  }
  await act(async () => {
    fireEvent.click(option);
  });
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(onEnabledChange).not.toHaveBeenCalled();
  expect(onSourceChange).not.toHaveBeenCalled();
  expect(branchName()).toBe(expectedLabel);
  expect(screen.getByTestId('create-agent-worktree-indicator')).toBeTruthy();
  expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
    'oneoff',
  );
  expect(screen.queryByTestId('create-agent-worktree-exit')).toBeNull();
  expect(mocks.info).toHaveBeenCalledWith(
    mocks.t('newChat.checkout.oneOffWorktreeEnabled', { branch: expectedLabel }),
    { duration: 3500 },
  );
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);

  await openPopover();
  await act(async () => {
    fireEvent.click(screen.getByTestId('worktree-cancel-oneoff-btn'));
  });
  expect(branchName()).toBe(overrides.current ?? 'main');
  expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
    'main',
  );
  expect(screen.queryByTestId('create-agent-worktree-indicator')).toBeNull();
  expect(onEnabledChange).not.toHaveBeenCalled();
});

it('falls back to one-off worktree when fresh checkout preflight discovers busy, operation, or occupied', async () => {
  for (const blocked of ['busy', 'operation', 'occupied'] as const) {
    cleanup();
    vi.clearAllMocks();
    const checkout = setupCheckout();
    checkout.mockImplementation(async (req) => ({
      status: {
        ...checkoutStatus,
        ...(req.branch === 'refs/remotes/origin/main' ? { blocked } : {}),
      },
    }));
    const onEnabledChange = vi.fn();
    const onSourceChange = vi.fn();
    render(<CheckoutRow onEnabledChange={onEnabledChange} onSourceChange={onSourceChange} />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await openPopover();
    await act(async () => {
      fireEvent.click(await screen.findByRole('option', { name: /^origin\/main/ }));
    });
    await waitFor(() => expect(branchName()).toBe('origin/main'));
    expect(onEnabledChange).not.toHaveBeenCalled();
    expect(onSourceChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
      'oneoff',
    );
    expect(mocks.info).toHaveBeenCalledWith(
      mocks.t('newChat.checkout.oneOffWorktreeEnabled', { branch: 'origin/main' }),
      { duration: 3500 },
    );
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
  }
});

it('hides worktree controls when a project-mode draft has no selected project', () => {
  setupCheckout(true);
  const onEnabledChange = vi.fn();
  render(<WorktreeChipsRow cwd="" folderPickerMode="project" enabled onEnabledChange={onEnabledChange}
    sourceBranch="main" onSourceBranchChange={vi.fn()} variant="advancedOnly" />);
  expect(screen.queryByTestId('create-agent-branch-chip')).toBeNull();
  expect(onEnabledChange).not.toHaveBeenCalled();
});

it('enables on demand when supported and still allows immediate checkout or switching off', async () => {
  setupCheckout();
  const onEnabledChange = vi.fn();
  const onIsolationChange = vi.fn();
  const row = (enabled: boolean, onDemand: boolean) => (
    <WorktreeChipsRow
      cwd="/repo"
      enabled={enabled}
      onEnabledChange={onEnabledChange}
      onDemand={onDemand}
      onIsolationChange={onIsolationChange}
      sourceBranch="main"
      onSourceBranchChange={vi.fn()}
      variant="advancedOnly"
    />
  );
  const view = render(row(false, false));
  await waitFor(() => expect(branchName()).toBe('main'));
  await toggleWorktreeSwitch();
  expect(onIsolationChange).toHaveBeenCalledExactlyOnceWith(true);
  expect(onEnabledChange).not.toHaveBeenCalled();
  await act(async () => view.rerender(row(true, true)));
  await openPopover();
  fireEvent.click(screen.getByTestId('worktree-immediate'));
  expect(onIsolationChange).toHaveBeenLastCalledWith(false);
  await act(async () => view.rerender(row(true, false)));
  await toggleWorktreeSwitch();
  expect(onEnabledChange).toHaveBeenCalledExactlyOnceWith(false);
});

it('allows promoting a one-off worktree fallback into the persisted default switch explicitly', async () => {
  setupCheckout(true, { blocked: 'busy' });
  const onEnabledChange = vi.fn();
  const onSourceChange = vi.fn();
  render(<CheckoutRow onEnabledChange={onEnabledChange} onSourceChange={onSourceChange} />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  await act(async () => fireEvent.click(await screen.findByRole('option', { name: /^origin\/main/ })));
  expect(onEnabledChange).not.toHaveBeenCalled();

  await openPopover();
  expect(screen.getByTestId('worktree-oneoff-badge')).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByTestId('worktree-promote-oneoff-btn'));
  });
  expect(onEnabledChange).toHaveBeenCalledWith(true);
  expect(onSourceChange).toHaveBeenCalledWith('refs/remotes/origin/main');
});

it('keeps explicit startWorktree menu open and still disables choices when worktree toggle is disabled', async () => {
  const checkout = setupCheckout(true, {
    blocked: 'busy',
    sessions: [{ id: 'a', name: 'Active', running: true }],
  });
  const view = render(<CheckoutRow checkboxDisabled />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  await waitFor(() =>
    expect(screen.getByRole('option', { name: /feature/ }).getAttribute('aria-disabled')).toBe(
      'true',
    ),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('option', { name: /feature/ }));
  });
  expect(
    screen.getByText(mocks.t('newChat.checkout.runningTitle_one', { count: 1, name: 'Active' })),
  ).toBeTruthy();
  expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);

  view.rerender(<CheckoutRow />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'newChat.checkout.startWorktree' }));
  });
  expect(screen.getByRole('listbox')).toBeTruthy();
  expect(branchName()).toBe('remembered-source');
  expect(mocks.info).not.toHaveBeenCalled();
  expect(
    screen.getByRole('switch', { name: 'newChat.worktree.toggleAria' }).getAttribute('aria-checked'),
  ).toBe('true');
  expect(screen.getByRole('option', { name: 'feature' }).getAttribute('aria-disabled')).toBe(
    'false',
  );
});
it('lets the user cancel dirty checkout or choose worktree without any Git mutation', async () => {
  const checkout = setupCheckout(true, { files: ['changed.txt'] });
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  await act(async () => {
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  });
  await screen.findByRole('dialog');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.confirmDialog.cancel' }));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  await openPopover();
  await act(async () => {
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  });
  await screen.findByRole('dialog');
  fireEvent.click(
    screen.getByRole('radio', { name: 'newChat.checkout.worktree{"branch":"main"}' }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'newChat.checkout.startWorktree' }));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(branchName()).toBe('feature');
  expect(mocks.info).not.toHaveBeenCalled();
  expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
});
it('explains ignored-only collisions before any checkout or stash request', async () => {
  const checkout = setupCheckout();
  checkout.mockImplementation(async (req) => ({
    status: {
      ...checkoutStatus,
      ...(req.branch === 'feature'
        ? {
            blocked: 'conflict',
            carryAllowed: false,
            ignoredCollision: { branch: 'feature', paths: ['private/collision', 'other-file'] },
          }
        : {}),
    },
  }));
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  await act(async () => {
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  });
  const explanation = mocks.toast.mock.calls.at(-1)?.[0];
  expect(explanation).toContain('feature');
  expect(explanation).toContain('private/collision');
  expect(explanation).toContain('"count":2');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
  expect(branchName()).toBe('main');
});
it('keeps an old execution host branch list read-only while letting worktree switch open and never invokes checkout', async () => {
  const checkout = setupCheckout(false);
  const branchView = vi.fn();
  render(<CheckoutRow branchView={branchView} />);
  await waitFor(() => expect(branchName()).toBe('main'));
  expect(checkout).not.toHaveBeenCalled();
  vi.mocked(window.electronAPI.worktreeDetectCwd).mockResolvedValue({
    isGitRepo: true,
    gitInstalled: true,
    isInsideWorktree: false,
    repoRoot: '/repo',
    currentBranch: 'feature',
    supportsCheckout: false,
  });
  await act(async () => branchView.mock.lastCall?.[0]?.refresh());
  await waitFor(() => expect(branchName()).toBe('feature'));
  await openPopover();
  expect(screen.getByText(/newChat.workspaceCapsule.branchSwitchReadOnly/)).toBeTruthy();
  expect(checkout).not.toHaveBeenCalled();
});

it.each(['direct', 'lost-write', 'lost-result', 'unreachable'])(
  'recovers checkout and undo through the execution computer: %s',
  async (mode) => {
    const checkout = setupCheckout();
    let current = 'main';
    let operationId: string;
    let resultReads = 0;
    const switched = () => ({
      status: { ...checkoutStatus, current },
      receipt: {
        id: 'receipt',
        from: 'main',
        to: current,
        strategy: 'carry',
        hadChanges: false,
        sessions: [{ id: 'idle', name: 'Idle task', running: false }],
      },
    });
    checkout.mockImplementation(async (req) => {
      if (req.action === 'switch') {
        current = 'feature';
        operationId = req.operationId;
        if (mode === 'lost-write' || mode === 'unreachable') throw new Error('Lost reply');
        if (mode === 'lost-result') return { pending: true, operationId };
        return switched();
      }
      if (req.action === 'result') {
        expect(req.operationId).toBe(operationId);
        resultReads++;
        if (mode === 'unreachable' || resultReads === 1) throw new Error('Result not received');
        return switched();
      }
      if (req.action === 'undo') current = 'main';
      return { status: { ...checkoutStatus, current } };
    });
    invoke.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'worktree:checkout') return checkout(args[0]);
      if (channel === 'worktree:detect-cwd') return window.electronAPI.worktreeDetectCwd(args[0]);
      if (channel === 'worktree:list-branches')
        return window.electronAPI.worktreeListBranches(args[0]);
      if (channel === 'worktree:suggest-name')
        return window.electronAPI.worktreeSuggestName(args[0]);
      return baseStatus;
    });
    const onSourceChange = vi.fn();
    render(<CheckoutRow deviceId="execution-pc" onSourceChange={onSourceChange} />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await openPopover();
    await act(async () => {
      fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
    });
    await waitFor(() => expect(branchName()).toBe('feature'));
    expect(checkout.mock.calls.filter(([req]) => req.action === 'switch')).toHaveLength(1);
    expect(checkout).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'switch',
        branch: 'feature',
        expected: 'main',
        strategy: 'carry',
      }),
    );
    expect(resultReads).toBe(mode === 'direct' ? 0 : 2);
    expect(invoke.mock.calls.every(([deviceId]) => deviceId === 'execution-pc')).toBe(true);
    await toggleWorktreeSwitch();
    if (mode === 'unreachable') {
      expect(branchName()).toBe('remembered-source');
      expect(screen.queryByRole('button', { name: 'newChat.checkout.undo' })).toBeNull();
      expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.git');
      expect(mocks.success).not.toHaveBeenCalled();
      expect(checkout.mock.calls.at(-1)?.[0].action).toBe('status');
      return;
    }
    expect(branchName()).toBe('remembered-source');
    expect(onSourceChange).not.toHaveBeenCalled();
    await toggleWorktreeSwitch();
    await act(async () => {
      const [message, options] = mocks.success.mock.calls.at(-1)!;
      expect(message).toContain('newChat.checkout.switched');
      expect(options.duration).toBe(8000);
      expect(options.action.label).toBe('newChat.checkout.undo');
      options.action.onClick();
    });
    await waitFor(() => expect(branchName()).toBe('main'));
    expect(mocks.success).toHaveBeenLastCalledWith('newChat.checkout.undone');
    expect(onSourceChange).not.toHaveBeenCalled();
    await toggleWorktreeSwitch();
    expect(branchName()).toBe('remembered-source');
  },
);

it.each(['toast', 'menu'])('restores saved changes from the %s action', async (entry) => {
  const checkout = setupCheckout();
  let stashes = [{ id: 'saved', branch: 'main' }];
  checkout.mockImplementation(async (req) => {
    if (req.action === 'restore') stashes = [];
    return { status: { ...checkoutStatus, stashes } };
  });
  render(<CheckoutRow />);
  await waitFor(() => expect(mocks.info).toHaveBeenCalledOnce());
  const options = mocks.info.mock.calls[0][1];
  expect(options.duration).toBe(8000);
  expect(screen.queryByRole('button', { name: 'newChat.checkout.restore' })).toBeNull();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(mocks.info).toHaveBeenCalledOnce();
  await act(async () => {
    fireEvent.click(branchButton());
  });
  const restoreButton = screen.getByRole('button', { name: 'newChat.checkout.restore' });
  await act(async () => {
    if (entry === 'toast') options.action.onClick();
    else fireEvent.click(restoreButton);
  });
  expect(checkout.mock.calls.filter(([req]) => req.action === 'restore')).toHaveLength(1);
  expect(mocks.success).toHaveBeenLastCalledWith('newChat.checkout.restored');
  expect(screen.queryByRole('button', { name: 'newChat.checkout.restore' })).toBeNull();
});

it.each(['unmount', 'directory'])(
  'dismisses the stale recovery toast after leaving via %s',
  async (mode) => {
    mocks.info.mockReturnValueOnce('checkout-info-toast').mockReturnValue('next-info-toast');
    const checkout = setupCheckout(true, { stashes: [{ id: 'saved', branch: 'main' }] });
    const view = render(<CheckoutRow />);
    await waitFor(() => expect(mocks.info).toHaveBeenCalledOnce());
    const action = mocks.info.mock.calls[0][1].action;
    if (mode === 'unmount') view.unmount();
    else {
      window.electronAPI.worktreeDetectCwd = vi.fn().mockResolvedValue({
        isGitRepo: true,
        gitInstalled: true,
        isInsideWorktree: false,
        repoRoot: '/other',
        currentBranch: 'main',
        supportsCheckout: true,
      });
      await act(async () => {
        view.rerender(<CheckoutRow cwd="/other" />);
      });
      await waitFor(() => expect(mocks.info).toHaveBeenCalledTimes(2));
    }
    expect(mocks.dismiss).toHaveBeenCalledWith('checkout-info-toast');
    mocks.dismiss.mockClear();
    await act(async () => {
      action.onClick();
    });
    expect(mocks.dismiss).toHaveBeenCalledWith('checkout-info-toast');
    expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
  },
);

it('reports occupied branch error after preflight when worktree is disabled', async () => {
  const checkout = setupCheckout();
  checkout.mockImplementation(async (req) => ({
    status: {
      ...checkoutStatus,
      occupied: ['feature'],
      ...(req.branch === 'feature' ? { blocked: 'occupied' } : {}),
    },
  }));
  render(<CheckoutRow checkboxDisabled />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await openPopover();
  const option = await screen.findByRole('option', { name: 'feature' });
  expect(option.getAttribute('aria-disabled')).toBe('false');
  expect(mocks.toast).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(option);
  });
  expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.occupied{"branch":"feature"}');
  expect(branchName()).toBe('main');
  expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
});

it('dismisses the previous checkout error when another branch switch starts', async () => {
  const checkout = setupCheckout();
  let current = 'before';
  checkout.mockImplementation(async (req) => {
    if (req.action === 'switch') current = req.branch;
    return {
      status: {
        ...checkoutStatus,
        current,
        ...(req.branch === 'feature' ? { blocked: 'diverged' } : {}),
      },
    };
  });
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('before'));
  fireEvent.click(branchButton());
  fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
  expect(mocks.dismiss).not.toHaveBeenCalledWith('checkout-error-toast');
  fireEvent.click(branchButton());
  fireEvent.click(await screen.findByRole('option', { name: 'main' }));
  await waitFor(() => expect(branchName()).toBe('main'));
  expect(mocks.dismiss).toHaveBeenCalledWith('checkout-error-toast');
  expect(mocks.toast).toHaveBeenCalledOnce();
});

it.each(['plain', 'carry', 'stash', 'idle', 'fetched'])(
  'only shows a success toast when checkout has extra information: %s',
  async (mode) => {
    const checkout = setupCheckout();
    let current = 'main';
    const hadChanges = mode === 'carry' || mode === 'stash';
    const target = mode === 'fetched' ? 'refs/remotes/origin/main' : 'feature';
    checkout.mockImplementation(async (req) => {
      if (req.action === 'switch') {
        const from = current;
        current = req.branch.replace(/^refs\/remotes\/origin\//, '');
        return {
          status: { ...checkoutStatus, current },
          receipt: {
            id: 'extra-info',
            from,
            to: current,
            strategy: req.strategy,
            hadChanges,
            sessions: mode === 'idle' ? [{ id: 'idle', name: 'Idle task', running: false }] : [],
            ...(mode === 'fetched' ? { fetchedCommits: 2 } : {}),
          },
        };
      }
      return { status: { ...checkoutStatus, current, files: hadChanges ? ['changed.txt'] : [] } };
    });
    render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await openPopover();
    await act(async () => {
      fireEvent.click(
        await screen.findByRole('option', {
          name: mode === 'fetched' ? /^origin\/main/ : target,
        }),
      );
    });
    if (hadChanges) {
      await screen.findByRole('dialog');
      const choice =
        mode === 'stash'
          ? 'newChat.checkout.stash{"branch":"main"}'
          : 'newChat.checkout.carry{"branch":"feature"}';
      await act(async () => {
        fireEvent.click(screen.getByRole('radio', { name: choice }));
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole('button', {
            name: `newChat.checkout.${mode === 'stash' ? 'stashConfirm' : 'carryConfirm'}`,
          }),
        );
      });
    }
    await waitFor(() =>
      expect(checkout.mock.calls.filter(([req]) => req.action === 'switch')).toHaveLength(1),
    );
    if (mode === 'plain') {
      expect(branchName()).toBe('feature');
      expect(mocks.success).not.toHaveBeenCalled();
      expect(screen.queryByRole('button', { name: 'newChat.checkout.undo' })).toBeNull();
    } else {
      const [message, options] = mocks.success.mock.calls.at(-1)!;
      const reason = {
        carry: 'carried',
        stash: 'stashed',
        idle: 'sessionsContinue',
        fetched: 'fetched',
      }[mode];
      expect(message).toContain(`newChat.checkout.${reason}`);
      if (mode === 'fetched') expect(message).toContain('"branch":"origin/main","count":2');
      expect(options.action.label).toBe('newChat.checkout.undo');
    }
  },
);

it.each([
  {
    remembered: '',
    remoteDefaultBranch: 'refs/remotes/origin/trunk',
    branches: ['main', 'master', 'feature'],
    expected: 'origin/trunk',
    source: 'refs/remotes/origin/trunk',
  },
  {
    remembered: 'remembered-source',
    remoteDefaultBranch: 'refs/remotes/origin/main',
    branches: ['main', 'feature'],
    expected: 'remembered-source',
    source: 'refs/remotes/origin/main',
  },
  { remembered: '', branches: ['main', 'master', 'feature'], expected: 'main', source: 'main' },
  { remembered: '', branches: ['master', 'feature'], expected: 'master', source: 'master' },
  { remembered: '', branches: ['feature'], expected: 'feature', source: 'feature' },
])(
  'uses the default source without saving it: $expected ($remembered)',
  async ({ remembered, remoteDefaultBranch, branches, expected, source }) => {
    setupCheckout(true, { current: 'feature' });
    vi.mocked(window.electronAPI.worktreeListBranches).mockResolvedValue({
      current: 'feature',
      branches,
      remoteDefaultBranch,
    });
    const onSourceChange = vi.fn();
    const defaultSource = vi.fn();
    render(
      <CheckoutRow
        remembered={remembered}
        onSourceChange={onSourceChange}
        defaultSource={defaultSource}
      />,
    );
    await waitFor(() => expect(branchName()).toBe('feature'));
    await toggleWorktreeSwitch();
    await waitFor(() => expect(branchName()).toBe(expected));
    expect(defaultSource).toHaveBeenLastCalledWith({
      baseRepo: '/repo',
      deviceId: null,
      sourceBranch: source,
    });
    expect(onSourceChange).not.toHaveBeenCalled();
  },
);

it.each([true, false])(
  'defaults dirty checkout to a usable choice (carry=%s)',
  async (carryAllowed) => {
    const checkout = setupCheckout(true, { files: ['file.txt'], carryAllowed });
    render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    fireEvent.click(branchButton());
    fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
    await screen.findByRole('dialog');
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios[0].checked).toBe(carryAllowed);
    expect(radios[0].disabled).toBe(!carryAllowed);
    expect(radios[1].checked).toBe(!carryAllowed);
    expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
    fireEvent.click(
      screen.getByRole('button', {
        name: `newChat.checkout.${carryAllowed ? 'carryConfirm' : 'stashConfirm'}`,
      }),
    );
    await waitFor(() =>
      expect(checkout).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'switch', strategy: carryAllowed ? 'carry' : 'stash' }),
      ),
    );
  },
);

it('places one busy notice outside the scrollable branch list', async () => {
  setupCheckout(true, { blocked: 'busy' });
  render(<CheckoutRow />);
  await waitFor(() => expect(branchName()).toBe('main'));
  fireEvent.click(branchButton());
  const option = await screen.findByRole('option', { name: 'feature' });
  expect(option.getAttribute('aria-disabled')).toBe('false');
  expect(screen.getAllByText('newChat.checkout.errors.busy')).toHaveLength(1);
  expect(screen.getByRole('listbox').contains(screen.getByTestId('checkout-menu-notices'))).toBe(
    false,
  );
  expect(option.textContent).toBe('feature');
});

it.each(['busy', 'recover'])(
  'keeps keyboard focus on the %s notice action after refresh',
  async (kind) => {
    const checkout = setupCheckout(
      true,
      kind === 'busy'
        ? { blocked: 'busy', sessions: [{ id: 'running', name: 'Active', running: true }] }
        : { stashes: [{ id: 'saved', branch: 'main' }] },
    );
    render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await waitFor(() => expect(status).toHaveBeenCalledOnce());
    let resolveStatus: (value: object) => void = () => {};
    status.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    fireEvent.click(branchButton());
    await screen.findByRole('option', { name: 'feature' });
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    const action = screen.getByRole('button', {
      name: kind === 'busy' ? 'newChat.checkout.startWorktree' : 'newChat.checkout.restore',
    });
    act(() => action.focus());
    await act(async () => {
      resolveStatus({ ...baseStatus, behind: 1 });
    });
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    expect(document.activeElement).toBe(action);
    await act(async () => {
      fireEvent.click(action);
    });
    if (kind === 'busy')
      expect(
        screen.getByRole('switch', { name: 'newChat.worktree.toggleAria' }).getAttribute('aria-checked'),
      ).toBe('true');
    else
      await waitFor(() =>
        expect(checkout).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'restore', stashId: 'saved' }),
        ),
      );
  },
);

it('explains worktree isolation directly inside the popover with expandable comparison', async () => {
  render(<BranchWorktreeChip {...props} />);
  await openPopover();
  expect(screen.getByText('newChat.workspaceCapsule.worktreeTitle')).toBeTruthy();
  expect(screen.getByText('newChat.workspaceCapsule.worktreeOnDesc')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.workspaceCapsule.worktreeCompareToggle' }));
  expect(screen.getByText('newChat.workspaceCapsule.compareDirectTitle')).toBeTruthy();
  expect(screen.getByText('newChat.workspaceCapsule.compareIsolatedTitle')).toBeTruthy();
});

it('previews the first three of sixty changed files and reports the remainder', async () => {
  const files = Array.from({ length: 60 }, (_, i) => `file-${i}.txt`);
  setupCheckout(true, { files });
  render(<CheckoutRow />);
  await waitFor(() => expect(branchButton().textContent).toBe('main'));
  fireEvent.click(branchButton());
  fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('button', { name: 'newChat.checkout.showFiles' }));
  await screen.findAllByRole('listitem');
  expect(screen.getAllByRole('listitem').map((row) => row.title)).toEqual(files.slice(0, 3));
  expect(screen.getByText(mocks.t('newChat.checkout.moreFiles', { count: 57 }))).toBeTruthy();
});

it.each([
  ['main', 'savedMissing'],
  ['feature', 'restoreChanged'],
])('uses restore reply facts when the current branch is %s', async (current, error) => {
  const checkout = setupCheckout(true, { stashes: [{ id: 'saved', branch: 'main' }] });
  render(<CheckoutRow />);
  await waitFor(() => expect(mocks.info).toHaveBeenCalledOnce());
  const action = mocks.info.mock.calls[0][1].action;
  checkout.mockClear();
  checkout.mockResolvedValue({ blocked: 'changed', status: { ...checkoutStatus, current } });
  await act(async () => {
    action.onClick();
  });
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(`newChat.checkout.errors.${error}`));
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(checkout.mock.calls.map(([req]) => req.action)).toEqual(['restore']);
  expect(checkout.mock.calls[0][0]).toEqual(
    expect.objectContaining({ expected: 'main', stashId: 'saved' }),
  );
  expect(mocks.dismiss).toHaveBeenCalledWith('checkout-info-toast');
  expect(mocks.success).not.toHaveBeenCalled();
});

it('keeps undo-specific guidance when undo is rejected after an external branch change', async () => {
  const checkout = setupCheckout();
  render(<CheckoutRow />);
  await waitFor(() => expect(branchButton().textContent).toBe('main'));
  fireEvent.click(branchButton());
  await screen.findByRole('option', { name: 'feature' });
  checkout.mockResolvedValue({
    status: { ...checkoutStatus, current: 'feature' },
    receipt: {
      id: 'receipt',
      from: 'main',
      to: 'feature',
      strategy: 'carry',
      hadChanges: true,
      sessions: [],
    },
  });
  fireEvent.click(screen.getByRole('option', { name: 'feature' }));
  await waitFor(() => expect(mocks.success).toHaveBeenCalledOnce());
  checkout.mockResolvedValue({ blocked: 'changed', status: checkoutStatus });
  await act(async () => {
    mocks.success.mock.calls[0][1].action.onClick();
  });
  await waitFor(() =>
    expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.undoChanged'),
  );
  expect(mocks.toast).toHaveBeenCalledOnce();
});

it.each([true, false, 'unknown'] as const)(
  'refreshes a stale restore action and gives visible feedback (available=%s)',
  async (available) => {
    const checkout = setupCheckout(true, { stashes: [{ id: 'saved', branch: 'main' }] });
    render(<CheckoutRow />);
    await waitFor(() => expect(mocks.info).toHaveBeenCalledOnce());
    const action = mocks.info.mock.calls[0][1].action;
    if (available === 'unknown') checkout.mockRejectedValueOnce(new Error('offline'));
    else checkout.mockResolvedValue({ status: checkoutStatus });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledWith('checkout-info-toast'));
    const before = checkout.mock.calls.length;
    checkout.mockImplementation(async (req) => ({
      status: {
        ...checkoutStatus,
        stashes: req.action === 'status' && available ? [{ id: 'saved', branch: 'main' }] : [],
      },
    }));
    await act(async () => {
      action.onClick();
    });
    await waitFor(() =>
      available
        ? expect(mocks.success).toHaveBeenCalledWith('newChat.checkout.restored')
        : expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.savedMissing'),
    );
    expect(
      checkout.mock.calls.slice(before).filter(([req]) => req.action === 'status'),
    ).toHaveLength(1);
    expect(
      checkout.mock.calls.slice(before).filter(([req]) => req.action === 'restore'),
    ).toHaveLength(available ? 1 : 0);
  },
);

it('refreshes mismatched undo receipts, reports failure, and disables toast actions during a write', async () => {
  const checkout = setupCheckout();
  let current = 'main';
  let sequence = 0;
  let finish: (value: unknown) => void = () => {};
  checkout.mockImplementation(async (req) => {
    if (req.action === 'switch') {
      const from = current;
      current = req.branch;
      return {
        status: { ...checkoutStatus, current },
        receipt: {
          id: `receipt-${++sequence}`,
          from,
          to: current,
          strategy: 'carry',
          hadChanges: true,
          sessions: [],
        },
      };
    }
    if (req.action === 'undo')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { status: { ...checkoutStatus, current } };
  });
  const view = render(<CheckoutRow />);
  await waitFor(() => expect(branchButton().textContent).toBe('main'));
  for (const branch of ['feature', 'main']) {
    fireEvent.click(branchButton());
    fireEvent.click(await screen.findByRole('option', { name: branch }));
    await waitFor(() => expect(mocks.success).toHaveBeenCalledTimes(branch === 'feature' ? 1 : 2));
  }
  const oldAction = mocks.success.mock.calls[0][1].action;
  const action = mocks.success.mock.calls[1][1].action;
  const before = checkout.mock.calls.length;
  await act(async () => {
    oldAction.onClick();
  });
  await waitFor(() =>
    expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.undoUnavailable'),
  );
  expect(checkout.mock.calls.slice(before).map(([req]) => req.action)).toEqual(['status']);
  await act(async () => {
    action.onClick();
  });
  await waitFor(() =>
    expect(mocks.update).toHaveBeenCalledWith(
      'checkout-success-toast',
      expect.any(String),
      expect.objectContaining({ action: expect.objectContaining({ disabled: true }) }),
    ),
  );
  expect(branchButton().getAttribute('aria-disabled')).toBe('true');
  await act(async () => {
    action.onClick();
  });
  expect(checkout.mock.calls.filter(([req]) => req.action === 'undo')).toHaveLength(1);
  await act(async () => {
    finish({ status: checkoutStatus, undoApplied: true });
  });
  await waitFor(() => expect(mocks.success).toHaveBeenLastCalledWith('newChat.checkout.undone'));
  const afterUndo = checkout.mock.calls.length;
  await act(async () => {
    action.onClick();
  });
  await waitFor(() =>
    expect(checkout.mock.calls.slice(afterUndo).map(([req]) => req.action)).toEqual(['status']),
  );
  expect(mocks.toast).toHaveBeenLastCalledWith('newChat.checkout.errors.undoUnavailable');
  view.unmount();
  mocks.dismiss.mockClear();
  action.onClick();
  expect(mocks.dismiss).toHaveBeenCalledWith('checkout-success-toast');
});

it('disables the restore toast while its request is running', async () => {
  const checkout = setupCheckout(true, { stashes: [{ id: 'saved', branch: 'main' }] });
  render(<CheckoutRow />);
  await waitFor(() => expect(mocks.info).toHaveBeenCalledOnce());
  const action = mocks.info.mock.calls[0][1].action;
  let finish: (value: unknown) => void = () => {};
  checkout.mockImplementation((req) =>
    req.action === 'restore'
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ status: checkoutStatus }),
  );
  await act(async () => {
    action.onClick();
  });
  await waitFor(() =>
    expect(mocks.update).toHaveBeenCalledWith(
      'checkout-info-toast',
      expect.any(String),
      expect.objectContaining({ action: expect.objectContaining({ disabled: true }) }),
    ),
  );
  await act(async () => {
    action.onClick();
  });
  expect(checkout.mock.calls.filter(([req]) => req.action === 'restore')).toHaveLength(1);
  await act(async () => {
    finish({ status: checkoutStatus });
  });
  await waitFor(() => expect(mocks.success).toHaveBeenCalledWith('newChat.checkout.restored'));
});

it('refreshes an open checkout menu on relevant running edges and coalesces bursts', async () => {
  mocks.running.set('a', { isRunning: true });
  mocks.running.set('b', { isRunning: true });
  const checkout = setupCheckout(true, {
    blocked: 'busy',
    sessions: [
      { id: 'a', name: 'Active', running: true },
      { id: 'b', name: 'Other', running: true },
    ],
  });
  const view = render(<CheckoutRow />);
  await waitFor(() => expect(branchButton().textContent).toBe('main'));
  fireEvent.click(branchButton());
  await screen.findByRole('button', { name: 'newChat.checkout.startWorktree' });
  const before = checkout.mock.calls.length;
  vi.useFakeTimers();
  try {
    const notify = () => mocks.activityListeners.forEach((listener) => listener());
    await act(async () => {
      mocks.running.set('unrelated', { isRunning: true });
      notify();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(checkout.mock.calls).toHaveLength(before);
    checkout.mockResolvedValue({
      status: {
        ...checkoutStatus,
        sessions: [
          { id: 'a', name: 'Active', running: false },
          { id: 'b', name: 'Other', running: false },
        ],
      },
    });
    await act(async () => {
      mocks.running.set('a', { isRunning: false });
      notify();
      mocks.running.set('b', { isRunning: false });
      notify();
      notify();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(checkout.mock.calls.slice(before).map(([req]) => req.action)).toEqual(['status']);
    expect(screen.queryByRole('button', { name: 'newChat.checkout.startWorktree' })).toBeNull();
    expect(screen.getByRole('option', { name: /^origin\/main/ }).textContent).toContain(
      'newChat.workspaceCapsule.remoteOptionSub',
    );
    expect(screen.getByRole('button', { name: 'newChat.checkout.useWorktree' })).toBeTruthy();
    checkout.mockResolvedValue({
      status: {
        ...checkoutStatus,
        blocked: 'busy',
        sessions: [
          { id: 'a', name: 'Active', running: true },
          { id: 'b', name: 'Other', running: true },
        ],
      },
    });
    await act(async () => {
      mocks.running.set('a', { isRunning: true });
      mocks.running.set('b', { isRunning: true });
      notify();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(screen.getByRole('button', { name: 'newChat.checkout.startWorktree' })).toBeTruthy();
    expect(screen.getByRole('option', { name: /^origin\/main/ }).textContent).toContain(
      'newChat.checkout.remoteAutoWorktreeSub',
    );
    const beforeToggle = checkout.mock.calls.length;
    mocks.running.set('a', { isRunning: false });
    notify();
    fireEvent.click(screen.getByRole('switch', { name: 'newChat.worktree.toggleAria' }));
    expect(mocks.activityListeners.size).toBe(0);
    await act(async () => {
      notify();
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(checkout.mock.calls).toHaveLength(beforeToggle);
    view.unmount();
    expect(mocks.activityListeners.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('refreshes remote checkout status only for the matching device activity', async () => {
  clearRemoteSessionActivity();
  const checkout = setupCheckout(true, {
    blocked: 'busy',
    sessions: [{ id: 'a', name: 'Remote', running: true }],
  });
  invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'worktree:checkout') return checkout(args[0]);
    if (channel === 'worktree:detect-cwd')
      return window.electronAPI.worktreeDetectCwd({ cwd: '/repo' });
    if (channel === 'worktree:list-branches')
      return window.electronAPI.worktreeListBranches({ baseRepo: '/repo' });
    if (channel === 'worktree:suggest-name') return { name: 'test' };
    if (channel === 'worktree:branch-sync-status') return baseStatus;
    return {};
  });
  applyRemoteSessionActivity('pc', { sessionId: 'a', phase: 'running' });
  const view = render(<CheckoutRow deviceId="pc" />);
  await waitFor(() => expect(branchButton().textContent).toBe('main'));
  fireEvent.click(branchButton());
  await screen.findByRole('button', { name: 'newChat.checkout.startWorktree' });
  const before = checkout.mock.calls.length;
  vi.useFakeTimers();
  try {
    checkout.mockResolvedValue({
      status: { ...checkoutStatus, sessions: [{ id: 'a', name: 'Remote', running: false }] },
    });
    await act(async () => {
      applyRemoteSessionActivity('other', { sessionId: 'a', phase: 'completed', attention: true });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(checkout.mock.calls).toHaveLength(before);
    await act(async () => {
      applyRemoteSessionActivity('pc', { sessionId: 'a', phase: 'completed' });
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(checkout.mock.calls.slice(before).map(([req]) => req.action)).toEqual(['status']);
    expect(screen.queryByRole('button', { name: 'newChat.checkout.startWorktree' })).toBeNull();
    expect(screen.getByRole('option', { name: /^origin\/main/ }).textContent).toContain(
      'newChat.workspaceCapsule.remoteOptionSub',
    );
  } finally {
    view.unmount();
    clearRemoteSessionActivity();
    vi.useRealTimers();
  }
});

it.each(['pending', 'lost-reply'])('stops result reads after unmount: %s', async (mode) => {
  const checkout = setupCheckout();
  let finish!: (value: unknown) => void;
  let fail!: (error: Error) => void;
  checkout.mockImplementation((req) =>
    req.action === 'switch'
      ? new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
      : Promise.resolve({ status: checkoutStatus }),
  );
  const view = render(<CheckoutRow />);
  await waitFor(() => expect(branchButton().textContent).toBe('main'));
  fireEvent.click(branchButton());
  fireEvent.click(await screen.findByRole('option', { name: 'feature' }));
  await waitFor(() => expect(finish).toBeDefined());
  const readsBeforeUnmount = checkout.mock.calls.length;
  view.unmount();
  await act(async () => {
    if (mode === 'pending') finish({ pending: true, operationId: 'original-write' });
    else fail(new Error('Lost reply'));
  });
  expect(checkout.mock.calls).toHaveLength(readsBeforeUnmount);
  expect(checkout.mock.calls.filter(([req]) => req.action === 'result')).toHaveLength(0);
  expect(checkout.mock.calls.filter(([req]) => req.action === 'switch')).toHaveLength(1);
});

it.each([{ current: 'abc123', head: 'abc123' }, { current: 'HEAD', head: '' }])(
  'publishes HEAD for an unnamed checkout %j', async (status) => {
    setupCheckout(true, status);
    const branchView = vi.fn();
    render(<CheckoutRow branchView={branchView} />);
    await waitFor(() => expect(branchButton().textContent).toBe('HEAD'));
    expect(branchView.mock.lastCall?.[0]?.displayedBranch).toBe('HEAD');
  },
);

it.each([
  ['local status timeout', new Error('[INTERNAL] checkout:timeout')],
  ['remote invoke timeout', new Error('[DEVICE_LINK_TIMEOUT] invoke timed out')],
])('surfaces timeout guidance separately from generic git errors (%s)', async (_label, error) => {
  const checkout = setupCheckout();
  checkout.mockRejectedValueOnce(error);
  render(<CheckoutRow />);
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.timeout'));
  expect(mocks.toast).not.toHaveBeenCalledWith('newChat.checkout.errors.git');
});

it('enables one-click rebase sync when a diverged branch is clean and conflict-free', async () => {
  status.mockResolvedValue({
    ...baseStatus,
    ahead: 2,
    behind: 3,
    dirtyFiles: 0,
    blocked: 'diverged',
    divergedConflict: false,
  });
  sync.mockResolvedValue({
    status: { ...baseStatus, ahead: 2, behind: 0, dirtyFiles: 0 },
    updated: 3,
    syncedMode: 'rebase',
  });
  render(<BranchWorktreeChip {...props} />);
  await waitFor(() => expect(status).toHaveBeenCalledOnce());
  await openPopover();
  const rebaseButton = screen.getByRole('button', {
    name: 'newChat.branchSync.rebaseNow',
  });
  expect(rebaseButton.hasAttribute('disabled')).toBe(false);
  fireEvent.click(rebaseButton);
  await waitFor(() =>
    expect(sync).toHaveBeenCalledWith({
      baseRepo: '/repo',
      branch: 'main',
      waitForResult: true,
      strategy: 'rebase',
    }),
  );
});

it('opens conflict details and invokes Agent handoff when a diverged branch has conflicts', async () => {
  status.mockResolvedValue({
    ...baseStatus,
    ahead: 2,
    behind: 1,
    dirtyFiles: 0,
    blocked: 'diverged',
    divergedConflict: true,
    divergedConflictFiles: ['src/auth.ts', 'src/sync.ts'],
  });
  const onResolveBranchConflict = vi.fn();
  render(
    <BranchWorktreeChip {...props} onResolveBranchConflict={onResolveBranchConflict} />,
  );
  await waitFor(() => expect(status).toHaveBeenCalledOnce());
  await openPopover();
  const resolveBtn = await screen.findByRole('button', {
    name: 'newChat.branchSync.askAgentResolve',
  });
  fireEvent.click(resolveBtn);
  expect(onResolveBranchConflict).toHaveBeenCalledWith({
    baseRepo: '/repo',
    branch: 'main',
    remote: 'origin',
    remoteBranch: 'main',
    ahead: 2,
    behind: 1,
    dirtyFiles: 0,
    hasConflict: true,
    conflictFiles: ['src/auth.ts', 'src/sync.ts'],
  });
});

it('progressively reveals AI workspace cleanup by clutter tier, supports 7-day red-dot snooze, and opens inline guide', async () => {
  const onOrganizeWorkspace = vi.fn();
  const clutterApi = vi.fn();
  Object.assign(window.electronAPI, { worktreeWorkspaceClutterSummaryV3: clutterApi });

  clutterApi.mockResolvedValueOnce({
    localBranchCount: 4,
    cindyBranchCount: 1,
    worktreeCount: 1,
    idleWorktreeCount: 0,
    activeWorktreeCount: 1,
    failedCleanupCount: 0,
    protectedWorktreePaths: ['/repo/.cindy-worktrees/live'],
    tier: 'healthy',
  });
  const view = render(<BranchWorktreeChip {...props} onOrganizeWorkspace={onOrganizeWorkspace} />);
  await waitFor(() => expect(clutterApi).toHaveBeenCalledOnce());
  expect(screen.queryByTestId('workspace-clutter-red-dot')).toBeNull();
  await openPopover();
  expect(screen.queryByTestId('workspace-cleanup-entry')).toBeNull();

  fireEvent.click(screen.getByTestId('workspace-guide-footer-btn'));
  expect(screen.getByTestId('workspace-guide-pane')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.workspaceCapsule.back' }));
  expect(screen.queryByTestId('workspace-guide-pane')).toBeNull();

  clutterApi.mockResolvedValue({
    localBranchCount: 24,
    cindyBranchCount: 16,
    worktreeCount: 7,
    idleWorktreeCount: 6,
    activeWorktreeCount: 1,
    failedCleanupCount: 1,
    protectedWorktreePaths: ['/repo/.cindy-worktrees/live'],
    tier: 'urgent',
  });
  view.rerender(<BranchWorktreeChip {...props} baseRepo="/repo-heavy" onOrganizeWorkspace={onOrganizeWorkspace} />);
  await waitFor(() => expect(screen.getByTestId('workspace-clutter-red-dot')).toBeTruthy());
  const cleanupEntry = await screen.findByTestId('workspace-cleanup-entry');
  fireEvent.click(cleanupEntry);
  expect(screen.getByTestId('workspace-cleanup-pane')).toBeTruthy();

  fireEvent.click(screen.getByTestId('snooze-cleanup-red-dot-btn'));
  expect(screen.queryByTestId('workspace-clutter-red-dot')).toBeNull();
  expect(mocks.info).toHaveBeenCalledWith('newChat.workspaceCleanup.snoozedToast');

  fireEvent.click(screen.getByTestId('workspace-cleanup-entry'));
  fireEvent.click(screen.getByTestId('start-ai-cleanup-btn'));
  expect(onOrganizeWorkspace).toHaveBeenCalledWith({
    baseRepo: '/repo-heavy',
    scopes: { merged: true, worktrees: true, unpushed: false },
    protectedWorktreePaths: ['/repo/.cindy-worktrees/live'],
  });
});

it('keeps the origin/main capsule label stable while opening the popover refreshes branches', async () => {
  setupCheckout(true, { current: 'main' });
  let resolveRefresh!: (value: {
    current: string;
    branches: string[];
    remoteDefaultBranch?: string;
  }) => void;
  const listBranches = vi.mocked(window.electronAPI.worktreeListBranches);
  listBranches
    .mockResolvedValueOnce({
      current: 'main',
      branches: ['main', 'feature'],
      remoteDefaultBranch: 'refs/remotes/origin/main',
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );

  render(<CheckoutRow remembered="" />);
  await waitFor(() => expect(branchName()).toBe('main'));
  await toggleWorktreeSwitch();
  await waitFor(() => expect(branchName()).toBe('origin/main'));

  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());

  fireEvent.click(branchButton());
  await waitFor(() => expect(listBranches).toHaveBeenCalledTimes(2));

  expect(branchName()).toBe('origin/main');
  expect(screen.getByRole('listbox')).toBeTruthy();

  await act(async () => {
    resolveRefresh({
      current: 'main',
      branches: ['main', 'feature', 'next'],
      remoteDefaultBranch: 'refs/remotes/origin/main',
    });
  });

  expect(branchName()).toBe('origin/main');
  expect(screen.getByRole('option', { name: 'next' })).toBeTruthy();
});

it('reports null branch view while detectCwd is pending and null displayedBranch when detectCwd fails', async () => {
  setupCheckout();
  let rejectDetect!: (err: Error) => void;
  vi.mocked(window.electronAPI.worktreeDetectCwd).mockImplementationOnce(
    () => new Promise((_resolve, reject) => { rejectDetect = reject; }),
  );
  const branchView = vi.fn();
  render(<CheckoutRow branchView={branchView} />);

  expect(branchView.mock.lastCall?.[0]).toBeNull();

  await act(async () => {
    rejectDetect(new Error('[INTERNAL] Worktree directory probe failed'));
  });
  await waitFor(() => {
    expect(branchView.mock.lastCall?.[0]).toMatchObject({
      cwd: '/repo',
      deviceId: null,
      displayedBranch: null,
    });
  });
});

describe('worktree workspace UX (P0+P1+P2)', () => {
  afterEach(() => {
    const api = window.electronAPI as unknown as Record<string, unknown>;
    delete api.worktreeCleanupCandidates;
    delete api.worktreeCleanupIdle;
    delete api.worktreeGetAutoCleanupPolicy;
    delete api.worktreeSetAutoCleanupPolicy;
  });

  it('enters an idle existing linked worktree directly without flipping switch, and exits back to main in 1 click', async () => {
    const linkedPath = '/repo/.cindy-worktrees/feat-pay';
    setupCheckout(true, {
      current: 'main',
      occupied: ['feature'],
      linkedWorktrees: [
        {
          branch: 'feature',
          path: linkedPath,
          managed: true,
          dirtyFiles: 3,
          sessions: [],
        },
      ],
    });
    const onEnabledChange = vi.fn();
    render(<CheckoutRow onEnabledChange={onEnabledChange} />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await openPopover();

    expect(screen.getByTestId('existing-worktrees-group')).toBeTruthy();
    const existingOpt = screen.getByTestId('existing-worktree-option');
    expect(existingOpt.textContent).toContain('feature');
    expect(existingOpt.textContent).toContain('newChat.workspaceCapsule.uncommittedCount{"count":3}');

    await act(async () => {
      fireEvent.click(existingOpt);
    });
    expect(onEnabledChange).not.toHaveBeenCalled();
    expect(branchName()).toBe('feature');
    expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
      'existing',
    );
    expect(screen.queryByTestId('create-agent-worktree-exit')).toBeNull();

    await openPopover();
    const activeBanner = screen.getByTestId('worktree-existing-active-banner');
    expect(activeBanner.textContent).toContain('feature');
    await act(async () => {
      fireEvent.click(screen.getByTestId('worktree-return-to-main-btn'));
    });
    expect(branchName()).toBe('main');
    expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
      'main',
    );
    expect(screen.queryByTestId('worktree-existing-active-banner')).toBeNull();
    expect(screen.queryByTestId('create-agent-worktree-indicator')).toBeNull();
  });

  it.each(['return button', 'main branch'] as const)('uses the main directory for this draft after %s even when new copies are the default', async action => {
    const checkout = setupCheckout(true, {
      occupied: ['feature'],
      linkedWorktrees: [{
        branch: 'feature', path: '/repo/.cindy-worktrees/feature', managed: true, dirtyFiles: 3, sessions: [],
      }],
    });
    const onEnabledChange = vi.fn();
    render(<CheckoutRow defaultEnabled remembered="feature" onEnabledChange={onEnabledChange} />);
    await waitFor(() => expect(branchName()).toBe('feature'));
    await openPopover();
    fireEvent.click(await screen.findByTestId('dirty-source-enter-existing-btn'));
    await waitFor(() => expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe('existing'));
    await openPopover();
    await act(async () => {
      fireEvent.click(action === 'return button'
        ? screen.getByTestId('worktree-return-to-main-btn')
        : await screen.findByRole('option', { name: /^main/ }));
    });
    expect(branchName()).toBe('main');
    expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe('main');
    expect(screen.queryByTestId('create-agent-worktree-indicator')).toBeNull();
    expect(onEnabledChange).not.toHaveBeenCalled();
    expect(checkout.mock.calls.every(([req]) => req.action === 'status')).toBe(true);
  });

  it('offers inline busy choice for a running linked worktree and warns when creating a new copy from a dirty branch', async () => {
    const linkedPath = '/repo/.cindy-worktrees/feat-pay';
    setupCheckout(true, {
      current: 'main',
      occupied: ['feature'],
      linkedWorktrees: [
        {
          branch: 'feature',
          path: linkedPath,
          managed: true,
          dirtyFiles: 2,
          sessions: [{ id: 'sess-1', name: 'Pay fix', running: true }],
        },
      ],
    });
    const onEnabledChange = vi.fn();
    render(<CheckoutRow onEnabledChange={onEnabledChange} />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await openPopover();

    await act(async () => {
      fireEvent.click(screen.getByTestId('existing-worktree-option'));
    });
    expect(screen.getByTestId('existing-worktree-busy-choice')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('existing-wt-busy-new-copy'));
    });
    expect(onEnabledChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
      'oneoff',
    );

    await openPopover();
    expect(screen.getByTestId('dirty-source-worktree-banner')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('dirty-source-enter-existing-btn'));
    });
    expect(screen.getByTestId('create-agent-branch-chip').getAttribute('data-worktree-mode')).toBe(
      'existing',
    );
    expect(branchName()).toBe('feature');
  });

  it('explains a branch-only reminder when the direct cleanup scan returns no worktrees', async () => {
    const cleanupIdle = vi.fn();
    Object.assign(window.electronAPI, {
      worktreeWorkspaceClutterSummaryV3: vi.fn().mockResolvedValue({
        localBranchCount: 20, cindyBranchCount: 0, worktreeCount: 0, idleWorktreeCount: 0,
        activeWorktreeCount: 0, failedCleanupCount: 0, protectedWorktreePaths: [], tier: 'urgent',
      }),
      worktreeCleanupCandidates: vi.fn().mockResolvedValue({
        baseRepo: '/repo', items: [], totalIdleBytes: 0, safeReclaimableBytes: 0, isMacOs: false,
      }),
      worktreeCleanupIdle: cleanupIdle,
    });
    render(<BranchWorktreeChip {...props} onOrganizeWorkspace={vi.fn()} />);
    await screen.findByTestId('workspace-clutter-red-dot');
    await openPopover();
    fireEvent.click(await screen.findByText('newChat.workspaceCleanup.branchOnlyTitle'));
    fireEvent.click(screen.getByText('newChat.workspaceCleanup.tabDirect'));
    await screen.findByText('newChat.workspaceCleanup.branchOnlyEmpty');
    expect(screen.getByTestId('run-direct-cleanup-btn').hasAttribute('disabled')).toBe(true);
    expect(cleanupIdle).not.toHaveBeenCalled();
  });

  describe('direct cleanup scan availability', () => {
    const empty = {
      baseRepo: '/repo', isMacOs: false, totalIdleBytes: 0, safeReclaimableBytes: 0,
      items: [], measuredCount: 0, candidateCount: 0,
    };
    const item = {
      name: 'idle', path: '/repo/.cindy-worktrees/idle', managed: true, merged: false,
      dirtyFiles: 0, unpushedCommits: 0, idleDays: 10, hasKeepSentinel: false, failedRecycle: false,
    };
    const rescan = 'settings.worktreeStorage.rescan';
    const unavailable = 'ccAgent.worktreeStorage.shortUnavailable';
    const cooling = new Error('Worktree scan cooling down after Git timeout');

    async function openCleanup(read: ReturnType<typeof vi.fn>) {
      const cleanupIdle = vi.fn();
      const legacy = vi.fn();
      Object.assign(window.electronAPI, {
        worktreeWorkspaceClutterSummaryV3: vi.fn().mockResolvedValue({
          localBranchCount: 10, cindyBranchCount: 6, worktreeCount: 2, idleWorktreeCount: 2,
          activeWorktreeCount: 0, failedCleanupCount: 0, protectedWorktreePaths: [], tier: 'suggest',
        }),
        worktreeCleanupCandidates: legacy,
        worktreeCleanupCandidatesV3: (request: { cacheOnly?: boolean }) => request.cacheOnly ? Promise.resolve(null) : read(request),
        worktreeCleanupIdle: cleanupIdle,
      });
      const chip = (baseRepo: string) => <BranchWorktreeChip {...props} baseRepo={baseRepo} onOrganizeWorkspace={vi.fn()} />;
      const { rerender } = render(chip(props.baseRepo));
      await openPopover();
      fireEvent.click(await screen.findByTestId('workspace-cleanup-entry'));
      return { cleanupIdle, legacy, switchRepo: (repo: string) => rerender(chip(repo)) };
    }

    function expectUnavailable() {
      expect(screen.getByText(unavailable)).toBeTruthy();
      expect(screen.getByText('ccAgent.worktreeStorage.retryScanLater')).toBeTruthy();
      expect(screen.getByText(rescan).closest('button')).toHaveProperty('disabled', false);
      expect(screen.queryByText('newChat.workspaceCleanup.noSafeItems')).toBeNull();
      expect(screen.queryByText('newChat.workspaceCleanup.reclaimableLabel')).toBeNull();
      expect(screen.queryByText(/workspaceCleanup.safeCountLabel/)).toBeNull();
      expect(screen.queryByTestId('run-direct-cleanup-btn')).toBeNull();
      expect(screen.queryByTestId('confirm-direct-cleanup-btn')).toBeNull();
    }

    it('keeps retry available on first open during cooldown and accepts a confirmed empty V3 result', async () => {
      const read = vi.fn().mockRejectedValueOnce(cooling).mockResolvedValueOnce(empty);
      const { cleanupIdle } = await openCleanup(read);
      await screen.findByText(unavailable);
      expectUnavailable();
      expect(read).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByText(rescan));
      await screen.findByText('newChat.workspaceCleanup.noSafeItems');
      expect(read).toHaveBeenLastCalledWith(expect.objectContaining({
        baseRepo: '/repo', viewId: read.mock.calls[0][0].viewId, forceRefresh: true,
      }));
      expect(screen.queryByText(unavailable)).toBeNull();
      expect(screen.queryByText('settings.worktreeStorage.overviewIncomplete')).toBeNull();
      expect(screen.getByTestId('run-direct-cleanup-btn')).toHaveProperty('disabled', true);
      expect(cleanupIdle).not.toHaveBeenCalled();
    });

    it('marks partial sizes in the cleanup list and the selected total', async () => {
      const listed = { ...empty, candidateCount: 1, measuredCount: 1, safeReclaimableBytes: 2048,
        items: [{ ...item, category: 'safe', sizeBytes: 2048, sizeApproximate: true, sizeMeasuredAt: Date.now() }] };
      await openCleanup(vi.fn().mockResolvedValue(listed));
      await screen.findByText(item.name);
      expect(screen.queryAllByText(/^≥ 2(\.0)? KB$/).length).toBeGreaterThanOrEqual(2);
    });

    it('keeps known sizes on open and measures them again only after an explicit rescan', async () => {
      const listed = { ...empty, candidateCount: 1, measuredCount: 1,
        items: [{ ...item, category: 'safe', sizeBytes: 42, sizeMeasuredAt: Date.now() - 60_000 }] };
      const read = vi.fn().mockResolvedValue(listed);
      const measure = vi.fn(async () => ({ bytes: 2048, approximate: false, measuredAt: Date.now() }));
      Object.assign(window.electronAPI, { worktreeCandidateSize: measure });
      try {
        await openCleanup(read);
        await screen.findByText(item.name);
        expect(measure).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText(rescan));
        await waitFor(() => expect(measure).toHaveBeenCalledExactlyOnceWith({
          viewId: read.mock.calls[0][0].viewId, path: item.path, refresh: true,
        }));
        await waitFor(() => expect(screen.getAllByText(/^2(\.0)? KB$/).length).toBeGreaterThan(0));
      } finally {
        Reflect.deleteProperty(window.electronAPI, 'worktreeCandidateSize');
      }
    });

    it('distinguishes a partial scan from a refused rescan and recovers without reopening', async () => {
      const read = vi.fn().mockResolvedValueOnce({
        ...empty, candidateCount: 2, retryLater: true,
        items: ['a', 'b'].map(name => ({ ...item, name, path: '/repo/' + name, category: 'protected', unchecked: true })),
      }).mockRejectedValueOnce(cooling).mockResolvedValueOnce({
        ...empty, candidateCount: 1, measuredCount: 1, items: [{ ...item, category: 'safe', sizeBytes: 42 }],
      });
      const { cleanupIdle } = await openCleanup(read);
      await screen.findByText('settings.worktreeStorage.overviewIncomplete');
      expect(screen.getByText(/measurementProgress.*"measured":0,"total":2/)).toBeTruthy();
      expect(screen.getByText(/protectedSummary.*"count":2/)).toBeTruthy();
      fireEvent.click(screen.getByText(rescan));
      await screen.findByText(unavailable);
      expectUnavailable();
      fireEvent.click(screen.getByText(rescan));
      await screen.findByText(item.name);
      expect(screen.getByTestId('run-direct-cleanup-btn')).toHaveProperty('disabled', false);
      expect(screen.queryByText(unavailable)).toBeNull();
      expect(cleanupIdle).not.toHaveBeenCalled();
    });

    it('invalidates pending confirmation and selections on a failed refresh, including a missing host result', async () => {
      const pending = Promise.withResolvers<never>();
      const read = vi.fn().mockResolvedValueOnce({
        ...empty, candidateCount: 1, items: [{ ...item, category: 'caution', unpushedCommits: 1 }],
      }).mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('UNSUPPORTED_CAPABILITY'));
      const { cleanupIdle, legacy } = await openCleanup(read);
      fireEvent.click((await screen.findByText(item.name)).closest('label')!);
      fireEvent.click(screen.getByTestId('run-direct-cleanup-btn'));
      expect(screen.getByTestId('confirm-direct-cleanup-btn')).toBeTruthy();
      fireEvent.click(screen.getByText(rescan));
      expect(screen.queryByTestId('confirm-direct-cleanup-btn')).toBeNull();
      expect(screen.getByTestId('run-direct-cleanup-btn')).toHaveProperty('disabled', true);
      await act(async () => pending.reject(cooling));
      expectUnavailable();
      expect(screen.queryByText(item.name)).toBeNull();
      await act(async () => fireEvent.click(screen.getByText(rescan)));
      expectUnavailable();
      expect(read).toHaveBeenCalledTimes(3);
      expect(legacy).not.toHaveBeenCalled();
      expect(cleanupIdle).not.toHaveBeenCalled();
    });

    it('ignores a delayed refusal when a different repository has already loaded', async () => {
      const stale = Promise.withResolvers<never>();
      const read = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValueOnce({ ...empty, baseRepo: '/other' });
      const { cleanupIdle, switchRepo } = await openCleanup(read);
      await screen.findByText('newChat.workspaceCleanup.scanning');
      switchRepo('/other');
      await screen.findByText('newChat.workspaceCleanup.noSafeItems');
      expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ baseRepo: '/other' }));
      await act(async () => stale.reject(cooling));
      expect(screen.getByText('newChat.workspaceCleanup.noSafeItems')).toBeTruthy();
      expect(screen.queryByText(unavailable)).toBeNull();
      expect(cleanupIdle).not.toHaveBeenCalled();
    });

    it('ignores a delayed success after leaving and reopening the direct view', async () => {
      const stale = Promise.withResolvers<unknown>();
      const read = vi.fn().mockReturnValueOnce(stale.promise).mockRejectedValueOnce(cooling);
      const { cleanupIdle } = await openCleanup(read);
      await screen.findByText('newChat.workspaceCleanup.scanning');
      fireEvent.click(screen.getByText('newChat.workspaceCleanup.tabAi'));
      fireEvent.click(screen.getByText('newChat.workspaceCleanup.tabDirect'));
      await screen.findByText(unavailable);
      expect(read.mock.calls[1][0].viewId).not.toBe(read.mock.calls[0][0].viewId);
      await act(async () => stale.resolve({ ...empty, items: [{ ...item, category: 'safe' }] }));
      expectUnavailable();
      expect(screen.queryByText(item.name)).toBeNull();
      expect(cleanupIdle).not.toHaveBeenCalled();
    });
  });

  it('defaults workspace cleanup pane to direct zero-AI batch cleanup when local cleanup IPCs exist', async () => {
    const clutterApi = vi.fn().mockResolvedValue({
      localBranchCount: 10,
      cindyBranchCount: 6,
      worktreeCount: 3,
      idleWorktreeCount: 2,
      activeWorktreeCount: 1,
      failedCleanupCount: 0,
      protectedWorktreePaths: ['/repo/.cindy-worktrees/live'],
      estimatedIdleBytes: 256 * 1024 * 1024,
      tier: 'suggest',
    });
    const candidatesApi = vi.fn().mockResolvedValue({
      baseRepo: '/repo',
      isMacOs: false,
      totalIdleBytes: 256 * 1024 * 1024,
      safeReclaimableBytes: 128 * 1024 * 1024,
      items: [
        {
          path: '/repo/.cindy-worktrees/old-merged',
          name: 'cindy/old-merged',
          branch: 'cindy/old-merged',
          managed: true,
          category: 'safe',
          sizeBytes: 128 * 1024 * 1024,
          dirtyFiles: 0,
          unpushedCommits: 0,
          merged: true,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 16,
        },
        {
          path: '/repo/.cindy-worktrees/unchecked',
          name: 'unchecked-worktree',
          managed: true, category: 'caution', unchecked: true, dirtyFiles: 0, unpushedCommits: 0,
          merged: false, hasKeepSentinel: false, failedRecycle: false, idleDays: 0,
        },
        {
          path: '/repo/.cindy-worktrees/unpushed',
          name: 'unpushed-worktree',
          managed: true, category: 'caution', dirtyFiles: 0, unpushedCommits: 1,
          merged: false, hasKeepSentinel: false, failedRecycle: false, idleDays: 3,
        },
        {
          path: '/repo/.cindy-worktrees/live',
          name: 'cindy/live',
          branch: 'cindy/live',
          managed: true,
          category: 'protected',
          sizeBytes: 128 * 1024 * 1024,
          dirtyFiles: 0,
          unpushedCommits: 0,
          merged: false,
          hasKeepSentinel: false,
          failedRecycle: false,
          idleDays: 0,
          protectedReason: 'running-session',
        },
      ],
    });
    const cleanApi = vi.fn().mockResolvedValue({
      removedCount: 1,
      reclaimedBytes: 128 * 1024 * 1024,
      results: [{ path: '/repo/.cindy-worktrees/old-merged', name: 'cindy/old-merged', ok: true, reclaimedBytes: 128 * 1024 * 1024 }],
    });
    const getPolicyApi = vi.fn().mockResolvedValue({
      enabled: false,
      idleDays: 14,
      deleteMergedBranches: true,
      customized: false,
    });
    Object.assign(window.electronAPI, {
      worktreeWorkspaceClutterSummaryV3: clutterApi,
      worktreeCleanupCandidates: candidatesApi,
      worktreeCleanupIdle: cleanApi,
      worktreeGetAutoCleanupPolicy: getPolicyApi,
      worktreeSetAutoCleanupPolicy: vi.fn(),
    });

    render(<BranchWorktreeChip {...props} onOrganizeWorkspace={vi.fn()} />);
    await openPopover();
    fireEvent.click(await screen.findByTestId('workspace-cleanup-entry'));
    await waitFor(() => expect(candidatesApi).toHaveBeenCalledWith({ baseRepo: '/repo' }));

    const uncheckedRow = (await screen.findByText('unchecked-worktree')).closest('label')!;
    const unpushedRow = screen.getByText('unpushed-worktree').closest('label')!;
    expect(uncheckedRow.querySelector('input[type=checkbox]')).toHaveProperty('disabled', true);
    fireEvent.click(uncheckedRow.querySelector('input[type=checkbox]')!);
    fireEvent.click(unpushedRow.querySelector('input[type=checkbox]')!);
    fireEvent.click(await screen.findByTestId('run-direct-cleanup-btn'));
    expect(cleanApi).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('confirm-direct-cleanup-btn'));
    await waitFor(() =>
      expect(cleanApi).toHaveBeenCalledWith({
        baseRepo: '/repo',
        paths: ['/repo/.cindy-worktrees/old-merged', '/repo/.cindy-worktrees/unpushed'],
        allowUnpushed: true,
        deleteMergedBranches: true,
      }),
    );
  });

  it('shows sparse checkout scope picker only when worktree mode is on and repo declares profiles', async () => {
    window.localStorage.clear();
    setupCheckout();
    Object.assign(window.electronAPI, {
      worktreeListSparseProfiles: vi.fn().mockResolvedValue({
        profiles: [
          { id: 'docs-tools', summary: 'Docs & scripts', pathCount: 3 },
          { id: 'ugc-code', summary: 'Code only', pathCount: 12 },
        ],
        defaultProfile: 'docs-tools',
      }),
    });
    const onEffectiveSparseProfileChange = vi.fn();

    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onEffectiveSparseProfileChange={onEffectiveSparseProfileChange}
        variant="advancedOnly"
      />,
    );

    await waitFor(() => expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith('docs-tools'));
    expect(screen.getByTestId('create-agent-worktree-sparse-badge').textContent).toContain('docs-tools');

    await openPopover();
    expect(screen.getByTestId('worktree-sparse-profile-picker')).toBeTruthy();

    cleanup();
    Object.assign(window.electronAPI, {
      worktreeListSparseProfiles: vi.fn().mockResolvedValue({ profiles: [] }),
    });
    const onEmptySparseProfileChange = vi.fn();
    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onEffectiveSparseProfileChange={onEmptySparseProfileChange}
        variant="advancedOnly"
      />,
    );
    await waitFor(() => expect(branchName()).toBe('main'));
    await waitFor(() => expect(onEmptySparseProfileChange).toHaveBeenLastCalledWith(null));
    expect(screen.queryByTestId('create-agent-worktree-sparse-badge')).toBeNull();
    await openPopover();
    expect(screen.queryByTestId('worktree-sparse-profile-picker')).toBeNull();
  });

  it('reports pending sparse discovery separately from a resolved full checkout', async () => {
    window.localStorage.clear();
    setupCheckout();
    let resolveProfiles: (result: { profiles: [] }) => void = () => {};
    const pendingProfiles = new Promise<{ profiles: [] }>((resolve) => { resolveProfiles = resolve; });
    const listProfiles = vi.fn().mockReturnValue(pendingProfiles);
    Object.assign(window.electronAPI, { worktreeListSparseProfiles: listProfiles });
    const onEffectiveSparseProfileChange = vi.fn();

    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onEffectiveSparseProfileChange={onEffectiveSparseProfileChange}
        variant="advancedOnly"
      />,
    );

    await waitFor(() => expect(listProfiles).toHaveBeenCalled());
    expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith(undefined);
    resolveProfiles({ profiles: [] });
    await waitFor(() => expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith(null));
  });

  it('blocks submission state on transient sparse discovery failure and offers recovery actions', async () => {
    window.localStorage.clear();
    setupCheckout();
    const listProfiles = vi.fn().mockRejectedValue(new Error('temporary failure'));
    Object.assign(window.electronAPI, { worktreeListSparseProfiles: listProfiles });
    const onEffectiveSparseProfileChange = vi.fn();
    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onEffectiveSparseProfileChange={onEffectiveSparseProfileChange}
        variant="advancedOnly"
      />,
    );

    await openPopover();
    await waitFor(() => expect(screen.getByTestId('worktree-sparse-profile-error')).toBeTruthy());
    expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith(undefined);
    fireEvent.click(screen.getByTestId('worktree-sparse-retry-btn'));
    await waitFor(() => expect(listProfiles).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('worktree-sparse-use-full-btn'));
    await waitFor(() => expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith(null));
    expect(screen.queryByTestId('worktree-sparse-profile-error')).toBeNull();
  });

  it('keeps a saved sparse choice when discovery fails instead of falling back to full checkout', async () => {
    window.localStorage.clear();
    writeWorktreeSparseProfilePref(null, '/repo', 'ugc-code');
    setupCheckout();
    Object.assign(window.electronAPI, {
      worktreeListSparseProfiles: vi.fn().mockRejectedValue(new Error('temporary failure')),
    });
    const onEffectiveSparseProfileChange = vi.fn();
    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onEffectiveSparseProfileChange={onEffectiveSparseProfileChange}
        variant="advancedOnly"
      />,
    );

    await waitFor(() => expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith('ugc-code'));
    expect(screen.queryByTestId('worktree-sparse-profile-error')).toBeNull();
  });

  it('keeps a saved full-workspace choice usable when discovery fails', async () => {
    window.localStorage.clear();
    writeWorktreeSparseProfilePref(null, '/repo', null);
    setupCheckout();
    Object.assign(window.electronAPI, {
      worktreeListSparseProfiles: vi.fn().mockRejectedValue(new Error('temporary failure')),
    });
    const onEffectiveSparseProfileChange = vi.fn();
    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onEffectiveSparseProfileChange={onEffectiveSparseProfileChange}
        variant="advancedOnly"
      />,
    );

    await waitFor(() => expect(onEffectiveSparseProfileChange).toHaveBeenLastCalledWith(null));
    await openPopover();
    expect(screen.queryByTestId('worktree-sparse-profile-error')).toBeNull();
  });

  it('retries failed directory detection when reopening the popover or clicking retry', async () => {
    setupCheckout();
    const detect = vi.fn()
      .mockRejectedValueOnce(new Error('probe timeout'))
      .mockRejectedValueOnce(new Error('probe timeout'))
      .mockResolvedValueOnce({
        gitInstalled: true,
        isGitRepo: true,
        isInsideWorktree: false,
        repoRoot: '/repo',
        currentBranch: 'main',
        supportsCheckout: true,
        supportsRecoveryKeyDiscard: true,
      });
    Object.assign(window.electronAPI, { worktreeDetectCwd: detect });
    const onBaseRepoChange = vi.fn();
    const onDetectViewChange = vi.fn();

    render(
      <WorktreeChipsRow
        cwd="/repo"
        enabled
        onEnabledChange={vi.fn()}
        sourceBranch="main"
        onSourceBranchChange={vi.fn()}
        onBaseRepoChange={onBaseRepoChange}
        onDetectViewChange={onDetectViewChange}
        variant="advancedOnly"
      />,
    );

    await waitFor(() =>
      expect(onDetectViewChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: '/repo', status: 'failed' }),
      ),
    );
    expect(detect).toHaveBeenCalledTimes(1);

    await openPopover();
    await waitFor(() => expect(detect).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('worktree-detect-error')).toBeTruthy());

    fireEvent.click(screen.getByTestId('worktree-detect-retry-btn'));
    await waitFor(() => expect(onBaseRepoChange).toHaveBeenLastCalledWith('/repo'));
    expect(detect).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('worktree-detect-error')).toBeNull();
  });

  it('does not steal focus to branch search when branches finish loading after interacting with the worktree switch', async () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <BranchWorktreeChip {...props} branches={[]} branchesLoading onToggle={onToggle} />,
    );
    fireEvent.click(branchButton());
    const toggle = await screen.findByRole('switch', { name: 'newChat.worktree.toggleAria' });
    fireEvent.pointerDown(toggle, { button: 0, pointerId: 1 });
    act(() => toggle.focus());
    rerender(<BranchWorktreeChip {...props} branchesLoading={false} onToggle={onToggle} />);
    const searchInput = await screen.findByRole('combobox');
    expect(document.activeElement).toBe(toggle);
    expect(document.activeElement).not.toBe(searchInput);
    fireEvent.pointerUp(toggle, { pointerId: 1 });
    fireEvent.click(toggle, { detail: 1 });
    expect(onToggle).toHaveBeenCalledWith(false);
  });

  it('restores branch search focus when returning from a secondary pane', async () => {
    render(<BranchWorktreeChip {...props} />);
    await openPopover();
    const guideBtn = screen.getByTestId('workspace-guide-icon-btn');
    fireEvent.pointerDown(guideBtn, { button: 0, pointerId: 1 });
    fireEvent.click(guideBtn);
    const backBtn = await screen.findByRole('button', { name: 'newChat.workspaceCapsule.back' });
    fireEvent.pointerDown(backBtn, { button: 0, pointerId: 1 });
    fireEvent.click(backBtn);
    const searchInput = await screen.findByRole('combobox');
    expect(document.activeElement).toBe(searchInput);
  });

  it('restores branch search focus when pressing Escape to leave a secondary pane', async () => {
    render(<BranchWorktreeChip {...props} />);
    await openPopover();
    const guideBtn = screen.getByTestId('workspace-guide-icon-btn');
    fireEvent.pointerDown(guideBtn, { button: 0, pointerId: 1 });
    fireEvent.click(guideBtn);
    const backBtn = await screen.findByRole('button', { name: 'newChat.workspaceCapsule.back' });
    act(() => backBtn.focus());
    fireEvent.keyDown(backBtn, { key: 'Escape' });
    const searchInput = await screen.findByRole('combobox');
    expect(document.activeElement).toBe(searchInput);
  });
});

describe('passive refresh while a checkout action is still reading status', () => {
  const focusWindow = () =>
    act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
  const chooseBranch = async (name: string) => {
    await openPopover();
    await act(async () => {
      fireEvent.click(await screen.findByRole('option', { name }));
    });
  };
  const holdPreflight = (checkout: ReturnType<typeof setupCheckout>) => {
    const preflight = Promise.withResolvers<unknown>();
    checkout.mockImplementation(async (req) => {
      if (req.action === 'status' && req.branch === 'feature') return preflight.promise;
      if (req.action === 'switch') return { status: { ...checkoutStatus, current: req.branch } };
      return { status: checkoutStatus };
    });
    return preflight;
  };
  const switches = (checkout: ReturnType<typeof setupCheckout>) =>
    checkout.mock.calls.filter(([req]) => req.action === 'switch');

  it('still switches a clean checkout after a window focus', async () => {
    const checkout = setupCheckout();
    const preflight = holdPreflight(checkout);
    render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await chooseBranch('feature');
    await focusWindow();
    await act(async () => preflight.resolve({ status: checkoutStatus }));

    await waitFor(() => expect(branchName()).toBe('feature'));
    expect(switches(checkout)).toHaveLength(1);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('still opens the dirty confirmation with the preflight facts after a window focus', async () => {
    const checkout = setupCheckout();
    const preflight = holdPreflight(checkout);
    render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await chooseBranch('feature');
    await focusWindow();
    await act(async () =>
      preflight.resolve({ status: { ...checkoutStatus, files: ['changed.txt'] } }),
    );

    expect(await screen.findByRole('button', { name: 'newChat.checkout.carryConfirm' })).toBeTruthy();
    expect(screen.getByText(/dirtyDescription.*"count":1/)).toBeTruthy();
    expect(switches(checkout)).toHaveLength(0);
  });

  it('still reports a failed preflight after a window focus', async () => {
    const checkout = setupCheckout();
    const preflight = holdPreflight(checkout);
    render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await chooseBranch('feature');
    await focusWindow();
    await act(async () => preflight.reject(new Error('offline')));

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.git'));
    expect(switches(checkout)).toHaveLength(0);
    expect(branchName()).toBe('main');
  });

  it.each(['directory change', 'unmount'])('drops the preflight after a %s', async (kind) => {
    const checkout = setupCheckout();
    const preflight = holdPreflight(checkout);
    const view = render(<CheckoutRow />);
    await waitFor(() => expect(branchName()).toBe('main'));
    await chooseBranch('feature');
    await focusWindow();
    if (kind === 'unmount') view.unmount();
    else view.rerender(<CheckoutRow cwd="/other" />);
    await act(async () => preflight.resolve({ status: checkoutStatus }));

    expect(switches(checkout)).toHaveLength(0);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('drops a preflight once a newer checkout write has started', async () => {
    const checkout = setupCheckout();
    const preflight = holdPreflight(checkout);
    const view = renderHook(() => useCheckout('/repo', undefined, true));
    await waitFor(() => expect(view.result.current.status).toBeTruthy());
    let picked!: Promise<void>;
    act(() => {
      picked = view.result.current.pick('feature');
    });
    await act(() => view.result.current.performSwitch('other', checkoutStatus, 'carry'));
    await act(async () => {
      preflight.resolve({ status: checkoutStatus });
      await picked;
    });

    expect(switches(checkout).map(([req]) => req.branch)).toEqual(['other']);
  });

  it.each(['window focus', 'session activity'])(
    'still restores saved changes after a %s during the status read',
    async (trigger) => {
      const sessions = [{ id: 's1', name: 'Task', running: false }];
      const saved = { ...checkoutStatus, sessions, stashes: [{ id: 'saved', branch: 'main' }] };
      const gone = { ...checkoutStatus, sessions };
      const checkout = setupCheckout(true, saved);
      render(<CheckoutRow />);
      await waitFor(() => expect(mocks.info).toHaveBeenCalledOnce());
      const { action } = mocks.info.mock.calls[0][1];
      checkout.mockResolvedValue({ status: gone });
      await focusWindow();
      await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledWith('checkout-info-toast'));

      const preflight = Promise.withResolvers<unknown>();
      checkout.mockReturnValueOnce(preflight.promise);
      await act(async () => action.onClick());
      const before = checkout.mock.calls.length;
      if (trigger === 'window focus') await focusWindow();
      else {
        mocks.running.set('s1', { isRunning: true });
        act(() => mocks.activityListeners.forEach((listener) => listener()));
      }
      await waitFor(() => expect(checkout.mock.calls.length).toBe(before + 1));
      await act(async () => preflight.resolve({ status: saved }));

      await waitFor(() =>
        expect(mocks.success).toHaveBeenCalledWith('newChat.checkout.restored'),
      );
      expect(checkout.mock.calls.filter(([req]) => req.action === 'restore')).toHaveLength(1);
    },
  );

  it('still explains an unavailable undo after a window focus', async () => {
    const checkout = setupCheckout();
    let sequence = 0;
    checkout.mockImplementation(async (req) => ({
      status: { ...checkoutStatus, current: req.branch ?? 'main' },
      ...(req.action === 'switch'
        ? {
            receipt: {
              id: `receipt-${++sequence}`,
              from: 'main',
              to: req.branch,
              strategy: 'carry',
              hadChanges: true,
              sessions: [],
            },
          }
        : {}),
    }));
    const view = renderHook(() => useCheckout('/repo', undefined, true));
    await waitFor(() => expect(view.result.current.status).toBeTruthy());
    await act(() => view.result.current.performSwitch('feature', checkoutStatus, 'carry'));
    await act(() => view.result.current.performSwitch('other', checkoutStatus, 'carry'));

    const preflight = Promise.withResolvers<unknown>();
    checkout.mockReturnValueOnce(preflight.promise);
    let undone!: Promise<void>;
    act(() => {
      undone = view.result.current.undo('receipt-1');
    });
    await focusWindow();
    await act(async () => {
      preflight.resolve({ status: checkoutStatus });
      await undone;
    });

    expect(mocks.toast).toHaveBeenCalledWith('newChat.checkout.errors.undoUnavailable');
    expect(checkout.mock.calls.filter(([req]) => req.action === 'undo')).toHaveLength(0);
  });
});
