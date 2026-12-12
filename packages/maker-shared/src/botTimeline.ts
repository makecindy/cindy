import { HISTORY_GAP_SPLIT_MS } from './historyGap.js';

export const BOT_MESSAGE_TIME_GROUP_MS = 5 * 60 * 1_000;

export const BOT_TIMELINE_DATE_DIVIDER_MIN_MESSAGES = 3;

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

export function findFirstUnreadBotReplyClientId(
  messages: readonly BotReplyTimelineMessage[],
  boundaryAt: number | null | undefined,
): string | null {
  if (boundaryAt === null || boundaryAt === undefined || !Number.isFinite(boundaryAt)) return null;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    if (message.systemCardType === 'bot-direct-message' || message.botPrivateReply) continue;
    const timestamp = timestampOf(message.createdAt);
    if (timestamp !== null && timestamp > boundaryAt) return message.clientId;
  }
  return null;
}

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
  conversational?: boolean;
}

export interface BotGroupTimelineMark {
  dateDivider: number | null;
  inlineDate: boolean;
}

export interface BotGroupTimelineMarkOptions {
  allowDateDividers?: boolean;
  minMessagesForDateDivider?: number;
  unreadBoundaryId?: string | null;
  initialDayTimestamp?: number | null;
  now?: number;
}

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
  if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    const text = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(relative, 'day');
    return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
  }
  return null;
}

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

export function formatBotTimelineClock(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(timestamp));
}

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
