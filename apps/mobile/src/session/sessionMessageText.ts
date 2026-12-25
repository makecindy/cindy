import { joinChatQuoteTextSegments, parseChatQuoteSegments } from '@cindy/maker-shared/chat-quotes';
import {
  parseMobileMarkdown,
  parseMobileMarkdownInlines,
  type MobileMarkdownInline,
} from '@/session/messageMarkdown';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import {
  createSessionLinkPattern,
  parseSessionDeepLinkUrl,
  trimSessionLinkMatch,
} from '@/session/sessionLinks';
import type { RemoteMessage } from '@/session/types';

const MESSAGE_LABEL_MAX_CHARS = 240;
const SENT_MESSAGE_CHIP_MAX_CHARS = 24;
const SENT_MESSAGE_CHIP_SOURCE_MAX = 2000;
const RESIDUAL_IMAGE_MARKDOWN = /!\[([^\]\n]*)\]\([^)\n]*\)/g;
const RESIDUAL_MARKUP = /<img\b[^>\n]*>?|\b(?:cindy-media|xdt-[a-z0-9-]+):\/\/\S*|!\[/gi;

export function mobileSessionMessageDisplayText(message: RemoteMessage): string | null {
  const normalized = normalizeRemoteMessages([message]).find((item) => (
    item.kind === 'user' || item.kind === 'assistant'
  ));
  if (!normalized) return null;
  let text = normalized.body.trim();
  if (normalized.kind === 'user' && normalized.quotesEncoded === true) {
    const segments = parseChatQuoteSegments(normalized.body);
    const hasQuote = segments.some((segment) => segment.kind === 'quote');
    if (hasQuote) text = joinChatQuoteTextSegments(segments).trim();
  }
  if (!text) {
    text = (normalized.attachments ?? []).map((item) => item.name).filter(Boolean).join(' · ');
  }
  return text || null;
}

const MAX_EMPHASIS_REPARSE_DEPTH = 4;

function inlinesPlainText(inlines: readonly MobileMarkdownInline[], depth = 0): string {
  return inlines.map((inline) => {
    if (inline.type === 'image') return inline.alt;
    const emphasized = inline.type === 'strong'
      || inline.type === 'emphasis'
      || inline.type === 'strikethrough'
      || (inline.type !== 'code' && (inline.marks?.length ?? 0) > 0);
    return emphasized && depth < MAX_EMPHASIS_REPARSE_DEPTH
      ? inlinesPlainText(parseMobileMarkdownInlines(inline.text), depth + 1)
      : inline.text;
  }).join('');
}

function markdownPlainText(text: string): string {
  const blockText = (block: ReturnType<typeof parseMobileMarkdown>[number]): string => {
    if (block.type === 'table') {
      return [block.header, ...block.rows.map((row) => row.cells)]
        .map((cells) => cells.map(inlinesPlainText).join(' ')).join(' ');
    }
    if (block.type === 'carousel') {
      return block.slides.flatMap((slide) => slide.map(blockText)).join(' ');
    }
    return 'inlines' in block ? inlinesPlainText(block.inlines) : block.text;
  };
  return parseMobileMarkdown(text).map(blockText).join(' ');
}

const CLUSTER_EXTEND = /^[\p{M}\u200D\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]$/u;
const REGIONAL_INDICATOR = /^[\u{1F1E6}-\u{1F1FF}]$/u;

function displayCharacters(text: string): string[] {
  const clusters: string[] = [];
  let joinNext = false;
  let regionalRun = 0;
  for (const codePoint of text) {
    const last = clusters.length - 1;
    const regional = REGIONAL_INDICATOR.test(codePoint);
    if (last >= 0 && (joinNext || CLUSTER_EXTEND.test(codePoint) || (regional && regionalRun % 2 === 1))) {
      clusters[last] += codePoint;
    } else {
      clusters.push(codePoint);
    }
    regionalRun = regional ? regionalRun + 1 : 0;
    joinNext = codePoint === '\u200D';
  }
  return clusters;
}

export function compactSessionMessageLabel(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= MESSAGE_LABEL_MAX_CHARS) return compact;
  let prefix = compact.slice(0, MESSAGE_LABEL_MAX_CHARS - 1);
  const lastCodeUnit = prefix.charCodeAt(prefix.length - 1);
  if (lastCodeUnit >= 0xD800 && lastCodeUnit <= 0xDBFF) prefix = prefix.slice(0, -1);
  return `${prefix}…`;
}

function chipSourcePrefix(text: string): string {
  if (text.length <= SENT_MESSAGE_CHIP_SOURCE_MAX) return text;
  const lineEnd = text.indexOf('\n', SENT_MESSAGE_CHIP_SOURCE_MAX);
  return lineEnd < 0 ? text : text.slice(0, lineEnd);
}

function scrubResidualMarkup(text: string): string {
  return text.replace(RESIDUAL_IMAGE_MARKDOWN, '$1').replace(RESIDUAL_MARKUP, '');
}

export function sentSessionMessageChipLabel(text: string): string {
  const compact = scrubResidualMarkup(markdownPlainText(chipSourcePrefix(text)))
    .replace(/\s+/g, ' ')
    .trim();
  const chars = displayCharacters(compact);
  if (chars.length <= SENT_MESSAGE_CHIP_MAX_CHARS) return compact;
  return `${chars.slice(0, SENT_MESSAGE_CHIP_MAX_CHARS - 1).join('').trimEnd()}…`;
}

export type AnchoredSessionMessageTextPart =
  | { kind: 'text'; text: string }
  | { kind: 'message-link'; url: string; sessionId: string; messageClientId: string };

export function splitAnchoredSessionMessageLinks(text: string): AnchoredSessionMessageTextPart[] {
  const parts: AnchoredSessionMessageTextPart[] = [];
  const pattern = createSessionLinkPattern();
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const url = trimSessionLinkMatch(match[0]);
    const target = parseSessionDeepLinkUrl(url);
    if (!target?.messageClientId) continue;
    if (match.index > cursor) parts.push({ kind: 'text', text: text.slice(cursor, match.index) });
    parts.push({
      kind: 'message-link',
      url,
      sessionId: target.sessionId,
      messageClientId: target.messageClientId,
    });
    cursor = match.index + url.length;
    pattern.lastIndex = cursor;
  }
  if (cursor < text.length) parts.push({ kind: 'text', text: text.slice(cursor) });
  return parts.length > 0 ? parts : [{ kind: 'text', text }];
}
