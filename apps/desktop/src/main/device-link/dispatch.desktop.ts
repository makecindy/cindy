import { admitMobileBoundByokSelection, projectMobileBoundByokCatalog } from '../maker-ipc/mobileBoundByok.js';
import { captureMemberWrite } from './memberWriteFence.js';
import type { readUsageWidgetSnapshot } from '../quota-overview/service.js';
import { configureStandbyGuestCleanup } from './providerShareAvailabilityGuests.js';
import { prepareShareAvailability } from './providerShareAvailability.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { readKimiCodingAccountUsage, readOpenCodeGoAccountUsage, readZhipuCodingPlanAccountUsage } from '../maker-host/provider-account-usage.js';
import { executeTaskTags, TASK_TAG_CHANNEL } from '../localDb/ipc/taskTags.js';
import { requestFilePeer, stopFilePeers } from './filePeer';
import { requestTaskMigration } from '../task-migration/service';
import { delegatedProviderShareGuestAccess, delegatedProviderShareLeases, invalidateProviderShareDelegation, locallyProvenProviderShareDelegation } from './providerShareDelegatedAccess.js';
import { app } from 'electron';
import { cancelPendingRemoteDesktopStart, remoteDesktop, requestRemoteDesktop } from '../remote-desktop';
import { requestAiVirtualDisplay } from '../ai-virtual-display';
import { remoteCredentialHost } from '../remote-desktop/credentialHost';
import { readDeviceLinkSettings } from './settings-store.desktop';
import { noteControllerAccessAllowed, noteControllerAccessDenied, syncRemoteControlAccessGeneration, remoteControlAccessGeneration, deviceAccessGeneration, isControllerAccessAllowed } from './remoteControlAccess.js';
import { readDeviceAccessEpoch } from './deviceAccessFence.js';
import { getUserDataDir } from '../userDataPath.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { selectSessionWithCount } from '../localDb/sessionQueries.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { listPluginEngineViews, listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import type { ProviderView } from '@cindy/model-providers';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import {
  enrichSharedGuestSessionPush,
  enrichSharedGuestSessionRow,
  type SharedTaskPluginEngineDisplayDeps,
} from './sharedTaskPluginEngineDisplayCore.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { requestPluginOauth, invalidatePluginOauth } from '../plugin-oauth/runtime.js';
import { dispatchLocalInvoke } from './invoke-registry';
import {
  assertRemoteBotInvocationAllowed, projectRemoteSessionResult, projectRemoteBotPush,
  hasRemoteBotSessionLookup, setRemoteBotSessionLookup,
} from './remoteBotSessionBoundary.js';
import { captureSharedTaskPeer, captureSharedTaskPush, assertSharedTaskInvoke, sharedTaskMetadataTopic, sharedTaskAccessFailure } from './sharedTaskDispatch.js';
import { fetchLocalMediaToOss } from './mediaFetch.desktop';
import { MAX_SHARED_TASK_TOPICS, refreshSharedTaskPeer, releaseSharedTaskWatchesOnWorkdirChange } from './sharedTaskDispatch.js';
import { admitSharedTaskFsWatchTopics } from './sharedTaskFileAccess.js';
import { transcribeRemoteVoiceInput } from './voiceTranscribe';
import { readTelegramRemoteStatus, setTelegramRemoteOnline } from './telegramRemoteControl';
import { adviseAndRecordVoiceInputDictionaryLearning } from '../voice-input/index.js';
import { buildMobileDictionarySnapshot, mutateMobileDictionary } from '../voice-input/dictionarySyncDriver.js';
import {
  setBroadcastTapListener,
} from './broadcast-tap';
import * as broadcastTap from './broadcast-tap';
import { RECOVERY_CHECKPOINT_MARKER } from '../maker-ipc/recoveryCoordinator.js';
import {
  sanitizeBotAuthorizationMetaForRemote,
  projectInteractionDismissedForRemote,
  projectInteractionRequestForRemote,
} from '../cindy-brain/ghostSetupInteractionBridge.js';
import {
  remoteWorkingDirRejectionToIpcError,
  type RemoteWorkingDirGuard,
} from './remote-workdir-guard';
import { currentSshAccessTarget, currentSshTunnelTarget } from '../ssh-access/sshAccessTarget.desktop.js';
import { currentWebTunnelTarget } from '../loopback-tunnel/webTunnelTarget.desktop.js';
import { getRemoteVoiceCallBridge } from '../voice-conversation/index.js';
import { getDesktopRemoteTerminalService } from '../terminal/remoteTerminalService.desktop.js';
import { createInboundDispatch } from "./dispatch.js";
export type * from "./dispatch.js";

let usageWidgetReader: typeof readUsageWidgetSnapshot | undefined;
export function setUsageWidgetSnapshotReader(reader: typeof readUsageWidgetSnapshot): void {
  usageWidgetReader = reader;
}

let sharedGuestRemotePluginEnginesReader: {
  listRemotePluginEngines: (deviceId: string) => Promise<readonly PluginEngineView[]>;
  listRemoteProviders?: (deviceId: string) => Promise<readonly ProviderView[]>;
  selfDeviceId: () => string | null;
} | null = null;
export function setSharedGuestRemotePluginEnginesReader(
  reader: typeof sharedGuestRemotePluginEnginesReader,
): void {
  sharedGuestRemotePluginEnginesReader = reader;
}

const sharedGuestPluginEngineDisplayDeps: SharedTaskPluginEngineDisplayDeps = {
  listLocalPluginEngines: (providerId, model) =>
    listPluginEngineViewsForAdmission(providerId, model).catch(() => listPluginEngineViews()),
  listRemotePluginEngines: (deviceId) =>
    sharedGuestRemotePluginEnginesReader?.listRemotePluginEngines(deviceId) ?? Promise.resolve([]),
  listRemoteProviders: (deviceId) =>
    sharedGuestRemotePluginEnginesReader?.listRemoteProviders?.(deviceId) ?? Promise.resolve([]),
  findHostProvider: (providerId) =>
    getActiveCatalog().providers.find((provider) => provider.id === providerId),
  readSessionRoute: async (sessionId) => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) return null;
    const row = await selectSessionWithCount(snapshot.client.drizzle, sessionId).catch(() => null);
    if (!row) return null;
    return {
      agentKind: row.agentKind,
      providerId: row.providerId,
      model: row.model,
      effort: row.effort,
      agentDeviceId: row.agentDeviceId,
    };
  },
  selfDeviceId: () => sharedGuestRemotePluginEnginesReader?.selfDeviceId() ?? null,
};

export const {
  dispatchDaemonBusinessInvoke,
  attachDaemonInboundBridge,
  noteDaemonInboundLinkAccepted,
  noteDaemonInboundLinkClosed,
  noteDaemonEdgeOffline,
  sameAccountCapabilities,
  setRemoteDesktopDelegatedCheck,
  setHistoryToolNameReader,
  setRemoteWorkingDirGuard,
  setRemoteReviewInputGuard,
  setProviderShareAccess,
  setDeviceShareDispatchHost,
  notifyProviderShareCatalogChanged,
  invalidateSharedProviderCatalogCache,
  invalidateRemoteTerminalAuthorization,
  revalidateRemoteModelAccess,
  setRemoteAgentHandler,
  setProviderGroupRemoteHandler,
  getProviderGroupRemoteHandler,
  setCloudPrivateInvokeHandler,
  getCloudPrivateInvokeHandler,
  projectRoutingForDisplay,
  setSetupSnapshotRemoteHandler,
  setSetupTransferRemoteHandler,
  setAgentNetSwitchRemoteHandler,
  setPeerAppUpdateRemoteHandler,
  setDeviceRemoteSettingsRemoteHandler,
  setWolRemoteHandler,
  setRemoteTurnChangeAction,
  setRemoteSubscriptionPoolQuotaReader,
  setRemoteClaudeSubscriptionUsageReader,
  setRemoteXaiSubscriptionUsageReader,
  markRemoteSettingPersistedInsideHandler,
  setRemoteSettingsPersist,
  setDispatchPresenceOfflineCheck,
  setSessionTextSnapshotReader,
  setOrdinaryPeerLinkAcceptedListener,
  setControllersChangedListener,
  setRemoteInvokeBusyChangedListener,
  setSessionsSubscribedListener,
  setControllerDisplayName,
  setControllerFallbackDisplayName,
  getControllerDisplayName,
  clearControllerDisplayNames,
  getActiveControllers,
  setRemoteDesktopSessionActivity,
  getUpdateRelaunchControllers,
  hasInFlightRemoteInvokes,
  publishHostTaskActivity,
  pushSessionActivityToController,
  pushToTopicSubscribers,
  dropAllControllers,
  disconnectController,
  dropControllersBeforeRevocation,
  getTrackedControllerIds,
  isControllerLinkBeforeRevocation,
  deactivateController,
  deactivateAllControllers,
  handleControllerOffline,
  forgetControllerInvokeState,
  purgeRevokedController,
  wireInboundDispatch,
  hasRemoteInvokeWorkForPeer,
  remoteInvokeEpoch,
  flushRemoteInvokeResultOutboxOnReconnect,
  flushMakerEventBatchesOnReconnect,
  runInvoke,
  hasProviderShares,
  providerShareActiveControllers,
  revokeProviderShareControllers,
  abortProviderShareReshareRuns,
  abortProviderShareSessions,
  __testing,
  remoteAgentLimitUsage
} = createInboundDispatch({
  mobileBoundByok: { project: projectMobileBoundByokCatalog, admit: admitMobileBoundByokSelection },
  sharedGuestPluginEngineDisplay: {
    enrichSessionRow: (session) => enrichSharedGuestSessionRow(session, sharedGuestPluginEngineDisplayDeps),
    enrichSessionPush: (channel, payload) =>
      enrichSharedGuestSessionPush(channel, payload, sharedGuestPluginEngineDisplayDeps),
  },
  supportsOwnedWorkerWorktree: true,
  captureMemberNotification() {
    const db = getCurrentDbClientSnapshot();
    const scope = broadcastTap.captureDataOwnerBroadcastScope();
    return { scope, current: () => !!db && db === getCurrentDbClientSnapshot() && broadcastTap.isDataOwnerBroadcastScopeCurrent(scope) };
  },
  captureMemberAccess(peer, write) {
    const owner = getCurrentDbClientSnapshot();
    const globalGeneration = remoteControlAccessGeneration();
    const deviceGeneration = deviceAccessGeneration(peer);
    const check = () => {
      if (!owner || owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending() ||
        globalGeneration !== remoteControlAccessGeneration() || deviceGeneration !== deviceAccessGeneration(peer) ||
        !isControllerAccessAllowed(peer)) throw new Error('[PERMISSION_DENIED] Member authority changed');
    };
    return write ? captureMemberWrite(peer, check, readDeviceLinkSettings) : check;
  },
  readUsageWidgetSnapshot: () => {
    if (!usageWidgetReader) throw new Error('Usage overview is not initialized');
    return usageWidgetReader();
  },
  configureStandbyGuestCleanup,
  prepareShareAvailability,
  isRemoteProviderInvocationAllowed,
  readZhipuCodingPlanAccountUsage,
  readKimiCodingAccountUsage,
  readOpenCodeGoAccountUsage,
  executeTaskTags: (...args) => executeTaskTags(...args),
  TASK_TAG_CHANNEL,
  requestFilePeer: (...args) => requestFilePeer(...args),
  stopFilePeers: (...args) => stopFilePeers(...args),
  requestTaskMigration: (...args) => requestTaskMigration(...args),
  delegatedProviderShareGuestAccess,
  locallyProvenProviderShareDelegation,
  delegatedProviderShareLeases,
  invalidateProviderShareDelegation,
  app,
  remoteDesktop: {
    stop: (...args) => {
      cancelPendingRemoteDesktopStart(args[0]);
      return remoteDesktop.stop(...args);
    },
    signalingLost: (...args) => {
      cancelPendingRemoteDesktopStart(args[0]);
      return remoteDesktop.signalingLost(...args);
    },
  },
  requestRemoteDesktop: (...args) => requestRemoteDesktop(...args),
  requestAiVirtualDisplay: (...args) => requestAiVirtualDisplay(...args),
  remoteCredentialHost: {
    close: (...args) => remoteCredentialHost.close(...args),
    closeAll: (...args) => remoteCredentialHost.closeAll(...args),
    dispose: (...args) => remoteCredentialHost.dispose(...args),
  },
  readDeviceLinkSettings,
  captureCloudPrivateAccess: peer => {
    const epoch = readDeviceAccessEpoch(getUserDataDir());
    const globalGeneration = remoteControlAccessGeneration();
    const deviceGeneration = deviceAccessGeneration(peer);
    return Object.assign(() => {
      if (!readDeviceLinkSettings().remoteControlEnabled || !isControllerAccessAllowed(peer)
        || remoteControlAccessGeneration() !== globalGeneration || deviceAccessGeneration(peer) !== deviceGeneration
        || readDeviceAccessEpoch(getUserDataDir()) !== epoch)
        throw new Error('[ACCESS_REVOKED] remote control access revoked');
    }, { deviceAccessEpoch: epoch });
  },
  noteControllerAccessAllowed,
  noteControllerAccessDenied,
  syncRemoteControlAccessGeneration,
  requestPluginOauth: (...args) => requestPluginOauth(...args),
  invalidatePluginOauth: (...args) => invalidatePluginOauth(...args),
  dispatchLocalInvoke,
  assertRemoteBotInvocationAllowed,
  projectRemoteSessionResult,
  projectRemoteBotPush,
  hasRemoteBotSessionLookup,
  setRemoteBotSessionLookup,
  captureSharedTaskPeer,
  captureSharedTaskPush,
  assertSharedTaskInvoke,
  sharedTaskMetadataTopic,
  sharedTaskAccessFailure,
  fetchLocalMediaToOss: (...args) => fetchLocalMediaToOss(...args),
  MAX_SHARED_TASK_TOPICS,
  refreshSharedTaskPeer,
  releaseSharedTaskWatchesOnWorkdirChange,
  admitSharedTaskFsWatchTopics: (...args) => admitSharedTaskFsWatchTopics(...args),
  transcribeRemoteVoiceInput: (...args) => transcribeRemoteVoiceInput(...args),
  readTelegramRemoteStatus: (...args) => readTelegramRemoteStatus(...args),
  setTelegramRemoteOnline: request => setTelegramRemoteOnline(request),
  adviseAndRecordVoiceInputDictionaryLearning: (...args) => adviseAndRecordVoiceInputDictionaryLearning(...args),
  buildMobileDictionarySnapshot: (...args) => buildMobileDictionarySnapshot(...args),
  mutateMobileDictionary: (...args) => mutateMobileDictionary(...args),
  setBroadcastTapListener: (...args) => setBroadcastTapListener(...args),
  broadcastTap,
  RECOVERY_CHECKPOINT_MARKER,
  sanitizeBotAuthorizationMetaForRemote: (...args) => sanitizeBotAuthorizationMetaForRemote(...args),
  projectInteractionDismissedForRemote: (...args) => projectInteractionDismissedForRemote(...args),
  projectInteractionRequestForRemote: (...args) => projectInteractionRequestForRemote(...args),
  remoteWorkingDirRejectionToIpcError: (...args) => remoteWorkingDirRejectionToIpcError(...args),
  sshAccessTarget: () => currentSshAccessTarget(),
  sshTunnel: () => currentSshTunnelTarget(),
  webTunnel: () => currentWebTunnelTarget(),
  remoteVoiceCall: () => getRemoteVoiceCallBridge(),
  remoteTerminal: () => getDesktopRemoteTerminalService(),
});
