import { parseProviderSharePeer } from '@cindy/device-link';
import type { ProviderShareCommand } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { requiredText } from './providerShareManagementRuntimeCore.js';
import type { ProviderShareResharePeer, ProviderShareReshareRecord } from './providerShareReshareStore.js';

export type ProviderShareReshareDecideCommand = Extract<ProviderShareCommand, { action: 'reshare-decide' }>;

export interface ProviderShareReshareDecision {
  record: ProviderShareReshareRecord;
  previous: ProviderShareReshareRecord['state'];
}

export interface ProviderShareReshareDecidePorts {
  decide(id: string, decision: 'approve' | 'reject', now: number, assertCurrent: () => void): Promise<ProviderShareReshareDecision | null>;
  abort(records: readonly ProviderShareReshareRecord[]): void;
  changed(): void;
  now(): number;
}

export function parseProviderShareReshareDecideCommand(value: Readonly<Record<string, unknown>>): ProviderShareReshareDecideCommand {
  if (value.action !== 'reshare-decide') throwIpcError('INVALID_PARAMS', 'Unknown command');
  const decision = value.decision;
  if (decision !== 'approve' && decision !== 'reject') throwIpcError('INVALID_PARAMS', 'Invalid decision');
  return { action: 'reshare-decide', id: requiredText(value.id, 'id', 64), decision };
}

export function providerShareReshareControllerMatcher(record: ProviderShareResharePeer): (controller: string) => boolean {
  return (controller) => {
    const peer = parseProviderSharePeer(controller);
    return peer?.role === 'guest' && peer.shareId === record.shareId && peer.memberId === record.memberId
      && peer.deviceId === record.deviceId;
  };
}

export async function executeProviderShareReshareDecideCommand(
  command: ProviderShareReshareDecideCommand,
  ports: ProviderShareReshareDecidePorts,
  assertCurrent: () => void,
): Promise<{ ok: true }> {
  const decided = await ports.decide(command.id, command.decision, ports.now(), assertCurrent);
  assertCurrent();
  if (!decided) throwIpcError('NOT_FOUND', 'This request is no longer pending');
  if (decided.previous === 'approved' && decided.record.state !== 'approved') ports.abort([decided.record]);
  ports.changed();
  return { ok: true };
}
