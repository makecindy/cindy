import { beforeAll, describe, expect, it } from 'vitest';
import { i18n } from '@/i18n';
import {
  buildGroupedHomeRows,
  buildHomeSections,
  buildInboxHomeSections,
  buildMixedHomeRows,
  movePinnedItem,
  reorderPinnedItemByDropIndex,
  HOME_MAIN_SECTION_KEY,
  homeFolderRowsShareRenderData,
  homeRowsShareRenderData,
  homeRowBefore,
  mergeAutomationItems,
  withMergedAutomationPriority,
} from '@/session/homeSections';
import { buildMobileHomePresentation, excludeOrcaWorkerSessions, type MobileHomePresentation, type MobileHomeProjectGroup } from '@/session/mobileHome';
import { projectOrcaQuestionRows } from '@/session/orcaQuestionRows';
import type { RemoteSession } from '@/session/types';
import type { RemoteSessionListItem } from '@/session/sessionList';
import { collectHomePriorityContext, collectInboxHomePriorityContext } from '@/session/homeListPriority';
import { groupAutomationListItems } from '@cindy/maker-shared/session-list';
import { orcaLeadSessionKey } from '@cindy/maker-shared/orca-team';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function listItem(id: string, lastActivityAt: string): RemoteSessionListItem {
  return { session: { id }, lastActivityAt, pendingInteractionCount: 0 } as unknown as RemoteSessionListItem;
}

function projectGroup(
  key: string,
  latestActivityAt: string,
  sessions: RemoteSessionListItem[],
): MobileHomeProjectGroup {
  return { key, latestActivityAt, sessions, sessionCount: sessions.length } as unknown as MobileHomeProjectGroup;
}

function presentation(over: Partial<MobileHomePresentation>): MobileHomePresentation {
  return { pinned: [], chats: [], projects: [], ...over } as unknown as MobileHomePresentation;
}

describe('Orca question recovery through inbox grouping', () => {
  const now = Date.parse('2026-12-17T08:00:00Z');
  const lead: RemoteSession = {
    id: 'question-lead', title: 'Lead', userId: 'user', workingDir: null, workspaceKind: 'dialogue',
    model: 'gpt-5', effort: 'medium', permissionMode: 'default', fastMode: false,
    status: 'active', agentKind: 'codex', userSendAt: null, orcaRole: 'lead', deviceLinkDeviceId: 'mac',
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(),
  };
  const worker: RemoteSession = { ...lead, id: 'question-worker', title: 'Worker', orcaRole: 'worker', orcaLeadSessionId: lead.id };
  function build(sessions: RemoteSession[], asking: ReadonlySet<string>, legacy = false) {
    const projection = projectOrcaQuestionRows(sessions, {
      getPendingInteractions: () => [],
      getSessionLiveActivity: id => asking.has(id) ? {
        sessionId: id, phase: 'needs-interaction', compactDetail: '',
        ...(legacy ? {} : { interactionKind: 'ask_user_question' }),
      } : null,
    });
    const home = buildMobileHomePresentation({
      inboxMode: true, now, selectedDeviceId: null, statusFilter: 'all', unnamedLabel: 'Task',
      devices: [{ deviceId: 'mac', name: 'Mac', canOpen: true }],
      sessions: excludeOrcaWorkerSessions(sessions, projection.visibleWorkers),
      pendingInteractionIndex: projection.pendingCounts,
    });
    const items = [...home.chats, ...home.projects.flatMap(project => project.sessions), ...home.pinned];
    const priority = collectInboxHomePriorityContext(items, new Set(), {
      heldPriorityRanks: new Map(), recentlyViewedAtMs: new Map(),
    });
    const sections = buildInboxHomeSections(home, new Set(), priority, now);
    const pending = sections.find(section => section.key === 'inbox-inbox')!;
    return { projection, count: pending.count, ids: pending.data.flatMap(row => row.kind === 'session' ? [row.item.session.id] : []) };
  }
  it.each([
    { name: 'missing lead id', sessions: [{ ...worker, orcaLeadSessionId: undefined }, lead] },
    { name: 'absent lead', sessions: [worker] },
    { name: 'archived lead', sessions: [worker, { ...lead, status: 'archived' as const }] },
    { name: 'lead on another device', sessions: [worker, { ...lead, deviceLinkDeviceId: 'other-mac' }] },
    { name: 'legacy needs-interaction without a kind', sessions: [worker], legacy: true },
    { name: 'persisted question flag', sessions: [{ ...worker, orcaHasPendingQuestion: true }], flagOnly: true },
  ])('keeps the unanswered Worker in Inbox with $name', ({ sessions, legacy, flagOnly }) => {
    const result = build(sessions, new Set(flagOnly ? [] : [worker.id]), legacy);
    expect(result.projection.visibleWorkers.has(worker.id)).toBe(true);
    expect(result.ids).toContain(worker.id);
    expect(result.count).toBe(result.ids.length);
  });
  it('shows only the active Lead, opens its Worker question and stops duplicating a recovered row when metadata arrives', () => {
    const asking = new Set([worker.id]);
    const recovered = build([{ ...worker, orcaLeadSessionId: undefined }, lead], asking);
    expect(recovered.ids).toContain(worker.id);
    const repaired = build([worker, lead], asking);
    expect(repaired.ids).toEqual([lead.id]);
    expect(repaired.count).toBe(1);
    expect(repaired.projection.workerTargets.get(lead.id)).toBe(worker);
    expect(repaired.projection.pendingCounts.get(lead.id)).toBe(1);
    const answered = build([worker, lead], new Set());
    expect(answered.ids).toEqual([lead.id]);
    expect(answered.projection.workerTargets.has(lead.id)).toBe(false);
    expect(build([worker], new Set()).ids).toEqual([]);
  });
  it.each([
    { name: 'authoritatively answered', session: { ...worker, orcaHasPendingQuestion: false }, asking: true },
    { name: 'released remote Worker', session: { ...worker, orcaRemoteLead: {
      leadSessionId: lead.id, leadDeviceId: 'mac', leadDeviceName: 'Mac', leadTitle: 'Lead',
      workerLabel: 'worker', releasedAt: now,
    } }, asking: true },
    { name: 'ordinary Worker without a question', session: worker, asking: false },
  ])('keeps $name hidden after Inbox grouping', ({ session, asking }) => {
    const result = build([session], new Set(asking ? [worker.id] : []));
    expect(result.ids).toEqual([]);
    expect(result.count).toBe(0);
  });
});

describe('buildHomeSections', () => {
  it('orders projects by the newest creation time including grouped runs, breaking ties by key', () => {
    const task = (id: string, createdAt: string) => {
      const item = listItem(id, '2026-06-01T00:00:00Z');
      item.session.createdAt = createdAt;
      return item;
    };
    const automation = task('bundle', '2026-05-01');
    const run = task('run', '2026-06-03T02:00:00+02:00');
    automation.automationGroup = {
      key: 'bundle', baseKey: 'bundle', title: 'Recurring task', sessionCount: 1, items: [run],
      primarySessionId: 'run', sessionIds: ['run'], children: [],
    };
    const beta = projectGroup('beta', '', [task('c', 'invalid'), task('b', '2026-06-03T00:00:00Z'), task('a', '2026-06-03')]);
    const alpha = projectGroup('alpha', '', [task('old', '2026-05-05'), automation]);
    const rows = buildGroupedHomeRows(presentation({ projects: [beta, alpha] }), { sortBy: 'created' });
    expect(rows.map(row => row.key)).toEqual(['alpha', 'beta']);
    expect(rows.map(row => row.kind === 'project' && row.project.sessions.map(item => item.session.id)))
      .toEqual([['bundle', 'old'], ['a', 'b', 'c']]);
    expect(beta.sessions.map(item => item.session.id)).toEqual(['c', 'b', 'a']);
  });

  it('keeps dialogue group keys distinct across computers', () => {
    const chats = ['a', 'b'].map(id => {
      const item = listItem(id, '2026-06-02T00:00:00Z');
      return { ...item, session: { ...item.session, deviceLinkDeviceId: id } };
    });
    const home = presentation({ chats, deviceFilters: [] });
    const open = buildHomeSections(home, true, false, { groupDevice: true, groupDialogue: true });
    expect(open.map(s => s.data[0]?.key)).toEqual(['device:a:dialogue', 'device:b:dialogue']);
  });

  it('restores manual pin order after sorting the same pins by recent activity', () => {
    const home = presentation({ pinned: [
      listItem('old', '2026-06-01T00:00:00Z'), listItem('new', '2026-06-02T00:00:00Z'),
    ] });
    const pinnedOrder = movePinnedItem([], [...home.pinned].reverse(), 'old', -1)!;
    for (const pinnedSort of ['manual', 'activity', 'manual'] as const) {
      const [pins] = buildHomeSections(home, false, false, { pinnedSort, pinnedOrder });
      expect(pins.data.map(row => row.key)).toEqual(pinnedSort === 'activity'
        ? ['pinned:new', 'pinned:old'] : ['pinned:old', 'pinned:new']);
    }
  });

  it('moves a re-pinned task ahead of its previous manual position', () => {
    const pin = (id: string, date: string) => {
      const item = listItem(id, date);
      return { ...item, session: { ...item.session, pinnedAt: date } };
    };
    const a = pin('a', '2026-06-01'), b = pin('b', '2026-06-02');
    const pinnedOrder = movePinnedItem([], [b, a], 'a', -1)!;
    const rows = (pinned: RemoteSessionListItem[]) => buildHomeSections(presentation({ pinned }),
      false, false, { pinnedOrder })[0].data.map(row => row.key);
    expect(rows([a, b])).toEqual(['pinned:a', 'pinned:b']);
    expect(rows([a, pin('b', '2026-06-03')])).toEqual(['pinned:b', 'pinned:a']);
  });

  it('reorders pinned tasks by drop index while preserving hidden-device slots and dropping stale generations', () => {
    const pin = (id: string, date: string) => {
      const item = listItem(id, date);
      return { ...item, session: { ...item.session, pinnedAt: date } };
    };
    const a = pin('a', '2026-06-03');
    const b = pin('b', '2026-06-02');
    const c = pin('c', '2026-06-01');
    const key = (id: string, date: string) => `${id}\0${date}`;
    const hiddenOtherDevice = key('other', '2026-06-02');
    const staleA = key('a', '2026-05-01');
    const initial = [staleA, key('a', '2026-06-03'), hiddenOtherDevice, key('b', '2026-06-02'), key('c', '2026-06-01')];

    expect(reorderPinnedItemByDropIndex(initial, [a, b, c], 'a', 0)).toBeNull();

    const movedDown = reorderPinnedItemByDropIndex(initial, [a, b, c], 'a', 2)!;
    expect(movedDown).toEqual([key('b', '2026-06-02'), hiddenOtherDevice, key('c', '2026-06-01'), key('a', '2026-06-03')]);
    const [pins] = buildHomeSections(presentation({ pinned: [a, b, c] }), false, false, {
      pinnedSort: 'manual',
      pinnedOrder: movedDown,
    });
    expect(pins.data.map((row) => row.key)).toEqual(['pinned:b', 'pinned:c', 'pinned:a']);
  });

  it('置顶收起时保留分区但清空 data(表头照常渲染,只折叠下属会话)', () => {
    const home = presentation({
      pinned: [listItem('p1', '2026-06-02T00:00:00Z'), listItem('p2', '2026-06-01T00:00:00Z')],
      chats: [listItem('c1', '2026-06-03T00:00:00Z')],
    });

    const expanded = buildHomeSections(home, false, false);
    const pinnedExpanded = expanded.find((s) => s.key === 'pinned');
    expect(pinnedExpanded?.title).toBe('置顶');
    expect(pinnedExpanded?.data).toHaveLength(2);

    const collapsed = buildHomeSections(home, false, true);
    const pinnedCollapsed = collapsed.find((s) => s.key === 'pinned');
    expect(pinnedCollapsed).toBeDefined();
    expect(pinnedCollapsed?.title).toBe('置顶');
    expect(pinnedCollapsed?.data).toHaveLength(0);
  });

  it('仅置顶且收起时,只有一个空 data 的置顶分区(对应 Home 的空态守卫)', () => {
    const home = presentation({ pinned: [listItem('p1', '2026-06-01T00:00:00Z')] });
    const sections = buildHomeSections(home, false, true);
    expect(sections).toHaveLength(1);
    expect(sections[0].key).toBe('pinned');
    expect(sections[0].data).toHaveLength(0);
  });

  it('无置顶时不产生置顶分区', () => {
    const home = presentation({ chats: [listItem('c1', '2026-06-01T00:00:00Z')] });
    const sections = buildHomeSections(home, false, false);
    expect(sections.find((s) => s.key === 'pinned')).toBeUndefined();
  });

  it('只有一个设备时不渲染设备分区标题', () => {
    const home = presentation({
      deviceFilters: [{ deviceId: 'a', id: 'a', label: '电脑 A' } as unknown as MobileHomePresentation['deviceFilters'][number]],
      chats: [{ ...listItem('c1', '2026-06-01T00:00:00Z'), session: { id: 'c1', deviceLinkDeviceId: 'a' } as never }],
    });
    const [section] = buildHomeSections(home, false, false, { groupDevice: true });
    expect(section).toMatchObject({ key: 'device:a', title: null });
  });

  it('选中一个设备时不渲染设备分区标题', () => {
    const home = presentation({
      selectedDeviceId: 'a',
      deviceFilters: [
        { deviceId: 'a', id: 'a', label: '电脑 A' } as unknown as MobileHomePresentation['deviceFilters'][number],
        { deviceId: 'b', id: 'b', label: '电脑 B' } as unknown as MobileHomePresentation['deviceFilters'][number],
      ],
      chats: [{ ...listItem('c1', '2026-06-01T00:00:00Z'), session: { id: 'c1', deviceLinkDeviceId: 'a' } as never }],
    });
    const [section] = buildHomeSections(home, false, false, { groupDevice: true });
    expect(section).toMatchObject({ key: 'device:a', title: null });
  });

  it('分组模式把项目与普通对话放在同一分区,不渲染项目 / 对话汇总表头', () => {
    const home = presentation({
      chats: [listItem('c1', '2026-06-01T00:00:00Z')],
      projects: [projectGroup('proj-a', '2026-06-02T00:00:00Z', [listItem('s1', '2026-06-02T00:00:00Z')])],
    });
    expect(buildHomeSections(home, false, false).find((s) => s.title === null)?.key).toBe(HOME_MAIN_SECTION_KEY);
    expect(buildHomeSections(home, true, false).map((s) => [s.key, s.title])).toEqual([
      [HOME_MAIN_SECTION_KEY, null],
    ]);
  });

  it('recognizes a rebuilt large folder backed by the same session items', () => {
    const home = presentation({
      chats: Array.from({ length: 112 }, (_, index) => (
        listItem(`chat-${index}`, `2026-06-${String((index % 28) + 1).padStart(2, '0')}T00:00:00Z`)
      )),
    });
    const previous = buildGroupedHomeRows(home, { groupDialogue: true })
      .find((row) => row.kind === 'dialogue');
    const next = buildMixedHomeRows(home, { groupDialogue: true })
      .find((row) => row.kind === 'dialogue');

    expect(previous).toBeDefined();
    expect(next).toBeDefined();
    expect(previous).not.toBe(next);
    expect(homeFolderRowsShareRenderData(previous!, next!)).toBe(true);
    if (!next || next.kind !== 'dialogue') throw new Error('expected dialogue row');
    const changed = {
      ...next,
      project: {
        ...next.project,
        sessions: [{ ...next.project.sessions[0] }, ...next.project.sessions.slice(1)],
      },
    };
    expect(homeFolderRowsShareRenderData(previous!, changed)).toBe(false);
  });

  it('recognizes rebuilt session row wrappers backed by the same list item', () => {
    const item = listItem('chat-1', '2026-06-01T00:00:00Z');
    const home = presentation({ chats: [item] });
    const previous = buildGroupedHomeRows(home)[0];
    const next = buildGroupedHomeRows(home)[0];

    if (previous.kind !== 'session' || next.kind !== 'session') {
      throw new Error('expected session rows');
    }
    expect(previous).not.toBe(next);
    expect(homeRowsShareRenderData(previous, next)).toBe(true);
    expect(homeRowsShareRenderData(previous, {
      ...next,
      sourceLabel: 'Chat',
    })).toBe(false);
  });
});

describe('自动化归组', () => {
  function run(id: string, lastActivityAt: string, source?: string): RemoteSessionListItem {
    return { session: { id, title: id, source }, title: id, lastActivityAt, pendingInteractionCount: 0 } as unknown as RemoteSessionListItem;
  }

  it('把项目和对话里的自动化运行收进一个目录,只剩自动化的项目随之消失', () => {
    const home = presentation({
      chats: [run('digest', '2026-11-14T00:00:00Z', 'scheduler'), run('chat', '2026-11-13T00:00:00Z')],
      projects: [
        projectGroup('buddy', '2026-11-17T03:30:00Z', [run('review', '2026-11-17T03:30:00Z', 'scheduler')]),
        projectGroup('repo', '2026-11-16T00:00:00Z', [
          run('report', '2026-11-16T00:00:00Z', 'scheduler'),
          run('work', '2026-11-15T00:00:00Z'),
        ]),
      ],
    });
    const rows = buildHomeSections(home, true, false, { groupAutomation: true, automationTitle: '自动化' })
      .find((section) => section.key === HOME_MAIN_SECTION_KEY)?.data ?? [];
    expect(rows.map((row) => row.kind === 'session' ? row.item.session.id : `${row.kind}:${row.project.key}`)).toEqual([
      'automation:automation',
      'project:repo',
      'chat',
    ]);
    const folder = rows[0];
    expect(folder.kind === 'automation' && folder.project.sessions.map((item) => item.session.id))
      .toEqual(['review', 'report', 'digest']);
    expect(rows[1].kind === 'project' && rows[1].project.sessionCount).toBe(1);
  });

  it('改过项目目录的同一自动化:各项目里已折叠的运行收进目录后合成一个文件夹', () => {
    const nightly = (id: string, workingDir: string, at: string) => ({
      session: { id, title: 'Nightly', source: 'scheduler', workingDir, status: 'idle', agentKind: 'codex', deviceLinkDeviceId: 'mac' },
      scheduleInfo: { scheduleId: 'nightly', scheduleName: 'Nightly', running: false, unreadCount: 0 },
      title: 'Nightly',
      lastActivityAt: at,
      pendingInteractionCount: 0,
    }) as unknown as RemoteSessionListItem;
    const perProject = (dir: string, runs: RemoteSessionListItem[]) =>
      groupAutomationListItems(runs, Date.parse('2026-11-17T00:00:00Z'), true, () => dir);
    const home = presentation({
      projects: [
        projectGroup('old', '2026-11-10T00:00:00Z', perProject('old', [
          nightly('r1', '/old', '2026-11-09T00:00:00Z'),
          nightly('r2', '/old', '2026-11-10T00:00:00Z'),
        ])),
        projectGroup('new', '2026-11-16T00:00:00Z', perProject('new', [
          nightly('r3', '/new', '2026-11-15T00:00:00Z'),
          nightly('r4', '/new', '2026-11-16T00:00:00Z'),
        ])),
      ],
    });
    const rows = buildHomeSections(home, true, false, { groupAutomation: true, automationTitle: '自动化' })
      .find((section) => section.key === HOME_MAIN_SECTION_KEY)?.data ?? [];
    expect(rows).toHaveLength(1);
    const folder = rows[0];
    expect(folder.kind).toBe('automation');
    if (folder.kind !== 'automation') return;
    expect(folder.project.sessions).toHaveLength(1);
    expect([...(folder.project.sessions[0].automationGroup?.sessionIds ?? [])].sort()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(folder.project.sessionCount).toBe(4);
  });

  it('跨项目合并按全局最近活动排列成员,较新的运行不会被折到后面', () => {
    const nightly = (id: string, workingDir: string, at: string) => ({
      session: { id, title: 'Nightly', source: 'scheduler', workingDir, updatedAt: at, status: 'active', agentKind: 'codex', deviceLinkDeviceId: 'mac' },
      scheduleInfo: { scheduleId: 'nightly', scheduleName: 'Nightly', running: false, unreadCount: 0 },
      title: 'Nightly',
      lastActivityAt: at,
      pendingInteractionCount: 0,
    }) as unknown as RemoteSessionListItem;
    const now = Date.parse('2026-11-20T00:00:00Z');
    const a = groupAutomationListItems([
      nightly('a17', '/a', '2026-11-17T00:00:00Z'),
      nightly('a06', '/a', '2026-11-06T00:00:00Z'),
    ], now, true, () => 'a');
    const b = groupAutomationListItems([
      nightly('b16', '/b', '2026-11-16T00:00:00Z'),
      nightly('b15', '/b', '2026-11-15T00:00:00Z'),
    ], now, true, () => 'b');
    const [merged] = mergeAutomationItems([...a, ...b], now);
    expect(merged.automationGroup?.items.map((item) => item.session.id)).toEqual(['a17', 'b16', 'b15', 'a06']);
  });

  it('旧伙伴例行任务专线随「自动化」收进目录;没有 routineId 的旧主机任务留在原位', () => {
    const routine = (id: string, routineId?: string) => ({
      session: { id, title: id, source: 'bot', companion: { id: 'cindy', role: 'routine', ...(routineId ? { routineId } : {}) } },
      title: id,
      lastActivityAt: '2026-11-16T00:00:00Z',
      pendingInteractionCount: 0,
    }) as unknown as RemoteSessionListItem;
    const home = presentation({
      projects: [projectGroup('buddy', '2026-11-16T00:00:00Z', [routine('review', 'memory'), routine('legacy')])],
    });
    const rows = buildHomeSections(home, true, false, { groupAutomation: true, automationTitle: '自动化' })
      .find((section) => section.key === HOME_MAIN_SECTION_KEY)?.data ?? [];
    const folder = rows.find((row) => row.kind === 'automation');
    expect(folder?.kind === 'automation' && folder.project.sessions.map((item) => item.session.id)).toEqual(['review']);
    const project = rows.find((row) => row.kind === 'project');
    expect(project?.kind === 'project' && project.project.sessions.map((item) => item.session.id)).toEqual(['legacy']);
  });

  it('同一伙伴同一 routineId 的旧例行运行折成一个子组', () => {
    const routineRun = (id: string, at: string) => ({
      session: { id, title: 'Review memory', source: 'bot', updatedAt: at, status: 'active', agentKind: 'codex', companion: { id: 'cindy', role: 'routine', routineId: 'memory' } },
      title: 'Review memory',
      lastActivityAt: at,
      pendingInteractionCount: 0,
    }) as unknown as RemoteSessionListItem;
    const grouped = groupAutomationListItems(
      [routineRun('m2', '2026-11-16T00:00:00Z'), routineRun('m1', '2026-11-15T00:00:00Z')],
      Date.parse('2026-11-17T00:00:00Z'),
    );
    expect(grouped).toHaveLength(1);
    expect(grouped[0].automationGroup?.baseKey).toBe('routine:cindy:memory');
    expect(grouped[0].automationGroup?.sessionIds).toEqual(['m2', 'm1']);
  });

  it('跨项目合并后换了代表运行,旧目录里等待确认的档位仍归到合并后的组', () => {
    const nightly = (id: string, workingDir: string, at: string, pending = 0) => ({
      session: { id, title: 'Nightly', source: 'scheduler', workingDir, updatedAt: at, status: 'idle', agentKind: 'codex', deviceLinkDeviceId: 'mac' },
      scheduleInfo: { scheduleId: 'nightly', scheduleName: 'Nightly', running: false, unreadCount: 0 },
      title: 'Nightly',
      lastActivityAt: at,
      pendingInteractionCount: pending,
    }) as unknown as RemoteSessionListItem;
    const now = Date.parse('2026-11-17T00:00:00Z');
    const oldGroup = groupAutomationListItems([
      nightly('r1', '/old', '2026-11-09T00:00:00Z', 1),
      nightly('r2', '/old', '2026-11-10T00:00:00Z'),
    ], now, true, () => 'old');
    const newGroup = groupAutomationListItems([
      nightly('r3', '/new', '2026-11-15T00:00:00Z'),
      nightly('r4', '/new', '2026-11-16T00:00:00Z'),
    ], now, true, () => 'new');
    const before = [...oldGroup, ...newGroup];
    const ctx = {
      runningSessionIds: new Set<string>(),
      unreadSessionIds: new Set<string>(),
      waitingSessionIds: new Set(before.filter((item) => item.pendingInteractionCount > 0).map((item) => item.session.id)),
    };
    const [merged] = mergeAutomationItems(before, now);
    expect(ctx.waitingSessionIds.has(merged.session.id)).toBe(false);
    expect(withMergedAutomationPriority(ctx, [merged]).waitingSessionIds.has(merged.session.id)).toBe(true);
  });

  it('跨项目合并按成员各自档位取最优:旧目录完成未读 + 新目录运行中,整组仍在未读档', () => {
    const nightly = (id: string, workingDir: string, at: string) => ({
      session: { id, title: 'Nightly', source: 'scheduler', workingDir, updatedAt: at, status: 'idle', agentKind: 'codex', deviceLinkDeviceId: 'mac' },
      scheduleInfo: { scheduleId: 'nightly', scheduleName: 'Nightly', running: false, unreadCount: 0 },
      title: 'Nightly',
      lastActivityAt: at,
      pendingInteractionCount: 0,
    }) as unknown as RemoteSessionListItem;
    const now = Date.parse('2026-11-17T00:00:00Z');
    const runs = [nightly('r1', '/old', '2026-11-09T00:00:00Z'), nightly('r4', '/new', '2026-11-16T00:00:00Z')];
    const ctx = {
      runningSessionIds: new Set(['r4']),
      unreadSessionIds: new Set(['r1']),
      waitingSessionIds: new Set<string>(),
    };
    const [merged] = mergeAutomationItems(runs, now);
    expect(merged.session.id).toBe('r4');
    const next = withMergedAutomationPriority(ctx, [merged]);
    expect(next.unreadSessionIds.has('r4')).toBe(true);
    expect(next.runningSessionIds.has('r4')).toBe(false);
  });
});

describe('homeRowBefore(跨 section 邻接:分割线唯一化的 prevIsBlock 依据)', () => {
  const automationChat = {
    session: { id: 'auto-1' },
    lastActivityAt: '2026-06-06T00:00:00Z',
    automationGroup: { key: 'grp-a' },
  } as unknown as RemoteSessionListItem;
  const home = presentation({
    pinned: [listItem('pin-1', '2026-06-03T00:00:00Z')],
    chats: [automationChat, listItem('c1', '2026-06-01T00:00:00Z')],
    projects: [
      projectGroup('proj-a', '2026-06-05T00:00:00Z', [listItem('s1', '2026-06-05T00:00:00Z')]),
      projectGroup('proj-b', '2026-06-04T00:00:00Z', [listItem('s2', '2026-06-04T00:00:00Z')]),
    ],
  });

  it('置顶区 → 主列表首行:跨区取到末位置顶会话', () => {
    const sections = buildHomeSections(home, true, false);
    const prev = homeRowBefore(sections, HOME_MAIN_SECTION_KEY, 0);
    expect(prev?.kind).toBe('session');
    expect(prev && prev.kind === 'session' ? prev.item.session.id : null).toBe('pin-1');
  });

  it('同区内仍取 index-1,不受跨区逻辑影响', () => {
    const sections = buildHomeSections(home, true, false);
    const prev = homeRowBefore(sections, HOME_MAIN_SECTION_KEY, 1);
    expect(prev?.kind).toBe('session');
    expect(prev && prev.kind === 'session' ? prev.item.session.id : null).toBe('auto-1');
  });

  it('置顶收起时 pinned 区 data 为空:跨区回溯要跳过空区', () => {
    const sections = buildHomeSections(home, true, true);
    const prev = homeRowBefore(sections, HOME_MAIN_SECTION_KEY, 0);
    expect(prev).toBeUndefined();
  });

  it('全列表首行与未知 section key 都返回 undefined', () => {
    const sections = buildHomeSections(home, true, false);
    expect(homeRowBefore(sections, 'pinned', 0)).toBeUndefined();
    expect(homeRowBefore(sections, 'nope', 0)).toBeUndefined();
  });
});

describe('buildMixedHomeRows / buildGroupedHomeRows', () => {
  const home = presentation({
    chats: [
      listItem('chat-new', '2026-06-06T00:00:00Z'),
      listItem('chat-old', '2026-06-01T00:00:00Z'),
    ],
    projects: [
      projectGroup('proj-new', '2026-06-05T00:00:00Z', [
        listItem('s1', '2026-06-05T00:00:00Z'),
        listItem('s2', '2026-06-04T00:00:00Z'),
      ]),
    ],
  });

  it('混排:项目下属会话展平为 session 行,按活动时间倒序', () => {
    const rows = buildMixedHomeRows(home);
    expect(rows.every((r) => r.kind === 'session')).toBe(true);
    expect(rows.map((r) => (r.kind === 'session' ? r.item.session.id : 'project'))).toEqual([
      'chat-new',
      's1',
      's2',
      'chat-old',
    ]);
  });

  it('分组:项目保留 folder 行,与普通对话按活动时间倒序混排', () => {
    const rows = buildGroupedHomeRows(home);
    expect(rows.map((row) => row.kind === 'session' ? row.item.session.id : row.project.key)).toEqual([
      'chat-new',
      'proj-new',
      'chat-old',
    ]);
  });

  it('对话归组:分组模式下对话收成 folder,平铺时项目会话仍展平', () => {
    const grouped = buildGroupedHomeRows(home, { groupDialogue: true, dialogueTitle: '对话' });
    expect(grouped.map((row) => row.kind === 'session' ? row.item.session.id : row.kind)).toEqual([
      'dialogue',
      'project',
    ]);
    const mixed = buildMixedHomeRows(home, { groupDialogue: true, dialogueTitle: '对话' });
    expect(mixed.map((row) => row.kind === 'session' ? row.item.session.id : row.kind)).toEqual([
      'dialogue',
      's1',
      's2',
    ]);
    expect(mixed.find((row) => row.kind === 'dialogue')?.project.title).toBe('对话');
  });

  it('手动项目顺序:项目行按存档序排在前面,对话仍按任务排序跟在后面', () => {
    const twoProjects = presentation({
      chats: [listItem('chat-new', '2026-06-09T00:00:00Z')],
      projects: [
        projectGroup('proj-old', '2026-06-01T00:00:00Z', [listItem('old', '2026-06-01T00:00:00Z')]),
        projectGroup('proj-new', '2026-06-08T00:00:00Z', [listItem('fresh', '2026-06-08T00:00:00Z')]),
      ],
    });
    const rows = buildGroupedHomeRows(twoProjects, {
      projectOrder: 'custom',
      manualProjectOrder: ['proj-old', 'proj-new'],
    });
    expect(rows.map((row) => row.kind === 'session' ? row.item.session.id : row.project.key)).toEqual([
      'proj-old',
      'proj-new',
      'chat-new',
    ]);
  });

  it('平铺时只给项目任务标项目名,独立对话和分组内任务省略来源', () => {
    const named = presentation({
      chats: [listItem('chat-new', '2026-06-06T00:00:00Z')],
      projects: [{
        ...projectGroup('proj-new', '2026-06-05T00:00:00Z', [listItem('s1', '2026-06-05T00:00:00Z')]),
        title: 'Cindy',
      }],
    });
    const namedMixed = buildMixedHomeRows(named, { dialogueTitle: '对话' });
    expect(namedMixed.map((row) => row.kind === 'session' ? [row.item.session.id, row.projectLabel ?? row.sourceLabel] : row.kind)).toEqual([
      ['chat-new', undefined],
      ['s1', 'Cindy'],
    ]);
    const grouped = buildGroupedHomeRows(named, { dialogueTitle: '对话' });
    expect(grouped.filter((row) => row.kind === 'session').map((row) => row.kind === 'session' ? row.projectLabel ?? row.sourceLabel : null))
      .toEqual([undefined]);
  });

  it('优先级:等你处理 > 完成未读 > 运行中 > 其余,同档按时间', () => {
    const waiting = listItem('wait', '2026-06-01T00:00:00Z');
    const unread = listItem('unread', '2026-06-04T00:00:00Z');
    const running = listItem('run', '2026-06-03T00:00:00Z');
    const rest = listItem('rest', '2026-06-05T00:00:00Z');
    const ranked = presentation({
      chats: [rest, unread],
      projects: [projectGroup('proj', '2026-06-03T00:00:00Z', [waiting, running])],
    });
    const rows = buildMixedHomeRows(ranked, {
      sortBy: 'priority',
      priorityContext: {
        runningSessionIds: new Set(['run']),
        unreadSessionIds: new Set(['unread']),
        waitingSessionIds: new Set(['wait']),
      },
    });
    expect(rows.map((row) => row.kind === 'session' ? row.item.session.id : row.kind)).toEqual([
      'wait',
      'unread',
      'run',
      'rest',
    ]);
  });

  it('活动时间相同时按 row key 稳定排序,不受上游输入顺序影响', () => {
    const activityAt = '2026-06-07T00:00:00Z';
    const forward = presentation({
      chats: [listItem('chat-z', activityAt), listItem('chat-a', activityAt)],
      projects: [
        projectGroup('project-z', activityAt, [listItem('session-z', activityAt)]),
        projectGroup('project-a', activityAt, [listItem('session-a', activityAt)]),
      ],
    });
    const reversed = presentation({
      chats: [...forward.chats].reverse(),
      projects: [...forward.projects].reverse(),
    });

    for (const buildRows of [buildMixedHomeRows, buildGroupedHomeRows]) {
      const forwardKeys = buildRows(forward).map((row) => row.key);
      const reversedKeys = buildRows(reversed).map((row) => row.key);
      expect(forwardKeys).toEqual([...forwardKeys].sort((a, b) => a.localeCompare(b)));
      expect(reversedKeys).toEqual(forwardKeys);
    }
  });
});

it('builds inbox sections and recomputes snooze expiry without losing collapsed counts', () => {
  const now = Date.parse('2026-11-12T08:00:00Z');
  const idle = listItem('idle', new Date(now).toISOString());
  const running = listItem('run', new Date(now).toISOString());
  const waiting = listItem('wait', new Date(now).toISOString());
  waiting.pendingInteractionCount = 1;
  const later = listItem('later', new Date(now).toISOString());
  later.session.snoozedUntil = new Date(now + 3600000).toISOString();
  const done = listItem('done', new Date(now).toISOString());
  done.session.status = 'archived';
  const home = presentation({ pinned: [listItem('pin', '')], chats: [idle, running, waiting, later, done], projects: [
    { ...projectGroup('make', '', [listItem('make-task', '')]), kind: 'cindy-make' },
  ] });
  const signals = { runningSessionIds: new Set(['run', 'wait']), waitingSessionIds: new Set(['wait']), unreadSessionIds: new Set<string>() };
  const sections = buildInboxHomeSections(home, new Set(['inbox-working']), signals, now);
  expect(sections.map(s => s.key)).toEqual(['inbox-inbox', 'inbox-working', 'inbox-snoozed', 'inbox-archived']);
  const combined = [...buildHomeSections(home, true, false), ...sections];
  expect(combined.map(s => s.key)).toEqual(['pinned', 'main', 'inbox-inbox', 'inbox-working', 'inbox-snoozed', 'inbox-archived']);
  expect(combined.find(s => s.key === 'pinned')?.data).toHaveLength(1);
  expect(sections.find(s => s.key === 'inbox-inbox')?.count).toBe(3);
  expect(sections.find(s => s.key === 'inbox-working')).toMatchObject({ count: 1, data: [] });
  expect(sections.find(s => s.key === 'inbox-snoozed')?.count).toBe(1);
  expect(sections.find(s => s.key === 'inbox-archived')?.count).toBe(1);
  expect(buildInboxHomeSections(home, new Set(), signals, now + 3600000).find(s => s.key === 'inbox-inbox')?.count).toBe(4);
});

it('keeps the only working project visible in the collapsed inbox without counting its archived task', () => {
  const now = Date.parse('2026-11-12T08:00:00Z');
  const active = listItem('lead', new Date(now).toISOString());
  const archived = listItem('past', new Date(now - 1000).toISOString());
  archived.session.status = 'archived';
  const project = { ...projectGroup('project', '', [active, archived]), title: 'Morning' };
  const home = presentation({ projects: [project] });
  const signals = { runningSessionIds: new Set(['lead']), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const collapsed = buildInboxHomeSections(home, new Set(['inbox-working']), signals, now);
  expect(collapsed.find(s => s.key === 'inbox-working')).toMatchObject({ count: 1, data: [], projectSummary: 'Morning' });
  expect(collapsed.find(s => s.key === 'inbox-archived')).toMatchObject({ count: 1 });
  const expanded = buildInboxHomeSections(home, new Set(), signals, now);
  expect(expanded.find(s => s.key === 'inbox-working')?.data).toMatchObject([{ item: active }]);
  signals.runningSessionIds.clear();
  expect(buildInboxHomeSections(home, new Set(), signals, now).find(s => s.key === 'inbox-working')?.projectSummary).toBeUndefined();
});

it('summarizes distinct working projects in activity order without duplicating tasks or including chats', () => {
  const now = Date.parse('2026-11-12T08:00:00Z');
  const item = (id: string, age: number) => listItem(id, new Date(now - age * 1000).toISOString());
  const home = presentation({
    chats: [item('chat', 0)],
    projects: [
      { ...projectGroup('first', '', [item('a', 3)]), title: 'First' },
      { ...projectGroup('recent', '', [item('b', 1), item('c', 2)]), title: 'Recent' },
      { ...projectGroup('idle', '', [item('idle', 0)]), title: 'Idle' },
    ],
  });
  const signals = { runningSessionIds: new Set(['a', 'b', 'c', 'chat']), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const sections = buildInboxHomeSections(home, new Set(), signals, now);
  expect(sections.find(s => s.key === 'inbox-working')).toMatchObject({ count: 4, projectSummary: 'Recent · First' });
  expect(sections.find(s => s.key === 'inbox-inbox')?.projectSummary).toBeUndefined();
});

it('limits the working summary to three visible project names while retaining the full count', () => {
  const now = Date.parse('2026-11-12T08:00:00Z');
  const projects = ['A', 'B', 'C', 'D'].map((title, index) => ({
    ...projectGroup(title, '', [listItem(title, new Date(now - index * 1000).toISOString())]), title,
  }));
  const signals = { runningSessionIds: new Set(['A', 'B', 'C', 'D']), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const sections = buildInboxHomeSections(presentation({ projects }), new Set(['inbox-working']), signals, now);
  expect(sections.find(s => s.key === 'inbox-working')).toMatchObject({ count: 4, data: [], projectSummary: 'A · B · C…' });
});

it('orders each inbox section by latest activity, whether or not a task is unread', () => {
  const at = (daysAgo: number) => new Date(Date.parse('2026-11-25T08:00:00Z') - daysAgo * 86_400_000).toISOString();
  const items = ['old-unread', 'new-read', 'old-unread-done', 'new-read-done']
    .map(id => listItem(id, at(id.startsWith('old') ? 7 : 0)));
  for (const item of items) {
    if (item.session.id.endsWith('done')) item.session.status = 'archived';
    if (item.session.id.startsWith('old')) item.liveActivity = { attention: true, phase: 'completed' } as RemoteSessionListItem['liveActivity'];
  }
  const signals = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const ids = (key: string) => buildInboxHomeSections(presentation({ chats: items }), new Set(), signals, Date.now())
    .find(s => s.key === key)!.data.flatMap(row => row.kind === 'session' ? [row.item.session.id] : []);
  expect(ids('inbox-inbox')).toEqual(['new-read', 'old-unread']);
  expect(ids('inbox-archived')).toEqual(['new-read-done', 'old-unread-done']);
});

it('sorts and displays inbox-archived rows by archivedAt with fallback for legacy rows', () => {
  const archivedItem = (id: string, lastActivityAt: string, archivedAt: string | null) => ({
    ...listItem(id, lastActivityAt),
    session: { id, status: 'archived', lastActivityAt, archivedAt },
  }) as unknown as RemoteSessionListItem;
  const oldJustDone = archivedItem('old-just-done', '2026-11-20T00:00:00.000Z', '2026-11-27T10:00:00.000Z');
  const recentEarlierDone = archivedItem('recent-earlier-done', '2026-11-27T09:00:00.000Z', '2026-11-27T09:30:00.000Z');
  const legacyNoArchivedAt = archivedItem('legacy-done', '2026-11-27T09:45:00.000Z', null);
  const home = presentation({ chats: [recentEarlierDone, oldJustDone, legacyNoArchivedAt] });
  const empty = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const archivedSection = buildInboxHomeSections(home, new Set(), empty, Date.parse('2026-11-27T11:00:00.000Z'))
    .find(section => section.key === 'inbox-archived')!;
  const rows = archivedSection.data.flatMap(row => row.kind === 'session' ? [[row.item.session.id, row.item.lastActivityAt]] : []);
  expect(rows).toEqual([
    ['old-just-done', '2026-11-27T10:00:00.000Z'],
    ['legacy-done', '2026-11-27T09:45:00.000Z'],
    ['recent-earlier-done', '2026-11-27T09:30:00.000Z'],
  ]);
  const regularRows = buildHomeSections(home, false, false)[0].data
    .flatMap(row => row.kind === 'session' ? [[row.item.session.id, row.item.lastActivityAt]] : []);
  expect(regularRows.find(([id]) => id === 'old-just-done')?.[1]).toBe('2026-11-20T00:00:00.000Z');
});

it('leaves idle teammate conversations out of the inbox until they need the user or run', () => {
  const routine = listItem('routine', '2026-11-18T08:00:00Z');
  (routine.session as { source?: string; companion?: object }).source = 'bot';
  (routine.session as { companion?: object }).companion = { id: 'bot-1', role: 'routine' };
  const opened = listItem('opened', '2026-11-18T08:00:00Z');
  Object.assign(opened.session, {
    taskTeammate: { id: 'bot-1', name: 'Mate' },
    projectDir: '/Users/dev/owners/u1/bots/bot-1/workspace',
    source: 'desktop',
  });
  const mine = listItem('mine', '2026-11-18T08:00:00Z');
  const home = presentation({ chats: [routine, opened, mine] });
  const signals = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(),
    unreadSessionIds: new Set(['routine', 'mine']) };
  const ids = (key: string) => buildInboxHomeSections(home, new Set(), signals, Date.now())
    .find(s => s.key === key)!.data.flatMap(row => row.kind === 'session' ? [row.item.session.id] : []);
  expect(ids('inbox-inbox').sort()).toEqual(['mine', 'opened']);
  expect(ids('inbox-working')).toEqual([]);
  routine.pendingInteractionCount = 1;
  signals.runningSessionIds.add('opened');
  expect(ids('inbox-inbox').sort()).toEqual(['mine', 'routine']);
  expect(ids('inbox-working')).toEqual(['opened']);
});

it('puts a quiet followed task in working and returns it to inbox for results, waiting or pause', () => {
  const item = listItem('followed', '2026-11-13T08:00:00Z');
  item.scheduleInfo = { scheduleId: 'schedule', scheduleName: 'Follow', hasActiveFollowUp: true,
    running: false, latestRunAt: 0, unreadRunIds: [], unreadCount: 0 };
  const home = presentation({ chats: [item] });
  const signals = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const workingCount = () => buildInboxHomeSections(home, new Set(), signals, Date.now()).find(s => s.key === 'inbox-working')?.count;
  expect(workingCount()).toBe(1);
  item.pendingInteractionCount = 1;
  expect(workingCount()).toBe(0);
  item.pendingInteractionCount = 0;
  item.scheduleInfo.unreadRunIds = ['run-1'];
  item.scheduleInfo.unreadCount = 1;
  signals.unreadSessionIds.add('followed');
  expect(workingCount()).toBe(0);
  signals.unreadSessionIds.clear();
  item.scheduleInfo.unreadRunIds = [];
  item.scheduleInfo.unreadCount = 0;
  expect(buildInboxHomeSections(home, new Set(), { ...signals, heldPriorityRanks: new Map([['followed', 1]]) },
    Date.now()).find(s => s.key === 'inbox-working')?.count).toBe(0);
  expect(workingCount()).toBe(1);
  item.scheduleInfo.hasActiveFollowUp = false;
  expect(workingCount()).toBe(0);
});

it('moves a task that finished while open to inbox right away, keeping held unread in place', () => {
  const item = listItem('open', '2026-11-18T08:00:00Z');
  const home = presentation({ chats: [item] });
  const section = (ctx: Parameters<typeof buildInboxHomeSections>[2]) =>
    buildInboxHomeSections(home, new Set(), ctx, Date.now()).find(s => s.count === 1)?.key;
  const idle = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  expect(section({ ...idle, runningSessionIds: new Set(['open']), heldPriorityRanks: new Map([['open', 2]]) })).toBe('inbox-working');
  expect(section({ ...idle, heldPriorityRanks: new Map([['open', 2]]) })).toBe('inbox-inbox');
});

it.each(['chat', 'project'] as const)('keeps each %s automation run independent of aggregate signals', source => {
  const now = Date.parse('2026-11-18T09:00:00Z');
  const make = (id: string, at: string) => ({
    ...listItem(id, at),
    session: { id, source: 'scheduler', status: 'active', updatedAt: at,
      workingDir: '/Users/me/Library/Application Support/Cindy/owners/o1/bots/mate/workspace',
      taskTeammate: { id: 'mate', name: 'Mate' } },
    scheduleInfo: { scheduleId: 's', scheduleName: 'Routine', running: false,
      latestRunAt: 0, unreadCount: 0, unreadRunIds: [] },
  }) as unknown as RemoteSessionListItem;
  for (const mode of ['idle', 'running', 'followed', 'unread'] as const) {
    const latest = make('latest', '2026-11-18T08:00:00Z');
    const older = make('older', '2026-11-18T07:00:00Z');
    older.pendingInteractionCount = mode === 'unread' ? 0 : 1;
    if (mode === 'unread') {
      older.scheduleInfo!.unreadRunIds = ['old-run'];
      older.scheduleInfo!.unreadCount = 1;
    }
    if (mode === 'followed' || mode === 'unread') {
      latest.scheduleInfo!.hasActiveFollowUp = true;
      delete (latest.session as { taskTeammate?: unknown }).taskTeammate;
      delete (latest.session as { workingDir?: unknown }).workingDir;
    }
    const grouped = groupAutomationListItems([latest, older], now, true, () => 'mac');
    expect(grouped).toHaveLength(1);
    expect(grouped[0].session.id).toBe('latest');
    const home = source === 'chat' ? presentation({ chats: grouped })
      : presentation({ projects: [projectGroup('p', latest.lastActivityAt, grouped)] });
    const running = new Set(mode === 'running' ? ['latest'] : []);
    const hold = { heldPriorityRanks: new Map<string, number>(), recentlyViewedAtMs: new Map<string, number>() };
    const aggregate = collectHomePriorityContext(grouped, running, hold);
    const own = collectInboxHomePriorityContext(grouped, running, hold);
    expect(own.waitingSessionIds.has('latest')).toBe(false);
    expect(own.unreadSessionIds.has('latest')).toBe(false);
    const sections = buildInboxHomeSections(home, new Set(), aggregate, now);
    const ids = (key: string) => sections.find(section => section.key === key)!.data
      .flatMap(row => row.kind === 'session' ? [row.item.session.id] : []);
    expect(ids('inbox-inbox')).toEqual(mode === 'unread' ? [] : ['older']);
    expect(ids('inbox-working')).toEqual(mode === 'idle' ? [] : ['latest']);
  }
});

it('places a quiet Orca Lead in working when its Worker holds an active automation', () => {
  const lead = listItem('lead-1', '2026-11-26T08:00:00Z');
  (lead.session as { deviceLinkDeviceId?: string; orcaRole?: string }).deviceLinkDeviceId = 'mac-mini';
  (lead.session as { orcaRole?: string }).orcaRole = 'lead';
  const home = presentation({ chats: [lead] });
  const idle = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const followingKeys = new Set([orcaLeadSessionKey('lead-1', 'mac-mini')]);

  const quietSections = buildInboxHomeSections(home, new Set(), idle, Date.now(), followingKeys);
  expect(quietSections.find(s => s.key === 'inbox-working')?.count).toBe(1);
  expect(quietSections.find(s => s.key === 'inbox-inbox')?.count).toBe(0);

  lead.liveActivity = { attention: true, phase: 'completed' } as RemoteSessionListItem['liveActivity'];
  const unreadSections = buildInboxHomeSections(home, new Set(), idle, Date.now(), followingKeys);
  expect(unreadSections.find(s => s.key === 'inbox-inbox')?.count).toBe(1);
  expect(unreadSections.find(s => s.key === 'inbox-working')?.count).toBe(0);
});

it('keeps muted-project tasks out of Mobile Inbox Pending unless waiting or errored', () => {
  const makeProjectTask = (id: string, workingDir: string, extra: Partial<RemoteSessionListItem> = {}) => ({
    ...listItem(id, '2026-12-04T08:00:00Z'),
    ...extra,
    session: {
      id,
      status: 'active',
      workingDir,
      deviceLinkDeviceId: 'mac-1',
    },
  }) as unknown as RemoteSessionListItem;

  const quietDone = makeProjectTask('quiet-done', '/repos/quiet', {
    liveActivity: { phase: 'completed', attention: true } as RemoteSessionListItem['liveActivity'],
  });
  const quietRunning = makeProjectTask('quiet-running', '/repos/quiet');
  const quietWaiting = makeProjectTask('quiet-waiting', '/repos/quiet', { pendingInteractionCount: 1 });
  const quietQuestion = makeProjectTask('quiet-question', '/repos/quiet');
  Object.assign(quietQuestion.session, {
    activeTurnStartedAt: 2000, interruptedTurnStartedAt: 2000, interruptedAwaitingAnswerAt: 2000,
  });
  const quietError = makeProjectTask('quiet-error', '/repos/quiet', {
    liveActivity: { phase: 'error', attention: true } as RemoteSessionListItem['liveActivity'],
  });
  const normalTask = makeProjectTask('normal-task', '/repos/normal', {
    liveActivity: { phase: 'completed', attention: true } as RemoteSessionListItem['liveActivity'],
  });

  const home = presentation({
    projects: [
      projectGroup('quiet', '2026-12-04T08:00:00Z', [quietDone, quietRunning, quietWaiting, quietError, quietQuestion]),
      projectGroup('normal', '2026-12-04T08:00:00Z', [normalTask]),
    ],
  });
  const aliases = new Map([
    ['mac-1', { aliases: [], platform: 'darwin', settingsVersion: 9, mutedProjects: ['local:/repos/quiet'] }],
  ]);
  const ctx = {
    runningSessionIds: new Set(['quiet-running']),
    waitingSessionIds: new Set(['quiet-waiting', 'quiet-error']),
    unreadSessionIds: new Set(['quiet-done', 'normal-task']),
  };

  const sections = buildInboxHomeSections(home, new Set(), ctx, Date.parse('2026-12-04T09:00:00Z'), undefined, aliases);
  const ids = (key: string) =>
    sections.find((s) => s.key === key)!.data.flatMap((row) => (row.kind === 'session' ? [row.item.session.id] : []));

  expect(ids('inbox-inbox')).toEqual(['normal-task', 'quiet-error', 'quiet-question', 'quiet-waiting']);
  expect(ids('inbox-working')).toEqual(['quiet-running']);
});

it('groups IM tasks into an im folder row when groupIm is enabled', () => {
  const pluginIm = listItem('im-plugin', '2026-11-26T10:00:00Z');
  pluginIm.session.source = 'plugin';
  pluginIm.session.imChannel = 'wechat';
  const officialX = listItem('im-x', '2026-11-26T09:00:00Z');
  officialX.session.source = 'x';
  const ordinary = listItem('desktop-1', '2026-11-26T08:00:00Z');

  const bound = listItem('wecom-project', '2026-11-26T07:00:00Z');
  bound.session.source = 'wecom';
  bound.session.workspaceKind = 'project';

  const home = presentation({
    projects: [
      projectGroup('p-im-only', '2026-11-26T10:00:00Z', [pluginIm]),
      projectGroup('p-mixed', '2026-11-26T08:00:00Z', [ordinary, bound]),
    ],
    chats: [officialX],
  });

  const sections = buildHomeSections(home, true, false, { groupIm: true, imTitle: 'IM' });
  const rows = sections[0]?.data ?? [];
  expect(rows.map((row) => [row.kind, row.kind === 'session' ? row.item.session.id : row.project.sessions.map((s) => s.session.id)])).toEqual([
    ['im', ['im-plugin', 'im-x']],
    ['project', ['desktop-1', 'wecom-project']],
  ]);
});

it('keeps silently completed tasks out of Pending after the offline sweep drops their live activity', () => {
  const at = '2026-12-17T01:00:00.000Z';
  const row = (id: string, lastTurnInboxPolicy?: 'silent' | 'notify' | null, liveActivity?: object) => ({
    ...listItem(id, at),
    session: { id, status: 'active', lastActivityAt: at, ...(lastTurnInboxPolicy !== undefined ? { lastTurnInboxPolicy } : {}) },
    ...(liveActivity ? { liveActivity } : {}),
  }) as unknown as RemoteSessionListItem;
  const home = presentation({
    chats: [
      row('silent-offline', 'silent'),
      row('silent-then-notify', 'silent', { phase: 'completed', attention: true, turnInboxPolicy: 'notify' }),
      row('ordinary', null),
      row('older-host', undefined),
    ],
  });
  const idle = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const ids = buildInboxHomeSections(home, new Set(), idle, Date.parse('2026-12-17T02:00:00.000Z'))
    .find(section => section.key === 'inbox-inbox')!.data
    .flatMap(item => item.kind === 'session' ? [item.item.session.id] : []);
  expect(ids.sort()).toEqual(['older-host', 'ordinary', 'silent-then-notify']);
});

it('keeps a result in Working while its next automatic run is due within ten minutes', () => {
  const delivered = Date.parse('2026-12-23T03:00:00Z');
  const minute = 60_000;
  const task = (id: string, scheduleInfo: object) => {
    const item = listItem(id, new Date(delivered).toISOString());
    Object.assign(item.session, { status: 'active', lastActivityAt: new Date(delivered).toISOString(), inboxHandledAt: null });
    return { ...item, scheduleInfo: { unreadCount: 1, hasActiveFollowUp: true, ...scheduleInfo } } as unknown as RemoteSessionListItem;
  };
  const autoRuns = [{ scheduleId: 'watch', nextFireAt: delivered + 5 * minute }];
  const chats = [
    task('soon', { autoRuns }),
    task('failed', { autoRuns, hasUnreadFailedRun: true }),
    task('failed-read', { autoRuns, unreadCount: 0, latestFailedRun: { runId: 'r', firedAt: delivered } }),
    task('tomorrow', { autoRuns: [{ scheduleId: 'daily', nextFireAt: delivered + 1440 * minute }] }),
    { ...task('asking', { autoRuns }), pendingInteractionCount: 1 },
  ];
  const signals = { runningSessionIds: new Set<string>(), waitingSessionIds: new Set<string>(), unreadSessionIds: new Set<string>() };
  const ids = (key: string, now: number) => buildInboxHomeSections(presentation({ chats }), new Set(), signals, now)
    .find(section => section.key === key)!.data.map(row => row.kind === 'session' && row.item.session.id).sort();
  expect(ids('inbox-working', delivered)).toEqual(['soon']);
  expect(ids('inbox-inbox', delivered)).toEqual(['asking', 'failed', 'failed-read', 'tomorrow']);
  expect(ids('inbox-working', delivered + 6 * minute)).toEqual([]);
  expect(ids('inbox-inbox', delivered + 6 * minute)).toEqual(['asking', 'failed', 'failed-read', 'soon', 'tomorrow']);
});

it('moves an unhandled result to Working while an automatic follow-up runs and back to the same place after it', () => {
  const minute = 60_000;
  const now = Date.parse('2026-12-24T12:00:00Z');
  const ago = (minutes: number) => new Date(now - minutes * minute).toISOString();
  const row = (id: string, session: object, extra: object = {}) => ({
    ...listItem(id, ago(0)),
    session: { id, status: 'active', createdAt: ago(600), userSendAt: ago(500), updatedAt: ago(0), inboxHandledAt: null, ...session },
    ...extra,
  }) as unknown as RemoteSessionListItem;
  const following = { unreadCount: 0, hasActiveFollowUp: true };
  const sections = (second: object) => {
    const running = Object.keys(second).length > 0 ? ['second'] : [];
    const result = buildInboxHomeSections(presentation({
      chats: [
        row('silent', { createdAt: ago(300), userSendAt: null, lastActivityAt: null }),
        row('second', { lastActivityAt: ago(60) }, { scheduleInfo: following, ...second }),
        row('first', { lastActivityAt: ago(30) }),
        row('watched', { lastActivityAt: ago(45), inboxHandledAt: ago(40) }, { scheduleInfo: following }),
        row('quiet', { lastActivityAt: ago(90), inboxHandledAt: ago(80) }, { scheduleInfo: following }),
      ],
    }), new Set(), { runningSessionIds: new Set(running), waitingSessionIds: new Set(), unreadSessionIds: new Set() }, now);
    const rows = (key: string) => result.find(section => section.key === key)!.data
      .flatMap(item => item.kind === 'session' ? [[item.item.session.id, item.item.lastActivityAt]] : []);
    return { inbox: rows('inbox-inbox'), working: rows('inbox-working').map(([id]) => id) };
  };
  const settled = { inbox: [['first', ago(30)], ['second', ago(60)], ['silent', ago(300)]], working: ['watched', 'quiet'] };
  const running = { inbox: [['first', ago(30)], ['silent', ago(300)]], working: ['watched', 'second', 'quiet'] };
  expect(sections({})).toEqual(settled);
  expect(sections({ liveActivity: { phase: 'running' } })).toEqual(running);
  expect(sections({ scheduleInfo: { ...following, running: true, latestRunAt: now } })).toEqual(running);
  expect(sections({ liveActivity: { phase: 'running' }, pendingInteractionCount: 1 })).toEqual(settled);
  expect(sections({})).toEqual(settled);
});
