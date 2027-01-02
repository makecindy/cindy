import { parseSharedTaskPeer } from '@cindy/device-link';
import type { SharedTaskHostSessionState } from '../../shared/deviceLinkIpc.js';

export function createSharedTaskHostSessionNotifier(deps: {
  isAvailable(peer: string): boolean;
  isStopped(): boolean;
  notify(state: SharedTaskHostSessionState): void;
}): (peer: string) => void {
  return (peer) => {
    if (parseSharedTaskPeer(peer)?.role !== 'host') return;
    queueMicrotask(() => {
      if (!deps.isStopped()) deps.notify({ deviceId: peer, connected: deps.isAvailable(peer) });
    });
  };
}
