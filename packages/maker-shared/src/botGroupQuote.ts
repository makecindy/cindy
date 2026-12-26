import { stripBotGroupAttachmentLinks, stripDanglingBotGroupAttachmentLinkTail } from './botGroupAttachmentLinks';
import { botGroupMessageSummaryText } from './botGroupTask';
import type { BotGroupAttachment, BotGroupMessageView } from './botGroupChat';

export const BOT_GROUP_QUOTE_NAMESPACE = 'cindy.quote';
export const BOT_GROUP_QUOTE_SCHEMA_REVISION = 1;
export const BOT_GROUP_QUOTE_EXCERPT_MAX = 280;
const AUTHOR_NAME_MAX = 200;
const ATTACHMENT_NAME_MAX = 255;
const FALLBACK_MAX = 4000;

export interface BotGroupQuoteView {
  messageId: string;
  authorName: string;
  authorKind: 'user' | 'bot';
  excerpt: string;
  attachmentCount: number;
  attachmentName: string | null;
  sequence: number | null;
  originalDeleted?: boolean;
}

export interface BotGroupQuoteInput {
  messageId: string;
}

export interface BotGroupQuoteCard {
  type: 'card';
  namespace: typeof BOT_GROUP_QUOTE_NAMESPACE;
  schemaRevision: typeof BOT_GROUP_QUOTE_SCHEMA_REVISION;
  fallback: string;
  data: {
    messageId: string;
    authorName: string;
    authorKind: 'user' | 'bot';
    excerpt: string;
    attachmentCount: number;
    attachmentName: string | null;
    seq: string | null;
  };
}

export function botGroupQuoteAttachmentName(attachments: readonly Pick<BotGroupAttachment, 'name'>[]): string | null {
  if (!attachments.length) return null;
  const named = attachments.find(attachment => attachment.name.trim());
  return named ? clip(named.name.trim(), ATTACHMENT_NAME_MAX) : '…';
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

export function botGroupQuoteExcerpt(text: string): string {
  const excerpt = stripDanglingBotGroupAttachmentLinkTail(stripBotGroupAttachmentLinks(text));
  return clip(excerpt.replace(/\s+/g, ' ').trim(), BOT_GROUP_QUOTE_EXCERPT_MAX);
}

export function botGroupQuoteFromMessage(message: Pick<BotGroupMessageView,
  'id' | 'sequence' | 'authorKind' | 'authorName' | 'content' | 'task' | 'deleted'> & { attachments: readonly Pick<BotGroupAttachment, 'name'>[] }): BotGroupQuoteView {
  return {
    messageId: message.id,
    authorName: clip(message.authorName.trim(), AUTHOR_NAME_MAX),
    authorKind: message.authorKind === 'user' ? 'user' : 'bot',
    excerpt: botGroupQuoteExcerpt(botGroupMessageSummaryText(message)),
    attachmentCount: message.attachments.length,
    attachmentName: botGroupQuoteAttachmentName(message.attachments),
    sequence: Number.isSafeInteger(message.sequence) && message.sequence > 0 ? message.sequence : null,
  };
}

export function isBotGroupQuoteSource(message: { id: string; threadRootId?: string | null }, rootId?: string | null): boolean {
  return rootId ? (message.threadRootId ?? message.id) === rootId : !message.threadRootId;
}

export function isBotGroupMessageQuotable(message: Pick<BotGroupMessageView, 'id' | 'kind' | 'deleted' | 'threadRootId' | 'authorKind' | 'threadShare'>, rootId?: string): boolean {
  return message.kind === 'message' && message.deleted !== true && isBotGroupQuoteSource(message, rootId) && message.authorKind !== 'system' && !message.threadShare;
}

function fallbackText(quote: BotGroupQuoteView): string {
  const attached = quote.attachmentName
    ? `📎 ${quote.attachmentName}${quote.attachmentCount > 1 ? ` +${quote.attachmentCount - 1}` : ''}`
    : '';
  const body = [quote.excerpt, attached].filter(Boolean).join(' ') || '…';
  return clip(`> ${quote.authorName}: ${body}`, FALLBACK_MAX);
}

export function buildBotGroupQuoteCard(quote: BotGroupQuoteView): BotGroupQuoteCard {
  const excerpt = botGroupQuoteExcerpt(quote.excerpt);
  return {
    type: 'card',
    namespace: BOT_GROUP_QUOTE_NAMESPACE,
    schemaRevision: BOT_GROUP_QUOTE_SCHEMA_REVISION,
    fallback: fallbackText({ ...quote, excerpt }),
    data: {
      messageId: quote.messageId,
      authorName: quote.authorName,
      authorKind: quote.authorKind,
      excerpt,
      attachmentCount: quote.attachmentCount,
      attachmentName: quote.attachmentName,
      seq: quote.sequence === null ? null : String(quote.sequence),
    },
  };
}

const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readBotGroupQuoteCard(block: unknown): BotGroupQuoteView | null {
  if (!block || typeof block !== 'object') return null;
  const value = block as { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown };
  if (value.type !== 'card' || value.namespace !== BOT_GROUP_QUOTE_NAMESPACE
    || value.schemaRevision !== BOT_GROUP_QUOTE_SCHEMA_REVISION) return null;
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data)
    ? value.data as Record<string, unknown> : null;
  return data ? quoteFromFields(data) : null;
}

export function parseBotGroupQuoteView(value: unknown): BotGroupQuoteView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const { sequence } = record;
  if (sequence !== null && (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1)) return null;
  const quote = quoteFromFields({ ...record, seq: sequence === null ? null : String(sequence) });
  return quote && record.originalDeleted === true ? { ...quote, originalDeleted: true } : quote;
}

function quoteFromFields(data: Record<string, unknown>): BotGroupQuoteView | null {
  const { messageId, authorName, authorKind, excerpt, attachmentCount, attachmentName, seq } = data;
  if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId)) return null;
  if (typeof authorName !== 'string' || !authorName.trim() || Array.from(authorName).length > AUTHOR_NAME_MAX) return null;
  if (authorKind !== 'user' && authorKind !== 'bot') return null;
  if (typeof excerpt !== 'string' || Array.from(excerpt).length > BOT_GROUP_QUOTE_EXCERPT_MAX) return null;
  if (typeof attachmentCount !== 'number' || !Number.isInteger(attachmentCount) || attachmentCount < 0 || attachmentCount > 100) return null;
  if (attachmentName !== null && (typeof attachmentName !== 'string' || Array.from(attachmentName).length > ATTACHMENT_NAME_MAX)) return null;
  if ((attachmentCount === 0) !== (attachmentName === null)) return null;
  if (seq !== null && seq !== undefined && (typeof seq !== 'string' || !/^[1-9][0-9]{0,15}$/.test(seq))) return null;
  return {
    messageId,
    authorName: authorName.trim(),
    authorKind,
    excerpt: botGroupQuoteExcerpt(excerpt),
    attachmentCount,
    attachmentName,
    sequence: typeof seq === 'string' ? Number(seq) : null,
  };
}

export function readBotGroupQuote(content: readonly unknown[]): BotGroupQuoteView | null {
  for (const block of content) {
    const quote = readBotGroupQuoteCard(block);
    if (quote) return quote;
  }
  return null;
}

export type BotGroupQuoteDisplay =
  | { state: 'live'; authorName: string; excerpt: string; attachmentCount: number; attachmentName: string | null }
  | { state: 'snapshot'; authorName: string; excerpt: string; attachmentCount: number; attachmentName: string | null }
  | { state: 'deleted'; authorName: string };

type BotGroupQuoteSourceMessage = Pick<BotGroupMessageView, 'id' | 'deleted' | 'threadRootId' | 'authorName' | 'content' | 'attachments' | 'task'>;

export function resolveBotGroupQuote(
  quote: BotGroupQuoteView,
  loaded: readonly BotGroupQuoteSourceMessage[] | ReadonlyMap<string, BotGroupQuoteSourceMessage>,
  rootId?: string | null,
): BotGroupQuoteDisplay {
  const candidate = 'get' in loaded
    ? loaded.get(quote.messageId)
    : loaded.find((message) => message.id === quote.messageId && isBotGroupQuoteSource(message, rootId));
  const original = candidate && isBotGroupQuoteSource(candidate, rootId) ? candidate : undefined;
  if (quote.originalDeleted) return { state: 'deleted', authorName: original?.authorName || quote.authorName };
  if (!original) return { state: 'snapshot', authorName: quote.authorName, excerpt: botGroupQuoteExcerpt(quote.excerpt),
    attachmentCount: quote.attachmentCount, attachmentName: quote.attachmentName };
  if (original.deleted) return { state: 'deleted', authorName: original.authorName || quote.authorName };
  const attachments: readonly Pick<BotGroupAttachment, 'name'>[] = original.attachments;
  return {
    state: 'live',
    authorName: original.authorName || quote.authorName,
    excerpt: botGroupQuoteExcerpt(botGroupMessageSummaryText(original)),
    ...(attachments.length
      ? { attachmentCount: attachments.length, attachmentName: botGroupQuoteAttachmentName(attachments) }
      : { attachmentCount: quote.attachmentCount, attachmentName: quote.attachmentName }),
  };
}
