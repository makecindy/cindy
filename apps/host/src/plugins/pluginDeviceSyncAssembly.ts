import type { HostPluginDeviceSync, HostPluginSyncLink } from './pluginDeviceSyncCore.js';

export interface HostPluginSyncLinkHandle {
  receive(peer: string, payload: unknown): void;
  peerClosed(peer: string): void;
  changed(): void;
  detach(): void;
}

let attachedLink: HostPluginSyncLink | null = null;
let attachedSync: HostPluginDeviceSync | null = null;

export function attachHostPluginSyncLink(link: HostPluginSyncLink): HostPluginSyncLinkHandle {
  if (attachedLink) attachedSync?.disconnect(attachedLink);
  attachedLink = link;
  attachedSync?.connect(link);
  const sync = () => (attachedLink === link ? attachedSync : null);
  return {
    receive: (peer, payload) => sync()?.receive(peer, payload),
    peerClosed: peer => sync()?.peerClosed(peer),
    changed: () => sync()?.refresh(),
    detach() {
      if (attachedLink !== link) return;
      attachedLink = null;
      attachedSync?.disconnect(link);
    },
  };
}

export function attachHostPluginDeviceSync(next: HostPluginDeviceSync): () => void {
  if (attachedSync && attachedLink) attachedSync.disconnect(attachedLink);
  attachedSync = next;
  if (attachedLink) next.connect(attachedLink);
  return () => {
    if (attachedSync !== next) return;
    attachedSync = null;
    if (attachedLink) next.disconnect(attachedLink);
  };
}
