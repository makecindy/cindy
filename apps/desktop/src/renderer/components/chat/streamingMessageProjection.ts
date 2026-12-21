import type { ChatMessage } from '@/lib/makerChatStore';
import {
  getSharedSingleIndexReplacement,
  recordSingleIndexReplacement,
} from '@/lib/streamingArrayLineage';
import type { HistoryReadingTail } from '@cindy/maker-shared/message-window';
import {
  groupWorkRuns,
  isCompletedAssistantMessage,
  type RenderItem,
  type WorkGroupChildItem,
} from './messageWorkGroups';

export interface MessageRenderProjection {
  items: RenderItem[];
  singleResultMap: Map<string, string>;
  readingTail?: HistoryReadingTail;
}

function sameFieldsExcept<T extends object>(previous: T, next: T, ignored: keyof T): boolean {
  let prevCount = 0;
  for (const key in previous) {
    if (!Object.prototype.hasOwnProperty.call(previous, key)) continue;
    prevCount++;
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
    if (key !== ignored && !Object.is(previous[key as keyof T], next[key as keyof T])) return false;
  }
  let nextCount = 0;
  for (const key in next) {
    if (Object.prototype.hasOwnProperty.call(next, key)) nextCount++;
  }
  return prevCount === nextCount;
}

function isStreamingTextOnlyMessagePair(before: ChatMessage, after: ChatMessage): boolean {
  if (before === after) return true;
  return (
    (before.role === 'assistant' || before.role === 'thinking') &&
    !before.systemCardType &&
    before.isStreaming === true &&
    after.isStreaming === true &&
    before.content.trim().length > 0 &&
    after.content.trim().length > 0 &&
    sameFieldsExcept(before, after, 'content')
  );
}

export function isStreamingTextOnlyUpdate(
  previous: readonly ChatMessage[],
  next: readonly ChatMessage[],
): boolean {
  if (previous === next) return true;
  if (previous.length === 0 || previous.length !== next.length) return false;
  const last = next.length - 1;
  const before = previous[last];
  const after = next[last];
  if (
    (before.role !== 'assistant' && before.role !== 'thinking') ||
    before.systemCardType ||
    before.isStreaming !== true ||
    after.isStreaming !== true ||
    !before.content.trim() ||
    !after.content.trim() ||
    !sameFieldsExcept(before, after, 'content')
  )
    return false;
  if (getSharedSingleIndexReplacement(previous, next) === last) return true;
  for (let index = 0; index < last; index++) {
    const beforeRow = previous[index];
    const afterRow = next[index];
    if (
      beforeRow !== afterRow &&
      (beforeRow.content !== afterRow.content || !sameFieldsExcept(beforeRow, afterRow, 'content'))
    )
      return false;
  }
  return true;
}

function isStreamableContentChangePair(beforeRow: ChatMessage, afterRow: ChatMessage): boolean {
  if (beforeRow === afterRow) return true;
  if (beforeRow.content === afterRow.content) {
    return sameFieldsExcept(beforeRow, afterRow, 'content');
  }
  const isStreamableText =
    (beforeRow.role === 'assistant' &&
      !beforeRow.systemCardType &&
      beforeRow.content.trim().length > 0 &&
      afterRow.content.trim().length > 0) ||
    beforeRow.role === 'thinking';
  return (
    isStreamableText &&
    beforeRow.isStreaming === true &&
    afterRow.isStreaming === true &&
    sameFieldsExcept(beforeRow, afterRow, 'content')
  );
}

export function isStreamingContentOnlyUpdate(
  previous: readonly ChatMessage[],
  next: readonly ChatMessage[],
): boolean {
  if (previous === next) return true;
  if (previous.length === 0 || previous.length !== next.length) return false;
  const sharedIndex = getSharedSingleIndexReplacement(previous, next);
  if (sharedIndex >= 0) {
    return isStreamableContentChangePair(previous[sharedIndex], next[sharedIndex]);
  }
  let changedIndex = -1;
  for (let index = next.length - 1; index >= 0; index--) {
    const beforeRow = previous[index];
    const afterRow = next[index];
    if (beforeRow === afterRow) continue;
    if (beforeRow.content === afterRow.content) {
      if (!sameFieldsExcept(beforeRow, afterRow, 'content')) return false;
      continue;
    }
    if (changedIndex !== -1) return false;
    if (!isStreamableContentChangePair(beforeRow, afterRow)) return false;
    changedIndex = index;
  }
  return true;
}

export function createMessageMetadataProjection() {
  let previous: ChatMessage[] | undefined;
  return (messages: ChatMessage[]): ChatMessage[] => {
    if (!previous || !isStreamingTextOnlyUpdate(previous, messages)) previous = messages;
    return previous;
  };
}

type TrailingItem = RenderItem | WorkGroupChildItem;

function isTrailingTextOnlyItemUpdate(before: TrailingItem, after: TrailingItem): boolean {
  if (before === after) return true;
  if (before.key !== after.key) return false;
  if (before.type === 'message' && after.type === 'message') {
    return isStreamingTextOnlyMessagePair(before.message, after.message);
  }
  if (before.type !== 'work_group' || after.type !== 'work_group') return false;
  const last = after.children.length - 1;
  return (
    last >= 0 &&
    before.children.length === after.children.length &&
    sameFieldsExcept(before, after, 'children') &&
    (getSharedSingleIndexReplacement(before.children, after.children) === last ||
      after.children.every((child, index) => index === last || child === before.children[index])) &&
    isTrailingTextOnlyItemUpdate(before.children[last], after.children[last])
  );
}

export function createRenderItemMetadataProjection() {
  let previous: RenderItem[] | undefined;
  return (items: RenderItem[]): RenderItem[] => {
    if (previous === items) return previous;
    const last = items.length - 1;
    const unchanged =
      previous !== undefined &&
      previous.length === items.length &&
      (last >= 0 && getSharedSingleIndexReplacement(previous, items) === last
        ? isTrailingTextOnlyItemUpdate(previous[last], items[last])
        : items.every((item, index) => {
            const before = previous![index];
            return (
              item === before ||
              (index === last && isTrailingTextOnlyItemUpdate(before, item))
            );
          }));
    if (!unchanged) previous = items;
    return previous!;
  };
}

function replaceTrailingItem<T extends TrailingItem>(
  list: readonly T[],
  before: TrailingItem,
  after: TrailingItem,
): T[] | null {
  const last = list.at(-1);
  if (!last) return null;
  let replacement: TrailingItem;
  if (last === before) {
    replacement = after;
  } else if (last.type === 'work_group') {
    const children = replaceTrailingItem(last.children, before, after);
    if (!children) return null;
    replacement = { ...last, children };
  } else {
    return null;
  }
  const copy = list.slice();
  copy[copy.length - 1] = replacement as T;
  recordSingleIndexReplacement(list, copy, copy.length - 1);
  return copy;
}

export function createStreamingMessageProjection() {
  let previous:
    | {
        messages: readonly ChatMessage[];
        dependencies: readonly unknown[];
        result: MessageRenderProjection;
      }
    | undefined;
  return (
    messages: readonly ChatMessage[],
    dependencies: readonly unknown[],
    build: () => MessageRenderProjection,
    allowTextReuse = true,
    alreadyGrouped = false,
  ): MessageRenderProjection => {
    let result: MessageRenderProjection | undefined;
    if (
      allowTextReuse &&
      previous &&
      previous.dependencies.length === dependencies.length &&
      dependencies.every((value, index) => Object.is(value, previous!.dependencies[index]))
    ) {
      if (previous.messages === messages) return previous.result;
      if (isStreamingTextOnlyUpdate(previous.messages, messages)) {
        const before = previous.messages[previous.messages.length - 1];
        const after = messages[messages.length - 1];
        const prevItems = previous.result.items;
        let index = -1;
        for (let i = prevItems.length - 1; i >= 0; i--) {
          const item = prevItems[i];
          if (
            item.type === 'message' &&
            (item.message === before ||
              (item.message.clientId === before.clientId &&
                item.message.role === 'assistant' &&
                item.message.content === before.content &&
                item.message.isStreaming === true &&
                !isCompletedAssistantMessage(item.message)))
          ) {
            index = i;
            break;
          }
        }
        if (index >= 0 && (!alreadyGrouped || index === prevItems.length - 1)) {
          const items = prevItems.slice();
          const item = items[index] as Extract<RenderItem, { type: 'message' }>;
          items[index] = {
            ...item,
            message: item.message === before ? after : { ...item.message, content: after.content },
          };
          recordSingleIndexReplacement(prevItems, items, index);
          result = { ...previous.result, items };
        }
      }
    }
    result ??= build();
    previous = { messages, dependencies: [...dependencies], result };
    return result;
  };
}

export function createWorkGroupProjection() {
  let previous = new Map<string, Extract<RenderItem, { type: 'work_group' }>>();
  let previousBatches = new Map<string, Extract<RenderItem, { type: 'subagent_batch' }>>();
  return (items: RenderItem[]): RenderItem[] => {
    const next = new Map<string, Extract<RenderItem, { type: 'work_group' }>>();
    const nextBatches = new Map<string, Extract<RenderItem, { type: 'subagent_batch' }>>();
    const reuse = (item: RenderItem): RenderItem => {
      if (item.type === 'subagent_batch') {
        const old = previousBatches.get(item.key);
        const unchanged =
          old &&
          old.items.length === item.items.length &&
          item.items.every((child, index) => child === old.items[index]);
        const result = unchanged ? old : item;
        nextBatches.set(item.key, result);
        return result;
      }
      if (item.type !== 'work_group') return item;
      const children = item.children.map((child) => reuse(child) as typeof child);
      const old = previous.get(item.key);
      const unchanged =
        old &&
        sameFieldsExcept(old, item, 'children') &&
        old.children.length === children.length &&
        children.every((child, index) => child === old.children[index]);
      const result = unchanged ? old : { ...item, children };
      next.set(item.key, result);
      return result;
    };
    const result = items.map(reuse);
    previous = next;
    previousBatches = nextBatches;
    return result;
  };
}

export function createStreamingWorkGroupProjection(group = groupWorkRuns) {
  const reuseGroups = createWorkGroupProjection();
  let previous:
    | { items: RenderItem[]; streaming: boolean; alreadyGrouped: boolean; result: RenderItem[] }
    | undefined;
  return (items: RenderItem[], streaming: boolean, alreadyGrouped = false): RenderItem[] => {
    let result: RenderItem[] | undefined;
    if (
      previous &&
      previous.streaming === streaming &&
      previous.alreadyGrouped === alreadyGrouped
    ) {
      if (previous.items === items) return previous.result;
      const last = items.length - 1;
      const before = previous.items.at(-1);
      const after = items.at(-1);
      if (
        streaming &&
        !alreadyGrouped &&
        last >= 0 &&
        before?.type === 'message' &&
        after?.type === 'message' &&
        before.key === after.key &&
        !isCompletedAssistantMessage(before.message) &&
        isStreamingTextOnlyMessagePair(before.message, after.message) &&
        previous.items.length === items.length &&
        (getSharedSingleIndexReplacement(previous.items, items) === last ||
          items.every((item, index) => index === last || item === previous!.items[index]))
      ) {
        if (previous.result.at(-1) === before) {
          result = previous.result.slice();
          result[result.length - 1] = after;
          recordSingleIndexReplacement(previous.result, result, result.length - 1);
        } else if (before.message.role === 'thinking') {
          result = replaceTrailingItem(previous.result, before, after) ?? undefined;
        }
      }
    }
    result ??= reuseGroups(alreadyGrouped ? items : group(items, streaming));
    previous = { items, streaming, alreadyGrouped, result };
    return result;
  };
}
