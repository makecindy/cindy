// @vitest-environment jsdom
import { applyRemoteSessionActivity, clearRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { useContext } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRestoredAwaitingQuestions } from '@/lib/restoredAwaitingQuestions';
import { CCAgentSidebarUpper } from '../CCAgentSidebarUpper';
import { __getWorkerProjectionOwnerCountForTest, clearWorkerProjectionStore } from '../hooks/workerProjectionStore';
import { pinnedProjectEntryId } from '../lib/pinnedSidebarOrder';
import { groupSessions } from '../lib/projectGrouping';
import { DeviceLampsContext } from '../sidebar/deviceLampsContext';

const state = vi.hoisted(() => ({
  local: [] as unknown[], remote: [] as unknown[], notifications: new Set<string>(), running: new Set<string>(),
  mode: 'inbox' as 'inbox' | 'tasks', selection: 'all' as 'all' | string[],
  filter: {} as Record<string, unknown>, inbox: {} as Record<string, unknown>,
  lamps: null as null | ReadonlyMap<string, { dotTone: string | null }>,
  rows: [] as string[],
  workers: [] as unknown[],
  workerQueries: [] as string[][],
  restored: [] as string[],
}));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/hooks/useTaskListMode', async (original) => ({
  ...await original<typeof import('@/hooks/useTaskListMode')>(),
  useTaskListMode: () => ({ mode: state.mode, setMode: () => {} }),
}));
vi.mock('../../feature-context', async (original) => ({
  ...await original<typeof import('../../feature-context')>(),
  useSidebarCollapsedState: () => false,
  useOwnTopNavScrollableRows: () => {},
}));
vi.mock('@/contexts/AuthContext', () => {
  const owner = { dataOwnerId: 'synthetic', dataOwnerGeneration: 1, user: null, isAuthenticated: false };
  return { useAuth: () => owner, useOptionalAuthDeviceId: () => null };
});
vi.mock('@/components/ui/confirm-dialog-provider', () => {
  const api = { confirm: async () => false, confirmThree: async () => null, confirmWithCheckbox: async () => null };
  return { useConfirmDialog: () => api };
});
vi.mock('../sidebar/conversationSearchContext', () => {
  const sources = {};
  const context = { openSignal: 0, search: { trimmed: '', pinnedOnly: false, projectSelection: 'all', lockedSessionGroupName: undefined } };
  return { useSidebarSearchSources: () => sources, useConversationSearchContext: () => context };
});
vi.mock('../sidebar/ConversationSearchBox', () => ({ ConversationSearchBox: () => null, SearchResultsBody: () => null }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => {
  const actual = await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>();
  const ready = { status: 'ready' as const };
  return { ...actual, useDeviceLinkDeviceListRequestState: () => ready };
});
vi.mock('@/features/device-link/remoteProjectsStore', async (original) => ({
  ...await original<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => state.remote,
}));
vi.mock('../sidebar/deviceViewPrefs', () => ({ useSidebarDeviceView: () => 'devices' }));
vi.mock('@/features/device-link/useMachineSwitcher', async (original) => ({
  ...await original<typeof import('@/features/device-link/useMachineSwitcher')>(),
  useEffectiveSelectedMachineId: () => state.selection,
}));
vi.mock('../hooks/useSidebarFilter', async (original) => {
  const actual = await original<typeof import('../hooks/useSidebarFilter')>();
  return {
    ...actual,
    useSidebarFilter: (...args: Parameters<typeof actual.useSidebarFilter>) => {
      const real = actual.useSidebarFilter(...args);
      return { ...real, ...state.filter, inbox: { ...real.inbox, ...state.inbox } };
    },
  };
});
vi.mock('@/hooks/useCCSessions', async (original) => ({
  ...await original<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: ({ includeArchived }: { includeArchived: string }) => ({
    sessions: (state.local as Session[]).filter((s) => includeArchived === 'all' || s.status === includeArchived),
    effectiveIncludeArchived: includeArchived, isLoading: false,
    refreshSessions: async () => {}, patchLocal: () => {},
  }),
}));
vi.mock('../SessionNotificationProvider', () => ({
  useSidebarSessionScope: () => ({
    allSessionsForAttention: state.local, remoteProjectSessions: state.remote,
    allSessionsForNotification: state.local,
  }),
  useSidebarSessionStatus: () => ({
    runningSessionIds: state.running, notifications: state.notifications, clearNotification: () => {},
  }),
}));
vi.mock('../sidebar/sections/ProjectsSection', async (original) => ({
  ...await original<typeof import('../sidebar/sections/ProjectsSection')>(),
  ProjectsSection: ({ inboxSessions = [] }: { inboxSessions?: Session[] }) => {
    useRestoredAwaitingQuestions();
    state.lamps = useContext(DeviceLampsContext) as typeof state.lamps;
    state.rows = inboxSessions.map((s) => s.id).sort();
    return null;
  },
}));
vi.mock('../sidebar/sections/PinnedSection', () => ({ PinnedSection: () => null }));
vi.mock('@/features/device-link/SharedTasksSection', () => ({ SharedTasksSection: () => null }));
vi.mock('@/features/bots/TeammatesSection', () => ({ TeammatesSection: () => null }));
vi.mock('@/components/sidebar/SidebarTopNav', () => ({ SidebarTopNav: () => null, SidebarRailNavigation: () => null }));
vi.mock('../sidebar/RailNav', () => ({ RailNav: () => null }));

const row = (id: string, over: Partial<Session> = {}) => ({
  id, title: id, workingDir: '/synthetic/a', workspaceKind: 'project', status: 'active',
  updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', _count: { messages: 1 }, ...over,
}) as Session;

function mount() {
  render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
  expect(state.lamps).not.toBeNull();
  const tone = (key: string) => state.lamps?.get(key)?.dotTone ?? null;
  return { local: tone('local'), remote: tone('dev-r') };
}

function stub(path = ''): unknown {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined;
      if (path === 'localDb.orcaWorkflows' && key === 'listWorkersByLeads') {
        return async (ids: string[]) => {
          state.workerQueries.push(ids);
          return Object.fromEntries(ids.map((id) => [id, state.workers]));
        };
      }
      if (path === 'agentIsland' && key === 'listRestoredAwaitingQuestions') return async () => state.restored;
      if (!cache.has(key)) cache.set(key, stub(path ? `${path}.${String(key)}` : String(key)));
      return cache.get(key);
    },
    apply: (_target, _self, args) => typeof args.at(-1) === 'function' ? () => {} : new Promise(() => {}),
  });
}

beforeEach(() => {
  applyRemoteSessionActivity('dev-r', { sessionId: 'r-a', phase: 'completed', attention: true, compactDetail: '' });
  clearWorkerProjectionStore();
  const api = stub() as Record<string, unknown>;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: new Proxy(api, {
    get: (target, key) => key === 'platform' ? 'darwin' : Reflect.get(target, key),
  }) });
  Object.assign(state, {
    local: [row('l-a')], remote: [row('r-a', { deviceLinkDeviceId: 'dev-r' })],
    notifications: new Set(['l-a']), running: new Set<string>(), mode: 'inbox', selection: 'all', filter: {}, inbox: {}, lamps: null, rows: [], workers: [], workerQueries: [],
  });
});
afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
  clearWorkerProjectionStore();
});

describe('inbox device lamps', () => {
  it('ignores the hidden task status filter', () => {
    state.filter = { status: 'archived' };
    expect(mount()).toEqual({ local: 'done', remote: 'done' });
    expect(state.rows).toEqual(['l-a', 'r-a']);
  });

  it('follows the inbox project filter', () => {
    state.local = [row('l-a', { workspaceKind: 'dialogue' })];
    state.inbox = { projects: ['dialogue'], projectsAsSet: new Set(['dialogue']) };
    expect(mount()).toEqual({ local: 'done', remote: null });
    expect(state.rows).toEqual(['l-a']);
  });

  it('keeps lamps of other devices while one device is selected', () => {
    state.selection = ['local'];
    state.filter = { status: 'archived' };
    expect(mount()).toEqual({ local: 'done', remote: 'done' });
    expect(state.rows).toEqual(['l-a']);
  });

  it('counts pinned rows that inbox filters do not hide', () => {
    state.local = [row('l-a', { pinnedAt: '2026-01-02T00:00:00Z' })];
    state.selection = ['dev-r'];
    state.filter = { status: 'archived' };
    state.inbox = { projects: [], projectsAsSet: new Set<string>() };
    expect(mount().local).toBe('done');
  });

  it('counts rows under a pinned project that inbox filters do not hide', () => {
    const [project] = groupSessions([row('l-a')], {}).projects;
    state.filter = { status: 'archived', manualPinnedOrder: [pinnedProjectEntryId(project!.projectKey)] };
    state.inbox = { projects: [], projectsAsSet: new Set<string>() };
    state.selection = ['dev-r'];
    expect(mount().local).toBe('done');
  });

  it('leaves task mode on the task status filter', () => {
    state.mode = 'tasks';
    state.filter = { status: 'archived' };
    state.local = [row('l-old', { status: 'archived' })];
    state.notifications = new Set(['l-old']);
    expect(mount()).toEqual({ local: 'done', remote: null });
  });

  it('does not light archived ordinary rows with old unread state', () => {
    state.local = [row('l-a', { status: 'archived' })];
    state.remote = [row('r-a', { status: 'archived', deviceLinkDeviceId: 'dev-r' })];
    expect(mount()).toEqual({ local: null, remote: null });
    expect(state.rows).toEqual(['l-a', 'r-a']);
  });

  it('keeps the lamp of a pinned archived row', () => {
    state.local = [row('l-a', { status: 'archived', pinnedAt: '2026-01-02T00:00:00Z' })];
    expect(mount()).toEqual({ local: 'done', remote: 'done' });
  });

  it('drops archived unread rows of unselected devices', () => {
    state.selection = ['local'];
    state.remote = [row('r-a', { status: 'archived', deviceLinkDeviceId: 'dev-r' })];
    expect(mount()).toEqual({ local: 'done', remote: null });
    expect(state.rows).toEqual(['l-a']);
  });

  it('keeps the running lamp of an active row beside an archived one', () => {
    state.local = [row('l-a'), row('l-old', { status: 'archived' })];
    state.notifications = new Set(['l-old']);
    state.running = new Set(['l-a']);
    expect(mount().local).toBeNull();
    expect(state.lamps?.get('local')).toMatchObject({ running: true });
  });

  it('lights the running lamp of a local lead while the hidden task status filter is archived', async () => {
    state.local = [row('lead-a', { orcaRole: 'lead' })];
    state.remote = [];
    state.notifications = new Set();
    state.running = new Set(['worker-a']);
    state.filter = { status: 'archived' };
    state.workers = [{ id: 'worker-a', sessionId: 'worker-a', status: 'running', role: 'developer' }];
    render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
    expect(state.lamps).not.toBeNull();
    await waitFor(() => expect(state.lamps?.get('local')).toMatchObject({ running: true }));
  });

  it('does not query or retain archived local leads in inbox mode when the hidden task status filter is active', async () => {
    state.local = [
      row('lead-active', { orcaRole: 'lead' }),
      row('lead-archived', { orcaRole: 'lead', status: 'archived' }),
    ];
    state.remote = [];
    state.notifications = new Set();
    state.filter = { status: 'active' };
    render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
    await waitFor(() => expect(state.workerQueries.flat()).toContain('lead-active'));
    expect(state.workerQueries.flat()).not.toContain('lead-archived');
    expect(__getWorkerProjectionOwnerCountForTest('lead-archived')).toBe(0);
  });

  it('starts a fresh lead projection after a previous test retained the same lead id', async () => {
    state.local = [row('lead-a', { orcaRole: 'lead' })];
    state.remote = [];
    state.notifications = new Set();
    state.running = new Set(['worker-a']);
    render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
    expect(state.lamps).not.toBeNull();
    expect(state.lamps?.get('local')).not.toMatchObject({ running: true });
    await waitFor(() => expect(state.workerQueries.flat()).toContain('lead-a'));
    expect(state.lamps?.get('local')).not.toMatchObject({ running: true });
  });

  it('relights the device lamp once restored awaiting questions finish loading', async () => {
    state.local = [row('l-a')];
    state.remote = [];
    state.notifications = new Set();
    state.restored = ['l-a'];
    render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
    await act(async () => { setDataOwnerGeneration('restored-owner'); });
    try {
      await waitFor(() => expect(state.lamps?.get('local')?.dotTone).toBe('awaiting'));
    } finally {
      state.restored = [];
      await act(async () => { setDataOwnerGeneration('restored-owner'); });
    }
  });
});
