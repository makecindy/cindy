export const PROVIDER_GROUP_SWITCH_OFFER_TTL_MS = 2 * 60_000;
export const PROVIDER_GROUP_SWITCH_ARMED_TTL_MS = 10 * 60_000;
const MAX_TRACKED_SESSIONS = 512;

export interface ProviderGroupGuestSwitch {
  offer(sessionId: string, token: string): void;
  hasOffer(sessionId: string): boolean;
  claim(sessionId: string): boolean;
  takeForOpen(sessionId: string): string | undefined;
  release(sessionId: string): void;
  drop(sessionId: string): void;
  takeNewRound(sessionId: string): boolean;
}

let shared: ProviderGroupGuestSwitch | null = null;

export function getProviderGroupGuestSwitch(): ProviderGroupGuestSwitch {
  shared ??= createProviderGroupGuestSwitch();
  return shared;
}

export function createProviderGroupGuestSwitch(now: () => number = Date.now): ProviderGroupGuestSwitch {
  const offered = new Map<string, { token: string; at: number }>();
  const armed = new Map<string, { token: string; at: number }>();
  const seen = new Set<string>();
  const newRound = new Set<string>();

  return {
    offer(sessionId, token) {
      offered.set(sessionId, { token, at: now() });
      seen.delete(sessionId);
      seen.add(sessionId);
      if (seen.size > MAX_TRACKED_SESSIONS) {
        const oldest = seen.values().next().value as string;
        seen.delete(oldest);
        newRound.delete(oldest);
      }
    },

    hasOffer(sessionId) {
      const entry = offered.get(sessionId);
      return entry !== undefined && now() - entry.at <= PROVIDER_GROUP_SWITCH_OFFER_TTL_MS;
    },

    claim(sessionId) {
      const entry = offered.get(sessionId);
      offered.delete(sessionId);
      if (!entry || now() - entry.at > PROVIDER_GROUP_SWITCH_OFFER_TTL_MS) return false;
      armed.set(sessionId, { token: entry.token, at: now() });
      return true;
    },

    takeForOpen(sessionId) {
      const entry = armed.get(sessionId);
      if (!entry) return undefined;
      if (now() - entry.at > PROVIDER_GROUP_SWITCH_ARMED_TTL_MS) {
        armed.delete(sessionId);
        return undefined;
      }
      return entry.token;
    },

    release(sessionId) {
      armed.delete(sessionId);
    },

    drop(sessionId) {
      offered.delete(sessionId);
      armed.delete(sessionId);
      if (seen.has(sessionId)) newRound.add(sessionId);
    },

    takeNewRound(sessionId) {
      return newRound.delete(sessionId);
    },
  };
}
