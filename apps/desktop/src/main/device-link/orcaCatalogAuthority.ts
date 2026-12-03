import type { PeerLinks } from '@cindy/agent-net';
import { isScopedPeer } from '@cindy/device-link';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../shared/controlledModelCatalog.js';
import { PROVIDER_GROUP_IPC } from '../../shared/providerGroup.js';

const CATALOG_CHANGE_CHANNELS = new Set([
  'maker:provider:changed', 'maker:agents:changed', CONTROLLED_MODEL_CATALOG_CHANGED,
  PROVIDER_GROUP_IPC.CHANGED,
]);
const MAX_TRACKED_PEERS = 256;

/** Binds a successful response to the target's current route, or discards it if authority changed during the query. */
export type BindOrcaCatalogTarget = (deviceId: string) => (() => boolean) | null;

/** Passively fence an Orca lookup by the same account connection and target authority. */
export function createOrcaCatalogAuthority(ports: {
  readClient(): PeerLinks | null | undefined;
  targetAllowed(deviceId: string): boolean;
}) {
  let sequence = 0;
  let resetAt = 0;
  const changedAt = new Map<string, number>();
  const attached = new WeakSet<PeerLinks>();

  function noteChanged(peer: string): void {
    if (isScopedPeer(peer)) return;
    if (!changedAt.has(peer) && changedAt.size >= MAX_TRACKED_PEERS) {
      changedAt.clear();
      resetAt = ++sequence;
    }
    changedAt.set(peer, ++sequence);
  }

  function capture(): BindOrcaCatalogTarget {
    const client = ports.readClient();
    if (!client) return () => null;
    const epoch = client.getConnectionEpoch();
    const since = sequence;
    if (!attached.has(client)) {
      attached.add(client);
      client.onFrame(frame => {
        if (!frame.src || ports.readClient() !== client) return;
        if (frame.kind === 'link-close') noteChanged(frame.src);
        if (frame.kind === 'push') {
          const payload = frame.payload as { channel?: string } | undefined;
          if (payload?.channel && CATALOG_CHANGE_CHANNELS.has(payload.channel)) noteChanged(frame.src);
        }
      });
      client.onPresenceChanged(value => {
        if (ports.readClient() === client && (!value.online || value.remoteControlEnabled === false)) {
          noteChanged(value.deviceId);
        }
      });
      client.onPeerRouteStateChanged(change => {
        if (ports.readClient() === client && change.state === 'offline') noteChanged(change.deviceId);
      });
    }
    return peer => {
      const current = () => ports.readClient() === client && epoch === client.getConnectionEpoch() &&
        since >= resetAt && since >= (changedAt.get(peer) ?? 0) &&
        !isScopedPeer(peer) && !client.isOutboundExplicitlyClosed(peer);
      if (!current()) return null;
      const connection = client.connectionFor(peer);
      const routeEpoch = connection.getConnectionEpoch();
      const generation = client.getPeerLinkGeneration(peer);
      return () => current() && connection === client.connectionFor(peer) &&
        connection.getConnectionEpoch() === routeEpoch && client.getPeerLinkGeneration(peer) === generation &&
        ports.targetAllowed(peer);
    };
  }

  return { capture, noteChanged };
}
