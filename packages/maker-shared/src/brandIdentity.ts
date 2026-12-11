import { BRAND_NAME } from './branding.js';

export type CindyRegion = 'cn' | 'global' | 'dev';

export const DEFAULT_CINDY_REGION: CindyRegion = 'global';

export function resolveCindyRegion(raw?: string | null): CindyRegion {
  const v = raw?.trim().toLowerCase();
  if (!v) return DEFAULT_CINDY_REGION;
  if (v === 'cn' || v === 'global' || v === 'dev') return v;
  throw new Error(`Invalid Cindy region: ${raw}; expected cn, global or dev`);
}

export interface BrandIdentity {
  readonly displayName: string;
  readonly executableName: string;
  readonly executableNameByRegion: Readonly<Record<CindyRegion, string>>;
  readonly appIdByRegion: Readonly<Record<CindyRegion, string>>;
  readonly primaryScheme: string;
  readonly legacySchemes: readonly string[];
  readonly userDataDirName: string;
  readonly userDataDirNameByRegion: Readonly<Record<CindyRegion, string>>;
  readonly legacyUserDataDirNames: readonly string[];
  readonly legacyUserDataDirNamesByRegion: Readonly<
    Record<CindyRegion, readonly string[]>
  >;
  readonly legacyDialogueUserDataDirNamesByRegion: Readonly<
    Record<CindyRegion, readonly string[]>
  >;
  readonly cdnPrefix: string;
  readonly updaterName: string;
  readonly dbFilePrefix: string;
  readonly legacyDbFilePrefixes: readonly string[];
}

export const BRAND_IDENTITY: BrandIdentity = Object.freeze({
  displayName: BRAND_NAME,
  executableName: 'Cindy',
  executableNameByRegion: Object.freeze({
    cn: 'Cindy',
    global: 'Cindy',
    dev: 'CindyDev',
  }),
  appIdByRegion: Object.freeze({
    cn: 'com.xd.cindycn',
    global: 'com.xd.cindy',
    dev: 'com.xd.cindydev',
  }),
  primaryScheme: 'cindy',
  legacySchemes: Object.freeze(['xdt-maker']),
  userDataDirName: 'Cindy',
  userDataDirNameByRegion: Object.freeze({
    cn: 'Cindy',
    global: 'CindyGlobal',
    dev: 'CindyDev',
  }),
  legacyUserDataDirNames: Object.freeze(['xdt-maker']),
  legacyUserDataDirNamesByRegion: Object.freeze({
    cn: Object.freeze(['xdt-maker']),
    global: Object.freeze([]),
    dev: Object.freeze([]),
  }),
  legacyDialogueUserDataDirNamesByRegion: Object.freeze({
    cn: Object.freeze(['xdt-maker']),
    global: Object.freeze([]),
    dev: Object.freeze([]),
  }),
  cdnPrefix: 'cindy',
  updaterName: 'cindy-updater',
  dbFilePrefix: 'cindy',
  legacyDbFilePrefixes: Object.freeze(['xdt-maker']),
});

export function brandAppId(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.appIdByRegion[region];
}

export function brandBundleIdPrefix(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.appIdByRegion[region];
}

export function brandExecutableName(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.executableNameByRegion[region];
}

export function brandUserDataDirName(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): string {
  return identity.userDataDirNameByRegion[region];
}

export function allDeepLinkSchemes(identity: BrandIdentity = BRAND_IDENTITY): readonly string[] {
  return [identity.primaryScheme, ...identity.legacySchemes];
}

export function buildTaskDeepLink(sessionId: string, deviceId?: string | null): string {
  const part = (value: string) => encodeURIComponent(value).replace(/[.!'()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${BRAND_IDENTITY.primaryScheme}://session/${part(sessionId)}${deviceId ? `?device=${part(deviceId)}` : ''}`;
}

export function allUserDataDirNames(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): readonly string[] {
  return [
    identity.userDataDirNameByRegion[region],
    ...identity.legacyUserDataDirNamesByRegion[region],
  ];
}

export function legacyDialogueUserDataDirNames(
  region: CindyRegion = DEFAULT_CINDY_REGION,
  identity: BrandIdentity = BRAND_IDENTITY,
): readonly string[] {
  return identity.legacyDialogueUserDataDirNamesByRegion[region];
}

export function legacyBrandUserDataDirNames(
  identity: BrandIdentity = BRAND_IDENTITY,
): readonly string[] {
  return identity.legacyUserDataDirNames;
}
