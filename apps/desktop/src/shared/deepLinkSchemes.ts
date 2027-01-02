import { BRAND_IDENTITY, allDeepLinkSchemes } from '@cindy/maker-shared/brand-identity';
export { buildTaskDeepLink } from '@cindy/maker-shared/brand-identity';

export const DEEP_LINK_PRIMARY_SCHEME: string = BRAND_IDENTITY.primaryScheme;

export const DEEP_LINK_SCHEMES: readonly string[] = allDeepLinkSchemes();

export const DEEP_LINK_URL_PREFIX = `${DEEP_LINK_PRIMARY_SCHEME}://`;

export const DEEP_LINK_URL_PREFIXES: readonly string[] = DEEP_LINK_SCHEMES.map(
  (scheme) => `${scheme}://`,
);

const DEEP_LINK_PROVIDER_CONNECT_ID_RE = /^[A-Za-z0-9_-]+$/;
export const DEEP_LINK_PROVIDER_CONNECT_ID_MAX_LENGTH = 128;

export function isDeepLinkProviderConnectId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= DEEP_LINK_PROVIDER_CONNECT_ID_MAX_LENGTH
    && DEEP_LINK_PROVIDER_CONNECT_ID_RE.test(value)
  );
}

export const DEEP_LINK_IM_BOT_APPS = ['wechat', 'feishu', 'telegram', 'slack', 'discord', 'wecom', 'dingtalk', 'taptap', 'x'] as const;
export type DeepLinkImBotApp = (typeof DEEP_LINK_IM_BOT_APPS)[number];

export function isDeepLinkImBotApp(value: unknown): value is DeepLinkImBotApp {
  return typeof value === 'string' && (DEEP_LINK_IM_BOT_APPS as readonly string[]).includes(value);
}

export const DEEP_LINK_SCHEME_RE_GROUP = `(?:${DEEP_LINK_SCHEMES.map((scheme) =>
  scheme.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
).join('|')})`;

const LAUNCH_PREFIX = new RegExp('^' + DEEP_LINK_SCHEME_RE_GROUP + '://', 'i');

export function matchLaunchDeepLinkPrefix(url: string): string | null {
  return LAUNCH_PREFIX.exec(url)?.[0].toLowerCase() ?? null;
}

export function matchDeepLinkPrefix(url: string): string | null {
  if (typeof url !== 'string') return null;
  for (const prefix of DEEP_LINK_URL_PREFIXES) {
    if (url.startsWith(prefix)) return prefix;
  }
  return null;
}

export function isDeepLinkUrl(url: string): boolean {
  return matchDeepLinkPrefix(url) !== null;
}

export function isDeepLinkProtocol(protocol: string): boolean {
  return DEEP_LINK_SCHEMES.some((scheme) => protocol === `${scheme}:`);
}

export function textContainsDeepLink(text: string): boolean {
  return DEEP_LINK_URL_PREFIXES.some((prefix) => text.includes(prefix));
}

export function stripDeepLinkPathPrefix(url: string, pathPrefix: string): string | null {
  const schemePrefix = matchDeepLinkPrefix(url);
  if (schemePrefix === null) return null;
  const rest = url.slice(schemePrefix.length);
  return rest.startsWith(pathPrefix) ? rest.slice(pathPrefix.length) : null;
}

export function hasDeepLinkPathPrefix(url: string, pathPrefix: string): boolean {
  return stripDeepLinkPathPrefix(url, pathPrefix) !== null;
}

export function buildDeepLink(pathPart: string): string {
  return `${DEEP_LINK_URL_PREFIX}${pathPart}`;
}
