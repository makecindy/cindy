import { setSearchDraft, setSearchMatchAll, setSearchProjectScope } from '@/features/cc-agent/sidebar/conversationSearchDraft';
// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { MouseEvent, ReactElement, ReactNode } from 'react';
import type { NavigateFunction } from 'react-router-dom';

import { searchConversations } from '@/lib/conversationSearchService';
import { readFollowLatestRequestKey } from '@/components/chat/autoFollowIntent';
import {
  clearSessionScroll,
  readSessionScroll,
  saveSessionScroll,
} from '@/lib/sessionScrollStore';
import { ConversationSearchBox } from '@/features/cc-agent/sidebar/ConversationSearchBox';
import { ConversationSearchProvider, useConversationSearchContext, useSidebarSearchSources } from '@/features/cc-agent/sidebar/conversationSearchContext';
import { requestConversationSearch, useConversationSearchRequest } from '@/state/conversationSearchRequest';
import { consumeSidebarSessionNavigation } from '@/state/pendingProjectFocus';
import { MemoryRouter } from 'react-router-dom';
import type { ProjectNode as ProjectNodeData } from '@/features/cc-agent/lib/projectGrouping';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'ccAgent.search.filter.active') return `filters:${String(options?.count)}`;
      if (key === 'ccAgent.sidebar.filterSelectedProjects') {
        return `${String(options?.count)} projects`;
      }
      if (key === 'ccAgent.search.filterAria') return 'filter';
      if (key === 'ccAgent.search.sortAria') return 'sort';
      return key;
    },
  }),
}));

const scope = vi.hoisted(() => ({
  sessions: [], keys: new Set<string>(), devices: [], aliases: new Map(),
  owner: { dataOwnerId: 'search-fixture' },
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: scope.sessions }),
  useCCSessionsAllStatuses: () => scope.sessions,
}));
vi.mock('@/hooks/useRecentWorkdirs', () => ({ useRecentWorkdirs: () => ({ entries: scope.sessions }) }));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useEffectiveSelectedMachineId: () => 'all', useSwitcherDevices: () => scope.devices,
}));
vi.mock('@/features/device-link/remoteProjectsStore', async original => ({
  ...await original<typeof import('@/features/device-link/remoteProjectsStore')>(),
  useRemoteProjectSessions: () => scope.sessions,
}));
vi.mock('@/features/cc-agent/hooks/useHiddenProjects', () => ({
  useHiddenProjects: () => ({ hiddenProjectKeys: scope.keys, initialSnapshot: scope.owner }),
}));
vi.mock('@/features/cc-agent/hooks/useProjectGroups', () => ({
  useProjectGroups: () => ({ projects: scope.sessions }),
}));
vi.mock('@/features/cc-agent/hooks/useProjectAliases', () => ({
  useProjectAliases: () => ({ aliases: scope.aliases }),
}));

vi.mock('@/lib/conversationSearchService', () => ({
  searchConversations: vi.fn(),
}));

vi.mock('@/lib/orcaSessionIdentity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/orcaSessionIdentity')>(),
  resolveSessionRoute: vi.fn(),
}));

vi.mock('@/components/ui/popover', async () => {
  const React = await import('react');
  const PopoverContext = React.createContext<{
    open: boolean;
    onOpenChange: (next: boolean) => void;
  } | null>(null);

  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange: (next: boolean) => void;
      children: ReactNode;
    }) =>
      React.createElement(
        PopoverContext.Provider,
        { value: { open, onOpenChange } },
        children,
      ),
    PopoverTrigger: ({ children }: { asChild?: boolean; children: ReactNode }) => {
      const ctx = React.useContext(PopoverContext);
      const child = React.Children.only(children) as ReactElement<{
        onClick?: (event: MouseEvent<HTMLElement>) => void;
      }>;
      return React.cloneElement(child, {
        onClick: (event: MouseEvent<HTMLElement>) => {
          child.props.onClick?.(event);
          ctx?.onOpenChange(!ctx.open);
        },
      });
    },
    PopoverContent: ({ children }: { children: ReactNode }) => {
      const ctx = React.useContext(PopoverContext);
      if (!ctx?.open) return null;
      return React.createElement('div', { 'data-testid': 'conversation-search-popover' }, children);
    },
  };
});

vi.mock('@/components/ui/dropdown-menu', async () => {
  const React = await import('react');

  type SelectEvent = {
    preventDefault: () => void;
    stopPropagation: () => void;
  };
  type MenuItemProps = {
    children: ReactNode;
    disabled?: boolean;
    onSelect?: (event: SelectEvent) => void;
  };
  const passthrough = ({ children }: { children: ReactNode }) =>
    React.createElement(React.Fragment, null, children);

  return {
    DropdownMenu: passthrough,
    DropdownMenuCheckboxItem: ({ children, checked, disabled, onCheckedChange }: {
      children: ReactNode; checked: boolean; disabled?: boolean; onCheckedChange: (value: boolean) => void;
    }) => React.createElement('button', {
      role: 'menuitemcheckbox', disabled, 'aria-checked': checked, onClick: () => onCheckedChange(!checked),
    }, children),
    DropdownMenuContent: passthrough,
    DropdownMenuSub: passthrough,
    DropdownMenuSubContent: passthrough,
    DropdownMenuTrigger: passthrough,
    DropdownMenuSeparator: () => React.createElement('hr'),
    DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) =>
      React.createElement('button', { type: 'button' }, children),
    DropdownMenuItem: ({ children, disabled, onSelect }: MenuItemProps) =>
      React.createElement(
        'button',
        {
          type: 'button',
          disabled,
          onClick: (event: MouseEvent<HTMLButtonElement>) => {
            onSelect?.(event);
          },
        },
        children,
      ),
  };
});

const source = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'ConversationSearchBox.tsx'),
  'utf8',
);
const projectNodeSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'sections', 'ProjectNode.tsx'),
  'utf8',
);
it('carries a selected plugin instance into the expanded search', async () => {
  vi.mocked(searchConversations).mockResolvedValue({
    query: 'needle', results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false,
  });
  function Input() {
    const controls = useSidebarSearchSources();
    const { search } = useConversationSearchContext();
    return createElement('button', { onClick: () => {
      controls?.setPluginSources([{ instanceId: 'editor', name: 'Editor' }]);
      search.setQuery('needle');
    } }, 'Search Editor');
  }
  const view = render(createElement(MemoryRouter, undefined,
    createElement(ConversationSearchProvider, { children: createElement(Input) }),
  ));
  try {
    fireEvent.click(screen.getByText('Search Editor'));
    await waitFor(() => expect(searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({ filters: expect.objectContaining({ pluginSource: ['editor'] }) }),
      expect.anything(),
    ), { timeout: SEARCH_WAIT_TIMEOUT_MS });
  } finally {
    view.unmount();
    localStorage.removeItem(JSON.stringify(['cc-agent.sidebar.filter.pluginSources', 'search-fixture', 'tasks']));
  }
});

const SEARCH_WAIT_TIMEOUT_MS = 1500;

const projects: ProjectNodeData[] = [
  {
    projectKey: 'local:/repo-a',
    scope: 'local',
    workingDir: '/repo-a',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: 'Repo A',
    segments: 1,
    sessions: [
      { id: 'session-a1' } as ProjectNodeData['sessions'][number],
      { id: 'session-a2' } as ProjectNodeData['sessions'][number],
    ],
    latestActivityAt: '2026-06-14T00:00:00.000Z',
  },
  {
    projectKey: 'local:/repo-b',
    scope: 'local',
    workingDir: '/repo-b',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: 'Repo B',
    segments: 1,
    sessions: [{ id: 'session-b1' } as ProjectNodeData['sessions'][number]],
    latestActivityAt: '2026-06-14T00:00:00.000Z',
  },
];

const navigate = vi.fn() as unknown as NavigateFunction;
const hiddenProjectKeys = new Set<string>();

it('carries the sidebar task source into a collapsed search request', async () => {
  vi.mocked(searchConversations).mockResolvedValue({
    query: 'needle', results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false,
  });
  render(createElement(ConversationSearchBox, {
    navigate, allKnownProjects: [], allowedSessionIds: [], hiddenProjectKeys,
    projectFilterRequest: null, pluginSources: 'ordinary',
  }));
  fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'needle' } });
  await waitFor(() => expect(searchConversations).toHaveBeenCalledWith(
    expect.objectContaining({ filters: expect.objectContaining({ pluginSource: 'ordinary' }) }),
    expect.anything(),
  ), { timeout: SEARCH_WAIT_TIMEOUT_MS });
});

it('combines project and task pins, then restores the global scope with the same query', async () => {
  const settings = {
    loadSnapshot: () => ({
      dataOwnerId: null, ownerGeneration: 0, pinnedOrderIsAuthoritative: true,
      pinnedOrder: ['project:device:work:/repo', 'project:device:work:/hidden'],
      hiddenProjectKeys: ['device:work:/hidden'], hiddenMainViewGhostIds: [],
    }),
    onPinnedOrderChanged: () => () => {}, onHiddenProjectKeysChanged: () => () => {},
  };
  Object.defineProperty(window.electronAPI, 'sidebarSettings', { configurable: true, value: settings });
  vi.mocked(searchConversations).mockResolvedValue({
    query: 'needle', results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false,
  });
  render(createElement(ConversationSearchBox, {
    navigate, allKnownProjects: [], allowedSessionIds: [], hiddenProjectKeys, machineSelection: ['work'],
    searchDevices: [{ deviceId: 'work', deviceName: 'Work', connected: true }],
    pinnedSessions: [{ id: 'individual', deviceLinkDeviceId: 'work', workspaceKind: 'dialogue' } as ProjectNodeData['sessions'][number]],
    defaultOpen: true,
  }));
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'ccAgent.search.filter.pinnedOnly' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'needle' } });
  await waitFor(() => expect(searchConversations).toHaveBeenLastCalledWith(
    expect.objectContaining({ query: 'needle' }), { origins: [
      expect.objectContaining({ deviceId: 'work', workingDirs: ['/repo'], sessionIds: null }),
      expect.objectContaining({ deviceId: 'work', sessionIds: ['individual'] }),
    ] },
  ));
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.filter.reset' }));
  expect(screen.getByRole('menuitemcheckbox', { name: 'ccAgent.search.filter.pinnedOnly' }).getAttribute('aria-checked')).toBe('false');
  await waitFor(() => expect(searchConversations).toHaveBeenLastCalledWith(
    expect.objectContaining({ query: 'needle' }), { origins: [
      expect.objectContaining({ deviceId: 'work', workingDirs: null, sessionIds: null }),
    ] },
  ));
});

function renderSearchBox({
  requestId = null,
  allKnownProjects = projects,
  sessionIds = ['session-a1', 'session-a2'],
}: {
  requestId?: number | null;
  allKnownProjects?: ProjectNodeData[];
  sessionIds?: string[];
} = {}) {
  return render(
    createElement(ConversationSearchBox, {
      allowedSessionIds: Array.from(
        new Set([
          ...allKnownProjects.flatMap((project) => project.sessions.map((session) => session.id)),
          ...sessionIds,
        ]),
      ),
      hiddenProjectKeys,
      navigate,
      allKnownProjects,
      projectFilterRequest:
        requestId == null
          ? null
          : {
              projectKey: 'local:/repo-a',
              projectName: 'Repo A',
              sessionIds,
              requestId,
            },
    }),
  );
}

function allProjectsOption(): HTMLButtonElement {
  return screen.getByRole('menuitemcheckbox', {
    name: 'ccAgent.search.filter.allProjects',
  }) as HTMLButtonElement;
}

function pinnedProjectsOption(): HTMLButtonElement {
  return screen.getByRole('menuitemcheckbox', {
    name: 'ccAgent.search.filter.pinnedOnly',
  }) as HTMLButtonElement;
}

it('stops the hidden expanded search before the next query stage', async () => {
  vi.useFakeTimers();
  const request = vi.mocked(searchConversations);
  request.mockResolvedValue({ query: 'needle', results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false });
  function SearchInput() {
    const { search } = useConversationSearchContext();
    return createElement('button', { onClick: () => search.setQuery('needle') }, 'Start search');
  }
  const tree = (isHidden: boolean) => createElement(MemoryRouter, undefined, createElement(ConversationSearchProvider, {
    isHidden, children: createElement(SearchInput),
  }));
  const view = render(tree(false));
  fireEvent.click(screen.getByRole('button', { name: 'Start search' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(request.mock.calls.map(([args]) => args.semanticMode)).toEqual(['keyword']);
  view.rerender(tree(true));
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(request).toHaveBeenCalledTimes(1);
});

it('switches between project results and the whole pin scope, then clears without reviving projects', async () => {
  vi.useFakeTimers();
  Object.defineProperty(window.electronAPI, 'sidebarSettings', { value: {
    loadSnapshot: () => ({
      dataOwnerId: null, ownerGeneration: 0, pinnedOrderIsAuthoritative: true,
      pinnedOrder: ['project:local:/repo-b'], hiddenProjectKeys: [], hiddenMainViewGhostIds: [],
    }),
    onPinnedOrderChanged: () => () => {}, onHiddenProjectKeysChanged: () => () => {},
  } });
  const search = vi.mocked(searchConversations);
  search.mockImplementation(async (request, options) => {
    const origin = options?.origins?.[0];
    const id = origin?.kind === 'local' && origin.pinnedProjectKeys ? 'pinned-member'
      : request.filters?.sessionIds?.[0] ?? 'global-task';
    return {
      query: request.query, vectorUsed: false, vectorSkipReason: null, poolCapped: false,
      results: [{
        session: {
          id, title: id, workingDir: null, workspaceKind: 'dialogue', agentKind: 'cc',
          status: 'active', userSendAt: null, createdAt: '2026-06-14T00:00:00.000Z',
          updatedAt: '2026-06-14T00:00:00.000Z', _count: { messages: 1 },
        },
        titleMatchIndices: [], titleScore: 1, matchKind: 'title',
        rankScore: 1, contentHit: null, contentHits: [],
      }],
    };
  });
  renderSearchBox();
  fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
  const input = screen.getByRole('textbox') as HTMLInputElement;
  const project = (name: string) => screen.getByRole('menuitemcheckbox', { name: new RegExp(name) });
  const finishKeywordSearch = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
  fireEvent.change(input, { target: { value: 'needle' } });
  fireEvent.click(project('Repo A'));
  fireEvent.click(project('Repo B'));
  await finishKeywordSearch();
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({
    query: 'needle', filters: expect.objectContaining({ sessionIds: ['session-a1', 'session-a2', 'session-b1'] }),
  }), { origins: [{ kind: 'local', sessionIds: ['session-a1', 'session-a2', 'session-b1'], workingDirs: null }] });
  expect(screen.getByText('session-a1')).toBeTruthy();

  fireEvent.click(pinnedProjectsOption());
  await finishKeywordSearch();
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({
    query: 'needle', filters: expect.objectContaining({ sessionIds: null }),
  }), { origins: [{ kind: 'local', sessionIds: null, workingDirs: null, pinnedProjectKeys: ['local:/repo-b'] }] });
  expect(project('Repo A').getAttribute('aria-checked')).toBe('false');
  expect(project('Repo B').getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('pinned-member')).toBeTruthy();

  fireEvent.click(project('Repo B'));
  await finishKeywordSearch();
  expect(pinnedProjectsOption().getAttribute('aria-checked')).toBe('false');
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({
    query: 'needle', filters: expect.objectContaining({ sessionIds: ['session-b1'] }),
  }), { origins: [{ kind: 'local', sessionIds: ['session-b1'], workingDirs: null }] });
  expect(screen.getByText('session-b1')).toBeTruthy();

  fireEvent.click(pinnedProjectsOption());
  fireEvent.click(screen.getByLabelText('ccAgent.search.filter.removePinned'));
  await finishKeywordSearch();
  expect(input.value).toBe('needle');
  expect(allProjectsOption().getAttribute('aria-checked')).toBe('true');
  expect(screen.getByLabelText('filter').getAttribute('aria-pressed')).toBe('false');
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({
    query: 'needle', filters: expect.objectContaining({ sessionIds: null }),
  }), { origins: [{ kind: 'local', sessionIds: null, workingDirs: null }] });
  expect(screen.getByText('global-task')).toBeTruthy();
});

it('keeps the task-group lock exclusive when changing sidebar presentation', async () => {
  vi.useFakeTimers();
  setSearchDraft('needle');
  setSearchProjectScope('pinned');
  const search = vi.mocked(searchConversations);
  search.mockResolvedValue({ query: 'needle', results: [], vectorUsed: false, vectorSkipReason: null, poolCapped: false });
  function ExpandedScope() {
    const { search } = useConversationSearchContext();
    return createElement('button', { onClick: search.clearLock }, search.lockedSessionGroupName ?? 'all');
  }
  function RailScope() {
    return createElement(ConversationSearchBox, {
      navigate, allKnownProjects: projects, allowedSessionIds: [], hiddenProjectKeys,
      projectFilterRequest: useConversationSearchRequest(),
    });
  }
  requestConversationSearch({ kind: 'session-group', groupName: 'Locked group', sessionIds: ['group-task'] });
  const view = render(createElement(MemoryRouter, undefined, createElement(ConversationSearchProvider, {
    isRail: true, children: createElement(RailScope),
  })));
  expect(pinnedProjectsOption().disabled).toBe(true);
  expect(pinnedProjectsOption().getAttribute('aria-checked')).toBe('false');
  expect(allProjectsOption().getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByLabelText('ccAgent.search.filter.removePinned')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({
    query: 'needle', filters: expect.objectContaining({ sessionIds: ['group-task'] }),
  }), { origins: [{ kind: 'local', sessionIds: ['group-task'], workingDirs: null }] });
  view.rerender(createElement(MemoryRouter, undefined, createElement(ConversationSearchProvider, {
    isRail: false, children: createElement(ExpandedScope),
  })));
  fireEvent.click(screen.getByRole('button', { name: 'Locked group' }));
  expect(screen.getByRole('button', { name: 'all' })).toBeTruthy();
});

beforeEach(() => {
  setSearchDraft('');
  setSearchMatchAll(false);
  setSearchProjectScope('all');
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'win32' },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
  consumeSidebarSessionNavigation('__reset__');
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('ConversationSearchBox live search', () => {
  it('runs the live prefix pass as keyword-only before the delayed hybrid refresh', () => {
    const keywordMode = source.indexOf("semanticMode: 'keyword'");
    const hybridMode = source.indexOf("semanticMode: 'hybrid'");

    expect(source).toContain('SEMANTIC_SEARCH_DEBOUNCE_MS');
    expect(keywordMode).toBeGreaterThan(-1);
    expect(hybridMode).toBeGreaterThan(keywordMode);
  });


  it('opens with a locked project filter and searches only that project at runtime', async () => {
    setSearchProjectScope('pinned');
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    renderSearchBox({ requestId: 1 });

    await screen.findByTestId('conversation-search-popover');
    expect(allProjectsOption().disabled).toBe(true);
    expect(pinnedProjectsOption().disabled).toBe(true);
    expect(pinnedProjectsOption().getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByLabelText('ccAgent.search.filter.removePinned')).toBeNull();
    expect(
      screen
        .getAllByRole('menuitemcheckbox', { name: /Repo A/ })
        .some((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);

    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });

    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'needle',
          semanticMode: 'keyword',
          filters: expect.objectContaining({
            sessionIds: ['session-a1', 'session-a2'],
          }),
        }),
        expect.objectContaining({
          origins: [
            expect.objectContaining({
              kind: 'local',
              sessionIds: ['session-a1', 'session-a2'],
            }),
          ],
        }),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });
  });

  it('falls back to the project menu session IDs before the all-project index is loaded', async () => {
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    renderSearchBox({
      requestId: 1,
      allKnownProjects: [],
      sessionIds: ['visible-session-a1', 'visible-session-a2'],
    });

    await screen.findByTestId('conversation-search-popover');

    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });

    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          query: 'needle',
          semanticMode: 'keyword',
          filters: expect.objectContaining({
            sessionIds: ['visible-session-a1', 'visible-session-a2'],
          }),
        }),
        expect.anything(),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });
  });

  it('prunes hidden projects from a normal rail project filter', async () => {
    const view = renderSearchBox();
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    await screen.findByTestId('conversation-search-popover');

    fireEvent.click(screen.getByText('Repo A').closest('button') as HTMLButtonElement);
    fireEvent.click(screen.getByText('Repo B').closest('button') as HTMLButtonElement);
    expect(screen.getByText('2 projects')).toBeTruthy();

    view.rerender(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: projects.slice(1),
        allowedSessionIds: ['session-b1'],
        hiddenProjectKeys: new Set(['local:/repo-a']),
        projectFilterRequest: null,
      }),
    );

    await waitFor(() => expect(screen.getByText('1 projects')).toBeTruthy());

    view.rerender(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [],
        allowedSessionIds: [],
        hiddenProjectKeys: new Set(['local:/repo-a', 'local:/repo-b']),
        projectFilterRequest: null,
      }),
    );

    await waitFor(() => {
      expect(screen.getByLabelText('filter').getAttribute('aria-pressed')).toBe('false');
    });
  });

  it('keeps an equivalent Windows project selected when its visible key casing changes', async () => {
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });
    const windowsProject = {
      ...projects[0],
      projectKey: 'local:C:/Repo-A',
      workingDir: 'C:/Repo-A',
      displayName: 'Windows Repo',
    };
    const recasedWindowsProject = {
      ...windowsProject,
      projectKey: 'local:c:/repo-a',
      workingDir: 'c:/repo-a',
    };
    const view = renderSearchBox({ allKnownProjects: [windowsProject], sessionIds: [] });
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    await screen.findByTestId('conversation-search-popover');
    fireEvent.click(screen.getByText('Windows Repo').closest('button') as HTMLButtonElement);
    expect(screen.getByText('1 projects')).toBeTruthy();

    view.rerender(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [recasedWindowsProject],
        allowedSessionIds: ['session-a1', 'session-a2'],
        hiddenProjectKeys,
        projectFilterRequest: null,
      }),
    );

    await waitFor(() => {
      expect(screen.getByLabelText('filter').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByText('1 projects')).toBeTruthy();
    });

    const recasedProjectButton = screen
      .getByText('Windows Repo')
      .closest('button') as HTMLButtonElement;
    expect(recasedProjectButton.getAttribute('aria-checked')).toBe('true');

    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });
    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          semanticMode: 'keyword',
          filters: expect.objectContaining({
            sessionIds: ['session-a1', 'session-a2'],
          }),
        }),
        expect.objectContaining({
          origins: [
            expect.objectContaining({
              kind: 'local',
              sessionIds: ['session-a1', 'session-a2'],
            }),
          ],
        }),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });

    fireEvent.click(recasedProjectButton);
    await waitFor(() => {
      expect(screen.getByLabelText('filter').getAttribute('aria-pressed')).toBe('false');
      expect(screen.queryByText('2 projects')).toBeNull();
    });
  });

  it('clears a locked Windows project when the hidden key uses different casing', async () => {
    const windowsProject = {
      ...projects[0],
      projectKey: 'local:C:/Repo-A',
      workingDir: 'C:/Repo-A',
      displayName: 'Windows Repo',
    };
    const view = render(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [windowsProject],
        allowedSessionIds: ['session-a1', 'session-a2'],
        hiddenProjectKeys,
        projectFilterRequest: {
          projectKey: windowsProject.projectKey,
          projectName: windowsProject.displayName,
          sessionIds: ['session-a1', 'session-a2'],
          requestId: 1,
        },
      }),
    );
    await screen.findByTestId('conversation-search-popover');
    expect(allProjectsOption().disabled).toBe(true);

    view.rerender(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [],
        allowedSessionIds: [],
        hiddenProjectKeys: new Set(['local:c:/repo-a']),
        projectFilterRequest: null,
      }),
    );

    await waitFor(() => expect(allProjectsOption().disabled).toBe(false));
  });

  it('未起名会话在结果行里显示兜底文案,并把 unnamedLabel 带进请求', async () => {
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [
        {
          session: {
            id: 'session-draft',
            title: 'New Maker',
            workingDir: '/repo-a',
            workspaceKind: 'project',
            agentKind: 'cc',
            status: 'active',
            userSendAt: null,
            updatedAt: '2026-06-14T00:00:00.000Z',
            createdAt: '2026-06-14T00:00:00.000Z',
            _count: { messages: 2 },
          },
          matchKind: 'title',
          titleMatchIndices: [],
          titleScore: 1,
          contentHit: null,
          contentHits: [],
          rankScore: 1,
        },
      ],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });

    renderSearchBox({ requestId: 1 });
    await screen.findByTestId('conversation-search-popover');

    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });

    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({ unnamedLabel: 'ccAgent.common.unnamedSession' }),
        expect.anything(),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });

    await waitFor(() => {
      expect(screen.getAllByText('ccAgent.common.unnamedSession').length).toBeGreaterThan(0);
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });
    expect(screen.queryByText('New Maker')).toBeNull();
  });

  it('reapplies a same-project menu request when only requestId changes', async () => {
    const view = renderSearchBox({ requestId: 1 });

    await screen.findByTestId('conversation-search-popover');
    expect(allProjectsOption().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), { target: { value: '保留 needle' } });
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    await waitFor(() => expect(screen.queryByTestId('conversation-search-popover')).toBeNull());

    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    await screen.findByTestId('conversation-search-popover');
    expect(allProjectsOption().disabled).toBe(false);
    expect((screen.getByLabelText('ccAgent.search.placeholder') as HTMLInputElement).value).toBe('保留 needle');
    fireEvent.click(screen.getByLabelText('ccAgent.search.clear'));
    expect((screen.getByLabelText('ccAgent.search.placeholder') as HTMLInputElement).value).toBe('');

    view.rerender(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: projects,
        allowedSessionIds: projects.flatMap((project) =>
          project.sessions.map((session) => session.id),
        ),
        hiddenProjectKeys,
        projectFilterRequest: {
          projectKey: 'local:/repo-a',
          projectName: 'Repo A',
          sessionIds: ['session-a1', 'session-a2'],
          requestId: 2,
        },
      }),
    );

    await waitFor(() => expect(allProjectsOption().disabled).toBe(true));
  });

  it('routes the project menu search action to the shared conversation search', () => {
    expect(projectNodeSource).toContain('onOpenConversationSearch(project);');
    expect(projectNodeSource).not.toContain('useSessionSearch');
    expect(projectNodeSource).not.toContain('search.isOpen');
    expect(projectNodeSource).not.toContain('search.open();');
  });

  it('keeps SSH project identity when a local project shares the same workingDir', async () => {
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });
    const localTwin: ProjectNodeData = {
      ...projects[0],
      projectKey: 'local:/workspace/repo',
      workingDir: '/workspace/repo',
      displayName: 'Local Repo',
      sessions: [{ id: 'local-same-path' } as ProjectNodeData['sessions'][number]],
    };
    const sshTwin: ProjectNodeData = {
      ...projects[0],
      projectKey: 'remote:ssh-host:/workspace/repo',
      scope: 'remote',
      workingDir: '/workspace/repo',
      remoteHostId: 'ssh-host',
      displayName: 'SSH Repo',
      sessions: [{ id: 'ssh-same-path' } as ProjectNodeData['sessions'][number]],
    };
    render(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [localTwin, sshTwin],
        allowedSessionIds: ['local-same-path', 'ssh-same-path'],
        hiddenProjectKeys,
      }),
    );
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    await screen.findByTestId('conversation-search-popover');
    fireEvent.click(screen.getByText('SSH Repo').closest('button') as HTMLButtonElement);
    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });
    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          semanticMode: 'keyword',
          filters: expect.objectContaining({ sessionIds: ['ssh-same-path'] }),
        }),
        expect.objectContaining({
          origins: [
            expect.objectContaining({
              kind: 'local',
              sessionIds: ['ssh-same-path'],
            }),
          ],
        }),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });
    expect(searchConversations).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        origins: [expect.objectContaining({ workingDirs: ['/workspace/repo'] })],
      }),
    );
  });

  it('searches a filter-selected remote project by workingDir instead of mirrored ids', async () => {
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });
    const remoteProject: ProjectNodeData = {
      projectKey: 'device:dev-a:/repo-remote',
      scope: 'remote',
      workingDir: '/repo-remote',
      remoteHostId: null,
      deviceLinkDeviceId: 'dev-a',
      deviceLinkDeviceName: 'Studio',
      deviceLinkConnectionStatus: 'connected',
      displayName: 'Repo Remote',
      segments: 1,
      sessions: [{ id: 'mirrored-only' } as ProjectNodeData['sessions'][number]],
      latestActivityAt: '2026-06-14T00:00:00.000Z',
    };
    render(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [remoteProject],
        allowedSessionIds: ['mirrored-only'],
        hiddenProjectKeys,
        searchDevices: [{ deviceId: 'dev-a', deviceName: 'Studio', connected: true }],
      }),
    );
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    await screen.findByTestId('conversation-search-popover');
    fireEvent.click(screen.getByText('Repo Remote').closest('button') as HTMLButtonElement);
    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });
    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          semanticMode: 'keyword',
          filters: expect.objectContaining({ sessionIds: null }),
        }),
        expect.objectContaining({
          origins: [
            expect.objectContaining({
              kind: 'remote',
              deviceId: 'dev-a',
              sessionIds: null,
              workingDirs: ['/repo-remote'],
            }),
          ],
        }),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });
  });

  it('searches a remote project by workingDir instead of the mirrored session window', async () => {
    vi.mocked(searchConversations).mockResolvedValue({
      query: 'needle',
      results: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    });
    const remoteProject: ProjectNodeData = {
      projectKey: 'device:dev-a:/repo-remote',
      scope: 'remote',
      workingDir: '/repo-remote',
      remoteHostId: null,
      deviceLinkDeviceId: 'dev-a',
      deviceLinkDeviceName: 'Studio',
      deviceLinkConnectionStatus: 'connected',
      displayName: 'Repo Remote',
      segments: 1,
      sessions: [{ id: 'mirrored-only' } as ProjectNodeData['sessions'][number]],
      latestActivityAt: '2026-06-14T00:00:00.000Z',
    };
    render(
      createElement(ConversationSearchBox, {
        navigate,
        allKnownProjects: [remoteProject],
        allowedSessionIds: ['mirrored-only'],
        hiddenProjectKeys,
        searchDevices: [{ deviceId: 'dev-a', deviceName: 'Studio', connected: true }],
        projectFilterRequest: {
          projectKey: remoteProject.projectKey,
          projectName: 'Repo Remote',
          sessionIds: ['mirrored-only'],
          workingDir: '/repo-remote',
          deviceLinkDeviceId: 'dev-a',
          requestId: 1,
        },
      }),
    );
    await screen.findByTestId('conversation-search-popover');
    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'needle' },
    });
    await waitFor(() => {
      expect(searchConversations).toHaveBeenCalledWith(
        expect.objectContaining({
          semanticMode: 'keyword',
          filters: expect.objectContaining({ sessionIds: null }),
        }),
        expect.objectContaining({
          origins: [
            expect.objectContaining({
              kind: 'remote',
              deviceId: 'dev-a',
              sessionIds: null,
              workingDirs: ['/repo-remote'],
            }),
          ],
        }),
      );
    }, { timeout: SEARCH_WAIT_TIMEOUT_MS });
  });

  it('includes device-link remote sessions in the sidebar search universe', () => {
    const contextSource = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'sidebar', 'conversationSearchContext.tsx'),
      'utf8',
    );
    const sidebarSource = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSidebarUpper.tsx'),
      'utf8',
    );
    expect(contextSource).toContain('useRemoteProjectSessions');
    expect(contextSource).toContain('selectVisibleSessions');
    expect(contextSource).toContain('useConversationSearchLockRelease');
    expect(contextSource).toContain("requestRemoteSessionStatus(device.deviceId, 'archived')");
    expect(sidebarSource).toContain('useRemoteProjectSessions');
    expect(sidebarSource).toContain('workingDir: project.workingDir');
    expect(sidebarSource).toContain('deviceLinkDeviceId: project.deviceLinkDeviceId');
    expect(sidebarSource).toContain('useConversationSearchRequest');
    expect(sidebarSource).toContain(
      'projectFilterRequest={isCollapsed ? projectFilterRequest : null}',
    );
    expect(sidebarSource).toMatch(
      /searchProjectSessions[\s\S]*selectVisibleSessions\([\s\S]*allSessionsForAttention[\s\S]*remoteProjectSessions/,
    );
  });
});

it('tags sidebar search selections as sidebar-origin task navigation', async () => {
  const sessionId = 'sidebar-search-target';
  const route = `/cc-agent/${sessionId}?device=device-a`;
  const hit = {
    messageId: 'message',
    messageClientId: 'client',
    role: 'assistant' as const,
    createdAt: '2026-10-20T00:00:00Z',
    snippet: null,
    preview: 'sidebar needle hit',
    score: 1,
    ftsRank: 1,
    vectorRank: null,
  };
  vi.mocked(searchConversations).mockResolvedValue({
    query: 'needle',
    results: [{
      session: {
        id: sessionId,
        deviceLinkDeviceId: 'device-a',
        title: 'Sidebar search target',
        workingDir: null,
        workspaceKind: 'dialogue',
        agentKind: 'pi',
        status: 'active',
        source: 'bot',
        userSendAt: null,
        updatedAt: '2026-10-20T00:00:00Z',
        createdAt: '2026-10-20T00:00:00Z',
        _count: { messages: 1 },
      },
      matchKind: 'both',
      titleMatchIndices: [0],
      titleScore: 1,
      contentHit: hit,
      contentHits: [hit],
      rankScore: 1,
    }],
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  });
  renderSearchBox();
  fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
  fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
    target: { value: 'needle' },
  });
  const result = await screen.findByRole('button', { name: /Sidebar search target/ });
  fireEvent.click(result);
  await waitFor(() => expect(navigate).toHaveBeenLastCalledWith(route, { state: undefined }));
  expect(consumeSidebarSessionNavigation(route)).toBe(true);
  expect(consumeSidebarSessionNavigation(route)).toBe(false);

  fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
  const hitButton = await screen.findByRole('button', { name: /sidebar needle hit/ });
  fireEvent.click(hitButton);
  await waitFor(() => expect(navigate).toHaveBeenLastCalledWith(route, {
    state: {
      searchJump: {
        kind: 'conversation-search',
        sessionId,
        messageId: 'message',
        messageClientId: 'client',
      },
    },
  }));
  expect(consumeSidebarSessionNavigation(route)).toBe(true);
});

it.each(['canonical', 'history', 'channel'] as const)('opens %s companion search results without the loaded roster', async role => {
  const hit = { messageId: 'message', messageClientId: 'client', role: 'assistant' as const,
    createdAt: '2026-10-20T00:00:00Z', snippet: null, preview: 'needle reply', score: 1, ftsRank: 1, vectorRank: null };
  vi.mocked(searchConversations).mockResolvedValue({ query: 'needle', results: [{
    session: { id: 'chat', title: 'needle thread', workingDir: null, workspaceKind: 'dialogue',
      agentKind: 'pi', status: role === 'history' ? 'archived' : 'active', source: 'bot',
      userSendAt: null, updatedAt: '2026-10-20T00:00:00Z', createdAt: '2026-10-20T00:00:00Z', _count: { messages: 1 },
      companion: { id: 'bot', name: 'Melody', role, readOnly: role !== 'canonical' } },
    matchKind: 'content', titleMatchIndices: [], titleScore: null, contentHit: hit, contentHits: [hit], rankScore: 1,
  }], vectorUsed: false, vectorSkipReason: null, poolCapped: false });
  renderSearchBox();
  fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
  fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), { target: { value: 'needle' } });
  const result = await screen.findByRole('button', { name: /needle thread/ });
  expect(result.textContent).toContain('Melody');
  fireEvent.click(result);
  await waitFor(() => expect(navigate).toHaveBeenCalledWith(
    '/cc-agent/chat',
    { state: undefined },
  ));

  fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
  const hitButton = await screen.findByRole('button', { name: /needle reply/ });
  fireEvent.click(hitButton);
  await waitFor(() => expect(navigate).toHaveBeenLastCalledWith(
    '/cc-agent/chat',
    { state: { searchJump: { kind: 'conversation-search', sessionId: 'chat', messageId: 'message', messageClientId: 'client' } } },
  ));
});

it('opens latest chat when clicking the title card and jumps to a matched message only on hit rows', async () => {
  const sessionId = 'carplay-title-jump';
  const hitA = {
    messageId: 'm-4h',
    messageClientId: 'c-4h',
    role: 'assistant' as const,
    createdAt: '2026-11-30T21:00:00Z',
    snippet: null,
    preview: 'I have rebased the CarPlay branch',
    score: 2,
    ftsRank: 1,
    vectorRank: null,
  };
  const hitB = {
    messageId: 'm-2h',
    messageClientId: 'c-2h',
    role: 'assistant' as const,
    createdAt: '2026-11-30T23:00:00Z',
    snippet: null,
    preview: 'CarPlay USB connected',
    score: 1,
    ftsRank: 2,
    vectorRank: null,
  };
  vi.mocked(searchConversations).mockResolvedValue({
    query: 'CarPlay',
    results: [
      {
        session: {
          id: sessionId,
          title: '#14088 CarPlay 实时语音通话',
          workingDir: '/repo',
          workspaceKind: 'project',
          agentKind: 'cc',
          status: 'active',
          userSendAt: null,
          updatedAt: '2026-12-01T01:00:00Z',
          createdAt: '2026-11-30T18:00:00Z',
          _count: { messages: 80 },
        },
        matchKind: 'both',
        titleMatchIndices: [7, 8, 9, 10, 11, 12, 13],
        titleScore: 1,
        contentHit: hitA,
        contentHits: [hitA, hitB],
        rankScore: 10,
      },
    ],
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  });

  saveSessionScroll(sessionId, {
    windowAnchorKey: 'msg-old',
    viewportTopKey: 'msg-old',
    offset: 120,
    isNearBottom: false,
  });
  const followBefore = readFollowLatestRequestKey(sessionId);

  try {
    renderSearchBox();
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), {
      target: { value: 'CarPlay' },
    });

    const hitRow = await screen.findByRole('button', { name: /CarPlay USB connected/ });
    fireEvent.click(hitRow);
    await waitFor(() =>
      expect(navigate).toHaveBeenLastCalledWith(`/cc-agent/${sessionId}`, {
        state: {
          searchJump: {
            kind: 'conversation-search',
            sessionId,
            messageId: 'm-2h',
            messageClientId: 'c-2h',
          },
        },
      }),
    );
    expect(readSessionScroll(sessionId)?.isNearBottom).toBe(false);
    expect(readFollowLatestRequestKey(sessionId)).toBe(followBefore);

    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    const titleCard = await screen.findByRole('button', { name: /#14088 CarPlay 实时语音通话/ });
    fireEvent.click(titleCard);
    await waitFor(() =>
      expect(navigate).toHaveBeenLastCalledWith(`/cc-agent/${sessionId}`, { state: undefined }),
    );
    expect(readSessionScroll(sessionId)).toBeUndefined();
    expect(readFollowLatestRequestKey(sessionId)).toBe(followBefore + 1);
  } finally {
    clearSessionScroll(sessionId);
  }
});

it('opens searched sessions and message hits in a new window on primary-mod click and middle click', async () => {
  const openSessionInNewWindow = vi.fn(async () => undefined);
  const prevDesc = Object.getOwnPropertyDescriptor(window, 'electronAPI');
  const prevApi = prevDesc?.value as Record<string, unknown> | undefined;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      ...prevApi,
      platform: 'darwin',
      maker: {
        ...((prevApi?.maker as Record<string, unknown> | undefined) ?? {}),
        openSessionInNewWindow,
      },
    },
  });
  try {
    const hitA = { messageId: 'm1', messageClientId: 'c1', role: 'assistant' as const,
      createdAt: '2026-10-20T00:00:00Z', snippet: null, preview: 'first match', score: 1, ftsRank: 1, vectorRank: null };
    const hitB = { messageId: 'm2', messageClientId: 'c2', role: 'user' as const,
      createdAt: '2026-10-20T00:01:00Z', snippet: null, preview: 'second match', score: 0.9, ftsRank: 2, vectorRank: null };
    vi.mocked(searchConversations).mockResolvedValue({ query: 'match', results: [{
      session: { id: 'remote-chat', title: 'search thread', workingDir: '/repo', workspaceKind: 'project',
        agentKind: 'cc', status: 'active', deviceLinkDeviceId: 'dev-a',
        userSendAt: null, updatedAt: '2026-10-20T00:01:00Z', createdAt: '2026-10-20T00:00:00Z', _count: { messages: 2 } },
      matchKind: 'content', titleMatchIndices: [], titleScore: null, contentHit: hitA, contentHits: [hitA, hitB], rankScore: 1,
    }], vectorUsed: false, vectorSkipReason: null, poolCapped: false });
    renderSearchBox();
    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    fireEvent.change(screen.getByLabelText('ccAgent.search.placeholder'), { target: { value: 'match' } });

    const row = await screen.findByRole('button', { name: /search thread/ });
    fireEvent.click(row, { metaKey: true });
    await waitFor(() =>
      expect(openSessionInNewWindow).toHaveBeenCalledWith('remote-chat', 'dev-a', null),
    );

    fireEvent.click(screen.getByLabelText('ccAgent.search.open'));
    const secondHit = await screen.findByRole('button', { name: /second match/ });
    fireEvent(secondHit, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    await waitFor(() =>
      expect(openSessionInNewWindow).toHaveBeenCalledWith('remote-chat', 'dev-a', 'c2'),
    );
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    if (prevDesc) {
      Object.defineProperty(window, 'electronAPI', prevDesc);
    } else {
      Reflect.deleteProperty(window, 'electronAPI');
    }
  }
});
