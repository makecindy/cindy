import type {
  BotImDiscordChannelAccess as Access,
  BotImDiscordGuildAccess as GuildEntry,
} from '../../shared/botImConnection';

export type DiscordGuildMode = 'all' | 'selected';

export const DISCORD_BOT_USER_ID_PATTERN = /^\d{17,20}$/;
export const DISCORD_ALLOWED_BOT_MAX_ENTRIES = 100;
const SNOWFLAKE = /^\d{1,25}$/;

export interface DiscordGuildState {
  enabled: boolean;
  mode: DiscordGuildMode;
  selectedChannelIds: ReadonlySet<string>;
  allowMembers: boolean;
}

const entryOf = (access: Access, guildId: string): GuildEntry | undefined =>
  access.guilds?.find((guild) => guild.guildId === guildId);

const channelsOf = (access: Access, guildId: string) =>
  access.channels.filter((channel) => channel.guildId === guildId);

export function guildState(access: Access, guildId: string): DiscordGuildState {
  const entry = entryOf(access, guildId);
  const selected = channelsOf(access, guildId);
  const enabled = entry ? entry.enabled : selected.length > 0;
  const mode = entry?.mode ?? 'selected';
  return {
    enabled,
    mode,
    selectedChannelIds: new Set(
      enabled && mode === 'selected' ? selected.map((channel) => channel.channelId) : [],
    ),
    allowMembers: entry?.allowMembers === true,
  };
}

export function enabledGuildCount(access: Access): number {
  const ids = new Set(access.channels.map((channel) => channel.guildId));
  for (const guild of access.guilds ?? []) {
    if (guild.enabled) ids.add(guild.guildId);
    else ids.delete(guild.guildId);
  }
  return ids.size;
}

function withGuild(
  access: Access,
  guildId: string,
  entry: GuildEntry | null,
  channels: Access['channels'],
): Access {
  const otherChannels = access.channels.filter((channel) => channel.guildId !== guildId);
  const otherGuilds = (access.guilds ?? []).filter((guild) => guild.guildId !== guildId);
  const guilds = entry ? [...otherGuilds, entry] : otherGuilds;
  const allowedBotUserIds = access.allowedBotUserIds?.length ? access.allowedBotUserIds : undefined;
  return {
    channels: [...otherChannels, ...channels],
    ...(guilds.length > 0 ? { guilds } : {}),
    ...(allowedBotUserIds ? { allowedBotUserIds } : {}),
  };
}

const toEntries = (guildId: string, saved: GuildEntry['savedChannels']): Access['channels'] =>
  (saved ?? []).map(({ channelId, allowMembers }) => ({
    guildId,
    channelId,
    ...(allowMembers ? { allowMembers: true } : {}),
  }));

const toSaved = (channels: Access['channels']): NonNullable<GuildEntry['savedChannels']> =>
  channels.map(({ channelId, allowMembers }) => ({
    channelId,
    ...(allowMembers ? { allowMembers: true } : {}),
  }));

function stash(
  entry: GuildEntry | undefined,
  active: Access['channels'],
): GuildEntry['savedChannels'] {
  const merged = [...(entry?.savedChannels ?? [])];
  for (const channel of toSaved(active))
    if (!merged.some((item) => item.channelId === channel.channelId)) merged.push(channel);
  return merged.length > 0 ? merged : undefined;
}

export function setGuildEnabled(access: Access, guildId: string, enabled: boolean): Access {
  const entry = entryOf(access, guildId);
  const active = channelsOf(access, guildId);
  const state = guildState(access, guildId);
  if (enabled === state.enabled) return access;
  if (!enabled) {
    const saved = state.mode === 'all' ? entry?.savedChannels : stash(entry, active);
    return withGuild(
      access,
      guildId,
      {
        guildId,
        enabled: false,
        mode: state.mode,
        ...(entry?.allowMembers ? { allowMembers: true } : {}),
        ...(saved ? { savedChannels: saved } : {}),
      },
      [],
    );
  }
  if (!entry) return withGuild(access, guildId, { guildId, enabled: true, mode: 'all' }, []);
  if (entry.mode === 'all') return withGuild(access, guildId, { ...entry, enabled: true }, []);
  return withGuild(
    access,
    guildId,
    {
      guildId,
      enabled: true,
      mode: 'selected',
      ...(entry.allowMembers ? { allowMembers: true } : {}),
    },
    toEntries(guildId, entry.savedChannels),
  );
}

export function setGuildMode(access: Access, guildId: string, mode: DiscordGuildMode): Access {
  const state = guildState(access, guildId);
  if (!state.enabled || state.mode === mode) return access;
  const entry = entryOf(access, guildId);
  const active = channelsOf(access, guildId);
  const members = entry?.allowMembers ? { allowMembers: true as const } : {};
  if (mode === 'all') {
    const saved = stash(entry, active);
    return withGuild(
      access,
      guildId,
      {
        guildId,
        enabled: true,
        mode: 'all',
        ...members,
        ...(saved ? { savedChannels: saved } : {}),
      },
      [],
    );
  }
  return withGuild(
    access,
    guildId,
    { guildId, enabled: true, mode: 'selected', ...members },
    toEntries(guildId, entry?.savedChannels),
  );
}

export function setChannelSelected(
  access: Access,
  guildId: string,
  channelId: string,
  selected: boolean,
): Access {
  const entry = entryOf(access, guildId);
  const rest = channelsOf(access, guildId).filter((channel) => channel.channelId !== channelId);
  const channels = selected ? [...rest, { guildId, channelId }] : rest;
  return withGuild(
    access,
    guildId,
    {
      guildId,
      enabled: true,
      mode: 'selected',
      ...(entry?.allowMembers ? { allowMembers: true } : {}),
    },
    channels,
  );
}

export function setGuildMembersAllowed(access: Access, guildId: string, allowed: boolean): Access {
  const entry = entryOf(access, guildId);
  if (!entry || !entry.enabled || entry.mode !== 'all') return access;
  const { allowMembers: _drop, ...rest } = entry;
  void _drop;
  return withGuild(access, guildId, { ...rest, ...(allowed ? { allowMembers: true } : {}) }, []);
}

export function setChannelMembersAllowed(
  access: Access,
  guildId: string,
  channelId: string,
  allowed: boolean,
): Access {
  const state = guildState(access, guildId);
  if (!state.enabled || state.mode !== 'selected' || !state.selectedChannelIds.has(channelId))
    return access;
  const entry = entryOf(access, guildId);
  const channels = channelsOf(access, guildId).map((channel) =>
    channel.channelId === channelId
      ? { guildId, channelId, ...(allowed ? { allowMembers: true as const } : {}) }
      : channel,
  );
  return withGuild(
    access,
    guildId,
    entry ?? { guildId, enabled: true, mode: 'selected' },
    channels,
  );
}

export function removeGuild(access: Access, guildId: string): Access {
  return withGuild(access, guildId, null, []);
}

export function removeChannel(access: Access, guildId: string, channelId: string): Access {
  const entry = entryOf(access, guildId);
  const current = channelsOf(access, guildId);
  const channels = current.filter((channel) => channel.channelId !== channelId);
  const saved = (entry?.savedChannels ?? []).filter((channel) => channel.channelId !== channelId);
  const next: GuildEntry | null = entry
    ? { ...entry, ...(saved.length > 0 ? { savedChannels: saved } : { savedChannels: undefined }) }
    : current.length > 0 ? { guildId, enabled: true, mode: 'selected' } : null;
  if (next && next.savedChannels === undefined) delete next.savedChannels;
  return withGuild(access, guildId, next, channels);
}

export function addAllowedBotUserId(access: Access, rawBotUserId: string): Access {
  const id = rawBotUserId.trim();
  if (!SNOWFLAKE.test(id)) return access;
  const current = access.allowedBotUserIds ?? [];
  if (current.includes(id) || current.length >= DISCORD_ALLOWED_BOT_MAX_ENTRIES) return access;
  return {
    ...access,
    allowedBotUserIds: [...current, id],
  };
}

export function removeAllowedBotUserId(access: Access, botUserId: string): Access {
  const current = access.allowedBotUserIds;
  if (!current?.includes(botUserId)) return access;
  const next = current.filter((id) => id !== botUserId);
  const { allowedBotUserIds: _drop, ...rest } = access;
  void _drop;
  return next.length > 0 ? { ...rest, allowedBotUserIds: next } : rest;
}
