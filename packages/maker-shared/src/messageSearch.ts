import type {
  MessageRenderItem,
  MessageRenderNormalizedMessage,
  MessageRenderToolGroupItem,
  MessageRenderWorkChildItem,
} from './messageRender';

export interface MessageSearchAttachmentLike {
  name?: string;
  path?: string;
  uri?: string;
  mimeType?: string;
}

export interface MessageSearchMediaLike {
  kind?: string;
  title?: string;
  url?: string;
}

export interface MessageSearchDiffLike {
  filePath?: string;
  segments?: Array<{
    label?: string;
    oldString?: string;
    newString?: string;
  }>;
}

export type MessageSearchMessageLike = MessageRenderNormalizedMessage & {
  attachments?: readonly MessageSearchAttachmentLike[];
  diff?: MessageSearchDiffLike;
  media?: readonly MessageSearchMediaLike[];
  systemCardData?: Record<string, unknown>;
};

export interface MessageSearchHit {
  itemKey: string;
  sourceKey: string;
  label: string;
  preview: string;
}

export function findMessageSearchHits<TMessage extends MessageSearchMessageLike>(
  items: readonly MessageRenderItem<TMessage>[],
  query: string,
): MessageSearchHit[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return [];

  const hits: MessageSearchHit[] = [];
  for (const item of items) {
    const hit = searchItem(item, item.key, normalizedQuery);
    if (hit) hits.push(hit);
  }
  return hits;
}

export function findTextSearchHit(
  params: { itemKey: string; sourceKey: string; label: string; text: string },
  query: string,
): MessageSearchHit | null {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return null;
  return searchTextBlock({ ...params, normalizedQuery });
}

export function normalizeMessageSearchIndex(
  hitCount: number,
  currentIndex: number,
): number {
  if (hitCount <= 0) return -1;
  if (!Number.isFinite(currentIndex) || currentIndex < 0) return 0;
  if (currentIndex >= hitCount) return hitCount - 1;
  return currentIndex;
}

export function nextMessageSearchIndex(
  hitCount: number,
  currentIndex: number,
  direction: 'previous' | 'next',
): number {
  if (hitCount <= 0) return -1;
  if (!Number.isFinite(currentIndex) || currentIndex < 0) {
    return direction === 'previous' ? hitCount - 1 : 0;
  }
  const normalized = normalizeMessageSearchIndex(hitCount, currentIndex);
  if (direction === 'previous') return (normalized - 1 + hitCount) % hitCount;
  return (normalized + 1) % hitCount;
}

function searchItem<TMessage extends MessageSearchMessageLike>(
  item: MessageRenderItem<TMessage> | MessageRenderWorkChildItem<TMessage>,
  itemKey: string,
  normalizedQuery: string,
): MessageSearchHit | null {
  if (item.type === 'message') {
    return searchMessage(item.message, itemKey, normalizedQuery);
  }
  if (item.type === 'thinking') {
    return searchTextBlock({
      itemKey,
      sourceKey: item.key,
      label: 'thinking',
      text: `思考 ${item.message.body}`,
      normalizedQuery,
    });
  }
  if (item.type === 'tool_group') {
    return searchToolGroup(item, itemKey, normalizedQuery);
  }
  if (item.type === 'todo') {
    return searchTextBlock({
      itemKey,
      sourceKey: item.key,
      label: 'todo',
      text: item.todos.map((todo) => `${todo.status} ${todo.content} ${todo.activeForm ?? ''}`).join('\n'),
      normalizedQuery,
    });
  }
  if (item.type === 'agent_task') {
    const update = item.update;
    const content = item.toolCall?.source.content;
    const input = content && typeof content === 'object' && !Array.isArray(content)
      ? (content as Record<string, unknown>).input
      : undefined;
    const inputRecord = input && typeof input === 'object' && !Array.isArray(input)
      ? input as Record<string, unknown>
      : undefined;
    const inputText = inputRecord
      ? (['description', 'prompt', 'task', 'name'] as const)
          .map((key) => inputRecord[key])
          .filter((value): value is string => typeof value === 'string')
      : [];
    const text = [
      update?.title,
      update?.description,
      update?.summary,
      update?.lastToolName,
      update?.outputFile,
      item.toolCall?.label,
      item.toolCall?.body,
      item.toolCall?.secondaryBody,
      ...inputText,
    ].filter(Boolean).join('\n');
    return searchTextBlock({
      itemKey,
      sourceKey: item.key,
      label: 'agent_task',
      text,
      normalizedQuery,
    });
  }
  if (item.type === 'tool_media') return null;
  for (const child of item.children) {
    const hit = searchItem(child, itemKey, normalizedQuery);
    if (hit) return hit;
  }
  return null;
}

function searchToolGroup<TMessage extends MessageSearchMessageLike>(
  item: MessageRenderToolGroupItem<TMessage>,
  itemKey: string,
  normalizedQuery: string,
): MessageSearchHit | null {
  for (const tool of item.tools) {
    const hit = searchMessage(tool, itemKey, normalizedQuery);
    if (hit) return hit;
  }
  return null;
}

function searchMessage<TMessage extends MessageSearchMessageLike>(
  message: TMessage,
  itemKey: string,
  normalizedQuery: string,
): MessageSearchHit | null {
  const attachmentText = message.attachments
    ?.map((attachment) => [
      attachment.name,
      attachment.path,
      attachment.uri && !/^data:/i.test(attachment.uri) ? attachment.uri : undefined,
      attachment.mimeType,
    ].filter(Boolean).join(' '))
    .join('\n') ?? '';
  const mediaText = message.media
    ?.map((media) => [media.kind, media.title, media.url].filter(Boolean).join(' '))
    .join('\n') ?? '';
  const diffText = message.diff
    ? [
      message.diff.filePath,
      ...(message.diff.segments ?? []).flatMap((segment) => [
        segment.label,
        segment.oldString,
        segment.newString,
      ]),
    ].filter(Boolean).join('\n')
    : '';
  const systemCardText = message.systemCardData
    ? JSON.stringify(message.systemCardData)
    : '';

  return searchTextBlock({
    itemKey,
    sourceKey: message.key,
    label: message.label || message.kind,
    text: [
      message.label,
      message.body,
      message.secondaryBody,
      attachmentText,
      mediaText,
      diffText,
      systemCardText,
    ].filter(Boolean).join('\n'),
    normalizedQuery,
  });
}

function searchTextBlock({
  itemKey,
  sourceKey,
  label,
  normalizedQuery,
  text,
}: {
  itemKey: string;
  sourceKey: string;
  label: string;
  normalizedQuery: string;
  text: string;
}): MessageSearchHit | null {
  const normalizedText = normalizeSearchText(text);
  const matchIndex = normalizedText.indexOf(normalizedQuery);
  if (matchIndex < 0) return null;
  return {
    itemKey,
    sourceKey,
    label,
    preview: buildSearchPreview(text, normalizedQuery),
  };
}

function buildSearchPreview(text: string, normalizedQuery: string): string {
  const compact = text.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  const normalizedText = normalizeSearchText(compact);
  const index = normalizedText.indexOf(normalizedQuery);
  if (index < 0) return compact.slice(0, 88);
  let matchStart = index;
  let matchEnd = index + normalizedQuery.length;
  if (normalizedText.length !== compact.length) {
    [matchStart, matchEnd] = mapNormalizedRangeToOriginal(compact, index, normalizedQuery.length);
  }
  const start = Math.max(0, matchStart - 32);
  let end = Math.min(compact.length, matchEnd + 48);
  if (
    end < compact.length &&
    isHighSurrogate(compact.charCodeAt(end - 1)) &&
    isLowSurrogate(compact.charCodeAt(end))
  ) {
    end += 1;
  }
  const suffix = end < compact.length ? '...' : '';
  const safeStart = start > 0 &&
    isLowSurrogate(compact.charCodeAt(start)) &&
    isHighSurrogate(compact.charCodeAt(start - 1))
    ? start - 1
    : start;
  return `${safeStart > 0 ? '...' : ''}${compact.slice(safeStart, end)}${suffix}`;
}

function mapNormalizedRangeToOriginal(text: string, start: number, length: number): [number, number] {
  const end = start + length;
  let sourceIndex = 0;
  let normalizedIndex = 0;
  let sourceStart = -1;
  let sourceEnd = -1;
  while (sourceIndex < text.length && normalizedIndex < end) {
    const codePoint = text.codePointAt(sourceIndex)!;
    const sourceLength = codePoint > 0xffff ? 2 : 1;
    const lowered = String.fromCodePoint(codePoint).toLowerCase();
    const normalizedEnd = normalizedIndex + lowered.length;
    if (normalizedIndex < end && normalizedEnd > start) {
      if (sourceStart < 0) sourceStart = sourceIndex;
      sourceEnd = sourceIndex + sourceLength;
    }
    sourceIndex += sourceLength;
    normalizedIndex = normalizedEnd;
  }
  return [sourceStart, sourceEnd];
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}

function normalizeSearchText(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ς/g, 'σ');
}

export { decodeForwardedRequest } from './forwardedRequestDisplay.js';
export { answeredQuestionPreview, clipPreviewText, isOwnQuestion, isOwnImSender, isFeishuIm, paragraphsAsText, parseOrcaCommunicationContent, resolveUserDisplayText, promptPreviewLine, NAV_RAIL_PROMPT_MAX_CHARS } from './questionPreview.js';
export type { OrcaCommunicationContent, UserDisplayTextSource } from './questionPreview.js';
