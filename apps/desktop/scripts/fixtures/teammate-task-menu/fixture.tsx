import { useLocation } from 'react-router-dom';
import { AppFrame, forbid, mountPage } from '../../ui-page/harness';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { CCAgentSidebarUpper } from '../../../src/renderer/features/cc-agent/CCAgentSidebarUpper';
import { SessionNotificationProvider } from '../../../src/renderer/features/cc-agent/SessionNotificationProvider';
import { ConversationSearchProvider } from '../../../src/renderer/features/cc-agent/sidebar/conversationSearchContext';

const owner = { dataOwnerId: 'menu-fixture', ownerGeneration: 1 };
const snapshot = { ...owner, pinnedOrderIsAuthoritative: true, pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
const tasks = ['A', 'B'].map((label, index) => {
  const time = new Date(Date.now() - (index + 1) * 60000).toISOString();
  return {
    id: 'task-' + label, title: 'Review ' + label, userId: owner.dataOwnerId, status: 'active',
    workspaceKind: 'dialogue', agentKind: 'pi', source: 'desktop', workingDir: '/example', projectDir: null,
    createdBySession: { kind: 'session', sessionId: 'writer-chat', botId: 'writer', botName: 'Writer' },
    userSendAt: time, lastActivityAt: time, createdAt: time, updatedAt: time, _count: { messages: 1 },
  };
});
const subscribe = () => () => {};
const empty = async () => [];

function Workspace() {
  const { pathname } = useLocation();
  return (
    <button
      type="button"
      className="flex-1"
      data-workspace-route={pathname}
      onPointerDown={forbid('content.pointerdown')}
      onClick={forbid('content.click')}
    >Workspace</button>
  );
}

void mountPage({
  route: '/cc-agent',
  host: (ctx) => {
    setDataOwnerGeneration(owner.dataOwnerId, owner.ownerGeneration);
    const previews: string[] = [];
    ctx.data.previews = previews;
    return {
      authHasPersistedSessionHintSync: () => false,
      sidebarSettings: {
        loadSnapshot: () => snapshot,
        claimLegacyRendererOwner: () => ({ ...snapshot, claimed: true, canInitialize: true, pinnedLegacyConsumed: true }),
        onPinnedOrderChanged: subscribe, onHiddenProjectKeysChanged: subscribe, onHiddenMainViewGhostIdsChanged: subscribe,
      },
      localDb: {
        sessions: {
          list: async (_limit: unknown, status: string) => status === 'archived' ? [] : tasks,
          get: async (id: string) => tasks.find(task => task.id === id),
          update: forbid('localDb.sessions.update'),
        },
        sessionsPush: { onChanged: subscribe, onCreated: subscribe, onPatched: subscribe, onDeleted: subscribe },
        recentWorkdirs: { list: empty }, projectAliases: { list: empty, onChanged: subscribe },
        messages: { onChanged: subscribe }, bots: { list: empty, onChanged: subscribe },
      },
      maker: { listBots: empty, getRunningSessionIds: empty, onSessionEvent: subscribe, onBotWorkbenchChanged: subscribe, closeSession: forbid('maker.closeSession') },
      deviceLink: { getState: async () => ({ enabled: false, devices: [], connected: false }), listDevices: empty, onStateChanged: subscribe },
      binding: { getState: async () => ({}), onChanged: subscribe },
      worktreeListAll: empty, onWorktreeChanged: subscribe, worktreeListProvisioning: empty,
      onWorktreeProvisioningChanged: subscribe, onWorktreeCreateProgress: subscribe,
      worktreeRemovalPreview: async (id: string) => {
        previews.push(id);
        return { hasWorktree: false };
      },
      agentIsland: { getState: async () => ({ activities: [] }), onChanged: subscribe },
      logToMain: () => {},
    };
  },
  render: () => (
    <WorktreeProvider>
      <ConversationSearchProvider>
        <SessionNotificationProvider>
          <AppFrame header={false} sidebar={<CCAgentSidebarUpper />}>
            <Workspace />
          </AppFrame>
        </SessionNotificationProvider>
      </ConversationSearchProvider>
    </WorktreeProvider>
  ),
});
