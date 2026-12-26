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
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { invalidateRunningSessionScheduleEntries, restoreSessionScheduleIndexEntries } from '@/session/scheduleIndex';
import type { RemoteSessionScheduleInfo } from '@/session/sessionList';
import { collectMobileOrcaLeadFollowingKeys } from '@/session/teammateWorkspaceTasks';
import type { RemoteSession } from '@/session/types';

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
    if (remoteSessionStore.isSessionRunning(id) || isAutomationRunning(id)) running.add(id);
  }
  const home = buildMobileHomePresentation({
    inboxMode: true,
    now: NOW,
    statusFilter: 'all',
    sessions: tasks,
    scheduleIndex: automations,
    pendingInteractionIndex: questions.pendingCounts,
    liveActivityIndex: new Map(tasks.flatMap(({ id }) => {
      const activity = remoteSessionStore.getSessionLiveActivity(id);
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
