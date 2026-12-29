import { afterEach, describe, expect, it } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import { groupAssistantSessionIndexKey } from '@/features/bots/botFollowScopes';
import {
  DIALOGUE_FILTER_KEY,
  getSidebarFilterChangeSnapshot,
  loadGroupIm,
  loadHideEmptyProjects,
  loadHideGroupChat,
  loadHideIm,
  loadHideTaskCreated,
  persistCreators,
  persistGroupIm,
  persistHideAutomations,
  persistHideEmptyProjects,
  persistHideGroupChat,
  persistHideIm,
  persistHideTaskCreated,
  persistLastActivity,
  persistPluginSources,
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
  type SidebarTaskAttentionSignals,
  type SidebarVisibilityContext,
} from '../sidebarTaskFilters';
import { sessionRowKey } from '../../sidebar/sessionRowKey';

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
  it('matches any chosen tag on its source device once, intersecting activity and hide rules', () => {
    const work = { id: 'preset:work', name: 'Work', color: 'indigo', revision: 1, favoriteOrder: null } as const;
    const follow = { ...work, id: 'follow', name: 'Follow up' };
    const rows = [
      makeSession({ id: 'both', tags: [work, follow], agentDeviceId: 'other' }),
      makeSession({ id: 'one', tags: [follow] }),
      makeSession({ id: 'remote', deviceLinkDeviceId: 'other', tags: [work] }),
      makeSession({ id: 'automation', source: 'scheduler', tags: [work] }),
      makeSession({ id: 'old', tags: [work], updatedAt: '2026-11-01T00:00:00Z', userSendAt: null }),
      makeSession({ id: 'empty', tags: [] }),
      makeSession({ id: 'legacy' }),
    ];
    const options = { hideAutomations: true, creators: 'all', lastActivity: '1d' } as const;
    const apply = (tags: NonNullable<Parameters<typeof filterSidebarTasks>[1]['tags']>) =>
      filterSidebarTasks(rows, { ...options, tags }, emptyCreators, Date.parse('2026-11-26T12:00:00Z'))
        .map(row => row.id);
    expect(apply([[null, work.id], [null, follow.id]])).toEqual(['both', 'one']);
    expect(apply([['other', work.id], 'untagged'])).toEqual(['remote', 'empty', 'legacy']);
    expect(apply(['untagged'])).toEqual(['empty', 'legacy']);
    expect(apply('all')).toEqual(['both', 'one', 'remote', 'empty', 'legacy']);
  });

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

    const defaultVisible = {
      projects: 'all' as const,
      vendor: 'all' as const,
      lastActivity: 'all' as const,
      creators: 'all' as const,
      hideAutomations: false,
      hideTaskCreated: false,
    };
    expect(sidebarNarrowFilterCount(defaultVisible)).toBe(0);
    expect(sidebarHideCount(defaultVisible)).toBe(0);
    expect(sidebarContentFilterCount(defaultVisible)).toBe(0);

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

  it('keeps tag and group chat filters independent in task lists and badge visibility', () => {
    const work = { id: 'work', name: 'Work', color: 'indigo', revision: 1, favoriteOrder: null } as const;
    const rows = [
      makeSession({ id: 'group', tags: [work], createdBySession: { kind: 'session', sessionId: 'main', groupId: 'g1' } }),
      makeSession({ id: 'tagged', tags: [work] }),
      makeSession({ id: 'plain' }),
    ];
    const check = (tags: SidebarVisibilityContext['rules']['tags'], hideGroupChat: boolean, expected: string[]) => {
      const rules = { ...baseContext().rules, tags, hideGroupChat };
      const ctx = baseContext({ rules });
      expect(filterSidebarTasks(rows, rules, emptyCreators).map(row => row.id)).toEqual(expected);
      expect(rows.filter(row => !isSessionHiddenBySidebarRules(row, ctx)).map(row => row.id)).toEqual(expected);
    };
    check('all', false, ['group', 'tagged', 'plain']);
    check([[null, work.id]], false, ['group', 'tagged']);
    check([[null, work.id]], true, ['tagged']);
    check('all', true, ['tagged', 'plain']);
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

  it.each([
    { projectKey: 'local:/repo', deviceLinkDeviceId: undefined },
    { projectKey: 'device:dev-B:/repo', deviceLinkDeviceId: 'dev-B' },
  ])('keeps a task created in $projectKey visible before its first run', ({ projectKey, deviceLinkDeviceId }) => {
    const task = makeSession({
      id: 'scheduled',
      workingDir: '/tmp/worktree',
      createdBySession: { kind: 'session', sessionId: 'parent' },
      deviceLinkDeviceId,
      userSendAt: null,
      _count: { messages: 0 },
    });
    const context = baseContext({ rules: { ...baseContext().rules, projects: [projectKey] } });
    expect(isSessionHiddenBySidebarRules(task, context)).toBe(false);
    expect(isSessionHiddenBySidebarRules({ ...task, projectDir: '/other' }, context)).toBe(true);
    expect(isSessionHiddenBySidebarRules({ ...task, createdBySession: null }, context)).toBe(true);
    expect(isSessionHiddenBySidebarRules({ ...task, workspaceKind: 'dialogue' }, context)).toBe(true);
  });

  it('keeps badges aligned with tag, project and harness filters while exempting pins', () => {
    const context = baseContext({ pinnedProjectKeys: new Set(['local:/starred']) });
    context.rules.tags = [[null, 'work'], [null, 'follow']];
    context.rules.projects = ['local:/repo'];
    context.rules.vendor = ['cc'];
    const tag = { id: 'work', name: 'Renamed', color: 'red', revision: 4, favoriteOrder: null } as const;
    const tags = [tag, { ...tag, id: 'follow' }];
    const rows = [
      makeSession({ id: 'matches-both', tags }),
      makeSession({ id: 'missing' }),
      makeSession({ id: 'wrong-harness', agentKind: 'codex', tags }),
      makeSession({ id: 'wrong-project', workingDir: '/other', projectDir: '/other', tags }),
      makeSession({ id: 'pinned', pinnedAt: '2026-11-26T10:00:00Z' }),
      makeSession({ id: 'in-pinned-project', projectDir: '/starred', workingDir: '/starred' }),
    ];
    expect([...collectSidebarHiddenSessionIds(rows, context)]).toEqual(['missing', 'wrong-harness', 'wrong-project']);
    expect(sidebarNarrowFilterCount(context.rules)).toBe(3);
    expect(sidebarContentFilterCount(context.rules)).toBe(3);
  });

  it('applies project, dialogue, hidden-project, vendor, lastActivity, and inbox snooze rules', () => {
    const sessions: Session[] = [
      makeSession({ id: 'repo-a-cc', workingDir: '/repo-a', projectDir: '/repo-a', agentKind: 'cc', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'repo-b-cc', workingDir: '/repo-b', projectDir: '/repo-b', agentKind: 'cc', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'repo-a-codex', workingDir: '/repo-a', projectDir: '/repo-a', agentKind: 'codex', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'hidden-proj-task', workingDir: '/removed-repo', projectDir: '/removed-repo', agentKind: 'cc', updatedAt: '2026-11-30T11:00:00.000Z', userSendAt: '2026-11-30T11:00:00.000Z' }),
      makeSession({ id: 'old-task', workingDir: '/repo-a', projectDir: '/repo-a', agentKind: 'cc', updatedAt: '2026-11-20T11:00:00.000Z', userSendAt: '2026-11-20T11:00:00.000Z' }),
    ];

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

  it('filters group bot and group Cindy tasks with hideGroupChat while keeping private buddy tasks visible', () => {
    const groupBotLane = makeSession({ id: 'bot-group-lane', source: 'bot', companion: { id: 'b1', role: 'group' } });
    const groupBotChild = makeSession({
      id: 'bot-group-child',
      source: 'desktop',
      createdBySession: { kind: 'session', sessionId: 'bot-group-lane', botId: 'b1', groupName: 'Product' },
    });
    const unownedGrandchild = makeSession({
      id: 'bot-group-grandchild',
      source: 'desktop',
      createdBySession: { kind: 'session', sessionId: 'bot-group-child' },
    });
    const groupCindyMain = makeSession({ id: 'group-cindy-main', source: 'desktop' });
    const groupCindyChild = makeSession({
      id: 'group-cindy-child',
      source: 'desktop',
      createdBySession: { kind: 'session', sessionId: 'group-cindy-main', groupId: 'group-1', groupName: 'Product' },
    });
    const groupCindyGrandchild = makeSession({
      id: 'group-cindy-grandchild',
      source: 'desktop',
      createdBySession: { kind: 'session', sessionId: 'group-cindy-child', groupId: 'group-1' },
    });
    const privateBuddyChild = makeSession({
      id: 'private-buddy-child',
      source: 'desktop',
      createdBySession: { kind: 'session', sessionId: 'dm-1', botId: 'b1', botName: 'Mimi' },
    });
    const ordinaryTask = makeSession({ id: 'ordinary', source: 'desktop' });
    const allTasks = [
      groupBotLane,
      groupBotChild,
      unownedGrandchild,
      groupCindyMain,
      groupCindyChild,
      groupCindyGrandchild,
      privateBuddyChild,
      ordinaryTask,
    ];

    const creatorIndex = new Map<string, ReadonlySet<string>>([
      [groupAssistantSessionIndexKey(groupCindyMain.id, null), new Set(['group-1'])],
    ]);

    const kept = filterSidebarTasks(
      allTasks,
      { hideAutomations: false, hideIm: false, hideTaskCreated: false, hideGroupChat: true, creators: 'all', lastActivity: 'all' },
      creatorIndex,
    );
    expect(kept.map((s) => s.id)).toEqual(['bot-group-grandchild', 'private-buddy-child', 'ordinary']);

    const pinnedGroupTask = makeSession({
      id: 'pinned-group-task',
      source: 'desktop',
      createdBySession: { kind: 'session', sessionId: 'bot-group-lane', botId: 'b1', groupName: 'Product' },
      pinnedAt: '2026-11-29T00:00:00.000Z',
    });
    const ctx: SidebarVisibilityContext = {
      rules: {
        mode: 'tasks',
        hideAutomations: false,
        hideIm: false,
        hideTaskCreated: false,
        hideGroupChat: true,
        creators: 'all',
        projects: 'all',
        vendor: 'all',
        lastActivity: 'all',
      },
      hiddenProjectKeys: new Set<string>(),
      pinnedProjectKeys: new Set<string>(),
      taskCreatorIndex: creatorIndex,
      localPlatform: 'darwin',
    };
    expect(isSessionHiddenBySidebarRules(groupBotChild, ctx)).toBe(true);
    expect(isSessionHiddenBySidebarRules(groupCindyMain, ctx)).toBe(true);
    expect(isSessionHiddenBySidebarRules(privateBuddyChild, ctx)).toBe(false);
    expect(isSessionHiddenBySidebarRules(pinnedGroupTask, ctx)).toBe(false);
    expect(sidebarHideCount({ creators: 'all', hideAutomations: false, hideIm: false, hideTaskCreated: false, hideGroupChat: true })).toBe(1);

    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    expect(loadHideGroupChat('tasks')).toBe(false);
    expect(loadHideGroupChat('inbox')).toBe(false);
    persistHideGroupChat(true, 'tasks');
    expect(loadHideGroupChat('tasks')).toBe(true);
    expect(loadHideGroupChat('inbox')).toBe(false);
    persistHideGroupChat(true, 'inbox');
    persistHideGroupChat(false, 'tasks');
    expect(loadHideGroupChat('tasks')).toBe(false);
    expect(loadHideGroupChat('inbox')).toBe(true);
  });

  it('keeps manual follow-up desktop tasks visible when hideAutomations is enabled while hiding scheduler tasks', () => {
    const prFollowUp = makeSession({
      id: 'pr-15717',
      title: '#15717 PR follow-up',
      source: 'desktop',
    });
    const remoteFollowUp = makeSession({
      id: 'pr-1961',
      title: '#1961 Remote PR follow-up',
      source: 'desktop',
      deviceLinkDeviceId: 'remote-mac',
    });
    const scheduled = makeSession({
      id: 'sched-daily',
      title: 'Daily digest',
      source: 'scheduler',
    });

    const kept = filterSidebarTasks(
      [prFollowUp, remoteFollowUp, scheduled],
      { hideAutomations: true, creators: 'all', lastActivity: 'all' },
      emptyCreators,
    );
    expect(kept.map((s) => s.id)).toEqual(['pr-15717', 'pr-1961']);

    for (const mode of ['tasks', 'inbox'] as const) {
      const ctx = baseContext({
        rules: { ...baseContext().rules, mode, hideAutomations: true },
      });
      expect(isSessionHiddenBySidebarRules(prFollowUp, ctx)).toBe(false);
      expect(isSessionHiddenBySidebarRules(remoteFollowUp, ctx)).toBe(false);
      expect(isSessionHiddenBySidebarRules(scheduled, ctx)).toBe(true);
    }
  });

  it('keeps task-created sessions visible when awaiting user action or errored under hideTaskCreated in tasks and inbox modes', () => {
    const childOrigin = { kind: 'session' as const, sessionId: 'parent', title: 'Parent' };
    const localPermission = makeSession({ id: 'child-perm', createdBySession: childOrigin });
    const localQuestion = makeSession({ id: 'child-question', createdBySession: childOrigin });
    const localError = makeSession({ id: 'child-error', createdBySession: childOrigin });
    const localUrgent = makeSession({ id: 'child-urgent', createdBySession: childOrigin });
    const localInterrupted = makeSession({
      id: 'child-interrupted',
      createdBySession: childOrigin,
      activeTurnStartedAt: 5_000,
      interruptedTurnStartedAt: 5_000,
      lastTurnEndedAt: 4_000,
    });
    const localFailedWorktree = makeSession({ id: 'child-failed-worktree', createdBySession: childOrigin });
    const localIssueConfirm = makeSession({ id: 'child-issue-confirm', createdBySession: childOrigin });
    const localRunning = makeSession({ id: 'child-running', createdBySession: childOrigin });
    const localDone = makeSession({ id: 'child-done', createdBySession: childOrigin });
    const localStaleError = makeSession({ id: 'child-stale-error', createdBySession: childOrigin });
    const localIdle = makeSession({ id: 'child-idle', createdBySession: childOrigin });
    const remoteAwaiting = makeSession({
      id: 'remote-child-awaiting',
      deviceLinkDeviceId: 'dev-1',
      createdBySession: childOrigin,
    });
    const remoteWaitingRow = makeSession({
      id: 'remote-child-waiting-row',
      deviceLinkDeviceId: 'dev-1',
      createdBySession: childOrigin,
    });
    const remoteFailedSchedule = makeSession({
      id: 'remote-child-failed-schedule',
      deviceLinkDeviceId: 'dev-1',
      createdBySession: childOrigin,
    });
    const remoteError = makeSession({
      id: 'remote-child-error',
      deviceLinkDeviceId: 'dev-1',
      createdBySession: childOrigin,
    });
    const remoteDone = makeSession({
      id: 'remote-child-done',
      deviceLinkDeviceId: 'dev-1',
      createdBySession: childOrigin,
    });
    const remoteCollidingLocalUrgent = makeSession({
      id: 'child-urgent',
      deviceLinkDeviceId: 'dev-1',
      createdBySession: childOrigin,
    });
    const autoAwaiting = makeSession({ id: 'auto-awaiting', source: 'scheduler' });
    const imError = makeSession({ id: 'im-error', source: 'feishu' });

    const remoteActivityMap = new Map([
      ['remote-child-awaiting', { phase: 'needs-interaction' as const, interactionKind: 'permission', attention: true }],
      ['remote-child-error', { phase: 'error' as const, attention: true }],
      ['remote-child-done', { phase: 'completed' as const, attention: true }],
    ]);
    const attention: SidebarTaskAttentionSignals = {
      attentionKinds: new Map([
        ['child-question', 'awaiting'],
        ['child-done', 'done'],
        ['auto-awaiting', 'awaiting'],
        ['im-error', 'error'],
      ]),
      urgentSessionIds: new Set(['child-urgent']),
      localActivities: new Map([
        ['child-perm', { phase: 'needs-interaction', interactionKind: 'permission', attention: true }],
        ['child-error', { phase: 'error', attention: true }],
        ['child-running', { phase: 'running', attention: false }],
        ['child-done', { phase: 'completed', attention: true }],
        ['child-stale-error', { phase: 'error', attention: false }],
      ]),
      remoteActivities: (sessionId) => remoteActivityMap.get(sessionId),
      remoteWaitingRows: new Set([sessionRowKey(remoteWaitingRow)]),
      remoteFailedScheduleRows: new Set([sessionRowKey(remoteFailedSchedule)]),
      failedWorktreeSessionIds: new Set(['child-failed-worktree']),
      pendingIssueConfirmSessionIds: new Set(['child-issue-confirm']),
    };

    const allSessions = [
      localPermission,
      localQuestion,
      localError,
      localUrgent,
      localInterrupted,
      localFailedWorktree,
      localIssueConfirm,
      localRunning,
      localDone,
      localStaleError,
      localIdle,
      remoteAwaiting,
      remoteWaitingRow,
      remoteFailedSchedule,
      remoteError,
      remoteDone,
      remoteCollidingLocalUrgent,
      autoAwaiting,
      imError,
    ];

    const kept = filterSidebarTasks(
      allSessions,
      { hideAutomations: true, hideIm: true, hideTaskCreated: true, creators: 'all', lastActivity: 'all' },
      emptyCreators,
      now,
      attention,
    );
    expect(kept.map((s) => `${s.deviceLinkDeviceId ?? 'local'}:${s.id}`)).toEqual([
      'local:child-perm',
      'local:child-question',
      'local:child-error',
      'local:child-urgent',
      'local:child-interrupted',
      'local:child-failed-worktree',
      'local:child-issue-confirm',
      'dev-1:remote-child-awaiting',
      'dev-1:remote-child-waiting-row',
      'dev-1:remote-child-failed-schedule',
      'dev-1:remote-child-error',
    ]);

    for (const mode of ['tasks', 'inbox'] as const) {
      const hidden = collectSidebarHiddenSessionIds(
        allSessions.filter((s) => s !== remoteCollidingLocalUrgent),
        baseContext({
          rules: {
            ...baseContext().rules,
            mode,
            hideAutomations: true,
            hideIm: true,
            hideTaskCreated: true,
          },
          attention,
        }),
      );
      expect([...hidden].sort()).toEqual([
        'auto-awaiting',
        'child-done',
        'child-idle',
        'child-running',
        'child-stale-error',
        'im-error',
        'remote-child-done',
      ]);
    }
  });

  it('applies pluginSources filter in sidebar visibility matcher and notifies filter subscribers', () => {
    const ordinary = makeSession({ id: 'ordinary', source: 'desktop' });
    const pluginTask = makeSession({
      id: 'plugin-task',
      source: 'plugin-page',
      pluginSession: { instanceId: 'ghost-a', name: 'Ghost A' },
    });
    const pinnedOrdinary = makeSession({
      id: 'pinned-ordinary',
      source: 'desktop',
      pinnedAt: '2026-11-29T00:00:00.000Z',
    });
    const ctx = baseContext({
      rules: {
        ...baseContext().rules,
        pluginSources: [{ instanceId: 'ghost-a', name: 'Ghost A' }],
      },
    });
    expect(isSessionHiddenBySidebarRules(ordinary, ctx)).toBe(true);
    expect(isSessionHiddenBySidebarRules(pluginTask, ctx)).toBe(false);
    expect(isSessionHiddenBySidebarRules(pinnedOrdinary, ctx)).toBe(false);

    const backing = new Map<string, string>();
    const originalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => backing.get(k) ?? null,
        setItem: (k: string, v: string) => { backing.set(k, v); },
        removeItem: (k: string) => { backing.delete(k); },
      },
    });
    try {
      const before = getSidebarFilterChangeSnapshot();
      let notified = 0;
      const unsubscribe = subscribeSidebarFilterChanges(() => { notified += 1; });
      persistPluginSources('owner-a', 'inbox', 'ordinary');
      expect(notified).toBe(1);
      expect(getSidebarFilterChangeSnapshot()).toBe(before + 1);
      unsubscribe();
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
    }
  });

  it('keeps a case-variant Windows UNC task visible under the selected project filter with peer platform known', () => {
    const session = makeSession({
      id: 'unc-task',
      deviceLinkDeviceId: 'windows',
      workingDir: '//SERVER/Share/Repo',
      projectDir: '//SERVER/Share/Repo',
    });
    const scope = {
      localPlatform: 'darwin',
      remotePlatforms: new Map([['windows', { platform: 'win32' }]]),
    };
    const ctx = baseContext({
      localPlatform: scope,
      rules: {
        ...baseContext().rules,
        projects: ['device:windows://server/share/repo'],
      },
    });
    expect(isSessionHiddenBySidebarRules(session, ctx)).toBe(false);
  });

  it('persists hideEmptyProjects default-off and counts it under hide without inflating narrow filters', () => {
    const store = new Map<string, string>();
    const originalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    try {
      const before = getSidebarFilterChangeSnapshot();
      expect(loadHideEmptyProjects()).toBe(false);
      persistHideEmptyProjects(true);
      expect(loadHideEmptyProjects()).toBe(true);
      expect(getSidebarFilterChangeSnapshot()).toBe(before + 1);
      persistHideEmptyProjects(false);
      expect(loadHideEmptyProjects()).toBe(false);
      const filter = {
        projects: 'all' as const,
        vendor: 'all' as const,
        lastActivity: 'all' as const,
        creators: 'all' as const,
        hideAutomations: false,
        hideEmptyProjects: true,
      };
      expect(sidebarNarrowFilterCount(filter)).toBe(0);
      expect(sidebarHideCount(filter)).toBe(1);
      expect(sidebarContentFilterCount(filter)).toBe(1);
      expect(sidebarHideCount({ ...filter, groupBy: 'flat' })).toBe(0);
      expect(sidebarContentFilterCount({ ...filter, groupBy: 'flat' })).toBe(0);
      expect(sidebarHideCount({ ...filter, groupBy: 'flat', manualPinnedOrder: ['task-id'] })).toBe(0);
      expect(sidebarHideCount({ ...filter, groupBy: 'flat', manualPinnedOrder: ['project:local:/repo'] })).toBe(1);
      expect(sidebarContentFilterCount({ ...filter, groupBy: 'flat' }, 'inbox')).toBe(1);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
    }
  });
});
