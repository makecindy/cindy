import { isDeepStrictEqual } from 'node:util';
import { equivalentPermissionModes, isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import type { ClaimedOversizedInput } from './contextOverflowRollover.js';
import { ACCEPTED_ATTACHMENT_REPLAY } from './attachmentReplay.js';
import { parseOutputLimitDetails, type OutputLimitDetails } from '@cindy/maker-shared';
import { FORWARDED_REQUEST_RECEIPT, verifiedOwnerRequestText, type ForwardedRequestSource } from '../../shared/forwardedRequest.js';
import { TELEGRAM_QUESTION_ORIGIN, telegramQuestionAnswerOrigin, inheritTelegramQuestionRetry } from './telegramQuestionReply.js';
import { HOST_WAKE_ROUTE, hostWakeRouteOf, inheritHostWakeRetry, stampHostWakeInput, type HostWakeRoute } from './channelTurnSignal.js';
import type { Session } from '@cindy/maker-core';
import { ACP_IMAGE_PROMPT_TOO_LARGE, TurnDispatchRejectedError, UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import { ASYNC_QUESTION_ANSWER, SUPERSEDE_ASYNC_QUESTIONS, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT } from '@cindy/maker-core';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { assertSharedTaskQueueMutation } from './sharedTaskInput.js';
import { acceptTaskActionRecoveryCopy, assertTaskActionCurrent, bindTaskActionInput, combineInputGuards, hasTaskActionAuthorization, taskActionRevocationCode, taskActionInputGuard, TASK_ACTION_INPUT_GUARD } from './taskActionAuthorization.js';
import { isBotGroupClientId } from '../../shared/botGroupChat.js';
import { BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON, REMOTE_STARTUP_RESTART_RECOVERY_REASON, isStartupTakeoverReason } from './botCandidateRecovery.js';
import {
  attachStartupRecoveryRemainingMs,
  clearStartupRecoveryRemainingMs,
  isRemoteStartupRestartRecoverableError,
} from '../../shared/sharedTaskRecovery.js';
import {
  REMOTE_STARTUP_WINDOW_MS,
  remoteStartupRestartBackoffMs,
  remoteStartupRestartMaxAttempts,
} from './remoteStartupRestartRecovery.js';
import { BotRouteWaitingForIdleError } from './modelSelectionBusyError.js';
import { BotCapabilityRefreshDeferredError } from './botCompactRuntimeRefresh.js';
import { RemoteAccountReadUnavailable } from '../subscription-accounts/remotePreflight.js';
import { SchedulerQueuedPreparationError, taskMoveBlockFromRejection } from './schedulerQueuedPreparation.js';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget.js';
import { decideProviderGroupFailure, ProviderGroupUsageLimitError } from '../provider-group/failurePolicy.js';
import { MCP_APP_MESSAGE_GUARD, isUnrestorableMcpAppMessage, queuedAppMessageGuard, type McpAppMessageGuard } from '../mcp-apps/message.js';
import { isOwnerOwnMessage } from '../input-handoff/ownerMessage.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { isHiddenPendingQueueClientId } from '@cindy/maker-shared/queue';
/**
 * AgentInputCoordinator — main 侧排队输入事务协调器。
 *
 * 为什么需要它：
 * renderer 可以渲染队列，但不能做事务 owner。一条用户输入会跨过四个状态 owner：
 * 队列 projection、可见气泡、SQLite message row、maker-core dispatch 边界。
 * 插话 rollout 反复回归的原因，是 renderer 乐观推进了其中一个 owner，而 main /
 * maker-core 还没真正派发这条输入。这个 coordinator 把状态迁移显式化，并让所有
 * dispatch 前失败都走可回滚路径。
 *
 * 状态迁移表：
 *
 * path   | queue                         | bubble / DB
 * -------|-------------------------------|----------------------------------------------
 * send   | enqueue 后由 main drain 队首    | onAccepted 只落库；send 返回 accepted=true 后才算已派发
 * steer  | marker 阻塞 drain              | maker.steer 接受后落库，失败则保留/回退队列态
 * stop   | 保留并暂停 pending rows         | 不新建 DB row；只在 abort 边界释放 drain
 * close  | abort in-flight steer markers  | 不新建 DB row；closing 释放 abort lock 后再 drain
 * retry  | typed recovery，不重发文本      | 重新 drain 队首或 clone accepted turn
 * remove | 只允许 pending rows             | 不删 DB；未接受 row 从未持久化
 * edit   | 只允许 pending rows             | 接受前更新队列快照
 *
 * renderer 仍负责准备可序列化的附件 / mention 数据，因为输入 UI 属于 renderer。
 * 它只提交 intent payload；排序、投递模式、回滚和持久化由本模块决定。
 */

import { parseAgentErrorCode, redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { isUnsupportedResponsesImageErrorPayload } from '@cindy/responses-chat-bridge';
import { isPiImageInputUnsupportedError } from '../../shared/inputError.js';
import { isAccountUsageLimitError } from './usageLimitAutoResume.js';
import { parseGeminiInputRateLimit } from '@cindy/maker-shared/error-redaction';
import type { UsageLimitRecoverySnapshot } from './usageLimitRecoveryStore.js';
import {
  classifyNetworkRecoveryReason,
  type NetworkRecoveryErrorSignals,
} from './networkRecoveryAutoResume.js';
import type { NetworkRecoverySnapshot } from './networkRecoveryStore.js';
import { createLogger } from '../logger.js';
import { QUEUED_TURN_BATCH, QUEUED_TURN_BATCH_ATTEMPT, type QueuedTurnBatchAttempt, QUEUE_BATCH_MAX_ITEMS, QUEUE_BATCH_MAX_CHARS, combineQueuedTurnMessages, queuedTurnBatchSource, sameQueueBatchDispatchOptions, queueBatchTextLength, queuedBatchDeliveryUncertain } from './queuedTurnBatch.js';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, readAutoReviewUserText } from './autoReviewUserIntent.js';
import type { createMessage as createDbMessage } from '../localDb/ipc/messages.js';
import { REPLY_QUOTE_SOURCE_CONTENT } from './chatReplyQuoteNote.js';
import type { touchUserSendInDb } from '../localDb/ipc/sessions.js';
import type { AgentInputQueueSnapshotItem, AgentInputQueueSnapshotState } from '../localDb/agentInputQueueSnapshots.js';
import type { UnsentInput, UnsentInputMutation } from '@cindy/device-link';
import type { QueuedAttachmentReceipt } from './queuedAttachmentOwnership.js';
import {
  codexReconnectRecoveryNote,
  isContinuationOnlyAutoResumeReason,
  isUnexpectedWorkerStreamEnd,
  type InterruptedTurnErrorSignals,
} from './interruptedTurnAutoResume.js';
import type { SuppressedTurnErrorOwner } from './autoResumeBookkeeping.js';
import {
  canRecoverDirectSessionOrigin,
  isIndependentSchedulerOrigin,
  restoreTrustedDesktopQueuedOrigin,
  revokeTrustedDesktopQueuedOrigin,
  TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT,
} from './queuedInputOrigin.js';
import type {
  DesktopSessionDispatchFailure,
  HostSendFailureCode,
  HostSendOutcome,
} from '../maker-host/send-outcome.js';
import type {
  AgentInputCreateOpts,
  AgentInputDelivery,
  AgentInputMakerMessage,
  AgentInputNetworkRecoveryReason,
  AgentInputProjection,
  QueueSteerPreview,
  QueueSteerResult,
  QueueSteerExclusion,
  AgentInputQueuedMessage,
  AgentInputRecovery,
  AgentInputSessionReferenceContext,
  AgentInputToolLoopDetails,
  AutoResumeAgentSwitchCause,
  AutoResumeInfo,
  ReconnectHandoff,
  RecoveryCheckpoint,
} from '../../shared/agentInputQueue.js';
import {
  FEISHU_CARD_REPLY,
  HOST_ONLY_AGENT_PREFIX,
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  appendNoteToMakerUserMessage,
  orcaDuplicateNotice,
  buildMakerUserMessage,
  getAgentInputAttachmentBlockType,
  getAgentFacingText,
  isAutomaticInputOriginKind,
  normalizeAgentInputClearBoundaryMs,
  parseAgentInputToolLoopDetails,
  projectionRetryText,
  sanitizeQueuedMessageForPersistence,
  updateQueuedMessageContent,
  updateQueuedMessageText,
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
} from '../../shared/agentInputQueue.js';
import { CONTINUE_AFTER_ERROR_PROMPT, syntheticTriggerKind } from '../../shared/interruptedTurn.js';
import { isRemoteExecBackgroundWakeupClientId, isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import { attachSessionReferenceMetadata } from '../../shared/sessionReferenceMetadata.js';
import type {
  AgentSendToSessionHint,
  AgentSessionReadHint,
} from '@cindy/maker-shared/agent-input-projection';
import { collectInlineMessageReferenceKeys } from '@cindy/maker-shared/agent-input-projection';
import {
  appendRecoveryCheckpointPrompt,
  buildRecoveryCheckpoint,
  RECOVERY_CHECKPOINT_MARKER,
  type RecoveryContextSnapshot,
} from './recoveryCoordinator.js';
import {
  isUnrestorableLegacyBotQueueClientId,
  projectSessionQueueForInspection,
  type SessionQueueInspectionEntry,
} from './sessionQueueInspection.js';

const log = createLogger('maker-input-coordinator');
export const SESSION_REWIND_INPUT_LOCK_ID = 'session-rewind';
const SESSION_RUNNING_RETRY_DELAY_MS = 250;
/**
 * Codex 的 reconnect-stalled / ordinary idle 清理要等两次 turn/interrupt ACK，每次最多 10s。
 * 自动续跑仍只允许 3 次 SESSION_RUNNING 派发尝试，但退避必须覆盖这段有界
 * cleanup 窗口；终态事件先到时 scheduleDrain 仍会立即放行，不会强制等满该间隔。
 */
const AUTO_RESUME_SESSION_RUNNING_RETRY_DELAY_MS = 10_000;
/** 同一自动续跑项撞上 host busy 时的有界派发次数，防止定时器无穷重入。 */
const MAX_AUTO_RESUME_DISPATCH_ATTEMPTS = 3;
/**
 * 凭证切换等待的兜底重试间隔。与 SESSION_RUNNING(本会话 µs 级竞态,250ms 静默重试)
 * 不同:挡路的是**其它会话**的长任务,主唤醒靠 onExternalTurnSettled(挡路会话 turn
 * done/error/closed 三处接线),这个定时器只兜事件丢失的底;每次重试要走一遍
 * lazy-create bootstrap(getHost 仲裁 + busy 早失败),挡路任务跑几十分钟时 2s 档
 * 会白做几百次,取 10s(事件路径正常时用户等待时长由事件决定,感知不到兜底)。
 */
const CREDENTIAL_SWITCH_RETRY_DELAY_MS = 10_000;
// One fallback for an idle session that receives no refresh completion event.
const BOT_CAPABILITY_REFRESH_RETRY_DELAY_MS = 2_000;
const TERMINAL_DONE_FALLBACK_DELAY_MS = 250;
const REWIND_BOUNDARY_POLL_INTERVAL_MS = 100;

type QueuedAttachment = NonNullable<AgentInputQueuedMessage['files']>[number];

/** Typed Host continuations carry provenance, never user-authored permission text.
 * A teammate relay the sending host verified as the owner's request carries the owner's words. */
function queuedAutoReviewText(item: AgentInputQueuedMessage): string {
  return typeof item.autoReviewUserText === 'string' ? item.autoReviewUserText
    : verifiedOwnerRequestText(item.autoReviewUserText) ?? '';
}

function isMakerImageAttachment(file: Pick<QueuedAttachment, 'category' | 'ext'>): boolean {
  return getAgentInputAttachmentBlockType(file.category, file.ext) === 'image';
}

function attachmentSourceKey(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.url === 'string') return `url:${record.url}`;
  if (typeof record.base64 === 'string') return `base64:${record.base64}`;
  return null;
}

function stripQueuedMessageImages(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const remainingFiles = item.files?.filter((file) => !isMakerImageAttachment(file));
  const remainingContextFiles = item.contextFiles?.filter((file) => !isMakerImageAttachment(file));
  const remainingImageSources = new Set(
    (remainingFiles ?? [])
      .filter((file) => file.category === 'image')
      .map(attachmentSourceKey)
      .filter((source): source is string => source !== null),
  );
  const chatMessage = { ...item.chatMessage };
  const remainingChatImages = chatMessage.images?.filter((image) => {
    const source = attachmentSourceKey(image);
    return source !== null && remainingImageSources.has(source);
  });
  if (remainingChatImages && remainingChatImages.length > 0) {
    chatMessage.images = remainingChatImages;
  } else {
    delete chatMessage.images;
  }

  // Renderer queue objects historically carry retryFiles as an extra presentation field even
  // though it is not part of the main-process wire contract. Strip only attachments that become
  // maker image blocks: GIF keeps category=image for preview, but is sent as a file block.
  const compatibleChatMessage = chatMessage as typeof chatMessage & {
    retryFiles?: QueuedAttachment[];
  };
  if (Array.isArray(compatibleChatMessage.retryFiles)) {
    const retryFiles = compatibleChatMessage.retryFiles.filter(
      (file) => !isMakerImageAttachment(file),
    );
    if (retryFiles.length > 0) compatibleChatMessage.retryFiles = retryFiles;
    else delete compatibleChatMessage.retryFiles;
  }

  let persistedContent = item.persistedContent;
  try {
    const parsed = JSON.parse(persistedContent) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const remainingPersistedImages = Array.isArray(record.images)
        ? record.images.filter((image) => {
            const source = attachmentSourceKey(image);
            return source !== null && remainingImageSources.has(source);
          })
        : [];
      persistedContent = JSON.stringify({
        ...record,
        images: remainingPersistedImages,
      });
    }
  } catch {
    // Historical plain-text queue payloads contain no persisted image references.
  }

  const stripped: AgentInputQueuedMessage = {
    ...item,
    persistedContent,
    chatMessage,
  };
  if (remainingFiles && remainingFiles.length > 0) stripped.files = remainingFiles;
  else delete stripped.files;
  if (remainingContextFiles && remainingContextFiles.length > 0) stripped.contextFiles = remainingContextFiles;
  else delete stripped.contextFiles;
  return stripped;
}

function hasRetryableQueuedContent(item: AgentInputQueuedMessage): boolean {
  return (
    getAgentFacingText(item).trim().length > 0 ||
    (item.files?.length ?? 0) > 0 ||
    (item.contextFiles?.length ?? 0) > 0 ||
    (item.mentions?.length ?? 0) > 0 ||
    (item.sessionRefs?.length ?? 0) > 0
  );
}

export interface AgentInputSendOpts {
  [ACCEPTED_ATTACHMENT_REPLAY]?: true;
  readonly [TELEGRAM_QUESTION_ORIGIN]?: import('@cindy/maker-core').SendOrigin;
  readonly [HOST_WAKE_ROUTE]?: HostWakeRoute;
  /** Host-proven non-dispatch: retain this input while preparation is retried. */
  onUndispatchedRetry?: () => void;
  /** Main-owned boundary for recovering a send that never reached the supplier. */
  reconnectRecovery?: {
    canCapture?(session: object): boolean;
    onUndispatchedFailure?(): void;
    signal: AbortSignal;
    schedulerRunSignal?: AbortSignal;
    isCurrent(): boolean;
    wasStopped(): boolean;
  };
  readonly [ASYNC_QUESTION_ANSWER]?: true;
  readonly [SUPERSEDE_ASYNC_QUESTIONS]?: true;
  /** Main-only authorization recheck after async steer preparation, before provider dispatch. */
  beforeProviderStart?: () => Promise<void>;
  feishuGuestScope?: AgentInputQueuedMessage['feishuGuestScope'];
  [FEISHU_CARD_REPLY]?: AgentInputQueuedMessage['feishuCardReply'];
  directSessionRecovery?: AgentInputQueuedMessage['directSessionRecovery'];
  /** Main-only App grant, checked by the send/steer transaction at dispatch. */
  readonly [MCP_APP_MESSAGE_GUARD]?: McpAppMessageGuard;
  readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
  /** Main-owned identity of the zero-output user turn being replaced. */
  retryUserClientId?: string;
  toolsDisabled?: boolean;
  readonly [AUTO_REVIEW_SOURCE_CONTENT]?: string;
  readonly [AUTO_REVIEW_USER_INTENT]?: string;
  /** Persisted content of the queued message; the steer path reads its reply quote. */
  readonly [REPLY_QUOTE_SOURCE_CONTENT]?: string;
  messageUuid?: string;
  userName?: string;
  throwOnStartFailure?: boolean;
  signal?: AbortSignal;
  /** 自动续跑的 runtime turn 归属；只进入 AgentEvent，不写入用户可见文本。 */
  turnAttemptToken?: number;
  /**
   * scheduler 排队消息的来源标记(与 maker-core SendOrigin 的 scheduler 变体同构)。
   * drain 派发时从队列项透传:send 事务把它打到 session.send 的 origin(本轮
   * AgentEvent.turnOrigin,IM 转播识别自动 turn)并写进落库 user 消息的
   * agentMeta.origin(renderer 渲染"自动化任务"标签)。仅 scheduler 队列项携带;
   * 其它路径(用户输入 / orca)不设,行为不变。
   */
  origin?: { kind: 'scheduler'; scheduleId: string; scheduleName: string; runId?: string };
  /**
   * 队列项上盖的手机来源(见 AgentInputQueuedMessage.fromMobileClient)。
   * drain / steer 都在原 invoke 的 async context 之外派发,只能靠这条透传把来源带到
   * 最终 wire 消息。**由 main 构造,不是 wire 输入。**
   */
  fromMobileClient?: boolean;
  uiLanguage?: string;
  /** Classical output style stamped with uiLanguage; direct wire values are stripped. */
  classicalStyle?: string;
  /** Queue provenance stamped by the controlled desktop at device-link input IPC entry. */
  fromDeviceLinkClient?: boolean;
  /**
   * 远程设备来源(见 AgentInputQueuedMessage.sourceDevice)。drain 与 steer 都透传:
   * 派发时生成 `[客户端说明]`,落库写 agentMeta.sourceDevice。**由 main 构造,不是 wire 输入。**
   */
  sourceDevice?: AgentInputQueuedMessage['sourceDevice'];
  /**
   * steer 投递专用的消息来源(drain 走 persistUserMessage.origin / sourcePlugin /
   * sharedTaskAuthor)。只用于生成 `[消息来源]` 说明,**不是** maker-core SendOrigin,
   * 也不参与任何权限判定;刻意不复用 `origin`(那是 scheduler 的 turn origin)。
   */
  sourceOrigin?: AgentInputQueuedMessage['origin'];
  [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
  sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
  sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
  /** Main-owned clear token captured when this input became active. */
  expectedClearBoundaryMs?: number | null;
  /** Main-owned input generation captured before async preparation. */
  expectedInputGeneration?: number;
  /** Main-owned Session identity for a control-plane same-turn steer. */
  expectedTurnSession?: object;
  /** Main-owned maker-core turn generation for a control-plane same-turn steer. */
  expectedTurnGeneration?: number;
  /** Session reservation 时回调本轮 vendor generation；必须在 send 返回前绑定 leftover。 */
  onVendorTurnReserved?: (generation: number) => void;
  [QUEUED_TURN_BATCH]?: NonNullable<AgentInputSendOpts['persistUserMessage']>[];
  [QUEUED_TURN_BATCH_ATTEMPT]?: QueuedTurnBatchAttempt;
  persistUserMessage?: {
    [AUTO_REVIEW_SOURCE_CONTENT]?: string;
    [FORWARDED_REQUEST_RECEIPT]?: AgentInputQueuedMessage['autoReviewUserText'];
    botTaskCoordination?: AgentInputQueuedMessage['botTaskCoordination'];
    sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
    /** Host-owned marker for preset-silent inputs (excluded from owner intervention SQL & carries wire note). */
    silentInput?: true;
    /** 插件来源:写入 agentMeta.sourcePlugin 并生成 `[消息来源]`(不传给 maker-core)。 */
    sourcePlugin?: AgentInputQueuedMessage['sourcePlugin'];
    clientId: string;
    content: string;
    /** Overflow 重放用的 agent-facing wire payload（mention / 标注附件等）。 */
    agentFacingWireContent?: unknown;
    sdkSessionId?: string;
    delivery: AgentInputDelivery;
    expectedClearBoundaryMs?: number | null;
    expectedInputGeneration?: number;
    /**
     * 本条是自动补发的续跑指令(见 AgentInputQueuedMessage.autoResume)。host 把它合进
     * 落库 agentMeta.autoResume:renderer 据此隐藏气泡,充值判据据此排除自动消息。
     */
    autoResume?: boolean;
    automaticReplaySourceClientId?: string;
    autoResumeInfo?: AutoResumeInfo;
    recoveryCheckpoint?: RecoveryCheckpoint;
    /**
     * 仅写入 user 行的 agentMeta,不传给 maker-core。Orca 等自动队列来源没有
     * 对应的 SendOrigin 变体,但仍不能被 host 当成真人输入来给 episode 充值。
     */
    origin?: AgentInputQueuedMessage['origin'];
    shouldBroadcast?: () => boolean;
    onPersisting?: () => void;
    onPersisted?: (signal?: AbortSignal) => void | Promise<void>;
    onPersistFailed?: () => void;
  };
}

/**
 * 自动续跑的结果三态。`superseded` 与 `no-progress` 都表示"没补发"，但对用户的含义
 * 相反：前者是他自己接手了（别打扰），后者是一次没人接手的真失败（必须把横幅还给他）。
 */
export type AutoRetryOutcome = 'resumed' | 'superseded' | 'no-progress';

export type AgentInputHostSendFailureCode = HostSendFailureCode;

export type AgentInputSendResult =
  | HostSendOutcome
  | { kind: 'session-dispatch'; source: string; dispatched: true }
  | {
      kind: 'session-dispatch';
      source: string;
      dispatched: false;
      reason: DesktopSessionDispatchFailure['reason'];
      message: string;
      context: string;
    };

export interface AgentInputCoordinatorDeps {
  now?: () => number;
  /**
   * The host-reconciled send_to_session route of the runtime that receives this input: 'live' for a steer
   * into the running turn, 'send' for a dispatch whose send transaction may first apply a pending switch.
   * Undefined when that runtime's identity is not known.
   */
  sendToSessionHint?: (sessionId: string, receiver: 'live' | 'send') => AgentSendToSessionHint | undefined;
  /** Host-verified on-demand session-reading capability (`cindy_helper`) of the receiving runtime. */
  sessionReadHint?: (sessionId: string, receiver: 'live' | 'send') => AgentSessionReadHint | undefined;
  /** The run owner can stop admitting new turns while existing work settles. */
  mayStartQueuedDispatch?: (sessionId: string) => boolean;
  /** Recheck a restored Orca assignment at the same gate as other host-owned inputs. */
  assertQueuedOrcaAuthority?(sessionId: string, item: AgentInputQueuedMessage): Promise<void>;
  /** Revalidate a saved report against the current account's active Orca link. */
  canRestoreOrcaReport?: (sessionId: string, item: AgentInputQueuedMessage) => Promise<boolean>;
  awaitQueuePersistence?: (sessionId: string) => Promise<void>;
  sendToAgent: (
    sessionId: string,
    message: AgentInputMakerMessage,
    createOpts: AgentInputCreateOpts,
    sendOpts: AgentInputSendOpts,
  ) => Promise<AgentInputSendResult>;
  steerToAgent: (
    sessionId: string,
    message: AgentInputMakerMessage,
    sendOpts: AgentInputSendOpts,
  ) => Promise<void>;
  abortSession: (sessionId: string) => Promise<void>;
  isTurnRunning: (sessionId: string) => boolean;
  /** Host transport exposes both batch-steer RPCs. */
  supportsQueueSteerAll?: boolean;
  /**
   * Whether the live Session can take input into its running turn (`sameTurnSteer`).
   * null / undefined = no live Session or probe unavailable; only `false` changes steer.
   */
  supportsSameTurnSteer?: (sessionId: string) => boolean | null | undefined;
  /** Live Session only — must not OR the desktop tracker. undefined = probe unavailable. */
  isLiveTurnRunning?: (sessionId: string) => boolean | undefined;
  /**
   * Whether a live Session object exists. Distinct from isLiveTurnRunning:
   * found+idle is present=true/running=false; process gone is present=false;
   * owner-boundary lookup failure is undefined and must stay fail-closed.
   */
  isLiveSessionPresent?: (sessionId: string) => boolean | undefined;
  /** maker-core turn 代号；steer 跨 await 后据此验证仍属于开始时的同一 vendor turn。 */
  getTurnGeneration?: (sessionId: string) => number | null;
  /**
   * 当前 generation 已 fan-out 的产品终态类型。
   * undefined = probe 不可用；kind=none = 无当前 generation 终态（含 PI agent_start 空窗）。
   */
  getObservedCurrentTurnTerminal?: (
    sessionId: string,
  ) => {
    kind: 'none' | 'done' | 'error';
    generation?: number;
    message?: string;
    reason?: string;
    sdkError?: string;
    errorStatus?: number;
    toolLoop?: AgentInputToolLoopDetails;
    outputLimit?: OutputLimitDetails;
  } | undefined;
  /** maker-core Session object identity; control-plane steer uses it to reject session reuse. */
  getTurnSessionIdentity?: (sessionId: string) => object | null;
  /**
   * Reconcile the host's live session/tracker view after an abort, a
   * maker-core NO_ACTIVE_TURN, or a drain blocked on a stale tracker while the
   * live Session is idle. The event-driven tracker can stay stale when a
   * turn dies without a terminal event, leaving the queue behind a false busy
   * boundary. Returns true only when it actually cleared that stale boundary;
   * a normal status=closed cleanup returning false must not make Codex release
   * its abort lock before the in-flight send outcome settles.
   */
  reconcileTurnIdle?: (sessionId: string) => boolean;
  hasPendingInteraction: (sessionId: string) => boolean;
  getAgentKind: (sessionId: string) => AgentInputCreateOpts['agentKind'] | null;
  getSdkSessionId: (sessionId: string) => Promise<string | undefined>;
  /** Read a bounded, durable progress snapshot before a retry is re-enqueued. */
  getRecoveryContextSnapshot?: (
    sessionId: string,
    userClientId: string,
  ) => Promise<RecoveryContextSnapshot>;
  /**
   * Durable user-row writer supplied by the launcher. Steer and drain must
   * share its owner boundary and FIFO persistence ordering.
   */
  createUserMessage: typeof createDbMessage;
  touchUserSend: typeof touchUserSendInDb;
  /** Hide a user row that was written after `/clear` won the persistence race, or discard an unconsumed steer on Stop. */
  rewindPersistedUserMessageAfterClear?: (
    sessionId: string,
    clientId: string,
    options?: { discard?: boolean; keepSessionMediaRefs?: boolean },
  ) => Promise<void>;
  /**
   * interrupted-turn-resume:判断某条已派发 user 消息之后 agent 是否已产出内容
   * (assistant / tool_use / thinking 持久化行)。retryLastError 用它决定语义:
   *  - 有产出 → 失败的 turn 已推进过任务,重发原文会让模型"从头再来",改发
   *    调用方传入的规范化续跑指令(continueText);
   *  - 零产出 → 模型从未收到有效输入,重发原文才是正确语义(维持既有行为)。
   * 判定走 DB(代码确定性,规则 9);未注入时一律按零产出处理(向后兼容)。
   */
  hasAssistantProgressAfter?: (sessionId: string, userClientId: string) => Promise<boolean>;
  /**
   * retry-supersede:零产出重试的克隆行(supersedesUserClientId 非空)落库且 vendor
   * 派发成功后,把被取代的旧 user 行与其后的 role='error' 行软删(置 rewind_at +
   * 广播),让历史里只留重发的那一条。在派发已不可逆的边界 await 调用(与
   * onDispatchedUserTurn 同侧):派发前取消时旧 error 行还是用户唯一的重试入口,
   * 不能先藏。失败只吞错落日志,退回"显示两条"的旧观感;未注入 = 保持旧行为。
   */
  supersedeRetriedUserTurn?: (
    sessionId: string,
    args: { supersededUserClientId: string; retryUserClientId: string },
  ) => Promise<unknown>;
  getLastAssistantTranscriptUuid?: (sessionId: string) => string | undefined;
  /**
   * 一个**留下了 active-turn recovery 入口**的 terminal error 刚落地。host 据此决定
   * 要不要接管自愈、自动替用户点一次「继续」(判据与额度见
   * maker-ipc/interruptedTurnAutoResume.ts)。
   *
   * **同步返回 true = 已接管**：coordinator 于是不设 `state.error`(不弹红横幅)，改置
   * `autoResumePending` 让 renderer 在聊天流里显示低调的自愈提示；host 负责在退避后调
   * `autoRetryLastError`，并在放弃时调 `abandonAutoResume` 把错误回落出来。返回 false
   * 则完全走原有的错误呈现。
   *
   * 刻意只在 recovery 真的留下来时回调:没有 recovery 就没有可续跑的目标,
   * `retryLastError` 会 no-op。Schedule 输入同样走本入口；item 让 host 只做
   * run 结果桥接，重试状态仍由本 coordinator 独占。
   */
  onResumableTurnError?: (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    item: AgentInputQueuedMessage,
  ) => AutoResumeInfo | null;
  /**
   * 一条留下 active-turn recovery、且没有被自愈接管的 terminal error 已经呈现。host 据此
   * 判断是不是账号限额、解析重置时刻，确定后调 `armUsageLimitWait` 挂上等待计划
   * （见 maker-ipc/usageLimitAutoResume.ts）。fire-and-forget，不影响错误呈现。
   * 带 runId 的 Schedule 限额失败也使用本入口；Hook 与用户已接手的候选不回调。
   */
  onUsageLimitedTurnError?: (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    item: AgentInputQueuedMessage,
    /** 绑定本次错误 recovery 的令牌；`armUsageLimitWait` 只认这个令牌。 */
    candidateToken: number,
    /** Direct Orca input can hand off to the group immediately without quota-reset fallback. */
    providerGroupOnly?: true,
  ) => void;
  /**
   * 未被短退避或限额等待接管的断网/远端不可达失败（含 pre-accept 队首失败、模型组全候选耗尽等）。
   * host 据此确认连通性分类并挂入持久化「等待网络恢复」计划（networkRecoveryAutoResume.ts）。
   */
  onNetworkRecoverableError?: (
    sessionId: string,
    signals: NetworkRecoveryErrorSignals,
    item: AgentInputQueuedMessage,
    /** 绑定本次错误 recovery 的令牌；`armNetworkRecoveryWait` 只认这个令牌。 */
    candidateToken: number,
  ) => void;
  /** Host-verified remote companion Schedule; ordinary bot wakes never qualify. */
  isScheduledQuotaInput?: (item: AgentInputQueuedMessage) => boolean;
  /**
   * **纯判定**：这条将交给 `onUsageLimitedTurnError` 的错误会不会先由供应商组试着换电脑
   * (docs/product-rules/provider-groups.md §6.1)。返回换电脑的原因时，这次错误照常成为当前状态
   * (重试入口、限额等待候选都绑定它)，只是先不呈现：投影里不带 error，改带「正在换一台电脑继续」，
   * 直到 host 调 `releaseProviderGroupSwitchHold`，或续跑 / 用户接手换掉了这次错误。
   * 过载时先问这个判定：能换电脑就跳过通用同机自动续跑，及时消费受邀者的切换凭证。
   */
  providerGroupSwitchCandidate?: (
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    item: AgentInputQueuedMessage,
  ) => AutoResumeAgentSwitchCause | null;
  /** Shared bounded budget for provider-group recovery, which has no normal auto-resume token. */
  claimExternalAutomaticRecovery?: (sessionId: string) => boolean;
  /**
   * **纯判定**：这条 terminal error 有没有可能被自愈接管（`isInterruptedTurnError`）。
   * 不消耗额度、不排期、无副作用。
   *
   * 用途只有一个：terminal error 早于用户气泡持久化完成到达时，接管决策必须等到
   * `settlePendingTerminalEventAfterPersist` 才能做（那时才知道 recovery 留不留得住），
   * 但**红横幅与 error 行落库都发生在决策之前**。用这个判定把那两件事先按住，
   * 决策落定后再放行（见 `isAutoResumeDeferred`）。
   */
  isResumableTurnErrorCandidate?: (
    signals: InterruptedTurnErrorSignals,
    item?: AgentInputQueuedMessage | null,
  ) => boolean;
  /**
   * 一条被 `isAutoResumeDeferred` 按住的 error 最终**没能走到决策**（用户气泡持久化失败等），
   * host 必须把压住的 error 行补落，否则那次中断在历史里彻底消失（不变量 I2）。
   */
  onResumableTurnErrorDiscarded?: (
    sessionId: string,
    options: {
      surfaceError: boolean;
      owner: SuppressedTurnErrorOwner;
      reconnectHandoff?: ReconnectHandoff;
      /** 自愈候选改由供应商组接管：把暂存的失败交给这次登记，继续先不呈现。 */
      providerGroupSwitchHoldId?: number;
    },
  ) => void;
  /** 在 vendor dispatch 前读取用户选中的本地/在线会话引用。 */
  resolveSessionReferences?: (
    refs: AgentInputQueuedMessage['sessionRefs'],
    options?: { inlineMessageKeys?: ReadonlySet<string> },
  ) => Promise<AgentInputSessionReferenceContext[]>;
  /**
   * Refresh ephemeral structured-reference state at the actual dispatch
   * boundary. Queue snapshots may wait behind another turn and must not carry
   * a stale Bot working/idle observation into the model input.
   */
  refreshAgentReferencesBeforeDispatch?: (
    item: AgentInputQueuedMessage,
  ) => Promise<void>;
  emitProjection: (projection: AgentInputProjection) => void;
  /**
   * 意识拦截钩(订阅槽①,will-user-message):派发与落库**之前**问一遍已装
   * 钩子意识。三种结果:allow 原样派发;block 丢弃该排队项(不入库、不起
   * turn)并回调 onUserMessageBlocked;rewrite 用 text 替换正文后照常派发并
   * 回调 onUserMessageRewritten。实现方必须自行收敛异常(fail-open),本
   * 协调器不为它包错误处理。item.bypassGhostHooks 为真时跳过(用户强行放行)。
   */
  screenUserMessage?: (
    sessionId: string,
    agentFacingText: string,
    item: AgentInputQueuedMessage,
  ) => Promise<
    | { action: 'allow' }
    | { action: 'block'; ghostId: string; ghostName: string; reason: string }
    | { action: 'rewrite'; ghostId: string; ghostName: string; text: string }
  >;
  /** 拦截命中回调:host 据此广播 renderer 把乐观气泡原地降级为被拦态。 */
  onUserMessageBlocked?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    verdict: { ghostId: string; ghostName: string; reason: string },
  ) => void;
  /** 改写命中回调:host 据此广播 renderer 把气泡正文换成改写版并留痕署名。
   *  originalText = 改写前的用户原文(留痕可查)。 */
  onUserMessageRewritten?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    info: { ghostId: string; ghostName: string; text: string; originalText: string },
  ) => void;
  /** Awaited after the user message is persisted but before vendor dispatch starts. */
  beforeDispatchUserTurn?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    signal?: AbortSignal,
  ) => void | Promise<void>;
  /**
   * Platform differences injected by Desktop / Node Host for queue-head remote
   * startup restart recovery. All lease ownership (`clientId`, attempt token,
   * fixed 3m deadline, timer, wakeup subscription, cancellation, projection)
   * lives directly inside `AgentInputCoordinator`.
   */
  remoteStartupRecovery?: {
    /** Optional peer refinement (e.g. Desktop resolves pinned direct executor `ps:S:M`). */
    resolvePeer?(sessionId: string, agentDeviceId: string | null | undefined): string | null;
    /** Optional restart notice hint (Desktop wires `isPeerRestarting`). */
    isPeerRestarting?(agentDeviceId: string): boolean;
    /** Optional peer recovery wakeup subscription (Desktop wires `onPeerRestartRecovered`). */
    onPeerRecovered?(agentDeviceId: string, wake: () => void): () => void;
    /**
     * Optional owner/account scope fence (e.g. Desktop wires `activeOwnerScopeKey()`).
     * Captured at lease creation; if the scope changes or returns `null` before/after
     * wakeup, the lease is silently discarded without emitting cross-account projections.
     */
    getOwnerScope?(): string | null;
    /** Re-verify platform session eligibility before retrying. */
    isEligible(sessionId: string, signal: AbortSignal): Promise<boolean>;
    /** Optional test hooks for deterministic clock & timer control. */
    now?(): number;
    delayMs?(attempt: number): number;
    setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimer?(timer: ReturnType<typeof setTimeout>): void;
  };
  /** Release completed preparation before an internally proven undispatched retry; keep its receipt pending. */
  onRetryUndispatchedUserTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /**
   * Called when a user row crossed the persistence boundary but never reached
   * vendor dispatch. `cancelled` is an explicit user lifecycle boundary;
   * `failed` means the attempted delivery itself failed and remains visible.
   */
  onUndispatchedUserTurn?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    disposition: 'cancelled' | 'failed',
    error?: string,
  ) => void;
  /** A durable input has a definitive Session dispatch refusal and no queue retry owner. */
  onRecordedDispatchRejected?: (item: AgentInputQueuedMessage) => void;
  /** Called immediately before the durable user-row write begins. */
  onUserMessagePersisting?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /** Called after the durable user row exists; ownership of staged attachments may be released. */
  onUserMessagePersisted?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /** Called only after the durable row also survives the current clear/rewind generation. */
  onUserMessageQueryable?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /**
   * Called when the user-row write failed. A queued turn remains retryable;
   * an accepted steer does not, because replay could duplicate model input.
   */
  onUserMessagePersistenceFailed?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: { retainForRetry: boolean },
  ) => void;
  /**
   * The delivery pipeline rejected this item for a technical/policy reason
   * before vendor dispatch. Unlike Stop/remove/clear, this is a real failed
   * attempt rather than explicit user cancellation.
   */
  /** Technical or policy rejection before vendor dispatch. */
  onRejectedUserTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /**
   * 用户消息已落库、但 vendor 派发失败时补一条可重试的 error 行。
   * 没有这条，聊天里只剩用户气泡、没有红条，重试入口也不稳定。
   * attemptToken is an existing automatic recovery owner: stash once in its
   * bookkeeping instead of persisting an error that recovery is still handling.
   */
  persistTerminalSendError?: (sessionId: string, message: string, attemptToken?: number) => string | void;
  /** 已落库但 vendor reject：宿主可关掉卡住的原生会话，等用户重试再换窗。 */
  onPersistedSendRejected?: (
    sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering?: boolean,
  ) => void;
  /**
   * 已落库的隐藏 CONTINUE 无法确认 vendor 是否 accept。host 必须结算
   * AutoResumeBookkeeping（pending outcome + suppressed error + guard），
   * 且不得恢复原 recovery、不得再入队。
   */
  onUnconfirmedAutoResumeTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /** In-memory cancellation owned by the matching scheduler run, before acceptance. */
  getSchedulerRunSignal?: (sessionId: string, item: AgentInputQueuedMessage) => AbortSignal | undefined;
  onAcceptedQueuedMessage?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    restoredFromSnapshot?: boolean,
  ) => void | Promise<void>;
  /**
   * A steer crossed the irreversible provider boundary (direct or promoted queue row).
   * The item joined the running turn instead of starting one, so hosts release any
   * per-clientId turn-start bookkeeping here rather than running it.
   */
  onSteerAccepted?: (sessionId: string, item: AgentInputQueuedMessage) => void | Promise<void>;
  /** A new input submitted at a trusted composer boundary and accepted by the provider. */
  onFreshManualInputDispatched?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /** Host-verified Worker inputs eligible for event-stream recovery. */
  workerInputs?: WeakSet<object>;
  /**
   * Awaited only after vendor dispatch is irreversible (`accepted=true`).
   * Hosts use this for side effects that must not run on cancelled-before-dispatch
   * (e.g. durable-acking an interrupted turn once Continue has really started).
   */
  onDispatchedUserTurn?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    preVendorDispatchAt: number,
  ) => void | Promise<void>;
  noteSessionClearBoundary?: (sessionId: string, clearedAt: string | number) => void;
  /**
   * 队列项未派发即被丢弃(stop 清队列 / 手动 remove / clearSession)时回调。
   * host 用它释放按 clientId 暂存的 accepted 副作用(如 orca 排队消息的回调表),
   * 否则被丢弃项的暂存条目会永久泄漏。
   */
  onDiscardedQueuedMessage?: (sessionId: string, item: AgentInputQueuedMessage, opts?: { mergedInto?: string; admissionFailed?: true; expired?: true; sealDelivery?: true }) => void;
  /**
   * 排队项派发那一刻，追加在发给模型的 wire 消息末尾的宿主说明；返回 null 不追加。
   * `pendingQueue` 是该项取出后仍在等待的队列。说明不写回队列项（不进排队正文与落库正文）。
   * 目前只用于协同消息的 Queue note，见 orcaQueueNote.ts。
   */
  describeQueueBehindDispatch?: (
    sessionId: string,
    item: AgentInputQueuedMessage,
    pendingQueue: readonly AgentInputQueuedMessage[],
  ) => string | null;
  /**
   * 这个会话的失败 turn 正在重试；`source` 区分人工操作与自动续跑。
   *
   * hook-control 用它把那一轮的结果接回渠道里那条已经收口的消息(turn.reopen)。
   * 之所以要 coordinator 显式回调、而不是在发送路径上按文本认续跑指令:
   * retryLastError 只在失败 turn **已有产出**时才改发 CONTINUE_AFTER_ERROR_PROMPT,
   * 零产出(派发即失败 / 首个 API 调用就挂, 也就是上游过载最典型的形态)走的是
   * 克隆重发原文 —— 那条消息文本上与普通用户消息毫无区别, 从文本无法认出重试意图。
   * 只靠文本嗅探会让最需要回流的那类失败恰好没有信号。
   */
  onUiRetry?: (
    sessionId: string,
    clientId: string,
    source: 'manual' | 'auto',
    attemptToken?: number,
  ) => void;
  /**
   * A queue-head scheduler recovery is about to redispatch its original input.
   * Claim that exact clientId for the run before the wait clears, so the host's
   * projection observer does not mistake the handoff for a failed recovery.
   * Queue-head retries deliberately do not call onUiRetry.
   */
  onSchedulerQueueHeadRetryClaim?: (
    sessionId: string,
    clientId: string,
    runId: string,
  ) => void;
  /** 真人输入/重试更新活跃时间时同步通知；不依赖消息落库，也不认领渠道续跑。 */
  onUserAction?: (sessionId: string) => void;
  /**
   * 用户/上游用一条**新**消息接管了这个会话(enqueue 或 steer 回落为普通 turn)。
   *
   * hook-control 用它作废该会话的待续跑记账: 会话已经被别的内容推进, 再把结果接回
   * 渠道那条旧消息只会显示无关输出。判据刻意用**入口**而不是消息文本 ——
   * retryLastError 的零产出分支重发的是原文, 文本上与新消息无从区分, 而它走的是
   * pendingQueue.unshift、不经这两个用户输入入口, 于是不会自我作废。
   */
  onUserEnqueue?: (sessionId: string) => void;
  /** A new message from a person (not retransmitted, not automatic) entered the queue. */
  onOwnerMessage?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /**
   * 真人消息刚进队、尚未 drain / sendToAgent。灵动岛用它在 agent 进程拉起前
   * 就进入 running 并播开始音效,避免「任务开始」跟着 isRunning 一起晚响。
   */
  previewQueuedUserTurn?: (sessionId: string, item: AgentInputQueuedMessage) => void;
  /**
   * 自动输入推进了会话，但不构成真人介入，也不能重置自动恢复预算。`item` 是这条自动输入(协同消息等)，
   * host 据此判断要不要按「有人接手」处理(供应商组：Lead 给 Worker 发来消息即开始新的一轮)。
   */
  onAutomaticEnqueue?: (sessionId: string, item?: AgentInputQueuedMessage) => void;
  /**
   * 派发失败后队列可能已空(项目已从队列移除但未被放回时)回调。
   * host 用它触发 notifyQueueEmptied, 让 AgentIsland 中因队列非空而延迟的完成事件得到补发。
   * Thread 3 fix: drain/dispatchCompact 失败路径在 item 未回退到队列时调用。
   */
  onQueueEmptied?: (sessionId: string) => void;
  /**
   * 该会话是否有「turn 结束后生效」的凭证切换 pending(PendingCredentialSwitchService)。
   * pending 存在期间不派发新 turn —— 否则排队消息会抢在旧凭证形态上跑掉;apply 完成
   * 后 host 调 wakeSession 恢复派发。
   */
  hasPendingCredentialSwitch?: (sessionId: string) => boolean;
  /**
   * 排队输入崩溃恢复(issue #761)。persistQueueSnapshot:队列内容变化时覆盖写
   * 快照(items 为空且无报告停止标记时删行),实现方自行 fire-and-forget + 保序,绝不阻塞派发;
   * loadClearBoundary:ensureQueueRestored 恢复快照前先水合 durable /clear 边界；
   * loadQueueSnapshot:随后读回快照。生产侧三者一起注入，任一读取失败都保持未恢复态。
   */
  persistQueueSnapshot?: (
    sessionId: string,
    items: AgentInputQueueSnapshotItem[],
    orcaReportsStopped?: boolean,
    queuePausedByUser?: boolean,
  ) => void | Promise<void>;
  loadClearBoundary?: (sessionId: string) => Promise<unknown>;
  loadQueueSnapshot?: (sessionId: string) => Promise<AgentInputQueuedMessage[] | AgentInputQueueSnapshotState>;
  getPersistedClientIds?: (sessionId: string, clientIds: string[], batchRecoveryIds?: ReadonlySet<string>) => Promise<Set<string>>;
  getQueueAttachmentReceipts?: (sessionId: string, clientId: string) => QueuedAttachmentReceipt[];
  restoreQueueAttachments?: (sessionId: string, clientId: string, receipts: QueuedAttachmentReceipt[]) => void;
}

/** The batch source and the members after its head, in their original order. */
interface QueuedReplayBatch {
  source: string;
  followers: AgentInputQueuedMessage[];
}

interface ActiveTurn {
  /** Retained after steering receipt cleanup until this turn ends. */
  latestSteeringClientId?: string;
  /** Display provenance only; never changes input scheduling or execution. */
  replyInputClientIds?: string[];
  item: AgentInputQueuedMessage | null;
  bypassQueuePause?: boolean;
  /** Original rows reserved for this send; never collapse their delivery identities. */
  batchItems?: AgentInputQueuedMessage[];
  batchPersistedClientIds?: Set<string>;
  /** The row whose write is in flight; it may land after a pre-dispatch Stop. */
  persistingClientId?: string;
  delivery: AgentInputDelivery;
  messageUuid: string;
  createdAt: string;
  generation: number;
  clearBoundaryMs: number | null;
  persisted: boolean;
  persisting: boolean;
  sendStarted: boolean;
  dispatchLifecycle: ActiveTurnDispatchLifecycle;
  pendingTerminalEvent: ActiveTurnTerminalEvent | null;
  /** 当前 vendor turn 由哪条 Continue 合成项发起；同轮 steer 会继承它。 */
  continuationOwnerClientId: string | null;
  controlKind?: 'compact';
  /** maker-core turn generation captured at vendor dispatch; leftover reclaim must match it. */
  vendorTurnGeneration: number | null;
  /** Already-durable Worker input for stream failure while a steer row is still being saved. */
  workerRecoverySource?: {
    runtime: object;
    item: AgentInputQueuedMessage;
    signal: AbortSignal;
    recoveryAbandonment: number;
  };
  workerSteerPersistenceError?: string;
  /**
   * `vendorTurnGeneration` before a host continuation adopted a newer one
   * (见 noteHostTurnContinuation)。续跑 send 在派发确认前失败时用它还原绑定；
   * `undefined` 表示当前没有待回滚的采纳。
   */
  preContinuationVendorTurnGeneration?: number | null;
  /**
   * 供应商组在发送前等原电脑恢复(这条还没派出去，provider-groups.md §6.1)：投影的进行中行显示
   * 「重新连接中 n/5」。挂在这一轮上，轮次结束或换掉即一起消失。
   */
  providerGroupReconnect?: AutoResumeInfo;
  reconnectRecovery?: AbortController;
  schedulerAccepted?: boolean;
  stopped?: boolean;
}

interface PendingCompactRequest {
  createOpts: AgentInputCreateOpts;
  userName?: string;
  beforeMutation?: () => Promise<void>;
  waitForClientIds: string[];
}

type ActiveTurnDispatchLifecycle =
  'preparing' | 'awaiting-dispatch-hooks' | 'sending' | 'dispatched';

type ActiveTurnTerminalEvent =
  | { type: 'done' }
  // signals 必须跟着一起暂存:这条 error 落库完成后才在
  // settlePendingTerminalEventAfterPersist 里结算,那时原始事件已经不在手上,
  // 少存就会让"error 早于持久化完成"的时序拿不到判据、自动续跑静默失效。
  | {
      type: 'error';
      message?: string;
      signals?: Omit<InterruptedTurnErrorSignals, 'message'>;
      /**
       * 纯判定认为它有可能被自愈接管（`isResumableTurnErrorCandidate`）。为 true 时红横幅
       * 与 error 行落库都先按住，等 `settlePendingTerminalEventAfterPersist` 做出真正决策。
       */
      resumableCandidate?: boolean;
      /**
       * 决策还没做出时用户已经自己接手（发了新消息 / 插话）→ 结算时不再接管，回落成常规
       * 错误呈现。缺了它，用户接手之后延后结算还会再接管一次，把一条隐藏续跑指令插到他
       * 那条消息前面（greptile P1）。
       */
      supersededByUser?: boolean;
    };

type AgentInputSendFailure = Extract<
  AgentInputSendResult,
  { accepted: false } | { dispatched: false }
>;

interface SessionInputState {
  /** Runtime courtesy clock; never persisted or used for list ordering. */
  lastUserActionAt: number | null;
  /** Last committed route while a crash snapshot may still be loading. */
  queuedRoute: Pick<AgentInputCreateOpts, 'model' | 'providerId' | 'effort' | 'fastMode'> | null;
  pendingQueue: AgentInputQueuedMessage[];
  unsentInputs: Map<string, UnsentInput<AgentInputQueuedMessage>>;
  pendingCompacts: PendingCompactRequest[];
  steeringQueueClientIds: string[];
  /** Identity of the currently owned steer transaction for each visible clientId. */
  steeringRequestTokens: Map<string, symbol>;
  /** Direct composer steers have no pendingQueue row while delivery is still reversible. */
  directSteeringItems: AgentInputQueuedMessage[];
  /**
   * 最近已由 provider steer 受理的消息（按 messageUuid 索引）。
   * 若底层引擎（Claude Code）在 Stop 退休 Query 时报告某条 steer 从未被模型消费，
   * 宿主可据此撤销其提前落库的气泡并把原消息退回暂停队列。
   */
  acceptedSteersByUuid: Map<
    string,
    {
      item: AgentInputQueuedMessage;
      generation: number;
      clearBoundaryMs: number | null;
      vendorTurnGeneration: number | null;
      messageUuid: string;
    }
  >;
  /** 已被 Stop 判定为未消费并退回队列的 steer messageUuid，防止并发落库残留气泡。 */
  retractedSteerUuids: Set<string>;
  /** 最近一次 Stop 是否保留/暂停未发出的消息（供延迟到达的 cancelled steer / discarded steer 决策）。 */
  lastStopPreservedQueue: boolean;
  lastStopPauseQueue: boolean;
  queuePaused: boolean;
  /** Main-only Stop/rewind latch, persisted even when no report is queued. */
  orcaReportsStopped?: boolean;
  /**
   * 当前 queuePaused 是否来自崩溃快照恢复(restoreQueueSnapshot 的静默会话分支),
   * 而非用户显式 Stop / steer 不确定投递。区分的意义:恢复暂停只是"重启后不自动
   * 替用户发送"的保护,用户在会话里的任何显式输入(composer 发送 / 中断横幅
   * 「继续任务」等,均经 INPUT_ENQUEUE 携带 resumeRestorePausedQueue)即视为
   * 放行;而用户显式 Stop 出来的暂停必须保持,不许新输入静默释放旧队列。
   */
  queuePausedByRestore: boolean;
  /** Queue head whose steer delivery is unknown; its protective pause needs an explicit user decision. */
  uncertainDeliveryClientId: string | null;
  queueExpanded: boolean;
  queueInteractionLocks: string[];
  /**
   * 谁在持有 `execution-pause`（#15052）：用户显式暂停与排队写盘守卫各自登记，
   * 先释放的一方不能替另一方解除暂停。
   */
  executionPausedByOwner: boolean;
  executionPauseWriteHolders: number;
  /** Interaction locks that must survive a later user Stop. */
  interactionLocksPreservedOnStop: string[];
  queueEditLocks: string[];
  queueAbortPending: boolean;
  activeTurn: ActiveTurn | null;
  /** Last completed owner input, only reusable by a wake-up of that live SDK turn. */
  providerContinuationCandidate?: { turn: ActiveTurn; sessionIdentity: object };
  error: string | null;
  detachedSteerPersistenceError: {
    message: string;
    recoveryClientId?: string;
  } | null;
  /** Stable error reason for live projections; null when no terminal error is active. */
  errorReason: string | null;
  errorPersistBinding: { message: string; persistId: string } | null;
  /** The failed scheduled input was persisted before its recovery was released. */
  errorCanContinue: boolean;
  /** Bounded structured details for tool-loop terminal errors. */
  toolLoop: AgentInputToolLoopDetails | null;
  outputLimit: OutputLimitDetails | null;
  stickyError: string | null;
  /**
   * 中断自愈接管中（退避窗口内）时的展示信息；`null` = 未接管。
   *
   * 非 null 时 `error` 必为 null：自愈过程只在聊天流里显示低调的活动行，不弹红横幅
   * （见 `AgentInputProjection.autoResumePending`）。由 host 在终态 error 那一刻同步决定，
   * 补发成功、用户接手（`enqueue` / `clearError`）或放弃时清除 —— 因此它也是"这次自愈
   * 是否仍然有效"的唯一判据（`performRetryLastError` 的 auto 路径据此收手）。
   */
  autoResumePending: AutoResumeInfo | null;
  /** 最新自动接管 attempt；展示态落库后仍保留到 vendor accepted 或明确失败。 */
  autoResumeAttemptToken: number | null;
  workerRecoveryAbandonment: number;
  /**
   * 账号限额等待计划。终态错误那一刻登记候选（`resumeAt: null`，绑定当时的 recovery），
   * host 求出重置时刻后用同一令牌 `armUsageLimitWait` 才生效。只在那个 recovery 仍在、
   * 错误仍在时有效：用户发新消息 / 重试 / 收下错误 / 清空任务都会换掉 recovery，等待随之
   * 失效，不需要在每个用户入口单独撤销；迟到的旧查询也挂不到新错误上。
   */
  usageLimitWait: {
    resumeAt: number | null;
    token: number;
    recovery: NonNullable<AgentInputRecovery>;
  } | null;
  /**
   * 断网/远端设备不可达持久化等待计划。与 usageLimitWait 同款：绑定登记时的 recovery，
   * 用户发消息 / 手动重试 / 取消 / 清空换掉 recovery 即自动失效。
   */
  networkRecoveryWait: {
    expiresAt: number | null;
    reason: AgentInputNetworkRecoveryReason | null;
    token: number;
    recovery: NonNullable<AgentInputRecovery>;
  } | null;
  /**
   * 供应商组正在为这次错误换电脑(docs/product-rules/provider-groups.md §6.1)：错误仍是当前状态，
   * 重试入口与限额等待候选照旧绑定它，只是投影里先不呈现(换成了就不出现，组里都不行才出来)。
   * 绑定登记时的 recovery：续跑、用户接手、清空换掉 recovery 即自然失效，不需要在每个入口单独撤。
   */
  providerGroupSwitchHold: {
    /** 每次登记唯一：host 暂存的 error 行与结算都按它对号，迟到的旧结算不会碰到下一次失败。 */
    id: number;
    recovery: NonNullable<AgentInputRecovery>;
    cause: AutoResumeAgentSwitchCause;
    /** 投影里的进行中行：换电脑时「正在换一台电脑继续」，先等原电脑恢复时「重新连接中 n/5」。 */
    info: AutoResumeInfo;
  } | null;
  /**
   * Queue-head remote startup restart recovery lease owned directly by this
   * coordinator: binds retry budget, fixed 3-minute deadline, wakeup listeners,
   * cancellation signal, and waiting projection to the exact undispatched
   * queue-head `clientId`.
   */
  remoteStartupLease: {
    clientId: string;
    agentDeviceId: string;
    ownerScope: string | null;
    deadlineAt: number;
    used: number;
    attemptToken: number;
    timer: ReturnType<typeof setTimeout> | null;
    offRecovered: (() => void) | null;
    abortController: AbortController;
    errorMessage: string;
    info: AutoResumeInfo;
    awaitingWake: boolean;
  } | null;
  remoteStartupSessionTotal: number;
  recovery: AgentInputRecovery;
  drainScheduled: boolean;
  drainWakeupGeneration: number;
  /** Codex emits terminal error followed by done; queued work must not drain between the pair. */
  pendingExternalTerminalDone: boolean;
  pendingExternalTerminalDoneTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Identity of the current user-stop abort boundary. An old abort promise may
   * settle after clearSession/new turn; its cleanup must not release the newer
   * turn's boundary or clear its activeTurn.
   */
  abortBoundaryToken: symbol | null;
  /**
   * Session.abort() may settle before maker-core publishes the idle state. Keep
   * rechecking the same abort boundary until the live turn is idle or a newer
   * state invalidates it.
   */
  abortReconcileRetryTimer: ReturnType<typeof setTimeout> | null;
  sessionRunningRetryTimer: ReturnType<typeof setTimeout> | null;
  sessionRunningRetryGeneration: number | null;
  /** 当前 retry timer 绑定的队首/compact owner；队首变化时必须替换 timer policy。 */
  sessionRunningRetryOwnerKey: string | null;
  sessionRunningRetryDelayMs: number | null;
  /** 保护新 generation 的 timer 不被旧 generation 的迟到 callback 清掉。 */
  sessionRunningRetryToken: symbol | null;
  /**
   * First time we saw live-idle + tracker-busy while queued work was blocked.
   * Terminal events may still be in Session's AsyncQueue after the handle
   * flips idle; reconcile only after SESSION_RUNNING_RETRY_DELAY_MS.
   */
  staleLiveIdleSinceMs: number | null;
  /** Leftover terminal fence: Session incarnation + the generation that was reclaimed. */
  fencedStaleTerminal: { instanceId: string; generation: number } | null;
  /**
   * Host-intentionally ignored terminal (planned cc-mgr upgrade close).
   * Bound to the emitting Session incarnation + generation. Session still
   * records the error snapshot; leftover/paired-done must not re-synthesize
   * it as a user-visible recovery, and a replacement Session must not consume
   * a stale marker after generation restart.
   */
  suppressedTerminalError: {
    instanceId: string;
    generation: number;
    reason: string;
  } | null;
  /**
   * 发送撞上 CREDENTIAL_SWITCH_BUSY 后的可见等待态:队首保留,挡路会话 turn 结束
   * (onExternalTurnSettled)或兜底定时器触发自动重发。clientId 绑定等待中的那条
   * 消息 —— 队列可拖拽重排,等待态必须跟消息走而不是跟"队首"这个位置走。null = 无等待。
   */
  credentialSwitchWait: { clientId: string; blockedBySessionIds: string[] } | null;
  credentialSwitchRetryTimer: ReturnType<typeof setTimeout> | null;
  credentialSwitchRetryGeneration: number | null;
  botCapabilityRefreshVersion: number;
  /**
   * 近期已受理的 enqueue clientId 环形窗口(容量小、常驻内存)。用于控制端弱网
   * 重发的幂等判定:同 clientId 的重复投递即使原 turn 已极快结束(不在队列 /
   * activeTurn 里)也能被识破,不再二次入队。
   */
  recentEnqueuedClientIds: string[];
  withdrawnQueueClientIds: string[];
  generation: number;
  /** Latest authoritative `/clear` token for device-link optimistic input preconditions. */
  clearBoundaryMs: number | null;
}

interface PendingAutoResumeRecovery {
  sessionId: string;
  stateRef: SessionInputState;
  /** The continuation entry owns cancellation; activity metadata is presentation only. */
  recoveryOwner: 'interrupted' | 'quota-reset' | 'provider-group' | 'network-recovery';
  /** Immediate account handoff must still be true after ordinary send preparation. */
  beforeDispatch?: () => Promise<void>;
  recovery: Extract<AgentInputRecovery, { kind: 'active-turn' }>;
  error: string | null;
  errorReason: string | null;
  errorPersistBinding: SessionInputState['errorPersistBinding'];
  toolLoop: AgentInputToolLoopDetails | null;
  outputLimit: OutputLimitDetails | null;
  stickyError: string | null;
  autoResumeInfo: AutoResumeInfo | null;
  /** 中断自愈的 attempt 令牌；额度重置后的自动继续不走那套记账，为 null。 */
  attemptToken: number | null;
}

function createInitialInputState(
  generation = 0,
  clearBoundaryMs: number | null = null,
  fencedStaleTerminal: { instanceId: string; generation: number } | null = null,
): SessionInputState {
  return {
    lastUserActionAt: null,
    queuedRoute: null,
    pendingQueue: [],
    unsentInputs: new Map(),
    pendingCompacts: [],
    steeringQueueClientIds: [],
    steeringRequestTokens: new Map(),
    directSteeringItems: [],
    acceptedSteersByUuid: new Map(),
    retractedSteerUuids: new Set(),
    lastStopPreservedQueue: false,
    lastStopPauseQueue: false,
    queuePaused: false,
    queuePausedByRestore: false,
    uncertainDeliveryClientId: null,
    queueExpanded: false,
    queueInteractionLocks: [],
    executionPausedByOwner: false,
    executionPauseWriteHolders: 0,
    interactionLocksPreservedOnStop: [],
    queueEditLocks: [],
    queueAbortPending: false,
    activeTurn: null,
    error: null,
    detachedSteerPersistenceError: null,
    errorReason: null,
    errorPersistBinding: null,
    errorCanContinue: false,
    toolLoop: null,
    outputLimit: null,
    stickyError: null,
    autoResumePending: null,
    autoResumeAttemptToken: null,
    workerRecoveryAbandonment: 0,
    usageLimitWait: null,
    networkRecoveryWait: null,
    providerGroupSwitchHold: null,
    remoteStartupLease: null,
    remoteStartupSessionTotal: 0,
    recovery: null,
    drainScheduled: false,
    drainWakeupGeneration: 0,
    pendingExternalTerminalDone: false,
    pendingExternalTerminalDoneTimer: null,
    abortBoundaryToken: null,
    abortReconcileRetryTimer: null,
    sessionRunningRetryTimer: null,
    sessionRunningRetryGeneration: null,
    sessionRunningRetryOwnerKey: null,
    sessionRunningRetryDelayMs: null,
    sessionRunningRetryToken: null,
    staleLiveIdleSinceMs: null,
    fencedStaleTerminal,
    suppressedTerminalError: null,
    credentialSwitchWait: null,
    credentialSwitchRetryTimer: null,
    credentialSwitchRetryGeneration: null,
    botCapabilityRefreshVersion: 0,
    recentEnqueuedClientIds: [],
    withdrawnQueueClientIds: [],
    generation,
    clearBoundaryMs,
  };
}

/** 候选仍代表用户所见：登记时的 recovery 未被替换、错误仍在、没有别的自愈接管。 */
function isUsageLimitCandidateCurrent(state: SessionInputState, token?: number): boolean {
  const wait = state.usageLimitWait;
  return (
    wait !== null &&
    (token === undefined || wait.token === token) &&
    wait.recovery === state.recovery &&
    state.error !== null &&
    state.autoResumePending === null
  );
}

/** 已排期（有自动继续时刻）且仍有效的等待。 */
function isUsageLimitWaitLive(state: SessionInputState, token?: number): boolean {
  return state.usageLimitWait?.resumeAt != null && isUsageLimitCandidateCurrent(state, token);
}

/** 断网恢复候选仍代表当前错误状态：recovery 未换、错误仍在、无其他自愈接管。 */
function isNetworkRecoveryCandidateCurrent(state: SessionInputState, token?: number): boolean {
  const wait = state.networkRecoveryWait;
  return (
    wait !== null &&
    (token === undefined || wait.token === token) &&
    wait.recovery === state.recovery &&
    state.error !== null &&
    state.autoResumePending === null
  );
}

/** 已挂起（有 24h 截止时刻与等待原因）且仍有效的断网恢复等待。 */
function isNetworkRecoveryWaitLive(state: SessionInputState, token?: number): boolean {
  return (
    state.networkRecoveryWait?.expiresAt != null &&
    state.networkRecoveryWait?.reason != null &&
    isNetworkRecoveryCandidateCurrent(state, token)
  );
}

/**
 * 换电脑期间进行中行的内容。`error` 只用来让 renderer 认出随后到达的终态 event 是同一次失败的回声(不再点亮
 * 横幅)。换电脑时次数都给 0(不是重连)，旧端按普通的「重新连接中」显示、不带次数；先等原电脑恢复时就是一次
 * 普通的重连：不带 groupSwitchPending，新旧端都显示「重新连接中 n/5」，展开看原因。
 */
function providerGroupSwitchHoldInfo(
  cause: AutoResumeAgentSwitchCause,
  error: string | undefined,
  progress: { attempt: number; maxAttempts: number; providerRestarting?: true } | null,
): AutoResumeInfo {
  const base = error ? { error } : {};
  return progress
    ? {
        ...base,
        attempt: progress.attempt,
        maxAttempts: progress.maxAttempts,
        sessionTotal: 0,
        ...(progress.providerRestarting ? { providerRestarting: true as const } : {}),
      }
    : { ...base, attempt: 0, maxAttempts: 0, sessionTotal: 0, groupSwitchPending: { cause } };
}

/** 换电脑期间先不呈现的那次错误仍是当前状态：登记时的 recovery 没被换掉、错误仍在、没有别的自愈接管。 */
function isProviderGroupSwitchHoldLive(state: SessionInputState): boolean {
  const hold = state.providerGroupSwitchHold;
  return (
    hold !== null &&
    hold.recovery === state.recovery &&
    state.error !== null &&
    state.autoResumePending === null
  );
}

function readSessionInstanceId(identity: object | null | undefined): string | null {
  if (!identity || typeof identity !== 'object') return null;
  const id = (identity as { instanceId?: unknown }).instanceId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export function isMatchingFencedStaleTerminal(
  fence: { instanceId: string; generation: number } | null | undefined,
  meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
): boolean {
  if (!fence) return false;
  return (
    typeof meta?.sessionTurnGeneration === 'number' &&
    typeof meta.sessionInstanceId === 'string' &&
    meta.sessionInstanceId === fence.instanceId &&
    meta.sessionTurnGeneration <= fence.generation
  );
}
/**
 * 首次进入 main 队列边界时冻结原始合成指令意图。IPC payload 属不可信输入，
 * 因此即使 renderer 带了同名字段也必须从当下原始 text 重新计算。
 */
/**
 * 停点(held)只能由宿主的 hold/release 与崩溃快照恢复写入。
 *
 * 入队/替换的正文都来自 renderer、device-link 控制端或共享任务访客,`held` 一旦
 * 跟着 wire 载荷进来就会挡住这条及之后的派发(访客没有 set-hold 权限,却能用
 * 允许的 enqueue 达到同样效果)。所以在每个外部入口剥掉它。
 */
function stripHostOwnedQueueMarkers(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  if (item.held === undefined && item.queueSteerDeferredSelection === undefined && item.pendingBatchDispatch === undefined) return item;
  const { held: _held, queueSteerDeferredSelection: _selection, pendingBatchDispatch: _pending, ...rest } = item;
  return rest;
}

function captureOriginalSyntheticTrigger(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  return {
    ...item,
    originalSyntheticTrigger: syntheticTriggerKind(item.text) ?? undefined,
  };
}

/**
 * Stamp the acceptance boundary with the controlled host's clock.  Remote
 * renderer timestamps are presentation data and may come from a device with a
 * different wall clock; they must never decide whether a crash-restored item
 * predates a host-side /clear.
 */
function stampHostAcceptedAt(
  item: AgentInputQueuedMessage,
  clearBoundaryMs: number | null,
): AgentInputQueuedMessage {
  // The restore fence is inclusive (`<=`).  If a clear and acceptance share a
  // millisecond, the acceptance must still belong to the new epoch; otherwise
  // a crash in that millisecond would silently drop the user's message.
  const minimumPostClearAt = clearBoundaryMs === null ? 0 : clearBoundaryMs + 1;
  return { ...item, hostAcceptedAtMs: Math.max(Date.now(), minimumPostClearAt) };
}

/**
 * 老崩溃快照没有 originalSyntheticTrigger；从仍保留的原始 text 补齐。新版
 * 快照则保留首次入队时冻结的值，因为正文可能已经被 Ghost rewrite。
 */
function normalizeRestoredSyntheticTrigger(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  if (item.originalSyntheticTrigger === 'continue' || item.originalSyntheticTrigger === 'generic') {
    return item;
  }
  return captureOriginalSyntheticTrigger(item);
}

type PersistAcceptedUserMessageResult = 'persisted' | 'stale' | 'failed';

/**
 * steered = provider accepted; queued = the coordinator still owns the row (ACK-uncertain
 * pause, or the queued row stayed in place); not-attempted = not delivered and nothing is
 * retained, so ordinary delivery is still safe; rejected = input screening discarded it.
 */
export type ControlSteerOutcome = 'steered' | 'queued' | 'not-attempted' | 'rejected';

/** What a steer attempt actually did, beyond the boolean UI contract. */
interface SteerObservation {
  providerAccepted: AgentInputQueuedMessage | null;
  policyBlocked: boolean;
}

interface SteerOptions {
  /** Main stamps this only for a new explicit composer input. */
  freshManualInput?: boolean;
  /** Host-only authority check after async preparation and before native injection. */
  beforeMutation?: () => Promise<void>;
  removeFromQueue?: boolean;
  touchUserSend?: boolean;
  /** 控制面插话不允许在 turn 结束竞态下退化成下一轮普通输入。 */
  fallbackToTurn?: boolean;
  /** 控制面初检捕获的 live Session 对象，防 session id 被新实例复用。 */
  expectedTurnSession?: object;
  /** 控制面初检捕获的 maker-core turn generation。 */
  expectedTurnGeneration?: number;
  /** Agent-chosen steer: never unpause the queue, and re-check its guard before dispatch. */
  controlInput?: { fromQueue: boolean; batch?: boolean };
}

function isNoActiveTurnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\[NO_ACTIVE_TURN\]|no active .*turn|has no active turn/i.test(msg);
}

function isStaleTurnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\[STALE_TURN\]/i.test(msg);
}

/**
 * steer 投递结果不确定(maker-core 的两类特征串):ack 超时 'did not acknowledge
 * within',或 Stop/close 赢在 ack 返回前的 post-send abort 'delivery uncertain'。
 * turn/steer 是 content-bearing RPC,请求发出后无法撤回——这两类失败下消息都可能
 * 已被迟到注入当前 turn。这类失败不能让该消息处于可重发状态(自动 drain 或用户
 * 按草稿重发都会让模型消费两次),必须物化进暂停队列交用户处置。
 */
function isSteerDeliveryUncertainError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /did not acknowledge within|delivery uncertain/i.test(msg);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTurnDispatchUnconfirmedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.code === 'TURN_DISPATCH_UNCONFIRMED' || rec.name === 'TurnDispatchUnconfirmedError';
}

function isSessionRunningError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'SESSION_RUNNING') return true;
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string' &&
    (message.startsWith('SESSION_RUNNING:') || message.startsWith('[SESSION_RUNNING]'))
  );
}

function isSessionRunningSendFailure(result: AgentInputSendFailure): boolean {
  return result.kind === 'host-send' && result.code === 'SESSION_RUNNING';
}

function isCredentialSwitchBusySendFailure(
  result: AgentInputSendFailure,
): result is Extract<AgentInputSendResult, { kind: 'host-send' }> & { code: 'CREDENTIAL_SWITCH_BUSY' } {
  return result.kind === 'host-send' && result.code === 'CREDENTIAL_SWITCH_BUSY';
}

/**
 * 用户自己接手了（发新消息 / 插话）→ 把还没做出接管决策的那条中断标成作废。
 *
 * 只对「决策推迟」那条时序有意义（已决策的接管由 `state.autoResumePending = null` 撤销）。
 * 非候选或没有暂存事件时是 no-op。
 */
function markPendingTerminalSupersededByUser(active: ActiveTurn | null): void {
  const pending = active?.pendingTerminalEvent;
  if (pending?.type !== 'error' || pending.resumableCandidate !== true) return;
  pending.supersededByUser = true;
}

function recordPendingTerminalEvent(active: ActiveTurn, event: ActiveTurnTerminalEvent): void {
  if (event.type === 'error') {
    active.pendingTerminalEvent = event;
    return;
  }
  if (!active.pendingTerminalEvent) {
    active.pendingTerminalEvent = event;
  }
}

function clearErrorProjectionSignals(
  state: Pick<SessionInputState, 'errorReason' | 'errorPersistBinding' | 'toolLoop' | 'outputLimit' | 'errorCanContinue'>,
): void {
  state.errorReason = null;
  state.errorPersistBinding = null;
  state.toolLoop = null;
  state.outputLimit = null;
  state.errorCanContinue = false;
}

function setErrorProjectionSignals(
  state: Pick<SessionInputState, 'errorReason' | 'toolLoop' | 'outputLimit' | 'errorCanContinue'>,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): void {
  state.errorReason =
    typeof signals?.reason === 'string' && signals.reason.length > 0 ? signals.reason : null;
  state.toolLoop = parseAgentInputToolLoopDetails(signals?.toolLoop) ?? null;
  state.outputLimit = parseOutputLimitDetails(signals?.outputLimit) ?? null;
  state.errorCanContinue = false;
}

function isActiveTurnDispatched(active: ActiveTurn): boolean {
  return active.dispatchLifecycle === 'dispatched';
}

/**
 * 这条消息是自动任务(scheduler)投进来的吗。
 *
 * Scheduler prompt 属于某一轮 run。它可以复用自动续跑，但不能被当作真人介入或
 * UI Continue；限额失败可保留 Retry，人工接手时必须脱离旧 FireContext。
 *
 * 判据抽成函数是因为它必须覆盖**所有**终态路径:派发失败、turn 终态 error、
 * 派发前会话关闭。前两轮只改了派发失败那一条,漏掉的两条照样造出重试入口
 * (review #944 第十八轮 P1)。
 */
function isSchedulerOriginItem(item: AgentInputQueuedMessage | null | undefined): boolean {
  return item?.origin?.kind === 'scheduler';
}

function isSchedulerManagedInput(item: AgentInputQueuedMessage | null | undefined): boolean {
  return isSchedulerOriginItem(item) && !isIndependentSchedulerOrigin(item?.origin);
}

/** Hooks reuse scheduler origin but have no live schedule run to resume. */
function isScheduledQuotaRecovery(
  item: AgentInputQueuedMessage | null | undefined,
  message?: string,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): boolean {
  return item?.origin?.kind === 'scheduler' && Boolean(item.origin.runId) &&
    isAccountUsageLimitError({ ...signals, message });
}

function isScheduledNetworkRecovery(
  item: AgentInputQueuedMessage | null | undefined,
  message?: string,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): boolean {
  return item?.origin?.kind === 'scheduler' && Boolean(item.origin.runId) &&
    classifyNetworkRecoveryReason({ ...signals, message }) !== null;
}

function isScheduledRestartRecovery(
  item: AgentInputQueuedMessage | null | undefined,
  signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
): boolean {
  return signals?.reason === 'remote_agent_restarted' &&
    item?.origin?.kind === 'scheduler' && Boolean(item.origin.runId);
}

/** Scheduler / Orca / tool-sent session inputs are automation, not a fresh human intervention. */
function isAutomaticOriginItem(item: AgentInputQueuedMessage | null | undefined): boolean {
  return !isManualSchedulerContinuation(item) && isAutomaticInputOriginKind(item?.origin?.kind);
}

// A same-process receipt: wire input and restored automation cannot impersonate
// a fresh Continue click. Object spreads preserve it; JSON persistence does not.
const manualSchedulerContinuation = Symbol('manual-scheduler-continuation');
const startupInterruptedContinuation = Symbol('startup-interrupted-continuation');
export function markManualSchedulerContinuation(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  return Object.assign(item, { [manualSchedulerContinuation]: true as const });
}
function isManualSchedulerContinuation(item: AgentInputQueuedMessage | null | undefined): boolean {
  return (item as (AgentInputQueuedMessage & { [manualSchedulerContinuation]?: true }) | undefined)?.[manualSchedulerContinuation] === true;
}

function isUiContinuationItem(item: AgentInputQueuedMessage): boolean {
  return (!isSchedulerOriginItem(item) || isManualSchedulerContinuation(item))
    && item.originalSyntheticTrigger === 'continue';
}

function isActiveTurnBeforeVendorDispatch(
  active: ActiveTurn,
  options?: { allowUnreservedHostSend?: boolean },
): boolean {
  return (
    !isActiveTurnDispatched(active) &&
    (!active.sendStarted ||
      active.persisting ||
      active.dispatchLifecycle === 'awaiting-dispatch-hooks' ||
      (options?.allowUnreservedHostSend === true && !active.persisted && active.vendorTurnGeneration === null))
  );
}

function isSendDispatched(
  result: AgentInputSendResult,
): result is Extract<AgentInputSendResult, { kind: 'session-dispatch'; dispatched: true }> {
  return result.kind === 'session-dispatch' && result.dispatched;
}

function sendFailureMessage(result: AgentInputSendFailure): string {
  if (result.kind === 'host-send') return `${result.code}: ${result.message}`;
  return `${result.reason}: ${result.message}`;
}

const REMOTE_COMPAT_QUEUE_REFUSAL = 'REMOTE_COMPAT_MODE_UNSUPPORTED';
const MAX_UNSENT_INPUTS = 4;
type SnapshotQueueItem = AgentInputQueueSnapshotItem & { dispatchRefusal?: unknown };

function sendFailureLogFields(result: AgentInputSendFailure): Record<string, unknown> {
  if (result.kind === 'host-send') {
    return {
      kind: result.kind,
      code: result.code,
      message: result.message,
    };
  }
  return {
    kind: result.kind,
    source: result.source,
    reason: result.reason,
    context: result.context,
    message: result.message,
  };
}

/** 主机生成的隐藏指令或自动续跑:沿用原条目的来源,但不是来源方说的话。 */
function isHostGeneratedSteerItem(item: AgentInputQueuedMessage): boolean {
  if (item.autoResume === true || item.agentOmitsTriggerPrefix === true) return true;
  return isSyntheticTriggerText(item.text.trimStart())
    || isSyntheticTriggerText((item.persistedContent ?? '').trimStart());
}

function canKeepUnsentInput(item: AgentInputQueuedMessage): boolean {
  return item.clientId.length <= 256
    && !isAutomaticOriginItem(item) && !isHostGeneratedSteerItem(item)
    && !item.sharedTaskAuthor && !item.sourcePlugin && !item.botTaskCoordination
    && !item.directSessionRecovery && !Object.hasOwn(item, TASK_ACTION_INPUT_GUARD)
    && !Object.hasOwn(item, MCP_APP_MESSAGE_GUARD)
    && !item.retrySourceClientId && !item.orcaReportDelivery;
}

function rebaseQueuedItemRoute(
  item: AgentInputQueuedMessage,
  route: Pick<AgentInputCreateOpts, 'model' | 'providerId' | 'effort' | 'fastMode'>,
): void {
  // A scheduled run can select its own route for this one execution.
  if (isSchedulerManagedInput(item)) return;
  item.model = route.model;
  item.createOpts.model = route.model;
  item.createOpts.providerId = route.providerId;
  item.createOpts.effort = route.effort;
  item.createOpts.fastMode = route.fastMode;
  if (route.effort) item.effort = route.effort;
}

function requiresOrcaReportPersistence(item: AgentInputQueuedMessage): boolean {
  return Boolean(item.orcaReportDelivery || item.orcaReportDeliveryFence === true
    || item.mergedDeliveryClientIds?.length);
}

/** Trusted desktop and scheduler inputs may recover a stopped shared start. */
function isManualUiOrigin(origin: AgentInputQueuedMessage['origin']): boolean {
  return !origin || ['desktop', 'scheduler'].includes((origin as { kind?: unknown }).kind as string);
}

function isDirectGroupAccountFailure(signals: InterruptedTurnErrorSignals): boolean {
  const reason = signals.reason;
  // A bridge can fail before reading the input. Its reason takes precedence
  // over account-looking exception text.
  if (reason && reason !== UPSTREAM_OVERLOAD_REASON) return false;
  const decision = decideProviderGroupFailure(signals, 'run');
  return decision.action === 'switch' && decision.cool && !decision.connection;
}

function isDirectOrcaGroupRecoveryInput(item: AgentInputQueuedMessage, allowTrustedHostDirect?: boolean): boolean {
  return Boolean(item.createOpts.orcaRole && (item.sourcePlugin ||
    (!allowTrustedHostDirect && canRecoverDirectSessionOrigin(item.origin) &&
      typeof item.autoReviewUserText === 'object' && item.autoReviewUserText.kind === 'agent-request')));
}

type DirectInputReceipt = {
  generation: number;
  item: AgentInputQueuedMessage;
  signal: AbortSignal;
  confirmed: boolean;
};

/** These callbacks belong to one runtime/generation. Confirming a consumed receipt does nothing. */
export type DirectInputRecoveryReceipt = (() => void) & { confirm?: () => void };

export class AgentInputCoordinator {
  private readonly projectionHost = crypto.randomUUID();
  private readonly queueSteerInFlight = new Set<string>();
  private projectionSequence = 0;
  private readonly terminalRecoveryOwners = new WeakMap<object, {
    instanceId: string; generation: number;
  }>();
  // Direct handoffs bypass the queue. Bind recovery to the actual runtime and turn
  // without making the original send a coordinator-owned input.
  private readonly directInputReceipts = new WeakMap<object, DirectInputReceipt>();
  private readonly providerGroupOnlyDirectInputs = new WeakSet<AgentInputQueuedMessage>();

  rememberDirectWorkerInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): () => void {
    if (item.createOpts.orcaRole !== 'worker') return () => {};
    return this.rememberDirectInput(runtime, generation, item, signal);
  }

  rememberDirectLeadReport(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal): DirectInputRecoveryReceipt {
    if (item.createOpts.orcaRole !== 'lead') return () => {};
    return this.rememberDirectInput(runtime, generation, item, signal, true);
  }

  rememberDirectSessionInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal,
    modes: NonNullable<AgentInputQueuedMessage['directSessionRecovery']>,
    options?: { allowTrustedHostDirect?: boolean }): DirectInputRecoveryReceipt {
    const trustedOrigin = canRecoverDirectSessionOrigin(item.origin)
      || Boolean(item.sourcePlugin)
      || options?.allowTrustedHostDirect === true;
    if (!trustedOrigin) return () => {};
    const groupOnly = isDirectOrcaGroupRecoveryInput(item, options?.allowTrustedHostDirect);
    if (item.createOpts.orcaRole && !groupOnly) return () => {};
    return this.rememberDirectInput(runtime, generation, { ...item, directSessionRecovery: modes }, signal, groupOnly);
  }

  private rememberDirectInput(runtime: object, generation: number, item: AgentInputQueuedMessage, signal: AbortSignal,
    groupOnly = false): DirectInputRecoveryReceipt {
    if (groupOnly) {
      // Other engines can acknowledge send before rejecting the native prompt.
      // Use the live runtime, including remote proxies, rather than DB metadata.
      if (!('agentKind' in runtime) || (runtime.agentKind !== 'claude-code' && runtime.agentKind !== 'pi')) return () => {};
      this.providerGroupOnlyDirectInputs.add(item);
    }
    const receipt: DirectInputReceipt = { generation, item, signal, confirmed: !groupOnly };
    if (!signal.aborted) this.directInputReceipts.set(runtime, receipt);
    const revoke: DirectInputRecoveryReceipt = () => {
      if (this.directInputReceipts.get(runtime) === receipt) this.directInputReceipts.delete(runtime);
    };
    if (groupOnly) revoke.confirm = () => {
      if (this.directInputReceipts.get(runtime) === receipt) receipt.confirmed = true;
    };
    return revoke;
  }

  private readonly states = new Map<string, SessionInputState>();
  /** null waits for a local account snapshot, a device id waits for that executor. */
  private readonly accountWaits = new WeakMap<NonNullable<AgentInputRecovery>, string | null>();
  private readonly workerSubscriptionRetryUsed = new WeakSet<AgentInputQueuedMessage>();
  private readonly remoteAccountFallbackUsed = new WeakSet<AgentInputQueuedMessage>();
  private readonly botRouteIdleWaits = new WeakMap<AgentInputQueuedMessage, () => boolean>();
  private readonly botCapabilityRefreshWaits = new WeakMap<AgentInputQueuedMessage, {
    waiting: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  }>();
  // Stop can drop the active turn before the in-flight replacement reports
  // whether its send reached the executor. The transaction releases the claim.
  private readonly sharedReconnectClaims = new Map<string, { clientId: string; runId: string }>();
  /** 账号限额等待计划的单调令牌（跨会话唯一，迟到的 host 定时器据此失效）。 */
  private usageLimitWaitSeq = 0;
  /** 断网恢复等待计划的单调令牌。 */
  private networkRecoveryWaitSeq = 0;
  private providerGroupSwitchHoldSeq = 0;
  private remoteStartupAttemptSeq = 0;
  private readonly steerAbortControllers = new Map<string, Map<string, AbortController>>();
  /**
   * Stop clears visible steer markers before the provider promise necessarily settles. Retain
   * the latest request identity until every older request with the same clientId has settled so
   * a cancelled request cannot regain ownership after a replacement request has already won.
   */
  private readonly steerRequestLineages = new Map<
    string,
    Map<string, { latestToken: symbol; unsettledTokens: Set<symbol> }>
  >();
  /**
   * One clear/stop-scoped cancellation boundary per session generation.  The
   * vendor adapters can spend time converting attachments after the final
   * synchronous fence; aborting this signal keeps that late work from reaching
   * the provider after the input epoch has been superseded.
   */
  private readonly inputBoundaryAbortControllers = new Map<
    string,
    { generation: number; controller: AbortController }
  >();
  /**
   * 队列快照恢复簿记(issue #761)。故意放在 SessionInputState **外面**:
   * clearSession 会整体重建 state,若 restored 标记跟着 state 走,清空后的
   * emit 会因"未恢复"跳过持久化,旧快照删不掉,下次打开会话又诈尸。
   */
  private readonly restoredQueueSessions = new Set<string>();
  private readonly restoredUsageLimitRecoveries = new WeakSet<object>();
  /** Provenance survives a quota restore without reviving the expired FireContext. */
  private readonly quotaScheduleOrigins = new WeakMap<object, NonNullable<AgentInputQueuedMessage['origin']>>();
  private readonly acceptedHistoryReplays = new WeakSet<AgentInputQueuedMessage>();
  /** Rows persisted behind a batch head. Only once the batch was dispatched does a
   * zero-output retry of that head replay them with it; a pre-dispatch failure clears it. */
  private readonly persistedBatchFollowers = new WeakMap<AgentInputQueuedMessage, QueuedReplayBatch>();
  /** Retry copies of one failed batch, linked by identity so they dispatch as one turn again. */
  private readonly replayBatches = new WeakMap<AgentInputQueuedMessage, QueuedReplayBatch>();
  private readonly retrySwitchRevisions = new WeakMap<AgentInputQueuedMessage, number>();
  private readonly scheduledQuotaRetryItems = new WeakSet<object>();
  /** Model-only diagnostics follow the exact failed recovery and its queued continuation. */
  private readonly reconnectRecoveryNotes = new WeakMap<NonNullable<AgentInputRecovery> | AgentInputQueuedMessage, string>();
  /** The quota classification belongs to the recovery, and survives runtime/token replacement. */
  private readonly accountLimitRecoveries = new WeakSet<object>();
  /** Only this saved continuation can cross a restore pause; the ordinary queue stays paused. */
  private readonly restorePauseBypassItems = new WeakSet<AgentInputQueuedMessage>();
  /** Only this direct composer steer may jump ahead of a paused queue; remaining paused rows stay paused. */
  private readonly pauseBypassInputs = new WeakSet<AgentInputQueuedMessage>();
  private readonly orcaBatchDispatch = new WeakMap<AgentInputQueuedMessage, 'preparing' | 'unconfirmed'>();
  private readonly restoredUnconfirmedBatch = new WeakSet<AgentInputQueuedMessage>();
  private readonly restoredQueueItems = new WeakSet<AgentInputQueuedMessage>();
  /** Presentation only, owned by the exact pending input, never by its successor. */
  private readonly queuedRemoteCompatRefusals = new WeakSet<AgentInputQueuedMessage>();
  private readonly manualUiInputs = new WeakSet<AgentInputQueuedMessage>();
  private readonly freshManualInputs = new WeakSet<AgentInputQueuedMessage>();
  private readonly priorityInputs = new WeakSet<AgentInputQueuedMessage>();
  /**
   * Host-confirmed owner manual retries (and their provider-group continuations)
   * may trigger companion provider-group failover without rewriting origin or
   * owner-author boundaries. Never persisted or inherited by unattended inputs.
   */
  private readonly ownerManualCompanionFailoverItems = new WeakSet<AgentInputQueuedMessage>();
  // Provenance belongs to this queue object and this live target. An edit or
  // snapshot restore produces a new object and does not inherit eligibility.
  private readonly localSessionReconnectTargets = new WeakMap<AgentInputQueuedMessage, Session>();
  private readonly restoredOrcaReports = new WeakSet<AgentInputQueuedMessage>();
  private readonly restoreAttempted = new Set<string>();
  private readonly queueRestorePromises = new Map<string, Promise<void>>();
  private readonly lastQueueSnapshotJson = new Map<string, string>();
  /**
   * 自动重试项在真正 vendor dispatch 前仍可被 Stop / 新消息 / ghost block 丢弃。
   * 这段窗口里 `performRetryLastError` 已清掉原 recovery，按 clone clientId 暂存回滚信息，
   * 并用 stateRef 防止 clearSession 后迟到的旧结果复活新上下文。
   */
  private readonly pendingAutoResumeRecoveries = new Map<string, PendingAutoResumeRecovery>();
  /** Bound to the accepted input even if a scheduled continuation later hands it back. */
  private readonly reconnectRecoveries = new WeakMap<NonNullable<AgentInputRecovery>, ReconnectHandoff | 'accepted'>();
  /** Manual retries reading this recovery may overlap each other and a late Worker steer ACK. */
  private readonly manualRetryClaims = new WeakMap<Extract<AgentInputRecovery, { kind: 'active-turn' }>, number>();
  /** transient busy 期间同一 auto item 已尝试过的派发次数。 */
  private readonly autoResumeDispatchAttempts = new Map<string, number>();

  constructor(private readonly deps: AgentInputCoordinatorDeps) {}

  /**
   * 媒体回收器活引用取证(recycler.ts 的内存队列暂存区):序列化所有会话在
   * 内存中的排队/在途消息(pendingQueue + activeTurn 消息体 + recovery 项),
   * 供回收器按文本抽取 cindy-media 指纹当活引用——这些消息尚未(或可能不会)
   * 落库,其附件 blob 合法地处于零引用状态,清理时必须豁免。
   */
  collectQueuedPayloadTexts(): string[] {
    const texts: string[] = [];
    for (const state of this.states.values()) {
      if (state.pendingQueue.length > 0) texts.push(JSON.stringify(state.pendingQueue));
      if (state.activeTurn?.batchItems) texts.push(JSON.stringify(state.activeTurn.batchItems));
      else if (state.activeTurn?.item) texts.push(JSON.stringify(state.activeTurn.item));
      if (state.directSteeringItems.length > 0) {
        texts.push(JSON.stringify(state.directSteeringItems));
      }
      if (state.recovery) texts.push(JSON.stringify(state.recovery));
    }
    return texts;
  }

  /** A persisted user row and an input still in pre-dispatch hooks both precede this boundary. */
  getDispatchedInput(sessionId: string, clientIds: readonly string[]) {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active?.item || !isActiveTurnDispatched(active)) return undefined;
    const item = (active.batchItems ?? [active.item]).find(member => clientIds.includes(member.clientId));
    if (!item) return undefined;
    const agentKind = this.deps.getAgentKind(sessionId);
    return agentKind ? { clientId: item.clientId, agentKind } : undefined;
  }

  /** O(1), main-owned input attribution before synchronous provider events settle the turn. */
  getActiveInputClientId(sessionId: string, vendorGeneration?: number): string | null {
    const state = this.states.get(sessionId);
    const active = state?.activeTurn;
    if (!active) return null;
    if (vendorGeneration !== undefined && active.vendorTurnGeneration !== null
      && vendorGeneration !== active.vendorTurnGeneration) return null;
    // A human steering a private reply takes ownership of the resulting output.
    return active.latestSteeringClientId ?? active.item?.clientId ?? null;
  }

  /** Only a main-owned accepted receipt can silence this turn. Human steering restores visibility. */
  isActiveTaskCoordination(sessionId: string, vendorGeneration?: number): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    // Pending steering attribution precedes policy/attachment/provider acceptance.
    // Only replacement of active.item after acceptance may release this silence.
    return !!active?.item?.botTaskCoordination
      && (vendorGeneration === undefined || active.vendorTurnGeneration === null
        || vendorGeneration === active.vendorTurnGeneration);
  }

  /** Authority follows the active input, never pending steering or cumulative reply attribution. */
  getAcceptedInputProvenance(sessionId: string): {
    clientId: string; autoResume?: boolean; retrySourceClientId?: string; authoredText?: string; originKind?: string; orcaSenderSessionId?: string; delegatedRequest?: ForwardedRequestSource;
  } | null {
    const active = this.states.get(sessionId)?.activeTurn;
    const item = active?.item;
    // Native tools may arrive before sendToAgent returns its dispatch acknowledgement.
    if (!item || item.directSessionRecovery) return null;
    return { clientId: item.clientId, autoResume: item.autoResume,
      authoredText: typeof item.autoReviewUserText === 'string' ? item.autoReviewUserText : undefined,
      delegatedRequest: typeof item.autoReviewUserText === 'object' ? item.autoReviewUserText.request : undefined,
      originKind: item.origin?.kind,
      orcaSenderSessionId: item.origin?.kind === 'orca' ? item.origin.senderSessionId : undefined,
      retrySourceClientId: item.retrySourceClientId ?? item.supersedesUserClientId };
  }

  /** The current accepted input, not a previous history row or queued/failed steer. */
  getPhoneDiagnosticInputSource(sessionId: string) {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    if (item?.sharedTaskAuthor) return { kind: 'guest' as const };
    if (!this.inputHasOwnerAuthor(item, false) || !item?.sourceDevice || item.sourceDevice.platform !== 'mobile') return null;
    return { kind: 'mobile' as const, device: item.sourceDevice };
  }

  /** Account-scoped tools use the task's account; shared guests keep their own identity. */
  isActiveInputAccountScoped(sessionId: string): boolean {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    return !!item && !item.sharedTaskAuthor && !item.directSessionRecovery;
  }

  /**
   * Owner-only Host actions (app update) require the active input itself to be text
   * this account's user typed on Desktop or a same-account remote device. Automation,
   * other tasks, Orca, plugins, shared-task guests and automatic resumes never qualify.
   */
  isActiveInputOwnerAuthored(sessionId: string, vendorGeneration?: number): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    if (vendorGeneration !== undefined && active?.vendorTurnGeneration != null
      && vendorGeneration !== active.vendorTurnGeneration) return false;
    return this.activeInputHasOwnerAuthor(sessionId, false);
  }

  /**
   * Teammate principal only: an automatic resume/retry of the owner's own accepted input
   * still speaks for that owner request, and so does a host envelope (a companion group
   * round) carrying the owner's words the host verified. Neither is fresh owner input for
   * owner-only Host actions such as app update.
   */
  isActiveInputOwnerContinuation(sessionId: string): boolean {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    // A relay is not fresh owner input (updates and other owner-only actions
    // still use isActiveInputOwnerAuthored), but task actions retain its scope.
    const relayed = !!item && !item.directSessionRecovery && !item.sourcePlugin && !item.sharedTaskAuthor
      && verifiedOwnerRequestText(item.autoReviewUserText) !== undefined;
    return relayed || this.activeInputHasOwnerAuthor(sessionId, true, true);
  }

  private activeInputHasOwnerAuthor(sessionId: string, allowContinuation: boolean, allowHostEnvelope = false): boolean {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    return this.inputHasOwnerAuthor(item, allowContinuation, allowHostEnvelope);
  }

  /** Only the exact input held by this coordinator may use companion group recovery. */
  ownsCompanionProviderGroupInput(
    sessionId: string,
    context: { kind: 'failure'; token: number; lease?: object | null } | { kind: 'before-send'; clientId?: string; scheduled?: boolean },
  ): boolean {
    const state = this.states.get(sessionId);
    if (!state || this.isExecutionPaused(sessionId)) return false;
    let item: AgentInputQueuedMessage | null | undefined;
    if (context.kind === 'failure') {
      // A native close cancels the wait token while the group still owns its
      // captured recovery lease. User intervention invalidates that lease too.
      const current = isUsageLimitCandidateCurrent(state, context.token)
        || (context.lease != null && this.isUsageLimitRecoveryLeaseCurrent(sessionId, context.lease));
      if (state.activeTurn || state.autoResumePending || !current) return false;
      const recovery = state.recovery;
      item = recovery?.kind === 'active-turn' ? recovery.item
        : recovery?.kind === 'queue-head' ? state.pendingQueue.find(queued => queued.clientId === recovery.clientId) : undefined;
    } else {
      if (context.scheduled || !context.clientId) return false;
      item = state.activeTurn?.item;
      if (item?.clientId !== context.clientId) return false;
    }
    return this.inputHasOwnerAuthor(item, true) || this.hasOwnerManualCompanionFailover(item);
  }

  private hasOwnerManualCompanionFailover(item: AgentInputQueuedMessage | null | undefined): boolean {
    return Boolean(item && !item.sharedTaskAuthor && this.ownerManualCompanionFailoverItems.has(item));
  }

  private revokeOwnerManualCompanionFailover(state: SessionInputState): void {
    if (state.activeTurn?.item) this.ownerManualCompanionFailoverItems.delete(state.activeTurn.item);
    if (state.recovery?.kind === 'active-turn') {
      this.ownerManualCompanionFailoverItems.delete(state.recovery.item);
    }
    for (const item of state.pendingQueue) {
      this.ownerManualCompanionFailoverItems.delete(item);
    }
  }

  /** Host-owned quota input only; a scheduler-looking message is not a recovery lease. */
  scheduledQuotaOrigin(sessionId: string, clientId?: string): AgentInputQueuedMessage['origin'] {
    const state = this.states.get(sessionId);
    if (!state || this.isExecutionPaused(sessionId)) return undefined;
    let recovery = state.recovery;
    if (clientId) {
      if (state.activeTurn?.item?.clientId !== clientId) return undefined;
      const pending = this.pendingAutoResumeRecoveries.get(clientId);
      if (!pending) return this.scheduledQuotaRetryItems.has(state.activeTurn.item)
        ? this.quotaScheduleOrigins.get(state.activeTurn.item) : undefined;
      if (pending.stateRef !== state || pending.recoveryOwner === 'interrupted') return undefined;
      recovery = pending.recovery;
    } else if (!isUsageLimitCandidateCurrent(state) && !isNetworkRecoveryCandidateCurrent(state)) return undefined;
    const item = recovery?.kind === 'active-turn' ? recovery.item
      : recovery?.kind === 'queue-head' ? state.pendingQueue.find(item => item.clientId === recovery.clientId) : undefined;
    if (!item || item.sharedTaskAuthor) return undefined;
    const origin = item.origin ?? this.quotaScheduleOrigins.get(item);
    return origin?.kind === 'scheduler' && origin.runId ? origin : undefined;
  }

  private inputHasOwnerAuthor(item: AgentInputQueuedMessage | null | undefined, allowContinuation: boolean,
    allowHostEnvelope = false): boolean {
    // A trusted Desktop receipt (`origin.kind === 'desktop'`) is still owner input.
    const originKind = (item?.origin as { kind?: unknown } | undefined)?.kind;
    if (!item || item.directSessionRecovery || (originKind !== undefined && originKind !== 'desktop')) return false;
    if (item.sourcePlugin || item.sharedTaskAuthor || item.botTaskCoordination) return false;
    // A continuation keeps its source's author only when it names that source; the
    // host-generated "continue" text is never fresh owner input.
    const continuation = allowContinuation && !!item.retrySourceClientId;
    // The host wrapped the input in a model-only envelope (`agentOmitsTriggerPrefix`, never
    // accepted from renderer or device-link input) and kept beside it only the owner words it
    // verified (a companion group round the owner started). The words below decide; an
    // envelope without them, e.g. another member's message, has no owner author.
    const hostEnvelope = allowHostEnvelope && item.agentOmitsTriggerPrefix === true
      && item.originalSyntheticTrigger === 'generic';
    if (item.clientId.startsWith('plugin-task:')) return false;
    if (item.originalSyntheticTrigger && !hostEnvelope
      && !(continuation && item.originalSyntheticTrigger === 'continue')) return false;
    // Automatic continuations and zero-output retries are never fresh owner input.
    if (item.autoResume && !continuation) return false;
    const text = item.autoReviewUserText;
    return typeof text === 'string' && !!text.trim() && !text.startsWith('[UI_ACTION_TRIGGER]');
  }

  /** Inputs consumed by this native turn, excluding queued work and stale generations. */
  getActiveInputClientIds(sessionId: string, vendorGeneration?: number): string[] {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active || (vendorGeneration !== undefined && active.vendorTurnGeneration !== null
      && vendorGeneration !== active.vendorTurnGeneration)) return [];
    // A replayed batch answers every original row, not only its head's.
    const members = active.batchItems ?? (active.item ? [active.item] : []);
    return [...new Set([...(active.replyInputClientIds ?? []), ...members.flatMap(item =>
      [item.clientId, item.retrySourceClientId, item.supersedesUserClientId])].filter((id): id is string => !!id))];
  }

  /** Live ownership, not the deduplication window or a failed input awaiting manual retry. */
  isInputLive(sessionId: string, clientId: string): boolean {
    const state = this.states.get(sessionId);
    if (!state || !clientId) return false;
    const matches = (item: AgentInputQueuedMessage) => item.clientId === clientId
      || item.retrySourceClientId === clientId || item.supersedesUserClientId === clientId;
    if (this.getActiveInputClientIds(sessionId).includes(clientId)
      || state.pendingQueue.some(matches)
      || state.steeringQueueClientIds.includes(clientId)) return true;
    const recovery = state.recovery;
    return recovery?.kind === 'active-turn' && matches(recovery.item)
      && (state.autoResumePending !== null || isProviderGroupSwitchHoldLive(state)
        || (state.usageLimitWait?.recovery === recovery && state.usageLimitWait.resumeAt !== null)
        || (state.networkRecoveryWait?.recovery === recovery && state.networkRecoveryWait.expiresAt !== null));
  }

  getProjection(sessionId: string): AgentInputProjection {
    return this.toProjection(sessionId, this.getState(sessionId));
  }

  /**
   * Re-emit the projection when a live session's runtime capability changes
   * (for example, an ACP engine revoking same-turn steering after -32601),
   * without touching queue persistence.
   */
  refreshProjection(sessionId: string): void {
    this.deps.emitProjection(this.getProjection(sessionId));
  }

  /** Retry a failed current snapshot without rewriting successful or unrestored queues. */
  retryQueueSnapshotPersistence(sessionId: string): void {
    this.maybePersistQueueSnapshot(sessionId);
  }

  /**
   * Main-only control snapshot. Queue mutation services need the authoritative
   * item rather than the renderer/device-link projection: projected rows omit
   * host receipts and trusted reference context that edits must either retain
   * or deliberately invalidate while rebuilding the message.
   */
  getQueueControlSnapshot(
    sessionId: string,
  ): Pick<AgentInputProjection, 'pendingQueue' | 'steeringQueueClientIds'> {
    const state = this.getState(sessionId);
    return {
      pendingQueue: [...state.pendingQueue],
      steeringQueueClientIds: [...state.steeringQueueClientIds],
    };
  }

  /** Main-only inspection view for cindy_helper; never crosses renderer/device-link IPC. */
  getQueueInspection(sessionId: string): SessionQueueInspectionEntry[] {
    const state = this.getState(sessionId);
    return this.projectQueueInspection(state);
  }

  /** Explain a still-blocked head to a caller that explicitly resumed the queue. */
  getQueueBlockAfterResume(sessionId: string) {
    const state = this.states.get(sessionId);
    if (state?.recovery?.kind !== 'queue-head' || this.isDispatchBoundaryBusy(sessionId, state)) return;
    const head = state.pendingQueue[0];
    if (!head || head.clientId !== state.recovery.clientId) return;
    if (state.error?.startsWith('WORKDIR_MISSING: ')) {
      return { code: 'WORKDIR_MISSING', queuedMessageId: head.clientId, nextAction: 'retry',
        message: 'Restore the working directory, then retry the queued message.' };
    }
    if (head.origin?.kind === 'session' && state.error === '[NOT_FOUND] Session does not exist') {
      return { code: 'NOT_FOUND', queuedMessageId: head.clientId, nextAction: 'list_session_queue',
        message: 'Check the target queue and history for this message ID. Retry only if the session is available, the same ID is still the failed head, and delivery is confirmed absent.' };
    }
  }

  /** Read the canonical pause bit without creating state or restoring a snapshot. */
  getQueuePausedIfRestored(sessionId: string): boolean | undefined {
    const state = this.isQueueRestored(sessionId) ? this.states.get(sessionId) : undefined;
    return state ? state.queuePaused || state.queueInteractionLocks.includes('execution-pause') : undefined;
  }

  /** Cold sessions return null for SQLite counting; live-but-unrestored sessions stay unknown. */
  getQueueInspectionIfRestored(
    sessionId: string,
  ): SessionQueueInspectionEntry[] | null | undefined {
    if (!this.isQueueRestored(sessionId)) {
      // A cold session can be counted directly from SQLite. Once live state exists, however,
      // combining it with an unread snapshot without clientIds could double-count or omit rows.
      if (this.states.has(sessionId)) {
        return undefined;
      }
      return null;
    }
    const state = this.states.get(sessionId);
    return state ? this.projectQueueInspection(state) : [];
  }

  /**
   * Capture/check the session input generation around IPC-side async
   * preparation.  clearSession replaces the state and increments this value;
   * a handler that started before that boundary must return the current
   * projection instead of committing stale input into the new queue.
   */
  getGeneration(sessionId: string): number {
    return this.getState(sessionId).generation;
  }

  /** Main-only signal for a content-bearing input transaction. */
  getInputAbortSignal(sessionId: string, generation = this.getGeneration(sessionId)): AbortSignal {
    if (!this.isGenerationCurrent(sessionId, generation)) {
      const stale = new AbortController();
      stale.abort();
      return stale.signal;
    }
    const current = this.inputBoundaryAbortControllers.get(sessionId);
    if (current && current.generation === generation && !current.controller.signal.aborted) {
      return current.controller.signal;
    }
    const controller = new AbortController();
    this.inputBoundaryAbortControllers.set(sessionId, { generation, controller });
    return controller.signal;
  }

  private abortInputBoundary(sessionId: string): void {
    const current = this.inputBoundaryAbortControllers.get(sessionId);
    if (!current) return;
    current.controller.abort();
    this.inputBoundaryAbortControllers.delete(sessionId);
  }

  isGenerationCurrent(sessionId: string, generation: number): boolean {
    return this.getState(sessionId).generation === generation;
  }

  getClearBoundaryMs(sessionId: string): number | null {
    return this.getState(sessionId).clearBoundaryMs;
  }

  /**
   * Rehydrate the authoritative clear token after a host restart.  The
   * coordinator state is intentionally in-memory, while `sessions.cleared_at`
   * survives restart; remote preconditions must compare against the latter
   * before accepting the first post-restart input.
   */
  observeClearBoundary(sessionId: string, clearedAt: unknown): void {
    const boundary = normalizeAgentInputClearBoundaryMs(clearedAt);
    if (typeof boundary !== 'number') return;
    const state = this.getState(sessionId);
    if (state.clearBoundaryMs === null || boundary > state.clearBoundaryMs) {
      state.clearBoundaryMs = boundary;
    }
  }

  /**
   * 懒恢复崩溃前持久化的排队输入(issue #761)。IPC 入口(getProjection /
   * enqueue / steer / compact)在处理前调用;并发调用共享同一 promise,
   * 已恢复(或未注入恢复 dep)时同步返回。
   *
   * 读失败(db 未就绪等)不标记 restored:下次入口重试;期间持久化收口点
   * 保持关闭,避免空内存态把尚未读回的快照覆盖删除。
   */
  ensureQueueRestored(sessionId: string): Promise<void> {
    if (this.restoredQueueSessions.has(sessionId)) return Promise.resolve();
    if (!this.deps.loadQueueSnapshot) {
      this.restoredQueueSessions.add(sessionId);
      return Promise.resolve();
    }
    this.restoreAttempted.add(sessionId);
    const existing = this.queueRestorePromises.get(sessionId);
    if (existing) return existing;
    const promise = this.restoreQueueSnapshot(sessionId).finally(() => {
      this.queueRestorePromises.delete(sessionId);
    });
    this.queueRestorePromises.set(sessionId, promise);
    return promise;
  }

  private async restoreQueueSnapshot(sessionId: string): Promise<void> {
    const preState = this.getState(sessionId);
    const preGeneration = preState.generation;
    if (this.deps.loadClearBoundary) {
      try {
        const clearedAt = await this.deps.loadClearBoundary(sessionId);
        this.observeClearBoundary(sessionId, clearedAt);
      } catch (err) {
        log.warn('load queue clear boundary failed; will retry on next entry', {
          sessionId,
          error: errorMessage(err),
        });
        throw err;
      }
    }
    let items: SnapshotQueueItem[];
    let savedOrcaReportsStopped = false;
    let savedQueuePausedByUser = false;
    try {
      const snapshot = await this.deps.loadQueueSnapshot!(sessionId);
      savedOrcaReportsStopped = !Array.isArray(snapshot) && snapshot.orcaReportsStopped;
      savedQueuePausedByUser = !Array.isArray(snapshot) && snapshot.queuePausedByUser === true;
      items = (Array.isArray(snapshot) ? snapshot : snapshot.items)
        .map(sanitizeQueuedMessageForPersistence)
        .map(normalizeRestoredSyntheticTrigger)
        .map(restoreTrustedDesktopQueuedOrigin);
    } catch (err) {
      log.warn('load queue snapshot failed; will retry on next entry', {
        sessionId,
        error: errorMessage(err),
      });
      throw err;
    }
    const state = this.getState(sessionId);
    if (state !== preState || state.generation !== preGeneration) {
      // 恢复窗口内撞上 clearSession / stop:用户已显式重置会话,丢弃恢复项,
      // 并同步一次收口点让内存态(通常为空)覆盖掉旧快照。
      this.restoredQueueSessions.add(sessionId);
      this.queueRestorePromises.delete(sessionId);
      this.maybePersistQueueSnapshot(sessionId);
      return;
    }
    // 去重:内存态 + DB 已落库的消息。DB 查询覆盖"消息已被 agent 接受落库但删快照
    // 写尚未提交"的崩溃窗口——该 clientId 已属 interrupted-turn 辖区,不应二次恢复。
    const existingIds = new Set(state.pendingQueue.map((q) => q.clientId));
    for (const id of state.unsentInputs.keys()) existingIds.add(id);
    // A local Stop/resume/input during the read is newer than the saved latch.
    state.orcaReportsStopped ??= savedOrcaReportsStopped;
    for (const item of state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : [])) existingIds.add(item.clientId);
    if (this.deps.getPersistedClientIds && items.length > 0) {
      try {
        const persisted = await this.deps.getPersistedClientIds(
          sessionId,
          items.map((i) => i.clientId),
          new Set(items.filter(i => i.origin?.kind === 'orca'
            && (i.orcaBatchDispatch === 'preparing' || i.orcaBatchDispatch === 'unconfirmed')).map(i => i.clientId)),
        );
        const currentState = this.getState(sessionId);
        if (currentState !== preState || currentState.generation !== preGeneration) {
          // Clear/stop may win while the durable de-duplication query is in
          // flight. Do not merge the stale snapshot into the new generation;
          // close the restore window and let the current in-memory state own
          // the next persisted snapshot.
          this.restoredQueueSessions.add(sessionId);
          this.queueRestorePromises.delete(sessionId);
          for (const item of items) {
            this.deps.onDiscardedQueuedMessage?.(sessionId, item,
              (item as SnapshotQueueItem).unsentGeneration ? { sealDelivery: true } : undefined);
          }
          this.maybePersistQueueSnapshot(sessionId);
          return;
        }
        for (const cid of persisted) existingIds.add(cid);
      } catch (err) {
        log.warn('getPersistedClientIds failed during restore; will retry on next entry', {
          sessionId,
          error: errorMessage(err),
        });
        throw err;
      }
    }
    const resumableReports = new Set<string>();
    if (this.deps.canRestoreOrcaReport) {
      for (const item of items) {
        if (item.orcaReportDelivery && !item.orcaReportDelivery.recoveryBlocked
          && item.origin?.kind === 'orca' && !existingIds.has(item.clientId)
          && await this.deps.canRestoreOrcaReport(sessionId, item)) resumableReports.add(item.clientId);
      }
      if (this.getState(sessionId) !== preState || preState.generation !== preGeneration) return;
    }
    // A clear boundary survives process restart while the queue snapshot is
    // only an optimization. Compare it with the host-owned acceptance receipt;
    // chatMessage.createdAt belongs to the controller and can be skewed by
    // hours across devices. An old/invalid receipt is fail-closed once a
    // boundary is known so it cannot resurrect pre-clear content after a
    // weak-network restart.
    const clearBoundaryMs = state.clearBoundaryMs;
    const staleClearItems: AgentInputQueuedMessage[] = [];
    const boundaryFilteredItems = items.filter((item) => {
      if (clearBoundaryMs === null) return true;
      const acceptedAtMs = item.hostAcceptedAtMs;
      if (
        typeof acceptedAtMs !== 'number' ||
        !Number.isFinite(acceptedAtMs) ||
        acceptedAtMs <= clearBoundaryMs
      ) {
        staleClearItems.push(item);
        return false;
      }
      return true;
    });
    if (staleClearItems.length > 0) {
      for (const item of staleClearItems) {
        this.deps.onDiscardedQueuedMessage?.(sessionId, item,
          (item as SnapshotQueueItem).unsentGeneration ? { sealDelivery: true } : undefined);
      }
      log.info('dropped pre-clear queue item(s) from crash snapshot', {
        sessionId,
        boundaryMs: clearBoundaryMs,
        dropped: staleClearItems.length,
      });
    }
    // 标记恢复完成:所有 async 工作已结束,此后 getDrainableHead 放行、
    // maybePersistQueueSnapshot 开闸。
    this.restoredQueueSessions.add(sessionId);
    // 用读回内容预热变更检测缓存:没有丢弃/去重项时(最常见:空快照 + 空队列)
    // 收口点直接跳过,避免每次打开会话都发一次冗余覆盖写/删除。只要有丢弃项就
    // 留空，让 maybePersistQueueSnapshot 把清理后的快照写回盘面。
    if (staleClearItems.length === 0) {
      this.lastQueueSnapshotJson.set(sessionId, JSON.stringify([items, savedOrcaReportsStopped, savedQueuePausedByUser]));
    } else {
      this.lastQueueSnapshotJson.delete(sessionId);
    }
    // scheduler 撞忙排队项不跨重启恢复(persist 侧已不再写入,这里兜老快照):
    // 静默会话的恢复队列处于 queuePausedByRestore 暂停态,自动化项等不来"用户
    // 显式输入"的放行,会永远滞留;同任务去重又会把它当在途,后续每轮 fire 都
    // 判 duplicate 顺延 —— 无人值守自动化整体停摆(PR #972 review P1)。直接
    // 丢弃并走 onDiscarded 释放回调注册表;下一轮 cron fire 按当下状态重新走
    // 排队/直发,不丢任务只丢陈旧副本。
    const restorable = boundaryFilteredItems.filter((item) => {
      if (existingIds.has(item.clientId)) return false;
      // V1 private messages, delegation commands, and ephemeral remote-exec
      // background job wakeups (whose ShellSession dies on restart) cannot be
      // meaningfully restored. Discard before persistence/accepted callbacks.
      if (isUnrestorableLegacyBotQueueClientId(item.clientId) || isRemoteExecBackgroundWakeupClientId(item.clientId)) {
        this.deps.onDiscardedQueuedMessage?.(sessionId, item);
        return false;
      }
      return true;
    });
    const staleSchedulerItems = restorable.filter(isSchedulerManagedInput);
    // A group lane is reusable, but an execution lease is not. Snapshot rows
    // have lost the originating execution's callbacks; a new claim on this
    // lane must never authorize their prompts (including restored plan inputs).
    const staleGroupItems = restorable.filter((item) => isBotGroupClientId(item.clientId));
    // App grants are Main-only Symbols, lost across JSON persistence. Drop the
    // stale row instead of putting a permanent authorization error at the queue
    // head. Its normal discard settlement runs exactly once, even if another
    // non-restorable origin also applies.
    const staleAppItems = restorable.filter((item) =>
      !isSchedulerManagedInput(item) && !isBotGroupClientId(item.clientId) && isUnrestorableMcpAppMessage(item));
    const restored = restorable.filter((item) =>
      !isSchedulerManagedInput(item) && !isBotGroupClientId(item.clientId) && !isUnrestorableMcpAppMessage(item));
    const restoredQueue: AgentInputQueuedMessage[] = [];
    let hasRestoredUnsent = false;
    for (const entry of restored as SnapshotQueueItem[]) {
      const { unsentGeneration: generation, ownedAttachmentReceipts, dispatchRefusal, acceptedReplay, orcaBatchDispatch, ...item } = entry;
      if (ownedAttachmentReceipts?.length) this.deps.restoreQueueAttachments?.(sessionId, item.clientId, ownedAttachmentReceipts);
      if (generation) {
        hasRestoredUnsent = true;
        this.keepUnsentInput(sessionId, state, { generation, item });
      } else {
        // Keep object identity when there is no snapshot-only metadata.
        const queued = ownedAttachmentReceipts || acceptedReplay || orcaBatchDispatch || Object.hasOwn(entry, 'dispatchRefusal') ? item : entry;
        if (dispatchRefusal === REMOTE_COMPAT_QUEUE_REFUSAL) this.queuedRemoteCompatRefusals.add(queued);
        if (acceptedReplay) this.acceptedHistoryReplays.add(queued);
        if (queued.origin?.kind === 'orca' && (orcaBatchDispatch === 'preparing' || orcaBatchDispatch === 'unconfirmed')) {
          this.orcaBatchDispatch.set(queued, orcaBatchDispatch);
          if (orcaBatchDispatch === 'unconfirmed') this.restoredUnconfirmedBatch.add(queued);
        }
        restoredQueue.push(queued);
      }
    }
    // set-model can finish while loadQueueSnapshot is still awaiting storage.
    // Apply that committed route before publishing or persisting restored rows.
    if (state.queuedRoute) {
      for (const item of restoredQueue) {
        this.queuedRemoteCompatRefusals.delete(item);
        rebaseQueuedItemRoute(item, state.queuedRoute);
      }
    }
    for (const item of staleAppItems) {
      this.deps.onDiscardedQueuedMessage?.(sessionId, item);
    }
    for (const item of staleGroupItems) {
      if (!isSchedulerManagedInput(item)) this.deps.onDiscardedQueuedMessage?.(sessionId, item);
    }
    if (staleSchedulerItems.length > 0) {
      for (const item of staleSchedulerItems) {
        this.deps.onDiscardedQueuedMessage?.(sessionId, item);
      }
      log.info('dropped stale scheduler heartbeat item(s) from crash snapshot', {
        sessionId,
        dropped: staleSchedulerItems.length,
      });
    }
    if (restoredQueue.length === 0) {
      // 快照为空 / 全部与内存态重复:同步一次收口点,让内存态成为权威快照。
      this.queueRestorePromises.delete(sessionId);
      if (state.orcaReportsStopped === true && state.queuePaused
        && state.pendingQueue.length === 0 && state.pendingCompacts.length === 0) {
        // A cold Stop reserved its pause until the unknown queue was read.
        // An actually empty queue keeps the warm empty-Stop input behavior.
        state.queuePaused = false;
        state.queuePausedByRestore = false;
        this.emit(sessionId);
        return;
      }
      if (hasRestoredUnsent) this.emit(sessionId);
      else this.maybePersistQueueSnapshot(sessionId);
      return;
    }
    // 静默会话(无排队、无在飞 turn)恢复为**暂停中的队列**:重启后不自动替用户
    // 发送,由既有 paused 横幅的「继续」按钮显式放行,或用户的下一次显式输入
    // (composer 发送 / 中断横幅「继续任务」,见 enqueue 的 resumeRestorePausedQueue)
    // 自动放行。会话已在忙(恢复窗口期间新输入已开跑)时不强行暂停,恢复项按
    // 正常 FIFO 跟在当前工作后面。
    const quotaRecovery = state.recovery;
    const quotaHead = quotaRecovery?.kind === 'queue-head' && this.restoredUsageLimitRecoveries.has(quotaRecovery)
      ? state.pendingQueue.find(item => item.clientId === quotaRecovery.clientId) : undefined;
    const wasQuiet =
      state.pendingQueue.every(item => item === quotaHead) &&
      state.activeTurn === null &&
      state.steeringQueueClientIds.length === 0 &&
      !this.deps.isTurnRunning(sessionId);
    for (const item of restoredQueue) {
      this.restoredQueueItems.add(item);
      if (item.orcaReportDelivery && state.orcaReportsStopped) {
        item.orcaReportDelivery.recoveryBlocked = true;
      } else if (resumableReports.has(item.clientId)) this.restoredOrcaReports.add(item);
    }
    state.pendingQueue = quotaHead
      ? [quotaHead, ...restoredQueue, ...state.pendingQueue.filter(item => item !== quotaHead)]
      : [...restoredQueue, ...state.pendingQueue];
    // A cold Stop may finish aborting after this read. Keep recovered inputs
    // paused even while the old vendor turn still reports itself as running.
    // Preserve an explicit pre-restart user pause (Stop / Rewind) as non-restore
    // pause so startup auto-resume or subsequent turn completions never unlock it.
    // A process exit can preempt the steer timeout handler and its pause write.
    // Preserve the same explicit-resume boundary even when startup drains queues.
    const unconfirmedReport = restoredQueue.find(item => item.orcaReportDelivery?.steerUnconfirmed || this.restoredUnconfirmedBatch.has(item));
    if (unconfirmedReport) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
      state.uncertainDeliveryClientId = unconfirmedReport.clientId;
    } else if (savedQueuePausedByUser && !state.queuePaused && state.activeTurn === null && !this.deps.isTurnRunning(sessionId)) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    } else if (!state.queuePaused && (wasQuiet || state.orcaReportsStopped === true)) {
      state.queuePaused = true;
      state.queuePausedByRestore = true;
    }
    log.info('restored queued input from crash snapshot', {
      sessionId,
      restored: restoredQueue.length,
      paused: state.queuePaused,
      userPaused: savedQueuePausedByUser,
    });
    // 清除 in-flight 标记 BEFORE scheduleDrain:drain 的微任务检查
    // queueRestorePromises,必须在此之前清掉否则 getDrainableHead 永远返回 null。
    this.queueRestorePromises.delete(sessionId);
    this.emit(sessionId);
    if (!state.queuePaused || (state.queuePausedByRestore && this.restoredOrcaReports.has(state.pendingQueue[0])))
      this.scheduleDrain(sessionId, 'queue-snapshot-restored');
  }

  shouldQueueNewTurn(sessionId: string, orcaReport = false): boolean {
    // 未恢复的会话可能有崩溃前的排队快照:强制入队直到恢复完成,防止新消息跳过旧排队。
    if (this.deps.loadQueueSnapshot && !this.restoredQueueSessions.has(sessionId)) return true;
    const state = this.getState(sessionId);
    return (
      (orcaReport && state.orcaReportsStopped === true) ||
      state.pendingQueue.length > 0 ||
      state.pendingCompacts.length > 0 ||
      state.queuePaused ||
      state.queueInteractionLocks.length > 0 ||
      state.queueEditLocks.length > 0 ||
      state.recovery !== null ||
      this.deps.hasPendingCredentialSwitch?.(sessionId) === true ||
      this.isDispatchBoundaryBusy(sessionId, state)
    );
  }

  hasPendingQueuedWork(sessionId: string): boolean {
    const state = this.getState(sessionId);
    return state.pendingQueue.length > 0 || state.pendingCompacts.length > 0;
  }

  /**
   * 队列中是否存在满足条件的消息。scheduler 撞忙排队用它做两件事,两者对
   * active-turn recovery 项的取向**相反**,故用 includeRecovery 显式区分:
   *  - 同任务去重(includeRecovery=true):active-turn recovery 的消息已持久化、
   *    用户 Retry 后仍会执行,视为"该任务已有一条在途",不再重复入队;
   *  - 派发等待的存活探测(includeRecovery=false):项一旦转入 active-turn
   *    recovery,后续 Retry 走"克隆已受理 turn"路径,**不会**再经过
   *    onAcceptedQueuedMessage,排队方注册的 accepted/rollback 回调永远不可能
   *    到来 —— 对等待方而言等价于已丢弃,必须判"不存活"让 run 以失败收口,
   *    否则永久挂 running(PR #972 review P1)。
   * queue-head recovery 的项仍在 pendingQueue 里(重派发走完整 accept 链路),
   * 两种取向都由 pendingQueue 扫描覆盖。
   * ⚠️ 调用方若关心崩溃恢复快照里的项,需先 await ensureQueueRestored 且以
   * isQueueRestored 确认成功 —— 本方法只看内存态(scheduler 桥已内置该顺序)。
   */
  hasQueuedItemWhere(
    sessionId: string,
    predicate: (item: AgentInputQueuedMessage) => boolean,
    opts?: { includeRecovery?: boolean },
  ): boolean {
    const state = this.getState(sessionId);
    if (state.pendingQueue.some(predicate)) return true;
    const activeItem = state.activeTurn?.item;
    if (activeItem && predicate(activeItem) || state.activeTurn?.batchItems?.some(predicate)) return true;
    if (!opts?.includeRecovery) return false;
    const recovery = state.recovery;
    return recovery?.kind === 'active-turn' ? predicate(recovery.item) : false;
  }

  /** Includes the recent idempotency window used by remote weak-link retries. */
  hasKnownClientId(sessionId: string, clientId: string): boolean {
    if (!clientId) return false;
    const state = this.getState(sessionId);
    return (
      state.unsentInputs.has(clientId) ||
      state.pendingQueue.some((item) => item.clientId === clientId) ||
      (state.activeTurn?.batchItems?.some(item => item.clientId === clientId) || state.activeTurn?.item?.clientId === clientId) ||
      state.steeringQueueClientIds.includes(clientId) ||
      state.recentEnqueuedClientIds.includes(clientId) ||
      (state.recovery?.kind === 'active-turn' && state.recovery.item.clientId === clientId)
    );
  }

  hasPendingQueueItem(sessionId: string, clientId: string): boolean {
    return this.getState(sessionId).pendingQueue.some((item) => item.clientId === clientId);
  }

  /**
   * 现在入队一条新输入会不会被立刻派发：与 explainDrainBlockGate 对空队列的判定一致（另要求没有
   * 待执行的压缩）。为 true 时 enqueue 走同步派发、不发中间态 projection，排队区不会出现这一行。
   * 后台命令完成唤醒只在这时投递（BackgroundWakeDeferral），不在排队区停成用户能操作的一行。
   * 与 shouldQueueNewTurn 一致：排队快照恢复完成前一律为 false（崩溃前排着的输入可能还没回到队列），
   * 调用方先 ensureQueueRestored。
   */
  canDispatchImmediately(sessionId: string): boolean {
    if (this.deps.loadQueueSnapshot && !this.restoredQueueSessions.has(sessionId)) return false;
    const state = this.getState(sessionId);
    if (state.pendingQueue.length > 0 || state.pendingCompacts.length > 0) return false;
    if (state.queuePaused || state.queueAbortPending) return false;
    if (state.queueInteractionLocks.length > 0 || state.steeringQueueClientIds.length > 0) return false;
    if (state.recovery) return false;
    if (this.deps.hasPendingCredentialSwitch?.(sessionId)) return false;
    return !this.isDispatchBoundaryBusy(sessionId, state);
  }

  /**
   * 崩溃恢复快照是否已成功读回(无快照配置视为已恢复)。ensureQueueRestored
   * 读快照失败时**内部吞错**并保持未恢复态(下次入口重试),调用方无法从
   * await 结果区分成败 —— scheduler 桥的持久化去重必须以本方法确认恢复完成,
   * 未完成时顺延本次 fire,否则内存查重会漏掉快照里的同任务项,恢复后双份
   * 派发(PR #972 review P1)。
   */
  isQueueRestored(sessionId: string): boolean {
    return !this.deps.loadQueueSnapshot || this.restoredQueueSessions.has(sessionId);
  }

  /**
   * 队列是否处于暂停态(用户 Stop / 崩溃恢复暂停)。暂停队列的 getDrainableHead
   * 恒返 null,只有用户显式输入(resumeRestorePausedQueue)或点「继续」才解除 ——
   * scheduler 撞忙排队入队前必须查它:塞进暂停队列的心跳永不派发,accepted
   * 等不来、存活探测又看到项还在,run 会永久挂 running(PR #972 review)。
   */
  isQueuePaused(sessionId: string): boolean {
    const state = this.getState(sessionId);
    return state.queuePaused || state.queueInteractionLocks.includes('execution-pause');
  }

  canResumeStartupInterruptedTurn(sessionId: string): boolean {
    const state = this.getState(sessionId);
    return this.isQueueRestored(sessionId) && !this.isDispatchBoundaryBusy(sessionId, state)
      && state.orcaReportsStopped !== true && state.lastUserActionAt === null
      && !state.recovery && !state.error && !state.autoResumePending
      && state.queueInteractionLocks.length === 0 && state.uncertainDeliveryClientId === null
      && (!state.queuePaused || state.queuePausedByRestore)
      && state.pendingQueue.every(item => state.queuePausedByRestore && this.restoredQueueItems.has(item));
  }

  enqueueStartupInterruptedContinuation(sessionId: string, item: AgentInputQueuedMessage): boolean {
    if (!this.canResumeStartupInterruptedTurn(sessionId) || !isUiContinuationItem(captureOriginalSyntheticTrigger(item))) {
      return false;
    }
    this.enqueue(sessionId, item, { [startupInterruptedContinuation]: true });
    return true;
  }

  /**
   * Release a restore-only pause on startup for an active session whose pre-restart
   * queued inputs were not explicitly paused by the user and have no interrupted turn
   * or blocking recovery ahead of them.
   */
  resumeRestoredQueueForStartup(sessionId: string): boolean {
    const state = this.getState(sessionId);
    if (
      !this.isQueueRestored(sessionId) ||
      this.isDispatchBoundaryBusy(sessionId, state) ||
      state.lastUserActionAt !== null ||
      !this.canAutoReleaseRestorePausedQueue(state)
    ) {
      return false;
    }
    state.queuePaused = false;
    state.queuePausedByRestore = false;
    log.info('released restore-paused queue on startup', {
      sessionId,
      remainingQueued: state.pendingQueue.length,
    });
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'startup-restored-queue');
    return true;
  }

  private canAutoReleaseRestorePausedQueue(state: SessionInputState): boolean {
    const head = state.pendingQueue[0];
    return Boolean(
      state.queuePaused &&
      state.queuePausedByRestore &&
      state.orcaReportsStopped !== true &&
      head &&
      !this.queuedRemoteCompatRefusals.has(head) &&
      !state.recovery &&
      !state.error &&
      !state.autoResumePending &&
      !state.queueAbortPending &&
      state.queueInteractionLocks.length === 0,
    );
  }

  /**
   * Rewind owns the whole active input boundary, including vendor turns and
   * unresolved interactions that can still resume the current turn.
   */
  hasActiveTurnForRewind(sessionId: string): boolean {
    return this.isDispatchBoundaryBusy(sessionId, this.getState(sessionId));
  }

  /** Wait until Stop has closed every input path that can mutate the old history. */
  async waitForRewindBoundaryIdle(
    sessionId: string,
    timeoutMs: number,
    pollIntervalMs = REWIND_BOUNDARY_POLL_INTERVAL_MS,
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.hasActiveTurnForRewind(sessionId)) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return false;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(Math.max(1, pollIntervalMs), remainingMs)),
      );
    }
    return true;
  }

  /**
   * A timed-out rewind keeps its input lock until the old boundary really
   * settles. Poll slowly after the user-facing deadline to avoid a hot timer
   * while still recovering automatically from a delayed vendor terminal event.
   */
  async releaseRewindLockWhenIdle(sessionId: string, lockId: string): Promise<void> {
    await this.waitForRewindBoundaryIdle(sessionId, Number.POSITIVE_INFINITY, 1_000);
    this.pausePendingQueueForRewind(sessionId);
    this.setInteractionLock(sessionId, lockId, false);
  }

  /** Preserve queued input but keep it paused while rewind changes history. */
  pausePendingQueueForRewind(sessionId: string): AgentInputProjection {
    const state = this.getState(sessionId);
    this.blockAutomaticOrcaReports(state);
    state.queuePaused = state.pendingQueue.length > 0 || state.pendingCompacts.length > 0;
    state.queuePausedByRestore = false;
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  /** Explicit history/Stop boundaries also apply to reports arriving later. */
  private blockAutomaticOrcaReports(state: SessionInputState): void {
    state.orcaReportsStopped = true;
    for (const item of [...state.pendingQueue, ...(state.activeTurn?.batchItems ?? (state.activeTurn?.item ? [state.activeTurn.item] : []))]) {
      if (item.orcaReportDelivery) item.orcaReportDelivery.recoveryBlocked = true;
      this.restoredOrcaReports.delete(item);
    }
  }

  /** 近期已受理 clientId 窗口容量:覆盖控制端秒级重发窗口即可,防无界增长。 */
  private static readonly RECENT_ENQUEUED_CLIENT_IDS_LIMIT = 32;

  private isDuplicateEnqueueClientId(state: SessionInputState, clientId: string): boolean {
    if (!clientId) return false;
    return (
      state.unsentInputs.has(clientId) ||
      state.pendingQueue.some((q) => q.clientId === clientId) ||
      (state.activeTurn?.batchItems?.some(item => item.clientId === clientId) || state.activeTurn?.item?.clientId === clientId) ||
      state.steeringQueueClientIds.includes(clientId) ||
      state.recentEnqueuedClientIds.includes(clientId)
    );
  }

  private rememberEnqueuedClientId(state: SessionInputState, clientId: string): void {
    if (!clientId) return;
    if (state.withdrawnQueueClientIds.includes(clientId)) {
      state.withdrawnQueueClientIds = state.withdrawnQueueClientIds.filter((id) => id !== clientId);
    }
    // Treat the bounded list as an MRU window. A queued item may be accepted
    // later as a same-turn steer; refreshing it here keeps the post-acceptance
    // weak-link retry window intact without growing a second dedupe mechanism.
    state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
      (knownClientId) => knownClientId !== clientId,
    );
    state.recentEnqueuedClientIds.push(clientId);
    if (
      state.recentEnqueuedClientIds.length > AgentInputCoordinator.RECENT_ENQUEUED_CLIENT_IDS_LIMIT
    ) {
      state.recentEnqueuedClientIds.shift();
    }
  }

  /** A host receipt must not race vendor dispatch or a failed snapshot write. */
  async enqueueDurably(sessionId: string, item: AgentInputQueuedMessage, ownerIsCurrent: () => boolean = () => true, onQueueOwned?: () => void): Promise<void> {
    const state = this.getState(sessionId);
    const generation = state.generation;
    await this.ensureQueueRestored(sessionId);
    const current = () => ownerIsCurrent() && this.states.get(sessionId) === state;
    if (!current() || state.generation !== generation || !this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
    const lock = `durable-input:${item.clientId}`;
    this.setInteractionLock(sessionId, lock, true);
    let admitted: AgentInputQueuedMessage | undefined;
    try {
      let duplicate = false;
      this.enqueue(sessionId, item, { onDuplicate: () => { duplicate = true; } });
      const queued = state.pendingQueue.find(entry => entry.clientId === item.clientId);
      if (queued) {
        if (!duplicate) admitted = queued;
        // The queue now settles callbacks on actual discard/acceptance. A later
        // receipt failure cannot revoke an edited or merged replacement's capture.
        onQueueOwned?.();
      }
      await this.deps.awaitQueuePersistence(sessionId);
      if (!current() || !state.pendingQueue.some(queued => queued.clientId === item.clientId)) {
        throw new Error('Durable input was cancelled');
      }
    } catch (error) {
      // The same ID may now belong to an edited/merged replacement. An old
      // admission cannot revoke that object, or a previously accepted duplicate.
      if (current() && admitted && state.pendingQueue.includes(admitted)) {
        this.removeQueuedInput(sessionId, item.clientId, true);
      }
      throw error;
    } finally {
      if (current()) this.setInteractionLock(sessionId, lock, false);
    }
  }

  enqueue(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: {
      wasFirst?: boolean;
      sendAtMs?: number;
      resumeRestorePausedQueue?: boolean;
      manualUiSend?: boolean;
      queueSteerDeferredSelection?: AgentInputQueuedMessage['queueSteerDeferredSelection'];
      freshManualInput?: boolean;
      onDuplicate?: () => void;
      [startupInterruptedContinuation]?: true;
    },
    sharedReconnectTarget?: Session,
  ): AgentInputProjection {
    const state = this.getState(sessionId);
    item = captureOriginalSyntheticTrigger(stripHostOwnedQueueMarkers(item));
    // Only the host's own continuation, enqueued inside its runHostWake dispatch, gets a route.
    stampHostWakeInput(sessionId, item);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    // 幂等去重(弱网重发防线,PR #881):同 clientId 重复投递说明是控制端(手机
    // 断连自动重试 / 用户对 ack 丢失的消息重发)在补发同一条消息,不是新消息。
    // 直接返回当前 projection、不再入队——否则同一条消息双入队、agent 跑两轮。
    // clientId 由发送端每次编排新消息时重新生成,正常路径不会相撞;覆盖三处
    // 在途位置(队列 / activeTurn / steering)加近期已受理环形窗口(原 turn
    // 极快结束的补发窗口)。
    if (this.isDuplicateEnqueueClientId(state, item.clientId)) {
      log.info('enqueue ignored: duplicate clientId (control-side resend)', {
        sessionId,
        clientId: item.clientId,
      });
      opts?.onDuplicate?.();
      return this.getProjection(sessionId);
    }
    item = stampHostAcceptedAt(item, state.clearBoundaryMs);
    if (opts?.queueSteerDeferredSelection) {
      item.queueSteerDeferredSelection = { ...opts.queueSteerDeferredSelection };
    }
    if (opts?.freshManualInput) this.freshManualInputs.add(item);
    if (opts?.manualUiSend && isManualUiOrigin(item.origin) && !item.autoResume && !item.originalSyntheticTrigger) {
      this.manualUiInputs.add(item);
    }
    if (sharedReconnectTarget && !item.autoResume && !item.originalSyntheticTrigger) {
      this.localSessionReconnectTargets.set(item, sharedReconnectTarget);
    }
    // Fresh host reports have already passed the dispatcher's relationship
    // checks. Like validated snapshot reports, they may cross a restore-only
    // pause when they reach the head, but never a user's Stop (including its
    // resume-on-input variant). Persist that Stop for reports arriving later.
    if (item.origin?.kind === 'orca' && item.orcaReportDelivery) {
      if (state.orcaReportsStopped
        || state.queueInteractionLocks.includes(SESSION_REWIND_INPUT_LOCK_ID)) {
        item.orcaReportDelivery.recoveryBlocked = true;
        if (!state.queuePaused) {
          state.queuePaused = true;
          state.queuePausedByRestore = true;
        }
      } else if (!item.orcaReportDelivery.recoveryBlocked) {
        this.restoredOrcaReports.add(item);
      }
    }
    this.rememberEnqueuedClientId(state, item.clientId);
    // 真的有一条**新**消息进队了 = 这个会话被别的内容推进(见 deps.onUserEnqueue)。
    // 必须放在幂等去重**之后**: 被去重丢弃的重传(弱网 / 移动端补发)压根没推进任何
    // 东西, 若在它上面作废记账, 一条延迟到达的旧重传就会把之后才装上的、更新的那笔
    // 待续跑记账删掉, 于是下一次显式重试跑成了却不回流。
    //
    // 续跑指令走的是另一条语义: 中断横幅「继续任务」由 renderer 直发
    // CONTINUE_AFTER_APP_EXIT_PROMPT 并经本入口入队。它不是"无关的新消息"(那会作废
    // 渠道回流的记账), 而**就是**一次续跑意图 —— 所以在这里发续跑信号并带上 clientId,
    // 让消费方按 clientId 做权威归属(见 deps.onUiRetry 的说明)。
    // (错误横幅那条走 retryLastError, 压根不经本入口。)
    const schedulerOrigin = isSchedulerOriginItem(item) && !isManualSchedulerContinuation(item);
    const automaticOrigin = isAutomaticOriginItem(item);
    if (!automaticOrigin) state.orcaReportsStopped = false;
    const recoveringReport = state.pendingQueue[0];
    const preservesReportRecovery = item.origin?.kind === 'orca' && Boolean(item.orcaReportDelivery)
      && state.autoResumePending?.reason === 'orca-report-preparation'
      && state.recovery?.kind === 'queue-head' && state.recovery.clientId === recoveringReport?.clientId
      && recoveringReport?.origin?.kind === 'orca' && Boolean(recoveringReport.orcaReportDelivery)
      && !recoveringReport.orcaReportDelivery?.recoveryBlocked;
    const preservesStartupAdmissionRecovery = automaticOrigin
      && state.recovery?.kind === 'queue-head'
      && state.pendingQueue[0]?.clientId === state.recovery.clientId
      && Boolean(this.pendingStartupAdmissionInput(state));
    const preservesRemoteStartupRecovery = automaticOrigin
      && state.recovery?.kind === 'queue-head'
      && state.remoteStartupLease !== null
      && state.pendingQueue[0]?.clientId === state.remoteStartupLease.clientId;
    // Accepted automatic tails do not intervene in the recovering head. Keep
    // both the coordinator lease and the host timer that owns its delivery receipt.
    const preservesAutoResume =
      schedulerOrigin || preservesReportRecovery || preservesStartupAdmissionRecovery || preservesRemoteStartupRecovery;
    if (!preservesAutoResume) {
      // 自动续跑可能已经从 pendingQueue 进入 activeTurn、但仍卡在持久化或其它
      // pre-vendor await。用户此时接管不能只作废 host waiter：那会让隐藏 Continue
      // 继续派发、而新输入排在它后面。复用 Stop 的 generation 取消边界，先确认
      // 旧续跑已被 coordinator 丢弃，再发布用户接管信号。
      this.cancelPreparedAutoResume(sessionId, state);
    }
    if (isUiContinuationItem(item)) {
      // queue-head recovery 时**跳过** onUiRetry:那条消息在派发前就失败了,
      // 从未成为一个 turn,与之前失败的 hook turn 无关(与 retryLastError 对
      // queue-head 刻意不发 onUiRetry 的语义一致,见 performRetryLastError 注释)。
      // 下方 queue-head 特判分支会清 recovery 重发队首 A,合成 continue 项不入队;
      // 若在这里发 onUiRetry(无论用哪个 clientId)会让无关的排队桌面消息认领
      // 并改写旧 hook/channel 的待续跑记账。
      if (state.recovery?.kind !== 'queue-head') {
        this.deps.onUiRetry?.(sessionId, item.clientId, opts?.[startupInterruptedContinuation] ? 'auto' : 'manual');
      }
    } else if ((automaticOrigin || item.silent === true) && !preservesAutoResume) {
      this.deps.onAutomaticEnqueue?.(sessionId, item);
    } else if (!automaticOrigin && item.silent !== true) {
      this.deps.onUserEnqueue?.(sessionId);
      // Only the owner's own message closes their card, not a guest, a plugin, a teammate bot or an App card.
      if (!item.autoResume && isOwnerOwnMessage({ ...item, appMessageGuard: queuedAppMessageGuard(item) }) && !getDeviceLinkInvokeContext()?.sharedTask) {
        this.deps.onOwnerMessage?.(sessionId, item);
      }
    }
    // 崩溃恢复暂停队列的死锁解除(2026-07-14):恢复暂停只防"重启后自动替用户
    // 发送",用户显式输入(composer 发送 / 中断横幅「继续任务」,均经 INPUT_ENQUEUE
    // 携带本 flag)即视为放行——否则「继续任务」只是往暂停队列再塞一条,永远
    // 派发不出去,会话直到重启都处于"全部排队"死锁。用户显式 Stop 的暂停
    // (queuePausedByRestore=false)不受影响;Orca 等 main 侧自动投递不带本 flag。
    if (opts?.resumeRestorePausedQueue && state.queuePaused && state.queuePausedByRestore) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
      log.info('crash-restored paused queue released by explicit user input', {
        sessionId,
        clientId: item.clientId,
      });
    }
    if (!preservesAutoResume) this.clearTurnRecoveryForNewInput(state, this.isOwnerTakeoverInput(item));
    // —— queue-head recovery 解锁(2026-08 事故复盘)——
    // queue-head recovery 表示队首消息从未跨过 accepted 边界(派发前失败 /
    // cancelled-before-dispatch)。getDrainableHead 见 recovery 即返回 null,
    // 队列永久静止,后续所有消息(含用户新输入)全部排队不派发。
    // 用户显式动作按 2026-07-13 口径表态(与 active-turn 对齐:「新消息 = 不重试旧消息」):
    //  - 普通新消息把从未 accepted 的用户消息留在消息流，移出派发队列。
    //    它保留原 clientId，只有用户明确重试才会重新入队。
    //  - UI 续跑(「继续」按钮,sendUiTrigger):等价 retryLastError——清 recovery
    //    重发队首 A(原样重发是既有 retryLastError 对 queue-head 的语义),合成
    //    continue 项不入队,避免 A 与 continue 双发。
    // 自动来源(scheduler / orca)不代表用户表态,维持「不清」语义。暂停队列的
    // Continue 则由 resume 原子清除与当前队首匹配的 recovery 后重发原消息。
    const queueHeadRecovery = state.recovery;
    if (queueHeadRecovery?.kind === 'queue-head' && !automaticOrigin &&
      (!this.accountWaits.has(queueHeadRecovery) || isUiContinuationItem(item))) {
      const abandonedClientId = queueHeadRecovery.clientId;
      if (isUiContinuationItem(item)) {
        state.error = null;
        clearErrorProjectionSignals(state);
        state.stickyError = null;
        state.recovery = null;
        log.info('ui continue resets queue-head recovery; resending failed head', {
          sessionId,
          clientId: abandonedClientId,
        });
        // 继续原消息仍是真人接手，但不是新消息，不推进列表排序时间。
        this.noteUserAction(sessionId);
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'ui-continue-queue-head-unlock');
        return this.getProjection(sessionId);
      }
      this.retireFailedQueueHead(sessionId, state, abandonedClientId);
    }
    // 用户点「继续任务」表达的是恢复刚才中断/失败的 turn，必须先于此前
    // 已排队的新任务执行；普通 composer / Orca / scheduler 输入仍保持 FIFO。
    // 复用 prepend helper 同时把本项加入 pending compact 的等待集合，避免
    // 已排队的 /compact 抢在续跑前执行，破坏原任务现场。
    if (isUiContinuationItem(item)) {
      if (opts?.[startupInterruptedContinuation] && state.queuePausedByRestore) this.restorePauseBypassItems.add(item);
      this.prependQueueHeadIfMissing(state, item);
      // 与 move() 对称：插队后原 credential-switch 等待目标不再是队首时，
      // 必须清掉 wait，否则横幅/取消仍绑定旧 clientId，会误删错误排队项。
      if (
        state.credentialSwitchWait &&
        state.pendingQueue[0]?.clientId !== state.credentialSwitchWait.clientId
      ) {
        this.clearCredentialSwitchWait(state);
      }
    } else {
      state.pendingQueue.push(item);
    }
    // scheduler 撞忙排队不算"用户活跃":userSendAt 是 B1 活跃礼让的判据,自动化
    // 入队若 bump 它,接下来 10 分钟内同会话其它心跳会被误当"用户正在远程控制"
    // 而静默顺延(PR #972 review P2)。侧栏排序的 bump 语义保留在派发时刻 ——
    // runner 的 accepted 回调按直发路径同款调 touchUserSendInDb(ctx.firedAt)。
    if (!automaticOrigin && item.silent !== true) {
      if (isUiContinuationItem(item)) {
        if (!opts?.[startupInterruptedContinuation]) this.noteUserAction(sessionId);
      } else this.touchUserSend(sessionId, opts?.sendAtMs);
    }
    // 视觉连续性: 当这条入队后立即可派发(agent 空闲、队列此前为空、无暂停/锁/恢复
    // 阻塞)时, 跳过中间态 emit 并同步进入 drain —— drain 的同步前半段会先把队首
    // slice 掉并置 activeTurn, 然后才 await sendToAgent。于是 renderer 通过 emit 和
    // 本次 RPC 返回值收到的第一个 projection 就是"已离队、turn 开始"态, 不会先看到
    // 一帧 pendingQueue=[item] 的队列灰字再消失(空闲发送闪烁的根因)。drain 内部
    // 仍有 getDrainableHead 幂等校验, 不会与既有 wake 点重复派发。agent 忙 / 队列
    // 已有积压时走 else, 维持原排队语义(emit 中间态 + 异步 drain)。
    if (this.getDrainableHead(sessionId, state) === item) {
      // 只预览马上要派发的队首。排队项若也预览,删除较早项会把整份岛快照滚回去,
      // 抹掉后来的预览和期间事件。合成 Continue 同样不预览内部 prompt。
      if (!automaticOrigin && !isUiContinuationItem(item) && item.silent !== true) {
        this.deps.previewQueuedUserTurn?.(sessionId, item);
      }
      void this.drain(sessionId, 'enqueue-immediate');
    } else {
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'enqueue');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'enqueue');
    }
    return this.getProjection(sessionId);
  }

  /**
   * Main-owned priority enqueue used by Orca lead interrupts. The caller must
   * finish durable queue restoration before entering this method. Validation,
   * host acceptance stamping, de-duplication and the head insertion are one
   * synchronous critical section, so a terminal wake-up can only observe the
   * new item at the front or not observe it at all.
   *
   * Unlike resume(), this never clears a user-paused queue. A paused worker
   * keeps the reserved message at the head until the user explicitly resumes.
   */
  reserveNextInput(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: { onDuplicate?: () => void; onReserved?: () => void },
  ): { projection: AgentInputProjection; reserved: boolean } {
    const state = this.getState(sessionId);
    item = captureOriginalSyntheticTrigger(stripHostOwnedQueueMarkers(item));
    if (this.isDuplicateEnqueueClientId(state, item.clientId)) {
      log.info('priority enqueue ignored: duplicate clientId', {
        sessionId,
        clientId: item.clientId,
      });
      opts?.onDuplicate?.();
      return { projection: this.getProjection(sessionId), reserved: false };
    }

    item = stampHostAcceptedAt(item, state.clearBoundaryMs);
    this.priorityInputs.add(item);
    this.rememberEnqueuedClientId(state, item.clientId);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    this.cancelPreparedAutoResume(sessionId, state);
    this.deps.onAutomaticEnqueue?.(sessionId, item);
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    markPendingTerminalSupersededByUser(state.activeTurn);
    this.abandonActiveTurnRecoveryForUserAction(state);
    this.clearErrorUnlessQueueHeadBlocked(state);
    this.prependQueueHeadIfMissing(state, item);
    if (
      state.credentialSwitchWait &&
      state.pendingQueue[0]?.clientId !== state.credentialSwitchWait.clientId
    ) {
      this.clearCredentialSwitchWait(state);
    }

    // Start the interrupt request before publishing or scheduling drain. The
    // callback may capture a promise, but must not await it. This fences the
    // old turn before the reserved message can become a newly accepted turn.
    opts?.onReserved?.();

    // Always publish/persist the reservation before any drain microtask. This
    // is deliberately one emit even when an idle worker can dispatch at once.
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'priority-enqueue');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'priority-enqueue');
    return { projection: this.getProjection(sessionId), reserved: true };
  }

  async compact(
    sessionId: string,
    createOpts: AgentInputCreateOpts,
    opts?: { userName?: string; beforeMutation?: () => Promise<void>; ownerConfirmed?: boolean },
  ): Promise<AgentInputProjection> {
    const state = this.getState(sessionId);
    // 手动 /compact 是用户接管，与 composer 新消息同语义。先撤掉尚未跨过
    // vendor dispatch 的隐藏 scheduler 续跑，再让 host 终止对应 run waiter；
    // 否则 compact 自己的 text/done 可能被旧 schedule run 误收。
    this.cancelPreparedAutoResume(sessionId, state);
    this.deps.onUserEnqueue?.(sessionId);
    // 手动压缩与发送新消息一样,都是用户对失败 turn 的明确后续选择:
    // 放弃 active-turn retry,让 /compact 在真实 dispatch boundary 空闲时立即执行,
    // 仍忙时则进入 pendingCompacts。queue-head recovery 表示消息从未受理且仍在
    // 队首,不能越过它静默改变顺序,继续保留原阻塞语义。
    this.abandonActiveTurnRecoveryForUserAction(
      state,
      opts?.ownerConfirmed === true && !getDeviceLinkInvokeContext()?.sharedTask,
    );
    if (state.recovery) {
      log.info('compact ignored while dispatch boundary is busy', { sessionId });
      state.error = 'Cannot compact while the session is busy';
      clearErrorProjectionSignals(state);
      this.emit(sessionId);
      return this.getProjection(sessionId);
    }
    this.clearErrorUnlessQueueHeadBlocked(state);

    const request: PendingCompactRequest = {
      createOpts,
      userName: opts?.userName,
      beforeMutation: opts?.beforeMutation,
      waitForClientIds: state.pendingQueue.map((item) => item.clientId),
    };

    if (
      this.isDispatchBoundaryBusy(sessionId, state) ||
      // pending 凭证切换期间不立即派发 /compact(会打到旧凭证形态的会话上);
      // 排队后由 apply 完成的 wakeSession → getDrainableCompact 门放行。
      this.deps.hasPendingCredentialSwitch?.(sessionId) === true ||
      state.pendingQueue.length > 0 ||
      state.pendingCompacts.length > 0 ||
      state.queuePaused ||
      state.queueInteractionLocks.length > 0 ||
      state.steeringQueueClientIds.length > 0 ||
      state.queueAbortPending
    ) {
      state.pendingCompacts.push(request);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'compact-queued');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'compact-queued');
      return this.getProjection(sessionId);
    }

    return this.dispatchCompact(sessionId, request, 'compact-immediate');
  }

  private async dispatchCompact(
    sessionId: string,
    request: PendingCompactRequest,
    reason: string,
  ): Promise<AgentInputProjection> {
    const state = this.getState(sessionId);
    this.invalidateAbortBoundaryForNewTurn(state);
    const active: ActiveTurn = {
      item: null,
      delivery: 'turn',
      messageUuid: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      generation: state.generation,
      clearBoundaryMs: state.clearBoundaryMs,
      persisted: false,
      persisting: false,
      sendStarted: false,
      dispatchLifecycle: 'preparing',
      pendingTerminalEvent: null,
      continuationOwnerClientId: null,
      controlKind: 'compact',
      vendorTurnGeneration: null,
    };
    state.activeTurn = active;
    this.emit(sessionId);

    try {
      if (request.beforeMutation) await request.beforeMutation();
      if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
      active.sendStarted = true;
      active.dispatchLifecycle = 'sending';
      const result = await this.deps.sendToAgent(
        sessionId,
        { type: 'user', content: '/compact' },
        request.createOpts,
        {
          messageUuid: active.messageUuid,
          userName: request.userName,
          throwOnStartFailure: true,
          expectedClearBoundaryMs: active.clearBoundaryMs,
          expectedInputGeneration: active.generation,
          ...(request.beforeMutation ? { [MCP_APP_MESSAGE_GUARD]: request.beforeMutation } : {}),
          onVendorTurnReserved: (generation) =>
            this.captureReservedVendorGeneration(sessionId, active, generation),
        },
      );
      if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
      if (!isSendDispatched(result)) {
        if (isSessionRunningSendFailure(result)) {
          return this.deferCompactAfterSessionRunning(
            sessionId,
            active,
            request,
            reason,
            sendFailureMessage(result),
          );
        }
        const latest = this.getState(sessionId);
        latest.activeTurn = null;
        latest.error = sendFailureMessage(result);
        clearErrorProjectionSignals(latest);
        latest.stickyError = null;
        latest.recovery = null;
        log.warn('compact not dispatched', {
          sessionId,
          reason,
          ...sendFailureLogFields(result),
        });
        this.emit(sessionId);
        this.deps.onQueueEmptied?.(sessionId);
        this.scheduleDrain(sessionId, 'compact-not-dispatched');
        return this.getProjection(sessionId);
      }
      this.markActiveTurnDispatched(sessionId, active);
      if (active.pendingTerminalEvent) {
        this.settlePendingTerminalEventAfterPersist(sessionId, active);
        return this.getProjection(sessionId);
      }
      this.emit(sessionId);
      return this.getProjection(sessionId);
    } catch (err) {
      if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
      if (isSessionRunningError(err)) {
        return this.deferCompactAfterSessionRunning(
          sessionId,
          active,
          request,
          reason,
          errorMessage(err),
        );
      }
      const latest = this.getState(sessionId);
      latest.activeTurn = null;
      latest.error = errorMessage(err);
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      latest.recovery = null;
      log.warn('compact dispatch failed', {
        sessionId,
        reason,
        error: latest.error,
      });
      this.emit(sessionId);
      this.deps.onQueueEmptied?.(sessionId);
      this.scheduleDrain(sessionId, 'compact-dispatch-failed');
      return this.getProjection(sessionId);
    }
  }

  /**
   * Agent-chosen steer (Orca / cindy_helper tools) of either a host-built message or a
   * queued row. The agent picked "steer", so it may pass earlier queued rows, but it must
   * not reopen Stop/pause/recovery/interaction boundaries. The same guard is re-checked
   * just before provider dispatch. A failed ACK can leave the item in a paused queue:
   * that is host ownership, not permission to send a second copy.
   */
  async steerControlInput(
    sessionId: string,
    target: { item: AgentInputQueuedMessage } | { queuedClientId: string },
    expectedTurn: { session: object; turnGeneration: number; beforeMutation?: () => Promise<void>; batch?: boolean },
  ): Promise<ControlSteerOutcome> {
    await this.ensureQueueRestored(sessionId).catch(() => undefined);
    const state = this.getState(sessionId);
    const fromQueue = 'queuedClientId' in target;
    const item = fromQueue
      ? state.pendingQueue.find((queued) => queued.clientId === target.queuedClientId)
      : target.item;
    if (!item) return 'rejected';
    const generation = state.generation;
    if (
      this.deps.getTurnSessionIdentity?.(sessionId) !== expectedTurn.session ||
      this.deps.getTurnGeneration?.(sessionId) !== expectedTurn.turnGeneration ||
      this.isControlSteerBlocked(sessionId, state, item, { fromQueue, ownSteer: false })
    ) return 'not-attempted';

    const observed = await this.steerObserved(sessionId, item, {
      fallbackToTurn: false,
      removeFromQueue: fromQueue,
      controlInput: { fromQueue, batch: expectedTurn.batch },
      expectedTurnSession: expectedTurn.session,
      expectedTurnGeneration: expectedTurn.turnGeneration,
      beforeMutation: expectedTurn.beforeMutation,
    });
    if (observed.providerAccepted) return 'steered';
    // Input screening discarded the content: a definitive refusal, never a retry candidate.
    if (observed.policyBlocked) return 'rejected';
    // In particular, preserve ACK-uncertain items and their protective pause.
    // Do not infer non-delivery from the live turn ending during the request.
    if (!this.hasPendingQueueItem(sessionId, item.clientId)) return 'not-attempted';
    if (requiresOrcaReportPersistence(item) && item.durableDelivery) {
      if (!this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
      await this.deps.awaitQueuePersistence(sessionId);
      if (this.states.get(sessionId) !== state || state.generation !== generation
        || !this.hasPendingQueueItem(sessionId, item.clientId)) throw new Error('Durable input was cancelled');
    }
    return 'queued';
  }

  private queueSteerReason(sessionId: string, state: SessionInputState, item: AgentInputQueuedMessage, ownSteer = false): QueueSteerExclusion | null {
    const index = state.pendingQueue.indexOf(item);
    const heldIndex = state.pendingQueue.findIndex((row) => row.held);
    if (index < 0 || item.origin?.kind !== 'session') return 'unavailable';
    if (item.originalSyntheticTrigger || syntheticTriggerKind(item.text) || item.autoResume || isHiddenPendingQueueClientId(item.clientId)) return 'synthetic';
    if (heldIndex >= 0 && index >= heldIndex) return 'held';
    if (item.sourcePlugin?.pluginId) return 'plugin';
    if (item.botTaskCoordination) return 'coordination';
    if (state.queueEditLocks.includes(item.clientId)) return 'editing';
    const active = state.activeTurn?.item;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId) as Partial<Session> | null | undefined;
    const samePermission = (a: string | undefined, b: string | undefined) =>
      a === b || (isSharedPermissionMode(a) && equivalentPermissionModes(a).some(mode => mode === b));
    if (active && (item.model !== active.model || item.effort !== active.effort
      || !samePermission(item.permissionMode, active.permissionMode)
      || !samePermission(item.createOpts.permissionMode, active.createOpts.permissionMode) || item.workingDir !== active.workingDir
      // send_to_session rows are built by the host from the target task, not
      // by the composer. Compare execution settings, not optional bootstrap
      // fields (system prompt, memory, display mode, SDK session identity).
      || item.createOpts.agentKind !== active.createOpts.agentKind
      || item.createOpts.model !== active.createOpts.model
      || item.createOpts.workingDir !== active.createOpts.workingDir
      || (item.createOpts.providerId ?? null) !== (active.createOpts.providerId ?? null)
      || (item.createOpts.agentDeviceId ?? null) !== (active.createOpts.agentDeviceId ?? null)
      || (item.createOpts.remoteHostId ?? null) !== (active.createOpts.remoteHostId ?? null)
      || (item.createOpts.orcaRole ?? null) !== (active.createOpts.orcaRole ?? null)
      || (item.createOpts.fastMode ?? false) !== (active.createOpts.fastMode ?? false)
      || (item.createOpts.planMode ?? false) !== (active.createOpts.planMode ?? false)
      || !isDeepStrictEqual(item.createOpts.vendorOptions, active.createOpts.vendorOptions)
      || !isDeepStrictEqual(item.vendorOptions, active.vendorOptions))) return 'settings';

    // Direct Orca/other-task sends can own a live vendor turn without a
    // coordinator activeTurn. Compare the available live settings instead.
    // Also check actual permission/plan state for coordinator-owned turns:
    // the sender can change these after the dispatch snapshot was captured.
    let hasSettings = Boolean(active);
    if (runtime) {
      if (!active) {
        const effort = runtime.getEffort?.();
        const model = runtime.model;
        const workDir = runtime.workDir;
        if (model) {
          hasSettings = true;
          if (item.model !== model) return 'settings';
        }
        if (workDir) {
          hasSettings = true;
          if (item.workingDir !== workDir) return 'settings';
        }
        if (effort != null) {
          hasSettings = true;
          if (item.effort !== effort) return 'settings';
        }
      }
      if ('stablePermissionModeState' in runtime) {
        const permission = runtime.stablePermissionModeState?.mode;
        if (!permission || !isSharedPermissionMode(item.permissionMode)) return 'unavailable';
        hasSettings = true;
        if (!equivalentPermissionModes(item.permissionMode).some((mode) => mode === permission)) return 'settings';
      }
      if ('stablePlanModeState' in runtime) {
        const plan = runtime.stablePlanModeState;
        if (!plan) return 'unavailable';
        hasSettings = true;
        if (plan.enabled !== (item.createOpts.planMode === true)) return 'settings';
      }
    }
    const selection = item.queueSteerDeferredSelection;
    if (selection && 'unavailable' in selection) return 'unavailable';
    if (selection) {
      // Picker changes are host-owned deferred intents. In particular, a
      // same-engine queue input deliberately carries the *current* model; the
      // next-turn route must not be silently discarded by batch steering.
      const currentModel = runtime?.model ?? active?.model;
      const currentAgent = runtime?.agentKind ?? active?.createOpts.agentKind;
      const currentEffort = runtime?.getEffort?.() ?? active?.effort;
      const currentFast = runtime?.getFastMode?.() ?? active?.createOpts.fastMode;
      const currentProvider = active?.createOpts.providerId;
      const currentDevice = runtime?.agentDeviceId ?? active?.createOpts.agentDeviceId;
      if (!currentModel || !currentAgent || (selection.providerId !== undefined && !active)) return 'unavailable';
      if ((selection.model !== currentModel && !selection.modelAliases?.includes(currentModel)) || selection.agentKind !== currentAgent
        || (selection.effort != null && currentEffort != null && selection.effort !== currentEffort)
        || (selection.fastMode != null && currentFast != null && selection.fastMode !== currentFast)
        || (selection.providerId !== undefined && selection.providerId !== (currentProvider ?? null))
        || (selection.agentDeviceId !== undefined && currentDevice !== undefined && selection.agentDeviceId !== currentDevice)) return 'settings';
    }
    if (!hasSettings) return 'unavailable';
    if (this.deps.supportsSameTurnSteer?.(sessionId) === false ||
      this.isControlSteerBlocked(sessionId, state, item, { fromQueue: true, ownSteer })) return 'unavailable';
    return null;
  }

  private queueSteerPreview(sessionId: string, state: SessionInputState): QueueSteerPreview {
    const generation = this.deps.getTurnGeneration?.(sessionId);
    const identity = this.deps.getTurnSessionIdentity?.(sessionId);
    const instanceId = readSessionInstanceId(identity);
    const token = generation != null && instanceId && this.deps.isTurnRunning(sessionId)
      ? JSON.stringify([this.projectionHost, state.generation, instanceId, generation]) : null;
    return {
      token,
      rows: state.pendingQueue.filter((row) => row.origin?.kind === 'session' && !isHiddenPendingQueueClientId(row.clientId)).map((row) => ({
        clientId: row.clientId,
        reason: this.queueSteerReason(sessionId, state, row) ?? (token ? null : 'unavailable'),
      })),
    };
  }

  async previewQueueSteer(sessionId: string): Promise<QueueSteerPreview> {
    await this.ensureQueueRestored(sessionId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    const preview = this.queueSteerPreview(sessionId, state);
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    if (sharedTask) {
      for (const row of preview.rows) {
        try { assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.edit', state.pendingQueue.find((item) => item.clientId === row.clientId)); }
        catch { row.reason = 'unavailable'; }
      }
    }
    return preview;
  }

  async executeQueueSteer(sessionId: string, token: string, clientIds: string[]): Promise<QueueSteerResult> {
    await this.ensureQueueRestored(sessionId);
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    const targets = new Set(clientIds);
    const ordered = state.pendingQueue.filter((item) => targets.has(item.clientId));
    const session = this.deps.getTurnSessionIdentity?.(sessionId);
    const turnGeneration = this.deps.getTurnGeneration?.(sessionId);
    let steered = 0;
    if (!session || turnGeneration == null || token !== this.queueSteerPreview(sessionId, state).token
      || this.queueSteerInFlight.has(sessionId) || ordered.some(item => item.origin?.kind !== 'session')) return { steered, remaining: targets.size };
    // No mutation until every requested row passes the shared-task author check.
    for (const item of ordered) assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.edit', item);
    this.queueSteerInFlight.add(sessionId);
    try {
      for (const item of ordered) {
        const nextTarget = state.pendingQueue.find((row) => targets.has(row.clientId));
        if (nextTarget !== item || this.getState(sessionId) !== state ||
          this.queueSteerReason(sessionId, state, item) !== null) break;
        try {
          const outcome = await this.steerControlInput(sessionId, { queuedClientId: item.clientId }, {
            session, turnGeneration, batch: true,
            ...(sharedTask ? { beforeMutation: async () => {
              assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.send');
              assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.edit', item);
            } } : {}),
          });
          if (outcome !== 'steered') break;
          steered++;
        } catch (error) {
          log.warn('queue steer stopped', { sessionId, clientId: item.clientId, error: errorMessage(error) });
          break;
        }
      }
    } finally {
      this.queueSteerInFlight.delete(sessionId);
    }
    return { steered, remaining: targets.size - steered };
  }

  /** Shared by the pre-check and the pre-provider re-check of agent-chosen steering. */
  private isControlSteerBlocked(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    opts: { fromQueue: boolean; ownSteer: boolean },
  ): boolean {
    const clientId = item.clientId;
    return (
      !this.isQueueRestored(sessionId) ||
      Boolean(item.origin?.kind === 'orca' && requiresOrcaReportPersistence(item) && state.orcaReportsStopped) ||
      !this.deps.isTurnRunning(sessionId) ||
      state.queuePaused || state.queueAbortPending || state.abortBoundaryToken !== null ||
      state.queueInteractionLocks.length > 0 ||
      state.steeringQueueClientIds.some((id) => !opts.ownSteer || id !== clientId) ||
      state.recovery !== null || state.pendingExternalTerminalDone ||
      this.deps.hasPendingInteraction(sessionId) ||
      this.deps.hasPendingCredentialSwitch?.(sessionId) === true ||
      (state.activeTurn !== null && !isActiveTurnDispatched(state.activeTurn)) ||
      (opts.fromQueue &&
        (state.queueEditLocks.includes(clientId) ||
          this.isHeldQueueRow(state, clientId) ||
          !state.pendingQueue.some((queued) => queued.clientId === clientId)))
    );
  }

  async steer(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts?: SteerOptions,
  ): Promise<boolean> {
    return (await this.steerObserved(sessionId, item, opts)).accepted;
  }

  private async steerObserved(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: SteerOptions | undefined,
  ): Promise<SteerObservation & { accepted: boolean }> {
    const generation = this.getGeneration(sessionId);
    const observation: SteerObservation = { providerAccepted: null, policyBlocked: false };
    const accepted = await this.steerWithinBoundary(sessionId, item, opts, observation);
    if (observation.providerAccepted) {
      await this.notifySteerAccepted(sessionId, observation.providerAccepted);
      if (accepted && this.isGenerationCurrent(sessionId, generation)) {
        this.notifyFreshManualInputDispatched(sessionId, observation.providerAccepted);
      }
    }
    return { ...observation, accepted };
  }

  private async notifySteerAccepted(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): Promise<void> {
    try {
      await this.deps.onSteerAccepted?.(sessionId, item);
    } catch (err) {
      // Provider acceptance is irreversible; host bookkeeping must not turn it into a failure.
      log.warn('steer accepted hook failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyFreshManualInputDispatched(sessionId: string, item: AgentInputQueuedMessage): void {
    // Main also attaches the legacy desktop receipt, which isn't a wire origin.
    const origin = item.origin as { kind: string } | undefined;
    if (!this.freshManualInputs.has(item) ||
        this.restoredQueueItems.has(item) || item.autoResume || item.originalSyntheticTrigger ||
        item.retrySourceClientId || item.supersedesUserClientId || item.directSessionRecovery ||
        (origin && origin.kind !== 'desktop')) return;
    try {
      this.deps.onFreshManualInputDispatched?.(sessionId, item);
    } catch {
      // Optional observers cannot fail, retry or disclose the accepted input.
    }
  }

  private async steerWithinBoundary(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: SteerOptions | undefined,
    observation: SteerObservation,
  ): Promise<boolean> {
    const matchesExpectedTurn = () =>
      (opts?.expectedTurnSession === undefined ||
        this.deps.getTurnSessionIdentity?.(sessionId) === opts.expectedTurnSession) &&
      (opts?.expectedTurnGeneration === undefined ||
        this.deps.getTurnGeneration?.(sessionId) === opts.expectedTurnGeneration);
    if (!matchesExpectedTurn()) return false;
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    // 从队列转插话的每个入口(界面菜单、IM、设备互连、宿主工具)都必须尊重别处设下的
    // 停点:点击时这个窗口的投影可能还没刷新,判断只能以宿主队列为准。在这里拒绝还
    // 没改动任何状态——条目留在停点上,用户「继续发送」后仍可再插话或按序发送。
    if (opts?.removeFromQueue === true && this.isHeldQueueRow(state, item.clientId)) {
      log.info('steer refused: queued message is paused', {
        sessionId,
        clientId: item.clientId,
      });
      return false;
    }
    // Capture the clear boundary before any screening/reference/steer await.  The
    // live state may advance when `/clear` wins the race; this turn must retain
    // the token from the moment it entered the steer transaction.
    const steerClearBoundaryMs = state.clearBoundaryMs;
    let itemAlreadyOwnedByHost = false;
    let steersStoredQueueItem = false;
    if (opts?.removeFromQueue) {
      const storedItem = state.pendingQueue.find((queued) => queued.clientId === item.clientId);
      if (sharedTask) assertSharedTaskQueueMutation(sharedTask, sessionId, 'input.edit', storedItem);
      if (storedItem) {
        steersStoredQueueItem = true;
        // Renderer projections intentionally omit trusted reference bodies. The main-owned
        // queue row is authoritative for identity/text. A restored device-link row can retain
        // only the fail-closed marker, though; in that case the validated inbound snapshot is
        // safe to reattach when it still describes the same queued references/text.
        const incomingContexts = item.trustedSessionReferenceContexts;
        const storedRefs = storedItem.sessionRefs ?? [];
        const incomingRefs = item.sessionRefs ?? [];
        const sameRefs =
          storedRefs.length === incomingRefs.length &&
          storedRefs.every((ref, index) => {
            const incoming = incomingRefs[index];
            return (
              incoming !== undefined &&
              ref.sessionId === incoming.sessionId &&
              ref.messageClientId === incoming.messageClientId &&
              ref.deviceId === incoming.deviceId
            );
          });
        const canRestoreSnapshot =
          storedItem.sessionReferencesRequireTrustedSnapshot === true &&
          incomingContexts !== undefined &&
          incomingContexts.length > 0 &&
          sameRefs &&
          storedItem.text === item.text;
        item = canRestoreSnapshot
          ? { ...storedItem, trustedSessionReferenceContexts: incomingContexts }
          : storedItem;
        itemAlreadyOwnedByHost =
          typeof item.hostAcceptedAtMs === 'number' && Number.isFinite(item.hostAcceptedAtMs);
      }
    }
    // Coordination must wait for its own turn and the normal dispatch-time
    // relationship check. Read the host-owned row first: UI projections omit
    // the receipt, and queue-to-steer must not silence an existing user turn.
    if (item.botTaskCoordination) return false;
    if (state.steeringQueueClientIds.includes(item.clientId)) {
      log.info('steer ignored: duplicate in-flight clientId (control-side resend)', {
        sessionId,
        clientId: item.clientId,
      });
      return true;
    }
    if (steersStoredQueueItem && this.expirePendingSessionInput(sessionId, item)) return false;
    if (!steersStoredQueueItem && this.isDuplicateEnqueueClientId(state, item.clientId)) {
      log.info('steer ignored: duplicate clientId (control-side resend)', {
        sessionId,
        clientId: item.clientId,
      });
      return true;
    }
    // A row already owned by the host keeps its original receipt.  A direct
    // composer steer has no host-owned row yet, so stamp it before any async
    // screening/dispatch work begins.
    if (!itemAlreadyOwnedByHost) item = stampHostAcceptedAt(item, steerClearBoundaryMs);
    if (!steersStoredQueueItem && opts?.freshManualInput) this.freshManualInputs.add(item);
    if (
      state.steeringQueueClientIds.length > 0 ||
      state.queueAbortPending ||
      state.queueInteractionLocks.length > 0
    ) {
      // 同会话同一时刻只允许一个 steer 事务；输入锁 / Stop 边界也必须挡住
      // steer，否则 rewind 等待收尾时仍可能把新内容注入即将废弃的旧 turn。
      log.warn('steer rejected: session input boundary is locked', {
        sessionId,
        clientId: item.clientId,
        inFlightClientIds: [...state.steeringQueueClientIds],
        queueAbortPending: state.queueAbortPending,
        interactionLockIds: [...state.queueInteractionLocks],
      });
      return false;
    }

    if (!isSchedulerOriginItem(item)) {
      this.cancelPreparedAutoResume(sessionId, state);
    }

    // Only a new user action may release Stop. Late ACK/persistence callbacks
    // still update activity, but must not release a newer input boundary.
    if (opts?.touchUserSend) state.orcaReportsStopped = false;

    if (!this.isTurnSteerable(sessionId, state)) {
      if (opts?.fallbackToTurn === false) return false;
      this.fallbackPreparedAsTurn(sessionId, item, opts?.removeFromQueue === true);
      if (opts?.touchUserSend) this.touchUserSend(sessionId);
      return true;
    }

    // An engine without same-turn input (a plugin engine whose agent does not offer
    // steering) sends it after this turn instead of failing. Clients that know show a
    // notice and no steer action; older clients still reach this path.
    if (this.deps.supportsSameTurnSteer?.(sessionId) === false) {
      if (opts?.fallbackToTurn === false) return false;
      log.info('steer unsupported by engine; queued for after this turn', { sessionId, clientId: item.clientId });
      this.fallbackPreparedAsTurn(sessionId, item, opts?.removeFromQueue === true);
      if (opts?.touchUserSend) this.touchUserSend(sessionId);
      return true;
    }

    // 插话统一为同轮注入(2026-07-12 产品决策):Claude 与 Codex 都走
    // steerToAgent 把消息注入正在跑的 turn,不打断当前工作。需要打断的用户
    // 自己点 Stop。(历史:PR #394 曾把 Claude 改成 abort+新 turn,现回退。)
    const messageUuid = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const steerGeneration = state.generation;
    const steerRequestToken = this.beginSteerRequest(sessionId, item.clientId);
    const finishSteerRequest = (result: boolean): boolean => {
      this.settleSteerRequest(sessionId, item.clientId, steerRequestToken);
      return result;
    };
    // steer ack 期间原 turn 可能先收到 terminal 事件并清掉 activeTurn。owner 是本次
    // 注入开始时就已确定的 vendor-turn 身份，必须在 await 前快照，不能等 ack 后再从
    // 可能已经清空的 activeTurn 读取。
    const steerOwnerTurn = state.activeTurn;
    const priorSteeringClientId = steerOwnerTurn?.latestSteeringClientId;
    if (steerOwnerTurn) steerOwnerTurn.latestSteeringClientId = item.clientId;
    const steerContinuationOwnerClientId = state.activeTurn?.continuationOwnerClientId ?? null;
    const steerVendorTurnGeneration = this.deps.getTurnGeneration?.(sessionId) ?? null;
    const steerRuntime = this.deps.getTurnSessionIdentity?.(sessionId);
    this.clearErrorUnlessQueueHeadBlocked(state, item.clientId);
    // Steering a queued row from the UI doubles as "resume"; a direct composer steer
    // or an agent-chosen control steer must not release a paused queue behind it.
    if (!opts?.controlInput && (opts?.removeFromQueue === true || state.pendingQueue.length === 0)) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    if (!state.steeringQueueClientIds.includes(item.clientId)) {
      state.steeringQueueClientIds.push(item.clientId);
    }
    state.steeringRequestTokens.set(item.clientId, steerRequestToken);
    if (!steersStoredQueueItem) {
      state.directSteeringItems = [
        ...state.directSteeringItems.filter((entry) => entry.clientId !== item.clientId),
        item,
      ];
    }
    const steerAbort = new AbortController();
    const inputBoundarySignal = this.getInputAbortSignal(sessionId, steerGeneration);
    let workerRecoverySource: ActiveTurn['workerRecoverySource'];
    this.registerSteerAbortController(sessionId, item.clientId, steerAbort);
    // Steering may be accepted without an observable ACK. Persist the report as
    // non-replayable before handing it to the provider, including crash windows.
    if (item.orcaReportDelivery) {
      item.orcaReportDelivery = { ...item.orcaReportDelivery, recoveryBlocked: true };
      this.restoredOrcaReports.delete(item);
    }
    this.emit(sessionId);

    // 意识拦截钩(订阅槽①):同轮注入与普通派发同权——drain() 在派发前筛,
    // steer 直达 steerToAgent 不经 drain,这里必须补同一道筛查,否则被拦 /
    // 待改写的消息可经 ⌘+Enter 或队列行 ⬆️ 原样注入并落库(review #939 第四轮)。
    // marker 已置位,筛查期间并发 steer / drain 被挡;stop / clearSession 竞态
    // 由筛查后的 marker 复查兜底。
    if (!item.bypassGhostHooks && this.deps.screenUserMessage) {
      const verdict = await this.deps.screenUserMessage(sessionId, getAgentFacingText(item), item);
      const cur = this.getState(sessionId);
      const ownsCurrentRequest = this.isCurrentSteerRequest(
        cur,
        item.clientId,
        steerGeneration,
        steerRequestToken,
      );
      if (!ownsCurrentRequest || !matchesExpectedTurn()) {
        // stop/close/clearSession 赢在筛查期间:steer 事务已被取消。
        if (
          ownsCurrentRequest &&
          this.clearSteeringMarker(cur, item.clientId, {
            generation: steerGeneration,
            token: steerRequestToken,
          })
        ) {
          this.clearDirectSteeringItem(cur, item.clientId);
          this.emit(sessionId);
        } else if (
          !ownsCurrentRequest &&
          this.maybeRequeueDirectSteerCancelledByStop(
            sessionId,
            cur,
            item,
            steerGeneration,
            steerClearBoundaryMs,
            steerRequestToken,
            opts,
            steersStoredQueueItem,
          )
        ) {
          this.emit(sessionId);
        }
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        return finishSteerRequest(false);
      }
      if (verdict.action === 'block') {
        // 拦截即终态:不注入、不落库,气泡由 onUserMessageBlocked 广播降级;
        // 返回 true(已处置),renderer 不再回滚重试。
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        this.clearSteeringMarker(cur, item.clientId, {
          generation: steerGeneration,
          token: steerRequestToken,
        });
        if (opts?.removeFromQueue) {
          cur.pendingQueue = cur.pendingQueue.filter((q) => q.clientId !== item.clientId);
          this.removePendingCompactWaitClientId(cur, item.clientId);
          cur.queueEditLocks = cur.queueEditLocks.filter((id) => id !== item.clientId);
          if (cur.pendingQueue.length === 0) cur.queuePaused = false;
        }
        observation.policyBlocked = true;
        this.deps.onUserMessageBlocked?.(sessionId, item, verdict);
        this.notifyRejectedUserTurn(sessionId, item);
        this.deps.onDiscardedQueuedMessage?.(sessionId, item);
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'steer-ghost-blocked');
        // 普通 UI steer 的 true 表示“已处置”，避免 renderer 把被策略拦截的内容
        // 重新入队；控制面要求严格的 same-turn 投递结果，不能把 blocked 报成成功。
        return finishSteerRequest(opts?.fallbackToTurn === false ? false : true);
      }
      if (verdict.action === 'rewrite') {
        // 与 drain 的 rewrite 同构:JSON-aware 只换 text 字段并保留附件信封；
        // 整体改写后旧 Composer reference offsets 已失效，必须同步清掉。
        const originalText = item.text;
        const rewritten = updateQueuedMessageText(item, verdict.text);
        Object.assign(item, rewritten);
        if (!rewritten.sessionRefs) delete item.sessionRefs;
        if (!rewritten.trustedSessionReferenceContexts) delete item.trustedSessionReferenceContexts;
        if (!rewritten.sessionReferencesRequireTrustedSnapshot) {
          delete item.sessionReferencesRequireTrustedSnapshot;
        }
        delete item.agentReferences;
        this.deps.onUserMessageRewritten?.(sessionId, item, {
          ghostId: verdict.ghostId,
          ghostName: verdict.ghostName,
          text: verdict.text,
          originalText,
        });
      }
    }

    let authorizationFailed = false;
    // A queued row's delivery guard is judged by the provider right before it sees the
    // message. Its rejection can reach this coordinator wrapped, so the host code is not
    // readable from the error text any more; record the proven revocation where it happens.
    let revokedQueuedSteerCode: string | undefined;
    // A tool promoting an existing row needs its own current authority as well
    // as the row's original delivery guard. UI-only calls have no action scope.
    const beforeMutation = combineInputGuards(
      opts?.beforeMutation,
      hasTaskActionAuthorization() ? assertTaskActionCurrent : undefined,
    );
    const assertSteerAuthority = async () => {
      try {
        await beforeMutation?.();
      } catch (error) {
        authorizationFailed = true;
        throw error;
      }
    };
    try {
      if (requiresOrcaReportPersistence(item) && item.durableDelivery) {
        if (!this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
        await this.deps.awaitQueuePersistence(sessionId);
      }
      const referenceContexts = await this.resolveReferenceContexts(item);
      await assertSteerAuthority();
      // A pause/Stop can arrive while references are being prepared. Recheck
      // before crossing the provider boundary, including direct UI/IM callers.
      const current = this.getState(sessionId);
      if (!matchesExpectedTurn() || current.queueInteractionLocks.length > 0
        || current.queueAbortPending || inputBoundarySignal.aborted || steerAbort.signal.aborted
        || !this.isCurrentSteerRequest(current, item.clientId, steerGeneration, steerRequestToken)
        || (opts?.controlInput !== undefined && this.isControlSteerBlocked(
          sessionId, current, item, { fromQueue: opts.controlInput.fromQueue, ownSteer: true },
        ))
        || (opts?.controlInput?.batch === true &&
          this.queueSteerReason(sessionId, current, current.pendingQueue.find((row) => row.clientId === item.clientId) ?? item, true) !== null)
        || (opts?.removeFromQueue === true && this.isHeldQueueRow(current, item.clientId))) {
        const latest = current;
        const clearedHere = this.clearSteeringMarker(latest, item.clientId, {
          generation: steerGeneration,
          token: steerRequestToken,
        });
        if (clearedHere) {
          this.clearDirectSteeringItem(latest, item.clientId);
        }
        const requeued =
          (steerAbort.signal.aborted || !clearedHere) &&
          this.maybeRequeueDirectSteerCancelledByStop(
            sessionId,
            latest,
            item,
            steerGeneration,
            steerClearBoundaryMs,
            steerRequestToken,
            opts,
            steersStoredQueueItem,
          );
        if (clearedHere || requeued) {
          this.emit(sessionId);
        }
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        return finishSteerRequest(false);
      }
      item.persistedContent = attachSessionReferenceMetadata(
        item.persistedContent,
        referenceContexts,
      );
      const deliveryGuard = taskActionInputGuard(sessionId, item);
      const appMessageGuard = combineInputGuards(
        queuedAppMessageGuard(item),
        steersStoredQueueItem && deliveryGuard ? async () => {
          try {
            await deliveryGuard();
          } catch (error) {
            revokedQueuedSteerCode ??= taskActionRevocationCode(error);
            throw error;
          }
        } : deliveryGuard,
        beforeMutation ? assertSteerAuthority : undefined,
      );
      const workerInputs = this.deps.workerInputs;
      if (workerInputs && steerVendorTurnGeneration !== null && steerRuntime &&
          this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration &&
          this.deps.getTurnSessionIdentity?.(sessionId) === steerRuntime) {
        // Carry host verification across an accepted same-turn input replacement.
        // Direct assignments do not have an active coordinator item until steered.
        const previous = current.activeTurn;
        const receipt = this.directInputReceipts.get(steerRuntime);
        let workerSource: AgentInputQueuedMessage | null | undefined;
        if (previous) {
          if (previous.vendorTurnGeneration === steerVendorTurnGeneration && !previous.stopped) {
            const durableSource = previous.workerRecoverySource;
            workerSource = previous.persisted ? previous.item
              : durableSource?.runtime === steerRuntime && !durableSource.signal.aborted ? durableSource.item : null;
          }
        } else if (receipt && receipt.generation === steerVendorTurnGeneration && !receipt.signal.aborted) {
          workerSource = receipt.item;
        }
        if (workerSource && workerInputs.has(workerSource.createOpts)) {
          workerRecoverySource = {
            runtime: steerRuntime,
            item: workerSource,
            signal: inputBoundarySignal,
            recoveryAbandonment: current.workerRecoveryAbandonment,
          };
        }
      }
      await this.deps.steerToAgent(sessionId, buildMakerUserMessage(item, referenceContexts, {
        sendToSession: this.deps.sendToSessionHint?.(sessionId, 'live'),
        sessionRead: this.deps.sessionReadHint?.(sessionId, 'live'),
      }), {
        ...(opts?.beforeMutation ? { beforeProviderStart: async () => {
          try { await opts.beforeMutation!(); }
          catch (error) { authorizationFailed = true; throw error; }
        } } : {}),
        ...(appMessageGuard ? { [MCP_APP_MESSAGE_GUARD]: appMessageGuard } : {}),
        ...(item.sharedTaskAuthor ? { sharedTaskAuthor: item.sharedTaskAuthor } : {}),
        // Ordinary chat (owner or guest) and automatic turns must not wipe pending
        // async questions; questions settle only via explicit answer, skip/close,
        // model withdrawal with reason, or session close/clear.
        [ASYNC_QUESTION_ANSWER]: item.clientId.startsWith('question-reply:') ? true : undefined,
        [AUTO_REVIEW_SOURCE_CONTENT]: queuedAutoReviewText(item),
        ...(verifiedOwnerRequestText(item.autoReviewUserText) !== undefined ? {
          [AUTO_REVIEW_USER_INTENT]: verifiedOwnerRequestText(item.autoReviewUserText),
          [FORWARDED_REQUEST_RECEIPT]: item.autoReviewUserText,
        } : {}),
        ...(item.autoReviewUserText && typeof item.autoReviewUserText === 'object' && item.autoReviewUserText.kind === 'delegated-continuation'
          ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } : {}),
        ...(typeof item.autoReviewUserText !== 'object' && readAutoReviewUserText(item.persistedContent) === null
          ? { [AUTO_REVIEW_USER_INTENT]: queuedAutoReviewText(item) } : {}),
        ...(typeof item.persistedContent === 'string' ? { [REPLY_QUOTE_SOURCE_CONTENT]: item.persistedContent } : {}),
        messageUuid,
        userName: item.userName,
        ...(item.toolsDisabled === true ? { toolsDisabled: true } : {}),
        signal: AbortSignal.any([inputBoundarySignal, steerAbort.signal]),
        expectedClearBoundaryMs: steerClearBoundaryMs,
        expectedInputGeneration: steerGeneration,
        ...(opts?.expectedTurnSession !== undefined
          ? { expectedTurnSession: opts.expectedTurnSession }
          : {}),
        ...(opts?.expectedTurnGeneration !== undefined
          ? { expectedTurnGeneration: opts.expectedTurnGeneration }
          : {}),
        // 同 drain:steer 投递也在入队时的 async context 之外。
        ...(item.fromMobileClient ? { fromMobileClient: true } : {}),
        ...(item.uiLanguage ? { uiLanguage: item.uiLanguage } : {}),
        ...(item.classicalStyle ? { classicalStyle: item.classicalStyle } : {}),
        // 消息来源同样随 steer 透传(只用于说明与归属,steer 不经 send 事务)。主机生成的
        // 隐藏指令([UI_ACTION_TRIGGER])与自动续跑不是来源方的话,同 send 事务不加 `[消息来源]`。
        ...(item.sourceDevice ? { sourceDevice: item.sourceDevice } : {}),
        ...(!isHostGeneratedSteerItem(item) && item.sourcePlugin ? { sourcePlugin: item.sourcePlugin } : {}),
        ...(!isHostGeneratedSteerItem(item) && item.origin ? { sourceOrigin: item.origin } : {}),
      });
    } catch (err) {
      const latest = this.getState(sessionId);
      if (latest.generation !== steerGeneration) {
        // clearSession owns the replacement state. The old callback may only release its own
        // controller; it must not alter the replacement generation or Stop boundary.
        this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
        log.info('ignoring stale steer completion after input generation changed', {
          sessionId,
          clientId: item.clientId,
          steerGeneration,
          currentGeneration: latest.generation,
        });
        return finishSteerRequest(false);
      }
      const markerStillPresent = this.clearSteeringMarker(latest, item.clientId, {
        generation: steerGeneration,
        token: steerRequestToken,
      });
      this.clearSteerAbortController(sessionId, item.clientId, steerAbort);

      if (authorizationFailed) {
        if (markerStillPresent) this.clearDirectSteeringItem(latest, item.clientId);
        this.emit(sessionId);
        finishSteerRequest(false);
        throw err;
      }

      // A queued row whose grant is gone never reached the provider. The unit that was
      // refused is that one message, so settle it as its own non-delivery: the row must not
      // stay queued as if it were still pending, and the receiving task's running turn keeps
      // its own state instead of being reported as a failed reply (「回复未完成」). A check
      // that merely failed is not a revocation and keeps the ordinary retryable path below.
      const queuedSteerRevocation = revokedQueuedSteerCode ?? taskActionRevocationCode(err);
      // Only the request that still owns this steer may settle the row. Stop/close clears the
      // marker and has already released the row (or kept it for the user), and an edit keeps the
      // clientId with new text; a late revocation must not delete that content or settle twice.
      const ownedQueuedRow = markerStillPresent && steersStoredQueueItem
        ? latest.pendingQueue.find((row) => row.clientId === item.clientId)
        : undefined;
      if (queuedSteerRevocation && ownedQueuedRow && ownedQueuedRow.text === item.text) {
        if (markerStillPresent) this.clearDirectSteeringItem(latest, item.clientId);
        if (latest.activeTurn && latest.activeTurn === steerOwnerTurn
          && latest.activeTurn.latestSteeringClientId === item.clientId) {
          if (priorSteeringClientId === undefined) delete latest.activeTurn.latestSteeringClientId;
          else latest.activeTurn.latestSteeringClientId = priorSteeringClientId;
        }
        latest.pendingQueue = latest.pendingQueue.filter((row) => row.clientId !== item.clientId);
        this.removePendingCompactWaitClientId(latest, item.clientId);
        latest.queueEditLocks = latest.queueEditLocks.filter((id) => id !== item.clientId);
        if (latest.pendingQueue.length === 0) latest.queuePaused = false;
        observation.policyBlocked = true;
        log.info('discarding revoked queued steer before delivery', {
          sessionId, clientId: item.clientId, reason: queuedSteerRevocation, errorCode: queuedSteerRevocation,
        });
        this.notifyRejectedUserTurn(sessionId, item);
        this.deps.onDiscardedQueuedMessage?.(sessionId, item);
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'queued-steer-revoked');
        // 与丢弃路径同构:本轮可能已因队列非空推迟了收口(Agent Island),队空后必须补报,
        // 否则空的 drain 会直接返回、被推迟的完成再无回放。
        this.deps.onQueueEmptied?.(sessionId);
        // 这条消息确实没有送达:返回 false(而不是 screening 拦截那种“已处置”的 true),否则
        // Device Link 的 INPUT_STEER 会把 true 当接受并提交自动标题,用一段从未投递的正文
        // 给任务改名。队列行已删除,renderer 按权威 projection 收敛,不存在重复派发。
        return finishSteerRequest(false);
      }

      if (isStaleTurnError(err)) {
        if (markerStillPresent) {
          this.clearDirectSteeringItem(latest, item.clientId);
          this.emit(sessionId);
        }
        return finishSteerRequest(false);
      }

      if (isNoActiveTurnError(err)) {
        if (!markerStillPresent) {
          // Stop/close owns the abort boundary after clearing this marker. Its token-guarded
          // reconciliation path is the only code allowed to release that lock.
          log.info('steer no-active-turn after marker cancelled (stop/close raced)', {
            sessionId,
            clientId: item.clientId,
          });
          this.emit(sessionId);
          return finishSteerRequest(false);
        }
        // maker-core 权威判定无活跃 turn — 先让 host 校准可能 stale 的 busy
        // tracker, 否则下面 fallback / drain 仍会被假忙挡住 (见 deps 注释)。
        this.deps.reconcileTurnIdle?.(sessionId);
        // A vendor can reject foreground steering while the product still owns
        // a background continuation. Only confirmed idle permits synthetic done.
        if (this.deps.isTurnRunning(sessionId)) {
          this.clearDirectSteeringItem(latest, item.clientId);
          this.emit(sessionId);
          return finishSteerRequest(false);
        }
        // 已派发的 activeTurn + 权威无活跃 turn ⇒ 那一轮其实已结束但 done
        // 事件丢失 (zombie turn)。合成 done 边界收掉它, 否则 fallback drain 会
        // 被这个尸体 activeTurn 永久挡住。pre-dispatch (send 还在飞) 的
        // activeTurn 不能动 — 那是合法的并发窗口, NO_ACTIVE_TURN 属预期。
        // persisting 的 defer 语义由 onTurnEvent 自身处理。
        if (latest.activeTurn && isActiveTurnDispatched(latest.activeTurn)) {
          log.warn('steer no-active-turn with dispatched activeTurn; synthesizing turn-done', {
            sessionId,
            staleClientId: latest.activeTurn.item?.clientId,
          });
          this.onTurnEvent(sessionId, 'done');
        }
        log.info('steer fallback to normal turn dispatch (no active turn)', {
          sessionId,
          clientId: item.clientId,
        });
        if (opts?.fallbackToTurn === false) {
          this.clearDirectSteeringItem(latest, item.clientId);
          this.emit(sessionId);
          return finishSteerRequest(false);
        }
        this.emit(sessionId);
        this.fallbackPreparedAsTurn(sessionId, item, opts?.removeFromQueue === true);
        if (opts?.touchUserSend) this.touchUserSend(sessionId);
        return finishSteerRequest(true);
      }

      log.warn('steer hard failure', {
        sessionId,
        clientId: item.clientId,
        markerStillPresent,
        error: errorMessage(err),
      });
      if (markerStillPresent) {
        const imagePromptRejected = err instanceof TurnDispatchRejectedError && err.diagnostic === 'acp-image-prompt-too-large';
        latest.error = imagePromptRejected ? `provider-rejected-before-dispatch: ${ACP_IMAGE_PROMPT_TOO_LARGE}` : errorMessage(err);
        clearErrorProjectionSignals(latest);
        latest.recovery = null;
        // 视觉 capability 拒绝发生在 Pi RPC 之前，投递结果确定为“未接收”。把原消息
        // 恢复到队首并留下 typed recovery；用户切换到视觉模型后可原样重试。与 ack
        // 超时不同，这里不改变队列暂停状态，因为不存在重复投递风险。marker 已被 Stop/clear
        // 清掉时不会进本分支，因此不会把显式丢弃的消息复活。
        if (imagePromptRejected || isPiImageInputUnsupportedError(err)) {
          this.movePreparedItemToQueueFront(latest, item);
          this.movePendingCompactWaitClientIdToFront(latest, item.clientId);
          latest.recovery = { kind: 'queue-head', clientId: item.clientId };
        }
        // 投递结果不确定(ack 超时 / post-send abort,见 isSteerDeliveryUncertainError):
        // 把该消息物化到队首(composer 入口的插话不在队列里,不物化则"结果不确定"
        // 没有落点——用户按草稿重发同一段文字时模型可能双份消费,review #939 第三轮)
        // 并暂停队列,不让 turn 结束后的自动 drain 把它再派发一遍。用户确认模型
        // 已回应就删行,没回应就点「继续发送」。队列行入口 prepend 幂等,无副作用。
        else if (isSteerDeliveryUncertainError(err)) {
          this.retainUnconfirmedSteer(latest, item);
        }
      } else if (
        isSteerDeliveryUncertainError(err) &&
        latest.generation === steerGeneration &&
        (steerVendorTurnGeneration === null ||
          this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration) &&
        this.isLatestSteerRequest(sessionId, item.clientId, steerRequestToken)
      ) {
        // Stop/close 赢在 ack 返回前(marker 已被 stop 清):RPC 已发出,结果同样
        // 不确定,消息必须有落点(尤其 composer 入口无队列行的场景,review #939
        // 第四轮)。只有本请求仍是该 clientId 的最新身份时才物化；同 generation
        // 内的后续请求一旦取代它，迟到结果不得复活旧消息或暂停新队列。
        // generation 守卫:clearSession 是用户显式重置,不把消息塞回已清空的会话。
        this.retainUnconfirmedSteer(latest, item);
        log.warn('steer delivery uncertain after stop/close; materialized into paused queue', {
          sessionId,
          clientId: item.clientId,
        });
      } else if (
        steerAbort.signal.aborted &&
        this.maybeRequeueDirectSteerCancelledByStop(
          sessionId,
          latest,
          item,
          steerGeneration,
          steerClearBoundaryMs,
          steerRequestToken,
          opts,
          steersStoredQueueItem,
        )
      ) {
        log.info('direct steer cancelled before acceptance on stop; returned to paused queue', {
          sessionId,
          clientId: item.clientId,
        });
      }
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'steer-hard-failure');
      return finishSteerRequest(false);
    }
    // Every path below follows a resolved provider steer, including clear/Stop races.
    observation.providerAccepted = item;
    const accepted = this.getState(sessionId);
    const ownsCurrentSteerMarker = this.isCurrentSteerRequest(
      accepted,
      item.clientId,
      steerGeneration,
      steerRequestToken,
    );
    const preservesWorkerRecovery = workerRecoverySource !== undefined &&
      this.hasMatchingWorkerRecovery(accepted, workerRecoverySource);
    const manuallyClaimedWorkerRecovery = workerRecoverySource !== undefined &&
      accepted.recovery?.kind === 'active-turn' &&
      accepted.recovery.item.clientId === workerRecoverySource.item.clientId &&
      this.manualRetryClaims.has(accepted.recovery);
    const abandonedWorkerRecovery = workerRecoverySource !== undefined &&
      workerRecoverySource.recoveryAbandonment !== accepted.workerRecoveryAbandonment;
    if (!ownsCurrentSteerMarker || preservesWorkerRecovery || manuallyClaimedWorkerRecovery || abandonedWorkerRecovery) {
      const releasedSteerMarker = this.clearSteeringMarker(accepted, item.clientId, {
        generation: steerGeneration, token: steerRequestToken,
      });
      this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
      if (
        accepted.generation !== steerGeneration ||
        accepted.clearBoundaryMs !== steerClearBoundaryMs
      ) {
        // Provider acceptance is still irreversible, so report success instead of inviting a
        // duplicate retry. A concurrent clear owns the replacement generation and intentionally
        // prevents the accepted row from being reintroduced into cleared history.
        log.info('steer accepted after session clear; preserving cleared replacement state', {
          sessionId,
          clientId: item.clientId,
          steerGeneration,
          currentGeneration: accepted.generation,
        });
        return finishSteerRequest(true);
      }

      // Persist provider-accepted text without rebuilding activeTurn or
      // replaying the terminal event after recovery or user takeover.
      this.clearDirectSteeringItem(accepted, item.clientId);
      this.rememberEnqueuedClientId(accepted, item.clientId);
      this.recordAcceptedSteer(
        accepted,
        messageUuid,
        item,
        steerGeneration,
        steerClearBoundaryMs,
        typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
      );
      if (opts?.removeFromQueue) {
        accepted.pendingQueue = accepted.pendingQueue.filter(
          (queued) => queued.clientId !== item.clientId,
        );
        this.removePendingCompactWaitClientId(accepted, item.clientId);
        accepted.queueEditLocks = accepted.queueEditLocks.filter((id) => id !== item.clientId);
        if (accepted.pendingQueue.length === 0) accepted.queuePaused = false;
      }
      const detachedAcceptedTurn: ActiveTurn = {
        item,
        delivery: 'steer',
        messageUuid,
        createdAt,
        generation: steerGeneration,
        clearBoundaryMs: steerClearBoundaryMs,
        persisted: false,
        persisting: true,
        sendStarted: true,
        dispatchLifecycle: 'dispatched',
        pendingTerminalEvent: null,
        continuationOwnerClientId: null,
        vendorTurnGeneration:
          typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
        workerRecoverySource,
      };
      const persisted = await this.persistAcceptedUserMessage(sessionId, detachedAcceptedTurn);
      if (opts?.touchUserSend && persisted === 'persisted') this.touchUserSend(sessionId);
      log.info('steer accepted after marker cancellation; persisted without reopening boundary', {
        sessionId,
        clientId: item.clientId,
        persisted,
      });
      this.emit(sessionId);
      if ((preservesWorkerRecovery || manuallyClaimedWorkerRecovery || abandonedWorkerRecovery) && releasedSteerMarker) {
        this.scheduleDrain(sessionId, 'steer-persistence-settled');
      }
      return finishSteerRequest(true);
    }
    this.clearDirectSteeringItem(accepted, item.clientId);
    this.clearSteerAbortController(sessionId, item.clientId, steerAbort);
    // steerToAgent has crossed the irreversible delivery boundary. Keep the
    // clientId known even if the subsequent user-row persistence or terminal
    // event fails, otherwise an ACK-loss retry can inject the same text twice.
    this.rememberEnqueuedClientId(accepted, item.clientId);
    this.recordAcceptedSteer(
      accepted,
      messageUuid,
      item,
      steerGeneration,
      steerClearBoundaryMs,
      typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
    );
    if (opts?.removeFromQueue) {
      accepted.pendingQueue = accepted.pendingQueue.filter((q) => q.clientId !== item.clientId);
      this.removePendingCompactWaitClientId(accepted, item.clientId);
      accepted.queueEditLocks = accepted.queueEditLocks.filter((id) => id !== item.clientId);
      if (accepted.pendingQueue.length === 0) accepted.queuePaused = false;
    }
    // 乱序窗口快照:turn 在 ack 等待期间以 terminal error 终结时,onTurnEvent
    // 已建立的失败状态(error / recovery = 旧 turn 的 Retry 入口)会被下面的
    // accepted 清理吞掉;合成收口分支需要回放它(review #939 第三轮)。
    const priorError = accepted.error;
    const priorErrorReason = accepted.errorReason;
    const priorErrorPersistBinding = accepted.errorPersistBinding;
    const priorToolLoop = accepted.toolLoop;
    const priorOutputLimit = accepted.outputLimit;
    const priorStickyError = accepted.stickyError;
    const priorRecovery = accepted.recovery;
    accepted.error = null;
    clearErrorProjectionSignals(accepted);
    accepted.stickyError = null;
    accepted.recovery = null;
    this.invalidateAbortBoundaryForNewTurn(accepted);
    const sameVendorTurn =
      steerVendorTurnGeneration !== null &&
      this.deps.getTurnGeneration?.(sessionId) === steerVendorTurnGeneration;
    if (sameVendorTurn && workerRecoverySource && !workerRecoverySource.signal.aborted &&
        this.deps.getTurnSessionIdentity?.(sessionId) === workerRecoverySource.runtime) {
      this.deps.workerInputs?.add(item.createOpts);
    } else {
      workerRecoverySource = undefined;
    }
    accepted.activeTurn = {
      // Only accepted steering participates. Pending/rejected delivery cannot claim an unrelated final.
      replyInputClientIds: sameVendorTurn
        ? this.getActiveInputClientIds(sessionId, steerVendorTurnGeneration ?? undefined) : undefined,
      item,
      delivery: 'steer',
      messageUuid,
      createdAt,
      generation: steerGeneration,
      clearBoundaryMs: steerClearBoundaryMs,
      persisted: false,
      persisting: true,
      sendStarted: true,
      dispatchLifecycle: 'dispatched',
      pendingTerminalEvent: null,
      continuationOwnerClientId: isUiContinuationItem(item)
        ? item.clientId
        : sameVendorTurn
          ? steerContinuationOwnerClientId
          : null,
      vendorTurnGeneration:
        typeof steerVendorTurnGeneration === 'number' ? steerVendorTurnGeneration : null,
      workerRecoverySource,
    };
    this.emit(sessionId);

    const persisted = await this.persistAcceptedUserMessage(sessionId, accepted.activeTurn);
    const settled = this.getState(sessionId);
    let releasedSteerMarker = false;
    if (this.isCurrentSteerRequest(settled, item.clientId, steerGeneration, steerRequestToken)) {
      releasedSteerMarker = this.clearSteeringMarker(settled, item.clientId, {
        generation: steerGeneration,
        token: steerRequestToken,
      });
      if (releasedSteerMarker) {
        this.emit(sessionId);
      }
    }
    if (persisted !== 'persisted') {
      if (releasedSteerMarker) this.scheduleDrain(sessionId, 'steer-persistence-settled');
      // Provider 已确认接收后就是不可逆投递边界。落库失败仍保留上面的 sticky
      // error，但不能向调用方报告“未投递”诱导它用新 clientId 重发，造成模型
      // 在同一 turn 内消费两份。accepted clientId 已在 rememberEnqueuedClientId
      // 登记，原 id 的幂等重试也会直接收口。
      return finishSteerRequest(true);
    }
    if (opts?.touchUserSend) this.touchUserSend(sessionId);
    // 已投递收口(review #939 第二轮 P1):steer ack 可能与 turn 终态乱序——
    // maker-core 对"server 已接受注入但本地 turn 已终结"按已投递成功返回
    // (消息已进 rollout,fallback 重发会让模型消费两次)。这种情况下这个
    // steer activeTurn 永远等不到属于自己的终态事件,这里自查 host busy 视图,
    // turn 已终结则立即合成收口,防队列冻结。终态事件晚于本判断到达时,
    // onTurnEvent 的常规收口路径兜底(两条路互补)。
    const latest = this.getState(sessionId);
    if (
      latest.activeTurn?.item?.clientId === item.clientId &&
      latest.activeTurn.delivery === 'steer' &&
      !this.deps.isTurnRunning(sessionId)
    ) {
      const observedError = this.boundObservedTerminalError(sessionId, latest.activeTurn);
      const boundGeneration = latest.activeTurn.vendorTurnGeneration;
      const currentGeneration = this.deps.getTurnGeneration?.(sessionId);
      const boundGenerationSuperseded =
        typeof boundGeneration === 'number' &&
        typeof currentGeneration === 'number' &&
        currentGeneration !== boundGeneration;
      if (observedError) {
        latest.activeTurn.pendingTerminalEvent = {
          type: 'error',
          message: observedError.message,
          signals: observedError.signals,
        };
        this.settlePendingTerminalEventAfterPersist(sessionId, latest.activeTurn);
      } else if (boundGenerationSuperseded) {
        // N's error callback was missed and the probe now only has N+1.
        // Do not treat this as a successful leftover settlement.
        log.warn('steer idle short-circuit skipped; bound generation superseded', {
          sessionId,
          clientId: item.clientId,
          boundGeneration,
          currentGeneration,
        });
      } else {
      log.info('steer accepted but turn already settled; synthesizing closure', {
        sessionId,
        clientId: item.clientId,
      });
      latest.activeTurn = null;
      // turn 以 terminal error 终结的乱序窗口:回放被 accepted 清掉的失败状态,
      // 保住失败 turn 的 Retry / 错误入口,并让 recovery 挡住队尾 drain——不能
      // 像成功结束一样放行(review #939 第三轮)。done 终结时快照为空,干净收口。
      if (priorError || priorRecovery) {
        latest.error = priorError;
        latest.errorReason = priorErrorReason;
        latest.errorPersistBinding = priorErrorPersistBinding;
        latest.toolLoop = priorToolLoop;
        latest.outputLimit = priorOutputLimit;
        latest.stickyError = priorStickyError;
        latest.recovery = priorRecovery;
      }
      this.emit(sessionId);
      }
    }
    // steer accepted/removed may change the queue head while an older
    // SESSION_RUNNING timer is still armed. Rebind its policy now even though
    // the accepted steer itself keeps the dispatch boundary busy.
    if (accepted.pendingQueue.length > 0 || accepted.pendingCompacts.length > 0) {
      this.scheduleSessionRunningRetry(sessionId, 'steer-accepted');
    } else {
      this.clearSessionRunningRetry(accepted);
    }
    this.scheduleDrain(sessionId, 'steer-accepted');
    return finishSteerRequest(true);
  }

  stop(
    sessionId: string,
    opts?: { keepQueue?: boolean; pauseQueue?: boolean; resumeOnUserInput?: boolean; discardActiveInput?: boolean },
    lifecycle?: 'service-shutdown',
    abortSession = this.deps.abortSession,
  ): AgentInputProjection {
    const sharedTask = getDeviceLinkInvokeContext()?.sharedTask;
    assertSharedTaskQueueMutation(sharedTask, sessionId, 'agent.stop');
    if (sharedTask) opts = { ...opts, keepQueue: true };
    const state = this.getState(sessionId);
    if (state.activeTurn) delete state.activeTurn.bypassQueuePause;
    this.revokeOwnerManualCompanionFailover(state);
    const preserveQueue = opts?.keepQueue === true;
    state.lastStopPreservedQueue = preserveQueue && !opts?.discardActiveInput;
    state.lastStopPauseQueue = Boolean(preserveQueue && opts?.pauseQueue);
    const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
    // A service stop interrupts the runtime. It must not record an explicit
    // user Stop against reports the next runtime may revalidate.
    if (lifecycle !== 'service-shutdown') this.blockAutomaticOrcaReports(state);
    this.supersedePendingAutoResumeRecoveries(sessionId);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    if (isStartupTakeoverReason(state.autoResumePending?.reason)) state.autoResumePending = null;
    this.cancelPreparedAutoResume(sessionId, state);
    if (state.activeTurn?.reconnectRecovery) state.activeTurn.stopped = true;
    const activeWorkerSteer = state.activeTurn?.workerRecoverySource && state.activeTurn.item;
    if (activeWorkerSteer) this.deps.workerInputs?.delete(activeWorkerSteer.createOpts);
    this.abortInputBoundary(sessionId);
    this.abortSteerTransactions(sessionId);
    this.clearAbortReconcileRetry(state);
    // Stop 是用户显式收手:凭证切换等待随之取消(保留队列时队首仍在,恢复后会重新进入等待)。
    this.clearCredentialSwitchWait(state);
    if (!preserveQueue) {
      this.clearSessionRunningRetry(state);
      const droppedQueue = state.pendingQueue;
      state.pendingQueue = [];
      for (const item of droppedQueue) {
        if (item.origin?.kind === 'orca') {
          log.warn('dropping queued Orca message on stop', {
            sessionId,
            clientId: item.clientId,
            senderLabel: item.origin.senderLabel,
          });
        }
        this.deps.onDiscardedQueuedMessage?.(sessionId, item);
      }
      // 整批丢弃的排队消息同样从未派发:从弱网重发幂等窗口遗忘,允许再次入队。
      const droppedIds = new Set(droppedQueue.map((q) => q.clientId));
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
        (id) => !droppedIds.has(id),
      );
      state.pendingCompacts = [];
      state.queueInteractionLocks = state.queueInteractionLocks.filter((lockId) =>
        state.interactionLocksPreservedOnStop.includes(lockId),
      );
      state.queueEditLocks = [];
    } else {
      // Ephemeral remote-exec background job exit wakeups must not keep a
      // stopped task paused (the UI hides them, and abort invalidates the job).
      const droppedWakeups = state.pendingQueue.filter((q) => isRemoteExecBackgroundWakeupClientId(q.clientId));
      if (droppedWakeups.length > 0) {
        state.pendingQueue = state.pendingQueue.filter((q) => !isRemoteExecBackgroundWakeupClientId(q.clientId));
        const droppedIds = new Set(droppedWakeups.map((q) => q.clientId));
        state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter((id) => !droppedIds.has(id));
        for (const item of droppedWakeups) {
          this.deps.onDiscardedQueuedMessage?.(sessionId, item);
        }
      }
      const queuedIds = new Set(state.pendingQueue.map((q) => q.clientId));
      state.queueEditLocks = state.queueEditLocks.filter((id) => queuedIds.has(id));
    }
    if (preserveQueue && startupAdmissionInput) this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
    // A scoped group stop preserves unrelated queued inputs, never the cancelled active input.
    this.cancelPreSendActiveTurn(sessionId, state, preserveQueue && !opts?.discardActiveInput);
    // 用户显式 Stop 立即结束续跑行的 vendor-turn 归属。已跨过 vendor dispatch
    // 的 activeTurn 仍需保留到 abort/terminal 收口，以维持队列边界；这里只清 owner，
    // 让本次 stop projection 不再把「重新连接中」误判为仍在飞。
    if (state.activeTurn && state.activeTurn.continuationOwnerClientId !== null) {
      state.activeTurn.continuationOwnerClientId = null;
    }
    const wasUserPaused = state.queuePaused && !state.queuePausedByRestore;
    const isServiceShutdown = lifecycle === 'service-shutdown';
    const shouldPause = Boolean(preserveQueue && opts?.pauseQueue && (
      state.pendingQueue.length > 0
      || (this.deps.loadQueueSnapshot && !this.restoredQueueSessions.has(sessionId))
    ));
    state.queuePaused = shouldPause;
    // Ordinary Stop remains explicit. Service shutdown and restart, like crash recovery,
    // preserve an existing explicit user pause while never turning an active queue into one.
    state.queuePausedByRestore = shouldPause && (
      opts?.resumeOnUserInput === true || (isServiceShutdown && !wasUserPaused)
    );
    for (const queued of state.pendingQueue) {
      this.pauseBypassInputs.delete(queued);
    }
    state.uncertainDeliveryClientId = null;
    state.queueAbortPending = shouldPause && this.isDispatchBoundaryBusy(sessionId, state);
    const abortBoundaryToken = Symbol('agent-input-abort-boundary');
    const abortBoundaryGeneration = state.generation;
    state.abortBoundaryToken = abortBoundaryToken;
    this.clearAllSteeringMarkers(state);
    state.queueExpanded = false;
    this.emit(sessionId);

    abortSession(sessionId)
      .catch((err) => {
        log.warn('abortSession failed', { sessionId, error: errorMessage(err) });
      })
      .finally(() => {
        const current = this.states.get(sessionId);
        if (
          current !== state ||
          current.generation !== abortBoundaryGeneration ||
          current.abortBoundaryToken !== abortBoundaryToken
        ) {
          // A replacement turn may have gone live-idle without a terminal.
          // Re-enter normal drain gates, never settle it with the old abort.
          // A null token alone also means Session close: require a dispatched
          // active turn so a late abort cannot revive deliberately closed work.
          if (
            current === state &&
            current.generation === abortBoundaryGeneration &&
            current.abortBoundaryToken === null &&
            current.activeTurn !== null &&
            isActiveTurnDispatched(current.activeTurn)
          ) {
            // The replacement may still be busy now and lose its terminal
            // later. Keep the existing retry alive until it can prove idle.
            this.scheduleDrainAfterExternalTurnSettles(sessionId, 'stale-abort-replacement');
          }
          log.info('ignoring stale abort completion', {
            sessionId,
            abortBoundaryGeneration,
            currentGeneration: current?.generation,
          });
          return;
        }
        // `Session.abort()` can settle before the vendor process has actually
        // published its idle state. Keep this boundary alive and recheck it
        // instead of relying on a terminal event that may be lost during an
        // owner switch.
        this.reconcileAbortBoundary(
          sessionId,
          state,
          abortBoundaryGeneration,
          abortBoundaryToken,
          'abort-promise',
        );
      });

    return this.getProjection(sessionId);
  }

  resume(sessionId: string): AgentInputProjection {
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    state.orcaReportsStopped = false;
    const recovery = state.recovery;
    const pausedQueueHeadRecoveryClientId =
      state.queuePaused &&
      recovery?.kind === 'queue-head' &&
      state.pendingQueue[0]?.clientId === recovery.clientId
        ? recovery.clientId
        : null;
    state.queuePaused = false;
    state.queuePausedByRestore = false;
    state.lastStopPreservedQueue = false;
    state.lastStopPauseQueue = false;
    state.uncertainDeliveryClientId = null;
    if (pausedQueueHeadRecoveryClientId !== null) {
      state.error = null;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      state.recovery = null;
      log.info('paused queue resume resets queue-head recovery', {
        sessionId,
        clientId: pausedQueueHeadRecoveryClientId,
      });
      this.noteUserAction(sessionId);
    } else {
      this.clearErrorUnlessQueueHeadBlocked(state);
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'resume');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'resume');
    return this.getProjection(sessionId);
  }

  /**
   * 设置停点: 这一条及其之后的排队消息不再自动派发,当前轮照常执行完。
   * 队列里至多一个停点 —— 新停点必须在同一个同步临界区内清掉旧停点,并且只
   * emit 一次;不存在的条目、正在插话中的条目不修改队列。
   */
  hold(sessionId: string, clientId: string): AgentInputProjection {
    const state = this.getState(sessionId);
    const target = state.pendingQueue.find((item) => item.clientId === clientId);
    assertSharedTaskQueueMutation(
      getDeviceLinkInvokeContext()?.sharedTask,
      sessionId,
      'input.withdraw',
      target,
    );
    // 正在投递(插话中 / 未跨过 accepted 边界的 active turn)的条目不接受停点:
    // 它已经不属于可编排的队列内容。异步回答不在队列界面上,没有「继续」入口,
    // 停点落上去就解不开 —— 与 remove() 迁移停点是同一条不变量,共用同一个判定。
    if (!target || target.held === true || !this.acceptsQueueHold(state, clientId)) {
      return this.getProjection(sessionId);
    }
    // 停点只动派发闸门,不是正文编辑:原地翻转标记,条目对象身份不变,所以
    // 挂在对象上的恢复标记(restoredOrcaReports / restoredQueueItems)与 Orca
    // 回报凭证都继续有效 —— 走编辑通道会把自动回报降级成「重启需人工」。
    for (const item of state.pendingQueue) {
      if (item.clientId === clientId) {
        item.held = true;
        this.pauseBypassInputs.delete(item);
      } else if (item.held === true) delete item.held;
    }
    this.emit(sessionId);
    // 停点后移会放开原来被挡住的条目: 空闲会话必须当场重试派发,
    // 否则它们要等到下一次发送 / 恢复才动。新停点在队首时闸门会照常挡住。
    this.scheduleDrain(sessionId, 'hold-moved');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'hold-moved');
    return this.getProjection(sessionId);
  }

  /** 清除停点;空闲且没有其它闸门挡住时,队列首条会被立即派发。 */
  releaseHold(sessionId: string): AgentInputProjection {
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.withdraw');
    const state = this.getState(sessionId);
    let cleared = false;
    for (const item of state.pendingQueue) {
      if (item.held !== true) continue;
      delete item.held;
      cleared = true;
    }
    if (!cleared) return this.getProjection(sessionId);
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'hold-released');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'hold-released');
    return this.getProjection(sessionId);
  }

  /**
   * 从 from 开始第一条能承接停点的条目:除了界面可见,还必须仍在队列里等待。
   * 正在转插话的条目已经离队,停点落上去同样没有可点的「继续」。
   */
  private nextHoldableQueueIndex(state: SessionInputState, from: number): number {
    for (let index = Math.max(0, from); index < state.pendingQueue.length; index += 1) {
      const item = state.pendingQueue[index];
      if (item && this.acceptsQueueHold(state, item.clientId)) return index;
    }
    return -1;
  }

  /** 这条队列条目此刻是不是停点。挂点、迁移与所有「从队列转插话」的入口共用这一个判定。 */
  private isHeldQueueRow(state: SessionInputState, clientId: string): boolean {
    return state.pendingQueue.find((item) => item.clientId === clientId)?.held === true;
  }

  /**
   * 这条条目此刻能不能承接停点。挂点与迁移共用这一个判定:两处各写一份,
   * 迟早会分叉出「停点落在没有恢复入口的条目上」。
   */
  private acceptsQueueHold(state: SessionInputState, clientId: string): boolean {
    // 界面上隐藏的条目(已回答的异步问题、后台命令唤醒)没有「继续发送」入口,
    // 停点落在它们上面就再也解不开 —— 与「删除时迁移停点」共用这一个判定。
    if (isHiddenPendingQueueClientId(clientId)) return false;
    if (state.steeringQueueClientIds.includes(clientId)) return false;
    if (state.directSteeringItems.some((item) => item.clientId === clientId)) return false;
    // 刚派发、还没跨过 accepted 边界的条目已经在往模型走,同样回不去队列。
    return !(
      state.activeTurn?.item?.clientId === clientId && !isActiveTurnDispatched(state.activeTurn)
    );
  }

  /** 只在真发生替换时新建数组,不改队列顺序。 */
  private mapQueueRows(
    queue: readonly AgentInputQueuedMessage[],
    map: (item: AgentInputQueuedMessage) => AgentInputQueuedMessage,
  ): AgentInputQueuedMessage[] {
    let changed = false;
    const next = queue.map((item) => {
      const mapped = map(item);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return changed ? next : [...queue];
  }

  /** 用户点「重试 / 继续任务」。行为见 performRetryLastError。 */
  async retryLastError(
    ...args: Parameters<AgentInputCoordinator['retryLastErrorWithOutcome']>
  ): Promise<AgentInputProjection> {
    const { projection } = await this.retryLastErrorWithOutcome(...args);
    return projection;
  }

  /** Control receipts need the transaction outcome, not just the resulting queue snapshot. */
  async retryLastErrorWithOutcome(
    sessionId: string,
    expectedQueueHeadClientId?: string,
    expectedSwitchRevision?: number,
    guards?: {
      beforeMutation?: () => Promise<void>;
      beforeDelivery?: () => Promise<void>;
      /**
       * Interactive owner retries must opt in explicitly and bind their confirmation
       * to the recovery item's clientId seen at click time. Internal, tool, automatic,
       * or stale-target retries leave these unset/mismatched and never elevate
       * unattended companion turns into provider-group failover.
       */
      ownerConfirmed?: boolean;
      confirmedRecoveryClientId?: string;
    },
  ): Promise<{ projection: AgentInputProjection; outcome: AutoRetryOutcome }> {
    const confirmedRecoveryClientId = typeof guards?.confirmedRecoveryClientId === 'string'
      && guards.confirmedRecoveryClientId.trim().length > 0
      ? guards.confirmedRecoveryClientId.trim()
      : undefined;
    const ownerConfirmed = guards?.ownerConfirmed === true
      && Boolean(confirmedRecoveryClientId)
      && !getDeviceLinkInvokeContext()?.sharedTask;
    const recovery = this.getState(sessionId).recovery;
    const claim = expectedQueueHeadClientId === undefined && recovery?.kind === 'active-turn'
      ? recovery : undefined;
    if (claim) this.manualRetryClaims.set(claim, (this.manualRetryClaims.get(claim) ?? 0) + 1);
    try {
      return await this.performRetryLastError(sessionId, {
        expectedQueueHeadClientId, expectedSwitchRevision, ...guards, ownerConfirmed, confirmedRecoveryClientId,
      });
    } finally {
      if (claim) {
        const remaining = (this.manualRetryClaims.get(claim) ?? 1) - 1;
        if (remaining > 0) this.manualRetryClaims.set(claim, remaining);
        else this.manualRetryClaims.delete(claim);
      }
    }
  }

  takeRetrySwitchRevision(sessionId: string, clientId: string | undefined): number | undefined {
    if (clientId === undefined) return undefined;
    const item = this.states.get(sessionId)?.activeTurn?.item;
    if (item?.clientId !== clientId) return undefined;
    const revision = this.retrySwitchRevisions.get(item);
    this.retrySwitchRevisions.delete(item);
    return revision;
  }

  /**
   * main 守卫自动替用户点一次「继续」（turn 被上游打断；判据与额度见
   * maker-ipc/interruptedTurnAutoResume.ts）。
   *
   * @returns 三态，**调用方必须区分**（守卫在决策时已置 pendingResume，非 `resumed`
   * 一律要回滚 `noteResumeSendFailed`，否则该会话后续中断会一直被判成「上一次还在
   * 路上」）：
   *  - `resumed`：已补发续跑指令。
   *  - `superseded`：目标已消失（用户自己接手 / 清了会话）——他已经在处理，别再弹横幅。
   *  - `no-progress`：保留给无法构造安全重试项的异常路径（例如 image-only fallback）。
   */
  async autoRetryLastError(
    sessionId: string,
    attemptToken: number,
    /** Added to the recorded continuation, e.g. the model group's source switch (model-groups.md §4.6). */
    resumeExtra?: Pick<AutoResumeInfo, 'agentSwitch'>,
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      auto: true,
      attemptToken,
      ...(resumeExtra ? { resumeExtra } : {}),
    });
    return outcome;
  }

  /**
   * `opts.auto` = 由 main 守卫自动触发（turn 被上游打断），不是用户点的「继续」。
   * 四处差别，其余完全共用人工那条已验证过的路径：
   *  - 补发的续跑指令带 `autoResume`（隐藏气泡 / 「已自动继续」分隔线 / 不充值额度，
   *    见 AgentInputQueuedMessage.autoResume）。
   *  - 零产出时克隆重发用户原文，并带 `autoResume` 标记。它不会给额度守卫充值，
   *    连续失败次数仍由 host 的 `InterruptedTurnAutoResumeGuard` 负责上限；因此短暂的
   *    首次 admission / 网络失败可以自动穿过，而持续无产出时仍会在上限处停下。
   *  - 已 accept 的 stall / idle / reconnect-stalled timeout：即使 DB 里没有
   *    assistant 行，也只发 CONTINUE，绝不克隆原文（本 turn 可能已经跑过工具）。
   *  - 不通知 `onUserAction`：自动补发不算真人接手。人工与自动恢复都保留原消息的
   *    userSendAt，不因重试改变列表排序；真人接手与新消息发送分别记账。
   */
  private async performRetryLastError(
    sessionId: string,
    opts?: {
      auto?: boolean;
      attemptToken?: number;
      beforeMutation?: () => Promise<void>;
      beforeDelivery?: () => Promise<void>;
      ownerConfirmed?: boolean;
      confirmedRecoveryClientId?: string;
      expectedQueueHeadClientId?: string;
      expectedSwitchRevision?: number;
      /** Quota/group continuation shares the wait token, but retains its actual recovery owner. */
      usageLimitWait?: { token: number; info: AutoResumeInfo; recoveryOwner: 'quota-reset' | 'provider-group' };
      /** Durable network-outage recovery continuation shares the retry path and restore-pause fence. */
      networkRecoveryWait?: { token: number; info: AutoResumeInfo; scheduledContinuation?: AgentInputQueuedMessage };
      /** Host-observed output already crossed the vendor boundary; never replay the original input. */
      forceContinuationOnly?: boolean;
      beforeRecoveryDispatch?: () => Promise<void>;
      resumeExtra?: Pick<AutoResumeInfo, 'agentSwitch'>;
    },
  ): Promise<{ projection: AgentInputProjection; outcome: AutoRetryOutcome }> {
    const state = this.getState(sessionId);
    const recovery = state.recovery;
    if (!recovery) return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    const expectedHead = opts?.expectedQueueHeadClientId;
    if (expectedHead !== undefined && (recovery.kind !== 'queue-head'
      || recovery.clientId !== expectedHead || state.pendingQueue[0]?.clientId !== expectedHead)) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    const usageWait = opts?.usageLimitWait;
    const networkWait = opts?.networkRecoveryWait;
    // 等待计划在每个 await 之后都要复核：用户可能在读库期间发了消息 / 收下错误 / 取消等待。
    const usageWaitSuperseded = (): boolean =>
      (usageWait !== undefined && !isUsageLimitWaitLive(this.getState(sessionId), usageWait.token)) ||
      (networkWait !== undefined && !isNetworkRecoveryWaitLive(this.getState(sessionId), networkWait.token));
    if (usageWaitSuperseded()) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    // 自动动作（中断自愈 / 额度重置后继续 / 断网恢复后继续）：隐藏气泡、不算用户发送、保留原 Plan/权限选项。
    const automatic = Boolean(opts?.auto || usageWait || networkWait);
    if (!automatic) state.orcaReportsStopped = false;
    // auto 路径的第二道守卫:接管态必须**仍然**成立。
    //
    // 只看 recovery 不够 —— 用户在退避窗口里自己发了消息时 `enqueue` 清的是接管态,
    // 而 recovery 会一直留着(队列的 drain 恰恰被 recovery 自己挡住,见 getDrainableHead)。
    // 于是定时器到点仍能拿到 recovery,把一条隐藏的续跑指令插到用户那条消息**前面**,
    // 而「重新连接中」提示早就撤了,用户完全看不到这次代发(greptile P1)。
    // 接管态是唯一与用户所见一致的判据:它在 enqueue / clearError 时同步清除。
    if (
      opts?.auto &&
      (!state.autoResumePending || state.autoResumeAttemptToken !== opts.attemptToken)
    ) {
      return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    // active-turn recovery 的续跑判定:失败 turn 若已有 assistant 侧产出,重发
    // 原文等于让模型"从头再来"(原文可能是很久之前的初始任务指令),改发规范化
    // 续跑指令;零产出(派发即失败 / 首个 API 调用就挂)才维持克隆重发。
    // 例外：已 accept 的 stall / idle / reconnect-stalled timeout 即使零产出也只发
    // CONTINUE——那些超时发生在 vendor 已经接住本 turn 之后,克隆会重放工具副作用。
    // 续跑指令是共享英文常量(带 [UI_ACTION_TRIGGER] 前缀,renderer 渲染时过滤,
    // 用户只看到任务继续跑,不看到这条合成消息;2026-07-05 产品决策)。
    let continueItem: AgentInputQueuedMessage | null = null;
    let progressKnown = false;
    const previousAutoResumeInfo = opts?.auto ? state.autoResumePending : null;
    const providerRestart = state.errorReason === 'remote_agent_restarted';
    // Keep quota/error details for other recoveries. A provider restart already
    // has a localized reconnect label on Desktop and Mobile; it is not an error
    // summary to append to an otherwise successful continuation.
    // 额度重置后的续跑记录带上当初的限额原文，作为活动行展开详情里的原因。
    const automaticResumeInfo = opts?.auto
      ? previousAutoResumeInfo && opts.resumeExtra ? { ...previousAutoResumeInfo, ...opts.resumeExtra } : previousAutoResumeInfo
      : usageWait
        ? { ...usageWait.info, ...(state.error && !providerRestart ? { error: state.error } : {}) }
        : networkWait
          ? { ...networkWait.info, ...(state.error && !providerRestart ? { error: state.error } : {}) }
          : null;
    const attemptToken = opts?.auto ? (opts.attemptToken ?? null) : null;
    const reconnectNote = this.reconnectRecoveryNotes.get(recovery) ??
      ((state.errorReason ?? state.autoResumePending?.reason) === 'codex_reconnect_stalled'
        ? codexReconnectRecoveryNote({}) : undefined);
    // The original automatic input was already accepted. Tool effects can
    // precede their durable result, so the group may only continue this turn.
    const directGroupOnly = recovery.kind === 'active-turn' && this.providerGroupOnlyDirectInputs.has(recovery.item);
    const recoveryReason = previousAutoResumeInfo?.reason ?? (networkWait ? state.errorReason : undefined);
    const continuationOnly = opts?.forceContinuationOnly || directGroupOnly || providerRestart || reconnectNote !== undefined ||
      isContinuationOnlyAutoResumeReason(recoveryReason);
    // Group inputs are hidden in the transcript and omitted by engine handoff.
    // Carry the actual interrupted request as context, even on CONTINUE-only
    // recovery; a bare "continue" can otherwise answer an unrelated old turn.
    const groupRecovery = recovery.kind === 'active-turn'
      && isBotGroupClientId(recovery.item.retrySourceClientId ?? recovery.item.clientId);
    const groupRecoveryText = groupRecovery && recovery.kind === 'active-turn'
      && typeof recovery.item.chatMessage.content === 'string'
      ? recovery.item.chatMessage.content : recovery.kind === 'active-turn' ? recovery.item.text : '';
    let continueText = groupRecovery && recovery.kind === 'active-turn'
      ? recovery.item.originalSyntheticTrigger === 'continue'
        ? groupRecoveryText
        : `${groupRecoveryText}\n\n${CONTINUE_AFTER_ERROR_PROMPT}`
      : CONTINUE_AFTER_ERROR_PROMPT;
    if (groupRecovery && recovery.kind === 'active-turn' && recovery.item.recoveryCheckpoint) {
      // Remove only the host-authored suffix, preserving any marker inside the
      // original request. A fresh snapshot below replaces this stale progress.
      const previousCheckpoint = appendRecoveryCheckpointPrompt('', recovery.item.recoveryCheckpoint);
      if (previousCheckpoint && continueText.endsWith(previousCheckpoint)) {
        continueText = continueText.slice(0, -previousCheckpoint.length);
      }
    }
    if (providerRestart) {
      continueText += '\n\n[Host recovery] The provider process stopped or restarted during the previous turn.'
        + (automatic ? ' Cindy is automatically continuing the interrupted task in the original conversation.'
          : ' Continue the interrupted task in the original conversation.')
        + ' Some tools may already have executed on the task computer without their results reaching you.'
        + ' Check the current files, processes and external state before continuing; do not repeat side effects.';
    }
    let recoveryCheckpoint: RecoveryCheckpoint | undefined;
    if (recovery.kind === 'active-turn') {
      let hasProgress = false;
      if (this.deps.hasAssistantProgressAfter) {
        try {
          hasProgress = await this.deps.hasAssistantProgressAfter(sessionId, recovery.item.clientId);
          progressKnown = true;
        } catch {
          // 自动路径无法确认进度时不重放原文；人工 Retry 保持既有兼容行为。
        }
        // await 期间 turn 事件可能已推进状态(clearError / 新 error / 并发 retry):
        // recovery 不再是同一对象时放弃本次意图,以当前 projection 为准。
        if (this.getState(sessionId).recovery !== recovery) {
          return { projection: this.getProjection(sessionId), outcome: 'superseded' };
        }
        // 接管态也要在 await **之后**再核一次。这个 await 里会读库(见 dep 实现),窗口足够
        // 长到用户在此期间关掉会话 / 自己发消息 —— 而 onSessionClosed 刻意保留 recovery
        // (它是手动重试入口),所以上面那道 recovery 检查放得过去,自动续跑会往一个已经
        // 关掉的会话补发消息、把它重新拉起来(codex P1)。teardown 会清接管态,这里据此收手。
        const latestAfterProgress = this.getState(sessionId);
        if (
          opts?.auto &&
          (!latestAfterProgress.autoResumePending ||
            latestAfterProgress.autoResumeAttemptToken !== attemptToken)
        ) {
          return { projection: this.getProjection(sessionId), outcome: 'superseded' };
        }
        if (usageWaitSuperseded()) {
          return { projection: this.getProjection(sessionId), outcome: 'superseded' };
        }
      } else if (continuationOnly) {
        progressKnown = true;
      }
      if (hasProgress || continuationOnly) {
        if (hasProgress && this.deps.getRecoveryContextSnapshot) {
          try {
            const snapshot = await this.deps.getRecoveryContextSnapshot(
              sessionId,
              recovery.item.clientId,
            );
            // Revalidate after the second await: the snapshot read may race
            // enqueue/clearError/session close that cancel the recovery intent.
            const stateAfterSnapshot = this.getState(sessionId);
            if (stateAfterSnapshot.recovery !== recovery) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (
              opts?.auto &&
              (!stateAfterSnapshot.autoResumePending ||
                stateAfterSnapshot.autoResumeAttemptToken !== attemptToken)
            ) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (usageWaitSuperseded()) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            recoveryCheckpoint = buildRecoveryCheckpoint(
              automatic ? 'automatic' : 'manual',
              recovery.item.clientId,
              recovery.item.recoveryCheckpoint,
              snapshot,
              automatic ? automaticResumeInfo?.attempt : undefined,
            );
            continueText = appendRecoveryCheckpointPrompt(continueText, recoveryCheckpoint);
          } catch (err) {
            // Recovery must remain available if the optional read races DB
            // shutdown. The generic continuation is the safe fallback.
            log.warn('recovery checkpoint read failed; using generic continuation', {
              sessionId,
              error: errorMessage(err),
            });
            // Revalidate after the failed await: user may have sent a new
            // message, cleared the error, or closed the session while the
            // snapshot read was failing.
            const stateAfterCatch = this.getState(sessionId);
            if (stateAfterCatch.recovery !== recovery) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (
              opts?.auto &&
              (!stateAfterCatch.autoResumePending ||
                stateAfterCatch.autoResumeAttemptToken !== attemptToken)
            ) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
            if (usageWaitSuperseded()) {
              return { projection: this.getProjection(sessionId), outcome: 'superseded' };
            }
          }
        }
        const clientId = crypto.randomUUID();
        continueItem = acceptTaskActionRecoveryCopy(recovery.item, {
          ...recovery.item,
          clientId,
          text: continueText,
          originalSyntheticTrigger: 'continue',
          persistedContent: continueText,
          autoResume: automatic ? true : undefined,
          recoveryCheckpoint,
          // 人工 Retry 是新的真人介入周期，不能继承上一轮隐藏自动消息的标记；自动路径
          // 则把展示信息随消息落库，成为「已重新连接」活动行的 param 位与展开详情。
          autoResumeInfo: automatic ? (automaticResumeInfo ?? undefined) : undefined,
          // Ordinary retries keep files in their native history. Hidden group inputs
          // may be absent after handoff, so retain their files with the request.
          files: groupRecovery ? recovery.item.files : undefined,
          mentions: undefined,
          // retry-supersede 只属于零产出克隆重发。续跑分支的原消息是真实历史,
          // 不取代;展开继承的旧值若留着,落库后会把本轮"有产出失败"的 error 行
          // 一并误藏(窗口从更早的行一直铺到本条)。
          retrySourceClientId: recovery.item.retrySourceClientId ?? recovery.item.supersedesUserClientId ?? recovery.item.clientId,
          supersedesUserClientId: undefined,
          // A reconnect continuation, including a manual one, resumes the
          // original task under the same Plan and permission options.
          createOpts: automatic || reconnectNote !== undefined
            ? { ...recovery.item.createOpts }
            : { ...recovery.item.createOpts, planMode: false },
          chatMessage: {
            clientId,
            role: 'user',
            content: continueText,
            createdAt: new Date().toISOString(),
          },
        });
      }
    }
    // Verified group quota and safe report preparation failures happen before
    // dispatch. Retry the existing input/receipt, never clone an uncertain send.
    const reportPreparation = opts?.auto && previousAutoResumeInfo?.reason === 'orca-report-preparation'
      && state.pendingQueue[0]?.orcaReportDelivery && !state.pendingQueue[0].orcaReportDelivery.recoveryBlocked;
    const startupAdmission = opts?.auto && isStartupTakeoverReason(previousAutoResumeInfo?.reason);
    const waitingQueueHead = (usageWait || networkWait || reportPreparation || startupAdmission) && recovery.kind === 'queue-head'
      && state.pendingQueue[0]?.clientId === recovery.clientId;
    if (automatic && !waitingQueueHead && (recovery.kind !== 'active-turn' || (!continueItem && !progressKnown))) {
      log.debug('auto retry skipped — progress state is not safe to resend', {
        sessionId,
        recoveryKind: recovery.kind,
        progressKnown,
      });
      return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
    }
    const previousError = state.error;
    const previousErrorReason = state.errorReason;
    const previousErrorPersistBinding = state.errorPersistBinding;
    const previousToolLoop = state.toolLoop;
    const previousOutputLimit = state.outputLimit;
    const previousStickyError = state.stickyError;
    const quotaOrigin = (usageWait || networkWait) ? this.scheduledQuotaOrigin(sessionId) : undefined;
    let retryItem = recovery.kind === 'active-turn' ? recovery.item : null;
    if (retryItem && groupRecovery) retryItem = { ...retryItem, text: groupRecoveryText };
    const stripUnsupportedImages = !continueItem && retryItem !== null &&
      // Claude's Messages error explains how the user can recover with their attachment intact.
      isUnsupportedResponsesImageErrorPayload(state.error ?? state.stickyError, { includeAnthropicFeature: false });
    if (stripUnsupportedImages && retryItem) {
      retryItem = stripQueuedMessageImages(retryItem);
      if (!hasRetryableQueuedContent(retryItem)) {
        // An image-only turn has no truthful fallback. Keep the error/recovery intact so a later
        // text message or model switch can take over instead of inventing replacement text.
        log.debug('image-only retry skipped for unsupported Chat bridge input', { sessionId });
        return { projection: this.getProjection(sessionId), outcome: 'no-progress' };
      }
    }
    if (opts?.beforeMutation) {
      await opts.beforeMutation();
      if (this.getState(sessionId).recovery !== recovery)
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
    }
    if (networkWait?.scheduledContinuation) {
      const continuation = networkWait.scheduledContinuation;
      if (!waitingQueueHead || state.pendingQueue[0]?.clientId !== continuation.clientId || usageWaitSuperseded()) {
        return { projection: this.getProjection(sessionId), outcome: 'superseded' };
      }
      state.pendingQueue[0] = continuation;
    }
    if (automatic && (usageWait || networkWait) && recovery.kind === 'queue-head') {
      const schedulerHead = state.pendingQueue[0];
      const schedulerOrigin = schedulerHead?.origin ?? this.quotaScheduleOrigins.get(schedulerHead);
      if (
        schedulerHead?.clientId === recovery.clientId &&
        schedulerOrigin?.kind === 'scheduler' &&
        schedulerOrigin.runId
      ) {
        this.deps.onSchedulerQueueHeadRetryClaim?.(
          sessionId,
          schedulerHead.clientId,
          schedulerOrigin.runId,
        );
      }
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    // 接管态在补发这一刻结束:聊天流里的「重新连接中」活动行交棒给落库的
    // autoResume 行(渲染成「已重新连接」活动行,详情同样可展开)。
    state.autoResumePending = null;
    if (!opts?.auto) {
      this.cancelRemoteStartupLease(state);
      state.autoResumeAttemptToken = null;
      if (recovery.kind === 'active-turn') state.workerRecoveryAbandonment += 1;
    }
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.recovery = null;
    const recoveryClientId = recovery.kind === 'active-turn' ? recovery.item.clientId : recovery.clientId;
    const ownerConfirmedManualRetry = !automatic
      && opts?.ownerConfirmed === true
      && typeof opts?.confirmedRecoveryClientId === 'string'
      && opts.confirmedRecoveryClientId.length > 0
      && opts.confirmedRecoveryClientId === recoveryClientId
      && !getDeviceLinkInvokeContext()?.sharedTask;
    if (recovery.kind === 'queue-head' && state.pendingQueue[0]?.clientId === recovery.clientId) {
      const head = state.pendingQueue[0];
      if (expectedHead !== undefined && opts?.expectedSwitchRevision !== undefined) {
        this.retrySwitchRevisions.set(head, opts.expectedSwitchRevision);
      } else {
        this.retrySwitchRevisions.delete(head);
      }
      if (ownerConfirmedManualRetry && !head.sharedTaskAuthor) {
        this.ownerManualCompanionFailoverItems.add(head);
      } else if (usageWait?.recoveryOwner !== 'provider-group') {
        this.ownerManualCompanionFailoverItems.delete(head);
      }
    }
    if (waitingQueueHead && automaticResumeInfo) {
      // Keep the original user input/receipt and user-turn accounting. Only the
      // recovery activity metadata travels with its first durable user row.
      state.pendingQueue[0].autoResumeInfo = automaticResumeInfo;
      if (quotaOrigin) {
        this.quotaScheduleOrigins.set(state.pendingQueue[0], quotaOrigin);
        this.scheduledQuotaRetryItems.add(state.pendingQueue[0]);
      }
      if ((usageWait || networkWait) && state.queuePausedByRestore) this.restorePauseBypassItems.add(state.pendingQueue[0]);
    }
    if (recovery.kind === 'active-turn') {
      let item = continueItem;
      let replayFollowers: AgentInputQueuedMessage[] = [];
      if (!item) {
        const clientId = crypto.randomUUID();
        item = acceptTaskActionRecoveryCopy(recovery.item, {
          ...(retryItem ?? recovery.item),
          clientId,
          autoResume: automatic ? true : undefined,
          autoResumeInfo: automatic ? (automaticResumeInfo ?? undefined) : undefined,
          // 自动 clone 自身会被 renderer 隐藏，不能再软删原始可见 user 行；人工 Retry
          // 才用可见克隆取代旧行。显式覆盖也避免继承上一轮的隐藏标记。
          retrySourceClientId: recovery.item.retrySourceClientId ?? recovery.item.supersedesUserClientId ?? recovery.item.clientId,
          supersedesUserClientId: automatic ? undefined : recovery.item.clientId,
          chatMessage: {
            ...(retryItem ?? recovery.item).chatMessage,
            clientId,
            createdAt: new Date().toISOString(),
          },
        });
        // A failed batch replays every stored member, in order and in one turn, with the same
        // supersede rule as its head; a CONTINUE above already resumes the whole batch.
        const batch = this.persistedBatchFollowers.get(recovery.item);
        replayFollowers = (batch?.followers ?? []).flatMap((member) => {
          const source = stripUnsupportedImages ? stripQueuedMessageImages(member) : member;
          if (stripUnsupportedImages && !hasRetryableQueuedContent(source)) return [];
          const followerClientId = crypto.randomUUID();
          return [acceptTaskActionRecoveryCopy(member, {
            ...source,
            clientId: followerClientId,
            autoResume: automatic ? true : undefined,
            autoResumeInfo: automatic ? (automaticResumeInfo ?? undefined) : undefined,
            retrySourceClientId: member.retrySourceClientId ?? member.supersedesUserClientId ?? member.clientId,
            supersedesUserClientId: automatic ? undefined : member.clientId,
            chatMessage: { ...source.chatMessage, clientId: followerClientId, createdAt: new Date().toISOString() },
          })];
        });
        if (batch && replayFollowers.length) {
          this.replayBatches.set(item, { source: batch.source, followers: replayFollowers });
        }
      }
      // Owner manual retry (and provider-group continuations derived from it)
      // may trigger companion group failover while preserving original origin
      // and authority boundaries.
      if (!item.sharedTaskAuthor && (
        ownerConfirmedManualRetry
        || (usageWait?.recoveryOwner === 'provider-group'
          && this.hasOwnerManualCompanionFailover(recovery.item))
      )) {
        this.ownerManualCompanionFailoverItems.add(item);
      }
      // This copy comes from the main process's saved active turn (or restored
      // active-turn receipt). Queue-head failures have never crossed that boundary.
      // A retry continues a turn that already started. Do not persist its original start deadline.
      for (const replayItem of [item, ...replayFollowers]) {
        delete replayItem.expiresAtMs;
        this.acceptedHistoryReplays.add(replayItem);
      }
      if (continueItem && reconnectNote) this.reconnectRecoveryNotes.set(item, reconnectNote);
      inheritTelegramQuestionRetry(recovery.item, item);
      inheritHostWakeRetry(recovery.item, item);
      if ((opts?.auto && attemptToken !== null) || usageWait || networkWait) {
        this.pendingAutoResumeRecoveries.set(item.clientId, {
          sessionId,
          stateRef: state,
          recoveryOwner: usageWait?.recoveryOwner ?? (networkWait ? 'network-recovery' : 'interrupted'),
          ...(opts?.beforeRecoveryDispatch ? { beforeDispatch: opts.beforeRecoveryDispatch } : {}),
          recovery,
          error: previousError,
          errorReason: previousErrorReason,
          errorPersistBinding: previousErrorPersistBinding,
          toolLoop: previousToolLoop,
          outputLimit: previousOutputLimit,
          stickyError: previousStickyError,
          autoResumeInfo: previousAutoResumeInfo,
          attemptToken,
        });
      }
      if (quotaOrigin) this.quotaScheduleOrigins.set(item, quotaOrigin);
      // Manual retry is a user takeover. The old scheduler waiter settles as
      // failed; its FireContext must not be inherited by the user's new turn.
      if (!automatic && isSchedulerManagedInput(item)) item.origin = undefined;
      // Each replay copy is its own delivery of the same control retry: a revoked retry sends none of them.
      if (opts?.beforeDelivery) for (const replayItem of [item, ...replayFollowers]) bindTaskActionInput(sessionId, replayItem, opts.beforeDelivery);
      if ((usageWait || networkWait) && state.queuePausedByRestore) this.restorePauseBypassItems.add(item);
      state.pendingQueue.unshift(item, ...replayFollowers);
      for (const queued of [item, ...replayFollowers].reverse()) this.prependPendingCompactWaitClientId(state, queued.clientId);
      // 「用户显式重试」信号 —— **只在 active-turn recovery 上发**。这一支重试的是
      // 那个真正跑起来又失败的 turn, 所以它可能正是渠道那条消息线的延续: 有产出走
      // 续跑指令、零产出走克隆重发, 但对回流而言意图相同。
      // queue-head recovery 刻意不发: 那条消息在**派发前**就失败了(它自己从未成为
      // 一个 turn), 与之前失败的 hook turn 无关。同一会话若还留着上一次渠道失败的
      // 待续跑记账, 在那上面发信号会让一条无关的排队桌面消息认领并改写那条旧消息。
      //
      // 带上这条重试消息的 clientId: 消费方(hook-control)用它做**权威归属** ——
      // 只有 clientId 对得上的那次 dispatch 才是目标续跑轮, 不再靠"首个事件"猜。
      this.deps.onUiRetry?.(
        sessionId,
        item.clientId,
        automatic ? 'auto' : 'manual',
        attemptToken ?? undefined,
      );
    }
    if (!automatic) this.noteUserAction(sessionId);
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'retry');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'retry');
    return { projection: this.getProjection(sessionId), outcome: 'resumed' };
  }

  /** Capture the failed input only while this exact terminal still owns the error being released. */
  skippedOversizedInputClientId(sessionId: string, claim: ClaimedOversizedInput): string | undefined {
    const state = this.states.get(sessionId);
    const recovery = state?.recovery;
    if (!state?.error || state.queuePaused || state.queuePausedByRestore || recovery?.kind !== 'active-turn' ||
      recovery.item.clientId !== claim.inputClientId || recovery.item.autoResume ||
      recovery.item.originalSyntheticTrigger) return;
    const owner = this.terminalRecoveryOwners.get(recovery);
    if (owner?.instanceId !== claim.instanceId || owner.generation !== claim.generation) return;
    if (state.pendingQueue.some(item => item.clientId !== claim.inputClientId && !item.autoResume &&
      !item.originalSyntheticTrigger && !isAutomaticOriginItem(item) && !item.botTaskCoordination && !item.sourcePlugin)) {
      return claim.inputClientId;
    }
  }

  clearError(sessionId: string): AgentInputProjection {
    const state = this.getState(sessionId);
    // Dismiss only the visible error. A steer write failure can be waiting
    // behind a replacement turn's error.
    if (state.error === null && state.detachedSteerPersistenceError !== null &&
        this.toProjection(sessionId, state).error === state.detachedSteerPersistenceError.message) {
      state.detachedSteerPersistenceError = null;
    }
    const head = state.pendingQueue[0];
    if (head) {
      this.queuedRemoteCompatRefusals.delete(head);
    }
    this.revokeOwnerManualCompanionFailover(state);
    if (state.autoResumePending) this.deps.onUserEnqueue?.(sessionId);
    this.cancelRemoteStartupLease(state, { clearProjection: true });
    this.cancelPreparedAutoResume(sessionId, state);
    const shouldDrainTail = state.recovery?.kind === 'active-turn';
    if (shouldDrainTail) state.workerRecoveryAbandonment += 1;
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    // 用户显式收下了这条错误 → 自愈提示也该撤掉(退避到点后的复核会发现 recovery
    // 已清并回滚额度)。
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    if (state.recovery?.kind !== 'queue-head') {
      state.recovery = null;
    }
    this.emit(sessionId);
    if (shouldDrainTail) this.scheduleDrain(sessionId, 'clear-active-turn-error');
    return this.getProjection(sessionId);
  }

  remove(sessionId: string, clientId: string): AgentInputProjection {
    return this.removeQueuedInput(sessionId, clientId);
  }

  private isPendingSessionInputExpired(item: AgentInputQueuedMessage): boolean {
    return item.expiresAtMs !== undefined && item.origin?.kind === 'session'
      && (this.deps.now?.() ?? Date.now()) >= item.expiresAtMs;
  }

  private expirePendingSessionInput(sessionId: string, item: AgentInputQueuedMessage): boolean {
    if (!this.isPendingSessionInputExpired(item)) return false;
    this.removeQueuedInput(sessionId, item.clientId, false, true);
    return true;
  }

  private retireFailedQueueHead(sessionId: string, state: SessionInputState, clientId: string): void {
    const failed = state.pendingQueue.find(item => item.clientId === clientId);
    if (failed) {
      this.ownerManualCompanionFailoverItems.delete(failed);
      state.pendingQueue = state.pendingQueue.filter(item => item.clientId !== clientId);
      this.removePendingCompactWaitClientId(state, clientId);
      state.queueEditLocks = state.queueEditLocks.filter(id => id !== clientId);
      if (canKeepUnsentInput(failed)) {
        this.keepUnsentInput(sessionId, state, { generation: crypto.randomUUID(), item: failed });
      } else {
        this.deps.onDiscardedQueuedMessage?.(sessionId, failed);
        this.discardReplayFollowers(sessionId, failed);
      }
    }
    this.clearErrorUnlessQueueHeadBlocked(state, clientId);
  }

  private keepUnsentInput(sessionId: string, state: SessionInputState, entry: UnsentInput<AgentInputQueuedMessage>): void {
    state.unsentInputs.set(entry.item.clientId, entry);
    if (state.unsentInputs.size <= MAX_UNSENT_INPUTS) return;
    const oldest = state.unsentInputs.values().next().value;
    if (oldest) this.discardUnsentInput(sessionId, state, oldest.item);
  }

  private discardUnsentInput(sessionId: string, state: SessionInputState, item: AgentInputQueuedMessage): void {
    state.unsentInputs.delete(item.clientId);
    this.rememberQueueWithdrawal(state, item.clientId);
    this.deps.onDiscardedQueuedMessage?.(sessionId, item, { sealDelivery: true });
  }

  private rememberQueueWithdrawal(state: SessionInputState, clientId: string): void {
    state.withdrawnQueueClientIds.push(clientId);
    if (state.withdrawnQueueClientIds.length > AgentInputCoordinator.RECENT_ENQUEUED_CLIENT_IDS_LIMIT) {
      state.withdrawnQueueClientIds.shift();
    }
  }

  /** Generation consumption, deletion and retry share this synchronous queue
   * boundary. Keep dispatch behind the snapshot write for an explicit retry. */
  async mutateUnsentInput(sessionId: string, mutation: UnsentInputMutation): Promise<AgentInputProjection & { inputDeliveryCancelled?: boolean }> {
    const state = this.getState(sessionId);
    const entry = state.unsentInputs.get(mutation.clientId);
    if (!entry || entry.generation !== mutation.generation) {
      await this.deps.awaitQueuePersistence?.(sessionId);
      return { ...this.getProjection(sessionId), ...(mutation.action === 'delete' ? { inputDeliveryCancelled: false } : {}) };
    }
    const { item } = entry;
    if (mutation.action === 'delete') {
      this.discardUnsentInput(sessionId, state, item);
      this.emit(sessionId);
      await this.deps.awaitQueuePersistence?.(sessionId);
      return { ...this.getProjection(sessionId), inputDeliveryCancelled: true };
    }

    const lock = `unsent-retry:${entry.generation}`;
    // The lock is installed before publishing the runnable queue. Only the
    // caller that claimed the entry can reach this block.
    state.queueInteractionLocks = toggleList(state.queueInteractionLocks, lock, true);
    this.cancelPreparedAutoResume(sessionId, state);
    state.unsentInputs.delete(item.clientId);
    this.clearTurnRecoveryForNewInput(state, !getDeviceLinkInvokeContext()?.sharedTask);
    const recovery = state.recovery;
    if (recovery?.kind === 'queue-head' && !this.accountWaits.has(recovery)) {
      this.retireFailedQueueHead(sessionId, state, recovery.clientId);
    }
    if (state.queuedRoute) rebaseQueuedItemRoute(item, state.queuedRoute);
    this.queuedRemoteCompatRefusals.delete(item);
    state.pendingQueue.push(item);
    this.rememberEnqueuedClientId(state, item.clientId);
    if (state.queuePausedByRestore) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    this.noteUserAction(sessionId);
    this.emit(sessionId);
    try {
      await this.deps.awaitQueuePersistence?.(sessionId);
    } catch (error) {
      // Do not run a retry the caller could not durably commit. Stop, clear or
      // a concurrent queue edit may already have taken the item back.
      if (this.states.get(sessionId) === state && state.pendingQueue.includes(item)) {
        state.pendingQueue = state.pendingQueue.filter(queued => queued !== item);
        this.keepUnsentInput(sessionId, state, entry);
        this.emit(sessionId);
      }
      throw error;
    } finally {
      if (this.states.get(sessionId) === state) this.setInteractionLock(sessionId, lock, false);
    }
    return this.getProjection(sessionId);
  }

  /** A receipt can settle asynchronously while the user edits or retries the same clientId. */
  discardRejectedInput(sessionId: string, item: AgentInputQueuedMessage): boolean {
    const state = this.states.get(sessionId);
    if (!state?.pendingQueue.includes(item) || state.steeringQueueClientIds.includes(item.clientId)) return false;
    this.removeQueuedInput(sessionId, item.clientId, true);
    return true;
  }

  /** Failed admission releases callbacks without publishing a user withdrawal. */
  private removeQueuedInput(sessionId: string, clientId: string, admissionFailed = false, expired = false): AgentInputProjection {
    const state = this.getState(sessionId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.withdraw', state.pendingQueue.find((item) => item.clientId === clientId));
    if (state.steeringQueueClientIds.includes(clientId)) return this.getProjection(sessionId);
    const before = state.pendingQueue.length;
    const removedIndex = state.pendingQueue.findIndex((q) => q.clientId === clientId);
    const removed = removedIndex >= 0 ? state.pendingQueue[removedIndex] : undefined;
    state.pendingQueue = state.pendingQueue.filter((q) => q.clientId !== clientId);
    // 停点被删掉时把停点交给原位置之后的第一条**可见**消息:删除不等于恢复自动发送。
    // 跳过不可见的异步回答 —— 它没有队列菜单入口,停点落到它身上用户就再也解不开了。
    // 后面没有可见消息时停点自然消失:队列里只剩系统回答,没有可暂停的对象。
    if (removed?.held === true) {
      const nextIndex = this.nextHoldableQueueIndex(state, removedIndex);
      const next = nextIndex >= 0 ? state.pendingQueue[nextIndex] : undefined;
      // 继承停点只改闸门标志:原地置位,对象身份与凭证(自动回报的交付资格、
      // 恢复标记)全部保留——走编辑通道会把回报降级成「重启需人工」。
      if (next) next.held = true;
    }
    if (removed) {
      if (admissionFailed) this.deps.onDiscardedQueuedMessage?.(sessionId, removed, { admissionFailed: true });
      else if (expired) this.deps.onDiscardedQueuedMessage?.(sessionId, removed, { expired: true });
      else this.deps.onDiscardedQueuedMessage?.(sessionId, removed);
    }
    // 显式移除的消息从未派发:该 clientId 允许被合法地重新入队(重排/再发都是
    // 既有产品流),必须从弱网重发幂等窗口里遗忘,否则再入队会被误吞。
    if (removed) {
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter((id) => id !== clientId);
      if (!admissionFailed) this.rememberQueueWithdrawal(state, clientId);
    }
    if (removed) this.removePendingCompactWaitClientId(state, removed.clientId);
    state.queueEditLocks = state.queueEditLocks.filter((id) => id !== clientId);
    const hadStartupTakeover = isStartupTakeoverReason(state.autoResumePending?.reason);
    if (
      state.remoteStartupLease &&
      (state.remoteStartupLease.clientId === clientId || state.pendingQueue[0]?.clientId !== state.remoteStartupLease.clientId)
    ) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
    if (state.recovery?.kind === 'queue-head' && state.recovery.clientId === clientId) {
      if (hadStartupTakeover || isStartupTakeoverReason(state.autoResumePending?.reason)) {
        this.deps.onUserEnqueue?.(sessionId);
        state.autoResumePending = null;
        state.autoResumeAttemptToken = null;
      }
      state.error = null;
      clearErrorProjectionSignals(state);
      state.recovery = null;
    }
    if (state.pendingQueue.length === 0) state.queuePaused = false;
    // 等待中的那条消息被用户删掉(不论其当前位置)→ 取消本轮凭证切换等待(等待态
    // 的"取消"入口);队列清空同理。其余删除不影响等待:等待态按 clientId 绑定消息,
    // 不绑定"队首"位置。后续 drain 会为新队首重新判定 —— 仍撞 busy 就重建等待。
    if (
      state.pendingQueue.length === 0 ||
      (state.credentialSwitchWait && removed?.clientId === state.credentialSwitchWait.clientId)
    ) {
      this.clearCredentialSwitchWait(state);
    }
    this.emit(sessionId);
    if (state.pendingQueue.length !== before) this.scheduleDrain(sessionId, 'remove');
    return this.getProjection(sessionId);
  }

  updateText(
    sessionId: string,
    clientId: string,
    newText: string,
    sessionRefs?: AgentInputQueuedMessage['sessionRefs'],
    trustedSessionReferenceContexts?: AgentInputSessionReferenceContext[],
    requireTrustedSnapshot = false,
    finalizeUpdatedMessage?: (updated: AgentInputQueuedMessage) => AgentInputQueuedMessage,
    sessionRefDevices?: AgentInputQueuedMessage['sessionRefDevices'],
  ): AgentInputProjection {
    const trimmed = newText.trim();
    if (!trimmed) return this.getProjection(sessionId);
    const state = this.getState(sessionId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.edit', state.pendingQueue.find((item) => item.clientId === clientId));
    if (state.steeringQueueClientIds.includes(clientId)) return this.getProjection(sessionId);
    state.pendingQueue = state.pendingQueue.map((entry) => {
      if (entry.clientId !== clientId) return entry;
      // Device-link callers from before the structured refs argument may omit
      // sessionRefs. When a trusted snapshot is required, treating undefined
      // as "no refs" is fail-closed; otherwise updateQueuedMessageText would
      // re-parse remote text and resolve links in the target device's DB.
      const refsForUpdate = requireTrustedSnapshot && sessionRefs === undefined ? [] : sessionRefs;
      const updated = updateQueuedMessageText(entry, newText, refsForUpdate, sessionRefDevices);
      if (requireTrustedSnapshot && updated.sessionRefs && updated.sessionRefs.length > 0) {
        updated.sessionReferencesRequireTrustedSnapshot = true;
        if (trustedSessionReferenceContexts) {
          updated.trustedSessionReferenceContexts = trustedSessionReferenceContexts;
        }
      } else if (requireTrustedSnapshot) {
        delete updated.sessionReferencesRequireTrustedSnapshot;
        delete updated.trustedSessionReferenceContexts;
      }
      return this.preserveRestoredQueueProvenance(entry, finalizeUpdatedMessage && newText !== entry.text
        ? finalizeUpdatedMessage(updated)
        : updated);
    });
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  /**
   * Update queued messages' workingDir after asynchronous worktree provisioning binds
   * a freshly created worktree onto the session. Keeps queue snapshots & UI projections
   * aligned alongside DB `preferDbWorkingDir` reconciliation at lazy-create drain time.
   */
  updateQueuedWorkingDir(sessionId: string, workingDir: string): void {
    const state = this.states.get(sessionId);
    if (!state || state.pendingQueue.length === 0) return;
    let changed = false;
    state.pendingQueue = state.pendingQueue.map((entry) => {
      if (entry.workingDir === workingDir && entry.createOpts.workingDir === workingDir) {
        return entry;
      }
      changed = true;
      return this.preserveRestoredQueueProvenance(entry, {
        ...entry,
        workingDir,
        createOpts: {
          ...entry.createOpts,
          workingDir,
        },
      });
    });
    if (changed) {
      this.emit(sessionId);
    }
  }

  /**
   * 整条内容替换(文本 + 附件 + mentions),排队消息「复用 composer 编辑」的保存入口。
   * 与 updateText 同一套守卫:steering 中的条目不可改;内容合并规则(clientId/createdAt/
   * origin/createOpts 锚定原条目)收敛在 updateQueuedMessageContent。空内容(无文本且无
   * 附件)拒绝——与 enqueue 的最低要求一致,防止编辑出一条发不出去的空消息。
   */
  updateContent(
    sessionId: string,
    clientId: string,
    next: AgentInputQueuedMessage,
  ): AgentInputProjection {
    return this.updateContentWithResult(sessionId, clientId, next).projection;
  }

  /**
   * Content replacement variant that exposes whether a pending row was
   * actually replaced.  The IPC attachment lifecycle needs this distinction:
   * an update can legitimately become a no-op when the row was dispatched,
   * removed, or rejected by a concurrent steer, and newly materialised local
   * media must then be cleaned instead of being treated as durable.
   */
  updateContentWithResult(
    sessionId: string,
    clientId: string,
    next: AgentInputQueuedMessage,
    finalizeUpdatedMessage?: (updated: AgentInputQueuedMessage) => AgentInputQueuedMessage,
  ): { projection: AgentInputProjection; updated: boolean } {
    if (!next.text.trim() && !(next.files && next.files.length > 0)) {
      return { projection: this.getProjection(sessionId), updated: false };
    }
    const state = this.getState(sessionId);
    if (state.steeringQueueClientIds.includes(clientId)) {
      return { projection: this.getProjection(sessionId), updated: false };
    }
    const index = state.pendingQueue.findIndex((entry) => entry.clientId === clientId);
    if (index < 0) return { projection: this.getProjection(sessionId), updated: false };
    const current = state.pendingQueue[index];
    const updated = updateQueuedMessageContent(current, next);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.edit', current);
    const authorizationContentChanged = updated.text !== current.text
      || updated.persistedContent !== current.persistedContent
      || updated.files !== current.files
      || updated.mentions !== current.mentions
      || updated.sessionRefs !== current.sessionRefs
      || updated.agentReferences !== current.agentReferences;
    const nextQueue = [...state.pendingQueue];
    nextQueue[index] = this.preserveRestoredQueueProvenance(current, finalizeUpdatedMessage && authorizationContentChanged
      ? finalizeUpdatedMessage(updated)
      : updated);
    state.pendingQueue = nextQueue;
    this.emit(sessionId);
    return { projection: this.getProjection(sessionId), updated: true };
  }

  private preserveRestoredQueueProvenance(current: AgentInputQueuedMessage, replacement: AgentInputQueuedMessage): AgentInputQueuedMessage {
    const requiresPersistence = requiresOrcaReportPersistence(current);
    // An edited/merged row is no longer the original automatic report. Its
    // normal queue delivery remains available, but restart must await the user.
    delete replacement.orcaReportDelivery;
    if (requiresPersistence) replacement.orcaReportDeliveryFence = true;
    else delete replacement.orcaReportDeliveryFence;
    if (current.durableDelivery) replacement.durableDelivery = current.durableDelivery;
    if (current.queueSteerDeferredSelection) replacement.queueSteerDeferredSelection = current.queueSteerDeferredSelection;
    const deliveryIds = [...new Set([...(current.mergedDeliveryClientIds ?? []), ...(replacement.mergedDeliveryClientIds ?? [])])];
    if (deliveryIds.length) replacement.mergedDeliveryClientIds = deliveryIds;
    if (current.clientId === replacement.clientId) {
      const batchPhase = this.orcaBatchDispatch.get(current);
      if (batchPhase) {
        this.orcaBatchDispatch.set(replacement, batchPhase);
        replacement.hostAcceptedAtMs = current.hostAcceptedAtMs;
        if (this.restoredUnconfirmedBatch.has(current)) this.restoredUnconfirmedBatch.add(replacement);
      }
      const routeWait = this.botRouteIdleWaits.get(current);
      if (routeWait) this.botRouteIdleWaits.set(replacement, routeWait);
      const refreshWait = this.botCapabilityRefreshWaits.get(current);
      if (refreshWait) this.botCapabilityRefreshWaits.set(replacement, refreshWait);
      if (this.restoredQueueItems.has(current)) this.restoredQueueItems.add(replacement);
      if (this.manualUiInputs.has(current) && isManualUiOrigin(replacement.origin) && !syntheticTriggerKind(replacement.text)) {
        this.manualUiInputs.add(replacement);
      }
      if (this.freshManualInputs.has(current) && !syntheticTriggerKind(replacement.text)) {
        this.freshManualInputs.add(replacement);
      }
      if (this.ownerManualCompanionFailoverItems.has(current) && !replacement.sharedTaskAuthor) {
        this.ownerManualCompanionFailoverItems.add(replacement);
      }
      // Editing content cannot erase or forge the host's stable retry lineage.
      replacement.retrySourceClientId = current.retrySourceClientId;
    }
    return replacement;
  }

  /**
   * 整条排队消息原位替换(main 侧受信调用方专用；Orca lead 与会话控制面共用)。
   * 与 updateText / updateContent 的差别:替换体由调用方
   * 全量构造 —— orca 条目的 text / persistedContent / origin.displayText 之间存在
   * 派发格式耦合(formatAgentMessage / formatOrcaCommunicationMessage),必须由
   * dispatcher 侧按原格式重建,coordinator 不理解也不该理解该格式。
   * 守卫与既有编辑一致:steering 中的条目不可改;clientId 必须锚定原条目
   * (身份不变,防止入队去重窗口与崩溃快照错位)。返回是否完成替换 ——
   * false = 条目已不在 pendingQueue(已派发 / 已移除)、正在 steering 或身份不符。
   */
  replaceQueuedMessage(
    sessionId: string,
    clientId: string,
    next: AgentInputQueuedMessage,
  ): boolean {
    if (next.clientId !== clientId || next.chatMessage.clientId !== clientId) return false;
    const state = this.getState(sessionId);
    if (state.steeringQueueClientIds.includes(clientId)) return false;
    const index = state.pendingQueue.findIndex((q) => q.clientId === clientId);
    if (index < 0) return false;
    const current = state.pendingQueue[index];
    if (!current) return false;
    // The receipt is stamped by this host at first acceptance and is not part
    // of public projections. Never let an edit erase or forge the clear/restart
    // recovery boundary even if a future caller accidentally rebuilds from a
    // projected row again.
    const replacement = { ...stripHostOwnedQueueMarkers(next) };
    if (current.hostAcceptedAtMs === undefined) delete replacement.hostAcceptedAtMs;
    else replacement.hostAcceptedAtMs = current.hostAcceptedAtMs;
    // 停点是宿主状态:外部载荷带不进来,而编辑一条已经挂起的消息必须保留停点。
    if (current.held === true) replacement.held = true;
    const nextQueue = [...state.pendingQueue];
    nextQueue[index] = this.preserveRestoredQueueProvenance(current, replacement);
    state.pendingQueue = nextQueue;
    this.emit(sessionId);
    return true;
  }

  /**
   * Atomically replace a consecutive set of pending rows with one survivor.
   * The survivor keeps the first row's identity and queue position; removed
   * rows are discarded through the normal callback settlement path. The
   * caller-supplied builder also performs domain authorization inside this
   * synchronous critical section. A null result means the live queue changed
   * or authorization no longer holds, and leaves every field untouched.
   */
  mergeQueuedMessagesAtomically(
    sessionId: string,
    clientIds: readonly string[],
    buildReplacement: (
      targets: readonly AgentInputQueuedMessage[],
    ) => AgentInputQueuedMessage | null,
  ): { merged: boolean; projection: AgentInputProjection } {
    const state = this.getState(sessionId);
    if (clientIds.length < 2 || new Set(clientIds).size !== clientIds.length) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    if (clientIds.some((id) => state.steeringQueueClientIds.includes(id))) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const firstIndex = state.pendingQueue.findIndex((item) => item.clientId === clientIds[0]);
    if (firstIndex < 0) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const targets = clientIds.map((id, offset) => state.pendingQueue[firstIndex + offset]) as Array<
      AgentInputQueuedMessage | undefined
    >;
    if (targets.some((item, offset) => item?.clientId !== clientIds[offset])) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const presentTargets = targets as AgentInputQueuedMessage[];
    // 停点是用户的手。合并会删掉这条并重建结果,后面的消息就被动恢复了自动发送;
    // 拒绝放在协调器这唯一入口,Lead 合并与 Worker 回报合并走同一保护。
    if (presentTargets.some(item => item.held === true)) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const replacement = buildReplacement(presentTargets);
    const survivor = presentTargets[0];
    if (
      !replacement ||
      !survivor ||
      replacement.clientId !== survivor.clientId ||
      replacement.chatMessage.clientId !== survivor.clientId
    ) {
      return { merged: false, projection: this.getProjection(sessionId) };
    }
    const reconnectTarget = this.localSessionReconnectTargets.get(survivor);
    if (reconnectTarget && presentTargets.every(item => this.localSessionReconnectTargets.get(item) === reconnectTarget)) {
      this.localSessionReconnectTargets.set(replacement, reconnectTarget);
    } else {
      this.localSessionReconnectTargets.delete(replacement);
    }

    if (survivor.hostAcceptedAtMs === undefined) delete replacement.hostAcceptedAtMs;
    else replacement.hostAcceptedAtMs = survivor.hostAcceptedAtMs;

    const removed = presentTargets.slice(1);
    const mergedDeliveryIds = [...new Set(presentTargets.flatMap(item => [
      ...(item.mergedDeliveryClientIds ?? []),
      ...(item !== survivor && item.durableDelivery ? [item.clientId] : []),
    ]))];
    if (mergedDeliveryIds.length) replacement.mergedDeliveryClientIds = [...new Set([
      ...(replacement.mergedDeliveryClientIds ?? []), ...mergedDeliveryIds,
    ])].filter(id => id !== replacement.clientId);
    if (mergedDeliveryIds.length) replacement.durableDelivery = true;
    state.pendingQueue = [
      ...state.pendingQueue.slice(0, firstIndex),
      this.preserveRestoredQueueProvenance(survivor, replacement),
      ...state.pendingQueue.slice(firstIndex + presentTargets.length),
    ];
    const removedIds = new Set(removed.map((item) => item.clientId));
    state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
      (id) => !removedIds.has(id),
    );
    state.queueEditLocks = state.queueEditLocks.filter((id) => !removedIds.has(id));
    for (const item of removed) {
      this.removePendingCompactWaitClientId(state, item.clientId);
      if (replacement.mergedDeliveryClientIds?.length) {
        this.deps.onDiscardedQueuedMessage?.(sessionId, item, { mergedInto: replacement.clientId });
      } else this.deps.onDiscardedQueuedMessage?.(sessionId, item);
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'merge-queued-messages');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'merge-queued-messages');
    return { merged: true, projection: this.getProjection(sessionId) };
  }

  move(sessionId: string, clientId: string, targetIndex: number): AgentInputProjection {
    const state = this.getState(sessionId);
    if (state.steeringQueueClientIds.includes(clientId)) return this.getProjection(sessionId);
    const fromIndex = state.pendingQueue.findIndex((q) => q.clientId === clientId);
    if (fromIndex < 0) return this.getProjection(sessionId);
    // 停点边界在这里判,不信发起侧的投影:renderer 缓存、device-link 控制端与
    // 插件都有可能拿着旧队列算目标位置,而停点可能刚被另一处改动过。停点之前的
    // 条目一旦被挪到停点之后,原本承诺先发的消息就不再自动发送;停点之后的条目
    // 被提刍到停点之前则会提前发送。两种穿越都拒绝,停点之前的越界目标钳到停点
    // 前(与桌面 drag 入口同一口径)。停点行本身的移动就是边界移动,不受此限。
    const stopIndex = state.pendingQueue.findIndex((q) => q.held === true);
    if (stopIndex >= 0) {
      if (fromIndex < stopIndex) {
        targetIndex = Math.min(targetIndex, stopIndex);
      } else if (fromIndex > stopIndex) {
        let probe = Math.max(0, Math.min(targetIndex, state.pendingQueue.length));
        if (fromIndex < probe) probe -= 1;
        if (probe <= stopIndex) return this.getProjection(sessionId);
      }
    }
    const next = [...state.pendingQueue];
    const [entry] = next.splice(fromIndex, 1);
    if (!entry) return this.getProjection(sessionId);
    let insertIndex = Math.max(0, Math.min(targetIndex, state.pendingQueue.length));
    if (fromIndex < insertIndex) insertIndex -= 1;
    if (fromIndex === insertIndex) return this.getProjection(sessionId);
    next.splice(insertIndex, 0, entry);
    const previousHead = state.pendingQueue[0];
    state.pendingQueue = next;
    if (this.clearDisplacedAccountWait(state)) {
      this.scheduleDrain(sessionId, 'account-wait-head-moved');
    }
    if (
      state.remoteStartupLease &&
      state.pendingQueue[0]?.clientId !== state.remoteStartupLease.clientId
    ) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
      if (state.recovery?.kind === 'queue-head' && state.pendingQueue[0]?.clientId !== state.recovery.clientId) {
        state.recovery = null;
        state.error = null;
        clearErrorProjectionSignals(state);
      }
    }
    // 换队首就得重新判一次闸门:旧队首的等待/重试都绑在它身上(能力刷新等待、
    // 停点被挪走后的空闲队首),而重排本身不会触发任何 drain —— 不在这里补,
    // 新队首可能一直没人派发。停点域的等待类型不在上游的两个已知集合里,
    // 所以保持无条件触发;事件名按等待类型区分,供遥测归因。
    if (previousHead !== next[0]) {
      this.scheduleDrain(sessionId,
        this.botCapabilityRefreshWaits.has(previousHead) || this.botRouteIdleWaits.has(previousHead)
          ? 'bot-capability-refresh-head-moved'
          : 'queue-moved');
    }
    // 拖拽重排后等待中的消息不再是队首 → 等待态失效(横幅/自动重发都以队首为目标)。
    // 清掉并重新 drain:新队首仍撞 busy 会带自己的 clientId 重建等待,不撞则直接派发。
    if (
      state.credentialSwitchWait &&
      state.pendingQueue[0]?.clientId !== state.credentialSwitchWait.clientId
    ) {
      this.clearCredentialSwitchWait(state);
      this.scheduleDrain(sessionId, 'credential-switch-wait-displaced');
    }
    this.emit(sessionId);
    // 队首变化也可能切换 SESSION_RUNNING retry policy(auto 10s ↔ 普通 250ms)。
    // 重新评估当前 busy boundary，替换仍绑定旧队首的 timer。
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'queue-moved');
    return this.getProjection(sessionId);
  }

  setExpanded(sessionId: string, expanded: boolean): AgentInputProjection {
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.send');
    const state = this.getState(sessionId);
    state.queueExpanded = expanded;
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  /** True while the queue is held because an earlier steer may already have reached the model. */
  isPausedForUncertainDelivery(sessionId: string): boolean {
    const state = this.getState(sessionId);
    const clientId = state.uncertainDeliveryClientId;
    return state.queuePaused && clientId !== null && state.pendingQueue.some((item) => item.clientId === clientId);
  }

  isExecutionPaused(sessionId: string): boolean {
    return this.getState(sessionId).queueInteractionLocks.includes('execution-pause');
  }

  /** A durable owner-controlled pause survives ordinary queue Resume/Stop. */
  setExecutionPaused(sessionId: string, paused: boolean): void {
    const state = this.getState(sessionId);
    state.executionPausedByOwner = paused;
    this.syncExecutionPauseLock(sessionId, state, paused);
  }

  /**
   * A queue write is in flight: hold dispatch so a send cannot overtake the durable write.
   * The guard registers as its own holder, so a pause the owner asks for while the write
   * is pending still owns the lock when the write finishes (#14970, #15052).
   */
  setInputWritePause(sessionId: string, active: boolean): void {
    const state = this.getState(sessionId);
    state.executionPauseWriteHolders = Math.max(
      0,
      state.executionPauseWriteHolders + (active ? 1 : -1),
    );
    this.syncExecutionPauseLock(sessionId, state, active);
  }

  private syncExecutionPauseLock(
    sessionId: string,
    state: SessionInputState,
    abortWhenPausing: boolean,
  ): void {
    const held = state.executionPausedByOwner || state.executionPauseWriteHolders > 0;
    this.setInteractionLock(sessionId, 'execution-pause', held, { preserveOnStop: true });
    // Propagate the hold through async normalization/authorization in the Host
    // adapter and harness, including steers already admitted before the pause.
    if (held && abortWhenPausing) this.abortSteerTransactions(sessionId);
  }

  setInteractionLock(
    sessionId: string,
    lockId: string,
    locked: boolean,
    opts?: { preserveOnStop?: boolean },
  ): AgentInputProjection {
    const state = this.getState(sessionId);
    state.queueInteractionLocks = toggleList(state.queueInteractionLocks, lockId, locked);
    if (!locked) {
      state.interactionLocksPreservedOnStop = state.interactionLocksPreservedOnStop.filter(
        (id) => id !== lockId,
      );
    } else if (opts?.preserveOnStop) {
      state.interactionLocksPreservedOnStop = toggleList(
        state.interactionLocksPreservedOnStop,
        lockId,
        true,
      );
    }
    this.emit(sessionId);
    if (!locked) {
      this.scheduleDrain(sessionId, 'interaction-unlock');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'interaction-unlock');
    }
    return this.getProjection(sessionId);
  }

  /**
   * agent 交互被 resolve 且**不会带外启动后续 turn** 时(目前只有 plan_review
   * 的取消/系统 dismissal),由 register 的 resolvePendingInteraction 收口调用。
   * hasPendingInteraction 是 getDrainableHead 的 busy 门之一:这类 turn 间 resolve
   * 没有后续 done wake,这里是唯一能重新评估队列可 drain 性的时机,否则排队消息
   * 会卡到下一次无关用户操作。
   * 注意**不能**对批准/反馈也调用:它们的带外后续 turn(runPlanReviewFlow 的
   * handle.send)在 resolve 瞬间尚未 registered,isTurnRunning 仍为假,此时 drain
   * 会让排队消息与之相撞——过滤责任在 register 调用点(与 agent 分支保持镜像)。
   */
  onInteractionResolved(sessionId: string): void {
    const state = this.getState(sessionId);
    this.scheduleDrain(sessionId, 'interaction-resolved');
    this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'interaction-resolved');
  }

  setEditLock(sessionId: string, clientId: string, locked: boolean): AgentInputProjection {
    const state = this.getState(sessionId);
    assertSharedTaskQueueMutation(getDeviceLinkInvokeContext()?.sharedTask, sessionId, 'input.edit', state.pendingQueue.find((item) => item.clientId === clientId));
    state.queueEditLocks = toggleList(state.queueEditLocks, clientId, locked);
    this.emit(sessionId);
    if (!locked) {
      this.scheduleDrain(sessionId, 'edit-unlock');
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, 'edit-unlock');
    }
    return this.getProjection(sessionId);
  }

  clearSession(sessionId: string, clearedAt: string | number = Date.now()): AgentInputProjection {
    this.deps.noteSessionClearBoundary?.(sessionId, clearedAt);
    const prev = this.getState(sessionId);
    this.revokeOwnerManualCompanionFailover(prev);
    this.supersedePendingAutoResumeRecoveries(sessionId);
    const observedClearBoundaryMs = normalizeAgentInputClearBoundaryMs(clearedAt) ?? Date.now();
    const clearBoundaryMs =
      prev.clearBoundaryMs === null
        ? observedClearBoundaryMs
        : Math.max(prev.clearBoundaryMs, observedClearBoundaryMs);
    this.clearAbortReconcileRetry(prev);
    this.clearSessionRunningRetry(prev);
    this.clearCredentialSwitchWait(prev);
    this.cancelRemoteStartupLease(prev, { clearProjection: true });
    this.clearPendingExternalTerminalDone(prev);
    this.abortInputBoundary(sessionId);
    this.abortSteerTransactions(sessionId);
    for (const item of prev.pendingQueue) {
      this.deps.onDiscardedQueuedMessage?.(sessionId, item);
    }
    for (const { item } of prev.unsentInputs.values()) this.discardUnsentInput(sessionId, prev, item);
    this.cancelPreSendActiveTurn(sessionId, prev, false);
    // 显式清上下文:强制开启持久化闸门,让 emit 写出空快照(删行),
    // 即使此前该会话从未触发恢复(否则旧快照残留,下次打开会诈尸)。
    this.restoredQueueSessions.add(sessionId);
    this.states.set(
      sessionId,
      createInitialInputState(prev.generation + 1, clearBoundaryMs, prev.fencedStaleTerminal),
    );
    this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  /**
   * `signals` 只在 `type='error'` 时有意义：terminal error 的结构化信号（SDK error
   * tag / reason / HTTP 状态码），供 host 判断这次失败是否值得自动续跑。刻意不在
   * coordinator 里做那个判断——它是「这条错误是什么」的领域知识，属于 host 侧的
   * interruptedTurnAutoResume；coordinator 只负责回答「有没有可续跑的目标」。
   */
  isFencedStaleTerminal(
    sessionId: string,
    meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): boolean {
    return isMatchingFencedStaleTerminal(this.getState(sessionId).fencedStaleTerminal, meta);
  }

  noteSuppressedTerminalError(
    sessionId: string,
    meta: { generation?: number; reason?: string; instanceId?: string },
  ): void {
    if (typeof meta.generation !== 'number' || typeof meta.reason !== 'string' || meta.reason.length === 0) {
      return;
    }
    const instanceId =
      typeof meta.instanceId === 'string' && meta.instanceId.length > 0
        ? meta.instanceId
        : readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    if (!instanceId) return;
    const state = this.getState(sessionId);
    state.suppressedTerminalError = {
      instanceId,
      generation: meta.generation,
      reason: meta.reason,
    };
  }

  /** Restore the accepted input boundary for a provider wake-up, not a new send.
   * No history lookup or guessed owner: missing/stale context remains an external turn.
   */
  noteProviderInitiatedTurn(sessionId: string, vendorTurnGeneration: number): void {
    const state = this.getState(sessionId);
    const candidate = state.providerContinuationCandidate;
    state.providerContinuationCandidate = undefined;
    if (!candidate || state.activeTurn || state.recovery || state.error || state.queuePaused ||
        state.queueAbortPending || state.pendingQueue.length > 0 ||
        candidate.sessionIdentity !== this.deps.getTurnSessionIdentity?.(sessionId) ||
        candidate.turn.vendorTurnGeneration !== vendorTurnGeneration ||
        candidate.turn.generation !== state.generation ||
        candidate.turn.clearBoundaryMs !== state.clearBoundaryMs) return;
    state.activeTurn = candidate.turn;
  }

  /**
   * Host-owned continuation (silent-stop auto-resume) keeps the same product turn on a
   * new vendor generation. `sendHostTurnContinuation` bypasses the send transaction that
   * normally forwards `onTurnReserved` to `captureReservedVendorGeneration`, so without
   * this callback a dispatched leftover activeTurn stays bound to the pre-continuation
   * generation. The continuation's real terminal then fails the generation-ownership
   * guard in `onTurnEvent`, and `isDispatchBoundaryBusy` keeps blocking every later
   * input — the session never leaves "running" (2026-09-24 zombie activeTurn incident).
   * With no dispatched activeTurn the continuation's terminal settles through the
   * ordinary path, so this is deliberately a no-op there. A rejected continuation send
   * must be paired with `noteHostTurnContinuationFailed`.
   */
  noteHostTurnContinuation(sessionId: string, vendorTurnGeneration: number): void {
    const active = this.getState(sessionId).activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return;
    if (active.vendorTurnGeneration === vendorTurnGeneration) return;
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    log.info('host turn continuation adopted new vendor generation', {
      sessionId,
      clientId: active.item?.clientId ?? null,
      previousGeneration: active.vendorTurnGeneration,
      vendorTurnGeneration,
    });
    active.preContinuationVendorTurnGeneration = active.vendorTurnGeneration;
    active.vendorTurnGeneration = vendorTurnGeneration;
  }

  /**
   * Undo `noteHostTurnContinuation` when the continuation send failed before the vendor
   * confirmed the dispatch. `Session.dispatchSend` rolls `turnGeneration` back in that
   * case, while the failure settlement (`settleSilentStopDone`) synthesizes a `done`
   * without a generation: pointed at the rolled-back generation the ownership guard
   * would reject that synthesized terminal (observed N vs bound N+1) and the input
   * boundary would wedge — the mirror image of the zombie adoption removes. Restore the
   * captured pre-continuation binding instead of re-reading the Session so an owner
   * switch during the failed send cannot leak a foreign generation into the leftover.
   */
  noteHostTurnContinuationFailed(
    sessionId: string,
    adoptedVendorTurnGeneration: number,
  ): void {
    const active = this.getState(sessionId).activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return;
    // 绑定已被别的路径改写(或本就是新 turn):失败回滚必须放手。
    if (active.vendorTurnGeneration !== adoptedVendorTurnGeneration) return;
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    const previous = active.preContinuationVendorTurnGeneration;
    if (previous === undefined) return;
    active.preContinuationVendorTurnGeneration = undefined;
    if (previous === active.vendorTurnGeneration) return;
    log.info('host turn continuation send failed; restored leftover vendor generation', {
      sessionId,
      clientId: active.item?.clientId ?? null,
      adoptedVendorTurnGeneration,
      restoredGeneration: previous,
    });
    active.vendorTurnGeneration = previous;
  }

  /** Called synchronously after terminal ownership is settled and a row ID is reserved.
   * The live event delivers the ID; future projection reads must retain the same identity.
   * Keep the message with it so a different dispatch/sticky error cannot inherit the row.
   */
  bindErrorPersistId(
    sessionId: string,
    persistId: string,
    message: string,
    opts?: { emit?: boolean },
  ): void {
    const state = this.states.get(sessionId);
    if (!persistId || !message || !state?.error) return;
    const redactedStateError = redactSensitiveText(state.error);
    const redactedMessage = redactSensitiveText(message);
    if (state.error !== message && redactedStateError !== message && redactedStateError !== redactedMessage) return;
    const changed =
      state.errorPersistBinding?.persistId !== persistId ||
      state.errorPersistBinding?.message !== state.error;
    state.errorPersistBinding = { message: state.error, persistId };
    if (opts?.emit && changed) this.emit(sessionId);
  }

  /**
   * 底层引擎（Claude Code）在 Stop 退休 Query 时报告若干条曾推入同轮 steer 但
   * 尚未进入任何模型请求的 messageUuid：撤销其提前落库的聊天消息，并把原消息放回
   * 暂停中的排队队列头部，避免未发给模型的消息在 Stop 后静默丢失。
   */
  reclaimDiscardedSteers(sessionId: string, messageUuids: readonly string[]): void {
    if (messageUuids.length === 0) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    const requeued: AgentInputQueuedMessage[] = [];
    const retractions: Promise<void>[] = [];
    for (const uuid of messageUuids) {
      const entry = state.acceptedSteersByUuid.get(uuid);
      if (!entry) continue;
      state.acceptedSteersByUuid.delete(uuid);
      if (
        entry.generation !== state.generation ||
        entry.clearBoundaryMs !== state.clearBoundaryMs
      ) {
        continue;
      }
      if (!state.lastStopPreservedQueue) continue;
      state.retractedSteerUuids.add(uuid);
      state.recentEnqueuedClientIds = state.recentEnqueuedClientIds.filter(
        (id) => id !== entry.item.clientId,
      );
      requeued.push(entry.item);
      if (this.deps.rewindPersistedUserMessageAfterClear) {
        retractions.push(this.deps
          .rewindPersistedUserMessageAfterClear(sessionId, entry.item.clientId, {
            discard: true,
            keepSessionMediaRefs: true,
          })
          .catch((err) => {
            log.warn('reclaimDiscardedSteers: rewind persisted user message failed', {
              sessionId,
              clientId: entry.item.clientId,
              error: errorMessage(err),
            });
          }));
      }
    }
    if (requeued.length === 0) return;
    const existingIds = new Set(state.pendingQueue.map((q) => q.clientId));
    const toPrepend = requeued.filter((item) => {
      if (existingIds.has(item.clientId)) return false;
      existingIds.add(item.clientId);
      return true;
    });
    if (toPrepend.length > 0) {
      state.pendingQueue = [...toPrepend, ...state.pendingQueue];
    }
    if (state.lastStopPauseQueue) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    }
    log.info('reclaimed unconsumed steer(s) into paused queue after stop', {
      sessionId,
      reclaimedCount: requeued.length,
      clientIds: requeued.map((item) => item.clientId),
      queuePaused: state.queuePaused,
    });
    this.emit(sessionId);
    if (retractions.length > 0) {
      // The first projection can be deduplicated against the old user bubble.
      // Republish once after the batch's deletion broadcasts, using current
      // state so a concurrent clear/resume cannot restore the old queue.
      void Promise.all(retractions).then(() => {
        if (this.states.get(sessionId) === state) this.emit(sessionId);
      });
    }
  }

  onTurnEvent(
    sessionId: string,
    type: 'done' | 'error',
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    meta?: { sessionTurnGeneration?: number; sessionInstanceId?: string },
  ): void {
    const state = this.getState(sessionId);
    if (this.isFencedStaleTerminal(sessionId, meta)) {
      log.debug('ignored stale terminal after leftover turn reclaim', {
        sessionId,
        type,
        eventGeneration: meta?.sessionTurnGeneration ?? null,
        sessionInstanceId: meta?.sessionInstanceId ?? null,
      });
      return;
    }
    const active = state.activeTurn;
    let directItem: AgentInputQueuedMessage | undefined;
    let directGroupOnlyItem: AgentInputQueuedMessage | undefined;
    // A direct Lead assignment or direct send_to_session turn can promote
    // recoverable / switchable failures into active-turn recovery; other
    // terminal errors keep manual Continue enabled instead of stranding the UI.
    let directCanContinue = false;
    const runtime = this.deps.getTurnSessionIdentity?.(sessionId);
    if (runtime && meta?.sessionInstanceId && meta.sessionInstanceId === readSessionInstanceId(runtime)) {
      const receipt = this.directInputReceipts.get(runtime);
      if (receipt && receipt.generation === meta.sessionTurnGeneration) {
        this.directInputReceipts.delete(runtime);
        if (!active && !receipt.signal.aborted && !state.queuePaused && !state.queueAbortPending &&
            !state.pendingQueue.length && !state.recovery && type === 'error') {
          const directSignals = { ...signals, message };
          if (this.providerGroupOnlyDirectInputs.has(receipt.item)) {
            if (receipt.confirmed && isDirectGroupAccountFailure(directSignals)) {
              directGroupOnlyItem = receipt.item;
            }
          } else if (receipt.item.directSessionRecovery) {
            if (isAccountUsageLimitError(directSignals)
              || this.isResumableTurnErrorCandidate(sessionId, message, signals, receipt.item)
              || this.getProviderGroupSwitchCandidate(sessionId, receipt.item, message, signals, false) !== null) {
              directItem = receipt.item;
            } else {
              directCanContinue = true;
            }
          } else if (this.canRecoverDirectWorkerTurn(sessionId, receipt.item, message, signals))
            directItem = receipt.item;
          else directCanContinue = true;
        }
      }
    }
    state.staleLiveIdleSinceMs = null;
    // Ownership first. A later-generation terminal must not tear down the
    // pending Stop abort boundary that can still reclaim the leftover turn.
    if (
      active &&
      this.shouldIgnoreUnownedTerminal(
        active,
        meta,
        this.readObservedCurrentTurnTerminal(sessionId),
      )
    ) {
      log.warn('ignored terminal that does not belong to leftover activeTurn', {
        sessionId,
        type,
        clientId: active.item?.clientId ?? null,
        boundGeneration: active.vendorTurnGeneration ?? null,
        eventGeneration: meta?.sessionTurnGeneration ?? null,
      });
      this.emit(sessionId);
      return;
    }
    this.clearAbortReconcileRetry(state);
    state.queueAbortPending = false;
    state.abortBoundaryToken = null;
    if (type === 'error') {
      state.providerContinuationCandidate = undefined;
      if (directGroupOnlyItem) {
        state.error = message ?? state.error;
        setErrorProjectionSignals(state, signals);
        this.setActiveTurnRecovery(state, directGroupOnlyItem);
        this.holdForProviderGroupSwitch(sessionId, state, directGroupOnlyItem, message, signals);
        if (state.providerGroupSwitchHold) {
          this.markPendingExternalTerminalDone(sessionId, state);
          this.emit(sessionId);
          this.notifyUsageLimitedTurnError(sessionId, directGroupOnlyItem, message, signals);
          return;
        }
        state.recovery = null;
      }
      if (
        active &&
        state.recovery?.kind === 'queue-head' &&
        (isPiImageInputUnsupportedError(state.error) || state.error === `provider-rejected-before-dispatch: ${ACP_IMAGE_PROMPT_TOO_LARGE}`)
      ) {
        // A Pi capability guard rejected a newer steer before RPC and restored it as the
        // recoverable queue head. The terminal error belongs to the original active turn: close
        // that old boundary, but do not replace the newer queue-head recovery/banner with an
        // active-turn retry. The paired done path below preserves the same recovery as well.
        state.activeTurn = null;
        state.stickyError = null;
        this.emit(sessionId);
        return;
      }
      // Runtime EOF can be immediately followed by close. Recover from the
      // already-durable input of this turn without waiting for the steer row.
      const steerRecovery = active?.workerRecoverySource;
      const pendingSteerWorkerItem =
        active && !active.persisted && !active.stopped && steerRecovery && !steerRecovery.signal.aborted &&
        runtime === steerRecovery.runtime &&
        meta?.sessionInstanceId && meta.sessionInstanceId === readSessionInstanceId(runtime) &&
        meta.sessionTurnGeneration === active.vendorTurnGeneration &&
        this.canRecoverDirectWorkerTurn(sessionId, steerRecovery.item, message, signals)
          ? steerRecovery.item : undefined;
      const activePastDispatchHooks =
        Boolean(active?.persisted) && active?.dispatchLifecycle !== 'awaiting-dispatch-hooks';
      if (activePastDispatchHooks || directItem || pendingSteerWorkerItem) {
        const item = pendingSteerWorkerItem ?? active?.item ?? directItem ?? null;
        const steerPersistenceError = active?.workerSteerPersistenceError;
        if (pendingSteerWorkerItem && steerPersistenceError && state.stickyError === steerPersistenceError) {
          state.detachedSteerPersistenceError = {
            message: steerPersistenceError,
            recoveryClientId: pendingSteerWorkerItem.clientId,
          };
        }
        state.activeTurn = null;
        state.stickyError = null;
        const schedulerItem = item && isSchedulerManagedInput(item);
        const resumableCandidate = this.isResumableTurnErrorCandidate(sessionId, message, signals, item);
        const scheduledQuota = isScheduledQuotaRecovery(item, message, signals);
        const scheduledNetwork = isScheduledNetworkRecovery(item, message, signals);
        const scheduledRestart = isScheduledRestartRecovery(item, signals);
        setErrorProjectionSignals(state, signals);
        const outcome = this.setActiveTurnRecovery(state, item, {
          allowSchedulerAutoResume:
            Boolean(schedulerItem && resumableCandidate) ||
            scheduledQuota ||
            scheduledNetwork ||
            scheduledRestart,
          persistedFailure: true,
        });
        if (active && (activePastDispatchHooks || pendingSteerWorkerItem) &&
          state.recovery?.kind === 'active-turn' && meta?.sessionInstanceId &&
          meta.sessionTurnGeneration !== undefined && active.vendorTurnGeneration === meta.sessionTurnGeneration) {
          this.terminalRecoveryOwners.set(state.recovery, {
            instanceId: meta.sessionInstanceId, generation: meta.sessionTurnGeneration,
          });
        }
        if (outcome === 'dropped-scheduler') {
          state.error = message ?? state.error;
          // **紧随的 done 必须被配对吃掉。**各 agent 的失败收尾都是 terminal error 后再补
          // 一个 done;普通用户项靠下方"!active && recovery.kind==='active-turn'"那道守卫
          // 挡住它,而 scheduler 项恰恰没有 recovery 可挡 —— done 会一路落到方法尾部的
          // `state.error = null`,把刚呈现的失败擦掉,还顺带按"正常完成"放行新队列工作,
          // 而 scheduler 那边这一轮明明记的是 failed(第二十一轮 P1)。
          // 复用外部 turn 失败那套配对标记:标记期间派发边界算忙(isDispatchBoundaryBusy),
          // 配对 done 到达时清标记并保留 error;个别只发 error 不发 done 的收尾由
          // markPendingExternalTerminalDone 内置的 fallback timer 兜底。
          this.markPendingExternalTerminalDone(sessionId, state);
          this.emit(sessionId);
          // 用户那条路靠 clearError / 重试按钮顺带唤醒 drain,scheduler 这条没有人点 ——
          // recovery 既然不留,队里压着的消息就得自己唤一次(等边界真空出来再跑)。
          this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-prompt-terminal-error');
          return;
        }
        // recovery 留下来了 = 有可续跑的目标。**先同步问 host 要不要接管自愈**,再 emit:
        // 接管时刻意不设 state.error —— 红横幅只留给"最终没救回来",自愈过程在聊天流里
        // 用低调提示表达(autoResumePending)。两种结果都只 emit 一次,不让用户先看到一帧
        // 红横幅再被撤掉。
        const previousError = state.error;
        const preferProviderGroup =
          outcome === 'kept' && item
            ? this.isProviderGroupPreferredError(sessionId, item, message, signals)
            : false;
        let takeover =
          outcome === 'kept' && item && !preferProviderGroup
            ? this.notifyResumableTurnError(sessionId, item, message, signals, false)
            : null;
        // 供应商组会先试着换电脑/同池换号时，在 emit 之前登记先不呈现；若未能登记 hold
        // （例如外部预算已满但智能路由仍有剩余候选预算），立刻回退交给自动续跑/智能路由。
        if (!takeover && outcome === 'kept' && item) {
          state.error = message ?? state.error;
          this.holdForProviderGroupSwitch(sessionId, state, item, message, signals);
          if (preferProviderGroup && !state.providerGroupSwitchHold) {
            takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
          }
        }
        if (takeover) {
          state.autoResumePending = takeover;
          state.autoResumeAttemptToken = takeover.sessionTotal;
          state.error = null;
          clearErrorProjectionSignals(state);
        } else {
          state.error = message ?? previousError;
          // 限额、断网与受控远端重启切换保留 Retry 与等待；其它确定性错误仍交给 runner 收口。
          if (
            schedulerItem &&
            !scheduledQuota &&
            !scheduledNetwork &&
            !(scheduledRestart && state.providerGroupSwitchHold)
          ) {
            this.setActiveTurnRecovery(state, item, { persistedFailure: true });
            this.markPendingExternalTerminalDone(sessionId, state);
            this.emit(sessionId);
            this.scheduleDrainAfterExternalTurnSettles(
              sessionId,
              'scheduler-prompt-terminal-error',
            );
            return;
          }
        }
        this.emit(sessionId);
        if (!takeover && outcome === 'kept' && item) {
          this.notifyUsageLimitedTurnError(sessionId, item, message, signals);
        }
        return;
      }
      if (active?.persisting) {
        // 用户气泡还在 DB 边界内。先暂存 terminal error，等持久化
        // 和 dispatch 结果共同决定它能否成为 active-turn retry。
        //
        // 接管决策要等到那时才能做（recovery 留不留得住是前提），但红横幅在这里就会发出去。
        // 所以先用纯判定问一句「这条有可能被接管吗」：有可能就**先不设 error** —— 否则接管
        // 成功时用户已经先看过一帧红横幅，违反「接管态为真时 error 必为 null」(不变量 I1,
        // greptile P1)。判定为假（认证失效、协议错等确定性失败）时照旧立刻呈现，不受影响。
        const resumableCandidate = this.isResumableTurnErrorCandidate(sessionId, message, signals, active.item);
        recordPendingTerminalEvent(active, {
          type: 'error',
          message,
          signals,
          ...(resumableCandidate ? { resumableCandidate: true } : {}),
        });
        // 候选态只压住**本次**的 message；既有 stickyError 是上一次未处置的错误，与本次无关，
        // 该继续显示。
        const stickyError = state.stickyError;
        state.error = resumableCandidate
          ? (stickyError ?? state.error)
          : (stickyError ?? message ?? state.error);
        if (!resumableCandidate) {
          // A prior persistence failure owns the displayed error. Do not attach the
          // later turn's structured signals to that unrelated sticky message.
          if (stickyError !== null) clearErrorProjectionSignals(state);
          else setErrorProjectionSignals(state, signals);
        }
        state.recovery = null;
        this.emit(sessionId);
        return;
      }
      if (active && isActiveTurnDispatched(active)) {
        state.activeTurn = null;
        const stickyError = state.stickyError;
        state.error = stickyError ?? message ?? state.error;
        state.stickyError = state.error;
        // A prior persistence failure owns the displayed error. Do not attach the
        // later turn's structured signals to that unrelated sticky message.
        if (stickyError !== null) clearErrorProjectionSignals(state);
        else setErrorProjectionSignals(state, signals);
        state.recovery = null;
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'terminal-error-after-unpersisted-dispatch');
        return;
      }
      if (active) {
        // 未持久化或仍停留在派发前钩子(beforeDispatchUserTurn / onAcceptedQueuedMessage /
        // onUndispatchedRetry)的 active 还没有进入 vendor dispatch；此时到达的 terminal
        // error 不可能属于本轮，只能是上一轮迟到事件或启动期伪终态，不能接管当前 drain。
        log.warn('stray turn-error ignored for pre-dispatch active turn', {
          sessionId,
          clientId: active.item?.clientId,
          controlKind: active.controlKind,
          dispatchLifecycle: active.dispatchLifecycle,
          persisted: active.persisted,
        });
        this.emit(sessionId);
        return;
      }
      state.error = message ?? state.error;
      setErrorProjectionSignals(state, signals);
      state.errorCanContinue = directCanContinue;
      // 外部发起的 turn(scheduler/goal 直调 Session.send, active=null)失败时,
      // codex 与 claude-code 的失败收尾都是 terminal error → 紧随的 done 连发
      // (claude 的 is_error 收尾已对齐 codex 序列)。打上 pending 标记, 让配对的
      // done 走上方 pendingExternalTerminalDone 分支(清标记、保留 state.error)——
      // 否则 done 落到本方法尾部 `state.error = null` 的 projection, 会在 renderer
      // 处理 done 事件前把 makerChatStore.error 清掉, 失败的自动化 turn 又被通知
      // 成"已完成"。claude 个别只发 error 不发 done 的收尾(empty-response / event
      // loop crash)由 markPendingExternalTerminalDone 内置的 fallback timer 兜底清。
      this.markPendingExternalTerminalDone(sessionId, state);
      this.emit(sessionId);
      this.scheduleDrainAfterExternalTurnSettles(sessionId, 'terminal-error-without-active-turn');
      return;
    }
    if (state.pendingExternalTerminalDone) {
      this.clearPendingExternalTerminalDone(state);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'terminal-error-paired-done');
      return;
    }
    if (active?.persisting) {
      // done 早于 DB 写入完成时不能先释放 drain，否则后续队列会越过一个
      // 还没确定是否可恢复的已派发输入。漏掉的同 generation error
      // 必须先写进 deferred terminal，否则落库后会按成功清掉 Retry。
      const deferredError = this.boundObservedTerminalError(sessionId, active);
      recordPendingTerminalEvent(
        active,
        deferredError
          ? {
              type: 'error',
              message: deferredError.message,
              signals: deferredError.signals,
            }
          : { type: 'done' },
      );
      this.emit(sessionId);
      return;
    }
    if (
      active &&
      !isActiveTurnDispatched(active) &&
      (!active.persisted || active.dispatchLifecycle === 'awaiting-dispatch-hooks')
    ) {
      // 与 error 分支的迟到事件守卫对称: preparing、持久化前 sending，以及已落库但仍停留在
      // 派发前钩子(beforeDispatchUserTurn / onAcceptedQueuedMessage / onUndispatchedRetry)的
      // active 都尚未放行到 vendor handle.send —— 此时收到的 done 只能是上一轮迟到终态或
      // 恢复会话启动期空终态。此前仅检查 !active.persisted，漏掉了已落库但阻塞在
      // beforeDispatchUserTurn(如 Git 快照)的 awaiting-dispatch-hooks 窗口，导致
      // state.activeTurn 被清 null、onPersisted 随后的 isActiveTurnCurrent 校验失败并取消
      // 派发(定时任务或排队消息直接丢弃)。忽略之，后续状态由 in-flight send 的真实 outcome 驱动。
      log.warn('stray turn-done ignored for pre-dispatch active turn', {
        sessionId,
        clientId: active.item?.clientId,
        controlKind: active.controlKind,
        dispatchLifecycle: active.dispatchLifecycle,
        persisted: active.persisted,
      });
      this.emit(sessionId);
      return;
    }
    if (active && isActiveTurnDispatched(active)) {
      const observed = this.readObservedCurrentTurnTerminal(sessionId);
      if (observed?.kind === 'error') {
        if (this.observedMatchesBoundActiveTurn(active, observed)) {
          if (!this.consumeSuppressedObservedError(sessionId, observed)) {
            const signals: Omit<InterruptedTurnErrorSignals, 'message'> = {
              ...(observed.reason ? { reason: observed.reason } : {}),
              ...(observed.sdkError ? { sdkError: redactSensitiveText(observed.sdkError) } : {}),
              ...(typeof observed.errorStatus === 'number'
                ? { errorStatus: observed.errorStatus }
                : {}),
              ...(observed.toolLoop ? { toolLoop: observed.toolLoop } : {}),
              ...(observed.outputLimit ? { outputLimit: observed.outputLimit } : {}),
            };
            // Codex/Claude 失败收尾是 terminal error 后再补 done。漏掉的 error
            // 回调不能被这道配对 done 先清掉 leftover activeTurn，否则 250ms
            // reconcile 失去恢复对象，失败输入会被当成成功结算且没有 Retry。
            this.onTurnEvent(
              sessionId,
              'error',
              redactSensitiveText(observed.message ?? 'Turn ended with an error'),
              Object.keys(signals).length > 0 ? signals : undefined,
              meta,
            );
            return;
          }
          // Planned-upgrade suppression consumed: fall through to the normal
          // successful done settlement. Returning here would leave leftover
          // activeTurn for 250ms reconcile, which then re-synthesizes Retry
          // because the marker is already gone.
        } else {
          log.warn('ignored turn-done while leftover activeTurn does not match observed error', {
            sessionId,
            clientId: active.item?.clientId,
            boundGeneration: active.vendorTurnGeneration ?? null,
            observedGeneration: observed.generation ?? null,
          });
          this.emit(sessionId);
          return;
        }
      }
    }
    state.activeTurn = null;
    // 同轮注入的 steer 在飞期间,老 turn 的 done 可能先到(注入前 turn 恰好收尾)。
    // marker 属于 steer 事务而不是老 turn,必须留到 steer() 自己 resolve/reject
    // 或 Stop/close 取消,这里不动 steeringQueueClientIds。
    if (state.recovery?.kind === 'queue-head') {
      // A pre-accept rollback or a capability-rejected steer has already restored the failed
      // head. The latter can still have the original active turn here; its done boundary must
      // not clear the steer recovery, otherwise the next drain silently resends without Retry.
      this.emit(sessionId);
      return;
    }
    if (!active && state.recovery?.kind === 'active-turn') {
      // 终止型 error 已经把已接受 turn 收口到可恢复状态；Codex 失败路径可能
      // 随后再补一个 done，用来收尾 UI，而不是覆盖刚建立的 Retry 入口。
      this.emit(sessionId);
      return;
    }
    if (state.stickyError) {
      state.error = state.stickyError;
      state.recovery = null;
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'turn-done-after-sticky-error');
      return;
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.recovery = null;
    const sessionIdentity = this.deps.getTurnSessionIdentity?.(sessionId);
    if (active?.persisted && active.item && !active.controlKind && sessionIdentity &&
        !active.item.sharedTaskAuthor && !isSchedulerOriginItem(active.item)) {
      state.providerContinuationCandidate = { turn: active, sessionIdentity };
    }
    // Pre-restart queued inputs that were not explicitly paused by the user should
    // automatically unlock and continue once an active/resumed turn completes cleanly.
    // Explicit user pauses (Stop / Rewind) keep queuePausedByRestore=false and stay paused;
    // failed turns take the error branch above and never skip ahead to queued follow-ups.
    if (active && !active.stopped && this.canAutoReleaseRestorePausedQueue(state)) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
      log.info('released restore-paused queue after turn completed', {
        sessionId,
        remainingQueued: state.pendingQueue.length,
      });
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'turn-done');
  }

  /**
   * @param opts.preserveInputBoundary 为 true 时跳过 abortInputBoundary。发送准备中尚未预留
   * vendor turn 时，旧运行时的关闭不作为这条新输入的 done；由发送自身的成功／失败收口。
   * @param opts.preserveAutoResumeIntent 为 true 时保留当前自动续跑接管态。
   *   用于 provider rebuild / unexpected close 交棒：waiting timer、in-flight
   *   callback、已因 SESSION_RUNNING 回队、以及已进入 drain 但尚未 vendor
   *   dispatch 的隐藏 CONTINUE 都要保住。尚未 sendStarted 的 active 项必须
   *   重新入队，不能 discard；send 已开始、outcome 未返回时先等真实结果——
   *   vendor 已 accept 就 commit，不得再发第二次 CONTINUE；TurnDispatchUnconfirmedError
   *   视为可能已 accept，禁止自动再发；其余失败且 attempt 仍匹配才重新入队。
   *   显式 close / Stop 清掉 token 后，sendStarted+persisted 的隐藏 CONTINUE 必须
   *   discard，不得落成 active-turn recovery。active turn / steer / drain 等旧实例运行态仍照常清理；
   *   清掉 sessionRunningRetry 之后必须自己唤醒队里的隐藏续跑。
   *   用于 rehydrate / 凭证切换 close-rebuild 窗口:abort 会取消驱动本次重建的
   *   input signal(#1930),但**其余清理必须照常**(activeTurn / steer / queue
   *   状态不能残留,否则 rebuild 失败或 close 后不 rebuild 时 coordinator
   *   残留旧状态阻塞后续发送)。
   * @param opts.wakeQueuedInput 为 true 时，收口后若仍有用户排队消息就重新 drain。
   *   用于非请求关闭(进程退出 / 远端 Agent 断连)：这类关闭不带 done 事件，
   *   turn-done 唤醒永远不会来，队首会静默滞留到用户再次操作。drain 走
   *   lazy create-session 重建运行时；暂停、recovery 等 gate 照常拦截。
   */
  onSessionClosed(
    sessionId: string,
    opts?: {
      preserveInputBoundary?: boolean;
      preserveAutoResumeIntent?: boolean;
      wakeQueuedInput?: boolean;
    },
  ): void {
    const state = this.getState(sessionId);
    state.providerContinuationCandidate = undefined;
    // Planned-upgrade suppression is per Session incarnation. Replacement
    // Sessions restart generation; a leftover marker would silence a later
    // genuine remote_daemon_closed on the reused generation.
    state.suppressedTerminalError = null;
    if (!opts?.preserveAutoResumeIntent) {
      const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
      this.supersedePendingAutoResumeRecoveries(sessionId);
      this.cancelRemoteStartupLease(state, { clearProjection: true });
      if (isStartupTakeoverReason(state.autoResumePending?.reason)) state.autoResumePending = null;
      if (startupAdmissionInput) this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
      // 任务被关闭：限额与断网恢复等待一并撤销，到点不能把已关闭的任务重新拉起来。
      state.usageLimitWait = null;
      state.networkRecoveryWait = null;
    }
    const releasedAbortLock = state.queueAbortPending;
    this.cancelScheduledDrain(state);
    this.clearAbortReconcileRetry(state);
    this.clearSessionRunningRetry(state);
    this.clearPendingExternalTerminalDone(state);
    if (!opts?.preserveInputBoundary) this.abortInputBoundary(sessionId);
    this.abortSteerTransactions(sessionId);
    const active = state.activeTurn;
    const preserveUndispatchedAutoResume =
      opts?.preserveAutoResumeIntent === true &&
      Boolean(active && !isActiveTurnDispatched(active) && active.item?.autoResume);
    if (preserveUndispatchedAutoResume && active?.sendStarted) {
      // sendToAgent 已在飞：status=closed 可能早于 send promise。vendor 已
      // accept 时再入队会二次 CONTINUE；等 outcome 再决定 commit 还是交回。
      this.recordActiveTurnClosedBeforeSendOutcome(state, active, opts?.preserveInputBoundary === true);
      state.queueAbortPending = false;
      state.abortBoundaryToken = null;
      this.clearAllSteeringMarkers(state);
      this.emit(sessionId);
      return;
    }
    if (preserveUndispatchedAutoResume && active) {
      this.requeuePreservedUndispatchedAutoResume(sessionId, state, active);
    } else if (active && !isActiveTurnDispatched(active)) {
      if (active.sendStarted) {
        this.recordActiveTurnClosedBeforeSendOutcome(state, active, opts?.preserveInputBoundary === true);
      } else if (
        opts?.preserveInputBoundary === true &&
        active.vendorTurnGeneration === null &&
        !active.persisted &&
        !active.persisting
      ) {
        // Planned close/rebuild of the previous runtime finished while this next
        // queued input is still in pre-send preparation (before sendToAgent).
        // Let the in-flight drain finish preparation and lazy-create its replacement.
      } else {
        this.handleActiveTurnClosedBeforeDispatch(sessionId, state, active);
      }
      state.queueAbortPending = false;
      state.abortBoundaryToken = null;
      this.clearAllSteeringMarkers(state);
      this.emit(sessionId);
      return;
    }
    // An active pre-send item was already charged by the requeue helper above.
    // Only items that were still queued at close need charging here, including
    // closes before the next drain and while an abort boundary is released.
    if (opts?.preserveAutoResumeIntent && !preserveUndispatchedAutoResume) {
      for (const item of state.pendingQueue.filter((queued) => queued.autoResume)) {
        this.abandonAutoResumeAfterTransientFailure(sessionId, state, item, 'unexpected-close');
      }
    }
    state.activeTurn = null;
    state.queueAbortPending = false;
    state.abortBoundaryToken = null;
    this.clearAllSteeringMarkers(state);
    this.emit(sessionId);
    if (releasedAbortLock) this.scheduleDrain(sessionId, 'session-closed-abort-boundary');
    else if (opts?.preserveAutoResumeIntent && this.hasQueuedAutoResume(sessionId)) {
      // Old provider busy is gone with this Session. The 10s SESSION_RUNNING
      // retry was cleared above; wake the hidden CONTINUE onto the replacement.
      this.scheduleDrain(sessionId, 'session-closed-preserved-auto-resume');
    } else if (opts?.wakeQueuedInput && state.pendingQueue.length > 0) {
      this.scheduleDrain(sessionId, 'session-closed-unexpected');
    }
  }

  private projectQueueInspection(state: SessionInputState): SessionQueueInspectionEntry[] {
    const activeItem =
      state.activeTurn?.item && !isActiveTurnDispatched(state.activeTurn)
        ? state.activeTurn.item
        : null;
    return projectSessionQueueForInspection(
      state.pendingQueue,
      state.steeringQueueClientIds,
      activeItem,
      [...(activeItem ? state.activeTurn?.batchItems?.slice(1) ?? [] : []), ...state.directSteeringItems],
    );
  }

  private isCurrentSteerRequest(
    state: SessionInputState,
    clientId: string,
    generation: number,
    token: symbol,
  ): boolean {
    return state.generation === generation && state.steeringRequestTokens.get(clientId) === token;
  }

  private clearSteeringMarker(
    state: SessionInputState,
    clientId: string,
    expected?: { generation: number; token: symbol },
  ): boolean {
    if (
      expected &&
      !this.isCurrentSteerRequest(state, clientId, expected.generation, expected.token)
    ) {
      return false;
    }
    const existed = state.steeringQueueClientIds.includes(clientId);
    state.steeringQueueClientIds = state.steeringQueueClientIds.filter((id) => id !== clientId);
    state.steeringRequestTokens.delete(clientId);
    this.clearDirectSteeringItem(state, clientId);
    return existed;
  }

  private clearDirectSteeringItem(state: SessionInputState, clientId: string): void {
    state.directSteeringItems = state.directSteeringItems.filter(
      (item) => item.clientId !== clientId,
    );
  }

  private clearAllSteeringMarkers(state: SessionInputState): void {
    state.steeringQueueClientIds = [];
    state.steeringRequestTokens.clear();
    state.directSteeringItems = [];
  }

  private getState(sessionId: string): SessionInputState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = createInitialInputState();
      this.states.set(sessionId, state);
    }
    return state;
  }

  private emit(sessionId: string): void {
    this.deps.emitProjection(this.getProjection(sessionId));
    // 崩溃恢复快照的统一收口点:所有队列状态迁移最终都会 emit,在这里做
    // 内容变更检测后异步覆盖写,单点保证内存态与快照不漂移(issue #761)。
    this.maybePersistQueueSnapshot(sessionId);
  }

  /**
   * 计算应持久化的快照内容:pendingQueue + 已离队但尚未跨过 DB 持久化边界的
   * activeTurn.item。后者覆盖"drain 已把队首切走、agent 还没接受"的窗口 ——
   * 只有一条排队消息时它几乎立刻进入该窗口,不含它则单条排队必丢。已持久化
   * (persisted=true)的 active item 不再进快照:它已落 messages 表,重启后属于
   * interrupted-turn 提示的辖区,重复恢复会造成二次发送。
   */
  private computeQueueSnapshotItems(sessionId: string, state: SessionInputState): AgentInputQueueSnapshotItem[] {
    const active = state.activeTurn;
    const activeItem = (active?.batchItems ?? (active?.item ? [active.item] : [])).filter(item =>
      (this.orcaBatchDispatch.has(item) || (!active?.persisted && !active?.batchPersistedClientIds?.has(item.clientId))) &&
      !state.pendingQueue.some(q => q.clientId === item.clientId));
    // scheduler 撞忙排队项不进崩溃快照:runner 的 run 在重启时会被 sweep 标
    // interrupted,恢复出的副本没有等待方;心跳 prompt 每轮 fire 重新生成,
    // 陈旧副本无价值,恢复它只会造成"暂停队列里的僵尸自动化"(restore 侧
    // 有对老快照的同款过滤,见 restoreQueueSnapshot)。
    const queued = [...activeItem, ...state.pendingQueue];
    // Only trusted durable reports need a pre-ACK steer receipt. Ordinary
    // composer steers keep their existing lifetime and recovery behavior.
    const steeringReports = state.directSteeringItems.filter(item =>
      requiresOrcaReportPersistence(item) && item.durableDelivery
      && !queued.some(queuedItem => queuedItem.clientId === item.clientId));
    const snapshotItem = (item: AgentInputQueuedMessage): SnapshotQueueItem => {
      const { unsentGeneration: _generation, ownedAttachmentReceipts: _receipts,
        dispatchRefusal: _refusal, acceptedReplay: _untrustedReplay, orcaBatchDispatch: _untrustedBatch, ...sanitized } = sanitizeQueuedMessageForPersistence(item) as SnapshotQueueItem;
      const receipts = item.files?.length || item.chatMessage.images?.length || item.chatMessage.files?.length
        ? this.deps.getQueueAttachmentReceipts?.(sessionId, item.clientId)
        : undefined;
      return receipts?.length ? { ...sanitized, ownedAttachmentReceipts: receipts } : sanitized;
    };
    return [...queued, ...steeringReports]
      .filter((item) => !isSchedulerManagedInput(item) && !isRemoteExecBackgroundWakeupClientId(item.clientId))
      .map((item) => {
        // Enqueue IPC can retain unknown properties. Only Main's settlement
        // evidence may write a refusal into the snapshot.
        const sanitized = snapshotItem(item);
        const batchDispatch = this.orcaBatchDispatch.get(item);
        if (batchDispatch) sanitized.orcaBatchDispatch = batchDispatch;
        // A crash can preempt the ACK handler. Mark the durable in-flight copy
        // only, so the original steer carries no duplicate warning.
        if (sanitized.orcaReportDelivery && state.steeringQueueClientIds.includes(item.clientId)) {
          sanitized.orcaReportDelivery = { ...sanitized.orcaReportDelivery, steerUnconfirmed: true };
        }
        // A retry copy keeps replaying its accepted row's attachments after restart.
        const acceptedReplay = this.acceptedHistoryReplays.has(item) ? { acceptedReplay: true as const } : {};
        return this.queuedRemoteCompatRefusals.has(item)
          ? { ...sanitized, ...acceptedReplay, dispatchRefusal: REMOTE_COMPAT_QUEUE_REFUSAL }
          : { ...sanitized, ...acceptedReplay };
      }).concat([...state.unsentInputs.values()].map(({ item, generation }) => ({
        ...snapshotItem(item),
        unsentGeneration: generation,
      })));
  }

  private maybePersistQueueSnapshot(sessionId: string): void {
    if (!this.deps.persistQueueSnapshot) return;
    // 未恢复前不写:此时内存态还是空壳,覆盖写会把崩溃前的快照静默删掉。
    if (!this.restoredQueueSessions.has(sessionId)) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    const items = this.computeQueueSnapshotItems(sessionId, state);
    const orcaReportsStopped = state.orcaReportsStopped === true;
    const queuePausedByUser = items.length > 0 && state.queuePaused && !state.queuePausedByRestore;
    const json = JSON.stringify([items, orcaReportsStopped, queuePausedByUser]);
    if (this.lastQueueSnapshotJson.get(sessionId) === json) return;
    this.lastQueueSnapshotJson.set(sessionId, json);
    const result = queuePausedByUser
      ? this.deps.persistQueueSnapshot(sessionId, items, orcaReportsStopped, true)
      : orcaReportsStopped
        ? this.deps.persistQueueSnapshot(sessionId, items, true)
        : this.deps.persistQueueSnapshot(sessionId, items);
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch(() => {
        if (this.lastQueueSnapshotJson.get(sessionId) === json) {
          this.lastQueueSnapshotJson.delete(sessionId);
        }
      });
    }
  }

  private toProjection(sessionId: string, state: SessionInputState): AgentInputProjection {
    const wait = state.recovery?.kind === 'queue-head' && typeof this.accountWaits.get(state.recovery) === 'string'
      ? state.recovery.clientId : null;
    const pendingQueue = state.pendingQueue.map((item) => {
      const projected = this.toProjectedItem(item);
      if (this.orcaBatchDispatch.has(item)) projected.pendingBatchDispatch = true;
      if (wait === item.clientId) projected.waitingForRemoteAccount = true;
      return projected;
    });
    // 供应商组正在换电脑：错误先不呈现(没有红横幅、没有限额倒计时)，聊天流里只有「正在换一台电脑继续」。
    const groupSwitchHeld = isProviderGroupSwitchHoldLive(state);
    const head = state.pendingQueue[0];
    const restoredRefusal = state.queuePausedByRestore && !state.recovery && head && this.queuedRemoteCompatRefusals.has(head)
      ? `[${REMOTE_COMPAT_QUEUE_REFUSAL}]` : null;
    const turnError = groupSwitchHeld || (state.autoResumePending?.reason === 'orca-report-preparation'
      || isStartupTakeoverReason(state.autoResumePending?.reason))
      ? null : state.error ?? restoredRefusal;
    // Draining removes the queue row before asynchronous preparation starts.
    // Keep the existing recovery projection until dispatch settles; derive it
    // from the active owner so cancellation/failure cannot leave a stale flag.
    const autoResumePending = state.autoResumePending ?? (
      groupSwitchHeld
        ? state.providerGroupSwitchHold!.info
        : state.activeTurn && state.activeTurn.dispatchLifecycle !== 'dispatched'
          ? state.activeTurn.providerGroupReconnect ??
            (state.remoteStartupLease && state.activeTurn.item?.clientId === state.remoteStartupLease.clientId
              ? state.remoteStartupLease.info
              : undefined) ??
            (state.activeTurn.item?.autoResume ? state.activeTurn.item.autoResumeInfo : undefined)
          : undefined
    );
    const error = turnError ?? (
      !groupSwitchHeld && state.autoResumeAttemptToken === null && !state.recovery
        ? state.detachedSteerPersistenceError?.message ?? null : null
    );
    const reconnectHandoff = turnError && state.errorReason === 'codex_reconnect_stalled' && state.recovery
      ? this.reconnectRecoveries.get(state.recovery) : undefined;
    const recovery: AgentInputRecovery =
      state.recovery?.kind === 'active-turn'
        ? { ...state.recovery, item: this.toProjectedItem(state.recovery.item) }
        : state.recovery;
    const pendingSteers = this.steerRequestLineages.get(sessionId);
    return {
      sessionId,
      pendingQueue,
      ...(state.unsentInputs.size ? {
        unsentInputs: [...state.unsentInputs.values()].map(({ item, generation }) => ({
          item: this.toProjectedItem(item), generation, receivedAt: item.hostAcceptedAtMs,
        })),
      } : {}),
      turnInProgress: this.isDispatchBoundaryBusy(sessionId, state),
      queueSnapshot: {
        host: this.projectionHost,
        sequence: ++this.projectionSequence,
        ...(pendingSteers?.size ? { pendingSteerClientIds: [...pendingSteers.keys()] } : {}),
        ...(this.isQueueRestored(sessionId) ? { dispatchClientId: state.activeTurn?.item?.clientId ?? null } : {}),
      },
      ...(state.withdrawnQueueClientIds.length ? { withdrawnQueueClientIds: [...state.withdrawnQueueClientIds] } : {}),
      // Modern projections always carry the explicit null token for a session
      // that has never been cleared.  Only an older controlled Desktop can
      // omit the field at the wire boundary; keeping null here lets a remote
      // sender safely fence clear/send races from the very first message.
      clearBoundaryMs: state.clearBoundaryMs,
      continuationInFlightClientId:
        state.activeTurn?.item && isUiContinuationItem(state.activeTurn.item)
          ? state.activeTurn.item.clientId
          : null,
      continuationTurnClientId: state.activeTurn?.continuationOwnerClientId ?? null,
      ...(this.deps.supportsSameTurnSteer?.(sessionId) === false ? { steerUnsupported: true } : {}),
      ...(this.deps.supportsQueueSteerAll ? {
        queueSteerAll: { eligibleCount: state.pendingQueue.length >= 2 && !state.queuePaused
          ? this.queueSteerPreview(sessionId, state).rows.filter((row) => row.reason === null).length : 0 },
      } : {}),
      steeringQueueClientIds: [...state.steeringQueueClientIds],
      queuePaused: state.queuePaused,
      queueExpanded: state.queueExpanded,
      queueInteractionLocks: [...state.queueInteractionLocks],
      queueEditLocks: [...state.queueEditLocks],
      queueAbortPending: state.queueAbortPending,
      error,
      ...(turnError && state.errorPersistBinding?.message === turnError
        ? { errorPersistId: state.errorPersistBinding.persistId }
        : {}),
      ...(turnError && state.errorCanContinue ? { errorCanContinue: true } : {}),
      ...(reconnectHandoff && reconnectHandoff !== 'accepted' ? { reconnectHandoff } : {}),
      ...(turnError && state.errorReason ? { errorReason: state.errorReason } : {}),
      ...(turnError && state.toolLoop ? { toolLoop: state.toolLoop } : {}),
      ...(turnError && state.outputLimit ? { outputLimit: state.outputLimit } : {}),
      recovery,
      ...(autoResumePending ? { autoResumePending } : {}),
      usageLimitWait: !groupSwitchHeld && isUsageLimitWaitLive(state)
        ? { resumeAt: state.usageLimitWait!.resumeAt! }
        : null,
      networkRecoveryWait: !groupSwitchHeld && isNetworkRecoveryWaitLive(state)
        ? {
            expiresAt: state.networkRecoveryWait!.expiresAt!,
            reason: state.networkRecoveryWait!.reason!,
          }
        : null,
      errorRetryText: projectionRetryText(state.pendingQueue, state.recovery),
      credentialSwitchWait: state.credentialSwitchWait
        ? {
            clientId: state.credentialSwitchWait.clientId,
            blockedBySessionIds: [...state.credentialSwitchWait.blockedBySessionIds],
          }
        : null,
    };
  }

  /** Renderer projection may carry routing hints, but never quoted history bodies. */
  private toProjectedItem(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
    const projected = { ...item };
    delete (projected as SnapshotQueueItem).dispatchRefusal;
    delete (projected as SnapshotQueueItem).unsentGeneration;
    delete (projected as SnapshotQueueItem).ownedAttachmentReceipts;
    delete (projected as SnapshotQueueItem).acceptedReplay;
    delete (projected as SnapshotQueueItem).orcaBatchDispatch;
    Reflect.deleteProperty(projected, MCP_APP_MESSAGE_GUARD);
    Reflect.deleteProperty(projected, TASK_ACTION_INPUT_GUARD);
    Reflect.deleteProperty(projected, TELEGRAM_QUESTION_ORIGIN);
    Reflect.deleteProperty(projected, HOST_WAKE_ROUTE);
    delete projected[HOST_ONLY_AGENT_PREFIX];
    delete projected.hostAcceptedAtMs;
    delete projected.pendingBatchDispatch;
    delete projected.waitingForRemoteAccount;
    delete projected.orcaReportDelivery;
    delete projected.orcaReportDeliveryFence;
    delete projected.mergedDeliveryClientIds;
    delete projected.autoReviewUserText;
    delete projected.feishuCardReply;
    delete projected.directSessionRecovery;
    delete projected.botTaskCoordination;
    delete projected.queueSteerDeferredSelection;
    delete projected.silent;
    delete projected.quietArchiveOnSilentComplete;
    // Model-only reference attachments carry Host paths and are not part of the visible message.
    delete projected.contextFiles;
    delete projected.fromDeviceLinkClient;
    // Main-only wire-assembly hint; renderers mask rows from `text` alone.
    delete projected.agentOmitsTriggerPrefix;
    delete projected.trustedSessionReferenceContexts;
    delete projected.sessionReferencesRequireTrustedSnapshot;
    delete (projected as Record<string, unknown>)[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT];
    // Recovery hints are main-owned evidence for the next vendor turn, not
    // renderer/device-link payload. Keep the projection minimal and avoid
    // echoing transcript-derived summaries to remote controllers.
    delete projected.recoveryCheckpoint;
    if (typeof projected.text === 'string' && projected.text.includes(RECOVERY_CHECKPOINT_MARKER)) {
      projected.text = projected.text.slice(0, projected.text.indexOf(RECOVERY_CHECKPOINT_MARKER));
    }
    if (
      typeof projected.persistedContent === 'string' &&
      projected.persistedContent.includes(RECOVERY_CHECKPOINT_MARKER)
    ) {
      projected.persistedContent = projected.persistedContent.slice(
        0,
        projected.persistedContent.indexOf(RECOVERY_CHECKPOINT_MARKER),
      );
    }
    // chatMessage.content is the outbound payload sent to remote controllers
    // (device-link); it must mirror the same strip so the checkpoint marker
    // never leaks past transport boundaries.
    if (
      projected.chatMessage &&
      typeof projected.chatMessage.content === 'string' &&
      projected.chatMessage.content.includes(RECOVERY_CHECKPOINT_MARKER)
    ) {
      projected.chatMessage = {
        ...projected.chatMessage,
        content: projected.chatMessage.content.slice(
          0,
          projected.chatMessage.content.indexOf(RECOVERY_CHECKPOINT_MARKER),
        ),
      };
    }
    return projected;
  }

  /** Resolve local refs normally, but never reinterpret a controller-owned remote ref. */
  private async resolveReferenceContexts(
    item: AgentInputQueuedMessage,
  ): Promise<AgentInputSessionReferenceContext[]> {
    if (!item.sessionRefs || item.sessionRefs.length === 0) return [];
    if (item.trustedSessionReferenceContexts) return item.trustedSessionReferenceContexts;
    if (item.sessionReferencesRequireTrustedSnapshot) {
      // The controller's snapshot lives only in memory, so a row restored after
      // a restart keeps just this marker. Resolving the refs here could read the
      // wrong task in this device's database, and failing would leave the row
      // stuck at the head of the queue (retry, send-now and a desktop edit that
      // keeps the link all land here again). Send the raw link text without the
      // quoted history, the same fallback the controller uses when it cannot
      // resolve the refs itself.
      log.warn('session reference snapshot unavailable; sending link text only', {
        clientId: item.clientId,
        referenceCount: item.sessionRefs.length,
      });
      return [];
    }
    try {
      return await (this.deps.resolveSessionReferences?.(item.sessionRefs, {
        // 引用的消息正文已经在用户消息里逐字送达，引用载荷不再重复投递。
        inlineMessageKeys: collectInlineMessageReferenceKeys(item.agentReferences),
      }) ?? []);
    } catch (error) {
      // Session links are still useful as ordinary Agent-facing text when the
      // referenced session belongs to another account, was deleted, or is
      // temporarily unavailable.  Quoted history is an optional enrichment:
      // fail closed on the history body, but do not fail the user's message.
      log.warn('session reference enrichment skipped', {
        referenceCount: item.sessionRefs.length,
        error: errorMessage(error),
      });
      return [];
    }
  }

  private isDispatchBoundaryBusy(sessionId: string, state: SessionInputState): boolean {
    return (
      state.activeTurn !== null ||
      state.pendingExternalTerminalDone ||
      this.deps.isTurnRunning(sessionId) ||
      this.deps.hasPendingInteraction(sessionId) ||
      state.queueAbortPending ||
      state.steeringQueueClientIds.length > 0
    );
  }

  /**
   * Live Session idle + host tracker still busy is an invariant break.
   * Reconcile so queued input can drain without Stop / steer.
   * Do not call this while a send is in flight, a permission card is up, or
   * abort/steer already owns the boundary.
   *
   * Leftover `activeTurn` is reclaimed as a successful settlement only when it
   * is already dispatched and we can prove the vendor turn ended successfully:
   * the Session object is missing; the live Session is idle while the desktop
   * tracker is still latched and no error terminal is known; or the current
   * generation has already observed a product `done`. A done recorded on
   * another generation is the same successful ending when the tracker is
   * still latched: the turn finished with no assistant body and no error,
   * and the ownership guard never delivered that done. Releasing the
   * tracker without reclaiming the leftover leaves dispatch-boundary-busy
   * after the UI and runtime already show idle. A present Session with an
   * idle tracker and no terminal proof may still be in the Pi gap after
   * handle.send (reservation released, agent_start not yet observed). Known
   * error terminals never take this path. Pre-dispatch owners and unavailable
   * probes stay fail-closed.
   */
  private readObservedCurrentTurnTerminal(
    sessionId: string,
  ): NonNullable<AgentInputCoordinatorDeps['getObservedCurrentTurnTerminal']> extends (
    sessionId: string,
  ) => infer R
    ? R
    : undefined {
    try {
      return this.deps.getObservedCurrentTurnTerminal?.(sessionId);
    } catch {
      return undefined;
    }
  }

  private isSuppressedObservedError(
    sessionId: string,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    const suppressed = this.getState(sessionId).suppressedTerminalError;
    if (!suppressed || observed?.kind !== 'error') return false;
    if (typeof observed.generation !== 'number') return false;
    if (suppressed.generation !== observed.generation) return false;
    if (observed.reason !== suppressed.reason) return false;
    const liveInstanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
    return liveInstanceId !== null && liveInstanceId === suppressed.instanceId;
  }

  private consumeSuppressedObservedError(
    sessionId: string,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    if (!this.isSuppressedObservedError(sessionId, observed)) return false;
    this.getState(sessionId).suppressedTerminalError = null;
    return true;
  }

  private bindActiveTurnVendorGeneration(sessionId: string, active: ActiveTurn): void {
    if (typeof active.vendorTurnGeneration === 'number') return;
    const vendorGeneration = this.deps.getTurnGeneration?.(sessionId);
    active.vendorTurnGeneration =
      typeof vendorGeneration === 'number' ? vendorGeneration : null;
  }

  private captureReservedVendorGeneration(
    sessionId: string,
    active: ActiveTurn,
    generation: number,
  ): void {
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    active.vendorTurnGeneration = generation;
  }

  private markActiveTurnDispatched(sessionId: string, active: ActiveTurn): void {
    active.dispatchLifecycle = 'dispatched';
    this.bindActiveTurnVendorGeneration(sessionId, active);
  }

  private observedMatchesBoundActiveTurn(
    active: ActiveTurn,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    if (!observed || observed.kind === 'none') return false;
    if (typeof observed.generation !== 'number') return false;
    if (typeof active.vendorTurnGeneration !== 'number') return false;
    return observed.generation === active.vendorTurnGeneration;
  }

  private boundObservedTerminalError(
    sessionId: string,
    active: ActiveTurn,
  ): {
    message: string;
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>;
  } | null {
    const observed = this.readObservedCurrentTurnTerminal(sessionId);
    if (observed?.kind !== 'error') return null;
    if (!this.observedMatchesBoundActiveTurn(active, observed)) return null;
    if (this.isSuppressedObservedError(sessionId, observed)) return null;
    const signals: Omit<InterruptedTurnErrorSignals, 'message'> = {
      ...(observed.reason ? { reason: observed.reason } : {}),
      ...(observed.sdkError ? { sdkError: redactSensitiveText(observed.sdkError) } : {}),
      ...(typeof observed.errorStatus === 'number' ? { errorStatus: observed.errorStatus } : {}),
      ...(observed.toolLoop ? { toolLoop: observed.toolLoop } : {}),
      ...(observed.outputLimit ? { outputLimit: observed.outputLimit } : {}),
    };
    return {
      message: redactSensitiveText(observed.message ?? 'Turn ended with an error'),
      ...(Object.keys(signals).length > 0 ? { signals } : {}),
    };
  }

  private shouldIgnoreUnownedTerminal(
    active: ActiveTurn,
    meta: { sessionTurnGeneration?: number } | undefined,
    observed: ReturnType<AgentInputCoordinator['readObservedCurrentTurnTerminal']>,
  ): boolean {
    if (typeof active.vendorTurnGeneration !== 'number') return false;
    if (typeof meta?.sessionTurnGeneration === 'number') {
      return meta.sessionTurnGeneration !== active.vendorTurnGeneration;
    }
    if (observed && observed.kind !== 'none' && typeof observed.generation === 'number') {
      return observed.generation !== active.vendorTurnGeneration;
    }
    return false;
  }

  private canReclaimLeftoverActiveTurn(sessionId: string, state: SessionInputState): boolean {
    const active = state.activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return false;
    const present = this.deps.isLiveSessionPresent?.(sessionId);
    if (present === false) return true;
    if (present !== true) return false;
    const observed = this.readObservedCurrentTurnTerminal(sessionId);
    // Probe unavailable / throw is not `{ kind: 'none' }`. Falling through would
    // treat tracker latch as a successful leftover settlement.
    if (observed == null) return false;
    if (observed.kind === 'error') {
      return (
        this.isSuppressedObservedError(sessionId, observed) &&
        this.observedMatchesBoundActiveTurn(active, observed)
      );
    }
    if (observed.kind === 'done' && this.observedMatchesBoundActiveTurn(active, observed)) {
      return true;
    }
    // Non-matching done and kind=none share the latch rule. Tracker already
    // idle stays fail-closed so a later generation, or the post-send gap,
    // cannot be settled as this leftover's success.
    return this.deps.isTurnRunning(sessionId) === true;
  }

  private canRecoverLeftoverActiveTurnError(
    sessionId: string,
    state: SessionInputState,
  ): boolean {
    const active = state.activeTurn;
    if (!active || !isActiveTurnDispatched(active)) return false;
    if (this.deps.isLiveSessionPresent?.(sessionId) !== true) return false;
    const observed = this.readObservedCurrentTurnTerminal(sessionId);
    return (
      observed?.kind === 'error' &&
      this.observedMatchesBoundActiveTurn(active, observed) &&
      !this.isSuppressedObservedError(sessionId, observed)
    );
  }

  private tryReconcileStaleDispatchBoundary(
    sessionId: string,
    state: SessionInputState,
  ): boolean {
    if (
      state.abortBoundaryToken ||
      state.queueAbortPending ||
      state.queueInteractionLocks.length > 0 ||
      state.steeringQueueClientIds.length > 0 ||
      state.pendingExternalTerminalDone ||
      this.deps.hasPendingInteraction(sessionId)
    ) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }
    // Missing live probe fail-closed: do not steal abort/live-turn reconcile.
    if (this.deps.isLiveTurnRunning?.(sessionId) !== false) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }

    const leftoverActiveTurn = state.activeTurn !== null;
    const trackerBusy = this.deps.isTurnRunning(sessionId);
    const reclaimLeftover = leftoverActiveTurn && this.canReclaimLeftoverActiveTurn(sessionId, state);
    const recoverLeftoverError =
      leftoverActiveTurn && this.canRecoverLeftoverActiveTurnError(sessionId, state);
    if (leftoverActiveTurn && !reclaimLeftover && !recoverLeftoverError) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }
    if (!trackerBusy && !reclaimLeftover && !recoverLeftoverError) {
      state.staleLiveIdleSinceMs = null;
      return false;
    }

    // Handle may already be idle while status/done is still queued in Session.
    if (state.staleLiveIdleSinceMs == null) {
      state.staleLiveIdleSinceMs = Date.now();
    }
    if (Date.now() - state.staleLiveIdleSinceMs < SESSION_RUNNING_RETRY_DELAY_MS) {
      return false;
    }

    if (trackerBusy || reclaimLeftover || recoverLeftoverError) {
      const reconciled = this.deps.reconcileTurnIdle?.(sessionId) === true;
      if (!reconciled) return false;
    }
    if (recoverLeftoverError) {
      const observed = this.readObservedCurrentTurnTerminal(sessionId);
      const boundGeneration = state.activeTurn?.vendorTurnGeneration ?? null;
      const instanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
      log.warn('reconciling leftover dispatched activeTurn after vendor error', {
        sessionId,
        clientId: state.activeTurn?.item?.clientId ?? null,
        dispatchLifecycle: state.activeTurn?.dispatchLifecycle ?? null,
        boundGeneration,
      });
      state.staleLiveIdleSinceMs = null;
      const signals: Omit<InterruptedTurnErrorSignals, 'message'> = {
        ...(observed?.reason ? { reason: observed.reason } : {}),
        ...(observed?.sdkError ? { sdkError: redactSensitiveText(observed.sdkError) } : {}),
        ...(typeof observed?.errorStatus === 'number' ? { errorStatus: observed.errorStatus } : {}),
      };
      // Apply recovery before fencing. A same-generation meta would make
      // onTurnEvent treat this synthesized error as the leftover we just fenced.
      this.onTurnEvent(
        sessionId,
        'error',
        redactSensitiveText(observed?.message ?? 'Turn ended with an error'),
        Object.keys(signals).length > 0 ? signals : undefined,
      );
      if (typeof boundGeneration === 'number' && instanceId) {
        const latest = this.getState(sessionId);
        latest.fencedStaleTerminal = { instanceId, generation: boundGeneration };
      }
      return true;
    }
    if (reclaimLeftover) {
      const observed = this.readObservedCurrentTurnTerminal(sessionId);
      if (observed?.kind === 'error') {
        this.consumeSuppressedObservedError(sessionId, observed);
      }
      const boundGeneration = state.activeTurn?.vendorTurnGeneration ?? null;
      const instanceId = readSessionInstanceId(this.deps.getTurnSessionIdentity?.(sessionId));
      if (typeof boundGeneration === 'number' && instanceId) {
        state.fencedStaleTerminal = { instanceId, generation: boundGeneration };
      }
      log.warn('reconciling leftover dispatched activeTurn after vendor idle', {
        sessionId,
        clientId: state.activeTurn?.item?.clientId ?? null,
        dispatchLifecycle: state.activeTurn?.dispatchLifecycle ?? null,
        fencedStaleTerminal: state.fencedStaleTerminal,
      });
      state.activeTurn = null;
    }
    state.staleLiveIdleSinceMs = null;
    return true;
  }

  private isTurnSteerable(sessionId: string, state: SessionInputState): boolean {
    return state.activeTurn !== null || this.deps.isTurnRunning(sessionId);
  }

  /**
   * 队首为何不可派发 —— getDrainableHead 的解释版,两者共用同一份 gate 序列
   * (#2506 wake/drain 可观测性:此前 drain 被 gate 挡住时零日志,排队输入
   * 静默滞留后无从定位断点)。返回 null = 队首可派发。
   */
  private explainDrainBlockGate(sessionId: string, state: SessionInputState): string | null {
    if (this.queueRestorePromises.has(sessionId)) return 'queue-restore-in-progress';
    if (this.restoreAttempted.has(sessionId) && !this.restoredQueueSessions.has(sessionId))
      return 'queue-restore-failed';
    if (state.pendingQueue.length === 0) return 'queue-empty';
    if (state.pendingQueue[0].origin?.kind === 'orca' && requiresOrcaReportPersistence(state.pendingQueue[0]) && state.orcaReportsStopped) return 'orca-report-stopped';
    if (
      state.queuePaused &&
      !this.pauseBypassInputs.has(state.pendingQueue[0]) &&
      !(state.queuePausedByRestore && (this.restorePauseBypassItems.has(state.pendingQueue[0])
        || this.restoredOrcaReports.has(state.pendingQueue[0])))
    )
      return state.queuePausedByRestore ? 'queue-paused-by-restore' : 'queue-paused';
    // 用户停点: 到这一条为止不再自动派发,后面的条目也不能越队。
    if (state.pendingQueue[0]?.held === true) return 'queue-head-held';
    if (state.queueAbortPending) return 'abort-pending';
    if (state.queueInteractionLocks.length > 0) return 'interaction-lock';
    if (state.steeringQueueClientIds.length > 0) return 'steering-in-flight';
    if (state.recovery) return 'recovery-pending';
    if (this.deps.hasPendingCredentialSwitch?.(sessionId)) return 'credential-switch-gate';
    if (this.isDispatchBoundaryBusy(sessionId, state)) return 'dispatch-boundary-busy';
    const head = state.pendingQueue[0];
    if (!head) return 'queue-empty';
    if (this.getDrainableCompact(sessionId, state)) return 'compact-first';
    if (this.botRouteIdleWaits.get(head)?.() === false) return 'bot-route-busy';
    if (this.botCapabilityRefreshWaits.get(head)?.waiting) return 'bot-capability-refresh';
    if (state.queueEditLocks.includes(head.clientId)) return 'edit-lock';
    return null;
  }

  /** Select only the contiguous prefix that can share one turn without crossing
   * an origin, dispatch settings, hold, edit, restore or compact boundary. */
  private selectDrainBatch(state: SessionInputState, head: AgentInputQueuedMessage): AgentInputQueuedMessage[] {
    const targets = [head];
    const compact = state.pendingCompacts[0];
    const replay = this.replayBatches.get(head);
    if (replay) {
      // Retry copies are never batch candidates by source; only the copies made together join.
      for (const [index, item] of state.pendingQueue.slice(1, 1 + replay.followers.length).entries()) {
        if (item !== replay.followers[index] || item.held || state.queueEditLocks.includes(item.clientId)
          || this.isPendingSessionInputExpired(item)) break;
        if (compact && !compact.waitForClientIds.includes(item.clientId)) break;
        if (state.queuePaused && state.queuePausedByRestore && !this.restoredOrcaReports.has(item)) break;
        targets.push(item);
      }
      return targets;
    }
    const source = queuedTurnBatchSource(head);
    const individuallyDispatched = (item: AgentInputQueuedMessage) =>
      this.localSessionReconnectTargets.has(item) || this.acceptedHistoryReplays.has(item)
      || this.botRouteIdleWaits.has(item) || this.botCapabilityRefreshWaits.has(item)
      || this.remoteAccountFallbackUsed.has(item) || this.priorityInputs.has(item);
    if (!source || individuallyDispatched(head)) return targets;
    for (const item of state.pendingQueue.slice(1)) {
      if (targets.length >= QUEUE_BATCH_MAX_ITEMS || item.held || state.queueEditLocks.includes(item.clientId)
        || this.isPendingSessionInputExpired(item)) break;
      if (compact && !compact.waitForClientIds.includes(item.clientId)) break;
      if (individuallyDispatched(item)) break;
      if (queuedTurnBatchSource(item) !== source || !sameQueueBatchDispatchOptions(head, item)) break;
      if (state.queuePaused && state.queuePausedByRestore && !this.restoredOrcaReports.has(item)) break;
      if (queueBatchTextLength([...targets, item], source) > QUEUE_BATCH_MAX_CHARS) break;
      targets.push(item);
    }
    return targets;
  }

  private restoreBatchRows(state: SessionInputState, items: readonly AgentInputQueuedMessage[]): void {
    for (const item of [...items].reverse()) this.prependQueueHeadIfMissing(state, item);
  }

  /** A row whose write is stored, or still in flight, may exist in history. */
  private mayHoldStoredRow(active: ActiveTurn, member: AgentInputQueuedMessage): boolean {
    return active.batchPersistedClientIds?.has(member.clientId) === true
      || (active.persisting && active.persistingClientId === member.clientId);
  }

  /** The single-input retry copy: dispatched on its own, it supersedes the original row
   * once the vendor accepts it (a row that never landed has nothing to supersede). */
  private storedRowRetryCopy(sessionId: string, member: AgentInputQueuedMessage, confirmedPersisted: boolean): AgentInputQueuedMessage {
    const clientId = crypto.randomUUID();
    const draft: AgentInputQueuedMessage = {
      ...member,
      clientId,
      retrySourceClientId: member.retrySourceClientId ?? member.supersedesUserClientId ?? member.clientId,
      supersedesUserClientId: member.clientId,
      chatMessage: { ...member.chatMessage, clientId, createdAt: new Date().toISOString() },
    };
    // A write still in flight may fail. Do not infer a durable acceptance and
    // waive the original delivery authorization or deadline for such a copy.
    const copy = confirmedPersisted ? acceptTaskActionRecoveryCopy(member, draft) : draft;
    if (confirmedPersisted) {
      delete copy.expiresAtMs;
    } else {
      const guard = taskActionInputGuard(sessionId, member);
      if (guard) bindTaskActionInput(sessionId, copy, guard);
    }
    this.acceptedHistoryReplays.add(copy);
    return copy;
  }

  /** Members that never reached the vendor return to the queue in order, where single
   * dispatch would still hold them: a row that may already be stored as its retry copy,
   * any other member as itself. No stored row is withdrawn. */
  private requeueBatchMembers(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    members: readonly AgentInputQueuedMessage[],
  ): AgentInputQueuedMessage[] {
    const restored = members.map((member) => {
      if (!this.mayHoldStoredRow(active, member)) return member;
      const confirmedPersisted = active.batchPersistedClientIds?.has(member.clientId) === true;
      if (confirmedPersisted) {
        this.notifyUndispatchedUserTurn(sessionId, member, 'cancelled');
      }
      return this.storedRowRetryCopy(sessionId, member, confirmedPersisted);
    });
    this.restoreBatchRows(state, restored);
    return restored;
  }

  /** Before vendor dispatch the head settles as a single input; its followers go back to
   * the queue first, so the active turn no longer stands for them. */
  private splitBatchBeforeDispatch(sessionId: string, state: SessionInputState, active: ActiveTurn, head: AgentInputQueuedMessage): void {
    const followers = active.batchItems?.filter(member => member !== head) ?? [];
    if (!followers.length) return;
    this.persistedBatchFollowers.delete(head);
    const restored = this.requeueBatchMembers(sessionId, state, active, followers);
    // A replay may itself fail after storing some of its rows. Keep ownership
    // on the replacement objects, so abandoning its head cannot leave an
    // automatic follower queued alone (and a preserved attempt can retry it).
    const replay = this.replayBatches.get(head);
    if (replay) {
      const replacements = new Map(followers.map((member, index) => [member, restored[index]!]));
      this.replayBatches.set(head, { ...replay,
        followers: replay.followers.map(member => replacements.get(member) ?? member) });
    }
    active.persisted = active.persisted || active.batchPersistedClientIds?.has(head.clientId) === true;
    active.batchItems = undefined;
    active.replyInputClientIds = undefined;
  }

  /** One member failed its authorization before dispatch. Only that member is discarded;
   * each other member would have been sent on its own, so all of them return to the queue
   * in order and drain continues. */
  private requeueAfterRevokedMember(sessionId: string, state: SessionInputState, active: ActiveTurn, revoked: AgentInputQueuedMessage): boolean {
    const items = active.batchItems;
    if (!items || items.length < 2) return false;
    // Do not leave a startup lease attached to the revoked copy.
    if (state.remoteStartupLease?.clientId === revoked.clientId) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
    state.activeTurn = null;
    this.clearCredentialSwitchWait(state);
    this.persistedBatchFollowers.delete(items[0]!);
    this.requeueBatchMembers(sessionId, state, active, items.filter(item => item !== revoked));
    this.notifyRejectedUserTurn(sessionId, revoked);
    if (this.mayHoldStoredRow(active, revoked)) this.notifyUndispatchedUserTurn(sessionId, revoked, 'cancelled');
    this.deps.onDiscardedQueuedMessage?.(sessionId, revoked);
    state.error = null;
    state.recovery = null;
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'batch-guard-revoked');
    this.deps.onQueueEmptied?.(sessionId);
    return true;
  }

  private getDrainableHead(
    sessionId: string,
    state: SessionInputState,
  ): AgentInputQueuedMessage | null {
    if (this.explainDrainBlockGate(sessionId, state) !== null) return null;
    return state.pendingQueue[0] ?? null;
  }

  private getDrainableCompact(
    sessionId: string,
    state: SessionInputState,
  ): PendingCompactRequest | null {
    if (this.queueRestorePromises.has(sessionId)) return null;
    if (this.restoreAttempted.has(sessionId) && !this.restoredQueueSessions.has(sessionId))
      return null;
    const first = state.pendingCompacts[0];
    if (!first) return null;
    if (first.waitForClientIds.length > 0) return null;
    if (state.queuePaused) return null;
    // 停点在队首时,同一队列里的 /compact 也必须等它被恢复。
    if (state.pendingQueue[0]?.held === true) return null;
    if (state.queueAbortPending) return null;
    if (state.queueInteractionLocks.length > 0) return null;
    if (state.steeringQueueClientIds.length > 0) return null;
    if (state.recovery) return null;
    if (this.deps.hasPendingCredentialSwitch?.(sessionId)) return null;
    if (this.isDispatchBoundaryBusy(sessionId, state)) return null;
    return first;
  }

  private scheduleDrain(sessionId: string, reason: string): void {
    const state = this.getState(sessionId);
    if (state.drainScheduled) return;
    state.drainScheduled = true;
    const scheduledState = state;
    const drainWakeupGeneration = state.drainWakeupGeneration;
    queueMicrotask(() => {
      const latest = this.getState(sessionId);
      if (latest !== scheduledState || latest.drainWakeupGeneration !== drainWakeupGeneration)
        return;
      latest.drainScheduled = false;
      void this.drain(sessionId, reason);
    });
  }

  private cancelScheduledDrain(state: SessionInputState): void {
    if (!state.drainScheduled) return;
    state.drainScheduled = false;
    state.drainWakeupGeneration += 1;
  }

  /** A host note is optional context; building it must never keep the queue head from dispatching. */
  private describeQueueBehindDispatch(
    sessionId: string,
    head: AgentInputQueuedMessage,
  ): string | null {
    try {
      return (
        this.deps.describeQueueBehindDispatch?.(
          sessionId,
          head,
          this.getState(sessionId).pendingQueue,
        ) ?? null
      );
    } catch (error) {
      log.warn('queue note skipped', {
        sessionId,
        clientId: head.clientId,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    }
  }

  private async drain(sessionId: string, reason: string): Promise<void> {
    if (this.deps.mayStartQueuedDispatch?.(sessionId) === false) return;
    const state = this.getState(sessionId);
    const compact = this.getDrainableCompact(sessionId, state);
    if (compact) {
      state.staleLiveIdleSinceMs = null;
      state.pendingCompacts = state.pendingCompacts.slice(1);
      await this.dispatchCompact(sessionId, compact, reason);
      return;
    }
    const drainHead = this.getDrainableHead(sessionId, state);
    if (!drainHead) {
      const hasRunnableWork =
        state.pendingQueue.length > 0 ||
        state.pendingCompacts.some((item) => item.waitForClientIds.length === 0);
      if (
        hasRunnableWork &&
        this.isDispatchBoundaryBusy(sessionId, state) &&
        this.tryReconcileStaleDispatchBoundary(sessionId, state)
      ) {
        this.scheduleDrain(sessionId, 'reconcile-stale-idle');
        return;
      }
      if (hasRunnableWork && state.staleLiveIdleSinceMs != null) {
        this.scheduleSessionRunningRetry(sessionId, 'stale-live-idle-confirm');
      } else if (!hasRunnableWork) {
        state.staleLiveIdleSinceMs = null;
      }
      // #2506 结果级诊断:排队输入被 gate 挡住时留痕(此前零日志,gate-clear
      // 到成功 drain 之间的静默滞留无从定位)。只记 id / 布尔 / 枚举,不记正文;
      // 空队列的例行 drain 不记,避免每次 turn-done 都产生噪音。
      // 级别按 gate 分层(Codex review):turn 运行中排队、恢复暂停、交互锁等
      // 都是**正常态**,每次 drain 尝试都会进这里 —— packaged 默认 info,记
      // info 会让普通排队持续刷日志、淹没真正的异常断点,复现期排障走 DEBUG
      // (工程规范)。只有 queue-restore-failed(快照恢复确已失败,队列滞留到
      // 人工介入,非瞬态)保留 info 常驻观测。
      const gate = this.explainDrainBlockGate(sessionId, state);
      if (gate !== null && gate !== 'queue-empty') {
        const logAt = gate === 'queue-restore-failed' ? log.info : log.debug;
        logAt('drain blocked', {
          sessionId,
          reason,
          gate,
          queueLength: state.pendingQueue.length,
          headClientId: state.pendingQueue[0]?.clientId ?? null,
          queuePaused: state.queuePaused,
          queuePausedByRestore: state.queuePausedByRestore,
          queueRestoreInProgress: this.queueRestorePromises.has(sessionId),
          recoveryKind: state.recovery?.kind ?? null,
          hasActiveTurn: state.activeTurn !== null,
          turnRunning: this.deps.isTurnRunning(sessionId),
          credentialSwitchGate: this.deps.hasPendingCredentialSwitch?.(sessionId) === true,
        });
      }
      this.scheduleExternalTurnRetryIfNeeded(sessionId, state, `drain-blocked:${reason}`);
      return;
    }
    if (this.expirePendingSessionInput(sessionId, drainHead)) return;
    this.botRouteIdleWaits.delete(drainHead);
    const refreshVersion = state.botCapabilityRefreshVersion;
    const items = this.selectDrainBatch(state, drainHead);
    const replay = this.replayBatches.get(drainHead);
    const bypassQueuePause = this.pauseBypassInputs.has(drainHead);
    let head = drainHead;
    for (const item of items) {
      this.pauseBypassInputs.delete(item);
      this.queuedRemoteCompatRefusals.delete(item);
      this.persistedBatchFollowers.delete(item);
    }
    state.staleLiveIdleSinceMs = null;
    state.pendingQueue = state.pendingQueue.slice(items.length);
    if (state.pendingQueue.length === 0 && state.pendingCompacts.length === 0) {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    for (const item of items) this.removePendingCompactWaitClientId(state, item.clientId);
    if (!state.stickyError) {
      state.error = null;
      clearErrorProjectionSignals(state);
    }
    state.recovery = null;
    this.invalidateAbortBoundaryForNewTurn(state);
    const active: ActiveTurn = {
      item: head,
      ...(bypassQueuePause ? { bypassQueuePause } : {}),
      ...(items.length > 1 ? { batchItems: items, batchPersistedClientIds: new Set<string>(),
        replyInputClientIds: items.map(item => item.clientId) } : {}),
      delivery: 'turn',
      messageUuid: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      generation: state.generation,
      clearBoundaryMs: state.clearBoundaryMs,
      persisted: false,
      persisting: false,
      sendStarted: false,
      dispatchLifecycle: 'preparing',
      pendingTerminalEvent: null,
      continuationOwnerClientId: isUiContinuationItem(head) ? head.clientId : null,
      vendorTurnGeneration: null,
    };
    state.activeTurn = active;
    this.emit(sessionId);

    const batchAttempt: QueuedTurnBatchAttempt = { handedToVendor: false, accepted: false };
    let appMessageGuardRejected = false;
    let revokedBatchItem: AgentInputQueuedMessage | undefined;
    const logTaskActionRevocation = (item: AgentInputQueuedMessage, error: unknown, stage: 'pre-check' | 'before-persistence'): boolean => {
      const errorCode = taskActionRevocationCode(error);
      if (!errorCode) return false;
      // Only host-defined codes, never arbitrary error text.
      log.info('discarding revoked task action input before dispatch', {
        sessionId, clientId: item.clientId, reason: errorCode, errorCode, stage,
      });
      return true;
    };
    let sharedSessionReconnectUndispatched = false;
    try {
      // A shared engine turn does not share a grant. Validate each immutable
      // admitted input before screening any row. Missing/restored grants fail
      // closed through taskActionInputGuard, not through source attribution.
      for (const item of [...items]) {
        const guard = taskActionInputGuard(sessionId, item);
        if (!guard) continue;
        const rejection = await guard().then(() => null, (error: unknown) => ({ error }));
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        if (!rejection) continue;
        // An unavailable check is not revocation; ordinary pre-accept handling
        // restores all remaining members in their original order.
        if (!logTaskActionRevocation(item, rejection.error, 'pre-check')) throw rejection.error;
        if (items.length === 1) {
          this.discardRevokedAppInput(sessionId, active, item);
          return;
        }
        items.splice(items.indexOf(item), 1);
        head = items[0]!;
        active.item = head;
        active.replyInputClientIds = items.map(member => member.clientId);
        // A replayed head can hold the startup lease; release it as screening does.
        const revokedState = this.getState(sessionId);
        if (revokedState.remoteStartupLease?.clientId === item.clientId) {
          this.cancelRemoteStartupLease(revokedState, { clearProjection: true });
        }
        this.notifyRejectedUserTurn(sessionId, item);
        this.deps.onDiscardedQueuedMessage?.(sessionId, item);
        this.emit(sessionId);
      }
      // 意识拦截钩(订阅槽①):落库/派发之前问一遍——block 即丢弃本项
      // (不入库不起 turn),通知宿主降级气泡,继续放行后续排队消息;
      // rewrite 用新正文替换 head(送 agent / 落库 / 显示都用它),通知宿主
      // 留痕署名后照常派发。activeTurn 已置位,并发 drain 被挡住,询问期间
      // 不会抢发下一条。
      for (const item of [...items]) {
        if (!item.bypassGhostHooks && this.deps.screenUserMessage) {
          const verdict = await this.deps.screenUserMessage(
            sessionId,
            getAgentFacingText(item),
            item,
          );
          if (!this.isActiveTurnCurrent(sessionId, active)) return;
          if (verdict.action === 'block') {
            items.splice(items.indexOf(item), 1);
            active.item = items[0] ?? null;
            active.replyInputClientIds = items.map(member => member.clientId);
            const blockedState = this.getState(sessionId);
            if (blockedState.remoteStartupLease?.clientId === item.clientId) {
              this.cancelRemoteStartupLease(blockedState, { clearProjection: true });
            }
            this.deps.onUserMessageBlocked?.(sessionId, item, verdict);
            this.notifyRejectedUserTurn(sessionId, item);
            this.deps.onDiscardedQueuedMessage?.(sessionId, item);
            if (items.length === 0) {
              this.getState(sessionId).activeTurn = null;
              this.emit(sessionId);
              this.scheduleDrain(sessionId, 'ghost-hook-blocked');
              return;
            }
            head = items[0]!;
            this.emit(sessionId);
            continue;
          }
          if (verdict.action === 'rewrite') {
            // item 已从 pendingQueue 取出,原地改正文安全:buildMakerUserMessage
            // 读 item.text(送 agent)、persistUserMessage.content 读
            // item.persistedContent(落库)。persistedContent 是 stringifyUserContent
            // 的 JSON 信封(可能携带图片/文件引用与引用块)——必须走 JSON-aware
            // 的 updateQueuedMessageText 只换其中 text 字段;整体覆写会把带附件
            // 消息的落库内容毁成纯文本(重开会话后附件 chip / 引用全部丢失)。
            const originalText = item.text;
            const rewritten = updateQueuedMessageText(item, verdict.text);
            Object.assign(item, rewritten);
            this.localSessionReconnectTargets.delete(item);
            if (!rewritten.sessionRefs) delete item.sessionRefs;
            if (!rewritten.trustedSessionReferenceContexts)
              delete item.trustedSessionReferenceContexts;
            if (!rewritten.sessionReferencesRequireTrustedSnapshot) {
              delete item.sessionReferencesRequireTrustedSnapshot;
            }
            delete item.agentReferences;
            revokeTrustedDesktopQueuedOrigin(item);
            this.deps.onUserMessageRewritten?.(sessionId, item, {
              ghostId: verdict.ghostId,
              ghostName: verdict.ghostName,
              text: verdict.text,
              originalText,
            });
          }
        }
        if (this.deps.refreshAgentReferencesBeforeDispatch) {
          await this.deps.refreshAgentReferencesBeforeDispatch(item);
          if (!this.isActiveTurnCurrent(sessionId, active)) return;
        }
      }
      head = items[0]!;
      // A replayed batch keeps the source it was first sent with; its copies carry retry marks.
      const screenedSource = replay?.source ?? queuedTurnBatchSource(head);
      const boundary = replay ? -1 : items.findIndex((item, index) => index > 0 &&
        (!screenedSource || queuedTurnBatchSource(item) !== screenedSource || !sameQueueBatchDispatchOptions(head, item)));
      if (boundary > 0) {
        this.restoreBatchRows(state, items.splice(boundary));
        active.replyInputClientIds = items.map(item => item.clientId);
        this.emit(sessionId);
      }
      const sdkSessionId = await this.deps.getSdkSessionId(sessionId).catch(() => undefined);
      if (!this.isActiveTurnCurrent(sessionId, active)) return;
      const makerMessages = new Map<AgentInputQueuedMessage, AgentInputMakerMessage>();
      for (const item of items) {
        const referenceContexts = await this.resolveReferenceContexts(item);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
        item.persistedContent = attachSessionReferenceMetadata(item.persistedContent, referenceContexts);
        const message = buildMakerUserMessage(item, referenceContexts, {
          sendToSession: this.deps.sendToSessionHint?.(sessionId, 'send'),
          sessionRead: this.deps.sessionReadHint?.(sessionId, 'send'),
        });
        makerMessages.set(item, this.restoredUnconfirmedBatch.has(item)
          ? appendNoteToMakerUserMessage(message, orcaDuplicateNotice(item)) : message);
      }
      for (let i = 1; i < items.length; i++) {
        const candidate = combineQueuedTurnMessages(items.slice(0, i + 1).map(item => makerMessages.get(item)!),
          screenedSource);
        const content = typeof candidate === 'string' ? candidate : candidate.content;
        const chars = typeof content === 'string' ? content.length
          : content.reduce((sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0), 0);
        if (chars > QUEUE_BATCH_MAX_CHARS) {
          const remainder = items.splice(i);
          this.restoreBatchRows(state, remainder);
          for (const item of remainder) makerMessages.delete(item);
          active.replyInputClientIds = items.map(item => item.clientId);
          this.emit(sessionId);
          break;
        }
      }
      const reports = items.filter(requiresOrcaReportPersistence);
      const journalBatch = !!this.deps.awaitQueuePersistence && items.every(item => item.origin?.kind === 'orca')
        && (items.length > 1 || items.some(item => this.orcaBatchDispatch.has(item)));
      if (journalBatch) {
        for (const item of items) {
          if (!this.restoredUnconfirmedBatch.has(item)) this.orcaBatchDispatch.set(item, 'preparing');
        }
      }
      if (reports.length || journalBatch) {
        // Every durable report must independently fence an uncertain attempt.
        for (const item of reports) if (item.orcaReportDelivery) item.orcaReportDelivery.recoveryBlocked = true;
        this.maybePersistQueueSnapshot(sessionId);
        if (reports.some(item => item.orcaReportDeliveryFence || item.mergedDeliveryClientIds?.length)
          && !this.deps.awaitQueuePersistence) throw new Error('Durable input is unavailable');
        await this.deps.awaitQueuePersistence?.(sessionId);
        if (!this.isActiveTurnCurrent(sessionId, active)) return;
      }
      const combinedMessage = combineQueuedTurnMessages([...makerMessages.values()],
        screenedSource);
      // A mixed-sender batch has no single sender for the Queue note to refer to.
      // Use a note-only copy so pending reports name their actual sender instead
      // of saying "same sender"; never change the stored or replayed origins.
      const headOrigin = head.origin;
      const noteHead = screenedSource === 'orca-worker-report' && headOrigin?.kind === 'orca'
        && items.some(item => item.origin?.kind !== 'orca' || item.origin.senderSessionId !== headOrigin.senderSessionId)
        ? { ...head, origin: { ...headOrigin, senderSessionId: undefined } }
        : head;
      const wireUserMessage = appendNoteToMakerUserMessage(
        appendNoteToMakerUserMessage(combinedMessage, this.reconnectRecoveryNotes.get(head)),
        this.describeQueueBehindDispatch(sessionId, noteHead),
      );
      active.sendStarted = true;
      active.dispatchLifecycle = 'sending';
      // Freeze side-effect timestamps before entering vendor code. A dispatch
      // may synchronously emit the new turn's started marker before it returns;
      // post-dispatch acknowledgements must remain older than that marker.
      const preVendorDispatchAt = Math.max(0, Date.now() - 1);
      const appMessageGuard = queuedAppMessageGuard(head);
      const taskActionGuards = items.map(item => ({ item, guard: taskActionInputGuard(sessionId, item) }));
      const orcaGuard = head.origin?.kind === 'orca' ? this.deps.assertQueuedOrcaAuthority : undefined;
      const reconnectTarget = this.localSessionReconnectTargets.get(head);
      const reconnectRecovery = this.manualUiInputs.has(head) || reconnectTarget ? new AbortController() : undefined;
      let sessionInputAccepted = false;
      active.reconnectRecovery = reconnectRecovery;
      // Acceptance releases the queue bridge's registration. Capture the run
      // signal now so a later cancellation can still fence the replacement.
      const schedulerRunSignal = reconnectRecovery && head.origin?.kind === 'scheduler'
        ? this.deps.getSchedulerRunSignal?.(sessionId, head)
        : undefined;
      const routeAtSend = state.queuedRoute;
      const persistRow = (item: AgentInputQueuedMessage): NonNullable<AgentInputSendOpts['persistUserMessage']> => ({
          // Explicit capture (including undefined) prevents the aggregate wire
          // review text from silently becoming this row's authorization.
          [AUTO_REVIEW_SOURCE_CONTENT]: typeof item.autoReviewUserText === 'string' ? item.autoReviewUserText : undefined,
          ...(typeof item.autoReviewUserText === 'object' ? { [FORWARDED_REQUEST_RECEIPT]: item.autoReviewUserText } : {}),
          ...(item.botTaskCoordination ? { botTaskCoordination: item.botTaskCoordination } : {}),
          ...(item.sharedTaskAuthor ? { sharedTaskAuthor: item.sharedTaskAuthor } : {}),
          ...(item.silent ? { silentInput: true as const } : {}),
          ...(item.sourcePlugin ? { sourcePlugin: item.sourcePlugin } : {}),
          clientId: item.clientId,
          content: item.persistedContent,
          agentFacingWireContent: makerMessages.get(item),
          sdkSessionId,
          delivery: active.delivery,
          expectedClearBoundaryMs: active.clearBoundaryMs,
          expectedInputGeneration: active.generation,
          // 自动续跑标记必须一路透到落库:renderer 靠 agentMeta.autoResume 隐藏气泡,
          // host 靠它跳过额度充值(见 AgentInputQueuedMessage.autoResume)。
          ...(item.autoResume ? { autoResume: true } : {}),
          ...(item.autoResume && item.retrySourceClientId && item.originalSyntheticTrigger !== 'continue'
            ? { automaticReplaySourceClientId: item.retrySourceClientId } : {}),
          ...(item.autoResumeInfo ? { autoResumeInfo: item.autoResumeInfo } : {}),
          ...(item.recoveryCheckpoint ? { recoveryCheckpoint: item.recoveryCheckpoint } : {}),
          ...(item.origin ? { origin: item.origin } : {}),
          shouldBroadcast: () => this.isTurnGenerationCurrent(sessionId, active),
          onPersisting: () => {
            this.notifyUserMessagePersisting(sessionId, item);
            if (this.isTurnGenerationCurrent(sessionId, active)) {
              active.persisting = true;
              active.persistingClientId = item.clientId;
            }
          },
          onPersisted: async (signal) => {
            // The DB row already owns any staged attachment references. This
            // callback intentionally runs before generation checks: a clear
            // or Stop may win the pre-vendor race after persistence, but it
            // must not delete media that the durable row now references.
            const firstAcceptance = !reconnectTarget || !sessionInputAccepted;
            if (firstAcceptance) this.notifyUserMessagePersisted(sessionId, item);
            if (this.isTurnGenerationCurrent(sessionId, active)) {
              active.batchPersistedClientIds?.add(item.clientId);
              active.persisted = !active.batchItems || active.batchItems.every(member =>
                active.batchPersistedClientIds?.has(member.clientId));
              if (active.batchItems && screenedSource) {
                this.persistedBatchFollowers.set(head, { source: screenedSource, followers: active.batchItems.filter(member =>
                  member !== head && active.batchPersistedClientIds?.has(member.clientId)) });
              }
              active.persisting = false;
              active.persistingClientId = undefined;
              active.dispatchLifecycle = 'awaiting-dispatch-hooks';
            }
            if (firstAcceptance && this.isTurnGenerationCurrent(sessionId, active)) {
              this.notifyUserMessageQueryable(sessionId, item);
              // 跨过 DB 持久化边界即刻收窄快照:此后崩溃属 interrupted-turn
              // 辖区,若等到下一次 emit(turn done)才写,长 turn 内崩溃会把
              // 已送达的消息二次恢复(issue #761)。
              this.maybePersistQueueSnapshot(sessionId);
            }
            const beforeRecoveryDispatch = this.pendingAutoResumeRecoveries.get(item.clientId)?.beforeDispatch;
            if (beforeRecoveryDispatch) await beforeRecoveryDispatch();
            if (item === head) await this.deps.beforeDispatchUserTurn?.(sessionId, item, signal ?? this.getInputAbortSignal(sessionId, active.generation));
            if (!this.isActiveTurnCurrent(sessionId, active)) {
              throw new Error(
                '[SEND_CANCELLED_BEFORE_DISPATCH] User turn was cancelled before vendor dispatch',
              );
            }
            // host 把排队 orca 消息的 accepted 副作用挂在这个 hook 上(置 running /
            // autoBridgePending), 必须 await 完才能放行 vendor turn —— fire-and-forget
            // 会让快 worker 在状态可见前结束 turn, 桥接被 turn-end handler 误跳过。
            if (firstAcceptance) {
              if (this.restoredQueueItems.has(item)) {
                await this.deps.onAcceptedQueuedMessage?.(sessionId, item, true);
              } else {
                await this.deps.onAcceptedQueuedMessage?.(sessionId, item);
              }
              sessionInputAccepted = true;
            }
            if (item.origin?.kind === 'scheduler') active.schedulerAccepted = true;
            if (!this.isActiveTurnCurrent(sessionId, active)) {
              throw new Error(
                '[SEND_CANCELLED_BEFORE_DISPATCH] User turn was cancelled before vendor dispatch',
              );
            }
            if (active.persisted && journalBatch) {
              // All per-row hooks have completed. The vendor can now receive the
              // whole batch after this durable boundary, even if its ACK is lost.
              for (const member of items) this.orcaBatchDispatch.set(member, 'unconfirmed');
              this.maybePersistQueueSnapshot(sessionId);
              await this.deps.awaitQueuePersistence!(sessionId);
              if (!this.isActiveTurnCurrent(sessionId, active)) throw new Error('[SEND_CANCELLED_BEFORE_DISPATCH]');
            }
            if (active.persisted) active.dispatchLifecycle = 'sending';
          },
          onPersistFailed: () => {
            this.notifyUserMessagePersistenceFailed(sessionId, item, {
              retainForRetry: true,
            });
          },
        });
      let attachedStartupRemainingMs = false;
      if (state.remoteStartupLease) {
        if (state.remoteStartupLease.clientId !== head.clientId) {
          this.cancelRemoteStartupLease(state);
        } else if (head.createOpts && typeof head.createOpts === 'object') {
          const remainingMs = Math.max(0, state.remoteStartupLease.deadlineAt - this.remoteStartupNow());
          attachStartupRecoveryRemainingMs(head.createOpts, remainingMs);
          attachedStartupRemainingMs = true;
        }
      }
      const clearAttachedStartupRemainingMs = (): void => {
        if (attachedStartupRemainingMs && head.createOpts) {
          clearStartupRecoveryRemainingMs(head.createOpts);
          attachedStartupRemainingMs = false;
        }
      };
      const result = await this.deps.sendToAgent(sessionId, wireUserMessage, head.createOpts, {
        ...(this.acceptedHistoryReplays.has(head) ? { [ACCEPTED_ATTACHMENT_REPLAY]: true as const } : {}),
        ...(appMessageGuard || taskActionGuards.some(({ guard }) => guard) || orcaGuard ? { [MCP_APP_MESSAGE_GUARD]: async () => {
          try {
            await appMessageGuard?.();
          } catch (error) {
            appMessageGuardRejected = true;
            throw error;
          }
          for (const item of items) {
            try {
              await orcaGuard?.(sessionId, item);
            } catch (error) {
              if (isIpcError(error) && (error.code === 'PERMISSION_DENIED' || error.code === 'UNSUPPORTED_CAPABILITY')) {
                appMessageGuardRejected = true;
                revokedBatchItem = item;
              }
              throw error;
            }
          }
          // A task action is judged until its row is persisted. Afterwards a refusal could only
          // leave a user row with a failed reply, and a queued task action cannot be retried (its
          // guard is bound to the original clientId), so the message is delivered instead.
          if (active.persisted) return;
          for (const { item, guard } of taskActionGuards) {
            try {
              await guard?.();
            } catch (error) {
              // The composed input still includes this row. Do not hand any of
              // it to the vendor; remove only the revoked row and rebuild.
              if (logTaskActionRevocation(item, error, 'before-persistence')) {
                appMessageGuardRejected = true;
                revokedBatchItem = item;
              }
              throw error;
            }
          }
        } } : {}),
        ...(head.supersedesUserClientId ? { retryUserClientId: head.supersedesUserClientId } : {}),
        [TELEGRAM_QUESTION_ORIGIN]: telegramQuestionAnswerOrigin(head),
        [HOST_WAKE_ROUTE]: items.length === 1 ? hostWakeRouteOf(head) : undefined,
        [ASYNC_QUESTION_ANSWER]: head.clientId.startsWith('question-reply:') ? true : undefined,
        [AUTO_REVIEW_SOURCE_CONTENT]: items.map(queuedAutoReviewText).filter(Boolean).join('\n\n'),
        ...(head.directSessionRecovery ? {
          directSessionRecovery: head.directSessionRecovery,
          [AUTO_REVIEW_USER_INTENT]: '',
        } : {}),
        ...(verifiedOwnerRequestText(head.autoReviewUserText) !== undefined
          ? { [AUTO_REVIEW_USER_INTENT]: verifiedOwnerRequestText(head.autoReviewUserText) } : {}),
        ...(head.autoReviewUserText && typeof head.autoReviewUserText === 'object' && head.autoReviewUserText.kind === 'delegated-continuation'
          ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } : {}),
        messageUuid: active.messageUuid,
        userName: head.userName,
        ...(head.toolsDisabled === true ? { toolsDisabled: true } : {}),
        ...(head.feishuCardReply && head.text === head.persistedContent && !head.files?.length &&
          !head.sessionRefs?.length && !head.mentions?.length && !head.agentReferences?.length &&
          !head.contextFiles?.length && !head.mergedDeliveryClientIds?.length && { [FEISHU_CARD_REPLY]: head.feishuCardReply }),
        ...(head.feishuGuestScope && { feishuGuestScope: head.feishuGuestScope }),
        throwOnStartFailure: true,
        onVendorTurnReserved: (generation) =>
          this.captureReservedVendorGeneration(sessionId, active, generation),
        ...(reconnectRecovery ? { reconnectRecovery: {
          signal: reconnectRecovery.signal,
          ...(reconnectTarget ? {
            canCapture: (session: object) => session === reconnectTarget && reconnectTarget.hasReclaimedSharedRun(),
            onUndispatchedFailure: () => { sharedSessionReconnectUndispatched = true; },
          } : {}),
          schedulerRunSignal,
          wasStopped: () => active.stopped === true,
          isCurrent: () => !reconnectRecovery.signal.aborted && !schedulerRunSignal?.aborted
            && this.isActiveTurnCurrent(sessionId, active),
        } } : {}),
        onUndispatchedRetry: () => {
          if (!this.isActiveTurnCurrent(sessionId, active)) return;
          // A final guard can reject after onPersisted prepared file snapshots.
          // Pair that attempt before another onPersisted reserves a baseline.
          if (active.persisted) this.deps.onRetryUndispatchedUserTurn?.(sessionId, head);
          // The old provider reservation has ended without dispatch. Stop must
          // cancel this preparation even though persistence/hooks already ran.
          active.dispatchLifecycle = 'awaiting-dispatch-hooks';
          active.vendorTurnGeneration = null;
        },
        ...(head.autoResume && typeof head.autoResumeInfo?.sessionTotal === 'number'
          ? { turnAttemptToken: head.autoResumeInfo.sessionTotal }
          : {}),
        signal: this.getInputAbortSignal(sessionId, active.generation),
        expectedClearBoundaryMs: active.clearBoundaryMs,
        expectedInputGeneration: active.generation,
        ...(head.origin?.kind === 'scheduler' ? { origin: head.origin } : {}),
        // 手机来源透传到 send 事务:drain 已脱离入队时的 async context。
        ...(head.fromMobileClient ? { fromMobileClient: true } : {}),
        ...(head.uiLanguage ? { uiLanguage: head.uiLanguage } : {}),
        ...(head.classicalStyle ? { classicalStyle: head.classicalStyle } : {}),
        ...(head.fromDeviceLinkClient ? { fromDeviceLinkClient: true } : {}),
        ...(head.sourceDevice ? { sourceDevice: head.sourceDevice } : {}),
        persistUserMessage: persistRow(head),
        ...(items.length > 1 ? { [QUEUED_TURN_BATCH]: items.slice(1).map(persistRow), [QUEUED_TURN_BATCH_ATTEMPT]: batchAttempt } : {}),
      });
      clearAttachedStartupRemainingMs();
      if (this.discardOnStaleActiveTurn(sessionId, active, isSendDispatched(result))) return;
      active.persisting = false;
      if (!isSendDispatched(result)) {
        if (items.length > 1 && !appMessageGuardRejected) {
          if (!state.orcaReportsStopped && (isSessionRunningSendFailure(result) || isCredentialSwitchBusySendFailure(result))) {
            for (const item of items) if (item.orcaReportDelivery) delete item.orcaReportDelivery.recoveryBlocked;
          }
          // A proven pre-vendor failure: followers return to the queue, the head settles alone.
          this.splitBatchBeforeDispatch(sessionId, state, active, head);
        }
        if (appMessageGuardRejected) {
          if (revokedBatchItem && this.requeueAfterRevokedMember(sessionId, state, active, revokedBatchItem)) return;
          this.discardRevokedAppInput(sessionId, active, revokedBatchItem ?? head);
          return;
        }
        const rewound = await this.rewindSchedulerPreparationFailure(sessionId, active, head, result);
        if (this.discardOnStaleActiveTurn(sessionId, active)) return;
        this.handleSendNotDispatched(
          sessionId, active, head, result, rewound, schedulerRunSignal?.aborted,
          routeAtSend === state.queuedRoute,
        );
        return;
      }
      for (const item of items) this.orcaBatchDispatch.delete(item);
      this.markActiveTurnDispatched(sessionId, active);
      if (journalBatch) this.maybePersistQueueSnapshot(sessionId);
      // 派发成功 = 凭证切换等待与启动重启恢复租约(若有)统一结束。
      const dispatchedState = this.getState(sessionId);
      this.clearCredentialSwitchWait(dispatchedState);
      this.cancelRemoteStartupLease(dispatchedState);
      this.notifyFreshManualInputDispatched(sessionId, head);
      // vendor dispatch 已不可逆：此时再 durable-ack 旧中断。onAccepted 仍可能
      // cancelled-before-dispatch，过早 ack 会在无新 started 时抹掉中断提示。
      for (const item of items) {
        try {
          await this.deps.onDispatchedUserTurn?.(sessionId, item, preVendorDispatchAt);
        } catch (err) {
          log.warn('onDispatchedUserTurn failed', {
            sessionId,
            clientId: item.clientId,
            error: errorMessage(err),
          });
        }
      }
      this.commitAutoResumeDispatch(sessionId, head);
      // retry-supersede:克隆重发行既落库又真正派发出去了,被取代的旧 user 行从此
      // 冗余,软删它(连同其后的 error 行)。落在这里而不是 onPersisted 里:落库到
      // 派发之间还夹着 beforeDispatch / onAccepted 两个 hook,期间停止或关闭会话会走
      // cancelled-before-dispatch —— 那时若已软删,历史里只剩一条从未送达模型的克隆
      // 消息,原失败的 error 行连同它上面的「重试」入口一起消失(与上面 durable-ack
      // 同一个「派发已不可逆才动持久化状态」的边界理由)。
      // await 而非 fire-and-forget:软删先落库再继续推进本 turn,把"克隆已落库、旧行
      // 还在"的窗口压到最小。软删失败(或崩在这个窗口里)只退回"显示两条"的旧观感,
      // 文本已经保存在克隆行里,用户的消息不会丢。
      // 重放的批次里每个克隆各自取代自己的旧行。
      for (const item of items) {
        if (!item.supersedesUserClientId) continue;
        const supersededUserClientId = item.supersedesUserClientId;
        try {
          await this.deps.supersedeRetriedUserTurn?.(sessionId, {
            supersededUserClientId,
            retryUserClientId: item.clientId,
          });
        } catch (err) {
          log.warn('supersedeRetriedUserTurn failed', {
            sessionId,
            supersededUserClientId,
            retryUserClientId: item.clientId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      if (active.pendingTerminalEvent) {
        this.settlePendingTerminalEventAfterPersist(sessionId, active);
        return;
      }
      this.emit(sessionId);
    } catch (err) {
      if (head.createOpts && typeof head.createOpts === 'object') {
        clearStartupRecoveryRemainingMs(head.createOpts);
      }
      const caughtState = this.states.get(sessionId);
      if (caughtState?.remoteStartupLease?.clientId === head.clientId) {
        this.cancelRemoteStartupLease(caughtState, { clearProjection: true });
      }
      if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      const deliveryUncertain = queuedBatchDeliveryUncertain(batchAttempt, err);
      if (items.length > 1 && !deliveryUncertain && !appMessageGuardRejected) {
        if (!state.orcaReportsStopped && isSessionRunningError(err)) {
          for (const item of items) if (item.orcaReportDelivery) delete item.orcaReportDelivery.recoveryBlocked;
        }
        // Known undelivered: followers return to the queue, the head settles alone.
        this.splitBatchBeforeDispatch(sessionId, state, active, head);
      }
      if (appMessageGuardRejected) {
        if (revokedBatchItem && this.requeueAfterRevokedMember(sessionId, state, active, revokedBatchItem)) return;
        this.discardRevokedAppInput(sessionId, active, revokedBatchItem ?? head);
        return;
      }
      // 派发 / 落库失败(含 SESSION_RUNNING 让位):暂存的 error 候选到此作废,补落它的行。
      // 放在分支之前 —— 三条出口都不会再走到接管决策。
      this.discardDeferredResumableCandidate(sessionId, active);
      const latest = this.getState(sessionId);
      const reconnectSignal = active.reconnectRecovery?.signal;
      if (reconnectSignal?.aborted && err === reconnectSignal.reason) {
        latest.activeTurn = null;
        this.notifyUndispatchedUserTurn(sessionId, head, 'cancelled');
        this.emit(sessionId);
        this.scheduleDrain(sessionId, 'shared-reconnect-superseded');
        this.deps.onQueueEmptied?.(sessionId);
        return;
      }
      if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, err)) {
        return;
      }
      if (items.length > 1 && deliveryUncertain && !active.persisted) {
        // No automatic retry may inject a possibly delivered suffix.
        for (const item of items) this.notifyRejectedUserTurn(sessionId, item);
        latest.activeTurn = null;
        latest.error = errorMessage(err);
        clearErrorProjectionSignals(latest);
        latest.recovery = null;
        this.emit(sessionId);
        return;
      }
      if (!active.persisted) {
        const moveBlock = !deliveryUncertain && !head.autoResume && taskMoveBlockFromRejection(errorMessage(err));
        if (head.origin?.kind === 'scheduler' && (err instanceof SchedulerQueuedPreparationError || moveBlock)) {
          // The scheduler already settled this run as failed. Do not restore its
          // prompt without the one-shot route/window preparation it required.
          latest.activeTurn = null;
          this.clearCredentialSwitchWait(latest);
          this.notifyRejectedUserTurn(sessionId, head);
          if (moveBlock) this.notifyPersistedSendRejected(sessionId, moveBlock.message, head);
          this.deps.onDiscardedQueuedMessage?.(sessionId, head);
          this.emit(sessionId);
          this.scheduleDrain(sessionId, 'scheduler-preparation-failed');
          this.deps.onQueueEmptied?.(sessionId);
          return;
        }
        if (isSessionRunningError(err)) {
          this.deferQueueHeadAfterSessionRunning(
            sessionId,
            active,
            head,
            reason,
            errorMessage(err),
          );
          return;
        }
        if (head.autoResume) {
          if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, err)) {
            return;
          }
          latest.activeTurn = null;
          this.discardAutoResumeBeforeDispatch(sessionId, head);
          this.maybeNotifyNetworkRecoverableAfterAutoResumeDiscard(
            sessionId,
            errorMessage(err),
            parseAgentErrorCode(errorMessage(err))?.code,
          );
          this.emit(sessionId);
          this.deps.onQueueEmptied?.(sessionId);
          return;
        }
        if (err instanceof BotRouteWaitingForIdleError && !isAutomaticInputOriginKind(head.origin?.kind)) {
          latest.activeTurn = null;
          this.prependQueueHeadIfMissing(latest, head);
          this.clearCredentialSwitchWait(latest);
          this.botRouteIdleWaits.set(head, err.isIdle);
          this.emit(sessionId);
          // Idle may have arrived while the rejected admission was unwinding.
          this.onBotRouteIdleBoundary(sessionId);
          return;
        }
        if (err instanceof BotCapabilityRefreshDeferredError && !isAutomaticInputOriginKind(head.origin?.kind)) {
          latest.activeTurn = null;
          this.prependQueueHeadIfMissing(latest, head);
          this.clearCredentialSwitchWait(latest);
          this.deferQueueHeadForBotCapabilityRefresh(sessionId, latest, head, refreshVersion);
          this.emit(sessionId);
          return;
        }
        latest.activeTurn = null;
        this.prependQueueHeadIfMissing(latest, head);
        this.clearCredentialSwitchWait(latest);
        latest.error = errorMessage(err);
        clearErrorProjectionSignals(latest);
        latest.stickyError = null;
        latest.recovery = { kind: 'queue-head', clientId: head.clientId };
        if (err instanceof RemoteAccountReadUnavailable && this.manualUiInputs.has(head) && !isAutomaticOriginItem(head)
          && !head.sourcePlugin && !head.botTaskCoordination) {
          const recovery = latest.recovery;
          this.accountWaits.set(recovery, err.deviceId);
          latest.error = null;
          if (!this.remoteAccountFallbackUsed.has(head)) {
            this.remoteAccountFallbackUsed.add(head);
            const timer = setTimeout(() => this.resumeAccountWait(sessionId, recovery), 10_000);
            timer.unref?.();
          }
          this.emit(sessionId);
          return;
        }
        log.warn('pre-accept send failed; restored queue head', {
          sessionId,
          clientId: head.clientId,
          reason,
          error: latest.error,
        });
        if (err instanceof ProviderGroupUsageLimitError) {
          const usageSignals = {
            usageLimit: true,
            providerGroupUsageLimit: err.limit,
            ...(err.limit.resetAtMs === null ? {} : { usageResetAt: err.limit.resetAtMs }),
          };
          // model-groups.md §4.1/§4.4：供应商里的账号都撞了上限是「换来源」，智能路由托管的任务启动前就被拒时
          // 立即换到路由里下一个来源并重发这条队首(与启动失败同一条接管)；路由也换不动时由接管交回额度等待。
          const startupSignals = { ...usageSignals, reason: 'LAZY_CREATE_FAILED' };
          const takeover = !latest.queueAbortPending && !latest.autoResumePending
            && this.isResumableTurnErrorCandidate(sessionId, latest.error ?? undefined, startupSignals, head)
            ? this.notifyResumableTurnError(sessionId, head, latest.error ?? undefined, startupSignals, false)
            : null;
          if (takeover) {
            latest.autoResumePending = takeover;
            latest.autoResumeAttemptToken = takeover.sessionTotal;
          } else {
            this.notifyRejectedUserTurn(sessionId, head);
            this.notifyUsageLimitedTurnError(sessionId, head, latest.error ?? undefined, usageSignals);
          }
        } else {
          this.notifyRejectedUserTurn(sessionId, head);
        }
        this.recoverOrcaReportPreparation(sessionId, latest, head, err);
        this.emit(sessionId);
        if (
          !latest.queueAbortPending &&
          !latest.autoResumePending &&
          !isUsageLimitCandidateCurrent(latest) &&
          !isNetworkRecoveryCandidateCurrent(latest)
        ) {
          const parsedCode = parseAgentErrorCode(latest.error ?? '')?.code;
          this.notifyNetworkRecoverableError(
            sessionId,
            head,
            latest.error ?? undefined,
            parsedCode ? { code: parsedCode, reason: parsedCode } : undefined,
            true,
          );
        }
        return;
      }
      if (head.autoResume) {
        this.settlePersistedAutoResumeSendFailure(sessionId, latest, head, err);
        return;
      }
      const rewound = await this.rewindSchedulerPreparationFailure(sessionId, active, head, err);
      if (this.discardOnStaleActiveTurn(sessionId, active)) return;
      latest.error = rewound ? null : errorMessage(err);
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      // Manual retries must not replay a closed scheduler run. Only an approved
      // automatic takeover below may retain this run's input.
      // This cross-task input would have failed its direct send. Keep the
      // durable error without holding later inputs behind a manual retry.
      const schedulerOrigin = this.setActiveTurnRecovery(
        latest, sharedSessionReconnectUndispatched ? null : head, { persistedFailure: !rewound },
      ) === 'dropped-scheduler';
      // 已落库的派发失败必须立刻放开边界。否则 coordinator 会一直占着 activeTurn,
      // 下一轮被 dispatch-boundary-busy 挡住,界面上只剩用户气泡、没有红条、也不能重试。
      latest.activeTurn = null;
      const recovering = !rewound && this.recoverPersistedSchedulerPreparation(sessionId, latest, active, head, errorMessage(err), err);
      for (const item of items) {
        this.notifyRejectedUserTurn(sessionId, item);
        this.notifyUndispatchedUserTurn(sessionId, item, 'failed', errorMessage(err));
      }
      if (!rewound) {
        this.persistTerminalSendError(sessionId, errorMessage(err), recovering ? latest.autoResumeAttemptToken ?? undefined : undefined);
        this.notifyPersistedSendRejected(sessionId, errorMessage(err), head, recovering);
      }
      this.emit(sessionId);
      if (
        !rewound &&
        !recovering &&
        !latest.queueAbortPending &&
        !latest.autoResumePending &&
        !isUsageLimitCandidateCurrent(latest) &&
        !isNetworkRecoveryCandidateCurrent(latest) &&
        latest.recovery?.kind === 'active-turn'
      ) {
        const parsedCode = parseAgentErrorCode(latest.error ?? '')?.code;
        this.notifyNetworkRecoverableError(
          sessionId,
          head,
          latest.error ?? undefined,
          parsedCode ? { code: parsedCode, reason: parsedCode } : undefined,
          false,
        );
      }
      // 派发边界刚刚放开,队里可能还压着别的消息 —— 用户那条路靠 clearError 顺带唤醒,
      // scheduler 这条没有人点,必须自己唤一次。
      if (sharedSessionReconnectUndispatched) this.scheduleDrain(sessionId, 'shared-reconnect-undispatched');
      else if (schedulerOrigin && !recovering) this.scheduleDrain(sessionId, 'scheduler-prompt-cancelled');
      // Thread 3 fix: item was removed from the queue by drain but not put back
      // (persisted path). If no other work is pending, any deferred completion must
      // be replayed now; otherwise Agent Island stays in "running" indefinitely.
      this.deps.onQueueEmptied?.(sessionId);
    } finally {
      // A failed preparation must not label a later manual retry as automatic.
      // Hidden continuation items retain their existing recovery metadata.
      if (!active.persisted && !head.autoResume) delete head.autoResumeInfo;
    }
  }

  /** A failed live View grant cannot become valid again by retrying this item. */
  private discardRevokedAppInput(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
  ): void {
    const state = this.getState(sessionId);
    this.discardDeferredResumableCandidate(sessionId, active);
    state.activeTurn = null;
    this.clearCredentialSwitchWait(state);
    if (state.remoteStartupLease?.clientId === item.clientId) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
    this.notifyRejectedUserTurn(sessionId, item);
    if (active.persisted) {
      this.notifyUndispatchedUserTurn(sessionId, item, 'failed');
    } else {
      this.deps.onDiscardedQueuedMessage?.(sessionId, item);
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'mcp-app-grant-revoked');
    this.deps.onQueueEmptied?.(sessionId);
  }

  /** Only proven preparation rejection can erase a scheduled continuation row.
   * The coordinator owns its clientId even when dispatch beats enqueue's return.
   * Unknown vendor outcomes and interactive messages keep their existing history.
   * The row is deleted, not tombstoned: a deferring routine would otherwise leave one hidden copy per attempt.
   */
  private async rewindSchedulerPreparationFailure(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    outcome: unknown,
  ): Promise<boolean> {
    if (!active.persisted || !isSchedulerManagedInput(item)
      || !this.deps.rewindPersistedUserMessageAfterClear
      || isTurnDispatchUnconfirmedError(outcome)) return false;
    const failure = outcome as { kind?: string; reason?: string; code?: string; message?: string } | null;
    const cancelled = failure?.kind === 'session-dispatch'
      && failure.reason === 'cancelled-before-dispatch';
    const message = failure?.message ?? errorMessage(outcome);
    const preparationRejected = cancelled
      || message.startsWith('[SEND_CANCELLED_BEFORE_DISPATCH]')
      || (message.includes('Scheduled task modes changed before vendor dispatch')
        && (failure?.code === 'PRECONDITION_FAILED' || message.includes('[PRECONDITION_FAILED]')));
    if (!preparationRejected) return false;
    try {
      await this.deps.rewindPersistedUserMessageAfterClear(sessionId, item.clientId, { discard: true });
      return true;
    } catch (err) {
      log.warn('scheduled preparation rollback failed; retaining failure presentation', {
        sessionId, clientId: item.clientId, error: errorMessage(err),
      });
      return false;
    }
  }

  private recoverOrcaReportPreparation(
    sessionId: string, state: SessionInputState, item: AgentInputQueuedMessage, failure: unknown,
  ): void {
    if (!item.orcaReportDelivery) return;
    item.orcaReportDelivery.recoveryBlocked = true;
    if (isTurnDispatchUnconfirmedError(failure)) return;
    const takeover = this.notifyResumableTurnError(sessionId, item, state.error ?? undefined,
      { reason: 'orca-report-preparation' }, false);
    if (takeover) {
      delete item.orcaReportDelivery.recoveryBlocked;
      state.autoResumePending = takeover;
      state.autoResumeAttemptToken = takeover.sessionTotal;
    }
  }

  private handleSendNotDispatched(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    result: AgentInputSendFailure,
    rewoundScheduler = false,
    schedulerRunCancelled = false,
    routeUnchanged = false,
  ): void {
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    // 这条 turn 没派出去 → 暂存的 error 候选不会再有接管决策(settle 只挂在已派发那条路上),
    // 就地作废并让 host 补落它的行(不变量 I2)。credential-switch / SESSION_RUNNING 那两个
    // 会重试的分支同理:重试的是**新** turn,旧 error 不会再被接管。
    this.discardDeferredResumableCandidate(sessionId, active);
    const latest = this.getState(sessionId);
    if (result.kind === 'host-send' && result.code === 'PLUGIN_TURN_SKIPPED') {
      latest.activeTurn = null;
      if (latest.remoteStartupLease?.clientId === item.clientId) {
        this.cancelRemoteStartupLease(latest, { clearProjection: true });
      }
      this.notifyRejectedUserTurn(sessionId, item);
      if (active.persisted) this.notifyUndispatchedUserTurn(sessionId, item, 'cancelled');
      else this.deps.onDiscardedQueuedMessage?.(sessionId, item);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'runtime-plugin-skipped');
      this.deps.onQueueEmptied?.(sessionId);
      return;
    }
    if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, result)) {
      return;
    }
    const message = sendFailureMessage(result);
    const logFields = sendFailureLogFields(result);

    if (!active.persisted) {
      if (isSessionRunningSendFailure(result)) {
        if (latest.remoteStartupLease?.clientId === item.clientId) this.cancelRemoteStartupLease(latest, { clearProjection: true });
        this.deferQueueHeadAfterSessionRunning(sessionId, active, item, 'not-dispatched', message);
        return;
      }
      if (isCredentialSwitchBusySendFailure(result)) {
        if (latest.remoteStartupLease?.clientId === item.clientId) this.cancelRemoteStartupLease(latest, { clearProjection: true });
        this.deferQueueHeadForCredentialSwitch(sessionId, active, item, result);
        return;
      }
      if (item.autoResume) {
        if (this.requeuePreservedAutoResumeIfAttemptCurrent(sessionId, latest, active, result)) {
          return;
        }
        latest.activeTurn = null;
        this.discardAutoResumeBeforeDispatch(sessionId, item);
        const failureCode =
          parseAgentErrorCode(result.message)?.code ??
          (result.kind === 'host-send' ? result.code : undefined);
        const failureReason = result.kind === 'host-send' ? result.code : result.reason;
        this.maybeNotifyNetworkRecoverableAfterAutoResumeDiscard(
          sessionId,
          message,
          failureCode,
          failureReason,
        );
        this.emit(sessionId);
        this.deps.onQueueEmptied?.(sessionId);
        return;
      }
      latest.activeTurn = null;
      if (!latest.pendingQueue.some((q) => q.clientId === item.clientId)) {
        latest.pendingQueue = [item, ...latest.pendingQueue];
        this.prependPendingCompactWaitClientId(latest, item.clientId);
      }
      this.clearCredentialSwitchWait(latest);
      latest.error = message;
      clearErrorProjectionSignals(latest);
      latest.stickyError = null;
      latest.recovery = { kind: 'queue-head', clientId: item.clientId };
      if (result.kind === 'host-send' && result.startupAdmission === 'subscription-account-unavailable'
        && item.origin?.kind === 'orca' && item.durableDelivery && !item.orcaReportDelivery
        && !latest.queueAbortPending && latest.pendingQueue[0] === item && !this.workerSubscriptionRetryUsed.has(item)) {
        this.workerSubscriptionRetryUsed.add(item);
        const recovery = latest.recovery;
        this.accountWaits.set(recovery, null);
        const timer = setTimeout(() => this.resumeAccountWait(sessionId, recovery), 10_000);
        timer.unref?.();
        this.emit(sessionId);
        return;
      }
      if (result.kind === 'host-send' && result.accountReadRetryAt !== undefined && !latest.queueAbortPending
        && latest.pendingQueue[0] === item) {
        if (latest.remoteStartupLease?.clientId === item.clientId) this.cancelRemoteStartupLease(latest, { clearProjection: true });
        const recovery = latest.recovery;
        this.accountWaits.set(recovery, null);
        latest.error = `[CODEX_ACCOUNT_READ_RETRY] retryAtMs=${result.accountReadRetryAt}`;
        const timer = setTimeout(() => this.resumeAccountWait(sessionId, recovery),
          Math.max(0, result.accountReadRetryAt - Date.now()));
        timer.unref?.();
        this.emit(sessionId);
        return;
      }
      if (routeUnchanged && latest.pendingQueue[0] === item &&
          result.kind === 'host-send' && result.code === 'LAZY_CREATE_FAILED' &&
          !isAutomaticOriginItem(item) && !item.sourcePlugin && !item.botTaskCoordination && !item.orcaReportDelivery &&
          parseAgentErrorCode(result.message)?.code === REMOTE_COMPAT_QUEUE_REFUSAL) {
        this.queuedRemoteCompatRefusals.add(item);
      }
      log.warn('send not dispatched; restored queue head', {
        sessionId,
        clientId: item.clientId,
        ...logFields,
      });
      const cancelledByUserBoundary =
        latest.queueAbortPending &&
        result.kind === 'session-dispatch' &&
        result.reason === 'cancelled-before-dispatch';
      const startupAdmission = !item.orcaReportDelivery && result.kind === 'host-send'
        && result.startupAdmission === 'subscription-account-limited';
      const scheduledQuotaAdmission = startupAdmission && this.deps.isScheduledQuotaInput?.(item) === true;
      const startupFailureSignals = !item.orcaReportDelivery && result.kind === 'host-send' && !startupAdmission
        ? { message, reason: result.code }
        : null;
      const startupModelGroupRecoverable = !cancelledByUserBoundary && !latest.queueAbortPending && !latest.autoResumePending
        && !!startupFailureSignals
        && this.isResumableTurnErrorCandidate(sessionId, message, startupFailureSignals, item);
      const remoteStartupTakeover = !cancelledByUserBoundary && !latest.queueAbortPending && !latest.autoResumePending
        && !startupAdmission && !startupModelGroupRecoverable && !item.orcaReportDelivery
        && result.kind === 'host-send' && result.code === 'LAZY_CREATE_FAILED'
        && latest.pendingQueue[0] === item
        ? this.scheduleRemoteStartupRecovery(sessionId, latest, item, message, result)
        : null;
      if (!remoteStartupTakeover && latest.remoteStartupLease) {
        this.cancelRemoteStartupLease(latest);
      }
      if (!cancelledByUserBoundary && !startupAdmission && !startupModelGroupRecoverable && !remoteStartupTakeover) {
        this.notifyRejectedUserTurn(sessionId, item);
      }
      if (!cancelledByUserBoundary) this.recoverOrcaReportPreparation(sessionId, latest, item, result);
      // This receipt comes only from a proven-stopped bootstrap, before the
      // user row or native turn exists. Keep the original queue item/authorization.
      // Bot membership, route changes and retry limits remain owned by the host.
      if (!latest.queueAbortPending && !latest.autoResumePending
        && startupAdmission && !scheduledQuotaAdmission) {
        const signals = { reason: BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON };
        if (this.isResumableTurnErrorCandidate(sessionId, message, signals, item)) {
          const takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
          if (takeover) {
            latest.autoResumePending = takeover;
            latest.autoResumeAttemptToken = takeover.sessionTotal;
          }
        }
      } else if (startupModelGroupRecoverable && startupFailureSignals) {
        // 启动/建连阶段失败(登录失效、欠费、模型不可用、远端离线等)：智能路由托管任务立即走 queue-head 换源重拉。
        const takeover = this.notifyResumableTurnError(sessionId, item, message, startupFailureSignals, false);
        if (takeover) {
          latest.autoResumePending = takeover;
          latest.autoResumeAttemptToken = takeover.sessionTotal;
        } else {
          this.notifyRejectedUserTurn(sessionId, item);
        }
      } else if (remoteStartupTakeover) {
        latest.autoResumePending = remoteStartupTakeover.info;
        latest.autoResumeAttemptToken = remoteStartupTakeover.attemptToken;
      }
      // A queued takeover still owns the original delivery receipt. Reject only
      // when no startup recovery owns it, or when that recovery is later abandoned.
      if (!cancelledByUserBoundary && startupAdmission
        && latest.autoResumePending?.reason !== BOT_SUBSCRIPTION_STARTUP_ADMISSION_REASON) {
        this.notifyRejectedUserTurn(sessionId, item);
      }
      // The stopped bootstrap has no native turn to emit a quota terminal.
      // Keep the same queue-head recovery and use the existing reset-time owner.
      if (!latest.queueAbortPending && scheduledQuotaAdmission) {
        this.notifyUsageLimitedTurnError(sessionId, item, message, { usageLimit: true }, true);
      }
      this.emit(sessionId);
      if (
        !cancelledByUserBoundary &&
        !latest.queueAbortPending &&
        !latest.autoResumePending &&
        !isUsageLimitCandidateCurrent(latest) &&
        !isNetworkRecoveryCandidateCurrent(latest) &&
        !scheduledQuotaAdmission
      ) {
        const failureCode =
          parseAgentErrorCode(result.message)?.code ??
          (result.kind === 'host-send' ? result.code : undefined);
        const failureReason = result.kind === 'host-send' ? result.code : result.reason;
        this.notifyNetworkRecoverableError(
          sessionId,
          item,
          message,
          {
            ...(failureCode ? { code: failureCode } : {}),
            ...(failureReason ? { reason: failureReason } : {}),
          },
          true,
        );
      }
      return;
    }

    if (latest.remoteStartupLease?.clientId === item.clientId) {
      this.cancelRemoteStartupLease(latest, { clearProjection: true });
    }
    if (item.autoResume) {
      this.settlePersistedAutoResumeSendFailure(sessionId, latest, item, result, message);
      return;
    }

    const cancelledBeforeDispatch = result.kind === 'session-dispatch' && result.reason === 'cancelled-before-dispatch';
    const cancelledScheduledRun = schedulerRunCancelled && cancelledBeforeDispatch;
    latest.activeTurn = null;
    latest.error = rewoundScheduler || cancelledScheduledRun ? null : message;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    // Closed scheduler runs cannot retain a manual replay target. A granted
    // pre-dispatch recovery below keeps the original run and callback instead.
    const cancelledByUserBoundary = (latest.queueAbortPending || schedulerRunCancelled) && cancelledBeforeDispatch;
    const schedulerOrigin = this.setActiveTurnRecovery(latest, item, {
      persistedFailure: !rewoundScheduler && !cancelledByUserBoundary,
    }) === 'dropped-scheduler';
    const recovering = !rewoundScheduler && !cancelledByUserBoundary
      && this.recoverPersistedSchedulerPreparation(sessionId, latest, active, item, message, result);
    if (!cancelledByUserBoundary) this.notifyRejectedUserTurn(sessionId, item);
    this.notifyUndispatchedUserTurn(
      sessionId,
      item,
      cancelledByUserBoundary ? 'cancelled' : 'failed',
      cancelledByUserBoundary ? undefined : message,
      !rewoundScheduler && !recovering && result.kind === 'session-dispatch' ? true : undefined,
    );
    if (latest.queueAbortPending && cancelledBeforeDispatch) {
      latest.queueAbortPending = false;
    }
    log.warn(
      recovering
        ? 'send not dispatched after persistence; retained scheduler automatic recovery'
        : schedulerOrigin
        ? 'send not dispatched after persistence; dropped scheduler prompt (no user retry)'
        : 'send not dispatched after persistence; kept active-turn recovery',
      {
        sessionId,
        clientId: item.clientId,
        ...logFields,
      },
    );
    if (!cancelledByUserBoundary && !rewoundScheduler) {
      this.persistTerminalSendError(sessionId, message, recovering ? latest.autoResumeAttemptToken ?? undefined : undefined);
      this.notifyPersistedSendRejected(sessionId, message, item, recovering);
    }
    this.emit(sessionId);
    if (
      !cancelledByUserBoundary &&
      !rewoundScheduler &&
      !recovering &&
      !latest.queueAbortPending &&
      !latest.autoResumePending &&
      !isUsageLimitCandidateCurrent(latest) &&
      !isNetworkRecoveryCandidateCurrent(latest) &&
      latest.recovery?.kind === 'active-turn'
    ) {
      const failureCode =
        parseAgentErrorCode(result.message)?.code ??
        (result.kind === 'host-send' ? result.code : undefined);
      const failureReason = result.kind === 'host-send' ? result.code : result.reason;
      this.notifyNetworkRecoverableError(
        sessionId,
        item,
        message,
        {
          ...(failureCode ? { code: failureCode } : {}),
          ...(failureReason ? { reason: failureReason } : {}),
        },
        false,
      );
    }
    // activeTurn 上面已置空,但队里可能还压着别的消息 —— 用户那条路靠 clearError 顺带
    // 唤醒,scheduler 这条没有 recovery、没有人点,必须自己唤一次(review #944 第十轮 P1)。
    if (schedulerOrigin && !recovering) this.scheduleDrain(sessionId, 'scheduler-prompt-cancelled');
    // Thread 3 fix: item was removed from the queue by drain but not put back
    // (persisted path). If no other work is pending, any deferred completion must
    // be replayed now; otherwise Agent Island stays in "running" indefinitely.
    this.deps.onQueueEmptied?.(sessionId);
  }

  private deferCompactAfterSessionRunning(
    sessionId: string,
    active: ActiveTurn,
    request: PendingCompactRequest,
    reason: string,
    error: string,
  ): AgentInputProjection {
    const latest = this.getState(sessionId);
    if (!this.isActiveTurnCurrent(sessionId, active)) return this.getProjection(sessionId);
    latest.activeTurn = null;
    if (!latest.pendingCompacts.includes(request)) {
      latest.pendingCompacts = [request, ...latest.pendingCompacts];
    }
    latest.error = null;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    log.info('compact hit SESSION_RUNNING race; requeued until active turn finishes', {
      sessionId,
      reason,
      error,
    });
    this.emit(sessionId);
    this.scheduleSessionRunningRetry(sessionId, `compact:${reason}`);
    return this.getProjection(sessionId);
  }

  /**
   * 发送撞上 CREDENTIAL_SWITCH_BUSY:共享 codex 进程要切凭证形态,但其它本地会话
   * 在忙。与 2026-07-03 的「可见错误 + 手动 Retry」不同,这里进入**可见等待态**:
   * 队首保留、credentialSwitchWait 进 projection(renderer 显示"等待其它任务结束后
   * 自动发送"),挡路会话 turn 结束(onExternalTurnSettled)或兜底定时器自动重发。
   * 07-03 反对的是"看不见的假死",不是自动化本身 —— 等待必须可见、可取消(用户可
   * 从队列里删掉这条消息)。
   */
  private deferQueueHeadForCredentialSwitch(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    result: Extract<AgentInputSendResult, { kind: 'host-send' }>,
  ): void {
    const latest = this.getState(sessionId);
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    latest.activeTurn = null;
    if (
      this.abandonAutoResumeAfterTransientFailure(sessionId, latest, item, 'credential-switch-busy')
    ) {
      return;
    }
    this.requeueAfterTransientDispatchFailure(latest, active, item);
    latest.error = null;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    latest.credentialSwitchWait = {
      clientId: item.clientId,
      blockedBySessionIds: [...(result.busySessionIds ?? [])],
    };
    log.info('send hit credential switch busy; waiting for blocking sessions', {
      sessionId,
      clientId: item.clientId,
      blockedBySessionIds: latest.credentialSwitchWait.blockedBySessionIds,
      message: result.message,
    });
    this.emit(sessionId);
    this.scheduleCredentialSwitchRetry(sessionId);
  }

  /**
   * 任意会话 turn 结束 / 会话关闭时由 host 调用:唤醒被它挡住的凭证切换等待者。
   * 挡路列表为空(错误未带 ids)的等待者也一并唤醒 —— 宁可多试一次,不可漏醒。
   */
  onExternalTurnSettled(settledSessionId: string): void {
    for (const [sessionId, state] of this.states) {
      if (sessionId === settledSessionId) continue;
      const wait = state.credentialSwitchWait;
      if (!wait) continue;
      if (
        wait.blockedBySessionIds.length > 0 &&
        !wait.blockedBySessionIds.includes(settledSessionId)
      ) {
        continue;
      }
      this.scheduleDrain(sessionId, 'credential-switch-blocker-settled');
    }
  }

  /** Rebase unsent inputs after a committed user route selection, including the crash snapshot. */
  refreshQueuedRoute(
    sessionId: string,
    route: Pick<AgentInputCreateOpts, 'model' | 'providerId' | 'effort' | 'fastMode'>,
  ): void {
    const state = this.getState(sessionId);
    state.queuedRoute = { ...route };
    for (const item of state.pendingQueue) {
      this.queuedRemoteCompatRefusals.delete(item);
      rebaseQueuedItemRoute(item, route);
    }
    // A head may already have left pendingQueue while pre-dispatch checks run.
    const active = state.activeTurn;
    // sendStarted may already be true while sendToAgent waits for the same
    // session lock held by set-model; no vendor dispatch has happened yet.
    if (active && !active.persisted) {
      for (const item of active.batchItems ?? (active.item ? [active.item] : [])) rebaseQueuedItemRoute(item, route);
    }
    for (const compact of state.pendingCompacts) {
      compact.createOpts.model = route.model;
      compact.createOpts.providerId = route.providerId;
      compact.createOpts.effort = route.effort;
      compact.createOpts.fastMode = route.fastMode;
    }
    this.emit(sessionId);
  }

  /** host 侧异步边界(pending 凭证切换 apply 完成等)后恢复该会话的队列派发。 */
  wakeSession(sessionId: string, reason: string): void {
    this.scheduleDrain(sessionId, reason);
  }

  private deferQueueHeadForBotCapabilityRefresh(
    sessionId: string,
    state: SessionInputState,
    head: AgentInputQueuedMessage,
    refreshVersion: number,
  ): void {
    const previous = this.botCapabilityRefreshWaits.get(head);
    const wait = previous ?? { waiting: true, timer: null };
    wait.waiting = state.botCapabilityRefreshVersion === refreshVersion;
    this.botCapabilityRefreshWaits.set(head, wait);
    if (!wait.waiting) {
      // Refresh can finish while the rejected send is unwinding.
      this.scheduleDrain(sessionId, 'bot-capability-refresh-ready');
    } else if (!previous) {
      const timer = setTimeout(() => {
        wait.timer = null;
        wait.waiting = false;
        const currentHead = state.pendingQueue[0];
        if (this.states.get(sessionId) === state && currentHead && this.botCapabilityRefreshWaits.get(currentHead) === wait) {
          this.scheduleDrain(sessionId, 'bot-capability-refresh-retry');
        }
      }, BOT_CAPABILITY_REFRESH_RETRY_DELAY_MS);
      timer.unref?.();
      wait.timer = timer;
    }
  }

  onRemoteAccountDeviceReady(deviceId: string): void {
    for (const [sessionId, state] of this.states) {
      const recovery = state.recovery;
      if (recovery && this.accountWaits.get(recovery) === deviceId) this.resumeAccountWait(sessionId, recovery);
    }
  }

  private resumeAccountWait(sessionId: string, recovery: NonNullable<AgentInputRecovery>): void {
    const state = this.states.get(sessionId);
    if (state?.recovery !== recovery || recovery.kind !== 'queue-head' ||
      state.pendingQueue[0]?.clientId !== recovery.clientId) return;
    state.recovery = null;
    if (this.accountWaits.get(recovery) === null) state.error = null;
    this.scheduleDrain(sessionId, 'account-recheck');
    this.emit(sessionId);
  }

  private clearDisplacedAccountWait(state: SessionInputState): boolean {
    const recovery = state.recovery;
    if (recovery?.kind !== 'queue-head' || !this.accountWaits.has(recovery) ||
      state.pendingQueue[0]?.clientId === recovery.clientId) return false;
    if (this.accountWaits.get(recovery) === null) state.error = null;
    state.recovery = null;
    return true;
  }

  onBotRouteIdleBoundary(sessionId: string): void {
    const head = this.states.get(sessionId)?.pendingQueue[0];
    if (head && this.botRouteIdleWaits.get(head)?.()) this.scheduleDrain(sessionId, 'bot-route-idle');
  }

  onBotCapabilityRefreshReady(sessionId: string): void {
    this.onBotRouteIdleBoundary(sessionId);
    const state = this.states.get(sessionId);
    if (!state) return;
    state.botCapabilityRefreshVersion += 1;
    for (const item of state.pendingQueue) {
      const wait = this.botCapabilityRefreshWaits.get(item);
      // The fallback can have released the wait but hit another drain gate.
      if (!wait) continue;
      if (wait.timer) clearTimeout(wait.timer);
      wait.timer = null;
      wait.waiting = false;
      this.scheduleDrain(sessionId, 'bot-capability-refresh-ready');
    }
  }

  private scheduleCredentialSwitchRetry(sessionId: string): void {
    const state = this.getState(sessionId);
    if (state.credentialSwitchRetryTimer) {
      if (state.credentialSwitchRetryGeneration === state.generation) return;
      this.clearCredentialSwitchRetry(state);
    }
    const generation = state.generation;
    state.credentialSwitchRetryGeneration = generation;
    state.credentialSwitchRetryTimer = setTimeout(() => {
      const latest = this.getState(sessionId);
      latest.credentialSwitchRetryTimer = null;
      latest.credentialSwitchRetryGeneration = null;
      if (latest.generation !== generation) return;
      if (!latest.credentialSwitchWait) return;
      if (latest.pendingQueue.length === 0) {
        this.clearCredentialSwitchWait(latest);
        this.emit(sessionId);
        return;
      }
      this.scheduleDrain(sessionId, 'credential-switch-retry');
      this.scheduleCredentialSwitchRetry(sessionId);
    }, CREDENTIAL_SWITCH_RETRY_DELAY_MS);
  }

  private clearCredentialSwitchRetry(state: SessionInputState): void {
    if (state.credentialSwitchRetryTimer) {
      clearTimeout(state.credentialSwitchRetryTimer);
    }
    state.credentialSwitchRetryTimer = null;
    state.credentialSwitchRetryGeneration = null;
  }

  private clearCredentialSwitchWait(state: SessionInputState): void {
    state.credentialSwitchWait = null;
    this.clearCredentialSwitchRetry(state);
  }

  private remoteStartupNow(): number {
    return this.deps.remoteStartupRecovery?.now?.() ?? Date.now();
  }

  private clearRemoteStartupLeaseWait(
    lease: NonNullable<SessionInputState['remoteStartupLease']>,
  ): void {
    if (lease.timer !== null) {
      const clearTimer = this.deps.remoteStartupRecovery?.clearTimer ?? ((t) => clearTimeout(t));
      clearTimer(lease.timer);
      lease.timer = null;
    }
    if (lease.offRecovered) {
      lease.offRecovered();
      lease.offRecovered = null;
    }
    lease.awaitingWake = false;
  }

  private cancelRemoteStartupLease(
    state: SessionInputState,
    opts?: { clearProjection?: boolean },
  ): void {
    const lease = state.remoteStartupLease;
    if (lease) {
      this.clearRemoteStartupLeaseWait(lease);
      if (!lease.abortController.signal.aborted) {
        lease.abortController.abort();
      }
      state.remoteStartupLease = null;
      // Always release the lease's disjoint attempt token even after
      // `performRetryLastError` has already cleared `state.autoResumePending`.
      if (state.autoResumeAttemptToken === lease.attemptToken) {
        state.autoResumeAttemptToken = null;
      }
    }
    if (opts?.clearProjection && state.autoResumePending?.reason === REMOTE_STARTUP_RESTART_RECOVERY_REASON) {
      state.autoResumePending = null;
      if (state.autoResumeAttemptToken !== null && state.autoResumeAttemptToken < 0) {
        state.autoResumeAttemptToken = null;
      }
    }
  }

  /** Cancel every active queue-head remote startup recovery lease (on owner switch / shutdown / dispose). */
  disposeRemoteStartupRecoveries(): void {
    for (const state of this.states.values()) {
      this.cancelRemoteStartupLease(state, { clearProjection: true });
    }
  }

  private scheduleRemoteStartupRecovery(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message: string,
    result: HostSendOutcome,
  ): { info: AutoResumeInfo; attemptToken: number } | null {
    const port = this.deps.remoteStartupRecovery;
    if (!port) return null;
    if (!isRemoteStartupRestartRecoverableError(message, result.startupReplayScope)) {
      this.cancelRemoteStartupLease(state);
      return null;
    }
    const rawRemoteDeviceId = result.remoteAgentDeviceId
      ?? (!item.createOpts?.remoteHostId && typeof item.createOpts?.agentDeviceId === 'string' && item.createOpts.agentDeviceId.length > 0
        ? item.createOpts.agentDeviceId
        : null);
    const agentDeviceId = port.resolvePeer
      ? port.resolvePeer(sessionId, rawRemoteDeviceId)
      : rawRemoteDeviceId;
    if (!agentDeviceId) {
      this.cancelRemoteStartupLease(state);
      return null;
    }
    let ownerScope: string | null = null;
    if (port.getOwnerScope) {
      ownerScope = port.getOwnerScope();
      if (ownerScope === null) {
        this.cancelRemoteStartupLease(state, { clearProjection: true });
        return null;
      }
    }

    const current = this.remoteStartupNow();
    const existing = state.remoteStartupLease;
    let used = 0;
    let deadlineAt = current + REMOTE_STARTUP_WINDOW_MS;
    if (existing) {
      // Same undispatched queue-head clientId (and same ownerScope) keeps its fixed
      // 3-minute deadline and attempt counter; otherwise start fresh after cancelling.
      const sameClient = existing.clientId === item.clientId && existing.ownerScope === ownerScope;
      used = sameClient ? existing.used : 0;
      deadlineAt = sameClient ? existing.deadlineAt : current + REMOTE_STARTUP_WINDOW_MS;
      this.cancelRemoteStartupLease(state);
      if (sameClient && current >= deadlineAt) {
        return null;
      }
    }

    const restarting = port.isPeerRestarting?.(agentDeviceId) === true;
    const maxAttempts = remoteStartupRestartMaxAttempts(restarting);
    if (used >= maxAttempts || current >= deadlineAt) {
      return null;
    }

    const attempt = used + 1;
    // Use strictly negative tokens so queue-head remote startup recovery never
    // collides with `InterruptedTurnAutoResumeGuard`'s positive sessionTotal tokens.
    const attemptToken = -++this.remoteStartupAttemptSeq;
    state.remoteStartupSessionTotal += 1;
    const abortController = new AbortController();
    const info: AutoResumeInfo = {
      reason: REMOTE_STARTUP_RESTART_RECOVERY_REASON,
      attempt,
      maxAttempts,
      sessionTotal: state.remoteStartupSessionTotal,
      error: message,
      ...(restarting ? { providerRestarting: true as const } : {}),
    };
    const lease: NonNullable<SessionInputState['remoteStartupLease']> = {
      clientId: item.clientId,
      agentDeviceId,
      ownerScope,
      deadlineAt,
      used: attempt,
      attemptToken,
      timer: null,
      offRecovered: null,
      abortController,
      errorMessage: message,
      info,
      awaitingWake: true,
    };
    state.remoteStartupLease = lease;

    const isLeaseCurrent = (): boolean => {
      const live = this.states.get(sessionId);
      return live === state && live.remoteStartupLease === lease && !abortController.signal.aborted;
    };

    const isOwnerScopeCurrent = (): boolean =>
      lease.ownerScope === null || port.getOwnerScope?.() === lease.ownerScope;

    const abandonLease = (): void => {
      if (!isLeaseCurrent()) return;
      this.abandonAutoResume(sessionId, message, attemptToken);
      if (state.remoteStartupLease === lease) {
        this.cancelRemoteStartupLease(state, { clearProjection: true });
      }
    };

    const fire = (): void => {
      if (!isLeaseCurrent() || !lease.awaitingWake) return;
      this.clearRemoteStartupLeaseWait(lease);
      if (!isOwnerScopeCurrent()) {
        // Account switch / logout / relogin boundary: drop silently without emitting
        // the old owner's sessionId or error projection to the new owner's UI.
        this.cancelRemoteStartupLease(state, { clearProjection: true });
        return;
      }
      if (state.queueAbortPending || state.pendingQueue[0]?.clientId !== lease.clientId) {
        abandonLease();
        return;
      }
      if (this.remoteStartupNow() >= lease.deadlineAt) {
        abandonLease();
        return;
      }
      void Promise.resolve()
        .then(() => port.isEligible(sessionId, abortController.signal))
        .then(async (eligible) => {
          if (!isLeaseCurrent()) return;
          if (!isOwnerScopeCurrent()) {
            this.cancelRemoteStartupLease(state, { clearProjection: true });
            return;
          }
          if (
            !eligible
            || state.queueAbortPending
            || state.pendingQueue[0]?.clientId !== lease.clientId
            || this.remoteStartupNow() >= lease.deadlineAt
          ) {
            abandonLease();
            return;
          }
          const outcome = await this.autoRetryLastError(sessionId, attemptToken);
          if (!isLeaseCurrent()) return;
          if (outcome === 'no-progress') {
            abandonLease();
          } else if (outcome === 'superseded') {
            this.cancelRemoteStartupLease(state);
          }
        })
        .catch((error: unknown) => {
          if (!isLeaseCurrent()) return;
          if (!isOwnerScopeCurrent()) {
            this.cancelRemoteStartupLease(state, { clearProjection: true });
            return;
          }
          log.warn('remote startup restart recovery retry failed', {
            sessionId,
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
          abandonLease();
        });
    };

    const setTimer = port.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.();
      return t;
    });
    const remainingMs = Math.max(0, deadlineAt - current);
    const delay = remoteStartupRestartBackoffMs(attempt, remainingMs, port.delayMs);
    lease.timer = setTimer(fire, delay);
    if (port.onPeerRecovered) {
      lease.offRecovered = port.onPeerRecovered(agentDeviceId, fire);
    }

    log.info('remote startup transient failure; scheduling silent retry', {
      sessionId,
      clientId: item.clientId,
      attempt,
      maxAttempts,
      restarting,
    });
    return { info, attemptToken };
  }

  private deferQueueHeadAfterSessionRunning(
    sessionId: string,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    reason: string,
    error: string,
  ): void {
    const latest = this.getState(sessionId);
    if (!this.isActiveTurnCurrent(sessionId, active)) return;
    latest.activeTurn = null;
    if (this.abandonAutoResumeAfterTransientFailure(sessionId, latest, item, 'session-running')) {
      return;
    }
    this.requeueAfterTransientDispatchFailure(latest, active, item);
    latest.error = null;
    clearErrorProjectionSignals(latest);
    latest.stickyError = null;
    latest.recovery = null;
    log.info('send hit SESSION_RUNNING race; restored queue head until active turn finishes', {
      sessionId,
      clientId: item.clientId,
      reason,
      error,
    });
    this.emit(sessionId);
    this.scheduleSessionRunningRetry(sessionId, `send:${reason}`);
  }

  private requeueAfterTransientDispatchFailure(
    state: SessionInputState,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
  ): void {
    this.prependQueueHeadIfMissing(state, item);
    if (active.bypassQueuePause && state.pendingQueue[0] === item) this.pauseBypassInputs.add(item);
  }

  private retainUnconfirmedSteer(state: SessionInputState, item: AgentInputQueuedMessage): void {
    if (item.orcaReportDelivery) item.orcaReportDelivery.steerUnconfirmed = true;
    this.prependQueueHeadIfMissing(state, item);
    state.queuePaused = true;
    state.queuePausedByRestore = false;
    state.uncertainDeliveryClientId = item.clientId;
  }

  private prependQueueHeadIfMissing(state: SessionInputState, item: AgentInputQueuedMessage): void {
    if (state.pendingQueue.some((q) => q.clientId === item.clientId)) return;
    state.pendingQueue = [item, ...state.pendingQueue];
    this.clearDisplacedAccountWait(state);
    this.prependPendingCompactWaitClientId(state, item.clientId);
  }

  private removeQueuedAutoResumeDuplicate(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): void {
    const state = this.getState(sessionId);
    if (!state.pendingQueue.some((queued) => queued.clientId === item.clientId)) return;
    state.pendingQueue = state.pendingQueue.filter((queued) => queued.clientId !== item.clientId);
    this.removePendingCompactWaitClientId(state, item.clientId);
  }

  private getSessionRunningRetryPolicy(state: SessionInputState): {
    ownerKey: string | null;
    delayMs: number;
  } {
    const compact = state.pendingCompacts[0];
    if (compact && compact.waitForClientIds.length === 0) {
      return { ownerKey: 'compact', delayMs: SESSION_RUNNING_RETRY_DELAY_MS };
    }
    const head = state.pendingQueue[0];
    return {
      ownerKey: head ? `queue:${head.clientId}` : null,
      delayMs: head?.autoResume
        ? AUTO_RESUME_SESSION_RUNNING_RETRY_DELAY_MS
        : SESSION_RUNNING_RETRY_DELAY_MS,
    };
  }

  private scheduleSessionRunningRetry(sessionId: string, reason: string): void {
    const state = this.getState(sessionId);
    const policy = this.getSessionRunningRetryPolicy(state);
    if (state.sessionRunningRetryTimer) {
      if (
        state.sessionRunningRetryGeneration === state.generation &&
        state.sessionRunningRetryOwnerKey === policy.ownerKey &&
        state.sessionRunningRetryDelayMs === policy.delayMs
      ) {
        return;
      }
      this.clearSessionRunningRetry(state);
    }
    const generation = state.generation;
    const retryToken = Symbol('session-running-retry');
    state.sessionRunningRetryGeneration = generation;
    state.sessionRunningRetryOwnerKey = policy.ownerKey;
    state.sessionRunningRetryDelayMs = policy.delayMs;
    state.sessionRunningRetryToken = retryToken;
    state.sessionRunningRetryTimer = setTimeout(() => {
      const latest = this.getState(sessionId);
      if (
        latest.sessionRunningRetryToken !== retryToken ||
        latest.sessionRunningRetryGeneration !== generation
      ) {
        return;
      }
      latest.sessionRunningRetryTimer = null;
      latest.sessionRunningRetryGeneration = null;
      latest.sessionRunningRetryOwnerKey = null;
      latest.sessionRunningRetryDelayMs = null;
      latest.sessionRunningRetryToken = null;
      if (latest.generation !== generation) return;
      if (latest.pendingQueue.length === 0 && latest.pendingCompacts.length === 0) return;
      if (this.isDispatchBoundaryBusy(sessionId, latest)) {
        if (this.tryReconcileStaleDispatchBoundary(sessionId, latest)) {
          this.scheduleDrain(sessionId, 'session-running-retry-reconciled');
          return;
        }
        this.scheduleSessionRunningRetry(sessionId, reason);
        return;
      }
      this.scheduleDrain(sessionId, `session-running-retry:${reason}`);
    }, policy.delayMs);
  }

  private markPendingExternalTerminalDone(sessionId: string, state: SessionInputState): void {
    state.pendingExternalTerminalDone = true;
    if (state.pendingExternalTerminalDoneTimer) return;
    const generation = state.generation;
    state.pendingExternalTerminalDoneTimer = setTimeout(() => {
      const latest = this.getState(sessionId);
      latest.pendingExternalTerminalDoneTimer = null;
      if (latest.generation !== generation) return;
      if (!latest.pendingExternalTerminalDone) return;
      latest.pendingExternalTerminalDone = false;
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'terminal-error-done-fallback');
    }, TERMINAL_DONE_FALLBACK_DELAY_MS);
  }

  private clearPendingExternalTerminalDone(state: SessionInputState): void {
    if (state.pendingExternalTerminalDoneTimer) {
      clearTimeout(state.pendingExternalTerminalDoneTimer);
    }
    state.pendingExternalTerminalDone = false;
    state.pendingExternalTerminalDoneTimer = null;
  }

  private scheduleDrainAfterExternalTurnSettles(sessionId: string, reason: string): void {
    const state = this.getState(sessionId);
    if (state.pendingQueue.length === 0 && state.pendingCompacts.length === 0) return;
    this.scheduleDrain(sessionId, reason);
    this.scheduleSessionRunningRetry(sessionId, reason);
  }

  private scheduleExternalTurnRetryIfNeeded(
    sessionId: string,
    state: SessionInputState,
    reason: string,
  ): void {
    const compact = state.pendingCompacts[0];
    const head = state.pendingQueue[0];
    const hasRunnableCompact = Boolean(compact && compact.waitForClientIds.length === 0);
    const hasRunnableQueueHead = Boolean(head && !state.queueEditLocks.includes(head.clientId));
    if (!hasRunnableCompact && !hasRunnableQueueHead) return;
    if (state.activeTurn !== null) {
      // A prior busy boundary may have left a fallback timer armed while the
      // current turn is still active. Rebind it to the newly changed queue
      // head so a later lost-done fallback does not inherit the old policy.
      if (state.sessionRunningRetryTimer) {
        this.scheduleSessionRunningRetry(sessionId, reason);
      }
      return;
    }
    if (state.recovery !== null) return;
    if (state.queuePaused || state.queueAbortPending) return;
    if (state.queueInteractionLocks.length > 0 || state.steeringQueueClientIds.length > 0) return;
    if (!this.deps.isTurnRunning(sessionId)) return;
    this.scheduleSessionRunningRetry(sessionId, reason);
  }

  private clearSessionRunningRetry(state: SessionInputState): void {
    if (state.sessionRunningRetryTimer) {
      clearTimeout(state.sessionRunningRetryTimer);
    }
    state.sessionRunningRetryTimer = null;
    state.sessionRunningRetryGeneration = null;
    state.sessionRunningRetryOwnerKey = null;
    state.sessionRunningRetryDelayMs = null;
    state.sessionRunningRetryToken = null;
  }

  /**
   * Unexpected close 交棒：隐藏 CONTINUE 已离队成为 activeTurn，但还没
   * vendor dispatch。不能走 discard / 普通 recovery——timer 已 fire，没人再
   * 调 autoRetryLastError。把同一项放回队首，并抬 generation 让旧 drain 的
   * persist / send 回调全部变 stale。
   */
  private requeuePreservedUndispatchedAutoResume(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
  ): boolean {
    const item = active.item;
    if (!item?.autoResume) return false;
    state.generation += 1;
    state.activeTurn = null;
    // A replacement that keeps closing must consume the same bounded dispatch
    // budget as SESSION_RUNNING; preserving the attempt is not a fresh allowance.
    if (this.abandonAutoResumeAfterTransientFailure(sessionId, state, item, 'unexpected-close')) {
      return false;
    }
    this.prependQueueHeadIfMissing(state, item);
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
    return true;
  }

  /**
   * send 已开始但尚未 vendor accept：unexpected close 先等 outcome。
   * 确认失败且 attemptToken 仍匹配时，把隐藏 CONTINUE 交回 replacement。
   * TurnDispatchUnconfirmedError 不得交回——adapter 可能已经 accept，盲目再发会二次副作用。
   */
  private requeuePreservedAutoResumeIfAttemptCurrent(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    outcome?: unknown,
  ): boolean {
    const item = active.item;
    if (!item?.autoResume) return false;
    if (isTurnDispatchUnconfirmedError(outcome)) return false;
    // 只有 unexpected close 抢在 send outcome 前把 turn 挂起时才交回；
    // 其它 pre-vendor 失败仍走 discard，避免 cancelled-before-dispatch 空转。
    if (active.pendingTerminalEvent?.type !== 'done') return false;
    if (!this.autoResumeAttemptIsCurrent(state, item)) return false;
    if (!this.requeuePreservedUndispatchedAutoResume(sessionId, state, active)) return true;
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'session-closed-preserved-auto-resume');
    return true;
  }

  private autoResumeAttemptIsCurrent(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
  ): boolean {
    // 额度重置后的续跑没有中断自愈令牌(sessionTotal 刻意为 0):以派发前回滚记录仍在为准,
    // 用户接手 / 清空会话都会撤掉它。
    if (
      item.autoResumeInfo?.reason === USAGE_LIMIT_RESET_AUTO_RESUME_REASON ||
      item.autoResumeInfo?.reason === NETWORK_RECOVERY_AUTO_RESUME_REASON
    ) {
      return this.pendingAutoResumeRecoveries.get(item.clientId)?.stateRef === state;
    }
    const attemptToken = item.autoResumeInfo?.sessionTotal;
    return typeof attemptToken === 'number' && state.autoResumeAttemptToken === attemptToken;
  }

  /**
   * 已落库的隐藏 CONTINUE 没能确认 vendor accept。token 仍匹配的 unconfirmed
   * 按可能已 accept 提交本次 attempt，禁止自动再发；其余（含显式 close 已清 token）
   * 丢弃并交回原错误，不得落成 active-turn recovery。
   */
  private settlePersistedAutoResumeSendFailure(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    outcome: unknown,
    message = errorMessage(outcome),
  ): void {
    state.activeTurn = null;
    this.notifyPersistedSendRejected(sessionId, message, item);
    if (isTurnDispatchUnconfirmedError(outcome) && this.autoResumeAttemptIsCurrent(state, item)) {
      this.commitAutoResumeDispatch(sessionId, item, 'unconfirmed');
      this.notifyUnconfirmedAutoResumeTurn(sessionId, item);
      state.error = message;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      this.notifyRejectedUserTurn(sessionId, item);
      this.persistTerminalSendError(sessionId, message);
      log.warn('auto-resume send unconfirmed after persist; committed without replay', {
        sessionId,
        clientId: item.clientId,
        error: message,
      });
      this.emit(sessionId);
      this.deps.onQueueEmptied?.(sessionId);
      return;
    }
    this.discardAutoResumeBeforeDispatch(sessionId, item);
    const parsedCode = parseAgentErrorCode(message)?.code;
    this.maybeNotifyNetworkRecoverableAfterAutoResumeDiscard(
      sessionId,
      message,
      parsedCode,
      parsedCode,
    );
    this.emit(sessionId);
    this.deps.onQueueEmptied?.(sessionId);
  }

  /** closed 事件可能早于 sendToAgent 返回；这里先挂起 terminal event，等真实 send outcome 决定 drain 还是 recovery。 */
  private recordActiveTurnClosedBeforeSendOutcome(
    state: SessionInputState,
    active: ActiveTurn,
    preserveInputBoundary: boolean,
  ): void {
    // A planned close/rebuild inside send preparation belongs to the old
    // runtime, not this input: the replacement has not reserved its turn yet.
    // Synthesizing done here would retire the new input as soon as send
    // succeeds, losing both manual retry and quota waiting on a later error.
    // Once reserved (or for an explicit close), retain normal close handling.
    if (preserveInputBoundary && active.vendorTurnGeneration === null) return;
    recordPendingTerminalEvent(active, { type: 'done' });
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
  }

  private handleActiveTurnClosedBeforeDispatch(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
  ): void {
    const message = 'Session closed before dispatch completed';
    if (!active.item) {
      state.activeTurn = null;
      state.error = message;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      state.recovery = null;
      log.warn('control turn closed before dispatch completed', {
        sessionId,
        controlKind: active.controlKind,
      });
      return;
    }
    const item = active.item;
    // A batch whose head row is stored settles the head like a single input; its followers
    // return to the queue (a stored row as its retry copy, never restored as itself).
    if (active.persisted || (!active.persisting && active.batchPersistedClientIds?.has(item.clientId))) {
      state.activeTurn = null;
      state.error = message;
      clearErrorProjectionSignals(state);
      state.stickyError = null;
      // 同 onTurnEvent / handleSendNotDispatched:scheduler 的 prompt 不留重试入口
      // (判据内建在 setActiveTurnRecovery,第十八轮 P1)。
      const schedulerOrigin = this.setActiveTurnRecovery(state, item, {
        persistedFailure: true,
      }) === 'dropped-scheduler';
      this.splitBatchBeforeDispatch(sessionId, state, active, item);
      this.notifyUndispatchedUserTurn(sessionId, item, 'failed', message);
      if (schedulerOrigin) this.notifyPersistedSendRejected(sessionId, message, item);
      log.warn(
        schedulerOrigin
          ? 'session closed before dispatch after persistence; dropped scheduler prompt (no user retry)'
          : 'session closed before dispatch after persistence; kept active-turn recovery',
        {
          sessionId,
          clientId: item.clientId,
        },
      );
      if (schedulerOrigin) this.scheduleDrain(sessionId, 'scheduler-prompt-session-closed');
      return;
    }

    if (active.persisting) {
      recordPendingTerminalEvent(active, { type: 'error', message });
      state.error = message;
      clearErrorProjectionSignals(state);
      state.recovery = null;
      return;
    }

    state.activeTurn = null;
    if (item.autoResume) {
      this.discardAutoResumeBeforeDispatch(sessionId, item);
      return;
    }
    this.restoreBatchRows(state, active.batchItems ?? [item]);
    state.error = message;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = { kind: 'queue-head', clientId: item.clientId };
  }

  // Stop 可能赢在 getSdkSessionId 或 beforeDispatchUserTurn 等 pre-vendor
  // await 窗口；此时 maker-core reservation 还没创建，只能由 coordinator
  // 自己失效这一轮 drain。
  private cancelPreSendActiveTurn(
    sessionId: string,
    state: SessionInputState,
    preserveQueue: boolean,
    options?: { allowUnreservedHostSend?: boolean },
  ): void {
    const active = state.activeTurn;
    if (!active || !isActiveTurnBeforeVendorDispatch(active, options)) return;
    this.abortInputBoundary(sessionId);
    state.generation += 1;
    state.activeTurn = null;
    const item = active.item;
    if (!item) return;
    if (active.batchItems && active.batchItems.length > 1) {
      if (!preserveQueue) {
        for (const member of active.batchItems) {
          if (active.batchPersistedClientIds?.has(member.clientId)) {
            this.notifyUndispatchedUserTurn(sessionId, member, 'cancelled');
          } else this.deps.onDiscardedQueuedMessage?.(sessionId, member);
        }
        return;
      }
      // Rows persist head first, so a stored follower implies a stored head.
      if (!active.batchPersistedClientIds?.has(item.clientId)) {
        this.restoreBatchRows(state, active.batchItems);
        return;
      }
      // The head keeps the single-input Stop outcome; its followers return to the queue.
      this.notifyUndispatchedUserTurn(sessionId, item, 'cancelled');
      this.setActiveTurnRecovery(state, item);
      this.splitBatchBeforeDispatch(sessionId, state, active, item);
      return;
    }
    if (active.persisted) {
      this.notifyUndispatchedUserTurn(sessionId, item, 'cancelled');
      // 第六条终态路径(本轮自查补上,不是等 reviewer 报的):用户 Stop 赢在 pre-vendor
      // await 窗口。scheduler 的 prompt 同样不留重试入口 —— runner 会按 abort 收口这一轮,
      // 克隆重跑没有 FireContext 回调也不计 run 账(判据内建在 setActiveTurnRecovery)。
      // 这里**不**补 scheduleDrain:Stop(keepQueue) 的语义就是把队列停下等用户 resume,
      // 唤醒 drain 会与用户的显式暂停相抵。
      if (preserveQueue) this.setActiveTurnRecovery(state, item);
      return;
    }
    if (!preserveQueue) {
      for (const member of active.batchItems ?? [item]) this.deps.onDiscardedQueuedMessage?.(sessionId, member);
      return;
    }
    this.restoreBatchRows(state, active.batchItems ?? [item]);
  }

  /** 用户动作发生时撤销尚未交给 vendor 的自动续跑项。 */
  private supersedePendingAutoResumeRecoveries(sessionId: string): void {
    for (const [clientId, pending] of this.pendingAutoResumeRecoveries) {
      if (pending.sessionId === sessionId) {
        this.pendingAutoResumeRecoveries.delete(clientId);
        this.autoResumeDispatchAttempts.delete(clientId);
      }
    }
    const state = this.states.get(sessionId);
    if (state) {
      state.autoResumeAttemptToken = null;
      state.providerContinuationCandidate = undefined;
    }
  }

  /**
   * 自动续跑项在 pre-vendor 边界被丢弃时恢复原错误入口。
   * 返回 false 表示它已经被用户动作取代、会话已清空，或已跨过 dispatch 边界。
   */
  restoreAutoResumeRecovery(
    sessionId: string,
    clientId: string,
    attemptToken: number | null,
  ): boolean {
    const pending = this.pendingAutoResumeRecoveries.get(clientId);
    if (!pending) return false;
    const state = this.states.get(sessionId);
    if (
      pending.sessionId !== sessionId ||
      pending.attemptToken !== attemptToken ||
      state !== pending.stateRef ||
      (attemptToken !== null && state.autoResumeAttemptToken !== attemptToken)
    ) {
      return false;
    }
    this.pendingAutoResumeRecoveries.delete(clientId);
    state.error = pending.error;
    state.errorReason = pending.errorReason;
    state.errorPersistBinding = pending.errorPersistBinding;
    state.toolLoop = pending.toolLoop;
    state.outputLimit = pending.outputLimit;
    state.stickyError = pending.stickyError;
    state.recovery = pending.recovery;
    state.autoResumePending = pending.autoResumeInfo;
    this.emit(sessionId);
    return true;
  }

  private discardAutoResumeBeforeDispatch(sessionId: string, item: AgentInputQueuedMessage): void {
    // This item has already left pendingQueue but never crossed vendor dispatch. Reuse the
    // existing host cleanup boundary; register owns the single recovery/finalize operation.
    this.autoResumeDispatchAttempts.delete(item.clientId);
    this.deps.onDiscardedQueuedMessage?.(sessionId, item);
    this.discardReplayFollowers(sessionId, item);
  }

  /** Replay copies behind a retry copy are never sent without it; they share its discard. */
  private discardReplayFollowers(sessionId: string, head: AgentInputQueuedMessage): void {
    const replay = this.replayBatches.get(head);
    if (!replay) return;
    this.replayBatches.delete(head);
    const state = this.getState(sessionId);
    state.pendingQueue = state.pendingQueue.filter(item => !replay.followers.includes(item));
    for (const follower of replay.followers) {
      this.removePendingCompactWaitClientId(state, follower.clientId);
      this.autoResumeDispatchAttempts.delete(follower.clientId);
      this.deps.onDiscardedQueuedMessage?.(sessionId, follower);
    }
  }

  /** 自动续跑项已真正进入 vendor，之后不再需要 pre-vendor 回滚信息。 */
  private commitAutoResumeDispatch(
    sessionId: string,
    item: AgentInputQueuedMessage,
    confirmation: 'confirmed' | 'unconfirmed' = 'confirmed',
  ): void {
    const pending = this.pendingAutoResumeRecoveries.get(item.clientId);
    this.pendingAutoResumeRecoveries.delete(item.clientId);
    this.autoResumeDispatchAttempts.delete(item.clientId);
    const attemptToken = item.autoResumeInfo?.sessionTotal;
    const state = this.getState(sessionId);
    if (
      item.autoResume &&
      typeof attemptToken === 'number' &&
      state.autoResumeAttemptToken === attemptToken
    ) {
      const failedSteer = state.detachedSteerPersistenceError;
      if (
        confirmation === 'confirmed' &&
        pending?.stateRef === state &&
        pending.attemptToken === attemptToken &&
        failedSteer?.recoveryClientId === pending.recovery.item.clientId
      ) {
        state.detachedSteerPersistenceError = null;
      }
      state.autoResumeAttemptToken = null;
    }
  }

  /**
   * 记录同一自动续跑项的 transient busy 失败；达到上限时就地放弃并交回原错误。
   * 普通用户消息仍沿用原有无限等待语义，只有隐藏 auto item 需要硬边界。
   */
  private abandonAutoResumeAfterTransientFailure(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    reason: string,
  ): boolean {
    if (!item.autoResume) return false;
    const attempts = (this.autoResumeDispatchAttempts.get(item.clientId) ?? 0) + 1;
    this.autoResumeDispatchAttempts.set(item.clientId, attempts);
    if (attempts < MAX_AUTO_RESUME_DISPATCH_ATTEMPTS) return false;

    this.autoResumeDispatchAttempts.delete(item.clientId);
    state.activeTurn = null;
    state.pendingQueue = state.pendingQueue.filter((queued) => queued.clientId !== item.clientId);
    this.removePendingCompactWaitClientId(state, item.clientId);
    this.clearCredentialSwitchWait(state);
    this.discardAutoResumeBeforeDispatch(sessionId, item);
    log.warn('auto-resume dispatch budget exhausted while provider stayed busy', {
      sessionId,
      clientId: item.clientId,
      attempts,
      reason,
    });
    this.emit(sessionId);
    this.deps.onQueueEmptied?.(sessionId);
    // Exhausting the hidden auto-resume must not strand work queued behind it.
    // The retry timer has been consumed at this boundary, so wake any FIFO
    // tail explicitly once the auto item is removed.
    if (state.pendingQueue.length > 0 || state.pendingCompacts.length > 0) {
      this.scheduleDrain(sessionId, 'auto-resume-budget-exhausted');
    }
    return true;
  }

  /**
   * 用户接管时撤销已经离队、但尚未交给 vendor 的隐藏自动续跑。
   * 持久化前走 discard 回调，持久化后走 undispatched 回调，两条既有 host 边界都会结算
   * suppressed error 与 guard pending 状态。
   */
  private cancelPreparedAutoResume(sessionId: string, state: SessionInputState): boolean {
    this.cancelRemoteStartupLease(state);
    const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
    if (startupAdmissionInput) {
      // Startup recovery owns the original non-autoResume queue item. Cancelling
      // its token must also end the activity and deferred delivery receipt.
      state.autoResumePending = null;
      state.autoResumeAttemptToken = null;
      this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
      this.emit(sessionId);
    }
    const queuedClientIds = state.pendingQueue
      .filter((item) => item.autoResume)
      .map((item) => item.clientId);
    if (this.isContinuationOnlyAutoResume(sessionId)) {
      state.workerRecoveryAbandonment += 1;
    }
    this.supersedePendingAutoResumeRecoveries(sessionId);
    for (const clientId of queuedClientIds) this.remove(sessionId, clientId);

    const active = state.activeTurn;
    const item = active?.item;
    if (!active || !item?.autoResume || !isActiveTurnBeforeVendorDispatch(active)) {
      return queuedClientIds.length > 0 || startupAdmissionInput !== undefined;
    }
    const persisted = active.persisted;
    this.cancelPreSendActiveTurn(sessionId, state, false);
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'auto-resume-cancelled');
    log.info('cancelled prepared auto-resume', {
      sessionId,
      clientId: item.clientId,
      runId: item.origin?.kind === 'scheduler' ? item.origin.runId : undefined,
      persisted,
      queuedClientIds,
    });
    return true;
  }

  private fallbackPreparedAsTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
    removeFromQueue: boolean,
  ): void {
    const state = this.getState(sessionId);
    // 插话回落成普通派发 = 也是一条新用户输入。普通 composer / 队列项可能在
    // scheduler 自动续跑退避期间走到这里，必须先同步作废那一轮的 waiter，避免
    // fallback turn 的 text/done 被旧 run 消费。scheduler 自己与 UI Continue 仍保留
    // 各自的续跑归属，不按无关用户输入处理。
    if (isAutomaticOriginItem(item)) {
      if (!isSchedulerOriginItem(item)) this.deps.onAutomaticEnqueue?.(sessionId, item);
    } else if (!isUiContinuationItem(item) && item.silent !== true) {
      this.deps.onUserEnqueue?.(sessionId);
      this.deps.previewQueuedUserTurn?.(sessionId, item);
    }
    this.abandonActiveTurnRecoveryForUserAction(state, this.isOwnerTakeoverInput(item));
    this.clearErrorUnlessQueueHeadBlocked(state, item.clientId);
    this.clearSteeringMarker(state, item.clientId);
    state.queueEditLocks = state.queueEditLocks.filter((id) => id !== item.clientId);
    const hadOtherPausedQueueItems =
      !removeFromQueue &&
      state.queuePaused &&
      state.pendingQueue.some((queued) => queued.clientId !== item.clientId);
    this.movePreparedItemToQueueFront(state, item);
    this.movePendingCompactWaitClientIdToFront(state, item.clientId);
    if (
      state.credentialSwitchWait &&
      state.pendingQueue[0]?.clientId !== state.credentialSwitchWait.clientId
    ) {
      this.clearCredentialSwitchWait(state);
    }
    if (!removeFromQueue) {
      // A direct composer steer jumping ahead of queued messages must run on its
      // own turn and never coalesce with queued followers behind it.
      this.priorityInputs.add(item);
    }
    if (hadOtherPausedQueueItems) {
      // Keep the paused queue paused behind this jump-the-queue composer message;
      // only this single item crosses the queuePaused gate.
      this.pauseBypassInputs.add(item);
    } else {
      state.queuePaused = false;
      state.queuePausedByRestore = false;
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'steer-fallback');
  }

  private movePreparedItemToQueueFront(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
  ): void {
    const existingIndex = state.pendingQueue.findIndex((q) => q.clientId === item.clientId);
    if (existingIndex >= 0) {
      // `item` may carry a trusted snapshot restored by steer(). Keep that
      // prepared value when materializing the fallback turn; otherwise the
      // marker-only queue row would be re-used and the next drain would fail
      // closed because its snapshot is missing.
      state.pendingQueue.splice(existingIndex, 1);
    }
    state.pendingQueue.unshift(item);
  }

  private releaseAbortLockAndDrain(
    sessionId: string,
    reason: string,
    opts?: { clearActiveTurn?: boolean; preserveAbortBoundaryToken?: boolean },
  ): void {
    const state = this.getState(sessionId);
    if (opts?.clearActiveTurn) {
      // Claude's abort promise is a real drain boundary. Codex is not: its
      // interrupt RPC can resolve before the active turn is actually closed,
      // so stop() only requests this path for non-Codex agents.
      state.activeTurn = null;
    }
    if (!state.queueAbortPending && !opts?.clearActiveTurn) return;
    state.queueAbortPending = false;
    if (!opts?.preserveAbortBoundaryToken) {
      this.clearAbortReconcileRetry(state);
      state.abortBoundaryToken = null;
    }
    this.emit(sessionId);
    this.scheduleDrain(sessionId, reason);
  }

  /**
   * A stop abort is scoped to the turn that existed when stop was requested.
   * A non-preserving stop does not keep the abort lock, so a new enqueue may
   * start another turn before the old vendor abort promise settles. Invalidate
   * the old token at that new-turn boundary; otherwise the late abort callback
   * would pass the state/generation check and clear the replacement turn.
   */
  private invalidateAbortBoundaryForNewTurn(state: SessionInputState): void {
    this.clearAbortReconcileRetry(state);
    state.abortBoundaryToken = null;
    state.lastStopPreservedQueue = false;
    state.lastStopPauseQueue = false;
    state.retractedSteerUuids.clear();
  }

  private recordAcceptedSteer(
    state: SessionInputState,
    messageUuid: string,
    item: AgentInputQueuedMessage,
    generation: number,
    clearBoundaryMs: number | null,
    vendorTurnGeneration: number | null,
  ): void {
    if (isHostGeneratedSteerItem(item)) return;
    state.acceptedSteersByUuid.set(messageUuid, {
      item,
      generation,
      clearBoundaryMs,
      vendorTurnGeneration,
      messageUuid,
    });
    while (state.acceptedSteersByUuid.size > 32) {
      const oldestKey = state.acceptedSteersByUuid.keys().next().value;
      if (oldestKey === undefined) break;
      state.acceptedSteersByUuid.delete(oldestKey);
    }
  }

  private maybeRequeueDirectSteerCancelledByStop(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    steerGeneration: number,
    steerClearBoundaryMs: number | null,
    steerRequestToken: symbol,
    opts: Parameters<AgentInputCoordinator['steer']>[2] & { controlInput?: { fromQueue: boolean } } | undefined,
    steersStoredQueueItem: boolean,
  ): boolean {
    if (
      steersStoredQueueItem ||
      opts?.controlInput !== undefined ||
      opts?.fallbackToTurn === false ||
      isHostGeneratedSteerItem(item)
    ) {
      return false;
    }
    if (
      state.generation !== steerGeneration ||
      state.clearBoundaryMs !== steerClearBoundaryMs ||
      !state.lastStopPreservedQueue ||
      !this.isLatestSteerRequest(sessionId, item.clientId, steerRequestToken)
    ) {
      return false;
    }
    this.prependQueueHeadIfMissing(state, item);
    if (state.lastStopPauseQueue) {
      state.queuePaused = true;
      state.queuePausedByRestore = false;
    }
    return true;
  }

  private reconcileAbortBoundary(
    sessionId: string,
    state: SessionInputState,
    abortBoundaryGeneration: number,
    abortBoundaryToken: symbol,
    source: string,
  ): void {
    const current = this.states.get(sessionId);
    if (
      current !== state ||
      current.generation !== abortBoundaryGeneration ||
      current.abortBoundaryToken !== abortBoundaryToken
    ) {
      return;
    }

    let reconciledIdle = false;
    try {
      reconciledIdle = this.deps.reconcileTurnIdle?.(sessionId) === true;
    } catch (err) {
      // A best-effort reconciliation must never prevent the retry path from
      // keeping the boundary fail-closed.
      log.warn('reconcileTurnIdle after abort failed', {
        sessionId,
        source,
        error: errorMessage(err),
      });
    }
    if (reconciledIdle) {
      this.releaseAbortLockAndDrain(sessionId, 'abort-idle-reconciled', { clearActiveTurn: true });
      return;
    }

    let agentKind: AgentInputCreateOpts['agentKind'] | null = null;
    try {
      agentKind = this.deps.getAgentKind(sessionId);
    } catch (err) {
      log.warn('agent kind lookup failed during abort reconciliation', {
        sessionId,
        source,
        error: errorMessage(err),
      });
    }

    let liveTurnRunning = true;
    try {
      liveTurnRunning = this.deps.isTurnRunning(sessionId);
    } catch (err) {
      log.warn('live turn-state lookup failed during abort reconciliation', {
        sessionId,
        source,
        error: errorMessage(err),
      });
    }

    // Claude can release its queue lock as soon as abort settles, but keep the
    // boundary token while the live turn is still running so a delayed idle
    // reconciliation can clear stale tracker state without touching a newer
    // turn. Codex keeps queueAbortPending until idle is authoritative.
    //
    // During an owner-boundary replacement the agent kind can temporarily be
    // unknown. That is not proof that the boundary is gone: keep retrying while
    // the queue lock or live turn says work may still exist, but remain
    // fail-closed until a later reconciliation proves the Session is idle.
    const shouldRetry = current.queueAbortPending || liveTurnRunning;
    if (agentKind === 'claude-code' && (current.queueAbortPending || current.activeTurn !== null)) {
      this.releaseAbortLockAndDrain(sessionId, 'abort-promise', {
        clearActiveTurn: true,
        preserveAbortBoundaryToken: shouldRetry,
      });
    }
    if (shouldRetry) {
      this.scheduleAbortReconcileRetry(
        sessionId,
        current,
        abortBoundaryGeneration,
        abortBoundaryToken,
      );
    } else if (!current.queueAbortPending && current.activeTurn === null) {
      // Nothing remains that this stop boundary can own. Do not leave a stale
      // token behind after the one-shot Claude cleanup path has completed.
      current.abortBoundaryToken = null;
    }
  }

  private scheduleAbortReconcileRetry(
    sessionId: string,
    state: SessionInputState,
    abortBoundaryGeneration: number,
    abortBoundaryToken: symbol,
  ): void {
    if (state.abortReconcileRetryTimer) return;
    state.abortReconcileRetryTimer = setTimeout(() => {
      const current = this.states.get(sessionId);
      if (current === state) current.abortReconcileRetryTimer = null;
      if (
        current !== state ||
        current.generation !== abortBoundaryGeneration ||
        current.abortBoundaryToken !== abortBoundaryToken
      ) {
        return;
      }
      this.reconcileAbortBoundary(
        sessionId,
        current,
        abortBoundaryGeneration,
        abortBoundaryToken,
        'abort-retry',
      );
    }, SESSION_RUNNING_RETRY_DELAY_MS);
  }

  private clearAbortReconcileRetry(state: SessionInputState): void {
    if (state.abortReconcileRetryTimer) {
      clearTimeout(state.abortReconcileRetryTimer);
    }
    state.abortReconcileRetryTimer = null;
  }

  private registerSteerAbortController(
    sessionId: string,
    clientId: string,
    controller: AbortController,
  ): void {
    let byClientId = this.steerAbortControllers.get(sessionId);
    if (!byClientId) {
      byClientId = new Map<string, AbortController>();
      this.steerAbortControllers.set(sessionId, byClientId);
    }
    byClientId.set(clientId, controller);
  }

  private clearSteerAbortController(
    sessionId: string,
    clientId: string,
    expectedController?: AbortController,
  ): void {
    const byClientId = this.steerAbortControllers.get(sessionId);
    if (!byClientId) return;
    if (expectedController && byClientId.get(clientId) !== expectedController) return;
    byClientId.delete(clientId);
    if (byClientId.size === 0) this.steerAbortControllers.delete(sessionId);
  }

  private abortSteerTransactions(sessionId: string): void {
    const byClientId = this.steerAbortControllers.get(sessionId);
    if (!byClientId) return;
    // Stop/close are pre-accept boundaries for 插话. The marker is only UI
    // state; aborting the controller is the part that prevents maker-core from
    // injecting the message after the user has already stopped the task.
    for (const controller of byClientId.values()) controller.abort();
    this.steerAbortControllers.delete(sessionId);
  }

  private beginSteerRequest(sessionId: string, clientId: string): symbol {
    const token = Symbol('agent-input-steer-request');
    let byClientId = this.steerRequestLineages.get(sessionId);
    if (!byClientId) {
      byClientId = new Map();
      this.steerRequestLineages.set(sessionId, byClientId);
    }
    const existing = byClientId.get(clientId);
    if (existing) {
      existing.latestToken = token;
      existing.unsettledTokens.add(token);
    } else {
      byClientId.set(clientId, { latestToken: token, unsettledTokens: new Set([token]) });
    }
    return token;
  }

  private isLatestSteerRequest(sessionId: string, clientId: string, token: symbol): boolean {
    return this.steerRequestLineages.get(sessionId)?.get(clientId)?.latestToken === token;
  }

  private settleSteerRequest(sessionId: string, clientId: string, token: symbol): void {
    const byClientId = this.steerRequestLineages.get(sessionId);
    const lineage = byClientId?.get(clientId);
    if (!byClientId || !lineage) return;
    lineage.unsettledTokens.delete(token);
    // Keep latestToken as a tombstone while an older callback is still pending. Otherwise a
    // replacement that settles first would make the old request look current again.
    if (lineage.unsettledTokens.size > 0) return;
    byClientId.delete(clientId);
    if (byClientId.size === 0) this.steerRequestLineages.delete(sessionId);
  }

  getLastUserActionAt(sessionId: string): number | null {
    return this.states.get(sessionId)?.lastUserActionAt ?? null;
  }

  private noteUserAction(sessionId: string): void {
    // Use host time, not a remote sender's clock. State clear/owner teardown also
    // clears this clock; an app restart has no running turn to yield to.
    const state = this.getState(sessionId);
    state.lastUserActionAt = Date.now();
    state.activeTurn?.reconnectRecovery?.abort();
    state.providerContinuationCandidate = undefined;
    this.deps.onUserAction?.(sessionId);
  }

  private touchUserSend(sessionId: string, atMs?: number): void {
    // 真人接手在派发/落库失败时也成立；限额预算与渠道 turn 的认领分别通知。
    this.noteUserAction(sessionId);
    void this.deps.touchUserSend(sessionId, atMs).catch((err) => {
      log.warn('touchUserSend failed', { sessionId, error: errorMessage(err) });
    });
  }

  private isOwnerTakeoverInput(item: AgentInputQueuedMessage): boolean {
    return !isAutomaticOriginItem(item)
      && !item.autoResume
      && !item.clientId.startsWith('plugin-task:')
      && isOwnerOwnMessage({ ...item, appMessageGuard: queuedAppMessageGuard(item) })
      && !getDeviceLinkInvokeContext()?.sharedTask;
  }

  private clearTurnRecoveryForNewInput(state: SessionInputState, revokeOwnerFailover = false): void {
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    markPendingTerminalSupersededByUser(state.activeTurn);
    this.abandonActiveTurnRecoveryForUserAction(state, revokeOwnerFailover);
    this.clearErrorUnlessQueueHeadBlocked(state);
  }

  private clearErrorUnlessQueueHeadBlocked(
    state: SessionInputState,
    explicitClientId?: string,
  ): void {
    if (state.recovery?.kind === 'queue-head' && state.recovery.clientId !== explicitClientId) {
      return;
    }
    if (state.recovery?.kind === 'active-turn') {
      return;
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
  }

  /**
   * 用户后续动作放弃 active-turn 重试入口。错误的本质是
   * "上一条消息执行失败了",用户此后**主动发出的新消息**(composer 发送 / 插话
   * 回落派发)就是对"要不要重试"的表态 —— 清掉错误横幅与重试入口,让新消息正常
   * 派发,不再默默排队等一个可能没被注意到的重试按钮。失败消息已落库、仍在会话
   * 里可手动重发;「重试」按钮与新输入赛跑时后到的 retryLastError 读到
   * recovery=null 即 no-op,无双发风险。
   * 手动 compact 同样表达"先压缩而非重试上一轮":必须先清 recovery,再按真实
   * dispatch boundary 决定立即派发或排队,否则上下文耗尽后的空闲会话会被误报 busy。
   *
   * 边界(刻意不收进来的入口):
   * - resume(继续队列)**不**放弃:Stop 中断留下的 recovery 可能是"已落库但从未
   *   派发"的消息,继续队列直接跳过它等于静默丢失,必须由用户显式点重试/删除;
   * - queue-head recovery 不在此列:失败消息还躺在队首,自动清等于静默重发。
   *
   * 覆盖范围说明:active-turn recovery 有三个来源 —— 终态错误、Stop 赢在
   * pre-send 窗口、持久化后派发失败。后两类的消息同样"已落库但从未派发",
   * 新输入把它们一并放弃(消息留在会话里,不再自动重发)。与 resume 的区别:
   * resume 只是"放行队列"的机械操作,用户未必意识到有一条没发出去;而打字发
   * 新消息是对会话现状的明确表态,三类来源一视同仁(2026-07-13 拍板口径
   * "上一条消息失败了 → 新消息 = 不重试",Stop/派发失败同属"没执行成功")。
   */
  private abandonActiveTurnRecoveryForUserAction(state: SessionInputState, revokeOwnerFailover = false): void {
    if (revokeOwnerFailover) this.revokeOwnerManualCompanionFailover(state);
    if (state.recovery?.kind !== 'active-turn') return;
    this.ownerManualCompanionFailoverItems.delete(state.recovery.item);
    state.workerRecoveryAbandonment += 1;
    state.error = null;
    clearErrorProjectionSignals(state);
    state.stickyError = null;
    state.recovery = null;
  }

  private hasMatchingWorkerRecovery(
    state: SessionInputState,
    source: NonNullable<ActiveTurn['workerRecoverySource']>,
  ): boolean {
    if (source.recoveryAbandonment !== state.workerRecoveryAbandonment) return false;
    if (
      state.recovery?.kind === 'active-turn' &&
      state.recovery.item.clientId === source.item.clientId &&
      isContinuationOnlyAutoResumeReason(state.autoResumePending?.reason)
    ) return true;
    // After backoff the queued or preparing retry still owns the original recovery.
    return state.autoResumeAttemptToken !== null &&
      Array.from(this.pendingAutoResumeRecoveries.values()).some((pending) =>
        pending.stateRef === state && pending.attemptToken === state.autoResumeAttemptToken &&
        pending.recovery.item.clientId === source.item.clientId &&
        isContinuationOnlyAutoResumeReason(pending.autoResumeInfo?.reason),
      );
  }

  private removePendingCompactWaitClientId(state: SessionInputState, clientId: string): void {
    state.pendingCompacts = state.pendingCompacts.map((entry) => ({
      ...entry,
      waitForClientIds: entry.waitForClientIds.filter((id) => id !== clientId),
    }));
  }

  private prependPendingCompactWaitClientId(state: SessionInputState, clientId: string): void {
    state.pendingCompacts = state.pendingCompacts.map((entry) => ({
      ...entry,
      waitForClientIds: entry.waitForClientIds.includes(clientId)
        ? entry.waitForClientIds
        : [clientId, ...entry.waitForClientIds],
    }));
  }

  private movePendingCompactWaitClientIdToFront(state: SessionInputState, clientId: string): void {
    state.pendingCompacts = state.pendingCompacts.map((entry) => ({
      ...entry,
      waitForClientIds: [clientId, ...entry.waitForClientIds.filter((id) => id !== clientId)],
    }));
  }

  private recoverPersistedSchedulerPreparation(
    sessionId: string,
    state: SessionInputState,
    active: ActiveTurn,
    item: AgentInputQueuedMessage,
    message: string,
    outcome: unknown,
  ): boolean {
    // Only the pre-vendor hook boundary is proven safe here. An uncertain send,
    // permission rejection or a user cancellation must not acquire a new retry.
    if (item.origin?.kind !== 'scheduler' || !item.origin.runId
      || active.dispatchLifecycle !== 'awaiting-dispatch-hooks'
      // Shared reconnect runs preparation again after the runner already
      // accepted the original input. Its acceptance cannot be transferred.
      || active.schedulerAccepted
      || state.queueAbortPending || state.autoResumePending) return false;
    const failure = outcome as { code?: unknown; reason?: unknown } | null;
    if (isTurnDispatchUnconfirmedError(outcome) || failure?.code === 'PRECONDITION_FAILED'
      || failure?.reason === 'cancelled-before-dispatch'
      || message.startsWith('[SEND_CANCELLED_BEFORE_DISPATCH]')) return false;
    // Only the local typed budget authorizes the backoff retry. Provider text,
    // even with the same wording, is never proof that dispatch did not happen.
    const signals = outcome instanceof SnapshotOperationDeadlineError
      ? { reason: 'scheduler-snapshot-preparation' } : undefined;
    if (!this.isResumableTurnErrorCandidate(sessionId, message, signals, item)) return false;
    this.setActiveTurnRecovery(state, item, { allowSchedulerAutoResume: true });
    const takeover = this.notifyResumableTurnError(sessionId, item, message, signals, false);
    if (!takeover) {
      this.setActiveTurnRecovery(state, item, { persistedFailure: true });
      return false;
    }
    state.error = null;
    state.autoResumePending = takeover;
    state.autoResumeAttemptToken = takeover.sessionTotal;
    return true;
  }

  /**
   * **唯一的 active-turn recovery 出口。**任何终态路径想留「重试上一轮」入口都必须经这里,
   * 不要再直接写 `state.recovery = { kind: 'active-turn', ... }`。
   *
   * Schedule 的瞬时错误与账号限额可保留 recovery，复用普通聊天的恢复路径；
   * 其余失败由 runner 收口；仍在历史里的失败输入可单独授予隐藏续跑资格，
   * 不保留或重放旧 scheduler prompt。
   *
   * @returns `kept` = 留下了;`dropped-scheduler` = 因 scheduler 来源被摘掉,此时队列少了
   * 「用户点 clearError / Retry」这个唤醒源,调用方通常要补一次 scheduleDrain(Stop 那条
   * 刻意不补,见调用处);`no-item` = 控制类 turn 本就没有可重试的消息,行为与改造前一致
   * (不留 recovery 也不唤醒)。三态刻意分开:合成布尔会让 no-item 混进需要唤醒的那一类,
   * 悄悄改掉控制类 turn 的既有行为。
   */
  private setActiveTurnRecovery(
    state: SessionInputState,
    item: AgentInputQueuedMessage | null | undefined,
    opts?: { allowSchedulerAutoResume?: boolean; persistedFailure?: boolean },
  ): 'kept' | 'dropped-scheduler' | 'no-item' {
    state.errorCanContinue = false;
    if (!item) {
      state.recovery = null;
      return 'no-item';
    }
    if (isSchedulerManagedInput(item) && !opts?.allowSchedulerAutoResume) {
      state.recovery = null;
      // This is the sole granting boundary. Stop, rewound rows and controls
      // never pass persistedFailure; dispatch errors and terminal settlement do.
      state.errorCanContinue = opts?.persistedFailure === true;
      return 'dropped-scheduler';
    }
    state.recovery = { kind: 'active-turn', item };
    return 'kept';
  }

  /**
   * 问 host「这个可续跑的 turn 失败要不要由自愈接管」。
   *
   * @returns true = host 已接管(它会在退避后调 autoRetryLastError);此时调用方**不设**
   * state.error,红横幅留给最终失败。host 未注入、抛异常或拒绝接管都返回 false，退回
   * 常规错误呈现 —— 自愈是增强,不能因为它的实现问题让失败无声无息。
   */
  private isProviderGroupPreferredError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
  ): boolean {
    const cause = this.getProviderGroupSwitchCandidate(sessionId, item, message, signals, false);
    return cause === 'overload' || cause === 'usage-limit'
      || (signals?.reason === 'remote_agent_restarted' && cause !== null);
  }

  private notifyResumableTurnError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    preferProviderGroup = true,
  ): AutoResumeInfo | null {
    if (this.providerGroupOnlyDirectInputs.has(item)) return null;
    if (signals?.reason === 'codex_reconnect_stalled') {
      const recovery = this.states.get(sessionId)?.recovery;
      if (recovery?.kind === 'active-turn' && recovery.item === item) {
        this.reconnectRecoveryNotes.set(recovery, codexReconnectRecoveryNote(signals));
      }
    }
    if (!this.deps.onResumableTurnError) return null;
    // 容量/额度错误到达终态时先交给供应商组；组异步拒绝后，
    // resumeAfterProviderGroupDeclined 以 preferProviderGroup=false 回到原有恢复。
    // 其他中断仍先走自愈(如断线后在原电脑恢复)；不能交给组的输入也保持原有处理。
    if (preferProviderGroup && this.isProviderGroupPreferredError(sessionId, item, message, signals)) {
      return null;
    }
    try {
      const recovery = this.states.get(sessionId)?.recovery;
      const hookSignals: InterruptedTurnErrorSignals = { ...signals, message };
      if (signals?.reason === 'codex_reconnect_stalled' && recovery) {
        this.reconnectRecoveries.set(recovery, 'accepted');
        hookSignals.recordReconnectHandoff = handoff => {
          this.reconnectRecoveries.set(recovery, handoff);
          signals.recordReconnectHandoff?.(handoff);
        };
      }
      return this.deps.onResumableTurnError(sessionId, hookSignals, item) ?? null;
    } catch (err) {
      log.warn('onResumableTurnError failed', { sessionId, error: errorMessage(err) });
      return null;
    }
  }

  /**
   * host 放弃自愈（补发被抢先、派发失败、或退避窗口内目标已消失）→ 清接管态，并把当初
   * 压住的错误回落成常规呈现（横幅 + 「继续任务」）。
   *
   * `message` 省略时只清接管态：那对应「用户自己已经接手」（recovery 也已被清），此时
   * 再弹一条横幅只会打扰他。
   */
  /**
   * 自愈是否仍在接管中（退避窗口内、还没补发）。
   *
   * host 用它决定「这条 error 行要不要落库」——判据必须是 coordinator 的实时状态而不是
   * host 自己的标记：退避期间用户可能已经自己发了消息（enqueue 会清接管态），那之后新
   * turn 的失败必须照常落库，不能被上一次的接管标记连带压住。
   */
  isAutoResumePending(sessionId: string): boolean {
    return (this.states.get(sessionId)?.autoResumePending ?? null) !== null;
  }

  markSharedReconnectPending(sessionId: string, clientId: string): void {
    const item = this.states.get(sessionId)?.activeTurn?.item;
    if (item?.clientId === clientId && item.origin?.kind === 'scheduler' && item.origin.runId) {
      this.sharedReconnectClaims.set(sessionId, { clientId, runId: item.origin.runId });
    }
  }

  clearSharedReconnectPending(sessionId: string, clientId: string): void {
    if (this.sharedReconnectClaims.get(sessionId)?.clientId === clientId) {
      this.sharedReconnectClaims.delete(sessionId);
    }
  }

  /** A scheduler send is awaiting the same-id replacement opened by shared reconnect recovery. */
  isSharedReconnectPending(sessionId: string, runId: string): boolean {
    return this.sharedReconnectClaims.get(sessionId)?.runId === runId;
  }

  getAutoResumeAttemptToken(sessionId: string): number | null {
    return this.getState(sessionId).autoResumeAttemptToken;
  }

  /**
   * unexpected close 只交棒 stall/idle/reconnect 的 CONTINUE-only 续跑。
   * generic auto-retry（empty-response / overload）会克隆原文，不能跟着 Session 重建走。
   */
  isContinuationOnlyAutoResume(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (isContinuationOnlyAutoResumeReason(state.autoResumePending?.reason)) return true;
    const activeItem =
      state.activeTurn?.item && !isActiveTurnDispatched(state.activeTurn)
        ? state.activeTurn.item
        : null;
    const items = activeItem ? [activeItem, ...state.pendingQueue] : state.pendingQueue;
    return items.some(
      (item) =>
        item.autoResume === true &&
        isContinuationOnlyAutoResumeReason(item.autoResumeInfo?.reason),
    );
  }

  /**
   * Hidden auto-resume CONTINUE is already in pendingQueue, or is the
   * not-yet-dispatched active turn. Unexpected close must preserve and wake it.
   */
  hasQueuedAutoResume(sessionId: string): boolean {
    const state = this.getState(sessionId);
    if (state.pendingQueue.some((item) => item.autoResume === true)) return true;
    const active = state.activeTurn;
    return Boolean(active?.item?.autoResume && !isActiveTurnDispatched(active));
  }

  /**
   * An auto-resume item has already entered `sendToAgent` and has not yet
   * reserved a vendor turn. Planned pre-send runtime refreshes / native-session
   * rebuilds triggered by that send must preserve its auto-resume bookkeeping,
   * scheduler claim, and pre-vendor rollback recovery.
   */
  hasInFlightPreSendAutoResume(sessionId: string): boolean {
    const active = this.states.get(sessionId)?.activeTurn;
    return Boolean(
      active?.item?.autoResume === true &&
      active.sendStarted &&
      !isActiveTurnDispatched(active) &&
      active.vendorTurnGeneration === null,
    );
  }

  /** Exact owner for a deferred resumable terminal error, before it is decided. */
  getAutoResumeDeferredOwner(sessionId: string): SuppressedTurnErrorOwner | null {
    const active = this.getState(sessionId).activeTurn;
    if (!active?.item) return null;
    const pending = active.pendingTerminalEvent;
    if (pending?.type !== 'error' || pending.resumableCandidate !== true) {
      return null;
    }
    return { generation: active.generation, clientId: active.item.clientId };
  }

  isAutoResumeAttemptCurrent(sessionId: string, attemptToken: number): boolean {
    return this.getState(sessionId).autoResumeAttemptToken === attemptToken;
  }

  /**
   * 有一条 terminal error 正被「可能接管」按住、还没走到决策（见
   * `isResumableTurnErrorCandidate` 与 `ActiveTurnTerminalEvent.resumableCandidate`）。
   *
   * host 用它把 error 行的落库也一起推迟到决策之后：不推迟的话，「error 早于持久化完成」
   * 的时序下 error 行会先落库、接管随后成功，历史里就同时留下错误卡和重连行，
   * 而且已经落库的那条压不回去了（codex P1）。
   */
  isAutoResumeDeferred(sessionId: string): boolean {
    const pending = this.states.get(sessionId)?.activeTurn?.pendingTerminalEvent;
    return pending?.type === 'error' && pending.resumableCandidate === true;
  }

  /** 纯判定包装：host 未注入或抛异常都返回 false（自愈是增强，坏了也不能改变错误呈现）。 */
  private isResumableTurnErrorCandidate(
    sessionId: string,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    item?: AgentInputQueuedMessage | null,
  ): boolean {
    if (!this.deps.isResumableTurnErrorCandidate) return false;
    try {
      return this.deps.isResumableTurnErrorCandidate(
        { ...(signals ?? {}), message },
        item,
      ) === true;
    } catch (err) {
      log.warn('isResumableTurnErrorCandidate failed', { sessionId, error: errorMessage(err) });
      return false;
    }
  }

  /**
   * 这个 turn 不会再走到接管决策了（派发失败 / 落库失败 / SESSION_RUNNING 让位）→ 把按住的
   * error 候选就地作废：清标记（否则 `isAutoResumeDeferred` 会一直为真，把后续无关错误的
   * error 行也压掉）并通知 host 补落那一行（不变量 I2）。非候选或没有暂存事件时是 no-op。
   */
  /**
   * activeTurn 已被顶替（同轮 steer 被接受 / 新 turn 起来了）时的收尾。
   *
   * 这条路上的每个 `isActiveTurnCurrent` 早返都会**跳过**下方所有清理，而 host 那边 error 行
   * 早就被「可能接管」压住了 —— 不在早返之前补落，那次中断在历史里彻底消失、压住的详情
   * 也一直悬着（codex P1）。`active` 是被顶替的那个对象，它自己还拿着 pendingTerminalEvent。
   *
   * 返回 true 表示"已经不是当前 turn，调用方该早返了"。
   */
  private discardOnStaleActiveTurn(
    sessionId: string,
    active: ActiveTurn,
    dispatchAccepted = false,
  ): boolean {
    if (this.isActiveTurnCurrent(sessionId, active)) return false;
    if (active.item?.autoResume) {
      if (dispatchAccepted) {
        // Vendor 已 accept：即使 unexpected close 曾把同一项重新入队，也必须
        // commit 并摘掉队里的重复项，否则 replacement 会二次 CONTINUE。
        this.commitAutoResumeDispatch(sessionId, active.item);
        this.removeQueuedAutoResumeDuplicate(sessionId, active.item);
      } else if (!this.hasQueuedAutoResume(sessionId)) {
        this.discardAutoResumeBeforeDispatch(sessionId, active.item);
      }
    }
    this.discardDeferredResumableCandidate(sessionId, active, { surfaceError: false });
    return true;
  }

  private discardDeferredResumableCandidate(
    sessionId: string,
    active: ActiveTurn,
    options: { surfaceError: boolean } = { surfaceError: true },
  ): void {
    const pending = active.pendingTerminalEvent;
    if (pending?.type !== 'error' || pending.resumableCandidate !== true) return;
    const owner = active.item
      ? { generation: active.generation, clientId: active.item.clientId }
      : null;
    active.pendingTerminalEvent = null;
    if (owner) this.notifyResumableTurnErrorDiscarded(sessionId, { ...options, owner });
  }

  /** 被按住的 error 没能走到决策 → 通知 host 补落 error 行（不变量 I2）。 */
  private notifyResumableTurnErrorDiscarded(
    sessionId: string,
    options: {
      surfaceError: boolean;
      owner: SuppressedTurnErrorOwner;
      reconnectHandoff?: ReconnectHandoff;
      providerGroupSwitchHoldId?: number;
    },
  ): void {
    try {
      this.deps.onResumableTurnErrorDiscarded?.(sessionId, options);
    } catch (err) {
      log.warn('onResumableTurnErrorDiscarded failed', { sessionId, error: errorMessage(err) });
    }
  }

  /** 这次终态错误会不会真的交给 `onUsageLimitedTurnError`(与 notifyUsageLimitedTurnError 同一判据)。 */
  private willNotifyUsageLimitedTurnError(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    beforeDispatch = false,
  ): boolean {
    // 真实 Schedule 由 runId 绑定 runner；复用 scheduler origin 的 Hook 仍由渠道收尾。
    // 访客已接受的回合只交给组内故障恢复；不挂额度重置后的长时间等待。
    return Boolean(
      this.deps.onUsageLimitedTurnError &&
        (!isSchedulerManagedInput(item) || Boolean(item.origin?.kind === 'scheduler' && item.origin.runId)) &&
        (state.recovery?.kind === 'active-turn' || (beforeDispatch && state.recovery?.kind === 'queue-head')) &&
        state.error !== null,
    );
  }

  resumeModelGroupQuotaWait(sessionId: string, item: AgentInputQueuedMessage, signals: InterruptedTurnErrorSignals): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    const kind = state.recovery?.kind;
    const recoveryClientId = state.recovery?.kind === 'active-turn'
      ? state.recovery.item.clientId
      : state.recovery?.kind === 'queue-head'
        ? state.recovery.clientId
        : undefined;
    if ((kind !== 'active-turn' && kind !== 'queue-head') || recoveryClientId !== item.clientId ||
        state.activeTurn || state.usageLimitWait || this.isExecutionPaused(sessionId)) return;
    this.notifyUsageLimitedTurnError(sessionId, item, signals.message, signals, kind === 'queue-head');
  }

  resumeModelGroupNetworkWait(
    sessionId: string,
    item: AgentInputQueuedMessage,
    signals: NetworkRecoveryErrorSignals,
  ): void {
    const state = this.states.get(sessionId);
    if (!state) return;
    const kind = state.recovery?.kind;
    const recoveryClientId = state.recovery?.kind === 'active-turn'
      ? state.recovery.item.clientId
      : state.recovery?.kind === 'queue-head'
        ? state.recovery.clientId
        : undefined;
    if (
      (kind !== 'active-turn' && kind !== 'queue-head') ||
      recoveryClientId !== item.clientId ||
      state.activeTurn ||
      isUsageLimitCandidateCurrent(state) ||
      isNetworkRecoveryCandidateCurrent(state) ||
      this.isExecutionPaused(sessionId)
    ) {
      return;
    }
    this.notifyNetworkRecoverableError(sessionId, item, signals.message, signals, kind === 'queue-head');
  }

  private willNotifyNetworkRecoverableError(
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    beforeDispatch = false,
  ): boolean {
    return Boolean(
      this.deps.onNetworkRecoverableError &&
        !item.sharedTaskAuthor &&
        !state.autoResumePending &&
        !isUsageLimitCandidateCurrent(state) &&
        !isNetworkRecoveryCandidateCurrent(state) &&
        !isProviderGroupSwitchHoldLive(state) &&
        (!isSchedulerManagedInput(item) || Boolean(item.origin?.kind === 'scheduler' && item.origin.runId)) &&
        (state.recovery?.kind === 'active-turn' || (beforeDispatch && state.recovery?.kind === 'queue-head')) &&
        state.error !== null,
    );
  }

  private notifyNetworkRecoverableError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<NetworkRecoveryErrorSignals, 'message'>,
    beforeDispatch = false,
  ): void {
    const state = this.states.get(sessionId);
    if (!state || !this.willNotifyNetworkRecoverableError(state, item, beforeDispatch)) return;
    // Fast pre-filter with isOffline=true so non-network deterministic errors never allocate a candidate.
    // The host checks actual local offline state before arming.
    if (classifyNetworkRecoveryReason({ ...(signals ?? {}), message, isOffline: true }) === null) return;
    const token = ++this.networkRecoveryWaitSeq;
    state.networkRecoveryWait = {
      expiresAt: null,
      reason: null,
      token,
      recovery: state.recovery!,
    };
    try {
      this.deps.onNetworkRecoverableError!(sessionId, { ...(signals ?? {}), message }, item, token);
    } catch (err) {
      log.warn('onNetworkRecoverableError failed', { sessionId, error: errorMessage(err) });
      if (state.networkRecoveryWait?.token === token) state.networkRecoveryWait = null;
    }
  }

  private maybeNotifyNetworkRecoverableAfterAutoResumeDiscard(
    sessionId: string,
    failureMessage: string,
    failureCode?: string,
    failureReason?: string,
  ): void {
    const state = this.states.get(sessionId);
    if (
      !state ||
      state.queueAbortPending ||
      state.activeTurn !== null ||
      state.autoResumePending !== null ||
      isUsageLimitCandidateCurrent(state) ||
      isNetworkRecoveryCandidateCurrent(state) ||
      isProviderGroupSwitchHoldLive(state) ||
      state.error === null ||
      state.recovery?.kind !== 'active-turn'
    ) {
      return;
    }
    this.notifyNetworkRecoverableError(
      sessionId,
      state.recovery.item,
      failureMessage,
      {
        ...(failureCode ? { code: failureCode } : {}),
        ...(failureReason ? { reason: failureReason } : {}),
      },
      false,
    );
  }

  private notifyUsageLimitedTurnError(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    beforeDispatch = signals?.providerGroupUsageLimit !== undefined,
  ): void {
    const state = this.states.get(sessionId);
    // The synchronous switch hint only controls error presentation. Recovery
    // eligibility belongs to the service, including reconnect-only groups.
    if (!state || !this.willNotifyUsageLimitedTurnError(state, item, beforeDispatch)) return;
    if (item.autoResumeInfo?.geminiInputRetry && parseGeminiInputRateLimit(message) !== null) {
      state.errorReason = 'gemini-input-retry-exhausted';
      if (!this.releaseProviderGroupSwitchHold(sessionId)) this.emit(sessionId);
      return;
    }
    const token = ++this.usageLimitWaitSeq;
    state.usageLimitWait = {
      resumeAt: null, token, recovery: state.recovery!,
    };
    if (isAccountUsageLimitError({ ...signals, message })) this.accountLimitRecoveries.add(state.recovery!);
    try {
      this.deps.onUsageLimitedTurnError!(sessionId, { ...(signals ?? {}), message }, item, token,
        ...(this.providerGroupOnlyDirectInputs.has(item) ? [true] as const : []));
    } catch (err) {
      log.warn('onUsageLimitedTurnError failed', { sessionId, error: errorMessage(err) });
      // 没人接手这次错误了：先不呈现的要立刻放出来。
      this.releaseProviderGroupSwitchHold(sessionId);
    }
  }

  /**
   * 终态错误交给 `onUsageLimitedTurnError` 之前(emit 之前)：供应商组会先试着换电脑时登记先不呈现。
   * 只在确实会回调时登记，否则没有人放出来。
   */
  private holdForProviderGroupSwitch(
    sessionId: string,
    state: SessionInputState,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
  ): void {
    state.providerGroupSwitchHold = null;
    if (!this.willNotifyUsageLimitedTurnError(state, item)) return;
    const cause = this.getProviderGroupSwitchCandidate(sessionId, item, message, signals, true);
    if (!cause) return;
    state.providerGroupSwitchHold = {
      id: ++this.providerGroupSwitchHoldSeq,
      recovery: state.recovery!,
      cause,
      info: providerGroupSwitchHoldInfo(cause, message, null),
    };
  }

  private canRecoverDirectWorkerTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
  ): boolean {
    // Plain account usage limits still stay with the Lead (no delayed quota wait);
    // transient disconnects, stream EOF, smart-routing, and provider-group/pool switches recover.
    return isUnexpectedWorkerStreamEnd({ ...signals, message })
      || this.isResumableTurnErrorCandidate(sessionId, message, signals, item)
      || this.getProviderGroupSwitchCandidate(sessionId, item, message, signals, false) !== null;
  }

  /** 只查询可由组接管的输入；判定不可用时保留通用重试与错误呈现。 */
  private getProviderGroupSwitchCandidate(
    sessionId: string,
    item: AgentInputQueuedMessage,
    message?: string,
    signals?: Omit<InterruptedTurnErrorSignals, 'message'>,
    consumeBudget = false,
  ): AutoResumeAgentSwitchCause | null {
    if (!this.deps.onUsageLimitedTurnError || ((isSchedulerManagedInput(item) || this.quotaScheduleOrigins.has(item))
      && !isScheduledRestartRecovery(item, signals))) return null;
    try {
      const cause = this.deps.providerGroupSwitchCandidate?.(sessionId, { ...(signals ?? {}), message }, item) ?? null;
      if (!cause) return null;
      if (consumeBudget && this.deps.claimExternalAutomaticRecovery?.(sessionId) === false) return null;
      return cause;
    } catch (err) {
      log.warn('providerGroupSwitchCandidate failed', { sessionId, error: errorMessage(err) });
      return null;
    }
  }

  /**
   * 换电脑这一趟先等原电脑恢复(那台连不上)：进行中行改为「重新连接中 attempt/maxAttempts」；传 null 回到
   * 「正在换一台电脑继续」。只认仍有效的那次登记；返回是否更新了。
   */
  setProviderGroupSwitchHoldProgress(
    sessionId: string,
    id: number,
    progress: { attempt: number; maxAttempts: number; providerRestarting?: true } | null,
  ): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.providerGroupSwitchHold;
    if (!state || !hold || hold.id !== id || !isProviderGroupSwitchHoldLive(state)) return false;
    hold.info = providerGroupSwitchHoldInfo(hold.cause, hold.info.error, progress);
    this.emit(sessionId);
    return true;
  }

  /**
   * 供应商组在发送前等原电脑恢复(这条还没派出去)：进行中行显示「重新连接中 attempt/maxAttempts」，没等到、开始换电脑
   * 时(`switching`)显示「正在换一台电脑继续」，传 null 撤掉。只挂在还没派发的这一轮上；没有这样的一轮时不做什么。
   */
  setProviderGroupSendReconnect(
    sessionId: string,
    progress: { attempt: number; maxAttempts: number; providerRestarting?: true } | 'switching' | null,
  ): void {
    const active = this.states.get(sessionId)?.activeTurn;
    if (!active || active.dispatchLifecycle === 'dispatched') return;
    if (!progress && !active.providerGroupReconnect) return;
    if (progress) {
      active.providerGroupReconnect = providerGroupSwitchHoldInfo(
        'unavailable',
        undefined,
        progress === 'switching' ? null : progress,
      );
    } else {
      delete active.providerGroupReconnect;
    }
    this.emit(sessionId);
  }

  /**
   * 这次错误正因供应商组换电脑而先不呈现时返回那次登记的 id(host 据此暂不落 error 行、不弹 Agent Island，
   * 并按 id 结算)；没有返回 null。
   */
  getProviderGroupSwitchHoldId(sessionId: string): number | null {
    const state = this.states.get(sessionId);
    return state && isProviderGroupSwitchHoldLive(state) ? state.providerGroupSwitchHold!.id : null;
  }

  /** Whether an automatic provider-group relocation currently owns the recovery hold. */
  hasProviderGroupSwitchHold(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state && isProviderGroupSwitchHoldLive(state));
  }

  /** A synchronous group candidate was declined by its async configuration/eligibility check. */
  resumeAfterProviderGroupDeclined(
    sessionId: string,
    token: number,
    signals: InterruptedTurnErrorSignals,
    adoptError: (attemptToken: number) => void,
  ): boolean {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn || !isUsageLimitCandidateCurrent(state, token) || this.isExecutionPaused(sessionId)) return false;
    const recovery = state.recovery;
    const item = recovery?.kind === 'active-turn' ? recovery.item
      : recovery?.kind === 'queue-head' ? state.pendingQueue.find(queued => queued.clientId === recovery.clientId) : null;
    if (!item) return false;
    const takeover = this.notifyResumableTurnError(sessionId, item, signals.message, signals, false);
    if (!takeover) return false;
    state.autoResumePending = takeover;
    state.autoResumeAttemptToken = takeover.sessionTotal;
    state.usageLimitWait = null;
    state.providerGroupSwitchHold = null;
    state.error = null;
    clearErrorProjectionSignals(state);
    // Transfer suppressed details/terminals before observers see the new owner.
    adoptError(takeover.sessionTotal);
    this.emit(sessionId);
    return true;
  }

  /**
   * 换电脑这一趟结束(没换成、交回原有处理，或已不再需要)：撤掉那次先不呈现的登记(不传 id 时撤当前的)。
   * 错误仍是当前状态时投影随即带出红横幅，返回 true；已被续跑或用户接手换掉时只清登记，返回 false。
   */
  releaseProviderGroupSwitchHold(sessionId: string, id?: number): boolean {
    const state = this.states.get(sessionId);
    const hold = state?.providerGroupSwitchHold;
    if (!state || !hold || (id !== undefined && hold.id !== id)) return false;
    const live = isProviderGroupSwitchHoldLive(state);
    state.providerGroupSwitchHold = null;
    if (live && hold.recovery.kind === 'active-turn' && this.providerGroupOnlyDirectInputs.has(hold.recovery.item)) {
      // Restore the original direct-send error and unblock later input.
      state.usageLimitWait = null;
      state.recovery = null;
      this.scheduleDrainAfterExternalTurnSettles(sessionId, 'direct-input-group-declined');
    }
    if (live) this.emit(sessionId);
    return live;
  }

  /**
   * 普通任务撞上账号限额后挂等待计划：错误与手动重试照常保留，到 `resumeAt` 仍无人处理时
   * host 调 `continueAfterUsageLimitReset`。只认终态错误时下发的候选令牌、且那次错误的
   * recovery 仍在；返回 false 表示目标已不在（用户已接手、任务已关闭等）。
   */
  armUsageLimitWait(sessionId: string, token: number, resumeAt: number): boolean {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null || !isUsageLimitCandidateCurrent(state, token)) {
      return false;
    }
    // A guest's accepted turn may relocate immediately, never wait hours and
    // replay after sharing has ended (even if the host no longer marks it shared).
    const item = state.recovery?.kind === 'active-turn' ? state.recovery.item
      : state.pendingQueue.find(item => item.clientId === (state.recovery?.kind === 'queue-head' ? state.recovery.clientId : undefined));
    if (item && (item.sharedTaskAuthor || this.providerGroupOnlyDirectInputs.has(item))) return false;
    state.usageLimitWait = { ...state.usageLimitWait!, resumeAt };
    this.emit(sessionId);
    return true;
  }

  /**
   * 供应商组自动换电脑(docs/product-rules/provider-groups.md §6.1)：交接会关闭旧会话，而关闭会
   * 撤销限额等待。交接前用终态错误下发的候选令牌取得这次错误的重试入口(不透明句柄)，交接完成后凭它
   * `rearmUsageLimitWait` 重新挂上等待。返回 null = 那次错误已不是当前状态(用户已接手等)。
   */
  leaseUsageLimitRecovery(sessionId: string, token: number): object | null {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null || !isUsageLimitCandidateCurrent(state, token)) return null;
    return state.recovery;
  }

  /** 句柄对应的那次错误是否仍是当前状态(没有新 turn、用户没有接手、没有被中断自愈接管)。 */
  isUsageLimitRecoveryLeaseCurrent(sessionId: string, lease: object): boolean {
    const state = this.states.get(sessionId);
    return Boolean(
      state &&
        state.activeTurn === null &&
        state.recovery !== null &&
        state.recovery === lease &&
        state.error !== null &&
        state.autoResumePending === null,
    );
  }

  /**
   * 凭 `leaseUsageLimitRecovery` 的句柄重新挂上限额等待并返回新令牌(resumeAt 为 null 只登记候选，
   * 交给额度重置后自动继续去排期)。重试入口已变(用户发消息、重试、收下错误)、已有 turn 在跑或已被
   * 中断自愈接管时返回 null，不替用户续跑。
   */
  rearmUsageLimitWait(sessionId: string, lease: object, resumeAt: number | null): number | null {
    const state = this.states.get(sessionId);
    if (!state || !state.recovery || !this.isUsageLimitRecoveryLeaseCurrent(sessionId, lease)) return null;
    const token = ++this.usageLimitWaitSeq;
    state.usageLimitWait = { resumeAt, token, recovery: state.recovery };
    this.emit(sessionId);
    return token;
  }

  /** 等待计划是否仍有效（host 到点前复核用）。 */
  isUsageLimitWaitCurrent(sessionId: string, token: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isUsageLimitWaitLive(state, token) : false;
  }

  /** Includes reset-time resolution: a provider self-close must not cancel the logical wait. */
  hasUsageLimitRecovery(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return Boolean(state?.recovery && this.accountLimitRecoveries.has(state.recovery) && isUsageLimitCandidateCurrent(state, token));
  }

  snapshotUsageLimitRecovery(sessionId: string, token: number): UsageLimitRecoverySnapshot | null {
    const state = this.states.get(sessionId);
    if (!state || !isUsageLimitCandidateCurrent(state, token) || !state.error || !state.recovery) return null;
    const recovery = state.recovery;
    const item = recovery.kind === 'active-turn' ? recovery.item
      : state.pendingQueue.find(item => item.clientId === recovery.clientId);
    // A failed batch keeps its stored members, so a restored wait still replays the whole batch.
    const batch = recovery.kind === 'active-turn' ? this.persistedBatchFollowers.get(recovery.item) : undefined;
    return item && !item.sharedTaskAuthor
      ? { kind: state.recovery.kind, item: sanitizeQueuedMessageForPersistence({ ...item,
        origin: item.origin ?? this.quotaScheduleOrigins.get(item) }), error: state.error,
        ...(batch?.followers.length ? { batch: { source: batch.source,
          followers: batch.followers.map(member => sanitizeQueuedMessageForPersistence(member)) } } : {}) } : null;
  }

  /** Rehydrate only an untouched task. The expired scheduler FireContext is never replayed. */
  restoreUsageLimitRecovery(sessionId: string, snapshot: UsageLimitRecoverySnapshot, generation: number): number | null {
    const state = this.getState(sessionId);
    // Stop can win while the host validates a saved quota wait during a cold
    // queue read. It must not re-arm that older automatic continuation.
    if (state.orcaReportsStopped === true || state.generation !== generation || state.activeTurn || state.recovery || state.error || this.isExecutionPaused(sessionId) ||
      state.pendingQueue.some(item => item.clientId !== snapshot.item.clientId)) return null;
    const queued = snapshot.kind === 'queue-head'
      ? state.pendingQueue.find(item => item.clientId === snapshot.item.clientId) : undefined;
    const item = { ...sanitizeQueuedMessageForPersistence(queued ?? snapshot.item) };
    // Restore task input, never the expired scheduler run. Do this once for both
    // recovery shapes, including a matching queue item already restored in memory.
    if (isSchedulerManagedInput(item)) {
      this.quotaScheduleOrigins.set(item, item.origin!);
      item.origin = undefined;
    }
    if (snapshot.kind === 'queue-head') {
      if (queued) state.pendingQueue[state.pendingQueue.indexOf(queued)] = item;
      else state.pendingQueue.unshift(item);
      state.recovery = { kind: 'queue-head', clientId: item.clientId };
    } else {
      state.recovery = { kind: 'active-turn', item };
      if (snapshot.batch?.followers.length) {
        this.persistedBatchFollowers.set(item, { source: snapshot.batch.source,
          followers: snapshot.batch.followers.map(member => ({ ...sanitizeQueuedMessageForPersistence(member) })) });
      }
    }
    state.error = snapshot.error;
    const token = ++this.usageLimitWaitSeq;
    state.usageLimitWait = { token, resumeAt: null, recovery: state.recovery };
    this.accountLimitRecoveries.add(state.recovery);
    this.restoredUsageLimitRecoveries.add(state.recovery);
    this.emit(sessionId);
    return token;
  }

  unloadUsageLimitRecovery(sessionId: string, token: number): void {
    const state = this.states.get(sessionId);
    if (!state || !isUsageLimitCandidateCurrent(state, token)) return;
    state.usageLimitWait = null;
    state.networkRecoveryWait = null;
    state.recovery = null;
    state.error = null;
    this.emit(sessionId);
  }

  /**
   * 撤销自动继续：只撤等待，错误与手动重试入口保留。用户取消时不带令牌；host 到点放弃时
   * 带令牌，只撤自己那一次，不误撤之后新挂上的等待。
   */
  cancelUsageLimitWait(sessionId: string, token?: number): AgentInputProjection {
    const state = this.getState(sessionId);
    let changed = false;
    if (state.usageLimitWait && (token === undefined || state.usageLimitWait.token === token)) {
      state.usageLimitWait = null;
      changed = true;
    }
    if (token === undefined && state.networkRecoveryWait) {
      state.networkRecoveryWait = null;
      changed = true;
    }
    if (changed) this.emit(sessionId);
    return this.getProjection(sessionId);
  }

  /**
   * 当 `onUsageLimitedTurnError` 确认本次错误不是账号限额（且供应商组未接管）时，
   * 把同一 recovery 的候选令牌无缝移交为断网恢复等待候选，避免重复分配或竞态覆盖。
   */
  promoteUsageLimitCandidateToNetworkRecovery(sessionId: string, usageToken: number): number | null {
    const state = this.states.get(sessionId);
    if (
      !state ||
      state.activeTurn !== null ||
      !state.recovery ||
      !isUsageLimitCandidateCurrent(state, usageToken) ||
      state.usageLimitWait?.resumeAt !== null
    ) {
      return null;
    }
    const item = state.recovery.kind === 'active-turn'
      ? state.recovery.item
      : state.pendingQueue.find(
          (queued) => queued.clientId === (state.recovery?.kind === 'queue-head' ? state.recovery.clientId : undefined),
        );
    if (item?.sharedTaskAuthor) return null;
    state.usageLimitWait = null;
    const token = ++this.networkRecoveryWaitSeq;
    state.networkRecoveryWait = {
      expiresAt: null,
      reason: null,
      token,
      recovery: state.recovery,
    };
    return token;
  }

  armNetworkRecoveryWait(
    sessionId: string,
    token: number,
    expiresAt: number,
    reason: AgentInputNetworkRecoveryReason,
  ): boolean {
    const state = this.states.get(sessionId);
    if (!state || state.activeTurn !== null || !isNetworkRecoveryCandidateCurrent(state, token)) {
      return false;
    }
    const item = state.recovery?.kind === 'active-turn'
      ? state.recovery.item
      : state.pendingQueue.find(
          (queued) => queued.clientId === (state.recovery?.kind === 'queue-head' ? state.recovery.clientId : undefined),
        );
    if (item?.sharedTaskAuthor) return false;
    state.networkRecoveryWait = { ...state.networkRecoveryWait!, expiresAt, reason };
    this.emit(sessionId);
    return true;
  }

  isNetworkRecoveryWaitCurrent(sessionId: string, token: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isNetworkRecoveryWaitLive(state, token) : false;
  }

  hasNetworkRecoveryCandidate(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isNetworkRecoveryCandidateCurrent(state, token) : false;
  }

  hasNetworkRecoveryWait(sessionId: string, token?: number): boolean {
    const state = this.states.get(sessionId);
    return state ? isNetworkRecoveryWaitLive(state, token) : false;
  }

  snapshotNetworkRecovery(sessionId: string, token: number): NetworkRecoverySnapshot | null {
    const state = this.states.get(sessionId);
    if (!state || !isNetworkRecoveryCandidateCurrent(state, token) || !state.error) {
      return null;
    }
    return this.buildNetworkRecoverySnapshot(state, state.error, state.errorReason);
  }

  private buildNetworkRecoverySnapshot(
    state: SessionInputState,
    error: string,
    errorReason: string | null,
  ): NetworkRecoverySnapshot | null {
    const recovery = state.recovery;
    if (!recovery) return null;
    const item = recovery.kind === 'active-turn'
      ? recovery.item
      : state.pendingQueue.find((queued) => queued.clientId === recovery.clientId);
    const batch = recovery.kind === 'active-turn'
      ? this.persistedBatchFollowers.get(recovery.item)
      : undefined;
    return item && !item.sharedTaskAuthor
      ? {
          kind: recovery.kind,
          item: sanitizeQueuedMessageForPersistence({
            ...item,
            origin: item.origin ?? this.quotaScheduleOrigins.get(item),
          }),
          error,
          ...(errorReason ? { errorReason } : {}),
          ...(batch?.followers.length
            ? {
                batch: {
                  source: batch.source,
                  followers: batch.followers.map((member) =>
                    sanitizeQueuedMessageForPersistence(member),
                  ),
                },
              }
            : {}),
        }
      : null;
  }

  /** Rehydrate a persisted network-recovery wait onto an untouched task. */
  restoreNetworkRecovery(
    sessionId: string,
    snapshot: NetworkRecoverySnapshot,
    generation: number,
  ): number | null {
    const state = this.getState(sessionId);
    if (
      state.orcaReportsStopped === true ||
      state.generation !== generation ||
      state.activeTurn ||
      state.recovery ||
      state.error ||
      this.isExecutionPaused(sessionId) ||
      state.pendingQueue.some((queued) =>
        queued.clientId !== snapshot.item.clientId &&
        !(state.queuePausedByRestore && this.restoredQueueItems.has(queued)))
    ) {
      return null;
    }
    const queued = snapshot.kind === 'queue-head'
      ? state.pendingQueue.find((item) => item.clientId === snapshot.item.clientId)
      : undefined;
    const item = { ...sanitizeQueuedMessageForPersistence(queued ?? snapshot.item) };
    if (isSchedulerManagedInput(item)) {
      this.quotaScheduleOrigins.set(item, item.origin!);
      item.origin = undefined;
    }
    if (snapshot.kind === 'queue-head') {
      if (queued) state.pendingQueue.splice(state.pendingQueue.indexOf(queued), 1);
      state.pendingQueue.unshift(item);
      state.recovery = { kind: 'queue-head', clientId: item.clientId };
    } else {
      state.recovery = { kind: 'active-turn', item };
      if (snapshot.batch?.followers.length) {
        this.persistedBatchFollowers.set(item, {
          source: snapshot.batch.source,
          followers: snapshot.batch.followers.map((member) => ({
            ...sanitizeQueuedMessageForPersistence(member),
          })),
        });
      }
    }
    state.error = snapshot.error;
    state.errorReason = snapshot.errorReason ?? null;
    const token = ++this.networkRecoveryWaitSeq;
    state.networkRecoveryWait = { token, expiresAt: null, reason: null, recovery: state.recovery };
    this.restoredUsageLimitRecoveries.add(state.recovery);
    this.emit(sessionId);
    return token;
  }

  unloadNetworkRecovery(sessionId: string, token: number): void {
    const state = this.states.get(sessionId);
    if (!state || !isNetworkRecoveryCandidateCurrent(state, token)) return;
    state.networkRecoveryWait = null;
    state.recovery = null;
    state.error = null;
    this.emit(sessionId);
  }

  cancelNetworkRecoveryWait(sessionId: string, token?: number): AgentInputProjection {
    const state = this.getState(sessionId);
    if (state.networkRecoveryWait && (token === undefined || state.networkRecoveryWait.token === token)) {
      state.networkRecoveryWait = null;
      this.emit(sessionId);
    }
    return this.getProjection(sessionId);
  }

  releaseScheduledNetworkRecovery(sessionId: string, runId: string, retryClientId?: string): void {
    const state = this.getState(sessionId);
    if (retryClientId) {
      const pending = this.pendingAutoResumeRecoveries.get(retryClientId);
      if (
        pending?.recovery.kind === 'active-turn' &&
        pending.recovery.item.origin?.kind === 'scheduler' &&
        pending.recovery.item.origin.runId === runId
      ) {
        this.restoreAutoResumeRecovery(sessionId, retryClientId, null);
      }
    }
    const recovery = state.recovery;
    if (
      recovery?.kind !== 'active-turn' ||
      recovery.item.origin?.kind !== 'scheduler' ||
      recovery.item.origin.runId !== runId
    ) {
      return;
    }
    this.cancelPreparedAutoResume(sessionId, state);
    if (state.recovery !== recovery) return;
    state.networkRecoveryWait = null;
    state.recovery = { ...recovery, item: { ...recovery.item, origin: undefined } };
    this.emit(sessionId);
  }

  async continueAfterNetworkRecovery(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
    scheduledContinuation?: AgentInputQueuedMessage,
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      networkRecoveryWait: { token, info, scheduledContinuation },
    });
    return outcome;
  }

  /**
   * Snapshot sessions currently in transient auto-resume backoff or provider-group switch hold
   * so app quit can persist recoverable network waits across restarts.
   */
  listPendingAutoResumeSnapshots(): Array<{
    sessionId: string;
    snapshot: NetworkRecoverySnapshot;
  }> {
    const result: Array<{
      sessionId: string;
      snapshot: NetworkRecoverySnapshot;
    }> = [];
    for (const [sessionId, state] of this.states) {
      if (state.activeTurn !== null || !state.recovery) continue;
      // These confirmed inputs may only continue in memory. A restart would
      // lose that constraint and could replay the original input.
      if (state.recovery.kind === 'active-turn' && this.providerGroupOnlyDirectInputs.has(state.recovery.item)) continue;
      const inShortBackoff = state.autoResumePending !== null;
      const inGroupHold = isProviderGroupSwitchHoldLive(state);
      if (!inShortBackoff && !inGroupHold) continue;
      if (isUsageLimitWaitLive(state) || isNetworkRecoveryWaitLive(state)) continue;
      const errorText =
        state.autoResumePending?.error ??
        state.providerGroupSwitchHold?.info.error ??
        state.error ??
        '';
      if (!errorText) continue;
      const snapshot = this.buildNetworkRecoverySnapshot(
        state, errorText, state.autoResumePending?.reason ?? state.errorReason,
      );
      if (snapshot) result.push({ sessionId, snapshot });
    }
    return result;
  }

  /** A saved companion model supersedes group recovery until vendor dispatch. */
  cancelProviderGroupRecovery(sessionId: string): AgentInputProjection {
    this.cancelUsageLimitWait(sessionId);
    const state = this.getState(sessionId);
    const restore = (item: AgentInputQueuedMessage | null | undefined): boolean => {
      if (!item) return false;
      const pending = this.pendingAutoResumeRecoveries.get(item.clientId);
      if (pending?.recoveryOwner !== 'provider-group'
        || !this.restoreAutoResumeRecovery(sessionId, item.clientId, pending.attemptToken)) return false;
      this.autoResumeDispatchAttempts.delete(item.clientId);
      return true;
    };
    const active = state.activeTurn;
    // The model save holds the send lock. A host send may still be waiting for
    // that lock before Session reservation; its signal/generation can be revoked.
    // A reservation is not proof of dispatch, but an unclassified sending turn
    // after that boundary must not be cancelled as if it had never reached vendor.
    const options = { allowUnreservedHostSend: true };
    if (active && isActiveTurnBeforeVendorDispatch(active, options) && restore(active.item)) {
      this.cancelPreSendActiveTurn(sessionId, state, false, options);
      this.emit(sessionId);
      this.scheduleDrain(sessionId, 'provider-group-recovery-cancelled');
    }
    for (const item of [...state.pendingQueue]) {
      if (restore(item)) this.remove(sessionId, item.clientId);
    }
    this.revokeOwnerManualCompanionFailover(state);
    return this.getProjection(sessionId);
  }

  /** End a scheduled quota claim while preserving an ordinary manual Retry. */
  releaseScheduledUsageLimitRecovery(sessionId: string, runId: string, retryClientId?: string): void {
    const state = this.getState(sessionId);
    if (retryClientId) {
      const pending = this.pendingAutoResumeRecoveries.get(retryClientId);
      if (pending?.recovery.kind === 'active-turn' && pending.recovery.item.origin?.kind === 'scheduler' &&
        pending.recovery.item.origin.runId === runId) {
        this.restoreAutoResumeRecovery(sessionId, retryClientId, null);
      }
    }
    const recovery = state.recovery;
    if (recovery?.kind !== 'active-turn' || recovery.item.origin?.kind !== 'scheduler' ||
      recovery.item.origin.runId !== runId) return;
    this.cancelPreparedAutoResume(sessionId, state);
    if (state.recovery !== recovery) return;
    state.usageLimitWait = null;
    state.recovery = { ...recovery, item: { ...recovery.item, origin: undefined } };
    this.emit(sessionId);
  }

  /**
   * 额度重置后自动继续：与人工「继续」同一条已验证路径（有产出发续跑指令、零产出重发原文），
   * 但按自动动作落库（隐藏气泡、显示「额度已恢复，已自动继续」活动行、不算用户发送）。
   */
  async continueAfterUsageLimitReset(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      usageLimitWait: { token, info, recoveryOwner: 'quota-reset' },
    });
    return outcome;
  }

  /** Group switching and reconnecting share the retry path, with explicit cancellation ownership. */
  async continueAfterProviderGroupRecovery(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
    accountRecovery?: { forceContinuationOnly?: boolean; beforeDispatch?: () => Promise<void> },
  ): Promise<AutoRetryOutcome> {
    const { outcome } = await this.performRetryLastError(sessionId, {
      usageLimitWait: { token, info, recoveryOwner: 'provider-group' },
      forceContinuationOnly: accountRecovery?.forceContinuationOnly,
      beforeRecoveryDispatch: accountRecovery?.beforeDispatch,
    });
    return outcome;
  }

  private pendingStartupAdmissionInput(state: SessionInputState): AgentInputQueuedMessage | undefined {
    const recovery = state.recovery;
    if (!isStartupTakeoverReason(state.autoResumePending?.reason)
      || recovery?.kind !== 'queue-head') return undefined;
    // Ending ownership must still find the original input after an allowed
    // queue reorder. Retry eligibility separately requires it to be the head.
    return state.pendingQueue.find(item => item.clientId === recovery.clientId);
  }

  abandonAutoResume(sessionId: string, message?: string, attemptToken?: number, persistId?: string): void {
    const state = this.getState(sessionId);
    if (attemptToken !== undefined && state.autoResumeAttemptToken !== attemptToken) {
      return;
    }
    if (attemptToken === undefined || state.remoteStartupLease?.attemptToken === attemptToken) {
      this.cancelRemoteStartupLease(state);
    }
    const startupAdmissionInput = this.pendingStartupAdmissionInput(state);
    const hadPendingTakeover = state.autoResumePending !== null;
    state.autoResumePending = null;
    state.autoResumeAttemptToken = null;
    const cancelledPrepared = this.cancelPreparedAutoResume(sessionId, state);
    const surfacedMessage = Boolean(message && state.recovery);
    if (surfacedMessage) {
      state.error = message ?? null;
      clearErrorProjectionSignals(state);
      if (state.recovery && this.reconnectRecoveries.has(state.recovery)) state.errorReason = 'codex_reconnect_stalled';
    }
    const canBindPersistId = Boolean(
      persistId &&
      state.error &&
      (!message ||
        state.error === message ||
        redactSensitiveText(state.error) === redactSensitiveText(message)),
    );
    if (startupAdmissionInput) this.notifyRejectedUserTurn(sessionId, startupAdmissionInput);
    if (
      state.activeTurn === null &&
      state.recovery?.kind === 'active-turn' &&
      isSchedulerManagedInput(state.recovery.item)
    ) {
      // Scheduler recovery only belongs to the live auto-resume attempt. Once
      // that attempt ends, the runner settles the failed run; keeping Retry
      // here would block every later fire (and replay outside run accounting).
      this.setActiveTurnRecovery(state, state.recovery.item, { persistedFailure: true });
      if (canBindPersistId) {
        state.errorPersistBinding = { message: state.error!, persistId: persistId! };
      }
      // Reuse normal scheduler failure settlement, including its bounded wait
      // for a paired done, so an old terminal cannot clear the next turn.
      this.markPendingExternalTerminalDone(sessionId, state);
      this.emit(sessionId);
      this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-auto-resume-abandoned');
      return;
    }
    const boundPersistId = Boolean(
      canBindPersistId &&
      (state.errorPersistBinding?.persistId !== persistId ||
        state.errorPersistBinding?.message !== state.error),
    );
    if (boundPersistId) {
      state.errorPersistBinding = { message: state.error!, persistId: persistId! };
    }
    // cancelPreparedAutoResume 已为队列 / active 变化 emit；纯退避态仍需
    // 单独投影接管结束。没有任何接管状态时保持既有 no-op 语义。
    if (!cancelledPrepared && (hadPendingTakeover || surfacedMessage || boundPersistId)) this.emit(sessionId);
  }

  private notifyUndispatchedUserTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
    disposition: 'cancelled' | 'failed',
    error?: string,
    confirmedNotDispatched?: true,
  ): void {
    try {
      if (confirmedNotDispatched) this.deps.onRecordedDispatchRejected?.(item);
      if (error === undefined) this.deps.onUndispatchedUserTurn?.(sessionId, item, disposition);
      else this.deps.onUndispatchedUserTurn?.(sessionId, item, disposition, error);
    } catch (err) {
      log.warn('onUndispatchedUserTurn failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessagePersisted(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onUserMessagePersisted?.(sessionId, item);
    } catch (err) {
      log.warn('onUserMessagePersisted failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessageQueryable(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onUserMessageQueryable?.(sessionId, item);
    } catch (err) {
      log.warn('onUserMessageQueryable failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessagePersisting(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onUserMessagePersisting?.(sessionId, item);
    } catch (err) {
      log.warn('onUserMessagePersisting failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUserMessagePersistenceFailed(
    sessionId: string,
    item: AgentInputQueuedMessage,
    opts: { retainForRetry: boolean },
  ): void {
    try {
      this.deps.onUserMessagePersistenceFailed?.(sessionId, item, opts);
    } catch (err) {
      log.warn('onUserMessagePersistenceFailed failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyRejectedUserTurn(sessionId: string, item: AgentInputQueuedMessage): void {
    try {
      this.deps.onRejectedUserTurn?.(sessionId, item);
    } catch (err) {
      log.warn('onRejectedUserTurn failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private notifyUnconfirmedAutoResumeTurn(
    sessionId: string,
    item: AgentInputQueuedMessage,
  ): void {
    try {
      this.deps.onUnconfirmedAutoResumeTurn?.(sessionId, item);
    } catch (err) {
      log.warn('onUnconfirmedAutoResumeTurn failed', {
        sessionId,
        clientId: item.clientId,
        error: errorMessage(err),
      });
    }
  }

  private persistTerminalSendError(sessionId: string, message: string, attemptToken?: number): void {
    if (!message.trim()) return;
    try {
      const persistId =
        attemptToken === undefined
          ? this.deps.persistTerminalSendError?.(sessionId, message)
          : this.deps.persistTerminalSendError?.(sessionId, message, attemptToken);
      if (typeof persistId === 'string' && persistId) {
        this.bindErrorPersistId(sessionId, persistId, message);
      }
    } catch (err) {
      log.warn('persistTerminalSendError failed', {
        sessionId,
        error: errorMessage(err),
      });
    }
  }

  private notifyPersistedSendRejected(
    sessionId: string, message: string, item?: AgentInputQueuedMessage, recovering = false,
  ): void {
    try {
      this.deps.onPersistedSendRejected?.(sessionId, message, item, recovering);
    } catch (err) {
      log.warn('onPersistedSendRejected failed', {
        sessionId,
        error: errorMessage(err),
      });
    }
  }

  private isTurnGenerationCurrent(sessionId: string, active: ActiveTurn): boolean {
    return this.getState(sessionId).generation === active.generation;
  }

  private isActiveTurnCurrent(sessionId: string, active: ActiveTurn): boolean {
    const state = this.getState(sessionId);
    return state.generation === active.generation && state.activeTurn === active;
  }

  private async persistAcceptedUserMessage(
    sessionId: string,
    active: ActiveTurn,
  ): Promise<PersistAcceptedUserMessageResult> {
    const item = active.item;
    if (!item) return 'failed';
    if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
    const sdkSessionId = await this.deps.getSdkSessionId(sessionId).catch(() => undefined);
    const transcriptParentUuid = this.deps.getLastAssistantTranscriptUuid?.(sessionId);
    if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
    if (
      active.delivery === 'steer' &&
      this.getState(sessionId).retractedSteerUuids.has(active.messageUuid)
    ) {
      active.persisting = false;
      this.settlePendingTerminalEventAfterPersist(sessionId, active);
      return 'stale';
    }
    this.notifyUserMessagePersisting(sessionId, item);
    try {
      const createUserMessage = this.deps.createUserMessage;
      await createUserMessage(
        sessionId,
        {
          clientId: item.clientId,
          role: 'user',
          content: item.persistedContent,
          agentMeta: {
            uuid: active.messageUuid,
            ...(item.sharedTaskAuthor ? { sharedTaskAuthor: item.sharedTaskAuthor } : {}),
            // 来源标签数据(同 drain 落库口径;只用于归属展示,不是权限判据)。
            ...(item.sourceDevice ? { sourceDevice: item.sourceDevice } : {}),
            ...(item.sourcePlugin ? { sourcePlugin: item.sourcePlugin } : {}),
            ...(item.autoReviewUserText !== undefined ? { autoReviewUserText: item.autoReviewUserText } : {}),
            // 与 drain 派发落库（makerSendTransaction）同口径：工具 / Orca / 自动化注入的
            // steer 也要保留来源，接收方才能渲染来源标签。
            ...(item.origin ? { origin: item.origin } : {}),
            sdkSessionId,
            delivery: active.delivery,
            ...(transcriptParentUuid ? { transcriptParentUuid } : {}),
          } as never,
        },
        {
          shouldBroadcast: () => this.isTurnGenerationCurrent(sessionId, active),
          expectedClearBoundaryMs: active.clearBoundaryMs,
        },
      );
      // Persistence is the ownership boundary for staged media. Do this
      // before the generation check so a clear racing the DB write cannot
      // clean up a file that the row now references.
      this.notifyUserMessagePersisted(sessionId, item);
      const current = this.getState(sessionId);
      if (
        active.delivery === 'steer' &&
        current.retractedSteerUuids.has(active.messageUuid)
      ) {
        try {
          await this.deps.rewindPersistedUserMessageAfterClear?.(sessionId, item.clientId, {
            discard: true,
            keepSessionMediaRefs: true,
          });
          if (this.states.get(sessionId) === current) this.emit(sessionId);
        } catch (err) {
          log.warn('rewind retracted unconsumed steer after persist failed', {
            sessionId,
            clientId: item.clientId,
            error: errorMessage(err),
          });
        }
        active.persisting = false;
        this.settlePendingTerminalEventAfterPersist(sessionId, active);
        return 'stale';
      }
      if (
        current.clearBoundaryMs !== active.clearBoundaryMs ||
        current.generation !== active.generation
      ) {
        try {
          await this.deps.rewindPersistedUserMessageAfterClear?.(sessionId, item.clientId);
        } catch (err) {
          // The clear generation still prevents stale in-memory state from
          // proceeding. Keep the cleanup best-effort so a transient rewind
          // failure cannot turn an accepted vendor input into a duplicate retry.
          log.warn('rewind stale user row after clear failed', {
            sessionId,
            clientId: item.clientId,
            error: errorMessage(err),
          });
        }
      }
      if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
      active.persisted = true;
      active.persisting = false;
      this.notifyUserMessageQueryable(sessionId, item);
      // 同 drain onPersisted:steer 消息落库后立即收窄快照,避免长 turn 内崩溃二次恢复。
      this.maybePersistQueueSnapshot(sessionId);
      this.settlePendingTerminalEventAfterPersist(sessionId, active);
    } catch (err) {
      this.notifyUserMessagePersistenceFailed(sessionId, item, {
        retainForRetry: false,
      });
      if (!this.isTurnGenerationCurrent(sessionId, active)) return 'stale';
      const state = this.getState(sessionId);
      if (active.workerRecoverySource && !this.isActiveTurnCurrent(sessionId, active)) {
        // The projection hides this while recovery is live. Keep the failure
        // in case recovery is cancelled before the provider accepts Continue.
        active.persisting = false;
        const recovery = this.hasMatchingWorkerRecovery(state, active.workerRecoverySource);
        state.detachedSteerPersistenceError = {
          message: `Failed to persist user message: ${errorMessage(err)}`,
          recoveryClientId: recovery ? active.workerRecoverySource.item.clientId : undefined,
        };
        if (!recovery) this.emit(sessionId);
        log.error('persist accepted Worker steer failed after turn settled', {
          sessionId, clientId: item.clientId, error: errorMessage(err),
        });
        return 'failed';
      }
      state.error = `Failed to persist user message: ${errorMessage(err)}`;
      if (active.workerRecoverySource) active.workerSteerPersistenceError = state.error;
      clearErrorProjectionSignals(state);
      state.stickyError = state.error;
      state.recovery = null;
      active.persisting = false;
      const terminalEvent = active.pendingTerminalEvent;
      const releasedTerminalBoundary = Boolean(
        terminalEvent && this.isActiveTurnCurrent(sessionId, active),
      );
      if (releasedTerminalBoundary) {
        // 这条 error 永远走不到接管决策了(steer 消息落库失败,recovery 也已清)。它的 error 行
        // 在 host 侧被「可能接管」压住了,必须补落,否则那次中断在历史里彻底消失(I2)。
        // 横幅这里已经由 persist 失败自己占着,host 补落时不再叠加。
        this.discardDeferredResumableCandidate(sessionId, active);
        active.pendingTerminalEvent = null;
        state.activeTurn = null;
      }
      this.emit(sessionId);
      if (releasedTerminalBoundary)
        this.scheduleDrain(sessionId, 'failed-persist-after-deferred-terminal');
      log.error('persist accepted user message failed', {
        sessionId,
        clientId: item.clientId,
        delivery: active.delivery,
        error: errorMessage(err),
      });
      return 'failed';
    }
    return 'persisted';
  }

  private settlePendingTerminalEventAfterPersist(sessionId: string, active: ActiveTurn): void {
    let terminalEvent = active.pendingTerminalEvent;
    if (!terminalEvent || !this.isActiveTurnCurrent(sessionId, active)) return;
    if (terminalEvent.type === 'done') {
      const deferredError = this.boundObservedTerminalError(sessionId, active);
      if (deferredError) {
        terminalEvent = {
          type: 'error',
          message: deferredError.message,
          signals: deferredError.signals,
        };
      } else {
        const observed = this.readObservedCurrentTurnTerminal(sessionId);
        if (
          observed?.kind === 'error' &&
          !this.observedMatchesBoundActiveTurn(active, observed)
        ) {
          log.warn(
            'ignored deferred turn-done while leftover activeTurn does not match observed error',
            {
              sessionId,
              clientId: active.item?.clientId ?? null,
              boundGeneration: active.vendorTurnGeneration ?? null,
              observedGeneration: observed.generation ?? null,
            },
          );
          active.pendingTerminalEvent = null;
          this.emit(sessionId);
          return;
        }
        if (this.consumeSuppressedObservedError(sessionId, observed)) {
          // Planned-upgrade suppression: settle as successful done below.
        }
      }
    }
    active.pendingTerminalEvent = null;
    const state = this.getState(sessionId);
    state.activeTurn = null;
    state.stickyError = null;
    if (terminalEvent.type === 'error') {
      // 第五条终态路径:终态 error 在持久化还在进行时到达 → 被暂存,落库完成后才在这里
      // 结算。Schedule 的候选瞬时错误和账号限额保留 recovery，复用普通恢复路径；
      // 其它确定性错误仍由 runner 收口，不留下脱离 run 记账的人工 Retry。
      // 被按住的 error 最终没能接管(recovery 没留住 / host 拒绝接管)时,统一在本方法里
      // 通知 host 补落 error 行 —— 出口有三个(dropped-scheduler、非 kept、拒绝接管),
      // 集中在这里判比让 host 在每个 null 返回点各自记得补落更难漏(不变量 I2)。
      const deferredPersistSuppressed = terminalEvent.resumableCandidate === true;
      const schedulerItem = active.item && isSchedulerManagedInput(active.item);
      const scheduledQuota = isScheduledQuotaRecovery(active.item, terminalEvent.message, terminalEvent.signals);
      const scheduledNetwork = isScheduledNetworkRecovery(active.item, terminalEvent.message, terminalEvent.signals);
      const scheduledRestart = isScheduledRestartRecovery(active.item, terminalEvent.signals);
      setErrorProjectionSignals(state, terminalEvent.signals);
      const outcome = this.setActiveTurnRecovery(state, active.item, {
        allowSchedulerAutoResume:
          Boolean(schedulerItem && deferredPersistSuppressed) ||
          scheduledQuota ||
          scheduledNetwork ||
          scheduledRestart,
        persistedFailure: true,
      });
      if (outcome === 'dropped-scheduler') {
        state.error = terminalEvent.message ?? state.error;
        if (deferredPersistSuppressed) {
          this.notifyResumableTurnErrorDiscarded(sessionId, {
            surfaceError: true,
            owner: { generation: active.generation, clientId: active.item!.clientId },
          });
        }
        // 与 onTurnEvent 的 persisted 分支同款处置:没有 recovery 挡住"紧随的 done",
        // 必须用配对标记吃掉它,否则失败呈现会被 done 擦成"已完成"(第二十一轮 P1)。
        // recovery 不留 → 没有"用户点 clearError / Retry"这个唤醒源,队里压着的消息
        // 得自己唤一次(等派发边界真空出来再跑)。
        this.markPendingExternalTerminalDone(sessionId, state);
        this.emit(sessionId);
        this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-prompt-terminal-error');
        return;
      }
      // 与 onTurnEvent 的 persisted 分支对称:两条留 recovery 的 error 路径都要给 host
      // 接管自愈的机会(含"接管时不设 error"这一条),否则「error 早于持久化完成」的时序
      // 下自愈会静默失效、或者先闪一帧红横幅。
      // 候选窗口里用户已经自己接手 → **不问接管**(连额度都不消耗),回落成常规错误呈现:
      // 横幅 + 「继续任务」交回用户,由他决定要不要续跑(greptile P1)。
      const previousError = state.error;
      const canRecoverDeferred =
        outcome === 'kept' && Boolean(active.item) && terminalEvent.supersededByUser !== true;
      const preferProviderGroup =
        canRecoverDeferred
          ? this.isProviderGroupPreferredError(
              sessionId,
              active.item!,
              terminalEvent.message,
              terminalEvent.signals,
            )
          : false;
      let deferredTakeover =
        canRecoverDeferred && !preferProviderGroup
          ? this.notifyResumableTurnError(
              sessionId,
              active.item!,
              terminalEvent.message,
              terminalEvent.signals,
              false,
            )
          : null;
      if (!deferredTakeover && canRecoverDeferred) {
        state.error = terminalEvent.message ?? state.error;
        // 先登记换电脑/同池换号，再移交候选期暂存的错误；若未能登记 hold，立刻回退交给自动续跑/智能路由。
        this.holdForProviderGroupSwitch(
          sessionId, state, active.item!, terminalEvent.message, terminalEvent.signals,
        );
        if (preferProviderGroup && !state.providerGroupSwitchHold) {
          deferredTakeover = this.notifyResumableTurnError(
            sessionId,
            active.item!,
            terminalEvent.message,
            terminalEvent.signals,
            false,
          );
        }
      }
      if (deferredTakeover) {
        state.autoResumePending = deferredTakeover;
        state.autoResumeAttemptToken = deferredTakeover.sessionTotal;
        // **必须撤掉 error**:候选判定为假时前置分支(active.persisting)照旧设过 state.error,
        // 接管后若不清,renderer 会收到同时带 error 与 autoResumePending 的投影 —— 违反
        // 「接管态为真时 error 必为 null」这条不变量(greptile P1)。候选判定为真时那里本就
        // 没设,这行是幂等的兜底。
        state.error = null;
        clearErrorProjectionSignals(state);
      } else {
        state.error = terminalEvent.message ?? previousError;
        if (deferredPersistSuppressed) {
          const holdId = this.getProviderGroupSwitchHoldId(sessionId);
          const reconnectHandoff = state.recovery && this.reconnectRecoveries.get(state.recovery);
          this.notifyResumableTurnErrorDiscarded(sessionId, {
            surfaceError: terminalEvent.supersededByUser !== true,
            owner: { generation: active.generation, clientId: active.item!.clientId },
            ...(reconnectHandoff && reconnectHandoff !== 'accepted' ? { reconnectHandoff } : {}),
            ...(holdId !== null ? { providerGroupSwitchHoldId: holdId } : {}),
          });
        }
        if (
          schedulerItem &&
          !scheduledQuota &&
          !scheduledNetwork &&
          !(scheduledRestart && state.providerGroupSwitchHold)
        ) {
          this.setActiveTurnRecovery(state, active.item, { persistedFailure: true });
          this.markPendingExternalTerminalDone(sessionId, state);
          this.emit(sessionId);
          this.scheduleDrainAfterExternalTurnSettles(sessionId, 'scheduler-prompt-terminal-error');
          return;
        }
      }
      const notifyUsageLimited =
        !deferredTakeover &&
        outcome === 'kept' &&
        active.item &&
        terminalEvent.supersededByUser !== true;
      this.emit(sessionId);
      if (notifyUsageLimited) {
        this.notifyUsageLimitedTurnError(
          sessionId,
          active.item!,
          terminalEvent.message,
          terminalEvent.signals,
        );
      }
      return;
    }
    state.error = null;
    clearErrorProjectionSignals(state);
    state.recovery = null;
    this.emit(sessionId);
    this.scheduleDrain(sessionId, 'persisted-after-deferred-done');
  }
}

function toggleList(list: string[], value: string, enabled: boolean): string[] {
  if (!value) return list;
  const has = list.includes(value);
  if (enabled) return has ? list : [...list, value];
  return has ? list.filter((item) => item !== value) : list;
}
