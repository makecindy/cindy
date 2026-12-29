import { createModelAccessRotate } from './rotateCore.js';
import { createRealtimeVoiceGuides } from './realtimeVoiceGuides.js';
import { cloudQuotaOwnerKey, noteQuotaCredentialStatus, setQuotaCredentialStatusReader } from './quotaCredentialState.js';
import { createByokCache } from './byokCache.js';
import { byokSnapshotSecretIo } from '../secrets/providerSecretStore.js';
import { createWindowGhostInstallConsentPrompt, republishGhostRoster } from '../cindy-brain/index.js';
import type { IpcMainInvokeEvent } from 'electron';
import { registerByokIpc } from './byokIpc.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { getPluginMarketService } from '../plugin-market/service.js';
import { createByokRuntime } from './byokRuntime.js';
import { broadcastReferenceModelPricing } from '../usage/referenceModelPricing.js';
import { app, BrowserWindow, ipcMain } from 'electron';
import { isProviderDisabled } from '@cindy/model-providers';

import { createLogger } from '../logger.js';
import * as authManager from '../authManager.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { runByokAction } from './byokAction.js';
import { isExternalOrganizationByokUser } from './organizationManaged.js';
import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop.js';
import { buildOrganizationConsoleUsageUrl } from '../consoleHandoff.js';
import { createByokGroupQuotaReader } from './byokGroupQuota.js';
import { getClientEndpoint, getClientEndpointForRealm } from '../clientEndpointsService.js';
import { getProviderSecretStore } from '../secrets/providerSecretStore.js';
import { getReadyBinaryPath } from '../agent-binaries/index.js';
import {
  scheduleCodexGatewayKeyRefresh,
  prepareCodexForCustomProviderHostChange,
  finalizeCodexAfterAuthModeChange,
  cancelCodexAuthModeChange,
} from '../maker-host/index.js';
import {
  getXdGatewayModels,
  getXdRealtimeVoiceDefaults,
  markXdGatewayModelAccessUnknown,
  setXdGatewayModels,
} from '../maker-host/active-catalog.js';
import {
  clearOpeningGreetingAudioCache,
  syncOpeningGreetingAudioCacheSignature,
} from '../voice-conversation/realtimeSession.js';
import {
  migrateLegacyNamespacedModelDisableOverrides,
  onProviderDisableChange,
  readModelDisableOverrides,
} from '../maker-host/model-disable-store.js';
import { replaceGatewayModelPricing, trackGatewayModelPricingSync } from '../usage/modelPricing.js';
import { rememberUsdCnyRate } from '../usage/usdCnyRateStore.js';
import { isPricedGatewayModel } from '../../shared/modelPriceQuote.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  MODEL_ACCESS_STATUS_CHANNEL,
  type ModelAccessAccountTier,
  type ModelAccessGatewayModel,
  type ModelAccessStatus,
  type RealtimeVoiceDefaults,
} from '../../shared/modelAccess.js';
import { getModelAccessCredentialsStore } from './credentialsStore.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { installCindyGatewayKeyRejectionReporter, noteCindyGatewayKeyReplaced } from './gatewayKeyRejection.js';
import {
  createCredentialsSync,
  type CredentialsPayload,
  type CredentialsSync,
} from './credentialsSync.js';
import {
  buildModelsSyncRequest,
  cindyAutoModelIdsChanged,
  ensureCredentialsReadyForModelsRefresh,
  modelsWithoutStalePaymentUpsell,
  parseModelsSyncPayload,
  shouldPreservePaymentRequiredRoutes,
  withModelsSyncOverallDeadline,
  waitForModelsSyncRefresh,
} from './modelsSyncRefresh.js';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus.js';
import { hasAuthSessionIdentityChanged } from './authSessionIdentity.js';
import { desktopAnthropicImageCodec } from '../maker-host/anthropic-image-codec.js';
import {
  listExecutableMediaModels,
  resetExecutableMediaModelCache,
} from './mediaModels.js';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { desktopRequestDeltaStatus } from './requestDeltaStatus.desktop.js';
import { bindRequestDeltaCredentialScope, REQUEST_DELTA_PATH, requestDeltaApiOptions } from './requestDeltaStatusCore.js';
import { noteModelAccessSyncState } from './readiness.js';
export { isModelAccessReady, isModelAccessTransientlyUnavailable } from './readiness.js';

const log = createLogger('modelAccess');

const CREDENTIALS_PATH = '/api/model-access/credentials';

let requestDeltaPlatformReady = false;

function currentRequestDeltaScope() {
  try {
    const { mode, isAuthenticated, user } = authManager.getAuthState();
    if (mode !== 'cloud' || !isAuthenticated || !user?.id || isAppSessionBoundaryPending()
      || authManager.isPassiveSharedUserDataInstance()) return;
    const platformEndpoint = requestDeltaPlatformReady && !isProviderDisabled(readModelDisableOverrides(), 'xd')
      ? getModelAccessCredentialsStore().getServerEndpoint() ?? undefined : undefined;
    if (!platformEndpoint && !byokRuntime?.hasReadyCredentials()) return;
    const baseUrl = getClientEndpoint('modelAccessApiBaseUrl');
    if (!baseUrl) return;
    const key = JSON.stringify([getActiveAppSession().generation, user.id, user.orgId, authManager.getActiveAuthRealm(), baseUrl]);
    return { baseUrl, key, platformEndpoint };
  } catch {
    return;
  }
}

const requestDeltaCredentials = bindRequestDeltaCredentialScope(
  desktopRequestDeltaStatus,
  currentRequestDeltaScope,
  (baseUrl, signal) => serverApiFetch<unknown>(REQUEST_DELTA_PATH, requestDeltaApiOptions(baseUrl, signal)),
);

function resetRequestDeltaCredentials(): void {
  requestDeltaPlatformReady = false;
  requestDeltaCredentials.reset();
}

function noteRequestDeltaCredentials(status: ModelAccessStatus): void {
  if (status.source !== 'server' || status.state === 'disabled' || status.state === 'unsupported' || status.state === 'idle') {
    requestDeltaPlatformReady = false;
  } else if (status.state === 'ok') {
    requestDeltaPlatformReady = true;
  }
  requestDeltaCredentials.refresh();
}

function notifyXdProviderKeyChanged(): void {
  getGhostSetupChangeBus().emitAll({
    source: 'host_config',
    ref: 'model-provider',
  });
}

function fetchCredentials(): Promise<CredentialsPayload> {
  return serverApiFetch<CredentialsPayload>(CREDENTIALS_PATH, {
    baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
  });
}

function rotateCredentials(): Promise<CredentialsPayload> {
  return serverApiFetch<CredentialsPayload>(`${CREDENTIALS_PATH}/rotate`, {
    method: 'POST',
    baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
  });
}

async function writeXdKeyWithCodexSideEffect(key: string): Promise<boolean> {
  if (isAppSessionBoundaryPending()) return false;
  const ownerScope = activeOwnerScopeKey();
  const store = getProviderSecretStore();
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
    return false;
  }
  const previousKey = store.get('xd');
  const ok = store.set('xd', key);
  if (!ok) return false;
  noteCindyGatewayKeyReplaced(previousKey, key);
  notifyXdProviderKeyChanged();
  try {
    scheduleCodexGatewayKeyRefresh();
  } catch (err) {
    log.warn('schedule codex refresh after auto key write failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return true;
}

let accountTier: ModelAccessAccountTier | null = null;

function statusWithAccountTier(status: ModelAccessStatus): ModelAccessStatus {
  return { ...status, accountTier };
}

function broadcastStatus(status: ModelAccessStatus): void {
  const payload = statusWithAccountTier(status);
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(MODEL_ACCESS_STATUS_CHANNEL, payload);
    }
  }
}

function setAccountTier(next: ModelAccessAccountTier | null): void {
  if (accountTier === next) return;
  accountTier = next;
  broadcastStatus(getSync().getStatus());
}

let modelsSyncInflight: Promise<void> | null = null;
let modelsSyncAttempt = 0;
let lastModelsSyncSucceededAttempt = 0;
let lastModelsSyncStartedAt = 0;
export const XD_MODELS_FOREGROUND_REFRESH_INTERVAL_MS = 5 * 60_000;
let modelsSyncGen = -1;
let modelsSyncSilentSwitch = false;
let modelsSyncRerunQueued = false;
let onXdCindyAutoModelsChanged: (() => void) | null = null;
let authGeneration = 0;
let lastAuthUserId: string | null = null;
const realtimeVoiceGuides = createRealtimeVoiceGuides(
  () => lastAuthUserId && !isAppSessionBoundaryPending()
    ? { owner: activeOwnerScopeKey(), catalog: getXdGatewayModels() }
    : undefined,
  (path, signal) => serverApiFetch(path, {
    baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
    cache: 'no-store', signal, timeoutMs: 5_000,
  }),
);
export function loadGatewayRealtimeGuide(modelId: string, force = false) {
  if (!getXdGatewayModels().some(model =>
    model.id === modelId && model.mode === 'realtime' && model.availability === 'available')) {
    return Promise.resolve(undefined);
  }
  return realtimeVoiceGuides.load(modelId, force);
}
export function peekGatewayRealtimeGuide(modelId: string) {
  return realtimeVoiceGuides.peek(modelId);
}

let lastAuthRealm: ReturnType<typeof authManager.getActiveAuthRealm> | null = null;

function realtimeGatewaySnapshotSignature(
  models: readonly Pick<
    ModelAccessGatewayModel,
    'id' | 'mode' | 'availability' | 'realtimePurpose' | 'realtimeEndpoints'
  >[],
  defaults: RealtimeVoiceDefaults | null | undefined,
): string {
  const ids = models
    .filter((model) => model.mode === 'realtime' && model.availability === 'available')
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, realtimePurpose, realtimeEndpoints }) => [id, realtimePurpose, realtimeEndpoints]);
  return JSON.stringify([ids, defaults?.standard ?? '', defaults?.pro ?? '']);
}

function applyGatewayModels(
  models: ModelAccessGatewayModel[],
  options: {
    authenticatedUserId?: string;
    authoritative?: boolean;
    preservePaymentRequiredRoutes?: boolean;
    suppressEmbeddingFallback?: boolean;
    realtimeVoiceDefaults?: RealtimeVoiceDefaults | null;
  } = {},
): void {
  const prevRealtimeSig = realtimeGatewaySnapshotSignature(
    getXdGatewayModels(),
    getXdRealtimeVoiceDefaults(),
  );
  const nextRealtimeDefaults = options.realtimeVoiceDefaults ?? null;
  const nextRealtimeSig = realtimeGatewaySnapshotSignature(models, nextRealtimeDefaults);
  const pricing = replaceGatewayModelPricing(models, options.authenticatedUserId);
  const pricedCount = models.filter(isPricedGatewayModel).length;
  const quoteCount = Object.keys(pricing.xd ?? {}).length;
  if (quoteCount < pricedCount) {
    log.warn(
      `xd gateway pricing quotes cover ${quoteCount}/${pricedCount} priced models (${models.length} total)`,
    );
  }
  try {
    migrateLegacyNamespacedModelDisableOverrides(
      'xd',
      models
        .filter(
          (model) =>
            model.mode === 'image_generation' || model.mode === 'video_generation',
        )
        .map((model) => model.id),
    );
  } catch (error) {
    log.warn('legacy media model disable override migration failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  resetExecutableMediaModelCache();
  if (prevRealtimeSig !== nextRealtimeSig) {
    const hasRealtimeModels = models.some(
      (model) => model.mode === 'realtime' && model.availability === 'available',
    );
    if (hasRealtimeModels) {
      syncOpeningGreetingAudioCacheSignature(nextRealtimeSig);
    } else {
      clearOpeningGreetingAudioCache({ includeDisk: false });
    }
  }
  setXdGatewayModels(models, {
    authoritative: options.authoritative ?? false,
    preservePaymentRequiredRoutes: options.preservePaymentRequiredRoutes,
    suppressEmbeddingFallback: options.suppressEmbeddingFallback,
    realtimeVoiceDefaults: nextRealtimeDefaults,
  });
}

function canSwitchGatewayAutoEngines(): boolean {
  return Boolean(getReadyBinaryPath('pi') && getReadyBinaryPath('codex'));
}

async function runModelsSync(
  myGen: number,
  authenticatedUserId: string,
  myAttempt: number,
  canSwitchAutoEngines: boolean,
): Promise<void> {
  markXdGatewayModelAccessUnknown();
  let models: ModelAccessGatewayModel[];
  let realtimeVoiceDefaults: RealtimeVoiceDefaults | null = null;
  try {
    const request = buildModelsSyncRequest(() => getClientEndpoint('modelAccessApiBaseUrl'), canSwitchAutoEngines);
    const payload = await withModelsSyncOverallDeadline(
      serverApiFetch<unknown>(request.path, request.options),
    );
    const parsed = parseModelsSyncPayload(payload);
    if (!parsed.ok) {
      log.warn('xd gateway models response rejected (keeping executable last valid list)', {
        error: parsed.error,
      });
      if (myGen === authGeneration) {
        setAccountTier(null);
        const filtered = modelsWithoutStalePaymentUpsell(getXdGatewayModels());
        if (
          realtimeGatewaySnapshotSignature(getXdGatewayModels(), getXdRealtimeVoiceDefaults()) !==
          realtimeGatewaySnapshotSignature(filtered, null)
        ) {
          clearOpeningGreetingAudioCache({ includeDisk: false });
        }
        setXdGatewayModels(filtered, {
          authoritative: false,
          preservePaymentRequiredRoutes: true,
          realtimeVoiceDefaults: null,
        });
      }
      return;
    }
    models = parsed.models;
    realtimeVoiceDefaults = parsed.realtimeVoiceDefaults ?? null;
    if (myGen === authGeneration) setAccountTier(parsed.accountTier);
    void rememberUsdCnyRate(parsed.exchangeRate);
  } catch (err) {
    log.warn('xd gateway models fetch failed (keeping executable last valid list)', {
      error: err instanceof Error ? err.message : String(err),
    });
    if (myGen === authGeneration) {
      setAccountTier(null);
      const filtered = modelsWithoutStalePaymentUpsell(getXdGatewayModels());
      if (
        realtimeGatewaySnapshotSignature(getXdGatewayModels(), getXdRealtimeVoiceDefaults()) !==
        realtimeGatewaySnapshotSignature(filtered, null)
      ) {
        clearOpeningGreetingAudioCache({ includeDisk: false });
      }
      setXdGatewayModels(filtered, {
        authoritative: false,
        preservePaymentRequiredRoutes: true,
        realtimeVoiceDefaults: null,
      });
    }
    return;
  }
  if (myGen !== authGeneration) return;
  const cindyAutoChanged = cindyAutoModelIdsChanged(getXdGatewayModels(), models);
  const refreshPoolIfCindyAutoMoved = () => {
    if (!cindyAutoChanged || !onXdCindyAutoModelsChanged) return;
    log.info('Cindy Auto changed in Cindy AI models; refreshing the enterprise pool directory');
    onXdCindyAutoModelsChanged();
  };
  if (models.length === 0) {
    log.warn('xd gateway models fetch returned empty list; clearing current list');
    applyGatewayModels([], { authenticatedUserId, authoritative: true, realtimeVoiceDefaults: null });
    lastModelsSyncSucceededAttempt = myAttempt;
    refreshPoolIfCindyAutoMoved();
    return;
  }
  log.info(`xd gateway models synced: ${models.length}`);
  applyGatewayModels(models, { authenticatedUserId, authoritative: true, realtimeVoiceDefaults });
  refreshPoolIfCindyAutoMoved();
  try {
    const availability = await listExecutableMediaModels([], {
      includeDisabled: true,
      forceRefresh: true,
      includeSharedImages: false,
      gatewayModels: models,
    });
    if (myGen !== authGeneration) return;
    setXdGatewayModels(models);
    if (availability.unavailable.length > 0) {
      log.warn('xd media Guide preflight isolated unavailable models', {
        unavailableModelCount: availability.unavailable.length,
      });
    }
  } catch (error) {
    log.warn('xd media Guide preflight failed; keeping media execution disabled', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  lastModelsSyncSucceededAttempt = myAttempt;
}

function scheduleModelsSync(): void {
  if (isProviderDisabled(readModelDisableOverrides(), 'xd')) return;
  const gen = authGeneration;
  const authenticatedUserId = lastAuthUserId;
  if (!authenticatedUserId) {
    log.warn('xd gateway models sync skipped: authenticated user id unavailable');
    return;
  }
  const canSwitchAutoEngines = canSwitchGatewayAutoEngines();
  if (modelsSyncInflight) {
    if (modelsSyncGen === gen && modelsSyncSilentSwitch === canSwitchAutoEngines) return;
    if (!modelsSyncRerunQueued) {
      modelsSyncRerunQueued = true;
      void modelsSyncInflight.finally(() => {
        modelsSyncRerunQueued = false;
        scheduleModelsSync();
      });
    }
    return;
  }
  modelsSyncGen = gen;
  modelsSyncSilentSwitch = canSwitchAutoEngines;
  const attempt = ++modelsSyncAttempt;
  lastModelsSyncStartedAt = Date.now();
  modelsSyncInflight = runModelsSync(gen, authenticatedUserId, attempt, canSwitchAutoEngines)
    .catch((err) => {
      log.warn('xd gateway models sync threw', {
        error: err instanceof Error ? err.message : String(err),
      });
    })
    .finally(() => {
      modelsSyncInflight = null;
    });
  trackGatewayModelPricingSync(modelsSyncInflight);
}

let syncInstance: CredentialsSync | null = null;
let foregroundRefreshListener: (() => void) | null = null;
let unsubscribeProviderDisable: (() => void) | null = null;
let stopRequestDeltaListeners: (() => void) | undefined;

export const BYOK_FOREGROUND_REFRESH_INTERVAL_MS = 5 * 60_000;
const BYOK_PICKER_REFRESH_INTERVAL_MS = 60_000;
let byokRuntime: ReturnType<typeof createByokRuntime> | null = null;
let byokCodexHostRefreshQueued = false;
let byokCodexHostRefreshRunning = false;

function scheduleByokCodexHostRefresh(): void {
  byokCodexHostRefreshQueued = true;
  if (byokCodexHostRefreshRunning) return;
  byokCodexHostRefreshRunning = true;
  void (async () => {
    try {
      while (byokCodexHostRefreshQueued) {
        byokCodexHostRefreshQueued = false;
        let prepared = false;
        try {
          await prepareCodexForCustomProviderHostChange();
          prepared = true;
          await finalizeCodexAfterAuthModeChange();
        } catch (error) {
          log.warn('enterprise Codex Host refresh failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          if (prepared) cancelCodexAuthModeChange();
        }
      }
    } finally {
      byokCodexHostRefreshRunning = false;
    }
  })();
}

export function requestByokPickerRefresh(): void {
  if (isAppSessionBoundaryPending() || authManager.isPassiveSharedUserDataInstance()) return;
  void byokRuntime?.sync(BYOK_PICKER_REFRESH_INTERVAL_MS).catch(() => undefined);
}

function getSync(): CredentialsSync {
  if (!syncInstance) {
    syncInstance = createCredentialsSync({
      isProviderEnabled: () => !isProviderDisabled(readModelDisableOverrides(), 'xd'),
      fetchCredentials,
      rotateCredentials,
      readXdKey: () => getProviderSecretStore().get('xd'),
      writeXdKey: writeXdKeyWithCodexSideEffect,
      store: getModelAccessCredentialsStore(),
      onStatusChange: (status) => {
        noteRequestDeltaCredentials(status);
        noteModelAccessSyncState(status.state);
        const auth = authManager.getAuthState();
        noteQuotaCredentialStatus(
          cloudQuotaOwnerKey(auth),
          status,
        );
        if (['failed', 'disabled', 'unsupported', 'idle'].includes(status.state)) {
          accountTier = null;
        }
        broadcastStatus(status);
        if (status.state === 'ok') scheduleModelsSync();
        else if (status.state === 'failed') {
          applyGatewayModels([], {
            preservePaymentRequiredRoutes: shouldPreservePaymentRequiredRoutes(status),
          });
        } else if (['disabled', 'unsupported', 'idle'].includes(status.state)) {
          applyGatewayModels([], { suppressEmbeddingFallback: true });
        }
      },
      log: {
        info: (msg) => log.info(msg),
        warn: (msg) => log.warn(msg),
      },
    });
  }
  return syncInstance;
}

export function getModelAccessStatus(): ModelAccessStatus {
  return statusWithAccountTier(getSync().getStatus());
}

export function noteModelAccessAgentBinariesReady(): void {
  if (lastAuthUserId && modelsSyncSilentSwitch !== canSwitchGatewayAutoEngines() && getSync().getStatus().state === 'ok') {
    scheduleModelsSync();
  }
}

export async function refreshXdGatewayModels(): Promise<void> {
  if (!getAppCapabilities().canUseCindyGateway) {
    throwIpcError('PERMISSION_DENIED', 'Cindy AI requires a Cindy account.');
  }
  const minimumAttempt = modelsSyncAttempt + 1;
  const status = await ensureCredentialsReadyForModelsRefresh(getSync());
  if (status.state !== 'ok') {
    throwIpcError('MODEL_ACCESS_FAILED', 'Cindy AI credentials are not ready.');
  }
  const gen = authGeneration;
  const outcome = await waitForModelsSyncRefresh({
    expectedGeneration: gen,
    minimumAttempt,
    schedule: scheduleModelsSync,
    snapshot: () => ({
      flight: modelsSyncInflight,
      generation: modelsSyncGen,
      attempt: modelsSyncAttempt,
    }),
    currentGeneration: () => authGeneration,
    lastSuccessfulAttempt: () => lastModelsSyncSucceededAttempt,
  });
  switch (outcome) {
    case 'succeeded':
      return;
    case 'not-started':
      throwIpcError('MODEL_ACCESS_FAILED', 'Cindy AI model list refresh did not start.');
    case 'account-changed':
      throwIpcError('MODEL_ACCESS_FAILED', 'Cindy AI account changed during model list refresh.');
    case 'failed':
      throwIpcError('MODEL_ACCESS_FAILED', 'Cindy AI model list refresh failed.');
  }
}

export function noteManualXdKeySaved(): void {
  getSync().noteManualKeySaved();
}

export function noteManualXdKeyRemoved(): void {
  getSync().noteManualKeyRemoved();
}

function mapServerError(err: unknown): never {
  if (err instanceof ServerApiError) {
    if (err.statusCode === 503 || err.code === 'MODEL_ACCESS_DISABLED') {
      throwIpcError('MODEL_ACCESS_DISABLED', '模型访问服务未启用');
    }
    if (err.statusCode === 403 || err.code === 'ORG_NOT_SUPPORTED') {
      throwIpcError('MODEL_ACCESS_UNSUPPORTED', '当前企业未开通模型访问');
    }
    throwIpcError('MODEL_ACCESS_FAILED', err.message);
  }
  throwIpcError('MODEL_ACCESS_FAILED', err instanceof Error ? err.message : String(err));
}

export function initModelAccess(): void {
  const sync = getSync();
  stopRequestDeltaListeners?.();
  const stopDeltaResume = onPowerMonitorEvent('resume', desktopRequestDeltaStatus.refreshIfDue);
  const stopDeltaSession = onAppSessionInvalidated(resetRequestDeltaCredentials);
  stopRequestDeltaListeners = () => { stopDeltaResume(); stopDeltaSession(); };
  unsubscribeProviderDisable?.();
  unsubscribeProviderDisable = onProviderDisableChange((providerId) => {
    if (providerId !== 'xd') return;
    if (isProviderDisabled(readModelDisableOverrides(), 'xd')) {
      requestDeltaPlatformReady = false;
      requestDeltaCredentials.refresh();
    }
    sync.handleProviderAccessChange();
  });
  setQuotaCredentialStatusReader(() => {
    const auth = authManager.getAuthState();
    if (auth.mode !== 'cloud' || !auth.user?.id || auth.user.id !== lastAuthUserId
      || authManager.getActiveAuthRealm() !== lastAuthRealm) return null;
    return sync.getStatus();
  });
  installCindyGatewayKeyRejectionReporter(() => getSync().resyncAfterKeyRejection());
  const groupQuota = createByokGroupQuotaReader({
    owner: () => {
      const { isAuthenticated, mode, user } = authManager.getAuthState();
      if (mode !== 'cloud' || !isAuthenticated || !user?.id || !isExternalOrganizationByokUser(user)
        || !authManager.getAccessToken() || isAppSessionBoundaryPending()) return null;
      const realm = authManager.getActiveAuthRealm();
      try {
        const baseUrl = getClientEndpointForRealm(realm, 'modelAccessApiBaseUrl');
        return baseUrl ? { realm, organizationId: user.orgId, memberId: user.id, baseUrl } : null;
      } catch {
        return null;
      }
    },
    fetch: serverApiFetch,
    consoleUsageUrl: ({ organizationId }) => {
      try {
        return buildOrganizationConsoleUsageUrl(getClientEndpointForRealm(authManager.getActiveAuthRealm(), 'authApiBaseUrl'), organizationId);
      } catch {
        return Promise.resolve(null);
      }
    },
    onInvalidResponse: () => log.warn('byok.group_quota.invalid_response'),
  });
  const byok = createByokRuntime(
    broadcastReferenceModelPricing,
    createByokCache(byokSnapshotSecretIo),
    scheduleByokCodexHostRefresh,
    () => {
      if (!lastAuthUserId || getSync().getStatus().state !== 'ok') return;
      log.info('Cindy Auto changed in the enterprise pool directory; refreshing Cindy AI models');
      scheduleModelsSync();
    },
    () => {
      if (!authManager.isPassiveSharedUserDataInstance()) {
        void getPluginMarketService().reconcileByokBindings().catch(() => log.warn('BYOK Plugin reconciliation failed'));
      }
    },
    () => {
      if (!isAppSessionBoundaryPending() && !authManager.isPassiveSharedUserDataInstance()) {
        republishGhostRoster({ projectionOnly: true });
      }
    },
    requestDeltaCredentials.refresh,
  );
  byokRuntime = byok;
  onXdCindyAutoModelsChanged = () => { void byok.sync(); };

  const noteAuthState = (
    isAuthenticated: boolean,
    userId: string | null,
    realm: ReturnType<typeof authManager.getActiveAuthRealm> | null,
  ) => {
    if (
      !isAuthenticated ||
      hasAuthSessionIdentityChanged(
        { userId: lastAuthUserId, realm: lastAuthRealm },
        { userId, realm },
      )
    ) {
      authGeneration++;
      resetRequestDeltaCredentials();
      accountTier = null;
      applyGatewayModels([], { suppressEmbeddingFallback: true });
      desktopAnthropicImageCodec.clear();
    }
    lastAuthUserId = isAuthenticated ? (userId ?? lastAuthUserId) : null;
    lastAuthRealm = isAuthenticated ? (realm ?? lastAuthRealm) : null;
    sync.handleAuthChange({ isAuthenticated, userId, realm });
    const user = authManager.getAuthState().user;
    groupQuota.resetIfOwnerChanged();
    byok.setOwner(isAuthenticated && userId && isExternalOrganizationByokUser(user) ? {
      scope: JSON.stringify([authGeneration, userId, realm, user.orgId]),
      cacheScope: JSON.stringify([userId, realm, user.orgId]),
      organizationId: user.orgId,
    } : null);
    void byok.sync();
  };

  authManager.onAuthStateChange((state) => {
    noteAuthState(
      state.isAuthenticated,
      state.user?.id ?? null,
      state.isAuthenticated ? authManager.getActiveAuthRealm() : null,
    );
  });
  const initial = authManager.getAuthState();
  if (initial.isAuthenticated) {
    noteAuthState(true, initial.user?.id ?? null, authManager.getActiveAuthRealm());
  }
  foregroundRefreshListener = () => {
    void byok.sync(BYOK_FOREGROUND_REFRESH_INTERVAL_MS);
    if (!lastAuthUserId || getSync().getStatus().state !== 'ok') return;
    if (Date.now() - lastModelsSyncStartedAt < XD_MODELS_FOREGROUND_REFRESH_INTERVAL_MS) return;
    scheduleModelsSync();
  };
  app.on('browser-window-focus', foregroundRefreshListener);
  ipcMain.handle('model-access:get-status', () => getModelAccessStatus());
  const byokControl = {
    getStatus: () => byok.getStatus(),
    readGroupQuota: groupQuota.read,
    retryBinding: (pluginId: string, event: IpcMainInvokeEvent) => getPluginMarketService().retryByokBinding(pluginId, createWindowGhostInstallConsentPrompt(event.sender)),
    sync: async () => {
      const scope = activeOwnerScopeKey();
      return await byok.sync() && activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending();
    },
  };
  registerByokIpc(ipcMain, byokControl, assertTrustedAppRendererEvent);

  const retry = async (): Promise<ModelAccessStatus> => {
    if (!getAppCapabilities().canUseCindyGateway) {
      throwIpcError('PERMISSION_DENIED', 'Cindy AI requires a Cindy account.');
    }
    return statusWithAccountTier(await sync.retry());
  };
  const rotate = createModelAccessRotate({
    canUseGateway: () => getAppCapabilities().canUseCindyGateway,
    rotate: () => sync.rotate(), statusWithAccountTier, mapServerError,
  });
  ipcMain.handle('model-access:retry', retry);
  ipcMain.handle('model-access:rotate', rotate);
  cloudControl = {
    status: getModelAccessStatus,
    retry,
    rotate,
    byokStatus: byokControl.getStatus,
    byokRetry: () => runByokAction(byokControl, 'retry'),
  };
}

let cloudControl: {
  status(): ModelAccessStatus;
  retry(): Promise<ModelAccessStatus>;
  rotate(): Promise<ModelAccessStatus>;
  byokStatus(): ReturnType<ReturnType<typeof createByokRuntime>['getStatus']>;
  byokRetry(): Promise<ReturnType<ReturnType<typeof createByokRuntime>['getStatus']>>;
} | null = null;
export function cloudModelAccessControl(): NonNullable<typeof cloudControl> | null {
  return cloudControl;
}

export function resetModelAccessForTest(): void {
  stopRequestDeltaListeners?.();
  stopRequestDeltaListeners = undefined;
  resetRequestDeltaCredentials();
  unsubscribeProviderDisable?.();
  unsubscribeProviderDisable = null;
  byokRuntime = null;
  byokCodexHostRefreshQueued = false;
  if (foregroundRefreshListener) {
    app.removeListener('browser-window-focus', foregroundRefreshListener);
    foregroundRefreshListener = null;
  }
  installCindyGatewayKeyRejectionReporter(null);
  onXdCindyAutoModelsChanged = null;
  syncInstance = null;
  modelsSyncInflight = null;
  modelsSyncGen = -1;
  modelsSyncSilentSwitch = false;
  modelsSyncRerunQueued = false;
  modelsSyncAttempt = 0;
  lastModelsSyncSucceededAttempt = 0;
  lastModelsSyncStartedAt = 0;
  authGeneration = 0;
  lastAuthUserId = null;
  lastAuthRealm = null;
  accountTier = null;
  applyGatewayModels([]);
}
