// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentIslandCompanionChatRead, AgentIslandCompanionChatsInput } from '../../shared/agentIsland';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

const state = vi.hoisted(() => ({
  sessions: ['a', 'b', 'c'].map((id) => ({ id, status: 'active' })) as Record<string, unknown>[],
  history: null as Record<string, unknown>[] | null,
  remoteSessions: [] as Record<string, unknown>[],
  attention: new Map<string, string>([
    ['a', 'done'],
    ['b', 'done'],
    ['c', 'done'],
  ]),
  empty: new Map(),
  localActivities: new Map<string, unknown>(),
  running: new Map<string, { isRunning: boolean }>(),
  starting: new Set<string>(),
  background: new Set<string>(),
  commandWork: new Set<string>(),
  workers: new Map<string, ReadonlySet<string>>(),
  owner: { dataOwnerId: 'owner-a', generation: 1 },
  isLoading: false,
  historyLoading: false,
  historyError: null as Error | null,
  publish: vi.fn().mockResolvedValue(undefined),
  autoRuns: new Map<string, { nextFireAt: number }[]>(),
  turnInboxPolicies: new Map<string, 'silent' | 'notify'>(),
}));
const autoRunsFor = vi.hoisted(() => ({
  read: undefined as unknown as (session: { id: string }) => { nextFireAt: number }[] | undefined,
}));
const botState = vi.hoisted(() => ({
  bots: [] as unknown[],
  unread: {} as Record<string, number>,
  groups: [] as unknown[],
  unreadGroups: new Set<string>(),
  remote: [] as unknown[],
  markRead: vi.fn(),
  markRemoteRead: vi.fn(),
}));
vi.mock('@/features/bots/useBotUnreadSync', () => ({ useBotUnreadSync: () => {} }));
vi.mock('@/features/bots/botStore', () => ({ useBotProfiles: () => botState.bots, useBotUnreadCounts: () => botState.unread,
  canonicalBotSessionId: (bot: { sessions: { id: string; role?: string; kind?: string }[] }) => bot.sessions.find(session => session.role === 'canonical' || session.kind === 'chat')?.id,
}));
vi.mock('@/features/bots/botGroupStore', () => ({ useBotGroupList: () => ({ groups: botState.groups }) }));
vi.mock('@/features/bots/botReadState', () => ({
  isBotGroupUnread: (group: { id: string }) => botState.unreadGroups.has(group.id),
  subscribeBotReadState: () => () => {},
  getBotLastReadAtMap: () => ({}),
  markBotRead: botState.markRead,
}));
vi.mock('@/features/bots/useRemoteBots', () => ({
  useRemoteBotSync: () => {},
  useRemoteBots: () => botState.remote,
  useRemoteCindyIds: () => new Set<string>(),
  markRemoteBotRead: botState.markRemoteRead,
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({}) }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => state.owner,
  subscribeDataOwnerGeneration: () => () => {},
  isDataOwnerPushCurrent: (stamp: { dataOwnerId: string; ownerGeneration: number }) =>
    stamp.dataOwnerId === state.owner.dataOwnerId && stamp.ownerGeneration === state.owner.generation,
  isDataOwnerGenerationCurrent: (owner: typeof state.owner) =>
    owner.dataOwnerId === state.owner.dataOwnerId && owner.generation === state.owner.generation,
}));
vi.mock('@/lib/sessionStartingStore', () => ({ useStartingSessionIds: () => state.starting }));
vi.mock('@/lib/sessionBackgroundActivityStore', () => ({
  useBackgroundActivitySessionIds: () => state.background,
  useBackgroundCommandWorkSessionIds: () => state.commandWork,
}));
vi.mock('@/features/cc-agent/hooks/useOrcaLeadWorkerMap', () => ({
  useOrcaLeadWorkerMap: (sessions: { id: string }[]) =>
    new Map([...state.workers].filter(([lead]) => sessions.some((session) => session.id === lead))),
}));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: (options: { includeArchived: string }) => ({
    sessions:
      options.includeArchived === 'archived' ? (state.history ?? state.sessions) : state.sessions,
    isLoading: options.includeArchived === 'archived' ? state.historyLoading : state.isLoading,
    error: options.includeArchived === 'archived' ? state.historyError : null,
  }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    subscribe: () => () => {},
    getMergedRemoteSessions: () => state.remoteSessions,
    getVisibleMergedRemoteSessions: () => state.remoteSessions,
    getSessionDeviceId: () => undefined,
  },
  useRemoteFailedScheduleRows: () => new Set<string>(),
}));
vi.mock('@/features/cc-agent/hooks/useAutomationScheduleSessionIndex', () => ({
  usePublishedAutomationScheduleSessionIndex: () => state.empty,
  useLocalFailedScheduleSessionIds: () => new Set<string>(),
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  getRemoteSessionActivity: () => undefined,
  getRemoteSessionActivityRevision: () => 0,
  subscribeRemoteSessionActivity: () => () => {},
  remoteActionableActivityKey: (sessionId: string, deviceId: string) => `${deviceId}:${sessionId}`,
  useActionableRemoteSessionActivities: () => new Map(),
}));
const emptySet = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: () => () => {},
    getRunningSnapshot: () => state.running,
    subscribePendingIssueConfirmSessionIds: () => () => {},
    getPendingIssueConfirmSessionIds: () => emptySet,
  },
}));
vi.mock('@/lib/sessionAttentionStore', () => ({
  useSessionAttentionKinds: () => state.attention,
  getSessionAttentionKinds: () => state.attention,
  subscribeSessionAttention: () => () => undefined,
}));
vi.mock('@/features/scheduler/lib/inboxAutoRuns', () => ({
  useInboxAutoRuns: () => {
    autoRunsFor.read ??= (session) => state.autoRuns.get(session.id);
    return autoRunsFor.read;
  },
}));
vi.mock('@/state/agentIslandActivity', () => ({
  useLocalTurnInboxPolicies: () => state.turnInboxPolicies,
  useAgentIslandActivityMap: () => state.localActivities,
  useActionableAgentIslandActivities: () => state.localActivities,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }),
}));

import { AppBadgeAttentionSync } from '../components/layout/AppBadgeAttentionSync';
import {
  persistCreators,
  persistHideIm,
  persistHideTaskCreated,
  persistLastActivity,
  persistTags,
} from '../features/cc-agent/hooks/helpers/sidebarFilterCore';
import { useSessionDisplayRunningState } from '../features/cc-agent/hooks/useSessionDisplayRunningState';
import { useTaskListMode } from '../hooks/useTaskListMode';
import { useNavigationAttention } from '../lib/navigationAttentionStore';

afterEach(() => {
  cleanup();
  localStorage.clear();
  const modeHook = renderHook(useTaskListMode);
  act(() => {
    modeHook.result.current.setMode('tasks');
  });
  modeHook.unmount();
  persistHideTaskCreated(false, 'tasks');
  persistHideTaskCreated(false, 'inbox');
  persistHideIm(false, 'tasks');
  persistHideIm(false, 'inbox');
  persistCreators('all', state.owner.dataOwnerId, 'tasks');
  persistCreators('all', state.owner.dataOwnerId, 'inbox');
  persistLastActivity('all', 'tasks');
  persistLastActivity('all', 'inbox');
  vi.useRealTimers();
  botState.bots = []; botState.unread = {}; botState.groups = []; botState.unreadGroups = new Set(); botState.remote = [];
  vi.unstubAllGlobals();
  state.publish.mockClear();
  botState.markRead.mockClear(); botState.markRemoteRead.mockClear();
  state.isLoading = false;
  state.historyLoading = false;
  state.historyError = null;
  state.sessions = ['a', 'b', 'c'].map((id) => ({ id, status: 'active' }));
  state.history = null;
  state.remoteSessions = [];
  state.localActivities = new Map();
  state.autoRuns = new Map();
  state.turnInboxPolicies = new Map();
  state.running = new Map();
  state.starting = new Set();
  state.background = new Set();
  state.commandWork = new Set();
  state.workers = new Map();
  state.attention = new Map([
    ['a', 'done'],
    ['b', 'done'],
    ['c', 'done'],
  ]);
});

describe('app badge projection lifecycle', () => {
  it('syncs companion unread independently of task loading and applies owner-fenced island reads', () => {
    const set = vi.fn<(input: AgentIslandCompanionChatsInput) => Promise<{ ok: true }>>().mockResolvedValue({ ok: true });
    let read!: (chat: AgentIslandCompanionChatRead, stamp: DataOwnerPushStamp) => void;
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish, agentIsland: {
      setCompanionChats: set,
      onCompanionChatRead: (cb: typeof read) => { read = cb; return () => {}; },
    } });
    const local = { id: 'bot', name: 'Cindy', avatar: '', avatarColor: 'blue', createdAt: 1,
      lastMessageAt: 100, lastMessageRole: 'assistant', lastMessagePreview: 'new reply',
      sessions: [{ id: 'chat', role: 'canonical' }] };
    botState.bots = [local, { ...local, id: 'hidden', hiddenAt: 1, sessions: [{ id: 'hidden-chat', role: 'canonical' }] }];
    botState.unread = { bot: 2, hidden: 1 };
    botState.remote = [{ id: 'remote', sessionId: 'remote-chat', deviceId: 'other-computer', name: 'Remote',
      avatar: '', avatarColor: 'blue', activityAt: 100, lastReplyAt: 100, readAt: 50, preview: 'remote reply', online: false }];
    state.isLoading = true;
    const view = render(<AppBadgeAttentionSync />);
    const snapshot = set.mock.calls.at(-1)![0];
    expect(snapshot.chats).toEqual([
      expect.objectContaining({ sessionId: 'chat', visible: true, unread: true }),
      expect.objectContaining({ sessionId: 'hidden-chat', visible: false }),
      expect.objectContaining({ sessionId: 'remote-chat', deviceId: 'other-computer', unread: true }),
    ]);
    const stamp = { dataOwnerId: state.owner.dataOwnerId, ownerGeneration: state.owner.generation };
    read({ ...snapshot.chats[0], readThroughAt: 100 }, stamp);
    expect(botState.markRead).toHaveBeenCalledWith('bot', 100);
    read({ ...snapshot.chats[2], readThroughAt: 100 }, stamp);
    expect(botState.markRemoteRead).toHaveBeenCalledWith('other-computer', 'remote', 100);
    read({ ...snapshot.chats[0], readThroughAt: 200 }, { ...stamp, ownerGeneration: 0 });
    expect(botState.markRead).toHaveBeenCalledTimes(1);
    botState.remote = botState.remote.map(bot => ({ ...(bot as object), online: true }));
    view.rerender(<AppBadgeAttentionSync />);
    expect(set).toHaveBeenCalledTimes(2);
    botState.unread = {};
    view.rerender(<AppBadgeAttentionSync />);
    expect(set.mock.calls.at(-1)![0].chats[0].unread).toBe(false);
  });
  it('counts a companion once when only its topics are unread and keeps topics off the island', () => {
    const set = vi.fn<(input: AgentIslandCompanionChatsInput) => Promise<{ ok: true }>>().mockResolvedValue({ ok: true });
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish, agentIsland: { setCompanionChats: set } });
    state.attention = new Map();
    const companion = { avatar: '', avatarColor: 'blue', createdAt: 1, lastMessageAt: 100, lastMessageRole: 'assistant', lastMessagePreview: 'main reply' };
    const topic = (id: string, unreadCount?: number) => ({ id, role: 'thread', status: 'active', unreadCount, lastMessageAt: 900, lastMessagePreview: 'topic reply' });
    botState.bots = [
      { ...companion, id: 'topics', name: 'Topics', sessions: [{ id: 'topics-chat', role: 'canonical' }, topic('t-1', 3), topic('t-2', 4)] },
      { ...companion, id: 'both', name: 'Both', sessions: [{ id: 'both-chat', role: 'canonical' }, topic('t-3', 1)] },
      { ...companion, id: 'quiet', name: 'Quiet', sessions: [{ id: 'quiet-chat', role: 'canonical' }, topic('t-4', 0), topic('t-5')] },
      { ...companion, id: 'hidden', name: 'Hidden', hiddenAt: 1, sessions: [{ id: 'hidden-chat', role: 'canonical' }, topic('t-6', 2)] },
    ];
    botState.unread = { both: 5 };
    render(<AppBadgeAttentionSync />);
    expect(state.publish.mock.calls.at(-1)?.[0]).toMatchObject({ count: 2 });
    expect(set.mock.calls.at(-1)![0].chats.map(chat => [chat.sessionId, chat.unread])).toEqual([
      ['topics-chat', false], ['both-chat', true], ['quiet-chat', false], ['hidden-chat', false],
    ]);
    expect(JSON.stringify(set.mock.calls.at(-1)![0])).not.toContain('topic reply');
  });
  it('never sends a blank second line to the island card', () => {
    const set = vi.fn<(input: AgentIslandCompanionChatsInput) => Promise<{ ok: true }>>().mockResolvedValue({ ok: true });
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish,
      agentIsland: { setCompanionChats: set } });
    const companion = { avatar: '', avatarColor: 'blue', createdAt: 1, lastMessageAt: 100 };
    botState.bots = [
      { ...companion, id: 'user-turn', name: 'Waiting', lastMessageRole: 'user',
        lastMessagePreview: 'my question', description: '', sessions: [{ id: 'user-turn-chat', role: 'canonical' }] },
      { ...companion, id: 'blank-preview', name: 'Blank', lastMessageRole: 'assistant',
        lastMessagePreview: '   ', description: 'Delivery steward', sessions: [{ id: 'blank-chat', role: 'canonical' }] },
    ];
    botState.remote = [{ id: 'remote', sessionId: 'remote-chat', deviceId: 'other-computer', name: 'Remote',
      avatar: '', avatarColor: 'blue', activityAt: 100, lastReplyAt: 100, description: '',
      preview: ' \u200B ', online: false }];
    render(<AppBadgeAttentionSync />);
    const chats = set.mock.calls.at(-1)![0].chats;
    expect(chats.map(chat => [chat.sessionId, chat.preview])).toEqual([
      ['user-turn-chat', 'bots.list.startChat'],
      ['blank-chat', 'Delivery steward'],
      ['remote-chat', 'bots.list.startChat'],
    ]);
  });

  it.each(['done', 'awaiting', 'error'])('excludes hidden Make tasks with %s attention while retaining notification deduplication IDs', (kind) => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    state.sessions = [
      ...state.sessions,
      { id: 'make', status: 'active', source: 'cindy-make' },
      { id: 'make-merge', status: 'active', source: 'cindy-make-merge' },
    ];
    state.history = [{ id: 'archived-make', status: 'archived', source: 'cindy-make' }];
    state.remoteSessions = [{ id: 'remote-make', status: 'active', source: 'cindy-make', deviceLinkDeviceId: 'device-a' }];
    state.attention.set('make', kind);
    state.attention.set('make-merge', kind);
    render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
      count: 3,
      sessionIds: ['a', 'b', 'c', 'make', 'make-merge', 'remote-make', 'archived-make'],
    }));
  });

  it('retains active attention when archived history fills the all bucket', () => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    state.history = Array.from({ length: 1000 }, (_, index) => ({
      id: `archived-${index}`,
      status: 'archived',
    }));
    state.attention.set('archived-0', 'done');
    render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
    const projection = state.publish.mock.calls.at(-1)?.[0];
    expect(projection.sessionIds).toHaveLength(1003);
    expect(projection.sessionIds).toEqual(expect.arrayContaining(['a', 'b', 'c', 'archived-0']));
  });

  it('keeps publishing the projection when the archived bucket is still loading or broken', () => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    state.historyLoading = true;
    state.historyError = new Error('db busy');
    const view = render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 3, sessionIds: ['a', 'b', 'c'] }),
    );
    state.attention = new Map();
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0 }));
  });

  it('keeps remote IDs in the projection but excludes remote attention from the badge', () => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    state.remoteSessions = [
      { id: 'remote-lead', status: 'active', deviceLinkDeviceId: 'device-a' },
    ];
    state.attention.set('remote-lead', 'done');
    state.workers = new Map([['remote-lead', new Set(['remote-worker'])]]);
    state.starting = new Set(['remote-worker']);
    const view = render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ count: 3, sessionIds: ['a', 'b', 'c', 'remote-lead'] }),
    );
    state.starting = new Set();
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
  });

  it.each(['done', 'awaiting', 'error'] as const)('ignores %s from hosted Workers before and after release', (kind) => {
    vi.stubGlobal('electronAPI', { platform: 'win32', notificationSetAppAttentionCount: state.publish });
    const lead = {
      leadDeviceId: 'other',
      leadDeviceName: 'Other',
      leadSessionId: 'lead',
      leadTitle: 'Team',
      workerLabel: 'Worker',
    };
    state.sessions = [
      { id: 'ordinary', status: 'active' },
      { id: 'hosted', status: 'active', orcaRole: null, orcaRemoteLead: lead },
      { id: 'released', status: 'active', orcaRole: null, orcaRemoteLead: { ...lead, releasedAt: 1 } },
    ];
    state.attention = new Map();
    const view = render(<AppBadgeAttentionSync />);
    const navigation = renderHook(useNavigationAttention);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
      count: 0, sessionIds: ['ordinary', 'hosted', 'released'],
    }));

    state.publish.mockClear();
    const workerAttention = new Map([['hosted', kind], ['released', kind]]);
    state.attention = workerAttention;
    view.rerender(<AppBadgeAttentionSync />);
    expect(navigation.result.current.tasks).toBe(0);
    expect(state.publish).not.toHaveBeenCalled();

    state.attention = new Map(workerAttention).set('ordinary', kind);
    view.rerender(<AppBadgeAttentionSync />);
    expect(navigation.result.current.tasks).toBe(1);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1, windowsHasNewAttention: true }));

    state.attention = workerAttention;
    view.rerender(<AppBadgeAttentionSync />);
    expect(navigation.result.current.tasks).toBe(0);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0, windowsHasNewAttention: false }));
  });

  it('tracks starting, background and worker activity through their transitions', () => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    const view = render(<AppBadgeAttentionSync />);
    state.starting = new Set(['a']);
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 2 }));
    state.background = new Set(['b']);
    state.workers = new Map([['c', new Set(['worker'])]]);
    state.running = new Map([['worker', { isRunning: true }]]);
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0 }));
    state.starting = new Set();
    state.running = new Map([['a', { isRunning: true }]]);
    state.background = new Set(['b', 'worker']);
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0 }));
    state.running = new Map();
    state.background = new Set();
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
  });

  it.each(['running', 'starting', 'background', 'commandWork'] as const)(
    'promotes %s workers without broadening operation guards',
    (source) => {
      const running = new Set(source === 'running' ? ['worker'] : []);
      state.starting = new Set(source === 'starting' ? ['worker'] : []);
      state.background = new Set(source === 'background' ? ['worker'] : []);
      state.commandWork = new Set(source === 'commandWork' ? ['worker'] : []);
      state.workers = new Map([['lead', new Set(['worker'])]]);
      const { result } = renderHook(() =>
        useSessionDisplayRunningState(
          [{ id: 'lead' } as Parameters<typeof useSessionDisplayRunningState>[0][number]],
          running,
        ),
      );
      expect(result.current.displayRunningSessionIds.has('lead')).toBe(true);
      expect(result.current.effectiveRunningSessionIds.has('lead')).toBe(source === 'running');
      expect(running.has('lead')).toBe(false);
      expect(state.starting.has('lead')).toBe(false);
      expect(state.background.has('lead')).toBe(false);
    },
  );

  it('publishes current totals, retains them on focus and unmount, and resyncs on mount', () => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    const view = render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith({
      count: 3,
      sessionIds: ['a', 'b', 'c'],
      dataOwnerId: 'owner-a',
      ownerGeneration: 1,
    });
    window.dispatchEvent(new Event('focus'));
    expect(state.publish).toHaveBeenCalledTimes(1);
    state.attention = new Map([
      ['b', 'done'],
      ['c', 'done'],
    ]);
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 2 }));
    view.unmount();
    expect(state.publish).toHaveBeenCalledTimes(2);
    render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 2 }));
    expect(state.publish).toHaveBeenCalledTimes(3);
  });

  it('holds a done task that its bound schedule will run again within ten minutes, then counts it once the window passes', () => {
    vi.useFakeTimers();
    const deliveredAt = Date.now();
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    state.sessions = [{ id: 'bound', status: 'active', lastActivityAt: new Date(deliveredAt).toISOString() }];
    state.attention = new Map([['bound', 'done']]);
    state.autoRuns = new Map([['bound', [{ nextFireAt: deliveredAt + 5 * 60_000 }]]]);
    render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0 }));
    act(() => {
      vi.advanceTimersByTime(7 * 60_000);
    });
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1 }));
  });

  it('resends a badge update that failed when the window regains focus, without repeating a delivered one', async () => {
    vi.stubGlobal('electronAPI', { platform: 'win32', notificationSetAppAttentionCount: state.publish });
    const view = render(<AppBadgeAttentionSync />);
    state.publish.mockClear();
    state.publish.mockRejectedValueOnce(new Error('synthetic failure'));
    state.attention = new Map();
    view.rerender(<AppBadgeAttentionSync />);
    await act(async () => {});
    expect(state.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ count: 0 }));

    act(() => { window.dispatchEvent(new Event('focus')); });
    await act(async () => {});
    expect(state.publish).toHaveBeenCalledTimes(2);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0, windowsHasNewAttention: false }));

    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(state.publish).toHaveBeenCalledTimes(2);
  });

  it('resends a failed badge update even when an unchanged total was recalculated meanwhile', async () => {
    vi.stubGlobal('electronAPI', { platform: 'win32', notificationSetAppAttentionCount: state.publish });
    const view = render(<AppBadgeAttentionSync />);
    state.publish.mockClear();
    let fail!: (error: Error) => void;
    state.publish.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    state.attention = new Map();
    view.rerender(<AppBadgeAttentionSync />);
    state.attention = new Map();
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenCalledTimes(1);
    await act(async () => { fail(new Error('synthetic failure')); });
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(state.publish.mock.calls.map(([snapshot]) => snapshot.count)).toEqual([0, 0]);
  });

  it('does not resend a failed badge update once a newer one was delivered', async () => {
    vi.stubGlobal('electronAPI', { platform: 'win32', notificationSetAppAttentionCount: state.publish });
    const view = render(<AppBadgeAttentionSync />);
    state.publish.mockClear();
    let fail!: (error: Error) => void;
    state.publish.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    state.attention = new Map([['a', 'done']]);
    view.rerender(<AppBadgeAttentionSync />);
    state.attention = new Map();
    view.rerender(<AppBadgeAttentionSync />);
    await act(async () => { fail(new Error('synthetic failure')); });
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(state.publish.mock.calls.map(([snapshot]) => snapshot.count)).toEqual([1, 0]);
  });

  it('retries the current total after overlapping failures return to the same count', async () => {
    vi.stubGlobal('electronAPI', { platform: 'win32', notificationSetAppAttentionCount: state.publish });
    const view = render(<AppBadgeAttentionSync />);
    state.publish.mockClear();
    const rejects: ((error: Error) => void)[] = [];
    const fail = () => new Promise<void>((_resolve, reject) => { rejects.push(reject); });
    state.publish.mockImplementationOnce(fail).mockImplementationOnce(fail);
    state.attention = new Map([['a', 'done']]);
    view.rerender(<AppBadgeAttentionSync />);
    state.attention = new Map();
    view.rerender(<AppBadgeAttentionSync />);
    expect(rejects).toHaveLength(2);
    await act(async () => { for (const reject of rejects) reject(new Error('synthetic failure')); });
    state.attention = new Map([['a', 'done']]);
    view.rerender(<AppBadgeAttentionSync />);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await act(async () => {});
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(state.publish.mock.calls.map(([snapshot]) => snapshot.count)).toEqual([1, 0, 1]);
  });

  it('waits for the initial task inventory instead of overwriting the badge while loading', () => {
    vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
    state.isLoading = true;
    const view = render(<AppBadgeAttentionSync />);
    expect(state.publish).not.toHaveBeenCalled();
    state.isLoading = false;
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
  });
});

it('maps each unread chat once and fences all Bot lanes out of event-backed Dock attention', () => {
  vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
  botState.bots = [
    { id: 'bot', status: 'active', sessions: [{ id: 'canonical' }, { id: 'group-lane' }] },
    { id: 'hidden', hiddenAt: 100, sessions: [{ id: 'hidden-chat' }] },
    { id: 'archived', status: 'archived', sessions: [{ id: 'old-chat' }] },
  ];
  botState.unread = { bot: 8, hidden: 3, archived: 2 };
  const view = render(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 4,
    sessionIds: expect.arrayContaining(['canonical', 'group-lane', 'hidden-chat', 'old-chat']) }));
  botState.unread = {};
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
});

it('excludes archived group unread state from the app badge', () => {
  vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish });
  botState.groups = [
    { id: 'active-group', archived: false },
    { id: 'archived-group', archived: true },
  ];
  botState.unreadGroups = new Set(['active-group', 'archived-group']);
  render(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 4 }));
});

it('applies group notification settings to macOS Dock badge and sidebar navigation count', () => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  let group = {
    id: 'group',
    archived: false,
    notificationMode: 'none' as 'all' | 'mentions' | 'none' | undefined,
    serverUnread: { count: 2, mentioned: false },
  };
  botState.groups = [group];
  botState.unreadGroups = new Set([group.id]);
  const view = render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  const check = (expected: number) => {
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 + expected }));
    expect(navigation.result.current).toEqual({ tasks: 3, teammates: expected });
    expect(botState.markRead).not.toHaveBeenCalled();
    expect(group.serverUnread.count).toBe(2);
  };

  check(0);
  group = { ...group, serverUnread: { count: 2, mentioned: true } };
  botState.groups = [group];
  check(0);

  group = { ...group, notificationMode: 'mentions' };
  botState.groups = [group];
  check(1);
  group = { ...group, serverUnread: { count: 2, mentioned: false } };
  botState.groups = [group];
  check(0);

  group = { ...group, notificationMode: 'all' };
  botState.groups = [group];
  check(1);
  botState.groups = [{ id: 'group', archived: false }];
  check(1);

  botState.unreadGroups.clear();
  botState.groups = [{ id: 'group', archived: false }];
  check(0);
});

it('counts a companion on another computer for a topic reply and keeps its main chat read on the island', () => {
  const setCompanionChats = vi.fn(async (_input: AgentIslandCompanionChatsInput) => undefined);
  vi.stubGlobal('electronAPI', { notificationSetAppAttentionCount: state.publish, agentIsland: { setCompanionChats, onCompanionChatRead: () => () => {} } });
  const remote = (topicUnreadCount: number) => [{ id: 'writer', deviceId: 'mini', deviceName: 'Mini', name: 'Writer', avatar: '', avatarColor: '',
    description: '', preview: '', activityAt: 1, sessionId: 'remote-chat', online: true, lastReplyAt: 1, readAt: 1, hostReadAt: 1, unreadCount: 0, topicUnreadCount }];
  botState.remote = remote(2);
  const view = render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  expect(navigation.result.current.teammates).toBe(1);
  expect(setCompanionChats.mock.lastCall![0].chats).toEqual([expect.objectContaining({ sessionId: 'remote-chat', unread: false })]);
  botState.remote = remote(0);
  view.rerender(<AppBadgeAttentionSync />);
  expect(navigation.result.current.teammates).toBe(0);
});

it.each(['win32', 'linux'] as const)('suppresses muted groups in %s taskbar and navigation without replaying alerts on unmute', (platform) => {
  vi.stubGlobal('electronAPI', { platform, notificationSetAppAttentionCount: state.publish });
  const group = { id: 'group', archived: false, notificationMode: 'all', lastReplyAt: 100 };
  botState.groups = [group];
  botState.unreadGroups = new Set([group.id]);
  const view = render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 4 }));
  expect(navigation.result.current.teammates).toBe(1);

  botState.groups = [{ ...group, notificationMode: 'none' }];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
  expect(navigation.result.current.teammates).toBe(0);

  state.publish.mockClear();
  botState.groups = [...botState.groups, { id: 'another-muted-group', notificationMode: 'none' }];
  botState.unreadGroups.add('another-muted-group');
  view.rerender(<AppBadgeAttentionSync />);
  expect(navigation.result.current.teammates).toBe(0);
  expect(state.publish).not.toHaveBeenCalled();

  botState.groups = [group, botState.groups[1]];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
    count: 4,
    windowsHasNewAttention: false,
  }));
  expect(navigation.result.current.teammates).toBe(1);

  botState.groups = [{ ...group, notificationMode: 'none' }];
  botState.unreadGroups.clear();
  view.rerender(<AppBadgeAttentionSync />);

  botState.groups = [{ ...group, lastReplyAt: 200 }];
  botState.unreadGroups.add(group.id);
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
    count: 4,
    windowsHasNewAttention: false,
  }));

  botState.groups = [{ ...group, notificationMode: 'mentions', serverUnread: { count: 1, mentioned: false } }];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));
  expect(navigation.result.current.teammates).toBe(0);

  botState.groups = [{ ...group, notificationMode: 'mentions', serverUnread: { count: 2, mentioned: true } }];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
    count: 4,
    windowsHasNewAttention: true,
  }));
  expect(navigation.result.current.teammates).toBe(1);

  botState.groups = [{ ...group, notificationMode: 'mentions', serverUnread: { count: 1, mentioned: false } }];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));

  botState.groups = [{ ...group, notificationMode: 'all', serverUnread: { count: 1, mentioned: false } }];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
    count: 4,
    windowsHasNewAttention: false,
  }));
});

it.each(['win32', 'linux'] as const)('requests a %s taskbar flash for a new unread group in a mixed refresh', (platform) => {
  vi.stubGlobal('electronAPI', { platform, notificationSetAppAttentionCount: state.publish });
  const restored = { id: 'restored', notificationMode: 'none' };
  const silenced = { id: 'silenced', notificationMode: 'all' };
  const arriving = { id: 'arriving', notificationMode: 'all' };
  const read = { id: 'read', notificationMode: 'all' };
  botState.groups = [restored, silenced, arriving, read];
  botState.unreadGroups = new Set([restored.id, silenced.id, read.id]);
  const view = render(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 5 }));

  state.publish.mockClear();
  botState.groups = [
    { ...restored, notificationMode: 'all' },
    { ...silenced, notificationMode: 'none' },
    arriving,
    read,
  ];
  botState.unreadGroups = new Set([restored.id, silenced.id, arriving.id]);
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    count: 5,
    windowsHasNewAttention: true,
  }));
});

it('never substitutes local badge attention for a selected remote tag when its device disconnects', () => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  const tags = [{ id: 'work' }, { id: 'follow' }];
  const remote = { id: 'remote', status: 'active', deviceLinkDeviceId: 'dev-r', tags };
  state.sessions = [{ id: 'local', status: 'active', tags }];
  state.remoteSessions = [remote];
  state.attention = new Map([['local', 'done'], ['remote', 'done']]);
  persistTags([['dev-r', 'work'], ['dev-r', 'follow']], state.owner.dataOwnerId, 'tasks');
  const view = render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  const check = (count: number, sessionIds: string[]) => {
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count, sessionIds }));
    expect(navigation.result.current.tasks).toBe(count);
  };
  check(0, ['local', 'remote']);
  state.remoteSessions = [];
  view.rerender(<AppBadgeAttentionSync />);
  check(0, ['local']);
  state.remoteSessions = [remote];
  view.rerender(<AppBadgeAttentionSync />);
  check(0, ['local', 'remote']);
  act(() => persistTags('all', state.owner.dataOwnerId, 'tasks'));
  check(1, ['local', 'remote']);
});

it('counts a task matching two tags once in the app and navigation badges and keeps pinned tasks', () => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  state.sessions = [
    { id: 'a', status: 'active', tags: [{ id: 'work' }, { id: 'follow' }] },
    { id: 'b', status: 'active', tags: [{ id: 'other' }] },
    { id: 'c', status: 'active', pinnedAt: '2026-01-02T00:00:00Z', tags: [{ id: 'other' }] },
    { id: 'd', status: 'active' },
  ];
  state.attention = new Map(['a', 'b', 'c', 'd'].map(id => [id, 'done']));
  const mode = renderHook(useTaskListMode);
  render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  const checkCount = (count: number) => {
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count, sessionIds: ['a', 'b', 'c', 'd'] }));
    expect(navigation.result.current.tasks).toBe(count);
  };
  checkCount(4);
  act(() => persistTags([[null, 'work'], [null, 'follow']], state.owner.dataOwnerId, 'tasks'));
  checkCount(2);
  act(() => mode.result.current.setMode('inbox'));
  checkCount(4);
  act(() => persistTags(['untagged'], state.owner.dataOwnerId, 'inbox'));
  checkCount(2);
  act(() => persistTags('all', state.owner.dataOwnerId, 'tasks'));
  checkCount(2);
  act(() => mode.result.current.setMode('tasks'));
  checkCount(4);
});

it('excludes hidden task-created done sessions in inbox mode while preserving awaiting/error and mode isolation', () => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  const childOrigin = { kind: 'session', sessionId: 'parent-1', title: 'Parent' };
  state.sessions = [
    { id: 'ordinary', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project' },
    { id: 'pr-6896', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project', createdBySession: childOrigin },
    { id: 'pr-7029', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project', createdBySession: childOrigin },
    { id: 'child-awaiting', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project', createdBySession: childOrigin },
    { id: 'child-error', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project', createdBySession: childOrigin },
  ];
  state.attention = new Map([
    ['ordinary', 'done'],
    ['pr-6896', 'done'],
    ['pr-7029', 'done'],
    ['child-awaiting', 'awaiting'],
    ['child-error', 'error'],
  ]);

  const modeHook = renderHook(useTaskListMode);
  act(() => {
    modeHook.result.current.setMode('inbox');
    persistHideTaskCreated(true, 'inbox');
  });

  render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);

  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
    count: 3,
    sessionIds: ['ordinary', 'pr-6896', 'pr-7029', 'child-awaiting', 'child-error'],
  }));
  expect(navigation.result.current).toEqual({ tasks: 3, teammates: 0 });

  act(() => {
    modeHook.result.current.setMode('tasks');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 5 }));
  expect(navigation.result.current).toEqual({ tasks: 5, teammates: 0 });

  act(() => {
    modeHook.result.current.setMode('inbox');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));

  act(() => {
    persistHideTaskCreated(false, 'inbox');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 5 }));
  expect(navigation.result.current).toEqual({ tasks: 5, teammates: 0 });
});

it('excludes hidden IM, narrowed creator, and snoozed inbox tasks from the badge while keeping default teammate and pinned sessions', () => {
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  state.sessions = [
    { id: 'ordinary', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project' },
    { id: 'im-task', status: 'active', source: 'feishu', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project' },
    { id: 'im-pinned', status: 'active', source: 'feishu', pinnedAt: '2026-12-09T09:00:00.000Z', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project' },
    {
      id: 'teammate-task',
      status: 'active',
      workingDir: '/repo',
      projectDir: '/repo',
      workspaceKind: 'project',
      createdBySession: { kind: 'session', sessionId: 'bot-chat', botId: 'bot-1', title: 'Cindy' },
    },
    {
      id: 'snoozed-task',
      status: 'active',
      workingDir: '/repo',
      projectDir: '/repo',
      workspaceKind: 'project',
      snoozedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    },
  ];
  state.attention = new Map([
    ['ordinary', 'done'],
    ['im-task', 'done'],
    ['im-pinned', 'done'],
    ['teammate-task', 'done'],
    ['snoozed-task', 'done'],
  ]);

  const modeHook = renderHook(useTaskListMode);
  act(() => {
    modeHook.result.current.setMode('inbox');
    persistHideIm(true, 'inbox');
  });

  render(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 3 }));

  act(() => {
    persistHideIm(false, 'inbox');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 4 }));

  act(() => {
    persistCreators(['other-bot'], state.owner.dataOwnerId, 'inbox');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1 }));

  act(() => {
    persistCreators('all', state.owner.dataOwnerId, 'inbox');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 4 }));

  act(() => {
    modeHook.result.current.setMode('tasks');
  });
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 5 }));
});

it('updates task-list badges when teammate tasks are hidden and restores unread counts without flashing', () => {
  vi.stubGlobal('electronAPI', { platform: 'linux', notificationSetAppAttentionCount: state.publish });
  state.sessions = [{
    id: 'teammate-task',
    status: 'active',
    workingDir: '/repo',
    projectDir: '/repo',
    workspaceKind: 'project',
    createdBySession: { kind: 'session', sessionId: 'bot-chat', botId: 'bot-1', title: 'Cindy' },
  }];
  state.attention = new Map([['teammate-task', 'done']]);

  const modeHook = renderHook(useTaskListMode);
  render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  const expectCounts = (count: number) => {
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count }));
    expect(navigation.result.current.tasks).toBe(count);
  };
  expectCounts(1);

  act(() => persistCreators('none', state.owner.dataOwnerId, 'tasks'));
  expectCounts(0);

  act(() => modeHook.result.current.setMode('inbox'));
  expectCounts(1);

  act(() => modeHook.result.current.setMode('tasks'));
  expectCounts(0);

  act(() => persistCreators('all', state.owner.dataOwnerId, 'tasks'));
  expectCounts(1);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ windowsHasNewAttention: false }));
});

it.each(['win32', 'linux'] as const)(
  'avoids replaying %s taskbar flash when unhiding old unread tasks, but flashes when a hidden task escalates to error',
  (platform) => {
    vi.stubGlobal('electronAPI', { platform, notificationSetAppAttentionCount: state.publish });
    const childOrigin = { kind: 'session', sessionId: 'parent-1', title: 'Parent' };
    state.sessions = [
      { id: 'ordinary', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project' },
      { id: 'child-1', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project', createdBySession: childOrigin },
      { id: 'child-2', status: 'active', workingDir: '/repo', projectDir: '/repo', workspaceKind: 'project', createdBySession: childOrigin },
    ];
    state.attention = new Map([
      ['ordinary', 'done'],
      ['child-1', 'done'],
      ['child-2', 'done'],
    ]);

    const modeHook = renderHook(useTaskListMode);
    act(() => {
      modeHook.result.current.setMode('inbox');
      persistHideTaskCreated(true, 'inbox');
    });

    const view = render(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1 }));

    state.publish.mockClear();
    state.attention = new Map([
      ['ordinary', 'done'],
      ['child-1', 'error'],
      ['child-2', 'done'],
    ]);
    view.rerender(<AppBadgeAttentionSync />);
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
      count: 2,
      windowsHasNewAttention: true,
    }));

    state.publish.mockClear();
    act(() => {
      persistHideTaskCreated(false, 'inbox');
    });
    expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({
      count: 3,
      windowsHasNewAttention: false,
    }));
  },
);

it('refreshes lastActivity cutoff on session updates without keeping expired unread tasks in the badge', () => {
  vi.useFakeTimers();
  const start = Date.parse('2026-12-09T10:00:00.000Z');
  vi.setSystemTime(start);
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  state.sessions = [
    {
      id: 'aging',
      status: 'active',
      workingDir: '/repo',
      projectDir: '/repo',
      workspaceKind: 'project',
      updatedAt: new Date(start - 23 * 60 * 60 * 1000).toISOString(),
    },
    {
      id: 'fresh',
      status: 'active',
      workingDir: '/repo',
      projectDir: '/repo',
      workspaceKind: 'project',
      updatedAt: new Date(start - 10 * 60 * 1000).toISOString(),
    },
  ];
  state.attention = new Map([
    ['aging', 'done'],
    ['fresh', 'done'],
  ]);

  act(() => {
    persistLastActivity('1d', 'tasks');
  });

  const view = render(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 2 }));

  vi.setSystemTime(start + 2 * 60 * 60 * 1000);
  state.sessions = [
    state.sessions[0],
    { ...state.sessions[1], updatedAt: new Date(start + 2 * 60 * 60 * 1000).toISOString() },
  ];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1 }));
});

it('evaluates inbox snooze deadlines against current time when sessions arrive after mount', () => {
  vi.useFakeTimers();
  const mountAt = Date.parse('2026-12-09T10:00:00.000Z');
  const snoozeDeadline = mountAt + 10_000;
  vi.setSystemTime(mountAt);
  vi.stubGlobal('electronAPI', { platform: 'darwin', notificationSetAppAttentionCount: state.publish });
  state.sessions = [];
  state.attention = new Map([['snoozed', 'done']]);

  const modeHook = renderHook(useTaskListMode);
  act(() => {
    modeHook.result.current.setMode('inbox');
  });

  const view = render(<AppBadgeAttentionSync />);
  const navigation = renderHook(useNavigationAttention);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 0 }));

  vi.setSystemTime(snoozeDeadline + 5_000);
  state.sessions = [
    {
      id: 'snoozed',
      status: 'active',
      workingDir: '/repo',
      projectDir: '/repo',
      workspaceKind: 'project',
      snoozedUntil: new Date(snoozeDeadline).toISOString(),
    },
  ];
  view.rerender(<AppBadgeAttentionSync />);
  expect(state.publish).toHaveBeenLastCalledWith(expect.objectContaining({ count: 1 }));
  expect(navigation.result.current).toEqual({ tasks: 1, teammates: 0 });
});
