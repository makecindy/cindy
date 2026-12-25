import { parseRemoteAgentCaps } from '@cindy/device-link';
import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { providerShareDelegationErrorKind } from '../device-link/providerShareDelegationChecks.js';
import type { createGroupFastPolicyStore } from './fastPolicyStore.js';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';

type Store = Pick<ReturnType<typeof createGroupFastPolicyStore>, 'outgoing' | 'prepare' | 'acknowledge'>;
type Reply = { ok: true; result?: unknown } | { ok: false; error: unknown };

export interface GroupFastPolicySyncPorts {
  store: Store;
  readGroup(group: string): ProviderGroupConfig | null;
  listGroups(): Record<string, ProviderGroupConfig>;
  eligible(group: string): boolean;
  ownerKey(): string;
  captureScope(): () => void;
  invoke(device: string, request: Record<string, unknown>): Promise<Reply>;
  receiveLocal(command: RemoteAgentFastPolicy, assertCurrent: () => void): Promise<unknown>;
  notify(): Promise<unknown>;
  run?<T>(work: () => Promise<T>): Promise<T>;
}

export const GROUP_FAST_POLICY_LOCAL_TARGET = '@local';
const RETRY_INITIAL_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const REFRESH_MS = 15 * 60_000;
interface TargetRetry { delayMs: number; retryAt: number }

export function createGroupFastPolicySync(ports: GroupFastPolicySyncPorts) {
  const { store } = ports;
  const run = ports.run ?? (<T>(work: () => Promise<T>) => work());
  const syncing = new Map<string, Promise<void>>();
  let retryOwner: string | undefined;
  const retries = new Map<string, { revision: number; targets: Map<string, TargetRetry> }>();
  const refreshed = new Map<string, { revision: number; wall: number; mono: number }>();
  const refreshKey = (group: string, device: string) => JSON.stringify([ports.ownerKey(), group, device]);
  const refreshDue = (group: string, device: string, revision: number) => {
    const value = refreshed.get(refreshKey(group, device));
    return !value || value.revision !== revision || Date.now() >= value.wall || performance.now() >= value.mono;
  };
  const targets = (group: string) => {
    const config = ports.readGroup(group);
    if (!config) return [];
    return [...new Set([
      GROUP_FAST_POLICY_LOCAL_TARGET,
      ...config.members.flatMap(member => member.kind === 'local' ? [] : member.agentDeviceId ? [member.agentDeviceId] : []),
    ])];
  };

  function retriesFor(group: string, revision: number): Map<string, TargetRetry> {
    const owner = ports.ownerKey();
    if (retryOwner !== owner) {
      retries.clear();
      refreshed.clear();
      retryOwner = owner;
    }
    let state = retries.get(group);
    if (state?.revision !== revision) {
      state = { revision, targets: new Map() };
      retries.set(group, state);
    }
    return state.targets;
  }

  async function send(device: string, command: RemoteAgentFastPolicy, assertCurrent: () => void, bestEffort = false): Promise<boolean> {
    const throwTerminal = (error: unknown) => {
      switch (providerShareDelegationErrorKind(error)) {
        case 'denied': throw new Error('[REMOTE_AGENT_ACCESS_DENIED] Subscription Fast policy request denied');
        case 'invalid': throw new Error('[REMOTE_AGENT_INVALID] Invalid Subscription Fast policy request');
        case 'rate': throw new Error('[REMOTE_AGENT_RATE_LIMITED] Subscription Fast policy rate limited');
      }
    };
    assertCurrent();
    const invoke = async (request: Record<string, unknown>) => {
      try {
        return await ports.invoke(device, request);
      } catch (error) {
        assertCurrent();
        throwTerminal(error);
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] Subscription Fast policy executor is unreachable');
      }
    };
    const caps = await invoke({ op: 'caps' });
    assertCurrent();
    if (!caps.ok) {
      throwTerminal(caps.error);
      throw new Error('[REMOTE_AGENT_UNAVAILABLE] Subscription Fast policy executor is unreachable');
    }
    if (!parseRemoteAgentCaps(caps.result).subscriptionFastPolicy) {
      throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update this computer to enforce the subscription Fast policy');
    }
    let result;
    try { result = await invoke({ op: 'fast-policy', ...command }); }
    catch (error) {
      assertCurrent();
      throwTerminal(error);
      if (bestEffort && parseRemoteAgentCaps(caps.result).subscriptionFastPolicyCache) return false;
      throw error;
    }
    assertCurrent();
    const ack = (result.ok ? result.result : undefined) as { revision?: number; allowFast?: boolean } | undefined;
    if (!result.ok || !ack || ack.revision !== command.revision || ack.allowFast !== command.allowFast) {
      if (!result.ok) throwTerminal(result.error);
      if (bestEffort && parseRemoteAgentCaps(caps.result).subscriptionFastPolicyCache) return false;
      throw new Error('[REMOTE_AGENT_UNAVAILABLE] Subscription Fast policy has not been confirmed');
    }
    return true;
  }

  function pending(group: string): boolean {
    if (!ports.eligible(group)) return false;
    const state = store.outgoing()[group];
    if (!state) return ports.readGroup(group)?.allowFast === false;
    return state.allowFast !== (ports.readGroup(group)?.allowFast !== false)
      || Object.values(state.targets).some(ack => ack !== state.revision)
      || targets(group).some(device => state.targets[device] !== state.revision);
  }

  function sync(group: string, check?: () => void): Promise<void> {
    return run(() => syncPolicy(group, check));
  }

  function syncPolicy(group: string, check?: () => void): Promise<void> {
    if (!ports.eligible(group) && !store.outgoing()[group]) return Promise.resolve();
    const key = `${ports.ownerKey()}\0${group}`;
    const current = syncing.get(key);
    if (current) {
      const assertCurrent = scope(check);
      return current.then(() => {
        assertCurrent();
        const state = store.outgoing()[group];
        if (!state || state.allowFast !== (!ports.eligible(group) || ports.readGroup(group)?.allowFast !== false)
          || JSON.stringify(state.members) !== JSON.stringify([...new Set(targets(group))].sort())) {
          return sync(group, check);
        }
      });
    }
    const work = (async () => {
      const assertCurrent = scope(check);
      const config = ports.readGroup(group);
      const destinations = targets(group);
      const state = await store.prepare(group, !ports.eligible(group) || config?.allowFast !== false, destinations, assertCurrent, true);
      assertCurrent();
      const active = new Set(destinations);
      const retryTargets = retriesFor(group, state.revision);
      for (const device of retryTargets.keys()) {
        if (state.targets[device] === undefined) retryTargets.delete(device);
      }
      await Promise.allSettled(Object.entries(state.targets)
        .filter(([device, ack]) => ack !== state.revision || refreshDue(group, device, state.revision))
        .map(async ([device]) => {
          const retry = retryTargets.get(device);
          if (retry && performance.now() < retry.retryAt) return;
          const command = { group, revision: state.revision, allowFast: active.has(device) ? state.allowFast : true };
          try {
            if (device === GROUP_FAST_POLICY_LOCAL_TARGET) await ports.receiveLocal(command, assertCurrent);
            else await send(device, command, assertCurrent);
            if (state.targets[device] !== state.revision) await store.acknowledge(group, device, state.revision, assertCurrent);
            if (active.has(device)) refreshed.set(refreshKey(group, device), { revision: state.revision,
              wall: Date.now() + REFRESH_MS, mono: performance.now() + REFRESH_MS });
            else refreshed.delete(refreshKey(group, device));
            retryTargets.delete(device);
          } catch (error) {
            assertCurrent();
            const delayMs = retry ? Math.min(retry.delayMs * 2, RETRY_MAX_MS) : RETRY_INITIAL_MS;
            retryTargets.set(device, { delayMs, retryAt: performance.now() + delayMs });
            throw error;
          }
        }));
      assertCurrent();
      await ports.notify();
    })().finally(() => {
      if (syncing.get(key) === work) syncing.delete(key);
    });
    syncing.set(key, work);
    return work;
  }

  function scope(check?: () => void) {
    const assertScope = ports.captureScope();
    const assertCurrent = () => { assertScope(); check?.(); };
    assertCurrent();
    return assertCurrent;
  }

  function start(): () => void {
    const tick = () => {
      markMainLoopOperation('timer:provider-policy-sync');
      const outgoing = store.outgoing();
      const groups = ports.listGroups();
      for (const group of new Set([...Object.keys(outgoing), ...Object.keys(groups)])) {
        if (!ports.eligible(group) && !outgoing[group]) continue;
        if (syncing.has(`${ports.ownerKey()}\0${group}`)) continue;
        const state = outgoing[group];
        if (!state || state.allowFast !== (!ports.eligible(group) || groups[group]?.allowFast !== false)
          || JSON.stringify(state.members) !== JSON.stringify([...new Set(targets(group))].sort())
          || Object.entries(state.targets).some(([device, ack]) => ack !== state.revision || refreshDue(group, device, state.revision))) {
          void sync(group).catch(() => undefined);
        }
      }
    };
    const timer = setInterval(tick, 5_000);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      retries.clear();
      refreshed.clear();
    };
  }

  return { pending, sync, send, start };
}
