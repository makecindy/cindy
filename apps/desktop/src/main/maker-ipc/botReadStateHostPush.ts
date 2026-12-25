import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

export interface BotReadStateHostPushInput {
  readonly incoming: unknown;
  readonly hostOwner: { readonly dataOwnerId: string | null; readonly ownerGeneration: number };
  readonly boundaryPending: boolean;
}

export interface BotReadStateHostPushDecision {
  readonly forward: boolean;
  readonly stamp?: DataOwnerPushStamp;
}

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
