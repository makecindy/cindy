import { createHash } from 'node:crypto';
import type { IMMessageEvent } from '@cindy/im';

import {
  IM_CHAT_LEGACY_MEMBER_CHANNELS,
  IM_CHAT_MEMBER_BREAKER_LIMIT,
  IM_CHAT_MEMBER_UNLIMITED,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import { createLogger } from '../../logger.js';
import { imChatIdOfLane } from './chatLanes.js';
import { readPersonalChannelChoice } from './personalChannelStore.js';
import { imChatSource, locallyUsedImChats, type ImChatEntry } from './chatSources.js';
import {
  imChatMembersAllowed,
  imChatMemberGrant,
  imChatSettingsFile,
  isImChatMembersSeeded,
  readImChatSettings,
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
  if (!IM_CHAT_LEGACY_MEMBER_CHANNELS.includes(channel) || !botId || botId.startsWith('companion.')) return Promise.resolve();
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

export function imCompanionSettingsKey(botId: string, companionId: string | null | undefined): string {
  if (!botId || !companionId) return botId;
  return 'companion.' + createHash('sha256').update(JSON.stringify([botId, companionId])).digest('hex');
}

export function imCompanionChatSettingsBotId(
  channel: ImChatSettingsChannel,
  botId: string,
  rootPath?: string,
  explicitCompanionId?: string | null,
): string {
  if (!botId) return botId;
  if (explicitCompanionId !== undefined) return imCompanionSettingsKey(botId, explicitCompanionId);
  if (channel === 'imessage') return botId;
  const companionId = readPersonalChannelChoice(channel, rootPath).companionBotId;
  return imCompanionSettingsKey(botId, companionId);
}

export function imChatMemberSettingsBotId(
  channel: ImChatSettingsChannel,
  botId: string,
  rootPath?: string,
  explicitCompanionId?: string | null,
): string {
  return imCompanionChatSettingsBotId(channel, botId, rootPath, explicitCompanionId);
}

export interface PersonalGuestGate {
  admit(event: IMMessageEvent, notify: (text: string) => Promise<void>, inputId?: string): Promise<boolean>;
  authority?(event: IMMessageEvent): string | undefined;
  ownerSpoke(event: IMMessageEvent): Promise<void>;
}

export interface PersonalGuestGateOptions {
  companionBotId?: string | ((chatId?: string) => string | null);
  fallbackAllowed?: (botContextId: string, chatId: string) => boolean;
}

export function createPersonalGuestGate(
  channel: ImChatSettingsChannel,
  pausedNotice: () => string,
  options?: PersonalGuestGateOptions,
): PersonalGuestGate {
  const lastApplied = new Map<string, string>();
  const settingsBotIdFor = (contextId: string, chatId: string): string => {
    if (options?.companionBotId !== undefined) {
      const resolved = typeof options.companionBotId === 'function'
        ? options.companionBotId(chatId)
        : options.companionBotId;
      return imCompanionSettingsKey(contextId, resolved);
    }
    return imChatMemberSettingsBotId(channel, contextId);
  };
  return {
    authority(event) {
      const chatId = imChatIdOfLane(channel, event.senderId);
      const botId = chatId ? settingsBotIdFor(event.contextId, chatId) : undefined;
      return chatId && botId ? imChatMemberGrant(channel, botId, chatId) : undefined;
    },
    async admit(event, notify, inputId) {
      const chatId = imChatIdOfLane(channel, event.senderId);
      if (!chatId) return channel === 'imessage';
      const botId = settingsBotIdFor(event.contextId, chatId);
      if (!botId) return false;
      await ensureImChatMembersSeeded(channel, botId);
      const settings = readImChatSettings(channel, botId, chatId);
      const allowed = typeof settings?.members === 'boolean'
        ? settings.members
        : options?.fallbackAllowed
          ? options.fallbackAllowed(event.contextId, chatId)
          : imChatMembersAllowed(channel, botId, chatId);
      if (!allowed) return false;
      const key = streakKey(channel, botId, chatId);
      if (inputId && (lastApplied.get(key) === inputId || settings?.membersPauseInputId === inputId)) return true;
      if (settings?.membersPaused) return false;
      const limit = settings?.memberLimit ?? IM_CHAT_MEMBER_BREAKER_LIMIT;
      if (limit === IM_CHAT_MEMBER_UNLIMITED) return true;
      const prior = streaks.get(key) ?? 0;
      if (prior >= limit) return false;
      const count = prior + 1;
      streaks.set(key, count);
      if (inputId) lastApplied.set(key, inputId);
      if (count >= limit) {
        try {
          writeImChatSettings(channel, botId, chatId, { membersPaused: true, ...(inputId ? { membersPauseInputId: inputId } : {}) }, null);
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
      const chatId = imChatIdOfLane(channel, event.senderId);
      if (!chatId) return;
      const botId = settingsBotIdFor(event.contextId, chatId);
      if (!botId) return;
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
