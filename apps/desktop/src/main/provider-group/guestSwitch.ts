import type { RelaySwitchTrace } from '../remote-agent/relaySwitchLogging';

export const PROVIDER_GROUP_SWITCH_OFFER_TTL_MS = 2 * 60_000;
export const PROVIDER_GROUP_SWITCH_ARMED_TTL_MS = 10 * 60_000;
const MAX_TRACKED_SESSIONS = 512;

export interface ProviderGroupGuestSwitch {
  offer(sessionId: string, token: string, trace?: RelaySwitchTrace): void;
  hasOffer(sessionId: string): boolean;
  claim(sessionId: string): boolean;
  takeForOpen(sessionId: string): string | undefined;
  traceForOpen(sessionId: string, token: string): RelaySwitchTrace | undefined;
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
  const offered = new Map<string, { token: string; at: number; trace?: RelaySwitchTrace }>();
  const armed = new Map<string, { token: string; at: number; trace?: RelaySwitchTrace }>();
  const seen = new Set<string>();
  const newRound = new Set<string>();

  return {
    offer(sessionId, token, trace) {
      offered.set(sessionId, { token, at: now(), trace });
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
      if (!entry) return false;
      const usable = now() - entry.at <= PROVIDER_GROUP_SWITCH_OFFER_TTL_MS;
      if (!usable) entry.trace?.record('handoff', 'abandoned', 'invalid-offer');
      return usable;
    },

    claim(sessionId) {
      const entry = offered.get(sessionId);
      offered.delete(sessionId);
      if (!entry || now() - entry.at > PROVIDER_GROUP_SWITCH_OFFER_TTL_MS) {
        entry?.trace?.record('handoff', 'abandoned', 'invalid-offer');
        return false;
      }
      armed.set(sessionId, { token: entry.token, at: now(), trace: entry.trace });
      return true;
    },

    takeForOpen(sessionId) {
      const entry = armed.get(sessionId);
      if (!entry) return undefined;
      if (now() - entry.at > PROVIDER_GROUP_SWITCH_ARMED_TTL_MS) {
        entry.trace?.record('handoff', 'abandoned', 'invalid-offer');
        armed.delete(sessionId);
        return undefined;
      }
      return entry.token;
    },

    traceForOpen(sessionId, token) {
      const entry = armed.get(sessionId);
      return entry?.token === token ? entry.trace : undefined;
    },

    release(sessionId) {
      armed.get(sessionId)?.trace?.record('handoff', 'abandoned', 'cancelled');
      armed.delete(sessionId);
    },

    drop(sessionId) {
      (armed.get(sessionId) ?? offered.get(sessionId))?.trace?.record('handoff', 'abandoned', 'cancelled');
      offered.delete(sessionId);
      armed.delete(sessionId);
      if (seen.has(sessionId)) newRound.add(sessionId);
    },

    takeNewRound(sessionId) {
      return newRound.delete(sessionId);
    },
  };
}
