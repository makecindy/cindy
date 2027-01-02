import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { applyHomeContentFilters } from '@/session/homeContentFilters';
import { collectInboxHomePriorityContext, createViewedPriorityHoldState } from '@/session/homeListPriority';
import { collectHomeListSnapshot, HOME_SCHEDULE_INDEX_KEY } from '@/session/homeListSnapshot';
import { buildInboxHomeSections } from '@/session/homeSections';
import { getHomeViewSession } from '@/session/homeViewSession';
import { buildMobileHomePresentation, excludeOrcaWorkerSessions, mobileHomeSessionItems } from '@/session/mobileHome';
import {
  clearCachedHomeListSnapshot,
  flushHomeListSnapshotPersist,
  getCachedHomeListSnapshot,
  scheduleHomeListSnapshotPersist,
} from '@/session/mobileHomeListCache';
import {
  clearAllMobileOfflineInboxIntents,
  queueMobileOfflineInboxComplete,
  queueMobileOfflineInboxSnooze,
} from '@/session/offlineInboxIntents';
import { projectOrcaLeadInboxSignals } from '@/session/offlineInboxSignals';
import { collectOrcaLeadsWithRunningWorkers, createOrcaWorkerRunningReader } from '@/session/orcaLeadRunning';
import { projectOrcaQuestionRows } from '@/session/orcaQuestionRows';
import { buildQueuedTextMessage } from '@/session/inputProjection';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { SESSION_STARTING_TTL_MS } from '@/session/sessionStarting';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  clearSessionScheduleIndexCache,
  invalidateRunningSessionScheduleEntries,
  loadSessionScheduleIndexThrottled,
  noteScheduleEventInIndexCache,
  restoreSessionScheduleIndexEntries,
} from '@/session/scheduleIndex';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import { collectMobileOrcaLeadFollowingKeys } from '@/session/teammateWorkspaceTasks';
import type { QueuedRemoteMessage, RemoteSession } from '@/session/types';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => disk.get(key) ?? null,
  setItem: async (key: string, value: string) => { disk.set(key, value); },
  removeItem: async (key: string) => { disk.delete(key); },
  getAllKeys: async () => [...disk.keys()],
  multiRemove: async (keys: readonly string[]) => { for (const key of keys) disk.delete(key); },
} }));

const USER = 'user-1';
const MAC = 'mac';
const MINI = 'mini';
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const ACTIVE_AT = '2026-12-01T10:00:00.000Z';
const HANDLED_AT = '2026-12-01T11:00:00.000Z';
const TOMORROW = '2026-12-02T12:00:00.000Z';

type ScheduleIndex = Map<string, RemoteSessionScheduleInfo>;

const task = (id: string, patch: Partial<RemoteSession> = {}): RemoteSession => ({
  id,
  userId: USER,
  title: id,
  workingDir: '/repo',
  workspaceKind: 'project',
  model: 'claude',
  effort: 'medium',
  permissionMode: 'default',
  fastMode: false,
  status: 'active',
  agentKind: 'cc',
  userSendAt: ACTIVE_AT,
  lastActivityAt: ACTIVE_AT,
  inboxHandledAt: null,
  createdAt: ACTIVE_AT,
  updatedAt: ACTIVE_AT,
  ...patch,
});
const createdByTask = { createdBySession: { kind: 'session' as const, sessionId: 'idle', title: 'idle' } };
const worker = (id: string, lead: string) => task(id, { orcaRole: 'worker', orcaLeadSessionId: lead });

const TASKS = [
  task('running'),
  task('waiting'),
  task('failed'),
  task('unread'),
  task('silent'),
  task('idle'),
  task('followed', { inboxHandledAt: HANDLED_AT }),
  task('automation'),
  task('child', createdByTask),
  task('child-waiting', createdByTask),
  task('snoozed', { snoozedUntil: TOMORROW, snoozedAt: HANDLED_AT }),
  task('archived', { status: 'archived', archivedAt: HANDLED_AT }),
  task('chat', { source: 'im', imInboxBound: true, inboxHandledAt: HANDLED_AT }),
  task('running-lead', { orcaRole: 'lead' }),
  worker('running-worker', 'running-lead'),
  task('waiting-lead', { orcaRole: 'lead' }),
  worker('waiting-worker', 'waiting-lead'),
  task('approval-lead', { orcaRole: 'lead' }),
  { ...worker('approval-worker', 'approval-lead'), orcaHasPendingQuestion: false },
  task('followed-lead', { orcaRole: 'lead', inboxHandledAt: HANDLED_AT }),
  worker('followed-worker', 'followed-lead'),
];

const LIVE = [
  { sessionId: 'running', isTurnRunning: true, activityPhase: 'running', activityAttention: false },
  { sessionId: 'waiting', isTurnRunning: true, activityPhase: 'needs-interaction', activityAttention: true },
  { sessionId: 'child-waiting', isTurnRunning: true, activityPhase: 'needs-interaction', activityAttention: true },
  { sessionId: 'failed', isTurnRunning: false, activityPhase: 'error', activityAttention: true },
  { sessionId: 'unread', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
  { sessionId: 'running-worker', isTurnRunning: true, activityPhase: 'running', activityAttention: false },
  { sessionId: 'waiting-worker', isTurnRunning: true, activityPhase: 'needs-interaction', activityAttention: true },
];

const automation = (patch: Partial<RemoteSessionScheduleInfo>): RemoteSessionScheduleInfo => ({
  scheduleId: 'schedule',
  scheduleName: 'Nightly check',
  unreadRunIds: [],
  unreadCount: 0,
  running: false,
  latestRunAt: 0,
  ...patch,
});
const AUTOMATIONS: ScheduleIndex = new Map([
  ['followed', automation({ hasActiveFollowUp: true })],
  ['followed-worker', automation({ hasActiveFollowUp: true })],
  ['automation', automation({ running: true })],
]);

const SECTIONS = {
  inbox: ['approval-lead', 'child', 'child-waiting', 'failed', 'idle', 'unread', 'waiting', 'waiting-lead'],
  working: ['automation', 'followed', 'followed-lead', 'running', 'running-lead'],
  snoozed: ['snoozed'],
  archived: ['archived', 'chat'],
};
const WITHOUT_TASK_CREATED = { ...SECTIONS, inbox: SECTIONS.inbox.filter(id => id !== 'child') };

const readAutomations = () => getHomeViewSession().read<ScheduleIndex>(HOME_SCHEDULE_INDEX_KEY, () => new Map());
const writeAutomations = (index: ScheduleIndex) => getHomeViewSession().write(HOME_SCHEDULE_INDEX_KEY, index);

function connect(tasks = TASKS, live = LIVE, automations = AUTOMATIONS) {
  remoteSessionStore.setOrcaWorkerActivityHost(MAC, true);
  remoteSessionStore.setDeviceSessions(MAC, 'Mac', tasks);
  remoteSessionStore.setActiveSessionSnapshots(MAC, { format: 'active-sessions-v2', sessions: live });
  writeAutomations(automations);
}

function disconnect() {
  remoteSessionStore.setOrcaWorkerActivityHost(MAC, false);
  remoteSessionStore.markDevicesOffline([MAC]);
  writeAutomations(invalidateRunningSessionScheduleEntries(readAutomations(), TASKS.map(({ id }) => id)));
}

async function reopenWithoutNetwork() {
  scheduleHomeListSnapshotPersist(USER, collectHomeListSnapshot);
  await flushHomeListSnapshotPersist();
  remoteSessionStore.clear();
  setMobileAuthOwner(null);
  setMobileAuthOwner(USER);
  expect(readAutomations().size).toBe(0);
  for (const device of await getCachedHomeListSnapshot(USER)) {
    remoteSessionStore.hydrateDeviceSessionsIfEmpty(
      device.deviceId, device.deviceName, device.sessions, new Map(Object.entries(device.inboxSignals ?? {})),
    );
    writeAutomations(restoreSessionScheduleIndexEntries(readAutomations(), device.scheduleIndex));
  }
}

function readInbox({ hideTaskCreated = false } = {}) {
  const sessions = remoteSessionStore.getHomeSessions();
  const automations = readAutomations();
  const offlineSignals = projectOrcaLeadInboxSignals(sessions, remoteSessionStore.getOfflineInboxSignals());
  const questions = projectOrcaQuestionRows(sessions, remoteSessionStore, undefined, true);
  const tasks = excludeOrcaWorkerSessions(sessions, questions.visibleWorkers);
  const isAutomationRunning = (id: string) => automations.get(id)?.running === true;
  const running = collectOrcaLeadsWithRunningWorkers(
    sessions, createOrcaWorkerRunningReader(remoteSessionStore, isAutomationRunning));
  for (const { id } of tasks) {
    if (remoteSessionStore.isSessionRunningOrStarting(id) || isAutomationRunning(id)) running.add(id);
  }
  const home = buildMobileHomePresentation({
    inboxMode: true,
    now: NOW,
    statusFilter: 'all',
    sessions: tasks,
    scheduleIndex: automations,
    pendingInteractionIndex: questions.pendingCounts,
    liveActivityIndex: new Map(tasks.flatMap(({ id }) => {
      const activity = remoteSessionStore.isSessionStarting(id) ? null : remoteSessionStore.getSessionLiveActivity(id);
      return activity ? [[id, activity] as const] : [];
    })),
  });
  const visible = applyHomeContentFilters(home, {
    hideTaskCreated,
    projects: 'all',
    vendor: 'all',
    lastActivity: 'all',
    wasWaitingBeforeOffline: id => offlineSignals.get(id)?.waiting === true,
  }, NOW);
  const sections = buildInboxHomeSections(
    visible,
    new Set(),
    collectInboxHomePriorityContext(
      mobileHomeSessionItems(home), running, createViewedPriorityHoldState(), offlineSignals),
    NOW,
    collectMobileOrcaLeadFollowingKeys(
      sessions,
      id => automations.get(id)?.hasActiveFollowUp === true,
      id => offlineSignals.get(id)?.following === true,
    ),
  );
  return Object.fromEntries(sections.map(({ key, data }) => [
    key.replace('inbox-', ''),
    data.flatMap(row => row.kind === 'session' ? [row.item.session.id] : []).sort(),
  ]));
}

function expectSectionsUnchanged() {
  expect(readInbox()).toEqual(SECTIONS);
  expect(readInbox({ hideTaskCreated: true })).toEqual(WITHOUT_TASK_CREATED);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  setMobileAuthOwner(USER);
  connect();
  remoteSessionStore.applySessionActivity(MAC, {
    sessionId: 'silent', phase: 'completed', attention: true, turnInboxPolicy: 'silent',
  });
  remoteSessionStore.applySessionActivity(MAC, {
    sessionId: 'approval-worker', phase: 'needs-interaction', interactionKind: 'permission', attention: false,
  });
  expectSectionsUnchanged();
});

afterEach(async () => {
  await clearAllMobileOfflineInboxIntents();
  await clearCachedHomeListSnapshot();
  remoteSessionStore.clear();
  setMobileAuthOwner(null);
  vi.useRealTimers();
});

it('moves a result to Working during an automatic follow-up, keeps it there offline and after reopening the app, then returns it', async () => {
  const report = (activity: object) => remoteSessionStore.applySessionActivity(MAC, {
    sessionId: 'idle', compactDetail: '', attention: false, ...activity,
  });
  const during = {
    ...SECTIONS,
    inbox: SECTIONS.inbox.filter(id => id !== 'idle'),
    working: [...SECTIONS.working, 'idle'].sort(),
  };
  report({ phase: 'running', autoRunStartedAtMs: NOW });
  expect(readInbox()).toEqual(during);
  disconnect();
  expect(readInbox()).toEqual(during);
  await reopenWithoutNetwork();
  expect(readInbox()).toEqual(during);

  connect();
  report({ phase: 'completed' });
  expect(readInbox().inbox).toContain('idle');
  expect(readInbox().working).not.toContain('idle');
});

it('keeps every task in its section while its computer is offline, however often it drops', () => {
  disconnect();
  expectSectionsUnchanged();
  expect(TASKS.filter(({ id }) => remoteSessionStore.isSessionRunning(id))).toEqual([]);

  remoteSessionStore.setDeviceSessions(MAC, 'Mac', TASKS);
  expectSectionsUnchanged();
  disconnect();
  expectSectionsUnchanged();
});

it('follows what the computer reports once it is back', () => {
  disconnect();
  connect(TASKS, [
    { sessionId: 'waiting', isTurnRunning: true, activityPhase: 'running', activityAttention: false },
    { sessionId: 'running', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
    { sessionId: 'waiting-worker', isTurnRunning: true, activityPhase: 'running', activityAttention: false },
  ], new Map());

  const { inbox, working } = readInbox();
  expect(working).toEqual(['waiting', 'waiting-lead']);
  expect(inbox).toEqual(expect.arrayContaining(['automation', 'followed', 'followed-lead', 'running', 'running-lead']));
});

it('does not wait again for an approval answered on this phone just before the computer drops', () => {
  const approval = { request: { kind: 'permission', requestId: 'approval' } };
  remoteSessionStore.setPendingInteractions('approval-worker', [approval], { deviceId: MAC });
  remoteSessionStore.dismissInteraction('approval-worker', 'approval');
  expect(readInbox().working).toContain('approval-lead');

  disconnect();
  expect(readInbox().working).toContain('approval-lead');
});

it('keeps every task in its section when the computer is back but its active tasks could not be read', () => {
  disconnect();
  remoteSessionStore.setDeviceSessions(MAC, 'Mac', TASKS);
  remoteSessionStore.setActiveSessionSnapshots(MAC, null);
  expectSectionsUnchanged();
  expect(remoteSessionStore.getOfflineInboxSignals().size).toBeGreaterThan(0);

  remoteSessionStore.setActiveSessionSnapshots(MAC, { format: 'active-sessions-v2', sessions: LIVE });
  expect(remoteSessionStore.getOfflineInboxSignals().size).toBe(0);
});

describe('a lead whose worker runs on another computer', () => {
  const remoteWorker = task('remote-worker', {
    orcaHasPendingQuestion: false,
    orcaRemoteLead: {
      leadDeviceId: MAC, leadDeviceName: 'Mac', leadSessionId: 'followed-lead', leadTitle: 'Lead', workerLabel: 'developer',
    },
  });

  beforeEach(() => remoteSessionStore.setDeviceSessions(MINI, 'Mac mini', [remoteWorker]));

  it('forgets what the worker made it wait for once that computer answers after a reopen without a network', async () => {
    remoteSessionStore.applySessionActivity(MINI, {
      sessionId: 'remote-worker', phase: 'needs-interaction', interactionKind: 'ask_user_question', attention: false,
    });
    expect(readInbox().inbox).toContain('followed-lead');

    disconnect();
    remoteSessionStore.markDevicesOffline([MINI]);
    await reopenWithoutNetwork();
    expect(readInbox().inbox).toContain('followed-lead');

    remoteSessionStore.setDeviceSessions(MINI, 'Mac mini', [remoteWorker]);
    remoteSessionStore.setActiveSessionSnapshots(MINI, { format: 'active-sessions-v2', sessions: [] });
    expect(readInbox().working).toContain('followed-lead');
  });

  it('stops following once the worker\'s computer drops its automation after a reopen without a network', async () => {
    const followed = new Map(AUTOMATIONS);
    followed.delete('followed-worker');
    followed.set('remote-worker', automation({ hasActiveFollowUp: true }));
    writeAutomations(followed);
    expect(readInbox().working).toContain('followed-lead');

    disconnect();
    remoteSessionStore.markDevicesOffline([MINI]);
    await reopenWithoutNetwork();
    expect(readInbox().working).toContain('followed-lead');

    remoteSessionStore.setDeviceSessions(MINI, 'Mac mini', [remoteWorker]);
    writeAutomations(new Map([...readAutomations()].filter(([id]) => id !== 'remote-worker')));
    expect(readInbox().working).not.toContain('followed-lead');
  });

  it('keeps waiting for the worker until that computer is back', () => {
    remoteSessionStore.applySessionActivity(MINI, {
      sessionId: 'remote-worker', phase: 'needs-interaction', interactionKind: 'ask_user_question', attention: false,
    });
    expect(readInbox().inbox).toContain('followed-lead');

    remoteSessionStore.markDevicesOffline([MINI]);
    expect(readInbox().inbox).toContain('followed-lead');
    remoteSessionStore.setActiveSessionSnapshots(MINI, { format: 'active-sessions-v2', sessions: [] });
    expect(readInbox().working).toContain('followed-lead');
  });

  it('stops waiting once its own question is answered, even while that computer is offline', () => {
    const question = { request: { kind: 'ask_user_question', requestId: 'question' } };
    remoteSessionStore.setPendingInteractions('followed-lead', [question], { deviceId: MAC });
    remoteSessionStore.markDevicesOffline([MINI]);
    expect(readInbox().inbox).toContain('followed-lead');

    remoteSessionStore.dismissInteraction('followed-lead', 'question');
    expect(readInbox().working).toContain('followed-lead');
  });
});

it('still moves a task the user completes or snoozes while the computer is offline', async () => {
  disconnect();
  await queueMobileOfflineInboxComplete(USER, MAC, 'unread', task('unread'));
  await queueMobileOfflineInboxSnooze(USER, MAC, 'waiting', task('waiting'), TOMORROW);

  expect(readInbox()).toEqual({
    ...SECTIONS,
    inbox: ['approval-lead', 'child', 'child-waiting', 'failed', 'idle', 'waiting-lead'],
    snoozed: ['snoozed', 'waiting'],
    archived: ['archived', 'chat', 'unread'],
  });
});

it.each(['connected', 'offline'])('keeps sections and filters when reopened without a network after closing while %s', async (state) => {
  if (state === 'offline') disconnect();
  await reopenWithoutNetwork();
  expectSectionsUnchanged();
  await reopenWithoutNetwork();
  expectSectionsUnchanged();

  connect(TASKS, [], new Map());
  expect(readInbox().working).toEqual([]);
});

it('keeps an unread result in progress across an offline reopen while the next automatic run is due soon', async () => {
  const recent = new Date(NOW - 60_000).toISOString();
  const tasks = TASKS.map(row => row.id === 'unread' ? { ...row, userSendAt: recent, lastActivityAt: recent } : row);
  const automations = new Map(AUTOMATIONS);
  automations.set('unread', automation({
    hasActiveFollowUp: true,
    autoRuns: [{ scheduleId: 'follow-up', nextFireAt: NOW + 5 * 60_000 }],
  }));
  connect(tasks, LIVE, automations);
  expect(readInbox().working).toContain('unread');

  disconnect();
  expect(readInbox().working).toContain('unread');

  await reopenWithoutNetwork();
  expect(readInbox().working).toContain('unread');
});

describe('a message just sent from this phone', () => {
  const SENT_AT = new Date(NOW).toISOString();
  const sectionOf = (id: string) => Object.entries(readInbox()).find(([, ids]) => ids.includes(id))?.[0];

  function send(id: string, message: Partial<QueuedRemoteMessage> = {}) {
    let accept!: (projection: unknown) => void;
    let refuse!: (error: Error) => void;
    const invoke = vi.fn(() => new Promise((resolve, reject) => { accept = resolve; refuse = reject; }));
    const maker = createMobileMakerTransport({ deviceId: MAC, invoke: invoke as RemoteInvoke });
    const result = maker.input.enqueue(id, {
      ...buildQueuedTextMessage(task(id), 'Go on', new Date(NOW), `message-${id}`),
      ...message,
    });
    result.catch(() => undefined);
    return vi.waitFor(() => expect(invoke).toHaveBeenCalled()).then(() => ({ accept, refuse, result, maker }));
  }
  const noteSendOnComputer = (id: string) => remoteSessionStore.applySessionPatch(MAC, id, {
    userSendAt: SENT_AT, lastActivityAt: SENT_AT, updatedAt: SENT_AT,
  });

  it.each(['idle', 'unread', 'failed'])('keeps the %s task in Working until the computer reports the run', async (id) => {
    const { accept, result } = await send(id);
    expect(sectionOf(id)).toBe('working');
    noteSendOnComputer(id);
    expect(sectionOf(id)).toBe('working');
    accept({ sessionId: id, pendingQueue: [], queuePaused: false, error: null });
    await result;
    expect(sectionOf(id)).toBe('working');

    remoteSessionStore.applySessionActivity(MAC, { sessionId: id, phase: 'running', compactDetail: '', attention: false });
    expect(sectionOf(id)).toBe('working');
    remoteSessionStore.applySessionActivity(MAC, {
      sessionId: id, phase: 'completed', attention: true, completionToken: 'next-result',
    });
    expect(sectionOf(id)).toBe('inbox');
  });

  it.each(['idle', 'failed'])('puts the %s task back when the message cannot be sent', async (id) => {
    const { refuse, result } = await send(id);
    expect(sectionOf(id)).toBe('working');
    refuse(new Error('PRECONDITION_FAILED'));
    await expect(result).rejects.toThrow('PRECONDITION_FAILED');
    expect(sectionOf(id)).toBe('inbox');
  });

  it('keeps the task in Working when the reply is lost, since the computer may have accepted it', async () => {
    const { refuse, result } = await send('idle');
    refuse(new Error('INVOKE_TIMEOUT'));
    await expect(result).rejects.toThrow('INVOKE_TIMEOUT');
    expect(sectionOf('idle')).toBe('working');
    vi.advanceTimersByTime(SESSION_STARTING_TTL_MS);
    expect(sectionOf('idle')).toBe('inbox');
  });

  it('leaves the task in Pending when the computer holds it with an execution pause', async () => {
    const paused = await send('idle');
    paused.accept({
      sessionId: 'idle', pendingQueue: [], queuePaused: false, queueInteractionLocks: ['execution-pause'], error: null,
    });
    await paused.result;
    expect(sectionOf('idle')).toBe('inbox');
  });

  it('keeps a brand-new task in Working when the computer announces it before the first run', async () => {
    let accept!: (value: unknown) => void;
    const invoke = vi.fn(() => new Promise((resolve) => { accept = resolve; }));
    const maker = createMobileMakerTransport({ deviceId: MAC, invoke: invoke as RemoteInvoke });
    const created = task('brand-new', { userSendAt: SENT_AT, lastActivityAt: SENT_AT, createdAt: SENT_AT });
    const result = maker.createSessionAndEnqueue!({
      id: 'brand-new', agentKind: 'claude-code',
      firstMessage: buildQueuedTextMessage(created, 'Start', new Date(NOW), 'message-brand-new') as unknown as Record<string, unknown>,
    } as Parameters<NonNullable<typeof maker.createSessionAndEnqueue>>[0]);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    remoteSessionStore.upsertDeviceSession(MAC, 'Mac', created);
    expect(sectionOf('brand-new')).toBe('working');
    accept({ status: 'accepted', sessionId: 'brand-new', projection: { sessionId: 'brand-new', pendingQueue: [], accepted: true } });
    await result;
    expect(sectionOf('brand-new')).toBe('working');
  });

  it('keeps a task started with a goal in Working, and puts it back when the goal is refused', async () => {
    let settle!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
    const invoke = vi.fn(() => new Promise((resolve, reject) => { settle = { resolve, reject }; }));
    const maker = createMobileMakerTransport({ deviceId: MAC, invoke: invoke as RemoteInvoke });
    const refused = maker.goal.set({ sessionId: 'idle', objective: 'Ship it' });
    noteSendOnComputer('idle');
    expect(sectionOf('idle')).toBe('working');
    settle.reject(new Error('PRECONDITION_FAILED'));
    await expect(refused).rejects.toThrow('PRECONDITION_FAILED');
    expect(sectionOf('idle')).toBe('inbox');

    const accepted = maker.goal.set({ sessionId: 'idle', objective: 'Ship it' });
    settle.resolve({ ok: true });
    await accepted;
    expect(sectionOf('idle')).toBe('working');
  });

  it('leaves the task in Pending when the computer holds the message instead of running it', async () => {
    const paused = await send('idle');
    paused.accept({ sessionId: 'idle', pendingQueue: [], queuePaused: true, error: null });
    await paused.result;
    expect(sectionOf('idle')).toBe('inbox');

    await send('unread', { held: true });
    expect(sectionOf('unread')).toBe('inbox');
  });

  it('ignores replays and late reports of the previous turn but follows the new turn ending unseen', async () => {
    const previous = { sessionId: 'idle', phase: 'completed', attention: true, completionToken: 'previous-result' };
    remoteSessionStore.applySessionActivity(MAC, previous);
    await send('idle');
    remoteSessionStore.applySessionActivity(MAC, previous);
    remoteSessionStore.applySessionActivity(MAC, { sessionId: 'idle', phase: 'completed', attention: true });
    expect(sectionOf('idle')).toBe('working');

    remoteSessionStore.applySessionPatch(MAC, 'idle', { lastTurnEndedAt: NOW - 5_000 });
    expect(sectionOf('idle')).toBe('working');
    noteSendOnComputer('idle');
    remoteSessionStore.applySessionPatch(MAC, 'idle', { lastTurnEndedAt: NOW - 1_000 });
    expect(sectionOf('idle')).toBe('working');

    remoteSessionStore.applySessionPatch(MAC, 'idle', { lastTurnEndedAt: NOW + 1 });
    expect(sectionOf('idle')).toBe('inbox');
  });

  it('does not take a result seen before the send for the new run, even after the live activity was cleared', async () => {
    remoteSessionStore.applySessionActivity(MAC, {
      sessionId: 'idle', phase: 'completed', attention: true, completionToken: 'seen-before',
    });
    remoteSessionStore.applySessionActivity(MAC, { sessionId: 'idle', phase: 'idle', attention: false });
    await send('idle');
    remoteSessionStore.applySessionActivity(MAC, {
      sessionId: 'idle', phase: 'completed', attention: true, completionToken: 'seen-before',
    });
    expect(sectionOf('idle')).toBe('working');
  });

  it('returns to Pending when stopped, or when the run never starts', async () => {
    const { maker } = await send('idle');
    void maker.input.stop('idle').catch(() => undefined);
    expect(sectionOf('idle')).toBe('inbox');

    await send('idle');
    expect(sectionOf('idle')).toBe('working');
    vi.advanceTimersByTime(SESSION_STARTING_TTL_MS);
    expect(sectionOf('idle')).toBe('inbox');
  });

  it('stays in Working without showing a run when the computer drops before it starts', async () => {
    await send('idle');
    disconnect();
    expect(sectionOf('idle')).toBe('working');
    expect(remoteSessionStore.isSessionRunningOrStarting('idle')).toBe(false);
  });

  it('keeps an Orca Lead in Working on disconnect when its Worker only has a running schedule', () => {
    clearSessionScheduleIndexCache();
    const scheduleOnlyLead = task('sched-lead', { orcaRole: 'lead' });
    const scheduleOnlyWorker = worker('sched-worker', 'sched-lead');
    remoteSessionStore.setDeviceSessions(MAC, 'Mac', [...TASKS, scheduleOnlyLead, scheduleOnlyWorker]);
    const schedules: ScheduleIndex = new Map([
      ['sched-worker', automation({ running: true })],
    ]);
    getHomeViewSession().write(HOME_SCHEDULE_INDEX_KEY, schedules);

    const snapshot = collectHomeListSnapshot();
    expect(snapshot.inboxSignals?.get('sched-lead')?.running).toBe(true);

    disconnect();
    const projected = projectOrcaLeadInboxSignals(
      remoteSessionStore.getSessions(),
      remoteSessionStore.getOfflineInboxSignals(),
    );
    expect(projected.get('sched-lead')?.running).toBe(true);
  });

  it('ignores stale retained home scheduleIndex running state after a schedule event invalidates the device index', () => {
    clearSessionScheduleIndexCache();
    const scheduleOnlyLead = task('sched-lead-stale', { orcaRole: 'lead' });
    const scheduleOnlyWorker = worker('sched-worker-stale', 'sched-lead-stale');
    remoteSessionStore.setDeviceSessions(MAC, 'Mac', [...TASKS, scheduleOnlyLead, scheduleOnlyWorker]);
    getHomeViewSession().write(
      HOME_SCHEDULE_INDEX_KEY,
      new Map<string, RemoteSessionScheduleInfo>([['sched-worker-stale', automation({ running: true })]]),
    );

    noteScheduleEventInIndexCache(MAC, {
      invalidate: true,
      sessionId: 'sched-worker-stale',
      scheduleListChanged: false,
    });

    const snapshot = collectHomeListSnapshot();
    expect(snapshot.inboxSignals?.get('sched-lead-stale')?.running).not.toBe(true);

    disconnect();
    const projected = projectOrcaLeadInboxSignals(
      remoteSessionStore.getSessions(),
      remoteSessionStore.getOfflineInboxSignals(),
    );
    expect(projected.get('sched-lead-stale')?.running).not.toBe(true);
    clearSessionScheduleIndexCache();
  });

  it('preserves invalidation during pending refresh, keeps running across force reloads, and restores running on history refresh', async () => {
    clearSessionScheduleIndexCache();
    const lead = task('sched-lead-refresh', { orcaRole: 'lead' });
    const child = worker('sched-worker-refresh', 'sched-lead-refresh');
    remoteSessionStore.setDeviceSessions(MAC, 'Mac', [...TASKS, lead, child]);
    getHomeViewSession().write(
      HOME_SCHEDULE_INDEX_KEY,
      new Map<string, RemoteSessionScheduleInfo>([['sched-worker-refresh', automation({ running: true })]]),
    );

    let resolveForceA!: (v: Map<string, RemoteSessionScheduleInfo>) => void;
    const forcePending = loadSessionScheduleIndexThrottled(
      MAC,
      () => new Promise(resolve => { resolveForceA = resolve; }),
      { includeHistory: false },
    );
    const forceReload = loadSessionScheduleIndexThrottled(
      MAC,
      async () => new Map([['sched-worker-refresh', automation({ running: true })]]),
      { force: true, includeHistory: false },
    );
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-refresh')?.running).toBe(true);
    resolveForceA(new Map());
    await Promise.all([forcePending, forceReload]);

    noteScheduleEventInIndexCache(MAC, {
      invalidate: true,
      sessionId: 'sched-worker-refresh',
      scheduleListChanged: false,
    });
    let resolvePendingRefresh!: (v: Map<string, RemoteSessionScheduleInfo>) => void;
    const pendingRefresh = loadSessionScheduleIndexThrottled(
      MAC,
      () => new Promise(resolve => { resolvePendingRefresh = resolve; }),
      { includeHistory: false },
    );
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-refresh')?.running).not.toBe(true);

    await loadSessionScheduleIndexThrottled(
      MAC,
      async () => new Map([['sched-worker-refresh', automation({ running: true })]]),
      { includeHistory: true },
    );
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-refresh')?.running).toBe(true);

    resolvePendingRefresh(new Map([['sched-worker-refresh', automation({ running: true })]]));
    await pendingRefresh;
    clearSessionScheduleIndexCache();
  });

  it('keeps running state across read/all-read events and rejects older cross-cache schedule loads', async () => {
    clearSessionScheduleIndexCache();
    const lead = task('sched-lead-order', { orcaRole: 'lead' });
    const child = worker('sched-worker-order', 'sched-lead-order');
    remoteSessionStore.setDeviceSessions(MAC, 'Mac', [...TASKS, lead, child]);
    getHomeViewSession().write(
      HOME_SCHEDULE_INDEX_KEY,
      new Map<string, RemoteSessionScheduleInfo>([['sched-worker-order', automation({ running: true })]]),
    );

    remoteScheduleEventStore.apply(MAC, { type: 'read', scheduleId: 'sched-1' });
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-order')?.running).toBe(true);
    remoteScheduleEventStore.apply(MAC, { type: 'all-read' });
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-order')?.running).toBe(true);

    let resolveOlderHistory!: (v: Map<string, RemoteSessionScheduleInfo>) => void;
    const olderHistory = loadSessionScheduleIndexThrottled(
      MAC,
      () => new Promise(resolve => { resolveOlderHistory = resolve; }),
      { includeHistory: true, force: true },
    );
    await loadSessionScheduleIndexThrottled(
      MAC,
      async () => new Map([['sched-worker-order', automation({ running: false })]]),
      { includeHistory: false, force: true },
    );
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-order')?.running).not.toBe(true);

    resolveOlderHistory(new Map([['sched-worker-order', automation({ running: true })]]));
    await olderHistory;
    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-order')?.running).not.toBe(true);
    clearSessionScheduleIndexCache();
  });

  it('keeps a schedule-only Worker running across another schedule starting before the index refresh finishes', async () => {
    clearSessionScheduleIndexCache();
    const lead = task('sched-lead-fired', { orcaRole: 'lead' });
    const child = worker('sched-worker-fired', 'sched-lead-fired');
    remoteSessionStore.setDeviceSessions(MAC, 'Mac', [...TASKS, lead, child]);
    const running = new Map<string, RemoteSessionScheduleInfo>([['sched-worker-fired', automation({ running: true })]]);
    await loadSessionScheduleIndexThrottled(MAC, async () => running, { includeHistory: false, force: true });
    getHomeViewSession().write(HOME_SCHEDULE_INDEX_KEY, running);

    remoteScheduleEventStore.apply(MAC, { type: 'fired', scheduleId: 'sched-other', runId: 'run-other' });

    expect(collectHomeListSnapshot().inboxSignals?.get('sched-lead-fired')?.running).toBe(true);
    disconnect();
    const projected = projectOrcaLeadInboxSignals(
      remoteSessionStore.getSessions(),
      remoteSessionStore.getOfflineInboxSignals(),
    );
    expect(projected.get('sched-lead-fired')?.running).toBe(true);
    clearSessionScheduleIndexCache();
  });
});
