// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { sharedTaskGuestPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Schedule } from '@cindy/maker-scheduler';
import type { SessionPrRef } from '@cindy/maker-shared';
import type { HostProjectAliasesSnapshot, ProjectAliasesByDevice } from '@cindy/maker-shared/project-alias-sync';
import { UnavailableWorktreeProvider } from '@/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import * as archiveScheduleWarning from '@/features/scheduler/lib/archiveScheduleWarning';
import type { Session } from '@/lib/ccAgent.types';
import type { RunSessionActionOptions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import * as sessionService from '@/lib/sessionService';
import * as roster from '@/cindy-brain/useInstalledGhosts';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import * as pluginUi from '@/cindy-brain/PluginUiView';
import * as pluginControls from '@/cindy-brain/pluginUiControls';
import * as runtime from '@/cindy-brain/runtimeStates';
import { botTaskLiveDetail, classifyBotWorkspaceTasks, collectGroupAssistantSessions, useBotNestedTasksMap } from '../useBotWorkspaceData';
import { useTaskInboxClock } from '@/features/cc-agent/sidebar/useInboxUnread';
import { usePartnerInboxTaskAction } from '@/features/cc-agent/hooks/usePartnerInboxTaskAction';
import { projectIdentityKeyForSession } from '@/features/cc-agent/lib/projectGrouping';
import { botTaskStatusLabelKey } from '../botTaskStatusLabel';
import { parseQualifiedSessionRef } from '../botFollowScopes';
import { isTabKindDetachable } from '@/features/right-sidebar/registry';
import { buildSessionCreatedBy, parseSessionCreatedBy } from '../../../../shared/sessionOrigin';
import { resolveEmbeddedSidebarHost } from '@/features/right-sidebar/lib/embeddedSidebarHost';
import { registerSessionMenuActions } from '@/features/cc-agent/sidebar/sessionMenuActionsStore';
import {
  getOfflineInboxIntent,
  queueOfflineSessionArchive,
  resetOfflineInboxIntents,
} from '@/features/device-link/offlineInboxIntentsStore';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  openBotGlanceTab: vi.fn(async () => 'tab-1'),
  patchState: vi.fn(),
  sessions: [] as Session[],
  sessionsLoading: false,
  realCreators: false,
  discoverySettled: true,
  remoteLoading: new Set<string>(),
  remoteSessions: [] as Session[],
  attention: new Map<string, 'done' | 'awaiting' | 'error'>(),
  runningIds: new Set<string>(),
  islandMap: new Map<string, { sessionId: string; phase: string; compactDetail?: string; workingPhase?: string; startedAtMs?: number | null }>(),
  embeddedProps: [] as Array<Record<string, unknown>>,
  pin: vi.fn(),
  preflight: vi.fn(async () => 'clean'),
  runSessionAction: vi.fn<(id: string, action: string, options?: RunSessionActionOptions) => Promise<boolean | undefined>>(async () => undefined),
  unarchiveSession: vi.fn(async () => undefined),
  bindingState: vi.fn<() => Promise<'attached' | 'unbound'>>(async () => 'unbound'),
  clearSessionAttention: vi.fn(),
  clearSystemSessionAttention: vi.fn(),
  clearSessionAttentionMany: vi.fn(),
  releaseManualUnreadHold: vi.fn(),
  runningSnapshot: new Map<string, Record<string, unknown>>(),
  prRefs: [] as SessionPrRef[],
  schedules: [] as Schedule[],
  autoRunsFor: (): undefined => undefined,
  mainViewMode: vi.fn((): { mode: 'text' | 'list' } => ({ mode: 'list' })),
  showPrInfo: false,
  showProjectName: false,
  localProjectInfo: undefined as HostProjectAliasesSnapshot | undefined,
  remoteProjectInfo: new Map() as ProjectAliasesByDevice,
  unregisterPr: vi.fn(),
  registerPr: vi.fn(),
  followedIds: new Set<string>(),
  archiveBlockedByRunning: vi.fn(() => false),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, options?: string | Record<string, unknown>) =>
      typeof options === 'object' && 'count' in options
        ? `${key}:${String(options.count)}`
        : typeof options === 'object' && 'device' in options
          ? `${key}:${String(options.device)}`
          : key,
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/features/scheduler/hooks/useSchedules', () => ({
  useSchedules: () => ({ schedules: h.schedules, loading: false, error: null, refresh: vi.fn() }),
}));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/scheduler/lib/scheduleSessionBinding')>()),
  useActiveFollowUpSessions: (sessions: readonly Session[]) =>
    new Set(sessions.filter(session => h.followedIds.has(session.id))),
}));
vi.mock('@/features/scheduler/lib/inboxAutoRuns', () => ({ useInboxAutoRuns: () => h.autoRunsFor }));
vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarMainViewMode: h.mainViewMode,
}));
vi.mock('@/features/cc-agent/hooks/useTaskInfoFields', () => ({
  useTaskInfoFields: (mode?: string) => ({
    fields: mode === 'inbox'
      ? [...(h.showPrInfo ? ['pr'] : []), ...(h.showProjectName ? ['projectName'] : [])]
      : [],
  }),
}));
vi.mock('@/features/cc-agent/hooks/useProjectInfo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/cc-agent/hooks/useProjectInfo')>()),
  useAllProjectInfo: () => ({ local: h.localProjectInfo, remote: h.remoteProjectInfo }),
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
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => h.navigate,
  useLocation: () => ({ pathname: '/bots/bot-1/session/root-s1', search: '', hash: '' }),
  useInRouterContext: () => true,
  MemoryRouter: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthDeviceId: () => 'local-device',
  useAuth: () => ({ dataOwnerId: 'fixture-owner', isAuthenticated: true }),
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: h.sessions, isLoading: h.sessionsLoading, patchLocal: vi.fn(), refreshSessions: vi.fn() }),
}));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  readPluginUiEntries: () => [],
  PluginUiSlot: ({ position, sessionId }: { position: string; sessionId: string }) => (
    <div data-testid={`plugin-ui-slot-${position}`} data-session-id={sessionId} />
  ),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
  useOptionalConfirmDialog: () => null,
}));
vi.mock('@/features/cc-agent/hooks/useSessionLifecycleActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/cc-agent/hooks/useSessionLifecycleActions')>();
  return {
    ...actual,
    useSessionLifecycleActions: () => ({
      ...actual.useSessionLifecycleActions({ includeArchived: 'all' }),
      runSessionAction: h.runSessionAction,
      unarchiveSession: h.unarchiveSession,
      archiveBlockedByRunning: h.archiveBlockedByRunning,
    }),
  };
});
vi.mock('@/lib/worktreeRemovalWarning', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/worktreeRemovalWarning')>()),
  resolveWorktreeRemovalPreflight: h.preflight,
}));
vi.mock('@/features/cc-agent/lib/sessionBindingAction', () => ({
  readBindingActionState: h.bindingState,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => h.remoteSessions,
  useRemoteInitialDiscoverySettled: () => h.discoverySettled,
  useRemoteBootstrapLoadingDeviceIds: () => h.remoteLoading,
  useRemoteSessionScheduleInfo: () => undefined,
  useRemoteSessionScheduleBindings: () => [],
  remoteProjectsStore: {
    getSessionDeviceId: (id: string) => h.remoteSessions.find((s) => s.id === id)?.deviceLinkDeviceId,
    getVisibleMergedRemoteSessions: () => h.remoteSessions,
    pinSessionOrigin: h.pin,
    getDeviceSessions: (id: string) => h.remoteSessions.filter((s) => s.deviceLinkDeviceId === id),
    getSessionScheduleBindings: () => [],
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
    hasQueuedInput: () => false,
    hasPausedQueue: () => false,
  },
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  getSessionAttentionKind: (sessionId: string) => h.attention.get(sessionId),
  getSessionAttentionKinds: () => h.attention,
  subscribeSessionAttention: () => () => {},
  useSessionAttentionKinds: () => h.attention,
  useSessionAttentionKind: (sessionId: string) => h.attention.get(sessionId),
  clearSessionAttention: (...args: unknown[]) => h.clearSessionAttention(...args),
  clearSystemSessionAttention: (...args: unknown[]) => h.clearSystemSessionAttention(...args),
  clearSessionAttentionMany: (...args: unknown[]) => h.clearSessionAttentionMany(...args),
  markSessionUnread: vi.fn(() => true),
  registerActiveViewedSession: vi.fn(() => () => undefined),
  releaseManualUnreadHold: (...args: unknown[]) => h.releaseManualUnreadHold(...args),
}));
vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivityMap: () => h.islandMap,
  useAgentIslandActivitiesFor: () => h.islandMap,
  useAgentIslandActivity: (sessionId: string) => h.islandMap.get(sessionId),
  useLocalTurnInboxPolicies: () => new Map(),
  useLocalAutoRunStarts: () => new Map(),
  getLastLocalAutoRunStart: () => undefined,
}));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({ registerPrConsumer: h.registerPr }),
  usePrRefsForSessions: () => h.prRefs,
  usePrRefsForSession: () => [],
  usePrStatuses: () => ({ statuses: new Map(), successfulStatuses: new Map() }),
}));
vi.mock('@/lib/orcaSessionIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orcaSessionIdentity')>()),
  resolveSessionRoute: async (id: string) => `/cc-agent/${id}`,
}));
vi.mock('../botFollowScopes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../botFollowScopes')>();
  return { ...actual,
    useTaskCreatorIndex: () => h.realCreators ? actual.useTaskCreatorIndex()
      : new Map([['creator:["local","bot-1"]', new Set(['local:bot-1'])]]),
    matchesTaskCreators: () => true,
  };
});
vi.mock('../botStore', () => ({
  hasLoadedBotProfiles: () => true,
  ensureBotProfilesLoaded: async () => {},
  useBotProfiles: () => [{ id: 'bot-1', name: 'Cindy', sessions: [{ id: 'root-s1', role: 'canonical' }] }],
  useBotUnreadCounts: () => ({}),
}));
const remoteRoster = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock('../useRemoteBots', () => ({
  useRemoteBots: () => remoteRoster.rows,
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
const { BotTaskDetailPane } = await import('../../right-sidebar/plugins/bot-glance/BotTaskDetailPane');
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
  h.sessionsLoading = false;
  h.realCreators = false;
  h.discoverySettled = true;
  h.remoteLoading = new Set();
  h.remoteSessions = [];
  h.attention = new Map();
  h.runningIds = new Set();
  h.islandMap = new Map();
  h.runningSnapshot = new Map();
  h.bindingState.mockReset().mockResolvedValue('unbound');
  h.embeddedProps = [];
  h.prRefs = [];
  h.schedules = [];
  h.mainViewMode.mockReturnValue({ mode: 'list' });
  h.showPrInfo = false;
  h.showProjectName = false;
  h.localProjectInfo = undefined;
  h.registerPr.mockImplementation(() => h.unregisterPr);
  h.followedIds = new Set();
});

afterEach(() => {
  cleanup();
  resetOfflineInboxIntents();
  vi.clearAllMocks();
});

describe('classifyBotWorkspaceTasks', () => {
  it('waits for delegated ownership before publishing the initial partner snapshot', async () => {
    let resolveScopes!: (scopes: Array<{ botId: string; delegatedSessionIds: string[] }>) => void;
    const followScopes = vi.fn(() => new Promise<Array<{ botId: string; delegatedSessionIds: string[] }>>(resolve => { resolveScopes = resolve; }));
    const previous = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: { localDb: { bots: { workbench: { followScopes } } } } });
    setDataOwnerGeneration('delegated-hydration-owner');
    h.realCreators = true;
    h.sessions = [makeSession({ id: 'delegated-only', title: 'Delegated old result', lastTurnEndedAt: 1000 })];
    h.attention = new Map([['delegated-only', 'done']]);
    const partners = [{ rowKey: 'local:bot-1', bot: { id: 'bot-1', sessionId: 'root-s1' } }];
    const view = renderHook(() => useBotNestedTasksMap(partners));
    try {
      await waitFor(() => expect(followScopes).toHaveBeenCalledTimes(1));
      expect(view.result.current.get('local:bot-1')?.initialSnapshotReady).not.toBe(true);
      await act(async () => { resolveScopes([{ botId: 'bot-1', delegatedSessionIds: ['delegated-only'] }]); });
      await waitFor(() => expect(view.result.current.get('local:bot-1')).toMatchObject({ initialSnapshotReady: true, unreadDoneCount: 1 }));
    } finally { view.unmount(); Object.defineProperty(window, 'electronAPI', { configurable: true, writable: true, value: previous }); }
  });
  it('distinguishes initial loading from a loaded empty partner snapshot, including remote bootstrap', () => {
    h.sessionsLoading = true;
    const partners = [{ rowKey: 'local:bot-1', bot: { id: 'bot-1', sessionId: 'root-s1' } }];
    const view = renderHook(() => useBotNestedTasksMap(partners));
    expect(view.result.current.has('local:bot-1')).toBe(false);
    h.sessionsLoading = false;
    h.discoverySettled = false;
    view.rerender();
    expect(view.result.current.has('local:bot-1')).toBe(false);
    h.discoverySettled = true;
    h.remoteLoading = new Set(['remote-host']);
    view.rerender();
    expect(view.result.current.has('local:bot-1')).toBe(false);
    h.remoteLoading = new Set();
    view.rerender();
    expect(view.result.current.get('local:bot-1')).toMatchObject({ initialSnapshotReady: true, unreadDoneKeys: [] });
  });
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
    expect(fresh.sidebarTasks.map(({ session }) => session.id)).toEqual([running.id, remote.id]);
    expect(fresh.inbox.map(({ session }) => session.id)).toEqual([remote.id]);
    expect(fresh.inbox[0]?.unreadDone).toBe(true);
    expect(fresh.archived).toHaveLength(1);
    expect(classify(false).inbox[0]?.unreadDone).toBe(false);
  });

  it('keeps a finished task in Working until its next automatic run is overdue, but not a failed one', () => {
    const delivered = Date.parse('2026-12-06T09:20:00Z');
    const at = new Date(delivered).toISOString();
    const tasks = ['held', 'failed'].map(id =>
      makeSession({ id, title: id, workingDir: '/repo/cindy', userSendAt: at, lastActivityAt: at, updatedAt: at }));
    const classify = (nowMs: number) => classifyBotWorkspaceTasks(
      tasks, new Set(), new Map([['held', 'done'], ['failed', 'error']]), new Map(), () => null, undefined, Infinity,
      { getAutoRuns: () => [{ nextFireAt: delivered + 300_000 }] }, { nowMs },
    );
    const ids = (rows: ReadonlyArray<{ session: Session }>) => rows.map(({ session }) => session.id).sort();
    const early = classify(delivered);
    expect(ids(early.working)).toEqual(['held']);
    expect(ids(early.inbox)).toEqual(['failed']);
    expect(early.unreadDoneCount).toBe(0);
    const overdue = classify(delivered + 360_000);
    expect(ids(overdue.working)).toEqual([]);
    expect(ids(overdue.inbox)).toEqual(['failed', 'held']);
    expect(overdue.unreadDoneCount).toBe(1);
  });

  it('groups tasks across CC / Codex / Pi into native Inbox buckets (inbox, working, snoozed, archived)', () => {
    const botWorkspace = '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const errTask = makeSession({ id: 't-err', title: 'Fix CI', agentKind: 'codex', userSendAt: '2026-12-06T09:30:00Z', updatedAt: '2026-12-06T09:30:00Z' });
    const waitTask = makeSession({ id: 't-wait', title: 'Confirm migration', agentKind: 'cc', userSendAt: '2026-12-06T09:50:00Z', updatedAt: '2026-12-06T09:50:00Z' });
    const runTask = makeSession({ id: 't-run', title: 'Run Pi analysis', agentKind: 'pi', userSendAt: '2026-12-06T09:45:00Z', updatedAt: '2026-12-06T09:45:00Z' });
    const pendingTask = makeSession({ id: 't-pending', title: 'Draft notes', agentKind: 'cc', workingDir: '/repo/cindy', userSendAt: '2026-12-06T09:20:00Z', lastTurnEndedAt: 1765012800000, updatedAt: '2026-12-06T09:20:00Z' });
    const snoozedTask = makeSession({ id: 't-snooze', title: 'Later follow-up', agentKind: 'cc', snoozedUntil: '2099-12-07T00:00:00Z', snoozedAt: '2026-12-06T09:10:00Z', updatedAt: '2026-12-06T09:10:00Z' });
    const ownPendingTask = makeSession({ id: 't-own-pending', title: 'Bot workspace summary', agentKind: 'cc', workingDir: botWorkspace, userSendAt: '2026-12-06T09:05:00Z', updatedAt: '2026-12-06T09:05:00Z' });
    const archivedTask = makeSession({ id: 't-arch', title: 'Old sync', status: 'archived', userSendAt: '2026-12-06T10:05:00Z', updatedAt: '2026-12-06T10:05:00Z' });

    const summary = classifyBotWorkspaceTasks(
      [archivedTask, ownPendingTask, snoozedTask, pendingTask, runTask, waitTask, errTask],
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
      ['t-own-pending', 'pending'],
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
    ]);
    expect(summary.unreadDoneCount).toBe(1);
    expect(summary.unreadDoneKeys).toHaveLength(summary.unreadDoneCount);
  });

  it('keeps a read collaboration in the left sidebar of its partner until it is archived', () => {
    const botWorkspace = '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const runningTask = makeSession({ id: 't-run', title: 'Running check', workingDir: botWorkspace, userSendAt: '2026-12-06T09:50:00Z' });
    const waitingTask = makeSession({ id: 't-wait', title: 'Waiting confirmation', workingDir: botWorkspace, userSendAt: '2026-12-06T09:48:00Z' });
    const collaboration = makeSession({ id: 't-collab', title: 'Revise the draft', source: 'desktop', workingDir: botWorkspace, userSendAt: '2026-12-01T09:00:00Z', lastTurnEndedAt: 1764580000000 });
    const userProjectTask = makeSession({ id: 't-proj', title: 'Repo PR task', workingDir: '/Users/alice/projects/cindy', userSendAt: '2026-12-05T09:00:00Z', lastTurnEndedAt: 1764920000000 });
    const archivedProjectTask = makeSession({ id: 't-arch', title: 'Archived repo task', status: 'archived', workingDir: '/Users/alice/projects/cindy', userSendAt: '2026-12-04T09:00:00Z' });

    const classify = (task: Session) => classifyBotWorkspaceTasks(
      [runningTask, waitingTask, task, userProjectTask, archivedProjectTask],
      new Set(['t-run']),
      new Map([['t-wait', 'awaiting']]),
      new Map(),
      () => null,
    );
    const summary = classify(collaboration);

    expect(summary.sidebarTasks.map((item) => item.session.id)).toEqual([
      't-wait',
      't-run',
      't-proj',
      't-collab',
    ]);
    expect(summary.archived.map((item) => item.session.id)).toEqual(['t-arch']);
    const archived = classify({ ...collaboration, status: 'archived' });
    expect(archived.sidebarTasks.map((item) => item.session.id)).not.toContain('t-collab');
    expect(archived.archived.map((item) => item.session.id)).toContain('t-collab');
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

  const sectionToggle = (testId: string) => within(screen.getByTestId(testId))
    .getByRole('button', { name: /^(bots\.workspace\.done|bots\.automations\.title|bots\.glance\.(outputs|recentTasks)|ccAgent\.sidebar\.inbox\.snoozed)/ });
  const expandSections = (...testIds: string[]) => {
    for (const testId of testIds) {
      const toggle = sectionToggle(testId);
      if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
    }
  };

  it('previews five rows per group, expands groups independently and puts outputs last', () => {
    const taskSections = ['active', 'snoozed', 'archived'];
    const sections = [...taskSections, 'automations', 'outputs'];
    h.sessions = taskSections.flatMap(section => Array.from({ length: 7 }, (_, index) => {
      const id = `${section}-${index + 1}`;
      if (section === 'active' && index < 2) h.runningIds.add(id);
      return makeSession({
        id,
        title: id,
        status: section === 'archived' ? 'archived' : 'active',
        userSendAt: new Date(Date.UTC(2026, 11, 6, 10, 10 - index)).toISOString(),
        snoozedUntil: section === 'snoozed' ? '2099-12-07T00:00:00Z' : undefined,
      });
    }));
    h.prRefs = Array.from({ length: 7 }, (_, index) => ({
      id: `pr-${index + 1}`,
      sessionId: 'active-1',
      owner: 'example',
      repo: 'cindy',
      prNumber: index + 1,
      url: `https://github.com/example/cindy/pull/${index + 1}`,
      firstSeenAt: 1,
      lastSeenAt: 7 - index,
    }));
    h.schedules = Array.from({ length: 7 }, (_, index) => ({
      id: `automation-${index + 1}`,
      name: `Automation ${index + 1}`,
      prompt: 'Test task',
      kind: 'cron',
      cronExpr: '',
      timezone: 'UTC',
      recurring: false,
      manual: true,
      agentKind: 'claude-code',
      workspaceKind: 'project',
      workingDir: '/fixture/owners/test/bots/bot-1/workspace',
      useWorktree: false,
      notify: { desktop: false, feishu: false },
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    }));

    render(
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody
          state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: null }}
          ctx={ctx}
          active
          shellVisible
        />
      </UnavailableWorktreeProvider>,
    );

    const sectionTestId = (section: string) => (
      section === 'automations' ? 'bot-glance-automations' : `bot-glance-section-${section}`
    );
    const group = (section: string) => screen.getByTestId(sectionTestId(section));
    const rows = (section: string) => within(group(section)).getAllByTestId(
      section === 'outputs' ? 'bot-glance-panel-pr'
        : section === 'automations' ? 'bot-glance-automation-row' : 'bot-glance-panel-task',
    );
    const more = (section: string) => within(group(section)).getByRole('button', {
      name: 'bots.workspace.showMoreCount:2',
    });
    expandSections(...sections.map(sectionTestId));
    for (const section of sections) {
      expect(rows(section)).toHaveLength(5);
      expect(more(section).getAttribute('aria-expanded')).toBe('false');
    }
    for (const section of sections) {
      fireEvent.click(more(section));
      expect(rows(section)).toHaveLength(7);
      fireEvent.click(within(group(section)).getByRole('button', { name: 'bots.glance.showLess' }));
      expect(rows(section)).toHaveLength(5);
    }
    fireEvent.click(more('active'));
    expect(rows('active')).toHaveLength(7);
    expect(rows('archived')).toHaveLength(5);
    expect(rows('outputs')).toHaveLength(5);
    expect(group('outputs').parentElement?.lastElementChild).toBe(group('outputs'));
  });

  it('shows only awaiting tasks in the overview badge and clears it after approval', () => {
    h.sessions = [
      makeSession({ id: 'reported-a', title: 'Reported A', userSendAt: '2026-12-06T09:00:00Z', lastTurnEndedAt: 1000 }),
      makeSession({ id: 'reported-b', title: 'Reported B', userSendAt: '2026-12-06T09:10:00Z', lastTurnEndedAt: 2000 }),
      makeSession({ id: 'approval', title: 'Approve deploy', userSendAt: '2026-12-06T09:20:00Z' }),
      makeSession({ id: 'running', title: 'Running analysis', userSendAt: '2026-12-06T09:30:00Z' }),
    ];
    h.runningIds = new Set(['running']);
    h.attention = new Map([['approval', 'awaiting']]);
    const overview = () => (
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: null }} ctx={ctx} active shellVisible />
      </UnavailableWorktreeProvider>
    );
    const tab = () => screen.getByTestId('bot-glance-subtab-overview');
    const view = render(overview());
    expect(tab().textContent).toBe('bots.glance.tabTitle1');

    h.attention = new Map();
    h.runningIds = new Set(['running', 'approval']);
    view.rerender(overview());
    expect(tab().textContent).toBe('bots.glance.tabTitle');
  });

  it('collapses all companion sidebar sections by default and remembers manual toggles across reopens and accounts', () => {
    setDataOwnerGeneration('collapse-fixture-owner');
    h.sessions = [
      makeSession({ id: 'active-task', title: 'Active task', userSendAt: '2026-12-06T09:30:00Z' }),
      makeSession({ id: 'snoozed-task', title: 'Snoozed task', userSendAt: '2026-12-06T09:25:00Z', snoozedUntil: '2099-12-07T00:00:00Z' }),
      makeSession({ id: 'archived-task', title: 'Archived task', status: 'archived', userSendAt: '2026-12-06T09:20:00Z' }),
    ];
    h.prRefs = [{
      id: 'output-pr',
      sessionId: 'active-task',
      owner: 'example',
      repo: 'cindy',
      prNumber: 1,
      url: 'https://github.com/example/cindy/pull/1',
      firstSeenAt: 1,
      lastSeenAt: 1,
    }];
    const openSidebar = () => render(
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} />
      </UnavailableWorktreeProvider>,
    );
    const allSections = [
      'bot-glance-section-active',
      'bot-glance-section-snoozed',
      'bot-glance-section-archived',
      'bot-glance-automations',
      'bot-glance-section-outputs',
    ];
    const toggledSections = [
      'bot-glance-section-active',
      'bot-glance-section-archived',
      'bot-glance-automations',
      'bot-glance-section-outputs',
    ];
    const [recent, completed] = toggledSections;

    try {
      const sidebar = openSidebar();
      for (const section of allSections) {
        expect(sectionToggle(section).getAttribute('aria-expanded')).toBe('false');
      }
      expect(screen.queryByTestId('bot-glance-panel-task')).toBeNull();
      expect(screen.queryByTestId('bot-glance-panel-pr')).toBeNull();

      for (const section of toggledSections) {
        fireEvent.click(sectionToggle(section));
        expect(sectionToggle(section).getAttribute('aria-expanded')).toBe('true');
      }
      sidebar.unmount();

      const reopened = openSidebar();
      for (const section of toggledSections) {
        expect(sectionToggle(section).getAttribute('aria-expanded')).toBe('true');
      }
      expect(sectionToggle('bot-glance-section-snoozed').getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(sectionToggle(completed));
      expect(sectionToggle(completed).getAttribute('aria-expanded')).toBe('false');

      act(() => setDataOwnerGeneration('collapse-other-owner'));
      for (const section of allSections) {
        expect(sectionToggle(section).getAttribute('aria-expanded')).toBe('false');
      }
      reopened.unmount();

      setDataOwnerGeneration('collapse-fixture-owner');
      openSidebar();
      expect(sectionToggle(recent).getAttribute('aria-expanded')).toBe('true');
      expect(sectionToggle(completed).getAttribute('aria-expanded')).toBe('false');
      expect(sectionToggle('bot-glance-section-snoozed').getAttribute('aria-expanded')).toBe('false');
      for (const section of toggledSections.slice(2)) {
        expect(sectionToggle(section).getAttribute('aria-expanded')).toBe('true');
      }
    } finally {
      cleanup();
      setDataOwnerGeneration(null);
      localStorage.clear();
    }
  });

  it.each(['text', 'list'] as const)('renders native %s Inbox rows with projected status and both navigation actions', async (mode) => {
    h.mainViewMode.mockReturnValue({ mode });
    h.sessions = [
      makeSession({ id: 't-err', title: 'Fix failing CI', agentKind: 'codex', userSendAt: '2026-12-06T09:50:00Z' }),
      makeSession({ id: 't-1', title: 'Investigate Safari tap', agentKind: 'codex', userSendAt: '2026-12-06T09:40:00Z' }),
      makeSession({ id: 't-2', title: 'Write regression test', agentKind: 'pi', userSendAt: '2026-12-06T09:30:00Z' }),
      makeSession({ id: 't-3', title: 'Fix dark mode border', agentKind: 'cc', status: 'archived', userSendAt: '2026-12-06T09:10:00Z', lastTurnEndedAt: 1765012000000 }),
      makeSession({ id: 't-followed', title: 'Followed idle task', userSendAt: '2026-12-06T09:20:00Z', lastTurnEndedAt: Date.UTC(2026, 11, 6, 9, 25), inboxHandledAt: '2026-12-06T09:26:00Z' }),
    ];
    h.runningSnapshot.set('t-err', { hasError: true });
    h.runningSnapshot.set('t-1', { isRunning: true, hasPendingAskUser: true });
    h.runningIds.add('t-2');
    h.followedIds.add('t-followed');

    render(
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody
          state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: null }}
          ctx={ctx}
          active
          shellVisible
        />
      </UnavailableWorktreeProvider>,
    );

    expect(screen.getByTestId('bot-glance-panel')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-section-active')).toBeTruthy();
    expect(screen.queryByTestId('bot-glance-section-inbox')).toBeNull();
    expect(screen.queryByTestId('bot-glance-section-working')).toBeNull();
    expect(screen.getByTestId('bot-glance-section-archived')).toBeTruthy();
    expect(h.mainViewMode).toHaveBeenCalledWith('inbox');

    expandSections('bot-glance-section-active', 'bot-glance-section-archived');

    const rows = screen.getAllByTestId('bot-glance-panel-task');
    const nativeRows = rows.map(el => el.querySelector('[data-sidebar-navigation-row]'));
    expect(nativeRows.map(el => el?.getAttribute('data-session-id')))
      .toEqual(['t-err', 't-1', 't-2', 't-followed', 't-3']);
    expect(nativeRows.every(el => el?.classList.contains('group/card') === (mode === 'list'))).toBe(true);
    expect(rows.slice(0, 3).map((el) => el.querySelector('[data-sidebar-right-status]')?.getAttribute('data-sidebar-right-status')))
      .toEqual(['error', 'awaiting', 'running']);
    expect(within(screen.getByTestId('bot-glance-section-active')).getByRole('button', { name: /Followed idle task/ })).toBeTruthy();
    expect(rows[3].querySelector('[data-sidebar-right-status="running"]')).toBeNull();

    fireEvent.click(within(rows[1]).getByRole('button', { name: 'bots.workspace.openInMain' }));
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/cc-agent/t-1'));
    expect(h.patchState).not.toHaveBeenCalled();

    fireEvent.click(within(rows[1]).getByRole('button', { name: /Investigate Safari tap/ }));

    expect(h.patchState).toHaveBeenCalledWith(
      expect.objectContaining({
        selectedTaskId: 't-1',
        selectedTaskDeviceId: null,
      }),
    );
  });

  it.each(['text', 'list'] as const)('keeps shared task rows navigation-only in %s mode', (mode) => {
    h.mainViewMode.mockReturnValue({ mode });
    const deviceLinkDeviceId = sharedTaskGuestPeer('task', 'member', 'other-device');
    const createdBySession = { kind: 'session' as const, sessionId: 'partner-root', botId: 'bot-1' };
    h.remoteSessions = [
      makeSession({ id: 'shared-pending', title: 'Shared pending task', deviceLinkDeviceId, deviceLinkConnectionStatus: 'connected', createdBySession, userSendAt: '2026-12-06T09:40:00Z' }),
      makeSession({ id: 'shared-archived', title: 'Shared archived task', deviceLinkDeviceId, deviceLinkConnectionStatus: 'connected', createdBySession, status: 'archived', userSendAt: '2026-12-06T09:10:00Z' }),
    ];

    render(<UnavailableWorktreeProvider>
      <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} active shellVisible />
    </UnavailableWorktreeProvider>);

    expandSections('bot-glance-section-active', 'bot-glance-section-archived');

    for (const [bucket, title] of [['active', 'Shared pending task'], ['archived', 'Shared archived task']]) {
      const section = within(screen.getByTestId(`bot-glance-section-${bucket}`));
      expect(section.getByRole('button', { name: new RegExp(title) })).toBeTruthy();
      expect(section.getByRole('button', { name: 'bots.workspace.openInMain' })).toBeTruthy();
      expect(section.queryByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeNull();
      expect(section.queryByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeNull();
      expect(section.queryByRole('button', { name: 'ccAgent.sidebar.sessionMenu.unarchive' })).toBeNull();
    }
  });

  it('forwards unarchive while a remote completion is still in flight', async () => {
    const remote = makeSession({
      id: 'remote-task',
      title: 'Remote task',
      deviceLinkDeviceId: 'other-device',
      deviceLinkConnectionStatus: 'connected',
    });
    const write = Promise.withResolvers<undefined>();
    h.runSessionAction.mockReturnValueOnce(write.promise);
    const { result } = renderHook(usePartnerInboxTaskAction);
    const complete = result.current(remote, 'complete');
    try {
      await waitFor(() => expect(h.runSessionAction).toHaveBeenCalledTimes(1));
      await result.current(remote, 'complete');
      expect(h.runSessionAction).toHaveBeenCalledTimes(1);
      await result.current({ ...remote, status: 'archived' }, 'unarchive');
      expect(h.unarchiveSession).toHaveBeenCalledExactlyOnceWith(remote.id, { kind: 'device-link', deviceId: 'other-device' });
    } finally {
      write.resolve(undefined);
      await complete;
    }
  });

  it.each(['text', 'list'] as const)('supports complete, snooze, and unarchive alongside open-in-main in %s mode while hiding inbox actions on working rows', async (mode) => {
    h.mainViewMode.mockReturnValue({ mode });
    const pendingTask = makeSession({ id: 't-pending', title: 'Pending panel task', userSendAt: '2026-12-06T09:40:00Z' });
    const workingTask = makeSession({ id: 't-working', title: 'Working panel task', userSendAt: '2026-12-06T09:50:00Z' });
    const archivedTask = makeSession({ id: 't-archived', title: 'Archived panel task', status: 'archived', userSendAt: '2026-12-06T09:10:00Z' });
    h.sessions = [pendingTask, workingTask, archivedTask];
    h.runningIds.add(workingTask.id);
    const patchMeta = vi.spyOn(sessionService, 'patchMeta').mockResolvedValue({ ...pendingTask, snoozedUntil: '9999-12-31T23:59:59.999Z' });
    const electronApi = (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
    const prevElectronApi = electronApi;
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ...(electronApi ?? {}),
      binding: { getSessionBinding: vi.fn(async () => ({ ok: true, data: null })) },
      maker: {
        schedule: { list: vi.fn(async () => ({ ok: true, data: [] })) },
        git: { worktreeStatus: vi.fn(async () => ({ ok: true, data: { dirty: false } })) },
      },
    };
    try {
      render(
        <UnavailableWorktreeProvider>
          <BotGlanceTabBody
            state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: null }}
            ctx={ctx}
            active
            shellVisible
          />
        </UnavailableWorktreeProvider>,
      );

      expandSections('bot-glance-section-active', 'bot-glance-section-archived');
      const activeSection = screen.getByTestId('bot-glance-section-active');
      const archivedSection = screen.getByTestId('bot-glance-section-archived');
      const activeRows = within(activeSection).getAllByTestId('bot-glance-panel-task');
      const workingRow = activeRows.find((row) => row.textContent?.includes('Working panel task'))!;
      const pendingRow = activeRows.find((row) => row.textContent?.includes('Pending panel task'))!;

      expect(within(pendingRow).getByRole('button', { name: 'bots.workspace.openInMain' })).toBeTruthy();
      expect(within(pendingRow).getByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeTruthy();
      expect(within(pendingRow).getByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeTruthy();

      expect(within(workingRow).getByRole('button', { name: 'bots.workspace.openInMain' })).toBeTruthy();
      expect(within(workingRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeNull();
      expect(within(workingRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeNull();

      expect(within(archivedSection).getByRole('button', { name: 'bots.workspace.openInMain' })).toBeTruthy();
      expect(within(archivedSection).getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.unarchive' })).toBeTruthy();

      const user = userEvent.setup();
      await user.click(within(pendingRow).getByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' }));
      await user.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.inbox.indefinite' }));
      await waitFor(() => expect(patchMeta).toHaveBeenCalledWith(
        pendingTask.id,
        { snoozedUntil: '9999-12-31T23:59:59.999Z' },
        { kind: 'local' },
      ));
      expect(h.patchState).not.toHaveBeenCalled();

      await user.click(within(pendingRow).getByRole('button', { name: 'ccAgent.sidebar.inbox.complete' }));
      await waitFor(() => expect(h.runSessionAction).toHaveBeenCalledWith(
        pendingTask.id,
        'archive',
        expect.objectContaining({ statusWriteTarget: { kind: 'local' } }),
      ));
      expect(h.patchState).not.toHaveBeenCalled();

      await user.click(within(archivedSection).getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.unarchive' }));
      await waitFor(() => expect(h.unarchiveSession).toHaveBeenCalledWith(archivedTask.id, { kind: 'local' }));
      expect(h.patchState).not.toHaveBeenCalled();
    } finally {
      patchMeta.mockRestore();
      if (prevElectronApi === undefined) {
        delete (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
      } else {
        (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = prevElectronApi;
      }
    }
  });

  it.each(['text', 'list'] as const)('stops PR subscriptions when the %s overview becomes hidden', (mode) => {
    h.mainViewMode.mockReturnValue({ mode });
    h.showPrInfo = true;
    h.sessions = [makeSession({ id: 'pr-task', title: 'PR task', userSendAt: '2026-12-06T09:40:00Z' })];
    const overview = (visible: boolean) => (
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} active shellVisible={visible} />
      </UnavailableWorktreeProvider>
    );
    const view = render(overview(true));
    expandSections('bot-glance-section-active');
    expect(screen.getAllByTestId('bot-glance-panel-task')).toHaveLength(1);
    expect(h.registerPr.mock.calls).toEqual([['pr-task', undefined]]);
    view.rerender(overview(false));
    expect(screen.getAllByTestId('bot-glance-panel-task')).toHaveLength(1);
    expect(h.unregisterPr).toHaveBeenCalledTimes(1);
    expect(h.registerPr).toHaveBeenCalledTimes(1);
  });

  it.each(['text', 'list'] as const)('uses the Inbox project-name preference in the %s overview', (mode) => {
    h.mainViewMode.mockReturnValue({ mode });
    h.showProjectName = true;
    h.sessions = [makeSession({
      id: 'project-task',
      title: 'Project task',
      workingDir: '/repo/project-alpha',
      userSendAt: '2026-12-06T09:40:00Z',
    })];
    const overview = () => (
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} active shellVisible />
      </UnavailableWorktreeProvider>
    );
    const view = render(overview());
    expandSections('bot-glance-section-active');
    const row = () => within(screen.getByTestId('bot-glance-panel-task'));
    expect(row().getByText('project-alpha')).toBeTruthy();
    h.localProjectInfo = {
      platform: 'linux',
      aliases: [{ projectKey: projectIdentityKeyForSession(h.sessions[0])!, alias: 'Alpha Workspace' }],
    };
    view.rerender(overview());
    expect(row().getByText('Alpha Workspace')).toBeTruthy();
    expect(row().queryByText('project-alpha')).toBeNull();
    h.showProjectName = false;
    view.rerender(overview());
    expect(row().queryByText('Alpha Workspace')).toBeNull();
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

  it.each(['text', 'list'] as const)('archives and undoes a task in the right-hand %s overview', async (mode) => {
    h.mainViewMode.mockReturnValue({ mode });
    const session = makeSession({ id: 'overview-task', title: 'Review launch notes', userSendAt: new Date().toISOString() });
    h.sessions = [session];
    h.runSessionAction.mockImplementationOnce(async (_id, _action, options) => {
      expect(await options?.prepareArchive?.(() => true)).toBe(true);
      h.sessions = [{ ...session, status: 'archived', archivedAt: new Date().toISOString() }];
      return true;
    });
    h.unarchiveSession.mockImplementationOnce(async () => { h.sessions = [session]; });
    const overview = () => <UnavailableWorktreeProvider>
      <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} />
    </UnavailableWorktreeProvider>;
    const view = render(overview());
    expandSections('bot-glance-section-active');
    const initialRow = screen.getByTestId('bot-glance-panel-task');
    const archive = within(initialRow).getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' });
    await act(async () => fireEvent.click(archive));
    expect(h.runSessionAction).toHaveBeenCalledExactlyOnceWith(session.id, 'archive', expect.objectContaining({
      activeSessionId: session.id,
      statusWriteTarget: { kind: 'local' },
    }));
    expect(h.preflight).toHaveBeenCalledExactlyOnceWith(session.id, undefined);
    expect(h.patchState).not.toHaveBeenCalled();
    view.rerender(overview());
    expect(screen.queryByTestId('bot-glance-section-active')).toBeNull();
    expandSections('bot-glance-section-archived');
    const archiveSection = screen.getByTestId('bot-glance-section-archived');
    expect(within(archiveSection).getByRole('button', { name: session.title })).toBeTruthy();
    await act(async () => fireEvent.click(within(archiveSection).getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.unarchive' })));
    expect(h.unarchiveSession).toHaveBeenCalledExactlyOnceWith(session.id, { kind: 'local' });
    view.rerender(overview());
    expect(screen.queryByTestId('bot-glance-section-archived')).toBeNull();
    expandSections('bot-glance-section-active');
    expect(within(screen.getByTestId('bot-glance-section-active')).getByRole('button', { name: session.title })).toBeTruthy();
  });

  it.each(['disconnected', 'connected'] as const)('undoes the matching offline archive after the host is %s', async (connectionStatus) => {
    const id = 'same-task-id';
    const remote = makeSession({
      id, title: 'Disconnected computer task', userSendAt: new Date().toISOString(),
      deviceLinkConnectionStatus: 'disconnected', deviceLinkDeviceId: 'offline-a',
    });
    h.remoteSessions = [remote];
    await queueOfflineSessionArchive('offline-b', id, remote);
    const overview = () => <UnavailableWorktreeProvider>
      <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} />
    </UnavailableWorktreeProvider>;
    const view = render(overview());
    expandSections('bot-glance-section-active');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' })));
    expect(getOfflineInboxIntent('offline-a', id)?.kind).toBe('archive');
    expect(h.runSessionAction).not.toHaveBeenCalled();
    expect(h.bindingState).not.toHaveBeenCalled();
    h.remoteSessions = [{ ...remote, deviceLinkConnectionStatus: connectionStatus, status: 'archived', archivedAt: new Date().toISOString() }];
    view.rerender(overview());
    expandSections('bot-glance-section-archived');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.unarchive' })));
    expect(getOfflineInboxIntent('offline-a', id)).toBeUndefined();
    expect(getOfflineInboxIntent('offline-b', id)?.kind).toBe('archive');
    expect(h.unarchiveSession).not.toHaveBeenCalled();
  });

  it.each([true, false, undefined])('checks remote binding (%s) on the row’s device without using the local binding', async (imAttached) => {
    const session = makeSession({
      id: 'remote-overview', title: 'Remote inbox row', userSendAt: new Date().toISOString(),
      deviceLinkConnectionStatus: 'connected', deviceLinkDeviceId: 'remote-overview-host',
    });
    h.remoteSessions = [session];
    const invoke = vi.fn(async (deviceId: string, channel: string) => (
      deviceId === session.deviceLinkDeviceId && channel === 'local-db:sessions:get'
        ? { ...session, imAttached } : null
    ));
    const original = window.electronAPI;
    vi.stubGlobal('electronAPI', { ...original, deviceLink: { ...original?.deviceLink, invoke } });
    try {
      h.runSessionAction.mockImplementationOnce(async (_id, _action, options) => {
        expect(await options?.prepareArchive?.(() => true)).toBe(imAttached === false);
        return undefined;
      });
      render(<UnavailableWorktreeProvider><BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} /></UnavailableWorktreeProvider>);
      expandSections('bot-glance-section-active');
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' })));
      expect(h.runSessionAction).toHaveBeenCalledExactlyOnceWith(session.id, 'archive', expect.objectContaining({
        activeSessionId: session.id,
        statusWriteTarget: { kind: 'device-link', deviceId: session.deviceLinkDeviceId },
      }));
      expect(invoke).toHaveBeenCalledWith(session.deviceLinkDeviceId, 'local-db:sessions:get', [session.id]);
      expect(h.bindingState).not.toHaveBeenCalled();
      if (imAttached === false) expect(h.preflight).toHaveBeenCalledExactlyOnceWith(session.id, session.deviceLinkDeviceId);
      else expect(h.preflight).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('blocks a running task before worktree preflight and a bound task during preflight', async () => {
    const running = makeSession({ id: 'running-overview', title: 'Still running', userSendAt: new Date().toISOString() });
    const attached = makeSession({ id: 'attached-overview', title: 'Bound to chat', userSendAt: new Date().toISOString() });
    h.sessions = [running, attached];
    h.runningSnapshot.set(running.id, { isRunning: true });
    h.runningIds.add(running.id);
    h.archiveBlockedByRunning.mockReturnValueOnce(true);
    h.bindingState.mockResolvedValueOnce('attached');
    h.runSessionAction.mockImplementationOnce(async (_id, _action, options) => {
      expect(await options?.prepareArchive?.(() => true)).toBe(false);
      return undefined;
    });
    render(<UnavailableWorktreeProvider><BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy' }} ctx={ctx} /></UnavailableWorktreeProvider>);
    expandSections('bot-glance-section-active');
    const archiveIn = (title: string) => within(screen.getAllByTestId('bot-glance-panel-task').find(row => within(row).queryByTitle(title))!)
      .getByRole('button', { name: 'ccAgent.sidebar.sessionMenu.archived' });
    await act(async () => fireEvent.click(archiveIn(running.title)));
    expect(h.runSessionAction).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(archiveIn(attached.title)));
    expect(h.bindingState).toHaveBeenCalledExactlyOnceWith(attached.id, attached);
    expect(h.preflight).not.toHaveBeenCalled();
    expect(screen.queryByTestId('bot-glance-section-archived')).toBeNull();
  });


  it('opens the regular session actions from the teammate detail menu', () => {
    const session = makeSession({
      id: 't-detail-menu',
      title: 'Project review',
      workspaceKind: 'project',
      userSendAt: '2026-12-06T09:40:00Z',
    });
    const onAction = vi.fn((_id: string, _action: string, _session?: Session, _onDeleteSuccess?: () => void) => {});
    const unregister = registerSessionMenuActions({
      MenuComponent: () => null,
      resolveSession: () => null,
      onAction,
      onRename: vi.fn(),
      onTogglePin: vi.fn(),
      onMoveSession: vi.fn(),
    });
    try {
      h.sessions = [session];
      render(<BotGlanceTabBody
        state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: session.id }}
        ctx={ctx}
        active
        shellVisible
      />);
      fireEvent.keyDown(screen.getByTestId('bot-glance-task-menu'), { key: 'Enter' });
      for (const key of ['rename', 'copySessionLink', 'exportShare', 'openInNewWindow', 'archived', 'delete']) {
        expect(screen.getByRole('menuitem', { name: `ccAgent.sidebar.sessionMenu.${key}` })).toBeTruthy();
      }
      expect(screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.pin' })).toBeNull();
      expect(screen.queryByRole('menuitem', { name: 'projectSettings.title' })).toBeNull();

      fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.delete' }));
      expect(onAction).toHaveBeenCalledExactlyOnceWith(session.id, 'delete', session, expect.any(Function));
      expect(h.patchState).not.toHaveBeenCalledWith(expect.objectContaining({ selectedTaskId: null }));
      act(() => onAction.mock.calls[0]?.[3]?.());
      expect(h.patchState).toHaveBeenCalledWith(expect.objectContaining({ selectedTaskId: null }));
    } finally {
      cleanup();
      unregister();
    }
  });

  it.each(['archive', 'unarchive', 'attached'] as const)('handles offline %s in the teammate detail without registered sidebar actions', async (action) => {
    const deviceId = 'offline-detail-device';
    const session = makeSession({
      id: 'offline-detail-task',
      title: 'Offline partner task',
      userSendAt: '2026-12-06T09:40:00Z',
      deviceLinkDeviceId: deviceId,
      deviceLinkConnectionStatus: 'disconnected',
    });
    const otherDeviceId = 'other-offline-device';
    await queueOfflineSessionArchive(otherDeviceId, session.id, session);
    if (action === 'unarchive') await queueOfflineSessionArchive(deviceId, session.id, session);
    if (action === 'attached') h.bindingState.mockResolvedValueOnce('attached');
    h.remoteSessions = [session];
    const [task] = classifyBotWorkspaceTasks(
      [{ ...session, status: action === 'unarchive' ? 'archived' : 'active' }],
      new Set(), new Map(), new Map(), () => null,
    ).allTasks;
    expect(task).toBeTruthy();

    render(<BotTaskDetailPane
      rootSessionId="root-s1"
      bot={{ id: 'bot-1', name: 'Cindy' }}
      selectedTaskId={session.id}
      selectedTaskDeviceId={deviceId}
      taskItem={task}
      allTasks={[task]}
      viewVisible
      onBack={vi.fn()}
      onSelectTask={vi.fn()}
    />);
    fireEvent.keyDown(screen.getByTestId('bot-glance-task-menu'), { key: 'Enter' });
    const key = action === 'unarchive' ? 'unarchive' : 'archived';
    const item = screen.getByRole('menuitem', { name: `ccAgent.sidebar.sessionMenu.${key}` });
    expect(item.getAttribute('aria-disabled')).toBeNull();
    expect(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.delete' }).getAttribute('aria-disabled')).toBe('true');
    await act(async () => fireEvent.click(item));
    if (action === 'archive') {
      await waitFor(() => expect(getOfflineInboxIntent(deviceId, session.id)?.kind).toBe('archive'));
    } else {
      await waitFor(() => expect(getOfflineInboxIntent(deviceId, session.id)).toBeUndefined());
    }
    if (action === 'attached') expect(h.bindingState).toHaveBeenCalledExactlyOnceWith(session.id, expect.objectContaining({ deviceLinkDeviceId: deviceId }));
    expect(getOfflineInboxIntent(otherDeviceId, session.id)?.kind).toBe('archive');
    expect(h.runSessionAction).not.toHaveBeenCalled();
    expect(h.unarchiveSession).not.toHaveBeenCalled();
  });

  it('keeps the open detail and task menu when a background task leaves the Inbox', () => {
    h.sessions = [makeSession({
      id: 't-routine', title: 'Quiet partner routine', source: 'scheduler',
      workingDir: '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace',
    })];
    h.runningSnapshot = new Map([['t-routine', { isRunning: true }]]);
    const pane = <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: 't-routine' }} ctx={ctx} active shellVisible />;
    const { rerender } = render(pane);
    expect(screen.getByText('bots.workspace.inProgress')).toBeTruthy();

    h.sessions = [{ ...h.sessions[0]!, lastTurnEndedAt: 1765012000000 }];
    h.runningSnapshot = new Map();
    h.bindingState.mockReset().mockResolvedValue('unbound');
    rerender(<BotGlanceTabBody {...pane.props} />);
    expect(screen.getByText('Quiet partner routine')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-task-menu')).toBeTruthy();
    expect(screen.queryByText('bots.workspace.done')).toBeNull();
    expect(screen.queryByText('bots.workspace.inProgress')).toBeNull();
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

  it('updates detail inbox actions when the selected task changes bucket', () => {
    const session = makeSession({ id: 'detail-bucket', title: 'Partner task', userSendAt: '2026-12-06T09:40:00Z' });
    const pane = (row: Session, running: boolean) => {
      const tasks = classifyBotWorkspaceTasks(
        [row], new Set(running ? [row.id] : []), new Map(), new Map(), () => null,
      ).allTasks;
      return (
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Filo' }}
          selectedTaskId={row.id}
          selectedTaskDeviceId={null}
          taskItem={tasks[0]!}
          allTasks={tasks}
          viewVisible
          onBack={() => {}}
          onSelectTask={() => {}}
        />
      );
    };

    const view = render(pane(session, true));
    expect(screen.queryByTestId('bot-glance-task-snooze')).toBeNull();
    expect(screen.queryByTestId('bot-glance-task-complete')).toBeNull();

    view.rerender(pane(session, false));
    expect(screen.getByTestId('bot-glance-task-snooze')).toBeTruthy();
    expect(screen.getByTestId('bot-glance-task-complete')).toBeTruthy();

    view.rerender(pane({ ...session, snoozedUntil: '9999-12-31T23:59:59.999Z' }, true));
    expect(screen.getByTestId('bot-glance-task-snooze')).toBeTruthy();
  });

  it('renders prominent back, snooze, and complete controls in detail header and returns to overview on settle', async () => {
    const activeTask = makeSession({
      id: 't-detail',
      title: 'Triage partner task',
      userSendAt: '2026-12-06T09:40:00Z',
    });
    const onBack = vi.fn();
    const patchMeta = vi.spyOn(sessionService, 'patchMeta').mockImplementation(
      async (_id, meta) => ({ ...activeTask, ...meta } as Session),
    );
    try {
      const taskItem = classifyBotWorkspaceTasks([activeTask], new Set(), new Map(), new Map(), () => null).allTasks[0]!;
      const view = render(
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Filo' }}
          selectedTaskId={activeTask.id}
          selectedTaskDeviceId={null}
          taskItem={taskItem}
          allTasks={[taskItem]}
          viewVisible
          onBack={onBack}
          onSelectTask={() => {}}
        />,
      );

      const backButton = screen.getByTestId('bot-glance-back');
      expect(backButton.textContent).toContain('rightSidebar.backgroundTasks.back');
      fireEvent.click(backButton);
      expect(onBack).toHaveBeenCalledTimes(1);

      const snoozeButton = screen.getByTestId('bot-glance-task-snooze');
      expect(snoozeButton.getAttribute('aria-label')).toBe('ccAgent.sidebar.inbox.snooze');
      expect(snoozeButton.textContent).toContain('ccAgent.sidebar.inbox.snooze');
      expect(screen.getByTestId('bot-glance-task-header').className).toContain('[container-type:inline-size]');
      expect(snoozeButton.querySelector('span')?.className).toContain('hidden');
      expect(snoozeButton.querySelector('span')?.className).toContain('[@container(min-width:440px)]:inline');
      fireEvent.pointerDown(snoozeButton, { button: 0, ctrlKey: false });
      fireEvent.click(snoozeButton);
      const tomorrowItem = await screen.findByRole('menuitem', { name: /ccAgent\.sidebar\.inbox\.tomorrow/ });
      await act(async () => fireEvent.click(tomorrowItem));
      await waitFor(() => expect(patchMeta).toHaveBeenCalledWith(
        activeTask.id,
        expect.objectContaining({ snoozedUntil: expect.any(String) }),
        { kind: 'local' },
      ));
      await waitFor(() => expect(onBack).toHaveBeenCalledTimes(2));

      const completeButton = screen.getByTestId('bot-glance-task-complete');
      expect(completeButton.getAttribute('aria-label')).toBe('ccAgent.sidebar.inbox.complete');
      expect(completeButton.textContent).toContain('ccAgent.sidebar.inbox.complete');
      expect(completeButton.querySelector('span')?.className).toContain('hidden');
      expect(completeButton.querySelector('span')?.className).toContain('[@container(min-width:440px)]:inline');
      h.runSessionAction.mockResolvedValueOnce(false);
      await act(async () => fireEvent.click(completeButton));
      await waitFor(() => expect(h.runSessionAction).toHaveBeenCalledTimes(1));
      expect(onBack).toHaveBeenCalledTimes(2);

      h.runSessionAction.mockResolvedValueOnce(true);
      await act(async () => fireEvent.click(completeButton));
      await waitFor(() => expect(h.runSessionAction).toHaveBeenCalledWith(
        activeTask.id,
        'archive',
        expect.objectContaining({ activeSessionId: null }),
      ));
      await waitFor(() => expect(onBack).toHaveBeenCalledTimes(3));

      const archivedTask = makeSession({
        id: 't-archived',
        title: 'Archived partner task',
        status: 'archived',
        userSendAt: '2026-12-06T09:40:00Z',
      });
      const archivedItem = classifyBotWorkspaceTasks([archivedTask], new Set(), new Map(), new Map(), () => null).allTasks[0]!;
      onBack.mockClear();
      view.rerender(
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Filo' }}
          selectedTaskId={archivedTask.id}
          selectedTaskDeviceId={null}
          taskItem={archivedItem}
          allTasks={[archivedItem]}
          viewVisible
          onBack={onBack}
          onSelectTask={() => {}}
        />,
      );
      expect(screen.queryByTestId('bot-glance-task-snooze')).toBeNull();
      const restoreButton = screen.getByTestId('bot-glance-task-complete');
      expect(restoreButton.textContent).toContain('ccAgent.sidebar.inbox.restore');
      await act(async () => fireEvent.click(restoreButton));
      await waitFor(() => expect(h.unarchiveSession).toHaveBeenCalledWith(archivedTask.id, { kind: 'local' }));
      expect(onBack).not.toHaveBeenCalled();

      const sharedTask = makeSession({
        id: 't-shared',
        title: 'Shared task',
        userSendAt: '2026-12-06T09:40:00Z',
        deviceLinkDeviceId: sharedTaskGuestPeer('task', 'member', 'peer-1'),
        deviceLinkConnectionStatus: 'connected',
      });
      const sharedItem = classifyBotWorkspaceTasks([sharedTask], new Set(), new Map(), new Map(), () => null).allTasks[0]!;
      view.rerender(
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Filo' }}
          selectedTaskId={sharedTask.id}
          selectedTaskDeviceId={sharedTask.deviceLinkDeviceId ?? null}
          taskItem={sharedItem}
          allTasks={[sharedItem]}
          viewVisible
          onBack={onBack}
          onSelectTask={() => {}}
        />,
      );
      expect(screen.queryByTestId('bot-glance-task-snooze')).toBeNull();
      expect(screen.queryByTestId('bot-glance-task-complete')).toBeNull();
    } finally {
      patchMeta.mockRestore();
    }
  });

  it('does not call onBack or leak saving state when switching tasks while snooze is pending', async () => {
    const taskA = makeSession({
      id: 't-race-a',
      title: 'Race task A',
      userSendAt: '2026-12-06T09:40:00Z',
    });
    const taskB = makeSession({
      id: 't-race-b',
      title: 'Race task B',
      userSendAt: '2026-12-06T09:50:00Z',
    });
    const onBack = vi.fn();
    let resolveSnooze!: (value: Session) => void;
    const patchMeta = vi.spyOn(sessionService, 'patchMeta').mockImplementationOnce(
      () => new Promise<Session>((resolve) => { resolveSnooze = resolve; }),
    );
    try {
      const items = classifyBotWorkspaceTasks([taskA, taskB], new Set(), new Map(), new Map(), () => null).allTasks;
      const itemA = items.find((item) => item.session.id === taskA.id)!;
      const itemB = items.find((item) => item.session.id === taskB.id)!;
      const view = render(
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Filo' }}
          selectedTaskId={taskA.id}
          selectedTaskDeviceId={null}
          taskItem={itemA}
          allTasks={items}
          viewVisible
          onBack={onBack}
          onSelectTask={() => {}}
        />,
      );

      const snoozeButtonA = screen.getByTestId('bot-glance-task-snooze');
      fireEvent.pointerDown(snoozeButtonA, { button: 0, ctrlKey: false });
      fireEvent.click(snoozeButtonA);
      const tomorrowItem = await screen.findByRole('menuitem', { name: /ccAgent\.sidebar\.inbox\.tomorrow/ });
      fireEvent.click(tomorrowItem);
      await waitFor(() => expect(patchMeta).toHaveBeenCalledTimes(1));
      const requestedUntil = patchMeta.mock.calls[0]?.[1]?.snoozedUntil ?? null;
      expect(requestedUntil).toEqual(expect.any(String));

      view.rerender(
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Filo' }}
          selectedTaskId={taskB.id}
          selectedTaskDeviceId={null}
          taskItem={itemB}
          allTasks={items}
          viewVisible
          onBack={onBack}
          onSelectTask={() => {}}
        />,
      );
      expect((screen.getByTestId('bot-glance-task-snooze') as HTMLButtonElement).disabled).toBe(false);

      await act(async () => {
        resolveSnooze({ ...taskA, snoozedUntil: requestedUntil } as Session);
      });
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      patchMeta.mockRestore();
    }
  });

  it.each(['pinned', 'scheduled'] as const)(
    'marks a %s task handled and returns to overview without archiving when completing from detail header',
    async (kind) => {
      setDataOwnerGeneration('fixture-owner', 1);
      const task = makeSession({
        id: `t-keep-${kind}`,
        title: `Keep active ${kind} task`,
        userSendAt: '2026-12-06T09:40:00Z',
        lastActivityAt: '2026-12-06T09:45:00Z',
        inboxHandledAt: null,
        ...(kind === 'pinned' ? { pinnedAt: '2026-12-06T09:00:00Z' } : {}),
      });
      const onBack = vi.fn();
      const prevElectronApi = (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
      (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
        ...(prevElectronApi ?? {}),
        localDb: {
          sessions: {
            dismissPendingAlerts: vi.fn(async (ids: string[]) => ({ processed: ids, failed: [] })),
          },
        },
      };
      const scheduleSpy = vi.spyOn(archiveScheduleWarning, 'loadActiveBoundScheduleNames').mockResolvedValue(
        kind === 'scheduled' ? new Map([[task.id, ['Daily patrol']]]) : new Map(),
      );
      const patchMeta = vi.spyOn(sessionService, 'patchMeta').mockResolvedValue({
        ...task,
        inboxHandledAt: '2026-12-06T09:45:00Z',
      });
      try {
        const taskItem = classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => null).allTasks[0]!;
        render(
          <BotTaskDetailPane
            rootSessionId="root-s1"
            bot={{ id: 'bot-1', name: 'Filo' }}
            selectedTaskId={task.id}
            selectedTaskDeviceId={null}
            taskItem={taskItem}
            allTasks={[taskItem]}
            viewVisible
            onBack={onBack}
            onSelectTask={() => {}}
          />,
        );

        await act(async () => fireEvent.click(screen.getByTestId('bot-glance-task-complete')));

        await waitFor(() => expect(patchMeta).toHaveBeenCalledWith(
          task.id,
          { inboxHandled: '2026-12-06T09:45:00Z' },
          { kind: 'local' },
        ));
        expect(h.runSessionAction).not.toHaveBeenCalled();
        await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1));
      } finally {
        patchMeta.mockRestore();
        scheduleSpy.mockRestore();
        if (prevElectronApi === undefined) {
          delete (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
        } else {
          (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = prevElectronApi;
        }
      }
    },
  );

  function companionHostGhost(
    instanceKey: string | undefined,
    id: string,
    companionsCapabilityApproved = true,
    enabled = true,
  ) {
    const views = [{ id: 'panel', title: 'Panel', resourceUri: 'ui://panel', scope: 'task' }];
    const contributions = [
      { id: 'a', title: 'Alpha', position: 'companion.tab', view: 'panel' },
      { id: 'b', title: 'Beta', position: 'companion.tab', view: 'panel' },
    ];
    return {
      ...(instanceKey ? { instanceKey } : {}),
      enabled,
      companionsCapabilityApproved,
      approval: {
        state: 'approved',
        revision: '1',
        subjects: [
          ...views.map((view) => ({
            key: `view:${view.id}`,
            detail: JSON.stringify({ resource: view.resourceUri, scope: view.scope }),
          })),
          ...contributions.map((item) => ({
            key: `contribution:${item.id}`,
            detail: JSON.stringify({ position: item.position, kind: 'button', view: item.view }),
          })),
        ],
      },
      manifest: {
        schemaVersion: 3,
        id,
        name: id,
        mcpApps: {
          ui: {
            resources: [{ uri: 'ui://panel', file: 'ui/panel.html' }],
            tools: {},
          },
          host: { views, contributions },
        },
      },
    };
  }

  it.each(['crashed', 'fused'])('reloads the selected companion plugin when its runtime is %s', (state) => {
    const controls = vi.spyOn(pluginControls, 'usePluginUiControlStates').mockReturnValue([]);
    const instanceKey = '_ns__local__test-ext';
    const installed = vi.spyOn(roster, 'useInstalledGhosts').mockReturnValue(
      [companionHostGhost(instanceKey, 'test-ext')] as unknown as ReturnType<typeof roster.useInstalledGhosts>,
    );
    const status = vi.spyOn(runtime, 'useGhostRuntimeState').mockReturnValue(state);
    const pluginView = vi.spyOn(pluginUi, 'PluginUiView').mockImplementation(() => <div data-testid="extension-view" />);
    const reload = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { ...window.electronAPI, ghosts: { reload } });
    try {
      const panel = () => <BotGlanceTabBody
        state={{ botId: 'one', activeSubTab: 'plugin:_ns__local__test-ext:a' }}
        ctx={{ ...ctx, deviceLinkDeviceId: null }}
      />;
      const view = render(panel());
      expect(status).toHaveBeenCalledWith(instanceKey);
      expect(pluginView).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('settings.ghosts.panelError.reload'));
      expect(reload).toHaveBeenCalledWith(instanceKey);
      status.mockReturnValue('running');
      view.rerender(panel());
      expect(screen.getByTestId('extension-view')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      installed.mockRestore();
      status.mockRestore();
      controls.mockRestore();
      pluginView.mockRestore();
    }
  });

  it('skips disabled companion tabs on restore, click and keyboard navigation, including after visibility changes', () => {
    const installed = vi.spyOn(roster, 'useInstalledGhosts').mockReturnValue(
      [companionHostGhost(undefined, 'test-ext')] as unknown as ReturnType<typeof roster.useInstalledGhosts>,
    );
    const controls = vi.spyOn(pluginControls, 'usePluginUiControlStates').mockReturnValue([
      { visible: false }, { disabled: true, title: 'Loading' },
    ]);
    const pluginView = vi.spyOn(pluginUi, 'PluginUiView').mockImplementation(() => <div data-testid="extension-view" />);
    try {
      const panel = () => <BotGlanceTabBody state={{ botId: 'one', activeSubTab: 'plugin:test-ext:b' }} ctx={ctx} />;
      const view = render(panel());
      const tab = screen.getByTestId('bot-glance-subtab-plugin:test-ext:b');
      expect(tab.hasAttribute('disabled')).toBe(true);
      expect(tab.textContent).toBe('Loading');
      expect(pluginView).not.toHaveBeenCalled();
      const overview = screen.getByTestId('bot-glance-subtab-overview');
      const channels = screen.getByTestId('bot-glance-subtab-channels');
      expect(overview.tabIndex).toBe(0);
      h.patchState.mockClear();
      fireEvent.click(tab);
      expect(h.patchState).not.toHaveBeenCalled();
      fireEvent.keyDown(overview, { key: 'ArrowRight' });
      expect(document.activeElement).toBe(channels);
      expect(h.patchState).toHaveBeenLastCalledWith(expect.objectContaining({ activeSubTab: 'channels' }));
      fireEvent.keyDown(channels, { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(overview);
      expect(h.patchState).toHaveBeenLastCalledWith(expect.objectContaining({ activeSubTab: 'overview' }));
      controls.mockReturnValue([]);
      view.rerender(panel());
      expect(screen.getByTestId('extension-view')).toBeTruthy();
      controls.mockReturnValue([{ disabled: true }, { disabled: true }]);
      view.rerender(panel());
      expect(screen.queryByTestId('extension-view')).toBeNull();
      expect(screen.getByTestId('bot-glance-subtab-overview').getAttribute('aria-selected')).toBe('true');
    } finally {
      controls.mockRestore();
      installed.mockRestore();
      pluginView.mockRestore();
    }
  });

  it('tracks hidden companion entries by installation and session even while their views are unmounted', () => {
    const instanceKey = '_ns__local__test-ext';
    const ghost = companionHostGhost(instanceKey, 'test-ext');
    Object.assign(ghost.manifest.mcpApps.host.contributions[0], { visible: false });
    const installed = vi.spyOn(roster, 'useInstalledGhosts').mockReturnValue(
      [ghost] as unknown as ReturnType<typeof roster.useInstalledGhosts>,
    );
    const controls = vi.spyOn(pluginControls, 'usePluginUiControlStates').mockReturnValue([]);
    const pluginView = vi.spyOn(pluginUi, 'PluginUiView').mockImplementation(() => <div data-testid="extension-view" />);
    try {
      const panel = (shellVisible = true, active = true) => <BotGlanceTabBody
        state={{ botId: 'one', activeSubTab: 'plugin:_ns__local__test-ext:a' }}
        shellVisible={shellVisible}
        active={active}
        ctx={ctx}
      />;
      const view = render(panel());
      const tab = () => screen.queryByTestId('bot-glance-subtab-plugin:_ns__local__test-ext:a');
      expect(tab()).toBeNull();
      expect(pluginView).not.toHaveBeenCalled();
      expect(controls).toHaveBeenLastCalledWith([
        { instanceId: instanceKey, id: 'a', sessionId: ctx.sessionId },
        { instanceId: instanceKey, id: 'b', sessionId: ctx.sessionId },
      ], true);
      controls.mockReturnValue([{ visible: true }, { visible: false }]);
      view.rerender(panel());
      expect(tab()?.getAttribute('aria-selected')).toBe('true');
      expect(screen.getByTestId('extension-view')).toBeTruthy();
      expect(screen.queryByTestId('bot-glance-subtab-plugin:_ns__local__test-ext:b')).toBeNull();
      view.rerender(panel(false));
      expect(controls).toHaveBeenLastCalledWith(expect.any(Array), false);
      view.rerender(panel(true, false));
      expect(controls).toHaveBeenLastCalledWith(expect.any(Array), false);
      controls.mockReturnValue([{ visible: false }]);
      view.rerender(panel());
      expect(controls).toHaveBeenLastCalledWith(expect.any(Array), true);
      expect(tab()).toBeNull();
      expect(screen.queryByTestId('extension-view')).toBeNull();
      expect(screen.getByTestId('bot-glance-subtab-overview').tabIndex).toBe(0);
    } finally {
      controls.mockRestore();
      installed.mockRestore();
      pluginView.mockRestore();
    }
  });

  it('requires fresh consent for a qualified remote companion and never binds its session to a local task', () => {
    const controls = vi.spyOn(pluginControls, 'usePluginUiControlStates').mockReturnValue([]);
    const ghost = companionHostGhost(undefined, 'test-ext');
    Object.assign(ghost, { namespace: null, namespaceState: 'confirmed' });
    Object.assign(ghost.manifest, { deviceSync: true, agent: { companions: true } });
    const host = ghost.manifest.mcpApps.host;
    Object.assign(host, { capabilities: ['context'] });
    host.views[0].scope = 'global';
    Object.assign(host.contributions[0], { remoteSessions: true });
    const installed = vi.spyOn(roster, 'useInstalledGhosts').mockReturnValue(
      [ghost] as unknown as ReturnType<typeof roster.useInstalledGhosts>,
    );
    const pluginView = vi.spyOn(pluginUi, 'PluginUiView').mockImplementation(() => <div data-testid="remote-extension" />);
    const target = { id: 'one', deviceId: 'desk', deviceName: 'Office', name: 'One', sessionId: 'remote-chat',
      online: true, connectionKnown: true };
    const panel = (sessionId = 'remote-chat', deviceLinkDeviceId = 'desk') => (
      <BotGlanceTabBody state={{ botId: 'one', deviceId: 'desk', activeSubTab: 'plugin:test-ext:a' }}
        ctx={{ ...ctx, sessionId, deviceLinkDeviceId }} />
    );
    try {
      remoteRoster.rows = [target];
      const view = render(panel());
      expect(screen.queryByTestId('bot-glance-subtab-plugin:test-ext:b')).toBeNull();
      expect(pluginView).not.toHaveBeenCalled();
      expect(controls).toHaveBeenLastCalledWith([], false);
      const approve = () => fireEvent.click(screen.getByText('bots.glance.allowRemoteTabOnce'));
      approve();
      expect(pluginView.mock.calls.at(-1)?.[0]).toMatchObject({
        sessionId: null, input: { remoteCompanion: {
          deviceId: 'desk', companionId: 'one', sessionId: 'remote-chat', contributionId: 'a',
        } },
      });
      act(() => revokedDevicesStore.markRevoked('desk'));
      expect(screen.queryByTestId('remote-extension')).toBeNull();
      act(() => revokedDevicesStore.clearRevoked('desk'));
      expect(screen.queryByTestId('remote-extension')).toBeNull();
      approve();
      ghost.approval.revision = '2';
      view.rerender(panel());
      expect(screen.queryByTestId('remote-extension')).toBeNull();
      approve();
      view.rerender(panel('remote-chat', 'other'));
      expect(screen.queryByTestId('remote-extension')).toBeNull();
      view.rerender(panel('other-chat'));
      expect(screen.queryByText('bots.glance.allowRemoteTabOnce')).toBeNull();
      remoteRoster.rows = [{ ...target, connectionKnown: undefined }];
      view.rerender(panel());
      expect(screen.queryByText('bots.glance.allowRemoteTabOnce')).toBeNull();
      remoteRoster.rows = [target];
      view.rerender(panel());
      approve();
      installed.mockReturnValue([]);
      view.rerender(panel());
      expect(screen.queryByTestId('remote-extension')).toBeNull();
    } finally {
      remoteRoster.rows = [];
      revokedDevicesStore.clearRevoked('desk');
      controls.mockRestore();
      installed.mockRestore();
      pluginView.mockRestore();
    }
  });

  it('embeds approved companion.tab views after overview, guards companion context, shows remote notice, and falls back when disabled', () => {
    const controls = vi.spyOn(pluginControls, 'usePluginUiControlStates').mockReturnValue([]);
    const ghost = companionHostGhost(undefined, 'test-ext', true, true);
    const installed = vi.spyOn(roster, 'useInstalledGhosts').mockReturnValue(
      [ghost] as unknown as ReturnType<typeof roster.useInstalledGhosts>,
    );
    const pluginView = vi.spyOn(pluginUi, 'PluginUiView').mockImplementation(({ sessionId, viewId, context }) => (
      <div data-testid="extension-view">{JSON.stringify({ sessionId, viewId, context })}</div>
    ));
    try {
      const panel = (botId: string, sessionId: string, deviceLinkDeviceId: string | null = null, deviceName?: string) => (
        <BotGlanceTabBody
          state={{ botId, deviceName, activeSubTab: 'plugin:test-ext:a' }}
          ctx={{ ...ctx, sessionId, deviceLinkDeviceId }}
        />
      );
      const view = render(panel('one', 'session1'));
      const strip = screen.getByTestId('bot-glance-subtabs');
      expect(strip.className).toContain('overflow-x-auto');
      expect(strip.className).not.toContain('flex-wrap');
      expect(within(strip).getAllByRole('tab').map(el => el.dataset.testid))
        .toEqual(['overview', 'plugin:test-ext:a', 'plugin:test-ext:b', 'channels', 'memory']
          .map(id => 'bot-glance-subtab-' + id));
      expect(screen.getByTestId('extension-view').textContent)
        .toBe(JSON.stringify({ sessionId: 'session1', viewId: 'panel', context: { companionTab: 'a', companion: 'one' } }));
      view.rerender(panel('two', 'session2'));
      expect(screen.getByTestId('extension-view').textContent)
        .toBe(JSON.stringify({ sessionId: 'session2', viewId: 'panel', context: { companionTab: 'a', companion: 'two' } }));
      ghost.companionsCapabilityApproved = false;
      view.rerender(panel('two', 'session2'));
      expect(screen.getByTestId('extension-view').textContent)
        .toBe(JSON.stringify({ sessionId: 'session2', viewId: 'panel', context: { companionTab: 'a' } }));
      view.rerender(panel('two', 'session2', 'remote', 'Studio Mac'));
      expect(screen.queryByTestId('extension-view')).toBeNull();
      expect(screen.queryByTestId('bot-glance-subtab-plugin:test-ext:a')).toBeNull();
      expect(screen.getByTestId('companion-plugin-tab-unavailable').textContent)
        .toBe('bots.glance.pluginTabLocalOnly:Studio Mac');
      const overview = screen.getByTestId('bot-glance-subtab-overview');
      expect(within(screen.getByTestId('bot-glance-subtabs')).getAllByRole('tab').filter(tab => tab.tabIndex === 0))
        .toEqual([overview]);
      fireEvent.keyDown(overview, { key: 'ArrowRight' });
      expect(h.patchState).toHaveBeenCalledWith(expect.objectContaining({ activeSubTab: 'channels' }));
      expect(controls).toHaveBeenLastCalledWith([], false);
      view.rerender(panel('two', 'session2'));
      expect(screen.getByTestId('extension-view')).toBeTruthy();
      installed.mockReturnValue([{ ...ghost, enabled: false }] as unknown as ReturnType<typeof roster.useInstalledGhosts>);
      view.rerender(panel('two', 'session2'));
      expect(screen.queryByTestId('extension-view')).toBeNull();
      expect(screen.getByTestId('bot-glance-subtab-overview').getAttribute('aria-selected')).toBe('true');
      installed.mockReturnValue([]);
      view.rerender(panel('two', 'session2'));
      expect(screen.queryByTestId('extension-view')).toBeNull();
      expect(screen.getByTestId('bot-glance-subtab-overview').getAttribute('aria-selected')).toBe('true');
    } finally {
      controls.mockRestore();
      installed.mockRestore();
      pluginView.mockRestore();
    }
  });

  it('treats a handled worktree task as archived in detail header and reopens it via inboxHandled instead of archiving', async () => {
    setDataOwnerGeneration('fixture-owner', 1);
    const handledAt = '2026-12-06T09:45:00Z';
    const task = makeSession({
      id: 't-wt-handled',
      title: 'Handled worktree task',
      worktreePath: '/repo/.cindy-worktrees/feat-wt',
      userSendAt: '2026-12-06T09:40:00Z',
      lastActivityAt: handledAt,
      inboxHandledAt: handledAt,
      lastTurnInboxPolicy: 'silent',
    });
    const patchMeta = vi.spyOn(sessionService, 'patchMeta').mockResolvedValue({
      ...task,
      inboxHandledAt: null,
      lastTurnInboxPolicy: null,
    });
    try {
      const summary = classifyBotWorkspaceTasks([task], new Set(), new Map(), new Map(), () => null);
      expect(summary.sidebarTasks).toHaveLength(0);
      expect(summary.archived.map((item) => item.session.id)).toEqual(['t-wt-handled']);
      const taskItem = summary.archived[0]!;
      render(
        <BotTaskDetailPane
          rootSessionId="root-s1"
          bot={{ id: 'bot-1', name: 'Cindy' }}
          selectedTaskId={task.id}
          selectedTaskDeviceId={null}
          taskItem={taskItem}
          allTasks={[taskItem]}
          viewVisible
          onBack={() => {}}
          onSelectTask={() => {}}
        />,
      );

      const restoreButton = screen.getByTestId('bot-glance-task-complete');
      expect(restoreButton.textContent).toContain('ccAgent.sidebar.inbox.restore');
      await act(async () => fireEvent.click(restoreButton));

      await waitFor(() => expect(patchMeta).toHaveBeenCalledWith(
        task.id,
        { inboxHandled: { reopen: handledAt } },
        { kind: 'local' },
      ));
      expect(h.runSessionAction).not.toHaveBeenCalled();
      expect(h.unarchiveSession).not.toHaveBeenCalled();
    } finally {
      patchMeta.mockRestore();
    }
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

  it('lets the wallpaper show through the overview, channels, memory and Level-2 detail roots', () => {
    h.sessions = [makeSession({ id: 't-1', title: 'Investigate Safari tap', userSendAt: '2026-12-06T09:40:00Z' })];
    const panel = (state: { activeSubTab?: 'overview' | 'channels' | 'memory'; selectedTaskId?: string }) => (
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy', ...state }} ctx={ctx} active shellVisible={false} />
      </UnavailableWorktreeProvider>
    );
    const view = render(panel({ activeSubTab: 'overview' }));
    const rootIsWallpaperSurface = () => view.container.firstElementChild?.classList.contains('app-wallpaper-surface');

    expect(view.container.firstElementChild).toBe(screen.getByTestId('bot-glance-panel'));
    expect(rootIsWallpaperSurface()).toBe(true);
    for (const activeSubTab of ['channels', 'memory'] as const) {
      view.rerender(panel({ activeSubTab }));
      expect(screen.queryByTestId('bot-glance-panel')).toBeNull();
      expect(rootIsWallpaperSurface()).toBe(true);
    }
    view.rerender(panel({ activeSubTab: 'overview', selectedTaskId: 't-1' }));
    expect(rootIsWallpaperSurface()).toBe(true);
    expect(screen.getByTestId('bot-glance-task-detail').classList.contains('app-wallpaper-surface')).toBe(true);
  });

  it('shows a keyboard-accessible view-does-not-complete hint only beside the active recent tasks section', async () => {
    h.sessions = [
      makeSession({ id: 'active-1', title: 'Open follow-up', userSendAt: '2026-12-06T09:50:00Z' }),
      makeSession({ id: 'snoozed-1', title: 'Snoozed task', snoozedUntil: '2099-12-07T00:00:00Z', userSendAt: '2026-12-06T09:40:00Z' }),
      makeSession({ id: 'archived-1', title: 'Archived task', status: 'archived', userSendAt: '2026-12-06T09:30:00Z' }),
    ];
    render(
      <UnavailableWorktreeProvider>
        <BotGlanceTabBody state={{ botId: 'bot-1', botName: 'Cindy', selectedTaskId: null }} ctx={ctx} active shellVisible />
      </UnavailableWorktreeProvider>,
    );

    const activeSection = screen.getByTestId('bot-glance-section-active');
    const hintButton = within(activeSection).getByTestId('bot-glance-active-hint');
    expect(hintButton.getAttribute('aria-label')).toBe('bots.glance.activeTasksHint');
    expect(within(screen.getByTestId('bot-glance-section-snoozed')).queryByTestId('bot-glance-active-hint')).toBeNull();
    expect(within(screen.getByTestId('bot-glance-section-archived')).queryByTestId('bot-glance-active-hint')).toBeNull();

    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(hintButton);
    expect(await screen.findByRole('tooltip')).toHaveProperty('textContent', 'bots.glance.activeTasksHint');
  });
});

describe('BotSidebarNestedTasks', () => {
  it('distinguishes same-title partner tasks by their cleaned group source and leaves tasks without one unchanged', () => {
    const northTask = makeSession({
      id: 'same-title-north',
      title: 'Review launch plan',
      userSendAt: '2026-12-06T10:00:00Z',
      createdBySession: buildSessionCreatedBy({
        sessionId: 'north-group-session',
        botId: 'bot-1',
        groupName: '  North   Team\nGroup  ',
      })!,
    });
    const southTask = makeSession({
      id: 'same-title-south',
      title: 'Review launch plan',
      userSendAt: '2026-12-06T09:00:00Z',
      createdBySession: buildSessionCreatedBy({
        sessionId: 'south-group-session',
        botId: 'bot-1',
        groupName: '  South   Team\nGroup  ',
      })!,
    });
    const plainTask = makeSession({
      id: 'same-title-plain',
      title: 'Review launch plan',
      userSendAt: '2026-12-06T08:00:00Z',
    });
    const summary = classifyBotWorkspaceTasks(
      [northTask, southTask, plainTask], new Set(), new Map(), new Map(), () => null,
    );

    render(<BotSidebarNestedTasks
      partnerRoute={null}
      partnerSelected={false}
      cloudHome={false}
      summary={summary}
      expanded
      activeTaskId={null}
      now={Date.now()}
    />);

    const rows = screen.getAllByTestId('bot-nested-task-row');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('North Team Group');
    expect(rows[1].textContent).toContain('South Team Group');
    expect(rows[0].textContent).toContain('Review launch plan');
    expect(rows[1].textContent).toContain('Review launch plan');
    expect(rows[2].textContent).toContain('Review launch plan');
    expect(rows[2].textContent).not.toContain('North Team Group');
    expect(rows[2].textContent).not.toContain('South Team Group');
  });

  it.each(['title', 'panel', 'scrim', 'blur'] as const)('does not commit the modal rename draft on %s', async (gesture) => {
    const session = makeSession({
      id: 'rename-modal-task',
      title: 'Original title',
      userSendAt: '2026-12-06T09:40:00Z',
    });
    const summary = classifyBotWorkspaceTasks(
      [session], new Set(), new Map([[session.id, 'done']]), new Map(), () => null,
    );
    const onRename = vi.fn();
    const unregister = registerSessionMenuActions({
      MenuComponent: () => null,
      resolveSession: () => null,
      onAction: vi.fn(),
      onRename,
      onTogglePin: vi.fn(),
      onMoveSession: vi.fn(),
    });
    try {
      render(<BotSidebarNestedTasks
        partnerRoute={null}
        partnerSelected={false}
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />);
      const row = screen.getByText(session.title!);
      const openRename = () => {
        fireEvent.contextMenu(row);
        fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' }));
        const dialog = screen.getByRole('dialog');
        const input = within(dialog).getByRole('textbox');
        return { dialog, input };
      };

      const { dialog, input } = openRename();
      fireEvent.change(input, { target: { value: 'Edited title' } });
      if (gesture === 'blur') {
        fireEvent.blur(input, { relatedTarget: null });
      } else {
        const target = gesture === 'title'
          ? within(dialog).getByRole('heading')
          : gesture === 'scrim' ? document.querySelector('.modal-scrim')! : dialog;
        fireEvent.pointerDown(target, { pointerType: 'mouse', button: 0 });
      }
      expect(onRename).not.toHaveBeenCalled();
      expect(within(screen.getByRole('dialog')).getByRole('textbox')).toHaveProperty('value', 'Edited title');
      if (gesture === 'blur') fireEvent.click(within(dialog).getByRole('button', { name: 'bots.save' }));
      else fireEvent.keyDown(input, { key: 'Enter' });
      expect(onRename).toHaveBeenCalledExactlyOnceWith(session.id, 'Edited title', session);
      expect(screen.queryByRole('dialog')).toBeNull();

      const { dialog: reopenedDialog, input: reopened } = openRename();
      fireEvent.change(reopened, { target: { value: 'Discarded title' } });
      if (gesture === 'blur') fireEvent.click(within(reopenedDialog).getByRole('button', { name: 'bots.cancel' }));
      else fireEvent.keyDown(reopened, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(onRename).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      unregister();
    }
  });

  it.each(['list', 'avatar'] as const)('exposes complete and open-in-main actions in %s mode without snooze or working complete buttons', (mode) => {
    const pending = makeSession({ id: 'pending', title: 'Pending report', userSendAt: '2026-12-06T09:40:00Z', deviceLinkDeviceId: 'other-device', deviceLinkConnectionStatus: 'disconnected' });
    const running = makeSession({ id: 'running', title: 'Working report', userSendAt: '2026-12-06T09:40:00Z' });
    const summary = classifyBotWorkspaceTasks([pending, running], new Set(['running']), new Map([['pending', 'done']]), new Map(), () => null);
    const onCompleteTask = vi.fn();
    const onTaskAction = vi.fn();
    const props = { expanded: true, activeTaskId: null, now: Date.now(), onCompleteTask, onTaskAction };
    render(mode === 'list' ? (
      <BotSidebarNestedTasks {...props} partnerRoute={null} partnerSelected={false} cloudHome={false} summary={summary} />
    ) : (
      <BotIconStripActiveTasks {...props} onToggleExpand={() => {}} entries={summary.sidebarTasks.map(item => ({
        partnerKey: 'local:bot-1', partnerRoute: null, partnerSelected: false, cloudHome: false, item,
      }))} />
    ));

    const pendingRow = screen.getByText('Pending report').closest('[data-task-bucket]')! as HTMLElement;
    const workingRow = screen.getByText('Working report').closest('[data-task-bucket]')! as HTMLElement;
    expect(within(pendingRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeNull();
    fireEvent.click(within(pendingRow).getByRole('button', { name: 'ccAgent.sidebar.inbox.complete' }));
    expect(onCompleteTask).toHaveBeenCalledExactlyOnceWith(pending);
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.openBotGlanceTab).not.toHaveBeenCalled();
    expect(within(workingRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeNull();
    expect(within(workingRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeNull();
    expect(within(workingRow).getByRole('button', { name: 'bots.workspace.openInMain' })).toBeTruthy();

    fireEvent.contextMenu(screen.getByText('Pending report'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.archived' }));
    expect(onTaskAction).toHaveBeenCalledExactlyOnceWith(pending.id, 'archive', pending);
    expect(onCompleteTask).toHaveBeenCalledTimes(1);
  });

  it.each(['list', 'avatar'] as const)('opens buddy pending tasks directly in main view on left-click in %s mode when configured while preserving new-window modifiers and split-panel escape hatch', async (mode) => {
    const task = makeSession({ id: 't-main-default', title: 'Focus in main view', userSendAt: '2026-12-06T09:40:00Z' });
    const summary = classifyBotWorkspaceTasks([task], new Set(), new Map([[task.id, 'done']]), new Map(), () => null);
    const openSessionInNewWindow = vi.fn(async () => undefined);
    const prevElectron = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { ...(prevElectron ?? {}), platform: 'darwin', maker: { ...(prevElectron?.maker ?? {}), openSessionInNewWindow } },
    });
    localStorage.setItem('bots.sidebar.pendingTaskOpenTarget', 'main');
    window.dispatchEvent(new StorageEvent('storage', { key: 'bots.sidebar.pendingTaskOpenTarget', newValue: 'main' }));
    try {
      const bot = { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' };
      const partnerRoute = '/bots/bot-1/session/root-s1';
      render(mode === 'list' ? (
        <BotSidebarNestedTasks bot={bot} partnerRoute={partnerRoute} partnerSelected cloudHome={false} summary={summary} expanded activeTaskId={null} now={Date.now()} />
      ) : (
        <BotIconStripActiveTasks expanded activeTaskId={null} now={Date.now()} onToggleExpand={() => {}} entries={summary.sidebarTasks.map((item) => ({
          partnerKey: 'local:bot-1', bot, partnerRoute, partnerSelected: true, cloudHome: false, item,
        }))} />
      ));

      const row = screen.getByText('Focus in main view').closest('[data-task-bucket]')! as HTMLElement;
      fireEvent.click(screen.getByText('Focus in main view'));
      await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/cc-agent/t-main-default'));
      expect(h.openBotGlanceTab).not.toHaveBeenCalled();

      h.navigate.mockClear();
      fireEvent.click(screen.getByText('Focus in main view'), { metaKey: true });
      await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledWith('/cc-agent/t-main-default', undefined, undefined));
      expect(h.navigate).not.toHaveBeenCalled();

      openSessionInNewWindow.mockClear();
      fireEvent(screen.getByText('Focus in main view'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
      await waitFor(() => expect(openSessionInNewWindow).toHaveBeenCalledWith('/cc-agent/t-main-default', undefined, undefined));

      fireEvent.click(within(row).getByRole('button', { name: 'bots.workspace.openInSplit' }));
      expect(h.openBotGlanceTab).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'root-s1', selectedTaskId: 't-main-default' }));

      h.openBotGlanceTab.mockClear();
      fireEvent.contextMenu(screen.getByText('Focus in main view'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'bots.workspace.openInSplit' }));
      expect(h.openBotGlanceTab).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'root-s1', selectedTaskId: 't-main-default' }));

      act(() => {
        localStorage.removeItem('bots.sidebar.pendingTaskOpenTarget');
        window.dispatchEvent(new StorageEvent('storage', { key: 'bots.sidebar.pendingTaskOpenTarget', newValue: null }));
      });
      h.navigate.mockClear();
      h.openBotGlanceTab.mockClear();
      fireEvent.click(screen.getByText('Focus in main view'));
      expect(h.openBotGlanceTab).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'root-s1', selectedTaskId: 't-main-default' }));
      expect(h.navigate).not.toHaveBeenCalled();
      expect(within(row).getByRole('button', { name: 'bots.workspace.openInMain' })).toBeTruthy();
    } finally {
      cleanup();
      localStorage.removeItem('bots.sidebar.pendingTaskOpenTarget');
      window.dispatchEvent(new StorageEvent('storage', { key: 'bots.sidebar.pendingTaskOpenTarget', newValue: null }));
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: prevElectron });
    }
  });

  it('keeps shared nested tasks read-only while allowing complete on local idle tasks', () => {
    const pending = makeSession({ id: 'local-pending', title: 'Local report', userSendAt: '2026-12-06T09:40:00Z' });
    const shared = makeSession({ id: 'shared-pending', title: 'Shared report', userSendAt: '2026-12-06T09:40:00Z', deviceLinkDeviceId: sharedTaskGuestPeer('task', 'member', 'other-device'), deviceLinkConnectionStatus: 'connected' });
    const summary = classifyBotWorkspaceTasks([pending, shared], new Set(), new Map([[pending.id, 'done'], [shared.id, 'done']]), new Map(), () => null);
    const onCompleteTask = vi.fn();
    render(<BotSidebarNestedTasks partnerRoute={null} partnerSelected={false} cloudHome={false} summary={summary} expanded activeTaskId={null} now={Date.now()} onCompleteTask={onCompleteTask} />);
    const localRow = screen.getByText('Local report').closest('[data-task-bucket]')! as HTMLElement;
    const sharedRow = screen.getByText('Shared report').closest('[data-task-bucket]')! as HTMLElement;
    expect(within(sharedRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.complete' })).toBeNull();
    expect(within(localRow).queryByRole('button', { name: 'ccAgent.sidebar.inbox.snooze' })).toBeNull();
    fireEvent.click(within(localRow).getByRole('button', { name: 'ccAgent.sidebar.inbox.complete' }));
    expect(onCompleteTask).toHaveBeenCalledExactlyOnceWith(pending);
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.openBotGlanceTab).not.toHaveBeenCalled();
  });

  it('renders only active Inbox sidebarTasks (inbox + working) without a redundant home-chat row, and opens tasks in Level-2', () => {
    const botWorkspace = '/Users/alice/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const t1 = makeSession({ id: 't-1', title: 'Fix checkout button', agentKind: 'cc', workingDir: botWorkspace, userSendAt: '2026-12-06T09:40:00Z' });
    const t2 = makeSession({ id: 't-2', title: 'Continue reviewing the draft', agentKind: 'codex', workingDir: botWorkspace, userSendAt: '2026-12-06T09:10:00Z', lastTurnEndedAt: 1765012000000 });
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

    const rows = screen.getAllByTestId('bot-nested-task-row');
    expect(rows.map((el) => el.getAttribute('data-task-status'))).toEqual(['running', 'pending', 'pending']);

    fireEvent.click(screen.getByText('Continue reviewing the draft'));
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.openBotGlanceTab).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'root-s1',
        selectedTaskId: 't-2',
      }),
    );
  });

  it('returns null when all partner tasks are settled (idle partner remains a single clean row)', () => {
    const botWorkspace = '/Users/chris/.config/Cindy/owners/owner-1/bots/bot-1/workspace';
    const settled = makeSession({ id: 't-settled', title: 'Old done task', status: 'archived', workingDir: botWorkspace, userSendAt: '2026-12-01T09:00:00Z', lastTurnEndedAt: 1764580000000 });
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

  it.each([
    ['list', 'connected', { button: 2, ctrlKey: false }],
    ['avatars', 'connected', { button: 0, ctrlKey: true }],
    ['list', 'disconnected', { button: 0, ctrlKey: false }],
  ] as const)('uses the standard actions and connection rules in %s view (%s)', async (view, connection, openingPointer) => {
    const session = makeSession({
      id: 'remote-task',
      title: 'Review checkout',
      deviceLinkDeviceId: 'remote-device',
      deviceLinkConnectionStatus: connection,
      userSendAt: '2026-12-06T09:40:00Z',
    });
    const summary = classifyBotWorkspaceTasks([session], new Set(), new Map(), new Map(), () => null);
    const onTaskAction = vi.fn();
    const partner = {
      bot: { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' },
      partnerRoute: '/bots/bot-1/session/root-s1',
      partnerSelected: true,
      cloudHome: false,
    };
    const props = { expanded: true, activeTaskId: null, now: Date.now(), onTaskAction };
    const { container } = render(
      view === 'list'
        ? <BotSidebarNestedTasks {...partner} {...props} summary={summary} />
        : <BotIconStripActiveTasks
            {...props}
            entries={[{ ...partner, partnerKey: 'bot-1', item: summary.sidebarTasks[0]! }]}
            onToggleExpand={() => {}}
          />,
    );

    const row = screen.getByText('Review checkout');
    const rowButton = row.closest('button')!;
    rowButton.focus();
    fireEvent.contextMenu(rowButton, { clientX: 280, clientY: 180 });
    const menu = screen.getByRole('menu');
    menu.focus();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
      expect(document.activeElement).toBe(rowButton);
    });
    expect(onTaskAction).not.toHaveBeenCalled();

    fireEvent.contextMenu(row, { clientX: 280, clientY: 180, ...openingPointer });
    const archiveItem = screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.archived' });
    expect(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.pin' })).toBeNull();
    fireEvent(archiveItem, new MouseEvent('pointerup', { bubbles: true, cancelable: true, ...openingPointer }));
    if (openingPointer.button !== 0 || openingPointer.ctrlKey) fireEvent.click(archiveItem, openingPointer);
    expect(onTaskAction).not.toHaveBeenCalled();
    expect(screen.getByRole('menu').contains(archiveItem)).toBe(true);

    fireEvent(archiveItem, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    fireEvent(archiveItem, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    fireEvent.click(archiveItem);
    expect(onTaskAction).toHaveBeenNthCalledWith(1, session.id, 'archive', session);

    fireEvent.contextMenu(row, { clientX: 280, clientY: 180 });
    expect(container.contains(screen.getByRole('menu'))).toBe(false);
    const deleteItem = screen.getByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.delete' });
    fireEvent.click(deleteItem);
    if (connection === 'disconnected') {
      expect(deleteItem.getAttribute('aria-disabled')).toBe('true');
      expect(onTaskAction).toHaveBeenCalledTimes(1);
    } else {
      expect(onTaskAction).toHaveBeenNthCalledWith(2, session.id, 'delete', session);
      expect(onTaskAction).toHaveBeenCalledTimes(2);
    }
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

  it('marks bot-glance as non-detachable while keeping standard sidebar tabs detachable', () => {
    expect(isTabKindDetachable('bot-glance')).toBe(false);
    expect(isTabKindDetachable('file-browser')).toBe(true);
    expect(isTabKindDetachable('terminal')).toBe(true);
  });

  it('keeps botId strictly ahead of groupId in SessionCreatedBy and parses qualified cross-device refs', () => {
    const groupOnly = buildSessionCreatedBy({
      sessionId: 's-group-main',
      title: 'Dev Group · Cindy',
      groupId: 'group-1',
      groupName: 'Dev Group',
    });
    expect(groupOnly).toEqual({
      kind: 'session',
      sessionId: 's-group-main',
      title: 'Dev Group · Cindy',
      groupId: 'group-1',
      groupName: 'Dev Group',
    });
    expect(parseSessionCreatedBy(JSON.stringify(groupOnly))).toEqual(groupOnly);

    const botWins = buildSessionCreatedBy({
      sessionId: 's-group-bot-lane',
      botId: 'bot-a',
      botName: 'Alpha',
      groupId: 'group-1',
      groupName: 'Dev Group',
    });
    expect(botWins?.botId).toBe('bot-a');
    expect(botWins?.groupId).toBeUndefined();
    expect(botWins?.groupName).toBe('Dev Group');
    expect(parseSessionCreatedBy(JSON.stringify(botWins))).toEqual(botWins);

    expect(parseQualifiedSessionRef('mac-b::s-remote', 'mac-a')).toEqual({
      deviceId: 'mac-b',
      sessionId: 's-remote',
    });
    expect(parseQualifiedSessionRef('s-local', 'mac-a')).toEqual({
      deviceId: 'mac-a',
      sessionId: 's-local',
    });
  });

  it('assigns group default Cindy tasks (and their child tasks) to the group while keeping group-partner tasks exclusively under partners', () => {
    const groupMain = makeSession({ id: 'g-main', title: 'Group Cindy Main' });
    const groupChildByTag = makeSession({
      id: 'g-child-tag',
      title: 'Group Cindy Direct Child',
      createdBySession: { kind: 'session', sessionId: 'g-main', groupId: 'group-1', groupName: 'Dev Group' },
    });
    const groupChildByParent = makeSession({
      id: 'g-child-hop',
      title: 'Group Cindy Derived Child',
      createdBySession: { kind: 'session', sessionId: 'g-main' },
    });
    const groupPartnerLane = makeSession({
      id: 'bot-group-lane',
      source: 'bot',
      companion: { id: 'bot-1', role: 'group' },
      title: 'Partner Group Lane',
    });
    const groupPartnerChild = makeSession({
      id: 'bot-group-child',
      title: 'Partner Group Child',
      createdBySession: { kind: 'session', sessionId: 'bot-group-lane', botId: 'bot-1', botName: 'Mimi' },
    });
    const indexedPartnerChild = makeSession({
      id: 'bot-indexed-child',
      title: 'Indexed Partner Child',
    });
    const plainTask = makeSession({ id: 'plain-1', title: 'Ordinary Task' });

    const creatorIndex = new Map<string, ReadonlySet<string>>([
      [JSON.stringify([null, 'bot-indexed-child']), new Set(['bot-1'])],
    ]);

    const byGroup = collectGroupAssistantSessions(
      [
        groupMain,
        groupChildByTag,
        groupChildByParent,
        groupPartnerLane,
        groupPartnerChild,
        indexedPartnerChild,
        plainTask,
      ],
      [{ id: 'group-1', assistantSessionIds: ['g-main'] }],
      creatorIndex,
    );

    const groupIds = (byGroup.get('group-1') ?? []).map((item) => item.id).sort();
    expect(groupIds).toEqual(['g-child-hop', 'g-child-tag', 'g-main']);
  });

  it.each([5, 10])('toggles all %i partner tasks inline without navigating or opening the overview', (count) => {
    const tasks = Array.from({ length: count }, (_, index) =>
      makeSession({
        id: `partner-${index}`,
        title: `Partner task ${index}`,
        userSendAt: `2026-12-06T09:${10 + index}:00Z`,
      }),
    );
    const summary = classifyBotWorkspaceTasks(tasks, new Set(), new Map(), new Map(), () => null);
    render(
      <BotSidebarNestedTasks
        bot={{ id: 'bot-2', name: 'Partner', sessionId: 'root-s2' }}
        partnerRoute="/bots/bot-2/session/root-s2"
        partnerSelected={false}
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
      />,
    );

    const toggle = screen.getByRole('button', { name: `bots.workspace.viewAllTasks:${count}` });
    expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(3);
    fireEvent.click(toggle);
    expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(count);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'bots.list.showLess' }));
    expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(3);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.openBotGlanceTab).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByText('Partner task 0'));
    expect(h.openBotGlanceTab).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'root-s2', selectedTaskId: 'partner-0' }),
    );
  });

  it('expands all group nested tasks when bot is null and returns to three on collapse', () => {
    const tasks = Array.from({ length: 22 }, (_, index) =>
      makeSession({
        id: `gt-${index + 1}`,
        title: `Group task ${index + 1}`,
        userSendAt: `2026-12-06T09:${String(10 + index).padStart(2, '0')}:00Z`,
      }),
    );
    const summary = classifyBotWorkspaceTasks(tasks, new Set(), new Map(), new Map(), () => null);
    render(
      <BotSidebarNestedTasks
        bot={null}
        partnerRoute="/bots/groups/group-1"
        partnerSelected={false}
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />,
    );

    expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(3);
    fireEvent.click(screen.getByTestId('bot-nested-view-all'));
    expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(22);
    fireEvent.click(screen.getByTestId('bot-nested-view-all'));
    expect(screen.getAllByTestId('bot-nested-task-row')).toHaveLength(3);
  });

  it('shows a single priority-sorted 3-row preview without inbox/working headers so running tasks stay visible', () => {
    const oldIdle = Array.from({ length: 5 }, (_, index) =>
      makeSession({
        id: `old-idle-${index + 1}`,
        title: `Old idle ${index + 1}`,
        userSendAt: `2026-12-0${index + 1}T09:00:00Z`,
      }),
    );
    const liveWorking = makeSession({
      id: 'live-working-1',
      title: 'Latest running task',
      userSendAt: '2026-12-01T08:00:00Z',
    });
    const summary = classifyBotWorkspaceTasks(
      [...oldIdle, liveWorking],
      new Set([liveWorking.id]),
      new Map(),
      new Map(),
      () => null,
    );

    render(
      <BotSidebarNestedTasks
        bot={{ id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' }}
        partnerRoute="/bots/bot-1/session/root-s1"
        partnerSelected
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
        now={Date.now()}
        onCompleteTask={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('bot-nested-section-inbox')).toBeNull();
    expect(screen.queryByTestId('bot-nested-section-working')).toBeNull();
    expect(screen.getAllByTestId('bot-nested-task-row').map((el) => el.textContent)).toEqual([
      expect.stringContaining('Latest running task'),
      expect.stringContaining('Old idle 5'),
      expect.stringContaining('Old idle 4'),
    ]);
    expect(screen.getByTestId('bot-nested-view-all')).toBeTruthy();
  });

  it('shows a single compact 3-row preview in avatar mode without inbox/working headers', () => {
    const oldIdle = Array.from({ length: 5 }, (_, index) =>
      makeSession({
        id: `strip-idle-${index + 1}`,
        title: `Strip idle ${index + 1}`,
        userSendAt: `2026-12-0${index + 1}T09:00:00Z`,
      }),
    );
    const liveWorking = makeSession({
      id: 'strip-working-1',
      title: 'Strip running task',
      userSendAt: '2026-12-01T08:00:00Z',
    });
    const summary = classifyBotWorkspaceTasks(
      [...oldIdle, liveWorking],
      new Set([liveWorking.id]),
      new Map(),
      new Map(),
      () => null,
    );

    render(
      <BotIconStripActiveTasks
        entries={summary.sidebarTasks.map((item) => ({
          partnerKey: 'local:bot-1',
          bot: { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' },
          partnerRoute: '/bots/bot-1/session/root-s1',
          partnerSelected: true,
          cloudHome: false,
          item,
        }))}
        expanded
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={vi.fn()}
        onCompleteTask={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('bot-icons-section-inbox')).toBeNull();
    expect(screen.queryByTestId('bot-icons-section-working')).toBeNull();
    expect(screen.getByTestId('bot-icons-active-toggle').textContent).not.toContain('ccAgent.sidebar.inbox.inbox');
    expect(screen.getAllByTestId('bot-icons-task-row').map((el) => el.textContent)).toEqual([
      expect.stringContaining('Strip running task'),
      expect.stringContaining('Strip idle 5'),
      expect.stringContaining('Strip idle 4'),
    ]);
  });

  it('attributes group default Cindy sessions inside bots/cindy-default/workspace to the group rather than cindy-default partner', () => {
    const groupCindyWorkspaceSession = makeSession({
      id: 'group-cindy-ws',
      title: '群聊·Cindy · 回复GROUP-CINDY-OK',
      workingDir: '/Users/dev/owners/u1/bots/cindy-default/workspace',
      projectDir: '/Users/dev/owners/u1/bots/cindy-default/workspace',
      workspaceKind: 'project',
      source: 'desktop',
    });
    const partnerInGroupTask = makeSession({
      id: 'partner-in-group-ws',
      title: '群伙伴验收任务',
      createdBySession: {
        kind: 'session',
        sessionId: 'partner-lane-1',
        botId: 'bot-partner',
        botName: 'Partner',
      },
    });
    const index = new Map<string, ReadonlySet<string>>([
      [JSON.stringify(['project', null, 'cindy-default']), new Set(['cindy'])],
      ['creator:[null,"bot-partner"]', new Set(['bot-partner'])],
    ]);

    const grouped = collectGroupAssistantSessions(
      [groupCindyWorkspaceSession, partnerInGroupTask],
      [{ id: 'group-live', assistantSessionIds: ['group-cindy-ws'] }],
      index,
    );

    expect(grouped.get('group-live')?.map((s) => s.id)).toEqual(['group-cindy-ws']);
  });

  it('releases manual unread hold and passes deviceId when clicking mark-read in nested task menu', () => {
    const remoteTask = makeSession({
      id: 'shared-nested',
      title: 'Remote unread task',
      deviceLinkDeviceId: 'dev-a',
      deviceLinkConnectionStatus: 'connected',
    });
    const peerTask = makeSession({
      id: 'shared-nested',
      title: 'Peer task on another device',
      deviceLinkDeviceId: 'dev-b',
      deviceLinkConnectionStatus: 'connected',
    });
    const summary = classifyBotWorkspaceTasks(
      [remoteTask, peerTask],
      new Set(),
      new Map(),
      new Map(),
      (sessionId, deviceId) =>
        sessionId === 'shared-nested' && deviceId === 'dev-a'
          ? {
              sessionId,
              phase: 'completed',
              attention: true,
              compactDetail: '',
              completionToken: 'manual:nested-1',
            }
          : null,
      undefined,
      Infinity,
    );
    expect(summary.allTasks.find((item) => item.session.deviceLinkDeviceId === 'dev-a')?.unreadDone).toBe(true);
    expect(summary.allTasks.find((item) => item.session.deviceLinkDeviceId === 'dev-b')?.unreadDone).toBe(false);

    h.clearSessionAttention.mockReturnValue(true);
    render(
      <BotSidebarNestedTasks
        bot={{ id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' }}
        partnerRoute="/bots/bot-1/session/root-s1"
        partnerSelected
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId="shared-nested"
        now={Date.now()}
        onCompleteTask={vi.fn()}
      />,
    );

    const rows = screen.getAllByTestId('bot-nested-task-row');
    fireEvent.contextMenu(rows[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'agentIsland.native.markRead' }));

    expect(h.releaseManualUnreadHold).toHaveBeenCalledWith('shared-nested', 'dev-a');
    expect(h.clearSessionAttention).toHaveBeenCalledWith('shared-nested', {
      intent: 'passive',
      deviceId: 'dev-a',
    });
    expect(h.releaseManualUnreadHold.mock.invocationCallOrder[0]).toBeLessThan(
      h.clearSessionAttention.mock.invocationCallOrder[0],
    );
  });

  it('exposes accessible status labels and keyboard-focusable tooltips on nested task rows and updates unread to canContinue after reading', async () => {
    const tError = makeSession({ id: 't-err', title: 'Failed task', userSendAt: '2026-12-06T09:50:00Z' });
    const tAwaiting = makeSession({ id: 't-wait', title: 'Needs answer', userSendAt: '2026-12-06T09:40:00Z' });
    const tRunning = makeSession({ id: 't-run', title: 'Running task', userSendAt: '2026-12-06T09:30:00Z' });
    const tUnread = makeSession({ id: 't-unread', title: 'Delivered report', userSendAt: '2026-12-06T09:20:00Z' });
    const tIdle = makeSession({ id: 't-idle', title: 'Idle follow-up', userSendAt: '2026-12-06T09:10:00Z' });

    const buildSummary = (unreadReport: boolean) => classifyBotWorkspaceTasks(
      [tError, tAwaiting, tRunning, tUnread, tIdle],
      new Set(['t-run']),
      new Map([
        ['t-err', 'error'],
        ['t-wait', 'awaiting'],
        ...(unreadReport ? [['t-unread', 'done'] as const] : []),
      ]),
      new Map(),
      () => null,
    );

    const { rerender } = render(
      <BotSidebarNestedTasks
        partnerRoute={null}
        partnerSelected={false}
        cloudHome={false}
        summary={buildSummary(true)}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />,
    );
    fireEvent.click(screen.getByTestId('bot-nested-view-all'));

    const rowIcon = (title: string) => {
      const row = screen.getByText(title).closest('[data-testid="bot-nested-task-row"]') as HTMLElement;
      return within(row).getByRole('img');
    };

    expect(rowIcon('Failed task').getAttribute('aria-label')).toBe('bots.collab.status.failed');
    expect(rowIcon('Needs answer').getAttribute('aria-label')).toBe('bots.avatarStatus.awaiting');
    expect(rowIcon('Running task').getAttribute('aria-label')).toBe('bots.workspace.inProgress');
    expect(rowIcon('Delivered report').getAttribute('aria-label')).toBe('bots.glance.unread');
    expect(rowIcon('Idle follow-up').getAttribute('aria-label')).toBe('bots.workspace.canContinue');
    expect(rowIcon('Idle follow-up').getAttribute('aria-label')).not.toBe('bots.workspace.done');
    expect(botTaskStatusLabelKey('snoozed')).toBe('ccAgent.sidebar.inbox.snoozed');
    expect(botTaskStatusLabelKey('done')).toBe('bots.workspace.done');
    expect(botTaskStatusLabelKey(null)).toBeNull();

    const deliveredButton = screen.getByText('Delivered report').closest('button')!;
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(deliveredButton.getAttribute('aria-label')).toBe('Delivered report');
    expect(screen.getByRole('button', { name: 'Delivered report' })).toBe(deliveredButton);
    expect(deliveredButton.getAttribute('aria-description')).toBe('bots.glance.unread');
    expect(deliveredButton.querySelector('[role="img"]')?.closest('[title]')).toBeNull();
    act(() => deliveredButton.focus());
    expect(await screen.findByRole('tooltip')).toHaveProperty('textContent', 'bots.glance.unread');
    act(() => deliveredButton.blur());

    rerender(
      <BotSidebarNestedTasks
        partnerRoute={null}
        partnerSelected={false}
        cloudHome={false}
        summary={buildSummary(false)}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />,
    );

    expect(rowIcon('Delivered report').getAttribute('aria-label')).toBe('bots.workspace.canContinue');
    const updatedDeliveredButton = screen.getByText('Delivered report').closest('button')!;
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(updatedDeliveredButton.getAttribute('aria-label')).toBe('Delivered report');
    expect(screen.getByRole('button', { name: 'Delivered report' })).toBe(updatedDeliveredButton);
    expect(updatedDeliveredButton.getAttribute('aria-description')).toBe('bots.workspace.canContinue');
    expect(updatedDeliveredButton.querySelector('[role="img"]')?.closest('[title]')).toBeNull();
    act(() => updatedDeliveredButton.focus());
    expect(await screen.findByRole('tooltip')).toHaveProperty('textContent', 'bots.workspace.canContinue');
    fireEvent.click(updatedDeliveredButton);
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/cc-agent/t-unread'));
  });

  it('exposes accessible status labels and tooltip on collapsed BotIconStripActiveTasks summary indicators', async () => {
    const tError = makeSession({ id: 'strip-err', title: 'Err', userSendAt: '2026-12-06T09:50:00Z' });
    const tAwaiting = makeSession({ id: 'strip-wait', title: 'Wait', userSendAt: '2026-12-06T09:40:00Z' });
    const tRunning = makeSession({ id: 'strip-run', title: 'Run', userSendAt: '2026-12-06T09:30:00Z' });
    const tUnread = makeSession({ id: 'strip-unread', title: 'Unread', userSendAt: '2026-12-06T09:20:00Z' });
    const summary = classifyBotWorkspaceTasks(
      [tError, tAwaiting, tRunning, tUnread],
      new Set(['strip-run']),
      new Map([['strip-err', 'error'], ['strip-wait', 'awaiting'], ['strip-unread', 'done']]),
      new Map(),
      () => null,
    );

    const entries = summary.sidebarTasks.map((item) => ({
      partnerKey: 'local:bot-1',
      bot: { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' },
      partnerRoute: '/bots/bot-1/session/root-s1',
      partnerSelected: true,
      cloudHome: false,
      item,
    }));

    const { rerender } = render(
      <BotIconStripActiveTasks
        entries={entries}
        expanded={false}
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={vi.fn()}
      />,
    );

    const toggle = screen.getByTestId('bot-icons-active-toggle');
    const labels = within(toggle).getAllByRole('img').map((el) => el.getAttribute('aria-label'));
    expect(toggle.querySelector('[role="img"][title]')).toBeNull();
    expect(labels).toEqual([
      'bots.collab.status.failed',
      'bots.avatarStatus.awaiting',
      'bots.workspace.inProgress',
      'bots.glance.unread',
    ]);

    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(toggle);
    expect(await screen.findByRole('tooltip')).toHaveProperty(
      'textContent',
      'bots.collab.status.failed · bots.avatarStatus.awaiting · bots.workspace.inProgress · bots.glance.unread',
    );
    fireEvent.blur(toggle);

    rerender(
      <BotIconStripActiveTasks
        entries={entries}
        expanded
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={vi.fn()}
      />,
    );

    expect(screen.getByTestId('bot-icons-active-toggle')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(within(toggle).queryAllByRole('img')).toHaveLength(0);
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(toggle);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.blur(toggle);

    rerender(
      <BotIconStripActiveTasks
        entries={entries}
        expanded={false}
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={vi.fn()}
      />,
    );

    expect(screen.getByTestId('bot-icons-active-toggle')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(toggle);
    expect(await screen.findByRole('tooltip')).toHaveProperty(
      'textContent',
      'bots.collab.status.failed · bots.avatarStatus.awaiting · bots.workspace.inProgress · bots.glance.unread',
    );
  });

  it('keeps collapsed SectionCollapse clip wrappers padding-free so collapsed nested tasks reserve zero height', () => {
    const session = makeSession({
      id: 'collapsed-spacing-task',
      title: 'Collapsed spacing task',
      userSendAt: '2026-12-06T09:40:00Z',
    });
    const summary = classifyBotWorkspaceTasks(
      [session],
      new Set(['collapsed-spacing-task']),
      new Map(),
      new Map(),
      () => null,
    );
    const { container, rerender } = render(
      <BotSidebarNestedTasks
        partnerRoute={null}
        partnerSelected={false}
        cloudHome={false}
        summary={summary}
        expanded={false}
        activeTaskId={null}
        now={Date.now()}
      />,
    );

    const collapsedClip = container.querySelector('[data-sidebar-section-clip]')!;
    expect(collapsedClip.getAttribute('data-sidebar-section-collapsed')).toBe('true');
    expect(collapsedClip.className).not.toMatch(/\bp[tby]?-/);
    expect(container.querySelector('[data-testid="bot-nested-tasks"]')).toBeNull();

    rerender(
      <BotSidebarNestedTasks
        partnerRoute={null}
        partnerSelected={false}
        cloudHome={false}
        summary={summary}
        expanded
        activeTaskId={null}
        now={Date.now()}
      />,
    );
    expect(screen.getByTestId('bot-nested-tasks').className).toContain('pt-1 pb-1');

    const entries = summary.sidebarTasks.map((item) => ({
      partnerKey: 'local:bot-1',
      bot: { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' },
      partnerRoute: '/bots/bot-1/session/root-s1',
      partnerSelected: false,
      cloudHome: false,
      item,
    }));
    const strip = render(
      <BotIconStripActiveTasks
        entries={entries}
        expanded={false}
        activeTaskId={null}
        now={Date.now()}
        onToggleExpand={vi.fn()}
      />,
    );
    const stripClip = strip.container.querySelector('[data-sidebar-section-clip]')!;
    expect(stripClip.getAttribute('data-sidebar-section-collapsed')).toBe('true');
    expect(stripClip.className).not.toMatch(/\bp[tby]?-/);
  });
});

it('returns a snoozed task to the inbox when its snooze ends without any other change', () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-06T10:00:00Z') });
  try {
    const task = makeSession({ id: 't-wake', title: 'Wake later', agentKind: 'cc', snoozedUntil: '2026-12-06T10:05:00Z', snoozedAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T09:00:00Z' });
    const sessions = [task];
    const { result } = renderHook(() => useTaskInboxClock(sessions));
    const bucketAt = (nowMs: number) => {
      const summary = classifyBotWorkspaceTasks(sessions, new Set(), new Map([['t-wake', 'done']]), new Map(), () => null, undefined, undefined, undefined, { nowMs });
      return [...summary.inbox.map(() => 'inbox'), ...summary.working.map(() => 'working'), ...summary.snoozed.map(() => 'snoozed')];
    };
    expect(bucketAt(result.current)).toEqual(['snoozed']);
    act(() => { vi.advanceTimersByTime(4 * 60_000); });
    expect(bucketAt(result.current)).toEqual(['snoozed']);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(bucketAt(result.current)).toEqual(['inbox']);
  } finally {
    vi.useRealTimers();
  }
});

it('rechecks snooze deadlines when the window regains focus after sleep', () => {
  vi.useFakeTimers({ now: Date.parse('2026-12-06T10:00:00Z') });
  try {
    const sessions = [makeSession({ id: 't-sleep', title: 'Wake after sleep', agentKind: 'cc', snoozedUntil: '2026-12-06T10:05:00Z', snoozedAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T09:00:00Z' })];
    const { result } = renderHook(() => useTaskInboxClock(sessions));
    vi.setSystemTime(Date.parse('2026-12-06T11:00:00Z'));
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(result.current).toBe(Date.parse('2026-12-06T11:00:00Z'));
  } finally {
    vi.useRealTimers();
  }
});
