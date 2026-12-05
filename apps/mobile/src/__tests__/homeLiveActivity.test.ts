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
  resolveMobileLiveActivityFilterScope,
} from '@/widgets/agentActivity';
import { createAgentActivitySync, type AgentActivityRetention } from '@/widgets/agentActivitySync';

function activityWrite(json: string, id = json, workerQuestion = false) {
  return { json, identity: { scopeKey: 'scope', row: { id, deviceLinkDeviceId: 'desktop' }, workerQuestion } };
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

  // Unit: the bridge's production synchronizer must distinguish an unavailable
  // connection from an empty task list. Projection-only tests cannot exercise
  // expiry/recovery or queued callbacks after an account switch (dispose).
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
      vi.advanceTimersByTime(1_000);
      expect(visible).toEqual(['running', 'completed']);
      value = 'another account';
      controller.sync();
      controller.dispose();
      vi.advanceTimersByTime(1_000);
      expect(visible).toEqual(['running', 'completed']);
    } finally { vi.useRealTimers(); }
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

  // Unit: real store -> ActivityKit projection. The previous test incorrectly
  // preferred running over an unread result. Regress the reported 1 unread + 5
  // running case, both result phases, waiting priority, and read acknowledgement.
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

    // 完成未读:条目保留(右槽绿点靠 phase+attention 点亮),运行态收敛为 false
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

    // 出错未读同理(右槽红点)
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

    // 已读(attention=false 的收尾包)→ 条目清除,右槽回落时间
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

  // Unit, mobile Live Activity filter parity: every Mobile Home filter, hide toggle,
  // computer scope, archived-only status, project mute, and Inbox rule must apply to
  // projectAgentActivity while keeping pinned tasks visible (unless device/archived excludes them).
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

    // Hide toggles exclude automation / IM / task-created / teammates, keep pinned, exclude Orca worker,
    // and rank error above completed.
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
      count: 3, // normalErr + normalDone + pinnedAuto
      runningCount: 1, // pinnedAuto
      attentionCount: 0,
    });

    // Selected device excludes tasks (even pinned) on other devices; vendor & lastActivity narrow further.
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

    // Archived-only status hides all active sessions (including pinned).
    const archivedScope = resolveMobileLiveActivityFilterScope({
      ...defaultHomeViewPreferences(),
      statusFilter: 'archived',
    });
    expect(hasActiveMobileLiveActivityFilters(archivedScope)).toBe(true);
    expect(projectAgentActivity([pinnedAuto, normalDone], read, labels, url, 'Outdated', { scope: archivedScope, nowMs }))
      .toBeNull();

    // Project mute suppresses normal completed unread but still surfaces errors/running.
    const mutedAliases: ProjectAliasesByDevice = new Map([
      ['mac-a', { platform: 'darwin', aliases: [], mutedProjects: ['local:/repo/app'] }],
    ]);
    expect(projectAgentActivity([normalDone], read, labels, url, 'Outdated', { projectAliases: mutedAliases, nowMs }))
      .toBeNull();
    expect(projectAgentActivity([normalDone, normalErr], read, labels, url, 'Outdated', { projectAliases: mutedAliases, nowMs })?.state)
      .toMatchObject({ status: 'error', count: 1 });

    // Inbox mode uses inboxFilters independently, excludes snoozed, idle teammate-own tasks, and optimistic completions.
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
      hideAutomations: true, // belongs to tasks mode, must not affect inbox mode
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
      // Unit, #15784 r4810054342: finishing a failed task hides it just like a completed task.
      { scope: inboxScope, nowMs, inboxCompletePreviewIds: new Set([normalDone.id, normalErr.id]) },
    )?.state).toMatchObject({ status: 'running', title: 'Nightly run', count: 1 });
  });
});

// Unit, #13216. Continuous disconnection can re-read native expiry on every
// completed store event. A read from before recovery must never end a new task.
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
