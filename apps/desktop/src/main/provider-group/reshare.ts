import { randomUUID } from 'node:crypto';

import {
  REMOTE_AGENT_MAX_RESHARE_ENTRIES,
  parseRemoteAgentReshareResult,
  type ProviderShareOwned,
  type RemoteAgentCaps,
  type RemoteAgentReshareBatch,
  type RemoteAgentReshareEntry,
  type RemoteAgentReshareState,
} from '@cindy/device-link';

import type { ProviderGroupConfig, ProviderGroupReshareGuest, ProviderGroupReshareSummary } from '../../shared/providerGroup.js';
import { reshareKeyFor } from '../remote-agent/host/groupRelay.js';

export const PROVIDER_GROUP_RESHARE_PENDING_POLL_MS = 60_000;
const RETRY_DELAYS_MS = [60_000, 60_000, 5 * 60_000, 10 * 60_000, 20 * 60_000, 30 * 60_000];
export const PROVIDER_GROUP_RESHARE_IDLE_POLL_MS = 10 * 60_000;
export const PROVIDER_GROUP_RESHARE_DEBOUNCE_MS = 1_000;
export const PROVIDER_GROUP_RESHARE_VIEW_REFRESH_MS = 15_000;

export interface ProviderGroupReshareDeps {
  withWriter?(run: () => Promise<void>): Promise<void>;
  listGroups(): Record<string, ProviderGroupConfig>;
  ownedShares(): readonly ProviderShareOwned[] | null;
  pendingCleanups(): Readonly<Record<string, string>>;
  shareAvailability?(agentDeviceId: string): ShareAvailability;
  completeCleanup(agentDeviceId: string, token: string): Promise<void>;
  readCaps(agentDeviceId: string): Promise<RemoteAgentCaps>;
  invoke(agentDeviceId: string, request: unknown): Promise<unknown>;
  changed?(): void;
  now(): number;
  log: {
    info?(message: string, meta?: Record<string, unknown>): void;
    debug?(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

type DeviceSupport = 'supported' | 'needs-update' | 'unknown';
type ShareAvailability = 'unknown' | 'online' | 'offline' | 'paused' | 'removed';

interface DeviceState {
  support: DeviceSupport;
  states: Map<string, ProviderGroupReshareGuest['state']>;
  sentSignature: string | null;
  attemptedSignature: string | null;
  checkedAt: number;
  failed: boolean;
  failureCount: number;
  retryAt: number;
  lastError?: string;
  availability: ShareAvailability;
  cleanupToken?: string;
}

interface DesiredGuest {
  memberId: string;
  displayName: string;
  avatarUrl: string | null;
  entry: RemoteAgentReshareEntry;
}

export interface ProviderGroupReshare {
  allows(agentDeviceId: string, reshareKey: string | undefined): boolean;
  needsUpdate(agentDeviceId: string): boolean;
  summary(providerId: string, agentDeviceId: string): ProviderGroupReshareSummary | null;
  kick(reason: string): void;
  refreshIfStale(): void;
  noteDenied(agentDeviceId: string, reshareKey: string): void;
  sync(reason: string, options?: { force?: boolean }): Promise<void>;
  stop(): void;
}

function signatureOf(entries: readonly RemoteAgentReshareEntry[]): string {
  return JSON.stringify([...entries].sort((a, b) => a.key.localeCompare(b.key)).map((e) => [e.key, e.name, e.avatar ?? null]));
}

export function createProviderGroupReshare(deps: ProviderGroupReshareDeps): ProviderGroupReshare {
  const devices = new Map<string, DeviceState>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let kickTimer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let againForce = false;
  const forcedDevices = new Set<string>();
  let stopped = false;

  function stateFor(agentDeviceId: string): DeviceState {
    let state = devices.get(agentDeviceId);
    if (!state) {
      state = {
        support: 'unknown', states: new Map(), sentSignature: null, attemptedSignature: null,
        checkedAt: 0, failed: false, failureCount: 0, retryAt: 0, availability: 'unknown',
      };
      devices.set(agentDeviceId, state);
    }
    return state;
  }

  function canSync(agentDeviceId: string): boolean {
    const state = stateFor(agentDeviceId);
    const availability = deps.shareAvailability?.(agentDeviceId) ?? 'unknown';
    if (availability === 'online' && state.availability !== 'online' && state.availability !== 'unknown') {
      state.failureCount = 0;
      state.retryAt = 0;
      state.attemptedSignature = null;
      state.checkedAt = 0;
    }
    state.availability = availability;
    return availability !== 'removed' && availability !== 'paused';
  }

  function recovered(agentDeviceId: string, state: DeviceState): void {
    if (state.lastError !== undefined) deps.log.info?.('provider group: reshare sync recovered', { device: agentDeviceId });
    state.failed = false;
    state.failureCount = 0;
    state.retryAt = 0;
    state.lastError = undefined;
  }

  function desired(): Map<string, Map<string, DesiredGuest>> | null {
    const owned = deps.ownedShares();
    if (!owned) return null;
    const out = new Map<string, Map<string, DesiredGuest>>();
    for (const [providerId, config] of Object.entries(deps.listGroups())) {
      const shareMembers = config.members.filter((m) => m.kind === 'share' && m.agentDeviceId);
      if (shareMembers.length === 0) continue;
      const guests: DesiredGuest[] = owned
        .filter((share) => share.providerId === providerId)
        .flatMap((share) => share.members.map((member) => ({
          memberId: member.memberId,
          displayName: member.displayName,
          avatarUrl: member.avatarUrl,
          entry: {
            key: reshareKeyFor(share.shareId, member.memberId),
            name: member.displayName,
            ...(member.avatarUrl ? { avatar: member.avatarUrl } : {}),
          },
        })));
      for (const member of shareMembers) {
        const list = out.get(member.agentDeviceId!) ?? new Map<string, DesiredGuest>();
        for (const guest of guests) list.set(guest.entry.key, guest);
        out.set(member.agentDeviceId!, list);
      }
    }
    return out;
  }

  async function syncDevice(agentDeviceId: string, entries: RemoteAgentReshareEntry[], cleanupToken?: string): Promise<boolean> {
    const state = stateFor(agentDeviceId);
    const before = JSON.stringify([state.support, [...state.states]]);
    const signature = signatureOf(entries);
    state.attemptedSignature = signature;
    if (cleanupToken) {
      if (state.cleanupToken !== cleanupToken) state.failureCount = 0;
      state.cleanupToken = cleanupToken;
      state.states.clear();
      state.sentSignature = null;
    }
    try {
      const caps = await deps.readCaps(agentDeviceId);
      if (stopped) return false;
      if (!cleanupToken && deps.pendingCleanups()[agentDeviceId]) return false;
      if (caps.reshareConsent !== true || (entries.length > REMOTE_AGENT_MAX_RESHARE_ENTRIES && caps.reshareBatch !== true)) {
        state.support = 'needs-update';
        state.states = new Map();
        if (cleanupToken) throw new Error('The shared computer cannot confirm reshare cleanup yet');
      } else {
        const batchId = entries.length > REMOTE_AGENT_MAX_RESHARE_ENTRIES ? randomUUID() : null;
        const batches: Array<{ entries: RemoteAgentReshareEntry[]; batch?: RemoteAgentReshareBatch }> = [];
        if (!batchId) batches.push({ entries });
        else {
          for (let index = 0; index < entries.length; index += REMOTE_AGENT_MAX_RESHARE_ENTRIES) {
            batches.push({
              entries: entries.slice(index, index + REMOTE_AGENT_MAX_RESHARE_ENTRIES),
              batch: { id: batchId, index: batches.length, count: Math.ceil(entries.length / REMOTE_AGENT_MAX_RESHARE_ENTRIES) },
            });
          }
        }
        const states = new Map<string, RemoteAgentReshareState>();
        for (const current of batches) {
          const request = { op: 'reshare', entries: current.entries, ...(current.batch ? { batch: current.batch } : {}) };
          const result = parseRemoteAgentReshareResult(
            await deps.invoke(agentDeviceId, request),
            current.batch && current.batch.index === current.batch.count - 1
              ? new Set(entries.map((entry) => entry.key))
              : new Set(current.entries.map((entry) => entry.key)),
          );
          if (current.batch) {
            if (!result.batch || result.batch.id !== current.batch.id || result.batch.index !== current.batch.index || result.batch.count !== current.batch.count) {
              throw new Error('Invalid reshare batch response');
            }
            if (current.batch.index === current.batch.count - 1 && !result.batch.complete) {
              throw new Error('Incomplete reshare batch response');
            }
          }
          for (const entry of result.entries) states.set(entry.key, entry.state);
        }
        const result = { entries: [...states].map(([key, state]) => ({ key, state })) };
        if (stopped) return false;
        if (cleanupToken) {
          await deps.completeCleanup(agentDeviceId, cleanupToken);
          if (stopped) return false;
          recovered(agentDeviceId, state);
          devices.delete(agentDeviceId);
          return true;
        }
        if (deps.pendingCleanups()[agentDeviceId]) {
          state.states.clear();
          return true;
        }
        state.support = 'supported';
        state.states = new Map(result.entries.map((entry) => [entry.key, entry.state]));
      }
      state.sentSignature = signature;
      recovered(agentDeviceId, state);
    } catch (error) {
      if (stopped) return false;
      state.failed = true;
      state.failureCount = Math.min(state.failureCount + 1, RETRY_DELAYS_MS.length);
      state.retryAt = deps.now() + RETRY_DELAYS_MS[state.failureCount - 1];
      const message = error instanceof Error ? error.message : String(error);
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const errorKey = JSON.stringify([code, message]);
      const meta = {
        device: agentDeviceId,
        error: message, code, retryInMs: state.retryAt - deps.now(),
      };
      if (state.lastError !== errorKey) deps.log.info?.('provider group: reshare sync failed', meta);
      else deps.log.debug?.('provider group: reshare sync failed', meta);
      state.lastError = errorKey;
    }
    state.checkedAt = deps.now();
    if (!devices.has(agentDeviceId)) return false;
    return JSON.stringify([state.support, [...state.states]]) !== before;
  }

  function intervalFor(agentDeviceId: string, guests: ReadonlyMap<string, DesiredGuest>): number {
    const state = devices.get(agentDeviceId);
    if (!state) return PROVIDER_GROUP_RESHARE_PENDING_POLL_MS;
    if (state.support === 'supported') {
      for (const key of guests.keys()) {
        const value = state.states.get(key);
        if (value === undefined || value === 'pending') return PROVIDER_GROUP_RESHARE_PENDING_POLL_MS;
      }
    }
    return PROVIDER_GROUP_RESHARE_IDLE_POLL_MS;
  }

  function nextDelay(want: Map<string, Map<string, DesiredGuest>> | null): number | null {
    let delay: number | null = want ? null : PROVIDER_GROUP_RESHARE_PENDING_POLL_MS;
    const cleanups = deps.pendingCleanups();
    for (const [agentDeviceId, token] of Object.entries(cleanups)) {
      const state = devices.get(agentDeviceId);
      if (state?.availability === 'removed' || state?.availability === 'paused') continue;
      const elapsed = state?.cleanupToken === token ? deps.now() - state.checkedAt : Infinity;
      const remaining = Math.max(0, state?.cleanupToken === token && state.failed
        ? state.retryAt - deps.now() : PROVIDER_GROUP_RESHARE_PENDING_POLL_MS - elapsed);
      delay = delay === null ? remaining : Math.min(delay, remaining);
    }
    for (const [agentDeviceId, guests] of want ?? []) {
      if (cleanups[agentDeviceId]) continue;
      const state = devices.get(agentDeviceId);
      if (state?.availability === 'removed' || state?.availability === 'paused') continue;
      if (guests.size === 0 && state?.sentSignature === signatureOf([]) && !state.failed) continue;
      const elapsed = state ? deps.now() - state.checkedAt : Infinity;
      const remaining = Math.max(0, state?.failed ? state.retryAt - deps.now() : intervalFor(agentDeviceId, guests) - elapsed);
      delay = delay === null ? remaining : Math.min(delay, remaining);
    }
    return delay;
  }

  function schedule(delay: number | null): void {
    if (timer) clearTimeout(timer);
    timer = null;
    if (stopped || delay === null) return;
    timer = setTimeout(() => {
      timer = null;
      void sync('poll');
    }, delay);
    (timer as { unref?: () => void }).unref?.();
  }

  async function runOnce(force: boolean, forceDevices: ReadonlySet<string>): Promise<void> {
    let changed = false;
    const cleanups = Object.entries(deps.pendingCleanups());
    if (cleanups.length > 0) {
      await Promise.all(cleanups.map(async ([agentDeviceId, token]) => {
        if (!canSync(agentDeviceId)) return;
        const state = devices.get(agentDeviceId);
        if (!force && !forceDevices.has(agentDeviceId) && state?.cleanupToken === token
          && (state.failed ? deps.now() < state.retryAt
            : deps.now() - state.checkedAt < PROVIDER_GROUP_RESHARE_PENDING_POLL_MS)) return;
        if (await syncDevice(agentDeviceId, [], token)) changed = true;
      }));
    }
    if (stopped) return;
    const want = desired();
    if (!want) {
      if (changed) deps.changed?.();
      schedule(nextDelay(null));
      return;
    }
    for (const agentDeviceId of devices.keys()) {
      if (want.has(agentDeviceId) || deps.pendingCleanups()[agentDeviceId]) continue;
      devices.delete(agentDeviceId);
      changed = true;
    }
    await Promise.all([...want].map(async ([agentDeviceId, guests]) => {
      if (deps.pendingCleanups()[agentDeviceId]) return;
      if (!canSync(agentDeviceId)) return;
      const entries = [...guests.values()].map((guest) => guest.entry);
      const state = devices.get(agentDeviceId);
      const signature = signatureOf(entries);
      const forceDevice = force || forceDevices.has(agentDeviceId);
      if (!forceDevice && entries.length === 0 && state?.sentSignature === signature && !state.failed) return;
      const due = forceDevice || !state || state.attemptedSignature !== signature
        || (state.failed ? deps.now() >= state.retryAt : deps.now() - state.checkedAt >= intervalFor(agentDeviceId, guests));
      if (!due) return;
      if (await syncDevice(agentDeviceId, entries)) changed = true;
    }));
    if (stopped) return;
    if (changed) deps.changed?.();
    schedule(nextDelay(desired()));
  }

  async function sync(reason: string, options: { force?: boolean; forceDevices?: string[] } = {}): Promise<void> {
    if (stopped) return;
    for (const device of options.forceDevices ?? []) forcedDevices.add(device);
    if (running) {
      again = true;
      againForce ||= options.force === true;
      return running;
    }
    let force = options.force === true;
    running = (async () => {
      try {
        do {
          again = false;
          againForce = false;
          const forceDevices = new Set(forcedDevices);
          forcedDevices.clear();
          const execute = () => runOnce(force, forceDevices);
          if (deps.withWriter) await deps.withWriter(execute);
          else await execute();
          force = againForce;
        } while (again && !stopped);
      } catch (error) {
        deps.log.warn('provider group: reshare sync crashed', { reason, error: error instanceof Error ? error.message : String(error) });
        schedule(PROVIDER_GROUP_RESHARE_PENDING_POLL_MS);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    allows(agentDeviceId, reshareKey) {
      if (!reshareKey || deps.pendingCleanups()[agentDeviceId]) return false;
      return devices.get(agentDeviceId)?.states.get(reshareKey) === 'approved';
    },
    needsUpdate(agentDeviceId) {
      return devices.get(agentDeviceId)?.support === 'needs-update';
    },
    summary(providerId, agentDeviceId) {
      const owned = deps.ownedShares();
      if (!owned) return null;
      const shares = owned.filter((share) => share.providerId === providerId);
      const people = shares.flatMap((share) => share.members.map((member) => ({ share, member })));
      if (people.length === 0) return null;
      const state = deps.pendingCleanups()[agentDeviceId] ? undefined : devices.get(agentDeviceId);
      return {
        support: state?.support ?? 'unknown',
        guests: people.map(({ share, member }): ProviderGroupReshareGuest => ({
          memberId: member.memberId,
          displayName: member.displayName,
          avatarUrl: member.avatarUrl,
          state: state?.support === 'supported'
            ? state.states.get(reshareKeyFor(share.shareId, member.memberId)) ?? 'unknown'
            : 'unknown',
        })),
      };
    },
    kick(reason) {
      if (stopped) return;
      if (kickTimer) clearTimeout(kickTimer);
      kickTimer = setTimeout(() => {
        kickTimer = null;
        void sync(reason);
      }, PROVIDER_GROUP_RESHARE_DEBOUNCE_MS);
      (kickTimer as { unref?: () => void }).unref?.();
    },
    refreshIfStale() {
      const now = deps.now();
      const stale = [...devices].filter(([, state]) => !state.failed
        && now - state.checkedAt >= PROVIDER_GROUP_RESHARE_VIEW_REFRESH_MS).map(([device]) => device);
      void sync('view', { forceDevices: stale });
    },
    noteDenied(agentDeviceId, reshareKey) {
      const state = devices.get(agentDeviceId);
      if (state?.states.get(reshareKey) === 'approved') {
        state.states.delete(reshareKey);
        deps.changed?.();
      }
      void sync('denied', { forceDevices: [agentDeviceId] });
    },
    sync,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (kickTimer) clearTimeout(kickTimer);
      timer = null;
      kickTimer = null;
      devices.clear();
      forcedDevices.clear();
    },
  };
}
