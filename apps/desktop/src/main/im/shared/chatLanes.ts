import {
  decodeDingTalkLaneUserId,
  decodeDiscordLaneUserId,
  decodeFeishuLaneUserId,
  decodeTelegramLaneUserId,
  decodeWecomLane,
} from '@cindy/im';

import { IM_CHAT_DM_KEY, isImChatId, type ImChatSettingsChannel } from '../../../shared/imChatSettings.js';

export function imChatIdOfLane(channel: ImChatSettingsChannel, userId: string): string | null {
  const chatId = (() => {
    switch (channel) {
      case 'feishu':
        return decodeFeishuLaneUserId(userId)?.chatId ?? null;
      case 'telegram':
        return decodeTelegramLaneUserId(userId)?.chatId ?? null;
      case 'discord': {
        const lane = decodeDiscordLaneUserId(userId);
        return lane ? `${lane.guildId}/${lane.channelId}` : null;
      }
      case 'dingtalk':
        return decodeDingTalkLaneUserId(userId)?.conversationId ?? null;
      case 'wecom':
        try {
          const lane = decodeWecomLane(userId);
          return lane.kind === 'group' ? lane.targetId : null;
        } catch {
          return null;
        }
      case 'imessage':
        return isImChatId('imessage', userId) ? userId : null;
    }
  })();
  return chatId && isImChatId(channel, chatId) ? chatId : null;
}

export function imChatSettingsKeyOfLane(channel: ImChatSettingsChannel, userId: string): string {
  return imChatIdOfLane(channel, userId) ?? IM_CHAT_DM_KEY;
}
