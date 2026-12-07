import { trackMobileNotification, mobileNotificationDismissalBatch, acknowledgeMobileNotificationDismissals, onMobileNotificationDismissalsChanged } from './notificationDismissalHost.js';
import { RemoteControlConsent, REMOTE_CONTROL_CONSENT_CHANNEL, consentDeviceName } from './remoteControlConsent.js';
import { promptRemoteControlConsent } from './remoteControlConsentPrompt.js';
import { PROVIDER_SHARE_AVAILABILITY_CAPABILITY, readShareAvailabilityCatalog } from './providerShareAvailability.js';
import { isShareAvailabilityRead, projectShareAvailabilityRead } from './providerShareAvailabilityModels.js';
import { pluginDeviceSync } from '../cindy-brain/index.js';
import { PLUGIN_SYNC_CHANNEL } from '../cindy-brain/deviceSyncSlot.js';
import { PluginSyncAccess } from './pluginSyncAccess.js';
import { GITHUB_PLUGIN_ORIGIN_CAPABILITY } from '../../shared/githubReadInvoke.js';
import { getDesktopRemoteTerminalService } from '../terminal/remoteTerminalService.desktop.js';
/**
 * device-link host —— 跨设备远程控制的 main 进程接线层。
 *
 * 职责(对齐 heartbeatService 的纯 host 风格):
 *  - 把 @cindy/device-link 的 DeviceLinkClient 接入 authManager / ws / 系统信息
 *  - 登录后自动连 relay,登出即断;token 取现值,过期由 getToken 内部 refresh
 *  - presence / 连接状态变化广播给 renderer(设置页实时刷新)
 *  - 「允许被控」开关的读写入口(落盘 + 实时 presence-set)
 *  - 被控端:接线入站隧道 dispatch(link-open / invoke / push 转发)
 *  - 控制端:remoteInvoke / openLink / closeLink + push 帧 re-broadcast 给 renderer
 */

import os from 'node:os';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import type { AgentIslandSessionSnapshot } from '../../shared/agentIsland.js';
import { createTaskActivityPublisher, projectHostTaskActivity } from './taskActivity.js';
import { serverApiFetch, ServerApiError } from '../serverApiClient.desktop.js';
import { tryPeerInvoke, stopFilePeers, stopFilePeerStreams, setFilePeerStreamTransport } from './filePeer';
import { desktopDirectRuntime } from './directLink';
import { assertBackgroundLinkAccepted, linkOpenCapabilities } from './backgroundLink';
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
import { app, session } from 'electron';
import type WebSocket from 'ws';
import {
  DeviceLinkClient,
  RoutedDeviceLinkClient,
  type DeviceLinkClientOptions,
  DL_REMOTE_TERMINAL_CHANNEL,
  FILE_PEER_CHANNEL,
  isProviderSharePeer,
  isScopedPeer,
  parseSharedTaskPeer,
  parseProviderSharePeer,
  probeSharedTaskHost,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  sharedTaskTopics,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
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
  type NotifySender,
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
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { setDirectoryThrottleOwnerSource } from './directoryThrottle.js';

// 目录限流账本按 owner 分桶:登记当前账号的桶身份来源,让 deviceLinkApiFetch 的
// 检查与 handleListDevices 的记账落在同一个桶里(Codex review #9360)。
setDirectoryThrottleOwnerSource(activeOwnerScopeKey);
import { createLogger } from '../logger';
import { markStartupMilestone } from '../startupTimeline';
import { onQuit } from '../lifecycle';
import { getCurrentDbClientUserId } from '../localDb/client/current';
import { isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry';
import { currentLinkTraffic, flushLinkTraffic } from './linkTraffic.desktop';
import { openLinkWebSocket } from './linkWebSocket.desktop';
import {
  DeviceLinkOwnershipArbiter,
  createSqliteExclusiveFileLock,
  type OwnershipLock,
} from './ownership';
import { DEVICE_LINK_PUSH } from '../../shared/deviceLinkIpc';
import type { DeviceLinkIdentityConflict, DeviceLinkPeerLinksSnapshot } from '../../shared/deviceLinkIpc';
import { createPeerLinksPushScheduler } from './peerLinksPush';
import {
  createTransportTimeoutReopenLoop,
  routeLinkCloseForReopen,
  shouldAbortTransportTimeoutReopen,
} from './transportTimeoutReopen';
import {
  forgetLastKnownDeviceName,
  normalizeCachedDeviceName,
  onDeviceLinkSettingChanged,
  readDeviceLinkSettings,
  readLastKnownDeviceNames,
  rememberLastKnownDeviceName,
  updateDeviceLinkSetting,
  writeDeviceLinkSetting,
} from './settings-store.desktop';
import { keepAwakeController } from './power-blocker';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { createDnsFallbackLookup } from './dnsFallbackLookup';
import {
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
import { startSharedTaskRuntime, stopSharedTaskRuntime, authorizeSharedTaskTransportRequest } from './sharedTaskRuntime.js';
import { startProviderShareRuntime, stopProviderShareRuntime } from './providerShareRuntime.js';
import { refreshProviderShareHost, ownedProviderShareGuestAccess } from './providerShareHost.js';
import { normalizeAgentNetReportedName, providerShareGuestPeer, providerShareHostPeer, shortDeviceRef } from '@cindy/device-link';
import { tapRemoteModelCatalogChange } from './broadcast-tap.js';
import { broadcast } from './windowBroadcast.js';
export { broadcast };
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog.js';
import { handleProviderMetadataSourcePush, invokeProviderMetadataContinuity, invalidateProviderMetadataContinuity, onProviderDirectoryDenied, onProviderMetadataDenied, isTemporaryProviderMetadataFailure } from './providerMetadataContinuity.js';
import { retireControlOffRetention } from './controlOffRetention.js';
import { bumpDeviceAccessGeneration, noteControllerAccessAllowed, syncRemoteControlAccessGeneration } from './remoteControlAccess.js';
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
import { crossRegionInvoke, isCrossRegionProviderShareTarget } from './providerShareCrossRegion.js';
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
import { bindAgentNetSharing, stopAgentNetSharing, agentNetSharingRoute, agentNetProviderShareRoutes, wakeAgentNetSharing } from './agentNetSharing.js';
import { installAgentNetSharingPolicy } from './agentNetSharingPolicy.js';
import {
  isLinkedProviderShareConnecting, linkedProviderShareAdmission, linkedProviderShareSessionSocket,
  onLinkedProviderShareSocketState, setLinkedShareControlTransport, waitLinkedProviderShareSocket, wakeLinkedProviderShares,
} from './agentNetLinkedShares.js';
import { createLinkedShareUpgradeController, type LinkedShareUpgradeController } from './linkedShareUpgrade.js';
import { isAgentNetActive, agentNetTransportCapabilities, agentNetAllowsLegacy, agentNetRequiresEncryption, createAgentNetOrLegacySocket, noteAgentNetIdentityRefused, noteOfficialAgentNetRemoved, rejoinOfficialAgentNet, agentNetSelectionKey, agentNetShouldUseLegacyPeer, agentNetShouldProbeLegacyPeer, agentNetPeerSnapshot, agentNetPeerRoutes, agentNetSupportsPeer, agentNetKnowsPeer, lastAgentNetAttestationRejection, onAgentNetAttestationAccepted, onAgentNetColdStartAttestationFailed, onAgentNetDirectoryChange,
  agentNetTransportAttestation, verifyAgentNetTransportAttestation, agentNetPrefersPrimary, useAgentNetSessions, agentNetSession,
  agentNetPeerRoute, agentNetRelayStalled, agentNetPeerConnectedAt, connectAgentNetSessionPeer, agentNetPeerState, agentNetNotifyCoverage, agentNetListedPhones, agentNetNetworkChanged, agentNetRelayConnected, onAgentNetRelayChange, onAgentNetPathChange, agentNetRelayRoute, setAgentNetDuplicateIdentityCooldown, setAgentNetPendingScopedSocket } from './agentNetRuntime.js';
import { AgentNetSessionLinks, agentNetSessionLane, outboundOnSession, routeSessionPeers, type PeerLinks } from '@cindy/agent-net';
import { ensureInvokeLinkReady, invokeWithClosedLinkRecovery, requiresSessionLink } from './linkRecovery';
import { noteLocalNetworkControlEnabled, noteLocalNetworkRelayOnlyPeers, onLocalNetworkGranted } from '../local-network/index.js';
import { invalidatePluginOauth } from '../plugin-oauth/runtime.js';
import {
  createResponsivenessTracker,
  isDeviceResponsivenessProbeEligible,
  isProviderShareHostProbeEligible,
  OPEN_LINK_OBSERVATION_CHANNEL,
  type DeviceResponsivenessTracker,
} from './responsivenessTracker';

// register.ts 从 device-link/index 导入 setBusyProbe;改用 busyReporter 后在此 re-export 保持其导入不变。
export { setBusyProbe };

const log = createLogger('device-link');
let linkedShareUpgrade: LinkedShareUpgradeController | null = null;
let offLinkedShareSocketState: (() => void) | null = null;
let canUpgradeLinkedShareBackgroundLink: (peer: string) => boolean = () => false;
// relay 建连专用的 DNS 回退(成功缓存 / 失败与慢解析回退最近成功地址)。
const relayDnsLookup = createDnsFallbackLookup({ log });

// device-link 独立部署后的 relay 地址:走运行期端点清单(烘焙值已含 dev fallback
// localhost:3335)。惰性函数而非模块级常量——远程清单在 app.ready 内解析。
// 注意:不回退到 apiBaseUrl —— device-link 已从主 server 摘除,主 server 没有这组端点。
const WS_PATH = '/api/device-link/ws';

/** 官方中转的 WebSocket 地址:主连接走自建中转时,跨账号 peer 仍连这里。 */
function officialWsUrl(): string {
  return officialDeviceLinkApiBase().replace(/^http/, 'ws') + WS_PATH;
}

/** 跨账号 peer 是否在独立连接上;官方线路下只有一条连接。 */
function hasSeparateCrossAccountConnection(): boolean {
  return !!client && client.crossAccountConnection() !== client;
}

/** relay REST base(media presign / devices 等);供 mediaTransfer / ipc 复用。 */
export function deviceLinkApiBase(): string {
  // 自建中转(docs/self-hosted-relay-plan.md)时指向用户自己的中转,否则走官方清单。
  return resolveDeviceLinkApiBase();
}

type DeviceDirectoryResponse = {
  devices?: DeviceView[];
  /**
   * Only one hybrid discovery leg answered: the rows are fresh but its absence
   * proves nothing (a device that lives only on the other leg would look gone).
   */
  partial?: boolean;
  /**
   * Complete encrypted-only directory covers only a transport subset, not the full account.
   */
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

/**
 * renderer 的设备列表刷新同样来自权威目录。把最新响应同步进被控提示元数据，
 * 让 REST 改名/清空无需等待 presence 或 relay 重连；last-known 落盘仍由 IPC
 * reconcile 负责，避免同一目录响应重复排队写入。
 */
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

/**
 * Renderer 主动刷新设备列表时也会拿到同一份权威目录。复用这份快照补齐当前
 * relay 连接代的 peer 视图，避免自动刷新失败后必须等下一次重连才同步词典。
 */
export function applyControllerPresenceListSnapshot(
  devices: readonly ControllerPresenceDirectoryDevice[],
  requestEpoch: number,
): Map<string, ControllerPresenceEvidence> {
  const evidence = new Map<string, ControllerPresenceEvidence>();
  if (linkTornDown || !client || client.getStatus() === 'stopped') return evidence;
  const signalingOnline = client.getStatus() === 'online';
  applyControllerPresenceDirectorySnapshot({
    devices,
    requestEpoch,
    selfDeviceId: client.getSelfDeviceId(),
    // A fresh REST row is permission evidence even while signaling is reconnecting;
    // stale rows never reach this adapter, and explicit stop/teardown is above.
    updatePresenceState: signalingOnline,
    freshness: controllerPresenceFreshness,
    getOnline: (deviceId) => presenceOnlineByDevice.get(deviceId),
    setOnline: (deviceId, online) => presenceOnlineByDevice.set(deviceId, online || hasOfflineDirectPath(deviceId)),
    forgetOnline: (deviceId) => { if (!hasOfflineDirectPath(deviceId)) presenceOnlineByDevice.delete(deviceId); },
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
      client?.noteRemoteControlEnabled(deviceId);
      presenceOnlineByDevice.set(deviceId, true);
      presenceAvailableByDevice.set(deviceId, true);
      presenceControlDisabledByDevice.delete(deviceId);
    },
    onPeerControlDisabled: (deviceId) => {
      client?.noteRemoteControlDisabled(deviceId);
      presenceOnlineByDevice.set(deviceId, true);
      presenceAvailableByDevice.set(deviceId, false);
      presenceControlDisabledByDevice.add(deviceId);
      retireControlOffRetention(deviceId);
    },
    onPeerControlEvidence: (deviceId, item) => evidence.set(deviceId, item),
    onPeerBecameOnline: (deviceId, platform) => {
      if (isMobilePlatform(platform)) handleMobilePeerOnline(deviceId);
      else handleDesktopPeerOnline(deviceId);
      replayActiveSubscriptions('directory-online', deviceId);
      emitConnectivitySignal({ kind: 'peer-online', deviceId });
    },
  });
  return evidence;
}

function seedControllerDisplayNamesFromLastKnown(): void {
  seedControllerDisplayNamesFromCache(
    readLastKnownDeviceNames(),
    controllerDisplayNameFreshness,
    setControllerDisplayNameAndFollow,
  );
}

/**
 * presence 是增量流，新建连接不会收到已在线设备的历史快照；每个 relay 连接代
 * 上线时从现有设备目录补齐展示名与 peer 状态，让已在线桌面立即交换词典、
 * 已在线手机立即收到只读投影。
 */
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
        // The SSH access target reuses a complete list instead of reading its own (sshAccessTargetCore.ts membership);
        // the controller marks the hosts of devices that left the account unavailable (sshAccessController.ts).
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
    // 目录补齐是 best-effort；失败时展示名仍有回退，peer 状态仍可由后续 presence 补上。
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

// 业务看到的链路客户端：按对端走 Agent-Net 会话或 Device Link（packages/agent-net/src/session/peerLinks.ts）。
let client: PeerLinks | null = null;
/** 另一台电脑在用本机设备身份的判定(deviceIdentityConflict.ts)；服务初始化时创建。 */
let identityConflictMonitor: DeviceIdentityConflictMonitor | null = null;
/** 主连接是 Agent-Net 且允许旧连接时的 Device Link 中转连接（手机推送补发用，sendNotifyToPhones）。 */
let compatibilityConnection: (() => DeviceLinkClient | null) | null = null;
let stopSharingPolicy: (() => void) | null = null;
// This describes the installed physical transport, independently of preferences
// which can change while a replacement host/socket is still being prepared.
let primaryUsesEncryptedTransport = false;
let primaryTransportAttempt = 0;
/**
 * 主连接是 Agent-Net、它和中转的连接断开超过 AGENT_NET_RELAY_ISSUE_MS：连接本身还在（直连的电脑照常），但不直连的设备和手机推送
 * 暂时不通。设置页按连接问题说明（原来一直显示已连接，2026-11-17 审查）；中转连上马上撤掉。Agent-Net 关着时不会出现。
 */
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
      /* isolate connectivity wake listeners */
    }
  }
}

/** Subscribe to OS network/proxy changes, relay reconnects, and peer online events. */
export function onDeviceLinkConnectivitySignal(
  listener: (signal: DeviceLinkConnectivitySignal) => void,
): () => void {
  connectivitySignalListeners.add(listener);
  return () => {
    connectivitySignalListeners.delete(listener);
  };
}

/** Fast in-memory check whether a remote execution device is currently reachable. */
export function isDeviceLinkPeerOnline(deviceId: string): boolean {
  if (!deviceId || isAppSessionBoundaryPending()) return false;
  return presenceOnlineByDevice.get(deviceId) === true || hasOfflineDirectPath(deviceId);
}

/** UI readiness follows authenticated usable data, independently of relay status. */
export function getDirectDataDeviceIds(): string[] {
  if (isAppSessionBoundaryPending()) return [];
  // A direct peer is usable UI state only when the target's current data path
  // also passes presence/revocation/local-disable verification. Path readiness
  // alone must not resurrect a disabled or revoked target for the renderer.
  return projectDirectDataDeviceIds([...directDataPeers], isDeviceDataPathAvailable);
}
onProviderDirectoryDenied(() => {
  broadcast(DEVICE_LINK_PUSH.DEVICE_DIRECTORY_INVALIDATED, {});
});
onProviderMetadataDenied(target => {
  const share = parseProviderSharePeer(target);
  const deviceId = share?.role === 'host' ? `share:${share.shareId}` : target;
  // Existing result metadata and local push, not a new wire permission or a link close.
  broadcast(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId, channel: 'maker:provider:changed',
    payload: { providerContinuity: { stale: true, remainingMs: 0 } } });
  if (!parseModelCatalogKey(target)) tapRemoteModelCatalogChange(target, 'maker:provider:changed', false);
});
let providerShareDirectTargetActive: (peer: string) => boolean = () => false;

/** Injects the remote-agent controller's live/retained direct-executor target check without creating a module cycle. */
export function setProviderShareDirectTargetActiveCheck(check: ((peer: string) => boolean) | null): void {
  providerShareDirectTargetActive = check ?? (() => false);
}

// Local IPC metadata, never accepted from a push payload or sent over the wire.
const sharedHostStreams = new Map<string, { streamId: string; epoch: number }>();
let sharedHostSourceEpoch = 0;

/**
 * transport-timeout 重开循环(控制端):被控端瞬时重置后 relay/presence 都不会
 * 再来事件,一次 openRemoteLink 失败就放弃会让在途回包与实时订阅长期挂起。
 * 退避重试 + per-device 去重,终止于:成功 / 撤权 / 待命态 / relay 离线(断线后
 * 由 presence 闪断路径接管恢复) / 次数耗尽(用户下次打开远程视图惰性重建)。
 */
const transportTimeoutReopen = createTransportTimeoutReopenLoop({
  // Local Main→Renderer projection only; the relay and neighboring peers remain online.
  onReset: (deviceId) => broadcast(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId }),
  onReopened: (deviceId) => broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId }),
  reopen: async (deviceId) => {
    await openRemoteLink(deviceId);
    // link 重建成功后定向补一次订阅重放:transport-timeout 场景被控端保留了
    // 订阅状态,重放是幂等 no-op;before-link 死锁场景(link-accept 曾丢失)
    // 被控端可能从未提交过订阅(幽灵订阅防护),不补就只恢复了链路、缺推送流。
    replayActiveSubscriptions('link-reopen', deviceId);
  },
  // 授权边界见 shouldAbortTransportTimeoutReopen 注释:刻意**不看**
  // revokedControllers——那是「对方不再允许控制本机」,与本机主动控制对方
  // 无关;互控且仅反向撤权时重建必须照常。目标侧撤销本机控制权由入站
  // link-close('revoked') 经 routeLinkCloseForReopen 的永久关闭分支终止循环。
  shouldAbort: (deviceId) =>
    shouldAbortTransportTimeoutReopen({
      clientOnline: isDelegatedToLiveDaemon()
        ? daemonEdgeState?.connected === true
        : client !== null && client.connectionFor(deviceId).getStatus() === 'online',
      isOwner: isDelegatedToLiveDaemon() || arbiter === null || arbiter.isOwner(),
      // 与 openRemoteLink 的 fail-closed 门同源(#1408):本机已对该设备关闭控制
      // 时不重建,避免把被禁用的链路反复拉起又失败空转。
      controlDisabledLocally: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
      // 方向证据每次尝试前复查:退避等待期间用户可能退掉最后一个订阅 / 关掉窗口
      // (review P1)。
      hasOutboundControlIntent: hasOutboundControlIntent(deviceId),
    }),
  log: {
    info: (msg) => log.info(msg),
    warn: (msg) => log.warn(msg),
  },
});
let arbiter: DeviceLinkOwnershipArbiter | null = null;
let observedAuthRealm: ReturnType<typeof authManager.getActiveAuthRealm> | null = null;
let authRealmReconnectGeneration = 0;
let unsubscribeAuthState: (() => void) | null = null;
let unsubscribeAccessTokenRefresh: (() => void) | null = null;
/** 按 userId 缓存文件锁;换账号或登出时释放 */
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
  // Worker takeover closes the main-side localDb connection and clears
  // localDb.getCurrentUserId(). The lifecycle DbClient owner remains authoritative
  // until logout/account switch, so the ownership lock must follow that identity.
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
/**
 * 本机是否仍在控制该设备 —— 重开链路的**方向判据**(trigger 与每次重试共用)。
 *
 * 两项证据任一成立即算:
 * - 出站订阅:常态判据(本机订阅了它的 topic = 本机在控制它);
 * - 在途出站业务请求:订阅可能先于回包被退掉(用户关掉最后一个会话视图而 invoke
 *   还没回包),此时迟到的可靠 invoke-result —— 尤其大结果无法回退成单帧 legacy
 *   —— 仍需重开链路才能交付。
 *
 * 两项都只反映出站方向:被控端方向的入站请求不在 client 的 pending 里,纯被控端
 * 方向不会被误判成「该重开」;在途 link-open 也刻意不算(重建动作本身就是发
 * link-open,算进来会自我论证)。
 */
function hasOutboundControlIntent(deviceId: string): boolean {
  if (!client) return false;
  // 用户显式断开出站控制后一票否决:残留的在途请求(走 legacy 路径的不在可靠
  // pending 里,不会被 abandonReliablePending 清掉)与残留订阅都不得把链路拉回来
  // (review P1)。openLink 是「意图续新」,client 侧会自动清除该标记。
  if (client.isOutboundExplicitlyClosed(deviceId)) return false;
  if (snapshotSubscriptions(deviceId).length > 0) return true;
  return client.hasPendingRequestsTo(deviceId);
}

/**
 * ownership 接管后的重建补发:接管前到达的 before-link 帧那时会被 shouldAbort
 * (非持有者)挡掉,而对端未必再发帧。对本机仍在控制、且 link 确实未就绪的设备各
 * 触发一次收敛循环;循环自带 per-device 去重,已在跑的不受影响。
 */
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
/**
 * 持有者已生效的授权快照(允许被控开关 + 撤销名单)。用于检测**其它实例**改写共享
 * settings 文件(被动实例的设置页也能改授权,见 settings-store 多实例语义):持有者
 * 每 5s 对比快照,变化则补发 presence / 踢断新撤销的控制端。非持有者恒为 null。
 */
let appliedSettingsSnapshot: {
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean;
  remoteTerminalEnabled: boolean;
  revokedControllers: string[];
} | null = null;
/**
 * 「保持电脑唤醒」已应用基线。与被控授权不同:keepAwake 是**每个进程各自持有**一个
 * blocker、与 relay 持有权无关,故所有实例(含被动实例)都要跟随共享 settings 的改写
 * —— 否则在 A 实例关掉开关后,B 实例仍持有 blocker,机器不休眠而 UI 显示已关。
 * 初始化时设为盘上初值,本实例自己改写时即时更新,轮询检测外部实例的改写。
 */
let appliedKeepAwake: boolean | null = null;
let appliedRemotePowerControlEnabled: boolean | null = null;
/** 退出路径的持有权 DELETE 完成信号:sync 阶段发起,async 阶段 disposer await(见 onQuit 注释) */
let pendingQuitOwnershipRelease: Promise<void> | null = null;
type OpenLinkWaiter = { guard?: () => void };
type OpenLinkInFlightEntry = {
  promise: Promise<LinkAcceptPayload>;
  waiters: Set<OpenLinkWaiter>;
};
const openLinkInFlight = new Map<string, OpenLinkInFlightEntry>();
/** 对端已对本机撤权：自动 recover/probe 不得再 openLink；用户显式重试可清掉。 */
const revokedByRemote = new Set<string>();
let peerAccessRevision = 0;

/** Cache partitions for model location discovery also change when an explicit reopen succeeds. */
export function getPeerAccessRevision(deviceId?: string): string {
  if (deviceId === undefined) return String(peerAccessRevision);
  return `${getRemoteLinkCloseEpoch(deviceId)}:${revokedByRemote.has(deviceId)}`;
}

/** The peer has withdrawn this computer's outbound access. Independent of inbound control. */
export function isAccessRevokedByPeer(deviceId: string): boolean {
  return revokedByRemote.has(deviceId);
}
const orcaCatalogAuthority = createOrcaCatalogAuthority({
  readClient: () => client,
  targetAllowed: deviceId => deviceId !== client?.getSelfDeviceId() && isPeerControlAvailable(deviceId) &&
    !revokedByRemote.has(deviceId) && !readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
});

export const captureOrcaCatalogAuthority = orcaCatalogAuthority.capture;
const presenceAvailableByDevice = new Map<string, boolean>();
/** Optional remote desktop flag from the latest online presence (absent on legacy peers/relays). */
const presenceRemoteDesktopByDevice = new Map<string, boolean>();
/** Sticky explicit control-off evidence until a new online+enabled authority arrives. */
const presenceControlDisabledByDevice = new Set<string>();
/**
 * 「目标设备无响应」熔断(弱网 / 对端卡死时收敛请求风暴,见 responsivenessTracker)。
 * 随 initDeviceLinkService 创建;null(极早期)时门禁直通,不影响行为。
 */
let responsivenessTracker: DeviceResponsivenessTracker | null = null;
/** 熔断探测的周期 tick(单飞探测由 tracker 内部的退避窗口控制,这里只是驱动时钟)。 */
let responsivenessProbeTimer: ReturnType<typeof setInterval> | null = null;
const RESPONSIVENESS_PROBE_TICK_MS = 5_000;
const PEER_BUSINESS_ACTIVE_WINDOW_MS = 5_000;
let readPeerBusinessReceivedAgoMs: ((deviceId: string) => number | null) | null = null;

/** 对端最近是否仍在持续向本机送达业务帧/分片(慢网大回包堵在队头时区分「慢但活着」与真实失联)。 */
export function isPeerDeliveringBusinessTraffic(
  deviceId: string,
  maxAgeMs = PEER_BUSINESS_ACTIVE_WINDOW_MS,
): boolean {
  if (!client || linkTornDown || isAppSessionBoundaryPending()) return false;
  const ago = readPeerBusinessReceivedAgoMs?.(deviceId) ?? null;
  return ago !== null && ago <= maxAgeMs;
}
/**
 * 词典同步的对端选择只看「在线 + 是桌面」,不看 remoteControlEnabled ——
 * push 帧不属于 relay 的控制类帧,自己设备之间同步词典不该要求对方开放被控。
 */
/**
 * 本机**作为控制端**声明的端到端能力(append-only)。`openLink` 与 `subscribe` 两处
 * 必须用同一份 —— 只在一处声明会让另一条路径静默降级(mobile 侧 review 实测过这个坑)。
 */
const CONTROLLER_CAPABILITIES = [
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
  // 桌面控制桌面时同样收微批:批的收益是**relay 帧数**,只要有一个控制端不支持,
  // 被控端就得为它保留逐帧流,聚合出站速率照旧能招来 1013 并连带踢掉已启用微批的
  // 手机(review P1)。拆包在 main 完成(见 onFrame 的批分支),renderer 的既有
  // maker:event 订阅者零改动。
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  // renderer 认识「待切到插件引擎」的意图(makerChatStore.normalizeAgentSwitchIntent)。
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  // renderer 只用 resolvedContent 显示工具结果(makerChatStore tool_result / tool_result_full),
  // 事件里的 data.fullText / summary 是同一正文的重复副本,被控端对声明者省掉。
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  // 订阅重放后重读仍在显示的远程任务的最新页(useRemoteSessionSync);被控端因此把重连前
  // 已读且折叠的任务保持折叠到重读完成,离线积压不留历史详情。
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  // 展开运行中的组时，超过 256 KB 的普通工具结果只收开头加截断标记(用户能看出的变化，
  // 结束后本来也只剩落库的 8 KB)。卡片、媒体、过程媒体、MCP App 与非详情工具照旧收全文。
  CONTROLLER_CAPABILITY_TOOL_RESULT_LIVE_LIMIT_V1,
  // 供应商分享：受邀者连分享者电脑时声明，分享者只接受声明了它的控制端。
  PROVIDER_SHARE_RELAY_CAPABILITY,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  GITHUB_PLUGIN_ORIGIN_CAPABILITY,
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

/**
 * 发送门禁判据:**当代 presence 已明确宣告**该设备离线(供 dispatch 的
 * invoke-result outbox 全量轮跳过盲发,见 setDispatchPresenceOfflineCheck)。
 *
 * 刻意只读当代视图、不做任何跨连接代的记忆:
 * - presence-changed 是**只发给当时在线设备的增量广播,新连接没有全量重放**
 *   (mobile 侧同一结论已固化在 presenceRecovery.resetPresenceAvailabilityForConnection
 *   的注释里)。断线期间恢复上线的设备,重连后不会有任何 presence 帧来纠正一条
 *   转存下来的 offline 结论——跨代保留会把它永久挡在门外,拿不到订阅与在途回包。
 * - 因此门禁的作用域被限定为「同一连接代内、presence 已明说离线」这一段:视图为空
 *   (刚重连、尚无首帧 presence)一律 fail-open。它是减量优化,不是安全边界。
 */
function isPresenceExplicitlyOffline(deviceId: string): boolean {
  return presenceOnlineByDevice.get(deviceId) === false && !hasOfflineDirectPath(deviceId);
}

/** Existing bounded data-plane availability, never a new offline authorization. */
export function hasOfflineDirectPath(deviceId: string): boolean {
  return !isAppSessionBoundaryPending() && client?.hasOfflineDirectPath(deviceId) === true;
}

/** A stale REST row may claim online only when this target's current data path is verified. */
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
    offlineDirect: client?.hasOfflineDirectPath(deviceId) === true,
    presenceAvailable: presenceAvailableByDevice.get(deviceId),
    revoked: revokedByRemote.has(deviceId),
    locallyDisabled: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
  });
}

/** Last verified availability; unknown is not an explicit refusal. */
export function isPeerControlAvailable(deviceId: string): boolean {
  return !isAppSessionBoundaryPending() && presenceAvailableByDevice.get(deviceId) !== false
    && !presenceControlDisabledByDevice.has(deviceId);
}

/** Current presence authority for one target, separate from UI display projections. */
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

/** True when a presence delta landed after a directory request started. */
export function isPresenceFreshAfterRequest(deviceId: string, requestEpoch: number): boolean {
  return (controllerPresenceFreshness.epochByDevice.get(deviceId) ?? 0) > requestEpoch;
}

const presenceNameByDevice = new Map<string, string>();
let unsubscribeDictionaryChanged: (() => void) | null = null;

/**
 * 用户撤销过访问权限的设备,同样不参与词典同步 —— 撤销的意图是「不再跟这台设备
 * 交换数据」,不只是「不许它操作我」。
 */
function isDeviceRevoked(deviceId: string): boolean {
  return readDeviceLinkSettings().revokedControllers.includes(deviceId);
}

/**
 * 「允许我的其他设备 SSH 到这台电脑」的被控端(ssh-access/sshAccessTargetCore.ts)。随设备互联服务创建一次，
 * 随连接持有权启停；登出时清空本机 authorized keys 里这个 profile 的那一段。
 */
let sshAccessTarget: SshAccessTarget | null = null;

/**
 * 同一能力的控制端(ssh-access/sshAccessController.ts):同账号电脑宣布对本机开放 SSH 后，登记本机专用公钥，
 * 在「SSH 远程主机」和终端别名里维护那台设备。只在持有连接的实例上运行，换账号时丢弃在途工作。
 */
let sshAccessController: SshAccessController | null = null;

/**
 * A device's name changed (directory, presence, the cached names at start): the remote-control banner shows it, and
 * the SSH access controller moves that device's host and terminal alias to the new name.
 */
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

/** The account's device ids for the SSH access membership check; a partial (one-leg) answer proves nothing. */
async function readSshAccessDeviceDirectory(): Promise<readonly string[] | null> {
  const scope = activeOwnerScopeKey();
  const result = await deviceLinkApiFetch<DeviceDirectoryResponse>('/api/device-link/devices', { timeoutMs: 10_000 });
  if (scope !== activeOwnerScopeKey() || isAppSessionBoundaryPending() || result.partial === true || !Array.isArray(result.devices)) return null;
  return result.devices.map((device) => device.deviceId);
}

const remoteControlConsent = new RemoteControlConsent({
  scope: activeOwnerScopeKey,
  app: getControllerApp,
  eligible: peer => !!client && client.getStatus() === 'online' && !isAppSessionBoundaryPending() &&
    !isScopedPeer(peer) && peer !== client.getSelfDeviceId() && !isDeviceRevoked(peer) && !revokedByRemote.has(peer) &&
    presenceOnlineByDevice.get(peer) === true && !isMobilePlatform(getControllerPlatform(peer)),
  enabled: () => readDeviceLinkSettings().remoteControlEnabled,
  send: (peer, frame) => client?.sendPush(peer, REMOTE_CONTROL_CONSENT_CHANNEL, frame),
  prompt: async (peer, purpose, signal) => {
    const { getDeepLinkMainWindow } = await import('../deepLink.js');
    return promptRemoteControlConsent(getDeepLinkMainWindow(), consentDeviceName(presenceNameByDevice.get(peer), peer), purpose, signal);
  },
  enable: assertCurrent => setRemoteControlEnabled(true, assertCurrent),
});

/** The calling task waits for the target's local decision, then may retry its original operation. */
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

/**
 * relay 连续报 auth-failed 时,两次主动 refresh 之间的最小间隔。
 * refresh 是 token-rotating 端点,不节流会在「refresh 成功但 relay 仍拒」的
 * 异常态下每 30s 轮换一次 token(重连退避上限),白烧凭证。
 */
const RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS = 60_000;
let lastRelayAuthRecoveryAt = 0;
/**
 * 节流窗内又来了 auth-failed 时补排的延迟自救 timer。
 * client 的 setConnectionIssue 对同类 issue 去重、不重复通知订阅者——节流窗内
 * 直接 return 而不补排的话,窗口过后再没有任何入口重新进入自救,退回无限 401。
 */
let relayAuthRecoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * relay 明确拒绝鉴权(401 / TOKEN_EXPIRED)时的自救:getToken 在内存 access token
 * 未清时不会触发 refresh,会一直拿过期 token 重连死循环(日志里刷 401 而用户无感知)。
 * 这里主动 refresh 一次:成功通知会立即用新 token 重连(也覆盖延迟重试);确定性失效则由
 * refresh 路径自己走会话过期出口(清会话 + 弹重登),auth 监听随后会停掉本服务。
 * 只有 issue 刚转为 auth-failed 的那次调用算新的 401 证据;节流窗后的延迟自救只复查
 * issue 仍在,断网期间 issue 不会被清除,不能把旧 401 当成新证据去提前快速续期。
 */
function recoverFromRelayAuthFailure(crossAccount = false, freshRejection = true): void {
  // 自建中转拒绝的是中转凭证,与 Cindy 账号无关:不刷新、不轮换账号 token。
  // 界面经 connection issue 提示「已被移出中转」,由用户重新加入或切回官方。
  // 跨账号连接始终走官方中转,用的是账号 token。
  if (!crossAccount && activeSelfHostedRelay()) return;
  const connection = () => (crossAccount ? client?.crossAccountConnection() : client);
  const now = Date.now();
  const elapsed = now - lastRelayAuthRecoveryAt;
  if (elapsed < RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS) {
    // 节流窗内:补排剩余窗口后的延迟自救(只留一个 timer),否则同类 issue 去重
    // 会让自救在首次尝试后永久停摆。
    if (relayAuthRecoveryRetryTimer === null) {
      relayAuthRecoveryRetryTimer = setTimeout(() => {
        relayAuthRecoveryRetryTimer = null;
        // 延迟期间可能已自愈(issue 清除),避免一次多余的 token 轮换。
        if (connection()?.getConnectionIssue()?.kind !== 'auth-failed') return;
        recoverFromRelayAuthFailure(crossAccount, false);
      }, RELAY_AUTH_RECOVERY_MIN_INTERVAL_MS - elapsed);
      relayAuthRecoveryRetryTimer.unref?.();
    }
    return;
  }
  lastRelayAuthRecoveryAt = now;
  void authManager
    // A relay 401 proves reachability; an interface-change hint does not.
    .refresh({ serverRejectedToken: freshRejection })
    .catch((err) => {
      log.warn('relay auth recovery refresh threw (non-fatal)', err);
    });
}

/** Only revive currently owned, officially authenticated connections rejected with 401. */
function reconnectAfterAccessTokenRefresh(): void {
  if (delegatedToDaemon) {
    void syncDesktopEdgeConfigToDaemon(true);
    return;
  }
  // Read the live client synchronously: no captured client/owner may survive a
  // teardown, account transition or ownership demotion while refresh was pending.
  if (!client || linkTornDown || isAppSessionBoundaryPending() || !arbiter?.isOwner()) return;
  if (!activeSelfHostedRelay() && client.getConnectionIssue()?.kind === 'auth-failed') {
    client.connectNow('relay-auth-recovered');
  }
  const crossAccount = client.crossAccountConnection();
  // Without a separate official route, crossAccountConnection() returns client itself.
  if (crossAccount !== client && crossAccount?.getConnectionIssue()?.kind === 'auth-failed') {
    crossAccount.connectNow('relay-auth-recovered');
  }
}

function systemVersion(): string {
  const electronProcess = process as NodeJS.Process & { getSystemVersion?: () => string };
  return electronProcess.getSystemVersion?.() || os.release();
}

function wsUrl(): string {
  // WS URL 由 relay HTTP base 推(http→ws / https→wss)
  return deviceLinkApiBase().replace(/^http/, 'ws') + WS_PATH;
}

/** Host integrations that consume device-link lifecycle state. */
export interface DeviceLinkServiceOptions {
  taskActivity?: {
    getLocalTaskActivitySnapshots(): AgentIslandSessionSnapshot[];
    /** Same candidates as this computer's island counts; feeds the phone Live Activity. */
    getLocalTaskOverview(): AgentIslandSessionSnapshot[];
    getNotificationRequestIds?(sessionId: string): string[];
    subscribeTaskOverview(listener: () => void): () => void;
  };
  onUpdateRelaunchBusyChanged?: (busy: boolean) => void;
  onOnline?: () => void;
  /** Host chrome follows the same controller set as CONTROLLED_STATE. */
  onControlledStateChanged?: () => void;
}

let stopNetworkWatch: (() => void) | null = null;
/** Re-uploads this computer's phone share when the remote-control switch decides whether it counts. */
let taskActivityShareChanged: (() => void) | null = null;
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

/**
 * Process-level pushes (dictionary, plugin sync, SSH announce) are produced
 * outside dispatch, so they cannot rely on its active-client routing. While
 * the daemon owns the edge, send them over the daemon bridge instead of the
 * stopped embedded client.
 */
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

/**
 * Build revocable, remote-connection-only edge authorization for the independent
 * Cindy Remote Daemon (Scheme B-精简):
 *   1. Official or self-hosted Agent-Net V2: enrolled revocable device certificate
 *      (Ed25519/X25519, expiresAt verified, no account refresh token).
 *   2. Self-hosted V1 relay: revocable relay credential + frame-auth seed.
 *   3. Legacy official V1 relay: short-lived access token kept in daemon memory ONLY.
 * Never reads or exports `refreshToken`.
 */
export async function buildDesktopRemoteDaemonEdgeConfig(renewOfficial = false): Promise<RemoteDaemonEdgeConfig | null> {
  if (!authManager.getAuthState().isAuthenticated || isAppSessionBoundaryPending()) {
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
          const fallbackToken = allowsLegacy ? authManager.getAccessToken() : null;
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
  if (!delegatedToDaemon || !isRemoteDesktopDelegatedToDaemon() ||
      !authManager.getAuthState().isAuthenticated || isAppSessionBoundaryPending()) return;
  const renewOfficial = allowRenewal && daemonEdgeState?.issue !== 'device-removed';
  const owner = activeOwnerScopeKey();
  const selection = agentNetSelectionKey();
  const config = await buildDesktopRemoteDaemonEdgeConfig(renewOfficial);
  if (!delegatedToDaemon || !isRemoteDesktopDelegatedToDaemon() ||
      !authManager.getAuthState().isAuthenticated || isAppSessionBoundaryPending() ||
      owner !== activeOwnerScopeKey() || selection !== agentNetSelectionKey() ||
      (renewOfficial && daemonEdgeState?.issue === 'device-removed')) return;
  if (config || !agentNetAllowsLegacy()) syncEdgeConfigToRemoteDaemon(config);
}

/**
 * Hand off single-owner Device Link connection ownership between Desktop's
 * embedded client and the independent Remote Daemon so at most one process
 * registers this device identity with the relay / Agent-Net at any time.
 */
export function setDeviceLinkDelegatedToDaemon(delegated: boolean): void {
  if (delegatedToDaemon === delegated) {
    if (delegated) {
      bindDaemonInboundBridge();
      // teardownActiveLink() reset the sync service when Desktop handed the edge
      // over; the embedded arbiter will never run onAcquire in this mode.
      if (authManager.getAuthState().isAuthenticated) pluginDeviceSync.setActive(true);
      void syncDesktopEdgeConfigToDaemon();
    }
    return;
  }
  delegatedToDaemon = delegated;
  if (delegated) {
    // Release Desktop's embedded connection ownership before daemon takes over.
    void stopArbitrationAndTeardown().finally(() => {
      if (!delegatedToDaemon) return;
      bindDaemonInboundBridge();
      if (authManager.getAuthState().isAuthenticated) {
        // The takeover teardown reset plugin sync; keep installed plugins online
        // now that their frames travel over the daemon bridge.
        pluginDeviceSync.setActive(true);
        void syncDesktopEdgeConfigToDaemon(true);
      }
    });
  } else {
    attachDaemonInboundBridge(null);
    daemonOutboundLinks.clear();
    settleDaemonEdgeOnlineWaiters(false, 'Device Link delegation ended');
    daemonEdgeState = null;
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
    daemonOutboundLinks.clear();
    settleDaemonEdgeOnlineWaiters(false, 'Remote daemon upstream detached');
  } else if (wasConnected && !edge.connected) {
    noteDaemonEdgeOffline();
    daemonOutboundLinks.clear();
    presenceOnlineByDevice.clear();
    presenceAvailableByDevice.clear();
    presenceRemoteDesktopByDevice.clear();
  }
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
  // 「保持电脑唤醒」按持久化偏好在启动时应用(与登录 / relay 无关,幂等)。
  const initialSettings = readDeviceLinkSettings();
  const initialKeepAwake = initialSettings.keepAwake;
  keepAwakeController.apply(initialKeepAwake);
  appliedKeepAwake = initialKeepAwake;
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
      expectedErrors: [{ status: 404 }, { status: 405 }],
    });
    } catch (error) {
      if (!signal.aborted && error instanceof ServerApiError && [404, 405].includes(error.statusCode)) dismissalUnsupportedScope = scope;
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
  let activityEndpointUnsupported = false;
  let lastActivityUpload: { key: string; at: number } | undefined;
  const taskActivityPublisher = createTaskActivityPublisher(async signal => {
    if (activityEndpointUnsupported || activeSelfHostedRelay() || isAppSessionBoundaryPending()) return;
    const island = options.taskActivity;
    const token = authManager.getAccessToken();
    if (!island || !token || !authManager.getCurrentUserId()) return;
    // Capture both the endpoint and credential: a later account/realm switch
    // must never re-label an old host snapshot with the new account's token.
    const baseUrl = officialDeviceLinkApiBase();
    // The phone counts only tasks it can open: with remote control off this computer's tasks are
    // unreachable from the phone, so it reports an empty share instead of a stale or partial one.
    const body = projectHostTaskActivity(readDeviceLinkSettings().remoteControlEnabled ? island.getLocalTaskOverview() : []);
    const key = JSON.stringify([baseUrl, authManager.getCurrentUserId(), body]);
    if (lastActivityUpload?.key === key && Date.now() - lastActivityUpload.at < 55_000) return;
    try {
      await serverApiFetch('/api/device-link/task-activity', { baseUrl, token, body, method: 'PUT', signal,
        timeoutMs: 8_000, skipAutoRefresh: true, skipSessionInvalidation: true, redactErrorDetails: true,
        expectedErrors: [{ status: 404 }, { status: 405 }] });
      if (!signal.aborted) lastActivityUpload = { key, at: Date.now() };
    } catch (error) {
      if (!signal.aborted && error instanceof ServerApiError && [404, 405].includes(error.statusCode)) activityEndpointUnsupported = true;
    }
  });
  const unsubscribeTaskActivity = options.taskActivity?.subscribeTaskOverview(taskActivityPublisher.changed);
  taskActivityShareChanged = taskActivityPublisher.changed;
  onQuit('task-activity-push', () => {
    taskActivityShareChanged = null;
    unsubscribeTaskActivity?.();
    taskActivityPublisher.dispose();
  });
  remoteCredentialHost.currentIdentity = () => {
    const membership = authManager.getCurrentUserId();
    return membership ? { realm: authManager.getActiveAuthRealm(), membership, authDevice: authManager.getDeviceId() } : null;
  };
  const accountToken = async (): Promise<string | null> => {
    const token = authManager.getAccessToken();
    if (token) return token;
    // 无现值(冷启动竞态/过期被清):尝试 refresh 一次,失败则跳过本轮重连
    const ok = await authManager.refresh().catch(() => false);
    return ok ? authManager.getAccessToken() : null;
  };
  const hello = (busy: boolean): HelloPayload => {
    const settings = readDeviceLinkSettings();
    return {
      capabilities: [SHARED_TASK_CAPABILITY, PROVIDER_SHARE_RELAY_CAPABILITY, PROVIDER_SHARE_AVAILABILITY_CAPABILITY],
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
    // 报**当前**真实 busy(而非硬编码 false),并同步 dedupe 基线:重连可能发生在 turn 进行中,
    // 硬编码 false 会把 server presence 覆盖成空闲、且轮询 dedupe 压掉补正(New-F)。见 busyReporter。
    getHello: () => hello(helloBusy()),
    // agent:`ws` 不吃系统代理,relay 在代理网络下会连不上;直连时为 undefined,
    // 行为与不传一致(见 maker-host/outbound-fetch)。
    // lookup:DNS 失败/慢解析时回退最近成功地址(弱网 VPN 下 DNS 单段可吃掉
    // 大半个握手窗口);代理模式下由代理解析域名,本层自然旁路。
    createWebSocket: (url, headers) =>
      openLinkWebSocket('device-link', url, {
        headers,
        // ClientOptions 类型未声明 lookup,但 ws 会把额外选项透传给
        // http.request(其 RequestOptions 原生支持 lookup)→ net/tls 建连。
        lookup: relayDnsLookup,
      } as WebSocket.ClientOptions),
    logger: {
      debug: (...args) => log.debug(...args),
      info: (...args) => log.info(...args),
      warn: (...args) => log.warn(...args),
      error: (...args) => log.error(...args),
    },
    // 维持 15s 心跳。单独给 pong 留足一个请求的 30s 超时预算；实测约 10s
    // 的弱网仍可继续工作，持续慢 pong 的重连则由逐步拉长的在线门槛限制。
    timing: { pingIntervalMs: 15_000, pongTimeoutMs: 30_000 },
    // peer ACK 耗尽时，幂等的 local-db 读请求交给 linkRecovery 快速重开并只重试一次；
    // 写请求与长执行请求保持原有 in-flight 语义，避免重复副作用。
    peerResetReadRetry: true,
    // A silent execution computer must not reconnect every controller sharing this relay.
    // The reset listener below reuses the authorized, per-peer reopen loop.
    peerFailurePolicy: 'isolate-outbound',
    // debug 日志开启时按 channel 统计回包字节，作为流量治理前后的对照。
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
    // 自建中转用中转凭证(CindyRelay),官方中转用账号 token(Bearer);两者每次建连前同一轮取值。
    authorizationScheme: () => (activeSelfHostedRelay() ? 'CindyRelay' : 'Bearer'),
    // 自建中转:每条对端消息签名,收到的对端消息核对签名(中转无法冒充设备);官方中转返回 null,行为不变。
    frameAuth: currentRelayFrameAuth,
    getToken: async () => {
      // Prepare the name and hardware model before the first hello without blocking Electron's main thread.
      // Cap model detection wait so slow Windows WMI/PowerShell probes never delay initial connection.
      await Promise.all([
        deviceNameReady,
        Promise.race([deviceModelReady, new Promise<void>((resolve) => setTimeout(resolve, 500))]),
      ]);
      const relay = activeSelfHostedRelay();
      // 只走 V2 的网络没有旧版凭证:不建旧版连接(主连接由 V2 承载)。
      if (relay) return authManager.getAuthState().isAuthenticated && relay.credential ? relay.credential : null;
      return accountToken();
    },
  };
  const routedClient = new RoutedDeviceLinkClient({
    ...legacyConnectionOptions,
    transportAllowed: () => primaryUsesEncryptedTransport || agentNetAllowsLegacy(),
    directRuntimeEnabled: () => !primaryUsesEncryptedTransport && agentNetAllowsLegacy(),
    // Agent-Net 下一个对端的确认超时只处理这个对端，不拆整个节点(docs/agent-net-session-plan.md 阶段 1 前的卡死修复)。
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
    // 自建中转不转发跨账号帧:共享任务与供应商分享改走这条官方连接,见 routedClient.ts。
    active: () => (activeSelfHostedRelay() !== null || isAgentNetActive()) && agentNetAllowsLegacy(),
    useLegacyConnection: () => activeSelfHostedRelay() === null && isAgentNetActive(),
    options: {
      ...connectionOptions,
      transportAllowed: agentNetAllowsLegacy,
      // dedupe 基线属于主连接:这条连接重连时只读当前值,不能吞掉主连接该发的 busy 更新。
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
    // 对方在中转上签名说自己开着 Agent-Net：它的会话马上就到，在会话上开，不在会话出现之前发 Device Link 的帧（AgentNetSessionLinks.openAttested）。
    openOnPrimary: (peer: string, payload: unknown, timeoutMs: number | undefined,
      primary: () => Promise<LinkAcceptPayload>, options?: { preSend?: () => void }): Promise<LinkAcceptPayload> =>
      sessionLinks.openAttested(peer, payload, timeoutMs, primary, options),
    options: legacyConnectionOptions,
  });
  // Agent-Net 会话层（docs/agent-net-session-plan.md 第 10.1 节）跟着「Agent-Net (Beta)」开关走，没有单独的开关。
  // 这一层一直包着：同账号的会话在 Agent-Net 主连接上，跨账号（供应商分享、共享任务）的在各自登记的分享连接上；
  // Agent-Net 关着、对端不支持会话（手机、旧版本）时每个调用原样交给 Device Link。用户关掉 Agent-Net 就回到原来的 Device Link。
  const sessionLinks = new AgentNetSessionLinks({
    session: agentNetSession,
    // 离线事件的代次和业务比的是 connectionFor(peer) 那条连接的：同账号是主连接，跨账号是它的分享连接。
    connectionEpoch: (deviceId): number => (client ?? routedClient).connectionFor(deviceId).getConnectionEpoch(),
    connect: connectAgentNetSessionPeer,
    agentNetPeer: agentNetPeerState,
    selfDeviceId: () => routedClient.getSelfDeviceId(),
    transferCodec: desktopTransferCodec,
    path: (deviceId) => agentNetPeerRoute(deviceId).path,
    rttMs: (deviceId) => agentNetPeerRoute(deviceId).rttMs,
    onRelayStall: agentNetRelayStalled,
    connectedAt: agentNetPeerConnectedAt,
    // 文件直传搭在会话上的连接随会话收掉（被控端那边没有空闲计时器）；同时通知迟滞升级控制器记录会话断开防抖动。
    onSessionClosed: (deviceId) => {
      stopFilePeerStreams(deviceId);
      linkedShareUpgrade?.noteSocketClosed(deviceId);
      // If only the Agent-Net session flapped while the outer share socket stayed alive,
      // re-arm under the widened anti-flap stability window so subscription-only peers still recover.
      if (!linkTornDown && parseProviderSharePeer(deviceId)?.role === 'host'
        && linkedProviderShareSessionSocket(deviceId) != null && !sessionLinks.ownsOutbound(deviceId)) {
        linkedShareUpgrade?.noteSocketReady(deviceId);
      }
    },
    // 链路回复带上这台的请求去重记忆是哪一份（dispatch.remoteInvokeEpoch），对方据此判断断线后能不能用原请求号再发。
    invokeEpoch: remoteInvokeEpoch,
    // 会话断了又回来：和 Device Link 的传输重置一样，本机还在控制它（有订阅或在途请求）就走同一个重开循环（每次尝试前复查授权）。
    reopenLink: (deviceId) => {
      if (!hasOutboundControlIntent(deviceId) || readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) return;
      log.info(`re-opening control link for ${shortDeviceRef(deviceId)} on its new Agent-Net session`);
      transportTimeoutReopen.trigger(deviceId);
    },
    log,
  });
  useAgentNetSessions({ laneFor: agentNetSessionLane, handlers: (deviceId) => {
    const handlers = sessionLinks.handlers(deviceId);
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
  // 文件直传：两台都开着 Agent-Net 的同账号电脑之间，文件字节走会话，不再起 WebRTC（filePeer.ts streamTransport）。
  // 按这次调用实际走的路判断：Device Link 上还留着这个对端的链路时调用照旧走 Device Link，字节也照旧走 WebRTC。
  setFilePeerStreamTransport((peer) => !isScopedPeer(peer) && outboundOnSession(routedClient, sessionLinks, peer));
  // 换到 Agent-Net 的 Device Link 分享：附件跟着这次控制链路实际走的路（受邀者看本机发起的链路，分享者看对方建来的链路）。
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
    isOldDeviceLinkDrained: (peer) => routedClient.getReliableSendQueueDepth(peer) === 0 && !routedClient.hasPendingRequestsTo(peer),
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
  // 另一台电脑在用本机设备身份(同一系统镜像装机、MachineGuid 相同)：确认后提示用户给这台电脑
  // 换身份，并放慢被顶替后的重连。没被反复顶替时什么都不做。
  identityConflictMonitor = createDeviceIdentityConflictMonitor({
    selfDeviceId: () => authManager.getDeviceId(),
    localDeviceNames: localDeviceNameCandidates,
    readDirectory: async () => {
      const scope = activeOwnerScopeKey();
      const selection = agentNetSelectionKey();
      const opts = { timeoutMs: 10_000, skipAutoRefresh: true, skipSessionInvalidation: true };
      // The official compatibility socket can be replaced while our Agent-Net socket stays online.
      // The combined list would hide the replacement's name behind our own Agent-Net row.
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
  client = routeSessionPeers(routedClient, sessionLinks, log, {
    onSessionHandoff: (peer) => {
      linkedShareUpgrade?.noteUpgraded(peer);
      if (isProviderSharePeer(peer) && !linkTornDown && snapshotSubscriptions(peer).length > 0) {
        replayActiveSubscriptions(`agent-net-handoff:${shortDeviceRef(peer)}`, peer);
      }
    },
  });
  compatibilityConnection = () => routedClient.legacyConnection();
  readPeerBusinessReceivedAgoMs = (deviceId: string): number | null => {
    const candidates = [
      sessionLinks.getPeerLinkSnapshots().find((row) => row.deviceId === deviceId)?.receivedAgoMs ?? null,
      routedClient.connectionFor(deviceId).getPeerLinkSnapshots().find((row) => row.deviceId === deviceId)?.receivedAgoMs ?? null,
    ].filter((value): value is number => value !== null);
    return candidates.length > 0 ? Math.min(...candidates) : null;
  };
  // 这次初始化交出去的客户端（分路的那一层）；之后判断「client 还是不是它」都和它比。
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
    // 探测直接走 client.invoke(guardInvoke 已在 tracker 内持有探测席位,不能再套
    // remoteInvoke 的外层门禁,否则自旋)。曾协商可靠传输的 peer 必须先恢复 link，
    // 否则 sessions:list 也只会滞留发送队列，反复得到 BACKPRESSURE。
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
        );
      }
      if (!client)
        throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
      if (parseSharedTaskPeer(deviceId)) {
        const probeClient = client;
        const scope = activeOwnerScopeKey();
        return probeSharedTaskHost(deviceId, {
          isCurrent: () => client === probeClient && arbiter?.isOwner() === true &&
            !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope && !revokedByRemote.has(deviceId),
          get: (sharedTaskId) => sharedTaskApi.get(sharedTaskId),
          openLink: () => probeClient.isLinkReady(deviceId) ? Promise.resolve() : openRemoteLink(deviceId, { observed: false }),
          invoke: (probeChannel, probeArgs) => probeClient.invoke(deviceId, { channel: probeChannel, args: probeArgs }),
        });
      }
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
      await ensureInvokeLinkReady(
        () => probeClient.needsLinkRecovery(deviceId)
          || (isProviderSharePeer(deviceId) && !probeClient.isLinkReady(deviceId)),
        () => openRemoteLink(deviceId, { observed: false }),
        assertCurrent,
      );
      return probeClient.invoke(deviceId, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
        { preSend: assertCurrent });
    },
    onUnresponsiveChanged: (deviceId, unresponsive, recovered) => {
      broadcast(DEVICE_LINK_PUSH.RESPONSIVENESS_CHANGED, { deviceId, unresponsive, recovered });
      // 恢复时主动重放该设备的订阅:熔断 open 期间 subscribe 都被快速失败挡掉了,
      // 不重放的话 push 驱动的列表 / 会话镜像会一直缺流,直到用户手动重试。
      // linkTornDown 闸:teardown 的 resetAll 也会触发本回调,那时不能再发订阅。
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
    // 探测只在熔断器已经放行 half-open 单飞席位后到达这里；presence 的未知态
    // 必须允许这一个探测穿过，否则 relay 重连清空 presence 后熔断会永久自锁。
    // 普通设备当代 presence 明确为 false 时仍阻止。分享房主没有普通设备的上线
    // presence 边沿；若先等新握手清离线判定，又禁止负责建链的探测，就会永久自锁。
    // 但委托执行机没有独立授权（必须先经房主 O 授租约），无活跃直连任务或恢复探测时
    // 不得进入后台退避探测，非 active 分享同样不探测；relay/owner/撤权/本机禁用及
    // 真实建链/请求的分享授权检查仍然生效。
    isProbeEligible: (deviceId) =>
      isDeviceResponsivenessProbeEligible({
        relayOnline: isDelegatedToLiveDaemon()
          ? daemonEdgeState?.connected === true
          : client?.connectionFor(deviceId).getStatus() === 'online' || client?.hasOfflineDirectPath(deviceId) === true,
        ownsRelay: isDelegatedToLiveDaemon() || arbiter?.isOwner() === true,
        presenceAvailable: parseProviderSharePeer(deviceId)?.role === 'host'
          ? isProviderShareHostProbeEligible(deviceId, {
            findActiveShare: (shareId) => findReceivedShareForExecution(shareId, { existingLease: true }),
            hasActiveDirectTarget: (target) => providerShareDirectTargetActive(target),
          })
          : client?.hasOfflineDirectPath(deviceId)
            ? true : presenceAvailableByDevice.get(deviceId),
        revoked: revokedByRemote.has(deviceId),
        locallyDisabled: readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId),
      }),
    // observed:false 且是唯一豁免熔断快速拒绝的建链入口:recoverLink 是探测
    // 周期的延伸(业务/探测超时已由 tracker 记账,不重复观测),且 open 期间
    // 必须真正上线重建 link——否则「探测超时→重开 link→下次探测走新链路」的
    // 恢复回路会被熔断门禁自己挡死(观测入口 observed:true 在 open 态快速
    // 拒绝,review P2)。频度由探测退避与 openLinkInFlight 单飞约束。open
    // 期间 transport-timeout 重建照旧让位(观测入口被快速拒绝,熔断关闭后
    // 下一次触发生效),恢复统一由探测循环驱动。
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
      broadcast(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId: change.deviceId, offline: true });
    }
  });
  // 拓扑页推送:订阅放在 peerLinksPush 里,不改这里被测试逐段提取执行的回调。
  peerLinksPush.attach(client);
  directDataPeers.clear();
  const dataPathClient = client;
  client.onPeerPathChanged(({ deviceId, path }) => {
    if (client !== dataPathClient) return;
    if (path === 'direct') directDataPeers.add(deviceId); else directDataPeers.delete(deviceId);
    broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, { status: getDeviceLinkStatus(), directDataDeviceIds: getDirectDataDeviceIds(), dataPathChangedDeviceId: deviceId });
  });
  client.onPeerTransportReset(({ deviceId }) => {
    invalidatePluginOauth(deviceId);
    if (hasOutboundControlIntent(deviceId)) {
      transportTimeoutReopen.trigger(deviceId);
      return;
    }
    // Mutual control shares one peer link: a locally exhausted inbound stream
    // also invalidates this Desktop's remote view, without reopening other peers.
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_RESET, { deviceId });
  });

  client.onStatusChange((status) => {
    activityEndpointUnsupported = false;
    lastActivityUpload = undefined;
    taskActivityPublisher.setOnline(status === 'online');
    if (status !== 'online') {
      remoteControlConsent.reset();
      stopFilePeers();
      invalidatePluginOauth();
      // The shared relay connection is a larger fault domain than one peer:
      // Retain only bounded, authenticated data paths. Other projections keep
      // remembered topics so reconnect recovery can replay them explicitly.
      // Cross-account peers on their own connection are outside this fault.
      deactivateAllControllers('relay-disconnected', 'all', id => client?.connectionFor(id) !== client || hasOfflineDirectPath(id));
      controllerDisplayNameRefreshGeneration += 1;
      // 不清 openLinkInFlight:登记生命周期的唯一判据是 promise settle(每个
      // 请求 settle 时自清理,closeRemoteLink 的显式删除有取消代次兜底)。建链
      // 可能正 park 在上线等待里,状态抖动时提前删登记会让同设备的下一次调用
      // 开出第二个物理 link-open,破坏单飞(review P2);而已上管道的请求断线
      // 时由 client 层 reject,settle 清理有界,不会滞留。
      // relay 离线:重开循环全部终止,恢复交给断线重连后的 presence 闪断路径。
      transportTimeoutReopen.disposeWhere(deviceId => client?.connectionFor(deviceId) === client);
    }
    // 断线期间 relay 不会为对端补发 offline presence,重连后同一台电脑仍以
    // online 到达,`wasOnline` 还是 true —— 上线握手不会触发,而断线这段时间的
    // 改动谁也不会主动推。清空在线视图,让重连后的 presence 重新走一遍握手。
    // availability 同理(presence 是增量广播,verdict 只在连接代内有效,mobile
    // resetPresenceAvailabilityForConnection 同款):不清的话,断线期间目标离线
    // → 重连首轮重放吃 DEVICE_OFFLINE、退避循环被 presence 门禁按住 → 目标再
    // 上线时 wasAvailable 仍是 true,「不可用→可用」翻转永远不发生,推送流一直
    // 缺到下次无关恢复事件(review P1)。
    if (status !== 'online') {
      for (const id of presenceOnlineByDevice.keys()) if (!hasOfflineDirectPath(id)) presenceOnlineByDevice.delete(id);
      for (const id of presenceAvailableByDevice.keys()) if (!hasOfflineDirectPath(id)) presenceAvailableByDevice.delete(id);
      for (const id of presenceRemoteDesktopByDevice.keys()) if (!hasOfflineDirectPath(id)) presenceRemoteDesktopByDevice.delete(id);
      resetControllerDisplayNameFreshness(controllerDisplayNameFreshness);
      resetControllerPresenceFreshness(controllerPresenceFreshness);
      clearControllerPlatformsExcept(id => client?.connectionFor(id) !== client || hasOfflineDirectPath(id));
      presenceNameByDevice.clear();
    }
    broadcast(DEVICE_LINK_PUSH.STATUS_CHANGED, { status, directDataDeviceIds: getDirectDataDeviceIds() });
    if (status === 'online') {
      markStartupMilestone('device-link-online');
      // 本地 last-known 先同步种入，覆盖 REST 返回前的 link-open 竞态；随后用
      // 当前设备目录刷新，补齐本连接代没有历史 presence 的已在线设备。
      seedControllerDisplayNamesFromLastKnown();
      const displayNameGeneration = ++controllerDisplayNameRefreshGeneration;
      void refreshControllerDisplayNamesFromDirectory(displayNameGeneration);
      // 断线前攒的 maker:event 批最先出去:它在时间上早于离线积压与重连后的
      // 一切新推送,晚发会让控制端在终态之后又收到旧文本(见 dispatch 注释)。
      flushMakerEventBatchesOnReconnect();
      replayActiveSubscriptions('ws-online');
      // 重连即投递被控端积压的 invoke-result:离线期间 outbox 只做慢速 TTL 出清,
      // 不再自旋重试,上线事件是它的主投递触发点。
      flushRemoteInvokeResultOutboxOnReconnect();
      options.onOnline?.();
      emitConnectivitySignal({ kind: 'relay-online' });
    }
  });
  // 独立的跨账号连接只影响它承载的 peer,不改主线路状态,也不打扰设置页的连接提示。
  routedClient.onScopedConnectionStatus((connection, status) => {
    // 主连接的状态也从这里报（connection 是原客户端本身）；client 是包在外面的分路层，两个都要认，否则每次主连接重连都多跑一遍下面的补发。
    if (connection === routedClient || connection === client) return;
    // 按对端找承载它的分享连接要问原客户端：分路层对走会话的跨账号对端给的是这条连接的视图，和 connection 比不相等（2026-11-17 review）。
    const carriedBy = (id: string) => routedClient.connectionFor(id) === connection;
    if (status !== 'online') {
      // Availability belongs to this carrier generation, just as on the primary
      // relay. A separate sharing reconnect must not retain an old offline gate.
      for (const id of presenceOnlineByDevice.keys()) {
        if (isScopedPeer(id) && carriedBy(id) && !hasOfflineDirectPath(id)) presenceOnlineByDevice.delete(id);
      }
      for (const id of presenceAvailableByDevice.keys()) {
        if (isScopedPeer(id) && carriedBy(id) && !hasOfflineDirectPath(id)) presenceAvailableByDevice.delete(id);
      }
      deactivateAllControllers('cross-account-relay-disconnected', 'cross-account', id => !carriedBy(id) || hasOfflineDirectPath(id));
      transportTimeoutReopen.disposeWhere(id => isScopedPeer(id) && carriedBy(id));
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
  // 连接问题(鉴权失效/被顶号/超限/版本不符)→ 推给 renderer,让设置页与
  // 远程会话 banner 能把「一直重连」的真实原因说清楚,而不是笼统的 connecting。
  client.onConnectionIssue((issue) => {
    if (issue) {
      log.warn(
        `device-link connection issue: ${issue.kind}${issue.detail ? ` (${issue.detail})` : ''}`,
      );
    }
    broadcast(DEVICE_LINK_PUSH.CONNECTION_ISSUE, { issue: connectionIssueForRenderer(issue ?? agentNetRelayIssue) });
    // 鉴权失效不能只在设置页可见:主动 refresh,把「被顶下线」汇入全局会话过期出口。
    if (issue?.kind === 'auth-failed') recoverFromRelayAuthFailure();
    // 主连接是 Agent-Net 时的「设备已移除」是 Agent-Net 那边拒了这台的身份（被撤销），不是 Device Link 的答复：这次运行按
    // Agent-Net 关着重建，由 Device Link 自己决定（还被删着的 Device Link 自己会再报「已移除」，重新登录过的照常连上）。
    // 「仅使用 Agent-Net」时没有 Device Link 可退，照旧停着。
    if (issue?.kind === 'device-removed' && primaryUsesEncryptedTransport && noteAgentNetIdentityRefused('relay closed 4410')) {
      if (!activeSelfHostedRelay()) noteOfficialAgentNetRemoved();
      setTimeout(() => restartDeviceLinkForRelayChange(), 0);
    }
  });
  // 死锁自愈(控制端半):对端还在按可靠流给本机发帧,但本机侧 link 未就绪 ——
  // 沉默丢弃会让两边互等(发送端等 ACK、接收端等 link)。重建走 transport-timeout
  // 同一条重开收敛循环(而不是另起一条队列):两者语义同为「link 需要重建」,
  // 循环自带退避、per-device 去重、世代守卫与**每次尝试前**的授权边界复验。
  // 入队与每次尝试都过同一个方向判据(见 hasOutboundControlIntent):只对本机
  // 确实在控制的设备重建,被控端方向的入站帧自然忽略。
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
    if (snap.online === true && snap.remoteControlEnabled === false) {
      presenceControlDisabledByDevice.add(snap.deviceId);
      retireControlOffRetention(snap.deviceId);
      peerRestartTracker.noteTerminallyClosed(snap.deviceId);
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
    // 权威 presence 已宣布不可用(离线 / 关被控):「响应性」判定失去意义,清熔断状态
    // 并作废在途结果,让离线态自己的 UI 接管;设备回来后首个请求再超时会重新累计。
    // `!== false` 与重放侧的 `!== true` 对称:视图清空后重连的首帧不可用 presence
    // (wasAvailable=undefined)同样必须清——否则断线前已 open 的熔断残留,而
    // presence 不可用又让探测永久不合格,「无响应」会一直遮蔽真实离线/禁用态
    // (review P2)。翻转判据统一为「观察到进入某状态(含从未知)即触发一次」。
    if (!available && wasAvailable !== false) responsivenessTracker?.clearDevice(snap.deviceId);
    setControllerPlatform(snap.deviceId, snap.platform, snap.app);
    noteControllerDisplayName(snap.deviceId, snap.deviceName,
      Object.prototype.hasOwnProperty.call(snap, 'selfName') ? { selfName: snap.selfName } : {});
    presenceNameByDevice.set(snap.deviceId, snap.selfName || snap.deviceName);
    broadcast(DEVICE_LINK_PUSH.PRESENCE_CHANGED, directOnline ? { ...snap, online: true, remoteControlEnabled: available } : snap);
    // 被控端兜底:对等控制端下线 → 清掉它在本机的订阅 registry(防僵尸订阅持续 sendPush)。
    if (!online) { handleControllerOffline(snap.deviceId); remoteControlConsent.peerGone(snap.deviceId); }
    // `!== true` 而非 `=== false`:断线时 availability 视图整体清空,重连后该设备
    // 的首帧 presence(wasAvailable=undefined)同样是「不可用→可用」翻转——重放
    // 循环在目标离线期间被 presence 门禁终止后,这里是唯一的恢复事件。目标本就
    // 在线时 ws-online 重放已先行,这里多发的一次 subscribe 幂等(重放代次翻代
    // 收敛)。
    if (available && wasAvailable !== true) {
      peerRestartTracker.noteRecovered(snap.deviceId);
      replayActiveSubscriptions(`presence-online:${shortDeviceRef(snap.deviceId)}`, snap.deviceId);
      emitConnectivitySignal({ kind: 'peer-online', deviceId: snap.deviceId });
    }
    // 词典同步不看「允许被控」开关(push 帧不是控制类帧,这是自己设备之间的数据
    // 流动),但撤销过的设备必须排除 —— 判定统一走 shouldExchangeDictionaryWith,
    // 三个入口共用一份条件。
    if (
      wasOnline !== true &&
      shouldExchangeDictionaryWith({
        online: snap.online,
        platform: snap.platform,
        app: snap.app,
        revoked: isDeviceRevoked(snap.deviceId),
      })
    ) {
      handleDesktopPeerOnline(snap.deviceId);
    }
    // 手机只接收只读投影:push 不属于 relay 的 CONTROL_KINDS,因此不要求桌面
    // 打开「允许被控」。来源平台只用于体验分流,撤销状态仍是实际准入边界。
    if (
      wasOnline !== true &&
      snap.online &&
      isCindyApp(snap.app) &&
      isMobilePlatform(snap.platform) &&
      !isDeviceRevoked(snap.deviceId)
    ) {
      handleMobilePeerOnline(snap.deviceId);
    }
    // SSH access: a desktop of this account came online; tell it this computer's state if it concerns it.
    if (wasOnline !== true && snap.online && isDesktopPlatform(snap.platform) && !isScopedPeer(snap.deviceId)
      && !isDeviceRevoked(snap.deviceId)) {
      sshAccessTarget?.peerOnline(snap.deviceId);
    }
    // A new app version lifts the controller's "needs a Cindy update" mark for that device.
    if (!isScopedPeer(snap.deviceId)) sshAccessController?.notePeerVersion(snap.deviceId, snap.appVersion);
  };
  onIncomingPresence = handlePresenceEvent;
  client.onPresenceChanged(handlePresenceEvent);

  let updateRelaunchControllersBusy = false;
  let remoteInvokeBusy = false;
  const notifyUpdateRelaunchBusy = (): void => {
    options.onUpdateRelaunchBusyChanged?.(updateRelaunchControllersBusy || remoteInvokeBusy);
  };

  // 先注册远程活动监听，再接线入站帧；否则首个 subscribe / invoke 可能落在空窗期。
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

  // 被控端:接线入站隧道(link-open / invoke / link-close → 本机 handler dispatch)
  setOrdinaryPeerLinkAcceptedListener((deviceId) => {
    broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId });
    // 同账号互控共用双向链路；对端先开链也可能恢复本端传输，但不会触发出站 accept。
    replayActiveSubscriptions(`inbound-link-accepted:${shortDeviceRef(deviceId)}`, deviceId);
  });
  wireInboundDispatch(client);
  // outbox flush 的 presence 显式离线门禁(运行期接线,模块顶层会撞 import 环 TDZ)
  setDispatchPresenceOfflineCheck(isPresenceExplicitlyOffline);

  // busy presence:每 5s 探一次本机是否有 turn 在跑,变化才上报(dedupe by value)
  startBusyReporting();

  client.onPeerStreamAccepted((peer, streamId) => {
    clearPeerUntrustedTransport(peer);
    primaryPeerRestartObserver.onPeerStreamAccepted(peer);
    // A fresh authorized provider-share handshake supersedes this route's old
    // offline verdict. Do not close the breaker: only its bounded live caps
    // probe can establish application health. Other peers and grants stay intact.
    if (isProviderSharePeer(peer)) {
      presenceOnlineByDevice.delete(peer);
      presenceAvailableByDevice.delete(peer);
    }
    // Shared routes can reconnect independently of the primary relay. Notify
    // views before replay can deliver a tokenless legacy completion snapshot.
    if (parseSharedTaskPeer(peer)?.role === 'host') {
      broadcast(DEVICE_LINK_PUSH.PEER_LINK_REOPENED, { deviceId: peer });
    }
    // 本端主动建链后，出站 accept 在已验证握手完成、恢复业务帧投递之前通知。
    // 对端 relay 闪断重连会清掉它那边本机的活跃订阅注册(deactivateAllControllers),
    // 而本机 relay/presence/熔断可能全程无感知(传输层 link 经 replay 透明恢复),
    // 若只等 ws-online / presence / 熔断恢复这些既有事件才重订,push 驱动的
    // 列表与活动镜像会永久静默缺流(2026-10-20 线上:被控端 relay 探活超时 3s 重连后,
    // 控制端列表 running/未读状态永久冻结,invoke 与 session 事件流却正常)。
    // 订阅按既有契约幂等,重放经调度器按 peer 串行去重;无订阅快照的 peer 是 no-op;
    // provider-share guest 只轮询不订阅,排除在外。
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

  // 控制端:被控端转发回来的 push 帧 → re-broadcast 给 renderer 远程视图,
  // 带上来源 deviceId(src),renderer 据此把事件路由到对应远程设备的 store
  const handleInboundControlFrame = (env: Envelope): void => {
    if (!env.src) return;
    handleProviderMetadataSourcePush(env);
    // 控制端:被控端撤销访问权限会发 link-close('revoked')。据此移除该被控端的项目/对话 +
    // 标记「已撤销」(presence 不变 —— 被控端仍在线且全局允许被控,故必须靠这条信号)。
    if (env.kind === 'link-close') {
      const reason = (env.payload as LinkClosePayload | undefined)?.reason;
      // reason → 重开循环动作统一路由:transport-timeout(可恢复瞬时重置,
      // 可靠层保留 stream/pending,被控端保留订阅与在途回包,link-accept 后
      // 双向同 seq 续传)触发有界退避重建;其它一切 reason(user/toggle-off/
      // shutdown/revoked/未知新值)都是永久关闭——必须终止已在进行的重开
      // 循环,否则刚被断开的控制链会被退避重试重新建起。
      routeLinkCloseForReopen(reason, transportTimeoutReopen, env.src);
      primaryPeerRestartObserver.onLinkClose(env.src, reason);
      if (reason !== 'transport-timeout') {
        openLinkCloseEpochs.set(env.src, getRemoteLinkCloseEpoch(env.src) + 1);
        invalidateProviderMetadataContinuity(env.src);
      }
      if (reason === 'revoked') {
        // 撤权后在途请求会陆续超时——那不是「设备无响应」,是访问被收回。清熔断并
        // 作废在途结果(翻代),避免 unresponsive 状态与撤权状态并存(对齐 mobile 语义)。
        if (!revokedByRemote.has(env.src)) peerAccessRevision++;
        revokedByRemote.add(env.src);
        linkedShareUpgrade?.cancelPeer(env.src);
        // That device's SSH host here stays listed but is marked unavailable.
        sshAccessController?.revokedBy(env.src);
        pluginSyncAccess.invalidate(env.src);
        responsivenessTracker?.clearDevice(env.src);
        notifyRemotePushChannel(env.src, DEVICE_LINK_PUSH.ACCESS_REVOKED);
        broadcast(DEVICE_LINK_PUSH.ACCESS_REVOKED, { deviceId: env.src });
      }
      return;
    }
    if (env.kind !== 'push') return;
    const p = env.payload as PushPayload;
    if (p?.channel === REMOTE_CONTROL_CONSENT_CHANNEL) {
      void remoteControlConsent.receive(env.src, p.payload);
      return;
    }
    // SSH access: a same-account desktop says its SSH access changed for this computer. Consumed here (the controller
    // enrolls and keeps the SSH host); shared-task and provider-share peers are other accounts and are ignored.
    if (p?.channel === SSH_ACCESS_ANNOUNCE_CHANNEL) {
      if (!isScopedPeer(env.src)) sshAccessController?.receiveAnnounce(env.src, p.payload);
      return;
    }
    const sharePeer = parseProviderSharePeer(env.src);
    const activeShareHost = sharePeer?.role === 'host' && getReceivedShares().some(share => share.shareId === sharePeer.shareId
      && share.hostDeviceId === sharePeer.deviceId && share.status === 'active');
    const activeSameRegionCatalogPush = activeShareHost && p?.channel === 'maker:provider:changed';
    if (activeSameRegionCatalogPush) {
      // Clear standby catalog backoff before tapping/broadcasting so immediate re-reads see fresh state.
      notifyReceivedShareCatalogChanged(`share:${sharePeer.shareId}`);
    }
    // An active same-region share's catalog change reaches controllers that read it
    // through this computer, like an ordinary source; the minute-by-minute received
    // poll no longer stands in for it.
    tapRemoteModelCatalogChange(env.src, p?.channel, isDeviceRevoked(env.src), activeShareHost);
    if (typeof p?.channel === 'string' && !isDeviceRevoked(env.src)) notifyRemotePushChannel(env.src, p.channel, p.payload);
    if (sharePeer && p?.channel === 'maker:provider:changed') {
      if (!activeShareHost) return;
      const shareDeviceId = `share:${sharePeer.shareId}`;
      broadcast(DEVICE_LINK_PUSH.REMOTE_PUSH, { deviceId: shareDeviceId, channel: p.channel, payload: {} });
      return;
    }
    const sourceEpoch = sharedHostStreams.get(env.src)?.epoch;
    // 词典同步帧在 main 侧消费,不转给 renderer —— 它不是远程视图事件,
    // renderer 也不该看到别的设备的同步状态。
    if (p?.channel === DL_VOICE_DICTIONARY_SYNC_CHANNEL) {
      // 入站与出站走同一份准入判定:这条通道承载的是可写 CRDT 状态,只接受电脑
      // 对端。手机在这套设计里是只读消费者(走 invoke 拉快照),不该能推状态过来
      // 改桌面词典 —— 出站已经这么把关了,入站漏掉就等于白设。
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
    // 旧版 Cindy 的智能通讯录同步帧：功能已下线，丢弃，不转发给 renderer。
    if (p?.channel === RETIRED_CONTACTS_SYNC_CHANNEL) return;
    // 微批拆包放在 main:renderer 侧有多个按 channel 过滤的 onRemotePush 订阅者
    // (会话视图 / 草稿路由 / learn / 文件浏览),在这里展开成原样的 maker:event
    // 事件流,它们全都零改动。批内条目的 sessionId 与顶层不一致即跳过(topic 隔离
    // fail-closed,与 mobile 拆包同判据)。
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

  // 词典对等同步:传输能力注入驱动,驱动只管什么时候发、发给谁。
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

  // 「允许我的其他设备 SSH 到这台电脑」的被控端：只在持有连接的实例上运行(onAcquire / teardownActiveLink)。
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
  // 控制端：登记本机专用公钥、维护「SSH 远程主机」里那台设备与终端别名(后台优先级，只走同账号电脑)。
  sshAccessController = createDesktopSshAccessController({
    selfDeviceId: () => client?.getSelfDeviceId() ?? null,
    peer: (deviceId) => (isScopedPeer(deviceId) || deviceId === client?.getSelfDeviceId() ? null : {
      desktop: isDesktopPlatform(getControllerPlatform(deviceId)),
      name: getControllerName(deviceId),
    }),
    backgroundInvoke: (deviceId, channel, args) => remoteBackgroundInvoke(deviceId, channel, args),
    notifyChanged: () => broadcastSshDeviceHostsChanged(),
  });
  const stopSshAccessSettingsWatch = onDeviceLinkSettingChanged(() => {
    sshAccessTarget?.settingsChanged();
    sshAccessController?.settingsChanged();
  });
  onQuit('ssh-access-target', () => {
    stopSshAccessSettingsWatch();
    sshAccessTarget?.deactivate();
    sshAccessController?.deactivate();
  });

  // 同机多实例单持有者仲裁:共享 userData(同 deviceId)的多个实例中,只有认领
  // 成功的持有者才连 relay,其余被动待命 —— 否则 relay 的 last-wins 顶号语义会
  // 让双活实例无限互踢(4409 循环),手机端远程连接在实例间漂移。见 ./ownership.ts。
  arbiter = new DeviceLinkOwnershipArbiter({
    // 操作系统文件锁:崩溃即释放,不走聊天库,也不再 5s 续期。
    getLock: getOwnershipLock,
    onAcquire: () => {
      // 认领成功但期间已登出:不连(登出路径已 stop 仲裁,这里是 tick 竞态兜底)
      if (!authManager.getAuthState().isAuthenticated) return;
      linkTornDown = false;
      stopSharingPolicy?.();
      stopSharingPolicy = installAgentNetSharingPolicy(async request => {
        if (!arbiter?.isOwner() || linkTornDown) return false;
        // A Device Link share moved to Agent-Net: only the key its guest registered over the share's
        // authenticated Device Link connection, and only while this computer's V1 member book still admits it.
        const linked = linkedProviderShareAdmission(request);
        if (linked === false) return false;
        if (linked === null && !agentNetSharingRoute(request.kind, request.resourceId)) return false;
        if (request.kind === 'provider-share') {
          await refreshProviderShareHost('agent-net-transport');
          return !!ownedProviderShareGuestAccess(providerShareGuestPeer(request.resourceId, request.scope.memberId, request.guestDeviceId));
        }
        return authorizeSharedTaskTransportRequest(request);
      }, () => { if (client === primaryFacade && arbiter?.isOwner()) bindAgentNetSharing(routedClient, connectionOptions); });
      // Guest routes must start even when this account has no official V2
      // certificate/server. Waiting for the primary enrollment would couple
      // an otherwise independent private invitation to the official service.
      try { bindAgentNetSharing(routedClient, connectionOptions); }
      catch { log.warn('private sharing credentials unavailable'); }
      if (client) startSharedTaskRuntime({
        client,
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
      // Rewrites the derived authorized-keys file for the signed-in owner and clears the cloud boot gate.
      void sshAccessTarget?.activate();
      // Loads the owner's device hosts so the SSH list can label them; announces drive the rest.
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
        if (linkTornDown || !arbiter?.isOwner() || !authManager.getAuthState().isAuthenticated) return;
        client?.notifyNetworkChanged();
        sshAccessTarget?.networkChanged();
        // Agent-Net 主连接与分享连接自己探测（Device Link 的探测在那条连接里由本机回答，到不了中转）。关着时不做任何事。
        agentNetNetworkChanged();
        wakeAgentNetSharing();
        wakeLinkedProviderShares('network-changed');
        emitConnectivitySignal({ kind: 'network-changed' });
      }, { readProxy: readSystemProxy });
      // 可靠帧可能在 ownership 接管前到达(那时非持有者,重建被 shouldAbort 挡掉):
      // 接管后对本机仍在控制、且 link 未就绪的设备补发一次重建,避免启动竞态留下
      // 半开链路,不必等对端下一帧。
      setTimeout(retriggerReopenForControlledDevices, 250);
      pluginDeviceSync.setActive(true);
      refreshAppliedSettingsSnapshot();
    },
    onDemote: () => {
      appliedSettingsSnapshot = null;
      teardownActiveLink();
    },
    // 待命状态推给 renderer:待命实例不连 relay,远程设备会全部显示离线、远程调用一律
    // DEVICE_LINK_STANDBY。不广播的话这段时间界面上没有任何解释(用户只能以为功能坏了)。
    onStandbyChanged: (standby) => {
      broadcast(DEVICE_LINK_PUSH.OWNERSHIP_CHANGED, { standby });
    },
  });

  // 登录态驱动仲裁:已登录即参与认领(控制端列表/被控端可达都依赖这条 WS)
  observedAuthRealm = authManager.getActiveAuthRealm();
  syncWithAuthState(authManager.getAuthState().isAuthenticated);
  unsubscribeAuthState = authManager.onAuthStateChange((state) => {
    const nextRealm = authManager.getActiveAuthRealm();
    const realmChanged = observedAuthRealm !== null && observedAuthRealm !== nextRealm;
    observedAuthRealm = nextRealm;
    syncWithAuthState(state.isAuthenticated, realmChanged);
  });
  unsubscribeAccessTokenRefresh = authManager.onAccessTokenRefreshed(reconnectAfterAccessTokenRefresh);
  onQuit('device-link', () => {
    authRealmReconnectGeneration += 1;
    unsubscribeAuthState?.();
    unsubscribeAuthState = null;
    unsubscribeAccessTokenRefresh?.();
    unsubscribeAccessTokenRefresh = null;
    observedAuthRealm = null;
    if (busyTimer) {
      clearInterval(busyTimer);
      busyTimer = null;
    }
    if (responsivenessProbeTimer) {
      clearInterval(responsivenessProbeTimer);
      responsivenessProbeTimer = null;
    }
    // 先释放持有权(删行),幸存实例在下一轮 tick 内接管,无需等心跳过期。
    // sync 阶段只发起 DELETE(RPC 已入 worker 队列),真正的落盘等待交给下面
    // async 阶段的 disposer —— sync 阶段不 await,直接退出会与 DbClient
    // dispose / 进程退出竞速,输了就退化成 15s 过期窗口。
    pendingQuitOwnershipRelease = arbiter?.stop() ?? null;
    arbiter = null;
    // 优雅告知在控的控制端本机即将下线。teardownActiveLink 幂等:持有者路径
    // 已由上面 stop() 的 onDemote 执行过一次,linkTornDown 标记拦截重复清理。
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

  // async 阶段(被 await、先于 post-async 的关库)等 DELETE 真正落盘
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

function syncWithAuthState(isAuthenticated: boolean, realmChanged = false): void {
  if (!isAuthenticated) {
    void revokeRemoteDaemonEdge('logout');
  } else if (delegatedToDaemon) {
    if (realmChanged) {
      void revokeRemoteDaemonEdge('account-switch').finally(() => {
        if (delegatedToDaemon && authManager.getAuthState().isAuthenticated) {
          void syncDesktopEdgeConfigToDaemon();
        }
      });
    } else {
      void syncDesktopEdgeConfigToDaemon();
    }
    return;
  }
  if (!client || !arbiter) return;
  if (isAuthenticated) {
    if (realmChanged) {
      restartDeviceLinkForAuthRealmChange();
      return;
    }
    // 不直接 client.start():先参与仲裁,认领成功由 onAcquire 启动连接
    arbiter.start();
  } else {
    authRealmReconnectGeneration += 1;
    stopArbitrationAndTeardown();
    // Signed out: the previous owner's SSH keys leave this computer's authorized keys (the record stays with them).
    void sshAccessTarget?.signedOut();
  }
}

/**
 * 同账号被另一 shared-userData 实例切到其它区域时，登录态仍是 authenticated，
 * 普通 arbiter.start() 会幂等早退，旧 WS 因而不会换区。先完整释放持有权并拆掉
 * 旧 client，再以最新 realm/token 重新参与仲裁；generation 防止等待释放期间登出
 * 或再次切区后把过期连接复活。
 */
function restartDeviceLinkForAuthRealmChange(): void {
  const generation = ++authRealmReconnectGeneration;
  const targetRealm = authManager.getActiveAuthRealm();
  void stopArbitrationAndTeardown()
    .catch((error) => {
      log.warn('device-link ownership release during auth realm switch failed', error);
    })
    .then(() => {
      if (
        generation !== authRealmReconnectGeneration ||
        !authManager.getAuthState().isAuthenticated ||
        authManager.getActiveAuthRealm() !== targetRealm
      ) {
        return;
      }
      arbiter?.start();
    });
}

/**
 * 切换中转(官方 ↔ 自建,或换一个自建中转)后重连:与换区相同,先完整释放持有权并拆掉旧链路,
 * 再按最新地址 / 凭证重新参与仲裁。不重连就会一直连着旧中转。
 */
export function restartDeviceLinkForRelayChange(): void {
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
      arbiter?.start();
    });
}

/**
 * 登出 / 掉登录态的统一收口:先停仲裁(若持有 → 释放行 + onDemote → teardown),
 * 非持有者再补一次 teardown 保证被控状态彻底清空。可能被连续触发(显式登出释放
 * 先走、auth 监听器随后再走),teardownActiveLink 自身有防重入,重复调用无害。
 * 返回 release 完成信号供登出路径 await。
 */
function stopArbitrationAndTeardown(): Promise<void> {
  if (!arbiter) return Promise.resolve();
  const wasOwner = arbiter.isOwner();
  const released = arbiter.stop();
  if (!wasOwner) teardownActiveLink();
  return released;
}

/**
 * 登出前显式释放 device-link 持有权。**必须在 lifecycleDbClientManager.dispose
 * 之前调用**(bootstrap 的 auth:logout handler):dispose 会同步 clearCurrentDbClient,
 * 之后 store 不可用,释放只能退化为等 staleMs(15s+)过期,幸存实例接管变慢。
 * 这里 await DELETE 真正落盘(带 1.5s 超时兜底,worker 卡死不阻塞登出)。
 */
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

/** teardownActiveLink 防重入标记:连接建立(onAcquire)时清除。 */
let linkTornDown = false;

/**
 * 链路代次:每次 teardown(登出 / 失去持有权)递增。跨 await 的通知任务在发起时
 * 捕获、发送时校验 —— 期间发生过账号边界,任务即过期丢弃,防止旧账号触发的
 * 通知经新账号重连后的 client 发到新账号的手机。
 */
let mobileNotifyGeneration = 0;

/** 当前链路代次。异步取通知正文前捕获,随 payload 传回 sendMobileSessionNotify。 */
export function getMobileNotifyGeneration(): number {
  return mobileNotifyGeneration;
}

/**
 * 停下本实例的 relay 连接并拆掉被控状态(登出与失去持有权共用;幂等,重复调用
 * 直接跳过,不对已关闭的连接重复跑清理)。
 * 必须先拆被控状态再断连:否则 dispatch 里的 broadcast-tap 监听 + activeControllers
 * 会残留 —— 继续对旧 client 转发本机事件、状态栏显示幽灵控制端,
 * 同进程换账号登录还会把上一账号的控制端串到新账号。
 */
function teardownActiveLink(): void {
  desktopWolService.resetRuntimeState();
  sshAccessTarget?.deactivate();
  sshAccessController?.deactivate();
  stopSharingPolicy?.(); stopSharingPolicy = null;
  pluginDeviceSync.reset();
  pluginSyncAccess.reset();
  remoteControlConsent.reset();
  invalidatePluginOauth();
  void stopSharedTaskRuntime().catch((error) => log.warn('sharedTask runtime teardown failed', error));
  stopProviderShareRuntime();
  remoteCredentialHost.dispose();
  stopNetworkWatch?.();
  stopNetworkWatch = null;
  // 冲突证据属于当前账号的这段链路；换账号或登出后不带过去。
  identityConflictMonitor?.reset();
  if (!client || linkTornDown) return;
  linkTornDown = true;
  linkedShareUpgrade?.reset();
  // 拓扑页立刻清空;下一段链路从头比较结构。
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
  // 熔断状态是账号 / 链路作用域的:登出或失去持有权后全部翻篇,不串到下一段链路。
  responsivenessTracker?.resetAll();
  clearAllUntrustedTransportDevices();
  subscriptionReplayScheduler.teardown();
  presenceAvailableByDevice.clear();
  presenceRemoteDesktopByDevice.clear();
  presenceControlDisabledByDevice.clear();
  if (revokedByRemote.size) peerAccessRevision++;
  revokedByRemote.clear();
  sharedHostStreams.clear();
  // 词典同步驱动是进程级的,**不随单次链路起停**:多实例仲裁的 demote → acquire
  // 只会 client.start(),不会重跑 initDeviceLinkService,在这里 stop 掉它会让词典
  // 同步在降级过一次之后永久失效。清空 presence 就够了 —— 没有对端就不会发送,
  // client 为 null 时 sendPush 也是 no-op。
  presenceOnlineByDevice.clear();
  peerRestartTracker.reset();
  lastObservedShareOnline.clear();
  resetControllerDisplayNameFreshness(controllerDisplayNameFreshness);
  resetControllerPresenceFreshness(controllerPresenceFreshness);
  clearControllerPlatforms();
  clearControllerDisplayNames();
  presenceNameByDevice.clear();
  resetSubscriptionRefs();
  resetBusyDedupe(); // 重置 busy dedupe,避免重连后首个真实 busy 状态被旧值压掉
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
  remoteSubscribe,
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

/** 远程连接拓扑:本机控制链路和 Agent-Net 传输路径的快照。 */
export function getDeviceLinkPeerLinks(includeTraffic = false): DeviceLinkPeerLinksSnapshot {
  if (isAppSessionBoundaryPending()) return { links: [], relayRttMs: null };
  const traffic = includeTraffic ? { traffic: currentLinkTraffic().snapshot() } : {};
  if (!client || linkTornDown) return { links: [], relayRttMs: null, ...traffic };
  const relayProtocol = client.getStatus() === 'online' && !agentNetRelayDown()
    ? (primaryUsesEncryptedTransport ? 'agent-net' : 'device-link')
    : undefined;
  // 经中转的数据走哪条路、往返取那条路的(2026-11-18 用户要求):Agent-Net 是中转的 UDP 端口或 WebSocket,
  // Device Link 的中转只有 WebSocket。Agent-Net 主连接还没报上来时不写，不猜。
  const agentNetRoute = primaryUsesEncryptedTransport ? agentNetRelayRoute() : null;
  const relayTransport = !relayProtocol ? undefined : primaryUsesEncryptedTransport ? agentNetRoute?.via : 'websocket';
  const allPeerLinks = client.getPeerLinkSnapshots();
  const providerShareRoutes = primaryUsesEncryptedTransport
    ? agentNetProviderShareRoutes(allPeerLinks, (peer) => client!.connectionFor(peer) === client)
    : [];
  return {
    ...traffic,
    // 拓扑只画同账号设备;跨账号 peer(共享任务 / 供应商分享)不在这页。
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

/** 链路拓扑变化的推送合并器:事件只 schedule,250ms 后结构变了才广播全量快照。 */
const peerLinksPush = createPeerLinksPushScheduler({
  snapshot: () => getDeviceLinkPeerLinks(true),
  broadcast: (snapshot) => broadcast(DEVICE_LINK_PUSH.PEER_LINKS_CHANGED, snapshot),
});
// Agent-Net 的路径变化（直连 ↔ 中转、连上、断开）与中转连接的变化不经过 Device Link 的事件：同样触发拓扑页刷新（原来只有 5 秒轮询）。
onAgentNetPathChange(() => peerLinksPush.schedule());
let lastAgentNetRelayConnected = agentNetRelayConnected();
onAgentNetRelayChange(() => {
  peerLinksPush.schedule();
  const connected = agentNetRelayConnected();
  const becameReady = !lastAgentNetRelayConnected && connected;
  lastAgentNetRelayConnected = connected;
  if (becameReady && !linkTornDown && arbiter?.isOwner() && authManager.getAuthState().isAuthenticated) {
    wakeAgentNetSharing();
    wakeLinkedProviderShares('agent-net-ready');
  }
});
// macOS「本地网络」权限：同账号设备已连上却只走中转，是缺许可真正拖慢用户的时刻（local-network/reminder.ts）。
// 只看 Agent-Net 的实时路径；旧式连接的路径事件在对端下线后不会撤回，会留下过时的提醒。
// 主连接关闭或替换时只发 relay 变化、不发 path 变化（路由已清空），两种事件都要重算，才能撤回提醒。
const syncLocalNetworkRelayOnlyPeers = () => {
  noteLocalNetworkRelayOnlyPeers(agentNetPeerRoutes().filter((route) => route.path === 'relay').map((route) => route.deviceId));
};
onAgentNetPathChange(syncLocalNetworkRelayOnlyPeers);
onAgentNetRelayChange(syncLocalNetworkRelayOnlyPeers);
// 用户刚给了许可：和网卡变化一样立即重试直连，不等退避到期。
onLocalNetworkGranted(() => {
  if (linkTornDown || !arbiter?.isOwner() || !authManager.getAuthState().isAuthenticated) return;
  client?.notifyNetworkChanged();
  agentNetNetworkChanged();
});

export function isSharedTaskAvailable(): boolean {
  const connection = client?.crossAccountConnection();
  return !linkTornDown && connection?.getStatus() === 'online' && connection.hasServerCapability(SHARED_TASK_CAPABILITY) &&
    authManager.getAuthState().isAuthenticated;
}

/** 承载共享任务的连接是否在线:走自建中转时看专用的官方连接,不看主连接。 */
export function isSharedTaskRelayOnline(): boolean {
  return client?.crossAccountConnection().getStatus() === 'online';
}

/** 专用连接与主连接各自建连,主连接上线触发的读取可能先到;短暂等它就绪,等不到按未连接处理。 */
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

/** 当前被熔断判定为「无响应」的目标设备(控制端本地判定,供 getState / UI 镜像)。 */
export function getUnresponsiveDeviceIds(): string[] {
  return responsivenessTracker?.getUnresponsiveDeviceIds() ?? [];
}

/** 当前因 Agent-Net 传输模式签名校验未通过而被本机拒链的目标设备（供 getState / UI 镜像）。 */
export function getUntrustedTransportDeviceIds(): string[] {
  return [...untrustedTransportDevices];
}

/** 本机禁用目标设备控制时清除响应性熔断，避免重新启用后继承旧的 open 状态。 */
export function clearDeviceResponsiveness(deviceId: string): void {
  responsivenessTracker?.clearDevice(deviceId);
}

/**
 * 系统睡眠唤醒:立即重建连接而不是干等退避计时器(最坏 30s)+ 心跳判死(~45s)。
 * 状态仍是 online 也要重建 —— 睡眠期间 socket 大概率已半开假活(对端早没了,
 * 本端没收到 close、心跳未累计到判死),此时只解除退避救不了半开黑洞
 * (review P1/P2:connectNow 对 online 是空操作)。restartConnection 对 stopped
 * client 不拉起,但持有权 / 登录双闸仍在前面,不绕过仲裁。
 */
export function handleDeviceLinkSystemResume(): void {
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

/**
 * 系统即将睡眠:主动、正常地断开 relay,让对端立即看到本机离线，而不是各自等
 * 可靠层 ACK 超时 + 链路判死 + 弃帧(合计约 1.5 分钟)才发现。睡眠期间不重连，
 * 唤醒由 handleDeviceLinkSystemResume 重建；平台没发唤醒事件时 client 自带清醒
 * 时间兜底(SYSTEM_SUSPEND_RECONNECT_HOLD_MS)。持有权 / 登录闸与唤醒一致。
 */
export function handleDeviceLinkSystemSuspend(): void {
  if (!client || linkTornDown) return;
  if (arbiter && !arbiter.isOwner()) return;
  if (!authManager.getAuthState().isAuthenticated) return;
  log.info('system suspend: closing device-link connection until resume');
  client.suspendConnectionsForSystemSleep('system-suspend');
}

export function getDeviceLinkConnectionIssue(): RendererConnectionIssue | null {
  return connectionIssueForRenderer(client?.getConnectionIssue() ?? agentNetRelayIssue);
}

/**
 * 发给界面的连接问题：官方网络上的「已移除」可以在本机「重新加入」（deviceRejoin.ts），带上 `rejoinable`；
 * 自建中转上的移除按它自己的配对处理，不带。
 */
type RendererConnectionIssue = ConnectionIssuePayload & { rejoinable?: true };
function connectionIssueForRenderer(issue: ConnectionIssuePayload | null): RendererConnectionIssue | null {
  return issue?.kind === 'device-removed' && !activeSelfHostedRelay() ? { ...issue, rejoinable: true } : issue;
}

/**
 * 设置页本机卡片的「重新加入」：这台设备被移除后，由用户在这台设备上让它回来（deviceRejoin.ts）。
 * 账号与中转按点击时的为准：每一跳请求发出前、每个等待点之后都核对，中途切号就整个停下（2026-11-23 review）。
 * 重连只恢复主连接，独立的共享任务与供应商连接继续运行。
 */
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
      // A running Device Link primary can switch back to Agent-Net without releasing ownership or tearing down scoped connections.
      if (isAgentNetActive() !== agentNetWasActive) client.restartConnection('device-rejoin');
      client.start();
    },
    assertCurrent,
    warn: (message, error) => log.warn(message, error),
  });
}

/**
 * 本机另一个实例正持有 device-link(本实例待命)。仲裁器缺失时按 false ——
 * 未登录 / 服务未初始化不是“被占用”,不能让 UI 显示一条无从处理的占用提示。
 */
export function isDeviceLinkStandby(): boolean {
  if (isDelegatedToLiveDaemon()) return false;
  return arbiter?.isStandby() ?? false;
}

function identityConflictView(conflict: DeviceIdentityConflict | null): DeviceLinkIdentityConflict | null {
  if (!conflict) return null;
  return { ...conflict, replaceBlockedBy: activeSelfHostedRelay() ? 'self-hosted-relay' : null };
}

/** 已确认另一台电脑在用本机设备身份时返回它的名字；否则 null。 */
export function getDeviceIdentityConflict(): DeviceLinkIdentityConflict | null {
  return identityConflictView(identityConflictMonitor?.current() ?? null);
}

/**
 * 用户在冲突提示里确认后：给这台电脑写入新设备身份，然后重启 Cindy。
 *
 * 另一台电脑保留旧身份，以及服务端记在旧身份名下的一切(伙伴主力电脑、分享出去的供应商等)。
 * 这台电脑重启后以新设备登记；旧登录首次续期得到 DEVICE_MISMATCH，按既有路径以未登录启动。
 * 不调服务端登出：旧身份的续期凭证与另一台电脑共用，作废它会把那台电脑也登出。
 */
export function replaceDeviceIdentityAndRestart(): { restarting: true } {
  const conflict = getDeviceIdentityConflict();
  if (!conflict) throwIpcError('PRECONDITION_FAILED', 'No device identity conflict is active');
  if (conflict.replaceBlockedBy) throwIpcError('PRECONDITION_FAILED', 'Device identity is bound to a self-hosted relay');
  authManager.replaceDeviceIdentityForNextStart();
  log.warn('device identity replaced after a conflict with another computer; restarting');
  // 先让这次 IPC 回到界面，再走正常退出流程(落盘、关后台服务)。
  setTimeout(() => {
    if (app.isPackaged) app.relaunch({ args: process.argv.slice(1) });
    else log.warn('source run: restart Cindy manually to use the new device identity');
    app.quit();
  }, 300);
  return { restarting: true };
}

/** 切换「允许被控」开关:落盘 + 在线时即时 presence-set 广播;关闭时踢掉所有控制端 */
export async function setRemoteControlEnabled(enabled: boolean, assertCurrent?: () => void): Promise<void> {
  // 先消化并 enforce 盘上的外部变化(另一实例可能刚改过授权),再应用本地修改;
  // 否则随后的快照刷新会把未 enforce 的外部撤销当成"已生效",吞掉即时踢断。
  pollExternalSettingsChange();
  await updateDeviceLinkSetting('remoteControlEnabled', () => {
    assertCurrent?.(); // Recheck inside the existing write lock, after any queued settings writes.
    return enabled;
  });
  // A local control switch transition ends every retained routing context
  // before links are torn down. This must not depend on the controller
  // receiving link-close, and it must run before an in-flight inspect/admit
  // can resume after the permission change.
  syncRemoteControlAccessGeneration();
  if (!enabled) {
    desktopWolService.cancelPendingPowerActions();
  }
  syncSettingsToRemoteDaemon();
  client?.sendPresence({ remoteControlEnabled: enabled });
  if (!enabled && client) {
    // 开关关闭立即踢断所有在控链路(server 侧此后也拒转发,双保险)
    dropAllControllers(client, 'toggle-off');
  }
  // 末尾再 poll 一次(而非仅刷新基线):写锁释放到这里之间,别的实例可能已插入
  // 新授权变更,仅刷新基线会把它静默记为已生效、永不 enforce;poll 是幂等的,
  // 本地刚做过的动作重复 enforce 无害,同时能捕获这条竞态窗口里的外部变更。
  pollExternalSettingsChange();
  broadcast(DEVICE_LINK_PUSH.CONTROL_ENABLED_CHANGED, { remoteControlEnabled: readDeviceLinkSettings().remoteControlEnabled });
  taskActivityShareChanged?.();
  log.info(`remote control ${enabled ? 'enabled' : 'disabled'}`);
  if (enabled) noteLocalNetworkControlEnabled();
}

/** 远程桌面观看/操控会话变化时同步被控活动级别（观看 = viewing，操控 = executing）。 */
export function notifyRemoteDesktopSessionChanged(
  session: { peer: string; controlling: boolean } | null,
): void {
  setRemoteDesktopSessionActivity(session);
}

/** 切换「允许远程桌面」开关后即时广播 presence-set，便于控制端直接短路探测。 */
export function notifyRemoteDesktopEnabledChanged(enabled: boolean): void {
  // 开关已先落盘；先同步快照基线再轮询外部变更，避免同一改动被 pollExternalSettingsChange
  // 与下方 sendPresence 连续广播两次，同时保留对并发外部改写的收敛。
  if (appliedSettingsSnapshot) {
    appliedSettingsSnapshot = { ...appliedSettingsSnapshot, remoteDesktopEnabled: enabled };
  }
  pollExternalSettingsChange();
  syncSettingsToRemoteDaemon();
  if (readDeviceLinkSettings().remoteDesktopEnabled === enabled) {
    client?.sendPresence({ remoteDesktopEnabled: enabled });
  }
}

/**
 * 切换「允许远程终端」显式开关:落盘 + 本地广播；关闭时立即终止全部活跃远程终端会话。
 */
export async function setRemoteTerminalEnabled(enabled: boolean): Promise<void> {
  await writeDeviceLinkSetting('remoteTerminalEnabled', enabled);
  if (appliedSettingsSnapshot) {
    appliedSettingsSnapshot = { ...appliedSettingsSnapshot, remoteTerminalEnabled: enabled };
  }
  broadcast(DEVICE_LINK_PUSH.REMOTE_TERMINAL_ENABLED_CHANGED, { remoteTerminalEnabled: enabled });
  if (!enabled) {
    invalidateRemoteTerminalAuthorization();
    getDesktopRemoteTerminalService(false)?.closeAll('disabled');
  }
  log.info(`remote terminal ${enabled ? 'enabled' : 'disabled'}`);
}

/**
 * 切换「保持电脑唤醒」:落盘 + 立即 start/stop 本机 powerSaveBlocker。
 * 与被控授权 / relay 连接无关,是纯本机本地偏好。
 */
export async function setKeepAwakeEnabled(enabled: boolean): Promise<void> {
  await writeDeviceLinkSetting('keepAwake', enabled);
  keepAwakeController.apply(enabled);
  appliedKeepAwake = enabled; // 同步基线,避免随后轮询把自己的改写当成外部变更重复应用
  log.info(`keep-awake ${enabled ? 'enabled' : 'disabled'}`);
}

/**
 * 切换「允许同账号设备远程休眠/重启本机」（默认关闭，防误断电）。
 * 仅由本机可信界面修改；唤醒（WOL）始终无需打开此开关。
 */
export async function setRemotePowerControlEnabled(enabled: boolean): Promise<void> {
  await writeDeviceLinkSetting('remotePowerControlEnabled', enabled ? true : undefined);
  appliedRemotePowerControlEnabled = enabled;
  if (!enabled) {
    desktopWolService.cancelPendingPowerActions();
  }
  broadcast(DEVICE_LINK_PUSH.REMOTE_POWER_CONTROL_CHANGED, { remotePowerControlEnabled: enabled });
  log.info(`remote-power-control ${enabled ? 'enabled' : 'disabled'}`);
}

/**
 * 显式授权/撤销某台已认证同账号设备作为本机的局域网 WOL 档案代理（绑定到当前账号桶与 deviceId）。
 * 仅获此授权的设备才能通过 `op: 'profile'` 读取本机原始网卡资料；切换账号后自动隔离且默认拒绝。
 */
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

/** 被控端:控制端展示名(链路/presence 优先,其次本机缓存);都没有时返回 undefined。 */
export function getControllerName(deviceId: string): string | undefined {
  return getControllerDisplayName(deviceId) ?? readLastKnownDeviceNames()[deviceId];
}

/** 被控端:一键断开当前所有控制链路(WS 与开关保持) */
export function disconnectAllControllers(): void {
  if (client) dropAllControllers(client, 'user');
}

/**
 * 被控端:撤销某控制端的访问权限(逐设备黑名单,持久化)。
 * 立即踢断当前链路,且后续该设备的 subscribe/invoke/link-open 一律被拒(ACCESS_REVOKED),
 * 直到 restoreController 恢复。
 */
export async function revokeController(deviceId: string): Promise<void> {
  desktopWolService.cancelPendingPowerActions({ controllerDeviceId: deviceId });
  invalidatePluginOauth(deviceId);
  const releaseRevocation = pluginSyncAccess.beginRevocation(deviceId);
  try {
    // 先消化并 enforce 盘上的外部变化,避免快照刷新吞掉别的实例刚写入的撤销(见 setRemoteControlEnabled)
    pollExternalSettingsChange();
    // updater 在写锁内基于盘上最新名单追加,不能锁外算好整数组再整值写
    // (两个实例并发撤销不同控制端时,后写者的旧数组会覆盖掉先写者刚加的那条)
    await updateDeviceLinkSetting('revokedControllers', (latest) =>
      latest.includes(deviceId) ? latest : [...latest, deviceId],
    );
    syncSettingsToRemoteDaemon();
    pluginSyncAccess.invalidate(deviceId);
    // A revocation is a per-device permission boundary: retire only this
    // controller's retained routing contexts before closing its link.
    bumpDeviceAccessGeneration(deviceId);
    // 在线连着的:发 link-close('revoked'),控制端据此立即移除本机项目/对话 + 标记「已撤销」。
    try {
      client?.closeLink(deviceId, 'revoked', 'inbound');
    } catch (err) {
      log.warn(`closeLink failed while revoking ${shortDeviceRef(deviceId)}: ${String(err)}`);
    }
    forgetControllerInvokeState(deviceId);
    // 踢掉它的订阅 registry + 重算转发/横幅(复用对等下线的单设备清理路径)。
    handleControllerOffline(deviceId);
    remoteControlConsent.peerGone(deviceId);
    purgeRevokedController(deviceId);
    // 末尾再 poll 一次(而非仅刷新基线):写锁释放到这里之间,别的实例可能已插入
    // 新授权变更,仅刷新基线会把它静默记为已生效、永不 enforce;poll 是幂等的,
    // 本地刚做过的动作重复 enforce 无害,同时能捕获这条竞态窗口里的外部变更。
    pollExternalSettingsChange();
    log.info(`access revoked for controller ${shortDeviceRef(deviceId)}`);
  } finally {
    releaseRevocation();
  }
}

/**
 * 被控端:恢复某控制端的访问权限。无法直接通知已断开的控制端(无链路),
 * 故发一次 presence 广播 —— 控制端收到后重新评估该设备 → 重试订阅成功 → 自动恢复。
 */
export async function restoreController(deviceId: string): Promise<void> {
  // 先消化并 enforce 盘上的外部变化,避免快照刷新吞掉别的实例刚写入的撤销(见 setRemoteControlEnabled)
  pollExternalSettingsChange();
  // 同 revokeController:锁内基于盘上最新名单移除,不锁外预计算整数组
  await updateDeviceLinkSetting('revokedControllers', (latest) =>
    latest.includes(deviceId) ? latest.filter((id) => id !== deviceId) : latest,
  );
  syncSettingsToRemoteDaemon();
  const { remoteControlEnabled } = readDeviceLinkSettings();
  // Restoration is a new permission for this controller, not another closure.
  // The revoke bump already fenced every context from before it; advancing the
  // generation here would also retire a fresh grant prepared after the restore.
  noteControllerAccessAllowed(deviceId);
  // The controller may still be online. Presence alone does not make its SSH controller re-enroll a key removed by
  // revocation, so announce the restored target state to that peer explicitly.
  sshAccessTarget?.peerOnline(deviceId);
  client?.sendPresence({ remoteControlEnabled });
  // 末尾再 poll 一次(而非仅刷新基线):写锁释放到这里之间,别的实例可能已插入
  // 新授权变更,仅刷新基线会把它静默记为已生效、永不 enforce;poll 是幂等的,
  // 本地刚做过的动作重复 enforce 无害,同时能捕获这条竞态窗口里的外部变更。
  pollExternalSettingsChange();
  log.info(`access restored for controller ${shortDeviceRef(deviceId)}`);
}

// ─── busy presence(被控端把「本机有 turn 在跑」上报,供控制端设备列表显示)──
// 状态与 dedupe 逻辑在 ./busyReporter(纯逻辑、可单测);这里只持有定时器并驱动 client.sendPresence。

let busyTimer: ReturnType<typeof setInterval> | null = null;

function startBusyReporting(): void {
  if (busyTimer) return;
  busyTimer = setInterval(() => {
    // 一次 tick 共用一份 settings 读取，避免 5s 定时器里重复触发同步 stat/read。
    const latestSettings = readDeviceLinkSettings();
    // keep-awake 与 relay 持有权无关,所有实例都跟随共享 settings:先于 client 守卫执行,
    // 避免被动实例(client 恒 null)漏应用其它实例对 keepAwake 的改写。
    pollExternalKeepAwakeChange(latestSettings);
    syncSettingsToRemoteDaemon();
    if (!client) return;
    pollExternalSettingsChange(latestSettings);
    // Another instance may have changed the master switch, a revocation or the SSH access choice (cheap compare).
    sshAccessTarget?.settingsChanged();
    sshAccessController?.settingsChanged();
    const busy = pollBusyChange(); // 只在 busy 与 dedupe 基线翻转时返回新值,否则 null
    if (busy === null) return;
    client.sendPresence({ busy });
  }, 5_000);
  busyTimer.unref();
}

// ─── 多实例授权同步(持有者响应其它实例改写的共享 settings)─────────────────────

/** 把当前盘上授权设置记为"已生效"基线;仅持有者维护,非持有者置 null。 */
function refreshAppliedSettingsSnapshot(): void {
  if (!arbiter?.isOwner()) {
    appliedSettingsSnapshot = null;
    return;
  }
  const { remoteControlEnabled, remoteDesktopEnabled, remoteTerminalEnabled = false, revokedControllers } = readDeviceLinkSettings();
  appliedSettingsSnapshot = {
    remoteControlEnabled,
    remoteDesktopEnabled,
    remoteTerminalEnabled,
    revokedControllers: [...revokedControllers],
  };
}

/**
 * 持有者轮询共享 settings 文件的外部变化(被动实例的设置页改了授权):
 * 开关翻转 → 补发 presence(关闭时踢断所有控制端);新增撤销 → 踢断对应控制端;
 * 移除撤销 → 补发一次 presence 让控制端重试订阅自动恢复(对齐 restoreController)。
 * 本实例自己的修改在各 mutator 里已即时生效并同步快照,不会走到这里重复应用。
 */
function pollExternalSettingsChange(
  prefetchedSettings?: ReturnType<typeof readDeviceLinkSettings>,
): void {
  if (!client || !arbiter?.isOwner()) return;
  const prev = appliedSettingsSnapshot;
  const { remoteControlEnabled, remoteDesktopEnabled, remoteTerminalEnabled = false, revokedControllers } =
    prefetchedSettings ?? readDeviceLinkSettings();
  appliedSettingsSnapshot = {
    remoteControlEnabled,
    remoteDesktopEnabled,
    remoteTerminalEnabled,
    revokedControllers: [...revokedControllers],
  };
  // Apply the same permission boundary for an external settings write before
  // the link teardown below, so a lost close frame cannot leave old M
  // continuity entries inside the previous permission generation.
  syncRemoteControlAccessGeneration();
  if (!prev) return;

  if (prev.remoteTerminalEnabled !== remoteTerminalEnabled) {
    broadcast(DEVICE_LINK_PUSH.REMOTE_TERMINAL_ENABLED_CHANGED, { remoteTerminalEnabled });
    if (!remoteTerminalEnabled) {
      invalidateRemoteTerminalAuthorization();
      getDesktopRemoteTerminalService(false)?.closeAll('disabled');
    }
    log.info(
      `remote terminal ${remoteTerminalEnabled ? 'enabled' : 'disabled'} (external settings change)`,
    );
  }

  if (prev.remoteControlEnabled !== remoteControlEnabled) {
    broadcast(DEVICE_LINK_PUSH.CONTROL_ENABLED_CHANGED, { remoteControlEnabled });
    client.sendPresence({
      remoteControlEnabled,
      ...(prev.remoteDesktopEnabled !== remoteDesktopEnabled ? { remoteDesktopEnabled } : {}),
    });
    if (!remoteControlEnabled) {
      desktopWolService.cancelPendingPowerActions();
      dropAllControllers(client, 'toggle-off');
    }
    taskActivityShareChanged?.();
    log.info(
      `remote control ${remoteControlEnabled ? 'enabled' : 'disabled'} (external settings change)`,
    );
  } else if (prev.remoteDesktopEnabled !== remoteDesktopEnabled) {
    client.sendPresence({ remoteDesktopEnabled });
    log.info(
      `remote desktop ${remoteDesktopEnabled ? 'enabled' : 'disabled'} (external settings change)`,
    );
  }

  const newlyRevoked = revokedControllers.filter((id) => !prev.revokedControllers.includes(id));
  for (const deviceId of newlyRevoked) {
    desktopWolService.cancelPendingPowerActions({ controllerDeviceId: deviceId });
    pluginSyncAccess.invalidate(deviceId);
    bumpDeviceAccessGeneration(deviceId);
    try {
      client.closeLink(deviceId, 'revoked', 'inbound');
    } catch (err) {
      log.warn(
        `closeLink failed while applying external revoke for ${shortDeviceRef(deviceId)}: ${String(err)}`,
      );
    }
    forgetControllerInvokeState(deviceId);
    handleControllerOffline(deviceId);
    remoteControlConsent.peerGone(deviceId);
    purgeRevokedController(deviceId);
    log.info(`access revoked for controller ${shortDeviceRef(deviceId)} (external settings change)`);
  }

  const restored = prev.revokedControllers.filter((id) => !revokedControllers.includes(id));
  if (restored.length > 0) {
    for (const deviceId of restored) noteControllerAccessAllowed(deviceId);
    client.sendPresence({ remoteControlEnabled });
    log.info(`access restored for ${restored.length} controller(s) (external settings change)`);
  }
}

/**
 * 跟随其它实例对 keepAwake 的改写(**所有实例**都参与,不受 relay 持有权限制):
 * 共享 settings 里 keepAwake 翻转 → 本进程 start/stop 自己的 blocker。apply 幂等,
 * 基线相等时直接短路。本实例自己的修改在 setKeepAwakeEnabled 里已即时应用并同步基线。
 */
function pollExternalKeepAwakeChange(
  prefetchedSettings?: ReturnType<typeof readDeviceLinkSettings>,
): void {
  const settings = prefetchedSettings ?? readDeviceLinkSettings();
  const { keepAwake } = settings;
  if (keepAwake !== appliedKeepAwake) {
    appliedKeepAwake = keepAwake;
    keepAwakeController.apply(keepAwake);
    log.info(`keep-awake ${keepAwake ? 'enabled' : 'disabled'} (external settings change)`);
    // 推送给本进程 renderer，使设置页开关跟随显示（防止 UI 与实际状态脱节）。
    broadcast(DEVICE_LINK_PUSH.KEEP_AWAKE_CHANGED, { keepAwake });
  }
  const remotePowerControlEnabled = settings.remotePowerControlEnabled === true;
  if (remotePowerControlEnabled !== appliedRemotePowerControlEnabled) {
    appliedRemotePowerControlEnabled = remotePowerControlEnabled;
    if (!remotePowerControlEnabled) {
      desktopWolService.cancelPendingPowerActions();
    }
    broadcast(DEVICE_LINK_PUSH.REMOTE_POWER_CONTROL_CHANGED, { remotePowerControlEnabled });
  }
}

// ─── 控制端 API(供 device-link:invoke / remote-control IPC 调用)──────────────

/** 控制端 API 的被动态守卫:被动实例的 client 永远 stopped,给出可诊断的明确错误
 * 而不是笼统的 NOT_CONNECTED(renderer 会把后者显示成"重连中"误导用户)。 */
function assertNotStandby(): void {
  if (isDelegatedToLiveDaemon()) return;
  if (arbiter && !arbiter.isOwner()) {
    throw new Error(
      '[DEVICE_LINK_STANDBY] device-link is owned by another instance on this machine; use that instance for remote control',
    );
  }
}

/** 本机主动关闭对某设备的控制后，所有新建链路与业务调用都必须继续 fail closed。 */
function assertRemoteControlTargetEnabled(deviceId: string): void {
  if (readDeviceLinkSettings().disabledControlDeviceIds.includes(deviceId)) {
    throw new Error('[DEVICE_LINK_CONTROL_DISABLED] device control is disabled locally');
  }
}

/**
 * 掉线/重连窗口里发起请求时,先有界等待连接就绪(与 mobile 的
 * ensureOnlineForRequest 同款):online 直接放行;否则在自己的等待预算内
 * 共享已有退避与握手，不因新请求提前建连或清零退避次数。
 * 超时以 NOT_CONNECTED(瞬态)交上层重试链/熔断，共享连接继续按原节奏恢复。
 */
const CONNECT_READY_TIMEOUT_MS = 1_500;

async function ensureOnlineForRequest(deviceId?: string): Promise<void> {
  if (isDelegatedToLiveDaemon()) {
    await waitForDaemonEdgeOnline(CONNECT_READY_TIMEOUT_MS);
    return;
  }
  const connection = deviceId ? client?.connectionFor(deviceId) : client;
  if (!connection || connection.getStatus() === 'online'
    || (deviceId && client?.hasOfflineDirectPath(deviceId))) return;
  await connection.waitUntilOnline(CONNECT_READY_TIMEOUT_MS);
}

/** closeRemoteLink 的取消代次(per-device):翻代使在途建链等待在发送前失效。 */
const openLinkCloseEpochs = new Map<string, number>();
const remoteLinkCloseListeners = new Map<string, Set<() => void>>();

/** Long-lived consumers bind to this generation so later reads cannot undo an explicit close. */
export function getRemoteLinkCloseEpoch(deviceId: string): number {
  return openLinkCloseEpochs.get(deviceId) ?? 0;
}

/** Bind a multi-call operation to the original target's control grant. */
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

/** Notify pending consumers of an explicit local close, even if their remote wait never settles. */
export function onRemoteLinkClosed(deviceId: string, listener: () => void): () => void {
  const listeners = remoteLinkCloseListeners.get(deviceId) ?? new Set<() => void>();
  remoteLinkCloseListeners.set(deviceId, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && remoteLinkCloseListeners.get(deviceId) === listeners) remoteLinkCloseListeners.delete(deviceId);
  };
}

/** True while `deviceId` (or any host peer under `share:<shareId>`) is still down after `link-close('shutdown')`. */
export function isPeerRestarting(deviceId: string): boolean {
  return peerRestartTracker.isRestarting(deviceId);
}

/**
 * True while an unexpired restart notice exists for `deviceId`, including just
 * after link reconnect before a valid authorized poll/caps confirms grants are back.
 */
export function wasPeerRecentlyRestarted(deviceId: string): boolean {
  return peerRestartTracker.wasRecentlyRestarted(deviceId);
}

/** Clear remaining post-restart grant-recovery grace once an authorized poll/caps succeeds. */
export function notePeerRestartAuthorized(deviceId: string): void {
  peerRestartTracker.noteAuthorized(deviceId);
}

/** Subscribe to an immediate wakeup when a restarting peer comes back online or re-accepts a link. */
export function onPeerRestartRecovered(deviceId: string, listener: () => void): () => void {
  return peerRestartTracker.onRecovered(deviceId, listener);
}

/** Pure in-memory check: whether `deviceId` is currently known offline locally (zero network/RPC cost). */
export function isPeerLocallyOffline(deviceId: string): boolean {
  const shareId = parseProviderShareAgentDeviceId(deviceId);
  if (shareId) {
    const share = findReceivedShare(shareId);
    return Boolean(share && share.status === 'active' && (share.hostDeviceOnline ?? share.hostOnline) === false);
  }
  return isPresenceExplicitlyOffline(deviceId);
}

/**
 * 控制端:向目标设备发起控制链路(link-open → link-accept)。
 *
 * observed=true(默认,顶层入口:renderer 显式打开 / reopen 收敛循环)时纳入
 * 熔断观测(mobile sendOpenLink 同语义):熔断 open 时快速失败不上管道;超时
 * 计失败;终态 relay 应答(DEVICE_OFFLINE / REMOTE_DISABLED / VERSION_MISMATCH)
 * 是「链路在应答」的恢复证据(见 classifyOpenLinkFailure);成功经
 * OPEN_LINK_OBSERVATION_CHANNEL(NEUTRAL 集合)记不定论——link-accept 在被控端
 * dispatch 于 runInvoke 之前特判应答,不作关熔断的恢复证据。
 *
 * observed=false 供**已在外层 guardInvoke 观测内**的嵌套路径使用
 * (remoteSubscribe 的按需建链 / remoteInvoke 的 LINK_NOT_OPEN 恢复):同一次
 * openLink 超时若内外层各记一次,单次失败消耗两个 strike,三批阈值退化成两批
 * 就误开熔断(review P2)——嵌套路径的失败由外层统一记账。
 *
 * 观测唯一性不变量(收敛检查点,review P2 ×2):**单次物理 openLink 失败恰好
 * 结算一次**,与谁复用无关。observed 发起的请求失败时打 markBreakerObserved
 * 标记——in-flight 复用会让同一 promise 的失败冒泡进加入者的业务 guard(跨
 * 250ms cohort 窗口时不再同批),标记让后续 guard 一律按不定论结算。
 * 反向(unobserved 发起、observed 加入)复用者在 in-flight 早退处直接返回,
 * 不新增观测,失败由发起者所在的外层 guard 记账,同样恰好一次。
 */
export async function openRemoteLink(
  deviceId: string,
  opts?: { observed?: boolean; preSend?: () => void },
): Promise<LinkAcceptPayload> {
  assertNotStandby();
  assertRemoteControlTargetEnabled(deviceId);
  opts?.preSend?.();
  if (!isDelegatedToLiveDaemon() && !client) {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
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
  // 自动 recover/probe 由 recoverLink + isProbeEligible 挡。presence / subscribe
  // 可以在对端重新授权后走这里接回；终态只在成功建链后清除,失败重试不得提前解闩。
  const existing = openLinkInFlight.get(deviceId);
  if (existing) return joinEntry(existing);

  // 取消代次:closeRemoteLink 无法 abort 已在等待上线的 promise,只能翻代;
  // 等待结束后复验代次,把「用户刚关闭的链路被迟到的建链重新建立」挡在发送前
  // (review P2:close-during-reconnect)。
  const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
  const observed = opts?.observed !== false;
  // Idle delegated executors are excluded from background probeTick so unleased
  // peers do not loop link-open refusals. When a fresh task grant explicitly
  // opens a circuit-open provider-share host, complete one bounded single-flight
  // probe on demand before entering guardInvoke (respecting backoff & eligibility).
  if (observed && responsivenessTracker?.isUnresponsive(deviceId) && parseProviderSharePeer(deviceId)?.role === 'host') {
    await responsivenessTracker.probeDevice(deviceId);
    assertNotStandby();
    assertRemoteControlTargetEnabled(deviceId);
    opts?.preSend?.();
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
    }
    if (!isDelegatedToLiveDaemon() && !client) {
      throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
    }
    const existingAfterProbe = openLinkInFlight.get(deviceId);
    if (existingAfterProbe) return joinEntry(existingAfterProbe);
  }
  const initialWaiter: OpenLinkWaiter = { guard: opts?.preSend };
  const waiters = new Set<OpenLinkWaiter>([initialWaiter]);
  const assertHandshakeAllowed = (): void => {
    assertNotStandby();
    assertRemoteControlTargetEnabled(deviceId);
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
    }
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
  const doOpen = async (): Promise<LinkAcceptPayload> => {
    await ensureOnlineForRequest(deviceId);
    // fail-closed 边界不得跨 await 失效:1.5s 等待期间用户可能已在设置里关闭
    // 对该设备的控制(复验授权),显式 CLOSE_LINK(复验取消代次),或所有调用方已撤权/切账号。
    assertHandshakeAllowed();
    const hasControlSubscription = snapshotSubscriptions(deviceId).some((ref) =>
      ref.topics.some((topic) => topic.startsWith('session:')),
    );
    const openPayload: LinkOpenPayload = {
      controllerName: deviceName(),
      protocolVersion: 1,
      appVersion: app.getVersion(),
      // 仅当本机实际订阅了具体任务实时流(`session:<id>`)时才省略后台链路能力；
      // 侧边栏 `sessions` 列表或无订阅建链均声明后台链路，避免旧被控端预装 legacy `'*'` 误亮受控态。
      capabilities: linkOpenCapabilities(
        CONTROLLER_CAPABILITIES,
        hasControlSubscription,
      ),
    };
    if (isDelegatedToLiveDaemon()) {
      const accepted = await openOutboundLinkViaRemoteDaemon(
        deviceId,
        openPayload,
        undefined,
        opts?.preSend ? { preSend: assertHandshakeAllowed } : undefined,
      );
      if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
        closeOutboundLinkViaRemoteDaemon(deviceId, 'user');
        throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
      }
      daemonOutboundLinks.add(deviceId);
      if (revokedByRemote.delete(deviceId)) peerAccessRevision++;
      if (!isProviderSharePeer(deviceId)) {
        replayActiveSubscriptions(`daemon-link-accepted:${shortDeviceRef(deviceId)}`, deviceId);
      }
      return accepted;
    }
    if (!client) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
    const accepted = await client.openLink(
      deviceId,
      openPayload,
      undefined,
      { preSend: assertHandshakeAllowed },
    );
    if (revokedByRemote.delete(deviceId)) peerAccessRevision++;
    return accepted;
  };
  // 结算所有权由 tracker.guardInvoke 统一声明(第一个 settle 的 guard 打标,
  // 后续 guard 见标不定论):observed 发起、unobserved 发起被多个业务加入者
  // 复用等全部形态都收敛到同一判据,这里不再自行打标。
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

/**
 * WOL 记住「对端不认识 WOL 通道」时绑定的链路身份：承载这台对端的连接、它的连接代次和对端链路代次（会话层接管时是会话上的代次）。
 * 交给独立 daemon 时本进程看不到出站链路代次，返回 null；WOL 仍记这条结论，只按 15 分钟上限和目录版本作废。
 */
export function readDesktopWolPeerLinkIdentity(deviceId: string): WolPeerLinkIdentity | null {
  if (isDelegatedToLiveDaemon()) return null;
  return readWolPeerLinkIdentity(client, deviceId);
}

/** 控制端:解除控制链路 */
export function closeRemoteLink(deviceId: string): void {
  orcaCatalogAuthority.noteChanged(deviceId);
  invalidateProviderMetadataContinuity(deviceId);
  stopFilePeers(deviceId);
  invalidatePluginOauth(deviceId);
  // 取消义务清单(不变量 6):用户显式断开必须终止该设备**全部** per-device
  // 恢复机制,漏一个就是「刚关又被自动建回」。当前全量:
  //   1. transportTimeoutReopen 重开循环;
  //   2. pendingPeerLinkReopens 重开队列;
  //   3. 订阅重放收敛循环(翻代 + 清定时器);
  //   4. 在途建链(登记删除 + closeEpochs 翻代拦 park 中的等待);
  //   5. remoteInvoke / remoteSubscribe 在途调用(经 4 的代次在发送/重开前自败);
  //   6. OAuth 授权事务与本机回调监听(翻代后在后续操作前自败);
  //   7. MCP App View 的跨调用轮询与清理(绑定打开时的代次，翻代后自败);
  //   8. 独立文件连接及其排队/协商请求(stopFilePeers 翻代，迟到结果只清理)。
  //   9. 监听主动断连的首次分享启动(翻代后立即取消，不等备用执行端确认)。
  //  10. 已迁移分享的迟滞无感升级循环(linkedShareUpgrade.cancelPeer 翻代清定时器)。
  // 新增任何 per-device 重试/恢复机制时必须同步登记到本清单。
  linkedShareUpgrade?.cancelPeer(deviceId);
  transportTimeoutReopen.cancel(deviceId);
  cancelSubscriptionReplay(deviceId);
  // 在途建链可能正 park 在上线等待里(map 删除挡不住它):翻代,让它在等待
  // 结束后的复验处自我取消。
  openLinkCloseEpochs.set(deviceId, (openLinkCloseEpochs.get(deviceId) ?? 0) + 1);
  openLinkInFlight.delete(deviceId);
  for (const listener of [...(remoteLinkCloseListeners.get(deviceId) ?? [])]) {
    try { listener(); } catch { /* A consumer must not prevent the explicit close. */ }
  }
  daemonOutboundLinks.delete(deviceId);
  if (isDelegatedToLiveDaemon()) {
    closeOutboundLinkViaRemoteDaemon(deviceId, 'user');
  }
  client?.closeLink(deviceId, 'user');
}

/** 重开期间本地撤权时，撤销已成功建立的临时控制链路，保持 fail-closed。 */
function assertRemoteControlTargetEnabledAfterReopen(deviceId: string): void {
  try {
    assertRemoteControlTargetEnabled(deviceId);
  } catch (err) {
    closeRemoteLink(deviceId);
    throw err;
  }
}

/**
 * 本机在 device-link 网络中的设备 id(relay ack 下发);未连接 / 未 ack 时 null。
 * 供会话引用解析等消费方识别「指向本机自己的 deviceId」——深链是可复制的字符串,
 * 控制端生成的 `?device=` 链接可能被带回归属设备本机粘贴发送。
 */
export function getSelfDeviceId(): string | null {
  if (isDelegatedToLiveDaemon()) {
    return daemonEdgeState?.selfDeviceId ?? null;
  }
  return client?.getSelfDeviceId() ?? null;
}

/**
 * The display name is seeded at startup and updated by directory, presence and rename.
 * Group projection reads it without touching the settings file.
 */
export function getLocalDeviceDisplayName(): string {
  const id = getSelfDeviceId() ?? authManager.getDeviceId();
  const known = getControllerDisplayName(id);
  return (known && known !== id ? known : '') || deviceName();
}

/**
 * 被控电脑自身的身份,用于发给模型的设备说明里指明「本机」。
 * 名字优先取设备目录里用户为本机设置的名字(last-known 缓存),否则回退系统设备名;
 * 同一台设备的 id / 名字不随轮次变化。未连接时 id 缺省,说明里只写名字。
 */
export function getHostSourceDevice(): MessageSourceHostDevice {
  const deviceId = getSelfDeviceId() ?? undefined;
  const now = Date.now();
  // 每条远程消息都要用到;名字来自设置文件,短时缓存避免逐条读盘。改名后最多晚一分钟生效。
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

/** 控制端:对目标设备远程 invoke 一个 allowlist 内的 channel。
 *  被控端自身持有执行预算的 channel(desktop-cmd:run)按协议契约放宽隧道超时,
 *  避免与被控端执行超时对撞(见 INVOKE_TIMEOUT_OVERRIDES_MS)。 */
export async function remoteInvoke(
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: { preSend?: () => void; beforeDispatch?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; noResultCache?: boolean; background?: boolean; diagnosticSource?: 'renderer' | 'main'; liveProviderMetadata?: true },
): Promise<InvokeResultPayload> {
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
  options?: { preSend?: () => void; beforeDispatch?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; noResultCache?: boolean; background?: boolean; diagnosticSource?: 'renderer' | 'main' },
): Promise<InvokeResultPayload> {
  options?.preSend?.();
  assertNotStandby();
  assertRemoteControlTargetEnabled(deviceId);
  // 取消代次快照(不变量 3 的对称路径,review P1):等待上线期间用户 CLOSE_LINK
  // 时,上线后的发送会吃到 LINK_NOT_OPEN,而恢复回调若按**关闭后**的新代次重新
  // 建链,就把用户刚执行的断开又建了回来。代次在进入任何 await 之前快照,发送
  // 前与自动重开前都复验:跨过 CLOSE_LINK 的在途调用一律失效,不进恢复。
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
  if (options?.cancelBeforeWrite) {
    options.cancelBeforeWrite.throwIfAborted();
    // A one-off retry may use an existing link only. Do not join startup,
    // restore a closed link, or cross the daemon's local cancellation boundary.
    const readyClient = client;
    if (isDelegatedToLiveDaemon() || !readyClient?.isLinkReady(deviceId) || readyClient.needsLinkRecovery(deviceId)) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'guarded retry requires an existing ready link');
    }
    return readyClient.invoke(deviceId, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
      { ...options, diagnosticSource: options.diagnosticSource ?? 'main', preSend });
  }
  // Cleanup is best effort over the existing link. A late file/terminal close must never
  // reopen the remote session just to dispose its now-unwanted allocation.
  if (
    (channel === FILE_PEER_CHANNEL && (args[0] as { action?: unknown } | null)?.action === 'close')
    || (channel === DL_REMOTE_TERMINAL_CHANNEL && (args[0] as { op?: unknown } | null)?.op === 'close')
  ) {
    preSend();
    if (isDelegatedToLiveDaemon()) {
      if (!daemonOutboundLinks.has(deviceId)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'file cleanup requires an existing link');
      }
      return invokeOutboundViaRemoteDaemon(
        deviceId,
        { channel, args },
        resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
        options?.preSend ? { preSend } : undefined,
      );
    }
    if (!client?.isLinkReady(deviceId))
      throw new DeviceLinkError('LINK_NOT_OPEN', 'cleanup requires an existing link');
    return client.invoke(deviceId, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'), { ...options, diagnosticSource: options?.diagnosticSource ?? 'main', preSend });
  }
  const invoke = async (): Promise<InvokeResultPayload> => {
    // 熔断门禁(外层 guardInvoke)在连接等待之前:open 态快速失败,不消耗 1.5s 等待。
    await ensureOnlineForRequest(deviceId);
    // fail-closed 边界不得跨 await 失效:等待期间用户可能已关闭该设备控制(复验
    // 授权),或显式 CLOSE_LINK(复验取消代次)(review P1 ×2)。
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
          resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'),
          options?.preSend ? { preSend } : undefined,
        );
      } catch (err) {
        if (err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN') {
          daemonOutboundLinks.delete(deviceId);
        }
        throw err;
      }
    }
    if (!client) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
    // 同账号专用的 tryPeerInvoke 不用于 scoped peer；供应商分享直连由 DeviceLinkClient 的可靠传输层处理。
    if (!isScopedPeer(deviceId)) {
      // 直连会保存这个回调，之后在空闲关闭等定时器里调用（届时 preSend 可能已失效）。
      // 必须是 async：失效时返回 rejected promise，不能同步抛出绕过调用方的 .catch。
      const accelerated = await tryPeerInvoke(deviceId, channel, args, async (peer, nextChannel, nextArgs) => {
        preSend();
        return remoteInvoke(peer, nextChannel, nextArgs, { ...options, diagnosticSource: options?.diagnosticSource ?? 'main', preSend });
      });
      preSend();
      if (accelerated) return accelerated;
    }
    const invokeClient = client;
    await ensureInvokeLinkReady(
      () => invokeClient.needsLinkRecovery(deviceId),
      () => openRemoteLink(deviceId, { observed: false, preSend }),
      preSend,
    );
    return invokeClient.invoke(deviceId, { channel, args }, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'), { ...options, diagnosticSource: options?.diagnosticSource ?? 'main', preSend });
  };
  const run = (): Promise<InvokeResultPayload> =>
    invokeWithClosedLinkRecovery(
      invoke,
      // 已在外层 guardInvoke 观测内:openLink 失败由外层统一记账,不重复观测。
      // 重开前复验取消代次:openRemoteLink 自身按**调用时**代次快照,对本次
      // invoke 启动后发生的 CLOSE_LINK 无感知,必须由持有旧代次的这里拒绝。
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
  // 熔断门禁:目标设备连续超时判定无响应后,新请求立即以 DEVICE_UNRESPONSIVE 快速失败
  // (不占管道、不等 12~30s 超时),恢复由周期单飞探测驱动。tracker 未初始化时直通。
  if (!responsivenessTracker) return run();
  return responsivenessTracker.guardInvoke(deviceId, channel, run);
}

/**
 * 控制端:后台只读请求(如用量历史读取其它电脑)。本机不在控制对端时,建的链路声明后台能力,
 * 对端不进入受控状态。旧被控端不认该能力、仍会装 legacy '*':需要新建链路且对端未声明支持时,
 * 若本机仍无控制意图(无订阅)就立即关闭本次建的链路,以 UNSUPPORTED_CAPABILITY 失败,不发请求。
 * 链路已就绪(用户正在控制对端)时直接复用,不产生新的 link-open。
 */
/** Only account invalidation metadata is exposed; never forward raw push content to observers. */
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
    try { listener(deviceId, channel, detail); } catch { /* An observer never blocks forwarding to the renderer. */ }
  }
}

type BackgroundInvokeOptions = {
  preSend?: () => void; beforeDispatch?: () => void; assertScheduledModelCurrent?: () => void; skipScheduledModelRetry?: true; cancelBeforeWrite?: AbortSignal; noResultCache?: boolean; liveProviderMetadata?: true; ownFreshness?: true;
};

export async function remoteBackgroundInvoke(
  agentDeviceId: string,
  channel: string,
  args: unknown[],
  options?: BackgroundInvokeOptions,
): Promise<InvokeResultPayload> {
  const owner = activeOwnerScopeKey();
  const current = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  const assertCurrent = () => { if (!current()) throw new DeviceLinkError('NOT_CONNECTED', 'remote read account changed'); };
  assertCurrent();
  options?.preSend?.();
  // 分享来的供应商：任务记录里是 `share:<id>`，换成分享者那台电脑的本地 peer key。
  // The bounded metadata reader can use the existing catalog during a
  // temporary business-list outage while the signed Agent Net link is valid.
  const shareId = !options?.liveProviderMetadata && isShareAvailabilityRead(channel, args)
    ? parseProviderShareAgentDeviceId(agentDeviceId) : null;
  const retained = shareId ? findReceivedShareForExecution(shareId) : null;
  const deviceId = retained?.status === 'active'
    ? providerShareHostPeer(retained.shareId, retained.hostDeviceId)
    : options?.cancelBeforeWrite
      ? resolveRemoteAgentTarget(agentDeviceId)
      : await resolveRemoteAgentTargetWhenReady(agentDeviceId);
  assertCurrent();
  options?.preSend?.();
  const shared = deviceId !== agentDeviceId || parseProviderSharePeer(deviceId)?.role === 'host';
  if (!shared) return backgroundInvokeDevice(deviceId, channel, args, options);
  const peer = parseProviderSharePeer(deviceId);
  const share = peer?.role === 'host' ? getReceivedShares({ retainUnavailable: true }).find(row =>
    row.shareId === peer.shareId && row.hostDeviceId === peer.deviceId) : undefined;
  const accessEpoch = share ? providerShareAccessEpoch(share.shareId) : undefined;
  const closeEpoch = getRemoteLinkCloseEpoch(deviceId);
  const readStandbyCatalog = async (): Promise<InvokeResultPayload | null> => {
    // Presence is not reachability. Only the actual owner's advertised, authorized
    // standby directory can replace this read; never use it to satisfy live probes.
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
      // HTTP denials and the cross-region IPC denial retire this share only after
      // revalidating its scope. Missing policies and scope changes are not revocations.
      if ((error instanceof ServerApiError && (error.statusCode === 401 || error.statusCode === 403))
        || (error instanceof Error && 'code' in error && error.code === 'PERMISSION_DENIED')) {
        noteProviderShareAccessFailure(share.shareId);
      }
      throw error;
    }
    verify();
    return { ok: true, result: projectShareAvailabilityRead(result, channel, args) };
  };
  // A delegated M losing a task lease (e.g. after restart) is not proof that
  // O revoked the whole share. Only the actual owner's denial invalidates G's share generation.
  if (isShareAvailabilityRead(channel, args) && !options?.liveProviderMetadata
    && share?.status === 'active' && share.standbyOnline !== undefined && !(share.hostDeviceOnline ?? share.hostOnline)) {
    return await readStandbyCatalog()
      ?? { ok: false, error: { code: 'IPC_ERROR', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE } };
  }

  const refusedOwnerShare = peer?.role === 'host' && getReceivedShares({ retainUnavailable: true }).some(share =>
    share.shareId === peer.shareId && share.hostDeviceId === peer.deviceId) ? peer.shareId : undefined;
  try {
    // 跨区域分享：分享者电脑在另一个区域的 relay 上，经那条连接发送。
    const result = isCrossRegionProviderShareTarget(deviceId)
      ? await crossRegionInvoke(deviceId, channel, args, resolveRemoteInvokeTimeoutMs(channel, args, 'desktop'), options)
      : await backgroundInvokeDevice(deviceId, channel, args, options);
    assertCurrent();
    options?.preSend?.();
    if (result.ok) return result;
    if (!isProviderShareRefusal(result.error.code, result.error.message)) {
      if (!isTemporaryProviderMetadataFailure(result.error)) return result;
      // Do not catch a failed scope/cancellation check and enter fallback twice.
      return readStandbyCatalog().then(fallback => fallback ?? result);
    }
    noteProviderShareAccessFailure(refusedOwnerShare);
    // Agent recovery needs the owner's denial; catalog readers retain their
    // existing refusal envelope. IPC_ERROR here is a provider-policy refusal;
    // retain only its fixed code, never the owner's raw diagnostic/identity.
    const retainCause = channel === 'maker:remote-agent:v1';
    return { ok: false, error: {
      code: retainCause ? result.error.code : 'IPC_ERROR',
      message: retainCause && result.error.code === 'IPC_ERROR'
        ? `${PROVIDER_SHARE_UNAVAILABLE_MESSAGE}\n[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]`
        : PROVIDER_SHARE_UNAVAILABLE_MESSAGE,
    } };
  } catch (error) {
    if (!current()) throw error;
    if (error instanceof DeviceLinkError && isProviderShareRefusal(error.code, error.message)) {
      noteProviderShareAccessFailure(refusedOwnerShare);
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

/**
 * 分享者那台电脑(已解析成本地 peer key)的只读请求：relay 只在建链时登记受邀者这台电脑，没建过链的
 * 电脑直接发 invoke 会被当成不在分享名单里(`providerShare peer unavailable`)。与远程 Agent、手机代读
 * 分享同一条路：先建后台链路，再请求。
 */
export function providerShareHostInvoke(target: string, channel: string, args: unknown[]): Promise<InvokeResultPayload> {
  return remoteBackgroundInvoke(target, channel, args);
}

async function backgroundInvokeDevice(deviceId: string, channel: string, args: unknown[], options?: BackgroundInvokeOptions): Promise<InvokeResultPayload> {
  if (options?.liveProviderMetadata) return backgroundInvokeDeviceLive(deviceId, channel, args, { ...options, noResultCache: true });
  const epoch = getRemoteLinkCloseEpoch(deviceId);
  return invokeProviderMetadataContinuity(deviceId, channel, args,
    () => backgroundInvokeDeviceLive(deviceId, channel, args, options), () => {
      if (getRemoteLinkCloseEpoch(deviceId) !== epoch) return false;
      try { options?.preSend?.(); assertNotStandby(); assertRemoteControlTargetEnabled(deviceId); return true; }
      catch { return false; }
    }, options?.ownFreshness ? { ownFreshness: true } : undefined);
}

async function backgroundInvokeDeviceLive(deviceId: string, channel: string, args: unknown[], options?: BackgroundInvokeOptions): Promise<InvokeResultPayload> {
  options?.preSend?.();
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
  // 账号等调用方状态必须穿过建链、上线与排队等待，在实际发送边界复验。
  return remoteInvokeLive(deviceId, channel, args, options);
}

/**
 * 控制端:订阅被控端某 topic 的变更推送(push 驱动)。走 invoke 帧承载,被控端 dispatch
 * 拦截执行。带上本机设备名,供被控端横幅展示「正在被 X 控制」(与 openRemoteLink 同款)。
 */
export async function remoteSubscribe(
  deviceId: string,
  topics: string[],
): Promise<InvokeResultPayload> {
  topics = sharedTaskTopics(deviceId, topics);
  assertNotStandby();
  assertRemoteControlTargetEnabled(deviceId);
  if (!isDelegatedToLiveDaemon() && !client) {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
  }
  // 等待期间(上线等待 / 建链等待)窗口可能已退订/销毁(refcount 引用已移除):
  // 按当前快照过滤,只发仍被引用的 topics——照旧发送会在被控端留下本地已无
  // 引用、以后也不会退订的幽灵订阅(mobile 等待后 shouldSend 复验同款)。
  // 与授权复验同一条不变量:过滤必须发生在**最后一个 await 之后**、真正
  // client.invoke 之前(review P2 ×2:首轮只滤在 openRemoteLink 之前,建链
  // 最长还能再等一次完整 link-open,快照又过期了)。
  const liveTopicsNow = (): string[] => {
    const live = new Set(
      snapshotSubscriptions(deviceId).find((ref) => ref.deviceId === deviceId)?.topics ?? [],
    );
    return topics.filter((topic) => live.has(topic));
  };
  // 取消代次快照(不变量 3 的对称路径,与 remoteInvoke 同款):等待期间用户
  // CLOSE_LINK 后,这条在途订阅不得按需把用户刚关的链路重新建起来。只挡跨过
  // CLOSE_LINK 的在途调用;之后的新调用(重放重试 / 用户重开)按新代次照常。
  const closeEpoch = openLinkCloseEpochs.get(deviceId) ?? 0;
  const run = async (): Promise<InvokeResultPayload> => {
    await ensureOnlineForRequest(deviceId);
    let liveTopics = liveTopicsNow();
    if (liveTopics.length === 0) return { ok: true, result: null };
    if (isDelegatedToLiveDaemon()) {
      if (!daemonOutboundLinks.has(deviceId)) {
        if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
        }
        await openRemoteLink(deviceId, { observed: false });
        liveTopics = liveTopicsNow();
        if (liveTopics.length === 0) return { ok: true, result: null };
      }
      if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while restoring subscriptions');
      }
      assertRemoteControlTargetEnabledAfterReopen(deviceId);
      try {
        return await invokeOutboundViaRemoteDaemon(deviceId, {
          channel: DL_SUBSCRIBE_CHANNEL,
          args: [
            {
              topics: liveTopics,
              controllerName: deviceName(),
              capabilities: [...CONTROLLER_CAPABILITIES],
            },
          ],
        });
      } catch (err) {
        if (err instanceof DeviceLinkError && err.code === 'LINK_NOT_OPEN') {
          daemonOutboundLinks.delete(deviceId);
        }
        throw err;
      }
    }
    if (!client) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
    if (client.needsLinkRecovery(deviceId) || (requiresSessionLink(liveTopics) && !client.isLinkReady(deviceId))) {
      if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while waiting to reconnect');
      }
      // 已在外层 guardInvoke 观测内(remoteSubscribe 整体被 guard):不重复观测。
      await openRemoteLink(deviceId, { observed: false });
      // 建链是新的 await 边界:引用可能又变了,发送前按最新快照重取。
      liveTopics = liveTopicsNow();
      if (liveTopics.length === 0) return { ok: true, result: null };
    }
    if ((openLinkCloseEpochs.get(deviceId) ?? 0) !== closeEpoch) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while restoring subscriptions');
    }
    assertRemoteControlTargetEnabledAfterReopen(deviceId);
    if (!client) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
    return client.invoke(deviceId, {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [
        {
          topics: liveTopics,
          controllerName: deviceName(),
          capabilities: [...CONTROLLER_CAPABILITIES],
        },
      ],
    });
  };
  // 同一张熔断门禁盖住「重开 link + subscribe」整段(单席位,内部 openLink 的失败不
  // 重复计 strike):设备无响应期间 bootstrap 快速失败,恢复后由 tracker 重放订阅。
  if (!responsivenessTracker) return run();
  return responsivenessTracker.guardInvoke(deviceId, DL_SUBSCRIBE_CHANNEL, run);
}

/** 控制端:取消订阅被控端某 topic。 */
export async function remoteUnsubscribe(
  deviceId: string,
  topics: string[],
): Promise<InvokeResultPayload> {
  topics = sharedTaskTopics(deviceId, topics);
  assertNotStandby();
  if (isDelegatedToLiveDaemon()) {
    return invokeOutboundViaRemoteDaemon(deviceId, {
      channel: DL_UNSUBSCRIBE_CHANNEL,
      args: [{ topics }],
    });
  }
  if (!client) throw new Error('[DEVICE_LINK_NOT_CONNECTED] device-link client not initialized');
  return client.invoke(deviceId, { channel: DL_UNSUBSCRIBE_CHANNEL, args: [{ topics }] });
}

// ─── 手机推送(notify 帧,经 relay 下发 APNs)───────────────────────────────────

const mobileNotifyDeduper = new MobileNotifyDeduper();
let notificationActivity: ((sessionId: string) => AgentIslandSessionSnapshot | undefined) | undefined;
let notificationRequestIds: ((sessionId: string) => string[]) | undefined;

/**
 * 会话终态时给本账号已注册推送 token 的手机发系统推送(fire-and-forget)。
 * 静默跳过的场景(返回 false):
 *  - relay 未连接 / server 未声明 notify capability(老 relay,黑洞防护)
 *  - 该任务开了「消息免打扰」(含代输入等不走会话终态路径的调用方)
 *  - 有控制端正订阅该会话的实时流(session:<id> topic)——人已经在手机上看着这
 *    个会话,系统推送只会重复打扰
 *  - 同 session + kind 5s 短窗去重
 * 手机端是否收得到由手机侧开关决定(注册/注销 token),桌面端不再设第二个开关。
 */
export function sendMobileSessionNotify(payload: {
  sessionId: string;
  title: string;
  kind: MobileSessionEventKind;
  /** 内容摘要(最近一条 assistant 内容 / 定时任务结果),缺省回退终态短文案 */
  detail?: string;
  fallbackBody?: string;
  eventId?: string;
  /** 伙伴主任务的 Bot id；让手机按伙伴聊天打开通知。 */
  teammateBotId?: string;
  teammateAvatar?: NotifySender['avatar'];
  /**
   * 发起时捕获的 getMobileNotifyGeneration()。调用路径里有 await(取正文/等
   * 其它通道)时必传:与当前代次不一致说明期间发生过登出/失去持有权,任务
   * 过期丢弃,不得把旧账号的通知发进新账号的链路。
   */
  generation?: number;
  /**
   * 这条提醒来自其它设备(device-link)的任务:本机上可能恰有同 id 的无关任务行,
   * 那一行的静音标记管不到这条远端事件,不参与手机通道的免打扰判定。
   */
  muteExempt?: boolean;
  /** Explicit schedule notifications follow the schedule preference, not Agent Island attention. */
  attentionExempt?: boolean;
  /** Execution host for a remotely mirrored session. */
  remoteDeviceId?: string;
  /** needs-reply only: one waiting tool permission the alert describes and can answer. */
  permission?: PermissionAlert;
  /** needs-reply only: the one question the agent is waiting on. */
  question?: QuestionAlert;
  /** The alert offers a text reply into this task. */
  reply?: boolean;
}): boolean {
  if (!isDelegatedToLiveDaemon() && !client) return false;
  // 「消息免打扰」任务不推手机。放在这里而不是各调用方:代输入等旁路不经过
  // notification:show-session-event,这里是所有发起方的唯一出口。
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
  // A watching desktop may forward the same stable event even when this host
  // suppresses its own push. Keep its identity on the execution host as well.
  if (!payload.remoteDeviceId) trackMobileNotification({ id: notificationId, sessionId: payload.sessionId, kind: payload.kind,
    requestIds: payload.kind === 'needs-reply' ? notificationRequestIds?.(payload.sessionId) ?? [] : [] });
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
    ...(payload.teammateAvatar ? { teammateAvatar: payload.teammateAvatar } : {}),
    ...(payload.permission ? { permission: payload.permission } : {}),
    ...(payload.question ? { question: payload.question } : {}),
    ...(payload.reply ? { reply: true } : {}),
  }) };
  const sent = isDelegatedToLiveDaemon()
    ? sendNotifyViaRemoteDaemon(notifyPayload)
    : client ? sendNotifyToPhones(client, notifyPayload) : false;
  if (sent) {
    mobileNotifyDeduper.recordSent(payload.sessionId, payload.kind, now, payload.eventId);
    log.debug(`mobile notify sent: session=${payload.sessionId.slice(0, 8)} kind=${payload.kind}`);
  }
  return sent;
}

/**
 * 发手机推送：主连接照常发；主连接是 Agent-Net 且允许旧连接时，Agent-Net 送不到的手机再经 Device Link 中转连接补发
 * （notifyFallback.ts）。Agent-Net 关着时主连接就是 Device Link，只发这一份，和原来一样。
 */
function sendNotifyToPhones(target: PeerLinks, payload: NotifyPayload): boolean {
  const sent = target.sendNotify(payload);
  const covered = primaryUsesEncryptedTransport ? agentNetNotifyCoverage() : null;
  const legacy = covered && target === client ? compatibilityConnection?.() ?? null : null;
  if (!covered || !legacy) return sent;
  let extra = false;
  // 手机：presence 见过的，加上账号设备列表里的（在后台、此刻离线的也在里面）。
  const phones = [...new Set([...knownMobileDeviceIds(), ...agentNetListedPhones()])];
  for (const copy of notifyOutsideAgentNet(payload, sent, covered, phones, target.getSelfDeviceId())) {
    extra = legacy.sendNotify(copy) || extra;
  }
  if (extra) log.debug(`mobile notify also sent on the Device Link relay for phones Agent-Net does not reach`);
  return sent || extra;
}

/** Phone push for a 分工 step that stopped for the user (bot-group-chat.md §8.3). */
export function sendMobileBotGroupNotify(payload: {
  groupId: string;
  title: string;
  body: string;
  /** Unique per settled step, so a redo of the same step notifies again. */
  eventId: string;
  generation?: number;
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
  });
  const sent = isDelegatedToLiveDaemon()
    ? sendNotifyViaRemoteDaemon(notifyPayload)
    : client ? sendNotifyToPhones(client, notifyPayload) : false;
  if (sent) mobileNotifyDeduper.recordSent(key, 'needs-reply', now, payload.eventId);
  return sent;
}
