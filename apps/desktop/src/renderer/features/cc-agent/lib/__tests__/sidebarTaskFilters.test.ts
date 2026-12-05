/**
 * 测试价值
 * - 生产入口与可观察结果：filterSidebarTasks、sidebarContentFilterCount 与 loadHideTaskCreated /
 *   persistHideTaskCreated，断言侧栏筛选隐藏哪些任务及生效维度计数。
 * - Bug／规则依据：修复「隐藏自动化任务」此前只判断 source === 'scheduler' 导致漏掉历史 `[Schedule] `
 *   前缀任务与伙伴例行任务（companion.role === 'routine'）的缺陷，并验证新增「隐藏由其他任务创建的任务」筛选。
 * - 现有覆盖缺口：sidebarTaskFilters.ts 此前无独立单测覆盖 legacy [Schedule] 与伙伴例行任务。
 * - 最小失败输入：包含普通任务、scheduler、legacy `[Schedule] `、伙伴例行（带/不带 routineId）、
 *   伙伴普通对话、createdBySession 任务和 orcaRemoteLead 任务的最小列表。
 * - tier：unit（纯内存，无 React/DOM）。
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { taskCreatorProjectKey, taskCreatorSessionKey } from '@/features/bots/botFollowScopes';
import { getRemoteScheduleIndex, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { projectScheduleSidebarIndex } from '@/features/scheduler/lib/projectScheduleSidebarIndex';
import {
  DIALOGUE_FILTER_KEY,
  type FilterCreators,
  getSidebarFilterChangeSnapshot,
  loadGroupIm,
  loadHideIm,
  loadHideTaskCreated,
  persistCreators,
  persistGroupIm,
  persistHideAutomations,
  persistHideIm,
  persistHideTaskCreated,
  persistLastActivity,
  persistProjects,
  persistVendor,
  sidebarContentFilterCount,
  sidebarHideCount,
  sidebarNarrowFilterCount,
  subscribeSidebarFilterChanges,
} from '../../hooks/helpers/sidebarFilterCore';
import {
  collectSidebarHiddenSessionIds,
  filterSidebarTasks,
  isSessionHiddenBySidebarRules,
  type SidebarVisibilityContext,
} from '../sidebarTaskFilters';
import { persistentProjectsForSidebar } from '../projectGrouping';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    userId: '',
    title: overrides.id,
    workingDir: '/repo',
    projectDir: '/repo',
    workspaceKind: 'project',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'ask',
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: '2026-11-26T10:00:00.000Z',
    agentKind: 'cc',
    source: 'desktop',
    orcaRole: null,
    parentSessionId: null,
    forkedAtMessageId: null,
    worktreePath: null,
    usedProjectContext: false,
    extraDirs: [],
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    ...overrides,
  };
}

const emptyCreators = new Map<string, ReadonlySet<string>>();

describe('filterSidebarTasks', () => {
  it('hides scheduler, legacy [Schedule] prefix, and teammate routine tasks when hideAutomations is enabled', () => {
    const tasks: Session[] = [
      makeSession({ id: 'user-task', title: 'Normal work' }),
      makeSession({ id: 'sched-source', title: 'Daily digest', source: 'scheduler' }),
      makeSession({ id: 'sched-legacy', title: '[Schedule] Nightly build', source: 'desktop' }),
      makeSession({
        id: 'bot-routine',
        title: 'Morning check',
        source: 'bot',
        companion: { id: 'bot-1', role: 'routine', routineId: 'r-1' },
      }),
      makeSession({
        id: 'bot-routine-legacy-host',
        title: 'Legacy routine',
        source: 'bot',
        companion: { id: 'bot-1', role: 'routine' },
      }),
      makeSession({
        id: 'bot-convo',
        title: 'Chat with buddy',
        source: 'bot',
        companion: { id: 'bot-1', role: 'conversation' },
      }),
      makeSession({
        id: 'task-created',
        title: 'PR #42',
        createdBySession: { kind: 'session', sessionId: 'user-task', title: 'Normal work' },
      }),
    ];

    const filtered = filterSidebarTasks(
      tasks,
      { hideAutomations: true, hideTaskCreated: false, creators: 'all', lastActivity: 'all' },
      emptyCreators,
    );
    expect(filtered.map((s) => s.id)).toEqual(['user-task', 'bot-convo', 'task-created']);
  });

  it('hides only task-created sessions when hideTaskCreated is enabled, preserving user and remote Orca Worker tasks', () => {
    const tasks: Session[] = [
      makeSession({ id: 'user-task' }),
      makeSession({
        id: 'task-created',
        createdBySession: { kind: 'session', sessionId: 'user-task', title: 'Parent work' },
      }),
      makeSession({
        id: 'orca-remote-worker',
        orcaRemoteLead: {
          leadDeviceId: 'dev-a',
          leadDeviceName: 'Office Mac',
          leadSessionId: 'lead-1',
          leadTitle: 'Team Lead',
          workerLabel: 'worker-a',
        },
      }),
    ];

    const filtered = filterSidebarTasks(
      tasks,
      { hideAutomations: false, hideTaskCreated: true, creators: 'all', lastActivity: 'all' },
      emptyCreators,
    );
    expect(filtered.map((s) => s.id)).toEqual(['user-task', 'orca-remote-worker']);
  });
});

describe('hideTaskCreated persistence and filter count', () => {
  const originalStorage = globalThis.localStorage;
  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
  });

  it('persists hideTaskCreated independently for tasks and inbox modes and counts it in active filters', () => {
    const backing = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => { backing.set(k, v); },
        removeItem: (k: string) => { backing.delete(k); },
      },
    });

    expect(loadHideTaskCreated('tasks')).toBe(false);
    expect(loadHideTaskCreated('inbox')).toBe(false);
    persistHideTaskCreated(true, 'tasks');
    expect(loadHideTaskCreated('tasks')).toBe(true);
    expect(loadHideTaskCreated('inbox')).toBe(false);
    persistHideTaskCreated(true, 'inbox');
    persistHideTaskCreated(false, 'tasks');
    expect(loadHideTaskCreated('tasks')).toBe(false);
    expect(loadHideTaskCreated('inbox')).toBe(true);

    const hideOnly = {
      projects: 'all' as const,
      vendor: 'all' as const,
      lastActivity: 'all' as const,
      creators: 'none' as const,
      hideAutomations: true,
      hideTaskCreated: true,
    };
    expect(sidebarNarrowFilterCount(hideOnly)).toBe(0);
    expect(sidebarHideCount(hideOnly)).toBe(3);
    expect(sidebarContentFilterCount(hideOnly)).toBe(3);

    const combined = {
      ...hideOnly,
      projects: ['local:/repo'],
      creators: ['cindy'],
    };
    expect(sidebarNarrowFilterCount(combined)).toBe(2);
    expect(sidebarHideCount(combined)).toBe(2);
    expect(sidebarContentFilterCount(combined)).toBe(4);
  });

  // 测试价值
  // - 生产入口与可观察结果：subscribeSidebarFilterChanges + persist*；断言主窗常驻灵动岛同步可即时感知侧栏筛选变更。
  // - 需求依据：侧栏筛选持久化在 localStorage（同窗写入不触发 storage 事件），需通过订阅通知常驻同步 hook。
  // - 现有覆盖缺口：此前无筛选变更订阅机制与单测。
  // - 最小失败输入：依次调用 persistHideAutomations / persistHideTaskCreated / persistCreators / persistProjects /
  //   persistVendor / persistLastActivity 后取消订阅；tier=unit。
  it('notifies subscribers whenever content filter preferences are persisted', () => {
    const backing = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => { backing.set(k, v); },
        removeItem: (k: string) => { backing.delete(k); },
      },
    });
    const before = getSidebarFilterChangeSnapshot();
    let calls = 0;
    const unsubscribe = subscribeSidebarFilterChanges(() => { calls += 1; });
    persistHideAutomations(true, 'tasks');
    persistHideTaskCreated(true, 'tasks');
    persistCreators('none', 'owner-1', 'tasks');
    persistProjects(['local:/repo'], 'owner-1', 'tasks');
    persistVendor(['codex'], 'tasks');
    persistLastActivity('7d', 'tasks');
    expect(calls).toBe(6);
    expect(getSidebarFilterChangeSnapshot()).toBe(before + 6);
    unsubscribe();
    persistHideAutomations(false, 'tasks');
    expect(calls).toBe(6);
  });
});

// 测试价值
// - 生产入口与可观察结果：isSessionHiddenBySidebarRules / collectSidebarHiddenSessionIds，断言任务列表与收件箱两套模式下的隐藏集合。
// - 需求依据：灵动岛与左侧栏采用同一套隐藏、筛选、置顶豁免、隐藏项目转对话与收件箱稍后处理口径。
// - 现有覆盖缺口：sidebarTaskFilters.test.ts 此前只测 filterSidebarTasks，未覆盖项目/Harness/置顶豁免/隐藏项目与收件箱 snooze 组合。
// - 最小失败输入：覆盖自动化、AI 创建、伙伴任务、置顶会话、置顶项目、已移除项目、Harness、活跃时间与稍后处理的最小会话集；tier=unit。
describe('isSessionHiddenBySidebarRules', () => {
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const baseContext = (overrides: Partial<SidebarVisibilityContext> = {}): SidebarVisibilityContext => ({
    rules: {
      mode: 'tasks',
      hideAutomations: false,
      hideTaskCreated: false,
      creators: 'all',
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
    },
    hiddenProjectKeys: new Set(),
    pinnedProjectKeys: new Set(),
    taskCreatorIndex: emptyCreators,
    localPlatform: 'darwin',
    now,
    ...overrides,
  });

  it('hides automations, task-created, and teammate tasks while exempting pinned tasks and pinned projects', () => {
    const sessions: Session[] = [
      makeSession({ id: 'normal', title: 'Normal' }),
      makeSession({ id: 'auto', title: 'Daily', source: 'scheduler' }),
      makeSession({ id: 'auto-pinned', title: 'Pinned Daily', source: 'scheduler', pinnedAt: '2026-11-29T00:00:00.000Z' }),
      makeSession({
        id: 'child',
        title: 'AI child',
        createdBySession: { kind: 'session', sessionId: 'normal', title: 'Normal' },
      }),
      makeSession({
        id: 'child-in-pinned-proj',
        title: 'Child in pinned repo',
        workingDir: '/pinned-repo',
        projectDir: '/pinned-repo',
        createdBySession: { kind: 'session', sessionId: 'normal', title: 'Normal' },
      }),
      makeSession({
        id: 'teammate-routine',
        title: 'Bot routine',
        source: 'bot',
        companion: { id: 'bot-1', role: 'routine' },
      }),
    ];

    const hidden = collectSidebarHiddenSessionIds(sessions, baseContext({
      rules: {
        mode: 'tasks',
        hideAutomations: true,
        hideTaskCreated: true,
        creators: 'none',
        projects: 'all',
        vendor: 'all',
        lastActivity: 'all',
      },
      pinnedProjectKeys: new Set(['local:/pinned-repo']),
    }));

    expect([...hidden].sort()).toEqual(['auto', 'child', 'teammate-routine']);
  });

  it('applies project, dialogue, hidden-project, vendor, lastActivity, and inbox snooze rules', () => {
    const sessions: Session[] = [
      makeSession({ id: 'repo-a-cc', workingDir: '/repo-a', projectDir: '/repo-a', agentKind: 'cc', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'repo-b-cc', workingDir: '/repo-b', projectDir: '/repo-b', agentKind: 'cc', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'repo-a-codex', workingDir: '/repo-a', projectDir: '/repo-a', agentKind: 'codex', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'hidden-proj-task', workingDir: '/removed-repo', projectDir: '/removed-repo', agentKind: 'cc', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'old-task', workingDir: '/repo-a', projectDir: '/repo-a', agentKind: 'cc', updatedAt: '2026-11-20T11:00:00.000Z', userSendAt: '2026-11-20T11:00:00.000Z' }),
    ];

    // Hidden project task is normalized as dialogue: visible when DIALOGUE_FILTER_KEY is selected.
    const hidden = collectSidebarHiddenSessionIds(sessions, baseContext({
      rules: {
        mode: 'tasks',
        hideAutomations: false,
        hideTaskCreated: false,
        creators: 'all',
        projects: ['local:/repo-a', DIALOGUE_FILTER_KEY],
        vendor: ['cc'],
        lastActivity: '1d',
      },
      hiddenProjectKeys: new Set(['local:/removed-repo']),
    }));
    expect([...hidden].sort()).toEqual(['old-task', 'repo-a-codex', 'repo-b-cc']);

    // Inbox mode hides snoozed non-pinned tasks, while tasks mode does not.
    const snoozed = makeSession({
      id: 'snoozed-task',
      snoozedUntil: '2026-11-30T18:00:00.000Z',
    });
    expect(isSessionHiddenBySidebarRules(snoozed, baseContext())).toBe(false);
    expect(isSessionHiddenBySidebarRules(snoozed, baseContext({
      rules: { ...baseContext().rules, mode: 'inbox' },
    }))).toBe(true);
    expect(isSessionHiddenBySidebarRules(
      { ...snoozed, pinnedAt: '2026-11-29T00:00:00.000Z' },
      baseContext({ rules: { ...baseContext().rules, mode: 'inbox' } }),
    )).toBe(false);
  });

  // Unit: hideIm filters all 4 IM origins while keeping desktop, plain plugin, internal bot group, and pinned tasks visible;
  // tasks and inbox modes persist hideIm independently and groupIm defaults on.
  it('filters IM tasks across all origins with hideIm and persists hideIm per mode', () => {
    const tasks: Session[] = [
      makeSession({ id: 'desktop', source: 'desktop' }),
      makeSession({ id: 'personal-feishu', source: 'feishu' }),
      makeSession({ id: 'official-x', source: 'x' }),
      makeSession({ id: 'official-slack', source: 'desktop', imChannel: 'slack' }),
      makeSession({ id: 'plugin-wechat', source: 'plugin', imChannel: 'wechat' }),
      makeSession({ id: 'plugin-plain', source: 'plugin' }),
      makeSession({ id: 'bot-im', source: 'bot', companion: { id: 'b1', role: 'channel', channel: 'telegram' } }),
      makeSession({ id: 'bot-group', source: 'bot', companion: { id: 'b1', role: 'group' } }),
    ];

    const kept = filterSidebarTasks(
      tasks,
      { hideAutomations: false, hideIm: true, hideTaskCreated: false, creators: 'all', lastActivity: 'all' },
      emptyCreators,
    );
    expect(kept.map((s) => s.id)).toEqual(['desktop', 'plugin-plain', 'bot-group']);

    // Pinned IM task remains visible even when hideIm is enabled.
    const pinnedIm = makeSession({ id: 'pinned-wechat', source: 'plugin', imChannel: 'wechat', pinnedAt: '2026-11-29T00:00:00.000Z' });
    const ctx = {
      rules: {
        mode: 'tasks' as const,
        hideAutomations: false,
        hideIm: true,
        hideTaskCreated: false,
        creators: 'all' as const,
        projects: 'all' as const,
        vendor: 'all' as const,
        lastActivity: 'all' as const,
      },
      hiddenProjectKeys: new Set<string>(),
      pinnedProjectKeys: new Set<string>(),
      taskCreatorIndex: emptyCreators,
      localPlatform: 'darwin',
    };
    expect(isSessionHiddenBySidebarRules(tasks[4], ctx)).toBe(true);
    expect(isSessionHiddenBySidebarRules(pinnedIm, ctx)).toBe(false);
    expect(sidebarHideCount({ creators: 'all', hideAutomations: false, hideIm: true, hideTaskCreated: false })).toBe(1);

    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    expect(loadGroupIm()).toBe(true);
    persistGroupIm(false);
    expect(loadGroupIm()).toBe(false);

    expect(loadHideIm('tasks')).toBe(false);
    expect(loadHideIm('inbox')).toBe(false);
    persistHideIm(true, 'tasks');
    expect(loadHideIm('tasks')).toBe(true);
    expect(loadHideIm('inbox')).toBe(false);
    persistHideIm(true, 'inbox');
    persistHideIm(false, 'tasks');
    expect(loadHideIm('tasks')).toBe(false);
    expect(loadHideIm('inbox')).toBe(true);
  });

  // Unit: hideAutomations hides desktop sessions whose latest visible user turn was sent by an automation
  // (e.g. PR follow-up schedules) while keeping human-replied desktop sessions visible.
  it('hides automation-sent desktop tasks when hideAutomations is enabled', () => {
    const prFollowUp = makeSession({
      id: 'pr-15717',
      title: '#15717 PR follow-up',
      source: 'desktop',
      lastUserTurnFromAutomation: true,
    });
    const humanReplied = makeSession({
      id: 'human-1',
      title: 'Human chat',
      source: 'desktop',
      lastUserTurnFromAutomation: false,
    });

    const kept = filterSidebarTasks(
      [prFollowUp, humanReplied],
      { hideAutomations: true, creators: 'all', lastActivity: 'all' },
      emptyCreators,
    );
    expect(kept.map((s) => s.id)).toEqual(['human-1']);

    const ctx = baseContext({
      rules: { ...baseContext().rules, hideAutomations: true },
    });
    expect(isSessionHiddenBySidebarRules(prFollowUp, ctx)).toBe(true);
    expect(isSessionHiddenBySidebarRules(humanReplied, ctx)).toBe(false);
  });
  // Unit: an old host omits the origin, so the real remote schedule mirror must
  // keep the task hidden only while the current binding is active and has run.
  it('filters an older host follow-up from the sidebar and its visibility projection', () => {
    const deviceId = 'old-host';
    const oldTask = makeSession({ id: 'old-task', source: 'desktop', deviceLinkDeviceId: deviceId });
    const human = { ...oldTask, lastUserTurnFromAutomation: false };
    const canonical = { ...oldTask, companion: { id: 'companion', role: 'canonical' as const } };
    const binding = {
      id: 'schedule', name: 'PR follow-up', status: 'active' as const,
      targetSessionId: oldTask.id, cronExpr: '* * * * *', manual: false,
    };
    const visible = (task: Session) => filterSidebarTasks([task], {
      hideAutomations: true, creators: 'all', lastActivity: 'all',
      remoteScheduleIndex: getRemoteScheduleIndex(),
    }, emptyCreators);
    remoteProjectsStore.setDeviceSessions(deviceId, 'Old host', [oldTask]);
    try {
      remoteProjectsStore.setDeviceScheduleBindings(deviceId, [binding]);
      expect(visible(oldTask)).toEqual([oldTask]);
      const read = remoteProjectsStore.beginDeviceScheduleIndexRead(deviceId);
      read.commit(projectScheduleSidebarIndex([{
        runId: 'run', scheduleId: binding.id, scheduleName: binding.name,
        scheduleStatus: 'active', sessionId: oldTask.id, status: 'success', firedAt: 1,
      }]));
      read.release();

      expect(visible(oldTask)).toEqual([]);
      expect(visible(human)).toEqual([human]);
      expect(visible(canonical)).toEqual([canonical]);
      const { rules } = baseContext();
      for (const mode of ['tasks', 'inbox'] as const) {
        expect(isSessionHiddenBySidebarRules(oldTask, baseContext({
          rules: { ...rules, mode, hideAutomations: true },
          remoteScheduleIndex: getRemoteScheduleIndex(),
        }))).toBe(true);
      }

      remoteProjectsStore.setDeviceScheduleBindings(deviceId, [{ ...binding, status: 'paused' }]);
      expect(visible(oldTask)).toEqual([oldTask]);
    } finally {
      remoteProjectsStore.removeDevice(deviceId);
    }
  });

});

/**
 * 测试价值（伙伴筛选）
 * - 生产入口与可观察结果：CCAgentSidebarUpper 在分组前用 filterSidebarTasks 过滤任务列表和收件箱，
 *   用 persistentProjectsForSidebar 决定持久项目；agent island 与隐藏计数用 collectSidebarHiddenSessionIds。
 * - Bug：「筛选 → 伙伴」选某一个伙伴后，普通任务和普通项目从侧栏消失，只剩该伙伴的内容。
 *   规则：伙伴筛选只管伙伴的项目和任务，普通项目和普通任务不受它影响（与「都不显示」的现有行为一致）。
 * - 现有覆盖缺口：只测了「都不显示」，没有测选具体伙伴。
 * - 最小失败输入：一个普通任务 + 两个伙伴各自项目里的任务 + 一个伙伴开在普通项目里的任务，选其中一个伙伴。
 * - tier：unit（纯内存）。
 */
describe('teammate filter only narrows teammate content', () => {
  const owners = '/Users/me/owners/o1/bots';
  const PATROL = `${owners}/patrol/workspace`;
  const NOTE = `${owners}/note/workspace`;
  const sessions = [
    makeSession({ id: 'user-app', workingDir: '/work/app', projectDir: '/work/app' }),
    makeSession({ id: 'cindy-in-app', workingDir: '/work/app', projectDir: '/work/app' }),
    makeSession({ id: 'patrol-task', workingDir: PATROL, projectDir: PATROL }),
    makeSession({ id: 'note-task', workingDir: NOTE, projectDir: NOTE }),
  ];
  const index = new Map<string, ReadonlySet<string>>([
    [taskCreatorProjectKey('patrol'), new Set(['patrol'])],
    [taskCreatorProjectKey('note'), new Set(['note'])],
    [taskCreatorSessionKey('cindy-in-app'), new Set(['cindy'])],
  ]);
  const visible = (creators: FilterCreators) =>
    filterSidebarTasks(sessions, { hideAutomations: false, creators, lastActivity: 'all' }, index)
      .map((session) => session.id);

  it.each([
    ['all', 'all', ['user-app', 'cindy-in-app', 'patrol-task', 'note-task']],
    ['none', 'none', ['user-app']],
    ['one teammate', ['patrol'], ['user-app', 'patrol-task']],
    ['a teammate that opened a task in an ordinary project', ['cindy'], ['user-app', 'cindy-in-app']],
  ] as const)('%s keeps ordinary tasks and only the chosen teammates\' tasks', (_, creators, expected) => {
    expect(visible(typeof creators === 'string' ? creators : [...creators])).toEqual(expected);
  });

  it('hides the same tasks in the sidebar visibility projection', () => {
    const hidden = collectSidebarHiddenSessionIds(sessions, {
      rules: {
        mode: 'tasks', hideAutomations: false, hideTaskCreated: false,
        creators: ['patrol'], projects: 'all', vendor: 'all', lastActivity: 'all',
      },
      hiddenProjectKeys: new Set(),
      pinnedProjectKeys: new Set(),
      taskCreatorIndex: index,
      localPlatform: 'darwin',
    });
    expect([...hidden].sort()).toEqual(['cindy-in-app', 'note-task']);
  });

  it('keeps ordinary registered projects and drops teammate folders when a teammate is chosen', () => {
    const projects = [
      { workingDir: '/work/empty', lastUsedAt: '2026-11-01T00:00:00.000Z', knownAgentKinds: [] },
      { workingDir: PATROL, lastUsedAt: '2026-11-01T00:00:00.000Z', knownAgentKinds: [] },
    ];
    const dirs = (creators: 'all' | 'none' | readonly string[]) =>
      persistentProjectsForSidebar(projects, creators, null).map((project) => project.workingDir);
    expect(dirs('all')).toEqual(['/work/empty', PATROL]);
    expect(dirs(['patrol'])).toEqual(['/work/empty']);
    expect(dirs('none')).toEqual(['/work/empty']);
    expect(persistentProjectsForSidebar(projects, ['patrol'], 1)).toEqual([]);
  });
});
