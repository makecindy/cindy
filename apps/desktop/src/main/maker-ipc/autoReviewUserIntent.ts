import {
  AUTO_REVIEW_LEAD_REVOKED,
  createAutoReviewIntentProjection,
  type AutoReviewHistoryMessage,
  type AutoReviewQuotedMessage,
  type OrcaLeadRevocation,
} from '@cindy/maker-shared/auto-review-intent';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, MAIN_OWNED_SEND_CONTEXT } from '@cindy/maker-core';
import type { AutoReviewUserIntent, SendOptions, UserMessage } from '@cindy/maker-core';
import { joinChatQuoteTextSegments, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import { projectPersistedAgentFacingUserText, readAgentInputReferences } from '@cindy/maker-shared/agent-input-projection';
import { teammateRoutineReviewIntent } from '../../shared/botAutonomy.js';
import { FORWARDED_REQUEST_RECEIPT, readForwardedRequestSource } from '../../shared/forwardedRequest.js';

export { AUTO_REVIEW_DELEGATED_CONTINUATION };
export const AUTO_REVIEW_INTERRUPTED_CONTINUATION = Symbol('autoReviewInterruptedContinuation');
export const AUTO_REVIEW_COMPOSER_QUOTES = Symbol('autoReviewComposerQuotes');

export type { AutoReviewHistoryMessage } from '@cindy/maker-shared/auto-review-intent';
export type AutoReviewHistory =
  | readonly AutoReviewHistoryMessage[]
  | {
      messages: readonly AutoReviewHistoryMessage[];
      complete: boolean;
      latestTurnStart?: AutoReviewHistoryMessage;
      activeTurnInterrupted?: boolean;
      orcaLeadRevocation?: OrcaLeadRevocation;
    };
const intentProjection = createAutoReviewIntentProjection();
export async function restoreAutoReviewSteerIntent(
  content: string | ReadonlyArray<{ type: string; [key: string]: unknown }>,
  options: SendOptions & {
    readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
    readonly [FORWARDED_REQUEST_RECEIPT]?: unknown;
    readonly sourcePlugin?: unknown;
    readonly sharedTaskAuthor?: unknown;
    readonly feishuGuestScope?: unknown;
    readonly peerInbox?: unknown;
    readonly botTaskCoordination?: unknown;
    readonly channelGuestInput?: true;
  },
  readHistory: () => Promise<AutoReviewHistory>,
  sessionId?: string,
): Promise<AutoReviewUserIntent | undefined> {
  options.signal?.throwIfAborted();
  if (options.sharedTaskAuthor !== undefined) return '';
  if (options[AUTO_REVIEW_USER_INTENT] !== undefined) return options[AUTO_REVIEW_USER_INTENT];
  const context = options[MAIN_OWNED_SEND_CONTEXT];
  if (context && context.origin.kind !== 'desktop') return undefined;
  if (options[AUTO_REVIEW_DELEGATED_CONTINUATION]) {
    const history = await readHistory();
    options.signal?.throwIfAborted();
    if (!canRestoreDelegatedContinuation(history, options[FORWARDED_REQUEST_RECEIPT], sessionId)) return '';
    if ('messages' in history && history.activeTurnInterrupted === true) {
      return restoreInterruptedContinuationIntent(history);
    }
    return restoreDelegatedAutoReviewIntent(history, options[FORWARDED_REQUEST_RECEIPT], sessionId);
  }
  const text = options[AUTO_REVIEW_SOURCE_CONTENT] ?? context?.rawChannelText;
  if (typeof text !== 'string') return undefined;
  const history = await readHistory().catch(() => []);
  options.signal?.throwIfAborted();
  const untrustedInput = intentProjection.isUntrustedSource(options);
  const guestInput = Boolean(options.sourcePlugin || options.feishuGuestScope || options.channelGuestInput);
  const attachments = typeof content === 'string' || untrustedInput
    ? [] : content.filter((block) => block.type === 'image' || block.type === 'file');
  const hasAttachments = typeof content !== 'string'
    && content.some((block) => block.type === 'image' || block.type === 'file');
  const current = {
    clientId: '', authoredText: text, content: { text, files: attachments },
    discardEarlier: untrustedInput && hasAttachments,
  };
  if ('messages' in history && history.activeTurnInterrupted === true) {
    if (guestInput) return restoreInterruptedContinuationIntent(history);
    return restoreInterruptedContinuationIntent(history, current);
  }
  return restoreAutoReviewUserIntent(history, current);
}

export const readAutoReviewUserText = intentProjection.readText;
export const isAttachmentOnlyContent = intentProjection.isAttachmentOnlyContent;
export const isUntrustedInputSource = intentProjection.isUntrustedSource;

function parsePersistedResourceEnvelope(content: unknown): Record<string, unknown> | null {
  if (typeof content === 'string') {
    const trimmed = content.trimStart();
    if (!trimmed.startsWith('{')) return null;
    try {
      content = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  return content as Record<string, unknown>;
}

function readTextOutsideAgentReferences(value: Record<string, unknown>): {
  text: string;
  referenceCount: number;
} | null {
  if (typeof value.text !== 'string') return null;
  const references = readAgentInputReferences(value.agentReferences, value.text);
  if (Array.isArray(value.agentReferences) && references.length !== value.agentReferences.length) return null;
  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    parts.push(value.text.slice(cursor, reference.start));
    cursor = reference.end;
  }
  parts.push(value.text.slice(cursor));
  return { text: parts.join(''), referenceCount: references.length };
}

export function extractAutoReviewComposerQuotes(content: unknown): AutoReviewQuotedMessage[] {
  const value = parsePersistedResourceEnvelope(content);
  if (!value || value.quotesEncoded !== true) return [];
  const parsed = readTextOutsideAgentReferences(value);
  if (!parsed) return [];
  const quotes: AutoReviewQuotedMessage[] = [];
  const seen = new Set<string>();
  for (const segment of parseChatQuoteSegments(parsed.text)) {
    if (segment.kind !== 'quote') continue;
    const text = segment.quote.text.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    quotes.push({ author: '', text });
  }
  return quotes;
}

export function currentAutoReviewResourceIntent(
  content: unknown,
  source: UserMessage['content'],
): string {
  const value = parsePersistedResourceEnvelope(content);
  if (!value || typeof value.text !== 'string') return '';
  const wireText =
    typeof source === 'string'
      ? source
      : source
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n');
  if (value.text !== wireText && projectPersistedAgentFacingUserText(value) !== wireText) return '';
  const parsed = readTextOutsideAgentReferences(value);
  if (!parsed) return '';
  const segments = value.quotesEncoded === true ? parseChatQuoteSegments(parsed.text) : undefined;
  const authoredText = segments ? joinChatQuoteTextSegments(segments) : parsed.text;
  if ((parsed.referenceCount > 0 || segments?.some(segment => segment.kind === 'quote')) &&
      authoredText.split(/\r?\n/).every(line => /^[ \t]*(?:[-+*•]|[1-9]\d*[.)、])?[ \t]*$/.test(line))) return '';
  return authoredText;
}

function resolveRoutineReviewIntentForTurn(
  turnStart: AutoReviewHistoryMessage | undefined,
): string | undefined {
  if (!turnStart || turnStart.role !== 'user') return undefined;
  const meta = turnStart.agentMeta;
  const receipt = meta?.autoReviewUserText;
  if (
    !receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || (receipt as Record<string, unknown>).kind !== 'scheduled-continuation'
  ) {
    return undefined;
  }
  const origin = meta?.origin;
  if (
    !origin || typeof origin !== 'object' || Array.isArray(origin)
    || (origin as Record<string, unknown>).kind !== 'scheduler'
    || typeof (origin as Record<string, unknown>).scheduleId !== 'string'
  ) {
    return undefined;
  }
  return teammateRoutineReviewIntent(
    (origin as Record<string, unknown>).scheduleId as string,
    readAutoReviewUserText(turnStart.content) ?? '',
  );
}

function restoreOrcaLeadRevocation(history: AutoReviewHistory): AutoReviewUserIntent | undefined {
  if ('messages' in history && history.orcaLeadRevocation) {
    return { earlierUserMessages: [], currentUserMessage: '', [AUTO_REVIEW_LEAD_REVOKED]: history.orcaLeadRevocation };
  }
  return undefined;
}

export function restoreInterruptedContinuationScope(
  history: AutoReviewHistory,
  current?: Parameters<typeof intentProjection.restore>[1],
): { intent: AutoReviewUserIntent; scoped: boolean } {
  const revoked = restoreOrcaLeadRevocation(history);
  if (revoked !== undefined) return { intent: revoked, scoped: true };
  const messages = 'messages' in history ? history.messages : history;
  const latestTurnStart =
    ('messages' in history ? history.latestTurnStart : undefined)
    ?? intentProjection.findLatestTurnStart(messages);
  const routineIntent = resolveRoutineReviewIntentForTurn(latestTurnStart);
  const hasThirdPartyTurn = messages.some(
    (message) => message.role === 'user' && intentProjection.isThirdPartyMeta(message.agentMeta),
  );
  const scoped = Boolean(
    hasThirdPartyTurn ||
    (latestTurnStart && (routineIntent !== undefined || intentProjection.isScopedTurnStart(latestTurnStart))),
  );
  const restored = intentProjection.restore(messages, current, {
    interruptedTurnContinuation: true,
    latestTurnStart,
    routineIntent,
  });
  const intent = !('messages' in history)
    ? restored
    : restored === ''
      ? ''
      : intentProjection.withOmission(restored, !history.complete);
  return { intent, scoped };
}

export function restoreInterruptedContinuationIntent(
  history: AutoReviewHistory,
  current?: Parameters<typeof intentProjection.restore>[1],
): AutoReviewUserIntent {
  return restoreInterruptedContinuationScope(history, current).intent;
}

export function restoreAutoReviewUserIntent(
  history: AutoReviewHistory, current?: Parameters<typeof intentProjection.restore>[1],
) {
  if (!('messages' in history)) return intentProjection.restore(history, current);
  return intentProjection.withOmission(intentProjection.restore(history.messages, current), !history.complete);
}

export interface AgentRequestReceiptLike {
  autoReviewUserText?: unknown;
  origin?: { kind?: unknown; dispatchReceipt?: unknown } | null;
  sourcePlugin?: unknown;
  sharedTaskAuthor?: unknown;
  feishuGuestScope?: unknown;
  peerInbox?: unknown;
  botTaskCoordination?: unknown;
  channelGuestInput?: unknown;
}

export function isSessionAgentRequestReceipt(source: AgentRequestReceiptLike, sessionId: string): boolean {
  const receipt = source.autoReviewUserText;
  const origin = source.origin;
  if (!receipt || typeof receipt !== 'object'
    || (receipt as { kind?: unknown }).kind !== 'agent-request'
    || origin?.kind !== 'session'
    || !origin.dispatchReceipt
    || isUntrustedInputSource(source)
    || intentProjection.verifiedOwnerRequestText(receipt) !== undefined) return false;
  const request = readForwardedRequestSource((receipt as { request?: unknown }).request);
  return !!request?.plainBody
    && request.delegatedText === undefined
    && request.sessionId === sessionId
    && typeof request.clientId === 'string'
    && request.clientId.length > 0;
}

function readPlainBodyAgentRequestSource(receipt: unknown): { sessionId: string; clientId: string } | null {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const record = receipt as { kind?: unknown; request?: unknown };
  if (record.kind !== 'agent-request') return null;
  const source = readForwardedRequestSource(record.request);
  if (!source?.plainBody || source.delegatedText !== undefined || !source.sessionId || !source.clientId) return null;
  return { sessionId: source.sessionId, clientId: source.clientId };
}

function historyHasAuthoredUserInput(history: AutoReviewHistory, clientId: string): boolean {
  const messages = 'messages' in history ? history.messages : history;
  return messages.some((message) => {
    if (message.role !== 'user' || message.clientId !== clientId) return false;
    const receipt = message.agentMeta?.autoReviewUserText;
    return typeof receipt === 'string' || intentProjection.verifiedOwnerRequestText(receipt) !== undefined;
  });
}

function canRestoreDelegatedContinuation(history: AutoReviewHistory, receipt: unknown, sessionId?: string): boolean {
  const source = readPlainBodyAgentRequestSource(receipt);
  if (!source) return true;
  if (sessionId !== undefined && source.sessionId !== sessionId) return false;
  return historyHasAuthoredUserInput(history, source.clientId);
}

export function delegatedReceiptRejected(
  history: AutoReviewHistory,
  receipt: unknown,
  sessionId?: string,
): boolean {
  return readPlainBodyAgentRequestSource(receipt) !== null
    && !canRestoreDelegatedContinuation(history, receipt, sessionId);
}

export function restoreDelegatedAutoReviewIntent(
  history: AutoReviewHistory,
  receipt?: unknown,
  sessionId?: string,
): AutoReviewUserIntent {
  const revoked = restoreOrcaLeadRevocation(history);
  if (revoked !== undefined) return revoked;
  if (!canRestoreDelegatedContinuation(history, receipt, sessionId)) return '';
  return restoreAutoReviewUserIntent(history);
}
