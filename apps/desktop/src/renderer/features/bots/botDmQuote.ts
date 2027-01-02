import { useSyncExternalStore } from 'react';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import { richAnswerText } from '@cindy/maker-shared/rich-answer';
import { forwardedRequestDisplayText } from '@cindy/maker-shared/message-source';

import { isFeishuIm, resolveUserDisplayText } from '@/components/chat/userMessageDisplayText';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { BotGroupQuoteDisplay } from '../../../shared/botGroupChat';
import { chatReplyQuoteExcerpt, type ChatReplyQuote } from '../../../shared/chatReplyQuote';

const pending = new Map<string, ChatReplyQuote>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

export function setPendingBotReplyQuote(sessionId: string, quote: ChatReplyQuote | null): void {
  if (quote) pending.set(sessionId, quote);
  else if (!pending.delete(sessionId)) return;
  notify();
}

export function getPendingBotReplyQuote(sessionId: string | null | undefined): ChatReplyQuote | null {
  return sessionId ? pending.get(sessionId) ?? null : null;
}

export function clearSentBotReplyQuote(sessionId: string, sent: ChatReplyQuote): void {
  if (pending.get(sessionId) === sent) setPendingBotReplyQuote(sessionId, null);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function usePendingBotReplyQuote(sessionId: string | null | undefined): ChatReplyQuote | null {
  return useSyncExternalStore(subscribe, () => getPendingBotReplyQuote(sessionId), () => null);
}

type QuotableMessage = Pick<ChatMessage, 'clientId' | 'role' | 'content' | 'images' | 'files' | 'automationOrigin' | 'hookSource'>;

function readableText(message: QuotableMessage): string {
  if (message.role === 'assistant') return richAnswerText(stripGoalVerdictBlock(message.content));
  if (isFeishuIm(message.hookSource?.im)) return resolveUserDisplayText(message);
  return message.automationOrigin?.kind === 'session' && !message.hookSource
    ? forwardedRequestDisplayText(message.content) : message.content;
}

function attachmentSummary(message: QuotableMessage | undefined): { count: number; name: string | null } {
  const names = [
    ...(message?.images ?? []).map((image) => ('originalName' in image ? image.originalName : undefined)),
    ...(message?.files ?? []).map((file) => file.name),
  ].filter((name): name is string => typeof name === 'string' && name.length > 0);
  return { count: names.length, name: names[0] ?? null };
}

export function botReplyQuoteFor(message: QuotableMessage): ChatReplyQuote | null {
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  const excerpt = chatReplyQuoteExcerpt(readableText(message));
  const attachments = attachmentSummary(message);
  return { clientId: message.clientId, role: message.role, excerpt: excerpt || attachments.name || '' };
}

export function botReplyQuoteDisplay(
  quote: ChatReplyQuote,
  original: QuotableMessage | undefined,
  names: { owner: string; companion: string },
): BotGroupQuoteDisplay {
  const authorName = quote.role === 'assistant' ? names.companion : names.owner;
  if (!original) {
    return { state: 'snapshot', authorName, excerpt: quote.excerpt, attachmentCount: 0, attachmentName: null };
  }
  const attachments = attachmentSummary(original);
  return {
    state: 'live',
    authorName,
    excerpt: chatReplyQuoteExcerpt(readableText(original)),
    attachmentCount: attachments.count,
    attachmentName: attachments.name,
  };
}
