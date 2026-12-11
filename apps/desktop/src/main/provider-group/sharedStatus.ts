import type { ProviderShareGroupState, RemoteAgentCaps } from '@cindy/device-link';

import {
  providerGroupPhysicalDeviceKey,
  type ProviderGroupConfig,
  type ProviderGroupGuestSupport,
  type ProviderGroupMember,
} from '../../shared/providerGroup.js';
import type { ProviderGroupOwnerScope } from './runtime.js';

export const SHARED_GROUP_STATUS_TIMEOUT_MS = 3_000;
export const SHARED_GROUP_STATUS_CAPS_CONCURRENCY = 4;
export const SHARED_GROUP_STATUS_CAPS_CACHE_MS = 15_000;

export interface SharedGroupStatusDeps {
  scope(): ProviderGroupOwnerScope;
  readGroup(providerId: string): ProviderGroupConfig | null;
  readCaps(member: ProviderGroupMember): Promise<RemoteAgentCaps>;
  isIncapable(agentDeviceId: string): boolean;
  reshareState?(member: ProviderGroupMember): ProviderShareGroupState | null;
}

async function readWithin<T>(read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(read).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), SHARED_GROUP_STATUS_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const sharedSupportReaders = new WeakMap<ProviderGroupOwnerScope['router'], ReturnType<typeof createGuestSupportReader>>();

export function createGuestSupportReader(readCaps: SharedGroupStatusDeps['readCaps']) {
  const caps = new Map<string, { promise: Promise<RemoteAgentCaps | null>; expiresAt: number }>();
  const queued = new Set<() => void>();
  let active = 0;
  function drain() {
    for (const start of queued) {
      if (active >= SHARED_GROUP_STATUS_CAPS_CONCURRENCY) break;
      start();
    }
  }
  return async (member: ProviderGroupMember): Promise<ProviderGroupGuestSupport> => {
    if (!member.agentDeviceId) return 'supported';
    const deviceKey = providerGroupPhysicalDeviceKey(member);
    const now = Date.now();
    for (const [key, entry] of caps) {
      if (entry.expiresAt <= now) caps.delete(key);
    }
    let pending = caps.get(deviceKey);
    if (!pending) {
      const promise = new Promise<RemoteAgentCaps | null>((resolve) => {
        const cancel = () => {
          queued.delete(start);
          clearTimeout(timer);
          caps.delete(deviceKey);
          resolve(null);
        };
        const start = () => {
          if (Date.now() >= now + SHARED_GROUP_STATUS_TIMEOUT_MS) {
            cancel();
            return;
          }
          queued.delete(start);
          clearTimeout(timer);
          active += 1;
          void Promise.resolve().then(() => readCaps(member)).catch(() => null).then(resolve).finally(() => {
            active -= 1;
            drain();
          });
        };
        const timer = setTimeout(cancel, SHARED_GROUP_STATUS_TIMEOUT_MS);
        queued.add(start);
        drain();
      });
      const entry = { promise, expiresAt: Infinity };
      void promise.then(() => { entry.expiresAt = Date.now() + SHARED_GROUP_STATUS_CAPS_CACHE_MS; });
      pending = entry;
      caps.set(deviceKey, pending);
    }
    const promise = pending.promise;
    const capability = await readWithin(() => promise);
    if (!capability) return 'unknown';
    return capability.virtualWorkspace === true
      && (member.kind === 'device'
        ? capability.guestRelay === true
        : member.kind !== 'share' || capability.reshareConsent === true)
      ? 'supported' : 'needs-update';
  };
}

export async function readSharedGroupStatus(deps: SharedGroupStatusDeps, providerId: string): Promise<ProviderShareGroupState[] | null> {
  const scope = deps.scope();
  const config = deps.readGroup(providerId);
  if (!config || !scope.isCurrent()) return null;
  const readSupport = sharedSupportReaders.get(scope.router) ?? createGuestSupportReader(async (member) => {
    if (!scope.isCurrent()) throw new Error('The account changed');
    return deps.readCaps(member);
  });
  sharedSupportReaders.set(scope.router, readSupport);
  const views = scope.router.memberViews(providerId);
  const states = await Promise.all(config.members.map(async (member): Promise<ProviderShareGroupState> => {
    if (member.paused) return 'paused';
    const view = await readWithin(() => {
      if (!scope.isCurrent()) throw new Error('The account changed');
      return views.get(member.key)?.() ?? Promise.resolve(null);
    });
    if (!scope.isCurrent()) return 'unknown';
    const status = view?.members.find((item) => item.key === member.key);
    if (!status) return 'unknown';
    if (view?.providerContinuity?.stale
      || (view?.providerContinuity?.remainingMs !== undefined && view.providerContinuity.remainingMs <= 0)) return 'unknown';
    if (status.state !== 'available' && status.state !== 'full') return status.state;
    const reshare = deps.reshareState?.(member) ?? null;
    if (reshare) return reshare;
    if (member.agentDeviceId) {
      if (member.kind === 'device' && deps.isIncapable(member.agentDeviceId)) return 'needs-update';
      const support = await readSupport(member);
      if (support !== 'supported') return support;
    }
    return status.running > 0 || status.state === 'full' ? 'busy' : 'available';
  }));
  const latest = deps.readGroup(providerId);
  return scope.isCurrent() && JSON.stringify(latest) === JSON.stringify(config)
    ? sharedGroupComputerStates(config.members, states)
    : null;
}

const COMPUTER_STATE_ORDER: readonly ProviderShareGroupState[] = [
  'available', 'busy', 'unknown', 'needs-update', 'cooling', 'paused', 'unavailable', 'offline',
];

export function sharedGroupComputerStates(
  members: readonly ProviderGroupMember[],
  states: readonly ProviderShareGroupState[],
): ProviderShareGroupState[] {
  const computers = new Map<string, ProviderShareGroupState>();
  members.forEach((member, index) => {
    const key = providerGroupPhysicalDeviceKey(member);
    const state = states[index] ?? 'unknown';
    const current = computers.get(key);
    if (current === undefined || COMPUTER_STATE_ORDER.indexOf(state) < COMPUTER_STATE_ORDER.indexOf(current)) {
      computers.set(key, state);
    }
  });
  return [...computers.values()];
}
