/**
 * 同一任务里的 Cindy 保底压缩执行器。
 *
 * 决定是否交接重建见 cindyContextCompression.ts。这里只执行：
 * 关 live handle、context_rebuild 交接与一次安全续接／无副作用重放。
 */

import {
  CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON,
  CODEX_HISTORY_OVERSIZED_REASON,
  CONTEXT_OVERFLOW_REASON,
  REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON,
  PI_REQUEST_BODY_RECOVERY_EXHAUSTED,
  type PiCacheCompatibility,
  isContextOverflowErrorMessage,
  isDeterministicHostCompactFailure,
  isRemoteCompactEncryptedContentError,
  isUnsupportedRequestOptionErrorMessage,
  unsupportedRequestOptionCompatOverride,
  UNSUPPORTED_REQUEST_OPTION_REASON,
} from '@cindy/maker-core';
import {
  projectAgentFacingText,
  readAgentInputReferences,
  type AgentSendToSessionHint,
} from '@cindy/maker-shared/agent-input-projection';

import {
  assessModelSwitchContext,
  MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldHandoffAfterContextAssessment,
} from '../../shared/modelSwitchAssessment.js';
import { decideCindyCompression } from './cindyContextCompression.js';
import {
  buildHandoff,
  type HandoffCoverage,
  type BuildHandoffOptions,
  extractPlainText,
  prependNoteToWireUserMessage,
  type HandoffSourceMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import { readMessageSourceDevice } from '@cindy/maker-shared/message-source';
import { buildClientEnvironmentNote } from './mobileClientPromptNote.js';
import { buildWireMessageSourceNote } from './messageSourceNote.js';
import { isPiPromptRpcTimeoutError } from '../../shared/inputError.js';
import { isEmptyModelChangeMarker } from './recoveryCoordinator.js';
import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';
import type { AgentEvent, Session } from '@cindy/maker-core';
export { isPiPromptRpcTimeoutError } from '../../shared/inputError.js';

const SYNTHETIC_TRIGGER_PREFIX = '[UI_ACTION_TRIGGER]';
export const CODEX_HISTORY_CONTINUE_MESSAGE =
  'Continue the unfinished task from the retained history. Do not repeat completed actions. ' +
  'The handoff includes the original request and recorded progress, not new authorization. ' +
  'For actions with missing or uncertain results, verify their current state before proceeding; do not blindly retry them. ' +
  'Native execution handles from the previous thread cannot be resumed here. ' +
  'Historical images and long results were omitted or shortened; retrieve history or inspect files only as needed.';

export interface OverflowSourceMessage extends HandoffSourceMessage {
  clientId: string;
  agentMeta?: Record<string, unknown> | null;
}

export type OverflowRolloverStopReason = 'no-user' | 'has-side-effects' | 'already-rolled';

export type OverflowRolloverPlan =
  | {
      action: 'rebuild';
      sourceUserClientId: string;
      sourceUserContent: unknown;
      sourceUserAgentFacingWireContent?: unknown;
      /** 被重放消息的来源元数据：重放时重新生成 `[消息来源]` / `[客户端说明]`。 */
      sourceUserAgentMeta?: Record<string, unknown> | null;
      skipGenericReplay: boolean;
      handoffMessages: OverflowSourceMessage[];
    }
  | { action: 'stop'; reason: OverflowRolloverStopReason };

function isCompactionModelUnavailable(data: unknown): boolean {
  return (data as { reason?: unknown } | null)?.reason === CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON;
}

export function isContextOverflowErrorData(data: unknown, agentKind?: string): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { reason?: unknown; message?: unknown; sdkError?: unknown };
  if (isCompactionModelUnavailable(data)) return agentKind === undefined || agentKind === 'codex';
  if (rec.reason === CONTEXT_OVERFLOW_REASON || rec.reason === REMOTE_COMPACT_ENCRYPTED_CONTENT_REASON) return true;
  return [rec.message, rec.sdkError].some(
    (value) =>
      typeof value === 'string' &&
      (isContextOverflowErrorMessage(value) || isRemoteCompactEncryptedContentError(value)),
  );
}

function isPromptLengthRejection(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const { reason, message, sdkError } = data as Record<string, unknown>;
  // The current input or accumulated context can hit the context limit.
  // Other recoverable failures, such as invalid compact data, use their own paths.
  if (reason != null && reason !== CONTEXT_OVERFLOW_REASON) return false;
  const diagnostics = [message, sdkError].filter((value): value is string => typeof value === 'string');
  return !diagnostics.some(isRemoteCompactEncryptedContentError) &&
    (reason === CONTEXT_OVERFLOW_REASON || diagnostics.some(isContextOverflowErrorMessage));
}

export function isOversizedHistoryErrorData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  return (data as { reason?: unknown }).reason === CODEX_HISTORY_OVERSIZED_REASON;
}

/** A new companion input may retire an explicitly rejected compact operation.
 * Bare empty responses, transport failures and ordinary generation errors are
 * not proof of a broken compact context. Reuse the native failure classifier.
 */
function isCompanionCompactFailure(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as { message?: unknown; sdkError?: unknown };
  return [record.message, record.sdkError].some(value =>
    typeof value === 'string'
    && /error during compaction|pi compact failed|error running remote compact task/i.test(value)
    && isDeterministicHostCompactFailure(value.replace(/error running remote compact task/ig, 'Error during compaction')));
}

/**
 * 上游拒收「可选请求增强字段」的终态错误（PI 专属自愈对象）。
 * 只认结构化 reason，或「被点名缓存字段 + 明确拒收关系」的错误文案；
 * 普通 400 / 鉴权失败不满足，不得拿来自愈。
 */
export function isUnsupportedRequestOptionErrorData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { reason?: unknown; message?: unknown; sdkError?: unknown };
  if (rec.reason === UNSUPPORTED_REQUEST_OPTION_REASON) return true;
  return [rec.message, rec.sdkError].some(
    (value) => typeof value === 'string' && isUnsupportedRequestOptionErrorMessage(value),
  );
}

/**
 * Whether the broadcast of a terminal error is held for context recovery: an overflow-class
 * terminal error of a local task (sessionEventDelivery.ts holds it and reserves its persist id).
 */
export function holdsContextRecoveryBroadcast(
  session: Pick<Session, 'remoteHostId'> & { agentKind?: Session['agentKind'] },
  event: AgentEvent,
): boolean {
  return (
    !session.remoteHostId &&
    event.type === 'error' &&
    isTerminalTurnErrorEvent(event) &&
    (isContextOverflowErrorData(event.data) ||
      (session.agentKind === 'pi' && isPiRequestBodyTooLarge(event.data)) ||
      isOversizedHistoryErrorData(event.data) ||
      // 与 sessionEventTerminal 的 overflowClaim 判据保持一致：PI compat 自愈的终态错误
      // 也要先压住广播并预留 persistId，否则自愈失败时 surfaceOverflowFailure 拿不到
      // 预留 id（dedup 已被吃掉），错误行不落库、后台任务历史里看不到失败。
      isUnsupportedRequestOptionErrorData(event.data))
  );
}

function unsupportedRequestOptionErrorText(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const rec = data as { message?: unknown; sdkError?: unknown };
  return [rec.message, rec.sdkError].find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  ) ?? '';
}

export interface NativeSessionRecoveryTarget {
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}

function isPiRequestBodyRecoveryExhausted(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { message?: unknown; sdkError?: unknown };
  return [rec.message, rec.sdkError].some(value =>
    typeof value === 'string' && value.includes(PI_REQUEST_BODY_RECOVERY_EXHAUSTED));
}

/** Pi's byte-limit error, including the compact-failed marker from a native retry. */
export function isPiRequestBodyTooLarge(data: unknown): boolean {
  if (isPiRequestBodyRecoveryExhausted(data)) return true;
  if (!data || typeof data !== 'object') return false;
  const rec = data as { message?: unknown; sdkError?: unknown };
  return [rec.message, rec.sdkError].some(value =>
    typeof value === 'string' && (
      /Failed to buffer the request body:\s*length limit exceeded/i.test(value)
      || /\b413\b[^\n]{0,120}\b(?:request body|payload|request entity too large|content too large|length limit exceeded)\b/i.test(value)
    ));
}

/** PI 原生会话已经无法继续：超限，或 prompt RPC 超时（巨大 jsonl resume 卡死）。 */
export function shouldRebuildPiNativeSession(data: unknown): boolean {
  return isContextOverflowErrorData(data, 'pi') || isPiPromptRpcTimeoutError(data) || isPiRequestBodyTooLarge(data);
}

const GROK_4_CONTEXT_CAP = 500_000;

export function effectiveContextWindow(
  model: string | null | undefined,
  reportedWindow: number,
  verifiedWindow?: number | null,
): number {
  if (typeof verifiedWindow === 'number' && verifiedWindow > 0) return verifiedWindow;
  const reported = Number.isFinite(reportedWindow) && reportedWindow > 0 ? reportedWindow : 0;
  if (typeof model === 'string' && /grok-4/i.test(model)) {
    return reported > 0 ? Math.min(reported, GROK_4_CONTEXT_CAP) : GROK_4_CONTEXT_CAP;
  }
  return reported;
}

/** @deprecated Kept for callers/tests that still use the old PI-specific name. */
export const effectivePiContextWindow = effectiveContextWindow;

export function lookupVerifiedContextWindow(
  resolve:
    ((agentKind: string, modelId: string, providerId: string | null) => number | null) | undefined,
  model: string | null | undefined,
  providerId?: string | null,
  agentKind?: string,
): number | null {
  if (!resolve || !model) return null;
  const ids = [model];
  const slash = model.lastIndexOf('/');
  if (slash >= 0) ids.push(model.slice(slash + 1));
  if (model.startsWith('x-ai/')) ids.push(`xai/${model.slice(5)}`);
  // A missing provider is an unresolved route, not permission to borrow the
  // xAI catalog entry. The Grok model-level cap below remains the only generic
  // fallback; directory lookup must stay scoped to this session's provider.
  const providerIds = [providerId ?? null];
  for (const id of [...new Set(ids)]) {
    const callResolve = (pid: string | null): number | null => resolve(agentKind ?? 'pi', id, pid);
    const hit = providerIds
      .map(callResolve)
      .find((value) => typeof value === 'number' && value > 0);
    if (typeof hit === 'number' && hit > 0) return hit;
  }
  return null;
}

/** 同模型发送前只认满窗。切小窗口的 danger 仍走 assessModelSwitchContext，不走这里。 */
export function shouldRebuildForContextPressure(
  tokens: number,
  window: number,
  _autoCompactThresholdPct?: number,
): boolean {
  if (!Number.isFinite(tokens) || tokens <= 0) return false;
  if (!Number.isFinite(window) || window <= 0) return false;
  return tokens >= window;
}

function isSyntheticUser(message: OverflowSourceMessage): boolean {
  if (message.role !== 'user') return false;
  return extractPlainText(message.content).startsWith(SYNTHETIC_TRIGGER_PREFIX);
}

function hasTurnSideEffects(messagesAfterUser: OverflowSourceMessage[]): boolean {
  return messagesAfterUser.some((message) => message.role !== 'error' && !isEmptyModelChangeMarker(message));
}

export type OverflowReplayWireMessage =
  string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> };

function isOverflowReplayWireMessage(value: unknown): value is OverflowReplayWireMessage {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.type === 'user' && (typeof record.content === 'string' || Array.isArray(record.content))
  );
}

export function persistedUserContentToWireMessage(content: unknown): OverflowReplayWireMessage {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return persistedUserContentToWireMessage(JSON.parse(content));
      } catch {
        return content;
      }
    }
    return content;
  }
  if (Array.isArray(content)) {
    return { type: 'user', content: content as Array<{ type: string; [k: string]: unknown }> };
  }
  if (!content || typeof content !== 'object') return '';
  const rec = content as Record<string, unknown>;
  if (isOverflowReplayWireMessage(rec.agentFacingWireContent)) {
    return rec.agentFacingWireContent;
  }
  if (rec.type === 'user') {
    if (typeof rec.content === 'string' || Array.isArray(rec.content)) {
      return rec as OverflowReplayWireMessage;
    }
  }
  const text = typeof rec.text === 'string' ? rec.text : '';
  const agentReferences = readAgentInputReferences(rec.agentReferences, text);
  const projectedText = projectAgentFacingText({
    text,
    quotesEncoded: rec.quotesEncoded === true,
    agentReferences,
  });
  const images = Array.isArray(rec.images) ? rec.images : [];
  const files = Array.isArray(rec.files) ? rec.files : [];
  if (images.length === 0 && files.length === 0) return projectedText;
  const blocks: Array<{ type: string; [k: string]: unknown }> = [];
  if (projectedText) blocks.push({ type: 'text', text: projectedText });
  for (const image of images) {
    if (!image || typeof image !== 'object') continue;
    const item = image as Record<string, unknown>;
    const path =
      typeof item.url === 'string' ? item.url : typeof item.path === 'string' ? item.path : '';
    if (path) blocks.push({ type: 'image', path });
  }
  for (const file of files) {
    if (!file || typeof file !== 'object') continue;
    const item = file as Record<string, unknown>;
    const path = typeof item.path === 'string' ? item.path : '';
    if (path) blocks.push({ type: 'file', path });
  }
  return { type: 'user', content: blocks.length > 0 ? blocks : projectedText };
}

export function planContextOverflowRollover(
  messages: OverflowSourceMessage[],
  alreadyRolledUserClientId?: string | null,
  continueFromHistory = false,
): OverflowRolloverPlan {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && message.role === 'user' && !isSyntheticUser(message)) {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex < 0) return { action: 'stop', reason: 'no-user' };
  const sourceUser = messages[lastUserIndex]!;
  if (alreadyRolledUserClientId && alreadyRolledUserClientId === sourceUser.clientId) {
    return { action: 'stop', reason: 'already-rolled' };
  }
  if (!continueFromHistory && hasTurnSideEffects(messages.slice(lastUserIndex + 1))) {
    return { action: 'stop', reason: 'has-side-effects' };
  }
  return {
    action: 'rebuild',
    sourceUserClientId: sourceUser.clientId,
    sourceUserContent: sourceUser.content,
    ...(sourceUser.agentMeta?.agentFacingWireContent !== undefined
      ? { sourceUserAgentFacingWireContent: sourceUser.agentMeta.agentFacingWireContent }
      : {}),
    ...(sourceUser.agentMeta ? { sourceUserAgentMeta: sourceUser.agentMeta } : {}),
    skipGenericReplay: isExternalDispatchOwner(sourceUser.agentMeta),
    handoffMessages: continueFromHistory
      ? messages.filter((message) => message.role !== 'error')
      : messages.slice(0, lastUserIndex),
  };
}

/**
 * 重放的是落库前的 Agent 原文（不含派发时追加的说明）：按同一份来源元数据重新生成
 * `[消息来源]`（插件 / 共享任务成员）与 `[客户端说明]`（远程设备），重建后的模型才不会把
 * 插件或共享成员的话当成任务所有者本人输入。没有来源时原样返回。
 */
export function withReplaySourceNotes(
  wire: OverflowReplayWireMessage,
  agentMeta: Record<string, unknown> | null | undefined,
  sendToSession?: AgentSendToSessionHint,
): OverflowReplayWireMessage {
  if (!agentMeta) return wire;
  const sourceNote = buildWireMessageSourceNote(
    { origin: agentMeta.origin, sourcePlugin: agentMeta.sourcePlugin, sharedTaskAuthor: agentMeta.sharedTaskAuthor,
      autoReviewUserText: agentMeta.autoReviewUserText },
    {
      visibleText: typeof wire === 'string' ? wire : extractPlainText(wire.content),
      autoResume: agentMeta.autoResume === true,
      sendToSession,
    },
  );
  const device = readMessageSourceDevice(agentMeta);
  const clientNote = device ? buildClientEnvironmentNote({ device }) : null;
  if (!sourceNote && !clientNote) return wire;
  let next = wire as HandoffWireMessage;
  if (sourceNote) next = prependNoteToWireUserMessage(next, sourceNote);
  if (clientNote) next = prependNoteToWireUserMessage(next, clientNote);
  // 以结构化 wire 交给重放：纯字符串会被当作落库内容再解析一次（`{` 开头的正文会被误读）。
  return typeof next === 'string' ? { type: 'user', content: next } : (next as OverflowReplayWireMessage);
}

/** 没有来源说明时沿用原有的 agentFacingWireContent（行为不变），有则交带说明的 wire。 */
function replayWireWithSourceNotes(
  sourceWire: OverflowReplayWireMessage,
  plan: Extract<OverflowRolloverPlan, { action: 'rebuild' }>,
  sendToSession?: AgentSendToSessionHint,
): unknown {
  const withNotes = withReplaySourceNotes(sourceWire, plan.sourceUserAgentMeta, sendToSession);
  return withNotes === sourceWire ? plan.sourceUserAgentFacingWireContent : withNotes;
}

function isExternalDispatchOwner(agentMeta: Record<string, unknown> | null | undefined): boolean {
  if (!agentMeta) return false;
  if (agentMeta.hookSource || agentMeta.imSource) return true;
  const origin = agentMeta.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return false;
  const kind = (origin as { kind?: unknown }).kind;
  // 有 origin.kind 就是外部派单方（scheduler / IM / goal / orca / …）。
  // 不要再列白名单：漏一个 kind 就会走 generic replay 冒充 Cindy 对话。
  return typeof kind === 'string' && kind.length > 0;
}

function normalizeOverflowDbAgentKind(value: string): 'cc' | 'codex' | 'pi' | 'acp' {
  // A plugin engine task's rebuild records its own engine: forks route by it, never as Claude Code.
  if (value === 'codex' || value === 'pi' || value === 'acp') return value;
  return 'cc';
}

export function engineLabelForOverflow(agentKind: string): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
  // A plugin engine task handed to another account of its engine (plugin engine accounts, 2026-11-23).
  if (agentKind === 'acp') return 'the plugin engine';
  return 'Claude Code';
}

export function errorContentToData(content: unknown): unknown {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return { message: content };
      }
    }
    return { message: content };
  }
  return content;
}

/** 最近一条终态若是超限，或（PI 专属）prompt 超时，则原生会话已死，发送前不要再 resume。 */
export function findLatestRebuildableError(
  messages: OverflowSourceMessage[],
  allowPiPromptTimeout = true,
  allowCompanionCompactFailure = false,
): unknown | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'error') {
      const data = errorContentToData(message.content);
      if (isContextOverflowErrorData(data)) return data;
      if (allowPiPromptTimeout && isPiPromptRpcTimeoutError(data)) return data;
      if (allowPiPromptTimeout && (isPiRequestBodyRecoveryExhausted(data) || isPiRequestBodyTooLarge(data))) return data;
      if (isOversizedHistoryErrorData(data)) return data;
      if (allowCompanionCompactFailure && isCompanionCompactFailure(data)) return data;
      return null;
    }
    if (message.role === 'assistant' && extractPlainText(message.content).trim().length > 0) {
      return null;
    }
  }
  return null;
}

export interface ContextOverflowRolloverDeps {
  /** Confirmed send_to_session route of the session about to be replayed; sampled before close. */
  sendToSessionHint?(sessionId: string): AgentSendToSessionHint | undefined;
  getSessionRow(sessionId: string): Promise<{
    status: string;
    source?: string | null;
    /** Resolved from the active, unarchived Bot link and Profile, never from UI hints. */
    botRole?: string | null;
    agentKind: string;
    remoteHostId: string | null;
    agentDeviceId?: string | null;
    clearedAt: number | null;
    sdkSessionId?: string | null;
    contextTokens?: number | null;
    contextWindow?: number | null;
    model?: string | null;
    providerId?: string | null;
    workingDir?: string | null;
  } | null>;
  /** An idle runtime may need a fresh context when its subscription account was paused. */
  needsNativeSessionHandoff?(sessionId: string, row: NonNullable<Awaited<ReturnType<ContextOverflowRolloverDeps['getSessionRow']>>>): Promise<boolean>;
  /** 发送前只读复核：旧错误不能把已经恢复健康的新线程再次重建。 */
  classifyCodexHistory?(threadId: string): Promise<'oversized' | 'healthy' | 'unknown'>;
  resolveVerifiedWindow?(
    agentKind: string,
    modelId: string,
    providerId: string | null,
  ): number | null;
  resolveHandoffWindow?(sessionId: string, route: {
    agentKind: string;
    model: string;
    providerId: string | null;
    agentDeviceId?: string | null;
    remoteHostId?: string | null;
  }): number | null | Promise<number | null>;
  getAutoCompactThresholdPct?(): number | undefined;
  listMessages(sessionId: string): Promise<OverflowSourceMessage[]>;
  /** Read replay history only after deciding to retire the current native context. */
  listReplayMessages?(sessionId: string): Promise<OverflowSourceMessage[]>;
  /**
   * 伙伴自己的会话清单(botHistoryScope.listBotRecallSessionIds:私聊优先、后台任务补足,
   * 并告知私聊是否没放全),写进回忆指引让 history 工具按 session_ids 限定到自己的历史。
   * 非伙伴返回空清单;失败也按空清单,不挡换窗。
   */
  listCompanionSessionIds?(sessionId: string): Promise<{ sessionIds: string[]; chatsTruncated: boolean }>;
  /** 不受 handoff 窗口限制的最近 user，避免工具密集 turn 把身份扫丢。 */
  findLatestUser?(sessionId: string): Promise<OverflowSourceMessage | null>;
  findLatestRebuildMeta(
    sessionId: string,
  ): Promise<{ reason?: string; sourceUserClientId?: string | null } | null>;
  getLiveSession(sessionId: string): {
    readonly instanceId?: string;
    getTurnGeneration?(): number;
    isTurnRunning(): boolean;
    listBackgroundTasks?(): ReadonlyArray<unknown>;
    getUsageSnapshot?(): { contextTokens: number; contextWindow: number; needsRollover?: boolean };
  } | null | undefined;
  /**
   * The task's runtime whatever its engine, a plugin engine's included (getLiveSession reads only
   * built-in engines). An account handoff (`retain-route`) retires it so the next send starts on the
   * new account. Absent = getLiveSession.
   */
  getRuntimeSession?(sessionId: string): {
    isTurnRunning(): boolean;
    listBackgroundTasks?(): ReadonlyArray<unknown>;
  } | null | undefined;
  rehydrateColdPiRuntimeForWindowVerification?(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  drainPersistQueue(): Promise<void>;
  commitRebuild(
    sessionId: string,
    handoff: string,
    meta: {
      reason: ContextRebuildReason;
      handoffCoverage?: HandoffCoverage;
      sourceUserClientId: string | null;
      /** 'acp' = plugin engine task. */
      sourceAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
      sourceModel?: string | null;
      sourceProviderId?: string | null;
      followUpHandoff?: string;
      expectedClearedAt?: number | null;
      replacementRoute?: NativeSessionRecoveryTarget & { expectedSdkSessionId: string };
    },
    signal?: AbortSignal,
  ): Promise<void>;
  setPendingHandoff(sessionId: string, handoff: string, expectedGeneration?: number): void;
  readPendingHandoffGeneration?(sessionId: string): number;
  replayUserMessage(
    sessionId: string,
    content: unknown,
    agentFacingWireContent?: unknown,
    recovery?: { signal?: AbortSignal; continueFromHistory?: false } | {
      signal?: AbortSignal;
      continueFromHistory: true;
      piCacheCompatibility?: PiCacheCompatibility;
      sourceUserContent: unknown;
      sourceUserClientId: string;
      sourceCapabilitySelectionText: string;
    },
  ): Promise<{ accepted: boolean }>;
  getRecoveryAbortSignal?(sessionId: string, skippedInput?: ClaimedOversizedInput): AbortSignal;
  /**
   * Read persisted learning for the exact connection/wire-model/route.
   * A live runtime receipt separately confirms whether it actually loaded the fix.
   */
  readPiNativeCompatOverride?(
    providerId: string,
    modelId: string,
    routeKey?: string,
  ): Record<string, unknown> | undefined;
  /** PI provider compat 自愈：把本次学习到的 compat 修正落盘，供重建的 models.json 合并。
   *  返回 true 仅当条目确实落盘；false 时调用方不得重放（否则闩锁永远是假、无限重试）。 */
  recordPiNativeCompatOverride?(
    providerId: string,
    modelId: string,
    compat: Record<string, unknown>,
    routeKey?: string,
  ): Promise<boolean> | boolean;
  /** Synchronous: external dispatch may release its turn marker on this same terminal event. */
  hasExternalRecoveryOwner?(sessionId: string): boolean;
  onRebuilt?(sessionId: string): void;
  withSessionLock?<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  withCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

/** Only the companion's direct chat shares Desktop's automatic continuation owner. */
export function isCanonicalBotContext(row: { source?: string | null; botRole?: string | null }): boolean {
  return row.source === 'bot' && row.botRole === 'canonical';
}

export function canContinueContextRecovery(row: { source?: string | null; botRole?: string | null }): boolean {
  return row.source === 'desktop' || isCanonicalBotContext(row);
}

type RecoveryTurnIdentity = { instanceId?: string; generation?: number; inputClientId?: string };
export type ClaimedOversizedInput = Required<RecoveryTurnIdentity>;

export type ContextRebuildReason =
  | 'context-overflow'
  | 'model-window-switch'
  | 'pi-prompt-timeout'
  | 'native-session-recovery'
  | 'idle-gap';

/**
 * 伙伴的对话(主对话 + 私聊话题 + IM 群 / 话题 / 外部私聊专线 + 伙伴群聊专线)共用同一套上下文自管理
 * 规则:到线换窗、工具结果入交接、空闲间隔刷新。委派 / 历史任务不是对话,不在此列。
 */
export function isBotChatContext(row: { source?: string | null; botRole?: string | null }): boolean {
  return (
    row.source === 'bot' &&
    (row.botRole === 'canonical' || row.botRole === 'thread' || row.botRole === 'routine' || row.botRole === 'channel' || row.botRole === 'group')
  );
}

export type OverflowClaimResult = 'claimed' | 'in-flight' | 'idle';

export type ModelWindowSwitchPreparationResult =
  | 'not-needed'
  | 'confirmation-required'
  | 'rebuilt'
  | 'busy'
  | 'remote-unsupported'
  | 'unknown-context'
  | 'in-flight';

export function hasModelWindowContextToProtect(
  contextTokensKnown: boolean,
  contextTokens: number,
): boolean {
  return !contextTokensKnown || contextTokens !== 0;
}

export function shouldRebuildForModelWindowSwitch(input: {
  contextTokens: number;
  currentContextWindow: number;
  targetContextWindow: number;
}): boolean {
  if (
    !Number.isFinite(input.currentContextWindow) ||
    input.currentContextWindow <= 0 ||
    !Number.isFinite(input.targetContextWindow) ||
    input.targetContextWindow <= 0 ||
    input.targetContextWindow >= input.currentContextWindow
  ) {
    return false;
  }
  return shouldHandoffAfterContextAssessment(
    assessModelSwitchContext({
      contextTokens: input.contextTokens,
      targetContextWindow: input.targetContextWindow,
      autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
    }),
  );
}

interface ModelWindowSwitchTarget {
  contextWindow: number;
  verifiedHandoffWindow?: number | null;
  nextInputChars?: number;
  recheckTargetPressure?: boolean;
  confirmedTargetPressure?: boolean;
  onConfirmationRequired?: (contextTokens: number) => void;
  assertCanCommit?: () => void;
  beforeClose?: () => void;
  /** A host can commit the new route and retire the old native ID atomically. */
  replacementRoute?: NativeSessionRecoveryTarget;
  signal?: AbortSignal;
}

export function createContextOverflowRollover(deps: ContextOverflowRolloverDeps): {
  claim(sessionId: string, turnIdentity?: RecoveryTurnIdentity, recoverable?: boolean): OverflowClaimResult;
  cancelRecovery(sessionId: string, reason?: 'queued-input'): void;
  tryRecover(
    sessionId: string,
    errorData: unknown,
    /** 产生该终态错误的 turn 身份：区分「同一轮的重复投递」与「重放后的新一轮失败」。 */
    turnIdentity?: RecoveryTurnIdentity,
    surfaceQueuedFailure?: () => void,
  ): Promise<boolean>;
  prepareUnhealthySession(sessionId: string, outboundUserClientId?: string): Promise<boolean>;
  prepareNativeSessionRecovery(
    sessionId: string,
    // null is an explicit Bot restart. retain-route carries an ordinary task to a
    // different subscription account without changing its model or replaying input.
    target: NativeSessionRecoveryTarget | 'retain-route' | null,
    assertCanCommit: () => void,
    signal?: AbortSignal,
    retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void },
  ): Promise<void>;
  prepareModelWindowSwitch(
    sessionId: string,
    target: ModelWindowSwitchTarget,
  ): Promise<ModelWindowSwitchPreparationResult>;
} {
  const inFlight = new Map<string, AbortController | undefined>();
  const claimTurns = new WeakMap<AbortController, RecoveryTurnIdentity>();
  const queuedInputCancellations = new WeakSet<AbortController>();
  // One automatic continuation per source input, not one per replacement thread.
  const continuedInputs = new Map<string, string>();
  // 自愈成功时那一轮的 turn 身份：同身份再次到达 = 同一轮的重复终态投递（丢弃）；
  // 新身份 = 重放后的新一轮失败（必须 surface，不能静默吞掉）。
  const healedCompatTurns = new Map<string, { instanceId?: string; generation?: number }>();
  /**
   *  (会话, provider, model) 已经用「已学覆盖」重建过：再失败就不再自动重建，交常规
   *  错误面。必须带上 pair：同一会话换模型后，旧模型的记录不能挡住新模型的自愈。
   */
  const rebuiltWithLearnedCompat = new Set<string>();

  // 伙伴自有会话清单同样是增强:非伙伴不查,读不到按只认当前对话。
  const companionRecall = async (
    sessionId: string,
    companion: boolean,
  ): Promise<{ companionSessionIds: string[]; companionSessionIdsTruncated: boolean }> => {
    const none = { companionSessionIds: [], companionSessionIdsTruncated: false };
    if (!companion) return none;
    try {
      const own = await deps.listCompanionSessionIds?.(sessionId);
      return own ? { companionSessionIds: own.sessionIds, companionSessionIdsTruncated: own.chatsTruncated } : none;
    } catch {
      return none;
    }
  };
  const rebuildWindow = async (
    sessionId: string,
    row: NonNullable<Awaited<ReturnType<ContextOverflowRolloverDeps['getSessionRow']>>>,
    target?: { model: string; providerId: string | null },
    liveWindow?: number,
  ) => {
    const model = target?.model ?? row.model;
    if (!model || row.remoteHostId) return null;
    const providerId = target ? target.providerId : row.providerId ?? null;
    const verified = deps.resolveHandoffWindow
      ? await deps.resolveHandoffWindow(sessionId, { agentKind: row.agentKind, model, providerId, agentDeviceId: row.agentDeviceId })
      : row.agentDeviceId ? null : lookupVerifiedContextWindow(deps.resolveVerifiedWindow, model, providerId, row.agentKind);
    if (verified === null || target) return verified;
    // Same-route measurements can tighten a proven limit. A snapshot or
    // persisted default alone does not establish the destination's capacity.
    return Math.min(verified, ...[liveWindow, row.contextWindow].filter(
      (window): window is number => typeof window === 'number' && Number.isFinite(window) && window > 0,
    ));
  };
  const runRecover = async (
    sessionId: string,
    errorData: unknown,
    signal?: AbortSignal,
    turnIdentity?: { instanceId?: string; generation?: number },
    externalOwnerAtFailure = false,
  ): Promise<boolean> => {
    signal?.throwIfAborted();
    const oversized = isOversizedHistoryErrorData(errorData);
    const piRequestTooLarge = isPiRequestBodyTooLarge(errorData);
    const codexNativeRecovery = oversized || isCompactionModelUnavailable(errorData);
    const checkExternalOwner = codexNativeRecovery || piRequestTooLarge;
    const unsupportedOption = isUnsupportedRequestOptionErrorData(errorData);
    if (!isContextOverflowErrorData(errorData) && !oversized && !piRequestTooLarge && !unsupportedOption) return false;
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
    signal?.throwIfAborted();
    if (!sessionRow || sessionRow.status === 'deleted') return false;
    // SSH only. device-link 会话落在被控桌面本地库,没有 remoteHostId,必须继续换窗。
    if (sessionRow.remoteHostId) return false;
    // compat 自愈只服务本机桌面会话（与 replayUserMessage 的 continueFromHistory 一致）：
    // 外部派单方有自己的重试语义，canonical bot 的派单走 owner 路径，不在这里代播。
    if (unsupportedOption && (sessionRow.source !== 'desktop' || sessionRow.agentKind !== 'pi')) return false;
    if (codexNativeRecovery && sessionRow.agentKind !== 'codex') return false;
    if (oversized && !canContinueContextRecovery(sessionRow)) return false;
    if (piRequestTooLarge && sessionRow.agentKind !== 'pi') return false;
    // A plugin engine cannot shrink its own history; the task continues in a fresh session on the same
    // engine with a handoff (docs/plans/acp-plugin-bridge.md). getLiveSession hides plugin engine
    // runtimes, so the busy check and the retirement read the runtime itself; without that reader
    // nothing is rebuilt (a rebuild beside a still-open runtime would hand over into the old session).
    const pluginEngine = sessionRow.agentKind === 'acp';
    if (pluginEngine && !deps.getRuntimeSession) return false;
    // The IM owner supplies approval during its own send; generic replay cannot restore that policy.
    if (pluginEngine && (externalOwnerAtFailure || deps.hasExternalRecoveryOwner?.(sessionId))) return false;

    return deps.withCloseSuppressed(sessionId, async () => {
      const live = deps.getLiveSession(sessionId);
      const runtime = pluginEngine ? deps.getRuntimeSession?.(sessionId) : live;
      // Sampled while the source runtime is still live; the replay below goes through the send transaction.
      const sendToSession = deps.sendToSessionHint?.(sessionId);
      if (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0) {
        deps.log.warn('context overflow rollover skipped: turn still running', { sessionId });
        return false;
      }
      const tokens: 'violated' | 'unknown' = isContextOverflowErrorData(errorData)
        ? 'violated'
        : 'unknown';
      // ── PI provider compat 自愈：上游拒收可选请求字段（如 prompt_cache_retention）──
      // 失败轮零产出，学习该 provider/model 的 compat 修正后关会话重建（新 models.json
      // 不再带该字段），并重放同一轮用户消息。只做一次：已学过的 (provider, model)
      // 再失败就交给常规错误面，绝不循环重试。
      if (unsupportedOption) {
        // Native provider recovery owns this failure, including the decision
        // not to retry. Never stack a legacy process rebuild on top of it.
        if ((errorData as { piCacheRecoveryHandled?: boolean }).piCacheRecoveryHandled) return false;
        if (!live && turnIdentity?.instanceId) return false;
        const compat = unsupportedRequestOptionCompatOverride(
          unsupportedRequestOptionErrorText(errorData),
        );
        const receipt = (errorData as { piCacheCompatibility?: PiCacheCompatibility }).piCacheCompatibility;
        const providerId = receipt?.providerId;
        const modelId = receipt?.wireModelId;
        if (!receipt || !/^[a-f0-9]{64}$/.test(receipt.routeKey)
          || receipt.providerId !== sessionRow.providerId || receipt.modelId !== sessionRow.model) return false;
        // providerId 为 null（老会话/远端控制端未持久化）时无法确定学习键，不自愈。
        if (!compat || !providerId || !modelId || !deps.recordPiNativeCompatOverride) {
          return false;
        }
        const source = await deps.listMessages(sessionId);
        signal?.throwIfAborted();
        const plan = planContextOverflowRollover(source, continuedInputs.get(sessionId));
        // 同一轮重复终态 error：上一次自愈已经重放并续跑过，这次直接丢弃（不重放、
        // 不落错误行）。必须用「实例 + 轮次」身份区分：重放失败是新一轮（新 instanceId /
        // 新 generation），必须照常 surface，否则真实的重试失败会被静默吞掉。
        const sourceUser =
          plan.action === 'rebuild'
            ? { clientId: plan.sourceUserClientId }
            : [...source].reverse().find((message) => message.role === 'user' && !isSyntheticUser(message));
        const healedTurn = healedCompatTurns.get(sessionId);
        if (
          sourceUser &&
          healedTurn?.generation !== undefined &&
          healedTurn.generation === turnIdentity?.generation &&
          healedTurn.instanceId === turnIdentity?.instanceId &&
          continuedInputs.get(sessionId) === sourceUser.clientId
        ) {
          return true;
        }
        // A late terminal event must not retire a new runtime or a later turn.
        const sourceGeneration = live?.getTurnGeneration?.();
        const sourceUnchanged = () => {
          const currentLive = deps.getLiveSession(sessionId);
          return currentLive?.instanceId === live?.instanceId
            && currentLive?.getTurnGeneration?.() === sourceGeneration
            && (!turnIdentity?.instanceId || !currentLive?.instanceId || turnIdentity.instanceId === currentLive.instanceId)
            && (turnIdentity?.generation === undefined || !currentLive?.getTurnGeneration || turnIdentity.generation === currentLive.getTurnGeneration())
            && !currentLive?.isTurnRunning()
            && !(currentLive?.listBackgroundTasks?.().length);
        };
        if (!sourceUnchanged()) return false;
        const learnedBefore = deps.readPiNativeCompatOverride?.(providerId, modelId, receipt.routeKey) ?? false;
        const rebuiltKey = JSON.stringify([sessionId, providerId, modelId, receipt.routeKey]);
        // 磁盘上已学过（别的会话先学到、或用户在别处修好）时，还要区分「已学过」和
        // 「当前 runtime 已应用」：启动时 models.json 里没有该覆盖的旧 runtime 仍然会一直
        // 400，普通发送不会刷新模型配置，所以这里要允许它应用覆盖并重建一次。已经用覆盖
        // 重建过的 runtime 再收到同一类 400 说明覆盖没解决问题，直接交常规错误面，绝不
        // 反复 close/重放。判据按 pair 记：换过模型的会话不能被旧模型的记录挡住。
        if (receipt.applied || (learnedBefore && rebuiltWithLearnedCompat.has(rebuiltKey))) {
          return false;
        }
        // 外部派单方（Orca / scheduler / IM / ghost setup）拥有自己的重试语义：不能代它
        // 重放用户消息 —— 派单正文经 wire 投影可能退化为空，重复发送还可能让两方各跑一次。
        const externalOwner =
          externalOwnerAtFailure || (plan.action !== 'stop' &&
            (plan.skipGenericReplay || (deps.hasExternalRecoveryOwner?.(sessionId) ?? false)));
        // Saving is independent of replay: preserve valid learning even for owner-managed turns.
        const learned = learnedBefore || await deps.recordPiNativeCompatOverride(providerId, modelId, compat, receipt.routeKey);
        signal?.throwIfAborted();
        if (!learned || !sourceUnchanged()) return false;
        const current = await deps.getSessionRow(sessionId);
        signal?.throwIfAborted();
        if (!current || current.status !== 'active' || current.clearedAt !== sessionRow.clearedAt
          || current.providerId !== receipt.providerId || current.model !== receipt.modelId) return false;
        const currentMessages = await deps.listMessages(sessionId);
        signal?.throwIfAborted();
        const latestUser = [...currentMessages].reverse().find((message) => message.role === 'user' && !isSyntheticUser(message));
        if (!sourceUnchanged() || latestUser?.clientId !== sourceUser?.clientId) return false;
        // Retire the idle stale runtime so the next owner-managed send loads the fix.
        if (live) await deps.closeSession(sessionId);
        signal?.throwIfAborted();
        // The Pi receipt also covers output not yet flushed to the desktop database.
        if (plan.action === 'stop' || externalOwner
          || (errorData as { piCacheRecoverySafe?: boolean }).piCacheRecoverySafe !== true) {
          return false;
        }
        // Consume before any async close/replay; an error cannot re-arm this input.
        continuedInputs.set(sessionId, plan.sourceUserClientId);
        rebuiltWithLearnedCompat.add(rebuiltKey);
        signal?.throwIfAborted();
        const sourceWire = persistedUserContentToWireMessage(
          plan.sourceUserAgentFacingWireContent ?? plan.sourceUserContent,
        );
        const sourceText = typeof sourceWire === 'string' ? sourceWire : sourceWire.content;
        const replay = await deps.replayUserMessage(
          sessionId,
          plan.sourceUserContent,
          replayWireWithSourceNotes(sourceWire, plan, sendToSession),
          {
            signal,
            // 保留同一 Pi 会话历史：失败轮的 error assistant 会被 pi-ai 序列化时
            // 跳过，模型看到的仍是同一条用户请求，重放即重试。
            continueFromHistory: true,
            piCacheCompatibility: receipt,
            sourceUserContent: plan.sourceUserContent,
            sourceUserClientId: plan.sourceUserClientId,
            sourceCapabilitySelectionText:
              typeof sourceText === 'string' ? sourceText : extractPlainText(sourceText),
          },
        );
        signal?.throwIfAborted();
        if (!replay.accepted) {
          deps.log.warn('pi provider compat replay was not accepted', {
            sessionId,
            providerId,
            modelId,
          });
          return false;
        }
        deps.onRebuilt?.(sessionId);
        continuedInputs.set(sessionId, plan.sourceUserClientId);
        if (turnIdentity?.generation !== undefined) {
          healedCompatTurns.set(sessionId, turnIdentity);
        }
        deps.log.info('pi provider compat learned; replayed the user message', {
          sessionId,
          providerId,
          modelId,
          compat,
        });
        return true;
      }
      const action = decideCindyCompression({
        local: true,
        bytes: oversized || piRequestTooLarge ? 'violated' : 'unknown',
        tokens,
      });
      if (action !== 'rebuild') return false;
      const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
      const [source, rebuildMeta] = await Promise.all([
        (deps.listReplayMessages ?? deps.listMessages)(sessionId),
        deps.findLatestRebuildMeta(sessionId),
      ]);
      signal?.throwIfAborted();
      const alreadyRolled =
        rebuildMeta?.reason === 'context-overflow' ? rebuildMeta.sourceUserClientId : null;
      // Tool-heavy turns may have pushed the user out of the bounded history window.
      // Keep the original input identity and intent without replaying it as a new request.
      let recoverySource = source;
      if (oversized && !source.some((message) => message.role === 'user' && !isSyntheticUser(message))) {
        const sourceUser = await deps.findLatestUser?.(sessionId);
        signal?.throwIfAborted();
        if (sourceUser && !isSyntheticUser(sourceUser)) recoverySource = [sourceUser, ...source];
      }
      const plan = planContextOverflowRollover(recoverySource, alreadyRolled, oversized);
      if (plan.action === 'stop') {
        deps.log.info('context overflow rollover stopped', {
          sessionId,
          reason: plan.reason,
        });
        return false;
      }

      if (checkExternalOwner && (plan.skipGenericReplay || deps.hasExternalRecoveryOwner?.(sessionId))) return false;
      if (codexNativeRecovery) {
        if (continuedInputs.get(sessionId) === plan.sourceUserClientId) return false;
        // Claim the input before any destructive recovery step, even if commit/send fails.
        continuedInputs.set(sessionId, plan.sourceUserClientId);
      }

      if (runtime) await deps.closeSession(sessionId);
      signal?.throwIfAborted();
      if (checkExternalOwner && deps.hasExternalRecoveryOwner?.(sessionId)) return false;
      const sourceWire = persistedUserContentToWireMessage(
        plan.sourceUserAgentFacingWireContent ?? plan.sourceUserContent,
      );
      const sourceText = typeof sourceWire === 'string' ? sourceWire : sourceWire.content;
      const label = engineLabelForOverflow(sessionRow.agentKind);
      const handoffOptions: BuildHandoffOptions = {
        fromLabel: label,
        toLabel: label,
        sessionId,
        targetContextWindow: await rebuildWindow(sessionId, sessionRow, undefined, live?.getUsageSnapshot?.().contextWindow),
        nextInputChars: oversized ? CODEX_HISTORY_CONTINUE_MESSAGE.length : extractPlainText(sourceText).length,
        reason: oversized || piRequestTooLarge ? 'native-session-recovery' : 'context-overflow',
        companion: isBotChatContext(sessionRow),
        ...(await companionRecall(sessionId, isBotChatContext(sessionRow))),
      };
      const { handoff, handoffCoverage } = buildHandoff(plan.handoffMessages, handoffOptions);
      // If a follow-up cancels replay after commit, its handoff still needs the failed request.
      const followUpHandoff = piRequestTooLarge
        ? buildHandoff(source.filter((message) => message.role !== 'error'), {
            ...handoffOptions, nextInputChars: undefined,
          }).handoff
        : undefined;
      signal?.throwIfAborted();
      if (piRequestTooLarge && deps.hasExternalRecoveryOwner?.(sessionId)) return false;
      await deps.commitRebuild(sessionId, handoff, {
        reason: 'context-overflow',
        handoffCoverage,
        sourceUserClientId: plan.sourceUserClientId,
        sourceAgentKind: normalizeOverflowDbAgentKind(sessionRow.agentKind),
        sourceModel: sessionRow.model ?? null,
        sourceProviderId: sessionRow.providerId ?? null,
        ...(followUpHandoff === undefined ? {} : { followUpHandoff }),
        expectedClearedAt: sessionRow.clearedAt,
      }, signal);
      let replayAccepted = false;
      try {
        signal?.throwIfAborted();
        deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
        if (plan.skipGenericReplay || (pluginEngine && deps.hasExternalRecoveryOwner?.(sessionId))) {
          deps.log.info('overflow rebuilt; external owner must retry send', {
            sessionId,
            sourceUserClientId: plan.sourceUserClientId,
          });
          return true;
        }
        if (checkExternalOwner && deps.hasExternalRecoveryOwner?.(sessionId)) return false;
        const replay = await deps.replayUserMessage(
          sessionId,
          oversized ? CODEX_HISTORY_CONTINUE_MESSAGE : plan.sourceUserContent,
          oversized ? undefined : replayWireWithSourceNotes(sourceWire, plan, sendToSession),
          oversized ? {
            signal,
            continueFromHistory: true,
            sourceUserContent: plan.sourceUserContent,
            sourceUserClientId: plan.sourceUserClientId,
            sourceCapabilitySelectionText: typeof sourceText === 'string' ? sourceText : extractPlainText(sourceText),
          } : { signal },
        );
        replayAccepted = replay.accepted;
        signal?.throwIfAborted();
        if (!replayAccepted) {
          deps.log.warn('context overflow rollover replay was not accepted', {
            sessionId,
            sourceUserClientId: plan.sourceUserClientId,
          });
          return false;
        }
        // 重放被接受后再清 recovery：失败时要保留 Retry，不能先 clearError。
        deps.onRebuilt?.(sessionId);
        deps.log.info(oversized ? 'codex image history rebuilt and continued' : 'context overflow rollover replayed user message', {
          sessionId,
          sourceUserClientId: plan.sourceUserClientId,
        });
        return true;
      } catch (error) {
        // The replacement already holds the original input when replay is cancelled.
        if (signal?.aborted) return true;
        throw error;
      } finally {
        if (followUpHandoff !== undefined && !replayAccepted) {
          deps.setPendingHandoff(sessionId, followUpHandoff, handoffGeneration);
        }
      }
    });
  };

  const runPrepareModelWindowSwitch = async (
    sessionId: string,
    target: ModelWindowSwitchTarget,
  ): Promise<ModelWindowSwitchPreparationResult> => {
    target.signal?.throwIfAborted();
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
    if (!sessionRow || sessionRow.status === 'deleted' || !sessionRow.sdkSessionId) {
      return 'not-needed';
    }
    // Native Codex can compact with the previous model before the smaller turn.
    // This direct entry also serves automatic/Orca switches outside the UI gate.
    if (sessionRow.agentKind === 'codex') return 'not-needed';
    const persistedContextTokens =
      typeof sessionRow.contextTokens === 'number' &&
      Number.isFinite(sessionRow.contextTokens) &&
      sessionRow.contextTokens >= 0
        ? sessionRow.contextTokens
        : 0;
    let live = deps.getLiveSession(sessionId);
    let rehydratedColdPi = false;
    if (sessionRow.agentKind === 'pi' && !live) {
      if (sessionRow.remoteHostId) {
        // A cold SSH runtime cannot be rehydrated locally. Persisted usage is still
        // sufficient to allow an empty/low-pressure switch or reject a required rebuild.
        const requiresRemoteRebuild = shouldHandoffAfterContextAssessment(
          assessModelSwitchContext({
            contextTokens: persistedContextTokens,
            targetContextWindow: target.contextWindow,
            autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
          }),
        );
        return requiresRemoteRebuild ? 'remote-unsupported' : 'not-needed';
      }
      if (!deps.rehydrateColdPiRuntimeForWindowVerification) return 'unknown-context';
      target.assertCanCommit?.();
      try {
        await deps.rehydrateColdPiRuntimeForWindowVerification(sessionId);
      } catch (error) {
        deps.log.warn('cold Pi runtime window verification failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return 'unknown-context';
      }
      live = deps.getLiveSession(sessionId);
      rehydratedColdPi = true;
    }
    const liveUsage = live?.getUsageSnapshot?.();
    if (
      rehydratedColdPi &&
      (!liveUsage || !Number.isFinite(liveUsage.contextWindow) || liveUsage.contextWindow <= 0)
    ) {
      return 'unknown-context';
    }
    const liveContextTokens =
      liveUsage && Number.isFinite(liveUsage.contextTokens) && liveUsage.contextTokens >= 0
        ? liveUsage.contextTokens
        : null;
    // A freshly/lazily attached runtime reports the placeholder 0 before any usage.
    // Only persisted 0 confirms that zero is authoritative; a positive live value is authoritative itself.
    const contextTokens =
      liveContextTokens !== null && (liveContextTokens > 0 || persistedContextTokens === 0)
        ? liveContextTokens
        : persistedContextTokens;
    const reportedCurrentWindow =
      liveUsage && Number.isFinite(liveUsage.contextWindow) && liveUsage.contextWindow > 0
        ? liveUsage.contextWindow
        : (sessionRow.contextWindow ?? 0);
    const verifiedCurrentWindow = lookupVerifiedContextWindow(
      deps.resolveVerifiedWindow,
      sessionRow.model,
      sessionRow.providerId,
      sessionRow.agentKind,
    );
    // Cold Pi rows may contain either a catalog value or a runtime-verified value in
    // the same legacy column. Rehydration above makes get_state the cold-path source.
    const piRuntimeWindow =
      liveUsage && Number.isFinite(liveUsage.contextWindow) && liveUsage.contextWindow > 0
        ? liveUsage.contextWindow
        : (sessionRow.contextWindow ?? 0);
    const currentContextWindow =
      sessionRow.agentKind === 'pi'
        ? piRuntimeWindow
        : effectiveContextWindow(
            sessionRow.model,
            reportedCurrentWindow,
            verifiedCurrentWindow,
          );
    const targetPressureRequiresRebuild =
      target.recheckTargetPressure === true &&
      shouldHandoffAfterContextAssessment(
        assessModelSwitchContext({
          contextTokens,
          targetContextWindow: target.contextWindow,
          autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
        }),
      );
    // Missing old-route metadata cannot block a switch. If target pressure is
    // known, use the existing durable handoff; otherwise try native continuation.
    if (currentContextWindow <= 0 && !targetPressureRequiresRebuild) return 'not-needed';
    if (
      !targetPressureRequiresRebuild &&
      !shouldRebuildForModelWindowSwitch({
        contextTokens,
        currentContextWindow,
        targetContextWindow: target.contextWindow,
      })
    ) {
      return 'not-needed';
    }
    if (sessionRow.remoteHostId) return 'remote-unsupported';
    if (live?.isTurnRunning()) return 'busy';
    if (targetPressureRequiresRebuild && target.confirmedTargetPressure !== true) {
      target.onConfirmationRequired?.(contextTokens);
      return 'confirmation-required';
    }

    const source = (await (deps.listReplayMessages ?? deps.listMessages)(sessionId)).filter(
      (message) => message.role !== 'error',
    );
    const latestUser =
      [...source].reverse().find((message) => message.role === 'user' && !isSyntheticUser(message)) ??
      (await deps.findLatestUser?.(sessionId)) ??
      null;
    const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
    target.assertCanCommit?.();
    target.signal?.throwIfAborted();
    target.beforeClose?.();
    if (live) await deps.closeSession(sessionId);
    target.assertCanCommit?.();
    const label = engineLabelForOverflow(sessionRow.agentKind);
    const { handoff, handoffCoverage } = buildHandoff(source, {
      fromLabel: label,
      toLabel: label,
      sessionId,
      targetContextWindow: target.verifiedHandoffWindow == null
        ? null : Math.min(target.contextWindow, target.verifiedHandoffWindow),
      nextInputChars: target.nextInputChars,
      reason: 'model-window-switch',
      companion: isBotChatContext(sessionRow),
      ...(await companionRecall(sessionId, isBotChatContext(sessionRow))),
    });
    target.assertCanCommit?.();
    target.signal?.throwIfAborted();
    await deps.commitRebuild(sessionId, handoff, {
      reason: 'model-window-switch',
      handoffCoverage,
      sourceUserClientId: latestUser?.clientId ?? null,
      sourceAgentKind: normalizeOverflowDbAgentKind(sessionRow.agentKind),
      sourceModel: sessionRow.model ?? null,
      sourceProviderId: sessionRow.providerId ?? null,
      expectedClearedAt: sessionRow.clearedAt,
      ...(target.replacementRoute ? {
        replacementRoute: { ...target.replacementRoute, expectedSdkSessionId: sessionRow.sdkSessionId },
      } : {}),
    }, ...(target.signal ? [target.signal] : []));
    deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
    deps.onRebuilt?.(sessionId);
    deps.log.info('model window shrink rebuilt native context before runtime switch', {
      sessionId,
      agentKind: sessionRow.agentKind,
      contextTokens,
      currentContextWindow,
      targetContextWindow: target.contextWindow,
    });
    return 'rebuilt';
  };

  const runPrepare = async (
    sessionId: string,
    signal: AbortSignal,
    outboundUserClientId?: string,
  ): Promise<boolean> => {
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
    if (!sessionRow || sessionRow.status === 'deleted') return false;
    // SSH only; device-link 会话在被控桌面是本地 session,继续换窗。
    if (sessionRow.remoteHostId) return false;
    // Same plugin engine rule as runRecover: busy check and retirement read the runtime itself.
    const pluginEngine = sessionRow.agentKind === 'acp';
    if (pluginEngine && !deps.getRuntimeSession) return false;
    const live = deps.getLiveSession(sessionId);
    const runtime = pluginEngine ? deps.getRuntimeSession?.(sessionId) : live;
    if (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0) return false;
    // A cold session with no native id has no native history left to hand off; repeated
    // pre-send probes before bootstrap must not append duplicate context rebuild cards.
    if (!sessionRow.sdkSessionId && !runtime) return false;
    const accountHandoff = await deps.needsNativeSessionHandoff?.(sessionId, sessionRow) ?? false;
    if (!sessionRow.sdkSessionId && !accountHandoff) return false;
    // All companion lanes use the ordinary Session recovery boundary. Healthy
    // contexts stay with the harness; age and companion identity do not rotate them.
    const botChat = isBotChatContext(sessionRow);
    const source = await deps.listMessages(sessionId);
    const lastError = findLatestRebuildableError(source, sessionRow.agentKind === 'pi', botChat);
    const liveUsage = live?.getUsageSnapshot?.();
    const hasLiveTokens =
      liveUsage !== undefined &&
      Number.isFinite(liveUsage.contextTokens) &&
      liveUsage.contextTokens >= 0;
    const usedTokens = hasLiveTokens
      ? liveUsage.contextTokens
      : typeof sessionRow.contextTokens === 'number'
        ? sessionRow.contextTokens
        : 0;
    const reportedWindow =
      hasLiveTokens && liveUsage.contextWindow > 0
        ? liveUsage.contextWindow
        : typeof sessionRow.contextWindow === 'number'
          ? sessionRow.contextWindow
          : 0;
    const verified = lookupVerifiedContextWindow(
      deps.resolveVerifiedWindow,
      sessionRow.model,
      sessionRow.providerId,
      sessionRow.agentKind,
    );
    const window = effectiveContextWindow(sessionRow.model, reportedWindow, verified);
    // Native compaction owns healthy contexts. Keep the existing full-window
    // recovery guard shared with ordinary Sessions (Codex manages its own limit).
    const pressure = sessionRow.agentKind !== 'codex' && shouldRebuildForContextPressure(usedTokens, window);
    const compactFailed = liveUsage?.needsRollover === true;
    const piByteRecoveryFailed = sessionRow.agentKind === 'pi' && (isPiRequestBodyRecoveryExhausted(lastError) || isPiRequestBodyTooLarge(lastError));
    const tokenViolated =
      isContextOverflowErrorData(lastError, sessionRow.agentKind) ||
      isPiPromptRpcTimeoutError(lastError) ||
      pressure ||
      compactFailed ||
      (botChat && isCompanionCompactFailure(lastError));
    const oversized = isOversizedHistoryErrorData(lastError);
    const historyHealth = oversized && sessionRow.agentKind === 'codex' && sessionRow.sdkSessionId
      ? await deps.classifyCodexHistory?.(sessionRow.sdkSessionId)
      : undefined;
    const action = decideCindyCompression({
      local: true,
      bytes: piByteRecoveryFailed || historyHealth === 'oversized' || (oversized && historyHealth !== 'healthy') ? 'violated' : 'unknown',
      tokens: tokenViolated ? 'violated' : 'unknown',
    });
    if (action !== 'rebuild' && !accountHandoff) return false;
    let lastUser: OverflowSourceMessage | undefined;
    let lastUserIndex = -1;
    for (let i = source.length - 1; i >= 0; i -= 1) {
      const message = source[i];
      if (message && message.role === 'user' && !isSyntheticUser(message)) {
        lastUser = message;
        lastUserIndex = i;
        break;
      }
    }
    if (!lastUser) {
      lastUser = (await deps.findLatestUser?.(sessionId)) ?? undefined;
      lastUserIndex = -1;
    }
    if (!lastUser && (!accountHandoff || (!sessionRow.sdkSessionId && usedTokens === 0 && source.length === 0))) return false;
    const rebuildReason: ContextRebuildReason = accountHandoff ? 'native-session-recovery' : isPiPromptRpcTimeoutError(lastError)
      ? 'pi-prompt-timeout'
      : 'context-overflow';
    // Pi 字节超限后，排队的新消息可能还没落库。只有本次明确会发送同一条 user，
    // 才把它从交接中省略，避免跟发的新消息丢掉上一条失败请求。
    // 已完成的最后一轮（后面有非 error）要留在交接里。
    // lastUser 若不在 handoff 窗口里（index < 0），窗口全是其后的 tool/assistant，算已完成。
    const pendingOutbound =
      lastUserIndex >= 0 &&
      (!piByteRecoveryFailed || (outboundUserClientId !== undefined && lastUser?.clientId === outboundUserClientId)) &&
      source.slice(lastUserIndex + 1).every((message) => message.role === 'error');
    const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
    const replaySource = await deps.listReplayMessages?.(sessionId) ?? source;
    const pendingIndex = pendingOutbound
      ? replaySource.findIndex((message) => message.clientId === lastUser?.clientId)
      : -1;
    // The same pending input will be sent normally. An input that is no longer
    // in the durable history cannot authorize replay of a newer suffix.
    if (pendingOutbound && pendingIndex < 0) return false;
    const handoffMessages = (pendingIndex >= 0 ? replaySource.slice(0, pendingIndex) : replaySource)
      .filter((message) => message.role !== 'error');
    // 关掉当前 live handle。调用方必须在解析发送目标之前调用 prepare,
    // 再 getSession / createSession;peek 之后对旧对象 send 会打到已关闭实例。
    signal.throwIfAborted();
    if (runtime) await deps.closeSession(sessionId);
    signal.throwIfAborted();
    const label = engineLabelForOverflow(sessionRow.agentKind);
    const handoffOptions: BuildHandoffOptions = {
      fromLabel: label,
      toLabel: label,
      sessionId,
      targetContextWindow: await rebuildWindow(sessionId, sessionRow, undefined, liveUsage?.contextWindow),
      reason: botChat || isOversizedHistoryErrorData(lastError) ? 'native-session-recovery' : rebuildReason,
      companion: botChat,
      ...(await companionRecall(sessionId, botChat)),
    };
    const { handoff, handoffCoverage } = buildHandoff(handoffMessages, handoffOptions);
    // If an exact retry stops before accepting its input, retain that input for the next send.
    const retryingFailedPiInput = piByteRecoveryFailed && pendingOutbound &&
      source.slice(lastUserIndex + 1).some((message) =>
        message.role === 'error' && isPiRequestBodyTooLarge(message.content));
    const followUpHandoff = retryingFailedPiInput
      ? buildHandoff(replaySource.filter((message) => message.role !== 'error'), handoffOptions).handoff
      : undefined;
    signal.throwIfAborted();
    await deps.commitRebuild(sessionId, handoff, {
      reason: rebuildReason,
      ...(followUpHandoff === undefined ? {} : { followUpHandoff }),
      handoffCoverage,
      sourceUserClientId: lastUser?.clientId ?? null,
      sourceAgentKind: normalizeOverflowDbAgentKind(sessionRow.agentKind),
      sourceModel: sessionRow.model ?? null,
      sourceProviderId: sessionRow.providerId ?? null,
      expectedClearedAt: sessionRow.clearedAt,
    }, signal);
    signal.throwIfAborted();
    deps.setPendingHandoff(sessionId, followUpHandoff ?? handoff, handoffGeneration);
    deps.onRebuilt?.(sessionId);
    deps.log.info('unhealthy native session rebuilt before send; skip compact/resume', {
      sessionId,
      reason: rebuildReason,
      sourceUserClientId: lastUser?.clientId ?? null,
    });
    return true;
  };

  return {
    async prepareNativeSessionRecovery(sessionId, target, assertCanCommit, signal, retry) {
      if (inFlight.has(sessionId)) throw new Error('Native session recovery is already in progress');
      const controller = target === 'retain-route' ? new AbortController() : undefined;
      if (controller) signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      inFlight.set(sessionId, controller);
      const assertReady = () => { signal?.throwIfAborted(); assertCanCommit(); };
      try {
        await deps.withCloseSuppressed(sessionId, async () => {
          await deps.drainPersistQueue();
          const row = await deps.getSessionRow(sessionId);
          if (!row || row.status === 'deleted' ||
              (target === 'retain-route' ? !!row.remoteHostId
                : target ? (!row.sdkSessionId || row.remoteHostId) : (row.source !== 'bot' || row.status !== 'active'))) {
            throw new Error('Native session recovery source is unavailable');
          }
          const generation = deps.readPendingHandoffGeneration?.(sessionId);
          const listReplay = deps.listReplayMessages ?? deps.listMessages;
          let source = (await listReplay(sessionId)).filter((message) => message.role !== 'error');
          if (source.length === 0 && row.contextTokens !== 0) {
            throw new Error('Cindy history is unavailable for native session recovery');
          }
          assertReady();
          const live = deps.getLiveSession(sessionId);
          // An account handoff retires the task's runtime whatever its engine (plugin engine accounts).
          const runtime = target === 'retain-route' && deps.getRuntimeSession ? deps.getRuntimeSession(sessionId) : live;
          if (target && (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0)) {
            throw new Error('Native session recovery cannot interrupt a running turn or background task');
          }
          // Manual restart closes the broken runtime without asking it to compact.
          if (runtime) await deps.closeSession(sessionId);
          assertReady();
          if (!target) {
            // Include any last output persisted while the old runtime was stopping.
            await deps.drainPersistQueue();
            assertReady();
            source = (await listReplay(sessionId)).filter((message) => message.role !== 'error');
            assertReady();
          }
          // A first dispatch may change accounts before a native thread or transcript exists.
          if (target === 'retain-route' && !row.sdkSessionId && row.contextTokens === 0 && source.length === 0) return;
          // 显式重启(target=null)对伙伴的每段对话一视同仁: 主任务与 IM / 群专线按空闲间隔
          // 刷新同一口径写交接(isBotChatContext)。换路由恢复仍只认主任务。
          const companionChat = target ? isCanonicalBotContext(row) : isBotChatContext(row);
          const handoffOptions: BuildHandoffOptions = {
            fromLabel: engineLabelForOverflow(row.agentKind),
            toLabel: engineLabelForOverflow(row.agentKind),
            sessionId,
            targetContextWindow: await rebuildWindow(
              sessionId, row, target && target !== 'retain-route' ? target : undefined, live?.getUsageSnapshot?.().contextWindow,
            ),
            reason: 'native-session-recovery',
            companion: companionChat,
            ...(await companionRecall(sessionId, companionChat)),
          };
          const { handoff, handoffCoverage } = buildHandoff(source, handoffOptions);
          // Keep the full recovery record for cancellation, restart and later inputs.
          // Only this retry is about to supply the same accepted user input itself.
          const retrySource = target === 'retain-route' && retry
            ? source.find(message => message.role === 'user' && message.clientId === retry.userClientId)
            : undefined;
          const retryHandoff = retrySource ? buildHandoff(source.filter(message => message !== retrySource), handoffOptions).handoff : undefined;
          assertReady();
          // Durable handoff, SDK reset and complete target route succeed or fail together.
          // No user turn or tool call is replayed by this control-plane operation.
          const commitArgs: Parameters<ContextOverflowRolloverDeps['commitRebuild']> = [sessionId, handoff, {
            reason: 'native-session-recovery',
            handoffCoverage,
            sourceUserClientId: [...source].reverse().find((message) => message.role === 'user')?.clientId ?? null,
            sourceAgentKind: normalizeOverflowDbAgentKind(row.agentKind),
            sourceModel: row.model ?? null,
            sourceProviderId: row.providerId ?? null,
            expectedClearedAt: row.clearedAt,
            ...(target && target !== 'retain-route' ? { replacementRoute: { ...target, expectedSdkSessionId: row.sdkSessionId! } } : {}),
          }];
          if (target === 'retain-route') assertReady();
          if (signal) commitArgs[3] = signal;
          await deps.commitRebuild(...commitArgs);
          deps.setPendingHandoff(sessionId, handoff, generation);
          if (retryHandoff !== undefined) retry?.onHandoff(handoff, retryHandoff);
          deps.onRebuilt?.(sessionId);
        });
      } finally {
        inFlight.delete(sessionId);
      }
    },

    claim(sessionId: string, turnIdentity?: RecoveryTurnIdentity, recoverable = true): OverflowClaimResult {
      if (inFlight.has(sessionId)) {
        const controller = inFlight.get(sessionId);
        const previous = controller && claimTurns.get(controller);
        const changedTurn = previous && turnIdentity && (
          (previous.instanceId !== undefined && turnIdentity.instanceId !== undefined
            && previous.instanceId !== turnIdentity.instanceId)
          || (previous.generation !== undefined && turnIdentity.generation !== undefined
            && previous.generation !== turnIdentity.generation)
        );
        if (changedTurn) {
          // The replay already ended. Preserve its error and prevent the older
          // acceptance callback from clearing it; never start another recovery.
          if (controller) {
            queuedInputCancellations.delete(controller);
            controller.abort();
          }
          return 'idle';
        }
        // Non-recoverable errors keep their existing normal error path.
        // They are observed here only to abort a known older recovery.
        return recoverable ? 'in-flight' : 'idle';
      }
      if (!recoverable) return 'idle';
      const controller = new AbortController();
      if (turnIdentity) claimTurns.set(controller, turnIdentity);
      inFlight.set(sessionId, controller);
      return 'claimed';
    },

    cancelRecovery(sessionId: string, reason?: 'queued-input'): void {
      // Keep the claim until its async work unwinds; only the hidden send is
      // cancelled, never the newer input or the session's normal generation.
      const controller = inFlight.get(sessionId);
      if (!controller) return;
      if (reason !== 'queued-input') queuedInputCancellations.delete(controller);
      else if (!controller.signal.aborted) queuedInputCancellations.add(controller);
      controller.abort();
    },

    async tryRecover(
      sessionId: string,
      errorData: unknown,
      turnIdentity?: RecoveryTurnIdentity,
      surfaceQueuedFailure?: () => void,
    ): Promise<boolean> {
      let signal: AbortSignal | undefined;
      try {
        // IM may not persist this input (protected content), and an attached IM
        // turn can outlive its binding. Check live ownership before any await.
        const piRequestTooLarge = isPiRequestBodyTooLarge(errorData);
        if ((isOversizedHistoryErrorData(errorData) || isCompactionModelUnavailable(errorData) || piRequestTooLarge)
          && deps.hasExternalRecoveryOwner?.(sessionId)) return false;
        // Terminal subscribers may release a headless/IM marker immediately.
        // Keep learning, but never take over that turn's replay after an await.
        const externalOwnerAtFailure = (isUnsupportedRequestOptionErrorData(errorData) || isContextOverflowErrorData(errorData))
          && (deps.hasExternalRecoveryOwner?.(sessionId) ?? false);
        const claim = inFlight.get(sessionId) ?? new AbortController();
        inFlight.set(sessionId, claim);
        const claimed = claimTurns.get(claim);
        if (turnIdentity && !claimed) claimTurns.set(claim, turnIdentity);
        const skippedInput = !claim.signal.aborted && claimed?.inputClientId && claimed.instanceId &&
          claimed.generation !== undefined && claimed.inputClientId === turnIdentity?.inputClientId &&
          claimed.instanceId === turnIdentity.instanceId && claimed.generation === turnIdentity.generation &&
          isPromptLengthRejection(errorData)
          ? { inputClientId: claimed.inputClientId, instanceId: claimed.instanceId, generation: claimed.generation }
          : undefined;
        const inputSignal = deps.getRecoveryAbortSignal?.(sessionId, skippedInput);
        // Surface a Pi body-limit error before the queued send checks persisted state.
        if (inputSignal?.aborted && piRequestTooLarge) return false;
        signal = inputSignal ? AbortSignal.any([claim.signal, inputSignal]) : claim.signal;
        const recover = async (): Promise<boolean> => {
          try {
            return await runRecover(sessionId, errorData, signal, turnIdentity, externalOwnerAtFailure);
          } catch (error) {
            if (!piRequestTooLarge || !queuedInputCancellations.has(claim) || inputSignal?.aborted) throw error;
            // Schedule the 413 write before releasing the lock to the queued send.
            surfaceQueuedFailure?.();
            return false;
          }
        };
        return await (deps.withSessionLock ? deps.withSessionLock(sessionId, recover) : recover());
      } catch (error) {
        if (signal?.aborted) return true;
        deps.log.warn('context overflow rollover failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      } finally {
        inFlight.delete(sessionId);
      }
    },

    async prepareUnhealthySession(sessionId: string, outboundUserClientId?: string): Promise<boolean> {
      if (inFlight.has(sessionId)) return false;
      const controller = new AbortController();
      inFlight.set(sessionId, controller);
      try {
        return await deps.withCloseSuppressed(
          sessionId, () => runPrepare(sessionId, controller.signal, outboundUserClientId),
        );
      } catch (error) {
        deps.log.warn('unhealthy native session prepare failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        // A failed pre-send rebuild must not fall through to the caller's
        // stale resume/fork/thread options. Let the send boundary fail closed.
        throw error;
      } finally {
        inFlight.delete(sessionId);
      }
    },

    async prepareModelWindowSwitch(sessionId, target) {
      if (inFlight.has(sessionId)) return 'in-flight';
      inFlight.set(sessionId, undefined);
      try {
        return await deps.withCloseSuppressed(sessionId, () =>
          runPrepareModelWindowSwitch(sessionId, target),
        );
      } catch (error) {
        deps.log.warn('model window switch preparation failed', {
          sessionId,
          targetContextWindow: target.contextWindow,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        inFlight.delete(sessionId);
      }
    },
  };
}
