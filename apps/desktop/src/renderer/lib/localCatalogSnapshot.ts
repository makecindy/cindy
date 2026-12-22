import type { ProviderView } from '@cindy/model-providers';
import { createLogger } from '@/lib/logger';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import {
  getModelVisibilityInitializationFailure,
  migrateModelVisibilityDefaults,
} from '@/state/modelVisibilityPrefs';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  getLocalCatalogFailure,
  setLocalCatalogFailure,
  type LocalCatalogFailureReason,
} from './localCatalogLoadState';
import { extractIpcError } from '@/utils/ipcError';
import {
  beginLocalCapabilitiesRefresh,
  commitLocalCapabilitiesSnapshot,
  isLocalCapabilitiesRefreshCurrent,
  loadLocalCapabilitiesSnapshot,
} from '@/hooks/useAgentCapabilities';
import {
  beginProvidersRefresh,
  commitProvidersSnapshot,
  failProvidersRefresh,
  getCachedProvidersSnapshot,
  isProvidersRefreshCurrent,
  loadProvidersSnapshot,
  type ProvidersSnapshot,
} from '@/lib/providersSnapshotStore';

export function withSubscriptionDisplayModels(provider: ProviderView): ProviderView {
  const models = provider.subscriptionDisplayModels;
  return !provider.removed && models && Object.values(models).some(entries => entries?.length)
    ? { ...provider, models, connected: true, subscriptionReadUnavailable: true }
    : provider;
}

const log = createLogger('localCatalogSnapshot');
let refreshGeneration = 0;
let refreshOwner = getDataOwnerGeneration();
let scheduleRefresh = createCoalescedRefresh<boolean>();
const RECOVERY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000] as const;
const NETWORK_RECOVERY_DELAYS_MS = [...RECOVERY_DELAYS_MS, ...Array<number>(10).fill(60_000)];
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
let recoveryAttempt = 0;
let recoveryOwners = 0;
let byokRetryAt = 0;
let recoveringOwner: DataOwnerGeneration | undefined;

function isRecoveryVisible(): boolean {
  return document.visibilityState === 'visible' && !isWindowHidden();
}

function mayRecover(owner: DataOwnerGeneration): boolean {
  return recoveryOwners > 0 && isDataOwnerGenerationCurrent(owner) && isRecoveryVisible();
}

async function recover(owner: DataOwnerGeneration): Promise<void> {
  if (recoveringOwner === owner || !mayRecover(owner)) return;
  recoveringOwner = owner;
  try {
    await refreshSnapshot(true);
  } finally {
    if (recoveringOwner === owner) recoveringOwner = undefined;
  }
}

function cancelRecovery(): void {
  clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
}

function scheduleRecovery(owner: DataOwnerGeneration, network: boolean): void {
  const delays: readonly number[] = network ? NETWORK_RECOVERY_DELAYS_MS : RECOVERY_DELAYS_MS;
  if (!mayRecover(owner) || recoveryAttempt >= delays.length) return;
  cancelRecovery();
  recoveryTimer = setTimeout(() => {
    recoveryTimer = undefined;
    if (!mayRecover(owner)) return;
    recoveryAttempt += 1;
    void recover(owner);
  }, delays[recoveryAttempt]);
}

function scheduleByokRecovery(owner: DataOwnerGeneration): void {
  if (recoveryTimer !== undefined || !mayRecover(owner)) return;
  recoveryTimer = setTimeout(() => {
    recoveryTimer = undefined;
    void recover(owner);
  }, Math.max(0, byokRetryAt - Date.now()));
}

function failed(owner: DataOwnerGeneration, reason: LocalCatalogFailureReason): void {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  setLocalCatalogFailure(owner, reason);
  if (reason === 'catalog-unavailable' && getCachedProvidersSnapshot()?.byokReadUnavailable) {
    byokRetryAt = Date.now() + 60_000;
    scheduleByokRecovery(owner);
  } else if (reason !== 'preferences-corrupt') scheduleRecovery(owner, reason === 'catalog-unavailable');
}

function isUnavailableSubscription(provider: ProvidersSnapshot['providers'][number]): boolean {
  return !provider.suspended && !provider.removed && provider.subscriptionReadUnavailable === true;
}

function hasUnavailableSubscription(snapshot: ProvidersSnapshot | null): boolean {
  return snapshot?.providers.some(isUnavailableSubscription) ?? false;
}

function hasRecoveredSubscription(previous: ProvidersSnapshot | null, next: ProvidersSnapshot): boolean {
  if (!previous || previous.dataOwnerId !== next.dataOwnerId
    || previous.ownerGeneration !== next.ownerGeneration) return false;
  const previouslyUnavailable = new Map(previous.providers.filter(isUnavailableSubscription)
    .map(provider => [provider.id, provider.connected]));
  return next.providers.some(provider => {
    if (!provider.connected || provider.suspended || provider.removed) return false;
    const wasConnected = previouslyUnavailable.get(provider.id);
    return wasConnected !== undefined && (!wasConnected || !provider.subscriptionReadUnavailable);
  });
}

function requestNetworkRestoredRefresh(): void {
  const maker = window.electronAPI?.maker;
  if (typeof maker?.requestProviderModelsAutoRefresh !== 'function') return;
  Promise.resolve(maker.requestProviderModelsAutoRefresh('network-restored')).catch(() => {});
}

export function startLocalCatalogRecovery(): () => void {
  if (!recoveryOwners) recoveryAttempt = 0;
  recoveryOwners += 1;
  const retry = (): void => {
    if (!isRecoveryVisible()) return;
    const owner = getDataOwnerGeneration();
    if (recoveringOwner === owner) return;
    const snapshot = getCachedProvidersSnapshot();
    if (snapshot?.byokReadUnavailable && snapshot.ownerGeneration === owner.generation) {
      scheduleByokRecovery(owner);
      return;
    }
    if (getLocalCatalogFailure() || (owner.dataOwnerId && (!snapshot
      || snapshot.ownerGeneration !== owner.generation || hasUnavailableSubscription(snapshot)))) {
      recoveryAttempt = 0;
      void recover(owner);
    }
  };
  const onVisibilityChange = (): void => {
    if (isRecoveryVisible()) retry();
    else cancelRecovery();
  };
  const onOnline = (): void => {
    if (!isRecoveryVisible()) return;
    requestNetworkRestoredRefresh();
    retry();
  };
  window.addEventListener('focus', retry);
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisibilityChange);
  const offNativeVisibility = window.electronAPI?.onWindowHiddenChange?.(onVisibilityChange);
  const cached = getCachedProvidersSnapshot();
  if (cached?.byokReadUnavailable && cached.ownerGeneration === getDataOwnerGeneration().generation) scheduleByokRecovery(getDataOwnerGeneration());
  else if (hasUnavailableSubscription(cached)) scheduleRecovery(getDataOwnerGeneration(), true);
  return () => {
    recoveryOwners -= 1;
    window.removeEventListener('focus', retry);
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    offNativeVisibility?.();
    if (!recoveryOwners) cancelRecovery();
  };
}

export async function refreshLocalCatalogSnapshot(): Promise<boolean> {
  recoveryAttempt = 0;
  return refreshSnapshot();
}

async function refreshSnapshot(automatic = false): Promise<boolean> {
  cancelRecovery();
  const owner = getDataOwnerGeneration();
  if (owner !== refreshOwner) {
    refreshOwner = owner;
    scheduleRefresh = createCoalescedRefresh<boolean>();
  }
  const generation = ++refreshGeneration;
  const providersGeneration = beginProvidersRefresh();
  const capabilitiesGeneration = beginLocalCapabilitiesRefresh();

  return scheduleRefresh(async () => {
    if (generation !== refreshGeneration || (automatic && !mayRecover(owner))) return false;
    try {
      const results = await Promise.allSettled([
        loadProvidersSnapshot(),
        loadLocalCapabilitiesSnapshot(),
      ]);
      const [providerResult, capabilitiesResult] = results;
      if (providerResult.status === 'rejected') throw providerResult.reason;
      if (capabilitiesResult.status === 'rejected') throw capabilitiesResult.reason;
      const providers = providerResult.value;
      const capabilities = capabilitiesResult.value;
      const isCurrent = (): boolean => refreshGeneration === generation
        && isProvidersRefreshCurrent(providersGeneration, providers)
        && isLocalCapabilitiesRefreshCurrent(capabilitiesGeneration);
      if (!isCurrent()) {
        if (refreshGeneration === generation) failed(owner, 'owner-pending');
        return false;
      }
      const initialized = await migrateModelVisibilityDefaults(
        providers.dataOwnerId,
        providers.ownerGeneration,
        providers.providers,
        isCurrent,
      );
      if (!isCurrent()) {
        if (refreshGeneration === generation) failed(owner, 'owner-pending');
        failProvidersRefresh(providersGeneration);
        return false;
      }
      if (!initialized) {
        failProvidersRefresh(providersGeneration);
        failed(owner, getModelVisibilityInitializationFailure(providers.dataOwnerId, providers.ownerGeneration)
          ?? 'preferences-unavailable');
        return false;
      }

      const recovered = hasRecoveredSubscription(getCachedProvidersSnapshot(), providers);
      commitLocalCapabilitiesSnapshot(capabilitiesGeneration, capabilities);
      commitProvidersSnapshot(providersGeneration, providers);
      setLocalCatalogFailure(owner, null);
      if (providers.byokReadUnavailable) {
        byokRetryAt = Date.now() + 60_000;
        scheduleByokRecovery(owner);
      } else if (hasUnavailableSubscription(providers)) scheduleRecovery(owner, true);
      else recoveryAttempt = 0;
      if (recovered && (!automatic || isRecoveryVisible())) requestNetworkRestoredRefresh();
      return true;
    } catch (error) {
      if (refreshGeneration === generation) {
        failProvidersRefresh(providersGeneration);
        if (isDataOwnerGenerationCurrent(owner)) {
          log.warn('local catalog snapshot refresh failed; keeping last valid snapshot', {
            code: extractIpcError(error)?.code ?? 'UNKNOWN',
          });
          failed(owner, 'catalog-unavailable');
        }
      }
      return false;
    }
  });
}

export async function preloadLocalCatalogSnapshot(): Promise<void> {
  const owner = getDataOwnerGeneration();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (await refreshLocalCatalogSnapshot()) return;
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (isDataOwnerGenerationCurrent(owner)) {
    log.warn('local catalog snapshot preload failed after 3 attempts');
  }
}
