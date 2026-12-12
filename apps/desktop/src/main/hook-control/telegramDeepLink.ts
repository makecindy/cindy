export class TelegramDeepLinkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramDeepLinkValidationError';
  }
}

export const TELEGRAM_BOT_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{1,28}[Bb][Oo][Tt]$/;
export const TELEGRAM_BIND_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

function fail(reason: string): never {
  throw new TelegramDeepLinkValidationError(reason);
}

function validateBase(url: URL, input: string): void {
  if (input.trim() !== input) fail('Telegram link must not include surrounding whitespace');
  if (url.protocol !== 'https:') fail('Telegram link must use HTTPS');
  if (url.hostname !== 't.me') fail('Telegram link host must be exactly t.me');
  const authority = /^[A-Za-z]+:\/\/([^/?#]+)/.exec(input)?.[1];
  if (authority?.toLowerCase() !== 't.me') {
    fail('Telegram link must not include credentials or a port');
  }
  if (url.port) fail('Telegram link must not include a port');
  if (url.username || url.password) fail('Telegram link must not include credentials');
  if (input.includes('#')) fail('Telegram link must not include a fragment');
}

function validateBotPath(url: URL): string {
  if (url.pathname.includes('%')) fail('Telegram bot username must not be encoded');
  const match = /^\/([^/]+)$/.exec(url.pathname);
  const username = match?.[1] ?? '';
  if (!TELEGRAM_BOT_USERNAME_RE.test(username)) fail('Invalid Telegram bot username');
  return username;
}

export interface ValidTelegramConnectLink {
  url: string;
  botUsername: string;
  token: string;
}

export function parseTelegramConnectUrl(input: string): ValidTelegramConnectLink {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fail('Invalid Telegram binding URL');
  }
  validateBase(url, input);
  const botUsername = validateBotPath(url);
  const entries = [...url.searchParams.entries()];
  if (entries.length !== 1 || entries[0]?.[0] !== 'start') {
    fail('Telegram binding URL must contain only the start parameter');
  }
  const token = entries[0]?.[1] ?? '';
  if (!TELEGRAM_BIND_TOKEN_RE.test(token)) fail('Invalid Telegram binding token');
  if (url.search !== `?start=${token}`) fail('Telegram binding URL is not canonical');
  return { url: url.toString(), botUsername, token };
}

export function telegramBotUrl(botUsername: string): string {
  if (!TELEGRAM_BOT_USERNAME_RE.test(botUsername)) fail('Invalid Telegram bot username');
  return `https://t.me/${botUsername}`;
}

export function telegramAddToGroupUrl(botUsername: string): string {
  return `${telegramBotUrl(botUsername)}?startgroup=true`;
}

export function validateTelegramExternalUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return fail('Invalid Telegram URL');
  }
  validateBase(url, input);
  const botUsername = validateBotPath(url);
  if (url.search === '') {
    if (input.includes('?')) fail('Telegram link must not include an empty query');
    return telegramBotUrl(botUsername);
  }
  if (url.search === '?startgroup=true') return telegramAddToGroupUrl(botUsername);
  return parseTelegramConnectUrl(input).url;
}
