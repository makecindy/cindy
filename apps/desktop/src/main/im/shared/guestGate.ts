import { createHash } from 'node:crypto';
import type { IMMessageEvent } from '@cindy/im';

import {
  IM_CHAT_LEGACY_COMPANION_MEMBER_CHANNELS,
  IM_CHAT_LEGACY_MEMBER_CHANNELS,
  IM_CHAT_MEMBER_BREAKER_LIMIT,
  IM_CHAT_MEMBER_UNLIMITED,
  type ImChatSettingsChannel,
} from '../../../shared/imChatSettings.js';
import { createLogger } from '../../logger.js';
import { listBotImConnections } from './botImConnectionStore.js';
import { imChatIdOfLane } from './chatLanes.js';
import { readPersonalChannelChoice } from './personalChannelStore.js';
import {
  allCompanionIds,
  companionImChatsOpenToMembersBeforeGate,
  imChatSource,
  locallyUsedImChats,
  type ImChatEntry,
} from './chatSources.js';
import {
  imChatMembersAllowed,
  imChatMemberGrant,
  imChatMembersOffBotIds,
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
const seedFailures = new Map<string, string>();

function seedFailureCode(err: unknown): string {
  if (!(err instanceof Error)) return 'UNKNOWN';
  if ('code' in err && typeof err.code === 'string') return err.code;
  return /^[A-Z][A-Z_]{2,63}$/.test(err.message) ? err.message : err.name;
}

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

function dedicatedConnection(channel: ImChatSettingsChannel, botId: string, companionId: string) {
  return listBotImConnections().find((record) =>
    record.channel === channel
    && record.botContextId === botId
    && (record.botId === companionId
      || Object.values(record.iMessageGroupRoutes ?? {}).some((route) => route.botId === companionId)));
}

function withoutChatsTurnedOff(
  channel: ImChatSettingsChannel,
  botId: string,
  companionIds: readonly string[],
  chats: readonly ImChatEntry[],
): ImChatEntry[] {
  const connections = listBotImConnections().filter((record) => record.channel === channel);
  const personal = imChatSource(channel);
  const otherBotIds = [personal?.botId() ?? personal?.configuredBotId?.(), ...connections.map((record) => record.botContextId)]
    .filter((id): id is string => Boolean(id) && id !== botId);
  const personalCompanion = channel === 'imessage' ? null : readPersonalChannelChoice(channel).companionBotId;
  const knownCompanionIds = new Set([
    ...companionIds,
    ...(personalCompanion ? [personalCompanion] : []),
    ...connections.flatMap((record) => [
      record.botId,
      ...Object.values(record.iMessageGroupRoutes ?? {}).map((route) => route.botId),
    ]),
  ]);
  const otherBotKeys = new Set(otherBotIds.flatMap((id) =>
    [...knownCompanionIds].map((companionId) => imCompanionSettingsKey(id, companionId))));
  const turnedOffIn = imChatMembersOffBotIds(channel);
  return chats.filter(({ chatId }) => !turnedOffIn.get(chatId)?.some((key) =>
    key === botId || (key.startsWith('companion.') && !otherBotKeys.has(key))));
}

export function ensureImChatMembersSeeded(
  channel: ImChatSettingsChannel,
  botId: string,
  companionId: string | null,
  assertWriter?: () => void,
): Promise<void> {
  const channels = companionId ? IM_CHAT_LEGACY_COMPANION_MEMBER_CHANNELS : IM_CHAT_LEGACY_MEMBER_CHANNELS;
  if (!channels.includes(channel) || !botId) return Promise.resolve();
  const settingsBotId = imCompanionSettingsKey(botId, companionId);
  const file = imChatSettingsFile(channel);
  const key = `${file}\n${settingsBotId}`;
  const inflight = seeding.get(key);
  if (inflight) return inflight;
  if (isImChatMembersSeeded(channel, settingsBotId)) return Promise.resolve();
  const run = (async () => {
    const connection = companionId ? dedicatedConnection(channel, botId, companionId) : null;
    if (companionId && !connection) return;
    const [found, companionIds] = companionId && connection
      ? await Promise.all([
          companionImChatsOpenToMembersBeforeGate(channel, botId, companionId, connection.createdAt),
          allCompanionIds(),
        ])
      : [unsavedSeeds.get(key) ?? await findLegacyChats(channel, botId), []];
    if (imChatSettingsFile(channel) !== file) throw new Error('IM_CHAT_SETTINGS_OWNER_CHANGED');
    if (companionId && dedicatedConnection(channel, botId, companionId)?.id !== connection?.id) {
      throw new Error('IM_CONNECTION_CHANGED');
    }
    const chats = connection ? withoutChatsTurnedOff(channel, botId, companionIds, found) : found;
    if (!companionId) unsavedSeeds.set(key, chats);
    seedImChatMembers(channel, settingsBotId, chats.map(({ chatId, name }) => ({ chatId, name })), undefined, assertWriter);
    unsavedSeeds.delete(key);
    seedFailures.delete(key);
    log.info(`${channel} legacy member access recorded for ${chats.length} group(s)`);
  })().catch((err: unknown) => {
    const code = seedFailureCode(err);
    if (seedFailures.get(key) === code) return;
    seedFailures.set(key, code);
    log.warn(`${channel} legacy member access not recorded (reason=${code})`);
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
  const companionIdFor = (chatId: string): string | null => {
    const companion = options?.companionBotId;
    if (typeof companion === 'function') return companion(chatId);
    if (companion !== undefined) return companion;
    return channel === 'imessage' ? null : readPersonalChannelChoice(channel).companionBotId;
  };
  return {
    authority(event) {
      const chatId = imChatIdOfLane(channel, event.senderId);
      const botId = chatId ? imCompanionSettingsKey(event.contextId, companionIdFor(chatId)) : undefined;
      return chatId && botId ? imChatMemberGrant(channel, botId, chatId) : undefined;
    },
    async admit(event, notify, inputId) {
      const chatId = imChatIdOfLane(channel, event.senderId);
      if (!chatId) return channel === 'imessage';
      const companionId = companionIdFor(chatId);
      const botId = imCompanionSettingsKey(event.contextId, companionId);
      if (!botId) return false;
      await ensureImChatMembersSeeded(channel, event.contextId, companionId, () => event.assertCurrent?.());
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
      const companionId = companionIdFor(chatId);
      const botId = imCompanionSettingsKey(event.contextId, companionId);
      if (!botId) return;
      await ensureImChatMembersSeeded(channel, event.contextId, companionId, () => event.assertCurrent?.());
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
    seedFailures.clear();
  },
};
