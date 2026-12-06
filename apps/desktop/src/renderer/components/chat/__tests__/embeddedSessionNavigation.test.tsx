import { GhostCardSessionLink } from '../GhostCardSessionLink';
// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openSessionInNewWindow: vi.fn(async () => undefined),
  writeText: vi.fn(async () => undefined),
  error: vi.fn(),
  navigate: vi.fn(),
  focusAnnotationPreviewForHost: vi.fn((..._args: unknown[]) => false),
  splitPanes: [] as Array<{ sessionId: string }>,
  remoteSessions: [] as Array<{ id: string; title: string; deviceLinkDeviceId: string; orcaRole: 'lead' | 'worker' | null }>,
  pinSessionOrigin: vi.fn(),
  readOnDevice: vi.fn(async (id: string) => ({ id })),
  merge: vi.fn(),
  getSessionDeviceId: vi.fn<(sessionId: string) => string | undefined>(() => undefined),
  resolveSessionRoute: vi.fn(async (sessionId: string) => `/cc-agent/${sessionId}`),
  getSession: vi.fn(async (sessionId: string) => ({
    id: sessionId,
    title: `Session ${sessionId}`,
    status: 'active',
  })),
  resolveSessionMessageText: vi.fn(async () => 'Target message\nfull text'),
  listSessions: vi.fn(async (): Promise<unknown[]> => []),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return {
    ...actual,
    useNavigate: () => mocks.navigate,
    useLocation: () => ({
      pathname: '/cc-agent/current-session',
      search: '',
      hash: '',
      state: null,
      key: 'current',
    }),
  };
});
vi.mock('@/components/chat/messageStreamAnnotationGuard', () => ({
  focusAnnotationPreviewForHost: (...args: unknown[]) =>
    mocks.focusAnnotationPreviewForHost(...args),
}));
vi.mock('@/features/cc-agent/splitGroupStore', () => ({
  getSplitPanes: () => mocks.splitPanes,
  splitGroupStore: { getSnapshot: () => ({ root: null }) },
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, values?: { name?: string }) => values?.name ?? key,
  }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => mocks.remoteSessions,
  useRemoteSessionTitle: () => null,
  getSessionDeviceId: mocks.getSessionDeviceId,
  remoteProjectsStore: {
    getSessionDeviceId: mocks.getSessionDeviceId,
    getVisibleMergedRemoteSessions: () => mocks.remoteSessions,
    pinSessionOrigin: mocks.pinSessionOrigin,
    getDeviceSessions: (device: string) => mocks.remoteSessions.filter(row => row.deviceLinkDeviceId === device),
    captureSessionRead: () => Object.assign(() => true, { mergeActivity: (row: unknown) => row }),
    getDeviceName: () => 'Host',
    addSessionDetail: mocks.merge,
  },
}));
vi.mock('@/lib/makerTransport', async (original) => ({ ...await original<typeof import('@/lib/makerTransport')>(), getSessionOnDevice: mocks.readOnDevice }));
vi.mock('@/lib/sessionService', () => ({ get: mocks.getSession, list: mocks.listSessions,
  resolveReferences: async ([sessionId]: string[]) => [{ sessionId, state: 'missing' }] }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, success: vi.fn() } }));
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
vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: mocks.resolveSessionRoute,
  getSessionRouteOwnerId: (route: string) =>
    /^\/cc-agent\/([^/?#]+)/.exec(route)?.[1] ??
    /^\/bots\/(?:remote\/[^/?#]+\/[^/?#]+\/|[^/?#]+\/)(?:session|history)\/([^/?#]+)/.exec(route)?.[1] ??
    null,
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
    mocks.splitPanes = [];
    mocks.focusAnnotationPreviewForHost.mockReturnValue(false);
    mocks.getSessionDeviceId.mockReset();
    __resetStickySessionOriginForTest();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { maker: { openSessionInNewWindow: mocks.openSessionInNewWindow } },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: mocks.writeText },
    });
  });

  // Regression: a device::task receipt used to render inert text. Existing link tests
  // did not exercise the teammate receipt consumers. Unit tier: click production UI.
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

  // Device priority is observable through the routed transport origin: a wrong
  // fallback sends the owner to another computer's task. Existing cases had no host.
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
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('task-a', remote ? { id: 'task-a' } : null, { remote });
  });

  it('keeps same-device qualified receipts local and preserves embedded navigation boundaries', async () => {
    const task = { sessionId: 'this-mac::local-task', title: 'Local work', created: true };
    const view = render(<BotStartedTasksFooter tasks={[task]} />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/local-task', undefined));
    expect(mocks.pinSessionOrigin).not.toHaveBeenCalled();
    view.rerender(embedded(<BotStartedTasksFooter tasks={[task]} />));
    expect(screen.queryByRole('button')).toBeNull();
  });

  // 2026-11-21: the started-task line shows the task's live state so the owner and the teammate
  // see a stalled or blocked task without opening it. Unit tier: real run and attention stores
  // drive the production footer; a task nobody reports on shows no state rather than a guess.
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

  // Review of d7d084eac8: the standalone chip is one button whose aria-label names the action,
  // which hides the state inside it from screen readers. The state must describe the button.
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

  // Walk-through for #12051: a task this computer knows reads Idle; an archived one keeps only its
  // link, instead of reading Idle only when the archive list happens to be loaded. Unit tier.
  it('reads idle for a known active task and nothing for an archived one', async () => {
    const now = new Date().toISOString();
    const rows = [
      { id: 'known-active', title: 'Active', status: 'active', source: 'desktop', createdAt: now, updatedAt: now },
      { id: 'known-archived', title: 'Archived', status: 'archived', source: 'desktop', createdAt: now, updatedAt: now },
    ];
    mocks.listSessions.mockResolvedValueOnce(rows);
    await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
    // Review of 0a74014b87: archiving keeps an error dot (only deletion clears it); the archived
    // row must still show no state at all.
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

  // Review of #15026 (Codex P2): in a local chat, a cross-computer receipt (`remote-mac::id` or
  // `cindy://session/id?device=remote-mac`) must not borrow a colliding local task's title from
  // sessionsStore; when the receipt explicitly targets this computer (`this-mac::id`), read live local title.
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

  // Review of #12031: in a chat hosted on another computer, a receipt naming this computer
  // (`this-mac::id`) fell back to the chat's computer and read the wrong feed. Unit tier.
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

  // #7115: same-id copies on two computers must use the linked computer's
  // route metadata as well as its transport origin; unit, real chip activation.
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
    expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('session-target', null, { remote: false });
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

  it('keeps route-owner session links interactive', async () => {
    render(<SessionLinkChip href="xdt-maker://session/session-d" label="Session D" />);
    fireEvent.click(screen.getByRole('button'));

    await waitFor(() => expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('session-d', null, { remote: false }));
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-d', undefined);
  });

  // 测试价值
  // - 生产入口与可观察结果：正文任务链接与左侧栏共用会话离开守卫；当前会话有未保存图片标注时
  //   普通导航被挡住，目标已在保留分屏 pane 时不挡。
  // - Bug／规则依据：#11952 round 72 review PRRT_kwDOTgdRUs7AMixP。
  // - 现有覆盖缺口：旧链接测试只覆盖 raw navigate 的目标解析，未覆盖 route-owner 的标注宿主守卫。
  // - 最小失败输入：unsaved preview guard=true -> 点任务链接；修复前直接 navigate。
  // - tier：unit；复用现有 jsdom 入口，单独运行低于 5s。
  it('guards chat-body session links unless the target stays in a split pane', async () => {
    window.history.pushState({}, '', '/');
    window.location.hash = '#/cc-agent/current-session';
    mocks.focusAnnotationPreviewForHost.mockReturnValue(true);
    const blocked = render(
      <SessionLinkChip href="xdt-maker://session/session-d" label="Session D" />,
    );
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.resolveSessionRoute).toHaveBeenCalled());
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.focusAnnotationPreviewForHost).toHaveBeenCalledWith('current-session');
    blocked.unmount();

    mocks.navigate.mockClear();
    mocks.splitPanes = [{ sessionId: 'session-d' }];
    render(<SessionLinkChip href="xdt-maker://session/session-d" label="Session D again" />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/session-d', undefined));
    window.location.hash = '';
    window.history.pushState({}, '', '/');
  });

  // 测试价值
  // - 生产入口与可观察结果：伙伴会话路径中的正文任务链接仍按 owning session id 触发未保存标注守卫；
  //   修复前 currentSessionId 为 null，跨任务导航会直接卸载当前聊天。
  // - Bug／规则依据：#11952 round 76 review PRRT_kwDOTgdRUs7AN6q_。
  // - 现有覆盖缺口：旧守卫测试只覆盖 /cc-agent/:id，没有 companion route identity。
  // - 最小失败输入：hash 为 /bots/bot-a/session/companion-session + unsaved marker -> 点跨任务链接。
  // - tier：unit；复用现有链接组件 fixture，单独运行低于 5s。
  it('guards companion-session chat links by the owning session id', async () => {
    window.history.pushState({}, '', '/');
    window.location.hash = '#/bots/bot-a/session/companion-session';
    mocks.focusAnnotationPreviewForHost.mockReturnValue(true);
    try {
      render(<SessionLinkChip href="xdt-maker://session/session-d" label="Session D" />);
      fireEvent.click(screen.getByRole('button'));
      await waitFor(() => expect(mocks.resolveSessionRoute).toHaveBeenCalled());
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(mocks.focusAnnotationPreviewForHost).toHaveBeenCalledWith('companion-session');
    } finally {
      window.location.hash = '';
      window.history.pushState({}, '', '/');
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：当前会话未保存预览存在时，同会话 ?message 锚点跳转仍可导航；
  //   跨会话跳转仍被会话 teardown 守卫挡住。
  // - Bug／规则依据：#11952 round 75 review PRRT_kwDOTgdRUs7ANjMs。
  // - 现有覆盖缺口：旧守卫只看 split pane 例外，未区分同 path searchJump。
  // - 最小失败输入：hash 当前会话 + unsaved marker -> 点同会话消息链接；修复前 navigate 被挡。
  // - tier：unit；复用现有 jsdom 入口，单独运行低于 5s。
  it('allows same-session message jumps without a session teardown guard', async () => {
    window.history.pushState({}, '', '/');
    window.location.hash = '#/cc-agent/current-session';
    mocks.focusAnnotationPreviewForHost.mockReturnValue(true);
    try {
      render(
        <SessionLinkChip
          href="cindy://session/current-session?message=message-1"
          label="Current message"
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Current message' }));
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(
        '/cc-agent/current-session',
        expect.objectContaining({ state: expect.objectContaining({ searchJump: expect.anything() }) }),
      ));

      mocks.navigate.mockClear();
      render(<SessionLinkChip href="xdt-maker://session/other-session" label="Other task" />);
      fireEvent.click(screen.getByRole('button', { name: 'Other task' }));
      await waitFor(() => expect(mocks.resolveSessionRoute).toHaveBeenCalled());
      expect(mocks.navigate).not.toHaveBeenCalled();
    } finally {
      window.location.hash = '';
      window.history.pushState({}, '', '/');
    }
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
      expect(mocks.resolveSessionRoute).toHaveBeenCalledWith('session-message', null, { remote: false }),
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
