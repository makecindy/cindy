// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }),
}));
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectAliases } from '@/features/device-link/remoteProjectAliases';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import {
  remoteProjectsStore,
  useRemoteProjectSessions,
  useRemoteUnreadScheduleRows,
} from '@/features/device-link/remoteProjectsStore';
const following = vi.hoisted(() => new Set<Session>());
const mockNavigate = vi.hoisted(() => vi.fn());
vi.mock('react-router-dom', () => ({ useNavigate: () => mockNavigate }));
const owner = vi.hoisted(() => ({ dataOwnerId: 'test', dataOwnerGeneration: 1 }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => owner }));
vi.mock('@/contexts/PrRefsContext', () => ({ useLocalPrAuthAlerts: () => ({}) }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: [] }) }));
vi.mock('@/features/cc-agent/GithubAccountCard', () => ({ GithubAccountCard: () => null }));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  useActiveFollowUpSessions: () => following,
  scheduleFocusPath: (scheduleId: string) => `/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}`,
}));
vi.mock('../SectionCollapse', () => ({ SectionCollapse: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('../SessionEntryList', () => ({ SessionEntryRows: ({ entries, hideInboxActions, onAction }: {
  entries: { session: Session }[]; hideInboxActions?: boolean; onAction: (id: string, action: 'complete') => unknown;
}) => <div data-testid="row" data-device={entries[0].session.deviceLinkDeviceId} data-hide-inbox-actions={String(Boolean(hideInboxActions))}>{entries[0].session.id}<button data-inbox-complete aria-label={`complete:${entries[0].session.id}`}
  onClick={() => { void onAction(entries[0].session.id, 'complete'); }} /></div> }));
const patchMeta = vi.hoisted(() => vi.fn(async (
  _id: string,
  meta: { snoozedUntil: string | null },
): Promise<Pick<Session, 'snoozedUntil' | 'snoozedAt'>> => meta));
vi.mock('@/lib/sessionService', () => ({ patchMeta }));
import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { markSessionStarting, clearSessionStarting } from '@/lib/sessionStartingStore';
import {
  markNextSessionDoneSilenced,
  resetSilencedSessionDoneStoreForTests,
  scheduleClearSilencedRun,
} from '@/lib/silencedSessionDoneStore';
import { sessionRowKey } from '../sessionRowKey';
import { getInboxWorkingRow } from '../inboxWorkingRegistry';
import { SessionSnoozePickerDialog, useSessionSnooze } from '../SessionSnoozeAction';
import { TaskInbox } from '../TaskInbox';
import { useEnvironmentHealthAlerts } from '../useEnvironmentHealthAlerts';
import { useInboxUnread } from '../useInboxUnread';
import { useInboxWorkingTask } from '../useInboxWorkingTask';
import type { AutomationScheduleSessionInfo } from '../../lib/automationSidebarGrouping';
import { useSessionAttentionKindsWithOrcaLeads } from '../../lib/orcaLeadWorkerAttention';
import { useRemoteSidebarWaitingRows } from '../../lib/sidebarPriorityContext';
beforeEach(() => following.clear());
it('retains the dismissed worktree group until a successful snapshot changes it or the owner changes', async () => {
  const paused = ['one', 'two'].map((id) => ({
    id, generation: '1', name: id, path: id, state: 'paused' as const, failures: 1, reason: 'storage' as const,
  }));
  let rows = paused;
  const list = vi.fn(async () => rows);
  const off = vi.fn();
  const subscribe = vi.fn(() => off);
  vi.stubGlobal('electronAPI', { worktreeRecycle: { list }, onWorktreeChanged: subscribe });
  try {
    const hook = renderHook(({ enabled }) => useEnvironmentHealthAlerts({ enabled, localSessions: [] }), {
      initialProps: { enabled: true },
    });
    const alerts = () => hook.result.current.alerts;
    const dismiss = () => act(() => hook.result.current.onDismiss(alerts()[0].fingerprint));
    const refresh = () => act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(alerts()).toHaveLength(1));
    dismiss();
    hook.rerender({ enabled: false });
    expect(off).toHaveBeenCalledOnce();
    await refresh();
    expect(list).toHaveBeenCalledTimes(1);
    let resolveList!: (value: typeof paused) => void;
    list.mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }));
    hook.rerender({ enabled: true });
    expect(alerts()).toHaveLength(0);
    await act(async () => resolveList([...paused].reverse()));
    expect(alerts()).toHaveLength(0);
    rows = [];
    await refresh();
    rows = paused;
    await refresh();
    expect(alerts()).toHaveLength(1);
    dismiss();
    rows = paused.map((row) => ({ ...row, generation: '2' }));
    await refresh();
    expect(alerts()).toHaveLength(1);
    dismiss();
    owner.dataOwnerGeneration++;
    await act(async () => hook.rerender({ enabled: true }));
    expect(alerts()).toHaveLength(1);
  } finally {
    owner.dataOwnerGeneration = 1;
    vi.unstubAllGlobals();
  }
});
afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
  remoteProjectAliases.clear();
  remoteProjectsStore.clear();
  resetSilencedSessionDoneStoreForTests();
});

function publishScheduleIndex(deviceId: string, index: ReadonlyMap<string, AutomationScheduleSessionInfo>) {
  const read = remoteProjectsStore.beginDeviceScheduleIndexRead(deviceId);
  try {
    expect(read.commit(index)).toBe(true);
  } finally {
    read.release();
  }
}

it('moves only the waiting or finished device’s task to Pending without a list refresh', async () => {
  const sharedId = 'same-id';
  const tasks = ['studio', 'other'].map(deviceLinkDeviceId => ({
    id: sharedId, title: deviceLinkDeviceId, status: 'active', deviceLinkDeviceId,
  } as Session));
  const push = (device: string, phase: 'running' | 'needs-interaction' | 'completed', attention = false) =>
    act(() => applyRemoteSessionActivity(device, { sessionId: sharedId, phase, attention }));
  push('studio', 'running');
  push('other', 'running');
  const local: Session = { ...tasks[0], title: 'local', deviceLinkDeviceId: undefined };
  const onAction = vi.fn();
  const running = new Set<string>();
  const view = render(<TaskInbox sessions={[...tasks, local]} priorityContext={{ runningSessionIds: running, attentionSessionIds: new Set() }}
    runningSessionIds={running} attachedSessionIds={new Set()} notifications={new Set()}
    onSessionClick={() => {}} onAction={onAction} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
  const [pending, working] = view.container.querySelectorAll('section');
  const rows = (section: Element) => Array.from(section.querySelectorAll('[data-testid="row"]'), row => row.getAttribute('data-device'));
  expect(rows(working)).toEqual(['studio', 'other']);
  push('studio', 'needs-interaction', true);
  expect(rows(pending)).toEqual(['studio', null]);
  expect(rows(working)).toEqual(['other']);
  fireEvent.click(pending.querySelector<HTMLButtonElement>('[data-device="studio"] button')!);
  await waitFor(() => expect(onAction).toHaveBeenCalledWith(sharedId, 'complete', tasks[0]));
  push('studio', 'completed', true);
  expect(rows(pending)).toEqual(['studio', null]);
  expect(rows(working)).toEqual(['other']);
  push('studio', 'completed');
  expect(rows(pending)).toEqual(['studio', null]);
  push('studio', 'running');
  expect(rows(pending)).toEqual([null]);
});

it('keeps a running local task with an unanswered question in Pending without its waiting dot', () => {
  let statuses = new Map<string, SessionStatusInfo>();
  const listeners = new Set<() => void>();
  const snapshot = vi.spyOn(makerChatStore, 'getRunningSnapshot').mockImplementation(() => statuses);
  const subscribe = vi.spyOn(makerChatStore, 'subscribeAll').mockImplementation((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  const setAsking = (hasPendingAskUser: boolean) => act(() => {
    statuses = new Map([['asking', { isRunning: true, hasError: false, hasPendingAskUser, hasPendingPermission: false,
      hasPendingPlanReview: false, hasPendingPluginSetup: false }]]);
    for (const listener of listeners) listener();
  });
  try {
    const task = { id: 'asking', title: 'Asking', status: 'active' } as Session;
    const running = new Set([task.id]);
    const view = render(<TaskInbox sessions={[task]} priorityContext={{ runningSessionIds: running, attentionSessionIds: new Set() }}
      activeSessionId={task.id} runningSessionIds={running} attachedSessionIds={new Set()} notifications={new Set()}
      onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
    const [pending, working] = view.container.querySelectorAll('section');
    expect(working.contains(screen.getByTestId('row'))).toBe(true);
    setAsking(true);
    expect(pending.contains(screen.getByTestId('row'))).toBe(true);
    setAsking(false);
    expect(working.contains(screen.getByTestId('row'))).toBe(true);
  } finally {
    snapshot.mockRestore();
    subscribe.mockRestore();
  }
});

it('moves a remote task to Working immediately after sending, before its first host push', () => {
  const task = { id: 'remote-send', title: 'Remote', status: 'active', deviceLinkDeviceId: 'studio' } as Session;
  const props: Parameters<typeof TaskInbox>[0] = {
    sessions: [task], priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set() },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onAction: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const view = render(<TaskInbox {...props} />);
  const [pending, working] = view.container.querySelectorAll('section');
  expect(pending.contains(screen.getByTestId('row'))).toBe(true);
  act(() => markSessionStarting(task.id, 'new-input'));
  const starting = new Set([task.id]);
  view.rerender(<TaskInbox {...props} priorityContext={{ ...props.priorityContext, runningSessionIds: starting }} />);
  expect(working.contains(screen.getByTestId('row'))).toBe(true);
  act(() => applyRemoteSessionActivity('studio', { sessionId: task.id, phase: 'completed', attention: true }));
  expect(pending.contains(screen.getByTestId('row'))).toBe(true);
  act(() => clearSessionStarting(task.id));
});

it('guards actions in a window without a sidebar while a remote task starts', () => {
  const session = { id: 'remote-header-send', status: 'active', deviceLinkDeviceId: 'studio' } as Session;
  const header = renderHook(() => useInboxWorkingTask(session, true, false));
  expect(header.result.current).toBe(false);
  try {
    act(() => markSessionStarting(session.id, 'new-input'));
    expect(header.result.current).toBe(true);
    act(() => applyRemoteSessionActivity('studio', { sessionId: session.id, phase: 'completed', attention: true }));
    expect(header.result.current).toBe(false);
  } finally {
    act(() => clearSessionStarting(session.id));
  }
});

it('keeps an unread remote automation in Pending when there is no activity replay', () => {
  const tasks = ['studio', 'other'].map(deviceLinkDeviceId => ({
    id: 'scheduled', title: deviceLinkDeviceId, status: 'active', deviceLinkDeviceId,
  } as Session));
  tasks.forEach(task => following.add(task));
  for (const device of ['studio', 'other']) {
    remoteProjectsStore.setDeviceSessions(device, device, []);
  }
  const publish = (device: string, unreadRunIds: string[]) => publishScheduleIndex(device, new Map([
    ['scheduled', { scheduleId: device, scheduleName: device, hasUnreadRun: unreadRunIds.length > 0,
      unreadRunIds, unreadFailedRunIds: [], hasUnreadFailedRun: false }],
  ]));
  publish('studio', ['run']);
  publish('other', []);
  const runningSessionIds = new Set<string>();
  const attentionSessionIds = new Set(['scheduled']);
  function Inbox() {
    const priorityContext = { runningSessionIds, attentionSessionIds, remoteUnreadScheduleRows: useRemoteUnreadScheduleRows() };
    return <TaskInbox sessions={tasks} priorityContext={priorityContext}
      runningSessionIds={runningSessionIds} attachedSessionIds={new Set()} notifications={attentionSessionIds}
      onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />;
  }
  const view = render(<Inbox />);
  const [pending, working] = view.container.querySelectorAll('section');
  expect(pending.querySelector('[data-device]')?.getAttribute('data-device')).toBe('studio');
  expect(working.querySelector('[data-device]')?.getAttribute('data-device')).toBe('other');
  act(() => publish('studio', []));
  expect(pending.querySelector('[data-device]')).toBeNull();
});

it.each(['worker question', 'failed automation'] as const)('keeps a remote %s Pending on the owning device only', source => {
  const fromWorker = source === 'worker question';
  const lead = { id: 'same-task', title: 'Task', status: 'active', orcaRole: 'lead' } as Session;
  const worker = { id: 'same-worker', title: 'Worker', status: 'active', orcaRole: 'worker', orcaLeadSessionId: lead.id } as Session;
  const tasks = ['studio', 'other'].map(deviceLinkDeviceId => ({ ...lead, deviceLinkDeviceId }));
  for (const device of ['other', 'studio']) {
    remoteProjectsStore.setDeviceSessions(device, device, [lead, worker]);
    if (fromWorker) applyRemoteSessionActivity(device, { sessionId: lead.id, phase: 'running', attention: false });
  }
  const publish = (pending: boolean) => {
    if (fromWorker) {
      remoteProjectsStore.applyPatch('studio', worker.id, { orcaHasPendingQuestion: pending });
    } else {
      publishScheduleIndex('studio', new Map([[lead.id, {
        scheduleId: 'scheduled', scheduleName: 'Scheduled', hasUnreadRun: true,
        unreadRunIds: ['run'], unreadFailedRunIds: pending ? ['run'] : [], hasUnreadFailedRun: pending,
      }]]));
    }
  };
  publish(true);
  function Inbox() {
    const kinds = useSessionAttentionKindsWithOrcaLeads();
    const remoteUnreadScheduleRows = useRemoteUnreadScheduleRows();
    const remoteWaitingRows = useRemoteSidebarWaitingRows();
    const empty = new Set<string>();
    const waiting = kinds.get(lead.id) === 'awaiting' || !fromWorker ? new Set([lead.id]) : empty;
    const priorityContext = { runningSessionIds: empty, attentionSessionIds: waiting, waitingSessionIds: waiting, remoteUnreadScheduleRows, remoteWaitingRows };
    return <TaskInbox sessions={tasks} priorityContext={priorityContext} isTeammateTask={() => !fromWorker}
      runningSessionIds={empty} attachedSessionIds={empty} notifications={waiting}
      onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />;
  }
  const view = render(<Inbox />);
  const [pending, working] = view.container.querySelectorAll('section');
  const inSection = (section: Element, device: string) => section.querySelector('[data-device="' + device + '"]');
  expect(inSection(pending, 'studio')).not.toBeNull();
  expect(inSection(pending, 'other')).toBeNull();
  if (fromWorker) expect(inSection(working, 'other')).not.toBeNull();
  act(() => publish(false));
  expect(inSection(pending, 'studio')).toBeNull();
  if (fromWorker) expect(inSection(working, 'studio')).not.toBeNull();
});

it('commits explicit moves before another restore while hovering another task’s Done button', () => {
  const task = (id: string, status = 'active') => ({ id, title: id, status }) as Session;
  const props: Parameters<typeof TaskInbox>[0] = {
    priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set() },
    sessions: [task('a'), task('b')], runningSessionIds: new Set(), attachedSessionIds: new Set(),
    notifications: new Set(), onSessionClick: () => {}, onAction: () => {},
    onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const view = render(<TaskInbox {...props} />);
  fireEvent.mouseOver(screen.getByRole('button', { name: 'complete:b' }));
  view.rerender(<TaskInbox {...props} sessions={[task('a', 'archived'), task('b')]} />);
  expect(screen.getAllByTestId('row').map(row => row.textContent)).toEqual(['b', 'a']);
  view.rerender(<TaskInbox {...props} />);
  expect(screen.getAllByTestId('row').map(row => row.textContent)).toEqual(['b', 'a']);
});

it('updates over a row, holds over Done, and catches up on returning to the row', () => {
  const a = { id: 'a', status: 'active', title: 'A' } as Session;
  const props: Parameters<typeof TaskInbox>[0] = {
    sessions: [a], priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set() },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onAction: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const running = { ...props.priorityContext, runningSessionIds: new Set(['a']) };
  const view = render(<TaskInbox {...props} priorityContext={running} />);
  const pending = view.container.querySelector('section')!;
  const renderIdle = () => view.rerender(<TaskInbox {...props} />);
  fireEvent.mouseOver(screen.getByTestId('row'));
  renderIdle();
  expect(pending.contains(screen.getByTestId('row'))).toBe(true);
  const done = screen.getByRole('button', { name: 'complete:a' });
  fireEvent.mouseOver(done);
  view.rerender(<TaskInbox {...props} priorityContext={running} />);
  expect(pending.contains(done)).toBe(true);
  fireEvent.mouseOut(done, { relatedTarget: done.parentElement });
  expect(pending.contains(screen.getByTestId('row'))).toBe(false);
});

it('releases the layout when the hovered Done button disappears without a mouseout', async () => {
  const task = (id: string) => ({ id, title: id, status: 'active' }) as Session;
  const props: Parameters<typeof TaskInbox>[0] = {
    sessions: [task('a')], priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set() },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onAction: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const view = render(<TaskInbox {...props} />);
  fireEvent.mouseOver(screen.getByRole('button', { name: 'complete:a' }));
  view.rerender(<TaskInbox {...props} sessions={[task('b')]} />);
  expect(await screen.findByRole('button', { name: 'complete:b' })).toBeTruthy();
});

it.each([false, true])('settles an already-read open task without another data update (hover=%s)', async hovered => {
  const a = { id: 'a', status: 'active', title: 'A' } as Session;
  const b = { id: 'b', status: 'active', title: 'B' } as Session;
  following.add(a);
  const onAction = vi.fn(async () => 'marked-read' as const);
  const props: Parameters<typeof TaskInbox>[0] = {
    activeSessionId: 'a', sessions: [a, b], onAction,
    priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set(), heldPriorityRanks: new Map([['a', 1]]) },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const view = render(<TaskInbox {...props} />);
  const rows = (index: number) => Array.from(view.container.querySelectorAll('section')[index].querySelectorAll('[data-testid="row"]'))
    .map(row => row.textContent);
  if (hovered) fireEvent.mouseOver(screen.getByRole('button', { name: 'complete:b' }));
  expect(rows(0)).toEqual(['a', 'b']);
  fireEvent.click(screen.getByRole('button', { name: 'complete:a' }));
  await waitFor(() => expect(rows(0)).toEqual(['b']));
  expect(rows(1)).toEqual(['a']);
  expect(onAction).toHaveBeenCalledWith('a', 'complete', expect.objectContaining({ id: 'a' }));
  if (hovered) {
    view.rerender(<TaskInbox {...props} priorityContext={{ ...props.priorityContext,
      attentionSessionIds: new Set(['a']), waitingSessionIds: new Set(['a']) }} />);
    expect(rows(1)).toEqual(['a']);
    fireEvent.mouseOut(screen.getByRole('button', { name: 'complete:b' }));
    expect(rows(0)).toContain('a');
    fireEvent.mouseOver(screen.getByRole('button', { name: 'complete:b' }));
    view.rerender(<TaskInbox {...props} priorityContext={{ ...props.priorityContext, runningSessionIds: new Set(['a']) }} />);
    expect(rows(0)).toContain('a');
  }
  fireEvent.mouseOut(screen.getByRole('button', { name: 'complete:b' }));
  view.rerender(<TaskInbox {...props} activeSessionId="b" />);
  view.rerender(<TaskInbox {...props} />);
  expect(rows(0)).toContain('a');
});

it('immediately removes a held task and restores it if the remote completion is blocked', async () => {
  const a = { id: 'a', status: 'active', title: 'A' } as Session;
  following.add(a);
  let cancel!: () => void;
  const onAction = vi.fn(() => new Promise<void>(resolve => { cancel = resolve; }));
  const props: Parameters<typeof TaskInbox>[0] = {
    activeSessionId: 'a', sessions: [a], onAction,
    priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set(), heldPriorityRanks: new Map([['a', 1]]) },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const view = render(<TaskInbox {...props} />);
  fireEvent.mouseOver(screen.getByRole('button', { name: 'complete:a' }));
  fireEvent.click(screen.getByRole('button', { name: 'complete:a' }));
  expect(screen.queryByTestId('row')).toBeNull();
  expect(view.container.querySelector('section > button')?.lastElementChild?.textContent).toBe('0');
  await act(async () => cancel());
  expect(view.container.querySelector('section')?.querySelector('[data-testid="row"]')?.textContent).toBe('a');
});

it('keeps the new viewed task settled when an older completion returns late', async () => {
  const a = { id: 'a', status: 'active', title: 'A' } as Session;
  const b = { id: 'b', status: 'active', title: 'B' } as Session;
  following.add(a); following.add(b);
  let finishA!: (result: 'marked-read') => void;
  const aResult = new Promise<'marked-read'>(resolve => { finishA = resolve; });
  const props: Parameters<typeof TaskInbox>[0] = {
    activeSessionId: 'a', sessions: [a, b], onAction: id => id === 'a' ? aResult : Promise.resolve('marked-read' as const),
    priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set(), heldPriorityRanks: new Map([['a', 1]]) },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  const view = render(<TaskInbox {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'complete:a' }));
  view.rerender(<TaskInbox {...props} activeSessionId="b" priorityContext={{
    ...props.priorityContext, heldPriorityRanks: new Map([['b', 1]]),
  }} />);
  const pendingRows = () => view.container.querySelector('section')!.querySelectorAll('[data-testid="row"]');
  fireEvent.click(screen.getByRole('button', { name: 'complete:b' }));
  await waitFor(() => expect(pendingRows()).toHaveLength(0));
  await act(async () => { finishA('marked-read'); await aResult; });
  expect(pendingRows()).toHaveLength(0);
});

it('orders each section by latest activity, whether or not a task is unread', () => {
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const sessions = [
    { id: 'old-unread', title: 'old-unread', status: 'active', lastActivityAt: at(7) },
    { id: 'new-read', title: 'new-read', status: 'active', lastActivityAt: at(0) },
    { id: 'old-unread-done', title: 'old-unread-done', status: 'archived', lastActivityAt: at(7) },
    { id: 'new-read-done', title: 'new-read-done', status: 'archived', lastActivityAt: at(0) },
  ] as Session[];
  const view = render(<TaskInbox sessions={sessions}
    priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set(['old-unread', 'old-unread-done']) }}
    runningSessionIds={new Set()} attachedSessionIds={new Set()} notifications={new Set()}
    onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
  expect(Array.from(view.container.querySelectorAll('section'), section =>
    Array.from(section.querySelectorAll('[data-testid="row"]'), row => row.textContent)))
    .toEqual([['new-read', 'old-unread'], [], [], ['new-read-done', 'old-unread-done']]);
});

it('orders the archived section by archivedAt descending with activity fallback for legacy rows', () => {
  const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  const sessions = [
    { id: 'active-earlier-archived', title: 'active-earlier-archived', status: 'archived', lastActivityAt: at(1), archivedAt: at(3) },
    { id: 'old-just-archived', title: 'old-just-archived', status: 'archived', lastActivityAt: at(48), archivedAt: at(0) },
    { id: 'legacy-no-archived-at', title: 'legacy-no-archived-at', status: 'archived', lastActivityAt: at(2), archivedAt: null },
  ] as Session[];
  const view = render(<TaskInbox sessions={sessions}
    priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
    runningSessionIds={new Set()} attachedSessionIds={new Set()} notifications={new Set()}
    onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
  expect(Array.from(view.container.querySelectorAll('section')[3].querySelectorAll('[data-testid="row"]'), row => row.textContent))
    .toEqual(['old-just-archived', 'legacy-no-archived-at', 'active-earlier-archived']);
});

it('keeps the entry green dot off for remote failures and on for a different device’s unread completion', () => {
  const id = 'scheduled';
  const sessions = ['studio', 'other'].map(deviceLinkDeviceId => ({ id, status: 'active', deviceLinkDeviceId } as Session));
  for (const device of ['studio', 'other']) remoteProjectsStore.setDeviceSessions(device, device, []);
  publishScheduleIndex('studio', new Map([[id, {
    scheduleId: 'schedule', scheduleName: 'Scheduled', hasUnreadRun: true,
    unreadRunIds: ['run'], hasUnreadFailedRun: true, unreadFailedRunIds: ['run'],
  }]]));
  const view = renderHook(() => useInboxUnread(sessions, {
    runningSessionIds: new Set(), attentionSessionIds: new Set([id]),
    remoteUnreadScheduleRows: useRemoteUnreadScheduleRows(), remoteWaitingRows: useRemoteSidebarWaitingRows(),
  }, () => false));
  expect(view.result.current.hasUnread).toBe(false);
  const complete = (device: string, attention: boolean) => act(() => applyRemoteSessionActivity(device, {
    sessionId: id, phase: 'completed', attention,
  }));
  complete('other', true);
  expect(view.result.current.hasUnread).toBe(true);
  complete('other', false);
  expect(view.result.current.hasUnread).toBe(false);
});

it('lights for a due remote result and clears as soon as the host acknowledges it', () => {
  vi.useFakeTimers();
  try {
    const session = { id: 'remote', deviceLinkDeviceId: 'studio', status: 'active',
      snoozedUntil: new Date(Date.now() + 1000).toISOString() } as Session;
    const priority = { runningSessionIds: new Set<string>(), attentionSessionIds: new Set<string>(),
      heldPriorityRanks: new Map([['remote', 1]]) };
    const publish = (attention: boolean) => act(() => applyRemoteSessionActivity('studio', {
      sessionId: 'remote', phase: 'completed', attention,
    }));
    const view = renderHook(() => useInboxUnread([session], priority, () => false));
    publish(true);
    expect(view.result.current.hasUnread).toBe(false);
    act(() => vi.advanceTimersByTime(1000));
    expect(view.result.current.hasUnread).toBe(true);
    publish(false);
    expect(view.result.current.hasUnread).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('renders EnvironmentHealthStrip only when alerts exist, supports expand, action, and dismiss', () => {
  const onAction = vi.fn();
  const onDismiss = vi.fn();
  const baseProps: Parameters<typeof TaskInbox>[0] = {
    sessions: [{ id: 't1', title: 'Task 1', status: 'active' } as Session],
    priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set(['t1']) },
    runningSessionIds: new Set(),
    attachedSessionIds: new Set(),
    notifications: new Set(),
    onSessionClick: () => {},
    onAction: () => {},
    onRename: () => {},
    onTogglePin: () => {},
    onScheduleAction: () => {},
    onHealthAlertAction: onAction,
    onDismissHealthAlert: onDismiss,
  };

  const view = render(<TaskInbox {...baseProps} healthAlerts={[]} />);
  expect(screen.queryByTestId('inbox-environment-health')).toBeNull();

  const alerts = [
    {
      id: 'provider-auth',
      kind: 'provider-auth' as const,
      severity: 'error' as const,
      fingerprint: 'provider-auth:openai',
      titleKey: 'ccAgent.sidebar.inbox.health.providerAuthSingleTitle',
      titleParams: { name: 'Codex' },
      descriptionKey: 'ccAgent.sidebar.inbox.health.providerAuthSingleDesc',
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.reconnect',
      action: { type: 'navigate' as const, path: '/settings?tab=providers&connect=openai' },
    },
    {
      id: 'github-auth',
      kind: 'github-auth' as const,
      severity: 'warning' as const,
      fingerprint: 'github-auth:gh-not-logged-in:3',
      titleKey: 'ccAgent.sidebar.inbox.health.githubNotLoggedInTitle',
      descriptionKey: 'ccAgent.sidebar.inbox.health.prAffectedDesc',
      descriptionParams: { count: 3 },
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.connectGithub',
      action: { type: 'open-github-connect' as const },
    },
  ];

  view.rerender(<TaskInbox {...baseProps} healthAlerts={alerts} />);
  expect(view.container.querySelectorAll('section')).toHaveLength(4);
  const strip = screen.getByTestId('inbox-environment-health');
  const toggle = strip.querySelector('button[aria-expanded]')!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');

  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.connectGithub' }));
  expect(onAction).toHaveBeenCalledWith(alerts[1].action, alerts[1]);

  const dismissButtons = screen.getAllByRole('button', { name: 'ccAgent.sidebar.inbox.health.dismiss' });
  fireEvent.click(dismissButtons[0]);
  expect(onDismiss).toHaveBeenCalledWith('provider-auth:openai');
});

it('renders primary Resolve with AI and secondary View automations actions on stalled automation alerts', () => {
  const onAction = vi.fn();
  const alert = {
    id: 'automation-stalled',
    kind: 'automation-stalled' as const,
    severity: 'warning' as const,
    fingerprint: 'automation-stalled:s1:r1,s2:r2',
    titleKey: 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionLimitedTitle',
    titleParams: { count: 2 },
    descriptionKey: 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionLimitedUntilDesc',
    descriptionParams: { names: 'Drift Check、PR #9838', resetAt: 'Dec 4, 2026, 7:00 AM' },
    actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi',
    action: {
      type: 'resolve-automations-with-ai' as const,
      failures: [
        { scheduleId: 's1', scheduleName: 'Drift Check', runId: 'r1', reasonCategory: 'subscription-limited' as const },
        { scheduleId: 's2', scheduleName: 'PR #9838', runId: 'r2', reasonCategory: 'subscription-limited' as const },
      ],
    },
    secondaryActionLabelKey: 'ccAgent.sidebar.inbox.health.actions.viewAutomations',
    secondaryAction: { type: 'navigate' as const, path: '/cc-agent/scheduled' },
  };
  render(
    <TaskInbox
      sessions={[{ id: 't1', title: 'Task 1', status: 'active' } as Session]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set(['t1']) }}
      runningSessionIds={new Set()}
      attachedSessionIds={new Set()}
      notifications={new Set()}
      onSessionClick={() => {}}
      onAction={() => {}}
      onRename={() => {}}
      onTogglePin={() => {}}
      onScheduleAction={() => {}}
      healthAlerts={[alert]}
      onHealthAlertAction={onAction}
      onDismissHealthAlert={() => {}}
    />,
  );

  const aiButton = screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi' });
  const viewButton = screen.getByRole('button', { name: 'ccAgent.sidebar.inbox.health.actions.viewAutomations' });

  fireEvent.click(aiButton);
  expect(onAction).toHaveBeenCalledTimes(1);
  expect(onAction).toHaveBeenCalledWith(alert.action, alert);

  fireEvent.click(viewButton);
  expect(onAction).toHaveBeenCalledTimes(2);
  expect(onAction).toHaveBeenLastCalledWith(alert.secondaryAction, alert);
});

describe('clearing Pending', () => {
  const task = (id: string, extra: Partial<Session> = {}) => ({ id, title: id, status: 'active', ...extra }) as Session;
  const base = (sessions: Session[], onAction: Parameters<typeof TaskInbox>[0]['onAction'] = () => {}): Parameters<typeof TaskInbox>[0] => ({
    sessions, onAction, priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set() },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  });

  it('shows the cleared encouragement without confetti on Done and restores on cancel', async () => {
    let finish!: (result: 'handled') => void;
    const props = base([task('a')], () => new Promise<'handled'>(resolve => { finish = resolve; }));
    const view = render(<TaskInbox {...props} />);
    const done = screen.getByRole('button', { name: 'complete:a' });
    fireEvent.click(done);
    expect(view.container.querySelector('[data-inbox-cleared]')).not.toBeNull();
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();
    view.rerender(<TaskInbox {...props} sessions={[task('a', { status: 'archived' })]} />);
    await act(async () => finish('handled'));
    expect(view.container.querySelector('[data-inbox-cleared]')).not.toBeNull();
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();

    cleanup();
    let cancel!: () => void;
    const cancelProps = base([task('a')], () => new Promise<void>(resolve => { cancel = resolve; }));
    const cancelView = render(<TaskInbox {...cancelProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'complete:a' }));
    await act(async () => cancel());
    cancelView.rerender(<TaskInbox {...cancelProps} />);
    expect(screen.getByTestId('row').textContent).toBe('a');
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();
  });

  it('dismisses the keyboard snooze picker without writing a reminder', async () => {
    const user = userEvent.setup();
    const snooze = vi.fn(async () => {});
    const onDismiss = vi.fn();
    render(<SessionSnoozePickerDialog
      session={task('a')}
      action={{ snooze, saving: false }}
      onCustom={vi.fn()}
      onDismiss={onDismiss}
    />);
    const close = screen.getByRole('button', { name: 'common.dismiss' });
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(close);
    await user.keyboard('{Enter}');
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(snooze).not.toHaveBeenCalled();
  });

  it('writes snooze and shows the cleared state without confetti when Pending empties', async () => {
    const a = task('a');
    const props = base([a]);
    const view = render(<TaskInbox {...props} />);
    const { result } = renderHook(() => useSessionSnooze(a));
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await act(() => result.current.snooze(until));
    expect(patchMeta).toHaveBeenCalledWith('a', { snoozedUntil: until }, { kind: 'local' });
    view.rerender(<TaskInbox {...props} sessions={[{ ...a, snoozedUntil: until }]} />);
    expect(view.container.querySelector('[data-inbox-cleared]')).not.toBeNull();
    expect(document.querySelector('[data-confetti-burst]')).toBeNull();
  });

  it.each([
    { name: 'moves only the targeted row on a snooze acknowledgement without a push', saved: true },
    { name: 'keeps the targeted row in Pending if the host did not save snooze', saved: false },
  ])('$name', async ({ saved }) => {
    const id = 'shared-id';
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [task(id)]);
    remoteProjectsStore.setDeviceSessions('other', 'Other', [task(id)]);
    function RemoteInbox() {
      return <TaskInbox {...base(useRemoteProjectSessions())} />;
    }
    const view = render(<RemoteInbox />);
    const session = remoteProjectsStore.getDeviceSessions('studio')[0];
    const { result } = renderHook(() => useSessionSnooze(session));
    const rowDevices = (section: 'inbox' | 'snoozed') => Array.from(
      view.container.querySelectorAll(`[data-task-inbox-section="${section}"] [data-testid="row"]`),
      (row) => row.getAttribute('data-device'),
    ).sort();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const snoozedAt = new Date().toISOString();
    let acknowledge!: () => void;
    patchMeta.mockImplementationOnce(() => new Promise(resolve => {
      acknowledge = () => resolve(saved ? { snoozedUntil: until, snoozedAt } : { snoozedUntil: null });
    }));
    let inFlight!: Promise<void>;
    act(() => { inFlight = result.current.snooze(until); });
    expect(rowDevices('inbox')).toEqual(['other', 'studio']);
    expect(rowDevices('snoozed')).toEqual([]);

    await act(async () => {
      acknowledge();
      await inFlight;
    });
    expect(rowDevices('inbox')).toEqual(saved ? ['other'] : ['other', 'studio']);
    expect(rowDevices('snoozed')).toEqual(saved ? ['studio'] : []);
  });

  it.each([
    { initial: 'snoozed', alreadySnoozed: true },
    { initial: 'awake', alreadySnoozed: false },
  ])('preserves a remote wake before a late snooze reply (initially $initial)', async ({ alreadySnoozed }) => {
    const id = 'remote-wake';
    const now = Date.now();
    const until = new Date(now + 3_600_000).toISOString();
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [task(id, {
      snoozedUntil: alreadySnoozed ? new Date(now + 1_800_000).toISOString() : null,
      snoozedAt: alreadySnoozed ? new Date(now - 1_000).toISOString() : null,
    })]);
    const { result } = renderHook(() => useSessionSnooze(remoteProjectsStore.getDeviceSessions('studio')[0]));
    let acknowledge!: () => void;
    patchMeta.mockImplementationOnce(() => new Promise(resolve => {
      acknowledge = () => resolve({ snoozedUntil: until, snoozedAt: new Date(now).toISOString() });
    }));
    let inFlight!: Promise<void>;
    act(() => { inFlight = result.current.snooze(until); });
    act(() => remoteProjectsStore.applyPatch('studio', id, { snoozedUntil: null, snoozedAt: null }));

    const invoke = vi.fn(async () => task(id, { snoozedUntil: null, snoozedAt: null }));
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    try {
      await act(async () => {
        acknowledge();
        await inFlight;
      });
      expect(remoteProjectsStore.getDeviceSessions('studio')[0].snoozedUntil).toBeNull();
      expect(invoke.mock.calls).toEqual([['studio', 'local-db:sessions:get', [id]]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    {
      snapshot: 'equal full snapshot', useReceipt: false,
      publish: (row: Session) => remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]),
    },
    {
      snapshot: 'equal bounded snapshot', useReceipt: false,
      publish: (row: Session) => remoteProjectsStore.mergeDeviceSessions('studio', 'Studio', [row]),
    },
    {
      snapshot: 'removal followed by a detail read', useReceipt: false,
      publish: (row: Session) => {
        remoteProjectsStore.setDeviceSessions('studio', 'Studio', []);
        remoteProjectsStore.addSessionDetail('studio', row);
      },
    },
    {
      snapshot: 'same ID on another device', useReceipt: true,
      publish: (row: Session) => remoteProjectsStore.setDeviceSessions('other', 'Other', [row]),
    },
    {
      snapshot: 'different task in a bounded snapshot', useReceipt: true,
      publish: () => remoteProjectsStore.mergeDeviceSessions('studio', 'Studio', [task('another-task')]),
    },
  ])('settles a snooze receipt after $snapshot', async ({ publish, useReceipt }) => {
    const row = task('snapshot-wake', { snoozedUntil: null, snoozedAt: null });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const { result } = renderHook(() => useSessionSnooze(remoteProjectsStore.getDeviceSessions('studio')[0]));
    const snoozedAt = new Date().toISOString();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    let acknowledge!: () => void;
    patchMeta.mockImplementationOnce(() => new Promise(resolve => {
      acknowledge = () => resolve({ snoozedUntil: until, snoozedAt });
    }));
    let inFlight!: Promise<void>;
    act(() => { inFlight = result.current.snooze(until); });
    act(() => publish({ ...row }));

    await act(async () => {
      acknowledge();
      await inFlight;
    });
    expect(remoteProjectsStore.getDeviceSessions('studio').find(session => session.id === row.id))
      .toMatchObject({ snoozedUntil: useReceipt ? until : null, snoozedAt: useReceipt ? snoozedAt : null });
  });

  it.each([
    { source: 'list', start: 'before write', order: 'before' },
    { source: 'list', start: 'before write', order: 'after' },
    { source: 'empty list', start: 'before write', order: 'after' },
    { source: 'missing-row GET', start: 'before write', order: 'before' },
    { source: 'list', start: 'during write', order: 'before' },
    { source: 'list', start: 'during write', order: 'after' },
    { source: 'empty list', start: 'during write', order: 'after' },
    { source: 'missing-row GET', start: 'during write', order: 'before' },
  ])('keeps a snooze when $source starts $start and returns $order the reply', async ({ source, start, order }) => {
    const snoozedAt = '2026-12-06T09:00:00.000Z';
    const until = '2026-12-06T10:00:00.000Z';
    const row = task('old-list', {
      workingDir: null, model: 'test', agentKind: 'cc', createdAt: snoozedAt, updatedAt: snoozedAt,
      snoozedUntil: null, snoozedAt: null,
    });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find(session => session.id === row.id);
    const { result } = renderHook(() => useSessionSnooze(mirror()!));
    const list = Promise.withResolvers<Session[]>();
    const get = Promise.withResolvers<Session[]>();
    const getStarted = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Pick<Session, 'snoozedUntil' | 'snoozedAt'>>();
    const invoke = vi.fn((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return list.promise;
      if (channel === 'local-db:sessions:get-many') {
        getStarted.resolve();
        return get.promise;
      }
      return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    try {
      patchMeta.mockImplementationOnce(() => reply.promise);
      let write!: Promise<void>;
      const startWrite = () => act(() => { write = result.current.snooze(until); });
      if (start === 'during write') startWrite();
      const refresh = refreshRemoteDeviceSessions('studio', 'Studio', { coalescingMode: 'weak' });
      expect(invoke).toHaveBeenCalledWith('studio', 'local-db:sessions:list', expect.any(Array), expect.any(Object));
      if (source === 'missing-row GET') {
        list.resolve(Array.from({ length: 200 }, (_, i) => ({ ...row, id: `window-${i}` })));
        await getStarted.promise;
      }
      if (start === 'before write') startWrite();
      const finishRead = async () => {
        const olderRow = { ...row, title: 'from the older read' };
        if (source === 'missing-row GET') get.resolve([olderRow]);
        else list.resolve(source === 'empty list' ? [] : [olderRow]);
        expect(await refresh).toBe('ok');
      };
      if (order === 'before') await finishRead();
      await act(async () => {
        reply.resolve({ snoozedUntil: until, snoozedAt });
        await write;
      });
      expect(mirror()).toMatchObject({ snoozedUntil: until, snoozedAt });
      if (order === 'after') await finishRead();
      expect(mirror()).toMatchObject({
        title: source === 'empty list' ? row.title : 'from the older read', snoozedUntil: until, snoozedAt,
      });
      invoke.mockImplementationOnce(async () => [row]);
      expect(await refreshRemoteDeviceSessions('studio')).toBe('ok');
      expect(mirror()).toMatchObject({ snoozedUntil: null, snoozedAt: null });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['before', 'list', 'saved'], ['after', 'list', 'awake'], ['before', 'list', 'awake'],
    ['after', 'missing-row GET', 'awake'], ['before', 'missing-row GET', 'awake'],
    ['before', 'list', 'agrees'], ['after', 'list', 'agrees'],
    ['after', 'list', 'newer push'], ['after', 'list', 'fresh list'],
    ['after', 'list', 'newer receipt'], ['after', 'list', 'GET fails'],
  ] as const)('reconciles an overlapping read returned %s the receipt (%s, %s)', async (order, source, outcome) => {
    const awake = { snoozedUntil: null, snoozedAt: null };
    const saved = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    const newer = { snoozedUntil: '2026-12-06T11:00:00.000Z', snoozedAt: '2026-12-06T09:01:00.000Z' };
    const row = task('overlapping-read', {
      agentKind: 'cc', model: 'test', workingDir: null,
      createdAt: saved.snoozedAt, updatedAt: saved.snoozedAt, ...awake,
    });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find(session => session.id === row.id);
    const { result } = renderHook(() => useSessionSnooze(mirror()!));
    const reply = Promise.withResolvers<typeof saved>();
    const list = Promise.withResolvers<Session[]>();
    const batch = Promise.withResolvers<Session[]>();
    const detail = Promise.withResolvers<Session>();
    const freshDetail = Promise.withResolvers<Session>();
    const readDetail = vi.fn<() => Promise<Session>>()
      .mockReturnValueOnce(detail.promise).mockReturnValueOnce(freshDetail.promise);
    const invoke = vi.fn((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return list.promise;
      if (channel === 'local-db:sessions:get-many') return batch.promise;
      if (channel === 'local-db:sessions:get') return readDetail();
      return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    patchMeta.mockImplementationOnce(() => reply.promise);
    try {
      let write!: Promise<void>;
      act(() => { write = result.current.snooze(saved.snoozedUntil); });
      const refresh = refreshRemoteDeviceSessions('studio', 'Studio', { coalescingMode: 'weak' });
      if (source === 'missing-row GET') {
        list.resolve(Array.from({ length: 200 }, (_, i) => ({ ...row, id: `window-${i}` })));
        await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('studio', 'local-db:sessions:get-many', [[row.id]]));
      }
      const finishRead = async () => {
        (source === 'list' ? list : batch).resolve([{
          ...row, ...(outcome === 'agrees' ? saved : awake), title: 'from the overlapping read',
        }]);
        expect(await refresh).toBe('ok');
      };
      const targetedReads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
      if (order === 'before') await finishRead();
      expect(targetedReads()).toEqual([]);
      await act(async () => { reply.resolve(saved); await write; });
      expect(mirror()).toMatchObject(saved);
      if (order === 'after') await finishRead();
      if (outcome === 'agrees') {
        expect(targetedReads()).toEqual([]);
        expect(mirror()).toMatchObject(saved);
        return;
      }
      expect(targetedReads()).toEqual([['studio', 'local-db:sessions:get', [row.id]]]);
      expect(mirror()).toMatchObject(saved);
      if (outcome === 'newer push') remoteProjectsStore.applyPatch('studio', row.id, newer);
      if (outcome === 'fresh list') remoteProjectsStore.setDeviceSessions('studio', 'Studio', [{ ...row, ...newer }]);
      if (outcome === 'newer receipt') {
        patchMeta.mockResolvedValueOnce(newer);
        await act(() => result.current.snooze(newer.snoozedUntil));
      }
      await act(async () => {
        if (outcome === 'GET fails') detail.reject(new Error('NOT_CONNECTED'));
        else detail.resolve({ ...row, ...(outcome === 'saved' ? saved : awake), title: 'not from the targeted GET' });
      });
      if (outcome === 'newer receipt') {
        expect(mirror()).toMatchObject(newer);
        expect(targetedReads()).toHaveLength(2);
        await act(async () => { freshDetail.resolve({ ...row, ...newer }); });
      } else {
        expect(targetedReads()).toHaveLength(1);
      }
      expect(mirror()).toMatchObject(outcome.startsWith('newer') || outcome === 'fresh list' ? newer
        : outcome === 'saved' || outcome === 'GET fails' ? saved : awake);
      expect(mirror()?.title).not.toBe('not from the targeted GET');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['before', 'archived'], ['after', 'deleted'], ['before', 'not found'],
    ['after', 'active'], ['before', 'unavailable'],
    ['late batch', 'archived'], ['late batch', 'not found'], ['late batch', 'active'],
    ['early batch', 'archived'], ['late batch', 'newer push'],
  ] as const)('confirms a missing task with read order %s (%s)', async (order, outcome) => {
    const saved = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    const row = task('missing-from-list', {
      model: 'test', agentKind: 'cc', workingDir: null,
      createdAt: saved.snoozedAt, updatedAt: saved.snoozedAt, snoozedUntil: null, snoozedAt: null,
    });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find(session => session.id === row.id);
    const { result } = renderHook(() => useSessionSnooze(mirror()!));
    const reply = Promise.withResolvers<typeof saved>();
    const list = Promise.withResolvers<Session[]>();
    const batch = Promise.withResolvers<Session[]>();
    const batchStarted = Promise.withResolvers<void>();
    const detail = Promise.withResolvers<Session>();
    const invoke = vi.fn((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return list.promise;
      if (channel === 'local-db:sessions:get-many') {
        batchStarted.resolve();
        return batch.promise;
      }
      if (channel === 'local-db:sessions:get') return detail.promise;
      return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    patchMeta.mockImplementationOnce(() => reply.promise);
    try {
      let write!: Promise<void>;
      act(() => { write = result.current.snooze(saved.snoozedUntil); });
      const refresh = refreshRemoteDeviceSessions('studio', 'Studio', { coalescingMode: 'weak' });
      const bounded = order === 'late batch' || order === 'early batch';
      if (bounded) {
        list.resolve(Array.from({ length: 200 }, (_, i) => ({ ...row, id: `window-${i}` })));
        await batchStarted.promise;
        expect(invoke).toHaveBeenCalledWith('studio', 'local-db:sessions:get-many', [[row.id]]);
      }
      const finishRead = async () => {
        (bounded ? batch : list).resolve(bounded && outcome === 'archived' ? [{ ...row, status: 'archived' }] : []);
        expect(await refresh).toBe('ok');
      };
      const reads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
      if (order === 'before' || order === 'early batch') await finishRead();
      expect(reads()).toEqual([]);
      await act(async () => { reply.resolve(saved); await write; });
      expect(mirror()).toMatchObject({ ...saved, status: 'active' });
      if (outcome === 'newer push') remoteProjectsStore.applyPatch('studio', row.id, { status: 'archived' });
      if (order === 'after' || order === 'late batch') await finishRead();
      if (outcome === 'newer push') {
        expect(reads()).toEqual([]);
        expect(mirror()).toMatchObject({ status: 'archived' });
        return;
      }
      expect(reads()).toEqual([['studio', 'local-db:sessions:get', [row.id]]]);
      await act(async () => {
        if (outcome === 'not found') detail.reject(new Error('[NOT_FOUND] Session does not exist'));
        else if (outcome === 'unavailable') detail.reject(new Error('[NOT_CONNECTED] Device disconnected'));
        else detail.resolve({ ...row, ...saved, status: outcome, title: 'unrelated detail title' });
      });
      if (outcome === 'deleted' || outcome === 'not found') expect(mirror()).toBeUndefined();
      else expect(mirror()).toMatchObject({ ...saved, status: outcome === 'archived' ? outcome : 'active', title: row.title });
      expect(reads()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['before', 'active', 'archived'], ['after', 'active', 'active'],
    ['before', 'archived', 'archived'], ['after', 'archived', 'active'],
  ] as const)('checks a cross-bucket list returned %s the snooze receipt (%s to %s)', async (order, initial, confirmed) => {
    const saved = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    const row = task('cross-bucket', {
      agentKind: 'cc', model: 'test', workingDir: null, status: initial,
      pinnedAt: initial === 'active' ? saved.snoozedAt : null,
      createdAt: saved.snoozedAt, updatedAt: saved.snoozedAt, snoozedUntil: null, snoozedAt: null,
    });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row], initial);
    const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find(session => session.id === row.id);
    const { result } = renderHook(() => useSessionSnooze(mirror()!));
    const reply = Promise.withResolvers<typeof saved>();
    const list = Promise.withResolvers<Session[]>();
    const detail = Promise.withResolvers<Session>();
    const invoke = vi.fn((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return list.promise;
      if (channel === 'local-db:sessions:get') return detail.promise;
      return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    patchMeta.mockImplementationOnce(() => reply.promise);
    try {
      let write!: Promise<void>;
      act(() => { write = result.current.snooze(saved.snoozedUntil); });
      const status = initial === 'active' ? 'archived' : 'active';
      const refresh = refreshRemoteDeviceSessions('studio', 'Studio', { status, coalescingMode: 'weak' });
      const finishList = async () => {
        list.resolve([{ ...row, ...saved, status }]);
        expect(await refresh).toBe('ok');
      };
      const reads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
      if (order === 'before') await finishList();
      expect(reads()).toEqual([]);
      await act(async () => { reply.resolve(saved); await write; });
      if (order === 'after') await finishList();
      expect(mirror()).toMatchObject({ ...saved, status: initial });
      expect(reads()).toEqual([['studio', 'local-db:sessions:get', [row.id]]]);
      const archivedAt = confirmed === 'archived' ? saved.snoozedAt : null;
      const pinnedAt = confirmed === 'archived' ? null : row.pinnedAt;
      await act(async () => { detail.resolve({ ...row, ...saved, status: confirmed, archivedAt, pinnedAt }); });
      expect(remoteProjectsStore.getDeviceSessions('studio')).toEqual([
        expect.objectContaining({ ...saved, id: row.id, status: confirmed, pinnedAt, ...(confirmed !== initial && { archivedAt }) }),
      ]);
      expect(reads()).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    'old list', 'later wake', 'agrees', 'newer push', 'newer receipt',
    'fresh list', 'disconnect', 'bounded miss',
  ] as const)(
    'checks a push-only fence once when an overlapping list returns (%s)', async (outcome) => {
      const awake = { snoozedUntil: null, snoozedAt: null };
      const pushed = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
      const newer = { snoozedUntil: '2026-12-06T11:00:00.000Z', snoozedAt: '2026-12-06T09:01:00.000Z' };
      const row = task('push-only', {
        agentKind: 'cc', model: 'test', workingDir: null,
        createdAt: pushed.snoozedAt, updatedAt: pushed.snoozedAt, ...awake,
      });
      remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
      const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find(session => session.id === row.id);
      const { result } = renderHook(() => useSessionSnooze(mirror()!));
      const list = Promise.withResolvers<Session[]>();
      const detail = Promise.withResolvers<Session>();
      const freshDetail = Promise.withResolvers<Session>();
      const readDetail = vi.fn<() => Promise<Session>>()
        .mockReturnValueOnce(detail.promise).mockReturnValueOnce(freshDetail.promise);
      const invoke = vi.fn((_device: string, channel: string) => {
        if (channel === 'local-db:sessions:list') return list.promise;
        if (channel === 'local-db:sessions:get-many') return Promise.resolve([{ ...row, ...pushed }]);
        if (channel === 'local-db:sessions:get') return readDetail();
        return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      });
      vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
      try {
        const refresh = refreshRemoteDeviceSessions('studio', 'Studio', { coalescingMode: 'weak' });
        remoteProjectsStore.applyPatch('studio', row.id, pushed);
        const reads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
        expect(reads()).toEqual([]);
        list.resolve(outcome === 'bounded miss'
          ? Array.from({ length: 200 }, (_, i) => ({ ...row, id: `bounded-${i}` }))
          : [outcome === 'agrees' ? { ...row, ...pushed } : row]);
        expect(await refresh).toBe('ok');
        expect(mirror()).toMatchObject(pushed);
        if (outcome === 'agrees' || outcome === 'bounded miss') {
          expect(reads()).toEqual([]);
          return;
        }
        expect(reads()).toEqual([['studio', 'local-db:sessions:get', [row.id]]]);
        if (outcome === 'newer push') remoteProjectsStore.applyPatch('studio', row.id, newer);
        if (outcome === 'newer receipt') {
          patchMeta.mockResolvedValueOnce(newer);
          await act(() => result.current.snooze(newer.snoozedUntil));
        }
        if (outcome === 'fresh list') remoteProjectsStore.setDeviceSessions('studio', 'Studio', [{ ...row, ...pushed }]);
        if (outcome === 'disconnect') remoteProjectsStore.markDeviceDisconnected('studio');
        await act(async () => {
          detail.resolve({ ...row, ...(outcome === 'old list' ? pushed : awake), title: 'unrelated detail title' });
        });
        if (outcome === 'newer receipt') {
          expect(mirror()).toMatchObject(newer);
          expect(reads()).toHaveLength(2);
          await act(async () => { freshDetail.resolve({ ...row, ...newer }); });
        } else {
          expect(reads()).toHaveLength(1);
        }
        expect(mirror()).toMatchObject({
          ...(outcome === 'newer push' || outcome === 'newer receipt' ? newer : outcome === 'later wake' ? awake : pushed),
          title: row.title,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    ['before', 'before', 'old detail'], ['before', 'after', 'old detail'],
    ['during', 'before', 'old detail'], ['during', 'after', 'old detail'],
    ['during', 'before', 'wake'], ['during', 'after', 'wake'],
    ['during', 'after', 'matching'], ['during', 'after', 'archived'],
    ['during', 'after', 'not found'], ['during', 'after', 'failed read'],
    ['during', 'after', 'reconnect'], ['during', 'after', 'newer push'], ['during', 'after', 'account change'],
  ] as const)('reconciles a detail started %s the write and returned %s its receipt (%s)', async (start, finish, outcome) => {
    const awake = { snoozedUntil: null, snoozedAt: null };
    const row = task('worker', awake);
    const saved = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const mirror = () => remoteProjectsStore.getDeviceSessions('studio')[0];
    const detail = Promise.withResolvers<Session>();
    const confirmation = Promise.withResolvers<Session>();
    const invoke = vi.fn<() => Promise<Session>>()
      .mockReturnValueOnce(detail.promise).mockReturnValueOnce(confirmation.promise);
    const { dataOwnerId, generation } = getDataOwnerGeneration();
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    try {
      const read = () => remoteProjectsStore.readSessionDetail('studio', row.id);
      const older = start === 'before' ? read() : null;
      const reply = Promise.withResolvers<typeof saved>();
      patchMeta.mockImplementationOnce(() => reply.promise);
      const { result } = renderHook(() => useSessionSnooze(mirror()));
      let write!: Promise<void>;
      act(() => { write = result.current.snooze(saved.snoozedUntil); });
      const reading = older ?? read();
      const finishRead = () => act(async () => {
        if (outcome === 'failed read' || outcome === 'not found') {
          const error = outcome === 'not found' ? '[NOT_FOUND] Task not found' : '[NOT_CONNECTED] Unavailable';
          detail.reject(new Error(error));
          await expect(reading).rejects.toThrow(error);
          return;
        }
        detail.resolve({
          ...row, ...(outcome === 'matching' ? saved : awake),
          status: outcome === 'archived' ? 'archived' : 'active', title: 'overlapping detail title',
        });
        const { isCurrent } = await reading;
        expect(isCurrent()).toBe(false);
      });
      if (finish === 'before') {
        await finishRead();
        expect(invoke).toHaveBeenCalledTimes(1);
      }
      await act(async () => { reply.resolve(saved); await write; });
      expect(mirror()).toMatchObject(saved);
      if (outcome === 'reconnect') {
        remoteProjectsStore.markDeviceDisconnected('studio');
        remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
      }
      if (outcome === 'newer push') remoteProjectsStore.applyPatch('studio', row.id, awake);
      if (outcome === 'account change') setDataOwnerGeneration('another-owner');
      if (finish === 'after') await finishRead();
      const conflict = ['old detail', 'wake', 'archived', 'not found'].includes(outcome);
      expect(invoke).toHaveBeenCalledTimes(conflict ? 2 : 1);
      if (conflict) {
        expect(mirror()).toMatchObject({ ...saved, title: row.title, status: 'active' });
        await act(async () => {
          if (outcome === 'not found') confirmation.reject(new Error('[NOT_FOUND] Task not found'));
          else confirmation.resolve({ ...row, ...(outcome === 'old detail' ? saved : awake),
            status: outcome === 'archived' ? 'archived' : 'active' });
        });
      }
      if (outcome === 'not found') expect(mirror()).toBeUndefined();
      else expect(mirror()).toMatchObject({
        ...(['wake', 'archived', 'reconnect', 'newer push'].includes(outcome) ? awake : saved),
        title: row.title, status: outcome === 'archived' ? 'archived' : 'active',
      });
      expect(remoteProjectsStore.captureSessionRead('studio', row.id)()).toBe(true);
    } finally {
      if (outcome === 'account change') setDataOwnerGeneration(dataOwnerId, generation);
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['after', 'all fail'], ['after', 'one succeeds'],
    ['before', 'all fail'], ['between starts', 'all fail'], ['before', 'one succeeds'],
    ['before', 'newer conflict'],
  ] as const)('settles an empty list returned %s overlapping writes (%s)', async (order, outcome) => {
    const row = task('missing', { snoozedUntil: null, snoozedAt: null });
    const saved = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const target = remoteProjectsStore.getDeviceSessions('studio')[0];
    const first = renderHook(() => useSessionSnooze(target)).result;
    const second = renderHook(() => useSessionSnooze(target)).result;
    const list = Promise.withResolvers<Session[]>();
    const reply = Promise.withResolvers<typeof saved>();
    const otherReply = Promise.withResolvers<typeof saved>();
    patchMeta.mockImplementationOnce(() => reply.promise).mockImplementationOnce(() => otherReply.promise);
    const detail = Promise.withResolvers<Session>();
    const olderDetail = Promise.withResolvers<Session>();
    let readsStarted = 0;
    const invoke = vi.fn((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return list.promise;
      if (channel === 'local-db:sessions:get') {
        return ++readsStarted === 1 && outcome === 'newer conflict' ? olderDetail.promise : detail.promise;
      }
      return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    });
    const targetedReads = () => invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:get');
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    try {
      const refresh = refreshRemoteDeviceSessions('studio', 'Studio');
      let firstWrite!: Promise<void>;
      let secondWrite!: Promise<void>;
      act(() => { firstWrite = first.current.snooze(saved.snoozedUntil); });
      const finishList = async () => {
        list.resolve([]);
        expect(await refresh).toBe('ok');
      };
      if (order === 'between starts') await finishList();
      act(() => { secondWrite = second.current.snooze(null); });
      if (order === 'before') await finishList();
      expect(targetedReads()).toHaveLength(0);
      await act(async () => {
        if (outcome === 'all fail') reply.reject(new Error('NOT_FOUND'));
        else reply.resolve(saved);
        await firstWrite;
      });
      expect(targetedReads()).toHaveLength(order === 'before' && outcome !== 'all fail' ? 1 : 0);
      if (outcome === 'newer conflict') {
        expect(await refreshRemoteDeviceSessions('studio')).toBe('ok');
      }
      await act(async () => {
        otherReply.reject(new Error('NOT_FOUND'));
        await secondWrite;
      });
      if (order === 'after') await finishList();
      const mirrored = () => remoteProjectsStore.getDeviceSessions('studio');
      if (order === 'after' && outcome === 'all fail') {
        expect(targetedReads()).toHaveLength(0);
        expect(mirrored()).toEqual([]);
      } else if (outcome === 'newer conflict') {
        expect(targetedReads()).toHaveLength(2);
        await act(async () => { detail.resolve({ ...row, ...saved }); });
        await act(async () => { olderDetail.reject(new Error('[NOT_FOUND] Session does not exist')); });
        expect(mirrored()).toMatchObject([{ ...saved, status: 'active' }]);
      } else {
        expect(targetedReads()).toEqual([['studio', 'local-db:sessions:get', [row.id]]]);
        if (outcome === 'one succeeds') expect(mirrored()).toMatchObject([saved]);
        await act(async () => { detail.reject(new Error('[NOT_FOUND] Session does not exist')); });
        expect(mirrored()).toEqual([]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['active', 'archived', 'deleted'] as const)('settles a receipt after a %s status push', async (status) => {
    const row = task('host-pin', { snoozedUntil: null, snoozedAt: null });
    const saved = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const { result } = renderHook(() => useSessionSnooze(remoteProjectsStore.getDeviceSessions('studio')[0]));
    const reply = Promise.withResolvers<typeof saved>();
    patchMeta.mockImplementationOnce(() => reply.promise);
    let write!: Promise<void>;
    act(() => {
      write = result.current.snooze(saved.snoozedUntil);
      remoteProjectsStore.applyPatch('studio', row.id, { status, pinnedAt: saved.snoozedAt });
    });
    await act(async () => { reply.resolve(saved); await write; });
    const mirrored = remoteProjectsStore.getDeviceSessions('studio')[0];
    if (status === 'deleted') expect(mirrored).toBeUndefined();
    else expect(mirrored).toMatchObject({ status, pinnedAt: saved.snoozedAt,
      snoozedUntil: status === 'active' ? saved.snoozedUntil : null });
  });

  it.each(['older', 'newer'] as const)('keeps the later snooze choice when the %s reply comes first', async (first) => {
    const row = task('two-controls', { snoozedUntil: null, snoozedAt: null });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const target = remoteProjectsStore.getDeviceSessions('studio')[0];
    const header = renderHook(() => useSessionSnooze(target)).result;
    const sidebar = renderHook(() => useSessionSnooze(target)).result;
    const writes = {
      older: { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' },
      newer: { snoozedUntil: '2026-12-06T11:00:00.000Z', snoozedAt: '2026-12-06T09:01:00.000Z' },
    };
    const older = Promise.withResolvers<typeof writes.older>();
    const newer = Promise.withResolvers<typeof writes.newer>();
    patchMeta.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise);
    let olderWrite!: Promise<void>;
    let newerWrite!: Promise<void>;
    act(() => {
      olderWrite = header.current.snooze(writes.older.snoozedUntil);
      newerWrite = sidebar.current.snooze(writes.newer.snoozedUntil);
    });
    const finish = (which: keyof typeof writes) => act(async () => {
      (which === 'older' ? older : newer).resolve(writes[which]);
      await (which === 'older' ? olderWrite : newerWrite);
    });
    await finish(first);
    expect(remoteProjectsStore.getDeviceSessions('studio')[0]).toMatchObject(writes[first]);
    await finish(first === 'older' ? 'newer' : 'older');
    expect(remoteProjectsStore.getDeviceSessions('studio')[0]).toMatchObject(writes.newer);
  });

  it.each([
    'older GET returns first', 'older GET returns last', 'older GET fails', 'newer reply agrees',
  ] as const)('keeps list evidence for both overlapping snooze receipts (%s)', async (order) => {
    const awake = { snoozedUntil: null, snoozedAt: null };
    const first = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
    const second = { snoozedUntil: '2026-12-06T11:00:00.000Z', snoozedAt: '2026-12-06T09:01:00.000Z' };
    const row = task('two-conflicted-receipts', {
      model: 'test', agentKind: 'cc', workingDir: null,
      createdAt: first.snoozedAt, updatedAt: first.snoozedAt, ...awake,
    });
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
    const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find((session) => session.id === row.id);
    const header = renderHook(() => useSessionSnooze(mirror()!)).result;
    const sidebar = renderHook(() => useSessionSnooze(mirror()!)).result;
    const earlier = Promise.withResolvers<typeof first>();
    const later = Promise.withResolvers<typeof second>();
    const list = Promise.withResolvers<Session[]>();
    const firstDetail = Promise.withResolvers<Session>();
    const secondDetail = Promise.withResolvers<Session>();
    const readDetail = vi.fn<() => Promise<Session>>()
      .mockReturnValueOnce(firstDetail.promise).mockReturnValueOnce(secondDetail.promise);
    vi.stubGlobal('electronAPI', { deviceLink: { invoke: vi.fn((_device: string, channel: string) => {
      if (channel === 'local-db:sessions:list') return list.promise;
      if (channel === 'local-db:sessions:get') return readDetail();
      return Promise.resolve({ ok: true, sessions: [], hasMore: false });
    }) } });
    patchMeta.mockImplementationOnce(() => earlier.promise).mockImplementationOnce(() => later.promise);
    try {
      let firstWrite!: Promise<void>;
      let secondWrite!: Promise<void>;
      act(() => {
        firstWrite = header.current.snooze(first.snoozedUntil);
        secondWrite = sidebar.current.snooze(second.snoozedUntil);
      });
      const refresh = refreshRemoteDeviceSessions('studio', 'Studio');
      const agrees = order === 'newer reply agrees';
      list.resolve([{ ...row, ...(agrees ? second : awake) }]);
      expect(await refresh).toBe('ok');
      expect(readDetail).not.toHaveBeenCalled();
      await act(async () => { earlier.resolve(first); await firstWrite; });
      expect(mirror()).toMatchObject(first);
      expect(readDetail).toHaveBeenCalledTimes(1);
      const finishOlderRead = () => act(async () => {
        if (order === 'older GET fails') firstDetail.reject(new Error('NOT_CONNECTED'));
        else firstDetail.resolve({ ...row, ...first });
      });
      if (order === 'older GET returns first' || order === 'older GET fails') await finishOlderRead();
      await act(async () => { later.resolve(second); await secondWrite; });
      expect(mirror()).toMatchObject(second);
      expect(readDetail).toHaveBeenCalledTimes(agrees ? 1 : 2);
      if (!agrees) await act(async () => { secondDetail.resolve(row); });
      if (order === 'older GET returns last' || agrees) await finishOlderRead();
      expect(readDetail).toHaveBeenCalledTimes(2);
      if (agrees) {
        expect(mirror()).toMatchObject(second);
        await act(async () => { secondDetail.resolve({ ...row, ...second }); });
      }
      expect(mirror()).toMatchObject(agrees ? second : awake);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    { outcome: 'wake', replyFirst: false },
    { outcome: 'wake', replyFirst: true },
    { outcome: 'unchanged host value', replyFirst: false },
    { outcome: 'matching reply', replyFirst: false },
    { outcome: 'matching reply', replyFirst: true },
    { outcome: 'failed write', replyFirst: false },
    { outcome: 'failed read', replyFirst: true },
    { outcome: 'archive', replyFirst: true },
    { outcome: 'delete', replyFirst: true },
    { outcome: 'reconnect', replyFirst: true },
    { outcome: 'live push', replyFirst: true },
  ] as const)(
    'shares a confirming read with a later snooze ($outcome, reply first: $replyFirst)', async ({ outcome, replyFirst }) => {
      const awake = { snoozedUntil: null, snoozedAt: null };
      const first = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
      const second = { snoozedUntil: '2026-12-06T11:00:00.000Z', snoozedAt: '2026-12-06T09:01:00.000Z' };
      const row = task('snooze-during-confirmation', {
        model: 'test', agentKind: 'cc', workingDir: null,
        createdAt: first.snoozedAt, updatedAt: first.snoozedAt, ...awake,
      });
      remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
      const mirror = () => remoteProjectsStore.getDeviceSessions('studio')[0];
      const header = renderHook(() => useSessionSnooze(mirror())).result;
      const sidebar = renderHook(() => useSessionSnooze(mirror())).result;
      const firstDetail = Promise.withResolvers<Session>();
      const nextDetail = Promise.withResolvers<Session>();
      const readDetail = vi.fn<() => Promise<Session>>()
        .mockReturnValueOnce(firstDetail.promise).mockReturnValueOnce(nextDetail.promise);
      vi.stubGlobal('electronAPI', { deviceLink: { invoke: vi.fn((_device: string, channel: string) => {
        if (channel === 'local-db:sessions:list') return Promise.resolve([row]);
        if (channel === 'local-db:sessions:get') return readDetail();
        return Promise.resolve({ ok: true, sessions: [], hasMore: false });
      }) } });
      const earlier = Promise.withResolvers<typeof first>();
      const later = Promise.withResolvers<typeof second>();
      patchMeta.mockImplementationOnce(() => earlier.promise).mockImplementationOnce(() => later.promise);
      try {
        let firstWrite!: Promise<void>;
        let secondWrite!: Promise<void>;
        act(() => { firstWrite = header.current.snooze(first.snoozedUntil); });
        expect(await refreshRemoteDeviceSessions('studio')).toBe('ok');
        await act(async () => { earlier.resolve(first); await firstWrite; });
        expect(readDetail).toHaveBeenCalledTimes(1);
        act(() => { secondWrite = sidebar.current.snooze(second.snoozedUntil); });
        const host = {
          ...row,
          ...(outcome === 'matching reply' ? second : outcome === 'unchanged host value' ? first : awake),
          ...(outcome === 'archive' ? { status: 'archived' as const } : {}),
          ...(outcome === 'delete' ? { status: 'deleted' as const } : {}),
        };
        const finishRead = () => act(async () => {
          if (outcome === 'failed read') firstDetail.reject(new Error('NOT_CONNECTED'));
          else firstDetail.resolve(host);
        });
        if (!replyFirst) {
          await finishRead();
          expect(mirror()).toMatchObject({ snoozedUntil: host.snoozedUntil, snoozedAt: host.snoozedAt });
        }
        await act(async () => {
          if (outcome === 'failed write') later.reject(new Error('NOT_CONNECTED'));
          else later.resolve(second);
          await secondWrite;
        });
        if (replyFirst) {
          expect(mirror()).toMatchObject(second);
          expect(readDetail).toHaveBeenCalledTimes(1);
          if (outcome === 'reconnect') {
            act(() => {
              remoteProjectsStore.markDeviceDisconnected('studio');
              remoteProjectsStore.setDeviceSessions('studio', 'Studio', [{ ...row, ...first }]);
            });
          }
          if (outcome === 'live push') act(() => remoteProjectsStore.applyPatch('studio', row.id, first));
          await finishRead();
        }
        const conflict = ['wake', 'unchanged host value', 'archive', 'delete'].includes(outcome);
        expect(readDetail).toHaveBeenCalledTimes(conflict ? 2 : 1);
        if (conflict) {
          expect(mirror()).toMatchObject({ status: 'active', ...second });
          await act(async () => { nextDetail.resolve(host); });
        }
        if (outcome === 'delete') expect(mirror()).toBeUndefined();
        else expect(mirror()).toMatchObject({
          status: host.status,
          ...(outcome === 'reconnect' || outcome === 'live push' || outcome === 'unchanged host value' ? first
            : outcome === 'failed read' || outcome === 'matching reply' ? second : awake),
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    'confirmed', 'wake during GET', 'fresh list during GET',
    'delete during GET', 'reconnect during GET', 'GET fails',
  ] as const)(
    'reconciles an earlier host push against a later receipt: %s', async (outcome) => {
      const awake = { snoozedUntil: null, snoozedAt: null };
      const first = { snoozedUntil: '2026-12-06T10:00:00.000Z', snoozedAt: '2026-12-06T09:00:00.000Z' };
      const second = { snoozedUntil: '2026-12-06T11:00:00.000Z', snoozedAt: '2026-12-06T09:01:00.000Z' };
      const row = task('push-then-reply', awake);
      remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
      const mirror = () => remoteProjectsStore.getDeviceSessions('studio').find((session) => session.id === row.id);
      const header = renderHook(() => useSessionSnooze(mirror()!)).result;
      const sidebar = renderHook(() => useSessionSnooze(mirror()!)).result;
      const earlier = Promise.withResolvers<typeof first>();
      const later = Promise.withResolvers<typeof second>();
      const detail = Promise.withResolvers<Session>();
      const invoke = vi.fn(() => detail.promise);
      vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
      patchMeta.mockImplementationOnce(() => earlier.promise).mockImplementationOnce(() => later.promise);
      try {
        let firstWrite!: Promise<void>;
        let secondWrite!: Promise<void>;
        act(() => {
          firstWrite = header.current.snooze(first.snoozedUntil);
          secondWrite = sidebar.current.snooze(second.snoozedUntil);
          remoteProjectsStore.applyPatch('studio', row.id, { status: 'active', ...first });
        });
        await act(async () => {
          earlier.resolve(first);
          await firstWrite;
        });
        expect(invoke).not.toHaveBeenCalled();
        expect(mirror()).toMatchObject(first);
        await act(async () => { later.resolve(second); });
        expect(invoke.mock.calls).toEqual([['studio', 'local-db:sessions:get', [row.id]]]);
        expect(mirror()).toMatchObject(first);
        if (outcome === 'wake during GET') {
          act(() => remoteProjectsStore.applyPatch('studio', row.id, awake));
        } else if (outcome === 'fresh list during GET') {
          const list = remoteProjectsStore.beginSnoozeSnapshot('studio');
          try {
            act(() => remoteProjectsStore.mergeDeviceSessions('studio', 'Studio', [row], 'active', list));
          } finally {
            list.release();
          }
        } else if (outcome === 'delete during GET') {
          act(() => remoteProjectsStore.applyPatch('studio', row.id, { status: 'deleted' }));
        } else if (outcome === 'reconnect during GET') {
          act(() => {
            remoteProjectsStore.markDeviceDisconnected('studio');
            remoteProjectsStore.setDeviceSessions('studio', 'Studio', [row]);
          });
        }
        await act(async () => {
          if (outcome === 'GET fails') detail.reject(new Error('NOT_CONNECTED'));
          else detail.resolve({ ...row, ...second, title: 'do not copy unrelated fields' });
          await secondWrite;
        });
        if (outcome === 'delete during GET') expect(mirror()).toBeUndefined();
        else expect(mirror()).toMatchObject({
          ...(outcome === 'confirmed' ? second : outcome === 'GET fails' ? first : awake),
          title: row.title,
        });
        expect(sidebar.current.saving).toBe(false);
        expect(invoke).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

it('dismisses the automation alert box after clicking View and skips restarts, overloads, and superseded auto-resume failures', async () => {
  mockNavigate.mockReset();
  const prevElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    maker: {
      schedule: {
        listSidebarIndexRuns: vi.fn().mockResolvedValue({
          runs: [
            {
              runId: 'run-restarted',
              scheduleId: 'sched-restart',
              scheduleName: 'PR #13855',
              scheduleStatus: 'active',
              status: 'interrupted',
              failureKind: 'execution',
              errorMsg: 'app restarted',
              firedAt: 200,
            },
            {
              runId: 'run-overload',
              scheduleId: 'sched-overload',
              scheduleName: 'PR #14128',
              scheduleStatus: 'active',
              status: 'failed',
              failureKind: 'execution',
              errorMsg: 'scheduled task auto-resume failed: Selected model is at capacity. Please try a different model.',
              firedAt: 210,
              finishedAt: 220,
            },
            {
              runId: 'run-superseded',
              scheduleId: 'sched-superseded',
              scheduleName: 'PR #14139',
              scheduleStatus: 'active',
              sessionId: 'sess-superseded',
              status: 'failed',
              failureKind: 'execution',
              errorMsg: 'scheduled task auto-resume failed: upstream 503',
              firedAt: 210,
              finishedAt: 220,
            },
            {
              runId: 'run-failed',
              scheduleId: 'sched-broken',
              scheduleName: 'Daily Check',
              scheduleStatus: 'active',
              status: 'failed',
              failureKind: 'execution',
              firedAt: 100,
            },
          ],
          inflightRunIds: [],
          inflightPolicies: [],
        }),
        onEvent: () => () => {},
      },
    },
  };
  try {
    const supersededSession = {
      id: 'sess-superseded',
      title: 'PR #14139',
      status: 'active',
      userSendAt: new Date(200).toISOString(),
      activeTurnStartedAt: 223,
      lastTurnEndedAt: 290,
    } as Session;
    const scheduleSessions = [supersededSession];
    const errorSessionIds = new Set<string>();
    function Harness() {
      const health = useEnvironmentHealthAlerts({
        enabled: true,
        localSessions: [],
        scheduleSessions,
        errorSessionIds,
      });
      return (
        <TaskInbox
          sessions={[]}
          priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
          runningSessionIds={new Set()}
          attachedSessionIds={new Set()}
          notifications={new Set()}
          onSessionClick={() => {}}
          onAction={() => {}}
          onRename={() => {}}
          onTogglePin={() => {}}
          onScheduleAction={() => {}}
          healthAlerts={health.alerts}
          onHealthAlertAction={health.onAction}
          onDismissHealthAlert={health.onDismiss}
        />
      );
    }

    render(<Harness />);
    const viewButton = await screen.findByRole('button', {
      name: 'ccAgent.sidebar.inbox.health.actions.inspectAutomation',
    });
    expect(screen.getByTestId('inbox-environment-health')).toBeTruthy();

    fireEvent.click(viewButton);
    expect(mockNavigate).toHaveBeenCalledWith('/cc-agent/scheduled?focus=sched-broken');
    await waitFor(() => {
      expect(screen.queryByTestId('inbox-environment-health')).toBeNull();
    });
  } finally {
    (window as unknown as { electronAPI?: unknown }).electronAPI = prevElectronApi;
  }
});

it('keeps an in-flight local silenced per-round task out of Pending across start and quiet-archive settlement', () => {
  const localQuiet = { id: 's-quiet', title: 'Silent Check', status: 'active' } as Session;
  const remoteSameId = { id: 's-quiet', title: 'Remote Task', status: 'active', deviceLinkDeviceId: 'studio' } as Session;
  const baseProps = {
    attachedSessionIds: new Set<string>(),
    notifications: new Set<string>(),
    onSessionClick: () => {},
    onAction: () => {},
    onRename: () => {},
    onTogglePin: () => {},
    onScheduleAction: () => {},
  };
  const idsIn = (section: Element) => Array.from(
    section.querySelectorAll('[data-testid="row"]'),
    (row) => `${row.getAttribute('data-device') ?? 'local'}:${row.textContent}`,
  );

  act(() => markNextSessionDoneSilenced('run-quiet', localQuiet.id));
  const view = render(
    <TaskInbox
      {...baseProps}
      sessions={[localQuiet, remoteSameId]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
      runningSessionIds={new Set()}
    />,
  );
  const [pending, working, , archived] = view.container.querySelectorAll('section');
  expect(idsIn(working)).toEqual(['local:s-quiet']);
  expect(idsIn(pending)).toEqual(['studio:s-quiet']);

  view.rerender(
    <TaskInbox
      {...baseProps}
      sessions={[localQuiet]}
      priorityContext={{ runningSessionIds: new Set([localQuiet.id]), attentionSessionIds: new Set() }}
      runningSessionIds={new Set([localQuiet.id])}
    />,
  );
  expect(idsIn(working)).toEqual(['local:s-quiet']);
  expect(idsIn(pending)).toEqual([]);

  view.rerender(
    <TaskInbox
      {...baseProps}
      sessions={[localQuiet]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
      runningSessionIds={new Set()}
    />,
  );
  expect(idsIn(working)).toEqual(['local:s-quiet']);
  expect(idsIn(pending)).toEqual([]);

  view.rerender(
    <TaskInbox
      {...baseProps}
      sessions={[{ ...localQuiet, status: 'archived' }]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
      runningSessionIds={new Set()}
    />,
  );
  act(() => scheduleClearSilencedRun('run-quiet', 2000));
  expect(idsIn(pending)).toEqual([]);
  expect(idsIn(working)).toEqual([]);
  expect(idsIn(archived)).toEqual(['local:s-quiet']);

  const keptQuiet = { id: 's-kept', title: 'Kept Quiet', status: 'active' } as Session;
  act(() => markNextSessionDoneSilenced('run-kept', keptQuiet.id));
  view.rerender(
    <TaskInbox
      {...baseProps}
      sessions={[keptQuiet]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set([keptQuiet.id]) }}
      runningSessionIds={new Set()}
    />,
  );
  expect(idsIn(pending)).toEqual(['local:s-kept']);

  view.rerender(
    <TaskInbox
      {...baseProps}
      sessions={[keptQuiet]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
      runningSessionIds={new Set()}
    />,
  );
  expect(idsIn(working)).toEqual(['local:s-kept']);
  act(() => scheduleClearSilencedRun('run-kept', 2000));
  expect(idsIn(pending)).toEqual(['local:s-kept']);
});

it('hides inbox actions and tracks working row keys only for tasks in the Working section', () => {
  const pendingTask = { id: 'p', title: 'Pending', status: 'active' } as Session;
  const runningTask = { id: 'r', title: 'Running', status: 'active' } as Session;
  const followingTask = { id: 'f', title: 'Following', status: 'active' } as Session;
  const snoozedTask = {
    id: 's',
    title: 'Snoozed',
    status: 'active',
    snoozedAt: new Date(1000).toISOString(),
    snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
  } as Session;
  const archivedTask = { id: 'a', title: 'Archived', status: 'archived' } as Session;
  following.add(followingTask);

  const renderInbox = (sessions: Session[]) => (
    <TaskInbox
      sessions={sessions}
      priorityContext={{ runningSessionIds: new Set(['r']), attentionSessionIds: new Set() }}
      activeSessionId={undefined}
      runningSessionIds={new Set(['r'])}
      attachedSessionIds={new Set()}
      notifications={new Set()}
      selectedSessionIds={new Set()}
      onSessionClick={() => {}}
      onAction={() => {}}
      onRename={() => {}}
      onTogglePin={() => {}}
      onScheduleAction={() => {}}
    />
  );
  const visibleSessions = [pendingTask, snoozedTask, archivedTask];
  const view = render(renderInbox([...visibleSessions, runningTask, followingTask]));

  const hiddenFlag = (section: string, id: string) => {
    const row = Array.from(
      view.container.querySelectorAll(`[data-task-inbox-section="${section}"] [data-testid="row"]`),
    ).find((node) => node.textContent?.startsWith(id));
    return row?.getAttribute('data-hide-inbox-actions');
  };

  expect(hiddenFlag('inbox', 'p')).toBe('false');
  expect(hiddenFlag('working', 'r')).toBe('true');
  expect(hiddenFlag('working', 'f')).toBe('true');
  expect(hiddenFlag('snoozed', 's')).toBe('false');
  expect(hiddenFlag('archived', 'a')).toBe('false');

  expect(getInboxWorkingRow(sessionRowKey(runningTask))).toBe(true);
  expect(getInboxWorkingRow(sessionRowKey(followingTask))).toBe(true);
  expect(getInboxWorkingRow(sessionRowKey(pendingTask))).toBe(false);
  expect(getInboxWorkingRow(sessionRowKey(snoozedTask))).toBe(false);

  const followingHeader = renderHook(() => useInboxWorkingTask(followingTask, true, false));
  const runningHeader = renderHook(() => useInboxWorkingTask(runningTask, true, true));

  view.rerender(renderInbox(visibleSessions));
  expect(getInboxWorkingRow(sessionRowKey(runningTask))).toBeNull();
  expect(getInboxWorkingRow(sessionRowKey(followingTask))).toBeNull();
  expect(getInboxWorkingRow(sessionRowKey(pendingTask))).toBe(false);
  expect(followingHeader.result.current).toBe(true);
  expect(runningHeader.result.current).toBe(true);

  view.unmount();
  expect(getInboxWorkingRow(sessionRowKey(pendingTask))).toBeNull();
});

it('keeps muted-project tasks out of Pending unless they need user attention or error', async () => {
  const quietIdle = {
    id: 'quiet-idle',
    title: 'Quiet Idle',
    status: 'active',
    workingDir: '/repos/quiet',
    deviceLinkDeviceId: 'studio',
  } as Session;
  const quietRunning = {
    id: 'quiet-running',
    title: 'Quiet Running',
    status: 'active',
    workingDir: '/repos/quiet',
    deviceLinkDeviceId: 'studio',
  } as Session;
  const quietWaiting = {
    id: 'quiet-waiting',
    title: 'Quiet Waiting',
    status: 'active',
    workingDir: '/repos/quiet',
    deviceLinkDeviceId: 'studio',
  } as Session;
  const activeTask = {
    id: 'active-task',
    title: 'Active Task',
    status: 'active',
    workingDir: '/repos/active',
    deviceLinkDeviceId: 'studio',
  } as Session;

  setDataOwnerGeneration('test', 1);
  remoteProjectAliases.hydrate('studio', {
    aliases: [],
    platform: 'darwin',
    mutedProjects: ['local:/repos/quiet'],
  });
  act(() => {
    applyRemoteSessionActivity('studio', { sessionId: 'quiet-idle', phase: 'completed', attention: true });
    applyRemoteSessionActivity('studio', { sessionId: 'quiet-running', phase: 'running', attention: false });
    applyRemoteSessionActivity('studio', { sessionId: 'quiet-waiting', phase: 'needs-interaction', attention: true });
  });

  const view = render(
    <TaskInbox
      sessions={[quietIdle, quietRunning, quietWaiting, activeTask]}
      priorityContext={{ runningSessionIds: new Set(), attentionSessionIds: new Set() }}
      runningSessionIds={new Set()}
      attachedSessionIds={new Set()}
      notifications={new Set()}
      onSessionClick={() => {}}
      onAction={() => {}}
      onRename={() => {}}
      onTogglePin={() => {}}
      onScheduleAction={() => {}}
    />,
  );
  const rowIds = (section: string) =>
    Array.from(
      view.container.querySelectorAll(`[data-task-inbox-section="${section}"] [data-testid="row"]`),
    ).map((node) => node.textContent);

  expect(rowIds('inbox')).toEqual(['quiet-waiting', 'active-task']);
  expect(rowIds('working')).toEqual(['quiet-running']);
});
