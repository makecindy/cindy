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
  modelSwitchPreservesContextWindow,
  shouldHandoffAfterContextAssessment,
} from '../../shared/modelSwitchAssessment.js';
import {
  SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE,
  SharedMemoryScrubBlockedError,
} from '../im/shared/channelSessionLanes.js';
export { SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE, SharedMemoryScrubBlockedError };
import { decideCindyCompression } from './cindyContextCompression.js';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';
import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import {
  buildHandoff,
  buildUserReplayHandoff,
  type UserReplayHandoff,
  type UserReplayTarget,
  type HandoffCoverage,
  type BuildHandoffOptions,
  extractPlainText,
  prependNoteToWireUserMessage,
  type HandoffSourceMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import { buildVoiceDictationInputNote, readMessageSourceDevice } from '@cindy/maker-shared/message-source';
import { USER_CONTENT_OBJECT_KEYS } from '../../shared/messageContentShape.js';
import { buildClientEnvironmentNote } from './mobileClientPromptNote.js';
import { buildWireMessageSourceNote } from './messageSourceNote.js';
import { isAcpInlineMediaLimit, isClaudeInvalidImageError, isPiPromptRpcTimeoutError } from '../../shared/inputError.js';
import {
  CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON, codexCompactProxyLimit, codexLocalRequestBodyLimit,
  isInputItemLimitRejection, isRequestBodyTooLargeErrorMessage, isRequestBodyTooLargeRejection,
} from '@cindy/maker-shared/context-overflow-error';
import { isEmptyModelChangeMarker } from './recoveryCoordinator.js';
import { isAcpUnreadableMediaError, type InterruptedTurnErrorSignals } from './interruptedTurnAutoResume.js';
import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';
import { hasLocalAgentVisibleRuntime } from '../local-agent/visibleSessions.js';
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
  historyOnly?: true;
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
  if (reason != null && reason !== CONTEXT_OVERFLOW_REASON) return false;
  const diagnostics = [message, sdkError].filter((value): value is string => typeof value === 'string');
  return !diagnostics.some(isRemoteCompactEncryptedContentError) &&
    (reason === CONTEXT_OVERFLOW_REASON || diagnostics.some(isContextOverflowErrorMessage));
}

function isCodexCompactProxyRejection(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const { message, sdkError, reason, errorStatus, codexErrorInfo } = data as Record<string, unknown>;
  if (reason != null || (errorStatus != null && errorStatus !== 413)
    || (codexErrorInfo != null && codexErrorInfo !== 'other' && codexErrorInfo !== 'httpConnectionFailed')) return false;
  return [message, sdkError].some(value => typeof value === 'string' && codexCompactProxyLimit(value));
}

export function isOversizedHistoryErrorData(data: unknown): boolean {
  return (data as { reason?: unknown } | null)?.reason === CODEX_HISTORY_OVERSIZED_REASON
    || isCodexCompactProxyRejection(data);
}

function decodePersistedTextEnvelope(content: string): unknown {
  if (!content.trimStart().startsWith('{')) return content;
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (typeof record.text !== 'string' || !keys.every(key => USER_CONTENT_OBJECT_KEYS.has(key))) return content;
    if (keys.length === 1 && record.text === '') return content;
    return record;
  } catch {
    return content;
  }
}

export function isPlainShortText(text: string): boolean {
  return text.trim().length > 0 && Buffer.byteLength(text, 'utf8') <= 4096;
}

export function isShortTextFollowup(content: unknown): boolean {
  if (typeof content === 'string') content = decodePersistedTextEnvelope(content);
  if (typeof content === 'string') return isPlainShortText(content);
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
  const { text, images, files, slashCommandRanges, pastedTextRanges, ...rest } = content as Record<string, unknown>;
  return typeof text === 'string' && !Object.keys(rest).length
    && [images, files, slashCommandRanges].every(value => value === undefined || (Array.isArray(value) && value.length === 0))
    && (pastedTextRanges === undefined || Array.isArray(pastedTextRanges))
    && isPlainShortText(text);
}

function readCodexLocalRequestBodyFailure(
  source: OverflowSourceMessage[], freshInputClientId: string, pendingShortText = false,
): OverflowSourceMessage | undefined {
  const fresh = source.at(-1);
  const hasFreshRow = fresh?.clientId === freshInputClientId;
  if (hasFreshRow) {
    if (fresh.role !== 'user' || fresh.historyOnly || isSyntheticUser(fresh) || !isShortTextFollowup(fresh.content)) return;
  } else if (!pendingShortText || source.some(message => message.clientId === freshInputClientId)) return;
  const preceding = hasFreshRow ? source.slice(0, -1) : source;
  const failure = preceding.at(-1);
  if (failure?.role !== 'error' || failure.historyOnly) return;
  const data = errorContentToData(failure.content) as {
    reason?: unknown; message?: unknown; diagnosticOnly?: unknown; errorStatus?: unknown; codexBodyLimitInputClientId?: unknown;
  } | null;
  if (data?.reason !== CODEX_LOCAL_REQUEST_BODY_LIMIT_REASON || data.diagnosticOnly
    || (data.errorStatus != null && data.errorStatus !== 413)
    || !isTerminalTurnErrorEvent({ type: 'error', data })
    || typeof data.message !== 'string' || !codexLocalRequestBodyLimit(data.message)) return;
  const failedInputIndex = preceding.findLastIndex(message =>
    message.role === 'user' && !message.historyOnly && !isSyntheticUser(message));
  if (failedInputIndex < 0 || data.codexBodyLimitInputClientId !== preceding[failedInputIndex].clientId
    || preceding.slice(failedInputIndex + 1).some(message => message.role !== 'error' && !isEmptyModelChangeMarker(message))) return;
  return failure;
}

function isCompanionCompactFailure(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const record = data as { message?: unknown; sdkError?: unknown };
  return [record.message, record.sdkError].some(value =>
    typeof value === 'string'
    && /error during compaction|pi compact failed|error running remote compact task/i.test(value)
    && isDeterministicHostCompactFailure(value.replace(/error running remote compact task/ig, 'Error during compaction')));
}

export function isUnsupportedRequestOptionErrorData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rec = data as { reason?: unknown; message?: unknown; sdkError?: unknown };
  if (rec.reason === UNSUPPORTED_REQUEST_OPTION_REASON) return true;
  return [rec.message, rec.sdkError].some(
    (value) => typeof value === 'string' && isUnsupportedRequestOptionErrorMessage(value),
  );
}

export function holdsContextRecoveryBroadcast(
  session: Pick<Session, 'remoteHostId'>,
  event: AgentEvent,
): boolean {
  return (
    !session.remoteHostId &&
    event.type === 'error' &&
    isTerminalTurnErrorEvent(event) &&
    (isContextOverflowErrorData(event.data) ||
      isOversizedHistoryErrorData(event.data) ||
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

export function readPiRequestBodyRejectionError(
  messages: OverflowSourceMessage[], freshInputClientId?: string, providerId?: string | null,
  companion = false,
): { sdkError: string; createdAt?: number; rowid?: number } | null {
  const latest = freshInputClientId
    ? messages.findLast(message => message.role !== 'user' || message.clientId !== freshInputClientId)
    : messages.at(-1);
  if (latest?.role !== 'error') return null;
  const error = errorContentToData(latest.content) as {
    message?: unknown; sdkError?: unknown; diagnosticOnly?: unknown;
  } | null;
  if (!error || error.diagnosticOnly) return null;
  const provider = providerId === 'xd' ? 'cindy' : providerId ?? undefined;
  const sdkError = typeof error.sdkError === 'string' && (
    isInputItemLimitRejection(error.sdkError, provider) || isRequestBodyTooLargeRejection(error.sdkError)
  ) ? error.sdkError : companion
    ? [error.sdkError, error.message].find((value): value is string =>
      typeof value === 'string' && isRequestBodyTooLargeErrorMessage(value))
    : undefined;
  if (!sdkError) return null;
  return {
    sdkError,
    createdAt: latest.createdAt,
    ...(latest.rowid !== undefined ? { rowid: latest.rowid } : {}),
  };
}

export type AcpMediaRecovery = 'continue' | 'follow-up' | { retryUserClientId: string };

export interface PrepareUnhealthySessionGuard {
  readonly signal?: AbortSignal;
  readonly beforeMutation?: () => void | Promise<void>;
  readonly beforeCommit?: () => void;
  readonly codexPlainTextFollowup?: true;
}

function acpMediaFailureId(
  messages: OverflowSourceMessage[],
  recovery: AcpMediaRecovery,
  row: { sdkSessionId?: string | null; providerId?: string | null },
): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'error' || last.historyOnly) return;
  const data = errorContentToData(last.content) as (InterruptedTurnErrorSignals & { diagnosticOnly?: unknown }) | null;
  if (!data || data.diagnosticOnly || data.usageLimit || !isTerminalTurnErrorEvent({ type: 'error', data })) return;
  if (recovery === 'continue' && isAcpInlineMediaLimit(data.message, data.reason)) return last.clientId;
  if (!isAcpUnreadableMediaError(data) || (data.providerId && data.providerId !== row.providerId) ||
    (last.agentMeta?.sdkSessionId && last.agentMeta.sdkSessionId !== row.sdkSessionId)) return;
  if (typeof recovery === 'object') {
    const user = messages.findLast(message => message.role === 'user' && !isSyntheticUser(message));
    if (user?.clientId !== recovery.retryUserClientId) return;
  }
  return last.clientId;
}

export function shouldRebuildPiNativeSession(data: unknown): boolean {
  return isContextOverflowErrorData(data, 'pi') || isPiPromptRpcTimeoutError(data) || isPiRequestBodyRecoveryExhausted(data);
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

export function shouldRebuildForContextPressure(
  tokens: number,
  window: number,
  _autoCompactThresholdPct?: number,
): boolean {
  if (!Number.isFinite(tokens) || tokens <= 0) return false;
  if (!Number.isFinite(window) || window <= 0) return false;
  return tokens >= window;
}

export function isSyntheticUser(message: OverflowSourceMessage): boolean {
  if (message.role !== 'user') return false;
  return message.historyOnly === true || message.agentMeta?.engineReported === true || extractPlainText(message.content).startsWith(SYNTHETIC_TRIGGER_PREFIX);
}

function hasTurnSideEffects(messagesAfterUser: OverflowSourceMessage[]): boolean {
  return messagesAfterUser.some((message) => message.role !== 'error' && message.role !== 'agent_switch' && !isEmptyModelChangeMarker(message));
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
  const origin = sourceUser.agentMeta?.origin;
  const keepOrcaDispatch = origin && typeof origin === 'object' && 'kind' in origin && origin.kind === 'orca';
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
      : messages.slice(0, keepOrcaDispatch ? lastUserIndex + 1 : lastUserIndex),
  };
}

function sharedTaskReplayAuthor(
  plan: Extract<OverflowRolloverPlan, { action: 'rebuild' }>,
): AgentInputQueuedMessage['sharedTaskAuthor'] | undefined {
  const author = plan.sourceUserAgentMeta?.sharedTaskAuthor;
  return author && typeof author === 'object' && !Array.isArray(author)
    ? author as AgentInputQueuedMessage['sharedTaskAuthor']
    : undefined;
}

function replayDeviceNote(agentMeta: Record<string, unknown> | null | undefined) {
  const device = readMessageSourceDevice(agentMeta);
  return device ? buildClientEnvironmentNote({ device }) : null;
}

export function withReplaySourceNotes(
  wire: OverflowReplayWireMessage,
  agentMeta: Record<string, unknown> | null | undefined,
  sendToSession?: AgentSendToSessionHint,
  clientNote = replayDeviceNote(agentMeta),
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
  const voiceDictationNote = buildVoiceDictationInputNote(agentMeta.voiceDictation);
  if (!sourceNote && !clientNote && !voiceDictationNote) return wire;
  let next = wire as HandoffWireMessage;
  if (sourceNote) next = prependNoteToWireUserMessage(next, sourceNote);
  if (voiceDictationNote) next = prependNoteToWireUserMessage(next, voiceDictationNote);
  if (clientNote) next = prependNoteToWireUserMessage(next, clientNote);
  return typeof next === 'string' ? { type: 'user', content: next } : (next as OverflowReplayWireMessage);
}

function replayWireWithSourceNotes(
  sourceWire: OverflowReplayWireMessage,
  plan: Extract<OverflowRolloverPlan, { action: 'rebuild' }>,
  sendToSession?: AgentSendToSessionHint,
) {
  const deviceNote = replayDeviceNote(plan.sourceUserAgentMeta);
  const withNotes = withReplaySourceNotes(sourceWire, plan.sourceUserAgentMeta, sendToSession, deviceNote);
  return { wire: withNotes === sourceWire ? plan.sourceUserAgentFacingWireContent : withNotes, deviceNote };
}

function isExternalDispatchOwner(agentMeta: Record<string, unknown> | null | undefined): boolean {
  if (!agentMeta) return false;
  if (agentMeta.hookSource || agentMeta.imSource) return true;
  const origin = agentMeta.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return false;
  const kind = (origin as { kind?: unknown }).kind;
  return typeof kind === 'string' && kind.length > 0;
}

function normalizeOverflowDbAgentKind(value: string): 'cc' | 'codex' | 'pi' | 'acp' {
  if (value === 'codex' || value === 'pi' || value === 'acp') return value;
  return 'cc';
}

export function engineLabelForOverflow(agentKind: string): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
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

export function findLatestRebuildableError(
  messages: OverflowSourceMessage[],
  allowPiPromptTimeout = true,
  allowCompanionCompactFailure = false,
  allowClaudeInvalidImage = false,
): unknown | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'error') {
      const data = errorContentToData(message.content);
      if ((data as { diagnosticOnly?: boolean } | null)?.diagnosticOnly) return null;
      if (isContextOverflowErrorData(data)) return data;
      if (allowPiPromptTimeout && isPiPromptRpcTimeoutError(data)) return data;
      if (allowPiPromptTimeout && isPiRequestBodyRecoveryExhausted(data)) return data;
      if (isOversizedHistoryErrorData(data)) return data;
      if (allowCompanionCompactFailure && isCompanionCompactFailure(data)) return data;
      if (allowClaudeInvalidImage && isClaudeInvalidImageError(data)) return data;
      return null;
    }
    if (message.role === 'assistant' && extractPlainText(message.content).trim().length > 0) {
      return null;
    }
  }
  return null;
}

export interface ContextOverflowRolloverDeps {
  sendToSessionHint?(sessionId: string): AgentSendToSessionHint | undefined | Promise<AgentSendToSessionHint | undefined>;
  getSessionRow(sessionId: string): Promise<{
    status: string;
    source?: string | null;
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
  needsNativeSessionHandoff?(sessionId: string, row: NonNullable<Awaited<ReturnType<ContextOverflowRolloverDeps['getSessionRow']>>>): Promise<boolean>;
  needsSharedAccountIndexRebuild?(sessionId: string, row: NonNullable<Awaited<ReturnType<ContextOverflowRolloverDeps['getSessionRow']>>>): boolean | Promise<boolean>;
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
  listReplayMessages?(sessionId: string): Promise<OverflowSourceMessage[] | { messages: OverflowSourceMessage[]; complete: boolean; overflowCursor?: { createdAt: number; rowid: number } }>;
  listCompanionSessionIds?(sessionId: string): Promise<{ sessionIds: string[]; chatsTruncated: boolean }>;
  findLatestUser?(sessionId: string): Promise<OverflowSourceMessage | null>;
  findLatestRebuildMeta(
    sessionId: string,
  ): Promise<{ reason?: string; sourceUserClientId?: string | null; createdAt?: number; rowid?: number } | null>;
  getLiveSession(sessionId: string): {
    readonly instanceId?: string;
    getTurnGeneration?(): number;
    isTurnRunning(): boolean;
    listBackgroundTasks?(): ReadonlyArray<unknown>;
    getUsageSnapshot?(): { contextTokens: number; contextWindow: number; needsRollover?: boolean };
  } | null | undefined;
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
      accountReplay?: UserReplayHandoff;
      sourceUserClientId: string | null;
      sourceAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
      sourceModel?: string | null;
      sourceProviderId?: string | null;
      expectedClearedAt?: number | null;
      expectedSdkSessionId?: string;
      replacementRoute?: NativeSessionRecoveryTarget & { expectedSdkSessionId: string };
    },
    signal?: AbortSignal,
    assertBeforeCommit?: () => void,
  ): Promise<void>;
  clearNativeSession?(
    sessionId: string,
    expectedClearedAt: number | null,
    expectedSdkSessionId: string,
    signal?: AbortSignal,
    assertBeforeCommit?: () => void,
  ): Promise<void>;
  setPendingHandoff(sessionId: string, handoff: string, expectedGeneration?: number, replay?: UserReplayHandoff): void;
  readPendingHandoffGeneration?(sessionId: string): number;
  hasPendingUnconsumedHandoff?(sessionId: string): Promise<boolean> | boolean;
  replayUserMessage(
    sessionId: string,
    content: unknown,
    agentFacingWireContent?: unknown,
    recovery?: {
      signal?: AbortSignal;
      continueFromHistory?: false;
      sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
    } | {
      signal?: AbortSignal;
      continueFromHistory: true;
      piCacheCompatibility?: PiCacheCompatibility;
      sourceUserContent: unknown;
      sourceUserClientId: string;
      sourceCapabilitySelectionText: string;
      sharedTaskAuthor?: AgentInputQueuedMessage['sharedTaskAuthor'];
    },
  ): Promise<{ accepted: boolean }>;
  getRecoveryAbortSignal?(sessionId: string, skippedInput?: ClaimedOversizedInput): AbortSignal;
  readPiNativeCompatOverride?(
    providerId: string,
    modelId: string,
    routeKey?: string,
  ): Record<string, unknown> | undefined;
  recordPiNativeCompatOverride?(
    providerId: string,
    modelId: string,
    compat: Record<string, unknown>,
    routeKey?: string,
  ): Promise<boolean> | boolean;
  hasExternalRecoveryOwner?(sessionId: string): boolean;
  onRebuilt?(sessionId: string, source?: 'account-selection' | { replayedDeviceNote: string }): void;
  withSessionLock?<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  withCloseSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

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
  verifiedCurrentWindow?: number | null;
  verifiedHandoffWindow?: number | null;
  nextInputChars?: number;
  recheckTargetPressure?: boolean;
  rebuildFreshSwitchHandoff?: boolean;
  confirmedTargetPressure?: boolean;
  allowPersistedColdPiHandoff?: boolean;
  forceRebuildWhenUsageUnknown?: boolean;
  onConfirmationRequired?: (contextTokens: number) => void;
  assertCanCommit?: () => void;
  beforeClose?: () => void;
  replacementRoute?: NativeSessionRecoveryTarget;
  signal?: AbortSignal;
}

export function createContextOverflowRollover(deps: ContextOverflowRolloverDeps): {
  claim(sessionId: string, turnIdentity?: RecoveryTurnIdentity, recoverable?: boolean): OverflowClaimResult;
  cancelRecovery(sessionId: string): void;
  tryRecover(
    sessionId: string,
    errorData: unknown,
    turnIdentity?: RecoveryTurnIdentity,
  ): Promise<boolean>;
  prepareUnhealthySession(
    sessionId: string,
    freshInputClientId?: string,
    userInitiatedRecovery?: boolean,
    afterCommitBeforeOnRebuilt?: () => Promise<void>,
    acpMediaRecovery?: AcpMediaRecovery,
    guard?: (() => void) | PrepareUnhealthySessionGuard,
  ): Promise<boolean>;
  prepareNativeSessionRecovery(
    sessionId: string,
    target: NativeSessionRecoveryTarget | 'retain-route' | null,
    assertCanCommit: () => void,
    signal?: AbortSignal,
    retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void;
      missingAcp?: { sdkSessionId: string; providerId: string } }
      | { accountSelection: true; replay?: UserReplayTarget },
  ): Promise<void>;
  prepareModelWindowSwitch(
    sessionId: string,
    target: ModelWindowSwitchTarget,
  ): Promise<ModelWindowSwitchPreparationResult>;
  isLocalCodexBodyLimitRecoveryEligible(sessionId: string): boolean;
} {
  const inFlight = new Map<string, AbortController | undefined>();
  const claimTurns = new WeakMap<AbortController, RecoveryTurnIdentity>();
  const continuedInputs = new Map<string, string>();
  const healedCompatTurns = new Map<string, { instanceId?: string; generation?: number }>();
  const rebuiltWithLearnedCompat = new Set<string>();
  const localCodexBodyLimitEligibility = new Map<string, boolean>();
  const noteLocalCodexBodyLimitEligibility = (
    sessionId: string,
    row: Awaited<ReturnType<ContextOverflowRolloverDeps['getSessionRow']>>,
  ) => {
    const eligible = !!row && row.status !== 'deleted' && !row.remoteHostId
      && row.agentKind === 'codex' && !row.agentDeviceId
      && canContinueContextRecovery(row) && !deps.hasExternalRecoveryOwner?.(sessionId)
      && !hasLocalAgentVisibleRuntime(sessionId);
    if (localCodexBodyLimitEligibility.size >= 1024 && !localCodexBodyLimitEligibility.has(sessionId)) {
      const oldest = localCodexBodyLimitEligibility.keys().next().value;
      if (oldest !== undefined) localCodexBodyLimitEligibility.delete(oldest);
    }
    localCodexBodyLimitEligibility.set(sessionId, eligible);
    return eligible;
  };

  function onReplayAccepted(sessionId: string, deviceNote?: string | null) {
    if (deviceNote) deps.onRebuilt?.(sessionId, { replayedDeviceNote: deviceNote });
    else deps.onRebuilt?.(sessionId);
  }

  const readReplay = async (sessionId: string, fallback?: OverflowSourceMessage[]) => {
    const replay = deps.listReplayMessages
      ? await deps.listReplayMessages(sessionId)
      : { messages: fallback ?? await deps.listMessages(sessionId), complete: false, overflowCursor: undefined };
    return Array.isArray(replay)
      ? { messages: replay, complete: true, overflowCursor: undefined }
      : replay;
  };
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
    if (signal?.aborted) return true;
    const oversized = isOversizedHistoryErrorData(errorData);
    const checkExternalOwner = oversized || isCompactionModelUnavailable(errorData);
    const unsupportedOption = isUnsupportedRequestOptionErrorData(errorData);
    if (!isContextOverflowErrorData(errorData) && !oversized && !unsupportedOption) return false;
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
    signal?.throwIfAborted();
    if (!sessionRow || sessionRow.status === 'deleted') return false;
    if (sessionRow.remoteHostId) return false;
    if (unsupportedOption && (sessionRow.source !== 'desktop' || sessionRow.agentKind !== 'pi')) return false;
    if (checkExternalOwner && sessionRow.agentKind !== 'codex') return false;
    if (oversized && !canContinueContextRecovery(sessionRow)) return false;
    if (sessionRow.agentDeviceId && isCodexCompactProxyRejection(errorData)) return false;
    const pluginEngine = sessionRow.agentKind === 'acp';
    if (pluginEngine && !deps.getRuntimeSession) return false;
    if (pluginEngine && (externalOwnerAtFailure || deps.hasExternalRecoveryOwner?.(sessionId))) return false;

    return deps.withCloseSuppressed(sessionId, async () => {
      const live = deps.getLiveSession(sessionId);
      const runtime = pluginEngine ? deps.getRuntimeSession?.(sessionId) : live;
      const sendToSession = await deps.sendToSessionHint?.(sessionId);
      if (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0) {
        deps.log.warn('context overflow rollover skipped: turn still running', { sessionId });
        return false;
      }
      const tokens: 'violated' | 'unknown' = isContextOverflowErrorData(errorData)
        ? 'violated'
        : 'unknown';
      if (unsupportedOption) {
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
        if (!compat || !providerId || !modelId || !deps.recordPiNativeCompatOverride) {
          return false;
        }
        const source = await deps.listMessages(sessionId);
        signal?.throwIfAborted();
        const plan = planContextOverflowRollover(source, continuedInputs.get(sessionId));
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
        if (receipt.applied || (learnedBefore && rebuiltWithLearnedCompat.has(rebuiltKey))) {
          return false;
        }
        const externalOwner =
          externalOwnerAtFailure || (plan.action !== 'stop' &&
            (plan.skipGenericReplay || (deps.hasExternalRecoveryOwner?.(sessionId) ?? false)));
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
        if (live) await deps.closeSession(sessionId);
        signal?.throwIfAborted();
        if (plan.action === 'stop' || externalOwner
          || (errorData as { piCacheRecoverySafe?: boolean }).piCacheRecoverySafe !== true) {
          return false;
        }
        continuedInputs.set(sessionId, plan.sourceUserClientId);
        rebuiltWithLearnedCompat.add(rebuiltKey);
        signal?.throwIfAborted();
        const sourceWire = persistedUserContentToWireMessage(
          plan.sourceUserAgentFacingWireContent ?? plan.sourceUserContent,
        );
        const sourceText = typeof sourceWire === 'string' ? sourceWire : sourceWire.content;
        const input = replayWireWithSourceNotes(sourceWire, plan, sendToSession);
        const guestAuthor = sharedTaskReplayAuthor(plan);
        const replay = await deps.replayUserMessage(
          sessionId,
          plan.sourceUserContent,
          input.wire,
          {
            signal,
            continueFromHistory: true,
            piCacheCompatibility: receipt,
            sourceUserContent: plan.sourceUserContent,
            sourceUserClientId: plan.sourceUserClientId,
            sourceCapabilitySelectionText:
              typeof sourceText === 'string' ? sourceText : extractPlainText(sourceText),
            ...(guestAuthor ? { sharedTaskAuthor: guestAuthor } : {}),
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
        onReplayAccepted(sessionId, input.deviceNote);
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
        bytes: oversized ? 'violated' : 'unknown',
        tokens,
      });
      if (action !== 'rebuild') return false;
      const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
      const [page, rebuildMeta] = await Promise.all([
        readReplay(sessionId),
        deps.findLatestRebuildMeta(sessionId),
      ]);
      signal?.throwIfAborted();
      const alreadyRolled =
        rebuildMeta?.reason === 'context-overflow' ? rebuildMeta.sourceUserClientId : null;
      const source = page.messages;
      let recoverySource = source;
      if (oversized) {
        const sourceUser = await deps.findLatestUser?.(sessionId);
        signal?.throwIfAborted();
        if (sourceUser && !isSyntheticUser(sourceUser) && !source.some(message => message.clientId === sourceUser.clientId)) {
          const boundary = page.overflowCursor;
          if (boundary && (sourceUser.createdAt < boundary.createdAt || (sourceUser.createdAt === boundary.createdAt
            && (sourceUser.rowid === undefined || sourceUser.rowid <= boundary.rowid)))) {
            const priorTurn = source.some(row => row.historyOnly && (row.createdAt < sourceUser.createdAt
              || (row.createdAt === sourceUser.createdAt && (row.rowid ?? 0) < (sourceUser.rowid ?? 0))));
            if (!priorTurn || sourceUser.agentMeta != null) return false;
          }
          recoverySource = [...source, sourceUser]
            .sort((a, b) => a.createdAt - b.createdAt || (a.rowid ?? 0) - (b.rowid ?? 0));
        }
      }
      const plan = planContextOverflowRollover(recoverySource, alreadyRolled, oversized);
      if (plan.action === 'stop') {
        deps.log.info('context overflow rollover stopped', {
          sessionId,
          reason: plan.reason,
        });
        return false;
      }

      if (!oversized && page.overflowCursor) {
        const receipt = source.find(message => message.clientId === plan.sourceUserClientId);
        const boundary = page.overflowCursor;
        if (!receipt || receipt.createdAt < boundary.createdAt || (receipt.createdAt === boundary.createdAt
          && (receipt.rowid === undefined || receipt.rowid <= boundary.rowid))) return false;
      }
      if (checkExternalOwner) {
        if (plan.skipGenericReplay || deps.hasExternalRecoveryOwner?.(sessionId)) return false;
        if (continuedInputs.get(sessionId) === plan.sourceUserClientId) return false;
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
      const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(sessionRow.agentKind));
      const { handoff, handoffCoverage } = buildHandoff(plan.handoffMessages, {
        sqlTruncated: !page.complete,
        fromLabel: label,
        toLabel: label,
        fromAgentKind: engineKind,
        toAgentKind: engineKind,
        sessionId,
        targetContextWindow: await rebuildWindow(sessionId, sessionRow, undefined, live?.getUsageSnapshot?.().contextWindow),
        nextInputChars: oversized ? CODEX_HISTORY_CONTINUE_MESSAGE.length : extractPlainText(sourceText).length,
        allowLocalWriteReceipts: sessionRow.source === 'desktop' && !sessionRow.agentDeviceId
          && !plan.skipGenericReplay && !sharedTaskReplayAuthor(plan) && !readMessageSourceDevice(plan.sourceUserAgentMeta),
        reason: oversized ? 'native-session-recovery' : 'context-overflow',
        companion: isBotChatContext(sessionRow),
        ...(await companionRecall(sessionId, isBotChatContext(sessionRow))),
      });
      signal?.throwIfAborted();
      await deps.commitRebuild(sessionId, handoff, {
        reason: 'context-overflow',
        handoffCoverage,
        sourceUserClientId: plan.sourceUserClientId,
        sourceAgentKind: normalizeOverflowDbAgentKind(sessionRow.agentKind),
        sourceModel: sessionRow.model ?? null,
        sourceProviderId: sessionRow.providerId ?? null,
        expectedClearedAt: sessionRow.clearedAt,
      }, signal);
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
      const input = oversized ? undefined : replayWireWithSourceNotes(sourceWire, plan, sendToSession);
      const guestAuthor = sharedTaskReplayAuthor(plan);
      const replay = await deps.replayUserMessage(
        sessionId,
        oversized ? CODEX_HISTORY_CONTINUE_MESSAGE : plan.sourceUserContent,
        input?.wire,
        oversized ? {
          signal,
          continueFromHistory: true,
          sourceUserContent: plan.sourceUserContent,
          sourceUserClientId: plan.sourceUserClientId,
          sourceCapabilitySelectionText: typeof sourceText === 'string' ? sourceText : extractPlainText(sourceText),
          ...(guestAuthor ? { sharedTaskAuthor: guestAuthor } : {}),
        } : { signal, ...(guestAuthor ? { sharedTaskAuthor: guestAuthor } : {}) },
      );
      signal?.throwIfAborted();
      if (!replay.accepted) {
        deps.log.warn('context overflow rollover replay was not accepted', {
          sessionId,
          sourceUserClientId: plan.sourceUserClientId,
        });
        return false;
      }
      onReplayAccepted(sessionId, input?.deviceNote);
      deps.log.info(oversized ? 'codex oversized history rebuilt and continued' : 'context overflow rollover replayed user message', {
        sessionId,
        sourceUserClientId: plan.sourceUserClientId,
      });
      return true;
    });
  };

  const runPrepareModelWindowSwitch = async (
    sessionId: string,
    target: ModelWindowSwitchTarget,
  ): Promise<ModelWindowSwitchPreparationResult> => {
    target.signal?.throwIfAborted();
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
    if (!sessionRow || sessionRow.status === 'deleted' ||
        (!sessionRow.sdkSessionId && (!target.rebuildFreshSwitchHandoff || target.replacementRoute))) {
      return 'not-needed';
    }
    const forceMissingSourceRebuild =
      target.forceRebuildWhenUsageUnknown === true &&
      target.confirmedTargetPressure === true &&
      !sessionRow.remoteHostId;
    if (sessionRow.agentKind === 'codex' && !forceMissingSourceRebuild && !target.rebuildFreshSwitchHandoff) return 'not-needed';
    const persistedContextTokens =
      typeof sessionRow.contextTokens === 'number' &&
      Number.isFinite(sessionRow.contextTokens) &&
      sessionRow.contextTokens >= 0
        ? sessionRow.contextTokens
        : 0;
    let live = deps.getLiveSession(sessionId);
    let rehydratedColdPi = false;
    const allowPersistedColdPiHandoff =
      target.allowPersistedColdPiHandoff === true &&
      sessionRow.agentKind === 'pi' &&
      !sessionRow.remoteHostId;
    if (sessionRow.agentKind === 'pi' && !live && !allowPersistedColdPiHandoff && !target.rebuildFreshSwitchHandoff) {
      if (sessionRow.remoteHostId) {
        if (persistedContextTokens === 0 &&
            !modelSwitchPreservesContextWindow(sessionRow.contextWindow, target.contextWindow)) {
          return 'unknown-context';
        }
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
    const contextTokens =
      liveContextTokens !== null && (liveContextTokens > 0 || persistedContextTokens === 0)
        ? liveContextTokens
        : persistedContextTokens;
    if (target.rebuildFreshSwitchHandoff && contextTokens !== 0) return 'unknown-context';
    const reportedCurrentWindow =
      liveUsage && Number.isFinite(liveUsage.contextWindow) && liveUsage.contextWindow > 0
        ? liveUsage.contextWindow
        : (sessionRow.contextWindow ?? 0);
    const verifiedCurrentWindow =
      typeof target.verifiedCurrentWindow === 'number' && target.verifiedCurrentWindow > 0
        ? target.verifiedCurrentWindow
        : sessionRow.agentDeviceId
          ? null
          : lookupVerifiedContextWindow(
              deps.resolveVerifiedWindow,
              sessionRow.model,
              sessionRow.providerId,
              sessionRow.agentKind,
            );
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
    const forceUnknownUsageRebuild =
      forceMissingSourceRebuild &&
      contextTokens === 0 &&
      !modelSwitchPreservesContextWindow(currentContextWindow, target.contextWindow);
    if (
      !target.rebuildFreshSwitchHandoff &&
      contextTokens === 0 &&
      !forceUnknownUsageRebuild &&
      !modelSwitchPreservesContextWindow(currentContextWindow, target.contextWindow)
    ) {
      return 'unknown-context';
    }
    const targetPressureRequiresRebuild =
      forceUnknownUsageRebuild ||
      (target.recheckTargetPressure === true &&
        shouldHandoffAfterContextAssessment(
          assessModelSwitchContext({
            contextTokens,
            targetContextWindow: target.contextWindow,
            autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
          }),
        ));
    if (!target.rebuildFreshSwitchHandoff && currentContextWindow <= 0 && !targetPressureRequiresRebuild) return 'not-needed';
    if (
      !target.rebuildFreshSwitchHandoff && !targetPressureRequiresRebuild &&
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

    const page = await readReplay(sessionId);
    const source = page.messages.filter(
      (message) => message.role !== 'error',
    );
    const latestUser =
      [...source].reverse().find((message) => message.role === 'user' && !isSyntheticUser(message)) ??
      (page.complete || !page.overflowCursor ? await deps.findLatestUser?.(sessionId) : null) ??
      null;
    const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
    target.assertCanCommit?.();
    target.signal?.throwIfAborted();
    target.beforeClose?.();
    if (live) await deps.closeSession(sessionId);
    target.assertCanCommit?.();
    const label = engineLabelForOverflow(sessionRow.agentKind);
    const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(sessionRow.agentKind));
    const { handoff, handoffCoverage } = buildHandoff(source, {
      sqlTruncated: !page.complete,
      fromLabel: label,
      toLabel: label,
      fromAgentKind: engineKind,
      toAgentKind: engineKind,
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
      ...(target.rebuildFreshSwitchHandoff && sessionRow.sdkSessionId ? { expectedSdkSessionId: sessionRow.sdkSessionId } : {}),
      ...(target.replacementRoute && sessionRow.sdkSessionId ? {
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
    freshInputClientId?: string,
    userInitiatedRecovery = false,
    afterCommitBeforeOnRebuilt?: () => Promise<void>,
    acpMediaRecovery?: AcpMediaRecovery,
    guard?: PrepareUnhealthySessionGuard,
  ): Promise<boolean> => {
    const assertBeforeCommit = guard?.beforeCommit || guard?.signal
      ? () => {
          guard?.beforeCommit?.();
          guard?.signal?.throwIfAborted();
        }
      : undefined;
    const assertCanMutate = async () => {
      await guard?.beforeMutation?.();
      assertBeforeCommit?.();
      signal.throwIfAborted();
    };
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
    const localCodexBodyLimitEligible = noteLocalCodexBodyLimitEligibility(sessionId, sessionRow);
    if (!sessionRow || sessionRow.status === 'deleted') return false;
    if (sessionRow.remoteHostId) return false;
    const pluginEngine = sessionRow.agentKind === 'acp';
    const sharedMemoryScrub = await deps.needsSharedAccountIndexRebuild?.(sessionId, sessionRow) ?? false;
    if (pluginEngine && !deps.getRuntimeSession) {
      if (sharedMemoryScrub) throw new SharedMemoryScrubBlockedError();
      return false;
    }
    const live = deps.getLiveSession(sessionId);
    const runtime = pluginEngine ? deps.getRuntimeSession?.(sessionId) : live;
    if (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0) {
      if (sharedMemoryScrub) throw new SharedMemoryScrubBlockedError();
      return false;
    }
    if (!sessionRow.sdkSessionId && !runtime) return false;
    const accountHandoff = await deps.needsNativeSessionHandoff?.(sessionId, sessionRow) ?? false;
    const forcedHandoff = accountHandoff || sharedMemoryScrub;
    if (!sessionRow.sdkSessionId && !forcedHandoff) return false;
    const botChat = isBotChatContext(sessionRow);
    const source = await deps.listMessages(sessionId);
    const lastError = findLatestRebuildableError(source, sessionRow.agentKind === 'pi', botChat, sessionRow.agentKind === 'cc');
    let claudeInvalidImage = (!!freshInputClientId || userInitiatedRecovery)
      && sessionRow.agentKind === 'cc' && isClaudeInvalidImageError(lastError);
    let mediaFailureId = acpMediaRecovery && pluginEngine && sessionRow.source === 'desktop' &&
      !sessionRow.agentDeviceId && sessionRow.sdkSessionId && !deps.hasExternalRecoveryOwner?.(sessionId)
      ? acpMediaFailureId(source, acpMediaRecovery, sessionRow) : undefined;
    let compactProxyRejected = sessionRow.agentKind === 'codex' && !sessionRow.agentDeviceId
      && canContinueContextRecovery(sessionRow) && isCodexCompactProxyRejection(lastError)
      && !deps.hasExternalRecoveryOwner?.(sessionId);
    let localBodyFailure = localCodexBodyLimitEligible
      && freshInputClientId && guard?.codexPlainTextFollowup
      ? readCodexLocalRequestBodyFailure(source, freshInputClientId, guard?.codexPlainTextFollowup) : undefined;
    if (claudeInvalidImage || mediaFailureId || compactProxyRejected || localBodyFailure) {
      const rebuilt = await deps.findLatestRebuildMeta(sessionId);
      const error = source.findLast(message => message.role === 'error');
      if (rebuilt?.createdAt !== undefined && error &&
        (error.createdAt < rebuilt.createdAt || (error.createdAt === rebuilt.createdAt &&
          (error.rowid ?? 0) <= (rebuilt.rowid ?? 0)))) {
        compactProxyRejected = false;
        claudeInvalidImage = false;
        mediaFailureId = undefined;
        localBodyFailure = undefined;
      }
      if (localBodyFailure && (rebuilt?.sourceUserClientId === freshInputClientId
        || await deps.hasPendingUnconsumedHandoff?.(sessionId))) localBodyFailure = undefined;
    }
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
    const pressure = sessionRow.agentKind !== 'codex' && shouldRebuildForContextPressure(usedTokens, window);
    const compactFailed = liveUsage?.needsRollover === true;
    const piBodySourceAllowed =
      (sessionRow.source === 'desktop' && !!freshInputClientId) ||
      (botChat && (userInitiatedRecovery || !!freshInputClientId));
    const piBodyRejected = sessionRow.agentKind === 'pi' && piBodySourceAllowed &&
      !sessionRow.agentDeviceId && !deps.hasExternalRecoveryOwner?.(sessionId) &&
      readPiRequestBodyRejectionError(source, freshInputClientId, sessionRow.providerId, botChat) !== null;
    const piByteRecoveryFailed = piBodyRejected ||
      (sessionRow.agentKind === 'pi' && isPiRequestBodyRecoveryExhausted(lastError));
    const tokenViolated =
      isContextOverflowErrorData(lastError, sessionRow.agentKind) ||
      isPiPromptRpcTimeoutError(lastError) ||
      pressure ||
      compactFailed ||
      (botChat && isCompanionCompactFailure(lastError));
    const oversized = (lastError as { reason?: unknown } | null)?.reason === CODEX_HISTORY_OVERSIZED_REASON;
    const historyHealth = oversized && sessionRow.agentKind === 'codex' && sessionRow.sdkSessionId
      ? await deps.classifyCodexHistory?.(sessionRow.sdkSessionId)
      : undefined;
    const action = decideCindyCompression({
      local: true,
      bytes: mediaFailureId || claudeInvalidImage || piByteRecoveryFailed || compactProxyRejected || localBodyFailure || historyHealth === 'oversized' || (oversized && historyHealth !== 'healthy') ? 'violated' : 'unknown',
      tokens: tokenViolated ? 'violated' : 'unknown',
    });
    if (action !== 'rebuild' && !forcedHandoff) return false;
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
    if (!lastUser && (!forcedHandoff || (!sessionRow.sdkSessionId && usedTokens === 0 && source.length === 0))) return false;
    const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
    const errorHistory = !lastUser && forcedHandoff && usedTokens === 0 &&
      source.length > 0 && source.every(message => message.role === 'error')
      ? await readReplay(sessionId, source) : undefined;
    const emptyHistory = source.length === 0 ||
      (errorHistory?.complete && errorHistory.messages.every(message => message.role === 'error'));
    if (!lastUser && forcedHandoff && sessionRow.sdkSessionId && usedTokens === 0 && emptyHistory && deps.clearNativeSession) {
      await assertCanMutate();
      if (runtime) await deps.closeSession(sessionId);
      await assertCanMutate();
      await deps.clearNativeSession(
        sessionId,
        sessionRow.clearedAt,
        sessionRow.sdkSessionId,
        signal,
        ...(assertBeforeCommit ? [assertBeforeCommit] : []),
      );
      signal.throwIfAborted();
      deps.onRebuilt?.(sessionId);
      deps.log.info('cleared unused native session before first turn without writing rebuild card', {
        sessionId,
      });
      return true;
    }
    const rebuildReason: ContextRebuildReason = forcedHandoff || claudeInvalidImage || mediaFailureId ? 'native-session-recovery' : isPiPromptRpcTimeoutError(lastError)
      ? 'pi-prompt-timeout'
      : 'context-overflow';
    const pendingOutbound =
      !mediaFailureId && lastUserIndex >= 0 &&
      (!(piBodyRejected || claudeInvalidImage || compactProxyRejected || localBodyFailure) || lastUser?.clientId === freshInputClientId) &&
      source.slice(lastUserIndex + 1).every((message) => message.role === 'error');
    const page = errorHistory ?? await readReplay(sessionId, source);
    const replaySource = page.messages;
    if (lastUser && replaySource.some(message => message.historyOnly && message.clientId === lastUser?.clientId)) return false;
    if (localBodyFailure && freshInputClientId
      && readCodexLocalRequestBodyFailure(replaySource, freshInputClientId, guard?.codexPlainTextFollowup)?.clientId !== localBodyFailure.clientId) return false;
    if (mediaFailureId && acpMediaRecovery) {
      if (acpMediaFailureId(replaySource, acpMediaRecovery, sessionRow) !== mediaFailureId ||
        deps.hasExternalRecoveryOwner?.(sessionId) || deps.getRuntimeSession?.(sessionId) !== runtime ||
        runtime?.isTurnRunning() || runtime?.listBackgroundTasks?.().length) return false;
    }
    const pendingIndex = pendingOutbound
      ? replaySource.findIndex((message) => message.clientId === lastUser?.clientId)
      : -1;
    if (pendingOutbound && pendingIndex < 0) {
      if (sharedMemoryScrub) throw new SharedMemoryScrubBlockedError();
      return false;
    }
    const keepFailedInput = freshInputClientId && freshInputClientId !== lastUser?.clientId &&
      lastError !== null && source[lastUserIndex + 1]?.role === 'error';
    const handoffEnd = keepFailedInput ? pendingIndex + 1 : pendingIndex;
    const handoffMessages = (pendingIndex >= 0 ? replaySource.slice(0, handoffEnd) : replaySource)
      .filter((message) => message.role !== 'error');
    await assertCanMutate();
    if (runtime) await deps.closeSession(sessionId);
    await assertCanMutate();
    const label = engineLabelForOverflow(sessionRow.agentKind);
    const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(sessionRow.agentKind));
    const mediaRecoveryNotice = claudeInvalidImage
      ? '[Image recovery] The previous native conversation rejected invalid image data. Images are omitted from this text handoff. Do not reopen historical images or repeat completed tool actions. Continue the user’s text request; if an image is required, ask for a replacement.\n\n'
      : '';
    const handoffOptions: BuildHandoffOptions = {
      sqlTruncated: !page.complete,
      fromLabel: label,
      toLabel: label,
      fromAgentKind: engineKind,
      toAgentKind: engineKind,
      sessionId,
      targetContextWindow: await rebuildWindow(sessionId, sessionRow, undefined, liveUsage?.contextWindow),
      reason: botChat || localBodyFailure || isOversizedHistoryErrorData(lastError) ? 'native-session-recovery' : rebuildReason,
      companion: botChat,
      nextInputChars: mediaRecoveryNotice.length,
      ...(await companionRecall(sessionId, botChat)),
    };
    const { handoff: historyHandoff, handoffCoverage } = buildHandoff(handoffMessages, handoffOptions);
    const accountReplay = mediaFailureId && typeof acpMediaRecovery === 'object'
      ? buildUserReplayHandoff(handoffMessages, handoffOptions, acpMediaRecovery.retryUserClientId) : undefined;
    const handoff = mediaRecoveryNotice + historyHandoff;
    await assertCanMutate();
    await deps.commitRebuild(sessionId, handoff, {
      reason: rebuildReason,
      ...(mediaFailureId ? { expectedSdkSessionId: sessionRow.sdkSessionId! } : {}),
      ...(accountReplay ? { accountReplay } : {}),
      handoffCoverage,
      sourceUserClientId: localBodyFailure ? freshInputClientId! : lastUser?.clientId ?? null,
      sourceAgentKind: normalizeOverflowDbAgentKind(sessionRow.agentKind),
      sourceModel: sessionRow.model ?? null,
      sourceProviderId: sessionRow.providerId ?? null,
      expectedClearedAt: sessionRow.clearedAt,
      ...((claudeInvalidImage || compactProxyRejected || localBodyFailure) && sessionRow.sdkSessionId ? { expectedSdkSessionId: sessionRow.sdkSessionId } : {}),
    }, signal, ...(assertBeforeCommit ? [assertBeforeCommit] : []));
    signal.throwIfAborted();
    if (accountReplay) deps.setPendingHandoff(sessionId, handoff, handoffGeneration, accountReplay);
    else deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
    await afterCommitBeforeOnRebuilt?.();
    signal.throwIfAborted();
    deps.onRebuilt?.(sessionId);
    deps.log.info('unhealthy native session rebuilt before send; skip compact/resume', {
      sessionId,
      reason: rebuildReason,
      sourceUserClientId: lastUser?.clientId ?? null,
    });
    return true;
  };

  return {
    isLocalCodexBodyLimitRecoveryEligible(sessionId) {
      return localCodexBodyLimitEligibility.get(sessionId) === true;
    },
    async prepareNativeSessionRecovery(sessionId, target, assertCanCommit, signal, retry) {
      if (inFlight.has(sessionId)) throw new Error('Native session recovery is already in progress');
      const selection = retry && 'accountSelection' in retry;
      const missingAcp = retry && 'missingAcp' in retry ? retry.missingAcp : undefined;
      const onRebuilt = () => selection ? deps.onRebuilt?.(sessionId, 'account-selection') : deps.onRebuilt?.(sessionId);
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
          let page = await readReplay(sessionId);
          let source = page.messages.filter((message) => message.role !== 'error');
          if (missingAcp && (row.source !== 'desktop' || row.agentKind !== 'acp' || row.agentDeviceId || row.sdkSessionId !== missingAcp.sdkSessionId
            || row.providerId !== missingAcp.providerId || !source.some(message => message.role === 'user')
            || deps.hasExternalRecoveryOwner?.(sessionId)
            || await deps.hasPendingUnconsumedHandoff?.(sessionId))) {
            throw new Error('Plugin history cannot be safely recovered');
          }
          if (source.length === 0 && row.contextTokens !== 0) {
            throw new Error('Cindy history is unavailable for native session recovery');
          }
          assertReady();
          const live = deps.getLiveSession(sessionId);
          const runtime = target === 'retain-route' && deps.getRuntimeSession ? deps.getRuntimeSession(sessionId) : live;
          if (target && (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0)) {
            throw new Error('Native session recovery cannot interrupt a running turn or background task');
          }
          if (runtime) await deps.closeSession(sessionId);
          assertReady();
          if (!target) {
            await deps.drainPersistQueue();
            assertReady();
            page = await readReplay(sessionId);
            source = page.messages.filter((message) => message.role !== 'error');
            assertReady();
          }
          if (target === 'retain-route' && (row.contextTokens ?? 0) === 0) {
            if (!row.sdkSessionId) {
              if (source.length === 0) return;
              if ((!retry || selection) && await deps.hasPendingUnconsumedHandoff?.(sessionId)) {
                deps.log.info('native session recovery skipped: unconsumed handoff already pending on fresh session', {
                  sessionId,
                });
                return;
              }
            } else if (source.length === 0 && deps.clearNativeSession) {
              assertReady();
              await deps.clearNativeSession(sessionId, row.clearedAt, row.sdkSessionId, signal);
              assertReady();
              onRebuilt();
              deps.log.info('native session recovery cleared unused native session without writing rebuild card', {
                sessionId,
              });
              return;
            }
          }
          const companionChat = target ? isCanonicalBotContext(row) : isBotChatContext(row);
          const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(row.agentKind));
          const handoffOptions: BuildHandoffOptions = {
            sqlTruncated: !page.complete,
            fromLabel: engineLabelForOverflow(row.agentKind),
            toLabel: engineLabelForOverflow(row.agentKind),
            fromAgentKind: engineKind,
            toAgentKind: engineKind,
            sessionId,
            targetContextWindow: await rebuildWindow(
              sessionId, row, target && target !== 'retain-route' ? target : undefined, live?.getUsageSnapshot?.().contextWindow,
            ),
            reason: 'native-session-recovery',
            companion: companionChat,
            ...(await companionRecall(sessionId, companionChat)),
          };
          const { handoff, handoffCoverage } = buildHandoff(source, handoffOptions);
          const replay = target === 'retain-route' && retry
            ? buildUserReplayHandoff(source, handoffOptions, selection ? retry.replay : retry.userClientId) : undefined;
          assertReady();
          const commitArgs: Parameters<ContextOverflowRolloverDeps['commitRebuild']> = [sessionId, handoff, {
            reason: 'native-session-recovery',
            handoffCoverage,
            ...(selection && replay ? { accountReplay: replay } : {}),
            ...(missingAcp ? { expectedSdkSessionId: missingAcp.sdkSessionId } : {}),
            sourceUserClientId: [...source].reverse().find((message) => message.role === 'user' && !message.historyOnly)?.clientId ?? null,
            sourceAgentKind: normalizeOverflowDbAgentKind(row.agentKind),
            sourceModel: row.model ?? null,
            sourceProviderId: row.providerId ?? null,
            expectedClearedAt: row.clearedAt,
            ...(target && target !== 'retain-route' ? { replacementRoute: { ...target, expectedSdkSessionId: row.sdkSessionId! } } : {}),
          }];
          if (target === 'retain-route') assertReady();
          if (signal) commitArgs[3] = signal;
          await deps.commitRebuild(...commitArgs);
          const { accountReplay } = commitArgs[2];
          if (accountReplay) deps.setPendingHandoff(sessionId, handoff, generation, accountReplay);
          else deps.setPendingHandoff(sessionId, handoff, generation);
          if (replay && retry && !selection) retry.onHandoff(handoff, replay.text);
          onRebuilt();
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
          controller?.abort();
          return 'idle';
        }
        return recoverable ? 'in-flight' : 'idle';
      }
      if (!recoverable) return 'idle';
      const controller = new AbortController();
      if (turnIdentity) claimTurns.set(controller, turnIdentity);
      inFlight.set(sessionId, controller);
      return 'claimed';
    },

    cancelRecovery(sessionId: string): void {
      inFlight.get(sessionId)?.abort();
    },

    async tryRecover(
      sessionId: string,
      errorData: unknown,
      turnIdentity?: RecoveryTurnIdentity,
    ): Promise<boolean> {
      let signal: AbortSignal | undefined;
      try {
        if ((isOversizedHistoryErrorData(errorData) || isCompactionModelUnavailable(errorData))
          && deps.hasExternalRecoveryOwner?.(sessionId)) return false;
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
        signal = inputSignal ? AbortSignal.any([claim.signal, inputSignal]) : claim.signal;
        if (deps.withSessionLock) {
          return await deps.withSessionLock(sessionId, () =>
            runRecover(sessionId, errorData, signal, turnIdentity, externalOwnerAtFailure),
          );
        }
        return await runRecover(sessionId, errorData, signal, turnIdentity, externalOwnerAtFailure);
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

    async prepareUnhealthySession(
      sessionId: string,
      freshInputClientId?: string,
      userInitiatedRecovery = false,
      afterCommitBeforeOnRebuilt?: () => Promise<void>,
      acpMediaRecovery?: AcpMediaRecovery,
      guard?: (() => void) | PrepareUnhealthySessionGuard,
    ): Promise<boolean> {
      if (inFlight.has(sessionId)) {
        if (deps.needsSharedAccountIndexRebuild) {
          const row = await deps.getSessionRow(sessionId);
          if (row && row.status !== 'deleted' && !row.remoteHostId && await deps.needsSharedAccountIndexRebuild(sessionId, row)) {
            throw new SharedMemoryScrubBlockedError();
          }
        }
        return false;
      }
      const normalizedGuard: PrepareUnhealthySessionGuard | undefined =
        typeof guard === 'function' ? { beforeCommit: guard } : guard;
      const controller = new AbortController();
      inFlight.set(sessionId, controller);
      try {
        return await deps.withCloseSuppressed(
          sessionId,
          () => runPrepare(sessionId, controller.signal, freshInputClientId, userInitiatedRecovery, afterCommitBeforeOnRebuilt, acpMediaRecovery, normalizedGuard),
        );
      } catch (error) {
        deps.log.warn('unhealthy native session prepare failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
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
