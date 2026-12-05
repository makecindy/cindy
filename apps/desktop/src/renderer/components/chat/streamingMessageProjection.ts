import type { ChatMessage } from '@/lib/makerChatStore';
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
  const keys = Object.keys(previous) as (keyof T)[];
  return (
    keys.length === Object.keys(next).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(next, key) &&
        (key === ignored || Object.is(previous[key], next[key])),
    )
  );
}

/**
 * Only a nonempty, plain streaming answer or streaming thinking block may
 * bypass content-dependent history work.
 *
 * Thinking text is display-only: render-item building, work-run grouping and
 * every metadata consumer read a thinking row's role, ids and timestamps, never
 * its content (unlike answer text, whose length and structure decide delivery
 * prose). Extended-thinking / reasoning streams flush every 32ms for long
 * stretches, so excluding them rebuilt the whole history on every flush.
 */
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
  // HistoryView normalizes live rows into fresh objects. Equal shallow fields
  // still describe the same immutable row; any metadata/content change rebuilds.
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

/**
 * Shell-level metadata guard: returns true when ONLY a streaming assistant or
 * thinking message's text content grew, with all message identities, roles,
 * counts, and non-content fields unchanged.
 */
export function isStreamingContentOnlyUpdate(
  previous: readonly ChatMessage[],
  next: readonly ChatMessage[],
): boolean {
  if (previous === next) return true;
  if (previous.length === 0 || previous.length !== next.length) return false;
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
    const isStreamableText =
      (beforeRow.role === 'assistant' && !beforeRow.systemCardType && beforeRow.content.trim().length > 0 && afterRow.content.trim().length > 0) ||
      beforeRow.role === 'thinking';
    if (
      !isStreamableText ||
      beforeRow.isStreaming !== true ||
      afterRow.isStreaming !== true ||
      !sameFieldsExcept(beforeRow, afterRow, 'content')
    ) {
      return false;
    }
    changedIndex = index;
  }
  return true;
}

/** For metadata-only consumers. Never use this snapshot to display or copy answer text. */
export function createMessageMetadataProjection() {
  let previous: ChatMessage[] | undefined;
  return (messages: ChatMessage[]): ChatMessage[] => {
    if (!previous || !isStreamingTextOnlyUpdate(previous, messages)) previous = messages;
    return previous;
  };
}

type TrailingItem = RenderItem | WorkGroupChildItem;

/**
 * True when `after` differs from `before` only by streaming text in its last
 * row: the row itself, or the last row of the trailing work-group chain (a
 * streaming thinking block sits inside the active work group).
 */
function isTrailingTextOnlyItemUpdate(before: TrailingItem, after: TrailingItem): boolean {
  if (before === after) return true;
  if (before.key !== after.key) return false;
  if (before.type === 'message' && after.type === 'message') {
    return isStreamingTextOnlyUpdate([before.message], [after.message]);
  }
  if (before.type !== 'work_group' || after.type !== 'work_group') return false;
  const last = after.children.length - 1;
  return (
    last >= 0 &&
    before.children.length === after.children.length &&
    sameFieldsExcept(before, after, 'children') &&
    after.children.every((child, index) => index === last || child === before.children[index]) &&
    isTrailingTextOnlyItemUpdate(before.children[last], after.children[last])
  );
}

/** Metadata-only render-item consumers (gallery membership and user navigation).
 * Never feed this snapshot to text rendering, copy, search or answer previews.
 */
export function createRenderItemMetadataProjection() {
  let previous: RenderItem[] | undefined;
  return (items: RenderItem[]): RenderItem[] => {
    const unchanged =
      previous &&
      previous.length === items.length &&
      items.every((item, index) => {
        const before = previous![index];
        return (
          item === before ||
          (index === items.length - 1 && isTrailingTextOnlyItemUpdate(before, item))
        );
      });
    if (!unchanged) previous = items;
    return previous!;
  };
}

/**
 * Replace `before` with `after` at the end of the trailing work-group chain,
 * copying only the groups on that path. Returns null when `before` is not the
 * trailing row (the caller then regroups from scratch).
 */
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
  return copy;
}

/** A view owns this projection; no session data survives its unmount. */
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
        const index = previous.result.items.findIndex(
          (item) =>
            item.type === 'message' &&
            (item.message === before ||
              (item.message.clientId === before.clientId &&
                item.message.role === 'assistant' &&
                item.message.content === before.content &&
                item.message.isStreaming === true &&
                !isCompletedAssistantMessage(item.message))),
        );
        // Hidden/subagent rows and special projections must still go through the full builder.
        if (index >= 0 && (!alreadyGrouped || index === previous.result.items.length - 1)) {
          const items = previous.result.items.slice();
          const item = items[index] as Extract<RenderItem, { type: 'message' }>;
          // A history row owns ordering metadata (notably createdAt). Live
          // normalization may have a provisional timestamp: update only text.
          items[index] = {
            ...item,
            message: item.message === before ? after : { ...item.message, content: after.content },
          };
          result = { ...previous.result, items };
        }
      }
    }
    result ??= build();
    previous = { messages, dependencies: [...dependencies], result };
    return result;
  };
}

/** Preserve unchanged work groups between successive projections of one view. */
export function createWorkGroupProjection() {
  let previous = new Map<string, Extract<RenderItem, { type: 'work_group' }>>();
  return (items: RenderItem[]): RenderItem[] => {
    const next = new Map<string, Extract<RenderItem, { type: 'work_group' }>>();
    const reuse = (item: RenderItem): RenderItem => {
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
    previous = next; // Drop removed/prepended-away groups; this is not an unbounded key cache.
    return result;
  };
}

/**
 * Plain active-tail text cannot change the activity runs before it. Reuse the
 * already grouped history instead of rebuilding timestamps and nested wrappers.
 * Only the last standalone, unsealed answer qualifies: earlier answers can cross
 * delivery-prose thresholds and change which completed groups remain visible.
 * A streaming thinking tail may also sit at the end of the active work group:
 * grouping never reads thinking text, so only that group's last child changes.
 */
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
      const before = previous.items.at(-1);
      const after = items.at(-1);
      if (
        streaming &&
        !alreadyGrouped &&
        before?.type === 'message' &&
        after?.type === 'message' &&
        before.key === after.key &&
        !isCompletedAssistantMessage(before.message) &&
        isStreamingTextOnlyUpdate([before.message], [after.message]) &&
        previous.items.length === items.length &&
        items.every((item, index) => index === items.length - 1 || item === previous!.items[index])
      ) {
        if (previous.result.at(-1) === before) {
          result = previous.result.slice();
          result[result.length - 1] = after;
        } else if (before.message.role === 'thinking') {
          // Answer text inside a group stays excluded: its length decides delivery prose.
          result = replaceTrailingItem(previous.result, before, after) ?? undefined;
        }
      }
    }
    result ??= reuseGroups(alreadyGrouped ? items : group(items, streaming));
    previous = { items, streaming, alreadyGrouped, result };
    return result;
  };
}
