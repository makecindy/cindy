import { isProviderShareAgentDeviceId } from '../../shared/providerShare';

export type UsageAccountLocation =
  | { kind: 'task' }
  | { kind: 'local' }
  | { kind: 'device'; deviceId: string }
  | { kind: 'unreadable' };

export const TASK_USAGE_ACCOUNT: UsageAccountLocation = { kind: 'task' };

export function resolveUsageAccountLocation(input: {
  taskDeviceId: string | null | undefined;
  agentDeviceId: string | null | undefined;
  pendingAgentDeviceId?: string | null;
  providerId: string | null | undefined;
  selfDeviceId: string | null | undefined;
  sharedTaskGuest?: boolean;
  remoteHostId?: string | null;
}): UsageAccountLocation {
  if (input.remoteHostId) return TASK_USAGE_ACCOUNT;
  const agent =
    input.pendingAgentDeviceId !== undefined ? input.pendingAgentDeviceId : input.agentDeviceId;
  if (!agent || agent === input.taskDeviceId) return TASK_USAGE_ACCOUNT;
  if (!input.taskDeviceId && agent === input.selfDeviceId) return TASK_USAGE_ACCOUNT;
  if (isProviderShareAgentDeviceId(agent) || input.sharedTaskGuest || !input.providerId?.trim()) {
    return { kind: 'unreadable' };
  }
  if (agent === input.selfDeviceId) return { kind: 'local' };
  return { kind: 'device', deviceId: agent };
}
