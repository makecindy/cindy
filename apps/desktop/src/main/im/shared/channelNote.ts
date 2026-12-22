import type { IMMessageEvent } from '@cindy/im';
import { formatSourceRef, sanitizeSourceName } from '@cindy/maker-shared/message-source';

import { imChannelDisplayName, type ImMessageOrigin } from '../../../shared/imMessageSource';

export interface ImChannelNoteSource {
  chatKind: 'direct' | 'group';
  chatId?: string;
  chatName?: string;
  senderId?: string;
  senderName?: string;
  senderIsOwner?: boolean;
  toolsHint?: string;
}

function channelLabel(channel: string): string | null {
  const name = imChannelDisplayName(channel);
  if (!name) return null;
  return /^[A-Za-z]/.test(name) ? ` ${name} ` : name;
}

export function buildImChannelNote(channel: string, source: ImChannelNoteSource): string | null {
  const label = channelLabel(channel);
  if (!label) return null;
  const chatRef = formatSourceRef(
    source.chatKind === 'group' ? source.chatName : undefined,
    'chat_id',
    source.chatId,
  );
  const where = source.chatKind === 'group' ? `${label}群${chatRef}` : `${label}私聊${chatRef}`;
  const guestDm = source.chatKind === 'direct' && source.senderIsOwner === false;
  const groupOwner = source.chatKind === 'group' && source.senderIsOwner === true;
  const notOwner = guestDm || (source.chatKind === 'group' && source.senderIsOwner === false);
  const senderRef =
    source.chatKind === 'group' || guestDm
      ? formatSourceRef(source.senderName, 'user_id', source.senderId)
      : '';
  const sender = senderRef
    ? `，发言人${senderRef}${notOwner ? '，不是用户本人' : groupOwner ? '，是用户本人' : ''}`
    : notOwner
      ? '，发言人不是用户本人'
      : groupOwner
        ? '，发言人是用户本人'
        : '';
  const tools = source.toolsHint?.trim() ? `${source.toolsHint.trim()}` : '';
  return `[渠道说明] 系统追加，不是用户消息。本条来自${where}${sender}。${tools}`.replace(/ {2,}/g, ' ');
}

export function imMessageOriginFor(
  event: Pick<IMMessageEvent, 'speaker' | 'interactionSource'>,
  source: ImChannelNoteSource | null | undefined,
): ImMessageOrigin | undefined {
  const sender = event.speaker
    ? (() => {
        const id = event.speaker.id?.trim() || undefined;
        const name = distinctName(event.speaker.name || event.interactionSource?.senderName, id);
        return { isOwner: event.speaker.isOwner === true, ...(id ? { id } : {}), ...(name ? { name } : {}) };
      })()
    : undefined;
  const chat = source
    ? {
        kind: source.chatKind,
        ...(source.chatKind === 'group' && source.chatName ? { name: source.chatName } : {}),
      }
    : undefined;
  if (!sender && !chat) return undefined;
  return { ...(chat ? { chat } : {}), ...(sender ? { sender } : {}) };
}

export function imChannelNoteDirectSourceFromEvent(
  event: Pick<IMMessageEvent, 'chatId' | 'speaker' | 'interactionSource'>,
): ImChannelNoteSource {
  const chatId = event.chatId?.trim() || undefined;
  const direct: ImChannelNoteSource = { chatKind: 'direct', ...(chatId ? { chatId } : {}) };
  if (!event.speaker || event.speaker.isOwner) return direct;
  const senderId = event.speaker.id?.trim() || undefined;
  const senderName = distinctName(
    event.speaker.name || event.interactionSource?.senderName,
    senderId,
  );
  return {
    ...direct,
    senderIsOwner: false,
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
  };
}

function distinctName(name: string | undefined, id: string | undefined): string | undefined {
  const safe = sanitizeSourceName(name);
  if (!safe) return undefined;
  return id && safe === id.trim() ? undefined : safe;
}

export function imChannelNoteSourceFromEvent(
  event: Pick<IMMessageEvent, 'chatId' | 'speaker' | 'interactionSource'>,
  options: { omitSender?: boolean } = {},
): ImChannelNoteSource {
  const chatId = event.chatId?.trim() || undefined;
  if (!event.speaker) return { chatKind: 'direct', ...(chatId ? { chatId } : {}) };
  const chatName = distinctName(event.interactionSource?.chatName, chatId);
  const group: ImChannelNoteSource = {
    chatKind: 'group',
    ...(chatId ? { chatId } : {}),
    ...(chatName ? { chatName } : {}),
  };
  if (options.omitSender) return group;
  const senderId = event.speaker.id?.trim() || undefined;
  const senderName = distinctName(
    event.speaker.name || event.interactionSource?.senderName,
    senderId,
  );
  return {
    ...group,
    ...(event.speaker.isOwner === true ? { senderIsOwner: true } : {}),
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
  };
}
