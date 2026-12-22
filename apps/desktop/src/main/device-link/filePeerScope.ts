import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from './broadcast-tap';

const peers = new Map<string, symbol>();
export function captureFilePeerScope(peer: string): () => boolean {
  const owner = captureDataOwnerBroadcastScope();
  let token = peers.get(peer);
  if (!token) peers.set(peer, (token = Symbol()));
  return () => peers.get(peer) === token && isDataOwnerBroadcastScopeCurrent(owner);
}
export function invalidateFilePeerScopes(peer?: string): void {
  if (peer) peers.delete(peer);
  else peers.clear();
}
