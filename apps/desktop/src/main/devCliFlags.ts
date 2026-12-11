import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

function flipAsciiCase(s: string): string {
  return s.replace(/[a-zA-Z]/g, (ch) =>
    ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
  );
}

function volumeIsCaseInsensitive(existingDir: string): boolean {
  let dir = existingDir;
  for (;;) {
    const parent = dirname(dir);
    const atRoot = parent === dir;
    if (!atRoot) {
      try {
        if (statSync(parent).dev !== statSync(dir).dev) return false;
      } catch {
        return false;
      }
    }
    const name = basename(dir);
    const flipped = flipAsciiCase(name);
    if (flipped !== name) {
      try {
        return realpathSync.native(join(parent, flipped)) === realpathSync.native(dir);
      } catch {
        return false;
      }
    }
    if (atRoot) return false;
    dir = parent;
  }
}

function defaultCanonicalizePath(p: string): string {
  const resolved = resolve(p);
  try {
    const real = realpathSync.native(resolved);
    return volumeIsCaseInsensitive(real) ? real.toLowerCase() : real;
  } catch {
  }
  let dir = resolved;
  const suffix: string[] = [];
  for (;;) {
    const parent = dirname(dir);
    suffix.unshift(basename(dir));
    if (parent === dir) return resolved;
    dir = parent;
    try {
      const ancestorReal = realpathSync.native(dir);
      const rest = suffix.join(sep);
      const joined = join(ancestorReal, rest);
      return volumeIsCaseInsensitive(ancestorReal) ? joined.toLowerCase() : joined;
    } catch {
    }
  }
}

const ISOLATION_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

export const OFFICIAL_USER_DATA_DIR_NAMES = ['Cindy', 'CindyGlobal', 'CindyDev'] as const;

export interface DevCliFlagsInput {
  argv: readonly string[];
  isPackaged: boolean;
  envUserDataDir: string | undefined;
  canonicalizePath?: (p: string) => string;
  defaultUserDataDir: string;
  appDataDir?: string;
  envIsolated: string | undefined;
  envIsolationName: string | undefined;
  envUserDataDirEpoch: string | undefined;
  envDeviceIdOverride: string | undefined;
  envSchedulerPassive: string | undefined;
  envEndpointsCdn: string | undefined;
}

export type DevProfileKind = 'production-shared' | 'isolated-sandbox' | 'custom';

export interface DevCliFlags {
  schedulerPassive: boolean;
  isolated: boolean;
  profileKind: DevProfileKind;
  isolatedOnProductionProfile: boolean;
  userDataDirOverride: string | null;
  isolatedDirIsEpochDerived: boolean;
  needsIsolatedDeviceId: boolean;
  isolationName: string | null;
  invalidIsolationName: string | null;
  endpointsCdn: boolean;
}

export function shouldRequestSingleInstanceLock(input: {
  isPackaged: boolean;
  schedulerPassive: boolean;
}): boolean {
  return input.isPackaged || !input.schedulerPassive;
}

export function resolveSingleInstanceLockUserDataDir(input: {
  isPackaged: boolean;
  userDataDir: string;
}): string {
  return input.isPackaged
    ? input.userDataDir
    : join(input.userDataDir, 'dev-single-instance-lock');
}

export function shouldEnforcePassiveMigrationCompatibility(input: {
  isPackaged: boolean;
  schedulerPassive: boolean;
  profileKind: DevProfileKind;
}): boolean {
  return !input.isPackaged && input.schedulerPassive && input.profileKind !== 'isolated-sandbox';
}

export function resolveOfficialUserDataDirs(appDataDir: string): string[] {
  return OFFICIAL_USER_DATA_DIR_NAMES.map((name) => join(appDataDir, name));
}

function isOfficialUserDataDir(
  dir: string,
  officialDirs: readonly string[],
  canonicalize: (value: string) => string,
): boolean {
  const target = canonicalize(dir);
  return officialDirs.some((official) => canonicalize(official) === target);
}

function officialDirsFromInput(input: {
  officialUserDataDirs?: readonly string[];
  appDataDir?: string;
  productionUserDataDir?: string;
  effectiveUserDataDir?: string;
}): readonly string[] {
  if (input.officialUserDataDirs) return input.officialUserDataDirs;
  const appDataDir =
    input.appDataDir ??
    dirname(input.productionUserDataDir ?? input.effectiveUserDataDir ?? '');
  return resolveOfficialUserDataDirs(appDataDir);
}

export function isIsolatedIdentityOnProductionProfile(input: {
  isolated: boolean;
  effectiveUserDataDir: string;
  productionUserDataDir?: string;
  appDataDir?: string;
  officialUserDataDirs?: readonly string[];
  canonicalizePath?: (value: string) => string;
}): boolean {
  if (!input.isolated) return false;
  const canonicalize = input.canonicalizePath ?? defaultCanonicalizePath;
  return isOfficialUserDataDir(
    input.effectiveUserDataDir,
    officialDirsFromInput(input),
    canonicalize,
  );
}

export function resolveDevProfileKind(input: {
  isolatedDirIsEpochDerived: boolean;
  effectiveUserDataDir: string;
  productionUserDataDir?: string;
  appDataDir?: string;
  officialUserDataDirs?: readonly string[];
  canonicalizePath?: (value: string) => string;
}): DevProfileKind {
  const canonicalize = input.canonicalizePath ?? defaultCanonicalizePath;
  const officialDirs = officialDirsFromInput(input);
  if (isOfficialUserDataDir(input.effectiveUserDataDir, officialDirs, canonicalize)) {
    return 'production-shared';
  }
  if (input.isolatedDirIsEpochDerived) return 'isolated-sandbox';
  return 'custom';
}

export function resolveDevCliFlags(input: DevCliFlagsInput): DevCliFlags {
  if (input.isPackaged) {
    return {
      schedulerPassive: false,
      isolated: false,
      profileKind: 'production-shared',
      isolatedOnProductionProfile: false,
      userDataDirOverride: null,
      isolatedDirIsEpochDerived: false,
      needsIsolatedDeviceId: false,
      isolationName: null,
      invalidIsolationName: null,
      endpointsCdn: false,
    };
  }

  let isolated = false;
  let isolationName: string | null = null;
  let invalidIsolationName: string | null = null;
  for (const arg of input.argv) {
    if (arg === '--isolated') {
      isolated = true;
    } else if (arg.startsWith('--isolated=')) {
      isolated = true;
      const raw = arg.slice('--isolated='.length);
      if (ISOLATION_NAME_RE.test(raw)) isolationName = raw;
      else invalidIsolationName = raw;
    }
  }
  if (!isolated && input.envIsolated === '1') {
    isolated = true;
    const rawName = input.envIsolationName?.trim();
    if (rawName) {
      if (ISOLATION_NAME_RE.test(rawName)) isolationName = rawName;
      else invalidIsolationName = rawName;
    }
  }

  const envDir = input.envUserDataDir?.trim() ? input.envUserDataDir : undefined;
  const epochDerivedDir = `${input.defaultUserDataDir}-dev2${isolationName ? `-${isolationName}` : ''}`;
  let userDataDirOverride: string | null = envDir ?? null;
  if (isolated && !envDir) {
    userDataDirOverride = epochDerivedDir;
  }
  const canonicalize = input.canonicalizePath ?? defaultCanonicalizePath;
  const explicitDirTrusted = !envDir || input.envUserDataDirEpoch === '1';
  const isolatedDirIsEpochDerived =
    isolated &&
    explicitDirTrusted &&
    userDataDirOverride !== null &&
    canonicalize(userDataDirOverride) === canonicalize(epochDerivedDir);
  const effectiveUserDataDir = userDataDirOverride ?? input.defaultUserDataDir;
  const officialUserDataDirs = resolveOfficialUserDataDirs(
    input.appDataDir ?? dirname(input.defaultUserDataDir),
  );
  const isolatedOnProductionProfile = isIsolatedIdentityOnProductionProfile({
    isolated,
    effectiveUserDataDir,
    officialUserDataDirs,
    canonicalizePath: canonicalize,
  });
  const profileKind = resolveDevProfileKind({
    isolatedDirIsEpochDerived,
    effectiveUserDataDir,
    officialUserDataDirs,
    canonicalizePath: canonicalize,
  });
  return {
    schedulerPassive: input.argv.includes('--passive') || input.envSchedulerPassive === '1',
    isolated,
    profileKind,
    isolatedOnProductionProfile,
    userDataDirOverride,
    isolatedDirIsEpochDerived,
    needsIsolatedDeviceId: isolated && !input.envDeviceIdOverride?.trim(),
    isolationName,
    invalidIsolationName,
    endpointsCdn: input.argv.includes('--endpoints-cdn') || input.envEndpointsCdn === '1',
  };
}
