import { isScopedPeer, type OrcaWorkerDelivery } from '@cindy/device-link';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.js';
import { hasSendToSessionLock, withSendToSessionLock } from './sendToSessionLock.js';
import { attemptHandoffSteer, type HandoffSteerLiveSession } from './sessionHandoffCore.js';

type Controller = { controllerDeviceId: string; sharedTask?: unknown } | null;

export function stampRemoteWorkerAssignment(
  queued: AgentInputQueuedMessage, parsed: AgentInputQueuedMessage, caller: Controller, storedLead: unknown,
): AgentInputQueuedMessage {
  if (!caller || caller.sharedTask || parsed.origin?.kind !== 'orca') return queued;
  const lead = parseOrcaRemoteLead(storedLead);
  if (!lead || lead.releasedAt !== undefined || lead.leadDeviceId !== caller.controllerDeviceId) return queued;
  return {
    ...queued,
    sourceDevice: undefined,
    origin: {
      kind: 'orca',
      senderSessionId: `${lead.leadDeviceId}::${lead.leadSessionId}`,
      senderLabel: 'Lead',
      ...(parsed.origin.senderMessageClientId ? { senderMessageClientId: parsed.origin.senderMessageClientId } : {}),
      displayText: typeof parsed.origin.displayText === 'string' ? parsed.origin.displayText : queued.text,
    },
  };
}

export function restorableRemoteWorkerInput(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  if (item.createOpts.agentKind !== 'acp') return item;
  return { ...item, createOpts: { ...item.createOpts, agentKind: 'claude-code' } };
}

export function remoteWorkerSteerLead(options: unknown): string | undefined {
  if (!options || typeof options !== 'object' || !('orcaWorkerSteer' in options)) return;
  const request = options.orcaWorkerSteer;
  if (!request || typeof request !== 'object' || !('leadSessionId' in request)
    || typeof request.leadSessionId !== 'string' || !request.leadSessionId || request.leadSessionId.length > 128) {
    throwIpcError('INVALID_PARAMS', 'Invalid Worker steering request');
  }
  return request.leadSessionId;
}

export async function deliverRemoteWorkerSteer(params: {
  sessionId: string;
  leadSessionId: string;
  signal: AbortSignal;
  item: AgentInputQueuedMessage;
  caller: Controller;
  readSession: () => Promise<{ status: string; orcaRemoteLead?: unknown } | null>;
  assertCurrent: () => void;
  getLiveSession: () => HandoffSteerLiveSession | null | undefined;
  coordinator: Pick<AgentInputCoordinator, 'steerControlInput' | 'hasKnownClientId' | 'hasQueuedItemWhere'>;
  deferredUntilIdle?: boolean;
  enqueue: () => void;
}): Promise<OrcaWorkerDelivery | undefined> {
  const { sessionId, leadSessionId, caller, item, coordinator } = params;
  const { clientId } = item;
  if (!caller || caller.sharedTask || isScopedPeer(caller.controllerDeviceId) || !item.durableDelivery
    || item.origin?.kind !== 'orca' || item.origin.senderSessionId !== `${caller.controllerDeviceId}::${leadSessionId}`) {
    throwIpcError('PERMISSION_DENIED', 'Only the current Lead can steer this Worker');
  }
  if (item.files?.length) throwIpcError('UNSUPPORTED_CAPABILITY', 'Worker steering requires text input');
  const busy = hasSendToSessionLock(sessionId);
  return withSendToSessionLock(sessionId, async () => {
    const row = await params.readSession();
    params.assertCurrent();
    const lead = parseOrcaRemoteLead(row?.orcaRemoteLead);
    if (row?.status !== 'active' || !lead || lead.releasedAt !== undefined
      || lead.leadDeviceId !== caller.controllerDeviceId || lead.leadSessionId !== leadSessionId) {
      throwIpcError('PERMISSION_DENIED', 'Worker assignment changed before delivery');
    }
    if (coordinator.hasKnownClientId(sessionId, clientId)) return;
    const held = new Error('Worker queue is held');
    const outcome = await attemptHandoffSteer({
      delivery: 'steer',
      deferredUntilIdle: busy || params.deferredUntilIdle,
      getLiveSession: params.getLiveSession,
      buildItem: async () => item,
      beforeSteer: async () => {
        params.assertCurrent();
        if (coordinator.hasQueuedItemWhere(sessionId, pending => pending.held === true)) throw held;
      },
      steerControlInput: (input, expected) => coordinator.steerControlInput(sessionId, { item: input }, expected),
    }).catch(error => {
      if (error !== held) throw error;
      return { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' } as const;
    });
    if (outcome.kind === 'rejected') throwIpcError('PERMISSION_DENIED', outcome.message);
    if (outcome.kind === 'steered') return { clientId, mode: 'steered' };
    if (outcome.kind === 'fallback') {
      params.assertCurrent();
      if (coordinator.hasKnownClientId(sessionId, clientId)) return;
      params.enqueue();
    }
    return { clientId, mode: 'queued', steerFallbackReason: outcome.steerFallbackReason ?? 'INPUT_BOUNDARY_BUSY' };
  }, undefined, params.signal);
}
