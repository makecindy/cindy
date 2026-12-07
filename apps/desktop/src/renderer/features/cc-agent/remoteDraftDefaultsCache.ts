import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { RemoteDraftDefaults } from './deviceLinkDraftDefaults';

// Defaults are host preferences, never inferred from running/recent sessions.
// Keep successful reads across page mounts; changing account/runtime drops them.
let owner = getDataOwnerGeneration();
const cache = new Map<string, RemoteDraftDefaults | null>();
const selectedAgentKindCache = new Map<string, AgentKind>();

function currentCache() {
  if (!isDataOwnerGenerationCurrent(owner)) {
    cache.clear();
    selectedAgentKindCache.clear();
    owner = getDataOwnerGeneration();
  }
  return cache;
}

export function getRemoteDraftDefaults(deviceId: string, agent: string): RemoteDraftDefaults | null | undefined {
  return currentCache().get(`${deviceId}:${agent}`);
}

export function getCachedRemoteSelectedAgentKind(deviceId: string): AgentKind | undefined {
  currentCache();
  return selectedAgentKindCache.get(deviceId);
}

export function isUnpublishedRemoteDraftDefaults(value: RemoteDraftDefaults | null): boolean {
  return value !== null && Object.keys(value).length === 0;
}

export function getRemoteDraftEngineConfirmation(deviceId: string, value: RemoteDraftDefaults | null) {
  return {
    deviceId,
    selectedAgentKind: value?.selectedAgentKind,
    ...(isUnpublishedRemoteDraftDefaults(value) ? { unpublished: true as const } : {}),
  };
}

export function rememberRemoteDraftDefaults(
  deviceId: string,
  agent: string,
  value: RemoteDraftDefaults | null,
  transaction?: { deviceId: string; status: string; enabled?: boolean } | null,
  scope: 'all' | 'slot' | 'engine' = 'all',
): boolean {
  // Pull, push and inline handoff must obey the same pending-write boundary.
  if (transaction?.deviceId === deviceId && transaction.status !== 'committed'
    && value?.worktreeEnabled !== transaction.enabled) return false;
  // {} means the host renderer has not published its preferences yet.
  if (isUnpublishedRemoteDraftDefaults(value)) return false;
  const defaults = currentCache();
  const { selectedAgentKind, ...slot } = value ?? {};
  if (scope !== 'engine') defaults.set(`${deviceId}:${agent}`, selectedAgentKind === undefined ? value : slot);
  if (scope !== 'slot') {
    if (selectedAgentKind) selectedAgentKindCache.set(deviceId, selectedAgentKind);
    else selectedAgentKindCache.delete(deviceId);
  }
  return true;
}

export function forgetRemoteDraftDefaults(deviceId: string): void {
  for (const key of currentCache().keys()) {
    if (key.startsWith(`${deviceId}:`)) cache.delete(key);
  }
  selectedAgentKindCache.delete(deviceId);
}
