import { flushStandbyUsage, importStandbyUsage } from './providerShareAvailabilityUsage.js';
import { publishShareAvailability, refreshStandbyGuests } from './providerShareAvailability.js';
import {
  resetAllStandbySyncBackoff,
  resetStandbyCatalogBackoff,
  resetStandbyPublishBackoff,
  resetStandbyUsageBackoff,
} from './providerShareAvailabilityBackoff.js';
import { onProviderGroupChanged } from '../provider-group/store.js';
import { onRemoteProviderAccessChanged } from '../maker-host/remote-provider-access-store.js';
import { onDeviceLinkSettingChanged } from './settings-store.desktop.js';
import { isProviderShareMemberBudget } from '../../shared/providerShareBudget.js';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../shared/controlledModelCatalog.js';
import { readMemberBudgetStatus, supportsMemberBudget } from './providerShareBudgetRuntime.js';
import { isRemoteAgentLimitsPatch } from '../../shared/remoteAgentLimits.js';
import { supportsSubscriptionFastPolicy, unifiedModelKeyId, type AgentKind } from '@cindy/model-providers';
import { providerFastPolicy } from '../maker-host/provider-fast-policy-store.js';
import { notifySubscriptionFastPolicyChanged } from '../maker-host/subscription-fast-policy.js';
import { invalidateSharedProviderCatalogCache, notifyProviderShareCatalogChanged } from './dispatch.desktop.js';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc.js';
import { readRemoteAgentLimitsState, saveRemoteAgentLimits } from '../remote-agent/host/limitsStore.js';
import { remoteAgentLimitUsage, revalidateRemoteModelAccess } from './dispatch.desktop.js';
/**
 * 供应商分享的本机接线：分享者与受邀者两侧运行时的起停、推送给 Renderer、系统通知，以及
 * Renderer 的命令通道。账号操作只接受本机应用窗口，不能经设备互联从别的电脑调用。
 */
import { app, BrowserWindow, ipcMain, Notification } from 'electron';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';
import { PROVIDER_MEDIA_FIELDS } from '@cindy/model-providers';

import {
  PROVIDER_SHARE_LINK_TTL_MS,
  PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  MAX_FRAME_BYTES,
  REMOTE_AGENT_CHANNEL,
  isProviderAccessDeniedError,
  DeviceLinkError,
  parseProviderSharePeer,
  providerShareGuestPeer,
  providerShareFavoriteSource,
  scrubProviderShareLabel,
  scrubSharedProviderCatalog,
  type InvokeResultPayload,
  type ProviderShareFavoriteSource,
  type ProviderShareReceived,
  type ProviderShareReceivedCatalog,
} from '@cindy/device-link';

import {
  PROVIDER_SHARE_IPC,
  type ProviderShareCommand,
  type ProviderShareLinkCreated,
  type ProviderShareMemberView,
  type ProviderShareModelUsageView,
  type ProviderShareMoney,
  type ProviderShareOwnerState,
  type ProviderShareUsageRange,
  type ProviderOwnUsageView,
  type ProviderPartyUsageView,
  type ProviderUsageDayView,
  type ProviderUsageHistoryView,
} from '../../shared/providerShare.js';
import { getAuthState, getDeviceId } from '../authManager.js';
import { type ProviderShareInsights, parseProviderShareInsights, PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../shared/providerShareInsights.js';
import { isProviderGroupProviderId } from '../../shared/providerGroup.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { getPluginHarnessRegistry, requestPluginHarnessRefresh } from '../cindy-brain/pluginHarnesses.js';
import { onPluginHarnessModelsChanged } from '../maker-host/acp-host.js';
import { isPluginEngineOfferedToGuests } from '../maker-host/pluginEngineRemoteUse.js';
import { onPluginEnginePrefsChanged } from '../maker-host/plugin-engine-prefs-store.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import { providerShareVisibility } from './providerShareVisibility.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { isRemoteModelSelection, type RemoteModelAccessView } from '../../shared/remoteModelAccess.js';
import { createProviderShareInsightsReader } from './providerShareInsights.js';
import { readProviderShareQuota, readProviderShareQuotaAccountResult } from './providerShareQuota.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { focusMainWindow } from '../deepLink.js';
import { isFocusedAppContentWindow } from '../windowFocusClassifier.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { getGatewayModelPricing, getModelPriceQuote } from '../usage/modelPricing.js';
import {
  getReferenceModelPricing,
  readModelPriceOverridesSnapshot,
  type ModelPriceOverridesSnapshot,
} from '../usage/referenceModelPricing.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';
import {
  computePriceQuoteTurnMoney,
  isOfficialAnthropicProviderConnection,
  normalizeModelIdForPricing,
} from '../usage/turnCostCalculator.js';
import { rememberIssuedClipboardText } from '../textClipboard.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../appSessionState.js';
import { normalizeProviderShareMemberNote, PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH } from '../../shared/providerShareMemberNote.js';
import { providerShareMemberNotes, providerShareReceivedNotes } from './providerShareMemberNotes.js';
import { exportProviderShareRoster } from './providerShareRosterExport.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { readProviderManagementShares } from '../provider-group/managementClient.js';
import type { ProviderShareManagementCommand } from '../../shared/providerManagement.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import {
  abortProviderShareReshareRuns,
  getControllerDisplayName,
  providerShareActiveControllers,
  revokeProviderShareControllers,
  setProviderShareAccess,
} from './dispatch.desktop.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { tapWindowBroadcast } from './broadcast-tap.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { broadcast as broadcastLocal } from './index.js';
import { isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, providerShareApi, providerShareLinkFor, providerShareOwnerKey } from './providerShareApi.js';
import { configureProviderShareApprovalWindows } from './providerShareApprovalWindows.js';
import {
  findReceivedShare,
  providerShareAccessEpoch,
  providerShareReceivedChangeSequence,
  getReceivedShares,
  isReceivedSharesReady,
  getReceivedSharesSnapshot,
  leaveProviderShare,
  notifyReceivedShareCatalogChanged,
  previewProviderShare,
  parseProviderShareAgentDeviceId,
  providerShareDirectoryRegion,
  refreshReceivedShares,
  resolveRemoteAgentTargetWhenReady,
  sendProviderShareRequest,
  getProviderShareRequest,
  startProviderShareGuest,
  stopProviderShareGuest,
  withdrawProviderShareRequest,
  getConfirmedReceivedShareIds,
} from './providerShareGuest.js';
import { agentNetSharingRoute } from './agentNetSharing.js';
import { handleProviderShareAgentNetLink, linkReceivedProviderShares, reconcileLinkedProviderShares,
  revokeLinkedProviderShareGuests } from './agentNetLinkedShares.js';
import {
  configureProviderShareGuestPrefs,
  invalidateProviderShareGuestPrefsCache,
  isProviderShareCredentialConsentSkipped,
} from './providerShareGuestPrefs.js';
import { setProviderShareCredentialConsentFromIpc } from './providerShareGuestPrefsIpc.js';
import {
  applyLocalMemberChange,
  applyLocalRequestDecision,
  clearProviderShareRequestQuiet,
  ensureProviderSharePeerKnown,
  getProviderShareHostCompleteSnapshot,
  getProviderShareHostSnapshot,
  getProviderShareQuietRequestIds,
  getProviderShareWatchedRequests,
  markProviderShareHostActive,
  ownedProviderShareGuestAccess,
  providerShareGuestAccess,
  providerShareAccessRevision,
  providerShareGuestDenial,
  providerShareMemberMatcher,
  quietProviderShareRequests,
  refreshProviderShareHost,
  startProviderShareHost,
  stopProviderShareHost,
} from './providerShareHost.js';
import {
  decideProviderShareReshare,
  listProviderShareReshares,
  pruneProviderShareReshares,
  setProviderShareReshareEvents,
  type ProviderShareResharePeer,
  type ProviderShareReshareEvents,
  type ProviderShareReshareRecord,
} from './providerShareReshare.js';
import { getProviderShareUsageStore, installProviderShareUsageStore, providerUsageLocalDay } from './providerShareUsageStore.js';
import { readDeviceLinkSettings, readLastKnownDeviceNames } from './settings-store.desktop.js';
import { currentProviderPartyUsageStore, type ProviderPartyUsage } from '../usage/providerPartyUsageStore.js';

const log = createLogger('provider-share');

type Broadcast = (channel: string, payload: unknown) => void;
/** 经设备互联读分享者电脑的目录(index.ts 注入 remoteBackgroundInvoke，避免循环依赖)。 */
type ShareInvoke = (agentDeviceId: string, channel: string, args: unknown[], options?: { preSend?: () => void }) => Promise<InvokeResultPayload>;

let broadcastFn: Broadcast | null = null;
let shareInvoke: ShareInvoke | null = null;
let running = false;
let directForgetTimer: ReturnType<typeof setInterval> | null = null;
let directForgetWork: Promise<void> | null = null;
let directForgetAgain = false;
let directForgetCursor = 0;
let directForgetEpoch = 0;
let notificationSequence = 0;

function emit(channel: string, payload: unknown): void {
  try {
    broadcastFn?.(channel, payload);
  } catch (error) {
    log.warn('provider share broadcast failed', { channel, error: String(error) });
  }
}

function notifyControlledModelCatalogChanged(receivedChangeSequence?: number): void {
  const payload = receivedChangeSequence === undefined ? {} : { receivedChangeSequence };
  emit(CONTROLLED_MODEL_CATALOG_CHANGED, payload);
  tapWindowBroadcast(CONTROLLED_MODEL_CATALOG_CHANGED, payload);
}

function appInForeground(): boolean {
  return BrowserWindow.getAllWindows().some((win) => isFocusedAppContentWindow(win) && win.isVisible());
}

/** 系统通知：不含配对码(产品规则 §6.1)。点击把窗口拉到前台并打开对应界面。 */
async function notify(title: string, body: string, onClick: () => void): Promise<void> {
  if (appInForeground() || !Notification.isSupported()) return;
  try {
    const [{ getDesktopNotificationsEnabled }, { isLocalPrivacyScreenActive }] = await Promise.all([
      import('../notificationService.js'),
      import('../remote-desktop/privacyScreenPresence.js'),
    ]);
    if (!getDesktopNotificationsEnabled() || isLocalPrivacyScreenActive()) return;
  } catch {
    return;
  }
  const notification = new Notification({ title, body });
  // Local sequence only: never log notification text, pairing codes or share URLs.
  const sequence = ++notificationSequence;
  const trace = (phase: string) => log.info('share notification lifecycle', { sequence, phase });
  trace('created');
  notification.on('show', () => trace('show'));
  notification.on('click', () => {
    trace('click');
    focusMainWindow();
    onClick();
  });
  notification.on('close', () => trace('close'));
  notification.on('failed', () => trace('failed'));
  showLocalDesktopNotification(notification);
}

function format(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, value), template);
}

function revoke(match: (controller: string) => boolean, purge: boolean): void {
  if (purge) {
    void (async () => {
      const scope = providerShareOwnerKey();
      const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
      await store.enqueueDirectCleanup(scope, (target) => match(providerShareGuestPeer(
        target.shareId, target.memberId, target.guestDeviceId,
      )));
      await retryDirectForgets();
    })().catch((error: unknown) => {
      log.warn('provider share direct guest cleanup could not be queued', { error: String(error) });
    });
  }
  void revokeProviderShareControllers(match, purge).catch((error) => {
    log.warn('provider share revoke failed', { purge, error: error instanceof Error ? error.message : String(error) });
  });
  // A paused or removed guest also loses the Agent-Net lease of a share it moved off Device Link.
  try { revokeLinkedProviderShareGuests(match); }
  catch (error) { log.warn('linked share revoke failed', { error: error instanceof Error ? error.message : String(error) }); }
}

/** O's durable deletion queue survives offline M and an O restart. Only an ACK removes a target. */
function retryDirectForgets(): Promise<void> {
  if (directForgetWork) {
    directForgetAgain = true;
    return directForgetWork;
  }
  const invoke = shareInvoke;
  if (!running || !invoke) return Promise.resolve();
  const epoch = directForgetEpoch;
  const work = (async () => {
    const assertCurrent = captureProviderManagementScope();
    const scope = providerShareOwnerKey();
    const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
    const batch = store.listPendingDirectCleanup(scope, 32, directForgetCursor);
    directForgetCursor += batch.length;
    for (let index = 0; index < batch.length; index += 4) {
      await Promise.allSettled(batch.slice(index, index + 4).map(async (target) => {
        if (!target.pendingId || epoch !== directForgetEpoch || !running) return;
        try {
          const result = await invoke(target.executorDeviceId, REMOTE_AGENT_CHANNEL, [{
            op: 'forget', directGuest: { shareId: target.shareId, memberId: target.memberId,
              guestDeviceId: target.guestDeviceId, forgetId: target.pendingId,
              cleanupEpoch: target.cleanupEpoch },
          }], { preSend: assertCurrent });
          if (!result.ok) throw new Error(result.error?.code ?? 'remote cleanup failed');
          assertCurrent();
          if (epoch !== directForgetEpoch || !running || providerShareOwnerKey() !== scope) return;
          await store.acknowledgeDirectCleanup(target);
        } catch (error) {
          log.warn('provider share direct guest cleanup delivery failed', { error: String(error) });
        }
      }));
    }
  })().catch((error: unknown) => {
    log.warn('provider share direct guest cleanup retry failed', { error: String(error) });
  }).finally(() => {
    if (directForgetWork !== work) return;
    directForgetWork = null;
    if (directForgetAgain) {
      directForgetAgain = false;
      void retryDirectForgets();
    }
  });
  directForgetWork = work;
  return work;
}

/** 转分享记录所属的那台组所在电脑(受邀者对端)。 */
function reshareControllerMatcher(record: ProviderShareResharePeer): (controller: string) => boolean {
  return (controller) => {
    const peer = parseProviderSharePeer(controller);
    return peer?.role === 'guest' && peer.shareId === record.shareId && peer.memberId === record.memberId
      && peer.deviceId === record.deviceId;
  };
}

/** 撤回了对这些人的同意：结束受邀者的组替他们转来的任务(provider-sharing.md §4.3)。 */
function abortReshares(records: readonly ProviderShareReshareRecord[]): void {
  for (const record of records) {
    void abortProviderShareReshareRuns(reshareControllerMatcher(record), record.key).catch((error) => {
      log.warn('provider share reshare abort failed', { error: error instanceof Error ? error.message : String(error) });
    });
  }
}

/** 删掉成员(或已不在这台的分享)名下的转分享记录；删了就让管理页重读。 */
function pruneReshares(match: (record: ProviderShareReshareRecord) => boolean): void {
  void pruneProviderShareReshares(match).then((removed) => {
    if (removed.length > 0) emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
  }).catch((error: unknown) => {
    log.warn('provider share reshare cleanup failed', { error: error instanceof Error ? error.message : String(error) });
  });
}

const reshareEvents: ProviderShareReshareEvents = {
  requested(records) {
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    emit(PROVIDER_SHARE_IPC.RESHARE_REQUESTED, null);
    const first = records[0];
    if (!first) return;
    const share = getProviderShareHostSnapshot().find((item) => item.shareId === first.shareId);
    const owner = share?.members.find((member) => member.memberId === first.memberId)?.displayName ?? '';
    if (!share) return;
    void notify(
      t('providerShare.notification.reshareTitle'),
      format(t('providerShare.notification.reshareBody'), { owner, name: first.name, provider: share.providerLabel }),
      () => emit(PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: share.providerId }),
    );
  },
  changed() {
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
  },
  revoked(records) {
    abortReshares(records);
  },
};

/** 设备互联连上(本实例持有连接)时启动；断开、登出或失去持有权时停止。 */
const POLICY_CHANGE_DEBOUNCE_MS = 500;
const MAX_AVAILABILITY_SHARE_SNAPSHOTS = 2048;
let stopAvailabilityPublisher: (() => void) | undefined;
let availabilityPublishing = false;
let availabilityPendingPublish = false;
let availabilityPendingGuests = false;
let availabilityPendingUsage = false;
let availabilityPublisherEpoch = 0;
let availabilitySnapshot: string | undefined;
let availabilityShareSnapshots = new Map<string, string>();
function queueAvailabilitySync(reasons: { publish?: boolean; guests?: boolean; usage?: boolean }): void {
  if (!running) return;
  if (reasons.publish) availabilityPendingPublish = true;
  if (reasons.guests) availabilityPendingGuests = true;
  if (reasons.usage) availabilityPendingUsage = true;
  if (!availabilityPendingPublish && !availabilityPendingGuests && !availabilityPendingUsage) return;
  if (availabilityPublishing) return;
  availabilityPublishing = true;
  void (async () => {
    try {
      while (running && (availabilityPendingPublish || availabilityPendingGuests || availabilityPendingUsage)) {
        const doPublish = availabilityPendingPublish;
        const doGuests = availabilityPendingGuests;
        const doUsage = availabilityPendingUsage;
        availabilityPendingPublish = false;
        availabilityPendingGuests = false;
        availabilityPendingUsage = false;
        const epoch = availabilityPublisherEpoch;
        const selfDeviceId = getDeviceId();
        const shares = getProviderShareHostSnapshot();
        const legacyAllowed = isLegacyProviderShareAvailabilityAllowed();
        // 原生 Agent-Net V2/V3 分享走直连备用机制，不在旧 device-link-server 存在记录；
        // 旧 V1 分享（含改走 Agent-Net 链路的 linked shares）在允许 legacy 时继续同步。
        const standbyShares = legacyAllowed
          ? shares.filter(share =>
            !pluginEngineKeyFromProviderId(share.providerId)
            && !isAgentNetProviderShare(share.shareId)
            && (!share.hostDeviceId || !selfDeviceId || share.hostDeviceId === selfDeviceId),
          )
          : [];
        const tasks: Array<() => Promise<void>> = [];
        if (doGuests && legacyAllowed) tasks.push(refreshStandbyGuests);
        if (doPublish && standbyShares.length > 0) tasks.push(() => publishShareAvailability(standbyShares));
        if (doUsage && legacyAllowed) {
          tasks.push(flushStandbyUsage);
          for (const share of standbyShares) tasks.push(() => importStandbyUsage(share.shareId));
        }
        for (const work of tasks) {
          if (!running || epoch !== availabilityPublisherEpoch) break;
          try { await work(); }
          catch (error) { log.warn('shared standby synchronization unavailable', { error: String(error) }); }
        }
      }
    } finally { availabilityPublishing = false; }
  })();
}
export function startProviderShareRuntime(broadcast: Broadcast, options: { invoke?: ShareInvoke } = {}): void {
  stopAvailabilityPublisher?.();
  resetAllStandbySyncBackoff();
  const pluginCatalogSnapshots = new Map<string, string>();
  const receivedStandbyOnline = new Map<string, boolean | undefined>();
  const syncSharedPluginCatalogs = (syncOptions?: { notify?: boolean }) => {
    const notifyChanged = syncOptions?.notify !== false;
    const sharedIds = new Set(
      getProviderShareHostSnapshot()
        .map((share) => share.providerId)
        .filter((providerId) => pluginEngineKeyFromProviderId(providerId) !== null),
    );
    for (const knownId of pluginCatalogSnapshots.keys()) {
      if (!sharedIds.has(knownId)) pluginCatalogSnapshots.delete(knownId);
    }
    if (sharedIds.size === 0) return;
    const viewsByProvider = new Map(listPluginEngineViews().map((view) => [view.providerId, view]));
    for (const providerId of sharedIds) {
      const next = JSON.stringify(viewsByProvider.get(providerId) ?? null);
      const previous = pluginCatalogSnapshots.get(providerId);
      pluginCatalogSnapshots.set(providerId, next);
      if (notifyChanged && previous !== next) {
        notifyProviderShareCatalogChanged(providerId);
      }
    }
  };
  syncSharedPluginCatalogs({ notify: false });
  let policyDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const queuePolicyChangePublish = (providerId?: string) => {
    if (providerId) {
      const affectedShareIds = getProviderShareHostSnapshot()
        .filter(share => share.providerId === providerId && share.shareId)
        .map(share => share.shareId);
      for (const shareId of affectedShareIds) {
        resetStandbyPublishBackoff({ kind: 'bad_request', shareId });
        resetStandbyPublishBackoff({ kind: 'conflict', shareId });
      }
    } else {
      resetStandbyPublishBackoff({ kind: 'bad_request' });
      resetStandbyPublishBackoff({ kind: 'conflict' });
    }
    if (!running) return;
    if (policyDebounceTimer) clearTimeout(policyDebounceTimer);
    policyDebounceTimer = setTimeout(() => {
      policyDebounceTimer = null;
      queueAvailabilitySync({ publish: true });
    }, POLICY_CHANGE_DEBOUNCE_MS);
    policyDebounceTimer.unref?.();
  };
  const stopGroup = onProviderGroupChanged((providerId) => {
    invalidateSharedProviderCatalogCache();
    queuePolicyChangePublish(providerId);
  });
  const stopModels = remoteModelAccess.subscribe(() => {
    invalidateSharedProviderCatalogCache();
    queuePolicyChangePublish();
  });
  const stopAccess = onRemoteProviderAccessChanged((providerId) => {
    invalidateSharedProviderCatalogCache();
    queuePolicyChangePublish(providerId);
    syncSharedPluginCatalogs();
  });
  const stopPluginRegistry = getPluginHarnessRegistry().onChange(() => syncSharedPluginCatalogs());
  const stopPluginModels = onPluginHarnessModelsChanged(() => syncSharedPluginCatalogs());
  // The owner renamed or turned off a shared engine (or some of its models) in Settings → Model providers:
  // friends it is shared with read its list again. Plugin engine shares have no cloud standby to publish.
  const stopPluginSettings = onPluginEnginePrefsChanged(() => syncSharedPluginCatalogs());
  const stopSettings = onDeviceLinkSettingChanged(key => {
    if (key === 'remoteControlEnabled' || key === 'disabledControlDeviceIds' || key === 'revokedControllers') {
      queuePolicyChangePublish();
    }
  });
  const timer = setInterval(() => queueAvailabilitySync({ publish: true, guests: true, usage: true }), 60_000);
  timer.unref?.();
  availabilitySnapshot = undefined;
  availabilityShareSnapshots = new Map();
  availabilityPublisherEpoch += 1;
  stopAvailabilityPublisher = () => {
    availabilityPublisherEpoch += 1;
    availabilityPendingPublish = false;
    availabilityPendingGuests = false;
    availabilityPendingUsage = false;
    if (policyDebounceTimer) {
      clearTimeout(policyDebounceTimer);
      policyDebounceTimer = null;
    }
    availabilityShareSnapshots = new Map();
    pluginCatalogSnapshots.clear();
    receivedStandbyOnline.clear();
    clearInterval(timer); stopGroup(); stopModels(); stopAccess(); stopPluginRegistry(); stopPluginModels(); stopPluginSettings(); stopSettings();
  };

  // 启动仲裁可能早于 IPC 注册；必须在 host 的第一轮快照前配置持久归属。
  configureProviderShareApprovalWindows({
    filePath: () => ownerScopedUserDataPath('provider-share-approval-windows.json'),
    scopeKey: () => {
      captureProviderManagementScope();
      return ownerScopedUserDataPath();
    },
  });
  invalidateProviderShareGuestPrefsCache();
  broadcastFn = broadcast;
  shareInvoke = options.invoke ?? null;
  directForgetEpoch += 1;
  if (directForgetTimer) clearInterval(directForgetTimer);
  directForgetTimer = setInterval(() => { void retryDirectForgets(); }, 60_000);
  (directForgetTimer as { unref?: () => void }).unref?.();
  const readInvoke = options.invoke;
  running = true;
  void retryDirectForgets();
  setProviderShareReshareEvents(reshareEvents);
  startProviderShareHost({
    async prepareSnapshot(shares) {
      const assertCurrent = captureProviderManagementScope();
      const scope = providerShareOwnerKey();
      const ownerDeviceId = getDeviceId();
      if (!ownerDeviceId) throw new Error('Provider share owner device is unavailable');
      const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
      const pending = await store.reconcileMemberGenerations(scope, ownerDeviceId, shares);
      assertCurrent();
      // Every changed incarnation is blocked by memberReady until local/relay
      // cleanup and all durable direct forgets have been acknowledged.
      for (const member of pending) {
        try {
          assertCurrent();
          await pruneProviderShareReshares((record) => record.shareId === member.shareId && record.memberId === member.memberId);
          assertCurrent();
          // Only the installed host can ACK local cleanup after checking its
          // persisted guest index. A missing handler must leave this fence pending.
          await revokeProviderShareControllers(providerShareMemberMatcher(member), true);
          assertCurrent();
        } catch (error) {
          log.warn('provider share membership cleanup remains pending', { error: String(error) });
        }
      }
      void retryDirectForgets();
    },
    memberReady(member) {
      const store = getProviderShareUsageStore();
      const ownerDeviceId = getDeviceId();
      return !!store && !!ownerDeviceId && store.memberGenerationReady({
        ownerScope: providerShareOwnerKey(), ownerDeviceId, shareId: member.shareId, memberId: member.memberId,
      }, member.joinedAt);
    },
    changed() {
      // Polling also emits unchanged snapshots (and multi-origin/SQL reads may reorder
      // shares or members). Canonicalize order and retain per-share summaries across
      // transient partial omissions so polling jitter never resets exponential backoff.
      const currentShares = [...getProviderShareHostSnapshot()]
        .sort((a, b) => (a.shareId ?? '').localeCompare(b.shareId ?? ''));
      const nextByShare = new Map<string, string>();
      const snapshot = JSON.stringify(currentShares.map(share => {
        const summary = {
          shareId: share.shareId, hostDeviceId: share.hostDeviceId, providerId: share.providerId,
          members: [...share.members]
            .map(member => [member.memberId, member.joinedAt, member.status] as const)
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))
              || String(a[1]).localeCompare(String(b[1]))
              || String(a[2]).localeCompare(String(b[2]))),
        };
        if (share.shareId) nextByShare.set(share.shareId, JSON.stringify(summary));
        return summary;
      }));
      if (snapshot !== availabilitySnapshot) {
        for (const [shareId, serialized] of nextByShare) {
          if (availabilityShareSnapshots.get(shareId) !== serialized) {
            availabilityShareSnapshots.delete(shareId);
            if (availabilityShareSnapshots.size >= MAX_AVAILABILITY_SHARE_SNAPSHOTS) {
              availabilityShareSnapshots.delete(availabilityShareSnapshots.keys().next().value!);
            }
            availabilityShareSnapshots.set(shareId, serialized);
            resetStandbyPublishBackoff({ shareId });
            resetStandbyUsageBackoff({ shareId });
          }
        }
        availabilitySnapshot = snapshot;
        syncSharedPluginCatalogs({ notify: false });
        queueAvailabilitySync({ publish: true, usage: true });
      }
      emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    },
    requested(request, share, quiet) {
      log.info('share approval received', { source: 'owner', quiet });
      emit(PROVIDER_SHARE_IPC.REQUESTED, {
        request,
        share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel },
        ...(quiet ? { quiet: true } : {}),
      });
      // 链接由另一台电脑生成：那台弹窗并发通知，这里只进管理页与提示点。
      if (quiet) return;
      void notify(
        t('providerShare.notification.requestTitle'),
        format(t('providerShare.notification.requestBody'), { name: request.displayName, provider: share.providerLabel }),
        () => emit(PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: share.providerId }),
      );
    },
    watchedRequested(item) {
      log.info('share approval received', { source: 'watcher' });
      emit(PROVIDER_SHARE_IPC.REQUESTED, item);
      // 审批弹窗已在排队：点通知只把窗口拉到前台。
      void notify(
        t('providerShare.notification.requestTitle'),
        format(t('providerShare.notification.requestBody'), { name: item.request.displayName, provider: item.share.providerLabel }),
        () => undefined,
      );
    },
    revoked(member, purge) {
      revoke(providerShareMemberMatcher(member), purge);
      // 成员被删除或退出：他报上来的转分享请求一并删掉(暂停时保留，恢复后照旧)。
      if (purge) pruneReshares((record) => record.shareId === member.shareId && record.memberId === member.memberId);
    },
    reconcile(owned) {
      // 分享者电脑离线期间被删除或退出的成员：清理他们留在本机的会话数据。
      revoke((controller) => {
        const peer = parseProviderSharePeer(controller);
        if (peer?.role !== 'guest') return false;
        const members = owned.get(peer.shareId);
        return !!members && !members.has(peer.memberId);
      }, true);
      // 转分享记录按账号存放，只会属于这台电脑上的分享：已不在快照里的成员与分享一并删掉。
      pruneReshares((record) => !owned.get(record.shareId)?.has(record.memberId));
      // 已删除的分享不再登记在 Agent-Net 上（尽力而为，不影响上面的清理）。
      try { reconcileLinkedProviderShares(owned); }
      catch (error) { log.warn('linked share cleanup failed', { error: error instanceof Error ? error.message : String(error) }); }
    },
  }, { readWatchedShares: readInvoke ? (hostDeviceId) => readProviderManagementShares(readInvoke, hostDeviceId) : undefined });
  startProviderShareGuest({
    catalogChanged(deviceId) {
      const shareId = parseProviderShareAgentDeviceId(deviceId);
      if (shareId) resetStandbyCatalogBackoff({ shareId });
      emit(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId, channel: 'maker:provider:changed', payload: {} });
      notifyReceivedShareCatalogChanged(deviceId);
      notifyControlledModelCatalogChanged();
    },
    changed(received, changed) {
      for (const share of received) {
        const previous = receivedStandbyOnline.get(share.shareId);
        if (share.standbyOnline === true && previous !== true) {
          resetStandbyCatalogBackoff({ shareId: share.shareId });
        }
        receivedStandbyOnline.delete(share.shareId);
        if (receivedStandbyOnline.size >= MAX_AVAILABILITY_SHARE_SNAPSHOTS) {
          receivedStandbyOnline.delete(receivedStandbyOnline.keys().next().value!);
        }
        receivedStandbyOnline.set(share.shareId, share.standbyOnline);
      }
      // Local windows re-check stale subscription catalogs on every poll.
      emit(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, received);
      // Pushed to every controlling computer; they re-read capabilities and rosters.
      if (changed) notifyControlledModelCatalogChanged(providerShareReceivedChangeSequence());
      // Both computers on Agent-Net: move Device Link shares onto it, one background request per share.
      // Best effort only: whatever happens here, the share list above has already been published.
      try {
        linkReceivedProviderShares({ received, confirmedShareIds: getConfirmedReceivedShareIds(), invoke: shareInvoke,
          isAgentNetShare: (shareId) => { try { return !!agentNetSharingRoute('provider-share', shareId); } catch { return true; } } });
      } catch (error) {
        log.warn('moving received shares to Agent-Net failed', { error: error instanceof Error ? error.message : String(error) });
      }
    },
    settled(state, preview) {
      emit(PROVIDER_SHARE_IPC.SETTLED, { state, preview });
      if (state.status !== 'approved' && state.status !== 'rejected') return;
      const name = preview?.owner.displayName ?? '';
      const provider = preview?.providerLabel ?? '';
      void notify(
        t(state.status === 'approved' ? 'providerShare.notification.approvedTitle' : 'providerShare.notification.rejectedTitle'),
        format(t(state.status === 'approved' ? 'providerShare.notification.approvedBody' : 'providerShare.notification.rejectedBody'), { name, provider }),
        () => undefined,
      );
    },
  }, { userDataDir: app.getPath('userData') });
}

export function stopProviderShareRuntime(): void {
  stopAvailabilityPublisher?.();
  stopAvailabilityPublisher = undefined;
  invalidateSharedProviderCatalogCache();
  invalidateProviderShareGuestPrefsCache();
  running = false;
  directForgetEpoch += 1;
  if (directForgetTimer) clearInterval(directForgetTimer);
  directForgetTimer = null;
  shareInvoke = null;
  setProviderShareReshareEvents(null);
  stopProviderShareHost();
  stopProviderShareGuest();
  emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
  emit(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [] satisfies ProviderShareReceived[]);
  notifyControlledModelCatalogChanged();
}

// ─── 命令 ───────────────────────────────────────────────────────

function requireRunning(): void {
  if (!running) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
}

function text(value: unknown, field: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throwIpcError('INVALID_PARAMS', `${field} is required`);
  return value.trim();
}

function usageRange(range: unknown): ProviderShareUsageRange {
  if (range !== '7d' && range !== 'month' && range !== 'all') throwIpcError('INVALID_PARAMS', 'Invalid range');
  return range;
}

function isShareableProviderId(value: unknown): value is string {
  return isProviderGroupProviderId(value)
    || (typeof value === 'string' && value.length <= 256 && pluginEngineKeyFromProviderId(value) !== null);
}

export function parseProviderShareCommand(raw: unknown): ProviderShareCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid command');
  const value = raw as Record<string, unknown>;
  switch (value.action) {
    case 'get-fast-policy':
    case 'set-fast-policy': {
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      if (value.action === 'get-fast-policy') return { action: value.action, providerId: value.providerId };
      if (typeof value.allowFast !== 'boolean') throwIpcError('INVALID_PARAMS', 'allowFast must be a boolean');
      return { action: value.action, providerId: value.providerId, allowFast: value.allowFast };
    }
    case 'get-model-access':
    case 'set-model-access': {
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      const memberId = value.memberId === undefined ? undefined : text(value.memberId, 'memberId', 128);
      const scope = { providerId: value.providerId, ...(memberId !== undefined ? { memberId } : {}) };
      if (value.action === 'get-model-access') return { action: value.action, ...scope };
      if (!isRemoteModelSelection(value.models)) throwIpcError('INVALID_PARAMS', 'Invalid remote model selection');
      if (value.memberBudget !== undefined && (!memberId || (value.memberBudget !== null && !isProviderShareMemberBudget(value.memberBudget))))
        throwIpcError('INVALID_PARAMS', 'Invalid member budget');
      return { action: value.action, ...scope, models: value.models === null ? null : [...value.models],
        ...(value.memberBudget !== undefined ? { memberBudget: value.memberBudget as import('../../shared/providerShareBudget.js').ProviderShareMemberBudget | null } : {}) };
    }
    case 'get-visibility':
    case 'quota-account':
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      return { action: value.action, providerId: value.providerId };
    case 'set-visibility': {
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      const patch = value.visibility;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).length === 0 || Object.entries(patch).some(([key, entry]) =>
          !['quota', 'usage'].includes(key) || typeof entry !== 'boolean')) {
        throwIpcError('INVALID_PARAMS', 'Invalid share visibility');
      }
      return { action: 'set-visibility', providerId: value.providerId, visibility: patch };
    }
    case 'insights':
      if (typeof value.includeUsage !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid insights scope');
      return { action: 'insights', shareId: text(value.shareId, 'shareId', 128), includeUsage: value.includeUsage };
    case 'get-run-limits':
    case 'reset-run-limits':
    case 'shared-provider-ids':
      return { action: value.action };
    case 'set-run-limits':
      if (!isRemoteAgentLimitsPatch(value.limits)) throwIpcError('INVALID_PARAMS', 'Invalid remote task limits');
      return { action: value.action, limits: { ...value.limits } };
    case 'owned':
      if (value.includeUsage !== undefined && typeof value.includeUsage !== 'boolean') throwIpcError('INVALID_PARAMS', 'Invalid owned usage scope');
      return { action: 'owned', range: usageRange(value.range),
        ...(value.includeUsage !== undefined ? { includeUsage: value.includeUsage } : {}) };
    case 'own-usage':
      return { action: 'own-usage', providerId: text(value.providerId, 'providerId'), range: usageRange(value.range) };
    case 'usage-history':
      return { action: 'usage-history', providerId: text(value.providerId, 'providerId') };
    case 'create-link':
      return { action: 'create-link', providerId: text(value.providerId, 'providerId') };
    case 'approve':
    case 'reject':
      return { action: value.action, requestId: text(value.requestId, 'requestId', 128) };
    case 'set-member': {
      const status = value.status;
      if (status !== 'pause' && status !== 'resume' && status !== 'remove') throwIpcError('INVALID_PARAMS', 'Invalid status');
      return { action: 'set-member', memberId: text(value.memberId, 'memberId', 128), status };
    }
    case 'set-member-note': {
      if (typeof value.note !== 'string' || value.note.length > PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH) {
        throwIpcError('INVALID_PARAMS', 'Invalid member note');
      }
      return { action: 'set-member-note', memberId: text(value.memberId, 'memberId', 128), note: normalizeProviderShareMemberNote(value.note) };
    }
    case 'reshare-decide': {
      const decision = value.decision;
      if (decision !== 'approve' && decision !== 'reject') throwIpcError('INVALID_PARAMS', 'Invalid decision');
      return { action: 'reshare-decide', id: text(value.id, 'id', 64), decision };
    }
    case 'retry-model-catalog': {
      const agentDeviceId = text(value.agentDeviceId, 'agentDeviceId', 128);
      if (!parseProviderShareAgentDeviceId(agentDeviceId)) throwIpcError('INVALID_PARAMS', 'Invalid shared provider');
      return { action: value.action, agentDeviceId };
    }
    case 'received':
      return { action: 'received' };
    case 'received-snapshot': {
      if (value.favoriteRecovery === undefined) return { action: 'received-snapshot' };
      const recovery = value.favoriteRecovery as Record<string, unknown> | null;
      if (!recovery || !isDataOwnerPushStamp(recovery.ownerStamp) || !Array.isArray(recovery.regions) ||
          recovery.regions.length > 2 || !recovery.regions.every((region) => region === 'cn' || region === 'global'))
        throwIpcError('INVALID_PARAMS', 'Invalid favorite recovery');
      const revision = recovery.cleanedLeftMemberRevision;
      if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1))
        throwIpcError('INVALID_PARAMS', 'Invalid favorite cleanup receipt');
      return { action: 'received-snapshot', favoriteRecovery: { ownerStamp: recovery.ownerStamp, regions: recovery.regions,
        ...(revision !== undefined ? { cleanedLeftMemberRevision: revision } : {}) } };
    }
    case 'preview':
    case 'send-request':
      return { action: value.action, link: text(value.link, 'link', 4096) };
    case 'get-request':
    case 'withdraw':
      return { action: value.action, requestId: text(value.requestId, 'requestId', 128) };
    case 'leave':
      return { action: 'leave', memberId: text(value.memberId, 'memberId', 128) };
    case 'get-credential-consent':
      return { action: 'get-credential-consent', shareId: text(value.shareId, 'shareId', 128) };
    case 'set-credential-consent':
      if (typeof value.skip !== 'boolean') throwIpcError('INVALID_PARAMS', 'skip is required');
      return { action: 'set-credential-consent', shareId: text(value.shareId, 'shareId', 128), skip: value.skip };
    default:
      throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

type ProviderShareUsageEstimateRow = Omit<ProviderShareModelUsageView, 'amount'> & { sdkCostUsd: number; day?: string };

/**
 * 账本按天、按模型只存总量。阶梯价按单轮输入选档，直接拿总量会把许多短请求整体算成长上下文价；
 * 拿不到逐轮分布时按平均每轮选档，再乘轮数。
 */
function perTurnAverageMoney(row: ProviderShareUsageEstimateRow, price: ModelPriceQuote | undefined) {
  const turns = row.turns > 1 ? row.turns : 1;
  const money = computePriceQuoteTurnMoney({
    inputTokens: row.inputTokens / turns,
    outputTokens: row.outputTokens / turns,
    cacheReadTokens: row.cacheReadTokens / turns,
    cacheCreateTokens: row.cacheCreateTokens / turns,
  }, price);
  return money && { amount: money.amount * turns, currency: money.currency };
}

/**
 * 每次查询复用报价与覆盖快照，避免为最多 5,000 行历史逐行重建参考价目录或重读覆盖文件。
 * 按天的历史行用那一天生效的参考价目录(与今天的目录同一套取价规则)；按时间段的汇总行用今天的目录。
 */
function createUsageEstimator() {
  let gatewayPricing: ReturnType<typeof getGatewayModelPricing> | undefined;
  let overrides: ModelPriceOverridesSnapshot | undefined;
  const referencePricing = new Map<string, ReturnType<typeof getReferenceModelPricing>>();
  let catalogProviders: ReturnType<typeof getActiveCatalog>['providers'] | undefined;
  const getCatalogProvider = (providerId: string | null) => {
    if (!providerId) return undefined;
    catalogProviders ??= getActiveCatalog().providers;
    return catalogProviders.find((item) => item.id === providerId);
  };
  const isOpaqueRow = (
    providerId: string | null,
    agent: AgentKind | undefined,
    model: string,
  ): boolean => {
    if (!providerId || providerId === 'xd') return false;
    const provider = getCatalogProvider(providerId);
    if (isOfficialAnthropicProviderConnection(providerId, provider, agent, model)) return false;
    if (!provider?.models) return false;
    const agents = agent ? [agent] : (Object.keys(provider.models) as AgentKind[]);
    return agents.some((candidateAgent) =>
      (provider.models[candidateAgent] ?? []).some(
        (entry) =>
          (entry.opaqueModelId === true || entry.discoveredSource?.kind === 'magpie') &&
          normalizeModelIdForPricing(entry.id) === model,
      ),
    );
  };
  const referenceCatalog = (day: string | undefined) => {
    const key = day ?? '';
    let pricing = referencePricing.get(key);
    if (!pricing) {
      overrides ??= readModelPriceOverridesSnapshot();
      pricing = getReferenceModelPricing({ at: day, overrides });
      referencePricing.set(key, pricing);
    }
    return pricing;
  };
  return async (row: ProviderShareUsageEstimateRow): Promise<ProviderShareMoney | null> => {
    const sdkMoney: ProviderShareMoney | null = row.sdkCostUsd > 0 ? { amount: row.sdkCostUsd, currency: 'USD' } : null;
    const agent = row.kind === 'claude-code' || row.kind === 'codex' || row.kind === 'pi' ? row.kind : undefined;
    const model = normalizeModelIdForPricing(row.model);
    const provider = getCatalogProvider(row.providerId);
    const isOfficialAnthropic = isOfficialAnthropicProviderConnection(
      row.providerId,
      provider,
      agent,
      model,
    );
    if (isOfficialAnthropic && sdkMoney) {
      overrides ??= readModelPriceOverridesSnapshot();
      const hasAnthropicOverride = Object.values(overrides).some(
        (entry) => entry?.providerId === row.providerId,
      );
      if (!hasAnthropicOverride) return sdkMoney;
    }
    const hasTokenDeltas =
      row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens > 0;
    // 只有 SDK 金额、没有 token 计数的行无从按单价估算，保留记录的金额（不透明模型除外）。
    if (!hasTokenDeltas) {
      if (sdkMoney && isOpaqueRow(row.providerId, agent, model)) return null;
      return sdkMoney;
    }
    try {
      // XD 的实际报价与其他供应商的参考价独立，不能跨来源借价。
      const pricing = row.providerId === 'xd'
        ? await (gatewayPricing ??= getGatewayModelPricing())
        : referenceCatalog(row.day);
      const price = getModelPriceQuote(pricing, row.providerId, model, agent);
      // 与本机记账(resolveTurnCost)一致：非 Anthropic 供应商优先按有效报价重算，
      // Anthropic 仅让用户显式覆写覆盖 SDK 账单事实，其余仍保留 SDK 记录金额。
      if (!sdkMoney || !isOfficialAnthropic || price?.source === 'user-override') {
        const money = perTurnAverageMoney(row, price);
        if (money) return money;
      }
    } catch (error) {
      log.warn('provider share usage estimate failed', { error: String(error) });
    }
    if (sdkMoney && isOpaqueRow(row.providerId, agent, model)) return null;
    return sdkMoney;
  };
}

async function ownerState(range: ProviderShareUsageRange, includeUsage = true): Promise<ProviderShareOwnerState> {
  const scope = includeUsage ? {} : { includeUsage: false as const };
  if (!running) return { ready: false, ...scope, shares: [] };
  const estimate = includeUsage ? createUsageEstimator() : null;
  const shares = getProviderShareHostSnapshot();
  const usageStore = includeUsage ? getProviderShareUsageStore() : null;
  if (usageStore) await usageStore.preload?.();
  const usage = usageStore ? usageStore.query(new Set(shares.map((share) => share.shareId)), range) : [];
  const reshares = listProviderShareReshares();
  const notes = providerShareMemberNotes.read();
  const runningTasks = new Map<string, number>();
  for (const controller of providerShareActiveControllers()) {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest') continue;
    const key = `${peer.shareId}\u0000${peer.memberId}`;
    runningTasks.set(key, (runningTasks.get(key) ?? 0) + 1);
  }
  return {
    ready: true,
    ...scope,
    shares: await Promise.all(shares.map(async (share) => ({
      shareId: share.shareId,
      providerId: share.providerId,
      providerLabel: share.providerLabel,
      createdAt: share.createdAt,
      requests: share.requests,
      members: await Promise.all(share.members.map(async (member): Promise<ProviderShareMemberView> => {
        const record = usage.find((item) => item.shareId === share.shareId && item.memberId === member.memberId);
        return {
          ...member,
          note: notes[member.memberId] ?? null,
          lastUsedAt: record?.lastUsedAt ?? null,
          runningTasks: runningTasks.get(`${share.shareId}\u0000${member.memberId}`) ?? 0,
          reshares: reshares
            .filter((item) => item.shareId === share.shareId && item.memberId === member.memberId)
            .map((item) => ({
              id: item.id,
              name: item.name,
              avatarUrl: item.avatar,
              state: item.state,
              requestedAt: item.requestedAt,
              decidedAt: item.decidedAt ?? null,
            })),
          models: await Promise.all((record?.models ?? []).map(async (model) => ({
            kind: model.kind,
            providerId: model.providerId,
            memberKey: model.memberKey,
            model: model.model,
            turns: model.turns,
            inputTokens: model.inputTokens,
            outputTokens: model.outputTokens,
            cacheReadTokens: model.cacheReadTokens,
            cacheCreateTokens: model.cacheCreateTokens,
            amount: estimate ? await estimate(model) : null,
          }))),
        };
      })),
    }))),
    quietRequestIds: getProviderShareQuietRequestIds(),
    watchedRequests: getProviderShareWatchedRequests(),
  };
}

/** 这个供应商按使用方的用量：本机与同账号的其他电脑(provider-groups.md §7)。只读本机账本，不经分享服务。 */
async function ownUsage(providerId: string, range: ProviderShareUsageRange): Promise<ProviderOwnUsageView> {
  const estimate = createUsageEstimator();
  const { local, devices, relays } = currentProviderPartyUsageStore().query(providerId, range);
  const lastKnownNames = readLastKnownDeviceNames();
  const view = async (party: ProviderPartyUsage): Promise<ProviderPartyUsageView> => ({
    deviceId: party.deviceId,
    deviceName: party.deviceId
      ? (getControllerDisplayName(party.deviceId) ?? lastKnownNames[party.deviceId] ?? null)
      : null,
    lastUsedAt: party.lastUsedAt,
    models: await Promise.all(party.models.map(async (model) => ({
      kind: model.kind,
      providerId,
      memberKey: model.memberKey,
      model: model.model,
      turns: model.turns,
      inputTokens: model.inputTokens,
      outputTokens: model.outputTokens,
      cacheReadTokens: model.cacheReadTokens,
      cacheCreateTokens: model.cacheCreateTokens,
      amount: await estimate({ ...model, providerId }),
    }))),
  });
  return {
    providerId,
    local: local ? await view(local) : null,
    devices: await Promise.all(devices.map(view)),
    relays: await Promise.all(relays.map(view)),
  };
}

/**
 * 按天明细的预算：远程管理时整份经设备互联回包(单帧 2MB)。行数预算先保留最新的行，
 * 再按实际 UTF-8 JSON 大小预留 invoke 信封空间；两种裁剪都会通过 coverageStart 告知界面。
 */
const USAGE_HISTORY_MAX_ROWS = 5_000;
const USAGE_HISTORY_FRAME_SAFETY_BYTES = 1_024;
const USAGE_HISTORY_MAX_BYTES = MAX_FRAME_BYTES - USAGE_HISTORY_FRAME_SAFETY_BYTES;

type UsageHistoryRowRef =
  | { group: 'self'; row: number; day: string; order: number }
  | { group: 'relay'; party: number; row: number; day: string; order: number }
  | { group: 'member'; party: number; row: number; day: string; order: number };

/**
 * 让 usage-history 回包同时满足行数和物理帧预算。按日期从新到旧选行；同一天保持 self、relay、member
 * 及各自账本的既有顺序。二分查找保留前 N 行，避免每删一行都重新序列化整份历史。
 */
export function trimProviderUsageHistory(history: ProviderUsageHistoryView): ProviderUsageHistoryView {
  const refs: UsageHistoryRowRef[] = [];
  let order = 0;
  history.self.days.forEach((row, index) => refs.push({ group: 'self', row: index, day: row.day, order: order++ }));
  history.relays.forEach((party, partyIndex) => {
    party.days.forEach((row, rowIndex) => refs.push({ group: 'relay', party: partyIndex, row: rowIndex, day: row.day, order: order++ }));
  });
  history.members.forEach((party, partyIndex) => {
    party.days.forEach((row, rowIndex) => refs.push({ group: 'member', party: partyIndex, row: rowIndex, day: row.day, order: order++ }));
  });
  refs.sort((a, b) => b.day.localeCompare(a.day) || a.order - b.order);

  const materialize = (count: number): ProviderUsageHistoryView => {
    const kept = refs.slice(0, count);
    const selfRows = new Set(kept.filter((ref) => ref.group === 'self').map((ref) => ref.row));
    const relayRows = new Map<number, Set<number>>();
    const memberRows = new Map<number, Set<number>>();
    for (const ref of kept) {
      if (ref.group === 'relay') {
        const rows = relayRows.get(ref.party) ?? new Set<number>();
        rows.add(ref.row);
        relayRows.set(ref.party, rows);
      } else if (ref.group === 'member') {
        const rows = memberRows.get(ref.party) ?? new Set<number>();
        rows.add(ref.row);
        memberRows.set(ref.party, rows);
      }
    }
    const truncated = count < refs.length;
    // 二次裁剪(估价后)若没有再删行，保留第一次裁剪已经记录的覆盖起点。
    const coverageStart = truncated && kept.length > 0
      ? kept.reduce((day, ref) => day < ref.day ? day : ref.day, kept[0]!.day)
      : history.coverageStart;
    return {
      ...history,
      coverageStart,
      self: { ...history.self, days: history.self.days.filter((_, index) => selfRows.has(index)) },
      relays: history.relays.map((party, partyIndex) => ({
        ...party,
        days: party.days.filter((_, rowIndex) => relayRows.get(partyIndex)?.has(rowIndex) ?? false),
      })),
      members: history.members.map((party, partyIndex) => ({
        ...party,
        days: party.days.filter((_, rowIndex) => memberRows.get(partyIndex)?.has(rowIndex) ?? false),
      })),
    };
  };

  const fits = (count: number): boolean => Buffer.byteLength(JSON.stringify(materialize(count)), 'utf8') <= USAGE_HISTORY_MAX_BYTES;
  let count = Math.min(refs.length, USAGE_HISTORY_MAX_ROWS);
  if (!fits(count)) {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle - 1;
    }
    count = low;
  }
  return materialize(count);
}

/**
 * 这个供应商的用量按天明细(provider-groups.md §7)：你自己与经其他电脑转来的读本机账本，分享的人读分享账本
 * (只含这个供应商的分享里现在的成员)。时间段、人与组内电脑由界面筛选。
 */
async function usageHistory(providerId: string): Promise<ProviderUsageHistoryView> {
  const estimate = createUsageEstimator();
  const own = currentProviderPartyUsageStore().history(providerId);
  const shares = running ? getProviderShareHostSnapshot().filter((share) => share.providerId === providerId) : [];
  const memberKeys = new Set(shares.flatMap((share) => share.members.map((member) => JSON.stringify([share.shareId, member.memberId]))));
  // 多取一行作为裁剪哨兵，使上层知道历史未完整展开；删除的成员在展开前就排除。
  const usageStore = getProviderShareUsageStore();
  if (usageStore) await usageStore.preload?.();
  const members = usageStore?.history(new Set(shares.map((share) => share.shareId)), {
    maxRows: USAGE_HISTORY_MAX_ROWS + 1,
    memberKeys,
  }) ?? [];
  const lastKnownNames = readLastKnownDeviceNames();
  const history = trimProviderUsageHistory({
    providerId,
    todayKey: providerUsageLocalDay(Date.now()),
    coverageStart: null,
    self: {
      ...own.self,
      days: own.self.days.map((row) => ({ ...row, providerId, amount: null })),
    },
    relays: own.relays.map((relay) => ({
      ...relay,
      deviceName: getControllerDisplayName(relay.deviceId) ?? lastKnownNames[relay.deviceId] ?? null,
      days: relay.days.map((row) => ({ ...row, providerId, amount: null })),
    })),
    members: members.map((member) => ({
      ...member,
      days: member.days.map((row) => ({ ...row, amount: null })),
    })),
  });

  const days = async (
    rows: ReadonlyArray<ProviderUsageDayView & { sdkCostUsd?: number }>,
  ): Promise<ProviderUsageDayView[]> =>
    Promise.all(rows.map(async (row) => {
      const usage = { ...row, sdkCostUsd: row.sdkCostUsd ?? 0 };
      return {
        day: usage.day,
        kind: usage.kind,
        providerId: usage.providerId,
        memberKey: usage.memberKey,
        model: usage.model,
        turns: usage.turns,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheCreateTokens: usage.cacheCreateTokens,
        amount: await estimate(usage),
      };
    }));
  return trimProviderUsageHistory({
    ...history,
    self: { ...history.self, days: await days(history.self.days) },
    relays: await Promise.all(history.relays.map(async (relay) => ({
      ...relay,
      days: await days(relay.days),
    }))),
    members: await Promise.all(history.members.map(async (member) => ({
      ...member,
      days: await days(member.days),
    }))),
  });
}

async function createLink(
  providerId: string,
  assertCurrent: () => void = () => undefined,
  requireLinkId = false,
): Promise<ProviderShareLinkCreated> {
  assertCurrent();
  requireRunning();
  // 逐级开启：允许远程控制 → 允许被远程调用 → 分享。
  if (!readDeviceLinkSettings().remoteControlEnabled) throwIpcError('PRECONDITION_FAILED', 'Remote control is off');
  if (!isRemoteProviderInvocationAllowed(providerId)) throwIpcError('PRECONDITION_FAILED', 'Remote invocation is off for this provider');
  let providerLabel: string;
  if (pluginEngineKeyFromProviderId(providerId)) {
    if (!isPluginEngineOfferedToGuests(providerId)) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin engine is not available for sharing');
    }
    const engine = listPluginEngineViews().find((item) => item.providerId === providerId);
    if (!engine || engine.availability.state === 'unavailable' || engine.remoteUse?.shareSupported !== true) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin engine is not available for sharing');
    }
    providerLabel = scrubProviderShareLabel(engine.name, [], providerId);
  } else {
    const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
    assertCurrent();
    const provider = providers.find((item) => item.id === providerId);
    if (!provider || !provider.connected || provider.agents.length === 0) throwIpcError('PRECONDITION_FAILED', 'Provider is not available');
    // 名称可能自动带上登录身份(如「OpenAI · 邮箱」)，分享出去前去掉。
    providerLabel = scrubProviderShareLabel(provider.name, [provider.subscriptionAccount?.identity, provider.openAiAccount?.identity], provider.id);
  }
  if (!getDeviceId()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Device is not registered');
  assertCurrent();
  let created: Awaited<ReturnType<typeof providerShareApi.createLink>>;
  try {
    created = await providerShareApi.createLink({
      providerId,
      providerLabel,
      // 电脑名不给受邀者(provider-sharing.md §6)：字段必填(旧版受邀者按必填解析)，填固定占位。
      deviceName: PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
    }, assertCurrent);
  } catch (error) {
    assertCurrent();
    throw error;
  }
  assertCurrent();
  if (requireLinkId && !created.linkId) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote share links require an update to the provider share server');
  }
  markProviderShareHostActive();
  void refreshProviderShareHost('link');
  // 倒计时按本机收到响应的时刻计算：链接刚签发，服务端从签发起算 5 分钟。不拿服务端的绝对时间
  // 和本机时钟相减(两边时钟可能有偏差，偏快会一生成就显示已过期)，并留出请求往返的余量。
  const expiresAt = new Date(Date.now() + PROVIDER_SHARE_LINK_TTL_MS - LINK_TTL_SAFETY_MS).toISOString();
  const link = providerShareLinkFor(created.invitation);
  return { link, expiresAt, ...(created.linkId ? { linkId: created.linkId } : {}) };
}

/** Fixed public categories for both local transport errors and remote refusal envelopes. */
function insightsFailureCode(error: { code: unknown; message?: string }): IpcErrorCode {
  const code = typeof error.code === 'string' ? error.code : '';
  return code === 'CHANNEL_NOT_ALLOWED' ? 'UNSUPPORTED_CAPABILITY'
    : code === 'BACKPRESSURE' ? 'DEVICE_LINK_BUSY'
    : code === 'DEVICE_UNRESPONSIVE' ? 'DEVICE_LINK_DEVICE_UNRESPONSIVE'
    : code === 'DEVICE_OFFLINE' ? 'DEVICE_LINK_DEVICE_OFFLINE'
    : code === 'INVOKE_TIMEOUT' ? 'DEVICE_LINK_TIMEOUT'
    : ['NOT_CONNECTED', 'LINK_NOT_OPEN', 'PEER_RESET'].includes(code) ? 'DEVICE_LINK_NOT_CONNECTED'
    : isProviderAccessDeniedError(error) || code === 'REMOTE_DISABLED' ? 'PERMISSION_DENIED'
    : 'DEVICE_LINK_UNAVAILABLE';
}

function requireCompleteProviderShareSnapshot() {
  const shares = getProviderShareHostCompleteSnapshot();
  if (!shares) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share authority unavailable');
  return shares;
}

/** Persist a member setting only for the same completely confirmed incarnation. */
function captureProviderShareMemberWrite(memberId: string, providerId?: string): () => void {
  const read = () => {
    for (const share of requireCompleteProviderShareSnapshot()) {
      if (providerId !== undefined && share.providerId !== providerId) continue;
      const member = share.members.find(item => item.memberId === memberId);
      if (member) return { share, member };
    }
    throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
  };
  const { share: original, member } = read();
  const identity = { shareId: original.shareId, providerId: original.providerId, hostDeviceId: original.hostDeviceId, joinedAt: member.joinedAt };
  return () => {
    const share = requireCompleteProviderShareSnapshot().find(row => row.shareId === identity.shareId);
    const current = share?.members.find(row => row.memberId === memberId);
    if (!share || !current) throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
    if (share.providerId !== identity.providerId || share.hostDeviceId !== identity.hostDeviceId || current.joinedAt !== identity.joinedAt) {
      throwIpcError('PRECONDITION_FAILED', 'Provider share membership changed');
    }
  };
}

async function execute(command: ProviderShareCommand, assertCurrent: () => void = () => undefined, membershipFresh = false): Promise<unknown> {
  assertCurrent();
  if (command.action === 'approve' || command.action === 'reject' || command.action === 'set-member') {
    requireRunning();
    if (!membershipFresh) {
      const assertOwner = captureProviderManagementScope();
      await refreshProviderShareHost('management');
      assertOwner();
      assertCurrent();
    }
    requireCompleteProviderShareSnapshot();
  }
  switch (command.action) {
    case 'get-fast-policy':
    case 'set-fast-policy': {
      if (pluginEngineKeyFromProviderId(command.providerId)) {
        if (command.action === 'set-fast-policy') {
          throwIpcError('INVALID_PARAMS', 'Fast policy is available only for supported subscription accounts');
        }
        return { supported: false, allowFast: false };
      }
      const assertOwner = captureProviderManagementScope();
      const assertScope = () => { assertCurrent(); assertOwner(); };
      const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
      assertScope();
      const provider = providers.find(entry => entry.id === command.providerId);
      const supported = supportsSubscriptionFastPolicy(provider);
      if (command.action === 'set-fast-policy') {
        if (!supported) throwIpcError('INVALID_PARAMS', 'Fast policy is available only for supported subscription accounts');
        await providerFastPolicy.set(command.providerId, command.allowFast, assertScope);
        // Publish catalog invalidation even if a native live update needs retrying.
        emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
        // Local subscription use also works without a running account/share transport.
        broadcastLocal(MAKER_PUSH.PROVIDER_CHANGED, {});
        tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {});
        notifyProviderShareCatalogChanged(command.providerId);
        await notifySubscriptionFastPolicyChanged();
        assertScope();
      }
      return { supported, allowFast: supported ? providerFastPolicy.allows(command.providerId) : true };
    }
    case 'get-model-access':
    case 'set-model-access': {
      const assertOwner = captureProviderManagementScope();
      let assertMember: () => void = () => undefined;
      const assertScope = () => { assertCurrent(); assertOwner(); assertMember(); };
      if (command.memberId) {
        requireRunning();
        await refreshProviderShareHost('management');
        assertScope();
        if (command.action === 'set-model-access') assertMember = captureProviderShareMemberWrite(command.memberId, command.providerId);
        const found = getProviderShareHostSnapshot().some((share) => share.providerId === command.providerId
          && share.members.some((member) => member.memberId === command.memberId));
        if (!found) throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
      }
      if (pluginEngineKeyFromProviderId(command.providerId)) {
        const engine = listPluginEngineViews().find((entry) => entry.providerId === command.providerId);
        const fallbackLabel = getProviderShareHostSnapshot().find((share) => share.providerId === command.providerId)?.providerLabel;
        if (!engine && !fallbackLabel) throwIpcError('NOT_FOUND', 'This provider is no longer available');
        if (command.action === 'set-model-access') {
          if (command.memberBudget?.rules.length) {
            throwIpcError('PRECONDITION_FAILED', 'Member model limits are not available for plugin engines');
          }
          await remoteModelAccess.set(command.providerId, command.models, command.memberId, assertScope, command.memberBudget, assertOwner);
          assertOwner();
          await revalidateRemoteModelAccess();
          assertOwner();
          emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
          notifyProviderShareCatalogChanged(command.providerId);
        }
        const availableModels = (engine?.models ?? []).map((model) => ({
          id: model.id,
          name: model.displayName || model.id,
        }));
        const recommendationModelIds = availableModels.map((model) => model.id);
        assertScope();
        return {
          version: 1,
          ...remoteModelAccess.read(command.providerId, command.memberId),
          providerName: engine?.name ?? fallbackLabel ?? command.providerId,
          budgetSupported: false,
          budgetAvailable: false,
          budgetModelIds: [],
          recommendationModelIds,
          availableModels,
        } satisfies RemoteModelAccessView;
      }
      const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
      assertScope();
      const provider = providers.find((entry) => entry.id === command.providerId);
      if (!provider) throwIpcError('NOT_FOUND', 'This provider is no longer available');
      const budgetAvailable = supportsMemberBudget(provider);
      const recommendationModelIds = [...new Set(Object.values(provider.models).flatMap(models => (models ?? []).filter(model => !model.disabled).map(model => model.id)))];
      const budgetModelIds = recommendationModelIds.filter(id => id === unifiedModelKeyId(id)
        || !recommendationModelIds.includes(unifiedModelKeyId(id)));
      if (command.action === 'set-model-access') {
        // A connection merged into an account pool reads the pool's provider-wide range; only member grants stay here.
        if (command.memberId === undefined && provider.subscriptionPoolAlias)
          throwIpcError('PRECONDITION_FAILED', 'This provider follows its account pool; change the range there');
        if (command.memberBudget?.rules.length && !budgetAvailable) throwIpcError('PRECONDITION_FAILED', 'Member model limits are not available for this provider group');
        if (command.memberBudget) {
          const previous = remoteModelAccess.read(command.providerId, command.memberId).memberBudget;
          const retained = new Set(previous?.rules.flatMap(rule => rule.models) ?? []);
          if (command.memberBudget.rules.some(rule => rule.models.some(model => !budgetModelIds.includes(model) && !retained.has(model))))
            throwIpcError('INVALID_PARAMS', 'This model does not support percentage budgets');
          const recommended = command.memberBudget.recommendedModel;
          if (recommended && !recommendationModelIds.includes(recommended) && recommended !== previous?.recommendedModel)
            throwIpcError('INVALID_PARAMS', 'The recommended model is unavailable');
        }
        await remoteModelAccess.set(command.providerId, command.models, command.memberId, assertScope, command.memberBudget, assertOwner);
        assertOwner();
        await revalidateRemoteModelAccess();
        assertOwner();
        emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
        emit(MAKER_PUSH.PROVIDER_CHANGED, {});
        tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {});
      }
      const availableModels = new Map<string, { id: string; name: string }>();
      for (const entries of [...Object.values(provider.models), ...PROVIDER_MEDIA_FIELDS.map(field => provider[field])]) for (const model of entries ?? []) {
        if (!model.disabled) availableModels.set(model.id, { id: model.id, name: model.name || model.id });
      }
      assertScope();
      return { version: 1, ...remoteModelAccess.read(command.providerId, command.memberId),
        providerName: provider.name,
        budgetSupported: true, budgetAvailable, budgetModelIds, recommendationModelIds,
        ...(command.memberId ? { budgetStatus: readMemberBudgetStatus(command.providerId, command.memberId, true) ?? undefined } : {}),
        availableModels: [...availableModels.values()] } satisfies RemoteModelAccessView;
    }
    case 'get-visibility':
      return providerShareVisibility.read(command.providerId);
    case 'set-visibility': {
      const assertOwner = captureProviderManagementScope();
      const result = await providerShareVisibility.set(command.providerId, command.visibility, () => { assertCurrent(); assertOwner(); });
      emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
      return result;
    }
    case 'quota-account':
      return readProviderShareQuotaAccountResult(command.providerId);
    case 'insights': {
      const assertOwner = captureProviderManagementScope();
      const share = findReceivedShare(command.shareId);
      const revision = providerShareAccessEpoch(command.shareId);
      if (!share || share.status !== 'active') throwIpcError('PERMISSION_DENIED', 'Provider share is not available');
      if (!shareInvoke) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share connection is not ready');
      const assertShare = () => {
        assertOwner();
        const latest = findReceivedShare(command.shareId);
        if (providerShareAccessEpoch(command.shareId) !== revision || !latest || latest.memberId !== share.memberId || latest.status !== 'active') {
          throwIpcError('PERMISSION_DENIED', 'Provider share changed');
        }
      };
      const response = await shareInvoke(`share:${command.shareId}`, PROVIDER_SHARE_INSIGHTS_CHANNEL, [{ version: 1, includeUsage: command.includeUsage }], { preSend: assertShare })
        .catch(error => {
          assertShare();
          if (error instanceof DeviceLinkError
            || (error instanceof Error && 'code' in error && error.code === 'DEVICE_UNRESPONSIVE')) {
            throwIpcError(insightsFailureCode(error), 'Provider share insights are not available');
          }
          throw error;
        });
      assertShare();
      if (!response.ok) {
        // Congestion and a missing reply are not evidence of revoked permission.
        // Keep fixed public messages; the upstream diagnostic may contain identity.
        throwIpcError(insightsFailureCode(response.error), 'Provider share insights are not available');
      }
      const result = parseProviderShareInsights(response.result);
      if (!result || (command.includeUsage && result.status.usage === 'not-requested') || (!command.includeUsage && (result.usage !== null || !['disabled', 'not-requested'].includes(result.status.usage)))) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider share insights require an update');
      }
      return result;
    }
    case 'get-run-limits':
    case 'set-run-limits':
    case 'reset-run-limits': {
      if (command.action !== 'get-run-limits') {
        await saveRemoteAgentLimits(command.action === 'reset-run-limits' ? null : command.limits);
        assertCurrent();
      }
      return { ...readRemoteAgentLimitsState(), usage: remoteAgentLimitUsage() };
    }
    case 'shared-provider-ids':
      return {
        ready: running,
        providerIds: running
          ? [...new Set(getProviderShareHostSnapshot().filter(share => share.members.length > 0).map(share => share.providerId))]
          : [],
      };
    case 'owned':
      if (running && command.includeUsage !== false) markProviderShareHostActive(60_000);
      return ownerState(command.range, command.includeUsage);
    case 'own-usage':
      return ownUsage(command.providerId, command.range);
    case 'usage-history':
      return usageHistory(command.providerId);
    case 'create-link': {
      const created = await createLink(command.providerId, assertCurrent);
      await clearProviderShareRequestQuiet(command.providerId);
      assertCurrent();
      rememberIssuedClipboardText(created.link, created.expiresAt);
      return created;
    }
    case 'approve':
    case 'reject':
      requireRunning();
      if (command.action === 'approve') await providerShareApi.approve(command.requestId);
      else await providerShareApi.reject(command.requestId);
      assertCurrent();
      applyLocalRequestDecision(command.requestId);
      void refreshProviderShareHost(command.action);
      return { ok: true };
    case 'set-member': {
      requireRunning();
      const result = await providerShareApi.setMember(command.memberId, command.status);
      assertCurrent();
      applyLocalMemberChange(command.memberId, result.status, result.authorityCommit);
      void refreshProviderShareHost('member');
      return { ok: true };
    }
    case 'set-member-note': {
      const assertOwner = captureProviderManagementScope();
      requireRunning();
      // 本机 IPC 与同账号管理共用刷新，避免用旧名单给已退出的成员保存备注。
      await refreshProviderShareHost('management');
      assertCurrent();
      assertOwner();
      const assertMember = captureProviderShareMemberWrite(command.memberId);
      await providerShareMemberNotes.set(command.memberId, command.note, () => { assertCurrent(); assertOwner(); assertMember(); });
      emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
      return { ok: true };
    }
    case 'reshare-decide': {
      // 只改本机记录(不经服务端)；撤回立即结束这个人经组转来的任务。
      const decided = await decideProviderShareReshare(command.id, command.decision, Date.now(), assertCurrent);
      assertCurrent();
      if (!decided) throwIpcError('NOT_FOUND', 'This request is no longer pending');
      if (decided.previous === 'approved' && decided.record.state !== 'approved') abortReshares([decided.record]);
      emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
      return { ok: true };
    }
    case 'retry-model-catalog': {
      const previousSequence = providerShareReceivedChangeSequence();
      await resolveRemoteAgentTargetWhenReady(command.agentDeviceId, { retryDirectory: true });
      const receivedChangeSequence = providerShareReceivedChangeSequence();
      return previousSequence === receivedChangeSequence ? { ok: true } : { ok: true, receivedChangeSequence };
    }
    case 'received':
      if (running) void refreshReceivedShares('ui');
      return getReceivedShares();
    case 'received-snapshot':
      return getReceivedSharesSnapshot(command.favoriteRecovery);
    case 'preview':
      return previewProviderShare(command.link);
    case 'send-request':
      return sendProviderShareRequest(command.link);
    case 'get-request':
      return getProviderShareRequest(command.requestId);
    case 'withdraw':
      await withdrawProviderShareRequest(command.requestId);
      return { ok: true };
    case 'leave':
      await leaveProviderShare(command.memberId);
      return { ok: true };
    case 'get-credential-consent':
      return { skip: isProviderShareCredentialConsentSkipped(command.shareId) };
    case 'set-credential-consent': {
      // 只能对现在还在名单里的分享设置；记录它实际所属的权威名单区域，清理时按已确认区域判断。
      const share = findReceivedShare(command.shareId);
      if (!share) throwIpcError('NOT_FOUND', 'This shared provider is no longer available');
      await setProviderShareCredentialConsentFromIpc(command.shareId, providerShareDirectoryRegion(share), command.skip);
      return { skip: isProviderShareCredentialConsentSkipped(command.shareId) };
    }
  }
}

/** Native quota panel uses the same authenticated read as the sharing details. */
export async function readReceivedProviderShareQuota(shareId: string): Promise<ProviderShareInsights> {
  const assertCurrent = captureProviderManagementScope();
  const result = await execute({ action: 'insights', shareId, includeUsage: false }, assertCurrent);
  assertCurrent();
  return result as ProviderShareInsights;
}

/** Guest actions the owner's cloud instance settings page runs on that instance. */
export type ProviderShareGuestCommand = Extract<
  ProviderShareCommand,
  { action: 'received' | 'get-credential-consent' | 'set-credential-consent' | 'leave' | 'insights' }
>;
/**
 * Only for the instance owner's private cloud settings channel, which checks ownership first;
 * the general command IPC stays local-only. Joining by link stays an account action elsewhere.
 */
export function executeProviderShareGuestCommand(command: ProviderShareGuestCommand): Promise<unknown> {
  return execute(command);
}

/**
 * 同账号管理只执行分享者操作；申请和成员必须属于这台电脑的分享。经管理生成的链接由发起的那台电脑
 * 弹审批窗，本机在窗口期内静默；返回的 owned 只含这台电脑的分享，不带本机自己的弹窗安排。
 */
export async function executeProviderShareManagementCommand(command: ProviderShareManagementCommand, assertCaller: () => void = () => undefined): Promise<unknown> {
  const assertOwner = captureProviderManagementScope();
  const assertCurrent = () => { assertOwner(); assertCaller(); };
  assertCurrent();
  if (command.action === 'approve' || command.action === 'reject' || command.action === 'set-member') {
    requireRunning();
    await refreshProviderShareHost('management');
    assertCurrent();
    requireCompleteProviderShareSnapshot();
    const shares = getProviderShareHostSnapshot();
    const found = command.action === 'set-member'
      ? shares.some((share) => share.members.some((member) => member.memberId === command.memberId))
      : shares.some((share) => share.requests.some((request) => request.requestId === command.requestId));
    if (!found) throwIpcError('NOT_FOUND', 'The share request or member is no longer on this computer');
  }
  if (command.action === 'create-link') {
    const created = await createLink(command.providerId, assertCurrent, true);
    assertCurrent();
    await quietProviderShareRequests(command.providerId, created.linkId);
    assertCurrent();
    rememberIssuedClipboardText(created.link, created.expiresAt);
    return created;
  }
  // A committed server mutation must finish owner-local revocation/cleanup even
  // if the caller stops while REST is in flight. Its result is still withheld.
  const committedCleanup = command.action === 'approve' || command.action === 'reject' || command.action === 'set-member';
  const result = await execute(command, committedCleanup ? assertOwner : assertCurrent, committedCleanup);
  assertCurrent();
  if (command.action === 'owned') {
    const { ready, shares, includeUsage } = result as ProviderShareOwnerState;
    return { ready, shares, ...(includeUsage === false ? { includeUsage } : {}) } satisfies ProviderShareOwnerState;
  }
  return result;
}

/** 收藏身份与 Desktop 本机收藏同一套键。编不进去就不附带，手机不会另找成员身份。 */
function receivedFavoriteSource(share: ProviderShareReceived): ProviderShareFavoriteSource | undefined {
  const favoriteSource: ProviderShareFavoriteSource = {
    shareId: share.shareId,
    memberId: share.memberId,
    providerId: share.providerId,
    owner: { region: share.owner.region },
  };
  try {
    providerShareFavoriteSource(favoriteSource);
    return favoriteSource;
  } catch {
    return undefined;
  }
}

const CATALOG_READ_TIMEOUT_MS = 10_000;
const LINK_TTL_SAFETY_MS = 5_000;

/** A definitive provider/share refusal is an empty catalog with no trust budget. */
const DENIED_PROVIDER_CATALOG = { providers: [], providerContinuity: { stale: true, remainingMs: 0 } };

function isProviderCatalogDenial(error: unknown): boolean {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown } : {};
  const code = typeof row.code === 'string' && row.code !== 'IPC_ERROR' ? row.code
    : typeof row.message === 'string' && row.message.startsWith('[PROVIDER_SHARE_CROSS_REGION_DISABLED]')
      ? 'PROVIDER_SHARE_CROSS_REGION_DISABLED'
      : undefined;
  // A region feature flag is not a per-share permission refusal.
  if (code === 'PROVIDER_SHARE_CROSS_REGION_DISABLED') return false;
  return isProviderAccessDeniedError(error);
}

/**
 * 手机(同账号)经被控电脑读取这台电脑收到的分享与各自的模型目录。目录由分享者电脑过滤为
 * 分享的那个供应商；读不到(离线、已暂停)时 catalog 为 null，不影响其他分享。
 * `includeCatalog: false` 只返回分享元数据，供远控候选筛选使用，避免把完整目录读取的等待
 * 传播到分享发现。
 */
async function receivedCatalogs(args: unknown[]): Promise<{ ready: boolean; shares: ProviderShareReceivedCatalog[] }> {
  if (!running) return { ready: false, shares: [] };
  const invoke = shareInvoke;
  const listArgs = Array.isArray(args) ? args.slice(0, 1) : [];
  const includeCatalog = !(
    listArgs[0] && typeof listArgs[0] === 'object' && !Array.isArray(listArgs[0])
    && (listArgs[0] as { includeCatalog?: unknown }).includeCatalog === false
  );
  // 未全部就绪时也返回已加载的区域，但账号切换期间不得返回旧账号名单。
  const shares = getReceivedShares();
  return {
    ready: isReceivedSharesReady(),
    shares: await Promise.all(shares.map(async (share): Promise<ProviderShareReceivedCatalog> => {
      const agentDeviceId = `share:${share.shareId}`;
      const favoriteSource = receivedFavoriteSource(share);
      let catalog: unknown = null;
      if (includeCatalog && invoke && share.status === 'active' && !pluginEngineKeyFromProviderId(share.providerId)) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            invoke(agentDeviceId, 'maker:provider:list', listArgs),
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CATALOG_READ_TIMEOUT_MS); }),
          ]);
          if (result?.ok) catalog = scrubSharedProviderCatalog(result.result);
          else if (result && isProviderCatalogDenial(result.error)) catalog = DENIED_PROVIDER_CATALOG;
        } catch (error) {
          catalog = isProviderCatalogDenial(error) ? DENIED_PROVIDER_CATALOG : null;
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      return {
        agentDeviceId,
        shareId: share.shareId,
        providerId: share.providerId,
        providerLabel: share.providerLabel,
        // 服务端存着旧链接里分享者的电脑名，不转给手机；旧版手机仍按必填解析，填占位。
        deviceName: PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
        owner: { displayName: share.owner.displayName, avatarUrl: share.owner.avatarUrl },
        status: share.status,
        hostOnline: share.hostOnline,
        ...(favoriteSource ? { favoriteSource } : {}),
        catalog,
      };
    })),
  };
}

function receivedNoteCaller(event: Electron.IpcMainInvokeEvent, owner: unknown) {
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Received notes are local only');
  assertTrustedAppRendererEvent(event);
  if (!isDataOwnerPushStamp(owner) || !owner.dataOwnerId) throwIpcError('INVALID_PARAMS', 'Missing note owner');
  const assertScope = captureProviderManagementScope();
  const assertCurrent = () => {
    assertScope();
    assertTrustedAppRendererEvent(event);
    const current = getActiveDataOwnerPushStamp();
    if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration)
      throwIpcError('PRECONDITION_FAILED', 'The account changed');
  };
  assertCurrent();
  return assertCurrent;
}

export function registerProviderShareIpc(): void {
  ipcMain.handle(PROVIDER_SHARE_IPC.READ_NOTES, async (event, owner: unknown) => {
    const assertCurrent = receivedNoteCaller(event, owner);
    const notes = await providerShareReceivedNotes.readStrict();
    assertCurrent();
    return notes;
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.SET_NOTE, async (event, owner: unknown, id: unknown, raw: unknown) => {
    const assertCurrent = receivedNoteCaller(event, owner);
    const shareId = text(id, 'shareId', 128);
    if (typeof raw !== 'string' || raw.length > PROVIDER_SHARE_MEMBER_NOTE_MAX_LENGTH)
      throwIpcError('INVALID_PARAMS', 'Invalid note');
    await providerShareReceivedNotes.set(shareId, normalizeProviderShareMemberNote(raw), assertCurrent);
    assertCurrent();
    broadcastLocal(PROVIDER_SHARE_IPC.NOTES_CHANGED, owner);
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.EXPORT_ROSTER, exportProviderShareRoster);
  // 受邀者对每个分享的本机偏好(「信任 {分享者}」)：按当前账号存放，读写时解析。
  configureProviderShareGuestPrefs({ resolvePath: () => ownerScopedUserDataPath('provider-share-guest-prefs.json') });
  const insights = createProviderShareInsightsReader({
    scopeKey: activeOwnerScopeKey,
    captureScope: captureProviderManagementScope,
    access: providerShareGuestAccess,
    revision: providerShareAccessRevision,
    visibility: (providerId) => providerShareVisibility.read(providerId),
    shares: getProviderShareHostSnapshot,
    owner: () => ({ displayName: getAuthState().user?.name ?? '', avatarUrl: getAuthState().user?.avatar ?? null }),
    history: usageHistory,
    quota: readProviderShareQuota,
    budget: async (providerId, memberId) => {
      return readMemberBudgetStatus(providerId, memberId);
    },
  });
  setProviderShareAccess({
    remoteModels: (providerId) => {
      try { return remoteModelAccess.read(providerId).providerModels; } catch { return []; }
    },
    modelAllowed: (controller, providerId, model) => {
      const access = providerShareGuestAccess(controller);
      return access?.providerId === providerId && remoteModelAccess.allows(providerId, model, access.memberId);
    },
    refreshPluginEngine: (providerId) => {
      if (!isPluginEngineOfferedToGuests(providerId)) return;
      const view = listPluginEngineViews().find((entry) => entry.providerId === providerId);
      if (view) requestPluginHarnessRefresh(Date.now(), view.ghostId);
    },
    insights,
    insightsCurrent: insights.isCurrent,
    agentNetLink: handleProviderShareAgentNetLink,
    guestAccess: providerShareGuestAccess,
    catalogGuestAccess: ownedProviderShareGuestAccess,
    revision: providerShareAccessRevision,
    ensureKnown: ensureProviderSharePeerKnown,
    hasShares: () => getProviderShareHostSnapshot().length > 0,
    denial: providerShareGuestDenial,
  });
  // 同账号的手机经设备互联调用(已在同账号 allowlist)；本机窗口也可调用。
  ipcMain.handle(PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, async (event, ...args: unknown[]) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Not available to shared tasks');
    if (!context) assertTrustedAppRendererEvent(event);
    return receivedCatalogs(args);
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.COMMAND, async (event, raw: unknown) => {
    // 账号级操作：只接受本机应用窗口，不经设备互联代理。
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Provider sharing is local only');
    assertTrustedAppRendererEvent(event);
    return execute(parseProviderShareCommand(raw));
  });
}

/** 深链 `cindy://provider-share/join?...` → 让 Renderer 打开申请弹窗。 */
export function openProviderShareJoin(link: string): void {
  log.info('share join activation');
  focusMainWindow();
  emit(PROVIDER_SHARE_IPC.OPEN_JOIN, { link });
}
