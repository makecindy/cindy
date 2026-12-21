const LANE_PREFIX = 'g/';

export interface FeishuLane {
  chatId: string;
  threadId: string;
}

export function encodeLaneUserId(chatId: string, threadId?: string | null): string {
  const thread = threadId ?? '';
  return thread ? `${LANE_PREFIX}${chatId}/${thread}` : `${LANE_PREFIX}${chatId}`;
}

export function decodeLaneUserId(userId: string): FeishuLane | null {
  if (!userId.startsWith(LANE_PREFIX)) return null;
  const rest = userId.slice(LANE_PREFIX.length);
  const [chatId, threadId = ''] = rest.split('/');
  if (!chatId) return null;
  return { chatId, threadId };
}

export function isFeishuTopicId(value: unknown): value is string {
  return typeof value === 'string' && /^omt_[A-Za-z0-9_-]+$/.test(value);
}

export function isFeishuMessageId(value: unknown): value is string {
  return typeof value === 'string' && /^om_[A-Za-z0-9_-]+$/.test(value);
}
