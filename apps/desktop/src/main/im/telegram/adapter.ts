import { captureImContext } from '../../../shared/imMessageSource';

import fs from 'node:fs';
import type { TelegramIM } from '@cindy/im';
import { decodeTelegramLaneUserId, decodeTelegramMessageId, encodeTelegramLaneUserId } from '@cindy/im';

import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { companionConnectionRouteKeyPrefix, parseLaneRouteKey } from '../shared/imBotBindingRoute';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';
import {
  buildTelegramGroupContextPrefix,
  buildTelegramHistoryMediaNote,
  buildTelegramReplyContextBlock,
} from './groupWindow';
import { readTelegramPersona } from './behaviorStore';
import { createTelegramGuestTurnPermissionPolicy } from './permissionPolicy';
import { telegramUiText, ui, PROCESSING_EMOJI } from './uiText';
import type { GroupHistoryAccessScope } from '../shared/groupHistoryAccess';
import type { TelegramToolScope } from '../shared/channelToolScope';
import { imChannelNoteDirectSourceFromEvent, imChannelNoteSourceFromEvent } from '../shared/channelNote';
import type { AmbientReplyJudge } from '../shared/ambientReplyJudge';

function ensureWorkingDir(botId: string): string {
  const dir = ownerScopedImUserDataPath('im-working-dir', `telegram-${botId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sessionSafeUserId(userId: string): string {
  return userId.replace(/\//g, '-');
}

function personaBlock(): string {
  const persona = readTelegramPersona();
  const soul = persona.soul.trim();
  if (!persona.botName && !soul) return '';
  const nameLine = persona.botName ? `你的名字: ${persona.botName}\n` : '';
  return `<bot_persona>\n${nameLine}${soul}\n</bot_persona>\n\n`;
}

async function describePersonaForAmbientJudge(): Promise<{ name: string; description: string }> {
  const persona = readTelegramPersona();
  return { name: persona.botName, description: persona.soul };
}

function sanitizeSpeakerText(value: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f\u200b]/g, ' ');
  return cleaned.trim().slice(0, 64);
}

export const TELEGRAM_TOOLS_HINT =
  '本轮可直接用 cindy_telegram_bot 工具操作 Telegram Bot API(发文字 / 媒体 / 投票、表情、置顶、下载对方发来的文件、群信息、call_api 任意方法), 默认目标就是本条所在对话。';

export interface TelegramAdapterOptions {
  supportsChannelTools?: boolean;
  historyMediaToolsAvailable?: boolean;
  companionBotId?: string | (() => string | null);
  ambientReplyJudge?: AmbientReplyJudge;
  describeSelfForAmbientJudge?: () => Promise<{ name: string; description: string }>;
}

const AMBIENT_HISTORY_IMAGE_MAX_AGE_MS = 2 * 60 * 1_000;
const AMBIENT_HISTORY_MAX_IMAGES = 2;

export function buildTelegramAdapter(
  telegramIm: TelegramIM,
  config: ImOrchestratorConfig,
  options: TelegramAdapterOptions = {},
): ImChannelAdapter {
  const isCompanion = (): boolean => Boolean(
    typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId,
  );
  const connectedBotContext = (botId: string) => {
    const companion = typeof options.companionBotId === 'function' ? options.companionBotId() : options.companionBotId;
    const status = telegramIm.getStatus?.();
    return botId && companion === botId && status?.kind === 'connected' && telegramIm.getOwnerUserId()
      ? status.appId : null;
  };
  return {
    channel: 'telegram',
    getBotDisplayName: () => telegramIm.botName,
    im: telegramIm,
    output: { kind: 'rich-card', im: telegramIm },
    config,
    ui,
    get interactionExpiredNotice() { return telegramUiText.expiredCardNotice; },
    sessions: {
      source: 'telegram',
      sessionIdFor: (botId, userId) => `telegram_${botId}_${sessionSafeUserId(userId)}`,
      createTaskOnNew: true,
      defaultTitle: (userId) =>
        decodeTelegramLaneUserId(userId)
          ? `[TG·群] ${userId.slice(-6)}`
          : `[TG·DM] ${userId.slice(-6)}`,
      generatedTitlePrefix: 'Telegram · ',
      workspaceKind: 'dialogue',
      ensureWorkingDir,
      extraInsertColumns: (botId, userId) => ({
        imBotContextId: botId,
        imUserId: userId,
      }),
    },
    processingEmoji: PROCESSING_EMOJI,
    queuedEmoji: '👀',
    terminalReactionEmoji: (kind) => (kind === 'error' ? '👎' : null),
    projectSwitching: true,
    connectedOwnerChatForInput(botId, input) {
      const direct = input.telegramDirectReply;
      const owner = telegramIm.getOwnerUserId();
      const appId = owner ? connectedBotContext(botId) : null;
      return appId && direct?.companionId === botId && direct.botContextId === appId &&
        direct.userId === owner ? direct.userId : undefined;
    },
    connectedChatForLane(botId, routeKey) {
      const appId = connectedBotContext(botId);
      if (!appId) return undefined;
      const prefix = companionConnectionRouteKeyPrefix('telegram', appId);
      const lane = parseLaneRouteKey(prefix, routeKey);
      if (!lane || lane.kind === 'guest-dm') return undefined;
      if (!/^-?\d+$/.test(lane.chatId) || (lane.threadId !== null && !/^\d+$/.test(lane.threadId))) return undefined;
      const canonicalRouteKey = lane.threadId === null
        ? `${prefix}g:${lane.chatId}`
        : `${prefix}g:${lane.chatId}:t:${lane.threadId}`;
      if (routeKey !== canonicalRouteKey) return undefined;
      return encodeTelegramLaneUserId(lane.chatId, lane.threadId);
    },
    companionLane: (userId) => {
      const lane = decodeTelegramLaneUserId(userId);
      if (lane) return { kind: 'group', chatId: lane.chatId, threadId: lane.threadId };
      return userId === telegramIm.getOwnerUserId() ? { kind: 'owner-dm' } : { kind: 'guest-dm', userId };
    },
    buildVendorOptions: (userId) => ({ telegramChatId: userId, source: 'telegram' }),
    ambientTurnGate: async (event) => {
      const judge = options.ambientReplyJudge;
      if (!judge || event.ambient !== true) return 'proceed';
      const lane = decodeTelegramLaneUserId(event.senderId);
      if (!lane) return 'proceed';
      let triggerMessageId = '';
      try {
        triggerMessageId = decodeTelegramMessageId(event.messageId).messageId;
      } catch {
        triggerMessageId = '';
      }
      const [assembly, self] = await Promise.all([
        buildTelegramGroupContextPrefix({
          botId: event.contextId,
          chatId: lane.chatId,
          threadId: lane.threadId,
          cursorScope: lane.threadId,
          triggerMessageId,
        }).catch(() => ({ prefix: '' })),
        (isCompanion() && options.describeSelfForAmbientJudge ? options.describeSelfForAmbientJudge : describePersonaForAmbientJudge)().catch(() => ({
          name: '',
          description: '',
        })),
      ]);
      const speaker = event.speaker
        ? `[speaker] ${sanitizeSpeakerText(event.speaker.name)}` +
          (event.speaker.username ? ` (@${sanitizeSpeakerText(event.speaker.username)})` : '') +
          (event.speaker.isOwner ? ' · owner' : '')
        : '';
      const verdict = await judge({
        botName: self.name || telegramIm.botName,
        botDescription: self.description,
        groupContext: assembly.prefix,
        speaker,
        text: event.text,
        ...(event.replyContext
          ? { replyTo: { author: event.replyContext.author, text: event.replyContext.text } }
          : {}),
      });
      return verdict === 'skip' ? 'skip' : 'proceed';
    },
    turnPermissionPolicyFor: (event) => {
      if (!event.speaker) return undefined;
      if (event.speaker.isOwner === true) return undefined;
      return createTelegramGuestTurnPermissionPolicy(event.messageId, event.speaker.isOwner);
    },
    isCompanionBot: isCompanion,
    groupHistoryAccessFor: (event): GroupHistoryAccessScope | undefined => {
      const lane = decodeTelegramLaneUserId(event.senderId);
      if (
        !lane &&
        !(event.speaker ? event.speaker.isOwner : event.senderId === telegramIm.getOwnerUserId())
      ) return undefined;
      const provider = `telegram-personal:${event.contextId}`;
      return {
        access: lane ? 'lane' : 'owner',
        provider,
        readImage: (fileId) => telegramIm.readGroupHistoryImage(fileId),
        lane: lane ? { provider, chatId: lane.chatId, threadId: lane.threadId } : null,
      };
    },
    channelNoteSourceFor: (event) => ({
      ...(decodeTelegramLaneUserId(event.senderId)
        ? imChannelNoteSourceFromEvent(event, { omitSender: true })
        : imChannelNoteDirectSourceFromEvent(event)),
      ...(options.supportsChannelTools === false ? {} : { toolsHint: TELEGRAM_TOOLS_HINT }),
    }),
    replyMediaScopeFor: (laneUserId) => ({ im: telegramIm, laneUserId }),
    channelToolScopeFor: (event) => {
      const lane = decodeTelegramLaneUserId(event.senderId);
      const chatId = (lane ? lane.chatId : event.senderId)?.trim() || '';
      if (!chatId) return undefined;
      const owner = telegramIm.getOwnerUserId?.() || '';
      const requesterIsOwner = Boolean(owner) && (
        lane
          ? event.speaker?.isOwner === true && event.speaker.id === owner
          : event.speaker
            ? event.speaker.isOwner === true && event.speaker.id === owner
            : event.senderId === owner
      );
      const chatKind = lane ? 'group' : 'direct';
      const companion = isCompanion();
      const initialStatus = telegramIm.getStatus?.();
      const initialAppId = initialStatus?.kind === 'connected' ? initialStatus.appId : null;
      const assertCurrent = () => {
        event.assertCurrent?.();
        if (isCompanion() !== companion) throw new Error('TELEGRAM_SCOPE_COMPANION_CHANGED');
        if (typeof telegramIm.getStatus === 'function') {
          const liveStatus = telegramIm.getStatus();
          if (liveStatus.kind !== 'connected' || initialAppId === null || liveStatus.appId !== initialAppId) {
            throw new Error('TELEGRAM_CONNECTION_CHANGED');
          }
        }
        if (requesterIsOwner && telegramIm.getOwnerUserId?.() !== owner) {
          throw new Error('TELEGRAM_OWNER_CHANGED');
        }
      };
      if (options.supportsChannelTools === false) {
        return {
          channel: 'telegram',
          botId: event.contextId,
          laneUserId: event.senderId,
          chatId,
          chatKind,
          requesterIsOwner,
          companion,
          assertCurrent,
        };
      }
      let triggerMessageId = '';
      try {
        triggerMessageId = decodeTelegramMessageId(event.messageId).messageId;
      } catch {
        triggerMessageId = '';
      }
      return {
        channel: 'telegram',
        im: telegramIm,
        botId: event.contextId,
        laneUserId: event.senderId,
        chatId,
        threadId: lane ? lane.threadId : '',
        chatKind,
        requesterIsOwner,
        triggerMessageId,
        companion,
        assertCurrent,
      } satisfies TelegramToolScope;
    },
    prepareAgentTurnText: async (event) => {
      const lane = decodeTelegramLaneUserId(event.senderId);
      const replyBlock = event.replyContext
        ? buildTelegramReplyContextBlock(event.replyContext, event.text)
        : '';
      const persona = isCompanion() ? '' : personaBlock();
      if (!lane) {
        if (!replyBlock && !persona) return null;
        return {
          agentText: `${persona}${replyBlock}${event.text}`,
          contextSnapshot: captureImContext({ replyPrefix: replyBlock, replyMessageCount: 1 }),
          ...(event.replyContext ? { replyContext: event.replyContext } : {}),
        };
      }
      const { messageId: triggerMessageId } = decodeTelegramMessageId(event.messageId);
      const assembly = await buildTelegramGroupContextPrefix({
        botId: event.contextId,
        chatId: lane.chatId,
        threadId: lane.threadId,
        cursorScope: lane.threadId,
        triggerMessageId,
        replyMessageId: event.replyContext?.messageId,
        reservedChars: replyBlock.length,
        reservedMessages: event.replyContext ? 1 : 0,
        historyMediaToolsAvailable:
          options.historyMediaToolsAvailable ?? (options.supportsChannelTools !== false),
      });
      const historyMedia = event.ambient
        ? event.speaker?.id && (assembly.messageIds?.length ?? 0) > 0
          ? await telegramIm
              .collectGroupHistoryMedia(
                lane.chatId,
                assembly.messageIds ?? [],
                event.telegramHistoryTrigger ?? event.raw as Parameters<TelegramIM['collectGroupHistoryMedia']>[2],
                {
                  provided: event.attachments,
                  imagesOnly: true,
                  sameSenderId: event.speaker.id,
                  maxAgeMs: AMBIENT_HISTORY_IMAGE_MAX_AGE_MS,
                  maxImages: AMBIENT_HISTORY_MAX_IMAGES,
                },
              )
              .catch(() => ({ attachments: [], unavailable: [] }))
          : { attachments: [], unavailable: [] }
        : await telegramIm
            .collectGroupHistoryMedia(
              lane.chatId,
              assembly.messageIds ?? [],
              event.telegramHistoryTrigger ?? event.raw as Parameters<TelegramIM['collectGroupHistoryMedia']>[2],
              { attachmentMessageIds: assembly.attachmentMessageIds, provided: event.attachments },
            )
            .catch(() => ({ attachments: [], unavailable: ['历史附件读取失败，未提供原件'] }));
      const historyMediaNote = buildTelegramHistoryMediaNote({
        provided: historyMedia.attachments,
        unavailable: historyMedia.unavailable,
      });
      const ambientBlock = event.ambient
        ? '<ambient_mode>\n本条群消息不是对你的直接召唤(该群开启了全响应模式)。' +
          '只在你确有价值可补充时回复; 与你无关或不需要你插话时, ' +
          '只输出 NO_REPLY(不带任何其它字符)。\n</ambient_mode>\n'
        : '';
      const speakerLine = event.speaker
        ? `[发言人] ${sanitizeSpeakerText(event.speaker.name)}` +
          (event.speaker.username ? ` (@${sanitizeSpeakerText(event.speaker.username)})` : '') +
          ` · id:${event.speaker.id}${event.speaker.isOwner ? ' · 绑定用户' : ''}\n`
        : '';
      return {
        agentText: `${persona}${ambientBlock}${assembly.prefix}${historyMediaNote.modelText}${replyBlock}${speakerLine}${event.text}`,
        contextSnapshot: captureImContext({
          groupPrefix: assembly.prefix.replace(
            '\n</group_chat_context>',
            () => `${historyMediaNote.displayText ? `\n${historyMediaNote.displayText}` : ''}\n</group_chat_context>`,
          ),
          groupMessageCount: assembly.messageCount,
          replyPrefix: replyBlock,
          replyMessageCount: 1,
        }),
        ...(event.replyContext ? { replyContext: event.replyContext } : {}),
        ...(historyMedia.attachments.length > 0
          ? {
              contextAttachments: historyMedia.attachments.map((att) => ({
                kind: att.kind,
                absPath: att.absPath,
                originalName: att.originalName,
                mimeType: att.mimeType,
                ...(att.url ? { url: att.url } : {}),
              })),
            }
          : {}),
        commit: async () => {
          await assembly.commit();
        },
      };
    },
  };
}
