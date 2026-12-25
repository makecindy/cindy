import type { SubagentRunsChangedPayload } from '@cindy/maker-shared/subagent-workspace';

import {
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

export function isCurrentSubagentReadOwner(owner: DataOwnerGeneration): boolean {
  return isDataOwnerGenerationCurrent(owner);
}

export function subagentReadScopeKey(
  owner: DataOwnerGeneration,
  sessionId: string,
  deviceLinkDeviceId: string | null | undefined,
  remoteHostId: string | null,
): string {
  return JSON.stringify([
    owner.dataOwnerId,
    owner.generation,
    sessionId,
    deviceLinkDeviceId === undefined ? ['unresolved'] : ['resolved', deviceLinkDeviceId],
    remoteHostId,
  ]);
}

export function isCurrentSubagentRunsChange(
  payload: SubagentRunsChangedPayload,
  ownerStamp: unknown,
  sessionId: string,
): boolean {
  return payload.sessionId === sessionId && isDataOwnerPushCurrent(ownerStamp);
}
