import { mountPage, AppFrame } from '../../ui-page/harness';
import { CCAgentSidebarUpper } from '../../../src/renderer/features/cc-agent/CCAgentSidebarUpper';
import { SessionNotificationProvider } from '../../../src/renderer/features/cc-agent/SessionNotificationProvider';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ConversationSearchProvider } from '../../../src/renderer/features/cc-agent/sidebar/conversationSearchContext';
import { requestProjectFocus } from '../../../src/renderer/state/pendingProjectFocus';

const owner = { dataOwnerId: 'sectioncollapse-fixture', ownerGeneration: 1 };
const snapshot = { ...owner, pinnedOrderIsAuthoritative: true, pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
const base = { userId: owner.dataOwnerId, workingDir: 'E:/synthetic/collapse', projectDir: 'E:/synthetic/collapse', workspaceKind: 'project', model: 'fixture', effort: 'high', permissionMode: 'ask', status: 'active', sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: '2026-12-08T10:00:00.000Z', lastActivityAt: '2026-12-08T10:00:00.000Z', agentKind: 'pi', source: 'desktop', orcaRole: null, parentSessionId: null, forkedAtMessageId: null, worktreePath: null, usedProjectContext: false, extraDirs: [], createdAt: '2026-12-08T10:00:00.000Z', updatedAt: '2026-12-08T10:00:00.000Z', _count: { messages: 1 } };
const rows = [
  { ...base, id: 'slc-ordinary-task', title: 'Ordinary fixture task' },
  { ...base, id: 'slc-second-task', title: 'Second fixture task', workingDir: 'E:/synthetic/collapse/other', projectDir: 'E:/synthetic/collapse/other' },
];
const noop = () => {};
const sub = () => noop;
const empty = async () => [];
void mountPage({
  route: '/cc-agent',
  cases: ['default', 'collapsed', 'locate-reveal'],
  host: (ctx) => {
    setDataOwnerGeneration(owner.dataOwnerId, 1);
    localStorage.setItem('cc-agent.sidebar.filter.status', 'all');
    if (ctx.case === 'collapsed' || ctx.case === 'locate-reveal') {
      localStorage.setItem('cc-agent.sidebar.mainListSectionCollapsed', 'true');
    }
    if (ctx.case === 'locate-reveal') {
      window.setTimeout(() => requestProjectFocus('', { sessionId: 'slc-ordinary-task' }), 300);
    }
    return {
      authHasPersistedSessionHintSync: () => false, appearanceSettings: undefined,
      setApplicationMenuLocale: async () => {}, setUpdateRelaunchTheme: async () => {},
      sidebarSettings: { loadSnapshot: () => snapshot, claimLegacyRendererOwner: () => ({ ...snapshot, claimed: true, canInitialize: true, pinnedLegacyConsumed: true }), onPinnedOrderChanged: sub, onHiddenProjectKeysChanged: sub, onHiddenMainViewGhostIdsChanged: sub },
      localDb: { sessions: { list: async (_limit: unknown, status: string) => rows.filter(x => status === 'all' || !status || x.status === status), get: async (id: string) => rows.find(x => x.id === id) }, recentWorkdirs: { list: async () => [{ path: rows[0].projectDir, workingDir: rows[0].projectDir, lastUsedAt: Date.now() }] }, projectAliases: { list: empty, onChanged: sub }, messages: { onChanged: sub }, sessionsPush: { onChanged: sub, onCreated: sub, onPatched: sub, onDeleted: sub }, bots: { list: empty, onChanged: sub } },
      maker: { onBotWorkbenchChanged: sub, onSessionEvent: sub, listBots: empty, getRunningSessionIds: empty },
      deviceLink: { getState: async () => ({ enabled: false, devices: [], connected: false }), listDevices: async () => ({ devices: [] }), onStateChanged: sub, onPresenceChanged: sub },
      binding: { onChanged: sub, getState: async () => ({}) },
      worktreeListAll: empty, onWorktreeChanged: sub, worktreeListProvisioning: empty, onWorktreeProvisioningChanged: sub, onWorktreeCreateProgress: sub,
      agentIsland: { onChanged: sub, getState: async () => ({ activities: [] }) },
      logToMain: noop,
    };
  },
  render: () => (
    <WorktreeProvider>
      <ConversationSearchProvider>
        <SessionNotificationProvider>
          <AppFrame sidebar={<CCAgentSidebarUpper />} sidebarWidth={400}>
            <div>Sidebar section collapse synthetic fixture</div>
          </AppFrame>
        </SessionNotificationProvider>
      </ConversationSearchProvider>
    </WorktreeProvider>
  ),
});
