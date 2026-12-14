import { AUTO_REVIEW_LEAD_REVOKED, createAutoReviewIntentProjection, type AutoReviewHistoryMessage, type OrcaLeadRevocation } from '@cindy/maker-shared/auto-review-intent';
import { AUTO_REVIEW_DELEGATED_CONTINUATION, AUTO_REVIEW_SOURCE_CONTENT, AUTO_REVIEW_USER_INTENT, MAIN_OWNED_SEND_CONTEXT } from '@cindy/maker-core';
import type { AutoReviewUserIntent, SendOptions, UserMessage } from '@cindy/maker-core';
import { joinChatQuoteTextSegments, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import { projectPersistedAgentFacingUserText, readAgentInputReferences } from '@cindy/maker-shared/agent-input-projection';

export { AUTO_REVIEW_DELEGATED_CONTINUATION };

export type { AutoReviewHistoryMessage } from '@cindy/maker-shared/auto-review-intent';
export type AutoReviewHistory =
  | readonly AutoReviewHistoryMessage[]
  | { messages: readonly AutoReviewHistoryMessage[]; complete: boolean; orcaLeadRevocation?: OrcaLeadRevocation };
const intentProjection = createAutoReviewIntentProjection();
export async function restoreAutoReviewSteerIntent(
  content: string | ReadonlyArray<{ type: string; [key: string]: unknown }>,
  options: SendOptions & { sharedTaskAuthor?: unknown },
  readHistory: () => Promise<AutoReviewHistory>,
): Promise<AutoReviewUserIntent | undefined> {
  options.signal?.throwIfAborted();
  if (options.sharedTaskAuthor !== undefined) return '';
  if (options[AUTO_REVIEW_USER_INTENT] !== undefined) return options[AUTO_REVIEW_USER_INTENT];
  const context = options[MAIN_OWNED_SEND_CONTEXT];
  if (context && context.origin.kind !== 'desktop') return undefined;
  if (options[AUTO_REVIEW_DELEGATED_CONTINUATION]) {
    const history = await readHistory();
    options.signal?.throwIfAborted();
    return restoreDelegatedAutoReviewIntent(history);
  }
  const text = options[AUTO_REVIEW_SOURCE_CONTENT] ?? context?.rawChannelText;
  if (typeof text !== 'string') return undefined;
  const history = await readHistory().catch(() => []);
  options.signal?.throwIfAborted();
  return restoreAutoReviewUserIntent(history, {
    clientId: '', authoredText: text,
    content: typeof content === 'string' || content.every((block) => block.type === 'text')
      ? { text } : [],
  });
}

export const readAutoReviewUserText = intentProjection.readText;

export function currentAutoReviewResourceIntent(
  content: unknown,
  source: UserMessage['content'],
): string {
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return '';
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return '';
  const value = content as Record<string, unknown>;
  if (typeof value.text !== 'string') return '';
  const wireText =
    typeof source === 'string'
      ? source
      : source
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n');
  if (value.text !== wireText && projectPersistedAgentFacingUserText(content) !== wireText) return '';
  const references = readAgentInputReferences(value.agentReferences, value.text);
  if (Array.isArray(value.agentReferences) && references.length !== value.agentReferences.length) return '';
  const parts: string[] = [];
  let cursor = 0;
  for (const reference of references) {
    parts.push(value.text.slice(cursor, reference.start));
    cursor = reference.end;
  }
  parts.push(value.text.slice(cursor));
  const textOutsideReferences = parts.join('');
  const segments = value.quotesEncoded === true ? parseChatQuoteSegments(textOutsideReferences) : undefined;
  const authoredText = segments ? joinChatQuoteTextSegments(segments) : textOutsideReferences;
  if ((references.length > 0 || segments?.some(segment => segment.kind === 'quote')) &&
      authoredText.split(/\r?\n/).every(line => /^[ \t]*(?:[-+*•]|[1-9]\d*[.)、])?[ \t]*$/.test(line))) return '';
  return authoredText;
}

export function restoreAutoReviewUserIntent(
  history: AutoReviewHistory, current?: Parameters<typeof intentProjection.restore>[1],
) {
  if (!('messages' in history)) return intentProjection.restore(history, current);
  return intentProjection.withOmission(intentProjection.restore(history.messages, current), !history.complete);
}

export function restoreDelegatedAutoReviewIntent(history: AutoReviewHistory): AutoReviewUserIntent {
  if ('messages' in history && history.orcaLeadRevocation) {
    return { earlierUserMessages: [], currentUserMessage: '', [AUTO_REVIEW_LEAD_REVOKED]: history.orcaLeadRevocation };
  }
  return restoreAutoReviewUserIntent(history);
}
