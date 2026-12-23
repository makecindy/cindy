// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, useCallback, useMemo, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { resolveHref } from 'expo-router/build/link/href';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStableCallback } from '@/hooks/useStableCallback';
import * as searchModule from '@/session/conversationSearch';
import * as scopeModule from '@/session/homeSearchScope';
import { selectVisibleDeviceSessions } from '@/session/mobileHome';
import { remoteSessionStore as store } from '@/session/remoteSessionStore';
import type { RemoteAutomationSessionGroup } from '@/session/sessionList';
import type { RemoteSession } from '@/session/types';
import { useConversationSearch } from '@/session/useConversationSearch';

const invoke = vi.fn();
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke }) }));
vi.mock('@/session/conversationSearch', async (original) => {
  const actual = await original<typeof import('@/session/conversationSearch')>();
  return { ...actual, searchConversationsAcrossDevices: vi.fn(actual.searchConversationsAcrossDevices) };
});
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Params = Record<string, string>;
type Search = ReturnType<typeof useConversationSearch>;

function hookFrom<T>(file: string, start: string, end: string, result: string) {
  const text = readFileSync(resolve(process.cwd(), file), 'utf8').replace(/\r\n/g, '\n');
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`Missing ${start} in ${file}`);
  const body = ts.transpileModule(`${text.slice(from, to)}\nreturn ${result};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return (input: Record<string, unknown>): T => new Function(...Object.keys(input), body)(...Object.values(input)) as T;
}
const useHomeNavigation = hookFrom<{
  openProjectSessions(project: object, search?: boolean): void;
  openAutomationGroup(group: object, options?: { allProjects?: boolean }): void;
}>('src/session/HomeSurface.tsx', '  const viewAllParams = useMemo(', '  const renderHomeRow = useCallback(',
  '{ openProjectSessions, openAutomationGroup }');
const useDeviceSearch = hookFrom<Search>(
  'app/devices/[deviceId].tsx', '  const searchOrigins = useMemo(', '  const searchQuery = ', 'indexedSearch');

function row(id: string, physical = 'current', patch: Partial<RemoteSession> = {}): RemoteSession {
  const updatedAt = new Date(Date.now() - 86_400_000).toISOString();
  return {
    id, title: `needle ${id}`, agentKind: 'codex', userId: 'u', model: 'x', permissionMode: 'default',
    fastMode: false, effort: 'medium', workspaceKind: 'project', workingDir: '/repo', status: 'active',
    userSendAt: null, createdAt: updatedAt, updatedAt, deviceLinkDeviceId: physical,
    canonicalDeviceId: 'current', deviceLinkDeviceName: 'Studio', ...patch,
  };
}
const six = () => Array.from({ length: 6 }, (_, index) => row(String(index + 1)));

let root: Root;
let search: Search;
let listed: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(searchModule.searchConversationsAcrossDevices).mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  store.clear();
  vi.useRealTimers();
});

function throughRouter(params: Params): Params {
  const url = new URL(resolveHref({ pathname: '/devices/[deviceId]', params }), 'http://app');
  return Object.fromEntries([...url.searchParams].map(([key, value]) => {
    try { return [key, decodeURIComponent(value)]; } catch { return [key, value]; }
  }));
}

async function fromHome(
  sessions: readonly RemoteSession[], selection: 'all' | string[],
  open: (navigation: ReturnType<typeof useHomeNavigation>) => void,
  { agent = 'codex', activity = 'all' } = {},
): Promise<Params> {
  const guardedPush = vi.fn();
  const projects = searchModule.listConversationSearchProjects(sessions, undefined, undefined, {
    selectedDeviceId: null, revokedDeviceIds: new Set(),
    identity: searchModule.homeSearchDeviceIdentity([{ deviceId: 'current', name: 'Studio' }], sessions),
  });
  let navigation!: ReturnType<typeof useHomeNavigation>;
  function Home() {
    navigation = useHomeNavigation({
      ...scopeModule, useCallback, useMemo, useRef, useStableCallback, guardedPush, t: (key: string) => key, setError: vi.fn(),
      remoteSessionStore: store, deviceDisplayName: () => 'Studio', filterWithoutQuery: true, listStatus: 'active',
      indexedSearch: { agentFilter: agent, lastActivityFilter: activity, physicalProjectSelection: selection },
      searchProjects: projects, swipeRegistry: { closeOpenRow: () => false }, runDisclosure: vi.fn(), setPinnedCollapsed: vi.fn(),
    });
    return null;
  }
  await act(async () => root.render(<Home />));
  open(navigation);
  return throughRouter(guardedPush.mock.calls[0]![0].params);
}

function Device({ params, tick }: { params: Params; tick: number }) {
  const sessions = store.getSessions();
  const filter = scopeModule.useHomeViewAllFilter(params, tick);
  const visible = selectVisibleDeviceSessions(filter ? sessions.filter(filter) : sessions, 'current', params.workingDir);
  listed = visible.map(session => session.id).sort();
  search = useDeviceSearch({
    ...searchModule, ...scopeModule, useMemo, useConversationSearch, params, deviceId: 'current', deviceName: 'Studio',
    deviceUnresponsive: true, sessions: visible, projectAliases: undefined,
    automationScopeKey: params.automationGroupKey ?? null, projectWorkingDir: params.workingDir ?? null,
    viewAllFilter: filter, viewAllDevices: params.viewAllDevices,
  });
  return null;
}
const show = (params: Params, tick = 0) => act(async () => root.render(<Device params={params} tick={tick} />));
async function find(query = 'needle') {
  act(() => search.setQuery(query));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  return search.results.map(item => item.session.id).sort();
}
function load(...sessions: RemoteSession[]) {
  for (const id of new Set(sessions.map(session => session.deviceLinkDeviceId!))) {
    store.setDeviceSessions(id, 'Studio', sessions.filter(session => session.deviceLinkDeviceId === id));
  }
  const devices = [{ deviceId: 'current', name: 'Studio', canOpen: true, state: 'ready' as const }];
  store.setDeviceIdentity(devices);
  store.setDeviceDirectory(devices, true);
}
const project = { deviceId: 'current', deviceName: 'Studio', workingDir: '/repo', title: 'Repo' };

describe('indexed search in a filtered View all page', () => {
  const lastFilters = () => vi.mocked(searchModule.searchConversationsAcrossDevices).mock.lastCall![1].filters;

  it('keeps the Home engine and activity filters when a keyword is typed', async () => {
    load(...six(), row('cc', 'current', { agentKind: 'cc' }), row('old', 'current', {
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    await show(await fromHome(store.getSessions(), 'all', nav => nav.openProjectSessions(project), { activity: '3d' }));
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(await find()).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(lastFilters()).toMatchObject({ status: 'active', agentKind: 'codex', lastActivity: '3d' });
    expect(search.activeFilterCount).toBeGreaterThan(0);
  });

  it('lets the user change the inherited filters and follows a reused route', async () => {
    load(...six(), row('cc', 'current', { agentKind: 'cc' }));
    const params = await fromHome(store.getSessions(), 'all', nav => nav.openProjectSessions(project));
    await show(params);
    act(() => search.setAgentFilter('all'));
    await show({ ...params });
    expect(await find()).toEqual(['1', '2', '3', '4', '5', '6', 'cc']);
    await show({ ...params, viewAllAgent: 'cc' });
    expect(await find()).toEqual(['cc']);
    await show({ workingDir: '/repo' });
    expect(await find()).toHaveLength(7);
    expect(lastFilters()).toMatchObject({ status: 'all', agentKind: 'all', lastActivity: 'all' });
  });

  it.each(['change', 'reset'] as const)('keeps a user %s through clock ticks and list updates', async (action) => {
    const sessions = [...six(), row('cc', 'current', { agentKind: 'cc' })];
    load(...sessions);
    const params = await fromHome(store.getSessions(), 'all', nav => nav.openProjectSessions(project), { activity: '3d' });
    await show(params, Date.now());
    act(() => action === 'reset' ? search.resetFilters() : search.setAgentFilter('cc'));
    load(...sessions, row('7'));
    await show({ ...params }, Date.now() + 60_000);
    expect(listed).toContain('7');
    expect(await find()).toEqual(action === 'reset' ? ['1', '2', '3', '4', '5', '6', '7', 'cc'] : ['cc']);
    expect(lastFilters()).toMatchObject(action === 'reset'
      ? { status: 'all', agentKind: 'all', lastActivity: 'all' }
      : { status: 'active', agentKind: 'cc', lastActivity: '3d' });
  });

  it.each<Params>([{}, { search: '1' }])('leaves filters alone on a page opened without inherited ones (%j)', async (extra) => {
    const sessions = [...six(), row('cc', 'current', { agentKind: 'cc' })];
    load(...sessions);
    const params: Params = { workingDir: '/repo', ...extra };
    await show(params);
    expect(search.activeFilterCount).toBe(0);
    act(() => search.setAgentFilter('cc'));
    load(...sessions, row('7'));
    await show({ ...params }, 60_000);
    expect(await find()).toEqual(['cc']);
  });

  it('starts unfiltered when the project opens from its search action', async () => {
    load(...six(), row('cc', 'current', { agentKind: 'cc' }));
    await show(await fromHome(store.getSessions(), 'all', nav => nav.openProjectSessions(project, true)));
    expect(await find()).toHaveLength(7);
    expect(lastFilters()).toMatchObject({ status: 'all', agentKind: 'all', lastActivity: 'all' });
  });
});

describe('View all after two device IDs were merged', () => {
  const loaded = () => {
    load(...six(), row('legacy', 'legacy'));
    return store.getSessions();
  };

  it('keeps the excluded device record out of the project page and its search', async () => {
    await show(await fromHome(loaded(), ['current:/repo'], nav => nav.openProjectSessions(project)));
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(await find()).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  it('shows only the old record when that is the selected one', async () => {
    await show(await fromHome(loaded(), ['legacy:/repo'], nav => nav.openProjectSessions(project)));
    expect(listed).toEqual(['legacy']);
    expect(await find()).toEqual([]);
    expect(search.scopedOrigins).toEqual([]);
  });

  it.each([['all'], [['current:/repo', 'legacy:/repo']]] as const)('shows both records for the selection %j', async (selection) => {
    await show(await fromHome(loaded(), selection === 'all' ? 'all' : [...selection], nav => nav.openProjectSessions(project)));
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6', 'legacy']);
  });

  it('does not mix a directory selected on one record into the other', async () => {
    load(...six(), row('web', 'current', { workingDir: '/web' }), row('legacy', 'legacy'), row('legacy-web', 'legacy', { workingDir: '/web' }));
    const selection = ['current:/repo', 'legacy:/web'];
    await show(await fromHome(store.getSessions(), selection, nav => nav.openProjectSessions(project)));
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6']);
    await show(await fromHome(store.getSessions(), selection, nav => nav.openProjectSessions({ ...project, workingDir: '/web' })));
    expect(listed).toEqual(['legacy-web']);
    expect(await find()).toEqual([]);
  });

  it.each(['/re\npo', '/100% done', '/项目/应用', 'C:\\work\\repo'])('keeps the selected directory %j intact through the route', async (workingDir) => {
    load(row('here', 'current', { workingDir }), row('legacy', 'legacy', { workingDir }));
    const selection = [`current:${workingDir}`];
    await show(await fromHome(store.getSessions(), selection, nav => nav.openProjectSessions({ ...project, workingDir })));
    expect(listed).toEqual(['here']);
    expect(await find()).toEqual(['here']);
  });

  it('does not decode a percent sequence inside the selected directory', async () => {
    load(row('here', 'current', { workingDir: '/100%25 done' }), row('legacy', 'legacy', { workingDir: '/100%25 done' }));
    const params = await fromHome(store.getSessions(), ['current:/100%25 done'], nav => nav.openProjectSessions(project));
    expect(JSON.parse(params.viewAllDevices!)).toEqual(['current\n/100%25 done']);
  });

  it.each(['', '{', '["current"]', '["current\\n"]', '["current\\n  "]', '["\\n/repo"]'])('shows nothing for the damaged scope %j', async (viewAllDevices) => {
    loaded();
    await show({ workingDir: '/repo', viewAllStatus: 'all', viewAllAgent: 'all', viewAllActivity: 'all', viewAllDevices });
    expect(listed).toEqual([]);
    expect(await find()).toEqual([]);
  });

  it('limits an all-projects automation page to the selected projects and never searches there', async () => {
    load(...six(), row('web', 'current', { workingDir: '/web' }), row('legacy', 'legacy'));
    const sessions = store.getSessions();
    const items = ['1', 'web'].map(id => ({ session: sessions.find(item => item.id === id)! }));
    const group = { baseKey: 'schedule:job', title: 'Job', sessionIds: ['1', 'web'], primarySessionId: '1', items } as unknown as RemoteAutomationSessionGroup;
    const params = await fromHome(sessions, ['current:/repo'], nav => nav.openAutomationGroup(group, { allProjects: true }));
    expect(params.workingDir).toBeUndefined();
    expect(JSON.parse(params.viewAllProjects!)).toEqual(['/repo']);
    await show(params);
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(await find()).toEqual([]);
    expect(search.status).toBe('idle');
    expect(searchModule.searchConversationsAcrossDevices).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps the excluded record out of automation pages (all projects: %s)', async (allProjects) => {
    const sessions = loaded();
    const group = {
      baseKey: 'schedule:job', title: 'Job', sessionIds: ['1'], primarySessionId: '1', items: [{ session: sessions.find(item => item.id === '1')! }],
    } as unknown as RemoteAutomationSessionGroup;
    await show(await fromHome(sessions, ['current:/repo'], nav => nav.openAutomationGroup(group, { allProjects })));
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6']);
    const params = await fromHome(sessions, ['current:/repo'], nav => nav.openProjectSessions(project));
    await show(throughRouter(scopeModule.nestedAutomationRouteParams(group, { deviceId: 'current', name: 'Studio' }, params) as Params));
    expect(listed).toEqual(['1', '2', '3', '4', '5', '6']);
  });
});
