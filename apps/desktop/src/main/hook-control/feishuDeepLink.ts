import { isFeishuAppId } from '../../shared/feishuAppId.js';

export class FeishuLinkValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeishuLinkValidationError';
  }
}

const FEISHU_AUTHORIZE_HOSTS = ['accounts.feishu.cn', 'accounts.larksuite.com'] as const;
const FEISHU_AUTHORIZE_PATH = '/open-apis/authen/v1/authorize';
const FEISHU_AUTHORIZE_REQUIRED_PARAMS = ['client_id', 'redirect_uri', 'state'] as const;
const FEISHU_AUTHORIZE_OPTIONAL_PARAMS = [
  'response_type',
  'scope',
  'code_challenge',
  'code_challenge_method',
] as const;

const FEISHU_APPLINK_HOSTS = ['applink.feishu.cn', 'applink.larksuite.com'] as const;
const FEISHU_BOT_OPEN_PATH = '/client/bot/open';

function fail(reason: string): never {
  throw new FeishuLinkValidationError(reason);
}

function parseUrl(input: string, invalidMessage: string): URL {
  try {
    return new URL(input);
  } catch {
    return fail(invalidMessage);
  }
}

function validateBase(url: URL, input: string, hosts: readonly string[]): string {
  if (input.trim() !== input) fail('Feishu link must not include surrounding whitespace');
  if (url.protocol !== 'https:') fail('Feishu link must use HTTPS');
  if (!hosts.includes(url.hostname)) {
    fail(`Feishu link host must be exactly one of: ${hosts.join(', ')}`);
  }
  const authority = /^[A-Za-z]+:\/\/([^/?#]+)/.exec(input)?.[1];
  if (authority?.toLowerCase() !== url.hostname) {
    fail('Feishu link must not include credentials or a port');
  }
  if (url.port) fail('Feishu link must not include a port');
  if (url.username || url.password) fail('Feishu link must not include credentials');
  if (input.includes('#')) fail('Feishu link must not include a fragment');
  return url.hostname;
}

function readParams(
  url: URL,
  allowed: readonly string[],
  label: string,
): Map<string, string> {
  const params = new Map<string, string>();
  for (const [key, value] of url.searchParams.entries()) {
    if (!allowed.includes(key)) fail(`${label} contains an unexpected parameter: ${key}`);
    if (params.has(key)) fail(`${label} repeats parameter: ${key}`);
    if (value.length === 0) fail(`${label} parameter must not be empty: ${key}`);
    params.set(key, value);
  }
  return params;
}

export interface ValidFeishuConnectLink {
  url: string;
  appId: string;
}

export function parseFeishuConnectUrl(input: string): ValidFeishuConnectLink {
  const url = parseUrl(input, 'Invalid Feishu binding URL');
  validateBase(url, input, FEISHU_AUTHORIZE_HOSTS);
  if (url.pathname !== FEISHU_AUTHORIZE_PATH) {
    fail(`Feishu binding URL path must be exactly ${FEISHU_AUTHORIZE_PATH}`);
  }
  const params = readParams(
    url,
    [...FEISHU_AUTHORIZE_REQUIRED_PARAMS, ...FEISHU_AUTHORIZE_OPTIONAL_PARAMS],
    'Feishu binding URL',
  );
  for (const key of FEISHU_AUTHORIZE_REQUIRED_PARAMS) {
    if (!params.has(key)) fail(`Feishu binding URL is missing parameter: ${key}`);
  }
  const appId = params.get('client_id')!;
  if (!isFeishuAppId(appId)) fail('Feishu binding URL has an invalid client_id');
  const redirect = parseUrl(params.get('redirect_uri')!, 'Feishu binding URL has an invalid redirect_uri');
  if (redirect.protocol !== 'https:' && redirect.protocol !== 'http:') {
    fail('Feishu binding URL redirect_uri must be an http(s) URL');
  }
  const responseType = params.get('response_type');
  if (responseType !== undefined && responseType !== 'code') {
    fail('Feishu binding URL response_type must be code');
  }
  const hasChallenge = params.has('code_challenge');
  const challengeMethod = params.get('code_challenge_method');
  if (hasChallenge !== (challengeMethod !== undefined)) {
    fail('Feishu binding URL must send code_challenge and code_challenge_method together');
  }
  if (challengeMethod !== undefined && challengeMethod !== 'S256') {
    fail('Feishu binding URL must use the S256 PKCE challenge');
  }
  return { url: url.toString(), appId };
}

export function parseFeishuBotUrl(input: string): string {
  const url = parseUrl(input, 'Invalid Feishu bot link');
  validateBase(url, input, FEISHU_APPLINK_HOSTS);
  if (url.pathname !== FEISHU_BOT_OPEN_PATH) {
    fail(`Feishu bot link path must be exactly ${FEISHU_BOT_OPEN_PATH}`);
  }
  const params = readParams(url, ['appId'], 'Feishu bot link');
  const appId = params.get('appId');
  if (!isFeishuAppId(appId)) {
    fail('Feishu bot link must carry a valid appId');
  }
  return url.toString();
}

export function feishuBotUrlOrNull(input: string | null, appId: string | null): string | null {
  if (input === null || appId === null) return null;
  try {
    const url = parseFeishuBotUrl(input);
    return new URL(url).searchParams.get('appId') === appId ? url : null;
  } catch {
    return null;
  }
}

export function validateFeishuExternalUrl(input: string): string {
  const url = parseUrl(input, 'Invalid Feishu URL');
  if ((FEISHU_APPLINK_HOSTS as readonly string[]).includes(url.hostname)) {
    return parseFeishuBotUrl(input);
  }
  return parseFeishuConnectUrl(input).url;
}
