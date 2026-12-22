import type { ComposerHistoryEntry } from '@/lib/composerQuoteDocument';

export type ComposerHistoryMessage = {
  role: string;
  content: string;
  quotesEncoded?: boolean;
};

export type ComposerHistoryProjection = {
  messages: readonly ComposerHistoryMessage[] | undefined;
  entries: ComposerHistoryEntry[];
};

export function projectComposerHistory(
  messages: readonly ComposerHistoryMessage[] | undefined,
  previous: ComposerHistoryProjection,
): ComposerHistoryProjection {
  if (messages === previous.messages) return previous;
  return { messages, entries: deriveStableComposerHistory(messages, previous.entries) };
}

export function deriveStableComposerHistory(
  messages: readonly ComposerHistoryMessage[] | undefined,
  previous: ComposerHistoryEntry[],
): ComposerHistoryEntry[] {
  const next = (messages ?? [])
    .filter((message) => message.role === 'user' && message.content.trim())
    .map((message): ComposerHistoryEntry => ({
      content: message.content,
      ...(message.quotesEncoded === true ? { quotesEncoded: true } : {}),
    }))
    .reverse();

  if (
    next.length === previous.length &&
    next.every(
      (entry, index) =>
        entry.content === previous[index]?.content &&
        entry.quotesEncoded === previous[index]?.quotesEncoded,
    )
  ) {
    return previous;
  }
  return next;
}
