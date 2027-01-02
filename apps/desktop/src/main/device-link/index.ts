import type { NotificationAvatar } from '../notificationAvatar.js';
import { logicalPoolShare, receivedHostPeer } from './agentNetPoolTarget.js';
import { observeSleepDecision } from '../sleepAware.js';
import { trackedNotification } from './notificationDismissal.js';
import { trackMobileNotification, mobileNotificationDismissalBatch, acknowledgeMobileNotificationDismissals, onMobileNotificationDismissalsChanged } from './notificationDismissalHost.js';
import { RemoteControlConsent, REMOTE_CONTROL_CONSENT_CHANNEL, consentDeviceName } from './remoteControlConsent.js';
import { cancelRemoteControlConsentPrompts, promptRemoteControlConsent } from './remoteControlConsentPrompt.js';
import { PROVIDER_SHARE_AVAILABILITY_CAPABILITY, readShareAvailabilityCatalog } from './providerShareAvailability.js';
import { isShareAvailabilityRead, projectShareAvailabilityRead } from './providerShareAvailabilityModels.js';
import { onLocalPluginCatalogChange, pluginDeviceSync } from '../cindy-brain/index.js';
import { PLUGIN_SYNC_CHANNEL } from '../cindy-brain/deviceSyncSlot.js';
import { refreshRemoteStatus, setRemoteStatusAccess } from '../mcp-apps/remoteStatus.js';
import { PluginSyncAccess } from './pluginSyncAccess.js';
import {
  createRemotePluginCallService,
  setActiveRemotePluginCallService,
} from './remotePluginCallService.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { registerDeviceLinkInvokeHandler } from './invoke-registry.js';
import { setRemoteGhostToolApprovalResolver } from '../maker-host/mcp-tool-approval-policy.js';
import {
  executeRemoteGhostCall,
  listLocalReadyPluginSnapshots,
  readRemoteGhostManual,
} from '../mcp-integrations/ghost.desktop.js';
import { GITHUB_PLUGIN_ORIGIN_CAPABILITY } from '../../shared/githubReadInvoke.js';
import { getDesktopRemoteTerminalService } from '../terminal/remoteTerminalService.desktop.js';

import os from 'node:os';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import type { AgentIslandSessionSnapshot } from '../../shared/agentIsland.js';
import { createStartupInterruptedActivityReader, createTaskActivityPublisher, projectHostTaskActivity, type StartupInterruptedActivity } from './taskActivity.js';
import { createStartupInterruptedNotice } from './startupInterruptedNotice.js';
import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop.js';
import { tryPeerInvoke, stopFilePeers, stopFilePeerStreams, setFilePeerStreamTransport } from './filePeer';
import { filePeerSessionStream } from './filePeerSessionRoute.js';
import { bindSharedTaskCommands } from './sharedTaskIpc.js';
import { isHostClientMode } from '../host-client-mode.js';
import { desktopDirectRuntime, retireDesktopDirectRuntime } from './directLink';
import { assertBackgroundLinkAccepted, DeviceLinkReadinessError, linkOpenCapabilities } from './backgroundLink';
import { deviceName, initializeDeviceName, localDeviceNameCandidates } from './deviceName';
import { buildDeviceInfo, warmDeviceModelLabel } from './deviceInfoCore';
import {
  createDeviceIdentityConflictMonitor,
  type DeviceIdentityConflict,
  type DeviceIdentityConflictMonitor,
} from './deviceIdentityConflict.js';
import { throwIpcError } from '../utils/ipcValidate';
import { desktopTransferCodec } from './transferCodec';
import { desktopInvokeTransferMetrics } from './invokeTransferMetrics';
import { nudgeNetworkWatch, watchNetworkChanges } from './networkChanges';
import path from 'node:path';
import { app, dialog, session } from 'electron';
import { t, tCount } from '../i18n.desktop.js';
import type WebSocket from 'ws';
import {
  DeviceLinkClient,
  RoutedDeviceLinkClient,
  type DeviceLinkClientOptions,
  DL_VOICE_CALL_EVENT_CHANNEL,
  ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
  REMOTE_PLUGIN_CALL_INVOKE_CHANNEL,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  isBestEffortTeardownInvoke,
  isProviderSharePeer,
  isScopedPeer,
  isSshTunnelOpenInvoke,
  isWebTunnelLinkInvoke,
  parseSharedTaskPeer,
  parseProviderSharePeer,
  probeSharedTaskHost,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  DEVICE_SHARE_RELAY_CAPABILITY,
  isDeviceSharePeer,
  sharedTaskTopics,
  SHARED_TASK_CAPABILITY,
  SHARED_TASK_EXTENDED_GUESTS_CAPABILITY,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  PLUGIN_PREVIEW_OPEN_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1,
  MAKER_EVENT_BATCH_CHANNEL,
  expandMakerEventBatchPayload,
  RETIRED_CONTACTS_SYNC_CHANNEL,
  DL_SUBSCRIBE_CHANNEL,
  DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING,
  isSessionsSubscriptionAccepted,
  DL_UNSUBSCRIBE_CHANNEL,
  type DeviceLinkConnectionIssue,
  type DeviceLinkStatus,
  type DeviceView,
  type HelloPayload,
  type PresenceSnapshot,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type LinkClosePayload,
  type LinkOpenPayload,
  type NotifyPayload,
  type Envelope,
  type PushOwnerStamp,
  type PushPayload,
  PROTOCOL_VERSION,
  DeviceLinkError,
  resolveRemoteInvokeTimeoutMs,
  SSH_ACCESS_ANNOUNCE_CHANNEL,
  readWolPeerLinkIdentity,
  type WolPeerLinkIdentity,
} from '@cindy/device-link';
import { DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL } from '@cindy/maker-shared/device-link-contract';
import {
  closeOutboundLinkViaRemoteDaemon,
  getActiveRemoteDaemonBridge,
  invokeOutboundViaRemoteDaemon,
  isRemoteDesktopDelegatedToDaemon,
  notifyRemoteDaemonNetworkChanged,
  openOutboundLinkViaRemoteDaemon,
  revokeRemoteDaemonEdge,
  sendNotifyViaRemoteDaemon,
  sendPushViaRemoteDaemon,
  syncEdgeConfigToRemoteDaemon,
  syncSettingsToRemoteDaemon,
} from '../remote-daemon-bridge/index.desktop.js';
import type {
  DaemonInboundLinkSnapshot,
  RemoteDaemonEdgeConfig,
  RemoteDaemonEdgeState,
} from '../../../../remote-daemon/src/protocol.js';
import { readRelaySecrets } from './selfHostedRelayConfig.js';
import { createProcessPushSender } from './processPush.js';
import { ensureOfficialAgentNetClient, officialAgentNetBase, officialAgentNetSlot, OFFICIAL_AGENT_NET_RENEWAL_MARGIN_MS } from './agentNetOfficial.js';
import { sanitizeSourceName, type MessageSourceHostDevice } from '@cindy/maker-shared/message-source';
import * as authManager from '../authManager';
import { remoteCredentialHost } from '../remote-desktop/credentialHost';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, onAppSessionStable } from '../appSessionState.js';
import { setDirectoryThrottleOwnerSource } from './directoryThrottle.js';

setDirectoryThrottleOwnerSource(activeOwnerScopeKey);
import { createLogger } from '../logger';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';
import { markStartupMilestone } from '../startupTimeline';
import { onQuit } from '../lifecycle';
import { captureMemberPolicy, pendingMemberConfirmation, settlePublishedMemberPolicy } from './memberWriteFence.js';
import { getCurrentDbClientSnapshot, getCurrentDbClientUserId, onCurrentDbClientInstalled } from '../localDb/client/current';
import { isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry';
import { currentLinkTraffic, flushLinkTraffic } from './linkTraffic.desktop';
import { openLinkWebSocket } from './linkWebSocket.desktop';
import {
  DeviceLinkOwnershipArbiter,
  createSqliteExclusiveFileLock,
  type OwnershipLock,
} from './ownership';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc';
import type { DeviceLinkIdentityConflict, DeviceLinkPeerLinksSnapshot, KeepAwakePowerSource, KeepAwakeState } from '../../shared/deviceLinkIpc';
import { createPeerLinksPushScheduler } from './peerLinksPush';
import {
  createTransportTimeoutReopenLoop,
  routeLinkCloseForReopen,
  shouldAbortTransportTimeoutReopen,
} from './transportTimeoutReopen';
import {
  activateRemoteControlAccount,
  forgetLastKnownDeviceName,
  normalizeCachedDeviceName,
  onDeviceLinkSettingChanged,
  readDeviceLinkSettings,
  readLastKnownDeviceNames,
  rememberLastKnownDeviceName,
  updateDeviceLinkSetting,
  writeDeviceLinkSetting,
} from './settings-store.desktop';
import { effectiveControllerRevocationVersion } from './settings-store';
import { keepAwakeController } from './power-blocker';
import { getKeepAwakeState, watchKeepAwakePowerSource } from './keepAwakePowerMonitor';
import { isNetworkWakeDisabled } from './networkWake';
import { onPowerMonitorEvent } from '../powerMonitorHub';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { createDnsFallbackLookup } from './dnsFallbackLookup';
import {
  setSharedGuestRemotePluginEnginesReader,
  wireInboundDispatch,
  attachDaemonInboundBridge,
  noteDaemonInboundLinkAccepted,
  noteDaemonInboundLinkClosed,
  noteDaemonEdgeOffline,
  hasRemoteInvokeWorkForPeer,
  remoteInvokeEpoch,
  setControllersChangedListener,
  setOrdinaryPeerLinkAcceptedListener,
  setRemoteInvokeBusyChangedListener,
  dropAllControllers,
  disconnectController,
  dropControllersBeforeRevocation,
  getTrackedControllerIds,
  isControllerLinkBeforeRevocation,
  deactivateAllControllers,
  flushMakerEventBatchesOnReconnect,
  flushRemoteInvokeResultOutboxOnReconnect,
  forgetControllerInvokeState,
  handleControllerOffline,
  purgeRevokedController,
  setControllerDisplayName,
  setControllerFallbackDisplayName,
  clearControllerDisplayNames,
  getControllerDisplayName,
  setRemoteDesktopSessionActivity,
  setDispatchPresenceOfflineCheck,
  invalidateRemoteTerminalAuthorization,
  setWolRemoteHandler,
  setDeviceShareDispatchHost,
} from './dispatch.desktop';
import {
  buildWolRelayDirectoryScope,
  desktopWolService,
  getDesktopWolAccountScope,
  readTrustedWolProxyIdsForAccount,
  updateTrustedWolProxyMapForAccount,
  WOL_OFFICIAL_DIRECTORY_SCOPE,
  type WolAccountDevice,
} from './wolService.desktop';
import { createDesktopSshAccessTarget } from '../ssh-access/sshAccessTarget.desktop.js';
import { createDesktopSshAccessController } from '../ssh-access/sshAccessController.desktop.js';
import { createDesktopWebTunnelTarget } from '../loopback-tunnel/webTunnelTarget.desktop.js';
import { broadcastSshAccessChanged, broadcastSshDeviceHostsChanged } from '../ssh-access/ipc.desktop.js';
import type { SshAccessTarget } from '../ssh-access/sshAccessTargetCore.js';
import type { SshAccessController } from '../ssh-access/sshAccessController.js';
import {
  clearControllerPlatforms,
  clearControllerPlatformsExcept,
  getControllerPlatform,
  getControllerApp,
  isDesktopPlatform,
  isMobilePlatform,
  knownMobileDeviceIds,
  setControllerPlatform,
} from './controllerPlatform';
import { notifyOutsideAgentNet } from './notifyFallback';
import {
  applyControllerDisplayNameDirectorySnapshot,
  applyControllerDisplayNamePresence,
  beginControllerDisplayNameDirectoryRequest,
  createControllerDisplayNameFreshnessTracker,
  getControllerDisplayNameFreshnessSince,
  isLatestControllerDisplayNameDirectoryRequest,
  resetControllerDisplayNameFreshness,
  seedControllerDisplayNamesFromCache,
  type ControllerDisplayNameDirectoryDevice,
} from './controllerDisplayNameFreshness';
import {
  applyControllerPresenceDirectorySnapshot,
  createControllerPresenceFreshnessTracker,
  markControllerPresenceFresh,
  isVerifiedControllerDataPath,
  projectDirectDataDeviceIds,
  resolveControllerPresence,
  resetControllerPresenceFreshness,
  resolveWolExplicitlyDisabledOnline,
  runAuthoritativeBackgroundDirectoryRefresh,
  type ControllerPresenceDirectoryDevice,
  type ControllerPresenceEvidence,
} from './controllerPresenceDirectory';
import { currentBusy, setBusyProbe, helloBusy, pollBusyChange, resetBusyDedupe } from './busyReporter';
import {
  DL_VOICE_DICTIONARY_SYNC_CHANNEL,
  broadcastDictionaryNow,
  handleDesktopPeerOnline,
  handleIncomingDictionaryState,
  handleMobilePeerOnline,
  initVoiceDictionarySync,
  notifyLocalDictionaryChanged,
  shouldExchangeDictionaryWith,
} from '../voice-input/dictionarySyncDriver';
import { onVoiceInputDictionaryChanged } from '../voice-input/VoiceInputDataStore';
import { resetAll as resetSubscriptionRefs, snapshotSubscriptions } from './subscriptionRefcount';
import { getControllersForTopic } from './subscriptions';
import { getKnownControllerIds } from './subscriptions';
import { createDesktopSharedTaskWiring, startSharedTaskRuntime, stopSharedTaskRuntime, authorizeSharedTaskTransportRequest, requestSharedTaskAuthoritySync } from './sharedTaskRuntime.js';
import { isLegacyProviderShareActive, startProviderShareRuntime, stopProviderShareRuntime } from './providerShareRuntime.js';
import { refreshProviderShareHost, ownedProviderShareGuestAccess } from './providerShareHost.js';
import { normalizeAgentNetReportedName, providerShareGuestPeer, shortDeviceRef } from '@cindy/device-link';
import { tapRemoteModelCatalogChange } from './broadcast-tap.js';
import { broadcast } from './windowBroadcast.js';
import { createSharedTaskHostSessionNotifier } from './sharedTaskHostSession.js';
export { broadcast };
import { isLiveShareCatalogRead, parseModelCatalogKey } from '../../shared/controlledModelCatalog.js';
import { PLUGIN_ENGINES_INVOKE, parseOfferedPluginEngines } from '../../shared/pluginEngines.js';
import { type ProviderMetadataReadOptions, expireProviderMetadataFreshness, handleProviderMetadataSourcePush, invokeProviderMetadataContinuity, invalidateProviderMetadataContinuity, onProviderDirectoryDenied, onProviderMetadataDenied, isTemporaryProviderMetadataFailure } from './providerMetadataContinuity.js';
import { retireControlOffRetention } from './controlOffRetention.js';
import { bumpDeviceAccessGeneration, deviceAccessGeneration, noteControllerAccessAllowed, notifyDeviceAccessChanged, syncRemoteControlAccessGeneration } from './remoteControlAccess.js';
import { createExternalSettingsPoller } from './externalSettingsSync.js';
import { createOrcaCatalogAuthority } from './orcaCatalogAuthority.js';
import {
  isProviderShareRefusal,
  findReceivedShare,
  findReceivedShareForExecution,
  getConfirmedReceivedShareIds,
  getReceivedShares,
  onProviderSharePeerRestart,
  onProviderShareReceivedChanged,
  parseProviderShareAgentDeviceId,
  providerShareAccessEpoch,
  noteProviderShareAccessFailure,
  notifyReceivedShareCatalogChanged,
  refreshReceivedSharesAfterCurrent,
  PROVIDER_SHARE_UNAVAILABLE_MESSAGE,
  resolveRemoteAgentTarget,
  resolveRemoteAgentTargetWhenReady,
} from './providerShareGuest.js';
import {
  applyPeerRestartObservation,
  createPeerRestartClientObserver,
  createPeerRestartNoticeTracker,
  reconcileReceivedShareRestartState,
} from './peerRestartNotice.js';
import { canCancelCrossRegionInvokeBeforeWrite, crossRegionInvoke, isCrossRegionProviderShareTarget } from './providerShareCrossRegion.js';
import { sharedTaskApi } from './sharedTaskApi.js';
import {
  MobileNotifyDeduper,
  mobileNotificationIdentity,
  buildBotGroupNotifyPayload,
  buildSessionNotifyPayload,
  shouldSuppressForActivity,
  type MobileSessionEventKind,
  type PermissionAlert,
  type QuestionAlert,
} from './mobileNotify';
import { createSubscriptionReplayScheduler, isPermanentSubscriptionReplayError } from './subscriptionReplayScheduler';
import { getNotificationImageLabel, getSessionNotificationBody } from '../sessionNotificationCopy';
import { deviceLinkApiFetch, officialDeviceLinkApiBase, officialDeviceListFetch, resolveDeviceLinkApiBase } from './deviceLinkApi.desktop.js';
import { rejoinRemovedDevice, type AgentNetRejoinOutcome } from './deviceRejoin.js';
import { activeSelfHostedRelay } from './selfHostedRelayRouting.js';
import { currentRelayFrameAuth } from './selfHostedRelayFrameAuth.js';
import { installAgentNetMediaRouting } from './agentNetMedia.js';
import { bindAgentNetSharing, stopAgentNetSharing, agentNetSharingRoute, agentNetProviderShareRoutes, takePendingAgentNetProviderShareDiscovery, wakeAgentNetSharing } from './agentNetSharing.js';
import { authorizeAgentNetPoolGuest } from './agentNetPoolGuest.js';
import { installAgentNetSharingPolicy } from './agentNetSharingPolicy.js';
import { authorizeAgentNetDeviceShare, captureAgentNetDeviceShareGuest } from './agentNetSharing.js';
import { deviceShareHost } from './deviceShareRuntime.js';
export { deviceShareCommand } from './deviceShareRuntime.js';
import {
  isLinkedProviderShareConnecting, linkedProviderShareAdmission, linkedProviderShareSessionSocket,
  onLinkedProviderShareSocketState, setLinkedShareControlTransport, waitLinkedProviderShareSocket, wakeLinkedProviderShares,
} from './agentNetLinkedShares.js';
import { createLinkedShareUpgradeController, type LinkedShareUpgradeController } from './linkedShareUpgrade.js';
import { isAgentNetActive, agentNetTransportCapabilities, agentNetAllowsLegacy, agentNetRequiresEncryption, createAgentNetOrLegacySocket, noteAgentNetIdentityRefused, noteOfficialAgentNetRemoved, rejoinOfficialAgentNet, agentNetSelectionKey, agentNetShouldUseLegacyPeer, agentNetShouldProbeLegacyPeer, agentNetPeerSnapshot, agentNetPeerRoutes, agentNetSupportsPeer, agentNetKnowsPeer, lastAgentNetAttestationRejection, onAgentNetAttestationAccepted, onAgentNetColdStartAttestationFailed, onAgentNetDirectoryChange,
  agentNetTransportAttestation, verifyAgentNetTransportAttestation, agentNetPrefersPrimary, useAgentNetSessions, agentNetSession,
  refreshAgentNetLocalCandidates,
  agentNetPeerRoute, agentNetRelayStalled, agentNetDirectStalled, agentNetPeerConnectedAt, connectAgentNetSessionPeer, agentNetPeerState, agentNetNotifyCoverage, agentNetListedPhones, agentNetNetworkChanged, agentNetRelayConnected, onAgentNetRelayChange, onAgentNetPathChange, agentNetRelayRoute, setAgentNetDuplicateIdentityCooldown, setAgentNetPendingScopedSocket } from './agentNetRuntime.js';
import { AgentNetSessionLinks, RETURN_TRAFFIC_LOG_SCOPE, agentNetSessionLane, outboundOnSession, routeSessionPeers, type PeerLinks } from '@cindy/agent-net';
import {
  ensureInvokeLinkReady,
  invokeWithClosedLinkRecovery,
  isCompanionLiveRead,
  isMemberLinkInvoke,
  recoverCompanionRead,
  recoverMemberInboundLink,
  requiresSessionLink,
  type AcceptedRemoteHandshake,
} from './linkRecovery';
import { noteLocalNetworkControlEnabled, noteLocalNetworkRelayOnlyPeers, onLocalNetworkGranted } from '../local-network/index.js';
import { invalidatePluginOauth } from '../plugin-oauth/runtime.js';
import {
  createResponsivenessTracker,
  isDeviceResponsivenessProbeEligible,
  isProviderShareHostProbeEligible,
  OPEN_LINK_OBSERVATION_CHANNEL,
  type DeviceResponsivenessTracker,
} from './responsivenessTracker';

export { setBusyProbe };

const log = createLogger('device-link');
const returnTrafficLog = createLogger(RETURN_TRAFFIC_LOG_SCOPE);
let linkedShareUpgrade: LinkedShareUpgradeController | null = null;
const pendingShareSwitches = new Map<string, Set<symbol>>();
let offLinkedShareSocketState: (() => void) | null = null;
let canUpgradeLinkedShareBackgroundLink: (peer: string) => boolean = () => false;
const relayDnsLookup = createDnsFallbackLookup({ log });

const WS_PATH = '/api/device-link/ws';

function officialWsUrl(): string {
  return officialDeviceLinkApiBase().replace(/^http/, 'ws') + WS_PATH;
}

function hasSeparateCrossAccountConnection(): boolean {
  return !!client && client.crossAccountConnection() !== client;
}

export function deviceLinkApiBase(): string {
  return resolveDeviceLinkApiBase();
}

type DeviceDirectoryResponse = {
  devices?: DeviceView[];
  partial?: boolean;
  encryptedOnly?: true;
};
let controllerDisplayNameRefreshGeneration = 0;
const controllerDisplayNameFreshness = createControllerDisplayNameFreshnessTracker();
const controllerPresenceFreshness = createControllerPresenceFreshnessTracker();
let latestControllerDisplayNameDirectoryRefresh: {
  sequence: number;
  promise: Promise<void>;
} | null = null;

export function captureControllerDisplayNameRequestEpoch(): number {
  return controllerDisplayNameFreshness.epoch;
}

export function captureControllerPresenceRequestEpoch(): number {
  return controllerPresenceFreshness.epoch;
}

export function beginControllerDisplayNameDirectoryRefresh(): number {
  return beginControllerDisplayNameDirectoryRequest(controllerDisplayNameFreshness);
}

export function isLatestControllerDisplayNameDirectoryRefresh(sequence: number): boolean {
  return isLatestControllerDisplayNameDirectoryRequest(controllerDisplayNameFreshness, sequence);
}

export async function waitForNewerControllerDisplayNameDirectoryRefresh(
  sequence: number,
): Promise<void> {
  let pending = latestControllerDisplayNameDirectoryRefresh;
  while (pending && pending.sequence > sequence) {
    await pending.promise;
    const latest = latestControllerDisplayNameDirectoryRefresh;
    if (!latest || latest.sequence <= pending.sequence) return;
    pending = latest;
  }
}

export function readControllerDisplayNameFreshnessSince(
  deviceId: string,
  requestEpoch: number,
): { changedAfterRequest: boolean; authoritativeName: string | null } {
  return getControllerDisplayNameFreshnessSince(
    controllerDisplayNameFreshness,
    deviceId,
    requestEpoch,
  );
}

export function applyControllerDisplayNameListSnapshot(
  devices: readonly ControllerDisplayNameDirectoryDevice[],
  requestEpoch: number,
): void {
  applyControllerDisplayNameDirectorySnapshot({
    devices,
    cachedNames: readLastKnownDeviceNames(),
    freshness: controllerDisplayNameFreshness,
    requestEpoch,
    normalizeName: normalizeCachedDeviceName,
    setDisplayName: setControllerDisplayNameAndFollow,
    rememberName: () => {},
    forgetName: () => {},
  });
}

export function applyControllerPresenceListSnapshot(
  devices: readonly ControllerPresenceDirectoryDevice[],
  requestEpoch: number,
): Map<string, ControllerPresenceEvidence> {
  const evidence = new Map<string, ControllerPresenceEvidence>();
  if (linkTornDown || !client || client.getStatus() === 'stopped') return evidence;
  const signalingOnline = client.getStatus() === 'online';
  const directoryProbeCandidates = new Set<string>();
  applyControllerPresenceDirectorySnapshot({
    devices,
    requestEpoch,
    selfDeviceId: client.getSelfDeviceId(),
    updatePresenceState: signalingOnline,
    freshness: controllerPresenceFreshness,
    getOnline: (deviceId) => presenceOnlineByDevice.get(deviceId),
    setOnline: (deviceId, online) => {
      const effectiveOnline = online || hasOfflineDirectPath(deviceId);
      const wasOnline = presenceOnlineByDevice.get(deviceId) === true;
      presenceOnlineByDevice.set(deviceId, effectiveOnline);
      if (wasOnline && !effectiveOnline) {
        remotePluginCallService.onPeerOffline(deviceId);
      }
    },
    forgetOnline: (deviceId) => {
      if (!hasOfflineDirectPath(deviceId)) {
        const wasOnline = presenceOnlineByDevice.get(deviceId) === true;
        presenceOnlineByDevice.delete(deviceId);
        presenceControlDisabledByDevice.delete(deviceId);
        if (wasOnline) {
          remotePluginCallService.onPeerOffline(deviceId);
        }
      }
    },
    setPlatform: setControllerPlatform,
    setName: (deviceId, name) => presenceNameByDevice.set(deviceId, name),
    shouldNotifyPeerOnline: ({ deviceId, online, platform, app }) => {
      const controllerApp = app ?? getControllerApp(deviceId);
      return online &&
        isCindyApp(controllerApp) &&
        !isDeviceRevoked(deviceId) &&
        (isMobilePlatform(platform) ||
          shouldExchangeDictionaryWith({
            online,
            platform,
            app: controllerApp,
            revoked: false,
          }));
    },
    onPeerControlEnabled: (deviceId) => {
      const wasOnline = presenceOnlineByDevice.get(deviceId) === true;
      const wasControlDisabled = presenceControlDisabledByDevice.has(deviceId);
      client?.noteRemoteControlEnabled(deviceId);
      presenceOnlineByDevice.set(deviceId, true);
      presenceAvailableByDevice.set(deviceId, true);
      presenceControlDisabledByDevice.delete(deviceId);
      if (!wasOnline || wasControlDisabled) {
        directoryProbeCandidates.add(deviceId);
      }
    },
    onPeerControlDisabled: (deviceId) => {
      client?.noteRemoteControlDisabled(deviceId);
      presenceOnlineByDevice.set(deviceId, true);
      presenceAvailableByDevice.set(deviceId, false);
      presenceControlDisabledByDevice.add(deviceId);
      retireControlOffRetention(deviceId);
      remotePluginCallService.onPeerControlDisabled(deviceId);
    },
    onPeerControlEvidence: (deviceId, item) => evidence.set(deviceId, item),
    onPeerBecameOnline: (deviceId, platform) => {
      if (isMobilePlatform(platform)) handleMobilePeerOnline(deviceId);
      else {
        handleDesktopPeerOnline(deviceId);
        if (!presenceControlDisabledByDevice.has(deviceId)) {
          remotePluginCallService.onPeerOnline(deviceId);
        }
      }
      replayActiveSubscriptions('directory-online', deviceId);
      emitConnectivitySignal({ kind: 'peer-online', deviceId });
    },
  });
  for (const deviceId of directoryProbeCandidates) {
    if (presenceOnlineByDevice.get(deviceId) === true && !presenceControlDisabledByDevice.has(deviceId)) {
      remotePluginCallService.onPeerOnline(deviceId);
    }
  }
  refreshRemoteStatus();
  return evidence;
}

function seedControllerDisplayNamesFromLastKnown(): void {
  seedControllerDisplayNamesFromCache(
    readLastKnownDeviceNames(),
    controllerDisplayNameFreshness,
    setControllerDisplayNameAndFollow,
  );
}

async function runControllerDisplayNamesFromDirectory(
  generation: number,
  directoryRequestSequence: number,
  displayNameRequestEpoch: number,
  presenceRequestEpoch: number,
): Promise<void> {
  try {
    const relayAtRequest = activeSelfHostedRelay();
    const officialRelay = relayAtRequest === null;
    const relayKey = relayAtRequest ? (relayAtRequest.relayId || relayAtRequest.baseUrl) : null;
    await runAuthoritativeBackgroundDirectoryRefresh({
      fetchDirectory: () => deviceLinkApiFetch<DeviceDirectoryResponse>('/api/device-link/devices', {
        timeoutMs: 10_000,
      }),
      getOwnerScope: activeOwnerScopeKey,
      isGenerationStale: () => generation !== controllerDisplayNameRefreshGeneration,
      isSuperseded: () => !isLatestControllerDisplayNameDirectoryRefresh(directoryRequestSequence),
      isLinkOnline: () => !linkTornDown && client?.getStatus() === 'online',
      onCompleteListForSsh: (deviceIds, startedAt) => {
        sshAccessTarget?.noteDeviceList([...deviceIds], startedAt);
        sshAccessController?.noteDeviceList([...deviceIds]);
      },
      onAuthoritativeResult: (result, hasDeviceList) => {
        const cachedNames = readLastKnownDeviceNames();
        applyControllerDisplayNameDirectorySnapshot({
          devices: result.devices ?? [],
          cachedNames,
          freshness: controllerDisplayNameFreshness,
          requestEpoch: displayNameRequestEpoch,
          normalizeName: normalizeCachedDeviceName,
          setDisplayName: setControllerDisplayNameAndFollow,
          rememberName: (deviceId, name) => {
            void rememberLastKnownDeviceName(deviceId, name);
          },
          forgetName: (deviceId) => {
            void forgetLastKnownDeviceName(deviceId);
          },
        });
        const appliedEvidence = applyControllerPresenceListSnapshot(result.devices ?? [], presenceRequestEpoch);
        if (!hasDeviceList || !Array.isArray(result.devices)) return;
        const currentRelay = activeSelfHostedRelay();
        const currentRelayKey = currentRelay ? (currentRelay.relayId || currentRelay.baseUrl) : null;
        const relayUnchanged = relayKey === currentRelayKey;
        const accountDirectory = officialRelay && relayUnchanged && result.encryptedOnly !== true;
        const directoryScope =
          !relayUnchanged || result.encryptedOnly === true
            ? undefined
            : officialRelay
              ? WOL_OFFICIAL_DIRECTORY_SCOPE
              : buildWolRelayDirectoryScope(relayKey!);
        const disabledControlIds = new Set(readDeviceLinkSettings().disabledControlDeviceIds);
        const selfId = client?.getSelfDeviceId() ?? authManager.getDeviceId();
        const wolDevices: WolAccountDevice[] = result.devices.map((device) => {
          const deviceId = device.deviceId;
          const presenceFresh = isPresenceFreshAfterRequest(deviceId, presenceRequestEpoch);
          const current = getPeerControlState(deviceId);
          const evidence = appliedEvidence.get(deviceId);
          const online = presenceFresh
            ? current.online === true
            : evidence
              ? evidence.online
              : device.online === true;
          const remoteControlEnabled = presenceFresh
            ? current.online === true && current.available === true && current.disabled !== true
            : evidence
              ? evidence.online && evidence.enabled === true
              : device.remoteControlEnabled === true;
          return {
            deviceId,
            online,
            platform: device.platform ?? null,
            appVersion: device.appVersion ?? null,
            remoteControlEnabled,
            remoteControlExplicitlyDisabled: resolveWolExplicitlyDisabledOnline({
              authoritative: true,
              presenceFresh,
              current,
              evidence,
              deviceOnline: device.online === true,
              deviceRemoteControlEnabled: device.remoteControlEnabled,
            }),
            controlEnabled: !disabledControlIds.has(deviceId),
            isSelf: deviceId === selfId,
          };
        });
        void desktopWolService.syncOnlinePeers({
          devices: wolDevices,
          authoritative: accountDirectory,
          ...(directoryScope ? { directoryScope } : {}),
        }).catch(() => undefined);
      },
    });
  } catch (err) {
    log.warn(`device directory peer refresh failed (non-fatal): ${String(err)}`);
  }
}

function refreshControllerDisplayNamesFromDirectory(generation: number): Promise<void> {
  const directoryRequestSequence = beginControllerDisplayNameDirectoryRefresh();
  const displayNameRequestEpoch = controllerDisplayNameFreshness.epoch;
  const presenceRequestEpoch = controllerPresenceFreshness.epoch;
  const promise = runControllerDisplayNamesFromDirectory(
    generation,
    directoryRequestSequence,
    displayNameRequestEpoch,
    presenceRequestEpoch,
  );
  latestControllerDisplayNameDirectoryRefresh = {
    sequence: directoryRequestSequence,
    promise,
  };
  return promise;
}

let client: PeerLinks | null = null;
let identityConflictMonitor: DeviceIdentityConflictMonitor | null = null;
let compatibilityConnection: (() => DeviceLinkClient | null) | null = null;
let stopSharingPolicy: (() => void) | null = null;
let primaryUsesEncryptedTransport = false;
let primaryTransportAttempt = 0;
const AGENT_NET_RELAY_ISSUE_MS = 10_000;
type ConnectionIssuePayload = DeviceLinkConnectionIssue | { kind: 'agent-net-relay-down'; at: number };
let agentNetRelayIssue: { kind: 'agent-net-relay-down'; at: number } | null = null;
let agentNetRelayIssueTimer: ReturnType<typeof setTimeout> | null = null;
function agentNetRelayDown(): boolean { return primaryUsesEncryptedTransport && agentNetRelayConnected() === false; }
function syncAgentNetRelayIssue(): void {
  if (!agentNetRelayDown()) {
    if (agentNetRelayIssueTimer) { clearTimeout(agentNetRelayIssueTimer); agentNetRelayIssueTimer = null; }
    if (!agentNetRelayIssue) return;
    agentNetRelayIssue = null;
    log.info('agent-net relay reachable again');
    broadcast(DEVICE_LINK_PUSH.CONNECTION_ISSUE, { issue: connectionIssueForRenderer(client?.getConnectionIssue() ?? null) });
    return;
  }
  if (agentNetRelayIssue || agentNetRelayIssueTimer) return;
  agentNetRelayIssueTimer = setTimeout(() => {
    agentNetRelayIssueTimer = null;
    if (!agentNetRelayDown()) return;
    agentNetRelayIssue = { kind: 'agent-net-relay-down', at: Date.now() };
    log.warn(`agent-net relay unreachable for ${AGENT_NET_RELAY_ISSUE_MS}ms; direct peers keep working`);
    broadcast(DEVICE_LINK_PUSH.CONNECTION_ISSUE, { issue: connectionIssueForRenderer(client?.getConnectionIssue() ?? agentNetRelayIssue) });
  }, AGENT_NET_RELAY_ISSUE_MS);
  agentNetRelayIssueTimer.unref?.();
}
onAgentNetRelayChange(syncAgentNetRelayIssue);
const directDataPeers = new Set<string>();
export type DeviceLinkConnectivitySignal =
  | { kind: 'network-changed' }
  | { kind: 'relay-online' }
  | { kind: 'peer-online'; deviceId: string };

const connectivitySignalListeners = new Set<(signal: DeviceLinkConnectivitySignal) => void>();

function emitConnectivitySignal(signal: DeviceLinkConnectivitySignal): void {
  for (const listener of connectivitySignalListeners) {
    try {
      listener(signal);
    } catch {
    }
  }
}

export function onDeviceLinkConnectivitySignal(
  listener: (signal: DeviceLinkConnectivitySignal) => void,
): () => void {
  connectivitySignalListeners.add(listener);
  return () => {
    connectivitySignalListeners.delete(listener);
  };
}

export function isDeviceLinkPeerOnline(deviceId: string): boolean {
  if (!deviceId || isAppSessionBoundaryPending()) return false;
  return presenceOnlineByDevice.get(deviceId) === true || hasOfflineDirectPath(deviceId);
}

export function getDirectDataDeviceIds(): string[] {
  if (isAppSessionBoundaryPending()) return [];
  return projectDirectDataDeviceIds([...directDataPeers], isDeviceDataPathAvailable);
}
onProviderDirectoryDenied(() => {
  broadcast(DEVICE_LINK_PUSH.DEVICE_DIRECTORY_INVALIDATED, {});
});
onProviderMetadataDenied(target => {
  const share = parseProviderSharePeer(target);
  const deviceId = share?.role === 'host' ? `share:${logicalPoolShare(share.shareId)}` : target;
  broadcast(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId, channel: 'maker:provider:changed',
    payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
  if (!parseModelCatalogKey(target)) tapRemoteModelCatalogChange(target, 'maker:provider:changed', false);
});
let providerShareDirectTargetActive: (peer: string) => boolean = () => false;

export function setProviderShareDirectTargetActiveCheck(check: ((peer: string) => boolean) | null): void {
  providerShareDirectTargetActive = check ?? (() => false);
}

const sharedHostStreams = new Map<string, { streamId: string; epoch: number }>();
let sharedHostSourceEpoch = 0;

const transportTimeoutReopen = createTransportTimeoutReopenLoop({
  onReset: (deviceId) => broadcast(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId }),
  onReopened: (deviceId) => {
    expireProviderMetadataFreshness(deviceId);
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId });
  },
  reopen: async (deviceId) => {
    await openRemoteLink(deviceId);
    replayActiveSubscriptions('link-reopen', deviceId);
  },
  shouldAbort: (deviceId) =>
    shouldAbortTransportTimeoutReopen({
      clientOnline: isDelegatedToLiveDaemon()
        ? daemonEdgeState?.connected === true
        : client !== null && client.connectionFor(deviceId).getStatus() === 'online',
      isOwner: isDelegatedToLiveDaemon() || arbiter === null || arbiter.isOwner(),
      controlDisabledLocally: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
      hasOutboundControlIntent: hasOutboundControlIntent(deviceId),
    }),
  log: {
    info: (msg) => log.info(msg),
    warn: (msg) => log.warn(msg),
  },
});
let sharedWiring: ReturnType<typeof createDesktopSharedTaskWiring> | undefined;
const mayConnect = () => sharedWiring?.allowed() ?? !isHostClientMode();

export { retireDeviceLinkForSharedTasks, captureDesktopSharedTaskCommand } from './sharedTaskRuntime.js';

let arbiter: DeviceLinkOwnershipArbiter | null = null;
let authRealmReconnectGeneration = 0;
let retriggerReopenTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribeStableSession: (() => void) | null = null;
let unsubscribeAuthState: (() => void) | null = null;
let unsubscribeAccessTokenRefresh: (() => void) | null = null;
let ownershipFileLock: { lockPath: string; lock: OwnershipLock } | null = null;

function closeOwnershipFileLock(): void {
  if (!ownershipFileLock) return;
  try {
    ownershipFileLock.lock.release();
  } catch (err) {
    log.warn('ownership file lock release failed', err);
  }
  ownershipFileLock = null;
}

function getOwnershipLock(): OwnershipLock | null {
  const userId = getCurrentDbClientUserId();
  if (!userId) {
    closeOwnershipFileLock();
    return null;
  }
  const lockPath = path.join(app.getPath('userData'), `device-link-ownership-${userId}.lock.db`);
  if (ownershipFileLock?.lockPath !== lockPath) {
    closeOwnershipFileLock();
    ownershipFileLock = { lockPath, lock: createSqliteExclusiveFileLock(lockPath) };
  }
  return ownershipFileLock.lock;
}
function hasOutboundControlIntent(deviceId: string): boolean {
  if (isDelegatedToLiveDaemon()) {
    if (!isScopedPeer(deviceId) && revokedByRemote.has(deviceId)) return false;
    return snapshotSubscriptions(deviceId).length > 0;
  }
  if (!client) return false;
  if (client.isOutboundExplicitlyClosed(deviceId) || (!isScopedPeer(deviceId) && revokedByRemote.has(deviceId))) return false;
  if (snapshotSubscriptions(deviceId).length > 0) return true;
  return client.hasPendingRequestsTo(deviceId);
}

function retriggerReopenForControlledDevices(): void {
  if (!client || linkTornDown) return;
  if (arbiter && !arbiter.isOwner()) return;
  const seen = new Set<string>();
  for (const { deviceId } of snapshotSubscriptions()) {
    if (seen.has(deviceId)) continue;
    seen.add(deviceId);
    if (client.isLinkReady(deviceId)) continue;
    if (readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) continue;
    log.info(`re-opening control link for ${shortDeviceRef(deviceId)} after ownership takeover`);
    transportTimeoutReopen.trigger(deviceId);
  }
}
const externalSettingsPoller = createExternalSettingsPoller({
  isOwner: () => Boolean(arbiter?.isOwner()),
  getClient: () => client,
  readDeviceLinkSettings,
  syncRemoteControlAccessGeneration,
  syncDeviceAccessGeneration: deviceAccessGeneration,
  bumpDeviceAccessGeneration,
  noteControllerAccessAllowed,
  getTrackedControllerIds,
  isControllerLinkBeforeRevocation,
  dropAllControllers,
  dropControllersBeforeRevocation,
  forgetControllerInvokeState,
  handleControllerOffline,
  purgeRevokedController,
  onControllerGone: (deviceId) => {
    remoteControlConsent.peerRevoked(deviceId);
    remotePluginCallService.onPeerRevoked(deviceId);
  },
  reconcileConsentAuth: () => remoteControlConsent.reconcileAuth(),
  invalidatePluginSync: (deviceId) => pluginSyncAccess.invalidate(deviceId),
  cancelPendingPowerActions: (filter) => desktopWolService.cancelPendingPowerActions(filter),
  onRemoteTerminalEnabledChanged: (remoteTerminalEnabled) => {
    broadcast(DEVICE_LINK_PUSH.REMOTE_TERMINAL_ENABLED_CHANGED, { remoteTerminalEnabled });
    if (!remoteTerminalEnabled) {
      invalidateRemoteTerminalAuthorization();
      getDesktopRemoteTerminalService(false)?.closeAll('disabled');
    }
  },
  broadcastControlEnabledChanged: (remoteControlEnabled, revokedControllers) => {
    remotePluginCallService.onRemoteControlChanged(remoteControlEnabled);
    broadcast(DEVICE_LINK_PUSH.CONTROL_ENABLED_CHANGED, {
      remoteControlEnabled,
      revokedControllers,
    });
  },
  onTaskActivityShareChanged: () => taskActivityShareChanged?.(),
  formatDeviceRef: shortDeviceRef,
  log,
});
let appliedKeepAwake: KeepAwakeState | undefined;
let appliedRemotePowerControlEnabled: boolean | null = null;
let pendingQuitOwnershipRelease: Promise<void> | null = null;
type OpenLinkWaiter = { guard?: () => void };
type OpenLinkInFlightEntry = {
  promise: Promise<LinkAcceptPayload>;
  waiters: Set<OpenLinkWaiter>;
};
const openLinkInFlight = new Map<string, OpenLinkInFlightEntry>();
const revokedByRemote = new Set<string>();
const acceptedHandshakeByPeer = new Map<string, AcceptedRemoteHandshake>();
let peerAccessRevision = 0;

export function getPeerAccessRevision(deviceId?: string): string {
  if (deviceId === undefined) return String(peerAccessRevision);
  return `${getRemoteLinkCloseEpoch(deviceId)}:${revokedByRemote.has(deviceId)}`;
}

export function isAccessRevokedByPeer(deviceId: string): boolean {
  return revokedByRemote.has(deviceId);
}

export function getRevokedByRemoteDeviceIds(): string[] {
  return [...revokedByRemote];
}
const orcaCatalogAuthority = createOrcaCatalogAuthority({
  readClient: () => client,
  targetAllowed: deviceId => deviceId !== client?.getSelfDeviceId() && isPeerControlAvailable(deviceId) &&
    !revokedByRemote.has(deviceId) && !readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
});

export const captureOrcaCatalogAuthority = orcaCatalogAuthority.capture;
const presenceAvailableByDevice = new Map<string, boolean>();
const presenceRemoteDesktopByDevice = new Map<string, boolean>();
const presenceControlDisabledByDevice = new Set<string>();
let responsivenessTracker: DeviceResponsivenessTracker | null = null;
let responsivenessProbeTimer: ReturnType<typeof setInterval> | null = null;
const RESPONSIVENESS_PROBE_TICK_MS = 5_000;
const PEER_BUSINESS_ACTIVE_WINDOW_MS = 5_000;
let readPeerBusinessReceivedAgoMs: ((deviceId: string) => number | null) | null = null;

export function isPeerDeliveringBusinessTraffic(
  deviceId: string,
  maxAgeMs = PEER_BUSINESS_ACTIVE_WINDOW_MS,
): boolean {
  if (!client || linkTornDown || isAppSessionBoundaryPending()) return false;
  const ago = readPeerBusinessReceivedAgoMs?.(deviceId) ?? null;
  return ago !== null && ago <= maxAgeMs;
}
const CONTROLLER_CAPABILITIES = [
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  GITHUB_PLUGIN_ORIGIN_CAPABILITY,
  PLUGIN_PREVIEW_OPEN_CAPABILITY,
] as const;

const presenceOnlineByDevice = new Map<string, boolean>();
const peerRestartTracker = createPeerRestartNoticeTracker({
  getScope: () => {
    let endpointScope = '';
    try {
      endpointScope = agentNetSelectionKey();
    } catch {
      endpointScope = '';
    }
    return `${activeOwnerScopeKey()}\0${endpointScope}`;
  },
});
const primaryPeerRestartObserver = createPeerRestartClientObserver(
  (event) => applyPeerRestartObservation(peerRestartTracker, event),
  () => !linkTornDown,
);
const lastObservedShareOnline = new Map<string, boolean>();

onProviderShareReceivedChanged(() => {
  reconcileReceivedShareRestartState(
    peerRestartTracker,
    lastObservedShareOnline,
    getReceivedShares(),
    getReceivedShares({ retainUnavailable: true }),
    getConfirmedReceivedShareIds(),
  );
});

onProviderSharePeerRestart((event) => {
  applyPeerRestartObservation(peerRestartTracker, event);
});

function isPresenceExplicitlyOffline(deviceId: string): boolean {
  return presenceOnlineByDevice.get(deviceId) === false && !hasOfflineDirectPath(deviceId);
}

export function hasOfflineDirectPath(deviceId: string): boolean {
  if (isAppSessionBoundaryPending() || !client) return false;
  const carrier = client.connectionFor(deviceId);
  return carrier.hasOfflineDirectPath(deviceId) || (carrier !== client && client.hasOfflineDirectPath(deviceId));
}

export function isDeviceDataPathAvailable(deviceId: string): boolean {
  if (isAppSessionBoundaryPending()) return false;
  if (isDelegatedToLiveDaemon()) {
    return isVerifiedControllerDataPath({
      linkStatus: daemonEdgeState?.connected ? 'online' : 'stopped',
      linkReady: daemonOutboundLinks.has(deviceId),
      offlineDirect: false,
      presenceAvailable: presenceAvailableByDevice.get(deviceId),
      revoked: revokedByRemote.has(deviceId),
      locallyDisabled: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
    });
  }
  const connection = client?.connectionFor(deviceId);
  return isVerifiedControllerDataPath({
    linkStatus: connection?.getStatus() ?? 'stopped',
    linkReady: connection?.isLinkReady(deviceId) === true,
    offlineDirect: hasOfflineDirectPath(deviceId),
    presenceAvailable: presenceAvailableByDevice.get(deviceId),
    revoked: revokedByRemote.has(deviceId),
    locallyDisabled: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
  });
}

export function isPeerControlAvailable(deviceId: string): boolean {
  return !isAppSessionBoundaryPending() && presenceAvailableByDevice.get(deviceId) !== false
    && !presenceControlDisabledByDevice.has(deviceId);
}

export interface PeerControlState {
  online: boolean | undefined;
  available: boolean | undefined;
  disabled: boolean;
  remoteDesktopEnabled?: boolean;
}
export function forgetPeerControlState(deviceId: string): void {
  presenceControlDisabledByDevice.delete(deviceId);
  presenceAvailableByDevice.delete(deviceId);
  presenceRemoteDesktopByDevice.delete(deviceId);
  presenceOnlineByDevice.delete(deviceId);
  refreshRemoteStatus();
}

export function getPeerControlState(deviceId: string): PeerControlState {
  const remoteDesktopEnabled = presenceRemoteDesktopByDevice.get(deviceId);
  return {
    online: presenceOnlineByDevice.get(deviceId),
    available: presenceAvailableByDevice.get(deviceId),
    disabled: presenceControlDisabledByDevice.has(deviceId),
    ...(typeof remoteDesktopEnabled === 'boolean' ? { remoteDesktopEnabled } : {}),
  };
}

export function isPresenceFreshAfterRequest(deviceId: string, requestEpoch: number): boolean {
  return (controllerPresenceFreshness.epochByDevice.get(deviceId) ?? 0) > requestEpoch;
}

const presenceNameByDevice = new Map<string, string>();
let unsubscribeDictionaryChanged: (() => void) | null = null;

function isDeviceRevoked(deviceId: string): boolean {
  return readDeviceLinkSettings().revokedControllers.includes(deviceId);
}

let sshAccessTarget: SshAccessTarget | null = null;

let sshAccessController: SshAccessController | null = null;

function setControllerDisplayNameAndFollow(deviceId: string, name: string): void {
  setControllerDisplayName(deviceId, name);
  sshAccessController?.peerRenamed(deviceId);
}

export function noteControllerDisplayName(
  deviceId: string,
  name: unknown,
  reported: { selfName?: unknown },
): void {
  applyControllerDisplayNamePresence({
    deviceId,
    name,
    ...reported,
    freshness: controllerDisplayNameFreshness,
    normalizeName: normalizeCachedDeviceName,
    setDisplayName: setControllerDisplayNameAndFollow,
    setFallbackDisplayName: setControllerFallbackDisplayName,
    rememberName: (id, displayName) => { void rememberLastKnownDeviceName(id, displayName); },
    forgetName: (id) => { void forgetLastKnownDeviceName(id); },
  });
}

async function readSshAccessDeviceDirectory(): Promise<readonly string[] | null> {
  const scope = activeOwnerScopeKey();
  const result = await deviceLinkApiFetch<DeviceDirectoryResponse>('/api/device-link/devices', { timeoutMs: 10_000 });
  if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || result.partial === true || !Array.isArray(result.devices)) return null;
  return result.devices.map((device) => device.deviceId);
}

const remoteControlConsent = new RemoteControlConsent({
  scope: activeOwnerScopeKey,
  app: getControllerApp,
  authVersion: (peer) => {
    const settings = readDeviceLinkSettings();
    return {
      control: settings.remoteControlRevocationVersion ?? 0,
      device: effectiveControllerRevocationVersion(settings, peer),
    };
  },
  eligible: peer => !!client && client.getStatus() === 'online' && !isAppSessionBoundaryPending() &&
    !isScopedPeer(peer) && peer !== client.getSelfDeviceId() && !isDeviceRevoked(peer) && !revokedByRemote.has(peer) &&
    presenceOnlineByDevice.get(peer) === true && !isMobilePlatform(getControllerPlatform(peer)),
  enabled: () => readDeviceLinkSettings().remoteControlEnabled,
  send: (peer, frame) => client?.sendPush(peer, REMOTE_CONTROL_CONSENT_CHANNEL, frame),
  prompt: async (peer, purpose, signal) => {
    const { getDeepLinkMainWindow } = await import('../deepLink.js');
    return promptRemoteControlConsent(getDeepLinkMainWindow(), consentDeviceName(presenceNameByDevice.get(peer), peer), purpose, signal);
  },
  enable: enableFromRemoteConsent,
});

export function requestRemoteControlConsent(peer: string, purpose: string) {
  return remoteControlConsent.request(peer, purpose);
}

const pluginSyncAccess = new PluginSyncAccess({
  eligible: deviceId => !!client && !isAppSessionBoundaryPending() && !isScopedPeer(deviceId) &&
    deviceId !== client.getSelfDeviceId() && shouldExchangeDictionaryWith({
      online: presenceOnlineByDevice.get(deviceId) === true,
      platform: getControllerPlatform(deviceId), revoked: isDeviceRevoked(deviceId),
    }),
  revokedByRemote: deviceId => revokedByRemote.has(deviceId),
  invalidate: deviceId => pluginDeviceSync.invalidatePeer(deviceId),
  send: (deviceId, frame) => {
    if (!client && !isDelegatedToLiveDaemon()) throw new Error('device link unavailable');
    sendProcessPush(deviceId, PLUGIN_SYNC_CHANNEL, frame);
  },
});

const isRemotePluginPeerBaseEligible = (deviceId: string): boolean =>
  (!!client || isDelegatedToLiveDaemon())
  && !isAppSessionBoundaryPending()
  && !isScopedPeer(deviceId)
  && deviceId !== (client?.getSelfDeviceId() ?? authManager.getDeviceId())
  && presenceOnlineByDevice.get(deviceId) === true
  && !presenceControlDisabledByDevice.has(deviceId)
  && !readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)
  && isDesktopPlatform(getControllerPlatform(deviceId))
  && !isDeviceRevoked(deviceId);

setRemoteStatusAccess(deviceId => {
  const owner = getActiveAppSession();
  return owner.mode === 'cloud' && !!owner.dataOwnerId && owner.dataOwnerId === authManager.getCurrentUserId() &&
    authManager.getAuthState().isAuthenticated && !linkTornDown && isCindyApp(getControllerApp(deviceId)) &&
    isRemotePluginPeerBaseEligible(deviceId) && isDeviceDataPathAvailable(deviceId);
});

const remotePluginCallService = createRemotePluginCallService({
  getSelfDeviceName: () => deviceName() || undefined,
  getPeerStatus: (deviceId) => {
    if (revokedByRemote.has(deviceId)) return 'revoked';
    if (isDeviceRevoked(deviceId)) return 'local_revoked';
    if (readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) return 'local_disabled';
    if (
      (!client && !isDelegatedToLiveDaemon())
      || isAppSessionBoundaryPending()
      || isScopedPeer(deviceId)
      || deviceId === (client?.getSelfDeviceId() ?? authManager.getDeviceId())
      || presenceOnlineByDevice.get(deviceId) !== true
    ) {
      return 'offline';
    }
    if (!isDesktopPlatform(getControllerPlatform(deviceId))) return 'unsupported_platform';
    if (presenceControlDisabledByDevice.has(deviceId)) return 'control_disabled';
    return 'eligible';
  },
  isPeerEligible: (deviceId) =>
    isRemotePluginPeerBaseEligible(deviceId) && !revokedByRemote.has(deviceId),
  canRecoverRevokedPeer: (deviceId) =>
    revokedByRemote.has(deviceId) && isRemotePluginPeerBaseEligible(deviceId),
  onPeerRemoteAccessRestored: (deviceId) => {
    if (revokedByRemote.delete(deviceId)) {
      peerAccessRevision++;
      broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId });
      replayActiveSubscriptions('access-restored', deviceId);
    }
  },
  canAcceptInboundFrom: (deviceId) =>
    (!!client || isDelegatedToLiveDaemon())
    && !isAppSessionBoundaryPending()
    && readDeviceLinkSettings().remoteControlEnabled === true
    && !isScopedPeer(deviceId)
    && deviceId !== (client?.getSelfDeviceId() ?? authManager.getDeviceId())
    && !isDeviceRevoked(deviceId),
  listOnlinePeerIds: () =>
    [...presenceOnlineByDevice.entries()]
      .filter(([, online]) => online)
      .map(([deviceId]) => deviceId),
  getPeerDisplayName: (deviceId) => getControllerName(deviceId),
  sendPush: (deviceId, channel, payload) => {
    if (!client && !isDelegatedToLiveDaemon()) throw new Error('device link unavailable');
    sendProcessPush(deviceId, channel, payload);
  },
  invokePeer: async (deviceId, channel, args, invokeOptions) => {
    const reply = await remoteInvoke(deviceId, channel, args, {
      noResultCache: true,
      ...(invokeOptions?.preSend ? { preSend: invokeOptions.preSend } : {}),
      ...(invokeOptions?.onRequestWritten ? { onRequestWritten: invokeOptions.onRequestWritten } : {}),
    });
    if (!reply.ok) {
      const code = reply.error?.code;
      const message = reply.error?.message ?? 'Remote plugin invoke failed';
      if (code && code !== 'IPC_ERROR') {
        throw new DeviceLinkError(code, message);
      }
      throw new Error(message);
    }
    return reply.result;
  },
  listLocalReadyPlugins: () => listLocalReadyPluginSnapshots(),
  readRemoteGhostManual: (request) => readRemoteGhostManual(request),
  executeRemoteGhostCall: (request) => executeRemoteGhostCall(request),
});

setActiveRemotePluginCallService(remotePluginCallService);
setRemoteGhostToolApprovalResolver((target) => remotePluginCallService.resolveRemoteToolApproval(target));
onLocalPluginCatalogChange(() => {
  remotePluginCallService.scheduleLocalCatalogChange();
});

registerDeviceLinkInvokeHandler(REMOTE_PLUGIN_CALL_INVOKE_CHANNEL, async (rawRequest: unknown) => {
  const ctx = getDeviceLinkInvokeContext();
  const callerDeviceId = ctx?.controllerDeviceId;
  if (!callerDeviceId) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Missing remote caller identity.' };
  }
  return remotePluginCallService.handleInvoke(callerDeviceId, rawRequest);
});

export function notifyRemotePluginCatalogChanged(): void {
  void remotePluginCallService.publishLocalCatalogChange();
}

const RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS = 60_000;
let lastRelayAuthRecoveryAt = 0;
let relayAuthRecoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;

function recoverFromRelayAuthFailure(crossAccount = false, freshRejection = true): void {
  if (!crossAccount && activeSelfHostedRelay()) return;
  const connection = () => (crossAccount ? client?.crossAccountConnection() : client);
  const now = Date.now();
  const elapsed = now - lastRelayAuthRecoveryAt;
  if (elapsed < RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS) {
    if (relayAuthRecoveryRetryTimer === null) {
      relayAuthRecoveryRetryTimer = setTimeout(() => {
        relayAuthRecoveryRetryTimer = null;
        if (connection()?.getConnectionIssue()?.kind !== 'auth-failed') return;
        recoverFromRelayAuthFailure(crossAccount, false);
      }, RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS - elapsed);
      relayAuthRecoveryRetryTimer.unref?.();
    }
    return;
  }
  lastRelayAuthRecoveryAt = now;
  void authManager
    .refresh({ serverRejectedToken: freshRejection })
    .catch((err) => {
      log.warn('relay auth recovery refresh threw (non-fatal)', err);
    });
}

function reconnectAfterAccessTokenRefresh(): void {
  if (!mayConnect()) return;
  if (delegatedToDaemon) {
    void syncDesktopEdgeConfigToDaemon(true);
    return;
  }
  if (!client || linkTornDown || isAppSessionBoundaryPending() || !arbiter?.isOwner()) return;
  if (!activeSelfHostedRelay() && client.getConnectionIssue()?.kind === 'auth-failed') {
    client.connectNow('relay-auth-recovered');
  }
  const crossAccount = client.crossAccountConnection();
  if (crossAccount !== client && crossAccount?.getConnectionIssue()?.kind === 'auth-failed') {
    crossAccount.connectNow('relay-auth-recovered');
  }
}

function systemVersion(): string {
  const electronProcess = process as NodeJS.Process & { getSystemVersion?: () => string };
  return electronProcess.getSystemVersion?.() || os.release();
}

function wsUrl(): string {
  return deviceLinkApiBase().replace(/^http/, 'ws') + WS_PATH;
}

export interface DeviceLinkServiceOptions {
  taskActivity?: {
    getLocalTaskActivitySnapshots(): AgentIslandSessionSnapshot[];
    getLocalTaskOverview(): AgentIslandSessionSnapshot[];
    getPhoneTaskOverview(): AgentIslandSessionSnapshot[];
    getNotificationRequestIds?(sessionId: string): string[];
    subscribeTaskOverview(listener: () => void): () => void;
    setStartupInterruptedTasks?(tasks: StartupInterruptedActivity['tasks'], awaitingAnswer?: StartupInterruptedActivity['tasks']): void;
    restoredAwaitingQuestionTasks?(): StartupInterruptedActivity['tasks'];
  };
  readStartupInterruptedActivity?: () => Promise<StartupInterruptedActivity>;
  isDesktopFocused?: () => boolean;
  onUpdateRelaunchBusyChanged?: (busy: boolean) => void;
  onOnline?: () => void;
  onControlledStateChanged?: () => void;
}

let stopNetworkWatch: (() => void) | null = null;
let taskActivityShareChanged: (() => void) | null = null;

export function refreshDeviceLinkTaskActivity(): void {
  taskActivityShareChanged?.();
}
let delegatedToDaemon = false;
let daemonEdgeState: RemoteDaemonEdgeState | null = null;
let onOnlineCallback: (() => void) | undefined;
const daemonOutboundLinks = new Set<string>();
const daemonEdgeOnlineWaiters = new Set<{ resolve: () => void; reject: (err: Error) => void }>();
let onIncomingPresence: ((received: PresenceSnapshot) => void) | null = null;
let onIncomingFrame: ((env: Envelope) => void) | null = null;

function isDelegatedToLiveDaemon(): boolean {
  return delegatedToDaemon && isRemoteDesktopDelegatedToDaemon();
}

export function canCheckRemoteInvokeBeforeSend(): boolean {
  return !isDelegatedToLiveDaemon() || getActiveRemoteDaemonBridge()?.supportsOutboundPreSendCheck === true;
}

export function retainGuardedProviderShareInvoke(shareId: string): (() => void) | undefined {
  const share = findReceivedShare(shareId);
  if (share?.status !== 'active') return undefined;
  const peer = receivedHostPeer(share);
  const canGuard = isCrossRegionProviderShareTarget(peer)
    ? canCancelCrossRegionInvokeBeforeWrite(peer)
    : !isDelegatedToLiveDaemon() && client?.canCancelInvokeBeforeWrite?.(peer);
  if (!canGuard) return undefined;
  const token = Symbol();
  const switches = pendingShareSwitches.get(peer) ?? new Set<symbol>();
  pendingShareSwitches.set(peer, switches.add(token));
  return () => {
    if (!switches.delete(token) || switches.size > 0) return;
    pendingShareSwitches.delete(peer);
    linkedShareUpgrade?.notePeerDrained(peer);
  };
}

const sendProcessPush = createProcessPushSender({
  isDelegatedToLiveDaemon,
  sendViaRemoteDaemon: (targetDeviceId, channel, payload) =>
    sendPushViaRemoteDaemon(targetDeviceId, channel, payload),
  sendEmbedded: (targetDeviceId, channel, payload) => {
    client?.sendPush(targetDeviceId, channel, payload);
  },
});

function isOutboundLinkTornDown(): boolean {
  return !isDelegatedToLiveDaemon() && linkTornDown;
}

function settleDaemonEdgeOnlineWaiters(connected: boolean, reason = 'Remote daemon edge is not connected'): void {
  for (const waiter of [...daemonEdgeOnlineWaiters]) {
    daemonEdgeOnlineWaiters.delete(waiter);
    if (connected) waiter.resolve();
    else waiter.reject(new DeviceLinkError('NOT_CONNECTED', reason));
  }
}

function waitForDaemonEdgeOnline(timeoutMs: number): Promise<void> {
  if (!isDelegatedToLiveDaemon()) {
    return Promise.reject(new DeviceLinkError('NOT_CONNECTED', 'Remote daemon bridge is not connected'));
  }
  if (daemonEdgeState?.connected) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const waiter = {
      resolve: () => {
        clearTimeout(timer);
        daemonEdgeOnlineWaiters.delete(waiter);
        resolve();
      },
      reject: (err: Error) => {
        clearTimeout(timer);
        daemonEdgeOnlineWaiters.delete(waiter);
        reject(err);
      },
    };
    const timer = setTimeout(() => {
      waiter.reject(new DeviceLinkError('NOT_CONNECTED', 'Remote daemon edge not online within budget'));
    }, timeoutMs);
    timer.unref?.();
    daemonEdgeOnlineWaiters.add(waiter);
  });
}

function bindDaemonInboundBridge(): void {
  const bridge = getActiveRemoteDaemonBridge();
  if (!bridge || !isDelegatedToLiveDaemon()) {
    attachDaemonInboundBridge(null);
    return;
  }
  attachDaemonInboundBridge({
    isOnline: () => isDelegatedToLiveDaemon() && daemonEdgeState?.connected === true,
    getConnectionEpoch: () => getActiveRemoteDaemonBridge()?.currentConnectionEpoch ?? 0,
    getPeerLinkGeneration: (peer) => getActiveRemoteDaemonBridge()?.getInboundLinkGeneration(peer) ?? 0,
    sendPush: (dst, channel, payload, guard, ownerStamp) => {
      sendPushViaRemoteDaemon(dst, channel, payload, guard, ownerStamp);
    },
  });
  for (const link of bridge.currentInboundLinks) {
    noteDaemonInboundLinkAccepted(link);
  }
  for (const snap of bridge.currentPresenceSnapshots) {
    handleDaemonPeerPresence(snap);
  }
}

export function handleDaemonInboundLinkAccepted(link: DaemonInboundLinkSnapshot): void {
  if (!isDelegatedToLiveDaemon()) return;
  noteDaemonInboundLinkAccepted(link);
}

export function handleDaemonInboundLinkClosed(event: {
  srcDeviceId: string;
  connectionEpoch: number;
  linkGeneration: number;
  reason: string;
}): void {
  if (!isDelegatedToLiveDaemon()) return;
  noteDaemonInboundLinkClosed(event.srcDeviceId, event.connectionEpoch, event.linkGeneration);
}

export function handleDaemonPeerPresence(snapshot: PresenceSnapshot): void {
  if (!isDelegatedToLiveDaemon()) return;
  if (!snapshot.online) daemonOutboundLinks.delete(snapshot.deviceId);
  onIncomingPresence?.(snapshot);
}

export function handleDaemonRemotePush(event: {
  srcDeviceId: string;
  channel: string;
  payload: unknown;
  ownerStamp?: PushOwnerStamp;
}): void {
  if (!isDelegatedToLiveDaemon()) return;
  onIncomingFrame?.({
    v: PROTOCOL_VERSION,
    kind: 'push',
    src: event.srcDeviceId,
    payload: {
      channel: event.channel,
      payload: event.payload,
      ...(event.ownerStamp ? { ownerStamp: event.ownerStamp } : {}),
    },
  });
}

export function handleDaemonRemoteLinkClose(event: {
  srcDeviceId: string;
  reason?: LinkClosePayload['reason'];
}): void {
  if (!isDelegatedToLiveDaemon()) return;
  if (event.reason !== 'transport-timeout') {
    daemonOutboundLinks.delete(event.srcDeviceId);
  }
  onIncomingFrame?.({
    v: PROTOCOL_VERSION,
    kind: 'link-close',
    src: event.srcDeviceId,
    payload: { reason: event.reason },
  });
}

function decodeJwtExpiresAtMs(token: string): number | undefined {
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof claims.exp === 'number' && Number.isFinite(claims.exp) && claims.exp > 0
      ? claims.exp * 1000
      : undefined;
  } catch {
    return undefined;
  }
}

export async function buildDesktopRemoteDaemonEdgeConfig(renewOfficial = false, desktopOnly = false): Promise<RemoteDaemonEdgeConfig | null> {
  if (!mayConnect() || !authManager.getAuthState().isAuthenticated || isAppSessionBoundaryPending()) {
    return null;
  }
  const reportedName = normalizeAgentNetReportedName(deviceName(), 'Cindy');
  const relay = activeSelfHostedRelay();
  const allowsLegacy = agentNetAllowsLegacy();
  const now = Date.now();

  if (isAgentNetActive()) {
    if (relay) {
      const secrets = readRelaySecrets(relay.relayId);
      const enrolled = secrets?.agentNet;
      if (enrolled && enrolled.certificate.expiresAt > now) {
        return {
          mode: 'agent-net',
          deviceName: reportedName,
          relayUrl: relay.baseUrl,
          certificate: enrolled.certificate,
          rootPublicKey: enrolled.rootPublicKey,
          signingPrivateKey: enrolled.signingPrivateKey,
          transportPrivateKey: enrolled.transportPrivateKey,
          ...(allowsLegacy && relay.credential && relay.ownerPublicKey && relay.signingSeed
            ? {
                fallbackWsUrl: wsUrl(),
                fallbackAuthorizationScheme: 'CindyRelay',
                fallbackAccessToken: relay.credential,
                fallbackRelayIdentity: {
                  relayId: relay.relayId,
                  deviceId: relay.deviceId,
                  ownerPublicKey: relay.ownerPublicKey,
                  signingSeed: relay.signingSeed,
                },
              }
            : {}),
        };
      }
    } else {
      const base = officialAgentNetBase();
      if (base) {
        const secrets = readRelaySecrets(officialAgentNetSlot(base));
        let enrolled = secrets?.agentNet;
        if (renewOfficial && enrolled && enrolled.certificate.expiresAt - now <= OFFICIAL_AGENT_NET_RENEWAL_MARGIN_MS) {
          try {
            await ensureOfficialAgentNetClient(reportedName);
            enrolled = readRelaySecrets(officialAgentNetSlot(base), { fresh: true })?.agentNet;
          } catch {
            return null;
          }
        }
        if (enrolled && enrolled.certificate.expiresAt > Date.now()) {
          if (enrolled.certificate.subject !== authManager.getCurrentUserId() ||
              enrolled.certificate.deviceId !== authManager.getDeviceId() ||
              !enrolled.certificate.networkId.startsWith('account:')) return null;
          const fallbackToken = allowsLegacy && !desktopOnly ? authManager.getAccessToken() : null;
          return {
            mode: 'agent-net',
            deviceName: reportedName,
            relayUrl: base,
            certificate: enrolled.certificate,
            rootPublicKey: enrolled.rootPublicKey,
            signingPrivateKey: enrolled.signingPrivateKey,
            transportPrivateKey: enrolled.transportPrivateKey,
            ...(fallbackToken
              ? {
                  fallbackWsUrl: officialWsUrl(),
                  fallbackAuthorizationScheme: 'Bearer',
                  fallbackAccessToken: fallbackToken,
                  fallbackExpiresAt: decodeJwtExpiresAtMs(fallbackToken),
                }
              : {}),
          };
        }
      }
    }
  }

  if (!allowsLegacy) return null;

  if (relay && relay.credential) {
    return {
      mode: 'self-hosted-relay',
      deviceName: reportedName,
      relayId: relay.relayId,
      baseUrl: relay.baseUrl,
      wsUrl: wsUrl(),
      deviceId: relay.deviceId,
      ownerPublicKey: relay.ownerPublicKey,
      credential: relay.credential,
      ...(relay.signingSeed ? { signingSeed: relay.signingSeed } : {}),
    };
  }

  if (desktopOnly) return null;
  const accessToken =
    authManager.getAccessToken() ??
    ((await authManager.refresh().catch(() => false)) ? authManager.getAccessToken() : null);
  if (!accessToken) return null;
  return {
    mode: 'delegated-relay',
    deviceName: reportedName,
    wsUrl: officialWsUrl(),
    accessToken,
    expiresAt: decodeJwtExpiresAtMs(accessToken),
  };
}

export async function syncDesktopEdgeConfigToDaemon(allowRenewal = false): Promise<void> {
  if (!mayConnect() || !delegatedToDaemon || !isRemoteDesktopDelegatedToDaemon() ||
      !authManager.getAuthState().isAuthenticated || isAppSessionBoundaryPending()) return;
  const renewOfficial = allowRenewal && daemonEdgeState?.issue !== 'device-removed';
  const owner = activeOwnerScopeKey();
  const selection = agentNetSelectionKey();
  const config = await buildDesktopRemoteDaemonEdgeConfig(renewOfficial);
  if (!mayConnect() || !delegatedToDaemon || !isRemoteDesktopDelegatedToDaemon() ||
      !authManager.getAuthState().isAuthenticated || isAppSessionBoundaryPending() ||
      owner !== activeOwnerScopeKey() || selection !== agentNetSelectionKey() ||
      (renewOfficial && daemonEdgeState?.issue === 'device-removed')) return;
  if (config || !agentNetAllowsLegacy()) syncEdgeConfigToRemoteDaemon(config);
}

function clearDaemonDisconnectedState(waitersReason?: string): void {
  daemonOutboundLinks.clear();
  openLinkInFlight.clear();
  transportTimeoutReopen.dispose();
  subscriptionReplayScheduler.teardown();
  controllerDisplayNameRefreshGeneration += 1;
  remoteControlConsent.reset();
  stopFilePeers();
  invalidatePluginOauth();
  presenceOnlineByDevice.clear();
  presenceAvailableByDevice.clear();
  presenceRemoteDesktopByDevice.clear();
  presenceNameByDevice.clear();
  resetControllerDisplayNameFreshness(controllerDisplayNameFreshness);
  resetControllerPresenceFreshness(controllerPresenceFreshness);
  remotePluginCallService.onTransportDisconnected();
  if (waitersReason) {
    settleDaemonEdgeOnlineWaiters(false, waitersReason);
  }
}

export function setDeviceLinkDelegatedToDaemon(delegated: boolean): void {
  if (!mayConnect()) return;
  if (delegatedToDaemon === delegated) {
    if (delegated) {
      bindDaemonInboundBridge();
      if (authManager.getAuthState().isAuthenticated) pluginDeviceSync.setActive(true);
      void syncDesktopEdgeConfigToDaemon();
    }
    return;
  }
  delegatedToDaemon = delegated;
  if (delegated) {
    void stopArbitrationAndTeardown().finally(() => {
      if (!delegatedToDaemon) return;
      bindDaemonInboundBridge();
      if (authManager.getAuthState().isAuthenticated) {
        pluginDeviceSync.setActive(true);
        void syncDesktopEdgeConfigToDaemon(true);
      }
    });
  } else {
    attachDaemonInboundBridge(null);
    clearDaemonDisconnectedState('Device Link delegation ended');
    daemonEdgeState = null;
    refreshRemoteStatus();
    broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, {
      status: getDeviceLinkStatus(),
      directDataDeviceIds: getDirectDataDeviceIds(),
    });
    if (client && arbiter && authManager.getAuthState().isAuthenticated) {
      syncWithAuthState(true);
    }
  }
}

export function updateRemoteDaemonEdgeState(edge: RemoteDaemonEdgeState | null): void {
  const wasConnected = daemonEdgeState?.connected === true;
  daemonEdgeState = edge;
  if (!delegatedToDaemon) return;
  if (edge === null) {
    attachDaemonInboundBridge(null);
    clearDaemonDisconnectedState('Remote daemon upstream detached');
  } else if (wasConnected && !edge.connected) {
    noteDaemonEdgeOffline();
    clearDaemonDisconnectedState();
  }
  if (edge?.connected && !wasConnected) expireProviderMetadataFreshness(undefined, getDirectDataDeviceIds());
  refreshRemoteStatus();
  broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, {
    status: getDeviceLinkStatus(),
    directDataDeviceIds: getDirectDataDeviceIds(),
  });
  if (edge?.connected && !wasConnected) {
    settleDaemonEdgeOnlineWaiters(true);
    onOnlineCallback?.();
    replayActiveSubscriptions('daemon-edge-online');
  }
}

export function initDeviceLinkService(options: DeviceLinkServiceOptions = {}): void {
  onOnlineCallback = options.onOnline;
  installAgentNetMediaRouting();
  const initialSettings = readDeviceLinkSettings();
  if (!client) {
    const stopWatching = watchKeepAwakePowerSource(() => {
      if (appliedKeepAwake) applyKeepAwakeSettings(readDeviceLinkSettings());
    });
    onQuit('keep-awake-power-monitor', stopWatching);
  }
  applyKeepAwakeSettings(initialSettings);
  appliedRemotePowerControlEnabled = initialSettings.remotePowerControlEnabled === true;
  setWolRemoteHandler({
    handle: (raw, controllerDeviceId, context) =>
      desktopWolService.handleRemoteRequest(raw, controllerDeviceId, context),
  });

  if (client) {
    log.warn('initDeviceLinkService called twice, ignoring');
    return;
  }

  const selfDeviceId = authManager.getDeviceId();
  const rememberedSelfName = initialSettings.lastKnownDeviceNames[selfDeviceId];
  if (rememberedSelfName) {
    seedControllerDisplayNamesFromCache(
      { [selfDeviceId]: rememberedSelfName },
      controllerDisplayNameFreshness,
      setControllerDisplayNameAndFollow,
    );
  }

  notificationActivity = sessionId => options.taskActivity?.getLocalTaskActivitySnapshots().find(row => row.sessionId === sessionId);
  notificationRequestIds = options.taskActivity?.getNotificationRequestIds?.bind(options.taskActivity);
  let dismissalUnsupportedScope: string | undefined;
  const dismissalPublisher = createTaskActivityPublisher(async signal => {
    if (activeSelfHostedRelay() || isAppSessionBoundaryPending()) return;
    const owner = authManager.getCurrentUserId();
    const token = authManager.getAccessToken();
    if (!owner || !token) return;
    const ids = mobileNotificationDismissalBatch();
    if (!ids.length) return;
    const generation = mobileNotifyGeneration;
    const scope = `${officialDeviceLinkApiBase()}:${owner}:${generation}`;
    if (dismissalUnsupportedScope === scope) return;
    try { await serverApiFetch('/api/device-link/notification-dismissals', {
      baseUrl: officialDeviceLinkApiBase(), token, body: { ids }, method: 'POST', signal,
      timeoutMs: 8_000, skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true,
      expectedErrors: [{ status: 403 }, { status: 404 }, { status: 405 }],
    });
    } catch (error) {
      if (!signal.aborted && error instanceof ServerApiError && [403, 404, 405].includes(error.statusCode)) dismissalUnsupportedScope = scope;
      throw error;
    }
    if (!signal.aborted && generation === mobileNotifyGeneration && owner === authManager.getCurrentUserId()) acknowledgeMobileNotificationDismissals(ids);
  });
  dismissalPublisher.setOnline(true);
  const stopDismissals = onMobileNotificationDismissalsChanged(dismissalPublisher.changed);
  onQuit('notification-dismissals', () => { stopDismissals(); dismissalPublisher.dispose(); });
  onQuit('device-link-traffic', () => flushLinkTraffic(), 'post-async');
  const deviceNameReady = initializeDeviceName();
  const deviceModelReady = warmDeviceModelLabel();
  let activityEndpointUnsupportedScope: string | null = null;
  let activityRejectedAuthToken: string | null = null;
  let lastActivityUpload: { key: string; at: number } | undefined;
  const noticeAccount = () => {
    const user = authManager.getCurrentUserId();
    return user ? JSON.stringify([authManager.getActiveAuthRealm(), user]) : null;
  };
  const canNotifyStartupTask = (task: StartupInterruptedActivity['tasks'][number]) => readDeviceLinkSettings().remoteControlEnabled
    && options.isDesktopFocused?.() !== true && !isSessionNotificationsMutedSync(task.sessionId)
    && getControllersForTopic(`session:${task.sessionId}`).length === 0;
  let startupNotice: ReturnType<typeof createStartupInterruptedNotice> | undefined;
  const startupReader: ReturnType<typeof createStartupInterruptedActivityReader> | undefined =
    options.readStartupInterruptedActivity && createStartupInterruptedActivityReader(
      () => {
        const db = getCurrentDbClientSnapshot();
        return db && !isAppSessionBoundaryPending() ? JSON.stringify([activeOwnerScopeKey(), db.clientEpoch]) : null;
      },
      options.readStartupInterruptedActivity,
      activity => {
        const account = noticeAccount();
        if (!account || client?.getStatus() !== 'online') return;
        const enabled = readDeviceLinkSettings().remoteControlEnabled;
        if (activity.unresolved !== null) {
          options.taskActivity?.setStartupInterruptedTasks?.(enabled ? activity.tasks : [], enabled ? activity.awaitingAnswer : []);
        }
        try {
          startupNotice?.update(activity, canNotifyStartupTask, account);
        } catch {
          log.warn('Startup interruption notification could not be processed');
        }
      },
    );
  if (startupReader) startupNotice = createStartupInterruptedNotice((id, tasks) => {
    const target = tasks[0];
    const deviceId = getSelfDeviceId();
    const recipientId = authManager.getCurrentUserId();
    if (!target || !deviceId || !recipientId) return;
    const payload = buildSessionNotifyPayload({
      sessionId: target.sessionId, selfDeviceId: deviceId, kind: 'needs-reply',
      title: tasks.length === 1 && target.title.trim() ? target.title : t('chat.interruptedResumeDialog.title'),
      fallbackBody: tCount('chat.interruptedResumeDialog.continueFailed', tasks.length),
    });
    if (client) sendNotifyToPhones(client, { ...payload, notificationId: id, collapseId: id, recipientId });
  }, async (account, finish) => {
    if (account !== noticeAccount() || client?.getStatus() !== 'online') return;
    const db = getCurrentDbClientSnapshot();
    const activity = await startupReader.refresh(true);
    if (activity && db === getCurrentDbClientSnapshot() && account === noticeAccount() && client?.getStatus() === 'online') finish(activity, canNotifyStartupTask);
  });
  const taskActivityPublisher = createTaskActivityPublisher(async signal => {
    if (activeSelfHostedRelay() || isAppSessionBoundaryPending()) return;
    const island = options.taskActivity;
    const userId = authManager.getCurrentUserId();
    const token = authManager.getAccessToken();
    if (!island || !token || !userId) return;
    const baseUrl = officialDeviceLinkApiBase();
    const scope = `${baseUrl}:${userId}:${authManager.getDeviceId() ?? ''}`;
    startupNotice?.online(noticeAccount());
    void startupReader?.refresh().catch(() => undefined);
    if (signal.aborted || userId !== authManager.getCurrentUserId() || isAppSessionBoundaryPending()
      || activityEndpointUnsupportedScope === scope || activityRejectedAuthToken === token) return;
    const remoteControlEnabled = readDeviceLinkSettings().remoteControlEnabled;
    const cached = remoteControlEnabled ? startupReader?.cached() : undefined;
    const restored = remoteControlEnabled ? island.restoredAwaitingQuestionTasks?.() ?? [] : [];
    const startup = restored.length ? { ...cached, awaitingAnswer: [...cached?.awaitingAnswer ?? [], ...restored] } : cached;
    const body = projectHostTaskActivity(remoteControlEnabled ? island.getPhoneTaskOverview() : [], {
      interrupted: startup?.tasks, awaitingAnswer: startup?.awaitingAnswer,
    });
    const key = JSON.stringify([baseUrl, userId, body]);
    if (lastActivityUpload?.key === key && Date.now() - lastActivityUpload.at < 55_000) return;
    try {
      await serverApiFetch('/api/device-link/task-activity', { baseUrl, token, body, method: 'PUT', signal,
        timeoutMs: 8_000, skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true,
        expectedErrors: [{ status: 403 }, { status: 404 }, { status: 405 }] });
      if (!signal.aborted) {
        activityRejectedAuthToken = null;
        lastActivityUpload = { key, at: Date.now() };
      }
    } catch (error) {
      if (!signal.aborted && error instanceof ServerApiError) {
        if ([403, 404, 405].includes(error.statusCode)) activityEndpointUnsupportedScope = scope;
        else if (error.statusCode === 401) activityRejectedAuthToken = token;
      }
    }
  }, () => lastActivityUpload?.at);
  const unsubscribeTaskActivity = options.taskActivity?.subscribeTaskOverview(taskActivityPublisher.changed);
  taskActivityShareChanged = taskActivityPublisher.changed;
  const stopDbActivity = startupReader && onCurrentDbClientInstalled(taskActivityPublisher.changed);
  onQuit('task-activity-push', () => {
    taskActivityShareChanged = null;
    startupReader?.invalidate();
    stopDbActivity?.();
    unsubscribeTaskActivity?.();
    taskActivityPublisher.dispose();
    startupNotice?.dispose();
  });
  remoteCredentialHost.currentIdentity = () => authManager.getSignedInAccountDevice();
  const accountToken = async (): Promise<string | null> => {
    const token = authManager.getAccessToken();
    if (token) return token;
    const ok = await authManager.refresh().catch(() => false);
    return ok ? authManager.getAccessToken() : null;
  };
  const hello = (busy: boolean): HelloPayload => {
    const settings = readDeviceLinkSettings();
    return {
      capabilities: [
        SHARED_TASK_CAPABILITY,
        SHARED_TASK_EXTENDED_GUESTS_CAPABILITY,
        PROVIDER_SHARE_RELAY_CAPABILITY,
        DEVICE_SHARE_RELAY_CAPABILITY,
        PROVIDER_SHARE_AVAILABILITY_CAPABILITY,
        'provider-share-reshare-availability-v1',
      ],
      deviceName: normalizeAgentNetReportedName(deviceName(), 'Cindy'),
      platform: process.platform,
      app: 'cindy',
      appVersion: app.getVersion(),
      remoteControlEnabled: settings.remoteControlEnabled,
      remoteDesktopEnabled: settings.remoteDesktopEnabled,
      deviceInfo: buildDeviceInfo(systemVersion()),
      busy,
    };
  };
  const connectionOptions: Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'> = {
    transferCodec: desktopTransferCodec,
    getHello: () => hello(helloBusy()),
    createWebSocket: (url, headers) =>
      openLinkWebSocket('device-link', url, {
        headers,
        lookup: relayDnsLookup,
      } as WebSocket.ClientOptions),
    logger: {
      debug: (...args) => log.debug(...args),
      info: (...args) => log.info(...args),
      warn: (...args) => log.warn(...args),
      error: (...args) => log.error(...args),
    },
    timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 },
    peerResetReadRetry: true,
    peerFailurePolicy: 'isolate-outbound',
    invokeMetrics: desktopInvokeTransferMetrics,
  };
  const legacyConnectionOptions: DeviceLinkClientOptions = {
    ...connectionOptions,
    transportAllowed: agentNetAllowsLegacy,
    directRuntime: desktopDirectRuntime,
    transportCapabilities: agentNetTransportCapabilities,
    transportAttestation: agentNetTransportAttestation,
    verifyTransportAttestation: verifyAgentNetTransportAttestation,
    isPeerBusy: hasRemoteInvokeWorkForPeer,
    retainDirectPathsOnRelayLoss: true,
    getWsUrl: wsUrl,
    authorizationScheme: () => (activeSelfHostedRelay() ? 'CindyRelay' : 'Bearer'),
    frameAuth: currentRelayFrameAuth,
    getToken: async () => {
      await Promise.all([
        deviceNameReady,
        Promise.race([deviceModelReady, new Promise<void>((resolve) => setTimeout(resolve, 500))]),
      ]);
      const relay = activeSelfHostedRelay();
      if (relay) return authManager.getAuthState().isAuthenticated && relay.credential ? relay.credential : null;
      return accountToken();
    },
  };
  const routedClient = new RoutedDeviceLinkClient({
    ...legacyConnectionOptions,
    transportAllowed: () => primaryUsesEncryptedTransport || agentNetAllowsLegacy(),
    directRuntimeEnabled: () => !primaryUsesEncryptedTransport && agentNetAllowsLegacy(),
    reliablePeerTransport: () => primaryUsesEncryptedTransport,
    frameAuth: () => primaryUsesEncryptedTransport ? null : currentRelayFrameAuth(),
    verifyTransportAttestation: (peer, requestId, proof) => primaryUsesEncryptedTransport
      || verifyAgentNetTransportAttestation(peer, requestId, proof),
    getToken: async () => {
      if (isAgentNetActive() || agentNetRequiresEncryption()) {
        await Promise.all([
          deviceNameReady,
          Promise.race([deviceModelReady, new Promise<void>((resolve) => setTimeout(resolve, 500))]),
        ]);
        return 'agent-net-local-node';
      }
      return legacyConnectionOptions.getToken();
    },
    createWebSocket: async (url, headers) => {
      const attempt = ++primaryTransportAttempt;
      primaryUsesEncryptedTransport = false;
      return createAgentNetOrLegacySocket(
        () => connectionOptions.createWebSocket(url, headers),
        (encrypted) => { if (attempt === primaryTransportAttempt) { primaryUsesEncryptedTransport = encrypted; syncAgentNetRelayIssue(); } },
        {
          onReplaced: (readDirectory) => identityConflictMonitor?.noteReplaced(readDirectory),
          cooldownActive: () => identityConflictMonitor?.current() != null,
        },
      );
    },
  }, {
    active: () => (activeSelfHostedRelay() !== null || isAgentNetActive()) && agentNetAllowsLegacy(),
    useLegacyConnection: () => activeSelfHostedRelay() === null && isAgentNetActive(),
    options: {
      ...connectionOptions,
      transportAllowed: agentNetAllowsLegacy,
      getHello: () => hello(currentBusy()),
      getWsUrl: officialWsUrl,
      getToken: async () => {
        await Promise.all([
          deviceNameReady,
          Promise.race([deviceModelReady, new Promise<void>((resolve) => setTimeout(resolve, 500))]),
        ]);
        return accountToken();
      },
    },
  }, {
    active: () => isAgentNetActive() && agentNetAllowsLegacy(),
    useForPeer: agentNetShouldUseLegacyPeer,
    probeForPeer: agentNetShouldProbeLegacyPeer,
    primaryCapability: 'agent-net-node-v2',
    prefersPrimary: agentNetPrefersPrimary,
    openOnPrimary: (peer: string, payload: unknown, timeoutMs: number | undefined,
      primary: () => Promise<LinkAcceptPayload>, options?: { preSend?: () => void }): Promise<LinkAcceptPayload> =>
      sessionLinks.openAttested(peer, payload, timeoutMs, primary, options),
    options: legacyConnectionOptions,
  });
  const sessionLinks = new AgentNetSessionLinks({
    session: agentNetSession,
    connectionEpoch: (deviceId): number => (client ?? routedClient).connectionFor(deviceId).getConnectionEpoch(),
    connect: connectAgentNetSessionPeer,
    agentNetPeer: agentNetPeerState,
    selfDeviceId: () => routedClient.getSelfDeviceId(),
    transferCodec: desktopTransferCodec,
    path: (deviceId) => agentNetPeerRoute(deviceId).path,
    rttMs: (deviceId) => agentNetPeerRoute(deviceId).rttMs,
    onRelayStall: agentNetRelayStalled,
    onDirectStall: agentNetDirectStalled,
    connectedAt: agentNetPeerConnectedAt,
    onSessionClosed: (deviceId) => {
      noteSharedTaskHostSession(deviceId);
      stopFilePeerStreams(deviceId);
      linkedShareUpgrade?.noteSocketClosed(deviceId);
      if (!linkTornDown && parseProviderSharePeer(deviceId)?.role === 'host'
        && linkedProviderShareSessionSocket(deviceId) != null && !sessionLinks.ownsOutbound(deviceId)) {
        linkedShareUpgrade?.noteSocketReady(deviceId);
      }
    },
    invokeEpoch: remoteInvokeEpoch,
    reopenLink: (deviceId) => {
      if (!hasOutboundControlIntent(deviceId) || readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) return;
      log.info(`re-opening control link for ${shortDeviceRef(deviceId)} on its new Agent-Net session`);
      transportTimeoutReopen.trigger(deviceId);
    },
    onReturnTraffic: (line) => returnTrafficLog.info(line),
    log,
  });
  const noteSharedTaskHostSession = createSharedTaskHostSessionNotifier({
    isAvailable: (peer) => sessionLinks.available(peer),
    isStopped: () => linkTornDown,
    notify: (state) => broadcast(DEVICE_LINK_PUSH.SHARED_TASK_HOST_SESSION, state),
  });
  useAgentNetSessions({ laneFor: agentNetSessionLane, handlers: (deviceId) => {
    const handlers = sessionLinks.handlers(deviceId);
    noteSharedTaskHostSession(deviceId);
    queueMicrotask(() => {
      if (!linkTornDown && agentNetSession(deviceId)) {
        notifyRemoteInputPeerReady?.(deviceId);
        if (parseProviderSharePeer(deviceId)?.role === 'host' && !sessionLinks.ownsOutbound(deviceId)) {
          linkedShareUpgrade?.noteSocketReady(deviceId);
        }
      }
    });
    return handlers;
  } });
  setFilePeerStreamTransport(
    filePeerSessionStream(routedClient, sessionLinks),
    (peer) => agentNetPeerRoute(peer).path,
    (peer) => agentNetPeerRoute(peer).rttMs,
  );
  setLinkedShareControlTransport((peer) => parseProviderSharePeer(peer)?.role === 'host'
    ? outboundOnSession(routedClient, sessionLinks, peer) : sessionLinks.ownsInbound(peer));
  setAgentNetPendingScopedSocket({
    isConnecting: isLinkedProviderShareConnecting,
    wait: waitLinkedProviderShareSocket,
  });
  linkedShareUpgrade?.dispose();
  linkedShareUpgrade = createLinkedShareUpgradeController({
    isEligiblePeer: (peer) => !linkTornDown
      && !isAppSessionBoundaryPending()
      && arbiter?.isOwner() === true
      && parseProviderSharePeer(peer)?.role === 'host'
      && !revokedByRemote.has(peer)
      && !readDeviceLinkSettings().disabledControlDeviceIds.includes(peer)
      && linkedProviderShareSessionSocket(peer) != null,
    isOnSession: (peer) => sessionLinks.ownsOutbound(peer),
    isSessionAvailable: (peer) => sessionLinks.available(peer),
    hasOldDeviceLink: (peer) => routedClient.isLinkReady(peer) || routedClient.needsLinkRecovery(peer),
    isOldDeviceLinkDrained: (peer) => !pendingShareSwitches.has(peer)
      && routedClient.getReliableSendQueueDepth(peer) === 0 && !routedClient.hasPendingRequestsTo(peer),
    getCloseEpoch: (peer) => openLinkCloseEpochs.get(peer) ?? 0,
    prepareSession: (peer) => sessionLinks.prepareSession(peer),
    openLink: (peer) => openRemoteLink(peer, { observed: false }).then(() => undefined),
    log,
  });
  offLinkedShareSocketState?.();
  offLinkedShareSocketState = onLinkedProviderShareSocketState((event) => {
    const matchingPeers = new Set<string>([event.hostPeer]);
    for (const snap of routedClient.getPeerLinkSnapshots()) {
      const parsed = parseProviderSharePeer(snap.deviceId);
      if (parsed?.role === 'host' && parsed.shareId === event.shareId) matchingPeers.add(snap.deviceId);
    }
    for (const peer of matchingPeers) {
      if (event.kind === 'ready') linkedShareUpgrade?.noteSocketReady(peer);
      else linkedShareUpgrade?.noteSocketClosed(peer);
    }
  });
  routedClient.onPeerSendProgress((peer) => {
    linkedShareUpgrade?.notePeerDrained(peer);
  });
  routedClient.onPeerAckAdvanced((peer) => responsivenessTracker?.notePeerSendProgress(peer));
  routedClient.onPeerStreamAccepted((peer) => {
    if (parseProviderSharePeer(peer)?.role === 'host' && !sessionLinks.ownsOutbound(peer)
      && linkedProviderShareSessionSocket(peer) != null) {
      linkedShareUpgrade?.noteSocketReady(peer);
    }
  });
  routedClient.onPresenceChanged((snap) => {
    if (snap.online && parseProviderSharePeer(snap.deviceId)?.role === 'host'
      && !sessionLinks.ownsOutbound(snap.deviceId)
      && linkedProviderShareSessionSocket(snap.deviceId) != null) {
      linkedShareUpgrade?.noteSocketReady(snap.deviceId);
    }
  });
  canUpgradeLinkedShareBackgroundLink = (peer: string): boolean =>
    linkedShareUpgrade?.canUpgradeOnBackgroundInvoke(peer) ?? false;
  identityConflictMonitor = createDeviceIdentityConflictMonitor({
    selfDeviceId: () => authManager.getDeviceId(),
    localDeviceNames: localDeviceNameCandidates,
    readDirectory: async () => {
      const scope = activeOwnerScopeKey();
      const selection = agentNetSelectionKey();
      const opts = { timeoutMs: 10_000, skipAutoRefresh: true, skipSessionInvalidation: true };
      const result = activeSelfHostedRelay()
        ? await deviceLinkApiFetch<DeviceDirectoryResponse>('/api/device-link/devices', opts)
        : await officialDeviceListFetch<DeviceDirectoryResponse>(opts);
      if (scope !== activeOwnerScopeKey() || selection !== agentNetSelectionKey()
        || isAppSessionBoundaryPending() || result.partial) return [];
      return (result.devices ?? []).filter((device) => device.online);
    },
    onChange: (conflict) => {
      routedClient.setDuplicateIdentityCooldown(conflict !== null);
      setAgentNetDuplicateIdentityCooldown(conflict !== null);
      broadcast(DEVICE_LINK_PUSH.IDENTITY_CONFLICT, { conflict: identityConflictView(conflict) });
    },
    log,
  });
  routedClient.onReplaced((_event, onOfficialCrossAccount) => {
    if (!onOfficialCrossAccount || !activeSelfHostedRelay()) identityConflictMonitor?.noteReplaced();
  });
  compatibilityConnection = () => routedClient.legacyConnection();
  client = routeSessionPeers(routedClient, sessionLinks, log, {
    legacyForHandoff: compatibilityConnection,
    isHandoffBlocked: (peer) => pendingShareSwitches.has(peer),
    onSessionHandoff: (peer) => {
      linkedShareUpgrade?.noteUpgraded(peer);
      if (isProviderSharePeer(peer) && !linkTornDown && snapshotSubscriptions(peer).length > 0) {
        replayActiveSubscriptions(`agent-net-handoff:${shortDeviceRef(peer)}`, peer);
      }
    },
  });
  readPeerBusinessReceivedAgoMs = (deviceId: string): number | null => {
    const candidates = [
      sessionLinks.getPeerLinkSnapshots().find((row) => row.deviceId === deviceId)?.receivedAgoMs ?? null,
      routedClient.connectionFor(deviceId).getPeerLinkSnapshots().find((row) => row.deviceId === deviceId)?.receivedAgoMs ?? null,
    ].filter((value): value is number => value !== null);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  };
  const primaryFacade = client;

  responsivenessTracker = createResponsivenessTracker({
    confirmRelayForTimeout: (deviceId) => client?.connectionFor(deviceId).confirmRelayForPeerTimeout() ?? false,
    isPeerDeliveringTraffic: (deviceId, elapsedMs) => {
      if (linkTornDown || isAppSessionBoundaryPending()) return false;
      const ago = readPeerBusinessReceivedAgoMs?.(deviceId) ?? null;
      return ago !== null && ago <= PEER_BUSINESS_ACTIVE_WINDOW_MS && (elapsedMs <= 0 || ago < elapsedMs);
    },
    canUpgradeLink: (deviceId) =>
      sessionLinks.available(deviceId) && !sessionLinks.ownsOutbound(deviceId),
    probeInvoke: async (deviceId, channel, args) => {
      if (isDelegatedToLiveDaemon()) {
        const scope = activeOwnerScopeKey();
        const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
        const assertCurrent = (): void => {
          if (revokedByRemote.has(deviceId)) {
            throw new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device');
          }
          if (!isDelegatedToLiveDaemon() || activeOwnerScopeKey() !== scope
            || isAppSessionBoundaryPending() || (openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
            throw new DeviceLinkError('NOT_CONNECTED', 'responsiveness probe superseded');
          }
          assertRemoteControlTargetEnabled(deviceId);
        };
        await ensureInvokeLinkReady(
          () => !daemonOutboundLinks.has(deviceId),
          () => openRemoteLink(deviceId, { observed: false }),
          assertCurrent,
        );
        assertCurrent();
        return invokeOutboundViaRemoteDaemon(
          deviceId,
          { channel, args },
          resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
          getActiveRemoteDaemonBridge()?.supportsOutboundPreSendCheck ? { preSend: assertCurrent } : undefined,
        );
      }
      if (!client)
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
      const probeClient = client;
      const scope = activeOwnerScopeKey();
      const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
      const assertCurrent = (): void => {
        if (revokedByRemote.has(deviceId)) {
          throw new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device');
        }
        if (client !== probeClient || linkTornDown || activeOwnerScopeKey() !== scope
          || isAppSessionBoundaryPending() || (openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch
          || !arbiter?.isOwner()) {
          throw new DeviceLinkError('NOT_CONNECTED', 'responsiveness probe superseded');
        }
        assertRemoteControlTargetEnabled(deviceId);
      };
      if (parseSharedTaskPeer(deviceId)) {
        return probeSharedTaskHost(deviceId, {
          isCurrent: () => { assertCurrent(); return true; },
          get: (sharedTaskId) => sharedTaskApi.get(sharedTaskId),
          openLink: () => probeClient.isLinkReady(deviceId) ? Promise.resolve() : openRemoteLink(deviceId, { observed: false }),
          invoke: (probeChannel, probeArgs) => probeClient.invoke(deviceId, { channel: probeChannel, args: probeArgs }, undefined, { preSend: assertCurrent }),
        });
      }
      await ensureInvokeLinkReady(
        () => probeClient.needsLinkRecovery(deviceId)
          || (isProviderSharePeer(deviceId) && !probeClient.isLinkReady(deviceId)),
        () => openRemoteLink(deviceId, { observed: false }),
        assertCurrent,
      );
      return probeClient.invoke(deviceId, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
        { preSend: assertCurrent, noResultCache: true });
    },
    onUnresponsiveChanged: (deviceId, unresponsive, recovered) => {
      broadcast(DEVICE_LINK_PUSH.RESPONSIVENESS_CHANGED, { deviceId, unresponsive, recovered });
      if (
        recovered &&
        !isOutboundLinkTornDown() &&
        (isDelegatedToLiveDaemon()
          ? daemonEdgeState?.connected === true
          : client?.connectionFor(deviceId).getStatus() === 'online')
      ) {
        replayActiveSubscriptions(`responsiveness-recovered:${shortDeviceRef(deviceId)}`, deviceId);
      }
    },
    isProbeEligible: (deviceId) =>
      isDeviceResponsivenessProbeEligible({
        relayOnline: isDelegatedToLiveDaemon()
          ? daemonEdgeState?.connected === true
          : client?.connectionFor(deviceId).getStatus() === 'online' || client?.hasOfflineDirectPath(deviceId) === true,
        ownsRelay: isDelegatedToLiveDaemon() || arbiter?.isOwner() === true,
        presenceAvailable: parseProviderSharePeer(deviceId)?.role === 'host'
          ? isProviderShareHostProbeEligible(deviceId, {
            findActiveShare: (shareId) => findReceivedShareForExecution(logicalPoolShare(shareId), { existingLease: true }),
            hasActiveDirectTarget: (target) => providerShareDirectTargetActive(target),
          })
          : client?.hasOfflineDirectPath(deviceId)
            ? true : presenceAvailableByDevice.get(deviceId),
        revoked: revokedByRemote.has(deviceId),
        locallyDisabled: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
      }),
    recoverLink: (deviceId) => {
      if (revokedByRemote.has(deviceId)) {
        return Promise.reject(
          new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device'),
        );
      }
      return openRemoteLink(deviceId, { observed: false });
    },
    log: {
      info: (...args) => log.info(...args),
      warn: (...args) => log.warn(...args),
      debug: (...args) => log.debug(...args),
    },
  });
  if (responsivenessProbeTimer) clearInterval(responsivenessProbeTimer);
  responsivenessProbeTimer = setInterval(() => {
    markMainLoopOperation('timer:device-link-probe');
    responsivenessTracker?.probeTick();
  }, RESPONSIVENESS_PROBE_TICK_MS);
  responsivenessProbeTimer.unref();

  client.onPeerRouteStateChanged((change) => {
    if (change.state === 'offline') {
      const connection = client?.connectionFor(change.deviceId);
      if (!connection || change.connectionEpoch !== connection.getConnectionEpoch()
        || change.linkGeneration < connection.getPeerLinkGeneration(change.deviceId)) return;
      presenceOnlineByDevice.set(change.deviceId, false);
      presenceAvailableByDevice.set(change.deviceId, false);
      invalidatePluginOauth(change.deviceId);
      handleControllerOffline(change.deviceId, change);
      remoteControlConsent.peerGone(change.deviceId);
      remotePluginCallService.onPeerOffline(change.deviceId);
      refreshRemoteStatus();
      broadcast(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: change.deviceId, offline: true });
    }
  });
  peerLinksPush.attach(client);
  directDataPeers.clear();
  const dataPathClient = client;
  client.onPeerPathChanged(({ deviceId, path, reason, superseded }) => {
    if (client !== dataPathClient) return;
    if (path === 'direct') directDataPeers.add(deviceId); else directDataPeers.delete(deviceId);
    if (
      path !== 'direct'
      && reason !== 'replaced'
      && !superseded
      && !isScopedPeer(deviceId)
      && client.connectionFor(deviceId).getStatus() !== 'online'
      && !hasOfflineDirectPath(deviceId)
    ) {
      presenceOnlineByDevice.delete(deviceId);
      presenceAvailableByDevice.delete(deviceId);
      presenceRemoteDesktopByDevice.delete(deviceId);
      remotePluginCallService.onPeerOffline(deviceId);
    }
    if (path === 'direct' && getDeviceLinkStatus() !== 'online') expireProviderMetadataFreshness(deviceId);
    broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, { status: getDeviceLinkStatus(), directDataDeviceIds: getDirectDataDeviceIds(), dataPathChangedDeviceId: deviceId });
  });
  client.onPeerTransportReset(({ deviceId }) => {
    invalidatePluginOauth(deviceId);
    if (hasOutboundControlIntent(deviceId)) {
      transportTimeoutReopen.trigger(deviceId);
      return;
    }
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId });
  });

  client.onStatusChange((status) => {
    lastActivityUpload = undefined;
    taskActivityPublisher.setOnline(status === 'online');
    if (status === 'online') startupNotice?.online(noticeAccount());
    else startupReader?.invalidate();
    if (status !== 'online') {
      const keepPeer = status !== 'stopped'
        ? (id: string) => {
            const carrier = client?.connectionFor(id);
            return (carrier !== undefined && carrier !== client && (carrier.getStatus() === 'online' || carrier.hasOfflineDirectPath(id)))
              || hasOfflineDirectPath(id);
          }
        : undefined;
      remoteControlConsent.reset();
      stopFilePeers();
      invalidatePluginOauth();
      deactivateAllControllers('relay-disconnected', 'all', id => client?.connectionFor(id) !== client || hasOfflineDirectPath(id));
      controllerDisplayNameRefreshGeneration += 1;
      transportTimeoutReopen.disposeWhere(deviceId => client?.connectionFor(deviceId) === client);
      for (const id of presenceOnlineByDevice.keys()) if (!keepPeer?.(id)) presenceOnlineByDevice.delete(id);
      for (const id of presenceAvailableByDevice.keys()) if (!keepPeer?.(id)) presenceAvailableByDevice.delete(id);
      for (const id of presenceRemoteDesktopByDevice.keys()) if (!keepPeer?.(id)) presenceRemoteDesktopByDevice.delete(id);
      remotePluginCallService.onTransportDisconnected(keepPeer);
      resetControllerDisplayNameFreshness(controllerDisplayNameFreshness);
      resetControllerPresenceFreshness(controllerPresenceFreshness);
      clearControllerPlatformsExcept(keepPeer ?? (id => client?.connectionFor(id) !== client || hasOfflineDirectPath(id)));
      presenceNameByDevice.clear();
    }
    if (status === 'online') expireProviderMetadataFreshness(undefined, getDirectDataDeviceIds());
    refreshRemoteStatus();
    broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, { status, directDataDeviceIds: getDirectDataDeviceIds() });
    if (status === 'online') {
      markStartupMilestone('device-link-online');
      seedControllerDisplayNamesFromLastKnown();
      const displayNameGeneration = ++controllerDisplayNameRefreshGeneration;
      void refreshControllerDisplayNamesFromDirectory(displayNameGeneration);
      flushMakerEventBatchesOnReconnect();
      replayActiveSubscriptions('ws-online');
      flushRemoteInvokeResultOutboxOnReconnect();
      options.onOnline?.();
      emitConnectivitySignal({ kind: 'relay-online' });
    }
  });
  routedClient.onScopedConnectionStatus((connection, status) => {
    if (connection === routedClient || connection === client) return;
    const carriedBy = (id: string) => routedClient.connectionFor(id) === connection;
    const sameAccountCarriedBy = (id: string) => !isScopedPeer(id) && client?.connectionFor(id) === connection;
    const connectionHasOfflineDirectPath = (id: string) =>
      !isAppSessionBoundaryPending() && connection.hasOfflineDirectPath(id);
    if (status !== 'online') {
      for (const id of presenceOnlineByDevice.keys()) {
        if ((isScopedPeer(id) && carriedBy(id) && !hasOfflineDirectPath(id))
          || (sameAccountCarriedBy(id) && !connectionHasOfflineDirectPath(id))) {
          presenceOnlineByDevice.delete(id);
        }
      }
      for (const id of presenceAvailableByDevice.keys()) {
        if ((isScopedPeer(id) && carriedBy(id) && !hasOfflineDirectPath(id))
          || (sameAccountCarriedBy(id) && !connectionHasOfflineDirectPath(id))) {
          presenceAvailableByDevice.delete(id);
        }
      }
      for (const id of presenceRemoteDesktopByDevice.keys()) {
        if (sameAccountCarriedBy(id) && !connectionHasOfflineDirectPath(id)) {
          presenceRemoteDesktopByDevice.delete(id);
        }
      }
      const keepSameAccountPeer = (id: string) => !sameAccountCarriedBy(id) || connectionHasOfflineDirectPath(id);
      clearControllerPlatformsExcept(keepSameAccountPeer);
      remotePluginCallService.onTransportDisconnected(keepSameAccountPeer);
      deactivateAllControllers('cross-account-relay-disconnected', 'cross-account', id => !carriedBy(id) || hasOfflineDirectPath(id));
      transportTimeoutReopen.disposeWhere(id => carriedBy(id));
      return;
    }
    flushMakerEventBatchesOnReconnect();
    for (const { deviceId } of snapshotSubscriptions()) {
      if (isScopedPeer(deviceId) && carriedBy(deviceId)) replayActiveSubscriptions('cross-account-online', deviceId);
    }
    flushRemoteInvokeResultOutboxOnReconnect();
  });
  client.onSeparateCrossAccountIssue((issue) => {
    if (issue) log.warn(`cross-account connection issue: ${issue.kind}`);
    if (issue?.kind === 'auth-failed') recoverFromRelayAuthFailure(true);
  });
  client.onConnectionIssue((issue) => {
    if (issue) {
      log.warn(
        `device-link connection issue: ${issue.kind}${issue.detail ? ` (${issue.detail})` : ''}`,
      );
    }
    broadcast(DEVICE_LINK_PUSH.CONNECTION_ISSUE, { issue: connectionIssueForRenderer(issue ?? agentNetRelayIssue) });
    if (issue?.kind === 'auth-failed') recoverFromRelayAuthFailure();
    if (issue?.kind === 'device-removed' && primaryUsesEncryptedTransport && noteAgentNetIdentityRefused('relay closed 4410')) {
      if (!activeSelfHostedRelay()) noteOfficialAgentNetRemoved();
      setTimeout(() => restartDeviceLinkForRelayChange(), 0);
    }
  });
  client.onReliableFrameBeforeLink((deviceId) => {
    if (!hasOutboundControlIntent(deviceId)) return false;
    if (readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) return false;
    log.info(
      `re-opening control link for ${shortDeviceRef(deviceId)} after before-link reliable frame`,
    );
    transportTimeoutReopen.trigger(deviceId);
    return true;
  });
  const handlePresenceEvent = (received: PresenceSnapshot): void => {
    const snap = { ...received, app: received.app ?? getControllerApp(received.deviceId) };
    markControllerPresenceFresh(controllerPresenceFreshness, snap.deviceId);
    const wasControlDisabled = presenceControlDisabledByDevice.has(snap.deviceId);
    if (snap.online === true && snap.remoteControlEnabled === false) {
      presenceControlDisabledByDevice.add(snap.deviceId);
      retireControlOffRetention(snap.deviceId);
      peerRestartTracker.noteTerminallyClosed(snap.deviceId);
      remotePluginCallService.onPeerControlDisabled(snap.deviceId);
    } else if (snap.online === true && snap.remoteControlEnabled === true) {
      presenceControlDisabledByDevice.delete(snap.deviceId);
    }
    if (!isScopedPeer(snap.deviceId)) {
      desktopWolService.handlePeerPresenceChange(snap);
    }
    const wasAvailable = presenceAvailableByDevice.get(snap.deviceId);
    const { directOnline, online, available } = resolveControllerPresence(
      snap, hasOfflineDirectPath(snap.deviceId), wasAvailable,
    );
    const wasOnline = presenceOnlineByDevice.get(snap.deviceId);
    presenceAvailableByDevice.set(snap.deviceId, available);
    presenceOnlineByDevice.set(snap.deviceId, online);
    if (online && available && typeof snap.remoteDesktopEnabled === 'boolean') {
      presenceRemoteDesktopByDevice.set(snap.deviceId, snap.remoteDesktopEnabled);
    } else if (!online || !available) {
      presenceRemoteDesktopByDevice.delete(snap.deviceId);
    }
    if (!available && wasAvailable !== false) responsivenessTracker?.clearDevice(snap.deviceId);
    setControllerPlatform(snap.deviceId, snap.platform, snap.app);
    noteControllerDisplayName(snap.deviceId, snap.deviceName,
      Object.prototype.hasOwnProperty.call(snap, 'selfName') ? { selfName: snap.selfName } : {});
    presenceNameByDevice.set(snap.deviceId, snap.selfName || snap.deviceName);
    refreshRemoteStatus();
    broadcast(DEVICE_LINK_PUSH.PRESENCE_CHANGED, directOnline ? { ...snap, online: true, remoteControlEnabled: available } : snap);
    if (!online) {
      handleControllerOffline(snap.deviceId);
      remoteControlConsent.peerGone(snap.deviceId);
      remotePluginCallService.onPeerOffline(snap.deviceId);
    }
    if (available && wasAvailable !== true) {
      peerRestartTracker.noteRecovered(snap.deviceId);
      replayActiveSubscriptions(`presence-online:${shortDeviceRef(snap.deviceId)}`, snap.deviceId);
      emitConnectivitySignal({ kind: 'peer-online', deviceId: snap.deviceId });
    }
    if (
      (wasOnline !== true || wasControlDisabled) &&
      snap.remoteControlEnabled !== false &&
      shouldExchangeDictionaryWith({
        online: snap.online,
        platform: snap.platform,
        app: snap.app,
        revoked: isDeviceRevoked(snap.deviceId),
      })
    ) {
      if (wasOnline !== true) handleDesktopPeerOnline(snap.deviceId);
      remotePluginCallService.onPeerOnline(snap.deviceId);
    }
    if (
      wasOnline !== true &&
      snap.online &&
      isCindyApp(snap.app) &&
      isMobilePlatform(snap.platform) &&
      !isDeviceRevoked(snap.deviceId)
    ) {
      handleMobilePeerOnline(snap.deviceId);
    }
    if (wasOnline !== true && snap.online && isDesktopPlatform(snap.platform) && !isScopedPeer(snap.deviceId)
      && !isDeviceRevoked(snap.deviceId)) {
      sshAccessTarget?.peerOnline(snap.deviceId);
    }
    if (!isScopedPeer(snap.deviceId)) sshAccessController?.notePeerVersion(snap.deviceId, snap.appVersion);
  };
  onIncomingPresence = handlePresenceEvent;
  client.onPresenceChanged(handlePresenceEvent);

  let updateRelaunchControllersBusy = false;
  let remoteInvokeBusy = false;
  const notifyUpdateRelaunchBusy = (): void => {
    options.onUpdateRelaunchBusyChanged?.(updateRelaunchControllersBusy || remoteInvokeBusy);
  };

  setControllersChangedListener((controllers, updateRelaunchControllers) => {
    broadcast(DEVICE_LINK_PUSH.CONTROLLED_STATE, { controllers });
    options.onControlledStateChanged?.();
    updateRelaunchControllersBusy = updateRelaunchControllers.length > 0;
    notifyUpdateRelaunchBusy();
  });
  setRemoteInvokeBusyChangedListener((busy) => {
    remoteInvokeBusy = busy;
    notifyUpdateRelaunchBusy();
  });

  setOrdinaryPeerLinkAcceptedListener((deviceId) => {
    expireProviderMetadataFreshness(deviceId);
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId });
    replayActiveSubscriptions(`inbound-link-accepted:${shortDeviceRef(deviceId)}`, deviceId);
  });
  wireInboundDispatch(client);
  setDispatchPresenceOfflineCheck(isPresenceExplicitlyOffline);
  setSharedGuestRemotePluginEnginesReader({
    listRemotePluginEngines: async (deviceId) => {
      const reply = await remoteBackgroundInvoke(
        deviceId,
        PLUGIN_ENGINES_INVOKE.LIST,
        [{ includeIcons: false }],
      );
      return reply.ok ? parseOfferedPluginEngines(reply.result) : [];
    },
    listRemoteProviders: async (deviceId) => {
      const reply = await remoteBackgroundInvoke(deviceId, 'maker:provider:list', []);
      if (!reply.ok || !reply.result) return [];
      if (Array.isArray(reply.result)) return reply.result as import('@cindy/model-providers').ProviderView[];
      const record = reply.result as { providers?: unknown };
      return Array.isArray(record.providers)
        ? (record.providers as import('@cindy/model-providers').ProviderView[])
        : [];
    },
    selfDeviceId: () => getSelfDeviceId(),
  });

  startBusyReporting();

  client.onPeerStreamAccepted((peer, streamId) => {
    clearPeerUntrustedTransport(peer);
    primaryPeerRestartObserver.onPeerStreamAccepted(peer);
    if (isProviderSharePeer(peer)) {
      presenceOnlineByDevice.delete(peer);
      presenceAvailableByDevice.delete(peer);
    }
    if (parseSharedTaskPeer(peer)?.role === 'host') {
      broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: peer });
    }
    if (!isProviderSharePeer(peer)) {
      replayActiveSubscriptions(`link-accepted:${shortDeviceRef(peer)}`, peer);
    }
    if (parseSharedTaskPeer(peer)?.role !== 'host' || sharedHostStreams.get(peer)?.streamId === streamId) return;
    sharedHostStreams.set(peer, { streamId, epoch: ++sharedHostSourceEpoch });
  });

  client.onTransportAttestationRejected((event) => {
    const detail = lastAgentNetAttestationRejection(event.deviceId);
    const logKey = `${event.deviceId}\u0000${event.kind}`;
    const now = Date.now();
    const lastLogged = untrustedTransportLogAt.get(logKey) ?? 0;
    if (now - lastLogged >= 30_000) {
      untrustedTransportLogAt.set(logKey, now);
      log.warn(
        `device-link peer transport attestation rejected peer=${shortDeviceRef(event.deviceId)}`
        + ` kind=${event.kind} request=${event.requestId.slice(0, 8)}`
        + ` reason=${detail?.reason ?? 'unknown'} hasCert=${detail?.hasCert ?? false}`
        + ` offOnly=${detail?.offOnly ?? false} hasProof=${event.hasProof}`
        + ` proofEnabled=${event.proofEnabled === null ? 'none' : String(event.proofEnabled)}`,
      );
    }
    if (!isScopedPeer(event.deviceId) && !agentNetSupportsPeer(event.deviceId)) {
      markPeerUntrustedTransport(event.deviceId);
    }
  });

  const handleInboundControlFrame = (env: Envelope): void => {
    if (!env.src) return;
    handleProviderMetadataSourcePush(env);
    if (env.kind === 'link-close') {
      const reason = (env.payload as LinkClosePayload | undefined)?.reason;
      routeLinkCloseForReopen(reason, transportTimeoutReopen, env.src);
      primaryPeerRestartObserver.onLinkClose(env.src, reason);
      if (reason === 'revoked') {
        noteRemoteAccessRevoked(env.src);
      } else if (reason !== 'transport-timeout') {
        const closeEpoch = getRemoteLinkCloseEpoch(env.src) + 1;
        openLinkCloseEpochs.set(env.src, closeEpoch);
        invalidateProviderMetadataContinuity(env.src);
        broadcast(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId: env.src, closeEpoch });
        notifyRemoteLinkClosed(env.src);
      }
      refreshRemoteStatus();
      return;
    }
    if (env.kind !== 'push') return;
    const p = env.payload as PushPayload;
    if (p?.channel === REMOTE_CONTROL_CONSENT_CHANNEL) {
      void remoteControlConsent.receive(env.src, p.payload);
      return;
    }
    if (p?.channel === SSH_ACCESS_ANNOUNCE_CHANNEL) {
      if (!isScopedPeer(env.src)) sshAccessController?.receiveAnnounce(env.src, p.payload);
      return;
    }
    if (p?.channel === DL_VOICE_CALL_EVENT_CHANNEL) {
      if (!isScopedPeer(env.src) && !isDeviceRevoked(env.src)) {
        notifyRemoteVoiceCallEvent(env.src, p.payload);
      }
      return;
    }
    const sharePeer = parseProviderSharePeer(env.src);
    const activeShareHost = sharePeer?.role === 'host' && getReceivedShares().some(share => receivedHostPeer(share) === env.src && share.status === 'active');
    const shareDeviceId = sharePeer && activeShareHost && p?.channel === 'maker:provider:changed'
      ? `share:${logicalPoolShare(sharePeer.shareId)}`
      : null;
    if (shareDeviceId) {
      notifyReceivedShareCatalogChanged(shareDeviceId);
    }
    tapRemoteModelCatalogChange(env.src, p?.channel, isDeviceRevoked(env.src), activeShareHost);
    if (typeof p?.channel === 'string' && !isDeviceRevoked(env.src)) notifyRemotePushChannel(env.src, p.channel, p.payload);
    if (sharePeer && p?.channel === 'maker:provider:changed') {
      if (!shareDeviceId) return;
      broadcast(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: shareDeviceId, channel: p.channel, payload: {} });
      return;
    }
    const sourceEpoch = sharedHostStreams.get(env.src)?.epoch;
    if (p?.channel === DL_VOICE_DICTIONARY_SYNC_CHANNEL) {
      if (
        shouldExchangeDictionaryWith({
          online: true,
          platform: getControllerPlatform(env.src),
          app: getControllerApp(env.src),
          revoked: isDeviceRevoked(env.src),
        })
      ) {
        handleIncomingDictionaryState(env.src, p.payload);
      }
      return;
    }
    if (p?.channel === PLUGIN_SYNC_CHANNEL) {
      if (pluginSyncAccess.receive(env.src, p.payload)) return;
      void pluginDeviceSync.receive(env.src, p.payload);
      return;
    }
    if (p?.channel === REMOTE_PLUGIN_CATALOG_CHANNEL) {
      remotePluginCallService.handleCatalogPush(env.src, p.payload);
      return;
    }
    if (p?.channel === REMOTE_PLUGIN_RECEIPT_CHANNEL) {
      remotePluginCallService.handleReceiptPush(env.src, p.payload);
      return;
    }
    if (p?.channel === RETIRED_CONTACTS_SYNC_CHANNEL) return;
    if (p.channel === MAKER_EVENT_BATCH_CHANNEL) {
      for (const event of expandMakerEventBatchPayload(p.payload)) {
        broadcast(DEVICE_LINK_PUSH.REMOTE_PUSH, {
          deviceId: env.src,
          channel: MAKER_PUSH.EVENT,
          payload: event,
          ...(p.ownerStamp ? { ownerStamp: p.ownerStamp } : {}),
          ...(sourceEpoch !== undefined ? { sourceEpoch } : {}),
        });
      }
      return;
    }
    broadcast(DEVICE_LINK_PUSH.REMOTE_PUSH, {
      deviceId: env.src,
      channel: p.channel,
      payload: p.payload,
      ...(p.ownerStamp ? { ownerStamp: p.ownerStamp } : {}),
      ...(sourceEpoch !== undefined ? { sourceEpoch } : {}),
    });
  };
  onIncomingFrame = handleInboundControlFrame;
  client.onFrame(handleInboundControlFrame);

  initVoiceDictionarySync({
    sendState: (deviceId, payload) => {
      sendProcessPush(deviceId, DL_VOICE_DICTIONARY_SYNC_CHANNEL, payload);
    },
    listOnlineDesktopDevices: () =>
      [...presenceOnlineByDevice.entries()]
        .filter(([deviceId, online]) =>
          shouldExchangeDictionaryWith({
            online,
            platform: getControllerPlatform(deviceId),
            app: getControllerApp(deviceId),
            revoked: isDeviceRevoked(deviceId),
          }),
        )
        .map(([deviceId]) => deviceId),
    sendMobileSnapshot: (deviceId, payload) => {
      sendProcessPush(deviceId, DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL, payload);
    },
    listOnlineMobileDevices: () =>
      [...presenceOnlineByDevice.entries()]
        .filter(
          ([deviceId, online]) =>
            online &&
            isCindyApp(getControllerApp(deviceId)) &&
            isMobilePlatform(getControllerPlatform(deviceId)) &&
            !isDeviceRevoked(deviceId),
        )
        .map(([deviceId]) => deviceId),
  });
  pluginDeviceSync.connect({
    self: () => client?.getSelfDeviceId() ?? null,
    peers: () => [...presenceOnlineByDevice.keys()]
      .filter(deviceId => {
        pluginSyncAccess.probe(deviceId);
        return pluginSyncAccess.allowed(deviceId);
      })
      .map(deviceId => ({ deviceId, deviceName: presenceNameByDevice.get(deviceId) ?? deviceId.slice(0, 8) })),
    allowed: deviceId => pluginSyncAccess.allowed(deviceId),
    send: (deviceId, frame) => {
      if (!client && !isDelegatedToLiveDaemon()) throw new Error('device link unavailable');
      sendProcessPush(deviceId, PLUGIN_SYNC_CHANNEL, frame);
    },
  });
  if (unsubscribeDictionaryChanged) unsubscribeDictionaryChanged();
  unsubscribeDictionaryChanged = onVoiceInputDictionaryChanged((options) => {
    if (options?.immediate) broadcastDictionaryNow();
    else notifyLocalDictionaryChanged();
  });

  sshAccessTarget = createDesktopSshAccessTarget({
    onlineDesktopPeers: () => [...presenceOnlineByDevice]
      .filter(([deviceId, online]) => online && !isScopedPeer(deviceId) && deviceId !== client?.getSelfDeviceId()
        && isDesktopPlatform(getControllerPlatform(deviceId)))
      .map(([deviceId]) => deviceId),
    sendAnnounce: (deviceId, payload) => sendProcessPush(deviceId, SSH_ACCESS_ANNOUNCE_CHANNEL, payload),
    revokeDevice: (deviceId) => revokeController(deviceId),
    deviceName: (deviceId) => getControllerName(deviceId),
    readDeviceDirectory: () => readSshAccessDeviceDirectory(),
    notifyChanged: () => broadcastSshAccessChanged(),
  });
  sshAccessController = createDesktopSshAccessController({
    selfDeviceId: () => client?.getSelfDeviceId() ?? null,
    peer: (deviceId) => (isScopedPeer(deviceId) || deviceId === client?.getSelfDeviceId() ? null : {
      desktop: isDesktopPlatform(getControllerPlatform(deviceId)),
      name: getControllerName(deviceId),
    }),
    backgroundInvoke: (deviceId, channel, args) => remoteBackgroundInvoke(deviceId, channel, args),
    streamInvoke: (deviceId, channel, args) => remoteInvoke(deviceId, channel, args, { noResultCache: true }),
    onLinkClosed: (deviceId, listener) => onRemoteLinkClosed(deviceId, listener),
    notifyChanged: () => broadcastSshDeviceHostsChanged(),
  });
  createDesktopWebTunnelTarget((deviceId) => hasDirectDesktopFilePath(deviceId));
  const stopSshAccessSettingsWatch = onDeviceLinkSettingChanged(() => {
    refreshRemoteStatus();
    sshAccessTarget?.settingsChanged();
    sshAccessController?.settingsChanged();
  });
  onQuit('ssh-access-target', () => {
    stopSshAccessSettingsWatch();
    sshAccessTarget?.deactivate();
    sshAccessController?.deactivate();
  });

  arbiter = new DeviceLinkOwnershipArbiter({
    getLock: getOwnershipLock,
    onAcquire: () => {
      if (!authManager.getAuthState().isAuthenticated) return;
      linkTornDown = false;
      setDeviceShareDispatchHost({ capture: captureAgentNetDeviceShareGuest, host: deviceShareHost });
      stopSharingPolicy?.();
      stopSharingPolicy = installAgentNetSharingPolicy(async request => {
        if (!arbiter?.isOwner() || linkTornDown) return false;
        if (request.kind === 'device-share') {
          if (!deviceShareHost().policy(request.resourceId) || !await authorizeAgentNetDeviceShare(request)) return false;
          return !!arbiter?.isOwner() && !linkTornDown && !!deviceShareHost().policy(request.resourceId);
        }
        if (request.kind === 'provider-share' && !isLegacyProviderShareActive()) return false;
        if (request.kind === 'provider-share' && request.resourceId.startsWith('pool-')) {
          await refreshProviderShareHost('agent-net-transport');
          return !!arbiter?.isOwner() && !linkTornDown && isLegacyProviderShareActive() && authorizeAgentNetPoolGuest(request);
        }
        const linked = linkedProviderShareAdmission(request);
        if (linked === false) return false;
        if (linked === null && !agentNetSharingRoute(request.kind, request.resourceId)) return false;
        if (request.kind === 'provider-share') {
          await refreshProviderShareHost('agent-net-transport');
          return !!ownedProviderShareGuestAccess(providerShareGuestPeer(request.resourceId, request.scope.memberId, request.guestDeviceId));
        }
        return authorizeSharedTaskTransportRequest(request);
      }, () => {
        if (client !== primaryFacade || !arbiter?.isOwner()) return;
        const refreshShares = isLegacyProviderShareActive() && takePendingAgentNetProviderShareDiscovery();
        bindAgentNetSharing(routedClient, connectionOptions);
        requestSharedTaskAuthoritySync();
        if (refreshShares) void refreshReceivedSharesAfterCurrent('agent-net-ready');
      });
      try { bindAgentNetSharing(routedClient, connectionOptions); }
      catch { log.warn('private sharing credentials unavailable'); }
      if (client) startSharedTaskRuntime({
        client, ready: sharedWiring!.ready,
        revoke(sharedTaskId, memberId) {
          for (const id of getKnownControllerIds()) {
            const peer = parseSharedTaskPeer(id);
            if (!peer || peer.role !== 'guest' || peer.sharedTaskId !== sharedTaskId ||
                memberId && peer.memberId !== memberId) continue;
            purgeRevokedController(id);
            forgetControllerInvokeState(id);
            client?.closeLink(id, 'revoked', 'inbound');
          }
        },
        changed(sharedTaskId) { broadcast('shared-task:changed', { sharedTaskId }); },
      });
      startProviderShareRuntime(broadcast, { invoke: remoteBackgroundInvoke });
      client?.start();
      void sshAccessTarget?.activate();
      sshAccessController?.activate();
      stopNetworkWatch?.();
      const readSystemProxy = async (): Promise<string | null> => {
        const ses = session?.defaultSession;
        if (!ses || typeof ses.resolveProxy !== 'function') return null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            ses.resolveProxy('https://cindy.invalid'),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 500);
              timer.unref?.();
            }),
          ]);
          return typeof result === 'string' ? result.trim() : null;
        } catch {
          return null;
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      stopNetworkWatch = watchNetworkChanges(() => {
        if (!mayConnect() || linkTornDown || !arbiter?.isOwner() || !authManager.getAuthState().isAuthenticated) return;
        client?.notifyNetworkChanged();
        sshAccessTarget?.networkChanged();
        agentNetNetworkChanged();
        wakeAgentNetSharing();
        wakeLinkedProviderShares('network-changed');
        emitConnectivitySignal({ kind: 'network-changed' });
      }, {
        readProxy: readSystemProxy,
        onTunnelAddressesChanged: () => {
          if (linkTornDown || !arbiter?.isOwner() || !authManager.getAuthState().isAuthenticated) return;
          refreshAgentNetLocalCandidates();
        },
      });
      if (retriggerReopenTimer !== null) clearTimeout(retriggerReopenTimer);
      retriggerReopenTimer = setTimeout(() => {
        retriggerReopenTimer = null;
        retriggerReopenForControlledDevices();
      }, 250);
      retriggerReopenTimer.unref?.();
      pluginDeviceSync.setActive(true);
      refreshAppliedSettingsSnapshot();
    },
    onDemote: () => {
      externalSettingsPoller.reset();
      teardownActiveLink();
    },
    onStandbyChanged: (standby) => {
      broadcast(DEVICE_LINK_PUSH.OWNERSHIP_CHANGED, { standby });
    },
  });

  const original = arbiter;
  sharedWiring = createDesktopSharedTaskWiring(original, {
    profile: () => app.getPath('userData'),
    ready: waitForSharedTaskRelay, online: isSharedTaskRelayOnline, available: isSharedTaskAvailable,
    current: () => arbiter === original && client === primaryFacade && !delegatedToDaemon,
    daemon: getActiveRemoteDaemonBridge,
    link: routedClient, teardown: () => teardownActiveLink(true), retireDirect: retireDesktopDirectRuntime,
    stopped: () => linkTornDown && !daemonEdgeState?.connected,
  });
  bindSharedTaskCommands(
    sharedWiring.run,
    () => sharedWiring?.allowed() === true && isDeviceLinkStandby(),
    () => sharedWiring?.hasWriter() === true,
  );
  if (sharedWiring.allowed() || isHostClientMode()) {
    unsubscribeStableSession = onAppSessionStable(() => syncWithAuthState(authManager.getAuthState().isAuthenticated));
    unsubscribeAuthState = authManager.onAuthStateChange((state) => syncWithAuthState(state.isAuthenticated));
    syncWithAuthState(authManager.getAuthState().isAuthenticated);
  }
  if (sharedWiring.allowed()) {
    unsubscribeAccessTokenRefresh = authManager.onAccessTokenRefreshed(reconnectAfterAccessTokenRefresh);
  }
  onQuit('device-link', () => {
    authRealmReconnectGeneration += 1;
    unsubscribeStableSession?.();
    unsubscribeStableSession = null;
    unsubscribeAuthState?.();
    unsubscribeAuthState = null;
    unsubscribeAccessTokenRefresh?.();
    unsubscribeAccessTokenRefresh = null;
    authSettingsGeneration += 1;
    appliedAuthOwner = null;
    if (busyTimer) {
      clearInterval(busyTimer);
      busyTimer = null;
    }
    if (responsivenessProbeTimer) {
      clearInterval(responsivenessProbeTimer);
      responsivenessProbeTimer = null;
    }
    pendingQuitOwnershipRelease = sharedWiring?.quit() ?? null;
    arbiter = null;
    teardownActiveLink();
    linkedShareUpgrade?.dispose();
    linkedShareUpgrade = null;
    offLinkedShareSocketState?.();
    offLinkedShareSocketState = null;
    setAgentNetPendingScopedSocket(null);
    canUpgradeLinkedShareBackgroundLink = () => false;
    setControllersChangedListener(null);
    setOrdinaryPeerLinkAcceptedListener(null);
    setRemoteInvokeBusyChangedListener(null);
    client = null;
    compatibilityConnection = null;
    readPeerBusinessReceivedAgoMs = null;
  });

  onQuit(
    'device-link-ownership-release',
    async () => {
      if (pendingQuitOwnershipRelease) await pendingQuitOwnershipRelease;
      closeOwnershipFileLock();
    },
    'async',
  );

  log.info(`device-link service initialized → ${wsUrl()}`);
}

let authSettingsGeneration = 0;
let appliedAuthOwner: string | null = null;
function syncWithAuthState(isAuthenticated: boolean): void {
  const generation = ++authSettingsGeneration;
  if (isHostClientMode()) {
    if (isAuthenticated && !isAppSessionBoundaryPending()) {
      void activateRemoteControlAccount(() => {
        if (!client || !isHostClientMode() || !authManager.getAuthState().isAuthenticated) {
          throw new Error('Desktop settings publication was superseded');
        }
      }).catch(() => { log.warn('Could not publish remote control settings for the active account'); });
    }
    return;
  }
  if (!mayConnect()) return;
  if (!isAuthenticated) {
    appliedAuthOwner = null;
    authRealmReconnectGeneration += 1;
    void revokeRemoteDaemonEdge('logout');
    void stopArbitrationAndTeardown();
    void sshAccessTarget?.signedOut();
    return;
  }
  if (isAppSessionBoundaryPending()) return;
  const owner = activeOwnerScopeKey();
  const targetRealm = authManager.getActiveAuthRealm();
  const account = JSON.stringify([targetRealm, owner]);
  if (appliedAuthOwner !== null && appliedAuthOwner !== account) {
    restartDeviceLinkForAuthRealmChange();
    return;
  }

  void activateRemoteControlAccount()
    .catch(() => { log.warn('Could not publish remote control settings for the active account'); })
    .then(() => {
      if (generation !== authSettingsGeneration || !client || isAppSessionBoundaryPending() ||
          owner !== activeOwnerScopeKey() || authManager.getActiveAuthRealm() !== targetRealm ||
          !authManager.getAuthState().isAuthenticated) return;
      appliedAuthOwner = account;
      if (delegatedToDaemon) void syncDesktopEdgeConfigToDaemon();
      else sharedWiring?.start();
      pollExternalSettingsChange(undefined, true);
      syncSettingsToRemoteDaemon();
    })
    .catch(() => { log.warn('Could not synchronize device link after account change'); });
}

function restartDeviceLinkForAuthRealmChange(): void {
  const generation = authSettingsGeneration;
  authRealmReconnectGeneration += 1;
  const released = delegatedToDaemon ? revokeRemoteDaemonEdge('account-switch') : stopArbitrationAndTeardown();
  void released.then(() => {
    if (generation !== authSettingsGeneration) return;
    appliedAuthOwner = null;
    syncWithAuthState(authManager.getAuthState().isAuthenticated);
  }).catch(() => { log.warn('Could not release device-link ownership during account switch'); });
}

export function restartDeviceLinkForRelayChange(): void {
  if (!mayConnect()) return;
  if (delegatedToDaemon) {
    if (authManager.getAuthState().isAuthenticated) {
      void syncDesktopEdgeConfigToDaemon();
    }
    return;
  }
  if (!client || !arbiter) return;
  if (!authManager.getAuthState().isAuthenticated) return;
  const generation = ++authRealmReconnectGeneration;
  void stopArbitrationAndTeardown()
    .catch((error) => {
      log.warn('device-link ownership release during relay switch failed', error);
    })
    .then(() => {
      if (generation !== authRealmReconnectGeneration || !authManager.getAuthState().isAuthenticated) return;
      syncWithAuthState(true);
    });
}

function stopArbitrationAndTeardown(): Promise<void> {
  if (!arbiter) return Promise.resolve();
  const wasOwner = arbiter.isOwner();
  const released = arbiter.stop();
  if (!wasOwner) teardownActiveLink();
  return released;
}

export async function releaseDeviceLinkOwnershipBeforeLogout(): Promise<void> {
  await revokeRemoteDaemonEdge('logout');
  const released = stopArbitrationAndTeardown();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timeoutHandle = setTimeout(resolve, 1_500);
    timeoutHandle.unref?.();
  });
  try {
    await Promise.race([released, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
  }
}

let linkTornDown = false;

let mobileNotifyGeneration = 0;

export function getMobileNotifyGeneration(): number {
  return mobileNotifyGeneration;
}

function teardownActiveLink(drained = false): void {
  desktopWolService.resetRuntimeState();
  sshAccessTarget?.deactivate();
  sshAccessController?.deactivate();
  setDeviceShareDispatchHost(null);
  stopSharingPolicy?.(); stopSharingPolicy = null;
  pluginDeviceSync.reset();
  pluginSyncAccess.reset();
  remotePluginCallService.onAccountChanged();
  remoteControlConsent.reset();
  cancelRemoteControlConsentPrompts();
  invalidatePluginOauth();
  if (!drained) void stopSharedTaskRuntime().catch((error) => log.warn('sharedTask runtime teardown failed', error));
  stopProviderShareRuntime();
  remoteCredentialHost.dispose();
  if (retriggerReopenTimer !== null) {
    clearTimeout(retriggerReopenTimer);
    retriggerReopenTimer = null;
  }
  transportTimeoutReopen.dispose();
  openLinkInFlight.clear();
  stopNetworkWatch?.();
  stopNetworkWatch = null;
  identityConflictMonitor?.reset();
  if (!client || linkTornDown) return;
  linkTornDown = true;
  linkedShareUpgrade?.reset();
  peerLinksPush.dispose();
  broadcast(DEVICE_LINK_PUSH.PEER_LINKS_CHANGED, { links: [], relayRttMs: null });
  invalidateProviderMetadataContinuity();
  controllerDisplayNameRefreshGeneration += 1;
  mobileNotifyGeneration += 1;
  if (relayAuthRecoveryRetryTimer !== null) {
    clearTimeout(relayAuthRecoveryRetryTimer);
    relayAuthRecoveryRetryTimer = null;
  }
  dropAllControllers(client, 'shutdown');
  stopAgentNetSharing();
  responsivenessTracker?.resetAll();
  clearAllUntrustedTransportDevices();
  subscriptionReplayScheduler.teardown();
  presenceAvailableByDevice.clear();
  presenceRemoteDesktopByDevice.clear();
  presenceControlDisabledByDevice.clear();
  if (revokedByRemote.size) peerAccessRevision++;
  revokedByRemote.clear();
  acceptedHandshakeByPeer.clear();
  refreshRemoteStatus();
  sharedHostStreams.clear();
  presenceOnlineByDevice.clear();
  peerRestartTracker.reset();
  lastObservedShareOnline.clear();
  resetControllerDisplayNameFreshness(controllerDisplayNameFreshness);
  resetControllerPresenceFreshness(controllerPresenceFreshness);
  clearControllerPlatforms();
  clearControllerDisplayNames();
  presenceNameByDevice.clear();
  resetSubscriptionRefs();
  resetBusyDedupe();
  client.stop();
}

let notifyRemoteInputPeerReady: ((deviceId: string) => void) | undefined;

export function setRemoteInputPeerReadyListener(listener: (deviceId: string) => void): void {
  notifyRemoteInputPeerReady = listener;
}

function replayActiveSubscriptions(reason: string, deviceId?: string): void {
  subscriptionReplayScheduler.replay(reason, deviceId);
  if (deviceId && !isOutboundLinkTornDown()) notifyRemoteInputPeerReady?.(deviceId);
}

const subscriptionReplayScheduler = createSubscriptionReplayScheduler({
  snapshotSubscriptions,
  remoteSubscribe: async (deviceId, topics) => {
    assertRemoteControlTargetEnabled(deviceId);
    return remoteSubscribe(deviceId, topics);
  },
  isLinkTornDown: () => isOutboundLinkTornDown(),
  isRelayOnline: (deviceId) =>
    isDelegatedToLiveDaemon()
      ? daemonEdgeState?.connected === true
      : client?.connectionFor(deviceId).getStatus() === 'online',
  hasOfflineDirectPath,
  isDeviceUnresponsive: (deviceId) => responsivenessTracker?.isUnresponsive(deviceId) ?? false,
  getPresenceAvailability: (deviceId) => presenceAvailableByDevice.get(deviceId)
    ?? (presenceOnlineByDevice.get(deviceId) === false ? false : undefined),
  isPermanentError: (error, deviceId) => isPermanentSubscriptionReplayError(error, presenceAvailableByDevice.get(deviceId)),
  log: {
    debug: (message) => log.debug(message),
    warn: (message) => log.warn(message),
  },
});

function cancelSubscriptionReplay(deviceId: string): void {
  subscriptionReplayScheduler.cancel(deviceId);
}

export function getDeviceLinkStatus(): DeviceLinkStatus {
  if (delegatedToDaemon) {
    if (!authManager.getAuthState().isAuthenticated) return 'stopped';
    return daemonEdgeState?.connected ? 'online' : 'connecting';
  }
  return client?.getStatus() ?? 'stopped';
}

export function hasDirectDesktopFilePath(deviceId: string): boolean {
  if (!client || linkTornDown || isAppSessionBoundaryPending() || isDelegatedToLiveDaemon() || isScopedPeer(deviceId))
    return false;
  const connection = client.connectionFor(deviceId);
  if (primaryUsesEncryptedTransport && connection === client) {
    const route = agentNetPeerSnapshot(deviceId);
    return route?.path === 'direct' && route.pathPreference !== 'relay';
  }
  return connection.isLinkReady(deviceId) && connection.getPeerPath(deviceId) === 'direct';
}

export function getDeviceLinkPeerLinks(includeTraffic = false): DeviceLinkPeerLinksSnapshot {
  if (isAppSessionBoundaryPending()) return { links: [], relayRttMs: null };
  const traffic = includeTraffic ? { traffic: currentLinkTraffic().snapshot() } : {};
  if (!client || linkTornDown) return { links: [], relayRttMs: null, ...traffic };
  const relayProtocol = client.getStatus() === 'online' && !agentNetRelayDown()
    ? (primaryUsesEncryptedTransport ? 'agent-net' : 'device-link')
    : undefined;
  const agentNetRoute = primaryUsesEncryptedTransport ? agentNetRelayRoute() : null;
  const relayTransport = !relayProtocol ? undefined : primaryUsesEncryptedTransport ? agentNetRoute?.via : 'websocket';
  const allPeerLinks = client.getPeerLinkSnapshots();
  const providerShareRoutes = primaryUsesEncryptedTransport
    ? agentNetProviderShareRoutes(allPeerLinks, (peer) => client!.connectionFor(peer) === client)
    : [];
  return {
    ...traffic,
    links: allPeerLinks.filter((link) => !isScopedPeer(link.deviceId)).map((link) => {
      const core = client!.connectionFor(link.deviceId) === client ? agentNetPeerSnapshot(link.deviceId) : null;
      const encrypted = primaryUsesEncryptedTransport && client!.connectionFor(link.deviceId) === client;
      return core ? { ...link, ...core, encrypted } : { ...link, encrypted };
    }),
    ...(primaryUsesEncryptedTransport ? { agentNetRoutes: agentNetPeerRoutes() } : {}),
    ...(providerShareRoutes.length > 0 ? { providerShareRoutes } : {}),
    relayProtocol,
    ...(relayTransport ? { relayTransport } : {}),
    relayRttMs: primaryUsesEncryptedTransport ? agentNetRoute?.rttMs ?? null : client.getRelayRttMs(),
  };
}

const peerLinksPush = createPeerLinksPushScheduler({
  snapshot: () => getDeviceLinkPeerLinks(true),
  broadcast: (snapshot) => broadcast(DEVICE_LINK_PUSH.PEER_LINKS_CHANGED, snapshot),
});
onAgentNetPathChange(() => peerLinksPush.schedule());
let lastAgentNetRelayConnected = agentNetRelayConnected();
onAgentNetRelayChange(() => {
  peerLinksPush.schedule();
  const connected = agentNetRelayConnected();
  const becameReady = !lastAgentNetRelayConnected && connected;
  lastAgentNetRelayConnected = connected;
  if (becameReady && mayConnect() && !linkTornDown && arbiter?.isOwner() && authManager.getAuthState().isAuthenticated) {
    wakeAgentNetSharing();
    wakeLinkedProviderShares('agent-net-ready');
  }
});
const syncLocalNetworkRelayOnlyPeers = () => {
  noteLocalNetworkRelayOnlyPeers(agentNetPeerRoutes().filter((route) => route.path === 'relay').map((route) => route.deviceId));
};
onAgentNetPathChange(syncLocalNetworkRelayOnlyPeers);
onAgentNetRelayChange(syncLocalNetworkRelayOnlyPeers);
onLocalNetworkGranted(() => {
  if (!mayConnect() || linkTornDown || !arbiter?.isOwner() || !authManager.getAuthState().isAuthenticated) return;
  client?.notifyNetworkChanged();
  agentNetNetworkChanged();
});

export function isSharedTaskAvailable(): boolean {
  const connection = client?.crossAccountConnection();
  return !linkTornDown && connection?.getStatus() === 'online' && connection.hasServerCapability(SHARED_TASK_CAPABILITY) &&
    authManager.getAuthState().isAuthenticated;
}

export function isSharedTaskRelayOnline(): boolean {
  return client?.crossAccountConnection().getStatus() === 'online';
}

export async function waitForSharedTaskRelay(): Promise<void> {
  const connection = client?.crossAccountConnection();
  if (!connection || connection.getStatus() === 'online') return;
  await connection.waitUntilOnline(CONNECT_READY_TIMEOUT_MS).catch(() => undefined);
}

const untrustedTransportDevices = new Set<string>();
const untrustedTransportLogAt = new Map<string, number>();

function markPeerUntrustedTransport(deviceId: string): void {
  if (untrustedTransportDevices.has(deviceId)) return;
  untrustedTransportDevices.add(deviceId);
  broadcast(DEVICE_LINK_PUSH.UNTRUSTED_TRANSPORT_CHANGED, { deviceId, untrusted: true });
  responsivenessTracker?.clearDevice(deviceId);
}

export function clearPeerUntrustedTransport(deviceId: string): void {
  if (!untrustedTransportDevices.delete(deviceId)) return;
  untrustedTransportLogAt.delete(`${deviceId}\u0000link-open`);
  untrustedTransportLogAt.delete(`${deviceId}\u0000link-accept`);
  broadcast(DEVICE_LINK_PUSH.UNTRUSTED_TRANSPORT_CHANGED, { deviceId, untrusted: false });
}

function clearAllUntrustedTransportDevices(): void {
  untrustedTransportLogAt.clear();
  if (untrustedTransportDevices.size === 0) return;
  const cleared = [...untrustedTransportDevices];
  untrustedTransportDevices.clear();
  for (const deviceId of cleared) {
    broadcast(DEVICE_LINK_PUSH.UNTRUSTED_TRANSPORT_CHANGED, { deviceId, untrusted: false });
  }
}

function reconcileUntrustedTransportDevices(): void {
  if (untrustedTransportDevices.size === 0) return;
  if (!isAgentNetActive()) {
    clearAllUntrustedTransportDevices();
    return;
  }
  for (const deviceId of [...untrustedTransportDevices]) {
    if (agentNetSupportsPeer(deviceId) || !agentNetKnowsPeer(deviceId)) {
      clearPeerUntrustedTransport(deviceId);
    }
  }
}

onAgentNetPathChange(reconcileUntrustedTransportDevices);
onAgentNetRelayChange(reconcileUntrustedTransportDevices);
onAgentNetDirectoryChange(reconcileUntrustedTransportDevices);
onAgentNetAttestationAccepted(clearPeerUntrustedTransport);
onAgentNetColdStartAttestationFailed((peer, detail) => {
  log.warn(
    `device-link cold-start unattested legacy link closed peer=${shortDeviceRef(peer)}`
    + ` reason=${detail?.reason ?? 'unknown'} hasCert=${detail?.hasCert ?? false}`
    + ` offOnly=${detail?.offOnly ?? false}`,
  );
  const legacy = compatibilityConnection?.();
  legacy?.closeLink(peer, 'transport-timeout', 'inbound');
  legacy?.closeLink(peer, 'transport-timeout', 'outbound');
  if (!isScopedPeer(peer)) {
    markPeerUntrustedTransport(peer);
  }
});

export function getUnresponsiveDeviceIds(): string[] {
  return responsivenessTracker?.getUnresponsiveDeviceIds() ?? [];
}

export function getUntrustedTransportDeviceIds(): string[] {
  return [...untrustedTransportDevices];
}

export function clearDeviceResponsiveness(deviceId: string): void {
  responsivenessTracker?.clearDevice(deviceId);
}

export function handleDeviceLinkSystemResume(): void {
  if (!mayConnect()) return;
  if (delegatedToDaemon) {
    if (authManager.getAuthState().isAuthenticated) {
      notifyRemoteDaemonNetworkChanged();
      void syncDesktopEdgeConfigToDaemon();
    }
    return;
  }
  if (!client || linkTornDown) return;
  if (arbiter && !arbiter.isOwner()) return;
  if (!authManager.getAuthState().isAuthenticated) return;
  log.info('system resume: rebuilding device-link connection immediately');
  nudgeNetworkWatch();
  client.restartConnections('system-resume');
  wakeAgentNetSharing();
  wakeLinkedProviderShares('system-resume');
}

export function handleDeviceLinkSystemSuspend(): void {
  if (!client || linkTornDown) return;
  if (arbiter && !arbiter.isOwner()) return;
  if (!authManager.getAuthState().isAuthenticated) return;
  log.info('system suspend: closing device-link connection until resume');
  client.suspendConnectionsForSystemSleep(
    'system-suspend',
    () => observeSleepDecision('would-keep-holding'),
    process.platform === 'darwin' ? isNetworkWakeDisabled : undefined,
  );
}

function handleDeviceLinkUserActive(): void {
  if (!client || linkTornDown) return;
  if (arbiter && !arbiter.isOwner()) return;
  if (!authManager.getAuthState().isAuthenticated) return;
  client.endSystemSleepHold('user-active');
}

export function installDeviceLinkUserActiveReconnect(): () => void {
  const stopUnlock = onPowerMonitorEvent('unlock-screen', handleDeviceLinkUserActive);
  const stopUserActive = onPowerMonitorEvent('user-did-become-active', handleDeviceLinkUserActive);
  return () => {
    stopUnlock();
    stopUserActive();
  };
}

export function getDeviceLinkConnectionIssue(): RendererConnectionIssue | null {
  return connectionIssueForRenderer(client?.getConnectionIssue() ?? agentNetRelayIssue);
}

type RendererConnectionIssue = ConnectionIssuePayload & { rejoinable?: true };
function connectionIssueForRenderer(issue: ConnectionIssuePayload | null): RendererConnectionIssue | null {
  return issue?.kind === 'device-removed' && !activeSelfHostedRelay() ? { ...issue, rejoinable: true } : issue;
}

export function rejoinThisDevice(options?: { agentNet?: boolean }): Promise<{ agentNet: AgentNetRejoinOutcome }> {
  const scope = activeOwnerScopeKey(), selection = agentNetSelectionKey(), agentNetWasActive = isAgentNetActive();
  const assertCurrent = () => {
    if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending() || agentNetSelectionKey() !== selection
      || activeSelfHostedRelay()) throw new Error('DEVICE_REJOIN_SCOPE_CHANGED');
  };
  return rejoinRemovedDevice({
    selfHostedRelaySelected: () => activeSelfHostedRelay() !== null,
    officialFetch: (path, opts) => serverApiFetch(path, { ...opts, baseUrl: () => { assertCurrent(); return officialDeviceLinkApiBase(); } }),
    rejoinAgentNet: () => rejoinOfficialAgentNet({ force: options?.agentNet === true }),
    agentNetRequired: () => agentNetRequiresEncryption(),
    restartConnection: () => {
      if (!client || !arbiter?.isOwner() || !authManager.getAuthState().isAuthenticated) return;
      if (isAgentNetActive() !== agentNetWasActive) client.restartConnection('device-rejoin');
      client.start();
    },
    assertCurrent,
    warn: (message, error) => log.warn(message, error),
  });
}

export function isDeviceLinkStandby(): boolean {
  if (isDelegatedToLiveDaemon()) return false;
  return arbiter?.isStandby() ?? false;
}

function identityConflictView(conflict: DeviceIdentityConflict | null): DeviceLinkIdentityConflict | null {
  if (!conflict) return null;
  return { ...conflict, replaceBlockedBy: activeSelfHostedRelay() ? 'self-hosted-relay' : null };
}

export function getDeviceIdentityConflict(): DeviceLinkIdentityConflict | null {
  return identityConflictView(identityConflictMonitor?.current() ?? null);
}

export function replaceDeviceIdentityAndRestart(): { restarting: true } {
  const conflict = getDeviceIdentityConflict();
  if (!conflict) throwIpcError('PRECONDITION_FAILED', 'No device identity conflict is active');
  if (conflict.replaceBlockedBy) throwIpcError('PRECONDITION_FAILED', 'Device identity is bound to a self-hosted relay');
  authManager.replaceDeviceIdentityForNextStart();
  log.warn('device identity replaced after a conflict with another computer; restarting');
  setTimeout(() => {
    if (app.isPackaged) app.relaunch({ args: process.argv.slice(1) });
    else log.warn('source run: restart Cindy manually to use the new device identity');
    app.quit();
  }, 300);
  return { restarting: true };
}

export function enableFromRemoteConsent(assertCurrent: () => void) {
  return presentMemberConfirmation(setRemoteControlEnabled(true, assertCurrent));
}
export async function revokeFromRemoteDesktop(peer: string) {
  await presentMemberConfirmation(revokeController(peer));
}

async function presentMemberConfirmation(operation: Promise<void | string>) {
  if (await operation) {
    const message = t('settings.remoteControl.toast.databasePending');
    dialog.showErrorBox('Cindy', message);
    throw new Error(message);
  }
}

export async function confirmMemberSettings(id: unknown) {
  if (typeof id !== 'string' || !id) throw new Error('[MEMBER_CONFIRMATION_EXPIRED] Missing confirmation');
  return captureMemberPolicy('remoteControlEnabled', readDeviceLinkSettings)!(id)?.catch(pendingMemberConfirmation);
}

export async function setRemoteControlEnabled(enabled: boolean, assertCurrent?: () => void) {
  pollExternalSettingsChange();
  return settlePublishedMemberPolicy(
    updateDeviceLinkSetting('remoteControlEnabled', () => {
      assertCurrent?.();
      return enabled;
    }),
    () => {
      syncRemoteControlAccessGeneration();
      if (!enabled) {
        desktopWolService.cancelPendingPowerActions();
      }
      syncSettingsToRemoteDaemon();
      client?.sendPresence({ remoteControlEnabled: enabled });
      if (!enabled) {
        remoteControlConsent.reconcileAuth();
        if (client) dropAllControllers(client, 'toggle-off');
      }
      remotePluginCallService.onRemoteControlChanged(enabled);
      pollExternalSettingsChange(undefined, true);
      taskActivityShareChanged?.();
      log.info(`remote control ${enabled ? 'enabled' : 'disabled'}`);
      if (enabled) noteLocalNetworkControlEnabled();
    },
  );
}

export function notifyRemoteDesktopSessionChanged(
  session: { peer: string; controlling: boolean } | null,
): void {
  setRemoteDesktopSessionActivity(session);
}

export function notifyRemoteDesktopEnabledChanged(enabled: boolean): void {
  externalSettingsPoller.setRemoteDesktopEnabledBaseline(enabled);
  pollExternalSettingsChange();
  syncSettingsToRemoteDaemon();
  if (readDeviceLinkSettings().remoteDesktopEnabled === enabled) {
    client?.sendPresence({ remoteDesktopEnabled: enabled });
  }
}

export async function setRemoteTerminalEnabled(enabled: boolean): Promise<void> {
  await writeDeviceLinkSetting('remoteTerminalEnabled', enabled);
  externalSettingsPoller.setRemoteTerminalEnabledBaseline(enabled);
  broadcast(DEVICE_LINK_PUSH.REMOTE_TERMINAL_ENABLED_CHANGED, { remoteTerminalEnabled: enabled });
  if (!enabled) {
    invalidateRemoteTerminalAuthorization();
    getDesktopRemoteTerminalService(false)?.closeAll('disabled');
  }
  log.info(`remote terminal ${enabled ? 'enabled' : 'disabled'}`);
}

export async function setKeepAwakeEnabled(enabled: boolean, source?: KeepAwakePowerSource): Promise<void> {
  if (source === 'battery') await writeDeviceLinkSetting('keepAwakeOnBattery', enabled);
  else await writeDeviceLinkSetting('keepAwake', enabled, { preserveBattery: source === 'ac' });
  applyKeepAwakeSettings(readDeviceLinkSettings());
}

function applyKeepAwakeSettings(settings: ReturnType<typeof readDeviceLinkSettings>): void {
  const next = getKeepAwakeState(settings);
  const previous = appliedKeepAwake;
  if (previous?.keepAwake === next.keepAwake && previous.keepAwakeOnBattery === next.keepAwakeOnBattery
    && previous.hasBattery === next.hasBattery) return;
  keepAwakeController.apply(next.keepAwake, next.keepAwakeOnBattery);
  appliedKeepAwake = next;
  if (previous) broadcast(DEVICE_LINK_PUSH.KEEP_AWAKE_CHANGED, next);
}

export async function setRemotePowerControlEnabled(enabled: boolean): Promise<void> {
  await writeDeviceLinkSetting('remotePowerControlEnabled', enabled ? true : undefined);
  appliedRemotePowerControlEnabled = enabled;
  if (!enabled) {
    desktopWolService.cancelPendingPowerActions();
  }
  broadcast(DEVICE_LINK_PUSH.REMOTE_POWER_CONTROL_CHANGED, { remotePowerControlEnabled: enabled });
  log.info(`remote-power-control ${enabled ? 'enabled' : 'disabled'}`);
}

export async function setWolTrustedProxyDevice(deviceId: string, trusted: boolean): Promise<string[]> {
  const accountScope = getDesktopWolAccountScope();
  if (!accountScope) return [];
  const normalized = deviceId.trim();
  if (!normalized) {
    return readTrustedWolProxyIdsForAccount(readDeviceLinkSettings().wolTrustedProxyDeviceIdsByAccount, accountScope);
  }
  const next = await updateDeviceLinkSetting('wolTrustedProxyDeviceIdsByAccount', (latest) =>
    updateTrustedWolProxyMapForAccount(latest, accountScope, normalized, trusted),
  );
  return readTrustedWolProxyIdsForAccount(next, accountScope);
}

export function getControllerName(deviceId: string): string | undefined {
  return getControllerDisplayName(deviceId) ?? readLastKnownDeviceNames()[deviceId];
}

export function disconnectAllControllers(): void {
  if (client) dropAllControllers(client, 'user');
}

export function disconnectOneController(deviceId: string): void {
  if (client) disconnectController(client, deviceId);
}

export async function revokeController(deviceId: string): Promise<void | string> {
  desktopWolService.cancelPendingPowerActions({ controllerDeviceId: deviceId });
  invalidatePluginOauth(deviceId);
  const releaseRevocation = pluginSyncAccess.beginRevocation(deviceId);
  try {
    pollExternalSettingsChange();
    const generationBefore = deviceAccessGeneration(deviceId);
    return await settlePublishedMemberPolicy(
      updateDeviceLinkSetting('revokedControllers', latest =>
        latest.includes(deviceId) ? latest : [...latest, deviceId], deviceId,
      ),
      () => {
        syncSettingsToRemoteDaemon();
        pluginSyncAccess.invalidate(deviceId);
        remotePluginCallService.onPeerRevoked(deviceId);
        if (deviceAccessGeneration(deviceId) > generationBefore) {
          notifyDeviceAccessChanged(deviceId);
        } else {
          bumpDeviceAccessGeneration(deviceId);
        }
        try {
          client?.closeLink(deviceId, 'revoked', 'inbound');
        } catch (err) {
          log.warn(`closeLink failed while revoking ${shortDeviceRef(deviceId)}: ${String(err)}`);
        }
        forgetControllerInvokeState(deviceId);
        handleControllerOffline(deviceId);
        remoteControlConsent.peerRevoked(deviceId);
        purgeRevokedController(deviceId);
        pollExternalSettingsChange(undefined, true);
        log.info(`access revoked for controller ${shortDeviceRef(deviceId)}`);
      },
    );
  } finally {
    releaseRevocation();
  }
}

export async function restoreController(deviceId: string) {
  pollExternalSettingsChange();
  return settlePublishedMemberPolicy(
    updateDeviceLinkSetting('revokedControllers', (latest) =>
      latest.includes(deviceId) ? latest.filter((id) => id !== deviceId) : latest, deviceId,
    ),
    () => {
      syncSettingsToRemoteDaemon();
      const { remoteControlEnabled } = readDeviceLinkSettings();
      noteControllerAccessAllowed(deviceId);
      bumpDeviceAccessGeneration(deviceId);
      sshAccessTarget?.peerOnline(deviceId);
      remotePluginCallService.onPeerRestored(deviceId);
      client?.sendPresence({ remoteControlEnabled });
      pollExternalSettingsChange(undefined, true);
      log.info(`access restored for controller ${shortDeviceRef(deviceId)}`);
    },
  );
}

let busyTimer: ReturnType<typeof setInterval> | null = null;

function startBusyReporting(): void {
  if (busyTimer) return;
  busyTimer = setInterval(() => {
    markMainLoopOperation('timer:device-link-busy');
    const latestSettings = readDeviceLinkSettings();
    pollExternalKeepAwakeChange(latestSettings);
    syncSettingsToRemoteDaemon();
    if (!client) return;
    pollExternalSettingsChange(latestSettings);
    refreshRemoteStatus();
    sshAccessTarget?.settingsChanged();
    sshAccessController?.settingsChanged();
    const busy = pollBusyChange();
    if (busy === null) return;
    client.sendPresence({ busy });
  }, 5_000);
  busyTimer.unref();
}

function refreshAppliedSettingsSnapshot(): void {
  externalSettingsPoller.refreshBaseline();
}

function pollExternalSettingsChange(
  prefetchedSettings?: ReturnType<typeof readDeviceLinkSettings>,
  publishLocalControlAccess = false,
): void {
  externalSettingsPoller.poll(prefetchedSettings, publishLocalControlAccess);
}

function pollExternalKeepAwakeChange(
  prefetchedSettings?: ReturnType<typeof readDeviceLinkSettings>,
): void {
  const settings = prefetchedSettings ?? readDeviceLinkSettings();
  applyKeepAwakeSettings(settings);
  const remotePowerControlEnabled = settings.remotePowerControlEnabled === true;
  if (remotePowerControlEnabled !== appliedRemotePowerControlEnabled) {
    appliedRemotePowerControlEnabled = remotePowerControlEnabled;
    if (!remotePowerControlEnabled) {
      desktopWolService.cancelPendingPowerActions();
    }
    broadcast(DEVICE_LINK_PUSH.REMOTE_POWER_CONTROL_CHANGED, { remotePowerControlEnabled });
  }
}

function assertNotStandby(): void {
  if (isDelegatedToLiveDaemon()) return;
  if (arbiter && !arbiter.isOwner()) {
    throw new Error(
      '[DEVICE_LINK_STANDBY] device-link is owned by another instance on this machine; use that instance for remote control',
    );
  }
}

function noteRemoteAccessRevoked(deviceId: string): void {
  openLinkInFlight.delete(deviceId);
  openLinkCloseEpochs.set(deviceId, getRemoteLinkCloseEpoch(deviceId) + 1);
  if (!revokedByRemote.has(deviceId)) peerAccessRevision++;
  revokedByRemote.add(deviceId);
  refreshRemoteStatus();
  transportTimeoutReopen.cancel(deviceId);
  cancelSubscriptionReplay(deviceId);
  daemonOutboundLinks.delete(deviceId);
  invalidateProviderMetadataContinuity(deviceId);
  remoteControlConsent.peerRevoked(deviceId);
  remotePluginCallService.onPeerRevoked(deviceId);
  linkedShareUpgrade?.cancelPeer(deviceId);
  sshAccessController?.revokedBy(deviceId);
  pluginSyncAccess.invalidate(deviceId);
  responsivenessTracker?.clearDevice(deviceId);
  notifyRemotePushChannel(deviceId, DEVICE_LINK_PUSH.ACCESS_REVOKED);
  broadcast(DEVICE_LINK_PUSH.ACCESS_REVOKED, { deviceId });
  notifyRemoteLinkClosed(deviceId);
}

function assertRemoteControlTargetEnabled(deviceId: string, allowRevoked = false): void {
  if (readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) {
    throw new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally');
  }
  if (!allowRevoked && revokedByRemote.has(deviceId) && !isScopedPeer(deviceId)) {
    throw new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device');
  }
}

const CONNECT_READY_TIMEOUT_MS = 1_500;

function embeddedClientNotInitialized(): DeviceLinkReadinessError {
  return new DeviceLinkReadinessError(
    new DeviceLinkError('NOT_CONNECTED', '[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized'),
  );
}

async function ensureOnlineForRequest(deviceId?: string): Promise<void> {
  try {
    if (isDelegatedToLiveDaemon()) {
      await waitForDaemonEdgeOnline(CONNECT_READY_TIMEOUT_MS);
      return;
    }
    const connection = deviceId ? client?.connectionFor(deviceId) : client;
    if (!connection || connection.getStatus() === 'online'
      || (deviceId && hasOfflineDirectPath(deviceId))) return;
    await connection.waitUntilOnline(CONNECT_READY_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED') {
      throw new DeviceLinkReadinessError(error);
    }
    throw error;
  }
}

const openLinkCloseEpochs = new Map<string, number>();
const remoteLinkCloseListeners = new Map<string, Set<() => void>>();

export function getRemoteLinkCloseEpoch(deviceId: string): number {
  return openLinkCloseEpochs.get(deviceId) ?? 0;
}

export function captureRemoteControlTargetAccess(deviceId: string): () => void {
  const originalClient = client;
  const originalDelegated = isDelegatedToLiveDaemon();
  const originalBridge = originalDelegated ? getActiveRemoteDaemonBridge() : null;
  const closeEpoch = getRemoteLinkCloseEpoch(deviceId);
  return () => {
    assertRemoteControlTargetEnabled(deviceId);
    if (revokedByRemote.has(deviceId)) throw new DeviceLinkError('ACCESS_REVOKED', 'access revoked by target device');
    if (
      isDelegatedToLiveDaemon() !== originalDelegated ||
      (originalDelegated ? getActiveRemoteDaemonBridge() !== originalBridge : client !== originalClient) ||
      getRemoteLinkCloseEpoch(deviceId) !== closeEpoch
    ) {
      throw new DeviceLinkError('NOT_CONNECTED', 'Remote task link changed');
    }
  };
}

export function onRemoteLinkClosed(deviceId: string, listener: () => void): () => void {
  const listeners = remoteLinkCloseListeners.get(deviceId) ?? new Set<() => void>();
  remoteLinkCloseListeners.set(deviceId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && remoteLinkCloseListeners.get(deviceId) === listeners) remoteLinkCloseListeners.delete(deviceId);
  };
}

function notifyRemoteLinkClosed(deviceId: string): void {
  for (const listener of [...(remoteLinkCloseListeners.get(deviceId) ?? [])]) {
    try { listener(); } catch { }
  }
}

export async function prepareRemoteViewPackages(deviceId: string, preSend: () => void): Promise<boolean> {
  if (isScopedPeer(deviceId) || isDelegatedToLiveDaemon() || !client) return false;
  const current = client;
  await ensureInvokeLinkReady(
    () => !current.isLinkReady(deviceId) || current.needsLinkRecovery(deviceId),
    () => openRemoteLink(deviceId, { observed: false, preSend }),
    preSend,
  );
  return client === current && !isDelegatedToLiveDaemon() &&
    current.connectionFor(deviceId).hasPeerViewPackageSupport?.(deviceId) === true;
}

export function canReadRemoteViewPackage(deviceId: string): boolean {
  const connection = client?.connectionFor(deviceId);
  return !isDelegatedToLiveDaemon() && !revokedByRemote.has(deviceId) &&
    connection?.hasPeerViewPackageSupport?.(deviceId) === true &&
    !connection.needsLinkRecovery(deviceId) && (connection.getStatus() === 'online' || connection.hasOfflineDirectPath(deviceId));
}

export function isPeerRestarting(deviceId: string): boolean {
  return peerRestartTracker.isRestarting(deviceId);
}

export function wasPeerRecentlyRestarted(deviceId: string): boolean {
  return peerRestartTracker.wasRecentlyRestarted(deviceId);
}

export function notePeerRestartAuthorized(deviceId: string): void {
  peerRestartTracker.noteAuthorized(deviceId);
}

export function onPeerRestartRecovered(deviceId: string, listener: () => void): () => void {
  return peerRestartTracker.onRecovered(deviceId, listener);
}

export function isPeerLocallyOffline(deviceId: string): boolean {
  const shareId = parseProviderShareAgentDeviceId(deviceId);
  if (shareId) {
    const share = findReceivedShare(shareId);
    return Boolean(share && share.status === 'active' && (share.hostDeviceOnline ?? share.hostOnline) === false);
  }
  return isPresenceExplicitlyOffline(deviceId);
}

export async function openRemoteLink(
  deviceId: string,
  opts?: { explicit?: true; observed?: boolean; preSend?: () => void },
): Promise<LinkAcceptPayload> {
  assertNotStandby();
  assertRemoteControlTargetEnabled(deviceId, opts?.explicit);
  opts?.preSend?.();
  if (!isDelegatedToLiveDaemon() && !client) {
    throw embeddedClientNotInitialized();
  }
  const joinEntry = async (entry: OpenLinkInFlightEntry): Promise<LinkAcceptPayload> => {
    const waiter: OpenLinkWaiter = { guard: opts?.preSend };
    entry.waiters.add(waiter);
    try {
      const accepted = await entry.promise;
      opts?.preSend?.();
      return accepted;
    } finally {
      entry.waiters.delete(waiter);
    }
  };
  const existing = openLinkInFlight.get(deviceId);
  if (existing) return joinEntry(existing);

  const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
  const owner = activeOwnerScopeKey();
  const delegated = isDelegatedToLiveDaemon();
  const openingClient = client;
  const bridge = delegated ? getActiveRemoteDaemonBridge() : null;
  const bridgeEpoch = bridge?.currentConnectionEpoch;
  const observed = opts?.observed !== false;
  if (observed && responsivenessTracker?.isUnresponsive(deviceId) && parseProviderSharePeer(deviceId)?.role === 'host') {
    await responsivenessTracker.probeDevice(deviceId);
    assertNotStandby();
    assertRemoteControlTargetEnabled(deviceId, opts?.explicit);
    opts?.preSend?.();
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
    }
    if (!isDelegatedToLiveDaemon() && !client) {
      throw embeddedClientNotInitialized();
    }
    const existingAfterProbe = openLinkInFlight.get(deviceId);
    if (existingAfterProbe) return joinEntry(existingAfterProbe);
  }
  const initialWaiter: OpenLinkWaiter = { guard: opts?.preSend };
  const waiters = new Set<OpenLinkWaiter>([initialWaiter]);
  const assertCurrent = (): void => {
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()
      || delegated !== isDelegatedToLiveDaemon() || openingClient !== client
      || (delegated && (bridge !== getActiveRemoteDaemonBridge() || bridge?.currentConnectionEpoch !== bridgeEpoch))) {
      throw new DeviceLinkError('NOT_CONNECTED', 'remote link target changed');
    }
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
    }
  };
  const assertHandshakeAllowed = (): void => {
    assertNotStandby();
    assertRemoteControlTargetEnabled(deviceId, opts?.explicit);
    assertCurrent();
    let lastError: unknown;
    for (const candidate of waiters) {
      if (!candidate.guard) return;
      try {
        candidate.guard();
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new DeviceLinkError('LINK_NOT_OPEN', 'caller no longer authorized');
  };
  const recordAcceptance = (): boolean => {
    assertCurrent();
    if (!isScopedPeer(deviceId)) acceptedHandshakeByPeer.set(deviceId, {});
    if (!revokedByRemote.delete(deviceId)) return false;
    peerAccessRevision++;
    return true;
  };
  const doOpen = async (): Promise<LinkAcceptPayload> => {
    await ensureOnlineForRequest(deviceId);
    assertHandshakeAllowed();
    const hasControlSubscription = snapshotSubscriptions(deviceId).some((ref) =>
      ref.topics.some((topic) => topic.startsWith('session:')),
    );
    const openPayload: LinkOpenPayload = {
      controllerName: deviceName(),
      protocolVersion: 1,
      appVersion: app.getVersion(),
      capabilities: linkOpenCapabilities(
        isDeviceSharePeer(deviceId) ? [DEVICE_SHARE_RELAY_CAPABILITY] : CONTROLLER_CAPABILITIES,
        hasControlSubscription,
      ),
    };
    if (isDelegatedToLiveDaemon()) {
      const accepted = await openOutboundLinkViaRemoteDaemon(
        deviceId,
        openPayload,
        undefined,
        opts?.preSend || bridge?.supportsOutboundPreSendCheck ? { preSend: assertHandshakeAllowed } : undefined,
      );
      let restored = false;
      try {
        restored = recordAcceptance();
      } catch (error) {
        if (openLinkInFlight.get(deviceId)?.waiters === waiters && bridge === getActiveRemoteDaemonBridge()
          && bridge?.currentConnectionEpoch === bridgeEpoch && activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending()) {
          closeOutboundLinkViaRemoteDaemon(deviceId, 'user');
        }
        throw error;
      }
      daemonOutboundLinks.add(deviceId);
      refreshRemoteStatus();
      if (restored) broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId });
      if (!isProviderSharePeer(deviceId)) {
        replayActiveSubscriptions(`daemon-link-accepted:${shortDeviceRef(deviceId)}`, deviceId);
      }
      return accepted;
    }
    if (!client) throw embeddedClientNotInitialized();
    const accepted = await client.openLink(
      deviceId,
      openPayload,
      undefined,
      { preSend: assertHandshakeAllowed },
    );
    if (isDeviceSharePeer(deviceId) && !accepted.capabilities?.includes(DEVICE_SHARE_RELAY_CAPABILITY)) {
      client.closeLink(deviceId, 'revoked', 'outbound');
      throw new Error('DEVICE_SHARE_UNSUPPORTED');
    }
    if (recordAcceptance()) {
      broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId });
      replayActiveSubscriptions('access-restored', deviceId);
    }
    refreshRemoteStatus();
    return accepted;
  };
  const request =
    observed && responsivenessTracker
      ? responsivenessTracker.guardInvoke(deviceId, OPEN_LINK_OBSERVATION_CHANNEL, doOpen)
      : doOpen();
  const entry: OpenLinkInFlightEntry = { promise: request, waiters };
  openLinkInFlight.set(deviceId, entry);
  const cleanup = (): void => {
    if (openLinkInFlight.get(deviceId) === entry) openLinkInFlight.delete(deviceId);
  };
  void request.then(cleanup, cleanup);
  try {
    const accepted = await request;
    opts?.preSend?.();
    return accepted;
  } finally {
    waiters.delete(initialWaiter);
  }
}

export function readDesktopWolPeerLinkIdentity(deviceId: string): WolPeerLinkIdentity | null {
  if (isDelegatedToLiveDaemon()) return null;
  return readWolPeerLinkIdentity(client, deviceId);
}

export function closeRemoteLink(deviceId: string, closeToken?: string): number {
  orcaCatalogAuthority.noteChanged(deviceId);
  invalidateProviderMetadataContinuity(deviceId);
  stopFilePeers(deviceId);
  invalidatePluginOauth(deviceId);
  linkedShareUpgrade?.cancelPeer(deviceId);
  transportTimeoutReopen.cancel(deviceId);
  cancelSubscriptionReplay(deviceId);
  const closeEpoch = getRemoteLinkCloseEpoch(deviceId) + 1;
  openLinkCloseEpochs.set(deviceId, closeEpoch);
  openLinkInFlight.delete(deviceId);
  broadcast(DEVICE_LINK_PUSH.PEER_LINK_CLOSED, { deviceId, closeEpoch, ...(closeToken && { closeToken }) });
  notifyRemoteLinkClosed(deviceId);
  daemonOutboundLinks.delete(deviceId);
  if (isDelegatedToLiveDaemon()) {
    closeOutboundLinkViaRemoteDaemon(deviceId, 'user');
  }
  client?.closeLink(deviceId, 'user');
  refreshRemoteStatus();
  return closeEpoch;
}

function assertRemoteControlTargetEnabledAfterReopen(deviceId: string, allowRevoked: boolean): void {
  try {
    assertRemoteControlTargetEnabled(deviceId, allowRevoked);
  } catch (err) {
    closeRemoteLink(deviceId);
    throw err;
  }
}

export function getSelfDeviceId(): string | null {
  if (isDelegatedToLiveDaemon()) {
    return daemonEdgeState?.selfDeviceId ?? null;
  }
  return client?.getSelfDeviceId() ?? null;
}

export function getLocalDeviceDisplayName(): string {
  const id = getSelfDeviceId() ?? authManager.getDeviceId();
  const known = getControllerDisplayName(id);
  return (known && known !== id ? known : '') || deviceName();
}

export function getHostSourceDevice(): MessageSourceHostDevice {
  const deviceId = getSelfDeviceId() ?? undefined;
  const now = Date.now();
  if (
    hostSourceDeviceCache &&
    hostSourceDeviceCache.deviceId === deviceId &&
    now - hostSourceDeviceCache.at < HOST_SOURCE_DEVICE_CACHE_MS
  ) {
    return hostSourceDeviceCache.value;
  }
  const name = sanitizeSourceName((deviceId ? readLastKnownDeviceNames()[deviceId] : undefined) ?? deviceName());
  const value = { ...(deviceId ? { deviceId } : {}), ...(name ? { name } : {}) };
  hostSourceDeviceCache = { deviceId, at: now, value };
  return value;
}

const HOST_SOURCE_DEVICE_CACHE_MS = 60_000;
let hostSourceDeviceCache: { deviceId: string | undefined; at: number; value: MessageSourceHostDevice } | null = null;

export async function remoteInvoke(
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: { onRequestWritten?: () => void; preSend?: () => void; beforeDispatch?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; cancelWait?: AbortSignal; noResultCache?: boolean; background?: boolean; diagnosticSource?: 'renderer' | 'main'; liveProviderMetadata?: true; requestTimeoutMs?: number },
): Promise<InvokeResultPayload> {
  assertRemoteControlTargetEnabled(deviceId);
  if (options?.liveProviderMetadata) return remoteInvokeLive(deviceId, channel, args, { ...options, noResultCache: true });
  const closeEpoch = getRemoteLinkCloseEpoch(deviceId);
  return invokeProviderMetadataContinuity(deviceId, channel, args,
    () => remoteInvokeLive(deviceId, channel, args, options), () => {
      if (closeEpoch !== getRemoteLinkCloseEpoch(deviceId)) return false;
      try { options?.preSend?.(); assertNotStandby(); assertRemoteControlTargetEnabled(deviceId); return true; }
      catch { return false; }
    });
}

async function remoteInvokeLive(
  deviceId: string, channel: string, args: unknown[],
  options?: { onRequestWritten?: () => void; preSend?: () => void; beforeDispatch?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; cancelWait?: AbortSignal; noResultCache?: boolean; background?: boolean; diagnosticSource?: 'renderer' | 'main'; requestTimeoutMs?: number },
): Promise<InvokeResultPayload> {
  options?.preSend?.();
  assertNotStandby();
  assertRemoteControlTargetEnabled(deviceId);
  const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
  const assertLinkNotClosedSinceStart = (): void => {
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
    }
  };
  const preSend = (): void => {
    assertRemoteControlTargetEnabled(deviceId);
    assertLinkNotClosedSinceStart();
    options?.preSend?.();
  };
  const timeoutMs = options?.requestTimeoutMs ?? resolveRemoteInvokeTimeoutMs(channel, args, 'desktop');
  if (options?.cancelBeforeWrite) {
    options.cancelBeforeWrite.throwIfAborted();
    const readyClient = client;
    if (isDelegatedToLiveDaemon() || !readyClient?.isLinkReady(deviceId) || readyClient.needsLinkRecovery(deviceId)) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready link');
    }
    return readyClient.invoke(deviceId, { channel, args }, timeoutMs,
      { ...options, diagnosticSource: options.diagnosticSource ?? 'main', preSend });
  }
  const daemonOptions = (check = preSend) => ({
    ...(options?.preSend || getActiveRemoteDaemonBridge()?.supportsOutboundPreSendCheck ? { preSend: check } : {}),
    ...(options?.onRequestWritten ? { onRequestWritten: options.onRequestWritten } : {}),
  });
  if (isBestEffortTeardownInvoke(channel, args)) {
    preSend();
    if (isDelegatedToLiveDaemon()) {
      if (!daemonOutboundLinks.has(deviceId)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'cleanup requires an existing link');
      }
      return invokeOutboundViaRemoteDaemon(
        deviceId,
        { channel, args },
        timeoutMs,
        daemonOptions(),
      );
    }
    if (!client?.isLinkReady(deviceId) || client.needsLinkRecovery(deviceId))
      throw new DeviceLinkError('LINK_NOT_OPEN', 'cleanup requires an existing link');
    return client.invoke(deviceId, { channel, args }, timeoutMs, { ...options, diagnosticSource: options?.diagnosticSource ?? 'main', preSend });
  }
  const invoke = async (preSend: () => void): Promise<InvokeResultPayload> => {
    await ensureOnlineForRequest(deviceId);
    preSend();
    if (isDelegatedToLiveDaemon()) {
      await ensureInvokeLinkReady(
        () => !daemonOutboundLinks.has(deviceId),
        () => openRemoteLink(deviceId, options?.preSend ? { observed: false, preSend } : { observed: false }),
        preSend,
      );
      preSend();
      try {
        return await invokeOutboundViaRemoteDaemon(
          deviceId,
          { channel, args },
          timeoutMs,
          daemonOptions(preSend),
        );
      } catch (err) {
        if (err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN') {
          if (daemonOutboundLinks.delete(deviceId)) refreshRemoteStatus();
        }
        throw err;
      }
    }
    if (!client) throw embeddedClientNotInitialized();
    if (channel === ORCA_REMOTE_WORKER_WORKTREE_CHANNEL) {
      const linkClient = client;
      await ensureInvokeLinkReady(
        () => !linkClient.isLinkReady(deviceId) || linkClient.needsLinkRecovery(deviceId),
        () => openRemoteLink(deviceId, { observed: false, preSend }),
        preSend,
      );
    }
    if (!isScopedPeer(deviceId)) {
      const accelerated = await tryPeerInvoke(deviceId, channel, args, async (peer, nextChannel, nextArgs) => {
        preSend();
        return remoteInvoke(peer, nextChannel, nextArgs, { ...options, diagnosticSource: options?.diagnosticSource ?? 'main', preSend });
      });
      preSend();
      if (accelerated) return accelerated;
    }
    const invokeClient = client;
    const needsSessionActivityPush = channel === 'notification:mark-session-unread'
      && !isScopedPeer(deviceId)
      && snapshotSubscriptions(deviceId).some(({ topics }) => topics.includes('sessions'));
    await ensureInvokeLinkReady(
      () => invokeClient.needsLinkRecovery(deviceId)
        || ((isDeviceSharePeer(deviceId) || needsSessionActivityPush || isSshTunnelOpenInvoke(channel, args) ||
          isWebTunnelLinkInvoke(channel, args)) && !invokeClient.isLinkReady(deviceId)),
      () => openRemoteLink(deviceId, { observed: false, preSend }),
      preSend,
    );
    return invokeClient.invoke(deviceId, { channel, args }, timeoutMs, { ...options, diagnosticSource: options?.diagnosticSource ?? 'main', preSend });
  };
  const invokeWithRecovery = (): Promise<InvokeResultPayload> =>
    invokeWithClosedLinkRecovery(
      () => invoke(preSend),
      () => {
        preSend();
        return openRemoteLink(
          deviceId,
          !isDelegatedToLiveDaemon() || options?.preSend ? { observed: false, preSend } : { observed: false },
        );
      },
      () => assertRemoteControlTargetEnabled(deviceId),
      () => closeRemoteLink(deviceId),
    );
  const run = async (): Promise<InvokeResultPayload> => {
    const companion = isCompanionLiveRead(channel, args);
    const handshake = !isScopedPeer(deviceId) && (companion || isMemberLinkInvoke(channel, args))
      ? acceptedHandshakeByPeer.get(deviceId)
      : undefined;
    if (!handshake) return invokeWithRecovery();
    const owner = activeOwnerScopeKey();
    const openingClient = client;
    const delegated = isDelegatedToLiveDaemon();
    const bridge = delegated ? getActiveRemoteDaemonBridge() : null;
    const bridgeEpoch = bridge?.currentConnectionEpoch;
    const result = await invokeWithRecovery();
    if (acceptedHandshakeByPeer.get(deviceId) !== handshake) return result;
    const assertRecoveryCurrent = (): void => {
      preSend();
      options?.cancelWait?.throwIfAborted();
      assertNotStandby();
      if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending() || openingClient !== client
        || isDelegatedToLiveDaemon() !== delegated
        || (delegated && (getActiveRemoteDaemonBridge() !== bridge || bridge?.currentConnectionEpoch !== bridgeEpoch))) {
        throw new DeviceLinkError('NOT_CONNECTED', 'remote link target changed');
      }
    };
    const reopen = () => openRemoteLink(deviceId, { observed: false, preSend: assertRecoveryCurrent });
    if (!companion) return recoverMemberInboundLink(result, handshake, assertRecoveryCurrent, reopen);
    if (delegated ? !bridge?.supportsOutboundPreSendCheck : openingClient?.isOutboundExplicitlyClosed(deviceId)) return result;
    return recoverCompanionRead(result, handshake, () => acceptedHandshakeByPeer.get(deviceId), assertRecoveryCurrent,
      async () => {
        const accepted = await reopen();
        assertRecoveryCurrent();
        assertBackgroundLinkAccepted(accepted, {
          hasOutboundSubscriptions: () => snapshotSubscriptions(deviceId).length > 0,
          closeLink: () => closeRemoteLink(deviceId),
        });
      }, check => invoke(() => {
        check();
        if (delegated ? !daemonOutboundLinks.has(deviceId)
          : !openingClient?.isLinkReady(deviceId) || openingClient.needsLinkRecovery(deviceId)) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'companion link no longer ready');
        }
      }));
  };
  if (!responsivenessTracker) return run();
  return responsivenessTracker.guardInvoke(deviceId, channel, run);
}

const remoteVoiceCallEventListeners = new Set<(deviceId: string, payload: unknown) => void>();
export function onRemoteVoiceCallEvent(listener: (deviceId: string, payload: unknown) => void): () => void {
  remoteVoiceCallEventListeners.add(listener);
  return () => { remoteVoiceCallEventListeners.delete(listener); };
}
function notifyRemoteVoiceCallEvent(deviceId: string, payload: unknown): void {
  for (const listener of remoteVoiceCallEventListeners) {
    try { listener(deviceId, payload); } catch { }
  }
}

interface RemotePushChange {
  providerId?: 'anthropic' | 'openai';
  change?: 'usage' | 'load';
}
const remotePushChannelListeners = new Set<(deviceId: string, channel: string, change?: RemotePushChange) => void>();
export function onRemotePushChannel(listener: (deviceId: string, channel: string, change?: RemotePushChange) => void): () => void {
  remotePushChannelListeners.add(listener);
  return () => { remotePushChannelListeners.delete(listener); };
}
function notifyRemotePushChannel(deviceId: string, channel: string, payload?: unknown): void {
  const raw = channel === 'subscription-accounts:changed' && payload && typeof payload === 'object'
    ? payload as Record<string, unknown> : null;
  const detail: RemotePushChange | undefined = raw ? {
    ...(raw.providerId === 'anthropic' || raw.providerId === 'openai' ? { providerId: raw.providerId } : {}),
    ...(raw.change === 'usage' || raw.change === 'load' ? { change: raw.change } : {}),
  } : undefined;
  for (const listener of remotePushChannelListeners) {
    try { listener(deviceId, channel, detail); } catch { }
  }
}

type BackgroundInvokeOptions = ProviderMetadataReadOptions & {
  emptyPluginListOnShareRefusal?: true;
  preSend?: () => void; beforeDispatch?: () => void; onRequestWritten?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; noResultCache?: boolean; liveProviderMetadata?: true;
};

export async function remoteBackgroundInvoke(
  agentDeviceId: string,
  channel: string,
  args: unknown[],
  requested?: BackgroundInvokeOptions,
): Promise<InvokeResultPayload> {
  let withdrawn = false;
  const options = requested?.preSend ? { ...requested, preSend: () => {
    try { requested.preSend?.(); }
    catch (error) {
      withdrawn = error instanceof Error && error.name === 'AbortError';
      throw error;
    }
  } } : requested;
  const owner = activeOwnerScopeKey();
  const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  const assertCurrent = () => { if (!current()) throw new DeviceLinkError('NOT_CONNECTED', 'remote read account changed'); };
  assertCurrent();
  options?.preSend?.();
  const shareId = !options?.liveProviderMetadata && isShareAvailabilityRead(channel, args)
    ? parseProviderShareAgentDeviceId(agentDeviceId) : null;
  const retained = shareId ? findReceivedShareForExecution(shareId) : null;
  const deviceId = retained?.status === 'active'
    ? receivedHostPeer(retained)
    : options?.cancelBeforeWrite
      ? resolveRemoteAgentTarget(agentDeviceId)
      : await resolveRemoteAgentTargetWhenReady(agentDeviceId);
  assertCurrent();
  options?.preSend?.();
  const shared = deviceId !== agentDeviceId || parseProviderSharePeer(deviceId)?.role === 'host';
  if (!shared) return backgroundInvokeDevice(deviceId, channel, args, options);
  const peer = parseProviderSharePeer(deviceId);
  const share = peer?.role === 'host' ? getReceivedShares({ retainUnavailable: true }).find(row =>
    receivedHostPeer(row) === deviceId) : undefined;
  const accessEpoch = share ? providerShareAccessEpoch(share.shareId) : undefined;
  const closeEpoch = getRemoteLinkCloseEpoch(deviceId);
  const readStandbyCatalog = async (): Promise<InvokeResultPayload | null> => {
    if (!isShareAvailabilityRead(channel, args) || options?.liveProviderMetadata
      || !share || share.status !== 'active' || share.standbyOnline === undefined) return null;
    const verify = () => {
      assertCurrent();
      options?.preSend?.();
      assertNotStandby();
      assertRemoteControlTargetEnabled(deviceId);
      if (getRemoteLinkCloseEpoch(deviceId) !== closeEpoch) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed during catalog read');
      }
      if (providerShareAccessEpoch(share.shareId) !== accessEpoch
        || !getReceivedShares({ retainUnavailable: true }).some(row => row.shareId === share.shareId
          && row.hostDeviceId === share.hostDeviceId && row.status === 'active')) {
        throw new DeviceLinkError('ACCESS_REVOKED', PROVIDER_SHARE_UNAVAILABLE_MESSAGE);
      }
    };
    verify();
    let result: Awaited<ReturnType<typeof readShareAvailabilityCatalog>>;
    try {
      result = options?.preSend
        ? await readShareAvailabilityCatalog(share.shareId, { preSend: verify })
        : await readShareAvailabilityCatalog(share.shareId);
    }
    catch (error) {
      verify();
      if (isTemporaryProviderMetadataFailure(error)) return null;
      if ((error instanceof ServerApiError && (error.statusCode === 401 || error.statusCode === 403))
        || (error instanceof Error && 'code' in error && error.code === 'PERMISSION_DENIED')) {
        noteProviderShareAccessFailure(share.shareId);
      }
      throw error;
    }
    verify();
    return { ok: true, result: projectShareAvailabilityRead(result, channel, args) };
  };
  if (isShareAvailabilityRead(channel, args) && !options?.liveProviderMetadata
    && share?.status === 'active' && share.standbyOnline !== undefined && !(share.hostDeviceOnline ?? share.hostOnline)) {
    return await readStandbyCatalog()
      ?? { ok: false, error: { code: 'IPC_ERROR', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE } };
  }

  const liveShareCatalog = peer?.role === 'host' && isLiveShareCatalogRead(channel, args);
  const ownerArgs = liveShareCatalog ? [] : args;
  const ownerOptions = liveShareCatalog ? { ...options, liveProviderMetadata: true as const } : options;
  const emptyOnRefusal = options?.emptyPluginListOnShareRefusal && channel === PLUGIN_ENGINES_INVOKE.LIST;
  const refusedOwnerShare = peer?.role === 'host' && getReceivedShares({ retainUnavailable: true }).some(share =>
    receivedHostPeer(share) === deviceId) ? logicalPoolShare(peer.shareId) : undefined;
  try {
    const result = isCrossRegionProviderShareTarget(deviceId)
      ? await crossRegionInvoke(deviceId, channel, ownerArgs, resolveRemoteInvokeTimeoutMs(channel, ownerArgs, 'desktop'), ownerOptions)
      : await backgroundInvokeDevice(deviceId, channel, ownerArgs, ownerOptions);
    assertCurrent();
    options?.preSend?.();
    if (result.ok) return result;
    if (!isProviderShareRefusal(result.error.code, result.error.message)) {
      if (!isTemporaryProviderMetadataFailure(result.error)) return result;
      return readStandbyCatalog().then(fallback => fallback ?? result);
    }
    noteProviderShareAccessFailure(refusedOwnerShare);
    if (emptyOnRefusal) return { ok: true, result: [] };
    const retainCause = channel === 'maker:remote-agent:v1';
    return { ok: false, error: {
      code: retainCause ? result.error.code : 'IPC_ERROR',
      message: retainCause && result.error.code === 'IPC_ERROR'
        ? `${PROVIDER_SHARE_UNAVAILABLE_MESSAGE}\n[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]`
        : PROVIDER_SHARE_UNAVAILABLE_MESSAGE,
    } };
  } catch (error) {
    if (!current() || withdrawn) throw error;
    if (error instanceof DeviceLinkError && isProviderShareRefusal(error.code, error.message)) {
      noteProviderShareAccessFailure(refusedOwnerShare);
      if (emptyOnRefusal) return { ok: true, result: [] };
      throw Object.assign(new Error(PROVIDER_SHARE_UNAVAILABLE_MESSAGE), { code: error.code });
    }
    if (isTemporaryProviderMetadataFailure(error)) {
      const fallback = await readStandbyCatalog();
      if (fallback) return fallback;
    }
    noteProviderShareAccessFailure();
    throw error;
  }
}

export function providerShareHostInvoke(target: string, channel: string, args: unknown[]): Promise<InvokeResultPayload> {
  return remoteBackgroundInvoke(target, channel, args);
}

async function backgroundInvokeDevice(deviceId: string, channel: string, args: unknown[], options?: BackgroundInvokeOptions): Promise<InvokeResultPayload> {
  assertRemoteControlTargetEnabled(deviceId);
  if (options?.liveProviderMetadata) return backgroundInvokeDeviceLive(deviceId, channel, args, { ...options, noResultCache: true });
  const epoch = getRemoteLinkCloseEpoch(deviceId);
  return invokeProviderMetadataContinuity(deviceId, channel, args,
    () => backgroundInvokeDeviceLive(deviceId, channel, args, options), () => {
      if (getRemoteLinkCloseEpoch(deviceId) !== epoch) return false;
      try { options?.preSend?.(); assertNotStandby(); assertRemoteControlTargetEnabled(deviceId); return true; }
      catch { return false; }
    }, options);
}

async function backgroundInvokeDeviceLive(deviceId: string, channel: string, args: unknown[], options?: BackgroundInvokeOptions): Promise<InvokeResultPayload> {
  options?.preSend?.();
  assertRemoteControlTargetEnabled(deviceId);
  if (options?.cancelBeforeWrite) return remoteInvokeLive(deviceId, channel, args, options);
  const needsOpen = isDelegatedToLiveDaemon()
    ? !daemonOutboundLinks.has(deviceId)
    : (!client?.isLinkReady(deviceId) || canUpgradeLinkedShareBackgroundLink(deviceId));
  if (needsOpen) {
    const accepted = options?.preSend
      ? await openRemoteLink(deviceId, { preSend: options.preSend })
      : await openRemoteLink(deviceId);
    assertBackgroundLinkAccepted(accepted, {
      hasOutboundSubscriptions: () => snapshotSubscriptions(deviceId).length > 0,
      closeLink: () => closeRemoteLink(deviceId),
    });
  }
  return remoteInvokeLive(deviceId, channel, args, options);
}

export async function remoteSubscribe(
  deviceId: string,
  topics: string[],
): Promise<InvokeResultPayload> {
  topics = sharedTaskTopics(deviceId, topics);
  const listing = !isScopedPeer(deviceId) && topics.length === 1 && topics[0] === 'sessions';
  const probe = listing && revokedByRemote.has(deviceId);
  assertNotStandby();
  assertRemoteControlTargetEnabled(deviceId, probe);
  const delegated = isDelegatedToLiveDaemon();
  const currentClient = client;
  const bridge = delegated ? getActiveRemoteDaemonBridge() : null;
  const bridgeEpoch = bridge?.currentConnectionEpoch;
  if (!delegated && !currentClient) {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
  }
  const owner = activeOwnerScopeKey();
  const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
  const assertCurrent = (): void => {
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link changed while restoring subscriptions');
    }
    if (activeOwnerScopeKey() !== owner || isAppSessionBoundaryPending()
      || delegated !== isDelegatedToLiveDaemon() || client !== currentClient
      || (delegated && (bridge !== getActiveRemoteDaemonBridge() || bridge?.currentConnectionEpoch !== bridgeEpoch))) {
      throw new DeviceLinkError('NOT_CONNECTED', 'subscription target changed');
    }
  };
  const liveTopicsNow = (): string[] => {
    const live = new Set(
      snapshotSubscriptions(deviceId).find((ref) => ref.deviceId === deviceId)?.topics ?? [],
    );
    return topics.filter((topic) => live.has(topic));
  };
  const run = async (): Promise<InvokeResultPayload> => {
    await ensureOnlineForRequest(deviceId);
    assertCurrent();
    let liveTopics = liveTopicsNow();
    if (liveTopics.length === 0) return { ok: true, result: null };
    if (!probe && (delegated ? !daemonOutboundLinks.has(deviceId)
      : currentClient!.needsLinkRecovery(deviceId) || (requiresSessionLink(liveTopics) && !currentClient!.isLinkReady(deviceId)))) {
      await openRemoteLink(deviceId, { observed: false });
      assertCurrent();
      liveTopics = liveTopicsNow();
      if (liveTopics.length === 0) return { ok: true, result: null };
    }
    assertRemoteControlTargetEnabledAfterReopen(deviceId, probe);
    const preSend = (): void => {
      assertCurrent();
      assertRemoteControlTargetEnabled(deviceId, probe);
      if (probe && !liveTopicsNow().length) throw new DeviceLinkError('LINK_NOT_OPEN', 'subscription cancelled');
    };
    const payload = {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: liveTopics, controllerName: deviceName(), capabilities: [...CONTROLLER_CAPABILITIES] }],
    };
    let sentHandshake: AcceptedRemoteHandshake | undefined;
    const send = async (): Promise<InvokeResultPayload> => {
      preSend();
      if (listing) sentHandshake = acceptedHandshakeByPeer.get(deviceId);
      let reply: InvokeResultPayload;
      try {
        reply = delegated
          ? await invokeOutboundViaRemoteDaemon(deviceId, payload, undefined,
            bridge?.supportsOutboundPreSendCheck ? { preSend } : undefined)
          : await currentClient!.invoke(deviceId, payload, undefined, { preSend });
      } catch (err) {
        assertCurrent();
        if (delegated && err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN') {
          if (daemonOutboundLinks.delete(deviceId)) refreshRemoteStatus();
        }
        throw err;
      }
      if (probe && reply.ok && !isSessionsSubscriptionAccepted(reply.result)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'invalid sessions subscription response');
      }
      return reply;
    };
    let result = await send();
    assertCurrent();
    if (probe) {
      const needsRoute = !result.ok && result.error.code === 'NOT_CONNECTED'
        && result.error.message === DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING;
      if (!result.ok && !needsRoute && !revokedByRemote.has(deviceId)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'subscription response predates restored access');
      }
      if ((result.ok || needsRoute) && liveTopicsNow().length > 0) {
        preSend();
        if (revokedByRemote.has(deviceId)) {
          await openRemoteLink(deviceId, {
            explicit: true, observed: false,
            preSend: !delegated || bridge?.supportsOutboundPreSendCheck ? preSend : undefined,
          });
          preSend();
        }
        if (needsRoute) {
          result = await send();
          assertCurrent();
        }
      }
    }
    if (listing && !result.ok && result.error.code === 'ACCESS_REVOKED') {
      if (sentHandshake !== acceptedHandshakeByPeer.get(deviceId)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'subscription denial predates the current handshake');
      }
      if (!revokedByRemote.has(deviceId)) noteRemoteAccessRevoked(deviceId);
    }
    return result;
  };
  if (!responsivenessTracker) return run();
  return responsivenessTracker.guardInvoke(deviceId, DL_SUBSCRIBE_CHANNEL, run);
}

export async function remoteUnsubscribe(
  deviceId: string,
  topics: string[],
): Promise<InvokeResultPayload> {
  topics = sharedTaskTopics(deviceId, topics);
  assertNotStandby();
  if (!isScopedPeer(deviceId) && revokedByRemote.has(deviceId)) return { ok: true, result: null };
  if (isDelegatedToLiveDaemon()) {
    return invokeOutboundViaRemoteDaemon(deviceId, {
      channel: DL_UNSUBSCRIBE_CHANNEL,
      args: [{ topics }],
    });
  }
  if (!client) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
  return client.invoke(deviceId, { channel: DL_UNSUBSCRIBE_CHANNEL, args: [{ topics }] });
}

const mobileNotifyDeduper = new MobileNotifyDeduper();
let notificationActivity: ((sessionId: string) => AgentIslandSessionSnapshot | undefined) | undefined;
let notificationRequestIds: ((sessionId: string) => string[]) | undefined;

function notificationAvatarOptions() {
  if (isDelegatedToLiveDaemon()) return { avatarTransport: 'daemon' as const };
  if (!primaryUsesEncryptedTransport) return { avatarTransport: 'device-link' as const };
  const user = authManager.getCurrentUserId();
  return {
    avatarTransport: 'agent-net' as const,
    avatarOwner: user ? JSON.stringify([authManager.getActiveAuthRealm(), user]) : undefined,
  };
}

export function sendMobileSessionNotify(payload: {
  sessionId: string;
  title: string;
  kind: MobileSessionEventKind;
  detail?: string;
  fallbackBody?: string;
  eventId?: string;
  requestId?: string;
  teammateBotId?: string;
  teammateAvatar?: NotificationAvatar;
  linkToTeammate?: boolean;
  threadRoot?: { rootSessionId: string; rootClientId: string };
  generation?: number;
  muteExempt?: boolean;
  attentionExempt?: boolean;
  remoteDeviceId?: string;
  permission?: PermissionAlert;
  question?: QuestionAlert;
  reply?: boolean;
}): boolean {
  if (!isDelegatedToLiveDaemon() && !client) return false;
  if (!payload.muteExempt && isSessionNotificationsMutedSync(payload.sessionId)) return false;
  if (payload.generation !== undefined && payload.generation !== mobileNotifyGeneration) {
    log.debug(
      `mobile notify dropped: link generation changed (account/ownership boundary), session=${payload.sessionId.slice(0, 8)}`,
    );
    return false;
  }
  const selfDeviceId = getSelfDeviceId();
  if (!selfDeviceId) return false;
  const notificationId = mobileNotificationIdentity(payload.remoteDeviceId ?? selfDeviceId, payload.sessionId, payload.kind, payload.eventId);
  if (!payload.remoteDeviceId) trackMobileNotification(trackedNotification(notificationId, payload, notificationRequestIds));
  if (getControllersForTopic(`session:${payload.sessionId}`).length > 0) {
    log.debug(
      `mobile notify skipped: session ${payload.sessionId.slice(0, 8)} is being watched remotely`,
    );
    return false;
  }
  const now = Date.now();
  if (!mobileNotifyDeduper.shouldSend(payload.sessionId, payload.kind, now, payload.eventId)) return false;
  const activity = !payload.remoteDeviceId ? notificationActivity?.(payload.sessionId) : undefined;
  if (!payload.muteExempt && shouldSuppressForActivity(payload.kind, activity, payload.attentionExempt)) return false;
  const notifyPayload = { notificationId, recipientId: authManager.getCurrentUserId() ?? undefined, ...buildSessionNotifyPayload({
    sessionId: payload.sessionId,
    title: payload.title,
    kind: payload.kind,
    selfDeviceId,
    ...(payload.remoteDeviceId ? { targetDeviceId: payload.remoteDeviceId } : {}),
    fallbackBody: payload.fallbackBody ?? getSessionNotificationBody(payload.kind),
    detail: payload.detail,
    imageFallback: getNotificationImageLabel(),
    ...(payload.teammateBotId ? { teammateBotId: payload.teammateBotId } : {}),
    ...(payload.teammateAvatar ? { teammateAvatar: payload.teammateAvatar, ...notificationAvatarOptions() } : {}),
    linkToTeammate: payload.linkToTeammate,
    ...(payload.threadRoot ? { threadRoot: payload.threadRoot } : {}),
    ...(payload.permission ? { permission: payload.permission } : {}),
    ...(payload.question ? { question: payload.question } : {}),
    ...(payload.reply ? { reply: true } : {}),
  }) };
  const sent = isDelegatedToLiveDaemon()
    ? sendNotifyViaRemoteDaemon(notifyPayload)
    : client ? sendNotifyToPhones(client, notifyPayload) : false;
  if (sent) {
    mobileNotifyDeduper.recordSent(payload.sessionId, payload.kind, now, payload.eventId);
    const portrait = notifyPayload.sender ? notifyPayload.sender.avatar?.kind ?? 'id-only' : 'no-sender';
    log.debug(`mobile notify sent: session=${payload.sessionId.slice(0, 8)} kind=${payload.kind} inputPortrait=${portrait}`);
  }
  return sent;
}

function sendNotifyToPhones(target: PeerLinks, payload: NotifyPayload): boolean {
  const sent = target.sendNotify(payload);
  const covered = primaryUsesEncryptedTransport ? agentNetNotifyCoverage() : null;
  const legacy = covered && target === client ? compatibilityConnection?.() ?? null : null;
  if (!covered || !legacy) return sent;
  let extra = false;
  const phones = [...new Set([...knownMobileDeviceIds(), ...agentNetListedPhones()])];
  for (const copy of notifyOutsideAgentNet(payload, sent, covered, phones, target.getSelfDeviceId())) {
    extra = legacy.sendNotify(copy) || extra;
  }
  if (extra) log.debug(`mobile notify also sent on the Device Link relay for phones Agent-Net does not reach`);
  return sent || extra;
}

export function sendMobileBotGroupNotify(payload: {
  groupId: string;
  title: string;
  body: string;
  eventId: string;
  generation?: number;
  teammateBotId?: string;
  teammateAvatar?: NotificationAvatar;
}): boolean {
  if (!isDelegatedToLiveDaemon() && !client) return false;
  if (payload.generation !== undefined && payload.generation !== mobileNotifyGeneration) return false;
  const selfDeviceId = getSelfDeviceId();
  if (!selfDeviceId) return false;
  const key = `bot-group:${payload.groupId}`;
  const now = Date.now();
  if (!mobileNotifyDeduper.shouldSend(key, 'needs-reply', now, payload.eventId)) return false;
  const notifyPayload = buildBotGroupNotifyPayload({
    groupId: payload.groupId,
    title: payload.title,
    body: payload.body,
    selfDeviceId,
    eventId: payload.eventId,
    ...(payload.teammateBotId ? { teammateBotId: payload.teammateBotId } : {}),
    ...(payload.teammateAvatar ? { teammateAvatar: payload.teammateAvatar, ...notificationAvatarOptions() } : {}),
  });
  const sent = isDelegatedToLiveDaemon()
    ? sendNotifyViaRemoteDaemon(notifyPayload)
    : client ? sendNotifyToPhones(client, notifyPayload) : false;
  if (sent) mobileNotifyDeduper.recordSent(key, 'needs-reply', now, payload.eventId);
  return sent;
}
