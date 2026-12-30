import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import { withPiGoogleAiUltra, type PiBundledGoogleAiUltraModel } from './pi-google-ai-ultra-catalog.js';
import { piGoogleAiUltraAuthFile } from './pi-google-ai-ultra.desktop.js';
import { getReadyBinaryPath } from '../agent-binaries/index.js';
import { getCachedPiGoogleAiUltraModels, readPiGoogleAiUltraModels } from './piNativeProvidersCore.js';
import { listEvaluationModels } from '../cindy-evaluate/models.js';
import { createXaiProviderTokenReader } from './xaiProviderToken.js';
import { createCatalogCache } from './catalogCache.js';
import { isModelContextLimitCustomized, readModelContextLimits } from './model-context-limit-store.js';
import { requestCodexApiModelProbe } from './codex-api-model-capabilities.js';
import { readModelPriceOverrideView } from '../usage/modelPriceOverrideStore.js';
import { readProviderPresentation, readProviderConnectionIcons } from './provider-presentation-store.js';
import { projectSubscriptionFastPolicy } from './subscription-fast-policy.js';
import { filterLegacyGptContextProfiles } from './legacy-context-profiles.js';
import { subscriptionAccountState, isXaiSubscriptionProviderId, resetSubscriptionAccountCaches } from './subscription-account-auth.js';

import { app, net } from 'electron';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { subscriptionProviderAccountKeys, hasConnectedSubscriptionPool, hasUnavailableSubscriptionPoolAccount, isSubscriptionPoolReadUnreachable, lastConfirmedSubscriptionModelsAt, refreshSubscriptionPool,
  refreshSubscriptionPoolCodexModels,
  readSubscriptionPoolCodexModels,
  readSubscriptionPoolClaudeModels,
  refreshSubscriptionPoolClaudeModels, isStandaloneApiKeyPoolConnection,
  resetDefaultSubscriptionCodexDiscovery } from '../subscription-accounts/runtime.js';
import { readPool } from '../subscription-accounts/store.js';
import { apiKeyPoolMembers } from '../subscription-accounts/apiKeyMembers.js';
import { subscriptionProviderContainerName } from '../../shared/subscriptionProviderName.js';
import {
  accountProviderId,
  providerAccounts,
  readCreatedSubscriptionProviders,
  readCreatedSubscriptionProvidersIfReadable,
  readMergedProviderAccount,
  detachMissingProviders,
  restoreAutoMergedLegacyCodexAccounts,
  resolveSubscriptionPoolProvider,
} from '../subscription-accounts/placement.js';
import { setMergedProviderPoolResolver } from './mergedProviderPool.js';
import {
  BUNDLED_CATALOG,
  compareModelRegistryRevisions,
  decideModelRegistrySnapshot,
  DEFAULT_REMOTE_CATALOG_BUDGET_MS,
  loadCatalog,
  loadCatalogWithSource,
  parseCatalog,
  isModelDisabled,
  isProviderDisabled,
  runtimeCustomProviderId,
  storedCustomProviderId,
  xaiAccountKey,
  type Catalog,
  type CatalogCapabilityEvidence,
  type CatalogIO,
  type CatalogLoadResult,
  type CatalogRemoteEtag,
  type CatalogSourceConfig,
  type ConditionalFetchTextResult,
} from '@cindy/model-providers';

import { createLogger } from '../logger.js';
import { codexAccountState, codexAccountHome } from './codex-account-auth.desktop.js';
import { codexAccountDisplayKey } from './codex-auth-identity.js';
import { readNativeCodexTokens } from '../subscription-accounts/nativeCli.js';
import { getCodexHome } from './codex-home-path.js';
import { publishSubscriptionPoolProviders as publishSubscriptionPoolProvidersWith } from './subscriptionPoolCatalog.js';
import { getDesktopProviderModelAccessCatalog, projectDesktopSubscriptionPoolCatalog as projectSubscriptionPoolCatalog } from './subscriptionPoolCatalog.desktop.js';
import { setGuestProviderModelCatalogReader } from './guest-provider-route-store.js';
import { listReadyProviderMediaModels } from '../cindy-media/providerMediaRuntime.js';
import { speechModels } from '../voice-conversation/models.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import {
  filterEnabledGatewayMediaModels,
  isMediaModelExecutable,
} from '../model-access/mediaModels.js';
import { hasCustomProviderCredential } from './provider-connection-state.js';
import { getBaseUrl } from '../manifestService.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getBuildClientEndpoint, getClientEndpoint } from '../clientEndpointsService.js';
import {
  commitActiveCatalogSnapshot,
  clearDiscoveredProviderModels,
  getActiveCatalog,
  getXdGatewayModels,
  getModelPlaneWarnings,
  setActiveCatalog,
  setCustomProviderConfigs,
  setCustomProviders,
  setDiscoveredCodexModels,
  setLocalCatalogOverrides,
  setSubscriptionPoolProviders,
} from './active-catalog.js';
import { readModelCatalogOverrides } from './model-catalog-override-store.js';
import {
  readCodexDiscoveredModels,
  readCodexDiscoveredModelsForAuthRefresh,
} from './codex-model-discovery.js';
import {
  hasAnthropicDiscoveredModels,
  loadAnthropicModelsFromDiskCache,
  refreshAnthropicModelsFromProbe,
  requestAnthropicModelProbe,
} from './model-discovery/anthropic.js';
import {
  clearXaiDiscoveredModels,
  loadXaiModelsFromDiskCache,
  refreshXaiModelsFromHttp,
} from './model-discovery/xai.js';
import { createProviderService, type ConnectionReadOptions, type ProviderService } from './provider-service.js';
import { readModelDisableOverrides, setProviderDisabled } from './model-disable-store.js';
import { listCustomProvidersWithSecureHeaders } from './custom-provider-header-secrets.js';
import { updateCustomProviderIfUnchanged } from './custom-provider-store.js';
import { migrateManagedOllamaProvider } from '../local-model-runtime/managedOllamaProvider.js';
import { migrateLocalConnectProvider } from '../../shared/localConnectHarness.js';
import {
  setCustomProviderKeyReader,
  setCustomProviderHeaderReader,
  setOAuthTokenReader,
  setProviderOAuthTokenReader,
  setProviderViewsReader,
  type OAuthTokenReader,
  type ProviderOAuthTokenReadOptions,
} from './provider-route.js';
import { setDiagnosticsKeyReader, setDiagnosticsOAuthTokenReader } from './provider-diagnostics.js';
import {
  configureGenericOAuth,
  hasGenericOAuthLogin,
  readGenericOAuthAccessToken,
  resetGenericOAuthMemoryCache,
} from './generic-oauth.desktop.js';
import {
  genericOAuthSecretIo,
  addProviderSecretsClearedListener,
} from '../secrets/providerSecretStore.js';
import { readClaudeApiKey, desktopCodexAuthAdapter } from './auth-adapters.js';
import {
  getProviderSecretStore,
  readCustomProviderHeaders,
  readCustomProviderKey,
} from '../secrets/providerSecretStore.js';
import { hasClaudeNativeLogin, hasClaudeNativeLoginUnbound } from './claude-native-auth.js';
import { peekClaudeCliLoginStatus } from './claude-native-cli-status.js';
import { readClaudeCliLoginStatus } from './claude-native-cli.desktop.js';
import {
  getGrokAccessToken,
  hasGrokOAuthLogin,
  grokAccountIdentity,
  recoverGrokAuthAfterRejection,
  resetGrokOAuthMemoryCache,
} from './grok-oauth-login.desktop.js';
import {
  notifyOpenAiMediaCredentialChanged,
  refreshOpenAiMediaModels,
} from './model-discovery/openai-media.js';
import { clearXaiMediaModels } from './model-discovery/xai-media.js';
import { organizationProviderLogoKind } from '../organizationProviderLogo.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { getAuthState } from '../authManager.js';
import { getCindyAiProviderName, getCindyAiProviderLogoKind } from '../cindyAiProviderName.js';
import { getActiveAppSession, activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { filterProviderCatalogForAccount } from './provider-access-policy.js';
import { getAppCapabilities } from '../appCapabilities.js';
import {
  claimDetectedNativeProviderAuth,
  getNativeProviderAuthSource,
  isNativeProviderAuthBound,
  isNativeProviderAuthRevoked,
  migrateLegacyNativeProviderAuthBindings,
} from './nativeProviderAuthBinding.js';
import { hasLegacyOwnerNamespaceClaim } from '../ownerNamespaceMigration.js';
import { broadcastReferenceModelPricing, setReferencePricingDisplayProviders } from '../usage/referenceModelPricing.js';

const log = createLogger('provider-service');
const MAX_CATALOG_RESPONSE_BYTES = 16 * 1024 * 1024;

function readResponseEtag(headers: Record<string, string | string[]> | undefined): string | null {
  const raw = headers?.etag;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function fetchConditionalText(
  url: string,
  timeoutMs: number,
  options?: { ifNoneMatch?: string | null },
): Promise<ConditionalFetchTextResult> {
  return new Promise<ConditionalFetchTextResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    try {
      const request = net.request(url);
      request.setHeader('Cache-Control', 'no-store');
      if (options?.ifNoneMatch) {
        request.setHeader('If-None-Match', options.ifNoneMatch);
      }
      const decoder = new StringDecoder('utf8');
      let body = '';
      let bodyBytes = 0;
      const abort = (message: string) => settle(() => {
        body = '';
        reject(new Error(message));
        request.abort();
      });
      timer = setTimeout(() => abort('catalog fetch timeout'), timeoutMs);

      request.on('response', (response) => {
        response.on('error', (err) => settle(() => reject(err)));
        response.on('aborted', () => abort('catalog response aborted'));
        if (settled) return;
        const etag = readResponseEtag(response.headers);
        if (response.statusCode === 304) {
          response.on('data', () => {});
          settle(() => resolve({ status: 'not-modified', etag }));
          return;
        }
        if (response.statusCode !== 200) {
          abort(`catalog fetch HTTP ${response.statusCode}`);
          return;
        }
        response.on('data', (chunk) => {
          if (settled) return;
          bodyBytes += chunk.byteLength;
          if (bodyBytes > MAX_CATALOG_RESPONSE_BYTES) {
            abort('catalog response too large');
            return;
          }
          body += decoder.write(chunk);
        });
        response.on('end', () => {
          if (settled) return;
          settle(() => resolve({ status: 'ok', text: body + decoder.end(), etag }));
        });
      });
      request.on('error', (err) => settle(() => reject(err)));
      request.end();
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    }
  });
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const result = await fetchConditionalText(url, timeoutMs);
  if (result.status !== 'ok') {
    throw new Error(`catalog fetch HTTP 304`);
  }
  return result.text;
}

const { catalogLkgEnvelope, catalogLkgPath, catalogLkgTemporaryPath, readCatalogLkg, replaceCatalogLkgFile, selectCatalogLkgSnapshot, serializeCatalogLkgWrite, writeCatalogLkg } = createCatalogCache(() => app.getPath('userData'));

const io: CatalogIO = {
  fetchText,
  fetchConditionalText,
  readCache: readCatalogLkg,
  writeCache: writeCatalogLkg,
  async readFile(p) {
    try {
      return await fsp.readFile(p, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  },
  log: (level, msg, meta) => log[level](msg, meta),
};

function buildSource(): CatalogSourceConfig {
  const explicitUrl = process.env.XDT_MODELS_URL;
  const baseUrl = getClientEndpoint('modelAccessApiBaseUrl');
  const usesBuildRealm = baseUrl === getBuildClientEndpoint('modelAccessApiBaseUrl');
  return {
    url: explicitUrl,
    localPath: process.env.XDT_MODELS_PATH,
    baseUrl,
    fallbackBaseUrl: !usesBuildRealm ? undefined : getBaseUrl(),
    remoteBudgetMs: DEFAULT_REMOTE_CATALOG_BUDGET_MS,
    disableFetch: process.env.XDT_DISABLE_MODELS_FETCH === '1',
  };
}

function catalogSourceKey(source: CatalogSourceConfig): string {
  return JSON.stringify({
    url: source.url ?? null,
    localPath: source.localPath ?? null,
    baseUrl: source.baseUrl ?? null,
    fallbackBaseUrl: source.fallbackBaseUrl ?? null,
    disableFetch: source.disableFetch ?? false,
  });
}

async function cleanupLegacyCatalogCache(): Promise<void> {
  const file = path.join(app.getPath('userData'), 'provider-catalog-cache.json');
  for (const p of [file, `${file}.tmp`]) {
    try {
      await fsp.rm(p, { force: true });
    } catch {
    }
  }
}

export interface ActiveCatalogRefreshResult {
  catalog: Catalog;
  changed: boolean;
}

let activeLoaded = false;
let activeInflight: Promise<Catalog> | null = null;
let catalogRefreshInflight: {
  sourceKey: string;
  promise: Promise<ActiveCatalogRefreshResult>;
} | null = null;
let activeCatalogSourceKey: string | null = null;
let activeCatalogRemoteEtag: (CatalogRemoteEtag & { sourceKey: string }) | null = null;
let endpointReloadGeneration = 0;
let endpointReloadInflight: {
  sourceKey: string;
  promise: Promise<Catalog>;
} | null = null;

const readXaiProviderOAuthToken = createXaiProviderTokenReader({
  getGrokAccessToken: (...args) => getGrokAccessToken(...args),
  recoverGrokAuthAfterRejection: (...args) => recoverGrokAuthAfterRejection(...args),
});

function handleProviderSecretsCleared(): void {
  resetGenericOAuthMemoryCache();
  resetGrokOAuthMemoryCache();
  resetSubscriptionAccountCaches();
  clearDiscoveredProviderModels();
  clearXaiDiscoveredModels();
  clearXaiMediaModels();
  notifyOpenAiMediaCredentialChanged();
}

export function ensureActiveCatalogLoaded(): Promise<Catalog> {
  setCustomProviderKeyReader(readCustomProviderKey);
  setCustomProviderHeaderReader(readCustomProviderHeaders);
  setProviderOAuthTokenReader((providerId, agent, options) => {
    if (isXaiSubscriptionProviderId(providerId)) return readXaiProviderOAuthToken(options, providerId);
    return null;
  });
  setDiagnosticsKeyReader(readCustomProviderKey);
  configureGenericOAuth({
    storage: genericOAuthSecretIo,
    openExternal: async (url) => {
      const { shell } = await import('electron');
      await shell.openExternal(url);
    },
  });
  addProviderSecretsClearedListener(handleProviderSecretsCleared);
  const readOAuthToken: OAuthTokenReader = (providerId, captureTiming) => {
    const provider = getActiveCatalog().providers.find((p) => p.id === providerId);
    const storageProviderId =
      provider?.source === 'user' ? storedCustomProviderId(providerId) : providerId;
    return readGenericOAuthAccessToken(storageProviderId, provider?.auth.oauth, captureTiming);
  };
  setOAuthTokenReader(readOAuthToken);
  setDiagnosticsOAuthTokenReader(readOAuthToken);
  const providerService = getDesktopProviderService();
  setProviderViewsReader(() =>
    providerService.listProviders({
      allowSideEffects: false,
      catalog: getActiveCatalog(),
    }),
  );
  if (activeLoaded) {
    syncLocalCatalogOverridesIntoActiveCatalog();
    const activeCatalog = getActiveCatalog();
    logModelPlaneWarnings();
    return Promise.resolve(activeCatalog);
  }
  if (!activeInflight) {
    const source = { ...buildSource(), remoteBudgetMs: 2_500 };
    const sourceKey = catalogSourceKey(source);
    void cleanupLegacyCatalogCache();
    let authorityCatalog: CatalogLoadResult['authorityCatalog'] = null;
    let publishedPresets: CatalogLoadResult['publishedPresets'];
    let capabilityEvidence: CatalogCapabilityEvidence = 'fallback';
    let unverifiedXdMediaKinds: CatalogLoadResult['unverifiedXdMediaKinds'] = [
      'image',
      'video',
      'embedding',
    ];
    let loadedSource: CatalogLoadResult['source'] = 'bundled';
    let loadedRemoteEtag: CatalogRemoteEtag | null = null;
    activeInflight = loadCatalog(source, io, (result) => {
      authorityCatalog = result.authorityCatalog;
      publishedPresets = result.publishedPresets;
      capabilityEvidence = result.capabilityEvidence;
      unverifiedXdMediaKinds = result.unverifiedXdMediaKinds;
      loadedSource = result.source;
      loadedRemoteEtag = result.remoteEtag ?? null;
    })
      .then(async (catalog) => {
        activeCatalogSourceKey = sourceKey;
        activeCatalogRemoteEtag =
          loadedSource === 'remote' && capabilityEvidence === 'current' && loadedRemoteEtag
            ? { sourceKey, ...loadedRemoteEtag }
            : null;
        setActiveCatalog(catalog, { authorityCatalog, publishedPresets, capabilityEvidence, unverifiedXdMediaKinds });
        syncLocalCatalogOverridesIntoActiveCatalog();
        getActiveCatalog();
        logModelPlaneWarnings();
        broadcastReferenceModelPricing();
        try {
          const discovered = await readCodexDiscoveredModels();
          if (discovered !== null) setDiscoveredCodexModels(discovered);
        } catch {
        }
        if (readPool('anthropic')) {
          await refreshSubscriptionPool('anthropic').catch((err: unknown) => {
            log.warn('Claude subscription pool warm-up skipped during catalog load', { error: String(err) });
          });
        }
        if (isNativeProviderAuthBound('anthropic') || hasConnectedSubscriptionPool('anthropic')) {
          await readClaudeCliLoginStatus();
          await loadAnthropicModelsFromDiskCache();
        }
        await loadXaiModelsFromDiskCache();
        void refreshXaiModelsFromHttp();
        void refreshOpenAiMediaModels();
        warmPiGoogleAiUltraCatalog();
        activeLoaded = true;
        return catalog;
      })
      .finally(() => {
        activeInflight = null;
      });
  }
  return activeInflight;
}

export function reloadActiveCatalogForEndpointChange(): Promise<Catalog> {
  if (!activeLoaded) {
    return ensureActiveCatalogLoaded().then(() => reloadActiveCatalogForEndpointChange());
  }

  syncLocalCatalogOverridesIntoActiveCatalog();
  void refreshOpenAiMediaModels();

  const source = buildSource();
  const sourceKey = catalogSourceKey(source);
  if (endpointReloadInflight?.sourceKey === sourceKey) {
    return endpointReloadInflight.promise;
  }
  if (activeCatalogSourceKey === sourceKey && endpointReloadInflight === null) {
    return Promise.resolve(getActiveCatalog());
  }

  const generation = ++endpointReloadGeneration;
  activeCatalogSourceKey = null;
  activeCatalogRemoteEtag = null;
  setActiveCatalog(BUNDLED_CATALOG, { capabilityEvidence: 'fallback' });
  broadcastReferenceModelPricing();

  let authorityCatalog: CatalogLoadResult['authorityCatalog'] = null;
  let publishedPresets: CatalogLoadResult['publishedPresets'];
  let capabilityEvidence: CatalogCapabilityEvidence = 'fallback';
  let unverifiedXdMediaKinds: CatalogLoadResult['unverifiedXdMediaKinds'] = [
    'image',
    'video',
    'embedding',
  ];
  let loadedSource: CatalogLoadResult['source'] = 'bundled';
  let loadedRemoteEtag: CatalogRemoteEtag | null = null;
  const flight = loadCatalog(source, io, (result) => {
    authorityCatalog = result.authorityCatalog;
    publishedPresets = result.publishedPresets;
    capabilityEvidence = result.capabilityEvidence;
    unverifiedXdMediaKinds = result.unverifiedXdMediaKinds;
    loadedSource = result.source;
    loadedRemoteEtag = result.remoteEtag ?? null;
  })
    .then((catalog) => {
      if (
        endpointReloadGeneration !== generation ||
        catalogSourceKey(buildSource()) !== sourceKey
      ) {
        return getActiveCatalog();
      }
      activeCatalogSourceKey = sourceKey;
      activeCatalogRemoteEtag =
        loadedSource === 'remote' && capabilityEvidence === 'current' && loadedRemoteEtag
          ? { sourceKey, ...loadedRemoteEtag }
          : null;
      setActiveCatalog(catalog, { authorityCatalog, publishedPresets, capabilityEvidence, unverifiedXdMediaKinds });
      broadcastReferenceModelPricing();
      return getActiveCatalog();
    })
    .finally(() => {
      if (endpointReloadInflight?.promise === flight) {
        endpointReloadInflight = null;
      }
    });
  endpointReloadInflight = { sourceKey, promise: flight };
  return flight;
}

export async function refreshActiveCatalogFromSourceWithChange(): Promise<ActiveCatalogRefreshResult> {
  warmPiGoogleAiUltraCatalog();
  await ensureActiveCatalogLoaded();
  const baseSourceConfig = buildSource();
  if (baseSourceConfig.disableFetch && !baseSourceConfig.localPath) {
    throwIpcError(
      'MODEL_CATALOG_FETCH_DISABLED',
      '模型目录远程拉取未启用,本次未发起请求(若已设 XDT_DISABLE_MODELS_FETCH=1 请先移除)',
    );
  }
  const sourceKey = catalogSourceKey(baseSourceConfig);
  if (catalogRefreshInflight?.sourceKey === sourceKey) {
    return catalogRefreshInflight.promise;
  }
  const generation = endpointReloadGeneration;
  const sourceConfig: CatalogSourceConfig =
    activeCatalogRemoteEtag?.sourceKey === sourceKey
      ? {
          ...baseSourceConfig,
          conditionalEtag: {
            url: activeCatalogRemoteEtag.url,
            etag: activeCatalogRemoteEtag.etag,
          },
        }
      : baseSourceConfig;
  const flight = loadCatalogWithSource(sourceConfig, io)
    .then(({ catalog, authorityCatalog, publishedPresets, source, capabilityEvidence, unverifiedXdMediaKinds, notModified, remoteEtag }) => {
      if (source === 'bundled') {
        throw new Error('catalog refresh exhausted configured sources; keeping current snapshot');
      }
      if (
        endpointReloadGeneration !== generation ||
        activeCatalogSourceKey !== sourceKey ||
        catalogSourceKey(buildSource()) !== sourceKey
      ) {
        return { catalog: getActiveCatalog(), changed: false };
      }
      if (notModified) {
        if (remoteEtag) {
          activeCatalogRemoteEtag = { sourceKey, ...remoteEtag };
        }
        return { catalog: getActiveCatalog(), changed: false };
      }
      const nextRemoteEtag =
        source === 'remote' && capabilityEvidence === 'current' && remoteEtag
          ? { sourceKey, ...remoteEtag }
          : null;
      const currentRegistry = getActiveCatalog().modelRegistry;
      const incomingRegistry = catalog.modelRegistry;
      if (currentRegistry && incomingRegistry) {
        const relation = compareModelRegistryRevisions(incomingRegistry, currentRegistry);
        if (relation === 'older') {
          return { catalog: getActiveCatalog(), changed: false };
        }
        if (relation === 'same') {
          const changed = commitActiveCatalogSnapshot(catalog, {
            authorityCatalog,
            publishedPresets,
            capabilityEvidence,
            unverifiedXdMediaKinds,
          });
          activeCatalogRemoteEtag = nextRemoteEtag;
          return { catalog: getActiveCatalog(), changed };
        }
        if (relation === 'invalid-incoming') {
          log.warn('model registry updatedAt is invalid; rejecting', {
            incomingUpdatedAt: incomingRegistry.updatedAt,
            currentUpdatedAt: currentRegistry.updatedAt,
          });
          return { catalog: getActiveCatalog(), changed: false };
        }
        if (relation === 'conflict') {
          log.warn(
            'model registry republished the same revision with different content; rejecting',
            {
              incomingUpdatedAt: incomingRegistry.updatedAt,
              currentUpdatedAt: currentRegistry.updatedAt,
            },
          );
          return { catalog: getActiveCatalog(), changed: false };
        }
      }
      const changed = commitActiveCatalogSnapshot(catalog, {
        authorityCatalog,
        publishedPresets,
        capabilityEvidence,
        unverifiedXdMediaKinds,
      });
      activeCatalogRemoteEtag = nextRemoteEtag;
      const activeCatalog = getActiveCatalog();
      logModelPlaneWarnings();
      broadcastReferenceModelPricing();
      return { catalog: activeCatalog, changed };
    })
    .finally(() => {
      if (catalogRefreshInflight?.promise === flight) catalogRefreshInflight = null;
    });
  catalogRefreshInflight = { sourceKey, promise: flight };
  return flight;
}

export async function refreshActiveCatalogFromSource(): Promise<Catalog> {
  const { catalog } = await refreshActiveCatalogFromSourceWithChange();
  return catalog;
}

let lastSyncedOverridesJson: string | null = null;
let lastLoggedModelPlaneWarningsJson: string | null = null;

function logModelPlaneWarnings(): void {
  const warnings = getModelPlaneWarnings();
  if (warnings.length === 0) {
    lastLoggedModelPlaneWarningsJson = null;
    return;
  }
  const serialized = JSON.stringify(warnings);
  if (serialized === lastLoggedModelPlaneWarningsJson) return;
  lastLoggedModelPlaneWarningsJson = serialized;
  log.warn('model plane ignored inconsistent registry/local entries', {
    count: warnings.length,
    samples: warnings.slice(0, 5),
  });
}

export function syncLocalCatalogOverridesIntoActiveCatalog(): void {
  const overrides = readModelCatalogOverrides();
  const serialized = JSON.stringify(overrides);
  if (serialized === lastSyncedOverridesJson) return;
  lastSyncedOverridesJson = serialized;
  setLocalCatalogOverrides(overrides);
}

export async function refreshDiscoveredCodexModels(
  authenticated = true,
  shouldApply: () => boolean = () => true,
): Promise<void> {
  if (!shouldApply()) return;
  resetDefaultSubscriptionCodexDiscovery(authenticated);
  if (!authenticated) {
    if (shouldApply()) setDiscoveredCodexModels([]);
    return;
  }
  const discovered = await readCodexDiscoveredModelsForAuthRefresh();
  if (shouldApply()) setDiscoveredCodexModels(discovered);
}

let customProviderCatalogRefreshGeneration = 0;

let upgradeSplitRepair: (() => Promise<void>) | null = null;
export function setUpgradeSplitRepair(repair: (() => Promise<void>) | null): void {
  upgradeSplitRepair = repair;
}

export async function refreshCustomProvidersIntoCatalog(
  shouldApply: () => boolean = () => true,
): Promise<void> {
  if (!shouldApply()) {
    log.info('discarded stale custom provider catalog refresh');
    return;
  }
  const generation = ++customProviderCatalogRefreshGeneration;
  const owner = activeOwnerScopeKey();
  const isCurrent = (): boolean =>
    generation === customProviderCatalogRefreshGeneration && owner === activeOwnerScopeKey() && shouldApply();
  try {
    const configs = await listCustomProvidersWithSecureHeaders();
    if (!isCurrent()) {
      log.info('discarded stale custom provider catalog refresh');
      return;
    }
    const next = configs.map((config) => {
      const migrated =
        migrateManagedOllamaProvider(config) ?? migrateLocalConnectProvider(config);
      return migrated ?? config;
    });
    const persisted = await Promise.all(
      next.flatMap((config, index) => {
        const previous = configs[index];
        if (!previous || JSON.stringify(config.runtimes) === JSON.stringify(previous.runtimes)) {
          return [];
        }
        if (!isCurrent()) return [];
        return [
          updateCustomProviderIfUnchanged(previous.id, previous, config).catch((err: unknown) => {
            log.warn('persist migrated custom provider failed', {
              id: config.id,
              err: String(err),
            });
            return false;
          }),
        ];
      }),
    );
    if (!isCurrent()) {
      log.info('discarded stale custom provider catalog refresh after migration');
      return;
    }
    if (persisted.some((applied) => applied !== true)) {
      const fresh = await listCustomProvidersWithSecureHeaders();
      if (!isCurrent()) {
        log.info('discarded stale custom provider catalog refresh after cas miss');
        return;
      }
      setCustomProviderConfigs(fresh);
      requestCodexApiModelProbe();
      log.info('custom providers merged into active catalog after cas miss', { count: fresh.length });
      return;
    }
    setCustomProviderConfigs(next);
    try {
      await restoreAutoMergedLegacyCodexAccounts(
        new Set(next.filter(config => config.auth?.method === 'oauth' && config.auth.native === 'codex')
          .map(config => config.id)),
        {
          disable: providerId => setProviderDisabled(providerId, true),
          isDisabled: providerId => readModelDisableOverrides().disabledProviders?.[providerId] === true,
          isCurrent,
        },
      );
      await detachMissingProviders(new Set(next.map(config => runtimeCustomProviderId(config.id))), () => {
        if (!isCurrent()) throw new Error('Provider list changed');
      });
    } catch {
      log.warn('restoring pooled subscription accounts did not complete');
    }
    if (isCurrent()) void upgradeSplitRepair?.();
    if (!isCurrent()) return;
    publishSubscriptionPoolProviders();
    requestCodexApiModelProbe();
    log.info('custom providers merged into active catalog', { count: next.length });
  } catch (err) {
    if (!isCurrent()) {
      log.info('discarded stale custom provider catalog refresh failure', {
        err: String(err),
      });
      return;
    }
    setCustomProviders([]);
    log.warn('failed to load custom providers; cleared current owner catalog snapshot', {
      err: String(err),
    });
  }
}

async function claimNativeProviderAuthOnRead(
  provider: 'anthropic',
  hasCredential: () => boolean,
  onClaimed?: () => void | Promise<void>,
  waitForClaimed = false,
): Promise<void> {
  try {
    if (!claimDetectedNativeProviderAuth(provider, hasCredential)) return;
    log.info('native provider credential auto-bound to current owner', { provider });
    const ownerAtClaim = getActiveAppSession();
    const notifyIfClaimStillCurrent = () => {
      const current = getActiveAppSession();
      if (
        current.generation !== ownerAtClaim.generation ||
        current.dataOwnerId !== ownerAtClaim.dataOwnerId
      ) {
        log.info('native provider claim broadcast skipped after owner change', {
          provider,
          claimedGeneration: ownerAtClaim.generation,
          currentGeneration: current.generation,
        });
        return;
      }
      notifyNativeProviderClaimed();
    };
    const claimedWork = onClaimed?.();
    if (waitForClaimed) {
      await claimedWork;
      notifyIfClaimStillCurrent();
      return;
    }
    if (claimedWork) {
      notifyIfClaimStillCurrent();
      void Promise.resolve(claimedWork).catch((err) => {
        log.warn('native provider post-claim work failed', { provider, error: String(err) });
      });
      return;
    }
    notifyIfClaimStillCurrent();
  } catch (err) {
    log.warn('native provider auth binding claim failed', { provider, error: String(err) });
  }
}

let anthropicClaimDiscoveryInflight: Promise<void> | null = null;

function refreshAnthropicCatalogAfterClaim(): Promise<void> {
  if (anthropicClaimDiscoveryInflight) return anthropicClaimDiscoveryInflight;

  const flight = (async () => {
    await loadAnthropicModelsFromDiskCache().catch(() => undefined);
    if (hasAnthropicDiscoveredModels()) requestAnthropicModelProbe();
    else await refreshAnthropicModelsFromProbe().catch(() => false);
  })();
  anthropicClaimDiscoveryInflight = flight;
  const clear = () => {
    if (anthropicClaimDiscoveryInflight === flight) {
      anthropicClaimDiscoveryInflight = null;
    }
  };
  void flight.then(clear, clear);
  return flight;
}

let nativeProviderClaimListener: (() => void) | null = null;

export function setNativeProviderClaimListener(listener: (() => void) | null): void {
  nativeProviderClaimListener = listener;
}

function notifyNativeProviderClaimed(): void {
  try {
    nativeProviderClaimListener?.();
  } catch (err) {
    log.warn('native provider claim broadcast failed', { error: String(err) });
  }
}

let lastWarmedPiUltraBinaryPath: string | null = null;
let lastWarmedPiUltraModels: readonly PiBundledGoogleAiUltraModel[] | undefined;

function piGoogleAiUltraCatalog(catalog: Catalog): Catalog {
  return withPiGoogleAiUltra(catalog, getCachedPiGoogleAiUltraModels(getReadyBinaryPath('pi')));
}

function piGoogleAiUltraCatalogSignature(
  catalog: Catalog,
  models?: readonly PiBundledGoogleAiUltraModel[],
): string {
  const provider = withPiGoogleAiUltra(catalog, models).providers.find(
    (item) => item.id === PI_GOOGLE_AI_ULTRA_PROVIDER,
  );
  return JSON.stringify(
    (provider?.models.pi ?? []).map((model) => [
      model.id,
      model.name,
      model.efforts ?? null,
      model.defaultEffort ?? null,
      model.contextWindow,
      model.maxOutput ?? null,
      model.reasoning ?? false,
      model.status ?? null,
      model.disabled ?? false,
    ]),
  );
}

export async function refreshPiGoogleAiUltraModels(): Promise<boolean> {
  const binary = getReadyBinaryPath('pi');
  if (!binary) return false;
  const models = await readPiGoogleAiUltraModels(binary);
  if (!models?.length || getReadyBinaryPath('pi') !== binary) return false;
  const catalog = getActiveCatalog();
  const before = piGoogleAiUltraCatalogSignature(catalog, lastWarmedPiUltraModels);
  const after = piGoogleAiUltraCatalogSignature(catalog, models);
  lastWarmedPiUltraBinaryPath = binary;
  lastWarmedPiUltraModels = models;
  return after !== before;
}

function warmPiGoogleAiUltraCatalog(): void {
  const binary = getReadyBinaryPath('pi');
  if (!binary || !piGoogleAiUltraAuthFile() || lastWarmedPiUltraBinaryPath === binary) return;
  lastWarmedPiUltraBinaryPath = binary;
  void readPiGoogleAiUltraModels(binary)
    .then((models) => {
      if (lastWarmedPiUltraBinaryPath !== binary || getReadyBinaryPath('pi') !== binary) return;
      if (!models?.length) {
        lastWarmedPiUltraBinaryPath = null;
        return;
      }
      const catalog = getActiveCatalog();
      const baseline = piGoogleAiUltraCatalogSignature(catalog, lastWarmedPiUltraModels);
      const after = piGoogleAiUltraCatalogSignature(catalog, models);
      lastWarmedPiUltraModels = models;
      if (after !== baseline) notifyNativeProviderClaimed();
    })
    .catch((err) => {
      log.warn('warmPiGoogleAiUltraCatalog failed', { error: err });
      if (lastWarmedPiUltraBinaryPath === binary) lastWarmedPiUltraBinaryPath = null;
    });
}

let singleton: ProviderService | null = null;

export function getDesktopSelectableCatalog(): Catalog {
  return filterLegacyGptContextProfiles(projectSubscriptionPoolCatalog(getDesktopSelectableBaseCatalog()));
}

function getDesktopSelectableBaseCatalog(): Catalog {
  return filterProviderCatalogForAccount(piGoogleAiUltraCatalog(getActiveCatalog()), {
    canUseCindyGateway: getAppCapabilities().canUseCindyGateway,
  });
}

export function publishSubscriptionPoolProviders(): void {
  publishSubscriptionPoolProvidersWith({
    readCreatedSubscriptionProvidersIfReadable,
    setSubscriptionPoolProviders,
    poolMembership: (kind, providerId) => {
      const pool = readPool(kind);
      const native = pool ? providerAccounts(kind, pool.accounts, providerId) : [];
      const api = kind === 'openai' ? apiKeyPoolMembers(providerId).length : 0;
      return {
        count: native.length + api,
        identities: native.map((account) => account.lastConfirmedIdentity),
      };
    },
    log,
  });
}

function subscriptionProvidersOfKind(kind: 'openai' | 'anthropic'): string[] {
  let created: string[] = [];
  try {
    created = Object.entries(readCreatedSubscriptionProviders())
      .filter(([, entry]) => entry.kind === kind).map(([id]) => id);
  } catch {
  }
  const legacy = kind === 'openai' ? Object.keys(readPool(kind)?.legacyCodexAccounts ?? {}) : [];
  return [...new Set([kind, ...created, ...legacy])];
}

let poolRefreshOwner = '';
const poolRefreshes = new Map<string, { flight?: Promise<void>; retryAt: number; failures: number }>();
function refreshProviderPool(providerId: string, wait: boolean, backgroundQuota = false): Promise<void> {
  const owner = activeOwnerScopeKey();
  if (poolRefreshOwner !== owner) {
    poolRefreshOwner = owner;
    poolRefreshes.clear();
  }
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref || !readPool(ref.kind)) return Promise.resolve();
  for (const id of poolRefreshes.keys()) if (!resolveSubscriptionPoolProvider(id)) poolRefreshes.delete(id);
  let entry = poolRefreshes.get(providerId);
  if (entry?.flight) return wait ? entry.flight : Promise.resolve();
  if (!wait && entry && Date.now() < entry.retryAt) return Promise.resolve();
  entry ??= { retryAt: 0, failures: 0 };
  poolRefreshes.set(providerId, entry);
  const slot = entry;
  const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner
    && poolRefreshes.get(providerId) === slot;
  const flight = Promise.resolve().then(async () => {
    if (!current()) return;
    const mode = backgroundQuota ? 'background' : false;
    await refreshSubscriptionPool(providerId, mode);
    if (!current()) return;
    if (ref.kind === 'openai') await refreshSubscriptionPoolCodexModels(false, providerId);
    else await refreshSubscriptionPoolClaudeModels(mode, providerId);
    if (current()) {
      slot.failures = 0;
      slot.retryAt = 0;
    }
  }).catch(() => {
    if (!current()) return;
    slot.failures = Math.min(slot.failures + 1, 6);
    slot.retryAt = Date.now() + Math.min(60_000, 3_000 * 2 ** (slot.failures - 1));
    log.warn('Subscription catalog refresh unavailable', { providerId });
  }).finally(() => {
    if (slot.flight === flight) {
      slot.flight = undefined;
      if (slot.failures === 0 && poolRefreshes.get(providerId) === slot) poolRefreshes.delete(providerId);
    }
  });
  slot.flight = flight;
  return wait ? flight : Promise.resolve();
}

function passiveProviderRead(options: ConnectionReadOptions, picker = options.pickerPoolsReady): boolean {
  return !!options.backgroundQuota || (!options.allowSideEffects && !options.waitForDiscovery
    && (picker === true || getDeviceLinkInvokeContext()?.channel === 'maker:provider:list'));
}

function refreshProviderPools(providerIds: readonly string[], options: ConnectionReadOptions, picker = false): Promise<void> {
  if (options.snapshotOnly) return Promise.resolve();
  return Promise.all(providerIds.map(id => {
    const kind = resolveSubscriptionPoolProvider(id)?.kind;
    const models = kind === 'openai' ? readSubscriptionPoolCodexModels(id) : readSubscriptionPoolClaudeModels(id);
    const connected = hasConnectedSubscriptionPool(id);
    if (connected && options.backgroundQuota?.resetProviders?.has(id)) return Promise.resolve();
    const hasSnapshot = (connected && !!models?.length) || lastConfirmedSubscriptionModelsAt(id) !== undefined;
    const wait = options.waitForDiscovery === true || (options.allowSideEffects && !hasSnapshot);
    return refreshProviderPool(id, wait, passiveProviderRead(options, picker));
  })).then(() => undefined);
}

setReferencePricingDisplayProviders(() => getDesktopProviderModelAccessCatalog().providers);

setMergedProviderPoolResolver((providerId) => {
  const merged = readMergedProviderAccount(providerId);
  const ref = merged ? resolveSubscriptionPoolProvider(providerId) : null;
  return ref && merged ? accountProviderId(ref.kind, merged) : undefined;
});

export function getDesktopProviderService(options: { allowSideEffects?: boolean } = {}): ProviderService {
  setGuestProviderModelCatalogReader(getDesktopProviderModelAccessCatalog);
  const authState = getAuthState();
  const ownerId = getActiveAppSession().dataOwnerId;
  if (
    options.allowSideEffects !== false &&
    authState.mode === 'cloud' &&
    ownerId &&
    authState.user?.id === ownerId &&
    hasLegacyOwnerNamespaceClaim(ownerId)
  ) {
    migrateLegacyNativeProviderAuthBindings(ownerId, {
      anthropic: hasClaudeNativeLoginUnbound(),
      openai: desktopCodexAuthAdapter.hasCodexOAuthLoginUnbound(),
      xai: getProviderSecretStore().has('xai'),
    });
  }
  if (singleton) return singleton;
  singleton = createProviderService({
    getModelContextLimits: readModelContextLimits,
    projectProvider: provider => {
      const xaiIdentity = provider.connected && (provider.id === 'xai' || provider.auth?.native === 'xai')
        ? (provider.subscriptionAccount?.identity
          ?? (provider.id === 'xai' ? (hasGrokOAuthLogin() ? grokAccountIdentity('xai') : undefined) : subscriptionAccountState(provider.id).identity))
        : undefined;
      const xaiKey = xaiIdentity ? xaiAccountKey(xaiIdentity) : undefined;
      const accountKeys = subscriptionProviderAccountKeys(provider.id)
        ?? (provider.connected && provider.openAiAccount?.accountKey ? [provider.openAiAccount.accountKey] : undefined)
        ?? (xaiKey ? [xaiKey] : undefined);
      const projected = { ...projectSubscriptionFastPolicy(provider),
        ...(accountKeys ? { subscriptionAccountKeys: accountKeys } : {}) };
      const mergedAccount = readMergedProviderAccount(provider.id);
      if (mergedAccount) {
        const ref = resolveSubscriptionPoolProvider(provider.id);
        return { ...projected, subscriptionPoolAlias: true,
          ...(ref ? { subscriptionPoolTarget: accountProviderId(ref.kind, mergedAccount) } : {}) };
      }
      const pool = resolveSubscriptionPoolProvider(provider.id);
      if (pool && readPool(pool.kind) && (!pool.apiKey || !isStandaloneApiKeyPoolConnection(provider.id))) {
        const storedPool = readPool(pool.kind)!;
        const native = providerAccounts(pool.kind, storedPool.accounts, provider.id);
        const apiCount = pool.kind === 'openai' ? apiKeyPoolMembers(provider.id).length : 0;
        const multiAccount = native.length + apiCount >= 2;
        const withPool = { ...projected, subscriptionAccountPool: pool.kind };
        if (multiAccount && !withPool.customName) {
          const cleaned = subscriptionProviderContainerName(
            withPool,
            native.map((account) => account.lastConfirmedIdentity),
          );
          if (cleaned && cleaned !== withPool.name) return { ...withPool, name: cleaned };
        }
        return withPool;
      }
      return projected;
    },
    getProviderConnectionIcons: readProviderConnectionIcons,
    getOrganizationProviderLogoKind: (provider) => {
      const state = getAuthState();
      return organizationProviderLogoKind(provider, state.mode === 'cloud' ? state.user : null);
    },
    getProviderPresentation: (providerId) => {
      const presentation = readProviderPresentation(providerId);
      if (providerId !== 'xd') return presentation;
      return {
        ...presentation,
        name: getCindyAiProviderName(),
        logoKind: getCindyAiProviderLogoKind(),
      };
    },
    getCatalog: getDesktopSelectableBaseCatalog,
    refreshPickerPools: (providers, options) => {
      if (!options.snapshotOnly) warmPiGoogleAiUltraCatalog();
      return refreshProviderPools(providers.map(provider => provider.id), options, true);
    },
    projectCatalog: (catalog, routingCatalog, include, includeLastConfirmed) => {
      const projected = projectSubscriptionPoolCatalog(piGoogleAiUltraCatalog(catalog), routingCatalog, include, includeLastConfirmed);
      return routingCatalog ? projected : filterLegacyGptContextProfiles(projected);
    },
    connection: {
      xd: () => getAppCapabilities().canUseCindyGateway && readClaudeApiKey() != null,
      anthropic: async (options) => {
        const { allowSideEffects, waitForDiscovery, snapshotOnly, includeBoundAccounts, pickerPoolsReady } = options;
        if (readPool('anthropic')) {
          if (!snapshotOnly && !pickerPoolsReady) {
            await refreshProviderPools(subscriptionProvidersOfKind('anthropic'), options);
          }
          return hasConnectedSubscriptionPool('anthropic', { includeBoundAccounts });
        }
        if (snapshotOnly) return hasClaudeNativeLogin();
        if (!isNativeProviderAuthBound('anthropic') && isNativeProviderAuthRevoked('anthropic')) return false;
        const passive = passiveProviderRead(options) && hasClaudeNativeLogin();
        await readClaudeCliLoginStatus({ maxAgeMs: passive ? 10 * 60_000 : 30_000,
          staleWhileRevalidate: !waitForDiscovery && (!allowSideEffects || peekClaudeCliLoginStatus() !== null) });
        if (!allowSideEffects) return hasClaudeNativeLogin();
        await claimNativeProviderAuthOnRead(
          'anthropic',
          hasClaudeNativeLoginUnbound,
          () => {
            return refreshAnthropicCatalogAfterClaim();
          },
          waitForDiscovery === true,
        );
        if (waitForDiscovery === true && anthropicClaimDiscoveryInflight) {
          await anthropicClaimDiscoveryInflight;
        }
        return hasClaudeNativeLogin();
      },
      openai: async (options) => {
        const { allowSideEffects, snapshotOnly, includeBoundAccounts, pickerPoolsReady } = options;
        if (readPool('openai')) {
          if (!snapshotOnly && !pickerPoolsReady) {
            await refreshProviderPools(subscriptionProvidersOfKind('openai'), options);
          }
          return hasConnectedSubscriptionPool('openai', { includeBoundAccounts });
        }
        return allowSideEffects ? desktopCodexAuthAdapter.hasCodexOAuthLogin() : desktopCodexAuthAdapter.hasCodexOAuthLoginReadOnly();
      },
      xai: () => hasGrokOAuthLogin(),
    },
    genericOAuthConnected: (providerId, options) => {
      if (providerId !== PI_GOOGLE_AI_ULTRA_PROVIDER) {
        return hasGenericOAuthLogin(storedCustomProviderId(providerId));
      }
      const connected = !!piGoogleAiUltraAuthFile();
      if (connected && options?.allowSideEffects && !options.snapshotOnly) {
        warmPiGoogleAiUltraCatalog();
      }
      return connected;
    },
    codexAccountConnected: (providerId, options) => resolveSubscriptionPoolProvider(providerId)
      ? hasConnectedSubscriptionPool(providerId, options) : codexAccountState(providerId).authenticated,
    subscriptionPoolConnected: hasConnectedSubscriptionPool,
    subscriptionAccountConnected: (providerId) => subscriptionAccountState(providerId).authenticated,
    subscriptionModelsConfirmedAt: lastConfirmedSubscriptionModelsAt,
    subscriptionReadUnavailable: (providerId) => !!resolveSubscriptionPoolProvider(providerId)
      && hasUnavailableSubscriptionPoolAccount(providerId),
    subscriptionReadUnreachable: (providerId) => !!resolveSubscriptionPoolProvider(providerId)
      && isSubscriptionPoolReadUnreachable(providerId),
    subscriptionAccountInfo: async (providerId) => {
      if (providerId === 'anthropic') {
        const login = hasClaudeNativeLogin() ? peekClaudeCliLoginStatus() : null;
        const source = getNativeProviderAuthSource('anthropic');
        return {
          source: source === 'native-harness-inherited' ? 'local'
            : source === 'explicit-provider-oauth' ? 'oauth' : 'unknown',
          identity: login?.email,
        };
      }
      if (providerId === 'xai') {
        return {
          source: 'oauth',
          identity: hasGrokOAuthLogin() ? grokAccountIdentity('xai') : undefined,
        };
      }
      return { source: 'oauth', identity: subscriptionAccountState(providerId).identity };
    },
    openAiAccountInfo: async (providerId) => {
      const state = providerId === 'openai' ? await desktopCodexAuthAdapter.readAccountPresentationState() : codexAccountState(providerId);
      let accountKey: string | undefined;
      if (state.authenticated && state.identity && (!readPool('openai') || !resolveSubscriptionPoolProvider(providerId))) {
        try {
          const native = await readNativeCodexTokens(providerId === 'openai' ? getCodexHome() : codexAccountHome(providerId));
          if (native.canDispatch()) accountKey = codexAccountDisplayKey(state.identity, native.chatgptAccountId);
        } catch { }
      }
      return {
        source: providerId !== 'openai' ? 'oauth' : state.credentialScope === 'system-shared'
          ? 'local' : state.credentialScope === 'instance-isolated' ? 'oauth' : 'unknown',
        ...(state.identity ? { identity: state.identity } : {}),
        ...(accountKey ? { accountKey } : {}),
        reconnectRequired: !state.authenticated && !!state.errorReason,
      };
    },
    builtinApiKeyConnected: (providerId) =>
      providerId === 'gemini' ? Boolean(getProviderSecretStore().get('gemini')?.trim()) : false,
    customApiKeyConnected: (provider) =>
      hasCustomProviderCredential(provider, readCustomProviderKey),
    getAvailableMediaModels: () => [
      ...[...listEvaluationModels('decisions', { includeHidden: true }), ...listEvaluationModels('rerank', { includeHidden: true })].map(model => ({ providerId: model.provider_id, id: model.id })),
      ...listReadyProviderMediaModels(),
      ...speechModels({
        catalog: getActiveCatalog(),
        gatewayAllowed: getAppCapabilities().canUseCindyGateway,
        disabled: (providerId, modelId) => {
          const access = readModelDisableOverrides();
          return isProviderDisabled(access, providerId) || isModelDisabled(access, providerId, modelId);
        },
        readKey: readCustomProviderKey,
        gatewayConnection: () => ({
          baseUrl: effectiveXdGatewayBaseUrl(),
          apiKey: getProviderSecretStore().get('xd') ?? '',
        }),
      }).map((model) => ({ providerId: model.providerId ?? 'xd', id: model.id })),
      ...(getAppCapabilities().canUseCindyGateway && readClaudeApiKey() != null
        ? filterEnabledGatewayMediaModels(
            getXdGatewayModels(),
            undefined,
            readModelDisableOverrides(),
          )
            .filter((model) =>
              (['image.generate', 'image.edit', 'video.generate', 'video.image_to_video', 'video.draft_to_video'] as const).some(
                (capability) =>
                  isMediaModelExecutable(
                    model.id,
                    capability,
                  ),
              ),
            )
            .map((model) => ({ providerId: 'xd', id: model.id }))
        : []),
    ],
    getModelAccess: readModelDisableOverrides,
    hasModelAliasOverride: (providerId, agent, modelId) =>
      isModelContextLimitCustomized(agent, providerId, modelId) ||
      readModelPriceOverrideView({ providerId, agent, modelId }, getActiveCatalog().modelRegistry).override !== null,
  });
  return singleton;
}

export const __testing = {
  catalogLkgEnvelope,
  catalogLkgPath,
  catalogLkgTemporaryPath,
  readCatalogLkg,
  replaceCatalogLkgFile,
  readXaiProviderOAuthToken,
  selectCatalogLkgSnapshot,
  serializeCatalogLkgWrite,
  writeCatalogLkg,
  resetStartupCatalogLoad: (): void => {
    activeLoaded = false;
    activeInflight = null;
  },
};
