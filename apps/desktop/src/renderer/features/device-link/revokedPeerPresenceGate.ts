const RETRY_MS = [15_000, 60_000, 300_000];
const DENIAL_COOLDOWN_MS = [60_000, 300_000, 900_000, 1_800_000];

type Peer = {
  deviceId: string;
  name: string;
  online: boolean;
  remoteControlEnabled: boolean;
  busy?: boolean;
  remoteDesktopEnabled?: boolean;
  appVersion?: string | null;
};

type Verification = {
  name: string;
  available: boolean;
  denials: number;
  failures: number;
  notBefore: number;
  pending: boolean;
  token?: number;
  timer?: ReturnType<typeof setTimeout>;
};

export function createRevokedPeerPresenceGate(deps: {
  canProbe(id: string): boolean;
  probe(id: string, current: () => boolean): Promise<'granted' | 'denied' | 'transient' | 'cancelled'>;
  restored(id: string, name: string): void;
  release(id: string): void;
}) {
  const peers = new Map<string, Verification>();
  const presence = new Map<string, { revision: number; metadata: string }>();
  let revision = 0;
  let nextProbeToken = 0;
  const jitter = (delay: number) => Math.round(delay * (0.85 + Math.random() * 0.3));

  function cancel(id: string, peer: Verification, release: boolean) {
    clearTimeout(peer.timer);
    peer.timer = undefined;
    peer.pending = false;
    const active = peer.token !== undefined;
    peer.token = undefined;
    if (active && release) deps.release(id);
  }

  function denied(id: string, peer: Verification) {
    peer.token = undefined;
    peer.failures = 0;
    const delay = DENIAL_COOLDOWN_MS[Math.min(peer.denials++, DENIAL_COOLDOWN_MS.length - 1)]!;
    peer.notBefore = Date.now() + jitter(delay);
    if (peer.pending) request(id, peer);
  }

  function request(id: string, peer: Verification) {
    if (!peer.available || peer.failures > RETRY_MS.length || !deps.canProbe(id)) return;
    peer.pending = true;
    if (peer.token !== undefined || peer.timer !== undefined) return;
    const delay = peer.notBefore - Date.now();
    if (delay > 0) {
      peer.timer = setTimeout(() => {
        peer.timer = undefined;
        if (peers.get(id) === peer) request(id, peer);
      }, delay);
      return;
    }
    peer.pending = false;
    const token = ++nextProbeToken;
    peer.token = token;
    const current = () => peers.get(id)?.token === token && deps.canProbe(id);
    void deps.probe(id, current).then(outcome => {
      if (!current()) return;
      peer.token = undefined;
      if (outcome === 'granted') {
        peers.delete(id);
        deps.restored(id, peer.name);
      } else if (outcome === 'denied') {
        denied(id, peer);
      } else if (outcome === 'transient') {
        const retry = RETRY_MS[peer.failures++];
        if (retry !== undefined) {
          peer.notBefore = Date.now() + jitter(retry);
          request(id, peer);
        }
      }
    });
  }

  function suspend(id: string, reconnect = false) {
    const peer = peers.get(id);
    if (!peer) return;
    cancel(id, peer, true);
    peer.available = false;
    peer.failures = 0;
    if (!peer.denials) peer.notBefore = 0;
    if (reconnect) peer.notBefore = Math.max(peer.notBefore, Date.now() + jitter(60_000));
  }

  return {
    revoke(id: string, hydrated: boolean) {
      const existing = peers.get(id);
      if (existing) {
        if (existing.token !== undefined) denied(id, existing);
        else if (existing.timer !== undefined && existing.failures > 0) cancel(id, existing, false);
        return;
      }
      peers.set(id, {
        name: id, available: !hydrated, denials: 0, failures: 0, notBefore: 0, pending: false,
      });
    },
    directoryRevision: () => revision,
    verifying: (id: string) => peers.get(id)?.token !== undefined,
    observe(device: Peer, directoryRevision?: number) {
      const id = device.deviceId;
      const previous = presence.get(id);
      if (directoryRevision !== undefined && previous && previous.revision > directoryRevision) return;
      const metadata = JSON.stringify([device.name, !!device.busy, !!device.remoteDesktopEnabled, device.appVersion ?? '']);
      if (directoryRevision === undefined || !previous) {
        presence.delete(id);
        if (presence.size >= 1024) presence.delete(presence.keys().next().value!);
        presence.set(id, { revision: ++revision, metadata });
      }
      const peer = peers.get(id);
      if (!peer) return;
      if (!device.online || !device.remoteControlEnabled) {
        suspend(id);
        return;
      }
      peer.name = device.name;
      const wasAvailable = peer.available;
      peer.available = true;
      const retryStalled = peer.pending && peer.token === undefined && peer.timer === undefined;
      if (!wasAvailable || retryStalled || (directoryRevision === undefined && (!previous || previous.metadata === metadata))) {
        request(id, peer);
      }
    },
    suspend,
    clear(id: string, release = false) {
      const peer = peers.get(id);
      if (peer) cancel(id, peer, release);
      peers.delete(id);
    },
    reset() {
      for (const [id, peer] of peers) cancel(id, peer, true);
      peers.clear();
      presence.clear();
    },
  };
}
