import type { PeerLinks } from '@cindy/agent-net';

import type { DeviceLinkPeerLinksSnapshot } from '../../shared/deviceLinkIpc';

export type PeerLinksEventSource = Pick<
  PeerLinks,
  'onPeerStreamAccepted' | 'onPeerPathChanged' | 'onPeerTransportReset' | 'onPeerRouteStateChanged' | 'onStatusChange'
>;

export interface PeerLinksPushScheduler {
  schedule(): void;
  attach(client: PeerLinksEventSource): void;
  dispose(): void;
}

const DEFAULT_DEBOUNCE_MS = 250;

export function peerLinksStructureKey(snapshot: DeviceLinkPeerLinksSnapshot): string {
  const relayProtocol = `${snapshot.relayProtocol ?? '-'}|${snapshot.relayTransport ?? '-'}`;
  const links = snapshot.links
    .map((link) => `${link.deviceId}|${link.path}|${link.open ? 1 : 0}|${link.encrypted ?? '-'}`)
    .sort()
    .join('\n');
  const routes = (snapshot.agentNetRoutes ?? [])
    .map((route) => {
      const extras = route.pathPreference !== undefined || route.directRttMs !== undefined || route.relayRttMs !== undefined
        ? `|${route.pathPreference ?? 'auto'}|${route.directRttMs != null ? 1 : 0}|${route.relayRttMs != null ? 1 : 0}`
        : '';
      const peerLeg = route.peerRelayVia ? `|${route.peerRelayVia}` : '';
      const directLeg = route.directTransport ? `|${route.directTransport}` : '';
      return `${route.deviceId}|${route.path}${extras}${peerLeg}${directLeg}`;
    })
    .sort()
    .join('\n');
  return `${relayProtocol}\n${links}\n\n${routes}`;
}

export function createPeerLinksPushScheduler(opts: {
  snapshot: () => DeviceLinkPeerLinksSnapshot;
  broadcast: (snapshot: DeviceLinkPeerLinksSnapshot) => void;
  debounceMs?: number;
}): PeerLinksPushScheduler {
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastKey: string | null = null;
  let detach: Array<() => void> = [];

  const fire = (): void => {
    timer = null;
    const snapshot = opts.snapshot();
    const key = peerLinksStructureKey(snapshot);
    if (key === lastKey) return;
    lastKey = key;
    opts.broadcast(snapshot);
  };

  const schedule = (): void => {
    if (timer !== null) return;
    timer = setTimeout(fire, debounceMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const unsubscribeAll = (): void => {
    for (const off of detach) off();
    detach = [];
  };

  return {
    schedule,
    attach(client) {
      unsubscribeAll();
      detach = [
        client.onPeerStreamAccepted(schedule),
        client.onPeerPathChanged(schedule),
        client.onPeerTransportReset(schedule),
        client.onPeerRouteStateChanged(schedule),
        client.onStatusChange(schedule),
      ];
    },
    dispose() {
      unsubscribeAll();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      lastKey = null;
    },
  };
}
