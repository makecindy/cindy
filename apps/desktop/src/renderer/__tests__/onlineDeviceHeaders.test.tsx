// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { ProjectNode } from '../features/cc-agent/lib/projectGrouping';
import { remoteProjectsStore } from '../features/device-link/remoteProjectsStore';
import {
  ProjectsSection,
  type ProjectsSectionProps,
} from '../features/cc-agent/sidebar/sections/ProjectsSection';
import { holdProjectOrderForArchive } from '../features/cc-agent/lib/projectOrderHold';
import { sessionRowKey } from '../features/cc-agent/sidebar/sessionRowKey';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
const feature = vi.hoisted(() => ({ enabled: true }));
vi.mock('@cindy/maker-shared/cindy-make-feature', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/maker-shared/cindy-make-feature')>(),
  get CINDY_MAKE_ENABLED() { return feature.enabled; },
}));
beforeEach(() => { feature.enabled = true; });
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));
const mockOrderState = vi.hoisted(() => ({
  selectedMachine: 'all' as 'all' | string[],
  localSnapshot: {
    authoritative: false,
    available: true,
    manualProjectOrder: [] as string[],
    projectOrder: 'activity' as 'activity' | 'custom',
  },
  localApply: vi.fn(async () => ({ kind: 'ok' as const, snapshot: { authoritative: true, available: true, manualProjectOrder: [], projectOrder: 'custom' as const } })),
  remoteOrders: new Map<string, { authoritative: boolean; available: boolean; manualProjectOrder: string[]; projectOrder: 'activity' | 'custom' }>(),
  remoteApply: vi.fn(async () => ({ kind: 'ok' as const, snapshot: { authoritative: true, available: true, manualProjectOrder: [], projectOrder: 'custom' as const } })),
  sortableProps: [] as Array<{
    items: ProjectNode[];
    disabled?: boolean;
    onReorder?: (ids: string[]) => void;
    onReorderMove?: (move: { movedId: string; oldIndex: number; newIndex: number; newOrderIds: string[] }) => void;
  }>,
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useEffectiveSelectedMachineId: () => mockOrderState.selectedMachine,
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/hooks/useSidebarCardMode', () => ({ useSidebarMainViewMode: () => ({ mode: 'text' }) }));
vi.mock('../features/cc-agent/hooks/useRemoteHostProjectOrders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../features/cc-agent/hooks/useRemoteHostProjectOrders')>();
  return {
    ...actual,
    useLocalHostProjectOrder: () => ({
      snapshot: mockOrderState.localSnapshot,
      apply: mockOrderState.localApply,
    }),
    useRemoteHostProjectOrders: () => ({
      orders: mockOrderState.remoteOrders,
      apply: mockOrderState.remoteApply,
    }),
  };
});
vi.mock('../features/cc-agent/sidebar/MainListScopeHeader', () => ({
  MainListScopeHeader: ({ fold }: { fold: { label: string; onClick: () => void } | null }) =>
    fold ? <button onClick={fold.onClick}>{fold.label}</button> : null,
}));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: (sortable: {
    items: ProjectNode[];
    disabled?: boolean;
    onReorder?: (ids: string[]) => void;
    onReorderMove?: (move: { movedId: string; oldIndex: number; newIndex: number; newOrderIds: string[] }) => void;
    renderItem: (item: ProjectNode) => ReactNode;
  }) => {
    mockOrderState.sortableProps.push({
      items: sortable.items,
      disabled: sortable.disabled,
      onReorder: sortable.onReorder,
      onReorderMove: sortable.onReorderMove,
    });
    return <>{sortable.items.map(sortable.renderItem)}</>;
  },
}));
vi.mock('../features/cc-agent/sidebar/sections/ProjectNode', () => ({
  ProjectNode: ({ project }: { project: ProjectNode }) => <span>{project.displayName}</span>,
}));
vi.mock('@/features/remote-desktop/useRemoteDesktopAvailability', () => ({
  useRemoteDesktopAvailability: () => ({ available: true, checking: false, retryable: false }),
}));
vi.mock('../features/cc-agent/sidebar/sections/UnclassifiedSection', () => ({
  UnclassifiedSection: ({ sessions }: { sessions: Session[] }) => (
    <>
      {sessions.map((session) => (
        <span key={session.id}>{session.title}</span>
      ))}
    </>
  ),
}));
vi.mock('../features/cc-agent/sidebar/SessionItem', () => ({ SessionItem: () => null }));
vi.mock('../features/cc-agent/sidebar/SessionCard', () => ({ SessionCard: () => null }));
vi.mock('../features/cc-agent/sidebar/AutomationSessionGroupItem', () => ({
  AutomationSessionGroupItem: () => null,
}));

function props(groupDevice: boolean): ProjectsSectionProps {
  return {
    unclassified: [],
    projects: [],
    allProjectSessions: [],
    dialogues: [],
    allKnownProjects: [],
    allProjectKeysForOrder: [],
    filter: {
      creators: 'all', creatorOptions: [], toggleCreator: vi.fn(), setCreatorsAll: vi.fn(), setCreatorsNone: vi.fn(),
      hideAutomations: false, setHideAutomations: vi.fn(),
      hideTaskCreated: false, setHideTaskCreated: vi.fn(),
      groupBy: 'project',
      groupDialogue: true,
      groupAutomation: false,
      groupPlugin: true,
      groupDevice,
      sortBy: 'recency',
      pinnedSortBy: 'manual',
      setPinnedSortBy: vi.fn(),
      projectOrder: 'activity',
      manualProjectOrder: [],
      projects: 'all',
      status: 'active',
      isFilterActive: false,
      projectsAsSet: null,
      isSessionContentFiltered: false,
      vendor: 'all',
      lastActivity: 'all',
      manualPinnedOrder: [],
      setStatus: vi.fn(),
      toggleProject: vi.fn(),
      ensureProjectIncluded: vi.fn(),
      setProjectsAll: vi.fn(),
      gc: vi.fn(),
      setVendor: vi.fn(),
      toggleVendor: vi.fn(),
      setLastActivity: vi.fn(),
      setGroupBy: vi.fn(),
      setGroupDialogue: vi.fn(),
      setGroupAutomation: vi.fn(),
      setGroupPlugin: vi.fn(),
      setGroupDevice: vi.fn(),
      setSortBy: vi.fn(),
      setProjectOrder: vi.fn(),
      resetContentFilters: vi.fn(),
      setManualProjectOrder: vi.fn(),
      setManualPinnedOrder: vi.fn(),
      promotePin: vi.fn(),
      removePin: vi.fn(),
    },
    collapsed: new Set(),
    isAllCollapsed: false,
    runningSessionIds: new Set(),
    attachedSessionIds: new Set(),
    notifications: new Set(),
    scheduleSessionIndex: new Map(),
    remoteDeviceIndex: new Map([['remote', { name: 'Remote device', online: true }]]),
    onSessionClick: vi.fn(),
    onAction: vi.fn(),
    onRename: vi.fn(),
    onTogglePin: vi.fn(),
    onScheduleAction: vi.fn(),
    onToggleProject: vi.fn(),
    onSettings: vi.fn(),
    onRenameProject: vi.fn(),
    onCollapseAll: vi.fn(),
    onExpandAll: vi.fn(),
    onCreateInProject: vi.fn(),
    onOpenConversationSearch: vi.fn(),
    onOpenInExplorer: vi.fn(),
    onBrowseFiles: vi.fn(),
    onArchiveAll: vi.fn(),
    onSearchDialogues: vi.fn(),
    onArchiveAllDialogues: vi.fn(),
    onCreateDialogue: vi.fn(),
  };
}

beforeEach(() => {
  mockOrderState.selectedMachine = 'all';
  mockOrderState.localSnapshot = {
    authoritative: false,
    available: true,
    manualProjectOrder: [],
    projectOrder: 'activity',
  };
  mockOrderState.localApply.mockClear();
  mockOrderState.remoteOrders = new Map();
  mockOrderState.remoteApply.mockClear();
  mockOrderState.sortableProps = [];
  remoteProjectsStore.clear();
  localStorage.clear();
  localStorage.setItem('sidebar.collapse.projectSessionLimit', '1');
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin' } as unknown as Window['electronAPI'],
  });
});
afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
  localStorage.clear();
});

describe('Online device headers without tasks', () => {
  it('creates on the clicked device without collapsing its section', () => {
    const onCreateProject = vi.fn();
    render(<ProjectsSection {...props(true)} onCreateProject={onCreateProject} />);
    for (const [name, target] of [
      ['ccAgent.sidebar.deviceGroup.local', null],
      ['Remote device', { deviceId: 'remote', deviceName: 'Remote device' }],
    ] as const) {
      const header = screen.getByText(name).closest('button')!;
      const add = within(header.parentElement!).getByRole('button', { name: 'ccAgent.sidebar.newProject' });
      fireEvent.click(add);
      expect(onCreateProject).toHaveBeenLastCalledWith(target);
      expect(header.getAttribute('aria-expanded')).toBe('true');
    }
    expect(onCreateProject).toHaveBeenCalledTimes(2);
  });
  it('distinguishes unnamed device headers and folds only the selected device', () => {
    render(<ProjectsSection {...props(true)} remoteDeviceIndex={new Map([
      ['host-b', { name: 'host-b', online: true }],
      ['host-a', { name: '', online: true }],
    ])} />);
    const first = screen.getByText('another computer (1)').closest('button')!;
    const second = screen.getByText('another computer (2)').closest('button')!;
    fireEvent.click(second);
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(second.getAttribute('aria-expanded')).toBe('false');
  });

  it('renders and folds an empty online device, then removes it when offline', () => {
    const p = { ...props(true), allProjectKeysForOrder: [] };
    const view = render(<ProjectsSection {...p} />);
    const header = screen.getByText('Remote device').closest('button')!;
    expect(header.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    view.rerender(
      <ProjectsSection
        {...p}
        remoteDeviceIndex={new Map([['remote', { name: 'Remote device', online: false }]])}
      />,
    );
    expect(screen.queryByText('Remote device')).toBeNull();
    view.rerender(<ProjectsSection {...p} />);
    expect(screen.getByText('Remote device').closest('button')!.getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  it('does not show device headers when device grouping is disabled', () => {
    render(<ProjectsSection {...props(false)} allProjectKeysForOrder={[]} />);
    expect(screen.queryByText('Remote device')).toBeNull();
  });
});

describe('Device collapse state after remounting', () => {
  const localName = 'ccAgent.sidebar.deviceGroup.local';
  const remoteName = 'Remote device';
  const deviceHeader = (name: string) => screen.getByText(name).closest('button')!;

  it.each([
    { collapsedNames: [localName] },
    { collapsedNames: [remoteName] },
    { collapsedNames: [localName, remoteName] },
  ])(
    'restores individually collapsed devices: $collapsedNames',
    ({ collapsedNames }) => {
      const p = props(true);
      const view = render(<ProjectsSection {...p} />);
      for (const name of [localName, remoteName]) {
        expect(deviceHeader(name).getAttribute('aria-expanded')).toBe('true');
      }
      for (const name of collapsedNames) fireEvent.click(deviceHeader(name));
      view.unmount();

      render(<ProjectsSection {...p} />);
      for (const name of [localName, remoteName]) {
        expect(deviceHeader(name).getAttribute('aria-expanded')).toBe(
          String(!collapsedNames.includes(name)),
        );
      }
    },
  );

  it('remembers bulk collapse and clears it after expanding all', () => {
    const p = props(true);
    let view = render(<ProjectsSection {...p} />);
    fireEvent.click(screen.getByText('ccAgent.sidebar.foldAll.collapseDevices'));
    view.unmount();

    view = render(<ProjectsSection {...p} />);
    for (const name of [localName, remoteName]) {
      expect(deviceHeader(name).getAttribute('aria-expanded')).toBe('false');
    }
    fireEvent.click(screen.getByText('ccAgent.sidebar.foldAll.expandAll'));
    view.unmount();

    render(<ProjectsSection {...p} />);
    for (const name of [localName, remoteName]) {
      expect(deviceHeader(name).getAttribute('aria-expanded')).toBe('true');
    }
  });
});

describe('Offline device header names', () => {
  function cachedProjectProps(): ProjectsSectionProps {
    const p = props(true);
    p.projects = [
      {
        projectKey: 'device:offline:/project',
        displayName: 'Cached project',
        workingDir: '/project',
        scope: 'remote',
        remoteHostId: null,
        deviceLinkDeviceId: 'offline',
        deviceLinkDeviceName: 'Saved computer',
        deviceLinkConnectionStatus: 'disconnected',
        segments: 1,
        sessions: [
          {
            id: 'cached-task',
            title: 'Cached task',
            status: 'active',
            workingDir: '/project',
            deviceLinkDeviceId: 'offline',
            deviceLinkDeviceName: 'Saved computer',
            createdAt: '2026-10-04T00:00:00Z',
            updatedAt: '2026-10-04T00:00:00Z',
          } as Session,
        ],
        latestActivityAt: '2026-10-04T00:00:00Z',
      },
    ];
    p.allProjectKeysForOrder = p.projects.map((project) => project.projectKey);
    return p;
  }

  it('keeps the cached name after disconnecting and uses the current name on reconnect', () => {
    remoteProjectsStore.setDeviceSessions('offline', 'Saved computer', []);
    const p = cachedProjectProps();
    const onlineIndex = new Map(p.remoteDeviceIndex);
    onlineIndex.set('offline', { name: 'Current computer', online: true });
    const view = render(<ProjectsSection {...p} remoteDeviceIndex={onlineIndex} />);
    expect(screen.getByText('Current computer')).toBeTruthy();
    expect(screen.queryByText('Saved computer')).toBeNull();

    act(() => remoteProjectsStore.markDeviceDisconnected('offline'));
    view.rerender(<ProjectsSection {...p} />);
    expect(screen.getByText('Saved computer')).toBeTruthy();
    expect(screen.queryByText('offline')).toBeNull();
    expect(screen.getByText('ccAgent.sidebar.deviceGroup.offline')).toBeTruthy();

    act(() => remoteProjectsStore.renameDevice('offline', 'Renamed computer'));
    expect(screen.getByText('Renamed computer')).toBeTruthy();
    expect(screen.queryByText('Saved computer')).toBeNull();

    view.rerender(<ProjectsSection {...p} remoteDeviceIndex={onlineIndex} />);
    expect(screen.getByText('Current computer')).toBeTruthy();
    expect(screen.queryByText('ccAgent.sidebar.deviceGroup.offline')).toBeNull();
  });

  it('reads the name from a restored offline snapshot on first render', () => {
    remoteProjectsStore.hydrateFromCache([
      {
        deviceId: 'offline',
        deviceName: 'Restored computer',
        sessions: cachedProjectProps().projects[0].sessions,
      },
    ]);
    render(<ProjectsSection {...cachedProjectProps()} />);
    expect(screen.getByText('Restored computer')).toBeTruthy();
    expect(screen.queryByText('offline')).toBeNull();
  });

  it('uses a readable fallback when no device name is known', () => {
    render(<ProjectsSection {...cachedProjectProps()} />);
    expect(screen.getByText('another computer')).toBeTruthy();
  });

  it('does not enable device grouping when only disconnected devices remain', () => {
    remoteProjectsStore.setDeviceSessions('offline', 'Saved computer', []);
    remoteProjectsStore.markDeviceDisconnected('offline');
    render(<ProjectsSection {...cachedProjectProps()} remoteDeviceIndex={new Map()} />);
    expect(screen.getByText('Cached project')).toBeTruthy();
    expect(screen.queryByText('Saved computer')).toBeNull();
    expect(screen.queryByText('ccAgent.sidebar.deviceGroup.local')).toBeNull();
  });
});

describe('Cindy Make sidebar entry', () => {
  it.each([false, true])('hides the label, old tasks and creation entry with device grouping %s when disabled', (groupDevice) => {
    feature.enabled = false;
    render(<ProjectsSection {...makeProps(groupDevice, false)} />);
    expect(screen.queryByText('settings.cindyMake.title')).toBeNull();
    expect(screen.queryByText('Make task')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.cindyMake.create.title' })).toBeNull();
    expect(screen.getByText('Ordinary project')).toBeTruthy();
  });
  function makeProps(groupDevice: boolean, custom: boolean) {
    const p = props(groupDevice);
    const make = {
      id: 'make',
      title: 'Make task',
      source: 'cindy-make',
      status: 'active',
      createdAt: '2026-09-17T00:00:00Z',
      updatedAt: '2026-09-17T00:00:00Z',
    } as Session;
    const ordinary = {
      ...make,
      id: 'ordinary',
      source: undefined,
      title: 'Ordinary draft',
      createdAt: '2026-09-22T00:00:00Z',
      updatedAt: '2026-09-22T00:00:00Z',
    };
    p.unclassified = [ordinary, make];
    p.projects = [
      {
        projectKey: 'local:/ordinary',
        displayName: 'Ordinary project',
        workingDir: '/ordinary',
        scope: 'local',
        remoteHostId: null,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        deviceLinkConnectionStatus: null,
        segments: 1,
        sessions: [ordinary],
        latestActivityAt: ordinary.updatedAt,
      },
    ];
    p.filter.projectOrder = custom ? 'custom' : 'activity';
    p.filter.manualProjectOrder = ['local:/ordinary'];
    return p;
  }

  it.each([false, true])(
    'renders Make before projects and drafts with device grouping %s',
    (groupDevice) => {
      for (const custom of [false, true]) {
        render(<ProjectsSection {...makeProps(groupDevice, custom)} />);
        const make = screen.getByText('settings.cindyMake.title');
        const project = screen.getByText('Ordinary project');
        expect(
          make.compareDocumentPosition(project) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        if (!groupDevice) {
          expect(
            make.compareDocumentPosition(screen.getByText('Ordinary draft')) &
              Node.DOCUMENT_POSITION_FOLLOWING,
          ).toBeTruthy();
        }
        expect(screen.getAllByText('settings.cindyMake.title')).toHaveLength(1);
        cleanup();
      }
    },
  );

  it('opens the settings creation dialog without toggling the group and resets it after cancel', async () => {
    render(<ProjectsSection {...makeProps(false, false)} />);
    const header = screen.getByText('settings.cindyMake.title').closest('[role="button"]')!;
    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('false');
    const create = within(header as HTMLElement).getByRole('button', {
      name: 'settings.cindyMake.create.title',
    });
    fireEvent.click(create);
    const dialog = await screen.findByRole(
      'dialog',
      { name: 'settings.cindyMake.create.title' },
      { timeout: 5000 },
    );
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.change(within(dialog).getByRole('textbox'), {
      target: { value: 'Change the sidebar' },
    });
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'settings.cindyMake.create.cancel' }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(create);
    const reopened = await screen.findByRole('dialog', {}, { timeout: 5000 });
    expect((within(reopened).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it.each([false, true])(
    'does not open a local creation dialog from remote-only Make with device grouping %s',
    (groupDevice) => {
      const p = makeProps(groupDevice, false);
      p.projects = [];
      p.unclassified = p.unclassified
        .filter((session) => session.source === 'cindy-make')
        .map((session) => ({ ...session, deviceLinkDeviceId: 'remote' }));
      render(<ProjectsSection {...p} />);
      expect(screen.getByText('settings.cindyMake.title')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'settings.cindyMake.create.title' })).toBeNull();
    },
  );
});

describe('Manual project order under device grouping and collapsed overflow', () => {
  function makeProject(
    projectKey: string,
    displayName: string,
    updatedAt: string,
    deviceId: string | null = null,
    sessionId = `s-${displayName}`,
  ): ProjectNode {
    const workingDir = projectKey.replace(/^local:|^device:[^:]+:/, '');
    return {
      projectKey,
      displayName,
      workingDir,
      scope: deviceId ? 'remote' : 'local',
      remoteHostId: null,
      deviceLinkDeviceId: deviceId,
      deviceLinkDeviceName: deviceId ? 'Remote device' : null,
      deviceLinkConnectionStatus: deviceId ? 'connected' : null,
      segments: 1,
      sessions: [
        {
          id: sessionId,
          title: `Task ${displayName}`,
          workingDir,
          workspaceKind: 'project',
          status: 'active',
          createdAt: updatedAt,
          updatedAt,
          ...(deviceId ? { deviceLinkDeviceId: deviceId, deviceLinkDeviceName: 'Remote device' } : {}),
        } as Session,
      ],
      latestActivityAt: updatedAt,
    };
  }

  it.each([
    {
      label: 'local host',
      selection: ['local'] as string[],
      deviceId: null as string | null,
      olderKey: 'local:/older',
      newerKey: 'local:/newer',
      setupHost: () => {
        mockOrderState.localSnapshot = {
          authoritative: true,
          available: true,
          projectOrder: 'custom',
          manualProjectOrder: ['local:/older', 'local:/newer'],
        };
      },
    },
    {
      label: 'remote host',
      selection: ['remote'] as string[],
      deviceId: 'remote',
      olderKey: 'device:remote:/older',
      newerKey: 'device:remote:/newer',
      setupHost: () => {
        mockOrderState.remoteOrders = new Map([
          [
            'remote',
            {
              authoritative: true,
              available: true,
              projectOrder: 'custom',
              manualProjectOrder: ['local:/older', 'local:/newer'],
            },
          ],
        ]);
      },
    },
  ])(
    'uses the $label manual project order inside device-grouped sections even when viewer projectOrder is activity',
    ({ selection, deviceId, olderKey, newerKey, setupHost }) => {
      mockOrderState.selectedMachine = selection;
      setupHost();
      const older = makeProject(olderKey, 'OlderProject', '2026-10-01T00:00:00Z', deviceId);
      const newer = makeProject(newerKey, 'NewerProject', '2026-10-02T00:00:00Z', deviceId);
      const p = props(true);
      p.projects = [newer, older];
      p.allKnownProjects = [newer, older];
      p.allProjectKeysForOrder = [newerKey, olderKey];
      p.filter.projectOrder = 'activity';
      p.filter.manualProjectOrder = [];

      render(<ProjectsSection {...p} />);

      const olderEl = screen.getByText('OlderProject');
      const newerEl = screen.getByText('NewerProject');
      expect(
        olderEl.compareDocumentPosition(newerEl) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(mockOrderState.sortableProps.at(-1)?.items.map((item) => item.projectKey)).toEqual([
        olderKey,
        newerKey,
      ]);
    },
  );

  it.each([false, true])(
    'keeps manual project dragging enabled while collapsed (groupDevice=%s) and moves exempt rows without displacing collapsed neighbors',
    (groupDevice) => {
      const projects = Array.from({ length: 22 }, (_, index) => {
        const n = String(index + 1).padStart(2, '0');
        return makeProject(
          `local:/p${n}`,
          `Project${n}`,
          `2026-10-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
          null,
          `s-p${n}`,
        );
      });
      const scopedOrder = projects.map((project) => project.projectKey);
      const filtered = makeProject('local:/filtered', 'FilteredProject', '2026-10-01T00:00:00Z');
      const remote = makeProject(
        'device:remote:/remote', 'RemoteProject', '2026-10-01T00:00:00Z', 'remote',
      );
      const outsideScope = groupDevice ? [filtered, remote] : [filtered];
      const outsideKeys = outsideScope.map((project) => project.projectKey);
      const initialOrder = [scopedOrder[0], ...outsideKeys, ...scopedOrder.slice(1)];
      const p = props(groupDevice);
      p.projects = groupDevice ? [...projects, remote] : projects;
      p.allKnownProjects = [...projects, ...outsideScope];
      p.allProjectKeysForOrder = initialOrder;
      p.filter.projectOrder = 'custom';
      p.filter.manualProjectOrder = initialOrder;
      p.notifications = new Set(['s-p22']);

      render(<ProjectsSection {...p} />);

      expect(screen.getByText('ccAgent.sidebar.showAllSessions')).toBeTruthy();
      const sortable = mockOrderState.sortableProps[0];
      expect(sortable).toBeDefined();
      expect(sortable?.disabled).toBe(false);
      expect(sortable?.items.map((item) => item.projectKey)).toEqual([
        ...scopedOrder.slice(0, 20),
        'local:/p22',
      ]);

      const nextVisible = ['local:/p22', ...scopedOrder.slice(0, 20)];
      act(() => {
        if (sortable?.onReorderMove) {
          sortable.onReorderMove({
            movedId: 'local:/p22',
            oldIndex: 20,
            newIndex: 0,
            newOrderIds: nextVisible,
          });
        } else {
          sortable?.onReorder?.(nextVisible);
        }
      });

      expect(p.filter.setManualProjectOrder).toHaveBeenCalledWith(
        ['local:/p22', ...outsideKeys, ...scopedOrder.slice(0, 21)],
        initialOrder,
      );
    },
  );

  it('persists and reflects a collapsed drag through the local host ledger under device grouping', () => {
    mockOrderState.selectedMachine = ['local'];
    const projects = Array.from({ length: 22 }, (_, index) => {
      const n = String(index + 1).padStart(2, '0');
      return makeProject(
        `local:/p${n}`,
        `Project${n}`,
        `2026-10-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
        null,
        `s-p${n}`,
      );
    });
    const initialOrder = projects.map((project) => project.projectKey);
    mockOrderState.localSnapshot = {
      authoritative: true,
      available: true,
      projectOrder: 'custom',
      manualProjectOrder: initialOrder,
    };

    const p = props(true);
    p.projects = projects;
    p.allKnownProjects = projects;
    p.allProjectKeysForOrder = initialOrder;
    p.filter.projectOrder = 'activity';
    p.filter.manualProjectOrder = [];

    const view = render(<ProjectsSection {...p} />);
    const sortable = mockOrderState.sortableProps.at(-1);
    expect(sortable?.disabled).toBe(false);

    const visibleBefore = initialOrder.slice(0, 20);
    const nextVisible = ['local:/p03', 'local:/p01', 'local:/p02', ...visibleBefore.slice(3)];
    const expectedFull = [...nextVisible, 'local:/p21', 'local:/p22'];

    act(() => {
      sortable?.onReorderMove?.({
        movedId: 'local:/p03',
        oldIndex: 2,
        newIndex: 0,
        newOrderIds: nextVisible,
      });
    });

    expect(mockOrderState.localApply).toHaveBeenCalledWith({
      manualProjectOrder: expectedFull,
      projectOrder: 'custom',
    });

    mockOrderState.localSnapshot = {
      authoritative: true,
      available: true,
      projectOrder: 'custom',
      manualProjectOrder: expectedFull,
    };
    view.rerender(<ProjectsSection {...p} />);

    const p03 = screen.getByText('Project03');
    const p01 = screen.getByText('Project01');
    expect(p03.compareDocumentPosition(p01) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('captures archive holds from displayed per-device order, releases them when a remote host order updates, and writes drags to that host', () => {
    mockOrderState.selectedMachine = 'all';
    mockOrderState.remoteOrders = new Map([
      [
        'remote',
        {
          authoritative: true,
          available: true,
          projectOrder: 'custom',
          manualProjectOrder: ['local:/first', 'local:/second'],
        },
      ],
    ]);
    const localProject = makeProject('local:/local', 'LocalProject', '2026-10-03T00:00:00Z', null, 's-local');
    const first = makeProject('device:remote:/first', 'FirstRemote', '2026-10-01T00:00:00Z', 'remote', 's-first');
    const second = makeProject('device:remote:/second', 'SecondRemote', '2026-10-05T00:00:00Z', 'remote', 's-second');
    const extraSession: Session = {
      ...first.sessions[0],
      id: 's-first-archived',
      title: 'Archive Me',
      updatedAt: '2026-10-04T00:00:00Z',
    };
    const firstWithTwo: ProjectNode = {
      ...first,
      sessions: [extraSession, first.sessions[0]],
      latestActivityAt: '2026-10-04T00:00:00Z',
    };

    const p = props(true);
    p.projects = [localProject, second, firstWithTwo];
    p.allKnownProjects = [localProject, second, firstWithTwo];
    p.allProjectKeysForOrder = [localProject.projectKey, second.projectKey, firstWithTwo.projectKey];
    p.filter.projectOrder = 'activity';
    p.filter.manualProjectOrder = [];
    p.remoteDeviceIndex = new Map([['remote', { name: 'Remote Mac', online: true }]]);
    p.activeSessionId = 's-first';
    p.viewedSessionDeviceId = 'remote';

    const view = render(<ProjectsSection {...p} />);
    const remoteSortable = mockOrderState.sortableProps.find((entry) =>
      entry.items.some((item) => item.projectKey === first.projectKey),
    );
    expect(remoteSortable?.disabled).toBe(false);

    act(() => {
      holdProjectOrderForArchive(sessionRowKey(extraSession));
    });

    const afterArchiveProps: ProjectsSectionProps = {
      ...p,
      projects: [localProject, second, first],
      allKnownProjects: [localProject, second, first],
    };
    view.rerender(<ProjectsSection {...afterArchiveProps} />);

    expect(
      screen.getByText('FirstRemote').compareDocumentPosition(screen.getByText('SecondRemote'))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    act(() => {
      remoteSortable?.onReorder?.([second.projectKey, first.projectKey]);
    });
    expect(mockOrderState.remoteApply).toHaveBeenCalledWith('remote', {
      manualProjectOrder: [second.projectKey, first.projectKey],
      projectOrder: 'custom',
    });

    mockOrderState.remoteOrders = new Map([
      [
        'remote',
        {
          authoritative: true,
          available: true,
          projectOrder: 'custom',
          manualProjectOrder: ['local:/second', 'local:/first'],
        },
      ],
    ]);
    view.rerender(<ProjectsSection {...afterArchiveProps} />);

    const secondEl = screen.getByText('SecondRemote');
    const firstEl = screen.getByText('FirstRemote');
    expect(secondEl.compareDocumentPosition(firstEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([new Map(), null])(
    'excludes synthetic shared-task peers from single-computer scope candidates (remoteDeviceIndex=%o)',
    (remoteDeviceIndex) => {
      mockOrderState.selectedMachine = 'all';
      mockOrderState.localSnapshot = {
        authoritative: true,
        available: true,
        projectOrder: 'custom',
        manualProjectOrder: ['local:/older', 'local:/newer'],
      };
      remoteProjectsStore.setDeviceSessions(sharedTaskHostPeer('share-1', 'host-dev-1'), 'Shared Task Peer', []);

      const older = makeProject('local:/older', 'OlderLocal', '2026-10-01T00:00:00Z', null, 's-older');
      const newer = makeProject('local:/newer', 'NewerLocal', '2026-10-02T00:00:00Z', null, 's-newer');
      const p = props(false);
      p.projects = [newer, older];
      p.allKnownProjects = [newer, older];
      p.allProjectKeysForOrder = [newer.projectKey, older.projectKey];
      p.filter.projectOrder = 'activity';
      p.filter.manualProjectOrder = [];
      p.remoteDeviceIndex = remoteDeviceIndex;

      render(<ProjectsSection {...p} />);

      expect(
        screen.getByText('OlderLocal').compareDocumentPosition(screen.getByText('NewerLocal'))
          & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      const sortable = mockOrderState.sortableProps.at(-1);
      expect(sortable?.disabled).toBe(false);
      act(() => {
        sortable?.onReorder?.([newer.projectKey, older.projectKey]);
      });
      expect(mockOrderState.localApply).toHaveBeenCalledWith({
        manualProjectOrder: [newer.projectKey, older.projectKey],
        projectOrder: 'custom',
      });
      expect(p.filter.setManualProjectOrder).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: 'presence marks the remote host offline',
      onlineInIndex: false,
      markShardDisconnected: false,
    },
    {
      label: 'transport disconnects the remote shard while index retains online',
      onlineInIndex: true,
      markShardDisconnected: true,
    },
  ])(
    'falls back to viewer display and writeback when a previously authoritative remote host is unreachable ($label)',
    ({ onlineInIndex, markShardDisconnected }) => {
      mockOrderState.selectedMachine = 'all';
      mockOrderState.remoteOrders = new Map([
        [
          'remote',
          {
            authoritative: true,
            available: true,
            projectOrder: 'custom',
            manualProjectOrder: ['local:/first', 'local:/second'],
          },
        ],
      ]);
      if (markShardDisconnected) {
        remoteProjectsStore.setDeviceSessions('remote', 'Remote Mac', []);
        remoteProjectsStore.markDeviceDisconnected('remote');
      }

      const localProject = makeProject('local:/home', 'LocalProject', '2026-10-03T00:00:00Z', null, 's-local');
      const first = makeProject('device:remote:/first', 'FirstRemote', '2026-10-01T00:00:00Z', 'remote', 's-first');
      const second = makeProject('device:remote:/second', 'SecondRemote', '2026-10-05T00:00:00Z', 'remote', 's-second');

      const p = props(true);
      p.projects = [localProject, first, second];
      p.allKnownProjects = [localProject, first, second];
      p.allProjectKeysForOrder = [localProject.projectKey, second.projectKey, first.projectKey];
      p.filter.projectOrder = 'custom';
      p.filter.manualProjectOrder = [localProject.projectKey, second.projectKey, first.projectKey];
      p.remoteDeviceIndex = new Map([['remote', { name: 'Remote Mac', online: onlineInIndex }]]);

      render(<ProjectsSection {...p} />);

      expect(
        screen.getByText('SecondRemote').compareDocumentPosition(screen.getByText('FirstRemote'))
          & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      const remoteSortable = mockOrderState.sortableProps.find((entry) =>
        entry.items.some((item) => item.projectKey === first.projectKey),
      );
      expect(remoteSortable?.disabled).toBe(false);
      expect(remoteSortable?.items.map((item) => item.projectKey)).toEqual([
        second.projectKey,
        first.projectKey,
      ]);

      act(() => {
        remoteSortable?.onReorder?.([first.projectKey, second.projectKey]);
      });

      expect(mockOrderState.remoteApply).not.toHaveBeenCalled();
      expect(p.filter.setManualProjectOrder).toHaveBeenCalledWith(
        [localProject.projectKey, first.projectKey, second.projectKey],
        [localProject.projectKey, second.projectKey, first.projectKey],
      );
    },
  );

  it('keeps viewer display and writeback for SSH projects in single-computer All machines and grouped local sections', () => {
    mockOrderState.selectedMachine = 'all';
    mockOrderState.localSnapshot = {
      authoritative: true,
      available: true,
      projectOrder: 'custom',
      manualProjectOrder: ['local:/local-app'],
    };

    const localProject = makeProject('local:/local-app', 'LocalApp', '2026-10-05T00:00:00Z', null, 's-local');
    const sshProject: ProjectNode = {
      ...makeProject('remote:ssh-box:/srv/app', 'SshApp', '2026-10-01T00:00:00Z', null, 's-ssh'),
      workingDir: '/srv/app',
      scope: 'remote',
      remoteHostId: 'ssh-box',
      sessions: [
        {
          ...makeProject('remote:ssh-box:/srv/app', 'SshApp', '2026-10-01T00:00:00Z', null, 's-ssh').sessions[0],
          workingDir: '/srv/app',
          remoteHostId: 'ssh-box',
        } as Session,
      ],
    };

    const singleProps = props(false);
    singleProps.projects = [localProject, sshProject];
    singleProps.allKnownProjects = [localProject, sshProject];
    singleProps.allProjectKeysForOrder = [sshProject.projectKey, localProject.projectKey];
    singleProps.filter.projectOrder = 'custom';
    singleProps.filter.manualProjectOrder = [sshProject.projectKey, localProject.projectKey];
    singleProps.remoteDeviceIndex = new Map();

    const view = render(<ProjectsSection {...singleProps} />);
    expect(
      screen.getByText('SshApp').compareDocumentPosition(screen.getByText('LocalApp'))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const singleSortable = mockOrderState.sortableProps.at(-1);
    expect(singleSortable?.disabled).toBe(false);
    act(() => {
      singleSortable?.onReorder?.([localProject.projectKey, sshProject.projectKey]);
    });
    expect(mockOrderState.localApply).not.toHaveBeenCalled();
    expect(singleProps.filter.setManualProjectOrder).toHaveBeenCalledWith(
      [localProject.projectKey, sshProject.projectKey],
      [sshProject.projectKey, localProject.projectKey],
    );

    mockOrderState.sortableProps = [];
    mockOrderState.remoteOrders = new Map([
      [
        'remote',
        {
          authoritative: true,
          available: true,
          projectOrder: 'custom',
          manualProjectOrder: ['local:/r-first', 'local:/r-second'],
        },
      ],
    ]);
    const remoteFirst = makeProject('device:remote:/r-first', 'RemoteFirst', '2026-10-01T00:00:00Z', 'remote', 's-rf');
    const remoteSecond = makeProject('device:remote:/r-second', 'RemoteSecond', '2026-10-05T00:00:00Z', 'remote', 's-rs');
    const groupedProps = props(true);
    groupedProps.projects = [localProject, sshProject, remoteSecond, remoteFirst];
    groupedProps.allKnownProjects = [localProject, sshProject, remoteSecond, remoteFirst];
    groupedProps.allProjectKeysForOrder = [
      sshProject.projectKey,
      localProject.projectKey,
      remoteSecond.projectKey,
      remoteFirst.projectKey,
    ];
    groupedProps.filter.projectOrder = 'custom';
    groupedProps.filter.manualProjectOrder = [
      sshProject.projectKey,
      localProject.projectKey,
      remoteSecond.projectKey,
      remoteFirst.projectKey,
    ];
    groupedProps.remoteDeviceIndex = new Map([['remote', { name: 'Remote Mac', online: true }]]);

    view.rerender(<ProjectsSection {...groupedProps} />);
    expect(
      screen.getByText('SshApp').compareDocumentPosition(screen.getByText('LocalApp'))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.getByText('RemoteFirst').compareDocumentPosition(screen.getByText('RemoteSecond'))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const localGroupedSortable = mockOrderState.sortableProps.find((entry) =>
      entry.items.some((item) => item.projectKey === sshProject.projectKey),
    );
    const remoteGroupedSortable = mockOrderState.sortableProps.find((entry) =>
      entry.items.some((item) => item.projectKey === remoteFirst.projectKey),
    );
    act(() => {
      localGroupedSortable?.onReorder?.([localProject.projectKey, sshProject.projectKey]);
      remoteGroupedSortable?.onReorder?.([remoteSecond.projectKey, remoteFirst.projectKey]);
    });
    expect(mockOrderState.localApply).not.toHaveBeenCalled();
    expect(groupedProps.filter.setManualProjectOrder).toHaveBeenCalledWith(
      [
        localProject.projectKey,
        sshProject.projectKey,
        remoteSecond.projectKey,
        remoteFirst.projectKey,
      ],
      [
        sshProject.projectKey,
        localProject.projectKey,
        remoteSecond.projectKey,
        remoteFirst.projectKey,
      ],
    );
    expect(mockOrderState.remoteApply).toHaveBeenCalledWith('remote', {
      manualProjectOrder: [remoteSecond.projectKey, remoteFirst.projectKey],
      projectOrder: 'custom',
    });
  });

  it('publishes the rendered Creation-time folder sequence to displayedProjectKeysRef and clears on unmount', () => {
    mockOrderState.selectedMachine = 'all';
    const recencyFirst = makeProject('local:/recency-first', 'RecencyFirst', '2026-10-05T00:00:00Z', null, 's-recency');
    recencyFirst.sessions[0] = {
      ...recencyFirst.sessions[0],
      createdAt: '2026-10-01T00:00:00Z',
    };
    const createdFirst = makeProject('local:/created-first', 'CreatedFirst', '2026-10-03T00:00:00Z', null, 's-created');
    createdFirst.sessions[0] = {
      ...createdFirst.sessions[0],
      createdAt: '2026-10-04T00:00:00Z',
    };

    const displayedProjectKeysRef = { current: [] as readonly string[] };
    const p = props(false);
    p.projects = [recencyFirst, createdFirst];
    p.allKnownProjects = [recencyFirst, createdFirst];
    p.allProjectKeysForOrder = [recencyFirst.projectKey, createdFirst.projectKey];
    p.filter.sortBy = 'created';
    p.filter.projectOrder = 'activity';
    p.remoteDeviceIndex = new Map();

    const view = render(<ProjectsSection {...p} displayedProjectKeysRef={displayedProjectKeysRef} />);
    expect(displayedProjectKeysRef.current).toEqual([
      createdFirst.projectKey,
      recencyFirst.projectKey,
    ]);
    view.unmount();
    expect(displayedProjectKeysRef.current).toEqual([]);
  });

  it('preserves viewer ordering and drag writeback for reachable remote sections containing SSH-backed projects', () => {
    mockOrderState.selectedMachine = 'all';
    mockOrderState.remoteOrders = new Map([
      [
        'remote',
        {
          authoritative: true,
          available: true,
          projectOrder: 'custom',
          manualProjectOrder: ['local:/first', 'local:/srv'],
        },
      ],
    ]);

    const localProject = makeProject('local:/home', 'LocalProject', '2026-10-03T00:00:00Z', null, 's-local');
    const remoteLocal = makeProject('device:remote:/first', 'RemoteLocal', '2026-10-01T00:00:00Z', 'remote', 's-rf');
    const remoteSsh = makeProject('device:remote:/srv', 'RemoteSsh', '2026-10-05T00:00:00Z', 'remote', 's-rs');
    remoteSsh.sessions[0] = {
      ...remoteSsh.sessions[0],
      remoteHostId: 'ssh-box',
    } as Session;

    const p = props(true);
    p.projects = [localProject, remoteLocal, remoteSsh];
    p.allKnownProjects = [localProject, remoteLocal, remoteSsh];
    p.allProjectKeysForOrder = [localProject.projectKey, remoteSsh.projectKey, remoteLocal.projectKey];
    p.filter.projectOrder = 'custom';
    p.filter.manualProjectOrder = [localProject.projectKey, remoteSsh.projectKey, remoteLocal.projectKey];
    p.remoteDeviceIndex = new Map([['remote', { name: 'Remote Mac', online: true }]]);

    render(<ProjectsSection {...p} />);

    expect(
      screen.getByText('RemoteSsh').compareDocumentPosition(screen.getByText('RemoteLocal'))
        & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const remoteSortable = mockOrderState.sortableProps.find((entry) =>
      entry.items.some((item) => item.projectKey === remoteSsh.projectKey),
    );
    expect(remoteSortable?.disabled).toBe(false);
    act(() => {
      remoteSortable?.onReorder?.([remoteLocal.projectKey, remoteSsh.projectKey]);
    });

    expect(mockOrderState.remoteApply).not.toHaveBeenCalled();
    expect(p.filter.setManualProjectOrder).toHaveBeenCalledWith(
      [localProject.projectKey, remoteLocal.projectKey, remoteSsh.projectKey],
      [localProject.projectKey, remoteSsh.projectKey, remoteLocal.projectKey],
    );
  });
});
