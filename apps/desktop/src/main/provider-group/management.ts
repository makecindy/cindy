import { runDesktopProviderWork } from './writeBarrierCore.js';
import { withDesktopSubscriptionWriter } from '../subscription-accounts/quotaWriterCore.js';
import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';
import type { ProviderManagementReply, ProviderManagementRequest } from '../../shared/providerManagement.js';
import type { ProviderGroupManagementCommand, ProviderShareManagementCommand } from '../../shared/providerManagement.js';
import { isProviderManagementRequest } from '../../shared/providerManagement.js';
import { executeProviderShareManagementCommand, parseProviderShareCommand } from '../device-link/providerShareRuntime.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createProviderGroupCommandDeps, executeProviderGroupCommand, parseProviderGroupCommand } from './ipc.js';
import { captureProviderManagementScope } from './managementScope.js';
import { publicProviderGroupConfig, type ProviderGroupView } from '../../shared/providerGroup.js';
import { runReportedRemoteChange } from '../instance-runtime/maintenance.js';

const GROUP_READS = new Set<ProviderGroupManagementCommand['action']>(['get', 'candidates']);
const SHARE_READS = new Set<ProviderShareManagementCommand['action']>([
  'owned', 'shared-provider-ids', 'own-usage', 'usage-history', 'get-run-limits', 'get-visibility',
  'quota-account', 'get-model-access', 'get-member-token-limit', 'get-fast-policy',
]);

export function parseProviderManagementRequest(raw: unknown): ProviderManagementRequest {
  if (!isProviderManagementRequest(raw)) throwIpcError('INVALID_PARAMS', 'Invalid provider management request');
  if (raw.action === 'manage-group') {
    const command = parseProviderGroupCommand(raw.command);
    if ('providerId' in command && isPluginGroupProviderId(command.providerId)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engine groups are local computer groups');
    }
    if (command.action === 'save' || command.action === 'delete') {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Update the managing computer to save provider groups with conflict checks');
    }
    if (!['get', 'candidates', 'save-if-current', 'delete-if-current'].includes(command.action)) {
      throwIpcError('PERMISSION_DENIED', 'This group operation is not available through management');
    }
    return { action: 'manage-group', command: command as ProviderGroupManagementCommand };
  }
  const command = parseProviderShareCommand(raw.command);
  if (!['owned', 'shared-provider-ids', 'own-usage', 'usage-history', 'create-link', 'revoke-link', 'approve', 'reject', 'set-member', 'set-member-note', 'reshare-decide', 'get-run-limits', 'set-run-limits', 'reset-run-limits', 'get-visibility', 'set-visibility', 'quota-account', 'get-model-access', 'set-model-access', 'get-member-token-limit', 'set-member-token-limit', 'get-owner-token-limit', 'set-owner-token-limit', 'get-fast-policy', 'set-fast-policy'].includes(command.action)) {
    throwIpcError('PERMISSION_DENIED', 'Only owner operations are available through management');
  }
  return { action: 'manage-share', command: command as ProviderShareManagementCommand };
}

export async function handleProviderManagementRequest(
  raw: unknown,
  options: { onGroupChanged?: (providerId: string) => void; assertCaller?: () => void } = {},
): Promise<ProviderManagementReply> {
  const assertOwner = captureProviderManagementScope();
  const assertCurrent = () => { assertOwner(); options.assertCaller?.(); };
  const request = parseProviderManagementRequest(raw);
  const execute = async (): Promise<unknown> => {
    assertCurrent();
    return request.action === 'manage-group'
      ? executeProviderGroupCommand(createProviderGroupCommandDeps(options), request.command)
      : executeProviderShareManagementCommand(request.command, assertCurrent);
  };
  const reads = request.action === 'manage-group'
    ? GROUP_READS.has(request.command.action)
    : SHARE_READS.has(request.command.action);
  const result = await runDesktopProviderWork(() => reads ? execute() : runReportedRemoteChange(() =>
    request.action === 'manage-group' ? withDesktopSubscriptionWriter(execute) : execute()));
  assertCurrent();
  if (request.action === 'manage-group' && request.command.action !== 'candidates') {
    const view = result as ProviderGroupView;
    return { result: { ...view, config: view.config ? publicProviderGroupConfig(view.config) : null }, respondedAt: Date.now() };
  }
  return { result, respondedAt: Date.now() };
}
