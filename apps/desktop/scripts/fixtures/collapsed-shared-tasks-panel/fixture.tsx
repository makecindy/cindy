import type { ContextType } from 'react';
import { useLocation } from 'react-router-dom';
import { mountPage, AppFrame } from '../../ui-page/harness';
import { CCAgentSidebarUpper } from '../../../src/renderer/features/cc-agent/CCAgentSidebarUpper';
import { SessionNotificationProvider } from '../../../src/renderer/features/cc-agent/SessionNotificationProvider';
import { FeatureSidebarSlotProvider } from '../../../src/renderer/features/feature-context';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ConversationSearchProvider } from '../../../src/renderer/features/cc-agent/sidebar/conversationSearchContext';
import { OwnedSharedTasksContext } from '../../../src/renderer/features/device-link/ownedSharedTasks';

const owner = { dataOwnerId: 'ui-fixture', ownerGeneration: 1 };
const snapshot = { ...owner, pinnedOrderIsAuthoritative: true, pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
const noop = () => {};
const sub = () => noop;
const empty = async () => [];

function CurrentRoute() {
  return <div data-current-route={useLocation().pathname} />;
}

void mountPage({
  route: '/cc-agent/new',
  host: (ctx) => {
    const sessions = ctx.data.sessions as { id: string; status: string }[];
    setDataOwnerGeneration(owner.dataOwnerId, 1);
    return {
      authHasPersistedSessionHintSync: () => false,
      appearanceSettings: undefined,
      setApplicationMenuLocale: async () => {},
      setUpdateRelaunchTheme: async () => {},
      sidebarSettings: {
        loadSnapshot: () => snapshot,
        claimLegacyRendererOwner: () => ({ ...snapshot, claimed: true, canInitialize: true, pinnedLegacyConsumed: true }),
        onPinnedOrderChanged: sub,
        onHiddenProjectKeysChanged: sub,
        onHiddenMainViewGhostIdsChanged: sub,
      },
      localDb: {
        sessions: {
          list: async (_limit: unknown, status: string) => sessions.filter((session) => !status || status === 'all' || session.status === status),
          get: async (id: string) => sessions.find((session) => session.id === id),
        },
        recentWorkdirs: { list: empty },
        projectAliases: { list: empty, onChanged: sub },
        messages: { list: empty, onChanged: sub },
        sessionsPush: { onChanged: sub, onCreated: sub, onPatched: sub, onDeleted: sub },
        bots: { list: empty, onChanged: sub },
      },
      maker: { onBotWorkbenchChanged: sub, onSessionEvent: sub, listBots: empty, getRunningSessionIds: empty },
      deviceLink: { getState: async () => ({ enabled: false, devices: [], connected: false }), listDevices: empty, onStateChanged: sub, invoke: () => new Promise(noop) },
      binding: { onChanged: sub, getState: async () => ({}) },
      worktreeListAll: empty,
      onWorktreeChanged: sub,
      worktreeListProvisioning: empty,
      onWorktreeProvisioningChanged: sub,
      onWorktreeCreateProgress: sub,
      agentIsland: { onChanged: sub, getState: async () => ({ activities: [] }) },
      logToMain: noop,
    };
  },
  render: (ctx) => (
    <OwnedSharedTasksContext.Provider value={ctx.data.owned as ContextType<typeof OwnedSharedTasksContext>}>
      <WorktreeProvider>
        <ConversationSearchProvider>
          <SessionNotificationProvider>
            <AppFrame
              header={false}
              sidebarWidth={56}
              sidebar={
                <FeatureSidebarSlotProvider isCollapsed>
                  <CCAgentSidebarUpper />
                </FeatureSidebarSlotProvider>
              }
            >
              <CurrentRoute />
            </AppFrame>
          </SessionNotificationProvider>
        </ConversationSearchProvider>
      </WorktreeProvider>
    </OwnedSharedTasksContext.Provider>
  ),
});
