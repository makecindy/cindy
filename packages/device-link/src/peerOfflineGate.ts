export const PEER_OFFLINE_PROBE_BASE_MS = 15_000;
export const PEER_OFFLINE_PROBE_MAX_MS = 120_000;

interface GateState {
  probes: number;
  nextProbeAt: number;
}

export type PeerOfflineGateDecision = 'open' | 'probe' | 'blocked';

export class PeerOfflineGate {
  private readonly peers = new Map<string, GateState>();

  constructor(private readonly now: () => number) {}

  markOffline(deviceId: string): void {
    if (this.peers.has(deviceId)) return;
    this.peers.set(deviceId, { probes: 0, nextProbeAt: this.now() + PEER_OFFLINE_PROBE_BASE_MS });
  }

  markReachable(deviceId: string): boolean {
    return this.peers.delete(deviceId);
  }

  clear(): void {
    this.peers.clear();
  }

  isGated(deviceId: string): boolean {
    return this.peers.has(deviceId);
  }

  admit(deviceId: string): PeerOfflineGateDecision {
    const state = this.peers.get(deviceId);
    if (!state) return 'open';
    const now = this.now();
    if (now < state.nextProbeAt) return 'blocked';
    state.probes += 1;
    state.nextProbeAt = now + Math.min(
      PEER_OFFLINE_PROBE_MAX_MS,
      PEER_OFFLINE_PROBE_BASE_MS * 2 ** state.probes,
    );
    return 'probe';
  }
}
