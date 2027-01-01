// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FeatureSidebarSlotProvider, useFeatureSidebarUpper } from '../../feature-context';
import { useRegisterCCAgentSidebar } from '../useRegisterCCAgentSidebar';
import type { Session } from '@/lib/ccAgent.types';
import { PluginSessionContent } from '../PluginSessionContent';
import { SessionNotificationProvider } from '../SessionNotificationProvider';

const mocks = vi.hoisted(() => ({
  botSessionId: undefined as string | undefined,
  completion: 0,
  scheduleIndex: new Map<string, unknown>(),
  state: {
    remote: [] as unknown[],
    selection: 'all' as 'all' | string[],
    filter: {} as Record<string, unknown>,
    inbox: {} as Record<string, unknown>,
  },
}));

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/features/bots/useViewedBotSessionId', () => ({
  useViewedBotSessionId: () => mocks.botSessionId,
}));

vi.mock('@/state/agentIslandActivity', async (original) => ({
  ...await original<typeof import('@/state/agentIslandActivity')>(),
  useAgentIslandActivity: (id: string) => id && mocks.completion
    ? { phase: 'completed', attention: true, completionToken: String(mocks.completion) }
    : undefined,
}));
vi.mock('@/components/chat/McpAppCard', () => ({
  McpAppCard: ({ onPageReady }: { onPageReady: (ready: boolean) => void }) =>
    <button onClick={() => onPageReady(true)}>Ready</button>,
}));
vi.mock('@/cindy-brain/useInstalledGhosts', async (original) => ({
  ...await original<typeof import('@/cindy-brain/useInstalledGhosts')>(),
  useInstalledGhostByInstance: () => undefined,
}));

vi.mock('@/hooks/useCCSessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useCCSessions')>();
  return {
    ...actual,
    useCCSessionsAllStatuses: () => [
      { id: 'task-1', title: 'Automation task', source: 'desktop', status: 'active' },
    ],
    useCCSessions: () => ({
      sessions: [],
      effectiveIncludeArchived: 'all',
      isLoading: false,
      refreshSessions: async () => {},
      patchLocal: () => {},
    }),
  };
});

vi.mock('@/hooks/useSessionRunningStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSessionRunningStatus')>();
  return {
    ...actual,
    useSessionRunningStatus: () => ({
      runningSessionIds: new Set<string>(),
      notifications: new Set<string>(),
      clearNotification: () => {},
    }),
  };
});

vi.mock('../hooks/useAutomationScheduleSessionIndex', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useAutomationScheduleSessionIndex')>();
  return {
    ...actual,
    usePublishedAutomationScheduleSessionIndex: () => mocks.scheduleIndex,
  };
});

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
  useRemoteProjectSessions: () => mocks.state.remote,
}));
vi.mock('../sidebar/deviceViewPrefs', () => ({ useSidebarDeviceView: () => 'devices' }));
vi.mock('@/features/device-link/useMachineSwitcher', async (original) => ({
  ...await original<typeof import('@/features/device-link/useMachineSwitcher')>(),
  useEffectiveSelectedMachineId: () => mocks.state.selection,
}));
vi.mock('../hooks/useSidebarFilter', async (original) => {
  const actual = await original<typeof import('../hooks/useSidebarFilter')>();
  return {
    ...actual,
    useSidebarFilter: (...args: Parameters<typeof actual.useSidebarFilter>) => {
      const real = actual.useSidebarFilter(...args);
      return { ...real, ...mocks.state.filter, inbox: { ...real.inbox, ...mocks.state.inbox } };
    },
  };
});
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

const clearAttention = vi.fn(async (_id?: string, ..._args: unknown[]) => undefined);
const markRunRead = vi.fn(async () => undefined);

function installElectronApi() {
  const fallback = stub() as Record<PropertyKey, unknown>;
  const schedule = new Proxy({ markRunRead }, {
    get: (target, key) => key in target ? Reflect.get(target, key) : Reflect.get(stub() as object, key),
  });
  const maker = new Proxy({ schedule }, {
    get: (target, key) => key in target ? Reflect.get(target, key) : Reflect.get(stub() as object, key),
  });
  const api = new Proxy({
    platform: 'darwin',
    notificationClearSessionAttention: clearAttention,
    maker,
  }, {
    get: (target, key) => key in target ? Reflect.get(target, key) : Reflect.get(fallback, key),
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: api });
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  mocks.botSessionId = undefined;
  mocks.completion = 0;
  clearAttention.mockClear();
  markRunRead.mockClear();
  mocks.scheduleIndex = new Map([
    ['task-1', {
      scheduleId: 'schedule-1',
      scheduleName: 'Daily',
      unreadRunIds: ['run-1'],
      hasUnreadRun: true,
      unreadFailedRunIds: [],
      hasUnreadFailedRun: false,
    }],
  ]);
  Object.assign(mocks.state, { remote: [], selection: 'all', filter: {}, inbox: {} });
  installElectronApi();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function RegisterCCAgentSidebar() {
  useRegisterCCAgentSidebar();
  return null;
}

function SidebarUpperOutlet({ show }: { show: boolean }) {
  const upper = useFeatureSidebarUpper();
  return show ? <>{upper}</> : null;
}

function SidebarMountHarness({ show }: { show: boolean }) {
  return (
    <MemoryRouter initialEntries={['/cc-agent/task-1']}>
      <SessionNotificationProvider>
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <RegisterCCAgentSidebar />
          <SidebarUpperOutlet show={show} />
        </FeatureSidebarSlotProvider>
      </SessionNotificationProvider>
    </MemoryRouter>
  );
}

describe('viewed task attention sync without mounted sidebar feature content', () => {
  it('clears the viewed task attention and its automation unread run', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/task-1']}>
        <SessionNotificationProvider>
          <div data-testid="main" />
        </SessionNotificationProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(clearAttention).toHaveBeenCalledWith('task-1', 'passive', undefined, {
        dismissReadCompletions: true,
      });
    });
    expect(markRunRead).toHaveBeenCalledWith('run-1');
  });
});

describe('viewed task attention sync with sidebar feature content mounted', () => {
  it('runs once when the sidebar upper content registers and mounts on first entry', async () => {
    render(<SidebarMountHarness show />);

    await waitFor(() => {
      expect(clearAttention).toHaveBeenCalledWith('task-1', 'passive', undefined, {
        dismissReadCompletions: true,
      });
    });
    await waitFor(() => {
      expect(markRunRead).toHaveBeenCalledWith('run-1');
    });
    expect(clearAttention).toHaveBeenCalledTimes(1);
    expect(markRunRead).toHaveBeenCalledTimes(1);
  });

  it('does not re-clear or re-mark while the same task stays open across sidebar unmount and remount', async () => {
    const view = render(<SidebarMountHarness show />);
    await waitFor(() => {
      expect(clearAttention).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(markRunRead).toHaveBeenCalledTimes(1);
    });

    view.rerender(<SidebarMountHarness show={false} />);
    await act(async () => {});
    expect(clearAttention).toHaveBeenCalledTimes(1);
    expect(markRunRead).toHaveBeenCalledTimes(1);

    view.rerender(<SidebarMountHarness show />);
    await act(async () => {});
    expect(clearAttention).toHaveBeenCalledTimes(1);
    expect(markRunRead).toHaveBeenCalledTimes(1);
  });
});

describe('completion dismissal on session pages', () => {
  it.each(['/bots/b1', '/bots/b1/session/chat', '/bots/b1/history/chat'])(
    'requests dismissal on open, refocus and a new completion at %s', (path) => {
      mocks.botSessionId = 'chat';
      const page = () => (
        <MemoryRouter initialEntries={[path]}>
          <SessionNotificationProvider><div /></SessionNotificationProvider>
        </MemoryRouter>
      );
      const expectRead = () => {
        expect(clearAttention).toHaveBeenCalledWith('chat', 'passive', undefined, { dismissReadCompletions: true });
        clearAttention.mockClear();
      };
      const view = render(page());
      expectRead();
      act(() => { window.dispatchEvent(new Event('focus')); });
      expectRead();
      mocks.completion++;
      view.rerender(page());
      expectRead();
      expect(markRunRead).not.toHaveBeenCalled();
    },
  );

  it('does not dismiss a local completion for a remote bot with the same session ID', () => {
    mocks.botSessionId = 'chat';
    mocks.completion++;
    render(
      <MemoryRouter initialEntries={['/bots/remote/device/b1']}>
        <SessionNotificationProvider><div /></SessionNotificationProvider>
      </MemoryRouter>,
    );
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(clearAttention).not.toHaveBeenCalled();
  });

  it('retries a ready plugin dismissal after its activity is cleared and focus returns', () => {
    Object.assign(window.electronAPI, { platform: 'win32' });
    let mainFocused = false;
    const notifications = new Set(['plugin', 'other']);
    const handle = async (id?: string) => { if (mainFocused && id) notifications.delete(id); return undefined; };
    clearAttention.mockImplementationOnce(handle).mockImplementationOnce(handle);
    mocks.completion++;
    const session = { id: 'plugin', source: 'plugin-page' } as Session;
    const page = () => <MemoryRouter><PluginSessionContent session={session} ownsRoute={false} visible /></MemoryRouter>;
    const view = render(page());
    expect(clearAttention).not.toHaveBeenCalled();
    act(() => { view.getByRole('button').click(); });
    expect(clearAttention).toHaveBeenCalledTimes(1);
    expect(notifications.has('plugin')).toBe(true);
    view.rerender(page());
    expect(clearAttention).toHaveBeenCalledTimes(1);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event('blur')); });
    mocks.completion = 0;
    view.rerender(page());
    expect(clearAttention).toHaveBeenCalledTimes(1);
    mainFocused = true;
    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(clearAttention).toHaveBeenCalledTimes(2);
    expect([...notifications]).toEqual(['other']);
    expect(clearAttention).toHaveBeenLastCalledWith('plugin', 'passive', undefined, { dismissReadCompletions: true });
    view.rerender(page());
    expect(clearAttention).toHaveBeenCalledTimes(2);
  });

  it('waits for a visible, ready local plugin page to gain focus', () => {
    mocks.completion++;
    vi.mocked(document.hasFocus).mockReturnValue(false);
    const session = { id: 'plugin', source: 'plugin-page' } as Session;
    const page = (visible: boolean) => (
      <MemoryRouter>
        <PluginSessionContent session={session} ownsRoute={false} visible={visible} />
      </MemoryRouter>
    );
    const view = render(page(true));
    expect(clearAttention).not.toHaveBeenCalled();
    act(() => { view.getByRole('button').click(); });
    expect(clearAttention).not.toHaveBeenCalled();
    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(clearAttention).toHaveBeenCalledWith('plugin', 'passive', undefined, { dismissReadCompletions: true });
    clearAttention.mockClear();
    view.rerender(page(false));
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(clearAttention).not.toHaveBeenCalled();
  });
});
