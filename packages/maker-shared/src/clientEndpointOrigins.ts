export const REGION_ENDPOINT_DOMAIN: Readonly<Record<'cn' | 'global', string>> =
  {
    cn: 'cindy.com.cn',
    global: 'cindy.app',
  };

export const CROSS_REGION_ENDPOINT_KEYS: ReadonlySet<string> = new Set([
  'chatApiBaseUrl',
  'slackHookWsUrl',
  'telegramHookWsUrl',
  'xHookWsUrl',
  'feishuHookWsUrl',
  'discordHookWsUrl',
  'wecomHookWsUrl',
  'dingtalkHookWsUrl',
  'taptapHookWsUrl',
]);

export interface CachedEndpointOriginPolicy {
  regionDomain: string;
  crossRegionDomain: string;
}

function allowedDomainForKey(
  key: string,
  policy: CachedEndpointOriginPolicy,
): string {
  return CROSS_REGION_ENDPOINT_KEYS.has(key)
    ? policy.crossRegionDomain
    : policy.regionDomain;
}

function hostOf(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function findBootstrapHostOutsideTrustedDomains(
  bootstrapBaseUrls: readonly string[],
  trustedDomains: readonly string[] = Object.values(REGION_ENDPOINT_DOMAIN),
): string | null {
  for (const baseUrl of bootstrapBaseUrls) {
    if (!baseUrl?.trim()) continue;
    const host = hostOf(baseUrl);
    if (!host) return baseUrl;
    if (!isHostWithinDomain(host, trustedDomains)) return host;
  }
  return null;
}

function isHostWithinDomain(host: string, domains: readonly string[]): boolean {
  return domains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

export function findUntrustedCachedEndpoint(
  endpoints: Readonly<Record<string, string>>,
  policy: CachedEndpointOriginPolicy,
): string | null {
  if (!policy.regionDomain || !policy.crossRegionDomain)
    return 'origin-policy-unavailable';
  for (const [key, value] of Object.entries(endpoints)) {
    if (!value) continue;
    const host = hostOf(value);
    if (host === null) return key;
    if (!isHostWithinDomain(host, [allowedDomainForKey(key, policy)]))
      return key;
  }
  return null;
}
