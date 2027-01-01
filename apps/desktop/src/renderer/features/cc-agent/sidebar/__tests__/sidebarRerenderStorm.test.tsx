// @vitest-environment jsdom

import { Profiler, type ReactNode } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type { AutomationSessionGroup } from '../../lib/automationSidebarGrouping';
import { SessionAttentionUrgencyProvider } from '../../contexts/SessionAttentionUrgencyContext';

const stats = vi.hoisted(() => ({
  projectHeaders: vi.fn(),
  statusIconRenders: new Map<string, number>(),
  vendorIconRenders: 0,
  moveSubmenuRenders: 0,
  runtimePluginsDialogRenders: 0,
}));

vi.mock('@/hooks/useMinuteClock', () => ({
  useMinuteClock: () => 0,
}));

vi.mock('../SessionStatusIcon', () => ({
  SessionStatusIcon: ({ session }: { session: { id: string } }) => {
    stats.statusIconRenders.set(
      session.id,
      (stats.statusIconRenders.get(session.id) ?? 0) + 1,
    );
    return <span data-testid={`status-icon-${session.id}`} />;
  },
}));

vi.mock('../SessionProjectMoveSubmenu', () => ({
  SessionProjectMoveSubmenu: () => {
    stats.moveSubmenuRenders += 1;
    return <div data-testid="move-submenu" />;
  },
}));

vi.mock('../TaskRuntimePluginsDialog', () => ({
  TaskRuntimePluginsDialog: ({ onDismiss }: { onDismiss: () => void }) => {
    stats.runtimePluginsDialogRenders += 1;
    return (
      <div role="dialog" aria-label="runtime-plugins-dialog">
        <button type="button" onClick={onDismiss}>
          dismiss-runtime-plugins
        </button>
      </div>
    );
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'perf-owner', isAuthenticated: true }),
  useOptionalAuthDeviceId: () => undefined,
}));

vi.mock('@/contexts/PrRefsContext', () => {
  const EMPTY: unknown[] = [];
  const ACTIONS = { registerPrConsumer: vi.fn(() => () => undefined) };
  return {
    usePrRefsForSession: () => EMPTY,
    usePrStatuses: () => ({ statuses: new Map(), fetchStatusesForSession: vi.fn() }),
    usePrActions: () => ACTIONS,
  };
});

vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => {
  const EMPTY: unknown[] = [];
  return {
    useSessionBoundSchedules: () => EMPTY,
    scheduleFocusPath: (id: string) => `/cc-agent/scheduled?focus=${id}`,
  };
});

vi.mock('@/features/scheduler/lib/scheduleSidebarIndexRuns', () => ({
  loadScheduleSidebarIndexRuns: async () => [],
  findLatestSidebarIndexRunForSession: () => undefined,
}));

vi.mock('@/components/sidebar/WorktreeBadge', () => ({
  WorktreeBadge: () => null,
}));

vi.mock('@/contexts/WorktreeContext', () => {
  const reportLiveness = vi.fn();
  const refreshObserved = vi.fn();
  return {
    useWorktreeForSession: () => null,
    useReportWorktreeLiveness: () => reportLiveness,
    useObservedWorktreeForSession: () => null,
    useRefreshObservedWorktree: () => refreshObserved,
  };
});

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/makerChatStore', () => {
  const statuses = new Map();
  return {
    makerChatStore: {
      ensureInitialMessages: vi.fn(),
      getRunningSnapshot: () => statuses,
      subscribeAll: () => () => {},
      hasQueuedInput: () => false,
      hasPendingIssueConfirm: () => false,
    },
  };
});

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => [],
}));

vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  readPluginUiEntries: () => [],
  PluginUiSessionMenuItems: () => null,
}));

vi.mock('../../hooks/useProjectInfo', () => ({
  useProjectInfo: (deviceId: string | null) => {
    stats.projectHeaders(deviceId);
    return undefined;
  },
  useAllProjectInfo: () => ({ local: undefined, remote: new Map() }),
}));

vi.mock('@/components/sidebar/VendorIcon', () => ({
  VendorIcon: () => {
    stats.vendorIconRenders += 1;
    return <span data-testid="vendor-icon" />;
  },
  agentKindToVendor: () => 'cc',
  engineIconKindOf: () => 'cc',
}));

vi.mock('../AutomationTimerIcon', () => ({
  AutomationTimerIcon: () => <span data-testid="automation-timer" />,
}));

import { AutomationSessionGroupItem } from '../AutomationSessionGroupItem';
import { SessionCard } from '../SessionCard';
import { SessionItem } from '../SessionItem';
import { ProjectNode } from '../sections/ProjectNode';
import { createProjectGroupsSelector } from '../../lib/projectGroupsSelector';
import { aggregateSessionLamps } from '../../lib/sessionLampAggregation';

const noop = () => {};

function makeSession(id: string, extra?: Partial<Session>): Session {
  return {
    id,
    title: `Task ${id}`,
    status: 'active',
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    userSendAt: '2026-07-01T00:00:00.000Z',
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workspaceKind: 'project',
    workingDir: '/repo',
    _count: { messages: 2 },
    ...extra,
  } as unknown as Session;
}

function withUrgency(children: ReactNode) {
  return (
    <SessionAttentionUrgencyProvider urgentSessionIds={new Set<string>()}>
      {children}
    </SessionAttentionUrgencyProvider>
  );
}

describe('sidebar rerender storm regressions', () => {
  beforeEach(() => {
    stats.statusIconRenders.clear();
    stats.vendorIconRenders = 0;
    stats.moveSubmenuRenders = 0;
    stats.runtimePluginsDialogRenders = 0;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      sharedTask: {
        host: vi.fn().mockResolvedValue(null),
      },
      localDb: {
        taskTags: {
          list: vi.fn().mockResolvedValue([]),
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.restoreAllMocks();
  });

  it('updates only the affected project header while preserving running, waiting and toggle behavior', () => {
    const select = createProjectGroupsSelector();
    const onToggle = vi.fn();
    const props = {
      onToggle, onSettings: noop, onRenameProject: async () => {}, onSessionClick: noop,
      onAction: noop, onRename: noop, onTogglePin: noop, onScheduleAction: noop,
      onCreateInProject: noop, onOpenConversationSearch: noop, onOpenInExplorer: noop,
      onBrowseFiles: noop, onArchiveAll: noop,
    };
    const other = makeSession('other', { deviceLinkDeviceId: 'B', workingDir: '/other' });
    const local = makeSession('local');
    const tree = (row: Session, running: boolean, waiting: boolean) => {
      const runningSessionIds = new Set(running ? ['local'] : []);
      const notifications = new Set(waiting ? ['local'] : []);
      return select([row, other]).projects.map(project => (
        <ProjectNode key={project.projectKey} project={project} {...props} isCollapsed
          statusFilter="active" hideRemoteMachineLabel parentSectionCollapsed={false}
          runningSessionIds={runningSessionIds} notifications={notifications}
          scheduleSessionIndex={new Map()} attachedSessionIds={new Set()} disableSessionCollapse={false}
          lamp={aggregateSessionLamps(project.sessions, {
            runningSessionIds, notifications, urgentSessionIds: new Set(),
            attentionKinds: new Map([['local', 'awaiting']]),
          })}
        />
      ));
    };
    stats.projectHeaders.mockClear();
    const { container, rerender } = render(<>{tree(local, false, false)}</>);
    expect(stats.projectHeaders).toHaveBeenCalledTimes(2);
    stats.projectHeaders.mockClear();
    rerender(<>{tree(local, false, false)}</>);
    expect(stats.projectHeaders).not.toHaveBeenCalled();
    const changed = { ...local, userSendAt: '2026-09-01T00:00:00Z' };
    rerender(<>{tree(changed, true, false)}</>);
    expect(container.querySelectorAll('.session-status-breathing')).toHaveLength(1);
    rerender(<>{tree(changed, false, true)}</>);
    expect(container.querySelector('.session-status-breathing')).toBeNull();
    expect(container.querySelectorAll('[data-sidebar-right-status="awaiting"]')).toHaveLength(1);
    expect(stats.projectHeaders.mock.calls).toEqual([[null], [null]]);
    fireEvent.click(screen.getByText('other'));
    expect(onToggle).toHaveBeenCalledWith('device:B:/other');
  });

  it('mounts 100 SessionItems with 100 mount commits, 0 post-mount effect updates, and 0 closed menus', () => {
    const sessions = Array.from({ length: 100 }, (_, index) => makeSession(`s-${index}`));
    let mountCommits = 0;
    let updateCommits = 0;
    const onRender = (_id: string, phase: 'mount' | 'update' | 'nested-update') => {
      if (phase === 'mount') mountCommits += 1;
      if (phase === 'update') updateCommits += 1;
    };

    const { container } = render(
      withUrgency(
        <div>
          {sessions.map((session) => (
            <Profiler key={session.id} id={session.id} onRender={onRender}>
              <SessionItem
                session={session}
                isActive={false}
                isRunning={false}
                hasAttentionNotification={false}
                onClick={noop}
                onAction={noop}
                onRename={noop}
                onTogglePin={noop}
                onMoveSession={noop}
                projectOptions={[]}
              />
            </Profiler>
          ))}
        </div>,
      ),
    );

    expect(mountCommits).toBe(100);
    expect(updateCommits).toBe(0);
    expect(mountCommits + updateCommits).toBe(100);
    expect(container.querySelectorAll('[aria-haspopup="menu"]')).toHaveLength(0);
    expect(stats.moveSubmenuRenders).toBe(0);
    const totalRowRenders = sessions.reduce(
      (sum, session) => sum + (stats.statusIconRenders.get(session.id) ?? 0),
      0,
    );
    expect(totalRowRenders).toBe(100);
  });

  it('mounts 100 SessionItems inside ProjectNode and PinnedSection containers with 0 post-mount updates', () => {
    const sessions = Array.from({ length: 100 }, (_, index) => makeSession(`p-${index}`));
    let projectMounts = 0;
    let projectUpdates = 0;
    let pinnedMounts = 0;
    let pinnedUpdates = 0;

    render(
      withUrgency(
        <>
          <div data-sortable-id="proj-1">
            <div data-no-drag="">
              {sessions.slice(0, 50).map((session) => (
                <Profiler
                  key={session.id}
                  id={session.id}
                  onRender={(_id, phase) => {
                    if (phase === 'mount') projectMounts += 1;
                    if (phase === 'update') projectUpdates += 1;
                  }}
                >
                  <SessionItem
                    session={session}
                    isActive={false}
                    isRunning={false}
                    hasAttentionNotification={false}
                    onClick={noop}
                    onAction={noop}
                    onRename={noop}
                    onTogglePin={noop}
                  />
                </Profiler>
              ))}
            </div>
          </div>
          <div data-sortable-native-dnd="true">
            {sessions.slice(50).map((session) => (
              <div key={session.id} data-sortable-id={session.id}>
                <Profiler
                  id={session.id}
                  onRender={(_id, phase) => {
                    if (phase === 'mount') pinnedMounts += 1;
                    if (phase === 'update') pinnedUpdates += 1;
                  }}
                >
                  <SessionItem
                    session={session}
                    isActive={false}
                    isRunning={false}
                    hasAttentionNotification={false}
                    onClick={noop}
                    onAction={noop}
                    onRename={noop}
                    onTogglePin={noop}
                  />
                </Profiler>
              </div>
            ))}
          </div>
        </>,
      ),
    );

    expect(projectMounts).toBe(50);
    expect(projectUpdates).toBe(0);
    expect(pinnedMounts).toBe(50);
    expect(pinnedUpdates).toBe(0);
    const totalRowRenders = sessions.reduce(
      (sum, session) => sum + (stats.statusIconRenders.get(session.id) ?? 0),
      0,
    );
    expect(totalRowRenders).toBe(100);
  });

  it('mounts 100 SessionCards with 100 mount commits, 0 post-mount effect updates, and 0 closed menus', () => {
    const sessions = Array.from({ length: 100 }, (_, index) => makeSession(`c-${index}`));
    let mountCommits = 0;
    let updateCommits = 0;
    const onRender = (_id: string, phase: 'mount' | 'update' | 'nested-update') => {
      if (phase === 'mount') mountCommits += 1;
      if (phase === 'update') updateCommits += 1;
    };

    const { container } = render(
      withUrgency(
        <div>
          {sessions.map((session, index) => (
            <Profiler key={session.id} id={session.id} onRender={onRender}>
              <SessionCard
                session={session}
                variant={index % 2 === 0 ? 'list' : 'card'}
                isActive={false}
                isRunning={false}
                isAttached={false}
                hasAttentionNotification={false}
                isSelected={false}
                onClick={noop}
                onAction={noop}
                onRename={noop}
                onTogglePin={noop}
                onMoveSession={noop}
                projectOptions={[]}
              />
            </Profiler>
          ))}
        </div>,
      ),
    );

    expect(mountCommits).toBe(100);
    expect(updateCommits).toBe(0);
    expect(container.querySelectorAll('[aria-haspopup="menu"]')).toHaveLength(0);
    expect(stats.moveSubmenuRenders).toBe(0);
    const totalCardRenders = sessions.reduce(
      (sum, session) => sum + (stats.statusIconRenders.get(session.id) ?? 0),
      0,
    );
    expect(totalCardRenders).toBe(100);
  });

  it('preserves dedicated split-group drag handles inside fallback sortable containers', () => {
    const itemSession = makeSession('fallback-item');
    const cardSession = makeSession('fallback-card');

    const { container } = render(
      withUrgency(
        <>
          <div data-sortable-id={itemSession.id}>
            <SessionItem
              session={itemSession}
              isActive={false}
              isRunning={false}
              hasAttentionNotification={false}
              onClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
            />
          </div>
          <div data-sortable-id={cardSession.id}>
            <SessionCard
              session={cardSession}
              variant="list"
              isActive={false}
              isRunning={false}
              isAttached={false}
              hasAttentionNotification={false}
              isSelected={false}
              onClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
            />
          </div>
        </>,
      ),
    );

    const itemRow = container.querySelector<HTMLElement>('[data-session-id="fallback-item"]')!;
    const cardRow = container.querySelector<HTMLElement>('[data-session-id="fallback-card"]')!;

    expect(itemRow.draggable).toBe(false);
    expect(itemRow.querySelector('[data-split-group-drag-handle="true"]')).not.toBeNull();
    expect(itemRow.querySelector('[data-no-drag="true"]')).not.toBeNull();
    expect(cardRow.draggable).toBe(false);
    expect(cardRow.querySelector('[data-split-group-drag-handle="true"]')).not.toBeNull();
    expect(cardRow.querySelector('[data-no-drag="true"]')).not.toBeNull();
  });

  it('isolates pointer sweeps across row children from rerendering SessionItem, SessionCard and AutomationSessionGroupItem', () => {
    const itemSession = makeSession('hover-item');
    const cardSession = makeSession('hover-card');
    const runSession = makeSession('hover-run', { source: 'scheduler' });
    const group: AutomationSessionGroup = {
      id: 'schedule:hover-group',
      scheduleId: 'hover-group',
      scheduleStatus: 'paused',
      title: 'Hover Group',
      sessions: [runSession],
      attentionSessionIds: [],
    };

    let itemCommits = 0;
    let cardCommits = 0;
    let groupCommits = 0;

    const { container } = render(
      withUrgency(
        <>
          <Profiler
            id="hover-item"
            onRender={() => {
              itemCommits += 1;
            }}
          >
            <SessionItem
              session={itemSession}
              isActive={false}
              isRunning={false}
              hasAttentionNotification={false}
              onClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
            />
          </Profiler>
          <Profiler
            id="hover-card"
            onRender={() => {
              cardCommits += 1;
            }}
          >
            <SessionCard
              session={cardSession}
              variant="list"
              isActive={false}
              isRunning={false}
              isAttached={false}
              hasAttentionNotification={false}
              isSelected={false}
              onClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
            />
          </Profiler>
          <Profiler
            id="hover-group"
            onRender={() => {
              groupCommits += 1;
            }}
          >
            <AutomationSessionGroupItem
              group={group}
              runningSessionIds={new Set()}
              attachedSessionIds={new Set()}
              notifications={new Set()}
              collapsed
              onCollapsedChange={noop}
              onSessionClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
              onScheduleAction={noop}
            />
          </Profiler>
        </>,
      ),
    );

    const baselineItemIcon = stats.statusIconRenders.get(itemSession.id) ?? 0;
    const baselineCardIcon = stats.statusIconRenders.get(cardSession.id) ?? 0;
    const baselineVendorIcon = stats.vendorIconRenders;
    const baselineItemCommits = itemCommits;
    const baselineCardCommits = cardCommits;
    const baselineGroupCommits = groupCommits;

    const itemRow = container.querySelector<HTMLElement>('[data-session-id="hover-item"]')!;
    const itemIcon = screen.getByTestId('status-icon-hover-item');
    const itemTitle = itemRow.querySelector<HTMLElement>('.sidebar-title-marquee__ellipsis')!;
    const itemAction = within(itemRow).getByRole('button', {
      name: 'ccAgent.sidebar.sessionMenu.moreActions',
    });

    const cardRow = container.querySelector<HTMLElement>('[data-session-id="hover-card"]')!;
    const cardIcon = screen.getByTestId('status-icon-hover-card');
    const cardTitle = cardRow.querySelector<HTMLElement>('.sidebar-title-marquee__ellipsis')!;
    const cardAction = within(cardRow).getByRole('button', {
      name: 'ccAgent.sidebar.sessionMenu.moreActions',
    });

    const groupTitle = screen.getByText('Hover Group');
    const groupRow = groupTitle.closest<HTMLElement>('div.group')!;
    const groupRunBtn = within(groupRow).getByRole('button', {
      name: 'ccAgent.sidebar.automationGroup.menu.runNow',
    });

    fireEvent.pointerOver(itemIcon);
    fireEvent.pointerOver(cardIcon);
    fireEvent.pointerOver(groupTitle);

    const enteredItemCommits = itemCommits;
    const enteredCardCommits = cardCommits;
    const enteredGroupCommits = groupCommits;

    for (let step = 0; step < 20; step += 1) {
      fireEvent.pointerOver(step % 3 === 0 ? itemIcon : step % 3 === 1 ? itemTitle : itemRow);
      fireEvent.pointerOver(step % 3 === 0 ? cardIcon : step % 3 === 1 ? cardTitle : cardRow);
      fireEvent.pointerOver(step % 2 === 0 ? groupTitle : groupRow);
    }

    expect(itemCommits - enteredItemCommits).toBe(0);
    expect(cardCommits - enteredCardCommits).toBe(0);
    expect(groupCommits - enteredGroupCommits).toBe(0);
    expect(itemCommits - baselineItemCommits).toBeLessThanOrEqual(2);
    expect(cardCommits - baselineCardCommits).toBeLessThanOrEqual(2);

    for (let pass = 0; pass < 5; pass += 1) {
      fireEvent.pointerOver(itemAction);
      fireEvent.pointerOver(itemTitle);
      fireEvent.pointerLeave(itemRow);

      fireEvent.pointerOver(cardAction);
      fireEvent.pointerOver(cardTitle);
      fireEvent.pointerLeave(cardRow);

      fireEvent.pointerOver(groupRunBtn);
      fireEvent.pointerOver(groupTitle);
      fireEvent.pointerLeave(groupRow);
    }

    expect(stats.statusIconRenders.get(itemSession.id)).toBe(baselineItemIcon);
    expect(stats.statusIconRenders.get(cardSession.id)).toBe(baselineCardIcon);
    expect(stats.vendorIconRenders).toBe(baselineVendorIcon);
  });

  it('preserves row tooltip open on row body hover, suppression on inline actions, and close on leave', async () => {
    const session = makeSession('tip-session', {
      source: 'plugin-page',
      pluginPageHoverText: 'Plugin page hover detail',
    } as Partial<Session>);

    const { container } = render(
      withUrgency(
        <SessionItem
          session={session}
          isActive={false}
          isRunning={false}
          hasAttentionNotification={false}
          onClick={noop}
          onAction={noop}
          onRename={noop}
          onTogglePin={noop}
        />,
      ),
    );

    const row = container.querySelector<HTMLElement>('[data-session-id="tip-session"]')!;
    const title = row.querySelector<HTMLElement>('.sidebar-title-marquee__ellipsis')!;
    const actionBtn = within(row).getByRole('button', {
      name: 'ccAgent.sidebar.sessionMenu.moreActions',
    });

    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.pointerOver(title);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Plugin page hover detail');

    fireEvent.pointerOver(actionBtn);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.pointerOver(title);
    expect((await screen.findByRole('tooltip')).textContent).toContain('Plugin page hover detail');

    fireEvent.pointerLeave(row);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it.each(['item', 'card'] as const)(
    'lazy-mounts context menu on %s, closes on Escape, and preserves returnFocus after dialog dismissal',
    async (kind) => {
      const session = makeSession(`menu-${kind}`, { runtimePluginsSelected: true });
      const rafCallbacks: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });

      const { container } = render(
        withUrgency(
          kind === 'item' ? (
            <SessionItem
              session={session}
              isActive={false}
              isRunning={false}
              hasAttentionNotification={false}
              onClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
              onMoveSession={noop}
              projectOptions={[]}
            />
          ) : (
            <SessionCard
              session={session}
              variant="list"
              isActive={false}
              isRunning={false}
              isAttached={false}
              hasAttentionNotification={false}
              isSelected={false}
              onClick={noop}
              onAction={noop}
              onRename={noop}
              onTogglePin={noop}
              onMoveSession={noop}
              projectOptions={[]}
            />
          ),
        ),
      );

      const row = container.querySelector<HTMLElement>(`[data-session-id="menu-${kind}"]`)!;
      expect(container.querySelector('[aria-haspopup="menu"]')).toBeNull();
      expect(screen.queryByRole('menu')).toBeNull();

      await act(async () => {
        fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
      });
      const menu = screen.getByRole('menu');
      expect(menu).toBeTruthy();
      expect(container.querySelector('[aria-haspopup="menu"]')).not.toBeNull();

      await act(async () => {
        fireEvent.keyDown(menu, { key: 'Escape' });
      });
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

      await act(async () => {
        fireEvent.contextMenu(row, { clientX: 40, clientY: 60 });
      });
      const reopenedMenu = screen.getByRole('menu');
      await act(async () => {
        fireEvent.click(within(reopenedMenu).getByRole('menuitem', { name: 'runtimePlugins.title' }));
      });

      const dialog = await screen.findByRole('dialog', { name: 'runtime-plugins-dialog' });
      expect(dialog).toBeTruthy();
      expect(screen.queryByRole('menu')).toBeNull();

      await act(async () => {
        fireEvent.click(within(dialog).getByRole('button', { name: 'dismiss-runtime-plugins' }));
      });
      expect(screen.queryByRole('dialog')).toBeNull();
      act(() => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });
      expect(document.activeElement).toBe(row);
    },
  );
});
