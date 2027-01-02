export const BOT_DM_THREAD_ANCHOR_PREFIX = 'bot-topic-anchor:';

export interface BotDmThreadSummary {
  sessionId: string;
  rootSessionId: string;
  rootClientId: string;
  replyCount: number;
  lastReplyAt: number | null;
  lastAssistantAt: number | null;
  createdAt: number;
}

export interface DmTopicOrder {
  pinnedAt?: string | null;
  unread: boolean;
  at: number;
}

function pinnedRank(pinnedAt: string | null | undefined): number {
  if (!pinnedAt) return -1;
  const time = Date.parse(pinnedAt);
  return Number.isNaN(time) ? 0 : time;
}

export function compareDmTopics(left: DmTopicOrder, right: DmTopicOrder): number {
  const leftPin = pinnedRank(left.pinnedAt);
  const rightPin = pinnedRank(right.pinnedAt);
  if (leftPin >= 0 || rightPin >= 0) return rightPin - leftPin;
  return Number(right.unread) - Number(left.unread) || right.at - left.at || 0;
}
