export interface DiscordChannelPermissions {
  view: boolean;
  send: boolean;
  readHistory: boolean;
  embed: boolean;
  attachFiles: boolean;
  sendInThreads: boolean;
}

export interface DiscordGuildChannelInfo {
  id: string;
  name: string;
  type: 'text' | 'forum';
  permissions: DiscordChannelPermissions;
}

export interface DiscordGuildInfo {
  id: string;
  name: string;
  channels: DiscordGuildChannelInfo[];
}

interface ChannelLike {
  id: string;
  name?: string;
  type: number;
  rawPosition?: number;
  permissionsFor?(member: unknown): { has(flag: string): boolean } | null;
}

interface GuildLike {
  id: string;
  name?: string;
  members?: { me?: unknown };
  channels?: { cache?: Iterable<ChannelLike> | { values(): Iterable<ChannelLike> } };
}

export interface DirectoryClientLike {
  guilds?: { cache?: Iterable<GuildLike> | { values(): Iterable<GuildLike> } };
}

const GUILD_TEXT = 0;
const GUILD_FORUM = 15;

function values<T>(source: Iterable<T> | { values(): Iterable<T> } | undefined): T[] {
  if (!source) return [];
  if (typeof (source as { values?: unknown }).values === 'function') {
    return Array.from((source as { values(): Iterable<T> }).values());
  }
  return Array.from(source as Iterable<T>);
}

export function listBotGuilds(client: DirectoryClientLike | null | undefined): DiscordGuildInfo[] {
  const guilds: DiscordGuildInfo[] = [];
  for (const guild of values(client?.guilds?.cache)) {
    const me = guild.members?.me;
    const channels: DiscordGuildChannelInfo[] = values(guild.channels?.cache)
      .filter((channel) => channel.type === GUILD_TEXT || channel.type === GUILD_FORUM)
      .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
      .map((channel) => {
        const perms = me ? channel.permissionsFor?.(me) : null;
        const has = (flag: string) => perms?.has(flag) === true;
        return {
          id: channel.id,
          name: channel.name ?? channel.id,
          type: channel.type === GUILD_FORUM ? 'forum' : 'text',
          permissions: {
            view: has('ViewChannel'),
            send: has('SendMessages'),
            readHistory: has('ReadMessageHistory'),
            embed: has('EmbedLinks'),
            attachFiles: has('AttachFiles'),
            sendInThreads: has('SendMessagesInThreads'),
          },
        };
      });
    guilds.push({ id: guild.id, name: guild.name ?? guild.id, channels });
  }
  return guilds.sort((a, b) => a.name.localeCompare(b.name));
}
