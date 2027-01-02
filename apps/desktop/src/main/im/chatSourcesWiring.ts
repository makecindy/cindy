import { feishuMemberBinding } from './feishu/memberAccessCore.js';
import { isDiscordLaneEnabled } from '@cindy/im';

import { discordChannelAccessStore } from './discord/channelAccessStore';
import { cachedFeishuGroupAvatar, feishuBotGroups } from './feishu/groupList';
import { discordIm, dingtalkIm, feishuIm, telegramIm, wecomIm } from './host';
import { ownerScopedImSecrets } from './ownerScopedStorage';
import { buildBotImConnectionChatSource } from './shared/botImChatSourceCore';
import {
  listBotImKnownGroups,
  liveBotImConnection,
  setBotImConnectionGroupMode,
} from './shared/botImConnectionRuntime';
import { readBotImConnection } from './shared/botImConnectionStore';
import { DINGTALK_PERSONAL_GROUP_WINDOW, WECOM_PERSONAL_GROUP_WINDOW } from './shared/channelGroupWindow';
import {
  imChatEntriesOfWindow as windowEntries,
  registerBotImChatSourceResolver,
  registerImChatSource,
  type ImChatEntry,
} from './shared/chatSources';
import { readTelegramBehavior, setTelegramGroupActivation } from './telegram/behaviorStore';
import { listTelegramKnownGroups } from './telegram/groupWindow';

export function registerPersonalImChatSources(): void {
  registerImChatSource('feishu', {
    botId: () => feishuIm.getBotAppId() || null,
    configuredBotId: () => ownerScopedImSecrets.read('feishu_bot_app_id')?.trim() || null,
    connected: () => feishuIm.getStatus().kind === 'connected',
    remote: (refresh) => feishuBotGroups(feishuIm, feishuIm.getBotAppId() ?? '', refresh),
    cachedAvatar: cachedFeishuGroupAvatar,
    memberAccessBinding: create => feishuMemberBinding(feishuIm, create),
  });
  registerImChatSource('telegram', {
    botId: () => telegramIm.botContextId || null,
    connected: () => telegramIm.getStatus().kind === 'connected',
    known: async (botId) => windowEntries(await listTelegramKnownGroups(botId)),
    members: {
      get: (chatId) => telegramIm.groupApprovalOf(chatId) === 'approved',
      set: (chatId, on, name) => telegramIm.setGroupApproval(chatId, on, name),
    },
    groupActivation: {
      get: (chatId) => readTelegramBehavior().groupActivation?.[chatId] === 'always' ? 'always' : 'mention',
      set: (chatId, mode) => {
        setTelegramGroupActivation(chatId, mode);
      },
    },
  });
  registerImChatSource('discord', {
    botId: () => discordIm.botContextId || null,
    connected: () => discordIm.getStatus().kind === 'connected',
    remote: async () => {
      const access = discordChannelAccessStore.read();
      return discordIm.listGuilds().flatMap((guild) => guild.channels
        .filter((channel) => isDiscordLaneEnabled(access, { guildId: guild.id, channelId: channel.id }))
        .map((channel): ImChatEntry => ({
          chatId: `${guild.id}/${channel.id}`,
          name: `${guild.name} #${channel.name}`,
          avatarUrl: null,
          kind: 'channel',
        })));
    },
  });
  registerImChatSource('dingtalk', {
    botId: () => dingtalkIm.getPublicState().appKey || null,
    connected: () => dingtalkIm.getStatus().kind === 'connected',
    known: async (botId) => windowEntries(await DINGTALK_PERSONAL_GROUP_WINDOW.listKnownGroups(botId)),
  });
  registerImChatSource('wecom', {
    botId: () => wecomIm.getConfigState().botId || null,
    connected: () => wecomIm.getStatus().kind === 'connected',
    known: async (botId) => windowEntries(await WECOM_PERSONAL_GROUP_WINDOW.listKnownGroups(botId)),
  });
  registerBotImChatSourceResolver((channel, connectionId) =>
    buildBotImConnectionChatSource(
      {
        readRecord: readBotImConnection,
        live: liveBotImConnection,
        listKnownGroups: listBotImKnownGroups,
        setGroupActivation: setBotImConnectionGroupMode,
      },
      channel,
      connectionId,
    ));
}
