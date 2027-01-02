import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { RelayResult } from '../../../desktop/src/main/device-link/relayCommandExecutorCore.js';
import type { RelayHandoverProof } from '../../../desktop/src/main/device-link/selfHostedRelayHandoverCore.js';
import type { RelayHostServer } from '../../../desktop/src/main/device-link/selfHostedRelayHostRunnerCore.js';
import type { HostRelayHandBackResult, HostRelayTakeOverResult } from './selfHostedRelayHostCore.js';

export type HostRelayHandoverRequest =
  | { action: 'take-over'; port: number; proof: RelayHandoverProof }
  | { action: 'hand-back'; handoverId: string };

type HandBackStatus = HostRelayHandBackResult['status'];

export type HostRelayHandoverReply =
  | { status: 'running'; handoverId: string; generation: number }
  | { status: 'returned'; handoverId: string }
  | { status: Exclude<HandBackStatus, 'returned'> }
  | { status: 'not-released' | 'busy' | 'held' | 'stop-unconfirmed' }
  | { status: 'window-retired'; returned?: HostRelayHandBackReply }
  | { status: 'failed'; code?: string; returned: HostRelayHandBackReply };

export type HostRelayHandBackReply = { status: HandBackStatus; handoverId?: string };

export interface HostRelayCommandOwner {
  command(ctx: HostIpcHandlerContext, raw: unknown): Promise<RelayResult>;
  takeOver(ctx: HostIpcHandlerContext, proof: RelayHandoverProof, options: { port: number }):
    Promise<HostRelayTakeOverResult<RelayHostServer>>;
  handBack(ctx: HostIpcHandlerContext, handoverId: string): Promise<HostRelayHandBackResult>;
}

export interface HostRelayCommandPorts {
  owner(): HostRelayCommandOwner | null;
}

const ID = /^[^\s/\\]{1,256}$/;

function invalid(message: string): never {
  throwIpcError('INVALID_PARAMS', message);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID.test(value)) invalid(`Relay handover ${field} is invalid`);
  return value;
}

export function parseHostRelayHandoverRequest(raw: unknown): HostRelayHandoverRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('Relay handover request is invalid');
  const request = raw as Record<string, unknown>;
  if (request.action === 'hand-back') return { action: 'hand-back', handoverId: text(request.handoverId, 'id') };
  if (request.action !== 'take-over') invalid('Relay handover action is invalid');
  const port = request.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) invalid('Relay handover port is invalid');
  const proof = request.proof as Record<string, unknown> | null | undefined;
  if (!proof || typeof proof !== 'object' || proof.status !== 'released') invalid('Relay handover proof is invalid');
  const lockFile = proof.lockFile;
  if (typeof lockFile !== 'string' || !lockFile || lockFile.length > 4096) invalid('Relay handover proof is invalid');
  const releasedAt = proof.releasedAt;
  if (typeof releasedAt !== 'number' || !Number.isFinite(releasedAt)) invalid('Relay handover proof is invalid');
  return {
    action: 'take-over',
    port,
    proof: { status: 'released', handoverId: text(proof.handoverId, 'id'), owner: text(proof.owner, 'owner'), lockFile, releasedAt },
  };
}

export function projectHostRelayHandBack(result: HostRelayHandBackResult): HostRelayHandBackReply {
  return result.status === 'returned' ? { status: 'returned', handoverId: result.handoverId } : { status: result.status };
}

function failureCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length <= 128 ? code : undefined;
}

export function projectHostRelayTakeOver(result: HostRelayTakeOverResult<RelayHostServer>): HostRelayHandoverReply {
  switch (result.status) {
    case 'running':
      return { status: 'running', handoverId: result.lease.handoverId, generation: result.lease.generation };
    case 'window-retired':
      return result.returned ? { status: 'window-retired', returned: projectHostRelayHandBack(result.returned) } : { status: 'window-retired' };
    case 'failed': {
      const code = failureCode(result.error);
      return { status: 'failed', ...(code ? { code } : {}), returned: projectHostRelayHandBack(result.returned) };
    }
    default:
      return { status: result.status };
  }
}

export function createHostRelayCommandRoutes(ports: HostRelayCommandPorts) {
  function owner() {
    const current = ports.owner();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'The local relay owner is not running on this Host');
    return current;
  }

  return {
    command(ctx: HostIpcHandlerContext, raw: unknown): Promise<RelayResult> {
      return owner().command(ctx, raw);
    },
    async handover(ctx: HostIpcHandlerContext, raw: unknown): Promise<HostRelayHandoverReply> {
      const request = parseHostRelayHandoverRequest(raw);
      const relay = owner();
      if (request.action === 'hand-back') {
        const result = projectHostRelayHandBack(await relay.handBack(ctx, request.handoverId));
        return result.status === 'returned' ? { status: 'returned', handoverId: result.handoverId! } : { status: result.status };
      }
      return projectHostRelayTakeOver(await relay.takeOver(ctx, request.proof, { port: request.port }));
    },
  };
}

export type HostRelayCommandRoutes = ReturnType<typeof createHostRelayCommandRoutes>;
