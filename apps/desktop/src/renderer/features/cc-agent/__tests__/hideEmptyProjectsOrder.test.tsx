// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { CCAgentSidebarUpper } from '../CCAgentSidebarUpper';
import { railPanelStore } from '../sidebar/railPanelStore';
import { consumePendingProjectFocus, getPendingProjectFocus, requestProjectFocus } from '@/state/pendingProjectFocus';

const state = vi.hoisted(() => ({
  local: [] as unknown[],
  remote: [] as unknown[],
  mode: 'tasks' as 'inbox' | 'tasks',
  collapsed: false,
}));
const toastMock = vi.hoisted(() => ({ warning: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn() }));

vi.mock('@/lib/toast', () => ({ toast: toastMock }));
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
  useSidebarCollapsedState: () => state.collapsed,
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
vi.mock('../sidebar/deviceViewPrefs', () => ({ useSidebarDeviceView: () => 'list' }));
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
    runningSessionIds: new Set<string>(), notifications: new Set<string>(), clearNotification: () => {},
  }),
}));
vi.mock('../sidebar/sections/ProjectsSection', async (original) => ({
  ...await original<typeof import('../sidebar/sections/ProjectsSection')>(),
  ProjectsSection: () => null,
}));
vi.mock('../sidebar/sections/PinnedSection', () => ({ PinnedSection: () => null }));
vi.mock('@/features/device-link/SharedTasksSection', () => ({ SharedTasksSection: () => null }));
vi.mock('@/features/bots/TeammatesSection', () => ({ TeammatesSection: () => null }));
vi.mock('@/components/sidebar/SidebarTopNav', () => ({ SidebarTopNav: () => null, SidebarRailNavigation: () => null }));

const task = (id: string, workingDir: string, updatedAt: string, patch: Partial<Session> = {}) => ({
  id, title: id, workingDir, workspaceKind: 'project', status: 'active',
  createdAt: '2026-01-01T00:00:00Z', updatedAt, lastActivityAt: updatedAt,
  _count: { messages: 1 }, ...patch,
}) as Session;

function stub(): unknown {
  const cache = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_target, key) => {
      if (key === 'then') return undefined;
      if (!cache.has(key)) cache.set(key, stub());
      return cache.get(key);
    },
    apply: (_target, _self, args) => typeof args.at(-1) === 'function' ? () => {} : new Promise(() => {}),
  });
}

function renderSidebar() {
  return render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
}

function mountRailProjectOrder(hideEmptyProjects: boolean, mode: 'tasks' | 'inbox' = 'tasks') {
  localStorage.clear();
  if (hideEmptyProjects) {
    localStorage.setItem(
      mode === 'inbox'
        ? 'cc-agent.sidebar.filter.hideEmptyProjects.inbox'
        : 'cc-agent.sidebar.filter.hideEmptyProjects',
      'true',
    );
  }
  state.mode = mode;
  state.collapsed = true;
  renderSidebar();
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.railNav.projects' }));
  return [...document.querySelectorAll('[data-rail-panel="true"] [role="menuitem"]')]
    .map((item) => item.querySelector('[title]')?.getAttribute('title'))
    .filter((label): label is string => Boolean(label));
}

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const api = stub() as Record<string, unknown>;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: new Proxy(api, {
    get: (target, key) => key === 'platform' ? 'darwin' : Reflect.get(target, key),
  }) });
  state.local = [
    task('a-old', '/workspace/Alpha', '2026-01-01T10:00:00Z'),
    task('a-pinned', '/workspace/Alpha', '2026-01-03T10:00:00Z', { pinnedAt: '2026-01-03T10:00:00Z' }),
    task('b', '/workspace/Beta', '2026-01-02T10:00:00Z'),
  ];
  state.remote = [];
  state.mode = 'tasks';
  state.collapsed = false;
  toastMock.warning.mockClear();
  railPanelStore.closeAll();
});
afterEach(() => {
  cleanup();
  railPanelStore.closeAll();
  act(() => consumePendingProjectFocus());
  vi.unstubAllGlobals();
});

describe('hide empty projects view filtering', () => {
  it.each(['tasks', 'inbox'] as const)(
    'keeps non-empty project order in the collapsed rail projects panel in %s mode',
    (mode) => {
      const withoutHideEmpty = mountRailProjectOrder(false, mode);
      cleanup();
      const withHideEmpty = mountRailProjectOrder(true, mode);
      expect(withoutHideEmpty).toEqual(['Alpha', 'Beta']);
      expect(withHideEmpty).toEqual(withoutHideEmpty);
    },
  );

  it('reports a hidden pinned-only project as not found instead of treating it as locatable', () => {
    localStorage.clear();
    localStorage.setItem('cc-agent.sidebar.filter.hideEmptyProjects', 'true');
    state.mode = 'tasks';
    state.local = [
      task('solo-pin', '/workspace/Solo', '2026-01-03T10:00:00Z', { pinnedAt: '2026-01-03T10:00:00Z' }),
    ];
    state.remote = [];
    renderSidebar();
    act(() => requestProjectFocus('/workspace/Solo'));
    expect(toastMock.warning).toHaveBeenCalledWith('ccAgent.sidebar.deepLink.projectNotFound');
    expect(getPendingProjectFocus()).toBeNull();
  });
});
