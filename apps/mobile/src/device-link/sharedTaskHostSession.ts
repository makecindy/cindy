import { parseSharedTaskPeer } from '@cindy/device-link';
import { mobileAgentNetSession } from './agentNetRuntime';

const hostsSeenConnected = new Set<string>();
const listeners = new Set<(peer: string) => void>();

export function noteSharedTaskHostSessionReady(peer: string): void {
  if (parseSharedTaskPeer(peer)?.role !== 'host') return;
  hostsSeenConnected.add(peer);
  for (const listener of listeners) listener(peer);
}

export function onSharedTaskHostSessionReady(listener: (peer: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isSharedTaskHostSessionLost(peer: string): boolean {
  return hostsSeenConnected.has(peer) && !mobileAgentNetSession(peer);
}
