import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const now = Date.now();

const sampleProfiles = [
  {
    id: 'cindy-default',
    name: 'Cindy',
    templateId: 'cindy',
    avatar: 'cindy://avatar/preset/cindy',
    avatarColor: 'violet',
    channel: 'local',
    status: 'active',
    enabled: true,
    skills: [],
    capabilities: { modelChain: [], modelChainOverride: null, tools: [], mcpServers: [] },
    createdAt: now - 500_000,
    updatedAt: now - 10_000,
    lastMessageAt: now - 10_000,
    pinnedAt: now - 400_000,
    hiddenAt: null,
    needsAttention: false,
    canonicalSessionId: 'chat-cindy',
    sessions: [{ id: 'chat-cindy', title: 'Cindy', status: 'active', kind: 'chat', role: 'canonical', updatedAt: now - 10_000 }],
  },
  {
    id: 'mate-2',
    name: '写作伙伴',
    avatar: 'cindy://avatar/preset/dash',
    avatarColor: 'blue',
    channel: 'local',
    status: 'active',
    enabled: true,
    skills: [],
    capabilities: { modelChain: [], modelChainOverride: null, tools: [], mcpServers: [] },
    createdAt: now - 400_000,
    updatedAt: now - 30_000,
    lastMessageAt: now - 30_000,
    pinnedAt: null,
    hiddenAt: null,
    needsAttention: false,
    canonicalSessionId: 'chat-2',
    sessions: [{ id: 'chat-2', title: '写作伙伴', status: 'active', kind: 'chat', role: 'canonical', updatedAt: now - 30_000 }],
  },
  {
    id: 'mate-3',
    name: '研究伙伴',
    avatar: 'cindy://avatar/preset/lizi',
    avatarColor: 'amber',
    channel: 'local',
    status: 'active',
    enabled: true,
    skills: [],
    capabilities: { modelChain: [], modelChainOverride: null, tools: [], mcpServers: [] },
    createdAt: now - 300_000,
    updatedAt: now - 90_000,
    lastMessageAt: now - 90_000,
    pinnedAt: null,
    hiddenAt: null,
    needsAttention: false,
    canonicalSessionId: 'chat-3',
    sessions: [{ id: 'chat-3', title: '研究伙伴', status: 'active', kind: 'chat', role: 'canonical', updatedAt: now - 90_000 }],
  },
];

const sampleRemoteBots = [
  {
    id: 'remote-dev',
    deviceId: 'dev-mini',
    deviceName: 'Mac mini',
    name: '构建助手',
    avatar: '🛠️',
    avatarColor: 'teal',
    online: true,
    connectionKnown: true,
    activityAt: now - 20_000,
    sessionId: 'remote-sess-1',
    needsAttention: false,
  },
  {
    id: 'remote-offline',
    deviceId: 'dev-lab',
    deviceName: 'Workstation',
    name: '资料整理',
    avatar: '📚',
    avatarColor: 'green',
    online: false,
    connectionKnown: true,
    activityAt: now - 120_000,
    sessionId: 'remote-sess-2',
    needsAttention: false,
  },
];

const sampleGroups = [
  {
    id: 'group-design',
    name: '产品设计讨论',
    members: [
      { botId: 'cindy-default', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', avatarColor: 'violet', role: 'member', isOwned: true },
      { botId: 'mate-2', name: '写作伙伴', avatar: 'cindy://avatar/preset/dash', avatarColor: 'blue', role: 'member', isOwned: true },
      { botId: 'mate-3', name: '研究伙伴', avatar: 'cindy://avatar/preset/lizi', avatarColor: 'amber', role: 'member', isOwned: true },
    ],
    speakingBotIds: [],
    archived: false,
    external: true,
    createdAt: now - 200_000,
    updatedAt: now - 40_000,
    lastMessage: { authorKind: 'bot', authorName: 'Cindy', preview: '新方案已整理完毕', createdAt: now - 40_000 },
    serverUnread: { count: 3, mentioned: true },
  },
];

export default {
  name: 'rail-bots-panel',
  entry: './fixture.tsx',
  viewport: { width: 420, height: 500 },
  real: 'SidebarIconButton, RailNav, railPanelStore, RailBotsPanel (local/remote/group sorting, selected highlight, status dots, unread badges, empty state, bots home footer)',
  notCovered: 'Full desktop shell layout, live IPC roster fetches and cross-window routing.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "ui-fixture" });',
    },
    'src/renderer/features/bots/botStore': {
      partial: `export const useBotProfiles = () => ${data}.profiles || [];
      export const useBotUnreadCounts = () => (${data}.unread || {});
      export const useBotProfilesLoadState = () => ${data}.loadState || 'ready';
      export const hasLoadedBotProfiles = () => !${data}.loadState || ${data}.loadState === 'ready';`,
    },
    'src/renderer/features/bots/useRemoteBots': {
      partial: `export const useRemoteBots = () => ${data}.remoteBots || []; export const useRemoteCindyIds = () => new Set();`,
    },
    'src/renderer/features/bots/companionCloudStore': {
      partial: 'const snapshot = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] }; export const useCompanionCloud = () => snapshot;',
    },
    'src/renderer/features/bots/botGroupStore': {
      partial: `export const useBotGroupList = () => ({ groups: ${data}.groups || [], loaded: true });`,
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList = () => [{ deviceId: "self-1", name: "Mac Studio", isSelf: true }]; export const useDeviceLinkDeviceListRequestState = () => ({ status: "ready", error: null });',
    },
    'src/renderer/state/agentIslandActivity': {
      partial: `export const useAgentIslandActivityMap = () => new Map(${data}.activities || []);`,
    },
    'src/renderer/features/bots/useBotWorkspaceData': {
      partial: 'export const useBotNestedTasksMap = () => new Map(); export const useGroupNestedTasksMap = () => new Map();',
    },
    'src/renderer/features/right-sidebar/lib/openBotGlanceTab': {
      partial: 'export const resetBotGlanceToOverview = async () => {};',
    },
  },
  cases: {
    default: {
      about: 'Collapsed narrow rail with the bots popover open, showing pinned running buddy, selected buddy with unread count, remote buddies with device status, external group chat with mention badge, and footer bots home link',
      data: {
        route: '/bots/mate-2/session/chat-2',
        teammateUnread: 5,
        profiles: sampleProfiles,
        remoteBots: sampleRemoteBots,
        groups: sampleGroups,
        unread: { 'mate-2': 2 },
        activities: [['chat-cindy', { sessionId: 'chat-cindy', phase: 'running' }]],
      },
    },
    empty: {
      about: 'Collapsed narrow rail bots popover empty state with bots home entry preserved',
      data: {
        route: '/cc-agent/new',
        teammateUnread: 0,
        profiles: [],
        remoteBots: [],
        groups: [],
        unread: {},
        activities: [],
      },
    },
  },
  async ready(page) {
    await page.locator('[data-rail-panel-trigger="bots"]').waitFor();
  },
  async check(page) {
    const botsTrigger = page.locator('[data-rail-panel-trigger="bots"]');
    await botsTrigger.hover();
    const panel = page.locator('[data-rail-bots-panel="true"]');
    await panel.waitFor({ state: 'visible' });

    const projectsTrigger = page.locator('[data-rail-panel-trigger="projects"]');
    await projectsTrigger.hover();
    await panel.waitFor({ state: 'detached' });

    await botsTrigger.hover();
    await panel.waitFor({ state: 'visible' });
    const menuItems = await panel.locator('[role="menuitem"]').count();
    assert.ok(menuItems >= 1, 'Expected at least the bots home menuitem inside the panel');
  },
};
