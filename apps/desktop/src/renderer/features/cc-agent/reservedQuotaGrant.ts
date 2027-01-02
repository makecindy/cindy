import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { isReserveGrantReceipt, SUBSCRIPTION_ACCOUNTS_CHANNEL, type ReserveGrantRequest } from '../../../shared/subscriptionAccounts';

interface TaskLocation {
  remoteDeviceId?: string | null;
  agentDeviceId?: string | null;
}

export function canUseReservedQuota({ remoteDeviceId, agentDeviceId }: TaskLocation): boolean {
  return !agentDeviceId || (!remoteDeviceId && !isProviderShareAgentDeviceId(agentDeviceId));
}

export async function grantReservedQuota(taskId: string, { remoteDeviceId, agentDeviceId }: TaskLocation): Promise<void> {
  const request: ReserveGrantRequest = { action: 'use-reserve', taskId };
  const receipts = await Promise.all([
    remoteDeviceId
      ? window.electronAPI.deviceLink.invoke(remoteDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [request])
      : window.electronAPI.subscriptionAccounts.useReserve(request),
    ...(agentDeviceId ? [window.electronAPI.deviceLink.invoke(agentDeviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [request])] : []),
  ]);
  if (!receipts.every(isReserveGrantReceipt)) throw new Error('Reserved quota was not released');
}
