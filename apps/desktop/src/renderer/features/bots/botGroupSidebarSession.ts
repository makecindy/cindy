import type { TFunction } from 'i18next';
import {
  BOT_GROUP_BOT_BROADCAST_LABELS,
  BOT_GROUP_BROADCAST_MENTION_LABELS,
  stripLeadingBotGroupMentions,
  type BotGroupMentionMember,
} from '@cindy/maker-shared/botGroupMentions';
import {
  chatGroupOwnedCompanionLabels,
  formatBotGroupThreadRootTitle,
  type BotGroupThreadFilter,
} from '@cindy/maker-shared/botGroupPresentation';
import {
  botGroupOwnWords,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupThreadRootKind,
  type BotGroupThreadSummary,
} from '../../../shared/botGroupChat';
import { botGroupMemberBaseName, botGroupMemberDisplayName } from './BotGroupTimelineModel';

export const BOT_GROUP_SIDEBAR_SESSION_PREFIX = 'bot-group:';

export function botGroupSidebarSessionId(groupId: string): string {
  return `${BOT_GROUP_SIDEBAR_SESSION_PREFIX}${groupId}`;
}

export function isBotGroupSidebarSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith(BOT_GROUP_SIDEBAR_SESSION_PREFIX);
}

export function groupIdFromBotGroupSidebarSessionId(
  sessionId: string | null | undefined,
): string | null {
  if (!isBotGroupSidebarSessionId(sessionId)) return null;
  const id = sessionId!.slice(BOT_GROUP_SIDEBAR_SESSION_PREFIX.length);
  return id || null;
}

export interface GroupThreadTabState {
  groupId: string;
  rootId: string;
  title?: string;
  focusMessageId?: string;
  focusNonce?: number;
  focusMentionNonce?: number;
  focusReadingIntent?: number;
}

export interface GroupThreadListTabState {
  groupId: string;
  filter?: BotGroupThreadFilter;
}

export interface DmThreadTabState {
  focusMessageId?: string;
  focusNonce?: number;
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  threadSessionId?: string | null;
  title?: string;
  deviceId?: string;
  deviceName?: string;
  botName?: string;
}

export function hydrateGroupThreadTabState(raw: unknown): GroupThreadTabState {
  if (!raw || typeof raw !== 'object') return { groupId: '', rootId: '' };
  const obj = raw as Record<string, unknown>;
  return {
    groupId: typeof obj.groupId === 'string' ? obj.groupId : '',
    rootId: typeof obj.rootId === 'string' ? obj.rootId : '',
    ...(typeof obj.title === 'string' && obj.title ? { title: obj.title } : {}),
    ...(typeof obj.focusMessageId === 'string' && obj.focusMessageId
      ? { focusMessageId: obj.focusMessageId }
      : {}),
    ...(typeof obj.focusNonce === 'number' && Number.isFinite(obj.focusNonce)
      ? { focusNonce: obj.focusNonce }
      : {}),
    ...(typeof obj.focusMentionNonce === 'number' && Number.isFinite(obj.focusMentionNonce) ? { focusMentionNonce: obj.focusMentionNonce } : {}),
    ...(typeof obj.focusReadingIntent === 'number' && Number.isSafeInteger(obj.focusReadingIntent) ? { focusReadingIntent: obj.focusReadingIntent } : {}),
  };
}

export function hydrateGroupThreadListTabState(raw: unknown): GroupThreadListTabState {
  if (!raw || typeof raw !== 'object') return { groupId: '', filter: 'mine' };
  const obj = raw as Record<string, unknown>;
  const filter: BotGroupThreadFilter = obj.filter === 'all' ? 'all' : 'mine';
  return {
    groupId: typeof obj.groupId === 'string' ? obj.groupId : '',
    filter,
  };
}

export function hydrateDmThreadTabState(raw: unknown): DmThreadTabState {
  if (!raw || typeof raw !== 'object') {
    return { botId: '', rootSessionId: '', rootClientId: '' };
  }
  const obj = raw as Record<string, unknown>;
  return {
    botId: typeof obj.botId === 'string' ? obj.botId : '',
    rootSessionId: typeof obj.rootSessionId === 'string' ? obj.rootSessionId : '',
    ...(typeof obj.focusMessageId === 'string' && obj.focusMessageId && typeof obj.focusNonce === 'number'
      ? { focusMessageId: obj.focusMessageId, focusNonce: obj.focusNonce } : {}),
    rootClientId: typeof obj.rootClientId === 'string' ? obj.rootClientId : '',
    ...(typeof obj.threadSessionId === 'string' && obj.threadSessionId
      ? { threadSessionId: obj.threadSessionId }
      : {}),
    ...(typeof obj.title === 'string' && obj.title ? { title: obj.title } : {}),
    ...(typeof obj.deviceId === 'string' && obj.deviceId ? { deviceId: obj.deviceId } : {}),
    ...(typeof obj.deviceName === 'string' && obj.deviceName ? { deviceName: obj.deviceName } : {}),
    ...(typeof obj.botName === 'string' && obj.botName ? { botName: obj.botName } : {}),
  };
}

export function groupThreadTopicKey(groupId: string, rootId: string): string {
  return `group-thread:${groupId}:${rootId}`;
}

export function groupThreadListTopicKey(groupId: string): string {
  return `group-thread-list:${groupId}`;
}

export function dmThreadTopicKey(rootSessionId: string, rootClientId: string, deviceId?: string): string {
  if (deviceId) return `remote-dm-thread:${JSON.stringify([deviceId, rootSessionId, rootClientId])}`;
  return `dm-thread:${rootSessionId}:${rootClientId}`;
}

export function topicKeyForTab(
  tab: { kind: string; state: unknown },
  sessionId?: string | null,
): string | undefined {
  if (tab.kind === 'group-thread') {
    const state = hydrateGroupThreadTabState(tab.state);
    const groupId = state.groupId || groupIdFromBotGroupSidebarSessionId(sessionId) || '';
    return groupId && state.rootId ? groupThreadTopicKey(groupId, state.rootId) : undefined;
  }
  if (tab.kind === 'group-thread-list') {
    const state = hydrateGroupThreadListTabState(tab.state);
    const groupId = state.groupId || groupIdFromBotGroupSidebarSessionId(sessionId) || '';
    return groupId ? groupThreadListTopicKey(groupId) : undefined;
  }
  if (tab.kind === 'dm-thread') {
    const state = hydrateDmThreadTabState(tab.state);
    const rootSessionId = state.rootSessionId || (typeof sessionId === 'string' ? sessionId : '');
    return rootSessionId && state.rootClientId
      ? dmThreadTopicKey(rootSessionId, state.rootClientId, state.deviceId)
      : undefined;
  }
  return undefined;
}

const TITLE_LIMIT = 36;
const AUTHOR_WEIGHT_LIMIT = 10;
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)\s]+(?:\s+"[^"]*")?\)/g;
const LEADING_MARKDOWN_BLOCK_RE = /^(?:#{1,6}\s+|>\s+)+/;
const INLINE_BOLD_RE = /\*\*([^*\n]+)\*\*/g;

function clipText(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('')}…` : text;
}

function charDisplayWeight(ch: string): number {
  return (ch.codePointAt(0) ?? 0) <= 0x7f ? 1 : 2;
}

function clipAuthorName(raw: string, maxWeight = AUTHOR_WEIGHT_LIMIT): string {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const chars = Array.from(text);
  let total = 0;
  for (const ch of chars) total += charDisplayWeight(ch);
  if (total <= maxWeight) return text;
  let used = 0;
  const kept: string[] = [];
  for (const ch of chars) {
    const w = charDisplayWeight(ch);
    if (used + w > maxWeight - 1) break;
    kept.push(ch);
    used += w;
  }
  return kept.length ? `${kept.join('')}…` : text;
}

function cleanTopicTitleText(text: string | undefined): string {
  if (!text) return '';
  return text
    .replace(MARKDOWN_LINK_RE, '$1')
    .replace(INLINE_BOLD_RE, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(LEADING_MARKDOWN_BLOCK_RE, '')
    .trim();
}

export function formatTopicTabTitle(text: string | undefined): string | undefined {
  const line = cleanTopicTitleText(text);
  if (!line) return undefined;
  return clipText(line, TITLE_LIMIT);
}

function translatedOrEmpty(t: TFunction | undefined, key: string, params?: Record<string, unknown>): string {
  if (!t) return '';
  const value = params ? t(key, params) : t(key);
  return typeof value === 'string' && value && value !== key ? value : '';
}

function buildMentionMembers(members: readonly BotGroupMemberView[] | undefined): BotGroupMentionMember[] {
  if (!members?.length) return [];
  return members.map((member) => {
    const aliases = [
      botGroupMemberDisplayName(member),
      botGroupMemberBaseName(member),
      ...chatGroupOwnedCompanionLabels(member),
    ].filter((label) => label && label !== member.name);
    return aliases.length ? { ...member, aliases } : member;
  });
}

function rootKindLabels(t: TFunction | undefined): {
  kinds: Record<BotGroupThreadRootKind, string>;
  empty: string;
} | null {
  if (!t) return null;
  const image = translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.image');
  if (!image) return null;
  return {
    kinds: {
      task: translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.task') || 'Task',
      image,
      video: translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.video') || 'Video',
      audio: translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.audio') || 'Audio',
      file: translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.file') || 'File',
      share: translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.share') || 'Shared',
      card: translatedOrEmpty(t, 'bots.groupChat.server.thread.rootKind.card') || 'Card',
    },
    empty: '',
  };
}

function formatRootAttachmentFallback(
  root: BotGroupMessageView,
  t: TFunction | undefined,
): string {
  const first = root.attachments?.[0];
  if (!first) return '';
  const mime = first.mimeType?.toLowerCase() ?? '';
  const kind: BotGroupThreadRootKind =
    first.category === 'image' || mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'file';
  const labels = rootKindLabels(t);
  if (!labels) return first.name?.trim() ?? '';
  return formatBotGroupThreadRootTitle({ rootKind: kind, rootText: first.name ?? '' }, labels);
}

function resolveGroupThreadAuthorName(
  root: BotGroupMessageView | null | undefined,
  summary: BotGroupThreadSummary | null | undefined,
  members: readonly BotGroupMemberView[] | undefined,
  t: TFunction | undefined,
): string {
  if (root?.authorKind === 'system') return '';
  const isSelf = root?.authorKind === 'user' && root.isSelf !== false;
  const authorBotId = root?.authorBotId ?? summary?.rootAuthorBotId ?? null;
  const member =
    (authorBotId ? members?.find((candidate) => candidate.botId === authorBotId) : undefined) ??
    (isSelf ? members?.find((candidate) => candidate.isSelf === true) : undefined);

  let raw = '';
  if (member) {
    raw =
      member.actorKind === 'human'
        ? (member.nickname?.trim() || member.displayName?.trim() || member.name.trim())
        : botGroupMemberBaseName(member);
  } else {
    raw =
      root?.authorName?.trim() ||
      summary?.rootAuthorName?.trim() ||
      (isSelf ? translatedOrEmpty(t, 'bots.dmThread.you') : '');
  }
  return clipAuthorName(raw);
}

export interface GroupThreadTabTitleInput {
  root?: BotGroupMessageView | null;
  summary?: BotGroupThreadSummary | null;
  members?: readonly BotGroupMemberView[];
  t?: TFunction;
}

export function formatGroupThreadTabTitle({
  root,
  summary,
  members,
  t,
}: GroupThreadTabTitleInput): string | undefined {
  const mentionMembers = buildMentionMembers(members);
  const localizedAll = translatedOrEmpty(t, 'bots.groupChat.mention.all');
  const localizedAllBots = translatedOrEmpty(t, 'bots.groupChat.mention.allBots');
  const allLabels = localizedAll
    ? [...BOT_GROUP_BROADCAST_MENTION_LABELS, localizedAll]
    : BOT_GROUP_BROADCAST_MENTION_LABELS;
  const allBotLabels = localizedAllBots
    ? [...BOT_GROUP_BOT_BROADCAST_LABELS, localizedAllBots]
    : BOT_GROUP_BOT_BROADCAST_LABELS;

  const stripMentions = (text: string) =>
    cleanTopicTitleText(
      stripLeadingBotGroupMentions(text, {
        members: mentionMembers,
        allLabels,
        allBotLabels,
      }),
    );

  const summaryFallback = (): string => {
    if (!summary || summary.rootDeleted) return '';
    if (summary.rootKind) {
      const labels = rootKindLabels(t);
      if (labels) return cleanTopicTitleText(formatBotGroupThreadRootTitle(summary, labels));
    }
    return stripMentions(summary.rootText) || cleanTopicTitleText(summary.rootText);
  };

  let body = '';
  if (root && !root.deleted) {
    const rawText = root.title?.trim() || botGroupOwnWords(root.content || '');
    const stripped = stripMentions(rawText);
    const taskTitle = cleanTopicTitleText(
      root.task?.title || root.liveTasks?.[0]?.title || root.liveTask?.title,
    );
    body =
      stripped ||
      taskTitle ||
      formatRootAttachmentFallback(root, t) ||
      summaryFallback() ||
      cleanTopicTitleText(rawText);
  } else if (summary && !summary.rootDeleted) {
    body = summaryFallback();
  }

  if (!body) return undefined;

  const author = resolveGroupThreadAuthorName(root, summary, members, t);
  if (!author) return clipText(body, TITLE_LIMIT);

  const formatted =
    translatedOrEmpty(t, 'bots.groupChat.sidebar.preview', { name: author, text: body }) ||
    `${author}: ${body}`;
  return clipText(formatted, TITLE_LIMIT);
}

type RevealHandler = (messageId: string) => boolean;
const revealListeners = new Map<string, Set<RevealHandler>>();

export function subscribeBotGroupTimelineReveal(
  groupId: string,
  handler: RevealHandler,
): () => void {
  let set = revealListeners.get(groupId);
  if (!set) {
    set = new Set();
    revealListeners.set(groupId, set);
  }
  set.add(handler);
  return () => {
    set?.delete(handler);
    if (set?.size === 0) revealListeners.delete(groupId);
  };
}

export function emitBotGroupTimelineReveal(groupId: string, messageId: string): boolean {
  const listeners = revealListeners.get(groupId);
  if (!listeners || listeners.size === 0) return false;
  let revealed = false;
  for (const handler of listeners) {
    if (handler(messageId)) revealed = true;
  }
  return revealed;
}
