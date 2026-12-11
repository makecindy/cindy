import { describe, expect, it } from 'vitest';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import {
  projectTaskInboxView,
  type TaskInboxRow,
} from '../taskInboxViewCore.js';

const NOW = Date.parse('2026-12-11T10:00:00.000Z');
const H1 = NOW - 3_600_000;
const H2 = NOW - 7_200_000;

function makeRow(id: string, overrides: Partial<TaskInboxRow> = {}): TaskInboxRow {
  return {
    id,
    title: `Task ${id}`,
    status: 'active',
    source: 'desktop',
    workspaceKind: 'code',
    workingDir: '/Users/dash/Code/Cindy',
    projectDir: '/Users/dash/Code/Cindy',
    remoteHostId: null,
    summary: null,
    listPreview: null,
    pinnedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    userSendAt: H2,
    lastActivityAt: H1,
    inboxHandledAt: null,
    activeTurnStartedAt: null,
    lastTurnEndedAt: H1,
    clearedAt: null,
    createdAt: H2,
    companionBotId: null,
    companionRole: null,
    companionName: null,
    terminalErrorAt: null,
    scheduleUnread: null,
    ...overrides,
  };
}

function idleActivity(sessionId: string, overrides: Partial<SessionActivitySnapshot> = {}): SessionActivitySnapshot {
  return {
    sessionId,
    phase: 'idle',
    currentTurnActive: false,
    startedAtMs: null,
    lastActivityAtMs: null,
    currentActionSummary: null,
    attention: false,
    workflow: null,
    turnGeneration: null,
    gracefulStopState: 'none',
    source: 'persisted',
    ...overrides,
  };
}

describe('projectTaskInboxView', () => {
  it('classifies following, projectMuted, turnInboxPolicy, scheduleUnread, canonical, and snoozed accurately', async () => {
    const rows: TaskInboxRow[] = [
      makeRow('waiting-task', { title: 'Waiting permission' }),
      makeRow('running-task', { title: 'Running build' }),
      makeRow('followed-handled', {
        title: 'PR follower handled',
        inboxHandledAt: H1 + 1000,
      }),
      makeRow('followed-unhandled', {
        title: 'PR follower new activity',
        inboxHandledAt: H2,
      }),
      makeRow('muted-default', {
        title: 'Muted project task',
        projectDir: '/Users/dash/Code/MutedRepo',
        workingDir: '/Users/dash/Code/MutedRepo',
      }),
      makeRow('muted-notify', {
        title: 'Muted project explicit notify',
        projectDir: '/Users/dash/Code/MutedRepo',
        workingDir: '/Users/dash/Code/MutedRepo',
      }),
      makeRow('schedule-error', {
        title: 'Failed schedule target',
        inboxHandledAt: H1 + 1000,
        scheduleUnread: 'error',
      }),
      makeRow('snoozed-future', {
        title: 'Snoozed until tomorrow',
        snoozedAt: H1,
        snoozedUntil: NOW + 86_400_000,
      }),
      makeRow('canonical-unread', {
        source: 'bot',
        companionBotId: 'bot-1',
        companionRole: 'canonical',
        companionName: 'Cindy',
        title: 'Cindy',
      }),
      makeRow('teammate-routine', {
        source: 'bot',
        companionBotId: 'bot-1',
        companionRole: 'routine',
        companionName: 'Cindy',
        title: 'Routine check',
      }),
    ];

    const activities = new Map<string, SessionActivitySnapshot>([
      ['waiting-task', idleActivity('waiting-task', { phase: 'waiting_interaction', attention: true, currentActionSummary: '等待批准' })],
      ['running-task', idleActivity('running-task', { phase: 'running', currentTurnActive: true, currentActionSummary: '运行测试' })],
      ['muted-notify', idleActivity('muted-notify', { turnInboxPolicy: 'notify' })],
      ['canonical-unread', idleActivity('canonical-unread', { phase: 'completed', attention: true })],
    ]);

    const res = await projectTaskInboxView(
      rows,
      { view: 'all', currentSessionId: 'running-task' },
      {
        now: () => NOW,
        readActivity: async (id) => activities.get(id) ?? idleActivity(id),
        followingSessionIds: new Set(['followed-handled', 'followed-unhandled']),
        isProjectMuted: (row) => row.projectDir === '/Users/dash/Code/MutedRepo',
        queuedCounts: { 'running-task': 2 },
      },
    );

    const byId = new Map(res.tasks.map((t) => [t.id, t]));
    expect(byId.get('waiting-task')).toMatchObject({ section: 'inbox', waiting: true, attention: true, action: '等待批准' });
    expect(byId.get('running-task')).toMatchObject({ section: 'working', phase: 'running', queuedCount: 2, isCurrent: true });
    expect(byId.get('followed-handled')).toMatchObject({ section: 'working', following: true });
    expect(byId.get('followed-unhandled')).toMatchObject({ section: 'inbox', following: true });
    expect(byId.get('muted-default')?.section).toBeNull();
    expect(byId.get('muted-notify')?.section).toBe('inbox');
    expect(byId.get('schedule-error')).toMatchObject({ section: 'inbox', errored: true, attention: true });
    expect(byId.get('snoozed-future')).toMatchObject({
      section: 'snoozed',
      snoozedUntil: new Date(NOW + 86_400_000).toISOString(),
    });
    expect(byId.get('canonical-unread')).toMatchObject({
      kind: 'companion',
      section: 'inbox',
      unread: true,
      companion: { id: 'bot-1', role: 'canonical', name: 'Cindy' },
    });
    expect(byId.get('teammate-routine')?.section).toBeNull();

    expect(res.counts).toEqual({
      inbox: 5,
      working: 2,
      needsAttention: 3,
      snoozed: 1,
    });
    const topIds = res.tasks.slice(0, 4).map((t) => t.id);
    expect(topIds.slice(0, 2).sort()).toEqual(['schedule-error', 'waiting-task']);
    expect(topIds.slice(2)).toEqual(['canonical-unread', 'running-task']);
  });

  it('keeps a quiet in-flight turn working and excludes a settled silent turn', async () => {
    const res = await projectTaskInboxView(
      [makeRow('quiet-in-flight'), makeRow('silent-turn')],
      { view: 'all' },
      {
        now: () => NOW,
        readActivity: async (id) => idleActivity(id, id === 'quiet-in-flight'
          ? { inflightSilenced: true }
          : { phase: 'completed', turnInboxPolicy: 'silent' }),
      },
    );
    const sections = new Map(res.tasks.map((task) => [task.id, task.section]));
    expect(sections.get('quiet-in-flight')).toBe('working');
    expect(sections.get('silent-turn')).toBeNull();
    expect(res.counts).toMatchObject({ inbox: 0, working: 1 });
  });

  it('surfaces a teammate routine in inbox when filtered by teammateId', async () => {
    const routine = makeRow('teammate-routine', {
      source: 'bot',
      companionBotId: 'bot-1',
      companionRole: 'routine',
      companionName: 'Cindy',
      title: '每日巡检',
    });
    const res = await projectTaskInboxView(
      [routine],
      { view: 'inbox', teammateId: 'bot-1' },
      {
        now: () => NOW,
        readActivity: async (id) => idleActivity(id),
      },
    );
    expect(res.counts.inbox).toBe(1);
    expect(res.tasks).toHaveLength(1);
    expect(res.tasks[0]).toMatchObject({ id: 'teammate-routine', section: 'inbox' });
  });

  it('supports CJK substring query and recentInView fallback when query misses', async () => {
    const rows = [
      makeRow('a', { title: '修复飞书收件箱工具' }),
      makeRow('b', { title: '发布新版客户端' }),
    ];
    const hit = await projectTaskInboxView(
      rows,
      { view: 'inbox', query: '收件箱' },
      { now: () => NOW, readActivity: async (id) => idleActivity(id) },
    );
    expect(hit.totalMatching).toBe(1);
    expect(hit.tasks.map((t) => t.id)).toEqual(['a']);
    expect(hit.queryMatched).toBeUndefined();

    const miss = await projectTaskInboxView(
      rows,
      { view: 'inbox', query: '不存在的关键词' },
      { now: () => NOW, readActivity: async (id) => idleActivity(id) },
    );
    expect(miss.totalMatching).toBe(0);
    expect(miss.tasks).toEqual([]);
    expect(miss.queryMatched).toBe(false);
    expect(miss.recentInView?.map((t) => t.id)).toEqual(['a', 'b']);
  });
});
