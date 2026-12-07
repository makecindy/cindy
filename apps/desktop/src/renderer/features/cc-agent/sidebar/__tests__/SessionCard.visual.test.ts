// @vitest-environment jsdom

import { createElement, type ReactElement, type ReactNode } from 'react';
import { createInstance } from 'i18next';
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render as renderDom,
  screen,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { cindyMakeState } from '@/lib/cindyMakeState';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';

import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  queueOfflineInboxComplete,
  queueOfflineSessionArchive,
  resetOfflineInboxIntents,
} from '@/features/device-link/offlineInboxIntentsStore';

import { TASK_INFO_KEY, type TaskInfoField } from '../../hooks/helpers/sidebarFilterCore';
import { SessionCard } from '../SessionCard';
import type { Session } from '@/lib/ccAgent.types';
import { SessionItem } from '../SessionItem';
import { useMarkActiveTaskUnpinned } from '../../lib/scrollIntoNearestView';
import { sessionCardVisualCases } from '../__fixtures__/sessionCardVisualCases';
import { SPLIT_GROUP_SESSION_MIME } from '../../splitGroupDnd';
import { sharedTaskHostPeer } from '@cindy/device-link';

import { Tooltip } from '@/components/ui/tooltip';

function render(element: ReactElement) {
  return renderDom(element, { wrapper: Tooltip.Provider });
}

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  dropdownMenuOpen: false,
  boundSchedulesBySession: new Map<string, readonly unknown[]>(),
  worktreeSessionIds: new Set<string>(),
  runningDetailBySession: new Map<string, string>(),
  pendingPluginSetupSessionIds: new Set<string>(),
  attentionKindBySession: new Map<string, 'done' | 'awaiting' | 'error'>(),
  ensureInitialMessages: vi.fn(),
  translate: undefined as ((key: string, options?: Record<string, unknown>) => string) | undefined,
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner' }) }));

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: () => {},
  },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (mocks.translate) return mocks.translate(key, options);
      const count = Number(options?.count ?? 0);
      const dict: Record<string, string> = {
        'ccAgent.time.relative.now': '刚刚',
        'ccAgent.time.relative.minute': `${count} 分`,
        'ccAgent.time.relative.hour': `${count} 时`,
        'ccAgent.time.relative.day': `${count} 天`,
        'ccAgent.time.relative.week': `${count} 周`,
        'ccAgent.time.relative.month': `${count} 月`,
        'ccAgent.time.relative.year': `${count} 年`,
        'ccAgent.sidebar.automationGenerated': '由自动化创建',
        'ccAgent.sidebar.scheduleBinding.viewTask': '查看自动化任务',
        'ccAgent.sidebar.scheduleBinding.label': '绑定自动化任务',
        'ccAgent.sidebar.scheduleBinding.tooltipName': `任务:${String(options?.name ?? '')}`,
        'ccAgent.sidebar.scheduleBinding.tooltipFrequency': `频率:${String(options?.frequency ?? '')}`,
        'ccAgent.sidebar.scheduleBinding.pausedSuffix': '已暂停',
        'scheduler.detail.manualTrigger': '手动触发',
        'ccAgent.sidebar.card.awaitingPermission': '等待授权',
        'ccAgent.sidebar.card.awaitingPlan': '等待确认计划',
        'ccAgent.sidebar.card.awaitingQuestion': '等待回复',
        'ccAgent.sidebar.card.awaitingPluginSetup': '等待插件设置',
        'ccAgent.sidebar.sessionMenu.rename': '重命名',
        'ccAgent.sidebar.sessionMenu.unarchive': '取消归档',
        'ccAgent.sidebar.sessionMenu.delete': '删除',
        'ccAgent.sidebar.sessionMenu.unpin': '取消置顶',
        'ccAgent.sidebar.sessionMenu.pin': '置顶',
        'ccAgent.sidebar.sessionMenu.openInNewWindow': '新窗口打开',
        'ccAgent.sidebar.sessionMenu.archived': '归档',
        'ccAgent.sidebar.sessionMenu.copySessionLink': '复制任务链接',
      };
      return dict[key] ?? key;
    },
  }),
}));

vi.mock('@/components/ui/tooltip', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/ui/tooltip')>(),
  Tip: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children, open }: { children: ReactNode; open?: boolean }) => {
    mocks.dropdownMenuOpen = Boolean(open);
    return children;
  },
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => children,
  DropdownMenuContent: ({ children }: { children: ReactNode }) =>
    mocks.dropdownMenuOpen ? createElement('div', { role: 'menu' }, children) : null,
  DropdownMenuItem: ({ children, disabled, onSelect }: { children: ReactNode; disabled?: boolean; onSelect?: () => void }) =>
    createElement('div', { role: 'menuitem', 'aria-disabled': disabled || undefined, onClick: disabled ? undefined : onSelect }, children),
  DropdownMenuSeparator: () => null,
  DropdownMenuShortcut: ({ children }: { children: ReactNode }) =>
    createElement('span', { 'aria-hidden': true }, children),
  DropdownMenuSub: ({ children }: { children: ReactNode }) => children,
  DropdownMenuSubContent: () => null,
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('@/components/sidebar/WorktreeBadge', () => ({
  WorktreeBadge: ({ sessionId }: { sessionId: string }) =>
    mocks.worktreeSessionIds.has(sessionId)
      ? createElement('span', { 'data-testid': 'worktree-badge' }, 'WT')
      : null,
}));

vi.mock('@/lib/worktreeRemovalWarning', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/worktreeRemovalWarning')>(),
  prefetchDirtyWorktreeForRemoval: vi.fn(),
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => [],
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

vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivity: (sessionId: string) => {
    const compactDetail = mocks.runningDetailBySession.get(sessionId);
    return compactDetail ? { phase: 'running', compactDetail } : null;
  },
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    ensureInitialMessages: mocks.ensureInitialMessages,
    subscribeAll: () => () => {},
    hasQueuedInput: () => false,
    hasPendingIssueConfirm: () => false,
    getRunningSnapshot: () =>
      new Map(
        [...mocks.pendingPluginSetupSessionIds].map((sessionId) => [
          sessionId,
          { hasPendingPluginSetup: true },
        ]),
      ),
  },
}));

vi.mock('@/hooks/useComposerDraftPresence', () => ({
  useComposerDraftPresence: () => false,
}));

vi.mock('@/hooks/useSessionPausedQueue', () => ({
  useSessionPausedQueue: () => false,
}));

vi.mock('@/lib/sessionAttentionStore', () => ({
  useSessionAttentionKind: (sessionId: string) => mocks.attentionKindBySession.get(sessionId),
  getSessionAttentionKinds: () => mocks.attentionKindBySession,
  subscribeSessionAttention: () => () => undefined,
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  scheduleFocusPath: (scheduleId: string) =>
    `/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}`,
  useSessionBoundSchedules: (sessionId: string) =>
    mocks.boundSchedulesBySession.get(sessionId) ?? [],
}));

vi.mock('@/features/scheduler/lib/scheduleSidebarIndexRuns', () => ({
  loadScheduleSidebarIndexRuns: async () => [],
  findLatestSidebarIndexRunForSession: () => undefined,
}));

function scheduleForCase(id: string, status: 'active' | 'paused') {
  return {
    id: `schedule-${id}`,
    name: `Visual ${id}`,
    status,
    manual: true,
    cronExpr: '* * * * *',
    targetSessionId: id,
  };
}

function renderCase(caseId: string, overrides: Record<string, unknown> = {}) {
  const visualCase = sessionCardVisualCases.find((item) => item.id === caseId);
  if (!visualCase) throw new Error(`Missing visual case: ${caseId}`);
  if (visualCase.boundSchedule) {
    mocks.boundSchedulesBySession.set(visualCase.session.id, [
      scheduleForCase(visualCase.session.id, visualCase.boundSchedule),
    ]);
  }

  return render(
    createElement(
      'div',
      { 'data-testid': 'visual-case', style: { width: 118 } },
      createElement(SessionCard, {
        session: visualCase.session,
        isActive: visualCase.isActive ?? false,
        isRunning: visualCase.isRunning ?? false,
        isAttached: visualCase.isAttached ?? false,
        hasAttentionNotification: visualCase.hasAttentionNotification ?? false,
        isSelected: visualCase.isSelected ?? false,
        onClick: vi.fn(),
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
        projectOptions: [],
        ...overrides,
      }),
    ),
  );
}

/** 临时切到指定的任务信息勾选项，结束后恢复原 localStorage 状态。 */
function withTaskInfoFields(fields: readonly TaskInfoField[], fn: () => void): void {
  const previous = localStorage.getItem(TASK_INFO_KEY);
  try {
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 4, fields }));
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: TASK_INFO_KEY })));
    fn();
  } finally {
    if (previous === null) localStorage.removeItem(TASK_INFO_KEY);
    else localStorage.setItem(TASK_INFO_KEY, previous);
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: TASK_INFO_KEY })));
  }
}

/** 取本次渲染的行根元素(带 data-sidebar-session-row 标记)。 */
function sessionRowEl(): HTMLElement {
  const el = screen
    .getByTestId('visual-case')
    .querySelector('[data-sidebar-session-row="true"]') as HTMLElement | null;
  if (!el) throw new Error('session row not found');
  return el;
}

describe('SessionCard visual cases', () => {
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    clearRemoteSessionActivity();
    mocks.navigate.mockReset();
    mocks.dropdownMenuOpen = false;
    mocks.boundSchedulesBySession.clear();
    mocks.worktreeSessionIds.clear();
    mocks.runningDetailBySession.clear();
    mocks.pendingPluginSetupSessionIds.clear();
    mocks.attentionKindBySession.clear();
    mocks.ensureInitialMessages.mockReset();
    mocks.translate = undefined;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
    } else {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    }
  });

  it.each(['list', 'card'] as const)(
    'shows the sorting timestamp in the %s row with legacy fallback',
    (variant) => {
      const session: Session = {
        ...sessionCardVisualCases[0].session,
        updatedAt: '2026-10-24T09:00:00.000Z',
        userSendAt: '2026-10-24T08:00:00.000Z',
        lastActivityAt: '2026-10-24T10:00:00.000Z',
      };
      for (const expected of [session.lastActivityAt, session.userSendAt, session.updatedAt]) {
        const view = renderCase(sessionCardVisualCases[0].id, { session, variant });
        expect(view.container.querySelector('time')?.getAttribute('dateTime')).toBe(expected);
        view.unmount();
        if (session.lastActivityAt) delete session.lastActivityAt;
        else session.userSendAt = null;
      }
    },
  );

  // 2026-11-27 user decision (task-inbox.md): inbox Done rows display archivedAt (falling
  // back to regular activity for legacy rows), while regular list mode keeps lastActivityAt.
  it.each(['list', 'text'] as const)(
    'shows archivedAt only for archived rows in inbox mode (%s row)',
    (variant) => {
      const archivedSession: Session = {
        ...sessionCardVisualCases[0].session,
        status: 'archived',
        workspaceKind: 'dialogue',
        workingDir: null,
        projectDir: null,
        lastActivityAt: '2026-11-20T08:00:00.000Z',
        archivedAt: '2026-11-27T10:00:00.000Z',
      };
      const renderRow = (session: Session, inboxMode: boolean) => {
        const props = {
          session,
          inboxMode,
          isActive: false,
          isRunning: false,
          hasAttentionNotification: false,
          onClick: vi.fn(),
          onAction: vi.fn(),
          onRename: vi.fn(),
          onTogglePin: vi.fn(),
        };
        return render(
          variant === 'list'
            ? createElement(SessionCard, { ...props, variant: 'list', projectOptions: [] })
            : createElement(SessionItem, props),
        );
      };

      const inboxArchived = renderRow(archivedSession, true);
      expect(inboxArchived.container.querySelector('time')?.getAttribute('dateTime')).toBe(
        archivedSession.archivedAt,
      );
      inboxArchived.unmount();

      const inboxLegacy = renderRow({ ...archivedSession, archivedAt: null }, true);
      expect(inboxLegacy.container.querySelector('time')?.getAttribute('dateTime')).toBe(
        archivedSession.lastActivityAt,
      );
      inboxLegacy.unmount();

      const regularArchived = renderRow(archivedSession, false);
      expect(regularArchived.container.querySelector('time')?.getAttribute('dateTime')).toBe(
        archivedSession.lastActivityAt,
      );
      regularArchived.unmount();
    },
  );

  it('scrolls a text row into nearest view only when it becomes active', () => {
    const props = {
      session: sessionCardVisualCases[0].session,
      isActive: false,
      isRunning: false,
      hasAttentionNotification: false,
      onClick: vi.fn(),
      onAction: vi.fn(),
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
    };
    const view = render(createElement(SessionItem, props));
    const row = view.container.querySelector(`[data-session-id="${props.session.id}"]`);
    const scrollIntoView = vi.mocked(HTMLElement.prototype.scrollIntoView);
    expect(row).toBeTruthy();
    expect(scrollIntoView).not.toHaveBeenCalled();

    // The old source guard never exercised this transition. Keep the real
    // SessionItem effect and helper in this unit regression; only stub native DOM.
    view.rerender(createElement(SessionItem, { ...props, isActive: true }));
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'nearest', behavior: 'smooth' });
    expect(scrollIntoView.mock.contexts).toEqual([row]);

    const updatedSession = { ...props.session, preview: 'Updated preview' };
    view.rerender(createElement(SessionItem, { ...props, session: updatedSession, isActive: true }));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    view.rerender(createElement(SessionItem, { ...props, session: updatedSession, isActive: false }));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('keeps the sidebar still when the open task is unpinned, but reveals it when pinned', async () => {
    const props = {
      session: sessionCardVisualCases[0].session,
      isActive: true,
      isRunning: false,
      hasAttentionNotification: false,
      onClick: vi.fn(),
      onAction: vi.fn(),
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
    };
    // The pinned rows and the main list are different parents, so a move between them remounts the
    // row. 'pinnedProject' is the task under its pinned project; 'none' is a collapsed section.
    type Place = 'pinned' | 'pinnedProject' | 'main' | 'none';
    function Sidebar({ pinned, place }: { pinned: boolean; place: Place }) {
      useMarkActiveTaskUnpinned(props.session.id, pinned);
      const row = (at: Place) => (place === at ? createElement(SessionItem, props) : null);
      return createElement(
        'div',
        null,
        createElement('div', { 'data-sortable-scope': 'pinned' }, row('pinned'), createElement('div', null, row('pinnedProject'))),
        createElement('div', null, row('main')),
      );
    }
    const sidebar = (pinned: boolean, place: Place) => createElement(Sidebar, { pinned, place });
    const scrollIntoView = vi.mocked(HTMLElement.prototype.scrollIntoView);
    const view = render(sidebar(true, 'pinned'));
    await Promise.resolve();
    scrollIntoView.mockClear();

    view.rerender(sidebar(false, 'main'));
    expect(scrollIntoView).not.toHaveBeenCalled();

    view.rerender(sidebar(true, 'pinned'));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // Unpinned into its pinned project's list, still inside the pinned section.
    scrollIntoView.mockClear();
    view.rerender(sidebar(false, 'pinnedProject'));
    expect(scrollIntoView).not.toHaveBeenCalled();

    // Pinned while the pinned section is collapsed, then unpinned: there was no row to unmount.
    view.rerender(sidebar(true, 'none'));
    view.rerender(sidebar(false, 'main'));
    expect(scrollIntoView).not.toHaveBeenCalled();

    // A later mount in the main list (e.g. its project expanding) still reveals the open task.
    view.rerender(sidebar(false, 'none'));
    view.rerender(sidebar(false, 'main'));
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it.each(['list', 'text'] as const)('reuses the %s presentation for shared navigation without task actions', (variant) => {
    const session = { ...sessionCardVisualCases[0].session, preview: 'Shared message preview' };
    const onClick = vi.fn();
    const onRename = vi.fn();
    const onAction = vi.fn();
    const onTogglePin = vi.fn();
    const props = { session, isActive: false, isRunning: false, hasAttentionNotification: false, navigationOnly: true, onClick, onRename, onAction, onTogglePin };
    const view = render(variant === 'list'
      ? createElement(SessionCard, { ...props, variant: 'list' })
      : createElement(SessionItem, props));
    const row = view.container.querySelector<HTMLElement>('[data-sidebar-navigation-row="true"]')!;
    expect(row).toBeTruthy();
    expect(view.container.querySelector('[data-sidebar-session-row="true"]')).toBeNull();
    expect(row.draggable).toBe(false);
    expect(row.querySelector('button')).toBeNull();
    if (variant === 'list') expect(row.textContent).toContain(session.preview);
    const context = createEvent.contextMenu(row);
    fireEvent(row, context);
    expect(context.defaultPrevented).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
    fireEvent.doubleClick(row);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.pointerDown(row, { button: 0, isPrimary: true });
    expect(mocks.ensureInitialMessages).not.toHaveBeenCalled();
    fireEvent.click(row);
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(onAction).not.toHaveBeenCalled();
    expect(onRename).not.toHaveBeenCalled();
    expect(onTogglePin).not.toHaveBeenCalled();
  });

  it('uses ordinary running and awaiting preview text in shared navigation rows', () => {
    const visualCase = sessionCardVisualCases.find(item => item.id === 'short-idle-cc')!;
    mocks.runningDetailBySession.set(visualCase.session.id, 'Reading shared files');
    const view = renderCase(visualCase.id, { variant: 'list', navigationOnly: true });
    expect(screen.getByText('Reading shared files')).toBeTruthy();
    view.unmount();
    mocks.runningDetailBySession.clear();
    mocks.pendingPluginSetupSessionIds.add(visualCase.session.id);
    renderCase(visualCase.id, { variant: 'list', navigationOnly: true });
    expect(screen.getByText('等待插件设置')).toBeTruthy();
  });

  // Regression: remote-supplier tasks have local messages, but agentDeviceId hid export.
  // The existing shared-task menu cases cover guests, not owner tasks using a remote agent.
  // Unit tier: render the production rows and inspect the menu opened by a context click.
  // Standalone file: 5.28s on Windows; existing imports take 3.50s, test bodies 0.76s.
  it.each(['list', 'text'] as const)('offers history export for a remote supplier in the %s row', async (variant) => {
    const session = { ...sessionCardVisualCases[0].session, agentDeviceId: 'remote-device' };
    const props = {
      session, isActive: false, isRunning: false, hasAttentionNotification: false,
      onClick: vi.fn(), onRename: vi.fn(), onAction: vi.fn(), onTogglePin: vi.fn(),
    };
    const view = render(variant === 'list'
      ? createElement(SessionCard, { ...props, variant: 'list' })
      : createElement(SessionItem, props));
    await act(async () => {
      fireEvent.contextMenu(view.container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!);
    });
    expect(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.exportShare' })).toBeTruthy();
  });

  it.each(['list', 'text'] as const)('copies the guest task link from a %s row while keeping leave available', async (variant) => {
    const user = userEvent.setup();
    const session = { ...sessionCardVisualCases[0].session, status: 'active' as const, deviceLinkDeviceId: sharedTaskHostPeer('share', 'host') };
    const onClick = vi.fn();
    const onAction = vi.fn();
    const props = { session, isActive: false, isRunning: false, hasAttentionNotification: false, navigationOnly: true, onClick, onRename: vi.fn(), onAction, onTogglePin: vi.fn() };
    const view = render(variant === 'list' ? createElement(SessionCard, { ...props, variant: 'list' }) : createElement(SessionItem, props));
    fireEvent.contextMenu(view.container.querySelector<HTMLElement>('[data-sidebar-navigation-row="true"]')!);
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['复制任务链接', 'sharedTask.leaveShort']);
    await user.click(screen.getByRole('menuitem', { name: '复制任务链接' }));
    const url = new URL(await navigator.clipboard.readText());
    expect(url.protocol + '//' + url.host + url.pathname).toBe(`cindy://session/${session.id}`);
    expect(url.searchParams.get('device')).toBe(session.deviceLinkDeviceId);
    expect(screen.queryByRole('group', { name: '标签' })).toBeNull();
    expect(onClick).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
  });

  it.each(['list', 'text'] as const)('shows the shared crown only for owners in %s rows', (variant) => {
    const session = { ...sessionCardVisualCases[0].session, id: `shared-${variant}` };
    const baseProps = {
      session,
      isActive: false,
      isRunning: false,
      hasAttentionNotification: false,
      navigationOnly: true,
      onClick: vi.fn(),
      onRename: vi.fn(),
      onAction: vi.fn(),
      onTogglePin: vi.fn(),
    };
    const renderRow = (sharedTaskRole: 'owned' | 'joined') => render(variant === 'list'
      ? createElement(SessionCard, { ...baseProps, sharedTaskRole, variant: 'list' })
      : createElement(SessionItem, { ...baseProps, sharedTaskRole }));

    const joined = renderRow('joined');
    expect(joined.container.querySelector('[data-testid^="shared-task-role-slot-"]')).toBeNull();
    joined.unmount();

    const owned = renderRow('owned');
    const ownerSlot = owned.container.querySelector(`[data-testid="shared-task-role-slot-owned-${session.id}"]`);
    expect(ownerSlot).toBeTruthy();
    expect(ownerSlot?.querySelector('svg')?.getAttribute('class')).toContain('text-[var(--warning-fg)]');
  });

  it.each([
    { locale: 'en', resource: en },
    { locale: 'zh-CN', resource: zhCN },
    { locale: 'zh-TW', resource: zhTW },
    { locale: 'ja', resource: ja },
    { locale: 'ko', resource: ko },
  ])(
    'renders retained conflict titles with local creation times in $locale',
    async ({ locale, resource }) => {
      const i18n = createInstance();
      await i18n.init({
        lng: locale,
        fallbackLng: false,
        defaultNS: 'common',
        resources: { en: { common: en }, [locale]: { common: resource } },
      });
      mocks.translate = (key, options) => i18n.t(key, options);
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc')!;
      for (const variant of ['card', 'list'] as const) {
        for (const [key, expected] of [
          ['cindyMake.merge.taskTitle', resource.cindyMake.merge.taskTitle],
          ['cindyMake.history.mergeTaskTitle', resource.cindyMake.history.mergeTaskTitle],
          ['cindyMake.history.revertTaskTitle', resource.cindyMake.history.revertTaskTitle],
        ]) {
          for (const title of [key, expected, `[fe0a] ${expected}`]) {
            const view = renderCase(visualCase.id, {
              variant,
              session: {
                ...visualCase.session,
                source: 'cindy-make-merge',
                title,
                createdAt: new Date(2026, 8, 20, 14, 7).toISOString(),
                workingDir: '/managed/merge-worktrees/fe0a1234',
              },
            });
            expect(
              screen.getByText(`[fe0a] 09-20 14:07 ${expected}`, {
                selector: ':not([aria-hidden="true"])',
              }),
            ).toBeTruthy();
            expect(view.container.textContent).not.toMatch(/cindyMake[.]|[{][{]|[?]{2,}|�/);
            view.unmount();
          }
        }
      }
      // A task created in another UI language must still get its original creation time.
      await i18n.changeLanguage('en');
      renderCase(visualCase.id, {
        session: {
          ...visualCase.session,
          source: 'cindy-make-merge',
          title: resource.cindyMake.merge.taskTitle,
          createdAt: new Date(2026, 8, 20, 14, 7).toISOString(),
          workingDir: '/managed/merge-worktrees/fe0a1234',
        },
      });
      expect(
        screen.getByText('[fe0a] 09-20 14:07 Resolve Source Update Conflicts', {
          selector: ':not([aria-hidden="true"])',
        }),
      ).toBeTruthy();
    },
  );

  it.each(['card', 'list'] as const)(
    'keeps %s active during preparation before the Agent starts',
    (variant) => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc')!;
      vi.spyOn(cindyMakeState, 'subscribe').mockReturnValue(() => {});
      vi.spyOn(cindyMakeState, 'taskForSession').mockReturnValue({
        runId: 'make-run',
        platform: 'win32',
        arch: 'x64',
        checks: [],
        status: 'running',
        task: { sessionId: visualCase.session.id, phase: 'dependencies' },
      });
      renderCase(visualCase.id, {
        variant,
        isRunning: false,
        session: { ...visualCase.session, source: 'cindy-make' },
      });
      expect(
        sessionRowEl().querySelector('[data-sidebar-right-status="running"]'),
      ).not.toBeNull();
      expect(screen.getByText('cindyMake.code.phases.dependencies')).toBeTruthy();

      cleanup();
      mocks.pendingPluginSetupSessionIds.add(visualCase.session.id);
      renderCase(visualCase.id, {
        variant,
        isRunning: false,
        session: { ...visualCase.session, source: 'cindy-make' },
      });
      expect(screen.getByText('等待插件设置')).toBeTruthy();
      expect(screen.queryByText('cindyMake.code.phases.dependencies')).toBeNull();
    },
  );

  it('keeps a broad gallery of title, body, icon, and state combinations', () => {
    expect(sessionCardVisualCases.map((item) => item.id)).toEqual([
      'short-idle-cc',
      'two-line-title-codex',
      'very-long-title',
      'summary-long-body',
      'running-loading',
      'attention-dot',
      'automation-timer',
      'schedule-bound-active',
      'schedule-bound-paused',
      'remote-device-link',
      'remote-ssh',
      'attached-control',
      'archived',
      'selected-active',
    ]);
  });

  // 2026-08-12 用户反馈:列表模式下选中会改变行高,把上下行推移、列表跳动。
  // 根因是 active 态加了真实 border 而未选中时没有——列表行高由内容撑开,
  // 1px 边框直接把该行加高 2px。改用 inset shadow(画在盒内、不参与布局),
  // 与 SessionItem(文字模式)当年的修法一致。
  it('列表模式:选中态不引入改变盒模型的 border(行高与未选中一致)', () => {
    renderCase('short-idle-cc', { variant: 'list', isActive: true });
    const activeRow = sessionRowEl();
    // 描边走 inset shadow,不是 border —— 后者会撑高行。
    expect(activeRow.className).toContain(
      'shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]',
    );
    expect(activeRow.className).not.toMatch(/(^|\s)border(\s|$)/);
    expect(activeRow.className).not.toContain('border-[var(--sidebar-item-active-border)]');

    cleanup();
    renderCase('short-idle-cc', { variant: 'list', isActive: false });
    const idleRow = sessionRowEl();
    // 未选中同样没有 border —— 两态盒模型一致,切换不产生高度差。
    expect(idleRow.className).not.toMatch(/(^|\s)border(\s|$)/);
  });

  it('卡片模式的 border 恒定存在(只换颜色),不因选中而改变布局', () => {
    renderCase('short-idle-cc', { variant: 'card', isActive: true });
    expect(sessionRowEl().className).toMatch(/(^|\s)border(\s|$)/);
    cleanup();
    renderCase('short-idle-cc', { variant: 'card', isActive: false });
    expect(sessionRowEl().className).toMatch(/(^|\s)border(\s|$)/);
  });

  it('prefetches a new task on primary pointerdown before navigation', () => {
    renderCase('short-idle-cc');
    const card = screen
      .getByTestId('visual-case')
      .querySelector('[data-sidebar-session-row="true"]');
    expect(card).not.toBeNull();

    fireEvent.pointerDown(card!, { button: 0, pointerType: 'mouse' });

    expect(mocks.ensureInitialMessages).toHaveBeenCalledTimes(1);
    expect(mocks.ensureInitialMessages).toHaveBeenCalledWith('short-idle-cc');
  });

  it('does not expose split creation in the card task menu', () => {
    renderCase('short-idle-cc');

    fireEvent.click(
      screen.getByRole('button', {
        name: /^(?:更多操作|ccAgent\.sidebar\.sessionMenu\.moreActions)$/,
      }),
    );

    const menu = screen.getByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: '重命名' })).toBeTruthy();
    expect(
      within(menu).queryByRole('menuitem', {
        name: /(?:splitGroup\.openInSplit|在分栏中打开)/,
      }),
    ).toBeNull();
  });

  it.each(['card', 'list'] as const)(
    'uses native %s dragging for normal content while excluding action buttons',
    (variant) => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc');
      if (!visualCase) throw new Error('Missing idle visual case');
      const values = new Map<string, string>();
      const dataTransfer = {
        effectAllowed: 'none',
        setData: (format: string, data: string) => values.set(format, data),
      };

      const { container } = render(
        createElement(
          'div',
          {
            'data-sortable-id': visualCase.session.id,
            'data-sortable-native-dnd': 'true',
          },
          createElement(SessionCard, {
            session: visualCase.session,
            variant,
            isActive: false,
            isRunning: false,
            isAttached: false,
            hasAttentionNotification: false,
            isSelected: false,
            onClick: vi.fn(),
            onAction: vi.fn(),
            onRename: vi.fn(),
            onTogglePin: vi.fn(),
            projectOptions: [],
          }),
        ),
      );

      const card = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]');
      const title = within(card!).getByText(visualCase.session.title, {
        selector: '.sidebar-title-marquee__ellipsis',
      });
      const actionButton = card?.querySelector<HTMLButtonElement>(
        'button[aria-label="ccAgent.sidebar.sessionMenu.moreActions"]',
      );
      expect(card?.draggable).toBe(true);
      expect(card?.className).toContain('cursor-pointer');
      expect(card?.className).not.toContain('cursor-grab');
      expect(card?.querySelector('[data-split-group-drag-handle="true"]')).toBeNull();
      expect(title.className).not.toContain('cursor-grab');
      expect(actionButton).not.toBeNull();

      fireEvent.pointerDown(title, { button: 0, pointerType: 'mouse' });
      fireEvent.dragStart(card!, { dataTransfer });

      expect(values.get(SPLIT_GROUP_SESSION_MIME)).toBe(visualCase.session.id);
      expect(dataTransfer.effectAllowed).toBe('copyMove');

      const openOutside = vi.fn().mockResolvedValue(false);
      const electronApiDescriptor = Object.getOwnPropertyDescriptor(window, 'electronAPI');
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: { maker: { openSessionInNewWindowIfDroppedOutside: openOutside } },
      });
      fireEvent.dragEnd(card!, { dataTransfer });
      expect(openOutside).toHaveBeenCalledWith(
        visualCase.session.id,
        visualCase.session.deviceLinkDeviceId,
      );
      if (electronApiDescriptor) {
        Object.defineProperty(window, 'electronAPI', electronApiDescriptor);
      } else {
        Reflect.deleteProperty(window, 'electronAPI');
      }

      values.clear();
      dataTransfer.effectAllowed = 'none';
      fireEvent.pointerDown(actionButton!, { button: 0, pointerType: 'mouse' });
      const blockedDragStart = createEvent.dragStart(card!, { dataTransfer });
      const preventDefault = vi.spyOn(blockedDragStart, 'preventDefault');
      fireEvent(card!, blockedDragStart);

      expect(preventDefault).toHaveBeenCalledOnce();
      expect(values.has(SPLIT_GROUP_SESSION_MIME)).toBe(false);
      expect(dataTransfer.effectAllowed).toBe('none');
    },
  );

  it.each(sessionCardVisualCases.map((item) => [item.label, item.id] as const))(
    'renders visual case: %s',
    (_label, id) => {
      renderCase(id);
      const root = screen.getByTestId('visual-case');
      const card = root.querySelector('[data-sidebar-session-row="true"]');
      const visualCase = sessionCardVisualCases.find((item) => item.id === id);
      expect(card).not.toBeNull();
      expect(card?.className).toContain('rounded-xl');
      expect(root.textContent).toContain(
        visualCase?.session.title.replace('[Schedule] ', '').slice(0, 4),
      );
    },
  );

  // 2026-11-08 用户定稿:置顶卡片统一高度(标题 1 行 + 正文固定 2 行位 + meta 行)。
  // 旧版无正文时不渲染正文区、summary 正文放宽到 3 行,同列卡片高度不一、两列底边错开。
  it('keeps pinned cards on one height budget whether the body is empty, short or a long summary', () => {
    const shortCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc')!;
    const summaryCase = sessionCardVisualCases.find((item) => item.id === 'summary-long-body')!;
    const cases = [
      { caseId: 'short-idle-cc', overrides: { session: { ...shortCase.session, preview: null } } },
      { caseId: 'short-idle-cc', overrides: {} },
      { caseId: 'summary-long-body', overrides: {} },
    ];
    const budgets = cases.map(({ caseId, overrides }) => {
      const view = renderCase(caseId, overrides);
      const card = sessionRowEl();
      expect(card.className).not.toContain('h-full');
      const bodies = card.querySelectorAll('p');
      expect(bodies).toHaveLength(1);
      const budget = {
        body: bodies[0].textContent,
        bodyBox: `${bodies[0].className}|${bodies[0].getAttribute('style') ?? ''}`,
      };
      view.unmount();
      return budget;
    });

    expect(budgets.map((item) => item.body)).toEqual([
      '',
      shortCase.session.preview,
      summaryCase.session.summary,
    ]);
    expect(new Set(budgets.map((item) => item.bodyBox)).size).toBe(1);
  });

  // 2026-11-09 用户定:置顶卡片标题单行但不能只截断,悬停卡片时与列表行一样用跑马灯带过全名。
  it('plays the shared title marquee when hovering a pinned card with an overflowing title', () => {
    const widths = [
      vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('sidebar-title-marquee__track') ? 300 : 0;
      }),
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('sidebar-title-marquee') ? 100 : 0;
      }),
    ];
    try {
      renderCase('very-long-title');
      const card = sessionRowEl();
      const marquee = card.querySelector<HTMLElement>('.sidebar-title-marquee')!;
      expect(marquee.title).toBe(sessionCardVisualCases.find((item) => item.id === 'very-long-title')!.session.title);
      expect(marquee.dataset.titleOverflowing).toBeUndefined();

      fireEvent.mouseEnter(card);
      expect(marquee.dataset.titleOverflowing).toBe('true');
      expect(marquee.style.getPropertyValue('--sidebar-title-marquee-shift')).toBe('-200px');

      fireEvent.mouseLeave(card);
      expect(marquee.dataset.titleOverflowing).toBeUndefined();
    } finally {
      widths.forEach((spy) => spy.mockRestore());
    }
  });

  it('shows plugin setup as a needs-interaction preview', () => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc');
    if (!visualCase) throw new Error('Missing visual case');
    mocks.pendingPluginSetupSessionIds.add(visualCase.session.id);

    renderCase('short-idle-cc');

    expect(screen.getByText('等待插件设置')).toBeTruthy();
  });

  it('uses the unified Timer for automation cases without a bound schedule when automation field is enabled', () => {
    withTaskInfoFields(['time', 'project', 'automation'], () => {
      renderCase('automation-timer');
      expect(screen.getByRole('button', { name: '查看自动化任务' }).getAttribute('title')).toBeNull();
      expect(
        screen.getByRole('button', { name: '查看自动化任务' }).querySelector('.lucide-timer'),
      ).not.toBeNull();
    });
  });

  it('stops keyboard activation on the automation title action from opening the card', () => {
    withTaskInfoFields(['time', 'project', 'automation'], () => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'automation-timer');
      if (!visualCase) throw new Error('Missing automation visual case');
      const onClick = vi.fn();

      render(
        createElement(SessionCard, {
          session: visualCase.session,
          isActive: false,
          isRunning: false,
          isAttached: false,
          hasAttentionNotification: false,
          isSelected: false,
          onClick,
          onAction: vi.fn(),
          onRename: vi.fn(),
          onTogglePin: vi.fn(),
          projectOptions: [],
        }),
      );

      fireEvent.keyDown(screen.getByRole('button', { name: '查看自动化任务' }), { key: 'Enter' });
      expect(onClick).not.toHaveBeenCalled();
    });
  });

  it('stops keyboard activation on the schedule badge from opening the card', () => {
    withTaskInfoFields(['time', 'project', 'automation'], () => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'schedule-bound-active');
      if (!visualCase) throw new Error('Missing schedule visual case');
      mocks.boundSchedulesBySession.set(visualCase.session.id, [
        scheduleForCase(visualCase.session.id, 'active'),
      ]);
      const onClick = vi.fn();

      render(
        createElement(SessionCard, {
          session: visualCase.session,
          isActive: false,
          isRunning: false,
          isAttached: false,
          hasAttentionNotification: false,
          isSelected: false,
          onClick,
          onAction: vi.fn(),
          onRename: vi.fn(),
          onTogglePin: vi.fn(),
          projectOptions: [],
        }),
      );

      fireEvent.keyDown(screen.getByRole('button', { name: '查看自动化任务' }), { key: 'Enter' });
      expect(onClick).not.toHaveBeenCalled();
    });
  });

  it('uses the same Timer while bound schedules provide the binding metadata', () => {
    withTaskInfoFields(['time', 'project', 'automation'], () => {
      renderCase('schedule-bound-active');
      const root = screen.getByTestId('visual-case');
      const automationButton = within(root).getByRole('button', { name: '查看自动化任务' });
      expect(automationButton.getAttribute('title')).not.toBe('由自动化创建');
      expect(automationButton.querySelector('.lucide-timer')).not.toBeNull();
    });
  });

  it('moves the automation action to the card meta row while list keeps it in the title prefix', () => {
    withTaskInfoFields(['time', 'project', 'automation'], () => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'automation-timer');
      if (!visualCase) throw new Error('Missing automation visual case');

      const commonProps = {
        session: visualCase.session,
        isActive: false,
        isRunning: false,
        isAttached: false,
        hasAttentionNotification: false,
        isSelected: false,
        onClick: vi.fn(),
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
        projectOptions: [],
      };

      // card 变体(评审定稿):标题纯文字,自动化标志下沉到底部 meta 行。
      const { container: cardContainer } = render(createElement(SessionCard, commonProps));
      const cardTitle = cardContainer.querySelector('.sidebar-title-marquee');
      expect(cardTitle?.textContent).toContain('自动化日报巡检');
      // 标题里不再有自动化图标……
      expect(cardTitle?.querySelector('[aria-label="查看自动化任务"]')).toBeNull();
      // ……但它仍在卡片内(底部 meta 行)。
      expect(cardContainer.querySelector('[aria-label="查看自动化任务"]')).not.toBeNull();
      cleanup();

      // list 变体保持原有标题前缀契约不变:自动化图标仍在标题里。
      const { container: listContainer } = render(
        createElement(SessionCard, { ...commonProps, variant: 'list' }),
      );
      const listTitleRow = Array.from(listContainer.querySelectorAll<HTMLElement>('div')).find(
        (node) =>
          node.className.includes('h-[22px]') &&
          node.textContent?.includes('自动化日报巡检') &&
          node.querySelector('[aria-label="查看自动化任务"]'),
      );
      expect(listTitleRow?.textContent).toContain('自动化日报巡检');
      expect(listTitleRow?.querySelector('[aria-label="查看自动化任务"]')).not.toBeNull();
    });
  });

  it('keeps the list title row height stable while the rename editor overlays it', () => {
    withTaskInfoFields(['time', 'harness', 'project'], () => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc');
      if (!visualCase) throw new Error('Missing idle visual case');

      const { container } = render(
        createElement(SessionCard, {
          session: visualCase.session,
          variant: 'list',
          isActive: false,
          isRunning: false,
          isAttached: false,
          hasAttentionNotification: false,
          isSelected: false,
          onClick: vi.fn(),
          onAction: vi.fn(),
          onRename: vi.fn(),
          onTogglePin: vi.fn(),
          projectOptions: [],
        }),
      );

      const card = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!;
      const titleRow = Array.from(card.querySelectorAll<HTMLElement>('div')).find(
        (node) =>
          node.className.includes('h-[22px]') && node.textContent?.includes(visualCase.session.title),
      );
      expect(titleRow).toBeTruthy();
      const statusIconSlot = Array.from(titleRow!.querySelectorAll<HTMLElement>('span')).find(
        (node) => node.className.includes('w-3') && node.querySelector('svg'),
      );
      expect(statusIconSlot).toBeTruthy();

      fireEvent.doubleClick(card);

      const input = card.querySelector<HTMLInputElement>('input')!;
      const editor = input.parentElement!;
      expect(editor.parentElement).toBe(titleRow);
      expect(editor.classList.contains('relative')).toBe(true);
      expect(editor.classList.contains('self-stretch')).toBe(true);
      expect(input.classList.contains('absolute')).toBe(true);
      expect(input.classList.contains('inset-x-0')).toBe(true);
      expect(input.classList.contains('top-1/2')).toBe(true);
      expect(input.classList.contains('-translate-y-1/2')).toBe(true);
      expect(input.classList.contains('h-6')).toBe(true);
      expect(titleRow!.contains(statusIconSlot!)).toBe(true);
    });
  });

  it('keeps the card title flow box mounted while the rename editor overlays it without a duplicate status icon', () => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc');
    if (!visualCase) throw new Error('Missing idle visual case');

    const { container } = render(
      createElement(SessionCard, {
        session: visualCase.session,
        isActive: false,
        isRunning: false,
        isAttached: false,
        hasAttentionNotification: false,
        isSelected: false,
        onClick: vi.fn(),
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
        projectOptions: [],
      }),
    );

    const card = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!;
    const title = card.querySelector<HTMLElement>('.sidebar-title-marquee')!.parentElement!;
    expect(title.classList.contains('invisible')).toBe(false);

    fireEvent.doubleClick(card);

    const input = card.querySelector<HTMLInputElement>('input')!;
    const overlay = input.parentElement!;
    const titleSlot = title.parentElement!;
    expect(card.contains(title)).toBe(true);
    expect(title.classList.contains('invisible')).toBe(true);
    // 编辑时不渲染跑马灯轨道:轨道自带 visibility:visible,会穿透 invisible 从透明输入框下透出旧标题。
    expect(title.querySelector('.sidebar-title-marquee__track')).toBeNull();
    expect(titleSlot).toBe(overlay.parentElement);
    expect(titleSlot.classList.contains('relative')).toBe(true);
    expect(overlay.classList.contains('absolute')).toBe(true);
    expect(overlay.classList.contains('inset-x-0')).toBe(true);
    expect(overlay.classList.contains('top-1/2')).toBe(true);
    expect(overlay.classList.contains('-translate-y-1/2')).toBe(true);
    expect(titleSlot.querySelectorAll('svg')).toHaveLength(1);
    expect(titleSlot.querySelector('.lucide-sparkles')).not.toBeNull();
    expect(input.classList.contains('h-6')).toBe(true);
  });

  it('keeps archived sessions on the archive visual branch', () => {
    renderCase('archived');
    expect(
      screen.getByText('已归档的历史分析任务', { selector: '.sidebar-title-marquee__ellipsis' }),
    ).toBeTruthy();
  });

  it('matches text-mode action chrome in list mode while preserving card buttons', () => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc');
    if (!visualCase) throw new Error('Missing idle visual case');

    const commonProps = {
      session: visualCase.session,
      isActive: false,
      isRunning: false,
      isAttached: false,
      hasAttentionNotification: false,
      isSelected: false,
      onClick: vi.fn(),
      onAction: vi.fn(),
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
      projectOptions: [],
    };
    const moreActionsName = /^(?:更多操作|ccAgent\.sidebar\.sessionMenu\.moreActions)$/;

    const { container: listContainer } = render(
      createElement(SessionCard, { ...commonProps, variant: 'list' }),
    );
    const listMore = within(listContainer).getByRole('button', {
      name: moreActionsName,
    });
    const listArchive = within(listContainer).getByRole('button', { name: '归档' });
    for (const action of [listMore, listArchive]) {
      expect(action.className).toContain('cindy-button-frame');
      expect(action.className).toContain('size-5');
      expect(action.className).toContain('rounded-full');
      expect(action.className).toContain('text-sidebar-action-icon');
      expect(action.className).not.toMatch(/(?:^|\s)bg-sidebar(?:\s|$)/);
      expect(action.className).not.toContain('size-6');
      expect(action.className).not.toContain('bg-[var(--cmd-palette-bg)]');
      expect(action.className).not.toContain('border-sidebar-border');
      expect(action.querySelector('svg')?.getAttribute('width')).toBe('14');
    }
    // C 期起 time 包在 SessionInfoMeta 的 span 里;最近的 div 祖先才是让位容器。
    // 信息层与操作占位叠在同一格,槽根仍是 group/slot,中间多一层 max-content grid。
    const listTimeFade = listContainer.querySelector('time')?.closest('div');
    expect(listTimeFade?.className).toContain('group-focus-within/slot:opacity-0');
    expect(listTimeFade?.closest('[class*="group/slot"]')?.className).toContain('group/slot');
    cleanup();

    const { container: activeListContainer } = render(
      createElement(SessionCard, { ...commonProps, variant: 'list', isActive: true }),
    );
    const activeListMore = within(activeListContainer).getByRole('button', {
      name: moreActionsName,
    });
    expect(activeListMore.className).toContain('text-sidebar-item-active-foreground');
    expect(activeListMore.className).not.toContain('bg-sidebar-item-active');
    expect(activeListMore.className).toContain(
      'hover:[--button-face-bg:color-mix(in_srgb,var(--sidebar-item-active-foreground)_14%,transparent)]',
    );
    cleanup();

    const { container: cardContainer } = render(createElement(SessionCard, commonProps));
    const cardMore = within(cardContainer).getByRole('button', {
      name: moreActionsName,
    });
    expect(cardMore.className).toContain('size-6');
    expect(cardMore.className).toContain('[--button-face-bg:var(--cmd-palette-bg)]');
    expect(cardMore.className).toContain('[--button-face-border:hsl(var(--sidebar-border))]');
    expect(cardMore.className).not.toContain('size-5');
    expect(cardMore.querySelector('svg')?.getAttribute('width')).toBe('13');
  });

  it.each(['list', 'card'] as const)(
    'keeps the %s archive confirmation pill on one line',
    (variant) => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc');
      if (!visualCase) throw new Error('Missing idle visual case');

      const { container } = render(
        createElement(SessionCard, {
          session: visualCase.session,
          variant: variant === 'list' ? 'list' : undefined,
          isActive: false,
          isRunning: false,
          isAttached: false,
          hasAttentionNotification: false,
          isSelected: false,
          onClick: vi.fn(),
          onAction: vi.fn(),
          onRename: vi.fn(),
          onTogglePin: vi.fn(),
          projectOptions: [],
        }),
      );

      fireEvent.click(screen.getByRole('button', { name: '归档' }));
      const confirmPill = screen.getByRole('button', { name: '归档' });
      expect(confirmPill.className).toContain('w-max');
      expect(confirmPill.className).toContain('min-w-14');
      expect(confirmPill.className).toContain('whitespace-nowrap');
      expect(confirmPill.className).toContain('var(--surface-elevated)');
      expect(confirmPill.className).not.toContain('[--button-face-bg:transparent]');
      if (variant === 'list') {
        // 让位容器是 time 最近的 div 祖先(time 嵌在 SessionInfoMeta span 内)。
        expect(container.querySelector('time')?.closest('div')?.className).toContain('invisible');
        const confirmReserve = Array.from(container.querySelectorAll<HTMLElement>('button[aria-hidden="true"]')).find(
          (node) =>
            node.getAttribute('aria-hidden') === 'true' &&
            node.className.includes('w-max') &&
            node.textContent === '归档',
        );
        expect(confirmReserve).toBeTruthy();
        // The reserved width must use the same primitive geometry as the visible pill.
        for (const className of ['cindy-button', 'h-[22px]', 'px-3', 'text-13', 'font-medium', 'border', 'whitespace-nowrap', 'w-max', 'min-w-14']) {
          expect(confirmReserve?.classList.contains(className)).toBe(true);
          expect(confirmPill.classList.contains(className)).toBe(true);
        }
        expect(confirmReserve).toHaveProperty('disabled', true);
        expect(confirmReserve).toHaveProperty('tabIndex', -1);
        expect(confirmReserve?.className).not.toContain('inline-block h-[22px] w-14');
      }
    },
  );

  it.each(['list', 'card'] as const)('shows and clears the remote Worker running indicator in %s form', variant => {
    const base = sessionCardVisualCases.find(item => item.id === 'short-idle-cc')!;
    const session = { ...base.session, id: 'remote-worker', orcaRole: 'worker' as const, orcaLeadSessionId: 'lead',
      deviceLinkDeviceId: 'host', deviceLinkConnectionStatus: 'connected' as const };
    const view = renderCase(base.id, { variant, session });
    try {
      expect(view.container.querySelector('[data-sidebar-right-status="running"]')).toBeNull();
      act(() => applyRemoteSessionActivity('host', { sessionId: session.id, phase: 'running', compactDetail: '', attention: false }));
      expect(view.container.querySelector('[data-sidebar-right-status="running"]')).not.toBeNull();
      act(() => applyRemoteSessionActivity('host', { sessionId: session.id, phase: 'completed', compactDetail: '', attention: false }));
      expect(view.container.querySelector('[data-sidebar-right-status="running"]')).toBeNull();
    } finally {
      act(() => clearRemoteSessionActivity());
      view.unmount();
    }
  });

  it('shows a single running indicator with Harness hidden in pinned cards and list rows', () => {
    const previous = localStorage.getItem(TASK_INFO_KEY);
    try {
      localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 2, fields: [] }));
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: TASK_INFO_KEY })));
      for (const variant of ['card', 'list']) {
        for (const isRunning of [true, false]) {
          const view = renderCase('running-loading', { variant, isRunning });
          expect(view.container.querySelectorAll('[data-sidebar-right-status="running"]'))
            .toHaveLength(isRunning ? 1 : 0);
          view.unmount();
        }
      }
    } finally {
      if (previous === null) localStorage.removeItem(TASK_INFO_KEY);
      else localStorage.setItem(TASK_INFO_KEY, previous);
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: TASK_INFO_KEY })));
    }
  });

  it('keeps running card mode on the stable preview while list mode can show live detail', () => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'running-loading');
    if (!visualCase) throw new Error('Missing running visual case');
    mocks.runningDetailBySession.set(visualCase.session.id, '正在实时扫描并刷新当前执行步骤');

    const commonProps = {
      session: visualCase.session,
      isActive: false,
      isRunning: true,
      isAttached: false,
      hasAttentionNotification: false,
      isSelected: false,
      onClick: vi.fn(),
      onAction: vi.fn(),
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
      projectOptions: [],
    };

    const { container: cardContainer } = render(createElement(SessionCard, commonProps));
    expect(cardContainer.textContent).toContain('正在分析本周项目数据与异常波动。');
    expect(cardContainer.textContent).not.toContain('正在实时扫描并刷新当前执行步骤');
    cleanup();

    const { container: listContainer } = render(
      createElement(SessionCard, { ...commonProps, variant: 'list' }),
    );
    expect(listContainer.textContent).toContain('正在实时扫描并刷新当前执行步骤');
  });

  it.each(['list', 'card'] as const)(
    'keeps running %s text colors identical to idle',
    (variant) => {
      const visualCase = sessionCardVisualCases.find((item) => item.id === 'running-loading');
      if (!visualCase) throw new Error('Missing running visual case');

      const renderColors = (isRunning: boolean) => {
        const { container } = render(
          createElement(SessionCard, {
            session: visualCase.session,
            variant: variant === 'list' ? 'list' : undefined,
            isActive: false,
            isRunning,
            isAttached: false,
            hasAttentionNotification: false,
            isSelected: false,
            onClick: vi.fn(),
            onAction: vi.fn(),
            onRename: vi.fn(),
            onTogglePin: vi.fn(),
            projectOptions: [],
          }),
        );
        const title =
          variant === 'list'
            ? Array.from(container.querySelectorAll('span')).find(
                (node) =>
                  node.className.includes('truncate') &&
                  node.textContent?.includes(visualCase.session.title),
              )
            : container.querySelector('.sidebar-title-marquee__ellipsis');
        const preview = Array.from(container.querySelectorAll('p')).find((node) =>
          node.textContent?.includes('正在分析本周项目数据与异常波动。'),
        );
        const time = container.querySelector('time');
        const colors = [title, preview, time].map((node) =>
          node?.className
            .split(' ')
            .filter(
              (className) =>
                className === 'text-foreground' ||
                className.startsWith('text-[var(--text-') ||
                className === 'text-[var(--cmd-palette-item-meta)]',
            ),
        );
        cleanup();
        return colors;
      };

      expect(renderColors(true)).toEqual(renderColors(false));
    },
  );

  it.each([
    ['done', 'var(--card-status-done)'],
    ['awaiting', 'var(--card-status-awaiting)'],
    ['error', 'var(--card-status-error)'],
  ] as const)('moves the %s attention dot to the list bottom-right corner', (kind, color) => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'attention-dot');
    if (!visualCase) throw new Error('Missing attention visual case');
    mocks.attentionKindBySession.set(visualCase.session.id, kind);

    const { container } = render(
      createElement(SessionCard, {
        session: visualCase.session,
        variant: 'list',
        isActive: false,
        isRunning: false,
        isAttached: false,
        hasAttentionNotification: true,
        isSelected: false,
        onClick: vi.fn(),
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
        projectOptions: [],
      }),
    );

    const rightStatus = container.querySelector(`[data-sidebar-right-status="${kind}"]`);
    expect(rightStatus?.className).toContain('right-2.5');
    expect(rightStatus?.className).toContain('bottom-2');
    expect((rightStatus?.firstElementChild as HTMLElement | null)?.style.backgroundColor).toBe(
      color,
    );

    const title = Array.from(container.querySelectorAll('span')).find(
      (node) =>
        node.className.includes('truncate') && node.textContent?.includes(visualCase.session.title),
    );
    expect(
      Array.from(title?.querySelectorAll('span') ?? []).some((node) =>
        node.className.includes('bg-[var(--card-status-'),
      ),
    ).toBe(false);
  });

  it('uses the text-mode priority when a list session is both running and unread-done', () => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'attention-dot');
    if (!visualCase) throw new Error('Missing attention visual case');
    mocks.attentionKindBySession.set(visualCase.session.id, 'done');

    const { container } = render(
      createElement(SessionCard, {
        session: visualCase.session,
        variant: 'list',
        isActive: false,
        isRunning: true,
        isAttached: false,
        hasAttentionNotification: true,
        isSelected: false,
        onClick: vi.fn(),
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
        projectOptions: [],
      }),
    );

    const rightStatus = container.querySelector('[data-sidebar-right-status="running"]');
    expect(rightStatus?.className).toContain('right-2.5');
    expect(rightStatus?.className).toContain('bottom-2');
    expect(container.querySelector('[data-sidebar-right-status="done"]')).toBeNull();
  });

  it('keeps the attention dot on the status icon in card mode', () => {
    const visualCase = sessionCardVisualCases.find((item) => item.id === 'attention-dot');
    if (!visualCase) throw new Error('Missing attention visual case');
    mocks.attentionKindBySession.set(visualCase.session.id, 'done');

    const { container } = render(
      createElement(SessionCard, {
        session: visualCase.session,
        isActive: false,
        isRunning: false,
        isAttached: false,
        hasAttentionNotification: true,
        isSelected: false,
        onClick: vi.fn(),
        onAction: vi.fn(),
        onRename: vi.fn(),
        onTogglePin: vi.fn(),
        projectOptions: [],
      }),
    );

    expect(container.querySelector('[data-sidebar-right-status]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('span')).some((node) =>
        node.className.includes('bg-[var(--card-status-done)]'),
      ),
    ).toBe(true);
  });
  // 2026-12-05 用户要求：重启后自动继续中的任务不显示红色出错，失败或放弃才变红
  // (docs/product-rules/network-outage-auto-recovery.md)。生产入口为侧栏文字行与列表行；
  // 现有用例只覆盖排队档。最小失败输入：带 autoContinuePending 的未结束 turn —— 修复前
  // 显示空闲时间或红点。unit，续跑确认（lastTurnEndedAt 推进）后自愈，host 推回中断时变红。
  it.each(['list', 'text'] as const)('shows a %s row being continued after restart as waiting, never red', async (variant) => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'zh-CN',
      fallbackLng: false,
      defaultNS: 'common',
      resources: { 'zh-CN': { common: zhCN } },
    });
    mocks.translate = (key, options) => i18n.t(key, options);
    const waiting: Session = {
      ...sessionCardVisualCases[0].session,
      id: `auto-continue-${variant}`,
      status: 'active',
      activeTurnStartedAt: 1000,
      lastTurnEndedAt: 500,
      interruptedTurnStartedAt: null,
      autoContinuePending: true,
    };
    const renderRow = (session: Session) => {
      const props = {
        session, isActive: false, isRunning: false, hasAttentionNotification: false,
        onClick: vi.fn(), onRename: vi.fn(), onAction: vi.fn(), onTogglePin: vi.fn(),
      };
      return render(variant === 'list'
        ? createElement(SessionCard, { ...props, variant: 'list', projectOptions: [] })
        : createElement(SessionItem, props));
    };
    const statusOf = (container: HTMLElement) =>
      container.querySelector('[data-sidebar-right-status]')?.getAttribute('data-sidebar-right-status') ?? null;

    const view = renderRow(waiting);
    const indicator = view.container.querySelector('[data-sidebar-right-status="auto-continue"]');
    expect(indicator?.getAttribute('aria-label')).toBe('等待自动继续');
    view.unmount();

    // The provider accepted the continuation: a lingering flag must not keep the row waiting.
    const accepted = renderRow({ ...waiting, lastTurnEndedAt: 2000 });
    expect(statusOf(accepted.container)).toBeNull();
    accepted.unmount();

    // The automatic continuation gave up: the host pushes the interruption back and it is red.
    const released = renderRow({ ...waiting, autoContinuePending: false, interruptedTurnStartedAt: 1000 });
    expect(statusOf(released.container)).toBe('error');
  });

  it.each(['card', 'list'] as const)('keeps %s status scoped to the task origin', (variant) => {
    const base = sessionCardVisualCases[0];
    const session = { ...base.session, id: 'origin-regression', deviceLinkDeviceId: undefined };
    applyRemoteSessionActivity('other', { sessionId: session.id, phase: 'running' });
    const view = renderCase(base.id, {
      session,
      variant,
      isRunning: false,
      hasAttentionNotification: false,
    });
    expect(sessionRowEl().querySelector('[data-sidebar-right-status="running"]')).toBeNull();
    view.unmount();

    // The remote row must not fall back to a same-ID local activity either.
    mocks.runningDetailBySession.set(session.id, 'local turn is running');
    renderCase(base.id, {
      session: { ...session, deviceLinkDeviceId: 'target' },
      variant,
      isRunning: false,
      hasAttentionNotification: false,
    });
    expect(sessionRowEl().querySelector('[data-sidebar-right-status="running"]')).toBeNull();
    act(() => applyRemoteSessionActivity('target', { sessionId: session.id, phase: 'running' }));
    expect(sessionRowEl().querySelector('[data-sidebar-right-status="running"]')).not.toBeNull();
    act(() =>
      applyRemoteSessionActivity('other', {
        sessionId: session.id,
        phase: 'completed',
        attention: false,
      }),
    );
    expect(sessionRowEl().querySelector('[data-sidebar-right-status="running"]')).not.toBeNull();
    act(() =>
      applyRemoteSessionActivity('target', {
        sessionId: session.id,
        phase: 'completed',
        attention: false,
      }),
    );
    expect(sessionRowEl().querySelector('[data-sidebar-right-status="running"]')).toBeNull();
  });

  describe('任务标签紧跟标题常显', () => {
    const baseSession = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc')!.session;
    const tags = [
      { id: 'tag-red', name: 'Red tag', color: 'red' as const, favoriteOrder: 0, revision: 1 },
      { id: 'tag-blue', name: 'Blue tag', color: 'blue' as const, favoriteOrder: 1, revision: 1 },
    ];
    const baseProps = {
      isActive: false,
      isRunning: false,
      isAttached: false,
      hasAttentionNotification: false,
      isSelected: false,
      onClick: vi.fn(),
      onAction: vi.fn(),
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
      projectOptions: [],
    };
    const variants = ['text', 'list', 'card'] as const;
    const renderVariant = (variant: (typeof variants)[number], session: typeof baseSession) =>
      render(
        variant === 'text'
          ? createElement(SessionItem, { ...baseProps, session })
          : createElement(SessionCard, { ...baseProps, session, variant }),
      );
    const dotsFor = (container: HTMLElement) =>
      container.querySelector<HTMLElement>('[aria-label="Red tag, Blue tag"]');
    const titleNode = (container: HTMLElement) =>
      Array.from(container.querySelectorAll<HTMLElement>('span, div')).find(
        (node) => node.children.length === 0 && node.textContent === baseSession.title,
      )!;

    it.each(variants)('%s: 色球紧跟标题，不在右侧任务信息槽', (variant) => {
      const { container } = renderVariant(variant, { ...baseSession, tags });
      const dots = dotsFor(container);
      expect(dots).not.toBeNull();
      expect(dots!.querySelectorAll('[aria-label="Red tag"], [aria-label="Blue tag"]')).toHaveLength(2);
      // 文档顺序:标题在前、色球紧随其后;右侧信息槽(ml-auto)内不含色球。
      const title = titleNode(container);
      expect(title.compareDocumentPosition(dots!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const infoSlot = container.querySelector<HTMLElement>('.ml-auto');
      if (infoSlot) expect(infoSlot.contains(dots!)).toBe(false);
    });

    it.each(variants)('%s: 无标签时不渲染色球、不占位', (variant) => {
      const { container } = renderVariant(variant, { ...baseSession, tags: [] });
      expect(container.querySelector('[aria-label="Red tag"]')).toBeNull();
      expect(container.querySelector('.h-\\[1\\.22em\\]')).toBeNull();
    });

    it.each(variants)('%s: 悬停与菜单态不改写色球外圈颜色', (variant) => {
      const { container } = renderVariant(variant, { ...baseSession, tags });
      const row = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]');
      expect(row).not.toBeNull();
      // CINDY 的 hover 底是半透明叠加色,用作外圈会透出色球本色、描边消失。
      expect(row!.className).not.toMatch(/--task-tag-ring-bg:hsl\(var\(--sidebar-item-hover\)\)/);
    });

    it('card: 操作钮浮出时标题行右侧让位，色球不被遮挡', () => {
      const { container } = renderVariant('card', { ...baseSession, tags });
      const titleRow = dotsFor(container)!.closest<HTMLElement>('.items-start')!;
      expect(titleRow.className).toContain('group-hover/card:pr-14');
      // 让位与操作钮显隐同源:按操作钮自身 focus-within,而非整张卡片获得焦点。
      expect(titleRow.className).toContain('peer-focus-within/card-actions:pr-14');
      expect(titleRow.className).not.toContain('group-focus-within/card:pr-14');
      const actions = container.querySelector<HTMLElement>('.peer\\/card-actions')!;
      expect(actions.className).toContain('focus-within:opacity-100');
      expect(actions.compareDocumentPosition(titleRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(actions.parentElement).toBe(titleRow.parentElement);
      cleanup();
      // 无标签时同样让位:悬停跑马灯要在操作钮左侧带完全名(2026-11-09)。
      const { container: untagged } = renderVariant('card', { ...baseSession, tags: [] });
      expect(untagged.querySelector('[class*="group-hover/card:pr-14"]')).not.toBeNull();
    });

    it('card: 归档确认胶囊按实际宽度让位(同文案同样式的隐形占位)', () => {
      const { container } = renderVariant('card', { ...baseSession, tags });
      expect(container.querySelector('[data-card-archive-confirm-spacer]')).toBeNull();
      fireEvent.click(within(container).getByRole('button', { name: '归档' }));
      const pill = within(container).getByRole('button', { name: '归档' });
      const spacer = container.querySelector<HTMLElement>('[data-card-archive-confirm-spacer="true"]');
      expect(spacer).not.toBeNull();
      expect(spacer!.textContent).toBe(pill.textContent);
      expect(spacer!.getAttribute('aria-hidden')).toBe('true');
      expect(spacer!.tabIndex).toBe(-1);
      expect(spacer!.className).toContain('invisible');
      for (const cls of ['w-max', 'min-w-14', 'whitespace-nowrap']) {
        expect(pill.className).toContain(cls);
        expect(spacer!.className).toContain(cls);
      }
      // 占位与色球同在标题行,位于色球之后;确认态不再叠加固定 pr-14。
      // 占位外包零高度容器:只贡献宽度,不撑高单行标题(卡片高度与瀑布流不动)。
      const titleRow = dotsFor(container)!.closest<HTMLElement>('.items-start')!;
      const spacerBox = spacer!.parentElement!;
      expect(spacerBox.parentElement).toBe(titleRow);
      expect(spacerBox.className).toContain('h-0');
      expect(spacerBox.className).toContain('overflow-hidden');
      expect(spacerBox.className).toContain('shrink-0');
      expect(titleRow.className).not.toMatch(/(?:^|\s)pr-14(?:\s|$)/);
      expect(titleRow.className).not.toContain('group-hover/card:pr-14');
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：真实渲染 SessionItem / SessionCard（text / list / card 三种置顶形态），
  //   验证收件箱模式下置顶项显示项目图标、隐藏项目名与自动化标识，且不显示稍后处理／完成／更多／归档按钮，
  //   右键菜单仍可用且不含稍后处理；已归档项保留取消归档。
  // - Bug／规则依据：docs/product-rules/task-inbox.md「收件箱项目图标」（2026-11-26 用户决定）。
  // - 现有覆盖缺口：此前用例只测普通模式与 TaskInbox，未覆盖 inboxMode + hideInboxActions 的三形态。
  // - 最小失败输入：带 workingDir、sourceLabel 和已绑定自动化的置顶任务在 inboxMode + hideInboxActions 下渲染。
  // - tier：unit（jsdom 组件渲染，复用本文件现有测试环境，无网络或磁盘 I/O）。
  describe('收件箱模式下的置顶项显示规则', () => {
    let electronApiDescriptor: PropertyDescriptor | undefined;
    beforeEach(() => {
      electronApiDescriptor = Object.getOwnPropertyDescriptor(window, 'electronAPI');
      Object.defineProperty(window, 'electronAPI', {
        configurable: true,
        value: {
          localDb: {
            projectAliases: {
              snapshot: vi.fn().mockResolvedValue({
                aliases: [],
                icons: {},
                platform: 'darwin',
                settingsVersion: 3,
              }),
              onChanged: vi.fn(() => () => {}),
            },
          },
        },
      });
    });
    afterEach(() => {
      if (electronApiDescriptor) {
        Object.defineProperty(window, 'electronAPI', electronApiDescriptor);
      } else {
        Reflect.deleteProperty(window, 'electronAPI');
      }
    });

    const baseSession = sessionCardVisualCases.find((item) => item.id === 'short-idle-cc')!.session;
    const pinnedProjectTask: Session = {
      ...baseSession,
      id: 'pinned-inbox-task',
      title: '置顶项目任务',
      pinnedAt: '2026-11-26T00:00:00.000Z',
      workspaceKind: 'project',
      workingDir: '/workspace/Cindy',
      source: 'scheduler',
    };
    const baseProps = {
      isActive: false,
      isRunning: false,
      isAttached: false,
      hasAttentionNotification: false,
      isSelected: false,
      sourceLabel: 'Cindy',
      onClick: vi.fn(),
      onAction: vi.fn(),
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
      projectOptions: [],
    };
    const renderVariant = (
      variant: 'text' | 'list' | 'card',
      overrides: Record<string, unknown> = {},
    ) =>
      render(
        variant === 'text'
          ? createElement(SessionItem, { ...baseProps, session: pinnedProjectTask, ...overrides })
          : createElement(SessionCard, { ...baseProps, session: pinnedProjectTask, variant, ...overrides }),
      );

    it.each(['text', 'list', 'card'] as const)(
      '%s: 沿用收件箱显示（默认无项目图标、无项目名与自动化标识）且不显示稍后处理／完成按钮',
      (variant) => {
        mocks.boundSchedulesBySession.set(pinnedProjectTask.id, [
          scheduleForCase(pinnedProjectTask.id, 'active'),
        ]);
        const { container } = renderVariant(variant, { inboxMode: true, hideInboxActions: true });

        // 默认不显示项目图标（同项目任务行图标相同，无区分作用），也不显示内联项目名与自动化标识。
        expect(container.querySelector('[data-project-monogram]')).toBeNull();
        expect(container.querySelector('[data-project-source]')).toBeNull();
        expect(container.querySelector('.lucide-timer')).toBeNull();
        expect(screen.queryByRole('button', { name: '查看自动化任务' })).toBeNull();
        expect(screen.queryByRole('button', { name: '绑定自动化任务' })).toBeNull();

        // 不显示稍后处理、完成、更多、归档按钮；悬停不把时间槽隐藏。
        expect(container.querySelectorAll('button')).toHaveLength(0);
        if (variant === 'card') {
          expect(container.querySelector('.peer\\/card-actions')).toBeNull();
          expect(container.querySelector('[class*="group-hover/card:pr-"]')).toBeNull();
        } else {
          const infoSlot = container.querySelector<HTMLElement>('.group\\/slot')!;
          expect(infoSlot.querySelector('[class*="group-hover:opacity-0"]')).toBeNull();
          expect(infoSlot.querySelector('[class*="group-hover/card:opacity-0"]')).toBeNull();
        }

        // 右键菜单仍可用，且不包含稍后处理。
        const row = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!;
        fireEvent.contextMenu(row);
        const menu = screen.getByRole('menu');
        expect(within(menu).getByRole('menuitem', { name: '取消置顶' })).toBeTruthy();
        expect(within(menu).queryByText('ccAgent.sidebar.inbox.snooze')).toBeNull();
      },
    );

    it.each(['text', 'list', 'card'] as const)(
      '%s: 在「任务标识」里勾选项目图标后，收件箱置顶项行首 / 卡片底栏显示项目图标',
      (variant) => {
        withTaskInfoFields(['time', 'project'], () => {
          const { container, unmount } = renderVariant(variant, { inboxMode: true, hideInboxActions: true });
          expect(container.querySelector('[data-project-monogram]')).not.toBeNull();
          expect(container.querySelector('[data-project-source]')).toBeNull();
          unmount();
        });
      },
    );

    it.each(['text', 'list', 'card'] as const)(
      '%s: 已归档置顶项在收件箱模式下保留取消归档按钮',
      (variant) => {
        const archivedPinned: Session = { ...pinnedProjectTask, status: 'archived' };
        const { container } = renderVariant(variant, {
          session: archivedPinned,
          inboxMode: true,
          hideInboxActions: true,
        });
        expect(within(container).getByRole('button', { name: '取消归档' })).toBeTruthy();
        expect(within(container).queryByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeNull();
        expect(within(container).queryByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeNull();
        expect(within(container).queryByRole('button', { name: 'ccAgent.sidebar.sessionMenu.moreActions' })).toBeNull();
      },
    );

    // 测试价值
    // - 生产入口与可观察结果：真实渲染 SessionItem / SessionCard（text / list / card 三形态），
    //   验证收件箱里已断线的同账号远端任务右键菜单保留「稍后处理」、卡片悬停保留「完成」、
    //   离线完成后右键与悬停均允许「取消归档」，且置顶区与普通任务列表仍保持原写保护。
    // - Bug／规则依据：docs/product-rules/task-inbox.md「离线电脑任务的待同步处理」。
    // - 现有覆盖缺口：此前用例只验证了置顶区与在线任务，未覆盖断线远端任务在收件箱三形态下的右键菜单与卡片操作。
    // - 最小失败输入：带 deviceLinkDeviceId + deviceLinkConnectionStatus='disconnected' 的任务在 inboxMode=true 下右键。
    // - tier：unit（jsdom 组件渲染，复用本文件现有测试环境，无网络或磁盘 I/O）。
    describe('收件箱模式下的断线远端任务操作入口', () => {
      afterEach(() => {
        resetOfflineInboxIntents();
      });

      const disconnectedRemoteTask: Session = {
        ...baseSession,
        id: 'offline-inbox-task',
        title: '断线远端任务',
        pinnedAt: null,
        deviceLinkDeviceId: 'device-offline',
        deviceLinkConnectionStatus: 'disconnected',
      };

      // #15518: queued archive rows must explain the pending sync on hover. Previous
      // coverage checked only menu availability for inbox completion (jsdom unit).
      it.each(['text', 'list', 'card'] as const)(
        '%s: 普通已归档任务悬停显示离线归档待同步提示',
        async (variant) => {
          await queueOfflineSessionArchive('device-offline', disconnectedRemoteTask.id, disconnectedRemoteTask);
          const { container } = renderVariant(variant, {
            session: { ...disconnectedRemoteTask, status: 'archived' },
          });
          const row = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!;
          fireEvent.pointerOver(row);
          expect((await screen.findByRole('tooltip')).textContent).toBe('ccAgent.sidebar.inbox.pendingArchiveSync');
        },
      );

      it.each(['text', 'list', 'card'] as const)(
        // 2026-12-03 用户决定：离线电脑的任务可直接归档（离线意图，上线后补做）；置顶、重命名、删除仍需在线。
        '%s: 收件箱断线任务右键显示稍后处理与归档、悬停保留完成，其余写操作仍禁用',
        (variant) => {
          const onAction = vi.fn();
          const { container } = renderVariant(variant, {
            session: disconnectedRemoteTask,
            inboxMode: true,
            onAction,
          });

          const completeBtn = within(container).getByRole('button', {
            name: 'ccAgent.sidebar.inbox.complete',
          });
          fireEvent.click(completeBtn);
          expect(onAction).toHaveBeenCalledWith(disconnectedRemoteTask.id, 'complete');

          const row = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!;
          fireEvent.contextMenu(row);
          const menu = screen.getByRole('menu');
          expect(within(menu).getByText('ccAgent.sidebar.inbox.snooze')).toBeTruthy();
          for (const label of ['置顶', '重命名', '删除']) {
            expect(within(menu).getByRole('menuitem', { name: label }).getAttribute('aria-disabled')).toBe('true');
          }
          const archiveItem = within(menu).getByRole('menuitem', { name: '归档' });
          expect(archiveItem.getAttribute('aria-disabled')).toBeNull();
          fireEvent.click(archiveItem);
          expect(onAction).toHaveBeenCalledWith(disconnectedRemoteTask.id, 'archive');
        },
      );

      it.each(['text', 'list', 'card'] as const)(
        '%s: 置顶区与普通任务列表中的断线任务不开放右键稍后处理',
        (variant) => {
          const { container, unmount } = renderVariant(variant, {
            session: disconnectedRemoteTask,
            inboxMode: true,
            hideInboxActions: true,
          });
          fireEvent.contextMenu(container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!);
          expect(within(screen.getByRole('menu')).queryByText('ccAgent.sidebar.inbox.snooze')).toBeNull();
          unmount();

          const normal = renderVariant(variant, {
            session: disconnectedRemoteTask,
            inboxMode: false,
          });
          fireEvent.contextMenu(normal.container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!);
          expect(within(screen.getByRole('menu')).queryByText('ccAgent.sidebar.inbox.snooze')).toBeNull();
        },
      );

      it.each(['text', 'list', 'card'] as const)(
        '%s: 离线完成进入已处理的断线任务，悬停与右键均允许取消归档',
        async (variant) => {
          await act(async () => {
            await queueOfflineInboxComplete('device-offline', disconnectedRemoteTask.id, disconnectedRemoteTask);
          });
          const onAction = vi.fn();
          const offlineArchived: Session = {
            ...disconnectedRemoteTask,
            status: 'archived',
            archivedAt: '2026-12-02T08:00:00.000Z',
          };
          const { container } = renderVariant(variant, {
            session: offlineArchived,
            inboxMode: true,
            onAction,
          });

          expect(within(container).getByRole('button', { name: '取消归档' })).toBeTruthy();

          const row = container.querySelector<HTMLElement>('[data-sidebar-session-row="true"]')!;
          fireEvent.contextMenu(row);
          const menu = screen.getByRole('menu');
          const unarchiveItem = within(menu).getByRole('menuitem', { name: '取消归档' });
          expect(unarchiveItem.getAttribute('aria-disabled')).not.toBe('true');
          expect(within(menu).getByRole('menuitem', { name: '删除' }).getAttribute('aria-disabled')).toBe('true');
          fireEvent.click(unarchiveItem);
          expect(onAction).toHaveBeenCalledWith(offlineArchived.id, 'unarchive');
        },
      );
    });

    it.each(['text', 'list'] as const)(
      '%s: 协同任务图标等同于 Harness 图标，且项目分组内仍遵循项目图标开关',
      (variant) => {
        const orcaProjectTask: Session = {
          ...pinnedProjectTask,
          id: 'orca-lead-task',
          title: '多智能体协同任务',
          source: 'desktop',
          orcaRole: 'lead',
        };
        // 默认项目图标与 Harness 图标均关闭：协同图标与项目图标均隐藏。
        const { container, unmount } = renderVariant(variant, {
          session: orcaProjectTask,
          sourceLabel: undefined,
          inboxMode: false,
        });
        expect(container.querySelector('[data-project-monogram]')).toBeNull();
        expect(container.querySelector('.lucide-users-round')).toBeNull();
        unmount();

        // 勾选项目图标、不开 Harness 图标：即使在项目分组内（不传 sourceLabel），协同任务也显示项目图标、不显示协同图标。
        withTaskInfoFields(['time', 'project'], () => {
          const projectView = renderVariant(variant, {
            session: orcaProjectTask,
            sourceLabel: undefined,
            inboxMode: false,
          });
          expect(projectView.container.querySelector('[data-project-monogram]')).not.toBeNull();
          expect(projectView.container.querySelector('.lucide-users-round')).toBeNull();
          projectView.unmount();
        });

        // 显式开启 Harness 图标：协同任务显示 UsersRound 图标。
        withTaskInfoFields(['time', 'harness'], () => {
          const harnessView = renderVariant(variant, {
            session: orcaProjectTask,
            sourceLabel: undefined,
            inboxMode: false,
          });
          expect(harnessView.container.querySelector('.lucide-users-round')).not.toBeNull();
          harnessView.unmount();
        });
      },
    );

    it.each(['text', 'list', 'card'] as const)(
      '%s: 显示项目图标时，任务运行中直接在项目图标外呈现素雅细环，卡片模式不再并排重复转圈',
      (variant) => {
        // 默认不显示项目图标：运行中只由右侧状态槽呈现，不出现项目细环。
        const defaultRunningView = renderVariant(variant, {
          session: pinnedProjectTask,
          sourceLabel: 'Cindy',
          inboxMode: false,
          isRunning: true,
        });
        expect(defaultRunningView.container.querySelector('[data-project-icon-running="true"]')).toBeNull();
        expect(defaultRunningView.container.querySelectorAll('[data-sidebar-right-status="running"]')).toHaveLength(1);
        defaultRunningView.unmount();

        withTaskInfoFields(['time', 'project'], () => {
          const runningView = renderVariant(variant, {
            session: pinnedProjectTask,
            sourceLabel: 'Cindy',
            inboxMode: false,
            isRunning: true,
          });
          const ring = runningView.container.querySelector('[data-project-icon-running="true"]');
          expect(ring).not.toBeNull();
          expect(ring?.getAttribute('data-size')).toBe(variant === 'card' ? 'sm' : null);
          expect(runningView.container.querySelectorAll('[data-sidebar-right-status="running"]')).toHaveLength(1);
          if (variant === 'card') {
            expect(runningView.container.querySelector('.lucide-loader-circle')).toBeNull();
          }
          runningView.unmount();

          const idleView = renderVariant(variant, {
            session: pinnedProjectTask,
            sourceLabel: 'Cindy',
            inboxMode: false,
            isRunning: false,
          });
          expect(idleView.container.querySelector('[data-project-icon-running="true"]')).toBeNull();
          idleView.unmount();

          // 对话型任务显示左侧对话图标时，运行中走常规 Thinking Orange 呼吸态，不套项目细环。
          const dialogueTask: Session = {
            ...pinnedProjectTask,
            id: 'pinned-dialogue-running',
            workspaceKind: 'dialogue',
            workingDir: '',
          };
          const dialogueView = renderVariant(variant, {
            session: dialogueTask,
            sourceLabel: undefined,
            inboxMode: true,
            isRunning: true,
          });
          expect(dialogueView.container.querySelector('[data-project-icon-running="true"]')).toBeNull();
          expect(dialogueView.container.querySelector('.session-status-breathing')).not.toBeNull();
          dialogueView.unmount();
        });
      },
    );
  });
});
