// @vitest-environment jsdom

import { CODEX_MODEL_ACCESS_DENIED_MESSAGE } from '@cindy/maker-shared/model-access-error';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useReducer } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnreadFailedScheduleBanner } from '@/components/chat/UnreadFailedScheduleBanner';
import * as automationAiResolve from '@/features/scheduler/lib/automationAiResolve';
import { useReadFailedScheduleRuns } from '@/features/scheduler/hooks/useReadFailedScheduleRuns';
import { subscribeScheduleRunReadSync } from '@/features/scheduler/lib/scheduleRunReadSync';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const installedGhosts: unknown[] = [];
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => installedGhosts,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn() }),
}));

const readIds = new Set<string>();
const markRunRead = vi.fn<(id: string) => Promise<void>>();
let focused = true;
let visibility: DocumentVisibilityState = 'visible';

function View({
  runIds,
  visible = true,
  showBanner = true,
  sessionId = 'session-1',
  dataOwnerId = 'owner-1',
}: {
  runIds: string[];
  visible?: boolean;
  showBanner?: boolean;
  sessionId?: string;
  dataOwnerId?: string;
}) {
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  useEffect(() => subscribeScheduleRunReadSync(refresh), []);
  useReadFailedScheduleRuns(
    runIds.filter((id) => !readIds.has(id)),
    visible,
  );
  return showBanner ? (
    <UnreadFailedScheduleBanner
      dataOwnerId={dataOwnerId}
      sessionId={sessionId}
      latestFailedRun={{ runId: runIds.at(-1)!, firedAt: runIds.length }}
    />
  ) : null;
}

beforeEach(() => {
  focused = true;
  visibility = 'visible';
  readIds.clear();
  localStorage.clear();
  markRunRead.mockReset().mockImplementation(async (id) => {
    readIds.add(id);
  });
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { schedule: { markRunRead } } },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('historical failed schedule notice', () => {
  it.each([undefined, 'schedule-1'])('exposes the recorded failure and run identity with schedule ID %s without marking or rerunning it', (scheduleId) => {
    const onDiagnose = vi.fn();
    render(<UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session"
      latestFailedRun={{ runId: 'failed', scheduleId, firedAt: 1, errorMsg: 'provider mismatch api_key=private-test-value' }}
      onDiagnose={onDiagnose} />);
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    expect(screen.queryByText(/private-test-value/)).toBeNull();
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(onDiagnose).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      details: [
        ...(scheduleId ? [`scheduleId: ${scheduleId}`] : []),
        'runId: failed',
        'firedAt: 1970-01-01T00:00:00.001Z',
        'provider mismatch api_key=private-test-value',
      ].join('\n'),
    }));
    expect(markRunRead).not.toHaveBeenCalled();
  });
  it('identifies a blocked automation before expansion and includes its context in diagnosis', () => {
    const onDiagnose = vi.fn();
    render(<UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session" remote
      latestFailedRun={{ runId: 'blocked', firedAt: 1, failureKind: 'precheck', preRunBlocked: true,
        scheduleName: 'Release monitor', precheckContext: { script: 'watch.mjs', failures: 4, code: 'HTTP 404' },
        errorMsg: 'pre-run hook failed: private stderr' }} onDiagnose={onDiagnose} />);
    const notice = screen.getByTestId('unread-failed-schedule-banner');
    expect(notice.textContent).toContain('Release monitor');
    expect(notice.textContent).toContain('watch.mjs');
    expect(notice.textContent).toContain('HTTP 404');
    expect(notice.textContent).not.toContain('private stderr');
    fireEvent.click(screen.getByText('chat.errorBanner.networkShowRaw'));
    fireEvent.click(screen.getByText('chat.errorBanner.diagnose'));
    expect(onDiagnose.mock.calls[0][0].details).toMatch(/Release monitor[\s\S]*watch.mjs[\s\S]*4[\s\S]*HTTP 404/);
  });
  it('distinguishes precheck failures while preserving the warning', () => {
    render(<UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session"
      latestFailedRun={{ runId: 'failed', firedAt: 1, failureKind: 'rate-limit', scheduleId: 'schedule' }} />);
    expect(screen.getByText('chat.unreadFailedScheduleBanner.rateLimited')).toBeTruthy();
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
  });
  it.each([
    [true, 'preRunBlocked'],
    [undefined, 'precheck'],
  ] as const)('uses the confirmed stage only with a structured block (%s)', (preRunBlocked, key) => {
    render(<UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session"
      latestFailedRun={{ runId: 'failed', firedAt: 1, failureKind: 'precheck', preRunBlocked }} />);
    expect(screen.getByText(`chat.unreadFailedScheduleBanner.${key}`)).toBeTruthy();
  });
  it('names a missing plugin, installs that market listing here and closes once it is usable', async () => {
    const item = { pluginId: 'p1', ghostId: 'cindy-github', namespace: null, installState: 'not-installed' };
    const install = vi.fn(async () => ({ ghost: { manifest: { id: 'cindy-github', name: 'GitHub' } } }));
    Object.assign(window.electronAPI, {
      ghosts: { listSync: () => ({ ghosts: installedGhosts }) },
      pluginMarket: {
        lookup: async () => ({ items: [item, { ...item, pluginId: 'other-source' }] }),
        detail: async () => ({ ...item, releaseId: 'r1', manifest: { id: 'cindy-github' } }),
        install,
      },
    });
    const Location = () => <span data-testid="location">{useLocation().pathname + useLocation().search}</span>;
    render(
      <MemoryRouter initialEntries={['/session']}>
        <Routes>
          <Route path="/session" element={<UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session"
            latestFailedRun={{ runId: 'failed', firedAt: 1, failureKind: 'precheck',
              missingPlugin: { ghostId: 'cindy-github', pluginId: 'p1', name: 'GitHub' } }} />} />
          <Route path="/plugins" element={<Location />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('chat.unreadFailedScheduleBanner.pluginMissing')).toBeTruthy();
    fireEvent.click(screen.getByText('chat.unreadFailedScheduleBanner.installPlugin'));
    await waitFor(() => expect(screen.queryByText('chat.unreadFailedScheduleBanner.pluginMissing')).toBeNull());
    expect(install).toHaveBeenCalledExactlyOnceWith('p1', {
      expectedReleaseId: 'r1',
      expectedManifest: { id: 'cindy-github' },
      allowSourceReplacement: false,
      installSource: 'schedule_recovery_guide',
    });
    expect(screen.queryByTestId('location')).toBeNull();
  });
  it('installs the root plugin a record names even when another source of it is installed', async () => {
    const org = { manifest: { id: 'cindy-github', name: 'GitHub' }, dir: '/plugins/_ns/acme/cindy-github', namespace: 'acme', enabled: false, approval: { state: 'approved', revision: 'r' } };
    installedGhosts.push(org);
    try {
      const root = { pluginId: 'p1', ghostId: 'cindy-github', namespace: null, installState: 'not-installed' };
      const install = vi.fn(async () => ({ ghost: { manifest: { id: 'cindy-github', name: 'GitHub' } } }));
      const setEnabled = vi.fn();
      Object.assign(window.electronAPI, {
        ghosts: { listSync: () => ({ ghosts: installedGhosts }), setEnabled },
        pluginMarket: {
          lookup: async () => ({ items: [root, { ...root, pluginId: 'p2', namespace: 'acme', installState: 'installed' }] }),
          detail: async () => ({ ...root, releaseId: 'r1', manifest: { id: 'cindy-github' } }),
          install,
        },
      });
      render(
        <MemoryRouter>
          <UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session"
            latestFailedRun={{ runId: 'failed', firedAt: 1, failureKind: 'precheck',
              missingPlugin: { ghostId: 'cindy-github', pluginId: 'p1', name: 'GitHub' } }} />
        </MemoryRouter>,
      );
      fireEvent.click(screen.getByText('chat.unreadFailedScheduleBanner.installPlugin'));
      await waitFor(() => expect(install).toHaveBeenCalledOnce());
      expect(install).toHaveBeenCalledWith('p1', expect.objectContaining({ allowSourceReplacement: false }));
      expect(setEnabled).not.toHaveBeenCalled();
    } finally {
      installedGhosts.length = 0;
    }
  });
  it('does not offer the plugin action for a remote task', () => {
    render(
      <MemoryRouter>
        <UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session" remote
          latestFailedRun={{ runId: 'failed', firedAt: 1, failureKind: 'precheck',
            missingPlugin: { ghostId: 'cindy-github', pluginId: 'p1', name: 'GitHub' } }} />
      </MemoryRouter>,
    );
    expect(screen.getByText('chat.unreadFailedScheduleBanner.pluginMissing')).toBeTruthy();
    expect(screen.queryByText('chat.unreadFailedScheduleBanner.installPlugin')).toBeNull();
  });

  it('shows Codex model access denial on a failed auto-resume', () => {
    const resolve = vi.spyOn(automationAiResolve, 'openAutomationAiResolve').mockReturnValue(true);
    render(<MemoryRouter><UnreadFailedScheduleBanner dataOwnerId="owner" sessionId="session" allowAiResolve
      latestFailedRun={{ runId: 'failed', firedAt: 1, failureKind: 'execution',
        errorMsg: 'scheduled task auto-resume failed: ' + CODEX_MODEL_ACCESS_DENIED_MESSAGE + ' (HTTP 403)' }} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi' }));
    expect(resolve.mock.calls[0][0].failures[0].reasonCategory).toBe('model-access-denied');
    expect(screen.getByText('chat.errorBanner.modelAccessDenied')).toBeTruthy();
  });

  it('surfaces localized subscription limit guidance and prefills /cc-agent/new on AI resolve click', () => {
    const futureReset = Date.now() + 86_400_000;
    function LocationProbe() {
      const location = useLocation();
      return <div data-testid="current-path">{location.pathname}</div>;
    }
    render(
      <MemoryRouter initialEntries={['/cc-agent/session']}>
        <Routes>
          <Route
            path="/cc-agent/session"
            element={(
              <UnreadFailedScheduleBanner
                dataOwnerId="owner"
                sessionId="session"
                allowAiResolve
                latestFailedRun={{
                  runId: 'sub-limited',
                  scheduleId: 'sched-9838',
                  firedAt: 100,
                  failureKind: 'execution',
                  errorMsg: `[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=${futureReset}`,
                }}
              />
            )}
          />
          <Route path="/cc-agent/new" element={<LocationProbe />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('chat.subscriptionAccountError.limitedUntil')).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi' }),
    );
    expect(screen.getByTestId('current-path').textContent).toBe('/cc-agent/new');
  });

  it('keeps the failure visible without offering AI resolution when the task view does not allow diagnosis', () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/main-task']}>
        <UnreadFailedScheduleBanner
          dataOwnerId="owner"
          sessionId="side-task"
          latestFailedRun={{ runId: 'failed', firedAt: 1, errorMsg: 'provider mismatch' }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByTestId('unread-failed-schedule-banner')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi' })).toBeNull();
  });

  it('reads on opening even when running or specific errors replace the generic banner', async () => {
    render(<View runIds={['old']} showBanner={false} />);
    await waitFor(() => expect(readIds.has('old')).toBe(true));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
  });

  it('marks the batch read without clicking close and keeps the notice after reopening', async () => {
    const view = render(<View runIds={['old-1', 'old-2']} />);
    expect(
      screen.getByRole('button', { name: 'chat.unreadFailedScheduleBanner.dismissTitle' }),
    ).toBeTruthy();
    await waitFor(() => expect(readIds).toEqual(new Set(['old-1', 'old-2'])));
    view.rerender(<View runIds={['old-2', 'old-1']} />);
    expect(markRunRead.mock.calls.map(([id]) => id)).toEqual(['old-1', 'old-2']);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    view.unmount();
    render(<View runIds={['old-1', 'old-2']} />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    expect(markRunRead).toHaveBeenCalledTimes(2);
  });

  it('keeps a closed notice hidden after remount, but shows a new failure', async () => {
    const view = render(<View runIds={['old']} />);
    await waitFor(() => expect(readIds.has('old')).toBe(true));
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
    view.unmount();
    const reopened = render(<View runIds={['old']} />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
    reopened.rerender(<View runIds={['old', 'new']} />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    await waitFor(() => expect(readIds).toEqual(new Set(['old', 'new'])));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
  });

  it('does not carry dismissal into another task or owner', () => {
    const view = render(<View runIds={['old']} />);
    fireEvent.click(screen.getByRole('button'));
    view.rerender(<View runIds={['old']} sessionId="session-2" />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    view.rerender(<View runIds={['old']} dataOwnerId="owner-2" />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    view.rerender(<View runIds={['old']} />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
  });

  it('syncs dismissal from another window without changing read receipts', () => {
    focused = false;
    render(<View runIds={['old']} />);
    const key = 'scheduleFailureDismissal:["owner-1","session-1"]:[1,"old"]';
    localStorage.setItem(key, '1');
    fireEvent(window, new StorageEvent('storage', { key, storageArea: localStorage }));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
    expect(markRunRead).not.toHaveBeenCalled();
    localStorage.clear();
    fireEvent(window, new StorageEvent('storage', { key: null, storageArea: localStorage }));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
  });

  it('does not overwrite a newer dismissal when a stale window closes an older notice', () => {
    const older = render(<View runIds={['old']} />);
    const newer = render(<View runIds={['old', 'new']} />);
    fireEvent.click(newer.container.querySelector('button')!);
    fireEvent.click(older.container.querySelector('button')!);
    expect(localStorage.length).toBe(1);
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: 'scheduleFailureDismissal:["owner-1","session-1"]:[1,"old"]',
        storageArea: localStorage,
      }),
    );
    expect(older.container.querySelector('button')).toBeNull();
    older.unmount();
    newer.unmount();
    render(<View runIds={['old', 'new']} />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
  });

  it('can close when preference storage fails, without clearing failed read receipts', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    markRunRead.mockRejectedValue(new Error('IPC unavailable'));
    const view = render(<View runIds={['old']} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
    expect(readIds.size).toBe(0);
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: 'scheduleFailureDismissal:["owner-1","session-1"]:[0,"older"]',
        storageArea: localStorage,
      }),
    );
    expect(screen.queryByTestId('unread-failed-schedule-banner')).toBeNull();
    view.rerender(<View runIds={['old', 'new']} />);
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    await act(async () => {});
    expect(readIds.size).toBe(0);
  });

  it('does not read a mounted background window until it gains focus', async () => {
    focused = false;
    render(<View runIds={['old']} />);
    expect(markRunRead).not.toHaveBeenCalled();
    focused = true;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(readIds.has('old')).toBe(true));
  });

  it.each(['hidden-document', 'hidden-pane'] as const)(
    'waits for actual viewing when mounted in a %s',
    async (kind) => {
      if (kind === 'hidden-document') visibility = 'hidden';
      const view = render(<View runIds={['old']} visible={kind !== 'hidden-pane'} />);
      expect(markRunRead).not.toHaveBeenCalled();
      visibility = 'visible';
      fireEvent(window, new Event('focus'));
      fireEvent(document, new Event('visibilitychange'));
      view.rerender(<View runIds={['old']} />);
      await waitFor(() => expect(readIds.has('old')).toBe(true));
    },
  );

  it('counts a quick opening as read without waiting for a dwell', async () => {
    const view = render(<View runIds={['task-a']} />);
    expect(markRunRead).toHaveBeenCalledWith('task-a');
    view.unmount();
    render(<View runIds={['task-b']} />);
    await waitFor(() => expect(readIds).toEqual(new Set(['task-a', 'task-b'])));
  });

  it('marks a new failure read when it arrives in the open task', async () => {
    const view = render(<View runIds={['old']} />);
    await waitFor(() => expect(readIds.has('old')).toBe(true));
    view.rerender(<View runIds={['old', 'new']} />);
    await waitFor(() => expect(readIds).toEqual(new Set(['old', 'new'])));
  });

  it('keeps partial failures and later arrivals unread when an older write settles', async () => {
    let finishOld!: () => void;
    markRunRead.mockImplementation((id) => {
      if (id === 'old-ok') {
        return new Promise<void>((resolve) => {
          finishOld = () => {
            readIds.add(id);
            resolve();
          };
        });
      }
      return Promise.reject(new Error('IPC unavailable'));
    });
    const view = render(<View runIds={['old-ok', 'old-failed']} />);
    focused = false;
    fireEvent(window, new Event('blur'));
    view.rerender(<View runIds={['old-ok', 'old-failed', 'new']} />);
    await act(async () => finishOld());
    expect(markRunRead.mock.calls.map(([id]) => id)).toEqual(['old-failed', 'old-ok']);
    expect(readIds).toEqual(new Set(['old-ok']));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
    expect(markRunRead).not.toHaveBeenCalledWith('new');
    focused = true;
    fireEvent(window, new Event('focus'));
    await act(async () => {});
    const attempts = markRunRead.mock.calls.length;
    view.rerender(<View runIds={['new', 'old-failed', 'old-ok']} />);
    expect(markRunRead).toHaveBeenCalledTimes(attempts);
    markRunRead.mockImplementation(async (id) => {
      readIds.add(id);
    });
    focused = false;
    fireEvent(window, new Event('blur'));
    focused = true;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(readIds).toEqual(new Set(['old-ok', 'old-failed', 'new'])));
    expect(screen.queryByTestId('unread-failed-schedule-banner')).not.toBeNull();
  });
});
