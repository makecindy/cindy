const LANE_PREFIX = 'g/';
const SNOWFLAKE = /^\d{1,25}$/;

export interface DiscordLane {
  guildId: string;
  channelId: string;
  threadId: string;
}

export function encodeDiscordLaneUserId(lane: DiscordLane): string {
  const parts = [lane.guildId, lane.channelId, ...(lane.threadId ? [lane.threadId] : [])];
  if (!parts.every((part) => SNOWFLAKE.test(part))) throw new Error('invalid discord lane id part');
  return `${LANE_PREFIX}${parts.join('/')}`;
}

export function decodeDiscordLaneUserId(userId: string): DiscordLane | null {
  if (!userId.startsWith(LANE_PREFIX)) return null;
  const parts = userId.slice(LANE_PREFIX.length).split('/');
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((part) => SNOWFLAKE.test(part))) return null;
  return { guildId: parts[0], channelId: parts[1], threadId: parts[2] ?? '' };
}

const THREAD_CHANNEL_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);

export function discordLaneOfChannel(
  guildId: string | null | undefined,
  channelId: string,
  channel: { type?: number; parentId?: string | null } | null | undefined,
): DiscordLane | null {
  if (!guildId || !channelId) return null;
  const lane: DiscordLane =
    channel?.type !== undefined && THREAD_CHANNEL_TYPES.has(channel.type)
      ? { guildId, channelId: channel.parentId ?? '', threadId: channelId }
      : { guildId, channelId, threadId: '' };
  return [lane.guildId, lane.channelId, ...(lane.threadId ? [lane.threadId] : [])].every((part) => SNOWFLAKE.test(part))
    ? lane
    : null;
}

export function discordLaneTargetChannelId(lane: DiscordLane): string {
  return lane.threadId || lane.channelId;
}

export interface DiscordChannelAccessEntry {
  guildId: string;
  channelId: string;
  allowMembers?: boolean;
}

export type DiscordGuildMode = 'all' | 'selected';

export interface DiscordGuildAccessEntry {
  guildId: string;
  enabled: boolean;
  mode: DiscordGuildMode;
  allowMembers?: boolean;
  savedChannels?: Array<{ channelId: string; allowMembers?: boolean }>;
}

export interface DiscordChannelAccessConfig {
  channels: DiscordChannelAccessEntry[];
  guilds?: DiscordGuildAccessEntry[];
  allowedBotUserIds?: string[];
}

export const DISCORD_CHANNEL_ACCESS_MAX_ENTRIES = 200;
export const DISCORD_GUILD_ACCESS_MAX_ENTRIES = 100;
export const DISCORD_ALLOWED_BOT_MAX_ENTRIES = 100;

export const EMPTY_DISCORD_CHANNEL_ACCESS: DiscordChannelAccessConfig = { channels: [] };

export interface DiscordChannelAccessStore {
  read(): DiscordChannelAccessConfig;
  write?(config: DiscordChannelAccessConfig): DiscordChannelAccessConfig;
}

type SavedChannel = NonNullable<DiscordGuildAccessEntry['savedChannels']>[number];

export function normalizeDiscordChannelAccess(raw: unknown): DiscordChannelAccessConfig {
  const source = isRecord(raw) ? raw : {};
  const seen = new Set<string>();
  let channels: DiscordChannelAccessEntry[] = [];
  for (const item of Array.isArray(source.channels) ? source.channels : []) {
    if (!isRecord(item)) continue;
    const { guildId, channelId } = item;
    if (typeof guildId !== 'string' || typeof channelId !== 'string') continue;
    if (!SNOWFLAKE.test(guildId) || !SNOWFLAKE.test(channelId)) continue;
    const key = `${guildId}/${channelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    channels.push({ guildId, channelId, ...(item.allowMembers === true ? { allowMembers: true } : {}) });
    if (channels.length >= DISCORD_CHANNEL_ACCESS_MAX_ENTRIES) break;
  }

  const guildSeen = new Set<string>();
  const parsedGuilds: DiscordGuildAccessEntry[] = [];
  for (const item of Array.isArray(source.guilds) ? source.guilds : []) {
    if (!isRecord(item) || typeof item.guildId !== 'string' || !SNOWFLAKE.test(item.guildId)) continue;
    if (guildSeen.has(item.guildId)) continue;
    guildSeen.add(item.guildId);
    const saved: SavedChannel[] = [];
    const savedSeen = new Set<string>();
    for (const channel of Array.isArray(item.savedChannels) ? item.savedChannels : []) {
      if (!isRecord(channel) || typeof channel.channelId !== 'string' || !SNOWFLAKE.test(channel.channelId)) continue;
      if (savedSeen.has(channel.channelId)) continue;
      savedSeen.add(channel.channelId);
      saved.push({ channelId: channel.channelId, ...(channel.allowMembers === true ? { allowMembers: true } : {}) });
    }
    parsedGuilds.push({
      guildId: item.guildId,
      enabled: item.enabled === true,
      mode: item.mode === 'all' ? 'all' : 'selected',
      ...(item.allowMembers === true ? { allowMembers: true } : {}),
      ...(saved.length > 0 ? { savedChannels: saved } : {}),
    });
    if (parsedGuilds.length >= DISCORD_GUILD_ACCESS_MAX_ENTRIES) break;
  }

  const guilds: DiscordGuildAccessEntry[] = [];
  let savedBudget = DISCORD_CHANNEL_ACCESS_MAX_ENTRIES;
  for (const guild of parsedGuilds) {
    const inEffect = guild.enabled && guild.mode === 'selected';
    let saved: SavedChannel[] = inEffect ? [] : [...(guild.savedChannels ?? [])];
    if (!inEffect) {
      const moved = channels.filter((entry) => entry.guildId === guild.guildId);
      channels = channels.filter((entry) => entry.guildId !== guild.guildId);
      for (const entry of moved) {
        const existing = saved.find((item) => item.channelId === entry.channelId);
        if (existing) {
          if (entry.allowMembers) existing.allowMembers = true;
        } else {
          saved.push({ channelId: entry.channelId, ...(entry.allowMembers ? { allowMembers: true } : {}) });
        }
      }
    }
    saved = saved.slice(0, Math.max(0, savedBudget));
    savedBudget -= saved.length;
    guilds.push({
      guildId: guild.guildId,
      enabled: guild.enabled,
      mode: guild.mode,
      ...(guild.allowMembers ? { allowMembers: true } : {}),
      ...(saved.length > 0 ? { savedChannels: saved } : {}),
    });
  }

  const botSeen = new Set<string>();
  const allowedBotUserIds: string[] = [];
  for (const item of Array.isArray(source.allowedBotUserIds) ? source.allowedBotUserIds : []) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!SNOWFLAKE.test(id) || botSeen.has(id)) continue;
    botSeen.add(id);
    allowedBotUserIds.push(id);
    if (allowedBotUserIds.length >= DISCORD_ALLOWED_BOT_MAX_ENTRIES) break;
  }

  return {
    channels,
    ...(guilds.length > 0 ? { guilds } : {}),
    ...(allowedBotUserIds.length > 0 ? { allowedBotUserIds } : {}),
  };
}

export function isDiscordBotUserAllowed(
  config: DiscordChannelAccessConfig,
  botUserId: string,
  selfBotUserId?: string,
): boolean {
  if (!botUserId || !SNOWFLAKE.test(botUserId)) return false;
  if (selfBotUserId && botUserId === selfBotUserId) return false;
  return config.allowedBotUserIds?.includes(botUserId) === true;
}

function guildEntryOf(config: DiscordChannelAccessConfig, guildId: string): DiscordGuildAccessEntry | undefined {
  return config.guilds?.find((guild) => guild.guildId === guildId);
}

export function isDiscordLaneEnabled(
  config: DiscordChannelAccessConfig,
  lane: Pick<DiscordLane, 'guildId' | 'channelId'>,
): boolean {
  const guild = guildEntryOf(config, lane.guildId);
  if (guild) {
    if (!guild.enabled) return false;
    if (guild.mode === 'all') return true;
  }
  return config.channels.some((entry) => entry.guildId === lane.guildId && entry.channelId === lane.channelId);
}

export function isDiscordLaneAdmitted(
  config: DiscordChannelAccessConfig,
  lane: DiscordLane,
  isOwner: boolean,
): boolean {
  if (!isDiscordLaneEnabled(config, lane)) return false;
  if (isOwner) return true;
  const guild = guildEntryOf(config, lane.guildId);
  if (guild?.enabled && guild.mode === 'all') return guild.allowMembers === true;
  return (
    config.channels.find((entry) => entry.guildId === lane.guildId && entry.channelId === lane.channelId)
      ?.allowMembers === true
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
