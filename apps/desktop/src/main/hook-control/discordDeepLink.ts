export class DiscordLinkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscordLinkValidationError';
  }
}

export const DISCORD_SNOWFLAKE_RE = /^[1-9][0-9]{16,19}$/;

const DISCORD_HOST = 'discord.com';
const DISCORD_AUTHORIZE_PATH = '/oauth2/authorize';
const DISCORD_ADD_TO_SERVER_QUERY = 'scope=bot+applications.commands&permissions=274878024768&integration_type=0';

function fail(reason: string): never {
  throw new DiscordLinkValidationError(reason);
}

function parseUrl(input: string, invalidMessage: string): URL {
  try {
    return new URL(input);
  } catch {
    return fail(invalidMessage);
  }
}

function validateBase(url: URL, input: string): void {
  if (input.trim() !== input) fail('Discord link must not include surrounding whitespace');
  if (url.protocol !== 'https:') fail('Discord link must use HTTPS');
  if (url.hostname !== DISCORD_HOST) fail(`Discord link host must be exactly ${DISCORD_HOST}`);
  const authority = /^[A-Za-z]+:\/\/([^/?#]+)/.exec(input)?.[1];
  if (authority?.toLowerCase() !== DISCORD_HOST) {
    fail('Discord link must not include credentials or a port');
  }
  if (url.port) fail('Discord link must not include a port');
  if (url.username || url.password) fail('Discord link must not include credentials');
  if (input.includes('#')) fail('Discord link must not include a fragment');
}

function requireSnowflake(value: string | null | undefined, label: string): string {
  if (typeof value !== 'string' || !DISCORD_SNOWFLAKE_RE.test(value)) fail(`Invalid Discord ${label}`);
  return value;
}

export interface ValidDiscordConnectLink {
  url: string;
  applicationId: string;
}

export function parseDiscordConnectUrl(input: string): ValidDiscordConnectLink {
  const url = parseUrl(input, 'Invalid Discord binding URL');
  validateBase(url, input);
  if (url.pathname !== DISCORD_AUTHORIZE_PATH) {
    fail(`Discord binding URL path must be exactly ${DISCORD_AUTHORIZE_PATH}`);
  }
  const applicationId = requireSnowflake(url.searchParams.get('client_id'), 'application id');
  if (url.search !== `?client_id=${applicationId}`) fail('Discord binding URL is not canonical');
  return { url: url.toString(), applicationId };
}

export function discordBotUrl(applicationId: string): string {
  return `https://${DISCORD_HOST}/users/${requireSnowflake(applicationId, 'application id')}`;
}

export function discordAddToServerUrl(applicationId: string): string {
  const id = requireSnowflake(applicationId, 'application id');
  return `https://${DISCORD_HOST}${DISCORD_AUTHORIZE_PATH}?client_id=${id}&${DISCORD_ADD_TO_SERVER_QUERY}`;
}

export function discordBotUrlOrNull(applicationId: string | null): string | null {
  if (applicationId === null) return null;
  try {
    return discordBotUrl(applicationId);
  } catch {
    return null;
  }
}

export function discordAddToServerUrlOrNull(applicationId: string | null): string | null {
  if (applicationId === null) return null;
  try {
    return discordAddToServerUrl(applicationId);
  } catch {
    return null;
  }
}

export function isDiscordSnowflake(value: string | null | undefined): value is string {
  return typeof value === 'string' && DISCORD_SNOWFLAKE_RE.test(value);
}

export function validateDiscordExternalUrl(input: string): string {
  const url = parseUrl(input, 'Invalid Discord URL');
  validateBase(url, input);
  if (url.pathname === DISCORD_AUTHORIZE_PATH) {
    const applicationId = requireSnowflake(url.searchParams.get('client_id'), 'application id');
    if (url.search === `?client_id=${applicationId}`) return parseDiscordConnectUrl(input).url;
    if (url.search === `?client_id=${applicationId}&${DISCORD_ADD_TO_SERVER_QUERY}`) {
      return discordAddToServerUrl(applicationId);
    }
    return fail('Discord authorize link is not canonical');
  }
  if (url.pathname.includes('%')) fail('Discord user id must not be encoded');
  const match = /^\/users\/([^/]+)$/.exec(url.pathname);
  if (match === null) fail('Discord link path is not allowed');
  if (url.search !== '' || input.includes('?')) fail('Discord bot link must not include a query');
  return discordBotUrl(match[1] ?? '');
}
