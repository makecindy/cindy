// @vitest-environment jsdom
import { sharedTaskHostPeer } from '@cindy/device-link';
import { GhostCardSessionLink } from '../GhostCardSessionLink';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openSessionInNewWindow: vi.fn(async () => undefined),
  writeText: vi.fn(async () => undefined),
  error: vi.fn(),
  navigate: vi.fn(),
  remoteSessions: [] as Array<{ id: string; title: string; deviceLinkDeviceId: string; orcaRole: 'lead' | 'worker' | null }>,
  pinSessionOrigin: vi.fn(),
  canRebindCompanionSessionOrigin: vi.fn<(sessionId: string, deviceId: string) => boolean>(() => false),
  remoteBots: [] as Array<{ id: string; deviceId: string; sessionId: string | null; online?: boolean }>,
  readOnDevice: vi.fn(async (id: string) => ({ id })),
  merge: vi.fn(),
  getSessionDeviceId: vi.fn<(sessionId: string) => string | undefined>(() => undefined),
  resolveSessionRoute: vi.fn(async (sessionId: string) => `/cc-agent/${sessionId}`),
  getSession: vi.fn(async (sessionId: string) => ({
    id: sessionId,
    title: `Session ${sessionId}`,
    status: 'active',
  })),
  resolveSessionMessageText: vi.fn<(sessionId: string, messageClientId: string, deviceId?: string | null) => Promise<string | null>>(async () => 'Target message\nfull text'),
  listSessions: vi.fn(async (): Promise<unknown[]> => []),
  isSidebarWindow: vi.fn(() => false),
  getSessionTurnActive: vi.fn(async (_sessionId: string) => ({ inTurn: false })),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const { workerProjection, hostSwitchFocus, refreshProjection } = vi.hoisted(() => ({
  hostSwitchFocus: vi.fn(),
  refreshProjection: vi.fn(),
  workerProjection: { workers: [] as { workerId: string; sessionId: string; role: string; label: string | null; focused?: boolean; status?: string }[] },
}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', async (original) => ({
  ...await original<object>(),
  useWorkerProjection: () => workerProjection,
  revalidateWorkersProjection: refreshProjection,
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mocks.navigate };
});
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, values?: { name?: string }) => values?.name ?? key,
  }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => mocks.remoteSessions,
  useRemoteSessionTitle: () => null,
  useRemoteSessionDeviceId: (sessionId?: string) => sessionId ? mocks.getSessionDeviceId(sessionId) : undefined,
  getSessionDeviceId: mocks.getSessionDeviceId,
  remoteProjectsStore: {
    getSessionDeviceId: mocks.getSessionDeviceId,
    getVisibleMergedRemoteSessions: () => mocks.remoteSessions,
    pinSessionOrigin: mocks.pinSessionOrigin,
    canRebindCompanionSessionOrigin: mocks.canRebindCompanionSessionOrigin,
    getDeviceSessions: (device: string) => mocks.remoteSessions.filter(row => row.deviceLinkDeviceId === device),
    captureSessionRead: () => Object.assign(() => true, { mergeActivity: (row: unknown) => row }),
    getDeviceName: () => 'Host',
    addSessionDetail: mocks.merge,
  },
}));
vi.mock('@/features/bots/useRemoteBots', async (original) => ({
  ...await original<object>(),
  readRemoteBots: () => mocks.remoteBots,
}));
vi.mock('@/lib/makerTransport', async (original) => ({ ...await original<typeof import('@/lib/makerTransport')>(), getSessionOnDevice: mocks.readOnDevice, orcaWorkflowsFor: () => ({ switchFocus: hostSwitchFocus }) }));
vi.mock('@/lib/sessionService', () => ({ get: mocks.getSession, list: mocks.listSessions,
  resolveReferences: async ([sessionId]: string[]) => [{ sessionId, state: 'missing' }] }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, success: vi.fn() } }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: mocks.isSidebarWindow }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'this-mac' }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [
    { deviceId: 'this-mac', name: 'Studio Mac', isSelf: true },
    { deviceId: 'phone-1', name: 'Dash iPhone', isSelf: false },
  ],
}));
vi.mock('@/lib/sessionMessageText', () => ({
  resolveSessionMessageText: mocks.resolveSessionMessageText,
}));
vi.mock('@/lib/orcaSessionIdentity', async (original) => ({
  ...await original<object>(),
  resolveSessionRoute: mocks.resolveSessionRoute,
  getSessionRouteOwnerId: (route: string) => /^\/cc-agent\/([^/?#]+)/.exec(route)?.[1] ?? null,
}));

import {
  isInteractiveSessionNavigationMode,
  SessionNavigationModeProvider,
  useSidebarTargetSessionId,
} from '@/features/cc-agent/embeddedSessionNavigation';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { tryHandleNavigationCommand } from '@/lib/navigationCommands';
import { AutomationOriginBadge } from '../AutomationOriginBadge';
import { MessageSourceLabels } from '../MessageSourceLabels';
import { SessionHandoffCard } from '../SessionHandoffCard';
import { SessionLinkChip } from '../SessionLinkChip';
import { BotStartedTasks, BotStartedTasksFooter, BotTaskLetterOpen, resolveLinkedTaskStatus } from '../BotStartedTasks';
import { makerChatStore } from '@/lib/makerChatStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { addSessionAttention, clearSessionAttention } from '@/lib/sessionAttentionStore';

function embedded(children: ReactNode, sidebarTargetSessionId?: string) {
  return (
    <SessionNavigationModeProvider
      mode="sidebar-embedded"
      sidebarTargetSessionId={sidebarTargetSessionId}
    >
      {children}
    </SessionNavigationModeProvider>
  );
}

function splitPane(
  children: ReactNode,
  onSessionNavigate: (targetSessionId: string, routeOwnerSessionId?: string) => void,
) {
  return (
    <SessionNavigationModeProvider mode="split-pane" onSessionNavigate={onSessionNavigate}>
      {children}
    </SessionNavigationModeProvider>
  );
}

function SidebarTargetProbe({ contentSessionId }: { contentSessionId?: string }) {
  return <span data-testid="sidebar-target">{useSidebarTargetSessionId(contentSessionId)}</span>;
}

describe('sidebar-embedded session navigation boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.remoteSessions = [];
    mocks.getSessionDeviceId.mockReset();
    mocks.isSidebarWindow.mockReturnValue(false);
    __resetStickySessionOriginForTest();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { maker: {
        openSessionInNewWindow: mocks.openSessionInNewWindow,
        getSessionTurnActive: mocks.getSessionTurnActive,
      } },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: mocks.writeText },
    });
  });

  it.each(['footer', 'chip', 'letter'] as const)('opens a cross-device %s task reference', async (kind) => {
    const task = { sessionId: 'remote-mac::remote-task', title: 'Remote work', created: true };
    render(kind === 'footer' ? <BotStartedTasksFooter tasks={[task]} />
      : kind === 'chip' ? <BotStartedTasks tasks={[task]} />
      : <BotTaskLetterOpen senderSessionId={task.sessionId} />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/remote-task', undefined));
    expect(mocks.readOnDevice).toHaveBeenCalledWith('remote-task', 'remote-mac');
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('remote-task', { id: 'remote-task' }, { remote: true });
  });

  it.each([
    { receipt: 'task-a', expectedDevice: 'chat-mac', remote: true },
    { receipt: 'receipt-mac::task-a', expectedDevice: 'receipt-mac', remote: true },
    { receipt: 'this-mac::task-a', expectedDevice: undefined, remote: false },
  ])('resolves $receipt from a remote chat to $expectedDevice', async ({ receipt, expectedDevice, remote }) => {
    mocks.getSessionDeviceId.mockImplementation((id) => id === 'host-chat' ? 'chat-mac' : undefined);
    render(<BotStartedTasksFooter
      hostSessionId="host-chat"
      tasks={[{ sessionId: receipt, title: 'Task A', created: true }]}
    />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/task-a', undefined));
    if (expectedDevice) {
      expect(mocks.readOnDevice).toHaveBeenCalledExactlyOnceWith('task-a', expectedDevice);
    } else {
      expect(mocks.pinSessionOrigin).not.toHaveBeenCalled();
    }
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('task-a', expect.objectContaining({ id: 'task-a' }), { remote });
  });

  it('keeps same-device qualified receipts local and preserves embedded navigation boundaries', async () => {
    const task = { sessionId: 'this-mac::local-task', title: 'Local work', created: true };
    const view = render(<BotStartedTasksFooter tasks={[task]} />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/local-task', undefined));
    expect(mocks.pinSessionOrigin).not.toHaveBeenCalled();
    view.rerender(embedded(<BotStartedTasksFooter tasks={[task]} />));
    const user = userEvent.setup();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Local work' }));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledExactlyOnceWith('local-task', undefined, null));
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.resolveSessionRoute).toHaveBeenCalledTimes(1);
  });

  it.each(['footer', 'chip', 'letter'] as const)('opens an embedded %s on the target computer without leaving the host', async (kind) => {
    const task = { sessionId: 'studio::build', title: 'Build', created: false };
    render(embedded(kind === 'footer' ? <BotStartedTasksFooter tasks={[task]} />
      : kind === 'chip' ? <BotStartedTasks tasks={[task]} />
      : <BotTaskLetterOpen senderSessionId={task.sessionId} senderMessageClientId="answer" />));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.openSessionInNewWindow)
      .toHaveBeenCalledExactlyOnceWith('build', 'studio', kind === 'letter' ? 'answer' : null));
    expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('keeps an invalid embedded task target non-interactive', () => {
    render(embedded(<BotStartedTasksFooter tasks={[{ sessionId: 'studio::', title: 'Incomplete', created: false }]} />));
    expect(screen.getByText('Incomplete')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps a linked task in its split pane', async () => {
    const onNavigate = vi.fn();
    render(splitPane(<BotTaskLetterOpen senderSessionId="linked-task" />, onNavigate));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('linked-task', 'linked-task'));
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/linked-task', undefined);
    expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
  });

  it('opens one window per task for repeated clicks and lets a different task open right away', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
    try {
      render(embedded(<BotStartedTasksFooter tasks={['task-a', 'task-b'].map((sessionId) => ({ sessionId, title: sessionId, created: false }))} />));
      const click = async (title: string) => { await act(async () => { fireEvent.click(screen.getByText(title)); }); };
      const opened = () => mocks.openSessionInNewWindow.mock.calls.map((call) => (call as unknown[])[0]);
      await click('task-a');
      await click('task-a');
      expect(opened()).toEqual(['task-a']);
      await click('task-b');
      await click('task-b');
      await click('task-a');
      expect(opened()).toEqual(['task-a', 'task-b']);
      now.mockReturnValue(6001);
      await click('task-a');
      expect(opened()).toEqual(['task-a', 'task-b', 'task-a']);
    } finally {
      now.mockRestore();
    }
  });

  it('scopes the repeat guard to the current target when one entry switches tasks', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(5000);
    const first = Promise.withResolvers<undefined>();
    mocks.openSessionInNewWindow.mockReturnValueOnce(first.promise);
    try {
      const entry = (sessionId: string) => embedded(<BotTaskLetterOpen senderSessionId={sessionId} />);
      const click = () => act(async () => { fireEvent.click(screen.getByRole('button')); });
      const view = render(entry('task-a'));
      await click();
      view.rerender(entry('task-a'));
      await click();
      expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(1);
      view.rerender(entry('task-b'));
      await click();
      expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(2);
      expect(mocks.openSessionInNewWindow).toHaveBeenLastCalledWith('task-b', undefined, null);
      await act(async () => { first.reject(new Error('late failure')); });
      await click();
      expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('retries a failed separate window right away', async () => {
    mocks.openSessionInNewWindow.mockRejectedValueOnce(new Error('unavailable'));
    render(embedded(<BotStartedTasksFooter tasks={[{ sessionId: 'task-a', title: 'Task A', created: false }]} />));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledExactlyOnceWith('chat.markdownRenderer.openLinkFailed'));
    await act(async () => { fireEvent.click(screen.getByRole('button')); });
    expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(2);
    expect(mocks.error).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('opens one window while Enter is held on an embedded task, however long it is held', async () => {
    const now = vi.spyOn(performance, 'now');
    try {
      render(embedded(<BotStartedTasksFooter tasks={[{ sessionId: 'task-a', title: 'Task A', created: false }]} />));
      const button = screen.getByRole('button');
      for (const [index, repeat] of [false, true, true, true].entries()) {
        now.mockReturnValue(5000 + index * 2000);
        await act(async () => { if (fireEvent.keyDown(button, { key: 'Enter', repeat })) fireEvent.click(button); });
      }
      expect(mocks.openSessionInNewWindow).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
  });

  it.each(['route-owner', 'split-pane'] as const)('leaves repeated activation untouched in %s mode', async (mode) => {
    const task = <BotStartedTasksFooter tasks={[{ sessionId: 'task-a', title: 'Task A', created: false }]} />;
    render(mode === 'split-pane' ? splitPane(task, vi.fn()) : task);
    const button = screen.getByRole('button');
    for (const expected of [1, 2]) {
      expect(fireEvent.keyDown(button, { key: 'Enter', repeat: expected === 2 })).toBe(true);
      await act(async () => { fireEvent.click(button); });
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(expected));
    }
    expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
  });

  it('shows the live state of a started task beside its link', () => {
    const sessionId = `started-status-${Math.random().toString(36).slice(2, 8)}`;
    const update = (isRunning: boolean) => makerChatStore.__applyStatusUpdateForTest(sessionId, {
      sessionId, status: isRunning ? 'Working' : 'Done', tokenUsage: 1, costUsd: 0, contextTokens: 1, contextWindow: 10, isRunning,
    });
    const status = () => screen.queryByTestId('bot-started-task-status')?.getAttribute('data-status') ?? null;
    try {
      render(<BotStartedTasksFooter tasks={[{ sessionId, title: 'Fix login', created: true }]} />);
      expect(status()).toBeNull();
      act(() => update(true));
      expect(status()).toBe('running');
      expect(screen.getByText('chat.botStartedTasks.status.running')).toBeTruthy();
      act(() => addSessionAttention(sessionId, 'awaiting'));
      expect(status()).toBe('needs-action');
      act(() => { clearSessionAttention(sessionId); update(false); addSessionAttention(sessionId, 'error'); });
      expect(status()).toBe('error');
    } finally {
      act(() => { clearSessionAttention(sessionId, { intent: 'explicit' }); makerChatStore.purgeSession(sessionId); });
    }
  });

  it('renders a compact Orca sentence, switches host focus, and expands to the remaining names', async () => {
    workerProjection.workers = [
      { workerId: 'old-focus', sessionId: 'old-session', role: 'test', label: 'old', focused: true },
      { workerId: 'worker-id', sessionId: 'worker-session', role: 'test', label: 'tester', focused: false },
    ];
    let hostFocus = 'old-focus';
    hostSwitchFocus.mockImplementation(async ({ workerIdOrLabel }) => {
      hostFocus = workerIdOrLabel;
      return { ok: true, workerId: hostFocus };
    });
    refreshProjection.mockImplementation(async () => {
      workerProjection.workers = workerProjection.workers.map(worker => ({ ...worker, focused: worker.workerId === hostFocus }));
      return { status: 'applied', workers: workerProjection.workers };
    });
    const long = 'a-very-long-developer-name-that-should-be-shortened';
    const named = [
      { sessionId: 'worker-id', title: 'old name', created: false, orcaDispatch: true, orcaWorkerRef: true },
      { sessionId: 'developer-session', title: long, created: true, orcaDispatch: true },
      { sessionId: 'unresolved', title: 'reviewer', created: false, orcaDispatch: true, orcaWorkerRef: true },
    ] as const;
    const extra = [
      { sessionId: 'design-session', title: 'designer', created: true, orcaDispatch: true },
      { sessionId: 'private-unresolved-id', title: null, created: false, orcaDispatch: true, orcaWorkerRef: true },
    ] as const;
    try {
      const footer = (many: boolean) => <BotStartedTasksFooter tasks={many ? [...named, ...extra] : named}
        hostSessionId="receipt-lead" messageClientId="receipt-message" />;
      const view = render(footer(false));
      const line = screen.getByTestId('orca-dispatch-line');
      expect(line.querySelectorAll('button')).toHaveLength(1);
      expect(screen.getByText('reviewer').closest('button')).toBeNull();
      expect(screen.getByTitle(long).textContent).toBe(long.slice(0, 24) + '…');
      fireEvent.click(screen.getByText('tester'));
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/receipt-lead', {
        state: { orcaWorkersReveal: { leadSessionId: 'receipt-lead', focusWorkerSessionId: null } },
      }));
      expect(hostSwitchFocus).toHaveBeenCalledWith({ leadSessionId: 'receipt-lead', workerIdOrLabel: 'worker-id' });
      expect(hostFocus).toBe('worker-id');
      expect(refreshProjection).toHaveBeenCalledWith('receipt-lead');
      expect(workerProjection.workers.find(worker => worker.focused)?.workerId).toBe('worker-id');
      expect(screen.queryByTestId('bot-started-task-status')).toBeNull();

      view.rerender(<BotStartedTasksFooter tasks={[...named, extra[1]]} hostSessionId="receipt-lead" messageClientId="receipt-message" />);
      expect(line.textContent).toContain('chat.botStartedTasks.orcaUnnamed');
      expect(line.querySelector('[aria-expanded]')).toBeNull();

      view.rerender(footer(true));
      expect(line.textContent).not.toContain('private-unresolved-id');
      expect(line.textContent).not.toContain('chat.botStartedTasks.orcaUnnamed');
      const toggle = line.querySelector<HTMLButtonElement>('[aria-expanded]')!;
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('designer')).toBeNull();
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('designer')).toBeTruthy();
      expect(line.textContent).toContain('chat.botStartedTasks.orcaUnnamed');
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('designer')).toBeNull();
    } finally {
      workerProjection.workers = [];
    }
  });

  it('waits for the latest focus confirmation before navigating from an Orca receipt', async () => {
    const first = Promise.withResolvers<void>();
    const latest = Promise.withResolvers<void>();
    workerProjection.workers = [
      { workerId: 'worker-a', sessionId: 'session-a', role: 'test', label: 'alpha' },
      { workerId: 'worker-b', sessionId: 'session-b', role: 'test', label: 'beta' },
    ];
    hostSwitchFocus.mockReturnValueOnce(first.promise).mockReturnValueOnce(latest.promise);
    refreshProjection.mockResolvedValueOnce({
      status: 'applied',
      workers: workerProjection.workers.map(worker => ({ ...worker, focused: worker.workerId === 'worker-b' })),
    });
    try {
      render(<BotStartedTasksFooter hostSessionId="receipt-lead" tasks={workerProjection.workers.map(worker => ({
        sessionId: worker.workerId, title: worker.label, created: false, orcaDispatch: true, orcaWorkerRef: true,
      }))} />);
      fireEvent.click(screen.getByText('alpha'));
      fireEvent.click(screen.getByText('beta'));
      expect(hostSwitchFocus).toHaveBeenCalledTimes(1);
      expect(mocks.navigate).not.toHaveBeenCalled();
      await act(async () => first.reject(new Error('superseded')));
      expect(hostSwitchFocus).toHaveBeenCalledTimes(2);
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(mocks.error).not.toHaveBeenCalled();
      expect(refreshProjection).not.toHaveBeenCalled();
      await act(async () => latest.resolve());
      expect(refreshProjection).toHaveBeenCalledExactlyOnceWith('receipt-lead');
      expect(mocks.navigate).toHaveBeenCalledTimes(1);
    } finally {
      workerProjection.workers = [];
    }
  });

  it('renders archived and missing Workers as text without changing team focus or navigating', async () => {
    workerProjection.workers = [{ workerId: 'current-a', sessionId: 'session-a', role: 'test', label: 'A', focused: true }];
    mocks.listSessions.mockResolvedValueOnce([{ id: 'archived-b', title: 'B', status: 'archived', source: 'desktop', orcaRole: 'worker' }]);
    await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
    try {
      render(<BotStartedTasksFooter hostSessionId="receipt-lead" tasks={[
        { sessionId: 'archived-b', title: 'B', created: true, orcaDispatch: true },
        { sessionId: 'missing-c', title: 'C', created: true, orcaDispatch: true },
      ]} />);
      expect(screen.getByText('B').closest('button')).toBeNull();
      expect(screen.getByText('C').closest('button')).toBeNull();
      fireEvent.click(screen.getByText('B'));
      fireEvent.click(screen.getByText('C'));
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(hostSwitchFocus).not.toHaveBeenCalled();
      expect(refreshProjection).not.toHaveBeenCalled();
      expect(mocks.getSession).not.toHaveBeenCalled();
    } finally {
      workerProjection.workers = [];
      act(() => sessionsStore.reset());
    }
  });

  it('describes a started-task chip button with its live state for screen readers', () => {
    const sessionId = `chip-status-${Math.random().toString(36).slice(2, 8)}`;
    try {
      render(<BotStartedTasks tasks={[{ sessionId, title: 'Fix login', created: true }]} />);
      expect(screen.getByRole('button').getAttribute('aria-describedby')).toBeNull();
      act(() => addSessionAttention(sessionId, 'awaiting'));
      const describedBy = screen.getByRole('button').getAttribute('aria-describedby');
      expect(describedBy ? document.getElementById(describedBy)?.textContent : null).toContain('chat.botStartedTasks.status.needsAction');
    } finally {
      act(() => clearSessionAttention(sessionId, { intent: 'explicit' }));
    }
  });

  it('reads idle for a known active task and nothing for an archived one', async () => {
    const now = new Date().toISOString();
    const rows = [
      { id: 'known-active', title: 'Active', status: 'active', source: 'desktop', createdAt: now, updatedAt: now },
      { id: 'known-archived', title: 'Archived', status: 'archived', source: 'desktop', createdAt: now, updatedAt: now },
    ];
    mocks.listSessions.mockResolvedValueOnce(rows);
    await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
    act(() => addSessionAttention('known-archived', 'error'));
    try {
      render(<BotStartedTasksFooter tasks={[
        { sessionId: 'known-active', title: 'Active', created: true },
        { sessionId: 'known-archived', title: 'Archived', created: true },
      ]} />);
      expect(screen.getAllByTestId('bot-started-task-status').map((node) => node.getAttribute('data-status'))).toEqual(['idle']);
    } finally {
      act(() => { clearSessionAttention('known-archived', { intent: 'explicit' }); sessionsStore.reset(); });
    }
  });

  it('checks an already running linked task when its topic opens in a detached window', async () => {
    const now = new Date().toISOString();
    const running = { id: 'detached-running', title: 'Running', status: 'active', source: 'desktop', createdAt: now, updatedAt: now, activeTurnStartedAt: Date.parse(now) };
    const idle = { ...running, id: 'detached-idle', title: 'Idle', activeTurnStartedAt: null };
    mocks.isSidebarWindow.mockReturnValue(true);
    mocks.getSessionTurnActive.mockResolvedValueOnce({ inTurn: true });
    mocks.listSessions.mockResolvedValueOnce([running, idle]);
    await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
    const statuses = () => screen.getAllByTestId('bot-started-task-status').map(node => node.getAttribute('data-status'));
    const view = render(<BotStartedTasksFooter tasks={[running, idle].map(({ id, title }) => ({
      sessionId: id, title, created: true,
    }))} />);
    try {
      await waitFor(() => expect(statuses()).toEqual(['running', 'idle']));
      expect(mocks.getSessionTurnActive).toHaveBeenCalledExactlyOnceWith(running.id);

      mocks.listSessions.mockResolvedValueOnce([{ ...running, lastTurnEndedAt: running.activeTurnStartedAt + 1 }, idle]);
      await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
      expect(statuses()).toEqual(['idle', 'idle']);
    } finally {
      view.unmount();
      sessionsStore.reset();
    }
  });

  it('scopes started-task title lookup to the target computer instead of borrowing a colliding local title', async () => {
    const now = new Date().toISOString();
    mocks.listSessions.mockResolvedValueOnce([
      { id: 'colliding-id', title: 'Local Colliding Task', status: 'active', source: 'desktop', createdAt: now, updatedAt: now },
    ]);
    await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
    try {
      render(<BotStartedTasksFooter tasks={[
        { sessionId: 'remote-mac::colliding-id', title: 'Remote Receipt Title', created: false },
        { sessionId: 'cindy://session/colliding-id?device=remote-mac', title: 'Remote Link Title', created: false },
        { sessionId: 'this-mac::colliding-id', title: 'Stale Local Fallback', created: false },
      ]} />);
      expect(screen.getByText('Remote Receipt Title')).toBeTruthy();
      expect(screen.getByText('Remote Link Title')).toBeTruthy();
      expect(screen.getByText('Local Colliding Task')).toBeTruthy();
      expect(screen.queryByText('Stale Local Fallback')).toBeNull();
    } finally {
      act(() => { sessionsStore.reset(); });
    }
  });

  it('reads this computer for a receipt that names it, even in a remote chat', () => {
    mocks.getSessionDeviceId.mockImplementation((id) => id === 'host-chat' ? 'chat-mac' : undefined);
    const sessionId = `own-task-${Math.random().toString(36).slice(2, 8)}`;
    try {
      render(<BotStartedTasksFooter hostSessionId="host-chat" tasks={[{ sessionId: `this-mac::${sessionId}`, title: 'Own', created: true }]} />);
      act(() => makerChatStore.__applyStatusUpdateForTest(sessionId, {
        sessionId, status: 'Working', tokenUsage: 1, costUsd: 0, contextTokens: 1, contextWindow: 10, isRunning: true,
      }));
      expect(screen.getByTestId('bot-started-task-status').getAttribute('data-status')).toBe('running');
    } finally {
      act(() => makerChatStore.purgeSession(sessionId));
    }
  });

  it.each([
    { name: 'a pending approval outranks running', input: { run: { isRunning: true, hasError: false, hasPendingAskUser: false, hasPendingPermission: true, hasPendingPlanReview: false, hasPendingPluginSetup: false }, livePhase: undefined, attention: undefined, known: true }, expected: 'needs-action' },
    { name: 'a known local task with no activity is idle', input: { run: undefined, livePhase: undefined, attention: 'done' as const, known: true }, expected: 'idle' },
    { name: 'a remote task with a silent feed says nothing', input: { run: undefined, livePhase: undefined, attention: undefined, known: false }, expected: null },
    { name: 'a remote completed turn is idle', input: { run: undefined, livePhase: 'completed' as const, attention: undefined, known: false }, expected: 'idle' },
  ])('started-task state: $name', ({ input, expected }) => {
    expect(resolveLinkedTaskStatus(input)).toBe(expected);
  });

  it('keeps worker content identity while targeting the visible Lead sidebar bucket', () => {
    const { rerender } = render(embedded(<SidebarTargetProbe contentSessionId="worker-a" />));
    expect(screen.getByTestId('sidebar-target').textContent).toBe('worker-a');

    rerender(embedded(<SidebarTargetProbe contentSessionId="worker-a" />, 'lead-a'));
    expect(screen.getByTestId('sidebar-target').textContent).toBe('lead-a');
  });

  it('keeps missing content capability disabled even when a Lead target is provided', () => {
    render(embedded(<SidebarTargetProbe />, 'lead-a'));
    expect(screen.getByTestId('sidebar-target').textContent).toBe('');
  });

  it.each(['cindy', 'cindycn', 'CindyCN', 'cindydev'])(
    'opens the exact group reply from a %s body link without a task lookup',
    (scheme) => {
      const group = '40000000-0000-4000-8000-000000000001';
      const root = '40000000-0000-4000-8000-000000000002';
      const reply = '40000000-0000-4000-8000-000000000003';
      render(<SessionLinkChip href={`${scheme}://group-thread/${group}/${root}/${reply}`} label="Group reply" />);
      fireEvent.click(screen.getByText('Group reply'));
      expect(mocks.navigate).toHaveBeenCalledWith(`/bots/groups/${group}?messageId=${reply}&threadRootId=${root}`);
      expect(mocks.getSession).not.toHaveBeenCalled();
    },
  );

  it('opens embedded group replies in a separate window and keeps the host chat', () => {
    const group = '40000000-0000-4000-8000-000000000001';
    const root = '40000000-0000-4000-8000-000000000002';
    const reply = '40000000-0000-4000-8000-000000000003';
    render(embedded(<SessionLinkChip href={`cindy://group-thread/${group}/${root}/${reply}`} label="Group reply" />));
    fireEvent.click(screen.getByText('Group reply'));
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith(`/bots/groups/${group}?messageId=${reply}&threadRootId=${root}`);
  });

  it('opens embedded session links in a separate window without taking the host route', async () => {
    render(embedded(<SessionLinkChip href="xdt-maker://session/session-a" label="Session A" />));

    fireEvent.click(screen.getByRole('button', { name: 'Session A' }));
    await waitFor(() => expect(mocks.openSessionInNewWindow)
      .toHaveBeenCalledWith('session-a', undefined, null));
    const chip = screen.getByText('Session A').closest('[data-inline-reference-chip]');
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute('title')).toBeNull();
    expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('selects the linked remote computer when another snapshot has the same task id', async () => {
    const wrong = { id: 'same', title: 'Wrong', deviceLinkDeviceId: 'mac-a', orcaRole: 'worker' as const };
    const right = { id: 'same', title: 'Right', deviceLinkDeviceId: 'mac-b', orcaRole: null };
    mocks.remoteSessions = [wrong, right];
    render(<SessionLinkChip href="cindy://session/same?device=mac-b" label="Task" />);
    fireEvent.click(screen.getByRole('button', { name: 'Task' }));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
    expect(mocks.readOnDevice).not.toHaveBeenCalled();
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('same', right, { remote: true });
  });

  it.each([{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }])(
    'opens remote task links separately for modifier %j, keeping the message anchor', async (modifier) => {
      const onNavigate = vi.fn();
      render(splitPane(<SessionLinkChip
        href="cindy://session/remote-task?device=remote-mac&message=m%2F1" label="Remote task"
      />, onNavigate));
      fireEvent.click(screen.getByRole('button', { name: 'Remote task' }), modifier);
      await waitFor(() => expect(mocks.openSessionInNewWindow)
        .toHaveBeenCalledWith('remote-task', 'remote-mac', 'm/1'));
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(onNavigate).not.toHaveBeenCalled();
    },
  );

  it('supports Shift+Enter on an inline task chip', async () => {
    render(<SessionLinkChip href="cindy://session/local?device=this-mac" label="Local" />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Local' }), { key: 'Enter', shiftKey: true });
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('local', undefined, null));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('supports middle click without navigating the source pane', async () => {
    render(<SessionLinkChip href="cindy://session/local" label="Local" />);
    fireEvent(screen.getByRole('button', { name: 'Local' }), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('local', undefined, null));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('offers the same new-window action in the context menu without triggering parent clicks', async () => {
    const parentClick = vi.fn();
    render(<div onClick={parentClick}><SessionLinkChip
      href="cindy://session/remote-task?device=remote-mac" label="Remote task"
    /></div>);
    fireEvent.contextMenu(screen.getByRole('button', { name: 'Remote task' }), { clientX: 12, clientY: 24 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.openInNewWindow' }));
    await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('remote-task', 'remote-mac', null));
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('opens the menu with Shift+F10 and copies the complete link', async () => {
    const href = 'cindy://session/remote-task?device=remote-mac&message=m%2F1';
    render(<SessionLinkChip href={href} label="Remote task" />);
    const link = screen.getByRole('button', { name: 'Remote task' });
    fireEvent.keyDown(link, { key: 'F10', shiftKey: true });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.markdownRenderer.copyLink' }));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith(href));
    expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('reports a rejected window-open request and leaves the source pane intact', async () => {
    mocks.openSessionInNewWindow.mockRejectedValueOnce(new Error('unavailable'));
    render(<SessionLinkChip href="cindy://session/local" label="Local" />);
    fireEvent.click(screen.getByRole('button', { name: 'Local' }), { shiftKey: true });
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('chat.markdownRenderer.openLinkFailed'));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('routes an unmirrored remote history link through its host before resolving the task', async () => {
    render(<SessionLinkChip href="cindy://session/archived-task?device=remote-mac" />);
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.pinSessionOrigin).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button'));

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/archived-task', undefined));
    expect(mocks.readOnDevice).toHaveBeenCalledWith('archived-task', 'remote-mac');
    expect(mocks.merge.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.resolveSessionRoute.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps a link to this computer local', async () => {
    render(<SessionLinkChip href="cindy://session/local-task?device=this-mac" label="Local task" />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/local-task', undefined));
    expect(mocks.pinSessionOrigin).not.toHaveBeenCalled();
  });

  it('reports split-pane session navigation before changing the route', async () => {
    const onSessionNavigate = vi.fn();
    render(
      splitPane(
        <SessionLinkChip href="xdt-maker://session/session-target" label="Session target" />,
        onSessionNavigate,
      ),
    );

    fireEvent.click(screen.getByRole('button'));

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-target', undefined),
    );
    expect(onSessionNavigate).toHaveBeenCalledWith('session-target', 'session-target');
    expect(onSessionNavigate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0],
    );
  });

  it('reports the canonical Lead owner for a worker deep link', async () => {
    mocks.resolveSessionRoute.mockResolvedValueOnce('/cc-agent/lead-target?worker=worker-target');
    const onSessionNavigate = vi.fn();
    render(
      splitPane(
        <SessionLinkChip href="xdt-maker://session/worker-target" label="Worker target" />,
        onSessionNavigate,
      ),
    );

    fireEvent.click(screen.getByRole('button'));

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith(
        '/cc-agent/lead-target?worker=worker-target',
        undefined,
      ),
    );
    expect(onSessionNavigate).toHaveBeenCalledWith('worker-target', 'lead-target');
  });

  it('cancels pending split-pane link navigation after the source pane unmounts', async () => {
    const pendingRoute = deferred<string>();
    mocks.resolveSessionRoute.mockReturnValueOnce(pendingRoute.promise);
    const onSessionNavigate = vi.fn();
    const view = render(
      splitPane(
        <SessionLinkChip href="xdt-maker://session/session-target" label="Session target" />,
        onSessionNavigate,
      ),
    );

    fireEvent.click(screen.getByRole('button'));
    await waitFor(() =>
      expect(mocks.resolveSessionRoute).toHaveBeenCalledWith(
        'session-target', expect.objectContaining({ id: 'session-target' }), { remote: false },
      ),
    );
    view.unmount();

    await act(async () => {
      pendingRoute.resolve('/cc-agent/session-target');
      await pendingRoute.promise;
    });

    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the anchored pill visibly clickable and on a single line (embedded=%s)', async (isEmbedded) => {
    const chip = <SessionLinkChip href="cindy://session/session-a?message=message-1" label="Session A" />;
    const { container } = render(isEmbedded ? embedded(chip) : chip);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText('Session A')).toBeTruthy();
    const link = container.querySelector('button[data-session-message-link]');
    expect(link?.className).toContain('items-center');
    expect(link?.textContent).toBe('Session A');
    expect(container.querySelector('[data-inline-reference-chip]')?.className).toContain('underline');
    expect(
      container.querySelector('[data-inline-reference-chip]')?.parentElement?.className,
    ).toContain('max-w-[min(240px,55vw)]');
  });

  it('renders handoff cards as static content without resolving or navigating', () => {
    render(
      embedded(
        <SessionHandoffCard
          sessionId="session-b"
          title="Session B"
          wake="resumed"
          lastActive={null}
        />,
      ),
    );

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Session B')).toBeTruthy();
    expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('reports the canonical Lead owner for a worker handoff', async () => {
    mocks.resolveSessionRoute.mockResolvedValueOnce('/cc-agent/lead-target?worker=worker-target');
    const onSessionNavigate = vi.fn();
    render(
      splitPane(
        <SessionHandoffCard
          sessionId="worker-target"
          title="Worker target"
          wake="resumed"
          lastActive={null}
        />,
        onSessionNavigate,
      ),
    );

    fireEvent.click(screen.getByRole('button'));

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/lead-target?worker=worker-target', {
        state: undefined,
      }),
    );
    expect(onSessionNavigate).toHaveBeenCalledWith('worker-target', 'lead-target');
  });

  it('cancels pending handoff navigation after the source pane unmounts', async () => {
    const pendingRoute = deferred<string>();
    mocks.resolveSessionRoute.mockReturnValueOnce(pendingRoute.promise);
    const onSessionNavigate = vi.fn();
    const view = render(
      splitPane(
        <SessionHandoffCard
          sessionId="session-target"
          title="Session target"
          wake="resumed"
          lastActive={null}
        />,
        onSessionNavigate,
      ),
    );

    fireEvent.click(screen.getByRole('button'));
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('session-target');
    view.unmount();

    await act(async () => {
      pendingRoute.resolve('/cc-agent/session-target');
      await pendingRoute.promise;
    });

    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('renders automation origins as static content without scheduling navigation', () => {
    render(
      embedded(
        <AutomationOriginBadge
          automationOrigin={{
            kind: 'scheduler',
            scheduleId: 'schedule-1',
            scheduleName: 'Nightly',
          }}
        />,
      ),
    );

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Nightly')).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('renders device, plugin and hook source labels as static content', () => {
    render(
      embedded(
        <>
          <MessageSourceLabels
            sourcePlugin={{ pluginId: 'ghost.notes', name: 'Notes' }}
            sourceDevice={{ deviceId: 'phone-1', platform: 'mobile' }}
          />
          <MessageSourceLabels
            automationOrigin={{
              kind: 'scheduler',
              scheduleId: 'hook:slack-1',
              scheduleName: 'Hook · Team Slack',
            }}
          />
        </>,
      ),
    );

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Notes')).toBeTruthy();
    expect(screen.getByText('Dash iPhone')).toBeTruthy();
    expect(screen.queryByText('Hook · Team Slack')).toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('consumes /jump-session without resolving or navigating in embedded mode', async () => {
    const t = ((key: string) => key) as never;
    const onSessionNavigate = vi.fn();

    await expect(
      tryHandleNavigationCommand('/jump-session session-c', {
        navigate: mocks.navigate,
        t,
        allowNavigation: false,
        onSessionNavigate,
      }),
    ).resolves.toBe(true);
    expect(mocks.getSession).not.toHaveBeenCalled();
    expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('reports /jump-session replacement before navigating from a split pane', async () => {
    const t = ((key: string) => key) as never;
    const onSessionNavigate = vi.fn();
    mocks.resolveSessionRoute.mockResolvedValueOnce('/cc-agent/lead-target?worker=worker-target');

    await expect(
      tryHandleNavigationCommand('/jump-session worker-target', {
        navigate: mocks.navigate,
        t,
        allowNavigation: true,
        onSessionNavigate,
      }),
    ).resolves.toBe(true);

    expect(mocks.getSession).toHaveBeenCalledWith('worker-target');
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith(
      'worker-target',
      expect.objectContaining({ id: 'worker-target' }),
    );
    expect(onSessionNavigate).toHaveBeenCalledWith('worker-target', 'lead-target');
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/lead-target?worker=worker-target');
    expect(onSessionNavigate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it('cancels pending split-pane /jump-session navigation after the source becomes stale', async () => {
    const pendingRoute = deferred<string>();
    mocks.resolveSessionRoute.mockReturnValueOnce(pendingRoute.promise);
    const onSessionNavigate = vi.fn();
    let navigationCurrent = true;
    const navigationPromise = tryHandleNavigationCommand('/jump-session session-target', {
      navigate: mocks.navigate,
      t: ((key: string) => key) as never,
      allowNavigation: true,
      onSessionNavigate,
      isNavigationCurrent: () => navigationCurrent,
    });

    await waitFor(() => expect(mocks.resolveSessionRoute).toHaveBeenCalled());
    navigationCurrent = false;
    await act(async () => {
      pendingRoute.resolve('/cc-agent/session-target');
      await pendingRoute.promise;
      await navigationPromise;
    });

    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('cancels stale /jump-session before resolving the route after target lookup', async () => {
    const pendingSession = deferred<{
      id: string;
      title: string;
      status: 'active';
    }>();
    mocks.getSession.mockReturnValueOnce(pendingSession.promise);
    const onSessionNavigate = vi.fn();
    let navigationCurrent = true;
    const navigationPromise = tryHandleNavigationCommand('/jump-session session-target', {
      navigate: mocks.navigate,
      t: ((key: string) => key) as never,
      allowNavigation: true,
      onSessionNavigate,
      isNavigationCurrent: () => navigationCurrent,
    });

    await waitFor(() => expect(mocks.getSession).toHaveBeenCalledWith('session-target'));
    navigationCurrent = false;
    await act(async () => {
      pendingSession.resolve({ id: 'session-target', title: 'Session target', status: 'active' });
      await pendingSession.promise;
      await navigationPromise;
    });

    expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
    expect(onSessionNavigate).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('wires split-pane /jump-session handling through the pane navigation reporter', () => {
    const source = readFileSync(
      resolve(__dirname, '..', '..', '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
      'utf8',
    );

    expect(source).toContain('allowNavigation: canNavigateSession');
    expect(source).toContain(
      "onSessionNavigate: navigationMode === 'split-pane' ? onSessionNavigate : undefined",
    );
    expect(source).toContain(
      'onSessionNavigate?.(parentSessionId, getSessionRouteOwnerId(target) ?? parentSessionId)',
    );
    expect(source).toContain(
      'canNavigateSession && session?.parentSessionId && session.forkedAtMessageId',
    );
    expect(source).toContain('const sessionNavigationVersionRef = useRef(0);');
    expect(source).toContain(
      'if (sessionNavigationVersionRef.current !== navigationRequestVersion) return;',
    );
    expect(source).toContain(
      'if (sessionNavigationVersionRef.current !== forkStripNavigationVersion || !recovery.isCurrent()) return;',
    );
    expect(source).toContain('isNavigationCurrent:');
    expect(source).toContain('[navigationMode, sessionId],');
  });

  it('opens a local task in the current window using the validated session', async () => {
    render(<SessionLinkChip href="xdt-maker://session/session-d" label="Session D" />);
    fireEvent.click(screen.getByRole('button'));

    await waitFor(() => expect(mocks.resolveSessionRoute).toHaveBeenCalledWith(
      'session-d', expect.objectContaining({ id: 'session-d' }), { remote: false },
    ));
    expect(mocks.getSession).toHaveBeenCalledExactlyOnceWith('session-d');
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-d', undefined);
  });

  it('renders anchored links from message content and preserves jump navigation', async () => {
    const { container } = render(
      <SessionLinkChip
        href="cindy://session/session-message?message=client-1"
        label="Session Message"
      />,
    );

    expect(await screen.findByText('Session Message')).toBeTruthy();
    expect(mocks.resolveSessionMessageText).toHaveBeenCalledWith('session-message', 'client-1');
    expect(
      container
        .querySelector('[data-session-message-link] [aria-label]')
        ?.getAttribute('aria-label'),
    ).toBe('Session Message');
    expect(container.querySelector('svg.lucide-message-square-quote')).not.toBeNull();

    fireEvent.click(screen.getByRole('button'));
    await waitFor(() =>
      expect(mocks.resolveSessionRoute).toHaveBeenCalledWith(
        'session-message', expect.objectContaining({ id: 'session-message' }), { remote: false, messageClientId: 'client-1' },
      ),
    );
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-message', {
      state: {
        searchJump: {
          kind: 'conversation-search',
          sessionId: 'session-message',
          messageId: 'client-1',
          messageIdKind: 'clientId',
          messageClientId: 'client-1',
        },
      },
    });
  });

  it('shows the quoted message fallback when resolved message text is empty', async () => {
    const pendingRead = deferred<string | null>();
    mocks.resolveSessionMessageText.mockReturnValueOnce(pendingRead.promise);
    const { container } = render(
      <SessionLinkChip href="cindy://session/session-message?message=empty-body" />,
    );
    const label = () =>
      container.querySelector('button[data-session-message-link]')?.getAttribute('aria-label');

    await waitFor(() =>
      expect(mocks.resolveSessionMessageText).toHaveBeenCalledWith('session-message', 'empty-body'),
    );
    let resolved: string | null | undefined;
    await act(async () => {
      pendingRead.resolve(null);
      resolved = await pendingRead.promise;
    });
    expect(resolved).toBeNull();
    expect(mocks.resolveSessionMessageText).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(label()).toBe('chat.userMessage.messageLinkFallback'),
    );
  });

  it('caps anchored message labels before mounting them in the DOM', async () => {
    const longMessage = `  ${'x'.repeat(320)}  `;
    mocks.resolveSessionMessageText.mockResolvedValueOnce(longMessage);
    const { container } = render(
      <SessionLinkChip href="cindy://session/session-message?message=client-long" />,
    );

    await waitFor(() =>
      expect(
        container.querySelector('button[data-session-message-link]')?.getAttribute('aria-label'),
      ).toBe(`${'x'.repeat(239)}…`),
    );
    expect(container.textContent).not.toContain('x'.repeat(320));
  });

  it('keeps route-owner handoff and automation actions interactive', async () => {
    const { unmount } = render(
      <SessionHandoffCard
        sessionId="session-e"
        title="Session E"
        wake="created"
        lastActive={null}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-e', { state: undefined }),
    );
    unmount();

    mocks.navigate.mockClear();
    render(
      <AutomationOriginBadge
        automationOrigin={{ kind: 'scheduler', scheduleId: 'schedule-2', scheduleName: 'Daily' }}
      />,
    );
    const automationButton = screen.getByRole('button');
    expect(automationButton.getAttribute('data-split-pane-route-action')).toBe('');
    fireEvent.click(automationButton);
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/scheduled?focus=schedule-2');
  });

  it('keeps /jump-session active for route owners', async () => {
    const t = ((key: string) => key) as never;
    await expect(
      tryHandleNavigationCommand('/jump-session session-f', {
        navigate: mocks.navigate,
        t,
      }),
    ).resolves.toBe(true);

    expect(mocks.getSession).toHaveBeenCalledWith('session-f');
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith(
      'session-f',
      expect.objectContaining({ id: 'session-f' }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-f');
  });
});

describe('session navigation interaction policy', () => {
  it.each([
    ['route-owner', true],
    ['split-pane', true],
    ['sidebar-embedded', false],
  ] as const)('%s interactive=%s', (mode, expected) => {
    expect(isInteractiveSessionNavigationMode(mode)).toBe(expected);
  });
});


it.each(['link', 'fallback'] as const)('opens the original task from an inert card %s and removes handlers when the card leaves', async (kind) => {
  mocks.navigate.mockClear();
  mocks.openSessionInNewWindow.mockClear();
  const element = document.createElement('button');
  if (kind === 'fallback') {
    element.dataset.ghostAction = 'open';
    element.dataset.ghostSessionLink = 'cindy://session/original-task';
  } else element.dataset.ghostLink = 'cindy://session/original-task';
  const view = render(<GhostCardSessionLink element={element} />);
  fireEvent.click(element);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/original-task', undefined));
  mocks.navigate.mockClear();
  element.disabled = true;
  fireEvent.keyDown(element, { key: 'Enter' });
  expect(mocks.navigate).not.toHaveBeenCalled();
  element.disabled = false;
  fireEvent.keyDown(element, { key: 'Enter' });
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledOnce());
  mocks.navigate.mockClear();
  fireEvent(element, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 2 }));
  expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
  fireEvent(element, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
  await waitFor(() => expect(mocks.openSessionInNewWindow).toHaveBeenCalledWith('original-task', undefined, null));
  expect(mocks.navigate).not.toHaveBeenCalled();
  view.unmount();
  mocks.navigate.mockClear();
  fireEvent.click(element);
  expect(mocks.navigate).not.toHaveBeenCalled();
});

it.each(['deleted', 'not-found'] as const)('blocks navigating to a %s local task from card and chat links', async (reason) => {
  mocks.navigate.mockClear();
  mocks.openSessionInNewWindow.mockClear();
  mocks.resolveSessionRoute.mockClear();
  mocks.error.mockClear();
  mocks.getSession.mockImplementation(async (id: string) => {
    if (reason === 'deleted') return { id, title: '', status: 'deleted' };
    throw new Error('[NOT_FOUND] Session 不存在');
  });

  const element = document.createElement('button');
  element.dataset.ghostAction = 'pr:open-task';
  element.dataset.ghostSessionLink = 'cindy://session/deleted-task';
  const cardView = render(<GhostCardSessionLink element={element} />);
  fireEvent.click(element);
  await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('ccAgent.jumpSession.notFound'));
  expect(mocks.error).toHaveBeenCalledTimes(1);
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.resolveSessionRoute).not.toHaveBeenCalled();
  expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
  cardView.unmount();

  mocks.error.mockClear();
  const chipView = render(<SessionLinkChip href="cindy://session/deleted-task" label="Deleted task" />);
  fireEvent.click(screen.getByRole('button', { name: 'Deleted task' }), { shiftKey: true });
  await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('ccAgent.jumpSession.notFound'));
  expect(mocks.error).toHaveBeenCalledTimes(1);
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.openSessionInNewWindow).not.toHaveBeenCalled();
  chipView.unmount();
});

it('routes a migrated companion session deep link to the target home while rejecting non-bot cross-device conflicts', async () => {
  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.error.mockClear();
  mocks.getSessionDeviceId.mockImplementation((id: string) => (id === 'bot-chat' || id === 'ordinary-chat' ? 'old-mac' : undefined));
  mocks.canRebindCompanionSessionOrigin.mockImplementation((id: string) => id === 'bot-chat');
  mocks.remoteBots = [{ id: 'tap', deviceId: 'new-mini', sessionId: 'bot-chat', online: true }];

  const movedView = render(<SessionLinkChip href="cindy://session/bot-chat?device=new-mini" label="Moved companion" />);
  fireEvent.click(screen.getByRole('button', { name: 'Moved companion' }));
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/new-mini/tap/session/bot-chat?companionChat=1', undefined));
  movedView.unmount();

  mocks.navigate.mockClear();
  mocks.error.mockClear();
  const conflictView = render(<SessionLinkChip href="cindy://session/ordinary-chat?device=new-mini" label="Ordinary conflict" />);
  fireEvent.click(screen.getByRole('button', { name: 'Ordinary conflict' }));
  await waitFor(() => expect(mocks.error).toHaveBeenCalledTimes(1));
  expect(mocks.navigate).not.toHaveBeenCalled();
  conflictView.unmount();

  mocks.remoteBots = [];
  mocks.canRebindCompanionSessionOrigin.mockReturnValue(false);
});

it('opens cross-device card links directly and falls back bare remote card links to the source device', async () => {
  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.readOnDevice.mockClear();
  mocks.getSession.mockReset();
  mocks.getSession.mockImplementation(async (sessionId: string) => ({
    id: sessionId,
    title: `Session ${sessionId}`,
    status: 'active',
  }));
  mocks.pinSessionOrigin.mockClear();
  mocks.remoteSessions = [];

  const crossElement = document.createElement('button');
  crossElement.dataset.ghostAction = 'pr:open-task';
  crossElement.dataset.ghostSessionLink = 'cindy://session/remote-follow?device=studio-mac';
  const crossView = render(<GhostCardSessionLink element={crossElement} />);
  fireEvent.click(crossElement);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/remote-follow', undefined));
  expect(mocks.readOnDevice).toHaveBeenCalledWith('remote-follow', 'studio-mac');
  expect(mocks.getSession).not.toHaveBeenCalled();
  crossView.unmount();

  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.readOnDevice.mockClear();
  mocks.getSession.mockClear();
  const bareRemoteElement = document.createElement('button');
  bareRemoteElement.dataset.ghostAction = 'pr:open-task';
  bareRemoteElement.dataset.ghostSessionLink = 'cindy://session/unmirrored-peer-task';
  const bareRemoteView = render(<GhostCardSessionLink element={bareRemoteElement} defaultDeviceId="studio-mac" />);
  fireEvent.click(bareRemoteElement);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/unmirrored-peer-task', undefined));
  expect(mocks.readOnDevice).toHaveBeenCalledWith('unmirrored-peer-task', 'studio-mac');
  expect(mocks.getSession).not.toHaveBeenCalled();
  bareRemoteView.unmount();

  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.readOnDevice.mockClear();
  mocks.getSession.mockClear();
  const selfQualifiedElement = document.createElement('button');
  selfQualifiedElement.dataset.ghostAction = 'pr:open-task';
  selfQualifiedElement.dataset.ghostSessionLink = 'cindy://session/back-to-local?device=this-mac';
  const selfQualifiedView = render(<GhostCardSessionLink element={selfQualifiedElement} defaultDeviceId="studio-mac" />);
  fireEvent.click(selfQualifiedElement);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/back-to-local', undefined));
  expect(mocks.readOnDevice).not.toHaveBeenCalled();
  expect(mocks.getSession).toHaveBeenCalledWith('back-to-local');
  selfQualifiedView.unmount();

  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.readOnDevice.mockClear();
  mocks.getSession.mockClear();
  const thirdDeviceElement = document.createElement('button');
  thirdDeviceElement.dataset.ghostAction = 'pr:open-task';
  thirdDeviceElement.dataset.ghostSessionLink = 'cindy://session/third-task?device=mini-mac';
  const thirdDeviceView = render(<GhostCardSessionLink element={thirdDeviceElement} defaultDeviceId="studio-mac" />);
  fireEvent.click(thirdDeviceElement);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/third-task', undefined));
  expect(mocks.readOnDevice).toHaveBeenCalledWith('third-task', 'mini-mac');
  expect(mocks.getSession).not.toHaveBeenCalled();
  thirdDeviceView.unmount();

  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.readOnDevice.mockClear();
  mocks.getSession.mockClear();
  const sharedGuestElement = document.createElement('button');
  sharedGuestElement.dataset.ghostAction = 'pr:open-task';
  sharedGuestElement.dataset.ghostSessionLink = 'cindy://session/local-only';
  const sharedGuestView = render(
    <GhostCardSessionLink element={sharedGuestElement} defaultDeviceId={sharedTaskHostPeer('shared-1', 'studio-mac')} />,
  );
  fireEvent.click(sharedGuestElement);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/local-only', undefined));
  expect(mocks.readOnDevice).not.toHaveBeenCalled();
  expect(mocks.getSession).toHaveBeenCalledWith('local-only');
  sharedGuestView.unmount();

  __resetStickySessionOriginForTest();
  mocks.navigate.mockClear();
  mocks.readOnDevice.mockClear();
  mocks.getSession.mockClear();
  const mutatedElement = document.createElement('button');
  mutatedElement.dataset.ghostAction = 'pr:open-task';
  mutatedElement.dataset.ghostSessionLink = 'cindy://session/first-target';
  const mutatedView = render(
    <GhostCardSessionLink element={mutatedElement} href="cindy://session/first-target" defaultDeviceId="studio-mac" />,
  );
  mutatedElement.dataset.ghostSessionLink = 'cindy://session/second-target?device=mini-mac';
  mutatedView.rerender(
    <GhostCardSessionLink element={mutatedElement} href="cindy://session/second-target?device=mini-mac" defaultDeviceId="studio-mac" />,
  );
  fireEvent.click(mutatedElement);
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/second-target', undefined));
  expect(mocks.readOnDevice).toHaveBeenCalledWith('second-target', 'mini-mac');
  mutatedView.unmount();
});
