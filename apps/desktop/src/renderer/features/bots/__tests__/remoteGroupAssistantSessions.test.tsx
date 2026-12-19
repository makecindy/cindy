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
  statusHandler: null as null | ((status: { status: string }) => void),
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
  useDeviceLinkDeviceListAuthoritative: () => true,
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
});
