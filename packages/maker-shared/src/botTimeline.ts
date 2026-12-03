import { HISTORY_GAP_SPLIT_MS } from './historyGap.js';

export const BOT_MESSAGE_TIME_GROUP_MS = 5 * 60 * 1_000;

/**
 * 群聊居中日期分隔的最小单日对话条数：低频稀疏日（例如一天只有 1–2 条消息）不单独拉出
 * 居中日期线，改为把紧凑日期折叠进该日首条消息的行内时刻，避免每条消息都被日期线切断。
 */
export const BOT_TIMELINE_DATE_DIVIDER_MIN_MESSAGES = 3;

/** Presentation only: process and reply rows keep their keys and share one portrait.
 * A sealed reply, visible boundary or unloaded history gap starts a new turn.
 * Artifacts do not claim a portrait or break the surrounding reply column. */
export function collectBotTurnContinuations<T extends { key: string }>(
  items: readonly T[],
  describe: (item: T) => {
    kind: 'process' | 'reply' | 'boundary' | 'artifact';
    completed?: boolean;
    start?: number | null;
    end?: number | null;
  },
): ReadonlySet<string> {
  const continuations = new Set<string>();
  let hasPortrait = false;
  let previousEnd: number | null = null;
  for (const item of items) {
    const row = describe(item);
    if (row.kind === 'boundary' || (row.start != null && previousEnd !== null
      && row.start - previousEnd > HISTORY_GAP_SPLIT_MS)) hasPortrait = false;
    if (row.kind === 'process' || row.kind === 'reply') {
      if (hasPortrait) continuations.add(item.key);
      hasPortrait = !row.completed;
    }
    const end = row.end ?? row.start;
    if (end != null && Number.isFinite(end)) previousEnd = previousEnd === null ? end : Math.max(previousEnd, end);
  }
  return continuations;
}

export interface BotTimelineMessage {
  clientId: string;
  createdAt?: string | number | null;
}

export interface BotReplyTimelineMessage extends BotTimelineMessage {
  role: string;
  systemCardType?: string;
  botPrivateReply?: boolean;
}

function timestampOf(value: BotTimelineMessage['createdAt']): number | null {
  const timestamp = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
}

/**
 * 返回每个时间组第一条可见消息的时间。工具调用与思考块应在调用前被排除，
 * 因为它们不是伙伴对话时间线里的消息，也不能偷偷切开一个五分钟分组。
 */
export function collectBotMessageTimeGroups(
  messages: readonly BotTimelineMessage[],
  windowMs = BOT_MESSAGE_TIME_GROUP_MS,
): ReadonlyMap<string, number> {
  const groups = new Map<string, number>();
  let groupStartTimestamp: number | null = null;
  for (const message of messages) {
    const timestamp = timestampOf(message.createdAt);
    if (timestamp === null) continue;
    if (groupStartTimestamp === null || timestamp - groupStartTimestamp >= windowMs) {
      groups.set(message.clientId, timestamp);
      groupStartTimestamp = timestamp;
    }
  }
  return groups;
}

/**
 * Find the first visible Bot reply after the read position captured on entry.
 * The caller only supplies already-simplified render items, so hidden work rows
 * cannot steal the divider from the first reply the user can actually see.
 */
export function findFirstUnreadBotReplyClientId(
  messages: readonly BotReplyTimelineMessage[],
  boundaryAt: number | null | undefined,
): string | null {
  if (boundaryAt === null || boundaryAt === undefined || !Number.isFinite(boundaryAt)) return null;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    // Bot-to-Bot stamps are internal conversation traces. The unread divider
    // belongs on the Bot's next real reply/result, not on the message it received.
    if (message.systemCardType === 'bot-direct-message' || message.botPrivateReply) continue;
    const timestamp = timestampOf(message.createdAt);
    if (timestamp !== null && timestamp > boundaryAt) return message.clientId;
  }
  return null;
}

/** Use calendar arithmetic so the interval to the next day follows local DST. */
export function botTimelineDayStart(timestamp = Date.now(), dayOffset = 0): number {
  const date = new Date(timestamp);
  date.setDate(date.getDate() + dayOffset);
  return date.setHours(0, 0, 0, 0);
}

function isSameLocalDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

/**
 * 群聊时间线的日期分隔：返回每个本地自然日第一条消息的时间。群聊不按五分钟切时间组，
 * 一天只出一条日期线，具体时刻放在消息上（连续消息悬停可见）。
 */
export function collectBotTimelineDateDividers(
  messages: readonly BotTimelineMessage[],
): ReadonlyMap<string, number> {
  const dividers = new Map<string, number>();
  let previous: Date | null = null;
  for (const message of messages) {
    const timestamp = timestampOf(message.createdAt);
    if (timestamp === null) continue;
    const value = new Date(timestamp);
    if (previous === null || !isSameLocalDay(previous, value)) dividers.set(message.clientId, timestamp);
    previous = value;
  }
  return dividers;
}

export interface BotGroupTimelineMarkMessage extends BotTimelineMessage {
  /** Only real conversational messages/plans trigger date dividers or count toward day density; system/meta notices do not. */
  conversational?: boolean;
}

export interface BotGroupTimelineMark {
  /** Timestamp for a centered date divider above this row, or null when omitted/folded inline. */
  dateDivider: number | null;
  /** True when the row itself should show compact date + clock inline instead of a centered date divider. */
  inlineDate: boolean;
}

export interface BotGroupTimelineMarkOptions {
  /** Whether centered date dividers are allowed (true on main timeline, false inside threads). */
  allowDateDividers?: boolean;
  /** Minimum conversational messages on a contiguous day run required to show a centered date divider. */
  minMessagesForDateDivider?: number;
  /** Row id carrying the NEW unread divider; never stack a centered date divider directly above it. */
  unreadBoundaryId?: string | null;
  /** Day already established above the list (e.g. a thread root); suppresses redundant inline date on same-day replies. */
  initialDayTimestamp?: number | null;
  /** Reference clock used to omit a redundant "Today" prefix when the entire timeline only has 1–2 messages from today. */
  now?: number;
}

/**
 * 群聊时间线的日期标记（桌面与手机共用）：
 * - 同一自然日内永不按 5 分钟切居中时间线；
 * - 系统通知／轮次结束／分工结束不生成日期线，也不计入当日条数，避免多日入群通知堆叠日期线；
 * - 连续同自然日达到 `minMessagesForDateDivider`（默认 3 条）且不与 `NEW` 未读线重合时，在首条消息上方出一条居中日期分隔；
 * - 稀疏日（如一天 1–2 条消息）、与 `NEW` 未读线重合的首条、或话题内跨日首条，把紧凑日期折叠到消息自身时刻里，零堆叠、零切断；
 * - 整段对话只有今天的 1–2 条消息时，不再多余加「今天」前缀或日期线，保持新建群清爽。
 */
export function collectBotGroupTimelineMarks(
  messages: readonly BotGroupTimelineMarkMessage[],
  options: BotGroupTimelineMarkOptions = {},
): ReadonlyMap<string, BotGroupTimelineMark> {
  const allowDateDividers = options.allowDateDividers !== false;
  const minMessages = options.minMessagesForDateDivider ?? BOT_TIMELINE_DATE_DIVIDER_MIN_MESSAGES;
  const unreadBoundaryId = options.unreadBoundaryId ?? null;
  const initialDayTs = timestampOf(options.initialDayTimestamp ?? null);
  const initialDay = initialDayTs !== null ? new Date(initialDayTs) : null;
  const currentDay = new Date(options.now ?? Date.now());

  type DayRun = { day: Date; entries: Array<{ clientId: string; timestamp: number }> };
  const runs: DayRun[] = [];
  for (const message of messages) {
    if (message.conversational === false) continue;
    const timestamp = timestampOf(message.createdAt);
    if (timestamp === null) continue;
    const day = new Date(timestamp);
    const current = runs[runs.length - 1];
    if (current && isSameLocalDay(current.day, day)) {
      current.entries.push({ clientId: message.clientId, timestamp });
    } else {
      runs.push({ day, entries: [{ clientId: message.clientId, timestamp }] });
    }
  }

  const marks = new Map<string, BotGroupTimelineMark>();
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    const first = run.entries[0]!;
    if (index === 0 && !allowDateDividers && initialDay !== null && isSameLocalDay(run.day, initialDay)) {
      continue;
    }
    const promoteToDivider = allowDateDividers
      && run.entries.length >= minMessages
      && first.clientId !== unreadBoundaryId;
    if (run.entries.length < minMessages && runs.length === 1 && initialDay === null && isSameLocalDay(run.day, currentDay)) {
      continue;
    }
    marks.set(first.clientId, promoteToDivider
      ? { dateDivider: first.timestamp, inlineDate: false }
      : { dateDivider: null, inlineDate: true });
  }
  return marks;
}

/** Same local calendar day; invalid input never matches. */
export function isSameBotTimelineDay(left: number, right: number): boolean {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return isSameLocalDay(new Date(left), new Date(right));
}

export interface BotTimelineDateLabels {
  today?: string;
  yesterday?: string;
}

function formatRelativeDayLabel(
  value: Date,
  current: Date,
  locale: string,
  labels?: BotTimelineDateLabels,
): string | null {
  const yesterday = new Date(current.getFullYear(), current.getMonth(), current.getDate() - 1);
  const relative = isSameLocalDay(value, current) ? 0 : isSameLocalDay(value, yesterday) ? -1 : null;
  if (relative === null) return null;
  const explicit = relative === 0 ? labels?.today : labels?.yesterday;
  if (explicit) return explicit;
  // Hermes (React Native) lacks Intl.RelativeTimeFormat; return null so callers degrade to Intl.DateTimeFormat.
  if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    const text = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(relative, 'day');
    return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
  }
  return null;
}

/** 「今天」「昨天」, else a short date (with the year when it is not this year). */
export function formatBotTimelineDate(
  timestamp: number,
  locale: string,
  now = Date.now(),
  labels?: BotTimelineDateLabels,
): string {
  const value = new Date(timestamp);
  const current = new Date(now);
  const relativeLabel = formatRelativeDayLabel(value, current, locale, labels);
  if (relativeLabel) return relativeLabel;
  return new Intl.DateTimeFormat(locale, value.getFullYear() === current.getFullYear()
    ? { month: 'short', day: 'numeric', weekday: 'short' }
    : { year: 'numeric', month: 'short', day: 'numeric' }).format(value);
}

/** Time of day only, for the time beside an author or in a merged line's gutter. */
export function formatBotTimelineClock(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp));
}

/**
 * Compact date + clock time for sparse days (1–2 messages/day), unread-boundary headers,
 * or cross-day thread replies when no centered date divider is rendered.
 */
export function formatBotTimelineInlineTime(
  timestamp: number,
  locale: string,
  now = Date.now(),
  labels?: BotTimelineDateLabels,
): string {
  const value = new Date(timestamp);
  const current = new Date(now);
  const clock = formatBotTimelineClock(timestamp, locale);
  const relativeLabel = formatRelativeDayLabel(value, current, locale, labels);
  if (relativeLabel) return `${relativeLabel} ${clock}`;
  const datePart = new Intl.DateTimeFormat(locale, value.getFullYear() === current.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' }).format(value);
  return `${datePart} ${clock}`;
}

export function formatBotMessageGroupTime(
  timestamp: number,
  locale: string,
  now = Date.now(),
): string {
  const value = new Date(timestamp);
  const current = new Date(now);
  const dateFields: Intl.DateTimeFormatOptions = isSameLocalDay(value, current)
    ? {}
    : value.getFullYear() === current.getFullYear()
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' };
  return new Intl.DateTimeFormat(locale, {
    ...dateFields,
    hour: '2-digit',
    minute: '2-digit',
  }).format(value);
}
