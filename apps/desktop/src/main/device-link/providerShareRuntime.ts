import { admitProviderShareCommand, receivedProviderCatalogs, setReceivedShareNote } from './providerShareCommandsCore.js';
import {
  executeProviderSharePureNodeCommand,
  isProviderSharePureNodeAction,
  isShareableProviderId,
  parseProviderSharePureNodeCommand,
  requiredText as text,
  type ProviderShareManagementPorts,
} from './providerShareManagementRuntimeCore.js';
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
import {
  executeMemberTokenLimitCommand,
  parseMemberTokenLimitCommand,
  readOwnedMemberTokenLimitStatus,
} from './providerShareMemberTokenLimitCore.js';
import {
  readMemberBudgetStatus,
  readMemberTokenLimitStatus,
  supportsMemberBudget,
} from './providerShareBudgetRuntime.js';
import { isRemoteAgentLimitsPatch } from '../../shared/remoteAgentLimits.js';
import { supportsSubscriptionFastPolicy, unifiedModelKeyId, type AgentKind } from '@cindy/model-providers';
import { providerFastPolicy } from '../maker-host/provider-fast-policy-store.js';
import { notifySubscriptionFastPolicyChanged } from '../maker-host/subscription-fast-policy.js';
import { invalidateSharedProviderCatalogCache, notifyProviderShareCatalogChanged } from './dispatch.desktop.js';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc.js';
import { readRemoteAgentLimitsState, saveRemoteAgentLimits } from '../remote-agent/host/limitsStore.js';
import { remoteAgentLimitUsage, revalidateRemoteModelAccess } from './dispatch.desktop.js';
import { app, BrowserWindow, ipcMain, Notification } from 'electron';
import { showLocalDesktopNotification } from '../localDesktopNotification.js';
import { PROVIDER_MEDIA_FIELDS } from '@cindy/model-providers';

import {
  PROVIDER_SHARE_NEUTRAL_DEVICE_NAME,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  MAX_FRAME_BYTES,
  REMOTE_AGENT_CHANNEL,
  isProviderAccessDeniedError,
  DeviceLinkError,
  parseProviderSharePeer,
  providerShareGuestPeer,
  scrubProviderShareLabel,
  scrubSharedPluginEngineLabel,
  type InvokeResultPayload,
  type ProviderShareReceived,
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
import { getActiveAuthRealm, getAuthState, getDeviceId } from '../authManager.js';
import { type ProviderShareInsights, parseProviderShareInsights, PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../shared/providerShareInsights.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { getPluginHarnessRegistry, requestPluginHarnessRefresh } from '../cindy-brain/pluginHarnesses.js';
import { onPluginHarnessModelsChanged } from '../maker-host/pluginEngineModelCache.js';
import { isPluginEngineOfferedToGuests } from '../maker-host/pluginEngineRemoteUse.js';
import { onPluginEnginePrefsChanged } from '../maker-host/plugin-engine-prefs-store.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import {
  isPluginEngineQuotaCacheKeyCompatible,
  listPluginEngineAccountIdentities,
  onPluginEngineAccountsChanged,
  readPluginEngineQuotaCacheKey,
} from '../plugin-engine-accounts/runtime.js';
import { providerShareVisibility } from './providerShareVisibility.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { isRemoteModelSelection, type RemoteModelAccessView } from '../../shared/remoteModelAccess.js';
import { createProviderShareInsightsReader } from './providerShareInsights.js';
import {
  invalidateProviderShareQuotaCache,
  readProviderShareQuota,
  readProviderShareQuotaAccountResult,
} from './providerShareQuota.js';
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
  applyLocalLinkRevocation,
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
  try { revokeLinkedProviderShareGuests(match); }
  catch (error) { log.warn('linked share revoke failed', { error: error instanceof Error ? error.message : String(error) }); }
}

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

function reshareControllerMatcher(record: ProviderShareResharePeer): (controller: string) => boolean {
  return (controller) => {
    const peer = parseProviderSharePeer(controller);
    return peer?.role === 'guest' && peer.shareId === record.shareId && peer.memberId === record.memberId
      && peer.deviceId === record.deviceId;
  };
}

function abortReshares(records: readonly ProviderShareReshareRecord[]): void {
  for (const record of records) {
    void abortProviderShareReshareRuns(reshareControllerMatcher(record), record.key).catch((error) => {
      log.warn('provider share reshare abort failed', { error: error instanceof Error ? error.message : String(error) });
    });
  }
}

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
  const stopPluginRegistry = getPluginHarnessRegistry().onChange(() => {
    invalidateProviderShareQuotaCache();
    syncSharedPluginCatalogs();
  });
  const stopPluginModels = onPluginHarnessModelsChanged(() => syncSharedPluginCatalogs());
  const stopPluginSettings = onPluginEnginePrefsChanged(() => {
    invalidateProviderShareQuotaCache();
    syncSharedPluginCatalogs();
  });
  const stopPluginAccounts = onPluginEngineAccountsChanged((_providerId, change) => {
    if (change) return;
    invalidateProviderShareQuotaCache();
    invalidateSharedProviderCatalogCache();
    queuePolicyChangePublish();
    syncSharedPluginCatalogs();
    void revalidateRemoteModelAccess();
  });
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
    clearInterval(timer); stopGroup(); stopModels(); stopAccess(); stopPluginRegistry(); stopPluginModels(); stopPluginSettings(); stopPluginAccounts(); stopSettings();
  };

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
      for (const member of pending) {
        try {
          assertCurrent();
          await pruneProviderShareReshares((record) => record.shareId === member.shareId && record.memberId === member.memberId);
          assertCurrent();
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
      void notify(
        t('providerShare.notification.requestTitle'),
        format(t('providerShare.notification.requestBody'), { name: item.request.displayName, provider: item.share.providerLabel }),
        () => undefined,
      );
    },
    revoked(member, purge) {
      revoke(providerShareMemberMatcher(member), purge);
      if (purge) pruneReshares((record) => record.shareId === member.shareId && record.memberId === member.memberId);
    },
    reconcile(owned) {
      revoke((controller) => {
        const peer = parseProviderSharePeer(controller);
        if (peer?.role !== 'guest') return false;
        const members = owned.get(peer.shareId);
        return !!members && !members.has(peer.memberId);
      }, true);
      pruneReshares((record) => !owned.get(record.shareId)?.has(record.memberId));
      try { reconcileLinkedProviderShares(owned); }
      catch (error) { log.warn('linked share cleanup failed', { error: error instanceof Error ? error.message : String(error) }); }
    },
  }, { readWatchedShares: readInvoke ? (hostDeviceId) => readProviderManagementShares(readInvoke, hostDeviceId) : undefined });
  startProviderShareGuest({
    catalogChanged(deviceId) {
      notifyReceivedShareCatalogChanged(deviceId);
      emit(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId, channel: 'maker:provider:changed', payload: {} });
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
      emit(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, received);
      if (changed) notifyControlledModelCatalogChanged(providerShareReceivedChangeSequence());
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

function requireRunning(): void {
  if (!running) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
}

function usageRange(range: unknown): ProviderShareUsageRange {
  if (range !== '7d' && range !== 'month' && range !== 'all') throwIpcError('INVALID_PARAMS', 'Invalid range');
  return range;
}

export function parseProviderShareCommand(raw: unknown): ProviderShareCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid command');
  const value = raw as Record<string, unknown>;
  if (isProviderSharePureNodeAction(value.action)) {
    return parseProviderSharePureNodeCommand(value);
  }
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
    case 'get-member-token-limit':
    case 'set-member-token-limit':
      return parseMemberTokenLimitCommand(value);
    case 'quota-account':
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      return { action: value.action, providerId: value.providerId };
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
    case 'revoke-link': {
      const linkId = text(value.linkId, 'linkId', 64);
      if (!/^[a-f0-9]{64}$/.test(linkId)) throwIpcError('INVALID_PARAMS', 'Invalid linkId');
      return { action: 'revoke-link', linkId };
    }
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
    case 'set-credential-consent':
      if (typeof value.skip !== 'boolean') throwIpcError('INVALID_PARAMS', 'skip is required');
      return { action: 'set-credential-consent', shareId: text(value.shareId, 'shareId', 128), skip: value.skip };
    default:
      throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

type ProviderShareUsageEstimateRow = Omit<ProviderShareModelUsageView, 'amount'> & { sdkCostUsd: number; day?: string };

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
    if (!hasTokenDeltas) {
      if (sdkMoney && isOpaqueRow(row.providerId, agent, model)) return null;
      return sdkMoney;
    }
    try {
      const pricing = row.providerId === 'xd'
        ? await (gatewayPricing ??= getGatewayModelPricing())
        : referenceCatalog(row.day);
      const price = getModelPriceQuote(pricing, row.providerId, model, agent);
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
      ...(share.links !== undefined ? { links: share.links } : {}),
      members: await Promise.all(share.members.map(async (member): Promise<ProviderShareMemberView> => {
        const record = usage.find((item) => item.shareId === share.shareId && item.memberId === member.memberId);
        const tokenLimit = readOwnedMemberTokenLimitStatus(share.providerId, member.memberId, {
          readLimit: (providerId, memberId) => remoteModelAccess.read(providerId, memberId).memberTokenLimit,
          readStatus: readMemberTokenLimitStatus,
        });
        return {
          ...member,
          note: notes[member.memberId] ?? null,
          ...(tokenLimit ? { tokenLimit } : {}),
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

const USAGE_HISTORY_MAX_ROWS = 5_000;
const USAGE_HISTORY_FRAME_SAFETY_BYTES = 1_024;
const USAGE_HISTORY_MAX_BYTES = MAX_FRAME_BYTES - USAGE_HISTORY_FRAME_SAFETY_BYTES;

type UsageHistoryRowRef =
  | { group: 'self'; row: number; day: string; order: number }
  | { group: 'relay'; party: number; row: number; day: string; order: number }
  | { group: 'member'; party: number; row: number; day: string; order: number };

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

async function usageHistory(providerId: string): Promise<ProviderUsageHistoryView> {
  const estimate = createUsageEstimator();
  const own = currentProviderPartyUsageStore().history(providerId);
  const shares = running ? getProviderShareHostSnapshot().filter((share) => share.providerId === providerId) : [];
  const memberKeys = new Set(shares.flatMap((share) => share.members.map((member) => JSON.stringify([share.shareId, member.memberId]))));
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
    providerLabel = scrubSharedPluginEngineLabel(
      engine.name,
      listPluginEngineAccountIdentities(providerId),
      providerId,
      Boolean(engine.accountProviderOf || engine.key.includes('~')),
      Boolean(engine.declaredName),
    );
  } else {
    const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
    assertCurrent();
    const provider = providers.find((item) => item.id === providerId);
    if (!provider || !provider.connected || provider.agents.length === 0) throwIpcError('PRECONDITION_FAILED', 'Provider is not available');
    providerLabel = scrubProviderShareLabel(provider.name, [provider.subscriptionAccount?.identity, provider.openAiAccount?.identity], provider.id);
  }
  if (!getDeviceId()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Device is not registered');
  assertCurrent();
  let created: Awaited<ReturnType<typeof providerShareApi.createLink>>;
  try {
    created = await providerShareApi.createLink({
      providerId,
      providerLabel,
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
  const link = providerShareLinkFor(created.invitation);
  return { link, expiresAt: created.expiresAt, ...(created.linkId ? { linkId: created.linkId } : {}) };
}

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

const providerShareManagementPorts: ProviderShareManagementPorts = {
  visibility: providerShareVisibility,
  credentialConsentSkipped: shareId => isProviderShareCredentialConsentSkipped(shareId),
  ownedChanged: () => emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null),
};

const memberTokenLimitPorts = {
  requireRunning,
  captureOwner: captureProviderManagementScope,
  refreshHost: () => refreshProviderShareHost('management'),
  preloadUsage: () => getProviderShareUsageStore()?.preload?.() ?? Promise.resolve(),
  captureMemberWrite: captureProviderShareMemberWrite,
  memberExists: (providerId: string, memberId: string) => getProviderShareHostSnapshot().some(share =>
    share.providerId === providerId && share.members.some(member => member.memberId === memberId)),
  providerName: async (providerId: string) => {
    const fallback = getProviderShareHostSnapshot().find(share => share.providerId === providerId)?.providerLabel;
    if (pluginEngineKeyFromProviderId(providerId)) {
      return listPluginEngineViews().find(entry => entry.providerId === providerId)?.name ?? fallback;
    }
    const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
    return providers.find(entry => entry.id === providerId)?.name ?? fallback;
  },
  readLimit: (providerId: string, memberId: string) => remoteModelAccess.read(providerId, memberId).memberTokenLimit,
  setLimit: (
    providerId: string,
    memberId: string,
    tokenLimit: import('../../shared/providerShareBudget.js').ProviderShareMemberTokenLimit | null,
    assertScope: () => void,
    assertOwner: () => void,
  ) => remoteModelAccess.setTokenLimit(providerId, memberId, tokenLimit, assertScope, assertOwner),
  readStatus: readMemberTokenLimitStatus,
  afterLimitSaved: async (providerId: string, assertOwner: () => void) => {
    await revalidateRemoteModelAccess();
    assertOwner();
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    if (pluginEngineKeyFromProviderId(providerId)) {
      notifyProviderShareCatalogChanged(providerId);
      return;
    }
    emit(MAKER_PUSH.PROVIDER_CHANGED, {});
    tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {});
  },
};

async function execute(command: ProviderShareCommand, assertCurrent: () => void = () => undefined, membershipFresh = false): Promise<unknown> {
  await admitProviderShareCommand(command.action, membershipFresh, assertCurrent, requireRunning,
    captureProviderManagementScope, () => refreshProviderShareHost('management'), requireCompleteProviderShareSnapshot);
  assertCurrent();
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
        emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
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
    case 'get-member-token-limit':
    case 'set-member-token-limit':
      return executeMemberTokenLimitCommand(command, assertCurrent, memberTokenLimitPorts);
    case 'get-visibility':
    case 'set-visibility':
    case 'get-credential-consent': {
      const assertOwner = command.action === 'set-visibility' ? captureProviderManagementScope() : null;
      const assertScope = () => { assertCurrent(); assertOwner?.(); };
      return executeProviderSharePureNodeCommand(command, providerShareManagementPorts, { beforeCommit: assertScope, afterCommit: assertScope });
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
    case 'revoke-link':
      requireRunning();
      await providerShareApi.revokeLink(command.linkId);
      assertCurrent();
      applyLocalLinkRevocation(command.linkId);
      void refreshProviderShareHost('revoke-link');
      return { ok: true };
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
      await refreshProviderShareHost('management');
      assertCurrent();
      assertOwner();
      const assertMember = captureProviderShareMemberWrite(command.memberId);
      await providerShareMemberNotes.set(command.memberId, command.note, () => { assertCurrent(); assertOwner(); assertMember(); });
      emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
      return { ok: true };
    }
    case 'reshare-decide': {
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
    case 'set-credential-consent': {
      const share = findReceivedShare(command.shareId);
      if (!share) throwIpcError('NOT_FOUND', 'This shared provider is no longer available');
      await setProviderShareCredentialConsentFromIpc(command.shareId, providerShareDirectoryRegion(share), command.skip);
      return { skip: isProviderShareCredentialConsentSkipped(command.shareId) };
    }
  }
}

export async function readReceivedProviderShareQuota(shareId: string): Promise<ProviderShareInsights> {
  const assertCurrent = captureProviderManagementScope();
  const result = await execute({ action: 'insights', shareId, includeUsage: false }, assertCurrent);
  assertCurrent();
  return result as ProviderShareInsights;
}

export type ProviderShareGuestCommand = Extract<
  ProviderShareCommand,
  { action: 'received' | 'get-credential-consent' | 'set-credential-consent' | 'leave' | 'insights' }
>;
export function executeProviderShareGuestCommand(command: ProviderShareGuestCommand): Promise<unknown> {
  return execute(command);
}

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
  const committedCleanup = command.action === 'approve' || command.action === 'reject' || command.action === 'set-member' || command.action === 'revoke-link';
  const result = await execute(command, committedCleanup ? assertOwner : assertCurrent, committedCleanup);
  assertCurrent();
  if (command.action === 'owned') {
    const { ready, shares, includeUsage } = result as ProviderShareOwnerState;
    return { ready, shares, ...(includeUsage === false ? { includeUsage } : {}) } satisfies ProviderShareOwnerState;
  }
  return result;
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

export function registerProviderShareIpc(options: { hostClientMode?: boolean } = {}): void {
  ipcMain.handle(PROVIDER_SHARE_IPC.READ_NOTES, async (event, owner: unknown) => {
    const assertCurrent = receivedNoteCaller(event, owner);
    const notes = await providerShareReceivedNotes.readStrict();
    assertCurrent();
    return notes;
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.SET_NOTE, async (event, owner: unknown, id: unknown, raw: unknown) => {
    const assertCurrent = receivedNoteCaller(event, owner);
    const shareId = text(id, 'shareId', 128);
    return setReceivedShareNote(shareId, raw, assertCurrent,
      (id, note, guard) => providerShareReceivedNotes.set(id, note, guard),
      () => broadcastLocal(PROVIDER_SHARE_IPC.NOTES_CHANGED, owner));
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.EXPORT_ROSTER, exportProviderShareRoster);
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
    quotaVersion: (providerId) => (pluginEngineKeyFromProviderId(providerId) ? readPluginEngineQuotaCacheKey(providerId) : ''),
    isQuotaVersionCompatible: (before, after) => isPluginEngineQuotaCacheKeyCompatible(before, after),
    budget: async (providerId, memberId) => {
      return readMemberBudgetStatus(providerId, memberId);
    },
    tokenLimit: async (providerId, memberId) => {
      await getProviderShareUsageStore()?.preload?.();
      return readMemberTokenLimitStatus(providerId, memberId);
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
    pluginEngineIdentities: (providerId) => listPluginEngineAccountIdentities(providerId),
    isPluginEngineCustomName: (providerId) => Boolean(
      listPluginEngineViews().find((entry) => entry.providerId === providerId)?.declaredName,
    ),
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
  if (!options.hostClientMode) ipcMain.handle(PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL, async (event, ...args: unknown[]) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Not available to shared tasks');
    if (!context) assertTrustedAppRendererEvent(event);
    if (!running) return { ready: false, shares: [] };
    return receivedProviderCatalogs(args, { running, ready: isReceivedSharesReady(), shares: getReceivedShares(),
      invoke: shareInvoke, assertOwner: captureProviderManagementScope(() => activeOwnerScopeKey() + ':' + getActiveAuthRealm()), epoch: providerShareAccessEpoch, find: findReceivedShare });
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.COMMAND, async (event, raw: unknown) => {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Provider sharing is local only');
    assertTrustedAppRendererEvent(event);
    return execute(parseProviderShareCommand(raw), captureProviderManagementScope(() => activeOwnerScopeKey() + ':' + getActiveAuthRealm()));
  });
}

export function openProviderShareJoin(link: string): void {
  log.info('share join activation');
  focusMainWindow();
  emit(PROVIDER_SHARE_IPC.OPEN_JOIN, { link });
}
