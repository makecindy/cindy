import { parseSharedTaskPeer } from '@cindy/device-link';
import { subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { subscribeMobileAgentNetPreferences } from './agentNetPreferences';
import { mobileAgentNetSession } from './agentNetRuntime';
import { mobileAgentNetSharingEnabled } from './agentNetSharing';
import { subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';

const hostsSeenConnected = new Set<string>();
const readyListeners = new Set<(peer: string) => void>();
const resetListeners = new Set<() => void>();

function resetSharedTaskHostSessions(): void {
  hostsSeenConnected.clear();
  for (const listener of resetListeners) listener();
}
subscribeMobileAuthOwner(resetSharedTaskHostSessions);
subscribeMobileAgentNetPreferences(resetSharedTaskHostSessions);
subscribeSelfHostedRelayRoute(resetSharedTaskHostSessions);

export function noteSharedTaskHostSessionReady(peer: string): void {
  if (parseSharedTaskPeer(peer)?.role !== 'host') return;
  hostsSeenConnected.add(peer);
  for (const listener of readyListeners) listener(peer);
}

export function onSharedTaskHostSessionReady(listener: (peer: string) => void): () => void {
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
}

export function onSharedTaskHostSessionsReset(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => { resetListeners.delete(listener); };
}

export function forgetSharedTaskHostSessions(isGone: (peer: string) => boolean): void {
  for (const peer of hostsSeenConnected) if (isGone(peer)) hostsSeenConnected.delete(peer);
}

export function isSharedTaskHostSessionLost(peer: string): boolean {
  return mobileAgentNetSharingEnabled() && hostsSeenConnected.has(peer) && !mobileAgentNetSession(peer);
}
