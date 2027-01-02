// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { SchedulerEvent } from '@cindy/maker-scheduler';
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (s: string) => s, i18n: { language: 'en' } }),
}));
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { remoteProjectAliases } from '@/features/device-link/remoteProjectAliases';
import { remoteProjectsStore, useRemoteUnreadScheduleRows } from '@/features/device-link/remoteProjectsStore';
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
const patchMeta = vi.hoisted(() => vi.fn(async (_id: string, meta: { snoozedUntil: string | null }) => meta));
vi.mock('@/lib/sessionService', () => ({ patchMeta }));
import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { markSessionStarting, clearSessionStarting } from '@/lib/sessionStartingStore';
import {
  markNextSessionDoneSilenced,
  resetSilencedSessionDoneStoreForTests,
  scheduleClearSilencedRun,
} from '@/lib/silencedSessionDoneStore';
import { sessionRowKey } from '../sessionRowKey';
import { clearInboxWorkingRows, getInboxWorkingRow, publishInboxWorkingRows } from '../inboxWorkingRegistry';
import { SessionSnoozePickerDialog, useSessionSnooze } from '../SessionSnoozeAction';
import { TaskInbox, useTaskInboxSettlement } from '../TaskInbox';
import { useEnvironmentHealthAlerts } from '../useEnvironmentHealthAlerts';
import { useInboxAutoRuns } from '@/features/scheduler/lib/inboxAutoRuns';
import { useInboxUnread } from '../useInboxUnread';
import { useInboxWorkingTask } from '../useInboxWorkingTask';
import type { AutomationScheduleSessionInfo } from '../../lib/automationSidebarGrouping';
import { useSessionAttentionKindsWithOrcaLeads } from '../../lib/orcaLeadWorkerAttention';
import { useRemoteSidebarWaitingRows } from '../../lib/sidebarPriorityContext';
beforeEach(() => following.clear());
it.each([undefined, 'another-owned-mac'].flatMap(deviceId =>
  (['idle', 'unread', 'waiting', 'running'] as const).map(state => [state, deviceId] as const),
))('excludes %s Workers from rows, counts and the working registry on device %s', (state, deviceLinkDeviceId) => {
  const sessions = [
    { id: 'hidden-worker', title: 'Worker', orcaRole: 'worker' },
    { id: 'visible-lead', title: 'Lead', orcaRole: 'lead' },
    { id: 'visible-task', title: 'Ordinary task' },
  ].map(session => ({ ...session, status: 'active', deviceLinkDeviceId }) as Session);
  const ids = new Set(sessions.map(session => session.id));
  const running = state === 'running' ? ids : new Set<string>();
  const waiting = state === 'waiting' ? ids : new Set<string>();
  const unread = state === 'unread' ? ids : new Set<string>();
  if (deviceLinkDeviceId && state !== 'idle') {
    for (const session of sessions) applyRemoteSessionActivity(deviceLinkDeviceId, {
      sessionId: session.id,
      phase: state === 'waiting' ? 'needs-interaction' : state === 'running' ? 'running' : 'completed',
      attention: state !== 'running',
      ...(state === 'waiting' ? { interactionKind: 'ask_user_question' as const } : {}),
    });
  }
  const view = render(<TaskInbox sessions={sessions}
    priorityContext={{ runningSessionIds: running, waitingSessionIds: waiting, attentionSessionIds: unread }}
    runningSessionIds={running} attachedSessionIds={new Set()} notifications={unread}
    onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
  const counts = [...view.container.querySelectorAll('section button .tabular-nums')].map(node => node.textContent);
  expect(counts).toEqual(state === 'running' ? ['0', '2', '0', '0'] : ['2', '0', '0', '0']);
  if (state === 'running') fireEvent.click(view.container.querySelector('[data-task-inbox-section=working] button')!);
  expect(screen.queryByRole('button', { name: 'complete:hidden-worker' })).toBeNull();
  expect(screen.getByRole('button', { name: 'complete:visible-lead' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'complete:visible-task' })).toBeTruthy();
  expect(getInboxWorkingRow(sessionRowKey(sessions[0]))).toBeNull();
  for (const session of sessions.slice(1)) {
    expect(getInboxWorkingRow(sessionRowKey(session))).toBe(state === 'running');
  }
});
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

it.each(['local', 'remote'])('keeps a running %s task with an unanswered question in Pending', origin => {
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
    if (origin === 'remote') {
      task.deviceLinkDeviceId = 'studio';
      remoteProjectsStore.setDeviceSessions('studio', 'Studio', [task]);
      remoteProjectsStore.applyScheduleRunPatch('studio', {
        scheduleId: 'job', runId: 'r1', sessionId: task.id, status: 'bound',
      });
    }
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

it('uses an in-flight remote run only for its own row while activity is missing', () => {
  const session = { id: 'scheduled', source: 'scheduler', status: 'active', deviceLinkDeviceId: 'studio' } as Session;
  const sessions = [session, { ...session, deviceLinkDeviceId: 'other' }, { ...session, deviceLinkDeviceId: undefined }];
  remoteProjectsStore.setDeviceSessions('studio', 'Studio', [session]);
  const empty = new Set<string>();
  const view = render(<TaskInbox sessions={sessions} activeSessionId={session.id}
    priorityContext={{ runningSessionIds: empty, attentionSessionIds: empty }}
    runningSessionIds={empty} attachedSessionIds={empty} notifications={empty}
    onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
  const [pending, working] = view.container.querySelectorAll('section');
  const read = remoteProjectsStore.beginDeviceScheduleIndexRead('studio');
  act(() => {
    read.commit(new Map(), [{ runId: 'r1', sessionId: session.id, silenced: true }]);
    read.release();
  });
  expect(working.querySelectorAll('[data-testid="row"]')).toHaveLength(1);
  expect(working.querySelector('[data-device="studio"]')).toBeTruthy();
  expect(pending.querySelectorAll('[data-testid="row"]')).toHaveLength(2);
  for (const phase of ['needs-interaction', 'error', 'completed']) {
    act(() => applyRemoteSessionActivity('studio', { sessionId: session.id, phase, attention: true }));
    expect(pending.querySelector('[data-device="studio"]')).toBeTruthy();
  }
});

it('shows a newly bound remote run as working even after an earlier completion was read', () => {
  const session = { id: 'recurring', source: 'scheduler', status: 'active', deviceLinkDeviceId: 'studio' } as Session;
  remoteProjectsStore.setDeviceSessions('studio', 'Studio', [session]);
  act(() => applyRemoteSessionActivity('studio', { sessionId: session.id, phase: 'completed', attention: false }));
  const empty = new Set<string>();
  const view = render(<TaskInbox sessions={[session]} activeSessionId={session.id}
    priorityContext={{ runningSessionIds: empty, attentionSessionIds: empty }}
    runningSessionIds={empty} attachedSessionIds={empty} notifications={empty}
    onSessionClick={() => {}} onAction={() => {}} onRename={() => {}} onTogglePin={() => {}} onScheduleAction={() => {}} />);
  const [, working] = view.container.querySelectorAll('section');
  act(() => remoteProjectsStore.applyScheduleRunPatch('studio', {
    scheduleId: 'job', runId: 'r2', sessionId: session.id, status: 'bound',
  }));
  expect(working.querySelector('[data-device="studio"]')).toBeTruthy();
  act(() => remoteProjectsStore.applyScheduleRunPatch('studio', { scheduleId: 'job', runId: 'r2', sessionId: session.id, status: 'terminal' }));
  expect(working.querySelector('[data-device="studio"]')).toBeFalsy();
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

it.each([false, true])('settles a pinned open task completed from a partner row (hover=%s)', async hovered => {
  const a = { id: 'a', status: 'active', title: 'A', pinnedAt: '2026-12-09T00:00:00Z' } as Session;
  const b = { id: 'b', status: 'active', title: 'B' } as Session;
  const props: Parameters<typeof TaskInbox>[0] = {
    activeSessionId: 'a', sessions: [a, b], onAction: vi.fn(),
    priorityContext: { runningSessionIds: new Set(), attentionSessionIds: new Set(), heldPriorityRanks: new Map([['a', 1]]) },
    runningSessionIds: new Set(), attachedSessionIds: new Set(), notifications: new Set(),
    onSessionClick: () => {}, onRename: () => {}, onTogglePin: () => {}, onScheduleAction: () => {},
  };
  function Sidebar({ showInbox, viewedId }: { showInbox: boolean; viewedId: string }) {
    const settlement = useTaskInboxSettlement(viewedId);
    return <>
      <button onClick={() => settlement.settleMarkedRead(a, 'a')}>Complete partner</button>
      {showInbox && <TaskInbox {...props} activeSessionId={viewedId} completionSettlement={settlement} />}
    </>;
  }
  const view = render(<Sidebar showInbox viewedId="a" />);
  const pending = () => Array.from(view.container.querySelectorAll('section')[0].querySelectorAll('[data-testid="row"]')).map(row => row.textContent);
  expect(pending()).toEqual(['a', 'b']);
  if (hovered) fireEvent.mouseOver(screen.getByRole('button', { name: 'complete:b' }));
  fireEvent.click(screen.getByText('Complete partner'));
  await waitFor(() => expect(pending()).toEqual(['b']));
  expect(props.onAction).not.toHaveBeenCalled();
  view.rerender(<Sidebar showInbox={false} viewedId="a" />);
  view.rerender(<Sidebar showInbox viewedId="a" />);
  expect(pending()).toEqual(['b']);
  view.rerender(<Sidebar showInbox viewedId="b" />);
  view.rerender(<Sidebar showInbox={false} viewedId="a" />);
  fireEvent.click(screen.getByText('Complete partner'));
  view.rerender(<Sidebar showInbox viewedId="a" />);
  expect(pending()).toEqual(['b']);
  view.rerender(<Sidebar showInbox viewedId="b" />);
  view.rerender(<Sidebar showInbox viewedId="a" />);
  if (hovered) fireEvent.mouseOut(screen.getByRole('button', { name: 'complete:b' }));
  expect(pending()).toContain('a');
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

it('shows a result as Working until its next automatic run is overdue, then lights Pending', () => {
  vi.useFakeTimers();
  try {
    const delivered = Date.now();
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', []);
    remoteProjectsStore.setDeviceScheduleBindings('studio', [{
      id: 'watch', name: 'Watch', status: 'active', targetSessionId: 'held', cronExpr: '*/5 * * * *', manual: false,
      nextFireAt: delivered + 300_000,
    }]);
    const session = { id: 'held', deviceLinkDeviceId: 'studio', status: 'active',
      lastActivityAt: new Date(delivered).toISOString(), inboxHandledAt: null } as Session;
    applyRemoteSessionActivity('studio', { sessionId: 'held', phase: 'completed', attention: true });
    const priority = { runningSessionIds: new Set<string>(), attentionSessionIds: new Set<string>(),
      heldPriorityRanks: new Map([['held', 1]]) };
    const view = renderHook(() => ({
      unread: useInboxUnread([session], priority, () => false, useInboxAutoRuns()),
      working: useInboxWorkingTask(session, true, false),
    }));
    expect(view.result.current).toMatchObject({ unread: { hasUnread: false }, working: false });
    act(() => vi.advanceTimersByTime(359_999));
    expect(view.result.current.unread.hasUnread).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(view.result.current).toMatchObject({ unread: { hasUnread: true }, working: false });
  } finally {
    vi.useRealTimers();
  }
});

it('lights the red dot at once when the live turn policy says notify, even before the next automatic run', () => {
  const delivered = Date.now();
  remoteProjectsStore.setDeviceSessions('studio', 'Studio', []);
  remoteProjectsStore.setDeviceScheduleBindings('studio', [{
    id: 'watch', name: 'Watch', status: 'active', targetSessionId: 'loud', cronExpr: '*/5 * * * *', manual: false,
    nextFireAt: delivered + 300_000,
  }]);
  const session = { id: 'loud', deviceLinkDeviceId: 'studio', status: 'active',
    lastActivityAt: new Date(delivered).toISOString(), inboxHandledAt: null } as Session;
  applyRemoteSessionActivity('studio', { sessionId: 'loud', phase: 'completed', attention: true, turnInboxPolicy: 'notify' });
  const priority = { runningSessionIds: new Set<string>(), attentionSessionIds: new Set<string>(),
    heldPriorityRanks: new Map([['loud', 1]]) };
  const view = renderHook(() => useInboxUnread([session], priority, () => false, useInboxAutoRuns()));
  expect(view.result.current.hasUnread).toBe(true);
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
});

it.each([
  { type: 'read', scheduleId: 'daily' },
  { type: 'all-read' },
] as const)('clears the visible automation alert after $type without remounting', async (event) => {
  let readAt: number | undefined;
  const listSidebarIndexRuns = vi.fn(async () => ({
    runs: [{
      runId: 'last-failure', scheduleId: 'daily', scheduleName: 'Daily digest',
      scheduleStatus: 'active', status: 'failed', firedAt: 100, readAt,
    }],
  }));
  const onEvent = vi.fn((_listener: (event: SchedulerEvent) => void) => () => {});
  vi.stubGlobal('electronAPI', { maker: { schedule: { listSidebarIndexRuns, onEvent } } });
  try {
    const { result } = renderHook(() => useEnvironmentHealthAlerts({ enabled: true, localSessions: [] }));
    await waitFor(() => expect(result.current.alerts.map((alert) => alert.fingerprint))
      .toContain('automation-stalled:daily:last-failure'));

    readAt = 120;
    await act(async () => { onEvent.mock.calls[0]![0](event); });

    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
    expect(result.current.alerts).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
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
    lastActivityAt: '2026-12-01T00:10:00.000Z',
    workingDir: '/repos/quiet',
    deviceLinkDeviceId: 'studio',
  } as Session;
  const activeTask = {
    id: 'active-task',
    title: 'Active Task',
    status: 'active',
    lastActivityAt: '2026-12-01T00:00:00.000Z',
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

it('lists a teammate-created remote Orca Lead in working when only its Worker is running and updates on archive or disconnect', () => {
  const pinnedRunning = {
    id: 'pinned-run',
    title: 'Pinned',
    status: 'active',
    lastActivityAt: '2026-11-30T00:00:00.000Z',
    deviceLinkDeviceId: 'mac',
    deviceLinkConnectionStatus: 'connected',
    pinnedAt: '2026-12-01T00:00:00.000Z',
    inboxHandledAt: '2026-12-01T00:00:00.000Z',
  } as Session;
  const collabLead = {
    id: 'collab-lead',
    title: 'Collab',
    status: 'active',
    lastActivityAt: '2026-11-29T00:00:00.000Z',
    orcaRole: 'lead',
    source: 'bot',
    companion: { role: 'routine' },
    deviceLinkDeviceId: 'mac',
    deviceLinkConnectionStatus: 'connected',
  } as Session;
  const otherDeviceLead = {
    ...collabLead,
    deviceLinkDeviceId: 'other',
  } as Session;
  const worker = {
    id: 'collab-worker',
    title: 'Worker',
    status: 'active',
    orcaRole: 'worker',
    orcaLeadSessionId: 'collab-lead',
    source: 'cindy-make',
  } as Session;
  remoteProjectsStore.setDeviceSessions('mac', 'Mac', [pinnedRunning, collabLead, worker]);
  remoteProjectsStore.setDeviceSessions('other', 'Other', [otherDeviceLead]);
  applyRemoteSessionActivity('mac', { sessionId: 'pinned-run', phase: 'running', attention: false });
  applyRemoteSessionActivity('mac', { sessionId: 'collab-worker', phase: 'running', attention: false });

  const isTeammate = (session: Session) => session.source === 'bot';
  const empty = new Set<string>();
  const view = render(
    <TaskInbox
      sessions={[pinnedRunning, collabLead, otherDeviceLead]}
      priorityContext={{ runningSessionIds: empty, attentionSessionIds: empty }}
      isTeammateTask={isTeammate}
      runningSessionIds={empty}
      attachedSessionIds={empty}
      notifications={empty}
      onSessionClick={() => {}}
      onAction={() => {}}
      onRename={() => {}}
      onTogglePin={() => {}}
      onScheduleAction={() => {}}
    />,
  );
  const rowsIn = (section: string) =>
    Array.from(
      view.container.querySelectorAll(`[data-task-inbox-section="${section}"] [data-testid="row"]`),
    ).map((node) => `${node.getAttribute('data-device')}:${node.textContent}`);

  expect(rowsIn('working')).toEqual(['mac:pinned-run', 'mac:collab-lead']);
  expect(rowsIn('inbox')).toEqual([]);

  act(() => {
    remoteProjectsStore.applyPatch('mac', 'collab-worker', { status: 'archived' });
  });
  expect(rowsIn('working')).toEqual(['mac:pinned-run']);

  act(() => {
    remoteProjectsStore.setDeviceSessions('mac', 'Mac', [pinnedRunning, collabLead, worker]);
    applyRemoteSessionActivity('mac', { sessionId: 'pinned-run', phase: 'running', attention: false });
    applyRemoteSessionActivity('mac', { sessionId: 'collab-worker', phase: 'running', attention: false });
  });
  expect(rowsIn('working')).toEqual(['mac:pinned-run', 'mac:collab-lead']);

  act(() => {
    remoteProjectsStore.markDeviceDisconnected('mac');
  });
  expect(rowsIn('working')).toEqual(['mac:pinned-run']);

  view.unmount();

  act(() => {
    remoteProjectsStore.setDeviceSessions('mac', 'Mac', [collabLead, worker]);
    applyRemoteSessionActivity('mac', { sessionId: 'collab-worker', phase: 'running', attention: false });
  });
  const workingHook = renderHook(() => useInboxWorkingTask(collabLead, true, false));
  expect(workingHook.result.current).toBe(true);
  act(() => {
    remoteProjectsStore.applyPatch('mac', 'collab-worker', { status: 'archived' });
  });
  expect(workingHook.result.current).toBe(false);
  act(() => {
    remoteProjectsStore.setDeviceSessions('mac', 'Mac', [collabLead, worker]);
    applyRemoteSessionActivity('mac', { sessionId: 'collab-worker', phase: 'running', attention: false });
  });
  expect(workingHook.result.current).toBe(true);
  act(() => {
    remoteProjectsStore.markDeviceDisconnected('mac');
  });
  expect(workingHook.result.current).toBe(false);
});

it('prioritizes running remote Worker over unread completion and keeps waiting in Pending', () => {
  const lead = {
    id: 'remote-lead',
    title: 'Lead',
    status: 'active',
    orcaRole: 'lead',
    deviceLinkDeviceId: 'mac',
    deviceLinkConnectionStatus: 'connected',
  } as Session;
  const worker = {
    id: 'remote-worker',
    title: 'Worker',
    status: 'active',
    orcaRole: 'worker',
    orcaLeadSessionId: 'remote-lead',
  } as Session;
  remoteProjectsStore.setDeviceSessions('mac', 'Mac', [lead, worker]);
  applyRemoteSessionActivity('mac', { sessionId: 'remote-lead', phase: 'completed', attention: true });
  applyRemoteSessionActivity('mac', { sessionId: 'remote-worker', phase: 'running', attention: false });

  const empty = new Set<string>();
  const unreadHook = renderHook(() =>
    useInboxUnread([lead], { runningSessionIds: empty, attentionSessionIds: empty }, () => false),
  );
  expect(unreadHook.result.current.hasUnread).toBe(false);

  act(() => {
    applyRemoteSessionActivity('mac', { sessionId: 'remote-worker', phase: 'completed', attention: false });
  });
  expect(unreadHook.result.current.hasUnread).toBe(true);

  act(() => {
    applyRemoteSessionActivity('mac', { sessionId: 'remote-lead', phase: 'needs-interaction', attention: true });
    applyRemoteSessionActivity('mac', { sessionId: 'remote-worker', phase: 'running', attention: false });
  });
  const view = render(
    <TaskInbox
      sessions={[lead]}
      priorityContext={{ runningSessionIds: empty, attentionSessionIds: empty }}
      runningSessionIds={empty}
      attachedSessionIds={empty}
      notifications={empty}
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
  expect(rowIds('inbox')).toEqual(['remote-lead']);
  expect(rowIds('working')).toEqual([]);
});

it.each([
  ['patched', 'patched'],
  ['live', 'ask_user_question'],
] as const)('moves only the owning filtered-out remote Lead out of working for a %s Worker question', (_, source) => {
  const lead = { id: 'filtered-lead', title: 'Lead', status: 'active', orcaRole: 'lead' } as Session;
  const worker = (id: string) => ({
    id, title: id, status: 'active', orcaRole: 'worker', orcaLeadSessionId: lead.id,
  }) as Session;
  const devices = ['studio', 'other'];
  for (const device of devices) {
    remoteProjectsStore.setDeviceSessions(device, device, [lead, worker('worker-a'), worker('worker-b')]);
    applyRemoteSessionActivity(device, { sessionId: 'worker-a', phase: 'running', attention: false });
  }
  const headers = devices.map((deviceLinkDeviceId) => {
    const session = { ...lead, deviceLinkDeviceId, deviceLinkConnectionStatus: 'connected' } as Session;
    expect(getInboxWorkingRow(sessionRowKey(session))).toBeNull();
    return renderHook(() => useInboxWorkingTask(session, true, false));
  });
  const working = () => headers.map((header) => header.result.current);
  const ask = (pending: boolean) => act(() => {
    if (source === 'patched') {
      remoteProjectsStore.applyPatch('studio', 'worker-b', { orcaHasPendingQuestion: pending });
    } else {
      applyRemoteSessionActivity('studio', pending
        ? { sessionId: 'worker-b', phase: 'needs-interaction', interactionKind: source, attention: true }
        : { sessionId: 'worker-b', phase: 'running', attention: false });
    }
  });
  expect(working()).toEqual([true, true]);
  ask(true);
  expect(working()).toEqual([false, true]);
  ask(false);
  expect(working()).toEqual([true, true]);
});

it('keeps a filtered-out remote Lead working while a Worker only waits for permission', () => {
  const lead = {
    id: 'permission-lead', title: 'Lead', status: 'active', orcaRole: 'lead',
    deviceLinkDeviceId: 'studio', deviceLinkConnectionStatus: 'connected',
  } as Session;
  const worker = (id: string) => ({
    id, title: id, status: 'active', orcaRole: 'worker', orcaLeadSessionId: lead.id,
  }) as Session;
  remoteProjectsStore.setDeviceSessions('studio', 'Studio', [lead, worker('worker-a'), worker('worker-b')]);
  applyRemoteSessionActivity('studio', { sessionId: 'worker-a', phase: 'running', attention: false });
  const header = renderHook(() => useInboxWorkingTask(lead, true, false));
  act(() => applyRemoteSessionActivity('studio', {
    sessionId: 'worker-b', phase: 'needs-interaction', interactionKind: 'permission', attention: true,
  }));
  expect(header.result.current).toBe(true);
});

function failedScheduleIndex(leadId: string): ReadonlyMap<string, AutomationScheduleSessionInfo> {
  return new Map([[leadId, {
    scheduleId: 'job', scheduleName: 'Job', hasUnreadRun: true, unreadRunIds: ['failed-run'],
    unreadFailedRunIds: ['failed-run'], hasUnreadFailedRun: true,
  }]]);
}

it('moves only the owning filtered-out remote Lead out of working until its failed automation and Worker question clear', () => {
  const lead = { id: 'failed-lead', title: 'Lead', status: 'active', orcaRole: 'lead' } as Session;
  const worker = (id: string) => ({
    id, title: id, status: 'active', orcaRole: 'worker', orcaLeadSessionId: lead.id,
  }) as Session;
  const devices = ['studio', 'other'];
  for (const device of devices) {
    remoteProjectsStore.setDeviceSessions(device, device, [lead, worker('worker-a'), worker('worker-b')]);
    applyRemoteSessionActivity(device, { sessionId: 'worker-a', phase: 'running', attention: false });
  }
  const headers = devices.map((deviceLinkDeviceId) => {
    const session = { ...lead, deviceLinkDeviceId, deviceLinkConnectionStatus: 'connected' } as Session;
    expect(getInboxWorkingRow(sessionRowKey(session))).toBeNull();
    return renderHook(() => useInboxWorkingTask(session, true, false));
  });
  const working = () => headers.map((header) => header.result.current);
  const ask = (pending: boolean) => act(() => {
    remoteProjectsStore.applyPatch('studio', 'worker-b', { orcaHasPendingQuestion: pending });
  });
  expect(working()).toEqual([true, true]);
  act(() => publishScheduleIndex('studio', failedScheduleIndex(lead.id)));
  expect(working()).toEqual([false, true]);
  ask(true);
  expect(working()).toEqual([false, true]);
  act(() => remoteProjectsStore.markScheduleRunsReadOptimistically('studio', ['failed-run']));
  expect(working()).toEqual([false, true]);
  ask(false);
  expect(working()).toEqual([true, true]);
});

it.each(['outside inbox mode', 'with a registry row', 'for a local task'] as const)(
  'does not follow remote automation failures %s',
  (scenario) => {
    const lead = { id: 'idle-lead', title: 'Lead', status: 'active', orcaRole: 'lead' } as Session;
    const remoteLead = { ...lead, deviceLinkDeviceId: 'studio', deviceLinkConnectionStatus: 'connected' } as Session;
    const session = scenario === 'for a local task' ? lead : remoteLead;
    const owner = {};
    remoteProjectsStore.setDeviceSessions('studio', 'Studio', [lead]);
    if (scenario === 'with a registry row') publishInboxWorkingRows(owner, new Map([[sessionRowKey(session), true]]));
    try {
      let renders = 0;
      const header = renderHook(() => {
        renders += 1;
        return useInboxWorkingTask(session, scenario !== 'outside inbox mode', scenario === 'for a local task');
      });
      const before = { renders, working: header.result.current };
      act(() => publishScheduleIndex('studio', failedScheduleIndex(lead.id)));
      expect({ renders, working: header.result.current }).toEqual(before);
      expect(before.working).toBe(scenario !== 'outside inbox mode');
    } finally {
      act(() => clearInboxWorkingRows(owner));
    }
  },
);
