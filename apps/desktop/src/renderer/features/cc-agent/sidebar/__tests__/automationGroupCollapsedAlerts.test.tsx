// @vitest-environment jsdom

import { createElement, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type {
  AutomationScheduleAction,
  AutomationSessionGroup,
} from '../../lib/automationSidebarGrouping';
import { addSessionAttention, clearSessionAttention } from '@/lib/sessionAttentionStore';
import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key),
  }),
  initReactI18next: { type: '3rdParty' as const, init: () => {} },
}));

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));

vi.mock('../SessionItem', () => ({
  SessionItem: ({
    session,
    onClick,
  }: {
    session: { id: string };
    onClick?: (id: string, modifiers?: Record<string, unknown>) => void;
  }) =>
    createElement('div', {
      'data-child-run': session.id,
      onClick: (event: MouseEvent) =>
        onClick?.(session.id, {
          shiftKey: event.shiftKey,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          button: event.button,
        }),
    }),
  hasSessionSelectionModifier: () => false,
}));

vi.mock('../SessionCard', () => ({
  SessionCard: ({ session }: { session: { id: string } }) =>
    createElement('div', { 'data-child-run': session.id }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ open, children }: { open?: boolean; children: React.ReactNode }) =>
    open ? children : null,
  DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: React.ReactNode }) => children,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) =>
    createElement(
      'button',
      {
        role: 'menuitem',
        onClick: onSelect,
        disabled,
        ...(disabled ? { 'data-disabled': '' } : {}),
      },
      children,
    ),
  DropdownMenuSeparator: () => null,
}));

vi.mock('@/components/sidebar/VendorIcon', () => ({
  VendorIcon: () => null,
  agentKindToVendor: () => 'cc',
}));

vi.mock('../AutomationTimerIcon', () => ({
  AutomationTimerIcon: () => null,
}));

vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivity: () => undefined,
}));

vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  scheduleFocusPath: (id: string, deviceId?: string | null) =>
    deviceId
      ? `/cc-agent/scheduled?device=${encodeURIComponent(deviceId)}&focus=${encodeURIComponent(id)}`
      : `/cc-agent/scheduled?focus=${encodeURIComponent(id)}`,
  scheduleDevicePath: (deviceId: string) =>
    `/cc-agent/scheduled?device=${encodeURIComponent(deviceId)}`,
}));

import { AutomationSessionGroupItem } from '../AutomationSessionGroupItem';
import { SessionAttentionUrgencyProvider } from '../../contexts/SessionAttentionUrgencyContext';

function makeRun(index: number): Session {
  const iso = new Date(Date.parse('2026-08-21T12:00:00.000Z') - index * 3_600_000).toISOString();
  return {
    id: `run-${index}`,
    title: `[Schedule] 巡检 ${index}`,
    status: 'active',
    source: 'scheduler',
    createdAt: iso,
    updatedAt: iso,
    userSendAt: iso,
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workspaceKind: 'project',
    workingDir: '/repo',
    _count: { messages: 5 },
  } as unknown as Session;
}

const RUNS = [makeRun(0), makeRun(1), makeRun(2), makeRun(3)];
const MANY_RUNS = Array.from({ length: 8 }, (_, index) => makeRun(index));
const ALL_IDS = MANY_RUNS.map((run) => run.id);
const noop = () => {};

function GroupHarness({
  sessions,
  notifications,
  urgentSessionIds,
  initialCollapsed,
  runningSessionIds = [],
  activeSessionId,
  selectedSessionIds,
  onSessionClick = noop,
  onScheduleAction = noop,
  deviceLinkDeviceId,
  scheduleId = 'sched-1',
}: {
  sessions: Session[];
  notifications: string[];
  urgentSessionIds: ReadonlySet<string>;
  initialCollapsed: boolean;
  runningSessionIds?: string[];
  activeSessionId?: string;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick?: (sessionId: string, modifiers?: unknown) => void;
  onScheduleAction?: (group: AutomationSessionGroup, action: AutomationScheduleAction) => void;
  deviceLinkDeviceId?: string;
  scheduleId?: string | null;
}) {
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  return createElement(SessionAttentionUrgencyProvider, {
    urgentSessionIds,
    children: createElement(AutomationSessionGroupItem, {
      group: {
        id: 'schedule:sched-1',
        scheduleId: scheduleId ?? undefined,
        scheduleStatus: 'active',
        deviceLinkDeviceId,
        title: '产品决策巡检',
        sessions,
        attentionSessionIds: notifications,
      },
      activeSessionId,
      runningSessionIds: new Set(runningSessionIds),
      attachedSessionIds: new Set<string>(),
      notifications: new Set(notifications),
      selectedSessionIds,
      collapsed,
      onCollapsedChange: setCollapsed,
      onSessionClick,
      onAction: noop,
      onRename: noop,
      onTogglePin: noop,
      onScheduleAction,
    }),
  });
}

function renderGroup({
  sessions = RUNS,
  notifications = [],
  urgentSessionIds = new Set<string>(),
  collapsed = true,
  runningSessionIds,
  activeSessionId,
  selectedSessionIds,
  onSessionClick,
}: {
  sessions?: Session[];
  notifications?: string[];
  urgentSessionIds?: ReadonlySet<string>;
  collapsed?: boolean;
  runningSessionIds?: string[];
  activeSessionId?: string;
  selectedSessionIds?: ReadonlySet<string>;
  onSessionClick?: (sessionId: string, modifiers?: unknown) => void;
} = {}) {
  return render(
    createElement(GroupHarness, {
      sessions,
      notifications,
      urgentSessionIds,
      initialCollapsed: collapsed,
      runningSessionIds,
      activeSessionId,
      selectedSessionIds,
      onSessionClick,
    }),
  );
}

function openGroupMenu() {
  fireEvent.contextMenu(screen.getByText('产品决策巡检'));
}

const childRunIds = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[data-child-run]')].map(
    (node) => node.getAttribute('data-child-run') ?? '',
  );

afterEach(() => {
  cleanup();
  clearRemoteSessionActivity();
  for (const id of ALL_IDS) clearSessionAttention(id, { intent: 'explicit' });
});

beforeEach(() => {
  navigate.mockClear();
  for (const id of ALL_IDS) clearSessionAttention(id, { intent: 'explicit' });
});

it('opens the remote device automation settings from its group header', () => {
  render(createElement(GroupHarness, {
    sessions: [makeRun(0)],
    notifications: [],
    urgentSessionIds: new Set<string>(),
    initialCollapsed: true,
    deviceLinkDeviceId: 'studio',
  }));
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.scheduleBinding.viewTask' }));
  expect(navigate).toHaveBeenCalledWith('/cc-agent/scheduled?device=studio&focus=sched-1');
});

describe('AutomationSessionGroupItem — 收起态的未处理告警', () => {
  it.each(['local', 'remote', 'archived'] as const)(
    'offers bulk archive only for active local groups (%s)',
    (kind) => {
      const onScheduleAction = vi.fn();
      const sessions = RUNS.slice(0, 2).map((run) => ({
        ...run,
        status: kind === 'archived' ? ('archived' as const) : ('active' as const),
      }));
      const { container } = render(
        createElement(GroupHarness, {
          sessions,
          notifications: [],
          urgentSessionIds: new Set<string>(),
          initialCollapsed: true,
          onScheduleAction,
          deviceLinkDeviceId: kind === 'remote' ? 'other-computer' : undefined,
        }),
      );
      expect(childRunIds(container)).toEqual([]);
      openGroupMenu();
      const menuItem = screen.queryByRole('menuitem', {
        name: 'ccAgent.sidebar.projectAction.archivedAll',
      });
      if (kind === 'remote') {
        expect(menuItem).toBeNull();
      } else {
        expect(menuItem).not.toBeNull();
        fireEvent.click(menuItem!);
        if (kind === 'archived') expect(onScheduleAction).not.toHaveBeenCalled();
        else
          expect(onScheduleAction).toHaveBeenCalledWith(
            expect.objectContaining({ sessions }),
            'archive-all',
          );
      }
    },
  );

  function renderOrphanGroup(sessions: Session[], onScheduleAction = vi.fn()) {
    const { container } = render(
      createElement(GroupHarness, {
        sessions,
        notifications: [],
        urgentSessionIds: new Set<string>(),
        initialCollapsed: true,
        onScheduleAction,
        scheduleId: null,
      }),
    );
    return { container, onScheduleAction };
  }

  it('keeps the bulk archive entry for runs of a deleted automation', () => {
    const sessions = RUNS.slice(0, 2);
    const { container, onScheduleAction } = renderOrphanGroup(sessions);
    expect(childRunIds(container)).toEqual([]);
    expect(
      screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.projectAction.archivedAll' }),
    ).toBeNull();
    openGroupMenu();
    const menuItem = screen.getByRole('menuitem', {
      name: 'ccAgent.sidebar.projectAction.archivedAll',
    });
    expect(menuItem.hasAttribute('data-disabled')).toBe(false);
    fireEvent.click(menuItem);
    expect(onScheduleAction).toHaveBeenCalledWith(
      expect.objectContaining({ sessions }),
      'archive-all',
    );
  });

  it('does not offer to delete an automation that is already gone', () => {
    renderOrphanGroup(RUNS.slice(0, 2));
    openGroupMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.automationGroup.menu.delete' }),
    ).toBeNull();
  });

  it('offers no bulk archive entry once an orphan group has nothing active', () => {
    const sessions = RUNS.slice(0, 2).map((run) => ({ ...run, status: 'archived' as const }));
    const { onScheduleAction } = renderOrphanGroup(sessions);
    openGroupMenu();
    expect(
      screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.projectAction.archivedAll' }),
    ).toBeNull();
    expect(onScheduleAction).not.toHaveBeenCalled();
  });

  it('still offers delete for a group whose automation exists', () => {
    render(
      createElement(GroupHarness, {
        sessions: RUNS.slice(0, 2),
        notifications: [],
        urgentSessionIds: new Set<string>(),
        initialCollapsed: true,
      }),
    );
    openGroupMenu();
    expect(
      screen.getByRole('menuitem', { name: 'ccAgent.sidebar.automationGroup.menu.delete' }),
    ).not.toBeNull();
  });

  it('无告警时收起就是收起:组头不点状态、不渲染子行', () => {
    const { container } = renderGroup();
    expect(childRunIds(container)).toEqual([]);
    expect(screen.queryByLabelText('Failed — click to view')).toBeNull();
  });

  it('组内旧运行留下告警时由红色组头代表,不重复成行', () => {
    addSessionAttention('run-2', 'error');
    const { container } = renderGroup({ notifications: ['run-2'] });

    expect(screen.getByLabelText('Failed — click to view')).toBeTruthy();
    expect(childRunIds(container)).toEqual([]);
  });

  it('定时任务失败未读(attention kind 缺失)同样算告警,不被涂成完成绿', () => {
    const { container } = renderGroup({
      notifications: ['run-3'],
      urgentSessionIds: new Set(['run-3']),
    });

    expect(screen.getByLabelText('Failed — click to view')).toBeTruthy();
    expect(screen.queryByLabelText('Completed — click to view')).toBeNull();
    expect(childRunIds(container)).toEqual([]);
  });

  it('完成未读时组头补绿点且运行单独成行', () => {
    addSessionAttention('run-2', 'done');
    const { container } = renderGroup({ notifications: ['run-2'] });

    expect(screen.getByLabelText('Completed — click to view')).toBeTruthy();
    expect(screen.queryByLabelText('Failed — click to view')).toBeNull();
    expect(childRunIds(container)).toEqual(['run-2']);
  });

  it.each(['local', 'remote'] as const)('所有完成未读可见,已读或静默成功隐藏 (%s)', (kind) => {
    const sessions = MANY_RUNS.map((run) => ({
      ...run,
      deviceLinkDeviceId: kind === 'remote' ? 'remote' : undefined,
    }));
    const unreadIds = ALL_IDS.slice(1, 7);
    if (kind === 'remote') {
      for (const session of sessions)
        applyRemoteSessionActivity('remote', {
          sessionId: session.id,
          phase: 'completed',
          attention: unreadIds.includes(session.id),
          compactDetail: '',
        });
    }
    const { container, rerender } = renderGroup({ sessions, notifications: unreadIds });
    expect(childRunIds(container)).toEqual(unreadIds);
    if (kind === 'remote')
      act(() => {
        for (const id of unreadIds)
          applyRemoteSessionActivity('remote', {
            sessionId: id,
            phase: 'completed',
            attention: false,
            compactDetail: '',
          });
      });
    rerender(
      createElement(GroupHarness, {
        sessions,
        notifications: [],
        urgentSessionIds: new Set<string>(),
        initialCollapsed: true,
      }),
    );
    expect(childRunIds(container)).toEqual([]);
  });

  it('收起且整组是红时,点组头打开告警那条而不是最新一条', () => {
    const onSessionClick = vi.fn();
    renderGroup({
      urgentSessionIds: new Set(['run-3']),
      onSessionClick,
    });

    fireEvent.click(screen.getByText('产品决策巡检'));
    expect(onSessionClick).toHaveBeenCalledWith(
      'run-3',
      expect.objectContaining({ shiftKey: false, metaKey: false, ctrlKey: false, button: 0 }),
    );
    expect(onSessionClick).not.toHaveBeenCalledWith('run-0', expect.anything());

    fireEvent.click(screen.getByText('产品决策巡检'), { metaKey: true });
    expect(onSessionClick).toHaveBeenLastCalledWith(
      'run-3',
      expect.objectContaining({ metaKey: true }),
    );
  });

  it('多选期间普通点击组头或子行会透传点击参数且不冻结展开布局', () => {
    const onSessionClick = vi.fn();
    const selected = new Set(['run-1']);
    const { container, rerender } = renderGroup({
      sessions: MANY_RUNS,
      notifications: ['run-7'],
      collapsed: false,
      selectedSessionIds: selected,
      onSessionClick,
    });
    expect(childRunIds(container)).toEqual(['run-0', 'run-1', 'run-2', 'run-3', 'run-4', 'run-7']);

    fireEvent.click(screen.getByText('产品决策巡检'));
    expect(onSessionClick).toHaveBeenLastCalledWith(
      'run-0',
      expect.objectContaining({ shiftKey: false, metaKey: false, ctrlKey: false, button: 0 }),
    );
    fireEvent.click(container.querySelector('[data-child-run="run-2"]')!);
    expect(onSessionClick).toHaveBeenLastCalledWith(
      'run-2',
      expect.objectContaining({ shiftKey: false, metaKey: false, ctrlKey: false, button: 0 }),
    );

    rerender(
      createElement(GroupHarness, {
        sessions: MANY_RUNS,
        notifications: [],
        urgentSessionIds: new Set<string>(),
        initialCollapsed: false,
        selectedSessionIds: selected,
        onSessionClick,
      }),
    );
    expect(childRunIds(container)).toEqual(['run-0', 'run-1', 'run-2', 'run-3', 'run-4']);
  });

  it.each([true, false])('组头任务展开时有子行,折叠时不重复 (未读=%s)', (unread) => {
    const onSessionClick = vi.fn();
    const { container } = renderGroup({
      sessions: MANY_RUNS, notifications: unread ? ['run-0', 'run-7'] : ['run-7'], onSessionClick,
    });
    expect(childRunIds(container)).toEqual(['run-7']);
    fireEvent.click(screen.getByText('产品决策巡检'));
    expect(onSessionClick).toHaveBeenLastCalledWith(
      'run-0',
      expect.objectContaining({ shiftKey: false, metaKey: false, ctrlKey: false, button: 0 }),
    );
    fireEvent.click(screen.getByLabelText('ccAgent.sidebar.automationGroup.expand'));
    expect(childRunIds(container)).toEqual(['run-0', 'run-1', 'run-2', 'run-3', 'run-4', 'run-7']);
    fireEvent.click(screen.getByText('产品决策巡检'));
    expect(childRunIds(container)).toContain('run-0');
    fireEvent.click(screen.getByText(/ccAgent\.sidebar\.showAllSessions/));
    expect(childRunIds(container)).toEqual(ALL_IDS);
    fireEvent.click(screen.getByLabelText('ccAgent.sidebar.automationGroup.collapse'));
    expect(childRunIds(container)).toEqual(['run-7']);
  });

  it('等待回复的旧运行单独成行,组头仍代表最新运行', () => {
    addSessionAttention('run-2', 'awaiting');
    const { container, rerender } = renderGroup({ notifications: ['run-2'] });

    expect(screen.queryByLabelText('Failed — click to view')).toBeNull();
    expect(screen.queryByLabelText('Awaiting your input')).toBeNull();
    expect(childRunIds(container)).toEqual(['run-2']);
    act(() => clearSessionAttention('run-2', { intent: 'explicit' }));
    rerender(
      createElement(GroupHarness, {
        sessions: RUNS,
        notifications: [],
        urgentSessionIds: new Set<string>(),
        initialCollapsed: true,
      }),
    );
    expect(childRunIds(container)).toEqual([]);
  });

  it('远程旧运行等待回复时也成行,远程运行态压过本地残留的待回复', () => {
    const sessions = RUNS.map((run) => ({ ...run, deviceLinkDeviceId: 'remote' }));
    addSessionAttention('run-2', 'awaiting');
    applyRemoteSessionActivity('remote', {
      sessionId: 'run-2',
      phase: 'needs-interaction',
      attention: true,
      compactDetail: '',
    });
    const { container, rerender } = renderGroup({ sessions });
    expect(childRunIds(container)).toEqual(['run-2']);
    expect(screen.queryByLabelText('Awaiting your input')).toBeNull();
    act(() =>
      applyRemoteSessionActivity('remote', {
        sessionId: 'run-2',
        phase: 'running',
        attention: false,
        compactDetail: '',
      }),
    );
    rerender(
      createElement(GroupHarness, {
        sessions,
        notifications: ['run-2'],
        urgentSessionIds: new Set<string>(),
        initialCollapsed: true,
      }),
    );
    expect(childRunIds(container)).toEqual([]);
  });

  it('收起态显示全部待处理运行,展开后仍按普通历史上限折叠', () => {
    const staleRuns = Array.from({ length: 8 }, (_, index) => {
      const iso = new Date(
        Date.parse('2026-08-10T12:00:00.000Z') - index * 3_600_000,
      ).toISOString();
      return { ...makeRun(index), createdAt: iso, updatedAt: iso, userSendAt: iso };
    });
    const alerts = staleRuns.slice(2).map((run) => run.id);
    const { container } = renderGroup({
      sessions: staleRuns,
      urgentSessionIds: new Set(alerts),
    });

    expect(childRunIds(container)).toEqual(alerts.slice(1));

    fireEvent.click(screen.getByLabelText('ccAgent.sidebar.automationGroup.expand'));
    const expandedIds = childRunIds(container);
    expect(expandedIds).toEqual(['run-0', 'run-1', 'run-2', 'run-3', 'run-4']);
    expect(expandedIds).not.toContain('run-7');
  });

  it('运行中或未读时加粗自动化分组标题，已读空闲后恢复常态', () => {
    const runningView = renderGroup({ runningSessionIds: ['run-0'] });
    expect(screen.getByText('产品决策巡检').className).toContain('font-semibold');
    runningView.unmount();

    const runningActiveView = renderGroup({
      runningSessionIds: ['run-0'],
      activeSessionId: 'run-0',
    });
    expect(screen.getByText('产品决策巡检').className).toContain('font-semibold');
    runningActiveView.unmount();

    const unreadDoneView = renderGroup({ notifications: ['run-0'] });
    expect(screen.getByText('产品决策巡检').className).toContain('font-semibold');
    unreadDoneView.unmount();

    const readIdleView = renderGroup({ activeSessionId: 'run-0' });
    expect(screen.getByText('产品决策巡检').className).not.toContain('font-semibold');
    readIdleView.unmount();
  });
});
