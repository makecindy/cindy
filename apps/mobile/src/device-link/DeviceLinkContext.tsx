import { MCP_APPS_INVOKE } from '@cindy/maker-shared/mcp-apps';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';
import Constants from 'expo-constants';
import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from './deviceLinkActions';
import {
  createDeviceLinkStateStore,
  DeviceLinkStateStoreContext,
  type DeviceLinkStateStore,
} from './deviceLinkStateStore';
import { DirectLinkTransport } from './DirectLinkTransport';
import { tryMobilePeerInvoke, resetMobilePeer } from './peerFileRegistry';
import { isHistoryViewUnavailable, type HistoryWorkPatch } from '@cindy/maker-shared/message-window';
import { buildRemoteHistoryFreshnessKey, findRemoteHistoryView } from '@/session/remoteHistoryView';
import {
  invalidateControlledPluginEnginesCache,
  invalidatePluginEnginesCache,
  resetControlledPluginEnginesBackoff,
  setMobileAppForegroundForPluginEngines,
} from '@/session/pluginEngines';
import {
  BACKGROUND_SHORT_KEEPALIVE_MS,
  BACKGROUND_STOP_GRACE_MS,
  createBackgroundConnection,
} from './backgroundConnection';
import {
  beginExpiringBackgroundWork,
  supportsExpiringBackgroundWork,
} from '@/notifications/backgroundWork';
import { sessionOpenFor } from '@/debug/sessionOpen';
import { invokeSendEvidence } from './invokeSendEvidence';
import { GOAL_STATUS_CHANNEL, observeGoalStatusOffer, observeGoalStatusPresence, readGoalStatus } from './goalStatus';
import { HistorySessionOffers, invokeWithHistoryViewCapability } from './historyViewCapability';
import { createRecoveryDiagnostics, settleMeasuredSnapshot, type RecoveryPhase } from './recoveryDiagnostics';
import { classifySyncErrorCode } from '@/debug/syncErrorCode';
import { recordSyncFailureDiagnostic } from '@/debug/structuredDiagnosticEvents';
import { observedHostModelGroupDeviceIds } from '@/session/hostModelGroups';
import { isPeerAppNotRunningError } from '@cindy/maker-shared/device-link-contract';
import { notifySessionsSubscriptionOutcome } from '@/device-link/sessionsSubscriptionOutcome';
import { confirmTrackedSubscription, releaseTrackedSubscription, SubscriptionAcknowledgements } from './subscriptionAcknowledgements';
import { SubscriptionWaits, type SubscriptionRound, type SubscriptionWait } from './subscriptionWait';
import { isPeerNotReachedError, isPeerOfflineUnconfirmedError, TASK_ACTIVITY_CAPABILITY, TASK_ACTIVITY_SNAPSHOT } from '@cindy/device-link';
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
  SHARED_TASK_EXTENDED_GUESTS_CAPABILITY,
  DeviceLinkError,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1,
  PLUGIN_PUBLISH_CONFIRM_CAPABILITY,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  MOBILE_BOUND_BYOK_PICKER_CAPABILITY,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  DL_SUBSCRIBE_CHANNEL,
  DL_UNSUBSCRIBE_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  FILE_BROWSER_EVENT_CHANNEL,
  isBestEffortTeardownInvoke,
  isLatestHistoryRead,
  isMakerSessionListRead,
  PLUGIN_COLLECTION,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PROTOCOL_VERSION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  SESSION_SYNC_CHANNEL,
  parseComposerDraftChangedEvent,
  parseRemoteResourceChangedPayload,
  parseRemoteVoiceCallPushPayload,
  parseRemoteTerminalPushPayload,
  type ComposerDraftChangedEvent,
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
  normalizeAgentNetReportedName,
  readWolPeerLinkIdentity,
  type WolPeerLinkIdentity,
} from '@cindy/device-link';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { parsePrRefsChangedPayload, parsePushedPrStatusResult } from '@cindy/maker-shared';
import {
  acceptMobilePrPushOwnerStamp,
  applyHomeSessionPrStatus,
  notifyHomeSessionPrInvalidation,
  resetMobilePrPushOwnerFence,
} from '@/session/homeSessionPrStore';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_ALIASES_CHANGED_CHANNEL,
  PROJECT_IMPORTS_CHANGED_CHANNEL,
} from '@cindy/maker-shared/project-alias-sync';
import {
  applyMobileProjectImportsSnapshot,
  removeMobileDeviceProjectImports,
} from '@/session/projectImportStore';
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
import { mobileVoiceCallStore } from '@/voice-call/mobileVoiceCallStore';
import { useSelfHostedRelayRouteGeneration } from './selfHostedRelay';
import { getMobileAgentNetPreferences, useMobileAgentNetPreferences, waitForMobileAgentNetPreferences,
  mobileAgentNetAllowsLegacy, mobileAgentNetRequiresEncryption } from './agentNetPreferences';
import { isMobileAgentNetActive, openMobileAgentNetSocket, mobileAgentNetShouldUseLegacyPeer,
  mobileAgentNetShouldProbeLegacyPeer, mobileAgentNetPrefersPrimary, verifyMobileAgentNetTransportProof,
  connectMobileAgentNetSessionPeer, mobileAgentNetPeerConnectedAt, mobileAgentNetPeerRoute, mobileAgentNetPeerState, mobileAgentNetRelayStalled, mobileAgentNetDirectStalled,
  mobileAgentNetSession, notifyMobileAgentNetNetworkChanged, resetMobileAgentNetAfterSuspend, useMobileAgentNetSessions,
  clearMobileAgentNetIdentityRefusal, isMobileAgentNetDirectoryPending, isMobileAgentNetPeerSlow, subscribeMobileAgentNetDirectory,
  subscribeMobileAgentNetFailedDial } from './agentNetRuntime';
import { AgentNetSessionLinks, agentNetSessionLane, isIpv4Literal, isUsableIpv6Candidate, isDeviceLinkDrainedForHandoff, outboundOnSession, routeSessionPeers, type PeerLinks } from '@cindy/agent-net/portable';
import { installPeerStreamTransport } from './peerFileRegistry';
import { mobileAgentNetTransportProof } from './agentNetMode';
import { joinMobileAgentNetByDefault } from './agentNetDefaultJoin';
import { ensureMobileAgentNetIdentity, hasStoredMobileOfficialAgentNetIdentity,
  loadExistingMobileAgentNetModeIdentity } from './agentNetIdentity';
import { resetMobileAgentNetMediaRoutes } from './agentNetMediaRouteStore';
import { MobileAgentNetEngine } from './agentNetNative';
import { diagnosticNetworkType } from './diagnosticNetworkType';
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
  clearDeviceDirectoryCache,
  putCachedDeviceDirectory,
} from '@/device-link/deviceDirectoryCache';
import {
  clearAllDeviceProviders,
  clearRemoteProviderAutoRefreshUnsupported,
  evictDeviceProviders,
  getCachedDeviceProviders,
  markDeviceProvidersStale,
  mobileProviderPickerListArgs,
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
import { notifyPeerDeliveryRecovery } from './peerDeliveryRecovery';
import { noteSharedTaskHostSessionReady } from './sharedTaskHostSession';
import { resolveMobileInvokeTimeoutMs } from '@/device-link/invokeTimeouts';
import {
  clearRemoteHistoryPrefetchDeviceCapability,
  clearRemoteHistoryPrefetchNegativeCache,
} from '@/session/remoteHistoryPrefetch';
import {
  assertMobilePrReadAllowed,
  forgetMobilePrReadSupportForDevice,
  observeMobilePrReadLinkAccept,
  observeMobilePrReadPresence,
  resetMobilePrReadSupportCache,
  runMobilePrReadWithSupportCache,
  trackedMobilePrReadSupportDeviceIds,
} from '@/device-link/remotePrReadSupport';
import {
  classifySnapshotBatchFailure,
  rehydrateDeviceLinkPeer,
  type DeviceLinkRehydrateSendOptions,
} from '@/device-link/rehydrate';
import {
  PeerRecoveryOpenIntentRegistry,
  PeerRecoveryScheduler,
  type PeerRecoveryResult,
  type PeerRecoveryRound,
} from '@/device-link/peerRecoveryScheduler';
import {
  clearSessionScheduleIndexCache,
  invalidateOfflineScheduleIndexFailureFor,
  invalidateScheduleIndexForDevice,
  invalidateScheduleIndexesAfterLinkRecovery,
} from '@/session/scheduleIndex';
import { isRetryableDeviceDirectoryError } from '@/device-link/deviceDirectoryRetry';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { noteAccountRequestFailure, noteDeviceRequestFailure, withDeviceRequestFailure } from '@/device-link/remoteAccessTargets';
import { endRemoteAccess } from '@cindy/maker-shared/remote-access-scope';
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
  type SubscriptionOptions,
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
import { recoverQueueEditUnlocks } from '@/session/remoteQueueEditLock';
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
  createDeviceUnresponsiveError,
  DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
  expediteDeviceResponsivenessProbe,
  isDeviceProbeDue,
  noteAppLifecycleState,
  noteLocalLifecycleInterruption,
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
  keepPendingOpenOnInitialPresence,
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
import { meterDeviceLinkInvokes, recordDeviceLinkPush } from '@/debug/deviceLinkTraffic';
import { decodeDeflateRawBase64TextBounded, decodeGzipBase64TextBounded } from '@/utils/gzipBase64';
import { gunzipBase64OffThread } from '@/utils/gunzipOffThread';
import { isFocusedRecoveryDevice, isFocusedRecoverySession, isRecoveringTaskScreen, recoveryFocusToken, subscribeRecoveryFocus } from './foregroundRecovery';
import { createLowPriorityReadGate, isLowPriorityRead, type LatestReadHandle, type LowPriorityReadGate } from './lowPriorityReadGate';
import { createReadInvokeDeduplicator, isDeduplicatedReadInvoke, type ReadInvokeDeduplicator } from './readInvokeDeduplicator';
import { invokeMetricLabel, jankMetricsEnabled, recordInvokeSent, recordInvokeTransfer, recordPresenceUpdate, recordPushHandled } from '@/debug/jankMetrics';
import { timedStallWork } from '@/debug/stallWork';
import { localNetworkStore, type NetworkState } from '@/device-link/localNetworkStatus';
import { ensureOnlineForRequest } from '@/device-link/connectReady';

function isListedOnline(deviceId: string): boolean {
  return !isScopedPeer(deviceId) && !isMobileAgentNetDirectoryPending() && mobileAgentNetPeerState(deviceId) === 'online';
}

const UNKNOWN_IP_CHECK_MIN_INTERVAL_MS = 1_000;
const IPV6_ULA_RE = /^f[cd][0-9a-f]{2}:/i;
const BENCHMARK_VPN_IPV4_RE = /^198\.1[89]\./;

function normalizeIpv6Prefix64(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (lower.includes('.')) return null;
  const halves = lower.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.slice(0, 4).map((group) => group.padStart(4, '0')).join(':');
}

export function normalizeLocalIpSignature(raw: readonly string[] | null | undefined): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const primaryIpv4 = new Set<string>();
  const benchmarkIpv4 = new Set<string>();
  const ipv6Prefixes = new Set<string>();
  for (const item of raw) {
    const ip = typeof item === 'string' ? item.trim().split('%')[0] : '';
    if (!ip) continue;
    if (isIpv4Literal(ip)) {
      if (ip === '0.0.0.0' || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      if (BENCHMARK_VPN_IPV4_RE.test(ip)) benchmarkIpv4.add(ip);
      else primaryIpv4.add(ip);
    } else if (ip.includes(':') && isUsableIpv6Candidate(ip) && !IPV6_ULA_RE.test(ip)) {
      const prefix = normalizeIpv6Prefix64(ip);
      if (prefix) ipv6Prefixes.add(prefix);
    }
  }
  if (primaryIpv4.size > 0) return [...primaryIpv4].sort().join(',');
  if (ipv6Prefixes.size > 0) return [...ipv6Prefixes].sort().join(',');
  return benchmarkIpv4.size > 0 ? [...benchmarkIpv4].sort().join(',') : null;
}

export function isLocalIpRouteReplaced(previousSignature: string, nextSignature: string): boolean {
  if (previousSignature === nextSignature) return false;
  const prevAll = previousSignature.split(',').filter(Boolean);
  const nextAll = nextSignature.split(',').filter(Boolean);
  const prevPrimary = prevAll.filter((ip) => !BENCHMARK_VPN_IPV4_RE.test(ip));
  const nextPrimary = nextAll.filter((ip) => !BENCHMARK_VPN_IPV4_RE.test(ip));
  const prevSet = prevPrimary.length > 0 || nextPrimary.length > 0 ? prevPrimary : prevAll;
  const nextSet = new Set(prevPrimary.length > 0 || nextPrimary.length > 0 ? nextPrimary : nextAll);
  return !prevSet.some((ip) => nextSet.has(ip));
}

export interface DeviceLinkConnectionState {
  status: DeviceLinkStatus;
  signalingStatus?: DeviceLinkStatus;
  usingRetainedDirect?: boolean;
  connectionEpoch: number;
  connectionIssue: DeviceLinkConnectionIssue | null;
}

export interface DeviceLinkInvokeOptions {
  cancelWhileQueued?: AbortSignal;
  playbackDemand?: () => boolean;
  preSend?: () => void;
  noResultCache?: boolean;
  background?: boolean;
  legacyHistoryConfirmation?: true;
  onRequestWritten?: () => void;
  requireConnected?: boolean;
  onNotSent?: () => void;
  requestTimeoutMs?: number;
}

export interface MobileViewPackageLink {
  assertCurrent(): void;
  invoke(sessionId: string | null, operation: Record<string, unknown>, timeoutMs: number, signal: AbortSignal): Promise<unknown>;
  dispose(): void;
}

export interface DeviceLinkContextValue {
  status: DeviceLinkStatus;
  signalingStatus?: DeviceLinkStatus;
  usingRetainedDirect?: boolean;
  sharedTaskConnection?: DeviceLinkConnectionState;
  getConnectionState?(deviceId: string): DeviceLinkConnectionState;
  getDeviceConnections: ReadDeviceConnections;
  getConnectionEpoch?(deviceId: string): number;
  getPeerLinkIdentity?(deviceId: string): WolPeerLinkIdentity | null;
  sharedTaskAvailable?: boolean;
  recoveringDeviceIds: ReadonlySet<string>;
  connectionIssue: DeviceLinkConnectionIssue | null;
  presenceVersion: number;
  availabilityVersion?: number;
  connectionEpoch: number;
  rosterVersion: number;
  providerShareCatalogVersions?: Readonly<Record<string, number>>;
  getSubscriptionIdentity?(deviceId: string, topics: readonly Topic[]): number | null;
  trackSubscriptionWait?(deviceId: string, topics: readonly Topic[]): () => SubscriptionWait | null;
  lastPresenceSnapshot: PresenceSnapshot | null;
  lastPresenceBatch?: readonly PresenceSnapshot[];
  getPresenceAvailability(deviceId: string): boolean | null;
  isDeviceConnectionSlow?(deviceId: string): boolean;
  getPresenceSnapshots?(): readonly PresenceSnapshot[];
  getDevicePresenceEpoch?(deviceId: string): number;
  readDeviceList(options?: { fresh?: boolean; waitForRefresh?: true }): Promise<{ devices: DeviceView[]; stale?: boolean; partial?: boolean;
    accountDirectory?: true;
    encryptedOnly?: true;
    displayBudget?: { remainingMs: number } }>;
  watchHistorySession?(deviceId: string, sessionId: string, ready: () => void): () => void;
  beginTaskSync?(deviceId: string, sessionId: string): LatestReadHandle | undefined;
  openLink(deviceId: string): Promise<LinkAcceptPayload>;
  reopenLink(deviceId: string): Promise<LinkAcceptPayload>;
  recoverWaitingPeer(deviceId: string): Promise<boolean>;
  closeLink(deviceId: string): void;
  getUserCloseEpoch?(deviceId: string): number;
  onUserClose?(deviceId: string, listener: () => void): () => void;
  prepareViewPackageLink?(deviceId: string, preSend: () => void, onClose: () => void): Promise<MobileViewPackageLink | undefined>;
  beginBackgroundTransition?(): () => void;
  holdBackgroundConnection?(): () => void;
  invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args?: unknown[],
    opts?: DeviceLinkInvokeOptions,
  ): Promise<T>;
  subscribe(owner: string, deviceId: string, topics: string[], options?: SubscriptionOptions): Promise<void>;
  unsubscribe(owner: string, deviceId: string, topics: string[]): Promise<void>;
  onAgentsChanged: (listener: (deviceId: string) => void) => () => void;
  onRemoteResourceChanged: (
    listener: (deviceId: string, payload: RemoteResourceChangedPayload) => void,
  ) => () => void;
}

export const DeviceLinkContext = createContext<DeviceLinkContextValue | null>(null);
const recoveryDiagnostics = new WeakMap<PeerLinks, ReturnType<typeof createRecoveryDiagnostics>>();
const lowPriorityReadGates = new WeakMap<PeerLinks, LowPriorityReadGate>();
function lowPriorityReadGateFor(client: PeerLinks): LowPriorityReadGate {
  let gate = lowPriorityReadGates.get(client);
  if (!gate) {
    gate = createLowPriorityReadGate(undefined, undefined, Date.now, summary => {
      mobileDebugLog('debug', 'recovery', 'background read protection ended', {
        ...summary, appVersion: mobileRuntimeIdentity().version,
      });
    });
    lowPriorityReadGates.set(client, gate);
  }
  return gate;
}
const readInvokeDeduplicators = new WeakMap<PeerLinks, ReadInvokeDeduplicator>();
function readInvokeDeduplicatorFor(client: PeerLinks): ReadInvokeDeduplicator {
  let dedup = readInvokeDeduplicators.get(client);
  if (!dedup) {
    dedup = createReadInvokeDeduplicator();
    readInvokeDeduplicators.set(client, dedup);
  }
  return dedup;
}

const CONTROLLER_CAPABILITIES = [
  ...(Platform.OS === 'ios' ? [TASK_ACTIVITY_CAPABILITY] : []),
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  SHARED_TASK_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  CONTROLLER_CAPABILITY_TOOL_RESULT_EVENT_TEXT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_TOOL_USE_EVENT_INPUT_OPTIONAL_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
];
const SAME_ACCOUNT_CONTROLLER_CAPABILITIES = [
  MOBILE_BOUND_BYOK_PICKER_CAPABILITY,
  CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1,
  PLUGIN_PUBLISH_CONFIRM_CAPABILITY,
  ...CONTROLLER_CAPABILITIES, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
];
const controllerCapabilitiesFor = (deviceId: string) =>
  isScopedPeer(deviceId) ? CONTROLLER_CAPABILITIES : SAME_ACCOUNT_CONTROLLER_CAPABILITIES;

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
const remoteProjectImportsChangedListeners = new Set<(deviceId: string, payload: unknown) => void>();
export function subscribeRemoteProjectImportsChanged(
  listener: (deviceId: string, payload: unknown) => void,
): () => void {
  remoteProjectImportsChangedListeners.add(listener);
  return () => { remoteProjectImportsChangedListeners.delete(listener); };
}
export function subscribeRemoteFavoritesChanged(listener: (deviceId: string) => void): () => void {
  remoteFavoritesChangedListeners.add(listener);
  return () => { remoteFavoritesChangedListeners.delete(listener); };
}
const remoteComposerDraftChangedListeners = new Set<
  (deviceId: string, event: ComposerDraftChangedEvent) => void
>();
export function subscribeRemoteComposerDraftChanged(
  listener: (deviceId: string, event: ComposerDraftChangedEvent) => void,
): () => void {
  remoteComposerDraftChangedListeners.add(listener);
  return () => { remoteComposerDraftChangedListeners.delete(listener); };
}
const remoteOrcaWorkerChangedListeners = new Set<(deviceId: string, leadSessionId: string) => void>();
export function subscribeRemoteOrcaWorkerChanged(
  listener: (deviceId: string, leadSessionId: string) => void,
): () => void {
  remoteOrcaWorkerChangedListeners.add(listener);
  return () => { remoteOrcaWorkerChangedListeners.delete(listener); };
}
const remoteTurnChangesUpdatedListeners = new Set<(deviceId: string, payload: unknown) => void>();
export function subscribeRemoteTurnChangesUpdated(listener: (deviceId: string, payload: unknown) => void): () => void {
  remoteTurnChangesUpdatedListeners.add(listener);
  return () => { remoteTurnChangesUpdatedListeners.delete(listener); };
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

const BACKGROUND_FINAL_UNSUBSCRIBE_WAIT_MS = 1_000;
const BACKGROUND_SUSPEND_SUSPECT_MS = 18_000;

const PRESENCE_OFFLINE_WIPE_GRACE_MS = 5_000;

const RECONNECT_MIN_WIPE_GRACE_MS = 3_000;
const RECONNECT_MESSAGE_WINDOW_LIMIT = 80;
let nextDeviceLinkConnectionEpoch = 0;

const SESSION_TOPIC_PREFIX = 'session:';

function noteSessionLiveStreamsInterrupted(topics: readonly string[]): void {
  for (const topic of topics) {
    if (!topic.startsWith(SESSION_TOPIC_PREFIX)) continue;
    const sessionId = topic.slice(SESSION_TOPIC_PREFIX.length);
    if (sessionId) remoteSessionStore.noteLiveStreamInterrupted(sessionId);
  }
}

function noteSessionLiveStreamsAcked(topics: readonly string[]): void {
  for (const topic of topics) {
    if (!topic.startsWith(SESSION_TOPIC_PREFIX)) continue;
    const sessionId = topic.slice(SESSION_TOPIC_PREFIX.length);
    if (sessionId) remoteSessionStore.noteLiveStreamAcked(sessionId);
  }
}

const NEEDS_FOREGROUND_OR_HOLD = -1;

export function DeviceLinkProvider({ children }: { children: ReactNode }) {
  if (MOBILE_VISUAL_MOCK_ENABLED) {
    return <VisualMockDeviceLinkProvider>{children}</VisualMockDeviceLinkProvider>;
  }

  const auth = useAuth();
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
  const currentDataOwnerIdRef = useRef<string | null>(auth.isAuthenticated ? auth.user?.id ?? null : null);
  currentDataOwnerIdRef.current = auth.isAuthenticated ? auth.user?.id ?? null : null;
  const currentAccountGenerationRef = useRef<number>(auth.accountGeneration);
  currentAccountGenerationRef.current = auth.accountGeneration;
  useLayoutEffect(() => {
    setRemoteProjectAliasesAccount(auth.isAuthenticated ? auth.user?.id ?? null : null, auth.accountGeneration);
    resetMobilePrPushOwnerFence();
  }, [auth.accountGeneration, auth.isAuthenticated, auth.user?.id]);
  const clientRef = useRef<PeerLinks | null>(null);
  const routedRef = useRef<RoutedDeviceLinkClient | null>(null);
  const sessionLinksRef = useRef<AgentNetSessionLinks | null>(null);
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
  const [subscriptionWaits] = useState(() => new SubscriptionWaits());
  const forcedPeerRecoveryIntentRef = useRef(new PeerRecoveryOpenIntentRegistry());
  const deferredAliasReadsRef = useRef(new Set<string>());
  const runPeerRecoveryRef = useRef<(deviceId: string, round: PeerRecoveryRound) => Promise<PeerRecoveryResult>>(
    async () => ({ retry: false }),
  );
  const peerRecoverySchedulerRef = useRef<PeerRecoveryScheduler | null>(null);
  if (!peerRecoverySchedulerRef.current) {
    peerRecoverySchedulerRef.current = new PeerRecoveryScheduler(
      (deviceId, round) => runPeerRecoveryRef.current(deviceId, round),
      {
        leadAfterCancel: true,
        isPriorityPeer: id => getEffectiveAppState() === 'active' && isFocusedRecoveryDevice(id),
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
  const historyOffers = useRef(new HistorySessionOffers());
  const openLinkInFlightRef = useRef(
    new Map<string, PresenceTrackedRequest<LinkAcceptPayload>>(),
  );
  const userCloseEpochsRef = useRef(new Map<string, number>());
  const peerCloseEpochsRef = useRef(new Map<string, number>());
  const refreshedOpenLinksRef = useRef(new WeakMap<object, object>());
  const presendRecoveryWaitersRef = useRef(new Map<string, Set<() => boolean>>());
  const explicitOpenLinksRef = useRef(new WeakMap<object, number>());
  const presenceAvailableByDeviceRef = useRef(new Map<string, boolean>());
  const latestPresenceByDeviceRef = useRef(new Map<string, PresenceSnapshot>());
  const rosterConsumerRef = useRef<(() => (devices: DeviceView[]) => void) | null>(null);
  const rosterRequestRef = useRef<{ client: PeerLinks | null; epoch: number; route: number;
    promise: ReturnType<DeviceLinkContextValue['readDeviceList']> } | null>(null);
  const rosterRefreshScopeRef = useRef<{ epoch: number; presenceEpoch: number } | null>(null);
  const rosterRequestGenerationRef = useRef(0);
  const rosterGenerationRef = useRef(0);
  const rosterDeniedRef = useRef(false);
  const presenceAvailabilityEpochsRef = useRef(createPresenceAvailabilityEpochs());
  const deviceAvailabilityEpochsRef = useRef(createPresenceAvailabilityEpochs());
  const presencePendingRecoveryDeviceIdsRef = useRef(new Set<string>());
  const presenceUnavailableVerdictsRef = useRef(
    new Map<string, PresenceUnavailableVerdict>(),
  );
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
  const unconfirmedOfflineRef = useRef(new Map<string, PresenceSnapshot>());
  const unavailablePeerCode = useCallback((deviceId: string) => {
    if (presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled') return 'REMOTE_DISABLED';
    return isPeerReconnecting(deviceId) ? 'NOT_CONNECTED' : 'DEVICE_OFFLINE';
  }, [isPeerReconnecting]);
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
      const unconfirmed = unconfirmedOfflineRef.current.get(deviceId);
      if (available !== false || !unconfirmed || isPeerReconnecting(deviceId)) continue;
      unconfirmedOfflineRef.current.delete(deviceId);
      latestPresenceByDeviceRef.current.set(deviceId, unconfirmed);
      queuePresencePublish({ bumpAvailability: true, snapshot: unconfirmed });
    }
    if (changed) bumpAvailabilityVersion();
    peerReconnectWaits.notify();
  }), [bumpAvailabilityVersion, isPeerReconnecting, peerReconnectWaits, queuePresencePublish, syncReconnectingPeer]);
  useEffect(() => subscribeMobileAgentNetFailedDial((deviceId) => {
    if (!isScopedPeer(deviceId)) presencePendingRecoveryDeviceIdsRef.current.add(deviceId);
  }), []);
  const noteSharedTaskPeerOffline = useCallback((client: PeerLinks, deviceId: string, err: unknown) => {
    if (clientRef.current !== client || !isSharedTaskPeer(deviceId)) return;
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'NOT_CONNECTED' && getEffectiveAppState() === 'active'
      && (isPeerNotReachedError(err) || client.connectionFor(deviceId).getStatus() === 'connecting')
      && sharedTaskOfflinePeersRef.current.delete(deviceId)) bumpAvailabilityVersion();
    if (code !== 'DEVICE_OFFLINE' && !isPeerOfflineUnconfirmedError(err)) return;
    if (!sharedTaskOfflinePeersRef.current.has(deviceId)) {
      sharedTaskOfflinePeersRef.current.add(deviceId);
      bumpAvailabilityVersion();
    }
  }, [bumpAvailabilityVersion]);
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [readRecoveryForegroundVersion, setReadRecoveryForegroundVersion] = useState(0);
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
  const [rosterContinuity] = useState(() => new MetadataContinuityReader({ retryable: isRetryableDeviceDirectoryError, onDenied: () => {
    rosterGenerationRef.current += 1;
    rosterRequestGenerationRef.current += 1;
    rosterRequestRef.current = null;
    if (!rosterDeniedRef.current) {
      rosterDeniedRef.current = true;
      setRosterVersion((version) => version + 1);
    }
  } }));

  const readDeviceList = useCallback<DeviceLinkContextValue['readDeviceList']>((options = {}) => {
    const client = clientRef.current;
    const epoch = connectionEpochRef.current;
    const route = getSelfHostedRelayRouteGeneration();
    const officialRelay = getActiveSelfHostedRelay() === null;
    const pending = rosterRequestRef.current;
    if (!options.fresh && pending?.client === client && pending.epoch === epoch && pending.route === route) return pending.promise;
    const generation = ++rosterRequestGenerationRef.current;
    const presenceEpochAtStart = presenceAvailabilityEpochsRef.current.next;
    const previous = rosterRefreshScopeRef.current;
    const joinPending = options.waitForRefresh === true && !options.fresh
      && previous?.epoch === epoch && previous.presenceEpoch === presenceEpochAtStart;
    rosterRefreshScopeRef.current = { epoch, presenceEpoch: presenceEpochAtStart };
    const apply = rosterConsumerRef.current?.();
    const owner = auth.accountGeneration;
    const authOwner = getMobileAuthOwner();
    const rosterGeneration = rosterGenerationRef.current;
    const promise = rosterContinuity.read({ key: JSON.stringify([owner, DEVICE_LINK_API_BASE_URL, route, rosterGeneration]),
      joinPending, waitForRefresh: options.waitForRefresh,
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
        const freshPresence = (presenceAvailabilityEpochsRef.current.byDevice.get(deviceId) ?? 0) > presenceEpochAtStart;
        const currentlyAvailable = presenceAvailableByDeviceRef.current.get(deviceId) === true;
        const stickyDisabled = presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled';
        const nonMobile = !isMobilePlatform(device.platform);
        const listedOnline = isListedOnline(deviceId);
        if (freshPresence) {
          return { ...device, online: currentlyAvailable || retained,
            remoteControlEnabled: currentlyAvailable && nonMobile };
        }
        if (device.online === true) {
          const enabled = device.remoteControlEnabled === true && !(snapshot.stale && stickyDisabled);
          return { ...device, online: snapshot.stale ? connection?.isLinkReady(deviceId) === true || listedOnline : true,
            remoteControlEnabled: nonMobile && enabled };
        }
        if (!retained) {
          return snapshot.stale ? { ...device, online: connection?.isLinkReady(deviceId) === true || listedOnline } : device;
        }
        return { ...device, online: true, remoteControlEnabled: nonMobile && !stickyDisabled };
      }) };
      if (!snapshot.stale) {
        rosterDeniedRef.current = false;
        if (rosterRequestGenerationRef.current === generation) apply?.(rawDevices);
        if (snapshot.value.partial !== true && isMobileAuthOwnerCurrent(authOwner) && getSelfHostedRelayRouteGeneration() === route) {
          putCachedDeviceDirectory(authOwner, route, rawDevices);
        }
      }
      return { ...result, ...(snapshot.stale ? { stale: true as const } : {}),
        ...(snapshot.value.partial === true ? { partial: true as const } : {}),
        ...(snapshot.value.encryptedOnly === true ? { encryptedOnly: true as const } : {}),
        ...(officialRelay && !snapshot.stale && snapshot.value.partial !== true && snapshot.value.encryptedOnly !== true
          ? { accountDirectory: true as const } : {}),
        displayBudget: { remainingMs: Math.max(0, snapshot.remainingMs) } };
    }).catch((error: unknown) => {
      noteAccountRequestFailure(error);
      throw error;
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
    clearDeviceDirectoryCache();
    clearAllProviderShareCatalogs();
    clearAllDeviceModelMeta();
    resetAgentCapabilitiesCache();
    resetComposerPaletteCache();
    resetTaskTagCatalogCache();
    resetMobilePrReadSupportCache();
    clearRemoteHistoryPrefetchNegativeCache();
    const pendingPresence = pendingPresenceBatchRef.current;
    pendingPresence.epoch += 1;
    pendingPresence.bumpPresence = false;
    pendingPresence.bumpAvailability = false;
    pendingPresence.snapshots.clear();
    pendingPresence.scheduled = false;
    setLastPresenceBatch([]);
    setLastPresenceSnapshot(null);
    latestPresenceByDeviceRef.current.clear();
    setProviderShareCatalogVersions({});
    resetPresenceAvailabilityEpochs(deviceAvailabilityEpochsRef.current);
    reconnectingPeersRef.current.clear();
    unconfirmedOfflineRef.current.clear();
    sharedTaskOfflinePeersRef.current.clear();
    setPresenceVersion((version) => version + 1);
    setAvailabilityVersion((version) => version + 1);
    setRosterVersion((version) => version + 1);
  }, [rosterContinuity]);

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

  const captureLinkScope = useCallback((client: PeerLinks, deviceId: string) => {
    const owner = getMobileAuthOwner();
    const revocation = revokedDevicesStore.getRevocationToken(deviceId);
    const userCloseEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    const releaseGeneration = backgroundReleaseGenerationRef.current;
    return (requestedGeneration = releaseGeneration) => {
      if ((userCloseEpochsRef.current.get(deviceId) ?? 0) !== userCloseEpoch) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed before the handshake was sent');
      }
      if (clientRef.current !== client || !isMobileAuthOwnerCurrent(owner)
        || revokedDevicesStore.getRevocationToken(deviceId) !== revocation) {
        throw new DeviceLinkError('NOT_CONNECTED', 'link access changed before the handshake was sent');
      }
      if (backgroundReleaseInFlightRef.current && backgroundHoldsRef.current === 0
        && backgroundReleaseGenerationRef.current !== requestedGeneration
        && ![...presendRecoveryWaitersRef.current.get(deviceId) ?? []].some((stillWanted) => stillWanted())) {
        throw new DeviceLinkError('NOT_CONNECTED', 'app moved to the background before the handshake was sent');
      }
    };
  }, []);

  const sendOpenLinkOnce = useCallback((
    client: PeerLinks,
    deviceId: string,
    allowProbe = false,
    refreshSettled = false,
    pendingReplyRecovery = false,
    presendRecovery = false,
    requestedGeneration = backgroundReleaseGenerationRef.current,
  ) => {
    const connectionEpoch = connectionEpochFor(deviceId);
    const releaseGeneration = backgroundReleaseGenerationRef.current;
    const userCloseEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    const revocation = revokedDevicesStore.getRevocationToken(deviceId);
    const assertLinkScope = captureLinkScope(client, deviceId);
    let ownRequest: object | undefined;
    const checkAvailability = () => {
      assertLinkScope(ownRequest && explicitOpenLinksRef.current.get(ownRequest));
      if (presendRecovery) {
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
        connectionEpochFor(deviceId) !== connectionEpoch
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
        throw new DeviceLinkError(unavailablePeerCode(deviceId), 'remote device is unavailable');
      }
    };
    const rejectBeforeReuse = !allowProbe && !pendingReplyRecovery
      ? () => {
          if (!unresponsiveDevicesStore.has(deviceId)) return undefined;
          try {
            checkAvailability();
          } catch (err) {
            return err;
          }
          return createDeviceUnresponsiveError(deviceId);
        }
      : undefined;
    const previous = refreshSettled ? openLinkInFlightRef.current.get(deviceId) : undefined;
    const tracked = getOrCreatePresenceTrackedRequest(
      openLinkInFlightRef.current,
      presenceAvailabilityEpochsRef.current,
      remoteResponseEvidenceEpochs,
      deviceId,
      () => sendOpenLinkWithAccessHandling(client, deviceId, allowProbe, checkAvailability, pendingReplyRecovery)
        .then((accepted) => {
          if (clientRef.current === client && openLinkInFlightRef.current.get(deviceId) === ownRequest) {
            historyOffers.current.record(client, deviceId, accepted, userCloseEpoch, revocation);
            observeGoalStatusOffer(client, deviceId, accepted);
          }
          return accepted;
        })
        .catch((err) => {
          noteSharedTaskPeerOffline(client, deviceId, err);
          throw err;
        }),
      { retainSuccessful: true, refreshSettled, rejectBeforeReuse },
    );
    if (openLinkInFlightRef.current.get(deviceId) !== tracked) return tracked;
    if (previous && previous !== tracked) refreshedOpenLinksRef.current.set(previous, tracked);
    ownRequest = tracked;
    if (!presendRecovery) {
      explicitOpenLinksRef.current.set(tracked, Math.max(requestedGeneration, explicitOpenLinksRef.current.get(tracked) ?? requestedGeneration));
    }
    return tracked;
  }, [captureLinkScope, connectionEpochFor, noteSharedTaskPeerOffline]);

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
      await sendOpenLinkOnce(client, deviceId, false, true, false, true).request;
    } catch (err) {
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
    recovery?: Pick<PeerRecoveryRound, 'isCurrent' | 'hasEarlier'>,
  ) => {
    const releaseGeneration = backgroundReleaseGenerationRef.current;
    topics = sharedTaskTopics(deviceId, topics);
    const record = recoveryDiagnostics.get(client)?.capture(deviceId, connectionEpochFor(deviceId));
    const revocation = revokedDevicesStore.getRevocationToken(deviceId);
    const userCloseEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    const accessEnded = () => (
      revokedDevicesStore.has(deviceId) && revokedDevicesStore.getRevocationToken(deviceId) !== revocation
    ) || (
      client.isOutboundExplicitlyClosed(deviceId) && (userCloseEpochsRef.current.get(deviceId) ?? 0) !== userCloseEpoch
    );
    const isCurrent = () => clientRef.current === client
      && recovery?.isCurrent() !== false
      && !accessEnded()
      && backgroundReleaseGenerationRef.current === releaseGeneration
      && presenceAvailableByDeviceRef.current.get(deviceId) !== false
      && (!backgroundReleaseInFlightRef.current || (
        backgroundHoldsRef.current > 0
        && registryRef.current.allowsBackgroundSubscription(deviceId, topics)
        && !client.isOutboundExplicitlyClosed(deviceId)
        && !revokedDevicesStore.has(deviceId)
        && !rehydrateSuppressedDeviceIds.has(deviceId)
        && !unresponsiveDevicesStore.has(deviceId)
      ));
    const generation = (scope = topics) =>
      `${releaseGeneration}:${connectionEpochFor(deviceId)}:${remoteSubscribedTopicsRef.current.generation(deviceId, scope)}`;
    await confirmTrackedSubscription({
      share: { scope: client, deviceId },
      isCurrent,
      generation: () => generation(),
      missing: () => topicsMissingRemoteAck(remoteSubscribedTopicsRef.current, deviceId, topics)
        .filter((topic) => registryRef.current.hasTopic(deviceId, topic)),
      send: async (toSend) => {
        const current = () => isCurrent()
          && toSend.every((topic) => registryRef.current.hasTopic(deviceId, topic));
        const superseded = Symbol('subscription superseded');
        let stage: 'link-open' | 'subscription' = 'link-open';
        const requestedGeneration = generation();
        const sentGeneration = generation(toSend);
        const round = subscriptionWaits.begin(deviceId, toSend, () => {
          if (current() && generation() === requestedGeneration) return 'confirmable';
          return clientRef.current === client && backgroundReleaseGenerationRef.current === releaseGeneration
            && generation(toSend) === sentGeneration ? 'inconclusive' : 'superseded';
        });
        try {
          await recoverLinkBeforeSend(client, deviceId, () => {
            if (!current()) throw superseded;
          });
          stage = 'subscription';
          return await sendSubscribeWithAccessHandling(client, deviceId, toSend, current, round);
        } catch (err) {
          if (err === superseded) return false;
          if (toSend.includes('sessions') && isPeerAppNotRunningError(err) && current() && generation(toSend) === sentGeneration) {
            notifySessionsSubscriptionOutcome(deviceId, 'appNotRunning');
          }
          const errorCode = classifySyncErrorCode(err);
          mobileDebugLog('warn', 'recovery', 'subscription send failed', { stage, errorCode, topicCount: toSend.length });
          record?.('subscription', 'failed', undefined, errorCode);
          throw err;
        } finally {
          round.end();
        }
      },
      acknowledge: (toSend) => {
        const held = markHeldRemoteTopicsSubscribed(remoteSubscribedTopicsRef.current, registryRef.current, deviceId, toSend);
        noteSessionLiveStreamsAcked(held);
        subscriptionWaits.forget(deviceId, held);
        if (held.length > 0) record?.('subscription', 'applied', held.length);
        if (held.includes('sessions')) notifySessionsSubscriptionOutcome(deviceId, 'acknowledged');
        mobileDebugLog('debug', 'recovery', 'subscription acknowledged', { topicCount: held.length });
        if (held.includes('sessions') && recovery?.hasEarlier()) {
          deferredAliasReadsRef.current.add(deviceId);
        } else if (held.includes('sessions')) {
          refreshProjectAliasesForClient(client, deviceId, false, undefined, REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS);
        }
      },
    });
    if (!recovery && accessEnded()) throw new DeviceLinkError('LINK_NOT_OPEN', 'link access ended before the subscription was confirmed');
  }, [connectionEpochFor, refreshProjectAliasesForClient, recoverLinkBeforeSend, subscriptionWaits]);

  const probeUnresponsiveDevice = useCallback(
    async (client: PeerLinks, deviceId: string): Promise<void> => {
      try {
        const assertLinkScope = captureLinkScope(client, deviceId);
        const peerCloseEpoch = peerCloseEpochsRef.current.get(deviceId) ?? 0;
        const preSend = () => {
          assertLinkScope();
          if ((peerCloseEpochsRef.current.get(deviceId) ?? 0) !== peerCloseEpoch) {
            throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed before the responsiveness probe was sent');
          }
        };
        const sessionLinks = sessionLinksRef.current;
        const refreshLink = client.needsLinkRecovery(deviceId)
          || Boolean(sessionLinks?.available(deviceId) && !sessionLinks.ownsOutbound(deviceId));
        if (isSharedTaskPeer(deviceId)) {
          await probeSharedTaskHost(deviceId, {
            isCurrent: () => {
              try { preSend(); return true; } catch { return false; }
            },
            get: (sharedTaskId) => sharedTaskApi.get(sharedTaskId),
            openLink: () => sendOpenLinkOnce(client, deviceId, true, refreshLink).request,
            invoke: (channel, args) => sendInvokeWithAccessHandling(client, deviceId, channel, args, { allowProbe: true, preSend }),
          });
          return;
        }
        await sendOpenLinkOnce(client, deviceId, true, refreshLink).request;
        await sendInvokeWithAccessHandling(
          client,
          deviceId,
          DEVICE_RESPONSIVENESS_PROBE_CHANNEL,
          buildDeviceResponsivenessProbeArgs(),
          { allowProbe: true, noResultCache: true, preSend },
        );
      } catch {
      }
    },
    [captureLinkScope, sendOpenLinkOnce, sharedTaskApi],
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
    peerRecoverySchedulerRef.current?.cancelWaiting(deviceId);
    return true;
  }, [hasOutboundPeerRecoveryIntent]);

  const runPeerRecovery = useCallback(async (
    client: PeerLinks,
    targetDeviceId: string,
    round: PeerRecoveryRound,
  ): Promise<PeerRecoveryResult> => {
    const isStopped = () => !round.isCurrent()
      || backgroundReleaseInFlightRef.current
      || client !== clientRef.current
      || !canUsePeerData(client, targetDeviceId)
      || revokedDevicesStore.has(targetDeviceId)
      || client.isOutboundExplicitlyClosed(targetDeviceId)
      || !isPresenceEligibleForRemoteRequest(
        presenceAvailableByDeviceRef.current,
        targetDeviceId,
      )
      || rehydrateSuppressedDeviceIds.has(targetDeviceId);
    if (isStopped()) return { retry: false };

    if (unresponsiveDevicesStore.has(targetDeviceId)) {
      if (!await round.waitForEarlier() || isStopped()) return { retry: false };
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

    const recordUnavailablePresence = (deviceId: string, kind: 'disabled' | 'offline' | 'presence') => {
      markPresenceAvailabilityEpoch(presenceAvailabilityEpochsRef.current, deviceId);
      const snapshot = latestPresenceByDeviceRef.current.get(deviceId);
      if (snapshot && kind === 'presence') {
        unconfirmedOfflineRef.current.set(deviceId, { ...snapshot, online: false });
      } else if (snapshot) {
        latestPresenceByDeviceRef.current.set(deviceId, kind === 'disabled'
          ? { ...snapshot, remoteControlEnabled: false }
          : { ...snapshot, online: false });
      }
      presenceUnavailableVerdictsRef.current.set(deviceId, {
        kind,
        responseEvidenceEpoch: capturePresenceAvailabilityEpoch(remoteResponseEvidenceEpochs, deviceId),
      });
      publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => {
        availabilityByDevice.set(deviceId, false);
      });
    };

    const result = await rehydrateDeviceLinkPeer(plan, {
      hasTopic: (deviceId, topic) => registryRef.current.hasTopic(deviceId, topic),
      isCancelled: () => isStopped() || unresponsiveDevicesStore.has(targetDeviceId),
      isRoundCurrent: round.isCurrent,
      waitForEarlierReads: async () => {
        const waited = round.hasEarlier();
        if (!await round.waitForEarlier() || isStopped()) return false;
        if (waited) invalidateScheduleIndexesAfterLinkRecovery(targetDeviceId);
        if (deferredAliasReadsRef.current.delete(targetDeviceId)) {
          refreshProjectAliasesForClient(client, targetDeviceId, false, undefined, REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS);
        }
        return true;
      },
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
      subscribe: (deviceId, topics) => sendTrackedSubscribe(client, deviceId, topics, {
        isCurrent: () => !isStopped(), hasEarlier: round.hasEarlier,
      }),
      requestSessionsReseed: (deviceId) => {
        invalidateScheduleIndexesAfterLinkRecovery(deviceId);
        remoteSessionStore.requestReseed(deviceId);
      },
      onDeviceReachable: (deviceId) => {
        clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
        clearRemoteHistoryPrefetchDeviceCapability(deviceId);
        remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
        invalidateOfflineScheduleIndexFailureFor(deviceId);
        if (plan.topics.length === 0 || !round.hasEarlier()) invalidateScheduleIndexesAfterLinkRecovery(deviceId);
        if (sharedTaskOfflinePeersRef.current.delete(deviceId) && isSharedTaskPeer(deviceId)) {
          bumpAvailabilityVersion();
        }
      },
      onDeviceRemoteDisabled: (deviceId) => {
        clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
        recordUnavailablePresence(deviceId, 'disabled');
        if (syncReconnectingPeer(deviceId)) bumpAvailabilityVersion();
        presencePendingRecoveryDeviceIdsRef.current.add(deviceId);
        clearDeviceResponsivenessTrackingFor(deviceId);
        forgetMobilePrReadSupportForDevice(deviceId);
        remoteSubscribedTopicsRef.current.delete(deviceId);
        wipeUnavailableDeviceMirror(deviceId);
      },
      onDeviceUnavailable: (deviceId) => {
        forgetMobilePrReadSupportForDevice(deviceId);
        clearRemoteHistoryPrefetchDeviceCapability(deviceId);
        suspendRemoteProjectAliases(deviceId);
        markPluginResultCardCacheStaleForDevice(deviceId);
        if (isSharedTaskPeer(deviceId)) {
          sharedTaskOfflinePeersRef.current.add(deviceId);
          remoteSubscribedTopicsRef.current.delete(deviceId);
          clearDeviceResponsivenessTrackingFor(deviceId);
          markPresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId);
          bumpAvailabilityVersion();
          return;
        }
        recordUnavailablePresence(deviceId, isListedOnline(deviceId) ? 'presence' : 'offline');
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
        }, () => round.isCurrent()
          && client === clientRef.current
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
      && round.isCurrent()
      && result.linkOpened
      && client === clientRef.current
      && forcedPeerRecoveryIntentRef.current.complete(targetDeviceId, forcedGeneration)
    ) {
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
    refreshProjectAliasesForClient,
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
    ) {
      return Promise.resolve();
    }
    if (backgroundReleaseInFlightRef.current) {
      if (backgroundHoldsRef.current > 0) {
        for (const id of registryRef.current.backgroundSessionDevices(targetDeviceId)) {
          if (canUsePeerData(client, id)) void sendTrackedSubscribe(client, id, ['sessions']).catch(() => undefined);
        }
      }
      return Promise.resolve();
    }
    const scheduler = peerRecoverySchedulerRef.current;
    scheduler?.resume();
    if (targetDeviceId) {
      scheduler?.request(targetDeviceId);
    } else {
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
  }, [sendTrackedSubscribe]);

  useEffect(() => {
    runPeerRecoveryRef.current = (deviceId, round) => {
      const client = clientRef.current;
      if (!client) return Promise.resolve({ retry: false });
      return runPeerRecovery(client, deviceId, round);
    };
  }, [runPeerRecovery]);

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
      subscriptionWaits.clear();
      remoteSubscribedTopicsRef.current.clear();
      forcedPeerRecoveryIntentRef.current.clear();
      deferredAliasReadsRef.current.clear();
      peerRecoverySchedulerRef.current?.clear();
      clearAllPresenceWipeTimers(presenceWipeTimersRef.current);
      openLinkInFlightRef.current.clear();
      presenceAvailableByDeviceRef.current.clear();
      latestPresenceByDeviceRef.current.clear();
      resetPresenceAvailabilityEpochs(presenceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(deviceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(remoteResponseEvidenceEpochs);
      presencePendingRecoveryDeviceIdsRef.current.clear();
      presenceUnavailableVerdictsRef.current.clear();
      reconnectingPeersRef.current.clear();
      unconfirmedOfflineRef.current.clear();
      sharedTaskOfflinePeersRef.current.clear();
      resetMobilePrReadSupportCache();
      backgroundReleaseInFlightRef.current = false;
      setStatus('stopped');
      setSharedTaskAvailable(undefined);
      setConnectionIssue(null);
      clearPerAccountDeviceLinkState();
      return;
    }

    if (accountGenerationChanged) {
      clearPerAccountDeviceLinkState();
      registryRef.current.clear();
      subscriptionWaits.clear();
      remoteSubscribedTopicsRef.current.clear();
      forcedPeerRecoveryIntentRef.current.clear();
      deferredAliasReadsRef.current.clear();
    }

    if (!agentNetPreferences.ready) {
      return;
    }

    peerRecoverySchedulerRef.current?.clear();
    setConnectionIssue(null);
    crossAccountEpochRef.current = 0;
    setCrossAccountState({ status: 'stopped', connectionEpoch: 0, connectionIssue: null });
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
        capabilities: [SHARED_TASK_CAPABILITY, SHARED_TASK_EXTENDED_GUESTS_CAPABILITY],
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
      transferCodec: {
        gunzipBase64: decodeGzipBase64TextBounded,
        gunzipBase64Async: gunzipBase64OffThread,
        inflateRawBase64: decodeDeflateRawBase64TextBounded,
      },
      invokeMetrics: { enabled: jankMetricsEnabled, record: recordInvokeTransfer, label: invokeMetricLabel },
      peerFailurePolicy: 'isolate-peer',
      backoffOfflineLinkOpen: true,
      coalesceControllerOpens: true,
      timing: {
        pingIntervalMs: 10_000,
        pongMissLimit: 1,
        weakNetPongMissLimit: 4,
        getTokenTimeoutMs: 10_000,
        handshakeTimeoutMs: 12_000,
        requestTimeoutMs: 15_000,
        weakNetRequestTimeoutMs: 30_000,
      },
    };
    const legacyOptions: DeviceLinkClientOptions = {
      ...connectionOptions,
      directRuntime: directBridge.runtime,
      retainDirectPathsOnRelayLoss: true,
      getWsUrl: () => deviceLinkWsUrl(),
      getToken: async () => {
        await waitForMobileAgentNetPreferences();
        await waitForSelfHostedRelayRoute();
        if (!scopeCurrent()) return null;
        const relay = getActiveSelfHostedRelay();
        if (relay) return relay.credential;
        if (auth.deviceId) {
          try { await loadExistingMobileAgentNetModeIdentity(auth.deviceId); }
          catch { }
        }
        if (!scopeCurrent()) return null;
        const token = await getAccessToken();
        return scopeCurrent() ? token : null;
      },
      authorizationScheme: () => (getActiveSelfHostedRelay() ? 'CindyRelay' : 'Bearer'),
      frameAuth: currentSelfHostedRelayFrameAuth,
      transportCapabilities: () => isMobileAgentNetActive() ? ['agent-net-node-v2'] : [],
      transportAttestation: mobileAgentNetTransportProof,
      verifyTransportAttestation: verifyMobileAgentNetTransportProof,
    };
    const agentNetEnabled = agentNetPreferences.ready && agentNetPreferences.enabled;
    const routed: RoutedDeviceLinkClient = new RoutedDeviceLinkClient({
      ...legacyOptions,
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
      ...(agentNetEnabled ? { openOnPrimary: (peer: string, payload: unknown, timeoutMs: number | undefined,
        primary: () => Promise<LinkAcceptPayload>, options?: { preSend?: () => void; beforeDispatch?: () => void }): Promise<LinkAcceptPayload> =>
        sessionLinks!.openAttested(peer, payload, timeoutMs, primary, options) } : {}),
      options: legacyOptions,
    });
    let disposed = false;
    let facade: PeerLinks | null = null;
    let recoverPeerOnNewSession: ((deviceId: string) => void) | null = null;
    let sessionUpgrade: MobileAgentNetSessionUpgradeController | null = null;
    let lastSuspendResetAt = Number.NEGATIVE_INFINITY;
    const resetAfterSuspendOnce = () => {
      noteLocalLifecycleInterruption();
      if (!agentNetEnabled) return;
      const now = performance.now();
      if (now - lastSuspendResetAt < 2_000) return;
      lastSuspendResetAt = now;
      resetMobileAgentNetAfterSuspend();
    };
    const sessionLinks: AgentNetSessionLinks | null = !agentNetEnabled ? null : new AgentNetSessionLinks({
      session: mobileAgentNetSession,
      connectionEpoch: (deviceId): number => (facade ?? routed).connectionFor(deviceId).getConnectionEpoch(),
      connect: connectMobileAgentNetSessionPeer,
      agentNetPeer: mobileAgentNetPeerState,
      selfDeviceId: () => routed.getSelfDeviceId(),
      transferCodec: connectionOptions.transferCodec,
      path: (deviceId) => mobileAgentNetPeerRoute(deviceId).path,
      onRelayStall: mobileAgentNetRelayStalled,
      onDirectStall: mobileAgentNetDirectStalled,
      onSuspendWakeDetected: resetAfterSuspendOnce,
      rttMs: (deviceId) => mobileAgentNetPeerRoute(deviceId).rttMs,
      connectedAt: mobileAgentNetPeerConnectedAt,
      reopenLink: (deviceId) => recoverPeerOnNewSession?.(deviceId),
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
          if (disposed || !mobileAgentNetSession(deviceId)) return;
          if (!isScopedPeer(deviceId)) {
            sessionUpgrade?.noteSessionReady(deviceId);
            if (scopeCurrent() && client === clientRef.current) notifyPeerDeliveryRecovery(deviceId);
          } else if (scopeCurrent() && client === clientRef.current) {
            noteSharedTaskHostSessionReady(deviceId);
          }
          if (
            !backgroundReleaseInFlightRef.current
            && getEffectiveAppState() === 'active'
            && unresponsiveDevicesStore.has(deviceId)
          ) {
            expediteDeviceResponsivenessProbe(deviceId);
            void rehydrate(deviceId);
          }
        });
        return handlers;
      },
    } : null);
    const eligibleForSession = (peer: string): boolean => !disposed
      && client === clientRef.current
      && scopeCurrent()
      && !isScopedPeer(peer)
      && isMobileAgentNetActive()
      && !revokedDevicesStore.has(peer)
      && !unresponsiveDevicesStore.has(peer)
      && !rehydrateSuppressedDeviceIds.has(peer)
      && !client.isOutboundExplicitlyClosed(peer)
      && presenceAvailableByDeviceRef.current.get(peer) !== false;
    const pendingOpenChecks = new Set<() => void>();
    const client: PeerLinks = sessionLinks ? (facade = routeSessionPeers(routed, sessionLinks, mobileDeviceLinkLogger, {
      historyFocusToken: recoveryFocusToken,
      onForeground: check => {
        pendingOpenChecks.add(check);
        return () => pendingOpenChecks.delete(check);
      },
      recoverHistoryLink: (peer, check) => recoverLinkBeforeSend(client, peer, check),
      isFocusedHistory: (peer, sessionId) => isFocusedRecoverySession(sessionId, peer),
      canRecoverPendingOpen: peer => getEffectiveAppState() === 'active'
        && !backgroundReleaseInFlightRef.current && eligibleForSession(peer),
      onSessionHandoff: (peer) => {
        sessionUpgrade?.noteUpgraded(peer);
        mobileDebugLog('info', 'device-link', 'agent-net session handoff complete', {
          scoped: isScopedPeer(peer),
        });
        if (!disposed && client === clientRef.current) {
          if (backgroundReleaseInFlightRef.current) {
            if (registryRef.current.allowsBackgroundSubscription(peer, ['sessions'])) {
              remoteSubscribedTopicsRef.current.delete(peer);
              void rehydrateWithClient(client, peer);
            }
            return;
          }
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
        isEligiblePeer: eligibleForSession,
        isOnSession: (peer) => sessionLinks.ownsOutbound(peer),
        isSessionAvailable: (peer) => sessionLinks.available(peer),
        hasOldDeviceLink: (peer) => routed.isLinkReady(peer) || routed.needsLinkRecovery(peer),
        isOldDeviceLinkDrained: (peer) => isDeviceLinkDrainedForHandoff(routed, peer),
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
    const offFileStreams = sessionLinks
      ? installPeerStreamTransport(
          (deviceId) => !isScopedPeer(deviceId) && outboundOnSession(routed, sessionLinks, deviceId),
          (deviceId) => mobileAgentNetPeerRoute(deviceId, 'passive').path,
          (deviceId) => mobileAgentNetPeerRoute(deviceId, 'passive').rttMs,
        ) : () => {};
    meterDeviceLinkInvokes(client);
    const offOwnerChange = subscribeMobileAuthOwner(() => {
      if (!isMobileAuthOwnerCurrent(clientOwner)) {
        if (client === clientRef.current) backgroundConnectionRef.current?.dispose();
        lowPriorityReadGates.get(client)?.dispose();
      }
      if (clientOwner.accountKey !== '' && !getMobileAuthOwner().accountKey) {
        client.stop();
      }
    });
    clientRef.current = client;
    routedRef.current = routed;
    sessionLinksRef.current = sessionLinks;
    readConnectionsRef.current = ids => readDeviceConnections(
      ids, routed.getPeerLinkSnapshots(),
      id => (primaryEncrypted && routed.connectionFor(id) === routed)
        || (sessionLinks !== null && outboundOnSession(routed, sessionLinks, id)),
      id => mobileAgentNetPeerRoute(id, 'passive'),
    );
    const stopSharing = bindMobileAgentNetSharing(routed, connectionOptions, { deviceId: auth.deviceId ?? '', apiFetch: auth.apiFetch });
    const canRefreshCatalog = (deviceId: string) => client === clientRef.current
      && scopeCurrent()
      && canUsePeerData(client, deviceId)
      && (!client.needsLinkRecovery(deviceId)
        || (!sessionLinks?.ownsOutbound(deviceId)
          && routed.isLinkReady(deviceId) && !routed.needsLinkRecovery(deviceId)))
      && (!routed.needsLinkRecovery(deviceId) || client.isLinkReady(deviceId))
      && !backgroundReleaseInFlightRef.current
      && !unresponsiveDevicesStore.has(deviceId)
      && !revokedDevicesStore.has(deviceId)
      && !client.isOutboundExplicitlyClosed(deviceId)
      && !rehydrateSuppressedDeviceIds.has(deviceId)
      && presenceAvailableByDeviceRef.current.get(deviceId) !== false;
    const catalogReadGuard = (deviceId: string) => ({
      preSend: () => {
        if (!canRefreshCatalog(deviceId)) throw new DeviceLinkError('LINK_NOT_OPEN', 'catalog refresh deferred');
      },
    });
    const catalogRefresh = createDeviceCatalogRefresh({
      connectionEpoch: connectionEpochFor,
      canRead: canRefreshCatalog,
      readProviders: (deviceId) => lowPriorityReadGateFor(client).run(null, () =>
        sendInvokeWithAccessHandling<DeviceProvidersPayload>(
          client, deviceId, 'maker:provider:list', mobileProviderPickerListArgs(deviceId), catalogReadGuard(deviceId),
        ), { deviceId, channel: 'maker:provider:list' }),
      readCapabilities: (deviceId, agent) => lowPriorityReadGateFor(client).run(null, () =>
        sendInvokeWithAccessHandling<unknown>(
          client, deviceId, 'maker:get-capabilities', [agent], catalogReadGuard(deviceId),
        ), { deviceId, channel: 'maker:get-capabilities' }),
    });
    const rehydrate = (deviceId?: string) => {
      catalogRefresh.wake(deviceId);
      return rehydrateWithClient(client, deviceId);
    };
    mobileDebugLog('debug', 'device-link', 'runtime identity', mobileRuntimeIdentity());
    const diagnostics = createRecoveryDiagnostics(
      (event) => {
        mobileDeviceLinkLogger.info('recovery phase', event);
        if (event.outcome === 'failed') recordSyncFailureDiagnostic(event);
      },
      () => connectionEpochRef.current,
    );
    recoveryDiagnostics.set(client, diagnostics);
    if (getEffectiveAppState() === 'active') diagnostics.foreground();
    let networkPathChanged = false;
    let cellularConnected = false;
    let hasConnected = client.getStatus() === 'online';
    let reconnecting = false;
    const protectCellularRecovery = () => {
      if (cellularConnected && getEffectiveAppState() === 'active') {
        lowPriorityReadGateFor(client).beginCellularRecovery(() =>
          cellularConnected && getEffectiveAppState() === 'active' && isRecoveringTaskScreen());
      }
    };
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
      if (replaceOldPath) protectCellularRecovery();
      networkPathChanged = false;
      if (urgent || replaceOldPath) resetMobileAgentNetMediaRoutes();
      const notifyAgentNet = replaceOldPath ? primaryEncrypted || agentNetEnabled : urgent && agentNetEnabled;
      if (notifyAgentNet) notifyMobileAgentNetNetworkChanged({ routeChanged: replaceOldPath });
      if (replaceOldPath) sessionUpgrade?.noteNetworkChanged();
      if (replaceOldPath && client.getStatus() === 'online') {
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
        const previousSignature = lastLocalIpSignature;
        const changed = previousSignature !== undefined && previousSignature !== signature;
        lastLocalIpSignature = signature;
        if (!changed || !shouldRecover) return;
        const effectiveAppState = getEffectiveAppState();
        const replaced = isLocalIpRouteReplaced(previousSignature, signature);
        if (!replaced && client.getStatus() === 'online') {
          mobileDebugLog('debug', 'device-link', 'local ip changed with retained address; probing connection', {
            appState: AppState.currentState,
            ...(effectiveAppState !== AppState.currentState ? { effectiveAppState } : {}),
            addresses: ips?.length ?? 0,
          });
          if (effectiveAppState === 'active') {
            if (primaryEncrypted || agentNetEnabled || isMobileAgentNetActive()) notifyMobileAgentNetNetworkChanged({ routeChanged: false });
            client.notifyNetworkChanged({ urgent: true });
          }
          return;
        }
        networkPathChanged = true;
        mobileDebugLog('info', 'device-link', 'network route changed via local ip', {
          appState: AppState.currentState,
          ...(effectiveAppState !== AppState.currentState ? { effectiveAppState } : {}),
          addresses: ips?.length ?? 0,
        });
        if (effectiveAppState === 'active') recoverNetwork(true);
      }).catch(() => { });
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
      ...trackedMobilePrReadSupportDeviceIds(),
    ])].filter((deviceId) => routed.connectionFor(deviceId) === connection);
    const invalidatePeerWithoutRoute = (deviceId: string) => {
      forgetMobilePrReadSupportForDevice(deviceId);
      readInvokeDeduplicatorFor(client).invalidate(deviceId);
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
    const noteBackgroundConnectionLostIfOffline = () => {
      if (!client.hasOnlineConnection()) backgroundConnectionRef.current?.noteConnectionLost();
    };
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
        resetMobilePrPushOwnerFence(deviceId);
          suspendRemoteProjectAliases(deviceId);
          void rehydrate(deviceId);
        }
      } else {
        invalidateConnectionPeers(connection);
        noteBackgroundConnectionLostIfOffline();
      }
    });
    const offScopedStatus = routed.onScopedConnectionStatus((connection, next) => {
      if (connection === routed || connection === routed.crossAccountConnection()) return;
      if (next === 'online') scopedEpochsRef.current.set(connection, ++nextDeviceLinkConnectionEpoch);
      bumpAvailabilityVersion();
      syncSharedTaskAvailable();
      if (next !== 'online') {
        invalidateConnectionPeers(connection);
        noteBackgroundConnectionLostIfOffline();
        return;
      }
      restorePendingReplyLinks(client, false, connection);
      for (const deviceId of connectionPeerIds(connection)) {
        sharedTaskOfflinePeersRef.current.delete(deviceId);
        presenceAvailableByDeviceRef.current.delete(deviceId); presenceUnavailableVerdictsRef.current.delete(deviceId);
        lastDeliveredPresenceByDevice.delete(deviceId);
        rehydrateSuppressedDeviceIds.delete(deviceId);
        void rehydrate(deviceId);
      }
    });
    let foregroundRecoveryNetworkRevision: number | null = null;
    const offStatus = client.onStatusChange((next) => {
      if (next === 'online') {
        if (reconnecting) protectCellularRecovery();
        hasConnected = true;
      }
      reconnecting = hasConnected && next !== 'online';
      setStatus(next);
      peerReconnectWaits.notify();
      syncSharedTaskAvailable();
      if (next !== 'online') {
        foregroundRecoveryNetworkRevision = null;
        invalidateConnectionPeers(routed);
        if (!client.hasOnlineConnection()) backgroundConnectionRef.current?.noteConnectionLost();
        return;
      }
      networkPathChanged = false;
      clearPendingLocalIpCheck();
      readInvokeDeduplicatorFor(client).invalidate();
      lastLocalIpSignature = undefined;
      inspectLocalIpRoute({ triggerRecovery: false, force: true });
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
      for (const deviceId of unconfirmedOfflineRef.current.keys()) {
        if (routed.connectionFor(deviceId) === routed) unconfirmedOfflineRef.current.delete(deviceId);
      }
      for (const deviceId of [...sharedTaskOfflinePeersRef.current]) {
        if (routed.connectionFor(deviceId) === routed) {
          sharedTaskOfflinePeersRef.current.delete(deviceId);
          bumpAvailabilityVersion();
        }
      }
      liftRehydrateSuppressionForNewConnection(rehydrateSuppressedDeviceIds,
        (deviceId) => routed.connectionFor(deviceId) === routed);
      for (const deviceId of staleUnavailableDeviceIds) {
        const keepDisabled = !isScopedPeer(deviceId)
          && presenceUnavailableVerdictsRef.current.get(deviceId)?.kind === 'disabled';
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
        resetMobilePrPushOwnerFence(deviceId);
        suspendRemoteProjectAliases(deviceId);
        void rehydrate(deviceId);
      }
      void readDeviceList().catch(() => undefined);
      if (auth.deviceId) {
        void joinMobileAgentNetByDefault({
          enrollment: { deviceId: auth.deviceId, deviceName: mobileDeviceName(), getAccessToken },
          isCurrent: () => !disposed && client === clientRef.current && scopeCurrent(),
          isIdle: () => getEffectiveAppState() === 'active' && !backgroundReleaseInFlightRef.current
            && !mobileVoiceCallStore.isActiveOrVisible()
            && connectionPeerIds(routed).every(deviceId => isDeviceLinkDrainedForHandoff(routed, deviceId)),
        });
      }
    });
    const recoverPeerTransport = (deviceId: string) => {
      forgetMobilePrReadSupportForDevice(deviceId);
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
      finally { peerReconnectWaits.notify(snap.deviceId); }
    };
    const applyPresenceVerdict = (snap: PresenceSnapshot, source: PresenceApplicationSource) => {
      const previousAvailable = presenceAvailableByDeviceRef.current.get(snap.deviceId);
      const wasDisabledVerdict = presenceUnavailableVerdictsRef.current.get(snap.deviceId)?.kind === 'disabled';
      const wasRetained = retainedOfflinePeers.has(snap.deviceId);
      const offlineProjection = !snap.online;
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
      observeMobilePrReadPresence(snap.deviceId, {
        available: presence.available,
        recovered: presence.recovered,
        appVersion: effectiveSnap.appVersion,
      });
      if (presence.available) {
        observeGoalStatusPresence(client, snap.deviceId, effectiveSnap.appVersion);
      }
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
      if (availabilityChanged && (!retained || explicitControlOff)) {
        if (!keepPendingOpenOnInitialPresence({
          previousAvailable, available: presence.available, recovered: presence.recovered,
          wasDisabledVerdict, wasRetained, pending: openLinkInFlightRef.current.get(snap.deviceId)?.pending,
        })) {
          openLinkInFlightRef.current.delete(snap.deviceId);
        }
      }
      if (presence.available) {
        presenceUnavailableVerdictsRef.current.delete(snap.deviceId);
      } else {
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
      if (offlineProjection && !presence.available && previousAvailable !== false && !isScopedPeer(snap.deviceId)
        && isMobileAgentNetDirectoryPending() && !reconnectingPeersRef.current.has(snap.deviceId)) {
        reconnectingPeersRef.current.set(snap.deviceId, performance.now() + AGENT_NET_PEER_RECONNECT_WAIT_MS);
      }
      const reconnectingChanged = syncReconnectingPeer(snap.deviceId);
      const effectiveAvailabilityChanged = availabilityChanged || reconnectingChanged;
      const offlineUnconfirmed = isPeerReconnecting(snap.deviceId);
      const confirmedLater = !offlineUnconfirmed && unconfirmedOfflineRef.current.delete(snap.deviceId);
      if (offlineUnconfirmed) unconfirmedOfflineRef.current.set(snap.deviceId, effectiveSnap);
      else latestPresenceByDeviceRef.current.set(snap.deviceId, effectiveSnap);
      const previousDelivered = lastDeliveredPresenceByDevice.get(snap.deviceId);
      const shouldDeliverSnapshot = !offlineUnconfirmed && (availabilityChanged || confirmedLater || !previousDelivered
        || !presenceSnapshotMateriallyEqual(previousDelivered, effectiveSnap));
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
        peerRecoverySchedulerRef.current?.cancel(snap.deviceId);
        if (explicitControlOff) {
          clearDeviceResponsivenessTrackingFor(snap.deviceId);
        }
        remoteSubscribedTopicsRef.current.delete(snap.deviceId);
        remoteSessionStore.setOrcaWorkerActivityHost(snap.deviceId, false);
        if (explicitControlOff) {
          catalogRefresh.cancel(snap.deviceId);
          clearOnePresenceWipeTimer(wipeTimers, snap.deviceId);
          wipeUnavailableDeviceMirror(snap.deviceId);
          return;
        }
        if (wasDisabledVerdict) {
          clearOnePresenceWipeTimer(wipeTimers, snap.deviceId);
          return;
        }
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
      invalidateOfflineScheduleIndexFailureFor(snap.deviceId);
      if (presence.recovered) {
        if (unresponsiveDevicesStore.has(snap.deviceId)) {
          expediteDeviceResponsivenessProbe(snap.deviceId, {
            preserveBackoff: true,
            minIntervalMs: 30_000,
          });
        }
        clearRemoteProviderAutoRefreshUnsupported(snap.deviceId);
        resetControlledPluginEnginesBackoff(snap.deviceId);
        invalidatePluginEnginesCache(snap.deviceId);
        invalidateControlledPluginEnginesCache(snap.deviceId);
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
        invalidatePeerWithoutRoute(deviceId);
        pauseRecoveryWithoutRoute(client.connectionFor(deviceId));
        return;
      }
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
        if (clientRef.current !== client || connectionEpochRef.current !== epoch || client.getStatus() === 'stopped') return;
        let updatedLatestPresence = false;
        for (const device of devices) {
          if (device.isSelf
            || (presenceAvailabilityEpochsRef.current.byDevice.get(device.deviceId) ?? 0) > presenceEpoch) continue;
          if (device.online) {
            if (device.remoteControlEnabled) client.noteRemoteControlEnabled(device.deviceId);
            else client.noteRemoteControlDisabled(device.deviceId);
          }
          const available = device.online && device.remoteControlEnabled;
          const disabled = device.online && !device.remoteControlEnabled;
          const wasDisabled = presenceUnavailableVerdictsRef.current.get(device.deviceId)?.kind === 'disabled';
          const rosterSnap: PresenceSnapshot = {
            ...device,
            deviceName: device.name,
            platform: device.platform ?? '',
            appVersion: device.appVersion ?? '',
            lastSeenAt: Date.parse(device.lastSeenAt ?? '') || 0,
          };
          if ((presenceAvailableByDeviceRef.current.get(device.deviceId) === available && disabled === wasDisabled)
            || (!device.online && (remoteResponseEvidenceEpochs.byDevice.get(device.deviceId) ?? 0) > responseEpoch)) {
            const existing = latestPresenceByDeviceRef.current.get(device.deviceId);
            if (!existing && (device.online || presenceAvailableByDeviceRef.current.get(device.deviceId) === false)) {
              latestPresenceByDeviceRef.current.set(device.deviceId, rosterSnap);
              updatedLatestPresence = true;
            } else if (existing && rosterSnap.deviceName.trim() && existing.deviceName !== rosterSnap.deviceName) {
              latestPresenceByDeviceRef.current.set(device.deviceId, { ...existing, deviceName: rosterSnap.deviceName });
              updatedLatestPresence = true;
            }
            continue;
          }
          applyPresence(rosterSnap, 'roster');
        }
        if (updatedLatestPresence) queuePresencePublish({ bumpPresence: true });
      };
    };
    const notifyProviderGroupsChanged = (deviceId: string) => {
      if (!isScopedPeer(deviceId) && scopeCurrent() && !revokedDevicesStore.has(deviceId)
        && presenceUnavailableVerdictsRef.current.get(deviceId)?.kind !== 'disabled') catalogRefresh.notify(deviceId, 'groups');
    };
    const offFrame = client.onFrame((env) => {
      if (env.kind === 'push' && env.src) lowPriorityReadGates.get(client)?.notePeerPush(env.src);
      if (env.kind === 'push' && env.src && (env.payload as { channel?: unknown } | undefined)?.channel === 'maker:new-maker-draft:changed') {
        readInvokeDeduplicatorFor(client).invalidate(env.src, 'maker:get-new-maker-defaults');
      }
      return routeFrameMeasured(env, {
      connectionEpochFor,
      accountGeneration: currentAccountGenerationRef.current,
      currentDataOwnerId: currentDataOwnerIdRef.current,
      onAccessRevoked: (deviceId) => {
        forgetMobilePrReadSupportForDevice(deviceId);
        resetMobilePrPushOwnerFence(deviceId);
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
        removeMobileDeviceProjectImports(deviceId);
        remoteSubscribedTopicsRef.current.delete(deviceId);
        forcedPeerRecoveryIntentRef.current.cancel(deviceId);
        peerRecoverySchedulerRef.current?.cancel(deviceId);
        for (const listener of remoteVoiceCallHostDisconnectedListeners) listener(deviceId);
        for (const listener of remoteTerminalHostDisconnectedListeners) listener(deviceId);
      },
      onLinkClosed: (deviceId, reason) => {
        forgetMobilePrReadSupportForDevice(deviceId);
        resetMobilePeer(deviceId);
        remoteSessionStore.setOrcaWorkerActivityHost(deviceId, false);
        if (isSharedTaskPeer(deviceId)) {
          if (reason === 'shutdown' || reason === 'toggle-off' || reason === 'user') {
            sharedTaskOfflinePeersRef.current.add(deviceId);
          }
          bumpAvailabilityVersion();
        }
        if (reason === 'transport-timeout') catalogRefresh.suspend(deviceId);
        else catalogRefresh.cancel(deviceId);
        resetRemoteProjectOrderPushFence(deviceId);
        resetMobilePrPushOwnerFence(deviceId);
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
          peerCloseEpochsRef.current.set(deviceId, (peerCloseEpochsRef.current.get(deviceId) ?? 0) + 1);
          for (const listener of remoteVoiceCallHostDisconnectedListeners) listener(deviceId);
          for (const listener of remoteTerminalHostDisconnectedListeners) listener(deviceId);
        }
        if (reason === 'transport-timeout') {
          const shouldRecover = requestForcedPeerRecovery(client, deviceId);
          markRemoteResponseEvidence(deviceId);
          const restored = publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => (
            reconcileAvailabilityAfterInboundFrame(
              availabilityByDevice,
              presencePendingRecoveryDeviceIdsRef.current,
              presenceUnavailableVerdictsRef.current,
              deviceId,
            )
          ));
          if (restored) {
            resetControlledPluginEnginesBackoff(deviceId);
            invalidatePluginEnginesCache(deviceId);
            invalidateControlledPluginEnginesCache(deviceId);
          }
          clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
          if (shouldRecover) void rehydrate(deviceId);
          else catalogRefresh.wake(deviceId);
        } else {
          sessionUpgrade?.cancelPeer(deviceId);
          forcedPeerRecoveryIntentRef.current.cancel(deviceId);
          deferredAliasReadsRef.current.delete(deviceId);
        }
      },
      onProjectAliasesChanged: (deviceId, ownerStamp) => refreshProjectAliasesForClient(client, deviceId, true, ownerStamp),
      onProviderChanged: (deviceId) => {
        const topicFreeLink = !isScopedPeer(deviceId) && openLinkInFlightRef.current.has(deviceId)
          && !registryRef.current.hasTopic(deviceId, 'sessions');
        catalogRefresh.notify(deviceId, topicFreeLink ? 'observed' : 'catalog', 'provider-push');
        notifyProviderGroupsChanged(deviceId);
      },
      onProviderGroupChanged: (deviceId) => {
        notifyProviderGroupsChanged(deviceId);
      },
      onProviderShareCatalogChanged: (deviceId) => {
        invalidateControlledPluginEnginesCache(deviceId);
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
    });
    });
    const offBeforeLink = client.onReliableFrameBeforeLink((deviceId) => {
      invalidatePeerLinkState(
        deviceId,
        openLinkInFlightRef.current,
        remoteSubscribedTopicsRef.current,
        noteSessionLiveStreamsInterrupted,
      );
      const shouldRecover = requestForcedPeerRecovery(client, deviceId);
      markRemoteResponseEvidence(deviceId);
      sharedTaskOfflinePeersRef.current.delete(deviceId);
      const restored = publishPresenceAvailabilityMutation(deviceId, (availabilityByDevice) => (
        reconcileAvailabilityAfterInboundFrame(
          availabilityByDevice,
          presencePendingRecoveryDeviceIdsRef.current,
          presenceUnavailableVerdictsRef.current,
          deviceId,
        )
      ));
      if (restored) {
        resetControlledPluginEnginesBackoff(deviceId);
        invalidatePluginEnginesCache(deviceId);
        invalidateControlledPluginEnginesCache(deviceId);
      }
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
      catalogRefresh.wake(deviceId);
      if (!reconciled) {
        return;
      }

      clearOnePresenceWipeTimer(presenceWipeTimersRef.current, deviceId);
      resetControlledPluginEnginesBackoff(deviceId);
      invalidatePluginEnginesCache(deviceId);
      invalidateControlledPluginEnginesCache(deviceId);
      void rehydrate(deviceId);
    });

    const offRecoveryFocus = subscribeRecoveryFocus((deviceId, sessionId) => {
      if (getEffectiveAppState() !== 'active' || !scopeCurrent()) return;
      lowPriorityReadGateFor(client).noteTaskFocus(deviceId,
        () => getEffectiveAppState() === 'active' && isFocusedRecoverySession(sessionId, deviceId),
        () => openLinkInFlightRef.current.get(deviceId)?.pending === true);
      if (!unresponsiveDevicesStore.has(deviceId) || isScopedPeer(deviceId) || !canUsePeerData(client, deviceId) || revokedDevicesStore.has(deviceId)
        || localNetworkStore.getSnapshot().status === 'unavailable'
        || client.isOutboundExplicitlyClosed(deviceId) || presenceAvailableByDeviceRef.current.get(deviceId) === false
        || rehydrateSuppressedDeviceIds.has(deviceId) || peerRecoverySchedulerRef.current?.getSnapshot(deviceId).phase === 'running') return;
      if (expediteDeviceResponsivenessProbe(deviceId, { preserveBackoff: true, minIntervalMs: 10_000 })) {
        void rehydrateWithClient(client, deviceId);
      }
    });
    const offRevoked = revokedDevicesStore.subscribe(() => {
      for (const deviceId of revokedDevicesStore.getSnapshot()) deferredAliasReadsRef.current.delete(deviceId);
    });
    let lastUnresponsiveSnapshot = unresponsiveDevicesStore.getSnapshot();
    const offUnresponsive = unresponsiveDevicesStore.subscribe(() => {
      const next = unresponsiveDevicesStore.getSnapshot();
      const changedDeviceIds = new Set<string>();
      const recoveredDeviceIds = new Set<string>();
      for (const deviceId of next) {
        if (!lastUnresponsiveSnapshot.has(deviceId)) changedDeviceIds.add(deviceId);
      }
      for (const deviceId of lastUnresponsiveSnapshot) {
        if (!next.has(deviceId)) {
          changedDeviceIds.add(deviceId);
          recoveredDeviceIds.add(deviceId);
        }
      }
      lastUnresponsiveSnapshot = next;
      for (const deviceId of changedDeviceIds) {
        if (recoveredDeviceIds.has(deviceId)) {
          resetControlledPluginEnginesBackoff(deviceId);
          invalidatePluginEnginesCache(deviceId);
          invalidateControlledPluginEnginesCache(deviceId);
        }
        void rehydrate(deviceId);
      }
    });

    const releaseHeavyTopics = (): Promise<void>[] => {
      const releases: Promise<void>[] = [];
      for (const plan of registryRef.current.snapshot()) {
        const heavy = plan.topics.filter((topic) => topic.startsWith(SESSION_TOPIC_PREFIX));
        if (heavy.length === 0) continue;
        markRemoteTopicsUnsubscribed(remoteSubscribedTopicsRef.current, plan.deviceId, heavy);
        subscriptionWaits.forget(plan.deviceId, heavy);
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
      stop: () => client.stop({ retainResultCache: true }),
      isHeld: () => backgroundHoldsRef.current > 0,
      canKeepAlive: () => client.hasOnlineConnection() && supportsExpiringBackgroundWork(),
      shortKeepAliveMs: BACKGROUND_SHORT_KEEPALIVE_MS,
      beginKeepAliveLease: (maxMs, leaseOptions) => beginExpiringBackgroundWork(maxMs, {
        name: 'cindy.connection-keepalive',
        onExpiring: leaseOptions.onExpiring,
      }),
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
      report: (event) => {
        mobileDebugLog('debug', 'device-link', 'background lifecycle', event);
        if (event.phase === 'stop' && event.reason === 'suspended') {
          resetAfterSuspendOnce();
        }
      },
    });
    backgroundConnectionRef.current = backgroundConnection;
    const initialAppState = getEffectiveAppState();
    let wasActiveBeforeBackground = initialAppState === 'active';
    if (initialAppState) {
      noteAppLifecycleState(initialAppState);
      setMobileAppForegroundForPluginEngines(initialAppState === 'active');
    }
    let wasBackground = AppState.currentState === 'background';
    let refreshNetworkState: () => number | null = () => null;
    const sub = subscribeAppForegroundState((next) => {
      noteAppLifecycleState(next);
      if (next === 'background') wasBackground = true;
      setMobileAppForegroundForPluginEngines(next === 'active', {
        resumedFromBackground: next === 'active' && wasBackground,
      });
      if (next === 'active') wasBackground = false;
      if (next === 'active') {
        wasActiveBeforeBackground = true;
        if (cellularConnected) protectCellularRecovery();
        else if (isRecoveringTaskScreen()) lowPriorityReadGateFor(client).beginTaskRecovery();
        const refreshRevision = refreshNetworkState();
        diagnostics.foreground();
        const resumingFromBackground = backgroundReleaseInFlightRef.current;
        backgroundReleaseInFlightRef.current = false;
        setReadRecoveryForegroundVersion(version => version + 1);
        backgroundConnection.active();
        for (const check of pendingOpenChecks) check();
        if (client.getStatus() === 'online') {
          foregroundRecoveryNetworkRevision = refreshRevision;
          recoverNetwork(true);
        } else {
          foregroundRecoveryNetworkRevision = null;
        }
        if (sessionUpgrade && sessionLinks) {
          sessionUpgrade.noteForeground();
          for (const snap of routed.getPeerLinkSnapshots()) {
            if (!isScopedPeer(snap.deviceId) && sessionLinks.available(snap.deviceId) && !sessionLinks.ownsOutbound(snap.deviceId)) {
              sessionUpgrade.noteSessionReady(snap.deviceId);
            }
          }
        }
        for (const deviceId of unresponsiveDevicesStore.getSnapshot()) {
          if (sessionLinks?.available(deviceId)) {
            expediteDeviceResponsivenessProbe(deviceId, { preserveBackoff: true });
          } else if (resumingFromBackground) {
            expediteDeviceResponsivenessProbe(deviceId, {
              preserveBackoff: true,
              minIntervalMs: 30_000,
            });
          }
        }
        restorePendingReplyLinks(client, resumingFromBackground);
        void rehydrate();
        if (resumingFromBackground) {
          for (const plan of registryRef.current.snapshot()) {
            if (plan.topics.includes('sessions')) refreshProjectAliasesForClient(client, plan.deviceId);
          }
        }
      }
      if (next === 'background') {
        const allowShortKeepAlive = wasActiveBeforeBackground;
        wasActiveBeforeBackground = false;
        enterBackground(allowShortKeepAlive);
        void reconcileForegroundStateFromNative('appstate-background', { force: true });
      }
    });
    function enterBackground(allowShortKeepAlive: boolean) {
      foregroundRecoveryNetworkRevision = null;
      diagnostics.background();
      backgroundReleaseInFlightRef.current = true;
      backgroundReleaseGenerationRef.current += 1;
      sessionUpgrade?.noteBackground();
      peerReconnectWaits.notify();
      suspendRemoteProjectAliases();
      markPluginResultCardCacheStaleForDevice();
      peerRecoverySchedulerRef.current?.pause();
      backgroundConnection.background({ allowShortKeepAlive });
      void rehydrateWithClient(client);
    }
    if (getEffectiveAppState() === 'background') {
      wasActiveBeforeBackground = false;
      enterBackground(false);
      void reconcileForegroundStateFromNative('device-link-init', { force: true });
    }

    let networkSubscription: { remove(): void } | undefined;
    let previousNetwork: NetworkState | undefined;
    let lastNetworkHandledAt = -Infinity;
    const IDENTICAL_PASSIVE_NETWORK_COOLDOWN_MS = 60_000;
    void import('expo-network').then(({ addNetworkStateListener, getNetworkStateAsync }) => {
      if (disposed) return;
      let networkRevision = 0;
      const onNetworkState = (network: NetworkState, explicit = false, explicitRevision?: number) => {
        if (disposed) return;
        networkRevision += 1;
        const urgent = previousNetwork !== undefined && (
          previousNetwork.type !== network.type
          || previousNetwork.isConnected !== network.isConnected
          || previousNetwork.isInternetReachable !== network.isInternetReachable
        );
        const sameAsPrevious = previousNetwork !== undefined && !urgent;
        const now = Date.now();
        if (sameAsPrevious && !explicit && now - lastNetworkHandledAt < IDENTICAL_PASSIVE_NETWORK_COOLDOWN_MS) {
          if (network.type === 'UNKNOWN' && network.isConnected === true && network.isInternetReachable !== false) {
            inspectLocalIpRoute({ triggerRecovery: true, now });
          }
          return;
        }
        const matchedForegroundRevision = explicit
          && explicitRevision !== undefined
          && explicitRevision === foregroundRecoveryNetworkRevision;
        if (matchedForegroundRevision) {
          foregroundRecoveryNetworkRevision = null;
        }
        const recentlyRecoveredOnForeground = matchedForegroundRevision
          && client.getStatus() === 'online'
          && sameAsPrevious
          && !networkPathChanged;
        lastNetworkHandledAt = now;
        const reportedType = diagnosticNetworkType(network);
        cellularConnected = reportedType === 'CELLULAR' && network.isConnected === true && network.isInternetReachable !== false;
        if (urgent) protectCellularRecovery();
        localNetworkStore.update(network);
        if (localNetworkStore.getSnapshot().status === 'unavailable') {
          resetDeviceResponsivenessTracking();
        }
        previousNetwork = network;
        const effectiveAppState = getEffectiveAppState();
        mobileDebugLog('debug', 'device-link', 'network path notification', {
          type: reportedType,
          ...(reportedType !== network.type ? { reportedBy: 'native-interface' } : {}),
          connected: network.isConnected,
          reachable: network.isInternetReachable,
          appState: AppState.currentState,
          ...(effectiveAppState !== AppState.currentState ? { effectiveAppState } : {}),
          urgent,
        });
        if (effectiveAppState === 'background' && network.isConnected === true) {
          void reconcileForegroundStateFromNative('network-path');
        }
        if (!network.type || network.type === 'UNKNOWN') {
          if (effectiveAppState === 'active' && !recentlyRecoveredOnForeground) {
            client.notifyNetworkChanged({ urgent });
          }
          if (network.type === 'UNKNOWN' && network.isConnected === true && network.isInternetReachable !== false) {
            inspectLocalIpRoute({ triggerRecovery: true, force: explicit, now });
          }
          return;
        }
        if (network.isConnected === false) {
          networkPathChanged = true;
          backgroundConnection.noteConnectionLost();
        }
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
        if (recentlyRecoveredOnForeground) return;
        recoverNetwork(urgent);
      };
      networkSubscription = addNetworkStateListener((network) => onNetworkState(network, false));
      refreshNetworkState = () => {
        if (typeof getNetworkStateAsync !== 'function') return null;
        const revision = ++networkRevision;
        void getNetworkStateAsync().then((network) => {
          if (!disposed && revision === networkRevision) onNetworkState(network, true, revision);
        }).catch(() => { });
        return revision;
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
      offRecoveryFocus();
      offUnresponsive();
      offRevoked();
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
      lowPriorityReadGates.get(client)?.dispose();
      client.stop();
      offSessionUpgradeProgress();
      offSessionUpgradeAccepted();
      sessionUpgrade?.dispose();
      if (sessionUpgradeRef.current === sessionUpgrade) sessionUpgradeRef.current = null;
      if (sessionLinksRef.current === sessionLinks) sessionLinksRef.current = null;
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
      deferredAliasReadsRef.current.clear();
      presenceAvailableByDeviceRef.current.clear();
      latestPresenceByDeviceRef.current.clear();
      resetPresenceAvailabilityEpochs(presenceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(deviceAvailabilityEpochsRef.current);
      resetPresenceAvailabilityEpochs(remoteResponseEvidenceEpochs);
      presencePendingRecoveryDeviceIdsRef.current.clear();
      presenceUnavailableVerdictsRef.current.clear();
      reconnectingPeersRef.current.clear();
      unconfirmedOfflineRef.current.clear();
      sharedTaskOfflinePeersRef.current.clear();
      resetMobilePrReadSupportCache();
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
    recoverLinkBeforeSend,
    requestForcedPeerRecovery,
    readDeviceList,
    refreshProjectAliasesForClient,
    sendOpenLinkOnce,
    sendTrackedSubscribe,
  ]);

  const waitForReconnectingPeer = useCallback((deviceId: string) => {
    const client = clientRef.current;
    if (!client || !isPeerReconnecting(deviceId)) return;
    syncReconnectingPeer(deviceId);
    const remainingMs = peerReconnectRemainingMs(deviceId);
    if (remainingMs <= 0) return;
    const owner = getMobileAuthOwner();
    const closeEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
    const sameLink = () => clientRef.current === client && isMobileAuthOwnerCurrent(owner);
    const pausedInBackground = () => backgroundReleaseInFlightRef.current && backgroundHoldsRef.current === 0;
    const wasClosed = () => (userCloseEpochsRef.current.get(deviceId) ?? 0) !== closeEpoch;
    const assertLinkScope = captureLinkScope(client, deviceId);
    const ready = peerReconnectWaits.wait(deviceId, () => sameLink() && !wasClosed() && isPeerReconnecting(deviceId), remainingMs);
    const assertCurrent = () => {
      if (!sameLink() || pausedInBackground()) throw new DeviceLinkError('NOT_CONNECTED', 'link changed while the computer was reconnecting');
      if (wasClosed()) throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed while the computer was reconnecting');
    };
    return { ready, assertCurrent, assertLinkScope };
  }, [captureLinkScope, isPeerReconnecting, peerReconnectRemainingMs, peerReconnectWaits, syncReconnectingPeer]);
  useEffect(() => subscribeMobileAuthOwner(() => peerReconnectWaits.notify()), [peerReconnectWaits]);

  const openLink = useCallback(
    (deviceId: string) => withDeviceRequestFailure(deviceId, async () => {
      registryRef.current.trackOpenLink(deviceId);
      const reconnect = waitForReconnectingPeer(deviceId);
      if (reconnect) {
        await reconnect.ready;
        reconnect.assertCurrent();
        reconnect.assertLinkScope();
      }
      return sendOpenLinkOnce(
        requireClient(clientRef.current),
        deviceId,
        false,
        false,
        false,
        false,
        reconnect ? NEEDS_FOREGROUND_OR_HOLD : undefined,
      ).request;
    }),
    [sendOpenLinkOnce, waitForReconnectingPeer],
  );

  const reopenLink = useCallback(
    (deviceId: string) => withDeviceRequestFailure(deviceId, async () => {
      registryRef.current.trackOpenLink(deviceId);
      const reconnect = waitForReconnectingPeer(deviceId);
      if (reconnect) {
        await reconnect.ready;
        reconnect.assertCurrent();
        reconnect.assertLinkScope();
      }
      return sendOpenLinkOnce(
        requireClient(clientRef.current),
        deviceId,
        false,
        true,
        false,
        false,
        reconnect ? NEEDS_FOREGROUND_OR_HOLD : undefined,
      ).request;
    }),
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
    endRemoteAccess(deviceId);
    forgetMobilePrReadSupportForDevice(deviceId);
    sessionUpgradeRef.current?.cancelPeer(deviceId);
    for (const listener of userCloseListeners.current.get(deviceId) ?? []) listener();
    resetMobilePeer(deviceId);
    remoteSessionStore.setOrcaWorkerActivityHost(deviceId, false);
    registryRef.current.untrackOpenLink(deviceId);
    forcedPeerRecoveryIntentRef.current.cancel(deviceId);
    deferredAliasReadsRef.current.delete(deviceId);
    openLinkInFlightRef.current.delete(deviceId);
    clientRef.current?.closeLink(deviceId, 'user');
    peerReconnectWaits.notify(deviceId);
  }, [peerReconnectWaits]);

  const prepareViewPackageLink = useCallback(async (deviceId: string, preSend: () => void, onClose: () => void): Promise<MobileViewPackageLink | undefined> => {
    if (isScopedPeer(deviceId)) return;
    const client = requireClient(clientRef.current);
    await recoverLinkBeforeSend(client, deviceId, preSend);
    preSend();
    const connection = client.connectionFor(deviceId);
    if (client.hasPeerViewPackageSupport?.(deviceId) !== true) return;
    const generation = client.getPeerLinkGeneration(deviceId);
    const revocation = revokedDevicesStore.getRevocationToken(deviceId);
    const assertCurrent = () => {
      preSend();
      if (clientRef.current !== client || connection !== client.connectionFor(deviceId) ||
          revokedDevicesStore.has(deviceId) || revokedDevicesStore.getRevocationToken(deviceId) !== revocation ||
          generation !== client.getPeerLinkGeneration(deviceId) || client.hasPeerViewPackageSupport?.(deviceId) !== true ||
          (connection.getStatus() !== 'online' && !connection.hasOfflineDirectPath(deviceId))) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'view package link changed');
      }
    };
    assertCurrent();
    const check = () => {
      try { assertCurrent(); } catch { onClose(); }
    };
    const disposers = [
      onUserClose(deviceId, onClose),
      subscribeMobileAuthOwner(check),
      revokedDevicesStore.subscribe(check),
      client.onPeerRouteStateChanged(change => { if (change.deviceId === deviceId) check(); }),
      connection.onStatusChange(check),
      connection.onPeerPathChanged(change => { if (change.deviceId === deviceId) check(); }),
      connection.onPeerTransportReset(change => { if (change.deviceId === deviceId) onClose(); }),
      connection.onFrame(env => {
        handlePeerLinkCloseFrame(env, peer => { if (peer === deviceId) onClose(); });
      }),
    ];
    return {
      assertCurrent,
      invoke: (sessionId, operation, requestTimeoutMs, cancelBeforeWrite) => {
        assertCurrent();
        return sendInvokeWithAccessHandling(client, deviceId, MCP_APPS_INVOKE, [sessionId, operation], {
          preSend: assertCurrent, noResultCache: true, requestTimeoutMs, cancelBeforeWrite,
        });
      },
      dispose: () => disposers.forEach(dispose => dispose()),
    };
  }, [onUserClose, recoverLinkBeforeSend]);

  const historyOffer = useCallback((client: PeerLinks, deviceId: string, sessionId: string) => {
    if (clientRef.current !== client || !isFocusedRecoverySession(sessionId, deviceId)
      || revokedDevicesStore.has(deviceId) || !canUsePeerData(client, deviceId)) return;
    return historyOffers.current.read(client, deviceId, userCloseEpochsRef.current.get(deviceId) ?? 0,
      revokedDevicesStore.getRevocationToken(deviceId));
  }, []);

  const watchHistorySession = useCallback((deviceId: string, sessionId: string, ready: () => void) => {
    const client = clientRef.current;
    if (!client?.canReadFocusedHistory || !historyOffer(client, deviceId, sessionId)) return () => {};
    const focus = recoveryFocusToken();
    let fired = false;
    const check = (id: string) => {
      if (id !== deviceId || fired || focus !== recoveryFocusToken() || !historyOffer(client, deviceId, sessionId)
        || !client.canReadFocusedHistory?.(deviceId, sessionId)) return;
      fired = true;
      ready();
    };
    const off = client.onPeerSendProgress(check);
    check(deviceId);
    return off;
  }, [historyOffer]);

  const invoke = useCallback(async <T,>(
    deviceId: string,
    channel: string,
    args: unknown[] = [],
    opts?: DeviceLinkInvokeOptions,
  ) => {
    const evidence = invokeSendEvidence(opts);
    const latestSession = !opts?.background && typeof args[0] === 'string' && isLatestHistoryRead({ channel, args })
      ? args[0] : undefined;
    const recoveryClient = clientRef.current;
    const finishLatest = latestSession && recoveryClient && isFocusedRecoverySession(latestSession, deviceId)
      ? lowPriorityReadGates.get(recoveryClient)?.captureLatestRead() : undefined;
    const tail = latestSession ? sessionOpenFor(deviceId, latestSession)?.request() : undefined;
    const { onRequestWritten, viaTransport } = evidence;
    const reconnect = waitForReconnectingPeer(deviceId);
    const focusAtStart = latestSession ? recoveryFocusToken() : undefined;
    const historyAccess = latestSession && !isScopedPeer(deviceId) ? {
      owner: getMobileAuthOwner(), revocation: revokedDevicesStore.getRevocationToken(deviceId),
      closeEpoch: userCloseEpochsRef.current.get(deviceId) ?? 0,
    } : undefined;
    const checkHistoryAccess = () => {
      if (!historyAccess) return;
      if (revokedDevicesStore.has(deviceId) || revokedDevicesStore.getRevocationToken(deviceId) !== historyAccess.revocation) {
        throw new DeviceLinkError('ACCESS_REVOKED', 'history authorization changed');
      }
      if (!isMobileAuthOwnerCurrent(historyAccess.owner) || (userCloseEpochsRef.current.get(deviceId) ?? 0) !== historyAccess.closeEpoch) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'history link changed');
      }
    };
    let earlyHistoryClient: PeerLinks | undefined;
    const preSend = () => {
      checkHistoryAccess();
      if (earlyHistoryClient && (focusAtStart !== recoveryFocusToken() || !latestSession || !historyOffer(earlyHistoryClient, deviceId, latestSession)
        || getEffectiveAppState() !== 'active' || backgroundReleaseInFlightRef.current)) {
        throw new DeviceLinkError('LINK_NOT_OPEN', 'history recovery changed');
      }
      reconnect?.assertCurrent();
      if (opts?.cancelWhileQueued?.aborted) throw opts.cancelWhileQueued.reason;
      if (
        backgroundReleaseInFlightRef.current && backgroundHoldsRef.current === 0
        && (channel === 'local-db:sessions:list' || isMakerSessionListRead(channel))
        && !isScopedPeer(deviceId)
        && getEffectiveAppState() === 'background'
      ) {
        throw new DeviceLinkError('NOT_CONNECTED', 'List refresh paused in background');
      }
      if (presenceAvailableByDeviceRef.current.get(deviceId) === false) {
        throw new DeviceLinkError(unavailablePeerCode(deviceId), 'remote device is unavailable');
      }
      opts?.preSend?.();
    };
    try {
      if (reconnect) await reconnect.ready;
      preSend();
      reconnect?.assertLinkScope();
      const client = requireClient(clientRef.current);
      const recoverHistory = async <R,>(wait: () => Promise<R>, recovered: (offer: LinkAcceptPayload) => R): Promise<R> => {
        if (!latestSession || !client.canReadFocusedHistory || focusAtStart !== recoveryFocusToken()) return wait();
        const known = historyOffer(client, deviceId, latestSession);
        if (!known) return wait();
        const use = (offer: LinkAcceptPayload) => {
          earlyHistoryClient = client;
          return recovered(offer);
        };
        if (client.canReadFocusedHistory(deviceId, latestSession)) return use(known);
        let off: (() => void) | undefined;
        try {
          const available = new Promise<{ offer: LinkAcceptPayload }>(resolve => {
            off = watchHistorySession(deviceId, latestSession, () => {
              const offer = historyOffer(client, deviceId, latestSession);
              if (offer) resolve({ offer });
            });
          });
          const result = await Promise.race([available, wait().then(value => ({ value }))]);
          return 'offer' in result ? use(result.offer) : result.value;
        } finally { off?.(); }
      };
      const send = (requestChannel = channel, requestArgs = args, check = preSend) => invokeWithHistoryViewCapability(
        requestChannel,
        async () => {
          reconnect?.assertCurrent();
          const accepted = await recoverHistory(async () => {
            const tracked = sendOpenLinkOnce(
              client,
              deviceId,
              false,
              false,
              false,
              false,
              reconnect ? NEEDS_FOREGROUND_OR_HOLD : undefined,
            );
            const offer = await tracked.request;
            if (clientRef.current !== client || !isCurrentOpenLink(deviceId, tracked)) {
              throw new DeviceLinkError('NOT_CONNECTED', 'history link was superseded');
            }
            return offer;
          }, offer => offer);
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
          if (isBestEffortTeardownInvoke(requestChannel, requestArgs)) {
            if (client.needsLinkRecovery(deviceId)) {
              throw new DeviceLinkError('LINK_NOT_OPEN', 'cleanup requires an existing link');
            }
          } else {
            await recoverHistory(() => recoverLinkBeforeSend(client, deviceId, check), () => undefined);
          }
          return sendInvokeWithAccessHandling<T>(client, deviceId, requestChannel, requestArgs, {
            cancelWhileQueued: opts?.cancelWhileQueued, playbackDemand: opts?.playbackDemand, onQueued: tail?.queued,
            beforeDispatch: tail?.dispatch, preSend: check, background: opts?.background, noResultCache: opts?.noResultCache,
            requestTimeoutMs: opts?.requestTimeoutMs, onRequestWritten, viaTransport, requireConnected: opts?.requireConnected,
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
      assertMobilePrReadAllowed(deviceId, channel);
      if (channel === 'maker:apply-new-maker-draft-pref' || channel === 'maker:apply-new-maker-worktree-pref' || channel === 'maker:set-session-model-pref') {
        readInvokeDeduplicatorFor(client).invalidate(deviceId, 'maker:get-new-maker-defaults');
      }
      if (client !== recoveryClient) finishLatest?.(false);
      else finishLatest?.sending();
      const lowPriority = opts?.background !== false && isLowPriorityRead(channel, args);
      const execute = () => channel === GOAL_STATUS_CHANNEL
        ? (async () => {
            if (!isScopedPeer(deviceId)) {
              await recoverLinkBeforeSend(client, deviceId, preSend);
              let waitedOpen: object | undefined;
              const closeEpoch = userCloseEpochsRef.current.get(deviceId) ?? 0;
              for (;;) {
                const pendingOpen = openLinkInFlightRef.current.get(deviceId);
                if (!pendingOpen?.pending || pendingOpen === waitedOpen) break;
                waitedOpen = pendingOpen;
                await pendingOpen.request.catch(() => undefined);
                preSend();
                if (clientRef.current !== client) throw new DeviceLinkError('NOT_CONNECTED', 'link changed');
                if ((userCloseEpochsRef.current.get(deviceId) ?? 0) !== closeEpoch
                  || client.isOutboundExplicitlyClosed(deviceId)) {
                  throw new DeviceLinkError('LINK_NOT_OPEN', 'link closed');
                }
              }
            }
            return readGoalStatus(client, deviceId, send);
          })()
        : runMobilePrReadWithSupportCache(deviceId, channel, send);
      const canCoalesce = !(opts?.preSend || opts?.onRequestWritten || opts?.onNotSent);
      const runGated = () => lowPriority
        ? lowPriorityReadGateFor(client).run(
          canCoalesce ? JSON.stringify([deviceId, channel, args, opts?.background ?? null]) : null,
          execute,
          { deviceId, channel },
        )
        : execute();
      const result = canCoalesce && isDeduplicatedReadInvoke(channel)
        ? await readInvokeDeduplicatorFor(client).run(deviceId, channel, args, runGated, { noResultCache: opts?.noResultCache })
        : await runGated();
      checkHistoryAccess();
      if (historyAccess && clientRef.current !== client) throw new DeviceLinkError('NOT_CONNECTED', 'history client changed');
      finishLatest?.(!!latestSession && isFocusedRecoverySession(latestSession, deviceId));
      tail?.response();
      if (channel === 'local-db:sessions:list') {
        refreshProjectAliasesForClient(client, deviceId, false, undefined, REMOTE_PROJECT_ALIASES_PASSIVE_FRESH_MS);
      }
      return result;
    } catch (error) {
      finishLatest?.(false);
      evidence.failed();
      checkHistoryAccess();
      noteDeviceRequestFailure(deviceId, error);
      throw error;
    }
  }, [historyOffer, watchHistorySession, refreshProjectAliasesForClient, sendOpenLinkOnce, recoverLinkBeforeSend, isCurrentOpenLink, waitForReconnectingPeer, noteSharedTaskPeerOffline]);

  const subscribe = useCallback(async (owner: string, deviceId: string, topics: string[], options?: SubscriptionOptions) => {
    topics = sharedTaskTopics(deviceId, topics);
    registryRef.current.trackSubscribe(owner, deviceId, topics, options);
    await withDeviceRequestFailure(deviceId, async () => sendTrackedSubscribe(
      requireClient(clientRef.current),
      deviceId,
      normalizeDeviceLinkTopics(topics),
    ));
  }, [sendTrackedSubscribe]);

  const unsubscribe = useCallback(async (owner: string, deviceId: string, topics: string[]) => {
    topics = sharedTaskTopics(deviceId, topics);
    const released = registryRef.current.untrackSubscribe(owner, deviceId, topics);
    const releasedSet = new Set<string>(released);
    const staleUnheld = topics.filter((topic) =>
      isDeviceLinkTopic(topic) && !releasedSet.has(topic) && !registryRef.current.hasTopic(deviceId, topic));
    const toSend = normalizeDeviceLinkTopics([...new Set([...released, ...staleUnheld])]);
    remoteSubscribedTopicsRef.current.release(deviceId, released);
    subscriptionWaits.forget(deviceId, released);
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
  }, [connectionEpochFor, subscriptionWaits]);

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
  const isDeviceConnectionSlow = useCallback((deviceId: string): boolean => (
    isMobileAgentNetPeerSlow(deviceId)
      && !revokedDevicesStore.has(deviceId)
      && getPresenceAvailability(deviceId) !== false
      && clientRef.current?.isLinkReady(deviceId) !== true
  ), [getPresenceAvailability]);

  const getPresenceSnapshots = useCallback((): readonly PresenceSnapshot[] => (
    Array.from(latestPresenceByDeviceRef.current.values())
  ), []);

  const getDevicePresenceEpoch = useCallback((deviceId: string): number => (
    capturePresenceAvailabilityEpoch(deviceAvailabilityEpochsRef.current, deviceId)
  ), []);

  const getReadRecoveryGeneration = useCallback((deviceId: string) => {
    const client = clientRef.current;
    if (!client || !canUsePeerData(client, deviceId) || revokedDevicesStore.has(deviceId)
      || unresponsiveDevicesStore.has(deviceId)
      || client.isOutboundExplicitlyClosed(deviceId) || presenceAvailableByDeviceRef.current.get(deviceId) === false) return undefined;
    return JSON.stringify([connectionEpochFor(deviceId), getDevicePresenceEpoch(deviceId)]);
  }, [connectionEpochFor, getDevicePresenceEpoch]);
  useMobileRemoteReadRecovery(invoke, getReadRecoveryGeneration,
    JSON.stringify([status, connectionEpoch, crossAccountState.status, crossAccountState.connectionEpoch, availabilityVersion, readRecoveryForegroundVersion]), openLink);

  useEffect(() => {
    const recover = () => recoverQueueEditUnlocks(deviceId => {
      const generation = getReadRecoveryGeneration(deviceId);
      return generation === undefined ? undefined : JSON.stringify([generation, readRecoveryForegroundVersion]);
    }, invoke, openLink);
    recover();
    const stopUnresponsive = unresponsiveDevicesStore.subscribe(recover);
    const stopOwner = subscribeMobileAuthOwner(recover);
    return () => {
      stopUnresponsive();
      stopOwner();
    };
  }, [getReadRecoveryGeneration, invoke, openLink, status, connectionEpoch, crossAccountState.status,
    crossAccountState.connectionEpoch, availabilityVersion, readRecoveryForegroundVersion]);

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
  }, [connectionEpochFor, status, connectionIssue, availabilityVersion]);

  const getSubscriptionIdentity = useCallback(
    (deviceId: string, topics: readonly Topic[]) =>
      remoteSubscribedTopicsRef.current.identity(deviceId, sharedTaskTopics(deviceId, topics)),
    [],
  );

  const trackSubscriptionWait = useCallback((deviceId: string, requested: readonly Topic[]) => {
    const topics = sharedTaskTopics(deviceId, requested);
    const retriesSinceStart = subscriptionWaits.track(deviceId, topics);
    return (): SubscriptionWait | null => {
      const missing = topicsMissingRemoteAck(remoteSubscribedTopicsRef.current, deviceId, topics);
      const phase = subscriptionWaits.phase(
        deviceId,
        missing,
        (topic) => registryRef.current.hasTopic(deviceId, topic),
        () => ({
          linkOpening: openLinkInFlightRef.current.get(deviceId)?.pending === true,
          reconnecting: isPeerReconnecting(deviceId) && peerReconnectRemainingMs(deviceId) > 0,
          unresponsive: unresponsiveDevicesStore.has(deviceId),
          recovery: peerRecoverySchedulerRef.current?.getSnapshot(deviceId).phase ?? 'idle',
        }),
      );
      return phase && { phase, retryCount: retriesSinceStart(missing) };
    };
  }, [isPeerReconnecting, peerReconnectRemainingMs, subscriptionWaits]);

  const getPeerLinkIdentity = useCallback(
    (deviceId: string): WolPeerLinkIdentity | null => readWolPeerLinkIdentity(clientRef.current, deviceId),
    [],
  );

  const beginTaskSync = useCallback((deviceId: string, sessionId: string) => {
    const client = clientRef.current;
    if (!client) return;
    return lowPriorityReadGateFor(client).beginTaskSync(deviceId, () =>
      clientRef.current === client && getEffectiveAppState() === 'active' && isFocusedRecoverySession(sessionId, deviceId));
  }, []);

  const actionsValue = useMemo<DeviceLinkActionsValue>(() => ({
    beginBackgroundTransition,
    holdBackgroundConnection,
    getDeviceConnections,
    getConnectionEpoch: connectionEpochFor,
    getPeerLinkIdentity,
    getSubscriptionIdentity,
    trackSubscriptionWait,
    getPresenceAvailability,
    isDeviceConnectionSlow,
    getPresenceSnapshots,
    getDevicePresenceEpoch,
    readDeviceList,
    beginTaskSync,
    watchHistorySession,
    openLink,
    recoverWaitingPeer,
    reopenLink,
    getUserCloseEpoch,
    onUserClose,
    prepareViewPackageLink,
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
    trackSubscriptionWait,
    getPresenceAvailability,
    isDeviceConnectionSlow,
    getPresenceSnapshots,
    getDevicePresenceEpoch,
    readDeviceList,
    beginTaskSync,
    watchHistorySession,
    openLink,
    recoverWaitingPeer,
    reopenLink,
    getUserCloseEpoch,
    onUserClose,
    prepareViewPackageLink,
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

  const [stateStore] = useState<DeviceLinkStateStore>(() => createDeviceLinkStateStore({
    status,
    connectionEpoch,
    connectionIssue,
    sharedTaskAvailable,
    sharedTaskConnection,
    availabilityVersion,
    presenceVersion,
    rosterVersion,
    subscriptionVersion,
    recoveringDeviceIds,
    providerShareCatalogVersions,
    lastPresenceSnapshot,
    lastPresenceBatch,
    getConnectionState,
    getPresenceAvailability,
    getPresenceSnapshots,
    getDevicePresenceEpoch,
    getConnectionEpoch: connectionEpochFor,
    getSubscriptionIdentity,
  }));
  useLayoutEffect(() => {
    stateStore.publish({
      status,
      connectionEpoch,
      connectionIssue,
      sharedTaskAvailable,
      sharedTaskConnection,
      availabilityVersion,
      presenceVersion,
      rosterVersion,
      subscriptionVersion,
      recoveringDeviceIds,
      providerShareCatalogVersions,
      lastPresenceSnapshot,
      lastPresenceBatch,
      getConnectionState,
      getPresenceAvailability,
      getPresenceSnapshots,
      getDevicePresenceEpoch,
      getConnectionEpoch: connectionEpochFor,
      getSubscriptionIdentity,
    });
  }, [
    stateStore,
    status,
    connectionEpoch,
    connectionIssue,
    sharedTaskAvailable,
    sharedTaskConnection,
    crossAccountState,
    getConnectionState,
    getPresenceAvailability,
    getPresenceSnapshots,
    getDevicePresenceEpoch,
    connectionEpochFor,
    getSubscriptionIdentity,
    availabilityVersion,
    presenceVersion,
    rosterVersion,
    subscriptionVersion,
    recoveringDeviceIds,
    providerShareCatalogVersions,
    lastPresenceSnapshot,
    lastPresenceBatch,
  ]);

  const retainedDirectActive = [...new Set([...registryRef.current.deviceIds(),
    ...openLinkInFlightRef.current.keys(), ...remoteSubscribedTopicsRef.current.keys()])]
    .some(deviceId => !revokedDevicesStore.has(deviceId)
      && presenceAvailableByDeviceRef.current.get(deviceId) !== false
      && clientRef.current?.connectionFor(deviceId).peekOfflineDirectPath(deviceId));
  return <DeviceLinkActionsContext.Provider value={actionsValue}>
    <DeviceLinkStateStoreContext.Provider value={stateStore}>
      <DeviceLinkContext.Provider value={value}>
        <DirectLinkTransport key={`${auth.accountGeneration}:${relayRouteGeneration}:${agentNetPreferences.generation}`} bridge={directBridge}
          owner={`${auth.accountGeneration}:${relayRouteGeneration}`} enabled={auth.isAuthenticated && mobileAgentNetAllowsLegacy() && (status === 'online' || retainedDirectActive)} />
        {children}
      </DeviceLinkContext.Provider>
    </DeviceLinkStateStoreContext.Provider>
  </DeviceLinkActionsContext.Provider>;
}

function VisualMockDeviceLinkProvider({ children }: { children: ReactNode }) {
  const [value, setValue] = useState<DeviceLinkContextValue | null>(null);
  const stateStore = useMemo<DeviceLinkStateStore | null>(() => (
    value
      ? createDeviceLinkStateStore({
        status: value.status,
        connectionEpoch: value.connectionEpoch,
        connectionIssue: value.connectionIssue,
        sharedTaskAvailable: value.sharedTaskAvailable,
        sharedTaskConnection: value.sharedTaskConnection,
        availabilityVersion: value.availabilityVersion,
        presenceVersion: value.presenceVersion,
        rosterVersion: value.rosterVersion,
        subscriptionVersion: 0,
        recoveringDeviceIds: value.recoveringDeviceIds,
        providerShareCatalogVersions: value.providerShareCatalogVersions,
        lastPresenceSnapshot: value.lastPresenceSnapshot,
        lastPresenceBatch: value.lastPresenceBatch,
        getConnectionState: value.getConnectionState ?? (() => ({
          status: value.status,
          connectionEpoch: value.connectionEpoch,
          connectionIssue: value.connectionIssue,
        })),
        getPresenceAvailability: value.getPresenceAvailability,
        getPresenceSnapshots: value.getPresenceSnapshots,
        getDevicePresenceEpoch: value.getDevicePresenceEpoch,
        getConnectionEpoch: value.getConnectionEpoch,
        getSubscriptionIdentity: value.getSubscriptionIdentity,
      })
      : null
  ), [value]);
  useEffect(() => {
    let mounted = true;
    let unsubscribe: (() => void) | undefined;
    void import('@/debug/visualMock').then(async (mock) => {
      const context = await mock.prepareVisualMockDeviceLinkContext();
      if (!mounted) return;
      setValue(context);
      unsubscribe = mock.subscribeVisualPeerReconnect(() => setValue(mock.createVisualMockDeviceLinkContext()));
    });
    return () => {
      mounted = false;
      unsubscribe?.();
    };
  }, []);
  if (!value || !stateStore) return null;
  return <DeviceLinkActionsContext.Provider value={value}>
    <DeviceLinkStateStoreContext.Provider value={stateStore}>
      <DeviceLinkContext.Provider value={value}>{children}</DeviceLinkContext.Provider>
    </DeviceLinkStateStoreContext.Provider>
  </DeviceLinkActionsContext.Provider>;
}

type RouteFrameHandlers = {
  connectionEpochFor?: (deviceId: string) => number;
  accountGeneration?: number;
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

const routeFrameMeasured = timedStallWork('frameHandleMs', (env: Envelope, handlers: RouteFrameHandlers): void => {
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
});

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
  if (push.channel === 'maker:turn-change-set:updated') {
    if (!isScopedPeer(env.src)) {
      for (const listener of remoteTurnChangesUpdatedListeners) listener(env.src, push.payload);
    }
    return;
  }
  if (push.channel === TASK_ACTIVITY_SNAPSHOT) {
    if (!isScopedPeer(env.src)) receiveHostTaskActivity(env.src, push.payload);
    return;
  }
  if (push.channel === DL_VOICE_CALL_EVENT_CHANNEL) {
    if (!isScopedPeer(env.src)) {
      const payload = parseRemoteVoiceCallPushPayload(push.payload);
      if (payload) {
        for (const listener of remoteVoiceCallEventListeners) listener(env.src, payload);
      }
    }
    return;
  }
  if (push.channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL) {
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
  if (push.channel === COMPOSER_DRAFT_CHANGED_CHANNEL) {
    const parsed = parseComposerDraftChangedEvent(push.payload);
    if (parsed) {
      for (const listener of remoteComposerDraftChangedListeners) listener(env.src, parsed);
    }
    return;
  }
  if (push.channel === PROJECT_ALIASES_CHANGED_CHANNEL) {
    handlers.onProjectAliasesChanged?.(env.src, push.ownerStamp);
    for (const listener of remoteProjectAliasesChangedListeners) listener(env.src);
    return;
  }
  if (push.channel === PROJECT_IMPORTS_CHANGED_CHANNEL) {
    if (!isScopedPeer(env.src)) {
      const payload = push.payload as { jobs?: unknown } | undefined;
      applyMobileProjectImportsSnapshot(env.src, payload?.jobs ?? []);
      for (const listener of remoteProjectImportsChangedListeners) listener(env.src, push.payload);
    }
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
  if (push.channel === 'maker:bot-delegation:changed' || push.channel === 'maker:bot-direct-message:changed') {
    for (const listener of remoteBotChangedListeners) listener(env.src, push.channel, push.payload);
    return;
  }
  if (push.channel === PR_STATUS_CHANGED_CHANNEL) {
    if (
      !isScopedPeer(env.src)
      && handlers.accountGeneration !== undefined
      && acceptMobilePrPushOwnerStamp(env.src, push.ownerStamp, handlers.currentDataOwnerId)
    ) {
      const parsed = parsePushedPrStatusResult(push.payload);
      if (parsed) {
        applyHomeSessionPrStatus(String(handlers.accountGeneration), env.src, parsed);
      }
    }
    return;
  }
  if (push.channel === PR_REFS_CHANGED_CHANNEL) {
    if (
      !isScopedPeer(env.src)
      && handlers.accountGeneration !== undefined
      && acceptMobilePrPushOwnerStamp(env.src, push.ownerStamp, handlers.currentDataOwnerId)
    ) {
      const parsed = parsePrRefsChangedPayload(push.payload);
      if (parsed) {
        notifyHomeSessionPrInvalidation(String(handlers.accountGeneration), env.src, parsed.sessionId);
      }
    }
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
    dispatchFileBrowserWatchEvent(push.payload);
    return;
  }
  if (push.channel === DEVICE_LINK_VOICE_DICTIONARY_SNAPSHOT_CHANNEL) {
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
  remoteSessionStore.applyRemotePush(env.src, push.channel, push.payload,
    push.channel === 'maker:input:projection' ? handlers.connectionEpochFor?.(env.src) : undefined);
  if (push.channel === 'local-db:messages:created' && typeof historySessionId === 'string') {
    const { message } = push.payload as { message?: { clientId?: unknown } };
    if (typeof message?.clientId === 'string' && message.clientId.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX)) {
      for (const listener of remoteBotChangedListeners) listener(env.src, push.channel, push.payload);
    }
  }
  const patch = (push.payload as { patch?: { clearedAt?: unknown; pinnedAt?: unknown; status?: unknown; title?: unknown } } | null)?.patch;
  if (push.channel === 'local-db:sessions:patched'
    && (typeof patch?.title === 'string' || typeof patch?.status === 'string' || patch?.pinnedAt !== undefined
      || patch?.clearedAt !== undefined)) {
    for (const listener of remoteBotChangedListeners) listener(env.src, push.channel, push.payload);
  }
  if (historyView && push.channel === 'local-db:sessions:patched'
    && (patch?.status === 'deleted' || patch?.status === 'archived')) {
    historyView.setActive(false);
    historyView.reset();
  } else if (historyView && push.channel === 'local-db:sessions:patched' && typeof patch?.clearedAt === 'string') {
    remoteSessionStore.invalidateSessionMessageWindow(historySessionId as string, env.src);
    historyView.reset();
  } else if (historyView && push.channel === SESSION_SYNC_CHANNEL
    && (push.payload as { resyncRequired?: unknown } | null)?.resyncRequired === true) {
    historyView.noteRemoteChange();
  } else if (historyView && (
    push.channel === 'local-db:messages:created'
    || push.channel === 'maker:status-changed'
    || (push.channel === 'maker:interaction-dismissed'
      && push.payload !== null
      && typeof push.payload === 'object'
      && ('decision' in push.payload
        || (push.payload as { reason?: unknown }).reason === 'question_withdrawn'))
  )) {
    if (historyView.getSnapshot().ready || historyView.isReadingLatest()) historyView.invalidate();
    else historyView.noteRemoteChange();
  } else if (historyView && push.channel === 'local-db:session:error-persisted') {
    historyView.noteRemoteChange();
  }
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
  const applyHistory = (value: RemoteMessage[], moreBeyondWindow: boolean) => {
    if (!isCurrent()) return false;
    if (Array.isArray(value)) {
      const windowOptions = { deviceId, moreBeyondWindow };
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
        return remoteSessionStore.setLatestMessageWindow(sessionId, value, windowOptions);
      }
    }
    return false;
  };
  const applyProjection = (value: InputProjection) => {
    if (!isCurrent()) return false;
    if (value) {
      return remoteSessionStore.setInputProjectionIfCurrent(
        sessionId,
        value,
        projectionEpochAtRequestStart, { source: { deviceId, connectionEpoch } },
      );
    }
    return false;
  };
  const applyGoal = (value: MobileGoalStatusPayload | null | undefined) => {
    if (!isCurrent()) return false;
    if (value !== undefined) {
      remoteSessionStore.setGoalStatus(sessionId, value);
      return true;
    }
    return false;
  };
  const ownerAtRequestStart = getMobileAuthOwner();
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
      const fresh = buildRemoteHistoryFreshnessKey({
        ownerAccountKey: ownerAtRequestStart.accountKey,
        ownerGeneration: ownerAtRequestStart.generation,
        ownerSwitching: ownerAtRequestStart.switching === true,
        deviceId,
        sessionId,
        connectionEpoch,
        subscriptionIdentity: opts?.subscriptionIdentity,
      });
      await historyView.refresh(false, fresh);
      if (!isCurrent() || !historyView.isActive()
        || findRemoteHistoryView(deviceId, sessionId) !== historyView) return false;
      const snapshot = historyView.getSnapshot();
      if (!snapshot.error && snapshot.ready) return true;
      if (!isHistoryViewUnavailable(snapshot.error)) throw snapshot.error;
    }
    const latest = await readRawHistory();
    if (!Array.isArray(latest)) return applyHistory(latest, false);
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
    measured('pending', remoteSessionStore.syncPendingInteractions(
      sessionId,
      deviceId,
      (version) => runSessionPendingInteractionsSnapshotSingleFlight(
        snapshotScope,
        version,
        () => sendInvokeWithAccessHandling<PendingInteraction[]>(
          client,
          deviceId,
          'maker:get-pending-interactions',
          [sessionId],
          sendOpts,
        ),
      ),
      isCurrent,
      { finalizeStreaming: true },
    ), (applied) => applied),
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
    measured('goal', readGoalStatus(
      client,
      deviceId,
      () => sendInvokeWithAccessHandling<MobileGoalStatusPayload | null>(
        client, deviceId, GOAL_STATUS_CHANNEL, [sessionId], sendOpts,
      ),
      () => undefined,
    ), applyGoal),
  ]);
  const batchFailure = classifySnapshotBatchFailure([
    history,
    pending,
    projection,
    ...(goal.status === 'fulfilled' && goal.value === undefined ? [] : [goal]),
  ]);
  if (batchFailure.kind === 'partial-transient') {
    throw Object.assign(new Error('partial snapshot needs retry'), {
      code: 'INVOKE_TIMEOUT',
    });
  }
  if (batchFailure.kind === 'reject') throw batchFailure.error;
}

function canUsePeerData(client: PeerLinks, deviceId: string): boolean {
  const connection = client.connectionFor(deviceId);
  return connection.getStatus() === 'online' || connection.hasOfflineDirectPath(deviceId);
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

const DEFAULT_MOBILE_SEND_TIMEOUT_MS = 30_000;

async function sendOpenLink(
  client: PeerLinks,
  deviceId: string,
  allowProbe = false,
  preSend?: () => void,
  pendingReplyRecovery = false,
): Promise<LinkAcceptPayload> {
  let refusedLocally = false;
  const beforeDispatch = () => {
    try {
      preSend?.();
    } catch (err) {
      refusedLocally = true;
      throw err;
    }
  };
  beforeDispatch();
  const slot = pendingReplyRecovery
    ? null
    : acquireDeviceSendSlot(deviceId, undefined, { allowProbe, timeoutMs: DEFAULT_MOBILE_SEND_TIMEOUT_MS });
  try {
    await ensureOnlineForRequest(client, deviceId);
  } catch (err) {
    if (slot) settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  try {
    beforeDispatch();
    const accepted = await client.openLink(deviceId, {
      controllerName: mobileDeviceName(),
      protocolVersion: PROTOCOL_VERSION,
      appVersion: Constants.expoConfig?.version ?? '0.0.0',
      capabilities: controllerCapabilitiesFor(deviceId),
    }, undefined, { beforeDispatch });
    remoteSessionStore.setOrcaWorkerActivityHost(
      deviceId,
      accepted.capabilities?.includes(CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1) === true,
    );
    observeMobilePrReadLinkAccept(deviceId, accepted);
    if (slot) settleDeviceSend(deviceId, slot, 'inconclusive');
    markRemoteResponseEvidence(deviceId);
    liftRehydrateSuppressionOnExplicitOpen(rehydrateSuppressedDeviceIds, deviceId);
    return accepted;
  } catch (err) {
    if (slot) settleDeviceSend(deviceId, slot, refusedLocally ? 'inconclusive' : classifyLinkOpenFailure(err), err);
    throw err;
  }
}

interface SendInvokeOptions {
  cancelWhileQueued?: AbortSignal;
  playbackDemand?: () => boolean;
  onQueued?: () => void;
  beforeDispatch?: () => void;
  requestTimeoutMs?: number;
  cancelBeforeWrite?: AbortSignal;
  preSend?: () => void;
  onRequestWritten?: () => void;
  requireConnected?: boolean;
  viaTransport?: <R>(run: () => Promise<R>) => Promise<R>;
  background?: boolean;
  noResultCache?: boolean;
  responsivenessCohort?: number;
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
  const requestTimeoutMs = opts?.requestTimeoutMs ?? resolveMobileInvokeTimeoutMs(channel, args);
  const slot = acquireDeviceSendSlot(deviceId, opts?.responsivenessCohort, {
    allowProbe: opts?.allowProbe,
    timeoutMs: requestTimeoutMs ?? DEFAULT_MOBILE_SEND_TIMEOUT_MS,
  });
  try {
    await ensureOnlineForRequest(client, deviceId, {
      cancelBeforeWrite: opts?.cancelBeforeWrite,
      requestTimeoutMs,
    });
    opts?.preSend?.();
  } catch (err) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  let result: InvokeResultPayload;
  let preSendFailed = false;
  try {
    opts?.onQueued?.();
    const handOff = () => client.invoke(
      deviceId,
      { channel, args },
      requestTimeoutMs,
      { diagnosticSource: 'mobile', beforeDispatch: opts?.beforeDispatch, cancelWhileQueued: opts?.cancelWhileQueued, playbackDemand: opts?.playbackDemand,
        cancelBeforeWrite: opts?.cancelBeforeWrite, background: opts?.background, noResultCache: opts?.noResultCache, onRequestWritten: opts?.onRequestWritten, requireConnected: opts?.requireConnected, preSend: () => {
        try {
          opts?.preSend?.();
        } catch (err) {
          preSendFailed = true;
          throw err;
        }
      } },
    );
    result = await (opts?.viaTransport ? opts.viaTransport(handOff) : handOff());
    if (slot.decision === 'probe') opts?.preSend?.();
  } catch (err) {
    settleDeviceSend(deviceId, slot, preSendFailed ? 'inconclusive' : classifyDeviceSendFailure(err), err);
    throw err;
  }
  settleDeviceSend(deviceId, slot, classifyDeviceSendSuccess(channel, slot.decision === 'probe', {
    deviceId,
    servedOnOpenLink: result.ok && !rehydrateSuppressedDeviceIds.has(deviceId),
  }));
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
  round?: Pick<SubscriptionRound, 'attempt'>,
): Promise<boolean> {
  if (!shouldSend) {
    await withAccessRevokedHandling(
      deviceId,
      () => sendSubscribe(client, deviceId, topics),
    );
    return true;
  }

  const notSent = Symbol('subscribe-not-sent');
  try {
    await withAccessRevokedHandling(deviceId, async () => {
      if (!await sendSubscribe(client, deviceId, topics, shouldSend, round)) throw notSent;
    });
    return true;
  } catch (err) {
    if (err === notSent) return false;
    throw err;
  }
}

const SUBSCRIBE_INVOKE_TIMEOUT_MS = 25_000;

async function sendSubscribe(
  client: PeerLinks,
  deviceId: string,
  topics: readonly string[],
  shouldSend?: () => boolean,
  round?: Pick<SubscriptionRound, 'attempt'>,
): Promise<boolean> {
  const attemptOnce = async (): Promise<boolean> => {
    const progress = round?.attempt();
    const slot = acquireDeviceSendSlot(deviceId, undefined, { timeoutMs: SUBSCRIBE_INVOKE_TIMEOUT_MS });
    try {
      await ensureOnlineForRequest(client, deviceId, { requestTimeoutMs: SUBSCRIBE_INVOKE_TIMEOUT_MS });
    } catch (err) {
      settleDeviceSend(deviceId, slot, 'inconclusive');
      throw err;
    }
    if (shouldSend && !shouldSend()) {
      settleDeviceSend(deviceId, slot, 'inconclusive');
      return false;
    }
    const superseded = Symbol('subscription superseded');
    let result: InvokeResultPayload;
    try {
      result = await client.invoke(deviceId, {
        channel: DL_SUBSCRIBE_CHANNEL,
        args: [{
          topics,
          controllerName: mobileDeviceName(),
          capabilities: controllerCapabilitiesFor(deviceId),
        }],
      }, SUBSCRIBE_INVOKE_TIMEOUT_MS, { preSend: () => {
        if (shouldSend && !shouldSend()) throw superseded;
        progress?.handedOff();
      }, onRequestWritten: progress?.writeReported });
    } catch (err) {
      if (err === superseded) {
        settleDeviceSend(deviceId, slot, 'inconclusive');
        return false;
      }
      settleDeviceSend(deviceId, slot, classifyDeviceSendFailure(err), err);
      throw err;
    }
    settleDeviceSend(deviceId, slot, 'inconclusive');
    if (isInvokeResultReachabilityEvidence(result)) {
      markRemoteResponseEvidence(deviceId);
    }
    unwrapInvoke(result);
    return true;
  };
  try {
    return await attemptOnce();
  } catch (err) {
    const code = classifySyncErrorCode(err);
    if ((code === 'SYNC_INVOKE_TIMEOUT' || (err instanceof DeviceLinkError && err.code === 'INVOKE_TIMEOUT')) && (!shouldSend || shouldSend())) {
      return await attemptOnce();
    }
    throw err;
  }
}

async function sendUnsubscribe(
  client: PeerLinks,
  deviceId: string,
  topics: readonly string[],
  shouldSendTopic?: (topic: string) => boolean,
): Promise<void> {
  const slot = acquireDeviceSendSlot(deviceId, undefined, { timeoutMs: DEFAULT_MOBILE_SEND_TIMEOUT_MS });
  try {
    await ensureOnlineForRequest(client, deviceId);
  } catch (err) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    throw err;
  }
  const toSend = shouldSendTopic ? topics.filter(shouldSendTopic) : topics;
  if (toSend.length === 0) {
    settleDeviceSend(deviceId, slot, 'inconclusive');
    return;
  }
  const superseded = Symbol('unsubscription superseded');
  let remaining = toSend;
  let result: InvokeResultPayload;
  try {
    result = await client.invoke(deviceId, {
      channel: DL_UNSUBSCRIBE_CHANNEL,
      args: [{ topics: toSend }],
    }, undefined, { preSend: () => {
      if (!shouldSendTopic) return;
      remaining = toSend.filter(shouldSendTopic);
      if (remaining.length !== toSend.length) throw superseded;
    } });
  } catch (err) {
    if (err === superseded) {
      settleDeviceSend(deviceId, slot, 'inconclusive');
      if (remaining.length) await sendUnsubscribe(client, deviceId, remaining, shouldSendTopic);
      return;
    }
    settleDeviceSend(deviceId, slot, classifyDeviceSendFailure(err), err);
    throw err;
  }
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
  remoteSessionStore.markDevicesOffline(deviceIds);
  for (const deviceId of deviceIds) {
    invalidateScheduleIndexForDevice(deviceId);
    markDeviceProvidersStale(deviceId);
    evictProviderShareCatalogs(deviceId);
    evictDeviceModelMeta(deviceId, { retainPricing: true });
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
  removeMobileDeviceProjectImports(deviceId);
  invalidateScheduleIndexForDevice(deviceId);
  remoteSessionStore.removeDevice(deviceId);
  clearRemoteHistoryPrefetchNegativeCache(deviceId);
  remoteScheduleEventStore.clearDevice(deviceId);
  remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
  evictDeviceProviders(deviceId);
  evictProviderShareCatalogs(deviceId);
  evictDeviceModelMeta(deviceId);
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
