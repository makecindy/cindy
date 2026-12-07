import { createHash } from 'node:crypto';
import { isOrcaWorkerActivityPayload } from '../agent-island/sessionActivityRelay.js';
import {
  orcaWorkerModelSessionIds, readOrcaWorkerModelIdentity,
  parseSessionDeletionStatusRequest, SESSION_DELETE_STATUS_CHANNEL,
  TASK_ACTIVITY_CAPABILITY, TASK_ACTIVITY_SNAPSHOT, type ForegroundHostTaskActivity,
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
import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import {
  AGENT_NET_SWITCH_CHANNEL,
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
/**
 * dispatch —— device-link 被控端隧道层。
 *
 * 职责:
 *  1. 订阅 DeviceLinkClient 入站帧:link-open / link-close / invoke
 *  2. **订阅 registry(subscriptions.ts)**:控制端按 topic 订阅本机变更,本机按
 *     topic scoped 把 renderer 广播转发给订阅者。两类入口:
 *       - 新控制端:`device-link:subscribe`/`unsubscribe`(走 invoke 帧,在此拦截,
 *         用 env.src 作 controllerDeviceId,防伪造)
 *       - 老控制端:`link-open`(无 subscribe 能力)→ 视作订阅 legacy `'*'`(全量+横幅)
 *  3. invoke:双层校验(被控开关 + allowlist)→ dispatchLocalInvoke → 回 invoke-result;
 *     被控端 handler 抛的 throwIpcError `[CODE] message` 原样透传
 *  4. push 转发:broadcast-tap 命中的事件按 topicForPush 路由 → 只发订阅了该 topic 的控制端
 *     (heavy 的 `session:<id>` 流只发打开该会话的控制端;`sessions` 列表流只发侧边栏订阅者)
 *  5. 被控横幅:仅当 registry 存在 `session:<id>` / legacy `'*'` 订阅者(=活跃控制)才亮;
 *     纯 `sessions`(只看列表)订阅者不触发横幅
 *
 * 安全:开关关闭时 server 已拒转发 link-open/invoke(第一道);此处执行前再查
 * 本地 settings(第二道),server 缓存陈旧 / 被绕过时兜底。
 */

import { StallDiagnostics, diagnosticChannel, diagnosticRef, diagnosticOperation, shortDeviceRef, invokeIntendedHoldMs } from '@cindy/device-link';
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
  DL_UNSUBSCRIBE_CHANNEL,
  DL_MEDIA_FETCH_CHANNEL,
  DL_VOICE_TRANSCRIBE_CHANNEL,
  DL_VOICE_CREDENTIAL_SYNC_CHANNEL,
  DL_VOICE_DICTIONARY_LEARNING_CHANNEL,
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1,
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
  type OutboundSendGuard,
  type WsWireEpochCheck,
  DL_TELEGRAM_STATUS_CHANNEL,
  DL_TELEGRAM_SET_ONLINE_CHANNEL,
  DL_USAGE_WIDGET_SNAPSHOT_CHANNEL,
  SESSION_ACTIVITY_CHANNEL,
  SESSION_SYNC_CHANNEL,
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
import { AI_VIRTUAL_DISPLAY_CHANNEL, ORCA_REMOTE_WORKER_MODELS_CHANNEL, ORCA_REMOTE_WORKER_OPEN_CHANNEL, REMOTE_DESKTOP_CHANNEL, type OrcaRemoteWorkerModelsResult } from '@cindy/device-link';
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
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_OAUTH_CHANNEL,
  PROVIDER_GROUP_CHANGED_CHANNEL,
  PROVIDER_GROUP_REMOTE_CHANNEL,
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
import { ORCA_WORKER_PERMISSION_PREFERENCE } from '@cindy/device-link';
import {
  redactInputProjectionForSharedGuest,
  redactMessageRowForSharedGuest,
  redactSessionRowForSharedGuest,
  redactSharedGuestPush,
} from './sharedTaskMessageOrigin';
import { isProviderSharePeer, isScopedPeer, isSharedTaskPeer, parseProviderSharePeer, PROVIDER_SHARE_RELAY_CAPABILITY, SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import type { captureSharedTaskPeer, captureSharedTaskPush, assertSharedTaskInvoke, sharedTaskMetadataTopic, sharedTaskAccessFailure } from './sharedTaskDispatch.js';
import { runAsBackgroundDbRpc } from '../localDb/client/rpcAdmission.js';
import type { fetchLocalMediaToOss } from './mediaFetch';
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
import { SessionPatchStage, type SessionPatch } from './sessionPatchStage';
import { LatestStatePushStage, latestStatePushKey } from './latestStatePushStage';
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


/** 控制本机的控制端信息(被控端可见性状态条用)—— 定义在 subscriptions.ts。 */
export type { ActiveController } from './subscriptions';

type RemoteReviewInputGuard = (sessionId: string) => void | Promise<void>;

/**
 * 远程 Agent(同账号另一台电脑的任务让 Agent 在本机运行)的处理器；maker 就绪后由
 * remote-agent/host/service.ts 接入。
 */
/**
 * 供应商分享(另一个账号的受邀者)的准入，由 providerShareRuntime 注入。不注入时任何受邀者
 * 都被拒绝(fail-closed)，也让本模块不必静态依赖账号与分享运行时。
 */
export interface ProviderShareAccessPort {
  remoteModels?(providerId: string): string[] | null;
  modelAllowed?(controller: string, providerId: string, model: string): boolean;
  refreshPluginEngine?(providerId: string): void;
  insights?(controller: string, request: unknown): Promise<unknown>;
  insightsCurrent?(controller: string, result: unknown): boolean;
  /** 受邀者请求让这个 Device Link 分享改走 Agent-Net（agentNetLinkedShares.ts）。 */
  agentNetLink?(controller: string, request: unknown): Promise<unknown>;
  guestAccess(controller: string): { shareId: string; memberId: string; providerId: string } | null;
  /** Catalog invalidation comes only from the share owner, never a delegated executor. */
  catalogGuestAccess?(controller: string): { shareId: string; memberId: string; providerId: string } | null;
  /** 分享快照代次：成员/分享变更时递增，用于使短时只读目录快照立即失效。 */
  revision?(): number;
  /** 不认识的受邀者连进来时按需刷新一次分享快照。 */
  ensureKnown(controller: string): Promise<void>;
  hasShares(): boolean;
  /** 受邀者被拒的原因(只进本机日志)；放行时为 null。 */
  denial?(controller: string): string | null;
}

export interface RemoteAgentHandler {
  revalidateModelAccess?(): Promise<void>;
  handle(controller: string, raw: unknown): Promise<unknown>;
  abortAll(reason: RemoteAgentTeardownReason): void;
  /** 结束匹配控制端的任务(供应商分享被关闭)。 */
  abortControllers?(match: (controller: string) => boolean): Promise<void>;
  /** 结束匹配控制端替某个人(转分享键)转来的任务(转分享的同意被撤回)。 */
  abortReshare?(match: (controller: string) => boolean, reshareKey: string): Promise<void>;
  /** 结束并清理匹配控制端留在本机的数据(供应商分享被删除)。 */
  purgeControllers?(match: (controller: string) => boolean, requireComplete?: boolean): Promise<void>;
  /** 有进行中任务的控制端。 */
  activeControllers?(): string[];
  limitUsage?(): RemoteAgentLimitUsage;
  /** 正在运行一轮的任务的控制端(每个任务一项)。 */
  turnRunningControllers?(): string[];
  /**
   * 分享详情的匿名组状态；不开放同账号组管理通道。guestController 是读状态的受邀者：分享来的组内电脑按它的
   * 用户是否同意过这个人显示(转分享)。
   */
  sharedGroupStatus?(providerId: string, guestController?: string): Promise<ProviderShareGroupState[] | null>;
}

/** 供应商组(docs/product-rules/provider-groups.md)：组摘要只服务同账号电脑。 */
export interface ProviderGroupRemoteHandler {
  /** `provider-group:remote` 请求。 */
  handle(controller: string, raw: unknown): Promise<unknown>;
  /**
   * 给同账号电脑的 `maker:provider:list` 补上组摘要(组所属供应商的 `group` 字段)与这台电脑上每个开放的
   * 供应商正在运行的任务数(`runningTurns`)。
   */
  decorateProviderList(result: unknown): unknown | Promise<unknown>;
  /** 分享出去的这个供应商建了组时组里有几台电脑(只给受邀者看台数，不给名单)；没有组返回 null。 */
  sharedGroupSize(providerId: string): number | null;
}

/**
 * 新电脑设置(docs/product-rules/new-device-setup-migration.md)：同账号的另一台电脑读取这台电脑的
 * 非秘密配置快照。只读；Main 业务模块在 bootstrap 注入，未就绪时明确拒绝。
 */
export interface SetupSnapshotRemoteHandler {
  handle(raw: unknown): Promise<unknown>;
}

/**
 * 新电脑设置的密钥与 SSH 一步：同账号新电脑请求复制指定密钥、授权它的新 SSH 公钥。
 * handler 必须先由本机的人确认才读取或改动任何东西；未就绪时明确拒绝。
 */
export interface SetupTransferRemoteHandler {
  handle(raw: unknown, controllerDeviceId: string): Promise<unknown>;
}

/**
 * 远程切换连接方式(docs/product-rules/agent-net.md「远程切换其他电脑的连接方式」):同账号电脑问这台电脑
 * 能不能打开 Agent-Net、请它打开 / 关闭。Main 在 bootstrap 注入，未就绪时明确拒绝。
 */
export interface AgentNetSwitchRemoteHandler {
  handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown>;
}

/**
 * 远程应用更新检查与触发(2026-11-26 用户确认):同账号电脑查询这台电脑是否有可安装的
 * Cindy 新版本，并在二次确认后触发内置更新链路。Main 在 bootstrap 注入，未就绪时明确拒绝。
 */
export interface PeerAppUpdateRemoteHandler {
  handle(raw: unknown, controllerDeviceId: string, controllerName: string): Promise<unknown>;
}

/**
 * 远程设备设置（全设备通用）：同账号电脑读写本机的 Cindy 设置（域名/修订号/操作日志及
 * management 票据模型）。Main 或 Host 在启动时注入，未就绪时明确拒绝。
 */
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

/**
 * 同局域网 Cindy 代理 WOL 远程唤醒与可选电源闭环：仅同账号设备可用，
 * 共享任务访客与供应商分享受邀者在 dispatch 拦截拒绝；原始网卡资料（op: 'profile'）
 * 仅允许同账号获准桌面/Host 代理拉取，手机仅可获取脱敏摘要（op: 'probe'）。
 */
export interface WolRemoteHandler {
  handle(
    raw: unknown,
    controllerDeviceId: string,
    context?: WolRemoteHandlerContext,
  ): Promise<unknown>;
}

// Local renderer IPC keeps its sender guard; remote mutations enter the shared action here.
type RemoteTurnChangeAction = (
  sessionId: unknown, id: unknown, action: unknown, assertAccess: () => Promise<void>,
) => Promise<unknown>;

/**
 * xAI 订阅余量读取器(register.ts 在 usage 面就绪后注入)。该 channel 的 ipcMain
 * handler 挂了 assertTrustedSender(合成 event 必然不可信,那道闸不为远程放宽),
 * 与 telegram:* 同先例由 dispatch 拦截直读;走注入而非静态 import —— dispatch 的
 * 模块图保持纯净(usage 面会拖进 runtime-configs 等 app 依赖,纯 dispatch 单测只
 * mock 极小 Electron 面)。
 */
type RemoteSubscriptionUsageReader = (providerId?: string, options?: { fresh?: boolean }) => Promise<unknown | null>;
type RemoteSubscriptionPoolQuotaReader = (channel: string, args: unknown[]) => Promise<unknown | undefined>;

/**
 * 远程 set-* 成功后回流持久化(register.ts 在 maker 就绪后注入)。被控端大多数
 * set-* 是 runtime-only,这里补一次写被控端 DB + 广播 sessions:patched。SET_MODEL
 * 生产 handler 为了与队列 drain 原子化，会在 session 锁内先持久化并标记结果，
 * 这里只保留给最小/旧 handler 的兼容回流。调用方会等待持久化完成后才回
 * invoke-result，让控制端只在被控端 DB 已确认后同步新聊天草稿默认值。
 */
type RemoteSettingsPersist = (
  sessionId: string,
  patch: Record<string, unknown>,
) => void | Promise<void>;

/**
 * routing 投影:剥掉每个 agent 路由的执行细节(upstream / authStrategy / headerDelete /
 * headerOverride / modelIdRewrite / adapter,含自定义供应商 endpoint),只保留非敏感的
 * `wireProtocol` 协议标记与 `disabled:true` 可用性门控。后者必须跨端保留，
 * 否则控制端用共享 registry 重算来源时会把被控端禁用的 runtime 重新当成可选。
 *
 * 历史上这里曾保留 `routing.supportsFastMode` 给控制端做 Fast 显隐;现 Fast 能力已收归
 * per-(provider, agent) 的 `models[agent].supportsFastMode`(唯一真相),控制端直接从隧道带来的
 * `models` 现查(见 ModelSelector），不再读 routing；routing 只承载上述两项跨端展示/可用性字段。
 */
type DisplayWireProtocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';

/** 订阅集合变化时一次性通知 host UI 控制态与更新重启安全态。 */
type ControllersChangedListener = (
  controllers: ActiveController[],
  updateRelaunchControllers: ActiveController[],
) => void;

/** 非订阅类远程 invoke 在途状态；用于给无人值守更新持有短期 busy lease。 */
type RemoteInvokeBusyChangedListener = (busy: boolean) => void;
interface RemoteTerminalAuthSnapshot {
  globalEpoch: number;
  deviceEpoch: number;
  wireEpochs: readonly WsWireEpochCheck[];
}
interface CachedRemoteInvokeResult {
  result: InvokeResultPayload;
  bytes: number;
  fingerprint: string;
  admittedControlRevocationVersion?: number;
  admittedDeviceRevocationVersion?: number;
  channel?: string;
  remoteTerminalOp?: string;
  remoteTerminalAuth?: RemoteTerminalAuthSnapshot;
}
interface InFlightRemoteInvoke {
  channel?: string;
  promise: Promise<InvokeResultPayload>;
  bytes: number;
  fingerprint: string;
  linkEpoch: number;
  admittedControlRevocationVersion?: number;
  admittedDeviceRevocationVersion?: number;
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
  bytes: number;
  queuedAt: number;
  remoteTerminalAuth?: RemoteTerminalAuthSnapshot;
  coalescedWaiter?: boolean;
  /** Cross-instance global revocation version captured when this reply was queued. */
  controlRevocationVersion?: number;
  /** Cross-instance per-controller revocation version captured when this reply was queued. */
  deviceRevocationVersion?: number;
}

/** 列表或共享任务订阅恢复时通知 host 定向补发活动状态。 */
type SessionsSubscribedListener = (controllerDeviceId: string, sessionId?: string) => void;

/**
 * 一个待发批段。按 ownerStamp 分段:ownerStamp 是数据归属水印、批内必须一致,
 * 同一窗口内发生归属切换时新事件进新段,段间 FIFO——保证切换前后顺序不变。
 * (缓冲不跨失败存在,所以段最多因窗口内切换而出现,不会因滞留而堆积。)
 */
interface MakerEventBatchSegment {
  events: unknown[];
  bytes: number;
  ownerStamp?: PushOwnerStamp;
}

interface MakerEventBatchStage {
  /** sessionId → 该会话的待发段序列(FIFO);Map 插入序即会话首次入批顺序。 */
  batches: Map<string, MakerEventBatchSegment[]>;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * 一次 flush 的丢弃账本(聚合日志用)。
 *
 * 这里原本还有一条「批帧被拒 → 就地降级为逐帧 best-effort」的路径。它引出了 review
 * 里最长的一族反馈,**五轮**都在同一段十几行代码上打转,而且 reviewer 的要求互相
 * 抵触(同一位在第 1/4 轮与第 5 轮各站一边)——记下来,免得有人再把它加回来:
 *
 *  1. 无条件逐帧重放整个切片 → 队头不可驱逐时 ≤64 次失败、≤64 条 WARN,正是本 PR
 *     要消灭的逐事件 admission 与告警洪峰(greptile P1)。
 *  2. 改成「第一次失败就停」→ 把「这一帧自己不合格」当成「管子堵了」,误丢本可送达
 *     的批尾(greptile P1 第二轮)。
 *  3. 于是按错误码区分 → `BACKPRESSURE` 也尺寸相关(ws 容量判据含 additionalBytes、
 *     pending 判据含字节维度),按码停手同样误丢(codex P1)。
 *  4. 于是每条都试、只把日志聚合 → 又回到第 1 条:同步循环里没有 ACK 能释放窗口,
 *     ≤64 次 admission + 驱逐判定 + throw/catch 依旧在洪峰时放大主进程压力,只是
 *     WARN 被静默了(greptile P1 第三轮)。
 *
 *  5. 于是整片丢弃 → 又被要求恢复逐帧:小帧仍可进入剩余容量,最多 64 条流式增量
 *     消失(greptile P1 第四轮,与它自己的第 1、4 轮相反)。
 *
 * 1/4 与 2/3/5 是同一命题的两个反向,这段代码只有「逐帧试」与「整片丢」两种可能行为,
 * 每一轮都在要求上一轮的反面。**所以按数据定,一次定完 —— 结论是整片丢弃**,并把这
 * 一族在本 PR 内关闭(再出现同族反馈请对照这里,不要再实现一遍)。
 *
 * 定这一侧的依据是 8/8 线上那次拥塞**是 count-bound 而不是 size-bound**:三个上限里
 * pending 条数 64 是**尺寸无关**的,而 64 条 maker:event 撑不到 pending 的 16MB 字节上限
 * (每条几 KB,满窗约 1–2MB),日志里的 `reliable transport buffer is full` 正来自条数这
 * 一侧。条数满且队头不可驱逐时小帧与大帧一样进不去,逐帧就是 64 次零交付的纯浪费。
 * 反向的 size-bound 窗口真实但很窄:要求 pending 条数有余量、同时 ws bufferedAmount 落在
 * 距 8MB 上限不足 256KB 的那条带子里(≤3%)。而批本身还让 count-bound 更难触发——填满
 * 64 槽从前需要 64 条事件,现在需要最多 4096 条。
 *
 * 为什么可以直接丢:`maker:event` 与批 channel 都在 #2167 的 COALESCIBLE_PUSH_CHANNELS
 * 白名单里 —— 拥塞时丢弃最旧的镜像帧、由控制端 resync 补偿,这正是那个 PR 定下的取舍,
 * 本 PR 的职责是常态减帧而不是重新裁决拥塞语义。另外两条兜底也不再需要:批帧上限
 * 256KB 远小于 MAX_FRAME_BYTES(2MB),不会 PAYLOAD_TOO_LARGE,所以逐帧路径的
 * compactOversizedPushPayload 裁剪在这里没有用武之地;单条 ≥256KB 的事件本来就在入批
 * 前被 forwardPush 拦到逐帧路径。
 */
interface MakerEventBatchFlushOutcome {
  /**
   * relay 离线:本轮后续切片与会话只清空缓冲、不再尝试发送(sendPush 在非 online 时
   * 第一行就静默早退,成功率恒为 0)。
   *
   * 这是常态且预期的一档(push 的恢复语义一直是重连后 resync 补偿、不是重放),断线
   * 期间事件仍在产生,每 120ms 窗口一条 WARN 就是 8 条/秒的噪声 → 记 debug 而非 warn。
   */
  offline: boolean;
  /** 本轮丢弃的事件数。 */
  droppedEvents: number;
}
interface SessionActivityStage {
  /** sessionId → 最新 payload + source owner;Map 插入序即更新序。 */
  queue: Map<string, { payload: unknown; ownerStamp?: PushOwnerStamp; requiresOrcaWorkerActivity?: true }>;
  retryTimer: ReturnType<typeof setTimeout> | null;
  draining: boolean;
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

/** Platform-owned IO; the transport, authorization and replay rules below are shared. */
export interface InboundDispatchPorts {
  /** A platform only advertises services actually assembled by its launcher. */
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
  /** A launcher may implement only a tagged request. An omitted verdict leaves handling to the existing IPC path. */
  hasLocalChannel?: (channel: string, args?: readonly unknown[]) => boolean | undefined;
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
  fetchLocalMediaToOss?: typeof fetchLocalMediaToOss;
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
  /**
   * The running SSH access target (ssh-access/sshAccessTargetCore.ts), read per request because it starts and stops
   * with the signed-in account. Absent or null: `device-link:ssh-access:v1` answers [SSH_ACCESS_UNAVAILABLE].
   */
  sshAccessTarget?: () => SshAccessDispatchTarget | null;
  /**
   * Remote companion realtime voice call bridge (`voice-conversation/remoteBridge.ts`).
   * Same-account only; absent or null answers [VOICE_CALL_UNAVAILABLE].
   */
  remoteVoiceCall?: () => RemoteVoiceCallDispatchTarget | null;
  /**
   * Remote lightweight terminal service (`terminal/remoteTerminalService.ts`).
   * Same-account only + requires explicit `remoteTerminalEnabled` opt-in;
   * absent or null answers [REMOTE_TERMINAL_UNAVAILABLE].
   */
  remoteTerminal?: () => RemoteTerminalDispatchTarget | null;
}

/** What the dispatcher needs from the SSH access target: one admitted same-account desktop's request. */
export interface SshAccessDispatchTarget {
  handleRemote(controller: string, raw: unknown): Promise<unknown>;
}

/** What the dispatcher needs from the remote voice call bridge. */
export interface RemoteVoiceCallDispatchTarget {
  handleInvoke(
    controllerDeviceId: string,
    rawRequest: unknown,
    sendPush: (channel: typeof DL_VOICE_CALL_EVENT_CHANNEL, payload: unknown) => void,
  ): Promise<unknown>;
  controllerGone(controllerDeviceId: string): void;
  endAll(): void;
}

/** What the dispatcher needs from the remote lightweight terminal service. */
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

/**
 * Private same-account channels registered only by a managed cloud runtime.
 * Unregistered (every ordinary desktop), a channel answers CHANNEL_NOT_ALLOWED.
 */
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


/**
 * 老版本 mobile 只认识 #527 之前已发布的 logo kind。新 mark 可由同版本客户端按
 * provider id 自行解析，但不能作为新 wire enum 发给独立更新的旧控制端。
 */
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

/** 控制端名展示上限,挡掉远端塞超长字符串撑爆被控端状态条 */
const MAX_CONTROLLER_NAME_LEN = 64;
/**
 * Topic-protocol capabilities that only exist on modern clients implementing
 * explicit `device-link:subscribe` (`sessions` vs `session:<id>`). Receiving any
 * of these in `link-open` proves the peer will subscribe explicitly, so the host
 * must not provisionally install the pre-topic legacy `'*'` wildcard.
 */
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
// Remote project viewers reconcile this list on a timer. Treating that background read as
// interactive activity would refresh the updater quiet period forever for sessions-only viewers.
const UPDATE_RELAUNCH_NON_BLOCKING_INVOKE_CHANNELS: ReadonlySet<string> = new Set([
  'local-db:sessions:list',
  'local-db:sessions:get-many',
]);
const textEncoder = new TextEncoder();
// A 200,000-code-unit body can take 1.2 MB after JSON escaping. Keep the existing
// per-peer queue bounded, with room for that body plus its message envelope.
const offlinePushQueue = createOfflinePushQueue({ maxBytes: 2 * 1024 * 1024 });

// Start the async DB check at the final wire boundary and deliver in per-peer
// order even when replies arrive out of order. Checks issued in the same pass
// (all peers of one fan-out) share one batched read that is issued after all of
// them arrived; see projectRemoteBotPush. Bounds
// match best-effort push: dropped frames recover through the Session snapshot.
const botPushChecks = new Map<string, { tail: Promise<void>; bytes: number; count: number }>();
function sendBotCheckedPush(
  dst: string, channel: string, payload: unknown, send: (payload: unknown) => void,
  failed: (error: unknown) => void, payloadBytes?: number,
): void | Promise<void> {
  const sharedTaskFence = captureSharedTaskPush(dst, channel, payload);
  if (!sharedTaskFence) return;
  const deliver = send;
  send = (projected) => { if (sharedTaskFence()) deliver(projected); };
  if (!hasRemoteBotSessionLookup()) { send(payload); return; }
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
  // A push that is already at the head of an idle queue starts its read now, so all peers of
  // one fan-out share a round. One queued behind another reads only when it reaches the head:
  // an earlier read would be a visibility verdict taken before waiting out the slower pushes.
  const atHead = queue.count === 0;
  queue.count += 1; queue.bytes += size;
  const early = atHead ? projectRemoteBotPush(payload, channel) : null;
  // Settled below in per-peer order; do not surface as unhandled meanwhile.
  early?.catch(() => undefined);
  queue.tail = queue.tail.then(async () => {
    const projected = await (early ?? projectRemoteBotPush(payload, channel));
    if (projected !== null && activeClient === client && (remoteInvokeLinkEpoch.get(dst) ?? 0) === linkEpoch && !isControllerRevoked(dst) && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) send(projected);
  }).catch(failed).finally(() => {
    queue.count -= 1; queue.bytes -= size;
    if (queue.count === 0 && botPushChecks.get(dst) === queue) botPushChecks.delete(dst);
  });
  botPushChecks.set(dst, queue);
  return queue.tail;
}

/**
 * Push payloads are shared by reference across every peer of one fan-out and
 * are not mutated after broadcast (batching already holds them by reference).
 * Remember their UTF-8 JSON size so each peer and each staging step does not
 * stringify the same event again.
 */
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

/** 只排队可由 session snapshot 对账、且不携带权限终态的会话域事件。 */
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

/** wire 输入 fail-closed：未知形状视为空能力集，并限制数量/长度避免撑大常驻 registry。 */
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

/** 远控 push 的紧凑重试预算:只在首发超 2MB 后使用,避免大 tool 输出反复打爆 relay 帧。 */
const REMOTE_PUSH_TEXT_BUDGET_CHARS = 160_000;
const REMOTE_PUSH_MAX_DEPTH = 8;
const REMOTE_PUSH_MAX_ARRAY_ITEMS = 80;
const REMOTE_PUSH_MAX_OBJECT_KEYS = 120;
const REMOTE_PUSH_TRUNCATED_TEXT = '[device-link truncated]';

/**
 * 需要对路径参数做收敛的 channel → args[0] 里的路径字段名。见 remote-workdir-guard。
 *
 * - `maker:create-session`:args[0].workingDir 决定 agent 在被控端哪个目录起进程。
 * - `worktree:create`:args[0].baseRepo 决定在被控端哪个仓库下执行 git worktree add,
 *   与 create-session 同口径收敛(worktree 路径本身由被控端从 baseRepo 派生,不受控制端指定)。
 *
 * `maker:fork` **不在此列**——其 invoke 签名是 `(sourceSessionId, messageClientId)`,没有
 * workingDir 参数(目录继承自源会话,即被控端自有目录),控制端无法借它指定任意路径,
 * 故无需(也无法)在此收敛。
 */
const PATH_GUARDED_CHANNELS: ReadonlyMap<string, 'workingDir' | 'baseRepo'> = new Map([
  ['maker:create-session', 'workingDir'],
  // 协同远端 Worker 指定本机目录时同口径收敛；不指定则由本机分配任务目录。
  [ORCA_REMOTE_WORKER_OPEN_CHANNEL, 'workingDir'],
  ['worktree:create', 'baseRepo'],
  ['worktree:sync-branch', 'baseRepo'],
  ['worktree:checkout', 'baseRepo'],
]);

/** host 注入的 workingDir 校验器(null = 未注入,放行;布尔返回值仅作旧测试兼容) */
let workingDirGuard: RemoteWorkingDirGuard | null = null;

/** Main injects the DB-backed sessions.source authorization check once ready. */
let remoteReviewInputGuard: RemoteReviewInputGuard | null = null;

/** 注入执行端点感知的目录校验器(register.ts 在 maker 就绪后接入)。 */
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

/** Empty invalidation only, scoped to the currently authorized shared provider. Never subscribe guests to owner topics. */
function notifyProviderShareCatalogChanged(providerId: string): void {
  invalidateSharedProviderCatalogCache();
  for (const peer of acceptedLinkControllers.keys()) {
    const catalogAccess = providerShareAccess?.catalogGuestAccess
      ? providerShareAccess.catalogGuestAccess(peer) : providerShareGuestAccess(peer);
    if (!isProviderSharePeer(peer) || catalogAccess?.providerId !== providerId) continue;
    sendPushBestEffort(peer, 'maker:provider:changed', {});
  }
}

/**
 * 受邀者被拒时在本机日志记下原因(同一对端、同一位置、同一原因每分钟最多一条)。对方只收到
 * 「暂时不可用」，排查「受邀者读不到模型」只能靠这里。
 */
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

/** The owner's browser reaches provider management through the settings relay. */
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
/** Registers one channel; null removes them all (runtime teardown). */
function setCloudPrivateInvokeHandler(handler: CloudPrivateInvokeHandler | null): void {
  if (handler) cloudPrivateInvokeHandlers.set(handler.channel, handler);
  else cloudPrivateInvokeHandlers.clear();
}
/** The same handler for the owner's browser, which CIS relays instead of DeviceLink. */
function getCloudPrivateInvokeHandler(channel: string): CloudPrivateInvokeHandler | undefined {
  return cloudPrivateInvokeHandlers.get(channel);
}

/** 组摘要只给同账号电脑：分享受邀者与共享任务访客是其他账号，看不到组内电脑。 */
function isSameAccountController(src: string): boolean {
  return !isProviderSharePeer(src) && !isSharedTaskPeer(src);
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

/** 从 args[0] 里取待收敛的路径字段(见 PATH_GUARDED_CHANNELS);取不到返回 null。 */
function extractGuardedPath(args: unknown[], field: 'workingDir' | 'baseRepo'): string | null {
  const o = args[0];
  if (o && typeof o === 'object' && typeof (o as Record<string, unknown>)[field] === 'string') {
    const dir = (o as Record<string, string>)[field];
    return dir.trim() ? dir : null;
  }
  return null;
}

let settingsPersist: RemoteSettingsPersist | null = null;

// SET_MODEL 需要把 runtime + DB 持久化放在同一把 session 锁内。handler 会在锁内
// 完成持久化后标记返回对象；dispatch 仍保留通用回流逻辑给其它 set-* 和
// 最小/旧 handler，但不得对已原子持久化的结果再写一次。WeakSet 标记不进 wire。
const settingsPersistedInsideHandler = new WeakSet<object>();

function markRemoteSettingPersistedInsideHandler(result: object): void {
  settingsPersistedInsideHandler.add(result);
}

function setRemoteSettingsPersist(fn: RemoteSettingsPersist | null): void {
  settingsPersist = fn;
}

/** set-* channel → 持久化的 session 字段名(args[0]=sessionId, args[1]=value)。 */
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
  // extraDirs 特例:set-extra-dirs handler 会按被控端 workingDir 校验、只应用 validation.valid,
  // 请求值 != 生效值(控制端选的路径在被控端常被拒或不存在)。必须持久化 handler 实际应用的子集
  // (其返回值),否则被控端 DB 会写进会话从未接受的目录,未来 resume 加载到不可用 extraDirs。
  // handler no-op(session 不在 / capability 不支持)时返回 undefined → 不持久化。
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
  // set-model 特例:可携带第 3 参 providerId(per-session 来源选择,见 register.ts SET_MODEL handler)。
  // 必须把它一并持久化进被控端 DB.provider_id,否则远程切来源只进了 runtime store、跨重启/resume 丢
  // (G2)。与被控端 handler 同语义:args[2]===undefined(老 2 参调用)不动 provider_id;string→写;
  // null/''→清除(回落默认路由)。写进 DB 后 mapper 自动带进 sessions:patched → 回流控制端镜像。
  if (channel === 'maker:set-model') {
    // 最终 Pi 窗口首次触发压力时，handler 返回结构化确认请求而非接受选择。
    // 此时 runtime 已回滚；通用回流也不得抢先把请求参数写进 DB。
    if (
      result !== null &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      ('contextWindowConfirmationRequired' in result ||
        'contextTokensForConfirmation' in result)
    ) {
      return;
    }
    // 同引擎重选的第二段带 host revision CAS。handler 返回 superseded 表示
    // 另一控制端已在两段之间更新过意图：runtime 未应用，DB 也必须同样不落
    // 这次请求参数，否则 sessions:patched 会把过期选择反向盖回控制端。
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
  // 其余 set-*(effort/permissionMode/fastMode)原样存储(不 clamp/转换),请求值 == 生效值,
  // 直接持久化请求值,避免给热路径加一次回读。被控端 DB 始终是单一真相源。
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
    // Preserve the protocol evidence before stripping execution details. Otherwise the
    // controller sees native Pi metadata but an unknown Codex/Claude route and prefers Pi.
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

/**
 * Mobile consumes the device-link provider catalog as an executable model list. Paid-only rows are
 * a Desktop upsell projection, not a cross-device model state: omit them and strip the v5-only
 * availability marker so both current and independently-updated legacy Mobile clients keep the
 * published provider model shape.
 */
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

/** Apply the same owner preferences as the picker before paying the transport cost. */
function projectVisibleModelList(
  value: unknown,
  providerId: string,
  agent: string,
  visibility: Record<string, boolean>,
): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((model) => {
    if (!model || typeof model !== 'object' || Array.isArray(model)) return [model];
    const { availability, ...legacyModel } = model as Record<string, unknown>;
    const visible = isModelVisible(
      visibility[`${agent}:${providerId}:${legacyModel.id}`],
      typeof legacyModel.defaultEnabled === 'boolean' ? legacyModel.defaultEnabled : undefined,
    );
    visibility[`${agent}:${providerId}:${legacyModel.id}`] = visible;
    return availability === 'requires_payment' || !visible ? [] : [legacyModel];
  });
}

/**
 * 隧道返回投影:`maker:provider:list` 只回「显示用」字段——先从 provider id / upstream
 * 解析非敏感 `logoKind`,再剥掉每个 provider 的 `routing` 执行字段(upstream /
 * authStrategy / 密钥策略 / 自定义供应商 endpoint 等)。执行细节(路由 / 密钥)不出被控端
 * (控制端只渲染、不执行,见设计文档 D3),但用户重命名 preset 后手机仍能按 logoKind 展示
 * 正确品牌。Fast 显隐由控制端从隧道带来的 `models[agent].supportsFastMode` 现查；
 * 模型显示 override 快照同样属于非敏感展示状态，需随目录投影给控制端。
 * 其它通道原样返回。
 */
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
        ...(errorMsg !== undefined ? { errorMsg } : {}),
        ...(row.prCheckDiagnosis !== undefined ? { prCheckDiagnosis: row.prCheckDiagnosis } : {}),
        ...(row.missingPlugin !== undefined ? { missingPlugin: row.missingPlugin } : {}),
      } : {}),
    } : {}),
  };
}

/**
 * Opt-in compact projection before tunnel serialization for `maker:schedule:list-sidebar-index-runs`:
 * strips sidebar-unused host fields and bounds oversized error messages while keeping
 * running/unread/failure-notice semantics intact. Legacy callers without `{ compact: true }`
 * keep the existing full payload (still protected by `capScheduleSidebarIndexForTunnel`).
 */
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

/** 侧栏索引过胖时裁掉最旧 run，避免 4MB 传输上限导致算完发不出去再重打 DB。 */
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
  // 存储层把未读旧 run 放前面、最新映射放最后。超限时保尾部，侧栏归属仍在。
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

function projectInvokeResultForTunnel(
  channel: string,
  result: unknown,
  supportsFullLogoKinds = false,
  args: readonly unknown[] = [],
  sameAccountController = false,
): unknown {
  result = encodeModelSpeedPayload(channel, result);
  // Opt-in only: legacy/desktop controllers still receive complete runtime capabilities.
  // Home only needs run state; repeating the model catalog per runtime blocks slow links.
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
        ...(typeof row.activityStartedAtMs === 'number' ? { activityStartedAtMs: row.activityStartedAtMs } : {}),
        ...(typeof row.activityLastActivityAtMs === 'number' ? { activityLastActivityAtMs: row.activityLastActivityAtMs } : {}),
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
  // Opt-in projection before tunnel serialization: binding badges never need prompts,
  // scripts or execution config. Calls without this option keep the full list contract.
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
      // 保留来源，让控制端归档确认区分可删的用户自动化与不可删的仓库/项目自动化。
      ...(row.source === 'user' || row.source === 'project' || row.source === 'bot'
        ? { source: row.source }
        : {}),
      // 保留运行模式与旧控制端兼容；当前归档提醒包含持续会话，运行时恢复原普通任务。
      ...(row.persistentSession === true ? { persistentSession: true } : {}),
    }));
  }
  // Opt-in directory summary projection before tunnel serialization: thousands of automations
  // with multi-KB prompts / preRunHooks can otherwise exceed MAX_TRANSPORT_MESSAGE_BYTES (4 MiB).
  // Calls without `{ summaryOnly: true }` keep the full list contract unchanged.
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
    // New hosts stamp every allowed object-form read. Keeping the original
    // object spread here preserves existing fields and never adds private
    // share fields: provider-share projection scrubs before this point.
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
    const rest = { ...p };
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
    // 「允许被远程调用」只是标记、不裁剪目录：远程控制与手机仍要看到全部供应商，
    // 只有远程 Agent 的选择入口按它筛选。只放行布尔值。
    delete rest.remoteInvocationEnabled;
    if (typeof p.remoteInvocationEnabled === 'boolean') rest.remoteInvocationEnabled = p.remoteInvocationEnabled;
    // 「运行于」是这台电脑自己的偏好，不给其他电脑。
    delete rest.runLocation;
    // Only narrow host overrides may supersede brand inference: Cindy AI's identity glyph and,
    // for this account's own devices only, the enterprise artwork set by the main process
    // (organizationProviderLogo.ts). Shared-task guests and provider-share guests are other
    // accounts; the artwork would reveal the owner's organization.
    const logoKind = p.id === 'xd' && p.logoKind === 'xd'
      ? 'xd'
      : sameAccountController && p.source === 'organization' && p.logoKind === 'openai-spectrum'
      ? 'openai-spectrum'
      : sameAccountController && supportsFullLogoKinds && p.source === 'user' && isProviderConnectionIcon(p.logoKind)
      ? p.logoKind
      : typeof p.id === 'string'
        ? resolveProviderLogoKind(p.id, p.routing as ProviderLogoRouting | undefined)
        : null;
    // Other pre-existing values remain untrusted.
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
    const visibility = modelVisibilityOverrides ?? {};
    rest.models = projectModelsForController(p.models, providerId, visibility);
    // Media uses the same preference key as the host visibility snapshot.
    const mediaAgent = Array.isArray(p.agents) && typeof p.agents[0] === 'string'
      ? p.agents[0] : 'claude-code';
    for (const field of ['imageModels', 'videoModels', 'audioModels', 'embeddingModels'] as const) {
      if (Array.isArray(p[field])) rest[field] = projectVisibleModelList(p[field], providerId, mediaAgent, visibility);
    }
    // A display-only capability survives route redaction. Never forward a stored hint.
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
  // New hosts advertise the optional directory budget. Consumers deduct their
  // own read time once; an existing shorter upstream remainder wins. Older
  // controllers ignore this additive field.
  const continuity = readProviderMetadataContinuity(r);
  return {
    providers,
    ...(sameAccountController && Array.isArray(r.deferredProviderIds) ? { deferredProviderIds: r.deferredProviderIds } : {}),
    ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
    ...(Array.isArray(r.providerOrder) ? { providerOrder: normalizeProviderOrder(r.providerOrder) } : {}),
    providerContinuity: continuity ?? { stale: false, remainingMs: PROVIDER_METADATA_TRUST_MS },
  };
}

/** 持有 client 的引用(转发 push 用);wireInboundDispatch 或独立守护进程桥接入时设置。 */
let activeClient: PeerLinks | null = null;
let embeddedClient: PeerLinks | null = null;
let daemonBridgeClient: PeerLinks | null = null;

/**
 * presence「显式离线」判据(index.ts 接线,那里持有权威 presence 视图):返回 true
 * 仅当**当代** presence 明确宣告该设备离线;未知一律返回 false —— fail-open,不把
 * 恢复窗口的首发拦死(判据刻意不跨连接代记忆,理由见 index.ts 的同名函数注释)。
 *
 * outbox **全量** flush 据此跳过注定 DEVICE_OFFLINE 的盲发:relay 在线时全量轮每
 * REMOTE_INVOKE_RESULT_OUTBOX_RETRY_MS(500ms)跑一次,对 presence 已明说离线的
 * 控制端就是 2 帧/秒的稳定无效出站,一直持续到 TTL 出清——只喂 relay 聚合背压
 * (2026-08-08 事故的第四层失效面,见 docs/dev-rules/remote-and-mobile-adaptation.md)。
 * 条目保留不丢,恢复由该控制端 link-open 触发的定向 flush
 * (flushRemoteInvokeResultOutbox(src),不受本门禁约束)与 presence 翻回 online 后的
 * 全量轮接棒。
 */
let presenceOfflineCheck: ((deviceId: string) => boolean) | null = null;

function setDispatchPresenceOfflineCheck(
  check: ((deviceId: string) => boolean) | null,
): void {
  presenceOfflineCheck = check;
}

/**
 * 门禁的唯一不变量:**只在 relay 确定路由不到时抑制发送**;同代内任何比 presence
 * 更新的可达证据都必须让位给发送(fail-open),且该证据不得跨连接代存活。
 *
 * 这里的「更新的证据」就是 `acceptedLinkControllers`——它记录「link-accept 已成功、
 * 尚未显式 close」的控制端,而它的增删边正好覆盖两侧:link-accept 成功即加入
 * (那一刻 relay 确实路由到了它),link-close / 撤权 / presence 宣告离线
 * (handleControllerOffline)/ teardown 立刻移除。于是「有 accepted link」天然表示
 * 「已建链,且 presence 此后没有再说它离线」——不需要任何新状态或时间戳,证据由
 * 权威源自己回收。
 *
 * 它关掉的具体缺口(codex review,同族第 3 次):presence 在同一代内滞后停留在
 * false、控制端已 link-open 回归时,定向 flush 的首发若被 BACKPRESSURE 打回,末尾
 * 排的重试是**无参全量轮**、丢掉 onlySrc 证据,于是这个已建链的 peer 会被持续跳过
 * 到 presence 更新或 TTL 丢结果。判据里带上 accepted link 后,那一轮直接 fail-open。
 */
function isKnownUnroutable(deviceId: string): boolean {
  if (!presenceOfflineCheck?.(deviceId)) return false;
  return !acceptedLinkControllers.has(deviceId);
}
let onControllersChanged: ControllersChangedListener | null = null;
let onRemoteInvokeBusyChanged: RemoteInvokeBusyChangedListener | null = null;
let inFlightRemoteInvokeCount = 0;
const REMOTE_INVOKE_IN_FLIGHT_LIMIT = 64;
/** Host DB admission is independent of whether a read can share an in-flight snapshot. */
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
  'maker:schedule:list-sidebar-index-runs',
  // 用量历史跨设备合并:其它电脑周期性增量拉取本机全量用量行,属后台同步。
  'maker:usage:device-rows',
]);
/** Include pre/post authorization and cached delivery, not only the IPC handler. */
function withRemoteDbAdmission<T>(channel: string | undefined, fn: () => T): T {
  return channel && BACKGROUND_REMOTE_INVOKE_CHANNELS.has(channel) ? runAsBackgroundDbRpc(fn) : fn();
}
/** 隧道回包必须低于 4MB 传输上限与 per-controller 4MB 准入；2MB 给 envelope 留余量。 */
const REMOTE_SCHEDULE_INDEX_MAX_BYTES = 2 * 1024 * 1024;
/**
 * Keep one slow controller from consuming the entire target-device budget.
 * The global limit still protects the host, while this per-controller slice
 * guarantees admission for other linked controllers.
 */
const REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT = 16;
/**
 * Interactive writes (send / steer / stop / answer, see isInteractiveInvoke) may exceed the
 * message limits by this much. A controller that fills its slice with history and list
 * reads otherwise gets BACKPRESSURE on the one request its user is waiting for, and the
 * ≥2 s controller retry turns a 0.5 s round trip into several seconds. Byte limits are not
 * relaxed: an interactive request is small, and bytes are what protect the host.
 */
const REMOTE_INVOKE_INTERACTIVE_EXTRA_PER_CONTROLLER = 2;
const REMOTE_INVOKE_INTERACTIVE_EXTRA_GLOBAL = 4;
/**
 * Coalesced waiters join an existing in-flight listing read without starting a new
 * handler execution, so a full execution queue (16/64) must not reject them.
 * Waiters still stay strictly bounded per flight, per controller, and globally
 * (aligned with outbox fan-out limits) and always remain subject to the shared
 * per-controller / global byte limits.
 */
const REMOTE_INVOKE_COALESCED_WAITERS_PER_FLIGHT_LIMIT = REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT - 1;
const REMOTE_INVOKE_COALESCED_WAITERS_PER_CONTROLLER_LIMIT = REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_LIMIT;
const REMOTE_INVOKE_COALESCED_WAITERS_GLOBAL_LIMIT = REMOTE_INVOKE_IN_FLIGHT_LIMIT;
const REMOTE_INVOKE_IN_FLIGHT_BYTES = 16 * 1024 * 1024;
const REMOTE_INVOKE_IN_FLIGHT_PER_CONTROLLER_BYTES = 4 * 1024 * 1024;
/**
 * File blocks on the Agent-Net session (`stream-rpc` uploads, `stream-read`, see isFilePeerStreamTransfer) may exceed the
 * per-controller byte slice by this much. An upload keeps PEER_ATTACHMENT_STREAM_WINDOW (3) blocks of 1 MiB in flight, each
 * about 1.4 MB as base64: the third one alone crossed 4 MiB and the whole upload failed with BACKPRESSURE (2026-11-17 review).
 * One upload per peer connection at a time, so this stays bounded; the global byte limit is unchanged.
 */
const REMOTE_INVOKE_FILE_BLOCK_EXTRA_PER_CONTROLLER_BYTES = 4 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_CACHE_LIMIT = 128;
const REMOTE_INVOKE_RESULT_CACHE_BYTES = 16 * 1024 * 1024;
/** 本地发送背压时保留已执行结果；与 transport pending 分层且同样严格有界。 */
const REMOTE_INVOKE_RESULT_OUTBOX_LIMIT = 64;
const REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_LIMIT = 16;
const REMOTE_INVOKE_RESULT_OUTBOX_BYTES = 16 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_OUTBOX_PER_CONTROLLER_BYTES = 4 * 1024 * 1024;
const REMOTE_INVOKE_RESULT_OUTBOX_RETRY_MS = 500;
/**
 * 已挂载 `onPeerSendProgress` 事件通知时的保守兜底扫表间隔（3s）：
 * 可靠缓冲满（`reliable transport buffer is full`）或发送背压后，正常投递由
 * ACK / 窗口释放事件在微任务内立即定向触发，不再以 500ms 盲目自旋；定时扫表仅
 * 兜底静默排空（如原生 socket buffer 无 ACK 排空）与条目 TTL 过期清理。
 */
const REMOTE_INVOKE_RESULT_OUTBOX_FALLBACK_SWEEP_MS = 3_000;
/**
 * relay 离线期间 outbox 不再按 500ms 盲自旋(每轮对每个 peer trySend → 必然抛
 * NOT_CONNECTED,空转最长两分钟、日志噪音掩盖真问题):离线时只按慢节奏做 TTL
 * 出清,真正的投递由事件驱动 —— ws-online 全量 flush(index.ts 接线)、link-open /
 * subscribe 定向 flush(已有)。
 */
const REMOTE_INVOKE_RESULT_OUTBOX_OFFLINE_SWEEP_MS = 5_000;
/** 默认远程调用客户端等待预算(缺省 30s;无超时覆盖的 channel 用此值,与 allowlist 注释一致)。 */
const DEFAULT_REMOTE_INVOKE_CLIENT_WAIT_MS = 30_000;
const REMOTE_INVOKE_MAX_CLIENT_WAIT_MS = Math.max(
  DEFAULT_REMOTE_INVOKE_CLIENT_WAIT_MS,
  ...Object.values(INVOKE_TIMEOUT_OVERRIDES_MS),
  ...ACTION_INVOKE_TIMEOUTS_MS,
);
/** 再保留一轮同等重连窗口后才放弃无人等待的回包(全局上限;逐条按 channel 收窄)。 */
const REMOTE_INVOKE_RESULT_OUTBOX_MAX_AGE_MS = REMOTE_INVOKE_MAX_CLIENT_WAIT_MS * 2;

/**
 * outbox 条目的逐 channel 保留时长:控制端对该 channel 的等待预算(两端共享
 * INVOKE_TIMEOUT_OVERRIDES_MS,缺省默认预算)× 2(再留一轮重连窗口),封顶全局上限。
 * 控制端超时后不会再认领旧 requestId 的回包(重发用新 id),listing 类回包在
 * 弱网时段最多占 outbox 两分钟纯属浪费配额;长任务 channel(60s 预算)自动保留
 * 更久。控制端可能配置更短的超时(mobile 15s),推断值只偏保守、不早丢。
 */
function outboxEntryMaxAgeMs(channel: string | undefined, args?: unknown[]): number {
  return Math.min(remoteInvokeClientBudgetMs(channel, args) * 2, REMOTE_INVOKE_RESULT_OUTBOX_MAX_AGE_MS);
}
/**
 * 控制端对这次调用的等待预算:与桌面控制端同一个 resolver(带 args),所以任务复制
 * estimate/receive 这类按动作区分的预算在被控端的 orphan 与 outbox 两处同样生效。
 */
function remoteInvokeClientBudgetMs(channel: string | undefined, args?: unknown[]): number {
  return (
    (channel && resolveRemoteInvokeTimeoutMs(channel, args, 'desktop')) ||
    DEFAULT_REMOTE_INVOKE_CLIENT_WAIT_MS
  );
}
/**
 * ipcMain handler 没有统一 AbortSignal，不能在 30s 客户端超时时假装取消副作用。
 * 这里只在远超控制端等待窗后回收本地 bookkeeping；底层 Promise 仍带 catch 并允许自行收尾。
 */
const REMOTE_INVOKE_ORPHAN_TIMEOUT_MS = REMOTE_INVOKE_MAX_CLIENT_WAIT_MS * 2;
/**
 * 逐 channel 收窄(codex P2):orphan 截止时间按「该 channel 的控制端等待预算 × 2」取,
 * 被全局上限(REMOTE_INVOKE_ORPHAN_TIMEOUT_MS)封顶,与 outboxEntryMaxAgeMs 同款。
 * 否则 maker:compact-session 的 11min 覆盖会把全局 orphan 拉高到 22min——任何挂起的
 * 默认 30s handler 都会占满 controller 的 in-flight 配额整整 22 分钟,后续远程控制
 * 动作看起来卡住(BACKPRESSURE)。
 */
function remoteInvokeOrphanTimeoutMs(channel: string | undefined, args?: unknown[]): number {
  return Math.min(remoteInvokeClientBudgetMs(channel, args) * 2, REMOTE_INVOKE_ORPHAN_TIMEOUT_MS);
}
const completedRemoteInvokeResults = new Map<string, CachedRemoteInvokeResult>();
let completedRemoteInvokeResultBytes = 0;
const inFlightRemoteInvokeResults = new Map<string, InFlightRemoteInvoke>();
let inFlightRemoteInvokeBytes = 0;
let inFlightCoalescedWaiterCount = 0;
const remoteListingFlights = new Map<string, InFlightRemoteInvoke>();
const remoteInvokeResultOutbox = new Map<string, QueuedRemoteInvokeResult>();
let remoteInvokeResultOutboxBytes = 0;
let remoteInvokeResultOutboxCoalescedWaiterCount = 0;
let remoteInvokeResultOutboxTimer: ReturnType<typeof setTimeout> | null = null;
let remoteInvokeResultOutboxTimerDelayMs = 0;
let remoteInvokeResultOutboxFastTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前已通过 wireInboundDispatch 挂载 onPeerSendProgress 事件驱动的 client。 */
let outboxProgressClient: PeerLinks | null = null;
const pendingOutboxProgressPeers = new Set<string>();
let outboxProgressMicrotaskScheduled = false;
/** 显式 link-close/撤权世代；旧世代仍在执行的 IPC 完成后不得把结果送进新链路。 */
const remoteInvokeLinkEpoch = new Map<string, number>();
/** 这个分发器（进程里的这一份）与整体清空的次数：见 remoteInvokeEpoch。 */
const remoteInvokeInstance = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
let remoteInvokeClearGeneration = 0;
/**
 * 专用远程终端授权代次：每次关闭「允许远程终端」（或整机远控关闭/清空）递增。
 * 即使随后重新开启，旧代次产出的终端回包（含缓存命中与背压重发）与待发实时输出推送均失效；
 * 写入（write）等无输出回包的副作用去重记录仍保留。
 */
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
      // 必须替换队列项对象引用：若此前已有挂起的异步 bot 授权回调持有旧对象与旧成功回包，
      // 替换引用后其对象身份检查会立即失效，不会在关后重开时误发旧回包。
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
/**
 * 这台对这个控制端的请求去重记忆是哪一份：进程重启、整体清空（登出、关远程控制）、对它的清空（永久关链、撤权）都会变。Agent-Net
 * 会话的链路回复带上它（packages/agent-net/src/session/sessionLinks.ts），控制端断线后用原请求号再发之前比一下：变了就说明这里已经不记得那次请求，
 * 再发可能重复执行，不再发（和原来一样报「可能已执行」）。Device Link 的链路回复不带。
 */
function remoteInvokeEpoch(deviceId: string): string {
  return `${remoteInvokeInstance}.${remoteInvokeClearGeneration}.${remoteInvokeLinkEpoch.get(deviceId) ?? 0}`;
}
/** Controllers that have demonstrated topic-subscription support in this process/account epoch. */
const topicSubscriptionControllers = new Set<string>();
/** 已成功 accept、尚未显式 close 的控制端；可无 active topic(现代重连等待 subscribe)。 */
const acceptedLinkControllers = new Map<string, {
  connection: PeerLinks;
  epoch: number;
  generation: number;
  background: boolean;
  catalogInvalidations: boolean;
  githubPluginOrigin: boolean;
  /** The same-account link-open (request id and payload) this link answered; a repeated copy does not reset it. */
  openKey?: string;
  /** Cross-instance global revocation version observed when this ordinary link was admitted. */
  admittedControlRevocationVersion?: number;
  /** Cross-instance per-controller revocation version observed when this ordinary link was admitted. */
  admittedDeviceRevocationVersion?: number;
  pendingCatalog?: LatestStatePushStage;
  pendingPluginCatalog?: LatestStatePushStage;
}>();

const CONTROLLER_RETAINED_VERSION_LIMIT = 4096;
/**
 * Tracks the revocation versions `{ control, device }` under which an ordinary peer's
 * retained reconnect state (remembered topics, offlinePushQueue, remoteInvokeResultOutbox,
 * completed invoke dedup, history view deltas) was last admitted. Unlike
 * `acceptedLinkControllers`, entries survive ordinary disconnect (`deactivateControllerState`)
 * and are cleared only on explicit purge (`purgeRevokedController`) or global teardown
 * (`dropAllControllers`), so an offline peer reconnecting after a cross-instance revoke->restore
 * cannot flush pre-revocation backlog.
 */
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

/** A new acceptance after deactivation cannot revive work from the old link. */
function captureInboundController(peer: string): () => boolean {
  const link = acceptedLinkControllers.get(peer);
  return () => !!link && acceptedLinkControllers.get(peer) === link && !!activeClient &&
    connectionOf(activeClient, peer) === link.connection &&
    link.connection.getConnectionEpoch() === link.epoch &&
    link.connection.getPeerLinkGeneration(peer) === link.generation;
}
/**
 * 当前 active controller 所属的 relay connection generation。
 * DEVICE_OFFLINE 事件带 generation，旧 socket 的迟到事实不能清掉新链路。
 */
const controllerConnectionEpochByDevice = new Map<string, number>();
/** 同一 relay connection 内最近一次成功接受的 controller link 代次。 */
const controllerLinkGenerationByDevice = new Map<string, number>();
/**
 * relay presence 按 server 盖章的 deviceId 提供设备数据库展示名。它比控制端在
 * link-open / subscribe 里自报的主机名更权威，用于让被控提示与设备列表一致。
 * 仅作展示，不参与任何授权判断；账号 / 链路边界由 host 显式清空。
 */
const controllerDisplayNameByDevice = new Map<string, string>();
/** 控制帧自报名称仅作数据库展示名缺失时的兼容回退。 */
const reportedControllerNameByDevice = new Map<string, string>();
/** 旧 relay presence 主机名：最后一级回退，与自报名同生命周期，供被控浮窗读取。 */
const fallbackControllerNameByDevice = new Map<string, string>();
let onSessionsSubscribed: SessionsSubscribedListener | null = null;
let readSessionTextSnapshot: ((sessionId: string) => unknown | null) | null = null;

function setSessionTextSnapshotReader(reader: typeof readSessionTextSnapshot): void {
  readSessionTextSnapshot = reader;
}

// Ordinary same-account inbound links only; shared/provider guests never notify.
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

/** 承载这个控制端的连接:跨账号控制端可能在独立的官方连接上,状态不能看主连接。 */
function connectionOf(client: PeerLinks, peer: string): PeerLinks {
  return client.connectionFor?.(peer) ?? client;
}

/** Data only: an existing authenticated direct path can outlive its signaling socket. */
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

/**
 * `sameLink`：client 只原样重发了这条入站链路的 accept（重复的同一 link-open），且连接与连接代次都没变。入站链路没换，只把
 * 记录的链路代次原位更新（互控时出站 accept 也推进它），不换记录，保留待发的目录状态，已捕获的守卫照常有效。
 */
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
  // Learn authority from link-open only. A generic subscribe cannot attest a Host-origin write.
  const githubPluginOrigin = capabilities.includes(GITHUB_PLUGIN_ORIGIN_CAPABILITY);
  const generation = connection.getPeerLinkGeneration?.(deviceId) ?? 0;
  if (sameLink && previous?.connection === connection && previous.epoch === (epoch ?? 0)) {
    previous.generation = generation;
    return;
  }
  if (!previous || previous.connection !== connection || previous.epoch !== (epoch ?? 0) ||
      previous.generation !== generation || previous.background !== background ||
      previous.catalogInvalidations !== catalogInvalidations || previous.githubPluginOrigin !== githubPluginOrigin) {
    previous?.pendingCatalog?.dispose();
    previous?.pendingPluginCatalog?.dispose();
    acceptedLinkControllers.set(deviceId, { connection, epoch: epoch ?? 0, generation, background, catalogInvalidations, githubPluginOrigin });
  }
}

/**
 * presence 设备名变化(含设置页重命名)时更新展示真相；已有活跃订阅立即重发
 * controlled-state，让横幅不用等下一次 subscribe / 重连才改名。
 */
function setControllerDisplayName(deviceId: string, name: string): void {
  const normalized = normalizeControllerName(name);
  if (normalized) {
    if (controllerDisplayNameByDevice.get(deviceId) === normalized) return;
    controllerDisplayNameByDevice.set(deviceId, normalized);
  } else {
    controllerDisplayNameByDevice.delete(deviceId);
    // An explicit clear also retires the legacy host name, matching the banner.
    fallbackControllerNameByDevice.delete(deviceId);
  }
  const displayName = normalized
    ?? reportedControllerNameByDevice.get(deviceId)
    ?? deviceId.slice(0, 8);
  if (subscriptions.updateControllerMetadata(deviceId, displayName)) syncForwarding();
}

/**
 * 旧 relay presence 的主机名只刷新当前横幅，不进入数据库名或控制帧自报名缓存。
 * 已有权威名或链路自报名时保持原优先级；断链后 metadata 随订阅一起失效。
 */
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

/** 与被控横幅同一优先级的控制端展示名；未知时返回 undefined，由调用方决定兜底。 */
function getControllerDisplayName(deviceId: string): string | undefined {
  return (
    controllerDisplayNameByDevice.get(deviceId)
    ?? reportedControllerNameByDevice.get(deviceId)
    ?? fallbackControllerNameByDevice.get(deviceId)
  );
}

/** 账号切换 / 链路 teardown 时清空 presence 展示名，避免串到下一段身份。 */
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

function getUpdateRelaunchControllers(): ActiveController[] {
  return remoteExecutionTracker.mergeControllers(
    subscriptions.getUpdateRelaunchControllers(),
    (deviceId) => resolveControllerName(deviceId, undefined) ?? deviceId.slice(0, 8),
  );
}

function hasInFlightRemoteInvokes(): boolean {
  return inFlightRemoteInvokeCount > 0;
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

// ─── 会话活动出站整流(latest-wins 键控暂存) ────────────────────────────
//
// sessions:activity 是纯状态镜像:同一会话只有**最新值**有意义。把每个事件帧
// 直接塞进 per-peer 可靠传输窗口会在 replay/爆发时占满窗口,
// 把 subscribe 的 invoke-result(控制端判定被控端存活的唯一凭据)挤到饿死——
// v0.1.26 线上:一毫秒 76 帧 replay → 回包排不进窗口 → 手机 15s 超时重订阅 →
// 每次重订阅再触发一轮 replay,拥塞自放大。这里按 (控制端, sessionId) 键控暂存,
// 只保留最新值,并在窗口占用超过软上限时停止灌入、退避重试:爆发量从
// O(事件数) 收敛到 O(会话数),窗口始终给控制面帧留余量。
const SESSION_ACTIVITY_STAGE_MAX_KEYS = 512;
const SESSION_ACTIVITY_DRAIN_RETRY_MS = 250;
/** 可靠窗口软上限:活动镜像最多占半窗,剩余留给 invoke-result 与其它推送。 */
const SESSION_ACTIVITY_WINDOW_SOFT_CAP = Math.floor(MAX_TRANSPORT_REASSEMBLIES / 2);

// Queue maps are authoritative. A delayed check must see every currently
// owned queue, including replacements that arrived after it was scheduled.
const canRecoverPushStage = new WeakMap<object, () => boolean>();

function canSendStagedPush(client: PeerLinks, dst: string): boolean {
  return client.canSendPush?.(dst, () => {
    if (activeClient !== client || isScopedPeer(dst)) return false;
    const settings = readDeviceLinkSettings();
    if (!settings.remoteControlEnabled || settings.revokedControllers.includes(dst)) return false;
    const link = acceptedLinkControllers.get(dst);
    const stages = [sessionActivityStages.get(dst), sessionPatchStages.get(dst), scheduleEventPushStages.get(dst),
      latestStatePushStages.get(dst), link?.pendingCatalog, link?.pendingPluginCatalog, sessionSyncStages.get(dst)];
    return stages.some(stage => stage !== undefined && canRecoverPushStage.get(stage)?.() === true);
  }) !== false;
}

function canSendSessionState(dst: string): boolean {
  return !!activeClient && canUsePeerDataPath(activeClient, dst)
    && canSendStagedPush(activeClient, dst)
    && (typeof activeClient.getReliableSendQueueDepth !== 'function'
      || activeClient.getReliableSendQueueDepth(dst) < SESSION_ACTIVITY_WINDOW_SOFT_CAP);
}

/** Authorization can yield while another channel fills the same peer's window. */
function sendSessionState(dst: string, channel: string, payload: unknown, ownerStamp?: PushOwnerStamp): void {
  if (!canSendSessionState(dst)) throw new DeviceLinkError('BACKPRESSURE', 'peer state window full');
  if (ownerStamp === undefined) activeClient!.sendPush(dst, channel, payload);
  else activeClient!.sendPush(dst, channel, payload, ownerStamp);
}

/**
 * `maker:event` 微批(per-(控制端, sessionId) 累积,与 activity staging 同骨架但
 * 语义相反:activity 是状态镜像只留最新值,事件流是有序流,批内**全部保留**)。
 *
 * 为什么要它:activity 整流(#1401)、拥塞取舍(#2167)、重连冷却(#2185)都不减少
 * **出站帧数**——agent 长思考期间 maker:event 仍是每事件一帧,2026-08-08 线上单
 * 毫秒 119 帧、8-07 单小时 5168 次 BACKPRESSURE,聚合速率还招来 relay 1013 断连。
 * 批把「每事件一帧」压成「每窗口一帧」,直接砍掉这条链路的源头流量。
 *
 * ── 顺序不变量与它的代价(review 四轮收敛的结论)────────────────────────────
 *
 * 批天然引入一条「延迟发送」旁路,而同会话的其它 session-scoped 推送走「立即
 * 发送」主路。只要缓冲能跨越一次失败继续存在,两条路径的相对顺序就无法用局部
 * 补丁保证——review 四轮从四个不同时序切入,全是这同一件事:交错 push 直发、
 * activity 分支提前 continue、断线积压 drain 先于旧批、退避期大批被拒而小终态
 * 帧通过。前三轮各补一处,第四轮证明补丁修不完。
 *
 * 所以这里**去掉了退避重试**,换成一条强不变量:
 *
 *   **缓冲的生命周期不跨越任何一次发送失败。** flush 返回时缓冲一定为空——整批
 *   发出、逐帧降级发出、或(逐帧也注定失败时)直接丢弃,三条出路都不保留状态。
 *
 * 于是「同会话有待发批」这个状态只存在于「窗口内、且尚未尝试发送」的区间,
 * 收口点(flushMakerEventBatchesForSessionPush)一次调用即可保证清空,顺序问题
 * 整族消失,而不是每轮补一个新场景。
 *
 * 降级本身也要收敛,否则它就是本 PR 要消掉的那个洪峰的复刻(review P1):逐帧
 * 只在**可能成功**时才做(判据见 shouldDegradeBatchToPerFrame——只有 relay 离线是
 * 恒不可能),切片内每条都试但逐帧日志静默,成败聚合成一条(账本见
 * MakerEventBatchFlushOutcome,那里记了这个洪峰判据三轮收敛的全过程)。
 *
 * 代价与为什么可接受:拥塞时不再保留事件等窗口恢复。但那本来不是本 PR 的目标
 * (常态减帧才是),而拥塞时的取舍是 #2167 的职责——降级后的逐帧发送正好落回
 * 它的可驱逐档语义。删掉退避同时也删掉了它带来的全部复杂性(段滞留、闸门、
 * 重连清位),这是缩回原始范围,不是新增机制。
 *
 * **已知且刻意接受的代价:窗口正好跨在断线时刻上的那 ≤120ms 事件不进可靠 pending**
 * (review 同族第 3 次点到,不要再改成"离线时保留批"):逐帧世界里它们在产生瞬间就
 * 被 sendPush 收进 pending,而 pending 是跨连接世代保留的
 * (client.resetLinkStateForReconnect),link 重建后按原 seq 重放;批世界里它们还在
 * 窗口内,flush 撞上 NOT_CONNECTED 即丢。三条理由说明不值得为它引机制:
 *  1. 那批 pending 也不一定活得下来 —— replayPending 前会先 dropDiscardablePendingPrefix
 *     丢掉队头连续的可丢弃前缀,而长思考期间队头恰恰就是 push,常见形态下逐帧世界
 *     同样一条不剩;活下来的场景是队头压着 live invoke/invoke-result 的那一种。
 *  2. 净账反而是赚的:pending 窗口是 64 **条消息**(MAX_TRANSPORT_PENDING_MESSAGES)。
 *     批把 64 条事件压进一条消息,同一个窗口能装的事件量提高到 64×64 —— 断线时可
 *     恢复的历史深度是逐帧世界的几十倍,代价是尾部 ≤120ms。
 *  3. 唯一的补法(离线时保留批到重连收口)会把"缓冲跨越发送失败继续存在"重新引进来,
 *     那是上面四轮顺序 bug 的同一个根因;而且离线可能持续几分钟,保留就必须配上限与
 *     淘汰策略——那是新机制,不是本 PR 的范围。push 的恢复语义一直是重连后 resync
 *     补偿(#1375),不是逐帧重放。
 */
const MAKER_EVENT_BATCH_WINDOW_MS = 120;
/** 单批事件数上限:到量立即 flush(不等窗口),避免长思考把一帧撑得过大。 */
const MAKER_EVENT_BATCH_MAX_EVENTS = 64;
/**
 * 单批字节上限(估算值,到量立即 flush)。刻意远小于可靠传输单消息上限
 * (MAX_TRANSPORT_MESSAGE_BYTES 4MB / 64 片 × 128KB):批的目的是减少帧数,
 * 不是制造需要分片的大帧——分片会把一帧放大成多帧,反噬本次优化。
 */
const MAKER_EVENT_BATCH_MAX_BYTES = 256 * 1024;

const makerEventBatchStages = new Map<string, MakerEventBatchStage>();

// Bound live traffic before it enters the shared socket FIFO. Only opt-in
// controllers can repair skipped deltas from the authoritative in-flight block.
const MAKER_EVENT_WINDOW_SOFT_CAP = 16;
// Recheck the existing repair stage promptly after the window drains. Waiting
// two seconds here also suppresses healthy later deltas for those two seconds.
// The peer/window gates still run before reading or sending any snapshot.
const SESSION_SYNC_RETRY_MS = 250;
// Keep the original pacing when reading/admitting a snapshot actually fails:
// socket bytes or the authorization queue can be full even below the soft cap.
const SESSION_SYNC_FAILURE_RETRY_MS = 2_000;
// Internal to this hop. Remote providers may have measured the sample on a
// different computer before it reached this broadcaster.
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

/** Account for time spent in this hop's offline queue and event batch. */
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
    // Flushing an older batch may have re-armed the fast check. A subsequent
    // admission failure must retain the original, slower retry interval.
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
      // Enqueue older staged deltas before the captured snapshot, then later deltas.
      // All three use the same per-peer DB authorization queue before wire delivery.
      flushMakerEventBatchesForSession(dst, sid);
      try {
        const snapshot = readSessionTextSnapshot?.(sid);
        const payload = {
          ...(snapshot && typeof snapshot === 'object' ? snapshot : {}),
          sessionId: sid,
          // Text-only loss is repaired by this snapshot. Re-reading the same
          // large DB page on every dropped delta would recreate the congestion.
          // Once the block is sealed, history becomes the recovery authority.
          resyncRequired: stage.sessions.get(sid) === true || !snapshot,
        };
        const ownerStamp = broadcastTap.getSafeDataOwnerPushStamp?.();
        let admissionFailed = false;
        sendBotCheckedPush(dst, SESSION_SYNC_CHANNEL, payload,
          (projected) => {
            if (activeClient && subscriptions.controllerHasTopic(dst, `session:${sid}`)) {
              activeClient.sendPush(dst, SESSION_SYNC_CHANNEL, projected, ownerStamp);
              // Admission is not delivery/ACK. Log once per admitted repair,
              // never per retry or token, and never include the snapshot body.
              log.debug(`session sync repair admitted to=${shortId(dst)}`
                + ` session=${shortId(sid)} stageAgeMs=${Date.now() - stage.startedAt}`
                + ` resyncRequired=${payload.resyncRequired}`);
            }
          },
          () => {
            admissionFailed = true;
            // A late authorization failure may belong to an already drained
            // stage. Preserve a newer stage's fast timer while merging the work.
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

/** Merge only adjacent deltas whose complete non-text payload is identical. */
function coalesceMakerTextDelta(previous: unknown, incoming: unknown): unknown | null {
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
  const signature = (item: typeof a) => JSON.stringify({
    ...item.p, event: { ...item.event, data: { ...item.data, text: '' } },
  });
  try {
    if (signature(a) !== signature(b)) return null;
  } catch {
    // Serialization failures remain isolated by the existing send boundary.
    return null;
  }
  return { ...b.p, event: { ...b.event, data: { ...b.data, text: a.text + b.text } } };
}

/**
 * 把一条 maker:event 收进目标控制端的批。到量(条数/字节)立即 flush,否则等
 * 窗口定时器统一 flush。
 */
function stageMakerEventPush(
  dst: string,
  sessionId: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
): void {
  const payloadBytes = estimateMakerEventBytes(payload);
  // 越过字节阈值的事件**不挤进本批**:挤进去只会被 takeMakerEventBatchSlice 再切出来,
  // 每次越界白送一个 1 条事件的小尾批(30KB 级事件流下 100 条会变成 ~23 帧而不是
  // ~13 帧,直接削掉大半减帧收益,review P2)。改成先把已攒的这一批收口发出,新事件
  // 成为下一批的开头 —— 强不变量不受影响:flush 仍然一次清空,新事件是 flush **之后**
  // 才入缓冲的。单条即超阈值的事件在入批前就被 forwardPush 拦到逐帧路径,所以收口后
  // 它一定装得进空批。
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
    tail.events[tail.events.length - 1] = coalesced;
    tail.bytes += estimateMakerEventBytes(coalesced) - estimateMakerEventBytes(previous);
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

/**
 * 投递该控制端的离线积压,**对启用微批的控制端同样走批**(review P1:恢复动作不得
 * 重造触发条件,见 docs/dev-rules/remote-and-mobile-adaptation.md 的故障半径三问)。
 *
 * 不这样做的后果是实测量级的:断线期间同会话事件逐条进 offlinePushQueue,重订阅时
 * 一次 drain 可能有上百条,原本逐条 sendPush 就是同一 tick 内上百帧——正是 8/8 线上
 * 单毫秒 119 帧、招来 relay 1013 的那个形状,而这一帧洪峰恰好发生在刚重连、最脆弱的
 * 时刻。走批之后同量积压压成个位数帧。
 *
 * 顺序规则与在线主路完全一致:`maker:event` 入批,其它 channel 先收口该会话的批再发,
 * 因此积压内的跨 channel 相对顺序不变。drain 完立即收口(恢复要快,不等 120ms 窗口)。
 */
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

/** 收口单个会话的待发批(到量 / 越界 / 跨 channel 收口共用),含聚合日志。 */
function flushMakerEventBatchesForSession(dst: string, sessionId: string): void {
  const stage = makerEventBatchStages.get(dst);
  if (!stage) return;
  const outcome = createMakerEventBatchFlushOutcome();
  flushMakerEventBatchSession(dst, stage, sessionId, outcome);
  reportMakerEventBatchFlushOutcome(dst, outcome);
}

/** 读 push payload 顶层 sessionId(与 topicForPush 的 session-scoped 判据同一字段)。 */
function readPushSessionId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const sessionId = (payload as { sessionId?: unknown }).sessionId;
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
}

function estimateMakerEventBytes(payload: unknown): number {
  try {
    // 必须按 UTF-8 计:String.length 是 UTF-16 码元数,中文/emoji 会显著低估,
    // 字节阈值随之形同虚设(单批可能被撑到需要分片或 PAYLOAD_TOO_LARGE)。
    // byteLength 与可靠传输层计算分片大小用的是同一个函数,口径一致。
    return measurePushPayloadBytes(payload);
  } catch {
    // 不可序列化的 payload 交给 sendPush 报错处理;这里只保证估算不抛。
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
  // 离线丢弃是预期常态(理由见 outcome.offline);relay 在线却被拒才是异常信号。
  if (outcome.offline) log.debug(line);
  else log.warn(line);
}

/** flush 该控制端的全部会话批(窗口到点 / 显式收口)。 */
function flushMakerEventBatchStage(dst: string, stage: MakerEventBatchStage): void {
  const outcome = createMakerEventBatchFlushOutcome();
  for (const sessionId of [...stage.batches.keys()]) {
    flushMakerEventBatchSession(dst, stage, sessionId, outcome);
  }
  reportMakerEventBatchFlushOutcome(dst, outcome);
}

/**
 * 发送某会话的待发批,**返回时缓冲一定为空**(强不变量,见本段顶部注释):
 * 按段 FIFO、段内按上限切片;切片发送失败时,若逐帧还有机会就就地降级为逐帧
 * best-effort 发送(与本 PR 之前的旧语义一致,含 compactOversizedPushPayload
 * 兜底),不保留、不重试。降级本身的洪峰由 outcome 账本收敛(见其定义)。
 */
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
      // relay 已确认离线:只把缓冲取空(维持强不变量),不再制造成功率恒为 0 的帧。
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
          // Once any part is skipped, subsequent deltas no longer have a valid
          // prefix at the receiver. Resume only after the full snapshot is queued.
          stageSessionSync(dst, sessionId, historyRequired);
          continue;
        }
        sendBotCheckedPush(dst, MAKER_EVENT_BATCH_CHANNEL, payload, (projected) => {
          if (segment.ownerStamp === undefined) activeClient?.sendPush(dst, MAKER_EVENT_BATCH_CHANNEL, projected);
          else activeClient?.sendPush(dst, MAKER_EVENT_BATCH_CHANNEL, projected, segment.ownerStamp);
        }, () => {
          outcome.droppedEvents += slice.length;
          stageSessionSync(dst, sessionId, historyRequired);
        // Queue accounting only: the events were already measured while staging,
        // so do not stringify the whole batch once more per peer.
        }, slice.reduce<number>((bytes, event) => bytes + estimateMakerEventBytes(event) + 1, byteLength(sessionId) + 32));
      } catch (err) {
        stageSessionSync(dst, sessionId, historyRequired);
        // 发不出去就丢这一片(不降级、不重试、不滞留):理由与四轮 review 的推导见
        // MakerEventBatchFlushOutcome 注释。relay 离线时后续切片连尝试都省掉。
        if (err instanceof DeviceLinkError && err.code === 'NOT_CONNECTED') {
          outcome.offline = true;
        }
        outcome.droppedEvents += slice.length;
      }
    }
  }
}

/**
 * 从段头取一片:条数 ≤ MAX_EVENTS 且累计字节 ≤ MAX_BYTES,但**至少一条**
 * (单条即超阈值的事件已在入批前被拦到逐帧路径,这里的至少一条只是防死循环)。
 * 取出的事件同步从段里移除。
 */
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

/**
 * 收口某控制端的全部待发批。用在「即将投递更晚产生的积压」的时点:离线积压
 * drain 之前、relay 重连之后——批在时间上早于它们,晚发就会让控制端在终态之后
 * 又收到旧文本(review 第三轮)。flush 返回时缓冲必为空(成功或降级)。
 */
function flushMakerEventBatchesFor(dst: string): void {
  const stage = makerEventBatchStages.get(dst);
  if (!stage || stage.batches.size === 0) return;
  flushMakerEventBatchStage(dst, stage);
}

/**
 * 在转发同会话的**其它** channel 之前收口该会话的事件批,保住跨 channel 顺序。
 * 因为 flush 返回时缓冲必为空(成功或降级),这一次调用就足以保证后续帧排在
 * 全部已暂存事件之后——不需要再考虑退避、断线等中间状态(review 四轮的结论)。
 */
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

/** 丢弃单个会话的待发批(退订该会话流时调用);stage 空则一并回收定时器。 */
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
const sessionActivityStages = new Map<string, SessionActivityStage>();
const sessionPatchStages = new Map<string, SessionPatchStage>();
const latestStatePushStages = new Map<string, LatestStatePushStage>();
const scheduleEventPushStages = new Map<string, ScheduleEventPushStage>();

function clearLatestStatePushStage(dst: string): void {
  latestStatePushStages.get(dst)?.dispose();
  latestStatePushStages.delete(dst);
}

function clearScheduleEventPushStage(dst: string): void {
  scheduleEventPushStages.get(dst)?.dispose();
  scheduleEventPushStages.delete(dst);
}

function wakePeerPushStages(dst?: string): void {
  if (dst !== undefined) {
    scheduleEventPushStages.get(dst)?.nudge();
    latestStatePushStages.get(dst)?.nudge();
    const link = acceptedLinkControllers.get(dst);
    link?.pendingCatalog?.nudge();
    link?.pendingPluginCatalog?.nudge();
    return;
  }
  for (const stage of scheduleEventPushStages.values()) stage.nudge();
  for (const stage of latestStatePushStages.values()) stage.nudge();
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
      () => activeClient?.hasReliableSendProgress?.(dst) !== false,
    );
    canRecoverPushStage.set(created, () => created.size > 0 && subscribed());
    stage = created;
    scheduleEventPushStages.set(dst, stage);
  }
  stage.enqueue(payload);
}

/**
 * 账号级状态镜像(调度运行诊断、用量快照)的 latest-wins 暂存,见
 * latestStatePushStage.ts。这些推送都在 sessions topic 上;窗口占用超过
 * SESSION_ACTIVITY_WINDOW_SOFT_CAP 时不再灌入,同键新值替换旧值,剩余窗口留给
 * invoke-result 与不可合并的推送。
 */
function stageLatestStatePush(
  dst: string,
  key: string,
  channel: string,
  payload: unknown,
  ownerStamp?: PushOwnerStamp,
): void {
  let stage = latestStatePushStages.get(dst);
  if (stage && !makerEventBatchOwnerStampEquals(stage.ownerStamp, ownerStamp)) {
    clearLatestStatePushStage(dst);
    stage = undefined;
  }
  if (!stage) {
    const owner = broadcastTap.captureDataOwnerBroadcastScope();
    const subscribed = () => broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && subscriptions.getControllersForTopic('sessions').includes(dst);
    const created: LatestStatePushStage = new LatestStatePushStage(ownerStamp,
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
          sendSessionState(dst, item.channel, projected, ownerStamp);
          observeRemoteSendPush(item.channel, projected);
        }, (error) => { failure = error; });
        if (failure) throw failure;
      },
      (item, error) => reportPushFailure(dst, item.channel, error),
      () => activeClient?.hasReliableSendProgress?.(dst) !== false,
    );
    canRecoverPushStage.set(created, () => created.size > 0 && subscribed());
    stage = created;
    latestStatePushStages.set(dst, stage);
  }
  stage.enqueue(key, { channel, payload });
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
    stage = new SessionPatchStage(ownerStamp,
      () => {
        if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
          || !subscriptions.getControllersForTopic(subscriptionTopic).includes(dst)) {
          clearSessionPatchStage(dst);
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
      }, (error) => reportPushFailure(dst, 'local-db:sessions:patched', error));
    const current = stage;
    canRecoverPushStage.set(stage, () => current.size > 0 && broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)
      && subscriptions.getControllersForTopic(subscriptionTopic).includes(dst));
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
  // 无 sessionId 的活动帧无法键控(契约上不存在);丢弃而不是绕行,避免未知
  // 形状绕过整流重新制造窗口竞争。
  if (!key || !canReceiveSessionActivity(dst, payload, requiresOrcaWorkerActivity)) return;
  let stage = sessionActivityStages.get(dst);
  if (!stage) {
    stage = { queue: new Map(), retryTimer: null, draining: false };
    const current = stage;
    canRecoverPushStage.set(stage, () => subscriptions.getControllersForTopic('sessions').includes(dst)
      && [...current.queue.values()].some(item => makerEventBatchOwnerStampEquals(item.ownerStamp, broadcastTap.getSafeDataOwnerPushStamp?.())));
    sessionActivityStages.set(dst, stage);
  }
  stage.queue.delete(key);
  stage.queue.set(key, {
    payload, ...(ownerStamp ? { ownerStamp } : {}),
    ...(requiresOrcaWorkerActivity ? { requiresOrcaWorkerActivity: true } : {}),
  });
  while (stage.queue.size > SESSION_ACTIVITY_STAGE_MAX_KEYS) {
    const oldest = stage.queue.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    stage.queue.delete(oldest);
  }
  drainSessionActivityStage(dst, stage);
}

async function drainSessionActivityStage(dst: string, stage: SessionActivityStage): Promise<void> {
  if (stage.draining || sessionActivityStages.get(dst) !== stage) return;
  stage.draining = true;
  try {
    if (stage.retryTimer) {
      clearTimeout(stage.retryTimer);
      stage.retryTimer = null;
    }
    if (!activeClient) return;
    // relay 离线时保持退避重试(不清暂存):若只等下一个活动事件/重订阅触发,
    // 短暂 relay 闪断(控制端未察觉、不会重订阅)+ 无后续活动的场景下,暂存的
    // 收尾包会永久卡在内存里不再投递(远端列表行挂死在旧状态)。定时器成本
    // 有界:每控制端至多一个 250ms 定时器,且控制端真正离线时
    // handleControllerOffline 会清空暂存、终止重试。
    if (!canUsePeerDataPath(activeClient, dst) || !canSendStagedPush(activeClient, dst)) {
      scheduleSessionActivityRetry(dst, stage);
      return;
    }
    while (stage.queue.size > 0 && sessionActivityStages.get(dst) === stage) {
      if (!canSendSessionState(dst)) {
        scheduleSessionActivityRetry(dst, stage);
        return;
      }
      const next = stage.queue.entries().next().value as
        [string, { payload: unknown; ownerStamp?: PushOwnerStamp; requiresOrcaWorkerActivity?: true }]
        | undefined;
      if (!next) return;
      const [key, item] = next;
      if (!canReceiveSessionActivity(dst, item.payload, item.requiresOrcaWorkerActivity)
        || (isSharedTaskPeer(dst) && !subscriptions.getControllersForTopic(`session:${key}`).includes(dst))) {
        stage.queue.delete(key);
        continue;
      }
      try {
        let failure: unknown;
        const pending = sendBotCheckedPush(dst, SESSION_ACTIVITY_CHANNEL, item.payload, (projected) => {
          if (sessionActivityStages.get(dst) !== stage || stage.queue.get(key) !== item
            || !canReceiveSessionActivity(dst, item.payload, item.requiresOrcaWorkerActivity)) return;
          sendSessionState(dst, SESSION_ACTIVITY_CHANNEL, projected, item.ownerStamp);
        }, (error) => { failure = error; });
        // Keep the latest value in the stage while authorization is pending, rather
        // than admitting the entire replay to the separate authorization queue.
        if (pending) await pending;
        if (sessionActivityStages.get(dst) !== stage) return;
        if (failure) throw failure;
        if (stage.queue.get(key) === item) stage.queue.delete(key);
      } catch (err) {
        if (err instanceof DeviceLinkError && err.code === 'BACKPRESSURE') {
          scheduleSessionActivityRetry(dst, stage);
          return;
        }
        // 其它错误(LINK_NOT_OPEN / PAYLOAD_TOO_LARGE 等)沿 best-effort 语义丢弃该条,
        // 不让一条坏帧堵死整个暂存队列。
        if (stage.queue.get(key) === item) stage.queue.delete(key);
        log.warn(`session activity push dropped for ${shortId(dst)}: ${String(err)}`);
      }
    }
  } finally { stage.draining = false; }
}

function scheduleSessionActivityRetry(dst: string, stage: SessionActivityStage): void {
  if (stage.retryTimer) return;
  stage.retryTimer = setTimeout(() => {
    stage.retryTimer = null;
    const current = sessionActivityStages.get(dst);
    if (current) drainSessionActivityStage(dst, current);
  }, SESSION_ACTIVITY_DRAIN_RETRY_MS);
}

function clearSessionActivityStage(dst: string): void {
  clearHistoryNotices(dst);
  const stage = sessionActivityStages.get(dst);
  if (!stage) return;
  if (stage.retryTimer) clearTimeout(stage.retryTimer);
  sessionActivityStages.delete(dst);
}

function clearSessionsPushStages(dst: string): void {
  clearSessionActivityStage(dst);
  clearSessionPatchStage(dst);
  clearLatestStatePushStage(dst);
  clearScheduleEventPushStage(dst);
}

function clearAllSessionActivityStages(): void {
  pushFailures.flush();
  for (const dst of historyNoticeStages.keys()) clearHistoryNotices(dst);
  for (const dst of [...sessionActivityStages.keys()]) clearSessionActivityStage(dst);
  for (const dst of [...sessionPatchStages.keys()]) clearSessionPatchStage(dst);
  for (const dst of [...latestStatePushStages.keys()]) clearLatestStatePushStage(dst);
  for (const dst of [...scheduleEventPushStages.keys()]) clearScheduleEventPushStage(dst);
}

// Same-account iPhones opt in. Use the existing owner-fenced, coalescing sessions
// queue, including for a subscription replay directed at just one controller.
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

/**
 * 会话活动 replay 的**定向**投递:只发给刚完成列表或共享任务订阅的控制端。
 * 走同一条 latest-wins 暂存链路(与 tap 路径同 key 合并),不经 topic 扇出——
 * 一台控制端 subscribe 不应把全量活动快照重复灌给其它所有控制端
 * (v0.1.26 线上:两台手机互相被对方的 subscribe 风暴灌爆窗口)。
 */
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

/**
 * 按 topic 把一条本机广播转发给订阅了它的控制端。listener 注册后每条 tap 都过这里
 * (live 读 registry,topic 变化即时生效)。topic 算不出(无 session 标识)→ 丢弃。
 */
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

/**
 * Work-line controllers get the changed running item instead of a re-read notice when
 * nothing else on their delivered page moved. One computation per controller and task
 * runs at a time; notices arriving meanwhile coalesce into one more pass.
 */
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
  // On these same-account links the directory signals contain no session data.
  // A successful enqueue belongs to the transport. Keep only unwritten signals.
  if (!link.pendingCatalog?.size && canSendSessionState(dst)) {
    try {
      send(channel, payload);
      return;
    } catch {
      // A shared socket can reach its hard limit after the per-peer preflight.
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
        // If this link cannot carry an invalidation at all, expire only its
        // inbound evidence. The existing link-close invalidates the Lead's facts.
        deactivateController(dst, 'catalog-invalidation-failed', undefined, undefined, true);
        try { client.closeLink(dst, 'transport-timeout', 'inbound'); }
        catch (closeError) { reportPushFailure(dst, item.channel, closeError); }
      },
      () => client.hasReliableSendProgress?.(dst) !== false,
    );
    canRecoverPushStage.set(stage, () => stage.size > 0 && current());
    link.pendingCatalog = stage;
  }
  // Bounded catalog keys per link. Coalesce only signals that
  // have not entered the transport and share its existing write-progress wakeup.
  link.pendingCatalog.enqueue(channel, { channel, payload });
}

const MAX_PENDING_PLUGIN_CATALOG_KEYS = 8;

/**
 * Retains the last unsent plugin engine invalidation on a background link across
 * send-window backpressure without touching `link.pendingCatalog` (Orca's built-in
 * approval-proof gate).
 */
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
      // Fall through to bounded pending stage on hard socket limit.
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
      () => client.hasReliableSendProgress?.(dst) !== false,
    );
    canRecoverPushStage.set(stage, () => stage.size > 0 && current());
    link.pendingPluginCatalog = stage;
  }
  // Keep per-link queued keys bounded: if too many distinct routed sources queue up
  // under sustained backpressure, collapse to a single host-wide `{}` invalidation.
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
      // Structural group changes already refreshed provider lists on older controllers.
      // A compatible peer receives one spelling of this invalidation.
      sendCatalogInvalidation(client, dst, 'maker:provider:changed', ownerStamp);
    }
  }
}

function forwardPush(channel: string, payload: unknown, ownerStamp?: PushOwnerStamp): void {
  // This card is for one phone only, not every subscriber. No offline queue or
  // recovery scheduling: pending-interaction snapshots already restore it.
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
      try { activeClient.sendPush(dst, channel, outgoing, ownerStamp); } catch { /* snapshot recovery only */ }
    }
    return;
  }
  // Preserve the admission fact before any per-peer projection can copy the frame.
  const requiresOrcaWorkerActivity = channel === SESSION_ACTIVITY_CHANNEL && isOrcaWorkerActivityPayload(payload);
  // Worker sidebar mirrors must not change the existing execution-owner tracking.
  if (!requiresOrcaWorkerActivity) {
    remoteExecutionTracker.observeBroadcast(channel, payload);
  }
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
  let remotePayload = channel === PLUGIN_ENGINES_CHANGED_CHANNEL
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
  const sharedTaskTopic = sharedTaskMetadataTopic(channel, remotePayload);
  const listMessage = isListMessagePush(channel, remotePayload);
  const targetsFor = (known: boolean): string[] => {
    const lookup = known ? subscriptions.getKnownControllersForTopic : subscriptions.getControllersForTopic;
    const ordinary = [...new Set([...lookup(topic), ...(listMessage
      ? lookup('sessions').filter(receivesListMessages) : [])])];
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
  // Background catalog readers have no sessions subscription and must not
  // acquire one (that changes control intent). Send only empty invalidations
  // over their already-accepted same-account link; no payload or new link.
  if (backgroundCatalogChange) {
    const settings = readDeviceLinkSettings();
    const isPluginOnlyInvalidation = PLUGIN_CATALOG_INVALIDATION_CHANNELS.has(channel);
    for (const [dst, link] of acceptedLinkControllers) {
      if (dst === catalogSource) continue;
      const subscriptionIndex = dsts.indexOf(dst);
      if (isPluginOnlyInvalidation) {
        // Plugin engine invalidations are not part of Orca's built-in approval-proof
        // catalog gate: every accepted peer (background-only or subscribed, including
        // Mobile and Web) retains the last unsent invalidation in `link.pendingPluginCatalog`.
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
      // A subscriber that relies on proof needs the same delivery guarantee.
      if (subscriptionIndex >= 0) dsts.splice(subscriptionIndex, 1);
      if (!isCatalogPeerAllowed(dst, settings) || !captureInboundController(dst)()
        || (!link.catalogInvalidations && !canUsePeerDataPath(activeClient, dst))) continue;
      sendCatalogInvalidation(activeClient, dst, channel, ownerStamp, subscriptionIndex >= 0 ? remotePayload : {});
    }
  }
  // The active registry describes peer topic intent, not whether this host can
  // currently write to the relay. During host-side reconnects sendPush is a
  // silent no-op, so route queueable pushes through the offline backlog instead.
  const pushClient = activeClient;
  const liveTargets = dsts.filter((dst) => canUsePeerDataPath(pushClient, dst));
  // 微批只对声明了能力的控制端启用;只在 maker:event 这一条 channel 上查询,
  // 不给其它 channel 增加每帧 capability 查询开销。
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
  // 本帧是否具备入批资格(与 dst 无关的部分,循环外算一次):
  // 必须是 maker:event、能算出 sessionId、且单条不超批字节上限——单条超限的事件
  // 入批会撑爆逻辑消息上限,且失去逐帧路径的 compactOversizedPushPayload 兜底。
  const batchEligibleSessionId = batchTargets
    ? readPushSessionId(remotePayload)
    : null;
  // Project lazily once, before batching/offline queueing. Another Desktop or old Mobile
  // on the same relay must still receive its unchanged payload.
  // Tool-body rules follow each controller's own declaration; guests keep their existing path.
  // The Mobile projection follows and sees the already projected event.
  const projectToolBodies = createToolBodyPushProjector(channel, remotePayload);
  // tool-result-live-limit-v1: an ordinary live result over 256 KB keeps its head and a marker.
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
  // 共享任务访客只能看见本任务：新消息推送里的来源身份与 invoke 读取同口径脱敏。
  const payloadFor = (dst: string, forOfflineQueue = false): unknown => {
    let projected = projectedPayloadFor(dst);
    // 「待切到插件引擎」的意图只给认识它的控制端；旧控制端看到的是「没有待切换」，
    // 不会把插件引擎显示成 Claude Code。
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
    // Keep inline image previews out of the 2 MiB offline push backlog; reconnecting desktop/web
    // controllers receive previews from GET_PENDING_INTERACTIONS. Live pushes strip previews for mobile/unknown peers.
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
  // 账号级状态快照:同键 latest-wins,不逐帧冲可靠窗口(见 stageLatestStatePush)。
  const latestStateKey = latestStatePushKey(channel, remotePayload);
  const deferred = historySessionId !== null && isDeferredHistoryPush(channel, remotePayload,
    (id) => readHistoryToolName(historySessionId, id));
  const thinkingLine = deferred && historySessionId !== null && thinkingDeltaUpdatesWorkLine(historySessionId, remotePayload);
  const offlineTargets = targetsFor(true)
    .filter((dst) => !liveTargets.includes(dst));
  // Kept folded across a link change until the controller re-reads (history-relink-folded-v1).
  const keptFolded = (dst: string) => deferred && historySessionId !== null
    && subscriptions.keepsFoldedAcrossLink(dst, historySessionId);
  for (const dst of offlineTargets) {
    if (deferred && historySessionId && (subscriptions.hasHistoryView(dst, historySessionId) || keptFolded(dst))) continue;
    // Exclude pushes that a shared-task guest may never receive before consuming its 2 MiB offline backlog;
    // replay still enforces captureSharedTaskPush at the last mile.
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
  for (const dst of liveTargets) {
    let targetPayload = payloadFor(dst);
    // A pending read also needs notices: its sampled rows can precede this push.
    // Filtering still requires ready in projectsHistoryDetails, so raw survives, except for a
    // session kept folded across a link change (history-relink-folded-v1) until it is re-read.
    const kept = keptFolded(dst);
    if (deferred && historySessionId && (kept || subscriptions.hasHistoryView(dst, historySessionId, true))) {
      const folded = kept || subscriptions.projectsHistoryDetails(dst, historySessionId);
      const event = (remotePayload as { event?: { type?: string; data?: { stage?: string } } })?.event;
      // A folded duration ticks locally. Token deltas do not change its summary.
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
    // 跨 channel 保序(review 两轮):**不入批**的帧必须排在该会话已暂存的事件
    // 之后——否则 interaction-request / status-changed / activity 终态会插到攒批
    // 的文本 delta 前面,控制端先收「已完成/确认卡」(结束流式消息)、120ms 后
    // 才收到前面的文本,表现为「终态之后又冒出流式内容」。
    // 位置要求两条,都由 review 实测推出:
    //  - 必须在 activity 分支**之前**(它自带 continue,放后面对 activity 永不生效);
    //  - 必须只对 !willBatch 的帧做,否则每条 maker:event 都会先收口上一批,
    //    批被拆回逐帧、优化完全失效。
    if (!willBatch && makerEventBatchStages.size > 0) {
      flushMakerEventBatchesForSessionPush(dst, channel, targetPayload);
    }
    if (willBatch) {
      stageMakerEventPush(dst, batchEligibleSessionId!, targetPayload, ownerStamp);
      continue;
    }
    // 会话活动是高频状态镜像:走 latest-wins 暂存整流,不直接冲可靠传输窗口。
    if (channel === SESSION_ACTIVITY_CHANNEL) {
      stageSessionActivityPush(dst, targetPayload, ownerStamp, requiresOrcaWorkerActivity);
      continue;
    }
    if (channel === 'local-db:sessions:patched') {
      const item = targetPayload as SessionPatch;
      // A terminal patch supersedes older activity still staged or awaiting
      // authorization. The drain's identity check also cancels its in-flight item.
      if (item?.patch?.status === 'deleted' || item?.patch?.status === 'archived') {
        sessionActivityStages.get(dst)?.queue.delete(item.sessionId);
      }
      // Engine/lifecycle fields are barriers for following maker events. Only
      // independent list metadata may wait; fold older metadata into a barrier.
      if (item?.patch && Object.keys(item.patch).every((key) => key === 'title' || key === 'extraDirs')) {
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
    if (latestStateKey !== null && !isSharedTaskPeer(dst) && !isProviderSharePeer(dst)) {
      stageLatestStatePush(dst, latestStateKey, channel, targetPayload, ownerStamp);
      continue;
    }
    if (channel === 'maker:schedule:event' && !isSharedTaskPeer(dst) && !isProviderSharePeer(dst)) {
      const existingScheduleStage = scheduleEventPushStages.get(dst);
      if (!canSendSessionState(dst) || (existingScheduleStage && existingScheduleStage.size > 0)) {
        stageScheduleEventPush(dst, targetPayload, ownerStamp);
        continue;
      }
    }
    // agent 事件流是本条链路的帧数大头:对声明了微批能力的控制端合并成
    // 「每窗口一帧」(见 stageMakerEventPush)。未声明能力的控制端照旧逐帧,
    // 因此旧控制端零感知。sessionId 取自 topic 路由所用的同一字段,取不到时
    // 不入批(topicForPush 已保证 session-scoped 帧必有它,这里只是防御)。
    // 转发是尽力而为的旁路:单个控制端的帧超限(PAYLOAD_TOO_LARGE,如大 tool 输出)/ 连接异常
    // 绝不能冒泡——它会经 tapWindowBroadcast 回到 broadcastToAllWindows,让被控端**本机** renderer
    // 漏收该事件(本地 UI 是第一优先);per-dst 接住也避免一个控制端坏帧拖垮其它控制端的转发。
    sendPushBestEffort(dst, channel, targetPayload, ownerStamp);
  }
}

/**
 * 被控端主动产生的 topic 域推送(不经 broadcast-tap 的路径):当前消费方是远程
 * 文件浏览的 watch 事件(fs-watch:<workdir> topic,事件由 device-op 的 watch
 * 引擎产生,不是 renderer 广播)。路由与 tap 路径同一 forwardPush,scoped 到
 * 订阅者;无 active client / 无订阅者时 no-op。
 */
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
  // Oversized maker events and offline replay can bypass the batching path.
  // They must obey the same missing-prefix boundary as ordinary deltas.
  if (channel === 'maker:event' && sessionId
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
    // Telemetry reads "pushed" only where a frame was actually handed to the link.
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
  // 最近日志里的超限帧集中在 maker:event:大型 tool_result/tool_result_full 会同时携带
  // event.data 与 resolvedContent。普通帧仍首发原样,这里只兜底首发超限后的实时流镜像。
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

/**
 * 同步「转发 tap 开关」与「被控横幅」到当前 registry 状态。任何 registry 变更后调用:
 *  - active registry 或 remembered topic 非空 → 注册 forwardPush tap；两者均为空 → 注销。
 *    remembered topic 让普通断线期间的广播仍可进入离线队列。
 *  - UI 活跃控制端集 = 持 session:<id> / legacy '*' 的订阅者。
 *  - 更新重启阻塞集额外包含 fs-watch:<workdir>，但不扩大 UI 被控横幅语义。
 */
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

/** Best-effort cap on synchronous `link-close('shutdown')` frames during app quit so a busy hub cannot burst or stall exit. */
const MAX_SHUTDOWN_LINK_CLOSE_PEERS = 64;

/** 把所有订阅控制端踢掉(被控开关关闭 / 用户一键断开 / 退出时调用) */
function dropAllControllers(
  client: PeerLinks,
  reason: 'user' | 'toggle-off' | 'shutdown',
  priorityControllers?: Iterable<string>,
): void {
  // Capture active remote-agent controllers before abortAll() marks runs as closing,
  // so shutdown can send a best-effort point-to-point `link-close('shutdown')` to
  // currently active shared/remote-agent peers without broadcasting to idle peers.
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
        // 本地授权/订阅清理不能依赖弱网下 link-close 真正写进 socket。
        log.warn(`closeLink to ${shortId(dst)} failed during ${reason}: ${String(err)}`);
      }
      if (reason === 'shutdown') shutdownNotified += 1;
    }
    clearReportedControllerName(dst);
  }
  // 登出 / 失去持有权：随后的 client.stop() 清空全部列表增量基准，历史页增量基页也一并全部释放，
  // 包括此前普通断线、为重连保留的控制端（它们不在上面的 controllerIds 里）。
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
  clearAllMakerEventBatchStages();
  cancelAllLinkAcceptRetries();
  syncForwarding();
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

/**
 * Active → inactive 的唯一单 peer 状态转换。
 *
 * 清 accepted link、active topics、横幅/更新重启 busy 与短期发送 stage；保留
 * remembered topics/capabilities、可靠 pending、invoke-result outbox 和离线队列，
 * 让控制端回来后按既有 link-open + subscribe 路径恢复。
 */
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

/**
 * Relay 连接离开 online：清本连接代所有 active controller，但保留恢复意图。
 * 跨账号控制端在独立连接上时只清断开的那条连接上的控制端(`scope`):文件直连与远程桌面
 * 只存在于同账号链路,跨账号连接断开不动它们。
 */
function deactivateAllControllers(
  reason: string,
  scope: 'all' | 'same-account' | 'cross-account' = 'all',
  keep?: (deviceId: string) => boolean,
): void {
  if (scope !== 'cross-account') {
    // A different live carrier keeps its files; affected peers are stopped below.
    if (!keep) stopFilePeers?.();
    remoteDesktop?.signalingLost();
  }
  const controllerIds = new Set([
    ...subscriptions.getControllerIds(),
    ...topicSubscriptionControllers,
    ...acceptedLinkControllers.keys(),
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

/** presence offline remains an authoritative single-peer deactivation edge. */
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

/** 显式解链/撤权才丢弃该控制端的去重缓存与待发送结果。 */
function forgetControllerInvokeState(deviceId: string): void {
  clearRemoteInvokeStateFor(deviceId);
}

/** Lists all currently tracked ordinary (non-scoped) controllers for cross-instance revocation sweeps. */
function getTrackedControllerIds(): string[] {
  const ids = new Set<string>([
    ...acceptedLinkControllers.keys(),
    ...controllerRetainedStateVersion.keys(),
    ...subscriptions.getControllerIds(),
    ...subscriptions.getKnownControllerIds(),
    ...topicSubscriptionControllers,
    ...reportedControllerNameByDevice.keys(),
  ]);
  for (const key of inFlightRemoteInvokeResults.keys()) {
    const sep = key.indexOf('\u0000');
    if (sep > 0) ids.add(key.slice(0, sep));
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

/**
 * Returns true if `deviceId` does not hold a fresh admitted link (or retained
 * offline reconnect state) at or above the given global and per-controller
 * revocation versions.
 */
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

/**
 * Single unified cleanup for an ordinary controller's stale pre-revocation authorization:
 * retires unacknowledged inbound reliable-transport pending frames, clears dispatch
 * invoke dedup/outbox/in-flight state (advancing remoteInvokeLinkEpoch), purges active
 * link and retained offline queues/subscriptions/history deltas, and optionally closes
 * the inbound transport link.
 */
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

/**
 * Conservative cleanup when `controllerRetainedStateVersion` was evicted at a non-zero
 * revocation version while NO active link and NO self-versioned invoke entry is stale:
 * clears ONLY unversioned retained subscription/push/history-delta state while preserving
 * valid self-versioned invoke entries, `remoteInvokeLinkEpoch`, and running command
 * attribution in `remoteExecutionTracker`.
 */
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
  clearScheduleEventPushStage(src);
  clearSessionSyncStage(src);
  clearMakerEventBatchStage(src);
  const wasKnown = subscriptions.getKnownControllerIds().includes(src);
  subscriptions.forgetKnownController(src);
  if (wasKnown) {
    syncForwarding();
  }
}

/**
 * Drops only ordinary controllers whose admitted link predates a cross-instance
 * revocation version, leaving links admitted after restore untouched.
 */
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

/** Checks whether an existing ordinary link was admitted before a persisted revocation. */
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
  for (const [key, entry] of inFlightRemoteInvokeResults) {
    if (
      key.startsWith(prefix)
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
  for (const key of inFlightRemoteInvokeResults.keys()) {
    if (key.startsWith(prefix)) return true;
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

/**
 * Classifies an ordinary peer's retained state against the current persisted revocation versions:
 * - `'stale'`: confirmed stale via self-versioned invoke entries or a stale `controllerRetainedStateVersion`
 *   (requires full authorization retirement including invoke dedup/outbox and epoch advance).
 * - `'unversioned-only'`: `controllerRetainedStateVersion` was evicted at a non-zero revocation version
 *   while NO active link and NO self-versioned invoke entry is stale, and unversioned state
 *   (remembered subscriptions / offline push queue) exists (purge only the unversioned state while
 *   preserving valid in-flight/cached/outbox invoke entries and `remoteInvokeLinkEpoch`).
 * - `'fresh'`: no stale or unknown-version retained state.
 */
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

/** 显式撤销时清理短时离线队列与 remembered topic，避免恢复后重放撤权期间数据。 */
function purgeRevokedController(deviceId: string, preservePendingOpen = false): void {
  stopFilePeers?.(deviceId);
  remoteDesktop?.stop(deviceId, undefined, 'authorization-lost');
  remoteVoiceCall?.()?.controllerGone(deviceId);
  remoteTerminal?.()?.controllerGone(deviceId);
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
    log.info(`controller ${shortId(deviceId)} deactivated (revoked)`);
    syncForwarding();
  }
}

/**
 * 接线被控端隧道。在 device-link host init 时调用一次。
 * 返回 unsubscribe(测试/重置用)。
 */
function wireInboundDispatch(client: PeerLinks): () => void {
  embeddedClient = client;
  if (!daemonBridgeClient) activeClient = client;
  // 历史页增量的被控端基页与列表增量基准同时释放：控制端被主动关掉时，普通断线保留。
  const offReleased = client.onInboundPeerReleased((peer) => clearHistoryViewDeltas(peer));
  const offProgress = client.onPeerSendProgress?.((peer) => {
    wakePeerPushStages(peer);
    scheduleOutboxFlushOnPeerProgress(client, peer);
  });
  if (typeof offProgress === 'function') outboxProgressClient = client;
  const offFrame = client.onFrame((env: Envelope) => {
    // 可靠传输的 ACK 边界是“已进入本地执行状态机”，不是“耗时 IPC 已执行完成”。
    // handleInvoke 会在第一次 await 前登记 in-flight requestId 去重；这里不把它的
    // Promise 交回 transport，避免一个慢查询把后续 stop/steer/push 全部堵在队头。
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
      // transport-timeout 是对端对「它作为被控端服务本机控制」的那条 link 做的
      // peer 级瞬时重置,与本机作为被控端服务对端控制的**反向**状态无关。
      // 两台桌面互控时若照常清理,会把对端作为控制端的订阅/记忆路由/去重
      // 缓存/离线队列静默删掉而对端毫不知情 → 反向实时推送断流。瞬时重置
      // 的恢复由控制端 wiring 负责(index.ts 立即 openRemoteLink / mobile
      // rehydrate);此处保持被控端状态原样,重建后双向继续。永久关闭
      // (user/toggle-off/shutdown/revoked)维持完整清理语义。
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
      // Keep the protocol-capability marker, but discard all remembered routing.
      // A modern controller must reconnect and explicitly subscribe; restoring the
      // legacy wildcard here would silently re-enable broad delivery.
      const wasKnown = subscriptions.getKnownControllerIds().includes(src);
      subscriptions.forgetKnownController(src);
      if (deactivated || wasKnown) syncForwarding();
      log.info(`control link closed by ${shortId(src)}`);
      return;
    case 'invoke':
      if (!src || !env.id) return;
      wakePeerPushStages(src);
      await handleInvoke(client, src, env.id, env.payload as InvokePayload);
      return;
    default:
      // invoke-result / push / presence 等不应到达被控端 dispatch,忽略
      return;
  }
}

/** 该控制端是否在「撤销访问权限」黑名单内(逐设备,持久化在 settings)。 */
function isControllerRevoked(deviceId: string): boolean {
  return readDeviceLinkSettings().revokedControllers.includes(deviceId);
}

/**
 * link-accept 发送失败(WS 背压 / 瞬时 socket 竞态)的有限重试。
 *
 * 控制端的 openLink 正拿着 30s 预算干等 accept;此前发送失败直接静默放弃,
 * 控制端必然等满超时再靠订阅重放/熔断恢复兜底重开(2026-08-03 线上现场:
 * 被控端上行拥塞时反复出现 no link-accept within 30000ms)。背压是瞬时状态,
 * 短退避内发送缓冲大概率已排空;重试走完整 handleLinkOpen(复验开关/撤权),
 * 每 src 只保留最新一次(新 link-open 顶掉旧重试)。耗尽后回到原语义:
 * 等控制端重发 link-open。
 */
const LINK_ACCEPT_RETRY_DELAYS_MS: readonly number[] = [500, 1_000, 2_000];
const linkAcceptRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingSharedTaskOpens = new Map<string, object>();
/** 已撤权控制端反复 open 时，closeLink 与 warn 的最小间隔。 */
const REVOKED_LINK_OPEN_REJECT_INTERVAL_MS = 30_000;
const revokedLinkOpenRejectAt = new Map<string, number>();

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

/** @param failedAttempts 已失败的发送次数(≥1);第 n 次失败用 delays[n-1] 档退避。 */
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
  const timer = setTimeout(() => {
    linkAcceptRetryTimers.delete(src);
    // 世代/连接校验:client 已更换或 relay 已断线时放弃——断线会 fail 掉控制端
    // 的 pending openLink,它必然重发 link-open,旧 requestId 的 accept 已无意义。
    if (activeClient !== client || connectionOf(client, src).getStatus() !== 'online') return;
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
  // 同 src 的新 link-open / 本轮执行顶掉遗留的 accept 重试(requestId 已过时)
  cancelLinkAcceptRetry(src);
  // Provider-share guests (another account) may only use this computer's remote agent
  // for the shared provider. They never subscribe, never become a controlled-device
  // controller and never reach the same-account paths below.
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
      }).catch(() => {
        if (current()) {
          pendingSharedTaskOpens.delete(src);
          client.closeLink(src, 'transport-timeout', 'inbound');
        }
      });
      return;
    }
    const guestAccess = providerShareGuestAccess(src);
    if (!guestAccess || !sanitizeControllerCapabilities(payload?.capabilities).includes(PROVIDER_SHARE_RELAY_CAPABILITY)) {
      logProviderShareDenial(src, 'link-open', guestAccess ? 'missing-relay-capability' : undefined);
      // A newly allocated M can see link-open before its delegated lease is
      // installed. Lack of a lease is never a durable guest revocation; use
      // 'user' rather than 'transport-timeout' so the peer fails fast with
      // LINK_NOT_OPEN instead of hanging until timeout, tripping the
      // responsiveness breaker, or triggering transport-timeout reopen storms.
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
    return;
  }
  // Cross-account logical peers never enter the same-account legacy wildcard.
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
        }
      }).catch(() => {
        // Authority fetch failure is transient, not a permanent user revocation.
        if (current()) {
          pendingSharedTaskOpens.delete(src);
          client.closeLink(src, 'transport-timeout', 'inbound');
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
        capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, SHARED_TASK_CAPABILITY],
      });
    } catch {
      scheduleLinkAcceptRetry(client, src, requestId, payload, acceptAttempt + 1);
      return;
    }
    markControllerLinkActive(client, src);
    topicSubscriptionControllers.add(src);
    subscriptions.updateControllerMetadata(src, sharedTask.author.displayName, sanitizeControllerCapabilities(payload?.capabilities));
    flushRemoteInvokeResultOutbox(src);
    return;
  }
  const settings = readDeviceLinkSettings();
  // 第二道开关校验(server 已是第一道)
  if (!settings.remoteControlEnabled) {
    syncRemoteControlAccessGeneration();
    retireStaleControllerAuthorization(src, { client });
    // server 正常不会转发到这里;真到了说明状态不一致,静默不 accept
    log.warn(`link-open from ${shortId(src)} rejected: remote control disabled locally`);
    return;
  }
  // 逐设备黑名单:已撤销访问权限的控制端,发 link-close('revoked') 给明确信号
  // (legacy openLink 仍会超时,但控制端据此 link-close 标记「已撤销」),不接受其 link-open。
  if (settings.revokedControllers?.includes(src)) {
    noteControllerAccessDenied(src);
    // 清理必须每次都做:限频只挡 closeLink/日志,不能把可靠层/dispatch 清理也吞掉。
    // 否则短暂解禁再撤权时,restore 窗口里装上的订阅或旧待确认帧会在 throttle 内残留。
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
  // Sync in-memory access generations against persisted cross-instance revocation versions
  // before admitting the restored link so pre-revocation queued work is fenced immediately.
  syncRemoteControlAccessGeneration();
  noteControllerAccessAllowed(src);
  if (isExistingLinkStaleForSettings(src, settings) || isRetainedStateStaleForSettings(src, settings)) {
    // Retire stale pre-revocation link, dispatch reconnect backlog, AND any unacknowledged
    // inbound reliable-transport pending frames BEFORE admitting the restored link or
    // flushing any backlog, while keeping the newly received inbound link-open offer intact.
    retireStaleControllerAuthorization(src, { client, preservePendingOpen: true });
  } else if (hasUnversionedRetainedStateNeedingPurge(src, settings)) {
    // Only unversioned retained state (remembered subscriptions / offline pushes) lost its
    // version-map entry while self-versioned invoke state remains fresh: purge unversioned
    // state conservatively without dropping valid in-flight/cached invokes or bumping epoch.
    purgeUnversionedRetainedState(src, { client });
  }
  const name = resolveControllerName(src, payload?.controllerName) ?? src.slice(0, 8);
  // 老控制端无 subscribe 能力:link-open 视作订阅 legacy '*'(全量转发 + 横幅),向后兼容。
  // 已在当前 link 上证明支持 topic 的客户端可能重复 open;不能重新装回兼容 wildcard。
  const capabilities = sanitizeControllerCapabilities(payload?.capabilities);
  const rememberedModernTopics = subscriptions.hasRememberedModernTopics(src);
  // 现代控制端(已发过 subscribe、记住过现代 topic、或 link-open 声明了现代 topic 时代能力)
  // 一律等控制端显式发 subscribe，不再预装 legacy `'*'`，避免仅看侧边栏列表或握手抖动时误亮受控状态。
  const knownModernController =
    topicSubscriptionControllers.has(src)
    || rememberedModernTopics
    || capabilities.some((capability) => MODERN_TOPIC_CONTROLLER_CAPABILITIES.has(capability));
  // 控制端在连接被换掉后会以原 id 重发 link-open，原件也可能已送到：该控制端仍是这条请求建起的活动链路、client 也只是
  // 原样重发了这条入站链路的应答时，这里不清历史视图、不重装订阅。不比链路代次：互控时本机出站方向的 accept 也会推进它。
  // 链路已失活（如 presence 下线）或 client 已重建入站链路则照常重新激活。
  const openKey = `${requestId}\u0000${JSON.stringify(payload ?? null)}`;
  const repeated = acceptedLinkControllers.get(src)?.openKey === openKey;
  let replayedAccept: boolean;
  // 先确认 link-accept 已经进入 socket/可靠层，再提交本地订阅状态。弱网背压下
  // accept 发送失败时不能留下“控制端未连上、被控端却显示已受控”的幽灵订阅。
  try {
    replayedAccept = client.sendLinkAccept(src, requestId, {
      appVersion: app.getVersion(),
      allowlistHash: computeAllowlistHash(),
      capabilities: sameAccountCapabilities(),
    });
  } catch (err) {
    // 背压等瞬时失败:短退避重试(见 LINK_ACCEPT_RETRY_DELAYS_MS 注释),
    // 订阅状态不提交(幽灵订阅防护语义保持不变)。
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
  if (!knownModernController) {
    // 同上:投递离线积压前先排空该控制端的事件批,保住跨积压的顺序。
    flushMakerEventBatchesFor(src);
    drainOfflinePushQueueTo(src, [LEGACY_TOPIC]);
  }
  onOrdinaryPeerLinkAccepted?.(src);
  log.info(`control link opened by ${shortId(src)} (${name})`);
}

async function handleInvoke(
  client: PeerLinks,
  src: string,
  requestId: string,
  payload: PeerInvokePayload | undefined,
): Promise<void> {
  const cacheKey = `${src}\u0000${requestId}`;
  const payloadJson = JSON.stringify(payload) ?? '';
  // 远程终端请求（尤其是 write）可能含明文口令/掩码输入，去重指纹必须走摘要而非原文。
  const fingerprint =
    payload?.channel === DL_REMOTE_TERMINAL_CHANNEL
      ? `sha256:${createHash('sha256').update(payloadJson, 'utf8').digest('hex')}`
      : payloadJson;
  const admissionFailure = currentRemoteInvokeAdmissionFailure(src, client);
  if (admissionFailure) {
    // Direct denial produced by this admission check (REMOTE_DISABLED / ACCESS_REVOKED / etc.):
    // send immediately without re-entering async Bot authorization or a second admission re-check.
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
      // A delegated lease expired or was invalidated while the inbound link stayed open.
      // Close the stale inbound link with 'user' so the guest tears down its link
      // without triggering transport-timeout reopen loops or durable revocation epochs.
      deactivateController(src, 'provider-share-access-lost');
      try {
        client.closeLink(src, 'user', 'inbound');
      } catch (error) {
        log.warn(`closeLink failed after provider-share admission refusal for ${shortId(src)}: ${String(error)}`);
      }
    }
    return;
  }
  // Capture the epoch and revocation versions AFTER admission so stale retained-state retirement in
  // currentRemoteInvokeAdmissionFailure fences prior work without dropping this restored invoke,
  // and so this in-flight entry stays self-verifying even if controllerRetainedStateVersion evicts `src`.
  const invokeLinkEpoch = remoteInvokeLinkEpoch.get(src) ?? 0;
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
    if (inFlight.linkEpoch !== invokeLinkEpoch) return;
    const rawResult = await inFlight.promise;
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
      );
    if (!sent) {
      throw new DeviceLinkError('BACKPRESSURE', 'in-flight invoke-result could not be queued');
    }
    return;
  }
  if (payload?.[SESSION_INVOKE_REPLAY]) {
    // The original might already have run and its result have been evicted. Only a known invocation can resume.
    const result: InvokeResultPayload = { ok: false, error: {
      code: 'INVOKE_TIMEOUT', message: 'The previous invocation may have executed; its result is no longer available',
    } };
    if (!await sendAuthorizedInvokeResultSafe(client, src, requestId, result, payload.channel, payload.args)) {
      throw new DeviceLinkError('BACKPRESSURE', 'resume outcome could not be queued');
    }
    return;
  }
  if (payload && isSubscriptionChannel(payload.channel)) {
    const dispatch = dispatchSubscriptionInvoke(
      src,
      payload,
      () => (remoteInvokeLinkEpoch.get(src) ?? 0) === invokeLinkEpoch,
      client,
    );
    const result = dispatch instanceof Promise ? await dispatch : dispatch;
    if (!result) return;
    const isDirectAdmissionDenial =
      !result.ok && (result.error.code === 'REMOTE_DISABLED' || result.error.code === 'ACCESS_REVOKED');
    const sent = isDirectAdmissionDenial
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
    // Joining an active listing flight does not start a new execution, so evaluate
    // bounded waiter caps + shared byte budgets before the execution-queue gate.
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
  const timing = new RemoteInvokeTiming();
  // 长轮询(远程 Agent poll)按协议挂起的时长不算慢执行。
  const intendedHoldMs = payload ? invokeIntendedHoldMs(payload.channel, payload.args) : 0;
  const finishDiagnostic = observeRemoteInvoke(timing, fields => executionDiagnostics.record('execution', {
    request: diagnosticRef(requestId), src: diagnosticRef(src), channel: diagnosticChannel(payload?.channel ?? 'unknown'),
    operation: payload ? diagnosticOperation(payload) : 'unknown', ...fields,
  }), undefined, intendedHoldMs);
  const invokeTerminalAuth =
    payload?.channel === DL_REMOTE_TERMINAL_CHANNEL ? captureRemoteTerminalAuth(src) : undefined;
  const executionPromise = Promise.resolve()
    .then(() => executeInvoke(src, payload, timing))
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
    promise: resultPromise,
    bytes: invokeBytes,
    fingerprint,
    linkEpoch: invokeLinkEpoch,
    admittedControlRevocationVersion,
    admittedDeviceRevocationVersion,
    ...(invokeTerminalAuth !== undefined ? { remoteTerminalAuth: invokeTerminalAuth } : {}),
  };
  inFlightRemoteInvokeResults.set(cacheKey, inFlightEntry);
  inFlightRemoteInvokeBytes += invokeBytes;
  if (listingKey) remoteListingFlights.set(listingKey, inFlightEntry);
  let result: InvokeResultPayload;
  // Slow results are the ones most likely to outlive the controller's wait; record
  // how each one left this host so a controller timeout can be matched to it.
  let slowResultLabel: string | undefined;
  try {
    result = normalizeInvokeResultForWire(await resultPromise);
    const executionWaitMs = Math.round(performance.now() - handlerStartedAt);
    // debug only: 300ms already shows up as a visible send delay over the relay.
    if (executionWaitMs >= 300 + intendedHoldMs) {
      slowResultLabel = `request=${shortId(requestId)} from=${shortId(src)}`
        + ` channel=${payload && REMOTE_INVOKE_ALLOWLIST.has(payload.channel) ? payload.channel : 'unknown'}`;
      log.debug(`remote invoke slow execution ${slowResultLabel}`
        + ` executionWaitMs=${executionWaitMs} ok=${result.ok} stagesMs=${JSON.stringify(timing.stages)}`);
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
  } finally {
    if (inFlightRemoteInvokeResults.get(cacheKey) === inFlightEntry) {
      inFlightRemoteInvokeResults.delete(cacheKey);
      inFlightRemoteInvokeBytes -= invokeBytes;
    }
    if (listingKey && remoteListingFlights.get(listingKey) === inFlightEntry) {
      remoteListingFlights.delete(listingKey);
    }
  }
  // Fresh execution already includes the DB checks in runInvoke, within its
  // orphan deadline and busy lease. Only replayed replies need a new async check.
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

/**
 * Single ordinary-controller admission gate reused by invoke, subscribe, and
 * post-await reply verification. Retires BOTH dispatch state and unacknowledged
 * reliable-transport pending frames before recording a restored version.
 */
function admitOrdinaryController(src: string, client?: PeerLinks | null): InvokeResultPayload | null {
  const settings = readDeviceLinkSettings();
  if (!settings.remoteControlEnabled) {
    // This real admission is the first local observation of an external close.
    // End retained continuity before the denial leaves, even if the controller
    // never receives a link-close.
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
    // Explicit per-device revocation always wins.
    if (currentSettings.revokedControllers?.includes(src)) {
      if (!epochMoved) {
        currentRemoteInvokeAdmissionFailure(src, client);
      }
      return {
        kind: 'denial',
        result: { ok: false, error: { code: 'ACCESS_REVOKED', message: 'access revoked by target device' } },
      };
    }
    // Check the entry's own captured admission versions directly so bounded-map eviction of
    // controllerRetainedStateVersion during slow execution cannot allow a pre-revocation
    // reply to cross a revoke->restore (or persisted global toggle-off) boundary.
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
    // Host masks readDeviceLinkSettings().remoteControlEnabled with !isAppSessionBoundaryPending().
    // When a transient app session boundary fired mid-flight (with no persisted revocation version
    // bump and no per-device revocation) and the handler already failed closed with its own error
    // (e.g. [PERMISSION_DENIED]), preserve that error without tearing down active subscriptions.
    const boundaryChanged =
      invocationOwner !== undefined
      && typeof broadcastTap.isDataOwnerBroadcastScopeCurrent === 'function'
      && !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner);
    if (boundaryChanged && !result.ok && !epochMoved && !currentSettings.remoteControlEnabled) {
      return { kind: 'denial', result };
    }
    // If the peer is still globally disabled, return only the sanitized admission denial — even if
    // a sibling coalesced flight already retired state and bumped remoteInvokeLinkEpoch 1 microtask
    // earlier (without retiring that sibling's denial frame).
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
    // If an ordinary peer is already restored (neither globally disabled nor currently in
    // revokedControllers), admission rejected a stale pre-revocation link and already sent
    // closeLink('revoked') — drop the old reply so nothing is sent or queued under the
    // restored version. Otherwise return the sanitized admission denial (REMOTE_DISABLED /
    // ACCESS_REVOKED) without leaking the handler's result or business error.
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

/** Host work outlives the reliable frame ACK, including replies waiting in outbox. */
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
  // 非法复用帧不能覆盖同 requestId 的 canonical success/error outbox；本地背压时宁可
  // 丢掉这条诊断响应，也不能让它在稍后先到、错误 resolve 原请求。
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
): void {
  const serialized = safeJsonStringify(result);
  if (!serialized) return;
  const bytes = encodedByteLength(serialized) + encodedByteLength(fingerprint);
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

function normalizeInvokeResultForWire(result: InvokeResultPayload): InvokeResultPayload {
  if (safeJsonStringify(result)) return result;
  return {
    ok: false,
    error: {
      code: 'IPC_ERROR',
      message: '[SERIALIZATION_ERROR] remote invoke result is not JSON serializable',
    },
  };
}

/**
 * @param sharedTaskGuest 结果发往共享任务访客：消息来源里指向房主其它任务 / 伙伴的身份
 *   一并脱敏（见 sharedTaskMessageOrigin）。同账号控制端保留完整来源以便跳转。
 */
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
  if (sharedTaskGuest && result.ok && channel === 'maker:input:get-projection') {
    const projection = redactInputProjectionForSharedGuest(result.result);
    return projection === result.result ? result : { ok: true, result: projection };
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

/** Revalidate cached/replayed replies without executing a mutation twice. */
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
    );
  }
  const epoch = remoteInvokeLinkEpoch.get(src) ?? 0;
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const authorizedResult = await authorizeRemoteBotResult(channel, args, result);
  if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) return true;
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
  );
}

/**
 * 发送 invoke-result,并对「结果帧超 MAX_FRAME_BYTES」和本地发送背压兜底。
 * sendInvokeResult → sendEnvelope 在结果超限时抛 PAYLOAD_TOO_LARGE;若不接住,异常会冒泡到
 * handleFrame 的 .catch(只 log),控制端收不到任何 invoke-result,只能干等 30s 超时。常见触发:
 * 分页读到带超大 tool 输出的会话(local-db:messages:list / around)。消息页优先把超大消息内容
 * 裁剪成仍可渲染的 `ok:true` 结果;其它 channel 回紧凑错误,让控制端立即失败而非卡死。
 * BACKPRESSURE / NOT_CONNECTED 等瞬态发送失败则保留原结果进有界 outbox；绝不能把已经成功
 * 执行的 mutation 改写成 BACKPRESSURE error，否则控制端重试会重复副作用。
 */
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
  // 已在 outbox 的回包再次发送（授权复核后的定时重试、控制端重传同一 requestId）与 outbox
  // 直发重试同口径：首次失败、入队、发出、过期各记一条，重试中的发送失败（含超限降级重发
  // 失败）不逐次记录，否则背压期间每 500ms 每条排队回包各刷一条。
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
  );
  // 以真正能上 wire 的结果作为去重真相：超限原结果若被 compact/改成结构化错误，
  // 不能把缓存留在原始大对象上，否则缓存可能自淘汰且重复 requestId 会再次执行。
  // 远程 Agent 的每个 op 自带幂等(poll 按游标、其余按各自 id 去重)，高频的事件流结果不进
  // 全局去重缓存，免得冲掉其它控制端非幂等调用的去重记录。Agent-Net 会话上的文件块
  // (stream-read / stream-rpc)同理：会话不重发，块又多又大，不进这份缓存。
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
    && channel !== REMOTE_AGENT_CHANNEL
    && channel !== PROVIDER_SHARE_INSIGHTS_CHANNEL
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
    bytes: invokeResultOutboxBytes(attempt.result, fingerprint),
    queuedAt: Date.now(),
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
): { sent: true; result: InvokeResultPayload } | { sent: false; result: InvokeResultPayload } {
  if (isSharedTaskPeer(src)) {
    const sharedTask = captureSharedTaskPeer(src);
    try {
      if (!sharedTask || !channel) throw new Error('SharedTask unavailable');
      assertSharedTaskInvoke(sharedTask, { channel, args: args ?? [] }, undefined, 'result');
    } catch {
      result = sharedTaskAccessFailure(src, sharedTask);
    }
  }
  // 撤权后迟到的结果(含 outbox 重发)不再带出数据。
  if (isProviderSharePeer(src) && !providerShareGuestAccess(src)) result = providerShareInvokeAccessFailure(src);
  // 开关撤销和关后重开都使旧投影失效；关系仍有效不代表可继续发送旧额度。
  if (isProviderSharePeer(src) && channel === PROVIDER_SHARE_INSIGHTS_CHANNEL && result.ok
    && !providerShareAccess?.insightsCurrent?.(src, result.result)) result = PROVIDER_SHARE_ACCESS_FAILURE;
  // 专用远程终端开关关闭（或关后重开进入新代次）时，禁止发送旧代次产出的终端输出回包；
  // 同时把授权守卫带进底层可靠出站队列，防止已入队未上网/待重发的帧在关后重开时继续写出。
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
  try {
    if (terminalSendGuard) client.sendInvokeResult(src, requestId, candidate, terminalSendGuard);
    else client.sendInvokeResult(src, requestId, candidate);
    return { sent: true, result: candidate };
  } catch (err) {
    const code = err instanceof DeviceLinkError ? err.code : 'INTERNAL';
    const message = err instanceof Error ? err.message : String(err);
    if (logFailure) {
      log.warn(`invoke-result send failed for ${channel ?? '?'} from ${shortId(src)}: ${message}`);
    }
    if (code === 'PAYLOAD_TOO_LARGE') {
      const compactResult = compactInvokeResultForDeviceLink(channel, result, { dst: src, requestId }, args);
      if (compactResult) {
        candidate = compactResult;
        try {
          client.sendInvokeResult(src, requestId, candidate);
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
        : { ok: false, error: { code, message } };
      try {
        client.sendInvokeResult(src, requestId, candidate);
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
  const serialized = safeJsonStringify(result);
  return serialized ? encodedByteLength(serialized) : 0;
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
  // Admission lets interactive requests and coalesced listing waiters run beyond the
  // base execution limits; their replies need matching outbox slots so backpressure
  // does not drop an already-admitted reply and force the controller to wait for timeout
  // (shared byte caps stay unrelaxed).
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

/**
 * 收到 peer 发送进展（ACK / 窗口释放 / 链路恢复）后在微任务中合批定向刷写该 peer
 * 的 outbox：推迟到微任务避免在 `DeviceLinkClient.sendReliable` 驱逐队头时同步重入
 * 抢占同一 `nextSeq`，同时把同一同步栈内的多次释放合并为单次 flush。
 */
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

/** ws-online 等连接级事件的全量 flush 入口(index.ts 接线);挂起的慢扫描立即换快挡。 */
function flushRemoteInvokeResultOutboxOnReconnect(): void {
  wakePeerPushStages();
  if (remoteInvokeResultOutbox.size === 0) return;
  clearRemoteInvokeResultOutboxTimer();
  flushRemoteInvokeResultOutbox();
}

/**
 * ws-online 的事件批收口入口(index.ts 接线,与 outbox 的重连 flush 并列)。
 * 断线前攒的批必须最先出去:它在时间上早于离线积压与重连后的一切新推送,
 * 晚发就会让控制端在终态之后又收到旧文本(review 第三轮)。
 */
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
  if (isOutboxEntryRevoked(queued)) {
    removeRemoteInvokeResultOutboxEntry(key);
    return;
  }
  botInvokeOutboxChecks.add(key);
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const epoch = remoteInvokeLinkEpoch.get(queued.src) ?? 0;
  const capturedTerminalAuth = queued.remoteTerminalAuth;
  void authorizeRemoteBotResult(queued.channel, queued.args, queued.result).then((result) => {
    if (remoteInvokeResultOutbox.get(key) !== queued || activeClient !== client ||
        (remoteInvokeLinkEpoch.get(queued.src) ?? 0) !== epoch || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner)) return;
    if (isOutboxEntryRevoked(queued)) {
      removeRemoteInvokeResultOutboxEntry(key);
      return;
    }
    const admissionFailure = currentRemoteInvokeAdmissionFailure(queued.src, client);
    // Re-check after admission check because it may have retired/purged this peer's stale outbox entry.
    if (remoteInvokeResultOutbox.get(key) !== queued || activeClient !== client ||
        (remoteInvokeLinkEpoch.get(queued.src) ?? 0) !== epoch || !broadcastTap.isDataOwnerBroadcastScopeCurrent(owner) ||
        isOutboxEntryRevoked(queued)) return;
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
    // 离线轮只做上面的 TTL 出清:trySend 必然 NOT_CONNECTED,不空转、不刷日志。
    if (!canUsePeerDataPath(client, queued.src)) continue;
    if (blockedPeers.has(queued.src)) continue;
    // presence 已明确宣告该控制端离线、且它当下也没有 accepted link:全量轮（及
    // 由过期清理触发的 progress 回调）跳过盲发，条目保留、TTL 照常。
    // 判据与 fail-open 边界见 isKnownUnroutable。link-open / subscribe 触发的定向轮
    // 不传 respectOfflineGate:「对端刚主动建链」是比 presence 更强、更新的在线证据,
    // presence 短暂滞后/误报不得把这条恢复事件一并拦死(review P2)。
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
    );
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

function compactInvokeResultForDeviceLink(
  channel: string | undefined,
  result: InvokeResultPayload,
  frame: { dst: string; requestId: string },
  args?: unknown[],
): InvokeResultPayload | null {
  if (result.ok && messageRecord(result.result) && result.result.format === MESSAGE_BODY_FORMAT) {
    const compact = compactInvokeResultForDeviceLink(channel, { ok: true, result: result.result.value }, frame, args);
    if (!compact?.ok) return null;
    // Compaction may change a body; never advertise its pre-compaction digest.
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

  for (let keep = placeholderMessages.length - 1; keep > 0; keep -= 1) {
    const sliced: InvokeResultPayload = {
      ok: true,
      result: sliceRemoteMessageWindowForChannel(channel, placeholderMessages, keep, args),
    };
    if (fitsInvokeResultFrame(frame, sliced)) return sliced;
  }
  return null;
}

function sliceRemoteMessageWindowForChannel(
  channel: string,
  messages: unknown[],
  keep: number,
  args?: unknown[],
): unknown[] {
  // messages:list returns desc(createdAt), so the front of the page is newest.
  if (channel === 'local-db:messages:list') {
    return markRemoteRowsTrimmed(messages.slice(0, keep), messages.length);
  }

  const anchorIndex = findRemoteMessageAnchorIndex(channel, messages, args);
  if (anchorIndex >= 0) return sliceMessageWindowAroundAnchor(messages, keep, anchorIndex);

  // around/around-client-id return chronological windows, so the tail is newest.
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
      // Complete references and operations only; never send a cut JSON line.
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
  // Keep the same structured target as the work row; never transmit a shortened file path.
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
  return textEncoder.encode(value).byteLength;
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

function dispatchSubscriptionInvoke(
  src: string,
  payload: InvokePayload,
  isCurrent: () => boolean,
  client?: PeerLinks,
): InvokeResultPayload | null | Promise<InvokeResultPayload | null> {
  if (!isCurrent()) return null;
  const admitting = admitSharedTaskSubscription(src, payload);
  if (!admitting) return handleSubscriptionFrame(src, payload, undefined, client);
  return admitting.then((settle) => {
    if (!isCurrent()) return null;
    const admission = settle();
    return handleSubscriptionFrame(src, admission.payload, admission.verifiedFsWatchTopics, client);
  });
}

/** 处理 subscribe / unsubscribe 控制帧;返回 invoke-result。 */
function isRemoteSubscriptionTopic(value: unknown): value is Topic {
  if (typeof value !== 'string') return false;
  if (value === 'sessions') return true;
  if (value.startsWith('session:')) return value.length > 'session:'.length;
  return parseFsWatchTopic(value) !== null
    || (ports.allowBotGroupViewTopics === true && isBotGroupViewTopic(value));
}

/**
 * Shared-task guests may watch only their task workdir. That binding needs the
 * host DB, so it runs before the synchronous frame handler. Returns null when
 * no admission is needed, so ordinary frames never cross an await. The result
 * is settled synchronously at install time: if the task workdir moved during
 * the lookup, the watch topics are dropped and the rest of the frame proceeds.
 */
function admitSharedTaskSubscription(
  src: string,
  payload: InvokePayload,
): Promise<() => { payload: InvokePayload; verifiedFsWatchTopics: ReadonlySet<string> }> | null {
  const rawArg = (payload.args ?? [])[0];
  const arg = rawArg && typeof rawArg === 'object' && !Array.isArray(rawArg)
    ? rawArg as Record<string, unknown> : null;
  const topics = arg?.topics;
  // Oversized frames skip the DB lookup; the synchronous gate rejects them.
  if (!isSharedTaskPeer(src) || payload.channel !== DL_SUBSCRIBE_CHANNEL || !Array.isArray(topics)
    || topics.length > MAX_SHARED_TASK_TOPICS
    || !topics.some((topic) => typeof topic === 'string' && parseFsWatchTopic(topic) !== null)) {
    return null;
  }
  const sharedTask = captureSharedTaskPeer(src);
  // The synchronous gate reports the access failure.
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
): InvokeResultPayload {
  // Provider-share guests never subscribe: the remote agent is poll-only.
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
  const arg = (payload.args ?? [])[0];
  const o =
    arg && typeof arg === 'object'
      ? (arg as { topics?: unknown; controllerName?: unknown; capabilities?: unknown })
      : {};
  const topics = Array.isArray(o.topics)
    ? o.topics.filter(isRemoteSubscriptionTopic)
    : [];
  // legacy `'*'`(全量 firehose + 点亮被控横幅)只允许走 link-open 路径,不接受 subscribe 帧
  // 携带 —— 上面 filter 已剔除,防控制端一帧订全部会话流。
  const name = resolveControllerName(src, o.controllerName);
  const isSub = payload.channel === DL_SUBSCRIBE_CHANNEL;
  if (isSub) {
    // link-open provisionally installs legacy '*' for old clients. A non-empty modern subscribe
    // proves topic support, so replace that compatibility firehose and remember the capability
    // until disconnect. Empty/fully-filtered frames leave legacy compatibility intact.
    // Add the modern topics first so replacing the last legacy topic does not discard the
    // controller metadata (including negotiated capabilities) with the registry entry.
    const hadLegacyTopic = subscriptions.controllerHasTopic(src, LEGACY_TOPIC);
    subscriptions.subscribe(src, topics, name, optionalControllerCapabilities(o));
    if (topics.length > 0) {
      topicSubscriptionControllers.add(src);
      if (hadLegacyTopic) subscriptions.unsubscribe(src, [LEGACY_TOPIC]);
    }
  } else {
    subscriptions.unsubscribe(src, topics);
    // 退订 sessions 后暂存里的活动快照不应再投递(含已排期的重试)。
    if (topics.includes('sessions')) {
      clearSessionsPushStages(src);
    }
    // 退订 session:<id> 后该会话的待发事件批同样不应再投递(控制端已不要这条流)。
    for (const topic of topics) {
      const sessionId = topic.startsWith('session:') ? topic.slice('session:'.length) : null;
      if (sessionId) dropMakerEventBatch(src, sessionId);
      if (sessionId) sessionSyncStages.get(src)?.sessions.delete(sessionId);
    }
  }
  syncForwarding();
  if (isSub && topics.includes('sessions')) {
    notifySessionsSubscribed(src);
  }
  if (isSub && topics.length > 0) {
    // 先排空断线前的事件批,再投递离线积压(review 第三轮):断线期间同会话的
    // 新事件与终态推送进的是 offlinePushQueue,而旧批留在内存等重试 timer;
    // 不先收口就会让新帧先于断线前的文本送达,重现「终态后冒出文本」。
    flushMakerEventBatchesFor(src);
    drainOfflinePushQueueTo(src, topics);
    // Replay after the backlog so an old running frame cannot overwrite the
    // current terminal state. Shared guests subscribe to their task, not lists.
    if (isSharedTaskPeer(src)) {
      for (const topic of topics) {
        if (topic.startsWith('session:')) notifySessionsSubscribed(src, topic.slice('session:'.length));
      }
    }
    if (subscriptions.controllerSupports(src, CONTROLLER_CAPABILITY_SESSION_TEXT_SNAPSHOT_V1)) {
      // Capture and enqueue synchronously: old batches/backlog precede this
      // snapshot and subsequent live deltas follow it through the same DB gate.
      // Synchronous admission errors fail subscribe; async errors stage recovery.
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

/** 纯函数:执行远程 invoke 并产出 result(可单测,不依赖 client) */
async function runInvoke(
  src: string,
  payload: InvokePayload | undefined,
  timing = new RemoteInvokeTiming(),
): Promise<InvokeResultPayload> {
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

/**
 * Bind/unbind the independent Remote Daemon as the active inbound link & push
 * transport while the daemon owns this machine's Device Link edge exclusively.
 */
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
  if (!src || isProviderSharePeer(src) || isSharedTaskPeer(src)) return;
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

function sameAccountCapabilities(): string[] {
  return ports.sameAccountCapabilities?.() ?? [
    DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
    DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
    DEVICE_LINK_CAPABILITY_GITHUB_READ_V1,
    // This host sends Worker activity edges (and completed on replay) to controllers that opt in.
    CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1,
  ];
}

let daemonAdmissionSequence = 0;

/**
 * The daemon-forwarded entry runs the same business handlers as handleInvoke, so it must
 * reserve the same per-controller (16) and global (64) execution slots and byte budgets.
 * Reserving through inFlightRemoteInvokeResults keeps both paths on one accounting; request
 * lookups are keyed by request id and never see this placeholder entry.
 */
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
  if (channel === DL_REMOTE_TERMINAL_CHANNEL) {
    // v1: Independent Remote Daemon forwards replies and pushes outside Desktop's embedded
    // wire-guard and revocation-scrubbing path; fail closed before admission or session creation.
    throw new Error('[REMOTE_TERMINAL_UNAVAILABLE] remote terminal is not available in remote daemon mode');
  }
  const owner = broadcastTap.captureDataOwnerBroadcastScope();
  const ownerIsCurrent = () => broadcastTap.isDataOwnerBroadcastScopeCurrent(owner);
  const payload = { channel, args };
  const releaseAdmission = reserveDaemonRemoteInvokeAdmission(src, payload);
  if (!releaseAdmission) {
    throw new DeviceLinkError('BACKPRESSURE', 'remote invoke execution queue is full');
  }
  // The embedded path holds this lease for the whole invocation so update and
  // plugin-idle gates see a busy Desktop. The daemon-forwarded path executes the
  // same business call, so it must hold the same lease until the reply is built.
  const releaseBusyLease = shouldAcquireRemoteInvokeBusyLease(src, payload)
    ? acquireRemoteInvokeBusyLease()
    : () => undefined;
  try {
    let result: InvokeResultPayload;
    if (isSubscriptionChannel(channel)) {
      const linkIsCurrent = captureInboundController(src);
      const subscription = await dispatchSubscriptionInvoke(src, payload, () =>
        ownerIsCurrent() && linkIsCurrent() && !!activeClient && canUsePeerDataPath(activeClient, src));
      if (!subscription || !linkIsCurrent()) {
        throw new DeviceLinkError('NOT_CONNECTED', '[NOT_CONNECTED] no current Device Link subscription route');
      }
      result = subscription;
    } else {
      result = await runInvoke(src, payload);
    }
    if (!ownerIsCurrent()) {
      throw new Error('[NOT_FOUND] Session does not exist');
    }
    const admission = result.ok ? currentRemoteInvokeAdmissionFailure(src) : null;
    const reply = sanitizeMessageInvokeResult(normalizeInvokeResultForWire(admission ?? result), channel, isSharedTaskPeer(src));
    if (!reply.ok) {
      const { code, message } = reply.error;
      const wireMessage = message.startsWith('[') ? message : `[${code}] ${message}`;
      throw code === 'IPC_ERROR' ? new Error(wireMessage) : new DeviceLinkError(code, wireMessage);
    }
    return reply.result;
  } finally {
    releaseAdmission();
    releaseBusyLease();
  }
}

const PROVIDER_SHARE_ACCESS_FAILURE: InvokeResultPayload = {
  ok: false,
  error: { code: 'ACCESS_REVOKED', message: 'provider share is not available' },
};

function providerShareInvokeAccessFailure(src: string): InvokeResultPayload {
  // These two local verdicts mean access is not yet confirmed, not revoked.
  // Still refuse the invoke/result, exposing only the existing bounded marker.
  const denial = providerShareAccess?.denial?.(src);
  if (denial === 'snapshot-not-loaded' || denial === 'member-cleanup-pending') {
    return { ok: false, error: {
      code: 'IPC_ERROR', message: sharedTaskRecoveryError('owner', 'authorization').message,
    } };
  }
  return PROVIDER_SHARE_ACCESS_FAILURE;
}
/**
 * The only channels a provider-share guest may invoke: the remote agent, and the read-only
 * catalog reads its model picker and send gate need (provider list, agent capabilities,
 * available agents, agent readiness), each narrowed to the shared provider below.
 */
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

/**
 * Short-lived read-only snapshot TTL for `sharedProviderView`'s internal
 * `maker:provider:list` read (used by `maker:get-capabilities`,
 * `maker:list-available-agents`, and `maker:agent:status`).
 * All in-process catalog, visibility, model-access, provider-group, fast-policy,
 * share-membership, and owner changes invalidate immediately; this TTL only caps
 * unobserved external edits while a broadcast observer is attached.
 */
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

/**
 * Invalidate the short-lived shared-provider catalog snapshot and retire any in-flight
 * read from populating the cache once it finishes.
 */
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

/**
 * Read the host-level tunnel-projected `maker:provider:list` snapshot needed by
 * `sharedProviderView`, coalescing concurrent guest reads and reusing a short-lived
 * snapshot while broadcast invalidations are actively observed.
 *
 * Per-guest access checks and `projectProviderListForShare(..., src)` still run live
 * on every call, so guests never share permission verdicts, model filters, or fast policy
 * projections across different shares/members.
 */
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
  // Decouple the shared host catalog read from the initiating guest's revocation so revoking
  // one guest mid-flight cannot poison concurrent authorized guests coalesced onto this flight.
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

  // Never cache failures, invalidated generations, revision shifts, owner switches,
  // or reads completed while broadcast invalidations were not being observed.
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

/**
 * The shared provider as the guest sees it: `null` when it is no longer open for remote use,
 * or the failed read itself (the guest then retries instead of caching an empty answer).
 */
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
      // Exact ids: in the catalog `x[1m]` and `x` are separate models, possibly from other providers.
      models[agent] = Array.isArray(entries)
        ? entries.flatMap((entry) => (entry && typeof (entry as { id?: unknown }).id === 'string' ? [(entry as { id: string }).id] : []))
        : [];
    }
  }
  const policy = provider.subscriptionFastPolicy as { allowFast?: boolean; groupAllowsFast?: boolean } | undefined;
  return { agents, models, fastAllowed: policy?.allowFast !== false && policy?.groupAllowsFast !== false };
}

/**
 * Narrow a read-only answer to what the shared provider offers: capabilities keep only its
 * models, available agents only the agents it serves, and agent readiness only says whether
 * an agent the share serves is installed (no local path, account identity or this computer's
 * own sign-in state; the guest takes readiness from the shared provider list).
 */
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
        const models = providerShareAccess?.modelAllowed
          ? engine.models.filter((model) => providerShareAccess!.modelAllowed!(src, providerId, model.id))
          : engine.models;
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
    const states = wantsStatus && offered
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
  // maker:get-capabilities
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

/**
 * 读目录的这个受邀者(同一成员的每台电脑，不分设备)此刻在这个分享上正在运行一轮的任务数；不含分享者本人与
 * 其他受邀者。远程 Agent 服务较旧、给不出时返回 null(目录里不带这个字段)。
 */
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

/**
 * Keep only the shared provider (and only while it stays open for remote use). `guestRunning` is the
 * calling guest's own running count on this share (null = not known, the field is left out).
 */
function projectProviderListForShare(
  result: unknown, providerId: string, guestRunning: number | null = null, groupStatus: ProviderShareGroupState[] | null = null,
  controller?: string,
): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const value = result as { providers?: unknown; modelVisibilityOverrides?: unknown; providerOrder?: unknown };
  const providers = Array.isArray(value.providers)
    ? (value.providers as Array<Record<string, unknown>>).filter((provider) => provider?.id === providerId && provider.remoteInvocationEnabled === true)
    : [];
  const overrides = value.modelVisibilityOverrides && typeof value.modelVisibilityOverrides === 'object' && !Array.isArray(value.modelVisibilityOverrides)
    ? Object.fromEntries(Object.entries(value.modelVisibilityOverrides).filter(([key]) => key.slice(key.indexOf(':') + 1).startsWith(`${providerId}:`)))
    : {};
  // Never hand the sharer's account identity (subscription / ChatGPT login) to another account,
  // nor this computer's data owner scope: the guest side has no use for it.
  const rest = Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'dataOwnerId' && key !== 'ownerGeneration'));
  // 建了组时只告诉受邀者组里有几台，不给组内电脑名单(provider-groups.md §8)；只有本机设置能产生它。
  const groupSize = providerGroupRemoteHandler?.sharedGroupSize(providerId) ?? null;
  return {
    ...rest,
    providers: providers.map((provider) => {
      const scrubbed: Record<string, unknown> = { ...scrubSharedProvider(provider) };
      if (controller && providerShareAccess?.modelAllowed) {
        const allowed = (model: unknown) => Boolean(model) && typeof model === 'object'
          && typeof (model as { id?: unknown }).id === 'string'
          && providerShareAccess!.modelAllowed!(controller, providerId, (model as { id: string }).id);
        if (scrubbed.models && typeof scrubbed.models === 'object') {
          scrubbed.models = Object.fromEntries(Object.entries(scrubbed.models as Record<string, unknown>).map(([agent, models]) => [
            agent, Array.isArray(models) ? models.filter(allowed) : [],
          ]));
        }
        for (const field of ['imageModels', 'videoModels', 'audioModels', 'embeddingModels', 'evaluationModels']) {
          if (Array.isArray(scrubbed[field])) scrubbed[field] = (scrubbed[field] as unknown[]).filter(allowed);
        }
      }
      delete scrubbed[PROVIDER_SHARE_GROUP_SIZE_FIELD];
      delete scrubbed[PROVIDER_SHARE_GROUP_STATUS_FIELD];
      if (groupSize !== null) scrubbed[PROVIDER_SHARE_GROUP_SIZE_FIELD] = groupSize;
      // 只来自本机受邀者分配器；按状态白名单重新构造，绝不透出组员资料。
      const safeStatus = readProviderShareGroupStatus({ groupSize, groupStatus });
      if (safeStatus !== null) scrubbed[PROVIDER_SHARE_GROUP_STATUS_FIELD] = safeStatus;
      // 只来自本机远程 Agent 服务按调用方统计的数，目录里原有的值不算。
      delete scrubbed[PROVIDER_SHARE_GUEST_RUNNING_FIELD];
      if (guestRunning !== null) scrubbed[PROVIDER_SHARE_GUEST_RUNNING_FIELD] = guestRunning;
      return scrubbed;
    }),
    modelVisibilityOverrides: overrides,
    providerOrder: providers.map((provider) => provider.id),
  };
}

/**
 * Provider-share guest invoke: the remote agent channel and the provider list filtered to
 * the shared provider. Everything else is refused before any same-account handler runs.
 */
async function runProviderShareInvoke(
  src: string, payload: InvokePayload | undefined, timing: RemoteInvokeTiming,
): Promise<InvokeResultPayload> {
  const access = providerShareGuestAccess(src);
  if (!access) {
    logProviderShareDenial(src, `invoke ${typeof payload?.channel === 'string' ? payload.channel : '?'}`);
    return providerShareInvokeAccessFailure(src);
  }
  if (!payload || typeof payload.channel !== 'string') return PROVIDER_SHARE_ACCESS_FAILURE;
  // An executor's short lease authorizes only remote Agent execution, never the share owner's catalog or management reads.
  if (delegatedProviderShareGuestAccess?.(src) && payload.channel !== REMOTE_AGENT_CHANNEL) return PROVIDER_SHARE_ACCESS_FAILURE;
  if (!PROVIDER_SHARE_CHANNELS.has(payload.channel)) {
    log.warn(`blocked provider-share channel from ${shortId(src)}: ${payload.channel}`);
    return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed for shared providers` } };
  }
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
    // Only the share owner's own guest (never a delegated executor, refused above) registers its Agent-Net key here.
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

/** For diagnostics: whether any provider share is currently known on this computer. */
function hasProviderShares(): boolean {
  return providerShareAccess?.hasShares() ?? false;
}

/** Provider-share guests with a running remote-agent task (one entry per task). */
function providerShareActiveControllers(): string[] {
  return (remoteAgentHandler?.activeControllers?.() ?? []).filter((controller) => isProviderSharePeer(controller));
}

/**
 * A provider share was paused or removed for some guests: drop their links and pending
 * results, end their remote-agent tasks, and with purge also delete what they left here.
 * Only provider-share peers can match, so a buggy matcher can never touch same-account
 * controllers.
 */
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
    // Reapproval cleanup removes the old member's runs/state while the new
    // handshake waits for authority. It still must pass current() and guestAccess
    // after cleanup; ordinary revocation/disconnect can cancel it at any time.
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

/**
 * 转分享的同意被撤回(provider-sharing.md §4.3)：结束受邀者的组替那个人转来的任务。连接不断(受邀者自己与它
 * 分享的其他人照常用)；只有分享的受邀者对端能匹配。
 */
async function abortProviderShareReshareRuns(
  match: (controller: string) => boolean,
  reshareKey: string,
): Promise<void> {
  await remoteAgentHandler?.abortReshare?.((controller) => isProviderSharePeer(controller) && match(controller), reshareKey);
}

async function runAuthorizedInvoke(
  src: string, payload: InvokePayload | undefined, timing: RemoteInvokeTiming,
): Promise<InvokeResultPayload> {
  return withRemoteDbAdmission(payload?.channel, () => executeRemoteInvoke(src, payload, timing));
}

function channelNotAllowed(channel: string): InvokeResultPayload {
  return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` } };
}

async function executeRemoteInvoke(src: string, payload: InvokePayload | undefined, timing: RemoteInvokeTiming): Promise<InvokeResultPayload> {
  if (!payload || typeof payload.channel !== 'string') {
    return { ok: false, error: { code: 'INTERNAL', message: 'malformed invoke payload' } };
  }
  const ordinaryPeer = !isProviderSharePeer(src) && !isSharedTaskPeer(src);
  // 双层校验之一:被控开关
  if (!isSharedTaskPeer(src) && !readDeviceLinkSettings().remoteControlEnabled) {
    if (ordinaryPeer) syncRemoteControlAccessGeneration();
    return { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } };
  }
  // 逐设备黑名单:已撤销访问权限的控制端直接拒绝(早于 allowlist)。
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
  // 双层校验之二:allowlist(权威)
  if (!REMOTE_INVOKE_ALLOWLIST.has(payload.channel)) {
    log.warn(`blocked non-allowlisted channel from ${shortId(src)}: ${payload.channel}`);
    return channelNotAllowed(payload.channel);
  }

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
    // 只给同账号电脑：共享任务访客与供应商分享受邀者是其他账号(它们的通道清单里也没有它)。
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
    // 同 setup-snapshot：只给同账号电脑；共享任务访客与供应商分享受邀者再拒一次。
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
    // 只给同账号电脑：共享任务访客与供应商分享受邀者是其他账号，不能改这台电脑的连接方式。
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
    // 只给同账号电脑(device-link-ssh-access.md)：共享任务访客与供应商分享受邀者是其他账号；手机不登记 SSH 公钥。
    // 平台来自对端自报的 presence，只做这一层分流；远控开关与撤销名单已在上面拦过。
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
      // Only the protocol's own codes cross the wire; anything else (an owner change, a held Host profile) is UNAVAILABLE.
      const code = sshAccessErrorCode(error instanceof Error ? error.message : '') ?? 'SSH_ACCESS_UNAVAILABLE';
      return { ok: false, error: { code: 'IPC_ERROR', message: `[${code}] ssh access request failed` } };
    }
  }
  if (payload.channel === PEER_APP_UPDATE_CHANNEL) {
    // 只给同账号电脑：共享任务访客与供应商分享受邀者无权检查或触发这台电脑的应用更新。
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
    // 只给同账号电脑：共享任务访客与供应商分享受邀者无权读写这台电脑的设置。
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
    // 仅限同账号设备：严禁向共享任务访客与供应商分享受邀者开放 WOL 信息或唤醒/电源指令。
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
    // 同账号的另一台电脑让 Agent 在本机运行；共享任务访客无权使用本机的 Agent 登录与额度
    // (共享任务的通道清单里也没有它，这里再兜一层)。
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
    // 供应商组只给同账号电脑：受邀者的通道清单与共享任务的清单里都没有它，这里再兜一层。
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
    if (remoteDesktopDelegatedCheck?.() === true) {
      return { ok: false, error: { code: 'IPC_ERROR', message: 'DESKTOP_DELEGATED_TO_DAEMON' } };
    }
    try { return { ok: true, result: await timing.measure('handler', () => requestRemoteDesktop(src, payload.args?.[0])) }; }
    catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : 'DESKTOP_UNAVAILABLE' } }; }
  }
  if (payload.channel === AI_VIRTUAL_DISPLAY_CHANNEL) {
    // 仅限同账号授权设备：严禁向共享任务访客或供应商分享受邀者开放。
    if (!isSameAccountController(src)) {
      return { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${payload.channel}' not allowed` } };
    }
    try { return { ok: true, result: await timing.measure('handler', () => requestAiVirtualDisplay(src, payload.args?.[0])) }; }
    catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: error instanceof Error ? error.message : 'VIRTUAL_DISPLAY_UNAVAILABLE' } }; }
  }

  // Review sessions may be mirrored to controllers for visibility, but their
  // only input is the host's direct reviewer.send() call. Reject before the
  // synthetic ipcMain event is dispatched, then let the handler repeat the
  // same DB-backed check as defense in depth for local Renderer calls.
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

  // device-link:media:fetch 不是 ipcMain handler(同 subscribe),在此拦截:解析本机媒体 →
  // 上传 OSS 中转 → 回 { ossKey, mimeType, size }。已过三道 gate,等同受信本地访问。
  if (payload.channel === DL_MEDIA_FETCH_CHANNEL) {
    try {
      const result = await fetchLocalMediaToOss((payload.args ?? [])[0]);
      return { ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`media:fetch failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'MEDIA_FETCH_FAILED', message } };
    }
  }

  // device-link:telegram:* 不是 ipcMain handler(IM 的 ipcMain 面统一挂了
  // assertTrustedAppRendererEvent, 合成 event 必然不可信 —— 那道闸不该为远程下线
  // 放宽), 故在此拦截。已过三道 gate, 等同受信本地访问。只切轮询、不碰凭证:
  // 远程能让它停收消息, 但拿不走也删不掉绑定(解绑仍只能本机操作)。
  // Subscription IPC validates local senders (Claude for named accounts, xAI always).
  // Keep that check; authorized device-link reads use the same injected data readers.
  // 直读注入的 usage reader(cached-first,只读快照,无副作用)。已过三道 gate。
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
  // Legacy controllers know only the provider, not its account pool. Keep their
  // existing channels usable without widening either guest's authorization.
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
      // usage 面尚未注入(启动窗口):非 CHANNEL_NOT_ALLOWED —— 控制端不得据此
      // 进入「老被控端」负缓存,保留现值稍后重试即可。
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

  // iPhone 桌面小组件：与菜单栏面板同一份余量与用量汇总（只读、已打码、无凭证），
  // 任何平台、面板开关与否都能答；未登录或暂时汇总不出时回 unavailable。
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

  // Legacy device-link:voice:transcribe 不是 ipcMain handler:早期手机语音方案上传录音到 OSS 后,
  // 被控端下载并用本机 voice-input batch ASR 配置转写。当前手机版主流程走 credential sync
  // + 手机端实时 ASR/refine,此处仅保留协议兼容面。已过三道 gate,等同受信本地访问。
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

  // device-link:voice:credential-sync 已下线:手机语音输入改走 Cindy 官方语音服务
  // (Cindy 登录 → voice-server 一次性票据),桌面不再向手机穿透 XD Gateway key。
  // 保留 channel 匹配,让旧手机版拿到可读错误而不是 CHANNEL_NOT_ALLOWED。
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

  // device-link:voice:dictionary:get 是手机拉取本机词典的只读快照。手机在后台不维持
  // WebSocket,拿不到桌面之间对等同步的 push 帧,所以改为需要时主动拉一份;它只读、
  // 不参与合并,避免移动端维护一份会分叉的词典。
  if (payload.channel === DL_VOICE_DICTIONARY_GET_CHANNEL) {
    try {
      return { ok: true, result: buildMobileDictionarySnapshot() };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`voice:dictionary:get failed from ${shortId(src)}: ${message}`);
      return { ok: false, error: { code: 'VOICE_DICTIONARY_GET_FAILED', message } };
    }
  }

  // device-link:voice:dictionary:mutate 让手机直接通过同账号桌面 CRDT 增删改个人词典词条及别名，
  // 变更立即经桌面 CRDT 广播同步到其它桌面与手机，避免移动端维护会分叉的可写副本。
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

  // device-link:remote-terminal:v1 是同账号轻量远程终端专用通道:
  // 严禁向共享任务访客与供应商分享受邀者开放；要求本机显式开启 remoteControlEnabled 与
  // remoteTerminalEnabled；终端交互内容绝不写入日志或上传链路。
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

  // device-link:voice:call 是同账号手机发起本机伙伴实时语音通话的专用控制与音频通道:
  // 模型凭证、伙伴上下文与后台交接始终留在被控电脑 Main，不放行通用 voice-conversation:* IPC。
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
    try {
      const result = await bridge.handleInvoke(
        src,
        (payload.args ?? [])[0],
        (channel, eventPayload) => {
          sendPushBestEffort(src, channel, eventPayload);
        },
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

  // device-link:voice:dictionary-learning 是手机端 voice refine 后的术语学习 evidence 回写:
  // 手机只负责检测用户编辑,真正 advisor + 词典写入仍在被控桌面执行,避免移动端词典分叉。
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
    const workerPreferenceLink = payload.channel === ORCA_WORKER_PERMISSION_PREFERENCE
      ? captureInboundController(src) : undefined;
    const githubPluginLink = ordinaryPeer && isGithubPluginWriteInvoke(payload.channel, args)
      && acceptedLinkControllers.get(src)?.githubPluginOrigin ? captureInboundController(src) : undefined;
    const catalogLinkCurrent = payload.channel === ORCA_REMOTE_WORKER_MODELS_CHANNEL && canVerifyCatalog(src)
      ? captureInboundController(src) : undefined;
    // 参数级收敛:新建任务按实际执行端探测目录;worktree 等其它入口仍只接受本地目录。
    // SSH 历史记录只能解析端点,不能替代实时探测;解析结果必须传入真正的创建 handler。
    const guardedField = PATH_GUARDED_CHANNELS.get(payload.channel);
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
      if (guardResult !== true && guardResult.allowed) {
        if (guardResult.source === 'ssh' && payload.channel === 'maker:create-session') {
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
    // history-relink-folded-v1: a raw list read means the controller renders raw rows for this
    // session, so it gets full pushes again until its next page read.
    if (payload.channel === 'local-db:messages:list' && typeof args[0] === 'string') subscriptions.forgetFoldedAcrossLink(src, args[0]);
    if (hasRemoteBotSessionLookup()) await timing.measure('authorizeBefore', () => assertRemoteBotInvocationAllowed(args, payload.channel));
    const isTurnChangeAction = payload.channel === 'maker:turn-change-set:apply';
    const isTaskTagsAction = payload.channel === TASK_TAG_CHANNEL;
    if (!isTurnChangeAction && !isTaskTagsAction && hasLocalChannel?.(payload.channel, args) === false) {
      return channelNotAllowed(payload.channel);
    }
    const listingCapabilities = payload.channel === 'maker:provider:list'
      ? invokeControllerCapabilities(payload)
      : [];
    const supportsUnsentInputs = controllerSupportsUnsentInputs(src);
    remoteCommandToken = remoteExecutionTracker.beginCommand(src, payload.channel, args);
    const result = await timing.measure('handler', () => runDeviceLinkInvokeContext(
      {
        controllerDeviceId: src,
        channel: payload.channel,
        ...(listingCapabilities.includes(CONTROLLER_CAPABILITY_PROVIDER_PICKER_V1) && isSameAccountController(src)
          ? { providerPicker: providerPickerRequest(payload) } : {}),
        sharedTask: getDeviceLinkInvokeContext()?.sharedTask,
        sharedTaskSetting: getDeviceLinkInvokeContext()?.sharedTaskSetting,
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
        // 平台按 server 盖章的 src 查本机 presence 登记表,不采信控制端自报的任何
        // 帧内字段(allowlist 只挡 channel 不挡 args,见下方 dispatchLocalInvoke 前的说明)。
        controllerPlatform: getControllerPlatform(src),
        // 来源展示名快照:presence / 目录权威名优先,其次控制帧自报名;只用于归属展示。
        controllerName: resolveControllerName(src, undefined),
        historyView,
        ...(supportsUnsentInputs ? { supportsUnsentInputs: true } : {}),
        ...(supportsUnsentInputs && payload.channel === MAKER_INVOKE.INPUT_REMOVE ? { assertInputDeliveryAccess: () => {
          if (!controllerSupportsUnsentInputs(src) || !readDeviceLinkSettings().remoteControlEnabled
            || isControllerRevoked(src) || !broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner))
            throw new Error('[PERMISSION_DENIED] Retained input access changed');
        } } : {}),
      },
      // provider:list 的首参只承载隧道能力协商，不进入本机 IPC handler。
      () =>
          isTurnChangeAction
            ? (() => {
                if (!remoteTurnChangeAction) throw new Error('[UNSUPPORTED_CAPABILITY] Turn restore is unavailable');
                return remoteTurnChangeAction(args[0], args[1], args[2], async () => {
                  // Recheck after queueing / Git preflight, immediately before the write.
                  await assertRemoteBotInvocationAllowed(args, payload.channel);
                  if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)) {
                    throw new Error('[NOT_FOUND] Session does not exist');
                  }
                  if (!readDeviceLinkSettings().remoteControlEnabled || isControllerRevoked(src)) {
                    throw new Error('[ACCESS_REVOKED] Remote control is no longer allowed');
                  }
                });
              })()
            : isTaskTagsAction
            ? executeTaskTags(args[0] as TaskTagRequest)
            : dispatchLocalInvoke(
        payload.channel,
        payload.channel === 'maker:provider:list' ? [] : args,
      ),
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
    // 远程 set-* 回流:被控端 set-* runtime-only,补一次 DB 持久化 + 广播 patched,让控制端
    // 镜像收敛到被控端真相(取代控制端乐观覆盖)。本机会话不走这条(走 renderer update)。
    await timing.measure('persist', () => persistRemoteSetting(payload.channel, payload.args ?? [], result));
    const projected = await timing.measure('project', async () => projectInvokeResultForTunnel(
        payload.channel,
        await projectRemoteSessionResult(payload.channel, result),
        subscriptions.controllerSupports(
          src,
          CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
        )
        || listingCapabilities.includes(CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2),
        args,
        isSameAccountController(src),
      ));
    // 供应商组摘要与运行数只给同账号电脑(受邀者与共享任务访客另有投影，这里不加，scrubSharedProvider 再兜一层)。
    const ownList = payload.channel === 'maker:provider:list' && isSameAccountController(src);
    const decorated = ownList && providerGroupRemoteHandler
      ? await providerGroupRemoteHandler.decorateProviderList(projected)
      : projected;
    if (!broadcastTap.isDataOwnerBroadcastScopeCurrent(invocationOwner)) throw new Error('[NOT_FOUND] Session does not exist');
    // The old model flag also existed on execution devices with partial notifications.
    // Confirm full coverage only for the same link on which the model read arrived.
    if (catalogLinkCurrent?.() && activeClient && canUsePeerDataPath(activeClient, src)
      && isCatalogPeerAllowed(src, readDeviceLinkSettings()) && canVerifyCatalog(src) && decorated && typeof decorated === 'object'
      && (decorated as OrcaRemoteWorkerModelsResult).modelCatalogInvalidations === true) {
      return { ok: true, result: { ...decorated, backgroundCatalogInvalidations: true } };
    }
    return { ok: true, result: payload.channel.startsWith('maker:input:') && !supportsUnsentInputs
      ? withoutUnsentInputs(decorated) : decorated };
  } catch (err) {
    if (remoteCommandToken) {
      remoteExecutionTracker.finishCommand(remoteCommandToken, false);
      remoteCommandToken = null;
    }
    // A failed page read releases a session kept folded across a link change.
    const failedSessionId = payload.channel === 'local-db:messages:view' ? payload.args?.[0] : undefined;
    if (typeof failedSessionId === 'string') subscriptions.forgetFoldedAcrossLink(src, failedSessionId);
    // 被控端 handler 的 throwIpcError `[CODE] message` 原样透传,
    // 控制端 renderer 继续用 extractIpcError 解码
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
    return sessionActivityStages.get(deviceId)?.queue.size ?? 0;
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

/** 提供方管理用的本机占用，不暴露给分享受邀者。 */
function remoteAgentLimitUsage(): RemoteAgentLimitUsage {
  return remoteAgentHandler?.limitUsage?.() ?? { total: 0, devices: 0, largestDevice: 0 };
}

configureStandbyGuestCleanup?.((controller, reapproved) => {
  // Discard old approval authority before purging. If cleanup fails and the
  // caller falls back to cached access, it must not admit the waiting handshake.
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
  __testing,
  remoteAgentLimitUsage
};
}
