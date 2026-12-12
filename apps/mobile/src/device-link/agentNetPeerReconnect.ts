import { isScopedPeer } from '@cindy/device-link';
import type { PresenceUnavailableVerdictKind } from './presenceRecovery';

export const AGENT_NET_PEER_RECONNECT_WAIT_MS = 5_000;

export interface AgentNetPeerReconnectState {
  deviceId: string;
  available: boolean | undefined;
  verdict: PresenceUnavailableVerdictKind | undefined;
  revoked: boolean;
  agentNetPeer: 'online' | 'offline' | null;
}

export function isAgentNetPeerReconnecting(state: AgentNetPeerReconnectState): boolean {
  return state.available === false
    && state.verdict === 'presence'
    && !state.revoked
    && !isScopedPeer(state.deviceId)
    && state.agentNetPeer === 'online';
}

export interface AgentNetPeerReconnectWaits {
  wait(deviceId: string, stillWaiting: () => boolean, timeoutMs?: number): Promise<void>;
  notify(deviceId?: string): void;
}

export function createAgentNetPeerReconnectWaits(): AgentNetPeerReconnectWaits {
  const waiters = new Map<string, Set<() => void>>();
  return {
    wait(deviceId, stillWaiting, timeoutMs = AGENT_NET_PEER_RECONNECT_WAIT_MS) {
      if (!stillWaiting()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const set = waiters.get(deviceId) ?? new Set<() => void>();
        waiters.set(deviceId, set);
        const done = () => {
          clearTimeout(timer);
          set.delete(check);
          if (set.size === 0 && waiters.get(deviceId) === set) waiters.delete(deviceId);
          resolve();
        };
        const check = () => { if (!stillWaiting()) done(); };
        const timer = setTimeout(done, timeoutMs);
        set.add(check);
      });
    },
    notify(deviceId) {
      const sets = deviceId === undefined ? [...waiters.values()] : [waiters.get(deviceId)];
      for (const set of sets) for (const check of [...(set ?? [])]) check();
    },
  };
}
