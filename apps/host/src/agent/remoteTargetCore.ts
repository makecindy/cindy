import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { remoteTargetUnavailableMessage, type HostRemoteTargetKind } from '../../../desktop/src/shared/hostRemoteTargets.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';

export const REMOTE_EXECUTION_UNSUPPORTED = 'Host does not yet support remote execution';

export interface RemoteTargetFacts {
  remoteHostId?: unknown;
  agentDeviceId?: unknown;
}

export function remoteTargetKindOf(facts: RemoteTargetFacts): HostRemoteTargetKind | null {
  if (facts.remoteHostId) return 'ssh';
  if (facts.agentDeviceId === undefined || facts.agentDeviceId === null || facts.agentDeviceId === '') return null;
  return typeof facts.agentDeviceId === 'string' && isProviderShareAgentDeviceId(facts.agentDeviceId) ? 'share' : 'device';
}

export function throwRemoteTargetUnavailable(kind: HostRemoteTargetKind, detail: string): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', remoteTargetUnavailableMessage(kind, detail));
}

export function assertCreateRemoteTargetSupported(input: unknown): void {
  if (!input || typeof input !== 'object') return;
  const facts = input as RemoteTargetFacts;
  const kind = remoteTargetKindOf(facts);
  if (!kind) return;
  throwRemoteTargetUnavailable(kind, kind === 'ssh'
    ? 'Remote SSH tasks are not yet supported in Host client mode'
    : REMOTE_EXECUTION_UNSUPPORTED);
}
