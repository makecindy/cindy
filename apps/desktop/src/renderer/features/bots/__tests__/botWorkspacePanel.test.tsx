// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：伙伴工作区投影（useBotWorkspaceData / classifyBotWorkspaceTasks）、
 *   右侧栏「近况」页签（BotGlanceTabBody 一级概览 ↔ 二级面板内任务详情 BotTaskDetailPane）、
 *   左侧栏伙伴行下二级任务（BotSidebarNestedTasks）点击不跳离主对话。
 * - 规则依据：3 Harness（Claude Code / Codex / Pi）+ 远程设备任务统一按 attention/running 分桶；
 *   二级面板嵌入原生 CCAgentSessionView（navigationMode="sidebar-embedded"）承载真实进展与直回。
 * - tier：unit（jsdom）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { botTaskLiveDetail, classifyBotWorkspaceTasks } from '../useBotWorkspaceData';
import { resolveEmbeddedSidebarHost } from '@/features/right-sidebar/lib/embeddedSidebarHost';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  openBotGlanceTab: vi.fn(async () => 'tab-1'),
  patchState: vi.fn(),
  sessions: [] as Session[],
  remoteSessions: [] as Session[],
  attention: new Map<string, 'done' | 'awaiting' | 'error'>(),
  runningIds: new Set<string>(),
  islandMap: new Map<string, { sessionId: string; phase: string; compactDetail?: string; workingPhase?: string; startedAtMs?: number | null }>(),
  embeddedProps: [] as Array<Record<string, unknown>>,
  pin: vi.fn(),
  clearSessionAttention: vi.fn(),
  runningSnapshot: new Map<string, Record<string, unknown>>(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'count' in options ? `${key}:${String(options.count)}` : key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/features/scheduler/hooks/useSchedules', () => ({
  useSchedules: () => ({ schedules: [], loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('../botImConnectionClient', () => ({
  useBotImConnections: () => ({ payload: { connections: [] }, loading: false, apply: vi.fn() }),
}));
vi.mock('@/features/cc-agent/hooks/workerProjectionStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/cc-agent/hooks/workerProjectionStore')>()),
  useWorkerProjectionOwner: () => {},
  useWorkerProjection: () => ({ workers: [] }),
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => h.navigate,
  useLocation: () => ({ pathname: '/bots/bot-1/session/root-s1', search: '', hash: '' }),
  useInRouterContext: () => true,
  MemoryRouter: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'local-device' }));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: h.sessions, patchLocal: vi.fn(), refreshSessions: vi.fn() }),
}));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  PluginUiSlot: ({ position, sessionId }: { position: string; sessionId: string }) => (
    <div data-testid={`plugin-ui-slot-${position}`} data-session-id={sessionId} />
  ),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));
vi.mock('@/features/cc-agent/hooks/useSessionLifecycleActions', () => ({
  useSessionLifecycleActions: () => ({
    runSessionAction: vi.fn(async () => undefined),
    unarchiveSession: vi.fn(async () => undefined),
  }),
}));
vi.mock('@/features/cc-agent/sidebar/SessionTaskMenu', () => ({
  SessionTaskMenu: () => null,
}));
vi.mock('@/features/cc-agent/SessionRenameInput', () => ({
  SessionRenameInput: () => null,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => h.remoteSessions,
  remoteProjectsStore: {
    getSessionDeviceId: (id: string) => h.remoteSessions.find((s) => s.id === id)?.deviceLinkDeviceId,
    pinSessionOrigin: h.pin,
    subscribe: () => () => undefined,
    getSnapshot: () => ({}),
  },
}));
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: async () => 'done',
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [{ deviceId: 'local-device', name: 'Mac Studio', isSelf: true }],
}));
vi.mock('@/features/cc-agent/hooks/useSessionDisplayRunningState', () => ({
  useSessionDisplayRunningState: () => ({ displayRunningSessionIds: h.runningIds }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: () => () => {},
    getRunningSnapshot: () => h.runningSnapshot,
  },
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  useSessionAttentionKinds: () => h.attention,
  useSessionAttentionKind: (sessionId: string) => h.attention.get(sessionId),
  clearSessionAttention: (...args: unknown[]) => h.clearSessionAttention(...args),
}));
vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivityMap: () => h.islandMap,
  useLocalTurnInboxPolicies: () => new Map(),
}));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({ registerPrConsumer: () => () => undefined }),
  usePrRefsForSessions: () => [],
  usePrRefsForSession: () => [],
  usePrStatuses: () => ({ statuses: new Map(), successfulStatuses: new Map() }),
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: async (id: string) => `/cc-agent/${id}`,
}));
vi.mock('../botFollowScopes', () => ({
  useTaskCreatorIndex: () => new Map([['creator:["local","bot-1"]', new Set(['local:bot-1'])]]),
  matchesTaskCreators: () => true,
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => [{ id: 'bot-1', name: 'Cindy', sessions: [{ id: 'root-s1', role: 'canonical' }] }],
  useBotUnreadCounts: () => ({}),
}));
vi.mock('../useRemoteBots', () => ({
  useRemoteBots: () => [],
  useRemoteCindyIds: () => new Set<string>(),
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => ({ enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] }),
}));
vi.mock('../botDelegationHistory', () => ({ useBotDelegationRecords: () => [] }));
vi.mock('../BotAvatar', () => ({ BotAvatar: () => <span data-testid="bot-avatar" /> }));
vi.mock('../BotGlancePopover', () => ({ BotGlanceComputers: () => <div data-testid="bot-computers" /> }));
vi.mock('../BotHomeComputerSetting', () => ({
  HomeSwitchConfirm: () => null,
  useCompanionHomeSwitch: () => ({
    home: 'local',
    homeName: 'Mac Studio',
    choices: { mode: 'ready', targets: [] },
    choicesFailed: false,
    movable: true,
    load: vi.fn(),
    targetName: (target: { name: string }) => target.name,
    setError: vi.fn(),
    setPending: vi.fn(),
  }),
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: (props: Record<string, unknown>) => {
    h.embeddedProps.push(props);
    return <div data-testid="embedded-session-view" data-session-id={String(props.sessionIdProp)} />;
  },
}));
vi.mock('@/features/right-sidebar/lib/openBotGlanceTab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/right-sidebar/lib/openBotGlanceTab')>();
  return {
    ...actual,
    openBotGlanceTab: h.openBotGlanceTab,
  };
});

const { BotGlanceTabBody } = await import('../../right-sidebar/plugins/bot-glance/BotGlanceTabBody');
const {
  BotIconStripActiveTasks,
  BotNestedExpandToggle,
  BotSidebarNestedTasks,
} = await import('../BotSidebarNestedTasks');

function makeSession(overrides: Partial<Session> & { id: string; title: string }): Session {
  return {
    agentKind: 'cc',
    status: 'active',
    createdAt: '2026-12-06T09:00:00Z',
    updatedAt: '2026-12-06T10:00:00Z',
    workingDir: '/tmp/project',
    ...overrides,
  } as Session;
}

beforeEach(() => {
  h.sessions = [];
  h.remoteSessions = [];
  h.attention = new Map();
  h.runningIds = new Set();
  h.islandMap = new Map();
  h.runningSnapshot = new Map();
  h.embeddedProps = [];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('classifyBotWorkspaceTasks', () => {
  it('limits archived history without losing older active inbox/working tasks or remote unread project completions', () => {
    const old = '2026-12-01T09:00:00Z';
    const running = makeSession({ id: 'old-running', title: 'Running', userSendAt: old, updatedAt: old });
    const remote = makeSession({ id: 'remote-done', title: 'Remote done', deviceLinkDeviceId: 'mac-2', workingDir: '/repo/project', userSendAt: old, updatedAt: old, lastTurnEndedAt: Date.parse(old) });
    const history = ['one', 'two'].map(id => makeSession({ id, title: id, status: 'archived', userSendAt: old, updatedAt: '2026-12-05T09:00:00Z' }));
    const classify = (attention: boolean) => classifyBotWorkspaceTasks(
      [...history, running, remote], new Set([running.id]), new Map(), new Map(),
      (sessionId, deviceId) => deviceId === 'mac-2' && sessionId === remote.id
        ? { sessionId, phase: 'completed', attention, compactDetail: '' } : null,
      undefined, 1,
    );
    const fresh = classify(true);
    expect(fresh.sidebarTasks.map(({ session }) => session.id)).toEqual([remote.id, running.id]);
    expect(fresh.inbox.map(({ session }) => session.id)).toEqual([remote.id]);
    expect(fresh.inbox[0]?.unreadDone).toBe(true);
    expect(fresh.archived).toHaveLength(1);
    expect(classify(false).inbox[0]?.unreadDone).toBe(false);
  });

  it('groups tasks across CC / Codex / Pi into native Inbox buckets (inbox, working, snoozed, archived)', () => {
    const botWorkspace = '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const errTask = makeSession({ id: 't-err', title: 'Fix CI', agentKind: 'codex', userSendAt: '2026-12-06T09:30:00Z', updatedAt: '2026-12-06T09:30:00Z' });
    const waitTask = makeSession({ id: 't-wait', title: 'Confirm migration', agentKind: 'cc', userSendAt: '2026-12-06T09:50:00Z', updatedAt: '2026-12-06T09:50:00Z' });
    const runTask = makeSession({ id: 't-run', title: 'Run Pi analysis', agentKind: 'pi', userSendAt: '2026-12-06T09:45:00Z', updatedAt: '2026-12-06T09:45:00Z' });
    const pendingTask = makeSession({ id: 't-pending', title: 'Draft notes', agentKind: 'cc', workingDir: '/repo/cindy', userSendAt: '2026-12-06T09:20:00Z', lastTurnEndedAt: 1765012800000, updatedAt: '2026-12-06T09:20:00Z' });
    const snoozedTask = makeSession({ id: 't-snooze', title: 'Later follow-up', agentKind: 'cc', snoozedUntil: '2099-12-07T00:00:00Z', snoozedAt: '2026-12-06T09:10:00Z', updatedAt: '2026-12-06T09:10:00Z' });
    const ownSettledTask = makeSession({ id: 't-own-settled', title: 'Bot workspace summary', agentKind: 'cc', workingDir: botWorkspace, userSendAt: '2026-12-06T09:05:00Z', updatedAt: '2026-12-06T09:05:00Z' });
    const archivedTask = makeSession({ id: 't-arch', title: 'Old sync', status: 'archived', userSendAt: '2026-12-06T10:05:00Z', updatedAt: '2026-12-06T10:05:00Z' });

    const summary = classifyBotWorkspaceTasks(
      [archivedTask, ownSettledTask, snoozedTask, pendingTask, runTask, waitTask, errTask],
      new Set(['t-run']),
      new Map([
        ['t-err', 'error'],
        ['t-wait', 'awaiting'],
        ['t-pending', 'done'],
      ]),
      new Map([['t-run', { sessionId: 't-run', phase: 'running', compactDetail: 'Running vitest' } as never]]),
      () => null,
    );

    expect(summary.inbox.map((item) => [item.session.id, item.status])).toEqual([
      ['t-wait', 'awaiting'],
      ['t-err', 'error'],
      ['t-pending', 'pending'],
    ]);
    expect(summary.working.map((item) => [item.session.id, item.status])).toEqual([
      ['t-run', 'running'],
    ]);
    expect(summary.working[0]?.compactDetail).toBe('Running vitest');
    expect(summary.snoozed.map((item) => [item.session.id, item.status])).toEqual([
      ['t-snooze', 'snoozed'],
    ]);
    expect(summary.archived.map((item) => [item.session.id, item.status])).toEqual([
      ['t-arch', 'done'],
      ['t-own-settled', 'done'],
    ]);
    expect(summary.unreadDoneCount).toBe(1);
  });

  it('derives sidebarTasks strictly from Inbox 待处理 + 进行中 so settled teammate tasks and archived tasks recede from the left sidebar', () => {
    const botWorkspace = '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const runningTask = makeSession({ id: 't-run', title: 'Running check', workingDir: botWorkspace, userSendAt: '2026-12-06T09:50:00Z' });
    const waitingTask = makeSession({ id: 't-wait', title: 'Waiting confirmation', workingDir: botWorkspace, userSendAt: '2026-12-06T09:48:00Z' });
    const settledTeammateTask = makeSession({ id: 't-settled', title: 'Old read summary', workingDir: botWorkspace, userSendAt: '2026-12-01T09:00:00Z', lastTurnEndedAt: 1764580000000 });
    const userProjectTask = makeSession({ id: 't-proj', title: 'Repo PR task', workingDir: '/Users/alice/projects/cindy', userSendAt: '2026-12-05T09:00:00Z', lastTurnEndedAt: 1764920000000 });
    const archivedProjectTask = makeSession({ id: 't-arch', title: 'Archived repo task', status: 'archived', workingDir: '/Users/alice/projects/cindy', userSendAt: '2026-12-04T09:00:00Z' });

    const summary = classifyBotWorkspaceTasks(
      [runningTask, waitingTask, settledTeammateTask, userProjectTask, archivedProjectTask],
      new Set(['t-run']),
      new Map([['t-wait', 'awaiting']]),
      new Map(),
      () => null,
    );

    // Settled teammate-workspace task & archived task recede out of sidebarTasks,
    // while remaining visible in Right Panel `archived`.
    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual([
      't-wait',
      't-proj',
      't-run',
    ]);
    expect(summary.archived.map((item) => item.session.id)).toContain('t-settled');
    expect(summary.archived.map((item) => item.session.id)).toContain('t-arch');
  });

  it('classifies live local pending interactions (AskUser / Permission / PlanReview / local needs-interaction) as awaiting even while running or without attention store entry', () => {
    const askTask = makeSession({ id: 't-ask', title: 'Ask user question', agentKind: 'cc', userSendAt: '2026-12-06T09:55:00Z' });
    const permTask = makeSession({ id: 't-perm', title: 'Approve bash command', agentKind: 'codex', userSendAt: '2026-12-06T09:50:00Z' });
    const islandWaitTask = makeSession({ id: 't-island-wait', title: 'Review plan', agentKind: 'pi', userSendAt: '2026-12-06T09:45:00Z' });
    const interruptedTask = makeSession({
      id: 't-interrupted',
      title: 'Interrupted turn',
      agentKind: 'cc',
      userSendAt: '2026-12-06T09:40:00Z',
      interruptedTurnStartedAt: 1765012000000,
    });

    const summary = classifyBotWorkspaceTasks(
      [askTask, permTask, islandWaitTask, interruptedTask],
      new Set(['t-ask', 't-perm']),
      new Map(),
      new Map([['t-island-wait', { sessionId: 't-island-wait', phase: 'needs-interaction' } as never]]),
      () => null,
      new Map([
        ['t-ask', { isRunning: true, hasError: false, hasPendingAskUser: true, hasPendingPermission: false, hasPendingPlanReview: false, hasPendingPluginSetup: false }],
        ['t-perm', { isRunning: true, hasError: false, hasPendingAskUser: false, hasPendingPermission: true, hasPendingPlanReview: false, hasPendingPluginSetup: false }],
      ]),
    );

    expect(summary.inbox.map((item) => [item.session.id, item.status])).toEqual([
      ['t-ask', 'awaiting'],
      ['t-perm', 'awaiting'],
      ['t-island-wait', 'awaiting'],
      ['t-interrupted', 'error'],
    ]);
    expect(summary.working).toHaveLength(0);
    // Awaiting tasks must not display a contradictory "processing..." live detail even while isRunning=true.
    const tMock = ((key: string) => key) as never;
    expect(botTaskLiveDetail(summary.inbox[0]!, tMock)).toBeNull();
    expect(botTaskLiveDetail({ status: 'running', workingPhase: 'thinking' }, tMock)).toBeTruthy();
  });
});

describe('BotGlanceTabBody Level-1 and Level-2', () => {
  const ctx = {
    tabId: 'tab-glance',
    sessionId: 'root-s1',
    workdir: '/tmp',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    patchState: h.patchState,
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: () => () => {},
  };

  it('renders native Inbox sections (inbox, working, archived) with distinct status glyphs and drills into Level-2', () => {
    h.sessions = [
      makeSession({ id: 't-err', title: 'Fix failing CI', agentKind: 'codex', userSendAt: '2026-12-06T09:50:00Z' }),
      makeSession({ id: 't-1', title: 'Investigate Safari tap', agentKind: 'codex', userSendAt: '2026-12-06T09:40:00Z' }),
      makeSession({ id: 't-2', title: 'Write regression test', agentKind: 'pi', userSendAt: '2026-12-06T09:30:00Z' }),
      makeSession({ id: 't-3', title: 'Fix dark mode border', agentKind: 'cc', status: 'archived', userSendAt: '2026-12-06T09:10:00Z', lastTurnEndedAt: 1765012000000 }),
    ];
    h.attention.set('t-err', 'error');
    h.attention.set('t-1', 'awaiting');
    h.runningIds.add('t-2');

    render(
      <BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: null }}
        ctx={ctx}
        active
        shellVisible
      />,
    );

    expect(screen.getByTestId('bot-glance-panel')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-section-inbox')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-section-working')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-section-archived')).toBeTruthy();

    const rows = screen.getAllByTestId('bot-glance-panel-task');
    expect(rows.map((el) => el.getAttribute('data-task-status'))).toEqual([
      'error',
      'awaiting',
      'running',
      'done',
    ]);

    fireEvent.click(screen.getByText('Investigate Safari tap'));

    expect(h.patchState).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedTaskId: 't-1',
        selectedTaskDeviceId: null,
      }),
    );
  });

  it('embeds native CCAgentSessionView in Level-2 with metadata dl, no add-worker CTA in narrow pane, Back, Escape, and prev/next stepping', () => {
    h.sessions = [
      makeSession({ id: 't-1', title: 'Investigate Safari tap', agentKind: 'codex', userSendAt: '2026-12-06T09:40:00Z', workingDir: '/repo/cindy' }),
      makeSession({ id: 't-2', title: 'Write regression test', agentKind: 'pi', userSendAt: '2026-12-06T09:30:00Z' }),
    ];

    render(
      <BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: 't-1' }}
        ctx={ctx}
        active
        shellVisible
      />,
    );

    expect(screen.getByTestId('bot-glance-task-detail')).toBeTruthy();
    expect(screen.getByTestId('bot-detail-metadata')).toBeTruthy();
    expect(screen.getByTestId('plugin-ui-slot-session.header').getAttribute('data-session-id')).toBe('t-1');
    expect(screen.getByTestId('bot-glance-task-menu')).toBeTruthy();
    expect(resolveEmbeddedSidebarHost('t-1')).toBe('root-s1');
    expect(screen.queryByTestId('bot-detail-add-worker')).toBeNull();
    expect(screen.getByTestId('embedded-session-view').getAttribute('data-session-id')).toBe('t-1');
    expect(h.embeddedProps.at(-1)).toMatchObject({
      sessionIdProp: 't-1',
      compact: true,
      compactToolbar: true,
      embeddedDetail: true,
      navigationMode: 'sidebar-embedded',
      sidebarTargetSessionId: 'root-s1',
      viewVisible: true,
    });

    fireEvent.click(screen.getByLabelText('bots.workspace.nextTask'));
    expect(h.patchState).toHaveBeenCalledWith(expect.objectContaining({ selectedTaskId: 't-2' }));

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(h.patchState).toHaveBeenCalledWith(expect.objectContaining({ selectedTaskId: null }));
  });

  it('clears passive done attention when viewing a completed task in Level-2, but preserves awaiting/error and blocks Esc during awaiting prompts', () => {
    h.sessions = [
      makeSession({ id: 't-done', title: 'Completed task', agentKind: 'codex', userSendAt: '2026-12-06T09:40:00Z', lastTurnEndedAt: 1765012000000 }),
      makeSession({ id: 't-wait', title: 'Needs answer', agentKind: 'cc', userSendAt: '2026-12-06T09:50:00Z' }),
      makeSession({ id: 't-err', title: 'Failed task', agentKind: 'cc', userSendAt: '2026-12-06T09:55:00Z' }),
    ];
    h.attention.set('t-done', 'done');
    h.attention.set('t-wait', 'awaiting');
    h.attention.set('t-err', 'error');

    const { rerender } = render(
      <BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: 't-done' }}
        ctx={ctx}
        active
        shellVisible
      />,
    );
    expect(h.clearSessionAttention).toHaveBeenCalledWith('t-done', { intent: 'passive' });

    h.clearSessionAttention.mockClear();
    h.patchState.mockClear();
    rerender(
      <BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: 't-wait' }}
        ctx={ctx}
        active
        shellVisible
      />,
    );
    expect(h.clearSessionAttention).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(h.patchState).not.toHaveBeenCalled();

    rerender(
      <BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: 't-err' }}
        ctx={ctx}
        active
        shellVisible
      />,
    );
    expect(h.clearSessionAttention).not.toHaveBeenCalled();
  });

  it('switches cleanly between the 3 in-panel sub-tabs without a duplicate outputs tab', () => {
    render(
      <BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', activeSubTab: 'overview', selectedTaskId: null }}
        ctx={ctx}
        active
        shellVisible
      />,
    );

    expect(screen.getByTestId('bot-glance-subtabs')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-automations')).toBeTruthy();
    expect(screen.queryByTestId('bot-glance-subtab-outputs')).toBeNull();

    fireEvent.click(screen.getByTestId('bot-glance-subtab-channels'));
    expect(h.patchState).toHaveBeenCalledWith(expect.objectContaining({ activeSubTab: 'channels' }));

    fireEvent.click(screen.getByTestId('bot-glance-subtab-memory'));
    expect(h.patchState).toHaveBeenCalledWith(expect.objectContaining({ activeSubTab: 'memory' }));
  });
});

describe('BotSidebarNestedTasks', () => {
  it('renders only active Inbox sidebarTasks (inbox + working) without a redundant home-chat row, and opens tasks in Level-2', () => {
    const botWorkspace = '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const t1 = makeSession({ id: 't-1', title: 'Fix checkout button', agentKind: 'cc', workingDir: botWorkspace, userSendAt: '2026-12-06T09:40:00Z' });
    const t2 = makeSession({ id: 't-2', title: 'Settled summary', agentKind: 'codex', workingDir: botWorkspace, userSendAt: '2026-12-06T09:10:00Z', lastTurnEndedAt: 1765012000000 });
    const t3 = makeSession({ id: 't-3', title: 'Fresh unread report', agentKind: 'codex', workingDir: '/Users/alice/projects/app', userSendAt: '2026-12-06T09:20:00Z', lastTurnEndedAt: 1765012500000 });
    const summary = classifyBotWorkspaceTasks(
      [t1, t2, t3],
      new Set(['t-1']),
      new Map([['t-3', 'done']]),
      new Map(),
      () => null,
    );

    const { container } = render(
      <BotSidebarNestedTasks
        bot={{ id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' }}
        partnerRoute="/bots/bot-1/session/root-s1"
        partnerSelected
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId="t-1"
        now={Date.now()}
      />,
    );

    expect(screen.queryByTestId('bot-nested-home-chat')).toBeNull();
    expect(container.innerHTML).not.toContain('border-l');

    // Settled bot-workspace t-2 recedes out of the left sidebar; Inbox pending t-3 & running t-1 stay visible.
    const rows = screen.getAllByTestId('bot-nested-task-row');
    expect(rows.map((el) => el.getAttribute('data-task-status'))).toEqual(['pending', 'running']);
    expect(screen.queryByText('Settled summary')).toBeNull();

    fireEvent.click(screen.getByText('Fix checkout button'));
    // Already on this partner's main chat (`partnerSelected`): MUST NOT re-navigate (zero page refresh!).
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.openBotGlanceTab).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'root-s1',
        selectedTaskId: 't-1',
      }),
    );
  });

  it('returns null when all partner tasks are settled (idle partner remains a single clean row)', () => {
    const botWorkspace = '/Users/chris/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const settled = makeSession({ id: 't-settled', title: 'Old done task', workingDir: botWorkspace, userSendAt: '2026-12-01T09:00:00Z', lastTurnEndedAt: 1764580000000 });
    const summary = classifyBotWorkspaceTasks([settled], new Set(), new Map(), new Map(), () => null);

    const { container } = render(
      <BotSidebarNestedTasks
        bot={{ id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' }}
        partnerRoute="/bots/bot-1/session/root-s1"
        partnerSelected
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('renders BotNestedExpandToggle only when count > 0 and stops propagation on click', () => {
    const onParentClick = vi.fn();
    const onToggle = vi.fn();
    const { rerender } = render(
      <div onClick={onParentClick}>
        <BotNestedExpandToggle expanded count={0} onToggle={onToggle} />
      </div>,
    );
    expect(screen.queryByTestId('bot-nested-toggle')).toBeNull();

    rerender(
      <div onClick={onParentClick}>
        <BotNestedExpandToggle expanded count={2} onToggle={onToggle} />
      </div>,
    );
    fireEvent.click(screen.getByTestId('bot-nested-toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('navigates directly to the partner route when clicking a nested task from another view', () => {
    const t1 = makeSession({ id: 't-1', title: 'Fix checkout button', agentKind: 'cc', userSendAt: '2026-12-06T09:40:00Z' });
    const summary = classifyBotWorkspaceTasks([t1], new Set(['t-1']), new Map(), new Map(), () => null);

    render(
      <BotSidebarNestedTasks
        bot={{ id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' }}
        partnerRoute="/bots/bot-1/session/root-s1"
        partnerRouteState={{ botDirectEntry: true }}
        partnerSelected={false}
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />,
    );

    fireEvent.click(screen.getByText('Fix checkout button'));
    expect(h.navigate).toHaveBeenCalledWith('/bots/bot-1/session/root-s1', {
      state: { botDirectEntry: true },
    });
    expect(h.openBotGlanceTab).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'root-s1',
        selectedTaskId: 't-1',
      }),
    );
  });

  it('renders collapsible active partner tasks under Avatar Mode (BotIconStripActiveTasks) and drills into Level-2', () => {
    const t1 = makeSession({ id: 't-run', title: 'Build preview', agentKind: 'codex', userSendAt: '2026-12-06T09:50:00Z' });
    const summary = classifyBotWorkspaceTasks([t1], new Set(['t-run']), new Map(), new Map(), () => null);
    const onToggle = vi.fn();

    const { rerender, container } = render(
      <BotIconStripActiveTasks
        entries={[]}
        expanded
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={onToggle}
      />,
    );
    expect(container.firstChild).toBeNull();

    rerender(
      <BotIconStripActiveTasks
        entries={[
          {
            partnerKey: 'local:bot-1',
            bot: { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' },
            partnerRoute: '/bots/bot-1/session/root-s1',
            partnerSelected: false,
            cloudHome: false,
            item: summary.sidebarTasks[0]!,
          },
        ]}
        expanded
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={onToggle}
      />,
    );

    expect(screen.getByTestId('bot-icons-active-tasks')).toBeTruthy();
    fireEvent.click(screen.getByTestId('bot-icons-active-toggle'));
    expect(onToggle).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText('Build preview'));
    expect(h.navigate).toHaveBeenCalledWith('/bots/bot-1/session/root-s1');
    expect(h.openBotGlanceTab).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'root-s1',
        selectedTaskId: 't-run',
      }),
    );
  });
});
