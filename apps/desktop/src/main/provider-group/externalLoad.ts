import type { ProviderGroupRemoteLease } from '../../shared/providerGroup.js';

export const PROVIDER_GROUP_LEASE_TTL_MS = 150_000;
export const PROVIDER_GROUP_PROVISIONAL_MS = 30_000;
const MAX_CONTROLLERS = 256;
const MAX_PROVISIONAL = 4096;

export interface ProviderGroupLoadHandle {
  setRunning(running: boolean): void;
  release(): void;
}

export interface ProviderGroupExternalLoad {
  running(providerId: string, memberKey: string): number;
  pending(providerId: string, memberKey: string): number;
  idleRelays(providerId: string, memberKey: string): number;
  recordPick(controller: string, sessionId: string, providerId: string, memberKey: string): void;
  replaceLeases(controller: string, seq: number, entries: readonly ProviderGroupRemoteLease[]): boolean;
  trackRelay(providerId: string, memberKey: string): ProviderGroupLoadHandle;
}

interface LeaseSet {
  seq: number;
  at: number;
  wallAt: number;
  entries: readonly ProviderGroupRemoteLease[];
}

interface Provisional {
  controller: string;
  sessionId: string;
  providerId: string;
  memberKey: string;
  until: number;
}

export function createProviderGroupExternalLoad(deps: { now(): number; wallNow?(): number }): ProviderGroupExternalLoad {
  const leases = new Map<string, LeaseSet>();
  const provisional = new Map<string, Provisional>();
  const relays = new Set<{ providerId: string; memberKey: string; running: boolean; pending: boolean }>();
  const provisionalKey = (controller: string, sessionId: string) => `${controller}\u0000${sessionId}`;

  function liveLeases(controller: string, now: number, wallNow: number): LeaseSet | null {
    const set = leases.get(controller);
    if (!set) return null;
    if (Math.max(now - set.at, wallNow - set.wallAt) > PROVIDER_GROUP_LEASE_TTL_MS) {
      if (set.entries.length) leases.set(controller, { ...set, entries: [] });
      return null;
    }
    return set;
  }

  function sweepProvisional(now: number): void {
    for (const [key, entry] of provisional) {
      if (entry.until <= now) provisional.delete(key);
    }
  }

  function load(providerId: string, memberKey: string) {
    const now = deps.now();
    const wallNow = deps.wallNow?.() ?? now;
    sweepProvisional(now);
    let count = 0;
    let pending = 0;
    const reported = new Set<string>();
    for (const controller of leases.keys()) {
      const set = liveLeases(controller, now, wallNow);
      if (!set) continue;
      for (const lease of set.entries) {
        reported.add(provisionalKey(controller, lease.sessionId));
        if (lease.providerId === providerId && lease.memberKey === memberKey) count++;
      }
    }
    for (const [key, entry] of provisional) {
      if (reported.has(key)) continue;
      if (entry.providerId === providerId && entry.memberKey === memberKey) {
        count++;
        pending++;
      }
    }
    for (const relay of relays) {
      if (relay.running && relay.providerId === providerId && relay.memberKey === memberKey) count++;
      if (relay.pending && relay.providerId === providerId && relay.memberKey === memberKey) pending++;
    }
    return { count, pending };
  }

  return {
    running: (providerId, memberKey) => load(providerId, memberKey).count,
    pending: (providerId, memberKey) => load(providerId, memberKey).pending,
    idleRelays(providerId, memberKey) {
      let count = 0;
      for (const relay of relays) {
        if (!relay.running && relay.providerId === providerId && relay.memberKey === memberKey) count++;
      }
      return count;
    },

    trackRelay(providerId, memberKey) {
      const entry = { providerId, memberKey, running: true, pending: true };
      relays.add(entry);
      return {
        setRunning(running) {
          entry.pending = false;
          entry.running = running;
        },
        release() {
          relays.delete(entry);
        },
      };
    },

    recordPick(controller, sessionId, providerId, memberKey) {
      const now = deps.now();
      sweepProvisional(now);
      const key = provisionalKey(controller, sessionId);
      provisional.delete(key);
      if (provisional.size >= MAX_PROVISIONAL) {
        const oldest = provisional.keys().next().value;
        if (oldest !== undefined) provisional.delete(oldest);
      }
      provisional.set(key, { controller, sessionId, providerId, memberKey, until: now + PROVIDER_GROUP_PROVISIONAL_MS });
    },

    replaceLeases(controller, seq, entries) {
      const previous = leases.get(controller);
      if (previous && seq <= previous.seq) return false;
      if (!previous && leases.size >= MAX_CONTROLLERS) {
        let oldestKey: string | null = null;
        let oldestAt = Infinity;
        for (const [key, set] of leases) {
          if (set.at < oldestAt) {
            oldestAt = set.at;
            oldestKey = key;
          }
        }
        if (oldestKey !== null) leases.delete(oldestKey);
      }
      const at = deps.now();
      leases.set(controller, { seq, at, wallAt: deps.wallNow?.() ?? at, entries: [...entries] });
      for (const [key, entry] of provisional) {
        if (entry.controller === controller && entries.some((lease) => lease.sessionId === entry.sessionId)) {
          provisional.delete(key);
        }
      }
      return true;
    },
  };
}
