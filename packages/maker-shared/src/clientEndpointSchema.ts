export const CLIENT_ENDPOINTS_SCHEMA_VERSION = 1;

export const CLIENT_ENDPOINT_KEYS = [
  'authApiBaseUrl',
  'authDesktopCallbackUrl',
  'chatApiBaseUrl',
  'deviceLinkApiBaseUrl',
  'agentNetApiBaseUrl',
  'cloudInstanceApiBaseUrl',
  'oauthBrokerApiBaseUrl',
  'ossApiBaseUrl',
  'heartbeatUrl',
  'telegramHookWsUrl',
  'xHookWsUrl',
  'feishuHookWsUrl',
  'discordHookWsUrl',
  'wecomHookWsUrl',
  'dingtalkHookWsUrl',
  'taptapHookWsUrl',
  'slackHookWsUrl',
  'webhookApiBaseUrl',
  'websiteUrl',
  'modelAccessApiBaseUrl',
  'voiceApiBaseUrl',
  'githubApiBaseUrl',
  'skillhubApiBaseUrl',
  'cindySkillHubApiBaseUrl',
  'pluginApiBaseUrl',
  'shareBaseUrl',
  'cdnBaseUrl',
  'mobileUpdateBaseUrl',
] as const;

export type ClientEndpointKey = (typeof CLIENT_ENDPOINT_KEYS)[number];

export type ClientEndpointMap = Record<ClientEndpointKey, string>;

export type ClientEndpointRegion = 'cn' | 'global';

export type RealmManifestBaseUrls = Readonly<
  Record<ClientEndpointRegion, string>
>;

export const CLIENT_ENDPOINT_REVIEW_KEY = 'review';

const FIELD_PROTOCOLS: Record<ClientEndpointKey, readonly string[]> = {
  authApiBaseUrl: ['https:'],
  authDesktopCallbackUrl: ['https:'],
  chatApiBaseUrl: ['https:'],
  deviceLinkApiBaseUrl: ['https:'],
  agentNetApiBaseUrl: ['https:'],
  cloudInstanceApiBaseUrl: ['https:'],
  oauthBrokerApiBaseUrl: ['https:'],
  ossApiBaseUrl: ['https:'],
  heartbeatUrl: ['https:'],
  telegramHookWsUrl: ['wss:'],
  xHookWsUrl: ['wss:'],
  feishuHookWsUrl: ['wss:'],
  discordHookWsUrl: ['wss:'],
  wecomHookWsUrl: ['wss:'],
  dingtalkHookWsUrl: ['wss:'],
  taptapHookWsUrl: ['wss:'],
  slackHookWsUrl: ['wss:'],
  webhookApiBaseUrl: ['https:'],
  websiteUrl: ['https:'],
  modelAccessApiBaseUrl: ['https:'],
  voiceApiBaseUrl: ['https:'],
  githubApiBaseUrl: ['https:'],
  skillhubApiBaseUrl: ['https:'],
  cindySkillHubApiBaseUrl: ['https:'],
  pluginApiBaseUrl: ['https:'],
  shareBaseUrl: ['https:'],
  cdnBaseUrl: ['https:'],
  mobileUpdateBaseUrl: ['https:'],
};

export interface ParseClientEndpointManifestOptions {
  allowHttp?: boolean;
  expectedRegion?: ClientEndpointRegion;
}

function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end -= 1;
  return s.slice(0, end);
}

function allowedProtocols(
  key: ClientEndpointKey,
  allowHttp: boolean,
): readonly string[] {
  const base = FIELD_PROTOCOLS[key];
  if (!allowHttp || key === 'cloudInstanceApiBaseUrl') return base;
  const relaxed = [...base];
  if (base.includes('https:') && !base.includes('http:')) relaxed.push('http:');
  if (base.includes('wss:') && !base.includes('ws:')) relaxed.push('ws:');
  return relaxed;
}

export type ParseClientEndpointManifestResult =
  | {
      ok: true;
      endpoints: ClientEndpointMap;
      reviewVersion: string | null;
      region: ClientEndpointRegion | null;
    }
  | { ok: false; reason: string };

export function parseClientEndpointManifest(
  rawText: string,
  options?: ParseClientEndpointManifestOptions,
): ParseClientEndpointManifestResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'not-an-object' };
  }
  const record = parsed as Record<string, unknown>;

  const schemaVersion = record.schemaVersion;
  if (
    typeof schemaVersion !== 'number' ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1
  ) {
    return { ok: false, reason: 'invalid-schema-version' };
  }
  if (schemaVersion > CLIENT_ENDPOINTS_SCHEMA_VERSION) {
    return { ok: false, reason: `unsupported-schema-version:${schemaVersion}` };
  }

  const endpoints = {} as ClientEndpointMap;
  for (const key of CLIENT_ENDPOINT_KEYS) {
    const raw = record[key];
    if (raw === undefined || (typeof raw === 'string' && !raw.trim())) {
      endpoints[key] = '';
      continue;
    }
    if (typeof raw !== 'string') {
      return { ok: false, reason: `invalid-field:${key}` };
    }
    const normalized = trimTrailingSlashes(raw.trim());
    let url: URL;
    try {
      url = new URL(normalized);
    } catch {
      return { ok: false, reason: `invalid-field:${key}` };
    }
    if (
      !allowedProtocols(key, options?.allowHttp === true).includes(url.protocol)
    ) {
      return { ok: false, reason: `invalid-protocol:${key}` };
    }
    if (url.username || url.password) {
      return { ok: false, reason: `credentials-in-url:${key}` };
    }
    if (key === 'cloudInstanceApiBaseUrl' && (normalized.includes('?') || normalized.includes('#'))) return { ok: false, reason: `invalid-field:${key}` };
    endpoints[key] = normalized;
  }

  const rawReview = record[CLIENT_ENDPOINT_REVIEW_KEY];
  if (rawReview !== undefined && typeof rawReview !== 'string') {
    return { ok: false, reason: `invalid-field:${CLIENT_ENDPOINT_REVIEW_KEY}` };
  }
  const reviewVersion =
    typeof rawReview === 'string' && rawReview.trim() ? rawReview.trim() : null;

  const rawRegion = record.region;
  const region =
    rawRegion === undefined
      ? null
      : rawRegion === 'cn' || rawRegion === 'global'
        ? rawRegion
        : null;
  if (rawRegion !== undefined && region === null) {
    return { ok: false, reason: 'invalid-field:region' };
  }
  if (
    options?.expectedRegion !== undefined &&
    region !== options.expectedRegion
  ) {
    return {
      ok: false,
      reason: `region-mismatch:${options.expectedRegion}:${region ?? 'missing'}`,
    };
  }

  return {
    ok: true,
    endpoints,
    reviewVersion,
    region,
  };
}

export type ResolveClientEndpointsResult =
  | Extract<ParseClientEndpointManifestResult, { ok: true }>
  | { ok: false; reason: string };

export function resolveClientEndpointsStrict(
  rawText: string | null,
  options?: ParseClientEndpointManifestOptions,
): ResolveClientEndpointsResult {
  if (rawText === null) {
    return { ok: false, reason: 'fetch-failed' };
  }
  return parseClientEndpointManifest(rawText, options);
}
