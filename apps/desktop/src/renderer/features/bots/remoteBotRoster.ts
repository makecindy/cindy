import { readWorkingPhase, type WorkingPhase } from '../../../shared/workingStatus';
export interface RemoteBot {
  templateId?: string;
  id: string;
  deviceId: string;
  deviceName: string;
  name: string;
  avatar: string;
  avatarColor: string;
  description: string;
  preview: string;
  previewRole?: 'user' | 'assistant';
  activityAt: number;
  sessionId: string | null;
  status?: 'active' | 'paused' | 'archived' | 'deleting' | 'error';
  online: boolean;
  connectionKnown?: boolean;
  teammateActivity?: { phase: string };
  hasPendingChoice?: boolean;
  needsAttention?: boolean;
  generation?: { phase: WorkingPhase; startedAt: number | null };
  lastReplyAt?: number;
  readAt?: number;
  hostReadAt?: number;
  unreadCount?: number;
  topicUnreadCount?: number;
  topicPreview?: string;
  topicTimestamp?: number;
  pinned?: boolean;
  pinnedAt?: number | null;
  followingSessionIds?: string[];
  delegatedSessionIds?: string[];
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown): string {
  return typeof value === 'string'
    ? value
    : typeof record(value).fallback === 'string'
      ? (record(value).fallback as string)
      : '';
}

export function remoteMessageCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function remoteBotReplyFields(source: Record<string, unknown>): Pick<RemoteBot, 'unreadCount' | 'topicUnreadCount' | 'topicPreview' | 'topicTimestamp'> {
  return {
    unreadCount: remoteMessageCount(source.unreadCount),
    topicUnreadCount: remoteMessageCount(source.topicUnreadCount),
    topicPreview: typeof source.topicPreview === 'string' && source.topicPreview ? source.topicPreview : undefined,
    topicTimestamp: remoteMessageCount(source.topicTimestamp) || undefined,
  };
}

export function remoteBotTaskIds(links: unknown, rel: string): string[] {
  if (!Array.isArray(links)) return [];
  return [...new Set(links.flatMap((value: unknown) => {
    const link = record(value);
    const target = record(link.target);
    return link.rel === rel && target.kind === 'session'
      && typeof target.sessionId === 'string' && target.sessionId.length > 0
      ? [target.sessionId] : [];
  }))];
}

export function remoteBotCreatedTaskIds(value: unknown, botId: string): string[] | null {
  const response = record(value);
  if (response.ok !== true || !Array.isArray(response.delegations)) return null;
  return [...new Set(response.delegations.flatMap((value: unknown) => {
    const row = record(value);
    return row.requestingBotId === botId && typeof row.childSessionId === 'string' && row.childSessionId
      ? [row.childSessionId] : [];
  }))];
}

const REMOTE_BOT_STATUS_BY_LABEL: Readonly<Record<string, NonNullable<RemoteBot['status']>>> = {
  Available: 'active',
  active: 'active',
  Paused: 'paused',
  paused: 'paused',
  Archived: 'archived',
  archived: 'archived',
  Deleting: 'deleting',
  deleting: 'deleting',
  'Needs attention': 'error',
  error: 'error',
};

function parseRemoteBotStatus(status: Record<string, unknown>): RemoteBot['status'] {
  const label = text(status.label);
  return label ? REMOTE_BOT_STATUS_BY_LABEL[label] : undefined;
}

export function parseRemoteBots(value: unknown, deviceId: string, deviceName: string): RemoteBot[] {
  const response = record(value);
  if (response.collectionId !== 'teammates' || !Array.isArray(response.items)) {
    throw new Error('Invalid buddy collection');
  }
  return response.items.map((value: unknown) => {
    const item = record(value);
    const ref = record(item.ref);
    const display = record(item.display);
    const avatar = record(display.avatar);
    if (
      ref.collectionId !== 'teammates' ||
      ref.kind !== 'bot' ||
      typeof ref.id !== 'string' ||
      !ref.id ||
      !text(display.title)
    ) {
      throw new Error('Invalid buddy identity');
    }
    const link = Array.isArray(item.links)
      ? item.links.find((value: unknown) => {
          const link = record(value);
          return link.rel === 'conversation' && record(link.target).kind === 'session';
        })
      : undefined;
    const sessionId = record(record(link).target).sessionId;
    const status = parseRemoteBotStatus(record(display.status));
    return {
      id: ref.id,
      deviceId,
      deviceName,
      name: text(display.title),
      avatar: text(avatar.value),
      avatarColor: text(avatar.color),
      description: text(display.subtitle),
      preview: text(display.preview),
      ...(display.previewRole === 'assistant' || display.previewRole === 'user' ? {previewRole: display.previewRole} : {}),
      activityAt: typeof display.timestamp === 'number' ? display.timestamp : 0,
      sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
      ...(status ? { status } : {}),
      lastReplyAt: typeof display.lastReplyAt === 'number' && Number.isFinite(display.lastReplyAt) && display.lastReplyAt >= 0 ? display.lastReplyAt : undefined,
      hostReadAt: typeof display.lastReadAt === 'number' && Number.isFinite(display.lastReadAt) && display.lastReadAt >= 0 ? display.lastReadAt : undefined,
      ...remoteBotReplyFields(display),
      ...(typeof display.pinned === 'boolean' ? { pinned: display.pinned } : {}),
      ...(display.pinned === true && typeof display.pinnedAt === 'number' && Number.isFinite(display.pinnedAt) && display.pinnedAt > 0
        ? { pinnedAt: display.pinnedAt } : {}),
      followingSessionIds: remoteBotTaskIds(item.links, 'following'),
      hasPendingChoice: record(display.teammateActivity).hasPendingChoice === true,
      teammateActivity: typeof record(display.teammateActivity).phase === 'string'
        ? { phase: record(display.teammateActivity).phase as string } : undefined,
      needsAttention: ['warning', 'critical'].includes(String(record(display.status).tone)),
      online: true,
      connectionKnown: true,
      ...(typeof record(display.generation).phase === 'string' ? { generation: {
        phase: readWorkingPhase(record(display.generation).phase) ?? 'processing',
        startedAt: typeof record(display.generation).startedAt === 'number' && Number.isFinite(record(display.generation).startedAt) ? record(display.generation).startedAt as number : null,
      } } : {}),
    };
  });
}

export function remoteBotKey(bot: Pick<RemoteBot, 'deviceId' | 'id'>): string {
  return `${bot.deviceId}:${bot.id}`;
}

export function isRemoteBotUnread(bot: RemoteBot): boolean {
  return bot.lastReplyAt !== undefined && bot.readAt !== undefined && bot.lastReplyAt > bot.readAt;
}

export function remoteBotUnread(bot: RemoteBot): { unread: boolean; count?: number } {
  const mainUnread = isRemoteBotUnread(bot);
  const { unreadCount, topicUnreadCount } = bot;
  if (unreadCount === undefined && topicUnreadCount === undefined) return { unread: mainUnread };
  const main = !mainUnread ? 0 : unreadCount === undefined || (!unreadCount && !bot.hostReadAt) ? 1 : unreadCount;
  const count = main + (topicUnreadCount ?? 0);
  return { unread: count > 0, count };
}

export function withLatestRemoteTopic(bot: RemoteBot): RemoteBot {
  return bot.topicPreview && bot.topicTimestamp !== undefined
    ? { ...bot, preview: bot.topicPreview, activityAt: bot.topicTimestamp } : bot;
}

export function taskBotKey(bot: { id: string; deviceId?: string }): string {
  return JSON.stringify([bot.deviceId ?? null, bot.id]);
}
