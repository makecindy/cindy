import type { ProviderView } from '@cindy/model-providers';
import { connectionArtworkFields, resolveProviderLogoKind } from '@cindy/model-providers/branding';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { remoteAccessProviderId } from '../maker-host/mergedProviderPool.js';
import { readProviderConnectionIcons } from '../maker-host/provider-presentation-store.js';
import { readModelGroupSourceCatalog, readStoredModelGroupsConfig, requireStoredAutoReserves } from '../model-groups/store.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { sanitizeModelGroupReservePercent } from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createRemoteModelAccessStore } from './remoteModelAccessCore.js';
import {
  autoRouteIdForProviderReserve,
  requireHostShareReserve,
  resolveEffectiveHostShareReserve,
  resolveEffectiveHostedReservePercent,
} from './providerShareReserveCore.js';

const remoteModelAccessReader = createRemoteModelAccessStore({
  filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
  scopeKey: () => activeOwnerScopeKey(),
});

const CATALOG_WAIT_MS = 2_000;
const CATALOG_MISSING_LOG_INTERVAL_MS = 60_000;
const log = desktopMakerLogger.child('provider-share-reserve');
let catalogMissingLoggedAt = -Infinity;

function localProviderDefinition(providerId: string): Pick<ProviderView, 'id' | 'logoKind' | 'routing'> | undefined {
  const pool = resolveSubscriptionPoolProvider(providerId);
  const saved = getActiveCatalog().providers.find(entry => entry.id === providerId);
  const provider = pool && !pool.apiKey ? { id: pool.kind, routing: {} } : saved;
  if (!provider || saved?.source === 'organization') return undefined;
  return saved?.source === 'user' ? { ...provider, ...connectionArtworkFields(readProviderConnectionIcons()[providerId]) } : provider;
}

function autoRouteFor(providerId: string): { autoRouteId: string | null; known: boolean } {
  const canonicalId = remoteAccessProviderId(providerId);
  const catalog = readModelGroupSourceCatalog();
  if (pluginEngineKeyFromProviderId(canonicalId)) {
    const engine = catalog?.pluginEngines?.find(entry => entry.providerId === canonicalId);
    return { autoRouteId: autoRouteIdForProviderReserve(canonicalId, undefined, engine), known: true };
  }
  const provider = catalog ? catalog.views.find(entry => entry.id === canonicalId) : localProviderDefinition(canonicalId);
  return {
    autoRouteId: autoRouteIdForProviderReserve(canonicalId, provider),
    known: catalog !== null || provider !== undefined || resolveProviderLogoKind(canonicalId) !== null,
  };
}

async function waitForCatalog(refreshCatalog: () => Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    refreshCatalog().catch(() => undefined),
    new Promise<void>(resolve => { timer = setTimeout(resolve, CATALOG_WAIT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

function logCatalogMissing(): void {
  const now = performance.now();
  if (now - catalogMissingLoggedAt < CATALOG_MISSING_LOG_INTERVAL_MS) return;
  catalogMissingLoggedAt = now;
  log.warn('sending without a smart routing reserve; the model catalog is not loaded', { code: 'MODEL_CATALOG_NOT_LOADED' });
}

export function readInheritedAutoReservePercent(providerId: string): number {
  try {
    const { autoRouteId } = autoRouteFor(providerId);
    if (!autoRouteId) return 0;
    return sanitizeModelGroupReservePercent(readStoredModelGroupsConfig().autoReservePercent?.[autoRouteId]) ?? 0;
  } catch {
    return 0;
  }
}

export async function requireInheritedAutoReservePercent(providerId: string, refreshCatalog?: () => Promise<unknown>): Promise<number> {
  if (Object.keys(requireStoredAutoReserves()).length === 0) return 0;
  if (refreshCatalog && !autoRouteFor(providerId).known) await waitForCatalog(refreshCatalog);
  const { autoRouteId, known } = autoRouteFor(providerId);
  if (!known) logCatalogMissing();
  if (!autoRouteId) return 0;
  const saved = requireStoredAutoReserves()[autoRouteId] ?? 0;
  const reserve = saved === 0 ? 0 : sanitizeModelGroupReservePercent(saved);
  if (reserve === undefined) throw new Error('[RESERVE_SETTING_UNREADABLE] Saved smart routing reserve is unreadable');
  return reserve;
}

export function readHostProviderShareReserve(providerId: string): number {
  const inherited = readInheritedAutoReservePercent(providerId);
  try {
    const rule = remoteModelAccessReader.read(providerId);
    if (rule.shareReservePercentUnreadable) return inherited;
    return resolveEffectiveHostShareReserve(rule.shareReservePercent, inherited);
  } catch {
    return inherited;
  }
}

export async function requireDesktopHostedReservePercent(input: {
  providerId: string;
  controllerReserve?: number;
  guest: boolean;
  refreshCatalog?: () => Promise<unknown>;
}): Promise<number | undefined> {
  return resolveEffectiveHostedReservePercent({
    hostReserve: await requireHostShareReserve(
      remoteModelAccessReader.read(input.providerId), () => requireInheritedAutoReservePercent(input.providerId, input.refreshCatalog),
    ),
    controllerReserve: input.controllerReserve,
    guest: input.guest,
  });
}

export function resolveDesktopHostedReservePercent(input: {
  providerId: string;
  controllerReserve?: number;
  guest: boolean;
}): number | undefined {
  return resolveEffectiveHostedReservePercent({
    hostReserve: readHostProviderShareReserve(input.providerId),
    controllerReserve: input.controllerReserve,
    guest: input.guest,
  });
}
