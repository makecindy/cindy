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
import { isBotGroupClientId } from '@cindy/maker-shared/botGroupChat';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';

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
import {
  buildHandoff,
  type HandoffCoverage,
  type BuildHandoffOptions,
  extractPlainText,
  prependNoteToWireUserMessage,
  type HandoffSourceMessage,
  type HandoffWireMessage,
} from './agentHandoff.js';
import { buildVoiceDictationInputNote, readMessageSourceDevice } from '@cindy/maker-shared/message-source';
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

export function isOversizedHistoryErrorData(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  return (data as { reason?: unknown }).reason === CODEX_HISTORY_OVERSIZED_REASON;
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

function stripSyntheticTriggerPrefixFromText(text: string): string {
  return text.startsWith(SYNTHETIC_TRIGGER_PREFIX)
    ? text.slice(SYNTHETIC_TRIGGER_PREFIX.length)
    : text;
}

function isHiddenExternalDispatchOrigin(
  agentMeta: Record<string, unknown> | null | undefined,
): boolean {
  if (!agentMeta) return false;
  if (agentMeta.hookSource || agentMeta.imSource) return true;
  const origin = agentMeta.origin;
  if (!origin || typeof origin !== 'object' || Array.isArray(origin)) return false;
  const kind = (origin as { kind?: unknown }).kind;
  return typeof kind === 'string' && kind.length > 0 && kind !== 'desktop';
}

function isEligibleHiddenDispatchUser(
  message: OverflowSourceMessage,
  plainText: string,
): boolean {
  if (message.role !== 'user') return false;
  if (isContinuationMessage({ ...message, content: plainText })) return false;
  const body = stripSyntheticTriggerPrefixFromText(plainText).trim();
  if (!body || /^continue\.?$/i.test(body)) return false;
  if (isBotGroupClientId(message.clientId)) return true;
  return isHiddenExternalDispatchOrigin(message.agentMeta);
}

function isSyntheticUser(message: OverflowSourceMessage): boolean {
  if (message.role !== 'user') return false;
  const text = extractPlainText(message.content);
  if (!text.startsWith(SYNTHETIC_TRIGGER_PREFIX)) return false;
  return !isEligibleHiddenDispatchUser(message, text);
}

function stripSyntheticTriggerPrefixFromWire(
  wire: OverflowReplayWireMessage,
): OverflowReplayWireMessage {
  if (typeof wire === 'string') {
    return { type: 'user', content: stripSyntheticTriggerPrefixFromText(wire) };
  }
  if (typeof wire.content === 'string') {
    return { type: 'user', content: stripSyntheticTriggerPrefixFromText(wire.content) };
  }
  let stripped = false;
  return {
    type: 'user',
    content: wire.content.map((block) => {
      if (!stripped && block.type === 'text' && typeof block.text === 'string') {
        stripped = true;
        return { ...block, text: stripSyntheticTriggerPrefixFromText(block.text) };
      }
      return block;
    }),
  };
}

function stripSyntheticTriggerPrefixFromStructured(content: unknown): unknown {
  if (Array.isArray(content)) {
    let stripped = false;
    return content.map((block) => {
      if (!stripped && block && typeof block === 'object') {
        const rec = block as Record<string, unknown>;
        if (rec.type === 'text' && typeof rec.text === 'string') {
          stripped = true;
          return { ...rec, text: stripSyntheticTriggerPrefixFromText(rec.text) };
        }
      }
      return block;
    });
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') {
      return { ...rec, text: stripSyntheticTriggerPrefixFromText(rec.text) };
    }
  }
  return content;
}

function hiddenPersistedContentToWire(content: unknown): OverflowReplayWireMessage {
  if (typeof content === 'string') {
    if (content.startsWith(SYNTHETIC_TRIGGER_PREFIX)) {
      return { type: 'user', content: stripSyntheticTriggerPrefixFromText(content) };
    }
    const trimmed = content.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return hiddenPersistedContentToWire(JSON.parse(content));
      } catch {
        return { type: 'user', content: stripSyntheticTriggerPrefixFromText(content) };
      }
    }
    return { type: 'user', content };
  }
  return stripSyntheticTriggerPrefixFromWire(
    persistedUserContentToWireMessage(stripSyntheticTriggerPrefixFromStructured(content)),
  );
}

export function promoteBotGroupWireToFullRecovery(
  currentWire: unknown,
  persistedContent: unknown,
  baseWire?: unknown,
): unknown | null {
  const persistedWire = hiddenPersistedContentToWire(persistedContent);
  const persistedText = extractPlainText(
    typeof persistedWire === 'string' ? persistedWire : persistedWire.content,
  );
  if (!persistedText.trim()) return null;
  const persistedAttachments =
    typeof persistedWire !== 'string' && Array.isArray(persistedWire.content)
      ? persistedWire.content.filter((block) => block.type !== 'text')
      : [];
  const baseText =
    baseWire === undefined
      ? ''
      : typeof baseWire === 'string'
        ? baseWire
        : baseWire && typeof baseWire === 'object' && 'content' in baseWire
          ? extractPlainText((baseWire as { content?: unknown }).content)
          : '';
  const replaceLeadingText = (original: string): string =>
    baseText && original.startsWith(baseText)
      ? `${persistedText}${original.slice(baseText.length)}`
      : persistedText;
  if (typeof currentWire === 'string') {
    const promoted = replaceLeadingText(currentWire);
    if (persistedAttachments.length === 0) return promoted;
    return {
      type: 'user',
      content: [{ type: 'text', text: promoted }, ...persistedAttachments],
    };
  }
  if (isOverflowReplayWireMessage(currentWire) && typeof currentWire !== 'string') {
    if (typeof currentWire.content === 'string') {
      const promoted = replaceLeadingText(currentWire.content);
      if (persistedAttachments.length === 0) {
        return { ...currentWire, content: promoted };
      }
      return {
        ...currentWire,
        content: [{ type: 'text', text: promoted }, ...persistedAttachments],
      };
    }
    let replaced = false;
    const mapped = currentWire.content.map((block) => {
      if (!replaced && block.type === 'text' && typeof block.text === 'string') {
        replaced = true;
        return { ...block, text: replaceLeadingText(block.text) };
      }
      return block;
    });
    const nextBlocks = replaced ? mapped : [{ type: 'text', text: persistedText }, ...mapped];
    const hasNonTextBlock = nextBlocks.some((block) => block.type !== 'text');
    return {
      ...currentWire,
      content:
        !hasNonTextBlock && persistedAttachments.length > 0
          ? [...nextBlocks, ...persistedAttachments]
          : nextBlocks,
    };
  }
  return persistedWire;
}

function resolveHiddenDispatchReplayWire(
  sourceUser: OverflowSourceMessage,
): OverflowReplayWireMessage {
  const persistedWire = hiddenPersistedContentToWire(sourceUser.content);
  const rawAgentWire = sourceUser.agentMeta?.agentFacingWireContent;
  if (rawAgentWire === undefined) return persistedWire;
  const agentWire = stripSyntheticTriggerPrefixFromWire(
    persistedUserContentToWireMessage(rawAgentWire),
  );
  if (!isBotGroupClientId(sourceUser.clientId)) return agentWire;
  const persistedText = extractPlainText(
    typeof persistedWire === 'string' ? persistedWire : persistedWire.content,
  );
  if (!persistedText.trim()) return agentWire;
  const persistedBlocks = typeof persistedWire !== 'string' && Array.isArray(persistedWire.content)
    ? persistedWire.content.filter((block) => block.type !== 'text')
    : [];
  const agentBlocks = typeof agentWire !== 'string' && Array.isArray(agentWire.content)
    ? agentWire.content.filter((block) => block.type !== 'text')
    : [];
  const attachments = persistedBlocks.length > 0 ? persistedBlocks : agentBlocks;
  if (attachments.length === 0) {
    return { type: 'user', content: persistedText };
  }
  return {
    type: 'user',
    content: [{ type: 'text', text: persistedText }, ...attachments],
  };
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
  const hiddenDispatch = extractPlainText(sourceUser.content).startsWith(SYNTHETIC_TRIGGER_PREFIX);
  return {
    action: 'rebuild',
    sourceUserClientId: sourceUser.clientId,
    sourceUserContent: sourceUser.content,
    ...(hiddenDispatch
      ? { sourceUserAgentFacingWireContent: resolveHiddenDispatchReplayWire(sourceUser) }
      : sourceUser.agentMeta?.agentFacingWireContent !== undefined
        ? { sourceUserAgentFacingWireContent: sourceUser.agentMeta.agentFacingWireContent }
        : {}),
    ...(sourceUser.agentMeta ? { sourceUserAgentMeta: sourceUser.agentMeta } : {}),
    skipGenericReplay: isExternalDispatchOwner(sourceUser.agentMeta),
    handoffMessages: continueFromHistory
      ? messages.filter((message) => message.role !== 'error')
      : messages.slice(0, lastUserIndex),
  };
}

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
): unknown | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'error') {
      const data = errorContentToData(message.content);
      if (isContextOverflowErrorData(data)) return data;
      if (allowPiPromptTimeout && isPiPromptRpcTimeoutError(data)) return data;
      if (allowPiPromptTimeout && isPiRequestBodyRecoveryExhausted(data)) return data;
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
  listReplayMessages?(sessionId: string): Promise<OverflowSourceMessage[]>;
  listCompanionSessionIds?(sessionId: string): Promise<{ sessionIds: string[]; chatsTruncated: boolean }>;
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
      sourceAgentKind?: 'cc' | 'codex' | 'pi' | 'acp';
      sourceModel?: string | null;
      sourceProviderId?: string | null;
      expectedClearedAt?: number | null;
      replacementRoute?: NativeSessionRecoveryTarget & { expectedSdkSessionId: string };
    },
    signal?: AbortSignal,
  ): Promise<void>;
  clearNativeSession?(
    sessionId: string,
    expectedClearedAt: number | null,
    expectedSdkSessionId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  setPendingHandoff(sessionId: string, handoff: string, expectedGeneration?: number): void;
  readPendingHandoffGeneration?(sessionId: string): number;
  hasPendingUnconsumedHandoff?(sessionId: string): Promise<boolean> | boolean;
  replayUserMessage(
    sessionId: string,
    content: unknown,
    agentFacingWireContent?: unknown,
    recovery?: {
      signal?: AbortSignal;
      continueFromHistory?: false;
      sourceUserClientId?: string;
      sourceUserContent?: unknown;
      sourceAutoReviewUserText?: unknown;
      sourceUserAgentMeta?: Record<string, unknown> | null;
    } | {
      signal?: AbortSignal;
      continueFromHistory: true;
      piCacheCompatibility?: PiCacheCompatibility;
      sourceUserContent: unknown;
      sourceUserClientId: string;
      sourceCapabilitySelectionText: string;
      sourceAutoReviewUserText?: unknown;
      sourceUserAgentMeta?: Record<string, unknown> | null;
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
  onRebuilt?(sessionId: string): void;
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
  confirmedTargetPressure?: boolean;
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
  prepareUnhealthySession(sessionId: string): Promise<boolean>;
  prepareNativeSessionRecovery(
    sessionId: string,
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
  const continuedInputs = new Map<string, string>();
  const healedCompatTurns = new Map<string, { instanceId?: string; generation?: number }>();
  const rebuiltWithLearnedCompat = new Set<string>();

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
        const hasSavedAutoReviewReceipt =
          plan.sourceUserAgentMeta != null &&
          Object.hasOwn(plan.sourceUserAgentMeta, 'autoReviewUserText') &&
          plan.sourceUserAgentMeta.autoReviewUserText !== undefined;
        const replay = await deps.replayUserMessage(
          sessionId,
          plan.sourceUserContent,
          replayWireWithSourceNotes(sourceWire, plan, sendToSession),
          {
            signal,
            continueFromHistory: true,
            piCacheCompatibility: receipt,
            sourceUserContent: plan.sourceUserContent,
            sourceUserClientId: plan.sourceUserClientId,
            sourceCapabilitySelectionText:
              typeof sourceText === 'string' ? sourceText : extractPlainText(sourceText),
            ...(hasSavedAutoReviewReceipt
              ? {
                  sourceAutoReviewUserText: plan.sourceUserAgentMeta!.autoReviewUserText,
                  sourceUserAgentMeta: plan.sourceUserAgentMeta,
                }
              : {}),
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
        bytes: oversized ? 'violated' : 'unknown',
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
      let recoverySource = source;
      if (oversized) {
        const sourceUser = await deps.findLatestUser?.(sessionId);
        signal?.throwIfAborted();
        if (sourceUser && !isSyntheticUser(sourceUser) && !source.some(message => message.clientId === sourceUser.clientId)) {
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
        fromLabel: label,
        toLabel: label,
        fromAgentKind: engineKind,
        toAgentKind: engineKind,
        sessionId,
        targetContextWindow: await rebuildWindow(sessionId, sessionRow, undefined, live?.getUsageSnapshot?.().contextWindow),
        nextInputChars: oversized ? CODEX_HISTORY_CONTINUE_MESSAGE.length : extractPlainText(sourceText).length,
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
      const hasSavedAutoReviewReceipt =
        plan.sourceUserAgentMeta != null &&
        Object.hasOwn(plan.sourceUserAgentMeta, 'autoReviewUserText') &&
        plan.sourceUserAgentMeta.autoReviewUserText !== undefined;
      const preserveAuthorization =
        hasSavedAutoReviewReceipt ||
        isBotGroupClientId(plan.sourceUserClientId) ||
        extractPlainText(plan.sourceUserContent).startsWith(SYNTHETIC_TRIGGER_PREFIX);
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
          ...(hasSavedAutoReviewReceipt
            ? {
                sourceAutoReviewUserText: plan.sourceUserAgentMeta!.autoReviewUserText,
                sourceUserAgentMeta: plan.sourceUserAgentMeta,
              }
            : {}),
        } : preserveAuthorization ? {
          signal,
          sourceUserClientId: plan.sourceUserClientId,
          sourceUserContent: plan.sourceUserContent,
          sourceAutoReviewUserText: hasSavedAutoReviewReceipt
            ? plan.sourceUserAgentMeta!.autoReviewUserText
            : '',
          ...(plan.sourceUserAgentMeta ? { sourceUserAgentMeta: plan.sourceUserAgentMeta } : {}),
        } : { signal },
      );
      signal?.throwIfAborted();
      if (!replay.accepted) {
        deps.log.warn('context overflow rollover replay was not accepted', {
          sessionId,
          sourceUserClientId: plan.sourceUserClientId,
        });
        return false;
      }
      deps.onRebuilt?.(sessionId);
      deps.log.info(oversized ? 'codex image history rebuilt and continued' : 'context overflow rollover replayed user message', {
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
    if (!sessionRow || sessionRow.status === 'deleted' || !sessionRow.sdkSessionId) {
      return 'not-needed';
    }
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
    if (contextTokens === 0 && !modelSwitchPreservesContextWindow(currentContextWindow, target.contextWindow)) {
      return 'unknown-context';
    }
    const targetPressureRequiresRebuild =
      target.recheckTargetPressure === true &&
      shouldHandoffAfterContextAssessment(
        assessModelSwitchContext({
          contextTokens,
          targetContextWindow: target.contextWindow,
          autoCompactThresholdPct: MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
        }),
      );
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
    const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(sessionRow.agentKind));
    const { handoff, handoffCoverage } = buildHandoff(source, {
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

  const runPrepare = async (sessionId: string, signal: AbortSignal): Promise<boolean> => {
    await deps.drainPersistQueue();
    const sessionRow = await deps.getSessionRow(sessionId);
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
    const pressure = sessionRow.agentKind !== 'codex' && shouldRebuildForContextPressure(usedTokens, window);
    const compactFailed = liveUsage?.needsRollover === true;
    const piByteRecoveryFailed = sessionRow.agentKind === 'pi' && isPiRequestBodyRecoveryExhausted(lastError);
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
    if (!lastUser && forcedHandoff && sessionRow.sdkSessionId && usedTokens === 0 && source.length === 0 && deps.clearNativeSession) {
      signal.throwIfAborted();
      if (runtime) await deps.closeSession(sessionId);
      signal.throwIfAborted();
      await deps.clearNativeSession(sessionId, sessionRow.clearedAt, sessionRow.sdkSessionId, signal);
      signal.throwIfAborted();
      deps.onRebuilt?.(sessionId);
      deps.log.info('cleared unused native session before first turn without writing rebuild card', {
        sessionId,
      });
      return true;
    }
    const rebuildReason: ContextRebuildReason = forcedHandoff ? 'native-session-recovery' : isPiPromptRpcTimeoutError(lastError)
      ? 'pi-prompt-timeout'
      : 'context-overflow';
    const pendingOutbound =
      lastUserIndex >= 0 &&
      source.slice(lastUserIndex + 1).every((message) => message.role === 'error');
    const handoffGeneration = deps.readPendingHandoffGeneration?.(sessionId);
    const replaySource = await deps.listReplayMessages?.(sessionId) ?? source;
    const pendingIndex = pendingOutbound
      ? replaySource.findIndex((message) => message.clientId === lastUser?.clientId)
      : -1;
    if (pendingOutbound && pendingIndex < 0) {
      if (sharedMemoryScrub) throw new SharedMemoryScrubBlockedError();
      return false;
    }
    const handoffMessages = (pendingIndex >= 0 ? replaySource.slice(0, pendingIndex) : replaySource)
      .filter((message) => message.role !== 'error');
    signal.throwIfAborted();
    if (runtime) await deps.closeSession(sessionId);
    signal.throwIfAborted();
    const label = engineLabelForOverflow(sessionRow.agentKind);
    const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(sessionRow.agentKind));
    const { handoff, handoffCoverage } = buildHandoff(handoffMessages, {
      fromLabel: label,
      toLabel: label,
      fromAgentKind: engineKind,
      toAgentKind: engineKind,
      sessionId,
      targetContextWindow: await rebuildWindow(sessionId, sessionRow, undefined, liveUsage?.contextWindow),
      reason: botChat || isOversizedHistoryErrorData(lastError) ? 'native-session-recovery' : rebuildReason,
      companion: botChat,
      ...(await companionRecall(sessionId, botChat)),
    });
    signal.throwIfAborted();
    await deps.commitRebuild(sessionId, handoff, {
      reason: rebuildReason,
      handoffCoverage,
      sourceUserClientId: lastUser?.clientId ?? null,
      sourceAgentKind: normalizeOverflowDbAgentKind(sessionRow.agentKind),
      sourceModel: sessionRow.model ?? null,
      sourceProviderId: sessionRow.providerId ?? null,
      expectedClearedAt: sessionRow.clearedAt,
    }, signal);
    signal.throwIfAborted();
    deps.setPendingHandoff(sessionId, handoff, handoffGeneration);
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
          const runtime = target === 'retain-route' && deps.getRuntimeSession ? deps.getRuntimeSession(sessionId) : live;
          if (target && (runtime?.isTurnRunning() || (runtime?.listBackgroundTasks?.().length ?? 0) > 0)) {
            throw new Error('Native session recovery cannot interrupt a running turn or background task');
          }
          if (runtime) await deps.closeSession(sessionId);
          assertReady();
          if (!target) {
            await deps.drainPersistQueue();
            assertReady();
            source = (await listReplay(sessionId)).filter((message) => message.role !== 'error');
            assertReady();
          }
          if (target === 'retain-route' && (row.contextTokens ?? 0) === 0) {
            if (!row.sdkSessionId) {
              if (source.length === 0) return;
              if (!retry && await deps.hasPendingUnconsumedHandoff?.(sessionId)) {
                deps.log.info('native session recovery skipped: unconsumed handoff already pending on fresh session', {
                  sessionId,
                });
                return;
              }
            } else if (source.length === 0 && deps.clearNativeSession) {
              assertReady();
              await deps.clearNativeSession(sessionId, row.clearedAt, row.sdkSessionId, signal);
              assertReady();
              deps.onRebuilt?.(sessionId);
              deps.log.info('native session recovery cleared unused native session without writing rebuild card', {
                sessionId,
              });
              return;
            }
          }
          const companionChat = target ? isCanonicalBotContext(row) : isBotChatContext(row);
          const engineKind = dbToMakerEngineKind(normalizeOverflowDbAgentKind(row.agentKind));
          const handoffOptions: BuildHandoffOptions = {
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
          const retrySource = target === 'retain-route' && retry
            ? source.find(message => message.role === 'user' && message.clientId === retry.userClientId)
            : undefined;
          const retryHandoff = retrySource ? buildHandoff(source.filter(message => message !== retrySource), handoffOptions).handoff : undefined;
          assertReady();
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

    async prepareUnhealthySession(sessionId: string): Promise<boolean> {
      if (inFlight.has(sessionId)) {
        if (deps.needsSharedAccountIndexRebuild) {
          const row = await deps.getSessionRow(sessionId);
          if (row && row.status !== 'deleted' && !row.remoteHostId && await deps.needsSharedAccountIndexRebuild(sessionId, row)) {
            throw new SharedMemoryScrubBlockedError();
          }
        }
        return false;
      }
      const controller = new AbortController();
      inFlight.set(sessionId, controller);
      try {
        return await deps.withCloseSuppressed(sessionId, () => runPrepare(sessionId, controller.signal));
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
