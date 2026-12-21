import type { ProviderManagementRequest } from '../../shared/providerManagement.js';
import { parseProviderGroupRemoteView } from '../../shared/providerGroup.js';
import { executeProviderGroupCommand, markMembersUnreachableHere, parseProviderGroupCommand, type ProviderGroupCommandDeps } from './ipcCore.js';
import { captureProviderManagementScope } from './managementScope.js';
import { recoverProviderGroupViewShares } from './remoteClient.js';

export function createProviderGroupCommandDispatch(deps: ProviderGroupCommandDeps, ports: {
  withWriter?<T>(run: () => Promise<T>): Promise<T>;
  keyChecks(): ReturnType<typeof import('./localOpenAiAccounts.js').localOpenAiKeyChecks>;
  captureShareRecovery(): (deviceIds: readonly string[]) => Promise<void>;
  manage(deviceId: string, request: ProviderManagementRequest): Promise<unknown>;
}) {
  return async (raw: unknown) => {
    const command = parseProviderGroupCommand(raw);
    if (command.action === 'list' && command.includeKeyChecks) {
      return { groups: deps.listGroups(), keyChecks: ports.keyChecks() };
    }
    if (command.action === 'remote-manage') {
      const assertOwner = captureProviderManagementScope(deps.ownerKey);
      const recoverShares = ports.captureShareRecovery();
      const result = await ports.manage(command.deviceId, command.request);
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
    const run = () => executeProviderGroupCommand(deps, command);
    if (!ports.withWriter || ['list', 'get', 'session-group', 'rebalance-suggestion', 'remote-view', 'candidates',
      'account-list', 'account-detail'].includes(command.action)) return run();
    return ports.withWriter(run);
  };
}
