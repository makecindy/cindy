import { ipcMain } from 'electron';
import { supportsSubscriptionFastPolicy } from '@cindy/model-providers';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { refreshSubscriptionPool } from '../subscription-accounts/runtime.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import {
  PROVIDER_GROUP_IPC,
  parseProviderGroupRemoteView,
  type ProviderGroupReshareSummary,
} from '../../shared/providerGroup.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { broadcast, getSelfDeviceId, remoteBackgroundInvoke, remoteInvoke } from '../device-link/index.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { captureProviderShareGroupRecovery } from '../device-link/providerShareGuest.js';
import { createLogger } from '../logger.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { pruneProviderGroupBindings } from './bindings.desktop.js';
import {
  getProviderGroupDirectory,
  getProviderGroupRemoteClient,
  getProviderGroupRouter,
  readProviderGroupOfSession,
  readProviderGroupRebalanceSuggestion,
  recordProviderGroupRebalanceDecision,
  setProviderGroupRebalancePreference,
} from './runtime.js';
import { listProviderGroups, readProviderGroup, writeProviderGroup } from './store.js';
import { invokeProviderManagement } from './managementClient.js';
import { recoverProviderGroupViewShares } from './remoteClient.js';
import { captureProviderManagementScope } from './managementScope.js';
import { groupFastPolicyPending, syncGroupFastPolicy } from './fastPolicyRuntime.js';
import { notifyProviderShareCatalogChanged } from '../device-link/dispatch.desktop.js';
import { localOpenAiKeyChecks, openAiGroupAccountResult, setOpenAiGroupAccountChangedListener, testOpenAiGroupApiAccount } from './localOpenAiAccounts.js';
import { mergeOpenAiPoolConnections, migrateLegacyOpenAiPool } from '../subscription-accounts/openAiPoolMerge.js';
import { executeProviderGroupCommand, markMembersUnreachableHere, parseProviderGroupCommand, type ProviderGroupCommandDeps } from './ipcCore.js';

export {
  executeProviderGroupCommand,
  markMembersUnreachableHere,
  parseProviderGroupCommand,
  PROVIDER_GROUP_REACHABILITY_CHECK_TIMEOUT_MS,
  type ProviderGroupCommandDeps,
} from './ipcCore.js';

const log = createLogger('provider-group');

export interface ProviderGroupIpcReshare {
  summary(providerId: string, agentDeviceId: string): ProviderGroupReshareSummary | null;
  refreshIfStale(): void;
  kick(reason: string): void;
}

export function createProviderGroupCommandDeps(
  options: { reshare?: ProviderGroupIpcReshare; onGroupChanged?: (providerId: string) => void; assertCaller?: () => void } = {},
): ProviderGroupCommandDeps {
  const reshare = options.reshare;
  return {
    listLocalAccounts: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false }),
    probeAccount: (id, agent) => testOpenAiGroupApiAccount(id, undefined, agent),
    refreshAccountQuota: refreshSubscriptionPool,
    accountResult: openAiGroupAccountResult,
    mergeLocalAccounts: mergeOpenAiPoolConnections,
    migrateLocalAccounts: migrateLegacyOpenAiPool,
    syncFastPolicy: syncGroupFastPolicy,
    fastPolicyPending: groupFastPolicyPending,
    router: getProviderGroupRouter(),
    directory: getProviderGroupDirectory(),
    readGroup: readProviderGroup,
    writeGroup: (providerId, config, expected) => writeProviderGroup(providerId, config, expected, options.assertCaller),
    pruneBindings: pruneProviderGroupBindings,
    ownerKey: activeOwnerScopeKey,
    remoteView: (deviceId, providerId, display) => getProviderGroupRemoteClient().view(deviceId, providerId, { includeGuestSupport: true, display }),
    localDeviceId: getSelfDeviceId,
    listGroups: listProviderGroups,
    sessionGroup: readProviderGroupOfSession,
    rebalanceSuggestion: readProviderGroupRebalanceSuggestion,
    rebalanceDecision: recordProviderGroupRebalanceDecision,
    rebalancePreference: setProviderGroupRebalancePreference,
    changed: (providerId) => {
      reshare?.kick('group');
      options.onGroupChanged?.(providerId);
      if (supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(provider => provider.id === providerId))) {
        notifyProviderShareCatalogChanged(providerId);
      }
      try {
        broadcast(PROVIDER_GROUP_IPC.CHANGED, { providerId });
        if (supportsSubscriptionFastPolicy(getActiveCatalog().providers.find(provider => provider.id === providerId))) {
          broadcast(MAKER_PUSH.PROVIDER_CHANGED, {});
        }
        tapWindowBroadcast(PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: true });
      } catch (error) {
        log.warn('provider group broadcast failed', { error: String(error) });
      }
    },
    ...(reshare ? { reshare } : {}),
  };
}

export function registerProviderGroupIpc(options: { reshare?: ProviderGroupIpcReshare } = {}): void {
  const deps = createProviderGroupCommandDeps(options);
  setOpenAiGroupAccountChangedListener(providerId => {
    broadcast(PROVIDER_GROUP_IPC.CHANGED, { providerId });
    tapWindowBroadcast(PROVIDER_GROUP_IPC.CHANGED, {});
  });

  ipcMain.handle(PROVIDER_GROUP_IPC.COMMAND, async (event, raw: unknown) => {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Provider groups are local only');
    assertTrustedAppRendererEvent(event);
    const command = parseProviderGroupCommand(raw);
    if (command.action === 'list' && command.includeKeyChecks) {
      return { groups: deps.listGroups(), keyChecks: localOpenAiKeyChecks() };
    }
    if (command.action === 'remote-manage') {
      const assertOwner = captureProviderManagementScope(deps.ownerKey);
      const recoverShares = captureProviderShareGroupRecovery();
      const result = await invokeProviderManagement(remoteInvoke, command.deviceId, command.request, remoteBackgroundInvoke);
      assertOwner();
      if (command.request.action !== 'manage-group' || command.request.command.action === 'candidates') return result;
      const remoteView = parseProviderGroupRemoteView(result, command.request.command.providerId);
      recoverProviderGroupViewShares(remoteView, recoverShares);
      const view = await markMembersUnreachableHere(
        remoteView,
        deps.directory,
        deps.localDeviceId(),
      );
      assertOwner();
      return view;
    }
    return executeProviderGroupCommand(deps, command);
  });
}
