import { readWorkingPhase, type WorkingPhase } from '../../../shared/workingStatus';
export type RemoteBotStatus = 'active' | 'paused' | 'archived' | 'deleting' | 'error';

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
  activityAt: number;
  sessionId: string | null;
  online: boolean;
  connectionKnown?: boolean;
  status?: RemoteBotStatus;
  teammateActivity?: { phase: string };
  hasPendingChoice?: boolean;
  needsAttention?: boolean;
  generation?: { phase: WorkingPhase; startedAt: number | null };
  lastReplyAt?: number;
  readAt?: number;
  hostReadAt?: number;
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

function parseRemoteBotStatus(value: unknown): RemoteBotStatus | undefined {
  const status = record(value);
  const label = text(status.label).trim().toLowerCase();
  if (label === 'paused') return 'paused';
  if (label === 'archived') return 'archived';
  if (label === 'deleting') return 'deleting';
  if (label === 'available') return 'active';
  if (status.tone === 'critical') return 'error';
  return undefined;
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
    const parsedStatus = parseRemoteBotStatus(display.status);
    return {
      id: ref.id,
      deviceId,
      deviceName,
      name: text(display.title),
      avatar: text(avatar.value),
      avatarColor: text(avatar.color),
      description: text(display.subtitle),
      preview: text(display.preview),
      activityAt: typeof display.timestamp === 'number' ? display.timestamp : 0,
      sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
      lastReplyAt: typeof display.lastReplyAt === 'number' && Number.isFinite(display.lastReplyAt) && display.lastReplyAt >= 0 ? display.lastReplyAt : undefined,
      hostReadAt: typeof display.lastReadAt === 'number' && Number.isFinite(display.lastReadAt) && display.lastReadAt >= 0 ? display.lastReadAt : undefined,
      followingSessionIds: remoteBotTaskIds(item.links, 'following'),
      hasPendingChoice: record(display.teammateActivity).hasPendingChoice === true,
      teammateActivity: typeof record(display.teammateActivity).phase === 'string'
        ? { phase: record(display.teammateActivity).phase as string } : undefined,
      needsAttention: ['warning', 'critical'].includes(String(record(display.status).tone)),
      ...(parsedStatus ? { status: parsedStatus } : {}),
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

export function taskBotKey(bot: { id: string; deviceId?: string }): string {
  return JSON.stringify([bot.deviceId ?? null, bot.id]);
}
