// @vitest-environment jsdom
import { act, createElement, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveHref } from 'expo-router/build/link/href';
import { observeDirectoryBudgetExpiry } from '@/device-link/devices';
import { buildMobileHomePresentation, excludeOrcaWorkerSessions, mobileHomeSessionItems, selectVisibleDeviceSessions } from '@/session/mobileHome';
import {
  automationScopeItems, homeAutomationRouteParams, homeSearchScope, homeViewAllFilter, homeViewAllParams,
  nestedAutomationRouteParams, useFilteredHomeQuestions, useHomeViewAllFilter,
} from '@/session/homeSearchScope';
import { buildRemoteSessionSections, type RemoteAutomationSessionGroup } from '@/session/sessionList';
import type { RemoteSession } from '@/session/types';
import { useOrcaQuestionRows } from '@/session/useOrcaQuestionRows';
import { applyHomeContentFilters, createOrcaLeadHomeVisibilityPredicate } from '@/session/homeContentFilters';
import { remoteSessionStore as store, useRemoteHomeStatusVersion } from '@/session/remoteSessionStore';
import { HomeViewSession } from '@/session/homeViewSession';
import { taskListSessionTarget } from '@/session/sessionDrawerNavigation';
import { useConversationSearch } from '@/session/useConversationSearch';
import {
  cachedHomeSearchOrigins,
  conversationSearchOriginsFromDeviceModels,
  createHomeSearchSessionFilter,
  homeSearchDeviceIdentity,
  homeSearchProjectsReady,
  listConversationSearchProjects,
  nextConversationSearchProjectSelection,
  searchConversationsAcrossDevices,
  shouldReplaceListWithSearchResults,
  type ConversationSearchDeviceModel,
  type ConversationSearchDeviceOrigin,
} from '@/session/conversationSearch';
import type { ConversationSearchRequest, ConversationSearchResponse } from '@cindy/maker-shared/conversation-search';
import { collectGarbage, countAlive } from './fixtures/collectGarbage';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke }),
}));
vi.mock('@/session/conversationSearch', async (original) => ({
  ...(await original<typeof import('@/session/conversationSearch')>()),
  searchConversationsAcrossDevices: vi.fn(),
}));
const invoke = vi.fn();
const { searchConversationsAcrossDevices: realSearch } = await vi.importActual<typeof import('@/session/conversationSearch')>(
  '@/session/conversationSearch',
);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let search: ReturnType<typeof useConversationSearch>;
function Probe({ count = 1, reachable = true, retainedState, origins, pluginSources, projectsReady, projects }: {
  pluginSources?: import('@cindy/maker-shared/mcp-apps').PluginSessionFilter;
  count?: number; reachable?: boolean; retainedState?: HomeViewSession;
  origins?: ConversationSearchDeviceOrigin[];
  projectsReady?: boolean;
  projects?: import('@/session/conversationSearch').ConversationSearchProjectOption[];
}) {
  search = useConversationSearch({
    enabled: true,
    pluginSources,
    retainedState,
    origins: origins ?? [{ deviceId: 'mac', deviceName: 'Mac', reachable }],
    projectsReady,
    projects: projects ?? [
      {
        deviceId: 'mac',
        deviceName: 'Mac',
        key: 'mac:/repo',
        title: 'Repo',
        workingDir: '/repo',
        count,
      },
    ],
  });
  return createElement(
    'div',
    null,
    shouldReplaceListWithSearchResults(search.query, search.status) ? 'indexed' : 'fallback',
  );
}
const page: ConversationSearchResponse = {
  query: 'needle',
  vectorUsed: false,
  vectorSkipReason: null,
  poolCapped: false,
  results: [
    {
      session: {
        id: 'body-match',
        title: 'Unrelated title',
        agentKind: 'cc',
        status: 'active',
        workingDir: '/repo',
        deviceLinkDeviceId: 'mac',
        workspaceKind: 'project',
        userSendAt: null,
        deviceLinkDeviceName: 'Mac',
        createdAt: '2026-09-01',
        updatedAt: '2026-09-01',
        _count: { messages: 1 },
      },
      matchKind: 'title',
      titleMatchIndices: [],
      titleScore: 1,
      contentHit: null,
      contentHits: [],
      rankScore: 1,
    },
  ],
};
beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  vi.mocked(searchConversationsAcrossDevices).mockReset().mockResolvedValue(page);
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
async function render(count = 1, reachable = true) {
  await act(async () => root.render(createElement(Probe, { count, reachable })));
}
async function start() {
  await render();
  act(() => search.setQuery('needle'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}
function scopedSession(id: string, age = 1): RemoteSession {
  const updatedAt = new Date(Date.now() - age * 86_400_000).toISOString();
  return {
    id, title: 'Job', agentKind: 'codex', userId: 'u', model: 'x', permissionMode: 'default',
    fastMode: false, effort: 'medium', workspaceKind: 'project', workingDir: '/repo',
    status: 'active', userSendAt: null, createdAt: updatedAt, updatedAt,
    deviceLinkDeviceId: 'pc', deviceLinkDeviceName: 'PC',
  };
}

it('keeps a permission-only cached computer local to matching empty Home filters during a partial refresh', async () => {
  const worker: RemoteSession = {
    ...scopedSession('worker'), agentKind: 'cc',
    orcaRemoteLead: { leadDeviceId: 'mac', leadDeviceName: 'Mac', leadSessionId: 'lead', leadTitle: 'Lead', workerLabel: 'dev' },
  };
  store.setDeviceSessions('pc', 'PC', [worker, { ...worker, id: 'idle' }]);
  store.setDeviceSessions('hidden', 'Hidden', [{ ...worker, id: 'hidden', deviceLinkDeviceId: 'hidden', deviceLinkDeviceName: 'Hidden' }]);
  store.setPendingInteractions(worker.id, [{ request: { kind: 'permission', requestId: 'permission' } }], { deviceId: 'pc' });
  const sessions = store.getHomeSessions();
  const devices = [{ deviceId: 'mac', name: 'Mac', canOpen: true, state: 'ready' }] as const;
  const remote = conversationSearchOriginsFromDeviceModels(devices);
  let shown: string[] = [];
  let cached: ConversationSearchDeviceOrigin[] = [];
  function Home({ expired = false, revoked = '', selected = null }: { expired?: boolean; revoked?: string; selected?: string | null }) {
    const rows = useOrcaQuestionRows(sessions, 1, () => true);
    const scope = homeSearchScope(sessions, rows.visibleWorkerIds, devices, selected, new Set([revoked]), 'partial', expired);
    cached = scope.cachedSearchOrigins;
    search = useConversationSearch({ enabled: true, origins: remote, projects: [] });
    const filter = !search.query.trim() && search.activeFilterCount
      ? createHomeSearchSessionFilter([...remote, ...cached], { agentKind: search.agentFilter }, Date.now(), {
        projects: 'all', deviceScope: scope.searchDeviceScope,
      }) : undefined;
    const home = buildMobileHomePresentation({
      sessions: excludeOrcaWorkerSessions(sessions, rows.visibleWorkerIds), sessionFilter: filter, pendingInteractionIndex: rows.pendingInteractionIndex,
    });
    shown = mobileHomeSessionItems(home).map(item => item.session.id);
    return null;
  }
  try {
    await act(async () => root.render(<Home />));
    expect(shown).toEqual(['worker']);
    act(() => search.setAgentFilter('cc'));
    expect(shown).toEqual(['worker']);
    expect(cached).toEqual([{ deviceId: 'pc', deviceName: 'PC', reachable: false }]);
    expect(remote.map(row => row.deviceId)).toEqual(['mac']);
    expect(searchConversationsAcrossDevices).not.toHaveBeenCalled();
    act(() => search.setAgentFilter('codex'));
    expect(shown).toEqual([]);
    act(() => search.setAgentFilter('cc'));
    for (const blocked of [<Home expired />, <Home revoked="pc" />, <Home selected="mac" />]) {
      await act(async () => root.render(blocked));
      expect(cached).toEqual([]);
      expect(shown).toEqual([]);
    }
  } finally {
    store.clear();
  }
});

describe('Home View all destinations', () => {
  const six = () => Array.from({ length: 6 }, (_, i) => scopedSession(String(i + 1), 2));
  type Params = ReturnType<typeof homeViewAllParams>;
  function rows(sessions: RemoteSession[], params: Params) {
    const filter = homeViewAllFilter(params.viewAllStatus, params.viewAllAgent, params.viewAllActivity);
    return selectVisibleDeviceSessions(filter ? sessions.filter(filter) : sessions, 'pc', '/repo');
  }

  it('carries effective status and engine into a project and drops them on route reuse without a filter', () => {
    const sessions: RemoteSession[] = [...six(), { ...scopedSession('7'), agentKind: 'cc' }];
    const route = homeViewAllParams(true, 'active', 'codex', 'all');
    expect(rows(sessions, route).map(s => s.id)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(rows(sessions, homeViewAllParams(false, 'active', 'codex', 'all'))).toHaveLength(7);
    const mixed: RemoteSession[] = [...sessions, { ...scopedSession('8'), status: 'archived' }];
    expect(rows(mixed, homeViewAllParams(true, 'archived', 'codex', 'all')).map(s => s.id)).toEqual(['8']);
    expect(rows(mixed, {})).toHaveLength(8);
    expect(homeViewAllFilter('active', 'unknown', '1d')).toBeUndefined();
  });

  it('updates a mounted destination when a scoped route replaces another or returns to normal navigation', async () => {
    const sessions = [...six(), { ...scopedSession('7', 10), agentKind: 'cc' as const }];
    let count = 0;
    function Device({ params }: { params: Parameters<typeof useHomeViewAllFilter>[0] }) {
      const filter = useHomeViewAllFilter(params, 0);
      count = filter ? sessions.filter(filter).length : sessions.length;
      return null;
    }
    const project = { workingDir: '/repo', ...homeViewAllParams(true, 'active', 'cc', 'all') };
    const group = { automationGroupKey: 'schedule:job', ...homeViewAllParams(true, 'active', 'all', '3d') };
    await act(async () => root.render(<Device params={project} />));
    expect(count).toBe(1);
    await act(async () => root.render(<Device params={group} />));
    expect(count).toBe(6);
    await act(async () => root.render(<Device params={{ ...project, search: '1' }} />));
    expect(count).toBe(7);
    await act(async () => root.render(<Device params={{ workingDir: '/repo' }} />));
    expect(count).toBe(7);
    await act(async () => root.render(<Device params={homeViewAllParams(true, 'active', 'cc', 'all')} />));
    expect(count).toBe(7);
  });

  it('intersects snapshot and live automation group members with activity, status and engine', () => {
    const sessions: RemoteSession[] = [...six(), scopedSession('7', 10)].map(s => ({ ...s, source: 'scheduler' }));
    const group = (params: Params, ids: string[]) => {
      const items = buildRemoteSessionSections(rows(sessions, params), Date.now(), {
        statusFilter: 'all', groupAutomations: false,
      }).flatMap(section => section.data);
      return automationScopeItems(items, ids, 'fallback:project:/repo:Job', null).map(item => item.session.id).sort();
    };
    const route = homeViewAllParams(true, 'active', 'all', '3d');
    const firstSix = six().map(s => s.id);
    expect(group(route, firstSix)).toEqual(firstSix);
    expect(group(route, ['1', '7'])).toEqual(firstSix);
    expect(group(homeViewAllParams(false, 'active', 'all', 'all'), firstSix)).toHaveLength(7);
    sessions[0] = { ...sessions[0], status: 'archived' };
    sessions[1] = { ...sessions[1], agentKind: 'cc' };
    expect(group(homeViewAllParams(true, 'active', 'codex', '3d'), firstSix)).toEqual(['3', '4', '5', '6']);
    vi.advanceTimersByTime(2 * 86_400_000);
    expect(group(route, firstSix)).toEqual([]);
  });

  describe('automation groups', () => {
    const pc = { deviceId: 'pc', name: 'PC' };
    type RouteParams = Partial<ReturnType<typeof homeAutomationRouteParams>> & Parameters<typeof useHomeViewAllFilter>[0];
    const job = (id: string, workingDir = '/repo/app', agentKind: 'cc' | 'codex' = 'codex'): RemoteSession =>
      ({ ...scopedSession(id), source: 'scheduler', workingDir, agentKind });
    const jobs = (workingDir?: string) => six().map(({ id }) => job(id, workingDir));

    function listed(sessions: readonly RemoteSession[], grouped: boolean) {
      const scheduleIndex = new Map(sessions.map(({ id }) => [id, {
        scheduleId: 'job', scheduleName: 'Job', unreadRunIds: [], unreadCount: 0, running: false, latestRunAt: 0,
      }]));
      return buildRemoteSessionSections(sessions, Date.now(), { statusFilter: 'all', groupAutomations: grouped, scheduleIndex })
        .flatMap(section => section.data);
    }
    function groupOf(sessions: readonly RemoteSession[]): RemoteAutomationSessionGroup {
      const [item] = listed(sessions, true);
      return item!.automationGroup!;
    }
    function homeGroup(sessions: readonly RemoteSession[], selected: readonly string[]) {
      const projects = listConversationSearchProjects(sessions);
      const selection = selected.length
        ? projects.filter(project => selected.includes(project.workingDir)).map(project => project.key) : 'all' as const;
      const visible = sessions.filter(createHomeSearchSessionFilter([{ deviceId: 'pc', deviceName: 'PC', reachable: true }],
        {}, Date.now(), { projects: selection, projectOptions: projects }));
      return { group: groupOf(visible), scope: { allProjects: true, selection, projects } };
    }
    function throughRouter(params: RouteParams): RouteParams {
      const url = new URL(resolveHref({ pathname: '/devices/[deviceId]', params: { ...params } }), 'http://app');
      return Object.fromEntries([...url.searchParams].map(([key, value]) => {
        try { return [key, decodeURIComponent(value)]; } catch { return [key, value]; }
      }));
    }
    async function opened(sessions: readonly RemoteSession[], sent: RouteParams) {
      const params = throughRouter(sent);
      let visible: readonly RemoteSession[] = [];
      function Device() {
        const filter = useHomeViewAllFilter(params, 0);
        visible = selectVisibleDeviceSessions(filter ? sessions.filter(filter) : sessions, 'pc', null);
        return null;
      }
      await act(async () => root.render(<Device />));
      return automationScopeItems(listed(visible, false), JSON.parse(params.automationSessionIds!),
        params.automationGroupKey!, params.automationWorkingDir ?? null).map(item => item.session.id).sort();
    }
    const unfiltered = homeViewAllParams(true, 'active', 'all', 'all');

    it('keeps the selected projects when the automation folder opens every run', async () => {
      const sessions = [...jobs(), job('7', '/repo/web'), job('8', '/repo/docs')];
      const one = homeGroup(sessions, ['/repo/app']);
      expect(one.group.sessionCount).toBe(6);
      expect(await opened(sessions, homeAutomationRouteParams(one.group, pc, unfiltered, one.scope)))
        .toEqual(['1', '2', '3', '4', '5', '6']);
      const two = homeGroup(sessions, ['/repo/app', '/repo/web']);
      const route = homeAutomationRouteParams(two.group, pc, unfiltered, two.scope);
      expect(await opened(sessions, route)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
      expect(await opened([...sessions, job('9', '/repo/web')], route)).toHaveLength(8);
    });

    it('restores every run after the project selection or all filters are cleared', async () => {
      const sessions = [...jobs(), job('7', '/repo/web')];
      const { group, scope } = homeGroup(sessions, []);
      const base = {
        deviceId: 'pc', name: 'PC', automationGroupKey: 'schedule:job', automationName: group.title,
        automationSessionIds: JSON.stringify(group.sessionIds),
      };
      expect(homeAutomationRouteParams(group, pc, unfiltered, scope)).toEqual({ ...base, ...unfiltered });
      expect(homeAutomationRouteParams(group, pc, {}, scope)).toEqual(base);
      const selected = homeGroup(sessions, ['/repo/app']);
      expect(homeAutomationRouteParams(selected.group, pc, unfiltered, { ...selected.scope, allProjects: false })).toEqual({
        ...base, ...unfiltered, automationWorkingDir: '/repo/app',
        automationSessionIds: JSON.stringify(selected.group.sessionIds),
      });
      expect(await opened(sessions, homeAutomationRouteParams(group, pc, unfiltered, scope))).toHaveLength(7);
      expect(await opened(sessions, homeAutomationRouteParams(group, pc, {}, scope))).toHaveLength(7);
    });

    it.each(['/repo/my app', '/项目/应用', 'C:\\Work\\My App', '/repo/a,b', '/repo/100%25 [x] "q" & #1'])(
      'round-trips the selected directory %s through the route', async (directory) => {
        const sessions = [...jobs(directory), job('7', '/repo/web')];
        const { group, scope } = homeGroup(sessions, [directory]);
        const route = homeAutomationRouteParams(group, pc, unfiltered, scope);
        expect(JSON.parse(throughRouter(route).viewAllProjects!)).toEqual([directory]);
        expect(await opened(sessions, route)).toEqual(['1', '2', '3', '4', '5', '6']);
      },
    );

    it.each(['', '[]', '[" "]', 'null', '{}', '[1]', '["/repo/app"'])(
      'shows no runs for the unusable project scope %j', async (viewAllProjects) => {
        const sessions = jobs();
        const { group, scope } = homeGroup(sessions, []);
        const route = homeAutomationRouteParams(group, pc, unfiltered, scope);
        expect(await opened(sessions, { ...route, viewAllProjects })).toEqual([]);
      },
    );

    it('keeps the Home filters when a filtered project opens one of its automation groups', async () => {
      const sessions = [...jobs(), job('7', '/repo/app', 'cc')];
      const project = { workingDir: '/repo/app', ...homeViewAllParams(true, 'active', 'codex', 'all') };
      const group = groupOf(sessions.filter(homeViewAllFilter('active', 'codex', 'all')!));
      expect(group.sessionCount).toBe(6);
      const route = nestedAutomationRouteParams(group, pc, project);
      expect(route.automationWorkingDir).toBe('/repo/app');
      expect(await opened(sessions, route)).toEqual(['1', '2', '3', '4', '5', '6']);
      const all = groupOf(sessions);
      const plain = {
        deviceId: 'pc', name: 'PC', automationGroupKey: 'schedule:job', automationName: all.title,
        automationWorkingDir: '/repo/app', automationSessionIds: JSON.stringify(all.sessionIds),
      };
      expect(nestedAutomationRouteParams(all, pc, {})).toEqual(plain);
      expect(nestedAutomationRouteParams(all, pc, { ...project, search: '1' })).toEqual(plain);
      expect(await opened(sessions, plain)).toHaveLength(7);
    });
  });
});



it('keeps one reachable remote question when empty Home filters hide or restore the Lead', async () => {
  const lead: RemoteSession = {
    id: 'lead', orcaRole: 'lead', agentKind: 'codex', title: 'Lead', userId: 'u', model: 'x',
    permissionMode: 'default', fastMode: false, effort: 'medium', workspaceKind: 'project', workingDir: '/repo',
    status: 'active', userSendAt: null, createdAt: '2026-09-01', updatedAt: '2026-09-01',
    deviceLinkDeviceId: 'mac', deviceLinkDeviceName: 'Mac',
  };
  const worker: RemoteSession = {
    ...lead, id: 'worker', orcaRole: null, agentKind: 'cc' as const, deviceLinkDeviceId: 'pc', deviceLinkDeviceName: 'PC',
    orcaRemoteLead: { leadDeviceId: 'mac', leadDeviceName: 'Mac', leadSessionId: lead.id, leadTitle: 'Lead', workerLabel: 'dev' },
  };
  const devices = [{ deviceId: 'mac', name: 'Mac', canOpen: true, state: 'ready' }] as const;
  const origins = conversationSearchOriginsFromDeviceModels(devices);
  const nowMs = Date.now();
  store.setDeviceSessions('mac', 'Mac', [lead]);
  store.setDeviceSessions('pc', 'PC', [worker]);
  const sessions = store.getHomeSessions();
  store.setPendingInteractions(worker.id, [{ request: { kind: 'ask_user_question', requestId: 'pending' } }], { deviceId: 'pc' });
  let visible: [string, number | undefined][] = [];
  let target: ReturnType<typeof taskListSessionTarget> = null;
  let forwarded: string | undefined;
  function Home({ ccOnly = false, revoked = '', expired = false, otherProject = false }) {
    const version = useRemoteHomeStatusVersion();
    const filters = useMemo(() => ({
      projects: 'all' as const, vendor: ccOnly ? ['cc' as const] : 'all' as const, lastActivity: 'all' as const,
    }), [ccOnly]);
    const isVisible = useMemo(() => createOrcaLeadHomeVisibilityPredicate({ selectedDeviceId: null, filters, nowMs }), [filters]);
    const display = useOrcaQuestionRows(sessions, version, isVisible);
    const scope = useMemo(() => homeSearchScope(
      sessions, display.visibleWorkerIds, devices, null, new Set([revoked]), 'partial', expired,
    ), [display.visibleWorkerIds, revoked, expired]);
    const projects = useMemo(() => listConversationSearchProjects(
      excludeOrcaWorkerSessions(sessions), new Set(['mac']), undefined, scope.searchDeviceScope,
    ), [scope]);
    search = useConversationSearch({ enabled: true, origins, projects });
    const { query, activeFilterCount, agentFilter } = search;
    const input = useMemo(() => !query.trim() && activeFilterCount ? {
      origins: [...origins, ...scope.cachedSearchOrigins],
      filters: { agentKind: agentFilter }, now: nowMs,
      sharing: { projects: otherProject ? [projects[0].key] : 'all' as const, projectOptions: projects, deviceScope: scope.searchDeviceScope },
    } : undefined, [query, activeFilterCount, agentFilter, scope, otherProject, projects]);
    const { rows, sessionFilter } = useFilteredHomeQuestions(sessions, version, isVisible, display, scope, input);
    const home = buildMobileHomePresentation({
      sessions: excludeOrcaWorkerSessions(sessions, rows.visibleWorkerIds),
      sessionFilter, pendingInteractionIndex: rows.pendingInteractionIndex, now: nowMs,
    });
    const items = mobileHomeSessionItems(applyHomeContentFilters(home, filters, nowMs));
    visible = items.map(item => [item.session.id, rows.pendingInteractionIndex.get(item.session.id)]);
    forwarded = rows.workerTargets.current.get(lead.id)?.id;
    const item = items[0];
    target = item ? taskListSessionTarget({ ...item, session: rows.workerTargets.current.get(item.session.id) ?? item.session }, () => null) : null;
    return null;
  }
  function check(row: string) {
    expect(visible).toEqual([[row, 1]]);
    expect(forwarded).toBe(row === lead.id ? worker.id : undefined);
    expect(target).toMatchObject({ sessionId: worker.id, deviceId: 'pc' });
  }
  try {
    await act(async () => root.render(<Home />));
    check(lead.id);
    act(() => search.setAgentFilter('cc'));
    check(worker.id);
    expect(origins.map(origin => origin.deviceId)).toEqual(['mac']);
    expect(searchConversationsAcrossDevices).not.toHaveBeenCalled();
    expect(store.getHomeSessions()).toBe(sessions);
    const pending = store.getPendingInteractions(worker.id, 'pc');
    act(() => store.setPendingInteractions(worker.id, [], { deviceId: 'pc' }));
    expect(visible).toEqual([]);
    expect(target).toBeNull();
    act(() => store.setPendingInteractions(worker.id, pending, { deviceId: 'pc' }));
    expect(store.getHomeSessions()).toBe(sessions);
    check(worker.id);
    for (const blocked of [<Home expired />, <Home revoked="pc" />, <Home otherProject />]) {
      await act(async () => root.render(blocked));
      expect(visible).toEqual([]);
      expect(target).toBeNull();
    }
    await act(async () => root.render(<Home />));
    act(() => search.setAgentFilter('all'));
    check(lead.id);
    act(() => search.setAgentFilter('cc'));
    act(() => search.setQuery('needle'));
    check(lead.id);
    act(() => search.setQuery('  '));
    check(worker.id);
    act(() => search.setAgentFilter('codex'));
    check(lead.id);
    act(() => search.setAgentFilter('all'));
    check(lead.id);
    await act(async () => root.render(<Home ccOnly />));
    check(worker.id);
    act(() => search.setAgentFilter('cc'));
    await act(async () => root.render(<Home revoked="pc" />));
    expect(visible).toEqual([]);
    expect(target).toBeNull();
  } finally {
    store.clear();
  }
});

it('retains a project selection until the Home directory is ready', async () => {
  const retainedState = new HomeViewSession();
  retainedState.write('search.projectSelection', ['mac:/repo']);
  await act(async () => root.render(<Probe retainedState={retainedState} projects={[]} projectsReady={false} />));
  expect(search.projectSelection).toEqual(['mac:/repo']);
  await act(async () => root.render(<Probe retainedState={retainedState} projects={[]} projectsReady />));
  expect(search.projectSelection).toBe('all');
});
describe('Home project selection across device directories', () => {
  let retainedState: HomeViewSession;
  const device = (deviceId: string, name = 'Studio', state: ConversationSearchDeviceModel['state'] = 'offline') =>
    ({ deviceId, name, canOpen: state === 'ready', state });
  const legacy = device('legacy');
  const current = device('current');
  const other = device('other', 'Desk');
  const full = [legacy, current, other];
  const partial = [current, other];
  const row = (id: string, workingDir: string) => ({
    createdAt: '2026-09-01', updatedAt: '2026-09-01', id, title: 'needle ' + id, workingDir, userId: 'u', model: 'x',
    permissionMode: 'default', fastMode: false, effort: 'medium', workspaceKind: 'project' as const,
    status: 'active' as const, agentKind: 'cc' as const, userSendAt: null,
  });

  beforeEach(() => {
    retainedState = new HomeViewSession();
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    store.setDeviceSessions('legacy', 'Studio', [row('x', '/repo')]);
    store.setDeviceSessions('other', 'Desk', [row('y', '/other')]);
  });
  afterEach(() => { store.clear(); });

  async function refresh(devices: typeof full, complete: boolean, revokedDeviceIds = new Set<string>()) {
    if (complete) store.setDeviceIdentity(devices);
    store.setDeviceDirectory(devices, complete);
    const sessions = store.getHomeSessions();
    const deviceScope = { identity: homeSearchDeviceIdentity(devices, sessions), revokedDeviceIds };
    const origins = conversationSearchOriginsFromDeviceModels(devices);
    const cached = cachedHomeSearchOrigins(sessions, devices, {
      ...deviceScope, rosterState: complete ? 'complete' : 'partial', budgetExpired: false,
    });
    const projects = listConversationSearchProjects(sessions,
      new Set([...origins, ...cached].map(origin => origin.deviceId)), undefined, deviceScope);
    const projectsReady = homeSearchProjectsReady({
      deviceIdentityCacheReady: true, hasSyncedOnce: true, directoryBudgetObservedExpired: false,
    });
    await act(async () => root.render(
      <Probe retainedState={retainedState} projects={projects} origins={origins} projectsReady={projectsReady} />,
    ));
    const visible = () => {
      const sessionFilter = createHomeSearchSessionFilter([...origins, ...cached], {}, Date.now(), {
        projects: search.physicalProjectSelection, projectOptions: projects, deviceScope,
      });
      return buildMobileHomePresentation({ devices, sessions, sessionFilter, searchQuery: '' })
        .projects.flatMap(group => group.sessions.map(item => item.session.id)).sort();
    };
    const toggle = (key = projects.find(p => p.workingDir === '/repo')!.key) => {
      expect(projects.some(project => project.key === key)).toBe(true);
      act(() => search.setProjectSelection(nextConversationSearchProjectSelection(search.projectSelection, key)));
    };
    return { visible, toggle };
  }
  async function check(view: Awaited<ReturnType<typeof refresh>>, key: string, expectedHits: string[]) {
    expect(search.projectSelection).toEqual([key]);
    expect(view.visible()).toEqual(['x']);
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map(result => result.session.id)).toEqual(expectedHits);
    act(() => search.setQuery(''));
    expect(view.visible()).toEqual(['x']);
  }

  it.each([
    { phase: 'render observes expiry', expired: false, hasSyncedOnce: true },
    { phase: 'response arrives out of budget', expired: true, hasSyncedOnce: true },
    { phase: 'timer retires the directory first', expired: true, hasSyncedOnce: false },
  ])('retains the physical project when $phase', async ({ expired, hasSyncedOnce }) => {
    (await refresh(full, true)).toggle();
    const interim = await refresh(partial, false);
    expect(interim.visible()).toEqual(['x']);
    expect(search.projectSelection).toEqual(['current:/repo']);

    const budget = expired ? { expired } : { expired, wallUntil: 1000, monoUntil: 1000 };
    const directoryBudgetObservedExpired = observeDirectoryBudgetExpiry(budget, 1001, 999);
    expect(directoryBudgetObservedExpired).toBe(true);
    const projectsReady = homeSearchProjectsReady({
      deviceIdentityCacheReady: true, hasSyncedOnce, directoryBudgetObservedExpired,
    });
    await act(async () => root.render(
      <Probe retainedState={retainedState} projects={[]} origins={[]} projectsReady={projectsReady} />,
    ));
    expect(search.physicalProjectSelection).toEqual(['legacy:/repo']);
    expect(search.scopedOrigins).toEqual([]);
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results).toEqual([]);

    const restored = await refresh(full, true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.scopedOrigins.map(origin => origin.deviceId)).toEqual(['legacy']);
    expect(search.results.map(result => result.session.id)).toEqual(['x']);
    act(() => search.setQuery(''));
    expect(restored.visible()).toEqual(['x']);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['complete', 'partial'])('keeps a project selected in the %s roster across refreshes', async timing => {
    const initial = await refresh(full, true);
    if (timing === 'complete') initial.toggle();
    const interim = await refresh(partial, false);
    if (timing === 'partial') interim.toggle();
    expect(search.scopedOrigins).toEqual([]);
    await check(interim, 'current:/repo', []);
    await check(await refresh(full, true), 'legacy:/repo', ['x']);
    const repeated = await refresh(full, true);
    await check(repeated, 'legacy:/repo', ['x']);
    repeated.toggle();
    expect(search.projectSelection).toBe('all');
    expect(repeated.visible()).toEqual(['x', 'y']);
    await refresh(partial, false);
    expect(search.projectSelection).toBe('all');
  });

  it('does not add namesakes to a retained project or send its query to another device', async () => {
    (await refresh(full, true)).toggle();
    const connected = device('current', 'Studio', 'ready');
    const twin = device('twin', 'Studio', 'ready');
    await check(await refresh([connected, other, twin], false), 'legacy:/repo', []);
    store.setDeviceSessions('current', 'Studio', [row('z', '/repo')]);
    const merged = await refresh([connected, other], false);
    await check(merged, 'current:/repo', []);
    merged.toggle('other:/other');
    expect(merged.visible()).toEqual(['x', 'y']);
    merged.toggle('other:/other');
    await check(await refresh(full, true), 'legacy:/repo', ['x']);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('limits retained hits and presses to the physical project before the next page arrives', async () => {
    store.setDeviceSessions('legacy', 'Studio', [row('x', '/repo'), row('z', '/another')]);
    const initial = await refresh(full, true);
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    const { canOpenSession } = search;
    const outside = search.results.find(item => item.session.id === 'z')!;
    expect(canOpenSession(outside)).toBe(true);
    initial.toggle('legacy:/repo');
    expect(search.results.map(item => item.session.id)).toEqual(['x']);
    expect(canOpenSession(outside)).toBe(false);
    const retained = search.results[0]!;
    expect(canOpenSession(retained)).toBe(true);
    await refresh(partial, false, new Set(['legacy']));
    expect(canOpenSession(retained)).toBe(false);
    expect(search.results.some(item => item.session.deviceLinkDeviceId === 'legacy')).toBe(false);
  });

  it('limits an active query while its physical device is absent and resumes only on that device', async () => {
    (await refresh(full, true)).toggle();
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map(result => result.session.id)).toEqual(['x']);
    await refresh([device('current', 'Studio', 'ready'), other], false);
    expect(search.results).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results).toEqual([]);
    expect(invoke).not.toHaveBeenCalled();
    const restored = await refresh(full, true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map(result => result.session.id)).toEqual(['x']);
    act(() => search.setQuery(''));
    expect(restored.visible()).toEqual(['x']);
  });

  it('keeps a live selection separate from cached rows sharing its storage key and path', async () => {
    store.setDeviceSessions('current', 'Studio', [row('z', '/repo')]);
    (await refresh(full, true)).toggle('current:/repo');
    const merged = await refresh(partial, true);
    expect(store.getSessions().filter(s => s.canonicalDeviceId === 'current')).toHaveLength(2);
    expect(merged.visible()).toEqual(['z']);
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map(result => result.session.id)).toEqual(['z']);
    await refresh(full, true);
    expect(search.projectSelection).toEqual(['current:/repo']);
  });

  it('removes only the revoked member from a multi-selection when its display key is reused', async () => {
    const initial = await refresh(full, true);
    initial.toggle();
    initial.toggle('other:/other');
    store.setDeviceSessions('current', 'Studio', [row('z', '/repo')]);
    const view = await refresh(partial, false, new Set(['legacy']));
    expect(search.projectSelection).toEqual(['other:/other']);
    expect(view.visible()).toEqual(['y']);
    expect(search.scopedOrigins.map(origin => origin.deviceId)).toEqual(['other']);
  });

  it.each(['revoked', 'removed', 'disabled'])('drops a %s project without inheriting its display key', async reason => {
    await refresh(full, true);
    (await refresh(partial, false)).toggle();
    store.setDeviceSessions('current', 'Studio', [row('z', '/repo')]);
    if (reason === 'removed') store.removeDevice('legacy');
    const devices = reason === 'disabled' ? [device('current', 'Studio', 'remote_disabled'), other] : partial;
    await refresh(devices, false, new Set(reason === 'revoked' ? ['legacy'] : []));
    expect(search.projectSelection).toBe('all');
    await refresh(full, true);
    expect(search.projectSelection).toBe('all');
  });
});
it('propagates a changed source before the executing device ranks and limits matches', async () => {
  vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
  const match = page.results[0]!;
  const rows = [
    ...Array.from({ length: 24 }, (_, index) => ({
      ...match, rankScore: 100 - index, session: { ...match.session, id: 'ordinary-' + index, source: 'desktop' },
    })),
    { ...match, session: { ...match.session, id: 'page', source: 'plugin-page', pluginSession: { instanceId: 'editor', name: 'Editor' } } },
  ];
  invoke.mockImplementation(async (_device, _channel, args: [ConversationSearchRequest]) => {
    const request = args[0];
    const source = request.filters?.pluginSource;
    const results = source === 'ordinary' ? rows.filter(row => row.session.source !== 'plugin-page')
      : Array.isArray(source) ? rows.filter(row => row.session.source === 'plugin-page') : rows;
    return { ...page, results: results.slice(0, request.limit ?? 24) };
  });
  await start();
  expect(search.results).toHaveLength(24);
  await act(async () => root.render(createElement(Probe, {
    pluginSources: [{ instanceId: 'editor', name: 'Editor' }],
  })));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(search.results.map(result => result.session.id)).toEqual(['page']);
  expect(search.results[0]?.session.pluginSession).toEqual({ instanceId: 'editor', name: 'Editor' });
  expect(search.results[0]?.subtitle).toContain('Editor');
  expect(invoke.mock.calls.at(-1)?.[2][0].filters.pluginSource).toEqual(['editor']);
});

describe('mobile search keeps the previous page while typing', () => {
  const ids = () => search.results.map((result) => result.session.id);
  const settleDebounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
  function hits(...keys: string[]): ConversationSearchResponse {
    const match = page.results[0]!;
    return { ...page, results: keys.map((key) => ({ ...match, session: { ...match.session, id: key } })) };
  }
  function deferSearch() {
    const replies: { query: string; resolve: (value: ConversationSearchResponse) => void; reject: (reason?: unknown) => void }[] = [];
    vi.mocked(searchConversationsAcrossDevices).mockImplementation((_origins, request) => new Promise<ConversationSearchResponse>((resolve, reject) => {
      replies.push({ query: request.query, resolve, reject });
    }));
    return replies;
  }
  async function typeAndAnswer(query: string, ...keys: string[]) {
    const replies = deferSearch();
    await render();
    act(() => search.setQuery(query));
    await settleDebounce();
    await act(async () => replies[0]!.resolve(hits(...keys)));
    expect(search.status).toBe('ready');
    expect(ids()).toEqual(keys);
    return replies;
  }

  it('keeps the previous page visible while a longer query is searching and swaps in the new page', async () => {
    const replies = await typeAndAnswer('ab', 'ab');
    act(() => search.setQuery('abc'));
    expect(search.status).toBe('searching');
    expect(ids()).toEqual(['ab']);
    expect(shouldReplaceListWithSearchResults(search.query, search.status)).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(replies).toHaveLength(1);
    expect(ids()).toEqual(['ab']);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(replies.map((reply) => reply.query)).toEqual(['ab', 'abc']);
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('searching');
    await act(async () => replies[1]!.resolve(hits('abc')));
    expect(ids()).toEqual(['abc']);
    expect(search.status).toBe('ready');
  });

  it('replaces the retained page on every incremental publish without mixing rows of two queries', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const replies = new Map<string, (value: ConversationSearchResponse) => void>();
    invoke.mockImplementation((deviceId: string, _channel: string, args: unknown[]) => new Promise<ConversationSearchResponse>((resolve) => {
      replies.set(`${(args[0] as ConversationSearchRequest).query}:${deviceId}`, resolve);
    }));
    await act(async () => root.render(<Probe origins={[
      { deviceId: 'mac', deviceName: 'Mac', reachable: true },
      { deviceId: 'slow', deviceName: 'Slow', reachable: true },
    ]} />));
    const answer = (key: string, ...keys: string[]) => act(async () => replies.get(key)!(hits(...keys)));
    act(() => search.setQuery('ab'));
    await settleDebounce();
    await answer('ab:mac', 'ab-mac');
    await answer('ab:slow', 'ab-slow');
    expect(ids()).toEqual(['ab-mac', 'ab-slow']);
    expect(search.status).toBe('ready');

    act(() => search.setQuery('abc'));
    expect(ids()).toEqual(['ab-mac', 'ab-slow']);
    expect(search.status).toBe('searching');
    await settleDebounce();
    expect(ids()).toEqual(['ab-mac', 'ab-slow']);
    await answer('abc:mac', 'abc-mac');
    expect(ids()).toEqual(['abc-mac']);
    expect(search.status).toBe('searching');
    await answer('abc:slow', 'abc-slow');
    expect(ids()).toEqual(['abc-mac', 'abc-slow']);
    expect(search.status).toBe('ready');
  });

  it('keeps the page of the current text when the typed query is replaced back and drops the replaced reply', async () => {
    const replies = await typeAndAnswer('ab', 'ab');
    act(() => search.setQuery('abc'));
    await settleDebounce();
    expect(replies.map((reply) => reply.query)).toEqual(['ab', 'abc']);
    expect(ids()).toEqual(['ab']);
    act(() => search.setQuery('ab'));
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('searching');
    await act(async () => replies[1]!.resolve(hits('abc')));
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('searching');
    await settleDebounce();
    expect(replies.map((reply) => reply.query)).toEqual(['ab', 'abc', 'ab']);
    expect(ids()).toEqual(['ab']);
    await act(async () => replies[2]!.resolve(hits('ab')));
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('ready');
  });

  it.each(['has no matches', 'fails'] as const)('clears the previous page when the new query %s', async (outcome) => {
    const replies = await typeAndAnswer('ab', 'ab');
    act(() => search.setQuery('abc'));
    expect(ids()).toEqual(['ab']);
    await settleDebounce();
    await act(async () => {
      if (outcome === 'fails') replies[1]!.reject(new Error('search failed'));
      else replies[1]!.resolve(hits());
    });
    expect(ids()).toEqual([]);
    expect(search.status).toBe('ready');
  });

  it('treats a whitespace-only query as emptied and starts the next query from an empty page', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockResolvedValue(page);
    await start();
    expect(ids()).toEqual(['body-match']);
    act(() => search.setQuery(' \t '));
    expect(search.status).toBe('idle');
    expect(ids()).toEqual([]);
    act(() => search.setQuery('needle again'));
    expect(search.status).toBe('searching');
    expect(ids()).toEqual([]);
    await settleDebounce();
    expect(ids()).toEqual(['body-match']);
  });
});

describe('mobile search scope refresh', () => {
  it.each(['mac', null])('limits retained hits and presses to the selected device when switching from %s', async (selectedDeviceId) => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const devices = [
      { deviceId: 'mac', name: 'Mac', canOpen: true, state: 'ready' },
      { deviceId: 'pc', name: 'PC', canOpen: true, state: 'ready' },
    ] as const;
    const select = (deviceId: string | null) => act(async () => root.render(
      <Probe origins={conversationSearchOriginsFromDeviceModels(devices, { selectedDeviceId: deviceId })} />,
    ));
    const replies: ((value: ConversationSearchResponse) => void)[] = [];
    invoke.mockImplementation(() => new Promise<ConversationSearchResponse>((resolve) => replies.push(resolve)));
    const debounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const targets = () => search.results.map(item => taskListSessionTarget(item, () => null)?.deviceId);
    await select(selectedDeviceId);
    act(() => search.setQuery('needle'));
    await debounce();
    await act(async () => { for (const resolve of replies.splice(0)) resolve(page); });
    expect(targets()).toEqual(selectedDeviceId ? ['mac'] : ['mac', 'pc']);
    const mac = search.results[0]!;
    const { canOpenSession } = search;
    expect(canOpenSession(mac)).toBe(true);
    act(() => search.setSortBy('activityDesc'));
    await debounce();
    const late = replies.splice(0);
    expect(late).toHaveLength(selectedDeviceId ? 1 : 2);
    await select('pc');
    const retained = selectedDeviceId ? [] : ['pc'];
    expect(targets()).toEqual(retained);
    expect(canOpenSession(mac)).toBe(false);
    expect(search.status).toBe('searching');
    expect(search.query).toBe('needle');
    expect(search.sortBy).toBe('activityDesc');
    await debounce();
    expect(invoke.mock.calls.at(-1)?.[0]).toBe('pc');
    expect(replies).toHaveLength(1);
    await act(async () => { for (const resolve of late) resolve(page); });
    expect(targets()).toEqual(retained);
    expect(canOpenSession(mac)).toBe(false);
    expect(search.status).toBe('searching');
    const hit = {
      messageId: 'message', messageClientId: 'pc-client', role: 'assistant' as const,
      createdAt: '2026-08-19T00:00:00.000Z', snippet: 'needle', preview: 'needle', score: 1, ftsRank: 1, vectorRank: null,
    };
    await act(async () => replies.shift()!({ ...page, results: [{
      ...page.results[0]!, matchKind: 'content', contentHit: hit, contentHits: [hit],
    }] }));
    expect(search.status).toBe('ready');
    expect(targets()).toEqual(['pc']);
    expect(canOpenSession(mac)).toBe(false);
    expect(canOpenSession(search.results[0]!)).toBe(true);
    expect(taskListSessionTarget(search.results[0]!, () => null)).toMatchObject({
      deviceId: 'pc', sessionId: mac.session.id, focusClientId: 'pc-client',
    });
    const pc = search.results[0]!;
    await select('mac');
    expect(targets()).toEqual([]);
    await debounce();
    await act(async () => replies.shift()!({ ...page, results: [] }));
    expect(search.status).toBe('ready');
    expect(targets()).toEqual([]);
    expect(canOpenSession(pc)).toBe(false);
  });

  it('shows the fast device before the slow device and stays loading until both finish', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const replies = new Map<string, (value: ConversationSearchResponse) => void>();
    invoke.mockImplementation((deviceId: string) => new Promise<ConversationSearchResponse>((resolve) => {
      replies.set(deviceId, resolve);
    }));
    await act(async () => root.render(<Probe origins={[
      { deviceId: 'mac', deviceName: 'Mac', reachable: true },
      { deviceId: 'slow', deviceName: 'Slow', reachable: true },
    ]} />));
    act(() => search.setQuery('needle'));
    expect(search.status).toBe('searching');
    expect(search.results).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => replies.get('mac')!(page));
    expect(search.status).toBe('searching');
    expect(search.results.map((result) => result.session.deviceLinkDeviceId)).toEqual(['mac']);
    expect(shouldReplaceListWithSearchResults(search.query, search.status)).toBe(true);
    await act(async () => replies.get('slow')!(page));
    expect(search.status).toBe('ready');
    expect(search.results.map((result) => result.session.deviceLinkDeviceId)).toEqual(['mac', 'slow']);
  });

  it('drops old queued sends and late replies when a new query replaces the visible partial page', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const sent: string[] = [];
    let releaseQueued!: () => void;
    let releaseLate!: (value: ConversationSearchResponse) => void;
    invoke.mockImplementation((deviceId: string, _channel: string, args: unknown[], opts?: { preSend?: () => void }) => {
      const query = (args[0] as ConversationSearchRequest).query;
      if (query === 'needle' && deviceId === 'queued') {
        return new Promise<ConversationSearchResponse>((resolve, reject) => {
          releaseQueued = () => {
            try {
              opts?.preSend?.();
              sent.push(`${query}:${deviceId}`);
              resolve(page);
            } catch (error) { reject(error); }
          };
        });
      }
      opts?.preSend?.();
      sent.push(`${query}:${deviceId}`);
      if (query === 'needle' && deviceId === 'late') {
        return new Promise<ConversationSearchResponse>((resolve) => { releaseLate = resolve; });
      }
      return Promise.resolve({ ...page, results: page.results.map((item) => ({
        ...item, session: { ...item.session, id: query },
      })) });
    });
    await act(async () => root.render(<Probe origins={[
      { deviceId: 'mac', deviceName: 'Mac', reachable: true },
      { deviceId: 'queued', deviceName: 'Queued', reachable: true },
      { deviceId: 'late', deviceName: 'Late', reachable: true },
    ]} />));
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map((result) => result.session.id)).toEqual(['needle']);
    act(() => search.setQuery('latest'));
    expect(search.results.map((result) => result.session.id)).toEqual(['needle']);
    expect(search.status).toBe('searching');
    await act(async () => { releaseQueued(); releaseLate(page); });
    expect(sent).not.toContain('needle:queued');
    expect(search.results.map((result) => result.session.id)).toEqual(['needle']);
    expect(search.status).toBe('searching');
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.status).toBe('ready');
    expect(search.results).toHaveLength(3);
    expect(search.results.every((result) => result.session.id === 'latest')).toBe(true);
  });

  it('keeps the real search query and filters when Home moves between hosts', async () => {
    const retainedState = new HomeViewSession();
    vi.mocked(searchConversationsAcrossDevices).mockResolvedValue(page);
    await act(async () => root.render(<Probe key="page" retainedState={retainedState} />));
    act(() => {
      search.setQuery('needle');
      search.setSortBy('activityDesc');
      search.setStatusFilter('active');
      search.setProjectSelection(['mac:/repo']);
    });
    await act(async () => root.render(<Probe key="sidebar" retainedState={retainedState} />));
    expect(search.query).toBe('needle');
    expect(search.sortBy).toBe('activityDesc');
    expect(search.statusFilter).toBe('active');
    expect(search.projectSelection).toEqual(['mac:/repo']);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map((result) => result.session.id)).toEqual(['body-match']);
  });
  it('keeps the indexed page visible when project counts and object references refresh', async () => {
    await start();
    expect(search.status).toBe('ready');
    await render(2);
    expect(shouldReplaceListWithSearchResults(search.query, search.status)).toBe(true);
    expect(search.results[0]?.session.id).toBe('body-match');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(searchConversationsAcrossDevices).toHaveBeenCalledTimes(1);
  });
  it('does not starve a pending search when equivalent snapshots arrive within the debounce', async () => {
    await render();
    act(() => search.setQuery('needle'));
    for (let count = 2; count <= 5; count++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await render(count);
    }
    expect(searchConversationsAcrossDevices).toHaveBeenCalledTimes(1);
    expect(search.status).toBe('ready');
  });
  it('still searches again for actual query and connectivity changes', async () => {
    await start();
    await render(1, false);
    expect(search.status).toBe('searching');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    act(() => search.setQuery('different'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(searchConversationsAcrossDevices).toHaveBeenCalledTimes(3);
  });
  it('ignores a late response after the query is cleared', async () => {
    let resolve!: (value: ConversationSearchResponse) => void;
    vi.mocked(searchConversationsAcrossDevices).mockReturnValue(
      new Promise((yes) => {
        resolve = yes;
      }),
    );
    await start();
    act(() => search.setQuery(''));
    await act(async () => resolve(page));
    expect(search.status).toBe('idle');
    expect(search.results).toEqual([]);
  });
});

it('releases earlier renders when projects and device reachability keep changing', async () => {
  const earlier: WeakRef<object>[] = [];
  const update = (count: number) => {
    const projects = [{ deviceId: 'mac', deviceName: 'Mac', key: 'mac:/repo', title: 'Repo', workingDir: '/repo', count }];
    earlier.push(new WeakRef(projects));
    act(() => root.render(<Probe projects={projects} reachable={count % 2 === 0} />));
    act(() => root.render(<Probe projects={projects} reachable={count % 2 !== 0} />));
  };
  for (let count = 1; count <= 20; count += 1) update(count);
  await collectGarbage();
  expect(countAlive(earlier)).toBeLessThanOrEqual(3);
});
