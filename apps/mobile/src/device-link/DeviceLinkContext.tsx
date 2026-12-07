import Constants from 'expo-constants';
import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from './deviceLinkActions';
import { DirectLinkTransport } from './DirectLinkTransport';
import { tryMobilePeerInvoke, resetMobilePeer } from './peerFileRegistry';
import { isHistoryViewUnavailable, type HistoryWorkPatch } from '@cindy/maker-shared/message-window';
import { findRemoteHistoryView } from '@/session/remoteHistoryView';
import {
  invalidateControlledPluginEnginesCache,
  invalidatePluginEnginesCache,
  resetControlledPluginEnginesBackoff,
  setMobileAppForegroundForPluginEngines,
} from '@/session/pluginEngines';
import { BACKGROUND_STOP_GRACE_MS, createBackgroundConnection } from './backgroundConnection';
import { invokeSendEvidence } from './invokeSendEvidence';
import { invokeWithHistoryViewCapability } from './historyViewCapability';
import { createRecoveryDiagnostics, settleMeasuredSnapshot, type RecoveryPhase } from './recoveryDiagnostics';
import { classifySyncErrorCode } from '@/debug/syncErrorCode';
import { observedHostModelGroupDeviceIds } from '@/session/hostModelGroups';
import { confirmTrackedSubscription, releaseTrackedSubscription, SubscriptionAcknowledgements } from './subscriptionAcknowledgements';
import { TASK_ACTIVITY_CAPABILITY, TASK_ACTIVITY_SNAPSHOT } from '@cindy/device-link';
import { receiveHostTaskActivity } from '../widgets/foregroundTaskActivity';
import { AppState, Platform } from 'react-native';
import {
  getEffectiveAppState,
  reconcileForegroundStateFromNative,
  subscribeAppForegroundState,
} from '@/platform/appForegroundState';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { dispatchCredentialSwitchOutcome } from '@/session/credentialSwitchOutcome';
import { mobileRuntimeIdentity } from '@/debug/mobileRuntimeIdentity';
import {
  RoutedDeviceLinkClient,
  type DeviceLinkClientOptions,
  createDirectRuntimeBridge,
  isSharedTaskPeer,
  isScopedPeer,
  confirmRemoteSessionDeletion,
  remoteSessionDeleteTarget,
  SESSION_DELETE_STATUS_CHANNEL,
  probeSharedTaskHost,
  isBotGroupViewTopic,
  sharedTaskTopics,
  SHARED_TASK_CAPABILITY,
  DeviceLinkError,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  providerPickerListArgs,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  DL_VOICE_CALL_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  DL_REMOTE_TERMINAL_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  FILE_BROWSER_EVENT_CHANNEL,
  FILE_PEER_CHANNEL,
  PLUGIN_COLLECTION,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  parseRemoteResourceChangedPayload,
  parseRemoteVoiceCallPushPayload,
  parseRemoteTerminalPushPayload,
  type DeviceLinkConnectionIssue,
  type DeviceLinkStatus,
  type DeviceView,
  type Envelope,
  type InvokeResultPayload,
  type LinkAcceptPayload,
  type PresenceSnapshot,
  type PushPayload,
  type RemoteResourceChangedPayload,
  type RemoteVoiceCallPushPayload,
  type RemoteTerminalPushPayload,
  type Topic,
  decodeModelSpeedPayload,
  MetadataContinuityReader,
  isProviderAccessDeniedError,
  normalizeAgentNetReportedName,
  readWolPeerLinkIdentity,
  type WolPeerLinkIdentity,
} from '@cindy/device-link';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { PROJECT_ALIASES_GET_CHANNEL, PROJECT_ALIASES_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import {
  acceptRemoteProjectAliasesChanged,
  refreshRemoteProjectAliases,
  REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS,
  removeRemoteProjectAliases,
  setRemoteProjectAliasesAccount,
  suspendRemoteProjectAliases,
  suspendRemoteProjectAliasesForReleasedTopics,
} from '@/session/remoteProjectAliases';
import { deviceLinkWsUrl, DEVICE_LINK_API_BASE_URL, getOfficialAgentNetApiBaseUrl, getOfficialDeviceLinkApiBaseUrl } from '@/config/env';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { useAuth } from '@/auth/AuthContext';
import { useSelfHostedRelayRouteGeneration } from './selfHostedRelay';
import { getMobileAgentNetPreferences, useMobileAgentNetPreferences, waitForMobileAgentNetPreferences,
  mobileAgentNetAllowsLegacy, mobileAgentNetRequiresEncryption } from './agentNetPreferences';
import { isMobileAgentNetActive, openMobileAgentNetSocket, mobileAgentNetShouldUseLegacyPeer,
  mobileAgentNetShouldProbeLegacyPeer, mobileAgentNetPrefersPrimary, verifyMobileAgentNetTransportProof,
  connectMobileAgentNetSessionPeer, mobileAgentNetPeerConnectedAt, mobileAgentNetPeerRoute, mobileAgentNetPeerState, mobileAgentNetRelayStalled,
  mobileAgentNetSession, notifyMobileAgentNetNetworkChanged, useMobileAgentNetSessions,
  clearMobileAgentNetIdentityRefusal, isMobileAgentNetDirectoryPending, subscribeMobileAgentNetDirectory } from './agentNetRuntime';
import { AgentNetSessionLinks, agentNetSessionLane, isIpv4Literal, isUsableIpv6Candidate, outboundOnSession, routeSessionPeers, type PeerLinks } from '@cindy/agent-net/portable';
import { installPeerStreamTransport } from './peerFileRegistry';
import { mobileAgentNetTransportProof } from './agentNetMode';
import { ensureMobileAgentNetIdentity, hasStoredMobileOfficialAgentNetIdentity,
  loadExistingMobileAgentNetModeIdentity } from './agentNetIdentity';
import { MobileAgentNetEngine } from './agentNetNative';
import { registerMobileDeviceRejoin, rejoinRemovedMobileDevice, restartMobileConnectionAfterRejoin } from './deviceRejoin';
import { currentSelfHostedRelayFrameAuth } from './selfHostedRelayFrameAuth';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  waitForSelfHostedRelayRoute,
} from './selfHostedRelayRouting';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { presenceSnapshotMateriallyEqual } from './presenceDevices';
import { useSharedTaskApi } from './useSharedTaskApi';
import { bindMobileAgentNetSharing, mobileAgentNetSharingEnabled } from './agentNetSharing';
import {
  applyAccessRevokedFrame,
  withAccessRevokedHandling,
} from '@/device-link/accessRevoked';
import {
  clearAllDeviceProviders,
  evictDeviceProviders,
  getCachedDeviceProviders,
  markDeviceProvidersStale,
  type DeviceProvidersPayload,
} from '@/device-link/deviceProvidersCache';
import {
  clearAllProviderShareCatalogs,
  evictProviderShareCatalogs,
} from '@/device-link/providerShareCatalogCache';
import {
  evictAgentCapabilitiesForDevice,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
} from '@/session/agentCapabilitiesCache';
import { createDeviceCatalogRefresh } from '@/device-link/deviceCatalogRefresh';
import { evictComposerPaletteCacheForDevice, resetComposerPaletteCache } from '@/session/composerPaletteCache';
import {
  evictComposerPluginCacheForDevice,
  invalidateComposerPluginCatalogCache,
  resetComposerPluginConnection,
} from '@/session/remoteComposerPlugins';
import {
  evictPluginResultCardCacheForDevice,
  invalidatePluginResourceCache,
  markPluginResultCardCacheStaleForDevice,
  markPluginResultCardCacheStaleForReleasedTopics,
} from '@/session/pluginResultCardCache';
import {
  evictTaskTagCatalog,
  resetTaskTagCatalogCache,
  writeTaskTagCatalog,
} from '@/session/taskTagCatalogCache';
import { clearAllDeviceModelMeta, evictDeviceModelMeta } from '@/device-link/deviceModelMetaCache';
import { dispatchFileBrowserWatchEvent } from '@/device-link/fileBrowserWatch';
import {
  handlePeerLinkCloseFrame,
  invalidatePeerLinkState,
  liftRehydrateSuppressionForNewConnection,
  liftRehydrateSuppressionOnExplicitOpen,
  updateRehydrateSuppressionOnLinkClose,
} from '@/device-link/linkClose';
import { resolveMobileInvokeTimeoutMs } from '@/device-link/invokeTimeouts';
import {
  classifySnapshotBatchFailure,
  rehydrateDeviceLinkPeer,
  type DeviceLinkRehydrateSendOptions,
} from '@/device-link/rehydrate';
import {
  PeerRecoveryOpenIntentRegistry,
  PeerRecoveryScheduler,
  type PeerRecoveryResult,
} from '@/device-link/peerRecoveryScheduler';
import {
  clearSessionScheduleIndexCache,
  invalidateOfflineScheduleIndexFailureFor,
  invalidateScheduleIndexForDevice,
  invalidateScheduleIndexesAfterLinkRecovery,
} from '@/session/scheduleIndex';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { useMobileRemoteReadRecovery } from '@/session/useMobileRemoteReadRecovery';
import {
  runSessionMessagesSnapshotSingleFlight,
  runSessionPendingInteractionsSnapshotSingleFlight,
  runSessionProjectionSnapshotSingleFlight,
} from '@/device-link/sessionSnapshotSingleFlight';
import { createRnWebSocket } from '@/device-link/rnWebSocket';
import {
  DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL,
  type MobileGoalStatusPayload,
  type MobileVoiceDictionarySnapshotResult,
} from '@cindy/maker-shared/device-link-contract';
import {
  DeviceLinkTopicRegistry,
  markHeldRemoteTopicsSubscribed,
  markRemoteTopicsUnsubscribed,
  normalizeDeviceLinkTopics,
  resolvePeerRecoveryPlan,
  topicsMissingRemoteAck,
} from '@/device-link/topicRegistry';
import {
  applyRemoteProjectOrderPush,
  resetRemoteProjectOrderPushFence,
  SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL,
} from '@/session/remoteProjectOrder';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { applyMobileVoiceDictionarySnapshot } from '@/session/mobileVoiceDictionaryCache';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import {
  acquireDeviceSendSlot,
  buildDeviceResponsivenessProbeArgs,
  classifyDeviceSendFailure,
  classifyDeviceSendSuccess,
  classifyLinkOpenFailure,
  clearDeviceResponsivenessTrackingFor,
  createDeviceSendCohort,
  DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
  isDeviceProbeDue,
  noteAppLifecycleState,
  resetDeviceResponsivenessTracking,
  settleDeviceSend,
  unresponsiveDevicesStore,
} from '@/device-link/unresponsiveDevicesStore';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import { buildMobileDeviceName } from '@/device-link/mobileDeviceIdentity';
import {
  capturePresenceAvailabilityEpoch,
  clearPresenceWipeTimer,
  clearPresenceWipeTimers,
  createPresenceAvailabilityEpochs,
  extendPresenceWipeTimerFloor,
  getOrCreatePresenceTrackedRequest,
  isInvokeResultReachabilityEvidence,
  isPresenceAvailabilityEpochCurrent,
  isPresenceEligibleForRemoteRequest,
  markPresenceAvailabilityEpoch,
  reconcileAvailabilityAfterInboundFrame,
  reconcileOfflineVerdictAfterResponse,
  type PresenceTrackedRequest,
  type PresenceUnavailableVerdict,
  type PresenceWipeTimerEntry,
  resetPresenceAvailabilityEpochs,
  resetPresenceAvailabilityForConnection,
  schedulePresenceWipeTimer,
  shouldAdvanceDeviceAvailabilityEpoch,
  updatePresenceAvailability,
} from '@/device-link/presenceRecovery';
import { createOfflineMirrorWipeQueue } from '@/device-link/offlineMirrorWipeQueue';
import { AGENT_NET_PEER_RECONNECT_WAIT_MS, createAgentNetPeerReconnectWaits, isAgentNetPeerReconnecting } from '@/device-link/agentNetPeerReconnect';
import {
  createMobileAgentNetSessionUpgradeController,
  type MobileAgentNetSessionUpgradeController,
} from '@/device-link/agentNetSessionUpgrade';
import {
  bridgeLatestMessagePage,
  listMessagesWithPayloadRetry,
  shouldKeepOlderMessagesAffordance,
} from '@/session/messagePaging';
import type { InputProjection, PendingInteraction, RemoteMessage } from '@/session/types';
import { NO_DEVICE_CONNECTIONS, readDeviceConnections, type ReadDeviceConnections } from './deviceManagementConnection';
import { prepareVisualMockDeviceLinkContext } from '@/debug/visualMock';
import { meterDeviceLinkInvokes, recordDeviceLinkPush } from '@/debug/deviceLinkTraffic';
import { decodeDeflateRawBase64TextBounded, decodeGzipBase64TextBounded } from '@/utils/gzipBase64';
import { gunzipBase64OffThread } from '@/utils/gunzipOffThread';
import { createLowPriorityReadGate, isLowPriorityRead, type LowPriorityReadGate } from './lowPriorityReadGate';
import { invokeMetricLabel, jankMetricsEnabled, recordInvokeSent, recordInvokeTransfer, recordPresenceUpdate, recordPushHandled } from '@/debug/jankMetrics';
import { localNetworkStore, type NetworkState } from '@/device-link/localNetworkStatus';

const UNKNOWN_IP_CHECK_MIN_INTERVAL_MS = 1_000;

/**
 * Normalizes OS local interface IPs into a deterministic signature for route-change detection.
 * Used when iOS `expo-network` reports `UNKNOWN` (e.g. active VPN/TUN) across Wi-Fi ↔ cellular switches.
 */
function normalizeLocalIpSignature(raw: readonly string[] | null | undefined): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const seen = new Set<string>();
  for (const item of raw) {
    const ip = typeof item === 'string' ? item.trim().split('%')[0] : '';
    if (!ip || seen.has(ip)) continue;
    if (isIpv4Literal(ip)) {
      if (ip === '0.0.0.0' || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      seen.add(ip);
    } else if (ip.includes(':') && isUsableIpv6Candidate(ip)) {
      seen.add(ip);
    }
  }
  return seen.size > 0 ? [...seen].sort().join(',') : null;
}

export interface DeviceLinkConnectionState {
  status: DeviceLinkStatus;
  /** Per-device status describes the usable data path; signaling remains separately observable. */
  signalingStatus?: DeviceLinkStatus;
  usingRetainedDirect?: boolean;
  connectionEpoch: number;
  connectionIssue: DeviceLinkConnectionIssue | null;
}

export interface DeviceLinkInvokeOptions {
  preSend?: () => void;
  noResultCache?: boolean;
  background?: boolean;
  /** Only for the outbox's one legacy page read after an exact-ID refusal. */
  legacyHistoryConfirmation?: true;
  /** This request's write receipt: called once, at its first write (see `invokeSendEvidence`). */
  onRequestWritten?: () => void;
  /** Called once when the request is known not to have been written (no write receipt, no transport holding it). */
  onNotSent?: () => void;
}

export interface DeviceLinkContextValue {
  status: DeviceLinkStatus;
  signalingStatus?: DeviceLinkStatus;
  usingRetainedDirect?: boolean;
  /** The official connection used by shared tasks; the primary connection in official mode. */
  sharedTaskConnection?: DeviceLinkConnectionState;
  getConnectionState?(deviceId: string): DeviceLinkConnectionState;
  /** Read current peer routes and RTT from local transport state without opening a link. */
  getDeviceConnections: ReadDeviceConnections;
  /** Live ref-backed connection epoch for async handoffs that outlive a screen. */
  getConnectionEpoch?(deviceId: string): number;
  /** The link currently carrying this peer (connection, its epoch, peer link generation); null before a client exists. */
  getPeerLinkIdentity?(deviceId: string): WolPeerLinkIdentity | null;
  /** Current online relay capability; undefined while not connected. */
  sharedTaskAvailable?: boolean;
  /** Peers with queued, running, or retrying recovery work. Read-only UI projection. */
  recoveringDeviceIds: ReadonlySet<string>;
  /** 连接层可分类的失败原因(鉴权失效/被顶号/超限/版本不符);null = 无异常 */
  connectionIssue: DeviceLinkConnectionIssue | null;
  presenceVersion: number;
  /** Incremented only on availability/connection/revocation changes; ignores relay ↔ direct path switches. */
  availabilityVersion?: number;
  connectionEpoch: number;
  /** Incremented when an authoritative roster denial retires mounted directory views. */
  rosterVersion: number;
  /** Per-device invalidation for received provider-share catalogs. */
  providerShareCatalogVersions?: Readonly<Record<string, number>>;
  /** Current remote ACK identity; null until every requested topic is confirmed. */
  getSubscriptionIdentity?(deviceId: string, topics: readonly Topic[]): number | null;
  lastPresenceSnapshot: PresenceSnapshot | null;
  /** Coalesced per-device snapshots from the most recent presence flush (no dropped devices within a burst). */
  lastPresenceBatch?: readonly PresenceSnapshot[];
  /** 当前 relay 连接代内的逐设备 availability；null = 本代尚无权威 verdict。 */
  getPresenceAvailability(deviceId: string): boolean | null;
  /** 逐设备的可用性/重连代次：忽略其它设备 presence、直连/中继切路径与在线态 busy/改名抖动。 */
  getDevicePresenceEpoch?(deviceId: string): number;
  /**
   * Read the account device roster. `fresh` starts a new REST snapshot instead of
   * joining a request that may have started before the caller's reconciliation fence.
   */
  readDeviceList(options?: { fresh?: boolean }): Promise<{ devices: DeviceView[]; stale?: boolean; partial?: boolean;
    accountDirectory?: true;
    displayBudget?: { remainingMs: number } }>;
  openLink(deviceId: string): Promise<LinkAcceptPayload>;
  /** 丢弃已结算的开链缓存并真正重开；并发重开仍按设备单飞。 */
  reopenLink(deviceId: string): Promise<LinkAcceptPayload>;
  recoverWaitingPeer(deviceId: string): Promise<boolean>;
  closeLink(deviceId: string): void;
  getUserCloseEpoch?(deviceId: string): number;
  onUserClose?(deviceId: string, listener: () => void): () => void;
  /** Acquire before background grace ends; always release on settlement/cancellation. Hard deadline enforced by lifecycle. */
  beginBackgroundTransition?(): () => void;
  /**
   * Keep (or bring back) the relay connection while the app is in the background, for one
   * bounded action the person took from a notification. Returns the release; always call it.
   */
  holdBackgroundConnection?(): () => void;
  /**
   * opts.preSend:在连接就绪并从 invoke 队列出队后、实际发送前的同步检查点。抛错即
   * 中止本次发送(错误原样上抛)。供写序敏感的调用方(patchHomeSession 的 isLatest
   * 屏障)把「过期即放弃」判定贴到实际发送点——重连或排队期间写可能被同字段新写
   * 取代,等待前的检查不够晚。
   * opts.onRequestWritten:本次业务请求可能已写出时(Device Link 首次 socket 写出、Agent-Net 会话收下请求、
   * 直连路径尝试过)在调用结束前调用一次;握手帧不算。
   * opts.onNotSent:调用失败且确知本次业务请求没有写出时,在调用结束前调用一次:失败时写出回执没有来过,
   * 也没有哪条传输还拿着这次请求(还没交给传输就退出的每一处,以及传输自己结束了却没有写出:Device Link 与
   * Agent-Net 只在写出时给回执,见各自 `invoke` 的 `onRequestWritten`)。两者互斥、各至多一次;成功返回时
   * 两者都可能没有(结果缓存等),失败时恰有其一(调度要求 N-1、O-3;提前退出点表见
   * docs/dev-rules/plugin-mobile-implementation.md「写出与否的判据」)。
   */
  invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args?: unknown[],
    opts?: DeviceLinkInvokeOptions,
  ): Promise<T>;
  // `owner` is a stable id for the mounted consumer (e.g. `session:<id>`, `device:<id>`),
  // so repeated subscribes from resync/retry are idempotent and a topic is only released
  // when its last owner unsubscribes.
  subscribe(owner: string, deviceId: string, topics: string[]): Promise<void>;
  unsubscribe(owner: string, deviceId: string, topics: string[]): Promise<void>;
  /** 被控端 runtime Agent roster 发生变化时通知当前控制端页面。 */
  onAgentsChanged: (listener: (deviceId: string) => void) => () => void;
  /** 模块中立的远程资源失效事件；页面收到后按 collection/ref 重拉。 */
  onRemoteResourceChanged: (
    listener: (deviceId: string, payload: RemoteResourceChangedPayload) => void,
  ) => () => void;
}

const DeviceLinkContext = createContext<DeviceLinkContextValue | null>(null);
const recoveryDiagnostics = new WeakMap<PeerLinks, ReturnType<typeof createRecoveryDiagnostics>>();
/** Per client, so a queued read can never join across an account or transport change. */
const lowPriorityReadGates = new WeakMap<PeerLinks, LowPriorityReadGate>();
function lowPriorityReadGateFor(client: PeerLinks): LowPriorityReadGate {
  let gate = lowPriorityReadGates.get(client);
  if (!gate) {
    gate = createLowPriorityReadGate();
    lowPriorityReadGates.set(client, gate);
  }
  return gate;
}

/**
 * 本控制端声明的端到端可选能力(link-open 与 subscribe 两处共用同一份,漏一处会让
 * 被控端按能力缺失降级)。被控端只在看到对应能力后才发送新 wire 形状。
 */
const CONTROLLER_CAPABILITIES = [
  ...(Platform.OS === 'ios' ? [TASK_ACTIVITY_CAPABILITY] : []),
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  // maker:event 微批:被控端把同一会话的连续事件合并成一帧,本端拆包后逐条消费
  // (见 remoteSessionStore 的 MAKER_EVENT_BATCH_CHANNEL 分支)。
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  // 工具行只从 messages:created 建;tool_result 事件不读正文,tool_use 事件只当边界
  // (update_plan 例外,被控端照发 input)。见 remoteSessionStore.applyMakerEvent。
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
  // 重连后 rebuildSessionSnapshot 重读打开中的任务页;被控端因此把重连前已读且折叠的任务
  // 保持折叠到重读完成,离线积压不留历史详情。
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  // 认识「待切到插件引擎」的意图(sessionAgentSwitch 把它单独交给插件引擎的展示)。
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
];
const SAME_ACCOUNT_CONTROLLER_CAPABILITIES = [
  CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1,
  ...CONTROLLER_CAPABILITIES, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
];
const controllerCapabilitiesFor = (deviceId: string) =>
  isScopedPeer(deviceId) ? CONTROLLER_CAPABILITIES : SAME_ACCOUNT_CONTROLLER_CAPABILITIES;

// 任意目标端真实应答的独立时序证据。它不等同于 presence verdict,也不参与 IPC/DB
// 响应性熔断;只用于判定并发返回的 unavailable 是否已被更晚目标应答推翻。
const remoteResponseEvidenceEpochs = createPresenceAvailabilityEpochs();
const remoteResponseEvidenceListeners = new Set<(deviceId: string) => void>();
const remoteAgentRosterListeners = new Set<(deviceId: string) => void>();
const remoteTaskTagsChangedListeners = new Set<(deviceId: string, tags: unknown) => void>();
export function subscribeRemoteTaskTagsChanged(
  listener: (deviceId: string, tags: unknown) => void,
): () => void {
  remoteTaskTagsChangedListeners.add(listener);
  return () => {
    remoteTaskTagsChangedListeners.delete(listener);
  };
}
const remoteSubscriptionAccountsChangedListeners = new Set<(deviceId: string) => void>();
export function subscribeRemoteSubscriptionAccountsChanged(listener: (deviceId: string) => void): () => void {
  remoteSubscriptionAccountsChangedListeners.add(listener);
  return () => { remoteSubscriptionAccountsChangedListeners.delete(listener); };
}
const remoteFavoritesChangedListeners = new Set<(deviceId: string) => void>();
const remoteProjectAliasesChangedListeners = new Set<(deviceId: string) => void>();
export function subscribeRemoteProjectAliasesChanged(listener: (deviceId: string) => void): () => void {
  remoteProjectAliasesChangedListeners.add(listener);
  return () => { remoteProjectAliasesChangedListeners.delete(listener); };
}
export function subscribeRemoteFavoritesChanged(listener: (deviceId: string) => void): () => void {
  remoteFavoritesChangedListeners.add(listener);
  return () => { remoteFavoritesChangedListeners.delete(listener); };
}
/**
 * 被控端 `maker:orca:worker-changed`(payload `{leadSessionId}`)。只在控制端持有
 * `session:<leadSessionId>` topic 时送达(会话页聚焦期间);收到后按 Lead 重拉 Worker 列表。
 */
const remoteOrcaWorkerChangedListeners = new Set<(deviceId: string, leadSessionId: string) => void>();
export function subscribeRemoteOrcaWorkerChanged(
  listener: (deviceId: string, leadSessionId: string) => void,
): () => void {
  remoteOrcaWorkerChangedListeners.add(listener);
  return () => { remoteOrcaWorkerChangedListeners.delete(listener); };
}
const remoteBotChangedListeners = new Set<(deviceId: string, channel: string, payload: unknown) => void>();
export function subscribeRemoteBotChanges(listener: (deviceId: string, channel: string, payload: unknown) => void): () => void {
  remoteBotChangedListeners.add(listener);
  return () => { remoteBotChangedListeners.delete(listener); };
}

const remoteResourceChangedListeners = new Set<(
  deviceId: string,
  payload: RemoteResourceChangedPayload,
) => void>();

const remoteVoiceCallEventListeners = new Set<(
  deviceId: string,
  payload: RemoteVoiceCallPushPayload,
) => void>();

export function subscribeRemoteVoiceCallEvent(
  listener: (deviceId: string, payload: RemoteVoiceCallPushPayload) => void,
): () => void {
  remoteVoiceCallEventListeners.add(listener);
  return () => {
    remoteVoiceCallEventListeners.delete(listener);
  };
}

const remoteVoiceCallHostDisconnectedListeners = new Set<(deviceId: string) => void>();

export function subscribeRemoteVoiceCallHostDisconnected(
  listener: (deviceId: string) => void,
): () => void {
  remoteVoiceCallHostDisconnectedListeners.add(listener);
  return () => {
    remoteVoiceCallHostDisconnectedListeners.delete(listener);
  };
}

const remoteTerminalEventListeners = new Set<(
  deviceId: string,
  payload: RemoteTerminalPushPayload,
) => void>();

export function subscribeRemoteTerminalEvent(
  listener: (deviceId: string, payload: RemoteTerminalPushPayload) => void,
): () => void {
  remoteTerminalEventListeners.add(listener);
  return () => {
    remoteTerminalEventListeners.delete(listener);
  };
}

const remoteTerminalHostDisconnectedListeners = new Set<(deviceId: string) => void>();

export function subscribeRemoteTerminalHostDisconnected(
  listener: (deviceId: string) => void,
): () => void {
  remoteTerminalHostDisconnectedListeners.add(listener);
  return () => {
    remoteTerminalHostDisconnectedListeners.delete(listener);
  };
}

// 永久 link-close 后被抑制后台重建的设备(见 updateRehydrateSuppressionOnLinkClose)。
// 模块级(与 remoteResponseEvidenceEpochs 同模式):sendOpenLink 等模块级函数也需要
// 在显式重开成功时解除抑制。解除点:transport-timeout/权威 presence 可用快照/
// 新 relay 连接代际/显式 openLink 成功。
const rehydrateSuppressedDeviceIds = new Set<string>();

function markRemoteResponseEvidence(deviceId: string): void {
  markPresenceAvailabilityEpoch(remoteResponseEvidenceEpochs, deviceId);
  for (const listener of remoteResponseEvidenceListeners) listener(deviceId);
}

function subscribeRemoteResponseEvidence(
  listener: (deviceId: string) => void,
): () => void {
  remoteResponseEvidenceListeners.add(listener);
  return () => remoteResponseEvidenceListeners.delete(listener);
}

function subscribeRemoteAgentRoster(
  listener: (deviceId: string) => void,
): () => void {
  remoteAgentRosterListeners.add(listener);
  return () => remoteAgentRosterListeners.delete(listener);
}

function subscribeRemoteResourceChanged(
  listener: (deviceId: string, payload: RemoteResourceChangedPayload) => void,
): () => void {
  remoteResourceChangedListeners.add(listener);
  return () => remoteResourceChangedListeners.delete(listener);
}

/**
 * 退后台断开连接前的宽限:几秒内切回前台的快速 App 切换不触发整套
 * 断连 → 重连 → 补齐,弱网下这套循环的代价远高于让 socket 多活两秒。
 */
/** 断开前最多等最后一轮 heavy unsubscribe 应答;超时仍停止,避免后台 socket 久留。 */
const BACKGROUND_FINAL_UNSUBSCRIBE_WAIT_MS = 1_000;
/**
 * 回前台时若「宽限计时器还挂着」但后台时长已超过此阈值,说明 JS 在计时器触发前
 * 被 iOS 挂起——socket 大概率已被系统回收,但状态机还认为 online。此时主动换新
 * 连接,别等心跳(~20s)才发现假活。
 */
const BACKGROUND_SUSPEND_SUSPECT_MS = 10_000;

/** 桌面端 presence 闪断宽限:短暂离线不立刻清空该设备的会话镜像与能力缓存。 */
const PRESENCE_OFFLINE_WIPE_GRACE_MS = 5_000;

/**
 * 重连刚 online 时给乐观补齐留出的最小确认窗:覆盖连接就绪等待(1.5s)与
 * 一次普通 invoke 往返,但只在旧 timer 剩余时间更短时向后延,不随抖动无限重置。
 */
const RECONNECT_MIN_WIPE_GRACE_MS = 3_000;
/**
 * 断连补齐时拉的最新窗口大小。与 `hasMoreOlderMessages` 的判定共用同一个数:满页即说明这一页
 * 上沿之外服务端还有历史,store 据此丢弃无法确认相接的更早缓存段(见 setLatestMessageWindow
 * 与 #1222)。
 */
const RECONNECT_MESSAGE_WINDOW_LIMIT = 80;
// Provider remount / account switch must not reuse an in-flight snapshot key
// from an older PeerLinks instance. Keep epochs process-monotonic.
let nextDeviceLinkConnectionEpoch = 0;

const SESSION_TOPIC_PREFIX = 'session:';

/**
 * `session:<id>` 订阅停了 = 该会话的实时行从此不再送到本端(退后台释放重量级订阅、离开会话
 * 取消订阅)。窗口「已验证连续」区间的上界因此不能再被之后到达的 push 续算 —— 与它之间可能漏了
 * 任意多行(见 remoteSessionStore 的 sessionWindowCoverage)。socket 掉线只失效所属连接上的
 * 对端订阅，另一条仍在线的连接不受影响。
 */
function noteSessionLiveStreamsInterrupted(topics: readonly string[]): void {
  for (const topic of topics) {
    if (!topic.startsWith(SESSION_TOPIC_PREFIX)) continue;
    const sessionId = topic.slice(SESSION_TOPIC_PREFIX.length);
    if (sessionId) remoteSessionStore.noteLiveStreamInterrupted(sessionId);
  }
}

/**
 * `session:<id>` 订阅被远端 ACK = 从此刻起该会话的行会被推过来。屏幕侧刻意不等 ACK 就拉页
 * (`void subscribe(...)`),所以「页落库时订阅是否已 ACK」正是 store 判断尾部可不可信的依据
 * (见 remoteSessionStore 的 `liveTailTrusted`)。ACK 本身不点亮既有区间:ACK 之前的空窗里可能
 * 已经漏了行。
 */
function noteSessionLiveStreamsAcked(topics: readonly string[]): void {
  for (const topic of topics) {
    if (!topic.startsWith(SESSION_TOPIC_PREFIX)) continue;
    const sessionId = topic.slice(SESSION_TOPIC_PREFIX.length);
    if (sessionId) remoteSessionStore.noteLiveStreamAcked(sessionId);
  }
}

export function DeviceLinkProvider({ children }: { children: ReactNode }) {
  if (MOBILE_VISUAL_MOCK_ENABLED) {
    return <VisualMockDeviceLinkProvider>{children}</VisualMockDeviceLinkProvider>;
  }

  const auth = useAuth();
  // 官方中转 ↔ 自建中转切换时,与换账号走同一条重建连接的路径(见下方 client effect 依赖)。
  const relayRouteGeneration = useSelfHostedRelayRouteGeneration();
  const agentNetPreferences = useMobileAgentNetPreferences();
  useEffect(() => {
    if (agentNetPreferences.ready) return;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 500;
    const hydrate = () => {
      void waitForMobileAgentNetPreferences().catch(() => {
        if (cancelled || getMobileAgentNetPreferences().ready) return;
        if (retryDelay === 500) {
          mobileDebugLog('warn', 'device-link', 'Agent-Net preferences unreadable; retrying');
        }
        retry = setTimeout(hydrate, retryDelay);
        retryDelay = Math.min(30_000, retryDelay * 2);
      });
    };
    hydrate();
    return () => {
      cancelled = true;
      clearTimeout(retry);
    };
  }, [agentNetPreferences.ready]);
  const [directBridge] = useState(() => createDirectRuntimeBridge());
  const sharedTaskApi = useSharedTaskApi();
  const currentDataOwnerIdRef = useRef<string | null>(auth.user?.id ?? null);
  currentDataOwnerIdRef.current = auth.user?.id ?? null;
  useLayoutEffect(() => {
    setRemoteProjectAliasesAccount(auth.isAuthenticated ? auth.user?.id ?? null : null, auth.accountGeneration);
  }, [auth.accountGeneration, auth.isAuthenticated, auth.user?.id]);
  const clientRef = useRef<PeerLinks | null>(null);
  /**
   * The routed Device Link client under `clientRef`'s session layer (Agent-Net sessions, @cindy/agent-net routeSessionPeers).
   * Which connection carries a peer is its: a shared task's own connection, by identity. The session layer hands out a view
   * of that connection for a peer on its session, so identity checks and per-connection epochs use this one.
   */
  const routedRef = useRef<RoutedDeviceLinkClient | null>(null);
  const sessionUpgradeRef = useRef<MobileAgentNetSessionUpgradeController | null>(null);
  const readConnectionsRef = useRef<ReadDeviceConnections | null>(null);
  const getDeviceConnections = useCallback<ReadDeviceConnections>(
    ids => readConnectionsRef.current?.(ids) ?? NO_DEVICE_CONNECTIONS, [],
  );
  const registryRef = useRef(new DeviceLinkTopicRegistry());
  const [subscriptionVersion, setSubscriptionVersion] = useState(0);
  const remoteSubscribedTopicsRef = useRef(new SubscriptionAcknowledgements(
    () => setSubscriptionVersion((version) => version + 1),
  ));
  // A local reliable ACK reset may happen after the last durable topic/open owner is gone,
  // while the client still holds an in-flight reliable frame. Preserve a per-peer transient
  // open intent until that exact peer is ready again; never promote it to a shared WSS reset.
  const forcedPeerRecoveryIntentRef = useRef(new PeerRecoveryOpenIntentRegistry());
  // 每台远端的补齐任务、rerun 与退避均由自己的状态槽管理；调度器只共享最多
  // 六个并发恢复名额，不共享失败结论。run callback 经 ref 接最新 React 闭包。
  const runPeerRecoveryRef = useRef<(deviceId: string) => Promise<PeerRecoveryResult>>(
    async () => ({ retry: false }),
  );
  const peerRecoverySchedulerRef = useRef<PeerRecoveryScheduler | null>(null);
  if (!peerRecoverySchedulerRef.current) {
    peerRecoverySchedulerRef.current = new PeerRecoveryScheduler(
      (deviceId) => runPeerRecoveryRef.current(deviceId),
      {
        onError: (deviceId, error) => mobileDeviceLinkLogger.warn(
          `peer recovery failed unexpectedly device=${deviceId.slice(0, 8)}`,
          error,
        ),
      },
    );
  }
  const recoveringDeviceIds = useSyncExternalStore(
    peerRecoverySchedulerRef.current.subscribe,
    peerRecoverySchedulerRef.current.getActiveDeviceIds,
  );
  const presenceWipeTimersRef = useRef(
    new Map<string, PresenceWipeTimerEntry>(),
  );
  const [offlineMirrorWipeQueue] = useState(() => createOfflineMirrorWipeQueue(markOfflineDeviceMirrors));
  const clearOnePresenceWipeTimer = useCallback((timers: Map<string, PresenceWipeTimerEntry>, deviceId: string) => {
    clearPresenceWipeTimer(timers, deviceId, clearTimeout);
    offlineMirrorWipeQueue.cancel(deviceId);
  }, [offlineMirrorWipeQueue]);
  const clearAllPresenceWipeTimers = useCallback((timers: Map<string, PresenceWipeTimerEntry>) => {
    clearPresenceWipeTimers(timers, clearTimeout);
    offlineMirrorWipeQueue.clear();
  }, [offlineMirrorWipeQueue]);
  const openLinkInFlightRef = useRef(
    new Map<string, PresenceTrackedRequest<LinkAcceptPayload>>(),
  );
  // Counts user closes per device; only closeLink bumps it. Handshake cache entries
  // are also dropped by presence, peer resets and path changes, so an entry's
  // identity cannot tell whether the user closed the link (same as Desktop's
  // openLinkCloseEpochs).
  const userCloseEpochsRef = useRef(new Map<string, number>());
  // A settled handshake replaced by a refresh (refreshSettled) -> its replacement.
  // A read still awaiting the old entry may finish; real invalidations delete
  // entries instead and break the chain.
  const refreshedOpenLinksRef = useRef(new WeakMap<object, object>());
  // Requests waiting on a device's pre-send recovery, each with its own liveness
  // check. The handshake is shared, so it is sent only while one of them still
  // wants to send.
  const presendRecoveryWaitersRef = useRef(new Map<string, Set<() => boolean>>());
  // Handshakes that an explicit caller (openLink, reopenLink, history reads, reply
  // recovery) created or joined; they are always wanted.
  const explicitOpenLinksRef = useRef(new WeakSet<object>());
  const presenceAvailableByDeviceRef = useRef(new Map<string, boolean>());
  const rosterConsumerRef = useRef<(() => (devices: DeviceView[]) => void) | null>(null);
  const rosterRequestRef = useRef<{ client: PeerLinks | null; epoch: number; route: number;
    promise: ReturnType<DeviceLinkContextValue['readDeviceList']> } | null>(null);
  const rosterRequestGenerationRef = useRef(0);
  const rosterGenerationRef = useRef(0);
  const rosterDeniedRef = useRef(false);
  const presenceAvailabilityEpochsRef = useRef(createPresenceAvailabilityEpochs());
  const deviceAvailabilityEpochsRef = useRef(createPresenceAvailabilityEpochs());
  const presencePendingRecoveryDeviceIdsRef = useRef(new Set<string>());
  const presenceUnavailableVerdictsRef = useRef(
    new Map<string, PresenceUnavailableVerdict>(),
  );
  // Offline only because this phone's Agent-Net connection to it dropped and is being redialed (agentNetPeerReconnect.ts).
  const reconnectingPeersRef = useRef(new Map<string, number>());
  const isPeerReconnecting = useCallback((deviceId: string) => isAgentNetPeerReconnecting({
    deviceId,
    available: presenceAvailableByDeviceRef.current.get(deviceId),
    verdict: presenceUnavailableVerdictsRef.current.get(deviceId)?.kind,
    revoked: revokedDevicesStore.has(deviceId),
    agentNetPeer: isMobileAgentNetDirectoryPending()
      ? reconnectingPeersRef.current.has(deviceId) ? 'online' : null
      : mobileAgentNetPeerState(deviceId),
  }), []);
  // Shared task peers have no account-level presence stream; treat them optimistically (null)
  // before handshake settles, and only report false after explicit offline/host-close evidence.
  const sharedTaskOfflinePeersRef = useRef(new Set<string>());
  const syncReconnectingPeer = useCallback((deviceId: string): boolean => {
    const wasReconnecting = reconnectingPeersRef.current.has(deviceId);
    const nextReconnecting = isPeerReconnecting(deviceId);
    if (nextReconnecting && !wasReconnecting) reconnectingPeersRef.current.set(deviceId, performance.now() + AGENT_NET_PEER_RECONNECT_WAIT_MS);
    if (!nextReconnecting) reconnectingPeersRef.current.delete(deviceId);
    return wasReconnecting !== nextReconnecting;
  }, [isPeerReconnecting]);
  const peerReconnectRemainingMs = useCallback((deviceId: string) =>
    (reconnectingPeersRef.current.get(deviceId) ?? 0) - performance.now(), []);
  const [peerReconnectWaits] = useState(createAgentNetPeerReconnectWaits);
  const presenceWipeTimerDeps = useMemo(() => ({
    ...basePresenceWipeTimerDeps,
    wipe: offlineMirrorWipeQueue.enqueue,
    deferWipe: offlineMirrorWipeQueue.enqueue,
    isConfirmationInFlight: (deviceId: string) =>
      openLinkInFlightRef.current.get(deviceId)?.pending === true,
    isReconnectPending: isPeerReconnecting,
  }), [offlineMirrorWipeQueue, isPeerReconnecting]);
  // 后台释放 heavy session 订阅期间仍保留 registry 所有权;此时 unsubscribe ack
  // 可以修正 stale offline verdict,但不能顺带触发 rehydrate 把刚释放的订阅加回来。
  const backgroundReleaseInFlightRef = useRef(false);
  const backgroundTransitions = useRef(new Set<Promise<void>>());
  const beginBackgroundTransition = useCallback(() => {
    let settle!: () => void;
    const pending = new Promise<void>((resolve) => { settle = resolve; });
    backgroundTransitions.current.add(pending);
    return () => {
      backgroundTransitions.current.delete(pending);
      settle();
    };
  }, []);
  const backgroundConnectionRef = useRef<ReturnType<typeof createBackgroundConnection> | null>(null);
  // Counted here, not on one connection: a press can arrive before sign-in has restored the
  // client, and the client can be replaced while the press is being carried out.
  const backgroundHoldsRef = useRef(0);
  const holdBackgroundConnection = useCallback(() => {
    backgroundHoldsRef.current += 1;
    backgroundConnectionRef.current?.held();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      backgroundHoldsRef.current -= 1;
      if (backgroundHoldsRef.current === 0) backgroundConnectionRef.current?.unheld();
    };
  }, []);
  // 每次后台释放都翻代。subscribe 即使跨 background→active 才收到 ACK,也只能在
  // 发起代仍为当前代时登记远端 ACK,避免迟到成功覆盖较新的 unsubscribe。
  const backgroundReleaseGenerationRef = useRef(0);
  const [status, setStatus] = useState<DeviceLinkStatus>('stopped');
  const [sharedTaskAvailable, setSharedTaskAvailable] = useState<boolean | undefined>();
  const [connectionIssue, setConnectionIssue] = useState<DeviceLinkConnectionIssue | null>(null);
  const [presenceVersion, setPresenceVersion] = useState(0);
  const [availabilityVersion, setAvailabilityVersion] = useState(0);
  const [lastPresenceSnapshot, setLastPresenceSnapshot] = useState<PresenceSnapshot | null>(null);
  const [lastPresenceBatch, setLastPresenceBatch] = useState<readonly PresenceSnapshot[]>([]);
  const providerMountedRef = useRef(true);
  useEffect(() => {
    providerMountedRef.current = true;
    return () => {
      providerMountedRef.current = false;
    };
  }, []);
  const pendingPresenceBatchRef = useRef<{
    bumpPresence: boolean;
    bumpAvailability: boolean;
    snapshots: Map<string, PresenceSnapshot>;
    scheduled: boolean;
    epoch: number;
  }>({
    bumpPresence: false,
    bumpAvailability: false,
    snapshots: new Map(),
    scheduled: false,
    epoch: 0,
  });
  const queuePresencePublish = useCallback((update: {
    bumpPresence?: boolean;
    bumpAvailability?: boolean;
    snapshot?: PresenceSnapshot;
  }) => {
    const pending = pendingPresenceBatchRef.current;
    if (update.bumpPresence || update.bumpAvailability) pending.bumpPresence = true;
    if (update.bumpAvailability) pending.bumpAvailability = true;
    if (update.snapshot) {
      pending.snapshots.delete(update.snapshot.deviceId);
      pending.snapshots.set(update.snapshot.deviceId, update.snapshot);
    }
    if (pending.scheduled) return;
    pending.scheduled = true;
    const scheduledEpoch = pending.epoch;
    queueMicrotask(() => {
      if (!providerMountedRef.current || pending.epoch !== scheduledEpoch) return;
      pending.scheduled = false;
      const bumpPresence = pending.bumpPresence;
      const bumpAvailability = pending.bumpAvailability;
      const snapshots = pending.snapshots.size > 0 ? Array.from(pending.snapshots.values()) : null;
      pending.bumpPresence = false;
      pending.bumpAvailability = false;
      pending.snapshots.clear();
      if (bumpPresence) setPresenceVersion((version) => version + 1);
      if (bumpAvailability) setAvailabilityVersion((version) => version + 1);
      if (snapshots) {
        setLastPresenceBatch(snapshots);
        setLastPresenceSnapshot(snapshots[snapshots.length - 1]);
      }
    });
  }, []);
  const bumpAvailabilityVersion = useCallback(() => {
    queuePresencePublish({ bumpAvailability: true });
  }, [queuePresencePublish]);
  useEffect(() => subscribeMobileAgentNetDirectory(() => {
    let changed = false;
    for (const [deviceId, available] of presenceAvailableByDeviceRef.current) {
      if (available === false && syncReconnectingPeer(deviceId)) changed = true;
    }
    if (changed) bumpAvailabilityVersion();
    peerReconnectWaits.notify();
  }), [bumpAvailabilityVersion, peerReconnectWaits, syncReconnectingPeer]);
  const noteSharedTaskPeerOffline = useCallback((client: PeerLinks, deviceId: string, err: unknown) => {
    if (clientRef.current !== client || !isSharedTaskPeer(deviceId)) return;
    if ((err as { code?: unknown } | null)?.code !== 'DEVICE_OFFLINE') return;
    if (!sharedTaskOfflinePeersRef.current.has(deviceId)) {
      sharedTaskOfflinePeersRef.current.add(deviceId);
      bumpAvailabilityVersion();
    }
  }, [bumpAvailabilityVersion]);
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [readRecoveryForegroundVersion, setReadRecoveryForegroundVersion] = useState(0);
  // status callback 中先同步推进 ref，再触发 rehydrate；React state 的下一次 render
  // 才会把同一代暴露给页面。这样全局补齐与页面首开使用完全相同的 single-flight key。
  const connectionEpochRef = useRef(0);
  const crossAccountEpochRef = useRef(0);
  const scopedEpochsRef = useRef(new WeakMap<PeerLinks, number>());
  const [crossAccountState, setCrossAccountState] = useState<DeviceLinkConnectionState>({
    status: 'stopped', connectionEpoch: 0, connectionIssue: null,
  });
  const connectionEpochFor = useCallback((deviceId: string) => {
    const client = routedRef.current, source = client?.connectionFor(deviceId);
    return source && source !== client ? scopedEpochsRef.current.get(source)
      ?? (source === client?.crossAccountConnection() ? crossAccountEpochRef.current : 0) : connectionEpochRef.current;
  }, []);
  const accountGenerationRef = useRef<number | null>(null);
  const [rosterVersion, setRosterVersion] = useState(0);
  const [providerShareCatalogVersions, setProviderShareCatalogVersions] = useState<Record<string, number>>({});
  const [rosterContinuity] = useState(() => new MetadataContinuityReader({ retryable(error) {
    if (isProviderAccessDeniedError(error)) return false;
    const row = error && typeof error === 'object' ? error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown } : {};
    const status = row.statusCode ?? row.status;
    return status === 0 || status === 429 || (typeof status === 'number' && status >= 500 && status < 600)
      || row.code === 'NOT_CONNECTED' || row.code === 'NETWORK_ERROR'
      || (status === undefined && /^(Network request failed|Failed to fetch)$/.test(String(row.message)));
  }, onDenied: () => {
    rosterGenerationRef.current += 1;
    rosterRequestGenerationRef.current += 1;
    rosterRequestRef.current = null;
    // A persistent denial must not turn the published version into a render ->
    // read -> deny feedback loop. Invalidate in-flight scopes on every denial,
    // but publish one version bump per denial episode; a fresh authoritative
    // success re-arms the next notification.
    if (!rosterDeniedRef.current) {
      rosterDeniedRef.current = true;
      setRosterVersion((version) => version + 1);
    }
  } }));

  // Home and direct task entry share the same in-flight roster read. Evidence
  // belongs to the connection that started it, not whichever one finishes it.
  const readDeviceList = useCallback<DeviceLinkContextValue['readDeviceList']>((options = {}) => {
    const client = clientRef.current;
    const epoch = connectionEpochRef.current;
    const route = getSelfHostedRelayRouteGeneration();
    const officialRelay = getActiveSelfHostedRelay() === null;
    const pending = rosterRequestRef.current;
    if (!options.fresh && pending?.client === client && pending.epoch === epoch && pending.route === route) return pending.promise;
    const generation = ++rosterRequestGenerationRef.current;
    const presenceEpochAtStart = presenceAvailabilityEpochsRef.current.next;
    const apply = rosterConsumerRef.current?.();
    const owner = auth.accountGeneration;
    const rosterGeneration = rosterGenerationRef.current;
    const promise = rosterContinuity.read({ key: JSON.stringify([owner, DEVICE_LINK_API_BASE_URL, route, rosterGeneration]), joinPending: false,
      current: () => clientRef.current === client && accountGenerationRef.current === owner
        && getSelfHostedRelayRouteGeneration() === route && rosterGenerationRef.current === rosterGeneration,
      signalingAvailable: () => true,
    }, 'device-directory', () => auth.apiFetch<{ devices: DeviceView[]; partial?: boolean; encryptedOnly?: true }>('/api/device-link/devices', {
      baseUrl: DEVICE_LINK_API_BASE_URL, timeoutMs: 12_000,
    })).then((snapshot) => {
      const rawDevices = snapshot.value.devices;
      const result = { devices: rawDevices.map(device => {
        const deviceId = device.deviceId;
        const connection = client?.connectionFor(deviceId);
        const retained = connection?.peekOfflineDirectPath(deviceId) === true;
        // A presence delta that landed after this request started is newer than
        // the REST row and must decide control, in either direction.
        const freshPresence = (presenceAvailabilityEpochsRef.current.byDevice.get(deviceId) ?? 0) > presenceEpochAtStart;
        const currentlyAvailable = presenceAvailableByDeviceRef.current.get(deviceId) === true;
        const stickyDisabled = presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled';
        const nonMobile = !isMobilePlatform(device.platform);
        if (freshPresence) {
          return { ...device, online: currentlyAvailable || retained,
            remoteControlEnabled: currentlyAvailable && nonMobile };
        }
        if (device.online === true) {
          // online:true + false is the target's explicit control-off. A stale
          // positive row must not clear a known disabled verdict.
          const enabled = device.remoteControlEnabled === true && !(snapshot.stale && stickyDisabled);
          return { ...device, online: snapshot.stale ? connection?.isLinkReady(deviceId) === true : true,
            remoteControlEnabled: nonMobile && enabled };
        }
        if (!retained) {
          return snapshot.stale ? { ...device, online: connection?.isLinkReady(deviceId) === true } : device;
        }
        // Offline presence is masked by the relay; only the retained data path
        // may supply online, never control while a disabled verdict is sticky.
        return { ...device, online: true, remoteControlEnabled: nonMobile && !stickyDisabled };
      }) };
      // A fresh read supersedes every older roster consumer, even when the older
      // response arrives first and would otherwise outrank the new snapshot.
      if (!snapshot.stale) {
        rosterDeniedRef.current = false;
        // The consumer uses raw rows as authority; the projected row is display
        // data only and must not become noteRemoteControlEnabled evidence.
        if (rosterRequestGenerationRef.current === generation) apply?.(rawDevices);
      }
      // A zero remainder is an already-expired source, not a legacy row without
      // a stamp. Only a missing field keeps the old-endpoint lifecycle.
      return { ...result, ...(snapshot.stale ? { stale: true as const } : {}),
        ...(snapshot.value.partial === true ? { partial: true as const } : {}),
        ...(officialRelay && !snapshot.stale && snapshot.value.partial !== true && snapshot.value.encryptedOnly !== true
          ? { accountDirectory: true as const } : {}),
        displayBudget: { remainingMs: Math.max(0, snapshot.remainingMs) } };
    });
    rosterRequestRef.current = { client, epoch, route, promise };
    void promise.finally(() => {
      if (rosterRequestRef.current?.promise === promise) rosterRequestRef.current = null;
    }).catch(() => undefined);
    return promise;
  }, [auth.apiFetch, auth.accountGeneration, rosterContinuity]);

  const clearPerAccountDeviceLinkState = useCallback(() => {
    rosterGenerationRef.current += 1;
    rosterDeniedRef.current = false;
    rosterRequestRef.current = null;
    rosterContinuity.clear();
    remoteSessionStore.clear();
    clearSessionScheduleIndexCache();
    remoteScheduleEventStore.clearAll();
    revokedDevicesStore.clearAll();
    resetDeviceResponsivenessTracking();
    clearAllDeviceProviders();
    clearAllProviderShareCatalogs();
    clearAllDeviceModelMeta();
    resetAgentCapabilitiesCache();
    resetComposerPaletteCache();
    // Auth owns disk card cleanup on an actual sign-out or account switch;
    // this also runs before cold-start identity restoration.
    resetTaskTagCatalogCache();
    const pendingPresence = pendingPresenceBatchRef.current;
    pendingPresence.epoch += 1;
    pendingPresence.bumpPresence = false;
    pendingPresence.bumpAvailability = false;
    pendingPresence.snapshots.clear();
    pendingPresence.scheduled = false;
    setLastPresenceBatch([]);
    setLastPresenceSnapshot(null);
    setProviderShareCatalogVersions({});
    resetPresenceAvailabilityEpochs(deviceAvailabilityEpochsRef.current);
    reconnectingPeersRef.current.clear();
    sharedTaskOfflinePeersRef.current.clear();
    setPresenceVersion((version) => version + 1);
    setAvailabilityVersion((version) => version + 1);
    setRosterVersion((version) => version + 1);
  }, [rosterContinuity]);

  /**
   * availability 放在 ref 里供 transport 同步读取；每次真实的三态变化也必须发布给
   * Context consumers。before / after 比较避免 rehydrate 重试重复写 false 时制造
   * 无意义渲染，也避免只清 verdict、availability 仍为 unknown 时误报变化。
   */
  const publishPresenceAvailabilityMutation = useCallback(<T,>(
    deviceId: string,
    mutate: (availabilityByDevice: Map<string, boolean>) => T,
  ): T => {
    const availabilityByDevice = presenceAvailableByDeviceRef.current;
    const before = availabilityByDevice.get(deviceId) ?? null;
    const result = mutate(availabilityByDevice);
    const after = availabilityByDevice.get(deviceId) ?? null;
    if (before !== after) {
      markPresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId);
      bumpAvailabilityVersion();
    }
    return result;
  }, [bumpAvailabilityVersion]);

  const sendOpenLinkOnce = useCallback((
    client: PeerLinks,
    deviceId: string,
    allowProbe = false,
    refreshSettled = false,
    pendingReplyRecovery = false,
    presendRecovery = false,
  ) => {
    const connectionEpoch = connectionEpochFor(deviceId);
    const releaseGeneration = backgroundReleaseGenerationRef.current;
    const userCloseEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    let ownRequest: object | undefined;
    const checkAvailability = () => {
      if ((userCloseEpochsRef.current.get(deviceId) ?? 0) !== userCloseEpoch) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed before the handshake was sent');
      }
      // A pre-send recovery may wait for the relay first. openLink clears a user
      // close, so recheck right before the handshake.
      if (presendRecovery) {
        if (clientRef.current !== client) {
          throw new DeviceLinkError('NOT_CONNECTED', 'pre-send recovery is no longer current');
        }
        if (client.isOutboundExplicitlyClosed(deviceId)) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed during pre-send recovery');
        }
        const waiters = presendRecoveryWaitersRef.current.get(deviceId);
        const explicit = ownRequest !== undefined && explicitOpenLinksRef.current.has(ownRequest);
        if (!explicit && waiters && waiters.size > 0 && ![...waiters].some((stillWanted) => stillWanted())) {
          throw new DeviceLinkError('NOT_CONNECTED', 'no request still waits for this recovery');
        }
      }
      if (pendingReplyRecovery && (
        clientRef.current !== client
        || connectionEpochFor(deviceId) !== connectionEpoch
        || backgroundReleaseGenerationRef.current !== releaseGeneration
        || backgroundReleaseInFlightRef.current
        || getEffectiveAppState() !== 'active'
        || !canUsePeerData(client, deviceId)
        || revokedDevicesStore.has(deviceId)
        || client.isOutboundExplicitlyClosed(deviceId)
        || rehydrateSuppressedDeviceIds.has(deviceId)
        || !client.hasPendingRequestsTo(deviceId)
      )) {
        throw new DeviceLinkError('NOT_CONNECTED', 'pending reply recovery is no longer current');
      }
      if (presenceAvailableByDeviceRef.current.get(deviceId) === false) {
        const disabled = presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled';
        throw new DeviceLinkError(disabled ? 'REMOTE_DISABLED' : 'DEVICE_OFFLINE', 'remote device is unavailable');
      }
    };
    const previous = refreshSettled ? openLinkInFlightRef.current.get(deviceId) : undefined;
    const tracked = getOrCreatePresenceTrackedRequest(
      openLinkInFlightRef.current,
      presenceAvailabilityEpochsRef.current,
      remoteResponseEvidenceEpochs,
      deviceId,
      () => sendOpenLinkWithAccessHandling(client, deviceId, allowProbe, checkAvailability, pendingReplyRecovery)
        .catch((err) => {
          noteSharedTaskPeerOffline(client, deviceId, err);
          throw err;
        }),
      { retainSuccessful: true, refreshSettled },
    );
    if (previous && previous !== tracked) refreshedOpenLinksRef.current.set(previous, tracked);
    ownRequest = tracked;
    if (!presendRecovery) explicitOpenLinksRef.current.add(tracked);
    return tracked;
  }, [connectionEpochFor, noteSharedTaskPeerOffline]);

  /** The device's current handshake is this one, or only a refresh of it. */
  const isCurrentOpenLink = useCallback((deviceId: string, tracked: object) => {
    const current = openLinkInFlightRef.current.get(deviceId);
    for (let entry: object | undefined = tracked; entry; entry = refreshedOpenLinksRef.current.get(entry)) {
      if (entry === current) return true;
    }
    return false;
  }, []);

  const recoverLinkBeforeSend = useCallback(async (
    client: PeerLinks, deviceId: string, preSend: () => void,
  ) => {
    preSend();
    if (clientRef.current !== client) throw new DeviceLinkError('NOT_CONNECTED', 'link changed');
    if (!client.needsLinkRecovery(deviceId)) return;
    const userCloseEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    const stillWanted = () => {
      try { preSend(); return true; } catch { return false; }
    };
    const waitersByDevice = presendRecoveryWaitersRef.current;
    const waiters = waitersByDevice.get(deviceId) ?? new Set<() => boolean>();
    waitersByDevice.set(deviceId, waiters);
    waiters.add(stillWanted);
    try {
      // Reuse the peer's handshake single flight, but not a settled pre-fault ACK.
      // This sends no business request and does not restart the shared relay.
      await sendOpenLinkOnce(client, deviceId, false, true, false, true).request;
    } catch (err) {
      // A request that no longer wants to send reports its own reason first.
      preSend();
      throw err;
    } finally {
      waiters.delete(stillWanted);
      if (waiters.size === 0 && waitersByDevice.get(deviceId) === waiters) waitersByDevice.delete(deviceId);
    }
    preSend();
    if (clientRef.current !== client) throw new DeviceLinkError('NOT_CONNECTED', 'link changed');
    if ((userCloseEpochsRef.current.get(deviceId) ?? 0) !== userCloseEpoch
      || client.isOutboundExplicitlyClosed(deviceId)) {
      throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed during pre-send recovery');
    }
  }, [sendOpenLinkOnce]);

  const restorePendingReplyLinks = useCallback((client: PeerLinks, refreshSettled = false, connection?: PeerLinks) => {
    // A running business probe owns the breaker/scheduler slot until its reply
    // arrives. Restore only its transport: queuing this handshake behind that
    // probe would make each wait for the other until timeout + backoff.
    // Reuse the connection's single-flight cache; send no new business request
    // and neither consume nor settle the existing probe's slot.
    for (const deviceId of unresponsiveDevicesStore.getSnapshot()) {
      if (connection && (routedRef.current ?? client).connectionFor(deviceId) !== connection) continue;
      if (!client.hasPendingRequestsTo(deviceId)) continue;
      void sendOpenLinkOnce(client, deviceId, false, refreshSettled, true).request.catch(() => undefined);
    }
  }, [sendOpenLinkOnce]);

  const refreshProjectAliasesForClient = useCallback((
    client: PeerLinks,
    deviceId: string,
    invalidated = false,
    ownerStamp?: unknown,
    freshWindowMs?: number,
  ): void => {
    const epoch = connectionEpochFor(deviceId);
    const isCurrent = () => clientRef.current === client
      && canUsePeerData(client, deviceId)
      && connectionEpochFor(deviceId) === epoch
      && remoteSubscribedTopicsRef.current.get(deviceId)?.has('sessions') === true
      && registryRef.current.hasTopic(deviceId, 'sessions')
      && !backgroundReleaseInFlightRef.current
      && !revokedDevicesStore.has(deviceId)
      && presenceAvailableByDeviceRef.current.get(deviceId) !== false;
    // A delayed push from a suspended peer must not restore its previous owner watermark.
    if (!isCurrent() || (invalidated && !acceptRemoteProjectAliasesChanged(deviceId, ownerStamp, isCurrent))) return;
    void refreshRemoteProjectAliases(deviceId, () => sendInvokeWithAccessHandling(
      client, deviceId, PROJECT_ALIASES_GET_CHANNEL, [], {
        preSend: () => {
          if (!isCurrent()) throw new DeviceLinkError('NOT_CONNECTED', 'project alias read superseded');
        },
      },
    ), isCurrent, invalidated, freshWindowMs ? { freshWindowMs } : undefined);
  }, [connectionEpochFor]);

  const sendTrackedSubscribe = useCallback(async (
    client: PeerLinks,
    deviceId: string,
    topics: readonly Topic[],
  ) => {
    const releaseGeneration = backgroundReleaseGenerationRef.current;
    topics = sharedTaskTopics(deviceId, topics);
    const record = recoveryDiagnostics.get(client)?.capture(deviceId, connectionEpochFor(deviceId));
    await confirmTrackedSubscription({
      share: { scope: client, deviceId },
      isCurrent: () => presenceAvailableByDeviceRef.current.get(deviceId) !== false && !backgroundReleaseInFlightRef.current
        && backgroundReleaseGenerationRef.current === releaseGeneration && clientRef.current === client,
      generation: () => `${releaseGeneration}:${connectionEpochFor(deviceId)}:${remoteSubscribedTopicsRef.current.generation(deviceId, topics)}`,
      missing: () => topicsMissingRemoteAck(remoteSubscribedTopicsRef.current, deviceId, topics)
        .filter((topic) => registryRef.current.hasTopic(deviceId, topic)),
      send: async (toSend) => {
        const current = () => clientRef.current === client
          && presenceAvailableByDeviceRef.current.get(deviceId) !== false
          && !backgroundReleaseInFlightRef.current
          && backgroundReleaseGenerationRef.current === releaseGeneration
          && toSend.every((topic) => registryRef.current.hasTopic(deviceId, topic));
        // A topic released during recovery returns false like the send itself, so
        // the confirmation recomputes and still subscribes the topics others hold.
        const superseded = Symbol('subscription superseded');
        try {
          await recoverLinkBeforeSend(client, deviceId, () => {
            if (!current()) throw superseded;
          });
          return await sendSubscribeWithAccessHandling(client, deviceId, toSend, current);
        } catch (err) {
          if (err === superseded) return false;
          record?.('subscription', 'failed', undefined, classifySyncErrorCode(err));
          throw err;
        }
      },
      acknowledge: (toSend) => {
        // 只有仍被持有、真正记进 ACK 表的 topic 才算订阅生效(中途被释放的那些不算)。
        const held = markHeldRemoteTopicsSubscribed(remoteSubscribedTopicsRef.current, registryRef.current, deviceId, toSend);
        noteSessionLiveStreamsAcked(held);
        if (held.length > 0) record?.('subscription', 'applied', held.length);
        mobileDebugLog('debug', 'recovery', 'subscription acknowledged', { topicCount: held.length });
        if (held.includes('sessions')) {
          refreshProjectAliasesForClient(client, deviceId, false, undefined, REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS);
        }
      },
    });
  }, [connectionEpochFor, refreshProjectAliasesForClient, recoverLinkBeforeSend]);

  // 熔断 open 设备的显式代表性探测:openLink 建链(成功按不定论,不关熔断),
  // 再发一条真正穿过被控端 runInvoke → dispatchLocalInvoke → local-db 的最小读,
  // 由 sendInvoke 内部的熔断收尾决定开合(真实回包 → 关;超时 → 加深退避)。
  // 错误全吞:结果已在 send 层按熔断语义上报,这里不需要二次处理。
  const probeUnresponsiveDevice = useCallback(
    async (client: PeerLinks, deviceId: string): Promise<void> => {
      try {
        if (isSharedTaskPeer(deviceId)) {
          const owner = getMobileAuthOwner();
          await probeSharedTaskHost(deviceId, {
            isCurrent: () => clientRef.current === client && isMobileAuthOwnerCurrent(owner),
            get: (sharedTaskId) => sharedTaskApi.get(sharedTaskId),
            openLink: () => sendOpenLinkOnce(client, deviceId, true).request,
            invoke: (channel, args) => sendInvokeWithAccessHandling(client, deviceId, channel, args, { allowProbe: true }),
          });
          return;
        }
        await sendOpenLinkOnce(client, deviceId, true).request;
        await sendInvokeWithAccessHandling(
          client,
          deviceId,
          DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
          buildDeviceResponsivenessProbeArgs(),
          { allowProbe: true },
        );
      } catch {
        // swallow — settle 已在 sendOpenLink / sendInvoke 内完成。
      }
    },
    [sendOpenLinkOnce, sharedTaskApi],
  );

  const hasOutboundPeerRecoveryIntent = useCallback((
    client: PeerLinks,
    deviceId: string,
  ) => (
    !client.isOutboundExplicitlyClosed(deviceId)
    && (
      registryRef.current.snapshotDevice(deviceId) !== null
      || client.hasPendingRequestsTo(deviceId)
    )
  ), []);

  const requestForcedPeerRecovery = useCallback((
    client: PeerLinks,
    deviceId: string,
  ): boolean => {
    if (!hasOutboundPeerRecoveryIntent(client, deviceId)) {
      forcedPeerRecoveryIntentRef.current.cancel(deviceId);
      return false;
    }
    forcedPeerRecoveryIntentRef.current.request(deviceId);
    return true;
  }, [hasOutboundPeerRecoveryIntent]);

  const runPeerRecovery = useCallback(async (
    client: PeerLinks,
    targetDeviceId: string,
  ): Promise<PeerRecoveryResult> => {
    if (
      client !== clientRef.current
      || !canUsePeerData(client, targetDeviceId)
      || backgroundReleaseInFlightRef.current
    ) {
      return { retry: false };
    }

    // 撤权、权威离线、远控关闭和永久 link-close 都只终止本 peer 的恢复。
    if (
      revokedDevicesStore.has(targetDeviceId)
      || client.isOutboundExplicitlyClosed(targetDeviceId)
      || !isPresenceEligibleForRemoteRequest(
        presenceAvailableByDeviceRef.current,
        targetDeviceId,
      )
      || rehydrateSuppressedDeviceIds.has(targetDeviceId)
    ) {
      return { retry: false };
    }

    // 熔断 peer 只跑自己的代表性探测；它等待/超时不会占住其它设备的恢复状态。
    if (unresponsiveDevicesStore.has(targetDeviceId)) {
      if (isDeviceProbeDue(targetDeviceId)) {
        await probeUnresponsiveDevice(client, targetDeviceId);
      }
      return { retry: unresponsiveDevicesStore.has(targetDeviceId) };
    }

    const durablePlan = registryRef.current.snapshotDevice(targetDeviceId);
    const forcedGeneration = forcedPeerRecoveryIntentRef.current.getGeneration(targetDeviceId);
    const forcedOpen = forcedGeneration !== undefined
      && hasOutboundPeerRecoveryIntent(client, targetDeviceId);
    if (forcedGeneration !== undefined && !forcedOpen) {
      forcedPeerRecoveryIntentRef.current.cancel(targetDeviceId);
    }
    const plan = resolvePeerRecoveryPlan(
      targetDeviceId,
      durablePlan,
      forcedOpen,
    );
    if (!plan) return { retry: false };

    const result = await rehydrateDeviceLinkPeer(plan, {
      isCancelled: () => (
        backgroundReleaseInFlightRef.current
        || client !== clientRef.current
        || !canUsePeerData(client, targetDeviceId)
        || revokedDevicesStore.has(targetDeviceId)
        || client.isOutboundExplicitlyClosed(targetDeviceId)
        || !isPresenceEligibleForRemoteRequest(
          presenceAvailableByDeviceRef.current,
          targetDeviceId,
        )
        || rehydrateSuppressedDeviceIds.has(targetDeviceId)
        || unresponsiveDevicesStore.has(targetDeviceId)
      ),
      capturePresenceEpoch: (deviceId) =>
        capturePresenceAvailabilityEpoch(
          presenceAvailabilityEpochsRef.current,
          deviceId,
        ),
      captureResponseEvidenceEpoch: (deviceId) =>
        capturePresenceAvailabilityEpoch(
          remoteResponseEvidenceEpochs,
          deviceId,
        ),
      isPresenceEpochCurrent: (deviceId, capturedPresenceEpoch) =>
        isPresenceAvailabilityEpochCurrent(
          presenceAvailabilityEpochsRef.current,
          deviceId,
          capturedPresenceEpoch,
        ),
      isResponseEvidenceEpochCurrent: (
        deviceId,
        capturedResponseEvidenceEpoch,
      ) => isPresenceAvailabilityEpochCurrent(
        remoteResponseEvidenceEpochs,
        deviceId,
        capturedResponseEvidenceEpoch,
      ),
      createDeviceSendCohort: (deviceId) => createDeviceSendCohort(deviceId),
      openLink: (deviceId) => sendOpenLinkOnce(client, deviceId),
      subscribe: (deviceId, topics) => sendTrackedSubscribe(client, deviceId, topics),
      requestSessionsReseed: (deviceId) => {
        invalidateScheduleIndexesAfterLinkRecovery(deviceId);
        remoteSessionStore.requestReseed(deviceId);
      },
      onDeviceReachable: (deviceId) => {
        // 重连后没有全量 presence；目标端真实应答足以收口上一代遗留清理，
        // 但不伪造 available=true，仍服从之后到达的权威 presence。
        clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
        remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
        invalidateOfflineScheduleIndexFailureFor(deviceId);
        // 仅在目标 peer 真正恢复可达后（且受每设备恢复冷却窗节流）失效该 peer 的旧成功快照，
        // 避免弱网下失败重连退避循环在对端尚未恢复时反复清缓存并引发全量重拉。
        invalidateScheduleIndexesAfterLinkRecovery(deviceId);
        if (sharedTaskOfflinePeersRef.current.delete(deviceId) && isSharedTaskPeer(deviceId)) {
          bumpAvailabilityVersion();
        }
      },
      onDeviceRemoteDisabled: (deviceId) => {
        clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
        publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => {
          availabilityByDevice.set(deviceId, false);
        });
        presenceUnavailableVerdictsRef.current.set(deviceId, {
          kind: 'disabled',
          responseEvidenceEpoch: capturePresenceAvailabilityEpoch(
            remoteResponseEvidenceEpochs,
            deviceId,
          ),
        });
        if (syncReconnectingPeer(deviceId)) bumpAvailabilityVersion();
        presencePendingRecoveryDeviceIdsRef.current.add(deviceId);
        clearDeviceResponsivenessTrackingFor(deviceId);
        remoteSubscribedTopicsRef.current.delete(deviceId);
        wipeUnavailableDeviceMirror(deviceId);
      },
      onDeviceUnavailable: (deviceId) => {
        suspendRemoteProjectAliases(deviceId);
        markPluginResultCardCacheStaleForDevice(deviceId);
        if (isSharedTaskPeer(deviceId)) {
          // Logical peers have no same-account presence entry. Preserve the
          // existing bounded peer retry instead of waiting for an impossible
          // physical-presence transition. Never restart the shared relay.
          sharedTaskOfflinePeersRef.current.add(deviceId);
          remoteSubscribedTopicsRef.current.delete(deviceId);
          clearDeviceResponsivenessTrackingFor(deviceId);
          markPresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId);
          bumpAvailabilityVersion();
          return;
        }
        publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => {
          availabilityByDevice.set(deviceId, false);
        });
        presenceUnavailableVerdictsRef.current.set(deviceId, {
          kind: 'offline',
          responseEvidenceEpoch: capturePresenceAvailabilityEpoch(
            remoteResponseEvidenceEpochs,
            deviceId,
          ),
        });
        if (syncReconnectingPeer(deviceId)) bumpAvailabilityVersion();
        presencePendingRecoveryDeviceIdsRef.current.add(deviceId);
        clearDeviceResponsivenessTrackingFor(deviceId);
        remoteSubscribedTopicsRef.current.delete(deviceId);
        scheduleUnavailableDeviceMirrorWipe(
          presenceWipeTimersRef.current,
          presenceAvailableByDeviceRef.current,
          deviceId,
          presenceWipeTimerDeps,
        );
      },
      rebuildSessionSnapshot: (deviceId, sessionId, opts) => {
        const epoch = connectionEpochFor(deviceId);
        const releaseGeneration = backgroundReleaseGenerationRef.current;
        return rebuildSessionSnapshot(client, deviceId, sessionId, epoch, {
          ...opts,
          subscriptionIdentity: remoteSubscribedTopicsRef.current.identity(deviceId, sharedTaskTopics(deviceId, ['sessions', `session:${sessionId}`])),
        }, () => client === clientRef.current
          && canUsePeerData(client, deviceId)
          && connectionEpochFor(deviceId) === epoch
          && backgroundReleaseGenerationRef.current === releaseGeneration
          && !backgroundReleaseInFlightRef.current
          && !revokedDevicesStore.has(deviceId)
          && !client.isOutboundExplicitlyClosed(deviceId));
      },
    });

    if (
      forcedGeneration !== undefined
      && result.linkOpened
      && client === clientRef.current
      && forcedPeerRecoveryIntentRef.current.complete(targetDeviceId, forcedGeneration)
    ) {
      // `complete` performs the generation-checked removal in the condition above.
    }
    const forcedOpenStillPending = forcedPeerRecoveryIntentRef.current.has(targetDeviceId)
      && client === clientRef.current
      && canUsePeerData(client, targetDeviceId)
      && !revokedDevicesStore.has(targetDeviceId)
      && hasOutboundPeerRecoveryIntent(client, targetDeviceId)
      && isPresenceEligibleForRemoteRequest(
        presenceAvailableByDeviceRef.current,
        targetDeviceId,
      )
      && !rehydrateSuppressedDeviceIds.has(targetDeviceId);
    return {
      retry: result.transientFailures > 0
        || unresponsiveDevicesStore.has(targetDeviceId)
        || forcedOpenStillPending,
    };
  }, [
    connectionEpochFor,
    probeUnresponsiveDevice,
    clearOnePresenceWipeTimer,
    presenceWipeTimerDeps,
    hasOutboundPeerRecoveryIntent,
    publishPresenceAvailabilityMutation,
    sendOpenLinkOnce,
    sendTrackedSubscribe,
  ]);

  const rehydrateWithClient = useCallback((
    client: PeerLinks,
    targetDeviceId?: string,
  ): Promise<void> => {
    if (
      client !== clientRef.current
      || (targetDeviceId
        ? !canUsePeerData(client, targetDeviceId)
        : !client.hasOnlineConnection())
      || backgroundReleaseInFlightRef.current
    ) {
      return Promise.resolve();
    }
    const scheduler = peerRecoverySchedulerRef.current;
    scheduler?.resume();
    if (targetDeviceId) {
      scheduler?.request(targetDeviceId);
    } else {
      // Relay 重连 / App 回前台可能漏过日程推送:在通知页面恢复前统一失效
      // 旧成功快照和本机断线负缓存。单 peer 恢复仍只清自己的缓存。
      invalidateScheduleIndexesAfterLinkRecovery();
      const deviceIds = new Set(registryRef.current.deviceIds());
      for (const deviceId of forcedPeerRecoveryIntentRef.current.deviceIds()) {
        deviceIds.add(deviceId);
      }
      for (const deviceId of unresponsiveDevicesStore.getSnapshot()) {
        deviceIds.add(deviceId);
      }
      scheduler?.requestMany(deviceIds);
    }
    return Promise.resolve();
  }, []);

  useEffect(() => {
    runPeerRecoveryRef.current = (deviceId) => {
      const client = clientRef.current;
      if (!client) return Promise.resolve({ retry: false });
      return runPeerRecovery(client, deviceId);
    };
  }, [runPeerRecovery]);

  // 「重新加入」 for this phone after it was removed on the official network (deviceRejoin.ts): one tap runs one attempt.
  // Turning the Agent-Net switch on runs it too (`agentNet`), when the service says this phone's identity was revoked, and so
  // does 「重新加入 Agent-Net」 under the switch while Agent-Net refuses this phone (`reconnect`).
  useEffect(() => {
    if (!auth.isAuthenticated || !auth.deviceId) return;
    const deviceId = auth.deviceId, getAccessToken = auth.getAccessToken, apiFetch = auth.apiFetch;
    return registerMobileDeviceRejoin((options) => {
      const owner = getMobileAuthOwner();
      const assertCurrent = () => {
        if (!isMobileAuthOwnerCurrent(owner) || getActiveSelfHostedRelay()) throw new Error('DEVICE_REJOIN_SCOPE_CHANGED');
      };
      assertCurrent();
      return rejoinRemovedMobileDevice({
        rejoinDeviceLink: async () => {
          await apiFetch('/api/device-link/rejoin', { baseUrl: getOfficialDeviceLinkApiBaseUrl(), method: 'POST', body: {},
            timeoutMs: 15_000, cache: 'no-store', assertCurrent });
        },
        agentNetInvolved: async () => MobileAgentNetEngine.available() && !!getOfficialAgentNetApiBaseUrl()
          && (options?.agentNet === true || getMobileAgentNetPreferences().enabled || await hasStoredMobileOfficialAgentNetIdentity()),
        agentNetRequired: mobileAgentNetRequiresEncryption,
        rejoinAgentNet: async () => {
          assertCurrent();
          await ensureMobileAgentNetIdentity({ deviceId, deviceName: mobileDeviceName(), getAccessToken, rejoin: true });
        },
        clearAgentNetRefusal: clearMobileAgentNetIdentityRefusal,
        // A 4410 stopped only the main connection (connectNow ignores it while 'device-removed'). start() brings that one
        // back and is a no-op for the connections of tasks shared from other accounts, which keep running (2026-11-23 review:
        // rebuilding the whole provider effect would close them too). After a refusal the main connection is up on Device
        // Link instead: the retry under the switch rebuilds only it, so it opens Agent-Net now that the refusal is cleared.
        restartConnection: (agentNetRejoined) => {
          const routed = routedRef.current;
          if (routed && isMobileAuthOwnerCurrent(owner)) {
            restartMobileConnectionAfterRejoin(routed, options?.reconnect === true && agentNetRejoined);
          }
        },
      });
    });
  }, [auth.isAuthenticated, auth.deviceId, auth.getAccessToken, auth.apiFetch]);

  useEffect(() => {
    const accountGenerationChanged =
      accountGenerationRef.current !== auth.accountGeneration;
    accountGenerationRef.current = auth.accountGeneration;
    if (!auth.isAuthenticated) {
      clientRef.current?.stop();
      clientRef.current = null;
      registryRef.current.clear();
      remoteSubscribedTopicsRef.current.clear();
      forcedPeerRecoveryIntentRef.current.clear();
      peerRecoverySchedulerRef.current?.clear();
      clearAllPresenceWipeTimers(presenceWipeTimersRef.current);
      openLinkInFlightRef.current.clear();
      presenceAvailableByDeviceRef.current.clear();
      resetPresenceAvailabilityEpochs(presenceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(deviceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(remoteResponseEvidenceEpochs);
      presencePendingRecoveryDeviceIdsRef.current.clear();
      presenceUnavailableVerdictsRef.current.clear();
      reconnectingPeersRef.current.clear();
      sharedTaskOfflinePeersRef.current.clear();
      backgroundReleaseInFlightRef.current = false;
      setStatus('stopped');
      setSharedTaskAvailable(undefined);
      setConnectionIssue(null);
      // 登出 / 进程内切号:清掉所有 per-account 残留,避免下一个账号串到上一个账号的数据。
      // - 供应商目录是 module 级单例缓存(useDeviceProviders 按 deviceId 命中),不随组件卸载清;
      // - lastPresenceSnapshot 是本 context 的 state,home 屏据它 patch 设备列表。
      // 二者若不重置,切号后会短暂看到 / 用到上一个账号的桌面端与供应商数据。
      clearPerAccountDeviceLinkState();
      return;
    }

    // 账号切换期间 isAuthenticated 始终为 true，不能依赖上面的登出分支。
    // effect cleanup 只负责 transport；新账号建连前必须同步清掉旧账号的任务、
    // 调度、设备与 presence 投影，避免无设备的新账号永远保留旧快照。
    if (accountGenerationChanged) {
      clearPerAccountDeviceLinkState();
      // Topic intent is account-owned too. Keeping the previous account's owners here would make
      // the new client's first online recovery subscribe device ids that its Home never selected.
      registryRef.current.clear();
      remoteSubscribedTopicsRef.current.clear();
      forcedPeerRecoveryIntentRef.current.clear();
    }

    // Wait for Agent-Net preferences hydration from AsyncStorage before instantiating the client.
    // Otherwise cold start builds a throwaway client with ready=false and tears it down ~50ms later.
    if (!agentNetPreferences.ready) {
      return;
    }

    // 新账号/新 client 必须从空的 peer 生命周期表开始；旧连接迟到的恢复结果
    // 会被 scheduler generation 丢弃，不能写回新账号。
    peerRecoverySchedulerRef.current?.clear();
    // 旧 client 的连接问题(如被自建中转移除的 4410)属于旧连接;cleanup 先退订再 stop,
    // 新 client 不会替它清掉,这里显式清空。
    setConnectionIssue(null);
    crossAccountEpochRef.current = 0;
    setCrossAccountState({ status: 'stopped', connectionEpoch: 0, connectionIssue: null });
    // 这个 client 只服务创建时的那一代路由;路由一变 effect 会重建 client。
    const clientRelayRoute = getSelfHostedRelayRouteGeneration();
    const clientOwner = getMobileAuthOwner();
    const clientAgentNetGeneration = agentNetPreferences.generation;
    const scopeCurrent = () => isMobileAuthOwnerCurrent(clientOwner)
      && getSelfHostedRelayRouteGeneration() === clientRelayRoute
      && getMobileAgentNetPreferences().generation === clientAgentNetGeneration;
    const assertScope = () => { if (!scopeCurrent()) throw new Error('AGENT_NET_OWNER_CHANGED'); };
    let primaryEncrypted = false, primaryAttempt = 0;
    const getAccessToken = auth.getAccessToken;
    const connectionOptions: Omit<DeviceLinkClientOptions, 'getWsUrl' | 'getToken'> = {
      getHello: () => ({
        capabilities: [SHARED_TASK_CAPABILITY],
        deviceName: normalizeAgentNetReportedName(mobileDeviceName(), `Cindy ${Platform.OS}`),
        platform: Platform.OS,
        app: 'cindy',
        appVersion: Constants.expoConfig?.version ?? '0.0.0',
        remoteControlEnabled: false,
        busy: false,
      }),
      createWebSocket: (url, headers) => { assertScope(); return createRnWebSocket(url, headers); },
      transportAllowed: () => scopeCurrent() && mobileAgentNetAllowsLegacy(),
      logger: mobileDeviceLinkLogger,
      // 弱网减流量：声明可解 gzip，大结果压缩、内容未变的结果只回标记（被控端支持时）。
      // 大结果在后台 runtime 解压，不占 JS 线程；不可用时内部回落 pako。
      // inflateRawBase64 让建链时声明 push-deflate：推送按序在 JS 线程同步解开（单条推送有界）。
      transferCodec: {
        gunzipBase64: decodeGzipBase64TextBounded,
        gunzipBase64Async: gunzipBase64OffThread,
        inflateRawBase64: decodeDeflateRawBase64TextBounded,
      },
      invokeMetrics: { enabled: jankMetricsEnabled, record: recordInvokeTransfer, label: invokeMetricLabel },
      // Mobile 具备按 deviceId 独立 openLink/订阅/快照恢复能力。可靠 ACK
      // 耗尽时只复位该 peer，共享 WSS 和其它远端继续工作；恢复仍只使用所有
      // Desktop 版本都支持的 link-open，不增加 wire/capability 要求。
      peerFailurePolicy: 'isolate-peer',
      backoffOfflineLinkOpen: true,
      // 手机弱网(切基站 / 弱 WiFi)下 TCP 半开假活远比桌面常见,正常网络下保持
      // 快速半开检测(~20s = 10s×2 tick),检测到即 fail 全部 pending invoke,不让用户
      // 干等 30s 请求超时。高 RTT(>500ms)或大包分片持续入站时,由 DeviceLinkClient
      // 按 weakNet* 上限自适应放宽心跳容错(最多 4 miss / 50s)与默认请求超时(30s),
      // 减少航班/卫星等高延迟弱网下的无谓自杀重连;仅手机端 opt-in,桌面端默认不变。
      timing: {
        pingIntervalMs: 10_000,
        pongMissLimit: 1,
        weakNetPongMissLimit: 4,
        getTokenTimeoutMs: 10_000,
        handshakeTimeoutMs: 12_000,
        // 正常网络保持 15s(默认 30s):被控端卡死时不让用户干等半分钟,也避免熔断器
        // 信号拉长一倍;长执行通道按 invokeTimeouts 单独放宽。高 RTT(>500ms)或大包
        // 分片入站期间自动放宽到 30s(仍在被控端默认 orphan/outbox 预算内)。
        requestTimeoutMs: 15_000,
        weakNetRequestTimeoutMs: 30_000,
      },
    };
    const legacyOptions: DeviceLinkClientOptions = {
      ...connectionOptions,
      directRuntime: directBridge.runtime,
      // Existing authenticated foreground paths only; stop/background still releases them.
      retainDirectPathsOnRelayLoss: true,
      getWsUrl: () => deviceLinkWsUrl(),
      // 自建中转用中转凭证 + CindyRelay,账号 token 绝不发往中转(docs/self-hosted-relay-plan.md §5.2)。
      // 先等本账号的中转设置读完,避免冷启动先连上官方再切走;取 token 期间路由变了就放弃这一轮,
      // 不让官方 token 与 CindyRelay 方案、中转地址拼到同一次握手里。
      getToken: async () => {
        await waitForMobileAgentNetPreferences();
        await waitForSelfHostedRelayRoute();
        if (!scopeCurrent()) return null;
        const relay = getActiveSelfHostedRelay();
        if (relay) return relay.credential;
        if (auth.deviceId) {
          try { await loadExistingMobileAgentNetModeIdentity(auth.deviceId); }
          catch { /* No unverified mode assertion is sent if the stored key is unreadable. */ }
        }
        if (!scopeCurrent()) return null;
        const token = await getAccessToken();
        return scopeCurrent() ? token : null;
      },
      authorizationScheme: () => (getActiveSelfHostedRelay() ? 'CindyRelay' : 'Bearer'),
      // 自建中转的设备签名(docs/self-hosted-relay-plan.md §16);官方中转返回 null。
      // 收到的消息在分发前核对拥有者签发的设备证书与帧签名，防止中转替换权限请求的展示内容。
      frameAuth: currentSelfHostedRelayFrameAuth,
      transportCapabilities: () => isMobileAgentNetActive() ? ['agent-net-node-v2'] : [],
      transportAttestation: mobileAgentNetTransportProof,
      verifyTransportAttestation: verifyMobileAgentNetTransportProof,
    };
    // V2-only routes keep their existing connection when the switch is off.
    // Session routing is enabled only by the explicit preference.
    const agentNetEnabled = agentNetPreferences.ready && agentNetPreferences.enabled;
    const routed: RoutedDeviceLinkClient = new RoutedDeviceLinkClient({
      ...legacyOptions,
      // As the Desktop: on this phone's Agent-Net connection a peer that is still delivering is not reset for a slow confirmation.
      ...(agentNetEnabled ? { reliablePeerTransport: () => primaryEncrypted } : {}),
      transportAllowed: () => scopeCurrent() && (primaryEncrypted || mobileAgentNetAllowsLegacy()),
      directRuntimeEnabled: () => !primaryEncrypted && mobileAgentNetAllowsLegacy(),
      frameAuth: () => primaryEncrypted ? null : currentSelfHostedRelayFrameAuth(),
      verifyTransportAttestation: (peer, requestId, proof) => primaryEncrypted || verifyMobileAgentNetTransportProof(peer, requestId, proof),
      getToken: async () => {
        await waitForMobileAgentNetPreferences();
        await waitForSelfHostedRelayRoute();
        if (!scopeCurrent()) return null;
        if (isMobileAgentNetActive() || mobileAgentNetRequiresEncryption()) return 'agent-net-local-native';
        return legacyOptions.getToken();
      },
      createWebSocket: async (url, headers) => {
        assertScope();
        const attempt = ++primaryAttempt;
        primaryEncrypted = false;
        if (isMobileAgentNetActive()) {
          if (!auth.deviceId) throw new Error('AGENT_NET_DEVICE_ID_REQUIRED');
          const socket = await openMobileAgentNetSocket({ deviceId: auth.deviceId,
            deviceName: mobileDeviceName(), getAccessToken });
          if (!scopeCurrent() || attempt !== primaryAttempt) { socket?.close(); throw new Error('AGENT_NET_OWNER_CHANGED'); }
          if (socket) { primaryEncrypted = true; return socket; }
        }
        if (mobileAgentNetRequiresEncryption()) throw new Error('AGENT_NET_ENCRYPTED_IDENTITY_REQUIRED');
        assertScope();
        return createRnWebSocket(url, headers);
      },
    }, {
      // 自建中转不转发跨账号帧:共享任务改走这条官方连接,见 @cindy/device-link 的 routedClient。
      active: () => (getActiveSelfHostedRelay() !== null || isMobileAgentNetActive()) && mobileAgentNetAllowsLegacy(),
      useLegacyConnection: () => isMobileAgentNetActive() && getActiveSelfHostedRelay() === null,
      options: {
        ...connectionOptions,
        getWsUrl: () => deviceLinkWsUrl(getOfficialDeviceLinkApiBaseUrl()),
        getToken: async () => {
          await waitForMobileAgentNetPreferences();
          if (!scopeCurrent() || !mobileAgentNetAllowsLegacy()) return null;
          const token = await getAccessToken();
          return scopeCurrent() ? token : null;
        },
      },
    }, {
      active: () => isMobileAgentNetActive() && mobileAgentNetAllowsLegacy(),
      useForPeer: mobileAgentNetShouldUseLegacyPeer,
      probeForPeer: mobileAgentNetShouldProbeLegacyPeer,
      primaryCapability: 'agent-net-node-v2',
      prefersPrimary: mobileAgentNetPrefersPrimary,
      // The computer said on the relay that it runs Agent-Net: its session is about to arrive, open there (AgentNetSessionLinks.openAttested).
      ...(agentNetEnabled ? { openOnPrimary: (peer: string, payload: unknown, timeoutMs: number | undefined,
        primary: () => Promise<LinkAcceptPayload>): Promise<LinkAcceptPayload> => sessionLinks!.openAttested(peer, payload, timeoutMs, primary) } : {}),
      options: legacyOptions,
    });
    // Agent-Net sessions (docs/agent-net-session-plan.md §10, stage 4), as the Desktop and Node Host assemble them: with a
    // computer that also runs the session layer, links, requests, results and pushes go on the session instead of Device Link
    // frames; with Agent-Net off or an older computer every call goes to the routed client unchanged. The phone only controls.
    let disposed = false;
    let facade: PeerLinks | null = null;
    let recoverPeerOnNewSession: ((deviceId: string) => void) | null = null;
    let sessionUpgrade: MobileAgentNetSessionUpgradeController | null = null;
    const sessionLinks: AgentNetSessionLinks | null = !agentNetEnabled ? null : new AgentNetSessionLinks({
      session: mobileAgentNetSession,
      connectionEpoch: (deviceId): number => (facade ?? routed).connectionFor(deviceId).getConnectionEpoch(),
      connect: connectMobileAgentNetSessionPeer,
      agentNetPeer: mobileAgentNetPeerState,
      selfDeviceId: () => routed.getSelfDeviceId(),
      transferCodec: connectionOptions.transferCodec,
      path: (deviceId) => mobileAgentNetPeerRoute(deviceId).path,
      onRelayStall: mobileAgentNetRelayStalled,
      rttMs: (deviceId) => mobileAgentNetPeerRoute(deviceId).rttMs,
      connectedAt: mobileAgentNetPeerConnectedAt,
      // The link to it broke with its previous session and a new one is here: recover it as after a Device Link transport reset.
      reopenLink: (deviceId) => recoverPeerOnNewSession?.(deviceId),
      // File connections on the session end with it (the computer has no idle timer for them).
      onSessionClosed: (deviceId) => {
        resetMobilePeer(deviceId);
        if (!isScopedPeer(deviceId)) sessionUpgrade?.noteSessionClosed(deviceId);
      },
      log: mobileDeviceLinkLogger,
    });
    useMobileAgentNetSessions(sessionLinks ? {
      laneFor: agentNetSessionLane,
      handlers: (deviceId) => {
        const handlers = sessionLinks.handlers(deviceId);
        queueMicrotask(() => {
          if (!disposed && !isScopedPeer(deviceId) && mobileAgentNetSession(deviceId)) {
            sessionUpgrade?.noteSessionReady(deviceId);
          }
        });
        return handlers;
      },
    } : null);
    const client: PeerLinks = sessionLinks ? (facade = routeSessionPeers(routed, sessionLinks, mobileDeviceLinkLogger, {
      onSessionHandoff: (peer) => {
        sessionUpgrade?.noteUpgraded(peer);
        mobileDebugLog('info', 'device-link', 'agent-net session handoff complete', {
          scoped: isScopedPeer(peer),
        });
        if (!disposed && client === clientRef.current && !backgroundReleaseInFlightRef.current) {
          const plan = registryRef.current.snapshotDevice(peer);
          if (plan && plan.topics.length > 0) {
            remoteSubscribedTopicsRef.current.delete(peer);
            void sendTrackedSubscribe(client, peer, plan.topics).catch(() => undefined);
          }
          queuePresencePublish({ bumpPresence: true });
        }
      },
    })) : routed;
    if (sessionLinks) {
      sessionUpgrade = createMobileAgentNetSessionUpgradeController({
        isForeground: () => getEffectiveAppState() === 'active' && !backgroundReleaseInFlightRef.current,
        isEligiblePeer: (peer) => !disposed
          && client === clientRef.current
          && scopeCurrent()
          && !isScopedPeer(peer)
          && isMobileAgentNetActive()
          && !revokedDevicesStore.has(peer)
          && !unresponsiveDevicesStore.has(peer)
          && !rehydrateSuppressedDeviceIds.has(peer)
          && !client.isOutboundExplicitlyClosed(peer)
          && presenceAvailableByDeviceRef.current.get(peer) !== false,
        isOnSession: (peer) => sessionLinks.ownsOutbound(peer),
        isSessionAvailable: (peer) => sessionLinks.available(peer),
        hasOldDeviceLink: (peer) => routed.isLinkReady(peer) || routed.needsLinkRecovery(peer),
        isOldDeviceLinkDrained: (peer) => routed.getReliableSendQueueDepth(peer) === 0 && !routed.hasPendingRequestsTo(peer),
        getCloseEpoch: (peer) => userCloseEpochsRef.current.get(peer) ?? 0,
        upgradeLink: (peer) => sendOpenLinkOnce(client, peer, false, true).request.then(() => undefined),
        log: mobileDeviceLinkLogger,
      });
      sessionUpgradeRef.current = sessionUpgrade;
    }
    const offSessionUpgradeProgress = sessionUpgrade
      ? routed.onPeerSendProgress((peer) => {
        if (!isScopedPeer(peer)) sessionUpgrade?.notePeerDrained(peer);
      })
      : () => {};
    const offSessionUpgradeAccepted = sessionUpgrade && sessionLinks
      ? routed.onPeerStreamAccepted((peer) => {
        if (!isScopedPeer(peer) && sessionLinks.available(peer) && !sessionLinks.ownsOutbound(peer)) {
          sessionUpgrade?.noteSessionReady(peer);
        }
      })
      : () => {};
    // File bytes go on the session only when this call to the computer really does (outboundOnSession): with a Device Link link
    // still alive to it the bytes stay on WebRTC rather than going block by block over Device Link.
    const offFileStreams = sessionLinks
      ? installPeerStreamTransport((deviceId) => !isScopedPeer(deviceId) && outboundOnSession(routed, sessionLinks, deviceId)) : () => {};
    meterDeviceLinkInvokes(client);
    // Stop this client immediately if an authenticated owner is cleared (logout or switch),
    // before React cleanup runs, so in-flight createWebSocket rejections see stopped=true.
    const offOwnerChange = subscribeMobileAuthOwner(() => {
      if (clientOwner.accountKey !== '' && !getMobileAuthOwner().accountKey) {
        client.stop();
      }
    });
    clientRef.current = client;
    routedRef.current = routed;
    readConnectionsRef.current = ids => readDeviceConnections(
      ids, routed.getPeerLinkSnapshots(),
      id => (primaryEncrypted && routed.connectionFor(id) === routed)
        || (sessionLinks !== null && outboundOnSession(routed, sessionLinks, id)),
      id => mobileAgentNetPeerRoute(id, 'passive'),
    );
    const stopSharing = bindMobileAgentNetSharing(routed, connectionOptions, { deviceId: auth.deviceId ?? '', apiFetch: auth.apiFetch });
    const catalogRefresh = createDeviceCatalogRefresh({
      connectionEpoch: connectionEpochFor,
      canRead: (deviceId) => client === clientRef.current
        && scopeCurrent()
        && canUsePeerData(client, deviceId)
        && !backgroundReleaseInFlightRef.current
        && !unresponsiveDevicesStore.has(deviceId)
        && !revokedDevicesStore.has(deviceId)
        && !client.isOutboundExplicitlyClosed(deviceId)
        && !rehydrateSuppressedDeviceIds.has(deviceId)
        && presenceAvailableByDeviceRef.current.get(deviceId) !== false,
      readProviders: (deviceId) => sendInvokeWithAccessHandling<DeviceProvidersPayload>(
        client, deviceId, 'maker:provider:list',
        providerPickerListArgs(),
      ),
      readCapabilities: (deviceId, agent) => sendInvokeWithAccessHandling<unknown>(
        client, deviceId, 'maker:get-capabilities', [agent],
      ),
    });
    const rehydrate = (deviceId?: string) => {
      catalogRefresh.wake(deviceId);
      return rehydrateWithClient(client, deviceId);
    };
    mobileDebugLog('debug', 'device-link', 'runtime identity', mobileRuntimeIdentity());
    const diagnostics = createRecoveryDiagnostics(
      (event) => mobileDeviceLinkLogger.info('recovery phase', event),
      () => connectionEpochRef.current,
    );
    recoveryDiagnostics.set(client, diagnostics);
    if (getEffectiveAppState() === 'active') diagnostics.foreground();
    let networkPathChanged = false;
    let lastConnectedNetworkType: string | undefined;
    let lastLocalIpSignature: string | undefined;
    let localIpCheckRevision = 0;
    let lastUnknownIpCheckAt = -Infinity;
    let pendingLocalIpTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingLocalIpTriggerRecovery = false;
    const clearPendingLocalIpCheck = () => {
      if (pendingLocalIpTimer !== undefined) {
        clearTimeout(pendingLocalIpTimer);
        pendingLocalIpTimer = undefined;
      }
      pendingLocalIpTriggerRecovery = false;
    };
    const recoverNetwork = (urgent: boolean) => {
      const replaceOldPath = networkPathChanged;
      networkPathChanged = false;
      // Agent-Net connections send from the new address now and gather candidates again (the Desktop's network watcher does the same);
      // on a route change its relay connection is replaced too, as Device Link's below.
      if (agentNetEnabled && (urgent || replaceOldPath)) notifyMobileAgentNetNetworkChanged({ routeChanged: replaceOldPath });
      if (replaceOldPath) sessionUpgrade?.noteNetworkChanged();
      // Only this phone's established connection used the lost route. Keep
      // handshakes and congestion backoff on their existing recovery path.
      if (replaceOldPath && client.getStatus() === 'online') {
        // An Agent-Net primary moves to the new address by itself and replaced only its relay connection (above). Rebuilding it
        // closed every session and connected from scratch: 2026-11-20 on a phone, about 12 s after Wi-Fi/5G switches against
        // 1.8 s on Device Link.
        client.restartConnections('network-path-changed', { keepPrimary: primaryEncrypted });
      } else {
        client.notifyNetworkChanged({ urgent });
      }
    };
    const inspectLocalIpRoute = (options: { triggerRecovery: boolean; force?: boolean; now?: number }) => {
      if (!MobileAgentNetEngine.supportsLocalIpAddresses()) return;
      const now = options.now ?? Date.now();
      const elapsed = now - lastUnknownIpCheckAt;
      if (!options.force && elapsed < UNKNOWN_IP_CHECK_MIN_INTERVAL_MS) {
        // Coalesce rapid UNKNOWN notifications into one trailing check instead of dropping
        // a real Wi-Fi <-> cellular switch that lands within 1 s of an earlier check.
        pendingLocalIpTriggerRecovery = pendingLocalIpTriggerRecovery || options.triggerRecovery;
        if (pendingLocalIpTimer === undefined) {
          pendingLocalIpTimer = setTimeout(() => {
            pendingLocalIpTimer = undefined;
            const shouldRecover = pendingLocalIpTriggerRecovery;
            pendingLocalIpTriggerRecovery = false;
            if (!disposed) inspectLocalIpRoute({ triggerRecovery: shouldRecover, force: true });
          }, Math.max(0, UNKNOWN_IP_CHECK_MIN_INTERVAL_MS - elapsed));
        }
        return;
      }
      const shouldRecover = options.triggerRecovery || pendingLocalIpTriggerRecovery;
      clearPendingLocalIpCheck();
      lastUnknownIpCheckAt = now;
      const revision = ++localIpCheckRevision;
      void MobileAgentNetEngine.localIpAddresses().then((ips) => {
        if (disposed || revision !== localIpCheckRevision) return;
        const signature = normalizeLocalIpSignature(ips);
        if (!signature) return;
        const changed = lastLocalIpSignature !== undefined && lastLocalIpSignature !== signature;
        lastLocalIpSignature = signature;
        if (!changed || !shouldRecover) return;
        networkPathChanged = true;
        const effectiveAppState = getEffectiveAppState();
        mobileDebugLog('info', 'device-link', 'network route changed via local ip', {
          appState: AppState.currentState,
          ...(effectiveAppState !== AppState.currentState ? { effectiveAppState } : {}),
          addresses: ips?.length ?? 0,
        });
        if (effectiveAppState === 'active') recoverNetwork(true);
      }).catch(() => { /* Keep existing route evidence when native interface lookup fails. */ });
    };
    const offIssue = client.onConnectionIssue(setConnectionIssue);
    const offCrossAccountIssue = client.onSeparateCrossAccountIssue((issue) => {
      setCrossAccountState((current) => ({ ...current, connectionIssue: issue }));
    });
    const connectionPeerIds = (connection: PeerLinks) => [...new Set([
      ...registryRef.current.deviceIds(),
      ...openLinkInFlightRef.current.keys(),
      ...remoteSubscribedTopicsRef.current.keys(),
      ...forcedPeerRecoveryIntentRef.current.deviceIds(),
      ...unresponsiveDevicesStore.getSnapshot(),
      ...catalogRefresh.deviceIds(),
      ...observedHostModelGroupDeviceIds(),
    ])].filter((deviceId) => routed.connectionFor(deviceId) === connection);
    // This phone lost its route to a peer; that is not a verdict about the peer.
    const invalidatePeerWithoutRoute = (deviceId: string) => {
      sessionUpgrade?.cancelPeer(deviceId);
      catalogRefresh.suspend(deviceId);
      invalidatePeerLinkState(deviceId, openLinkInFlightRef.current,
        remoteSubscribedTopicsRef.current, noteSessionLiveStreamsInterrupted);
      peerRecoverySchedulerRef.current?.cancel(deviceId);
      markPresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId);
    };
    const pauseRecoveryWithoutRoute = (connection: PeerLinks) => {
      if (!client.hasOnlineConnection()
        && !connectionPeerIds(connection).some(deviceId => connection.hasOfflineDirectPath(deviceId))) {
        peerRecoverySchedulerRef.current?.pause();
      }
    };
    const invalidateConnectionPeers = (connection: PeerLinks) => {
      for (const deviceId of connectionPeerIds(connection)) {
        if (connection.hasOfflineDirectPath(deviceId)) continue;
        invalidatePeerWithoutRoute(deviceId);
      }
      pauseRecoveryWithoutRoute(connection);
    };
    // 走自建中转时共享任务看专用的官方连接;还没连上是「暂时不可用」,不是版本问题。
    const syncSharedTaskAvailable = () => {
      const connection = client.crossAccountConnection();
      if (mobileAgentNetSharingEnabled()) { setSharedTaskAvailable(true); return; }
      setSharedTaskAvailable(connection.getStatus() === 'online' ? connection.hasServerCapability(SHARED_TASK_CAPABILITY) : undefined);
    };
    const lastDeliveredPresenceByDevice = new Map<string, PresenceSnapshot>();
    const offCrossAccountStatus = client.onSeparateCrossAccountStatus((next) => {
      if (next === 'online') crossAccountEpochRef.current = ++nextDeviceLinkConnectionEpoch;
      scopedEpochsRef.current.set(client.crossAccountConnection(), crossAccountEpochRef.current);
      setCrossAccountState((current) => ({ ...current, status: next, connectionEpoch: crossAccountEpochRef.current }));
      syncSharedTaskAvailable();
      if (next === 'online') {
        // 共享 peer 没有同账号 presence 广播；官方连接的新代际要解除旧的
        // disabled / link-close 判定，不能等待自建主连接也重连才恢复。
        // 只清这条连接的状态，撤权及同账号设备的判定仍由原入口把守。
        const stalePeers = new Set([
          ...registryRef.current.deviceIds(),
          ...presenceAvailableByDeviceRef.current.keys(),
          ...sharedTaskOfflinePeersRef.current,
          ...rehydrateSuppressedDeviceIds,
        ]);
        for (const deviceId of stalePeers) {
          if (!isSharedTaskPeer(deviceId) || routed.connectionFor(deviceId) !== routed.crossAccountConnection()) continue;
          const hadSharedOffline = sharedTaskOfflinePeersRef.current.delete(deviceId);
          markPresenceAvailabilityEpoch(presenceAvailabilityEpochsRef.current, deviceId);
          const hadStoredAvailability = presenceAvailableByDeviceRef.current.has(deviceId);
          publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => {
            if (availabilityByDevice.get(deviceId) === false) {
              presencePendingRecoveryDeviceIdsRef.current.add(deviceId);
            }
            availabilityByDevice.delete(deviceId);
          });
          if (hadSharedOffline && !hadStoredAvailability) bumpAvailabilityVersion();
          presenceUnavailableVerdictsRef.current.delete(deviceId);
          lastDeliveredPresenceByDevice.delete(deviceId);
          rehydrateSuppressedDeviceIds.delete(deviceId);
        }
      }
      const connection = client.crossAccountConnection();
      if (next === 'online') {
        restorePendingReplyLinks(client, false, connection);
        for (const deviceId of connectionPeerIds(connection)) {
          resetRemoteProjectOrderPushFence(deviceId);
          suspendRemoteProjectAliases(deviceId);
          void rehydrate(deviceId);
        }
      } else invalidateConnectionPeers(connection);
    });
    const offScopedStatus = routed.onScopedConnectionStatus((connection, next) => {
      if (connection === routed || connection === routed.crossAccountConnection()) return;
      if (next === 'online') scopedEpochsRef.current.set(connection, ++nextDeviceLinkConnectionEpoch);
      bumpAvailabilityVersion();
      syncSharedTaskAvailable();
      if (next !== 'online') { invalidateConnectionPeers(connection); return; }
      restorePendingReplyLinks(client, false, connection);
      for (const deviceId of connectionPeerIds(connection)) {
        sharedTaskOfflinePeersRef.current.delete(deviceId);
        presenceAvailableByDeviceRef.current.delete(deviceId); presenceUnavailableVerdictsRef.current.delete(deviceId);
        lastDeliveredPresenceByDevice.delete(deviceId);
        rehydrateSuppressedDeviceIds.delete(deviceId);
        void rehydrate(deviceId);
      }
    });
    const offStatus = client.onStatusChange((next) => {
      setStatus(next);
      peerReconnectWaits.notify();
      syncSharedTaskAvailable();
      if (next !== 'online') {
        invalidateConnectionPeers(routed);
        return;
      }
      // A new authenticated connection already supersedes any retained old path.
      networkPathChanged = false;
      clearPendingLocalIpCheck();
      lastLocalIpSignature = undefined;
      inspectLocalIpRoute({ triggerRecovery: false, force: true });
      // presence 是当前在线控制端收到的 delta,server 不会在 hello-ack 后重放
      // 全量快照。进入新连接代际先丢弃旧 verdict:后台期间若设备从 unavailable
      // 恢复,旧 false 不能永久挡住本轮 rehydrate。上一代仍 pending 的镜像清理
      // 保留原宽限截止点:计时器把新连接尚无 verdict 的 unknown 当作未确认恢复,
      // 只有当前代明确 available=true 才取消,避免重连瞬间按旧 false 提前清空镜像。
      const staleUnavailableDeviceIds = resetPresenceAvailabilityForConnection(
        presenceAvailableByDeviceRef.current,
        presencePendingRecoveryDeviceIdsRef.current,
        (deviceId) => routed.connectionFor(deviceId) === routed,
      );
      for (const deviceId of [...lastDeliveredPresenceByDevice.keys()]) {
        if (routed.connectionFor(deviceId) === routed) lastDeliveredPresenceByDevice.delete(deviceId);
      }
      for (const deviceId of reconnectingPeersRef.current.keys()) {
        if (routed.connectionFor(deviceId) === routed) reconnectingPeersRef.current.delete(deviceId);
      }
      for (const deviceId of [...sharedTaskOfflinePeersRef.current]) {
        if (routed.connectionFor(deviceId) === routed) {
          sharedTaskOfflinePeersRef.current.delete(deviceId);
          bumpAvailabilityVersion();
        }
      }
      // 新连接代际 = 世界重置:永久关闭抑制不跨代际(断线期间对方状态未知,
      // 新代按乐观补齐;若对方仍拒绝,入站永久 link-close 会重新建立抑制)。
      liftRehydrateSuppressionForNewConnection(rehydrateSuppressedDeviceIds,
        (deviceId) => routed.connectionFor(deviceId) === routed);
      // 上一连接代的离线/存在性 verdict 已被降为 unknown;新连接的 late response
      // 不能再借旧 verdict 清理当前代状态。明确关闭不是连接判定，必须保留到
      // 该目标再次收到 online + enabled 的权威 presence 才能恢复。
      for (const deviceId of staleUnavailableDeviceIds) {
        const keepDisabled = !isScopedPeer(deviceId)
          && presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled';
        // Keep the explicit refusal across the new connection generation, but
        // publish the availability mutation through the same helper as every
        // other transport-side transition. A direct ref write here would leave
        // mounted consumers without the version bump that makes the refusal
        // visible.
        publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => {
          if (keepDisabled) {
            availabilityByDevice.set(deviceId, false);
            presencePendingRecoveryDeviceIdsRef.current.delete(deviceId);
          } else {
            availabilityByDevice.delete(deviceId);
          }
        });
        if (!keepDisabled) presenceUnavailableVerdictsRef.current.delete(deviceId);
      }
      for (const deviceId of staleUnavailableDeviceIds) {
        extendPresenceWipeTimerFloor(
          presenceWipeTimersRef.current,
          presenceAvailableByDeviceRef.current,
          deviceId,
          RECONNECT_MIN_WIPE_GRACE_MS,
          presenceWipeTimerDeps,
        );
      }
      connectionEpochRef.current = ++nextDeviceLinkConnectionEpoch;
      setConnectionEpoch(connectionEpochRef.current);
      resetControlledPluginEnginesBackoff();
      restorePendingReplyLinks(client, false, routed);
      for (const deviceId of connectionPeerIds(routed)) {
        resetRemoteProjectOrderPushFence(deviceId);
        suspendRemoteProjectAliases(deviceId);
        void rehydrate(deviceId);
      }
      // A new controller receives only presence deltas. Read the roster once so
      // an already-offline host is known even when opening directly into history.
      void readDeviceList().catch(() => undefined);
    });
    const recoverPeerTransport = (deviceId: string) => {
      // 这是本地 ACK 超时，不是对端可达证据：只失效该 peer 的建链缓存和
      // 订阅 ACK，再排该 peer 恢复；presence、其它 peer 与共享 WSS 均不动。
      // Agent-Net 会话断了又回来（sessionLinks 的 reopenLink）也走这里：链路断在上一条会话上，按同样的方式恢复这个 peer。
      resetRemoteProjectOrderPushFence(deviceId);
      suspendRemoteProjectAliases(deviceId);
      const shouldRecover = requestForcedPeerRecovery(client, deviceId);
      invalidatePeerLinkState(
        deviceId,
        openLinkInFlightRef.current,
        remoteSubscribedTopicsRef.current,
        noteSessionLiveStreamsInterrupted,
      );
      if (shouldRecover) void rehydrate(deviceId);
    };
    recoverPeerOnNewSession = recoverPeerTransport;
    const offPeerTransportReset = client.onPeerTransportReset(({ deviceId }) => recoverPeerTransport(deviceId));
    const retainedOfflinePeers = new Set<string>();
    type PresenceApplicationSource = 'ws' | 'roster' | 'synthetic';
    const applyPresence = (snap: PresenceSnapshot, source: PresenceApplicationSource) => {
      try { applyPresenceVerdict(snap, source); }
      // Every verdict change (online again, offline in the directory, control turned off) ends a wait for its redial.
      finally { peerReconnectWaits.notify(snap.deviceId); }
    };
    const applyPresenceVerdict = (snap: PresenceSnapshot, source: PresenceApplicationSource) => {
      const previousAvailable = presenceAvailableByDeviceRef.current.get(snap.deviceId);
      const wasDisabledVerdict = presenceUnavailableVerdictsRef.current.get(snap.deviceId)?.kind === 'disabled';
      const wasRetained = retainedOfflinePeers.has(snap.deviceId);
      const offlineProjection = !snap.online;
      // Relay presence and REST both mask remoteControlEnabled to false for offline
      // routes; only an online snapshot can carry an explicit control-off.
      const explicitControlOff = snap.remoteControlEnabled === false && !offlineProjection;
      const retained = !snap.online && client.connectionFor(snap.deviceId).peekOfflineDirectPath(snap.deviceId);
      const retainedControlEnabled = isScopedPeer(snap.deviceId) ? true
        : explicitControlOff ? false
        : offlineProjection ? previousAvailable !== false && !wasDisabledVerdict
        : snap.remoteControlEnabled !== false;
      const effectiveSnap: PresenceSnapshot = retained
        ? { ...snap, online: true, remoteControlEnabled: retainedControlEnabled }
        : explicitControlOff ? { ...snap, remoteControlEnabled: false } : snap;
      if (retained) retainedOfflinePeers.add(snap.deviceId); else retainedOfflinePeers.delete(snap.deviceId);
      markPresenceAvailabilityEpoch(presenceAvailabilityEpochsRef.current, snap.deviceId);
      recordPresenceUpdate();
      const presence = updatePresenceAvailability(
        presenceAvailableByDeviceRef.current,
        effectiveSnap,
        presencePendingRecoveryDeviceIdsRef.current,
      );
      if (shouldAdvanceDeviceAvailabilityEpoch({
        previousAvailable,
        nextAvailable: presence.available,
        recovered: presence.recovered,
        source,
      })) {
        markPresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, snap.deviceId);
      }
      const nextDisabledVerdict = !presence.available && (explicitControlOff || wasDisabledVerdict);
      const availabilityChanged = previousAvailable !== presence.available
        || presence.recovered
        || nextDisabledVerdict !== wasDisabledVerdict
        || retained !== wasRetained;
      // 只有可用性 / 控制权 / 保活直连状态真正切换(含连接代内首次观测)才代表目标链路代际变化:
      // 持续在线期间的 busy 翻转与心跳 lastSeenAt 推进不作废已接受的 link,也不触发全量 manifest/roster 重探。
      if (availabilityChanged) {
        if (!retained || explicitControlOff) openLinkInFlightRef.current.delete(snap.deviceId);
      }
      if (presence.available) {
        presenceUnavailableVerdictsRef.current.delete(snap.deviceId);
      } else {
        // Relay presence 是权威 availability verdict,普通目标应答不能推翻。
        suspendRemoteProjectAliases(snap.deviceId);
        markPluginResultCardCacheStaleForDevice(snap.deviceId);
        presenceUnavailableVerdictsRef.current.set(snap.deviceId, {
          kind: explicitControlOff || wasDisabledVerdict ? 'disabled' : 'presence',
          responseEvidenceEpoch: capturePresenceAvailabilityEpoch(
            remoteResponseEvidenceEpochs,
            snap.deviceId,
          ),
        });
      }
      const reconnectingChanged = syncReconnectingPeer(snap.deviceId);
      const effectiveAvailabilityChanged = availabilityChanged || reconnectingChanged;
      const previousDelivered = lastDeliveredPresenceByDevice.get(snap.deviceId);
      const shouldDeliverSnapshot = availabilityChanged || !previousDelivered || !presenceSnapshotMateriallyEqual(previousDelivered, effectiveSnap);
      if (shouldDeliverSnapshot) {
        lastDeliveredPresenceByDevice.set(snap.deviceId, effectiveSnap);
      }
      if (effectiveAvailabilityChanged || shouldDeliverSnapshot) {
        queuePresencePublish({
          bumpAvailability: effectiveAvailabilityChanged,
          snapshot: shouldDeliverSnapshot ? effectiveSnap : undefined,
        });
      }
      const wipeTimers = presenceWipeTimersRef.current;
      if (!presence.available) {
        // 权威离线/关闭远控只取消对应 peer，不碰其它远端的在途恢复与退避。
        peerRecoverySchedulerRef.current?.cancel(snap.deviceId);
        // Relay 的权威 presence 已说明目标离线或关闭远控:此前 INVOKE_TIMEOUT
        // 只能视为这次可用性变化的下游症状,不再代表桌面 IPC/DB 卡死。立即清除
        // 响应性计数并翻代,让在途请求随后到达的 timeout 也无法重建误熔断。
        clearDeviceResponsivenessTrackingFor(snap.deviceId);
        // 订阅跟踪必须立即失效(不进宽限):桌面端断开可能已丢失订阅者状态,
        // 恢复后的 rehydrate 靠 topicsMissingRemoteAck 判断要不要重发 subscribe,
        // 跟踪不清会误判「已订阅」而跳过重订阅,push 流静默断掉。重订阅本身
        // 便宜且服务端幂等;需要宽限的只是下面会引起界面闪烁的缓存清理。
        remoteSubscribedTopicsRef.current.delete(snap.deviceId);
        if (explicitControlOff) {
          // 明确关闭远控:目录、在途刷新与镜像一起立即收口。
          catalogRefresh.cancel(snap.deviceId);
          clearOnePresenceWipeTimer(wipeTimers, snap.deviceId);
          wipeUnavailableDeviceMirror(snap.deviceId);
          return;
        }
        if (wasDisabledVerdict) {
          // REST 的 offline 投影不是新的控制关闭,也不是重新允许;保留原判定。
          clearOnePresenceWipeTimer(wipeTimers, snap.deviceId);
          return;
        }
        // 桌面端离线:给一个短宽限。弱网下桌面端会反复闪断,每次都立即清空
        // 会话镜像 + 能力缓存会让手机端界面整片消失重建、随后一轮 re-fetch 风暴;
        // 宽限内恢复在线则取消清理(presence.recovered 分支照常触发补齐)。
        scheduleUnavailableDeviceMirrorWipe(
          wipeTimers,
          presenceAvailableByDeviceRef.current,
          snap.deviceId,
          presenceWipeTimerDeps,
        );
        return;
      }
      clearOnePresenceWipeTimer(wipeTimers, snap.deviceId);
      remoteScheduleEventStore.clearDeviceMirrorInvalidation(snap.deviceId);
      // 每个「可用」快照都清该设备的 DEVICE_OFFLINE 负缓存(review P1 ×2):
      // 主机在手机连上 relay 之前就离线时,presence 只在变化时广播,首个在线
      // 快照 recovered=false——只挂 recovered 会漏掉这次恢复,徽标停留到无关
      // 触发。逐设备且幂等(map 单点查删),不影响其它设备的风暴止损。
      invalidateOfflineScheduleIndexFailureFor(snap.deviceId);
      // 注意:普通 available=true 快照**不**解除永久关闭后的重建抑制——在线
      // ≠ 对方重新授权或本机用户主动重开(对方结束链路后一直在线是常态)。
      // 解除点只有:transport-timeout / 新连接代际 / 显式 openLink 成功
      // (见 linkClose.ts 的具名 lift 入口)。
      if (presence.recovered) {
        resetControlledPluginEnginesBackoff(snap.deviceId);
        if (!getCachedDeviceProviders(snap.deviceId)
          && getCachedDeviceProviders(snap.deviceId, { allowRetainedDisplay: true })) {
          catalogRefresh.notify(snap.deviceId);
        }
        void rehydrate(snap.deviceId);
      }
    };
    const offPresence = client.onPresenceChanged((snap) => applyPresence(snap, 'ws'));
    const offPeerPath = client.onPeerPathChanged(({ deviceId, path }) => {
      queuePresencePublish({ bumpPresence: true });
      if (path !== 'relay') return;
      if (!retainedOfflinePeers.has(deviceId)) {
        if (canUsePeerData(client, deviceId)) return;
        // The relay never reported this computer offline: the phone's own relay
        // connection is down and its direct path just ended too. Handle it like
        // every other peer of a disconnected relay (requests fail as transient
        // NOT_CONNECTED and resume on reconnect) instead of declaring the
        // computer offline, which would fail requests as DEVICE_OFFLINE, show it
        // as offline and schedule its cached tasks for cleanup.
        invalidatePeerWithoutRoute(deviceId);
        pauseRecoveryWithoutRoute(client.connectionFor(deviceId));
        return;
      }
      // The relay's offline verdict was on hold while the direct path carried
      // data; with the path gone that verdict applies.
      applyPresence({ deviceId, online: false, remoteControlEnabled: true,
        deviceName: '', platform: '', appVersion: '', busy: false, lastSeenAt: Date.now() }, 'synthetic');
      catalogRefresh.suspend(deviceId);
      invalidatePeerLinkState(deviceId, openLinkInFlightRef.current,
        remoteSubscribedTopicsRef.current, noteSessionLiveStreamsInterrupted);
    });
    rosterConsumerRef.current = () => {
      const epoch = connectionEpochRef.current;
      const presenceEpoch = presenceAvailabilityEpochsRef.current.next;
      const responseEpoch = remoteResponseEvidenceEpochs.next;
      return (devices) => {
        // A fresh roster row is current permission/control evidence even while
        // signaling is reconnecting. Stale rows never reach this consumer, and
        // explicit stop/teardown remains fenced by the client/epoch checks.
        if (clientRef.current !== client || connectionEpochRef.current !== epoch || client.getStatus() === 'stopped') return;
        for (const device of devices) {
          if (device.isSelf
            || (presenceAvailabilityEpochsRef.current.byDevice.get(device.deviceId) ?? 0) > presenceEpoch) continue;
          // An authoritative online row is fresh permission evidence; an offline
          // row is only a directory projection and never clears the local gate.
          if (device.online) {
            if (device.remoteControlEnabled) client.noteRemoteControlEnabled(device.deviceId);
            else client.noteRemoteControlDisabled(device.deviceId);
          }
          const available = device.online && device.remoteControlEnabled;
          const disabled = device.online && !device.remoteControlEnabled;
          const wasDisabled = presenceUnavailableVerdictsRef.current.get(device.deviceId)?.kind === 'disabled';
          if ((presenceAvailableByDeviceRef.current.get(device.deviceId) === available && disabled === wasDisabled)
            || (!device.online && (remoteResponseEvidenceEpochs.byDevice.get(device.deviceId) ?? 0) > responseEpoch)) continue;
          applyPresence({ ...device, deviceName: device.name, platform: device.platform ?? '',
            appVersion: device.appVersion ?? '', lastSeenAt: Date.parse(device.lastSeenAt ?? '') || 0 }, 'roster');
        }
      };
    };
    const offFrame = client.onFrame((env) => routeFrameMeasured(env, {
      currentDataOwnerId: currentDataOwnerIdRef.current,
      onAccessRevoked: (deviceId) => {
        sessionUpgrade?.cancelPeer(deviceId);
        clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
        peerReconnectWaits.notify(deviceId);
        sharedTaskOfflinePeersRef.current.delete(deviceId);
        if (syncReconnectingPeer(deviceId)) bumpAvailabilityVersion();
        if (isSharedTaskPeer(deviceId)) {
          markPresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId);
          bumpAvailabilityVersion();
        }
        catalogRefresh.cancel(deviceId);
        removeRemoteProjectAliases(deviceId);
        remoteSubscribedTopicsRef.current.delete(deviceId);
        forcedPeerRecoveryIntentRef.current.cancel(deviceId);
        peerRecoverySchedulerRef.current?.cancel(deviceId);
        for (const listener of remoteVoiceCallHostDisconnectedListeners) listener(deviceId);
        for (const listener of remoteTerminalHostDisconnectedListeners) listener(deviceId);
      },
      onLinkClosed: (deviceId, reason) => {
        resetMobilePeer(deviceId);
        if (isSharedTaskPeer(deviceId)) {
          if (reason === 'shutdown' || reason === 'toggle-off' || reason === 'user') {
            sharedTaskOfflinePeersRef.current.add(deviceId);
          }
          bumpAvailabilityVersion();
        }
        if (reason === 'transport-timeout') catalogRefresh.suspend(deviceId);
        else catalogRefresh.cancel(deviceId);
        resetRemoteProjectOrderPushFence(deviceId);
        suspendRemoteProjectAliases(deviceId);
        markPluginResultCardCacheStaleForDevice(deviceId);
        updateRehydrateSuppressionOnLinkClose(
          rehydrateSuppressedDeviceIds,
          deviceId,
          reason,
        );
        invalidatePeerLinkState(
          deviceId,
          openLinkInFlightRef.current,
          remoteSubscribedTopicsRef.current,
          noteSessionLiveStreamsInterrupted,
        );
        if (reason !== 'transport-timeout') {
          for (const listener of remoteVoiceCallHostDisconnectedListeners) listener(deviceId);
          for (const listener of remoteTerminalHostDisconnectedListeners) listener(deviceId);
        }
        // transport-timeout = 被控端对本机的可靠重试耗尽后的 peer 级瞬时重置
        // (relay 保持在线,不会有 presence 变化来触发恢复)。立即 rehydrate
        // 重建链路与订阅:入口自带 online 检查、in-flight 去重与退避,幂等。
        // 其它 reason(user/toggle-off/shutdown/revoked)维持原语义:只失效,
        // 不自动重建。
        if (reason === 'transport-timeout') {
          const shouldRecover = requestForcedPeerRecovery(client, deviceId);
          // 收到该帧本身就是对端可达的直接证据:先冲销遗留的 presence=false /
          // 离线判定(否则本轮 rehydrate 会把该设备从 availablePlans 排除,
          // 重建根本不会发起)。两段冲销:markRemoteResponseEvidence 走既有
          // 证据链(epoch 比较,推翻并发窗口内的 offline verdict);
          // reconcileAvailabilityAfterInboundFrame 补盖无 verdict 的 stale
          // presence=false(入站帧无时序歧义,disabled 判定仍保留)。
          // revoked/熔断/in-flight 去重等保护由 rehydrate 自身的既有门把守。
          markRemoteResponseEvidence(deviceId);
          publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => (
            reconcileAvailabilityAfterInboundFrame(
              availabilityByDevice,
              presencePendingRecoveryDeviceIdsRef.current,
              presenceUnavailableVerdictsRef.current,
              deviceId,
            )
          ));
          // 直接可达证据必须同步收口此前 unavailable presence 建的镜像清理
          // 计时器:该 timer 的触发条件是 availability 非明确 true——若随后的
          // open/subscribe/rehydrate 瞬时失败或停在 unknown,遗留 timer 仍会
          // 把刚被本帧证明可达的设备的会话/调度/能力镜像误删。
          // (markRemoteResponseEvidence 的证据链只在命中可推翻的 offline
          // verdict 时才顺带清 timer,覆盖不了无 verdict 的 stale 路径。)
          clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
          if (shouldRecover) void rehydrate(deviceId);
          else catalogRefresh.wake(deviceId);
        } else {
          sessionUpgrade?.cancelPeer(deviceId);
          forcedPeerRecoveryIntentRef.current.cancel(deviceId);
        }
      },
      onProjectAliasesChanged: (deviceId, ownerStamp) => refreshProjectAliasesForClient(client, deviceId, true, ownerStamp),
      onProviderChanged: (deviceId) => {
        const topicFreeLink = !isScopedPeer(deviceId) && openLinkInFlightRef.current.has(deviceId)
          && !registryRef.current.hasTopic(deviceId, 'sessions');
        catalogRefresh.notify(deviceId, topicFreeLink ? 'observed' : 'catalog');
      },
      onProviderGroupChanged: (deviceId) => {
        if (scopeCurrent() && !revokedDevicesStore.has(deviceId)
          && presenceUnavailableVerdictsRef.current.get(deviceId)?.kind !== 'disabled') catalogRefresh.notify(deviceId, 'groups');
      },
      onProviderShareCatalogChanged: (deviceId) => {
        // The host reports a received-share list/catalog change. This is a
        // target-scoped freshness hint, never an authorization result.
        setProviderShareCatalogVersions((versions) => ({
          ...versions,
          [deviceId]: (versions[deviceId] ?? 0) + 1,
        }));
      },
      onAgentsChanged: (deviceId) => {
        for (const listener of remoteAgentRosterListeners) listener(deviceId);
      },
      onPluginEnginesChanged: (deviceId) => {
        invalidatePluginEnginesCache(deviceId);
      },
      onControlledPluginEnginesChanged: (deviceId, sourceDeviceId) => {
        invalidateControlledPluginEnginesCache(deviceId, sourceDeviceId);
      },
    }));
    // 与 transport-timeout link-close 同族的链路死锁自救(互为兜底):对端还在按
    // 可靠流给本机发帧,而本机侧 link 未就绪——典型成因是 link-accept 在弱网丢失
    // 后互等(发送端等 ACK、接收端等 link)。transport-timeout 是对端主动通知
    // (best-effort,本身可能丢帧);本回调是本机从入站帧自行推断,通知丢了也能
    // 自救。client 层已做 30s/peer 节流。收到帧即对端可达的直接证据,处理与
    // transport-timeout 分支一致:冲销遗留离线判定 → rehydrate 重建链路与订阅
    // (online 检查 / in-flight 去重 / 退避 / revoked 与永久关闭抑制等既有门全部
    // 由 rehydrate 把守;特别地,永久关闭抑制**不在此解除**——对端用户显式关闭
    // 后即使迟到帧还在飞,也不把用户关掉的链路自动建回来)。
    const offBeforeLink = client.onReliableFrameBeforeLink((deviceId) => {
      // 先失效 peer 级缓存(与 transport-timeout 分支同序):收到 before-link 帧
      // 说明 client 层 link 已不在就绪态,但 openLinkInFlightRef 可能还留着已
      // resolved 的旧建链结果、remoteSubscribedTopicsRef 还留着旧 ACK——不清掉,
      // rehydrate 会复用旧 open、跳过 subscribe,后续请求继续排进未就绪的可靠流
      // (review P2)。
      invalidatePeerLinkState(
        deviceId,
        openLinkInFlightRef.current,
        remoteSubscribedTopicsRef.current,
        noteSessionLiveStreamsInterrupted,
      );
      const shouldRecover = requestForcedPeerRecovery(client, deviceId);
      markRemoteResponseEvidence(deviceId);
      sharedTaskOfflinePeersRef.current.delete(deviceId);
      publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => (
        reconcileAvailabilityAfterInboundFrame(
          availabilityByDevice,
          presencePendingRecoveryDeviceIdsRef.current,
          presenceUnavailableVerdictsRef.current,
          deviceId,
        )
      ));
      if (syncReconnectingPeer(deviceId)) bumpAvailabilityVersion();
      clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
      if (shouldRecover) void rehydrate(deviceId);
      return shouldRecover;
    });
    client.start();

    const offResponseEvidence = subscribeRemoteResponseEvidence((deviceId) => {
      if (client === clientRef.current && isSharedTaskPeer(deviceId)) {
        sharedTaskOfflinePeersRef.current.delete(deviceId);
        bumpAvailabilityVersion();
      }
      const currentEpoch = capturePresenceAvailabilityEpoch(
        remoteResponseEvidenceEpochs,
        deviceId,
      );
      const reconciled = publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => (
        reconcileOfflineVerdictAfterResponse(
          availabilityByDevice,
          presencePendingRecoveryDeviceIdsRef.current,
          presenceUnavailableVerdictsRef.current,
          deviceId,
          currentEpoch,
        )
      ));
      if (syncReconnectingPeer(deviceId)) bumpAvailabilityVersion();
      if (!reconciled) {
        return;
      }

      clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
      void rehydrate(deviceId);
    });

    // 熔断状态变化触发 rehydrate:unresponsive 集合的新增与移除都各触发一次
    // (review P1 + 注释勘误):
    // - 设备恢复(移除):补一次 rehydrate,把 open 期间被跳过的订阅/快照拉回来;
    // - 设备进入 open(新增):也要触发一次——熔断可能由普通页面请求凑满超时打开,
    //   此刻若没有已在跑的 rehydrate 退避循环,代表性探测根本无人发起,
    //   主动恢复永远不会启动。触发的这轮会因 stillOpenDevices>0 进入 2s→30s
    //   退避循环,成为探测心跳(窗口未到的轮次零管道流量,到点自动发探测)。
    let lastUnresponsiveSnapshot = unresponsiveDevicesStore.getSnapshot();
    const offUnresponsive = unresponsiveDevicesStore.subscribe(() => {
      const next = unresponsiveDevicesStore.getSnapshot();
      const changedDeviceIds = new Set<string>();
      for (const deviceId of next) {
        if (!lastUnresponsiveSnapshot.has(deviceId)) changedDeviceIds.add(deviceId);
      }
      for (const deviceId of lastUnresponsiveSnapshot) {
        if (!next.has(deviceId)) changedDeviceIds.add(deviceId);
      }
      lastUnresponsiveSnapshot = next;
      for (const deviceId of changedDeviceIds) {
        void rehydrate(deviceId);
      }
    });

    const releaseHeavyTopics = (): Promise<void>[] => {
      const releases: Promise<void>[] = [];
      for (const plan of registryRef.current.snapshot()) {
        const heavy = plan.topics.filter((topic) => topic.startsWith(SESSION_TOPIC_PREFIX));
        if (heavy.length === 0) continue;
        markRemoteTopicsUnsubscribed(remoteSubscribedTopicsRef.current, plan.deviceId, heavy);
        noteSessionLiveStreamsInterrupted(heavy);
        if (client.connectionFor(plan.deviceId).getStatus() === 'online') {
          releases.push(sendUnsubscribe(client, plan.deviceId, heavy));
        }
      }
      return releases;
    };
    const backgroundConnection = createBackgroundConnection({
      isBackground: () => getEffectiveAppState() === 'background',
      releaseTopics: releaseHeavyTopics,
      pendingTransitions: () => [...backgroundTransitions.current],
      // 同一 client 的结果缓存跨后台保留；通知动作的 hold / reconnect 逻辑沿用主干。
      stop: () => client.stop({ retainResultCache: true }),
      isHeld: () => backgroundHoldsRef.current > 0,
      // A tapped notification action is an explicit request too: it may leave the cooldown.
      connect: (reason) => {
        sessionLinks?.start();
        client.connectAllNow(reason === 'hold' ? 'notification-action' : 'appstate-active', {
          overrideCongestionCooldown: true,
          keepInFlightAttempt: true,
        });
      },
      graceMs: BACKGROUND_STOP_GRACE_MS,
      releaseWaitMs: BACKGROUND_FINAL_UNSUBSCRIBE_WAIT_MS,
      suspendMs: BACKGROUND_SUSPEND_SUSPECT_MS,
      report: (event) => mobileDebugLog('debug', 'device-link', 'background lifecycle', event),
    });
    backgroundConnectionRef.current = backgroundConnection;
    const initialAppState = getEffectiveAppState();
    if (initialAppState) {
      noteAppLifecycleState(initialAppState);
      setMobileAppForegroundForPluginEngines(initialAppState === 'active');
    }
    let refreshNetworkState = () => {};
    const sub = subscribeAppForegroundState((next) => {
      // 先于下面的恢复动作记账:回前台后 rehydrate 新发的请求属于新生命周期。
      noteAppLifecycleState(next);
      setMobileAppForegroundForPluginEngines(next === 'active');
      if (next === 'active') {
        refreshNetworkState();
        diagnostics.foreground();
        const resumingFromBackground = backgroundReleaseInFlightRef.current;
        backgroundReleaseInFlightRef.current = false;
        setReadRecoveryForegroundVersion(version => version + 1);
        // 回前台立刻重连:绕开断线后遗留的指数退避计时器(可能 park 到 30s),
        // 让"打开 App → 打开会话"路径快速恢复在线,而不是干等退避。
        // overrideCongestionCooldown:用户显式回前台是拥塞冷却的合法豁免——
        // waitUntilOnline 始终保留退避；这里由真人回前台的生命周期入口主动恢复。
        backgroundConnection.active();
        // A short background stay can preserve a socket whose route changed.
        // Replace a known old path; otherwise probe without the hint cooldown.
        if (client.getStatus() === 'online') recoverNetwork(true);
        if (sessionUpgrade && sessionLinks) {
          sessionUpgrade.noteForeground();
          for (const snap of routed.getPeerLinkSnapshots()) {
            if (!isScopedPeer(snap.deviceId) && sessionLinks.available(snap.deviceId) && !sessionLinks.ownsOutbound(snap.deviceId)) {
              sessionUpgrade.noteSessionReady(snap.deviceId);
            }
          }
        }
        // A short background stay retains successful handshakes on the same relay.
        // Refresh those once per return, while sharing pending opens and repeated active hints.
        restorePendingReplyLinks(client, resumingFromBackground);
        // 快速切换(连接被宽限保住、始终 online)不会有 online 状态转换,这条显式
        // 补齐就是断档回填的唯一触发点;其余路径下它因 status 未 online 而空转。
        void rehydrate();
        // A retained sessions ACK skips subscribe on short background returns.
        // Its aliases were explicitly suspended; refresh once here, not for every new owner.
        if (resumingFromBackground) {
          for (const plan of registryRef.current.snapshot()) {
            if (plan.topics.includes('sessions')) refreshProjectAliasesForClient(client, plan.deviceId);
          }
        }
      }
      if (next === 'background') {
        enterBackground();
        void reconcileForegroundStateFromNative('appstate-background', { force: true });
      }
    });
    function enterBackground() {
      diagnostics.background();
      backgroundReleaseInFlightRef.current = true;
      backgroundReleaseGenerationRef.current += 1;
      sessionUpgrade?.noteBackground();
      peerReconnectWaits.notify();
      suspendRemoteProjectAliases();
      markPluginResultCardCacheStaleForDevice();
      // App 生命周期暂停全部恢复执行，但各 peer 状态仍彼此独立；回前台统一
      // 重新排队，旧代请求的迟到结果不会创建重试。
      peerRecoverySchedulerRef.current?.pause();
      // 立即释放重量级 session:<id> 订阅(趁 socket 还活着、iOS 尚未挂起 JS):
      // 被控桌面以「有人订阅该会话流」为防打扰信号压制手机系统推送,锁屏/切后台
      // 后若订阅残留(宽限窗、挂起延迟最长可拖到 server 60s 空闲清扫),恰好在
      // 用户离开的瞬间完成的任务就永远收不到通知。只动远端订阅与 ack 簿记,
      // registry 所有权保留 —— 回前台的 rehydrate 会因 ack 已清而重新订阅。
      backgroundConnection.background();
    }
    // 通知按钮会让 App 直接在后台启动,这时不会再收到「进入后台」事件。照后台处理:不订阅、
    // 不恢复，宽限后断开(有按钮操作在进行时由它保持到做完)，否则连接会一直留在后台，
    // 电脑还会以为手机在看任务而压掉推送。回到前台时由上面的 active 分支照常恢复。
    if (getEffectiveAppState() === 'background') {
      enterBackground();
      void reconcileForegroundStateFromNative('device-link-init', { force: true });
    }

    // Loaded inside the authenticated lifecycle; old native builds keep their
    // existing heartbeat fallback if the optional runtime module is unavailable.
    let networkSubscription: { remove(): void } | undefined;
    let previousNetwork: NetworkState | undefined;
    let lastNetworkHandledAt = -Infinity;
    const IDENTICAL_PASSIVE_NETWORK_COOLDOWN_MS = 60_000;
    void import('expo-network').then(({ addNetworkStateListener, getNetworkStateAsync }) => {
      if (disposed) return;
      let networkRevision = 0;
      const onNetworkState = (network: NetworkState, explicit = false) => {
        if (disposed) return;
        networkRevision += 1;
        const urgent = previousNetwork !== undefined && (
          previousNetwork.type !== network.type
          || previousNetwork.isConnected !== network.isConnected
          || previousNetwork.isInternetReachable !== network.isInternetReachable
        );
        const sameAsPrevious = previousNetwork !== undefined && !urgent;
        const now = Date.now();
        // iOS NWPathMonitor frequently emits identical CELLULAR/WIFI path hints every few
        // seconds on signal/tower jitter. Suppress burst duplicates while still letting real
        // transitions, explicit foreground checks, and slow periodic hints through.
        // When VPN/TUN causes iOS to report UNKNOWN for both Wi-Fi and cellular, still inspect
        // local interface IPs (throttled) so real Wi-Fi ↔ 5G route switches are not swallowed.
        if (sameAsPrevious && !explicit && now - lastNetworkHandledAt < IDENTICAL_PASSIVE_NETWORK_COOLDOWN_MS) {
          if (network.type === 'UNKNOWN' && network.isConnected === true && network.isInternetReachable !== false) {
            inspectLocalIpRoute({ triggerRecovery: true, now });
          }
          return;
        }
        lastNetworkHandledAt = now;
        localNetworkStore.update(network);
        if (localNetworkStore.getSnapshot().status === 'unavailable') {
          // A phone-wide outage is not evidence against any individual computer.
          resetDeviceResponsivenessTracking();
        }
        previousNetwork = network;
        const effectiveAppState = getEffectiveAppState();
        mobileDebugLog('debug', 'device-link', 'network path notification', {
          type: network.type,
          connected: network.isConnected,
          reachable: network.isInternetReachable,
          appState: AppState.currentState,
          ...(effectiveAppState !== AppState.currentState ? { effectiveAppState } : {}),
          urgent,
        });
        if (effectiveAppState === 'background' && network.isConnected === true) {
          void reconcileForegroundStateFromNative('network-path');
        }
        // Native lookup failures can report UNKNOWN with isConnected=false.
        // They neither prove route loss nor consume an earlier confirmed loss.
        // Connected UNKNOWN on iOS (VPN/TUN) uses local interface IP changes as route evidence.
        if (!network.type || network.type === 'UNKNOWN') {
          if (effectiveAppState === 'active') client.notifyNetworkChanged({ urgent });
          if (network.type === 'UNKNOWN' && network.isConnected === true && network.isInternetReachable !== false) {
            inspectLocalIpRoute({ triggerRecovery: true, force: explicit, now });
          }
          return;
        }
        // Reachability/capability notifications alone are not route changes:
        // preserve the full weak-network probe budget for those hints.
        if (network.isConnected === false) networkPathChanged = true;
        if (network.isConnected === true && network.type !== 'NONE') {
          if (lastConnectedNetworkType !== undefined && lastConnectedNetworkType !== network.type) {
            networkPathChanged = true;
          }
          lastConnectedNetworkType = network.type;
          if (network.isInternetReachable !== false) {
            inspectLocalIpRoute({ triggerRecovery: false, force: true, now });
          }
        }
        if (effectiveAppState !== 'active' || network.isConnected === false) return;
        recoverNetwork(urgent);
      };
      networkSubscription = addNetworkStateListener((network) => onNetworkState(network, false));
      refreshNetworkState = () => {
        if (typeof getNetworkStateAsync !== 'function') return;
        const revision = ++networkRevision;
        void getNetworkStateAsync().then((network) => {
          if (!disposed && revision === networkRevision) onNetworkState(network, true);
        }).catch(() => { /* Keep listener evidence when the native lookup fails. */ });
      };
      refreshNetworkState();
    }).catch(() => {
      console.warn('[device-link] network listener unavailable; using heartbeat recovery');
    });

    return () => {
      disposed = true;
      clearPendingLocalIpCheck();
      diagnostics.background();
      recoveryDiagnostics.delete(client);
      networkSubscription?.remove();
      localNetworkStore.update();
      sub.remove();
      if (backgroundConnectionRef.current === backgroundConnection) backgroundConnectionRef.current = null;
      backgroundConnection.dispose();
      backgroundTransitions.current.clear();
      offUnresponsive();
      offResponseEvidence();
      offBeforeLink();
      offFrame();
      catalogRefresh.dispose();
      offPresence();
      offPeerPath();
      offPeerTransportReset();
      offStatus();
      offScopedStatus(); stopSharing();
      offCrossAccountStatus();
      offCrossAccountIssue();
      offIssue();
      offOwnerChange();
      client.stop();
      offSessionUpgradeProgress();
      offSessionUpgradeAccepted();
      sessionUpgrade?.dispose();
      if (sessionUpgradeRef.current === sessionUpgrade) sessionUpgradeRef.current = null;
      useMobileAgentNetSessions(null);
      offFileStreams();
      if (routedRef.current === routed) {
        routedRef.current = null;
        readConnectionsRef.current = null;
      }
      rosterConsumerRef.current = null;
      rosterRequestRef.current = null;
      peerRecoverySchedulerRef.current?.clear();
      clearAllPresenceWipeTimers(presenceWipeTimersRef.current);
      openLinkInFlightRef.current.clear();
      remoteSubscribedTopicsRef.current.clear();
      forcedPeerRecoveryIntentRef.current.clear();
      presenceAvailableByDeviceRef.current.clear();
      resetPresenceAvailabilityEpochs(presenceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(deviceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(remoteResponseEvidenceEpochs);
      presencePendingRecoveryDeviceIdsRef.current.clear();
      presenceUnavailableVerdictsRef.current.clear();
      reconnectingPeersRef.current.clear();
      sharedTaskOfflinePeersRef.current.clear();
      backgroundReleaseInFlightRef.current = false;
      if (clientRef.current === client) clientRef.current = null;
      peerReconnectWaits.notify();
    };
  }, [
    auth.accountGeneration,
    connectionEpochFor,
    auth.getAccessToken,
    auth.isAuthenticated,
    relayRouteGeneration,
    agentNetPreferences.ready,
    agentNetPreferences.generation,
    clearPerAccountDeviceLinkState,
    clearOnePresenceWipeTimer,
    clearAllPresenceWipeTimers,
    presenceWipeTimerDeps,
    peerReconnectWaits,
    publishPresenceAvailabilityMutation,
    queuePresencePublish,
    syncReconnectingPeer,
    rehydrateWithClient,
    restorePendingReplyLinks,
    requestForcedPeerRecovery,
    readDeviceList,
    refreshProjectAliasesForClient,
    sendOpenLinkOnce,
    sendTrackedSubscribe,
  ]);

  // A request for a computer whose Agent-Net connection just dropped waits (bounded) for the socket's redial instead of
  // failing at once with DEVICE_OFFLINE; afterwards the caller's usual availability check decides. It must still go to the
  // connection and account it started on: a request of the previous account never moves to the next one's link.
  const waitForReconnectingPeer = useCallback((deviceId: string) => {
    const client = clientRef.current;
    if (!client || !isPeerReconnecting(deviceId)) return;
    syncReconnectingPeer(deviceId);
    const remainingMs = peerReconnectRemainingMs(deviceId);
    if (remainingMs <= 0) return;
    const owner = getMobileAuthOwner();
    const releaseGeneration = backgroundReleaseGenerationRef.current;
    const closeEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    const current = () => clientRef.current === client && isMobileAuthOwnerCurrent(owner)
      && backgroundReleaseGenerationRef.current === releaseGeneration && !backgroundReleaseInFlightRef.current;
    const wasClosed = () => (userCloseEpochsRef.current.get(deviceId) ?? 0) !== closeEpoch;
    const ready = peerReconnectWaits.wait(deviceId, () => current() && !wasClosed() && isPeerReconnecting(deviceId), remainingMs);
    const assertCurrent = () => {
      if (!current()) throw new DeviceLinkError('NOT_CONNECTED', 'link changed while the computer was reconnecting');
      if (wasClosed()) throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while the computer was reconnecting');
    };
    return { ready, assertCurrent };
  }, [isPeerReconnecting, peerReconnectRemainingMs, peerReconnectWaits, syncReconnectingPeer]);
  // Signing out or switching accounts ends every wait at once; the waiter then finds its owner gone and fails NOT_CONNECTED.
  useEffect(() => subscribeMobileAuthOwner(() => peerReconnectWaits.notify()), [peerReconnectWaits]);

  const openLink = useCallback(
    async (deviceId: string) => {
      registryRef.current.trackOpenLink(deviceId);
      const reconnect = waitForReconnectingPeer(deviceId);
      if (reconnect) {
        await reconnect.ready;
        reconnect.assertCurrent();
      }
      return sendOpenLinkOnce(requireClient(clientRef.current), deviceId).request;
    },
    [sendOpenLinkOnce, waitForReconnectingPeer],
  );

  const reopenLink = useCallback(
    async (deviceId: string) => {
      registryRef.current.trackOpenLink(deviceId);
      const reconnect = waitForReconnectingPeer(deviceId);
      if (reconnect) {
        await reconnect.ready;
        reconnect.assertCurrent();
      }
      return sendOpenLinkOnce(
        requireClient(clientRef.current),
        deviceId,
        false,
        true,
      ).request;
    },
    [sendOpenLinkOnce, waitForReconnectingPeer],
  );

  const recoverWaitingPeer = useCallback(async (deviceId: string): Promise<boolean> => {
    const client = clientRef.current;
    if (!client || getEffectiveAppState() !== 'active' || !canUsePeerData(client, deviceId)
      || isScopedPeer(deviceId) || revokedDevicesStore.has(deviceId)
      || presenceAvailableByDeviceRef.current.get(deviceId) !== true
      || rehydrateSuppressedDeviceIds.has(deviceId)
      || !hasOutboundPeerRecoveryIntent(client, deviceId)) return false;
    if (unresponsiveDevicesStore.has(deviceId)) {
      await rehydrateWithClient(client, deviceId);
      return false;
    }
    // Join a pending handshake or replace the settled one. The outbox alone owns delivery.
    await sendOpenLinkOnce(client, deviceId, false, true).request;
    return true;
  }, [hasOutboundPeerRecoveryIntent, rehydrateWithClient, sendOpenLinkOnce]);

  const userCloseListeners = useRef(new Map<string, Set<() => void>>());
  const onUserClose = useCallback((deviceId: string, listener: () => void) => {
    const listeners = userCloseListeners.current.get(deviceId) ?? new Set<() => void>();
    userCloseListeners.current.set(deviceId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) userCloseListeners.current.delete(deviceId);
    };
  }, []);
  const getUserCloseEpoch = useCallback((deviceId: string) => userCloseEpochsRef.current.get(deviceId) ?? 0, []);
  const closeLink = useCallback((deviceId: string) => {
    userCloseEpochsRef.current.set(deviceId, (userCloseEpochsRef.current.get(deviceId) ?? 0) + 1);
    sessionUpgradeRef.current?.cancelPeer(deviceId);
    for (const listener of userCloseListeners.current.get(deviceId) ?? []) listener();
    resetMobilePeer(deviceId);
    registryRef.current.untrackOpenLink(deviceId);
    forcedPeerRecoveryIntentRef.current.cancel(deviceId);
    openLinkInFlightRef.current.delete(deviceId);
    clientRef.current?.closeLink(deviceId, 'user');
    peerReconnectWaits.notify(deviceId);
  }, [peerReconnectWaits]);

  const invoke = useCallback(async <T,>(
    deviceId: string,
    channel: string,
    args: unknown[] = [],
    opts?: DeviceLinkInvokeOptions,
  ) => {
    // One decision for every exit (dispatcher O-3): a failure reports `onNotSent` unless this request's write receipt
    // came, or a transport still holds it. Each transport gives its receipt at its own first write of this request and
    // never after it settles, so a transport that settled without one never wrote it (see `invokeSendEvidence`).
    const evidence = invokeSendEvidence(opts);
    const { onRequestWritten, viaTransport } = evidence;
    const reconnect = waitForReconnectingPeer(deviceId);
    const preSend = () => {
      reconnect?.assertCurrent();
      if (presenceAvailableByDeviceRef.current.get(deviceId) === false) {
        const disabled = presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled';
        throw new DeviceLinkError(disabled ? 'REMOTE_DISABLED' : 'DEVICE_OFFLINE', 'remote device is unavailable');
      }
      opts?.preSend?.();
    };
    try {
      if (reconnect) await reconnect.ready;
      preSend();
      const client = requireClient(clientRef.current);
      const send = (requestChannel = channel, requestArgs = args, check = preSend) => invokeWithHistoryViewCapability(
        requestChannel,
        async () => {
          reconnect?.assertCurrent();
          // Reuse the existing peer-scoped handshake cache and its invalidation.
          // A late accept from an obsolete link must not declare a downgrade.
          const tracked = sendOpenLinkOnce(client, deviceId);
          const accepted = await tracked.request;
          if (clientRef.current !== client || !isCurrentOpenLink(deviceId, tracked)) {
            throw new DeviceLinkError('NOT_CONNECTED', 'history link was superseded');
          }
          check();
          return accepted;
        },
        async () => {
          reconnect?.assertCurrent();
          if (!isSharedTaskPeer(deviceId)) {
            const result = await viaTransport(async () => {
              try {
                const direct = await tryMobilePeerInvoke(deviceId, requestChannel, requestArgs);
                if (direct) onRequestWritten?.();
                return direct;
              } catch (err) {
                // The direct path may have delivered it before failing.
                onRequestWritten?.();
                throw err;
              }
            });
            check();
            if (clientRef.current !== client) throw new DeviceLinkError('NOT_CONNECTED', 'link changed');
            if (result) {
              return withAccessRevokedHandling(deviceId, async () => unwrapInvoke<T>(result, requestChannel));
            }
          }
          // File and voice-call cleanup are best effort over the existing link, as on Desktop:
          // a late teardown must not reopen the link just to dispose its allocation.
          const isBestEffortTeardown =
            (requestChannel === FILE_PEER_CHANNEL && (requestArgs[0] as { action?: unknown } | null)?.action === 'close')
            || (requestChannel === DL_VOICE_CALL_CHANNEL && (requestArgs[0] as { op?: unknown } | null)?.op === 'end')
            || (requestChannel === DL_REMOTE_TERMINAL_CHANNEL && (requestArgs[0] as { op?: unknown } | null)?.op === 'close');
          if (isBestEffortTeardown) {
            if (client.needsLinkRecovery(deviceId)) {
              throw new DeviceLinkError('LINK_NOT_OPEN', 'cleanup requires an existing link');
            }
          } else {
            await recoverLinkBeforeSend(client, deviceId, check);
          }
          return sendInvokeWithAccessHandling<T>(client, deviceId, requestChannel, requestArgs, {
            preSend: check, background: opts?.background, noResultCache: opts?.noResultCache, onRequestWritten, viaTransport,
          }).catch((err) => {
            noteSharedTaskPeerOffline(client, deviceId, err);
            throw err;
          });
        },
        opts?.legacyHistoryConfirmation,
      );
      const deletionId = remoteSessionDeleteTarget(channel, args);
      if (deletionId && !isScopedPeer(deviceId)) {
        const owner = getMobileAuthOwner();
        const closeEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
        const revocation = revokedDevicesStore.getRevocationToken(deviceId);
        const assertCurrent = () => {
          preSend();
          if (!isMobileAuthOwnerCurrent(owner) || clientRef.current !== client ||
              (userCloseEpochsRef.current.get(deviceId) ?? 0) !== closeEpoch) {
            throw new DeviceLinkError('NOT_CONNECTED', 'Remote task link changed');
          }
          if (revokedDevicesStore.has(deviceId) || revokedDevicesStore.getRevocationToken(deviceId) !== revocation) {
            throw new DeviceLinkError('ACCESS_REVOKED', 'Remote control authorization changed');
          }
        };
        return await confirmRemoteSessionDeletion(deletionId, {
          write: () => send(channel, args, assertCurrent),
          readStatus: () => send(SESSION_DELETE_STATUS_CHANNEL, [deletionId], assertCurrent),
          assertCurrent,
        }) as T;
      }
      const result = isLowPriorityRead(channel, args)
        // A caller's own preSend or write receipt belongs to its own read, so it must not share one.
        ? await lowPriorityReadGateFor(client).run(
          opts?.preSend || opts?.onRequestWritten || opts?.onNotSent ? null : JSON.stringify([deviceId, channel, args, opts?.background ?? null]), send,
        )
        : await send();
      // Existing list refreshes also reconcile optional project display names. Reuse an
      // accepted snapshot within the passive freshness window so Inbox active+archived
      // pairs and consecutive list pulls do not re-fetch unchanged project aliases.
      if (channel === 'local-db:sessions:list') {
        refreshProjectAliasesForClient(client, deviceId, false, undefined, REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS);
      }
      return result;
    } catch (error) {
      evidence.failed();
      throw error;
    }
  }, [refreshProjectAliasesForClient, sendOpenLinkOnce, recoverLinkBeforeSend, isCurrentOpenLink, waitForReconnectingPeer, noteSharedTaskPeerOffline]);

  const subscribe = useCallback(async (owner: string, deviceId: string, topics: string[]) => {
    topics = sharedTaskTopics(deviceId, topics);
    // `owner` is the stable id of the mounted consumer (e.g. `session:<id>`). Tracking is
    // idempotent per (owner, topic), so resync/retry resubscribes don't accumulate. The
    // server subscribe is idempotent, so it's safe to (re)send the requested topics.
    registryRef.current.trackSubscribe(owner, deviceId, topics);
    await sendTrackedSubscribe(
      requireClient(clientRef.current),
      deviceId,
      normalizeDeviceLinkTopics(topics),
    );
  }, [sendTrackedSubscribe]);

  const unsubscribe = useCallback(async (owner: string, deviceId: string, topics: string[]) => {
    topics = sharedTaskTopics(deviceId, topics);
    // Drop only this owner's hold; release (server unsubscribe) the topics whose last owner
    // just left. If a focused screen blurs before subscribe acknowledgement, a later cleanup may
    // ask to unsubscribe an already-released owner; resend only topics that are currently unheld
    // so unsubscribe-before-subscribe delivery cannot leave a stale heavy stream alive.
    const released = registryRef.current.untrackSubscribe(owner, deviceId, topics);
    const releasedSet = new Set<string>(released);
    const staleUnheld = topics.filter((topic) =>
      isDeviceLinkTopic(topic) && !releasedSet.has(topic) && !registryRef.current.hasTopic(deviceId, topic));
    const toSend = normalizeDeviceLinkTopics([...new Set([...released, ...staleUnheld])]);
    // A pending first ACK has no table entry yet. Fence it before releasing
    // the last owner so a replacement cannot reuse the obsolete acquisition.
    remoteSubscribedTopicsRef.current.release(deviceId, released);
    suspendRemoteProjectAliasesForReleasedTopics(deviceId, toSend);
    markPluginResultCardCacheStaleForReleasedTopics(deviceId, toSend);
    noteSessionLiveStreamsInterrupted(toSend);
    if (toSend.length === 0 || presenceAvailableByDeviceRef.current.get(deviceId) === false) return;
    const client = requireClient(clientRef.current);
    await releaseTrackedSubscription({
      share: { scope: client, deviceId }, topics: toSend,
      generation: topic => `${backgroundReleaseGenerationRef.current}:${connectionEpochFor(deviceId)}:${remoteSubscribedTopicsRef.current.generation(deviceId, [topic])}`,
      send: topics => sendUnsubscribe(client, deviceId, topics,
        topic => clientRef.current === client && presenceAvailableByDeviceRef.current.get(deviceId) !== false && !registryRef.current.hasTopic(deviceId, topic)),
    });
  }, [connectionEpochFor]);

  const getPresenceAvailability = useCallback((deviceId: string): boolean | null => {
    if (isSharedTaskPeer(deviceId)) {
      if (clientRef.current?.isLinkReady(deviceId)) return true;
      if (
        presenceAvailableByDeviceRef.current.get(deviceId) === false
        || sharedTaskOfflinePeersRef.current.has(deviceId)
      ) {
        return false;
      }
      return null;
    }
    const available = presenceAvailableByDeviceRef.current.get(deviceId) ?? null;
    if (available === false && isPeerReconnecting(deviceId)) return null;
    return available;
  }, [isPeerReconnecting]);

  const getDevicePresenceEpoch = useCallback((deviceId: string): number => (
    capturePresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId)
  ), []);

  const getReadRecoveryGeneration = useCallback((deviceId: string) => {
    const client = clientRef.current;
    if (!client || !canUsePeerData(client, deviceId) || revokedDevicesStore.has(deviceId)
      || client.isOutboundExplicitlyClosed(deviceId) || presenceAvailableByDeviceRef.current.get(deviceId) === false) return undefined;
    return JSON.stringify([connectionEpochFor(deviceId), getDevicePresenceEpoch(deviceId)]);
  }, [connectionEpochFor, getDevicePresenceEpoch]);
  useMobileRemoteReadRecovery(invoke, getReadRecoveryGeneration,
    JSON.stringify([status, connectionEpoch, crossAccountState.status, crossAccountState.connectionEpoch, availabilityVersion, readRecoveryForegroundVersion]));

  const sharedTaskConnection = useMemo<DeviceLinkConnectionState>(() => (
    clientRef.current && clientRef.current.crossAccountConnection() !== clientRef.current
      ? crossAccountState : { status, connectionEpoch, connectionIssue }
  ), [crossAccountState, status, connectionEpoch, connectionIssue]);
  const getConnectionState = useCallback((deviceId: string): DeviceLinkConnectionState => {
    const client = clientRef.current, source = client?.connectionFor(deviceId);
    const state = source && source !== client ? { status: source.getStatus(), connectionEpoch: connectionEpochFor(deviceId), connectionIssue: source.getConnectionIssue() }
      : { status, connectionEpoch: connectionEpochFor(deviceId), connectionIssue };
    const retained = clientRef.current?.connectionFor(deviceId).peekOfflineDirectPath(deviceId) === true
      && !revokedDevicesStore.has(deviceId) && presenceAvailableByDeviceRef.current.get(deviceId) !== false;
    return retained ? { ...state, status: 'online', connectionIssue: null, signalingStatus: state.status, usingRetainedDirect: true } : state;
  }, [connectionEpochFor, status, connectionIssue, presenceVersion]);

  const getSubscriptionIdentity = useCallback(
    (deviceId: string, topics: readonly Topic[]) =>
      remoteSubscribedTopicsRef.current.identity(deviceId, sharedTaskTopics(deviceId, topics)),
    [],
  );

  const getPeerLinkIdentity = useCallback(
    (deviceId: string): WolPeerLinkIdentity | null => readWolPeerLinkIdentity(clientRef.current, deviceId),
    [],
  );

  const actionsValue = useMemo<DeviceLinkActionsValue>(() => ({
    beginBackgroundTransition,
    holdBackgroundConnection,
    getDeviceConnections,
    getConnectionEpoch: connectionEpochFor,
    getPeerLinkIdentity,
    getSubscriptionIdentity,
    getPresenceAvailability,
    getDevicePresenceEpoch,
    readDeviceList,
    openLink,
    recoverWaitingPeer,
    reopenLink,
    getUserCloseEpoch,
    onUserClose,
    closeLink,
    invoke,
    subscribe,
    unsubscribe,
    onAgentsChanged: subscribeRemoteAgentRoster,
    onRemoteResourceChanged: subscribeRemoteResourceChanged,
  }), [
    beginBackgroundTransition,
    holdBackgroundConnection,
    getDeviceConnections,
    connectionEpochFor,
    getPeerLinkIdentity,
    getSubscriptionIdentity,
    getPresenceAvailability,
    getDevicePresenceEpoch,
    readDeviceList,
    openLink,
    recoverWaitingPeer,
    reopenLink,
    getUserCloseEpoch,
    onUserClose,
    closeLink,
    invoke,
    subscribe,
    unsubscribe,
    subscribeRemoteAgentRoster,
    subscribeRemoteResourceChanged,
  ]);

  const value = useMemo<DeviceLinkContextValue>(() => ({
    ...actionsValue,
    status,
    sharedTaskAvailable,
    sharedTaskConnection,
    getConnectionState,
    recoveringDeviceIds,
    connectionIssue,
    presenceVersion,
    availabilityVersion,
    connectionEpoch,
    rosterVersion,
    providerShareCatalogVersions,
    lastPresenceSnapshot,
    lastPresenceBatch,
  }), [
    actionsValue,
    recoveringDeviceIds,
    connectionEpoch,
    connectionIssue,
    rosterVersion,
    providerShareCatalogVersions,
    lastPresenceSnapshot,
    lastPresenceBatch,
    presenceVersion,
    availabilityVersion,
    status,
    sharedTaskAvailable,
    sharedTaskConnection,
    getConnectionState,
    subscriptionVersion,
  ]);

  const retainedDirectActive = [...new Set([...registryRef.current.deviceIds(),
    ...openLinkInFlightRef.current.keys(), ...remoteSubscribedTopicsRef.current.keys()])]
    .some(deviceId => !revokedDevicesStore.has(deviceId)
      && presenceAvailableByDeviceRef.current.get(deviceId) !== false
      && clientRef.current?.connectionFor(deviceId).peekOfflineDirectPath(deviceId));
  return <DeviceLinkActionsContext.Provider value={actionsValue}>
    <DeviceLinkContext.Provider value={value}>
      <DirectLinkTransport key={`${auth.accountGeneration}:${relayRouteGeneration}:${agentNetPreferences.generation}`} bridge={directBridge}
        owner={`${auth.accountGeneration}:${relayRouteGeneration}`} enabled={auth.isAuthenticated && mobileAgentNetAllowsLegacy() && (status === 'online' || retainedDirectActive)} />
      {children}
    </DeviceLinkContext.Provider>
  </DeviceLinkActionsContext.Provider>;
}

function VisualMockDeviceLinkProvider({ children }: { children: ReactNode }) {
  const [value, setValue] = useState<DeviceLinkContextValue | null>(null);
  useEffect(() => {
    let mounted = true;
    void prepareVisualMockDeviceLinkContext().then((context) => {
      if (mounted) setValue(context);
    });
    return () => { mounted = false; };
  }, []);
  if (!value) return null;
  return <DeviceLinkActionsContext.Provider value={value}>
    <DeviceLinkContext.Provider value={value}>{children}</DeviceLinkContext.Provider>
  </DeviceLinkActionsContext.Provider>;
}

type RouteFrameHandlers = {
  currentDataOwnerId?: string | null;
  onAccessRevoked?: (deviceId: string) => void;
  onLinkClosed?: (deviceId: string, reason?: string) => void;
  onProviderChanged?: (deviceId: string) => void;
  onProviderGroupChanged?: (deviceId: string) => void;
  onProviderShareCatalogChanged?: (deviceId: string) => void;
  onAgentsChanged?: (deviceId: string) => void;
  onPluginEnginesChanged?: (deviceId: string) => void;
  onControlledPluginEnginesChanged?: (deviceId: string, sourceDeviceId?: string) => void;
  onProjectAliasesChanged?: (deviceId: string, ownerStamp: unknown) => void;
};

/** routeFrame plus per-channel push handling time while local diagnostics record. */
function routeFrameMeasured(env: Envelope, handlers: RouteFrameHandlers): void {
  if (!jankMetricsEnabled() || env.kind !== 'push') {
    routeFrame(env, handlers);
    return;
  }
  const started = performance.now();
  try {
    routeFrame(env, handlers);
  } finally {
    const channel = (env.payload as PushPayload | null)?.channel;
    recordPushHandled(typeof channel === 'string' ? channel : '(unknown)', performance.now() - started);
  }
}

export function routeFrame(env: Envelope, handlers: RouteFrameHandlers = {}): void {
  const peerLinkClosed = handlePeerLinkCloseFrame(
    env,
    (deviceId, reason) => handlers.onLinkClosed?.(deviceId, reason),
  );
  if (applyAccessRevokedFrame(env)) {
    if (env.src) handlers.onAccessRevoked?.(env.src);
    return;
  }
  if (peerLinkClosed) return;
  if (env.kind !== 'push' || !env.src) return;
  const rawPush = env.payload as PushPayload;
  const push = { ...rawPush, payload: decodeModelSpeedPayload(rawPush.channel, rawPush.payload) };
  if (push.channel === TASK_ACTIVITY_SNAPSHOT) {
    if (!isScopedPeer(env.src)) receiveHostTaskActivity(env.src, push.payload);
    return;
  }
  if (push.channel === DL_VOICE_CALL_EVENT_CHANNEL) {
    // High-frequency streaming audio & voice call events stay off the diagnostic push log
    // and are restricted to same-account peers (never shared-task / scoped peers).
    if (!isScopedPeer(env.src)) {
      const payload = parseRemoteVoiceCallPushPayload(push.payload);
      if (payload) {
        for (const listener of remoteVoiceCallEventListeners) listener(env.src, payload);
      }
    }
    return;
  }
  if (push.channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL) {
    // Interactive terminal output stays strictly off diagnostic push logs and is restricted
    // to same-account peers (never shared-task / scoped peers).
    if (!isScopedPeer(env.src)) {
      const payload = parseRemoteTerminalPushPayload(push.payload);
      if (payload) {
        for (const listener of remoteTerminalEventListeners) listener(env.src, payload);
      }
    }
    return;
  }
  recordDeviceLinkPush(push.channel, push.payload);
  dispatchCredentialSwitchOutcome(env.src, push.channel, push.payload);
  if (push.channel === 'local-db:task-tags:changed') {
    writeTaskTagCatalog(
      handlers.currentDataOwnerId,
      env.src,
      (push.payload as { tags?: unknown })?.tags,
    );
    for (const listener of remoteTaskTagsChangedListeners)
      listener(env.src, (push.payload as { tags?: unknown })?.tags);
  }
  if (push.channel === 'subscription-accounts:changed') {
    for (const listener of remoteSubscriptionAccountsChangedListeners) listener(env.src);
    return;
  }
  if (push.channel === 'maker:model-favorites:changed') {
    for (const listener of remoteFavoritesChangedListeners) listener(env.src);
    return;
  }
  if (push.channel === PROJECT_ALIASES_CHANGED_CHANNEL) {
    handlers.onProjectAliasesChanged?.(env.src, push.ownerStamp);
    for (const listener of remoteProjectAliasesChangedListeners) listener(env.src);
    return;
  }
  if (push.channel === 'maker:provider:changed') {
    handlers.onProviderChanged?.(env.src);
    return;
  }
  if (push.channel === PROVIDER_GROUP_CHANGED_CHANNEL) {
    if (!isScopedPeer(env.src)) handlers.onProviderGroupChanged?.(env.src);
    return;
  }
  if (push.channel === 'maker:model-catalog:changed') {
    if (!isScopedPeer(env.src)) handlers.onProviderShareCatalogChanged?.(env.src);
    return;
  }
  if (push.channel === 'maker:agents:changed') {
    handlers.onAgentsChanged?.(env.src);
    return;
  }
  if (push.channel === PLUGIN_ENGINES_CHANGED_CHANNEL) {
    if (!isScopedPeer(env.src)) handlers.onPluginEnginesChanged?.(env.src);
    return;
  }
  if (push.channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL) {
    if (!isScopedPeer(env.src)) {
      const sourceDeviceId = push.payload && typeof push.payload === 'object'
        && typeof (push.payload as { sourceDeviceId?: unknown }).sourceDeviceId === 'string'
        ? (push.payload as { sourceDeviceId: string }).sourceDeviceId
        : undefined;
      handlers.onControlledPluginEnginesChanged?.(env.src, sourceDeviceId);
    }
    return;
  }
  if (push.channel === 'maker:orca:worker-changed') {
    const leadSessionId = (push.payload as { leadSessionId?: unknown } | null)?.leadSessionId;
    if (typeof leadSessionId !== 'string' || !leadSessionId) return;
    for (const listener of remoteOrcaWorkerChangedListeners) listener(env.src, leadSessionId);
    return;
  }
  // Only older hosts still push these (V1 background tasks and teammate messages); newer ones never do.
  if (push.channel === 'maker:bot-delegation:changed' || push.channel === 'maker:bot-direct-message:changed') {
    for (const listener of remoteBotChangedListeners) listener(env.src, push.channel, push.payload);
    return;
  }
  if (push.channel === REMOTE_RESOURCE_CHANGED_CHANNEL) {
    const payload = parseRemoteResourceChangedPayload(push.payload);
    if (!payload) return;
    invalidatePluginResourceCache(env.src, payload);
    if (payload.collectionId === PLUGIN_COLLECTION) {
      invalidateComposerPluginCatalogCache(env.src);
    }
    for (const listener of remoteResourceChangedListeners) listener(env.src, payload);
    return;
  }
  if (push.channel === 'maker:schedule:event') {
    remoteScheduleEventStore.apply(env.src, push.payload);
  }
  if (push.channel === SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL) {
    applyRemoteProjectOrderPush(env.src, push.payload, {
      controllerDataOwnerId: handlers.currentDataOwnerId ?? null,
      ownerStamp: push.ownerStamp,
      ownerStampPresent: Object.prototype.hasOwnProperty.call(push, 'ownerStamp'),
    });
    return;
  }
  if (push.channel === FILE_BROWSER_EVENT_CHANNEL) {
    // 文件树变更是 workdir 域事件,与会话 store 无关,单独分发给文件浏览页。
    dispatchFileBrowserWatchEvent(push.payload);
    return;
  }
  if (push.channel === DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL) {
    // 只读全量快照由桌面主动推送，不经过 remoteControlEnabled 控制门禁。
    // env.src 是 relay 写入的来源设备，缓存按它分片，不能信任 payload 自报 host。
    void applyMobileVoiceDictionarySnapshot(
      env.src,
      push.payload as MobileVoiceDictionarySnapshotResult,
    );
    return;
  }
  const historySessionId = (push.payload as { sessionId?: unknown } | null)?.sessionId;
  const historyView = typeof historySessionId === 'string' ? findRemoteHistoryView(env.src, historySessionId) : undefined;
  if (push.channel === 'maker:history-view-changed') {
    historyView?.invalidate();
    return;
  }
  if (push.channel === 'maker:history-work-patch') {
    historyView?.applyWorkPatch(push.payload as HistoryWorkPatch);
    return;
  }
  remoteSessionStore.applyRemotePush(env.src, push.channel, push.payload);
  const patch = (push.payload as { patch?: { clearedAt?: unknown; status?: unknown } } | null)?.patch;
  if (historyView && push.channel === 'local-db:sessions:patched'
    && (patch?.status === 'deleted' || patch?.status === 'archived')) {
    historyView.setActive(false);
    historyView.reset();
  } else if (historyView && push.channel === 'local-db:sessions:patched' && typeof patch?.clearedAt === 'string') {
    // reset switches the screen back to its raw mirror until the fresh view arrives.
    // Retire that mirror too so a failed refresh cannot reveal pre-clear messages.
    remoteSessionStore.invalidateSessionMessageWindow(historySessionId as string, env.src);
    historyView.reset();
  } else if (historyView?.getSnapshot().ready && (
    push.channel === 'local-db:messages:created'
    || push.channel === 'maker:status-changed'
    || (push.channel === 'maker:interaction-dismissed'
      && push.payload !== null
      && typeof push.payload === 'object'
      && ('decision' in push.payload
        || (push.payload as { reason?: unknown }).reason === 'question_withdrawn'))
  )) historyView.invalidate();
}

async function rebuildSessionSnapshot(
  client: PeerLinks,
  deviceId: string,
  sessionId: string,
  connectionEpoch: number,
  opts: DeviceLinkRehydrateSendOptions | undefined,
  isCurrent: () => boolean,
): Promise<void> {
  const record = recoveryDiagnostics.get(client)?.capture(deviceId, connectionEpoch);
  const measured = <T,>(phase: RecoveryPhase, read: Promise<T>, apply: (value: T) => boolean) =>
    settleMeasuredSnapshot(read, apply, (outcome, errorCode) => record?.(phase, outcome, undefined, errorCode));
  // 这四个并发请求是同一轮补齐:一次路由抖动可能让它们同时等满超时,但这只
  // 代表一个独立故障观测。共享显式 cohort,避免单轮 fan-out 直接凑满 3 次阈值。
  const sendOpts: SendInvokeOptions = {
    responsivenessCohort:
      opts?.responsivenessCohort ?? createDeviceSendCohort(deviceId),
  };
  const projectionEpochAtRequestStart =
    remoteSessionStore.captureInputProjectionAuthorityEpoch(sessionId);
  const messageDetailEnteredAtRequestStart =
    remoteSessionStore.hasSessionMessageDetailEntered(sessionId);
  const messageAuthorityAtRequestStart = messageDetailEnteredAtRequestStart
    ? remoteSessionStore.captureSessionMessageAuthority(sessionId)
    : null;
  const unenteredMessageAuthorityAtRequestStart = messageDetailEnteredAtRequestStart
    ? null
    : remoteSessionStore.captureUnenteredSessionMessageAuthority(sessionId);
  const snapshotScope = { deviceId, sessionId, connectionEpoch, subscriptionIdentity: opts?.subscriptionIdentity };
  const pendingSnapshotAtRequestStart = remoteSessionStore.getPendingInteractions(sessionId);
  // 四路快照独立拉取、独立落库:断连补齐窗口本就脆弱,一个子请求失败不应拖垮
  // 其余(旧实现共用一个 catch,任一失败三份快照全丢)。goal 覆盖断连窗口内
  // 丢失的 maker:goal:status-changed push;model-pref / turn-cost 无对应查询通道,
  // 暂不在补齐范围(需扩桌面端 invoke 白名单)。
  const applyHistory = (value: RemoteMessage[], moreBeyondWindow: boolean) => {
    if (!isCurrent()) return false;
    if (Array.isArray(value)) {
      // moreBeyondWindow:这一页上沿之外服务端还有历史(满 80 条,或被 device-link 裁过行)。为真时
      // store 不保留接不上已验证区间的缓存段 —— 断连期间漏收的 push 可能正落在两段之间,保留就在
      // 窗口里留下孤岛,而漏收的量不大时两侧时间差很小、时间阈值的空洞检测发现不了(#1222)。
      // readHistory 会先补读到接上为止,接上的旧段因此得以保留。
      const windowOptions = { moreBeyondWindow };
      if (messageAuthorityAtRequestStart) {
        return remoteSessionStore.setLatestMessageWindow(sessionId, value, {
          ...windowOptions,
          authority: messageAuthorityAtRequestStart,
        });
      } else if (
        unenteredMessageAuthorityAtRequestStart
        && remoteSessionStore.canCommitUnenteredSessionMessageWindow(
          unenteredMessageAuthorityAtRequestStart,
          deviceId,
        )
      ) {
        // 从未打开过的 regular 仍承担首页/全局消息镜像；但请求飞行期间只要发生过
        // enter / leave / forget / clear，生命周期 fence 就会失效，旧重连响应不得越过
        // 新生命周期。Store 同时校验 regular retention 与物理设备归属，避免旧设备响应
        // 写回新 shard。
        return remoteSessionStore.setLatestMessageWindow(sessionId, value, windowOptions);
      }
    }
    return false;
  };
  const applyPending = (value: PendingInteraction[]) => {
    if (!isCurrent()) return false;
    if (Array.isArray(value)) {
      remoteSessionStore.setPendingInteractions(sessionId, value, { finalizeStreaming: true, deviceId });
      return true;
    }
    return false;
  };
  const applyProjection = (value: InputProjection) => {
    if (!isCurrent()) return false;
    if (value) {
      return remoteSessionStore.setInputProjectionIfCurrent(
        sessionId,
        value,
        projectionEpochAtRequestStart,
      );
    }
    return false;
  };
  const applyGoal = (value: MobileGoalStatusPayload | null | undefined) => {
    if (!isCurrent()) return false;
    // undefined = 未拿到/未知(兼容形态的空返回),不能当作权威「无 goal」落库——
    // 那会把在世的 goal 卡清掉直到下一条 push;只有显式 null 才代表确认无 goal。
    if (value !== undefined) {
      remoteSessionStore.setGoalStatus(sessionId, value);
      return true;
    }
    return false;
  };
  const historyView = findRemoteHistoryView(deviceId, sessionId);
  const readRawHistory = () => runSessionMessagesSnapshotSingleFlight(
      snapshotScope,
      RECONNECT_MESSAGE_WINDOW_LIMIT,
      messageAuthorityAtRequestStart
        ? { kind: 'detail', generation: messageAuthorityAtRequestStart.generation }
        : {
          kind: 'unentered',
          generation: unenteredMessageAuthorityAtRequestStart?.generation ?? -1,
          resetEpoch: unenteredMessageAuthorityAtRequestStart?.resetEpoch ?? -1,
        },
      () => sendInvokeWithAccessHandling<RemoteMessage[]>(
        client,
        deviceId,
        'local-db:messages:list',
        [sessionId, { limit: RECONNECT_MESSAGE_WINDOW_LIMIT }],
        sendOpts,
      ),
    );
  const readHistory = async () => {
    if (historyView) {
      if (!historyView.isActive()) return false;
      await historyView.refresh(false, opts?.subscriptionIdentity != null);
      if (!isCurrent() || !historyView.isActive()
        || findRemoteHistoryView(deviceId, sessionId) !== historyView) return false;
      const snapshot = historyView.getSnapshot();
      if (!snapshot.error && snapshot.ready) return true;
      if (!isHistoryViewUnavailable(snapshot.error)) throw snapshot.error;
    }
    const latest = await readRawHistory();
    if (!Array.isArray(latest)) return applyHistory(latest, false);
    // 断线期间漏收超过一页时，最新一页接不上已验证区间；先往前补读，避免旧历史被整段丢弃。
    const page = await bridgeLatestMessagePage(
      { messages: latest, limit: RECONNECT_MESSAGE_WINDOW_LIMIT, reducedByPayloadTooLarge: false },
      {
        needsBridge: (rows, more) =>
          remoteSessionStore.latestMessageWindowNeedsBridge(sessionId, rows, more),
        readBefore: (before) => listMessagesWithPayloadRetry(
          (limit) => sendInvokeWithAccessHandling<RemoteMessage[]>(
            client,
            deviceId,
            'local-db:messages:list',
            [sessionId, { limit, before }],
            sendOpts,
          ),
        ),
        isCurrent,
      },
    );
    return applyHistory(page.messages, shouldKeepOlderMessagesAffordance(page));
  };
  const [history, pending, projection, goal] = await Promise.all([
    measured('history', readHistory(), (applied) => applied),
    measured('pending', runSessionPendingInteractionsSnapshotSingleFlight(
      snapshotScope,
      pendingSnapshotAtRequestStart,
      () => sendInvokeWithAccessHandling<PendingInteraction[]>(
        client,
        deviceId,
        'maker:get-pending-interactions',
        [sessionId],
        sendOpts,
      ),
    ), applyPending),
    measured('projection', runSessionProjectionSnapshotSingleFlight(
      snapshotScope,
      projectionEpochAtRequestStart,
      () => sendInvokeWithAccessHandling<InputProjection>(
        client,
        deviceId,
        'maker:input:get-projection',
        [sessionId],
        sendOpts,
      ),
    ), applyProjection),
    measured('goal', sendInvokeWithAccessHandling<MobileGoalStatusPayload | null | undefined>(
      client,
      deviceId,
      'maker:goal:get-status',
      [sessionId],
      sendOpts,
    ), applyGoal),
  ]);
  // 任一子快照瞬时失败 → 上抛让 rehydrate 计入重试;永久失败(老被控端无 goal
  // 通道的 CHANNEL_NOT_ALLOWED、权限撤销等)吞掉,重试没有意义。同批若已有
  // fulfilled 目标应答,兄弟 unavailable 只能算局部瞬态,不能升级为整机 verdict。
  const batchFailure = classifySnapshotBatchFailure([
    history,
    pending,
    projection,
    goal,
  ]);
  if (batchFailure.kind === 'partial-transient') {
    throw Object.assign(new Error('partial snapshot needs retry'), {
      code: 'INVOKE_TIMEOUT',
    });
  }
  if (batchFailure.kind === 'reject') throw batchFailure.error;
}

// 掉线/重连窗口里发起请求时,先有界等待连接就绪的上限。够一次健康重连握手完成
// (通常 <1s),又短到连不上时能快速失败、让上层 withTransientRemoteRetry 重试,
// 而不是把单次 client.invoke park 在退避 gap 里干等十几秒。
const CONNECT_READY_TIMEOUT_MS = 1_500;

function canUsePeerData(client: PeerLinks, deviceId: string): boolean {
  const connection = client.connectionFor(deviceId);
  return connection.getStatus() === 'online' || connection.hasOfflineDirectPath(deviceId);
}

// 发请求前确保连接就绪:online 直接放行;否则在自己的预算内共享既有退避与握手。
// 超时抛 NOT_CONNECTED(transient)交由上层重试，不提前建连或重置共享连接的退避。
function ensureOnlineForRequest(client: PeerLinks, deviceId?: string): Promise<void> {
  const connection = deviceId ? client.connectionFor(deviceId) : client;
  if (connection.getStatus() === 'online' || (deviceId && connection.hasOfflineDirectPath(deviceId))) return Promise.resolve();
  return connection.waitUntilOnline(CONNECT_READY_TIMEOUT_MS);
}

function sendOpenLinkWithAccessHandling(
  client: PeerLinks,
  deviceId: string,
  allowProbe = false,
  preSend?: () => void,
  pendingReplyRecovery = false,
): Promise<LinkAcceptPayload> {
  return withAccessRevokedHandling(deviceId, () => sendOpenLink(client, deviceId, allowProbe, preSend, pendingReplyRecovery));
}

async function sendOpenLink(
  client: PeerLinks,
  deviceId: string,
  allowProbe = false,
  preSend?: () => void,
  pendingReplyRecovery = false,
): Promise<LinkAcceptPayload> {
  preSend?.();
  // 熔断门禁放在连接等待之前:open 时快速失败,不消耗 1.5s 重连等待也不上管道。
  // Reply transport must not compete with the business request it is restoring.
  // The provider's preSend guard limits this exemption to current pending work.
  const slot = pendingReplyRecovery ? null : acquireDeviceSendSlot(deviceId, undefined, { allowProbe });
  try {
    await ensureOnlineForRequest(client, deviceId);
  } catch (err) {
    if (slot) settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  try {
    preSend?.();
    const accepted = await client.openLink(deviceId, {
      controllerName: mobileDeviceName(),
      protocolVersion: PROTOCOL_VERSION,
      appVersion: Constants.expoConfig?.version ?? '0.0.0',
      capabilities: controllerCapabilitiesFor(deviceId),
    });
    // link-accept 只证明链路层活着,不证明 invoke 路径健康(review P1):事故形态
    // 正是 link-open 在被控端 IPC/DB 路径之外应答正常、invoke 全部挂死——若凭
    // link-accept 关熔断,恢复流程会立刻放进订阅 + 快照 + 业务 invoke 突发,3 次
    // 超时后再 open,形成周期性风暴。这里按不定论处理:不关熔断也不计失败;
    // openLink 若是探测,单飞席位随之释放、退避窗口不动,紧随其后的 subscribe
    // (真实 invoke 通道)会立即接棒成为新探测,由它的回包决定开合。
    if (slot) settleDeviceSend(deviceId, slot, 'inconclusive');
    markRemoteResponseEvidence(deviceId);
    // 显式 openLink 成功 = 链路已重建:解除永久关闭后的重建抑制。
    liftRehydrateSuppressionOnExplicitOpen(rehydrateSuppressedDeviceIds, deviceId);
    return accepted;
  } catch (err) {
    // 超时仍计失败:link-open 都等不到回包说明被控端连链路层都没在应答。
    // 终态 relay 应答(REMOTE_DISABLED / DEVICE_OFFLINE / VERSION_MISMATCH)
    // 关熔断,把 UI 让给对应的可操作错误态(review P1:否则设备被永远探测)。
    if (slot) settleDeviceSend(deviceId, slot, classifyLinkOpenFailure(err));
    throw err;
  }
}

interface SendInvokeOptions {
  preSend?: () => void;
  /** See DeviceLinkContextValue.invoke opts.onRequestWritten. */
  onRequestWritten?: () => void;
  /** Wraps the transport call itself, so the caller knows whether a transport still holds this request (invokeSendEvidence). */
  viaTransport?: <R>(run: () => Promise<R>) => Promise<R>;
  background?: boolean;
  noResultCache?: boolean;
  /** 同一轮明确 fan-out 共享;普通独立请求省略。 */
  responsivenessCohort?: number;
  /** 仅主动的代表性 half-open 探测允许领取 probe 席位。 */
  allowProbe?: boolean;
}

function sendInvokeWithAccessHandling<T>(
  client: PeerLinks,
  deviceId: string,
  channel: string,
  args: unknown[],
  opts?: SendInvokeOptions,
): Promise<T> {
  return withAccessRevokedHandling(deviceId, () => sendInvoke<T>(client, deviceId, channel, args, opts));
}

async function sendInvoke<T>(
  client: PeerLinks,
  deviceId: string,
  channel: string,
  args: unknown[],
  opts?: SendInvokeOptions,
): Promise<T> {
  recordInvokeSent(channel);
  // 熔断门禁放在连接等待之前:open 时快速失败,不消耗 1.5s 重连等待也不上管道。
  // 同一轮显式 fan-out 复用 cohort;普通调用省略时每次 acquire 都是独立观测。
  const slot = acquireDeviceSendSlot(deviceId, opts?.responsivenessCohort, {
    allowProbe: opts?.allowProbe,
  });
  try {
    await ensureOnlineForRequest(client, deviceId);
    // 连接就绪后先检查一次:重连等待期间调用方状态可能已失效
    // (写被同字段新写取代),抛错即中止发送。
    opts?.preSend?.();
  } catch (err) {
    // 未真正发送(等待连接失败 / preSend 中止):对设备响应性不定论。
    settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  let result: InvokeResultPayload;
  let preSendFailed = false;
  try {
    // 长执行通道(desktop-cmd:run / worktree:create 等)按协议契约表放宽超时,
    // 与桌面控制端用法对齐,避免 mobile 收紧的默认 15s 误伤合法慢操作。
    const handOff = () => client.invoke(
      deviceId,
      { channel, args },
      // 长通道(media / 文件搜索 / schedule 就绪窗口等)按 invokeTimeouts 解析
      // 规则保留更长窗口,避免 mobile 收紧的默认 15s 误伤合法慢操作。
      resolveMobileInvokeTimeoutMs(channel, args),
      { background: opts?.background, noResultCache: opts?.noResultCache, onRequestWritten: opts?.onRequestWritten, preSend: () => {
        try {
          opts?.preSend?.();
        } catch (err) {
          preSendFailed = true;
          throw err;
        }
      } },
    );
    result = await (opts?.viaTransport ? opts.viaTransport(handOff) : handOff());
  } catch (err) {
    // A queued call rejected by its local guard is not a remote timeout.
    settleDeviceSend(deviceId, slot, preSendFailed ? 'inconclusive' : classifyDeviceSendFailure(err));
    throw err;
  }
  // 收到 invoke-result 帧即为目标设备真实回包(即使 ok:false 的业务错误)。但
  // dispatch 特判通道(media/voice)的成功不走 IPC/DB 路径,且持有探测席位时
  // 只有指定探测通道能关熔断(纯内存 IPC handler 的回包不算)——按通道 +
  // 席位分类收尾(review P1 多轮收敛,见 classifyDeviceSendSuccess)。
  settleDeviceSend(deviceId, slot, classifyDeviceSendSuccess(channel, slot.decision === 'probe'));
  if (isInvokeResultReachabilityEvidence(result)) {
    markRemoteResponseEvidence(deviceId);
  }
  return unwrapInvoke<T>(result, channel);
}

async function sendSubscribeWithAccessHandling(
  client: PeerLinks,
  deviceId: string,
  topics: readonly string[],
  shouldSend?: () => boolean,
): Promise<boolean> {
  if (!shouldSend) {
    await withAccessRevokedHandling(
      deviceId,
      () => sendSubscribe(client, deviceId, topics),
    );
    return true;
  }

  // 本地取消不能穿过 withAccessRevokedHandling 的成功路径:该 wrapper 会把任何
  // fulfilled operation 当作目标端可达证据并清掉 revoked。用不属于协议错误的
  // sentinel 退出 wrapper,只有实际 invoke 的结果才允许更新撤权状态。
  const notSent = Symbol('subscribe-not-sent');
  try {
    await withAccessRevokedHandling(deviceId, async () => {
      if (!await sendSubscribe(client, deviceId, topics, shouldSend)) throw notSent;
    });
    return true;
  } catch (err) {
    if (err === notSent) return false;
    throw err;
  }
}

async function sendSubscribe(
  client: PeerLinks,
  deviceId: string,
  topics: readonly string[],
  shouldSend?: () => boolean,
): Promise<boolean> {
  // subscribe 同样走隧道请求超时等待(默认 15s),一样计入并受熔断限制(见 sendInvoke 注释)。
  const slot = acquireDeviceSendSlot(deviceId);
  try {
    await ensureOnlineForRequest(client, deviceId);
  } catch (err) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  // ensureOnlineForRequest 最长等待 1.5s;期间 App 可能已退后台并开始释放
  // heavy topics。真正 invoke 前再检查一次,避免迟到 subscribe 覆盖 unsubscribe。
  if (shouldSend && !shouldSend()) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    return false;
  }
  let result: InvokeResultPayload;
  try {
    result = await client.invoke(deviceId, {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{
        topics,
        controllerName: mobileDeviceName(),
        capabilities: controllerCapabilitiesFor(deviceId),
      }],
    });
  } catch (err) {
    settleDeviceSend(deviceId, slot, classifyDeviceSendFailure(err));
    throw err;
  }
  // subscribe/unsubscribe 是控制帧,被控端 dispatch 在 runInvoke 之前特判应答
  // (review P1):IPC/DB 卡死时照常回包,成功不能作为熔断恢复证据——探测窗口
  // 到点时页面卸载恰好发的一条控制帧会抢占探测席位并误关熔断。与 openLink
  // 同语义:成功按不定论,超时仍计失败(连控制帧都不应答 = 彻底无响应)。
  settleDeviceSend(deviceId, slot, 'inconclusive');
  if (isInvokeResultReachabilityEvidence(result)) {
    markRemoteResponseEvidence(deviceId);
  }
  unwrapInvoke(result);
  return true;
}

async function sendUnsubscribe(
  client: PeerLinks,
  deviceId: string,
  topics: readonly string[],
  shouldSendTopic?: (topic: string) => boolean,
): Promise<void> {
  const slot = acquireDeviceSendSlot(deviceId);
  try {
    await ensureOnlineForRequest(client, deviceId);
  } catch (err) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  // Scope may be reacquired while ensureOnlineForRequest is waiting. Filter immediately
  // before client.invoke (there is no await between this check and enqueueing the frame),
  // so an older cleanup can never land after a newer subscribe and tear it down again.
  const toSend = shouldSendTopic ? topics.filter(shouldSendTopic) : topics;
  if (toSend.length === 0) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    return;
  }
  let result: InvokeResultPayload;
  try {
    result = await client.invoke(deviceId, {
      channel: DL_UNSUBSCRIBE_CHANNEL,
      args: [{ topics: toSend }],
    });
  } catch (err) {
    settleDeviceSend(deviceId, slot, classifyDeviceSendFailure(err));
    throw err;
  }
  // 控制帧成功按不定论,不作熔断恢复证据(同 sendSubscribe,review P1)。
  settleDeviceSend(deviceId, slot, 'inconclusive');
  if (isInvokeResultReachabilityEvidence(result)) {
    markRemoteResponseEvidence(deviceId);
  }
  unwrapInvoke(result);
}

function unwrapInvoke<T = unknown>(result: InvokeResultPayload, channel?: string): T {
  if (result.ok) return decodeModelSpeedPayload(channel, result.result) as T;
  if (result.error.code === 'IPC_ERROR') throw new Error(result.error.message);
  throw new DeviceLinkError(result.error.code, result.error.message);
}

function requireClient(client: PeerLinks | null): PeerLinks {
  if (!client) throw new DeviceLinkError('NOT_CONNECTED', 'device-link client is not ready');
  return client;
}

function markOfflineDeviceMirrors(deviceIds: readonly string[]): void {
  // 普通离线只清依赖在线连接的 live 投影,保留 session/messages。这样用户切回
  // 刚看过的会话时先看到 last-known 内容,恢复后 marker 失效会触发后台窗口对账。
  // 批量入口:同一波离线两个 store 各 notify 一次,而不是每台各 notify 一轮——
  // 逐台通知时设备数超过 React 嵌套更新上限即致命退出(2026-09-10)。
  remoteSessionStore.markDevicesOffline(deviceIds);
  for (const deviceId of deviceIds) {
    invalidateScheduleIndexForDevice(deviceId);
    markDeviceProvidersStale(deviceId);
    evictProviderShareCatalogs(deviceId);
    evictDeviceModelMeta(deviceId);
    markAgentCapabilitiesStaleForDevice(deviceId);
    evictComposerPaletteCacheForDevice(deviceId);
    resetComposerPluginConnection(deviceId);
    markPluginResultCardCacheStaleForDevice(deviceId);
  }
  remoteScheduleEventStore.invalidateDeviceMirrors(deviceIds);
}

function wipeUnavailableDeviceMirror(deviceId: string): void {
  evictTaskTagCatalog(deviceId);
  resetRemoteProjectOrderPushFence(deviceId);
  removeRemoteProjectAliases(deviceId);
  invalidateScheduleIndexForDevice(deviceId);
  remoteSessionStore.removeDevice(deviceId);
  remoteScheduleEventStore.clearDevice(deviceId);
  remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
  // Drop the cached provider catalog so a returning/re-granted device re-fetches it
  // instead of serving a list frozen from a previous connection.
  evictDeviceProviders(deviceId);
  evictProviderShareCatalogs(deviceId);
  evictDeviceModelMeta(deviceId);
  // 能力表与供应商目录同时机驱逐:桌面端重连 / 升级 / 重新授权后必须重取,
  // 否则模型 / 权限 / plan 支持度会先按旧能力渲染并接受点击。
  evictAgentCapabilitiesForDevice(deviceId);
  evictComposerPaletteCacheForDevice(deviceId);
  evictComposerPluginCacheForDevice(deviceId);
  evictPluginResultCardCacheForDevice(deviceId);
}

const basePresenceWipeTimerDeps = {
  now: Date.now,
  setTimer: (callback: () => void, delayMs: number) =>
    setTimeout(callback, delayMs),
  clearTimer: clearTimeout,
};

function scheduleUnavailableDeviceMirrorWipe(
  timers: Map<string, PresenceWipeTimerEntry>,
  availabilityByDevice: ReadonlyMap<string, boolean>,
  deviceId: string,
  deps: typeof basePresenceWipeTimerDeps & { wipe(deviceId: string): void },
): void {
  schedulePresenceWipeTimer(
    timers,
    availabilityByDevice,
    deviceId,
    PRESENCE_OFFLINE_WIPE_GRACE_MS,
    deps,
  );
}

function isDeviceLinkTopic(topic: string): boolean {
  return topic === 'sessions' || topic.startsWith('session:') || isBotGroupViewTopic(topic);
}

function mobileDeviceName(): string {
  return buildMobileDeviceName({
    constantsDeviceName: Constants.deviceName,
    platform: Platform.OS,
  });
}

type MobileDeviceLinkLogLevel = 'debug' | 'info' | 'warn' | 'error';

const mobileDeviceLinkLogger = {
  debug: (...args: unknown[]) => logMobileDeviceLink('debug', args),
  info: (...args: unknown[]) => logMobileDeviceLink('info', args),
  warn: (...args: unknown[]) => logMobileDeviceLink('warn', args),
  error: (...args: unknown[]) => logMobileDeviceLink('error', args),
};

function logMobileDeviceLink(level: MobileDeviceLinkLogLevel, args: unknown[]): void {
  mobileDebugLog(level, 'device-link', ...args);
  // Diagnostics go through mobileDebugLog above. In release builds console output only feeds
  // the system log: formatting every reconnect/subscription line there costs JS time on resume.
  if (!__DEV__ && level !== 'error') return;
  if (level === 'error') {
    console.error('[device-link]', ...args);
    return;
  }
  if (level === 'warn') {
    console.warn('[device-link]', ...args);
    return;
  }
  if (level === 'info') {
    console.info('[device-link]', ...args);
    return;
  }
  console.debug('[device-link]', ...args);
}

export function useDeviceLink(deviceId?: string): DeviceLinkContextValue {
  const ctx = useContext(DeviceLinkContext);
  if (!ctx) throw new Error('useDeviceLink must be used inside DeviceLinkProvider');
  return useMemo(() => deviceId && ctx.getConnectionState
    ? { ...ctx, ...ctx.getConnectionState(deviceId) } : ctx, [ctx, deviceId]);
}
