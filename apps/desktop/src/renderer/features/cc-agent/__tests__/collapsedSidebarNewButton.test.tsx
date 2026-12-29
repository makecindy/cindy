// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CCAgentSidebarUpper } from '../CCAgentSidebarUpper';
import { RAIL_PANEL_CLOSE_GRACE_MS, railPanelStore } from '../sidebar/railPanelStore';

const state = vi.hoisted(() => ({
  remote: [] as unknown[],
  selection: 'all' as 'all' | string[],
  filter: {} as Record<string, unknown>,
  inbox: {} as Record<string, unknown>,
}));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/hooks/useTaskListMode', async (original) => ({
  ...await original<typeof import('@/hooks/useTaskListMode')>(),
  useTaskListMode: () => ({ mode: 'inbox', setMode: () => {} }),
}));
vi.mock('../../feature-context', async (original) => ({
  ...await original<typeof import('../../feature-context')>(),
  useSidebarCollapsedState: () => true,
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
  useCCSessions: () => ({
    sessions: [], effectiveIncludeArchived: 'all', isLoading: false,
    refreshSessions: async () => {}, patchLocal: () => {},
  }),
}));
vi.mock('../SessionNotificationProvider', () => ({
  useSidebarSessionScope: () => ({
    allSessionsForAttention: [], remoteProjectSessions: state.remote,
    allSessionsForNotification: [],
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
vi.mock('../sidebar/RailNav', () => ({ RailNav: () => null }));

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

beforeEach(() => {
  const api = stub() as Record<string, unknown>;
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: new Proxy(api, {
    get: (target, key) => key === 'platform' ? 'darwin' : Reflect.get(target, key),
  }) });
  Object.assign(state, { remote: [], selection: 'all', filter: {}, inbox: {} });
});
afterEach(() => {
  cleanup();
  railPanelStore.closeAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('collapsed sidebar New button hint', () => {
  it('explains on hover and focus that a new task is regular and not assigned to a buddy', async () => {
    render(<MemoryRouter initialEntries={['/bots/teammate-2']}><CCAgentSidebarUpper /></MemoryRouter>);
    const newButton = screen.getByRole('button', { name: 'ccAgent.layout.new' });
    expect(newButton.getAttribute('aria-description')).toBe('ccAgent.layout.newHint');

    fireEvent.keyDown(document.body, { key: 'Tab' });
    fireEvent.focus(newButton);
    expect((await screen.findByRole('tooltip')).textContent).toBe('ccAgent.layout.newHint');
  });
});

describe('collapsed sidebar buddies button', () => {
  function renderBuddiesButton() {
    vi.stubGlobal('IntersectionObserver', class {
      observe() {}
      disconnect() {}
    });
    render(<MemoryRouter initialEntries={['/cc-agent']}><CCAgentSidebarUpper /></MemoryRouter>);
    return screen.getByRole('button', { name: 'sidebar.tabs.bots' });
  }

  it('opens the buddies panel on hover and closes it after the pointer leaves', () => {
    vi.useFakeTimers();
    const button = renderBuddiesButton();
    expect(button.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseEnter(button);
    expect(railPanelStore.getSnapshot()).toMatchObject({ openSection: 'teammates', openedViaKeyboard: false });
    expect(button.getAttribute('aria-expanded')).toBe('true');

    fireEvent.mouseLeave(button);
    act(() => vi.advanceTimersByTime(RAIL_PANEL_CLOSE_GRACE_MS));
    expect(railPanelStore.getSnapshot().openSection).toBeNull();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens from the keyboard and closes with Escape', () => {
    const button = renderBuddiesButton();
    fireEvent.keyDown(button, { key: 'ArrowRight' });
    expect(railPanelStore.getSnapshot()).toMatchObject({ openSection: 'teammates', openedViaKeyboard: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(railPanelStore.getSnapshot().openSection).toBeNull();
  });

  it.each([
    ['tooltip', null],
    ['menu', 'teammates'],
  ])('handles Escape while a %s is still on screen', (role, openSection) => {
    const button = renderBuddiesButton();
    fireEvent.keyDown(button, { key: 'ArrowRight' });
    const popper = document.createElement('div');
    popper.setAttribute('data-radix-popper-content-wrapper', '');
    popper.innerHTML = `<div data-state="closed"><span role="${role}"></span></div>`;
    document.body.append(popper);
    fireEvent.keyDown(window, { key: 'Escape' });
    popper.remove();
    expect(railPanelStore.getSnapshot().openSection).toBe(openSection);
  });

  it('does not revive the buddies tooltip after closing a panel opened from the keyboard', () => {
    const button = renderBuddiesButton();

    fireEvent.keyDown(document.body, { key: 'Tab' });
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip').textContent).toBe('sidebar.tabs.bots');

    fireEvent.keyDown(button, { key: 'ArrowRight' });
    expect(railPanelStore.getSnapshot().openSection).toBe('teammates');

    fireEvent.blur(button);
    fireEvent.pointerDown(document.body);
    fireEvent.mouseDown(document.body);
    expect(railPanelStore.getSnapshot().openSection).toBeNull();
    const content = document.querySelector('[data-radix-popper-content-wrapper] [data-state]');
    expect(content?.getAttribute('data-state') ?? 'closed').toBe('closed');
  });
});
