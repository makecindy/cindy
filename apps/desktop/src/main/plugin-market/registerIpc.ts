import { readConfirmedGhostUninstall } from '../cindy-brain/confirmedGhostUninstall.js';
import os from 'node:os';

import { ipcMain } from 'electron';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';

import { isIpcError } from '../../shared/ipc-errors.js';
import { pluginMarketIpcError } from './ipcError.js';
import {
  isGhostInstallApprovalToken,
  type GhostManifest,
} from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import {
  isPluginMarketCustomIconKey,
  isPluginMarketInstallEntry,
  PLUGIN_TASK_RECOMMENDATIONS_COLLECTION,
  type PluginMarketSnapshot,
} from '../../shared/pluginMarket.js';
import {
  createWindowGhostInstallConsentPrompt,
  sendToTrustedAppWindows,
  getGhostManager,
  setGhostUninstallLedgerPreparer,
} from '../cindy-brain/index.js';
import { createLogger } from '../logger.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { getActiveAppSession, getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { isPassiveSharedUserDataInstance } from '../authManager.js';
import { markGhostRecommendationInstalled } from '../cindy-brain/ghostRecommendationStore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { parseMarketSource } from './sources/parse.js';
import { LocalIconRequestGate } from './localIconRequestGate.js';
import { pluginMarketServerIconCache } from './serverIconCacheHost.js';
import {
  getPluginMarketService as service,
  type PluginIdleUpgradeRuntimeConfig,
  type PluginMarketSnapshotOptions,
} from './service.js';
import type { PluginMarketRateLimitEvent } from './rateLimit.js';
import type { PluginSceneSignals } from './sceneRecommendations.js';

import { preparePluginShare } from './sharing.js';
import { installLocalPluginShare, readLocalPluginShare, prepareLocalPluginShare, releaseLocalPluginShare, releaseLocalPluginSharesForCaller } from './localSharing.js';

const log = createLogger('plugin-market-ipc');
let registered = false;
const REMOVAL_NOTICE_AVAILABLE_CHANNEL = 'plugin-market:removal-notice-available';
const UPDATE_CONSENT_HOLDS_CHANGED_CHANNEL = 'plugin-market:update-consent-holds-changed';
/** Local display push for the window running an install; not on the device-link allowlist. */
const INSTALL_PROGRESS_CHANNEL = 'plugin-market:install-progress';
const SCENE_RECOMMENDATIONS_CHANGED_CHANNEL = 'plugin-market:scene-recommendations-changed';
const localIconRequestGate = new LocalIconRequestGate();
const localShareWindows = new Set<number>();

function invalidateTaskPluginRecommendations(taskIds: readonly string[], ownerStamp: ReturnType<typeof getActiveDataOwnerPushStamp>): void {
  if (!taskIds.length) return;
  for (const taskId of taskIds) sendToTrustedAppWindows(SCENE_RECOMMENDATIONS_CHANGED_CHANNEL, { taskId, ownerStamp });
  tapWindowBroadcast(REMOTE_RESOURCE_CHANGED_CHANNEL, {
    collectionId: PLUGIN_TASK_RECOMMENDATIONS_COLLECTION,
    resourceRefs: taskIds.map(taskId => ({ collectionId: PLUGIN_TASK_RECOMMENDATIONS_COLLECTION, kind: 'task', id: taskId })),
  }, ownerStamp);
}

/** Main entry after an accepted human input. Only the card identity is sent to the window. */
export async function publishTaskPluginRecommendations(taskId: string, messageClientId: string,
  signals: PluginSceneSignals, assertCurrent: () => void): Promise<void> {
  const ownerStamp = getActiveDataOwnerPushStamp();
  const batch = await service().recommendPluginsForTask(taskId, messageClientId, signals, assertCurrent);
  if (!batch) return;
  assertCurrent();
  invalidateTaskPluginRecommendations([taskId], ownerStamp);
}

/** Both controllers and local windows receive the changes made by the shared mute. */
export async function muteTaskPluginRecommendation(taskId: string, pluginId: string, assertCurrent?: () => void): Promise<void> {
  const ownerStamp = getActiveDataOwnerPushStamp();
  const affectedTasks = await service().muteTaskPluginRecommendation(taskId, pluginId, assertCurrent);
  invalidateTaskPluginRecommendations(affectedTasks, ownerStamp);
}

function signalRemovalNoticeAvailable(): void {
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
    // 清理已成功但后续默认安装等步骤失败时，pending 仍必须通知 Renderer；
    // snapshot 的原始异常继续向上抛，不把通知信号伪装成整轮成功。
    signalRemovalNoticeAvailable();
  }
}

/**
 * Reuse the market snapshot reconciliation outside the Plugins page so
 * default-install plugins are provisioned and stable-source updates are applied
 * as soon as an app owner is ready. Resume and periodic maintenance retry it.
 */
export type DefaultMarketPluginSyncOutcome = 'completed' | 'deferred' | 'failed';

export function defaultMarketPluginSyncOutcome(
  snapshot: PluginMarketSnapshot,
  reconciliationOutcome: 'completed' | 'failed' = 'completed',
): DefaultMarketPluginSyncOutcome {
  // The organization catalog was not reconciled. Only an upgrade can fix a
  // client-version rejection; every other reason may clear on retry.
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

export async function syncDefaultMarketPlugins(
  trigger: PluginMarketSnapshotOptions['trigger'] = 'background',
  options?: SyncDefaultMarketPluginsOptions,
): Promise<DefaultMarketPluginSyncOutcome> {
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
    // Reconcile the official market/current cache first, so an unreachable Git
    // source cannot prevent that work. Page reads never trigger this network step.
    // Authentication waits for the existing cache reconciliation, never Git fetch.
    // Focus/periodic callers bypass the auth startup passive gate. Cache leases
    // are process-local, so a shared preview must leave Git writes to primary.
    if (!isPassiveSharedUserDataInstance()) {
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

/** Signal foreground removals without requesting another snapshot or disk scan. */
export async function refreshForegroundMarketPlugins(): Promise<'completed' | 'failed'> {
  try {
    return await service().refreshCatalogForForeground();
  } finally {
    // A removal can succeed before a later maintenance step fails.
    signalRemovalNoticeAvailable();
  }
}

export function configurePluginIdleUpgradeGate(
  config: PluginIdleUpgradeRuntimeConfig | null,
): void {
  service().configureIdleUpgradeGate(config);
}

export function notifyPluginIdleGlobalBusyActivity(): void {
  service().notifyIdleGlobalBusyActivity();
}

export function notifyPluginIdleSystemResume(): void {
  service().notifyIdleSystemResume();
}

export function notifyPluginIdleScreenLocked(): void {
  service().notifyIdleScreenLocked();
}

export function notifyPluginEngineIdle(runtimeId: string): void {
  service().notifyPluginEngineIdle(runtimeId);
}

export function notifyPluginIdleOwnerChanged(): void {
  service().notifyIdleOwnerChanged();
}

export function disposePluginIdleUpgradeGate(): void {
  service().disposeIdleUpgradeGate();
}

/**
 * Preserve stable IPC errors and hide internal/network messages from the
 * renderer. Detailed failures stay in main logs; the renderer localizes by
 * code and uses a generic fallback for INTERNAL.
 */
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

export interface PluginMarketIpcOptions {
  /**
   * 附着在 Host 上的客户端窗口：Host 才是插件事实的权威。评价族通道由 4C-2 的 Host
   * 绑定提供，本地不得再用本机的安装快照与 token 计算安装状态。
   */
  readonly hostAttached?: boolean;
}

/**
 * 评价族在附着模式下必须显式拒绝，而不是回落到桌面本地 service。
 * 本地 service 会按本机安装快照与本地 token 计算 installedVersion / canReadOwnReview。
 */
export const HOST_SERVED_REVIEW_CHANNELS = [
  'plugin-market:review-target',
  'plugin-market:reviews',
  'plugin-market:my-review',
] as const;

function unsupportedOnAttachedHost(channel: string): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', channel + ' is served by the attached Host');
}

/** 注册 renderer 可用的只读市场与显式安装/卸载写路径。 */
export function registerPluginMarketIpc(options: PluginMarketIpcOptions = {}): void {
  if (registered) return;
  registered = true;
  const hostAttached = options.hostAttached === true;
  setGhostUninstallLedgerPreparer((ghostId) =>
    service().prepareLocalUninstallTracking(ghostId),
  );
  ipcMain.handle('plugin-market:snapshot', (event) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() =>
      snapshotAndSignalRemovalNotice({
        discoveryOnly: true,
        onConsentHoldsChanged: signalUpdateConsentHoldsChanged,
      }),
    );
  });
  ipcMain.handle('plugin-market:query', (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const query = requireObject(input, 'query');
    return invokePluginMarket(() => service().query(query));
  });
  ipcMain.handle('plugin-market:task-recommendations', (event, taskId: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(async () => service().taskPluginRecommendations(requireString(taskId, 'taskId')));
  });
  ipcMain.handle('plugin-market:mute-task-recommendation', (event, taskId: unknown, pluginId: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() =>
      muteTaskPluginRecommendation(requireString(taskId, 'taskId'), requireString(pluginId, 'pluginId')),
    );
  });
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
  ipcMain.handle('plugin-market:recommendations', (event, pluginIds?: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => service().recommendations(pluginIds, 'public'));
  });
  ipcMain.handle('plugin-market:lookup', (event, ghostIds: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!Array.isArray(ghostIds)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin identities');
    return invokePluginMarket(() => service().lookup(ghostIds));
  });
  ipcMain.handle('plugin-market:consume-removal-notice', (event) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(async () => service().consumeRemovalNotice());
  });
  ipcMain.handle('plugin-market:detail', (event, pluginId: unknown, options?: { includeReadme?: boolean; includeUpdates?: boolean }) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() =>
      service().detail(requireString(pluginId, 'pluginId'), {
        includeReadme: options?.includeReadme !== false,
        includeUpdates: options?.includeUpdates === true,
      }),
    );
  });
  ipcMain.handle('plugin-market:review-target', (event, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:review-target');
    const raw = requireObject(request);
    const target = raw.instanceId !== undefined
      ? { instanceId: requireString(raw.instanceId, 'instanceId') }
      : { pluginId: requireString(raw.pluginId, 'pluginId') };
    return invokePluginMarket(() => service().reviewTarget(target));
  });
  const reviewTarget = (value: unknown): import('../../shared/pluginMarket.js').PluginReviewTarget => {
    const raw = requireObject(value);
    return { pluginId: requireString(raw.pluginId, 'pluginId'), serverRoot: requireString(raw.serverRoot, 'serverRoot'),
      ownerKey: requireString(raw.ownerKey, 'ownerKey'), installedVersion: null };
  };
  ipcMain.handle('plugin-market:reviews', (event, target: unknown, cursor: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:reviews');
    return invokePluginMarket(() => service().reviews(reviewTarget(target), cursor == null ? null : requireString(cursor, 'cursor')));
  });
  ipcMain.handle('plugin-market:my-review', (event, target: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (hostAttached) return unsupportedOnAttachedHost('plugin-market:my-review');
    return invokePluginMarket(() => service().myReview(reviewTarget(target)));
  });
  ipcMain.handle('plugin-market:put-my-review', (event, target: unknown, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const raw = requireObject(input);
    if (typeof raw.anonymous !== 'boolean' || !Number.isInteger(raw.stars) || (raw.stars as number) < 1 || (raw.stars as number) > 5 || typeof raw.text !== 'string' || raw.text.trim().length > 500) {
      throwIpcError('INVALID_PARAMS', 'Invalid Plugin review');
    }
    return invokePluginMarket(() => service().putMyReview(reviewTarget(target), {
      anonymous: raw.anonymous as boolean, stars: raw.stars as import('@cindy/plugin-protocol').PluginReviewStars, text: raw.text as string,
    }));
  });
  ipcMain.handle('plugin-market:delete-my-review', (event, target: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => service().deleteMyReview(reviewTarget(target)));
  });
  ipcMain.handle('plugin-market:author-usage', (event, pluginId: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => service().authorUsage(requireString(pluginId, 'pluginId')));
  });
  ipcMain.handle('plugin-market:prepare-share', (event, pluginId: unknown, options: unknown) => {
    assertTrustedAppRendererEvent(event);
    return preparePluginShare(pluginId, options);
  });
  ipcMain.handle('plugin-market:local-share-detail', (event, snapshotId: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => readLocalPluginShare(requireString(snapshotId, 'snapshotId')));
  });
  ipcMain.handle('plugin-market:install-local-share', (event, snapshotId: unknown, expected: unknown) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(async () => ({
      ghost: await installLocalPluginShare(requireString(snapshotId, 'snapshotId'), expected, createWindowGhostInstallConsentPrompt(event.sender)),
    }));
  });
  ipcMain.handle('plugin-market:prepare-local-share', (event, instanceId: unknown, operationId: unknown, options: unknown, expected: unknown, uploadConfirmed: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof uploadConfirmed !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid upload confirmation');
    const caller = event.sender.id;
    if (!localShareWindows.has(caller)) {
      localShareWindows.add(caller);
      event.sender.once('destroyed', () => {
        localShareWindows.delete(caller);
        void releaseLocalPluginSharesForCaller(caller);
      });
    }
    return prepareLocalPluginShare(caller, requireString(instanceId, 'instanceId'), requireString(operationId, 'operationId'),
      requireObject(options) as unknown as import('../../shared/share.js').ShareOptions,
      requireObject(expected) as unknown as import('../../shared/share.js').LocalPluginShareBinding, uploadConfirmed);
  });
  ipcMain.handle('plugin-market:release-local-share', (event, operationId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(operationId, 'operationId');
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(id)) throwIpcError('INVALID_PARAMS', 'Invalid local share operation');
    return releaseLocalPluginShare(event.sender.id, id);
  });
  ipcMain.handle('plugin-market:local-icons', (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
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
  });
  ipcMain.handle(
    'plugin-market:install',
    (event, pluginId: unknown, options: unknown) => {
      assertTrustedAppRendererEvent(event);
      const obj =
        typeof options === 'object' && options !== null
          ? (options as {
              expectedReleaseId?: unknown;
              expectedInstalledApproval?: unknown;
              expectedManifest?: unknown;
              allowSourceReplacement?: unknown;
              installSource?: unknown;
            })
          : null;
      const expectedReleaseId = requireString(obj?.expectedReleaseId, 'expectedReleaseId');
      const expectedInstalledApproval = obj?.expectedInstalledApproval;
      const expectedManifest =
        obj?.expectedManifest === undefined
          ? undefined
          : (requireObject(obj.expectedManifest) as unknown as GhostManifest);
      if (
        expectedInstalledApproval !== undefined &&
        !isGhostInstallApprovalToken(expectedInstalledApproval)
      ) {
        throwIpcError(
          'INVALID_PARAMS',
          'expectedInstalledApproval must come from ghosts:list',
        );
      }
      const allowSourceReplacement = obj?.allowSourceReplacement;
      if (typeof allowSourceReplacement !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'allowSourceReplacement must be a boolean');
      }
      const owner = getActiveAppSession();
      // Every push carries the owner that started this install; after an account or mode switch
      // the renderer drops it instead of drawing it on the new owner's plugin.
      const ownerStamp = getActiveDataOwnerPushStamp();
      const previouslyInstalled = new Set(
        getGhostManager()
          .list()
          .map((g) => installedGhostStoragePart(g)),
      );
      return invokePluginMarket(async () => {
        const result = await service().install(
          requireString(pluginId, 'pluginId'),
          {
            expectedReleaseId,
            ...(expectedInstalledApproval !== undefined ? { expectedInstalledApproval } : {}),
            ...(expectedManifest !== undefined ? { expectedManifest } : {}),
            ...(isPluginMarketInstallEntry(obj?.installSource) ? { installSource: obj.installSource } : {}),
            allowSourceReplacement,
          },
          // 首装与扩权更新的确认框投给发起安装的这个窗口。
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

  /* ------------------------- 自定义市场源管理 ------------------------- */

  ipcMain.handle('plugin-market:list-sources', (event) => {
    assertTrustedAppRendererEvent(event);
    return invokePluginMarket(() => service().listSources());
  });
  ipcMain.handle('plugin-market:add-source', (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const obj = requireObject(payload);
    const source = requireString(obj.source, 'source');
    if (source.length > 512) throwIpcError('INVALID_PARAMS', 'source is too long');
    const ref =
      obj.ref === undefined || obj.ref === null
        ? undefined
        : requireString(obj.ref, 'ref');
    if (ref !== undefined && ref.length > 128) {
      throwIpcError('INVALID_PARAMS', 'ref is too long');
    }
    let sparsePaths: string[] | undefined;
    if (obj.sparsePaths !== undefined && obj.sparsePaths !== null) {
      if (!Array.isArray(obj.sparsePaths) || obj.sparsePaths.length > 32) {
        throwIpcError('INVALID_PARAMS', 'sparsePaths must be an array of at most 32 entries');
      }
      sparsePaths = obj.sparsePaths.map((entry) => {
        const value = requireString(entry, 'sparsePaths entry');
        if (value.length > 256) throwIpcError('INVALID_PARAMS', 'sparsePaths entry is too long');
        return value;
      });
    }
    // 本地目录不接受 Renderer 直传的绝对路径:XSS 控制下的 Renderer 自报路径
    // 不构成用户授权(frame 校验只证明来源窗口,不证明用户选择了这个目录)。
    // 本地来源一律走 pick-local-source(Main 原生目录选择器,选择即授权)。
    const parsed = parseMarketSource(
      { source, ...(ref !== undefined ? { ref } : {}), ...(sparsePaths !== undefined ? { sparsePaths } : {}) },
      os.homedir(),
    );
    if (parsed.ok && parsed.source.type === 'local') {
      throwIpcError('INVALID_PARAMS', 'Local folders must be added via the directory picker');
    }
    return invokePluginMarket(() =>
      service().addSource({
        source,
        ...(ref !== undefined ? { ref } : {}),
        ...(sparsePaths !== undefined ? { sparsePaths } : {}),
      }),
    );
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
    // 授权来自用户在 Main 原生选择器里的选择;hint 只影响初始定位。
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
