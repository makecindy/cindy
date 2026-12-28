import type { RelayDropped } from '@cindy/agent-net';
import { classifyRemoteDrop, type DeviceLinkClient, type DeviceLinkDrop } from '@cindy/device-link';

export interface RelayLayer {
  online: boolean;
  drop: DeviceLinkDrop | null;
}

export type RelayDropObservation =
  | { state: 'delegated' }
  | { state: 'unavailable' }
  | { state: 'stopped' }
  | { state: 'online' }
  | { state: 'never-online' }
  | { state: 'dropped'; layer: 'session' | 'uplink'; drop: DeviceLinkDrop };

const RECENT_RELAY_DROP_MS = 30_000;

export function uplinkDrop(event: RelayDropped): DeviceLinkDrop {
  return {
    cause: event.localReason ?? classifyRemoteDrop(event.closeCode ?? undefined, event.serverReason ?? undefined),
    closeCode: event.closeCode,
    onlineForMs: event.onlineForMs,
    agoMs: event.agoMs,
    encrypted: true,
  };
}

function dropped(layer: 'session' | 'uplink', drop: DeviceLinkDrop): RelayDropObservation {
  return { state: 'dropped', layer, drop };
}

export function selectRelayDrop(session: RelayLayer, uplink: RelayLayer | null): RelayDropObservation {
  if (!session.online) return session.drop ? dropped('session', session.drop) : { state: 'never-online' };
  if (uplink && !uplink.online && uplink.drop) return dropped('uplink', uplink.drop);
  const recentSession = session.drop && session.drop.agoMs <= RECENT_RELAY_DROP_MS ? session.drop : null;
  const recentUplink = uplink?.drop && uplink.drop.agoMs <= RECENT_RELAY_DROP_MS ? uplink.drop : null;
  if (recentUplink && (!recentSession || recentUplink.agoMs < recentSession.agoMs)) return dropped('uplink', recentUplink);
  if (recentSession) return dropped('session', recentSession);
  return { state: uplink && !uplink.online ? 'never-online' : 'online' };
}

type PrimaryRelay = Pick<DeviceLinkClient, 'connectionFor' | 'getStatus' | 'getLastDrop'>;

export function trackPrimaryRelay(
  current: () => PrimaryRelay | null,
  deviceId: string,
  uplink: () => RelayLayer | null,
  delegated: () => boolean = () => false,
): () => RelayDropObservation | null {
  const primary = current();
  const wasDelegated = delegated();
  const owns = () => !primary || primary.connectionFor(deviceId) === primary;
  const owned = owns();
  return () => {
    if (delegated() !== wasDelegated) return null;
    if (wasDelegated) return { state: 'delegated' };
    if (!owned || current() !== primary || !owns()) return null;
    if (!primary) return { state: 'unavailable' };
    const status = primary.getStatus();
    if (status === 'stopped') return { state: 'stopped' };
    return selectRelayDrop({ online: status === 'online', drop: primary.getLastDrop() }, uplink());
  };
}
