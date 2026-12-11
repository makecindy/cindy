import type { Message } from '@/lib/ccAgent.types';
import { stripChatQuoteMarkerLines } from '@/lib/chatQuotes';
import { parseUserContent } from '@/lib/imageRef';
import { aroundMessagesByClientIdFor } from '@/lib/makerTransport';

function trimmedText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function sessionMessageDisplayText(message: Message): string | null {
  if (message.role === 'user') {
    const parsed = parseUserContent(message.content);
    const text = parsed.quotesEncoded
      ? stripChatQuoteMarkerLines(parsed.text).trim()
      : parsed.text.trim();
    if (text) return text;

    const attachmentNames = [
      ...parsed.images.map((image) => image.originalName),
      ...parsed.files.map((file) => file.name),
    ].filter(Boolean);
    return attachmentNames.length > 0 ? attachmentNames.join(' · ') : null;
  }

  if (message.role === 'assistant') {
    const direct = trimmedText(message.content);
    if (direct) return direct;

    if (Array.isArray(message.content)) {
      const text = message.content
        .flatMap((block) => {
          if (!block || typeof block !== 'object') return [];
          const candidate = block as { type?: unknown; text?: unknown };
          return candidate.type === 'text' && typeof candidate.text === 'string'
            ? [candidate.text]
            : [];
        })
        .join('')
        .trim();
      return text || null;
    }
  }

  return null;
}

export async function resolveSessionMessageText(
  sessionId: string,
  clientId: string,
): Promise<string | null> {
  const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 0 });
  const target = rows.find((message) => message.clientId === clientId);
  return target ? sessionMessageDisplayText(target) : null;
}
