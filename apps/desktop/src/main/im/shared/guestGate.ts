import { createHash } from 'node:crypto';
import type { IMMessageEvent } from '@cindy/im';

import {
  IM_CHAT_LEGACY_MEMBER_CHANNELS,
  IM_CHAT_MEMBER_BREAKER_LIMIT,
  IM_CHAT_MEMBER_UNLIMITED,
  IM_CHAT_TRANSPORT_MEMBER_CHANNELS,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import { createLogger } from '../../logger.js';
import { imChatIdOfLane } from './chatLanes.js';
import { readPersonalChannelChoice } from './personalChannelStore.js';
import { imChatSource, locallyUsedImChats, type ImChatEntry } from './chatSources.js';
import {
  imChatSettingsFile,
  isImChatMembersSeeded,
  readImChatSettings,
  readImChatSettingsStrict,
  seedImChatMembers,
  writeImChatSettings,
} from './chatSettingsStore.js';

const log = createLogger('im/guest-gate');

const streaks = new Map<string, number>();
const seeding = new Map<string, Promise<void>>();
const unsavedSeeds = new Map<string, ImChatEntry[]>();

function streakKey(channel: ImChatSettingsChannel, botId: string, chatId: string): string {
  return `${channel}\n${botId}\n${chatId}`;
}

export function resetImChatMemberStreak(channel: ImChatSettingsChannel, botId: string, chatId: string): void {
  streaks.delete(streakKey(channel, botId, chatId));
}

async function findLegacyChats(channel: ImChatSettingsChannel, botId: string): Promise<ImChatEntry[]> {
  const chats = new Map<string, ImChatEntry>();
  const add = (list: ImChatEntry[]) => { for (const chat of list) if (!chats.has(chat.chatId)) chats.set(chat.chatId, chat); };
  add(await locallyUsedImChats(channel, botId));
  const known = imChatSource(channel)?.known;
  if (known) add(await known(botId));
  return [...chats.values()];
}

export function ensureImChatMembersSeeded(channel: ImChatSettingsChannel, botId: string): Promise<void> {
  if (!IM_CHAT_LEGACY_MEMBER_CHANNELS.includes(channel) || !botId) return Promise.resolve();
  const key = `${channel}\n${botId}`;
  const inflight = seeding.get(key);
  if (inflight) return inflight;
  if (isImChatMembersSeeded(channel, botId)) return Promise.resolve();
  const run = (async () => {
    const seedKey = `${imChatSettingsFile(channel)}\n${botId}`;
    const chats = unsavedSeeds.get(seedKey) ?? await findLegacyChats(channel, botId);
    unsavedSeeds.set(seedKey, chats);
    seedImChatMembers(channel, botId, chats.map(({ chatId, name }) => ({ chatId, name })));
    unsavedSeeds.delete(seedKey);
    log.info(`${channel} legacy member access recorded for ${chats.length} group(s)`);
  })().catch((err: unknown) => {
    log.warn(`${channel} legacy member access not recorded: ${err instanceof Error ? err.message : String(err)}`);
  }).finally(() => {
    seeding.delete(key);
  });
  seeding.set(key, run);
  return run;
}

export function imCompanionChatSettingsBotId(channel: ImChatSettingsChannel, botId: string, rootPath?: string): string {
  if (!botId) return botId;
  const companionId = readPersonalChannelChoice(channel, rootPath).companionBotId;
  if (!companionId) return botId;
  return 'companion.' + createHash('sha256').update(JSON.stringify([botId, companionId])).digest('hex');
}

export function imChatMemberSettingsBotId(channel: ImChatSettingsChannel, botId: string, rootPath?: string): string {
  return channel === 'telegram' || channel === 'dingtalk' ? botId : imCompanionChatSettingsBotId(channel, botId, rootPath);
}

export interface PersonalGuestGate {
  admit(event: IMMessageEvent, notify: (text: string) => Promise<void>): Promise<boolean>;
  ownerSpoke(event: IMMessageEvent): Promise<void>;
}

export function createPersonalGuestGate(channel: ImChatSettingsChannel, pausedNotice: () => string): PersonalGuestGate {
  return {
    async admit(event, notify) {
      const botId = imChatMemberSettingsBotId(channel, event.contextId);
      const chatId = imChatIdOfLane(channel, event.senderId);
      if (!chatId || !botId) return false;
      await ensureImChatMembersSeeded(channel, botId);
      const strict = readImChatSettingsStrict(channel, botId, chatId);
      if (strict.status === 'unreadable') return false;
      const settings = strict.entry;
      const allowed = typeof settings?.members === 'boolean'
        ? settings.members
        : IM_CHAT_TRANSPORT_MEMBER_CHANNELS.includes(channel);
      if (!allowed) return false;
      if (settings?.membersPaused) return false;
      const limit = settings?.memberLimit ?? IM_CHAT_MEMBER_BREAKER_LIMIT;
      if (limit === IM_CHAT_MEMBER_UNLIMITED) return true;
      const key = streakKey(channel, botId, chatId);
      const prior = streaks.get(key) ?? 0;
      if (prior >= limit) return false;
      const count = prior + 1;
      streaks.set(key, count);
      if (count >= limit) {
        try {
          writeImChatSettings(channel, botId, chatId, { membersPaused: true }, null);
          streaks.delete(key);
        } catch (err) {
          log.warn(`${channel} member pause not saved: ${err instanceof Error ? err.message : String(err)}`);
        }
        void notify(pausedNotice()).catch(() => {
          log.warn(`${channel} member pause notice failed`);
        });
      }
      return true;
    },
    async ownerSpoke(event) {
      const botId = imChatMemberSettingsBotId(channel, event.contextId);
      const chatId = imChatIdOfLane(channel, event.senderId);
      if (!chatId || !botId) return;
      await ensureImChatMembersSeeded(channel, botId);
      streaks.delete(streakKey(channel, botId, chatId));
      if (!readImChatSettings(channel, botId, chatId)?.membersPaused) return;
      try {
        writeImChatSettings(channel, botId, chatId, { membersPaused: false }, null);
      } catch (err) {
        log.warn(`${channel} member resume not saved: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}

export const __testing = {
  reset(): void {
    streaks.clear();
    seeding.clear();
    unsavedSeeds.clear();
  },
};
