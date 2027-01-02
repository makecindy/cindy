
import type {
  IMAttachment,
  IMHostFileStaging,
  IMHostMediaCache,
  IMMessageEvent,
  IMUnsupportedEntry,
} from '../types.js';
import { classifyInboundAttachment } from '../inboundKind.js';
import { encodeMessageId } from './codec.js';

const MAX_INBOUND_FILE_BYTES = 50 * 1024 * 1024;

export interface MessageLike {
  id: string;
  content?: string | null;
  reference?: { messageId?: string | null; channelId?: string | null } | null;
  message_reference?: { message_id?: string | null; channel_id?: string | null } | null;
  author: { id: string; username?: string; globalName?: string | null };
  channelId?: string;
  channel?: { id?: string; name?: string };
  attachments?: Iterable<AttachmentLike> | { values(): IterableIterator<AttachmentLike> };
  stickers?: Iterable<StickerLike> | { values(): IterableIterator<StickerLike> };
  type?: string | number;
}

export type GuildMessageLike = MessageLike & {
  guildId?: string | null;
  guild?: { name?: string } | null;
  channel?: {
    id?: string;
    name?: string;
    type?: number;
    parentId?: string | null;
    parent?: { name?: string } | null;
  };
  member?: { displayName?: string | null } | null;
  mentions?: { has(user: string, options?: Record<string, boolean>): boolean };
};

export interface AttachmentLike {
  id?: string;
  name?: string;
  filename?: string;
  url: string;
  size: number;
  contentType?: string | null;
}

export interface StickerLike {
  id?: string;
  name?: string;
}

export interface InboundRoute {
  senderId: string;
  text: string;
  interactionSource: NonNullable<IMMessageEvent['interactionSource']>;
  speaker: NonNullable<IMMessageEvent['speaker']>;
}

export interface InboundContext {
  contextId: string;
  download: (url: string) => Promise<Uint8Array>;
  media?: IMHostMediaCache;
  files?: IMHostFileStaging;
  stagedDiscards?: Array<() => Promise<void>>;
}

export async function normalizeInboundMessage(
  m: MessageLike,
  ctx: InboundContext,
  route?: InboundRoute,
): Promise<IMMessageEvent | null> {
  const chatId = m.channelId ?? m.channel?.id ?? '';
  if (!chatId) {
    return null;
  }
  const attachments: IMAttachment[] = [];
  const unsupported: IMUnsupportedEntry[] = [];

  for (const sticker of iterableValues(m.stickers)) {
    unsupported.push({ type: 'sticker', label: sticker.name ?? sticker.id ?? 'sticker' });
  }

  const messageAttachments = iterableValues(m.attachments);
  if (isVoiceMessage(m) && messageAttachments.length === 0) {
    unsupported.push({ type: 'audio', label: 'audio message' });
  }

  for (let i = 0; i < messageAttachments.length; i += 1) {
    const attachment = messageAttachments[i];
    const originalName = attachment.name ?? attachment.filename ?? attachment.id ?? 'attachment';
    const token = attachment.id ?? `${m.id}-${i}`;
    const { kind: destination, mimeType } = classifyInboundAttachment(attachment.contentType, originalName);
    const unsupportedType =
      destination === 'av' ? (mimeType.startsWith('audio/') ? 'audio' : 'video') : destination;

    if (attachment.size > MAX_INBOUND_FILE_BYTES) {
      unsupported.push({ type: 'oversize', label: originalName });
      continue;
    }
    const canStore =
      destination === 'image'
        ? Boolean(ctx.media)
        : destination === 'av'
          ? Boolean(ctx.media?.cacheMedia)
          : Boolean(ctx.files);
    if (!canStore) {
      unsupported.push({ type: unsupportedType, label: originalName });
      continue;
    }

    let buffer: Uint8Array;
    try {
      buffer = await ctx.download(attachment.url);
    } catch {
      unsupported.push({ type: 'download', label: originalName });
      continue;
    }
    try {
      if (destination === 'image') {
        const promoted = await ctx.media!.cacheImage({ integration: 'discord', token, buffer, mimeType, staging: true });
        if (promoted.discard) ctx.stagedDiscards?.push(promoted.discard);
        attachments.push({
          kind: 'image',
          absPath: promoted.absPath,
          originalName,
          mimeType: promoted.mimeType ?? mimeType,
          url: promoted.url,
        });
      } else if (destination === 'av') {
        const stored = await ctx.media!.cacheMedia!({ integration: 'discord', token, buffer, mimeType });
        if (stored.discard) ctx.stagedDiscards?.push(stored.discard);
        attachments.push({
          kind: 'file',
          absPath: stored.absPath,
          originalName,
          mimeType: stored.mimeType,
          url: stored.url,
        });
      } else {
        const staged = await ctx.files!.stage({ integration: 'discord', buffer, fileName: originalName });
        ctx.stagedDiscards?.push(staged.discard);
        attachments.push({ kind: 'file', absPath: staged.absPath, originalName, mimeType });
      }
    } catch {
      unsupported.push({ type: unsupportedType, label: originalName });
    }
  }

  const referenceId = m.reference?.messageId ?? m.message_reference?.message_id;
  const referenceChannel = m.reference?.channelId ?? m.message_reference?.channel_id;
  return {
    channelName: 'discord',
    interactionSource: route?.interactionSource ?? {
      chatName: m.channel?.name ?? m.author.globalName ?? m.author.username,
      senderName: m.author.globalName ?? m.author.username ?? m.author.id,
      messageUrl: `https://discord.com/channels/@me/${chatId}/${m.id}`,
    },
    senderId: route?.senderId ?? m.author.id,
    chatId,
    contextId: ctx.contextId,
    messageId: encodeMessageId(chatId, m.id),
    text: route ? route.text : (m.content ?? ''),
    ...(route ? { invoked: true, speaker: route.speaker } : {}),
    attachments,
    unsupported,
    threadTs: undefined,
    scopeKey: undefined,
    ...(referenceId ? { discordReplyReference: { messageId: referenceId, channelId: referenceChannel ?? undefined } } : {}),
    raw: m,
  };
}

function iterableValues<T>(source: Iterable<T> | { values(): IterableIterator<T> } | undefined): T[] {
  if (!source) return [];
  if (hasValues<T>(source)) return Array.from(source.values());
  return Array.from(source);
}

function hasValues<T>(source: unknown): source is { values(): IterableIterator<T> } {
  return (
    typeof source === 'object' &&
    source !== null &&
    'values' in source &&
    typeof (source as { values?: unknown }).values === 'function'
  );
}

function isVoiceMessage(m: MessageLike): boolean {
  return m.type === 'voice' || m.type === 'VoiceMessage';
}

export function isBotMentioned(
  m: { mentions?: { has(user: string, options?: Record<string, boolean>): boolean } },
  botUserId: string,
): boolean {
  if (!botUserId || !m.mentions) return false;
  return m.mentions.has(botUserId, { ignoreRoles: true, ignoreEveryone: true });
}

export function stripBotMention(content: string, botUserId: string): string {
  if (!botUserId) return content.trim();
  return content.split(`<@${botUserId}>`).join('').split(`<@!${botUserId}>`).join('').trim();
}
