/**
 * Admission of a client-mode `local-db:bots:read-state:changed` push.
 *
 * The Host stamps its pushes with the Host process's account generation. That is the authority a
 * window connected to this Host must be filtered by, so the stamp is compared against the delegated
 * Host auth state (`authManager.getAuthState()`), never against this Desktop process's own app-session
 * generation: `receiveHostAuthState` commits a fresh local generation when the Host auth projection
 * lands, so a same-account push would otherwise be dropped as "stale".
 *
 * A window in client mode mirrors the Host auth projection, so its renderer generation is the Host
 * generation. Delivery keeps the verified Host stamp; the local app-session counter (`commitVolatileAppSession`)
 * is a separate generation and plays no part in this filter.
 */
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

export interface BotReadStateHostPushInput {
  /** Third argument of the Host event bridge's `plugin_push`. */
  readonly incoming: unknown;
  /** Host-authoritative account stamp (`projectWindowOwnerStamp` in client mode). */
  readonly hostOwner: { readonly dataOwnerId: string | null; readonly ownerGeneration: number };
  /** An account transition is in flight; no push may cross it. */
  readonly boundaryPending: boolean;
}

export interface BotReadStateHostPushDecision {
  readonly forward: boolean;
  /** Verified Host stamp, which is also the client-mode renderer generation. */
  readonly stamp?: DataOwnerPushStamp;
}

/** Fails closed on a missing/old Host stamp and delivers with the verified Host stamp. */
export function acceptBotReadStateHostPush(input: BotReadStateHostPushInput): BotReadStateHostPushDecision {
  if (input.boundaryPending || input.hostOwner.dataOwnerId === null) return { forward: false };
  const incoming = input.incoming as Partial<DataOwnerPushStamp> | null | undefined;
  if (!incoming || typeof incoming !== 'object'
    || incoming.dataOwnerId !== input.hostOwner.dataOwnerId
    || incoming.ownerGeneration !== input.hostOwner.ownerGeneration) {
    return { forward: false };
  }
  return { forward: true, stamp: { dataOwnerId: input.hostOwner.dataOwnerId, ownerGeneration: input.hostOwner.ownerGeneration } };
}
