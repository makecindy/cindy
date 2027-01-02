// @vitest-environment jsdom
import { setImmediate as nextTurn } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { CCAgentSidebarUpper } from '../CCAgentSidebarUpper';
import { clearWorkerProjectionStore } from '../hooks/workerProjectionStore';

const state = vi.hoisted(() => ({
  local: [] as Session[],
  remote: [] as Session[],
  notifications: new Set<string>(),
  running: new Set<string>(),
  inbox: null as Record<string, unknown> | null,
  machine: 'all' as 'all' | string[],
  rows: [] as string[],
}));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/hooks/useTaskListMode', async (original) => ({
  ...await original<typeof import('@/hooks/useTaskListMode')>(),
  useTaskListMode: () => ({ mode: 'inbox' as const, setMode: () => {} }),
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
  useEffectiveSelectedMachineId: () => state.machine,
}));
vi.mock('../hooks/useSidebarFilter', async (original) => {
  const actual = await original<typeof import('../hooks/useSidebarFilter')>();
  let lastRealInbox: ReturnType<typeof actual.useSidebarFilter>['inbox'] | null = null;
  let lastOverride: Record<string, unknown> | null = null;
  let cachedInbox: ReturnType<typeof actual.useSidebarFilter>['inbox'] | null = null;
  return {
    ...actual,
    useSidebarFilter: (...args: Parameters<typeof actual.useSidebarFilter>) => {
      const real = actual.useSidebarFilter(...args);
      if (state.inbox === null) return real;
      if (lastRealInbox === real.inbox && lastOverride === state.inbox && cachedInbox) {
        return { ...real, inbox: cachedInbox };
      }
      lastRealInbox = real.inbox;
      lastOverride = state.inbox;
      cachedInbox = { ...real.inbox, ...state.inbox };
      return { ...real, inbox: cachedInbox };
    },
  };
});
vi.mock('@/hooks/useCCSessions', async (original) => ({
  ...await original<typeof import('@/hooks/useCCSessions')>(),
  useCCSessions: ({ includeArchived }: { includeArchived: string }) => ({
    sessions: state.local,
    effectiveIncludeArchived: includeArchived,
    isLoading: false,
    refreshSessions: async () => {},
    patchLocal: () => {},
  }),
}));
vi.mock('../SessionNotificationProvider', () => ({
  useSidebarSessionScope: () => ({
    allSessionsForAttention: state.local,
    remoteProjectSessions: state.remote,
    allSessionsForNotification: state.local,
  }),
  useSidebarSessionStatus: () => ({
    runningSessionIds: state.running,
    notifications: state.notifications,
    clearNotification: () => {},
  }),
}));
vi.mock('../sidebar/sections/ProjectsSection', async (original) => ({
  ...await original<typeof import('../sidebar/sections/ProjectsSection')>(),
  ProjectsSection: ({ inboxSessions = [] }: { inboxSessions?: Session[] }) => {
    state.rows = inboxSessions.map((s) => s.id);
    return null;
  },
}));
vi.mock('../sidebar/sections/PinnedSection', () => ({ PinnedSection: () => null }));
vi.mock('@/features/device-link/SharedTasksSection', () => ({ SharedTasksSection: () => null }));
vi.mock('@/features/bots/TeammatesSection', () => ({ TeammatesSection: () => null }));
vi.mock('@/components/sidebar/SidebarTopNav', () => ({ SidebarTopNav: () => null, SidebarRailNavigation: () => null }));
vi.mock('../sidebar/RailNav', () => ({ RailNav: () => null }));

let gc = (globalThis as { gc?: () => void }).gc;

async function collectGarbage(): Promise<void> {
  if (!gc) {
    v8.setFlagsFromString('--expose-gc');
    gc = vm.runInNewContext('gc') as () => void;
  }
  for (let pass = 0; pass < 3; pass += 1) {
    await nextTurn();
    gc();
  }
}

function makeSessionBatch(round: number): Session[] {
  return Array.from({ length: 8 }, (_, index) => ({
    id: `session-${round}-${index}`,
    title: `Task ${round}-${index} ${'x'.repeat(1024)}`,
    workingDir: `/synthetic/project-${index % 2}`,
    workspaceKind: 'project',
    status: 'active',
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, round, index)).toISOString(),
    createdAt: '2026-01-01T00:00:00.000Z',
    _count: { messages: 1 },
  }) as Session);
}

function stubApi(): Record<string, unknown> {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined;
      if (key === 'platform') return 'darwin';
      if (!cache.has(key)) cache.set(key, stubApi());
      return cache.get(key);
    },
    apply: (_target, _self, args) => (typeof args.at(-1) === 'function' ? () => {} : new Promise(() => {})),
  }) as unknown as Record<string, unknown>;
}

beforeEach(() => {
  clearWorkerProjectionStore();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: stubApi() });
  Object.assign(state, {
    local: makeSessionBatch(0),
    remote: [],
    notifications: new Set<string>(),
    running: new Set<string>(),
    inbox: null,
    machine: 'all' as const,
    rows: [],
  });
});

afterEach(() => {
  cleanup();
  clearWorkerProjectionStore();
  state.local = [];
  state.remote = [];
  state.inbox = null;
  state.machine = 'all';
  state.rows = [];
});

describe('CCAgentSidebarUpper closure retention', () => {
  it.each([
    ['all', 'all'],
    ['local-only', ['local']],
  ] as const)(
    'releases earlier session lists across alternating session and inbox filter updates (%s)',
    async (_label, machine) => {
      state.machine = machine === 'all' ? 'all' : [...machine];
      const view = render(
        <MemoryRouter initialEntries={['/cc-agent']}>
          <CCAgentSidebarUpper />
        </MemoryRouter>,
      );

      const retiredLists: Array<WeakRef<Session[]>> = [];

      for (let round = 1; round <= 20; round += 1) {
        const nextBatch = makeSessionBatch(round);
        retiredLists.push(new WeakRef(state.local));
        state.local = nextBatch;
        view.rerender(
          <MemoryRouter initialEntries={['/cc-agent']}>
            <CCAgentSidebarUpper />
          </MemoryRouter>,
        );

        state.inbox = {
          projects: 'all',
          projectsAsSet: null,
          vendor: 'all',
          hideAutomations: round % 2 === 1,
        };
        view.rerender(
          <MemoryRouter initialEntries={['/cc-agent']}>
            <CCAgentSidebarUpper />
          </MemoryRouter>,
        );
      }

      expect(state.rows).toHaveLength(8);
      expect(state.rows[0]).toContain('session-20-');

      await collectGarbage();
      const alive = retiredLists.filter((ref) => ref.deref() !== undefined).length;
      expect(alive).toBeLessThanOrEqual(3);
    },
  );
});
