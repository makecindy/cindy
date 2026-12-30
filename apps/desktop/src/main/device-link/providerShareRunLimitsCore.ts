import type { ProviderShareCommand } from '../../shared/providerShare.js';
import {
  isRemoteAgentLimitsPatch,
  type RemoteAgentLimits,
  type RemoteAgentLimitsView,
  type RemoteAgentLimitUsage,
} from '../../shared/remoteAgentLimits.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const PROVIDER_SHARE_RUN_LIMIT_ACTIONS = ['get-run-limits', 'set-run-limits', 'reset-run-limits'] as const;

type RunLimitAction = typeof PROVIDER_SHARE_RUN_LIMIT_ACTIONS[number];
export type ProviderShareRunLimitsCommand = Extract<ProviderShareCommand, { action: RunLimitAction }>;

export interface ProviderShareRunLimitsPorts {
  read(): Omit<RemoteAgentLimitsView, 'usage'>;
  save(value: Partial<RemoteAgentLimits> | null, assertWritable: () => void): Promise<void>;
  usage(): RemoteAgentLimitUsage;
}

export function isProviderShareRunLimitsAction(value: unknown): value is RunLimitAction {
  return (PROVIDER_SHARE_RUN_LIMIT_ACTIONS as readonly unknown[]).includes(value);
}

export function parseProviderShareRunLimitsCommand(value: Readonly<Record<string, unknown>>): ProviderShareRunLimitsCommand {
  switch (value.action) {
    case 'get-run-limits':
    case 'reset-run-limits':
      return { action: value.action };
    case 'set-run-limits':
      if (!isRemoteAgentLimitsPatch(value.limits)) throwIpcError('INVALID_PARAMS', 'Invalid remote task limits');
      return { action: 'set-run-limits', limits: { ...value.limits } };
    default:
      return throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

export async function executeProviderShareRunLimitsCommand(
  command: ProviderShareRunLimitsCommand,
  ports: ProviderShareRunLimitsPorts,
  assertCurrent: () => void,
): Promise<RemoteAgentLimitsView> {
  if (command.action !== 'get-run-limits') {
    await ports.save(command.action === 'reset-run-limits' ? null : command.limits, assertCurrent);
    assertCurrent();
  }
  return { ...ports.read(), usage: ports.usage() };
}
