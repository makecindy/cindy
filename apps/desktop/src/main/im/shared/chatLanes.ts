/**
 * 群 lane（编排层的 userId）→「群聊」总表里的群 ID。私聊与认不出的路由键返回 null。
 * 话题 / thread 跟随所属的群（Discord 跟随父频道）。
 */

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
    }
  })();
  return chatId && isImChatId(channel, chatId) ? chatId : null;
}

/**
 * 「群聊和私聊」总表里这条路由键对应的设置键：群（含话题）取群 ID，其余都是私聊，共用 `IM_CHAT_DM_KEY`。
 * 只给建任务时读按聊天的设置用；群成员准入与群名单仍用 `imChatIdOfLane`，不把私聊当群。
 */
export function imChatSettingsKeyOfLane(channel: ImChatSettingsChannel, userId: string): string {
  return imChatIdOfLane(channel, userId) ?? IM_CHAT_DM_KEY;
}
