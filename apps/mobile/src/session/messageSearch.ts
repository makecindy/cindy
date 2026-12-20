import {
  findMessageSearchHits,
  findTextSearchHit,
  type MessageSearchHit,
  type MessageSearchMessageLike,
} from '@cindy/maker-shared/message-search';
import type {
  MobileMessageRenderItem,
  MobileSubagentGroupItem,
  MobileWorkChildItem,
} from '@/session/messageRenderModel';

export {
  nextMessageSearchIndex,
  normalizeMessageSearchIndex,
  type MessageSearchHit as MobileMessageSearchHit,
} from '@cindy/maker-shared/message-search';

type MobileAgentTaskSearchItem = Extract<
  MobileMessageRenderItem | MobileWorkChildItem,
  { type: 'agent_task' }
>;

const searchHaystacks = new WeakMap<object, string>();

export function findMobileMessageSearchHits(
  items: readonly MobileMessageRenderItem[],
  query: string,
): MessageSearchHit[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return [];
  const hits: MessageSearchHit[] = [];
  for (const item of items) {
    const hit = searchMobileItem(item, normalizedQuery, query);
    if (hit) hits.push(hit);
  }
  return hits;
}

function searchMobileItem(
  item: MobileMessageRenderItem,
  normalizedQuery: string,
  query: string,
): MessageSearchHit | null {
  if (item.type === 'fork_origin' || item.type === 'bot_started_tasks' || item.type === 'pending_send') {
    return null;
  }
  if (item.type === 'subagent_group') return searchSubagentGroup(item, normalizedQuery, query);
  if (!searchHaystack(item).includes(normalizedQuery)) return null;
  return findMessageSearchHits([item], query)[0] ?? null;
}

function searchHaystack(item: MobileMessageRenderItem | MobileWorkChildItem): string {
  switch (item.type) {
    case 'message':
      return cachedSearchHaystack(item.message, () => buildMessageSearchText(item.message));
    case 'thinking':
      return cachedSearchHaystack(item, () => normalizeSearchText(`思考 ${item.message.body}`));
    case 'tool_group':
      return cachedSearchHaystack(item, () => item.tools
        .map((tool) => cachedSearchHaystack(tool, () => buildMessageSearchText(tool)))
        .filter(Boolean)
        .join(' '));
    case 'todo':
      return cachedSearchHaystack(item, () => normalizeSearchText(
        item.todos.map((todo) => `${todo.status} ${todo.content} ${todo.activeForm ?? ''}`).join('\n'),
      ));
    case 'agent_task':
      return cachedSearchHaystack(item, () => normalizeSearchText(agentTaskSearchText(item)));
    case 'tool_media':
    case 'subagent_group':
    case 'fork_origin':
    case 'bot_started_tasks':
    case 'pending_send':
      return '';
    default:
      return cachedSearchHaystack(item, () => item.children
        .map((child) => searchHaystack(child))
        .filter(Boolean)
        .join(' '));
  }
}

function cachedSearchHaystack(key: object, build: () => string): string {
  const cached = searchHaystacks.get(key);
  if (cached !== undefined) return cached;
  const haystack = build();
  searchHaystacks.set(key, haystack);
  return haystack;
}

function buildMessageSearchText(message: MessageSearchMessageLike): string {
  const attachmentText = message.attachments
    ?.map((attachment) => [
      attachment.name,
      attachment.path,
      attachment.uri,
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
  return normalizeSearchText([
    message.label,
    message.body,
    message.secondaryBody,
    attachmentText,
    mediaText,
    diffText,
    systemCardText,
  ].filter(Boolean).join('\n'));
}

function agentTaskSearchText(item: MobileAgentTaskSearchItem): string {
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
  return [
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
}

function searchSubagentGroup(
  group: MobileSubagentGroupItem,
  normalizedQuery: string,
  query: string,
): MessageSearchHit | null {
  for (const child of group.childItems) {
    const hit = searchMobileItem(child, normalizedQuery, query);
    if (hit) return { ...hit, itemKey: group.key };
  }

  if (group.summary) {
    const summaryHit = findTextSearchHit(
      {
        itemKey: group.key,
        sourceKey: group.key,
        label: group.header.subagentType ?? 'subagent',
        text: group.summary,
      },
      query,
    );
    if (summaryHit) return summaryHit;
  }

  if (group.header.description) {
    const headerHit = findTextSearchHit(
      {
        itemKey: group.key,
        sourceKey: group.key,
        label: group.header.subagentType ?? 'subagent',
        text: group.header.description,
      },
      query,
    );
    if (headerHit) return headerHit;
  }

  return null;
}

function normalizeSearchText(value: string): string {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ς/g, 'σ');
}
