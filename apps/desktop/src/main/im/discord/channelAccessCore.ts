import {
  EMPTY_DISCORD_CHANNEL_ACCESS,
  normalizeDiscordChannelAccess,
  type DiscordChannelAccessConfig,
  type DiscordChannelAccessStore,
} from '@cindy/im';

import type { createLogger } from '../../logger.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';
import { discordFinalTextGrantStamp, discordGrantTarget, discordGrantTargets, discordGrantValue, reconcileDiscordFinalTextGrants, type DiscordFinalTextGrants } from './authorizationGrants';

function ownerOnly(raw: unknown): DiscordChannelAccessConfig {
  const access = normalizeDiscordChannelAccess(raw);
  return {
    channels: access.channels.map(({ guildId, channelId }) => ({ guildId, channelId })),
    ...(access.guilds
      ? {
          guilds: access.guilds.map((guild) => ({
            guildId: guild.guildId,
            enabled: guild.enabled,
            mode: guild.mode,
            ...(guild.savedChannels
              ? { savedChannels: guild.savedChannels.map(({ channelId }) => ({ channelId })) }
              : {}),
          })),
        }
      : {}),
    ...(access.allowedBotUserIds ? { allowedBotUserIds: access.allowedBotUserIds } : {}),
  };
}

interface AccessDocument extends DiscordChannelAccessConfig { finalTextGrants?: DiscordFinalTextGrants }
export function createPersonalDiscordChannelAccess(
  filePath: () => string,
  log: Pick<ReturnType<typeof createLogger>, 'debug' | 'info' | 'warn'>,
  options?: { logReadErrorDetails?: boolean },
) {
  const file = createOverrideSettingsFile<AccessDocument>({
    filePath,
    defaults: EMPTY_DISCORD_CHANNEL_ACCESS,
    normalize: raw => {
      const access = ownerOnly(raw);
      const grants = reconcileDiscordFinalTextGrants((raw as AccessDocument)?.finalTextGrants,
        discordGrantTargets(access).map(target => `personal:${target}`), key => discordGrantValue(access, key.slice('personal:'.length), 'personal'));
      return { ...access, finalTextGrants: grants };
    },
    mergeOverrides: ({ next, overrides }) => {
      const result = { ...overrides };
      for (const key of ['channels', 'guilds', 'allowedBotUserIds', 'finalTextGrants'] as const) {
        if (
          next[key] === undefined ||
          (key === 'channels' && !next.channels.length) ||
          (key === 'allowedBotUserIds' && !next.allowedBotUserIds?.length)
        ) delete result[key];
        else if (key !== 'finalTextGrants' || Object.keys(next.finalTextGrants!.targets).length) result[key] = next[key];
      }
      return result;
    },
    log,
    label: 'discord-channel-access',
    logLoadedValue: false,
    logReadErrorDetails: options?.logReadErrorDetails,
    preserveUnreadableFile: true,
  });

  const channelAccess: Required<DiscordChannelAccessStore> = {
    read: () => {
      file.invalidateIfChanged();
      return ownerOnly(file.read());
    },
    write(config) {
      file.invalidateIfChanged();
      const access = ownerOnly(config);
      file.writePatch({
        ...access,
        guilds: access.guilds ?? [],
        allowedBotUserIds: access.allowedBotUserIds ?? [],
      });
      return ownerOnly(file.read());
    },
  };

  function authorizationStamp(lane: string): string {
    file.invalidateIfChanged();
    const current = file.read();
    const target = discordGrantTarget(current, lane);
    const value = discordGrantValue(current, target, 'personal');
    return discordFinalTextGrantStamp(current.finalTextGrants ?? reconcileDiscordFinalTextGrants(undefined, [], () => value), `personal:${target}`, value);
  }

  return { channelAccess, authorizationStamp };
}
