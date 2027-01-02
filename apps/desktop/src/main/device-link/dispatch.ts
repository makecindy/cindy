import type { admitMobileBoundByokSelection, projectMobileBoundByokCatalog } from '../maker-ipc/mobileBoundByok.js';
import { isHostClientMode } from '../host-client-mode.js';
import { captureTemplatePeer, templateCreateChannel } from '../maker-ipc/scheduleTemplateCreateCore.js';
import { MCP_APPS_INVOKE, MCP_APP_VIEW_PACKAGE_CAPABILITY, isMcpAppFileInvoke, isMcpAppPackageInvoke } from '@cindy/maker-shared/mcp-apps';
import { viewPackageReplyGuard, viewPackagesEnabled } from '../mcp-apps/viewPackage.js';
import { createHash } from 'node:crypto';
import { isOrcaWorkerActivityPayload } from '../agent-island/sessionActivityRelay.js';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  orcaWorkerModelSessionIds, readOrcaWorkerModelIdentity,
  parseSessionDeletionStatusRequest, projectComposerDraftChangedEventForRemote,
  SESSION_DELETE_STATUS_CHANNEL,
  TASK_ACTIVITY_CAPABILITY, TASK_ACTIVITY_SNAPSHOT,
  type ComposerDraftChangedEvent, type ForegroundHostTaskActivity,
} from '@cindy/device-link';
import type { readUsageWidgetSnapshot } from '../quota-overview/service.js';
import type { configureStandbyGuestCleanup } from './providerShareAvailabilityGuests.js';
import type { prepareShareAvailability } from './providerShareAvailability.js';
import { isZhipuCodingPlanRoute, parseZhipuAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { parseKimiUsageRequest, isKimiCodingProvider } from '../../shared/kimiCodingUsage.js';
import { isOpenCodeGoProvider, parseOpenCodeGoUsageRequest } from '../../shared/opencodeGoUsage.js';
import type { readKimiCodingAccountUsage, readOpenCodeGoAccountUsage, readZhipuCodingPlanAccountUsage } from '../maker-host/provider-account-usage.js';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../shared/providerShareInsights.js';
import { PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL } from '../../shared/providerShareAgentNetLink.js';
import { sharedTaskRecoveryError } from '../../shared/sharedTaskRecovery.js';
import { GITHUB_PLUGIN_ORIGIN_CAPABILITY, isGithubPluginWriteInvoke } from '../../shared/githubReadInvoke.js';
import { providerShareDelegationErrorKind } from './providerShareDelegationChecks.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { hasRichAnswer, compactRichAnswer, richAnswerText } from '@cindy/maker-shared/rich-answer';
import type { RemoteAgentLimitUsage } from '../../shared/remoteAgentLimits.js';
import type { executeTaskTags, TASK_TAG_CHANNEL } from '../localDb/ipc/taskTags.js';
import { encodeMessageBodies, versionMessageBody } from './sessionMessageReuse.js';
import type { TaskTagRequest } from '@cindy/maker-shared';
import { routableHarnessUsage, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL, type SubscriptionAccountView } from '../../shared/subscriptionAccounts.js';
import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import {
  AGENT_NET_SWITCH_CHANNEL,
  ViewPackageBlockQueue,
  isViewPackageBlockRequest,
  isBackgroundInvoke,
  waitForViewPackageTransfer,
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  PEER_APP_UPDATE_CHANNEL,
  WOL_WAKE_CHANNEL,
  FILE_PEER_CHANNEL,
  isFilePeerStreamTransfer,
  REMOTE_AGENT_CHANNEL,
  SETUP_SNAPSHOT_CHANNEL,
  SETUP_TRANSFER_CHANNEL,
  SSH_ACCESS_CHANNEL,
  sshAccessErrorCode,
  SSH_TUNNEL_CHANNEL,
  sshTunnelErrorCode,
  WEB_TUNNEL_CHANNEL,
  webTunnelErrorCode,
  TASK_MIGRATION_CHANNEL,
  encodeSessionTagCatalog,
  decodeSessionTagCatalog,
  decodeModelSpeedPayload,
  encodeModelSpeedPayload,
  scrubSharedProvider,
  PROVIDER_SHARE_GROUP_SIZE_FIELD,
  PROVIDER_SHARE_GROUP_STATUS_FIELD,
  PROVIDER_SHARE_GROUP_STATUS_REQUEST,
  readProviderShareGroupStatus,
  type ProviderShareGroupState,
  type RemoteAgentTeardownReason,
  PROVIDER_SHARE_GUEST_RUNNING_FIELD,
  CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1,
  PLUGIN_PREVIEW_OPEN_CAPABILITY,
  PLUGIN_PREVIEW_OPEN_CHANNEL,
  PLUGIN_PUBLISH_CONFIRM_CAPABILITY,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  isListMessagePush,
  mapMessageBodies,
  messageRecord,
  MESSAGE_BODY_FORMAT,
  PROVIDER_METADATA_TRUST_MS,
  readProviderMetadataContinuity,
} from '@cindy/device-link';
import type { requestFilePeer, stopFilePeers } from './filePeer';
import type { requestTaskMigration } from '../task-migration/service';
import { normalizeProviderOrder } from "../../shared/providerOrder.js";
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  PLUGIN_ENGINES_INVOKE,
  parseOfferedPluginEngines,
  pluginEngineKeyFromProviderId,
} from '../../shared/pluginEngines.js';
import { compactToolCardResult } from '../../shared/toolResultPersistCap.js';

import { StallDiagnostics, diagnosticChannel, diagnosticRef, diagnosticRequestRef, diagnosticOperation, shortDeviceRef, invokeIntendedHoldMs } from '@cindy/device-link';
import { RemoteInvokeTiming, observeRemoteInvoke } from './remoteInvokeTiming.js';
import type { delegatedProviderShareGuestAccess, delegatedProviderShareLeases, invalidateProviderShareDelegation, locallyProvenProviderShareDelegation } from './providerShareDelegatedAccess.js';
import { observeRemoteSendPush } from './remoteSendTrace.js';
import {
  computeAllowlistHash,
  canCoalesceRemoteListing,
  normalizeRemoteListingArgsKey,
  isPeerResetRetryableReadChannel,
  parseInvokeTransferOptions,
  isInteractiveInvoke,
  isCompletedInvokeRetryableReadChannel,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  ACTION_INVOKE_TIMEOUTS_MS,
  resolveRemoteInvokeTimeoutMs,
  MAX_FRAME_BYTES,
  MAX_TRANSPORT_REASSEMBLIES,
  PROTOCOL_VERSION,
  REMOTE_INVOKE_ALLOWLIST,
  REMOTE_REVIEW_EXTERNAL_INPUT_CHANNELS,
  topicForPush,
  isBotGroupViewTopic,
  DL_SUBSCRIBE_CHANNEL,
  DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING,
  DL_UNSUBSCRIBE_CHANNEL,
  DL_MEDIA_FETCH_CHANNEL,
  DL_VOICE_TRANSCRIBE_CHANNEL,
  DL_VOICE_CREDENTIAL_SYNC_CHANNEL,
  DL_VOICE_DICTIONARY_LEARNING_CHANNEL,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1,
  MOBILE_BOUND_BYOK_PICKER_CAPABILITY,
  type ProviderPickerModel,
  DL_VOICE_DICTIONARY_GET_CHANNEL,
  DL_VOICE_DICTIONARY_MUTATE_CHANNEL,
  DL_VOICE_CALL_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  DL_REMOTE_TERMINAL_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  remoteTerminalErrorCode,
  type RemoteTerminalCloseReason,
  type RemoteTerminalPushPayload,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  COMPANION_LIVE_CHANNEL,
  type OutboundSendGuard,
  type WsWireEpochCheck,
  DL_TELEGRAM_STATUS_CHANNEL,
  DL_TELEGRAM_SET_ONLINE_CHANNEL,
  DL_USAGE_WIDGET_SNAPSHOT_CHANNEL,
  SESSION_ACTIVITY_CHANNEL,
  SESSION_SYNC_CHANNEL,
  RECENT_WORKDIRS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  PR_REFS_CHANGED_CHANNEL,
  MAKER_EVENT_BATCH_CHANNEL,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1,
  CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1,
  withoutUnsentInputs,
  DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1,
  DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
  DEVICE_LINK_CAPABILITY_GITHUB_READ_V1,
  DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  byteLength,
  DeviceLinkError,
  parseFsWatchTopic,
  type Envelope,
  type DeviceLinkPeerRouteStateChanged,
  type InvokePayload,
  type InvokeResultPayload,
  type LinkClosePayload,
  type LinkOpenPayload,
  type MakerEventBatchPayload,
  type PushOwnerStamp,
  type Topic,
} from '@cindy/device-link';
import { projectDaemonWorkerCatalog, workerCatalogReferencesShare } from '@cindy/device-link';
import { COMPANION_LINK_NOT_OPEN_MESSAGE, isCompanionLiveRead, isMemberLinkInvoke, MEMBER_LINK_NOT_OPEN_MESSAGE } from './linkRecovery';
import { markMainLoopOperation } from '../diagnostics/eventLoopLagMonitorCore.js';
import { withoutPluginEngineSwitchIntent } from './pluginEngineSwitchIntentPush.js';
import {
  DEVICE_LINK_RECONCILIATION_PROBE_MARKER,
  type MobileVoiceDictionaryLearningRequest,
} from '@cindy/maker-shared/device-link-contract';
import {
  isProviderConnectionIcon, isProviderConnectionImage,
  resolveProviderLogoKind,
  type ProviderLogoKind,
  type ProviderLogoRouting,
} from '@cindy/model-providers/branding';
import { isModelVisible } from '@cindy/model-providers/sections';
import type { app } from 'electron';
import type { remoteDesktop, requestRemoteDesktop } from '../remote-desktop';
import type { requestAiVirtualDisplay } from '../ai-virtual-display';
import type { remoteCredentialHost } from '../remote-desktop/credentialHost';
import { AI_VIRTUAL_DISPLAY_CHANNEL, ORCA_REMOTE_WORKER_MODELS_CHANNEL, ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, REMOTE_DESKTOP_CHANNEL, type OrcaRemoteWorkerModelsResult } from '@cindy/device-link';
import { SESSION_INVOKE_REPLAY, type PeerInvokePayload, type PeerLinks } from '@cindy/agent-net';
import { isDeferredHistoryPush, deferredToolBoundary, buildHistoryWorkPatch, thinkingDeltaUpdatesWorkLine } from './historyViewPush';
import { clearHistoryViewDeltas, withoutHistoryViewDeltaToken } from './historyViewDelta';
import { HISTORY_WORK_PATCH_CHANNEL } from '@cindy/maker-shared/message-window';
import { mapHistoryViewMessages, type HistoryMessageSource, type HistoryViewItem } from '@cindy/maker-shared/message-window';
import { createLogger } from '../logger';
import { ACP_PATH_ARGUMENTS, acpArgumentPath } from '@cindy/maker-shared/tool-use-descriptor';
import { projectAcpLocations, readAcpToolPresentation, type AcpToolPresentation } from '@cindy/maker-shared/message-normalize';
import { projectMobileMessagePage, projectMobileToolPush } from './mobileToolProjection';
import { createToolBodyPushProjector } from './toolBodyProjection';
import { createToolResultLiveLimiter } from './toolResultLiveLimit';
import { normalizeSessionProviderId } from '../maker-host/session-provider-store.js';
import type { DeviceLinkSettings, readDeviceLinkSettings } from './settings-store.desktop';
import { effectiveControllerRevocationVersion } from './settings-store.js';
import type { noteControllerAccessAllowed, noteControllerAccessDenied, syncRemoteControlAccessGeneration } from './remoteControlAccess.js';
import {
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  CATALOG_SOURCE_PUSH_CHANNELS,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_OAUTH_CHANNEL,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
} from '@cindy/device-link';
import { CONTROLLED_MODEL_CATALOG_CHANGED } from '../../shared/controlledModelCatalog.js';
import type { requestPluginOauth, invalidatePluginOauth } from '../plugin-oauth/runtime.js';
import type { dispatchLocalInvoke } from './invoke-registry';
import type {
  assertRemoteBotInvocationAllowed, projectRemoteSessionResult, projectRemoteBotPush,
  hasRemoteBotSessionLookup, setRemoteBotSessionLookup,
} from './remoteBotSessionBoundary.js';
import { getControllerPlatform, isMobilePlatform, supportsRemoteGhostGrantPlatform } from './controllerPlatform';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from './invoke-context';
import { isAgentNetPoolGuest } from './agentNetPoolGuest.js';
import { withAgentNetMediaTarget } from './agentNetMediaRouting.js';
import { memberWriter, type MemberAccess } from './memberWriteFence.js';
import { ORCA_WORKER_PERMISSION_PREFERENCE, ORCA_WORKER_ROLES_GET, ORCA_WORKER_ROLES_APPLY, ORCA_MEMBER_DAEMON_ROUTE, ORCA_MEMBER_WRITE_V1, isOrcaMemberWrite } from '@cindy/device-link';
import {
  redactInputProjectionForSharedGuest,
  redactMessageRowForSharedGuest,
  redactNavRailEntryForSharedGuest,
  redactSessionRowForSharedGuest,
  redactSharedGuestPush,
} from './sharedTaskMessageOrigin';
import { shouldEnrichSharedGuestSessionPush } from './sharedTaskPluginEngineDisplayCore.js';
import { isProviderSharePeer, isScopedPeer, isSharedTaskPeer, parseProviderSharePeer, PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import type { captureSharedTaskPeer, captureSharedTaskPush, assertSharedTaskInvoke, sharedTaskMetadataTopic, sharedTaskAccessFailure } from './sharedTaskDispatch.js';
import { runAsBackgroundDbRpc } from '../localDb/client/rpcAdmission.js';
import type { createMediaFetch } from './mediaFetch';
import type { MAX_SHARED_TASK_TOPICS, refreshSharedTaskPeer, releaseSharedTaskWatchesOnWorkdirChange } from './sharedTaskDispatch.js';
import type { admitSharedTaskFsWatchTopics } from './sharedTaskFileAccess.js';
import type { transcribeRemoteVoiceInput } from './voiceTranscribe';
import type { readTelegramRemoteStatus, setTelegramRemoteOnline } from './telegramRemoteControl';
import type { adviseAndRecordVoiceInputDictionaryLearning } from '../voice-input/index.js';
import type { buildMobileDictionarySnapshot, mutateMobileDictionary } from '../voice-input/dictionarySyncDriver.js';
import type {
  setBroadcastTapListener,
} from './broadcast-tap';
import type * as broadcastTap from './broadcast-tap';
import { createOfflinePushQueue } from './offlinePushQueue';
import { SessionActivityPushStage } from './sessionActivityStage';
import { SessionPatchStage, type SessionPatch } from './sessionPatchStage';
import { LatestStatePushStage, latestStatePushKey, type LatestStatePush } from './latestStatePushStage';
import { ScheduleEventPushStage } from './scheduleEventPushStage';
import { createPushFailureLog } from './pushFailureLog';
import * as subscriptions from './subscriptions';
import { LEGACY_TOPIC, type ActiveController } from './subscriptions';
import {
  createRemoteExecutionTracker,
  type RemoteDesktopSessionActivity,
} from './remoteExecutionTracker.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../maker-ipc/channels.js';
import type { RECOVERY_CHECKPOINT_MARKER } from '../maker-ipc/recoveryCoordinator.js';
import { stripGhostGrantPreviewsForRemote } from '../cindy-brain/interactionProjection.js';
import type {
  sanitizeBotAuthorizationMetaForRemote,
  projectInteractionDismissedForRemote,
  projectInteractionRequestForRemote,
} from '../cindy-brain/ghostSetupInteractionBridge.js';
import type {
  remoteWorkingDirRejectionToIpcError,
  RemoteWorkingDirGuard,
} from './remote-workdir-guard';


export type { ActiveController } from './subscriptions';

type RemoteReviewInputGuard = (sessionId: string) => void | Promise<void>;

export interface ProviderShareAccessPort {
  remoteModels?(providerId: string): string[] | null;
  modelAllowed?(controller: string, providerId: string, model: string): boolean;
  hasExplicitModelSelection?(controller: string, providerId: string): boolean;
  refreshPluginEngine?(providerId: string): void;
  insights?(controller: string, request: unknown): Promise<unknown>;
  insightsCurrent?(controller: string, result: unknown): boolean;
  agentNetLink?(controller: string, request: unknown): Promise<unknown>;
  guestAccess(controller: string): { shareId: string; memberId: string; providerId: string } | null;
  catalogGuestAccess?(controller: string): { shareId: string; memberId: string; providerId: string } | null;
  revision?(): number;
  ensureKnown(controller: string): Promise<void>;
  hasShares(): boolean;
  denial?(controller: string): string | null;
}

export interface RemoteAgentHandler {
  revalidateModelAccess?(): Promise<void>;
  handle(controller: string, raw: unknown): Promise<unknown>;
  abortAll(reason: RemoteAgentTeardownReason): void;
  abortControllers?(match: (controller: string) => boolean): Promise<void>;
  abortSessions?(sessions: ReadonlyMap<string, ReadonlySet<string>>): Promise<void>;
  abortReshare?(match: (controller: string) => boolean, reshareKey: string): Promise<void>;
  purgeControllers?(match: (controller: string) => boolean, requireComplete?: boolean): Promise<void>;
  activeControllers?(): string[];
  limitUsage?(): RemoteAgentLimitUsage;
  turnRunningControllers?(): string[];
  sharedGroupStatus?(providerId: string, guestController?: string): Promise<ProviderShareGroupState[] | null>;
}

export interface ProviderGroupRemoteHandler {
  handle(controller: string, raw: unknown): Promise<unknown>;
  decorateProviderList(result: unknown): unknown | Promise<unknown>;
  sharedGroupSize(providerId: string): number | null;
}

export interface SetupSnapshotRemoteHandler {
  handle(raw: unknown): Promise<unknown>;
}

export interface SetupTransferRemoteHandler {
  handle(raw: unknown, controllerDeviceId: string): Promise<unknown>;
}

export interface AgentNetSwitchRemoteHandler {
  handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown>;
}

export interface PeerAppUpdateRemoteHandler {
  handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown>;
}

export interface DeviceRemoteSettingsRemoteHandler {
  handle(
    raw: unknown,
    controllerDeviceId: string,
    assertAccessCurrent: () => void,
  ): Promise<unknown>;
}

export interface WolRemoteHandlerContext {
  controllerPlatform: string | null;
  isMobileController: boolean;
  assertAccessCurrent: () => void;
}

export interface WolRemoteHandler {
  handle(
    raw: unknown,
    controllerDeviceId: string,
    context?: WolRemoteHandlerContext,
  ): Promise<unknown>;
}

type RemoteTurnChangeAction = (
  sessionId: unknown, id: unknown, action: unknown, assertAccess: () => Promise<void>,
) => Promise<unknown>;

type RemoteSubscriptionUsageReader = (providerId?: string, options?: { fresh?: boolean }) => Promise<unknown | null>;
type RemoteSubscriptionPoolQuotaReader = (channel: string, args: unknown[]) => Promise<unknown | undefined>;

type RemoteSettingsPersist = (
  sessionId: string,
  patch: Record<string, unknown>,
) => void | Promise<void>;

type DisplayWireProtocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';

type ControllersChangedListener = (
  controllers: ActiveController[],
  updateRelaunchControllers: ActiveController[],
) => void;

type RemoteInvokeBusyChangedListener = (busy: boolean) => void;
interface RemoteTerminalAuthSnapshot {
  globalEpoch: number;
  deviceEpoch: number;
  wireEpochs: readonly WsWireEpochCheck[];
}
type CompanionReplyGuard = OutboundSendGuard & { revokedPayload: InvokeResultPayload };

interface MemberReplyGuard {
  isLinkCurrent: () => boolean;
  isAuthorized: () => boolean;
}
interface CachedRemoteInvokeResult {
  result: InvokeResultPayload;
  bytes: number;
  fingerprint: string;
  admittedControlRevocationVersion?: number;
  admittedDeviceRevocationVersion?: number;
  channel?: string;
  remoteTerminalOp?: string;
  memberGuard?: MemberReplyGuard;
  remoteTerminalAuth?: RemoteTerminalAuthSnapshot;
}
interface InFlightRemoteInvoke {
  channel?: string;
  interactive: boolean;
  promise: Promise<InvokeResultPayload>;
  bytes: number;
  fingerprint: string;
  linkEpoch: number;
  admittedControlRevocationVersion?: number;
  admittedDeviceRevocationVersion?: number;
  memberGuard?: MemberReplyGuard;
  remoteTerminalAuth?: RemoteTerminalAuthSnapshot;
  coalescedWaiter?: boolean;
  coalescedWaiters?: number;
}
interface QueuedRemoteInvokeResult {
  src: string;
  requestId: string;
  result: InvokeResultPayload;
  channel?: string;
  args?: unknown[];
  fingerprint?: string;
  transientAdmission?: true;
  bytes: number;
  queuedAt: number;
  memberGuard?: MemberReplyGuard;
  remoteTerminalAuth?: RemoteTerminalAuthSnapshot;
  coalescedWaiter?: boolean;
  controlRevocationVersion?: number;
  deviceRevocationVersion?: number;
}

type SessionsSubscribedListener = (controllerDeviceId: string, sessionId?: string) => void;

interface MakerEventBatchSegment {
  events: unknown[];
  bytes: number;
  ownerStamp?: PushOwnerStamp;
}

interface MakerEventBatchStage {
  batches: Map<string, MakerEventBatchSegment[]>;
  timer: ReturnType<typeof setTimeout> | null;
}

interface MakerEventBatchFlushOutcome {
  offline: boolean;
  droppedEvents: number;
}

interface TruncationState {
  remainingChars: number;
  truncated: boolean;
  seen: WeakSet<object>;
}

type SharedProviderView = { agents: string[]; models: Record<string, string[]>; fastAllowed: boolean };

export interface DaemonInboundLink {
  srcDeviceId: string;
  connectionEpoch: number;
  linkGeneration: number;
  controllerName?: string;
  capabilities: string[];
}

export interface DaemonInboundBridge {
  isOnline(): boolean;
  getConnectionEpoch(): number;
  getPeerLinkGeneration(peer: string): number;
  sendPush(
    dst: string,
    channel: string,
    payload: unknown,
    guard?: { connectionEpoch: number; linkGeneration: number },
    ownerStamp?: PushOwnerStamp,
  ): void;
}

import { isDeviceSharePeer, DEVICE_SHARE_RELAY_CAPABILITY, DEVICE_SHARE_CHANNEL } from '@cindy/device-link';
import type { DeviceShareGuest, DeviceShareHost } from './deviceShareCore.js';

interface DeviceShareDispatchHost {
  capture(peer: string): DeviceShareGuest | null;
  host(): DeviceShareHost;
}

export interface InboundDispatchPorts {
  mobileBoundByok?: { project: typeof projectMobileBoundByokCatalog; admit: typeof admitMobileBoundByokSelection };
  sharedGuestPluginEngineDisplay?: {
    enrichSessionRow: (session: unknown) => Promise<unknown>;
    enrichSessionPush: (channel: string, payload: unknown) => Promise<unknown>;
  };
  supportsOwnedWorkerWorktree?: boolean;
  captureMemberNotification?: () => NonNullable<ReturnType<typeof getDeviceLinkInvokeContext>>['memberNotification'];
  captureMemberAccess?: (peer: string, write: boolean) => MemberAccess;
  sameAccountCapabilities?: () => string[];
  allowBotGroupViewTopics?: boolean;
  readUsageWidgetSnapshot?: typeof readUsageWidgetSnapshot;
  configureStandbyGuestCleanup?: typeof configureStandbyGuestCleanup;
  prepareShareAvailability?: typeof prepareShareAvailability;
  readZhipuCodingPlanAccountUsage?: typeof readZhipuCodingPlanAccountUsage;
  isRemoteProviderInvocationAllowed?: (providerId: string) => boolean;
  readKimiCodingAccountUsage?: typeof readKimiCodingAccountUsage;
  readOpenCodeGoAccountUsage?: typeof readOpenCodeGoAccountUsage;
  executeTaskTags: typeof executeTaskTags;
  TASK_TAG_CHANNEL: typeof TASK_TAG_CHANNEL;
  requestFilePeer?: typeof requestFilePeer;
  stopFilePeers?: typeof stopFilePeers;
  requestTaskMigration?: typeof requestTaskMigration;
  delegatedProviderShareGuestAccess?: typeof delegatedProviderShareGuestAccess;
  locallyProvenProviderShareDelegation?: typeof locallyProvenProviderShareDelegation;
  delegatedProviderShareLeases?: typeof delegatedProviderShareLeases;
  invalidateProviderShareDelegation?: typeof invalidateProviderShareDelegation;
  app: Pick<typeof app, "getVersion">;
  remoteDesktop?: Pick<typeof remoteDesktop, 'stop' | 'signalingLost'>;
  requestRemoteDesktop?: typeof requestRemoteDesktop;
  requestAiVirtualDisplay?: typeof requestAiVirtualDisplay;
  remoteCredentialHost?: Pick<typeof remoteCredentialHost, 'close' | 'closeAll' | 'dispose'>;
  readDeviceLinkSettings: typeof readDeviceLinkSettings;
  noteControllerAccessAllowed: typeof noteControllerAccessAllowed;
  noteControllerAccessDenied: typeof noteControllerAccessDenied;
  syncRemoteControlAccessGeneration: typeof syncRemoteControlAccessGeneration;
  requestPluginOauth?: typeof requestPluginOauth;
  invalidatePluginOauth?: typeof invalidatePluginOauth;
  companionLiveGuard?(controller: string, result: unknown): CompanionReplyGuard | undefined;
  receivedCatalogGuard?(controller: string, result: unknown): OutboundSendGuard & { revokedPayload: InvokeResultPayload };
  hasLocalChannel?: (channel: string, args?: readonly unknown[]) => boolean | undefined;
  captureMessageDeleteAccess?(peer: string): () => void;
  dispatchLocalInvoke: typeof dispatchLocalInvoke;
  assertRemoteBotInvocationAllowed: typeof assertRemoteBotInvocationAllowed;
  projectRemoteSessionResult: typeof projectRemoteSessionResult;
  projectRemoteBotPush: typeof projectRemoteBotPush;
  hasRemoteBotSessionLookup: typeof hasRemoteBotSessionLookup;
  setRemoteBotSessionLookup: typeof setRemoteBotSessionLookup;
  captureSharedTaskPeer: typeof captureSharedTaskPeer;
  captureSharedTaskPush: typeof captureSharedTaskPush;
  assertSharedTaskInvoke: typeof assertSharedTaskInvoke;
  sharedTaskMetadataTopic: typeof sharedTaskMetadataTopic;
  sharedTaskAccessFailure: typeof sharedTaskAccessFailure;
  fetchLocalMediaToOss?: ReturnType<typeof createMediaFetch>['fetchLocalMediaToOss'];
  MAX_SHARED_TASK_TOPICS: typeof MAX_SHARED_TASK_TOPICS;
  refreshSharedTaskPeer: typeof refreshSharedTaskPeer;
  releaseSharedTaskWatchesOnWorkdirChange: typeof releaseSharedTaskWatchesOnWorkdirChange;
  admitSharedTaskFsWatchTopics: typeof admitSharedTaskFsWatchTopics;
  transcribeRemoteVoiceInput?: typeof transcribeRemoteVoiceInput;
  readTelegramRemoteStatus?: typeof readTelegramRemoteStatus;
  setTelegramRemoteOnline?: (request: unknown, controllerDeviceId: string) => ReturnType<typeof setTelegramRemoteOnline>;
  adviseAndRecordVoiceInputDictionaryLearning?: typeof adviseAndRecordVoiceInputDictionaryLearning;
  buildMobileDictionarySnapshot?: typeof buildMobileDictionarySnapshot;
  mutateMobileDictionary?: typeof mutateMobileDictionary;
  setBroadcastTapListener: typeof setBroadcastTapListener;
  broadcastTap: typeof broadcastTap;
  RECOVERY_CHECKPOINT_MARKER: typeof RECOVERY_CHECKPOINT_MARKER;
  sanitizeBotAuthorizationMetaForRemote: typeof sanitizeBotAuthorizationMetaForRemote;
  projectInteractionDismissedForRemote: typeof projectInteractionDismissedForRemote;
  projectInteractionRequestForRemote: typeof projectInteractionRequestForRemote;
  remoteWorkingDirRejectionToIpcError: typeof remoteWorkingDirRejectionToIpcError;
  sshAccessTarget?: () => SshAccessDispatchTarget | null;
  sshTunnel?: () => SshTunnelDispatchTarget | null;
  webTunnel?: () => WebTunnelDispatchTarget | null;
  remoteVoiceCall?: () => RemoteVoiceCallDispatchTarget | null;
  remoteTerminal?: () => RemoteTerminalDispatchTarget | null;
}

export interface SshAccessDispatchTarget {
  handleRemote(controller: string, raw: unknown): Promise<unknown>;
}

export interface SshTunnelDispatchTarget {
  handle(controller: string, raw: unknown): Promise<unknown>;
  controllerGone(controller: string): void;
  closeAll(): void;
}

export interface WebTunnelDispatchTarget extends SshTunnelDispatchTarget {
  sessionEnded(sessionId: string): void;
}

export interface RemoteVoiceCallDispatchTarget {
  handleInvoke(
    controllerDeviceId: string,
    rawRequest: unknown,
    sendPush: (channel: typeof DL_VOICE_CALL_EVENT_CHANNEL, payload: unknown) => void,
    isVerifiedController?: () => boolean,
  ): Promise<unknown>;
  controllerGone(controllerDeviceId: string): void;
  endAll(): void;
}

export interface RemoteTerminalDispatchTarget {
  handleInvoke(
    controllerDeviceId: string,
    rawRequest: unknown,
    sendPush: (
      channel: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL,
      payload: RemoteTerminalPushPayload,
    ) => void,
  ): Promise<unknown>;
  controllerGone(controllerDeviceId: string): void;
  closeAll(reason?: RemoteTerminalCloseReason): void;
  isTerminalEnabled?(): boolean;
}

export interface CloudPrivateInvokeHandler {
  channel: string;
  handle(controller: string, raw: unknown): Promise<unknown>;
}

export function createInboundDispatch(ports: InboundDispatchPorts) {
  const unavailable = (feature: string) => (..._args: unknown[]): never => {
    throw new Error(`[NOT_SUPPORTED] ${feature} is not available on this Host`);
  };
  const {
    readUsageWidgetSnapshot = unavailable('readUsageWidgetSnapshot'),
    configureStandbyGuestCleanup,
    readZhipuCodingPlanAccountUsage,
    isRemoteProviderInvocationAllowed,
    readKimiCodingAccountUsage = unavailable('readKimiCodingAccountUsage'),
    readOpenCodeGoAccountUsage = unavailable('readOpenCodeGoAccountUsage'),
    executeTaskTags,
    TASK_TAG_CHANNEL,
    requestFilePeer = unavailable('requestFilePeer'),
    stopFilePeers,
    requestTaskMigration = unavailable('requestTaskMigration'),
    delegatedProviderShareGuestAccess,
    delegatedProviderShareLeases,
    invalidateProviderShareDelegation,
    app,
    remoteDesktop,
    requestRemoteDesktop = unavailable('requestRemoteDesktop'),
    requestAiVirtualDisplay = unavailable('requestAiVirtualDisplay'),
    remoteCredentialHost,
    readDeviceLinkSettings,
    noteControllerAccessAllowed,
    noteControllerAccessDenied,
    syncRemoteControlAccessGeneration,
    requestPluginOauth = unavailable('requestPluginOauth'),
    invalidatePluginOauth,
    hasLocalChannel,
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
    fetchLocalMediaToOss = unavailable('fetchLocalMediaToOss'),
    MAX_SHARED_TASK_TOPICS,
    refreshSharedTaskPeer,
    releaseSharedTaskWatchesOnWorkdirChange,
    admitSharedTaskFsWatchTopics,
    transcribeRemoteVoiceInput = unavailable('transcribeRemoteVoiceInput'),
    readTelegramRemoteStatus = unavailable('readTelegramRemoteStatus'),
    setTelegramRemoteOnline = unavailable('setTelegramRemoteOnline'),
    adviseAndRecordVoiceInputDictionaryLearning = unavailable('adviseAndRecordVoiceInputDictionaryLearning'),
    buildMobileDictionarySnapshot = unavailable('buildMobileDictionarySnapshot'),
    mutateMobileDictionary = unavailable('mutateMobileDictionary'),
    setBroadcastTapListener,
    broadcastTap,
    RECOVERY_CHECKPOINT_MARKER,
    sanitizeBotAuthorizationMetaForRemote,
    projectInteractionDismissedForRemote,
    projectInteractionRequestForRemote,
    remoteWorkingDirRejectionToIpcError,
    sshAccessTarget,
    sshTunnel,
    webTunnel,
    remoteVoiceCall,
    remoteTerminal,
  } = ports;


const log = createLogger('device-link-dispatch');
const actualInboundExecutions = new Set<Promise<unknown>>();
async function drainInboundExecutions(): Promise<void> {
  while (actualInboundExecutions.size) await Promise.allSettled([...actualInboundExecutions]);
}
const executionDiagnosticLog = createLogger('device-link:execution-diagnostics');
const executionDiagnostics = new StallDiagnostics(message => executionDiagnosticLog.info(message));
const pushFailures = createPushFailureLog((summary) => log.warn('push delivery failures', summary));
function reportPushFailure(dst: string, channel: string, error: unknown): void {
  pushFailures.record(shortId(dst), channel, error instanceof DeviceLinkError ? error.code : 'UNKNOWN');
}
let readHistoryToolName = (_sessionId: string, _toolUseId: string): string => '';
function setHistoryToolNameReader(read: typeof readHistoryToolName): void { readHistoryToolName = read; }


const LEGACY_DEVICE_LINK_LOGO_KINDS: ReadonlySet<ProviderLogoKind> = new Set([
  'anthropic',
  'openai',
  'xd',
  'xai',
  'openrouter',
  'deepseek',
  'zhipu',
  'zai',
  'moonshot',
  'minimax',
  'alibaba',
]);

const MAX_CONTROLLER_NAME_LEN = 64;
const MODERN_TOPIC_CONTROLLER_CAPABILITIES: ReadonlySet<string> = new Set([
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
  CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1,
  CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1,
  CONTROLLER_CAPABILITY_HISTORY_RELINK_FOLDED_V1,
  CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1,
  CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
]);

const MAX_CONTROLLER_CAPABILITIES = 32;
const MAX_CONTROLLER_CAPABILITY_LEN = 80;
const REMOTE_MESSAGE_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:messages:list',
  'local-db:messages:around',
  'local-db:messages:around-client-id',
]);
const REMOTE_MESSAGE_CONTENT_LIMIT = 128 * 1024;
const REMOTE_TOOL_RESULT_CONTENT_LIMIT = 8 * 1024;
const REMOTE_TOOL_USE_INPUT_STRING_LIMIT = 4 * 1024;
const REMOTE_TOOL_USE_FORCED_INPUT_STRING_LIMIT = 512;
const REMOTE_TOOL_USE_METADATA_STRING_LIMIT = 1024;
const REMOTE_INVOKE_TRUNCATION_SUFFIX = '\n\n[remote content truncated: payload too large]';
const REMOTE_INVOKE_TRUNCATED_CONTENT = '[remote content truncated: payload too large]';
const REMOTE_INVOKE_FRAME_SAFETY_BYTES = 1024;
const UPDATE_RELAUNCH_NON_BLOCKING_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'local-db:sessions:get-many',
  PEER_APP_UPDATE_CHANNEL,
]);
const offlinePushQueue = createOfflinePushQueue({
  maxBytes: 2 * 1024 * 1024,
  estimateBytes: (item) => {
    try {
      const payloadBytes = measurePushPayloadBytes(item.payload);
      const ownerBytes = item.ownerStamp
        ? 48 + (item.ownerStamp.dataOwnerId ? byteLength(item.ownerStamp.dataOwnerId) : 4)
        : 0;
      return 48 + byteLength(item.channel) + byteLength(item.topic) + payloadBytes + ownerBytes;
    } catch {
      return 0;
    }
  },
});
subscriptions.onRememberedControllersExpired((deviceIds) => {
  for (const deviceId of deviceIds) offlinePushQueue.clear(deviceId);
  syncForwarding();
});

const sharedGuestPluginEngineDisplay = ports.sharedGuestPluginEngineDisplay;
const botPushChecks = new Map<string, { tail: Promise<void>; bytes: number; count: number }>();
function sendBotCheckedPush(
  dst: string, channel: string, payload: unknown, send: (payload: unknown) => void,
  failed: (error: unknown) => void, payloadBytes?: number,
): void | Promise<void> {
  const sharedTaskFence = captureSharedTaskPush(dst, channel, payload);
  if (!sharedTaskFence) return;
  const deliver = send;
  send = (projected) => { if (sharedTaskFence()) deliver(projected); };
  const needsBotProjection = hasRemoteBotSessionLookup();
  const needsSharedGuestDisplay = isSharedTaskPeer(dst)
    && !!sharedGuestPluginEngineDisplay
    && shouldEnrichSharedGuestSessionPush(channel, payload);
  if (!needsBotProjection && !needsSharedGuestDisplay) { send(payload); return; }
  let size: number;
  try { size = payloadBytes ?? measurePushPayloadBytes(payload); } catch (error) { failed(error); return; }
  const queue = botPushChecks.get(dst) ?? { tail: Promise.resolve(), bytes: 0, count: 0 };
  if (queue.count >= 64 || queue.bytes + size > 8 * 1024 * 1024) {
    failed(new DeviceLinkError('BACKPRESSURE', 'remote push authorization queue full'));
    return;
  }
  const client = activeClient;
  const linkEpoch = remoteInvokeLinkEpoch.get(dst) ?? 0;
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const atHead = queue.count === 0;
  queue.count += 1; queue.bytes += size;
  const projectPush = async (): Promise<unknown> => {
    const botProjected = needsBotProjection ? await projectRemoteBotPush(payload, channel) : payload;
    if (botProjected === null) return null;
    if (!needsSharedGuestDisplay || !sharedGuestPluginEngineDisplay) return botProjected;
    return await sharedGuestPluginEngineDisplay.enrichSessionPush(channel, botProjected)
      .catch(() => botProjected);
  };
  const early = atHead ? projectPush() : null;
  early?.catch(() => undefined);
  queue.tail = queue.tail.then(async () => {
    const projected = await (early ?? projectPush());
    if (projected !== null && activeClient === client && (remoteInvokeLinkEpoch.get(dst) ?? 0) === linkEpoch && !isControllerRevoked(dst) && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) send(projected);
  }).catch(failed).finally(() => {
    queue.count -= 1; queue.bytes -= size;
    if (queue.count === 0 && botPushChecks.get(dst) === queue) botPushChecks.delete(dst);
  });
  botPushChecks.set(dst, queue);
  return queue.tail;
}

const pushPayloadBytes = new WeakMap<object, number>();
function measurePushPayloadBytes(payload: unknown): number {
  const key = payload !== null && typeof payload === 'object' ? payload : null;
  const known = key ? pushPayloadBytes.get(key) : undefined;
  if (known !== undefined) return known;
  const json = JSON.stringify(payload);
  const bytes = json ? byteLength(json) : 0;
  if (key) pushPayloadBytes.set(key, bytes);
  return bytes;
}

const OFFLINE_QUEUEABLE_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:messages:created',
  'local-db:messages:deleted',
  'local-db:session:error-persisted',
  'maker:event',
  'maker:status-changed',
  'maker:interaction-request',
  'maker:interaction-dismissed',
  'maker:input:projection',
  'maker:goal:status-changed',
  'usage:message-turn-cost',
  'usage:message-model-mismatch',
]);

function sanitizeControllerCapabilities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (
      typeof item !== 'string'
      || item.length === 0
      || item.length > MAX_CONTROLLER_CAPABILITY_LEN
      || seen.has(item)
    ) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= MAX_CONTROLLER_CAPABILITIES) break;
  }
  return out;
}

function invokeControllerCapabilities(payload: InvokePayload): string[] {
  const metadata = payload.args?.[0];
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return [];
  return sanitizeControllerCapabilities(
    (metadata as { capabilities?: unknown }).capabilities,
  );
}

function providerPickerRequest(payload: InvokePayload): 'available' | ProviderPickerModel {
  const { retainedModel } = payload.args![0] as { retainedModel?: Partial<ProviderPickerModel> };
  if (retainedModel === undefined) return 'available';
  const { agent, modelId, providerId } = retainedModel ?? {};
  if ((agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi') ||
    typeof modelId !== 'string' || !modelId ||
    (providerId !== null && (typeof providerId !== 'string' || !providerId))) {
    throw new Error('[INVALID_PARAMS] Invalid retained model');
  }
  return { agent, modelId, providerId };
}

function optionalControllerCapabilities(
  value: { capabilities?: unknown },
): string[] | undefined {
  return Object.prototype.hasOwnProperty.call(value, 'capabilities')
    ? sanitizeControllerCapabilities(value.capabilities)
    : undefined;
}

const REMOTE_PUSH_TEXT_BUDGET_CHARS = 160_000;
const REMOTE_PUSH_MAX_DEPTH = 8;
const REMOTE_PUSH_MAX_ARRAY_ITEMS = 80;
const REMOTE_PUSH_MAX_OBJECT_KEYS = 120;
const REMOTE_PUSH_TRUNCATED_TEXT = '[device-link truncated]';

const PATH_GUARDED_CHANNELS: ReadonlyMap<string, 'workingDir' | 'baseRepo'> = new Map([
  ['maker:create-session', 'workingDir'],
  ['maker:session:create-and-enqueue', 'workingDir'],
  [ORCA_REMOTE_WORKER_OPEN_CHANNEL, 'workingDir'],
  [ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, 'workingDir'],
  ['worktree:create', 'baseRepo'],
  ['worktree:sync-branch', 'baseRepo'],
  ['worktree:checkout', 'baseRepo'],
]);

let workingDirGuard: RemoteWorkingDirGuard | null = null;

let remoteReviewInputGuard: RemoteReviewInputGuard | null = null;

function setRemoteWorkingDirGuard(
  guard: RemoteWorkingDirGuard | null,
): void {
  workingDirGuard = guard;
}

function setRemoteReviewInputGuard(guard: RemoteReviewInputGuard | null): void {
  remoteReviewInputGuard = guard;
}
let providerShareAccess: ProviderShareAccessPort | null = null;

function setProviderShareAccess(port: ProviderShareAccessPort | null): void {
  providerShareAccess = port;
  invalidateSharedProviderCatalogCache();
}

function providerShareGuestAccess(controller: string): ReturnType<ProviderShareAccessPort['guestAccess']> {
  return providerShareAccess?.guestAccess(controller) ?? null;
}

function notifyProviderShareCatalogChanged(providerId: string): void {
  invalidateSharedProviderCatalogCache();
  for (const peer of acceptedLinkControllers.keys()) {
    const catalogAccess = providerShareAccess?.catalogGuestAccess
      ? providerShareAccess.catalogGuestAccess(peer) : providerShareGuestAccess(peer);
    if (!isProviderSharePeer(peer) || catalogAccess?.providerId !== providerId) continue;
    sendPushBestEffort(peer, 'maker:provider:changed', {});
  }
}

const providerShareDenialLoggedAt = new Map<string, number>();
function logProviderShareDenial(src: string, where: string, reason?: string): void {
  const why = reason ?? (providerShareAccess ? providerShareAccess.denial?.(src) ?? 'unknown' : 'host-not-wired');
  const key = `${src}\u0000${where}\u0000${why}`;
  const now = Date.now();
  if (now - (providerShareDenialLoggedAt.get(key) ?? 0) < 60_000) return;
  if (providerShareDenialLoggedAt.size >= 256) providerShareDenialLoggedAt.clear();
  providerShareDenialLoggedAt.set(key, now);
  const peer = parseProviderSharePeer(src);
  const who = peer?.role === 'guest' ? `share ${peer.shareId.slice(0, 8)} member ${peer.memberId.slice(0, 8)}` : shortId(src);
  log.warn(`provider-share guest refused at ${where} from ${who}: ${why}`);
}
let remoteAgentHandler: RemoteAgentHandler | null = null;

async function revalidateRemoteModelAccess(): Promise<void> {
  invalidateSharedProviderCatalogCache();
  await remoteAgentHandler?.revalidateModelAccess?.();
}

function setRemoteAgentHandler(handler: RemoteAgentHandler | null): void {
  remoteAgentHandler = handler;
}
let providerGroupRemoteHandler: ProviderGroupRemoteHandler | null = null;

function setProviderGroupRemoteHandler(handler: ProviderGroupRemoteHandler | null): void {
  providerGroupRemoteHandler = handler;
  invalidateSharedProviderCatalogCache();
}

function getProviderGroupRemoteHandler(): ProviderGroupRemoteHandler | null {
  return providerGroupRemoteHandler;
}
let setupSnapshotRemoteHandler: SetupSnapshotRemoteHandler | null = null;

function setSetupSnapshotRemoteHandler(handler: SetupSnapshotRemoteHandler | null): void {
  setupSnapshotRemoteHandler = handler;
}
let setupTransferRemoteHandler: SetupTransferRemoteHandler | null = null;

function setSetupTransferRemoteHandler(handler: SetupTransferRemoteHandler | null): void {
  setupTransferRemoteHandler = handler;
}
let agentNetSwitchRemoteHandler: AgentNetSwitchRemoteHandler | null = null;

function setAgentNetSwitchRemoteHandler(handler: AgentNetSwitchRemoteHandler | null): void {
  agentNetSwitchRemoteHandler = handler;
}
let peerAppUpdateRemoteHandler: PeerAppUpdateRemoteHandler | null = null;

function setPeerAppUpdateRemoteHandler(handler: PeerAppUpdateRemoteHandler | null): void {
  peerAppUpdateRemoteHandler = handler;
}
let deviceRemoteSettingsRemoteHandler: DeviceRemoteSettingsRemoteHandler | null = null;

function setDeviceRemoteSettingsRemoteHandler(handler: DeviceRemoteSettingsRemoteHandler | null): void {
  deviceRemoteSettingsRemoteHandler = handler;
}
let wolRemoteHandler: WolRemoteHandler | null = null;

function setWolRemoteHandler(handler: WolRemoteHandler | null): void {
  wolRemoteHandler = handler;
}

const cloudPrivateInvokeHandlers = new Map<string, CloudPrivateInvokeHandler>();
function setCloudPrivateInvokeHandler(handler: CloudPrivateInvokeHandler | null): void {
  if (handler) cloudPrivateInvokeHandlers.set(handler.channel, handler);
  else cloudPrivateInvokeHandlers.clear();
}
function getCloudPrivateInvokeHandler(channel: string): CloudPrivateInvokeHandler | undefined {
  return cloudPrivateInvokeHandlers.get(channel);
}

let deviceShareDispatch: DeviceShareDispatchHost | null = null;
function setDeviceShareDispatchHost(port: DeviceShareDispatchHost | null) {
  deviceShareDispatch = port;
}

function isSameAccountController(src: string): boolean {
  return !isScopedPeer(src);
}

function admittedDeviceShare(src: string) {
  const guest = deviceShareDispatch?.capture(src);
  if (!guest) return null;
  try { return deviceShareDispatch?.host().policy(guest.shareId) ? guest : null; }
  catch { return null; }
}
let remoteTurnChangeAction: RemoteTurnChangeAction | null = null;
function setRemoteTurnChangeAction(handler: RemoteTurnChangeAction): void {
  remoteTurnChangeAction = handler;
}
let remoteXaiSubscriptionUsageReader: RemoteSubscriptionUsageReader | null = null;
let remoteClaudeSubscriptionUsageReader: RemoteSubscriptionUsageReader | null = null;
let remoteSubscriptionPoolQuotaReader: RemoteSubscriptionPoolQuotaReader | null = null;
function setRemoteSubscriptionPoolQuotaReader(reader: RemoteSubscriptionPoolQuotaReader | null): void {
  remoteSubscriptionPoolQuotaReader = reader;
}
function setRemoteClaudeSubscriptionUsageReader(reader: RemoteSubscriptionUsageReader | null): void {
  remoteClaudeSubscriptionUsageReader = reader;
}

function setRemoteXaiSubscriptionUsageReader(
  reader: RemoteSubscriptionUsageReader | null,
): void {
  remoteXaiSubscriptionUsageReader = reader;
}

function extractGuardedPath(args: unknown[], field: 'workingDir' | 'baseRepo'): string | null {
  const o = args[0];
  if (o && typeof o === 'object' && typeof (o as Record<string, unknown>)[field] === 'string') {
    const dir = (o as Record<string, string>)[field];
    return dir.trim() ? dir : null;
  }
  return null;
}

let settingsPersist: RemoteSettingsPersist | null = null;

const settingsPersistedInsideHandler = new WeakSet<object>();

function markRemoteSettingPersistedInsideHandler(result: object): void {
  settingsPersistedInsideHandler.add(result);
}

function setRemoteSettingsPersist(fn: RemoteSettingsPersist | null): void {
  settingsPersist = fn;
}

const SET_CHANNEL_FIELD: Record<string,
  | 'model' | 'effort' | 'permissionMode' | 'fastMode' | 'planModeEnabled' | 'extraDirs' | 'writableDirs'> = {
  'maker:set-model': 'model',
  'maker:set-effort': 'effort',
  'maker:set-permission-mode': 'permissionMode',
  'maker:set-fast-mode': 'fastMode',
  'maker:set-plan-mode': 'planModeEnabled',
  'maker:set-extra-dirs': 'extraDirs',
  'maker:set-writable-dirs': 'writableDirs',
};

async function persistRemoteSetting(channel: string, args: unknown[], result: unknown): Promise<void> {
  const field = SET_CHANNEL_FIELD[channel];
  if (!field || !settingsPersist) return;
  if (
    result !== null &&
    typeof result === 'object' &&
    settingsPersistedInsideHandler.has(result)
  ) {
    return;
  }
  const sessionId = args[0];
  if (typeof sessionId !== 'string') return;
  if (channel === 'maker:set-extra-dirs') {
    if (!Array.isArray(result)) return;
    await settingsPersist(sessionId, { extraDirs: result });
    return;
  }
  if (channel === 'maker:set-writable-dirs') {
    if (!Array.isArray(result)) return;
    await settingsPersist(sessionId, { writableDirs: result });
    return;
  }
  if (channel === 'maker:set-model') {
    if (
      result !== null &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      ('contextWindowConfirmationRequired' in result ||
        'contextTokensForConfirmation' in result)
    ) {
      return;
    }
    if (
      result !== null &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      (result as { superseded?: unknown }).superseded === true
    ) {
      return;
    }
    const patch: Record<string, unknown> = { model: args[1] };
    if (args.length > 2) {
      patch.providerId = normalizeSessionProviderId(typeof args[2] === 'string' ? args[2] : null);
    }
    await settingsPersist(sessionId, patch);
    return;
  }
  await settingsPersist(sessionId, { [field]: args[1] });
}

function projectRoutingForDisplay(
  routing: unknown,
): Record<string, { wireProtocol?: DisplayWireProtocol; disabled?: true }> | undefined {
  if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return undefined;
  const out: Record<string, { wireProtocol?: DisplayWireProtocol; disabled?: true }> = {};
  for (const [agent, value] of Object.entries(routing as Record<string, unknown>)) {
    const route = value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
    const wireProtocol: DisplayWireProtocol | undefined =
      route?.wireProtocol === 'openai-chat' ||
      route?.wireProtocol === 'openai-responses' ||
      route?.wireProtocol === 'google-generative-ai' ||
      route?.wireProtocol === 'anthropic-messages'
        ? route.wireProtocol
        : route?.authStrategy && route.wireProtocol === undefined
          ? agent === 'codex'
            ? 'openai-responses'
            : agent === 'claude-code'
              ? 'anthropic-messages'
              : undefined
          : undefined;
    out[agent] = {
      ...(wireProtocol ? { wireProtocol } : {}),
      ...(route?.disabled === true ? { disabled: true as const } : {}),
    };
  }
  return out;
}

function projectModelsForController(
  models: unknown,
  providerId: string,
  visibility: Record<string, boolean>,
): unknown {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return models;
  return Object.fromEntries(
    Object.entries(models as Record<string, unknown>).map(([agent, value]) => [
      agent, projectVisibleModelList(value, providerId, agent, visibility),
    ]),
  );
}

const REMOTE_MODEL_LIST_MEDIA_FIELDS = [
  'imageModels',
  'videoModels',
  'audioModels',
  'embeddingModels',
] as const;

function projectInterfaceSnapshotForTunnel(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
  const record = entry as Record<string, unknown>;
  if (!record.defaults || typeof record.defaults !== 'object' || Array.isArray(record.defaults)) return entry;
  if (Object.keys(record.defaults as Record<string, unknown>).length === 0) return entry;
  return { ...record, defaults: {} };
}

function stripLocalOnlyCatalogModelFields(model: Record<string, unknown>): Record<string, unknown> {
  const {
    userModelConfig: _userModelConfig,
    discoveredMetadata: _discoveredMetadata,
    ...projected
  } = model;
  if (projected.selectedInterface !== undefined) {
    projected.selectedInterface = projectInterfaceSnapshotForTunnel(projected.selectedInterface);
  }
  if (Array.isArray(projected.availableInterfaces)) {
    projected.availableInterfaces = projected.availableInterfaces.map(projectInterfaceSnapshotForTunnel);
  }
  return projected;
}

function projectVisibleModelList(
  value: unknown,
  providerId: string,
  agent: string,
  visibility: Record<string, boolean>,
): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((model) => {
    if (!model || typeof model !== 'object' || Array.isArray(model)) return [model];
    const { availability, upstreamGuide: _guide, ...legacyModel } = model as Record<string, unknown>;
    const visible = isModelVisible(
      visibility[`${agent}:${providerId}:${legacyModel.id}`],
      typeof legacyModel.defaultEnabled === 'boolean' ? legacyModel.defaultEnabled : undefined,
    );
    visibility[`${agent}:${providerId}:${legacyModel.id}`] = visible;
    return availability === 'requires_payment' || !visible
      ? []
      : [stripLocalOnlyCatalogModelFields(legacyModel)];
  });
}

function projectModelListForShareSource(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((model) => {
    if (!model || typeof model !== 'object' || Array.isArray(model)) return [model];
    const { availability, upstreamGuide: _guide, ...legacyModel } = model as Record<string, unknown>;
    return availability === 'requires_payment' || legacyModel.disabled === true
      ? []
      : [stripLocalOnlyCatalogModelFields(legacyModel)];
  });
}

function projectModelsForShareSource(models: unknown): unknown {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return models;
  return Object.fromEntries(
    Object.entries(models as Record<string, unknown>).map(([agent, value]) => [
      agent, projectModelListForShareSource(value),
    ]),
  );
}

const COMPACT_SCHEDULE_INDEX_ERROR_MSG_MAX_CHARS = 512;

function projectCompactScheduleSidebarIndexRun(item: unknown): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const row = item as Record<string, unknown>;
  const status = row.status;
  const isFailure = status === 'failed' || status === 'interrupted';
  const recovered = isFailure && row.failureRecovered === true;
  const rawErrorMsg = typeof row.errorMsg === 'string' && row.errorMsg.length > 0 ? row.errorMsg : undefined;
  const errorMsg = rawErrorMsg && rawErrorMsg.length > COMPACT_SCHEDULE_INDEX_ERROR_MSG_MAX_CHARS
    ? rawErrorMsg.slice(0, COMPACT_SCHEDULE_INDEX_ERROR_MSG_MAX_CHARS)
    : rawErrorMsg;
  return {
    runId: row.runId,
    scheduleId: row.scheduleId,
    scheduleName: row.scheduleName,
    scheduleStatus: row.scheduleStatus,
    ...(row.scheduleStatus === 'active' && typeof row.nextFireAt === 'number' ? { nextFireAt: row.nextFireAt } : {}),
    ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {}),
    status,
    ...(typeof row.readAt === 'number' ? { readAt: row.readAt } : {}),
    ...(typeof row.firedAt === 'number' ? { firedAt: row.firedAt } : {}),
    ...(recovered ? { failureRecovered: true } : {}),
    ...(isFailure && !recovered ? {
      ...(typeof row.finishedAt === 'number' ? { finishedAt: row.finishedAt } : {}),
      ...(typeof row.failureKind === 'string' ? { failureKind: row.failureKind } : {}),
      ...(status === 'failed' ? {
        ...(row.preRunBlocked === true ? { preRunBlocked: true as const } : {}),
        ...(row.preRunTransientQuiet === true ? { preRunTransientQuiet: true as const } : {}),
        ...(errorMsg !== undefined ? { errorMsg } : {}),
        ...(row.preRunBlocked === true && row.precheckContext !== undefined ? { precheckContext: row.precheckContext } : {}),
        ...(row.prCheckDiagnosis !== undefined ? { prCheckDiagnosis: row.prCheckDiagnosis } : {}),
        ...(row.missingPlugin !== undefined ? { missingPlugin: row.missingPlugin } : {}),
      } : {}),
    } : {}),
  };
}

function projectScheduleSidebarIndexForTunnel(result: unknown, args: readonly unknown[] = []): unknown {
  const options = args[0];
  const compact = Boolean(
    options && typeof options === 'object' && !Array.isArray(options)
    && (options as { compact?: unknown }).compact === true,
  );
  if (!compact || !result || typeof result !== 'object' || Array.isArray(result)) {
    return capScheduleSidebarIndexForTunnel(result);
  }
  const record = result as Record<string, unknown>;
  if (!Array.isArray(record.runs)) {
    return capScheduleSidebarIndexForTunnel(result);
  }
  const projected: Record<string, unknown> = {
    ...record,
    runs: record.runs.map(projectCompactScheduleSidebarIndexRun),
    ...(Array.isArray(record.inflightRunIds) ? { inflightRunIds: [] } : {}),
  };
  return capScheduleSidebarIndexForTunnel(projected);
}

function capScheduleSidebarIndexForTunnel(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const record = result as { runs?: unknown };
  if (!Array.isArray(record.runs) || record.runs.length === 0) return result;
  const pack = (runs: unknown[]) => ({ ...record, runs });
  const fits = (runs: unknown[]): boolean => {
    const serialized = safeJsonStringify(pack(runs));
    return serialized != null && encodedByteLength(serialized) <= REMOTE_SCHEDULE_INDEX_MAX_BYTES;
  };
  if (fits(record.runs)) return result;
  let lo = 1;
  let hi = record.runs.length;
  let keep = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(record.runs.slice(record.runs.length - mid))) {
      keep = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (keep === 0) return pack([]);
  return pack(record.runs.slice(record.runs.length - keep));
}

function withoutShortenedPluginUsage(channel: string, result: unknown): unknown {
  if (!messageRecord(result)) return result;
  if (channel === PLUGIN_ENGINES_INVOKE.USAGE) return routableHarnessUsage(result as unknown as GhostHarnessUsage);
  if (channel !== SUBSCRIPTION_ACCOUNTS_CHANNEL || !Array.isArray(result.accounts)) return result;
  return {
    ...result,
    accounts: result.accounts.map((account: SubscriptionAccountView) => account?.usage?.plugin?.windowsTruncated
      ? { ...account, usage: { ...account.usage, plugin: routableHarnessUsage(account.usage.plugin) } } : account),
  };
}

function projectInvokeResultForTunnel(
  channel: string,
  result: unknown,
  supportsFullLogoKinds = false,
  args: readonly unknown[] = [],
  sameAccountController = false,
  ignoreOwnerModelVisibility = false,
): unknown {
  result = withoutShortenedPluginUsage(channel, encodeModelSpeedPayload(channel, result));
  const options = args[0];
  if (channel === 'maker:list-active' && options && typeof options === 'object'
    && !Array.isArray(options) && 'summary' in options && options.summary === true
    && (Array.isArray(result) || (
      'snapshotVersion' in options && options.snapshotVersion === 2
      && result && typeof result === 'object' && !Array.isArray(result)
      && 'format' in result && result.format === 'active-sessions-v2'
      && 'sessions' in result && Array.isArray(result.sessions)
    ))) {
    const complete = !Array.isArray(result);
    const rows = Array.isArray(result) ? result : (result as { sessions: unknown[] }).sessions;
    const workerModelIds = new Set(sameAccountController ? orcaWorkerModelSessionIds(options) : []);
    const projected = rows.map((item: unknown) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const row = item as Record<string, unknown>;
      const workerModelIdentity = typeof row.sessionId === 'string' && workerModelIds.has(row.sessionId)
        ? readOrcaWorkerModelIdentity(row.workerModelIdentity) : undefined;
      return {
        sessionId: row.sessionId,
        isTurnRunning: row.isTurnRunning,
        ...(workerModelIdentity ? { workerModelIdentity } : {}),
        ...(typeof row.activityPhase === 'string' && typeof row.activityAttention === 'boolean'
          ? { activityPhase: row.activityPhase, activityAttention: row.activityAttention } : {}),
        ...(typeof row.activityCompletionToken === 'string' && row.activityCompletionToken.length > 0 && row.activityCompletionToken.length <= 128
          ? { activityCompletionToken: row.activityCompletionToken } : {}),
        ...(typeof row.activityStartedAtMs === 'number' ? { activityStartedAtMs: row.activityStartedAtMs } : {}),
        ...(typeof row.activityLastActivityAtMs === 'number' ? { activityLastActivityAtMs: row.activityLastActivityAtMs } : {}),
        ...(typeof row.activityCurrentActionSummary === 'string' && row.activityCurrentActionSummary.trim()
          ? { activityCurrentActionSummary: row.activityCurrentActionSummary.trim().slice(0, 120) } : {}),
        ...(row.worktreeProvisioningStatus === 'provisioning' || row.worktreeProvisioningStatus === 'failed'
          ? {
              worktreeProvisioningStatus: row.worktreeProvisioningStatus,
              ...(row.worktreeProvisioningStage === 'queued' || row.worktreeProvisioningStage === 'creating'
                ? { worktreeProvisioningStage: row.worktreeProvisioningStage } : {}),
              ...(typeof row.worktreeProvisioningStartedAt === 'number'
                ? { worktreeProvisioningStartedAt: row.worktreeProvisioningStartedAt } : {}),
              ...(typeof row.worktreeProvisioningError === 'string'
                ? { worktreeProvisioningError: row.worktreeProvisioningError.slice(0, 300) } : {}),
            } : {}),
      };
    });
    return complete ? { format: 'active-sessions-v2', sessions: projected } : projected;
  }
  if (channel === 'maker:schedule:list-sidebar-index-runs') {
    return projectScheduleSidebarIndexForTunnel(result, args);
  }
  if (channel === 'maker:schedule:list-runs' && Array.isArray(result)) {
    return result.map((run) => {
      if (!messageRecord(run) || !messageRecord(run.preRunHookResult)
        || run.preRunHookResult.checkSucceeded !== true) return run;
      const { checkSucceeded: _checkSucceeded, ...preRunHookResult } = run.preRunHookResult;
      return { ...run, preRunHookResult };
    });
  }
  const scheduleOptions = args[1];
  if (channel === 'maker:schedule:list'
    && scheduleOptions && typeof scheduleOptions === 'object'
    && (scheduleOptions as { sessionBindings?: unknown }).sessionBindings === true
    && Array.isArray(result)) {
    return result.filter((row) => row.targetSessionId && row.status !== 'expired').map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      targetSessionId: row.targetSessionId,
      cronExpr: row.cronExpr,
      manual: row.manual,
      recurring: row.recurring,
      intervalMs: row.intervalMs,
      ...(row.source === 'user' || row.source === 'project' || row.source === 'bot'
        ? { source: row.source }
        : {}),
      ...(row.persistentSession === true ? { persistentSession: true } : {}),
    }));
  }
  if (channel === 'maker:schedule:list'
    && scheduleOptions && typeof scheduleOptions === 'object'
    && (scheduleOptions as { summaryOnly?: unknown }).summaryOnly === true
    && Array.isArray(result)) {
    return result.map((row) => ({
      id: row.id,
      name: row.name,
      status: row.status,
      ...(row.executionMode === 'agent' || row.executionMode === 'script'
        ? { executionMode: row.executionMode } : {}),
      ...(row.source === 'user' || row.source === 'project' || row.source === 'bot'
        ? { source: row.source } : {}),
      ...(typeof row.projectConfigId === 'string' ? { projectConfigId: row.projectConfigId } : {}),
      ...(row.kind === 'cron' ? { kind: row.kind } : {}),
      ...(typeof row.cronExpr === 'string' ? { cronExpr: row.cronExpr } : {}),
      ...(typeof row.timezone === 'string' ? { timezone: row.timezone } : {}),
      ...(typeof row.recurring === 'boolean' ? { recurring: row.recurring } : {}),
      ...(typeof row.manual === 'boolean' ? { manual: row.manual } : {}),
      ...(typeof row.intervalMs === 'number' ? { intervalMs: row.intervalMs } : {}),
      ...(typeof row.agentKind === 'string' ? { agentKind: row.agentKind } : {}),
      ...(row.workspaceKind === 'project' || row.workspaceKind === 'dialogue'
        ? { workspaceKind: row.workspaceKind } : {}),
      ...(typeof row.workingDir === 'string' ? { workingDir: row.workingDir } : {}),
      ...(typeof row.targetSessionId === 'string' ? { targetSessionId: row.targetSessionId } : {}),
      ...(row.persistentSession === true ? { persistentSession: true } : {}),
      ...(row.silentWhenIdle === true ? { silentWhenIdle: true } : {}),
      ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
      ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
      ...(row.lastFiredAt !== undefined ? { lastFiredAt: row.lastFiredAt } : {}),
      ...(row.lastFinishedAt !== undefined ? { lastFinishedAt: row.lastFinishedAt } : {}),
      ...(row.nextFireAt !== undefined ? { nextFireAt: row.nextFireAt } : {}),
      ...(row.expireAt !== undefined ? { expireAt: row.expireAt } : {}),
      summaryOnly: true as const,
    }));
  }
  if (channel !== 'maker:provider:list') {
    if ((channel === 'maker:get-capabilities' || channel === 'maker:agent:status')
      && result && typeof result === 'object' && !Array.isArray(result)) {
      const continuity = readProviderMetadataContinuity(result);
      return { ...result, providerContinuity: continuity ?? { stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS } };
    }
    return result;
  }
  const r = result as { providers?: unknown; modelVisibilityOverrides?: unknown; providerOrder?: unknown;
    providerContinuity?: unknown; deferredProviderIds?: string[] };
  if (!Array.isArray(r.providers)) return result;
  const modelVisibilityOverrides = r.modelVisibilityOverrides
    && typeof r.modelVisibilityOverrides === 'object'
    && !Array.isArray(r.modelVisibilityOverrides)
    ? Object.fromEntries(
        Object.entries(r.modelVisibilityOverrides)
          .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
      )
    : {};
  const providers = (r.providers as Record<string, unknown>[]).map((p) => {
    const { upstreamGuide: _guide, ...rest } = p;
    const userThumbnail = supportsFullLogoKinds && p.source === 'user' && isProviderConnectionImage(p.customIcon);
    if (!sameAccountController || (p.source !== 'organization' && !userThumbnail)) delete rest.customIcon;
    if (!sameAccountController) {
      delete rest.subscriptionPoolTarget;
      delete rest.subscriptionAccountKeys;
      if (rest.openAiAccount && typeof rest.openAiAccount === 'object') {
        const { accountKey: _key, ...account } = rest.openAiAccount as Record<string, unknown>;
        rest.openAiAccount = account;
      }
    }
    delete rest.remoteInvocationEnabled;
    if (typeof p.remoteInvocationEnabled === 'boolean') rest.remoteInvocationEnabled = p.remoteInvocationEnabled;
    delete rest.runLocation;
    const logoKind = p.id === 'xd' && p.logoKind === 'xd'
      ? 'xd'
      : sameAccountController && p.source === 'organization' && p.logoKind === 'openai-spectrum'
      ? 'openai-spectrum'
      : sameAccountController && supportsFullLogoKinds && p.source === 'user' && isProviderConnectionIcon(p.logoKind)
      ? p.logoKind
      : typeof p.id === 'string'
        ? resolveProviderLogoKind(p.id, p.routing as ProviderLogoRouting | undefined)
        : null;
    delete rest.logoKind;
    if (
      logoKind
      && (supportsFullLogoKinds || LEGACY_DEVICE_LINK_LOGO_KINDS.has(logoKind))
    ) {
      rest.logoKind = logoKind;
    }
    const providerId = typeof p.id === 'string' ? p.id : '';
    delete rest.remoteModelIds;
    const remoteModels = providerShareAccess?.remoteModels?.(providerId);
    if (remoteModels != null) rest.remoteModelIds = remoteModels;
    const visibility = ignoreOwnerModelVisibility ? {} : (modelVisibilityOverrides ?? {});
    rest.models = ignoreOwnerModelVisibility
      ? projectModelsForShareSource(p.models)
      : projectModelsForController(p.models, providerId, visibility);
    if (Array.isArray(p.byokPluginModels)) {
      rest.byokPluginModels = p.byokPluginModels.flatMap(model => {
        if (!model || typeof model !== 'object' || Array.isArray(model)) return [model];
        if (model.availability === 'requires_payment' || model.upstreamAccess) return [];
        const { upstreamGuide: _guide, byokPluginOnly: _pluginOnly, ...remoteModel } = model;
        return [stripLocalOnlyCatalogModelFields(remoteModel)];
      });
    }
    const mediaAgent = Array.isArray(p.agents) && typeof p.agents[0] === 'string'
      ? p.agents[0] : 'claude-code';
    for (const field of REMOTE_MODEL_LIST_MEDIA_FIELDS) {
      if (Array.isArray(p[field])) {
        rest[field] = ignoreOwnerModelVisibility
          ? projectModelListForShareSource(p[field])
          : projectVisibleModelList(p[field], providerId, mediaAgent, visibility);
      }
    }
    delete rest.zhipuCodingPlanUsage;
    delete rest.zhipuCodingPlanUsageAgents;
    const runtimeAgents = ['claude-code', 'codex', 'pi'] as const;
    const view = p as unknown as import('@cindy/model-providers').ProviderView;
    if (sameAccountController && readZhipuCodingPlanAccountUsage && view.remoteInvocationEnabled === true
      && view.connected && !view.suspended && !view.removed && view.auth?.method === 'apiKey') {
      const zhipuAgents = runtimeAgents.filter(agent => isZhipuCodingPlanRoute(view.routing?.[agent]));
      if (zhipuAgents.length > 0) {
        rest.zhipuCodingPlanUsage = true;
        rest.zhipuCodingPlanUsageAgents = zhipuAgents;
      }
    }
    delete rest.kimiCodingUsageAgents;
    const kimiAgents = runtimeAgents.filter(agent => isKimiCodingProvider(view, agent));
    if (kimiAgents.length) rest.kimiCodingUsageAgents = kimiAgents;
    delete rest.opencodeGoUsageAgents;
    const opencodeGoAgents = runtimeAgents.filter(agent => isOpenCodeGoProvider(view, agent));
    if (opencodeGoAgents.length) rest.opencodeGoUsageAgents = opencodeGoAgents;
    rest.routing = projectRoutingForDisplay(p.routing);
    return rest;
  });
  const continuity = readProviderMetadataContinuity(r);
  return {
    providers,
    ...(sameAccountController && Array.isArray(r.deferredProviderIds) ? { deferredProviderIds: r.deferredProviderIds } : {}),
    ...(ignoreOwnerModelVisibility
      ? { modelVisibilityOverrides: {} }
      : modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
    ...(Array.isArray(r.providerOrder) ? { providerOrder: normalizeProviderOrder(r.providerOrder) } : {}),
    providerContinuity: continuity ?? { stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS },
  };
}

let activeClient: PeerLinks | null = null;
let embeddedClient: PeerLinks | null = null;
let daemonBridgeClient: PeerLinks | null = null;

let presenceOfflineCheck: ((deviceId: string) => boolean) | null = null;

function setDispatchPresenceOfflineCheck(
  check: ((deviceId: string) => boolean) | null,
): void {
  presenceOfflineCheck = check;
}

function isKnownUnroutable(deviceId: string): boolean {
  if (!presenceOfflineCheck?.(deviceId)) return false;
  return !acceptedLinkControllers.has(deviceId);
}
let onControllersChanged: ControllersChangedListener | null = null;
let onRemoteInvokeBusyChanged: RemoteInvokeBusyChangedListener | null = null;
let inFlightRemoteInvokeCount = 0;
const REMOTE_INVOKE_IN_FLIGHT_LIMIT = 64;
const BACKGROUND_REMOTE_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'local-db:sessions:get-many',
  'local-db:sessions:interrupted-pending',
  'maker:list-active',
  'local-db:bots:list',
  'maker:remote-resources:list',
  'maker:get-capabilities',
  'maker:provider:list',
  'maker:git-safety:get',
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
  'maker:usage:device-rows',
  'git-context:pr-refs:list-all',
]);
function withRemoteDbAdmission<T>(channel: string | undefined, fn: () => T): T {
  return channel && BACKGROUND_REMOTE_INVOKE_CHANNELS.has(channel) ? runAsBackgroundDbRpc(fn) : fn();
}
const REMOTE_SCHEDULE_INDEX_MAX_BYTES = 2 * 1024 * 1024;
const REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT = 16;
const REMOTE_INVOKE_INTERACTIVE_EXTRA_PER_CONTROLLER = 2;
const REMOTE_INVOKE_INTERACTIVE_EXTRA_GLOBAL = 4;
const REMOTE_INVOKE_COALESCED_WAITERS_PER_FLIGHT_LIMIT = REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT - 1;
const REMOTE_INVOKE_COALESCED_WAITERS_PER_CONTROLLER_LIMIT = REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT;
const REMOTE_INVOKE_COALESCED_WAITERS_GLOBAL_LIMIT = REMOTE_INVOKE_IN_FLIGHT_LIMIT;
const REMOTE_INVOKE_IN_FLIGHT_BYTES = 16 * 1024 * 1024;
const REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_BYTES = 4 * 1024 * 1024;
const REMOTE_INVOKE_FILE_BLOCK_EXTRA_PER_CONTROLLER_BYTES = 4 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_CACHE_LIMIT = 128;
const REMOTE_INVOKE_RESULT_CACHE_BYTES = 16 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_OUTBOX_LIMIT = 64;
const REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_LIMIT = 16;
const REMOTE_INVOKE_RESULT_OUTBOX_BYTES = 16 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_BYTES = 4 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_OUTBOX_RETRY_MS = 500;
const REMOTE_INVOKE_RESULT_OUTBOX_FALLBACK_SWEEP_MS = 3_000;
const REMOTE_INVOKE_RESULT_OUTBOX_OFFLINE_SWEEP_MS = 5_000;
const DEFAULT_REMOTE_INVOKE_CLIENT_WAIT_MS = 30_000;
const REMOTE_INVOKE_MAX_CLIENT_WAIT_MS = Math.max(
  DEFAULT_REMOTE_INVOKE_CLIENT_WAIT_MS,
  ...Object.values(INVOKE_TIMEOUT_OVERRIDES_MS),
  ...ACTION_INVOKE_TIMEOUTS_MS,
);
const REMOTE_INVOKE_RESULT_OUTBOX_MAX_AGE_MS = REMOTE_INVOKE_MAX_CLIENT_WAIT_MS * 2;

function outboxEntryMaxAgeMs(channel: string | undefined, args?: unknown[]): number {
  return Math.min(remoteInvokeClientBudgetMs(channel, args) * 2, REMOTE_INVOKE_RESULT_OUTBOX_MAX_AGE_MS);
}
function remoteInvokeClientBudgetMs(channel: string | undefined, args?: unknown[]): number {
  return (
    (channel && resolveRemoteInvokeTimeoutMs(channel, args, 'desktop')) ||
    DEFAULT_REMOTE_INVOKE_CLIENT_WAIT_MS
  );
}
const REMOTE_INVOKE_ORPHAN_TIMEOUT_MS = REMOTE_INVOKE_MAX_CLIENT_WAIT_MS * 2;
function remoteInvokeOrphanTimeoutMs(channel: string | undefined, args?: unknown[]): number {
  return Math.min(remoteInvokeClientBudgetMs(channel, args) * 2, REMOTE_INVOKE_ORPHAN_TIMEOUT_MS);
}
const completedRemoteInvokeResults = new Map<string, CachedRemoteInvokeResult>();
let completedRemoteInvokeResultBytes = 0;
const inFlightRemoteInvokeResults = new Map<string, InFlightRemoteInvoke>();
let inFlightRemoteInvokeBytes = 0;
let inFlightCoalescedWaiterCount = 0;
const remoteListingFlights = new Map<string, InFlightRemoteInvoke>();
const HOST_CATALOG_LISTING_CHANNELS: ReadonlySet<string> = new Set([
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:model-catalog:read',
  'maker:list-available-agents',
  'maker:list-plugin-engines',
  'maker:list-agent-commands',
  'maker:list-agent-skills',
]);
const HOST_RESOURCE_LISTING_CHANNELS: ReadonlySet<string> = new Set([
  'ghosts:composer-list',
  'maker:remote-resources:manifest',
  'maker:list-agent-commands',
  'maker:list-agent-skills',
]);

function invalidateHostRemoteListingFlights(
  pushChannel: string,
): void {
  const channels = CATALOG_SOURCE_PUSH_CHANNELS.has(pushChannel)
    || pushChannel === CONTROLLED_MODEL_CATALOG_CHANGED
    || pushChannel === PLUGIN_ENGINES_CHANGED_CHANNEL
    || pushChannel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL
    ? HOST_CATALOG_LISTING_CHANNELS
    : pushChannel === REMOTE_RESOURCE_CHANGED_CHANNEL
      ? HOST_RESOURCE_LISTING_CHANNELS
      : undefined;
  if (!channels) return;
  for (const [key, flight] of remoteListingFlights) {
    if (flight.channel !== undefined && channels.has(flight.channel)) remoteListingFlights.delete(key);
  }
}
const remoteInvokeResultOutbox = new Map<string, QueuedRemoteInvokeResult>();
let remoteInvokeResultOutboxBytes = 0;
let remoteInvokeResultOutboxCoalescedWaiterCount = 0;
let remoteInvokeResultOutboxTimer: ReturnType<typeof setTimeout> | null = null;
let remoteInvokeResultOutboxTimerDelayMs = 0;
let remoteInvokeResultOutboxFastTimer: ReturnType<typeof setTimeout> | null = null;
let outboxProgressClient: PeerLinks | null = null;
const pendingOutboxProgressPeers = new Set<string>();
let outboxProgressMicrotaskScheduled = false;
const remoteInvokeLinkEpoch = new Map<string, number>();
const viewPackageBlocks = new ViewPackageBlockQueue();
const remoteInvokeInstance = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
let remoteInvokeClearGeneration = 0;
let remoteTerminalAuthEpoch = 0;
const remoteTerminalDeviceAuthEpoch = new Map<string, number>();
function createRemoteTerminalWireEpochCounter(): Int32Array | null {
  return typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
}
let remoteTerminalGlobalWireEpoch: Int32Array | null = createRemoteTerminalWireEpochCounter();
const remoteTerminalDeviceWireEpochs = new Map<string, Int32Array>();

function getRemoteTerminalDeviceAuthEpoch(deviceId: string): number {
  return remoteTerminalDeviceAuthEpoch.get(deviceId) ?? 0;
}

function captureRemoteTerminalAuth(deviceId: string): RemoteTerminalAuthSnapshot {
  const wireEpochs: WsWireEpochCheck[] = [];
  if (remoteTerminalGlobalWireEpoch) {
    wireEpochs.push({
      buffer: remoteTerminalGlobalWireEpoch.buffer as SharedArrayBuffer,
      expected: Atomics.load(remoteTerminalGlobalWireEpoch, 0),
    });
  }
  let deviceWireEpoch = remoteTerminalDeviceWireEpochs.get(deviceId);
  if (!deviceWireEpoch) {
    const created = createRemoteTerminalWireEpochCounter();
    if (created) {
      remoteTerminalDeviceWireEpochs.set(deviceId, created);
      deviceWireEpoch = created;
    }
  }
  if (deviceWireEpoch) {
    wireEpochs.push({
      buffer: deviceWireEpoch.buffer as SharedArrayBuffer,
      expected: Atomics.load(deviceWireEpoch, 0),
    });
  }
  return {
    globalEpoch: remoteTerminalAuthEpoch,
    deviceEpoch: getRemoteTerminalDeviceAuthEpoch(deviceId),
    wireEpochs,
  };
}
const REMOTE_TERMINAL_DISABLED_RESULT: InvokeResultPayload = {
  ok: false,
  error: {
    code: 'IPC_ERROR',
    message: '[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer',
  },
};

function extractRemoteTerminalOp(
  channel: string | undefined,
  args?: unknown[],
): string | undefined {
  if (channel !== DL_REMOTE_TERMINAL_CHANNEL) return undefined;
  const op = (args?.[0] as { op?: unknown } | undefined)?.op;
  return typeof op === 'string' ? op : undefined;
}

function sanitizeArgsForOutbox(
  channel: string | undefined,
  args?: unknown[],
): unknown[] | undefined {
  if (channel !== DL_REMOTE_TERMINAL_CHANNEL || !Array.isArray(args)) return args;
  const req = args[0];
  if (!req || typeof req !== 'object' || Array.isArray(req)) return undefined;
  const record = req as Record<string, unknown>;
  const minimal: Record<string, unknown> = {};
  if (typeof record.op === 'string') minimal.op = record.op;
  if (typeof record.sessionId === 'string') minimal.sessionId = record.sessionId;
  if (typeof record.makerSessionId === 'string') minimal.makerSessionId = record.makerSessionId;
  return [minimal];
}

function isRemoteTerminalOutputBearingReply(
  op?: string,
  result?: InvokeResultPayload,
): boolean {
  if (op === 'write' || op === 'close') return false;
  if (op === 'status' && result?.ok) {
    const enabled = (result.result as { enabled?: unknown } | undefined)?.enabled;
    if (enabled === false) return false;
  }
  return true;
}

function isRemoteTerminalAuthCurrent(
  src: string,
  captured: RemoteTerminalAuthSnapshot | undefined,
): boolean {
  if (!captured) return false;
  if (captured.globalEpoch !== remoteTerminalAuthEpoch) return false;
  if (captured.deviceEpoch !== getRemoteTerminalDeviceAuthEpoch(src)) return false;
  if (isControllerRevoked(src)) return false;
  const target = remoteTerminal?.() ?? null;
  if (target?.isTerminalEnabled && !target.isTerminalEnabled()) return false;
  return true;
}

function purgeQueuedTerminalOutputs(onlySrc?: string): void {
  const prefix = onlySrc !== undefined ? `${onlySrc}\u0000` : null;
  for (const [key, cached] of completedRemoteInvokeResults) {
    if (prefix && !key.startsWith(prefix)) continue;
    if (
      cached.channel === DL_REMOTE_TERMINAL_CHANNEL &&
      isRemoteTerminalOutputBearingReply(cached.remoteTerminalOp, cached.result)
    ) {
      completedRemoteInvokeResults.delete(key);
      completedRemoteInvokeResultBytes -= cached.bytes;
    }
  }
  for (const [key, queued] of remoteInvokeResultOutbox) {
    if (onlySrc !== undefined && queued.src !== onlySrc) continue;
    if (
      queued.channel === DL_REMOTE_TERMINAL_CHANNEL &&
      queued.result.ok &&
      isRemoteTerminalOutputBearingReply(
        extractRemoteTerminalOp(queued.channel, queued.args),
        queued.result,
      )
    ) {
      const nextResult = REMOTE_TERMINAL_DISABLED_RESULT;
      const nextBytes = invokeResultOutboxBytes(nextResult, queued.fingerprint);
      remoteInvokeResultOutboxBytes += nextBytes - queued.bytes;
      const { remoteTerminalAuth: _droppedAuth, ...rest } = queued;
      remoteInvokeResultOutbox.set(key, {
        ...rest,
        result: nextResult,
        bytes: nextBytes,
      });
    }
  }
}

function invalidateRemoteTerminalAuthorization(): void {
  remoteTerminalAuthEpoch += 1;
  if (remoteTerminalGlobalWireEpoch) {
    Atomics.add(remoteTerminalGlobalWireEpoch, 0, 1);
  }
  purgeQueuedTerminalOutputs();
  activeClient?.scrubUnauthorizedPending?.();
}

function invalidateRemoteTerminalAuthorizationForDevice(deviceId: string): void {
  remoteTerminalDeviceAuthEpoch.set(deviceId, getRemoteTerminalDeviceAuthEpoch(deviceId) + 1);
  const deviceWireEpoch = remoteTerminalDeviceWireEpochs.get(deviceId);
  if (deviceWireEpoch) {
    Atomics.add(deviceWireEpoch, 0, 1);
    remoteTerminalDeviceWireEpochs.delete(deviceId);
  }
  purgeQueuedTerminalOutputs(deviceId);
  activeClient?.scrubUnauthorizedPending?.();
}
function remoteInvokeEpoch(deviceId: string): string {
  return `${remoteInvokeInstance}.${remoteInvokeClearGeneration}.${remoteInvokeLinkEpoch.get(deviceId) ?? 0}`;
}
const topicSubscriptionControllers = new Set<string>();
const acceptedLinkControllers = new Map<string, {
  connection: PeerLinks;
  inboundSession?: symbol;
  inboundOwner?: broadcastTap.DataOwnerBroadcastScope;
  epoch: number;
  generation: number;
  background: boolean;
  catalogInvalidations: boolean;
  githubPluginOrigin: boolean;
  openKey?: string;
  admittedControlRevocationVersion?: number;
  admittedDeviceRevocationVersion?: number;
  pendingCatalog?: LatestStatePushStage;
  pendingPluginCatalog?: LatestStatePushStage;
}>();

const CONTROLLER_RETAINED_VERSION_LIMIT = 4096;
const controllerRetainedStateVersion = new Map<string, { control: number; device: number }>();

function recordControllerRetainedStateVersion(
  deviceId: string,
  control: number,
  device: number,
): void {
  if (!deviceId || isScopedPeer(deviceId)) return;
  controllerRetainedStateVersion.delete(deviceId);
  if (controllerRetainedStateVersion.size >= CONTROLLER_RETAINED_VERSION_LIMIT) {
    controllerRetainedStateVersion.delete(controllerRetainedStateVersion.keys().next().value!);
  }
  controllerRetainedStateVersion.set(deviceId, { control, device });
}

function clearAcceptedControllerLinks(): void {
  for (const link of acceptedLinkControllers.values()) {
    link.pendingCatalog?.dispose();
    link.pendingPluginCatalog?.dispose();
  }
  acceptedLinkControllers.clear();
}

function templatePeerAtIngress(channel: string | undefined, peer: string, connection = activeClient) {
  if (channel !== templateCreateChannel) return;
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const link = captureInboundController(peer);
  const accepted = acceptedLinkControllers.get(peer);
  const access = ports.captureMemberAccess?.(peer, false);
  return captureTemplatePeer(peer, () => { access?.(); return !!access && connection === activeClient && link(); }, () => !!accepted && isSameAccountController(peer) && !isScopedPeer(peer) &&
    !isControllerRevoked(peer) && readDeviceLinkSettings().remoteControlEnabled &&
    broadcastTap.isDataOwnerBroadcastScopeCurrent(owner), () =>
    [remoteInvokeEpoch(peer), accepted?.connection.getPeerLinkGeneration(peer), syncRemoteControlAccessGeneration()].join(':'));
}
function captureDesktopCompanionReply(client: PeerLinks, peer: string): CompanionReplyGuard {
  const access = ports.captureMemberAccess?.(peer, false);
  const link = captureInboundController(peer);
  const epoch = remoteInvokeEpoch(peer);
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const connection = connectionOf(client, peer);
  const generation = connection.getPeerLinkGeneration(peer);
  const current = (): boolean => {
    try {
      if (!access || isHostClientMode() || activeClient !== client || !link() ||
          epoch !== remoteInvokeEpoch(peer) || generation !== connection.getPeerLinkGeneration(peer) ||
          !isSameAccountController(peer) || isScopedPeer(peer) ||
          !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) return false;
      access();
      const settings = readDeviceLinkSettings();
      return settings.remoteControlEnabled && !isControllerRevoked(peer) &&
        !isExistingLinkStaleForSettings(peer, settings) && canUsePeerDataPath(client, peer) && !isKnownUnroutable(peer);
    } catch {
      return false;
    }
  };
  let valid = current();
  return {
    isAuthorized: () => valid &&= current(),
    revokedPayload: { ok: false, error: { code: 'ACCESS_REVOKED', message: 'Companion controller changed' } },
  };
}

function captureInboundController(peer: string): () => boolean {
  const link = acceptedLinkControllers.get(peer);
  const epoch = link && (readConnectionEpoch(link.connection) ?? 0);
  return () => !!link && acceptedLinkControllers.get(peer) === link && !!activeClient &&
    connectionOf(activeClient, peer) === link.connection &&
    (!link.inboundOwner || broadcastTap.isDataOwnerBroadcastScopeCurrent(link.inboundOwner)) &&
    (readConnectionEpoch(link.connection) ?? 0) === epoch &&
    (epoch === link.epoch || (link.inboundSession !== undefined && !isScopedPeer(peer))) &&
    (link.inboundSession !== undefined
      ? link.connection.getInboundSessionToken?.(peer) === link.inboundSession
      : (link.connection.getPeerLinkGeneration?.(peer) ?? 0) === link.generation);
}
const controllerConnectionEpochByDevice = new Map<string, number>();
const controllerLinkGenerationByDevice = new Map<string, number>();
const controllerDisplayNameByDevice = new Map<string, string>();
const reportedControllerNameByDevice = new Map<string, string>();
const fallbackControllerNameByDevice = new Map<string, string>();
let onSessionsSubscribed: SessionsSubscribedListener | null = null;
let readSessionTextSnapshot: ((sessionId: string) => unknown | null) | null = null;

function setSessionTextSnapshotReader(reader: typeof readSessionTextSnapshot): void {
  readSessionTextSnapshot = reader;
}

let onOrdinaryPeerLinkAccepted: ((deviceId: string) => void) | null = null;
function setOrdinaryPeerLinkAcceptedListener(cb: typeof onOrdinaryPeerLinkAccepted): void {
  onOrdinaryPeerLinkAccepted = cb;
}

function setControllersChangedListener(cb: ControllersChangedListener | null): void {
  onControllersChanged = cb;
}

function setRemoteInvokeBusyChangedListener(
  cb: RemoteInvokeBusyChangedListener | null,
): void {
  onRemoteInvokeBusyChanged = cb;
}

function setSessionsSubscribedListener(cb: SessionsSubscribedListener | null): void {
  onSessionsSubscribed = cb;
}

function normalizeControllerName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, MAX_CONTROLLER_NAME_LEN)
    : undefined;
}

function resolveControllerName(deviceId: string, reportedName: unknown): string | undefined {
  const normalizedReportedName = normalizeControllerName(reportedName);
  if (normalizedReportedName) {
    reportedControllerNameByDevice.set(deviceId, normalizedReportedName);
  }
  return controllerDisplayNameByDevice.get(deviceId)
    ?? normalizedReportedName
    ?? reportedControllerNameByDevice.get(deviceId);
}

function clearReportedControllerName(deviceId: string): void {
  reportedControllerNameByDevice.delete(deviceId);
  fallbackControllerNameByDevice.delete(deviceId);
}

function connectionOf(client: PeerLinks, peer: string): PeerLinks {
  return client.connectionFor?.(peer) ?? client;
}

function canUsePeerDataPath(client: PeerLinks, peer: string): boolean {
  return connectionOf(client, peer).getStatus() === 'online'
    || client.hasOfflineDirectPath?.(peer) === true;
}

function readConnectionEpoch(client: PeerLinks): number | undefined {
  const candidate = client as PeerLinks & {
    getConnectionEpoch?: () => number;
  };
  return candidate.getConnectionEpoch?.();
}

function markControllerLinkActive(
  client: PeerLinks, deviceId: string, capabilities: readonly string[] = [], sameLink = false,
): void {
  const connection = connectionOf(client, deviceId);
  const epoch = readConnectionEpoch(connection);
  if (epoch !== undefined) controllerConnectionEpochByDevice.set(deviceId, epoch);
  const candidate = client as PeerLinks & {
    getPeerLinkGeneration?: (peerDeviceId: string) => number;
  };
  const linkGeneration = candidate.getPeerLinkGeneration?.(deviceId);
  if (linkGeneration !== undefined) {
    controllerLinkGenerationByDevice.set(deviceId, linkGeneration);
  }
  const previous = acceptedLinkControllers.get(deviceId);
  const background = capabilities.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1);
  const catalogInvalidations = background && capabilities.includes(CONTROLLER_CAPABILITY_ORCA_CATALOG_INVALIDATIONS_V1);
  const githubPluginOrigin = capabilities.includes(GITHUB_PLUGIN_ORIGIN_CAPABILITY);
  const generation = connection.getPeerLinkGeneration?.(deviceId) ?? 0;
  const inboundSession = connection.getInboundSessionToken?.(deviceId);
  if (sameLink && previous?.connection === connection && previous.epoch === (epoch ?? 0) && previous.inboundSession === inboundSession) {
    previous.generation = generation;
    return;
  }
  if (!previous || previous.connection !== connection || previous.epoch !== (epoch ?? 0) ||
      previous.generation !== generation || previous.inboundSession !== inboundSession || previous.background !== background ||
      previous.catalogInvalidations !== catalogInvalidations || previous.githubPluginOrigin !== githubPluginOrigin) {
    previous?.pendingCatalog?.dispose();
    previous?.pendingPluginCatalog?.dispose();
    const inboundOwner = inboundSession !== undefined && !isScopedPeer(deviceId)
      ? (previous?.inboundSession === inboundSession
          ? previous.inboundOwner
          : broadcastTap.captureDataOwnerBroadcastScope())
      : undefined;
    acceptedLinkControllers.set(deviceId, {
      connection, epoch: epoch ?? 0, generation, inboundSession, inboundOwner, background, catalogInvalidations, githubPluginOrigin,
    });
  }
}

function setControllerDisplayName(deviceId: string, name: string): void {
  const normalized = normalizeControllerName(name);
  if (normalized) {
    if (controllerDisplayNameByDevice.get(deviceId) === normalized) return;
    controllerDisplayNameByDevice.set(deviceId, normalized);
  } else {
    controllerDisplayNameByDevice.delete(deviceId);
    fallbackControllerNameByDevice.delete(deviceId);
  }
  const displayName = normalized
    ?? reportedControllerNameByDevice.get(deviceId)
    ?? deviceId.slice(0, 8);
  if (subscriptions.updateControllerMetadata(deviceId, displayName)) syncForwarding();
}

function setControllerFallbackDisplayName(deviceId: string, name: string): void {
  const normalized = normalizeControllerName(name);
  if (normalized) fallbackControllerNameByDevice.set(deviceId, normalized);
  if (
    !normalized
    || controllerDisplayNameByDevice.has(deviceId)
    || reportedControllerNameByDevice.has(deviceId)
  ) {
    return;
  }
  if (subscriptions.updateControllerMetadata(deviceId, normalized)) syncForwarding();
}

function getControllerDisplayName(deviceId: string): string | undefined {
  return (
    controllerDisplayNameByDevice.get(deviceId)
    ?? reportedControllerNameByDevice.get(deviceId)
    ?? fallbackControllerNameByDevice.get(deviceId)
  );
}

function clearControllerDisplayNames(): void {
  controllerDisplayNameByDevice.clear();
  reportedControllerNameByDevice.clear();
  fallbackControllerNameByDevice.clear();
}

const remoteExecutionTracker = createRemoteExecutionTracker({
  onChanged: () => syncForwarding(),
});

function setRemoteDesktopSessionActivity(session: RemoteDesktopSessionActivity | null): void {
  remoteExecutionTracker.setRemoteDesktopSession(session);
}

function getActiveControllers(): ActiveController[] {
  return remoteExecutionTracker.mergeControllers(
    subscriptions.getControlControllers(),
    (deviceId) => resolveControllerName(deviceId, undefined) ?? deviceId.slice(0, 8),
  );
}

function getUpdateRelaunchControllers(ignoredViewerDeviceId?: string): ActiveController[] {
  return remoteExecutionTracker.mergeControllers(
    subscriptions.getUpdateRelaunchControllers().filter(({ deviceId }) => deviceId !== ignoredViewerDeviceId),
    (deviceId) => resolveControllerName(deviceId, undefined) ?? deviceId.slice(0, 8),
  );
}

function hasInFlightRemoteInvokes(): boolean {
  return inFlightRemoteInvokeCount > 0;
}

function maintenanceActiveCount(): number {
  return Math.max(actualInboundExecutions.size, inFlightRemoteInvokeResults.size)
    + remoteInvokeResultOutbox.size
    + pendingSharedTaskOpens.size;
}

function notifyRemoteInvokeBusyChanged(busy: boolean): void {
  try {
    onRemoteInvokeBusyChanged?.(busy);
  } catch (err) {
    log.warn(`remote invoke busy listener failed: ${String(err)}`);
  }
}

function acquireRemoteInvokeBusyLease(): () => void {
  const wasBusy = hasInFlightRemoteInvokes();
  inFlightRemoteInvokeCount += 1;
  if (!wasBusy) notifyRemoteInvokeBusyChanged(true);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    inFlightRemoteInvokeCount = Math.max(0, inFlightRemoteInvokeCount - 1);
    if (!hasInFlightRemoteInvokes()) notifyRemoteInvokeBusyChanged(false);
  };
}

function shouldAcquireRemoteInvokeBusyLease(
  src: string,
  payload: InvokePayload | undefined,
): boolean {
  if (!payload || typeof payload.channel !== 'string') return false;
  if (isSharedTaskPeer(src)) {
    if (!captureSharedTaskPeer(src)?.isCurrent()) return false;
  } else if (isProviderSharePeer(src)) {
    if (!providerShareGuestAccess(src)) return false;
  } else if (!readDeviceLinkSettings().remoteControlEnabled) return false;
  if (isControllerRevoked(src)) return false;
  if (!REMOTE_INVOKE_ALLOWLIST.has(payload.channel)) return false;
  if (
    payload.channel === 'local-db:sessions:get' &&
    payload.args?.[1] === DEVICE_LINK_RECONCILIATION_PROBE_MARKER
  ) {
    return false;
  }
  return !UPDATE_RELAUNCH_NON_BLOCKING_INVOKE_CHANNELS.has(payload.channel);
}

function notifySessionsSubscribed(controllerDeviceId: string, sessionId?: string): void {
  try {
    onSessionsSubscribed?.(controllerDeviceId, sessionId);
  } catch (err) {
    log.warn(`sessions subscribe replay failed for ${shortId(controllerDeviceId)}: ${String(err)}`);
  }
}

const SESSION_ACTIVITY_STAGE_MAX_KEYS = 512;
const SESSION_ACTIVITY_DRAIN_RETRY_MS = 250;
const SESSION_ACTIVITY_WINDOW_SOFT_CAP = Math.floor(MAX_TRANSPORT_REASSEMBLIES / 2);

const canRecoverPushStage = new WeakMap<object, () => boolean>();

function canSendStagedPush(client: PeerLinks, dst: string): boolean {
  return client.canSendPush?.(dst, () => {
    if (activeClient !== client || isScopedPeer(dst)) return false;
    const settings = readDeviceLinkSettings();
    if (!settings.remoteControlEnabled || settings.revokedControllers.includes(dst)) return false;
    const link = acceptedLinkControllers.get(dst);
    const stages = [sessionActivityStages.get(dst), sessionPatchStages.get(dst), scheduleEventPushStages.get(dst),
      latestStatePushStages.get(dst), listMessagePushStages.get(dst), link?.pendingCatalog, link?.pendingPluginCatalog, sessionSyncStages.get(dst)];
    return stages.some(stage => stage !== undefined && canRecoverPushStage.get(stage)?.() === true);
  }) !== false;
}

function canSendSessionState(dst: string): boolean {
  return !!activeClient && canUsePeerDataPath(activeClient, dst)
    && canSendStagedPush(activeClient, dst)
    && (typeof activeClient.getReliableSendQueueDepth !== 'function'
      || activeClient.getReliableSendQueueDepth(dst) < SESSION_ACTIVITY_WINDOW_SOFT_CAP);
}

function canParkPushStage(dst: string, client: PeerLinks | null = activeClient): boolean {
  if (!client) return true;
  if (client.hasReliableSendProgress?.(dst) === false) return false;
  return !canSendSessionState(dst);
}

function sendSessionState(dst: string, channel: string, payload: unknown, ownerStamp?: PushOwnerStamp): void {
  if (!canSendSessionState(dst)) throw new DeviceLinkError('BACKPRESSURE', 'peer state window full');
  if (ownerStamp === undefined) activeClient!.sendPush(dst, channel, payload);
  else activeClient!.sendPush(dst, channel, payload, ownerStamp);
}

const MAKER_EVENT_BATCH_WINDOW_MS = 120;
const MAKER_EVENT_BATCH_MAX_EVENTS = 64;
const MAKER_EVENT_BATCH_MAX_BYTES = 256 * 1024;

const makerEventBatchStages = new Map<string, MakerEventBatchStage>();

const MAKER_EVENT_WINDOW_SOFT_CAP = 16;
const SESSION_SYNC_RETRY_MS = 250;
const SESSION_SYNC_FAILURE_RETRY_MS = 2_000;
const MAKER_SPEED_RECEIVED_AT = Symbol('makerSpeedReceivedAt');
type MakerStatusPush = Record<string, unknown> & {
  [MAKER_SPEED_RECEIVED_AT]?: number;
  event?: { type?: unknown; data?: { tokenSpeed?: TokenSpeedSnapshot } };
};

function anchorMakerSpeedSampleAge(payload: unknown): unknown {
  const frame = payload as MakerStatusPush | null;
  if (frame?.event?.type !== 'status' || frame.event.data?.tokenSpeed?.measurement?.sampleAgeMs === undefined) {
    return payload;
  }
  return { ...frame, [MAKER_SPEED_RECEIVED_AT]: Date.now() };
}

function refreshMakerSpeedSampleAge(payload: unknown): unknown {
  const frame = payload as MakerStatusPush | null;
  const receivedAt = frame?.[MAKER_SPEED_RECEIVED_AT];
  if (receivedAt === undefined || !frame) return payload;
  const { [MAKER_SPEED_RECEIVED_AT]: _, event, ...rest } = frame;
  const speed = event?.data?.tokenSpeed;
  const measurement = speed?.measurement;
  if (measurement?.sampleAgeMs === undefined) return { ...rest, event };
  const sampleAgeMs = measurement.sampleAgeMs + Math.max(0, Date.now() - receivedAt);
  return {
    ...rest,
    event: { ...event, data: { ...event?.data, tokenSpeed: { ...speed, measurement: { ...measurement, sampleAgeMs } } } },
  };
}

function isNonFinalTextPush(payload: unknown): boolean {
  const event = (payload as { event?: { type?: unknown; data?: { isFinal?: unknown } } } | null)?.event;
  return event?.type === 'text' && event.data?.isFinal === false;
}

const sessionSyncStages = new Map<string, {
  sessions: Map<string, boolean>;
  timer: ReturnType<typeof setTimeout> | null;
  ownerStamp?: PushOwnerStamp;
  startedAt: number;
}>();

function clearSessionSyncStage(dst: string): void {
  const stage = sessionSyncStages.get(dst);
  if (stage?.timer) clearTimeout(stage.timer);
  sessionSyncStages.delete(dst);
}

function stageSessionSync(dst: string, sessionId: string, historyRequired = true, retryDelayMs = SESSION_SYNC_RETRY_MS): void {
  if (!subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1)) return;
  let stage = sessionSyncStages.get(dst);
  if (!stage) {
    stage = { sessions: new Map(), timer: null, ownerStamp: broadcastTap.getSafeDataOwnerPushStamp?.(), startedAt: Date.now() };
    const current = stage;
    canRecoverPushStage.set(stage, () => makerEventBatchOwnerStampEquals(current.ownerStamp, broadcastTap.getSafeDataOwnerPushStamp?.())
      && [...current.sessions.keys()].some(sid => subscriptions.controllerHasTopic(dst, `session:${sid}`)));
    sessionSyncStages.set(dst, stage);
    log.debug(`session sync repair queued to=${shortId(dst)}`
      + ` queueDepth=${activeClient?.getReliableSendQueueDepth?.(dst) ?? 0}`
      + ` writable=${activeClient?.canSendPush?.(dst) !== false}`);
  }
  stage.sessions.set(sessionId, historyRequired || stage.sessions.get(sessionId) === true);
  if (stage.sessions.size > SESSION_ACTIVITY_STAGE_MAX_KEYS) {
    stage.sessions.delete(stage.sessions.keys().next().value!);
  }
  if (stage.timer) {
    if (retryDelayMs !== SESSION_SYNC_FAILURE_RETRY_MS) return;
    clearTimeout(stage.timer);
  }
  stage.timer = setTimeout(() => {
    stage.timer = null;
    if (!activeClient || !canUsePeerDataPath(activeClient, dst)
      || !makerEventBatchOwnerStampEquals(stage.ownerStamp, broadcastTap.getSafeDataOwnerPushStamp?.())) {
      clearSessionSyncStage(dst);
      return;
    }
    for (const sid of stage.sessions.keys()) {
      if (!subscriptions.controllerHasTopic(dst, `session:${sid}`)) {
        stage.sessions.delete(sid);
        continue;
      }
      if (!canSendStagedPush(activeClient, dst)
        || (activeClient.getReliableSendQueueDepth?.(dst) ?? 0) >= MAKER_EVENT_WINDOW_SOFT_CAP) break;
      flushMakerEventBatchesForSession(dst, sid);
      try {
        const snapshot = readSessionTextSnapshot?.(sid);
        const payload = {
          ...(snapshot && typeof snapshot === 'object' ? snapshot : {}),
          sessionId: sid,
          resyncRequired: stage.sessions.get(sid) === true || !snapshot,
        };
        const ownerStamp = broadcastTap.getSafeDataOwnerPushStamp?.();
        let admissionFailed = false;
        sendBotCheckedPush(dst, SESSION_SYNC_CHANNEL, payload,
          (projected) => {
            if (activeClient && subscriptions.controllerHasTopic(dst, `session:${sid}`)) {
              activeClient.sendPush(dst, SESSION_SYNC_CHANNEL, projected, ownerStamp);
              log.debug(`session sync repair admitted to=${shortId(dst)}`
                + ` session=${shortId(sid)} stageAgeMs=${Date.now() - stage.startedAt}`
                + ` resyncRequired=${payload.resyncRequired}`);
            }
          },
          () => {
            admissionFailed = true;
            const currentStage = sessionSyncStages.get(dst);
            stageSessionSync(dst, sid, payload.resyncRequired,
              currentStage && currentStage !== stage ? SESSION_SYNC_RETRY_MS : SESSION_SYNC_FAILURE_RETRY_MS);
          });
        if (admissionFailed) break;
        stage.sessions.delete(sid);
      } catch {
        stageSessionSync(dst, sid, stage.sessions.get(sid), SESSION_SYNC_FAILURE_RETRY_MS);
        break;
      }
    }
    const next = stage.sessions.entries().next().value;
    if (next) stageSessionSync(dst, next[0], next[1]);
    else clearSessionSyncStage(dst);
  }, retryDelayMs);
  (stage.timer as unknown as { unref?: () => void }).unref?.();
}

function makerEventBatchOwnerStampEquals(
  a: PushOwnerStamp | undefined,
  b: PushOwnerStamp | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;
}

function deltaSiblingObjectsEqual(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  skipKey: string,
): boolean {
  if (typeof a.toJSON === 'function' || typeof b.toJSON === 'function') return false;
  let aCount = 0;
  for (const key in a) {
    if (!Object.prototype.hasOwnProperty.call(a, key) || key === skipKey) continue;
    const av = a[key];
    if (av === undefined || typeof av === 'function' || typeof av === 'symbol') continue;
    aCount += 1;
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    const bv = b[key];
    if (av === bv && (av === null || (typeof av !== 'object' && typeof av !== 'bigint'))) continue;
    const as = safeJsonStringify(av);
    const bs = safeJsonStringify(bv);
    if (as === null || as !== bs) return false;
  }
  let bCount = 0;
  for (const key in b) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || key === skipKey) continue;
    const bv = b[key];
    if (bv === undefined || typeof bv === 'function' || typeof bv === 'symbol') continue;
    bCount += 1;
  }
  return aCount === bCount;
}

function hasSurrogateBoundary(left: string, right: string): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const last = left.charCodeAt(left.length - 1);
  const first = right.charCodeAt(0);
  return last >= 0xd800 && last <= 0xdbff && first >= 0xdc00 && first <= 0xdfff;
}

function coalesceMakerTextDelta(
  previous: unknown,
  incoming: unknown,
): { payload: unknown; deltaBytes: number | null } | null {
  const read = (value: unknown) => {
    if (!value || typeof value !== 'object') return null;
    const p = value as Record<string, unknown>;
    if (typeof p.persistId !== 'string' || !p.persistId) return null;
    const event = p.event as Record<string, unknown> | undefined;
    const data = event?.data as Record<string, unknown> | undefined;
    if (event?.type !== 'text' || data?.isFinal !== false || data.isFullText === true
      || typeof data.text !== 'string') return null;
    return { p, event, data, text: data.text };
  };
  const a = read(previous);
  const b = read(incoming);
  if (!a || !b) return null;
  if (
    !deltaSiblingObjectsEqual(a.p, b.p, 'event')
    || !deltaSiblingObjectsEqual(a.event, b.event, 'data')
    || !deltaSiblingObjectsEqual(a.data, b.data, 'text')
  ) {
    return null;
  }
  const merged = { ...b.p, event: { ...b.event, data: { ...b.data, text: a.text + b.text } } };
  const prevBytes = pushPayloadBytes.get(previous as object);
  if (prevBytes !== undefined && !hasSurrogateBoundary(a.text, b.text)) {
    const addedBytes = byteLength(JSON.stringify(b.text)) - 2;
    pushPayloadBytes.set(merged, prevBytes + addedBytes);
    return { payload: merged, deltaBytes: addedBytes };
  }
  return { payload: merged, deltaBytes: null };
}

function stageMakerEventPush(
  dst: string,
  sessionId: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
): void {
  const payloadBytes = estimateMakerEventBytes(payload);
  const stagedTail = makerEventBatchStages.get(dst)?.batches.get(sessionId)?.at(-1);
  if (
    stagedTail
    && stagedTail.events.length > 0
    && makerEventBatchOwnerStampEquals(stagedTail.ownerStamp, ownerStamp)
    && stagedTail.bytes + payloadBytes > MAKER_EVENT_BATCH_MAX_BYTES
  ) {
    flushMakerEventBatchesForSession(dst, sessionId);
  }
  let stage = makerEventBatchStages.get(dst);
  if (!stage) {
    stage = { batches: new Map(), timer: null };
    makerEventBatchStages.set(dst, stage);
  }
  let segments = stage.batches.get(sessionId);
  if (!segments) {
    segments = [];
    stage.batches.set(sessionId, segments);
  }
  let tail = segments.at(-1);
  if (!tail || !makerEventBatchOwnerStampEquals(tail.ownerStamp, ownerStamp)) {
    tail = { events: [], bytes: 0, ...(ownerStamp ? { ownerStamp } : {}) };
    segments.push(tail);
  }
  const previous = tail.events.at(-1);
  const coalesced = coalesceMakerTextDelta(previous, payload);
  if (coalesced) {
    tail.events[tail.events.length - 1] = coalesced.payload;
    tail.bytes += coalesced.deltaBytes !== null
      ? coalesced.deltaBytes
      : estimateMakerEventBytes(coalesced.payload) - estimateMakerEventBytes(previous);
  } else {
    tail.events.push(payload);
    tail.bytes += payloadBytes;
  }
  if (
    tail.events.length >= MAKER_EVENT_BATCH_MAX_EVENTS
    || tail.bytes >= MAKER_EVENT_BATCH_MAX_BYTES
  ) {
    flushMakerEventBatchesForSession(dst, sessionId);
    return;
  }
  scheduleMakerEventBatchFlush(dst, stage);
}

function stripGhostGrantPreviewsForPeer(
  dst: string,
  channel: string,
  payload: unknown,
): unknown {
  if (
    channel !== MAKER_PUSH.INTERACTION_REQUEST ||
    !payload ||
    typeof payload !== 'object' ||
    !('request' in payload) ||
    supportsRemoteGhostGrantPlatform(getControllerPlatform(dst))
  ) {
    return payload;
  }
  const original = (payload as { request: unknown }).request;
  const withoutPreviews = stripGhostGrantPreviewsForRemote(original);
  return withoutPreviews === original
    ? payload
    : { ...(payload as Record<string, unknown>), request: withoutPreviews };
}

function drainOfflinePushQueueTo(src: string, topics: readonly string[]): void {
  const batchCapable = subscriptions.controllerSupports(
    src,
    CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
  );
  for (const queued of offlinePushQueue.drain(src, topics)) {
    if (queued.channel === SESSION_ACTIVITY_CHANNEL && !canReceiveSessionActivity(src, queued.payload, queued.requiresOrcaWorkerActivity)) continue;
    const replayPayload = stripGhostGrantPreviewsForPeer(
      src,
      queued.channel,
      queued.payload,
    );
    const sessionId = batchCapable && queued.channel === MAKER_PUSH.EVENT
      ? readPushSessionId(replayPayload)
      : null;
    if (
      sessionId !== null
      && estimateMakerEventBytes(replayPayload) < MAKER_EVENT_BATCH_MAX_BYTES
    ) {
      stageMakerEventPush(src, sessionId, replayPayload, queued.ownerStamp);
      continue;
    }
    flushMakerEventBatchesForSessionPush(src, queued.channel, replayPayload);
    sendPushBestEffort(src, queued.channel, replayPayload, queued.ownerStamp,
      queued.channel === SESSION_ACTIVITY_CHANNEL && (queued.requiresOrcaWorkerActivity || isOrcaWorkerActivityPayload(queued.payload))
        ? () => canReceiveSessionActivity(src, queued.payload, queued.requiresOrcaWorkerActivity) : undefined);
  }
  flushMakerEventBatchesFor(src);
}

function flushMakerEventBatchesForSession(dst: string, sessionId: string): void {
  const stage = makerEventBatchStages.get(dst);
  if (!stage) return;
  const outcome = createMakerEventBatchFlushOutcome();
  flushMakerEventBatchSession(dst, stage, sessionId, outcome);
  reportMakerEventBatchFlushOutcome(dst, outcome);
}

function readPushSessionId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const sessionId = (payload as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

function stagedListMessageWasDeleted(staged: LatestStatePush | undefined, deleted: unknown): boolean {
  if (!staged) return false;
  const record = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const payload = record(deleted);
  const message = record(record(staged.payload)?.message);
  if (!payload || !message) return true;
  const deletedIds = new Set<string>();
  for (const value of [payload.messageId, payload.clientId, ...(Array.isArray(payload.clientIds) ? payload.clientIds : [])]) {
    if (typeof value === 'string' && value.length > 0) deletedIds.add(value);
  }
  if (deletedIds.size === 0) return true;
  return [message.id, message.clientId].some((id) => typeof id === 'string' && deletedIds.has(id));
}

function estimateMakerEventBytes(payload: unknown): number {
  try {
    return measurePushPayloadBytes(payload);
  } catch {
    return 0;
  }
}

function scheduleMakerEventBatchFlush(dst: string, stage: MakerEventBatchStage): void {
  if (stage.timer) return;
  stage.timer = setTimeout(() => {
    stage.timer = null;
    const current = makerEventBatchStages.get(dst);
    if (current) flushMakerEventBatchStage(dst, current);
  }, MAKER_EVENT_BATCH_WINDOW_MS);
  (stage.timer as unknown as { unref?: () => void }).unref?.();
}

function createMakerEventBatchFlushOutcome(): MakerEventBatchFlushOutcome {
  return { offline: false, droppedEvents: 0 };
}

function reportMakerEventBatchFlushOutcome(
  dst: string,
  outcome: MakerEventBatchFlushOutcome,
): void {
  if (outcome.droppedEvents === 0) return;
  const line = `maker:event batch flush to ${shortId(dst)}: `
    + `${outcome.offline ? 'relay offline' : 'send rejected'}, `
    + `dropped ${outcome.droppedEvents} event(s)`;
  if (outcome.offline) log.debug(line);
  else log.warn(line);
}

function flushMakerEventBatchStage(dst: string, stage: MakerEventBatchStage): void {
  const outcome = createMakerEventBatchFlushOutcome();
  for (const sessionId of [...stage.batches.keys()]) {
    flushMakerEventBatchSession(dst, stage, sessionId, outcome);
  }
  reportMakerEventBatchFlushOutcome(dst, outcome);
}

function flushMakerEventBatchSession(
  dst: string,
  stage: MakerEventBatchStage,
  sessionId: string,
  outcome: MakerEventBatchFlushOutcome,
): void {
  const segments = stage.batches.get(sessionId);
  stage.batches.delete(sessionId);
  if (stage.batches.size === 0 && stage.timer) {
    clearTimeout(stage.timer);
    stage.timer = null;
  }
  if (!segments) return;
  for (const segment of segments) {
    while (segment.events.length > 0) {
      const slice = takeMakerEventBatchSlice(segment);
      if (slice.length === 0) break;
      if (!subscriptions.controllerHasTopic(dst, `session:${sessionId}`)) continue;
      if (outcome.offline) {
        outcome.droppedEvents += slice.length;
        continue;
      }
      const payload: MakerEventBatchPayload = { sessionId, events: slice.map(refreshMakerSpeedSampleAge) };
      const historyRequired = !slice.every(isNonFinalTextPush);
      try {
        if (!activeClient || !canUsePeerDataPath(activeClient, dst)) {
          throw new DeviceLinkError('NOT_CONNECTED', 'relay offline');
        }
        if (
          subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1)
          && (activeClient.canSendPush?.(dst) === false
            || sessionSyncStages.get(dst)?.sessions.has(sessionId)
            || (activeClient.getReliableSendQueueDepth?.(dst) ?? 0) >= MAKER_EVENT_WINDOW_SOFT_CAP)
        ) {
          stageSessionSync(dst, sessionId, historyRequired);
          continue;
        }
        sendBotCheckedPush(dst, MAKER_EVENT_BATCH_CHANNEL, payload, (projected) => {
          if (segment.ownerStamp === undefined) activeClient?.sendPush(dst, MAKER_EVENT_BATCH_CHANNEL, projected);
          else activeClient?.sendPush(dst, MAKER_EVENT_BATCH_CHANNEL, projected, segment.ownerStamp);
        }, () => {
          outcome.droppedEvents += slice.length;
          stageSessionSync(dst, sessionId, historyRequired);
        }, slice.reduce<number>((bytes, event) => bytes + estimateMakerEventBytes(event) + 1, byteLength(sessionId) + 32));
      } catch (err) {
        stageSessionSync(dst, sessionId, historyRequired);
        if (err instanceof DeviceLinkError && err.code === 'NOT_CONNECTED') {
          outcome.offline = true;
        }
        outcome.droppedEvents += slice.length;
      }
    }
  }
}

function takeMakerEventBatchSlice(segment: MakerEventBatchSegment): unknown[] {
  const slice: unknown[] = [];
  let bytes = 0;
  while (segment.events.length > 0 && slice.length < MAKER_EVENT_BATCH_MAX_EVENTS) {
    const next = segment.events[0];
    const nextBytes = estimateMakerEventBytes(next);
    if (slice.length > 0 && bytes + nextBytes > MAKER_EVENT_BATCH_MAX_BYTES) break;
    segment.events.shift();
    slice.push(next);
    bytes += nextBytes;
  }
  segment.bytes = Math.max(0, segment.bytes - bytes);
  return slice;
}

function flushMakerEventBatchesFor(dst: string): void {
  const stage = makerEventBatchStages.get(dst);
  if (!stage || stage.batches.size === 0) return;
  flushMakerEventBatchStage(dst, stage);
}

function flushMakerEventBatchesForSessionPush(
  dst: string,
  channel: string,
  payload: unknown,
): void {
  if (channel === MAKER_EVENT_BATCH_CHANNEL) return;
  const stage = makerEventBatchStages.get(dst);
  if (!stage || stage.batches.size === 0) return;
  const sessionId = readPushSessionId(payload);
  if (!sessionId || !stage.batches.has(sessionId)) return;
  flushMakerEventBatchesForSession(dst, sessionId);
}

function dropMakerEventBatch(dst: string, sessionId: string): void {
  const stage = makerEventBatchStages.get(dst);
  if (!stage) return;
  if (!stage.batches.delete(sessionId)) return;
  if (stage.batches.size === 0) clearMakerEventBatchStage(dst);
}

function clearMakerEventBatchStage(dst: string): void {
  const stage = makerEventBatchStages.get(dst);
  if (!stage) return;
  if (stage.timer) clearTimeout(stage.timer);
  makerEventBatchStages.delete(dst);
}

function clearAllMakerEventBatchStages(): void {
  for (const dst of [...makerEventBatchStages.keys()]) clearMakerEventBatchStage(dst);
}
const sessionActivityStages = new Map<string, SessionActivityPushStage>();
const sessionPatchStages = new Map<string, SessionPatchStage>();
const latestStatePushStages = new Map<string, LatestStatePushStage>();
const listMessagePushStages = new Map<string, LatestStatePushStage>();
const pushStageOwnerScope = new WeakMap<
  LatestStatePushStage,
  ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope>
>();
const scheduleEventPushStages = new Map<string, ScheduleEventPushStage>();

const LIST_MESSAGE_STAGE_MAX_KEYS = 64;
const LIST_MESSAGE_STAGE_MAX_BYTES = 2 * 1024 * 1024;

function clearLatestStatePushStage(dst: string): void {
  latestStatePushStages.get(dst)?.dispose();
  latestStatePushStages.delete(dst);
}

function clearListMessagePushStage(dst: string): void {
  listMessagePushStages.get(dst)?.dispose();
  listMessagePushStages.delete(dst);
}

function clearScheduleEventPushStage(dst: string): void {
  scheduleEventPushStages.get(dst)?.dispose();
  scheduleEventPushStages.delete(dst);
}

function wakePeerPushStages(dst?: string): void {
  if (dst !== undefined) {
    sessionActivityStages.get(dst)?.nudge();
    sessionPatchStages.get(dst)?.nudge();
    scheduleEventPushStages.get(dst)?.nudge();
    latestStatePushStages.get(dst)?.nudge();
    listMessagePushStages.get(dst)?.nudge();
    const link = acceptedLinkControllers.get(dst);
    link?.pendingCatalog?.nudge();
    link?.pendingPluginCatalog?.nudge();
    return;
  }
  for (const stage of sessionActivityStages.values()) stage.nudge();
  for (const stage of sessionPatchStages.values()) stage.nudge();
  for (const stage of scheduleEventPushStages.values()) stage.nudge();
  for (const stage of latestStatePushStages.values()) stage.nudge();
  for (const stage of listMessagePushStages.values()) stage.nudge();
  for (const link of acceptedLinkControllers.values()) {
    link.pendingCatalog?.nudge();
    link.pendingPluginCatalog?.nudge();
  }
}

function stageScheduleEventPush(
  dst: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
): void {
  let stage = scheduleEventPushStages.get(dst);
  if (stage && !makerEventBatchOwnerStampEquals(stage.ownerStamp, ownerStamp)) {
    clearScheduleEventPushStage(dst);
    stage = undefined;
  }
  if (!stage) {
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const subscribed = () => broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && subscriptions.getControllersForTopic('sessions').includes(dst);
    const created: ScheduleEventPushStage = new ScheduleEventPushStage(ownerStamp,
      () => {
        if (!subscribed()) {
          if (scheduleEventPushStages.get(dst) === created) clearScheduleEventPushStage(dst);
          return false;
        }
        return canSendSessionState(dst);
      },
      async (item, isCurrent) => {
        let failure: unknown;
        await sendBotCheckedPush(dst, 'maker:schedule:event', item, (projected) => {
          if (!isCurrent() || !subscribed()) return;
          sendSessionState(dst, 'maker:schedule:event', projected, ownerStamp);
          observeRemoteSendPush('maker:schedule:event', projected);
        }, (error) => { failure = error; });
        if (failure) throw failure;
      },
      (error) => reportPushFailure(dst, 'maker:schedule:event', error),
      () => canParkPushStage(dst),
    );
    canRecoverPushStage.set(created, () => created.size > 0 && subscribed());
    stage = created;
    scheduleEventPushStages.set(dst, stage);
  }
  stage.enqueue(payload);
}

function stageLatestStatePush(
  dst: string,
  key: string,
  channel: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
  isItemCurrent?: () => boolean,
): void {
  const currentScope = broadcastTap.captureDataOwnerBroadcastScope();
  if (
    ownerStamp
    && currentScope.ownerStamp
    && !makerEventBatchOwnerStampEquals(ownerStamp, currentScope.ownerStamp)
  ) {
    return;
  }
  let stage = latestStatePushStages.get(dst);
  const existingOwner = stage ? pushStageOwnerScope.get(stage) : undefined;
  if (stage && (!existingOwner || !broadcastTap.isDataOwnerBroadcastScopeCurrent(existingOwner))) {
    clearLatestStatePushStage(dst);
    stage = undefined;
  }
  if (!stage) {
    const owner = currentScope;
    const subscribed = () => broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && subscriptions.getControllersForTopic('sessions').includes(dst);
    const created: LatestStatePushStage = new LatestStatePushStage(undefined,
      () => {
        if (!subscribed()) {
          if (latestStatePushStages.get(dst) === created) clearLatestStatePushStage(dst);
          return false;
        }
        return canSendSessionState(dst);
      },
      async (item, isCurrent) => {
        let failure: unknown;
        await sendBotCheckedPush(dst, item.channel, item.payload, (projected) => {
          if (!isCurrent() || !subscribed()) return;
          sendSessionState(dst, item.channel, projected, item.ownerStamp);
          observeRemoteSendPush(item.channel, projected);
        }, (error) => { failure = error; });
        if (failure) throw failure;
      },
      (item, error) => reportPushFailure(dst, item.channel, error),
      () => canParkPushStage(dst),
    );
    pushStageOwnerScope.set(created, owner);
    canRecoverPushStage.set(created, () => created.hasCurrentItem() && subscribed());
    stage = created;
    latestStatePushStages.set(dst, stage);
  }
  stage.enqueue(key, {
    channel,
    payload,
    ...(ownerStamp ? { ownerStamp } : {}),
    ...(isItemCurrent ? { isCurrent: isItemCurrent } : {}),
  });
}

function stageListMessagePush(
  dst: string,
  sessionId: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
): void {
  const currentScope = broadcastTap.captureDataOwnerBroadcastScope();
  if (
    ownerStamp
    && currentScope.ownerStamp
    && !makerEventBatchOwnerStampEquals(ownerStamp, currentScope.ownerStamp)
  ) {
    return;
  }
  let stage = listMessagePushStages.get(dst);
  const existingOwner = stage ? pushStageOwnerScope.get(stage) : undefined;
  if (stage && (!existingOwner || !broadcastTap.isDataOwnerBroadcastScopeCurrent(existingOwner))) {
    clearListMessagePushStage(dst);
    stage = undefined;
  }
  if (!stage) {
    const owner = currentScope;
    const subscribed = () => broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && receivesListMessages(dst);
    const created: LatestStatePushStage = new LatestStatePushStage(undefined,
      () => {
        if (!subscribed()) {
          if (listMessagePushStages.get(dst) === created) clearListMessagePushStage(dst);
          return false;
        }
        return canSendSessionState(dst);
      },
      async (item, isCurrent) => {
        let failure: unknown;
        await sendBotCheckedPush(dst, item.channel, item.payload, (projected) => {
          if (!isCurrent() || !subscribed()) return;
          sendSessionState(dst, item.channel, projected, item.ownerStamp);
          observeRemoteSendPush(item.channel, projected);
        }, (error) => { failure = error; });
        if (failure) throw failure;
      },
      (item, error) => reportPushFailure(dst, item.channel, error),
      () => canParkPushStage(dst),
      { maxKeys: LIST_MESSAGE_STAGE_MAX_KEYS, maxBytes: LIST_MESSAGE_STAGE_MAX_BYTES },
    );
    pushStageOwnerScope.set(created, owner);
    canRecoverPushStage.set(created, () => created.hasCurrentItem() && subscribed());
    stage = created;
    listMessagePushStages.set(dst, stage);
  }
  const bytes = estimateMakerEventBytes(payload);
  stage.enqueue(sessionId, {
    channel: 'local-db:messages:created',
    payload,
    bytes,
    ...(ownerStamp ? { ownerStamp } : {}),
    isCurrent: () => receivesListMessages(dst) && !subscriptions.controllerHasTopic(dst, `session:${sessionId}`),
  });
}

function clearSessionPatchStage(dst: string): void {
  sessionPatchStages.get(dst)?.dispose();
  sessionPatchStages.delete(dst);
}

function stageSessionPatch(dst: string, payload: unknown, ownerStamp?: PushOwnerStamp): void {
  const patch = payload as SessionPatch | null;
  if (!patch || typeof patch.sessionId !== 'string' || !patch.sessionId
    || !patch.patch || typeof patch.patch !== 'object' || Array.isArray(patch.patch)) return;
  const subscriptionTopic = isSharedTaskPeer(dst) ? sharedTaskMetadataTopic('local-db:sessions:patched', patch)! : 'sessions';
  let stage = sessionPatchStages.get(dst);
  if (stage && !makerEventBatchOwnerStampEquals(stage.ownerStamp, ownerStamp)) {
    clearSessionPatchStage(dst);
    stage = undefined;
  }
  if (!stage) {
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const created: SessionPatchStage = new SessionPatchStage(ownerStamp,
      () => {
        if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
          || !subscriptions.getControllersForTopic(subscriptionTopic).includes(dst)) {
          if (sessionPatchStages.get(dst) === created) clearSessionPatchStage(dst);
          return false;
        }
        return canSendSessionState(dst);
      },
      async (item, isCurrent) => {
        let failure: unknown;
        await sendBotCheckedPush(dst, 'local-db:sessions:patched', item, (projected) => {
          if (!isCurrent() || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
            || !subscriptions.getControllersForTopic(subscriptionTopic).includes(dst)) return;
          sendSessionState(dst, 'local-db:sessions:patched', projected, ownerStamp);
        }, (error) => { failure = error; });
        if (failure) throw failure;
      },
      (error) => reportPushFailure(dst, 'local-db:sessions:patched', error),
      () => canParkPushStage(dst),
    );
    canRecoverPushStage.set(created, () => created.size > 0 && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && subscriptions.getControllersForTopic(subscriptionTopic).includes(dst));
    stage = created;
    sessionPatchStages.set(dst, stage);
  }
  stage.enqueue(patch);
}

function sessionActivityKey(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const sessionId = (payload as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : null;
}

function canReceiveSessionActivity(dst: string, payload: unknown, requiresWorker = false): boolean {
  return !(requiresWorker || isOrcaWorkerActivityPayload(payload))
    || subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1);
}

function stageSessionActivityPush(
  dst: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
  requiresOrcaWorkerActivity = isOrcaWorkerActivityPayload(payload),
): void {
  const key = sessionActivityKey(payload);
  if (!key || !canReceiveSessionActivity(dst, payload, requiresOrcaWorkerActivity)) return;
  let stage = sessionActivityStages.get(dst);
  if (!stage) {
    const created: SessionActivityPushStage = new SessionActivityPushStage(
      SESSION_ACTIVITY_STAGE_MAX_KEYS,
      SESSION_ACTIVITY_DRAIN_RETRY_MS,
      () => {
        if (!isSharedTaskPeer(dst) && !subscriptions.getControllersForTopic('sessions').includes(dst)) {
          if (sessionActivityStages.get(dst) === created) clearSessionActivityStage(dst);
          return false;
        }
        return canSendSessionState(dst);
      },
      (itemKey, item) => canReceiveSessionActivity(dst, item.payload, item.requiresOrcaWorkerActivity)
        && (!isSharedTaskPeer(dst) || subscriptions.getControllersForTopic(`session:${itemKey}`).includes(dst)),
      (itemKey, item, isCurrent) => {
        let failure: unknown;
        const pending = sendBotCheckedPush(dst, SESSION_ACTIVITY_CHANNEL, item.payload, (projected) => {
          if (sessionActivityStages.get(dst) !== created || !isCurrent()
            || !canReceiveSessionActivity(dst, item.payload, item.requiresOrcaWorkerActivity)
            || (isSharedTaskPeer(dst) && !subscriptions.getControllersForTopic(`session:${itemKey}`).includes(dst))) return;
          sendSessionState(dst, SESSION_ACTIVITY_CHANNEL, projected, item.ownerStamp);
        }, (error) => { failure = error; });
        if (pending) {
          return pending.then(() => {
            if (failure) throw failure;
          });
        }
        if (failure) throw failure;
      },
      (_item, err) => log.warn(`session activity push dropped for ${shortId(dst)}: ${String(err)}`),
      () => canParkPushStage(dst),
    );
    canRecoverPushStage.set(created, () => subscriptions.getControllersForTopic('sessions').includes(dst)
      && created.hasItem(item => makerEventBatchOwnerStampEquals(item.ownerStamp, broadcastTap.getSafeDataOwnerPushStamp?.())));
    stage = created;
    sessionActivityStages.set(dst, stage);
  }
  stage.enqueue(key, {
    payload, ...(ownerStamp ? { ownerStamp } : {}),
    ...(requiresOrcaWorkerActivity ? { requiresOrcaWorkerActivity: true } : {}),
  });
}

function clearSessionActivityStage(dst: string): void {
  clearHistoryNotices(dst);
  const stage = sessionActivityStages.get(dst);
  if (!stage) return;
  stage.dispose();
  sessionActivityStages.delete(dst);
}

function clearSessionsPushStages(dst: string): void {
  clearSessionActivityStage(dst);
  clearSessionPatchStage(dst);
  clearLatestStatePushStage(dst);
  clearListMessagePushStage(dst);
  clearScheduleEventPushStage(dst);
}

function clearAllSessionActivityStages(): void {
  pushFailures.flush();
  for (const dst of historyNoticeStages.keys()) clearHistoryNotices(dst);
  for (const dst of [...sessionActivityStages.keys()]) clearSessionActivityStage(dst);
  for (const dst of [...sessionPatchStages.keys()]) clearSessionPatchStage(dst);
  for (const dst of [...latestStatePushStages.keys()]) clearLatestStatePushStage(dst);
  for (const dst of [...listMessagePushStages.keys()]) clearListMessagePushStage(dst);
  for (const dst of [...scheduleEventPushStages.keys()]) clearScheduleEventPushStage(dst);
}

function publishHostTaskActivity(read: () => ForegroundHostTaskActivity | null, target?: string): void {
  if (!activeClient || !hasRemoteBotSessionLookup() || !readDeviceLinkSettings().remoteControlEnabled) return;
  const peers = subscriptions.getControllersForTopic('sessions').filter(dst =>
    (!target || dst === target) && isSameAccountController(dst) && !isControllerRevoked(dst)
      && subscriptions.controllerSupports(dst, TASK_ACTIVITY_CAPABILITY));
  if (!peers.length) return;
  const summary = read();
  if (!summary) return;
  const stamp = broadcastTap.getSafeDataOwnerPushStamp?.();
  for (const dst of peers) stageLatestStatePush(dst, TASK_ACTIVITY_SNAPSHOT, TASK_ACTIVITY_SNAPSHOT, summary, stamp);
}

function pushSessionActivityToController(
  controllerDeviceId: string,
  payload: unknown,
): void {
  if (!activeClient) return;
  const sessionId = sessionActivityKey(payload);
  const topic: Topic = isSharedTaskPeer(controllerDeviceId) && sessionId ? `session:${sessionId}` : 'sessions';
  if (!subscriptions.getControllersForTopic(topic).includes(controllerDeviceId)) return;
  stageSessionActivityPush(controllerDeviceId, payload, broadcastTap.getSafeDataOwnerPushStamp?.());
}

const historyNoticeStages = new Map<string, Map<string, { ownerStamp?: PushOwnerStamp; timer: ReturnType<typeof setTimeout> }>>();
function stageHistoryNotice(dst: string, sessionId: string, ownerStamp?: PushOwnerStamp): void {
  const pending = historyNoticeStages.get(dst) ?? new Map();
  if (pending.has(sessionId)) return;
  if (pending.size >= 100) return;
  const timer = setTimeout(() => {
    pending.delete(sessionId);
    if (pending.size === 0) historyNoticeStages.delete(dst);
    if (!subscriptions.getControllersForTopic(`session:${sessionId}`).includes(dst)) return;
    if (!isSharedTaskPeer(dst) && subscriptions.historyWorkPatchTarget(dst, sessionId)) {
      sendHistoryWorkUpdate(dst, sessionId, ownerStamp);
    } else sendPushBestEffort(dst, 'maker:history-view-changed', { sessionId }, ownerStamp);
  }, 500);
  pending.set(sessionId, { timer, ownerStamp });
  historyNoticeStages.set(dst, pending);
}

const historyWorkRuns = new Map<string, { again: boolean; ownerStamp?: PushOwnerStamp }>();
function sendHistoryWorkUpdate(dst: string, sessionId: string, ownerStamp?: PushOwnerStamp): void {
  const runKey = `${dst}\u0000${sessionId}`;
  const running = historyWorkRuns.get(runKey);
  if (running) {
    running.again = true;
    running.ownerStamp = ownerStamp;
    return;
  }
  const state = { again: true, ownerStamp };
  historyWorkRuns.set(runKey, state);
  const subscribed = () => subscriptions.getControllersForTopic(`session:${sessionId}`).includes(dst);
  void (async () => {
    try {
      while (state.again && subscribed()) {
        state.again = false;
        const target = subscriptions.historyWorkPatchTarget(dst, sessionId);
        if (!target) {
          sendPushBestEffort(dst, 'maker:history-view-changed', { sessionId }, state.ownerStamp);
          continue;
        }
        const startedAt = Date.now();
        const result = await buildHistoryWorkPatch(sessionId, target.shape);
        log.debug(`history work update ${result.kind} in ${Date.now() - startedAt}ms`);
        if (!subscribed() || result.kind === 'unchanged') continue;
        if (result.kind === 'patch' && subscriptions.recordHistoryWorkPatch(dst, sessionId, target.seq, result.shape)) {
          sendPushBestEffort(dst, HISTORY_WORK_PATCH_CHANNEL, result.patch, state.ownerStamp);
        } else sendPushBestEffort(dst, 'maker:history-view-changed', { sessionId }, state.ownerStamp);
      }
    } finally {
      historyWorkRuns.delete(runKey);
    }
  })();
}
function clearHistoryNotices(dst: string): void {
  for (const item of historyNoticeStages.get(dst)?.values() ?? []) clearTimeout(item.timer);
  historyNoticeStages.delete(dst);
}

function receivesListMessages(dst: string): boolean {
  return !isSharedTaskPeer(dst) && !isProviderSharePeer(dst)
    && subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1)
    && subscriptions.controllerHasTopic(dst, 'sessions');
}

function listMessagePayload(dst: string, sessionId: string, payload: unknown): unknown {
  return receivesListMessages(dst) && !subscriptions.controllerHasTopic(dst, `session:${sessionId}`)
    ? { ...(payload as object), listMessage: true } : payload;
}

const BACKGROUND_CATALOG_CHANNELS = new Set([
  'maker:provider:changed', 'maker:agents:changed', CONTROLLED_MODEL_CATALOG_CHANGED,
  PLUGIN_ENGINES_CHANGED_CHANNEL, CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
]);
const PLUGIN_CATALOG_INVALIDATION_CHANNELS = new Set<string>([
  PLUGIN_ENGINES_CHANGED_CHANNEL, CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
]);

function isCatalogPeerAllowed(dst: string, settings: DeviceLinkSettings): boolean {
  return !isScopedPeer(dst) && settings.remoteControlEnabled && !settings.revokedControllers.includes(dst);
}

function canVerifyCatalog(dst: string): boolean {
  const link = acceptedLinkControllers.get(dst);
  return link?.catalogInvalidations === true && !link.pendingCatalog?.size;
}

function sendCatalogInvalidation(
  client: PeerLinks, dst: string, channel: string, ownerStamp?: PushOwnerStamp, payload: unknown = {},
): void {
  const linkCurrent = captureInboundController(dst);
  const link = acceptedLinkControllers.get(dst);
  if (!link?.catalogInvalidations) {
    sendPushBestEffort(dst, channel, payload, ownerStamp, () =>
      linkCurrent() && isCatalogPeerAllowed(dst, readDeviceLinkSettings()) && canUsePeerDataPath(client, dst));
    return;
  }
  const send = (nextChannel: string, nextPayload: unknown) => {
    sendSessionState(dst, nextChannel, nextPayload, ownerStamp);
    observeRemoteSendPush(nextChannel, nextPayload);
  };
  if (!link.pendingCatalog?.size && canSendSessionState(dst)) {
    try {
      send(channel, payload);
      return;
    } catch {
    }
  }
  if (!link.pendingCatalog || !makerEventBatchOwnerStampEquals(link.pendingCatalog.ownerStamp, ownerStamp)) {
    link.pendingCatalog?.dispose();
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const current = () => linkCurrent() && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && isCatalogPeerAllowed(dst, readDeviceLinkSettings());
    const stage = new LatestStatePushStage(ownerStamp,
      () => {
        if (current()) return canSendSessionState(dst);
        stage.dispose();
        if (link.pendingCatalog === stage) link.pendingCatalog = undefined;
        return false;
      },
      async (item, isCurrent) => {
        if (isCurrent()) send(item.channel, item.payload);
      },
      (item, error) => {
        reportPushFailure(dst, item.channel, error);
        if (!current()) return;
        deactivateController(dst, 'catalog-invalidation-failed', undefined, undefined, true);
        try { client.closeLink(dst, 'transport-timeout', 'inbound'); }
        catch (closeError) { reportPushFailure(dst, item.channel, closeError); }
      },
      () => canParkPushStage(dst, client),
    );
    canRecoverPushStage.set(stage, () => stage.size > 0 && current());
    link.pendingCatalog = stage;
  }
  link.pendingCatalog.enqueue(channel, { channel, payload });
}

const MAX_PENDING_PLUGIN_CATALOG_KEYS = 8;

function sendPluginCatalogInvalidation(
  client: PeerLinks,
  dst: string,
  channel: string,
  ownerStamp?: PushOwnerStamp,
  payload: unknown = {},
  coalesceKey: string = channel,
): void {
  const linkCurrent = captureInboundController(dst);
  const link = acceptedLinkControllers.get(dst);
  if (!link) {
    sendPushBestEffort(dst, channel, payload, ownerStamp, () =>
      linkCurrent() && isCatalogPeerAllowed(dst, readDeviceLinkSettings()) && canUsePeerDataPath(client, dst));
    return;
  }
  const send = (nextChannel: string, nextPayload: unknown) => {
    sendSessionState(dst, nextChannel, nextPayload, ownerStamp);
    observeRemoteSendPush(nextChannel, nextPayload);
  };
  if (!link.pendingPluginCatalog?.size && canSendSessionState(dst)) {
    try {
      send(channel, payload);
      return;
    } catch {
    }
  }
  if (!link.pendingPluginCatalog || !makerEventBatchOwnerStampEquals(link.pendingPluginCatalog.ownerStamp, ownerStamp)) {
    link.pendingPluginCatalog?.dispose();
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const current = () => linkCurrent() && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && isCatalogPeerAllowed(dst, readDeviceLinkSettings());
    const stage = new LatestStatePushStage(
      ownerStamp,
      () => {
        if (current()) return canSendSessionState(dst);
        stage.dispose();
        if (link.pendingPluginCatalog === stage) link.pendingPluginCatalog = undefined;
        return false;
      },
      async (item, isCurrent) => {
        if (isCurrent()) send(item.channel, item.payload);
      },
      (item, error) => {
        reportPushFailure(dst, item.channel, error);
      },
      () => canParkPushStage(dst, client),
    );
    canRecoverPushStage.set(stage, () => stage.size > 0 && current());
    link.pendingPluginCatalog = stage;
  }
  if (link.pendingPluginCatalog.size >= MAX_PENDING_PLUGIN_CATALOG_KEYS) {
    link.pendingPluginCatalog.enqueue(channel, { channel, payload: {} });
    return;
  }
  link.pendingPluginCatalog.enqueue(coalesceKey, { channel, payload });
}

function forwardProviderGroupChange(
  client: PeerLinks, topic: Topic, payload: unknown, ownerStamp?: PushOwnerStamp,
): void {
  const legacyRefresh = (payload as { refreshProviders?: unknown } | null)?.refreshProviders === true;
  const subscribers = new Set(subscriptions.getControllersForTopic(topic));
  const settings = readDeviceLinkSettings();
  for (const [dst, link] of acceptedLinkControllers) {
    if (!isCatalogPeerAllowed(dst, settings) || !captureInboundController(dst)()) continue;
    if (link.catalogInvalidations) {
      sendCatalogInvalidation(client, dst, PROVIDER_GROUP_CHANGED_CHANNEL, ownerStamp);
    } else if (legacyRefresh && (link.background || subscribers.has(dst)) && canUsePeerDataPath(client, dst)) {
      sendCatalogInvalidation(client, dst, 'maker:provider:changed', ownerStamp);
    }
  }
}

function endWebTunnelsForClosedTask(channel: string, payload: unknown): void {
  if (channel !== 'local-db:sessions:patched') return;
  const { sessionId, patch } = (payload ?? {}) as Partial<SessionPatch>;
  if (sessionId && (patch?.status === 'archived' || patch?.status === 'deleted')) webTunnel?.()?.sessionEnded(sessionId);
}

function forwardPluginPreview(payload: unknown, ownerStamp?: PushOwnerStamp): boolean {
  const { target, ...event } = (payload ?? {}) as { target?: unknown };
  if (typeof target !== 'string' || !activeClient || !isCatalogPeerAllowed(target, readDeviceLinkSettings())
    || !subscriptions.controllerSupports(target, PLUGIN_PREVIEW_OPEN_CAPABILITY)
    || !captureInboundController(target)() || !canUsePeerDataPath(activeClient, target)) return false;
  try {
    activeClient.sendPush(target, PLUGIN_PREVIEW_OPEN_CHANNEL, event, ownerStamp);
    return true;
  } catch (error) {
    reportPushFailure(target, PLUGIN_PREVIEW_OPEN_CHANNEL, error);
    return false;
  }
}

function forwardPush(channel: string, payload: unknown, ownerStamp?: PushOwnerStamp): boolean | void {
  if (channel === PLUGIN_PREVIEW_OPEN_CHANNEL) return forwardPluginPreview(payload, ownerStamp);
  endWebTunnelsForClosedTask(channel, payload);
  if ((channel === MAKER_PUSH.INTERACTION_REQUEST || channel === MAKER_PUSH.INTERACTION_DISMISSED)
      && payload && typeof payload === 'object' && 'publisherConfirmation' in payload) {
    const { publisherConfirmation, ...event } = payload as { publisherConfirmation: unknown; sessionId?: string };
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    if (!activeClient || publisherConfirmation !== true || !event.sessionId || !ownerStamp ||
        !makerEventBatchOwnerStampEquals(ownerStamp, owner.ownerStamp) || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) return;
    const settings = readDeviceLinkSettings();
    let forwarded = false;
    for (const dst of acceptedLinkControllers.keys()) {
      if (isCatalogPeerAllowed(dst, settings) && subscriptions.controllerHasTopic(dst, `session:${event.sessionId}`)
          && subscriptions.controllerSupports(dst, PLUGIN_PUBLISH_CONFIRM_CAPABILITY)
          && captureInboundController(dst)() && canUsePeerDataPath(activeClient, dst)) {
        sendPushBestEffortAuthorized(dst, channel, event, ownerStamp);
        forwarded = true;
      }
    }
    return forwarded;
  }
  if ((channel === MAKER_PUSH.INTERACTION_REQUEST || channel === MAKER_PUSH.INTERACTION_DISMISSED)
      && payload && typeof payload === 'object' && 'phoneDiagnosticTarget' in payload) {
    const { phoneDiagnosticTarget: dst, ...outgoing } = payload as {
      phoneDiagnosticTarget: unknown; sessionId?: string; request?: { kind?: string };
    };
    if (typeof dst === 'string' && isCatalogPeerAllowed(dst, readDeviceLinkSettings())
        && (channel === MAKER_PUSH.INTERACTION_DISMISSED || outgoing.request?.kind === 'phone_diagnostics')
        && activeClient && subscriptions.controllerHasTopic(dst, `session:${outgoing.sessionId}`)
        && subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_PHONE_DIAGNOSTICS_V1)
        && captureInboundController(dst)() && canUsePeerDataPath(activeClient, dst)) {
      try { activeClient.sendPush(dst, channel, outgoing, ownerStamp); } catch { }
    }
    return;
  }
  const requiresOrcaWorkerActivity = channel === SESSION_ACTIVITY_CHANNEL && isOrcaWorkerActivityPayload(payload);
  if (!requiresOrcaWorkerActivity) {
    remoteExecutionTracker.observeBroadcast(channel, payload);
  }
  invalidateHostRemoteListingFlights(channel);
  if (
    channel === PROVIDER_GROUP_CHANGED_CHANNEL
    || (BACKGROUND_CATALOG_CHANNELS.has(channel) && !PLUGIN_CATALOG_INVALIDATION_CHANNELS.has(channel))
  ) {
    invalidateSharedProviderCatalogCache();
  }
  releaseSharedTaskWatchesOnWorkdirChange(channel, payload);
  if (!activeClient) return;
  const topic = topicForPush(channel, payload);
  if (!topic) return;
  const recentWorkdirsChanged = channel === RECENT_WORKDIRS_CHANGED_CHANNEL;
  const prContextChanged = channel === PR_STATUS_CHANGED_CHANNEL || channel === PR_REFS_CHANGED_CHANNEL;
  if (recentWorkdirsChanged || prContextChanged) {
    const scope = broadcastTap.captureDataOwnerBroadcastScope();
    if (!ownerStamp?.dataOwnerId || !broadcastTap.isDataOwnerBroadcastScopeCurrent(scope)
      || ownerStamp.dataOwnerId !== scope.ownerStamp?.dataOwnerId
      || ownerStamp.ownerGeneration !== scope.ownerStamp?.ownerGeneration) return;
  }
  const backgroundCatalogChange = BACKGROUND_CATALOG_CHANNELS.has(channel);
  if (channel === PROVIDER_GROUP_CHANGED_CHANNEL || backgroundCatalogChange) {
    const scope = broadcastTap.captureDataOwnerBroadcastScope();
    if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(scope)) return;
    if (ownerStamp && (ownerStamp.dataOwnerId !== scope.ownerStamp?.dataOwnerId
      || ownerStamp.ownerGeneration !== scope.ownerStamp?.ownerGeneration)) return;
    if (channel === PROVIDER_GROUP_CHANGED_CHANNEL) {
      forwardProviderGroupChange(activeClient, topic, payload, ownerStamp);
      return;
    }
  }
  const catalogSource = (channel === CONTROLLED_MODEL_CATALOG_CHANGED || channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL)
    ? (payload as { sourcePeer?: string } | null)?.sourcePeer : undefined;
  let remotePayload = recentWorkdirsChanged || channel === PLUGIN_ENGINES_CHANGED_CHANNEL
    ? {}
    : channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL
      ? (typeof catalogSource === 'string' && catalogSource && !isScopedPeer(catalogSource)
        ? { sourceDeviceId: catalogSource }
        : {})
      : catalogSource === undefined ? payload : {};
  if (
    channel === 'local-db:messages:created' &&
    payload &&
    typeof payload === 'object' &&
    'message' in payload
  ) {
    const msg = (payload as { message: unknown }).message;
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) {
      const sanitized = sanitizeRemoteMessage(msg as Record<string, unknown>);
      if (sanitized !== msg) {
        remotePayload = { ...payload, message: sanitized };
      }
    }
  }
  if (
    channel === MAKER_PUSH.INTERACTION_REQUEST &&
    payload &&
    typeof payload === 'object' &&
    'request' in payload
  ) {
    const request = projectInteractionRequestForRemote(
      (payload as { request: unknown }).request,
    );
    if (request === null) return;
    remotePayload = { ...payload, request };
  }
  if (channel === MAKER_PUSH.INTERACTION_DISMISSED) {
    remotePayload = projectInteractionDismissedForRemote(remotePayload);
  }
  if (
    channel === COMPOSER_DRAFT_CHANGED_CHANNEL &&
    remotePayload &&
    typeof remotePayload === 'object' &&
    'draft' in remotePayload
  ) {
    remotePayload = projectComposerDraftChangedEventForRemote(
      remotePayload as ComposerDraftChangedEvent,
    );
  }
  const sharedTaskTopic = sharedTaskMetadataTopic(channel, remotePayload);
  const listMessage = isListMessagePush(channel, remotePayload);
  const targetsFor = (known: boolean): string[] => {
    const lookup = known ? subscriptions.getKnownControllersForTopic : subscriptions.getControllersForTopic;
    const ordinary = [...new Set([...lookup(topic), ...(listMessage
      ? lookup('sessions').filter(receivesListMessages) : [])])];
    if (recentWorkdirsChanged || prContextChanged) return ordinary.filter(dst => !isScopedPeer(dst) && captureInboundController(dst)());
    if (catalogSource !== undefined) {
      const sourceIndex = ordinary.indexOf(catalogSource);
      if (sourceIndex !== -1) ordinary.splice(sourceIndex, 1);
    }
    if (!sharedTaskTopic) return channel === SESSION_ACTIVITY_CHANNEL
      ? ordinary.filter(dst => canReceiveSessionActivity(dst, remotePayload, requiresOrcaWorkerActivity)) : ordinary;
    const shared = lookup(sharedTaskTopic).filter((dst) => isSharedTaskPeer(dst)
      && captureSharedTaskPush(dst, channel, remotePayload)?.() === true);
    const targets = [...new Set([...ordinary, ...shared])];
    return channel === SESSION_ACTIVITY_CHANNEL
      ? targets.filter(dst => canReceiveSessionActivity(dst, remotePayload, requiresOrcaWorkerActivity)) : targets;
  };
  const dsts = targetsFor(false);
  if (backgroundCatalogChange) {
    const settings = readDeviceLinkSettings();
    const isPluginOnlyInvalidation = PLUGIN_CATALOG_INVALIDATION_CHANNELS.has(channel);
    for (const [dst, link] of acceptedLinkControllers) {
      if (dst === catalogSource) continue;
      const subscriptionIndex = dsts.indexOf(dst);
      if (isPluginOnlyInvalidation) {
        if (!link.background && subscriptionIndex < 0) continue;
        if (subscriptionIndex >= 0) dsts.splice(subscriptionIndex, 1);
        const linkCurrent = captureInboundController(dst);
        if (!isCatalogPeerAllowed(dst, settings) || !linkCurrent()) continue;
        const coalesceKey = catalogSource ? `${channel}:${catalogSource}` : channel;
        sendPluginCatalogInvalidation(activeClient, dst, channel, ownerStamp, remotePayload, coalesceKey);
        continue;
      }
      if (!link.background) continue;
      if (subscriptionIndex >= 0 && !link.catalogInvalidations) continue;
      if (subscriptionIndex >= 0) dsts.splice(subscriptionIndex, 1);
      if (!isCatalogPeerAllowed(dst, settings) || !captureInboundController(dst)()
        || (!link.catalogInvalidations && !canUsePeerDataPath(activeClient, dst))) continue;
      sendCatalogInvalidation(activeClient, dst, channel, ownerStamp, subscriptionIndex >= 0 ? remotePayload : {});
    }
  }
  const pushClient = activeClient;
  const liveTargets = dsts.filter((dst) => canUsePeerDataPath(pushClient, dst));
  const batchTargets = channel === MAKER_PUSH.EVENT && liveTargets.length > 0
    ? new Set(
      liveTargets.filter(
        (dst) => subscriptions.controllerSupports(
          dst,
          CONTROLLER_CAPABILITY_MAKER_EVENT_BATCH_V1,
        ),
      ),
    )
    : null;
  const batchEligibleSessionId = batchTargets
    ? readPushSessionId(remotePayload)
    : null;
  const projectToolBodies = createToolBodyPushProjector(channel, remotePayload);
  const limitLiveResult = createToolResultLiveLimiter(channel, remotePayload,
    (sessionId, toolUseId) => readHistoryToolName(sessionId, toolUseId));
  const mobilePayloads = new Map<unknown, unknown>();
  const projectedPayloadFor = (dst: string): unknown => {
    const supports = (capability: string) => subscriptions.controllerSupports(dst, capability);
    const base = isSharedTaskPeer(dst) || isProviderSharePeer(dst) ? remotePayload
      : limitLiveResult(projectToolBodies(supports), supports);
    if (!subscriptions.controllerSupports(dst, DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1)) return base;
    if (!mobilePayloads.has(base)) mobilePayloads.set(base, projectMobileToolPush(channel, base));
    return mobilePayloads.get(base);
  };
  const payloadFor = (dst: string, forOfflineQueue = false): unknown => {
    let projected = projectedPayloadFor(dst);
    if (channel === 'local-db:sessions:patched'
      && !subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1)) {
      projected = withoutPluginEngineSwitchIntent(projected);
    }
    if (listMessage && receivesListMessages(dst)) {
      if (channel === 'local-db:messages:created') {
        const push = projected as { message: Record<string, unknown> };
        projected = { ...push, message: versionMessageBody(push.message) };
      }
      projected = listMessagePayload(dst, readPushSessionId(remotePayload)!, projected);
    }
    if (forOfflineQueue) {
      if (
        channel === MAKER_PUSH.INTERACTION_REQUEST &&
        projected &&
        typeof projected === 'object' &&
        'request' in projected
      ) {
        const original = (projected as { request: unknown }).request;
        const withoutPreviews = stripGhostGrantPreviewsForRemote(original);
        if (withoutPreviews !== original) {
          projected = { ...(projected as Record<string, unknown>), request: withoutPreviews };
        }
      }
    } else {
      projected = stripGhostGrantPreviewsForPeer(dst, channel, projected);
    }
    if (isSharedTaskPeer(dst)) projected = redactSharedGuestPush(channel, projected);
    return channel === MAKER_PUSH.EVENT ? anchorMakerSpeedSampleAge(projected) : projected;
  };
  const historySessionId = readPushSessionId(remotePayload);
  const latestStateKey = latestStatePushKey(channel, remotePayload);
  const deferred = historySessionId !== null && isDeferredHistoryPush(channel, remotePayload,
    (id) => readHistoryToolName(historySessionId, id));
  const thinkingLine = deferred && historySessionId !== null && thinkingDeltaUpdatesWorkLine(historySessionId, remotePayload);
  const offlineTargets = targetsFor(true)
    .filter((dst) => !liveTargets.includes(dst));
  const keptFolded = (dst: string) => deferred && historySessionId !== null
    && subscriptions.keepsFoldedAcrossLink(dst, historySessionId);
  for (const dst of offlineTargets) {
    if (deferred && historySessionId && (subscriptions.hasHistoryView(dst, historySessionId) || keptFolded(dst))) continue;
    if (isSharedTaskPeer(dst) && captureSharedTaskPush(dst, channel, remotePayload)?.() !== true) continue;
    const sharedMetadata = isSharedTaskPeer(dst) && sharedTaskTopic !== null;
    if (OFFLINE_QUEUEABLE_PUSH_CHANNELS.has(channel) || sharedMetadata) {
      offlinePushQueue.enqueue(dst, {
        channel,
        payload: payloadFor(dst, true),
        ...(requiresOrcaWorkerActivity ? { requiresOrcaWorkerActivity: true } : {}),
        topic: sharedMetadata ? sharedTaskTopic : listMessage && receivesListMessages(dst)
          && !subscriptions.controllerHasTopic(dst, `session:${historySessionId}`) ? 'sessions' : topic,
        ...(ownerStamp ? { ownerStamp } : {}),
      });
    }
  }
  if (
    historySessionId !== null
    && (channel === 'local-db:messages:deleted'
      || (channel === 'local-db:sessions:patched'
        && ((remotePayload as SessionPatch | null)?.patch?.status === 'deleted'
          || (remotePayload as SessionPatch | null)?.patch?.status === 'archived')))
  ) {
    for (const stage of listMessagePushStages.values()) {
      if (channel !== 'local-db:messages:deleted' || stagedListMessageWasDeleted(stage.peek(historySessionId), remotePayload)) {
        stage.delete(historySessionId);
      }
    }
  }
  for (const dst of liveTargets) {
    let targetPayload = payloadFor(dst);
    const kept = keptFolded(dst);
    if (deferred && historySessionId && (kept || subscriptions.hasHistoryView(dst, historySessionId, true))) {
      const folded = kept || subscriptions.projectsHistoryDetails(dst, historySessionId);
      const event = (remotePayload as { event?: { type?: string; data?: { stage?: string } } })?.event;
      if (!folded || event?.type !== 'thinking' || event.data?.stage !== 'delta'
        || (thinkingLine && subscriptions.historyWorkPatchTarget(dst, historySessionId))) stageHistoryNotice(dst, historySessionId, ownerStamp);
      if (folded) {
        const boundary = channel === MAKER_PUSH.EVENT ? deferredToolBoundary(remotePayload) : null;
        if (boundary === null) continue;
        targetPayload = boundary;
      }
    }
    const willBatch = batchEligibleSessionId !== null && batchTargets!.has(dst)
      && estimateMakerEventBytes(targetPayload) < MAKER_EVENT_BATCH_MAX_BYTES;
    if (!willBatch && makerEventBatchStages.size > 0) {
      flushMakerEventBatchesForSessionPush(dst, channel, targetPayload);
    }
    if (willBatch) {
      stageMakerEventPush(dst, batchEligibleSessionId!, targetPayload, ownerStamp);
      continue;
    }
    if (channel === SESSION_ACTIVITY_CHANNEL) {
      stageSessionActivityPush(dst, targetPayload, ownerStamp, requiresOrcaWorkerActivity);
      continue;
    }
    if (channel === 'local-db:sessions:patched') {
      const item = targetPayload as SessionPatch;
      if (item?.patch?.status === 'deleted' || item?.patch?.status === 'archived') {
        sessionActivityStages.get(dst)?.delete(item.sessionId);
      }
      const metadataOnlyPatch = Boolean(
        item?.patch && Object.keys(item.patch).every((key) => key === 'title' || key === 'extraDirs'),
      );
      const peerPausedOrSaturated = activeClient.canSendPush?.(dst) === false
        || (activeClient.getReliableSendQueueDepth?.(dst) ?? 0) >= MAKER_EVENT_WINDOW_SOFT_CAP;
      if (metadataOnlyPatch || peerPausedOrSaturated) {
        stageSessionPatch(dst, targetPayload, ownerStamp);
      } else {
        const stage = sessionPatchStages.get(dst);
        const older = makerEventBatchOwnerStampEquals(stage?.ownerStamp, ownerStamp)
          ? stage?.take(item?.sessionId) : undefined;
        sendPushBestEffort(dst, channel, older
          ? { ...item, patch: { ...older.patch, ...item.patch } } : targetPayload, ownerStamp);
      }
      continue;
    }
    if (
      channel === 'local-db:messages:created'
      && listMessage
      && historySessionId !== null
      && receivesListMessages(dst)
      && !subscriptions.controllerHasTopic(dst, `session:${historySessionId}`)
    ) {
      if (!canSendSessionState(dst)) {
        stageListMessagePush(dst, historySessionId, targetPayload, ownerStamp);
        continue;
      }
      listMessagePushStages.get(dst)?.delete(historySessionId);
    }
    if (latestStateKey !== null && !isSharedTaskPeer(dst) && !isProviderSharePeer(dst)) {
      const prLinkCurrent = prContextChanged ? captureInboundController(dst) : undefined;
      stageLatestStatePush(dst, latestStateKey, channel, targetPayload, ownerStamp, prLinkCurrent);
      continue;
    }
    if (channel === 'maker:schedule:event' && !isSharedTaskPeer(dst) && !isProviderSharePeer(dst)) {
      const existingScheduleStage = scheduleEventPushStages.get(dst);
      if (!canSendSessionState(dst) || (existingScheduleStage && existingScheduleStage.size > 0)) {
        stageScheduleEventPush(dst, targetPayload, ownerStamp);
        continue;
      }
    }
    sendPushBestEffort(dst, channel, targetPayload, ownerStamp);
  }
}

function pushToTopicSubscribers(
  channel: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
): void {
  forwardPush(channel, payload, ownerStamp);
}

function sendPushBestEffort(
  dst: string,
  channel: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
  isCurrentOrGuard?: (() => boolean) | OutboundSendGuard,
): void {
  const isCurrent = typeof isCurrentOrGuard === 'function'
    ? isCurrentOrGuard
    : isCurrentOrGuard?.isAuthorized;
  const sendGuard: OutboundSendGuard | undefined =
    channel === DL_REMOTE_TERMINAL_EVENT_CHANNEL && isCurrentOrGuard
      ? (typeof isCurrentOrGuard === 'function' ? { isAuthorized: isCurrentOrGuard } : isCurrentOrGuard)
      : undefined;
  sendBotCheckedPush(dst, channel, payload,
    (projected) => {
      if (!isCurrent || isCurrent()) {
        sendPushBestEffortAuthorized(dst, channel, projected, ownerStamp, sendGuard);
      }
    },
    (error) => reportPushFailure(dst, channel, error));
}

function sendPushBestEffortAuthorized(
  dst: string,
  channel: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
  sendGuard?: OutboundSendGuard,
): void {
  if (!activeClient) return;
  const sessionId = readPushSessionId(payload);
  const markForRecovery = () => {
    if (sessionId && channel !== SESSION_SYNC_CHANNEL
      && (topicForPush(channel, payload) === `session:${sessionId}`
        || isSharedTaskPeer(dst) && sharedTaskMetadataTopic(channel, payload) === `session:${sessionId}`)) {
      stageSessionSync(dst, sessionId, channel !== 'maker:event' || !isNonFinalTextPush(payload));
    }
  };
  const isListMessage = payload !== null && typeof payload === 'object'
    && (payload as { listMessage?: unknown }).listMessage === true;
  const canDivertToSessionSync = channel === 'maker:event'
    || (channel === 'local-db:messages:created'
      && !isListMessage
      && sessionId !== null
      && subscriptions.controllerHasTopic(dst, `session:${sessionId}`));
  if (canDivertToSessionSync && sessionId
    && subscriptions.controllerSupports(dst, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1)
    && (activeClient.canSendPush?.(dst) === false
      || sessionSyncStages.get(dst)?.sessions.has(sessionId)
      || (activeClient.getReliableSendQueueDepth?.(dst) ?? 0) >= MAKER_EVENT_WINDOW_SOFT_CAP)) {
    markForRecovery();
    return;
  }
  const outgoing = channel === MAKER_PUSH.EVENT ? refreshMakerSpeedSampleAge(payload)
    : channel === MAKER_PUSH.INPUT_PROJECTION && !controllerSupportsUnsentInputs(dst)
      ? withoutUnsentInputs(payload) : payload;
  try {
    if (sendGuard !== undefined) activeClient.sendPush(dst, channel, outgoing, ownerStamp, sendGuard);
    else if (ownerStamp === undefined) activeClient.sendPush(dst, channel, outgoing);
    else activeClient.sendPush(dst, channel, outgoing, ownerStamp);
    observeRemoteSendPush(channel, payload);
    return;
  } catch (err) {
    if (!isPayloadTooLargeError(err)) {
      markForRecovery();
      reportPushFailure(dst, channel, err);
      return;
    }

    const compactPayload = compactOversizedPushPayload(channel, outgoing);
    if (!compactPayload) {
      markForRecovery();
      reportPushFailure(dst, channel, err);
      return;
    }

    try {
      if (ownerStamp === undefined) activeClient.sendPush(dst, channel, compactPayload);
      else activeClient.sendPush(dst, channel, compactPayload, ownerStamp);
      observeRemoteSendPush(channel, compactPayload);
      log.warn(`forwardPush to ${shortId(dst)} sent compact payload after oversized ${channel} frame`);
    } catch (retryErr) {
      markForRecovery();
      log.warn(
        `forwardPush to ${shortId(dst)} failed after compact retry (${channel}): ${String(retryErr)}`,
      );
    }
  }
}

function controllerSupportsUnsentInputs(deviceId: string): boolean {
  return !isScopedPeer(deviceId)
    && subscriptions.controllerSupports(deviceId, CONTROLLER_CAPABILITY_UNSENT_INPUTS_V1);
}

function isPayloadTooLargeError(err: unknown): boolean {
  return err instanceof DeviceLinkError && err.code === 'PAYLOAD_TOO_LARGE';
}

function compactOversizedPushPayload(channel: string, payload: unknown): unknown | null {
  if (channel !== 'maker:event') return null;
  const state: TruncationState = {
    remainingChars: REMOTE_PUSH_TEXT_BUDGET_CHARS,
    truncated: false,
    seen: new WeakSet<object>(),
  };
  const compact = truncateForRemotePush(payload, state, 0);
  return state.truncated ? compact : null;
}

function truncateForRemotePush(value: unknown, state: TruncationState, depth: number): unknown {
  if (typeof value === 'string') {
    return truncateRemoteString(value, state);
  }
  if (value === null || typeof value !== 'object') return value;
  if (state.seen.has(value)) {
    state.truncated = true;
    return REMOTE_PUSH_TRUNCATED_TEXT;
  }
  if (depth >= REMOTE_PUSH_MAX_DEPTH) {
    state.truncated = true;
    return REMOTE_PUSH_TRUNCATED_TEXT;
  }

  state.seen.add(value);
  if (Array.isArray(value)) {
    const items = value.slice(0, REMOTE_PUSH_MAX_ARRAY_ITEMS).map((item) =>
      truncateForRemotePush(item, state, depth + 1),
    );
    if (value.length > REMOTE_PUSH_MAX_ARRAY_ITEMS) state.truncated = true;
    return items;
  }

  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [key, child] of entries.slice(0, REMOTE_PUSH_MAX_OBJECT_KEYS)) {
    out[key] = truncateForRemotePush(child, state, depth + 1);
  }
  if (entries.length > REMOTE_PUSH_MAX_OBJECT_KEYS || state.truncated) {
    out.__deviceLinkTruncated = true;
    state.truncated = true;
  }
  return out;
}

function truncateRemoteString(value: string, state: TruncationState): string {
  if (state.remainingChars <= 0) {
    state.truncated = true;
    return REMOTE_PUSH_TRUNCATED_TEXT;
  }
  if (value.length <= state.remainingChars) {
    state.remainingChars -= value.length;
    return value;
  }
  const keep = Math.max(0, state.remainingChars);
  state.remainingChars = 0;
  state.truncated = true;
  return `${value.slice(0, keep)}\n${REMOTE_PUSH_TRUNCATED_TEXT}`;
}

function syncForwarding(): void {
  const hasListener = !(
    subscriptions.isEmpty()
    && !subscriptions.hasRememberedTopics()
    && acceptedLinkControllers.size === 0
    && !remoteExecutionTracker.needsBroadcastTap()
  );
  setBroadcastTapListener(hasListener ? forwardPush : null);
  if (!hasListener) {
    remoteExecutionTracker.onBroadcastTapDetached();
    invalidateSharedProviderCatalogCache();
  }
  onControllersChanged?.(
    getActiveControllers(),
    getUpdateRelaunchControllers(),
  );
}

const MAX_SHUTDOWN_LINK_CLOSE_PEERS = 64;

function dropAllControllers(
  client: PeerLinks,
  reason: 'user' | 'toggle-off' | 'shutdown',
  priorityControllers?: Iterable<string>,
): void {
  const activeRemoteAgentControllers = reason === 'shutdown'
    ? (() => {
        try {
          return remoteAgentHandler?.activeControllers?.() ?? [];
        } catch {
          return [];
        }
      })()
    : [];
  stopFilePeers?.();
  remoteAgentHandler?.abortAll(reason === 'shutdown' ? 'app-quit' : 'navigation');
  remoteDesktop?.stop(
    undefined,
    undefined,
    reason === 'user' ? 'user-stop' : reason === 'shutdown' ? 'shutdown' : 'disabled',
  );
  remoteVoiceCall?.()?.endAll();
  sshTunnel?.()?.closeAll();
  webTunnel?.()?.closeAll();
  invalidateRemoteTerminalAuthorization();
  remoteTerminal?.()?.closeAll(
    reason === 'shutdown' ? 'host-shutdown' : reason === 'toggle-off' ? 'disabled' : 'closed',
  );
  void remoteCredentialHost?.closeAll().catch(() => remoteCredentialHost?.dispose());
  const controllerIds = new Set([
    ...(reason === 'shutdown' && priorityControllers ? priorityControllers : []),
    ...activeRemoteAgentControllers,
    ...subscriptions.getControllerIds(),
    ...topicSubscriptionControllers,
    ...acceptedLinkControllers.keys(),
    ...reportedControllerNameByDevice.keys(),
    ...controllerRetainedStateVersion.keys(),
    ...subscriptions.getKnownControllerIds(),
  ]);
  let shutdownNotified = 0;
  for (const dst of controllerIds) {
    retireClientInboundPendingFrames(client, dst);
    if (reason !== 'shutdown' || shutdownNotified < MAX_SHUTDOWN_LINK_CLOSE_PEERS) {
      try {
        client.closeLink(dst, reason, 'inbound');
      } catch (err) {
        log.warn(`closeLink to ${shortId(dst)} failed during ${reason}: ${String(err)}`);
      }
      if (reason === 'shutdown') shutdownNotified += 1;
    }
    clearReportedControllerName(dst);
  }
  if (reason === 'shutdown') clearHistoryViewDeltas();
  clearAllRemoteInvokeState();
  subscriptions.clearAll();
  remoteExecutionTracker.clearAll();
  topicSubscriptionControllers.clear();
  clearAcceptedControllerLinks();
  controllerRetainedStateVersion.clear();
  controllerConnectionEpochByDevice.clear();
  controllerLinkGenerationByDevice.clear();
  reportedControllerNameByDevice.clear();
  offlinePushQueue.clear();
  clearAllSessionActivityStages();
  for (const dst of [...sessionSyncStages.keys()]) clearSessionSyncStage(dst);
  clearAllMakerEventBatchStages();
  cancelAllLinkAcceptRetries();
  syncForwarding();
}

function disconnectController(client: PeerLinks, deviceId: string): void {
  retireClientInboundPendingFrames(client, deviceId);
  remoteDesktop?.stop(deviceId, undefined, 'user-stop');
  try {
    client.closeLink(deviceId, 'user', 'inbound');
  } catch (err) {
    log.warn(`closeLink to ${shortId(deviceId)} failed during user: ${String(err)}`);
  }
  forgetControllerInvokeState(deviceId);
  purgeRevokedController(deviceId, false, 'disconnected by user');
}

function deactivateControllerState(
  deviceId: string,
  observedConnectionEpoch?: number,
  observedLinkGeneration?: number,
  transientSignalingLoss = false,
  preservePendingOpen = false,
): boolean {
  const activeEpoch = controllerConnectionEpochByDevice.get(deviceId);
  const activeLinkGeneration = controllerLinkGenerationByDevice.get(deviceId);
  if (
    observedConnectionEpoch !== undefined
    && activeEpoch !== undefined
    && (
      observedConnectionEpoch < activeEpoch
      || (
        observedConnectionEpoch === activeEpoch
        && observedLinkGeneration !== undefined
        && activeLinkGeneration !== undefined
        && observedLinkGeneration < activeLinkGeneration
      )
    )
  ) {
    log.debug(
      `ignoring stale controller offline event for ${shortId(deviceId)}`
      + ` (connection=${observedConnectionEpoch}/${activeEpoch}`
      + ` link=${observedLinkGeneration ?? 'unknown'}/${activeLinkGeneration ?? 'unknown'})`,
    );
    return false;
  }
  let changed = false;
  const prevLink = acceptedLinkControllers.get(deviceId);
  prevLink?.pendingCatalog?.dispose();
  prevLink?.pendingPluginCatalog?.dispose();
  changed = acceptedLinkControllers.delete(deviceId) || changed;
  stopFilePeers?.(deviceId);
  if (transientSignalingLoss) remoteDesktop?.signalingLost(deviceId);
  else {
    remoteDesktop?.stop(deviceId, undefined, 'peer-closed');
    remoteVoiceCall?.()?.controllerGone(deviceId);
    remoteTerminal?.()?.controllerGone(deviceId);
    sshTunnel?.()?.controllerGone(deviceId);
    webTunnel?.()?.controllerGone(deviceId);
  }
  void remoteCredentialHost?.close(deviceId).catch(() => remoteCredentialHost?.dispose());
  changed = controllerConnectionEpochByDevice.delete(deviceId) || changed;
  changed = controllerLinkGenerationByDevice.delete(deviceId) || changed;
  changed = reportedControllerNameByDevice.has(deviceId) || changed;
  changed = subscriptions.getControllerIds().includes(deviceId) || changed;
  clearReportedControllerName(deviceId);
  clearSessionsPushStages(deviceId);
  clearSessionSyncStage(deviceId);
  clearMakerEventBatchStage(deviceId);
  cancelLinkAcceptRetry(deviceId, preservePendingOpen);
  return subscriptions.clearController(deviceId) || changed;
}

function deactivateController(
  deviceId: string,
  reason: string,
  observedConnectionEpoch?: number,
  observedLinkGeneration?: number,
  transientSignalingLoss = false,
): boolean {
  const changed = deactivateControllerState(
    deviceId,
    observedConnectionEpoch,
    observedLinkGeneration,
    transientSignalingLoss,
  );
  if (changed) {
    log.info(`controller ${shortId(deviceId)} deactivated (${reason})`);
    syncForwarding();
  }
  return changed;
}

function deactivateAllControllers(
  reason: string,
  scope: 'all' | 'same-account' | 'cross-account' = 'all',
  keep?: (deviceId: string) => boolean,
): void {
  if (scope !== 'cross-account') {
    if (!keep) stopFilePeers?.();
    remoteDesktop?.signalingLost();
  }
  const controllerIds = new Set([
    ...subscriptions.getControllerIds(),
    ...topicSubscriptionControllers,
    ...acceptedLinkControllers.keys(),
    ...linkAcceptRetryTimers.keys(),
    ...controllerConnectionEpochByDevice.keys(),
    ...controllerLinkGenerationByDevice.keys(),
    ...reportedControllerNameByDevice.keys(),
  ].filter((deviceId) => scope === 'all' || isScopedPeer(deviceId) === (scope === 'cross-account')));
  let changed = false;
  for (const deviceId of controllerIds) {
    if (keep?.(deviceId)) continue;
    changed = deactivateControllerState(deviceId, undefined, undefined, true) || changed;
  }
  if (changed) {
    log.info(`all active controllers deactivated (${reason}, count=${controllerIds.size})`);
    syncForwarding();
  }
}

function handleControllerOffline(
  deviceId: string,
  routeChange?: DeviceLinkPeerRouteStateChanged,
): void {
  deactivateController(
    deviceId,
    routeChange ? 'relay-device-offline' : 'presence-offline',
    routeChange?.connectionEpoch,
    routeChange?.linkGeneration,
    true,
  );
}

function forgetControllerInvokeState(deviceId: string): void {
  clearRemoteInvokeStateFor(deviceId);
}

function getTrackedControllerIds(): string[] {
  const ids = new Set<string>([
    ...acceptedLinkControllers.keys(),
    ...controllerRetainedStateVersion.keys(),
    ...subscriptions.getControllerIds(),
    ...subscriptions.getKnownControllerIds(),
    ...topicSubscriptionControllers,
    ...reportedControllerNameByDevice.keys(),
  ]);
  for (const [key, entry] of inFlightRemoteInvokeResults) {
    const sep = key.indexOf('\u0000');
    if (sep <= 0) continue;
    const id = key.slice(0, sep);
    if (entry.linkEpoch !== (remoteInvokeLinkEpoch.get(id) ?? 0)) continue;
    ids.add(id);
  }
  for (const key of completedRemoteInvokeResults.keys()) {
    const sep = key.indexOf('\u0000');
    if (sep > 0) ids.add(key.slice(0, sep));
  }
  for (const queued of remoteInvokeResultOutbox.values()) {
    ids.add(queued.src);
  }
  return [...ids].filter((id) => !isScopedPeer(id));
}

function isControllerLinkBeforeRevocation(
  deviceId: string,
  minControlRevocationVersion: number,
  minDeviceRevocationVersion: number,
): boolean {
  const link = acceptedLinkControllers.get(deviceId);
  if (link) {
    return (
      (link.admittedControlRevocationVersion ?? 0) < minControlRevocationVersion ||
      (link.admittedDeviceRevocationVersion ?? 0) < minDeviceRevocationVersion
    );
  }
  if (hasStaleVersionedInvokeState(deviceId, minControlRevocationVersion, minDeviceRevocationVersion)) {
    return true;
  }
  const retained = controllerRetainedStateVersion.get(deviceId);
  if (retained) {
    return (
      retained.control < minControlRevocationVersion ||
      retained.device < minDeviceRevocationVersion
    );
  }
  if (hasUnversionedRetainedControllerState(deviceId)) {
    return true;
  }
  return !hasAnyVersionedInvokeState(deviceId);
}

function retireClientInboundPendingFrames(client: PeerLinks | null | undefined, dst: string): void {
  if (!client) return;
  try {
    client.retireInboundPendingFrames?.(dst);
  } catch (err) {
    log.warn(`retireInboundPendingFrames to ${shortId(dst)} failed: ${String(err)}`);
  }
}

function retireStaleControllerAuthorization(
  src: string,
  options: {
    client?: PeerLinks | null;
    preservePendingOpen?: boolean;
    closeReason?: 'toggle-off' | 'revoked';
  } = {},
): void {
  const client = options.client ?? activeClient;
  retireClientInboundPendingFrames(client, src);
  forgetControllerInvokeState(src);
  purgeRevokedController(src, options.preservePendingOpen ?? false);
  if (options.closeReason && client) {
    try {
      client.closeLink(src, options.closeReason, 'inbound');
    } catch (err) {
      log.warn(`closeLink to ${shortId(src)} failed during ${options.closeReason}: ${String(err)}`);
    }
  }
}

function purgeUnversionedRetainedState(
  src: string,
  options: { client?: PeerLinks | null } = {},
): void {
  if (!hasAnyVersionedInvokeState(src)) {
    retireClientInboundPendingFrames(options.client ?? activeClient, src);
  }
  controllerRetainedStateVersion.delete(src);
  topicSubscriptionControllers.delete(src);
  offlinePushQueue.clear(src);
  clearHistoryViewDeltas(src);
  clearSessionActivityStage(src);
  clearSessionPatchStage(src);
  clearLatestStatePushStage(src);
  clearListMessagePushStage(src);
  clearScheduleEventPushStage(src);
  clearSessionSyncStage(src);
  clearMakerEventBatchStage(src);
  const wasKnown = subscriptions.getKnownControllerIds().includes(src);
  subscriptions.forgetKnownController(src);
  if (wasKnown) {
    syncForwarding();
  }
}

function dropControllersBeforeRevocation(
  client: PeerLinks,
  reason: 'toggle-off' | 'revoked',
  minControlRevocationVersion: number,
  minDeviceRevocationVersionFor?: (deviceId: string) => number,
  onlyDeviceIds?: ReadonlySet<string>,
): string[] {
  const dropped: string[] = [];
  for (const dst of getTrackedControllerIds()) {
    if (onlyDeviceIds && !onlyDeviceIds.has(dst)) continue;
    const minDeviceVersion = minDeviceRevocationVersionFor?.(dst) ?? 0;
    if (!isControllerLinkBeforeRevocation(dst, minControlRevocationVersion, minDeviceVersion)) {
      continue;
    }
    const onlyUnversionedStale =
      !acceptedLinkControllers.has(dst)
      && !controllerRetainedStateVersion.has(dst)
      && !hasStaleVersionedInvokeState(dst, minControlRevocationVersion, minDeviceVersion)
      && hasAnyVersionedInvokeState(dst)
      && hasUnversionedRetainedControllerState(dst);
    if (onlyUnversionedStale) {
      purgeUnversionedRetainedState(dst, { client });
      continue;
    }
    clearReportedControllerName(dst);
    retireStaleControllerAuthorization(dst, { client, closeReason: reason });
    dropped.push(dst);
  }
  return dropped;
}

function isExistingLinkStaleForSettings(src: string, settings: DeviceLinkSettings): boolean {
  const link = acceptedLinkControllers.get(src);
  if (!link) return false;
  const controlVer = settings.remoteControlRevocationVersion ?? 0;
  const deviceVer = effectiveControllerRevocationVersion(settings, src);
  return (
    (link.admittedControlRevocationVersion ?? 0) < controlVer ||
    (link.admittedDeviceRevocationVersion ?? 0) < deviceVer
  );
}

function hasUnversionedRetainedControllerState(deviceId: string): boolean {
  if (topicSubscriptionControllers.has(deviceId)) return true;
  if (subscriptions.getKnownControllerIds().includes(deviceId)) return true;
  if (offlinePushQueue.snapshot(deviceId).length > 0) return true;
  return false;
}

function hasStaleVersionedInvokeState(
  deviceId: string,
  minControlVersion: number,
  minDeviceVersion: number,
): boolean {
  const prefix = `${deviceId}\u0000`;
  const isEntryBefore = (controlVer?: number, deviceVer?: number): boolean => {
    if (controlVer === undefined || deviceVer === undefined) {
      return minControlVersion > 0 || minDeviceVersion > 0;
    }
    return controlVer < minControlVersion || deviceVer < minDeviceVersion;
  };
  const currentLinkEpoch = remoteInvokeLinkEpoch.get(deviceId) ?? 0;
  for (const [key, entry] of inFlightRemoteInvokeResults) {
    if (
      key.startsWith(prefix)
      && entry.linkEpoch === currentLinkEpoch
      && isEntryBefore(entry.admittedControlRevocationVersion, entry.admittedDeviceRevocationVersion)
    ) {
      return true;
    }
  }
  for (const [key, entry] of completedRemoteInvokeResults) {
    if (
      key.startsWith(prefix)
      && isEntryBefore(entry.admittedControlRevocationVersion, entry.admittedDeviceRevocationVersion)
    ) {
      return true;
    }
  }
  for (const queued of remoteInvokeResultOutbox.values()) {
    if (
      queued.src === deviceId
      && isEntryBefore(queued.controlRevocationVersion, queued.deviceRevocationVersion)
    ) {
      return true;
    }
  }
  return false;
}

function hasAnyVersionedInvokeState(deviceId: string): boolean {
  const prefix = `${deviceId}\u0000`;
  const currentLinkEpoch = remoteInvokeLinkEpoch.get(deviceId) ?? 0;
  for (const [key, entry] of inFlightRemoteInvokeResults) {
    if (key.startsWith(prefix) && entry.linkEpoch === currentLinkEpoch) return true;
  }
  for (const key of completedRemoteInvokeResults.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  for (const queued of remoteInvokeResultOutbox.values()) {
    if (queued.src === deviceId) return true;
  }
  return false;
}

type RetainedStateStaleness = 'fresh' | 'unversioned-only' | 'stale';

function classifyRetainedStateStaleness(
  src: string,
  settings: DeviceLinkSettings,
): RetainedStateStaleness {
  const controlVer = settings.remoteControlRevocationVersion ?? 0;
  const deviceVer = effectiveControllerRevocationVersion(settings, src);
  if (hasStaleVersionedInvokeState(src, controlVer, deviceVer)) {
    return 'stale';
  }
  const activeLink = acceptedLinkControllers.get(src);
  if (activeLink && !isExistingLinkStaleForSettings(src, settings)) {
    return 'fresh';
  }
  const retained = controllerRetainedStateVersion.get(src);
  if (retained) {
    return retained.control < controlVer || retained.device < deviceVer ? 'stale' : 'fresh';
  }
  if (hasUnversionedRetainedControllerState(src) && (controlVer > 0 || deviceVer > 0)) {
    return 'unversioned-only';
  }
  return 'fresh';
}

function isRetainedStateStaleForSettings(src: string, settings: DeviceLinkSettings): boolean {
  return classifyRetainedStateStaleness(src, settings) === 'stale';
}

function hasUnversionedRetainedStateNeedingPurge(src: string, settings: DeviceLinkSettings): boolean {
  return classifyRetainedStateStaleness(src, settings) === 'unversioned-only';
}

function purgeRevokedController(
  deviceId: string,
  preservePendingOpen = false,
  cause: 'revoked' | 'disconnected by user' = 'revoked',
): void {
  stopFilePeers?.(deviceId);
  remoteDesktop?.stop(deviceId, undefined, 'authorization-lost');
  remoteVoiceCall?.()?.controllerGone(deviceId);
  remoteTerminal?.()?.controllerGone(deviceId);
  sshTunnel?.()?.controllerGone(deviceId);
  webTunnel?.()?.controllerGone(deviceId);
  invalidateRemoteTerminalAuthorizationForDevice(deviceId);
  const changed = deactivateControllerState(deviceId, undefined, undefined, false, preservePendingOpen);
  controllerRetainedStateVersion.delete(deviceId);
  topicSubscriptionControllers.delete(deviceId);
  offlinePushQueue.clear(deviceId);
  clearHistoryViewDeltas(deviceId);
  const wasKnown = subscriptions.getKnownControllerIds().includes(deviceId);
  subscriptions.forgetKnownController(deviceId);
  remoteExecutionTracker.clearDevice(deviceId);
  if (changed || wasKnown) {
    log.info(`controller ${shortId(deviceId)} deactivated (${cause})`);
    syncForwarding();
  }
}

function wireInboundDispatch(client: PeerLinks): () => void {
  embeddedClient = client;
  if (!daemonBridgeClient) activeClient = client;
  const offReleased = client.onInboundPeerReleased((peer) => clearHistoryViewDeltas(peer));
  const offProgress = client.onPeerSendProgress?.((peer) => {
    wakePeerPushStages(peer);
    scheduleOutboxFlushOnPeerProgress(client, peer);
  });
  if (typeof offProgress === 'function') outboxProgressClient = client;
  const offFrame = client.onFrame((env: Envelope) => {
    void handleFrame(client, env).catch((err) => {
      log.error('inbound frame handling failed', err);
    });
  });
  return () => {
    offReleased();
    offProgress?.();
    if (outboxProgressClient === client) outboxProgressClient = null;
    offFrame();
  };
}

async function handleFrame(client: PeerLinks, env: Envelope): Promise<void> {
  const src = env.src;
  switch (env.kind) {
    case 'link-open':
      if (!src || !env.id) return;
      handleLinkOpen(client, src, env.id, env.payload as LinkOpenPayload | undefined);
      wakePeerPushStages(src);
      return;
    case 'link-close':
      if (!src) return;
      if ((env.payload as LinkClosePayload | undefined)?.reason === 'transport-timeout') {
        log.info(`transport-timeout link reset from ${shortId(src)}; host-side controller state retained`);
        return;
      }
      clearRemoteInvokeStateFor(src);
      stopFilePeers?.(src);
      invalidatePluginOauth?.(src);
      remoteDesktop?.stop(src, undefined, 'peer-closed');
      void remoteCredentialHost?.close(src).catch(() => remoteCredentialHost?.dispose());
      offlinePushQueue.clear(src);
      const deactivated = deactivateControllerState(src);
      const wasKnown = subscriptions.getKnownControllerIds().includes(src);
      subscriptions.forgetKnownController(src);
      if (deactivated || wasKnown) syncForwarding();
      log.info(`control link closed by ${shortId(src)}`);
      return;
    case 'invoke':
      if (!src || !env.id) return;
      wakePeerPushStages(src);
      const payload = env.payload as InvokePayload | undefined;
      if (payload && (isViewPackageBlockRequest(payload.channel, payload.args) ||
        (isMcpAppPackageInvoke(payload.channel, payload.args) && !canAcknowledgeViewPackage(client, src))))
        await handleViewPackageBlock(client, src, env.id, payload);
      else await handleInvoke(client, src, env.id, payload);
      return;
    default:
      return;
  }
}

function isControllerRevoked(deviceId: string): boolean {
  return readDeviceLinkSettings().revokedControllers.includes(deviceId);
}

const LINK_ACCEPT_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000];
const linkAcceptRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingSharedTaskOpens = new Map<string, object>();
const REVOKED_LINK_OPEN_REJECT_INTERVAL_MS = 30_000;
const revokedLinkOpenRejectAt = new Map<string, number>();
const DISABLED_LINK_OPEN_REJECT_INTERVAL_MS = 5_000;
const disabledLinkOpenRejectAt = new Map<string, number>();

function cancelLinkAcceptRetry(src: string, preservePendingOpen = false): void {
  if (!preservePendingOpen) pendingSharedTaskOpens.delete(src);
  const timer = linkAcceptRetryTimers.get(src);
  if (!timer) return;
  clearTimeout(timer);
  linkAcceptRetryTimers.delete(src);
}

function cancelAllLinkAcceptRetries(): void {
  pendingSharedTaskOpens.clear();
  for (const src of [...linkAcceptRetryTimers.keys()]) cancelLinkAcceptRetry(src);
}

function scheduleLinkAcceptRetry(
  client: PeerLinks,
  src: string,
  requestId: string,
  payload: LinkOpenPayload | undefined,
  failedAttempts: number,
): void {
  if (failedAttempts > LINK_ACCEPT_RETRY_DELAYS_MS.length) {
    log.warn(
      `link-accept to ${shortId(src)} gave up after ${failedAttempts} attempts; waiting for controller to re-open`,
    );
    return;
  }
  cancelLinkAcceptRetry(src);
  const scheduledEpoch = connectionOf(client, src).getConnectionEpoch();
  const timer = setTimeout(() => {
    linkAcceptRetryTimers.delete(src);
    if (activeClient !== client) return;
    const connection = connectionOf(client, src);
    if (connection.getStatus() !== 'online' || connection.getConnectionEpoch() !== scheduledEpoch) return;
    handleLinkOpen(client, src, requestId, payload, failedAttempts);
  }, LINK_ACCEPT_RETRY_DELAYS_MS[failedAttempts - 1]);
  (timer as unknown as { unref?: () => void }).unref?.();
  linkAcceptRetryTimers.set(src, timer);
}

function handleLinkOpen(
  client: PeerLinks,
  src: string,
  requestId: string,
  payload: LinkOpenPayload | undefined,
  acceptAttempt = 0,
  authorityReady = false,
): void {
  cancelLinkAcceptRetry(src);
  if (isDeviceSharePeer(src)) {
    if (!admittedDeviceShare(src) || !sanitizeControllerCapabilities(payload?.capabilities).includes(DEVICE_SHARE_RELAY_CAPABILITY)) {
      client.closeLink(src, 'revoked', 'inbound');
      return;
    }
    try {
      client.sendLinkAccept(src, requestId, {
        appVersion: app.getVersion(), allowlistHash: computeAllowlistHash(),
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, DEVICE_SHARE_RELAY_CAPABILITY],
      });
    } catch {
      scheduleLinkAcceptRetry(client, src, requestId, payload, acceptAttempt + 1);
      return;
    }
    markControllerLinkActive(client, src);
    flushRemoteInvokeResultOutbox(src);
    return;
  }
  if (isProviderSharePeer(src)) {
    if (!authorityReady) {
      const attempt = {};
      const connection = connectionOf(client, src);
      const epoch = connection.getConnectionEpoch();
      pendingSharedTaskOpens.set(src, attempt);
      const current = () => pendingSharedTaskOpens.get(src) === attempt && activeClient === client &&
        connection.getConnectionEpoch() === epoch && connection.getStatus() === 'online';
      void (providerShareAccess?.ensureKnown(src) ?? Promise.resolve()).then(() => {
        if (current()) handleLinkOpen(client, src, requestId, payload, acceptAttempt, true);
        else if (pendingSharedTaskOpens.get(src) === attempt) pendingSharedTaskOpens.delete(src);
      }).catch(() => {
        if (current()) {
          pendingSharedTaskOpens.delete(src);
          client.closeLink(src, 'transport-timeout', 'inbound');
        } else if (pendingSharedTaskOpens.get(src) === attempt) {
          pendingSharedTaskOpens.delete(src);
        }
      });
      return;
    }
    const guestAccess = providerShareGuestAccess(src);
    if (!guestAccess || !sanitizeControllerCapabilities(payload?.capabilities).includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
      logProviderShareDenial(src, 'link-open', guestAccess ? 'missing-relay-capability' : undefined);
      client.closeLink(src, guestAccess ? 'revoked' : 'user', 'inbound');
      return;
    }
    try {
      client.sendLinkAccept(src, requestId, {
        appVersion: app.getVersion(), allowlistHash: computeAllowlistHash(),
        capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, PROVIDER_SHARE_RELAY_CAPABILITY],
      });
    } catch {
      scheduleLinkAcceptRetry(client, src, requestId, payload, acceptAttempt + 1);
      return;
    }
    markControllerLinkActive(client, src);
    syncForwarding();
    flushRemoteInvokeResultOutbox(src);
    wakePeerPushStages(src);
    return;
  }
  if (isSharedTaskPeer(src)) {
    if (!authorityReady) {
      const attempt = {};
      const connection = connectionOf(client, src);
      const epoch = connection.getConnectionEpoch();
      pendingSharedTaskOpens.set(src, attempt);
      const current = () => pendingSharedTaskOpens.get(src) === attempt && activeClient === client &&
        connection.getConnectionEpoch() === epoch && connection.getStatus() === 'online';
      void refreshSharedTaskPeer(src).then(() => {
        if (current()) {
          handleLinkOpen(client, src, requestId, payload, acceptAttempt, true);
        } else if (pendingSharedTaskOpens.get(src) === attempt) {
          pendingSharedTaskOpens.delete(src);
        }
      }).catch(() => {
        if (current()) {
          pendingSharedTaskOpens.delete(src);
          client.closeLink(src, 'transport-timeout', 'inbound');
        } else if (pendingSharedTaskOpens.get(src) === attempt) {
          pendingSharedTaskOpens.delete(src);
        }
      });
      return;
    }
    const sharedTask = captureSharedTaskPeer(src);
    if (!sharedTask) {
      const failure = sharedTaskAccessFailure(src);
      client.closeLink(src, !failure.ok && failure.error.code === 'ACCESS_REVOKED' ? 'revoked' : 'transport-timeout', 'inbound');
      return;
    }
    if (!sanitizeControllerCapabilities(payload?.capabilities).includes(SHARED_TASK_CAPABILITY)) {
      client.closeLink(src, 'revoked', 'inbound');
      return;
    }
    try {
      client.sendLinkAccept(src, requestId, {
        appVersion: app.getVersion(), allowlistHash: computeAllowlistHash(),
        capabilities: [
          DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
          SHARED_TASK_CAPABILITY,
          DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
        ],
      });
    } catch {
      scheduleLinkAcceptRetry(client, src, requestId, payload, acceptAttempt + 1);
      return;
    }
    markControllerLinkActive(client, src);
    topicSubscriptionControllers.add(src);
    subscriptions.updateControllerMetadata(src, sharedTask.author.displayName, sanitizeControllerCapabilities(payload?.capabilities));
    flushRemoteInvokeResultOutbox(src);
    wakePeerPushStages(src);
    return;
  }
  const settings = readDeviceLinkSettings();
  if (!settings.remoteControlEnabled) {
    syncRemoteControlAccessGeneration();
    retireStaleControllerAuthorization(src, { client });
    const hasOutboundLink = typeof client.hasActiveOutboundLink === 'function'
      ? client.hasActiveOutboundLink(src)
      : Boolean(client.isLinkReady?.(src) || client.needsLinkRecovery?.(src) || client.hasPendingRequestsTo?.(src));
    const now = performance.now();
    const last = disabledLinkOpenRejectAt.get(src);
    if (last === undefined || now - last >= DISABLED_LINK_OPEN_REJECT_INTERVAL_MS) {
      log.warn(`link-open from ${shortId(src)} rejected: remote control disabled locally`);
      disabledLinkOpenRejectAt.delete(src);
      if (disabledLinkOpenRejectAt.size >= 256) {
        const oldest = disabledLinkOpenRejectAt.keys().next().value;
        if (oldest !== undefined) disabledLinkOpenRejectAt.delete(oldest);
      }
      disabledLinkOpenRejectAt.set(src, now);
      if (!hasOutboundLink) {
        client.closeLink(src, 'toggle-off', 'inbound', requestId);
      }
    }
    return;
  }
  disabledLinkOpenRejectAt.delete(src);
  if (settings.revokedControllers?.includes(src)) {
    noteControllerAccessDenied(src);
    retireStaleControllerAuthorization(src, { client });
    const now = Date.now();
    const last = revokedLinkOpenRejectAt.get(src) ?? 0;
    if (now - last >= REVOKED_LINK_OPEN_REJECT_INTERVAL_MS) {
      log.warn(`link-open from ${shortId(src)} rejected: access revoked`);
      revokedLinkOpenRejectAt.set(src, now);
      client.closeLink(src, 'revoked', 'inbound');
    }
    return;
  }
  const admittedControlRevocationVersion = settings.remoteControlRevocationVersion ?? 0;
  const admittedDeviceRevocationVersion = effectiveControllerRevocationVersion(settings, src);
  syncRemoteControlAccessGeneration();
  noteControllerAccessAllowed(src);
  if (isExistingLinkStaleForSettings(src, settings) || isRetainedStateStaleForSettings(src, settings)) {
    retireStaleControllerAuthorization(src, { client, preservePendingOpen: true });
  } else if (hasUnversionedRetainedStateNeedingPurge(src, settings)) {
    purgeUnversionedRetainedState(src, { client });
  }
  const name = resolveControllerName(src, payload?.controllerName) ?? src.slice(0, 8);
  const capabilities = sanitizeControllerCapabilities(payload?.capabilities);
  const rememberedModernTopics = subscriptions.hasRememberedModernTopics(src);
  const knownModernController =
    topicSubscriptionControllers.has(src)
    || rememberedModernTopics
    || capabilities.some((capability) => MODERN_TOPIC_CONTROLLER_CAPABILITIES.has(capability));
  const openKey = `${requestId}\u0000${JSON.stringify(payload ?? null)}`;
  const repeated = acceptedLinkControllers.get(src)?.openKey === openKey;
  let replayedAccept: boolean;
  try {
    replayedAccept = client.sendLinkAccept(src, requestId, {
      appVersion: app.getVersion(),
      allowlistHash: computeAllowlistHash(),
      capabilities: viewPackagesEnabled()
        ? [...sameAccountCapabilities(), MCP_APP_VIEW_PACKAGE_CAPABILITY] : sameAccountCapabilities(),
    });
  } catch (err) {
    log.warn(
      `link-accept send failed for ${shortId(src)} (attempt ${acceptAttempt + 1}): ${String(err)}`,
    );
    scheduleLinkAcceptRetry(client, src, requestId, payload, acceptAttempt + 1);
    return;
  }
  if (repeated && replayedAccept) {
    const accepted = acceptedLinkControllers.get(src);
    const connection = connectionOf(client, src);
    if (accepted?.connection === connection && accepted.epoch === (readConnectionEpoch(connection) ?? 0)) {
      markControllerLinkActive(client, src, capabilities, true);
      wakePeerPushStages(src);
      log.info(`control link re-accepted for a repeated link-open from ${shortId(src)}`);
      return;
    }
  }
  markControllerLinkActive(client, src, capabilities);
  const link = acceptedLinkControllers.get(src);
  if (link) {
    link.openKey = openKey;
    link.admittedControlRevocationVersion = admittedControlRevocationVersion;
    link.admittedDeviceRevocationVersion = admittedDeviceRevocationVersion;
  }
  recordControllerRetainedStateVersion(
    src,
    admittedControlRevocationVersion,
    admittedDeviceRevocationVersion,
  );
  noteControllerAccessAllowed(src);
  subscriptions.clearHistoryViews(src);
  if (knownModernController) {
    subscriptions.updateControllerMetadata(src, name, capabilities);
  } else {
    subscriptions.subscribe(src, [LEGACY_TOPIC], name, capabilities);
  }
  syncForwarding();
  flushRemoteInvokeResultOutbox(src);
  wakePeerPushStages(src);
  if (!knownModernController) {
    flushMakerEventBatchesFor(src);
    drainOfflinePushQueueTo(src, [LEGACY_TOPIC]);
  }
  onOrdinaryPeerLinkAccepted?.(src);
  log.info(`control link opened by ${shortId(src)} (${name})`);
}

function packageSendPressured(client: PeerLinks, src: string): boolean {
  if (client.hasBackgroundTransferPressure?.(src) !== false) return true;
  for (const invoke of inFlightRemoteInvokeResults.values()) {
    if (invoke.interactive) return true;
  }
  for (const result of remoteInvokeResultOutbox.values()) {
    if (result.src === src && result.channel && !isBackgroundInvoke(result.channel, result.args)) return true;
  }
  return false;
}

function canAcknowledgeViewPackage(client: PeerLinks, src: string): boolean {
  return !!client.hasPendingInvokeResult && client.hasReliableSendProgress(src);
}

async function handleViewPackageBlock(client: PeerLinks, src: string, id: string, payload: InvokePayload): Promise<void> {
  const epoch = remoteInvokeLinkEpoch.get(src) ?? 0;
  const canReply = () => activeClient === client && (remoteInvokeLinkEpoch.get(src) ?? 0) === epoch &&
    isSameAccountController(src) && readDeviceLinkSettings().remoteControlEnabled && !isControllerRevoked(src);
  const isCurrent = () => canReply() && viewPackagesEnabled() && canAcknowledgeViewPackage(client, src);
  if (!canReply()) return;
  if (!isCurrent()) {
    sendInvokeResultSafe(client, src, id, { ok: false,
      error: { code: 'IPC_ERROR', message: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' } }, payload.channel, payload.args);
    return;
  }
  const key = `${src}\u0000${id}`;
  try {
    await viewPackageBlocks.enqueue({
      peer: src, requestId: id, isCurrent, isPressured: () => packageSendPressured(client, src),
      run: async signal => {
        try {
          await handleInvoke(client, src, id, payload, signal);
          while (isCurrent() && (remoteInvokeResultOutbox.has(key) || client.hasPendingInvokeResult!(src, id)))
            await waitForViewPackageTransfer(4, signal);
        } finally {
          if (signal.aborted || !isCurrent()) removeRemoteInvokeResultOutboxEntry(key);
        }
      },
    });
  } catch (error) {
    if (!canReply()) return;
    const errorReply = !canAcknowledgeViewPackage(client, src)
      ? { code: 'IPC_ERROR' as const, message: 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY' }
      : { code: error instanceof DeviceLinkError ? error.code : 'BACKPRESSURE' as const, message: 'view package block deferred' };
    if (!client.hasPendingInvokeResult?.(src, id))
      sendInvokeResultSafe(client, src, id, { ok: false, error: errorReply }, payload.channel, payload.args);
  }
}

async function handleInvoke(
  client: PeerLinks,
  src: string,
  requestId: string,
  payload: PeerInvokePayload | undefined,
  packageSignal?: AbortSignal,
): Promise<void> {
  if (packageSignal?.aborted) return;
  const cacheKey = `${src}\u0000${requestId}`;
  if (isDeviceSharePeer(src) && (!acceptedLinkControllers.has(src) || payload?.channel !== DEVICE_SHARE_CHANNEL ||
    payload.transfer || !Array.isArray(payload.args) || payload.args.length !== 1)) {
    client.closeLink(src, 'revoked', 'inbound');
    return;
  }
  const payloadJson = JSON.stringify(payload) ?? '';
  const fingerprint =
    payload?.channel === DL_REMOTE_TERMINAL_CHANNEL
      ? `sha256:${createHash('sha256').update(payloadJson, 'utf8').digest('hex')}`
      : payloadJson;
  const admissionFailure = currentRemoteInvokeAdmissionFailure(src, client);
  if (admissionFailure) {
    if (!sendInvokeResultSafe(
      client,
      src,
      requestId,
      admissionFailure,
      payload?.channel,
      payload?.args,
      fingerprint,
    )) {
      throw new DeviceLinkError('BACKPRESSURE', 'admission failure invoke-result could not be queued');
    }
    if (
      isProviderSharePeer(src)
      && !admissionFailure.ok
      && admissionFailure.error.code === 'ACCESS_REVOKED'
      && acceptedLinkControllers.has(src)
      && !providerShareGuestAccess(src)
    ) {
      deactivateController(src, 'provider-share-access-lost');
      try {
        client.closeLink(src, 'user', 'inbound');
      } catch (error) {
        log.warn(`closeLink failed after provider-share admission refusal for ${shortId(src)}: ${String(error)}`);
      }
    }
    return;
  }
  const desktopCompanion = payload?.channel === COMPANION_LIVE_CHANNEL && !ports.companionLiveGuard
    ? captureDesktopCompanionReply(client, src) : undefined;
  const templatePeer = templatePeerAtIngress(payload?.channel, src, client);
  const invokeLinkEpoch = remoteInvokeLinkEpoch.get(src) ?? 0;
  const catalog = payload?.channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL;
  const member = payload && isMemberLinkInvoke(payload.channel, payload.args);
  const assertMemberOrigin = (member || catalog) && ports.captureMemberAccess?.(src, false);
  const assertMemberWrite = member && isOrcaMemberWrite(payload.channel) && ports.captureMemberAccess?.(src, true);
  const link = (member || catalog) && captureInboundController(src);
  const epoch = (member || catalog) && remoteInvokeEpoch(src);
  const owner = (member || catalog) && broadcastTap.captureDataOwnerBroadcastScope();
  const isMemberLinkCurrent = (): boolean =>
    activeClient === client
    && (remoteInvokeLinkEpoch.get(src) ?? 0) === invokeLinkEpoch
    && remoteInvokeEpoch(src) === epoch
    && !!link
    && link();
  const companion = payload && isCompanionLiveRead(payload.channel, payload.args) && !isScopedPeer(src);
  if ((member && !isMemberLinkCurrent()) || (companion && !captureInboundController(src)())) {
    const queued = remoteInvokeResultOutbox.get(cacheKey);
    const completed = completedRemoteInvokeResults.get(cacheKey);
    const inFlight = inFlightRemoteInvokeResults.get(cacheKey);
    if ([queued, completed, inFlight].some(entry => entry && entry.fingerprint !== fingerprint)) {
      sendRequestIdReuseError(client, src, requestId, payload);
      return;
    }
    const accepted = acceptedLinkControllers.get(src);
    const isLostDirectSession = () => !isScopedPeer(src) && activeClient === client
      && accepted?.inboundSession !== undefined && !!accepted.inboundOwner
      && acceptedLinkControllers.get(src) === accepted
      && broadcastTap.isDataOwnerBroadcastScopeCurrent(accepted.inboundOwner)
      && connectionOf(client, src) === accepted.connection
      && accepted.connection.hasDetachedInboundSession?.(src, accepted.inboundSession) === true;
    const marker = companion ? COMPANION_LINK_NOT_OPEN_RESULT : MEMBER_LINK_NOT_OPEN_RESULT;
    const recoverable = (!queued || queued.result === marker) && !completed && !inFlight && isLostDirectSession();
    const result = recoverable ? marker : companion ? COMPANION_ACCESS_REVOKED_RESULT : MEMBER_ACCESS_REVOKED_RESULT;
    const markerGuard: MemberReplyGuard | undefined = recoverable
      ? { isLinkCurrent: isLostDirectSession, isAuthorized: () => {
          const settings = readDeviceLinkSettings();
          return settings.remoteControlEnabled && !settings.revokedControllers?.includes(src)
            && !isExistingLinkStaleForSettings(src, settings);
        } }
      : undefined;
    if (!sendInvokeResultSafe(client, src, requestId, result, payload.channel, payload.args,
      fingerprint, false, undefined, markerGuard, true)) {
      throw new DeviceLinkError('BACKPRESSURE', 'link admission failure invoke-result could not be queued');
    }
    return;
  }
  const assertMemberAccess = () => {
    if (assertMemberOrigin) assertMemberOrigin();
    if (!isMemberLinkCurrent() || !isSameAccountController(src) ||
        !owner || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner) || isControllerRevoked(src) ||
        !readDeviceLinkSettings().remoteControlEnabled)
      throw new Error('[PERMISSION_DENIED] Team member access changed');
  };
  let prepareMemberReply: (() => Promise<() => void>) | undefined;
  let successfulWrite = false;
  let checkProject: (() => void) | undefined;
  const replyGuard: MemberReplyGuard = {
    isLinkCurrent: isMemberLinkCurrent,
    isAuthorized: () => {
      try { assertMemberAccess(); if (successfulWrite && assertMemberWrite) assertMemberWrite(); checkProject?.(); return true; }
      catch { return false; }
    },
  };
  let memberGuard = member ? replyGuard : templatePeer && { isAuthorized: templatePeer.current, isLinkCurrent: templatePeer.current };
  const invocationOwner =
    typeof broadcastTap.captureDataOwnerBroadcastScope === 'function'
      ? broadcastTap.captureDataOwnerBroadcastScope()
      : undefined;
  const admittedSettings = !isScopedPeer(src) ? readDeviceLinkSettings() : null;
  const admittedControlRevocationVersion = admittedSettings
    ? (admittedSettings.remoteControlRevocationVersion ?? 0)
    : undefined;
  const admittedDeviceRevocationVersion = admittedSettings
    ? effectiveControllerRevocationVersion(admittedSettings, src)
    : undefined;
  if (!isScopedPeer(src) && payload?.transfer) {
    const transferOpts = parseInvokeTransferOptions(payload.transfer);
    if (transferOpts?.retired) {
      for (const retiredId of transferOpts.retired) {
        if (retiredId === requestId) continue;
        const retiredKey = `${src}\u0000${retiredId}`;
        const retiredQueued = remoteInvokeResultOutbox.get(retiredKey);
        if (retiredQueued?.channel && isPeerResetRetryableReadChannel(retiredQueued.channel)) {
          removeRemoteInvokeResultOutboxEntry(retiredKey, false);
        }
      }
    }
  }
  const queued = remoteInvokeResultOutbox.get(cacheKey);
  if (queued) {
    if (queued.fingerprint !== undefined && queued.fingerprint !== fingerprint) {
      sendRequestIdReuseError(client, src, requestId, payload);
      return;
    }
    if (!await sendAuthorizedInvokeResultSafe(
      client,
      src,
      requestId,
      queued.result,
      payload?.channel,
      payload?.args,
      fingerprint,
      queued.coalescedWaiter,
      queued.controlRevocationVersion,
      queued.deviceRevocationVersion,
      queued.remoteTerminalAuth,
      queued.memberGuard,
      queued.transientAdmission,
    )) {
      throw new DeviceLinkError('BACKPRESSURE', 'queued invoke-result could not be retried');
    }
    return;
  }
  const cached = completedRemoteInvokeResults.get(cacheKey);
  if (cached) {
    if (cached.fingerprint !== fingerprint) {
      sendRequestIdReuseError(client, src, requestId, payload);
      return;
    }
    if (!await sendAuthorizedInvokeResultSafe(
      client,
      src,
      requestId,
      cached.result,
      payload?.channel,
      payload?.args,
      fingerprint,
      false,
      cached.admittedControlRevocationVersion,
      cached.admittedDeviceRevocationVersion,
      cached.remoteTerminalAuth,
      cached.memberGuard,
    )) {
      throw new DeviceLinkError('BACKPRESSURE', 'cached invoke-result could not be queued');
    }
    return;
  }
  const inFlight = inFlightRemoteInvokeResults.get(cacheKey);
  if (inFlight) {
    if (inFlight.fingerprint !== fingerprint) {
      sendRequestIdReuseError(client, src, requestId, payload);
      return;
    }
    if (inFlight.linkEpoch !== invokeLinkEpoch || (inFlight.memberGuard && !inFlight.memberGuard.isLinkCurrent())) return;
    if (payload?.channel === COMPANION_LIVE_CHANNEL) return;
    const rawResult = await inFlight.promise;
    if (inFlight.memberGuard && !inFlight.memberGuard.isLinkCurrent()) return;
    const inFlightControlVer = inFlight.admittedControlRevocationVersion ?? admittedControlRevocationVersion;
    const inFlightDeviceVer = inFlight.admittedDeviceRevocationVersion ?? admittedDeviceRevocationVersion;
    const decision = postAwaitInvokeResultStillAuthorized(
      client,
      src,
      invokeLinkEpoch,
      rawResult,
      inFlightControlVer,
      inFlightDeviceVer,
      invocationOwner,
    );
    if (decision.kind === 'drop') return;
    const sent = decision.kind === 'denial'
      ? sendInvokeResultSafe(
        client,
        src,
        requestId,
        decision.result,
        payload?.channel,
        payload?.args,
        fingerprint,
        inFlight.coalescedWaiter,
        inFlight.remoteTerminalAuth,
        inFlight.memberGuard,
      )
      : await sendAuthorizedInvokeResultSafe(
        client,
        src,
        requestId,
        decision.result,
        payload?.channel,
        payload?.args,
        fingerprint,
        inFlight.coalescedWaiter,
        inFlightControlVer,
        inFlightDeviceVer,
        inFlight.remoteTerminalAuth,
        inFlight.memberGuard,
      );
    if (!sent) {
      throw new DeviceLinkError('BACKPRESSURE', 'in-flight invoke-result could not be queued');
    }
    return;
  }
  if (payload?.[SESSION_INVOKE_REPLAY]) {
    const result: InvokeResultPayload = { ok: false, error: {
      code: 'INVOKE_TIMEOUT', message: 'The previous invocation may have executed; its result is no longer available',
    } };
    if (!await sendAuthorizedInvokeResultSafe(client, src, requestId, result, payload.channel, payload.args)) {
      throw new DeviceLinkError('BACKPRESSURE', 'resume outcome could not be queued');
    }
    return;
  }
  if (payload && isSubscriptionChannel(payload.channel)) {
    const postSubscribeTasks: Array<() => void> = [];
    const dispatch = dispatchSubscriptionInvoke(
      src,
      payload,
      () => (remoteInvokeLinkEpoch.get(src) ?? 0) === invokeLinkEpoch,
      client,
      (task) => {
        postSubscribeTasks.push(task);
      },
    );
    const result = dispatch instanceof Promise ? await dispatch : dispatch;
    if (!result) return;
    const isDirectAdmissionDenial =
      !result.ok && (result.error.code === 'REMOTE_DISABLED' || result.error.code === 'ACCESS_REVOKED');
    const sent = isDirectAdmissionDenial || !hasRemoteBotSessionLookup()
      ? sendInvokeResultSafe(
        client,
        src,
        requestId,
        result,
        payload.channel,
        payload.args,
        fingerprint,
      )
      : await sendAuthorizedInvokeResultSafe(
        client,
        src,
        requestId,
        result,
        payload.channel,
        payload.args,
        fingerprint,
      );
    if (!sent) {
      throw new DeviceLinkError('BACKPRESSURE', 'subscription invoke-result could not be queued');
    }
    if ((remoteInvokeLinkEpoch.get(src) ?? 0) === invokeLinkEpoch) {
      for (const task of postSubscribeTasks) task();
    }
    return;
  }

  const invokeBytes = encodedByteLength(payloadJson);
  const listingKey = canCoalesceRemoteListing(payload)
    ? remoteListingFlightKey(src, payload)
    : null;
  const existingListing = listingKey ? remoteListingFlights.get(listingKey) : undefined;
  const joiningExisting = !!(existingListing && existingListing.linkEpoch === invokeLinkEpoch);
  const controllerAdmission = remoteInvokeAdmissionState(src);

  if (joiningExisting && existingListing) {
    const controllerAtLimit = (
      (existingListing.coalescedWaiters ?? 0) >= REMOTE_INVOKE_COALESCED_WAITERS_PER_FLIGHT_LIMIT
      || controllerAdmission.coalescedWaiters >= REMOTE_INVOKE_COALESCED_WAITERS_PER_CONTROLLER_LIMIT
      || controllerAdmission.bytes + invokeBytes > REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_BYTES
    );
    const globalAtLimit = (
      inFlightCoalescedWaiterCount + remoteInvokeResultOutboxCoalescedWaiterCount
        >= REMOTE_INVOKE_COALESCED_WAITERS_GLOBAL_LIMIT
      || inFlightRemoteInvokeBytes + remoteInvokeResultOutboxBytes + invokeBytes
        > REMOTE_INVOKE_IN_FLIGHT_BYTES
    );
    if (controllerAtLimit || globalAtLimit) {
      await rejectRemoteInvokeOverload(
        client,
        src,
        requestId,
        payload,
        fingerprint,
        controllerAdmission.bytes,
        controllerAtLimit,
        globalAtLimit,
      );
      return;
    }
    const waiterControlVer = existingListing.admittedControlRevocationVersion ?? admittedControlRevocationVersion;
    const waiterDeviceVer = existingListing.admittedDeviceRevocationVersion ?? admittedDeviceRevocationVersion;
    const waiterEntry: InFlightRemoteInvoke = {
      channel: payload?.channel,
      interactive: false,
      promise: existingListing.promise,
      bytes: invokeBytes,
      fingerprint,
      linkEpoch: invokeLinkEpoch,
      admittedControlRevocationVersion: waiterControlVer,
      admittedDeviceRevocationVersion: waiterDeviceVer,
      coalescedWaiter: true,
    };
    inFlightRemoteInvokeResults.set(cacheKey, waiterEntry);
    inFlightRemoteInvokeBytes += invokeBytes;
    inFlightCoalescedWaiterCount += 1;
    existingListing.coalescedWaiters = (existingListing.coalescedWaiters ?? 0) + 1;
    let decision: PostAwaitInvokeDecision;
    try {
      const rawJoined = normalizeInvokeResultForWire(await existingListing.promise);
      decision = postAwaitInvokeResultStillAuthorized(
        client,
        src,
        invokeLinkEpoch,
        rawJoined,
        waiterControlVer,
        waiterDeviceVer,
        invocationOwner,
      );
    } finally {
      if (inFlightRemoteInvokeResults.get(cacheKey) === waiterEntry) {
        inFlightRemoteInvokeResults.delete(cacheKey);
        inFlightRemoteInvokeBytes -= invokeBytes;
        inFlightCoalescedWaiterCount -= 1;
        existingListing.coalescedWaiters = Math.max(0, (existingListing.coalescedWaiters ?? 1) - 1);
      }
    }
    if (decision.kind === 'drop') return;
    const sent = decision.kind === 'denial'
      ? sendInvokeResultSafe(
        client,
        src,
        requestId,
        decision.result,
        payload?.channel,
        payload?.args,
        fingerprint,
        true,
      )
      : await sendAuthorizedInvokeResultSafe(
        client,
        src,
        requestId,
        decision.result,
        payload?.channel,
        payload?.args,
        fingerprint,
        true,
        waiterControlVer,
        waiterDeviceVer,
      );
    if (!sent) {
      throw new DeviceLinkError('BACKPRESSURE', 'coalesced invoke-result could not be queued');
    }
    return;
  }

  const interactive = !!payload?.channel && isInteractiveInvoke(payload.channel, payload.args);
  const fileBlock = !!payload && isFilePeerStreamTransfer(payload);
  const controllerAtLimit = (
    controllerAdmission.executions >= REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT
      + (interactive ? REMOTE_INVOKE_INTERACTIVE_EXTRA_PER_CONTROLLER : 0)
    || controllerAdmission.bytes + invokeBytes > REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_BYTES
      + (fileBlock ? REMOTE_INVOKE_FILE_BLOCK_EXTRA_PER_CONTROLLER_BYTES : 0)
  );
  const globalExecutions =
    (inFlightRemoteInvokeResults.size - inFlightCoalescedWaiterCount)
    + (remoteInvokeResultOutbox.size - remoteInvokeResultOutboxCoalescedWaiterCount);
  const globalAtLimit = (
    globalExecutions >= REMOTE_INVOKE_IN_FLIGHT_LIMIT
      + (interactive ? REMOTE_INVOKE_INTERACTIVE_EXTRA_GLOBAL : 0)
    || inFlightRemoteInvokeBytes + remoteInvokeResultOutboxBytes + invokeBytes
      > REMOTE_INVOKE_IN_FLIGHT_BYTES
  );
  if (controllerAtLimit || globalAtLimit) {
    await rejectRemoteInvokeOverload(
      client,
      src,
      requestId,
      payload,
      fingerprint,
      controllerAdmission.bytes,
      controllerAtLimit,
      globalAtLimit,
    );
    return;
  }

  const releaseBusyLease = shouldAcquireRemoteInvokeBusyLease(src, payload)
    ? acquireRemoteInvokeBusyLease()
    : () => undefined;
  const handlerStartedAt = performance.now();
  const timing = new RemoteInvokeTiming(undefined, payload?.channel);
  const intendedHoldMs = payload ? invokeIntendedHoldMs(payload.channel, payload.args) : 0;
  const finishDiagnostic = observeRemoteInvoke(timing, fields => executionDiagnostics.record('execution', {
    request: diagnosticRequestRef(requestId), src: diagnosticRef(src), channel: diagnosticChannel(payload?.channel ?? 'unknown'),
    operation: payload ? diagnosticOperation(payload) : 'unknown', ...fields,
  }), undefined, intendedHoldMs);
  const invokeTerminalAuth =
    payload?.channel === DL_REMOTE_TERMINAL_CHANNEL ? captureRemoteTerminalAuth(src) : undefined;
  const executionPromise = Promise.resolve()
    .then(() => (member || catalog) && payload ? runDeviceLinkInvokeContext({
      channel: payload.channel, controllerDeviceId: src, assertOrcaMemberAccess: () => { assertMemberAccess(); if (assertMemberWrite) assertMemberWrite(); },
      prepareMemberReply: prepare => { prepareMemberReply = prepare; },
    }, async () => {
      if (member) assertMemberAccess();
      const execute = () => executeInvoke(src, payload, timing);
      if (assertMemberWrite) assertMemberWrite();
      const result = await (assertMemberWrite && assertMemberWrite.fence ? memberWriter.run(assertMemberWrite.fence, execute) : execute());
      if (result.ok && assertMemberWrite) { assertMemberWrite(); successfulWrite = true; }
      if (catalog && result.ok && (member || workerCatalogReferencesShare(result.result))) {
        memberGuard = replyGuard;
        if (!prepareMemberReply) return MEMBER_ACCESS_REVOKED_RESULT;
        assertMemberAccess();
      }
      if (result.ok && memberGuard && prepareMemberReply) {
        checkProject = await prepareMemberReply();
        checkProject();
      }
      return result;
    }) : templatePeer ? templatePeer.run(() => executeInvoke(src, payload, timing)) : executeInvoke(src, payload, timing))
    .catch((err): InvokeResultPayload => {
      const message = err instanceof Error ? err.message : String(err);
      log.error(`remote invoke escaped execution boundary from ${shortId(src)}: ${message}`);
      if (isDbWorkerOverloadedError(message)) {
        return { ok: false, error: { code: 'BACKPRESSURE', message } };
      }
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message,
        },
      };
    }).finally(finishDiagnostic);
  actualInboundExecutions.add(executionPromise);
  void executionPromise.then(
    () => actualInboundExecutions.delete(executionPromise),
    () => actualInboundExecutions.delete(executionPromise),
  );
  const resultPromise = settleRemoteInvokeWithOrphanDeadline(
    executionPromise,
    src,
    payload?.channel,
    payload?.args,
  ).finally(releaseBusyLease);
  const inFlightEntry: InFlightRemoteInvoke = {
    channel: payload?.channel,
    interactive,
    promise: resultPromise,
    bytes: invokeBytes,
    fingerprint,
    linkEpoch: invokeLinkEpoch,
    admittedControlRevocationVersion,
    admittedDeviceRevocationVersion,
    get memberGuard() { return memberGuard; },
    ...(invokeTerminalAuth !== undefined ? { remoteTerminalAuth: invokeTerminalAuth } : {}),
  };
  inFlightRemoteInvokeResults.set(cacheKey, inFlightEntry);
  inFlightRemoteInvokeBytes += invokeBytes;
  if (listingKey) remoteListingFlights.set(listingKey, inFlightEntry);
  let result: InvokeResultPayload;
  let slowResultLabel: string | undefined;
  try {
    result = normalizeInvokeResultForWire(await resultPromise);
    const executionWaitMs = Math.round(performance.now() - handlerStartedAt);
    if (executionWaitMs >= 300 + intendedHoldMs) {
      slowResultLabel = `request=${shortId(requestId)} from=${shortId(src)}`
        + ` channel=${payload && REMOTE_INVOKE_ALLOWLIST.has(payload.channel) ? payload.channel : 'unknown'}`;
      log.debug(`remote invoke slow execution ${slowResultLabel}`
        + ` executionWaitMs=${executionWaitMs} ok=${result.ok} stagesMs=${JSON.stringify(timing.stages)}`);
    }
    if (member && !isMemberLinkCurrent()) {
      if (slowResultLabel) log.debug(`remote invoke slow result dropped ${slowResultLabel} reason=link-reset`);
      return;
    }
    const decision = postAwaitInvokeResultStillAuthorized(
      client,
      src,
      invokeLinkEpoch,
      result,
      admittedControlRevocationVersion,
      admittedDeviceRevocationVersion,
      invocationOwner,
    );
    if (decision.kind === 'drop') {
      if (slowResultLabel) log.debug(`remote invoke slow result dropped ${slowResultLabel} reason=revoked`);
      return;
    }
    result = decision.result;
    if (member) {
      try { assertMemberAccess(); } catch { result = MEMBER_ACCESS_REVOKED_RESULT; }
    }
  } finally {
    if (inFlightRemoteInvokeResults.get(cacheKey) === inFlightEntry) {
      inFlightRemoteInvokeResults.delete(cacheKey);
      inFlightRemoteInvokeBytes -= invokeBytes;
    }
    if (listingKey && remoteListingFlights.get(listingKey) === inFlightEntry) {
      remoteListingFlights.delete(listingKey);
    }
  }
  if (packageSignal && result.ok) {
    while (packageSendPressured(client, src) && (remoteInvokeLinkEpoch.get(src) ?? 0) === invokeLinkEpoch)
      await waitForViewPackageTransfer(12 + Math.floor(Math.random() * 12), packageSignal);
    if ((remoteInvokeLinkEpoch.get(src) ?? 0) !== invokeLinkEpoch) return;
  }
  if (packageSignal?.aborted) return;
  const accepted = sendInvokeResultSafe(
    client,
    src,
    requestId,
    result,
    payload?.channel,
    payload?.args,
    fingerprint,
    false,
    invokeTerminalAuth,
    memberGuard,
    undefined,
    desktopCompanion,
  );
  if (slowResultLabel) log.debug(`remote invoke slow result handed off ${slowResultLabel} accepted=${accepted}`);
  if (!accepted) {
    throw new DeviceLinkError('BACKPRESSURE', 'invoke-result could not be queued');
  }
}

async function executeInvoke(
  src: string,
  payload: InvokePayload | undefined,
  timing: RemoteInvokeTiming,
): Promise<InvokeResultPayload> {
  return await runInvoke(src, payload, timing);
}

function settleRemoteInvokeWithOrphanDeadline(
  execution: Promise<InvokeResultPayload>,
  src: string,
  channel: string | undefined,
  args?: unknown[],
): Promise<InvokeResultPayload> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const orphanMs = remoteInvokeOrphanTimeoutMs(channel, args);
  const timeout = new Promise<InvokeResultPayload>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      log.warn(
        `remote invoke orphan deadline exceeded for ${channel ?? '?'} from ${shortId(src)}; ` +
        'underlying handler may still be running',
      );
      resolve({
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message:
            `[TIMEOUT] remote invoke exceeded ${orphanMs}ms; ` +
            'the underlying operation may still be running',
        },
      });
    }, orphanMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  return Promise.race([execution, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function admitOrdinaryController(src: string, client?: PeerLinks | null): InvokeResultPayload | null {
  const settings = readDeviceLinkSettings();
  if (!settings.remoteControlEnabled) {
    syncRemoteControlAccessGeneration();
    retireStaleControllerAuthorization(src, { client });
    return { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } };
  }
  if (settings.revokedControllers?.includes(src)) {
    noteControllerAccessDenied(src);
    retireStaleControllerAuthorization(src, { client });
    return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } };
  }
  if (isExistingLinkStaleForSettings(src, settings)) {
    syncRemoteControlAccessGeneration();
    noteControllerAccessAllowed(src);
    retireStaleControllerAuthorization(src, { client, closeReason: 'revoked' });
    return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } };
  }
  if (isRetainedStateStaleForSettings(src, settings)) {
    retireStaleControllerAuthorization(src, { client });
  } else if (hasUnversionedRetainedStateNeedingPurge(src, settings)) {
    purgeUnversionedRetainedState(src, { client });
  }
  syncRemoteControlAccessGeneration();
  noteControllerAccessAllowed(src);
  if (!controllerRetainedStateVersion.has(src)) {
    recordControllerRetainedStateVersion(
      src,
      settings.remoteControlRevocationVersion ?? 0,
      effectiveControllerRevocationVersion(settings, src),
    );
  }
  return null;
}

function currentRemoteInvokeAdmissionFailure(src: string, client?: PeerLinks | null): InvokeResultPayload | null {
  if (isDeviceSharePeer(src)) return admittedDeviceShare(src) ? null : { ok: false, error: { code: 'ACCESS_REVOKED', message: 'Device share unavailable' } };
  if (isProviderSharePeer(src)) {
    if (providerShareGuestAccess(src)) return null;
    logProviderShareDenial(src, 'admission');
    return providerShareInvokeAccessFailure(src);
  }
  if (isSharedTaskPeer(src)) return captureSharedTaskPeer(src) ? null : sharedTaskAccessFailure(src);
  return admitOrdinaryController(src, client);
}

type PostAwaitInvokeDecision =
  | { kind: 'drop' }
  | { kind: 'denial'; result: InvokeResultPayload }
  | { kind: 'deliver'; result: InvokeResultPayload };

function isAdmittedVersionBeforeSettings(
  src: string,
  settings: DeviceLinkSettings,
  admittedControlVersion?: number,
  admittedDeviceVersion?: number,
): boolean {
  if (isScopedPeer(src)) return false;
  if (
    admittedControlVersion !== undefined
    && admittedControlVersion < (settings.remoteControlRevocationVersion ?? 0)
  ) {
    return true;
  }
  if (
    admittedDeviceVersion !== undefined
    && admittedDeviceVersion < effectiveControllerRevocationVersion(settings, src)
  ) {
    return true;
  }
  return false;
}

function postAwaitInvokeResultStillAuthorized(
  client: PeerLinks,
  src: string,
  invokeLinkEpoch: number,
  result: InvokeResultPayload,
  admittedControlVersion?: number,
  admittedDeviceVersion?: number,
  invocationOwner?: ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope>,
): PostAwaitInvokeDecision {
  if (activeClient !== null && activeClient !== client) {
    return { kind: 'drop' };
  }
  const epochMoved = (remoteInvokeLinkEpoch.get(src) ?? 0) !== invokeLinkEpoch;
  if (!isScopedPeer(src)) {
    const currentSettings = readDeviceLinkSettings();
    if (currentSettings.revokedControllers?.includes(src)) {
      if (!epochMoved) {
        currentRemoteInvokeAdmissionFailure(src, client);
      }
      return {
        kind: 'denial',
        result: { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } },
      };
    }
    if (isAdmittedVersionBeforeSettings(src, currentSettings, admittedControlVersion, admittedDeviceVersion)) {
      if (!currentSettings.remoteControlEnabled) {
        if (!epochMoved) {
          currentRemoteInvokeAdmissionFailure(src, client);
        }
        return {
          kind: 'denial',
          result: { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } },
        };
      }
      if (!epochMoved) {
        syncRemoteControlAccessGeneration();
        noteControllerAccessAllowed(src);
        retireStaleControllerAuthorization(src, {
          client,
          closeReason: acceptedLinkControllers.has(src) ? 'revoked' : undefined,
        });
      }
      return { kind: 'drop' };
    }
    const boundaryChanged =
      invocationOwner !== undefined
      && typeof broadcastTap.isDataOwnerBroadcastScopeCurrent === 'function'
      && !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner);
    if (boundaryChanged && !result.ok && !epochMoved && !currentSettings.remoteControlEnabled) {
      return { kind: 'denial', result };
    }
    if (!currentSettings.remoteControlEnabled) {
      if (!epochMoved) {
        currentRemoteInvokeAdmissionFailure(src, client);
      }
      return {
        kind: 'denial',
        result: { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } },
      };
    }
    if (epochMoved) {
      return { kind: 'drop' };
    }
  } else if (epochMoved) {
    return { kind: 'drop' };
  }
  const admission = currentRemoteInvokeAdmissionFailure(src, client);
  if (activeClient !== null && activeClient !== client) {
    return { kind: 'drop' };
  }
  if (admission) {
    if (!isScopedPeer(src)) {
      const settings = readDeviceLinkSettings();
      if (settings.remoteControlEnabled && !settings.revokedControllers?.includes(src)) {
        return { kind: 'drop' };
      }
    }
    return { kind: 'denial', result: admission };
  }
  if ((remoteInvokeLinkEpoch.get(src) ?? 0) !== invokeLinkEpoch) {
    return { kind: 'drop' };
  }
  return { kind: 'deliver', result };
}

function remoteListingFlightKey(src: string, payload: InvokePayload): string {
  const normalized = normalizeRemoteListingArgsKey(payload.channel, payload.args);
  return normalized
    ? `${src}\u0000${normalized.key}`
    : `${src}\u0000${payload.channel}\u0000${JSON.stringify(payload.args ?? [])}`;
}

function isDbWorkerOverloadedError(message: string): boolean {
  return message.includes('db worker RPC queue overloaded');
}

async function rejectRemoteInvokeOverload(
  client: PeerLinks,
  src: string,
  requestId: string,
  payload: InvokePayload | undefined,
  fingerprint: string,
  controllerBytes: number,
  controllerAtLimit: boolean,
  globalAtLimit: boolean,
): Promise<void> {
  const channels: Record<string, number> = {};
  let executing = 0;
  let pendingResults = 0;
  const countChannel = (channel?: string) => {
    const name = channel && REMOTE_INVOKE_ALLOWLIST.has(channel) ? channel : 'unknown';
    channels[name] = (channels[name] ?? 0) + 1;
  };
  for (const [key, entry] of inFlightRemoteInvokeResults) {
    if (!key.startsWith(`${src}\u0000`)) continue;
    executing++;
    countChannel(entry.channel);
  }
  for (const entry of remoteInvokeResultOutbox.values()) {
    if (entry.src !== src) continue;
    pendingResults++;
    countChannel(entry.channel);
  }
  log.debug('remote invoke admission busy', {
    from: shortId(src), controllerAtLimit, globalAtLimit, executing, pendingResults,
    controllerBytes,
    globalExecuting: inFlightRemoteInvokeResults.size,
    globalPendingResults: remoteInvokeResultOutbox.size,
    channels: Object.fromEntries(Object.entries(channels).sort((a, b) => b[1] - a[1]).slice(0, 8)),
  });
  const result: InvokeResultPayload = {
    ok: false,
    error: {
      code: 'BACKPRESSURE',
      message: 'remote invoke execution queue is full',
    },
  };
  if (!await sendAuthorizedInvokeResultSafe(
    client,
    src,
    requestId,
    result,
    payload?.channel,
    payload?.args,
    fingerprint,
  )) {
    throw new DeviceLinkError('BACKPRESSURE', 'overload invoke-result could not be queued');
  }
}

function remoteInvokeAdmissionState(src: string): {
  messages: number;
  executions: number;
  coalescedWaiters: number;
  bytes: number;
} {
  const prefix = `${src}\u0000`;
  let messages = 0;
  let executions = 0;
  let coalescedWaiters = 0;
  let bytes = 0;
  for (const [key, entry] of inFlightRemoteInvokeResults) {
    if (!key.startsWith(prefix)) continue;
    messages += 1;
    if (entry.coalescedWaiter) coalescedWaiters += 1;
    else executions += 1;
    bytes += entry.bytes;
  }
  for (const entry of remoteInvokeResultOutbox.values()) {
    if (entry.src !== src) continue;
    messages += 1;
    if (entry.coalescedWaiter) coalescedWaiters += 1;
    else executions += 1;
    bytes += entry.bytes;
  }
  return { messages, executions, coalescedWaiters, bytes };
}

function hasRemoteInvokeWorkForPeer(src: string): boolean {
  return remoteInvokeAdmissionState(src).messages > 0;
}

function sendRequestIdReuseError(
  client: PeerLinks,
  src: string,
  requestId: string,
  payload: InvokePayload | undefined,
): void {
  const result: InvokeResultPayload = {
    ok: false,
    error: {
      code: 'INTERNAL',
      message: 'request id reused with different payload',
    },
  };
  const attempt = trySendInvokeResult(
    client,
    src,
    requestId,
    result,
    payload?.channel,
    payload?.args,
  );
  if (!attempt.sent) {
    log.warn(`request-id reuse error could not be sent to ${shortId(src)}`);
  }
}

function rememberRemoteInvokeResult(
  key: string,
  fingerprint: string,
  result: InvokeResultPayload,
  admittedControlRevocationVersion?: number,
  admittedDeviceRevocationVersion?: number,
  channel?: string,
  remoteTerminalOp?: string,
  remoteTerminalAuthAtCapture?: RemoteTerminalAuthSnapshot,
  memberGuard?: MemberReplyGuard,
): void {
  const resultBytes = measureInvokeResultWireBytes(result);
  if (resultBytes === null) return;
  const bytes = resultBytes + encodedByteLength(fingerprint);
  const previous = completedRemoteInvokeResults.get(key);
  if (previous) {
    completedRemoteInvokeResultBytes -= previous.bytes;
    completedRemoteInvokeResults.delete(key);
  }
  completedRemoteInvokeResults.set(key, {
    result,
    bytes,
    fingerprint,
    admittedControlRevocationVersion,
    admittedDeviceRevocationVersion,
    ...(channel !== undefined ? { channel } : {}),
    ...(remoteTerminalOp !== undefined ? { remoteTerminalOp } : {}),
    memberGuard,
    ...(remoteTerminalAuthAtCapture !== undefined
      ? { remoteTerminalAuth: remoteTerminalAuthAtCapture }
      : {}),
  });
  completedRemoteInvokeResultBytes += bytes;
  while (
    completedRemoteInvokeResults.size > REMOTE_INVOKE_RESULT_CACHE_LIMIT
    || completedRemoteInvokeResultBytes > REMOTE_INVOKE_RESULT_CACHE_BYTES
  ) {
    const oldestKey = completedRemoteInvokeResults.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const oldest = completedRemoteInvokeResults.get(oldestKey);
    completedRemoteInvokeResults.delete(oldestKey);
    if (oldest) completedRemoteInvokeResultBytes -= oldest.bytes;
  }
}

function clearRemoteInvokeResultsFor(deviceId: string): void {
  const prefix = `${deviceId}\u0000`;
  for (const [key, cached] of completedRemoteInvokeResults) {
    if (!key.startsWith(prefix)) continue;
    completedRemoteInvokeResults.delete(key);
    completedRemoteInvokeResultBytes -= cached.bytes;
  }
}

function clearRemoteInvokeStateFor(deviceId: string): void {
  remoteInvokeLinkEpoch.set(deviceId, (remoteInvokeLinkEpoch.get(deviceId) ?? 0) + 1);
  invalidateRemoteTerminalAuthorizationForDevice(deviceId);
  clearRemoteInvokeResultsFor(deviceId);
  const prefix = `${deviceId}\u0000`;
  for (const [key, queued] of remoteInvokeResultOutbox) {
    if (!key.startsWith(prefix)) continue;
    remoteInvokeResultOutbox.delete(key);
    remoteInvokeResultOutboxBytes -= queued.bytes;
    if (queued.coalescedWaiter) remoteInvokeResultOutboxCoalescedWaiterCount -= 1;
  }
  if (remoteInvokeResultOutbox.size === 0) clearRemoteInvokeResultOutboxTimer();
}

function clearAllRemoteInvokeState(): void {
  remoteInvokeClearGeneration++;
  invalidateRemoteTerminalAuthorization();
  invalidateSharedProviderCatalogCache();
  const deviceIds = new Set<string>();
  for (const key of completedRemoteInvokeResults.keys()) {
    deviceIds.add(key.slice(0, key.indexOf('\u0000')));
  }
  for (const key of inFlightRemoteInvokeResults.keys()) {
    deviceIds.add(key.slice(0, key.indexOf('\u0000')));
  }
  for (const queued of remoteInvokeResultOutbox.values()) {
    deviceIds.add(queued.src);
  }
  for (const deviceId of deviceIds) clearRemoteInvokeStateFor(deviceId);
}

const invokeResultWireBytesCache = new WeakMap<InvokeResultPayload, number>();

function measureInvokeResultWireBytes(result: InvokeResultPayload): number | null {
  const cached = invokeResultWireBytesCache.get(result);
  if (cached !== undefined) return cached;
  const serialized = safeJsonStringify(result);
  if (!serialized) return null;
  const bytes = byteLength(serialized);
  invokeResultWireBytesCache.set(result, bytes);
  return bytes;
}

function normalizeInvokeResultForWire(result: InvokeResultPayload): InvokeResultPayload {
  if (measureInvokeResultWireBytes(result) !== null) return result;
  return {
    ok: false,
    error: {
      code: 'IPC_ERROR',
      message: '[SERIALIZATION_ERROR] remote invoke result is not JSON serializable',
    },
  };
}

function sanitizeMessageInvokeResult(
  result: InvokeResultPayload,
  channel: string | undefined,
  sharedTaskGuest = false,
): InvokeResultPayload {
  const sanitizeRow = (record: Record<string, unknown>): Record<string, unknown> => {
    const sanitized = sanitizeRemoteMessage(record);
    return sharedTaskGuest ? redactMessageRowForSharedGuest(sanitized) : sanitized;
  };
  if (sharedTaskGuest && result.ok && channel === 'local-db:sessions:get') {
    const redacted = redactSessionRowForSharedGuest(result.result);
    return redacted === result.result ? result : { ok: true, result: redacted };
  }
  if (sharedTaskGuest && result.ok && channel?.startsWith('maker:input:')) {
    const projection = redactInputProjectionForSharedGuest(result.result);
    return projection === result.result ? result : { ok: true, result: projection };
  }
  if (sharedTaskGuest && result.ok && channel === 'local-db:messages:nav-index') {
    if (Array.isArray(result.result)) {
      let changed = false;
      const sanitized = result.result.map((entry: unknown) => {
        const out = redactNavRailEntryForSharedGuest(entry);
        if (out !== entry) changed = true;
        return out;
      });
      return changed ? { ok: true, result: sanitized } : result;
    }
    if (result.result && typeof result.result === 'object') {
      const page = result.result as { entries?: unknown[] };
      if (Array.isArray(page.entries)) {
        let changed = false;
        const sanitized = page.entries.map((entry: unknown) => {
          const out = redactNavRailEntryForSharedGuest(entry);
          if (out !== entry) changed = true;
          return out;
        });
        return changed ? { ok: true, result: { ...page, entries: sanitized } } : result;
      }
    }
  }
  if (result.ok && (channel === 'local-db:messages:view' || channel === 'local-db:messages:work-details')) {
    const page = result.result as { items?: Array<{ type: string; messages?: unknown[] }>; messages?: unknown[] };
    const sanitize = (message: unknown) => message && typeof message === 'object' && !Array.isArray(message)
      ? sanitizeRow(message as Record<string, unknown>) : message;
    return { ok: true, result: { ...page,
      ...(page.messages ? { messages: page.messages.map(sanitize) } : {}),
      ...(page.items ? { items: mapHistoryViewMessages(page.items as HistoryViewItem<HistoryMessageSource>[],
        (rows) => rows.map(sanitize) as HistoryMessageSource[]) } : {}),
    } };
  }
  if (!channel || !REMOTE_MESSAGE_CHANNELS.has(channel)) return result;
  if (!result.ok || !Array.isArray(result.result)) return result;
  let changed = false;
  const sanitized = result.result.map((msg: unknown) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return msg;
    const out = sanitizeRow(msg as Record<string, unknown>);
    if (out !== msg) changed = true;
    return out;
  });
  return changed ? { ok: true, result: sanitized } : result;
}

async function authorizeRemoteBotResult(
  channel: string | undefined, args: unknown[] | undefined, result: InvokeResultPayload,
): Promise<InvokeResultPayload> {
  return withRemoteDbAdmission(channel, async () => {
    if (!result.ok) return result;
    try {
      await assertRemoteBotInvocationAllowed(args ?? [], channel, result.result);
      return {
        ok: true,
        result: await projectRemoteSessionResult(
          channel ?? '',
          decodeModelSpeedPayload(channel, decodeSessionTagCatalog(channel, result.result)),
        ),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isDbWorkerOverloadedError(message) && isCompletedInvokeRetryableReadChannel(channel)) {
        return { ok: false, error: { code: 'BACKPRESSURE', message } };
      }
      return { ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' } };
    }
  });
}

async function sendAuthorizedInvokeResultSafe(
  client: PeerLinks,
  src: string,
  requestId: string,
  result: InvokeResultPayload,
  channel?: string,
  args?: unknown[],
  fingerprint?: string,
  coalescedWaiter = false,
  admittedControlVersion?: number,
  admittedDeviceVersion?: number,
  remoteTerminalAuthAtCapture?: RemoteTerminalAuthSnapshot,
  memberGuard?: MemberReplyGuard,
  transientAdmission?: true,
): Promise<boolean> {
  if (!hasRemoteBotSessionLookup()) {
    return sendInvokeResultSafe(
      client,
      src,
      requestId,
      result,
      channel,
      args,
      fingerprint,
      coalescedWaiter,
      remoteTerminalAuthAtCapture,
      memberGuard,
      transientAdmission,
    );
  }
  if (memberGuard && !memberGuard.isLinkCurrent()) {
    removeRemoteInvokeResultOutboxEntry(`${src}\u0000${requestId}`, false);
    return true;
  }
  const epoch = remoteInvokeLinkEpoch.get(src) ?? 0;
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const authorizedResult = await authorizeRemoteBotResult(channel, args, result);
  if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) return true;
  if (memberGuard && !memberGuard.isLinkCurrent()) {
    removeRemoteInvokeResultOutboxEntry(`${src}\u0000${requestId}`, false);
    return true;
  }
  const decision = postAwaitInvokeResultStillAuthorized(
    client,
    src,
    epoch,
    authorizedResult,
    admittedControlVersion,
    admittedDeviceVersion,
  );
  if (decision.kind === 'drop') return true;
  return sendInvokeResultSafe(
    client,
    src,
    requestId,
    decision.result,
    channel,
    args,
    fingerprint,
    coalescedWaiter,
    remoteTerminalAuthAtCapture,
    memberGuard,
    transientAdmission,
  );
}

function sendInvokeResultSafe(
  client: PeerLinks,
  src: string,
  requestId: string,
  result: InvokeResultPayload,
  channel?: string,
  args?: unknown[],
  fingerprint?: string,
  coalescedWaiter = false,
  remoteTerminalAuthAtCapture?: RemoteTerminalAuthSnapshot,
  memberGuard?: MemberReplyGuard,
  transientAdmission?: true,
  desktopCompanion?: CompanionReplyGuard,
): boolean {
  const key = `${src}\u0000${requestId}`;
  const sanitized = sanitizeMessageInvokeResult(
    normalizeInvokeResultForWire(result),
    channel,
    isSharedTaskPeer(src),
  );
  const speedResult = sanitized.ok ? encodeModelSpeedPayload(channel, sanitized.result) : undefined;
  const speedCompatible = sanitized.ok && speedResult !== sanitized.result
    ? { ...sanitized, result: speedResult } : sanitized;
  const normalized = speedCompatible.ok && channel === 'local-db:sessions:list'
    ? {
        ...speedCompatible,
        result: encodeSessionTagCatalog(
          channel,
          args,
          decodeSessionTagCatalog(channel, speedCompatible.result),
        ),
      }
    : speedCompatible;
  const proactive =
    subscriptions.controllerSupports(src, DEVICE_LINK_CAPABILITY_COMPACT_MESSAGE_HISTORY_V1) &&
    channel === 'local-db:messages:list' && normalized.ok && Array.isArray(normalized.result)
      ? { ...normalized, result: projectMobileMessagePage(normalized.result, args?.[1]) }
      : normalized;
  const encoded = proactive.ok && !isSharedTaskPeer(src)
    ? encodeMessageBodies(channel, args, proactive.result) : undefined;
  const reused = proactive.ok && encoded !== undefined && encoded !== proactive.result
    ? { ...proactive, result: encoded } : proactive;
  const retryingQueued = remoteInvokeResultOutbox.has(key);
  const attempt = trySendInvokeResult(
    client,
    src,
    requestId,
    reused,
    channel,
    args,
    !retryingQueued,
    remoteTerminalAuthAtCapture,
    memberGuard,
    desktopCompanion,
  );
  if (attempt.dropped) {
    removeRemoteInvokeResultOutboxEntry(key, false);
    return true;
  }
  const queuedSettings = !isScopedPeer(src) ? readDeviceLinkSettings() : null;
  const activeLink = !isScopedPeer(src) ? acceptedLinkControllers.get(src) : undefined;
  const retained = !isScopedPeer(src) ? controllerRetainedStateVersion.get(src) : undefined;
  const controlRevocationVersion = queuedSettings
    ? (activeLink?.admittedControlRevocationVersion
      ?? retained?.control
      ?? (queuedSettings.remoteControlRevocationVersion ?? 0))
    : undefined;
  const deviceRevocationVersion = queuedSettings
    ? (activeLink?.admittedDeviceRevocationVersion
      ?? retained?.device
      ?? effectiveControllerRevocationVersion(queuedSettings, src))
    : undefined;
  const remoteTerminalOp = extractRemoteTerminalOp(channel, args);
  if (
    fingerprint !== undefined
    && !transientAdmission
    && channel !== REMOTE_AGENT_CHANNEL
    && channel !== SSH_TUNNEL_CHANNEL
    && channel !== WEB_TUNNEL_CHANNEL
    && channel !== PROVIDER_SHARE_INSIGHTS_CHANNEL
    && channel !== PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL
    && channel !== COMPANION_LIVE_CHANNEL
    && !isMcpAppPackageInvoke(channel, args)
    && !isMcpAppFileInvoke(channel, args)
    && !isFilePeerStreamTransfer({ channel, args })
    && !(
      channel === DL_REMOTE_TERMINAL_CHANNEL
      && !attempt.result.ok
      && isRemoteTerminalOutputBearingReply(remoteTerminalOp, reused)
    )
  ) {
    rememberRemoteInvokeResult(
      key,
      fingerprint,
      attempt.result,
      controlRevocationVersion,
      deviceRevocationVersion,
      channel,
      remoteTerminalOp,
      remoteTerminalAuthAtCapture,
      memberGuard,
    );
  }
  if (attempt.sent) {
    removeRemoteInvokeResultOutboxEntry(key, true);
    return true;
  }
  return enqueueRemoteInvokeResult({
    src,
    requestId,
    result: attempt.result,
    channel,
    args: sanitizeArgsForOutbox(channel, args),
    fingerprint,
    ...(transientAdmission ? { transientAdmission } : {}),
    bytes: invokeResultOutboxBytes(attempt.result, fingerprint),
    queuedAt: Date.now(),
    memberGuard,
    ...(remoteTerminalAuthAtCapture !== undefined
      ? { remoteTerminalAuth: remoteTerminalAuthAtCapture }
      : {}),
    ...(coalescedWaiter ? { coalescedWaiter: true } : {}),
    ...(controlRevocationVersion !== undefined ? { controlRevocationVersion } : {}),
    ...(deviceRevocationVersion !== undefined ? { deviceRevocationVersion } : {}),
  });
}

function trySendInvokeResult(
  client: PeerLinks,
  src: string,
  requestId: string,
  result: InvokeResultPayload,
  channel?: string,
  args?: unknown[],
  logFailure = true,
  remoteTerminalAuthAtCapture?: RemoteTerminalAuthSnapshot,
  memberGuard?: MemberReplyGuard,
  desktopCompanion?: CompanionReplyGuard,
): { sent: true; dropped?: false; result: InvokeResultPayload } | { sent: false; dropped?: boolean; result: InvokeResultPayload } {
  if (memberGuard && !memberGuard.isLinkCurrent()) {
    return { sent: false, dropped: true, result };
  }
  if (isSharedTaskPeer(src)) {
    const sharedTask = captureSharedTaskPeer(src);
    try {
      if (!sharedTask || !channel) throw new Error('SharedTask unavailable');
      assertSharedTaskInvoke(sharedTask, { channel, args: args ?? [] }, undefined, 'result');
    } catch {
      result = sharedTaskAccessFailure(src, sharedTask);
    }
  }
  if (isProviderSharePeer(src) && !providerShareGuestAccess(src)) result = providerShareInvokeAccessFailure(src);
  if (isProviderSharePeer(src) && channel === PROVIDER_SHARE_INSIGHTS_CHANNEL && result.ok
    && !providerShareAccess?.insightsCurrent?.(src, result.result)) result = PROVIDER_SHARE_ACCESS_FAILURE;
  let terminalSendGuard: OutboundSendGuard | undefined;
  if (
    channel === DL_REMOTE_TERMINAL_CHANNEL &&
    result.ok &&
    isRemoteTerminalOutputBearingReply(extractRemoteTerminalOp(channel, args), result)
  ) {
    if (!isRemoteTerminalAuthCurrent(src, remoteTerminalAuthAtCapture)) {
      result = REMOTE_TERMINAL_DISABLED_RESULT;
      terminalSendGuard = {
        isAuthorized: () => true,
        handoffOnClose: true,
      };
    } else {
      terminalSendGuard = {
        isAuthorized: () => isRemoteTerminalAuthCurrent(src, remoteTerminalAuthAtCapture),
        revokedPayload: REMOTE_TERMINAL_DISABLED_RESULT,
        ...(remoteTerminalAuthAtCapture?.wireEpochs.length
          ? { wireEpochs: remoteTerminalAuthAtCapture.wireEpochs }
          : {}),
      };
    }
  } else if (channel === DL_REMOTE_TERMINAL_CHANNEL && result === REMOTE_TERMINAL_DISABLED_RESULT) {
    terminalSendGuard = {
      isAuthorized: () => true,
      handoffOnClose: true,
    };
  }
  let candidate = result;
  let sendGuard: OutboundSendGuard | undefined = terminalSendGuard;
  if (memberGuard) {
    if (!memberGuard.isAuthorized()) {
      candidate = MEMBER_ACCESS_REVOKED_RESULT;
      sendGuard = { isAuthorized: memberGuard.isLinkCurrent };
    } else {
      sendGuard = { isAuthorized: () => memberGuard.isLinkCurrent() && memberGuard.isAuthorized() };
    }
  }
  const catalogGuard = candidate.ok && channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL
    ? ports.receivedCatalogGuard?.(src, candidate.result) : undefined;
  const companionGuard = candidate.ok && channel === COMPANION_LIVE_CHANNEL
    ? (ports.companionLiveGuard ? ports.companionLiveGuard(src, candidate.result) : desktopCompanion)
    : undefined;
  if (candidate.ok && channel === COMPANION_LIVE_CHANNEL) {
    if (!companionGuard) return { sent: false, dropped: true, result: candidate };
    if (!companionGuard.isAuthorized()) candidate = companionGuard.revokedPayload;
    else sendGuard = companionGuard;
  }
  if (catalogGuard) {
    if (!catalogGuard.isAuthorized()) candidate = catalogGuard.revokedPayload;
    else sendGuard = catalogGuard;
  }
  if (candidate.ok && isMcpAppPackageInvoke(channel, args)) {
    const packageGuard = viewPackageReplyGuard(candidate.result);
    const blockSignal = viewPackageBlocks.signalFor(src, requestId);
    const linkEpoch = remoteInvokeLinkEpoch.get(src) ?? 0;
    const isAuthorized = () => (remoteInvokeLinkEpoch.get(src) ?? 0) === linkEpoch &&
      isSameAccountController(src) && readDeviceLinkSettings().remoteControlEnabled &&
      !isControllerRevoked(src) && !blockSignal?.aborted && packageGuard?.() === true &&
      canAcknowledgeViewPackage(client, src);
    const denied: InvokeResultPayload = { ok: false, error: {
      code: 'IPC_ERROR', message: canAcknowledgeViewPackage(client, src)
        ? 'MCP_APP_VIEW_UNAVAILABLE' : 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY',
    } };
    if (isAuthorized()) {
      if (blockSignal && packageSendPressured(client, src)) return { sent: false, result: candidate };
      sendGuard = { isAuthorized, revokedPayload: denied };
    } else candidate = denied;
  }
  try {
    if (sendGuard) client.sendInvokeResult(src, requestId, candidate, sendGuard);
    else client.sendInvokeResult(src, requestId, candidate);
    return { sent: true, result: candidate };
  } catch (err) {
    const code = err instanceof DeviceLinkError ? err.code : 'INTERNAL';
    const message = err instanceof Error ? err.message : String(err);
    if (logFailure) {
      log.warn(`invoke-result send failed for ${channel ?? '?'} from ${shortId(src)}: ${message}`);
    }
    if (companionGuard) return { sent: false, result: companionGuard.revokedPayload };
    if (catalogGuard) return { sent: false, result: catalogGuard.revokedPayload };
    if (code === 'PAYLOAD_TOO_LARGE') {
      if (memberGuard && !memberGuard.isLinkCurrent()) {
        return { sent: false, dropped: true, result: candidate };
      }
      const compactResult = compactInvokeResultForDeviceLink(channel, result, { dst: src, requestId }, args);
      if (compactResult) {
        candidate = compactResult;
        try {
          if (memberGuard) client.sendInvokeResult(src, requestId, candidate, sendGuard);
          else client.sendInvokeResult(src, requestId, candidate);
          log.warn(`sent compact message invoke-result for ${channel ?? '?'} to ${shortId(src)}`);
          return { sent: true, result: candidate };
        } catch (compactErr) {
          if (logFailure) {
            log.warn(`compact message invoke-result failed from ${shortId(src)}: ${String(compactErr)}`);
          }
          if (!isPayloadTooLargeError(compactErr)) {
            return { sent: false, result: candidate };
          }
        }
      }
      candidate = channel === 'local-db:sessions:get-many'
        ? { ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] REMOTE_SESSION_BATCH_TOO_LARGE' } }
        : channel === 'local-db:messages:nav-index'
          ? { ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] REMOTE_NAV_INDEX_TOO_LARGE' } }
          : { ok: false, error: { code, message } };
      try {
        if (memberGuard) client.sendInvokeResult(src, requestId, candidate, { isAuthorized: memberGuard.isLinkCurrent });
        else client.sendInvokeResult(src, requestId, candidate);
        return { sent: true, result: candidate };
      } catch (fallbackErr) {
        if (logFailure) {
          log.error(
            `fallback error invoke-result also failed from ${shortId(src)}: ${String(fallbackErr)}`,
          );
        }
        return { sent: false, result: candidate };
      }
    }
    return { sent: false, result: candidate };
  }
}

function invokeResultWireBytes(result: InvokeResultPayload): number {
  return measureInvokeResultWireBytes(result) ?? 0;
}

function invokeResultOutboxBytes(
  result: InvokeResultPayload,
  fingerprint: string | undefined,
): number {
  return invokeResultWireBytes(result) + (fingerprint === undefined ? 0 : encodedByteLength(fingerprint));
}

function remoteInvokeResultOutboxState(src: string): {
  messages: number;
  executions: number;
  coalescedWaiters: number;
  bytes: number;
} {
  let messages = 0;
  let executions = 0;
  let coalescedWaiters = 0;
  let bytes = 0;
  for (const entry of remoteInvokeResultOutbox.values()) {
    if (entry.src !== src) continue;
    messages += 1;
    if (entry.coalescedWaiter) coalescedWaiters += 1;
    else executions += 1;
    bytes += entry.bytes;
  }
  return { messages, executions, coalescedWaiters, bytes };
}

function enqueueRemoteInvokeResult(entry: QueuedRemoteInvokeResult): boolean {
  const key = `${entry.src}\u0000${entry.requestId}`;
  if (remoteInvokeResultOutbox.has(key)) {
    scheduleRemoteInvokeResultOutboxFlush();
    return true;
  }
  const controllerOutbox = remoteInvokeResultOutboxState(entry.src);
  const interactive = !entry.coalescedWaiter && !!entry.channel && isInteractiveInvoke(entry.channel, entry.args);
  const globalOutboxExecutions =
    remoteInvokeResultOutbox.size - remoteInvokeResultOutboxCoalescedWaiterCount;
  const countAtLimit = entry.coalescedWaiter
    ? (
        controllerOutbox.coalescedWaiters >= REMOTE_INVOKE_COALESCED_WAITERS_PER_CONTROLLER_LIMIT
        || remoteInvokeResultOutboxCoalescedWaiterCount >= REMOTE_INVOKE_COALESCED_WAITERS_GLOBAL_LIMIT
      )
    : (
        controllerOutbox.executions
          >= REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_LIMIT
            + (interactive ? REMOTE_INVOKE_INTERACTIVE_EXTRA_PER_CONTROLLER : 0)
        || globalOutboxExecutions
          >= REMOTE_INVOKE_RESULT_OUTBOX_LIMIT
            + (interactive ? REMOTE_INVOKE_INTERACTIVE_EXTRA_GLOBAL : 0)
      );
  if (
    entry.bytes <= 0
    || countAtLimit
    || controllerOutbox.bytes + entry.bytes > REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_BYTES
    || remoteInvokeResultOutboxBytes + entry.bytes > REMOTE_INVOKE_RESULT_OUTBOX_BYTES
  ) {
    log.error(
      `invoke-result outbox full for ${entry.channel ?? '?'} to ${shortId(entry.src)} ` +
      `(controllerMessages=${controllerOutbox.messages}, controllerExecutions=${controllerOutbox.executions}, ` +
      `controllerCoalescedWaiters=${controllerOutbox.coalescedWaiters}, controllerBytes=${controllerOutbox.bytes}, ` +
      `messages=${remoteInvokeResultOutbox.size}, coalescedWaiters=${remoteInvokeResultOutboxCoalescedWaiterCount}, ` +
      `bytes=${remoteInvokeResultOutboxBytes})`,
    );
    return false;
  }
  remoteInvokeResultOutbox.set(key, entry);
  remoteInvokeResultOutboxBytes += entry.bytes;
  if (entry.coalescedWaiter) remoteInvokeResultOutboxCoalescedWaiterCount += 1;
  log.warn(
    `queued invoke-result after local send backpressure for ${entry.channel ?? '?'} ` +
    `to ${shortId(entry.src)} request=${shortId(entry.requestId)}` +
    ` queueMessages=${remoteInvokeResultOutbox.size} queueBytes=${remoteInvokeResultOutboxBytes}`,
  );
  scheduleRemoteInvokeResultOutboxFlush();
  return true;
}

function removeRemoteInvokeResultOutboxEntry(key: string, sent = false): void {
  const queued = remoteInvokeResultOutbox.get(key);
  if (!queued) return;
  if (sent) {
    log.info(`flushed queued invoke-result for ${queued.channel ?? '?'} to ${shortId(queued.src)}`
      + ` request=${shortId(queued.requestId)} queuedMs=${Math.max(0, Date.now() - queued.queuedAt)}`);
  }
  remoteInvokeResultOutbox.delete(key);
  remoteInvokeResultOutboxBytes -= queued.bytes;
  if (queued.coalescedWaiter) remoteInvokeResultOutboxCoalescedWaiterCount -= 1;
  if (remoteInvokeResultOutbox.size === 0) clearRemoteInvokeResultOutboxTimer();
}

function clearRemoteInvokeResultOutboxTimer(): void {
  if (remoteInvokeResultOutboxFastTimer) clearTimeout(remoteInvokeResultOutboxFastTimer);
  remoteInvokeResultOutboxFastTimer = null;
  if (remoteInvokeResultOutboxTimer) clearTimeout(remoteInvokeResultOutboxTimer);
  remoteInvokeResultOutboxTimer = null;
  remoteInvokeResultOutboxTimerDelayMs = 0;
}

function hasOutboxEntriesForPeer(src: string): boolean {
  for (const entry of remoteInvokeResultOutbox.values()) {
    if (entry.src === src) return true;
  }
  return false;
}

function needsFastOutboxRetry(client: PeerLinks, src: string): boolean {
  return canUsePeerDataPath(client, src) && !isKnownUnroutable(src)
    && (outboxProgressClient !== client || client.hasReliableSendProgress?.(src) === false
      || (client.getReliableSendQueueDepth?.(src) ?? 0) === 0);
}

function scheduleOutboxFlushOnPeerProgress(client: PeerLinks, peer: string): void {
  if (activeClient !== client || remoteInvokeResultOutbox.size === 0) return;
  if (!hasOutboxEntriesForPeer(peer)) return;
  pendingOutboxProgressPeers.add(peer);
  if (outboxProgressMicrotaskScheduled) return;
  outboxProgressMicrotaskScheduled = true;
  const generation = remoteInvokeClearGeneration;
  queueMicrotask(() => {
    outboxProgressMicrotaskScheduled = false;
    const peers = [...pendingOutboxProgressPeers];
    pendingOutboxProgressPeers.clear();
    if (
      generation !== remoteInvokeClearGeneration
      || activeClient !== client
      || outboxProgressClient !== client
      || remoteInvokeResultOutbox.size === 0
    ) {
      return;
    }
    for (const dst of peers) {
      if (activeClient !== client || outboxProgressClient !== client || remoteInvokeResultOutbox.size === 0) break;
      flushRemoteInvokeResultOutbox(dst, { respectOfflineGate: true });
    }
  });
}

function scheduleRemoteInvokeResultOutboxFlush(): void {
  if (remoteInvokeResultOutbox.size === 0) return;
  const client = activeClient;
  const online = client?.getStatus() === 'online' || client?.crossAccountConnection?.().getStatus() === 'online';
  let needsFast = false;
  let needsSweep = !online;
  if (online && client) {
    for (const { src } of remoteInvokeResultOutbox.values()) {
      if (needsFastOutboxRetry(client, src)) needsFast = true;
      else needsSweep = true;
      if (needsFast && needsSweep) break;
    }
  }
  if (needsFast && !remoteInvokeResultOutboxFastTimer) {
    remoteInvokeResultOutboxFastTimer = setTimeout(() => {
      remoteInvokeResultOutboxFastTimer = null;
      flushRemoteInvokeResultOutbox(undefined, { fastRetry: true });
    }, REMOTE_INVOKE_RESULT_OUTBOX_RETRY_MS);
    remoteInvokeResultOutboxFastTimer.unref?.();
  } else if (!needsFast && remoteInvokeResultOutboxFastTimer) {
    clearTimeout(remoteInvokeResultOutboxFastTimer);
    remoteInvokeResultOutboxFastTimer = null;
  }
  if (!needsSweep) {
    if (remoteInvokeResultOutboxTimer) clearTimeout(remoteInvokeResultOutboxTimer);
    remoteInvokeResultOutboxTimer = null;
    remoteInvokeResultOutboxTimerDelayMs = 0;
    return;
  }
  const delayMs = online ? REMOTE_INVOKE_RESULT_OUTBOX_FALLBACK_SWEEP_MS : REMOTE_INVOKE_RESULT_OUTBOX_OFFLINE_SWEEP_MS;
  if (remoteInvokeResultOutboxTimer) {
    if (delayMs >= remoteInvokeResultOutboxTimerDelayMs) return;
    clearTimeout(remoteInvokeResultOutboxTimer);
    remoteInvokeResultOutboxTimer = null;
    remoteInvokeResultOutboxTimerDelayMs = 0;
  }
  remoteInvokeResultOutboxTimerDelayMs = delayMs;
  remoteInvokeResultOutboxTimer = setTimeout(() => {
    remoteInvokeResultOutboxTimer = null;
    remoteInvokeResultOutboxTimerDelayMs = 0;
    flushRemoteInvokeResultOutbox(undefined, online ? { fastRetry: false } : undefined);
  }, delayMs);
  (remoteInvokeResultOutboxTimer as unknown as { unref?: () => void }).unref?.();
}

function flushRemoteInvokeResultOutboxOnReconnect(): void {
  wakePeerPushStages();
  if (remoteInvokeResultOutbox.size === 0) return;
  clearRemoteInvokeResultOutboxTimer();
  flushRemoteInvokeResultOutbox();
}

function flushMakerEventBatchesOnReconnect(): void {
  for (const dst of [...makerEventBatchStages.keys()]) {
    flushMakerEventBatchesFor(dst);
  }
}

function isOutboxEntryRevoked(queued: QueuedRemoteInvokeResult): boolean {
  if (isScopedPeer(queued.src)) return false;
  const settings = readDeviceLinkSettings();
  if (!settings.remoteControlEnabled || settings.revokedControllers?.includes(queued.src)) {
    return true;
  }
  const currentControlVer = settings.remoteControlRevocationVersion ?? 0;
  const currentDeviceVer = effectiveControllerRevocationVersion(settings, queued.src);
  return (
    (queued.controlRevocationVersion ?? 0) < currentControlVer ||
    (queued.deviceRevocationVersion ?? 0) < currentDeviceVer
  );
}

const botInvokeOutboxChecks = new Set<string>();
function flushAuthorizedBotOutboxEntry(key: string, queued: QueuedRemoteInvokeResult, client: PeerLinks): void {
  if (botInvokeOutboxChecks.has(key)) return;
  if (isOutboxEntryRevoked(queued) || (queued.memberGuard && !queued.memberGuard.isLinkCurrent())) {
    removeRemoteInvokeResultOutboxEntry(key, false);
    return;
  }
  botInvokeOutboxChecks.add(key);
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const epoch = remoteInvokeLinkEpoch.get(queued.src) ?? 0;
  const capturedTerminalAuth = queued.remoteTerminalAuth;
  void authorizeRemoteBotResult(queued.channel, queued.args, queued.result).then((result) => {
    if (remoteInvokeResultOutbox.get(key) !== queued || activeClient !== client ||
        (remoteInvokeLinkEpoch.get(queued.src) ?? 0) !== epoch || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) return;
    if (isOutboxEntryRevoked(queued) || (queued.memberGuard && !queued.memberGuard.isLinkCurrent())) {
      removeRemoteInvokeResultOutboxEntry(key, false);
      return;
    }
    const admissionFailure = currentRemoteInvokeAdmissionFailure(queued.src, client);
    if (remoteInvokeResultOutbox.get(key) !== queued || activeClient !== client ||
        (remoteInvokeLinkEpoch.get(queued.src) ?? 0) !== epoch || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner) ||
        isOutboxEntryRevoked(queued) || (queued.memberGuard && !queued.memberGuard.isLinkCurrent())) return;
    sendInvokeResultSafe(
      client,
      queued.src,
      queued.requestId,
      admissionFailure ?? result,
      queued.channel,
      queued.args,
      queued.fingerprint,
      queued.coalescedWaiter,
      capturedTerminalAuth,
      queued.memberGuard,
    );
  }).catch(() => log.warn('remote Bot reply authorization failed')).finally(() => {
    botInvokeOutboxChecks.delete(key);
    if (remoteInvokeResultOutbox.size > 0) scheduleRemoteInvokeResultOutboxFlush();
  });
}

function flushRemoteInvokeResultOutbox(
  onlySrc?: string,
  options?: { respectOfflineGate?: boolean; fastRetry?: boolean },
): void {
  const client = activeClient;
  if (!client) {
    scheduleRemoteInvokeResultOutboxFlush();
    return;
  }
  const now = Date.now();
  const blockedPeers = new Set<string>();
  const fastRetry = options?.fastRetry;
  const fastRetryByPeer = fastRetry === undefined ? null : new Map<string, boolean>();
  for (const [key, queued] of remoteInvokeResultOutbox) {
    if (onlySrc && queued.src !== onlySrc) continue;
    if (queued.memberGuard && !queued.memberGuard.isLinkCurrent()) {
      removeRemoteInvokeResultOutboxEntry(key, false);
      continue;
    }
    if (fastRetryByPeer) {
      let peerNeedsFastRetry = fastRetryByPeer.get(queued.src);
      if (peerNeedsFastRetry === undefined) {
        peerNeedsFastRetry = needsFastOutboxRetry(client, queued.src);
        fastRetryByPeer.set(queued.src, peerNeedsFastRetry);
      }
      if (fastRetry !== peerNeedsFastRetry) continue;
    }
    if (now - queued.queuedAt >= outboxEntryMaxAgeMs(queued.channel, queued.args)) {
      log.warn(
        `dropping expired invoke-result outbox entry for ${queued.channel ?? '?'} ` +
        `to ${shortId(queued.src)} request=${shortId(queued.requestId)} queuedMs=${now - queued.queuedAt}`,
      );
      removeRemoteInvokeResultOutboxEntry(key);
      continue;
    }
    if (isOutboxEntryRevoked(queued)) {
      removeRemoteInvokeResultOutboxEntry(key);
      continue;
    }
    if (!canUsePeerDataPath(client, queued.src)) continue;
    if (blockedPeers.has(queued.src)) continue;
    if ((!onlySrc || options?.respectOfflineGate) && isKnownUnroutable(queued.src)) {
      blockedPeers.add(queued.src);
      continue;
    }
    if (hasRemoteBotSessionLookup() && queued.result.ok) {
      flushAuthorizedBotOutboxEntry(key, queued, client);
      continue;
    }
    const attempt = trySendInvokeResult(
      client,
      queued.src,
      queued.requestId,
      queued.result,
      queued.channel,
      queued.args,
      false,
      queued.remoteTerminalAuth,
      queued.memberGuard,
    );
    if (attempt.dropped) {
      removeRemoteInvokeResultOutboxEntry(key, false);
      continue;
    }
    if (!attempt.sent) {
      blockedPeers.add(queued.src);
      if (attempt.result !== queued.result) {
        const bytes = invokeResultOutboxBytes(attempt.result, queued.fingerprint);
        remoteInvokeResultOutboxBytes += bytes - queued.bytes;
        remoteInvokeResultOutbox.set(key, {
          ...queued,
          result: attempt.result,
          bytes,
        });
      }
      continue;
    }
    removeRemoteInvokeResultOutboxEntry(key, true);
  }
  if (remoteInvokeResultOutbox.size > 0) scheduleRemoteInvokeResultOutboxFlush();
}

function isProviderCatalogInvoke(channel: string | undefined, args?: unknown[]): boolean {
  if (channel === 'maker:provider:list') return true;
  if (channel !== 'maker:model-catalog:read') return false;
  const request = args?.[0];
  return Boolean(
    request && typeof request === 'object' && !Array.isArray(request)
    && (request as { op?: unknown }).op === 'read'
    && (request as { channel?: unknown }).channel === 'maker:provider:list',
  );
}

function compactRemoteProviderModel(model: unknown, dropOptionalMetadata: boolean): unknown {
  if (!model || typeof model !== 'object' || Array.isArray(model)) return model;
  const {
    description: _description,
    officialDocs: _officialDocs,
    ...rest
  } = stripLocalOnlyCatalogModelFields(model as Record<string, unknown>);
  if (dropOptionalMetadata) {
    delete rest.availableInterfaces;
    delete rest.discoveredCost;
    delete rest.cost;
    delete rest.nativeApis;
    delete rest.family;
    if (rest.discoveredSource && typeof rest.discoveredSource === 'object' && !Array.isArray(rest.discoveredSource)) {
      const source = rest.discoveredSource as Record<string, unknown>;
      if (source.kind === 'magpie' && typeof source.providerId === 'string' && source.providerId.trim().length > 0) {
        rest.discoveredSource = { kind: 'magpie', providerId: source.providerId };
      } else {
        delete rest.discoveredSource;
      }
    } else {
      delete rest.discoveredSource;
    }
    if (rest.selectedInterface && typeof rest.selectedInterface === 'object' && !Array.isArray(rest.selectedInterface)) {
      const iface = rest.selectedInterface as Record<string, unknown>;
      rest.selectedInterface = {
        ...(typeof iface.profileId === 'string' ? { profileId: iface.profileId } : {}),
        ...(typeof iface.providerId === 'string' ? { providerId: iface.providerId } : {}),
        ...(typeof iface.api === 'string' ? { api: iface.api } : {}),
        ...(typeof iface.wireModelId === 'string' ? { wireModelId: iface.wireModelId } : {}),
        defaults: {},
      };
    }
  }
  return rest;
}

function compactRemoteProviderListResult(
  payload: Record<string, unknown>,
  dropOptionalMetadata: boolean,
): Record<string, unknown> {
  if (!Array.isArray(payload.providers)) return payload;
  const mapList = (list: unknown): unknown =>
    Array.isArray(list) ? list.map((item) => compactRemoteProviderModel(item, dropOptionalMetadata)) : list;
  const providers = payload.providers.map((provider) => {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return provider;
    const record = provider as Record<string, unknown>;
    const next: Record<string, unknown> = { ...record };
    if (record.models && typeof record.models === 'object' && !Array.isArray(record.models)) {
      next.models = Object.fromEntries(
        Object.entries(record.models as Record<string, unknown>).map(([agent, list]) => [agent, mapList(list)]),
      );
    }
    if (Array.isArray(record.byokPluginModels)) {
      next.byokPluginModels = mapList(record.byokPluginModels);
    }
    for (const field of REMOTE_MODEL_LIST_MEDIA_FIELDS) {
      if (Array.isArray(record[field])) {
        next[field] = mapList(record[field]);
      }
    }
    return next;
  });
  return { ...payload, providers };
}

function compactInvokeResultForDeviceLink(
  channel: string | undefined,
  result: InvokeResultPayload,
  frame: { dst: string; requestId: string },
  args?: unknown[],
): InvokeResultPayload | null {
  if (result.ok && isProviderCatalogInvoke(channel, args)
    && result.result && typeof result.result === 'object' && !Array.isArray(result.result)) {
    const record = result.result as Record<string, unknown>;
    if (!Array.isArray(record.providers)) return null;
    const compactText: InvokeResultPayload = {
      ok: true,
      result: compactRemoteProviderListResult(record, false),
    };
    if (fitsInvokeResultFrame(frame, compactText)) return compactText;
    const compactMinimal: InvokeResultPayload = {
      ok: true,
      result: compactRemoteProviderListResult(record, true),
    };
    return fitsInvokeResultFrame(frame, compactMinimal) ? compactMinimal : null;
  }
  if (result.ok && messageRecord(result.result) && result.result.format === MESSAGE_BODY_FORMAT) {
    const compact = compactInvokeResultForDeviceLink(channel, { ok: true, result: result.result.value }, frame, args);
    if (!compact?.ok) return null;
    const wrapped: InvokeResultPayload = { ok: true, result: { format: MESSAGE_BODY_FORMAT,
      value: mapMessageBodies(compact.result, versionMessageBody) } };
    return fitsInvokeResultFrame(frame, wrapped) ? wrapped : null;
  }
  if (result.ok && (channel === 'local-db:messages:view' || channel === 'local-db:messages:work-details')
    && result.result && typeof result.result === 'object') {
    const page = withoutHistoryViewDeltaToken(result.result as Record<string, unknown>);
    const mapPage = (map: (row: unknown) => unknown): InvokeResultPayload => ({ ok: true, result: {
      ...page,
      ...(Array.isArray(page.messages) ? { messages: page.messages.map(map) } : {}),
      ...(Array.isArray(page.items) ? { items: mapHistoryViewMessages(page.items as HistoryViewItem<HistoryMessageSource>[],
        (rows) => rows.map(map) as HistoryMessageSource[]) } : {}),
    } });
    const compact = mapPage(compactRemoteMessageForDeviceLink);
    if (fitsInvokeResultFrame(frame, compact)) return compact;
    const placeholder = mapPage((row) => forceCompactRemoteMessageContent(compactRemoteMessageForDeviceLink(row)));
    return fitsInvokeResultFrame(frame, placeholder) ? placeholder : null;
  }
  if (!channel || !REMOTE_MESSAGE_CHANNELS.has(channel)) return null;
  if (!result.ok || !Array.isArray(result.result)) return null;
  const compactMessages = result.result.map(compactRemoteMessageForDeviceLink);
  const compact: InvokeResultPayload = {
    ok: true,
    result: compactMessages,
  };
  if (fitsInvokeResultFrame(frame, compact)) return compact;

  const placeholderMessages = compactMessages.map(forceCompactRemoteMessageContent);
  const placeholderCompact: InvokeResultPayload = {
    ok: true,
    result: placeholderMessages,
  };
  if (fitsInvokeResultFrame(frame, placeholderCompact)) return placeholderCompact;

  if (placeholderMessages.length <= 1) return null;
  let lo = 1;
  let hi = placeholderMessages.length - 1;
  let best: InvokeResultPayload | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const sliced: InvokeResultPayload = {
      ok: true,
      result: sliceRemoteMessageWindowForChannel(channel, placeholderMessages, mid, args),
    };
    if (fitsInvokeResultFrame(frame, sliced)) {
      best = sliced;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function sliceRemoteMessageWindowForChannel(
  channel: string,
  messages: unknown[],
  keep: number,
  args?: unknown[],
): unknown[] {
  if (channel === 'local-db:messages:list') {
    return markRemoteRowsTrimmed(messages.slice(0, keep), messages.length);
  }

  const anchorIndex = findRemoteMessageAnchorIndex(channel, messages, args);
  if (anchorIndex >= 0) return sliceMessageWindowAroundAnchor(messages, keep, anchorIndex);

  return messages.slice(-keep);
}

function findRemoteMessageAnchorIndex(channel: string, messages: unknown[], args?: unknown[]): number {
  const anchorKey = channel === 'local-db:messages:around'
    ? 'id'
    : channel === 'local-db:messages:around-client-id'
      ? 'clientId'
      : null;
  const anchorValue = args?.[1];
  if (!anchorKey || typeof anchorValue !== 'string') return -1;
  return messages.findIndex((message) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    return (message as Record<string, unknown>)[anchorKey] === anchorValue;
  });
}

function sliceMessageWindowAroundAnchor(messages: unknown[], keep: number, anchorIndex: number): unknown[] {
  const clampedKeep = Math.max(1, Math.min(keep, messages.length));
  const before = Math.floor((clampedKeep - 1) / 2);
  const start = Math.min(Math.max(0, anchorIndex - before), messages.length - clampedKeep);
  return messages.slice(start, start + clampedKeep);
}

function fitsInvokeResultFrame(frame: { dst: string; requestId: string }, payload: InvokeResultPayload): boolean {
  const serialized = JSON.stringify({
    v: PROTOCOL_VERSION,
    kind: 'invoke-result',
    id: frame.requestId,
    dst: frame.dst,
    payload,
  });
  return encodedByteLength(serialized) <= MAX_FRAME_BYTES - REMOTE_INVOKE_FRAME_SAFETY_BYTES;
}

function forceCompactRemoteMessageContent(message: unknown): unknown {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  if (typeof record.remoteBodyVersion === 'string' && !Object.prototype.hasOwnProperty.call(record, 'content')) return record;
  return {
    ...record,
    agentMeta: markRemoteContentTruncated(record.agentMeta),
    content: record.role === 'tool_use'
      ? compactRemoteToolUseContent(record.content, true)
      : REMOTE_INVOKE_TRUNCATED_CONTENT,
  };
}

function compactRemoteMessageForDeviceLink(message: unknown): unknown {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
  const record = message as Record<string, unknown>;
  if (record.role === 'tool_use') {
    const compactContent = compactRemoteToolUseContent(record.content, false);
    if (compactContent === record.content) {
      return sanitizeRemoteMessage(record);
    }
    return {
      ...record,
      agentMeta: markRemoteContentTruncated(record.agentMeta),
      content: compactContent,
    };
  }
  const contentLimit = record.role === 'tool_result'
    ? REMOTE_TOOL_RESULT_CONTENT_LIMIT
    : REMOTE_MESSAGE_CONTENT_LIMIT;
  const compactContent = record.role === 'tool_result' && typeof record.content === 'string'
    && encodedByteLength(record.content) > contentLimit
    ? compactToolCardResult(record.content, contentLimit) ?? compactRemoteMessageContent(record.content, contentLimit)
    : compactRemoteMessageContent(record.content, contentLimit);
  if (compactContent === record.content) {
    return sanitizeRemoteMessage(record);
  }
  return {
    ...record,
    agentMeta: markRemoteContentTruncated(record.agentMeta),
    content: compactContent,
  };
}

function markRemoteContentTruncated(agentMeta: unknown): Record<string, unknown> {
  return mergeRemoteAgentMeta(agentMeta, { remoteContentTruncated: true });
}

function markRemoteRowsTrimmed(messages: unknown[], originalCount: number): unknown[] {
  if (messages.length >= originalCount) return messages;
  return messages.map((message) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
    const record = message as Record<string, unknown>;
    return {
      ...record,
      agentMeta: mergeRemoteAgentMeta(record.agentMeta, {
        remoteRowsTrimmed: true,
        remoteOriginalRowCount: originalCount,
      }),
    };
  });
}

function mergeRemoteAgentMeta(agentMeta: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  if (!agentMeta || typeof agentMeta !== 'object' || Array.isArray(agentMeta)) {
    return { ...patch };
  }
  const { recoveryCheckpoint: _, ...safe } = agentMeta as Record<string, unknown>;
  return { ...sanitizeBotAuthorizationMetaForRemote(safe), ...patch };
}

function sanitizeRemoteMessage(record: Record<string, unknown>): Record<string, unknown> {
  const agentMeta = record.agentMeta;
  const hasPrivateMetadata = agentMeta && typeof agentMeta === 'object' && !Array.isArray(agentMeta) &&
    ('recoveryCheckpoint' in (agentMeta as Record<string, unknown>) ||
      'botAuthorization' in (agentMeta as Record<string, unknown>));
  const content = record.content;
  const checkpointIdx = typeof content === 'string'
    ? (content as string).indexOf(RECOVERY_CHECKPOINT_MARKER)
    : -1;
  const hasCheckpointInContent = checkpointIdx >= 0;
  if (!hasPrivateMetadata && !hasCheckpointInContent) return record;
  const result: Record<string, unknown> = { ...record };
  if (hasPrivateMetadata) {
    const { recoveryCheckpoint: _, ...safeMeta } = agentMeta as Record<string, unknown>;
    result.agentMeta = sanitizeBotAuthorizationMetaForRemote(safeMeta);
  }
  if (hasCheckpointInContent) {
    result.content = (content as string).slice(0, checkpointIdx);
  }
  return result;
}

function compactRemoteMessageContent(content: unknown, limit: number): unknown {
  if (typeof content === 'string') {
    if (encodedByteLength(content) > limit && hasRichAnswer(content)) {
      const snapshot = compactRichAnswer(content);
      if (encodedByteLength(snapshot) <= limit) return snapshot;
      return truncateRemoteInvokeString(richAnswerText(content), limit);
    }
    return truncateRemoteInvokeString(content, limit);
  }
  const serialized = safeJsonStringify(content);
  if (!serialized || encodedByteLength(serialized) <= limit) return content;
  return REMOTE_INVOKE_TRUNCATED_CONTENT;
}

function compactRemoteToolUseContent(content: unknown, force: boolean): unknown {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    return force
      ? REMOTE_INVOKE_TRUNCATED_CONTENT
      : compactRemoteMessageContent(content, REMOTE_MESSAGE_CONTENT_LIMIT);
  }
  if (!force) {
    const serialized = safeJsonStringify(content);
    if (serialized && encodedByteLength(serialized) <= REMOTE_MESSAGE_CONTENT_LIMIT) return content;
  }

  const record = content as Record<string, unknown>;
  const acp = readAcpToolPresentation(record);
  const compacted = compactRemoteToolUseMetadata(record, acp?.path);
  if ('input' in record) {
    compacted.input = compactRemoteToolUseInput(record.input,
      force ? REMOTE_TOOL_USE_FORCED_INPUT_STRING_LIMIT : REMOTE_TOOL_USE_INPUT_STRING_LIMIT,
      acp);
  }
  return compacted;
}

function compactRemoteToolUseMetadata(record: Record<string, unknown>, path?: string | null): Record<string, unknown> {
  const compacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'input') continue;
    if (typeof value === 'string') {
      compacted[key] = truncateRemoteInvokeString(value, REMOTE_TOOL_USE_METADATA_STRING_LIMIT);
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      compacted[key] = value;
    }
  }
  return { ...compacted, ...projectAcpLocations(path, value => encodedByteLength(value) <= REMOTE_TOOL_USE_METADATA_STRING_LIMIT) };
}

function compactRemoteToolUseInput(input: unknown, stringLimit: number, acp?: AcpToolPresentation): unknown {
  if (typeof input === 'string') return truncateRemoteInvokeString(input, stringLimit);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return compactRemoteMessageContent(input, stringLimit);
  }

  const target = acp ? acpArgumentPath(input) : undefined;
  const omitArgumentPaths = (target && encodedByteLength(target) > stringLimit)
    || (acp?.path && encodedByteLength(acp.path) > REMOTE_TOOL_USE_METADATA_STRING_LIMIT);
  const compacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (acp && ACP_PATH_ARGUMENTS.includes(key)) {
      if (!omitArgumentPaths && typeof value === 'string' && encodedByteLength(value) <= stringLimit) compacted[key] = value;
      continue;
    }
    if (typeof value === 'string') {
      compacted[key] = truncateRemoteInvokeString(value, stringLimit);
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      compacted[key] = value;
      continue;
    }
    const serialized = safeJsonStringify(value);
    compacted[key] = serialized && encodedByteLength(serialized) <= stringLimit
      ? value
      : REMOTE_INVOKE_TRUNCATED_CONTENT;
  }
  return compacted;
}

function truncateRemoteInvokeString(value: string, limit: number): string {
  if (encodedByteLength(value) <= limit) return value;
  const suffixBytes = encodedByteLength(REMOTE_INVOKE_TRUNCATION_SUFFIX);
  const valueBudget = Math.max(0, limit - suffixBytes);
  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (encodedByteLength(value.slice(0, mid)) <= valueBudget) lo = mid;
    else hi = mid - 1;
  }
  return `${value.slice(0, lo)}${REMOTE_INVOKE_TRUNCATION_SUFFIX}`;
}

function encodedByteLength(value: string): number {
  return byteLength(value);
}

function safeJsonStringify(value: unknown): string | null {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : null;
  } catch {
    return null;
  }
}

function isSubscriptionChannel(channel: string): boolean {
  return channel === DL_SUBSCRIBE_CHANNEL || channel === DL_UNSUBSCRIBE_CHANNEL;
}

const DEVICE_LINK_OPERATION_TAG_PREFIX = 'device-link:';
const MAX_MAIN_LOOP_TAG_LENGTH = 48;
const DEVICE_LINK_CHANNEL_TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/;
const DEVICE_LINK_CHANNEL_HASH_LENGTH = 8;

function hashDeviceLinkChannel(channel: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < channel.length; i += 1) {
    hash ^= channel.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(DEVICE_LINK_CHANNEL_HASH_LENGTH, '0');
}

function formatDeviceLinkOperationTag(channel: string): string {
  const full = `${DEVICE_LINK_OPERATION_TAG_PREFIX}${channel}`;
  if (full.length <= MAX_MAIN_LOOP_TAG_LENGTH) return full;
  const suffix = `-${hashDeviceLinkChannel(channel)}`;
  const channelBudget = MAX_MAIN_LOOP_TAG_LENGTH - DEVICE_LINK_OPERATION_TAG_PREFIX.length - suffix.length;
  return `${DEVICE_LINK_OPERATION_TAG_PREFIX}${channel.slice(0, channelBudget)}${suffix}`;
}

function markDeviceLinkInvokeOperation(channel: unknown): void {
  if (typeof channel !== 'string' || !channel) return;
  if (!DEVICE_LINK_CHANNEL_TAG_RE.test(channel)) return;
  if (channel.includes('..') || /^[a-zA-Z]:/.test(channel)) return;
  markMainLoopOperation(formatDeviceLinkOperationTag(channel));
}

function dispatchSubscriptionInvoke(
  src: string,
  payload: InvokePayload,
  isCurrent: () => boolean,
  client?: PeerLinks,
  afterAck?: (fn: () => void) => void,
): InvokeResultPayload | null | Promise<InvokeResultPayload | null> {
  if (!isCurrent()) return null;
  const admitting = admitSharedTaskSubscription(src, payload);
  if (!admitting) return handleSubscriptionFrame(src, payload, undefined, client, afterAck);
  return admitting.then((settle) => {
    if (!isCurrent()) return null;
    const admission = settle();
    return handleSubscriptionFrame(src, admission.payload, admission.verifiedFsWatchTopics, client, afterAck);
  });
}

function isRemoteSubscriptionTopic(value: unknown): value is Topic {
  if (typeof value !== 'string') return false;
  if (value === 'sessions') return true;
  if (value.startsWith('session:')) return value.length > 'session:'.length;
  return parseFsWatchTopic(value) !== null
    || (ports.allowBotGroupViewTopics === true && isBotGroupViewTopic(value));
}

function admitSharedTaskSubscription(
  src: string,
  payload: InvokePayload,
): Promise<() => { payload: InvokePayload; verifiedFsWatchTopics: ReadonlySet<string> }> | null {
  const rawArg = (payload.args ?? [])[0];
  const arg = rawArg && typeof rawArg === 'object' && !Array.isArray(rawArg)
    ? rawArg as Record<string, unknown> : null;
  const topics = arg?.topics;
  if (!isSharedTaskPeer(src) || payload.channel !== DL_SUBSCRIBE_CHANNEL || !Array.isArray(topics)
    || topics.length > MAX_SHARED_TASK_TOPICS
    || !topics.some((topic) => typeof topic === 'string' && parseFsWatchTopic(topic) !== null)) {
    return null;
  }
  const sharedTask = captureSharedTaskPeer(src);
  if (!sharedTask) return null;
  const withTopics = (next: unknown[]): InvokePayload =>
    ({ ...payload, args: [{ ...arg, topics: next }, ...(payload.args ?? []).slice(1)] });
  return admitSharedTaskFsWatchTopics(sharedTask, topics).then(
    (admitted) => () => admitted.isFresh()
      ? { payload: withTopics(admitted.topics), verifiedFsWatchTopics: admitted.verified }
      : {
        payload: withTopics(admitted.topics.filter((topic) =>
          typeof topic !== 'string' || parseFsWatchTopic(topic) === null)),
        verifiedFsWatchTopics: new Set<string>(),
      },
    (error: unknown) => {
      log.warn(`shared task fs-watch admission failed for ${shortId(src)}: ${String(error)}`);
      return () => ({ payload, verifiedFsWatchTopics: new Set<string>() });
    },
  );
}

function handleSubscriptionFrame(
  src: string,
  payload: InvokePayload,
  verifiedFsWatchTopics: ReadonlySet<string> = new Set(),
  client?: PeerLinks | null,
  afterAck?: (fn: () => void) => void,
): InvokeResultPayload {
  if (isDeviceSharePeer(src)) return channelNotAllowed(payload.channel);
  if (isProviderSharePeer(src)) return PROVIDER_SHARE_ACCESS_FAILURE;
  if (isSharedTaskPeer(src)) {
    const sharedTask = captureSharedTaskPeer(src);
    try {
      if (!sharedTask) throw new Error('SharedTask unavailable');
      assertSharedTaskInvoke(sharedTask, payload, undefined, 'invoke', verifiedFsWatchTopics);
    } catch {
      return sharedTaskAccessFailure(src, sharedTask);
    }
    if (readDeviceLinkSettings().revokedControllers?.includes(src)) {
      return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } };
    }
  } else {
    const admissionFailure = admitOrdinaryController(src, client);
    if (admissionFailure) return admissionFailure;
  }
  if (isSubscriptionChannel(payload.channel)) markDeviceLinkInvokeOperation(payload.channel);
  const arg = (payload.args ?? [])[0];
  const o =
    arg && typeof arg === 'object'
      ? (arg as { topics?: unknown; controllerName?: unknown; capabilities?: unknown })
      : {};
  const topics = Array.isArray(o.topics)
    ? o.topics.filter(isRemoteSubscriptionTopic)
    : [];
  const name = resolveControllerName(src, o.controllerName);
  const isSub = payload.channel === DL_SUBSCRIBE_CHANNEL;
  if (isSub) {
    subscriptions.subscribe(src, topics, name, optionalControllerCapabilities(o));
    if (topics.length > 0) {
      topicSubscriptionControllers.add(src);
      subscriptions.unsubscribeLegacyTopic(src);
      const listStage = listMessagePushStages.get(src);
      if (listStage) {
        for (const topic of topics) {
          if (topic.startsWith('session:')) listStage.delete(topic.slice('session:'.length));
        }
      }
    }
  } else {
    subscriptions.unsubscribe(src, topics);
    if (topics.includes('sessions')) {
      clearSessionsPushStages(src);
    }
    for (const topic of topics) {
      const sessionId = topic.startsWith('session:') ? topic.slice('session:'.length) : null;
      if (sessionId) dropMakerEventBatch(src, sessionId);
      if (sessionId) sessionSyncStages.get(src)?.sessions.delete(sessionId);
      if (sessionId && isSharedTaskPeer(src)) sessionActivityStages.get(src)?.delete(sessionId);
    }
  }
  syncForwarding();
  const flushPostSubscribe = () => {
    if (isSub && topics.includes('sessions')) {
      notifySessionsSubscribed(src);
    }
    if (isSub && topics.length > 0) {
      flushMakerEventBatchesFor(src);
      drainOfflinePushQueueTo(src, topics);
      if (isSharedTaskPeer(src)) {
        for (const topic of topics) {
          if (topic.startsWith('session:')) notifySessionsSubscribed(src, topic.slice('session:'.length));
        }
      }
    }
  };
  if (afterAck) afterAck(flushPostSubscribe);
  else flushPostSubscribe();
  if (isSub && topics.length > 0) {
    if (subscriptions.controllerSupports(src, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1)) {
      for (const topic of topics) {
        if (!topic.startsWith('session:')) continue;
        const snapshot = readSessionTextSnapshot?.(topic.slice('session:'.length));
        if (snapshot) {
          try {
            const ownerStamp = broadcastTap.getSafeDataOwnerPushStamp?.();
            sendBotCheckedPush(src, SESSION_SYNC_CHANNEL, snapshot,
              (projected) => {
                if (subscriptions.controllerHasTopic(src, topic)) {
                  activeClient?.sendPush(src, SESSION_SYNC_CHANNEL, projected, ownerStamp);
                }
              },
              () => stageSessionSync(src, topic.slice('session:'.length)));
          } catch (error) {
            return { ok: false, error: {
              code: error instanceof DeviceLinkError ? error.code : 'INTERNAL',
              message: 'session text snapshot could not be queued',
            } };
          }
        }
      }
    }
  }
  return { ok: true, result: { ok: true } };
}

async function runInvoke(
  src: string,
  payload: InvokePayload | undefined,
  timing = new RemoteInvokeTiming(),
): Promise<InvokeResultPayload> {
  if (isDeviceSharePeer(src)) {
    const guest = admittedDeviceShare(src);
    if (!guest || !acceptedLinkControllers.has(src) || payload?.channel !== DEVICE_SHARE_CHANNEL ||
      !Array.isArray(payload.args) || payload.args.length !== 1 || payload.transfer)
      return channelNotAllowed(payload?.channel ?? '');
    try {
      if (!deviceShareDispatch) return channelNotAllowed(payload.channel);
      const result = await deviceShareDispatch.host().handle(guest, payload.args[0]);
      if (guest.isCurrent()) return { ok: true, result };
    } catch {}
    return { ok: false, error: { code: 'IPC_ERROR', message: 'Device share operation unavailable' } };
  }
  if (payload?.channel === DEVICE_SHARE_CHANNEL) return channelNotAllowed(payload.channel);
  if (isProviderSharePeer(src)) return runProviderShareInvoke(src, payload, timing);
  if (!isSharedTaskPeer(src)) return runAuthorizedInvoke(src, payload, timing);
  const sharedTask = captureSharedTaskPeer(src);
  try {
    if (!sharedTask || !payload) throw new Error('SharedTask unavailable');
    assertSharedTaskInvoke(sharedTask, payload);
    const result = await runDeviceLinkInvokeContext(
      { controllerDeviceId: src, channel: payload.channel, sharedTask, sharedTaskSetting: { admitted: false } },
      () => runAuthorizedInvoke(src, payload, timing),
    );
    if (!sharedTask.isCurrent()) throw new Error('SharedTask revoked');
    return result;
  } catch {
    return sharedTaskAccessFailure(src, sharedTask);
  }
}

let remoteDesktopDelegatedCheck: (() => boolean) | null = null;
function setRemoteDesktopDelegatedCheck(check: (() => boolean) | null): void {
  remoteDesktopDelegatedCheck = check;
}

function attachDaemonInboundBridge(bridge: DaemonInboundBridge | null): void {
  if (!bridge) {
    if (daemonBridgeClient) {
      if (activeClient === daemonBridgeClient) {
        deactivateAllControllers('daemon-detached', 'all');
        clearAcceptedControllerLinks();
        activeClient = embeddedClient;
      }
      daemonBridgeClient = null;
    }
    return;
  }
  if (!embeddedClient && activeClient && activeClient !== daemonBridgeClient) {
    embeddedClient = activeClient;
  }
  if (daemonBridgeClient) {
    deactivateAllControllers('daemon-reattached', 'all');
    clearAcceptedControllerLinks();
  }
  const daemonClient = {
    getStatus: () => (bridge.isOnline() ? 'online' : 'connecting'),
    getConnectionEpoch: () => bridge.getConnectionEpoch(),
    getPeerLinkGeneration: (peer: string) => bridge.getPeerLinkGeneration(peer),
    connectionFor: () => daemonClient,
    crossAccountConnection: () => daemonClient,
    hasOfflineDirectPath: () => false,
    canSendPush: (dst: string) => bridge.isOnline() && bridge.getPeerLinkGeneration(dst) > 0,
    getReliableSendQueueDepth: () => 0,
    hasReliableSendProgress: () => true,
    sendPush: (dst: string, channel: string, payload: unknown, ownerStamp?: PushOwnerStamp) => {
      const link = acceptedLinkControllers.get(dst);
      const guard = link ? { connectionEpoch: link.epoch, linkGeneration: link.generation } : undefined;
      if (ownerStamp === undefined) bridge.sendPush(dst, channel, payload, guard);
      else bridge.sendPush(dst, channel, payload, guard, ownerStamp);
    },
    closeLink: () => {},
  } as unknown as PeerLinks;
  daemonBridgeClient = daemonClient;
  activeClient = daemonClient;
}

function noteDaemonInboundLinkAccepted(link: DaemonInboundLink): void {
  if (!daemonBridgeClient || activeClient !== daemonBridgeClient) return;
  const src = link.srcDeviceId;
  if (!src || isScopedPeer(src)) return;
  if (!readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) return;
  if (daemonBridgeClient.getPeerLinkGeneration(src) !== link.linkGeneration) return;
  const capabilities = sanitizeControllerCapabilities(link.capabilities);
  const name = resolveControllerName(src, link.controllerName) ?? src.slice(0, 8);
  const rememberedModernTopics = subscriptions.hasRememberedModernTopics(src);
  const knownModernController =
    topicSubscriptionControllers.has(src)
    || rememberedModernTopics
    || capabilities.some((capability) => MODERN_TOPIC_CONTROLLER_CAPABILITIES.has(capability));
  markControllerLinkActive(daemonBridgeClient, src, capabilities);
  noteControllerAccessAllowed(src);
  subscriptions.clearHistoryViews(src);
  if (knownModernController) {
    subscriptions.updateControllerMetadata(src, name, capabilities);
  } else {
    subscriptions.subscribe(src, [LEGACY_TOPIC], name, capabilities);
  }
  syncForwarding();
  wakePeerPushStages(src);
  if (!knownModernController) {
    flushMakerEventBatchesFor(src);
    drainOfflinePushQueueTo(src, [LEGACY_TOPIC]);
  }
  onOrdinaryPeerLinkAccepted?.(src);
}

function noteDaemonInboundLinkClosed(
  src: string,
  connectionEpoch: number,
  linkGeneration: number,
): void {
  if (!daemonBridgeClient || activeClient !== daemonBridgeClient) return;
  const deactivated = deactivateControllerState(src, connectionEpoch, linkGeneration);
  if (!deactivated) return;
  clearRemoteInvokeStateFor(src);
  offlinePushQueue.clear(src);
  subscriptions.forgetKnownController(src);
  syncForwarding();
}

function noteDaemonEdgeOffline(): void {
  if (!daemonBridgeClient || activeClient !== daemonBridgeClient) return;
  deactivateAllControllers('relay-disconnected', 'all');
}

function sameAccountCapabilities(embeddedLink = true): string[] {
  return ports.sameAccountCapabilities?.() ?? [
    ...(ports.captureMemberAccess ? [embeddedLink ? ORCA_MEMBER_WRITE_V1 : ORCA_MEMBER_DAEMON_ROUTE] : []),
    DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
    DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
    DEVICE_LINK_CAPABILITY_GITHUB_READ_V1,
    DEVICE_LINK_CAPABILITY_QUEUE_EDIT_LOCK_ID_V1,
    CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  ];
}

let daemonAdmissionSequence = 0;

function reserveDaemonRemoteInvokeAdmission(
  src: string,
  payload: InvokePayload | undefined,
): (() => void) | null {
  const fingerprint = JSON.stringify([payload && payload.channel, payload && payload.args]);
  const invokeBytes = encodedByteLength(fingerprint);
  const interactive = !!payload && isInteractiveInvoke(payload.channel, payload.args);
  const fileBlock = !!payload && isFilePeerStreamTransfer(payload);
  const controllerAdmission = remoteInvokeAdmissionState(src);
  const controllerAtLimit = (
    controllerAdmission.executions >= REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT
      + (interactive ? REMOTE_INVOKE_INTERACTIVE_EXTRA_PER_CONTROLLER : 0)
    || controllerAdmission.bytes + invokeBytes > REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_BYTES
      + (fileBlock ? REMOTE_INVOKE_FILE_BLOCK_EXTRA_PER_CONTROLLER_BYTES : 0)
  );
  const globalExecutions =
    (inFlightRemoteInvokeResults.size - inFlightCoalescedWaiterCount)
    + (remoteInvokeResultOutbox.size - remoteInvokeResultOutboxCoalescedWaiterCount);
  const globalAtLimit = (
    globalExecutions >= REMOTE_INVOKE_IN_FLIGHT_LIMIT
      + (interactive ? REMOTE_INVOKE_INTERACTIVE_EXTRA_GLOBAL : 0)
    || inFlightRemoteInvokeBytes + remoteInvokeResultOutboxBytes + invokeBytes
      > REMOTE_INVOKE_IN_FLIGHT_BYTES
  );
  if (controllerAtLimit || globalAtLimit) {
    log.debug('daemon remote invoke admission busy', {
      from: shortId(src), channel: payload && payload.channel, controllerAtLimit, globalAtLimit,
      executing: controllerAdmission.executions, globalExecuting: inFlightRemoteInvokeResults.size,
    });
    return null;
  }
  const key = src + '\u0000daemon-invoke:' + (++daemonAdmissionSequence);
  const entry: InFlightRemoteInvoke = {
    channel: payload && payload.channel,
    interactive,
    promise: Promise.resolve({ ok: false, error: { code: 'BACKPRESSURE', message: 'daemon admission placeholder' } }),
    bytes: invokeBytes,
    fingerprint,
    linkEpoch: remoteInvokeLinkEpoch.get(src) ?? 0,
  };
  inFlightRemoteInvokeResults.set(key, entry);
  inFlightRemoteInvokeBytes += invokeBytes;
  return () => {
    if (inFlightRemoteInvokeResults.get(key) !== entry) return;
    inFlightRemoteInvokeResults.delete(key);
    inFlightRemoteInvokeBytes -= invokeBytes;
  };
}

async function dispatchDaemonBusinessInvoke(src: string, channel: string, args: unknown[]): Promise<unknown> {
  if (channel === REMOTE_DESKTOP_CHANNEL || !REMOTE_INVOKE_ALLOWLIST.has(channel)) {
    throw new Error(`REMOTE_INVOKE_CHANNEL_FORBIDDEN: ${channel}`);
  }
  if (channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL) projectDaemonWorkerCatalog(args[0]);
  if (channel === DL_REMOTE_TERMINAL_CHANNEL) {
    throw new Error('[REMOTE_TERMINAL_UNAVAILABLE] remote terminal is not available in remote daemon mode');
  }
  if (channel === MCP_APPS_INVOKE) {
    const operation = args[1];
    if (isMcpAppPackageInvoke(channel, args) || (operation && typeof operation === 'object' &&
        'viewPackage' in operation && operation.viewPackage === 1))
      throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
    if (isMcpAppFileInvoke(channel, args)) throw new Error('MCP_APP_FILES_LOCAL_ONLY');
    if (operation && typeof operation === 'object' && 'files' in operation) {
      const { files: _files, ...rest } = operation as Record<string, unknown>;
      args = [args[0], rest, ...args.slice(2)];
    }
  }
  const templatePeer = templatePeerAtIngress(channel, src);
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const ownerIsCurrent = () => broadcastTap.isDataOwnerBroadcastScopeCurrent(owner);
  const payload = { channel, args };
  const releaseAdmission = reserveDaemonRemoteInvokeAdmission(src, payload);
  if (!releaseAdmission) {
    throw new DeviceLinkError('BACKPRESSURE', 'remote invoke execution queue is full');
  }
  const releaseBusyLease = shouldAcquireRemoteInvokeBusyLease(src, payload)
    ? acquireRemoteInvokeBusyLease()
    : () => undefined;
  try {
    const isMemberWrite = isOrcaMemberWrite(channel);
    const isMember = isMemberWrite || channel === 'maker:worker:project-context';
    let result = isMember ? currentRemoteInvokeAdmissionFailure(src) : null;
    let checkMemberReply: (() => void) | undefined;
    if (isSubscriptionChannel(channel)) {
      const linkIsCurrent = captureInboundController(src);
      const subscription = await dispatchSubscriptionInvoke(src, payload, () =>
        ownerIsCurrent() && linkIsCurrent() && !!activeClient && canUsePeerDataPath(activeClient, src));
      if (!subscription || !linkIsCurrent()) {
        throw new DeviceLinkError('NOT_CONNECTED', DEVICE_LINK_SUBSCRIPTION_ROUTE_MISSING);
      }
      result = subscription;
    } else if (!result && isMember) {
      const link = captureInboundController(src);
      const access = ports.captureMemberAccess?.(src, isMemberWrite);
      let prepareMemberReply: (() => Promise<() => void>) | undefined;
      const check = () => {
        if (!isSameAccountController(src) || !link() || !ownerIsCurrent() || !access)
          throw new Error('[PERMISSION_DENIED] Member bridge authority changed');
        access();
      };
      check();
      if (isMemberWrite && !access?.fence) throw new Error('[PRECONDITION_FAILED] Member database unavailable');
      result = await runDeviceLinkInvokeContext(
        {
          controllerDeviceId: src,
          channel,
          assertOrcaMemberAccess: check,
          ...(isMemberWrite ? {} : { prepareMemberReply: prepare => { prepareMemberReply = prepare; } }),
        },
        () => (isMemberWrite ? memberWriter.run(access!.fence!, () => runInvoke(src, payload)) : runInvoke(src, payload)),
      );
      if (result.ok) {
        check();
        const checkProject = prepareMemberReply ? await prepareMemberReply() : undefined;
        checkProject?.();
        checkMemberReply = () => {
          check();
          checkProject?.();
        };
      }
    } else {
      result ??= await (templatePeer ? templatePeer.run(() => runInvoke(src, payload)) : runInvoke(src, payload));
      if (templatePeer && !templatePeer.current()) throw new DeviceLinkError('ACCESS_REVOKED', 'Controller link changed');
    }
    if (!ownerIsCurrent()) {
      throw new Error('[NOT_FOUND] Session does not exist');
    }
    if (result.ok) checkMemberReply?.();
    const admission = result.ok ? currentRemoteInvokeAdmissionFailure(src) : null;
    const reply = sanitizeMessageInvokeResult(normalizeInvokeResultForWire(admission ?? result), channel, isSharedTaskPeer(src));
    if (!reply.ok) {
      const { code, message } = reply.error;
      const wireMessage = message.startsWith('[') ? message : `[${code}] ${message}`;
      throw code === 'IPC_ERROR' ? new Error(wireMessage) : new DeviceLinkError(code, wireMessage);
    }
    return channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL ? projectDaemonWorkerCatalog(args[0], reply.result) : reply.result;
  } finally {
    releaseAdmission();
    releaseBusyLease();
  }
}

const COMPANION_LINK_NOT_OPEN_RESULT: InvokeResultPayload = {
  ok: false,
  error: { code: 'LINK_NOT_OPEN', message: COMPANION_LINK_NOT_OPEN_MESSAGE },
};

const COMPANION_ACCESS_REVOKED_RESULT: InvokeResultPayload = {
  ok: false,
  error: { code: 'ACCESS_REVOKED', message: 'Companion controller changed' },
};

const MEMBER_LINK_NOT_OPEN_RESULT: InvokeResultPayload = {
  ok: false,
  error: { code: 'LINK_NOT_OPEN', message: MEMBER_LINK_NOT_OPEN_MESSAGE },
};

const MEMBER_ACCESS_REVOKED_RESULT: InvokeResultPayload = {
  ok: false,
  error: { code: 'ACCESS_REVOKED', message: 'Member reply is no longer authorized' },
};

const PROVIDER_SHARE_ACCESS_FAILURE: InvokeResultPayload = {
  ok: false,
  error: { code: 'ACCESS_REVOKED', message: 'provider share is not available' },
};

function providerShareInvokeAccessFailure(src: string): InvokeResultPayload {
  const denial = providerShareAccess?.denial?.(src);
  if (denial === 'snapshot-not-loaded' || denial === 'member-cleanup-pending') {
    return { ok: false, error: {
      code: 'IPC_ERROR', message: sharedTaskRecoveryError('owner', 'authorization').message,
    } };
  }
  return PROVIDER_SHARE_ACCESS_FAILURE;
}
const PROVIDER_SHARE_CHANNELS: ReadonlySet<string> = new Set([
  PROVIDER_SHARE_INSIGHTS_CHANNEL,
  PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
  REMOTE_AGENT_CHANNEL,
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:list-available-agents',
  'maker:agent:status',
  PLUGIN_ENGINES_INVOKE.LIST,
  PLUGIN_ENGINES_INVOKE.REFRESH,
]);
const PROVIDER_SHARE_AGENT_ARG_CHANNELS: ReadonlySet<string> = new Set(['maker:get-capabilities', 'maker:agent:status']);
const PROVIDER_SHARE_AGENT_KINDS: ReadonlySet<string> = new Set(['claude-code', 'codex', 'pi']);

const SHARED_PROVIDER_CATALOG_CACHE_TTL_MS = 5_000;

interface SharedProviderCatalogFlight {
  readonly ownerKey: string;
  readonly ownerScope: broadcastTap.DataOwnerBroadcastScope;
  readonly accessRevision: number | undefined;
  readonly generation: number;
  readonly promise: Promise<InvokeResultPayload>;
}

interface SharedProviderCatalogCacheEntry {
  readonly ownerKey: string;
  readonly ownerScope: broadcastTap.DataOwnerBroadcastScope;
  readonly accessRevision: number | undefined;
  readonly generation: number;
  readonly cachedAtWallMs: number;
  readonly cachedAtMonoMs: number;
  readonly result: unknown;
}

let sharedProviderCatalogGeneration = 0;
let sharedProviderCatalogInFlight: SharedProviderCatalogFlight | null = null;
let sharedProviderCatalogCache: SharedProviderCatalogCacheEntry | null = null;

function sharedProviderCatalogOwnerKey(scope: broadcastTap.DataOwnerBroadcastScope): string {
  const stamp = scope.ownerStamp;
  return `${scope.ownerScopeKey ?? ''}\u0000${stamp?.dataOwnerId ?? ''}\u0000${stamp?.ownerGeneration ?? ''}`;
}

function invalidateSharedProviderCatalogCache(): void {
  sharedProviderCatalogGeneration += 1;
  sharedProviderCatalogCache = null;
  sharedProviderCatalogInFlight = null;
}

function isSharedProviderCatalogCacheValid(
  entry: SharedProviderCatalogCacheEntry,
  ownerKey: string,
  accessRevision: number | undefined,
  nowWallMs: number,
  nowMonoMs: number,
): boolean {
  return entry.generation === sharedProviderCatalogGeneration
    && entry.ownerKey === ownerKey
    && entry.accessRevision === accessRevision
    && broadcastTap.isDataOwnerBroadcastScopeCurrent(entry.ownerScope)
    && nowWallMs >= entry.cachedAtWallMs
    && nowWallMs - entry.cachedAtWallMs < SHARED_PROVIDER_CATALOG_CACHE_TTL_MS
    && nowMonoMs >= entry.cachedAtMonoMs
    && nowMonoMs - entry.cachedAtMonoMs < SHARED_PROVIDER_CATALOG_CACHE_TTL_MS;
}

function hasSharedProviderCatalogObserver(): boolean {
  return broadcastTap.hasBroadcastTapListener?.() === true;
}

function sharedProviderCatalogCallerFailure(
  src: string,
  ownerScope?: broadcastTap.DataOwnerBroadcastScope,
): Extract<InvokeResultPayload, { ok: false }> | null {
  if (!readDeviceLinkSettings().remoteControlEnabled) {
    return { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } };
  }
  if (isControllerRevoked(src)) {
    log.warn(`blocked invoke from revoked controller ${shortId(src)}: maker:provider:list`);
    return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } };
  }
  if (!providerShareGuestAccess(src)) {
    return providerShareInvokeAccessFailure(src) as Extract<InvokeResultPayload, { ok: false }>;
  }
  if (ownerScope && !broadcastTap.isDataOwnerBroadcastScopeCurrent(ownerScope)) {
    return { ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' } };
  }
  return null;
}

async function readSharedProviderCatalogSnapshot(src: string): Promise<InvokeResultPayload> {
  const initialFailure = sharedProviderCatalogCallerFailure(src);
  if (initialFailure) return initialFailure;

  const ownerScope = broadcastTap.captureDataOwnerBroadcastScope();
  if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(ownerScope)) {
    return { ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' } };
  }
  const ownerKey = sharedProviderCatalogOwnerKey(ownerScope);
  const accessRevision = providerShareAccess?.revision?.();
  const nowWallMs = Date.now();
  const nowMonoMs = performance.now();

  if (sharedProviderCatalogCache) {
    if (
      hasSharedProviderCatalogObserver()
      && isSharedProviderCatalogCacheValid(sharedProviderCatalogCache, ownerKey, accessRevision, nowWallMs, nowMonoMs)
    ) {
      return { ok: true, result: sharedProviderCatalogCache.result };
    }
    sharedProviderCatalogCache = null;
  }

  const existing = sharedProviderCatalogInFlight;
  if (
    existing
    && existing.generation === sharedProviderCatalogGeneration
    && existing.ownerKey === ownerKey
    && existing.accessRevision === accessRevision
    && broadcastTap.isDataOwnerBroadcastScopeCurrent(existing.ownerScope)
  ) {
    const joined = await existing.promise;
    const afterJoinFailure = sharedProviderCatalogCallerFailure(src, ownerScope);
    if (afterJoinFailure) return afterJoinFailure;
    return joined;
  }

  const generation = sharedProviderCatalogGeneration;
  const canObserveInvalidationsAtStart = hasSharedProviderCatalogObserver();
  const flightPromise = (async (): Promise<InvokeResultPayload> => {
    if (hasLocalChannel?.('maker:provider:list') === false) {
      return channelNotAllowed('maker:provider:list');
    }
    try {
      const raw = await withRemoteDbAdmission('maker:provider:list', () => runDeviceLinkInvokeContext(
        {
          controllerDeviceId: src,
          channel: 'maker:provider:list',
          controllerPlatform: getControllerPlatform(src),
          controllerName: resolveControllerName(src, undefined),
        },
        () => dispatchLocalInvoke('maker:provider:list', []),
      ));
      if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(ownerScope)) {
        return { ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' } };
      }
      const projected = projectInvokeResultForTunnel(
        'maker:provider:list',
        raw,
        false,
        [],
        false,
        true,
      );
      if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(ownerScope)) {
        return { ok: false, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Session does not exist' } };
      }
      return { ok: true, result: projected };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isDbWorkerOverloadedError(message)) {
        return { ok: false, error: { code: 'BACKPRESSURE', message } };
      }
      return { ok: false, error: { code: 'IPC_ERROR', message } };
    }
  })();

  const flight: SharedProviderCatalogFlight = {
    ownerKey,
    ownerScope,
    accessRevision,
    generation,
    promise: flightPromise,
  };
  sharedProviderCatalogInFlight = flight;

  let result: InvokeResultPayload;
  try {
    result = await flightPromise;
  } finally {
    if (sharedProviderCatalogInFlight === flight) {
      sharedProviderCatalogInFlight = null;
    }
  }

  if (
    result.ok
    && canObserveInvalidationsAtStart
    && hasSharedProviderCatalogObserver()
    && generation === sharedProviderCatalogGeneration
    && providerShareAccess?.revision?.() === accessRevision
    && broadcastTap.isDataOwnerBroadcastScopeCurrent(ownerScope)
    && sharedProviderCatalogOwnerKey(broadcastTap.captureDataOwnerBroadcastScope()) === ownerKey
  ) {
    sharedProviderCatalogCache = {
      ownerKey,
      ownerScope,
      accessRevision,
      generation,
      cachedAtWallMs: Date.now(),
      cachedAtMonoMs: performance.now(),
      result: result.result,
    };
  }

  const afterFlightFailure = sharedProviderCatalogCallerFailure(src, ownerScope);
  if (afterFlightFailure) return afterFlightFailure;
  return result;
}

async function sharedProviderView(
  src: string, providerId: string,
): Promise<SharedProviderView | null | Extract<InvokeResultPayload, { ok: false }>> {
  const listed = await readSharedProviderCatalogSnapshot(src);
  if (!listed.ok) return listed;
  const projected = projectProviderListForShare(listed.result, providerId, null, null, src) as { providers?: Array<Record<string, unknown>> };
  const provider = projected.providers?.[0];
  if (!provider) return null;
  const agents = Array.isArray(provider.agents) ? provider.agents.filter((agent): agent is string => typeof agent === 'string') : [];
  const models: Record<string, string[]> = {};
  if (provider.models && typeof provider.models === 'object') {
    for (const [agent, entries] of Object.entries(provider.models as Record<string, unknown>)) {
      models[agent] = Array.isArray(entries)
        ? entries.flatMap((entry) => (entry && typeof (entry as { id?: unknown }).id === 'string' ? [(entry as { id: string }).id] : []))
        : [];
    }
  }
  const policy = provider.subscriptionFastPolicy as { allowFast?: boolean; groupAllowsFast?: boolean } | undefined;
  return { agents, models, fastAllowed: policy?.allowFast !== false && policy?.groupAllowsFast !== false };
}

async function projectProviderShareRead(
  src: string, channel: string, args: unknown[], result: unknown, providerId: string,
): Promise<{ ok: true; value: unknown } | Extract<InvokeResultPayload, { ok: false }>> {
  if (channel === PLUGIN_ENGINES_INVOKE.REFRESH) {
    return { ok: true, value: undefined };
  }
  if (channel === PLUGIN_ENGINES_INVOKE.LIST) {
    if (!pluginEngineKeyFromProviderId(providerId)) return { ok: true, value: [] };
    const engines = parseOfferedPluginEngines(result)
      .filter((engine) => engine.providerId === providerId && engine.remoteUse?.shareSupported === true)
      .map(({ reportsUsage: _reportsUsage, ...engine }) => {
        const models = (providerShareAccess?.modelAllowed
          ? engine.models.filter((model) => providerShareAccess!.modelAllowed!(src, providerId, model.id))
          : engine.models).map(({ speeds: _speeds, ...model }) => model);
        const defaultModelAllowed = providerShareAccess?.modelAllowed
          ? providerShareAccess.modelAllowed(src, providerId, PLUGIN_ENGINE_DEFAULT_MODEL)
          : true;
        return {
          ...engine,
          models,
          ...(defaultModelAllowed ? {} : { defaultModelAllowed: false }),
        };
      });
    return { ok: true, value: engines };
  }
  if (channel === 'maker:provider:list') {
    const request = args[0];
    const wantsStatus = request && typeof request === 'object' && !Array.isArray(request)
      && (request as Record<string, unknown>)[PROVIDER_SHARE_GROUP_STATUS_REQUEST] === true;
    const providers = result && typeof result === 'object' ? (result as { providers?: unknown }).providers : null;
    const offered = Array.isArray(providers) && providers.some((p) => p?.id === providerId && p.remoteInvocationEnabled === true);
    const states = wantsStatus && offered && !isAgentNetPoolGuest(src)
      ? await remoteAgentHandler?.sharedGroupStatus?.(providerId, src).catch(() => null) ?? null
      : null;
    return { ok: true, value: projectProviderListForShare(result, providerId, providerShareGuestRunning(src), states, src) };
  }
  const view = await sharedProviderView(src, providerId);
  if (view && 'ok' in view) return view;
  if (channel === 'maker:agent:status') {
    const status = result && typeof result === 'object' ? result as { binaryReady?: unknown } : {};
    const continuity = readProviderMetadataContinuity(result);
    return { ok: true, value: {
      binaryReady: view?.agents.includes(String(args[0])) === true && status.binaryReady === true,
      ...(continuity ? { providerContinuity: continuity } : {}),
    } };
  }
  if (channel === 'maker:list-available-agents') {
    return { ok: true, value: Array.isArray(result) && view ? result.filter((agent) => view.agents.includes(String(agent))) : [] };
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { ok: true, value: result };
  const offered = new Set(view?.models[String(args[0])] ?? []);
  const capabilities = result as { availableModels?: unknown };
  return {
    ok: true,
    value: {
      ...capabilities,
      ...(view?.fastAllowed === false ? { hasFastMode: false } : {}),
      availableModels: Array.isArray(capabilities.availableModels)
        ? capabilities.availableModels.filter((model) => {
          const id = model && typeof (model as { id?: unknown }).id === 'string' ? (model as { id: string }).id : '';
          return id !== '' && offered.has(id);
        }).map(model => view?.fastAllowed === false
          ? { ...(model as object), supportsFastMode: false, supportsUltrafastMode: false } : model)
        : [],
    },
  };
}

function providerShareGuestRunning(src: string): number | null {
  const caller = parseProviderSharePeer(src);
  const controllers = remoteAgentHandler?.turnRunningControllers?.();
  if (caller?.role !== 'guest' || !controllers) return null;
  let count = 0;
  for (const controller of controllers) {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role === 'guest' && peer.shareId === caller.shareId && peer.memberId === caller.memberId) count++;
  }
  return count;
}

function projectProviderListForShare(
  result: unknown, providerId: string, guestRunning: number | null = null, groupStatus: ProviderShareGroupState[] | null = null,
  controller?: string,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const value = result as { providers?: unknown; modelVisibilityOverrides?: unknown; providerOrder?: unknown };
  const providers = Array.isArray(value.providers)
    ? (value.providers as Array<Record<string, unknown>>).filter((provider) => provider?.id === providerId && provider.remoteInvocationEnabled === true)
    : [];
  const explicitSelection = Boolean(controller && providerShareAccess?.hasExplicitModelSelection?.(controller, providerId));
  const overrides: Record<string, boolean> = {};
  const filterModels = (models: unknown, agent: string): unknown[] => {
    if (!Array.isArray(models)) return [];
    return models.filter((model) => {
      if (!model || typeof model !== 'object' || Array.isArray(model)) return false;
      const entry = model as { id?: unknown; disabled?: unknown; availability?: unknown; defaultEnabled?: unknown };
      if (typeof entry.id !== 'string' || !entry.id) return false;
      if (entry.disabled === true || entry.availability === 'requires_payment') return false;
      if (controller && providerShareAccess?.modelAllowed && !providerShareAccess.modelAllowed(controller, providerId, entry.id)) {
        return false;
      }
      if (!explicitSelection && entry.defaultEnabled === false) return false;
      if (explicitSelection && entry.defaultEnabled === false) {
        overrides[`${agent}:${providerId}:${entry.id}`] = true;
      }
      return true;
    });
  };
  const rest = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'dataOwnerId' && key !== 'ownerGeneration'));
  const groupSize = providerGroupRemoteHandler?.sharedGroupSize(providerId) ?? null;
  return {
    ...rest,
    providers: providers.map((provider) => {
      const scrubbed: Record<string, unknown> = { ...scrubSharedProvider(provider) };
      if (controller && isAgentNetPoolGuest(controller)) scrubbed.subscriptionFastPolicy = { allowFast: false, groupAllowsFast: false };
      if (scrubbed.models && typeof scrubbed.models === 'object') {
        scrubbed.models = Object.fromEntries(Object.entries(scrubbed.models as Record<string, unknown>).map(([agent, models]) => [
          agent, filterModels(models, agent),
        ]));
      }
      const mediaAgent = Array.isArray(provider.agents) && typeof provider.agents[0] === 'string'
        ? provider.agents[0] : 'claude-code';
      for (const field of ['imageModels', 'videoModels', 'audioModels', 'embeddingModels', 'evaluationModels']) {
        if (Array.isArray(scrubbed[field])) scrubbed[field] = filterModels(scrubbed[field], mediaAgent);
      }
      delete scrubbed[PROVIDER_SHARE_GROUP_SIZE_FIELD];
      delete scrubbed[PROVIDER_SHARE_GROUP_STATUS_FIELD];
      if (groupSize !== null) scrubbed[PROVIDER_SHARE_GROUP_SIZE_FIELD] = groupSize;
      const safeStatus = readProviderShareGroupStatus({ groupSize, groupStatus });
      if (safeStatus !== null) scrubbed[PROVIDER_SHARE_GROUP_STATUS_FIELD] = safeStatus;
      delete scrubbed[PROVIDER_SHARE_GUEST_RUNNING_FIELD];
      if (guestRunning !== null) scrubbed[PROVIDER_SHARE_GUEST_RUNNING_FIELD] = guestRunning;
      return scrubbed;
    }),
    modelVisibilityOverrides: overrides,
    providerOrder: providers.map((provider) => provider.id),
  };
}

async function runProviderShareInvoke(
  src: string, payload: InvokePayload | undefined, timing: RemoteInvokeTiming,
): Promise<InvokeResultPayload> {
  const access = providerShareGuestAccess(src);
  if (!access) {
    logProviderShareDenial(src, `invoke ${typeof payload?.channel === 'string' ? payload.channel : '?'}`);
    return providerShareInvokeAccessFailure(src);
  }
  if (!payload || typeof payload.channel !== 'string') return PROVIDER_SHARE_ACCESS_FAILURE;
  if (isAgentNetPoolGuest(src) && payload.channel !== REMOTE_AGENT_CHANNEL && payload.channel !== 'maker:provider:list'
    && payload.channel !== 'maker:list-available-agents' && !PROVIDER_SHARE_AGENT_ARG_CHANNELS.has(payload.channel)) {
    return PROVIDER_SHARE_ACCESS_FAILURE;
  }
  if (delegatedProviderShareGuestAccess?.(src) && payload.channel !== REMOTE_AGENT_CHANNEL) return PROVIDER_SHARE_ACCESS_FAILURE;
  if (!PROVIDER_SHARE_CHANNELS.has(payload.channel)) {
    log.warn(`blocked provider-share channel from ${shortId(src)}: ${payload.channel}`);
    return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed for shared providers` } };
  }
  markDeviceLinkInvokeOperation(payload.channel);
  const args = Array.isArray(payload.args) ? payload.args : [];
  if (payload.channel === PROVIDER_SHARE_INSIGHTS_CHANNEL) {
    if (!providerShareAccess?.insights) return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Provider share insights are not supported' } };
    try {
      if (args.length !== 1) throw new Error('[INVALID_PARAMS] Expected one insights request');
      const result = await providerShareAccess.insights(src, args[0]);
      if (!providerShareGuestAccess(src)) return providerShareInvokeAccessFailure(src);
      return { ok: true, result };
    } catch {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Provider share insights are unavailable or access changed' } };
    }
  }
  if (payload.channel === PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL) {
    if (!providerShareAccess?.agentNetLink || !providerShareAccess.catalogGuestAccess?.(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Moving this share to Agent-Net is not supported' } };
    }
    try {
      if (args.length !== 1) throw new Error('[INVALID_PARAMS] Expected one link request');
      const result = await providerShareAccess.agentNetLink(src, args[0]);
      if (!providerShareGuestAccess(src)) return providerShareInvokeAccessFailure(src);
      return { ok: true, result };
    } catch (error) {
      log.warn(`provider-share Agent-Net link from ${shortId(src)} failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ok: true, result: { unavailable: 'link-failed' } };
    }
  }
  if (PROVIDER_SHARE_AGENT_ARG_CHANNELS.has(payload.channel) && !PROVIDER_SHARE_AGENT_KINDS.has(String(args[0]))) {
    return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] unknown agent' } };
  }
  if (payload.channel === PLUGIN_ENGINES_INVOKE.REFRESH) {
    if (pluginEngineKeyFromProviderId(access.providerId)) {
      providerShareAccess?.refreshPluginEngine?.(access.providerId);
    }
    if (!providerShareGuestAccess(src)) return providerShareInvokeAccessFailure(src);
    return { ok: true, result: undefined };
  }
  if (payload.channel === PLUGIN_ENGINES_INVOKE.LIST && !pluginEngineKeyFromProviderId(access.providerId)) {
    return { ok: true, result: [] };
  }
  const result = await runAuthorizedInvoke(src, payload, timing);
  if (!providerShareGuestAccess(src)) return providerShareInvokeAccessFailure(src);
  if (payload.channel === REMOTE_AGENT_CHANNEL || !result.ok) return result;
  const projected = await projectProviderShareRead(src, payload.channel, args, result.result, access.providerId);
  if (!providerShareGuestAccess(src)) return providerShareInvokeAccessFailure(src);
  return projected.ok ? { ...result, result: projected.value } : projected;
}

function hasProviderShares(): boolean {
  return providerShareAccess?.hasShares() ?? false;
}

function providerShareActiveControllers(): string[] {
  return (remoteAgentHandler?.activeControllers?.() ?? []).filter((controller) => isProviderSharePeer(controller));
}

async function revokeProviderShareControllers(
  match: (controller: string) => boolean,
  purge: boolean,
  requireComplete = false,
  preservePendingOpen = false,
): Promise<void> {
  invalidateSharedProviderCatalogCache();
  const guarded = (controller: string) => isProviderSharePeer(controller) && match(controller);
  const client = activeClient;
  const ids = new Set([
    ...acceptedLinkControllers.keys(),
    ...controllerConnectionEpochByDevice.keys(),
    ...pendingSharedTaskOpens.keys(),
  ]);
  for (const id of ids) {
    if (!guarded(id)) continue;
    const pendingReapproval = preservePendingOpen && pendingSharedTaskOpens.has(id);
    purgeRevokedController(id, pendingReapproval);
    clearRemoteInvokeStateFor(id);
    if (pendingReapproval) continue;
    try {
      client?.closeLink(id, 'revoked', 'inbound');
    } catch (error) {
      log.warn(`closeLink failed while revoking provider share guest ${shortId(id)}: ${String(error)}`);
    }
  }
  const handler = remoteAgentHandler;
  if (purge && requireComplete && !handler?.purgeControllers) throw new Error('Provider share cleanup is unavailable');
  await (purge ? handler?.purgeControllers?.(guarded, requireComplete) : handler?.abortControllers?.(guarded));
}

async function abortProviderShareSessions(sessions: ReadonlyMap<string, ReadonlySet<string>>): Promise<void> {
  const guests = new Map([...sessions].filter(([controller]) => isProviderSharePeer(controller)));
  if (guests.size) await remoteAgentHandler?.abortSessions?.(guests);
}

async function abortProviderShareReshareRuns(
  match: (controller: string) => boolean,
  reshareKey: string,
): Promise<void> {
  await remoteAgentHandler?.abortReshare?.((controller) => isProviderSharePeer(controller) && match(controller), reshareKey);
}

async function runAuthorizedInvoke(
  src: string, payload: InvokePayload | undefined, timing: RemoteInvokeTiming,
): Promise<InvokeResultPayload> {
  if (payload && isOrcaMemberWrite(payload.channel) && (!ports.captureMemberAccess || !getDeviceLinkInvokeContext()?.assertOrcaMemberAccess))
    return { ok: false, error: { code: 'IPC_ERROR', message: '[UNSUPPORTED_CAPABILITY] Team member write admission is unavailable' } };
  return withRemoteDbAdmission(payload?.channel, () => executeRemoteInvoke(src, payload, timing));
}

function channelNotAllowed(channel: string): InvokeResultPayload {
  return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` } };
}

async function executeRemoteInvoke(src: string, payload: InvokePayload | undefined, timing: RemoteInvokeTiming): Promise<InvokeResultPayload> {
  if (!payload || typeof payload.channel !== 'string') {
    return { ok: false, error: { code: 'INTERNAL', message: 'malformed invoke payload' } };
  }
  if (isDeviceSharePeer(src)) return channelNotAllowed(payload.channel);
  const ordinaryPeer = !isScopedPeer(src);
  if (!isSharedTaskPeer(src) && !readDeviceLinkSettings().remoteControlEnabled) {
    if (ordinaryPeer) syncRemoteControlAccessGeneration();
    return { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } };
  }
  if (isControllerRevoked(src)) {
    if (ordinaryPeer) noteControllerAccessDenied(src);
    log.warn(`blocked invoke from revoked controller ${shortId(src)}: ${payload.channel}`);
    return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } };
  }
  if (ordinaryPeer) noteControllerAccessAllowed(src);
  const cloudPrivate = cloudPrivateInvokeHandlers.get(payload.channel);
  if (cloudPrivate) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    markDeviceLinkInvokeOperation(payload.channel);
    try {
      return {
        ok: true,
        result: await timing.measure('handler', () => runDeviceLinkInvokeContext(
          { controllerDeviceId: src, channel: payload.channel },
          () => cloudPrivate.handle(src, payload.args?.[0]),
        )),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: { code: 'IPC_ERROR', message: /^\[[A-Z_]+\]/.test(message) ? message : '[INTERNAL] cloud request failed' } };
    }
  }
  if (!REMOTE_INVOKE_ALLOWLIST.has(payload.channel)) {
    log.warn(`blocked non-allowlisted channel from ${shortId(src)}: ${payload.channel}`);
    return channelNotAllowed(payload.channel);
  }
  markDeviceLinkInvokeOperation(payload.channel);

  if (payload.channel === FILE_PEER_CHANNEL) {
    try { return { ok: true, result: await requestFilePeer(src, payload.args?.[0], (channel, args) => runInvoke(src, { channel, args })) }; }
    catch { return { ok: false, error: { code: 'IPC_ERROR', message: 'FILE_PEER_UNAVAILABLE' } }; }
  }
  if (payload.channel === TASK_MIGRATION_CHANNEL) {
    try {
      if (isSharedTaskPeer(src)) throw new Error('MIGRATION_ACCESS_REVOKED');
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => requestTaskMigration(payload.args?.[0]),
      );
      return { ok: true, result };
    } catch (error) {
      const code = /\bMIGRATION_[A-Z_]+\b/.exec(error instanceof Error ? error.message : '')?.[0] ?? 'MIGRATION_FAILED';
      return { ok: false, error: { code: 'IPC_ERROR', message: code } };
    }
  }
  if (payload.channel === ORCA_REMOTE_WORKER_WORKTREE_CHANNEL) {
    if (!isSameAccountController(src)) return channelNotAllowed(payload.channel);
    if (!ports.supportsOwnedWorkerWorktree) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[UNSUPPORTED_CAPABILITY] Worker worktrees are unavailable on this execution host' } };
    }
  }
  if (payload.channel === SESSION_DELETE_STATUS_CHANNEL) {
    if (!isSameAccountController(src)) return channelNotAllowed(payload.channel);
    if (parseSessionDeletionStatusRequest(payload.args) === undefined) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] A task ID is required' } };
    }
  }
  if (payload.channel === TASK_ACTIVITY_SNAPSHOT && !isSameAccountController(src)) {
    return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'An account-owned link is required' } };
  }
  if (payload.channel === SETUP_SNAPSHOT_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const handler = setupSnapshotRemoteHandler;
    if (!handler) return { ok: false, error: { code: 'IPC_ERROR', message: '[SETUP_SOURCE_UNAVAILABLE] not ready yet' } };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => handler.handle(payload.args?.[0])),
      );
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /\bSETUP_SNAPSHOT_[A-Z_]+\b/.exec(message)?.[0] ?? 'SETUP_SOURCE_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] setup snapshot unavailable` } };
    }
  }
  if (payload.channel === SETUP_TRANSFER_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const handler = setupTransferRemoteHandler;
    if (!handler) return { ok: false, error: { code: 'IPC_ERROR', message: '[SETUP_SOURCE_UNAVAILABLE] not ready yet' } };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => handler.handle(payload.args?.[0], src)),
      );
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /\b(?:SETUP|SKILL)_[A-Z0-9_]+\b/.exec(message)?.[0] ?? 'SETUP_SOURCE_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] setup transfer unavailable` } };
    }
  }
  if (payload.channel === AGENT_NET_SWITCH_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const handler = agentNetSwitchRemoteHandler;
    if (!handler) return { ok: false, error: { code: 'IPC_ERROR', message: '[AGENT_NET_SWITCH_UNAVAILABLE] not ready yet' } };
    try {
      const name = resolveControllerName(src, undefined) ?? src.slice(0, 8);
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => handler.handle(payload.args?.[0], src, name)),
      );
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /\bAGENT_NET_SWITCH_[A-Z_]+\b/.exec(message)?.[0] ?? 'AGENT_NET_SWITCH_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] agent-net switch failed` } };
    }
  }
  if (payload.channel === SSH_ACCESS_CHANNEL) {
    if (!isSameAccountController(src) || isMobilePlatform(getControllerPlatform(src))) return channelNotAllowed(payload.channel);
    const target = sshAccessTarget?.() ?? null;
    if (!target) return { ok: false, error: { code: 'IPC_ERROR', message: '[SSH_ACCESS_UNAVAILABLE] ssh access is not available on this computer' } };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => target.handleRemote(src, payload.args?.[0])),
      );
      return { ok: true, result };
    } catch (error) {
      const code = sshAccessErrorCode(error instanceof Error ? error.message : '') ?? 'SSH_ACCESS_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] ssh access request failed` } };
    }
  }
  if (payload.channel === SSH_TUNNEL_CHANNEL) {
    if (!isSameAccountController(src) || isMobilePlatform(getControllerPlatform(src))) return channelNotAllowed(payload.channel);
    const tunnels = sshTunnel?.() ?? null;
    if (!tunnels) return { ok: false, error: { code: 'IPC_ERROR', message: '[SSH_TUNNEL_UNAVAILABLE] ssh tunnel is not available on this computer' } };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => tunnels.handle(src, payload.args?.[0]),
      );
      return { ok: true, result };
    } catch (error) {
      const code = sshTunnelErrorCode(error instanceof Error ? error.message : '') ?? 'SSH_TUNNEL_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] ssh tunnel request failed` } };
    }
  }
  if (payload.channel === WEB_TUNNEL_CHANNEL) {
    if (!isSameAccountController(src) || isMobilePlatform(getControllerPlatform(src))) return channelNotAllowed(payload.channel);
    const tunnels = webTunnel?.() ?? null;
    if (!tunnels) return { ok: false, error: { code: 'IPC_ERROR', message: '[WEB_TUNNEL_UNAVAILABLE] web pages cannot be opened from this computer' } };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => tunnels.handle(src, payload.args?.[0]),
      );
      return { ok: true, result };
    } catch (error) {
      const code = webTunnelErrorCode(error instanceof Error ? error.message : '') ?? 'WEB_TUNNEL_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] web tunnel request failed` } };
    }
  }
  if (payload.channel === PEER_APP_UPDATE_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const handler = peerAppUpdateRemoteHandler;
    if (!handler) return { ok: false, error: { code: 'IPC_ERROR', message: '[PEER_APP_UPDATE_UNAVAILABLE] not ready yet' } };
    try {
      const name = resolveControllerName(src, undefined) ?? src.slice(0, 8);
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => handler.handle(payload.args?.[0], src, name)),
      );
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const code = /\bPEER_APP_UPDATE_[A-Z_]+\b/.exec(message)?.[0] ?? 'PEER_APP_UPDATE_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] peer app update failed` } };
    }
  }
  if (payload.channel === DEVICE_REMOTE_SETTINGS_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const handler = deviceRemoteSettingsRemoteHandler;
    if (!handler) return { ok: false, error: { code: 'IPC_ERROR', message: '[CLOUD_SETTINGS_UNSUPPORTED] remote settings not ready yet' } };
    const assertAccessCurrent = () => {
      if (!readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) {
        throw new Error('[CLOUD_SETTINGS_SCOPE_CHANGED] remote control access revoked');
      }
    };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => handler.handle(payload.args?.[0], src, assertAccessCurrent)),
      );
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: /^\[[A-Z_]+\]/.test(message) ? message : '[CLOUD_SETTINGS_UNAVAILABLE] remote settings request failed',
        },
      };
    }
  }
  if (payload.channel === WOL_WAKE_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const rawRequest = payload.args?.[0];
    const controllerPlatform = getControllerPlatform(src) ?? null;
    const isMobileController = isMobilePlatform(controllerPlatform);
    if (
      isMobileController
      && rawRequest
      && typeof rawRequest === 'object'
      && (rawRequest as { op?: unknown }).op === 'profile'
    ) {
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[WOL_PROFILE_FORBIDDEN] Raw Wake-on-LAN network profiles are restricted to trusted desktop/host proxies',
        },
      };
    }
    const handler = wolRemoteHandler;
    if (!handler) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[WOL_UNAVAILABLE] wake-on-lan handler not ready yet' } };
    }
    const assertAccessCurrent = () => {
      if (!readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) {
        throw new Error('[WOL_ACCESS_REVOKED] remote control access revoked');
      }
    };
    try {
      const result = await runDeviceLinkInvokeContext(
        { controllerDeviceId: src, channel: payload.channel },
        () => timing.measure('handler', () => handler.handle(rawRequest, src, {
          controllerPlatform,
          isMobileController,
          assertAccessCurrent,
        })),
      );
      return { ok: true, result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = /\b(WOL_[A-Z_]+)\b/.exec(message)?.[1] ?? 'WOL_UNAVAILABLE';
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: /^\[WOL_[A-Z_]+\]/.test(message) ? message : `[${code}] wake-on-lan request failed`,
        },
      };
    }
  }
  if (payload.channel === PLUGIN_OAUTH_CHANNEL) {
    if (payload.args?.length !== 1) return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] Invalid OAuth transaction' } };
    try { return { ok: true, result: await requestPluginOauth(src, payload.args[0]) }; }
    catch { return { ok: false, error: { code: 'IPC_ERROR', message: '[PRECONDITION_FAILED] Remote authorization unavailable' } }; }
  }
  if (payload.channel === REMOTE_AGENT_CHANNEL) {
    if (isSharedTaskPeer(src)) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_UNSUPPORTED] not available to shared tasks' } };
    }
    const handler = remoteAgentHandler;
    if (!handler) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_AGENT_UNAVAILABLE] not ready yet' } };
    }
    try {
      return { ok: true, result: await timing.measure('handler', () => handler.handle(src, payload.args?.[0])) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const bracketed = /^\[REMOTE_AGENT_[A-Z_]+\]/.test(message);
      const record = error && typeof error === 'object'
        ? error as { code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown }
        : null;
      const failure = providerShareDelegationErrorKind(error);
      const rawRequest = payload.args?.[0];
      const delegateRequest = rawRequest && typeof rawRequest === 'object'
        && (rawRequest as { op?: unknown }).op === 'delegate'
        ? rawRequest as { action?: unknown }
        : null;
      const wireMessage = bracketed
        ? message
        : failure === 'denied'
          ? '[REMOTE_AGENT_ACCESS_DENIED] remote agent request denied'
          : failure === 'invalid'
            ? '[REMOTE_AGENT_INVALID] invalid remote agent request'
            : failure === 'rate'
              ? '[REMOTE_AGENT_RATE_LIMITED] remote agent request rate limited'
              : message === 'REMOTE_AGENT_INVALID'
                ? '[REMOTE_AGENT_INVALID] invalid remote agent request'
                : '[REMOTE_AGENT_UNAVAILABLE] remote agent request failed';
      if ((!bracketed && message !== 'REMOTE_AGENT_INVALID') || delegateRequest) {
        const delegateAction = delegateRequest
          ? (delegateRequest.action === 'grant' || delegateRequest.action === 'revoke'
            || delegateRequest.action === 'disarm-standby' ? delegateRequest.action : 'other')
          : undefined;
        const wireCode = /^\[([A-Z_]+)\]/.exec(wireMessage)?.[1];
        log.warn('remote agent handler failed', {
          op: delegateRequest ? 'delegate' : diagnosticOperation(payload),
          ...(delegateAction ? { action: delegateAction } : {}),
          from: shortId(src),
          errorName: typeof record?.name === 'string' ? record.name : typeof error,
          ...(typeof record?.code === 'string' ? { code: record.code } : {}),
          ...(typeof record?.status === 'number' ? { status: record.status } : {}),
          ...(typeof record?.statusCode === 'number' ? { statusCode: record.statusCode } : {}),
          ...(delegateRequest ? { failure, ...(wireCode ? { wireCode } : {}) } : {}),
        });
      }
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: wireMessage,
        },
      };
    }
  }
  if (payload.channel === PROVIDER_GROUP_REMOTE_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    const handler = providerGroupRemoteHandler;
    if (!handler) return { ok: false, error: { code: 'IPC_ERROR', message: '[UNAVAILABLE] provider groups are not ready yet' } };
    try {
      return {
        ok: true,
        result: await timing.measure('handler', () => runDeviceLinkInvokeContext(
          { controllerDeviceId: src, channel: payload.channel },
          () => handler.handle(src, payload.args?.[0]),
        )),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: { code: 'IPC_ERROR', message: /^\[[A-Z_]+\]/.test(message) ? message : '[INTERNAL] provider group request failed' } };
    }
  }
  if (payload.channel === REMOTE_DESKTOP_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    if (remoteDesktopDelegatedCheck?.() === true) {
      return { ok: false, error: { code: 'IPC_ERROR', message: 'DESKTOP_DELEGATED_TO_DAEMON' } };
    }
    try { return { ok: true, result: await timing.measure('handler', () => requestRemoteDesktop(src, payload.args?.[0])) }; }
    catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : 'DESKTOP_UNAVAILABLE' } }; }
  }
  if (payload.channel === AI_VIRTUAL_DISPLAY_CHANNEL) {
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    try { return { ok: true, result: await timing.measure('handler', () => requestAiVirtualDisplay(src, payload.args?.[0])) }; }
    catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : 'VIRTUAL_DISPLAY_UNAVAILABLE' } }; }
  }

  if (REMOTE_REVIEW_EXTERNAL_INPUT_CHANNELS.has(payload.channel) && remoteReviewInputGuard) {
    const sessionId = payload.args?.[0];
    if (typeof sessionId === 'string') {
      try {
        await remoteReviewInputGuard(sessionId);
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'IPC_ERROR',
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    }
  }

  if (payload.channel === DL_MEDIA_FETCH_CHANNEL) {
    try {
      const result = await withAgentNetMediaTarget(src, () => fetchLocalMediaToOss(payload.args?.[0]));
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`media:fetch failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'MEDIA_FETCH_FAILED', message } };
    }
  }

  if (payload.channel === 'maker:usage:zhipu-coding-plan') {
    const request = parseKimiUsageRequest(payload.args?.[0]);
    if (!request) return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] invalid GLM usage query' } };
    const allowed = () => isSameAccountController(src) && isRemoteProviderInvocationAllowed?.(request.providerId);
    if (!readZhipuCodingPlanAccountUsage || !allowed()) return { ok: true, result: { status: 'unsupported' } };
    const result = await readZhipuCodingPlanAccountUsage({ providerId: request.providerId });
    return { ok: true, result: allowed() ? parseZhipuAccountUsageResult(result) : { status: 'unsupported' } };
  }
  if (payload.channel === 'maker:usage:kimi-coding') {
    const request = parseKimiUsageRequest((payload.args ?? [])[0]);
    if (!request) return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] invalid Kimi usage query' } };
    return { ok: true, result: await readKimiCodingAccountUsage(request) };
  }
  if (payload.channel === 'maker:usage:opencode-go') {
    const request = parseOpenCodeGoUsageRequest((payload.args ?? [])[0]);
    if (!request) return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] invalid OpenCode Go usage query' } };
    return { ok: true, result: await readOpenCodeGoAccountUsage(request) };
  }
  if (remoteSubscriptionPoolQuotaReader && isSameAccountController(src)) {
    try {
      const quota = await remoteSubscriptionPoolQuotaReader(payload.channel, payload.args ?? []);
      if (quota !== undefined) return { ok: true, result: quota };
    } catch {
      return { ok: false, error: { code: 'IPC_ERROR', message: 'subscription quota read failed' } };
    }
  }
  if (payload.channel === 'maker:usage:xai-subscription' || payload.channel === 'maker:usage:claude-subscription') {
    const reader = payload.channel === 'maker:usage:xai-subscription'
      ? remoteXaiSubscriptionUsageReader : remoteClaudeSubscriptionUsageReader;
    const providerId = (payload.args ?? [])[0];
    if (providerId !== undefined && (typeof providerId !== 'string' || providerId.trim().length === 0)) {
      return { ok: false, error: { code: 'IPC_ERROR', message: '[INVALID_PARAMS] providerId must be a non-empty string' } };
    }
    if (!reader) {
      return { ok: false, error: { code: 'IPC_ERROR', message: 'subscription usage reader not ready' } };
    }
    try {
      const snapshot = (payload.args ?? [])[1] === true
        ? await reader(providerId as string | undefined, { fresh: true })
        : await reader(providerId as string | undefined);
      const result = snapshot && providerId ? { ...snapshot as object, providerId } : snapshot;
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`subscription usage read failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'IPC_ERROR', message } };
    }
  }

  if (payload.channel === DL_USAGE_WIDGET_SNAPSHOT_CHANNEL) {
    return { ok: true, result: await readUsageWidgetSnapshot() };
  }
  if (payload.channel === DL_TELEGRAM_STATUS_CHANNEL) {
    return { ok: true, result: readTelegramRemoteStatus() };
  }
  if (payload.channel === DL_TELEGRAM_SET_ONLINE_CHANNEL) {
    try {
      const result = await setTelegramRemoteOnline((payload.args ?? [])[0], src);
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`telegram:set-online failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'IPC_ERROR', message } };
    }
  }

  if (payload.channel === DL_VOICE_TRANSCRIBE_CHANNEL) {
    try {
      const result = await transcribeRemoteVoiceInput((payload.args ?? [])[0]);
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`voice:transcribe failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'VOICE_TRANSCRIBE_FAILED', message } };
    }
  }

  if (payload.channel === DL_VOICE_CREDENTIAL_SYNC_CHANNEL) {
    log.warn(`voice:credential-sync rejected from ${shortId(src)}: feature removed`);
    return {
      ok: false,
      error: {
        code: 'VOICE_CREDENTIAL_SYNC_REMOVED',
        message: '手机语音输入已改用 Cindy 官方语音服务,请升级手机版。',
      },
    };
  }

  if (payload.channel === DL_VOICE_DICTIONARY_GET_CHANNEL) {
    try {
      return { ok: true, result: buildMobileDictionarySnapshot() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`voice:dictionary:get failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'VOICE_DICTIONARY_GET_FAILED', message } };
    }
  }

  if (payload.channel === DL_VOICE_DICTIONARY_MUTATE_CHANNEL) {
    if (!isSameAccountController(src)) {
      return {
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Voice dictionary editing requires the same account' },
      };
    }
    try {
      return { ok: true, result: mutateMobileDictionary((payload.args ?? [])[0]) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`voice:dictionary:mutate failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'IPC_ERROR', message } };
    }
  }

  if (payload.channel === DL_REMOTE_TERMINAL_CHANNEL) {
    if (!isSameAccountController(src)) {
      return channelNotAllowed(payload.channel);
    }
    const target = remoteTerminal?.() ?? null;
    if (!target) {
      return {
        ok: false,
        error: {
          code: 'IPC_ERROR',
          message: '[REMOTE_TERMINAL_UNAVAILABLE] remote terminal is not available on this computer',
        },
      };
    }
    try {
      const invokeAuth = captureRemoteTerminalAuth(src);
      const result = await timing.measure('handler', () =>
        target.handleInvoke(src, (payload.args ?? [])[0], (channel, eventPayload) => {
          const requiresTerminalAuth = eventPayload.event.type !== 'closed';
          sendPushBestEffort(
            src,
            channel,
            eventPayload,
            undefined,
            requiresTerminalAuth
              ? {
                  isAuthorized: () => isRemoteTerminalAuthCurrent(src, invokeAuth),
                  ...(invokeAuth.wireEpochs.length ? { wireEpochs: invokeAuth.wireEpochs } : {}),
                }
              : undefined,
          );
        }),
      );
      return { ok: true, result };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const code = remoteTerminalErrorCode(rawMessage) ?? 'REMOTE_TERMINAL_UNAVAILABLE';
      return {
        ok: false,
        error: { code: 'IPC_ERROR', message: `[${code}] remote terminal request failed` },
      };
    }
  }

  if (payload.channel === DL_VOICE_CALL_CHANNEL) {
    if (!isSameAccountController(src)) {
      return {
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'Voice call requires the same account' },
      };
    }
    const bridge = remoteVoiceCall?.() ?? null;
    if (!bridge) {
      return {
        ok: false,
        error: { code: 'IPC_ERROR', message: 'VOICE_CALL_UNAVAILABLE: Voice call service is not ready' },
      };
    }
    const linkIsCurrent = captureInboundController(src);
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    try {
      const result = await bridge.handleInvoke(
        src,
        (payload.args ?? [])[0],
        (channel, eventPayload) => {
          sendPushBestEffort(src, channel, eventPayload);
        },
        () => linkIsCurrent() && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner) &&
          readDeviceLinkSettings().remoteControlEnabled && !isControllerRevoked(src),
      );
      return { ok: true, result };
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const tag =
        rawMessage === 'busy'
          ? 'VOICE_CONVERSATION_BUSY'
          : rawMessage === 'quota_exceeded'
            ? 'VOICE_QUOTA_EXCEEDED'
            : rawMessage === 'call_ended'
              ? 'VOICE_CALL_ENDED'
              : rawMessage === 'model_unavailable' || rawMessage === 'realtime_model_unavailable'
                ? 'VOICE_MODEL_UNAVAILABLE'
                : rawMessage === 'invalid_request' || rawMessage === 'invalid_audio'
                  ? 'INVALID_PARAMS'
                  : 'VOICE_CALL_FAILED';
      return { ok: false, error: { code: 'IPC_ERROR', message: `${tag}: ${rawMessage}` } };
    }
  }

  if (payload.channel === DL_VOICE_DICTIONARY_LEARNING_CHANNEL) {
    try {
      const result = await handleMobileVoiceDictionaryLearning(src, (payload.args ?? [])[0]);
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`voice:dictionary-learning failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'VOICE_DICTIONARY_LEARNING_FAILED', message } };
    }
  }

  let handlerCompleted = false;
  let remoteCommandToken: symbol | null = null;
  try {
    let args = payload.args ?? [];
    const invocationOwner = broadcastTap.captureDataOwnerBroadcastScope();
    const memberNotification = isOrcaMemberWrite(payload.channel) ? ports.captureMemberNotification?.() : undefined;
    const assertMessageDeleteAccess = payload.channel === 'maker:message:delete'
      ? ports.captureMessageDeleteAccess?.(src) : undefined;
    const companionLink = payload.channel === COMPANION_LIVE_CHANNEL ? captureInboundController(src) : undefined;
    const workerPreferenceLink = payload.channel === ORCA_WORKER_PERMISSION_PREFERENCE ||
      payload.channel === ORCA_WORKER_ROLES_GET || payload.channel === ORCA_WORKER_ROLES_APPLY
      ? captureInboundController(src) : undefined;
    const githubPluginLink = ordinaryPeer && isGithubPluginWriteInvoke(payload.channel, args)
      && acceptedLinkControllers.get(src)?.githubPluginOrigin ? captureInboundController(src) : undefined;
    const catalogLinkCurrent = payload.channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL && canVerifyCatalog(src)
      ? captureInboundController(src) : undefined;
    const ownedWorkerLink = payload.channel === ORCA_REMOTE_WORKER_WORKTREE_CHANNEL
      ? captureInboundController(src) : undefined;
    const assertOwnedWorkerAccess = ownedWorkerLink ? () => {
      if (!ownedWorkerLink() || !isSameAccountController(src) ||
          !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner) ||
          !readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src))
        throw new Error('[PERMISSION_DENIED] Worker worktree access changed');
    } : undefined;
    assertOwnedWorkerAccess?.();
    const assertOwnedWorkerProject = ownedWorkerLink ? async (directory: string) => {
      const result = await workingDirGuard?.(directory, { channel: ORCA_REMOTE_WORKER_WORKTREE_CHANNEL });
      assertOwnedWorkerAccess?.();
      if (result !== true && (!result || !result.allowed || result.source !== 'filesystem')) {
        throw new Error('[PERMISSION_DENIED] Worker project must be an allowed local directory');
      }
    } : undefined;
    const guardedField = PATH_GUARDED_CHANNELS.get(payload.channel);
    if (ownedWorkerLink && typeof args[0] === 'object' && args[0] !== null &&
        'action' in args[0] && args[0].action === 'open' && !workingDirGuard) {
      return channelNotAllowed(payload.channel);
    }
    if (guardedField && workingDirGuard) {
      const dir = extractGuardedPath(args, guardedField);
      const options = args[0] as Record<string, unknown> | undefined;
      const guardResult = dir ? await workingDirGuard(dir, {
        channel: payload.channel,
        remoteHostId: options?.remoteHostId,
        agentDeviceId: options?.agentDeviceId,
      }) : true;
      if (guardResult === false) {
        log.warn(`blocked remote ${payload.channel} to unknown ${guardedField} from ${shortId(src)}: ${dir}`);
        return {
          ok: false,
          error: {
            code: 'CHANNEL_NOT_ALLOWED',
            message: `${guardedField} not allowed for remote ${payload.channel}`,
          },
        };
      }
      if (guardResult !== true && !guardResult.allowed) {
        const rejection = remoteWorkingDirRejectionToIpcError(guardResult.reason);
        log.warn(`blocked remote ${payload.channel} for ${guardedField} reason ${guardResult.reason} from ${shortId(src)}`);
        return {
          ok: false,
          error: {
            code: 'IPC_ERROR',
            message: `[${rejection.code}] ${rejection.message}`,
          },
        };
      }
      if (ownedWorkerLink && guardResult !== true && guardResult.allowed && guardResult.source !== 'filesystem') {
        return channelNotAllowed(payload.channel);
      }
      if (guardResult !== true && guardResult.allowed) {
        if (guardResult.source === 'ssh' && (payload.channel === 'maker:create-session' || payload.channel === 'maker:session:create-and-enqueue')) {
          args = [{ ...options, remoteHostId: guardResult.remoteHostId, workingDir: guardResult.workingDir }, ...args.slice(1)];
        } else if (guardResult.source === 'filesystem' && guardResult.workingDir) {
          args = [{ ...options, [guardedField]: guardResult.workingDir }, ...args.slice(1)];
        }
      }
      if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)
        || !readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) {
        return { ok: false, error: { code: 'ACCESS_REVOKED', message: 'Remote control is no longer allowed' } };
      }
    }

    const historyView = (payload.channel === 'local-db:messages:view' || payload.channel === 'local-db:messages:view-intent')
      && typeof args[0] === 'string' ? subscriptions.prepareHistoryView(src, args[0]) : undefined;
    if (payload.channel === 'local-db:messages:list' && typeof args[0] === 'string') subscriptions.forgetFoldedAcrossLink(src, args[0]);
    if (hasRemoteBotSessionLookup()) await timing.measure('authorizeBefore', () => assertRemoteBotInvocationAllowed(args, payload.channel));
    if (companionLink && (!companionLink() || !isSameAccountController(src) || isScopedPeer(src) ||
        !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner) ||
        !readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src) ||
        isExistingLinkStaleForSettings(src, readDeviceLinkSettings()))) {
      return COMPANION_ACCESS_REVOKED_RESULT;
    }
    const isTurnChangeAction = payload.channel === 'maker:turn-change-set:apply';
    const isTaskTagsAction = payload.channel === TASK_TAG_CHANNEL;
    if (!isTurnChangeAction && !isTaskTagsAction && hasLocalChannel?.(payload.channel, args) === false) {
      return channelNotAllowed(payload.channel);
    }
    const listingCapabilities = payload.channel === 'maker:provider:list'
      ? invokeControllerCapabilities(payload)
      : [];
    const mobileBoundByokWrite = payload.channel === 'maker:create-session'
      || payload.channel === 'maker:session:create-and-enqueue'
      || payload.channel === 'maker:set-model'
      || payload.channel === MAKER_INVOKE.SWITCH_SESSION_AGENT;
    const mobileBoundByokList = listingCapabilities.includes(MOBILE_BOUND_BYOK_PICKER_CAPABILITY);
    const mobileBoundByokLinkCurrent = ports.mobileBoundByok && (mobileBoundByokWrite || mobileBoundByokList)
      ? captureInboundController(src) : undefined;
    const mobileBoundByokController = () => isSameAccountController(src) && !getDeviceLinkInvokeContext()?.sharedTask
      && isMobilePlatform(getControllerPlatform(src)) && mobileBoundByokLinkCurrent?.() === true;
    const supportsMobileBoundByok = () => subscriptions.controllerSupports(src, MOBILE_BOUND_BYOK_PICKER_CAPABILITY)
      && mobileBoundByokController();
    const supportsUnsentInputs = controllerSupportsUnsentInputs(src);
    remoteCommandToken = remoteExecutionTracker.beginCommand(src, payload.channel, args);
    const result = await timing.measure('handler', () => runDeviceLinkInvokeContext(
      {
        controllerDeviceId: src,
        channel: payload.channel,
        ...(payload.channel === 'local-db:recent-workdirs:list' ? { workdirTiming: timing } : {}),
        ...(listingCapabilities.includes(CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1) && isSameAccountController(src)
          ? { providerPicker: providerPickerRequest(payload) } : {}),
        sharedTask: getDeviceLinkInvokeContext()?.sharedTask,
        sharedTaskSetting: getDeviceLinkInvokeContext()?.sharedTaskSetting,
        memberNotification,
        assertOrcaMemberAccess: getDeviceLinkInvokeContext()?.assertOrcaMemberAccess,
        prepareMemberReply: getDeviceLinkInvokeContext()?.prepareMemberReply,
        ...(assertMessageDeleteAccess ? { assertMessageDeleteAccess } : {}),
        ...(assertOwnedWorkerAccess ? { assertOwnedWorkerAccess, assertOwnedWorkerProject } : {}),
        ...(workerPreferenceLink ? { assertWorkerPreferenceAccess: () => {
          if (!isSameAccountController(src) || !workerPreferenceLink() ||
              !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner) ||
              !readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src))
            throw new Error('[PERMISSION_DENIED] Worker permission preference access changed');
        } } : {}),
        ...(githubPluginLink ? { assertGithubPluginWriteAccess: () => {
          if (!githubPluginLink() || !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)
            || !readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src))
            throw new Error('[PERMISSION_DENIED] GitHub plugin association access changed');
        } } : {}),
        controllerPlatform: getControllerPlatform(src),
        controllerName: resolveControllerName(src, undefined),
        ...(ports.mobileBoundByok && mobileBoundByokWrite ? { admitMobileBoundByokSelection: ports.mobileBoundByok.admit } : {}),
        ...(mobileBoundByokWrite && mobileBoundByokLinkCurrent && supportsMobileBoundByok() ? { assertMobileBoundByokSelection: () => {
          if (!supportsMobileBoundByok() || !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)
              || !readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) {
            throw new Error('[ACCESS_REVOKED] Remote control is no longer allowed');
          }
        } } : {}),
        historyView,
        ...(supportsUnsentInputs ? { supportsUnsentInputs: true } : {}),
        ...(supportsUnsentInputs && payload.channel === MAKER_INVOKE.INPUT_REMOVE ? { assertInputDeliveryAccess: () => {
          if (!controllerSupportsUnsentInputs(src) || !readDeviceLinkSettings().remoteControlEnabled
            || isControllerRevoked(src) || !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner))
            throw new Error('[PERMISSION_DENIED] Retained input access changed');
        } } : {}),
      },
      () => {
        if (payload.channel === 'maker:create-session' || payload.channel === 'maker:session:create-and-enqueue') {
          const options = args[0] as Parameters<typeof admitMobileBoundByokSelection>[0] | undefined;
          if (options && typeof options === 'object' && !Array.isArray(options)) {
            const effort = ports.mobileBoundByok?.admit(options);
            if (effort !== undefined) args = [{ ...options, effort }, ...args.slice(1)];
          }
        }
        if (isTurnChangeAction) {
          if (!remoteTurnChangeAction) throw new Error('[UNSUPPORTED_CAPABILITY] Turn restore is unavailable');
          return remoteTurnChangeAction(args[0], args[1], args[2], async () => {
            await assertRemoteBotInvocationAllowed(args, payload.channel);
            if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)) {
              throw new Error('[NOT_FOUND] Session does not exist');
            }
            if (!readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) {
              throw new Error('[ACCESS_REVOKED] Remote control is no longer allowed');
            }
          });
        }
        if (isTaskTagsAction) return executeTaskTags(args[0] as TaskTagRequest);
        return dispatchLocalInvoke(payload.channel, payload.channel === 'maker:provider:list' ? [] : args);
      },
    ));
    handlerCompleted = true;
    if (remoteCommandToken) {
      remoteExecutionTracker.finishCommand(remoteCommandToken, true, result);
      remoteCommandToken = null;
    }
    remoteExecutionTracker.observeStopCommand(payload.channel, args);
    if (hasRemoteBotSessionLookup()) await timing.measure('authorizeAfter', () => assertRemoteBotInvocationAllowed(args, payload.channel, result));
    if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)) throw new Error('[NOT_FOUND] Session does not exist');
    if (getDeviceLinkInvokeContext()?.sharedTask?.isCurrent() === false &&
        !getDeviceLinkInvokeContext()?.sharedTaskSetting?.admitted) throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
    await timing.measure('persist', () => persistRemoteSetting(payload.channel, payload.args ?? [], result));
    const projected = await timing.measure('project', async () => projectInvokeResultForTunnel(
        payload.channel,
        await projectRemoteSessionResult(payload.channel, result, getDeviceLinkInvokeContext()?.sharedTask ? undefined : src),
        subscriptions.controllerSupports(
          src,
          CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
        )
        || listingCapabilities.includes(CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2),
        args,
        isSameAccountController(src),
        isProviderSharePeer(src),
      ));
    const ownList = payload.channel === 'maker:provider:list' && isSameAccountController(src);
    const decorated = ownList && providerGroupRemoteHandler
      ? await timing.measure('decorate', () => Promise.resolve(providerGroupRemoteHandler!.decorateProviderList(projected)))
      : projected;
    if (ports.mobileBoundByok && ownList && mobileBoundByokList
        && mobileBoundByokController() && decorated && typeof decorated === 'object'
        && 'providers' in decorated && Array.isArray(decorated.providers)
        && readDeviceLinkSettings().remoteControlEnabled && !isControllerRevoked(src)
        && broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)) {
      const providerIds = new Set<string>(decorated.providers.flatMap(provider =>
        typeof provider?.id === 'string' ? [provider.id] : []));
      return { ok: true, result: { ...decorated, mobileBoundByok: ports.mobileBoundByok.project(providerIds) } };
    }
    const guestDecorated = isSharedTaskPeer(src)
      && payload.channel === 'local-db:sessions:get'
      && sharedGuestPluginEngineDisplay
      ? await sharedGuestPluginEngineDisplay.enrichSessionRow(decorated).catch(() => decorated)
      : decorated;
    if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)) throw new Error('[NOT_FOUND] Session does not exist');
    if (getDeviceLinkInvokeContext()?.sharedTask?.isCurrent() === false &&
        !getDeviceLinkInvokeContext()?.sharedTaskSetting?.admitted) throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
    if (catalogLinkCurrent?.() && activeClient && canUsePeerDataPath(activeClient, src)
      && isCatalogPeerAllowed(src, readDeviceLinkSettings()) && canVerifyCatalog(src) && guestDecorated && typeof guestDecorated === 'object'
      && (guestDecorated as OrcaRemoteWorkerModelsResult).modelCatalogInvalidations === true) {
      return { ok: true, result: { ...guestDecorated, backgroundCatalogInvalidations: true } };
    }
    return { ok: true, result: payload.channel.startsWith('maker:input:') && !supportsUnsentInputs
      ? withoutUnsentInputs(guestDecorated) : guestDecorated };
  } catch (err) {
    if (remoteCommandToken) {
      remoteExecutionTracker.finishCommand(remoteCommandToken, false);
      remoteCommandToken = null;
    }
    const failedSessionId = payload.channel === 'local-db:messages:view' ? payload.args?.[0] : undefined;
    if (typeof failedSessionId === 'string') subscriptions.forgetFoldedAcrossLink(src, failedSessionId);
    const message = err instanceof Error ? err.message : String(err);
    if (isDbWorkerOverloadedError(message) && (!handlerCompleted || isCompletedInvokeRetryableReadChannel(payload.channel))) {
      return { ok: false, error: { code: 'BACKPRESSURE', message } };
    }
    if (!handlerCompleted && payload.channel === 'local-db:messages:around-client-id'
        && subscriptions.controllerSupports(src, CONTROLLER_CAPABILITY_EXACT_MESSAGE_NOT_FOUND_V1)
        && (err instanceof DeviceLinkError || isIpcError(err)) && err.code === 'NOT_FOUND') {
      return { ok: false, error: { code: err.code, message } };
    }
    return { ok: false, error: { code: 'IPC_ERROR', message } };
  }
}

function normalizeMobileVoiceDictionaryLearningRequest(
  input: unknown,
): MobileVoiceDictionaryLearningRequest {
  if (!input || typeof input !== 'object') {
    throw new Error('dictionary learning request is required');
  }
  const record = input as Partial<MobileVoiceDictionaryLearningRequest>;
  const beforeText = typeof record.beforeText === 'string' ? record.beforeText.trim() : '';
  const afterText = typeof record.afterText === 'string' ? record.afterText.trim() : '';
  if (!beforeText || !afterText) {
    throw new Error('dictionary learning request requires beforeText and afterText');
  }
  const rawTranscriptText = typeof record.rawTranscriptText === 'string' && record.rawTranscriptText.trim()
    ? record.rawTranscriptText.trim()
    : undefined;
  const context = record.context && typeof record.context === 'object'
    ? record.context
    : undefined;
  return {
    source: 'mobile',
    rawTranscriptText,
    beforeText,
    afterText,
    context: {
      uiLanguage: readOptionalString(context, 'uiLanguage'),
      sourceLanguage: readOptionalString(context, 'sourceLanguage'),
      selectionBefore: readOptionalString(context, 'selectionBefore'),
      selectionAfter: readOptionalString(context, 'selectionAfter'),
    },
  };
}

async function handleMobileVoiceDictionaryLearning(
  controllerDeviceId: string,
  input: unknown,
): Promise<unknown> {
  const request = normalizeMobileVoiceDictionaryLearningRequest(input);
  return adviseAndRecordVoiceInputDictionaryLearning(
    {
      source: 'in_app',
      rawTranscriptText: request.rawTranscriptText,
      beforeText: request.beforeText,
      afterText: request.afterText,
      context: request.context,
    },
    {
      senderId: controllerDeviceId,
      sourceLabel: 'mobile',
    },
  );
}

function readOptionalString(record: unknown, key: string): string | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function shortId(deviceId: string): string {
  return shortDeviceRef(deviceId);
}

const __testing = {
  reset(): void {
    subscriptions.__testing.reset();
    remoteExecutionTracker.clearAll();
    setRemoteBotSessionLookup(null);
    botPushChecks.clear();
    botInvokeOutboxChecks.clear();
    onControllersChanged = null;
    onRemoteInvokeBusyChanged = null;
    inFlightRemoteInvokeCount = 0;
    completedRemoteInvokeResults.clear();
    remoteTerminalAuthEpoch = 0;
    remoteTerminalDeviceAuthEpoch.clear();
    remoteTerminalGlobalWireEpoch = createRemoteTerminalWireEpochCounter();
    remoteTerminalDeviceWireEpochs.clear();
    providerShareDenialLoggedAt.clear();
    providerGroupRemoteHandler = null;
    deviceRemoteSettingsRemoteHandler = null;
    wolRemoteHandler = null;
    cloudPrivateInvokeHandlers.clear();
    completedRemoteInvokeResultBytes = 0;
    inFlightRemoteInvokeResults.clear();
    inFlightRemoteInvokeBytes = 0;
    inFlightCoalescedWaiterCount = 0;
    remoteListingFlights.clear();
    invalidateSharedProviderCatalogCache();
    remoteInvokeResultOutbox.clear();
    remoteInvokeResultOutboxBytes = 0;
    remoteInvokeResultOutboxCoalescedWaiterCount = 0;
    clearRemoteInvokeResultOutboxTimer();
    outboxProgressClient = null;
    pendingOutboxProgressPeers.clear();
    outboxProgressMicrotaskScheduled = false;
    remoteInvokeLinkEpoch.clear();
    topicSubscriptionControllers.clear();
    clearAcceptedControllerLinks();
    controllerRetainedStateVersion.clear();
    controllerConnectionEpochByDevice.clear();
    controllerLinkGenerationByDevice.clear();
    controllerDisplayNameByDevice.clear();
    reportedControllerNameByDevice.clear();
    onSessionsSubscribed = null;
    onOrdinaryPeerLinkAccepted = null;
    readSessionTextSnapshot = null;
    activeClient = null;
    embeddedClient = null;
    daemonBridgeClient = null;
    offlinePushQueue.clear();
    clearAllSessionActivityStages();
    for (const dst of sessionSyncStages.keys()) clearSessionSyncStage(dst);
    clearAllMakerEventBatchStages();
    cancelAllLinkAcceptRetries();
    revokedLinkOpenRejectAt.clear();
    disabledLinkOpenRejectAt.clear();
    setBroadcastTapListener(null);
    presenceOfflineCheck = null;
    remoteReviewInputGuard = null;
    remoteAgentHandler = null;
    remoteTurnChangeAction = null;
    remoteXaiSubscriptionUsageReader = null;
    remoteClaudeSubscriptionUsageReader = null;
    remoteSubscriptionPoolQuotaReader = null;
  },
  getActiveControllers,
  setRemoteDesktopSessionActivity,
  getUpdateRelaunchControllers,
  hasInFlightRemoteInvokes,
  maintenanceActiveCount,
  controllerSupports: subscriptions.controllerSupports,
  optionalControllerCapabilities,
  sendInvokeResultSafe,
  projectInvokeResultForTunnel,
  projectProviderListForShare,
  capScheduleSidebarIndexForTunnel,
  remoteScheduleIndexMaxBytes: REMOTE_SCHEDULE_INDEX_MAX_BYTES,
  canCoalesceRemoteListing,
  remoteInvokeInFlightLimit: REMOTE_INVOKE_IN_FLIGHT_LIMIT,
  remoteInvokeInFlightPerControllerLimit: REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT,
  remoteInvokeCoalescedWaitersPerFlightLimit: REMOTE_INVOKE_COALESCED_WAITERS_PER_FLIGHT_LIMIT,
  remoteInvokeCoalescedWaitersPerControllerLimit: REMOTE_INVOKE_COALESCED_WAITERS_PER_CONTROLLER_LIMIT,
  remoteInvokeCoalescedWaitersGlobalLimit: REMOTE_INVOKE_COALESCED_WAITERS_GLOBAL_LIMIT,
  remoteInvokeInteractiveExtraPerController: REMOTE_INVOKE_INTERACTIVE_EXTRA_PER_CONTROLLER,
  remoteInvokeOrphanTimeoutMs: REMOTE_INVOKE_ORPHAN_TIMEOUT_MS,
  remoteInvokeOrphanTimeoutForChannelMs: remoteInvokeOrphanTimeoutMs,
  remoteInvokeResultOutboxLimit: REMOTE_INVOKE_RESULT_OUTBOX_LIMIT,
  remoteInvokeResultOutboxPerControllerLimit: REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_LIMIT,
  remoteInvokeResultOutboxFallbackSweepMs: REMOTE_INVOKE_RESULT_OUTBOX_FALLBACK_SWEEP_MS,
  remoteInvokeResultOutboxSize: () => remoteInvokeResultOutbox.size,
  completedRemoteInvokeResultSnapshot: (src: string, requestId: string) =>
    completedRemoteInvokeResults.get(`${src}\u0000${requestId}`),
  remoteInvokeResultOutboxSnapshot: (src: string, requestId: string) =>
    remoteInvokeResultOutbox.get(`${src}\u0000${requestId}`),
  flushRemoteInvokeResultOutbox,
  outboxEntryMaxAgeMs,
  linkAcceptRetryDelaysMs: LINK_ACCEPT_RETRY_DELAYS_MS,
  pendingLinkAcceptRetryCount: () => linkAcceptRetryTimers.size,
  forwardPush,
  queuedPushesFor(deviceId: string) {
    return offlinePushQueue.snapshot(deviceId);
  },
  sessionActivityStageSize(deviceId: string): number {
    return sessionActivityStages.get(deviceId)?.size ?? 0;
  },
  sessionActivityStageHasActiveTimer(deviceId: string): boolean {
    return sessionActivityStages.get(deviceId)?.hasActiveTimer ?? false;
  },
  sessionPatchStageSize(deviceId: string): number {
    return sessionPatchStages.get(deviceId)?.size ?? 0;
  },
  sessionPatchStageHasActiveTimer(deviceId: string): boolean {
    return sessionPatchStages.get(deviceId)?.hasActiveTimer ?? false;
  },
  latestStatePushStageSize(deviceId: string): number {
    return latestStatePushStages.get(deviceId)?.size ?? 0;
  },
  latestStatePushStageHasActiveTimer(deviceId: string): boolean {
    return latestStatePushStages.get(deviceId)?.hasActiveTimer ?? false;
  },
  scheduleEventPushStageSize(deviceId: string): number {
    return scheduleEventPushStages.get(deviceId)?.size ?? 0;
  },
  scheduleEventPushStageBytes(deviceId: string): number {
    return scheduleEventPushStages.get(deviceId)?.byteSize ?? 0;
  },
  scheduleEventPushStageHasActiveTimer(deviceId: string): boolean {
    return scheduleEventPushStages.get(deviceId)?.hasActiveTimer ?? false;
  },
  wakePeerPushStages,
  sessionActivityWindowSoftCap: SESSION_ACTIVITY_WINDOW_SOFT_CAP,
  sessionActivityStageMaxKeys: SESSION_ACTIVITY_STAGE_MAX_KEYS,
  sessionActivityDrainRetryMs: SESSION_ACTIVITY_DRAIN_RETRY_MS,
  handleLinkOpen,
  captureInboundController,
  handleInvoke,
  handleSubscriptionFrame,
  purgeRevokedController,
  setActiveClient(c: PeerLinks | null): void {
    activeClient = c;
  },
  sharedProviderCatalogCacheTtlMs: SHARED_PROVIDER_CATALOG_CACHE_TTL_MS,
};

function remoteAgentLimitUsage(): RemoteAgentLimitUsage {
  return remoteAgentHandler?.limitUsage?.() ?? { total: 0, devices: 0, largestDevice: 0 };
}

configureStandbyGuestCleanup?.((controller, reapproved) => {
  for (const item of (delegatedProviderShareLeases?.() ?? [])) {
    if (item.peer === controller) invalidateProviderShareDelegation?.(item.peer, item.sessionId, item.lease.nonce);
  }
  return revokeProviderShareControllers(peer => peer === controller, true, true, reapproved);
});
return {
  dispatchDaemonBusinessInvoke,
  attachDaemonInboundBridge,
  noteDaemonInboundLinkAccepted,
  noteDaemonInboundLinkClosed,
  noteDaemonEdgeOffline,
  sameAccountCapabilities,
  setRemoteDesktopDelegatedCheck,
  drainInboundExecutions,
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
  maintenanceActiveCount,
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
  captureInboundController,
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
};
}
