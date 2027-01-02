import { isDiscordLaneAdmitted, isDiscordLaneEnabled } from '@cindy/im';

import type { BotImConnectionRecord } from '../../../shared/botImConnection.js';
import type { ImChatGroupActivation, ImChatSettingsChannel } from '../../../shared/imChatSettings.js';
import { cachedFeishuGroupAvatar, feishuBotGroups } from '../feishu/groupList.js';
import type { BotImTransportInstance } from './botImConnectionCore.js';
import { authorizedIMessageRoute } from './botImConnectionStore.js';
import {
  DINGTALK_PERSONAL_GROUP_WINDOW,
  IMESSAGE_GROUP_WINDOW,
  WECOM_PERSONAL_GROUP_WINDOW,
} from './channelGroupWindow.js';
import { imChatEntriesOfWindow, type ImChatEntry, type ImChatSource } from './chatSources.js';

export interface BotImChatSourcePorts {
  readRecord(connectionId: string): BotImConnectionRecord | null;
  live(connectionId: string): BotImTransportInstance | undefined;
  listKnownGroups(record: BotImConnectionRecord): Promise<Array<{ chatId: string; chatName: string | null }>>;
  setGroupActivation(connectionId: string, chatId: string, mode: ImChatGroupActivation): Promise<unknown>;
}

function transportBotContextId(transport: BotImTransportInstance | undefined): string | null {
  if (!transport) return null;
  switch (transport.kind) {
    case 'feishu':
      return transport.im.getBotAppId() || null;
    case 'telegram':
    case 'discord':
    case 'imessage':
      return transport.im.botContextId || null;
    case 'wecom':
      return transport.im.getConfigState().botId || null;
    case 'dingtalk':
      return transport.im.getPublicState().appKey || null;
  }
}

export function buildBotImConnectionChatSource(
  ports: BotImChatSourcePorts,
  channel: ImChatSettingsChannel,
  connectionId: string,
): ImChatSource | null {
  const initial = ports.readRecord(connectionId);
  if (!initial || initial.channel !== channel) return null;
  const currentRecord = () => {
    const record = ports.readRecord(connectionId);
    return record && record.channel === channel ? record : null;
  };
  const currentTransport = () => ports.live(connectionId);
  const botId = () => transportBotContextId(currentTransport()) || currentRecord()?.botContextId || null;
  const connected = () => currentTransport()?.im.getStatus().kind === 'connected';
  const companionBotId = () => currentRecord()?.botId ?? null;

  switch (channel) {
    case 'feishu':
      return {
        botId,
        connected,
        companionBotId,
        remote: (refresh) => {
          const transport = currentTransport();
          const id = botId();
          return transport?.kind === 'feishu' && id
            ? feishuBotGroups(transport.im, id, refresh)
            : Promise.resolve([]);
        },
        cachedAvatar: cachedFeishuGroupAvatar,
      };
    case 'telegram':
      return {
        botId,
        connected,
        companionBotId,
        known: async () => {
          const record = currentRecord();
          return record ? imChatEntriesOfWindow(await ports.listKnownGroups(record)) : [];
        },
        members: {
          seedDefault: true,
          get: (chatId) => {
            const transport = currentTransport();
            return transport?.kind === 'telegram' && transport.im.groupApprovalOf(chatId) === 'approved';
          },
          set: (chatId, on, name) => {
            const transport = currentTransport();
            if (transport?.kind !== 'telegram') return true;
            return transport.im.setGroupApproval(chatId, on, name) || transport.im.getStatus().kind !== 'connected';
          },
        },
        groupActivation: {
          get: (chatId) => currentRecord()?.groupActivation?.[chatId] === 'always' ? 'always' : 'mention',
          set: async (chatId, mode) => {
            await ports.setGroupActivation(connectionId, chatId, mode);
          },
        },
      };
    case 'discord':
      return {
        botId,
        connected,
        companionBotId,
        remote: async () => {
          const record = currentRecord();
          const transport = currentTransport();
          if (!record || transport?.kind !== 'discord') return [];
          const access = record.discordChannelAccess ?? { channels: [] };
          return transport.im.listGuilds().flatMap((guild) => guild.channels
            .filter((ch) => isDiscordLaneEnabled(access, { guildId: guild.id, channelId: ch.id }))
            .map((ch): ImChatEntry => ({
              chatId: `${guild.id}/${ch.id}`,
              name: `${guild.name} #${ch.name}`,
              avatarUrl: null,
              kind: 'channel',
            })));
        },
        members: {
          seedDefault: true,
          get: (chatId) => {
            const record = currentRecord();
            const [guildId, channelId] = chatId.split('/');
            return Boolean(
              record
              && guildId
              && channelId
              && isDiscordLaneAdmitted(record.discordChannelAccess ?? { channels: [] }, { guildId, channelId, threadId: '' }, false),
            );
          },
          set: () => true,
        },
      };
    case 'wecom':
      return {
        botId,
        connected,
        companionBotId,
        known: async (id) => imChatEntriesOfWindow(await WECOM_PERSONAL_GROUP_WINDOW.listKnownGroups(id)),
      };
    case 'dingtalk':
      return {
        botId,
        connected,
        companionBotId,
        known: async (id) => imChatEntriesOfWindow(await DINGTALK_PERSONAL_GROUP_WINDOW.listKnownGroups(id)),
      };
    case 'imessage':
      return {
        botId,
        connected,
        companionBotId,
        companionBotIdForChat: (chatId) => {
          const record = currentRecord();
          const transport = currentTransport();
          const im = transport?.kind === 'imessage' ? transport.im : null;
          return (im ? authorizedIMessageRoute(record, chatId, im.groupAuthorization(chatId))?.botId : null)
            ?? record?.botId
            ?? null;
        },
        recordedCompanions: (chatId) => {
          const record = currentRecord();
          const route = record?.iMessageGroupRoutes?.[chatId];
          return {
            botIds: [record?.botId, route?.botId].filter((id): id is string => Boolean(id)),
            revision: route?.revision ?? null,
          };
        },
        known: async (id) => {
          const transport = currentTransport();
          if (transport?.kind === 'imessage') {
            return transport.im.listChats()
              .filter((chat) => transport.im.isGroup(chat.guid))
              .map((chat): ImChatEntry => ({
                chatId: chat.guid,
                name: chat.displayName ?? null,
                avatarUrl: null,
                kind: 'group',
              }));
          }
          return imChatEntriesOfWindow(await IMESSAGE_GROUP_WINDOW.listKnownGroups(id));
        },
        groupActivation: {
          get: (chatId) => {
            const record = currentRecord();
            const transport = currentTransport();
            const im = transport?.kind === 'imessage' ? transport.im : null;
            const mode = (im ? authorizedIMessageRoute(record, chatId, im.groupAuthorization(chatId))?.replyMode : undefined)
              ?? record?.groupActivation?.[chatId];
            return mode === 'always' ? 'always' : 'mention';
          },
          set: async (chatId, mode) => {
            await ports.setGroupActivation(connectionId, chatId, mode);
          },
        },
      };
  }
}
