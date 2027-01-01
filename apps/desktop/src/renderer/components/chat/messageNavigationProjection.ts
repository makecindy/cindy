import type { ChatMessage } from '@/lib/makerChatStore';
import { placeAnsweredAskUserMessages } from './askUserMessagePlacement';
import { deriveNavRailEntries, type NavRailEntry } from './messageNavRailModel';
import { isStreamingTextOnlyUpdate } from './streamingMessageProjection';

const SENDER_FIELDS = ['sourceDevice', 'sourcePlugin', 'automationOrigin', 'hookSource', 'sharedAuthorName', 'sharedAuthorAccountId', 'createdAt'] as const;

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
      entry.isAnswer !== next.isAnswer ||
      entry.responderName !== next.responderName ||
      entry.attachmentsOnly !== next.attachmentsOnly ||
      entry.answerExcerpt !== next.answerExcerpt
    ) {
      return false;
    }
  }
  return true;
}

function navigationTail(messages: readonly ChatMessage[], start: number): ChatMessage[] {
  const tail: ChatMessage[] = [];
  for (let index = start; index < messages.length; index++) {
    const row = messages[index];
    if (
      index !== messages.length - 1 &&
      (row.role === 'tool_use' || row.role === 'tool_result' || row.role === 'thinking')
    ) continue;
    tail.push(row);
  }
  return tail;
}

export function createMessageNavigationProjection(derive = deriveNavRailEntries) {
  const empty: NavRailEntry[] = [];
  let previous:
    | {
        messages: readonly ChatMessage[];
        entries: NavRailEntry[];
        tail: readonly ChatMessage[];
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
      const lastMessage = messages[messages.length - 1];
      if (derive === deriveNavRailEntries && lastMessage.role === 'thinking') {
        previous = { ...previous, messages };
        return previous.entries;
      }
      const tail = [...previous.tail.slice(0, -1), lastMessage];
      const tailEntries = derive(tail);
      const entries = sameTailEntries(previous.entries, previous.prefixCount, tailEntries)
        ? previous.entries
        : [...previous.entries.slice(0, previous.prefixCount), ...tailEntries];
      previous = { ...previous, messages, entries, tail };
      return entries;
    }
    const ordered = placeAnsweredAskUserMessages(messages);
    const tailStart = Math.max(
      0,
      ordered.findLastIndex((row) => row.role === 'user' && row.delivery !== 'steer'),
    );
    const entries = derive(ordered);
    const tail = navigationTail(ordered, tailStart);
    const tailIds = new Set(tail.map((row) => row.clientId));
    const prefixCount = entries.findIndex((entry) => tailIds.has(entry.id));
    const tailEntryStart = prefixCount < 0 ? entries.length : prefixCount;
    const canProjectTail = tailStart === 0 || sameTailEntries(entries, tailEntryStart, derive(tail));
    previous = {
      messages,
      entries,
      tail: canProjectTail ? tail : navigationTail(ordered, 0),
      prefixCount: canProjectTail ? tailEntryStart : 0,
    };
    return entries;
  };
}
