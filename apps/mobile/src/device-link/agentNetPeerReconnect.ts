import { isScopedPeer } from '@cindy/device-link';
import type { PresenceUnavailableVerdictKind } from './presenceRecovery';

/**
 * An Agent-Net connection to a computer of this account can drop while the computer stays online: the phone back from
 * iOS suspension, the computer's end timing out, a path change. The socket then reports the computer offline
 * (`presence(false)`, right before its path ends) and dials it again within a second or so (Nara #100, 2026-12-02).
 * That offline report is not the relay's verdict: this phone's Agent-Net directory still has the computer online.
 *
 * - Requests made meanwhile wait for it to come back instead of failing at once with DEVICE_OFFLINE (Nara #88: a sync in the
 *   reconnect window failed about a second before the peer was back). The wait ends as soon as anything changes the
 *   verdict (presence, the directory reporting it offline, remote control turned off, revocation, a new connection or
 *   account), and after AGENT_NET_PEER_RECONNECT_WAIT_MS at the latest; the caller then decides as before.
 * - The offline mirror cleanup waits as long (bounded by its own maximum lifetime, see presenceRecovery.ts).
 *
 * Nothing here sends or polls: the socket's own redial brings the computer back.
 */
export const AGENT_NET_PEER_RECONNECT_WAIT_MS = 5_000;

export interface AgentNetPeerReconnectState {
  deviceId: string;
  /** This phone's availability verdict for the device (presenceRecovery). */
  available: boolean | undefined;
  verdict: PresenceUnavailableVerdictKind | undefined;
  revoked: boolean;
  /** mobileAgentNetPeerState: the device on this phone's Agent-Net now. */
  agentNetPeer: 'online' | 'offline' | null;
}

/** Offline only because this phone's connection to it dropped: Agent-Net still has it online, and nothing else ruled it out. */
export function isAgentNetPeerReconnecting(state: AgentNetPeerReconnectState): boolean {
  return state.available === false
    && state.verdict === 'presence'
    && !state.revoked
    && !isScopedPeer(state.deviceId)
    && state.agentNetPeer === 'online';
}

export interface AgentNetPeerReconnectWaits {
  /**
   * Resolves once `stillWaiting()` is false at a notify, or after `timeoutMs`; never rejects. The caller checks the
   * outcome itself (its usual availability check, and whether its connection and account are still current).
   */
  wait(deviceId: string, stillWaiting: () => boolean, timeoutMs?: number): Promise<void>;
  /** Something about this device (or, without one, about every device) may have changed. */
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
