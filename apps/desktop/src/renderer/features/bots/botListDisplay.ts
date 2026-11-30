/**
 * Pure display logic for the Bots list rows (IM-style: name + time on the first
 * line, latest message on the second). Kept out of the component so the
 * fallback chain and the timestamp format are unit-testable without a DOM.
 */
import { formatSidebarTime } from '../cc-agent/lib/formatSidebarTime';
import { createLogger } from '@/lib/logger';

/**
 * 行上该显示哪一刻。
 *
 * 只看最后一条消息的时间是不够的:伙伴接了一个跑二十分钟的委派时,一条消息都不会
 * 产生,于是列表里它显示成「20 分钟前」——看起来像闲着,其实正忙。第二行已经让位给
 * 「正在输入…」了,时间列却还在说旧话,两者互相打架。
 *
 * 正在干活就取此刻:它现在确实是活的。活干完自然落回最后一条消息的时间,不留痕。
 *
 * 判据同 Hermes 的名单行(hermes-agent plugin.js 7832+):
 * `rowAgeTs = working ? max(聊天活动, 工人活动) : 聊天活动` —— 它的注释记着
 * 「工人不出现在会话列表里,没有这一条的话,一个磨了 30 分钟看板任务的伙伴,
 * 全程显示『3 小时前』」。
 */
export function botListTimestampAt(
  bot: { lastMessageAt?: number | null; working?: boolean },
  now: number,
): number | null {
  if (bot.working) return now;
  return typeof bot.lastMessageAt === 'number' && Number.isFinite(bot.lastMessageAt)
    ? bot.lastMessageAt
    : null;
}

/** Use the same localized relative time as ordinary sidebar tasks. */
export function formatBotListTimestamp(
  at: number | null | undefined,
  now: number,
  t?: Parameters<typeof formatSidebarTime>[1],
): string {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return '';
  const stamp = new Date(at);
  if (Number.isNaN(stamp.getTime())) return '';
  return formatSidebarTime(stamp.toISOString(), t, new Date(now));
}

/**
 * Unread badge label. Main counts at most 100 rows per Bot, so anything at or
 * above the cap reads as `99+` — the exact number stops being useful long
 * before then, and an unbounded count would stretch the row's trailing edge.
 */
export function formatBotUnreadBadge(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export type BotListSubtitleKind = 'message' | 'description' | 'placeholder';

export interface BotListSubtitle {
  kind: BotListSubtitleKind;
  /** Empty for 'placeholder' — the caller supplies the localized prompt. */
  text: string;
}

/**
 * A teammate row's second-line source. Local profiles store the latest message as
 * `lastMessagePreview`; the remote roster calls the same thing `preview`.
 */
export interface BotListSubtitleSource {
  /** Row identity for the degraded-row diagnostic; optional so pure callers stay simple. */
  id?: string;
  /** Remote roster rows are scoped to a computer; local profiles have none. */
  deviceId?: string | null;
  lastMessagePreview?: string | null;
  preview?: string | null;
  description?: string | null;
}

/** Whitespace and zero-width marks only render as an empty line, but `||` treats them as truthy. */
const BLANK_EDGES = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/g;
const INVISIBLE_ONLY = /^[\s\u200B-\u200D\u2060\uFEFF]*$/;

/**
 * One rendered line: collapse whitespace, drop blank edges, and treat an invisible-only value as
 * no value at all. Interior U+200D stays so emoji sequences keep their glyph.
 */
function oneLine(value: string | null | undefined): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim().replace(BLANK_EDGES, '');
  return INVISIBLE_ONLY.test(text) ? '' : text;
}

/**
 * Second-line fallback chain: latest message → Bot description → "start the
 * conversation" prompt. The channel label deliberately does not appear here;
 * a chat list shows conversation content, not transport metadata.
 */
export function botListSubtitle(bot: BotListSubtitleSource): BotListSubtitle {
  const preview = oneLine(bot.lastMessagePreview ?? bot.preview);
  if (preview) return { kind: 'message', text: preview };
  const description = oneLine(bot.description);
  if (description) return { kind: 'description', text: description };
  return { kind: 'placeholder', text: '' };
}

const log = createLogger('teammateRowPreview');

/** Recent logged shapes per row: re-renders must not repeat the same line. Bounded by the roster. */
const loggedPreviewShapes = new Map<string, Set<string>>();

/** A row alternates between its sidebar and island inputs; remember a few so neither repeats. */
const LOGGED_SHAPES_PER_ROW = 4;

/**
 * Degraded-row diagnosis, never the text itself. When a second line comes out blank this shape
 * separates "the row received nothing" (previewLen 0) from "the row was not rendered" (no line
 * at all); whitespace-only input shows previewLen > 0 with an invisible first character.
 */
function logRowPreview(bot: BotListSubtitleSource): void {
  if (!bot.id) return;
  const source = typeof bot.deviceId === 'string' && bot.deviceId ? 'remote' : 'local';
  const preview = bot.lastMessagePreview ?? bot.preview ?? '';
  const first = preview.codePointAt(0);
  const previewFirstChar = first === undefined ? '' : String.fromCodePoint(first);
  const shape = `${preview.length}:${previewFirstChar}`;
  // Same bot id can live on two computers, and the sidebar row and the island card hand in
  // different inputs for the same row. Both belong to the identity, otherwise they overwrite
  // each other's shape and log an unchanged preview on every render.
  const identity = `${source}:${bot.deviceId ?? ''}:${bot.id}`;
  const logged = loggedPreviewShapes.get(identity);
  if (logged?.has(shape)) return;
  if (!logged) {
    if (loggedPreviewShapes.size > 512) loggedPreviewShapes.clear();
    loggedPreviewShapes.set(identity, new Set([shape]));
  } else {
    logged.add(shape);
    if (logged.size > LOGGED_SHAPES_PER_ROW) {
      const [oldest] = logged;
      if (oldest !== undefined) logged.delete(oldest);
    }
  }
  log.info('row preview', { botId: bot.id, previewLen: preview.length, previewFirstChar, source });
}

/**
 * The string a row actually renders. Local, remote and merged-device rows and the island card
 * all resolve through here, so no branch can hand the UI a blank second line.
 */
export function botListSubtitleText(bot: BotListSubtitleSource, placeholder: string): string {
  const subtitle = botListSubtitle(bot);
  logRowPreview(bot);
  return subtitle.kind === 'placeholder' ? placeholder : subtitle.text;
}
