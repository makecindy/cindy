// @vitest-environment jsdom
import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Tooltip from '@radix-ui/react-tooltip';
import { Bot } from 'lucide-react';

const mocks = vi.hoisted(() => ({
  dataOwnerId: 'owner-1' as string | null,
  pathname: '/bots/bot-a/session/sess-a',
  navigate: vi.fn(),
  openTargetInNewWindow: vi.fn(async (_route?: string) => undefined),
  resetBotGlanceToOverview: vi.fn(async (_sessionId?: string) => undefined),
  ensureInitialMessages: vi.fn((_sessionId?: string) => undefined),
  preloadBotGroupDetail: vi.fn(async (_groupId?: string, _direct?: boolean) => undefined),
  preloadBotChatRoute: vi.fn((_kind?: string) => undefined),
  useGroupNestedTasksMap: vi.fn(
    (_groups?: readonly import('../../../../../shared/botGroupChat').BotGroupSummary[], _nowMs?: number) =>
      new Map<string, import('@/features/bots/useBotWorkspaceData').BotWorkspaceTasksSummary>(),
  ),
  profiles: [] as import('@/features/bots/botStore').BotProfile[],
  profileLoadState: 'ready' as 'idle' | 'pending' | 'ready' | 'error',
  profilesLoaded: true,
  remoteBots: [] as import('@/features/bots/remoteBotRoster').RemoteBot[],
  remoteCindyIds: new Set<string>(),
  devices: [] as Array<{ deviceId: string; name: string; isSelf: boolean }>,
  groups: [] as import('../../../../../shared/botGroupChat').BotGroupSummary[],
  unread: {} as Record<string, number>,
  islandActivity: new Map<string, import('../../../../../shared/agentIsland').AgentIslandSessionActivity>(),
  nestedTasksByPartner: new Map<string, import('@/features/bots/useBotWorkspaceData').BotWorkspaceTasksSummary>(),
  nestedTasksByGroup: new Map<string, import('@/features/bots/useBotWorkspaceData').BotWorkspaceTasksSummary>(),
  cloud: {
    enabled: false,
    selfDeviceId: null,
    humanActorId: null,
    actors: [],
    demotedBotIds: [],
  } as import('../../../../../shared/companionCloud').CompanionCloudSnapshot,
}));

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { resolvedLanguage: 'en' } }),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: mocks.pathname, search: '', hash: '' }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: mocks.dataOwnerId }),
}));

vi.mock('@/features/bots/useBotWorkspaceData', () => ({
  useBotNestedTasksMap: () => mocks.nestedTasksByPartner,
  useGroupNestedTasksMap: (
    groups: readonly import('../../../../../shared/botGroupChat').BotGroupSummary[],
    nowMs?: number,
  ) => mocks.useGroupNestedTasksMap(groups, nowMs),
}));

vi.mock('@/features/right-sidebar/lib/openBotGlanceTab', () => ({
  resetBotGlanceToOverview: (...args: [string]) => mocks.resetBotGlanceToOverview(...args),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    ensureInitialMessages: (...args: [string]) => mocks.ensureInitialMessages(...args),
  },
}));

vi.mock('@/lib/sidebarNewWindowActivation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sidebarNewWindowActivation')>()),
  openTargetInNewWindow: (...args: Parameters<typeof mocks.openTargetInNewWindow>) =>
    mocks.openTargetInNewWindow(...args),
}));

vi.mock('@/state/agentIslandActivity', () => ({
  useAgentIslandActivityMap: () => mocks.islandActivity,
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    getSessionDeviceId: () => null,
  },
}));

vi.mock('@/features/bots/companionCloudStore', () => ({
  useCompanionCloud: () => mocks.cloud,
}));

vi.mock('@/features/bots/useRemoteBots', () => ({
  useRemoteBots: () => mocks.remoteBots,
  useRemoteCindyIds: () => mocks.remoteCindyIds,
}));

vi.mock('@/features/bots/botGroupStore', () => ({
  useBotGroupList: () => ({ groups: mocks.groups }),
}));

vi.mock('@/features/bots/botGroupDetailCache', () => ({
  preloadBotGroupDetail: (...args: [string, boolean]) => mocks.preloadBotGroupDetail(...args),
}));

vi.mock('@/features/bots/botRoutePreload', () => ({
  preloadBotChatRoute: (...args: [string]) => mocks.preloadBotChatRoute(...args),
}));

vi.mock('@/features/bots/botStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/bots/botStore')>();
  return {
    ...actual,
    useBotProfiles: () => mocks.profiles,
    useBotProfilesLoadState: () => mocks.profileLoadState,
    hasLoadedBotProfiles: () => mocks.profilesLoaded,
    useBotUnreadCounts: () => mocks.unread,
  };
});

import type { BotProfile } from '@/features/bots/botStore';
import type { RemoteBot } from '@/features/bots/remoteBotRoster';
import type { BotGroupSummary } from '../../../../../shared/botGroupChat';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { BOT_DIRECT_ENTRY_STATE } from '@/features/bots/botNavigation';
import {
  botGroupReadKey,
  markBotRead,
  resetBotReadStateForTests,
  setBotReadStateOwner,
} from '@/features/bots/botReadState';
import {
  acknowledgePartnerTaskDone,
  resetPartnerTaskDoneAckForTests,
} from '@/features/bots/partnerTaskDoneAckStore';
import { taskCreatorFilterKey } from '@/features/bots/cindyDeviceRoster';
import { writePinnedBotGroups } from '@/features/bots/teammatesSectionPrefs';
import { SidebarIconButton } from '@/components/sidebar/SidebarIconButton';
import { resolveSidebarPlatform } from '@/lib/sidebarNewWindowActivation';
import { RailBotsPanel } from '../RailBotsPanel';
import { RailNav } from '../RailNav';
import { RAIL_PANEL_CLOSE_GRACE_MS, railPanelStore } from '../railPanelStore';

function makeLocalBot(overrides: Partial<BotProfile> & { id: string; name: string }): BotProfile {
  return {
    templateId: undefined,
    description: '',
    avatar: '🧭',
    avatarColor: 'blue',
    status: 'active',
    channel: 'local',
    skills: [],
    capabilities: {
      modelChain: [],
      modelChainOverride: null,
      tools: [],
      mcpServers: [],
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    lastMessageAt: 1_000,
    lastMessagePreview: null,
    lastMessageRole: null,
    pinnedAt: null,
    hiddenAt: null,
    needsAttention: false,
    canonicalSessionId: `sess-${overrides.id}`,
    sessions: [
      {
        id: `sess-${overrides.id}`,
        title: overrides.name,
        status: 'active',
        role: 'canonical',
        kind: 'chat',
        updatedAt: 1_000,
      },
    ],
    ...overrides,
  } as BotProfile;
}

function makeRemoteBot(overrides: Partial<RemoteBot> & { id: string; deviceId: string; name: string }): RemoteBot {
  return {
    deviceName: 'Mac mini',
    templateId: undefined,
    avatar: '🛰️',
    avatarColor: 'teal',
    online: true,
    connectionKnown: true,
    activityAt: 1_500,
    sessionId: `remote-sess-${overrides.id}`,
    needsAttention: false,
    ...overrides,
  } as RemoteBot;
}

function makeGroup(overrides: Partial<BotGroupSummary> & { id: string; name: string }): BotGroupSummary {
  return {
    members: [
      { botId: 'bot-a', name: 'Alpha', avatar: '🧭', avatarColor: 'blue', role: 'member', isOwned: true },
      { botId: 'bot-b', name: 'Beta', avatar: '⚡', avatarColor: 'amber', role: 'member', isOwned: true },
    ],
    speakingBotIds: [],
    archived: false,
    createdAt: 1_000,
    updatedAt: 1_200,
    lastMessage: null,
    ...overrides,
  } as BotGroupSummary;
}

function RailBotsHarness({ onPanelMount }: { onPanelMount?: () => void }) {
  const panelState = useSyncExternalStore(railPanelStore.subscribe, railPanelStore.getSnapshot);
  const isBotsOpen = panelState.openSection === 'bots';
  const openBots = (el: HTMLElement, viaKeyboard = false) => {
    const rect = el.getBoundingClientRect();
    railPanelStore.openSection('bots', { right: rect.right, top: rect.top }, el, viaKeyboard);
  };

  return (
    <Tooltip.Provider>
      <div>
        <SidebarIconButton
          icon={Bot}
          label="sidebar.tabs.bots"
          active={isBotsOpen}
          tooltipOpen={isBotsOpen ? false : undefined}
          data-rail-panel-trigger="bots"
          aria-haspopup="menu"
          aria-expanded={isBotsOpen}
          onMouseEnter={(e) => {
            if (!isBotsOpen) openBots(e.currentTarget);
            else railPanelStore.cancelClose();
          }}
          onMouseLeave={() => railPanelStore.scheduleClose()}
          onClick={(e) => openBots(e.currentTarget, e.detail === 0)}
        />
        <RailNav
          navigate={mocks.navigate}
          sessions={[]}
          activeSessionId={undefined}
          manualPinnedOrder={[]}
          pinnedSortBy="manual"
          runningSessionIds={new Set()}
          notifications={new Set()}
          attentionKinds={new Map()}
          urgentSessionIds={new Set()}
          attachedSessionIds={new Set()}
          onReorderPinned={vi.fn()}
        />
        {panelState.openSection === 'bots' ? (
          <div
            role="menu"
            data-rail-panel="true"
            data-rail-panel-level={1}
            onMouseEnter={() => railPanelStore.cancelClose()}
            onMouseLeave={() => railPanelStore.scheduleClose()}
          >
            <PanelMountProbe onMount={onPanelMount} />
            <RailBotsPanel onClose={() => railPanelStore.closeAll()} />
          </div>
        ) : null}
      </div>
    </Tooltip.Provider>
  );
}

function PanelMountProbe({ onMount }: { onMount?: () => void }) {
  onMount?.();
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  setDataOwnerGeneration('owner-1', 1);
  resetBotReadStateForTests();
  setBotReadStateOwner('owner-1');
  resetPartnerTaskDoneAckForTests();
  railPanelStore.closeAll();
  railPanelStore.setLampScope(null);
  mocks.dataOwnerId = 'owner-1';
  mocks.pathname = '/bots/bot-a/session/sess-bot-a';
  mocks.navigate.mockReset();
  mocks.openTargetInNewWindow.mockReset();
  mocks.resetBotGlanceToOverview.mockReset();
  mocks.ensureInitialMessages.mockReset();
  mocks.preloadBotGroupDetail.mockReset();
  mocks.preloadBotChatRoute.mockReset();
  mocks.useGroupNestedTasksMap.mockReset();
  mocks.useGroupNestedTasksMap.mockImplementation(() => mocks.nestedTasksByGroup);
  mocks.profiles = [];
  mocks.profileLoadState = 'ready';
  mocks.profilesLoaded = true;
  mocks.remoteBots = [];
  mocks.remoteCindyIds = new Set();
  mocks.devices = [{ deviceId: 'self-1', name: 'Mac Studio', isSelf: true }];
  mocks.groups = [];
  mocks.unread = {};
  mocks.islandActivity = new Map();
  mocks.nestedTasksByPartner = new Map();
  mocks.nestedTasksByGroup = new Map();
  mocks.cloud = {
    enabled: false,
    selfDeviceId: null,
    humanActorId: null,
    actors: [],
    demotedBotIds: [],
  };
});

afterEach(() => {
  railPanelStore.closeAll();
  cleanup();
  vi.useRealTimers();
});

describe('RailBotsPanel', () => {
  it('renders visible local bots, remote bots, and groups in expanded-sidebar order with status, unread, and selected state', () => {
    mocks.profiles = [
      makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 2_000 }),
      makeLocalBot({ id: 'bot-pinned', name: 'Pinned Buddy', pinnedAt: 5_000, lastMessageAt: 1_000 }),
      makeLocalBot({ id: 'bot-hidden', name: 'Hidden Buddy', hiddenAt: 3_000, lastMessageAt: 9_000 }),
      makeLocalBot({ id: 'bot-archived', name: 'Archived Buddy', status: 'archived', lastMessageAt: 9_000 }),
    ];
    mocks.remoteBots = [
      makeRemoteBot({
        id: 'bot-r1',
        deviceId: 'dev-mini',
        deviceName: 'Mac mini',
        name: 'Remote Helper',
        activityAt: 4_000,
        online: false,
        connectionKnown: true,
      }),
    ];
    mocks.groups = [
      makeGroup({
        id: 'grp-1',
        name: 'Design Room',
        createdAt: 1_000,
        lastMessage: {
          authorKind: 'bot',
          authorName: 'Alpha',
          preview: 'Ready',
          createdAt: 3_000,
        },
        external: true,
        serverUnread: { count: 3, mentioned: true },
      }),
      makeGroup({ id: 'grp-archived', name: 'Old Room', archived: true, createdAt: 9_000 }),
    ];
    mocks.unread = { 'bot-a': 2 };
    mocks.islandActivity = new Map([
      [
        'sess-bot-pinned',
        {
          sessionId: 'sess-bot-pinned',
          phase: 'running',
        } as import('../../../../../shared/agentIsland').AgentIslandSessionActivity,
      ],
    ]);

    const onClose = vi.fn();
    render(<RailBotsPanel onClose={onClose} />);

    const items = screen.getAllByRole('menuitem');
    expect(items.map((el) => el.textContent)).toEqual([
      expect.stringContaining('Pinned Buddy'),
      expect.stringContaining('Remote Helper'),
      expect.stringContaining('Design Room'),
      expect.stringContaining('Alpha'),
      expect.stringContaining('ccAgent.sidebar.railNav.allBots'),
    ]);

    expect(screen.queryByText('Hidden Buddy')).toBeNull();
    expect(screen.queryByText('Archived Buddy')).toBeNull();
    expect(screen.queryByText('Old Room')).toBeNull();

    const alphaItem = screen.getByRole('menuitem', { name: /Alpha/ });
    expect(alphaItem.getAttribute('aria-current')).toBe('page');
    expect(alphaItem.textContent).toContain('2');

    const remoteItem = screen.getByRole('menuitem', { name: /Remote Helper/ });
    expect(remoteItem.textContent).toContain('bots.remote.offline');
    expect(remoteItem.textContent).toContain('Mac mini');

    const pinnedItem = screen.getByRole('menuitem', { name: /Pinned Buddy/ });
    expect(pinnedItem.querySelector('[data-teammate-status="running"]')).not.toBeNull();

    const groupItem = screen.getByRole('menuitem', { name: /Design Room/ });
    expect(groupItem.textContent).toContain('3');
    expect(groupItem.textContent).toContain('bots.groupChat.externalBadge');
  });

  it('switches to local bot, remote bot, and group chat on click and closes the panel', () => {
    const botA = makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 3_000 });
    const botB = makeLocalBot({ id: 'bot-b', name: 'Beta', lastMessageAt: 2_000 });
    const remoteBot = makeRemoteBot({
      id: 'bot-r1',
      deviceId: 'dev-mini',
      deviceName: 'Mac mini',
      name: 'Remote Helper',
      activityAt: 2_500,
    });
    const group = makeGroup({ id: 'grp-1', name: 'Design Room', updatedAt: 1_500 });

    mocks.profiles = [botA, botB];
    mocks.remoteBots = [remoteBot];
    mocks.groups = [group];
    writePinnedBotGroups('owner-1', {});

    const onClose = vi.fn();
    render(<RailBotsPanel onClose={onClose} />);

    fireEvent.click(screen.getByRole('menuitem', { name: /Beta/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot-b/session/sess-bot-b', {
      state: BOT_DIRECT_ENTRY_STATE,
    });

    fireEvent.click(screen.getByRole('menuitem', { name: /Remote Helper/ }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/remote/dev-mini/bot-r1');

    fireEvent.click(screen.getByRole('menuitem', { name: /Design Room/ }));
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/grp-1');
  });

  it('expands multi-device Cindy options so each device can be switched directly', () => {
    mocks.profiles = [
      makeLocalBot({ id: 'cindy-default', name: 'Cindy', templateId: 'cindy', lastMessageAt: 3_000 }),
    ];
    mocks.remoteBots = [
      makeRemoteBot({
        id: 'cindy-remote',
        deviceId: 'dev-mini',
        deviceName: 'Mac mini',
        name: 'Cindy',
        templateId: 'cindy',
        activityAt: 4_000,
      }),
    ];
    mocks.pathname = '/bots/remote/dev-mini/cindy-remote';

    const onClose = vi.fn();
    render(<RailBotsPanel onClose={onClose} />);

    const cindyItems = screen.getAllByRole('menuitem', { name: /Cindy/ });
    expect(cindyItems).toHaveLength(2);
    expect(cindyItems[0].textContent).toContain('bots.devicePicker.local');
    expect(cindyItems[1].textContent).toContain('Mac mini');
    expect(cindyItems[1].getAttribute('aria-current')).toBe('page');

    fireEvent.click(cindyItems[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/cindy-default/session/sess-cindy-default', {
      state: BOT_DIRECT_ENTRY_STATE,
    });
  });

  it('shows empty state and navigates directly to /bots from both inside and outside /bots', () => {
    mocks.profiles = [];
    mocks.pathname = '/cc-agent/sess-1';
    const onClose = vi.fn();
    const { rerender } = render(<RailBotsPanel onClose={onClose} />);

    expect(screen.getByText('ccAgent.sidebar.railNav.noBots')).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.railNav.allBots' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenNthCalledWith(1, '/bots');

    mocks.pathname = '/bots/groups/grp-1';
    rerender(<RailBotsPanel onClose={onClose} />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'ccAgent.sidebar.railNav.allBots' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(mocks.navigate).toHaveBeenNthCalledWith(2, '/bots');
  });

  it('refreshes local group unread badges immediately when bot read state updates while panel is open', () => {
    const unreadAt = 5_000;
    markBotRead(botGroupReadKey('grp-local'), 1_000);
    mocks.groups = [
      makeGroup({
        id: 'grp-local',
        name: 'Local Room',
        createdAt: 1_000,
        lastReplyAt: unreadAt,
        lastMessage: {
          authorKind: 'bot',
          authorName: 'Alpha',
          preview: 'New reply',
          createdAt: unreadAt,
        },
      }),
    ];

    render(<RailBotsPanel onClose={vi.fn()} />);

    const groupItem = screen.getByRole('menuitem', { name: /Local Room/ });
    expect(groupItem.textContent).toContain('1');

    act(() => {
      markBotRead(botGroupReadKey('grp-local'), unreadAt + 100);
    });

    expect(screen.getByRole('menuitem', { name: /Local Room/ }).textContent).not.toContain('1');
  });

  it('merges nested workspace task attention into idle local and remote bots while keeping group status scoped to group state', () => {
    mocks.profiles = [makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 3_000 })];
    mocks.remoteBots = [
      makeRemoteBot({
        id: 'bot-r1',
        deviceId: 'dev-mini',
        deviceName: 'Mac mini',
        name: 'Remote Helper',
        activityAt: 2_500,
      }),
    ];
    mocks.groups = [makeGroup({ id: 'grp-1', name: 'Design Room', createdAt: 2_000 })];

    const makeSummary = (overrides: Partial<import('@/features/bots/useBotWorkspaceData').BotWorkspaceTasksSummary>) =>
      ({
        allTasks: [],
        sidebarTasks: [{} as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem],
        inbox: [],
        working: [],
        snoozed: [],
        archived: [],
        inboxCount: 0,
        workingCount: 0,
        snoozedCount: 0,
        archivedCount: 0,
        awaitingCount: 0,
        errorCount: 0,
        unreadDoneCount: 0,
        ...overrides,
      }) as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTasksSummary;

    mocks.nestedTasksByPartner = new Map([
      ['local:bot-a', makeSummary({ workingCount: 1 })],
      ['dev-mini:bot-r1', makeSummary({ errorCount: 1 })],
    ]);
    mocks.nestedTasksByGroup = new Map([
      ['grp-1', makeSummary({ awaitingCount: 1 })],
    ]);

    render(<RailBotsPanel onClose={vi.fn()} />);

    expect(
      screen.getByRole('menuitem', { name: /Alpha/ }).querySelector('[data-teammate-status="running"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByRole('menuitem', { name: /Remote Helper/ })
        .querySelector('[data-teammate-status="error"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByRole('menuitem', { name: /Design Room/ })
        .querySelector('[data-teammate-status]'),
    ).toBeNull();
  });

  it('sorts pinned remote bots ahead of more active unpinned local bots and shows the pin marker', () => {
    mocks.profiles = [makeLocalBot({ id: 'bot-local', name: 'Local Active', lastMessageAt: 9_000 })];
    mocks.remoteBots = [
      makeRemoteBot({
        id: 'bot-remote-pin',
        deviceId: 'dev-mini',
        deviceName: 'Mac mini',
        name: 'Pinned Remote',
        pinned: true,
        pinnedAt: 5_000,
        activityAt: 1_000,
      }),
    ];

    render(<RailBotsPanel onClose={vi.fn()} />);

    const items = screen.getAllByRole('menuitem');
    expect(items[0]?.textContent).toContain('Pinned Remote');
    expect(items[1]?.textContent).toContain('Local Active');
    expect(items[0]?.querySelector('[aria-label="bots.list.pinned"]')).not.toBeNull();
  });

  it('honors partner task-completion acknowledgements for local and remote buddies', () => {
    const localBot = makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 3_000 });
    const remoteBot = makeRemoteBot({
      id: 'bot-r1',
      deviceId: 'dev-mini',
      deviceName: 'Mac mini',
      name: 'Remote Helper',
      activityAt: 2_500,
    });
    mocks.profiles = [localBot];
    mocks.remoteBots = [remoteBot];

    const makeDoneSummary = (doneKey: string) =>
      ({
        allTasks: [],
        sidebarTasks: [{} as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTaskItem],
        inbox: [],
        working: [],
        snoozed: [],
        archived: [],
        inboxCount: 1,
        workingCount: 0,
        snoozedCount: 0,
        archivedCount: 0,
        awaitingCount: 0,
        errorCount: 0,
        unreadDoneCount: 1,
        unreadDoneKeys: [doneKey],
      }) as import('@/features/bots/useBotWorkspaceData').BotWorkspaceTasksSummary;

    mocks.nestedTasksByPartner = new Map([
      ['local:bot-a', makeDoneSummary('done-local-1')],
      ['dev-mini:bot-r1', makeDoneSummary('done-remote-1')],
    ]);

    render(<RailBotsPanel onClose={vi.fn()} />);

    expect(
      screen.getByRole('menuitem', { name: /Alpha/ }).querySelector('[data-teammate-status="done"]'),
    ).not.toBeNull();
    expect(
      screen
        .getByRole('menuitem', { name: /Remote Helper/ })
        .querySelector('[data-teammate-status="done"]'),
    ).not.toBeNull();

    const localAckKey = taskCreatorFilterKey(localBot, mocks.cloud)!;
    act(() => {
      acknowledgePartnerTaskDone('owner-1', localAckKey, ['done-local-1']);
    });

    expect(
      screen.getByRole('menuitem', { name: /Alpha/ }).querySelector('[data-teammate-status="done"]'),
    ).toBeNull();
    expect(
      screen
        .getByRole('menuitem', { name: /Remote Helper/ })
        .querySelector('[data-teammate-status="done"]'),
    ).not.toBeNull();

    fireEvent.click(screen.getByRole('menuitem', { name: /Remote Helper/ }));

    expect(
      screen
        .getByRole('menuitem', { name: /Remote Helper/ })
        .querySelector('[data-teammate-status="done"]'),
    ).toBeNull();
  });

  it('respects group notificationMode none and mentions preferences in the rail panel', () => {
    mocks.groups = [
      makeGroup({
        id: 'grp-muted',
        name: 'Muted Room',
        notificationMode: 'none',
        serverBacked: true,
        serverUnread: { count: 4, mentioned: true },
        updatedAt: 3_000,
      }),
      makeGroup({
        id: 'grp-mentions-quiet',
        name: 'Mentions Quiet',
        notificationMode: 'mentions',
        serverBacked: true,
        serverUnread: { count: 2, mentioned: false },
        updatedAt: 2_500,
      }),
      makeGroup({
        id: 'grp-mentions-ping',
        name: 'Mentions Ping',
        notificationMode: 'mentions',
        serverBacked: true,
        serverUnread: { count: 3, mentioned: true },
        updatedAt: 2_000,
      }),
    ];

    render(<RailBotsPanel onClose={vi.fn()} />);

    const mutedItem = screen.getByRole('menuitem', { name: /Muted Room/ });
    expect(mutedItem.querySelector('[data-teammate-muted="none"]')).not.toBeNull();
    expect(mutedItem.querySelector('[data-teammate-mention]')).toBeNull();
    expect(mutedItem.textContent).not.toContain('4');

    const quietItem = screen.getByRole('menuitem', { name: /Mentions Quiet/ });
    expect(quietItem.querySelector('[data-teammate-muted="mentions"]')).not.toBeNull();
    expect(quietItem.querySelector('[data-teammate-unread-count]')).toBeNull();
    expect(quietItem.textContent).not.toContain('2');

    const pingItem = screen.getByRole('menuitem', { name: /Mentions Ping/ });
    expect(pingItem.querySelector('[data-teammate-mention]')).not.toBeNull();
    expect(pingItem.querySelector('[data-teammate-muted]')).toBeNull();
    expect(pingItem.textContent).toContain('3');
  });

  it('forwards the snooze-aware inboxNow clock to useGroupNestedTasksMap', () => {
    mocks.groups = [makeGroup({ id: 'grp-1', name: 'Design Room', createdAt: 2_000 })];

    const { rerender } = render(<RailBotsPanel onClose={vi.fn()} inboxNow={123_456} />);

    expect(mocks.useGroupNestedTasksMap).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'grp-1' })],
      123_456,
    );

    rerender(<RailBotsPanel onClose={vi.fn()} inboxNow={234_567} />);

    expect(mocks.useGroupNestedTasksMap).toHaveBeenLastCalledWith(
      [expect.objectContaining({ id: 'grp-1' })],
      234_567,
    );
  });

  it('resets the target buddy glance pane before normal navigation for local and remote rows only', () => {
    mocks.pathname = '/bots/bot-a/session/sess-bot-a';
    mocks.profiles = [makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 3_000 })];
    mocks.remoteBots = [
      makeRemoteBot({
        id: 'bot-r1',
        deviceId: 'dev-mini',
        deviceName: 'Mac mini',
        name: 'Remote Helper',
        sessionId: 'remote-sess-bot-r1',
        activityAt: 2_500,
      }),
    ];
    mocks.groups = [makeGroup({ id: 'grp-1', name: 'Design Room', createdAt: 2_000 })];

    render(<RailBotsPanel onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('menuitem', { name: /Alpha/ }));
    expect(mocks.resetBotGlanceToOverview).toHaveBeenCalledTimes(1);
    expect(mocks.resetBotGlanceToOverview).toHaveBeenLastCalledWith('sess-bot-a');
    expect(mocks.resetBotGlanceToOverview.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0],
    );

    mocks.resetBotGlanceToOverview.mockClear();
    mocks.navigate.mockClear();

    fireEvent.click(screen.getByRole('menuitem', { name: /Remote Helper/ }));
    expect(mocks.resetBotGlanceToOverview).toHaveBeenCalledTimes(1);
    expect(mocks.resetBotGlanceToOverview).toHaveBeenLastCalledWith('remote-sess-bot-r1');
    expect(mocks.resetBotGlanceToOverview.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0],
    );

    mocks.resetBotGlanceToOverview.mockClear();
    mocks.navigate.mockClear();

    fireEvent.click(screen.getByRole('menuitem', { name: /Design Room/ }));
    expect(mocks.resetBotGlanceToOverview).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledWith('/bots/groups/grp-1');

    const newWindowModifier = resolveSidebarPlatform() === 'darwin' ? { metaKey: true } : { ctrlKey: true };
    fireEvent.click(screen.getByRole('menuitem', { name: /Alpha/ }), newWindowModifier);
    fireEvent(
      screen.getByRole('menuitem', { name: /Remote Helper/ }),
      new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(mocks.resetBotGlanceToOverview).not.toHaveBeenCalled();
    expect(mocks.openTargetInNewWindow).toHaveBeenCalledTimes(2);
  });

  it('opens on hover or click, only mounts when open, avoids hover flicker, and stays mutually exclusive with projects/dialogues', () => {
    mocks.profiles = [
      makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 3_000 }),
      makeLocalBot({ id: 'bot-b', name: 'Beta', lastMessageAt: 2_000 }),
    ];

    const onPanelMount = vi.fn();
    render(<RailBotsHarness onPanelMount={onPanelMount} />);

    expect(onPanelMount).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();

    const botsTrigger = screen.getByRole('button', { name: 'sidebar.tabs.bots' });
    expect(botsTrigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseEnter(botsTrigger);
    expect(railPanelStore.getSnapshot().openSection).toBe('bots');
    expect(botsTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(onPanelMount).toHaveBeenCalledTimes(1);

    fireEvent.mouseLeave(botsTrigger);
    act(() => {
      vi.advanceTimersByTime(RAIL_PANEL_CLOSE_GRACE_MS / 2);
    });
    fireEvent.mouseEnter(screen.getByRole('menu'));
    act(() => {
      vi.advanceTimersByTime(RAIL_PANEL_CLOSE_GRACE_MS * 2);
    });
    expect(railPanelStore.getSnapshot().openSection).toBe('bots');
    expect(screen.getByRole('menu')).toBeTruthy();

    const projectsTrigger = screen.getByRole('button', { name: 'ccAgent.sidebar.railNav.projects' });
    fireEvent.mouseEnter(projectsTrigger);
    expect(railPanelStore.getSnapshot().openSection).toBe('projects');
    expect(botsTrigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(botsTrigger);
    expect(railPanelStore.getSnapshot().openSection).toBe('bots');
    expect(screen.getByRole('menu')).toBeTruthy();

    const dialoguesTrigger = screen.getByRole('button', { name: 'ccAgent.sidebar.railNav.dialogues' });
    fireEvent.click(dialoguesTrigger);
    expect(railPanelStore.getSnapshot().openSection).toBe('dialogues');
    expect(botsTrigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(botsTrigger);
    expect(railPanelStore.getSnapshot().openSection).toBe('bots');
    fireEvent.click(screen.getByRole('menuitem', { name: /Beta/ }));
    expect(railPanelStore.getSnapshot().openSection).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('supports keyboard open without auto-closing on pointer leave and closes via closeAll', () => {
    mocks.profiles = [makeLocalBot({ id: 'bot-a', name: 'Alpha', lastMessageAt: 3_000 })];

    render(<RailBotsHarness />);
    const botsTrigger = screen.getByRole('button', { name: 'sidebar.tabs.bots' });
    fireEvent.click(botsTrigger, { detail: 0 });

    expect(railPanelStore.getSnapshot().openSection).toBe('bots');
    expect(railPanelStore.getSnapshot().openedViaKeyboard).toBe(true);

    fireEvent.mouseLeave(botsTrigger);
    act(() => {
      vi.advanceTimersByTime(RAIL_PANEL_CLOSE_GRACE_MS * 3);
    });
    expect(railPanelStore.getSnapshot().openSection).toBe('bots');

    act(() => {
      railPanelStore.closeAll();
    });
    expect(railPanelStore.getSnapshot().openSection).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('clears nested project panel state when switching to bots and renders loading state while profiles load', () => {
    const anchor = document.createElement('button');
    railPanelStore.openSection('projects', { right: 64, top: 200 }, anchor);
    railPanelStore.openProject('proj-1', { right: 320, top: 210 });
    expect(railPanelStore.getSnapshot().openProjectKey).toBe('proj-1');

    railPanelStore.openSection('bots', { right: 64, top: 120 }, anchor);
    expect(railPanelStore.getSnapshot().openSection).toBe('bots');
    expect(railPanelStore.getSnapshot().openProjectKey).toBeNull();
    expect(railPanelStore.getSnapshot().projectAnchor).toBeNull();

    mocks.profiles = [];
    mocks.profilesLoaded = false;
    mocks.profileLoadState = 'pending';
    render(<RailBotsPanel onClose={vi.fn()} />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByText('ccAgent.common.loading')).toBeTruthy();
    expect(screen.queryByText('ccAgent.sidebar.railNav.noBots')).toBeNull();
  });

  it('shows local roster error and loading states alongside partial remote or group results', () => {
    mocks.profiles = [];
    mocks.profilesLoaded = false;
    mocks.profileLoadState = 'error';
    mocks.remoteBots = [
      makeRemoteBot({
        id: 'bot-r1',
        deviceId: 'dev-mini',
        deviceName: 'Mac mini',
        name: 'Remote Helper',
        activityAt: 2_500,
      }),
    ];
    mocks.groups = [makeGroup({ id: 'grp-1', name: 'Design Room', createdAt: 2_000 })];

    const { rerender } = render(<RailBotsPanel onClose={vi.fn()} />);

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('bots.rosterLoadFailed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'bots.rosterReload' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Remote Helper/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Design Room/ })).toBeTruthy();
    expect(screen.queryByText('ccAgent.sidebar.railNav.noBots')).toBeNull();

    mocks.profileLoadState = 'pending';
    rerender(<RailBotsPanel onClose={vi.fn()} />);

    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByText('ccAgent.common.loading')).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Remote Helper/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
