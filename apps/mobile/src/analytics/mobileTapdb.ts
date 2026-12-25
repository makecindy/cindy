import Constants from 'expo-constants';
import { Platform } from 'react-native';
import {
  clearTapdbUser as clearNativeTapdbUser,
  initializeTapdb,
  setTapdbUserId,
  type TapdbRegion,
} from 'xdt-tapdb';

import { hydrateAnalyticsConsent, isAnalyticsAllowed } from './analyticsConsentStore';

export type MobileTapdbInitStatus =
  | { ok: true }
  | {
      ok: false;
      reason: 'not_consented' | 'missing_config' | 'native_unavailable' | 'native_error';
    };

let initPromise: Promise<MobileTapdbInitStatus> | null = null;

interface SelfHostTapdbConfig {
  clientId?: string;
  clientToken?: string;
  region?: string;
  channel?: string;
}

function selfHostTapdbConfig(): SelfHostTapdbConfig {
  const cindy = Constants.expoConfig?.extra?.cindy as
    | { tapdb?: SelfHostTapdbConfig }
    | undefined;
  return cindy?.tapdb ?? {};
}

export function initMobileTapdb(): Promise<MobileTapdbInitStatus> {
  if (initPromise) return initPromise;

  return hydrateAnalyticsConsent().then(() => {
    if (initPromise) return initPromise;
    if (!isAnalyticsAllowed()) {
      return { ok: false as const, reason: 'not_consented' as const };
    }
    return startInit();
  });
}

function startInit(): Promise<MobileTapdbInitStatus> {
  const selfHostConfig = selfHostTapdbConfig();
  const clientId =
    selfHostConfig.clientId?.trim() ||
    process.env.EXPO_PUBLIC_TAPTAP_CLIENT_ID?.trim();
  const clientToken =
    selfHostConfig.clientToken?.trim() ||
    process.env.EXPO_PUBLIC_TAPTAP_CLIENT_TOKEN?.trim();
  if (!clientId || !clientToken) {
    initPromise = Promise.resolve({ ok: false, reason: 'missing_config' });
    return initPromise;
  }

  initPromise = initializeTapdb({
    clientId,
    clientToken,
    region: resolveTapdbRegion(
      selfHostConfig.region || process.env.EXPO_PUBLIC_TAPDB_REGION,
    ),
    channel: resolveTapdbChannel(
      selfHostConfig.channel || process.env.EXPO_PUBLIC_TAPDB_CHANNEL,
      Platform.OS,
    ),
    properties: {
      xdt_surface: 'mobile',
      xdt_platform: Platform.OS,
      xdt_app_version: getMobileTapdbVersion(),
    },
  })
    .then(async (available) => {
      if (!available) return { ok: false as const, reason: 'native_unavailable' as const };
      await clearNativeTapdbUser();
      return { ok: true as const };
    })
    .catch(() => ({ ok: false as const, reason: 'native_error' as const }));

  return initPromise;
}

async function ensureReportingAllowed(): Promise<boolean> {
  await hydrateAnalyticsConsent();
  if (!isAnalyticsAllowed()) return false;
  const status = await initMobileTapdb();
  return status.ok && isAnalyticsAllowed();
}

let identityRevision = 0;
let identityWrite: Promise<void> = Promise.resolve();

export function setTapdbUser(usageAlias?: string): Promise<void> {
  const revision = ++identityRevision;
  identityWrite = identityWrite.catch(() => undefined).then(() => applyIdentity(revision, usageAlias));
  return identityWrite;
}

async function applyIdentity(revision: number, usageAlias?: string): Promise<void> {
  if (!(await ensureReportingAllowed()) || identityRevision !== revision) return;
  await clearNativeTapdbUser().catch(() => undefined);
  if (usageAlias && /^use1_[a-f0-9]{48}$/.test(usageAlias) && isAnalyticsAllowed() && identityRevision === revision) {
    try {
      await setTapdbUserId(usageAlias);
    } catch {
    }
  }
}

export async function clearTapdbUser(): Promise<void> {
  const revision = ++identityRevision;
  await identityWrite.catch(() => undefined);
  if (revision !== identityRevision) return;
  if (!initPromise) return;
  const status = await initPromise;
  if (!status.ok) return;
  await clearNativeTapdbUser().catch(() => undefined);
}

export function stopMobileTapdbReporting(): Promise<void> {
  return clearTapdbUser();
}

export function resolveTapdbChannel(value: string | undefined, platform = Platform.OS): string {
  const trimmed = value?.trim();
  if (trimmed) return trimmed;
  return platform === 'ios' ? 'AppStore' : 'NPKG';
}

export function resolveTapdbRegion(value: string | undefined): TapdbRegion {
  return value?.trim().toLowerCase() === 'global' ? 'global' : 'cn';
}

export function getMobileTapdbVersion(): string {
  return Constants.nativeAppVersion ?? Constants.expoConfig?.version ?? '0.0.0';
}

export const __testing = {
  resetInitPromise(): void {
    initPromise = null;
  },
};
