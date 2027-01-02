import { mountPage, AppFrame, ctx } from '../../ui-page/harness';
import { CCAgentSidebarUpper } from '../../../src/renderer/features/cc-agent/CCAgentSidebarUpper';
import { SessionNotificationProvider } from '../../../src/renderer/features/cc-agent/SessionNotificationProvider';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ConversationSearchProvider } from '../../../src/renderer/features/cc-agent/sidebar/conversationSearchContext';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';

const userId = 'issue16627-fixture';
const model = { id: 'fixture-codex', name: 'Demo Codex', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' };
const provider: ProviderView = {
  ...BUNDLED_CATALOG.providers.find(entry => entry.id === 'openai')!,
  connected: true, agents: ['codex'], access: { kind: 'subscription' }, models: { codex: [model] },
};
const snapshot = { dataOwnerId: userId, ownerGeneration: 1, pinnedOrderIsAuthoritative: true, pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
const base = {
  userId, workingDir: null, projectDir: null, workspaceKind: 'dialogue', model: 'demo', effort: 'high',
  permissionMode: 'auto', status: 'active', userSendAt: '2026-12-08T10:00:00.000Z', source: 'desktop',
  createdAt: '2026-12-08T10:00:00.000Z', updatedAt: '2026-12-08T10:00:00.000Z', _count: { messages: 1 },
};
const rows = [
  { ...base, id: 'docs', title: '整理产品文档', agentKind: 'pi' },
  { ...base, id: 'review', title: '审查本周改动', agentKind: 'cc' },
  { ...base, id: 'spec', title: '梳理测试用例', agentKind: 'codex', permissionMode: ctx.case === 'combined' ? 'auto' : 'ask' },
];
if (ctx.case === 'combined') rows.unshift(...rows.splice(1, 1));
const noop = () => {};
const sub = () => noop;
const empty = async () => [];
const read = (id: string) => rows.find(row => row.id === id);
void mountPage({ route: '/cc-agent', host: () => {
  setDataOwnerGeneration(userId, 1);
  commitProvidersSnapshot(beginProvidersRefresh(), {
    dataOwnerId: userId, ownerGeneration: 1, providers: [provider], providerOrder: ['openai'],
  });
  return {
    authHasPersistedSessionHintSync: () => false, appearanceSettings: undefined,
    setApplicationMenuLocale: async () => {}, setUpdateRelaunchTheme: async () => {},
    sidebarSettings: { loadSnapshot: () => snapshot, claimLegacyRendererOwner: () => ({ ...snapshot, claimed: true, canInitialize: true, pinnedLegacyConsumed: true }), onPinnedOrderChanged: sub, onHiddenProjectKeysChanged: sub, onHiddenMainViewGhostIdsChanged: sub },
    localDb: {
      sessions: { list: async () => structuredClone(rows), get: async (id: string) => structuredClone(read(id)) },
      recentWorkdirs: { list: empty }, projectAliases: { list: empty, onChanged: sub },
      messages: { onChanged: sub }, sessionsPush: { onChanged: sub, onCreated: sub, onPatched: sub, onDeleted: sub },
      bots: { list: empty, onChanged: sub },
    },
    maker: {
      onBotWorkbenchChanged: sub, onSessionEvent: sub, listBots: empty, getRunningSessionIds: empty,
      listAvailableAgents: async () => ['claude-code', 'codex', 'pi'],
      listPluginEngines: empty, onProvidersChanged: sub, onPluginEnginesChanged: sub,
      getCapabilities: async (agent: string) => ({
        availableModels: agent === 'codex' ? [{ ...model, displayName: model.name }] : [],
        hasFastMode: false, effortLevels: [],
        permissionModes: ['ask', 'auto', 'bypassPermissions', ...(agent === 'claude-code' ? ['acceptEdits'] : [])]
          .map(id => ({ id, displayName: id, description: id })),
      }),
      getSessionAgentSwitchIntent: async () => null,
      switchSessionAgent: async (id: string, agent: string, modelId: string, providerId: string) => {
        const row = read(id);
        if (!row || agent !== 'codex' || modelId !== model.id) throw new Error('unavailable');
        if (row.agentKind !== agent) return { switched: false, deferred: true };
        Object.assign(row, { model: modelId, providerId });
        return { switched: false };
      },
      setPermissionMode: async (id: string, mode: string, expected: { permissionMode: string }) => {
        const row = read(id);
        if (!row || row.permissionMode !== expected.permissionMode) throw new Error('unavailable');
        row.permissionMode = mode;
        if (id === 'review') throw new Error('confirmation unavailable');
      },
    },
    deviceLink: { getState: async () => ({ enabled: false, devices: [], connected: false }), listDevices: empty, onStateChanged: sub },
    binding: { onChanged: sub, getState: async () => ({}), resolveSession: async () => ({ attached: false }) },
    worktreeListAll: empty, onWorktreeChanged: sub, worktreeListProvisioning: empty, onWorktreeProvisioningChanged: sub, onWorktreeCreateProgress: sub,
    agentIsland: { onChanged: sub, getState: async () => ({ activities: [] }) }, logToMain: noop,
  };
}, render: () => <WorktreeProvider><ConversationSearchProvider>
  <SessionNotificationProvider>
    <AppFrame sidebar={<CCAgentSidebarUpper />} sidebarWidth={320}><div /></AppFrame>
  </SessionNotificationProvider>
</ConversationSearchProvider></WorktreeProvider> });
