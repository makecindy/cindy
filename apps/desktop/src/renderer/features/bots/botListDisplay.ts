import { formatSidebarTime } from '../cc-agent/lib/formatSidebarTime';
import { createLogger } from '@/lib/logger';

export function botListTimestampAt(
  bot: { lastMessageAt?: number | null; working?: boolean },
  now: number,
): number | null {
  if (bot.working) return now;
  return typeof bot.lastMessageAt === 'number' && Number.isFinite(bot.lastMessageAt)
    ? bot.lastMessageAt
    : null;
}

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

export function formatBotUnreadBadge(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export type BotListSubtitleKind = 'message' | 'description' | 'placeholder';

export interface BotListSubtitle {
  kind: BotListSubtitleKind;
  text: string;
}

export interface BotListSubtitleSource {
  id?: string;
  deviceId?: string | null;
  lastMessagePreview?: string | null;
  preview?: string | null;
  description?: string | null;
}

const BLANK_EDGES = /^[\s\u200B-\u200D\u2060\uFEFF]+|[\s\u200B-\u200D\u2060\uFEFF]+$/g;
const INVISIBLE_ONLY = /^[\s\u200B-\u200D\u2060\uFEFF]*$/;

function oneLine(value: string | null | undefined): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim().replace(BLANK_EDGES, '');
  return INVISIBLE_ONLY.test(text) ? '' : text;
}

export function botListSubtitle(bot: BotListSubtitleSource): BotListSubtitle {
  const preview = oneLine(bot.lastMessagePreview ?? bot.preview);
  if (preview) return { kind: 'message', text: preview };
  const description = oneLine(bot.description);
  if (description) return { kind: 'description', text: description };
  return { kind: 'placeholder', text: '' };
}

const log = createLogger('teammateRowPreview');

const loggedPreviewShapes = new Map<string, Set<string>>();

const LOGGED_SHAPES_PER_ROW = 4;

function logRowPreview(bot: BotListSubtitleSource): void {
  if (!bot.id) return;
  const source = typeof bot.deviceId === 'string' && bot.deviceId ? 'remote' : 'local';
  const preview = bot.lastMessagePreview ?? bot.preview ?? '';
  const first = preview.codePointAt(0);
  const previewFirstChar = first === undefined ? '' : String.fromCodePoint(first);
  const shape = `${preview.length}:${previewFirstChar}`;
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

export function botListSubtitleText(bot: BotListSubtitleSource, placeholder: string): string {
  const subtitle = botListSubtitle(bot);
  logRowPreview(bot);
  return subtitle.kind === 'placeholder' ? placeholder : subtitle.text;
}
