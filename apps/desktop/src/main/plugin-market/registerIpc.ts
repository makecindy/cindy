import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { readConfirmedGhostUninstall } from '../cindy-brain/confirmedGhostUninstall.js';
import { marketInstallSelection, marketSourceSelection } from './marketLifecycleCore.js';

import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { pluginMarketLedgerRevision } from './ledger.js';
import { desktopMarketAdmission, marketOperation, runMarketOperation } from './stage5MarketCatalogCore.js';
import { getClientEndpoint } from '../clientEndpointsService.js';

import { isIpcError } from '../../shared/ipc-errors.js';
import { pluginMarketIpcError } from './ipcError.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import {
  isPluginMarketCustomIconKey,
  type PluginMarketSnapshot,
} from '../../shared/pluginMarket.js';
import {
  createWindowGhostInstallConsentPrompt,
  sendToTrustedAppWindows,
  getGhostManager,
  setGhostUninstallLedgerPreparer,
} from '../cindy-brain/index.js';
import { createLogger } from '../logger.js';
import { getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { refresh, getActiveAuthRealm, isPassiveSharedUserDataInstance } from '../authManager.js';
import { markGhostRecommendationInstalled } from '../cindy-brain/ghostRecommendationStore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { LocalIconRequestGate } from './localIconRequestGate.js';
import { pluginMarketServerIconCache } from './serverIconCacheHost.js';
import {
  getPluginMarketService as service,
  type PluginIdleUpgradeRuntimeConfig,
  type PluginMarketSnapshotOptions,
} from './service.desktop.js';
import type { PluginMarketRateLimitEvent } from './rateLimit.js';

import { preparePluginShare, readPublicPluginShare } from './sharing.js';
import { installLocalPluginShare, readLocalPluginShare, prepareLocalPluginShare, releaseLocalPluginShare, releaseLocalPluginSharesForCaller } from './localSharing.js';

const log = createLogger('plugin-market-ipc');
let registered = false;
let hostAttachedClient = false;
const REMOVAL_NOTICE_AVAILABLE_CHANNEL = 'plugin-market:removal-notice-available';
const UPDATE_CONSENT_HOLDS_CHANGED_CHANNEL = 'plugin-market:update-consent-holds-changed';
const INSTALL_PROGRESS_CHANNEL = 'plugin-market:install-progress';
const localIconRequestGate = new LocalIconRequestGate();
const localShareWindows = new Set<number>();

function signalRemovalNoticeAvailable(): void {
  marketOperation()?.check();
  if (!service().hasPendingRemovalNotice()) return;
  sendToTrustedAppWindows(REMOVAL_NOTICE_AVAILABLE_CHANNEL, undefined);
}

function signalUpdateConsentHoldsChanged(): void {
  sendToTrustedAppWindows(UPDATE_CONSENT_HOLDS_CHANGED_CHANNEL, undefined);
}

async function snapshotAndSignalRemovalNotice(options?: PluginMarketSnapshotOptions) {
  try {
    return await service().snapshot(options);
  } finally {
    signalRemovalNoticeAvailable();
  }
}

export type DefaultMarketPluginSyncOutcome = 'completed' | 'deferred' | 'failed';

export function defaultMarketPluginSyncOutcome(
  snapshot: PluginMarketSnapshot,
  reconciliationOutcome: 'completed' | 'failed' = 'completed',
): DefaultMarketPluginSyncOutcome {
  const organizationRetryable =
    Boolean(snapshot.organizationAccessError)
    && snapshot.organizationAccessError !== 'PLUGIN_NAMESPACE_CLIENT_REQUIRED';
  if (
    (snapshot.unavailableReason === null || snapshot.unavailableReason === 'not-configured')
    && reconciliationOutcome === 'completed'
    && !organizationRetryable
  ) {
    return 'completed';
  }
  if (
    snapshot.unavailableReason === 'session-switching'
    || snapshot.unavailableReason === 'authentication-required'
  ) {
    return 'deferred';
  }
  return 'failed';
}

export interface SyncDefaultMarketPluginsOptions {
  onRateLimited?: (info: PluginMarketRateLimitEvent) => void;
}

export function isPluginMarketHostAttached(): boolean {
  return hostAttachedClient;
}

export async function syncDefaultMarketPlugins(
  trigger: PluginMarketSnapshotOptions['trigger'] = 'background',
  options?: SyncDefaultMarketPluginsOptions,
): Promise<DefaultMarketPluginSyncOutcome> {
  if (hostAttachedClient) return 'completed';
  try {
    const owner = getActiveAppSession();
    let reconciliationOutcome: 'completed' | 'failed' | null = null;
    const rateLimitState: { event: PluginMarketRateLimitEvent | null } = { event: null };
    const snapshot = await snapshotAndSignalRemovalNotice({
      trigger,
      onDefaultReconciliationOutcome: (outcome) => {
        reconciliationOutcome = outcome;
      },
      onRateLimited: (info) => {
        rateLimitState.event = info;
        options?.onRateLimited?.(info);
      },
    });
    const currentOwner = getActiveAppSession();
    if (currentOwner.mode !== owner.mode || currentOwner.dataOwnerId !== owner.dataOwnerId ||
        currentOwner.generation !== owner.generation ||
        snapshot.unavailableReason === 'session-switching' ||
        snapshot.unavailableReason === 'authentication-required') return 'deferred';
    if (!isPassiveSharedUserDataInstance()) {
      void service().reconcileByokBindings().catch(() => log.warn('BYOK Plugin reconciliation failed'));
      void service().refreshCustomGitSourcesForBackground({
        onDefaultReconciliationOutcome: (outcome) => {
          if (outcome === 'failed') log.warn('custom marketplace background reconciliation incomplete');
        },
      }).finally(signalRemovalNoticeAvailable).catch(error => {
        log.warn('custom marketplace background refresh deferred', {
          code: isIpcError(error) ? error.code : 'INTERNAL',
        });
      });
    }
    const outcome = defaultMarketPluginSyncOutcome(
      snapshot,
      reconciliationOutcome ?? 'completed',
    );
    if (outcome === 'failed') {
      if (rateLimitState.event?.suppressedByCooldown) {
        log.debug?.('default plugin startup sync skipped during rate-limit cooldown', {
          trigger,
          retryAfterMs: Math.max(0, rateLimitState.event.retryAt - Date.now()),
        });
      } else {
        log.warn('default plugin startup sync incomplete', {
          unavailableReason: snapshot.unavailableReason,
          organizationAccessError: snapshot.organizationAccessError ?? null,
        });
      }
    }
    return outcome;
  } catch (error) {
    log.warn('Plugin market background sync failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'failed';
  }
}

export async function refreshForegroundMarketPlugins(): Promise<'completed' | 'failed'> {
  if (hostAttachedClient) return 'completed';
  try {
    return await service().refreshCatalogForForeground();
  } finally {
    signalRemovalNoticeAvailable();
  }
}

export function configurePluginIdleUpgradeGate(
  config: PluginIdleUpgradeRuntimeConfig | null,
): void {
  if (hostAttachedClient) return;
  service().configureIdleUpgradeGate(config);
}

export function notifyPluginIdleGlobalBusyActivity(): void {
  if (hostAttachedClient) return;
  service().notifyIdleGlobalBusyActivity();
}

export function notifyPluginIdleSystemResume(): void {
  if (hostAttachedClient) return;
  service().notifyIdleSystemResume();
}

export function notifyPluginIdleScreenLocked(): void {
  if (hostAttachedClient) return;
  service().notifyIdleScreenLocked();
}

export function notifyPluginEngineIdle(runtimeId: string): void {
  if (hostAttachedClient) return;
  service().notifyPluginEngineIdle(runtimeId);
}

export function notifyPluginIdleOwnerChanged(): void {
  if (hostAttachedClient) return;
  service().notifyIdleOwnerChanged();
}

export function disposePluginIdleUpgradeGate(): void {
  if (hostAttachedClient) return;
  service().disposeIdleUpgradeGate();
}

async function invokePluginMarket<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    const converted = pluginMarketIpcError(error);
    if (converted) throw converted;
    log.warn('plugin market IPC failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    throwIpcError('INTERNAL', 'Plugin market operation failed');
  }
}

function withMarketDocument<T>(event: IpcMainInvokeEvent, admission: ReturnType<typeof desktopMarketAdmission>, run: () => T) {
  const sender = event.sender;
  const frame = event.senderFrame;
  if (!frame) throwIpcError('PERMISSION_DENIED', 'Market document is unavailable');
  const document = frame.frameToken;
  return runMarketOperation({
    refresh: admission.refresh,
    scope() {
      const session = getActiveAppSession();
      return { owner: JSON.stringify([session.mode, session.dataOwnerId, session.generation]),
        holdGeneration: admission.generation(), realm: getActiveAuthRealm(), serverRoot: getClientEndpoint('pluginApiBaseUrl'),
        revision: String(pluginMarketLedgerRevision()), document };
    },
    assertCurrent() {
      if (sender.isDestroyed() || frame.isDestroyed() || frame.detached || sender.mainFrame.frameToken !== document ||
          isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Market document changed');
      assertTrustedAppRendererEvent(event);
    },
  }, run);
}

export interface PluginMarketIpcOptions {
  readonly hostAttached?: boolean;
}

export const HOST_SERVED_REVIEW_CHANNELS = [
  'plugin-market:review-target',
  'plugin-market:reviews',
  'plugin-market:reviews:v2',
  'plugin-market:reviews:v3',
  'plugin-market:reviews:v4',
  'plugin-market:feedback',
  'plugin-market:feedback-write',
  'plugin-market:my-review',
] as const;

function unsupportedOnAttachedHost(channel: string): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', channel + ' is served by the attached Host');
}

export function registerPluginMarketIpc(options: PluginMarketIpcOptions = {}): void {
  if (registered) return;
  registered = true;
  const hostAttached = options.hostAttached === true;
  hostAttachedClient = hostAttached;
  const admission = desktopMarketAdmission(onAppSessionInvalidated, () => refresh(), hostAttached);
  const scoped = (listener: Parameters<typeof ipcMain.handle>[1]): typeof listener =>
    (event, ...args) => {
      assertTrustedAppRendererEvent(event);
      return withMarketDocument(event, admission, () => listener(event, ...args));
    };
  if (!hostAttached) {
    setGhostUninstallLedgerPreparer((ghostId) =>
      service().prepareLocalUninstallTracking(ghostId),
    );
  }
  ipcMain.handle('plugin-market:snapshot', scoped((event) => {
    return invokePluginMarket(() =>
      snapshotAndSignalRemovalNotice({
        discoveryOnly: true,
        onConsentHoldsChanged: signalUpdateConsentHoldsChanged,
      }),
    );
  }));
  ipcMain.handle('plugin-market:query', scoped((event, input: unknown) => {
    const query = requireObject(input, 'query');
    return invokePluginMarket(() => service().query(query));
  }));
  const activeProviderPages = new WeakMap<Electron.WebContents, symbol>();
  ipcMain.handle('plugin-market:cancel-official-model-plugins', event => {
    assertTrustedAppRendererEvent(event);
    activeProviderPages.delete(event.sender);
  });
  ipcMain.handle('plugin-market:official-model-plugins', (event, cursor: unknown) => {
    assertTrustedAppRendererEvent(event);
    const sender = event.sender;
    const page = Symbol();
    activeProviderPages.set(sender, page);
    return invokePluginMarket(() => service().officialModelPlugins(cursor, () =>
      !sender.isDestroyed() && activeProviderPages.get(sender) === page));
  });
  ipcMain.handle('plugin-market:recommendations', scoped((event, pluginIds?: unknown) => {
    return invokePluginMarket(() => service().recommendations(pluginIds, 'public'));
  }));
  ipcMain.handle('plugin-market:organization-previews', scoped((_event, ids: string[]) =>
    invokePluginMarket(() => service().groupPreviews(ids))));
  ipcMain.handle('plugin-market:public-previews', scoped((_event, ids: string[]) =>
    invokePluginMarket(() => service().groupPreviews(ids, 'public'))));
  ipcMain.handle('plugin-market:lookup', scoped((event, ghostIds: unknown) => {
    if (!Array.isArray(ghostIds)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin identities');
    return invokePluginMarket(() => service().lookup(ghostIds));
  }));
  ipcMain.handle('plugin-market:consume-removal-notice', (event) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:consume-removal-notice');
    return withMarketDocument(event, admission, () => {
      return invokePluginMarket(async () => service().consumeRemovalNotice());
    });
  });
  ipcMain.handle('plugin-market:detail', scoped((event, pluginId: unknown, options?: { includeReadme?: boolean; includeUpdates?: boolean }) => {
    return invokePluginMarket(() =>
      service().detail(requireString(pluginId, 'pluginId'), {
        includeReadme: options?.includeReadme !== false,
        includeUpdates: options?.includeUpdates === true,
      }),
    );
  }));
  ipcMain.handle('plugin-market:author-installations', (event, pluginId: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:author-installations');
    return withMarketDocument(event, admission, () => {
      return invokePluginMarket(() => service().authorUsage(requireString(pluginId, 'pluginId')));
    });
  });
  ipcMain.handle('plugin-market:review-target', (event, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:review-target');
    return withMarketDocument(event, admission, () => {
      const raw = requireObject(request);
      const target = raw.instanceId !== undefined
        ? { instanceId: requireString(raw.instanceId, 'instanceId') }
        : { pluginId: requireString(raw.pluginId, 'pluginId') };
      return invokePluginMarket(() => service().reviewTarget(target));
    });
  });
  const reviewTarget = (value: unknown): import('../../shared/pluginMarket.js').PluginReviewTarget => {
    const raw = requireObject(value);
    return { pluginId: requireString(raw.pluginId, 'pluginId'), serverRoot: requireString(raw.serverRoot, 'serverRoot'),
      ownerKey: requireString(raw.ownerKey, 'ownerKey'), installedVersion: null };
  };
  ipcMain.handle('plugin-market:reviews', (event, target: unknown, cursor: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:reviews');
    return withMarketDocument(event, admission, () => {
      return invokePluginMarket(() => service().reviews(reviewTarget(target), cursor == null ? null : requireString(cursor, 'cursor')));
    });
  });
  ipcMain.handle('plugin-market:reviews:v2', (event, target: unknown, cursor: unknown, textOnly: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:reviews:v2');
    return withMarketDocument(event, admission, () => {
      if (typeof textOnly !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid textOnly');
      return invokePluginMarket(() => service().reviews(reviewTarget(target), cursor == null ? null : requireString(cursor, 'cursor'), textOnly));
    });
  });
  ipcMain.handle('plugin-market:reviews:v3', (event, target: unknown, cursor: unknown, textOnly: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:reviews:v3');
    return withMarketDocument(event, admission, () => {
      if (typeof textOnly !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid textOnly');
      return invokePluginMarket(() => service().reviewsV3(reviewTarget(target), cursor == null ? null : requireString(cursor, 'cursor'), textOnly));
    });
  });
  ipcMain.handle('plugin-market:reviews:v4', (event, target: unknown, cursor: unknown, options: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:reviews:v4');
    return withMarketDocument(event, admission, () => {
      const raw = options == null ? {} : requireObject(options);
      const parsed: { textOnly?: boolean; unreplied?: boolean; sort?: 'latest' | 'activity' } = {};
      if (raw.textOnly !== undefined) {
        if (typeof raw.textOnly !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid textOnly');
        parsed.textOnly = raw.textOnly;
      }
      if (raw.unreplied !== undefined) {
        if (typeof raw.unreplied !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid unreplied');
        parsed.unreplied = raw.unreplied;
      }
      if (raw.sort !== undefined) {
        if (raw.sort !== 'latest' && raw.sort !== 'activity') throwIpcError('INVALID_PARAMS', 'Invalid sort');
        parsed.sort = raw.sort;
      }
      return invokePluginMarket(() => service().reviewsV4(reviewTarget(target), cursor == null ? null : requireString(cursor, 'cursor'), parsed));
    });
  });
  ipcMain.handle('plugin-market:feedback', (event, target: unknown, ids: string[], page?: import('@cindy/plugin-protocol').FeedbackOptions) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:feedback');
    return withMarketDocument(event, admission, () =>
      invokePluginMarket(() => service().feedback(target === null ? null : reviewTarget(target), ids, page)));
  });
  ipcMain.handle('plugin-market:feedback-write', (event, target: unknown, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:feedback-write');
    return withMarketDocument(event, admission, () =>
      invokePluginMarket(() => service().writeFeedback(target === null ? null : reviewTarget(target), input)));
  });
  ipcMain.handle('plugin-market:my-review', (event, target: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:my-review');
    return withMarketDocument(event, admission, () => {
      return invokePluginMarket(() => service().myReview(reviewTarget(target)));
    });
  });
  ipcMain.handle('plugin-market:put-my-review', scoped((event, target: unknown, input: unknown) => {
    const raw = requireObject(input);
    if (typeof raw.anonymous !== 'boolean' || !Number.isInteger(raw.stars) || (raw.stars as number) < 1 || (raw.stars as number) > 5 || typeof raw.text !== 'string' || raw.text.trim().length > 500) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin review');
    }
    return invokePluginMarket(() => service().putMyReview(reviewTarget(target), {
      anonymous: raw.anonymous as boolean, stars: raw.stars as import('@cindy/plugin-protocol').PluginReviewStars, text: raw.text as string,
    }));
  }));
  ipcMain.handle('plugin-market:delete-my-review', (event, target: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => service().deleteMyReview(reviewTarget(target)));
  });
  ipcMain.handle('plugin-market:public-share-preview', scoped((_event, url: unknown) =>
    readPublicPluginShare(requireString(url, 'url')).catch(() => throwIpcError('SHARE_READ_FAILED', 'Could not read public plugin share'))));
  ipcMain.handle('plugin-market:prepare-share', scoped((event, pluginId: unknown, options: unknown) => {
    return preparePluginShare(pluginId, options);
  }));
  ipcMain.handle('plugin-market:local-share-detail', scoped((event, snapshotId: unknown) => {
    return invokePluginMarket(() => readLocalPluginShare(requireString(snapshotId, 'snapshotId')));
  }));
  ipcMain.handle('plugin-market:install-local-share', (event, snapshotId: unknown, expected: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:install-local-share');
    return invokePluginMarket(async () => ({
      ghost: await installLocalPluginShare(requireString(snapshotId, 'snapshotId'), expected, createWindowGhostInstallConsentPrompt(event.sender)),
    }));
  });
  ipcMain.handle('plugin-market:prepare-local-share', scoped((event, instanceId: unknown, operationId: unknown, options: unknown, expected: unknown, uploadConfirmed: unknown) => {
    if (typeof uploadConfirmed !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid upload confirmation');
    const caller = event.sender.id;
    if (!localShareWindows.has(caller)) {
      localShareWindows.add(caller);
      onWebContentsEvent(event.sender, 'did-start-navigation', (details, _url, inPlace, mainFrame) => {
        if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) void releaseLocalPluginSharesForCaller(caller);
      });
      onceWebContentsEvent(event.sender, 'destroyed', () => {
        localShareWindows.delete(caller);
        void releaseLocalPluginSharesForCaller(caller);
      });
    }
    return prepareLocalPluginShare(caller, requireString(instanceId, 'instanceId'), requireString(operationId, 'operationId'),
      requireObject(options) as unknown as import('../../shared/share.js').ShareOptions,
      requireObject(expected) as unknown as import('../../shared/share.js').LocalPluginShareBinding, uploadConfirmed);
  }));
  ipcMain.handle('plugin-market:release-local-share', scoped((event, operationId: unknown) => {
    const id = requireString(operationId, 'operationId');
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) throwIpcError('INVALID_PARAMS', 'Invalid local share operation');
    return releaseLocalPluginShare(event.sender.id, id);
  }));
  ipcMain.handle('plugin-market:local-icons', scoped((event, raw: unknown) => {
    if (!Array.isArray(raw) || raw.length > 8) {
      throwIpcError('INVALID_PARAMS', 'local icon requests must contain at most 8 entries');
    }
    const requests = raw.map((entry) => {
      const payload = requireObject(entry);
      const pluginId = requireString(payload.pluginId, 'pluginId');
      const expectedIconKey = requireString(payload.expectedIconKey, 'expectedIconKey');
      if (pluginId.length > 1024 || !isPluginMarketCustomIconKey(expectedIconKey)) {
        throwIpcError('INVALID_PARAMS', 'Invalid local Plugin icon request');
      }
      return { pluginId, expectedIconKey };
    });
    return invokePluginMarket(() => {
      const request = localIconRequestGate.tryRun(() => service().localIcons(requests));
      if (!request) {
        throwIpcError('PRECONDITION_FAILED', 'Too many local Plugin icon requests');
      }
      return request;
    });
  }));
  ipcMain.handle(
    'plugin-market:install',
    (event, pluginId: unknown, options: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (hostAttached) return unsupportedOnAttachedHost('plugin-market:install');
      const selection = marketInstallSelection(options);
      const owner = getActiveAppSession();
      const ownerStamp = getActiveDataOwnerPushStamp();
      const previouslyInstalled = new Set(
        getGhostManager()
          .list()
          .map((g) => installedGhostStoragePart(g)),
      );
      return invokePluginMarket(async () => {
        const result = await service().install(
          requireString(pluginId, 'pluginId'),
          selection,
          {
            consent: {
              prompt: createWindowGhostInstallConsentPrompt(event.sender),
              initiator: 'user',
            },
            onProgress: (progress) => {
              if (!event.sender.isDestroyed()) event.sender.send(INSTALL_PROGRESS_CHANNEL, progress, ownerStamp);
            },
          },
        );
        if (
          getActiveAppSession().generation === owner.generation &&
          !previouslyInstalled.has(installedGhostStoragePart(result.ghost))
        ) {
          try {
            markGhostRecommendationInstalled(installedGhostStoragePart(result.ghost));
          } catch {
            log.warn('ghost recommendation install history unavailable');
          }
        }
        return result;
      });
    },
  );
  ipcMain.handle('plugin-market:uninstall', (event, pluginId: unknown, target?: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() =>
      service().uninstall(requireString(pluginId, 'pluginId'), readConfirmedGhostUninstall(target)),
    );
  });

  ipcMain.handle('plugin-market:list-sources', scoped((event) => {
    return invokePluginMarket(() => service().listSources());
  }));
  ipcMain.handle('plugin-market:add-source', (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const source = marketSourceSelection(payload);
    return invokePluginMarket(() => service().addSource(source));
  });
  ipcMain.handle('plugin-market:pick-local-source', (event, defaultPath: unknown) => {
    assertTrustedAppRendererEvent(event);
    const hint =
      defaultPath === undefined || defaultPath === null
        ? undefined
        : requireString(defaultPath, 'defaultPath');
    if (hint !== undefined && hint.length > 512) {
      throwIpcError('INVALID_PARAMS', 'defaultPath is too long');
    }
    return invokePluginMarket(() => service().addLocalSourceFromPicker(hint));
  });
  ipcMain.handle('plugin-market:remove-source', (event, name: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() =>
      service().removeSource(requireString(name, 'name')),
    );
  });
  ipcMain.handle('plugin-market:refresh-source', (event, name: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() =>
      service().refreshSource(requireString(name, 'name')),
    );
  });
  ipcMain.handle('plugin-market:git-preflight', (event) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => service().gitPreflight());
  });
  ipcMain.handle('plugin-market:cached-server-icon', (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:cached-server-icon');
    const body = requireObject(payload);
    const sha256 = requireString(body.sha256, 'sha256');
    const variant = body.variant === 'thumb' || body.variant === 'full' ? body.variant : null;
    const url = body.url === undefined || body.url === null
      ? null
      : requireString(body.url, 'url');
    if (!/^[0-9a-f]{64}$/.test(sha256) || !variant || (url !== null && url.length > 2048)) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin market server icon request');
    }
    return pluginMarketServerIconCache.resolve({
      sha256,
      variant,
      url,
      fetch: body.fetch === true,
    });
  });
}
