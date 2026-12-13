import type { ChatMessage } from '@/lib/makerChatStore';
import { deriveNavRailEntries, type NavRailEntry } from './messageNavRailModel';
import { isStreamingTextOnlyUpdate } from './streamingMessageProjection';

const SENDER_FIELDS = ['sourceDevice', 'sourcePlugin', 'automationOrigin', 'hookSource', 'sharedAuthorName', 'createdAt'] as const;

function sameSender(before: NavRailEntry, after: NavRailEntry): boolean {
  return before.isOwn === after.isOwn
    && before.orcaSource === after.orcaSource
    && SENDER_FIELDS.every((field) => before.sender[field] === after.sender[field]);
}

function sameTailEntries(
  before: readonly NavRailEntry[],
  prefixCount: number,
  after: readonly NavRailEntry[],
): boolean {
  if (before.length - prefixCount !== after.length) return false;
  for (let index = 0; index < after.length; index++) {
    const entry = before[prefixCount + index];
    const next = after[index];
    if (
      entry.id !== next.id ||
      !sameSender(entry, next) ||
      entry.preview !== next.preview ||
      entry.isAutomation !== next.isAutomation ||
      entry.attachmentsOnly !== next.attachmentsOnly ||
      entry.answerExcerpt !== next.answerExcerpt
    ) {
      return false;
    }
  }
  return true;
}

export function createMessageNavigationProjection(derive = deriveNavRailEntries) {
  const empty: NavRailEntry[] = [];
  let previous:
    | {
        messages: readonly ChatMessage[];
        entries: NavRailEntry[];
        tailStart: number;
        prefixCount: number;
      }
    | undefined;
  return (messages: readonly ChatMessage[], enabled: boolean): NavRailEntry[] => {
    if (!enabled) {
      previous = undefined;
      return empty;
    }
    if (previous?.messages === messages) return previous.entries;
    if (previous && isStreamingTextOnlyUpdate(previous.messages, messages)) {
      if (derive === deriveNavRailEntries && messages[messages.length - 1].role === 'thinking') {
        previous = { ...previous, messages };
        return previous.entries;
      }
      const tail = derive(messages.slice(previous.tailStart));
      const entries = sameTailEntries(previous.entries, previous.prefixCount, tail)
        ? previous.entries
        : [...previous.entries.slice(0, previous.prefixCount), ...tail];
      previous = { ...previous, messages, entries };
      return entries;
    }
    const tailStart = Math.max(
      0,
      messages.findLastIndex((row) => row.role === 'user' && row.delivery !== 'steer'),
    );
    const entries = derive(messages);
    const tailCount = tailStart === 0 ? entries.length : derive(messages.slice(tailStart)).length;
    previous = { messages, entries, tailStart, prefixCount: entries.length - tailCount };
    return entries;
  };
}
