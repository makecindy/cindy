import type { BotGroupThreadFilter } from '@cindy/maker-shared/botGroupPresentation';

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
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  threadSessionId?: string | null;
  title?: string;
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
    rootClientId: typeof obj.rootClientId === 'string' ? obj.rootClientId : '',
    ...(typeof obj.threadSessionId === 'string' && obj.threadSessionId
      ? { threadSessionId: obj.threadSessionId }
      : {}),
    ...(typeof obj.title === 'string' && obj.title ? { title: obj.title } : {}),
  };
}

export function groupThreadTopicKey(groupId: string, rootId: string): string {
  return `group-thread:${groupId}:${rootId}`;
}

export function groupThreadListTopicKey(groupId: string): string {
  return `group-thread-list:${groupId}`;
}

export function dmThreadTopicKey(rootSessionId: string, rootClientId: string): string {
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
      ? dmThreadTopicKey(rootSessionId, state.rootClientId)
      : undefined;
  }
  return undefined;
}

const TITLE_LIMIT = 28;

export function formatTopicTabTitle(text: string | undefined): string | undefined {
  const line = text?.replace(/\s+/g, ' ').trim() ?? '';
  if (!line) return undefined;
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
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
