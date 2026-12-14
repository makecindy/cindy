import type * as CindyAvatars from '@/vendor/cindy-avatars/cindy-avatars.js';
import type { CindyAvatarHub, PartnerId } from '@/vendor/cindy-avatars/cindy-avatars.js';
import { companionFrames } from './companionFrame';
import type { CompanionAvatarActivity } from './companionAvatarState';

export type CompanionPortraitSdk = typeof CindyAvatars;

interface HubLease {
  hub: CindyAvatarHub;
  holders: number;
}

const SESSION_HUB_SEPARATOR = '#session:';

let sdkLoad: Promise<CompanionPortraitSdk> | null = null;
let hubLeases: ReadonlyMap<string, HubLease> = new Map();

export function loadCompanionPortraitSdk(): Promise<CompanionPortraitSdk> {
  sdkLoad ??= import('@/vendor/cindy-avatars/cindy-avatars.js').catch((error: unknown) => {
    sdkLoad = null;
    throw error;
  });
  return sdkLoad;
}

export function portraitPartnerId(sdk: CompanionPortraitSdk, index: number): PartnerId | null {
  return sdk.PARTNER_BY_CLIENT_INDEX[index] ?? null;
}

export function companionPortraitHubKey(ownerKey: string, sessionId?: string | null): string {
  return sessionId ? `${ownerKey}${SESSION_HUB_SEPARATOR}${sessionId}` : ownerKey;
}

export function sameCompanionActivity(
  left: CompanionAvatarActivity | null | undefined,
  right: CompanionAvatarActivity | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return (
    left.phase === right.phase
    && left.workingPhase === right.workingPhase
    && left.lastActivityAtMs === right.lastActivityAtMs
    && left.gracefulStopState === right.gracefulStopState
  );
}

const ACTIVE_PORTRAIT_FPS = 20;
const IDLE_PORTRAIT_FPS = 10;

export function acquireCompanionPortraitHub(sdk: CompanionPortraitSdk, ownerKey: string): CindyAvatarHub {
  const lease = hubLeases.get(ownerKey);
  const hub = lease?.hub ?? sdk.createCindyAvatarHub({
    parallax: false,
    pauseWhenHidden: true,
    frameScheduler: companionFrames,
    pauseIdleWhenUnfocused: true,
    fps: ACTIVE_PORTRAIT_FPS,
    idleFps: IDLE_PORTRAIT_FPS,
  });
  hubLeases = new Map(hubLeases).set(ownerKey, { hub, holders: (lease?.holders ?? 0) + 1 });
  return hub;
}

export function releaseCompanionPortraitHub(ownerKey: string): void {
  const lease = hubLeases.get(ownerKey);
  if (!lease) return;
  const next = new Map(hubLeases);
  if (lease.holders > 1) {
    next.set(ownerKey, { hub: lease.hub, holders: lease.holders - 1 });
  } else {
    next.delete(ownerKey);
    lease.hub.destroy();
  }
  hubLeases = next;
}
