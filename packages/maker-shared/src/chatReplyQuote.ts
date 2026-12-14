export interface ChatReplyQuote {
  clientId: string;
  role: 'user' | 'assistant';
  excerpt: string;
}

export const CHAT_REPLY_QUOTE_EXCERPT_MAX = 280;

export function chatReplyQuoteExcerpt(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= CHAT_REPLY_QUOTE_EXCERPT_MAX) return line;
  let end = CHAT_REPLY_QUOTE_EXCERPT_MAX - 1;
  const high = line.charCodeAt(end - 1);
  const low = line.charCodeAt(end);
  if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1;
  return `${line.slice(0, end)}…`;
}

export function readChatReplyQuote(value: unknown): ChatReplyQuote | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.clientId !== 'string' || !raw.clientId || raw.clientId.length > 256) return null;
  if (raw.role !== 'user' && raw.role !== 'assistant') return null;
  if (typeof raw.excerpt !== 'string') return null;
  return { clientId: raw.clientId, role: raw.role, excerpt: chatReplyQuoteExcerpt(raw.excerpt) };
}
