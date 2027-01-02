import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
import { i18n } from '@/i18n';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import {
  buildRemoteSessionCardPreview,
  type RemoteSessionLiveActivity,
} from '@/session/sessionList';
import type { RemoteSession } from '@/session/types';
import type { ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { defaultHomeViewPreferences } from '@/session/homeViewPreferenceStore';
import {
  hasActiveMobileLiveActivityFilters,
  projectAgentActivity,
  projectTaskBadgeCounts,
  resolveMobileLiveActivityFilterScope,
} from '@/widgets/agentActivity';
import { createAgentActivitySync, type AgentActivityRetention } from '@/widgets/agentActivitySync';

function activityWrite(json: string, id = json, workerQuestion = false) {
  const status = json === 'completed' ? 'completed' : json === 'waiting' ? 'attention' : 'running';
  return { json, status, identity: { scopeKey: 'scope', row: { id, deviceLinkDeviceId: 'desktop' }, workerQuestion } } as const;
}

function session(id: string, patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id,
    userId: 'user-1',
    title: 'Mobile live activity',
    workingDir: '/repo/xdt-maker',
    workspaceKind: 'project',
    model: 'claude',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function buildLiveActivityIndex(sessions: readonly RemoteSession[]): Map<string, RemoteSessionLiveActivity> {
  const entries: Array<[string, RemoteSessionLiveActivity]> = [];
  for (const item of sessions) {
    const liveActivity = remoteSessionStore.getSessionLiveActivity(item.id);
    if (liveActivity) entries.push([item.id, liveActivity]);
  }
  return new Map(entries);
}

describe('mobile Home live activity', () => {
  beforeEach(() => remoteSessionStore.clear());

  it.each([
    { type: 'status', data: { status: 'Done', isRunning: false } },
    { type: 'error', data: { isTerminal: true } },
  ])('clears the running activity on a terminal $type without clearing other tasks', event => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('a'), session('b')]);
    for (const sessionId of ['a', 'b']) {
      remoteSessionStore.applySessionActivity('dev-1', { sessionId, phase: 'running' });
    }
    remoteSessionStore.applyMakerEvent('a', event, undefined, 'dev-1');
    expect(remoteSessionStore.getSessionLiveActivity('a')).toBeNull();
    expect(remoteSessionStore.getSessionLiveActivity('b')?.phase).toBe('running');
  });

  const queuedFollowUp = {
    clientId: 'next', text: 'next', persistedContent: 'next', model: 'claude', workingDir: '/repo/xdt-maker',
    createOpts: {}, chatMessage: { role: 'user' },
  };

  it.each([
    {
      scenario: 'automatic resume',
      projection: { autoResumePending: { reason: 'rate_limit', attempt: 1 } },
      event: { type: 'error', data: { isTerminal: true } },
    },
    {
      scenario: 'compaction with no queued message',
      projection: { compactQueued: true, pendingQueue: [] },
      event: { type: 'done' },
    },
    {
      scenario: 'queued follow-up',
      projection: { pendingQueue: [queuedFollowUp] },
      event: { type: 'done' },
    },
  ])('keeps the running activity through a pending $scenario until final completion', ({ projection, event }) => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('a')]);
    remoteSessionStore.applySessionActivity('dev-1', { sessionId: 'a', phase: 'running' });
    remoteSessionStore.setInputProjection('a', projection);
    remoteSessionStore.applyMakerEvent('a', event);
    expect(remoteSessionStore.getSessionLiveActivity('a')?.phase).toBe('running');
    remoteSessionStore.applyMakerEvent('a', { type: 'status', data: { status: 'Done', isRunning: false } });
    expect(remoteSessionStore.getSessionLiveActivity('a')?.phase).toBe('running');
    remoteSessionStore.setInputProjection('a', {});
    remoteSessionStore.applyMakerEvent('a', { type: 'status', data: { isRunning: true } });
    remoteSessionStore.applyMakerEvent('a', { type: 'done' });
    expect(remoteSessionStore.getSessionLiveActivity('a')).toBeNull();
  });

  it.each([
    { type: 'done', data: { cancelled: true } },
    { type: 'error', data: { isTerminal: true } },
  ])('clears running on $type when queued work is cancelled or blocked by an error', event => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('a')]);
    remoteSessionStore.applySessionActivity('dev-1', { sessionId: 'a', phase: 'running' });
    remoteSessionStore.setInputProjection('a', { pendingQueue: [queuedFollowUp] });
    remoteSessionStore.applyMakerEvent('a', event);
    expect(remoteSessionStore.getSessionLiveActivity('a')).toBeNull();
  });

  it('keeps newer activity, continuations and unread results when a turn ends', () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('a')]);
    const hostTurn = { runtime: 'rt', seq: 2 };
    remoteSessionStore.applyMakerEvent('a', { type: 'status', hostTurn, data: { isRunning: true } });
    remoteSessionStore.applySessionActivity('dev-1', { sessionId: 'a', phase: 'running' });
    remoteSessionStore.applyMakerEvent('a', { type: 'done', hostTurn: { runtime: 'rt', seq: 1 } });
    expect(remoteSessionStore.getSessionLiveActivity('a')?.phase).toBe('running');
    remoteSessionStore.applyMakerEvent('a', { type: 'done', hostTurn, turnContinuationId: 1 });
    expect(remoteSessionStore.getSessionLiveActivity('a')?.phase).toBe('running');
    remoteSessionStore.applySessionActivity('dev-1', { sessionId: 'a', phase: 'completed', attention: true });
    remoteSessionStore.applyMakerEvent('a', { type: 'done', hostTurn });
    expect(remoteSessionStore.getSessionLiveActivity('a')).toMatchObject({ phase: 'completed', attention: true });
  });

  it('keeps disconnected activity stale, renews identical live state and ends only on an empty list', () => {
    vi.useFakeTimers();
    try {
      let value: string | null | undefined = 'running';
      const visible: Array<string | null> = [];
      let expired = false;
      const controller = createAgentActivitySync(() => typeof value === 'string' ? activityWrite(value) : value, {
        setState: json => { visible.push(json); expired = false; },
        markStale: () => { expired = true; },
      });
      controller.sync();
      vi.advanceTimersByTime(60_000);
      controller.sync();
      expect(visible).toEqual(['running', 'running']);
      value = undefined;
      controller.sync();
      expect(expired).toBe(true);
      expect(visible.at(-1)).toBe('running');
      value = 'running';
      controller.sync();
      vi.advanceTimersByTime(1_000);
      expect(expired).toBe(false);
      value = null;
      controller.sync();
      expect(visible.at(-1)).toBeNull();
      controller.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('coalesces burst updates to the latest task and cancels pending writes when disposed', () => {
    vi.useFakeTimers();
    try {
      let value = 'running';
      const visible: Array<string | null> = [];
      const controller = createAgentActivitySync(() => activityWrite(value), {
        setState: json => visible.push(json), markStale: () => {},
      });
      controller.sync();
      value = 'waiting';
      controller.sync();
      value = 'completed';
      controller.sync();
      expect(visible).toEqual(['running', 'completed']);
      value = 'another account';
      controller.sync();
      controller.dispose();
      vi.advanceTimersByTime(1_000);
      expect(visible).toEqual(['running', 'completed']);
    } finally { vi.useRealTimers(); }
  });

  it.each(['completed', 'error'] as const)('throttles repeated count updates while an unread %s activity stays selected', (status) => {
    vi.useFakeTimers();
    const setState = vi.fn();
    let count = 1;
    let runningCount = 0;
    const controller = createAgentActivitySync(
      () => ({
        json: JSON.stringify({ status, count, runningCount }),
        status,
        identity: { scopeKey: 'scope', row: { id: 'done-1', deviceLinkDeviceId: 'desktop' }, workerQuestion: false },
      }),
      { setState, markStale: vi.fn() },
    );
    try {
      controller.sync();
      expect(setState).toHaveBeenCalledTimes(1);
      for (let i = 1; i <= 5; i++) {
        vi.advanceTimersByTime(50);
        count = 1 + i;
        runningCount = i;
        controller.sync();
      }
      expect(setState).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(750);
      expect(setState).toHaveBeenCalledTimes(2);
      expect(JSON.parse(setState.mock.calls[1]![0])).toEqual({ status, count: 6, runningCount: 5 });
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it.each(['completed', 'error'] as const)('throttles disconnect and reconnect flicker for an unread %s activity', (status) => {
    vi.useFakeTimers();
    const setState = vi.fn();
    const markStale = vi.fn();
    const snapshot = {
      json: JSON.stringify({ status, count: 1 }),
      status,
      identity: { scopeKey: 'scope', row: { id: 'done-1', deviceLinkDeviceId: 'desktop' }, workerQuestion: false },
    };
    let current: typeof snapshot | undefined = snapshot;
    const controller = createAgentActivitySync(() => current, { setState, markStale });
    try {
      controller.sync();
      expect(setState).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 6; i++) {
        vi.advanceTimersByTime(50);
        current = i % 2 === 0 ? undefined : snapshot;
        controller.sync();
      }
      expect(setState).toHaveBeenCalledTimes(1);
      expect(markStale).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1_000);
      expect(setState).toHaveBeenCalledTimes(2);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it('publishes completed-to-error escalation immediately but throttles error-to-completed and cross-task completed flicker', () => {
    vi.useFakeTimers();
    const setState = vi.fn();
    let current = {
      json: 'done-a',
      status: 'completed' as 'attention' | 'running' | 'completed' | 'error',
      identity: { scopeKey: 'scope', row: { id: 'a', deviceLinkDeviceId: 'desktop' }, workerQuestion: false },
    };
    const controller = createAgentActivitySync(() => current, { setState, markStale: vi.fn() });
    try {
      controller.sync();
      vi.advanceTimersByTime(50);
      current = {
        json: 'done-b',
        status: 'completed',
        identity: { scopeKey: 'scope', row: { id: 'b', deviceLinkDeviceId: 'desktop' }, workerQuestion: false },
      };
      controller.sync();
      expect(setState.mock.calls).toEqual([['done-a']]);

      vi.advanceTimersByTime(50);
      current = {
        json: 'err-c',
        status: 'error',
        identity: { scopeKey: 'scope', row: { id: 'c', deviceLinkDeviceId: 'desktop' }, workerQuestion: false },
      };
      controller.sync();
      expect(setState.mock.calls).toEqual([['done-a'], ['err-c']]);

      vi.advanceTimersByTime(50);
      current = {
        json: 'done-a',
        status: 'completed',
        identity: { scopeKey: 'scope', row: { id: 'a', deviceLinkDeviceId: 'desktop' }, workerQuestion: false },
      };
      controller.sync();
      expect(setState.mock.calls).toEqual([['done-a'], ['err-c']]);

      vi.advanceTimersByTime(1_000);
      expect(setState.mock.calls).toEqual([['done-a'], ['err-c'], ['done-a']]);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it('refreshes same-row evidence without sending it or adopting another row with the same payload', () => {
    vi.useFakeTimers();
    const setState = vi.fn();
    let next = activityWrite('waiting', 'first');
    const read = vi.fn((_lastSent: AgentActivityRetention | undefined) => next);
    const controller = createAgentActivitySync(read, { setState, markStale: vi.fn() });
    try {
      controller.sync();
      const enriched = activityWrite('waiting', 'first', true);
      next = enriched;
      controller.sync();
      next = activityWrite('waiting', 'second');
      controller.sync();
      expect(read).toHaveBeenLastCalledWith(enriched.identity);
      expect(setState).toHaveBeenCalledExactlyOnceWith('waiting');
      vi.advanceTimersByTime(1_000);
      controller.sync();
      expect(read).toHaveBeenLastCalledWith(next.identity);
      expect(setState.mock.calls).toEqual([['waiting'], ['waiting']]);
    } finally { controller.dispose(); vi.useRealTimers(); }
  });

  it.each(['completed', 'error'] as const)('prioritizes an unread %s result over running tasks, then clears it once read', (resultPhase) => {
    const runningIds = Array.from({ length: 5 }, (_, i) => `running-${i}`);
    const rows = [...runningIds, 'waiting', 'done'].map(id => session(id, { title: id }));
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', rows);
    for (const id of runningIds) {
      remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
        sessionId: id, phase: 'running', compactDetail: 'private tool arguments',
      });
    }
    for (const [id, phase] of [['waiting', 'needs-interaction'], ['done', resultPhase]] as const) {
      remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
        sessionId: id, phase, compactDetail: 'private tool arguments', attention: true,
      });
    }
    const labels = { attention: 'Waiting', running: 'Working', completed: 'Done', error: 'Error' };
    const project = (rows: RemoteSession[]) => projectAgentActivity(rows,
      row => remoteSessionStore.getSessionLiveActivity(row.id, row.deviceLinkDeviceId), labels,
      row => `cindy://sessions/${row.id}?deviceId=${row.deviceLinkDeviceId}`, 'Outdated')?.state ?? null;
    const current = remoteSessionStore.getSessions();
    expect(project(current)).toMatchObject({ status: 'attention', detail: 'Waiting', count: 7,
      attentionCount: 1, runningCount: 5,
      url: 'cindy://sessions/waiting?deviceId=dev-1' });
    const withoutWaiting = current.filter(row => row.id !== 'waiting');
    expect(project(withoutWaiting)).toMatchObject({ status: resultPhase, title: 'done',
      detail: labels[resultPhase], count: 6, attentionCount: 0, runningCount: 5,
      url: 'cindy://sessions/done?deviceId=dev-1' });
    const done = current.filter(row => row.id === 'done');
    expect(project(done)).toMatchObject({ status: resultPhase, count: 1, runningCount: 0 });
    expect(project(done.map(row => ({ ...row, cacheSeeded: true })))).toBeNull();
    expect(project(done.map(row => ({ ...row, status: 'archived' })))).toBeNull();
    remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 'done', phase: 'completed', compactDetail: '', attention: false,
    });
    expect(project(done)).toBeNull();
    expect(project(withoutWaiting)).toMatchObject({ status: 'running', count: 5,
      attentionCount: 0, runningCount: 5 });
  });

  it('keeps unread completed/error live activity for the right-slot dots and clears once read', () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);

    remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 's1',
      phase: 'completed',
      compactDetail: 'run tests',
      attention: true,
    });
    expect(remoteSessionStore.getSessionLiveActivity('s1')).toMatchObject({
      phase: 'completed',
      attention: true,
    });
    expect(remoteSessionStore.isSessionRunning('s1')).toBe(false);

    remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 's1',
      phase: 'error',
      compactDetail: '',
      attention: true,
    });
    expect(remoteSessionStore.getSessionLiveActivity('s1')).toMatchObject({
      phase: 'error',
      attention: true,
    });

    remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });
    expect(remoteSessionStore.getSessionLiveActivity('s1')).toBeNull();
  });

  it('surfaces sessions-stream compactDetail as the running Home row preview', () => {
    remoteSessionStore.setDeviceSessions('dev-1', 'Mac', [session('s1')]);
    remoteSessionStore.applyRemotePush('dev-1', SESSION_ACTIVITY_CHANNEL, {
      sessionId: 's1',
      phase: 'running',
      compactDetail: '正在检查失败测试',
    });

    const sessions = remoteSessionStore.getSessions();
    const home = buildMobileHomePresentation({
      devices: [{
        canOpen: true,
        deviceId: 'dev-1',
        name: 'Mac',
        state: 'ready',
        statusLabel: '已同步',
      }],
      liveActivityIndex: buildLiveActivityIndex(sessions),
      now: Date.parse('2026-01-01T00:00:10.000Z'),
      sessions,
    });
    const item = home.projects[0]?.sessions[0];

    expect(item?.liveActivity?.compactDetail).toBe('正在检查失败测试');
    expect(remoteSessionStore.isSessionRunning('s1')).toBe(true);
    expect(item ? buildRemoteSessionCardPreview(item, { running: true }) : null).toBe('正在检查失败测试');
  });

  it('preserves a real project basename that matches the shared fallback copy', async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage('en');
      const home = buildMobileHomePresentation({
        devices: [{ canOpen: true, deviceId: 'dev-1', name: 'Mac' }],
        sessions: [session('same-as-fallback', {
          deviceLinkDeviceId: 'dev-1',
          deviceLinkDeviceName: 'Mac',
          workingDir: '/repo/未分类项目',
        })],
      });

      expect(home.projects[0]?.title).toBe('未分类项目');
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });

  it('preserves a real device name that matches the shared fallback copy', async () => {
    const previousLanguage = i18n.language;
    try {
      await i18n.changeLanguage('en');
      const home = buildMobileHomePresentation({
        devices: [{ canOpen: true, deviceId: 'dev-1', name: '未知电脑' }],
        sessions: [session('device-name-matches-fallback', {
          deviceLinkDeviceId: 'dev-1',
        })],
      });

      expect(home.projects[0]?.deviceName).toBe('未知电脑');
      expect(home.projects[0]?.subtitle).toContain('未知电脑');
    } finally {
      await i18n.changeLanguage(previousLanguage);
    }
  });

  it('applies Mobile Home filters, hides, device scope, mute, inbox rules and error priority', () => {
    const nowMs = Date.parse('2026-06-10T12:00:00.000Z');
    const labels = { attention: 'Waiting', running: 'Working', completed: 'Done', error: 'Error' };
    const url = (row: RemoteSession) => `cindy://sessions/${row.id}?deviceId=${row.deviceLinkDeviceId}`;
    const activities = new Map<string, RemoteSessionLiveActivity>();
    const read = (row: RemoteSession) => activities.get(row.id) ?? null;

    const autoTask = session('auto-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Nightly run',
      source: 'scheduler',
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:50:00.000Z',
    });
    const imTask = session('im-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Feishu chat',
      source: 'feishu',
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:55:00.000Z',
    });
    const childTask = session('child-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Subtask',
      createdBySession: { kind: 'session', sessionId: 'parent-1' },
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:55:00.000Z',
    });
    const botTask = session('bot-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Teammate task',
      source: 'bot',
      companion: { id: 'b1', role: 'channel' },
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:55:00.000Z',
    });
    const pinnedAuto = session('pinned-auto', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Pinned auto',
      source: 'scheduler',
      pinnedAt: '2026-06-09T00:00:00.000Z',
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:55:00.000Z',
    });
    const codexOld = session('codex-old', {
      deviceLinkDeviceId: 'mac-b',
      title: 'Old codex',
      agentKind: 'codex',
      workingDir: '/repo/other',
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    const normalErr = session('err-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Failed task',
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:58:00.000Z',
    });
    const normalDone = session('done-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Completed task',
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:59:00.000Z',
    });
    const orcaWorker = session('worker-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Worker',
      orcaRole: 'worker',
      workingDir: '/repo/app',
      updatedAt: '2026-06-10T11:59:00.000Z',
    });

    for (const id of [autoTask.id, imTask.id, childTask.id, botTask.id, pinnedAuto.id, codexOld.id, orcaWorker.id]) {
      activities.set(id, { sessionId: id, phase: 'running', compactDetail: '', attention: false });
    }
    activities.set(normalErr.id, { sessionId: normalErr.id, phase: 'error', compactDetail: '', attention: true });
    activities.set(normalDone.id, { sessionId: normalDone.id, phase: 'completed', compactDetail: '', attention: true });

    const hideScope = resolveMobileLiveActivityFilterScope({
      ...defaultHomeViewPreferences(),
      hideAutomations: true,
      hideIm: true,
      hideTaskCreated: true,
      teammateFilter: 'none',
    });
    expect(hasActiveMobileLiveActivityFilters(hideScope)).toBe(true);
    const hideResult = projectAgentActivity(
      [autoTask, imTask, childTask, botTask, pinnedAuto, normalDone, normalErr, orcaWorker],
      read, labels, url, 'Outdated',
      { scope: hideScope, nowMs },
    );
    expect(hideResult?.state).toMatchObject({
      status: 'error',
      title: 'Failed task',
      count: 3,
      runningCount: 1,
      attentionCount: 0,
    });

    const deviceScope = resolveMobileLiveActivityFilterScope({
      ...defaultHomeViewPreferences(),
      selectedDevice: { deviceId: 'mac-b', name: 'Mac B' },
      vendorFilter: ['codex'],
    });
    expect(projectAgentActivity([pinnedAuto, codexOld], read, labels, url, 'Outdated', { scope: deviceScope, nowMs })?.state)
      .toMatchObject({ status: 'running', title: 'Old codex', count: 1 });
    const recentScope = resolveMobileLiveActivityFilterScope({
      ...defaultHomeViewPreferences(),
      selectedDevice: { deviceId: 'mac-b', name: 'Mac B' },
      lastActivityFilter: '1d',
    });
    expect(projectAgentActivity([codexOld], read, labels, url, 'Outdated', { scope: recentScope, nowMs })).toBeNull();

    const archivedScope = resolveMobileLiveActivityFilterScope({
      ...defaultHomeViewPreferences(),
      statusFilter: 'archived',
    });
    expect(hasActiveMobileLiveActivityFilters(archivedScope)).toBe(true);
    expect(projectAgentActivity([pinnedAuto, normalDone], read, labels, url, 'Outdated', { scope: archivedScope, nowMs }))
      .toBeNull();

    const mutedAliases: ProjectAliasesByDevice = new Map([
      ['mac-a', { platform: 'darwin', aliases: [], mutedProjects: ['local:/repo/app'] }],
    ]);
    expect(projectAgentActivity([normalDone], read, labels, url, 'Outdated', { projectAliases: mutedAliases, nowMs }))
      .toBeNull();
    expect(projectAgentActivity([normalDone, normalErr], read, labels, url, 'Outdated', { projectAliases: mutedAliases, nowMs })?.state)
      .toMatchObject({ status: 'error', count: 1 });

    const snoozed = session('snoozed-1', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Snoozed',
      workingDir: '/repo/app',
      snoozedUntil: '2026-06-11T00:00:00.000Z',
      snoozedAt: '2026-06-10T10:00:00.000Z',
    });
    activities.set(snoozed.id, { sessionId: snoozed.id, phase: 'completed', compactDetail: '', attention: true });
    activities.set(botTask.id, { sessionId: botTask.id, phase: 'completed', compactDetail: '', attention: true });
    const inboxScope = resolveMobileLiveActivityFilterScope({
      ...defaultHomeViewPreferences(),
      taskListMode: 'inbox',
      hideAutomations: true,
      inboxFilters: {
        projectFilter: 'all',
        teammateFilter: 'all',
        vendorFilter: 'all',
        lastActivityFilter: 'all',
        hideIm: true,
        viewMode: 'list',
        taskInfoFields: ['time'],
      },
    });
    expect(projectAgentActivity(
      [autoTask, imTask, snoozed, botTask, normalDone, normalErr],
      read, labels, url, 'Outdated',
      { scope: inboxScope, nowMs, inboxCompletePreviewIds: new Set([normalDone.id, normalErr.id]) },
    )?.state).toMatchObject({ status: 'running', title: 'Nightly run', count: 1 });

    expect(projectTaskBadgeCounts(
      [autoTask, imTask, childTask, botTask, pinnedAuto, normalDone, normalErr, orcaWorker],
      read,
      { scope: hideScope, nowMs },
    )).toEqual({
      waitingCount: 0,
      unreadCount: 2,
      runningCount: 1,
      badgeCount: 2,
    });
    expect(projectTaskBadgeCounts(
      [autoTask, imTask, snoozed, botTask, normalDone, normalErr],
      read,
      { scope: inboxScope, nowMs, inboxCompletePreviewIds: new Set([normalDone.id, normalErr.id]) },
    )).toEqual({
      waitingCount: 0,
      unreadCount: 0,
      runningCount: 1,
      badgeCount: 0,
    });
  });

  it('keeps awaiting and errored task-created sessions in live activity when hideTaskCreated is enabled', () => {
    const nowMs = Date.parse('2026-06-10T12:00:00.000Z');
    const childOrigin = { kind: 'session' as const, sessionId: 'parent-1', title: 'Parent' };
    const childWaiting = session('child-wait', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Waiting child',
      createdBySession: childOrigin,
      updatedAt: '2026-06-10T11:59:00.000Z',
    });
    const childError = session('child-err', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Errored child',
      createdBySession: childOrigin,
      updatedAt: '2026-06-10T11:58:00.000Z',
    });
    const childRunning = session('child-run', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Running child',
      createdBySession: childOrigin,
      updatedAt: '2026-06-10T11:57:00.000Z',
    });
    const childDone = session('child-done', {
      deviceLinkDeviceId: 'mac-a',
      title: 'Done child',
      createdBySession: childOrigin,
      updatedAt: '2026-06-10T11:56:00.000Z',
    });
    const activities = new Map<string, RemoteSessionLiveActivity>([
      [childWaiting.id, { sessionId: childWaiting.id, phase: 'needs-interaction', compactDetail: 'Approve', attention: true }],
      [childError.id, { sessionId: childError.id, phase: 'error', compactDetail: 'Failed', attention: true }],
      [childRunning.id, { sessionId: childRunning.id, phase: 'running', compactDetail: 'Working', attention: false }],
      [childDone.id, { sessionId: childDone.id, phase: 'completed', compactDetail: 'Done', attention: true }],
    ]);
    const read = (row: RemoteSession) => activities.get(row.id) ?? null;
    const labels = { attention: 'Awaiting', running: 'Working', completed: 'Done', error: 'Error' };
    const url = (row: RemoteSession) => `cindy://sessions/${row.id}`;

    for (const taskListMode of ['tasks', 'inbox'] as const) {
      const scope = resolveMobileLiveActivityFilterScope({
        ...defaultHomeViewPreferences(),
        taskListMode,
        hideTaskCreated: true,
        inboxFilters: {
          projectFilter: 'all',
          teammateFilter: 'all',
          vendorFilter: 'all',
          lastActivityFilter: 'all',
          hideTaskCreated: true,
          viewMode: 'list',
          taskInfoFields: ['time'],
        },
      });
      expect(projectAgentActivity(
        [childWaiting, childError, childRunning, childDone],
        read, labels, url, 'Outdated',
        { scope, nowMs },
      )?.state).toMatchObject({
        status: 'attention',
        title: 'Waiting child',
        count: 2,
        attentionCount: 1,
        runningCount: 0,
      });
      expect(projectAgentActivity(
        [childError, childRunning, childDone],
        read, labels, url, 'Outdated',
        { scope, nowMs },
      )?.state).toMatchObject({
        status: 'error',
        title: 'Errored child',
        count: 1,
      });
      expect(projectAgentActivity(
        [childRunning, childDone],
        read, labels, url, 'Outdated',
        { scope, nowMs },
      )).toBeNull();
    }
  });
});

it('bounds expiry reads while offline and ignores a result from an earlier disconnect', async () => {
  vi.useFakeTimers();
  let value: string | null | undefined = 'first';
  let finish!: (expired: boolean) => void;
  const expiry = vi.fn(async () => false).mockImplementationOnce(() => new Promise(done => { finish = done; }));
  const setState = vi.fn();
  const read = vi.fn((_lastSent: AgentActivityRetention | undefined) => typeof value === 'string' ? activityWrite(value) : value);
  const controller = createAgentActivitySync(read, { setState, markStale: vi.fn() }, () => true, expiry);
  try {
    controller.sync();
    value = undefined;
    controller.sync();
    value = 'second';
    vi.advanceTimersByTime(1_000);
    controller.sync();
    value = undefined;
    controller.sync();
    finish(true);
    await Promise.resolve();
    expect(setState.mock.calls).toEqual([['first'], ['second']]);
    for (let i = 0; i < 100; i++) {
      controller.sync();
      await Promise.resolve();
    }
    expect(expiry).toHaveBeenCalledTimes(2);
    expiry.mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setState).toHaveBeenLastCalledWith(null);
    value = null;
    vi.advanceTimersByTime(1_000);
    controller.sync();
    expect(read).toHaveBeenLastCalledWith(undefined);
    expect(setState.mock.calls).toEqual([['first'], ['second'], [null]]);
    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
  } finally { controller.dispose(); vi.useRealTimers(); }
});

it('flush completes an async expiry check while inactive but yields if a recovery lands first', async () => {
  vi.useFakeTimers();
  let active = true;
  let value: string | null | undefined = 'running';
  let resolveFirst!: (expired: boolean) => void;
  const expiry = vi.fn<() => Promise<boolean>>()
    .mockImplementationOnce(() => new Promise(done => { resolveFirst = done; }))
    .mockResolvedValueOnce(true);
  const setState = vi.fn();
  const controller = createAgentActivitySync(
    () => (typeof value === 'string' ? activityWrite(value) : value),
    { setState, markStale: vi.fn() },
    () => active,
    expiry,
  );
  try {
    controller.sync();
    active = false;
    value = undefined;
    controller.flush();
    active = true;
    value = 'recovered';
    controller.sync(true);
    resolveFirst(true);
    await Promise.resolve();
    expect(setState.mock.calls).toEqual([['running'], ['recovered']]);

    active = false;
    value = undefined;
    controller.flush();
    await Promise.resolve();
    expect(setState.mock.calls).toEqual([['running'], ['recovered'], [null]]);
  } finally { controller.dispose(); vi.useRealTimers(); }
});

it('does not badge a result that is held in Working until its next automatic run', () => {
  const nowMs = Date.parse('2026-12-23T03:00:00Z');
  const task = session('held', { deviceLinkDeviceId: 'mac-a', lastActivityAt: new Date(nowMs).toISOString() });
  const count = (at: number, phase: 'completed' | 'error' = 'completed') => projectTaskBadgeCounts(
    [task],
    () => ({ sessionId: task.id, phase, compactDetail: '', attention: true }),
    {
      scope: resolveMobileLiveActivityFilterScope({ ...defaultHomeViewPreferences(), taskListMode: 'inbox' }),
      nowMs: at,
      homeMetadata: { ownedSharedSessions: new Set(), autoRuns: () => [{ nextFireAt: nowMs + 300_000 }] },
    },
  ).badgeCount;
  expect(count(nowMs)).toBe(0);
  expect(count(nowMs, 'error')).toBe(1);
  expect(count(nowMs + 360_000)).toBe(1);
});

it('counts a Lead with only a running Worker after its unread result, without changing ordinary running tasks or badges', () => {
  const nowMs = Date.parse('2026-06-10T12:00:00.000Z');
  const lead = session('lead', { title: 'Lead', orcaRole: 'lead', deviceLinkDeviceId: 'mac' });
  const busy = session('busy', { title: 'Busy', deviceLinkDeviceId: 'mac' });
  const activities = new Map<string, RemoteSessionLiveActivity>([
    ['lead', { sessionId: 'lead', phase: 'completed', compactDetail: '', attention: true }],
    ['busy', { sessionId: 'busy', phase: 'completed', compactDetail: '', attention: true }],
  ]);
  const read = (row: RemoteSession) => activities.get(row.id) ?? null;
  const labels = { attention: 'Waiting', running: 'Working', completed: 'Done', error: 'Error' };
  const url = (row: RemoteSession) => `cindy://sessions/${row.id}`;
  const options = {
    nowMs,
    isRunning: (row: RemoteSession) => row.id === busy.id,
    hasRunningWorker: (row: RemoteSession) => row.id === lead.id,
  };
  const status = (rows: RemoteSession[], scope?: ReturnType<typeof resolveMobileLiveActivityFilterScope>) =>
    projectAgentActivity(rows, read, labels, url, 'Outdated', { ...options, scope })?.state.status ?? null;
  expect(status([lead])).toBe('completed');
  expect(status([busy])).toBe('running');
  expect(projectTaskBadgeCounts([lead, busy], read, { nowMs, isRunning: options.isRunning }))
    .toEqual({ waitingCount: 0, unreadCount: 1, runningCount: 1, badgeCount: 1 });
  activities.set(lead.id, { sessionId: lead.id, phase: 'completed', compactDetail: '', attention: false });
  expect(status([lead])).toBe('running');
  expect(status([lead], resolveMobileLiveActivityFilterScope({ ...defaultHomeViewPreferences(), taskListMode: 'inbox' }))).toBe('running');
  activities.set(lead.id, { sessionId: lead.id, phase: 'needs-interaction', compactDetail: '', attention: true });
  expect(status([lead])).toBe('attention');
});
