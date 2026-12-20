import type { HookInboxTicket } from './inbox.js';
import { TaskEventInbox, type TaskEvent } from '../maker-ipc/task-event-inbox.js';
import type { AttachmentUpload } from './attachmentUpload.js';
import type { CardCaller } from '../im/feishu/taskCards.js';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { UPSTREAM_SERVER_ERROR_REASON } from '@cindy/maker-shared/error-redaction';
import { SESSION_CLOSED_MID_TURN_MESSAGE } from '@cindy/maker-core';
import { imChannelDisplayName } from '../../shared/imMessageSource.js';
import { createHookQuestionPublisher } from './questionPublisher';

import type { HookMediaStore } from '../cindy-media/hookOutbox';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  makeInteractionCancel,
  makeMessageOp,
  HOOK_FEATURE_MESSAGE_OPS,
  makeInteractionRequest,
  makeTaskAck,
  type MessageOpResultPayload,
  type TelegramEmojiReactions,
  makeTurnEnd,
  makeTurnProgress,
  makeTurnReopen,
  HOOK_FEATURE_TELEGRAM_CARD_OPS,
  HOOK_FEATURE_TELEGRAM_QUESTION_OPS,
  HOOK_FEATURE_IM_QUESTIONS,
  HOOK_FEATURE_TELEGRAM_COMMANDS,
  HOOK_FEATURE_FEISHU_FINAL_OPS,
  HOOK_FEATURE_FEISHU_PROGRESS_OPS,
  HOOK_FEATURE_TELEGRAM_FINAL_OPS,
  HOOK_FEATURE_TELEGRAM_PROGRESS_OPS,
  HOOK_FEATURE_TURN_DELIVERY,
  HOOK_FEATURE_X_MEDIA_RELAY,
  HOOK_FEATURE_TURN_REOPEN,
  HOOK_FEATURE_SESSION_RESULT,
  type HookMessage,
  type HookTurnEndMessage,
  type InteractionButton,
  type InteractionDecisionPayload,
  type TaskAckPayload,
  type TaskAttachment,
  type XMediaResultPayload,
  type TaskDispatchPayload,
  type TaskRejectReason,
  type TaskSource,
  type QueryRequestPayload,
  type TurnDeliveryPayload,
  type TurnEndClientFinal,
  type TurnEndPayload,
  type TelegramCommandMenu,
  makeProviderCommandsSet,
  CHANNEL_HISTORY_MAX_MESSAGES,
  CHANNEL_HISTORY_ENTRY_MAX_CHARS,
  CHANNEL_HISTORY_ATTACHMENT_TEXT_MAX_CHARS,
} from '@cindy/slack-hook-protocol';
import {
  appendTelegramGroupPlainSignature,
  createTelegramMessageLifecycle,
  type StreamingProcessRecord,
  type TelegramMessageLifecycle,
} from '@cindy/im';
import type { AgentEvent, SendOrigin } from '@cindy/maker-core';
import type { ChannelTurnSource } from '../maker-ipc/channelTurnSignal.js';
import { isSessionRunningError } from '../maker-ipc/compactDispatchReceiptCore.js';
import type { AutoReviewQuotedMessage } from '@cindy/maker-shared/auto-review-intent';

import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';
import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../shared/hookControlIpc.js';
import { officialCompanionLane } from './officialCompanionLane.js';
import { captureImContext, type ImContextSnapshot } from '../../shared/imMessageSource.js';
import type { GroupHistoryAccessScope } from '../im/shared/groupHistoryAccess.js';
import type { GroupContextAssembly } from '../im/shared/groupWindowCore.js';
import { buildHistoryMediaNote } from '../im/shared/replyContext.js';
import { hookReplyTarget } from '../im/shared/autoReviewReferences.js';
import {
  overloadFailureNotice,
  quotaFailureNoticePrefix,
  REMOTE_AGENT_LOGGABLE_ERROR_REASONS,
  remoteAgentFailureLogReason,
} from '../im/shared/turnRetryNotice.js';
import type { TurnProgressMeta } from '../im/shared/turnPresenter.js';
import { imText } from '../im/shared/imText.js';
import { groupHistoryAccessForExternalKey } from './groupHistoryScope.js';
import { isPathWithin } from './paths.js';
import { registerImActivityProbe } from '../worktree/imActivity.js';
import { isHookGitProject, type HookProjectAccess } from './projectAccess.js';
import { createAckReactions, type AckReactionTask } from './ackReactions.js';
import { abortableSleep, createMsgOpResultRouter, isTelegramTurnOpId } from './telegramMsgOp.js';
import { createOfficialFeishuTurnCarrier } from './feishuTurnCarrier.js';
import {
  createOfficialTelegramTurnCarrier,
  isClientFinalEligible,
  type ClientFinalInput,
  type OfficialTelegramTurnCarrier,
} from './telegramTurnCarrier.js';
import {
  createOfficialTelegramCardPublisher,
  type OfficialTelegramCardPublisher,
  type OfficialTelegramCardPublisherDeps,
} from './telegramCardOps.js';
import { createTelegramNoticePublisher } from './telegramNoticeOps';
import type { QuestionControls } from '../maker-ipc/interactionRouter';
import type { QuestionRequest } from '../im/shared/questionCard';
import { inboxLocationAllowed, type HookInboxLocation } from './inboxBinding.js';
import type { HookConnectionConfig } from './store.js';
import type { HookBindingStore } from './bindings.js';
import { terminalDeliveryExpired } from './requestLedger.js';
import { composeXPrompt } from './xPrompt.js';
import type { HookRequestLedger, HookTerminalRecord } from './requestLedger.js';
import { createBackgroundResults, type ResolveOfficialFeishuBackgroundTarget } from './backgroundResults.js';
import { createXMediaRelay } from './xMediaRelay.js';

export interface HookSessionRunner {
  isBusy(sessionId: string): boolean;
  inspect(sessionId: string): Promise<{
    workingDir: string | null;
    usable: boolean;
    companionOwned?: boolean;
    requiresProjectAccess?: boolean;
  } | null>;
  run(req: HookRunRequest): Promise<HookRunOutcome>;
  watchContinuation?(req: HookContinuationWatchRequest): () => void;
}

export interface HookContinuationWatchRequest {
  uploadAttachment?: AttachmentUpload;
  sessionId: string;
  workingDir: string;
  source?: TaskSource;
  laneKind?: 'dm' | 'group';
  isDirAuthorized?: (dir: string) => boolean;
  onClaim: () => void;
  onProgress: (text: string, meta?: TurnProgressMeta) => void;
  onSettling?: (origin?: SendOrigin, completion?: AgentEvent) => void;
  onEnd: (outcome: HookRunOutcome) => void;
  onAbandon: () => void;
}

export interface HookRunRequest {
  telegramDownload?: { requestId: string; read: NonNullable<AttachmentUpload['download']> };
  uploadAttachment?: AttachmentUpload;
  feishuPlacementRequestId?: string;
  sendQuestionReply?: (text: string, key: string) => Promise<void>;
  feishuCardCaller?: CardCaller;
  companionBotId?: string;
  topicNaming?: { initialTitle: string; channel: string; context?: string | null };
  assertInputCurrent?: () => void;
  beforeInputProviderStart?: () => Promise<void>;
  inputClientId?: string;
  isCancelRequested?: () => boolean;
  cancelSignal?: AbortSignal;
  userText?: string;
  contextSnapshot?: ImContextSnapshot;
  sessionId: string;
  laneKind?: 'dm' | 'group';
  isNew: boolean;
  createOnly?: boolean;
  projectAccess?: HookProjectAccess;
  requiresProjectAccess?: boolean;
  worktreeContinuation?: { inputId: string; handoff: string };
  replacementOfSessionId?: string;
  replacementPrompt?: string;
  workingDir: string;
  agentKind: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  workspaceKind?: 'dialogue';
  workspaceAlias?: string;
  title: string | null;
  prompt: string;
  attachments?: TaskAttachment[];
  attachmentPreparationKey?: object;
  contextImages?: Array<{
    absPath: string;
    originalName: string;
    mimeType: string;
    author: string;
  }>;
  origin: { connectionId: string; connectionName: string; externalKey: string };
  source?: TaskSource;
  relayXVideo?: (absPath: string, mimeType: string) => Promise<string>;
  autoReviewReplyTarget?: AutoReviewQuotedMessage;
  groupHistoryAccess?: GroupHistoryAccessScope;
  onProviderAccepted?: () => void | Promise<void>;
  onTurnTerminal?: () => void;
  onProgress?: (text: string, meta?: TurnProgressMeta) => void;
  onRuntimeRecovery?: (text: string) => Promise<boolean>;
  onQuestion?: (request: QuestionRequest, controls: QuestionControls) => Promise<void>;
  onInteraction?: (card: {
    interactionId: string;
    kind: string;
    title: string;
    body: string;
    buttons: InteractionButton[];
  }) => void;
  onInteractionCancel?: (interactionId: string, reason: string) => void;
  isDirAuthorized?: (dir: string) => boolean;
}

export interface HookRunOutcome {
  status: 'ok' | 'error';
  finalText: string;
  errorMessage: string | null;
  errorReason?: string | null;
  durationMs: number;
  attachments?: TaskAttachment[];
  xMediaIds?: string[];
  process?: StreamingProcessRecord;
  requestWorktree?: { inputId: string; handoff: string };
}

export type PrepareWorktreeResult =
  | { ok: true; sessionId: string; path: string; cleanup: () => Promise<void> }
  | { ok: false; message: string };

const COMPANION_PROVIDERS = new Set(['slack', 'telegram', 'feishu', 'discord', 'x', 'wecom', 'dingtalk']);
const COMPANION_TOPIC_CHANNEL: Record<string, string> = {
  x: 'X', slack: 'Slack', telegram: 'Telegram', feishu: '飞书', discord: 'Discord', wecom: '企业微信', dingtalk: '钉钉',
};

export interface HookDispatcherDeps {
  resolveCompanionTarget?: (botId: string, externalKey: string, subject: string | undefined, provider: string) => Promise<{
    sessionId: string;
    workingDir: string;
    initialTopicTitle?: string;
  }>;
  getConnection: (id: string) => HookConnectionConfig | null;
  bindings: HookBindingStore;
  terminalLedger?: HookRequestLedger;
  mediaStore?: HookMediaStore;
  runner: HookSessionRunner;
  prepareWorktree?: (
    workingDir: string,
    options?: {
      sessionId?: string;
      signal?: AbortSignal;
      onProgress?: (progress: WorktreeProvisioningProgress) => void;
    },
  ) => Promise<PrepareWorktreeResult>;
  onDemandWorktree?: boolean;
  prepareWorktreeTimeoutMs?: number;
  prepareWorktreeAckWaitMs?: number;
  buildContextPrefix?: (payload: TaskDispatchPayload) => Promise<{
    prefix: string;
    messageCount?: number;
    imageMessages?: GroupContextAssembly['imageMessages'];
    triggerAuthor?: string;
    triggerSentAt?: number;
    commit: (
      guard?: () => boolean | Promise<boolean>,
    ) =>
      | void
      | { rollback(): void | Promise<void> }
      | Promise<void | { rollback(): void | Promise<void> }>;
  }>;
  collectGroupHistoryImages?: (
    payload: TaskDispatchPayload,
    assembly: Pick<GroupContextAssembly, 'imageMessages' | 'triggerAuthor' | 'triggerSentAt'>,
    isCurrent: () => boolean,
  ) => Promise<{
    images: NonNullable<HookRunRequest['contextImages']>;
    unavailable: string[];
  }>;
  dialogue?: { rootDir: () => string; rootDirs?: () => string[]; allocateDir: (sessionId: string) => Promise<string> };
  abortSession?: (sessionId: string) => Promise<void>;
  stopSessionExplicitly?: (sessionId: string) => Promise<void>;
  archiveSessionRow?: (sessionId: string) => Promise<void>;
  resolveInteraction?: (interactionId: string, buttonId: string) => boolean;
  subscribeUiContinuation?: (listener: (sessionId: string, clientId: string) => void) => () => void;
  subscribeChannelTurn?: (listener: (sessionId: string, workingDir: string, phase: 'starting' | 'undispatched', source?: ChannelTurnSource) => void) => () => void;
  resolveFeishuBackgroundTarget?: ResolveOfficialFeishuBackgroundTarget;
  subscribeUiSessionIntervention?: (listener: (sessionId: string) => void) => () => void;
  subscribeUiTurnDispatching?: (
    listener: (sessionId: string, clientId: string) => void,
  ) => () => void;
  subscribeUiTurnUndispatched?: (
    listener: (sessionId: string, clientId: string) => void,
  ) => () => void;
  accountInitiallyActive?: boolean;
  telegramCommandMenus?: () => TelegramCommandMenu[];
  resolveOwnerDisplayName?: (connectionId: string, externalKey: string) => string | null;
  getLocale?: () => string;
  log: { info(msg: string): void; warn(msg: string): void };
}

export interface HookDispatcher {
  hasBoundFeishuTask?(connectionId: string, sessionId: string, location?: HookInboxLocation): boolean;
  boundFeishuConversation?(connectionId: string, sessionId: string, dir: string, link?: { botId: string; routeKey: string | null }): { key: string; generation: number } | undefined;
  handleDispatch(
    connectionId: string,
    payload: TaskDispatchPayload,
    send: (m: HookMessage) => boolean,
    feishuCardCaller?: CardCaller,
    sendQuestionReply?: HookRunRequest['sendQuestionReply'],
    durable?: HookInboxTicket,
  ): void;
  onConnected(
    connectionId: string,
    send: (m: HookMessage) => boolean,
    features?: readonly string[],
    upload?: AttachmentUpload,
  ): void;
  onDisconnected(connectionId: string): void;
  onMessageOpResult(payload: MessageOpResultPayload): void;
  setEmojiReactionsMode(mode: TelegramEmojiReactions | null): void;
  settleAckReactions(): void;
  cancel(connectionId: string, requestId: string, retained?: boolean): void;
  fenceCancellation?(connectionId: string, requestId: string): void;
  releaseCancellationFence?(connectionId: string, requestId: string): void;
  cancellationStatus?(connectionId: string, requestId: string): 'cancelled' | 'clear' | 'unavailable';
  hasActiveRequest?(connectionId: string, requestId: string): boolean;
  hasCancelledTerminal?(connectionId: string, requestId: string): boolean;
  listCancellations?(connectionId: string): string[] | null;
  reclaimCancellation?(connectionId: string, requestId: string, assertCurrent: () => void): boolean;
  handleSessionArchive(connectionId: string, externalKey: string): void;
  createSession(
    connectionId: string,
    request: NonNullable<QueryRequestPayload['sessionNew']>,
  ): Promise<{ sessionId: string }>;
  handleInteractionDecision(connectionId: string, payload: InteractionDecisionPayload): void;
  handleTurnDelivery(connectionId: string, payload: TurnDeliveryPayload): void;
  handleXMediaResult(connectionId: string, payload: XMediaResultPayload): void;
  activateAccount(): void;
  deactivateAccount(): Promise<void>;
  dispose(): void;
}

export const HOOK_ROUTE_UNAVAILABLE_PREFIX = 'hook session route unavailable:';

export const HOOK_SESSION_BUSY_BEFORE_DISPATCH = 'session-busy-before-dispatch';

export const MAX_SESSION_BUSY_DEFERRALS = 30;

export function sessionBusyBeforeDispatchOutcome(durationMs: number): HookRunOutcome {
  return {
    status: 'error',
    finalText: '',
    errorMessage: imText('imBot.text.hook.run.sessionBusyUndelivered'),
    errorReason: HOOK_SESSION_BUSY_BEFORE_DISPATCH,
    durationMs,
  };
}

const HOOK_LOGGABLE_ERROR_REASONS: ReadonlyMap<string, string> = new Map([
  ['orca_worker_archived_mid_turn', 'orca_worker_archived_mid_turn'],
  ['upstream-overload', 'upstream-overload'],
  ['UPSTREAM_OVERLOADED', 'upstream-overload'],
  [UPSTREAM_SERVER_ERROR_REASON, UPSTREAM_SERVER_ERROR_REASON],
  ['codex_reconnect_stalled', 'codex_reconnect_stalled'],
  ['upstream_response_idle_timeout', 'upstream_response_idle_timeout'],
  ['bridge_upstream_response_idle_timeout', 'upstream_response_idle_timeout'],
  ['turn_no_event_timeout', 'turn_no_event_timeout'],
  ['bridge_turn_no_event_timeout', 'turn_no_event_timeout'],
  ['provider_quota_limit', 'provider-quota-exhausted'],
  ['output-limit', 'output-limit'],
  ['context-overflow', 'context-overflow'],
  ['codex_history_oversized', 'codex_history_oversized'],
  ['tool_use_loop_detected', 'tool_use_loop_detected'],
  ['empty-response', 'empty-response'],
  ['turn-failed', 'turn-failed'],
  ['silent-stop-exhausted', 'silent-stop-exhausted'],
  ['user_model_access_denied', 'user_model_access_denied'],
  ['provider_safety_refusal', 'provider_safety_refusal'],
  ['remote_agent_lost', 'remote_agent_lost'],
  ['remote_agent_closed', 'remote_agent_closed'],
  ['app-server-force-retired', 'app-server-force-retired'],
  ...Array.from(REMOTE_AGENT_LOGGABLE_ERROR_REASONS, (reason): [string, string] => [reason, reason]),
]);

const CODEX_RECONNECT_STALLED_MESSAGE_RE =
  /\bcodex_reconnect_stalled\b|model connection has been retrying for \d+s without making progress/i;
const UPSTREAM_IDLE_TIMEOUT_MESSAGE_RE =
  /upstream response has been silent for \d+s/i;

function hookFailureReasonForLog(
  errorMessage: string | null | undefined,
  errorReason?: string | null,
): string {
  const mappedReason = typeof errorReason === 'string'
    ? HOOK_LOGGABLE_ERROR_REASONS.get(errorReason)
    : undefined;
  if (mappedReason) return mappedReason;
  const message = errorMessage ?? '';
  if (message.startsWith(quotaFailureNoticePrefix())) return 'provider-quota-exhausted';
  if (message === imText('imBot.text.shared.retry.overloadFailed') || overloadFailureNotice(message) !== null) {
    return 'upstream-overload';
  }
  if (CODEX_RECONNECT_STALLED_MESSAGE_RE.test(message)) return 'codex_reconnect_stalled';
  if (UPSTREAM_IDLE_TIMEOUT_MESSAGE_RE.test(message)) return 'upstream_response_idle_timeout';
  if (message.startsWith(SESSION_CLOSED_MID_TURN_MESSAGE)) return 'session_closed_mid_turn';
  const remoteReason = remoteAgentFailureLogReason(message);
  if (remoteReason) return remoteReason;
  if (!message.startsWith(HOOK_ROUTE_UNAVAILABLE_PREFIX)) return 'unclassified';
  return message.replace(/\s+/g, ' ').slice(0, 300);
}

const MAX_QUEUE_PER_SESSION = 20;
const MAX_PENDING_TURN_ENDS = 100;
const TURN_DELIVERY_ACK_TIMEOUT_MS = 10_000;
const TURN_DELIVERY_ACK_MAX_DELAY_MS = 60_000;

const REOPEN_TTL_MS = 24 * 60 * 60_000;
const MAX_PENDING_REOPENS = 200;
const SOURCE_USER_TEXT_MAX = 20_000;
const SOURCE_TRIGGER_MESSAGE_ID_MAX = 64;
const SOURCE_CHANNEL_NAME_MAX = 160;
const SOURCE_TEAM_ID_MAX = 128;
const SOURCE_TEAM_NAME_MAX = 160;
const SOURCE_THREAD_CONTEXT_MAX = CHANNEL_HISTORY_MAX_MESSAGES;
const SOURCE_THREAD_AUTHOR_MAX = 128;
const SOURCE_THREAD_TEXT_MAX = CHANNEL_HISTORY_ENTRY_MAX_CHARS + CHANNEL_HISTORY_ATTACHMENT_TEXT_MAX_CHARS + 256;

export function normalizeTaskSource(source: TaskSource): TaskSource {
  const boundedNullable = (
    value: string | null | undefined,
    max: number,
  ): string | null | undefined => {
    if (value === null || value === undefined) return value;
    return value.slice(0, max);
  };
  const channelName = boundedNullable(source.channelName, SOURCE_CHANNEL_NAME_MAX);
  const teamId = boundedNullable(source.teamId, SOURCE_TEAM_ID_MAX);
  const teamName = boundedNullable(source.teamName, SOURCE_TEAM_NAME_MAX);
  const displayContext = source.im === 'x' && source.triggerMessageId && source.userText?.trim()
    ? source.threadContext?.filter((entry) => entry.messageId !== source.triggerMessageId)
    : source.threadContext;
  const threadContext = displayContext?.slice(-SOURCE_THREAD_CONTEXT_MAX).map((entry) => ({
    ...(entry.messageId !== undefined ? { messageId: entry.messageId.slice(0, SOURCE_TRIGGER_MESSAGE_ID_MAX) } : {}),
    ...(entry.authorId !== undefined ? { authorId: entry.authorId.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
    ...(entry.replyToMessageId !== undefined ? { replyToMessageId: entry.replyToMessageId?.slice(0, SOURCE_TRIGGER_MESSAGE_ID_MAX) ?? null } : {}),
    author: entry.author.slice(0, SOURCE_THREAD_AUTHOR_MAX),
    text: entry.text.slice(0, SOURCE_THREAD_TEXT_MAX),
    ...(entry.isBot === true ? { isBot: true } : {}),
    ...(entry.ownerPrincipalId !== undefined ? { ownerPrincipalId: entry.ownerPrincipalId.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
    ...(entry.ownerName !== undefined ? { ownerName: entry.ownerName.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
  }));

  return {
    im: source.im,
    ...(source.im === 'feishu' && source.feishuGroup ? { feishuGroup: { ...source.feishuGroup } } : {}),
    ...(source.xContext ? { xContext: {
      requesterId: source.xContext.requesterId.slice(0, SOURCE_THREAD_AUTHOR_MAX),
      ...(source.xContext.requesterName !== undefined ? { requesterName: source.xContext.requesterName.slice(0, SOURCE_THREAD_AUTHOR_MAX) } : {}),
      truncated: source.xContext.truncated,
    } } : {}),
    ...(channelName !== undefined ? { channelName } : {}),
    ...(teamId !== undefined ? { teamId } : {}),
    ...(teamName !== undefined ? { teamName } : {}),
    ...(threadContext !== undefined ? { threadContext } : {}),
    ...(source.userText !== undefined
      ? { userText: source.userText.slice(0, SOURCE_USER_TEXT_MAX) }
      : {}),
    ...(source.triggerMessageId !== undefined
      ? {
          triggerMessageId:
            source.triggerMessageId === null
              ? null
              : source.triggerMessageId.slice(0, SOURCE_TRIGGER_MESSAGE_ID_MAX),
        }
      : {}),
  };
}

export function buildHookSessionTitle(channel: string, subject: string, context?: string | null): string {
  return formatTaskTopicTitle(subject, channel, context ? { context } : undefined);
}

type ContextCursorReceipt = { rollback(): void | Promise<void> };
type ContextCursorCommit = (
  guard?: () => boolean | Promise<boolean>,
) => void | ContextCursorReceipt | Promise<void | ContextCursorReceipt>;

interface PendingWorktreeHandle {
  promise: Promise<PrepareWorktreeResult>;
  rebindSignal(nextSignal?: AbortSignal): void;
  setProgressListener(listener: ((progress: WorktreeProvisioningProgress) => void) | null): void;
  abort(reason?: unknown): void;
}

interface PendingTask {
  durable?: HookInboxTicket;
  connectionId: string;
  requestId: string;
  ack: TaskAckPayload;
  externalKey: string;
  run: HookRunRequest;
  accountGeneration: number;
  commitContextCursor?: ContextCursorCommit;
  reopenCapable: boolean;
  cleanupWorktree?: () => Promise<void>;
  pendingWorktree?: {
    baseDir: string;
    handle: PendingWorktreeHandle;
  };
  sessionBusyDeferrals?: number;
}

interface PendingTurnEnd {
  message: HookTurnEndMessage;
  terminal: Omit<HookTerminalRecord, 'completedAt' | 'delivery'>;
  completedAt: number;
}

function deriveLaneKind(externalKey: string): 'dm' | 'group' {
  return /^(?:(?:telegram|feishu):(?:group|topic)|discord:ch|wecom:grp|dingtalk:grp):/.test(externalKey) ? 'group' : 'dm';
}

interface PendingReopen {
  connectionId: string;
  requestId: string;
  externalKey: string;
  workingDir: string;
  source?: TaskSource;
  replacementOfSessionId?: string;
  replacementPrompt?: string;
  accountGeneration: number;
  expiresAt: number;
}

function telegramLegacyLifecycle(
  connectionId: string,
  requestId: string,
  source: TaskSource | undefined,
): TelegramMessageLifecycle | null {
  if (source?.im !== 'telegram') return null;
  return createTelegramMessageLifecycle(`telegram-official:${connectionId}:${requestId}`);
}

export function createHookDispatcher(deps: HookDispatcherDeps): HookDispatcher {
  const companionTargets = new Map<string, { connectionId: string; botId: string; workingDir: string }>();

  const {
    getConnection,
    bindings,
    terminalLedger,
    mediaStore,
    runner,
    prepareWorktree,
    buildContextPrefix,
    collectGroupHistoryImages,
    dialogue,
    abortSession,
    stopSessionExplicitly,
    archiveSessionRow,
    resolveInteraction,
    subscribeUiContinuation,
    subscribeUiSessionIntervention,
    subscribeUiTurnDispatching,
    subscribeUiTurnUndispatched,
    accountInitiallyActive,
    telegramCommandMenus,
    resolveOwnerDisplayName,
    getLocale,
    log,
  } = deps;

  const DEFAULT_PREPARE_WORKTREE_TIMEOUT_MS = 300_000;
  const DEFAULT_PREPARE_WORKTREE_MAX_TIMEOUT_MS = 900_000;
  const DEFAULT_PREPARE_WORKTREE_ACK_WAIT_MS = 3_000;
  const WORKTREE_PROGRESS_THROTTLE_MS = 4_000;
  const worktreeChains = new Map<string, Promise<void>>();
  function worktreeChainKey(workingDir: string): string {
    const resolved = path.resolve(workingDir);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
  function prepareWorktreeSerial(
    workingDir: string,
    options?: {
      sessionId?: string;
      signal?: AbortSignal;
      onProgress?: (progress: WorktreeProvisioningProgress) => void;
    },
  ): Promise<PrepareWorktreeResult> {
    const fn = prepareWorktree;
    if (!fn) return Promise.resolve({ ok: false, message: 'prepareWorktree not configured' });
    const signal = options?.signal;
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, message: 'Worktree creation aborted' });
    }
    const timeoutMs = deps.prepareWorktreeTimeoutMs ?? DEFAULT_PREPARE_WORKTREE_TIMEOUT_MS;
    const maxTimeoutMs =
      deps.prepareWorktreeTimeoutMs !== undefined
        ? Math.max(timeoutMs, timeoutMs * 5)
        : Math.max(timeoutMs, DEFAULT_PREPARE_WORKTREE_MAX_TIMEOUT_MS);
    const chainKey = worktreeChainKey(workingDir);
    const prev = worktreeChains.get(chainKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    worktreeChains.set(chainKey, next);
    const releaseChain = () => {
      release();
      if (worktreeChains.get(chainKey) === next) {
        worktreeChains.delete(chainKey);
      }
    };

    return new Promise<PrepareWorktreeResult>((resolveOuter) => {
      let outerSettled = false;
      let started = false;
      const resolveOnce = (result: PrepareWorktreeResult) => {
        if (outerSettled) {
          if (result.ok) void result.cleanup().catch(() => undefined);
          return;
        }
        outerSettled = true;
        resolveOuter(result);
      };

      const onQueuedAbort = () => {
        if (started) return;
        resolveOnce({ ok: false, message: 'Worktree creation aborted' });
      };
      signal?.addEventListener('abort', onQueuedAbort, { once: true });

      const runSlot = () => {
        signal?.removeEventListener('abort', onQueuedAbort);
        if (signal?.aborted) {
          releaseChain();
          resolveOnce({ ok: false, message: 'Worktree creation aborted' });
          return;
        }
        started = true;
        const attemptController = new AbortController();
        let timedOutMessage: string | null = null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let hardCapTimer: ReturnType<typeof setTimeout> | undefined;
        let detachTimer: ReturnType<typeof setTimeout> | undefined;
        let slotSettled = false;

        const finishSlot = (result: PrepareWorktreeResult) => {
          if (slotSettled) {
            if (result.ok) void result.cleanup().catch(() => undefined);
            return;
          }
          slotSettled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (hardCapTimer !== undefined) clearTimeout(hardCapTimer);
          if (detachTimer !== undefined) clearTimeout(detachTimer);
          signal?.removeEventListener('abort', onActiveAbort);
          releaseChain();
          resolveOnce(result);
        };

        const armDetachGrace = (message: string) => {
          if (detachTimer !== undefined || slotSettled) return;
          const graceMs = timeoutMs > 0 && Number.isFinite(timeoutMs)
            ? Math.min(5_000, Math.max(50, timeoutMs))
            : 5_000;
          detachTimer = setTimeout(() => {
            finishSlot({ ok: false, message });
          }, graceMs);
          detachTimer.unref?.();
        };

        const onActiveAbort = () => {
          attemptController.abort(signal?.reason ?? new Error('Worktree creation aborted'));
          armDetachGrace('Worktree creation aborted');
        };
        signal?.addEventListener('abort', onActiveAbort, { once: true });

        const triggerTimeout = (ms: number) => {
          if (slotSettled || timedOutMessage !== null) return;
          timedOutMessage = `Worktree creation timed out after ${ms}ms`;
          attemptController.abort(new Error(timedOutMessage));
          armDetachGrace(timedOutMessage);
        };

        const armStallTimer = () => {
          if (!(timeoutMs > 0 && Number.isFinite(timeoutMs)) || slotSettled) return;
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(() => {
            triggerTimeout(timeoutMs);
          }, timeoutMs);
          timer.unref?.();
        };

        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
          armStallTimer();
          if (maxTimeoutMs > timeoutMs && Number.isFinite(maxTimeoutMs)) {
            hardCapTimer = setTimeout(() => {
              triggerTimeout(maxTimeoutMs);
            }, maxTimeoutMs);
            hardCapTimer.unref?.();
          }
        }

        const handleProgress = (progress: WorktreeProvisioningProgress) => {
          if (slotSettled || timedOutMessage !== null) return;
          armStallTimer();
          options?.onProgress?.(progress);
        };

        let callPromise: Promise<PrepareWorktreeResult>;
        try {
          callPromise = fn(workingDir, {
            ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
            signal: attemptController.signal,
            onProgress: handleProgress,
          });
        } catch (err) {
          finishSlot({ ok: false, message: err instanceof Error ? err.message : String(err) });
          return;
        }
        callPromise.then(
          (res) => {
            if (timedOutMessage !== null && !res.ok) {
              finishSlot({ ok: false, message: timedOutMessage });
              return;
            }
            finishSlot(res);
          },
          (err) => {
            if (timedOutMessage !== null) {
              finishSlot({ ok: false, message: timedOutMessage });
              return;
            }
            finishSlot({ ok: false, message: err instanceof Error ? err.message : String(err) });
          },
        );
      };

      prev.then(runSlot, runSlot);
    });
  }

  function startWorktreePreparation(
    workingDir: string,
    sessionId: string,
    initialSignal?: AbortSignal,
  ): PendingWorktreeHandle {
    const controller = new AbortController();
    let boundSignal: AbortSignal | undefined;
    let progressListener: ((progress: WorktreeProvisioningProgress) => void) | null = null;
    const onBoundAbort = () => {
      controller.abort(boundSignal?.reason ?? new Error('Worktree creation aborted'));
    };
    const rebindSignal = (nextSignal?: AbortSignal) => {
      if (boundSignal) {
        boundSignal.removeEventListener('abort', onBoundAbort);
      }
      boundSignal = nextSignal;
      if (!boundSignal) return;
      if (boundSignal.aborted) {
        onBoundAbort();
        return;
      }
      boundSignal.addEventListener('abort', onBoundAbort, { once: true });
    };
    rebindSignal(initialSignal);
    const promise = prepareWorktreeSerial(workingDir, {
      sessionId,
      signal: controller.signal,
      onProgress: (progress) => {
        progressListener?.(progress);
      },
    });
    void promise.then(
      () => {
        rebindSignal(undefined);
        progressListener = null;
      },
      () => {
        rebindSignal(undefined);
        progressListener = null;
      },
    );
    return {
      promise,
      rebindSignal,
      setProgressListener(listener) {
        progressListener = listener;
      },
      abort(reason?: unknown) {
        rebindSignal(undefined);
        controller.abort(reason ?? new Error('Worktree creation aborted'));
      },
    };
  }

  function awaitWorktreeAckWindow(
    promise: Promise<PrepareWorktreeResult>,
    ackWaitMs: number,
  ): Promise<{ settled: true; prep: PrepareWorktreeResult } | { settled: false }> {
    return new Promise((resolve) => {
      let done = false;
      const waitTimer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve({ settled: false });
      }, ackWaitMs);
      waitTimer.unref?.();
      promise.then((prep) => {
        if (done) return;
        done = true;
        clearTimeout(waitTimer);
        resolve({ settled: true, prep });
      });
    });
  }

  function formatWorktreeProgressNotice(progress?: WorktreeProvisioningProgress): string {
    if (progress && typeof progress.percent === 'number' && Number.isFinite(progress.percent)) {
      const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
      return imText('imBot.text.hook.dispatch.preparingWorktreeProgress', { percent });
    }
    return imText('imBot.text.hook.dispatch.preparingWorktree');
  }

  const ackHistory = new Map<string, TaskAckPayload | null>();
  const MAX_ACK_HISTORY = 2000;
  const inflightRequests = new Set<string>();
  interface InflightAdmission {
    connectionId: string;
    controller: AbortController;
    cancelled: boolean;
  }
  const inflightAdmissions = new Map<string, InflightAdmission>();
  const keyChains = new Map<string, Promise<void>>();
  function serializeByKey(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = keyChains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const stored = next.catch(() => undefined);
    keyChains.set(key, stored);
    void stored.finally(() => {
      if (keyChains.get(key) === stored) keyChains.delete(key);
    });
    return next;
  }
  const sessionAdmissionChains = new Map<string, Promise<void>>();
  async function serializeSessionAdmission(
    sessionId: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    const previous = sessionAdmissionChains.get(sessionId);
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stored = previous
      ? previous.then(
          () => current,
          () => current,
        )
      : current;
    sessionAdmissionChains.set(sessionId, stored);
    try {
      if (previous !== undefined) await previous;
      await fn();
    } finally {
      release();
      if (sessionAdmissionChains.get(sessionId) === stored) {
        sessionAdmissionChains.delete(sessionId);
      }
    }
  }
  const uploads = new Map<string, AttachmentUpload>();
  const liveUpload = (connectionId: string): AttachmentUpload | undefined => uploads.has(connectionId)
    ? Object.defineProperty(async (...args: Parameters<AttachmentUpload>) => {
      const current = uploads.get(connectionId);
      if (!current) throw new Error('UPLOAD_FAILED');
      return current(...args);
    }, 'maxBytes', { get: () => uploads.get(connectionId)?.maxBytes }) as AttachmentUpload
    : undefined;
  const sendFns = new Map<string, (m: HookMessage) => boolean>();
  const xMediaRelay = createXMediaRelay();
  const recoveryDeliveries = new Map<string, (delivered: boolean) => void>();
  const clearRecoveryDeliveries = (): void => {
    for (const settle of recoveryDeliveries.values()) settle(false);
  };
  const pendingTurnEnds = new Map<string, PendingTurnEnd[]>();
  const pendingDeliveryTurnEnds = new Map<
    string,
    {
      connectionId: string;
      message: HookTurnEndMessage;
      attempts: number;
      timer: ReturnType<typeof setTimeout> | null;
      completedAt: number;
    }
  >();
  const running = new Set<string>();
  const awaitingPersist = new Map<string, string>();
  const staleTakeoverReplacements = new Map<
    string,
    { staleSessionId: string; replacementSessionId: string }
  >();
  const latestPromptBySession = new Map<string, string>();
  const MAX_REMEMBERED_SESSION_PROMPTS = 2_000;
  const MAX_REMEMBERED_PROMPT_CHARS = 20_000;
  function rememberSessionPrompt(sessionId: string, prompt: string): void {
    if (latestPromptBySession.has(sessionId)) return;
    latestPromptBySession.set(sessionId, prompt.slice(0, MAX_REMEMBERED_PROMPT_CHARS));
    if (latestPromptBySession.size > MAX_REMEMBERED_SESSION_PROMPTS) {
      const oldest = latestPromptBySession.keys().next().value;
      if (oldest !== undefined) latestPromptBySession.delete(oldest);
    }
  }
  const runningByRequest = new Map<string, {
    sessionId: string; connectionId: string; ack?: TaskAckPayload; observing?: boolean; relayAbort?: AbortController; cancelAbort?: AbortController; relayInFlight?: boolean;
  }>();
  const pendingGroupAdmissions = new Map<
    string,
    { task: PendingTask; accepted: boolean; cancelled: boolean }
  >();
  const cancelRequested = new Set<string>();
  const volatileCancellations = new Set<string>();
  const failedCancellations = new Set<string>();
  const cancellationRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const cancellationFences = new Set<string>();
  function retryCancellation(connectionId: string, requestId: string, generation: number): void {
    const key = ackKey(connectionId, requestId);
    if (cancellationRetryTimers.has(key)) return;
    const timer = setTimeout(() => {
      cancellationRetryTimers.delete(key);
      if (!isCurrentGeneration(generation) || mediaDisposed || !failedCancellations.has(key)) return;
      let recorded = false;
      try { recorded = terminalLedger?.recordCancellation?.(connectionId, requestId) === true; } catch { }
      if (recorded) failedCancellations.delete(key);
      else retryCancellation(connectionId, requestId, generation);
    }, 1_000);
    timer.unref?.();
    cancellationRetryTimers.set(key, timer);
  }
  async function awaitCancellationPersistence(connectionId: string, requestId: string, generation: number): Promise<boolean> {
    const key = ackKey(connectionId, requestId);
    while (failedCancellations.has(key) && isCurrentGeneration(generation) && !mediaDisposed) {
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, 250); timer.unref?.(); });
    }
    return isCurrentGeneration(generation) && !mediaDisposed && cancellationStatus(connectionId, requestId) !== 'unavailable';
  }
  function cancellationStatus(connectionId: string, requestId: string): 'cancelled' | 'clear' | 'unavailable' {
    const key = ackKey(connectionId, requestId);
    if (failedCancellations.has(key) || cancellationFences.has(key)) return 'unavailable';
    if (volatileCancellations.has(key)) return 'cancelled';
    try { return terminalLedger?.cancellationStatus?.(connectionId, requestId) ?? 'clear'; }
    catch { return 'unavailable'; }
  }
  const publishingClientFinals = new Set<string>();
  const isPublishingClientFinal = (connectionId: string, requestId: string): boolean =>
    publishingClientFinals.has(ackKey(connectionId, requestId));
  const serverFeatures = new Map<string, readonly string[]>();
  let emojiReactionsMode: TelegramEmojiReactions | null = null;
  const OFFLINE_SEND = (): boolean => false;
  const ackReactions = createAckReactions({
    serverFeatures,
    emojiReactions: () => emojiReactionsMode,
    log,
  });
  const telegramOpRouter = createMsgOpResultRouter();
  const activeTurnCarriers = new Set<OfficialTelegramTurnCarrier>();
  const activeCardPublishers = new Set<OfficialTelegramCardPublisher>();
  const questionActions = new Map<string, {
    connectionId: string; requestId: string; generation: number;
    click(button: string, text?: string): Promise<boolean>;
  }>();
  const closeTelegramTurnOps = (): void => {
    for (const carrier of [...activeTurnCarriers]) carrier.close();
    activeTurnCarriers.clear();
    for (const publisher of [...activeCardPublishers]) publisher.dispose();
    activeCardPublishers.clear();
    questionActions.clear();
    telegramOpRouter.failAll();
  };
  const xVideoRelayOption = (
    task: { connectionId: string; requestId: string; run: { source?: TaskSource } },
    relayState: { relayAbort: AbortController; relayInFlight: boolean },
  ) =>
    task.run.source?.im === 'x' && serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_X_MEDIA_RELAY)
      ? {
          relayXVideo: async (absPath: string, mimeType: string) => {
            relayState.relayInFlight = true;
            try {
              return await xMediaRelay.upload({
                connectionId: task.connectionId, requestId: task.requestId, absPath, mimeType,
                signal: relayState.relayAbort.signal,
                send: (message) => serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_X_MEDIA_RELAY) === true
                  ? sendFns.get(task.connectionId)?.(message) ?? false : false,
              });
            } finally {
              relayState.relayInFlight = false;
            }
          },
        }
      : {};

  const telegramOpsNegotiated = (connectionId: string, feature: string): boolean | undefined => {
    const features = serverFeatures.get(connectionId);
    if (features === undefined) return undefined;
    return features.includes(HOOK_FEATURE_MESSAGE_OPS) && features.includes(feature);
  };

  function createTurnCarrier(
    connectionId: string,
    requestId: string,
    externalKey: string,
    accountGeneration: number,
    source: TaskSource | undefined,
  ): {
    update(text: string, meta?: TurnProgressMeta): void;
    finish(): void;
    publishFinal(
      input: ClientFinalInput,
      beforePublish?: () => boolean,
    ): Promise<TurnEndClientFinal | null>;
    close(): void;
  } | null {
    const channel = source?.im;
    if (channel !== 'telegram' && channel !== 'feishu') return null;
    let carrier: OfficialTelegramTurnCarrier | null = null;
    let progressLost = false;
    let stopped = false;
    const progressFeature =
      channel === 'feishu' ? HOOK_FEATURE_FEISHU_PROGRESS_OPS : HOOK_FEATURE_TELEGRAM_PROGRESS_OPS;
    const finalFeature =
      channel === 'feishu' ? HOOK_FEATURE_FEISHU_FINAL_OPS : HOOK_FEATURE_TELEGRAM_FINAL_OPS;
    const ensureCarrier = (): OfficialTelegramTurnCarrier => {
      if (!carrier) {
        const directMessage = deriveLaneKind(externalKey) === 'dm';
        const ownerName = directMessage ? null : (resolveOwnerDisplayName?.(connectionId, externalKey) ?? null);
        const locale = getLocale?.();
        const common = {
          connectionId,
          requestId,
          externalKey,
          directMessage,
          ownerName,
          ...(locale !== undefined ? { locale } : {}),
          getSend: () => sendForGeneration(connectionId, accountGeneration),
          router: telegramOpRouter,
          log,
        };
        carrier =
          channel === 'feishu'
            ? createOfficialFeishuTurnCarrier(common)
            : createOfficialTelegramTurnCarrier(common);
        activeTurnCarriers.add(carrier);
      }
      return carrier;
    };
    const stop = (): void => {
      stopped = true;
      if (carrier) activeTurnCarriers.delete(carrier);
    };
    return {
      update(text, meta) {
        if (stopped || progressLost) return;
        const negotiated = telegramOpsNegotiated(connectionId, progressFeature);
        if (negotiated === undefined) return;
        if (!negotiated) {
          if (carrier) progressLost = true;
          return;
        }
        const target = ensureCarrier();
        if (channel === 'feishu' && meta?.plan) {
          target.update(meta.textWithoutPlan, { plan: meta.plan });
        } else {
          target.update(text, meta ? { plan: meta.plan } : undefined);
        }
      },
      finish() {
        carrier?.finish();
        stop();
      },
      async publishFinal(input, beforePublish) {
        if (stopped) return null;
        const negotiated =
          telegramOpsNegotiated(connectionId, finalFeature) === true;
        const hasFeishuPlanOnly =
          channel === 'feishu' &&
          input.status === 'ok' &&
          (input.attachments?.length ?? 0) === 0 &&
          (input.process?.plan?.items.length ?? 0) > 0 &&
          input.finalText.trim() === '';
        if (!negotiated || (!isClientFinalEligible(input) && !hasFeishuPlanOnly)) {
          carrier?.finish();
          stop();
          return null;
        }
        const target = ensureCarrier();
        if (beforePublish && !beforePublish()) {
          target.finish();
          stop();
          return null;
        }
        try {
          return { complete: await target.publishFinal(input) };
        } finally {
          stop();
        }
      },
      close() {
        carrier?.close();
        stop();
      },
    };
  }

  function telegramCardPublisher(
    connectionId: string,
    requestId: string,
    externalKey: string,
    accountGeneration: number,
    legacy: OfficialTelegramCardPublisherDeps['legacy'],
  ): OfficialTelegramCardPublisherDeps['legacy'] & {
    drain(): Promise<void>;
  } {
    let publisher: OfficialTelegramCardPublisher | null = null;
    const clientCards = new Set<string>();
    return {
      open(card) {
        if (telegramOpsNegotiated(connectionId, HOOK_FEATURE_TELEGRAM_CARD_OPS) !== true) {
          legacy.open(card);
          return;
        }
        if (!publisher) {
          publisher = createOfficialTelegramCardPublisher({
            connectionId,
            requestId,
            externalKey,
            getSend: () => sendForGeneration(connectionId, accountGeneration),
            router: telegramOpRouter,
            legacy,
            log,
          });
          activeCardPublishers.add(publisher);
        }
        clientCards.add(card.interactionId);
        publisher.open(card);
      },
      close(interactionId, reason) {
        if (publisher && clientCards.delete(interactionId)) {
          publisher.close(interactionId, reason);
          return;
        }
        legacy.close(interactionId, reason);
      },
      async drain() {
        if (!publisher) return;
        await publisher.drain();
        activeCardPublishers.delete(publisher);
      },
    };
  }
  const pendingReopens = new Map<string, PendingReopen>();
  const activeContinuations = new Map<
    string,
    {
      connectionId: string;
      clientId: string;
      isClaimed: () => boolean;
      cancel: (silent: boolean, noRemember: boolean) => void;
    }
  >();
  let suppressReopenFor: string | null = null;
  const unsubscribeUiContinuation =
    subscribeUiContinuation?.((sessionId, clientId) => {
      onUiContinuation(sessionId, clientId);
    }) ?? null;
  const pendingClaims = new Map<string, { clientId: string; entry: PendingReopen }>();

  const unsubscribeUiIntervention =
    subscribeUiSessionIntervention?.((sessionId) => {
      if (pendingClaims.delete(sessionId)) {
        log.info(`hook pending claim dropped: an unrelated desktop turn intervened (${sessionId})`);
      }
      if (pendingReopens.delete(sessionId)) {
        log.info(
          `hook pending reopen dropped: an unrelated desktop turn intervened (${sessionId})`,
        );
      }
    }) ?? null;
  const unsubscribeUiTurnDispatching =
    subscribeUiTurnDispatching?.((sessionId, clientId) => {
      const claim = pendingClaims.get(sessionId);
      if (claim && claim.clientId === clientId) {
        pendingClaims.delete(sessionId);
        beginContinuation(sessionId, clientId, claim.entry);
        return;
      }
      if (activeContinuations.has(sessionId)) {
        log.info(`hook continuation superseded by another desktop turn (${sessionId})`);
        dropContinuation(sessionId, { silent: false, remember: false });
        return;
      }
      if (pendingClaims.delete(sessionId)) {
        log.info(`hook pending claim dropped: an unrelated desktop turn dispatched (${sessionId})`);
      }
      if (pendingReopens.delete(sessionId)) {
        log.info(
          `hook pending reopen dropped: an unrelated desktop turn dispatched (${sessionId})`,
        );
      }
    }) ?? null;
  const unsubscribeUiTurnUndispatched =
    subscribeUiTurnUndispatched?.((sessionId, clientId) => {
      const claim = pendingClaims.get(sessionId);
      if (claim && claim.clientId === clientId) {
        log.info(`hook pending claim released: the target turn never dispatched (${sessionId})`);
        pendingClaims.delete(sessionId);
        return;
      }
      const watching = activeContinuations.get(sessionId);
      if (!watching || watching.clientId !== clientId) return;
      log.info(`hook continuation revoked: the claimed turn never dispatched (${sessionId})`);
      dropContinuation(sessionId, { silent: false, remember: true });
    }) ?? null;
  let accountActive = accountInitiallyActive ?? true;
  const watchActivity = () => registerImActivityProbe(id =>
    running.has(id) || hookInbox.count(id) > 0 || sessionAdmissionChains.has(id) || awaitingPersist.has(id)
      || [...pendingGroupAdmissions.values()].some(({task}) => task.run.sessionId === id));
  let releaseActivity = accountActive ? watchActivity() : undefined;
  let accountGeneration = 0;
  const executing = new Set<Promise<void>>();
  let accountDeactivation: Promise<void> | null = null;

  function isCurrentGeneration(generation: number): boolean {
    return accountActive && generation === accountGeneration;
  }

  function sendForGeneration(
    connectionId: string,
    generation: number,
  ): ((m: HookMessage) => boolean) | undefined {
    return isCurrentGeneration(generation) ? sendFns.get(connectionId) : undefined;
  }

  function ackKey(connectionId: string, requestId: string): string {
    return `${connectionId} ${requestId}`;
  }

  function bindingKey(connectionId: string, externalKey: string): string {
    return `${connectionId}\u0000${externalKey}`;
  }

  function persistTerminalRecord(record: HookTerminalRecord): boolean {
    if (!terminalLedger) return false;
    try {
      if (!terminalLedger.set(record)) {
        log.warn('hook terminal request was not persisted; using in-memory dedupe only');
        return false;
      }
      return true;
    } catch {
      log.warn('hook terminal request persistence threw; using in-memory dedupe only');
      return false;
    }
  }

  function persistTerminal(
    record: Omit<HookTerminalRecord, 'completedAt'>,
    completedAt: number = Date.now(),
  ): boolean {
    return persistTerminalRecord({ ...record, completedAt });
  }

  function markTerminalSent(connectionId: string, requestId: string): boolean {
    if (!terminalLedger) return false;
    try {
      if (!terminalLedger.markSent(connectionId, requestId)) {
        log.warn('hook terminal request stayed pending after a transport send');
        return false;
      }
      return true;
    } catch {
      log.warn('hook terminal request delivery update threw; it will be retried after reconnect');
      return false;
    }
  }

  let mediaDisposed = false;
  const mediaCleanupTimer = mediaStore ? setInterval(() => {
    if (!accountActive) return;
    terminalLedger?.prune?.();
    void mediaStore.prune().catch(() => log.warn('hook media expiry cleanup deferred'));
  }, 60_000) : undefined;
  mediaCleanupTimer?.unref?.();

  function durableTurnEnd(turnEnd: TurnEndPayload, provider?: string): TurnEndPayload {
    if (provider === 'x') return turnEnd;
    const { attachments, ...withoutAttachments } = turnEnd;
    if (turnEnd.status === 'ok' && attachments?.some(a => a.telegramUploadId || a.attachmentUploadId)) {
      const warning = imText('imBot.outboundAttachmentsIncomplete', {
        count: String(attachments.length),
        names: attachments.map(a => a.name || imText('imBot.unnamedAttachment')).join(', '),
      });
      return { ...withoutAttachments, finalText: [turnEnd.finalText, warning].filter(Boolean).join('\n\n') };
    }
    return withoutAttachments;
  }

  function replayManagedTerminal(
    record: HookTerminalRecord,
    send: (message: HookMessage) => boolean,
    publish: (turn: TurnEndPayload) => void,
  ): void {
    if (!record.turnEnd || record.mediaReleased) return;
    if (!record.media?.length) { publish(record.turnEnd); return; }
    if (!mediaStore) return;
    const generation = accountGeneration;
    void mediaStore.restore(record.turnEnd, record.media).then((turn) => {
      if (!isCurrentGeneration(generation) || sendFns.get(record.connectionId) !== send
        || terminalDeliveryExpired(record.completedAt, Date.now())) return;
      if (record.delivery === 'pending'
        && terminalLedger?.get(record.connectionId, record.requestId)?.delivery === 'sent') return;
      if (!turn) {
        markTerminalSent(record.connectionId, record.requestId);
        log.warn('hook media replay cancelled: task or media reference removed');
        return;
      }
      publish(turn);
    }).catch(() => log.warn('hook media restore failed; pending reply retained'));
  }

  function supportsDeliveryAck(connectionId: string): boolean {
    return serverFeatures.get(connectionId)?.includes(HOOK_FEATURE_TURN_DELIVERY) === true;
  }

  function clearPendingDelivery(key: string): void {
    const pending = pendingDeliveryTurnEnds.get(key);
    if (pending?.timer) clearTimeout(pending.timer);
    pendingDeliveryTurnEnds.delete(key);
  }

  function enforcePendingDeliveryLimit(connectionId: string): void {
    const keys = [...pendingDeliveryTurnEnds]
      .filter(([, pending]) => pending.connectionId === connectionId)
      .map(([key]) => key);
    while (keys.length > MAX_PENDING_TURN_ENDS) {
      const oldest = keys.shift();
      if (oldest !== undefined) {
        const evictedRequestId = pendingDeliveryTurnEnds.get(oldest)?.message.payload.requestId;
        clearPendingDelivery(oldest);
        log.warn(
          `turn.end ACK buffer full; oldest result evicted: connectionId=${connectionId} requestId=${evictedRequestId ?? 'unknown'}`,
        );
      }
    }
  }

  function sendPendingDelivery(
    key: string,
    pending: NonNullable<ReturnType<typeof pendingDeliveryTurnEnds.get>>,
    sendOverride?: (m: HookMessage) => boolean,
  ): void {
    if (pendingDeliveryTurnEnds.get(key) !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = null;
    if (terminalDeliveryExpired(pending.completedAt, Date.now())) {
      log.warn(
        `turn.end ACK retry abandoned (past delivery horizon): ${pending.message.payload.requestId}`,
      );
      pendingDeliveryTurnEnds.delete(key);
      return;
    }
    const send = sendOverride ?? sendFns.get(pending.connectionId);
    if (!send || !send(compatibleEnd(pending.connectionId, pending.message))) return;
    pending.attempts += 1;
    const delay = Math.min(
      TURN_DELIVERY_ACK_TIMEOUT_MS * 2 ** Math.min(3, Math.max(0, pending.attempts - 1)),
      TURN_DELIVERY_ACK_MAX_DELAY_MS,
    );
    const timer = setTimeout(() => {
      if (pendingDeliveryTurnEnds.get(key) !== pending) return;
      pending.timer = null;
      log.warn(
        `turn.end ACK timed out; replaying unchanged result: ${pending.message.payload.requestId}`,
      );
      sendPendingDelivery(key, pending);
    }, delay);
    timer.unref?.();
    pending.timer = timer;
  }

  function trackPendingDelivery(
    connectionId: string,
    msg: HookTurnEndMessage,
    completedAt: number,
  ): void {
    const key = ackKey(connectionId, msg.payload.requestId);
    const existing = pendingDeliveryTurnEnds.get(key);
    if (existing !== undefined) {
      sendPendingDelivery(key, existing);
      return;
    }
    const pending = { connectionId, message: msg, attempts: 0, timer: null, completedAt };
    pendingDeliveryTurnEnds.set(key, pending);
    enforcePendingDeliveryLimit(connectionId);
    if (pendingDeliveryTurnEnds.get(key) === pending) sendPendingDelivery(key, pending);
  }

  function compatibleEnd(connectionId: string, message: HookTurnEndMessage): HookTurnEndMessage {
    const { attachments } = message.payload;
    if (uploads.has(connectionId) || !attachments?.some(a => a.telegramUploadId || a.attachmentUploadId)) return message;
    const inline = attachments.filter(a => !a.telegramUploadId && !a.attachmentUploadId);
    const missing = attachments.filter(a => a.telegramUploadId || a.attachmentUploadId);
    const fallback = durableTurnEnd({ ...message.payload, attachments: missing });
    return makeTurnEnd(inline.length ? { ...fallback, attachments: inline } : fallback);
  }

  function sendOrBuffer(
    connectionId: string,
    message: HookTurnEndMessage,
    terminal: Omit<HookTerminalRecord, 'completedAt' | 'delivery'>,
    completedAt: number = Date.now(),
  ): void {
    const durable = persistTerminal({ ...terminal, delivery: 'pending' }, completedAt);
    if (!durable && terminal.media && mediaStore) {
      void mediaStore.release(terminal.media).catch(() => log.warn('hook media cleanup deferred'));
    }
    if (supportsDeliveryAck(connectionId)) {
      trackPendingDelivery(connectionId, message, completedAt);
      return;
    }
    const send = sendFns.get(connectionId);
    if (send && send(compatibleEnd(connectionId, message))) {
      if (durable) {
        if (!markTerminalSent(terminal.connectionId, terminal.requestId)) {
          persistTerminal({ ...terminal, delivery: 'sent' }, completedAt);
        }
      } else {
        persistTerminal({ ...terminal, delivery: 'sent' }, completedAt);
      }
      return;
    }
    const buf = pendingTurnEnds.get(connectionId) ?? [];
    buf.push({ message, terminal, completedAt });
    if (buf.length > MAX_PENDING_TURN_ENDS) buf.shift();
    pendingTurnEnds.set(connectionId, buf);
    log.warn(`turn.end buffered (connection offline): ${connectionId}`);
  }

  function rememberAck(key: string, ack: TaskAckPayload | null): void {
    ackHistory.set(key, ack);
    if (ackHistory.size > MAX_ACK_HISTORY) {
      const oldest = ackHistory.keys().next().value;
      if (oldest !== undefined) ackHistory.delete(oldest);
    }
  }

  function cacheAck(connectionId: string, ack: TaskAckPayload): void {
    const key = ackKey(connectionId, ack.requestId);
    rememberAck(key, ack);
    inflightRequests.delete(key);
  }

  function ackTaskOf(task: PendingTask): AckReactionTask {
    return {
      connectionId: task.connectionId,
      requestId: task.requestId,
      externalKey: task.externalKey,
      triggerMessageId: task.run.source?.im === 'telegram' ? task.run.source.triggerMessageId ?? null : null,
    };
  }

  function reply(
    connectionId: string,
    send: (m: HookMessage) => boolean,
    ack: TaskAckPayload,
  ): void {
    cacheAck(connectionId, ack);
    const delivered = send(makeTaskAck(ack));
    if (ack.result === 'rejected' && delivered) {
      persistTerminal({ connectionId, requestId: ack.requestId, ack, delivery: 'sent' });
    }
  }

  function rejected(requestId: string, reason: TaskRejectReason): TaskAckPayload {
    return { requestId, result: 'rejected', reason, sessionId: null, queuePosition: null };
  }

  function supportsReopen(connectionId: string): boolean {
    return serverFeatures.get(connectionId)?.includes(HOOK_FEATURE_TURN_REOPEN) === true;
  }

  const backgroundResults = createBackgroundResults({
    upload: id => liveUpload(id),
    bindings, runner,
    generation: () => accountGeneration,
    log,
    owned: (sessionId) => [...runningByRequest.values()].some((entry) => entry.sessionId === sessionId && entry.observing)
      || activeContinuations.has(sessionId) || pendingClaims.has(sessionId),
    allowed: (connectionId, dir) => accountActive && dirStillAllowed(connectionId, dir),
    sender: (connectionId) => accountActive && serverFeatures.get(connectionId)?.includes(HOOK_FEATURE_SESSION_RESULT)
      ? sendFns.get(connectionId) : undefined,
    resolveFeishuTarget: deps.resolveFeishuBackgroundTarget
      ? (connectionId, externalKey, sessionId, workingDir) => accountActive
        ? deps.resolveFeishuBackgroundTarget!(connectionId, externalKey, sessionId, workingDir)
        : Promise.resolve(null)
      : undefined,
  });
  const unsubscribeBackgroundResults = deps.subscribeChannelTurn?.((sessionId, dir, phase, source) => {
    if (phase === 'starting') backgroundResults.start(sessionId, dir, source);
    else backgroundResults.cancel(sessionId);
  });

  function dropContinuation(
    sessionId: string,
    opts: { silent?: boolean; remember?: boolean } = {},
  ): void {
    const { silent = false, remember = false } = opts;
    if (!remember) {
      pendingReopens.delete(sessionId);
      pendingClaims.delete(sessionId);
    }
    const watching = activeContinuations.get(sessionId);
    if (!watching) return;
    activeContinuations.delete(sessionId);
    if (!remember) suppressReopenFor = sessionId;
    try {
      watching.cancel(silent, !remember);
    } finally {
      suppressReopenFor = null;
    }
    if (!remember) pendingReopens.delete(sessionId);
  }

  function rememberForReopen(
    sessionId: string,
    entry: Omit<PendingReopen, 'expiresAt'>,
    reopenCapable: boolean,
  ): void {
    if (suppressReopenFor === sessionId) return;
    if (!runner.watchContinuation || !reopenCapable) return;
    pendingReopens.set(sessionId, { ...entry, expiresAt: Date.now() + REOPEN_TTL_MS });
    if (pendingReopens.size > MAX_PENDING_REOPENS) {
      const oldest = pendingReopens.keys().next().value;
      if (oldest !== undefined) pendingReopens.delete(oldest);
    }
  }

  function onUiContinuation(sessionId: string, clientId: string): void {
    const entry = pendingReopens.get(sessionId);
    if (!entry) return;
    if (!runner.watchContinuation) return;
    if (!isCurrentGeneration(entry.accountGeneration)) return;
    if (Date.now() > entry.expiresAt) return;
    if (running.has(sessionId) || activeContinuations.has(sessionId)) return;
    if (!supportsReopen(entry.connectionId)) return;
    pendingClaims.set(sessionId, { clientId, entry });
    if (pendingClaims.size > MAX_PENDING_REOPENS) {
      const oldest = pendingClaims.keys().next().value;
      if (oldest !== undefined) pendingClaims.delete(oldest);
    }
  }

  function beginContinuation(sessionId: string, clientId: string, entry: PendingReopen): void {
    const watch = runner.watchContinuation;
    if (!watch) return;
    if (!isCurrentGeneration(entry.accountGeneration)) return;
    if (running.has(sessionId) || activeContinuations.has(sessionId)) return;
    if (!supportsReopen(entry.connectionId)) return;
    if (!dirStillAllowed(entry.connectionId, entry.workingDir, sessionId)) {
      log.info(
        `hook continuation skipped: the session directory is no longer authorized (reopenOf=${entry.requestId})`,
      );
      return;
    }
    const requestId = randomUUID();
    const requestKey = ackKey(entry.connectionId, requestId);
    const messageLifecycle = telegramLegacyLifecycle(
      entry.connectionId,
      requestId,
      entry.source,
    );
    const turnCarrier = createTurnCarrier(
      entry.connectionId,
      requestId,
      entry.externalKey,
      entry.accountGeneration,
      entry.source,
    );
    let claimed = false;
    let settledEarly = false;
    let revoked = false;
    let denyRemember = false;
    let handle: NonNullable<ReturnType<typeof activeContinuations.get>> | null = null;
    const detach = (): void => {
      settledEarly = true;
      if (handle && activeContinuations.get(sessionId) === handle) {
        activeContinuations.delete(sessionId);
      }
    };
    const cleanup = (): void => {
      runningByRequest.delete(requestKey);
      cancelRequested.delete(requestKey);
      turnCarrier?.close();
      detach();
    };
    const cancelWatch = watch({
      sessionId,
      workingDir: entry.workingDir,
      uploadAttachment: liveUpload(entry.connectionId),
      ...(entry.source ? { source: entry.source } : {}),
      laneKind: deriveLaneKind(entry.externalKey),
      isDirAuthorized: (dir) => dirStillAllowed(entry.connectionId, dir, sessionId),
      onClaim: () => {
        if (revoked || !isCurrentGeneration(entry.accountGeneration)) return;
        const send = sendFns.get(entry.connectionId);
        claimed =
          send?.(
            makeTurnReopen({
              requestId,
              reopenOf: entry.requestId,
              externalKey: entry.externalKey,
              sessionId,
            }),
          ) === true;
        if (!claimed) {
          log.warn(
            `hook continuation claim frame not sent; keeping the pending reopen (${sessionId})`,
          );
          revoked = true;
          return;
        }
        pendingReopens.delete(sessionId);
        runningByRequest.set(requestKey, { sessionId, connectionId: entry.connectionId });
      },
      onProgress: (text, meta) => {
        if (revoked || !claimed || settledEarly || !isCurrentGeneration(entry.accountGeneration)) return;
        if (messageLifecycle && !messageLifecycle.acceptProgress()) return;
        const send = sendFns.get(entry.connectionId);
        if (send) send(makeTurnProgress({ requestId, text }));
        turnCarrier?.update(text, meta);
      },
      onSettling: detach,
      onEnd: (outcome) => {
        void (async () => {
        const wasCancelled = cancelRequested.has(requestKey);
        const status: 'ok' | 'error' | 'cancelled' = wasCancelled ? 'cancelled' : outcome.status;
        let clientFinal: TurnEndClientFinal | null = null;
        try {
          if (turnCarrier && !revoked && claimed && isCurrentGeneration(entry.accountGeneration)) {
            clientFinal = await turnCarrier?.publishFinal({
              status,
              finalText: outcome.finalText,
              ...(outcome.attachments !== undefined && outcome.attachments.length > 0
                ? { attachments: outcome.attachments }
                : {}),
              ...(outcome.process ? { process: outcome.process } : {}),
            }) ?? null;
            if (!clientFinal) turnCarrier?.finish();
          }
        } catch (err) {
          log.warn(
            'hook continuation client final failed; falling back to turn.end: ' +
              (err instanceof Error ? err.message : String(err)),
          );
        } finally {
          cleanup();
        }
        if (revoked || !claimed || !isCurrentGeneration(entry.accountGeneration)) return;
        const isError = status === 'error';
        const finalIntent = messageLifecycle?.beginFinal() ?? null;
        const send = sendFns.get(entry.connectionId);
        const delivered =
          send?.(
            makeTurnEnd({
              requestId,
              externalKey: entry.externalKey,
              sessionId,
              status,
              finalText: outcome.finalText,
              errorMessage: isError ? outcome.errorMessage || 'unknown error' : null,
              usage: { durationMs: outcome.durationMs },
              ...(outcome.attachments !== undefined && outcome.attachments.length > 0
                ? { attachments: outcome.attachments }
                : {}),
              ...(clientFinal ? { clientFinal } : {}),
            }),
          ) === true;
        if (!delivered) {
          if (messageLifecycle && finalIntent) messageLifecycle.markFinalFailed(finalIntent);
          log.warn(`hook continuation turn.end dropped (connection offline): ${requestId}`);
          return;
        }
        if (messageLifecycle && finalIntent) {
          messageLifecycle.markFinalSent(finalIntent);
          if (messageLifecycle.beginCleanup()) messageLifecycle.finishCleanup();
        }
        if (isError && !denyRemember) {
          rememberForReopen(
            sessionId,
            {
              connectionId: entry.connectionId,
              requestId,
              externalKey: entry.externalKey,
              workingDir: entry.workingDir,
              ...(entry.source ? { source: entry.source } : {}),
              ...(entry.replacementOfSessionId
                ? { replacementOfSessionId: entry.replacementOfSessionId }
                : {}),
              ...(entry.replacementPrompt ? { replacementPrompt: entry.replacementPrompt } : {}),
              accountGeneration: entry.accountGeneration,
            },
            true,
          );
        }
        })();
      },
      onAbandon: () => {
        cleanup();
      },
    });
    if (revoked) {
      cancelWatch();
      return;
    }
    if (!settledEarly) {
      handle = {
        connectionId: entry.connectionId,
        clientId,
        isClaimed: () => claimed,
        cancel: (silent: boolean, noRemember: boolean) => {
          if (silent) {
            revoked = true;
            turnCarrier?.close();
          }
          if (noRemember) denyRemember = true;
          cancelWatch();
        },
      };
      activeContinuations.set(sessionId, handle);
    }
  }

  async function execute(task: PendingTask): Promise<void> {
    const sessionId = task.run.sessionId;
    const requestKey = ackKey(task.connectionId, task.requestId);
    if (!isCurrentGeneration(task.accountGeneration)) {
      running.delete(sessionId);
      return;
    }
    const pendingGroupAdmission = task.commitContextCursor
      ? { task, accepted: false, cancelled: false }
      : null;
    if (pendingGroupAdmission) pendingGroupAdmissions.set(requestKey, pendingGroupAdmission);
    dropContinuation(sessionId, { silent: false, remember: false });
    const runningEntry = {
      sessionId, connectionId: task.connectionId, ack: task.ack, observing: true, relayAbort: new AbortController(), cancelAbort: new AbortController(), relayInFlight: false,
    };
    runningByRequest.set(requestKey, runningEntry);
    if (task.durable) {
      let claimed = false;
      const retryDelay = abortableSleep(runningEntry.cancelAbort.signal);
      let retryMs = 250;
      while (!runningEntry.cancelAbort.signal.aborted && isCurrentGeneration(task.accountGeneration)) {
        try { task.durable.assertCurrent?.(); }
        catch { break; }
        try {
          claimed = await task.durable.claim();
          break;
        } catch {
          log.warn('hook inbox claim unavailable; retrying');
          await retryDelay(retryMs);
          retryMs = Math.min(retryMs * 2, 10_000);
        }
      }
      if (!claimed || runningEntry.cancelAbort.signal.aborted || !isCurrentGeneration(task.accountGeneration)) {
        runningByRequest.delete(requestKey);
        pendingGroupAdmissions.delete(requestKey);
        running.delete(sessionId);
        cancelRequested.delete(requestKey);
        if (!mediaDisposed && runningEntry.cancelAbort.signal.aborted && isCurrentGeneration(task.accountGeneration)) {
          finishTaskAsCancelled(task);
        } else {
          ackHistory.delete(requestKey);
        }
        if (!mediaDisposed && isCurrentGeneration(task.accountGeneration)) drainQueue(sessionId, task, !task.run.isNew);
        return;
      }
    }
    const messageLifecycle = telegramLegacyLifecycle(
      task.connectionId,
      task.requestId,
      task.run.source,
    );
    const turnCarrier = createTurnCarrier(
      task.connectionId,
      task.requestId,
      task.externalKey,
      task.accountGeneration,
      task.run.source,
    );

    const onProgress = (text: string, meta?: TurnProgressMeta): void => {
      if (!isCurrentGeneration(task.accountGeneration)) return;
      if (messageLifecycle && !messageLifecycle.acceptProgress()) return;
      const send = sendFns.get(task.connectionId);
      if (send) send(makeTurnProgress({ requestId: task.requestId, text }));
      turnCarrier?.update(text, meta);
    };
    const legacyCards: OfficialTelegramCardPublisherDeps['legacy'] = {
      open(card) {
        const send = sendForGeneration(task.connectionId, task.accountGeneration);
        if (send) send(makeInteractionRequest({ requestId: task.requestId, ...card }));
      },
      close(interactionId, reason) {
        const send = sendForGeneration(task.connectionId, task.accountGeneration);
        if (send) {
          send(makeInteractionCancel({ requestId: task.requestId, interactionId, reason }));
        }
      },
    };
    const cards = messageLifecycle
      ? telegramCardPublisher(
          task.connectionId,
          task.requestId,
          task.externalKey,
          task.accountGeneration,
          legacyCards,
        )
      : null;
    const onInteraction = (card: {
      interactionId: string;
      kind: string;
      title: string;
      body: string;
      buttons: InteractionButton[];
    }): void => {
      if (!isCurrentGeneration(task.accountGeneration)) return;
      (cards ?? legacyCards).open(card);
    };
    const onInteractionCancel = (interactionId: string, reason: string): void => {
      if (!isCurrentGeneration(task.accountGeneration)) return;
      (cards ?? legacyCards).close(interactionId, reason);
    };

    const isDirectMessage = deriveLaneKind(task.externalKey) === 'dm';
    const groupOwnerName = isDirectMessage
      ? null
      : (resolveOwnerDisplayName?.(task.connectionId, task.externalKey) ?? null);
    const notices = task.run.source?.im === 'telegram'
      && telegramOpsNegotiated(task.connectionId, HOOK_FEATURE_TELEGRAM_QUESTION_OPS) === true
      ? createTelegramNoticePublisher({
          connectionId: task.connectionId, requestId: task.requestId, externalKey: task.externalKey,
          directMessage: isDirectMessage,
          ownerName: groupOwnerName,
          ...(getLocale ? { locale: getLocale() } : {}),
          router: telegramOpRouter,
          register: (id, click) => {
            questionActions.set(id, { connectionId: task.connectionId,
              requestId: task.requestId, generation: task.accountGeneration, click });
            return () => { questionActions.delete(id); };
          },
          getSend: () => {
            if (!isCurrentGeneration(task.accountGeneration)
              || !dirStillAllowed(task.connectionId, task.run.workingDir, task.run.sessionId)
              || telegramOpsNegotiated(task.connectionId, HOOK_FEATURE_TELEGRAM_QUESTION_OPS) !== true) return undefined;
            return sendForGeneration(task.connectionId, task.accountGeneration);
          },
        })
      : (['slack', 'feishu', 'lark'].includes(task.run.source?.im ?? '')
        && serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_IM_QUESTIONS))
        ? createHookQuestionPublisher({ requestId: task.requestId,
            sequential: task.run.source?.im === 'feishu' || task.run.source?.im === 'lark',
            log,
            register: (id, click) => {
              questionActions.set(id, { connectionId: task.connectionId, requestId: task.requestId,
                generation: task.accountGeneration, click });
              return () => { questionActions.delete(id); };
            },
            send: frame => {
              if (!isCurrentGeneration(task.accountGeneration)
                || !dirStillAllowed(task.connectionId, task.run.workingDir, task.run.sessionId)
                || !serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_IM_QUESTIONS)) return false;
              return sendForGeneration(task.connectionId, task.accountGeneration)?.(frame) ?? false;
            },
          }) : null;

    let outcome: HookRunOutcome;
    let runnerThrew = false;
    let sessionPersisted = !task.run.isNew;
    let cancelledBeforeRun = false;
    let providerAccepted = false;
    if (task.pendingWorktree) {
      const { baseDir, handle } = task.pendingWorktree;
      handle.rebindSignal(runningEntry.cancelAbort.signal);
      let lastNotice = formatWorktreeProgressNotice();
      let lastNoticeAt = Date.now();
      onProgress(lastNotice);
      handle.setProgressListener((progress) => {
        const notice = formatWorktreeProgressNotice(progress);
        const now = Date.now();
        if (
          notice !== lastNotice &&
          (now - lastNoticeAt >= WORKTREE_PROGRESS_THROTTLE_MS || progress.percent === 100)
        ) {
          lastNotice = notice;
          lastNoticeAt = now;
          onProgress(notice);
        }
      });
      const prep = await handle.promise;
      handle.setProgressListener(null);
      if (!isCurrentGeneration(task.accountGeneration)) {
        if (prep.ok) void prep.cleanup().catch(() => undefined);
        runningByRequest.delete(requestKey);
        pendingGroupAdmissions.delete(requestKey);
        turnCarrier?.close();
        cancelRequested.delete(requestKey);
        running.delete(sessionId);
        return;
      }
      if (cancelRequested.has(requestKey)) {
        if (prep.ok) void prep.cleanup().catch(() => undefined);
        cancelledBeforeRun = true;
      } else if (prep.ok && prep.sessionId === sessionId && isPathWithin(baseDir, prep.path)) {
        task.run.workingDir = prep.path;
        task.cleanupWorktree = prep.cleanup;
        awaitingPersist.set(sessionId, prep.path);
        for (const { task: queuedTask } of hookInbox.pending(sessionId)) {
          queuedTask.run.workingDir = prep.path;
        }
        log.info(`hook session ${sessionId} gets dedicated worktree: ${prep.path}`);
      } else {
        const why = prep.ok
          ? prep.sessionId !== sessionId
            ? `worktree session mismatch (${prep.sessionId} !== ${sessionId})`
            : `worktree ${prep.path} escapes workspace dir ${baseDir} (alias maps to a repo subdirectory?)`
          : prep.message;
        log.warn(`worktree unavailable, falling back to shared workspace dir: ${why}`);
        if (prep.ok) void prep.cleanup().catch(() => undefined);
      }
    }
    const guardDir = task.run.workingDir || null;
    if (cancelledBeforeRun) {
      outcome = {
        status: 'error',
        finalText: '',
        errorMessage: null,
        durationMs: 0,
      };
    } else if (guardDir !== null && !dirStillAllowed(task.connectionId, guardDir, task.run.sessionId)) {
      log.info(
        `hook task ${task.requestId} aborted before execution: its directory is no longer authorized`,
      );
      if (task.cleanupWorktree) void task.cleanupWorktree().catch(() => undefined);
      outcome = {
        status: 'error',
        finalText: '',
        errorMessage: imText('imBot.text.hook.dispatch.dirUnmapped'),
        durationMs: 0,
      };
    } else {
      sessionPersisted = true;
      try {
        task.durable?.assertCurrent?.();
        const projectAccess = await accessFor(task.run, task.accountGeneration, runningEntry.cancelAbort.signal, onProgress);
        task.durable?.assertCurrent?.();
        const feishuGroup = task.run.source?.feishuGroup;
        const read = task.run.source?.im === 'telegram' ? uploads.get(task.connectionId)?.download : undefined;
        outcome = await runner.run({
          ...task.run,
          ...(read ? { telegramDownload: { requestId: task.requestId, read } } : {}),
          ...(projectAccess ? { projectAccess } : {}),
          ...(task.durable?.assertCurrent ? { assertInputCurrent: task.durable.assertCurrent } : {}),
          ...(task.durable?.inputClientId ? { inputClientId: task.durable.inputClientId } : {}),
          ...(task.durable?.sealClaim ? { beforeInputProviderStart: async () => {
            if (!await task.durable!.sealClaim!()) throw new Error('Hook inbox reservation no longer current');
          } } : {}),
          ...(feishuGroup?.replyInThread === true
            ? { feishuPlacementRequestId: task.requestId } : {}),
          ...(task.run.attachments?.length ? { attachmentPreparationKey: task } : {}),
          ...xVideoRelayOption(task, runningEntry),
          uploadAttachment: liveUpload(task.connectionId),
          isCancelRequested: () => cancelRequested.has(requestKey),
          cancelSignal: runningEntry.cancelAbort.signal,
          onTurnTerminal: () => { runningEntry.observing = false; },
          onProgress,
          ...(task.run.source?.im === 'telegram' ? {
            onRuntimeRecovery: (text: string): Promise<boolean> => {
              if (!isCurrentGeneration(task.accountGeneration)
                || !dirStillAllowed(task.connectionId, task.run.workingDir, task.run.sessionId)
                || !serverFeatures.get(task.connectionId)?.includes(HOOK_FEATURE_MESSAGE_OPS)) {
                return Promise.resolve(false);
              }
              const send = sendFns.get(task.connectionId);
              if (!send) return Promise.resolve(false);
              const opId = randomUUID();
              return new Promise<boolean>((resolve) => {
                const settle = (delivered: boolean): void => {
                  clearTimeout(timer);
                  recoveryDeliveries.delete(opId);
                  resolve(delivered);
                };
                const timer = setTimeout(() => settle(false), 10_000);
                timer.unref?.();
                recoveryDeliveries.set(opId, settle);
                try {
                  const outboundText = groupOwnerName
                    ? appendTelegramGroupPlainSignature(text, groupOwnerName, getLocale?.())
                    : text;
                  if (!send(makeMessageOp({ opId,
                    scope: { externalKey: task.run.origin.externalKey },
                    action: { kind: 'send', text: outboundText, tier: 'plain' },
                  }))) settle(false);
                } catch { settle(false); }
              });
            },
          } : {}),
          ...(notices ? { onQuestion: notices.open } : {}),
          onInteraction,
          onInteractionCancel,
          onProviderAccepted: async () => {
            providerAccepted = true;
            if (!task.commitContextCursor || pendingGroupAdmission?.cancelled) return;
            if (pendingGroupAdmission) pendingGroupAdmission.accepted = true;
            await commitTaskContextCursor(task);
          },
          isDirAuthorized: (dir) => dirStillAllowed(task.connectionId, dir, task.run.sessionId),
        });
      } catch (err) {
        runnerThrew = true;
        outcome = isSessionRunningError(err)
          ? sessionBusyBeforeDispatchOutcome(0)
          : {
              status: 'error',
              finalText: '',
              errorMessage: err instanceof Error ? err.message : String(err),
              durationMs: 0,
            };
      }
    }
    runningByRequest.delete(requestKey);
    pendingGroupAdmissions.delete(requestKey);
    if (!isCurrentGeneration(task.accountGeneration)) {
      turnCarrier?.close();
      cancelRequested.delete(requestKey);
      running.delete(sessionId);
      return;
    }
    if (
      outcome.errorReason === HOOK_SESSION_BUSY_BEFORE_DISPATCH &&
      !providerAccepted &&
      !task.run.isNew &&
      !cancelRequested.has(requestKey) &&
      (task.sessionBusyDeferrals ?? 0) < MAX_SESSION_BUSY_DEFERRALS
    ) {
      turnCarrier?.close();
      waitForIdleSession(task);
      return;
    }
    if (outcome.errorReason === HOOK_SESSION_BUSY_BEFORE_DISPATCH) {
      log.warn(
        `hook task ${task.requestId} gave up waiting for session ${sessionId}: still busy after ${task.sessionBusyDeferrals ?? 0} attempts`,
      );
    }
    const wasCancelled = cancelRequested.delete(requestKey);
    if (task.durable?.needsSeal && !wasCancelled) {
      let sealed = false;
      try { sealed = await task.durable.sealClaim?.() === true; } catch { log.warn('hook inbox terminal reservation unavailable'); }
      if (!sealed) {
        turnCarrier?.close();
        await notices?.drain();
        running.delete(sessionId);
        ackHistory.delete(requestKey);
        if (isCurrentGeneration(task.accountGeneration)) drainQueue(sessionId, task, sessionPersisted);
        return;
      }
    }
    let closedByArchiveOrDelete = false;
    if (
      !wasCancelled &&
      outcome.status === 'error' &&
      outcome.errorMessage?.startsWith(SESSION_CLOSED_MID_TURN_MESSAGE)
    ) {
      try {
        const info = await runner.inspect(sessionId);
        if (!info || !info.usable) {
          closedByArchiveOrDelete = true;
        }
      } catch {
      }
    }
    const status: 'ok' | 'error' | 'cancelled' =
      wasCancelled || closedByArchiveOrDelete ? 'cancelled' : outcome.status;
    const isError = status === 'error';
    if (isError) {
      log.warn(
        `hook task ${task.requestId} failed: im=${task.run.source?.im ?? 'none'} via=${runnerThrew ? 'throw' : 'outcome'} reason=${hookFailureReasonForLog(outcome.errorMessage, outcome.errorReason)}`,
      );
    }
    let turnEnd: TurnEndPayload = {
      requestId: task.requestId,
      externalKey: task.externalKey,
      sessionId,
      status,
      finalText: outcome.finalText,
      errorMessage: isError ? outcome.errorMessage || 'unknown error' : null,
      usage: { durationMs: outcome.durationMs },
      ...(outcome.attachments !== undefined && outcome.attachments.length > 0
        ? { attachments: outcome.attachments }
        : {}),
      ...(outcome.xMediaIds?.length ? { xMediaIds: outcome.xMediaIds } : {}),
    };
    if (status === 'cancelled' && failedCancellations.has(requestKey)
      && !await awaitCancellationPersistence(task.connectionId, task.requestId, task.accountGeneration)) {
      turnCarrier?.close();
      await notices?.drain();
      running.delete(sessionId);
      if (isCurrentGeneration(task.accountGeneration)) drainQueue(sessionId, task, sessionPersisted);
      return;
    }
    if (status === 'cancelled' && task.durable) {
      const persisted = !terminalLedger || persistTerminal({ connectionId: task.connectionId, requestId: task.requestId,
        ack: task.ack, turnEnd: durableTurnEnd(turnEnd, task.run.source?.im), delivery: 'pending' });
      if (!persisted || !await settleDurable(task.durable, task.accountGeneration)) {
        turnCarrier?.close();
        await notices?.drain();
        running.delete(sessionId);
        if (isCurrentGeneration(task.accountGeneration)) drainQueue(sessionId, task, sessionPersisted);
        return;
      }
    }
    const finalIntent = messageLifecycle?.beginFinal() ?? null;
    await notices?.drain();
    const terminalRecord = {
      connectionId: task.connectionId,
      requestId: task.requestId,
      ack: task.ack,
    };
    let persistedBeforePublish = false;
    const publishingKey = ackKey(task.connectionId, task.requestId);
    if (turnCarrier) {
      const clientFinal = await turnCarrier.publishFinal(
        {
          status,
          finalText: turnEnd.finalText,
          attachments: turnEnd.attachments,
          ...(outcome.process ? { process: outcome.process } : {}),
        },
        () => {
          persistedBeforePublish = persistTerminal({
            ...terminalRecord,
            turnEnd: durableTurnEnd(turnEnd, task.run.source?.im),
            delivery: 'pending',
          });
          const durable = persistedBeforePublish || !terminalLedger;
          if (durable) publishingClientFinals.add(publishingKey);
          return durable;
        },
      );
      if (clientFinal) turnEnd = { ...turnEnd, clientFinal };
    }
    await cards?.drain();
    if (!isCurrentGeneration(task.accountGeneration)) {
      if (persistedBeforePublish) markTerminalSent(task.connectionId, task.requestId);
      publishingClientFinals.delete(publishingKey);
      running.delete(sessionId);
      return;
    }
    const terminalCompletedAt = Date.now();
    let durableTurn = durableTurnEnd(turnEnd, task.run.source?.im);
    let media: HookTerminalRecord['media'];
    if (task.run.source?.im === 'x' && turnEnd.attachments?.length && mediaStore) {
      try {
        media = await mediaStore.prepare(turnEnd, () => {
          if (mediaDisposed || !isCurrentGeneration(task.accountGeneration)) throw new Error('hook owner changed');
        });
        const { attachments: _attachments, ...textOnly } = turnEnd;
        durableTurn = textOnly;
      } catch {
        log.warn('hook media staging failed; complete reply retained in memory');
      }
      if (mediaDisposed || !isCurrentGeneration(task.accountGeneration)) {
        if (media) void mediaStore.release(media).catch(() => {});
        running.delete(sessionId);
        return;
      }
    }
    sendOrBuffer(task.connectionId, makeTurnEnd(turnEnd), {
      ...terminalRecord,
      turnEnd: durableTurn,
      ...(media ? { media } : {}),
    }, terminalCompletedAt);
    publishingClientFinals.delete(publishingKey);
    if (task.durable && status !== 'cancelled') void settleDurable(task.durable);
    if (messageLifecycle && finalIntent) {
      messageLifecycle.markFinalSent(finalIntent);
      if (messageLifecycle.beginCleanup()) messageLifecycle.finishCleanup();
    }
    ackReactions.onFinished(
      ackTaskOf(task),
      status,
      sendFns.get(task.connectionId) ?? OFFLINE_SEND,
    );
    running.delete(sessionId);
    if (isError) {
      rememberForReopen(
        sessionId,
        {
          connectionId: task.connectionId,
          requestId: task.requestId,
          externalKey: task.externalKey,
          workingDir: task.run.workingDir,
          ...(task.run.source ? { source: task.run.source } : {}),
          ...(task.run.replacementOfSessionId
            ? { replacementOfSessionId: task.run.replacementOfSessionId }
            : {}),
          ...(task.run.replacementPrompt
            ? { replacementPrompt: task.run.replacementPrompt }
            : {}),
          accountGeneration: task.accountGeneration,
        },
        task.reopenCapable,
      );
    }
    drainQueue(sessionId, task, sessionPersisted);
  }

  function drainQueue(sessionId: string, task?: PendingTask, sessionPersisted = true): void {
    const started = hookInbox.takeNext(sessionId, ({ task: next }) => {
      if (task?.run.isNew && !sessionPersisted) {
        const baseDir = task.pendingWorktree?.baseDir ?? task.run.workingDir;
        next.run = {
          ...next.run,
          isNew: true,
          workingDir: baseDir,
          title: next.run.title ?? task.run.title,
          ...(next.run.topicNaming || task.run.topicNaming
            ? { topicNaming: next.run.topicNaming ?? task.run.topicNaming }
            : {}),
          ...(next.run.workspaceKind || task.run.workspaceKind
            ? { workspaceKind: next.run.workspaceKind ?? task.run.workspaceKind }
            : {}),
          ...(next.run.workspaceAlias || task.run.workspaceAlias
            ? { workspaceAlias: next.run.workspaceAlias ?? task.run.workspaceAlias }
            : {}),
        };
        if (prepareWorktree && task.pendingWorktree && baseDir) {
          next.pendingWorktree = {
            baseDir,
            handle: startWorktreePreparation(baseDir, sessionId),
          };
        }
        awaitingPersist.set(sessionId, baseDir);
      } else if (task) {
        awaitingPersist.delete(sessionId);
      }
      if (runner.isBusy(sessionId)) {
        enqueueHookTask(next, true);
        hookInbox.wakeAfterDelay(sessionId);
      } else {
        running.add(sessionId);
        startExecution(next);
      }
    });
    if (!started && task) {
      if (
        task.run.isNew &&
        !sessionPersisted &&
        bindings.get(task.connectionId, task.externalKey) === sessionId
      ) {
        bindings.remove(task.connectionId, task.externalKey);
      }
      awaitingPersist.delete(sessionId);
    }
  }

  async function accessFor(
    run: HookRunRequest, generation: number, signal?: AbortSignal, onProgress?: HookRunRequest['onProgress'],
  ): Promise<HookProjectAccess | undefined> {
    if (!deps.onDemandWorktree || !prepareWorktree || run.companionBotId || run.workspaceKind === 'dialogue') return;
    const { connectionId, externalKey } = run.origin;
    const root = run.workingDir;
    const configured = () => Object.values(getConnection(connectionId)?.workspaces ?? {})
      .some(candidate => worktreeChainKey(candidate) === worktreeChainKey(root));
    if (!configured() || !await isHookGitProject(root)) {
      if (run.requiresProjectAccess) throw new Error(imText('imBot.text.hook.dispatch.dirUnmapped'));
      return;
    }
    const assertCurrent = () => {
      if (signal?.aborted || !isCurrentGeneration(generation) || !configured()
        || !dirStillAllowed(connectionId, root, run.sessionId)
        || bindings.get(connectionId, externalKey) !== run.sessionId) {
        throw new Error(imText('imBot.text.hook.dispatch.dirUnmapped'));
      }
    };
    assertCurrent();
    return {
      root, assertCurrent,
      async scratch() {
        assertCurrent();
        if (!dialogue) throw new Error(imText('imBot.text.hook.dispatch.dirUnmapped'));
        const directory = await dialogue.allocateDir(run.sessionId);
        assertCurrent();
        return directory;
      },
      async prepare() {
        assertCurrent();
        onProgress?.(formatWorktreeProgressNotice());
        let last = Date.now();
        const prepared = await prepareWorktreeSerial(root, {
          sessionId: run.sessionId, signal,
          onProgress: progress => {
            if (signal?.aborted || !isCurrentGeneration(generation) || Date.now() - last < WORKTREE_PROGRESS_THROTTLE_MS) return;
            last = Date.now();
            onProgress?.(formatWorktreeProgressNotice(progress));
          },
        });
        if (!prepared.ok) {
          assertCurrent();
          log.warn(`hook on-demand worktree preparation failed (${run.sessionId}): ${prepared.message}`);
          throw new Error(imText('imBot.text.hook.dispatch.worktreeRetry'));
        }
        try {
          assertCurrent();
          if (prepared.sessionId !== run.sessionId || !isPathWithin(root, prepared.path)
            || worktreeChainKey(prepared.path) === worktreeChainKey(root)) {
            throw new Error(imText('imBot.text.hook.dispatch.dirUnmapped'));
          }
          return prepared;
        } catch (error) {
          await prepared.cleanup().catch(() => undefined);
          throw error;
        }
      },
      activated(directory) {
        run.workingDir = directory;
        delete run.requiresProjectAccess;
        if (awaitingPersist.has(run.sessionId)) awaitingPersist.set(run.sessionId, directory);
        for (const { task: queued } of hookInbox.pending(run.sessionId)) {
          queued.run.workingDir = directory;
          delete queued.run.requiresProjectAccess;
        }
      },
    };
  }

  function dirStillAllowed(connectionId: string, dir: string, sessionId?: string): boolean {
    const config = getConnection(connectionId);
    if (!config || !config.enabled) return false;
    const companion = sessionId ? companionTargets.get(sessionId) : undefined;
    if (config.companionBotId || companion) {
      return !!companion && companion.connectionId === connectionId
        && companion.botId === config.companionBotId && path.resolve(companion.workingDir) === path.resolve(dir);
    }
    if (Object.values(config.workspaces).some((root) => isPathWithin(root, dir))) return true;
    return dialogue !== undefined && (dialogue.rootDirs?.() ?? [dialogue.rootDir()])
      .some((root) => isPathWithin(root, dir));
  }

  function startExecution(task: PendingTask): void {
    if (!task.sessionBusyDeferrals) {
      ackReactions.onStarted(ackTaskOf(task), sendFns.get(task.connectionId) ?? OFFLINE_SEND);
    }
    const promise = execute(task);
    executing.add(promise);
    void promise.finally(() => executing.delete(promise));
  }

  function enqueueHookTask(task: PendingTask, front = false): void {
    hookInbox.enqueue({
      sessionId: task.run.sessionId,
      clientId: ackKey(task.connectionId, task.requestId),
      task,
      isCurrent: () => isCurrentGeneration(task.accountGeneration),
    }, front);
  }

  function waitForIdleSession(task: PendingTask): void {
    const sessionId = task.run.sessionId;
    task.sessionBusyDeferrals = (task.sessionBusyDeferrals ?? 0) + 1;
    running.delete(sessionId);
    enqueueHookTask(task, true);
    hookInbox.wakeAfterDelay(sessionId);
    log.info(
      `hook task ${task.requestId} waits for busy session ${sessionId} (attempt ${task.sessionBusyDeferrals}/${MAX_SESSION_BUSY_DEFERRALS})`,
    );
  }

  async function commitTaskContextCursor(
    task: Pick<PendingTask, 'requestId' | 'commitContextCursor'>,
  ): Promise<void> {
    if (!task.commitContextCursor) return;
    try {
      await task.commitContextCursor();
    } catch (error) {
      log.warn(
        `group context cursor commit failed after provider acceptance: requestId=${task.requestId} error=${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  async function settleDurable(ticket: HookInboxTicket, generation = accountGeneration): Promise<boolean> {
    let delay = 250;
    while (!mediaDisposed && isCurrentGeneration(generation)) {
      if (ticket.source && ticket.messageId && cancellationStatus(ticket.source, ticket.messageId) === 'unavailable') return false;
      try {
        const settled = await ticket.settle();
        if (!settled) log.warn('hook inbox settlement no longer current');
        return settled && isCurrentGeneration(generation) && !mediaDisposed;
      } catch {
        log.warn('hook inbox settlement unavailable; retrying');
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, delay);
          timer.unref?.();
        });
        delay = Math.min(delay * 2, 10_000);
      }
    }
    return false;
  }

  async function finishTaskAsCancelled(task: PendingTask): Promise<void> {
    if (task.pendingWorktree) {
      task.pendingWorktree.handle.abort(new Error('hook task cancelled'));
      void task.pendingWorktree.handle.promise.then((late) => {
        if (late.ok) void late.cleanup().catch(() => undefined);
      });
    }
    if (failedCancellations.has(ackKey(task.connectionId, task.requestId))
      && !await awaitCancellationPersistence(task.connectionId, task.requestId, task.accountGeneration)) return;
    const turnEnd: TurnEndPayload = {
      requestId: task.requestId,
      externalKey: task.externalKey,
      sessionId: task.run.sessionId,
      status: 'cancelled',
      finalText: '',
      errorMessage: null,
      usage: { durationMs: null },
    };
    const terminal = { connectionId: task.connectionId, requestId: task.requestId,
      ack: task.ack, turnEnd: durableTurnEnd(turnEnd) };
    if (task.durable && terminalLedger && !persistTerminal({ ...terminal, delivery: 'pending' })) return;
    if (task.durable && !await settleDurable(task.durable, task.accountGeneration)) return;
    sendOrBuffer(task.connectionId, makeTurnEnd(turnEnd), terminal);
    ackReactions.onFinished(
      ackTaskOf(task),
      'cancelled',
      sendFns.get(task.connectionId) ?? OFFLINE_SEND,
    );
  }

  async function resolveTarget(
    connectionId: string,
    config: HookConnectionConfig,
    payload: TaskDispatchPayload,
    generation: number,
    signal?: AbortSignal,
    allowDeferredWorktree = false,
    expectedTarget?: HookInboxTicket['expectedTarget'],
  ): Promise<
    | {
        run: HookRunRequest;
        cleanupWorktree?: () => Promise<void>;
        pendingWorktree?: PendingTask['pendingWorktree'];
      }
    | { reject: TaskRejectReason }
    | { cancelled: true }
  > {
    const agentKind = payload.options?.agentKind ?? null;
    const model = payload.options?.model ?? null;
    const effort = payload.options?.effort ?? null;
    const permissionMode = payload.options?.permissionMode ?? null;
    const origin = {
      connectionId,
      connectionName: config.name,
      externalKey: payload.externalKey,
    };
    if (config.companionBotId) {
      const provider = connectionId.split(':').at(-1) ?? '';
      if (!COMPANION_PROVIDERS.has(provider) || payload.source?.im !== provider || !deps.resolveCompanionTarget) {
        return { reject: 'disabled' };
      }
      const target = await deps.resolveCompanionTarget(config.companionBotId, payload.externalKey, payload.source.userText, provider);
      if (signal?.aborted) return { cancelled: true };
      if (!isCurrentGeneration(generation)
        || getConnection(connectionId)?.companionBotId !== config.companionBotId) {
        return { reject: 'disabled' };
      }
      if (expectedTarget && target.sessionId !== expectedTarget.sessionId) return { reject: 'session_not_found' };
      companionTargets.set(target.sessionId, { connectionId, botId: config.companionBotId, workingDir: target.workingDir });
      if (provider !== 'feishu' || bindings.get(connectionId, payload.externalKey) !== target.sessionId)
        bindings.set(connectionId, payload.externalKey, target.sessionId);
      return { run: {
        sessionId: target.sessionId, workingDir: target.workingDir, companionBotId: config.companionBotId, isNew: false,
        ...(target.initialTopicTitle ? { topicNaming: { initialTitle: target.initialTopicTitle, channel: COMPANION_TOPIC_CHANNEL[provider] ?? provider } } : {}),
        agentKind: null, model: null, effort: null, permissionMode: null,
        title: null, prompt: payload.prompt, attachments: payload.attachments, origin,
      } };
    }
    const inWhitelistNow = (dir: string | null): boolean =>
      dir !== null &&
      Object.values(getConnection(connectionId)?.workspaces ?? config.workspaces).some((base) =>
        isPathWithin(base, dir),
      );
    const inDialogueRoot = (dir: string | null): boolean =>
      dir !== null && dialogue !== undefined && (dialogue.rootDirs?.() ?? [dialogue.rootDir()])
        .some((root) => isPathWithin(root, dir));
    const workspaceAliasFor = (dir: string): { workspaceAlias?: string } => {
      if (inDialogueRoot(dir)) return { workspaceAlias: HOOK_CHAT_WORKSPACE_ALIAS };
      const connection = getConnection(connectionId) ?? config;
      const retiredNames = new Set(connection.retiredWorkspaceNames ?? []);
      const alias = Object.entries(connection.workspaces)
        .filter(([, root]) => isPathWithin(root, dir))
        .sort(
          ([leftName, left], [rightName, right]) =>
            path.resolve(right).length - path.resolve(left).length ||
            Number(retiredNames.has(leftName)) - Number(retiredNames.has(rightName)),
        )[0]?.[0];
      return alias !== undefined ? { workspaceAlias: alias } : {};
    };
    let effectiveWorkspace = payload.workspace;
    let effectiveWorkspaces = config.workspaces;
    let forceNew = false;
    let replacementOfSessionId: string | null = null;
    let replacementPrompt: string | null = null;

    const laneKind = deriveLaneKind(payload.externalKey);
    const laneKey = bindingKey(connectionId, payload.externalKey);
    const namespacedBound = bindings.get(connectionId, payload.externalKey);
    if (expectedTarget && namespacedBound !== expectedTarget.sessionId) return { reject: 'session_not_found' };
    const trackedReplacement = staleTakeoverReplacements.get(laneKey);
    const legacyNamespace = connectionId.endsWith(':slack') ? 'slack' : null;

    if (payload.sessionId !== null) {
      const info = await runner.inspect(payload.sessionId);
      if (signal?.aborted) return { cancelled: true };
      if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
      if (info?.companionOwned) return { reject: 'workspace_not_allowed' };
      if (info !== null) awaitingPersist.delete(payload.sessionId);
      const pendingDir = awaitingPersist.get(payload.sessionId) ?? null;
      if (
        info === null &&
        payload.sessionId === namespacedBound &&
        pendingDir !== null &&
        (running.has(payload.sessionId) || hookInbox.count(payload.sessionId) > 0)
      ) {
        if (!inWhitelistNow(pendingDir) && !inDialogueRoot(pendingDir)) {
          return { reject: 'workspace_not_allowed' };
        }
        return {
          run: {
            sessionId: payload.sessionId,
            isNew: false,
            laneKind,
            workingDir: pendingDir,
            ...workspaceAliasFor(pendingDir),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }
      if (info?.usable) {
        if (!inWhitelistNow(info.workingDir) && !inDialogueRoot(info.workingDir)) {
          return { reject: 'workspace_not_allowed' };
        }
        staleTakeoverReplacements.delete(laneKey);
        bindings.set(connectionId, payload.externalKey, payload.sessionId);
        return {
          run: {
            sessionId: payload.sessionId,
            isNew: false,
            laneKind,
            workingDir: info.workingDir as string,
            ...(info.requiresProjectAccess ? { requiresProjectAccess: true } : {}),
            ...workspaceAliasFor(info.workingDir as string),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }

      if (expectedTarget && !expectedTarget.isNew) return { reject: 'session_not_found' };
      effectiveWorkspaces = getConnection(connectionId)?.workspaces ?? config.workspaces;
      const oldWorkingDir = info?.workingDir ?? null;
      const inferredWorkspace =
        oldWorkingDir === null
          ? null
          : (Object.entries(effectiveWorkspaces)
              .filter(([, root]) => isPathWithin(root, oldWorkingDir))
              .sort(
                ([, left], [, right]) => path.resolve(right).length - path.resolve(left).length,
              )[0]?.[0] ?? null);
      if (inDialogueRoot(oldWorkingDir)) {
        effectiveWorkspace = HOOK_CHAT_WORKSPACE_ALIAS;
      } else if (inferredWorkspace !== null) {
        effectiveWorkspace = inferredWorkspace;
      } else if (payload.workspace === HOOK_CHAT_WORKSPACE_ALIAS && dialogue !== undefined) {
        effectiveWorkspace = HOOK_CHAT_WORKSPACE_ALIAS;
      } else if (
        payload.workspace !== null &&
        Object.hasOwn(effectiveWorkspaces, payload.workspace)
      ) {
        effectiveWorkspace = payload.workspace;
      } else if (dialogue !== undefined) {
        effectiveWorkspace = HOOK_CHAT_WORKSPACE_ALIAS;
      } else {
        return { reject: 'session_not_found' };
      }
      const canRecoverFromRequestedSession =
        payload.sessionId === namespacedBound ||
        (trackedReplacement !== undefined &&
          (payload.sessionId === trackedReplacement.staleSessionId ||
            payload.sessionId === trackedReplacement.replacementSessionId));
      replacementOfSessionId = canRecoverFromRequestedSession
        ? (trackedReplacement?.staleSessionId ?? payload.sessionId)
        : null;
      replacementPrompt =
        replacementOfSessionId === null
          ? null
          : (latestPromptBySession.get(replacementOfSessionId) ?? null);
      forceNew = true;
      log.info(
        `hook takeover target ${payload.sessionId} is gone or archived; creating a fresh session in ${effectiveWorkspace}`,
      );
    }

    const isChat = effectiveWorkspace === HOOK_CHAT_WORKSPACE_ALIAS && dialogue !== undefined;
    const dir = isChat
      ? undefined
      : effectiveWorkspace
        ? Object.hasOwn(effectiveWorkspaces, effectiveWorkspace)
          ? effectiveWorkspaces[effectiveWorkspace]
          : undefined
        : undefined;
    if (!dir && !isChat) return { reject: 'unknown_workspace' };

    const sameDirectory = (left: string, right: string): boolean => {
      const normalize = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      return normalize(left) === normalize(right);
    };
    const inRequestedProject = (target: string | null): boolean => {
      if (target === null) return false;
      if (isChat) return inDialogueRoot(target);
      if (dir === undefined) return false;
      const root = Object.values(getConnection(connectionId)?.workspaces ?? config.workspaces)
        .filter((candidate) => isPathWithin(candidate, target))
        .sort((left, right) => path.resolve(right).length - path.resolve(left).length)[0];
      return root !== undefined && sameDirectory(root, dir);
    };
    const legacyBound =
      namespacedBound === null && legacyNamespace !== null
        ? bindings.get(legacyNamespace, payload.externalKey)
        : null;
    const bound = namespacedBound ?? legacyBound;
    const previousTrackedStaleSessionId = trackedReplacement?.staleSessionId ?? null;
    const reusesTrackedReplacement =
      forceNew &&
      payload.sessionId !== null &&
      trackedReplacement?.staleSessionId === payload.sessionId &&
      trackedReplacement.replacementSessionId === bound;
    if (
      trackedReplacement !== undefined &&
      (trackedReplacement.replacementSessionId !== bound ||
        (forceNew && trackedReplacement.staleSessionId !== payload.sessionId))
    ) {
      staleTakeoverReplacements.delete(laneKey);
    }
    const migrateLegacyBinding = (): void => {
      if (!legacyBound || !legacyNamespace) return;
      bindings.set(connectionId, payload.externalKey, legacyBound);
      bindings.remove(legacyNamespace, payload.externalKey);
    };
    if ((!forceNew || reusesTrackedReplacement) && bound) {
      const info = await runner.inspect(bound);
      if (signal?.aborted) return { cancelled: true };
      if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
      const boundToCompanion = info?.companionOwned === true;
      if (info !== null) awaitingPersist.delete(bound);
      const pendingDir = awaitingPersist.get(bound) ?? null;
      const pendingStillAllowed = inRequestedProject(pendingDir);
      if (
        info === null &&
        pendingStillAllowed &&
        namespacedBound !== null &&
        (running.has(bound) || hookInbox.count(bound) > 0)
      ) {
        return {
          run: {
            sessionId: bound,
            isNew: false,
            laneKind,
            workingDir: pendingDir!,
            ...workspaceAliasFor(pendingDir!),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }
      const inAllowedRoot = info !== null && inRequestedProject(info.workingDir);
      const usable = info?.usable === true && info.workingDir !== null;
      if (usable && inAllowedRoot && !boundToCompanion) {
        const workingDir = info!.workingDir!;
        migrateLegacyBinding();
        return {
          run: {
            sessionId: bound,
            isNew: false,
            laneKind,
            workingDir,
            ...(info?.requiresProjectAccess ? { requiresProjectAccess: true } : {}),
            ...workspaceAliasFor(workingDir),
            agentKind,
            model,
            effort,
            permissionMode,
            title: null,
            prompt: payload.prompt,
            attachments: payload.attachments,
            origin,
          },
        };
      }
      bindings.remove(connectionId, payload.externalKey);
      if (legacyNamespace) bindings.remove(legacyNamespace, payload.externalKey);
      if (!forceNew) {
        if (!info?.usable && !boundToCompanion && bound === namespacedBound) {
          replacementOfSessionId = bound;
          replacementPrompt = latestPromptBySession.get(bound) ?? null;
        }
      }
      log.info(
        `hook binding for ${payload.externalKey} dropped: session ${bound} ${
          boundToCompanion
            ? 'belongs to a teammate'
            : info?.usable
              ? 'is not in the requested project'
              : 'is gone or archived'
        }`,
      );
    }

    if (signal?.aborted) return { cancelled: true };
    let sessionId: string = expectedTarget?.sessionId ?? randomUUID();
    let runDir: string;
    if (isChat) {
      runDir = await dialogue!.allocateDir(sessionId);
      if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
      if (signal?.aborted) return { cancelled: true };
      log.info(`hook chat session ${sessionId} gets dialogue dir: ${runDir}`);
    } else {
      runDir = dir as string;
    }
    let cleanupWorktree: (() => Promise<void>) | undefined;
    let pendingWorktree: PendingTask['pendingWorktree'];
    const deferCheckout = Boolean(deps.onDemandWorktree && prepareWorktree && dir && !isChat && await isHookGitProject(dir));
    if (!isCurrentGeneration(generation)) return { reject: 'disabled' };
    if (signal?.aborted) return { cancelled: true };
    if (prepareWorktree && !isChat && dir !== undefined && !deferCheckout) {
      const ackWaitMs = deps.prepareWorktreeAckWaitMs ?? DEFAULT_PREPARE_WORKTREE_ACK_WAIT_MS;
      const canDefer = allowDeferredWorktree && ackWaitMs > 0 && Number.isFinite(ackWaitMs);
      if (canDefer) {
        const handle = startWorktreePreparation(dir, sessionId, signal);
        const raced = await awaitWorktreeAckWindow(handle.promise, ackWaitMs);
        if (!isCurrentGeneration(generation)) {
          if (raced.settled) {
            if (raced.prep.ok) await raced.prep.cleanup().catch(() => undefined);
          } else {
            handle.abort(new Error('hook account deactivated'));
            void handle.promise.then((late) => {
              if (late.ok) void late.cleanup().catch(() => undefined);
            });
          }
          return { reject: 'disabled' };
        }
        if (signal?.aborted) {
          if (raced.settled) {
            if (raced.prep.ok) await raced.prep.cleanup().catch(() => undefined);
          } else {
            handle.abort(signal.reason ?? new Error('Worktree creation aborted'));
            void handle.promise.then((late) => {
              if (late.ok) void late.cleanup().catch(() => undefined);
            });
          }
          return { cancelled: true };
        }
        if (raced.settled) {
          const { prep } = raced;
          if (prep.ok && isPathWithin(dir, prep.path)) {
            sessionId = prep.sessionId;
            runDir = prep.path;
            cleanupWorktree = () => prep.cleanup();
            log.info(`hook session ${sessionId} gets dedicated worktree: ${prep.path}`);
          } else {
            const why = prep.ok
              ? `worktree ${prep.path} escapes workspace dir ${dir} (alias maps to a repo subdirectory?)`
              : prep.message;
            log.warn(`worktree unavailable, falling back to shared workspace dir: ${why}`);
            if (prep.ok) void prep.cleanup().catch(() => undefined);
          }
        } else {
          pendingWorktree = { baseDir: dir, handle };
          log.info(`hook session ${sessionId} deferred worktree preparation past ${ackWaitMs}ms ack wait`);
        }
      } else {
        const prep = await prepareWorktreeSerial(dir, { sessionId, signal });
        if (!isCurrentGeneration(generation)) {
          if (prep.ok) await prep.cleanup().catch(() => undefined);
          return { reject: 'disabled' };
        }
        if (signal?.aborted) {
          if (prep.ok) await prep.cleanup().catch(() => undefined);
          return { cancelled: true };
        }
        if (prep.ok && isPathWithin(dir, prep.path)) {
          sessionId = prep.sessionId;
          runDir = prep.path;
          cleanupWorktree = () => prep.cleanup();
          log.info(`hook session ${sessionId} gets dedicated worktree: ${prep.path}`);
        } else {
          const why = prep.ok
            ? `worktree ${prep.path} escapes workspace dir ${dir} (alias maps to a repo subdirectory?)`
            : prep.message;
          log.warn(`worktree unavailable, falling back to shared workspace dir: ${why}`);
          if (prep.ok) void prep.cleanup().catch(() => undefined);
        }
      }
    }
    bindings.set(connectionId, payload.externalKey, sessionId);
    if (forceNew && payload.sessionId !== null) {
      staleTakeoverReplacements.set(laneKey, {
        staleSessionId: previousTrackedStaleSessionId ?? payload.sessionId,
        replacementSessionId: sessionId,
      });
    } else {
      staleTakeoverReplacements.delete(laneKey);
    }
    if (forceNew && legacyNamespace) bindings.remove(legacyNamespace, payload.externalKey);
    awaitingPersist.set(sessionId, runDir);
    const colon = payload.externalKey.indexOf(':');
    const providerName =
      payload.source?.im?.trim() || (colon > 0 ? payload.externalKey.slice(0, colon) : config.name);
    const channel = imChannelDisplayName(providerName) ?? providerName.charAt(0).toUpperCase() + providerName.slice(1);
    const plainPrompt = payload.prompt.trim();
    const legacyText = payload.source?.userText == null && !/^[<\[]|[\r\n]/.test(plainPrompt) ? plainPrompt : '';
    const titleText = payload.source?.userText?.trim() || legacyText;
    const context = payload.source?.teamName ||
      (payload.source?.im === 'telegram' || payload.source?.im === 'x' || payload.source?.im === 'feishu' ||
        payload.source?.im === 'discord' || payload.source?.im === 'wecom' || payload.source?.im === 'dingtalk'
        ? payload.source.channelName : null);
    const title = buildHookSessionTitle(channel, titleText, context);
    return {
      run: {
        sessionId,
        isNew: true,
        ...(replacementOfSessionId !== null ? { replacementOfSessionId } : {}),
        ...(replacementPrompt !== null ? { replacementPrompt } : {}),
        laneKind,
        workingDir: runDir,
        ...(deferCheckout ? { requiresProjectAccess: true } : {}),
        agentKind,
        model,
        effort,
        permissionMode,
        ...(isChat ? { workspaceKind: 'dialogue' as const } : {}),
        ...(isChat || dir === undefined
          ? effectiveWorkspace
            ? { workspaceAlias: effectiveWorkspace }
            : {}
          : { workspaceAlias: workspaceAliasFor(dir).workspaceAlias ?? (effectiveWorkspace as string) }),
        title,
        topicNaming: { initialTitle: title, channel, context },
        prompt: payload.prompt,
        attachments: payload.attachments,
        origin,
      },
      ...(cleanupWorktree ? { cleanupWorktree } : {}),
      ...(pendingWorktree ? { pendingWorktree } : {}),
    };
  }

  function handleDispatch(
    connectionId: string,
    payload: TaskDispatchPayload,
    send: (m: HookMessage) => boolean,
    feishuCardCaller?: CardCaller,
    sendQuestionReply?: HookRunRequest['sendQuestionReply'],
    durable?: HookInboxTicket,
  ): void {
    if (!accountActive) return;
    const admittedGeneration = accountGeneration;
    const source = payload.source === undefined ? undefined : normalizeTaskSource(payload.source);
    const autoReviewReplyTarget = hookReplyTarget(payload.source);
    const dispatchPayload = {
      ...payload,
      ...(source === undefined ? {} : { source }),
      prompt: composeXPrompt(payload.source, payload.prompt),
    };
    sendFns.set(connectionId, send);

    const rKey = ackKey(connectionId, payload.requestId);
    const cancellation = cancellationStatus(connectionId, payload.requestId);
    if (cancellation === 'unavailable') return;
    let terminalReplay: HookTerminalRecord | null = null;
    try {
      terminalReplay = terminalLedger?.get(connectionId, payload.requestId) ?? null;
    } catch {
      log.warn('hook terminal request lookup threw; using in-memory dedupe only');
    }
    if (cancellation === 'cancelled' && terminalReplay?.turnEnd?.status !== 'cancelled') return;
    if (terminalReplay) {
      const replayRecord = terminalReplay;
      const replayTerminal = () => {
        cacheAck(connectionId, replayRecord.ack);
        const ackDelivered = send(makeTaskAck(replayRecord.ack));
        if (!replayRecord.turnEnd) return;
        if (isPublishingClientFinal(connectionId, payload.requestId)) return;
        if (terminalDeliveryExpired(replayRecord.completedAt, Date.now())) {
          log.warn(
            `terminal replay dropped (past delivery horizon): ${payload.requestId}; ack replayed only`,
          );
          return;
        }
        replayManagedTerminal(replayRecord, send, (restoredTurn) => {
          if (supportsDeliveryAck(connectionId)) {
            if (replayRecord.delivery === 'sent') {
              persistTerminalRecord({ ...replayRecord, delivery: 'pending' });
            }
            trackPendingDelivery(
              connectionId,
              makeTurnEnd(restoredTurn),
              replayRecord.completedAt,
            );
            return;
          }
          if (!ackDelivered) {
            persistTerminalRecord({ ...replayRecord, delivery: 'pending' });
            return;
          }
          if (!send(makeTurnEnd(restoredTurn))) {
            persistTerminalRecord({ ...replayRecord, delivery: 'pending' });
            return;
          }
          if (
            replayRecord.delivery === 'pending' &&
            !markTerminalSent(connectionId, payload.requestId)
          ) {
            persistTerminalRecord({ ...replayRecord, delivery: 'sent' });
          }
        });
      };
      if (durable && replayRecord.turnEnd?.status === 'cancelled') {
        void settleDurable(durable, admittedGeneration).then(settled => { if (settled) replayTerminal(); });
      } else {
        if (durable) void settleDurable(durable, admittedGeneration);
        replayTerminal();
      }
      return;
    }

    const replay = ackHistory.has(rKey)
      ? ackHistory.get(rKey)
      : runningByRequest.get(rKey)?.ack ?? hookInbox.findPending(rKey)?.task.ack;
    if (replay !== undefined) {
      if (replay !== null) send(makeTaskAck(replay));
      return;
    }
    if (inflightRequests.has(rKey)) return;
    if (durable && durable.phase !== 'pending') {
      send(makeTaskAck(rejected(payload.requestId, 'invalid')));
      return;
    }
    const rejectDurable = async (reason: TaskRejectReason) => {
      if (durable && !await durable.settle()) return;
      if (isCurrentGeneration(admittedGeneration)) reply(connectionId, send, rejected(payload.requestId, reason));
    };
    inflightRequests.add(rKey);

    const config = getConnection(connectionId);
    if (!config || !config.enabled) {
      inflightRequests.delete(rKey);
      void rejectDurable('disabled').catch(() => log.warn('hook inbox rejection unavailable'));
      return;
    }

    const admission: InflightAdmission = {
      connectionId,
      controller: new AbortController(),
      cancelled: false,
    };
    inflightAdmissions.set(rKey, admission);

    serializeByKey(`${connectionId} ${payload.externalKey}`, async () => {
      let resolvedToClean: {
        sessionId: string;
        isNew: boolean;
        cleanupWorktree?: () => Promise<void>;
        pendingWorktree?: PendingTask['pendingWorktree'];
      } | null = null;
      const cleanupCancelledNewTarget = async () => {
        const target = resolvedToClean;
        resolvedToClean = null;
        if (!target) return;
        if (target.isNew) {
          if (bindings.get(connectionId, payload.externalKey) === target.sessionId) {
            bindings.remove(connectionId, payload.externalKey);
          }
          awaitingPersist.delete(target.sessionId);
        }
        if (target.pendingWorktree) {
          target.pendingWorktree.handle.abort(new Error('hook task cancelled'));
          const late = await target.pendingWorktree.handle.promise.catch(() => null);
          if (late?.ok) await late.cleanup().catch(() => undefined);
        }
        await target.cleanupWorktree?.().catch(() => undefined);
      };
      try {
        if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
        let contextPrefix = '';
        let contextDisplayGroupPrefix = '';
        let groupMessageCount: number | undefined;
        let commitContextCursor: ContextCursorCommit | undefined;
        let contextImages: HookRunRequest['contextImages'];
        if (buildContextPrefix) {
          try {
            const assembly = await buildContextPrefix(dispatchPayload);
            if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
            contextPrefix = assembly.prefix;
            contextDisplayGroupPrefix = assembly.prefix;
            groupMessageCount = assembly.messageCount;
            commitContextCursor = assembly.commit;
            if (collectGroupHistoryImages && (assembly.imageMessages?.length ?? 0) > 0) {
              const collected = await collectGroupHistoryImages(
                dispatchPayload,
                assembly,
                () => isCurrentGeneration(admittedGeneration) && !admission.cancelled,
              ).catch((error) => {
                log.warn(
                  `official group history images failed, dispatching without them: ${String(error)}`,
                );
                return { images: [], unavailable: [] };
              });
              if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
              if (collected.images.length > 0) {
                contextImages = collected.images;
              }
              const historyMediaNote = buildHistoryMediaNote({
                provided: collected.images,
                unavailable: collected.unavailable,
              });
              if (historyMediaNote.modelText) {
                contextPrefix = `${contextPrefix}${historyMediaNote.modelText}`;
              }
              if (historyMediaNote.displayText) {
                contextDisplayGroupPrefix = contextDisplayGroupPrefix.replace(
                  '\n</group_chat_context>',
                  () => `\n${historyMediaNote.displayText}\n</group_chat_context>`,
                );
              }
            }
          } catch (error) {
            log.warn(`group context prefix failed, dispatching without it: ${String(error)}`);
          }
        }
        if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
        const resolved = await resolveTarget(
          connectionId,
          config,
          dispatchPayload,
          admittedGeneration,
          admission.controller.signal,
          true,
          durable?.expectedTarget,
        );
        if (!isCurrentGeneration(admittedGeneration)) {
          if ('run' in resolved) {
            if (resolved.pendingWorktree) {
              resolved.pendingWorktree.handle.abort(new Error('hook account deactivated'));
              const late = await resolved.pendingWorktree.handle.promise.catch(() => null);
              if (late?.ok) await late.cleanup().catch(() => undefined);
            }
            if (resolved.cleanupWorktree) {
              await resolved.cleanupWorktree().catch(() => undefined);
            }
          }
          return;
        }
        if ('cancelled' in resolved) return;
        if ('reject' in resolved) {
          if (admission.cancelled) return;
          inflightAdmissions.delete(rKey);
          await rejectDurable(resolved.reject);
          log.info(
            `dispatch rejected (${resolved.reject}): conn=${connectionId} requestId=${payload.requestId}`,
          );
          return;
        }
        resolvedToClean = {
          sessionId: resolved.run.sessionId,
          isNew: resolved.run.isNew,
          cleanupWorktree: resolved.cleanupWorktree,
          pendingWorktree: resolved.pendingWorktree,
        };
        if (admission.cancelled) {
          await cleanupCancelledNewTarget();
          return;
        }
        const groupHistoryAccess = groupHistoryAccessForExternalKey(payload.externalKey);
        const taskBase: Omit<PendingTask, 'ack'> = {
          durable,
          connectionId,
          requestId: payload.requestId,
          externalKey: payload.externalKey,
          run: {
            ...resolved.run,
            ...(contextPrefix ? { prompt: `${contextPrefix}${resolved.run.prompt}` } : {}),
            ...(contextImages?.length ? { contextImages } : {}),
            contextSnapshot: captureImContext({
              groupPrefix: contextDisplayGroupPrefix,
              groupMessageCount,
            }),
            ...(source ? { source } : {}),
            ...(payload.source?.userText !== undefined ? { userText: payload.source.userText } : {}),
            ...(feishuCardCaller ? { feishuCardCaller } : {}),
            ...(sendQuestionReply ? { sendQuestionReply } : {}),
            ...(autoReviewReplyTarget ? { autoReviewReplyTarget } : {}),
            ...(groupHistoryAccess ? { groupHistoryAccess } : {}),
          },
          accountGeneration: admittedGeneration,
          reopenCapable: supportsReopen(connectionId),
          ...((payload.externalKey.startsWith('telegram:group:') ||
            payload.externalKey.startsWith('telegram:topic:')) &&
          commitContextCursor
            ? { commitContextCursor }
            : {}),
          ...(resolved.cleanupWorktree ? { cleanupWorktree: resolved.cleanupWorktree } : {}),
          ...(resolved.pendingWorktree ? { pendingWorktree: resolved.pendingWorktree } : {}),
        };
        const sessionId = resolved.run.sessionId;
        await serializeSessionAdmission(sessionId, async () => {
          if (!isCurrentGeneration(admittedGeneration)) {
            await cleanupCancelledNewTarget();
            return;
          }
          if (admission.cancelled) {
            await cleanupCancelledNewTarget();
            return;
          }
          if (durable && !await durable.bindTarget(sessionId, taskBase.run.isNew)) {
            await cleanupCancelledNewTarget();
            return;
          }
          if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) {
            await cleanupCancelledNewTarget();
            return;
          }
          const queueLength = hookInbox.count(sessionId);
          const busy = running.has(sessionId) || runner.isBusy(sessionId) || queueLength > 0;
          if (busy && queueLength >= MAX_QUEUE_PER_SESSION) {
            await cleanupCancelledNewTarget();
            inflightAdmissions.delete(rKey);
            await rejectDurable('invalid');
            log.warn(`dispatch queue overflow: session=${sessionId}`);
            return;
          }

          const ack: TaskAckPayload = {
            requestId: payload.requestId,
            result: busy ? 'queued' : 'accepted',
            reason: null,
            sessionId,
            queuePosition: busy ? queueLength : null,
          };
          const task: PendingTask = { ...taskBase, ack };
          if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) {
            await cleanupCancelledNewTarget();
            return;
          }
          if (!busy) running.add(sessionId);
          rememberSessionPrompt(sessionId, task.run.prompt);
          if (busy) {
            enqueueHookTask(task);
          }
          resolvedToClean = null;
          inflightAdmissions.delete(rKey);
          reply(connectionId, send, ack);
          ackReactions.onAccepted(ackTaskOf(task), send);
          if (busy) {
            if (!running.has(sessionId)) hookInbox.wakeAfterDelay(sessionId);
          } else {
            startExecution(task);
          }
        });
      } catch (err) {
        await cleanupCancelledNewTarget();
        if (!isCurrentGeneration(admittedGeneration) || admission.cancelled) return;
        log.warn(`handleDispatch failed: ${err instanceof Error ? err.message : String(err)}`);
        inflightAdmissions.delete(rKey);
        await rejectDurable('invalid').catch(() => log.warn('hook inbox rejection unavailable'));
      } finally {
        if (inflightAdmissions.get(rKey) === admission) {
          inflightAdmissions.delete(rKey);
        }
        inflightRequests.delete(rKey);
      }
    });
  }

  const hookInbox = new TaskEventInbox<TaskEvent & { task: PendingTask }>({
    policy: {
      eligible: (sessionId) => !running.has(sessionId) && !runner.isBusy(sessionId),
      deliver: async (event) => {
        event.assertDispatchCurrent?.();
        running.add(event.sessionId);
        startExecution(event.task);
        return { ok: true };
      },
    },
    settleMs: 2000,
    availabilitySettleMs: 0,
    maxAttempts: 1,
    pollWhileBlocked: (sessionId) => !running.has(sessionId),
    log,
  });
  function discardPendingHookTasks(settleGroupRequests: boolean): void {
    for (const { task } of hookInbox.removePending(undefined, () => true)) {
      if (settleGroupRequests && task.commitContextCursor) {
        finishTaskAsCancelled(task);
      } else if (task.pendingWorktree) {
        task.pendingWorktree.handle.abort(new Error('hook inbox closed'));
        void task.pendingWorktree.handle.promise.then((late) => {
          if (late.ok) void late.cleanup().catch(() => undefined);
        });
      }
    }
    hookInbox.clear();
  }

  const inboxConnections = new Map<string, HookConnectionConfig | null>();
  return {
    hasBoundFeishuTask(connectionId, sessionId, location) {
      if (!location) return !!bindings.findBySession?.(sessionId).some(row => row.connectionId === connectionId);
      const { workingDir } = location;
      if (!accountActive || !workingDir || !path.isAbsolute(workingDir) ||
        !bindings.findBySession?.(sessionId, false, true).some(row => row.connectionId === connectionId)) return false;
      if (!inboxConnections.has(connectionId)) {
        if (!inboxConnections.size) queueMicrotask(() => inboxConnections.clear());
        inboxConnections.set(connectionId, getConnection(connectionId));
      }
      const config = inboxConnections.get(connectionId);
      if (!config?.enabled || config.companionBotId) return false;
      const roots = Object.entries(config.workspaces)
        .filter(([name]) => !config.retiredWorkspaceNames?.includes(name)).map(([, root]) => root);
      return inboxLocationAllowed(location, roots,
        dialogue ? (dialogue.rootDirs?.() ?? [dialogue.rootDir()]) : []);
    },
    boundFeishuConversation(connectionId, sessionId, dir, link) {
      if (!accountActive) return;
      const matches = bindings.findBySession?.(sessionId, true).filter(row => row.connectionId === connectionId) ?? [];
      if (matches.length !== 1) return;
      const key = matches[0].externalKey;
      const config = getConnection(connectionId);
      if (!config?.enabled) return;
      if (config.companionBotId) {
        if (link?.botId !== config.companionBotId || link.routeKey !== officialCompanionLane('feishu', key).routeKey) return;
      } else if (link || !dirStillAllowed(connectionId, dir, sessionId)) return;
      const generation = matches[0].generation;
      if (generation !== undefined) return { key, generation };
    },
    handleDispatch,
    activateAccount() {
      if (accountActive) return;
      if (accountDeactivation !== null) {
        const requestedGeneration = accountGeneration;
        void accountDeactivation.then(() => {
          if (requestedGeneration === accountGeneration) {
            releaseActivity ??= watchActivity();
            accountActive = true;
          }
        });
        return;
      }
      releaseActivity ??= watchActivity();
      accountActive = true;
    },
    async deactivateAccount() {
      backgroundResults.clear();
      const wasActive = accountActive;
      accountActive = false;
      accountGeneration += 1;
      clearRecoveryDeliveries();
      closeTelegramTurnOps();
      if (accountDeactivation !== null) {
        await accountDeactivation;
        return;
      }
      if (!wasActive) return;

      for (const admission of pendingGroupAdmissions.values()) {
        if (admission.accepted || admission.cancelled) continue;
        admission.cancelled = true;
        finishTaskAsCancelled(admission.task);
      }
      discardPendingHookTasks(true);
      ackReactions.onAccountTeardown((cid) => sendFns.get(cid));
      uploads.clear();
      sendFns.clear();
      pendingTurnEnds.clear();
      for (const key of [...pendingDeliveryTurnEnds.keys()]) clearPendingDelivery(key);
      serverFeatures.clear();
      xMediaRelay.failAll();
      for (const admission of inflightAdmissions.values()) {
        admission.cancelled = true;
        admission.controller.abort(new Error('hook account deactivated'));
      }
      for (const entry of runningByRequest.values()) {
        entry.relayAbort?.abort();
        entry.cancelAbort?.abort();
      }
      ackReactions.reset();
      for (const sessionId of [...activeContinuations.keys()]) {
        dropContinuation(sessionId, { silent: true, remember: false });
      }
      pendingReopens.clear();

      const drain = (async (): Promise<void> => {
        const aborts: Promise<void>[] = [];
        if (abortSession) {
          for (const { sessionId } of runningByRequest.values()) {
            aborts.push(
              abortSession(sessionId).catch((err) => {
                log.warn(
                  `account-boundary abort failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
                );
              }),
            );
          }
        }
        await Promise.allSettled(aborts);
        await Promise.allSettled([...keyChains.values(), ...sessionAdmissionChains.values()]);
        await Promise.allSettled([...executing]);

        ackHistory.clear();
        inflightRequests.clear();
        inflightAdmissions.clear();
        running.clear();
        runningByRequest.clear();
        pendingGroupAdmissions.clear();
        cancelRequested.clear();
        volatileCancellations.clear();
        failedCancellations.clear();
        for (const timer of cancellationRetryTimers.values()) clearTimeout(timer);
        cancellationRetryTimers.clear();
        cancellationFences.clear();
        awaitingPersist.clear();
        companionTargets.clear();
        staleTakeoverReplacements.clear();
        latestPromptBySession.clear();
        keyChains.clear();
        sessionAdmissionChains.clear();
        releaseActivity?.();
        releaseActivity = undefined;
      })();
      accountDeactivation = drain.finally(() => {
        accountDeactivation = null;
      });
      await accountDeactivation;
    },
    handleSessionArchive(connectionId, externalKey) {
      if (!accountActive) return;
      const admittedGeneration = accountGeneration;
      serializeByKey(`${connectionId} ${externalKey}`, async () => {
        if (!isCurrentGeneration(admittedGeneration)) return;
        staleTakeoverReplacements.delete(bindingKey(connectionId, externalKey));
        const stillOurs = async (sessionId: string): Promise<boolean> => {
          const info = await runner.inspect(sessionId);
          if (!isCurrentGeneration(admittedGeneration)) return false;
          if (info === null) {
            const pendingDir = awaitingPersist.get(sessionId);
            return pendingDir !== undefined && dirStillAllowed(connectionId, pendingDir, sessionId);
          }
          return (
            info.usable === true &&
            (!info.companionOwned || companionTargets.has(sessionId)) &&
            info.workingDir !== null &&
            dirStillAllowed(connectionId, info.workingDir, sessionId)
          );
        };
        let bindingNamespace = connectionId;
        let bound = bindings.get(connectionId, externalKey);
        if (!bound && connectionId.endsWith(':slack')) {
          const legacyBound = bindings.get('slack', externalKey);
          if (legacyBound) {
            if (await stillOurs(legacyBound)) {
              bound = legacyBound;
              bindingNamespace = 'slack';
            } else {
              if (!isCurrentGeneration(admittedGeneration)) return;
              bindings.remove('slack', externalKey);
            }
          }
        }
        if (!bound) return;
        const authorized = bindingNamespace === 'slack' || (await stillOurs(bound));
        if (!isCurrentGeneration(admittedGeneration)) return;
        bindings.remove(bindingNamespace, externalKey);
        if (!authorized) {
          log.info(
            `hook archive skipped for ${externalKey}: session ${bound} is no longer inside the workspace map`,
          );
          return;
        }
        if (!archiveSessionRow) return;
        try {
          await archiveSessionRow(bound);
          log.info(`hook session ${bound} archived`);
        } catch (err) {
          log.warn(
            `archive hook session ${bound} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    },
    async createSession(connectionId, request) {
      if (!accountActive) throw new Error('hook account is disabled');
      if (request.externalKey === request.previousExternalKey) {
        throw new Error('new task external key must advance');
      }
      const admittedGeneration = accountGeneration;
      const config = getConnection(connectionId);
      if (!config?.enabled) throw new Error('hook connection is disabled');
      const source = request.source === undefined ? undefined : normalizeTaskSource(request.source);
      let createdSessionId: string | null = null;
      const createAndRetire = async (): Promise<void> => {
        await serializeByKey(`${connectionId} ${request.previousExternalKey}`, async () => {
          await serializeByKey(`${connectionId} ${request.externalKey}`, async () => {
            if (!isCurrentGeneration(admittedGeneration)) {
              throw new Error('hook account changed while creating the task');
            }
            const resolved = await resolveTarget(
              connectionId,
              config,
              {
                requestId: randomUUID(),
                externalKey: request.externalKey,
                workspace: request.workspace,
                sessionId: null,
                prompt: '',
                ...(request.options ? { options: request.options } : {}),
                ...(source ? { source } : {}),
              },
              admittedGeneration,
            );
            if ('cancelled' in resolved) {
              throw new Error('session creation cancelled');
            }
            if ('reject' in resolved) {
              throw new Error(`session creation rejected: ${resolved.reject}`);
            }
            if (resolved.run.isNew) {
              const outcome = await runner.run({
                ...resolved.run,
                projectAccess: await accessFor(resolved.run, admittedGeneration),
                createOnly: true,
                ...(source ? { source } : {}),
              });
              if (outcome.status !== 'ok') {
                bindings.remove(connectionId, request.externalKey);
                awaitingPersist.delete(resolved.run.sessionId);
                await resolved.cleanupWorktree?.().catch(() => undefined);
                throw new Error(outcome.errorMessage || 'failed to create task');
              }
              awaitingPersist.delete(resolved.run.sessionId);
            }
            createdSessionId = resolved.run.sessionId;
          });

          const previous = bindings.get(connectionId, request.previousExternalKey);
          bindings.remove(connectionId, request.previousExternalKey);
          staleTakeoverReplacements.delete(bindingKey(connectionId, request.previousExternalKey));
          if (previous && previous !== createdSessionId && archiveSessionRow) {
            const info = await runner.inspect(previous);
            if (
              isCurrentGeneration(admittedGeneration) &&
              info?.usable === true &&
              (!info.companionOwned || companionTargets.has(previous)) &&
              info.workingDir !== null &&
              dirStillAllowed(connectionId, info.workingDir, previous)
            ) {
              await archiveSessionRow(previous).catch((err) => {
                log.warn(
                  `archive previous hook session ${previous} failed after /new: ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          }
        });
      };
      await createAndRetire();
      if (!createdSessionId) throw new Error('task was not created');
      return { sessionId: createdSessionId };
    },
    handleInteractionDecision(connectionId, payload) {
      if (!accountActive) return;
      const question = questionActions.get(payload.interactionId);
      if (question) {
        if (question.connectionId !== connectionId || question.requestId !== payload.requestId) {
          log.info(`question answer for ${payload.interactionId} ignored: other connection or request`);
        } else if (!isCurrentGeneration(question.generation)) {
          log.info(`question answer for ${payload.interactionId} ignored: account changed`);
        } else {
          void question.click(payload.buttonId, payload.answerText).then(
            (accepted) => {
              if (!accepted) log.info(`question answer for ${payload.interactionId} not applied: stale button or incomplete answers`);
            },
            () => log.warn(`question card update failed for ${payload.interactionId}`),
          );
        }
        return;
      }
      const runningEntry = runningByRequest.get(ackKey(connectionId, payload.requestId));
      if (runningEntry === undefined || runningEntry.connectionId !== connectionId) {
        log.info(
          `interaction.decision for unknown/foreign requestId ${payload.requestId}, ignored`,
        );
        return;
      }
      if (!resolveInteraction) {
        log.warn('interaction.decision ignored (no resolveInteraction wired)');
        return;
      }
      const resolved = resolveInteraction(payload.interactionId, payload.buttonId);
      log.info(
        `interaction.decision ${payload.interactionId} button=${payload.buttonId} resolved=${resolved}`,
      );
    },
    handleXMediaResult(connectionId, payload) {
      if (accountActive) xMediaRelay.handleResult(connectionId, payload);
    },
    handleTurnDelivery(connectionId, payload) {
      if (!accountActive) return;
      const key = ackKey(connectionId, payload.requestId);
      clearPendingDelivery(key);
      if (terminalLedger) markTerminalSent(connectionId, payload.requestId);
      if (payload.state === 'retrying') {
        log.warn(
          `turn.end accepted; X publish retrying: requestId=${payload.requestId} attempt=${payload.attempt} retryAt=${payload.retryAt ?? 'unknown'} code=${payload.error?.code ?? 'unknown'}`,
        );
        return;
      }
      if (payload.state === 'failed') {
        log.warn(
          `turn.end delivery failed: requestId=${payload.requestId} attempt=${payload.attempt} code=${payload.error?.code ?? 'unknown'}`,
        );
        return;
      }
      log.info(
        `turn.end delivery ${payload.state}: requestId=${payload.requestId} attempt=${payload.attempt}`,
      );
    },
    cancellationStatus,
    listCancellations(connectionId) {
      try { return terminalLedger?.listCancellations?.(connectionId) ?? null; } catch { return null; }
    },
    reclaimCancellation(connectionId, requestId, assertCurrent) {
      const key = ackKey(connectionId, requestId);
      if (!accountActive || cancellationStatus(connectionId, requestId) !== 'cancelled'
        || inflightRequests.has(key) || runningByRequest.has(key) || hookInbox.findPending(key) || pendingGroupAdmissions.has(key)) return false;
      try {
        const terminal = terminalLedger?.get(connectionId, requestId);
        if (terminal?.turnEnd?.status !== 'cancelled' || terminal.delivery !== 'sent') return false;
        assertCurrent();
        return terminalLedger?.removeCancellation?.(connectionId, requestId) === true;
      } catch { return false; }
    },
    fenceCancellation(connectionId, requestId) { cancellationFences.add(ackKey(connectionId, requestId)); },
    releaseCancellationFence(connectionId, requestId) { cancellationFences.delete(ackKey(connectionId, requestId)); },
    hasCancelledTerminal(connectionId, requestId) {
      try { return terminalLedger?.get(connectionId, requestId)?.turnEnd?.status === 'cancelled'; }
      catch { return false; }
    },
    hasActiveRequest(connectionId, requestId) {
      const key = ackKey(connectionId, requestId);
      return inflightRequests.has(key) || runningByRequest.has(key) || !!hookInbox.findPending(key) || pendingGroupAdmissions.has(key);
    },
    cancel(connectionId, requestId, retained = false) {
      if (!accountActive) return;
      const key = ackKey(connectionId, requestId);
      const active = inflightRequests.has(key) || runningByRequest.has(key) || !!hookInbox.findPending(key) || pendingGroupAdmissions.has(key);
      if (!active && !retained) return;
      if (!active) {
        try {
          if (terminalLedger?.get(connectionId, requestId)) return;
        } catch { }
      }
      if (terminalLedger?.recordCancellation) {
        let recorded = false;
        try { recorded = terminalLedger.recordCancellation(connectionId, requestId); } catch { }
        if (!recorded) {
          failedCancellations.add(key);
          retryCancellation(connectionId, requestId, accountGeneration);
          log.warn('hook cancellation persistence unavailable');
        } else failedCancellations.delete(key);
      } else {
        volatileCancellations.add(key);
      }
      const [queued] = hookInbox.removePending(undefined, ({ clientId }) => clientId === ackKey(connectionId, requestId));
      if (queued) {
        finishTaskAsCancelled(queued.task);
        log.info(`hook task ${requestId} cancelled while queued`);
        return;
      }
      const requestKey = ackKey(connectionId, requestId);
      const runningEntry = runningByRequest.get(requestKey);
      if (runningEntry !== undefined && runningEntry.connectionId === connectionId) {
        const sessionId = runningEntry.sessionId;
        cancelRequested.add(requestKey);
        runningEntry.relayAbort?.abort();
        runningEntry.cancelAbort?.abort();
        log.info(`hook task ${requestId} cancel requested (stopping session ${sessionId})`);
        const stop = stopSessionExplicitly ?? abortSession;
        if (stop) {
          void stop(sessionId).catch((err) => {
            log.warn(
              `hook stop failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
        return;
      }
      const admission = inflightAdmissions.get(requestKey);
      if (admission !== undefined && admission.connectionId === connectionId) {
        admission.cancelled = true;
        rememberAck(requestKey, null);
        admission.controller.abort(new Error('hook task cancelled'));
        log.info(`hook task ${requestId} cancelled while preparing`);
        return;
      }
      log.info(`hook cancel for unknown/finished requestId ${requestId}, ignored`);
    },
    onDisconnected(connectionId) {
      uploads.delete(connectionId);
      sendFns.delete(connectionId);
      xMediaRelay.failConnection(connectionId);
      for (const entry of runningByRequest.values()) {
        if (entry.connectionId === connectionId && entry.relayInFlight) entry.relayAbort?.abort();
      }
      telegramOpRouter.failConnection(connectionId);
      for (const pending of pendingDeliveryTurnEnds.values()) {
        if (pending.connectionId !== connectionId || pending.timer === null) continue;
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      for (const [sessionId, watching] of [...activeContinuations]) {
        if (watching.connectionId === connectionId) {
          dropContinuation(sessionId, { silent: true, remember: false });
        }
      }
      serverFeatures.delete(connectionId);
    },
    dispose() {
      discardPendingHookTasks(false);
      mediaDisposed = true;
      for (const timer of cancellationRetryTimers.values()) clearTimeout(timer);
      cancellationRetryTimers.clear();
      if (mediaCleanupTimer) clearInterval(mediaCleanupTimer);
      backgroundResults.clear();
      unsubscribeBackgroundResults?.();
      clearRecoveryDeliveries();
      closeTelegramTurnOps();
      unsubscribeUiContinuation?.();
      unsubscribeUiIntervention?.();
      unsubscribeUiTurnDispatching?.();
      unsubscribeUiTurnUndispatched?.();
      pendingClaims.clear();
      for (const sessionId of [...activeContinuations.keys()]) {
        dropContinuation(sessionId, { silent: true, remember: false });
      }
      pendingReopens.clear();
      staleTakeoverReplacements.clear();
      latestPromptBySession.clear();
      serverFeatures.clear();
      xMediaRelay.failAll();
      for (const admission of inflightAdmissions.values()) {
        admission.cancelled = true;
        admission.controller.abort(new Error('hook dispatcher disposed'));
      }
      inflightAdmissions.clear();
      for (const entry of runningByRequest.values()) {
        entry.relayAbort?.abort();
        entry.cancelAbort?.abort();
      }
      uploads.clear();
      sendFns.clear();
      pendingTurnEnds.clear();
      for (const key of [...pendingDeliveryTurnEnds.keys()]) clearPendingDelivery(key);
    },
    onMessageOpResult(payload: MessageOpResultPayload) {
      if (telegramOpRouter.settle(payload) || isTelegramTurnOpId(payload.opId)) return;
      recoveryDeliveries.get(payload.opId)?.(payload.ok);
      ackReactions.onResult(payload, (connectionId) => sendFns.get(connectionId));
    },
    setEmojiReactionsMode(mode: TelegramEmojiReactions | null) {
      emojiReactionsMode = mode;
    },
    settleAckReactions() {
      ackReactions.onAccountTeardown((cid) => sendFns.get(cid));
    },
    onConnected(connectionId, send, features, upload) {
      if (!accountActive) return;
      if (upload) uploads.set(connectionId, upload);
      else uploads.delete(connectionId);
      serverFeatures.set(connectionId, features ? [...features] : []);
      sendFns.set(connectionId, send);
      if (telegramCommandMenus && features?.includes(HOOK_FEATURE_TELEGRAM_COMMANDS)) {
        try {
          send(makeProviderCommandsSet({ provider: 'telegram', menus: telegramCommandMenus() }));
        } catch (err) {
          log.warn(
            `telegram command menu not sent: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      ackReactions.onReconnected(connectionId, send);
      const deliveryAck = supportsDeliveryAck(connectionId);
      const flushedRequestIds = new Set<string>();
      for (const [key, pending] of [...pendingDeliveryTurnEnds]) {
        if (pending.connectionId !== connectionId) continue;
        if (!terminalDeliveryExpired(pending.completedAt, Date.now())) continue;
        log.warn(
          `ACK buffer entry dropped (past delivery horizon): ${pending.message.payload.requestId}`,
        );
        clearPendingDelivery(key);
      }
      for (const [key, pending] of [...pendingDeliveryTurnEnds]) {
        if (pending.connectionId !== connectionId) continue;
        if (deliveryAck) {
          sendPendingDelivery(key, pending, send);
          continue;
        }
        if (pending.timer) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        if (!send(compatibleEnd(connectionId, pending.message))) return;
        clearPendingDelivery(key);
        flushedRequestIds.add(pending.message.payload.requestId);
        markTerminalSent(connectionId, pending.message.payload.requestId);
      }
      const buf = pendingTurnEnds.get(connectionId);
      if (buf?.length) {
        while (buf.length > 0) {
          const pending = buf[0];
          if (terminalDeliveryExpired(pending.completedAt, Date.now())) {
            log.warn(
              `buffered turn.end dropped (past delivery horizon): ${pending.terminal.requestId}`,
            );
            buf.shift();
            flushedRequestIds.add(pending.terminal.requestId);
            continue;
          }
          if (deliveryAck) {
            trackPendingDelivery(connectionId, pending.message, pending.completedAt);
          } else {
            if (!send(compatibleEnd(connectionId, pending.message))) return;
            if (!markTerminalSent(connectionId, pending.terminal.requestId)) {
              persistTerminalRecord({
                ...pending.terminal,
                delivery: 'sent',
                completedAt: pending.completedAt,
              });
            }
          }
          buf.shift();
          flushedRequestIds.add(pending.terminal.requestId);
        }
        pendingTurnEnds.delete(connectionId);
      }
      let durablePending: HookTerminalRecord[] = [];
      try {
        durablePending = terminalLedger?.listPending(connectionId) ?? [];
      } catch {
        log.warn('hook durable turn.end outbox lookup threw; waiting for request replay');
      }
      for (const pending of durablePending) {
        if (flushedRequestIds.has(pending.requestId)) continue;
        if (!pending.turnEnd) continue;
        if (isPublishingClientFinal(connectionId, pending.requestId)) continue;
        let transportFailed = false;
        replayManagedTerminal(pending, send, (restoredTurn) => {
          if (supportsDeliveryAck(connectionId)) {
            if (pendingDeliveryTurnEnds.has(ackKey(connectionId, pending.requestId))) return;
            trackPendingDelivery(connectionId, makeTurnEnd(restoredTurn), pending.completedAt);
            return;
          }
          if (!send(makeTurnEnd(restoredTurn))) { transportFailed = true; return; }
          if (!markTerminalSent(connectionId, pending.requestId)) {
            persistTerminalRecord({ ...pending, delivery: 'sent' });
          }
        });
        if (transportFailed) return;
      }
    },
  };
}
