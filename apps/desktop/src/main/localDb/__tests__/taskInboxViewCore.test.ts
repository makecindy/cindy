import * as groupStore from '../../scheduler-host/cindyGroupDeliveryStore';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import * as schema from '../schema.js';
import {
  projectTaskInboxView,
  readTaskInboxViewFromDb,
  resolveCallerTaskOwnerFromDb,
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
  it('uses one group delivery snapshot for a page and keeps a typed sentinel visible', async () => {
    const delivery = vi.spyOn(groupStore, 'readGroupRunDeliveries').mockReturnValue(id =>
      id.startsWith('quiet-') ? { text: 'SILENT' } : undefined);
    try {
      const rows = [
        makeRow('group-a', { listPreview: 'NO_REPLY', scheduledPreviewRun: 'quiet-a' }),
        makeRow('group-b', { listPreview: 'NO_REPLY', scheduledPreviewRun: 'quiet-b' }),
        makeRow('typed', { listPreview: 'NO_REPLY' }),
      ];
      const deps = { now: () => NOW, readActivity: async (id: string) => idleActivity(id) };
      const page = await projectTaskInboxView(rows, { view: 'all' }, deps);
      expect(page.tasks.map(task => [task.id, task.preview]).sort())
        .toEqual([['group-a', undefined], ['group-b', undefined], ['typed', 'NO_REPLY']]);
      expect(delivery).toHaveBeenCalledTimes(1);
      await projectTaskInboxView([rows[2]], { view: 'all' }, deps);
      expect(delivery).toHaveBeenCalledTimes(1);
    } finally {
      delivery.mockRestore();
    }
  });

  it('uses the latest live or saved activity for both time filters and task ordering', async () => {
    const rows = [
      makeRow('live'),
      makeRow('saved', { lastActivityAt: NOW - 2 * 60_000 }),
      makeRow('quiet'),
    ];
    const deps = {
      now: () => NOW,
      readActivity: async (id: string) => idleActivity(id, {
        source: 'live',
        phase: 'running',
        currentTurnActive: true,
        lastActivityAtMs: id === 'live' ? NOW - 60_000 : H2,
      }),
    };
    const recent = await projectTaskInboxView(rows, { view: 'all', activeWithinMinutes: 5 }, deps);
    expect(recent.tasks.map(({ id, idleMinutes }) => [id, idleMinutes])).toEqual([
      ['live', 1], ['saved', 2],
    ]);
    expect(recent.tasks[0]?.lastActivityAt).toBe(new Date(NOW - 60_000).toISOString());
    const idle = await projectTaskInboxView(rows, { view: 'all', idleAtLeastMinutes: 30 }, deps);
    expect(idle.tasks.map((task) => task.id)).toEqual(['quiet']);
  });

  it('counts handled IM tasks alongside archived tasks until the conversation resumes', async () => {
    const handled = {
      ...makeRow('im', { source: 'feishu', inboxHandledAt: H1 }),
      imBotContextId: 'app', imUserId: 'user',
    };
    const archived = makeRow('archived', { status: 'archived', archivedAt: NOW - 1000 });
    const deps = { now: () => NOW, readActivity: async (id: string) => idleActivity(id), archivedCount: 1 };
    const all = await projectTaskInboxView([handled], { view: 'all' }, deps);
    expect(all).toMatchObject({ counts: { archived: 2, inbox: 0 }, tasks: [] });
    const done = await projectTaskInboxView([handled, archived], { view: 'archived' }, deps);
    expect(done.counts.archived).toBe(2);
    expect(done.tasks.map(task => task.id)).toEqual(['archived', 'im']);
    expect(done.tasks[1]).not.toHaveProperty('archived');
    const running = await projectTaskInboxView([handled], { view: 'working', activeWithinMinutes: 5 }, {
      ...deps,
      readActivity: async (id: string) => idleActivity(id, {
        source: 'live', phase: 'running', currentTurnActive: true, lastActivityAtMs: NOW - 60_000,
      }),
    });
    expect(running).toMatchObject({
      counts: { archived: 1, working: 1 },
      tasks: [{ id: 'im', section: 'working', idleMinutes: 1 }],
    });
    const resumed = await projectTaskInboxView([{ ...handled, lastActivityAt: NOW }], { view: 'inbox' }, deps);
    expect(resumed).toMatchObject({ counts: { archived: 1, inbox: 1 }, tasks: [{ id: 'im' }] });
  });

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

  it('keeps a quiet in-flight turn working and preserves only prior deliveries on silent completion', async () => {
    const res = await projectTaskInboxView(
      [
        makeRow('quiet-in-flight'),
        makeRow('silent-turn', { userSendAt: null, lastActivityAt: null }),
        makeRow('silent-after-delivery', { lastTurnEndedAt: NOW }),
      ],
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
    expect(sections.get('silent-after-delivery')).toBe('inbox');
    expect(res.counts).toMatchObject({ inbox: 1, working: 1 });
  });

  it('keeps a settled silent turn out of Pending from the persisted policy after live activity is lost', async () => {
    const res = await projectTaskInboxView(
      [
        makeRow('silent-after-restart', { lastTurnInboxPolicy: 'silent', userSendAt: null, lastActivityAt: null }),
        makeRow('delivery-after-restart', { lastTurnInboxPolicy: 'silent', lastTurnEndedAt: NOW }),
        makeRow('silent-then-notify', { lastTurnInboxPolicy: 'silent', userSendAt: null, lastActivityAt: null }),
        makeRow('ordinary', { lastTurnInboxPolicy: null }),
      ],
      { view: 'all' },
      {
        now: () => NOW,
        readActivity: async (id) => idleActivity(id, id === 'silent-then-notify'
          ? { phase: 'completed', attention: true, turnInboxPolicy: 'notify' }
          : {}),
      },
    );
    const sections = new Map(res.tasks.map((task) => [task.id, task.section]));
    expect(sections.get('silent-after-restart')).toBeNull();
    expect(sections.get('delivery-after-restart')).toBe('inbox');
    expect(sections.get('silent-then-notify')).toBe('inbox');
    expect(sections.get('ordinary')).toBe('inbox');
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

  it('distinguishes permission vs answer waitingKind, redacts shared previews, and supports idle/phase/cursor filters', async () => {
    const idle3h = NOW - 180 * 60_000;
    const idle8h = NOW - 480 * 60_000;
    const rows: TaskInboxRow[] = [
      makeRow('perm', { title: 'Approve bash', lastActivityAt: NOW - 10 * 60_000, lastTurnEndedAt: NOW - 10 * 60_000 }),
      makeRow('ask', { title: 'Answer question', lastActivityAt: NOW - 20 * 60_000, lastTurnEndedAt: NOW - 20 * 60_000 }),
      makeRow('shared-task', { source: 'shared', title: 'Colleague task', listPreview: 'Private text', userSendAt: idle3h, lastActivityAt: idle3h, lastTurnEndedAt: idle3h, createdAt: idle3h }),
      makeRow('stuck-task', { title: 'Stuck for 3h', userSendAt: idle3h, lastActivityAt: idle3h, lastTurnEndedAt: idle3h, createdAt: idle3h }),
      makeRow('stale-error', { title: 'Stale 8h error', userSendAt: idle8h, lastActivityAt: idle8h, lastTurnEndedAt: idle8h, createdAt: idle8h, terminalErrorAt: idle8h }),
    ];
    const activities = new Map<string, SessionActivitySnapshot>([
      ['perm', idleActivity('perm', { phase: 'needs-interaction', interactionKind: 'permission', attention: true, currentActionSummary: '等待权限确认' })],
      ['ask', idleActivity('ask', { phase: 'needs-interaction', interactionKind: 'ask_user_question', attention: true, currentActionSummary: '等待用户回答' })],
      ['shared-task', idleActivity('shared-task', { phase: 'running', currentTurnActive: true, currentActionSummary: 'Secret step' })],
      ['stale-error', idleActivity('stale-error', { phase: 'error', source: 'persisted', attention: true, lastActivityAtMs: NOW - 480 * 60_000 })],
    ]);

    const permOnly = await projectTaskInboxView(
      rows,
      { view: 'all', phase: 'waiting-permission' },
      { now: () => NOW, readActivity: async (id) => activities.get(id) ?? idleActivity(id) },
    );
    expect(permOnly.tasks.map((t) => ({ id: t.id, waitingKind: t.waitingKind }))).toEqual([
      { id: 'perm', waitingKind: 'permission' },
    ]);

    const answerOnly = await projectTaskInboxView(
      rows,
      { view: 'all', phase: 'waiting-answer' },
      { now: () => NOW, readActivity: async (id) => activities.get(id) ?? idleActivity(id) },
    );
    expect(answerOnly.tasks.map((t) => ({ id: t.id, waitingKind: t.waitingKind }))).toEqual([
      { id: 'ask', waitingKind: 'answer' },
    ]);

    const longIdlePage1 = await projectTaskInboxView(
      rows,
      { view: 'all', idleAtLeastMinutes: 120, limit: 2 },
      { now: () => NOW, readActivity: async (id) => activities.get(id) ?? idleActivity(id) },
    );
    expect(longIdlePage1.totalMatching).toBe(3);
    expect(longIdlePage1.hasMore).toBe(true);
    expect(longIdlePage1.nextCursor).toBeTruthy();
    const sharedItem = longIdlePage1.tasks.find((t) => t.id === 'shared-task');
    expect(sharedItem?.preview).toBeUndefined();
    expect(sharedItem?.action).toBeUndefined();

    const longIdlePage2 = await projectTaskInboxView(
      rows,
      { view: 'all', idleAtLeastMinutes: 120, limit: 2, cursor: longIdlePage1.nextCursor! },
      { now: () => NOW, readActivity: async (id) => activities.get(id) ?? idleActivity(id) },
    );
    expect(longIdlePage2.tasks).toHaveLength(1);
    expect(longIdlePage2.hasMore).toBeUndefined();
    expect(longIdlePage2.tasks[0]).toMatchObject({ id: 'stale-error', phase: 'idle', attention: false });
  });
});

describe('readTaskInboxViewFromDb teammate ownership and archived view', () => {
  let raw: Database.Database | null = null;
  let tempDir: string | null = null;

  afterEach(async () => {
    raw?.close();
    raw = null;
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it('includes dispatched, delegated, responsibility, channel, routine, cross-device, and archived tasks for a teammate', async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-inbox-core-'));
    const botDir = path.join(tempDir, 'bots', 'bot-cindy');
    await fs.mkdir(botDir, { recursive: true });
    await fs.writeFile(
      path.join(botDir, 'task-responsibility.v1.json'),
      JSON.stringify({
        version: 1,
        tasks: {
          'resp-1': { responsible: true, created: true, updatedAt: new Date(NOW).toISOString() },
          'user-other': { responsible: true, updatedAt: new Date(NOW).toISOString() },
        },
      }),
      'utf8',
    );

    raw = new Database(':memory:');
    for (const table of [
      schema.sessions,
      schema.messages,
      schema.botProfiles,
      schema.botProfileVersions,
      schema.botSessionLinks,
      schema.botDelegations,
      schema.schedules,
      schema.scheduleRuns,
      schema.scheduleSessionLatestRuns,
      schema.orcaTeams,
      schema.orcaWorkers,
    ]) {
      raw.exec(
        `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
          .map((column) => `"${column.name}" ${column.getSQLType()}`)
          .join(',')})`,
      );
    }

    raw
      .prepare(`INSERT INTO bot_profiles (id, display_name, status, hidden_at, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('bot-cindy', 'Cindy', 'active', null, 1, NOW, NOW);
    raw
      .prepare(`INSERT INTO bot_profile_versions (id, bot_id, version, identity_source, capabilities_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run('v1', 'bot-cindy', 1, '', JSON.stringify({ templateId: 'cindy' }), NOW);

    const insertSession = raw.prepare(`
      INSERT INTO sessions (
        id, title, status, source, workspace_kind, working_dir, project_dir, archived_at,
        user_send_at, last_activity_at, created_at, updated_at, created_by_session, side_chat_promoted
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    const originLocal = JSON.stringify({ kind: 'session', sessionId: 'cindy-main', botId: 'bot-cindy' });
    const originRemote = JSON.stringify({ kind: 'session', sessionId: 'mac-2::other-main', botId: 'bot-cindy', deviceId: 'mac-2' });

    insertSession.run('cindy-main', 'Cindy', 'active', 'bot', 'dialogue', null, null, null, H1, H1, H2, H1, null);
    insertSession.run('dispatched-1', 'Dispatched repo task', 'active', 'desktop', 'project', '/repo/app', '/repo/app', null, H1, H1, H2, H1, originLocal);
    insertSession.run('cross-device-1', 'Remote dispatched task', 'active', 'desktop', 'project', '/repo/app', '/repo/app', null, H1, H1, H2, H1, originRemote);
    insertSession.run('resp-1', 'Responsibility task', 'active', 'desktop', 'project', '/repo/web', '/repo/web', null, H1, H1, H2, H1, null);
    insertSession.run('delegated-1', 'Delegated child task', 'active', 'desktop', 'project', '/repo/api', '/repo/api', null, H1, H1, H2, H1, null);
    insertSession.run('channel-1', 'Feishu channel', 'active', 'bot', 'dialogue', null, null, null, H1, H1, H2, H1, null);
    insertSession.run('archived-1', 'Done task', 'archived', 'desktop', 'project', '/repo/app', '/repo/app', NOW - 5_000, H2, H2, H2, H2, originLocal);
    insertSession.run('user-other', 'User own task', 'active', 'desktop', 'project', '/repo/other', '/repo/other', null, H1, H1, H2, H1,
      JSON.stringify({ kind: 'session', sessionId: 'cindy-main' }));
    insertSession.run('collab-1', 'Collaboration', 'active', 'desktop', 'dialogue', null, null, null, H1, H1, H2, H1, null);
    insertSession.run('remote-worker-active', 'Remote Worker entity', 'active', 'desktop', 'project', '/repo/app', '/repo/app', null, H1, H1, H2, H1, originLocal);
    insertSession.run('remote-worker-archived', 'Archived remote Worker entity', 'archived', 'desktop', 'project', '/repo/app', '/repo/app', H1, H1, H1, H2, H1, originLocal);
    raw.prepare('UPDATE sessions SET orca_remote_lead = ? WHERE id IN (?, ?)').run(
      JSON.stringify({ leadDeviceId: 'exec-peer', leadSessionId: 'lead', workerLabel: 'developer' }),
      'remote-worker-active',
      'remote-worker-archived',
    );


    raw
      .prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('l1', 'bot-cindy', 'cindy-main', 'canonical', null, null, NOW);
    raw
      .prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('l2', 'bot-cindy', 'channel-1', 'channel', 'im:feishu:1', null, NOW);
    raw
      .prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, archived_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('l3', 'bot-cindy', 'collab-1', 'collab', null, null, NOW);
    raw
      .prepare(`INSERT INTO bot_delegations (id, requesting_bot_id, target_bot_id, child_session_id, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run('d1', 'bot-cindy', null, 'delegated-1', NOW);

    const db = drizzle(raw, { schema });
    expect(await resolveCallerTaskOwnerFromDb(db, { callerSessionId: 'cindy-main' })).toEqual({
      botId: 'bot-cindy',
      isCindy: true,
    });
    expect(await resolveCallerTaskOwnerFromDb(db, { callerSessionId: 'collab-1' })).toEqual({
      botId: 'bot-cindy',
      isCindy: true,
    });

    const mine = await readTaskInboxViewFromDb(
      db,
      { view: 'all', teammateId: 'bot-cindy', callerSessionId: 'cindy-main' },
      {
        now: () => NOW,
        getUserDataDir: () => tempDir,
        createActivityReader: () => async (id) => idleActivity(id),
      },
    );
    expect(mine.tasks.map((t) => t.id).sort()).toEqual([
      'channel-1',
      'collab-1',
      'cross-device-1',
      'delegated-1',
      'dispatched-1',
      'resp-1',
    ]);
    expect(mine.counts.archived).toBe(1);

    const fromOrigin = await readTaskInboxViewFromDb(
      db,
      { view: 'all', teammateId: 'bot-cindy', originSessionId: 'cindy-main' },
      {
        now: () => NOW,
        createActivityReader: () => async (id) => idleActivity(id),
      },
    );
    expect(fromOrigin.tasks.map(task => task.id)).toEqual(['dispatched-1']);
    expect(fromOrigin.counts.archived).toBe(1);

    const mineArchived = await readTaskInboxViewFromDb(
      db,
      { view: 'archived', teammateId: 'bot-cindy', callerSessionId: 'cindy-main' },
      {
        now: () => NOW,
        getUserDataDir: () => tempDir,
        createActivityReader: () => async (id) => idleActivity(id),
      },
    );
    expect(mineArchived.tasks.map((t) => ({ id: t.id, section: t.section, archived: t.archived }))).toEqual([
      { id: 'archived-1', section: 'archived', archived: true },
    ]);

    const globalAll = await readTaskInboxViewFromDb(
      db,
      { view: 'all', callerSessionId: 'cindy-main' },
      {
        now: () => NOW,
        getUserDataDir: () => tempDir,
        createActivityReader: () => async (id) => idleActivity(id),
      },
    );
    const byId = new Map(globalAll.tasks.map((t) => [t.id, t]));
    expect(byId.get('user-other')?.ownerBotId).toBeUndefined();
    expect(byId.get('dispatched-1')?.ownerBotId).toBe('bot-cindy');
    expect(byId.get('resp-1')?.ownerBotId).toBe('bot-cindy');
    expect(byId.get('delegated-1')?.ownerBotId).toBe('bot-cindy');
    expect(byId.has('remote-worker-active')).toBe(false);
    expect(globalAll.counts.archived).toBe(1);

    insertSession.run('older', 'Renamed', 'archived', 'desktop', 'project', '/repo/app', '/repo/app', H1, H2, H2, H2, NOW, null);
    const archivedView = (filters: { activeWithinMinutes?: number; idleAtLeastMinutes?: number } = {}) =>
      readTaskInboxViewFromDb(db, { view: 'archived', ...filters }, {
        now: () => NOW,
        createActivityReader: () => async id => idleActivity(id),
      });
    expect.soft((await archivedView()).tasks.map(task => task.id)).toEqual(['archived-1', 'older']);
    expect.soft((await archivedView({ activeWithinMinutes: 5 })).tasks.map(task => task.id)).toEqual(['archived-1']);
    expect.soft((await archivedView({ idleAtLeastMinutes: 60 })).tasks.map(task => task.id)).toEqual(['older']);

    const remoteView = (filters: { teammateId?: string; originSessionId?: string } = {}) =>
      readTaskInboxViewFromDb(db, { view: 'all', remoteVisibleOnly: true, ...filters }, {
        now: () => NOW,
        getUserDataDir: () => tempDir,
        createActivityReader: () => async id => idleActivity(id),
      });
    expect((await remoteView({ originSessionId: 'mac-2::other-main' })).tasks.map(task => task.id)).toEqual(['cross-device-1']);
    raw.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('archived', 'cindy-main');
    expect(await remoteView({ originSessionId: 'cindy-main' })).toMatchObject({ tasks: [], counts: { archived: 0 } });
    raw.prepare('UPDATE sessions SET status = ? WHERE id = ?').run('active', 'cindy-main');

    raw.prepare('UPDATE bot_profiles SET hidden_at = ? WHERE id = ?').run(NOW, 'bot-cindy');
    raw.prepare('UPDATE sessions SET title = NULL WHERE id = ?').run('collab-1');
    for (const filters of [
      { originSessionId: 'cindy-main' },
      { originSessionId: 'mac-2::other-main' },
      { teammateId: 'bot-cindy' },
    ]) {
      expect(await remoteView(filters)).toMatchObject({ tasks: [], totalMatching: 0, counts: { archived: 0 } });
    }
    raw.prepare('UPDATE sessions SET created_by_session = ? WHERE id = ?').run(
      JSON.stringify({ kind: 'session', sessionId: 'mac-2::other-main', botId: 'external-bot', deviceId: 'mac-2' }),
      'cross-device-1',
    );
    expect((await remoteView({ teammateId: 'external-bot' })).tasks.map(task => task.id)).toEqual(['cross-device-1']);
    const remote = await remoteView();
    const remoteById = new Map(remote.tasks.map(task => [task.id, task]));
    expect(remoteById.get('collab-1')).toMatchObject({ title: 'Untitled task' });
    expect(remoteById.get('collab-1')).not.toHaveProperty('companion');
    expect(remoteById.get('dispatched-1')).not.toHaveProperty('ownerBotId');
  });
});

it('holds an unread result in Working until its next automatic run and releases failures at once', async () => {
  const delivered = Date.parse('2026-12-23T03:00:00.000Z');
  const rows = ['soon', 'tomorrow', 'failed'].map((id) => makeRow(id, {
    lastActivityAt: delivered, inboxHandledAt: null, ...(id === 'failed' ? { terminalErrorAt: delivered } : {}),
  }));
  const soon = [{ nextFireAt: delivered + 300_000 }];
  const sections = async (now: number) => {
    const res = await projectTaskInboxView(rows, { view: 'all' }, {
      now: () => now,
      readActivity: async (id) => idleActivity(id, id === 'failed' ? {} : { phase: 'completed', attention: true }),
      followingSessionIds: new Set(rows.map((row) => row.id)),
      autoRunTimings: new Map([['soon', soon], ['failed', soon], ['tomorrow', [{ nextFireAt: delivered + 86_400_000 }]]]),
    });
    return Object.fromEntries(res.tasks.map((task) => [task.id, task.section]));
  };
  expect(await sections(delivered)).toEqual({ soon: 'working', tomorrow: 'inbox', failed: 'inbox' });
  expect(await sections(delivered + 360_000)).toEqual({ soon: 'inbox', tomorrow: 'inbox', failed: 'inbox' });
});

describe('orca lead running worker propagation in task inbox view', () => {
  let raw: Database.Database | null = null;

  afterEach(() => {
    raw?.close();
    raw = null;
  });

  it('keeps a silenced Orca lead in working while a local or remote-execution worker is running', async () => {
    raw = new Database(':memory:');
    for (const table of [
      schema.sessions,
      schema.messages,
      schema.botProfiles,
      schema.botProfileVersions,
      schema.botSessionLinks,
      schema.botDelegations,
      schema.schedules,
      schema.scheduleRuns,
      schema.scheduleSessionLatestRuns,
      schema.orcaTeams,
      schema.orcaWorkers,
    ]) {
      raw.exec(
        `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
          .map((column) => `"${column.name}" ${column.getSQLType()}`)
          .join(',')})`,
      );
    }

    const insertSession = raw.prepare(`
      INSERT INTO sessions (
        id, title, status, source, workspace_kind, working_dir, project_dir,
        user_send_at, last_activity_at, inbox_handled_at, last_turn_inbox_policy,
        orca_role, created_at, updated_at, side_chat_promoted
      ) VALUES (?, ?, ?, 'desktop', 'project', '/repo/app', '/repo/app', ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    insertSession.run('lead-local', 'Lead Local', 'active', H1, H1, null, 'silent', 'lead', H2, H1);
    insertSession.run('worker-local-a', 'Worker A', 'active', H1, H1, null, null, 'worker', H2, H1);
    insertSession.run('worker-local-b', 'Worker B', 'active', H1, H1, null, null, 'worker', H2, H1);
    insertSession.run('lead-remote', 'Lead Remote', 'active', H1, H1, null, 'silent', 'lead', H2, H1);
    insertSession.run('worker-remote', 'Worker Remote', 'active', H1, H1, null, null, 'worker', H2, H1);
    insertSession.run('lead-released', 'Lead Released', 'active', H1, H1, null, 'silent', 'lead', H2, H1);
    insertSession.run('worker-released', 'Worker Released', 'active', H1, H1, null, null, 'worker', H2, H1);

    const insertTeam = raw.prepare(`
      INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at)
      VALUES (?, ?, 'active', ?, ?)
    `);
    insertTeam.run('team-local', 'lead-local', H2, H1);
    insertTeam.run('team-remote', 'lead-remote', H2, H1);
    insertTeam.run('team-released', 'lead-released', H2, H1);

    const insertWorker = raw.prepare(`
      INSERT INTO orca_workers (
        id, team_id, session_id, status, role, focused, execution_device_id, remote_released_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'developer', 0, ?, ?, ?, ?)
    `);
    insertWorker.run('w-a', 'team-local', 'worker-local-a', 'done', null, null, H2, H1);
    insertWorker.run('w-b', 'team-local', 'worker-local-b', 'running', null, null, H2, H1);
    insertWorker.run('w-r', 'team-remote', 'worker-remote', 'running', 'peer-win', null, H2, H1);
    insertWorker.run('w-rel', 'team-released', 'worker-released', 'running', 'peer-win', H1, H2, H1);

    const db = drizzle(raw, { schema });
    let workerBRunning = true;
    const read = () =>
      readTaskInboxViewFromDb(
        db,
        { view: 'all' },
        {
          now: () => NOW,
          getLiveSession: (id) => ({ isTurnRunning: () => id === 'worker-local-b' && workerBRunning }),
          createActivityReader: () => async (id) =>
            id === 'lead-local' || id === 'lead-remote' || id === 'lead-released'
              ? idleActivity(id, { phase: 'completed', turnInboxPolicy: 'silent' })
              : idleActivity(id),
        },
      );

    const active = await read();
    const activeById = new Map(active.tasks.map((task) => [task.id, task]));
    expect(activeById.get('lead-local')).toMatchObject({ section: 'working', phase: 'running' });
    expect(activeById.get('lead-remote')).toMatchObject({ section: 'working', phase: 'running' });
    expect(activeById.get('lead-released')).toMatchObject({ section: null, phase: 'completed' });
    expect(active.counts.working).toBe(2);

    workerBRunning = false;
    raw.prepare('UPDATE orca_workers SET status = ? WHERE id = ?').run('done', 'w-r');

    const settled = await read();
    const settledById = new Map(settled.tasks.map((task) => [task.id, task]));
    expect(settledById.get('lead-local')?.section).toBeNull();
    expect(settledById.get('lead-remote')?.section).toBeNull();
    expect(settled.counts.working).toBe(0);
  });
});
