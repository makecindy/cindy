// @vitest-environment jsdom
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
} from '@cindy/device-link';
import {
  BOT_GROUP_ASSISTANT_SESSION_LINK_REL,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  type BotGroupSummary,
} from '@cindy/maker-shared/botGroupChat';
import type { Session } from '@/lib/ccAgent.types';

const state = vi.hoisted(() => ({
  auth: { dataOwnerId: 'owner-a' as string | null, isAuthenticated: true },
  ownerGen: { dataOwnerId: 'owner-a' as string | null, generation: 1 },
  devices: [] as Array<{
    deviceId: string;
    name: string;
    online: boolean;
    isSelf: boolean;
    controlEnabled: boolean;
    remoteControlEnabled: boolean;
    remoteDesktopEnabled?: boolean;
    appVersion?: string | null;
    lastSeenAt?: string | null;
    platform?: string | null;
    deviceInfo?: { modelLabel?: string } | null;
  }>,
  revoked: new Set<string>(),
  revokedListeners: new Set<() => void>(),
  localSessions: [] as Session[],
  remoteSessions: [] as Session[],
  groups: [] as BotGroupSummary[],
  localInboxPolicies: new Map<string, 'silent' | 'notify'>(),
  mutedProjectDir: null as string | null,
  invoke: vi.fn(),
  getState: vi.fn(),
  pushHandler: null as null | ((push: { deviceId: string; channel: string; payload: unknown }, stamp?: unknown) => void),
  statusHandler: null as null | ((status: { status: string; dataPathChangedDeviceId?: string }) => void),
  reopenHandler: null as null | ((event: { deviceId: string }) => void),
  resetHandler: null as null | ((event: { deviceId: string; offline?: boolean }) => void),
  accessRevokedHandler: null as null | ((event: { deviceId: string }) => void),
  controlTargetHandler: null as null | ((event: { deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }) => void),
  presenceHandler: null as null | ((snap: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string }) => void),
  ownershipHandler: null as null | ((event: { standby: boolean }) => void),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => state.auth,
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => state.ownerGen,
  isDataOwnerGenerationCurrent: (gen: { generation: number }) => gen.generation === state.ownerGen.generation,
  isDataOwnerPushCurrent: () => true,
  subscribeDataOwnerGeneration: () => () => {},
}));
vi.mock('@/lib/remoteDataOwnerPushFence', () => ({
  isDeviceLinkRemotePushCurrent: () => true,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => state.devices,
}));
vi.mock('@/features/device-link/revokedDevicesStore', () => ({
  revokedDevicesStore: {
    subscribe: (fn: () => void) => {
      state.revokedListeners.add(fn);
      return () => { state.revokedListeners.delete(fn); };
    },
    getSnapshot: () => state.revoked,
  },
}));
vi.mock('@/features/device-link/deviceLinkFirstConnection', () => ({
  startDeviceLinkFirstConnectionWatch: () => () => {},
}));
vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: false }),
}));
vi.mock('@/components/onboarding/ConnectProviderCard', () => ({
  ConnectProviderCard: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
  useLocation: () => ({ pathname: '/cc-agent', search: '', hash: '' }),
  useParams: () => ({}),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('../useRemoteBots', () => ({
  useRemoteBots: () => [],
  useRemoteCindyIds: () => new Set<string>(),
}));
vi.mock('../botStore', () => ({
  useBotProfiles: () => [],
  hasLoadedBotProfiles: () => true,
  useBotProfilesLoadState: () => 'ready',
  useBotUnreadCounts: () => ({}),
  refreshBotProfiles: vi.fn(),
  setBotHidden: vi.fn(),
  setBotPinned: vi.fn(),
  duplicateBotProfile: vi.fn(),
  canonicalBotSessionId: () => null,
}));
vi.mock('../botGroupStore', () => ({
  useBotGroupList: () => ({ groups: state.groups, loaded: true }),
  refreshBotGroups: vi.fn(),
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: state.localSessions }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => state.remoteSessions,
  useRemoteInitialDiscoverySettled: () => true,
  useRemoteBootstrapLoadingDeviceIds: () => new Set(),
}));
vi.mock('@/features/scheduler/lib/inboxAutoRuns', () => {
  const readNone = () => undefined;
  return { useInboxAutoRuns: () => readNone };
});
vi.mock('@/features/device-link/refreshRemoteSessions', () => ({
  refreshRemoteDeviceSessions: vi.fn(),
}));
vi.mock('@/features/cc-agent/hooks/useProjectInfo', () => ({
  useAllProjectInfo: () => ({
    local: state.mutedProjectDir
      ? new Map([[state.mutedProjectDir, { muteNotifications: true }]])
      : new Map(),
    remote: new Map(),
  }),
}));
vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivityMap: () => new Map(),
  useAgentIslandActivitiesFor: () => new Map(),
  useLocalTurnInboxPolicies: () => state.localInboxPolicies,
}));
vi.mock('@/features/cc-agent/hooks/useSessionDisplayRunningState', () => ({
  useSessionDisplayRunningState: () => ({ displayRunningSessionIds: new Set<string>() }),
}));
vi.mock('@/lib/makerChatStore', () => {
  const running = new Map();
  return {
    makerChatStore: {
      ensureInitialMessages: vi.fn(),
      getRunningSnapshot: () => running,
      subscribeAll: () => () => {},
      subscribePendingInteractions: () => () => {},
      peekPendingInteractions: () => null,
      refreshPendingInteractions: async () => true,
    },
  };
});
vi.mock('@/lib/sessionAttentionStore', () => ({
  useSessionAttentionKinds: () => new Map(),
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', () => ({
  getRemoteSessionActivity: () => null,
  getRemoteTurnInboxPolicy: () => undefined,
  isRemoteSessionActivityActive: () => false,
  useRemoteSessionActivityRevision: () => 0,
  subscribeRemoteSessionActivity: () => () => {},
}));
vi.mock('@/features/scheduler/lib/scheduleSessionBinding', () => ({
  useActiveFollowUpSessions: () => new Set(),
}));
vi.mock('@/lib/silencedSessionDoneStore', () => {
  const empty = new Set<string>();
  return {
    subscribeInflightSilencedSessionIds: () => () => {},
    getInflightSilencedSessionIdsSnapshot: () => empty,
  };
});
vi.mock('../companionWorkerWaits', () => ({ isLocalSessionWaiting: () => false, listAttentionWorkers: () => [], subscribeAttentionWorkers: () => () => {} }));
vi.mock('../BotDeleteDialog', () => ({ BotDeleteDialog: () => null }));
vi.mock('../BotGroupCreateDialog', () => ({ BotGroupCreateDialog: () => null }));
vi.mock('../BotRosterView', () => ({ BotRosterView: () => null }));
vi.mock('../ChatInviteDialog', () => ({ ChatInviteDialog: () => null }));
vi.mock('../BotGenerationLabel', () => ({ BotGenerationLabel: () => null }));

import {
  __resetRemoteGroupAssistantSessionsForTests,
  parseRemoteGroupAssistantSessionLinks,
  useRemoteGroupAssistantSessionKeys,
  useRemoteGroupAssistantSessionSync,
} from '../remoteGroupAssistantSessions';
import * as followScopes from '../botFollowScopes';
import { collectGroupAssistantSessions, useBotNestedTasksMap } from '../useBotWorkspaceData';
import { TeammatesSection } from '../TeammatesSection';

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    title: overrides.id,
    status: 'active',
    agentKind: 'cc',
    workingDir: '/repo/app',
    projectDir: '/repo/app',
    createdAt: '2026-12-06T09:00:00Z',
    updatedAt: '2026-12-06T09:50:00Z',
    lastActivityAt: '2026-12-06T09:50:00Z',
    ...overrides,
  } as Session;
}

function makeGroupResponse(groupId: string, sessionIds: string[]) {
  return {
    collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
    items: [
      {
        ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: groupId },
        display: { title: 'Dev Group', timestamp: 10 },
        links: [
          ...sessionIds.map((sessionId) => ({
            rel: BOT_GROUP_ASSISTANT_SESSION_LINK_REL,
            target: { kind: 'session', sessionId },
          })),
          {
            rel: 'member',
            target: { kind: 'resource', ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' } },
          },
        ],
        revision: 'rev-1',
      },
    ],
  };
}

function makeGroupSummary(overrides: Partial<BotGroupSummary> = {}): BotGroupSummary {
  return {
    id: 'group-1',
    name: 'Dev Group',
    replyMode: 'all',
    speakingMode: 'auto',
    members: [],
    createdAt: 1,
    updatedAt: 10,
    projectDir: null,
    speakingBotIds: [],
    planningBotId: null,
    openPlan: null,
    ...overrides,
  } as BotGroupSummary;
}

describe('remoteGroupAssistantSessions', () => {
  beforeEach(() => {
    __resetRemoteGroupAssistantSessionsForTests();
    state.auth = { dataOwnerId: 'owner-a', isAuthenticated: true };
    state.ownerGen = { dataOwnerId: 'owner-a', generation: 1 };
    state.devices = [
      { deviceId: 'dev-self', name: 'This Mac', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true },
      { deviceId: 'dev-host', name: 'Linux Host', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true },
    ];
    state.revoked = new Set();
    state.localSessions = [];
    state.remoteSessions = [];
    state.groups = [];
    state.localInboxPolicies = new Map();
    state.mutedProjectDir = null;
    state.invoke = vi.fn(async () => makeGroupResponse('group-1', ['host-sess-1', 'dev-self::local-on-self']));
    state.getState = vi.fn(async () => ({ linkStatus: 'online' }));
    state.pushHandler = null;
    state.statusHandler = null;
    state.reopenHandler = null;
    state.resetHandler = null;
    state.accessRevokedHandler = null;
    state.controlTargetHandler = null;
    state.presenceHandler = null;
    state.ownershipHandler = null;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      deviceLink: {
        invoke: state.invoke,
        getState: state.getState,
        onRemotePush: (handler: typeof state.pushHandler) => {
          state.pushHandler = handler;
          return () => { state.pushHandler = null; };
        },
        onStatusChanged: (handler: typeof state.statusHandler) => {
          state.statusHandler = handler;
          return () => { state.statusHandler = null; };
        },
        onPeerLinkReopened: (handler: typeof state.reopenHandler) => {
          state.reopenHandler = handler;
          return () => { state.reopenHandler = null; };
        },
        onPeerLinkReset: (handler: typeof state.resetHandler) => {
          state.resetHandler = handler;
          return () => { state.resetHandler = null; };
        },
        onAccessRevoked: (handler: typeof state.accessRevokedHandler) => {
          state.accessRevokedHandler = handler;
          return () => { state.accessRevokedHandler = null; };
        },
        onControlTargetChanged: (handler: typeof state.controlTargetHandler) => {
          state.controlTargetHandler = handler;
          return () => { state.controlTargetHandler = null; };
        },
        onPresenceChanged: (handler: typeof state.presenceHandler) => {
          state.presenceHandler = handler;
          return () => { state.presenceHandler = null; };
        },
        onOwnershipChanged: (handler: typeof state.ownershipHandler) => {
          state.ownershipHandler = handler;
          return () => { state.ownershipHandler = null; };
        },
      },
    };
  });

  afterEach(() => {
    cleanup();
    __resetRemoteGroupAssistantSessionsForTests();
    vi.useRealTimers();
  });

  it('normalizes remote assistant-session links and strips selfDeviceId for local sessions', () => {
    const parsed = parseRemoteGroupAssistantSessionLinks(
      makeGroupResponse('group-1', ['host-sess-1', 'dev-self::local-sess', 'dev-third::third-sess']),
      'dev-host',
      'dev-self',
    );
    expect(parsed.get('group-1')).toEqual([
      ':local-sess',
      'dev-host:host-sess-1',
      'dev-third:third-sess',
    ]);
  });

  it('preserves group precedence, device identity and three passes of child inheritance', () => {
    const child = (id: string, parent: string) => makeSession({
      id, deviceLinkDeviceId: 'host', createdBySession: { kind: 'session', sessionId: parent },
    });
    const sessions = [
      child('fourth', 'third'), child('third', 'second'), child('second', 'first'), child('first', 'root'),
      child('explicit', 'root'), child('under-partner', 'explicit'),
      makeSession({ id: 'root' }), makeSession({ id: 'root', deviceLinkDeviceId: 'host' }),
      makeSession({ id: 'removed', status: 'deleted' }),
      makeSession({ id: 'worker', orcaRole: 'worker' }),
    ];
    const grouped = collectGroupAssistantSessions(sessions, [
      { id: 'group', assistantSessionIds: ['host::root', 'worker', 'removed'] },
      { id: 'other', assistantSessionIds: ['root', 'host::root'] },
    ], new Map([[JSON.stringify(['host', 'explicit']), new Set(['partner'])]]));
    expect(grouped.get('group')).toEqual([sessions[1], sessions[2], sessions[3], sessions[7]]);
    expect(grouped.get('other')).toEqual([sessions[6]]);
  });

  it('resolves each task once across multiple partners and preserves shared tasks and exclusions', () => {
    const a = JSON.stringify([null, 'a']);
    const b = JSON.stringify([null, 'b']);
    const index = new Map([
      [JSON.stringify([null, 'shared']), new Set([a, b])],
      [JSON.stringify([null, 'own']), new Set([a, b])],
      [JSON.stringify(['host', 'shared']), new Set([b])],
    ]);
    const creators = vi.spyOn(followScopes, 'useTaskCreatorIndex').mockReturnValue(index);
    const lookup = vi.spyOn(index, 'get');
    try {
      state.localSessions = [makeSession({ id: 'shared' }), makeSession({ id: 'own' })];
      state.remoteSessions = [makeSession({ id: 'shared', deviceLinkDeviceId: 'host' })];
      const { result } = renderHook(() => useBotNestedTasksMap([
        { rowKey: 'one', bot: { id: 'a', sessionId: 'own' } },
        { rowKey: 'two', bot: { id: 'b' } },
      ], new Set(['host:shared'])));
      expect(result.current.get('one')?.allTasks.map(task => task.session)).toEqual([state.localSessions[0]]);
      expect(result.current.get('two')?.allTasks.map(task => task.session)).toEqual(expect.arrayContaining(state.localSessions));
      expect(result.current.get('two')?.allTasks).toHaveLength(2);
      expect(lookup.mock.calls).toEqual([[JSON.stringify([null, 'shared'])], [JSON.stringify([null, 'own'])]]);
    } finally {
      lookup.mockRestore();
      creators.mockRestore();
    }
  });

  it('syncs remote group assistant links, refreshes on push, retains offline keys, and clears on revocation or owner switch', async () => {
    const { result, rerender } = renderHook(() => {
      useRemoteGroupAssistantSessionSync();
      return useRemoteGroupAssistantSessionKeys();
    });

    await waitFor(() => {
      expect(result.current.get('group-1')).toEqual(new Set([':local-on-self', 'dev-host:host-sess-1']));
    });
    expect(state.invoke).toHaveBeenCalledWith(
      'dev-host',
      REMOTE_RESOURCE_LIST_CHANNEL,
      [expect.objectContaining({ collectionId: BOT_GROUP_REMOTE_COLLECTION_ID })],
    );

    const byGroup = collectGroupAssistantSessions(
      [makeSession({ id: 'host-sess-1', deviceLinkDeviceId: 'dev-host' })],
      [{ id: 'group-1' }],
      new Map(),
      result.current,
    );
    expect(byGroup.get('group-1')?.map((s) => s.id)).toEqual(['host-sess-1']);

    state.devices = [
      state.devices[0]!,
      { ...state.devices[1]!, online: false },
    ];
    rerender();
    expect(result.current.get('group-1')).toEqual(new Set([':local-on-self', 'dev-host:host-sess-1']));

    state.devices = [
      state.devices[0]!,
      { ...state.devices[1]!, online: true },
    ];
    state.invoke.mockResolvedValueOnce(makeGroupResponse('group-1', ['host-sess-1', 'host-sess-2']));
    rerender();
    await waitFor(() => {
      expect(result.current.get('group-1')?.has('dev-host:host-sess-2')).toBe(true);
    });

    state.invoke.mockResolvedValueOnce(makeGroupResponse('group-1', ['host-sess-3']));
    act(() => {
      state.pushHandler?.({
        deviceId: 'dev-host',
        channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
        payload: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
      });
    });
    await waitFor(() => {
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:host-sess-3']));
    });

    act(() => {
      state.revoked = new Set(['dev-host']);
      state.revokedListeners.forEach((fn) => fn());
    });
    await waitFor(() => {
      expect(result.current.size).toBe(0);
    });

    state.revoked = new Set();
    state.invoke.mockResolvedValueOnce(makeGroupResponse('group-1', ['host-sess-4']));
    act(() => {
      state.revokedListeners.forEach((fn) => fn());
    });
    await waitFor(() => {
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:host-sess-4']));
    });

    state.auth = { dataOwnerId: 'owner-b', isAuthenticated: true };
    state.ownerGen = { dataOwnerId: 'owner-b', generation: 2 };
    rerender();
    expect(result.current.size).toBe(0);
  });

  it('deduplicates active non-pinned group tasks in TeammatesSection even when snoozed, muted, silent, or remote-owned', async () => {
    const now = Date.parse('2026-12-06T12:00:00Z');
    state.mutedProjectDir = '/repo/muted';
    state.localInboxPolicies = new Map([['group-silent', 'silent']]);
    state.groups = [
      makeGroupSummary({
        id: 'group-1',
        assistantSessionIds: ['group-main', 'group-snoozed', 'group-muted', 'group-silent', 'group-pinned', 'group-archived'],
      }),
    ];
    state.localSessions = [
      makeSession({ id: 'group-main' }),
      makeSession({ id: 'group-snoozed', snoozedUntil: '2026-12-06T18:00:00Z', snoozedAt: '2026-12-06T11:00:00Z' }),
      makeSession({ id: 'group-muted', workingDir: '/repo/muted', projectDir: '/repo/muted' }),
      makeSession({ id: 'group-silent' }),
      makeSession({ id: 'group-pinned', pinnedAt: '2026-12-06T09:00:00Z' }),
      makeSession({ id: 'group-archived', status: 'archived' }),
    ];
    state.remoteSessions = [
      makeSession({ id: 'host-sess-1', deviceLinkDeviceId: 'dev-host' }),
    ];

    const onNestedTaskKeys = vi.fn();
    function Harness() {
      useRemoteGroupAssistantSessionSync();
      return <TeammatesSection inboxNow={now} onNestedTaskKeys={onNestedTaskKeys} />;
    }

    render(<Harness />);
    await waitFor(() => {
      expect(onNestedTaskKeys).toHaveBeenLastCalledWith(
        new Set([
          ':group-main',
          ':group-muted',
          ':group-silent',
          ':group-snoozed',
          'dev-host:host-sess-1',
        ]),
      );
    });
  });

  it('reconciles devices incrementally without fanning out to unchanged online hosts and recovers a single peer across data-path change', async () => {
    vi.useFakeTimers();
    try {
      const hostACalls = () =>
        state.invoke.mock.calls.filter(([deviceId, channel]) => deviceId === 'dev-a' && channel === REMOTE_RESOURCE_LIST_CHANNEL).length;
      const hostBCalls = () =>
        state.invoke.mock.calls.filter(([deviceId, channel]) => deviceId === 'dev-b' && channel === REMOTE_RESOURCE_LIST_CHANNEL).length;
      state.devices = [
        { deviceId: 'dev-self', name: 'This Mac', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.198' },
        { deviceId: 'dev-a', name: 'Host A', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.197', remoteDesktopEnabled: false },
        { deviceId: 'dev-b', name: 'Host B', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.197' },
        { deviceId: 'dev-offline', name: 'Offline Mac', online: false, isSelf: false, controlEnabled: true, remoteControlEnabled: true, lastSeenAt: '2026-12-21T01:00:00Z' },
      ];
      state.invoke.mockImplementation(async (deviceId: string) =>
        makeGroupResponse('group-1', [`${deviceId}-sess-1`]),
      );

      const { result, rerender } = renderHook(() => {
        useRemoteGroupAssistantSessionSync();
        return useRemoteGroupAssistantSessionKeys();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(hostACalls()).toBe(1);
      expect(hostBCalls()).toBe(1);

      state.devices = [
        ...state.devices,
        { deviceId: 'dev-phone', name: 'iPhone', online: true, isSelf: false, controlEnabled: false, remoteControlEnabled: false, platform: 'ios' },
      ];
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-offline' ? { ...device, lastSeenAt: '2026-12-21T01:05:00Z' } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-a'
          ? { ...device, name: 'Host A Renamed', remoteDesktopEnabled: true, deviceInfo: { modelLabel: 'Mac Studio' } }
          : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => {
        state.revoked = new Set(['dev-b']);
        state.revokedListeners.forEach((fn) => fn());
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(hostACalls()).toBe(1);

      state.invoke.mockResolvedValueOnce(makeGroupResponse('group-1', ['dev-a-pushed']));
      act(() => {
        state.pushHandler?.({
          deviceId: 'dev-a',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
        });
      });
      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-phone' ? { ...device, online: false } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(hostACalls()).toBe(2);
      expect(result.current.get('group-1')?.has('dev-a:dev-a-pushed')).toBe(true);

      act(() => {
        state.revoked = new Set();
        state.revokedListeners.forEach((fn) => fn());
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(hostACalls()).toBe(2);
      expect(hostBCalls()).toBe(2);

      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-a' ? { ...device, appVersion: '0.1.198' } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(hostACalls()).toBe(3);
      expect(hostBCalls()).toBe(2);

      const held = Promise.withResolvers<unknown>();
      state.invoke
        .mockReturnValueOnce(held.promise)
        .mockResolvedValueOnce(makeGroupResponse('group-1', ['dev-a-after-path-switch']));
      act(() => {
        state.pushHandler?.({
          deviceId: 'dev-a',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(hostACalls()).toBe(4);

      act(() => {
        state.statusHandler?.({ status: 'online', dataPathChangedDeviceId: 'dev-a' });
      });
      await act(async () => {
        held.resolve(makeGroupResponse('group-1', ['dev-a-stale-before-path-switch']));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(hostACalls()).toBe(5);
      expect(hostBCalls()).toBe(2);
      expect(result.current.get('group-1')?.has('dev-a:dev-a-after-path-switch')).toBe(true);
      expect(result.current.get('group-1')?.has('dev-a:dev-a-stale-before-path-switch')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cools down deterministic missing bot-groups NOT_FOUND across transient link/offline churn, wakes once at TTL, invalidates on semantic changes, ignores late refusal, and does not cache transient errors', async () => {
    vi.useFakeTimers();
    try {
      const missingCollectionError = () =>
        new Error(
          `Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection '${BOT_GROUP_REMOTE_COLLECTION_ID}' does not exist`,
        );
      state.devices = [
        { deviceId: 'dev-self', name: 'This Mac', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.198' },
        { deviceId: 'dev-host', name: 'Older Host', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.190' },
      ];
      state.invoke.mockRejectedValue(missingCollectionError());

      const { result, rerender } = renderHook(() => {
        useRemoteGroupAssistantSessionSync();
        return useRemoteGroupAssistantSessionKeys();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 10; i += 1) {
        act(() => { state.statusHandler?.({ status: 'connecting' }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
        act(() => { state.statusHandler?.({ status: 'online' }); });
        await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      }
      act(() => { state.statusHandler?.({ status: 'online', dataPathChangedDeviceId: 'dev-host' }); });
      act(() => { state.resetHandler?.({ deviceId: 'dev-host' }); });
      act(() => { state.resetHandler?.({ deviceId: 'dev-host', offline: true }); });
      act(() => { state.presenceHandler?.({ deviceId: 'dev-host', online: false, remoteControlEnabled: false }); });
      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-host' ? { ...device, online: false, remoteControlEnabled: false } : device,
      );
      rerender();
      act(() => { state.presenceHandler?.({ deviceId: 'dev-host', online: true, remoteControlEnabled: true }); });
      act(() => { state.reopenHandler?.({ deviceId: 'dev-host' }); });
      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-host' ? { ...device, online: true, remoteControlEnabled: true } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 - 220_000 - 1); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(state.invoke).toHaveBeenCalledTimes(2);

      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-host' ? { ...device, appVersion: '0.1.198' } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(3);

      const stalePending = Promise.withResolvers<unknown>();
      state.invoke
        .mockReturnValueOnce(stalePending.promise)
        .mockResolvedValueOnce(makeGroupResponse('group-1', ['fresh-after-upgrade']))
        .mockResolvedValueOnce(makeGroupResponse('group-1', ['fresh-after-push']));
      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-host' ? { ...device, appVersion: '0.1.199' } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(4);

      act(() => { state.reopenHandler?.({ deviceId: 'dev-host' }); });
      await act(async () => {
        stalePending.reject(missingCollectionError());
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(state.invoke).toHaveBeenCalledTimes(5);
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:fresh-after-upgrade']));

      act(() => {
        state.pushHandler?.({
          deviceId: 'dev-host',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID },
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(state.invoke).toHaveBeenCalledTimes(6);
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:fresh-after-push']));

      state.invoke
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'))
        .mockRejectedValueOnce(new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Transport disabled by current host policy'))
        .mockRejectedValueOnce(missingCollectionError())
        .mockResolvedValueOnce(makeGroupResponse('group-1', ['after-ownership']))
        .mockRejectedValueOnce(missingCollectionError())
        .mockResolvedValueOnce(makeGroupResponse('group-1', ['owner-b-sess']));

      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(9);

      act(() => { state.statusHandler?.({ status: 'connecting' }); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(9);

      act(() => { state.ownershipHandler?.({ standby: false }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(10);
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:after-ownership']));

      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(11);
      act(() => { state.statusHandler?.({ status: 'connecting' }); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(11);

      state.auth = { dataOwnerId: 'owner-b', isAuthenticated: true };
      state.ownerGen = { dataOwnerId: 'owner-b', generation: 2 };
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(12);
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:owner-b-sess']));
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates bot-groups cooldown when an initially null appVersion first reports a non-empty version', async () => {
    vi.useFakeTimers();
    try {
      const missingCollectionError = () =>
        new Error(
          `Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection '${BOT_GROUP_REMOTE_COLLECTION_ID}' does not exist`,
        );
      state.devices = [
        { deviceId: 'dev-self', name: 'This Mac', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.199' },
        { deviceId: 'dev-host', name: 'Unknown Version Host', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true, appVersion: null },
      ];
      state.invoke
        .mockRejectedValueOnce(missingCollectionError())
        .mockResolvedValue(makeGroupResponse('group-1', ['recovered-after-version']));

      const { result, rerender } = renderHook(() => {
        useRemoteGroupAssistantSessionSync();
        return useRemoteGroupAssistantSessionKeys();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(1);
      expect(result.current.size).toBe(0);

      act(() => { state.statusHandler?.({ status: 'connecting' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(1);

      state.devices = state.devices.map((device) =>
        device.deviceId === 'dev-host' ? { ...device, appVersion: '0.1.199' } : device,
      );
      rerender();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(2);
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:recovered-after-version']));
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers TTL cooldown wake to an already-queued notification debounce timer without duplicate list reads', async () => {
    vi.useFakeTimers();
    try {
      const missingCollectionError = () =>
        new Error(
          `Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection '${BOT_GROUP_REMOTE_COLLECTION_ID}' does not exist`,
        );
      state.devices = [
        { deviceId: 'dev-self', name: 'This Mac', online: true, isSelf: true, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.199' },
        { deviceId: 'dev-host', name: 'Older Host', online: true, isSelf: false, controlEnabled: true, remoteControlEnabled: true, appVersion: '0.1.190' },
      ];
      state.invoke
        .mockRejectedValueOnce(missingCollectionError())
        .mockResolvedValue(makeGroupResponse('group-1', ['debounced-once']));

      const { result } = renderHook(() => {
        useRemoteGroupAssistantSessionSync();
        return useRemoteGroupAssistantSessionKeys();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      act(() => { state.statusHandler?.({ status: 'connecting' }); });
      act(() => { state.statusHandler?.({ status: 'online' }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(state.invoke).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000 - 100); });
      act(() => {
        state.pushHandler?.({
          deviceId: 'dev-host',
          channel: REMOTE_RESOURCE_CHANGED_CHANNEL,
          payload: null,
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(state.invoke).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(state.invoke).toHaveBeenCalledTimes(2);
      expect(result.current.get('group-1')).toEqual(new Set(['dev-host:debounced-once']));
    } finally {
      vi.useRealTimers();
    }
  });
});
