import * as Application from 'expo-application';
import Constants from 'expo-constants';

import {
  CLIENT_ENDPOINT_KEYS,
  parseClientEndpointManifest,
  type ClientEndpointKey,
  type ClientEndpointMap,
  type ClientEndpointRegion,
  type RealmManifestBaseUrls,
} from '@cindy/maker-shared/client-endpoints';

import type { LoginMessageKey } from '@/auth/loginMessages';
import { resolveMobileEndpointManifest } from './endpointManifestLoader';

export type CindyAuthRegion = 'cn' | 'global' | 'dev';

export interface MobileGoogleConfig {
  webClientId: string;
  iosClientId: string;
  iosUrlScheme: string;
}

const configuredExpoExtra =
  (Constants.expoConfig?.extra as {
    xdtProductionEnv?: Record<string, string>;
    cindy?: {
      regionConfigSource?: string;
      google?: Partial<MobileGoogleConfig>;
    };
  } | null) ?? {};
const configuredBuildEnv = (configuredExpoExtra.xdtProductionEnv ??
  {}) as Record<string, string>;
const configuredRegionGoogle = configuredExpoExtra.cindy?.google;

const configuredPublicEnv = {
  EXPO_PUBLIC_CINDY_AUTH_REGION: process.env.EXPO_PUBLIC_CINDY_AUTH_REGION,
  EXPO_PUBLIC_CINDY_AUTH_BASE_URL: process.env.EXPO_PUBLIC_CINDY_AUTH_BASE_URL,
  EXPO_PUBLIC_XDT_DEVICE_LINK_API_BASE_URL:
    process.env.EXPO_PUBLIC_XDT_DEVICE_LINK_API_BASE_URL,
  EXPO_PUBLIC_XDT_MOBILE_VOICE_LITELLM_BASE_URL:
    process.env.EXPO_PUBLIC_XDT_MOBILE_VOICE_LITELLM_BASE_URL,
  EXPO_PUBLIC_CINDY_VOICE_API_BASE_URL:
    process.env.EXPO_PUBLIC_CINDY_VOICE_API_BASE_URL,
  EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL:
    process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL,
};

function configuredValue(key: keyof typeof configuredPublicEnv): string {
  return configuredPublicEnv[key]?.trim() || configuredBuildEnv[key]?.trim() || '';
}

export const AUTH_REGION: CindyAuthRegion = (() => {
  const value = configuredValue('EXPO_PUBLIC_CINDY_AUTH_REGION');
  return value === 'global' ? 'global' : value === 'dev' ? 'dev' : 'cn';
})();
export const BUILD_AUTH_REGION: ClientEndpointRegion =
  AUTH_REGION === 'global' ? 'global' : 'cn';
export const APP_SCHEME = { cn: 'cindycn', global: 'cindy', dev: 'cindydev' }[
  AUTH_REGION
];
export const MOBILE_REDIRECT_URL = `${APP_SCHEME}://auth`;

const DEV_MANIFEST_PARSED = (() => {
  if (!__DEV__) return null;
  const manifestPath = {
    cn: 'config/endpoint.json',
    global: 'config/endpoint.global.json',
    dev: 'config/endpoint.dev.json',
  }[AUTH_REGION];
  const raw: unknown =
    AUTH_REGION === 'global'
      ? // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../../../config/endpoint.global.json')
      : AUTH_REGION === 'dev'
        ? // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../../../../config/endpoint.dev.json')
        : // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../../../../config/endpoint.json');
  const parsed = parseClientEndpointManifest(JSON.stringify(raw), {
    allowHttp: true,
  });
  if (!parsed.ok) {
    throw new Error(
      `${manifestPath} invalid (${parsed.reason}) — dev 端点正本必须能过客户端 parser`,
    );
  }
  return parsed;
})();
const DEV_MANIFEST: Partial<Record<string, string>> =
  DEV_MANIFEST_PARSED?.endpoints ?? {};

let buildEndpointMap: ClientEndpointMap | null =
  DEV_MANIFEST_PARSED?.endpoints ?? null;
let endpointManifestRegion: ClientEndpointRegion | null =
  DEV_MANIFEST_PARSED?.region ?? null;
let activeSessionRealm: ClientEndpointRegion = BUILD_AUTH_REGION;
const realmEndpointCache = new Map<ClientEndpointRegion, ClientEndpointMap>();
if (buildEndpointMap) {
  realmEndpointCache.set(
    endpointManifestRegion ?? BUILD_AUTH_REGION,
    buildEndpointMap,
  );
}

export const DEFAULT_DEVICE_LINK_API_BASE_URL =
  configuredValue('EXPO_PUBLIC_XDT_DEVICE_LINK_API_BASE_URL') ||
  DEV_MANIFEST.deviceLinkApiBaseUrl ||
  '';
export const DEFAULT_MOBILE_VOICE_LITELLM_BASE_URL =
  configuredValue('EXPO_PUBLIC_XDT_MOBILE_VOICE_LITELLM_BASE_URL') || '';

export interface MobileConfigIssue {
  key: string;
  messageKey: LoginMessageKey;
}

export function normalizeBaseUrlWithDefault(
  value: string | undefined,
  fallback: string,
): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed.replace(/\/$/, '') : fallback;
}

export function resolveDeviceLinkApiBaseUrl(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed
    ? trimmed.replace(/\/$/, '')
    : DEFAULT_DEVICE_LINK_API_BASE_URL;
}

export function deviceLinkWsUrl(apiBaseUrl = DEVICE_LINK_API_BASE_URL): string {
  return apiBaseUrl.replace(/^http/, 'ws') + '/api/device-link/ws';
}

export function resolveEnvFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

export const MOBILE_VISUAL_MOCK_ENABLED =
  __DEV__ && resolveEnvFlag(process.env.EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK);

export const MOBILE_VISUAL_MOCK_REALDATA_URL = __DEV__
  ? process.env.EXPO_PUBLIC_CINDY_MOBILE_REALDATA_URL?.trim() || ''
  : '';

export function getMobileConfigIssues(
  env: Record<string, string | undefined> = {
    EXPO_PUBLIC_CINDY_AUTH_BASE_URL:
      process.env.EXPO_PUBLIC_CINDY_AUTH_BASE_URL,
  },
): MobileConfigIssue[] {
  const issues: MobileConfigIssue[] = [];
  const explicitBaseUrl = env.EXPO_PUBLIC_CINDY_AUTH_BASE_URL?.trim();
  if (explicitBaseUrl && !isHttpUrl(explicitBaseUrl)) {
    issues.push({
      key: 'EXPO_PUBLIC_CINDY_AUTH_BASE_URL',
      messageKey: 'configIssueAuthBaseUrl',
    });
  }
  return issues;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

export let AUTH_API_BASE_URL = normalizeBaseUrlWithDefault(
  configuredValue('EXPO_PUBLIC_CINDY_AUTH_BASE_URL'),
  DEV_MANIFEST.authApiBaseUrl ?? '',
);

export let OAUTH_BROKER_API_BASE_URL = normalizeBaseUrlWithDefault(
  '',
  DEV_MANIFEST.oauthBrokerApiBaseUrl ?? '',
);

export function resolveMobileGoogleConfig(
  regionConfigAuthoritative: boolean,
  regionConfig: Partial<MobileGoogleConfig> | undefined,
  env: Record<string, string | undefined> = process.env,
): MobileGoogleConfig {
  if (regionConfigAuthoritative) {
    return {
      webClientId: regionConfig?.webClientId?.trim() || '',
      iosClientId: regionConfig?.iosClientId?.trim() || '',
      iosUrlScheme: regionConfig?.iosUrlScheme?.trim() || '',
    };
  }
  return {
    webClientId: env.EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID?.trim() || '',
    iosClientId: env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID?.trim() || '',
    iosUrlScheme: env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME?.trim() || '',
  };
}

const GOOGLE_CONFIG = resolveMobileGoogleConfig(
  configuredExpoExtra.cindy?.regionConfigSource === 'self-host-regions',
  configuredRegionGoogle,
  {
    EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID:
      process.env.EXPO_PUBLIC_CINDY_GOOGLE_WEB_CLIENT_ID,
    EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID:
      process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_CLIENT_ID,
    EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME:
      process.env.EXPO_PUBLIC_CINDY_GOOGLE_IOS_URL_SCHEME,
  },
);
export const GOOGLE_WEB_CLIENT_ID = GOOGLE_CONFIG.webClientId;
export const GOOGLE_IOS_CLIENT_ID = GOOGLE_CONFIG.iosClientId;
export const GOOGLE_IOS_URL_SCHEME = GOOGLE_CONFIG.iosUrlScheme;
export function resolveMobileWechatConfig(
  region: CindyAuthRegion,
  env: {
    EXPO_PUBLIC_CINDY_WECHAT_APP_ID?: string;
    EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK?: string;
  },
): { appId: string; universalLink: string } {
  if (region === 'global') return { appId: '', universalLink: '' };
  return {
    appId: env.EXPO_PUBLIC_CINDY_WECHAT_APP_ID?.trim() || '',
    universalLink: env.EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK?.trim() || '',
  };
}

const WECHAT_CONFIG = resolveMobileWechatConfig(AUTH_REGION, {
  EXPO_PUBLIC_CINDY_WECHAT_APP_ID: process.env.EXPO_PUBLIC_CINDY_WECHAT_APP_ID,
  EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK:
    process.env.EXPO_PUBLIC_CINDY_WECHAT_UNIVERSAL_LINK,
});
export const WECHAT_APP_ID = WECHAT_CONFIG.appId;
export const WECHAT_UNIVERSAL_LINK = WECHAT_CONFIG.universalLink;

export let DEVICE_LINK_API_BASE_URL = resolveDeviceLinkApiBaseUrl(
  configuredValue('EXPO_PUBLIC_XDT_DEVICE_LINK_API_BASE_URL'),
);

let officialDeviceLinkApiBaseUrl = DEVICE_LINK_API_BASE_URL;
let deviceLinkApiBaseOverride: string | null = null;

function writeOfficialDeviceLinkApiBaseUrl(value: string): void {
  officialDeviceLinkApiBaseUrl = value;
  DEVICE_LINK_API_BASE_URL = deviceLinkApiBaseOverride ?? value;
}

export function getOfficialDeviceLinkApiBaseUrl(): string {
  return officialDeviceLinkApiBaseUrl;
}
export function getOfficialAgentNetApiBaseUrl(): string {
  const endpoints = realmEndpointCache.get(activeSessionRealm)
    ?? ((endpointManifestRegion ?? BUILD_AUTH_REGION) === activeSessionRealm ? buildEndpointMap : null);
  return endpoints?.agentNetApiBaseUrl?.replace(/\/+$/, '') ?? '';
}

export function setDeviceLinkApiBaseOverride(baseUrl: string | null): void {
  const normalized = baseUrl?.trim().replace(/\/+$/, '') ?? '';
  deviceLinkApiBaseOverride = normalized || null;
  DEVICE_LINK_API_BASE_URL = deviceLinkApiBaseOverride ?? officialDeviceLinkApiBaseUrl;
}

export let VOICE_API_BASE_URL = normalizeBaseUrlWithDefault(
  configuredValue('EXPO_PUBLIC_CINDY_VOICE_API_BASE_URL'),
  DEV_MANIFEST.voiceApiBaseUrl ?? '',
);

function syncBuildTokenEndpointCache(): void {
  if (!buildEndpointMap) return;
  const buildRealm = endpointManifestRegion ?? BUILD_AUTH_REGION;
  buildEndpointMap = {
    ...buildEndpointMap,
    authApiBaseUrl: AUTH_API_BASE_URL,
    oauthBrokerApiBaseUrl: OAUTH_BROKER_API_BASE_URL,
    deviceLinkApiBaseUrl: officialDeviceLinkApiBaseUrl,
    voiceApiBaseUrl: VOICE_API_BASE_URL,
  };
  realmEndpointCache.set(buildRealm, buildEndpointMap);
}

syncBuildTokenEndpointCache();

export const APP_BINARY_VERSION = (
  Application.nativeApplicationVersion ??
  Constants.expoConfig?.version ??
  ''
).trim();

const NATIVE_PLATFORMS = ['ios', 'android'] as const;

export type AppPlatform = (typeof NATIVE_PLATFORMS)[number] | '';

function resolveAppPlatform(): AppPlatform {
  const inlined = (process.env.EXPO_OS ?? '').trim().toLowerCase();
  const matched = NATIVE_PLATFORMS.find((platform) => platform === inlined);
  if (matched) return matched;
  const platformManifest = Constants.platform;
  if (platformManifest?.android) return 'android';
  if (platformManifest?.ios) return 'ios';
  return '';
}

export const APP_PLATFORM: AppPlatform = resolveAppPlatform();

export function isReviewModeActive(
  reviewVersion: string | null | undefined,
  appBinaryVersion: string,
  isTestFlight = false,
  platform: AppPlatform = APP_PLATFORM,
): boolean {
  if (platform === 'android') return false;
  const review = reviewVersion?.trim();
  const binary = appBinaryVersion.trim();
  return !isTestFlight && Boolean(review) && review === binary;
}

let resolvedReviewVersion = DEV_MANIFEST_PARSED?.reviewVersion ?? null;

export let IS_TESTFLIGHT_BUILD = false;

export let REVIEW_MODE = isReviewModeActive(
  resolvedReviewVersion,
  APP_BINARY_VERSION,
  IS_TESTFLIGHT_BUILD,
);

export const MOBILE_VOICE_LITELLM_BASE_URL =
  DEFAULT_MOBILE_VOICE_LITELLM_BASE_URL
    ? normalizeBaseUrlWithDefault(DEFAULT_MOBILE_VOICE_LITELLM_BASE_URL, '')
    : '';

export const ENDPOINT_MANIFEST_BASE_URL = configuredValue(
  'EXPO_PUBLIC_ENDPOINT_MANIFEST_BASE_URL',
).replace(/\/+$/, '');
export const ENDPOINT_MANIFEST_PEER_BASE_URL = (
  process.env.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL?.trim() ||
  configuredBuildEnv.EXPO_PUBLIC_ENDPOINT_MANIFEST_PEER_BASE_URL?.trim() ||
  ''
).replace(/\/+$/, '');

export const DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL =
  AUTH_REGION === 'dev'
    ? (
        process.env
          .EXPO_PUBLIC_CINDY_DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL?.trim() || ''
      ).replace(/\/+$/, '')
    : '';

function trustedMobileRealmManifestBaseUrls(): RealmManifestBaseUrls {
  return BUILD_AUTH_REGION === 'global'
    ? {
        cn: ENDPOINT_MANIFEST_PEER_BASE_URL,
        global: ENDPOINT_MANIFEST_BASE_URL,
      }
    : {
        cn: ENDPOINT_MANIFEST_BASE_URL,
        global: ENDPOINT_MANIFEST_PEER_BASE_URL,
      };
}

export function applyResolvedClientEndpoints(
  resolved: {
    authApiBaseUrl?: string;
    oauthBrokerApiBaseUrl?: string;
    deviceLinkApiBaseUrl?: string;
    voiceApiBaseUrl?: string;
    mobileUpdateBaseUrl?: string;
    reviewVersion?: string | null;
    isTestFlight?: boolean;
    region?: ClientEndpointRegion | null;
  },
  options: { preserveBuildReleaseMetadata?: boolean } = {},
): void {
  if (resolved.authApiBaseUrl !== undefined) {
    AUTH_API_BASE_URL = normalizeBaseUrlWithDefault(
      resolved.authApiBaseUrl,
      '',
    );
  }
  if (resolved.oauthBrokerApiBaseUrl !== undefined) {
    OAUTH_BROKER_API_BASE_URL = normalizeBaseUrlWithDefault(
      resolved.oauthBrokerApiBaseUrl,
      '',
    );
  }
  if (resolved.deviceLinkApiBaseUrl !== undefined) {
    writeOfficialDeviceLinkApiBaseUrl(
      resolved.deviceLinkApiBaseUrl.replace(/\/$/, ''),
    );
  }
  if (resolved.voiceApiBaseUrl !== undefined) {
    VOICE_API_BASE_URL = resolved.voiceApiBaseUrl.replace(/\/$/, '');
  }
  syncBuildTokenEndpointCache();
  if (
    !options.preserveBuildReleaseMetadata &&
    resolved.mobileUpdateBaseUrl !== undefined &&
    IS_OTA_SELFHOST
  ) {
    OTA_SERVER_BASE_URL = resolved.mobileUpdateBaseUrl.replace(/\/+$/, '');
  }
  if (
    !options.preserveBuildReleaseMetadata &&
    resolved.reviewVersion !== undefined
  ) {
    resolvedReviewVersion = resolved.reviewVersion;
  }
  if (
    !options.preserveBuildReleaseMetadata &&
    resolved.isTestFlight !== undefined
  ) {
    IS_TESTFLIGHT_BUILD = resolved.isTestFlight;
  }
  if (
    !options.preserveBuildReleaseMetadata &&
    (resolved.reviewVersion !== undefined ||
      resolved.isTestFlight !== undefined)
  ) {
    REVIEW_MODE = isReviewModeActive(
      resolvedReviewVersion,
      APP_BINARY_VERSION,
      IS_TESTFLIGHT_BUILD,
    );
  }

  const hasCompleteEndpointMap = CLIENT_ENDPOINT_KEYS.every(
    (key) => typeof (resolved as Partial<ClientEndpointMap>)[key] === 'string',
  );
  if (hasCompleteEndpointMap) {
    buildEndpointMap = resolved as ClientEndpointMap;
    endpointManifestRegion = resolved.region ?? null;
    activeSessionRealm = endpointManifestRegion ?? BUILD_AUTH_REGION;
    realmEndpointCache.clear();
    realmEndpointCache.set(activeSessionRealm, buildEndpointMap);
  }
}

export function getMobileEndpointRealmConfig(): {
  buildRegion: ClientEndpointRegion;
  manifestRegion: ClientEndpointRegion | null;
  crossRealmOrgLoginEnabled: boolean;
  realmManifestBaseUrls: RealmManifestBaseUrls;
} {
  return {
    buildRegion: BUILD_AUTH_REGION,
    manifestRegion: endpointManifestRegion,
    crossRealmOrgLoginEnabled: AUTH_REGION !== 'dev',
    realmManifestBaseUrls: trustedMobileRealmManifestBaseUrls(),
  };
}

export function getActiveMobileSessionRealm(): ClientEndpointRegion {
  return activeSessionRealm;
}

export async function loadMobileEndpointsForRealm(
  region: ClientEndpointRegion,
  options: { refresh?: boolean } = {},
): Promise<ClientEndpointMap> {
  const cached = realmEndpointCache.get(region);
  if (cached && !options.refresh) return cached;
  const baseUrl = trustedMobileRealmManifestBaseUrls()[region];
  if (!baseUrl) {
    throw new Error('realm-manifest-url-unavailable');
  }
  const result = await resolveMobileEndpointManifest(region, baseUrl);
  if (!result.ok) throw new Error(result.reason);
  realmEndpointCache.set(region, result.parsed.endpoints);
  return result.parsed.endpoints;
}

export function getMobileEndpointForRealm(
  region: ClientEndpointRegion,
  key: ClientEndpointKey,
): string {
  const endpoints = realmEndpointCache.get(region);
  if (!endpoints)
    throw new Error(`mobile endpoints for realm '${region}' not loaded`);
  return endpoints[key];
}

export function activateMobileSessionRealm(region: ClientEndpointRegion): void {
  const endpoints = realmEndpointCache.get(region);
  if (!endpoints)
    throw new Error(`mobile endpoints for realm '${region}' not loaded`);
  activeSessionRealm = region;
  AUTH_API_BASE_URL = endpoints.authApiBaseUrl;
  OAUTH_BROKER_API_BASE_URL = endpoints.oauthBrokerApiBaseUrl;
  writeOfficialDeviceLinkApiBaseUrl(endpoints.deviceLinkApiBaseUrl);
  VOICE_API_BASE_URL = endpoints.voiceApiBaseUrl;
}

export function resetMobileSessionRealm(): void {
  const buildRealm = endpointManifestRegion ?? BUILD_AUTH_REGION;
  const endpoints = realmEndpointCache.get(buildRealm) ?? buildEndpointMap;
  activeSessionRealm = buildRealm;
  if (!endpoints) return;
  AUTH_API_BASE_URL = endpoints.authApiBaseUrl;
  OAUTH_BROKER_API_BASE_URL = endpoints.oauthBrokerApiBaseUrl;
  writeOfficialDeviceLinkApiBaseUrl(endpoints.deviceLinkApiBaseUrl);
  VOICE_API_BASE_URL = endpoints.voiceApiBaseUrl;
}

export let OTA_SERVER_BASE_URL = '';

export const IS_OTA_SELFHOST = process.env.EXPO_PUBLIC_XDT_OTA_SELFHOST === '1';

export const DESKTOP_PACKAGE_VERSION =
  process.env.EXPO_PUBLIC_DESKTOP_VERSION?.trim() || '';
