import type { RemoteSessionHandoffResult } from '../mcp-integrations/sessionHandoffRemote.js';
import type { PluginTaskFollowUp } from './pluginTaskService.js';
import type { SessionHandoffSendParams, SessionHandoffSendResult } from './sessionHandoffCore.js';
import { withSendToSessionLock } from './sendToSessionLock.js';

/** A fast child can call back before its create acknowledgement arrives. Fence that child's
 * lookup, not the opener's input queue, until its creation outcome and opt-in link are recorded. */
export function withRemotePluginTaskCreation(
  child: string,
  noteOpened: ((qualifiedChild: string) => Promise<void>) | undefined,
  create: () => Promise<RemoteSessionHandoffResult>,
): Promise<RemoteSessionHandoffResult> {
  if (!noteOpened) return create();
  return withSendToSessionLock(child, async () => {
    const result = await create();
    // The UUID is host-generated and never reused. Keep possible delivery pending on a lost
    // acknowledgement; only an authenticated return from that exact device/task can use it.
    if (result.ok || result.errorCode === 'CREATED_NOT_DELIVERED' || result.errorCode === 'DELIVERY_UNKNOWN') {
      await noteOpened(child);
    }
    return result;
  });
}

export async function deliverRemotePluginTaskReturn(
  params: SessionHandoffSendParams,
  assertAccess: () => void,
  deps: {
    send(input: SessionHandoffSendParams): Promise<SessionHandoffSendResult>;
    open(sender: string, target: string, deliveryId: string): Promise<PluginTaskFollowUp | undefined>;
    name(pluginId: string): string | undefined;
    abandon(runId: string): Promise<void>;
  },
): Promise<SessionHandoffSendResult> {
  const { origin, clientId } = params;
  if (origin?.kind !== 'session' || !clientId) return deps.send(params);
  const followUp = await withSendToSessionLock(origin.senderSessionId, () => {
    assertAccess();
    return deps.open(origin.senderSessionId, params.targetSessionId, clientId);
  });
  assertAccess();
  if (!followUp) return deps.send(params);
  if (followUp.alreadyConsumed) {
    return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Task action already consumed; inspect the existing turn.' };
  }
  const name = deps.name(followUp.pluginId);
  const result = await deps.send({
    ...params,
    clientId: followUp.clientId,
    origin: { ...origin, pluginReply: { pluginId: followUp.pluginId, ...(name ? { name } : {}),
      ...(followUp.relay ? { relay: followUp.relay } : {}) } },
  });
  // Uncertain transport/queue outcomes can still settle via the normal accept/discard lifecycle.
  if (!result.ok && result.errorCode !== 'DELIVERY_UNKNOWN') {
    assertAccess();
    await deps.abandon(followUp.runId);
  }
  return result;
}
