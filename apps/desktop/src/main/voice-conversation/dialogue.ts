import path from 'node:path';
import type { ResolvedVoiceReply } from './replyModelCore.js';
import { REMOTE_TEXT_INPUT_CHARS } from '@cindy/device-link';
import {
  VoiceCallContext,
  buildCompactActiveTasksSummary,
  buildVoiceOpeningGreeting,
  formatVoiceCallErrorResult,
  formatVoiceCallHandoffMessage,
  inlineUntrusted,
  summarizeVoiceCallTaskProgress,
  type NativeVoiceCallReference,
  type VoiceCallActiveTaskSummary,
  type VoiceCallHandoffDelivery,
  type VoiceCallInFlightHandoff,
  type VoiceCallLiveSessionState,
  type VoiceCallMainChatTurn,
  type VoiceCallRecord,
  type VoiceCallTaskErrorKind,
  type VoiceCallTaskProgress,
  type VoiceCallTaskProgressEvent,
} from '@cindy/maker-core';
import {
  classifyProviderError,
  isQuotaExhaustedErrorMessage,
} from '../../shared/providerErrors.js';
import { isContextOverflowErrorMessage } from '@cindy/maker-shared/context-overflow-error';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { probeRemoteText, requestRemoteText } from '../utility-model/remoteText.js';
import { remoteVisibleSessionSql } from '../localDb/ipc/botRemoteVisibility.js';
import {
  createMessage,
  broadcastMessageAgentMetaUpdate,
  subscribeSessionMessageBroadcast,
} from '../localDb/ipc/messages.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { extractText as extractStoredMessageText } from '../sessionTaskSummary.logic.js';
import {
  requestExplicitUtilityText,
  requestUtilityText,
} from '../utility-model/oneShotCandidates.js';
import {
  isVoiceCompanionBindingValid,
  isVoiceSessionBindingValid,
  readVoiceCompanionCallBinding,
  readVoiceCompanionRoute,
  readVoiceSessionRoute,
} from './semanticExit.js';
import {
  dispatchVoiceTask,
  dispatchVoiceTaskWithReceipt,
  listVoiceTasks,
  manageVoiceSessionQueue,
  openVoiceTask,
  readVoiceCallMemory,
  readVoiceCallUserMemory,
  readVoiceCallUserName,
  readVoiceSessionState,
  stopVoiceSessionTurn,
  subscribeVoiceSessionActivity,
  type VoiceOpenTaskResult,
  type VoiceSessionQueueAction,
  type VoiceSessionQueueManageResult,
  type VoiceSessionStopResult,
  type VoiceTaskDispatchResult,
  type VoiceTaskListResult,
  type VoiceTaskListView,
} from './taskBridge.js';
import { createLogger } from '../logger.js';
import type { ForwardedRequestSource } from '../../shared/forwardedRequest.js';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

const log = createLogger('voice-conversation');
const PROBE_WARNING_INTERVAL_MS = 60_000;
const lastProbeWarnings = new Map<string, number>();

function warnRemoteSpeechProbe(error: unknown): void {
  const message = error instanceof Error ? error.message : undefined;
  const code = message === 'REMOTE_TEXT_TIMEOUT' || message === 'REMOTE_TEXT_UNSUPPORTED' ||
    message === 'REMOTE_TEXT_UNAVAILABLE' ? message : 'REMOTE_TEXT_UNKNOWN';
  const now = Date.now();
  const last = lastProbeWarnings.get(code);
  if (last !== undefined && now >= last && now - last < PROBE_WARNING_INTERVAL_MS) return;
  lastProbeWarnings.set(code, now);
  log.warn('remote speech probe failed', { code });
}

const DEFAULT_POLL_MS = 600;
const WAKEUP_POLL_MS = 50;
const CHAT_SYNC_DEBOUNCE_MS = 150;
const LIVE_CONTEXT_READ_TIMEOUT_MS = 1_500;
const ACTIVE_TASKS_SYNC_MIN_INTERVAL_MS = 5_000;
const PROGRESS_INITIAL_DELAY_MS = 18_000;
const PROGRESS_MIN_INTERVAL_MS = 60_000;
const PROGRESS_MAX_UPDATES = 4;
const POLL_OUTCOME_PAGE_SIZE = 200;
const POLL_PROGRESS_LIMIT = 60;

type PollMessageRow = {
  rowid: number;
  clientId: string | null;
  role: string;
  content: string;
  meta: string | null;
};

type ParsedPollRow = {
  row: PollMessageRow;
  meta: Record<string, unknown> | null;
};

function parsePollMessageMeta(raw: string | null): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isDeliverableAssistantRow(
  row: { role: string; content: string },
  meta: Record<string, unknown> | null,
): boolean {
  if (row.role !== 'assistant' || !meta) return false;
  if (meta.turnCompleted !== true || meta.voiceCall || meta.assistantPhase === 'commentary') {
    return false;
  }
  return extractStoredMessageText(row.content, row.role).trim().length > 0;
}

function pickEarliestCandidate(
  firstAssistant: ParsedPollRow | null,
  firstError: ParsedPollRow | null,
): ParsedPollRow | null {
  if (!firstAssistant) return firstError;
  if (!firstError) return firstAssistant;
  return firstAssistant.row.rowid <= firstError.row.rowid ? firstAssistant : firstError;
}

const READ_TIMEOUT_SENTINEL = Symbol('voice-read-timeout');

function withReadTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | typeof READ_TIMEOUT_SENTINEL> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<typeof READ_TIMEOUT_SENTINEL>((resolve) => {
      timer = setTimeout(() => resolve(READ_TIMEOUT_SENTINEL), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function computeLiveStateFingerprint(state: VoiceCallLiveSessionState): string {
  return JSON.stringify({
    phase: state.phase,
    activeTurnRunning: state.activeTurnRunning,
    currentActionSummary: state.currentActionSummary ?? null,
    pendingInteractionCount: state.pendingInteractionCount ?? 0,
    pendingInteraction: state.pendingInteraction
      ? {
          requestId: state.pendingInteraction.requestId,
          kind: state.pendingInteraction.kind,
          summary: state.pendingInteraction.summary,
          options: state.pendingInteraction.options ?? [],
        }
      : null,
    inFlightHandoffs: (state.inFlightHandoffs ?? []).map((item) => ({
      taskId: item.taskId,
      request: item.request,
      delivery: item.delivery ?? null,
    })),
    canSteer: Boolean(state.canSteer),
    canStop: Boolean(state.canStop),
    queuePaused: Boolean(state.queuePaused),
    queue: (state.queue ?? []).map((q) => ({
      id: q.id,
      position: q.position,
      consuming: Boolean(q.consuming),
      text: q.text,
    })),
  });
}

const QUOTA_ERROR_CODE_RE =
  /quota_exceeded|insufficient_quota|budget_exceeded|insufficient_balance|credit_balance_exhausted|billing_hard_limit|spend_limit|billing_error/i;
const CANCELLED_ERROR_RE =
  /\b(?:aborted|cancelled|canceled|interrupted|user_stopped|turn_aborted|abort_error)\b|已取消|已停止|用户中止|已中止/i;
const RATE_LIMIT_ERROR_RE =
  /\b(?:rate.?limit|too many requests|overloaded)\b|(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}(?:429|529)\b|\(\s*(?:429|529)\s*\))|限流|请求过于频繁|并发超限/i;
const AUTH_ERROR_RE =
  /\b(?:unauthorized|authentication(?:_failed|_error)?|invalid.?api.?key|forbidden|token.?expired)\b|(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}(?:401|403)\b|\(\s*(?:401|403)\s*\))|鉴权失败|未授权|登录失效|凭据无效/i;
const CONTEXT_TOO_LONG_RE =
  /\b(?:context[-_ ]?(?:length|window|limit|overflow)|maximum context|prompt is too long|too many tokens|token limit exceeded|max_output_tokens)\b|上下文过长|超出上下文/i;
const TIMEOUT_ERROR_RE =
  /\b(?:timed?\s*out|etimedout|esockettimedout|deadline exceeded)\b|(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}504\b|\(\s*504\s*\))|超时/i;
const NETWORK_ERROR_RE =
  /\b(?:econnrefused|econnreset|enotfound|ehostunreach|enetunreach|fetch failed|network error|socket hang up|err_tls|cert_)\b|网络(?:错误|异常|中断)|连接失败|无法连接/i;
const UPSTREAM_5XX_RE =
  /\b(?:bad gateway|service unavailable|internal server error|server_error)\b|(?:\b(?:http|status|code|error)\b[^0-9a-z]{0,10}50[023]\b|\(\s*50[023]\s*\))|服务暂时不可用|上游服务异常/i;

export function classifyVoiceTaskErrorRow(
  rawContent: string,
  parsedMeta: Record<string, unknown> | null = null,
): { kind: VoiceCallTaskErrorKind; retryable?: boolean } {
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(rawContent);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    obj = null;
  }

  const nestedError =
    obj?.error && typeof obj.error === 'object' && !Array.isArray(obj.error)
      ? (obj.error as Record<string, unknown>)
      : null;

  const readString = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
  const readStatus = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 100 && value <= 599
      ? Math.floor(value)
      : undefined;

  const reason = readString(obj?.reason) || readString(parsedMeta?.reason);
  const silentStopCause =
    readString(obj?.silentStopFailureCause) || readString(parsedMeta?.silentStopFailureCause);
  if (reason === 'silent-stop-exhausted' || Boolean(silentStopCause)) {
    return { kind: 'silent_stop', retryable: true };
  }

  const sdkError = readString(obj?.sdkError) || readString(parsedMeta?.sdkError);
  if (sdkError === 'billing_error') return { kind: 'quota', retryable: false };
  if (sdkError === 'authentication_failed') return { kind: 'auth', retryable: false };
  if (sdkError === 'rate_limit') return { kind: 'rate_limited', retryable: true };
  if (sdkError === 'server_error') return { kind: 'upstream', retryable: true };
  if (sdkError === 'context_overflow' || sdkError === 'max_output_tokens') {
    return { kind: 'context_too_long', retryable: false };
  }

  const messageText =
    readString(obj?.message) ||
    readString(nestedError?.message) ||
    readString(obj?.error) ||
    readString(obj?.detail) ||
    (obj ? '' : rawContent.trim());
  const codeText =
    readString(obj?.errorCode) ||
    readString(obj?.code) ||
    readString(nestedError?.code) ||
    readString(nestedError?.type) ||
    readString(obj?.type) ||
    sdkError ||
    readString(parsedMeta?.errorCode);
  const networkErrorCode =
    readString(obj?.networkErrorCode) ||
    (/^(?:E[A-Z0-9_]{3,}|ERR_[A-Z0-9_]+|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/.test(
      codeText,
    )
      ? codeText
      : undefined);
  const status =
    readStatus(obj?.status) ??
    readStatus(obj?.errorStatus) ??
    readStatus(obj?.statusCode) ??
    readStatus(obj?.httpStatus) ??
    readStatus(nestedError?.status) ??
    readStatus(nestedError?.statusCode) ??
    readStatus(parsedMeta?.httpStatus);
  const combined = [codeText, reason, messageText].filter(Boolean).join(' ');

  if (QUOTA_ERROR_CODE_RE.test(codeText) || isQuotaExhaustedErrorMessage(combined)) {
    return { kind: 'quota', retryable: false };
  }

  if (status !== undefined || networkErrorCode) {
    const providerClass = classifyProviderError({
      status,
      bodyText: combined,
      networkErrorCode,
    });
    switch (providerClass.code) {
      case 'QUOTA_EXCEEDED':
        return { kind: 'quota', retryable: false };
      case 'RATE_LIMITED':
        return { kind: 'rate_limited', retryable: true };
      case 'AUTH_INVALID':
      case 'AUTH_FORBIDDEN':
        return { kind: 'auth', retryable: false };
      case 'CONTEXT_TOO_LONG':
        return { kind: 'context_too_long', retryable: false };
      case 'TIMEOUT':
        return { kind: 'timeout', retryable: true };
      case 'UPSTREAM_UNREACHABLE':
        return { kind: 'network', retryable: true };
      case 'CERT_ERROR':
        return { kind: 'network', retryable: false };
      case 'UPSTREAM_ERROR':
        return { kind: 'upstream', retryable: true };
      default:
        break;
    }
  }

  if (CANCELLED_ERROR_RE.test(combined)) return { kind: 'cancelled', retryable: false };
  if (RATE_LIMIT_ERROR_RE.test(combined)) return { kind: 'rate_limited', retryable: true };
  if (AUTH_ERROR_RE.test(combined)) return { kind: 'auth', retryable: false };
  if (
    reason === 'context-overflow' ||
    isContextOverflowErrorMessage(combined) ||
    CONTEXT_TOO_LONG_RE.test(combined)
  ) {
    return { kind: 'context_too_long', retryable: false };
  }
  if (TIMEOUT_ERROR_RE.test(combined)) return { kind: 'timeout', retryable: true };
  if (NETWORK_ERROR_RE.test(combined)) return { kind: 'network', retryable: true };
  if (UPSTREAM_5XX_RE.test(combined)) return { kind: 'upstream', retryable: true };

  return { kind: 'unknown', retryable: false };
}

export type VoiceChatMessageSnapshot = {
  role: 'user' | 'assistant' | 'error';
  text: string;
  at?: string;
  completed?: boolean;
};

export type VoiceChatStateSnapshot = {
  ok?: boolean;
  sessionId?: string;
  isCurrent?: boolean;
  title?: string;
  project?: string;
  session: VoiceCallLiveSessionState | null;
  recentMessages: VoiceChatMessageSnapshot[];
  reason?: string;
};

export type VoiceChatSyncUpdate = {
  sessionTitle?: string;
  messages: VoiceChatMessageSnapshot[];
  state: VoiceCallLiveSessionState | null;
  activeTasksUpdate?: {
    count: number;
    summary: string;
    changedToEmpty?: boolean;
  };
};

export type VoiceNativeHandoffReceipt = {
  accepted: boolean;
  taskId?: string;
  delivery?: 'started' | 'queued' | 'steered' | 'already-active';
  queuedMessageId?: string;
  queuePosition?: number;
  activeTurnRunning?: boolean;
  canSteer?: boolean;
  reason?: string;
};

type VoiceInputSettingsSnapshot = {
  language?: string;
  dictionaryEntries?: readonly { text: string; source?: string; frequency?: number }[];
};

function resolveVoiceTranscriptionLanguage(
  settingsLanguage: string | undefined,
  locale: string | undefined,
): string | undefined {
  const explicit = settingsLanguage?.trim().toLowerCase();
  if (explicit && explicit !== 'auto') {
    const match = /^([a-z]{2})(?:[-_]|$)/.exec(explicit);
    if (match) return match[1];
  }
  const loc = locale?.trim().toLowerCase();
  if (loc && /^zh(?:[-_]|$)/.test(loc)) return 'zh';
  return undefined;
}

function classifyHandoffError(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  if (name === 'BotRouteWaitingForIdleError') return 'route_waiting_idle';
  if (name === 'BotCapabilityRefreshDeferredError') return 'capability_refresh_deferred';
  if (
    message === 'call_ended' ||
    message === 'call_owner_changed' ||
    message === 'call_binding_changed'
  ) {
    return message;
  }
  return 'dispatch_failed';
}

function formatCallCurrentTime(locale: string | undefined, now = new Date()): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const formatted = new Intl.DateTimeFormat(locale || undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
    return tz ? `${formatted} (${tz})` : formatted;
  } catch {
    return now.toISOString();
  }
}

function formatMainChatTurnTime(
  createdAt: number | string | null | undefined,
  locale: string | undefined,
): string | undefined {
  if (createdAt === null || createdAt === undefined) return undefined;
  const ms = typeof createdAt === 'number' ? createdAt : Date.parse(String(createdAt));
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  }
}

function remoteSpeechPrompt(prompt: string): string {
  if (prompt.length <= REMOTE_TEXT_INPUT_CHARS) return prompt;
  const context: {
    reference: string;
    conversation: { role: string; text: string }[];
    handoffs: { result?: string }[];
    taskResult?: string;
  } = JSON.parse(prompt);
  let size = prompt.length;
  const repeated = context.handoffs.findLast(item => item.result === context.taskResult);
  if (repeated && context.taskResult !== undefined) {
    size -= JSON.stringify(context.taskResult).length + ',"result":'.length;
    delete repeated.result;
  }
  for (const handoff of context.handoffs) {
    if (size <= REMOTE_TEXT_INPUT_CHARS) break;
    if (handoff.result === undefined) continue;
    size -= JSON.stringify(handoff.result).length + ',"result":'.length;
    delete handoff.result;
  }
  if (size > REMOTE_TEXT_INPUT_CHARS) {
    size -= JSON.stringify(context.reference).length - 2;
    context.reference = '';
  }
  while (size > REMOTE_TEXT_INPUT_CHARS && context.conversation.length > 1) {
    size -= JSON.stringify(context.conversation.shift()).length + 1;
  }
  while (size > REMOTE_TEXT_INPUT_CHARS && context.handoffs.length) {
    size -= JSON.stringify(context.handoffs.shift()).length + (context.handoffs.length ? 1 : 0);
  }
  const shorten = (text: string) => {
    const chars = Array.from(text);
    return chars.slice(Math.ceil(chars.length / 2)).join('');
  };
  let bounded = JSON.stringify(context);
  while (bounded.length > REMOTE_TEXT_INPUT_CHARS) {
    const latest = context.conversation.at(-1);
    if (context.taskResult && context.taskResult.length > (latest?.text.length ?? 0)) {
      context.taskResult = shorten(context.taskResult);
    } else if (latest?.text) {
      latest.text = shorten(latest.text);
    } else {
      throw new Error('call_response_failed');
    }
    bounded = JSON.stringify(context);
  }
  return bounded;
}

type VoiceRoute = NonNullable<Awaited<ReturnType<typeof readVoiceCompanionRoute>>>;

function sameVoiceRoute(route: VoiceRoute, latest: VoiceRoute | null): boolean {
  return latest?.providerId === route.providerId && latest.agentDeviceId === route.agentDeviceId &&
    latest.agentKind === route.agentKind && latest.model === route.model;
}

export class CompanionSpeechUnsupportedError extends Error {
  constructor(reason: 'remote' | 'subscription' | 'acp' = 'acp') {
    super(reason === 'remote'
      ? 'The model is on another computer. Speech synthesis is not supported yet.'
      : reason === 'subscription'
        ? 'This subscription model is on another computer. Speech synthesis is not supported. Try realtime voice instead.'
        : 'This companion does not support speech synthesis calls.');
  }
}

export class CompanionCallDialogue {
  private context: VoiceCallContext | undefined;
  private readonly excludedFromNativeResume = new Set<string>();
  private readonly db = getCurrentDbClientSnapshot();
  private readonly owner = activeOwnerScopeKey();
  private readonly broadcastScope = captureDataOwnerBroadcastScope();
  private saveTail: Promise<unknown> = Promise.resolve();
  private saved = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDelayMs = Number.POSITIVE_INFINITY;
  private chatSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private syncingChat = false;
  private chatSyncQueued = false;
  private chatSyncStartRowId = 0;
  private readonly syncedChatRowIds = new Set<number>();
  private readonly deliveredResultRowIds = new Set<number>();
  private readonly handoffReceipts = new Map<string, VoiceTaskDispatchResult>();
  private readonly steeredHandoffTargetTurnIds = new Map<string, string>();
  private latestLiveState: VoiceCallLiveSessionState | null = null;
  private liveStateReadId = 0;
  private appliedLiveStateReadId = 0;
  private observedMainChat: VoiceCallMainChatTurn[] = [];
  private observedActiveTasks: VoiceCallActiveTaskSummary[] = [];
  private lastSyncedStateFingerprint: string | null = null;
  private lastSyncedActiveTasksFingerprint: string | null = null;
  private lastActiveTasksSyncCheckAt = 0;
  private forceActiveTasksCheck = false;
  private activeTasksRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly announcedInteractionIds = new Set<string>();
  private unsubscribeBroadcast: (() => void) | undefined;
  private unsubscribeActivity: (() => void) | undefined;
  private ended = false;
  private dialedReply: ResolvedVoiceReply = null;
  private dialedBinding?: VoiceRoute;
  private failedReply?: AbortSignal;
  private clearBoundary: number | null = null;
  private polling = false;
  private knownInputs = new Map<string, string>();
  private nativeReference: NativeVoiceCallReference = {
    companionName: 'Cindy',
    identity: '',
  };
  private transcriptionPromptText = '';
  private transcriptionLanguageValue: string | undefined;
  private isChineseCall = true;
  private readonly progressStates = new Map<
    string,
    { acceptedAt: number; lastSentAt: number; lastKey: string; sentCount: number }
  >();
  private readonly pendingNativeUserInputs: Array<{ id: string; at: number }> = [];
  private lastHandoffRequestInput: { id: string; at: number } | null = null;

  constructor(
    private readonly input: {
      callId: string;
      botId?: string;
      sessionId: string;
      mode?: 'speech' | 'realtime';
      allowProviderShare?: boolean;
      emit(record: VoiceCallRecord, replyModelUnavailable?: boolean): void;
      resolveReply?(botId: string): ResolvedVoiceReply;
      nativeResult?(taskId: string, text: string): void;
      nativeProgress?(taskId: string, progress: VoiceCallTaskProgress): boolean | void;
      nativeChatSync?(update: VoiceChatSyncUpdate): unknown;
      getLocale?(): string;
      getVoiceInputSettings?(): VoiceInputSettingsSnapshot;
      now?(): number;
    },
  ) {}

  private async readActiveRoute() {
    if (this.input.botId) {
      return readVoiceCompanionRoute(this.input.botId, this.input.sessionId, this.input.mode ?? 'speech');
    }
    if (typeof readVoiceSessionRoute === 'function') {
      return readVoiceSessionRoute(this.input.sessionId);
    }
    return null;
  }

  private resolveReply(binding: VoiceRoute): ResolvedVoiceReply {
    if (!this.input.botId || binding.agentDeviceId || this.input.mode === 'realtime') return null;
    try {
      return this.input.resolveReply?.(this.input.botId) ?? null;
    } catch {
      throw new Error('call_reply_model_unavailable');
    }
  }

  private checkedReply(binding: VoiceRoute): ResolvedVoiceReply {
    const reply = this.resolveReply(binding);
    const initial = this.dialedReply;
    if (initial || reply) {
      if (!initial || !reply || !this.dialedBinding || !sameVoiceRoute(this.dialedBinding, binding) ||
          initial.pin !== reply.pin || initial.layer !== reply.layer || initial.endpoint !== reply.endpoint ||
          initial.reasoningEffort !== reply.reasoningEffort || !initial.current())
        throw new Error('call_model_unavailable');
    }
    return reply;
  }

  private async hasValidTargetBinding(): Promise<boolean> {
    if (this.input.botId) {
      if (typeof isVoiceCompanionBindingValid === 'function') {
        return isVoiceCompanionBindingValid(this.input.botId, this.input.sessionId);
      }
      return Boolean(await readVoiceCompanionRoute(this.input.botId, this.input.sessionId, this.input.mode ?? 'speech'));
    }
    if (typeof isVoiceSessionBindingValid === 'function') {
      return isVoiceSessionBindingValid(this.input.sessionId, this.input.allowProviderShare);
    }
    return Boolean(await this.readActiveRoute());
  }

  private current = (): boolean =>
    !isAppSessionBoundaryPending() &&
    this.owner === activeOwnerScopeKey() &&
    this.db === getCurrentDbClientSnapshot();

  private assertCurrent = (): void => {
    if (!this.current()) throw new Error('call_owner_changed');
  };

  private assertActive = (): void => {
    this.assertCurrent();
    if (this.ended) throw new Error('call_ended');
  };

  private createAuthorizationGuard() {
    const validate = async () => {
      this.assertCurrent();
      if (this.ended) throw new Error('call_ended');
      const row = await this.db!.client.queryOne<{ clearedAt: number | null }>(
        'SELECT cleared_at AS clearedAt FROM sessions WHERE id = ?',
        [this.input.sessionId],
      );
      if (
        !row ||
        row.clearedAt !== this.clearBoundary ||
        !(await this.hasValidTargetBinding())
      )
        throw new Error('call_binding_changed');
      this.assertCurrent();
    };
    return { validate, assertCurrent: this.assertActive };
  }

  private buildInFlightHandoffs(now = (this.input.now ?? Date.now)()): VoiceCallInFlightHandoff[] {
    const active = (this.context?.record.handoffs ?? []).filter(
      (item) => item.state === 'accepted' || item.state === 'sending',
    );
    if (active.length === 0) return [];
    return active.slice(-6).map((item) => {
      const acceptedAt = this.progressStates.get(item.id)?.acceptedAt ?? now;
      const receiptDelivery = this.handoffReceipts.get(item.id)?.delivery;
      const delivery: VoiceCallHandoffDelivery | undefined =
        receiptDelivery === 'steered'
          ? 'steer'
          : receiptDelivery === 'queued'
            ? 'queue'
            : undefined;
      return {
        taskId: item.id,
        request: inlineUntrusted(item.text, 120) || '(in progress)',
        ...(delivery ? { delivery } : {}),
        elapsedSec: Math.max(0, Math.round((now - acceptedAt) / 1000)),
      };
    });
  }

  private attachInFlightHandoffs(
    state: VoiceCallLiveSessionState | null,
    now = (this.input.now ?? Date.now)(),
  ): VoiceCallLiveSessionState | null {
    const inFlight = this.buildInFlightHandoffs(now);
    if (inFlight.length === 0) {
      if (state && 'inFlightHandoffs' in state) {
        const { inFlightHandoffs: _unused, ...rest } = state;
        return rest;
      }
      return state;
    }
    if (!state) {
      return {
        phase: 'running',
        activeTurnRunning: true,
        inFlightHandoffs: inFlight,
      };
    }
    return {
      ...state,
      inFlightHandoffs: inFlight,
    };
  }

  private async readLiveStateBounded(
    targetSessionId = this.input.sessionId,
  ): Promise<{ ok: true; state: VoiceCallLiveSessionState | null } | { ok: false }> {
    try {
      if (typeof readVoiceSessionState !== 'function') return { ok: true, state: null };
      const res = await withReadTimeout(
        readVoiceSessionState(targetSessionId),
        LIVE_CONTEXT_READ_TIMEOUT_MS,
      );
      if (res === READ_TIMEOUT_SENTINEL) {
        log.warn('voice live state read timed out', { callId: this.input.callId });
        return { ok: false };
      }
      return { ok: true, state: res };
    } catch {
      return { ok: false };
    }
  }

  private async readLiveStateSafe(targetSessionId = this.input.sessionId): Promise<VoiceCallLiveSessionState | null> {
    const res = await this.readLiveStateBounded(targetSessionId);
    return res.ok ? res.state : null;
  }

  private async refreshLiveState(): Promise<void> {
    const readId = ++this.liveStateReadId;
    const result = await this.readLiveStateBounded();
    if (result.ok && result.state && readId > this.appliedLiveStateReadId && !this.ended && this.current()) {
      this.appliedLiveStateReadId = readId;
      this.latestLiveState = result.state;
    }
  }

  private async readActiveTasksSnapshotBounded(): Promise<
    { ok: true; tasks: VoiceCallActiveTaskSummary[] } | { ok: false }
  > {
    try {
      if (typeof listVoiceTasks === 'function') {
        const listed = await withReadTimeout(
          listVoiceTasks({ view: 'all', limit: 20, currentSessionId: this.input.sessionId }),
          LIVE_CONTEXT_READ_TIMEOUT_MS,
        );
        if (listed === READ_TIMEOUT_SENTINEL) {
          log.warn('voice active tasks read timed out', { callId: this.input.callId });
          return { ok: false };
        }
        if (listed.ok) {
          const mapped: VoiceCallActiveTaskSummary[] = listed.tasks
            .filter((item) => item.id !== this.input.sessionId)
            .map((item) => ({
              id: item.id,
              title: item.title,
              ...(item.project ? { project: item.project } : {}),
              running: item.phase === 'running',
              phase: item.phase,
              attention: item.attention,
              ...((item.action || item.preview) ? { summary: (item.action || item.preview)!.slice(0, 120) } : {}),
            }));
          return { ok: true, tasks: mapped };
        }
      }
    } catch {
    }
    if (!this.db) return { ok: true, tasks: [] };
    try {
      const queried = await withReadTimeout(
        this.db.client.query<{
          id: string;
          title: string | null;
          workingDir: string | null;
          projectDir: string | null;
          workspaceKind: string | null;
          summary: string | null;
          listPreview: string | null;
          activeTurnStartedAt: number | null;
          lastTurnEndedAt: number | null;
        }>(
          `SELECT id, title, working_dir AS workingDir, project_dir AS projectDir,
              workspace_kind AS workspaceKind, summary, list_preview AS listPreview,
              active_turn_started_at AS activeTurnStartedAt,
              last_turn_ended_at AS lastTurnEndedAt
            FROM sessions
            WHERE status = 'active'
              AND hidden_at IS NULL
              AND id != ?
              AND source IN ('desktop', 'scheduler', 'learn', 'plugin', 'shared')
              AND (orca_role IS NULL OR orca_role != 'worker') AND orca_remote_lead IS NULL
            ORDER BY COALESCE(last_activity_at, user_send_at, created_at) DESC
            LIMIT 20`,
          [this.input.sessionId],
        ),
        LIVE_CONTEXT_READ_TIMEOUT_MS,
      );
      if (queried === READ_TIMEOUT_SENTINEL) {
        log.warn('voice active tasks query timed out', { callId: this.input.callId });
        return { ok: false };
      }
      const tasks: VoiceCallActiveTaskSummary[] = [];
      for (const row of queried) {
        const title = (row.title ?? '').trim();
        if (!title) continue;
        const dir =
          row.workspaceKind === 'dialogue'
            ? ''
            : (row.projectDir || row.workingDir || '').trim();
        const project = dir ? path.basename(dir) : undefined;
        const running =
          typeof row.activeTurnStartedAt === 'number' &&
          (typeof row.lastTurnEndedAt !== 'number' ||
            row.activeTurnStartedAt > row.lastTurnEndedAt);
        const summary = (row.summary || row.listPreview || '').trim();
        tasks.push({
          id: row.id,
          title,
          ...(project ? { project } : {}),
          running,
          ...(summary ? { summary: summary.slice(0, 120) } : {}),
        });
      }
      return { ok: true, tasks };
    } catch {
      return { ok: false };
    }
  }

  private async readActiveTasksSnapshot(): Promise<VoiceCallActiveTaskSummary[]> {
    const res = await this.readActiveTasksSnapshotBounded();
    return res.ok ? res.tasks : [];
  }

  async start(): Promise<void> {
    this.assertActive();
    const isCompanion = Boolean(this.input.botId);
    if (!this.db) throw new Error('call_model_unavailable');
    if (this.input.botId) {
      const binding = await readVoiceCompanionCallBinding(this.input.botId, this.input.sessionId, this.input.mode ?? 'speech');
      this.assertActive();
      if (!binding) throw new Error('call_model_unavailable');
      if (typeof binding === 'string' && this.input.mode !== 'realtime') {
        throw new CompanionSpeechUnsupportedError(binding);
      }
      if (typeof binding !== 'string') {
        this.dialedBinding = binding;
        this.dialedReply = this.resolveReply(binding);
      }
      if (typeof binding !== 'string' && binding.agentDeviceId) {
        try {
          await probeRemoteText(binding.agentDeviceId);
        } catch (error) {
          warnRemoteSpeechProbe(error);
          throw new Error('call_model_unavailable');
        }
        this.assertActive();
        const latest = await this.readActiveRoute();
        this.assertActive();
        if (!sameVoiceRoute(binding, latest)) throw new Error('call_model_unavailable');
      }
    } else if (!(await this.hasValidTargetBinding())) {
      throw new Error('call_model_unavailable');
    }

    let name = 'Cindy';
    let identity = '';
    let userContext = '';
    let botMemory = '';
    let userMemory = '';
    let taskTitle: string | undefined;
    let projectName: string | undefined;
    let workingDir: string | undefined;

    if (isCompanion && this.input.botId) {
      const profile = await this.db.client.queryOne<{
        name: string;
        identity: string;
        configuration: string;
        clearedAt: number | null;
      }>(
        `SELECT p.display_name AS name, v.identity_source AS identity, v.capabilities_json AS configuration,
          s.cleared_at AS clearedAt FROM bot_profiles p
          JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
          JOIN sessions s ON s.id = p.canonical_session_id
          WHERE p.id = ? AND s.id = ?`,
        [this.input.botId, this.input.sessionId],
      );
      if (!profile) throw new Error('call_profile_unavailable');
      this.clearBoundary = profile.clearedAt;
      name = profile.name;
      identity = profile.identity;
      try {
        const config = JSON.parse(profile.configuration) as {
          userContextSource?: unknown;
          memory?: boolean;
        };
        if (typeof config.userContextSource === 'string')
          userContext = config.userContextSource.slice(0, 16_000);
        if (config.memory !== false) {
          botMemory = (await readVoiceCallMemory(this.input.botId).catch(() => '')).slice(0, 16_000);
          try {
            if (typeof readVoiceCallUserMemory === 'function') {
              userMemory = (await readVoiceCallUserMemory().catch(() => '')).slice(0, 16_000);
            }
          } catch {
            userMemory = '';
          }
        }
      } catch {
      }
    } else {
      let sessionRow: {
        title?: string | null;
        workspaceKind?: string | null;
        workingDir?: string | null;
        projectDir?: string | null;
        summary?: string | null;
        clearedAt: number | null;
      } | null = null;
      try {
        sessionRow =
          (await this.db.client.queryOne<{
            title: string | null;
            workspaceKind: string | null;
            workingDir: string | null;
            projectDir: string | null;
            summary: string | null;
            clearedAt: number | null;
          }>(
            `SELECT title, workspace_kind AS workspaceKind, working_dir AS workingDir,
              project_dir AS projectDir, summary, cleared_at AS clearedAt
            FROM sessions WHERE id = ?`,
            [this.input.sessionId],
          )) ?? null;
      } catch {
        sessionRow =
          (await this.db.client.queryOne<{ clearedAt: number | null }>(
            'SELECT cleared_at AS clearedAt FROM sessions WHERE id = ?',
            [this.input.sessionId],
          )) ?? null;
      }
      if (!sessionRow) throw new Error('call_profile_unavailable');
      this.clearBoundary = sessionRow.clearedAt;
      taskTitle = (sessionRow.title ?? '').trim() || undefined;
      const dir =
        sessionRow.workspaceKind === 'dialogue'
          ? ''
          : (sessionRow.projectDir || sessionRow.workingDir || '').trim();
      workingDir = dir || undefined;
      projectName = dir ? path.basename(dir) : undefined;
      identity = (sessionRow.summary ?? '').trim().slice(0, 16_000);
      try {
        if (typeof readVoiceCallUserMemory === 'function') {
          userMemory = (await readVoiceCallUserMemory().catch(() => '')).slice(0, 16_000);
        }
      } catch {
        userMemory = '';
      }
    }

    const recent = await this.db.client.query<{
      rowid?: number;
      role: string;
      content: string;
      createdAt?: number | string | null;
    }>(
      `SELECT rowid, role, content, created_at AS createdAt FROM messages WHERE session_id = ? AND rewind_at IS NULL
        AND role IN ('user','assistant') AND content NOT IN ('','""')
        AND (? IS NULL OR created_at > ?) ORDER BY created_at DESC LIMIT 12`,
      [this.input.sessionId, this.clearBoundary, this.clearBoundary],
    );
    const maxRow = await this.db.client
      .queryOne<{ maxRowId: number | null }>(
        'SELECT COALESCE(MAX(rowid), 0) AS maxRowId FROM messages WHERE session_id = ?',
        [this.input.sessionId],
      )
      .catch(() => null);
    this.chatSyncStartRowId = typeof maxRow?.maxRowId === 'number' ? maxRow.maxRowId : 0;
    this.assertActive();
    const [activeTasks] = await Promise.all([
      this.readActiveTasksSnapshot(),
      this.refreshLiveState(),
    ]);
    const liveSessionState = this.latestLiveState;
    this.observedActiveTasks = activeTasks;
    this.lastSyncedStateFingerprint = liveSessionState
      ? computeLiveStateFingerprint(liveSessionState)
      : null;
    this.lastActiveTasksSyncCheckAt = (this.input.now ?? Date.now)();
    this.assertActive();
    const locale = (() => {
      try {
        return this.input.getLocale?.();
      } catch {
        return undefined;
      }
    })();
    const mainChat = [...recent]
      .reverse()
      .map((row) => {
        const at = formatMainChatTurnTime(row.createdAt, locale);
        return {
          role: row.role,
          content: extractStoredMessageText(row.content, row.role),
          ...(at ? { at } : {}),
        };
      })
      .filter((row) => row.content.trim().length > 0);
    this.observedMainChat = mainChat.slice(-16);
    const userName = (() => {
      try {
        return typeof readVoiceCallUserName === 'function' ? readVoiceCallUserName() : '';
      } catch {
        return '';
      }
    })();
    const voiceSettings = (() => {
      try {
        return this.input.getVoiceInputSettings?.();
      } catch {
        return undefined;
      }
    })();
    this.isChineseCall =
      (typeof locale === 'string' && /^zh(?:[-_]|$)/i.test(locale.trim())) ||
      (!locale && /[\u4e00-\u9fff]/.test(`${name}\n${taskTitle ?? ''}\n${identity}`));
    this.lastSyncedActiveTasksFingerprint = buildCompactActiveTasksSummary(activeTasks, {
      zh: this.isChineseCall,
    }).fingerprint;
    this.transcriptionLanguageValue = resolveVoiceTranscriptionLanguage(
      voiceSettings?.language,
      locale,
    );
    this.nativeReference = {
      companionName: name,
      identity,
      ...(!isCompanion ? { targetKind: 'session' as const } : {}),
      ...(taskTitle ? { taskTitle } : {}),
      ...(projectName ? { projectName } : {}),
      ...(workingDir ? { workingDir } : {}),
      ...(userName ? { userName } : {}),
      ...(userContext ? { userContext } : {}),
      ...(locale ? { locale } : {}),
      currentTime: formatCallCurrentTime(locale),
      ...(userMemory ? { userMemory } : {}),
      ...(botMemory ? { botMemory } : {}),
      ...(activeTasks.length ? { activeTasks } : {}),
      ...(liveSessionState ? { liveSessionState } : {}),
      ...(mainChat.length ? { mainChat } : {}),
    };
    this.transcriptionPromptText = '';
    const legacyMemory = [userMemory, botMemory].filter(Boolean).join('\n\n');
    const contextIdentity = isCompanion
      ? `${name}\n${identity}\n${userContext}`
      : [
          `Cindy`,
          taskTitle ? `Task: ${taskTitle}` : '',
          projectName ? `Project: ${projectName}` : '',
          identity,
        ]
          .filter(Boolean)
          .join('\n');
    this.context = new VoiceCallContext({
      callId: this.input.callId,
      identity: contextIdentity.slice(0, 32_000),
      reference: JSON.stringify({
        mainChat,
        memoryIndex: legacyMemory,
        ...(activeTasks.length ? { activeTasks } : {}),
      }).slice(-40_000),
      generate: async (prompt, systemPrompt, signal, onText) => {
        this.assertActive();
        this.failedReply = undefined;
        try {
          const binding = await this.readActiveRoute();
          this.assertActive();
          if (signal.aborted) throw new Error('call_response_failed');
          if (binding) {
            const reply = this.checkedReply(binding);
            const route = reply?.route ?? binding;
            const active = () => !signal.aborted && this.current() && !this.ended;
            const options = {
              ...route, systemPrompt, signal, maxTokens: 4_096, timeoutMs: 60_000, onText,
              ...(reply?.reasoningEffort ? { reasoningEffort: reply.reasoningEffort } : { disableReasoning: true }),
              beforeDispatch: async (actual?: VoiceRoute) => {
                if (!active() || (reply && !actual) || (actual && !sameVoiceRoute(route, actual))) return false;
                const latest = await this.readActiveRoute();
                if (!active() || !latest || !sameVoiceRoute(binding, latest)) return false;
                try {
                  this.checkedReply(latest);
                  return active() && (!reply || reply.current());
                } catch {
                  return false;
                }
              },
            };
            if (route.agentDeviceId) {
              return await requestRemoteText(remoteSpeechPrompt(prompt), { ...options, agentDeviceId: route.agentDeviceId });
            }
            const result = await requestExplicitUtilityText(prompt, {
              source: 'voice-dialogue',
              sessionId: this.input.sessionId,
              ...options,
            });
            if (!result.ok) throw new Error('call_response_failed');
            return result.text;
          }
          if (isCompanion) throw new Error('call_model_unavailable');
        } catch (error) {
          if (this.input.resolveReply && !this.dialedBinding?.agentDeviceId &&
              !signal.aborted && this.current() && !this.ended)
            this.failedReply = signal;
          throw error;
        }
        if (typeof requestUtilityText !== 'function') {
          throw new Error('call_model_unavailable');
        }
        const { getMaker } = await import('../maker-host/index.js');
        const result = await requestUtilityText(getMaker(), prompt, {
          source: 'voice-dialogue',
          sessionId: this.input.sessionId,
          systemPrompt,
          signal,
          maxTokens: 4_096,
          timeoutMs: 60_000,
          disableReasoning: true,
          onText,
          beforeDispatch: async () => {
            if (!this.current() || this.ended) return false;
            return this.current() && !this.ended && (await this.hasValidTargetBinding());
          },
        });
        if (!result.ok) throw new Error('call_response_failed');
        return result.text;
      },
      handoff: async ({ id, inputId, original, supplement, delivery }) => {
        this.assertCurrent();
        if (this.ended) return false;
        const source: ForwardedRequestSource = { sessionId: this.input.sessionId, clientId: inputId,
          plainBody: true, delegatedText: original };
        const authorizationGuard = this.createAuthorizationGuard();
        const turns = this.context?.record.turns ?? [];
        const currentIndex = turns.findIndex((turn) => turn.id === inputId);
        const recentTurns = (currentIndex >= 0 ? turns.slice(0, currentIndex) : turns).filter(
          (turn) => turn.complete !== false && !turn.failed && turn.text.trim().length > 0,
        );
        const message = formatVoiceCallHandoffMessage({
          original,
          supplement,
          recentTurns,
        });
        let receipt: VoiceTaskDispatchResult = { ok: false };
        try {
          const payload = {
            targetSessionId: this.input.sessionId,
            clientId: id,
            message,
            persistedContent: original,
            autoReviewUserText: { kind: 'agent-request' as const, request: source },
            resumeWithStoredPermissionMode: true as const,
            authorizationGuard,
            ...(delivery ? { delivery } : {}),
          };
          let dispatchWithReceiptFn: typeof dispatchVoiceTaskWithReceipt | undefined;
          try {
            if (typeof dispatchVoiceTaskWithReceipt === 'function') {
              dispatchWithReceiptFn = dispatchVoiceTaskWithReceipt;
            }
          } catch {
            dispatchWithReceiptFn = undefined;
          }
          receipt = dispatchWithReceiptFn
            ? await dispatchWithReceiptFn(payload)
            : { ok: await dispatchVoiceTask(payload) };
        } catch (error) {
          const reason = classifyHandoffError(error);
          this.handoffReceipts.set(id, { ok: false, reason });
          log.warn('call task handoff failed', {
            callId: this.input.callId,
            clientId: id,
            reason,
          });
          return false;
        }
        const accepted = receipt.ok;
        this.handoffReceipts.set(id, receipt);
        if (accepted && receipt.delivery === 'steered' && receipt.activeTurnClientId) {
          this.recordSteeredHandoffTarget(id, receipt.activeTurnClientId);
        }
        log.info('call task handoff', {
          callId: this.input.callId,
          clientId: id,
          accepted,
          ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
          ...(receipt.queuePosition !== undefined ? { queuePosition: receipt.queuePosition } : {}),
          priorTurns: recentTurns.length,
        });
        if (accepted && !this.ended) {
          const now = (this.input.now ?? Date.now)();
          this.progressStates.set(id, {
            acceptedAt: now,
            lastSentAt: 0,
            lastKey: '',
            sentCount: 0,
          });
          this.ensureMessageSubscription();
          this.schedulePoll();
          this.scheduleChatSync();
        }
        return accepted;
      },
      changed: (record, persist) => {
        if (this.current()) {
          if (this.failedReply && !this.failedReply.aborted && record.turns.at(-1)?.failed) {
            this.failedReply = undefined;
            this.input.emit(record, true);
          } else this.input.emit(record);
        }
        if (persist) this.save(record);
      },
      result: this.input.nativeResult,
    });
    this.save(this.context.record);
    await this.saveTail;
    this.assertActive();
    if (!this.saved) throw new Error('call_record_unavailable');
    this.input.emit(this.context.record);
    if (this.input.nativeChatSync) {
      this.ensureMessageSubscription();
    }
  }

  nativeContext(): NativeVoiceCallReference {
    this.assertActive();
    return this.nativeReference;
  }
  openingGreetingText(): string {
    this.assertActive();
    return buildVoiceOpeningGreeting(this.nativeReference);
  }
  recordOpeningGreeting(text: string): boolean {
    this.assertActive();
    const trimmed = text.trim();
    if (!trimmed) return false;
    return this.context?.recordNativeTurn(`opening-greeting:${this.input.callId}`, 'assistant', trimmed, true) ?? false;
  }
  nativeReconnectContext(options?: { excludeTurnId?: string }): NativeVoiceCallReference {
    this.assertActive();
    const excludeTurnId = options?.excludeTurnId;
    const callResumeTurns = (this.context?.record.turns ?? [])
      .filter(
        (turn) =>
          turn.complete !== false &&
          !turn.failed &&
          !this.excludedFromNativeResume.has(turn.id) &&
          turn.id !== excludeTurnId &&
          turn.text.trim().length > 0,
      )
      .slice(-12)
      .map((turn) => ({ role: turn.role, content: turn.text }));
    const liveSessionState = this.attachInFlightHandoffs(this.latestLiveState);
    const { activeTasks: _initialActiveTasks, liveSessionState: _initialLiveState, ...baseReference } =
      this.nativeReference;
    return {
      ...baseReference,
      currentTime: formatCallCurrentTime(this.nativeReference.locale),
      ...(this.observedActiveTasks.length ? { activeTasks: this.observedActiveTasks } : {}),
      ...(liveSessionState ? { liveSessionState } : {}),
      ...(this.observedMainChat.length ? { mainChat: this.observedMainChat.slice(-12) } : {}),
      ...(callResumeTurns.length ? { callResumeTurns } : {}),
    };
  }
  nativeTranscriptionPrompt(): string {
    this.assertActive();
    return this.transcriptionPromptText;
  }
  nativeTranscriptionLanguage(): string | undefined {
    this.assertActive();
    return this.transcriptionLanguageValue;
  }
  hasCompletedNativeUserTurn(id: string): boolean {
    if (!id) return false;
    return Boolean(
      this.context?.record.turns.some(
        (turn) => turn.id === id && turn.role === 'user' && turn.complete,
      ),
    );
  }
  beginNativeTurn(id: string, role?: 'user' | 'assistant'): void {
    this.assertActive();
    this.context?.beginNativeTurn(id);
    if (role === 'user' && id) {
      if (this.hasCompletedNativeUserTurn(id)) return;
      const now = (this.input.now ?? Date.now)();
      if (!this.pendingNativeUserInputs.some((item) => item.id === id)) {
        this.pendingNativeUserInputs.push({ id, at: now });
        if (this.pendingNativeUserInputs.length > 8) this.pendingNativeUserInputs.shift();
      }
    }
  }
  nativeTurn(id: string, role: 'user' | 'assistant', text: string, complete = true): boolean {
    this.assertActive();
    if (role === 'user') {
      const idx = this.pendingNativeUserInputs.findIndex((item) => item.id === id);
      if (idx >= 0) this.pendingNativeUserInputs.splice(idx, 1);
    }
    return this.context?.recordNativeTurn(id, role, text, complete) ?? false;
  }
  sidecarUserTurn(asrId: string, text: string): boolean {
    this.assertActive();
    const trimmed = text.trim();
    if (!trimmed || !this.context) return false;
    const now = (this.input.now ?? Date.now)();
    while (
      this.pendingNativeUserInputs.length > 0 &&
      now - this.pendingNativeUserInputs[0].at > 30_000
    ) {
      this.pendingNativeUserInputs.shift();
    }
    if (
      this.lastHandoffRequestInput &&
      now - this.lastHandoffRequestInput.at <= 5_000 &&
      !this.pendingNativeUserInputs.some((item) => item.at > this.lastHandoffRequestInput!.at)
    ) {
      this.lastHandoffRequestInput = null;
      return false;
    }
    const slot = this.pendingNativeUserInputs.shift();
    if (slot) {
      return this.context.recordNativeTurn(slot.id, 'user', trimmed, true);
    }
    return this.context.recordNativeTurn(`asr:${asrId}`, 'user', trimmed, true);
  }
  private dispatchNativeHandoff(
    id: string,
    supplement: string,
    requestText?: string,
    delivery?: VoiceCallHandoffDelivery,
  ): Promise<{ accepted: boolean; taskId?: string }> {
    this.assertActive();
    const idx = this.pendingNativeUserInputs.findIndex((item) => item.id === id);
    if (idx >= 0) this.pendingNativeUserInputs.splice(idx, 1);
    const request = requestText?.trim();
    if (request && this.context) {
      const existing = this.context.record.turns.find(
        (turn) => turn.id === id && turn.role === 'user' && turn.complete,
      );
      if (!existing) {
        this.context.recordNativeTurn(id, 'user', request, true);
        this.lastHandoffRequestInput = { id, at: (this.input.now ?? Date.now)() };
      }
      return this.context.handoffNativeTurnWithTaskId(id, supplement, request, delivery);
    }
    return (
      this.context?.handoffNativeTurnWithTaskId(id, supplement, undefined, delivery) ??
      Promise.resolve({ accepted: false })
    );
  }

  nativeHandoff(
    id: string,
    supplement: string,
    requestText?: string,
    delivery?: VoiceCallHandoffDelivery,
  ): Promise<boolean> {
    return this.dispatchNativeHandoff(id, supplement, requestText, delivery).then(
      (result) => result.accepted,
    );
  }

  async nativeHandoffWithReceipt(
    id: string,
    supplement: string,
    requestText?: string,
    delivery?: VoiceCallHandoffDelivery,
  ): Promise<VoiceNativeHandoffReceipt> {
    const { accepted, taskId } = await this.dispatchNativeHandoff(
      id,
      supplement,
      requestText,
      delivery,
    );
    const receipt = taskId ? this.handoffReceipts.get(taskId) : undefined;
    if (!receipt) {
      return { accepted, ...(accepted && taskId ? { taskId } : {}) };
    }
    return {
      accepted,
      ...(accepted && taskId ? { taskId } : {}),
      ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
      ...(receipt.queuedMessageId ? { queuedMessageId: receipt.queuedMessageId } : {}),
      ...(receipt.queuePosition !== undefined ? { queuePosition: receipt.queuePosition } : {}),
      ...(receipt.activeTurnRunning !== undefined
        ? { activeTurnRunning: receipt.activeTurnRunning }
        : {}),
      ...(receipt.canSteer !== undefined ? { canSteer: receipt.canSteer } : {}),
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    };
  }

  async getChatState(
    input?: number | { sessionId?: string; limit?: number },
  ): Promise<VoiceChatStateSnapshot> {
    this.assertActive();
    const rawSessionId = typeof input === 'object' && input ? input.sessionId?.trim() : undefined;
    const targetSessionId = rawSessionId || this.input.sessionId;
    const isCurrent = targetSessionId === this.input.sessionId;
    const requestedLimit = typeof input === 'number' ? input : input?.limit;
    const defaultLimit = isCurrent ? 8 : 6;
    const maxLimit = isCurrent ? 20 : 15;
    const maxChars = isCurrent ? 800 : 500;
    const clamped =
      typeof requestedLimit === 'number' && Number.isFinite(requestedLimit)
        ? Math.max(1, Math.min(maxLimit, Math.floor(requestedLimit)))
        : defaultLimit;

    let clearBoundary = this.clearBoundary;
    let targetTitle: string | undefined;
    let targetProject: string | undefined;

    if (!isCurrent) {
      if (!this.db) {
        return { ok: false, sessionId: targetSessionId, isCurrent: false, session: null, recentMessages: [], reason: 'NOT_FOUND' };
      }
      const targetRow = await this.db.client.queryOne<{
        title: string | null;
        workingDir: string | null;
        projectDir: string | null;
        workspaceKind: string | null;
        clearedAt: number | null;
      }>(
        `SELECT title, working_dir AS workingDir, project_dir AS projectDir,
          workspace_kind AS workspaceKind, cleared_at AS clearedAt
         FROM sessions
         WHERE id = ? AND status != 'deleted' AND hidden_at IS NULL
           AND (orca_role IS NULL OR orca_role != 'worker') AND orca_remote_lead IS NULL
           AND ${remoteVisibleSessionSql('sessions')}`,
        [targetSessionId],
      );
      this.assertActive();
      if (!targetRow) {
        return {
          ok: false,
          sessionId: targetSessionId,
          isCurrent: false,
          session: null,
          recentMessages: [],
          reason: 'NOT_FOUND',
        };
      }
      clearBoundary = targetRow.clearedAt;
      targetTitle = (targetRow.title ?? '').trim().slice(0, 100) || undefined;
      const dir =
        targetRow.workspaceKind === 'dialogue'
          ? ''
          : (targetRow.projectDir || targetRow.workingDir || '').trim();
      targetProject = dir ? path.basename(dir) : undefined;
    }

    const [sessionRaw, rows] = await Promise.all([
      isCurrent ? this.refreshLiveState() : this.readLiveStateSafe(targetSessionId),
      this.db
        ? this.db.client.query<{
            role: string;
            content: string;
            meta: string | null;
            createdAt?: number | string | null;
          }>(
            `SELECT role, content, agent_meta AS meta, created_at AS createdAt FROM messages
              WHERE session_id = ? AND rewind_at IS NULL
                AND role IN ('user', 'assistant', 'error')
                AND content NOT IN ('', '""')
                AND (? IS NULL OR created_at > ?)
              ORDER BY rowid DESC LIMIT ?`,
            [targetSessionId, clearBoundary, clearBoundary, clamped * 3],
          )
        : Promise.resolve([]),
    ]);
    this.assertActive();
    const session = isCurrent ? this.attachInFlightHandoffs(this.latestLiveState) : sessionRaw ?? null;
    const locale = this.nativeReference.locale;
    const recentMessages: VoiceChatMessageSnapshot[] = [];
    for (const row of rows) {
      let meta: Record<string, unknown> | null = null;
      try {
        meta = JSON.parse(row.meta ?? '{}') as Record<string, unknown>;
      } catch {
        meta = null;
      }
      if (meta?.voiceCall || meta?.autoResume === true || meta?.assistantPhase === 'commentary') {
        continue;
      }
      const text = extractStoredMessageText(row.content, row.role).trim();
      if (!text) continue;
      if (row.role === 'user' && text.startsWith(UI_ACTION_TRIGGER_PREFIX)) continue;
      const at = formatMainChatTurnTime(row.createdAt, locale);
      recentMessages.push({
        role: row.role === 'error' ? 'error' : row.role === 'user' ? 'user' : 'assistant',
        text: text.slice(0, maxChars),
        ...(at ? { at } : {}),
        ...(row.role === 'assistant' ? { completed: meta?.turnCompleted === true } : {}),
      });
      if (recentMessages.length >= clamped) break;
    }
    recentMessages.reverse();
    return {
      ok: true,
      sessionId: targetSessionId,
      isCurrent,
      ...(targetTitle ? { title: targetTitle } : {}),
      ...(targetProject ? { project: targetProject } : {}),
      session,
      recentMessages,
    };
  }

  async listTasks(input?: {
    view?: VoiceTaskListView;
    query?: string;
    limit?: number;
  }): Promise<VoiceTaskListResult> {
    this.assertActive();
    const view = input?.view ?? 'all';
    try {
      if (typeof listVoiceTasks !== 'function') {
        return {
          ok: false,
          view,
          totalMatching: 0,
          counts: { inbox: 0, working: 0, needsAttention: 0 },
          tasks: [],
          reason: 'TASK_LIST_UNAVAILABLE',
        };
      }
      const res = await listVoiceTasks({
        ...input,
        currentSessionId: this.input.sessionId,
      });
      this.assertActive();
      return res;
    } catch (error) {
      return {
        ok: false,
        view,
        totalMatching: 0,
        counts: { inbox: 0, working: 0, needsAttention: 0 },
        tasks: [],
        reason: classifyHandoffError(error),
      };
    }
  }

  async openTask(sessionId: string): Promise<VoiceOpenTaskResult> {
    this.assertActive();
    try {
      if (typeof openVoiceTask !== 'function') {
        return { ok: false, sessionId, reason: 'OPEN_TASK_UNAVAILABLE' };
      }
      const result = await openVoiceTask({
        targetSessionId: sessionId,
        authorizationGuard: this.createAuthorizationGuard(),
      });
      log.info('call open_task settled', {
        callId: this.input.callId,
        ok: result.ok,
      });
      return result;
    } catch (error) {
      return {
        ok: false,
        sessionId,
        reason: classifyHandoffError(error),
      };
    }
  }

  async stopCurrentTurn(): Promise<VoiceSessionStopResult> {
    this.assertActive();
    try {
      const result = await stopVoiceSessionTurn({
        targetSessionId: this.input.sessionId,
        authorizationGuard: this.createAuthorizationGuard(),
      });
      log.info('call stop_chat settled', {
        callId: this.input.callId,
        ok: result.ok,
        status: result.status,
      });
      return result;
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        reason: classifyHandoffError(error),
      };
    }
  }

  async manageQueue(input: {
    action: VoiceSessionQueueAction;
    queuedMessageId: string;
    message?: string;
    position?: number;
  }): Promise<VoiceSessionQueueManageResult> {
    this.assertActive();
    try {
      const result = await manageVoiceSessionQueue({
        targetSessionId: this.input.sessionId,
        action: input.action,
        queuedMessageId: input.queuedMessageId,
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        authorizationGuard: this.createAuthorizationGuard(),
      });
      if (result.ok && input.action === 'cancel') {
        this.progressStates.delete(input.queuedMessageId);
        this.steeredHandoffTargetTurnIds.delete(input.queuedMessageId);
        this.context?.cancelHandoff(input.queuedMessageId);
        this.scheduleChatSync();
      } else if (
        result.ok &&
        input.action === 'steer' &&
        result.delivery === 'steered' &&
        result.activeTurnClientId &&
        this.context?.record.handoffs.some(
          (item) => item.id === input.queuedMessageId && item.state === 'accepted',
        )
      ) {
        const prevReceipt = this.handoffReceipts.get(input.queuedMessageId);
        this.handoffReceipts.set(input.queuedMessageId, {
          ...(prevReceipt ?? { ok: true }),
          delivery: 'steered',
        });
        this.recordSteeredHandoffTarget(input.queuedMessageId, result.activeTurnClientId);
        this.scheduleChatSync();
      }
      log.info('call manage_queue settled', {
        callId: this.input.callId,
        action: input.action,
        ok: result.ok,
        ...(result.delivery ? { delivery: result.delivery } : {}),
      });
      return result;
    } catch (error) {
      return {
        ok: false,
        action: input.action,
        queuedMessageId: input.queuedMessageId,
        reason: classifyHandoffError(error),
      };
    }
  }
  nativeInterrupt(id: string, omitFromResume = false): void {
    if (this.ended) return;
    if (omitFromResume) this.excludedFromNativeResume.add(id);
    this.context?.interruptNativeTurn(id);
  }

  requestChatSync(): void {
    this.forceActiveTasksCheck = true;
    this.scheduleChatSync();
  }

  private ensureMessageSubscription(): void {
    if (this.unsubscribeBroadcast || this.ended || typeof subscribeSessionMessageBroadcast !== 'function')
      return;
    this.unsubscribeBroadcast = subscribeSessionMessageBroadcast(this.input.sessionId, () => {
      this.nudgePoll();
      this.scheduleChatSync();
    });
    if (this.input.nativeChatSync) {
      this.unsubscribeActivity = subscribeVoiceSessionActivity(
        ({ sessionId, previous, current }) => {
          if (previous?.phase === current?.phase && previous?.attention === current?.attention) return;
          if (sessionId === this.input.sessionId) {
            this.nudgePoll();
            this.scheduleChatSync();
          } else {
            this.scheduleActiveTasksRefresh();
          }
        },
      );
    }
  }

  private clearMessageSubscription(): void {
    this.unsubscribeBroadcast?.();
    this.unsubscribeBroadcast = undefined;
    this.unsubscribeActivity?.();
    this.unsubscribeActivity = undefined;
    clearTimeout(this.activeTasksRefreshTimer);
    this.activeTasksRefreshTimer = undefined;
  }

  private scheduleActiveTasksRefresh(): void {
    if (this.ended || !this.current() || this.activeTasksRefreshTimer) return;
    const now = (this.input.now ?? Date.now)();
    const remaining = this.lastActiveTasksSyncCheckAt + ACTIVE_TASKS_SYNC_MIN_INTERVAL_MS - now;
    if (remaining <= 0) {
      this.requestChatSync();
    } else {
      this.activeTasksRefreshTimer = setTimeout(() => {
        this.activeTasksRefreshTimer = undefined;
        this.requestChatSync();
      }, remaining);
    }
  }

  private scheduleChatSync(): void {
    if (!this.input.nativeChatSync || this.ended || !this.current()) return;
    if (this.syncingChat) {
      this.chatSyncQueued = true;
      return;
    }
    if (this.chatSyncTimer) return;
    this.chatSyncTimer = setTimeout(() => {
      this.chatSyncTimer = undefined;
      void this.syncLiveChat();
    }, CHAT_SYNC_DEBOUNCE_MS);
  }

  private recordSyncedChatRowId(rowid: number): void {
    this.syncedChatRowIds.add(rowid);
    if (this.syncedChatRowIds.size > 500) {
      const oldest = this.syncedChatRowIds.values().next().value;
      if (typeof oldest === 'number') this.syncedChatRowIds.delete(oldest);
    }
  }

  private async syncLiveChat(): Promise<void> {
    if (!this.input.nativeChatSync || this.ended || !this.current() || !this.db) return;
    this.syncingChat = true;
    let activeTasksUnconfirmed = false;
    try {
      const rows = await this.db.client.query<{
        rowid: number;
        clientId: string | null;
        role: string;
        content: string;
        meta: string | null;
        createdAt?: number | string | null;
      }>(
        `SELECT rowid, client_id AS clientId, role, content, agent_meta AS meta, created_at AS createdAt
          FROM messages
          WHERE session_id = ? AND rewind_at IS NULL AND rowid > ?
          AND (? IS NULL OR created_at > ?)
          AND (role IN ('user', 'error') OR (
            role = 'assistant' AND CASE WHEN json_valid(agent_meta)
              THEN json_extract(agent_meta, '$.turnCompleted') = 1 END
          ))
          ORDER BY rowid DESC LIMIT 40`,
        [this.input.sessionId, this.chatSyncStartRowId, this.clearBoundary, this.clearBoundary],
      );
      if (this.ended || !this.current()) return;
      const voiceTaskPrefix = `voice-task:${this.input.callId}:`;
      const acceptedHandoffIds = new Set<string>();
      for (const task of this.context?.record.handoffs ?? []) {
        if (task.state !== 'accepted') continue;
        for (const id of this.handoffTurnClientIds(task.id)) {
          acceptedHandoffIds.add(id);
        }
      }

      const newMessages: VoiceChatMessageSnapshot[] = [];
      const pendingSyncRowIds: number[] = [];
      const locale = this.nativeReference.locale;

      for (const row of rows.reverse()) {
        let meta: Record<string, unknown> | null = null;
        try {
          meta = JSON.parse(row.meta ?? '{}') as Record<string, unknown>;
        } catch {
          meta = null;
        }
        const isAssistant = row.role === 'assistant';
        const isVoiceCallCard = Boolean(meta?.voiceCall);
        const isReplyToActiveVoiceHandoff =
          (isAssistant || row.role === 'error') &&
          typeof meta?.replyToClientId === 'string' &&
          acceptedHandoffIds.has(meta.replyToClientId);

        if (
          !this.syncedChatRowIds.has(row.rowid) &&
          !this.deliveredResultRowIds.has(row.rowid) &&
          !isVoiceCallCard &&
          !isReplyToActiveVoiceHandoff &&
          meta?.autoResume !== true &&
          meta?.assistantPhase !== 'commentary' &&
          (row.role === 'user' ||
            row.role === 'error' ||
            (isAssistant && meta?.turnCompleted === true))
        ) {
          const text = extractStoredMessageText(row.content, row.role).trim();
          const isOwnVoiceUserRow =
            row.role === 'user' &&
            typeof row.clientId === 'string' &&
            row.clientId.startsWith(voiceTaskPrefix);
          const isHiddenTrigger =
            row.role === 'user' && text.startsWith(UI_ACTION_TRIGGER_PREFIX);

          if (text && !isOwnVoiceUserRow && !isHiddenTrigger) {
            const at = formatMainChatTurnTime(row.createdAt, locale);
            const entry: VoiceChatMessageSnapshot = {
              role: row.role === 'error' ? 'error' : row.role === 'user' ? 'user' : 'assistant',
              text: text.slice(0, 800),
              ...(at ? { at } : {}),
              ...(isAssistant ? { completed: true } : {}),
            };
            newMessages.push(entry);
            pendingSyncRowIds.push(row.rowid);
          } else {
            this.recordSyncedChatRowId(row.rowid);
          }
        }
      }

      if (this.ended || !this.current()) return;
      const now = (this.input.now ?? Date.now)();
      const shouldCheckActiveTasks =
        this.forceActiveTasksCheck ||
        (newMessages.length > 0 &&
          now - this.lastActiveTasksSyncCheckAt >= ACTIVE_TASKS_SYNC_MIN_INTERVAL_MS);
      if (shouldCheckActiveTasks) {
        activeTasksUnconfirmed = true;
        this.lastActiveTasksSyncCheckAt = now;
        this.forceActiveTasksCheck = false;
        clearTimeout(this.activeTasksRefreshTimer);
        this.activeTasksRefreshTimer = undefined;
      }
      const [, activeTasksRes] = await Promise.all([
        this.refreshLiveState(),
        shouldCheckActiveTasks
          ? this.readActiveTasksSnapshotBounded()
          : Promise.resolve(null),
      ]);
      if (this.ended || !this.current()) return;

      const resolvedState = this.attachInFlightHandoffs(this.latestLiveState, now);
      const nextStateFp = resolvedState ? computeLiveStateFingerprint(resolvedState) : null;
      const stateChanged =
        nextStateFp !== null && nextStateFp !== this.lastSyncedStateFingerprint;

      let activeTasksUpdate: VoiceChatSyncUpdate['activeTasksUpdate'];
      let nextActiveTasksFp: string | null = null;
      if (activeTasksRes?.ok) {
        this.observedActiveTasks = activeTasksRes.tasks;
        const compact = buildCompactActiveTasksSummary(activeTasksRes.tasks, {
          zh: this.isChineseCall,
        });
        if (compact.fingerprint !== this.lastSyncedActiveTasksFingerprint) {
          nextActiveTasksFp = compact.fingerprint;
          const changedToEmpty =
            compact.count === 0 &&
            this.lastSyncedActiveTasksFingerprint !== null &&
            this.lastSyncedActiveTasksFingerprint !== 'NOTHING_LIVE';
          activeTasksUpdate = {
            count: compact.count,
            summary: compact.summary,
            ...(changedToEmpty ? { changedToEmpty: true } : {}),
          };
        } else {
          activeTasksUnconfirmed = false;
        }
      }

      if (newMessages.length > 0 || stateChanged || activeTasksUpdate) {
        const sessionTitle =
          this.nativeReference.targetKind === 'session'
            ? this.nativeReference.taskTitle
            : this.nativeReference.companionName;
        const delivered = this.input.nativeChatSync({
          ...(sessionTitle ? { sessionTitle } : {}),
          messages: newMessages,
          state: resolvedState,
          ...(activeTasksUpdate ? { activeTasksUpdate } : {}),
        });
        if (delivered !== false) {
          for (const rowid of pendingSyncRowIds) {
            this.recordSyncedChatRowId(rowid);
          }
          for (const entry of newMessages) {
            if (entry.role !== 'error') {
              this.observedMainChat.push({
                role: entry.role,
                content: entry.text,
                ...(entry.at ? { at: entry.at } : {}),
              });
            }
          }
          if (this.observedMainChat.length > 16) {
            this.observedMainChat.splice(0, this.observedMainChat.length - 16);
          }
          if (resolvedState !== null) {
            this.lastSyncedStateFingerprint = nextStateFp;
          }
          if (nextActiveTasksFp !== null) {
            this.lastSyncedActiveTasksFingerprint = nextActiveTasksFp;
            activeTasksUnconfirmed = false;
          }
        }
      }
    } catch {
    } finally {
      this.syncingChat = false;
      if (activeTasksUnconfirmed && !this.ended && this.current()) this.forceActiveTasksCheck = true;
      if (this.chatSyncQueued && !this.ended && this.current()) {
        this.chatSyncQueued = false;
        this.scheduleChatSync();
      }
    }
  }

  private nudgePoll(): void {
    if (this.ended || !this.current()) return;
    if (!this.context?.record.handoffs.some((item) => item.state === 'accepted')) return;
    this.schedulePoll(WAKEUP_POLL_MS);
  }

  private save(record: VoiceCallRecord): void {
    const snapshot = structuredClone(record);
    let stage: 'owner' | 'insert' | 'update' | 'publish' = 'owner';
    this.saveTail = this.saveTail
      .catch(() => undefined)
      .then(async () => {
        this.assertCurrent();
        const id = `voice-call:${this.input.callId}`;
        stage = 'insert';
        await createMessage(
          this.input.sessionId,
          {
            clientId: id,
            role: 'assistant',
            content: '',
            createdAt: record.startedAt,
            agentMeta: { voiceCall: snapshot },
          },
          {
            broadcastOwnerScope: this.broadcastScope,
            expectedClearBoundaryMs: this.clearBoundary,
            shouldBroadcast: this.current,
          },
        );
        this.assertCurrent();
        stage = 'update';
        const result = await this.db!.client.exec(
          `UPDATE messages SET agent_meta = json_set(COALESCE(agent_meta, '{}'), '$.voiceCall', json(?))
          WHERE session_id = ? AND client_id = ? AND rewind_at IS NULL
          AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND cleared_at IS ?)`,
          [
            JSON.stringify(snapshot),
            this.input.sessionId,
            id,
            this.input.sessionId,
            this.clearBoundary,
          ],
        );
        this.assertCurrent();
        if (!result.changes) return;
        this.saved = true;
        stage = 'publish';
        await broadcastMessageAgentMetaUpdate(this.input.sessionId, id, this.broadcastScope);
      })
      .catch((error: unknown) => {
        const ownerCurrent = this.current();
        const cleared = typeof error === 'object' && error !== null &&
          'code' in error && error.code === 'REMOTE_OPTIMISTIC_INPUT_CLEARED';
        log.warn('call record persistence failed', {
          callId: this.input.callId,
          ownerCurrent,
          stage,
          reason: !ownerCurrent ? 'owner_changed' : cleared ? 'cleared' : 'storage_failed',
        });
      });
  }

  async submit(
    id: string,
    text: string,
    forceHandoff: boolean,
    reportUnsupportedSpeech = false,
  ): Promise<boolean> {
    this.assertCurrent();
    if (this.ended || !this.context || !text.trim() || this.context.record.turns.length >= 2_000)
      return false;
    const previous = this.knownInputs.get(id);
    if (previous !== undefined && previous !== text) return false;
    this.knownInputs.set(id, text);
    const result = this.context.submit(id, text, forceHandoff);
    if (forceHandoff) return result;
    if (reportUnsupportedSpeech && this.input.botId && this.input.mode !== 'realtime') {
      const binding = await withReadTimeout(
        readVoiceCompanionCallBinding(this.input.botId, this.input.sessionId, this.input.mode ?? 'speech'),
        LIVE_CONTEXT_READ_TIMEOUT_MS,
      ).catch(() => null);
      if (typeof binding === 'string' && !this.ended && this.current())
        throw new CompanionSpeechUnsupportedError(binding);
    }
    return true;
  }

  promote(id: string): Promise<boolean> {
    this.assertCurrent();
    return this.ended
      ? Promise.resolve(false)
      : (this.context?.promote(id) ?? Promise.resolve(false));
  }

  private schedulePoll(delayMs = DEFAULT_POLL_MS): void {
    if (this.ended || this.polling || !this.current()) return;
    if (this.timer) {
      if (delayMs >= this.timerDelayMs) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timerDelayMs = delayMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerDelayMs = Number.POSITIVE_INFINITY;
      void this.poll();
    }, delayMs);
  }

  private handoffTurnRoot(taskId: string): string {
    let current = taskId;
    for (let remaining = this.steeredHandoffTargetTurnIds.size; remaining > 0; remaining--) {
      const target = this.steeredHandoffTargetTurnIds.get(current);
      if (!target) return current;
      current = target;
    }
    return this.steeredHandoffTargetTurnIds.has(current) ? taskId : current;
  }

  private recordSteeredHandoffTarget(taskId: string, targetTurnClientId: string): void {
    const rootTurnId = this.handoffTurnRoot(targetTurnClientId);
    if (rootTurnId !== taskId) {
      this.steeredHandoffTargetTurnIds.set(taskId, rootTurnId);
    }
  }

  private acceptedTurnSiblings(rootTurnId: string) {
    return (this.context?.record.handoffs ?? []).filter(
      (item) => item.state === 'accepted' && this.handoffTurnRoot(item.id) === rootTurnId,
    );
  }

  private handoffTurnClientIds(taskId: string): Set<string> {
    const rootTurnId = this.handoffTurnRoot(taskId);
    const ids = new Set<string>([taskId, rootTurnId]);
    for (const sibling of this.acceptedTurnSiblings(rootTurnId)) {
      ids.add(sibling.id);
    }
    return ids;
  }

  private tryDeliverCandidateRow(
    taskId: string,
    row: { rowid?: number; role: string; content: string; meta: string | null },
    parsedMeta: Record<string, unknown> | null,
  ): boolean {
    if (!this.context) return false;
    const settleTurnResult = (text: string) => {
      if (typeof row.rowid === 'number') {
        this.deliveredResultRowIds.add(row.rowid);
        this.syncedChatRowIds.add(row.rowid);
      }
      if (row.role === 'assistant') {
        const at = formatMainChatTurnTime(Date.now(), this.nativeReference.locale);
        this.observedMainChat.push({ role: 'assistant', content: text.slice(0, 800), ...(at ? { at } : {}) });
        if (this.observedMainChat.length > 16) {
          this.observedMainChat.splice(0, this.observedMainChat.length - 16);
        }
      }
      const rootTurnId = this.handoffTurnRoot(taskId);
      const siblings = this.acceptedTurnSiblings(rootTurnId);
      const primary = siblings.at(-1) ?? { id: taskId };
      for (const sibling of siblings) {
        if (sibling.id !== primary.id) {
          this.progressStates.delete(sibling.id);
          this.steeredHandoffTargetTurnIds.delete(sibling.id);
          this.context!.deliverResult(sibling.id, text, true);
        }
      }
      this.progressStates.delete(primary.id);
      this.steeredHandoffTargetTurnIds.delete(primary.id);
      this.announcedInteractionIds.clear();
      this.context!.deliverResult(primary.id, text, false);
      this.scheduleChatSync();
    };
    if (row.role === 'error') {
      const { kind, retryable } = classifyVoiceTaskErrorRow(row.content, parsedMeta);
      settleTurnResult(
        formatVoiceCallErrorResult({ kind, retryable, zh: this.isChineseCall }),
      );
      return true;
    }
    if (row.role !== 'assistant' || !parsedMeta) return false;
    if (
      parsedMeta.turnCompleted !== true ||
      parsedMeta.voiceCall ||
      parsedMeta.assistantPhase === 'commentary'
    )
      return false;
    const content = extractStoredMessageText(row.content, row.role);
    if (!content.trim()) return false;
    settleTurnResult(content.slice(0, 32_000));
    return true;
  }

  private maybeEmitWaitingInteractionProgress(taskId: string): boolean {
    if (!this.input.nativeProgress || this.ended || !this.current()) return false;
    const live = this.latestLiveState;
    const waiting =
      live?.phase === 'waiting_interaction' || (live?.pendingInteractionCount ?? 0) > 0;
    if (!waiting) {
      this.announcedInteractionIds.clear();
      return false;
    }
    const interaction = live?.pendingInteraction ?? undefined;
    const key = interaction?.requestId ?? `${taskId}:waiting_interaction`;
    if (this.announcedInteractionIds.has(key)) return true;

    const now = (this.input.now ?? Date.now)();
    const state = this.progressStates.get(taskId);
    const elapsedSec = state ? Math.max(1, Math.round((now - state.acceptedAt) / 1000)) : 1;
    const summary =
      interaction?.summary ||
      (this.isChineseCall
        ? '当前任务暂停，正在等待你的确认或回复'
        : 'The task is paused waiting for your confirmation or reply');
    const delivered = this.input.nativeProgress(taskId, {
      elapsedSec,
      summary,
      kind: 'waiting_interaction',
      ...(interaction ? { interaction } : {}),
    });
    if (delivered !== false) {
      this.announcedInteractionIds.add(key);
    }
    return true;
  }

  private async scanTaskOutcome(
    taskId: string,
    anchorRowId: number,
  ): Promise<{
    candidate: ParsedPollRow | null;
    linkedClientIds: Set<string>;
    firstUnrelatedUserRowId: number | null;
  } | null> {
    if (!this.db) return null;
    const linkedClientIds = this.handoffTurnClientIds(taskId);
    let seenUnrelatedUser = false;
    let fallbackStopped = false;
    let firstUnrelatedUserRowId: number | null = null;
    let firstMatchedAssistant: ParsedPollRow | null = null;
    let firstMatchedError: ParsedPollRow | null = null;
    let firstFallbackAssistant: ParsedPollRow | null = null;
    let firstFallbackError: ParsedPollRow | null = null;

    let cursorRowId = anchorRowId;
    while (true) {
      const page = await this.db.client.query<PollMessageRow>(
        `SELECT m.rowid, m.client_id AS clientId, m.role, m.content, m.agent_meta AS meta
          FROM messages m
          WHERE m.session_id = ?
            AND m.rewind_at IS NULL
            AND m.rowid > ?
            AND (
              m.role IN ('user', 'error')
              OR (
                m.role = 'assistant'
                AND CASE WHEN json_valid(m.agent_meta)
                  THEN json_extract(m.agent_meta, '$.turnCompleted') = 1
                    AND COALESCE(json_extract(m.agent_meta, '$.assistantPhase'), '') != 'commentary'
                    AND (
                      json_extract(m.agent_meta, '$.voiceCall') IS NULL
                      OR json_extract(m.agent_meta, '$.voiceCall') IN (0, '')
                    )
                  END
              )
            )
          ORDER BY m.rowid
          LIMIT ?`,
        [this.input.sessionId, cursorRowId, POLL_OUTCOME_PAGE_SIZE],
      );
      if (!this.current() || this.ended) return null;
      if (page.length === 0) break;

      for (const row of page) {
        const meta = parsePollMessageMeta(row.meta);
        if (row.role === 'user') {
          if (meta?.autoResume === true) {
            const checkpoint =
              meta.recoveryCheckpoint &&
              typeof meta.recoveryCheckpoint === 'object' &&
              !Array.isArray(meta.recoveryCheckpoint)
                ? (meta.recoveryCheckpoint as Record<string, unknown>)
                : null;
            const rootId =
              typeof checkpoint?.rootUserClientId === 'string' ? checkpoint.rootUserClientId : '';
            const failedId =
              typeof checkpoint?.failedUserClientId === 'string'
                ? checkpoint.failedUserClientId
                : '';
            const linked =
              rootId || failedId
                ? linkedClientIds.has(rootId) || linkedClientIds.has(failedId)
                : !seenUnrelatedUser;
            if (linked) {
              if (typeof row.clientId === 'string' && row.clientId) {
                linkedClientIds.add(row.clientId);
              } else {
                fallbackStopped = true;
              }
              firstMatchedError = null;
              firstFallbackError = null;
              continue;
            }
          }
          if (row.clientId && linkedClientIds.has(row.clientId)) continue;
          seenUnrelatedUser = true;
          fallbackStopped = true;
          if (firstUnrelatedUserRowId === null) {
            firstUnrelatedUserRowId = row.rowid;
          }
          continue;
        }

        const replyTo = meta?.replyToClientId;
        if (typeof replyTo === 'string' && linkedClientIds.has(replyTo)) {
          if (row.role === 'error') {
            if (!firstMatchedError) firstMatchedError = { row, meta };
          } else if (!firstMatchedAssistant && isDeliverableAssistantRow(row, meta)) {
            firstMatchedAssistant = { row, meta };
          }
        }

        if (!fallbackStopped) {
          if (typeof replyTo === 'string' && !linkedClientIds.has(replyTo)) {
            continue;
          }
          if (row.role === 'error') {
            if (!firstFallbackError) firstFallbackError = { row, meta };
          } else if (!firstFallbackAssistant && isDeliverableAssistantRow(row, meta)) {
            firstFallbackAssistant = { row, meta };
          }
        }
      }

      cursorRowId = page.at(-1)!.rowid;
      if (page.length < POLL_OUTCOME_PAGE_SIZE) break;
    }

    const candidate =
      pickEarliestCandidate(firstMatchedAssistant, firstMatchedError) ??
      pickEarliestCandidate(firstFallbackAssistant, firstFallbackError);
    return {
      candidate,
      linkedClientIds,
      firstUnrelatedUserRowId,
    };
  }

  private canEmitTaskProgress(taskId: string): boolean {
    if (!this.input.nativeProgress) return false;
    const now = (this.input.now ?? Date.now)();
    let state = this.progressStates.get(taskId);
    if (!state) {
      state = { acceptedAt: now, lastSentAt: 0, lastKey: '', sentCount: 0 };
      this.progressStates.set(taskId, state);
    }
    const elapsedMs = now - state.acceptedAt;
    if (elapsedMs < PROGRESS_INITIAL_DELAY_MS) return false;
    if (state.sentCount >= PROGRESS_MAX_UPDATES) return false;
    if (state.lastSentAt > 0 && now - state.lastSentAt < PROGRESS_MIN_INTERVAL_MS) return false;
    return true;
  }

  private async loadTaskProgressRows(
    anchorRowId: number,
    linkedClientIds: ReadonlySet<string>,
    firstUnrelatedUserRowId: number | null,
  ): Promise<ParsedPollRow[]> {
    if (!this.db) return [];
    if (linkedClientIds.size > 0) {
      const matched = await this.db.client.query<PollMessageRow>(
        `SELECT m.rowid, m.client_id AS clientId, m.role, m.content, m.agent_meta AS meta
          FROM messages m
          WHERE m.session_id = ?
            AND m.rewind_at IS NULL
            AND m.rowid > ?
            AND m.role IN ('tool_use', 'assistant')
            AND CASE WHEN json_valid(m.agent_meta)
              THEN json_extract(m.agent_meta, '$.replyToClientId') IN (SELECT value FROM json_each(?))
                AND (
                  m.role = 'tool_use'
                  OR (
                    COALESCE(json_extract(m.agent_meta, '$.turnCompleted'), 0) != 1
                    AND (
                      json_extract(m.agent_meta, '$.voiceCall') IS NULL
                      OR json_extract(m.agent_meta, '$.voiceCall') IN (0, '')
                    )
                  )
                )
              END
          ORDER BY m.rowid DESC
          LIMIT ?`,
        [
          this.input.sessionId,
          anchorRowId,
          JSON.stringify([...linkedClientIds]),
          POLL_PROGRESS_LIMIT,
        ],
      );
      if (!this.current() || this.ended) return [];
      if (matched.length > 0) {
        return matched.reverse().map((row) => ({ row, meta: parsePollMessageMeta(row.meta) }));
      }
    }

    const fallback = await this.db.client.query<PollMessageRow>(
      `SELECT m.rowid, m.client_id AS clientId, m.role, m.content, m.agent_meta AS meta
        FROM messages m
        WHERE m.session_id = ?
          AND m.rewind_at IS NULL
          AND m.rowid > ?
          AND (? IS NULL OR m.rowid < ?)
          AND m.role IN ('tool_use', 'assistant')
          AND CASE WHEN json_valid(m.agent_meta)
            THEN json_type(m.agent_meta, '$.replyToClientId') IS NOT 'text'
              AND (
                m.role = 'tool_use'
                OR (
                  COALESCE(json_extract(m.agent_meta, '$.turnCompleted'), 0) != 1
                  AND (
                    json_extract(m.agent_meta, '$.voiceCall') IS NULL
                    OR json_extract(m.agent_meta, '$.voiceCall') IN (0, '')
                  )
                )
              )
            ELSE 1
            END
        ORDER BY m.rowid DESC
        LIMIT ?`,
      [
        this.input.sessionId,
        anchorRowId,
        firstUnrelatedUserRowId,
        firstUnrelatedUserRowId,
        POLL_PROGRESS_LIMIT,
      ],
    );
    if (!this.current() || this.ended) return [];
    return fallback.reverse().map((row) => ({ row, meta: parsePollMessageMeta(row.meta) }));
  }

  private async poll(): Promise<void> {
    this.polling = true;
    try {
      if (!this.current() || this.ended || !this.context || !this.db) return;
      const progressCandidates: Array<{
        taskId: string;
        anchorRowId: number | null;
        linkedClientIds: ReadonlySet<string>;
        firstUnrelatedUserRowId: number | null;
      }> = [];
      for (const task of this.context.record.handoffs.filter((item) => item.state === 'accepted')) {
        if (task.state !== 'accepted') continue;
        const anchor = await this.db.client.queryOne<{ rowid: number }>(
          `SELECT rowid FROM messages WHERE session_id = ? AND client_id = ? AND rewind_at IS NULL`,
          [this.input.sessionId, task.id],
        );
        if (!this.current() || this.ended) return;
        if (task.state !== 'accepted') continue;
        if (!anchor || typeof anchor.rowid !== 'number') {
          const siblings = this.acceptedTurnSiblings(this.handoffTurnRoot(task.id));
          if (siblings.at(-1)?.id === task.id) {
            progressCandidates.push({
              taskId: task.id,
              anchorRowId: null,
              linkedClientIds: this.handoffTurnClientIds(task.id),
              firstUnrelatedUserRowId: null,
            });
          }
          continue;
        }

        const outcome = await this.scanTaskOutcome(task.id, anchor.rowid);
        if (!outcome || !this.current() || this.ended) return;
        if (task.state !== 'accepted') continue;

        if (
          outcome.candidate &&
          this.tryDeliverCandidateRow(task.id, outcome.candidate.row, outcome.candidate.meta)
        ) {
          this.progressStates.delete(task.id);
          continue;
        }

        const siblings = this.acceptedTurnSiblings(this.handoffTurnRoot(task.id));
        if (siblings.at(-1)?.id === task.id) {
          progressCandidates.push({
            taskId: task.id,
            anchorRowId: anchor.rowid,
            linkedClientIds: outcome.linkedClientIds,
            firstUnrelatedUserRowId: outcome.firstUnrelatedUserRowId,
          });
        }
      }
      if (progressCandidates.length && this.input.nativeProgress) {
        await this.refreshLiveState();
        if (this.ended || !this.current()) return;
        if (!this.maybeEmitWaitingInteractionProgress(progressCandidates.at(-1)!.taskId)) {
          for (const candidate of progressCandidates) {
            if (candidate.anchorRowId === null || !this.canEmitTaskProgress(candidate.taskId)) {
              continue;
            }
            const rows = await this.loadTaskProgressRows(
              candidate.anchorRowId,
              candidate.linkedClientIds,
              candidate.firstUnrelatedUserRowId,
            );
            if (this.ended || !this.current()) return;
            if (
              !this.context?.record.handoffs.some(
                (item) => item.id === candidate.taskId && item.state === 'accepted',
              )
            ) {
              continue;
            }
            this.maybeEmitTaskProgress(candidate.taskId, rows);
          }
        }
      }
    } catch {
      log.warn('call result observation failed', { callId: this.input.callId });
    } finally {
      this.polling = false;
      if (this.context?.record.handoffs.some((item) => item.state === 'accepted')) {
        this.ensureMessageSubscription();
        this.schedulePoll();
      } else if (!this.input.nativeChatSync) {
        this.clearMessageSubscription();
      }
    }
  }

  private maybeEmitTaskProgress(
    taskId: string,
    rows: ReadonlyArray<{
      row: { role: string; content: string; meta: string | null };
      meta: Record<string, unknown> | null;
    }>,
  ): void {
    if (!this.input.nativeProgress || !rows.length) return;
    const now = (this.input.now ?? Date.now)();
    let state = this.progressStates.get(taskId);
    if (!state) {
      state = { acceptedAt: now, lastSentAt: 0, lastKey: '', sentCount: 0 };
      this.progressStates.set(taskId, state);
    }
    const elapsedMs = now - state.acceptedAt;
    if (elapsedMs < PROGRESS_INITIAL_DELAY_MS) return;
    if (state.sentCount >= PROGRESS_MAX_UPDATES) return;
    if (state.lastSentAt > 0 && now - state.lastSentAt < PROGRESS_MIN_INTERVAL_MS) return;

    const events: VoiceCallTaskProgressEvent[] = [];
    for (const { row, meta } of rows) {
      if (row.role === 'tool_use') {
        events.push({ role: 'tool_use', content: row.content });
      } else if (row.role === 'assistant' && !meta?.voiceCall) {
        const text = extractStoredMessageText(row.content, row.role);
        if (text.trim()) {
          events.push({
            role: 'assistant',
            content: text,
            turnCompleted: meta?.turnCompleted === true,
          });
        }
      }
    }
    const milestone = summarizeVoiceCallTaskProgress(events, { zh: this.isChineseCall });
    if (!milestone || milestone.key === 'tool:dispatch-task') return;
    if (state.sentCount > 0 && milestone.key === state.lastKey) return;

    const delivered = this.input.nativeProgress(taskId, {
      elapsedSec: Math.max(1, Math.round(elapsedMs / 1000)),
      summary: milestone.summary,
    });
    if (delivered !== false) {
      state.lastSentAt = now;
      state.lastKey = milestone.key;
      state.sentCount += 1;
    }
  }

  async end(): Promise<void> {
    this.ended = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDelayMs = Number.POSITIVE_INFINITY;
    clearTimeout(this.chatSyncTimer);
    this.chatSyncTimer = undefined;
    this.chatSyncQueued = false;
    this.progressStates.clear();
    this.announcedInteractionIds.clear();
    this.handoffReceipts.clear();
    this.steeredHandoffTargetTurnIds.clear();
    this.pendingNativeUserInputs.length = 0;
    this.lastHandoffRequestInput = null;
    this.clearMessageSubscription();
    this.context?.end();
    await this.saveTail;
  }
}
