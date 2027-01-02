// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { CCAgentSidebarUpper } from '../CCAgentSidebarUpper';
import { clearWorkerProjectionStore, getWorkerProjectionSnapshot } from '../hooks/workerProjectionStore';

const LEAD_COUNT = 80;
const WORKERS_CHANNEL = 'local-db:orca-workflows:list-workers-by-lead';

interface PendingRead {
  leadId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const state = vi.hoisted(() => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: id, workingDir: '/synthetic/a', workspaceKind: 'project', status: 'active',
    updatedAt: '2026-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', _count: { messages: 1 }, ...over,
  });
  const local = [row('local-task')];
  const remote = Array.from({ length: 80 }, (_, index) =>
    row(`remote-lead-${index}`, { deviceLinkDeviceId: 'remote-device', orcaRole: 'lead' }));
  return {
    sessions: { sessions: local, effectiveIncludeArchived: 'active', isLoading: false, refreshSessions: async () => {}, patchLocal: () => {} },
    scope: { allSessionsForAttention: local, remoteProjectSessions: remote, allSessionsForNotification: local },
    status: { runningSessionIds: new Set<string>(), notifications: new Set<string>(), clearNotification: () => {} },
    reads: [] as PendingRead[],
  };
});

vi.mock('react-i18next', async (original) => {
  const translation = { t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } };
  return { ...await original<typeof import('react-i18next')>(), useTranslation: () => translation };
});
vi.mock('@/hooks/useTaskListMode', async (original) => {
  const mode = { mode: 'tasks' as const, setMode: () => {} };
  return { ...await original<typeof import('@/hooks/useTaskListMode')>(), useTaskListMode: () => mode };
});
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
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => {
  const actual = await original<typeof import('@/features/device-link/useDeviceLinkDeviceList')>();
  const ready = { status: 'ready' as const };
  return { ...actual, useDeviceLinkDeviceListRequestState: () => ready };
});
vi.mock('../sidebar/ConversationSearchBox', () => ({ ConversationSearchBox: () => null, SearchResultsBody: () => null }));
vi.mock('@/features/device-link/remoteProjectsStore', async (original) => ({
  ...await original<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => state.scope.remoteProjectSessions,
}));
vi.mock('@/features/device-link/stickySessionOrigin', async (original) => ({
  ...await original<typeof import('@/features/device-link/stickySessionOrigin')>(),
  getStickySessionDeviceId: (id: string | undefined) => id?.startsWith('remote-lead-') ? 'remote-device' : undefined,
}));
vi.mock('@/features/device-link/useMachineSwitcher', async (original) => ({
  ...await original<typeof import('@/features/device-link/useMachineSwitcher')>(),
  useEffectiveSelectedMachineId: () => 'all',
}));
vi.mock('@/hooks/useCCSessions', async (original) => ({
  ...await original<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: () => state.sessions,
}));
vi.mock('../SessionNotificationProvider', () => ({
  useSidebarSessionScope: () => state.scope,
  useSidebarSessionStatus: () => state.status,
}));
vi.mock('../sidebar/sections/ProjectsSection', async (original) => ({
  ...await original<typeof import('../sidebar/sections/ProjectsSection')>(),
  ProjectsSection: () => null,
}));
vi.mock('../sidebar/sections/PinnedSection', () => ({ PinnedSection: () => null }));
vi.mock('@/features/device-link/SharedTasksSection', () => ({ SharedTasksSection: () => null }));
vi.mock('@/features/bots/TeammatesSection', () => ({ TeammatesSection: () => null }));
vi.mock('@/components/sidebar/SidebarTopNav', () => ({ SidebarTopNav: () => null, SidebarRailNavigation: () => null }));
vi.mock('../sidebar/RailNav', () => ({ RailNav: () => null }));

function stub(path = ''): unknown {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined;
      if (path === '' && key === 'platform') return 'linux';
      if (path === 'deviceLink' && key === 'invoke') {
        return (_deviceId: string, channel: string, [leadId]: [string]) => new Promise((resolve, reject) => {
          if (channel === WORKERS_CHANNEL) state.reads.push({ leadId, resolve, reject });
        });
      }
      if (!cache.has(key)) cache.set(key, stub(path ? `${path}.${String(key)}` : String(key)));
      return cache.get(key);
    },
    apply: (_target, _self, args) => typeof args.at(-1) === 'function' ? () => {} : new Promise(() => {}),
  });
}

const leadIds = (state.scope.remoteProjectSessions as unknown as Session[]).map((session) => session.id);
const failures: unknown[] = [];
const recordFailure = (error: unknown) => failures.push(error);
let root: Root;
let previousActEnvironment: unknown;

async function deliverBacklog(settle: (read: PendingRead) => void): Promise<void> {
  await vi.waitFor(() => expect(state.reads).toHaveLength(LEAD_COUNT));
  await new Promise<void>((resolve) => {
    for (const read of state.reads) setImmediate(() => settle(read));
    setImmediate(() => setImmediate(resolve));
  });
}

beforeEach(() => {
  previousActEnvironment = Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', false);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: stub() });
  clearWorkerProjectionStore();
  state.reads.length = 0;
  failures.length = 0;
  process.on('unhandledRejection', recordFailure);
  root = createRoot(document.createElement('div'));
  root.render(<MemoryRouter initialEntries={['/cc-agent/new']}><CCAgentSidebarUpper /></MemoryRouter>);
});

afterEach(async () => {
  root.unmount();
  await new Promise((resolve) => setImmediate(resolve));
  process.off('unhandledRejection', recordFailure);
  clearWorkerProjectionStore();
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousActEnvironment);
});

describe('remote member reads settling back to back before the provider catalog loads', () => {
  it('keeps the sidebar within the React update limit when every read fails', async () => {
    await deliverBacklog((read) => read.reject(new Error('DEVICE_OFFLINE')));

    expect(failures).toEqual([]);
    expect(leadIds.map((id) => getWorkerProjectionSnapshot(id).workerStatus)).toEqual(leadIds.map(() => 'failed'));
  });

  it('keeps every member list that was read successfully', async () => {
    await deliverBacklog((read) => read.resolve([
      { id: `member-${read.leadId}`, sessionId: `member-${read.leadId}`, status: 'running', role: 'developer' },
    ]));

    expect(failures).toEqual([]);
    expect(leadIds.map((id) => getWorkerProjectionSnapshot(id).workerStatus)).toEqual(leadIds.map(() => 'applied'));
    expect(leadIds.map((id) => getWorkerProjectionSnapshot(id).workers.map((worker) => worker.workerId)))
      .toEqual(leadIds.map((id) => [`member-${id}`]));
  });
});
