import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getOwnedShareHost } from '@/features/device-link/ownedSharedTasks';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { getCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { stripStrictGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import type { Message } from '@/lib/ccAgent.types';
import { stripChatQuoteMarkerLines } from '@/lib/chatQuotes';
import { parseUserContent } from '@/lib/imageRef';
import { closeUnclosedCodeFences } from '@/lib/markdownCodeFences';
import { aroundMessagesByClientIdFor } from '@/lib/makerTransport';

type MessageTextFormat = 'display' | 'markdown';

function trimmedText(value: unknown, format: MessageTextFormat): string | null {
  if (typeof value !== 'string') return null;
  const text = format === 'markdown' ? value.trimEnd().replace(/^\s*[\r\n]/u, '') : value.trim();
  return text || null;
}

export function sessionMessageDisplayText(
  message: Message,
  format: MessageTextFormat = 'display',
  goalVerdicts: 'hide' | 'preserve' = 'hide',
): string | null {
  if (message.role === 'user') {
    const parsed = parseUserContent(message.content);
    const text = trimmedText(
      parsed.quotesEncoded ? stripChatQuoteMarkerLines(parsed.text) : parsed.text,
      format,
    );
    const attachmentNames = [
      ...parsed.images.map((image) => image.originalName),
      ...parsed.files.map((file) => file.name),
    ].filter(Boolean);
    if (format === 'markdown') {
      const names = attachmentNames
        .map((name) => name
          .replace(/[\\`*_{}[\]<>#!|]/g, '\\$&')
          .replace(/&(?=[a-z][a-z\d]*;)/gi, '&amp;')
          .replace(/[\r\n]+/g, ' ')
          .trim())
        .join(' · ')
        .replace(/^([-+])(?=\s)/, '\\$1')
        .replace(/^(\d+)(\.)(?=\s)/, '$1\\$2');
      if (text && names) return `${closeUnclosedCodeFences(text)}\n\n${names}`;
      return text || names || null;
    }
    if (text) return text;
    return attachmentNames.length > 0 ? attachmentNames.join(' · ') : null;
  }

  if (message.role === 'assistant') {
    const assistantText = (text: string) =>
      trimmedText(goalVerdicts === 'hide' ? stripStrictGoalVerdictBlock(text) : text, format);
    if (typeof message.content === 'string') return assistantText(message.content);

    if (Array.isArray(message.content)) {
      const text = message.content
        .flatMap((block) => {
          if (!block || typeof block !== 'object') return [];
          const candidate = block as { type?: unknown; text?: unknown };
          return candidate.type === 'text' && typeof candidate.text === 'string'
            ? [candidate.text]
            : [];
        })
        .join('');
      return assistantText(text);
    }
  }

  return null;
}

function readsFromLinkedDevice(sessionId: string, deviceId: string): boolean {
  const source = getSessionDeviceId(sessionId);
  const host = getOwnedShareHost(deviceId, sessionId) ?? deviceId;
  return deviceId === 'local' || host === getCurrentAuthDeviceId()
    ? source === undefined
    : source === host;
}

export async function resolveSessionMessageText(
  sessionId: string,
  clientId: string,
  deviceId?: string | null,
): Promise<string | null> {
  const owner = getDataOwnerGeneration();
  if (deviceId && !readsFromLinkedDevice(sessionId, deviceId)) return null;
  const rows = await aroundMessagesByClientIdFor(sessionId, clientId, { radius: 0 });
  if (deviceId && (!isDataOwnerGenerationCurrent(owner) || !readsFromLinkedDevice(sessionId, deviceId))) return null;
  const target = rows.find((message) => message.clientId === clientId);
  return target ? sessionMessageDisplayText(target) : null;
}
