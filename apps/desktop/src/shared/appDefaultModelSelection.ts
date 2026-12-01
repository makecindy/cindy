import type { CompanionModelRoute } from '@cindy/maker-shared/model-route';
import type { DataOwnerPushStamp } from './dataOwnerPush.js';

/** Host-only write-through request; existing remote preference payloads remain unchanged. */
export interface AppDefaultModelSelection {
  requestId: string;
  route: CompanionModelRoute;
  expectedRoute: CompanionModelRoute | null;
  /** Display name of the remote computer or share when route.agentDeviceId is set. */
  deviceName?: string | null;
  ownerStamp: DataOwnerPushStamp;
  expiresAt: number;
}

export function sameModelRoute(a: CompanionModelRoute | null | undefined, b: CompanionModelRoute | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.harness === b.harness && a.providerId === b.providerId && a.model === b.model
    && a.effort === b.effort && a.fastMode === b.fastMode && (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null);
}
