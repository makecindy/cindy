import { admitProviderShareCommand, receivedProviderCatalogs, setReceivedShareNote } from './providerShareCommandsCore.js';
import {
  executeProviderShareReshareDecideCommand,
  parseProviderShareReshareDecideCommand,
  providerShareReshareControllerMatcher,
  type ProviderShareReshareDecidePorts,
} from './providerShareReshareDecideCore.js';
import {
  executeProviderSharePureNodeCommand,
  isProviderSharePureNodeAction,
  isShareableProviderId,
  parseProviderSharePureNodeCommand,
  requiredText as text,
  type ProviderShareManagementPorts,
} from './providerShareManagementRuntimeCore.js';
import { flushStandbyUsage, importStandbyUsage } from './providerShareAvailabilityUsage.js';
import { openProviderShare, recordOpenProviderShareLinks } from './providerShareActivity.js';
import { prepareShareAvailability, publishShareAvailability, refreshStandbyGuests } from './providerShareAvailability.js';
import { revokeStandbyReshares } from './providerShareDelegatedAccess.js';
import {
  resetAllStandbySyncBackoff,
  resetStandbyCatalogBackoff,
  resetStandbyPublishBackoff,
  resetStandbyUsageBackoff,
} from './providerShareAvailabilityBackoff.js';
import { onProviderGroupChanged } from '../provider-group/store.js';
import { blockedProviderShareSources, confirmProviderShareSourcesWithdrawn, isProviderShareInvocationAllowed,
  isProviderShareSourceBlocked, onRemoteProviderAccessChanged } from '../maker-host/remote-provider-access-store.js';
import { createProviderShareDeletionCleanup } from './providerShareDeletionCleanupCore.js';
import { withAvailabilityPolicyLock } from './providerShareAvailabilityPolicy.js';
import { setAgentNetPoolDisabler } from './agentNetPoolDisabler.js';
import { disableAgentNetPoolPolicy } from './agentNetPoolPublish.js';
import { onDeviceLinkSettingChanged } from './settings-store.desktop.js';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../shared/controlledModelCatalog.js';
import {
  executeMemberTokenLimitCommand,
  executeOwnerTokenLimitCommand,
  parseMemberTokenLimitCommand,
  readOwnedMemberTokenLimitStatus,
} from './providerShareMemberTokenLimitCore.js';
import { executeProviderShareRunLimitsCommand, parseProviderShareRunLimitsCommand } from './providerShareRunLimitsCore.js';
import {
  executeProviderShareModelAccessCommand, parseProviderShareModelAccessCommand, type ProviderShareModelAccessPorts,
} from './providerShareModelAccessCore.js';
import {
  memberBudgetAllowsCached,
  readMemberBudgetStatus,
  readMemberTokenLimitStatus,
  readOwnerTokenLimitStatus,
  supportsMemberBudget,
} from './providerShareBudgetRuntime.js';
import { providerFastPolicy } from '../maker-host/provider-fast-policy-store.js';
import { notifySubscriptionFastPolicyChanged } from '../maker-host/subscription-fast-policy.js';
import { invalidateSharedProviderCatalogCache, notifyProviderShareCatalogChanged } from './dispatch.desktop.js';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc.js';
import { readRemoteAgentLimitsState, saveRemoteAgentLimits } from '../remote-agent/host/limitsStore.js';
import { remoteAgentLimitUsage, revalidateRemoteModelAccess } from './dispatch.desktop.js';
import { app, ipcMain } from 'electron';
import {
  isProviderShareAppInForeground,
  providerShareDesktopNotify,
} from '../host-window-adapters/providerShareDesktopNotify.js';
import { createProviderShareInvitationNotifier } from './providerShareInvitationNotifyCore.js';
import { createProviderShareLegacyControl } from './providerShareLegacyControlCore.js';

import {
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  REMOTE_AGENT_CHANNEL,
  parseProviderSharePeer,
  providerShareGuestPeer,
  type InvokeResultPayload,
  type ProviderShareReceived,
} from '@cindy/device-link';

import {
  PROVIDER_SHARE_IPC,
  type ProviderShareCommand,
  type ProviderShareLinkCreated,
  type ProviderShareOwnerState,
} from '../../shared/providerShare.js';
import { getActiveAuthRealm, getAuthState, getDeviceId } from '../authManager.js';
import type { ProviderShareInsights } from '../../shared/providerShareInsights.js';
import {
  pluginEngineKeyFromProviderId,
} from '../../shared/pluginEngines.js';
import { getPluginHarnessRegistry, requestPluginHarnessRefresh } from '../cindy-brain/pluginHarnesses.js';
import { onPluginHarnessModelsChanged } from '../maker-host/pluginEngineModelCache.js';
import { isPluginEngineOfferedToGuests } from '../maker-host/pluginEngineRemoteUse.js';
import { onPluginEnginePrefsChanged } from '../maker-host/plugin-engine-prefs-store.js';
import { listPluginEngineViews, readPluginEngineModelCatalog } from '../maker-ipc/pluginEnginesIpc.js';
import {
  isPluginEngineQuotaCacheKeyCompatible,
  listPluginEngineAccountIdentities,
  onPluginEngineAccountsChanged,
  readPluginEngineQuotaCacheKey,
} from '../plugin-engine-accounts/runtime.js';
import { providerShareVisibility } from './providerShareVisibility.js';
import { remoteModelAccess } from './remoteModelAccess.js';
import { readInheritedAutoReservePercent } from './providerShareReserveRuntime.js';
import { createProviderShareOwnerViews, parseProviderShareOwnerViewCommand, trimProviderUsageHistory } from './providerShareOwnerViewCore.js';
import {
  createProviderShareLink, executeProviderShareOwnerWriteCommand, parseProviderShareOwnerWriteCommand,
  type ProviderShareCreateLinkPorts, type ProviderShareOwnerWritePorts,
} from './providerShareOwnerWriteCore.js';
import { executeProviderShareFastPolicyCommand, parseProviderShareFastPolicyCommand, type ProviderShareFastPolicyPorts } from './providerShareFastPolicyCore.js';
import { createProviderShareInsightsReader } from './providerShareInsights.js';
import {
  createDesktopShareQuotaReader,
  invalidateProviderShareQuotaCache,
  readProviderShareQuotaAccounts,
  readProviderShareQuotaAccountResult,
} from './providerShareQuota.js';
import { providerGroupReshare } from '../provider-group/reshareRuntime.js';
import { reshareKeyFor } from '../remote-agent/host/groupRelay.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';
import { focusMainWindow, openMainWindowVoiceSettings } from '../deepLink.js';

import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { getGatewayModelPricing } from '../usage/modelPricing.js';
import { getReferenceModelPricing, readModelPriceOverridesSnapshot } from '../usage/referenceModelPricing.js';

import { rememberIssuedClipboardText } from '../textClipboard.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../appSessionState.js';
import { providerShareMemberNotes, providerShareReceivedNotes } from './providerShareMemberNotes.js';
import { exportProviderShareRoster } from './providerShareRosterExport.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { readProviderManagementShares } from '../provider-group/managementClient.js';
import type { ProviderShareManagementCommand } from '../../shared/providerManagement.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  abortProviderShareReshareRuns,
  abortProviderShareSessions,
  getControllerDisplayName,
  providerShareActiveControllers,
  revokeProviderShareControllers,
  setProviderShareAccess,
} from './dispatch.desktop.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { tapWindowBroadcast } from './broadcast-tap.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { broadcast as broadcastLocal } from './index.js';
import { isAgentNetProviderShare, isLegacyProviderShareAvailabilityAllowed, providerShareApi, providerShareLinkFor, providerShareOwnerKey, setProviderShareForceLegacyPredicate } from './providerShareApi.js';
import { createDesktopProviderShareCustodyService, startDesktopProviderShareCustody, stopDesktopProviderShareCustody } from './providerShareCustody.js';
import { executeProviderShareCustodyCommand, parseProviderShareCustodyCommand } from './providerShareCustodyCore.js';
import { configureProviderShareApprovalWindows } from './providerShareApprovalWindows.js';
import {
  findReceivedShare,
  parseProviderShareAgentDeviceId,
  providerShareAccessEpoch,
  providerShareReceivedChangeSequence,
  getReceivedShares,
  isReceivedSharesReady,
  getReceivedSharesSnapshot,
  acceptProviderShareInvitation,
  leaveProviderShare,
  notifyReceivedShareCatalogChanged,
  previewProviderShare,
  refreshReceivedShares,
  resolveRemoteAgentTargetWhenReady,
  sendProviderShareRequest,
  setReceivedShareCredentialConsent,
  getProviderShareRequest,
  startProviderShareGuest,
  stopProviderShareGuest,
  withdrawProviderShareRequest,
  getConfirmedReceivedShareIds,
} from './providerShareGuest.js';
import { startAgentNetPoolSync } from './agentNetPoolSync.js';
import { configureAgentNetPoolGuests, isAgentNetPoolGuest, poolModelAllowed, revokeAgentNetPoolGuests } from './agentNetPoolGuest.js';
import { agentNetPoolGuestProof, agentNetSharingRoute, newProviderShareSource, onAgentNetProviderShareRecovered, ownedProviderShareSource, providerShareSourceConfirmed,
  reachableProviderShareSources } from './agentNetSharing.js';
import { handleProviderShareAgentNetLink, linkReceivedProviderShares, reconcileLinkedProviderShares,
  revokeLinkedProviderShareGuests } from './agentNetLinkedShares.js';
import {
  configureProviderShareGuestPrefs,
  invalidateProviderShareGuestPrefsCache,
  isProviderShareCredentialConsentSkipped,
} from './providerShareGuestPrefs.js';
import { parseProviderShareAcceptInvitationCommand, parseProviderShareGuestRequestCommand } from './providerShareGuestRequestCore.js';
import { createProviderShareGuestReads, parseProviderShareGuestReadCommand } from './providerShareGuestReadCore.js';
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
  providerShareReshareAllows,
  listProviderShareReshares,
  pruneProviderShareReshares,
  setProviderShareReshareEvents,
  type ProviderShareReshareEvents,
  type ProviderShareReshareRecord,
} from './providerShareReshare.js';
import { getProviderShareUsageStore, installProviderShareUsageStore } from './providerShareUsageStore.js';
import { readDeviceLinkSettings, readLastKnownDeviceNames } from './settings-store.desktop.js';
import { currentProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';

const log = createLogger('provider-share');

type Broadcast = (channel: string, payload: unknown) => void;
type ShareInvoke = (agentDeviceId: string, channel: string, args: unknown[], options?: { preSend?: () => void }) => Promise<InvokeResultPayload>;

const legacyControl = createProviderShareLegacyControl();
const invitationNotifier = createProviderShareInvitationNotifier({
  isAppInForeground: isProviderShareAppInForeground,
  formatSingle: (invitation) => ({
    title: format(t('providerShare.notification.invitationTitle'), {
      name: invitation.owner.displayName,
      provider: invitation.providerLabel,
    }),
    body: t('providerShare.notification.invitationBody'),
  }),
  formatMultiple: (count) => ({
    title: format(t('providerShare.notification.invitationMultipleTitle'), { count: String(count) }),
    body: t('providerShare.notification.invitationBody'),
  }),
  notify: (title, body) => {
    void providerShareDesktopNotify(title, body, () => openMainWindowVoiceSettings('providers'));
  },
});

let broadcastFn: Broadcast | null = null;
let shareInvoke: ShareInvoke | null = null;
let running = false;
let directForgetTimer: ReturnType<typeof setInterval> | null = null;
let directForgetWork: Promise<void> | null = null;
let directForgetAgain = false;
let directForgetCursor = 0;
let directForgetEpoch = 0;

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

function format(template: string, values: Record<string, string>): string {
  return Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{{${key}}}`, value), template);
}

function abortStandbyReshares(match: (controller: string) => boolean, key?: string): void {
  const sessions = revokeStandbyReshares(match, key);
  if (sessions.size) void abortProviderShareSessions(sessions).catch(() => {
    log.warn('provider share standby reshare abort failed');
  });
}

function revoke(match: (controller: string) => boolean, purge: boolean): void {
  if (!legacyControl.isActive()) return;
  revokeAgentNetPoolGuests(match);
  abortStandbyReshares(match);
  if (purge) {
    const assertLegacy = legacyControl.capture();
    void legacyControl.track((async () => {
      assertLegacy();
      const scope = providerShareOwnerKey();
      const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
      assertLegacy();
      await store.enqueueDirectCleanup(scope, (target) => match(providerShareGuestPeer(
        target.shareId, target.memberId, target.guestDeviceId,
      )));
      assertLegacy();
      await retryDirectForgets();
    })()).catch((error: unknown) => {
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
  if (!legacyControl.isActive()) return Promise.resolve();
  if (directForgetWork) {
    directForgetAgain = true;
    return directForgetWork;
  }
  const invoke = shareInvoke;
  if (!running || !invoke) return Promise.resolve();
  const epoch = directForgetEpoch;
  const assertLegacy = legacyControl.capture();
  const work = legacyControl.track((async () => {
    const assertScope = captureProviderManagementScope();
    const assertCurrent = () => { assertLegacy(); assertScope(); };
    assertCurrent();
    const scope = providerShareOwnerKey();
    const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
    const batch = store.listPendingDirectCleanup(scope, 32, directForgetCursor);
    directForgetCursor += batch.length;
    for (let index = 0; index < batch.length; index += 4) {
      await Promise.allSettled(batch.slice(index, index + 4).map(async (target) => {
        if (!target.pendingId || epoch !== directForgetEpoch || !running || !legacyControl.isActive()) return;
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
  })()).catch((error: unknown) => {
    log.warn('provider share direct guest cleanup retry failed', { error: String(error) });
  }).finally(() => {
    if (directForgetWork !== work) return;
    directForgetWork = null;
    if (directForgetAgain && legacyControl.isActive()) {
      directForgetAgain = false;
      void retryDirectForgets();
    } else {
      directForgetAgain = false;
    }
  });
  directForgetWork = work;
  return work;
}

function abortReshares(records: readonly ProviderShareReshareRecord[]): void {
  for (const record of records) {
    const match = providerShareReshareControllerMatcher(record);
    revokeAgentNetPoolGuests(match, record.key);
    abortStandbyReshares(match, record.key);
    void abortProviderShareReshareRuns(match, record.key).catch((error) => {
      log.warn('provider share reshare abort failed', { error: error instanceof Error ? error.message : String(error) });
    });
  }
}

function publishReshareChanges(records: readonly ProviderShareReshareRecord[]): void {
  if (!records.length) return;
  for (const shareId of new Set(records.map(record => record.shareId))) resetStandbyPublishBackoff({ shareId });
  queueAvailabilitySync({ publish: true });
}

function pruneReshares(match: (record: ProviderShareReshareRecord) => boolean): void {
  void pruneProviderShareReshares(match).then((removed) => {
    publishReshareChanges(removed.filter(record => record.state === 'approved'));
    if (removed.length > 0) emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
  }).catch((error: unknown) => {
    log.warn('provider share reshare cleanup failed', { error: error instanceof Error ? error.message : String(error) });
  });
}

let poolSync: ReturnType<typeof startAgentNetPoolSync> | undefined;
const reshareDecidePorts: ProviderShareReshareDecidePorts = {
  async decide(id, decision, now, check) {
    const result = await decideProviderShareReshare(id, decision, now, check);
    check();
    if (result && result.previous !== result.record.state) publishReshareChanges([result.record]);
    return result;
  },
  abort: (records) => abortReshares(records),
  changed: () => { poolSync?.kick(false); emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null); },
  now: () => Date.now(),
};

const reshareEvents: ProviderShareReshareEvents = {
  requested(records) {
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    emit(PROVIDER_SHARE_IPC.RESHARE_REQUESTED, null);
    const first = records[0];
    if (!first) return;
    const share = getProviderShareHostSnapshot().find((item) => item.shareId === first.shareId);
    const owner = share?.members.find((member) => member.memberId === first.memberId)?.displayName ?? '';
    if (!share) return;
    void providerShareDesktopNotify(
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
    poolSync?.kick(false);
    publishReshareChanges(records);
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
  if (!running || !legacyControl.isActive()) return;
  if (reasons.publish) {
    poolSync?.kick();
    availabilityPendingPublish = true;
  }
  if (reasons.guests) availabilityPendingGuests = true;
  if (reasons.usage) availabilityPendingUsage = true;
  if (!availabilityPendingPublish && !availabilityPendingGuests && !availabilityPendingUsage) return;
  if (availabilityPublishing) return;
  availabilityPublishing = true;
  void legacyControl.track((async () => {
    try {
      while (running && legacyControl.isActive() && (availabilityPendingPublish || availabilityPendingGuests || availabilityPendingUsage)) {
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
          if (!running || !legacyControl.isActive() || epoch !== availabilityPublisherEpoch) break;
          try { await work(); }
          catch (error) { log.warn('shared standby synchronization unavailable', { error: String(error) }); }
        }
      }
    } finally { availabilityPublishing = false; }
  })());
}
export function startProviderShareRuntime(broadcast: Broadcast, options: { invoke?: ShareInvoke } = {}): void {
  if (!legacyControl.isActive()) return;
  stopAvailabilityPublisher?.();
  resetAllStandbySyncBackoff();
  setAgentNetPoolDisabler(disableAgentNetPoolPolicy);
  configureAgentNetPoolGuests({
    owner: providerShareOwnerKey,
    host: () => getDeviceId() || '',
    network: id => {
      const route = agentNetSharingRoute('provider-share', id);
      if (route && !route.retired && !route.guest && !route.memberId && route.hostDeviceId === getDeviceId()) return route.networkId;
    },
    proof: (peer, shareId) => agentNetPoolGuestProof(peer, shareId),
    source: ownedProviderShareGuestAccess,
    approvals: () => listProviderShareReshares(),
    revoke: matches => {
      void revokeProviderShareControllers(matches, false).catch(() => log.warn('pool guest shutdown failed'));
    },
  });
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
    const viewsByProvider = new Map(listPluginEngineViews({ allowStaleModels: true }).map((view) => [view.providerId, view]));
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
    void withdrawDeletedProviderShares();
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
    if (key === 'agentNetOnlyEncrypted' || key === 'agentNetEnabled') void withdrawDeletedProviderShares();
  });
  const stopShareRecovered = onAgentNetProviderShareRecovered((shareId) => {
    if (!running) return;
    notifyReceivedShareCatalogChanged(`share:${shareId}`);
    notifyControlledModelCatalogChanged();
  });
  const timer = setInterval(() => {
    markMainLoopOperation('timer:provider-share-availability');
    queueAvailabilitySync({ publish: true, guests: true, usage: true });
    void withdrawDeletedProviderShares(true);
  }, 60_000);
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
    clearInterval(timer); stopShareRecovered(); stopGroup(); stopModels(); stopAccess(); stopPluginRegistry(); stopPluginModels(); stopPluginSettings(); stopPluginAccounts(); stopSettings();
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
  directForgetTimer = setInterval(() => {
    markMainLoopOperation('timer:provider-share-forget');
    void retryDirectForgets();
  }, 60_000);
  (directForgetTimer as { unref?: () => void }).unref?.();
  const readInvoke = options.invoke;
  running = true;
  poolSync?.stop();
  poolSync = startAgentNetPoolSync({ scope: providerShareOwnerKey, shares: getProviderShareHostSnapshot,
    failed: () => log.debug('native pool sync unavailable') });
  void retryDirectForgets();
  startDesktopProviderShareCustody(custodyService);
  setProviderShareReshareEvents(reshareEvents);
  startProviderShareHost({
    async prepareSnapshot(shares) {
      const assertLegacy = legacyControl.capture();
      return legacyControl.track((async () => {
        const assertScope = captureProviderManagementScope();
        const assertCurrent = () => { assertLegacy(); assertScope(); };
        assertCurrent();
        const scope = providerShareOwnerKey();
        const ownerDeviceId = getDeviceId();
        if (!ownerDeviceId) throw new Error('Provider share owner device is unavailable');
        const store = getProviderShareUsageStore() ?? installProviderShareUsageStore(app.getPath('userData'));
        assertCurrent();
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
      })());
    },
    memberReady(member) {
      const store = getProviderShareUsageStore();
      const ownerDeviceId = getDeviceId();
      return !!store && !!ownerDeviceId && store.memberGenerationReady({
        ownerScope: providerShareOwnerKey(), ownerDeviceId, shareId: member.shareId, memberId: member.memberId,
      }, member.joinedAt);
    },
    changed() {
      recordOpenProviderShareLinks();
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
      void providerShareDesktopNotify(
        t('providerShare.notification.requestTitle'),
        format(t('providerShare.notification.requestBody'), { name: request.displayName, provider: share.providerLabel }),
        () => emit(PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId: share.providerId }),
      );
    },
    watchedRequested(item) {
      log.info('share approval received', { source: 'watcher' });
      emit(PROVIDER_SHARE_IPC.REQUESTED, item);
      void providerShareDesktopNotify(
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
    invitationsChanged(invitations) {
      invitationNotifier.observe(providerShareOwnerKey(), invitations);
    },
    settled(state, preview) {
      emit(PROVIDER_SHARE_IPC.SETTLED, { state, preview });
      if (state.status !== 'approved' && state.status !== 'rejected') return;
      const name = preview?.owner.displayName ?? '';
      const provider = preview?.providerLabel ?? '';
      void providerShareDesktopNotify(
        t(state.status === 'approved' ? 'providerShare.notification.approvedTitle' : 'providerShare.notification.rejectedTitle'),
        format(t(state.status === 'approved' ? 'providerShare.notification.approvedBody' : 'providerShare.notification.rejectedBody'), { name, provider }),
        () => undefined,
      );
    },
  }, { userDataDir: app.getPath('userData') });
  void withdrawDeletedProviderShares();
}

export function stopProviderShareRuntime(): void {
  poolSync?.stop();
  poolSync = undefined;
  setAgentNetPoolDisabler(undefined);
  configureAgentNetPoolGuests(null);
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
  stopDesktopProviderShareCustody(custodyService);
  stopProviderShareHost();
  stopProviderShareGuest();
  emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
  emit(PROVIDER_SHARE_IPC.RECEIVED_CHANGED, [] satisfies ProviderShareReceived[]);
  notifyControlledModelCatalogChanged();
}

export function isLegacyProviderShareActive(): boolean {
  return legacyControl.isActive();
}

export function retireLegacyProviderShareRuntime(options: { flushUsage?: boolean } = {}): Promise<void> {
  return legacyControl.retire({
    stop: () => {
      stopProviderShareRuntime();
      setProviderShareAccess(null);
    },
    flush: options.flushUsage
      ? () => getProviderShareUsageStore()?.flush() ?? Promise.resolve()
      : undefined,
  });
}

function requireRunning(): void {
  if (!running) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
}

export function parseProviderShareCommand(raw: unknown): ProviderShareCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'Invalid command');
  const value = raw as Record<string, unknown>;
  if (isProviderSharePureNodeAction(value.action)) {
    return parseProviderSharePureNodeCommand(value);
  }
  switch (value.action) {
    case 'get-fast-policy':
    case 'set-fast-policy':
      return parseProviderShareFastPolicyCommand(value);
    case 'get-model-access':
    case 'set-model-access':
      return parseProviderShareModelAccessCommand(value);
    case 'get-member-token-limit':
    case 'set-member-token-limit':
    case 'get-owner-token-limit':
    case 'set-owner-token-limit':
      return parseMemberTokenLimitCommand(value);
    case 'quota-account':
      if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
      return { action: value.action, providerId: value.providerId };
    case 'insights':
      return parseProviderShareGuestReadCommand(value);
    case 'get-run-limits':
    case 'reset-run-limits':
    case 'set-run-limits':
      return parseProviderShareRunLimitsCommand(value);
    case 'shared-provider-ids':
    case 'owned':
    case 'own-usage':
    case 'usage-history':
      return parseProviderShareOwnerViewCommand(value);
    case 'create-link':
    case 'revoke-link':
    case 'approve':
    case 'reject':
    case 'set-member':
    case 'set-member-note':
      return parseProviderShareOwnerWriteCommand(value);
    case 'reshare-decide':
      return parseProviderShareReshareDecideCommand(value);
    case 'retry-model-catalog':
    case 'received':
    case 'received-snapshot':
      return parseProviderShareGuestReadCommand(value);
    case 'preview':
    case 'send-request':
    case 'get-request':
    case 'withdraw':
    case 'leave':
    case 'set-credential-consent':
      return parseProviderShareGuestRequestCommand(value);
    case 'accept-invitation':
      return parseProviderShareAcceptInvitationCommand(value);
    case 'get-custody':
    case 'set-custody':
      return parseProviderShareCustodyCommand(value);
    default:
      throwIpcError('INVALID_PARAMS', 'Unknown command');
  }
}

const guestReads = createProviderShareGuestReads({
  running: () => running,
  findReceivedShare: shareId => findReceivedShare(shareId),
  accessEpoch: shareId => providerShareAccessEpoch(shareId),
  invoke: () => shareInvoke,
  received: () => getReceivedShares(),
  refresh: reason => refreshReceivedShares(reason),
  snapshot: recovery => getReceivedSharesSnapshot(recovery),
  changeSequence: () => providerShareReceivedChangeSequence(),
  resolveWhenReady: (agentDeviceId, options) => resolveRemoteAgentTargetWhenReady(agentDeviceId, options),
});

const ownerViews = createProviderShareOwnerViews({
  running: () => running,
  ownedShares: () => getProviderShareHostSnapshot(),
  usageStore: () => getProviderShareUsageStore(),
  partyUsage: () => currentProviderPartyUsageStore(),
  reshares: () => listProviderShareReshares(),
  memberNotes: () => providerShareMemberNotes.read(),
  activeControllers: () => providerShareActiveControllers(),
  memberTokenLimit: (providerId, memberId) => readOwnedMemberTokenLimitStatus(providerId, memberId, {
    readLimit: (provider, member) => remoteModelAccess.read(provider, member).memberTokenLimit,
    readStatus: (provider, member) => readMemberTokenLimitStatus(provider, member),
  }),
  quietRequestIds: () => getProviderShareQuietRequestIds(),
  watchedRequests: () => getProviderShareWatchedRequests(),
  deviceName: deviceId => getControllerDisplayName(deviceId) ?? readLastKnownDeviceNames()[deviceId] ?? null,
  pricing: {
    gateway: () => getGatewayModelPricing(),
    reference: (...args) => getReferenceModelPricing(...args),
    overrides: () => readModelPriceOverridesSnapshot(),
  },
});
const { ownerState, ownUsage, usageHistory } = ownerViews;
const fastPolicyPorts: ProviderShareFastPolicyPorts = {
  listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  allows: providerId => providerFastPolicy.allows(providerId),
  save: (providerId, allowFast, assertScope) => providerFastPolicy.set(providerId, allowFast, assertScope),
  captureOwner: () => captureProviderManagementScope(),
  async changed(providerId) {
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    broadcastLocal(MAKER_PUSH.PROVIDER_CHANGED, {});
    tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {});
    notifyProviderShareCatalogChanged(providerId);
    await notifySubscriptionFastPolicyChanged();
  },
};

export { trimProviderUsageHistory };

const custodyService = createDesktopProviderShareCustodyService({
  requireRunning: () => requireRunning(),
  ownedChanged: () => emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null),
});
setProviderShareForceLegacyPredicate(providerId => custodyService.isEverHosted(providerId));

const createLinkPorts: ProviderShareCreateLinkPorts = {
  requireRunning: () => requireRunning(),
  remoteControlEnabled: () => readDeviceLinkSettings().remoteControlEnabled,
  remoteInvocationAllowed: providerId => isProviderShareInvocationAllowed(providerId, () => newProviderShareSource()),
  pluginEngineOffered: providerId => isPluginEngineOfferedToGuests(providerId),
  pluginEngineView: providerId => listPluginEngineViews({ allowStaleModels: true }).find((item) => item.providerId === providerId),
  pluginEngineIdentities: providerId => listPluginEngineAccountIdentities(providerId),
  listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  deviceId: () => getDeviceId(),
  forceV1ForProvider: (providerId, assertCurrent) => custodyService.shouldForceV1(providerId, assertCurrent),
  createLink: (input, assertCurrent) => providerShareApi.createLink(input, assertCurrent),
  markActive: () => markProviderShareHostActive(),
  refresh: reason => refreshProviderShareHost(reason),
  linkFor: invitation => providerShareLinkFor(invitation),
};

async function createLink(
  providerId: string,
  assertCurrent: () => void = () => undefined,
  requireLinkId = false,
): Promise<ProviderShareLinkCreated> {
  assertCurrent();
  if (isProviderShareSourceBlocked(providerId, () => newProviderShareSource())) {
    requireRunning();
    await withdrawDeletedProviderShares();
    assertCurrent();
    if (isProviderShareSourceBlocked(providerId, () => newProviderShareSource())) {
      throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Earlier sharing of this provider is still being withdrawn');
    }
  }
  return createProviderShareLink(providerId, createLinkPorts, assertCurrent, requireLinkId);
}

const ownerWritePorts: ProviderShareOwnerWritePorts = {
  requireRunning: () => requireRunning(),
  createLink: (providerId, assertCurrent) => openProviderShare(() => createLink(providerId, assertCurrent)),
  clearRequestQuiet: providerId => clearProviderShareRequestQuiet(providerId),
  issued: (link, expiresAt) => rememberIssuedClipboardText(link, expiresAt),
  revokeLink: linkId => providerShareApi.revokeLink(linkId),
  approve: requestId => openProviderShare(() => providerShareApi.approve(requestId)),
  reject: requestId => providerShareApi.reject(requestId),
  setMember: (memberId, status) => status === 'resume'
    ? openProviderShare(() => providerShareApi.setMember(memberId, status)) : providerShareApi.setMember(memberId, status),
  applyLinkRevocation: linkId => applyLocalLinkRevocation(linkId),
  applyRequestDecision: requestId => applyLocalRequestDecision(requestId),
  applyMemberChange: (memberId, status, proof) => applyLocalMemberChange(memberId, status, proof),
  refresh: reason => refreshProviderShareHost(reason),
  captureOwner: () => captureProviderManagementScope(),
  captureMemberWrite: memberId => captureProviderShareMemberWrite(memberId),
  setMemberNote: (memberId, note, assertCurrent) => providerShareMemberNotes.set(memberId, note, assertCurrent),
  ownedChanged: () => emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null),
};

const deletionCleanup = createProviderShareDeletionCleanup({
  captureCurrent() {
    const assertLegacy = legacyControl.capture(), assertOwner = captureProviderManagementScope();
    return () => { assertLegacy(); requireRunning(); assertOwner(); };
  },
  afterPolicyChanges: work => withAvailabilityPolicyLock(work),
  blocked: () => blockedReachableShareSources(),
  deviceId: () => getDeviceId(),
  async listOwned() {
    const shares = await providerShareApi.listOwned();
    return { shares, sourceOf: shareId => ownedProviderShareSource(shareId),
      confirmed: source => providerShareSourceConfirmed(source, key => shares.authorityConfirmed?.(key) === true) };
  },
  revokeLink: (linkId, assertCurrent) =>
    executeProviderShareOwnerWriteCommand({ action: 'revoke-link', linkId }, ownerWritePorts, assertCurrent),
  rejectRequest: (requestId, assertCurrent) =>
    executeProviderShareOwnerWriteCommand({ action: 'reject', requestId }, ownerWritePorts, assertCurrent),
  removeMember: (memberId, assertCurrent) =>
    executeProviderShareOwnerWriteCommand({ action: 'set-member', memberId, status: 'remove' }, ownerWritePorts, assertCurrent),
  confirm: (providerId, sources) => confirmProviderShareSourcesWithdrawn(providerId, sources),
  warn: (message, details) => log.warn(message, details),
});

function blockedReachableShareSources(): ReturnType<typeof blockedProviderShareSources> {
  try { return blockedProviderShareSources(() => reachableProviderShareSources()); } catch { return []; }
}

function withdrawDeletedProviderShares(periodic = false): Promise<void> {
  if (!running || !legacyControl.isActive() || blockedReachableShareSources().length === 0) return Promise.resolve();
  return legacyControl.track(periodic ? deletionCleanup.retry() : deletionCleanup.run());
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
      return listPluginEngineViews({ allowStaleModels: true }).find(entry => entry.providerId === providerId)?.name ?? fallback;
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

const ownerTokenLimitPorts = {
  requireRunning,
  captureOwner: captureProviderManagementScope,
  refreshHost: () => refreshProviderShareHost('management'),
  preloadUsage: () => Promise.resolve(),
  providerName: memberTokenLimitPorts.providerName,
  readLimit: (providerId: string) => remoteModelAccess.read(providerId).ownerTokenLimit,
  setLimit: (
    providerId: string,
    tokenLimit: import('../../shared/providerShareBudget.js').ProviderShareMemberTokenLimit | null,
    assertScope: () => void,
    assertOwner: () => void,
  ) => remoteModelAccess.setOwnerTokenLimit(providerId, tokenLimit, assertScope, assertOwner),
  readStatus: readOwnerTokenLimitStatus,
  afterLimitSaved: memberTokenLimitPorts.afterLimitSaved,
};

const modelAccessPorts: ProviderShareModelAccessPorts = {
  captureOwner: () => captureProviderManagementScope(),
  member: {
    requireRunning,
    refreshHost: () => refreshProviderShareHost('management'),
    memberExists: (providerId, memberId) => getProviderShareHostSnapshot().some(share =>
      share.providerId === providerId && share.members.some(member => member.memberId === memberId)),
    captureMemberWrite: captureProviderShareMemberWrite,
    budgetStatus: (providerId, memberId) => readMemberBudgetStatus(providerId, memberId, true),
  },
  pluginEngine: providerId => readPluginEngineModelCatalog(providerId),
  shareLabel: providerId => getProviderShareHostSnapshot().find(share => share.providerId === providerId)?.providerLabel,
  listProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  read: (providerId, memberId) => remoteModelAccess.read(providerId, memberId),
  readInheritedReserve: (providerId) => readInheritedAutoReservePercent(providerId),
  save: (providerId, models, memberId, assertScope, memberBudget, assertOwner, shareReservePercent) =>
    shareReservePercent !== undefined
      ? remoteModelAccess.set(providerId, models, memberId, assertScope, memberBudget, assertOwner, shareReservePercent)
      : remoteModelAccess.set(providerId, models, memberId, assertScope, memberBudget, assertOwner),
  async afterSaved({ providerId, pluginEngine }, assertOwner) {
    await revalidateRemoteModelAccess();
    assertOwner();
    emit(PROVIDER_SHARE_IPC.OWNED_CHANGED, null);
    if (pluginEngine) {
      notifyProviderShareCatalogChanged(providerId);
      return;
    }
    emit(MAKER_PUSH.PROVIDER_CHANGED, {});
    tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {});
  },
};

async function execute(command: ProviderShareCommand, assertCurrent: () => void = () => undefined, membershipFresh = false): Promise<unknown> {
  return legacyControl.guardCommand(async (assertLegacy) => {
    const assertLive = () => { assertLegacy(); assertCurrent(); };
    await admitProviderShareCommand(command.action, membershipFresh, assertLive, requireRunning,
      captureProviderManagementScope, () => refreshProviderShareHost('management'), requireCompleteProviderShareSnapshot);
    assertLive();
    switch (command.action) {
      case 'get-fast-policy':
      case 'set-fast-policy':
        return executeProviderShareFastPolicyCommand(command, fastPolicyPorts, assertLive);
      case 'get-model-access':
      case 'set-model-access':
        return executeProviderShareModelAccessCommand(command, modelAccessPorts, assertLive);
      case 'get-member-token-limit':
      case 'set-member-token-limit':
        return executeMemberTokenLimitCommand(command, assertLive, memberTokenLimitPorts);
      case 'get-owner-token-limit':
      case 'set-owner-token-limit':
        return executeOwnerTokenLimitCommand(command, assertLive, ownerTokenLimitPorts);
      case 'get-visibility':
      case 'set-visibility':
      case 'get-credential-consent': {
        const assertOwner = command.action === 'set-visibility' ? captureProviderManagementScope() : null;
        const assertScope = () => { assertLive(); assertOwner?.(); };
        return executeProviderSharePureNodeCommand(command, providerShareManagementPorts, { beforeCommit: assertScope, afterCommit: assertScope });
      }
      case 'quota-account':
        return readProviderShareQuotaAccountResult(command.providerId);
      case 'insights':
        return guestReads.execute(command, captureProviderManagementScope());
      case 'get-run-limits':
      case 'set-run-limits':
      case 'reset-run-limits':
        return executeProviderShareRunLimitsCommand(command, {
          read: readRemoteAgentLimitsState, save: value => saveRemoteAgentLimits(value), usage: remoteAgentLimitUsage,
        }, assertLive);
      case 'shared-provider-ids':
        return ownerViews.sharedProviderIds();
      case 'owned':
        if (running && command.includeUsage !== false) markProviderShareHostActive(60_000);
        return ownerState(command.range, command.includeUsage);
      case 'own-usage':
        return ownUsage(command.providerId, command.range);
      case 'usage-history':
        return usageHistory(command.providerId);
      case 'create-link':
      case 'revoke-link':
      case 'approve':
      case 'reject':
      case 'set-member':
      case 'set-member-note':
        return executeProviderShareOwnerWriteCommand(command, ownerWritePorts, assertLive);
      case 'reshare-decide': {
        return executeProviderShareReshareDecideCommand(command, reshareDecidePorts, assertLive);
      }
      case 'retry-model-catalog':
      case 'received':
      case 'received-snapshot':
        return guestReads.execute(command, assertLive);
      case 'preview':
        return previewProviderShare(command.link);
      case 'send-request':
        return sendProviderShareRequest(command.link);
      case 'get-request':
        return getProviderShareRequest(command.requestId);
      case 'withdraw':
        await withdrawProviderShareRequest(command.requestId);
        return { ok: true };
      case 'accept-invitation':
        return acceptProviderShareInvitation(command.memberId);
      case 'leave':
        await leaveProviderShare(command.memberId);
        return { ok: true };
      case 'set-credential-consent':
        return setReceivedShareCredentialConsent(command.shareId, command.skip);
      case 'get-custody':
      case 'set-custody':
        return executeProviderShareCustodyCommand(command, custodyService, assertLive);
    }
  });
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
  return legacyControl.guardCommand(async (assertLegacy) => {
    const assertOwner = captureProviderManagementScope();
    const assertCurrent = () => { assertLegacy(); assertOwner(); assertCaller(); };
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
      const created = await openProviderShare(() => createLink(command.providerId, assertCurrent, true));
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
  });
}

function receivedNoteCaller(event: Electron.IpcMainInvokeEvent, owner: unknown) {
  const assertLegacy = legacyControl.capture();
  if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'Received notes are local only');
  assertTrustedAppRendererEvent(event);
  if (!isDataOwnerPushStamp(owner) || !owner.dataOwnerId) throwIpcError('INVALID_PARAMS', 'Missing note owner');
  const assertScope = captureProviderManagementScope();
  const assertCurrent = () => {
    assertLegacy();
    assertScope();
    assertTrustedAppRendererEvent(event);
    const current = getActiveDataOwnerPushStamp();
    if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration)
      throwIpcError('PRECONDITION_FAILED', 'The account changed');
  };
  assertCurrent();
  return assertCurrent;
}

export function registerProviderShareIpc(options: { hostClientMode?: boolean; legacyRetired?: boolean } = {}): void {
  if (options.legacyRetired) {
    void retireLegacyProviderShareRuntime();
    return;
  }
  if (!legacyControl.isActive()) return;
  ipcMain.handle(PROVIDER_SHARE_IPC.READ_NOTES, async (event, owner: unknown) => {
    const assertCurrent = receivedNoteCaller(event, owner);
    const notes = await providerShareReceivedNotes.readStrict();
    assertCurrent();
    return notes;
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.SET_NOTE, async (event, owner: unknown, id: unknown, raw: unknown) => {
    const assertCurrent = receivedNoteCaller(event, owner);
    const shareId = text(id, 'shareId', 128);
    return legacyControl.track(setReceivedShareNote(shareId, raw, assertCurrent,
      (id, note, guard) => providerShareReceivedNotes.set(id, note, guard),
      () => broadcastLocal(PROVIDER_SHARE_IPC.NOTES_CHANGED, owner)));
  });
  ipcMain.handle(PROVIDER_SHARE_IPC.EXPORT_ROSTER, (event, providerId: unknown, expectedOwner: unknown) =>
    legacyControl.guardCommand(() => exportProviderShareRoster(event, providerId, expectedOwner)));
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
    quota: createDesktopShareQuotaReader((agentDeviceId, viewer) => {
      const shareId = parseProviderShareAgentDeviceId(agentDeviceId);
      if (!shareId) throwIpcError('INVALID_PARAMS', 'Invalid shared provider');
      const key = reshareKeyFor(viewer.shareId, viewer.memberId);
      const assertOwner = captureProviderManagementScope();
      const check = () => {
        assertOwner();
        requireRunning();
        if (!providerGroupReshare.allows(agentDeviceId, key)) {
          throwIpcError('PERMISSION_DENIED', 'Reshare is not approved');
        }
      };
      check();
      return guestReads.reshareQuota(shareId, key, check);
    }),
    quotaVersion: (providerId) => (pluginEngineKeyFromProviderId(providerId) ? readPluginEngineQuotaCacheKey(providerId) : ''),
    isQuotaVersionCompatible: (before, after) => isPluginEngineQuotaCacheKeyCompatible(before, after),
    reshareAllows: providerShareReshareAllows,
    reshareQuota: async providerId => {
      const accounts = await readProviderShareQuotaAccounts(providerId);
      return { group: accounts.length > 1, partial: false, accounts };
    },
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
      return access?.providerId === providerId && remoteModelAccess.allows(providerId, model, access.memberId)
        && (!isAgentNetPoolGuest(controller) || (poolModelAllowed(controller, model)
          && memberBudgetAllowsCached(providerId, model, access.memberId)));
    },
    pluginEngineIdentities: (providerId) => listPluginEngineAccountIdentities(providerId),
    isPluginEngineCustomName: (providerId) => Boolean(
      listPluginEngineViews().find((entry) => entry.providerId === providerId)?.declaredName,
    ),
    hasExplicitModelSelection: (controller, providerId) => {
      const access = providerShareGuestAccess(controller);
      if (access?.providerId !== providerId) return false;
      try {
        const rule = remoteModelAccess.read(providerId, access.memberId);
        return rule.models !== null || rule.providerModels !== null;
      } catch { return false; }
    },
    refreshPluginEngine: (providerId) => {
      if (!isPluginEngineOfferedToGuests(providerId)) return;
      const view = listPluginEngineViews({ allowStaleModels: true }).find((entry) => entry.providerId === providerId);
      if (view) requestPluginHarnessRefresh(Date.now(), view.ghostId);
    },
    insights,
    insightsCurrent: insights.isCurrent,
    agentNetLink: handleProviderShareAgentNetLink,
    guestAccess: providerShareGuestAccess,
    catalogGuestAccess: controller => isAgentNetPoolGuest(controller) ? providerShareGuestAccess(controller) : ownedProviderShareGuestAccess(controller),
    revision: providerShareAccessRevision,
    ensureKnown: controller => ensureProviderSharePeerKnown(controller, prepareShareAvailability),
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
    const command = parseProviderShareCommand(raw);
    const result = await execute(command, captureProviderManagementScope(() => activeOwnerScopeKey() + ':' + getActiveAuthRealm()));
    return options.hostClientMode && command.action === 'owned' && !(result as ProviderShareOwnerState).ready
      ? { ...result as ProviderShareOwnerState, unsupported: true } satisfies ProviderShareOwnerState : result;
  });
}

export function openProviderShareJoin(link: string): void {
  log.info('share join activation');
  focusMainWindow();
  emit(PROVIDER_SHARE_IPC.OPEN_JOIN, { link });
}
