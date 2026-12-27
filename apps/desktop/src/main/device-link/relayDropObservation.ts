import { classifyRemoteDrop, type DeviceLinkDrop } from '@cindy/device-link';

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

export interface AgentNetUplinkDrop {
  closeCode: number | null;
  unanswered: boolean;
  onlineForMs: number;
}

const RECENT_RELAY_DROP_MS = 30_000;

export function uplinkDrop(event: AgentNetUplinkDrop): Omit<DeviceLinkDrop, 'agoMs'> {
  const local = event.unanswered ? 'heartbeat-lost' as const : event.closeCode === null ? 'local-restart' as const : null;
  return {
    cause: local ?? classifyRemoteDrop(event.closeCode ?? undefined),
    closeCode: local ? null : event.closeCode,
    onlineForMs: event.onlineForMs,
    encrypted: true,
  };
}

function explains(layer: RelayLayer): boolean {
  return !!layer.drop && (!layer.online || layer.drop.agoMs <= RECENT_RELAY_DROP_MS);
}

export function selectRelayDrop(session: RelayLayer, uplink: RelayLayer | null): RelayDropObservation {
  if (session.drop && explains(session)) return { state: 'dropped', layer: 'session', drop: session.drop };
  if (!session.online) return { state: 'never-online' };
  if (uplink?.drop && explains(uplink)) return { state: 'dropped', layer: 'uplink', drop: uplink.drop };
  return { state: uplink && !uplink.online ? 'never-online' : 'online' };
}
