import { describe, expect, it } from 'vitest';
import {
  classifyPartnerTaskItem,
  classifyPartnerTaskList,
  partnerSessionIdentityKey,
  type PartnerTaskSessionLike,
  type PartnerTaskSignals,
} from '../partnerWorkspaceTasks';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const BOT_DIR = '/Users/alice/.config/Cindy/owners/u1/bots/bot-1/workspace';
const USER_PROJECT = '/Users/alice/projects/app';

function makeSignals(overrides: Partial<PartnerTaskSignals> = {}): PartnerTaskSignals {
  return {
    hasPendingInteraction: false,
    hasError: false,
    isRunning: false,
    hasUnreadCompletion: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<PartnerTaskSessionLike> = {}): PartnerTaskSessionLike {
  return {
    id: 's1',
    status: 'active',
    deviceLinkDeviceId: 'mac-a',
    workingDir: BOT_DIR,
    projectDir: BOT_DIR,
    lastActivityAt: '2026-12-06T11:50:00Z',
    ...overrides,
  };
}

describe('partnerWorkspaceTasks', () => {
  it('identifies completions by producer, task and completed turn rather than metadata updates', () => {
    const input = (device: string, endedAt: number, activityAtMs: number) => ({
      session: makeSession({ id: 'same-task', deviceLinkDeviceId: device, lastTurnEndedAt: endedAt, workingDir: USER_PROJECT, projectDir: USER_PROJECT }),
      signals: makeSignals({ hasUnreadCompletion: true }), activityAtMs,
    });
    const fast = classifyPartnerTaskList([input('fast', 10_000, 12_000)], NOW).unreadDoneKeys;
    expect(classifyPartnerTaskList([input('fast', 10_000, 14_000)], NOW).unreadDoneKeys).toEqual(fast);
    expect(classifyPartnerTaskList([input('slow', 500, 500)], NOW).unreadDoneKeys).not.toEqual(fast);
    expect(classifyPartnerTaskList([input('fast', 11_000, 14_000)], NOW).unreadDoneKeys).not.toEqual(fast);
  });
  it('aligns buckets 1:1 with Inbox (inbox / working / snoozed / archived) and keeps sidebarTasks strictly to inbox + working', () => {
    const awaitingAndError = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-both', interruptedTurnStartedAt: NOW - 1000 }),
        signals: makeSignals({ hasPendingInteraction: true, hasError: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(awaitingAndError).toMatchObject({ status: 'awaiting', bucket: 'inbox', isSidebarTask: true });

    const autoContinue = classifyPartnerTaskItem(
      {
        session: makeSession({
          id: 's-auto',
          interruptedTurnStartedAt: NOW - 1000,
          autoContinuePending: true,
        }),
        signals: makeSignals(),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(autoContinue).toMatchObject({ status: 'running', bucket: 'working', isSidebarTask: true });

    const unhandledProjectTask = classifyPartnerTaskItem(
      {
        session: makeSession({
          id: 's-proj-pending',
          projectDir: USER_PROJECT,
          workingDir: USER_PROJECT,
        }),
        signals: makeSignals({ hasUnreadCompletion: true }),
        activityAtMs: NOW - 500,
      },
      NOW,
    );
    expect(unhandledProjectTask).toMatchObject({ bucket: 'inbox', status: 'pending', unreadDone: true, isSidebarTask: true });

    const collaboration = makeSession({ id: 's-own-idle', source: 'desktop', lastTurnEndedAt: NOW - 1000 });
    const entry = { session: collaboration, activityAtMs: NOW - 1000 };
    for (const [signals, bucket] of [
      [makeSignals({ isRunning: true }), 'working'],
      [makeSignals({ hasUnreadCompletion: true }), 'inbox'],
      [makeSignals(), 'inbox'],
    ] as const) {
      const summary = classifyPartnerTaskList([{ ...entry, signals }], NOW);
      expect(summary[bucket].map((item) => item.session.id)).toEqual([collaboration.id]);
      expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual([collaboration.id]);
      expect(summary.archived).toHaveLength(0);
    }
  });

  it('places archived and snoozed tasks in their exact Inbox buckets and excludes them from sidebarTasks', () => {
    const summary = classifyPartnerTaskList(
      [
        {
          session: makeSession({
            id: 's-archived-err',
            status: 'archived',
            archivedAt: '2026-12-06T11:55:00Z',
            interruptedTurnStartedAt: NOW - 5000,
          }),
          signals: makeSignals({ hasError: true, hasUnreadCompletion: true }),
          activityAtMs: NOW - 1000,
        },
        {
          session: makeSession({
            id: 's-snoozed-wait',
            snoozedUntil: '2026-12-07T00:00:00Z',
            snoozedAt: '2026-12-06T11:00:00Z',
          }),
          signals: makeSignals({ hasPendingInteraction: true, hasUnreadCompletion: true }),
          activityAtMs: NOW - 500,
        },
        {
          session: makeSession({ id: 's-active-wait', orcaHasPendingQuestion: true }),
          signals: makeSignals(),
          activityAtMs: NOW,
        },
      ],
      NOW,
    );

    expect(summary.inbox.map((item) => item.session.id)).toEqual(['s-active-wait']);
    expect(summary.snoozed.map((item) => item.session.id)).toEqual(['s-snoozed-wait']);
    expect(summary.archived.map((item) => item.session.id)).toEqual(['s-archived-err']);
    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual(['s-active-wait']);
    expect(summary.awaitingCount).toBe(1);
    expect(summary.errorCount).toBe(0);
    expect(summary.unreadDoneCount).toBe(0);
    expect(summary.unreadDoneKeys).toEqual([]);
  });

  it('does not file muted, silent, background or handled pinned tasks as archived', () => {
    const summary = classifyPartnerTaskList([
      { session: makeSession({ id: 's-muted' }), signals: makeSignals({ projectMuted: true }), activityAtMs: NOW },
      { session: makeSession({ id: 's-silent' }), signals: makeSignals({ turnInboxPolicy: 'silent' }), activityAtMs: NOW },
      { session: makeSession({ id: 's-scheduler', source: 'scheduler' }), signals: makeSignals(), activityAtMs: NOW },
      { session: makeSession({ id: 's-channel', source: 'bot', companion: { role: 'channel' } }), signals: makeSignals(), activityAtMs: NOW },
      { session: makeSession({ id: 's-pin', pinnedAt: '2026-12-06T11:45:00Z', inboxHandledAt: '2026-12-06T11:55:00Z' }), signals: makeSignals(), activityAtMs: NOW },
    ], NOW);
    expect(summary.allTasks.map(({ session, bucket, status }) => [session.id, bucket, status])).toEqual([
      ['s-muted', null, null],
      ['s-silent', null, null],
      ['s-scheduler', null, null],
      ['s-channel', null, null],
      ['s-pin', null, null],
    ]);
    expect(summary.archived).toEqual([]);
    expect(summary.sidebarTasks).toEqual([]);
  });

  it('keeps quiet automation runs in Working like the main Inbox', () => {
    const quietWorking = classifyPartnerTaskItem(
      {
        session: makeSession({ id: 's-quiet', projectDir: USER_PROJECT, workingDir: USER_PROJECT }),
        signals: makeSignals({ quietRun: true }),
        activityAtMs: NOW,
      },
      NOW,
    );
    expect(quietWorking).toMatchObject({ inboxSection: 'working', bucket: 'working', isSidebarTask: true });
  });

  it('truncates only archived history when historyLimit is set and keeps all live inbox/working/snoozed tasks', () => {
    const entries = [
      { session: makeSession({ id: 's-old-1', status: 'archived' }), signals: makeSignals(), activityAtMs: NOW - 3000 },
      { session: makeSession({ id: 's-old-2', status: 'archived' }), signals: makeSignals(), activityAtMs: NOW - 2000 },
      {
        session: makeSession({ id: 's-proj-unread', projectDir: USER_PROJECT, workingDir: USER_PROJECT }),
        signals: makeSignals({ hasUnreadCompletion: true }),
        activityAtMs: NOW - 4000,
      },
    ];
    const summary = classifyPartnerTaskList(entries, NOW, { historyLimit: 1 });
    expect(summary.inbox.map((item) => item.session.id)).toEqual(['s-proj-unread']);
    expect(summary.archived.map((item) => item.session.id)).toEqual(['s-old-2']);
    expect(summary.unreadDoneCount).toBe(1);
    expect(summary.unreadDoneKeys).toEqual([JSON.stringify(['mac-a', 's-proj-unread', NOW - 4000])]);
    expect(partnerSessionIdentityKey({ id: 's1', deviceLinkDeviceId: 'mac-a' })).toBe('mac-a:s1');
    expect(partnerSessionIdentityKey({ id: 's1' })).toBe(':s1');
  });

  it('orders sidebarTasks by priority (awaiting/error, running, unread done, then idle recency)', () => {
    const summary = classifyPartnerTaskList(
      [
        { session: makeSession({ id: 'idle-newest' }), signals: makeSignals(), activityAtMs: NOW },
        { session: makeSession({ id: 'unread-old' }), signals: makeSignals({ hasUnreadCompletion: true }), activityAtMs: NOW - 5000 },
        { session: makeSession({ id: 'running-old' }), signals: makeSignals({ isRunning: true }), activityAtMs: NOW - 8000 },
        { session: makeSession({ id: 'error-oldest' }), signals: makeSignals({ hasError: true }), activityAtMs: NOW - 10000 },
        { session: makeSession({ id: 'awaiting-newer' }), signals: makeSignals({ hasPendingInteraction: true }), activityAtMs: NOW - 9000 },
      ],
      NOW,
    );
    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual([
      'awaiting-newer',
      'error-oldest',
      'running-old',
      'unread-old',
      'idle-newest',
    ]);
  });

  it('collects active channel sessions in channelTasks and keeps pinned channel sessions in sidebarTasks when idle', () => {
    const summary = classifyPartnerTaskList(
      [
        {
          session: makeSession({
            id: 'feishu-idle',
            source: 'bot',
            companion: { id: 'cindy', role: 'channel', channel: 'feishu' },
          }),
          signals: makeSignals(),
          activityAtMs: NOW - 1000,
        },
        {
          session: makeSession({
            id: 'feishu-pinned',
            source: 'bot',
            pinnedAt: '2026-12-06T11:30:00Z',
            companion: { id: 'cindy', role: 'channel', channel: 'feishu' },
          }),
          signals: makeSignals(),
          activityAtMs: NOW - 3000,
        },
        {
          session: makeSession({
            id: 'feishu-running',
            source: 'bot',
            companion: { id: 'cindy', role: 'channel', channel: 'feishu' },
          }),
          signals: makeSignals({ isRunning: true }),
          activityAtMs: NOW - 2000,
        },
        {
          session: makeSession({
            id: 'feishu-archived',
            status: 'archived',
            source: 'bot',
            companion: { id: 'cindy', role: 'channel', channel: 'feishu' },
          }),
          signals: makeSignals(),
          activityAtMs: NOW,
        },
      ],
      NOW,
    );

    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual([
      'feishu-running',
      'feishu-pinned',
    ]);
    expect(summary.channelTasks.map((item) => [item.session.id, item.bucket])).toEqual([
      ['feishu-idle', null],
      ['feishu-running', 'working'],
      ['feishu-pinned', 'inbox'],
    ]);
  });
});
