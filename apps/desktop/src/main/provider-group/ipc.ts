/**
 * 本机窗口的组命令入口；同账号远程管理由专用命令转交组所在电脑。业务体在 ipcCore.ts，
 * 这里只接 Electron 的 ipcMain、设备互联与桌面运行期单例。
 */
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

/**
 * 转分享(provider-sharing.md §4.3)由 bootstrap 接上(reshareRuntime.ts)：组里的电脑变了就重新报分享的人，
 * 设置页显示分享来的电脑对每个人的同意情况。
 */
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
      // 组里的电脑变了：重新报转分享(加进来的分享来的电脑要请其拥有者同意，移出的不再列着)。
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
        // A group edit changes the provider list summary. Older controllers use
        // the generic refresh signal; controls that know the group signal get it once.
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
    // Display-only supplement for the trusted local window, never for remote management.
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
      // 管理读取与保存后的组视图也按查看端直连能力投影，不能把组所在电脑看到的可用误当成本机可达。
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
