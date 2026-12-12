import type { ProviderView } from '@cindy/model-providers';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

interface ProvidersRefreshToken {
  generation: number;
  owner: DataOwnerGeneration;
}

export interface ProvidersSnapshot {
  dataOwnerId: string | null;
  ownerGeneration: number;
  providers: ProviderView[];
  providerOrder: string[];
  byokReadUnavailable?: boolean;
  disabledProviders?: Record<string, boolean>;
  hiddenProviders?: Record<string, boolean>;
}

let cachedProviders: ProvidersSnapshot | null = null;
let providersGeneration = 0;
let failedRefresh: ProvidersRefreshToken | null = null;
const providerListeners = new Set<(snapshot: ProvidersSnapshot | null) => void>();

export function hasProvidersSnapshotLoadFailed(): boolean {
  return failedRefresh !== null && isProvidersRefreshCurrent(failedRefresh);
}

export function failProvidersRefresh(token: ProvidersRefreshToken): void {
  if (!isProvidersRefreshCurrent(token)) return;
  failedRefresh = token;
  for (const listener of providerListeners) listener(getCachedProvidersSnapshot());
}

export function getCachedProvidersSnapshot(): ProvidersSnapshot | null {
  const { dataOwnerId } = getDataOwnerGeneration();
  return cachedProviders?.dataOwnerId === dataOwnerId ? cachedProviders : null;
}

export function subscribeProvidersSnapshot(
  listener: (snapshot: ProvidersSnapshot | null) => void,
): () => void {
  providerListeners.add(listener);
  return () => providerListeners.delete(listener);
}

export function invalidateProvidersSnapshot(): void {
  failedRefresh = null;
  cachedProviders = null;
  providersGeneration += 1;
  for (const listener of providerListeners) listener(null);
}

export function beginProvidersRefresh(): ProvidersRefreshToken {
  const wasFailed = hasProvidersSnapshotLoadFailed();
  failedRefresh = null;
  providersGeneration += 1;
  if (wasFailed) {
    for (const listener of providerListeners) listener(getCachedProvidersSnapshot());
  }
  return {
    generation: providersGeneration,
    owner: getDataOwnerGeneration(),
  };
}

export async function loadProvidersSnapshot(): Promise<ProvidersSnapshot> {
  const result = await window.electronAPI.maker.listProviders();
  return {
    dataOwnerId: result.dataOwnerId,
    ownerGeneration: result.ownerGeneration,
    providers: result.providers,
    ...(result.byokReadUnavailable ? { byokReadUnavailable: true } : {}),
    providerOrder: result.providerOrder,
    disabledProviders: result.disabledProviders,
    hiddenProviders: result.hiddenProviders,
  };
}

export function isProvidersRefreshCurrent(
  token: ProvidersRefreshToken,
  snapshot?: ProvidersSnapshot,
): boolean {
  return (
    providersGeneration === token.generation
    && isDataOwnerGenerationCurrent(token.owner)
    && (snapshot === undefined || snapshot.dataOwnerId === token.owner.dataOwnerId)
  );
}

export function commitProvidersSnapshot(
  token: ProvidersRefreshToken,
  next: ProvidersSnapshot,
): boolean {
  if (!isProvidersRefreshCurrent(token, next)) return false;
  failedRefresh = null;
  cachedProviders = next;
  for (const listener of providerListeners) listener(next);
  return true;
}

export const __testing = {
  reset(): void {
    failedRefresh = null;
    cachedProviders = null;
    providersGeneration = 0;
  },
};
