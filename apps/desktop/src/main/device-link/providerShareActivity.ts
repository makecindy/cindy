import { isByokProviderId, runtimeCustomProviderId } from '@cindy/model-providers';
import { app } from 'electron';

import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { getAuthState, getDeviceId } from '../authManager.js';
import { createLogger } from '../logger.js';
import { getBaseOfficialCatalog } from '../maker-host/active-catalog.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { listCustomProviders } from '../maker-host/custom-provider-store.js';
import { remoteAccessProviderId } from '../maker-host/mergedProviderPool.js';
import { isProviderShareSourceBlocked } from '../maker-host/remote-provider-access-store.js';
import { readCreatedSubscriptionProvidersIfReadable } from '../subscription-accounts/placement.js';
import { ownedProviderShareSource } from './agentNetSharing.js';
import { providerShareActivity, type ProviderShareActivity } from './providerShareActivityCore.js';
import { providerShareOwnerKey } from './providerShareApi.js';
import {
  getProviderShareHostCompleteSnapshot, getProviderShareHostLoadedSnapshot, getProviderShareHostUnpreparedShares,
  onProviderShareHostChanged, refreshProviderShareHost,
} from './providerShareHost.js';
import { createProviderShareOpenLinks } from './providerShareOpenLinksCore.js';
import { getProviderShareUsageStore, installProviderShareUsageStore } from './providerShareUsageStore.js';

const SNAPSHOT_WAIT_MS = 20_000;
const log = createLogger('provider-share:activity');

const links = createProviderShareOpenLinks({
  filePath: () => ownerScopedUserDataPath('provider-share-open-links.json'),
  scopeKey: activeOwnerScopeKey,
  ownerKey: () => providerShareOwnerKey(),
  log,
});

export const openProviderShare = links.open;
export const providerShareOpenedSinceCheck = links.openedSinceCheck;

function confirmedShares() {
  const since = links.unconfirmedSince();
  return getProviderShareHostCompleteSnapshot(since) ?? getProviderShareHostUnpreparedShares(since);
}

export function recordOpenProviderShareLinks(): void {
  const shares = confirmedShares();
  if (shares) links.record(shares);
}

async function hasLocalRecord(): Promise<boolean> {
  if (getActiveAppSession().mode === 'local') return false;
  try {
    if (links.mayBeOpen()) return true;
    const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
    return await store.hasPresentMembers(providerShareOwnerKey(), getDeviceId());
  } catch (error) {
    log.warn('share records on this computer could not be read', { error: String(error) });
    return true;
  }
}

async function refreshSnapshot(limitMs: number): Promise<void> {
  const loaded = Promise.withResolvers<void>();
  const check = () => { if (confirmedShares()) loaded.resolve(); };
  const ask = () => refreshProviderShareHost('host-switch').then(check);
  const stop = onProviderShareHostChanged(check, { refreshed: true });
  const timer = setTimeout(loaded.resolve, limitMs);
  try {
    void ask().then(() => links.unconfirmedSince() ? ask() : undefined).catch(() => undefined);
    await loaded.promise;
  } finally {
    clearTimeout(timer);
    stop();
  }
}

async function readRemovedProviders(): Promise<(providerId: string) => boolean> {
  try {
    const created = readCreatedSubscriptionProvidersIfReadable();
    if (!created) return () => false;
    const [views, custom] = await Promise.all([
      getDesktopProviderService().listProviders({ allowSideEffects: false, snapshotOnly: true, includeMediaReadiness: false }),
      listCustomProviders(),
    ]);
    const listed = new Map(views.map(provider => [provider.id, provider.removed === true]));
    const known = new Set([...Object.keys(created), ...custom.map(provider => runtimeCustomProviderId(provider.id)),
      ...getBaseOfficialCatalog().providers.map(provider => provider.id)]);
    return providerId => {
      const here = remoteAccessProviderId(providerId);
      return listed.get(here) ?? listed.get(providerId)
        ?? !(known.has(here) || known.has(providerId) || isByokProviderId(providerId) || pluginEngineKeyFromProviderId(providerId));
    };
  } catch (error) {
    log.warn('providers could not be read, so none counts as removed', { error: String(error) });
    return () => false;
  }
}

export async function readProviderShareActivity(limitMs = SNAPSHOT_WAIT_MS): Promise<ProviderShareActivity> {
  if (getAuthState().isAuthenticated) await refreshSnapshot(limitMs);
  recordOpenProviderShareLinks();
  links.checked();
  if (links.unconfirmedSince()) return 'sharing';
  const confirmed = confirmedShares();
  const shares = confirmed ?? getProviderShareHostLoadedSnapshot() ?? [];
  const removed = shares.length ? await readRemovedProviders() : () => false;
  return providerShareActivity({
    shares,
    complete: confirmed !== null,
    withdrawn: share => removed(share.providerId)
      || isProviderShareSourceBlocked(share.providerId, () => ownedProviderShareSource(share.shareId)),
    recorded: await hasLocalRecord(),
  });
}
