import type { RemoteSessionHandoffResult } from '../mcp-integrations/sessionHandoffRemote.js';
import { PluginFollowUpLookupError } from './pluginFollowUpLookupError.js';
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
  let followUp;
  try {
    followUp = await withSendToSessionLock(origin.senderSessionId, () => {
      assertAccess();
      return deps.open(origin.senderSessionId, params.targetSessionId, clientId);
    });
  } catch (error) {
    if (error instanceof PluginFollowUpLookupError) throw error;
    return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Could not confirm the follow-up receipt. Inspect the existing turn.' };
  }
  if (!followUp) {
    assertAccess();
    return deps.send(params);
  }
  // The stored run survives a restart, but the original queue item's authorization does not.
  // Its presence proves neither dispatch nor safe re-admission, even with a fresh sender receipt check.
  if (followUp.previousDelivery) {
    assertAccess();
    return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Task action was previously recorded; inspect the existing turn before retrying.' };
  }
  let enqueueStarted = false;
  let result: SessionHandoffSendResult;
  try {
    assertAccess();
    const name = deps.name(followUp.pluginId);
    result = await deps.send({
      ...params,
      clientId: followUp.clientId,
      forceQueue: true,
      assertDispatchCurrent: () => {
        assertAccess();
        enqueueStarted = true;
      },
      origin: { ...origin, pluginReply: { pluginId: followUp.pluginId, ...(name ? { name } : {}),
        ...(followUp.relay ? { relay: followUp.relay } : {}) } },
    });
  } catch {
    result = enqueueStarted
      ? { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Queue admission could not be confirmed; inspect the existing turn.' }
      : { ok: false, errorCode: 'HOST_NOT_READY', message: 'The follow-up could not be prepared. No input was queued.' };
  }
  if (!result.ok && result.errorCode !== 'DELIVERY_UNKNOWN') await deps.abandon(followUp.runId);
  return result;
}
