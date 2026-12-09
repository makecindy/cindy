import { mountPage, AppFrame } from '../../ui-page/harness';
import { CCAgentSidebarUpper } from '../../../src/renderer/features/cc-agent/CCAgentSidebarUpper';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ConversationSearchProvider } from '../../../src/renderer/features/cc-agent/sidebar/conversationSearchContext';
import { useLocation } from 'react-router-dom';

const owner = { dataOwnerId: 'issue16627-fixture', ownerGeneration: 1 };
const snapshot = { ...owner, pinnedOrderIsAuthoritative: true, pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
const base = { userId: owner.dataOwnerId, workingDir: 'E:/synthetic/project', projectDir: 'E:/synthetic/project', workspaceKind: 'project', model: 'fixture', effort: 'high', permissionMode: 'ask', status: 'archived', sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: '2026-12-08T10:00:00.000Z', lastActivityAt: '2026-12-08T10:00:00.000Z', agentKind: 'pi', source: 'desktop', orcaRole: null, parentSessionId: null, forkedAtMessageId: null, worktreePath: null, usedProjectContext: false, extraDirs: [], createdAt: '2026-12-08T10:00:00.000Z', updatedAt: '2026-12-08T10:00:00.000Z', _count: { messages: 1 } };
const rows = [
  { ...base, id: 'i16627-normal-root', title: 'CONTROL normal root' },
  { ...base, id: 'i16627-normal-child', title: 'CONTROL normal child', workingDir: 'E:/synthetic/project/child' },
  { ...base, id: 'i16627-worker-root', title: 'WORKER root', orcaRole: 'worker' },
  { ...base, id: 'i16627-worker-child', title: 'WORKER child', workingDir: 'E:/synthetic/project/child', orcaRole: 'worker' },
  { ...base, id: 'i16627-live-worker', title: 'LIVE worker must stay hidden', orcaRole: 'worker', status: 'active' },
];
function Location() { const location = useLocation(); return <div data-testid="current-route">{location.pathname}{location.search}</div>; }
const noop = () => {};
const sub = () => noop;
const empty = async () => [];
void mountPage({ route: '/cc-agent', host: (ctx) => {
  setDataOwnerGeneration(owner.dataOwnerId, 1);
  localStorage.setItem('cc-agent.sidebar.filter.status', 'all');
  const supplied = (ctx.data.sessions as typeof rows | undefined) ?? rows;
  return {
    authHasPersistedSessionHintSync: () => false, appearanceSettings: undefined,
    setApplicationMenuLocale: async () => {}, setUpdateRelaunchTheme: async () => {},
    sidebarSettings: { loadSnapshot: () => snapshot, claimLegacyRendererOwner: () => ({ ...snapshot, claimed: true, canInitialize: true, pinnedLegacyConsumed: true }), onPinnedOrderChanged: sub, onHiddenProjectKeysChanged: sub, onHiddenMainViewGhostIdsChanged: sub },
    localDb: { sessions: { list: async (_limit: unknown, status: string) => supplied.filter(x => status === 'all' || !status || x.status === status), get: async (id: string) => supplied.find(x => x.id === id) }, recentWorkdirs: { list: async () => [{ path: supplied[0].projectDir, workingDir: supplied[0].projectDir, lastUsedAt: Date.now() }] }, projectAliases: { list: empty, onChanged: sub }, messages: { onChanged: sub }, sessionsPush: { onChanged: sub, onCreated: sub, onPatched: sub, onDeleted: sub }, bots: {list:empty,onChanged:sub} },
    maker: { onBotWorkbenchChanged: sub, onSessionEvent: sub, listBots: empty, getRunningSessionIds: empty },
    deviceLink: { getState: async () => ({ enabled: false, devices: [], connected: false }), listDevices: empty, onStateChanged: sub },
    binding: {onChanged:sub, getState:async()=>({})},
    worktreeListAll: empty, onWorktreeChanged:sub, worktreeListProvisioning:empty, onWorktreeProvisioningChanged:sub, onWorktreeCreateProgress:sub,
    agentIsland: {onChanged:sub,getState:async()=>({activities:[]})},
    logToMain: noop,
  };
}, render: () => <WorktreeProvider><ConversationSearchProvider><AppFrame sidebar={<CCAgentSidebarUpper />} sidebarWidth={400}><div>Issue 16627 synthetic fixture</div><Location /></AppFrame></ConversationSearchProvider></WorktreeProvider> });
