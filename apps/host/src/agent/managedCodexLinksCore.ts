import type { BigIntStats } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import { posix, win32 } from 'node:path';
import {
  AdmissionError,
  admissionDiagnosticCode,
  type AdmissionDiagnosticCode,
} from '@cindy/maker-core/handover-gate';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { refuseProfile } from '../../../desktop/src/main/managedProfileCheckCore.js';
import { sharedBuiltInSkillsRoot } from '../../../desktop/src/main/maker-host/built-in-skill-activation.js';
import {
  CODEX_LEGACY_CODEX_SKILLS_LINK_NAME,
  CODEX_SHARED_AGENTS_SKILLS_LINK_NAME,
} from '../../../desktop/src/main/maker-host/codex-global-skills.js';
import { getAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { codexHomeDir } from '../../../desktop/src/shared/codexHome.js';

export interface ManagedCodexLinks {
  verify(path: string, stat: BigIntStats, ioPath?: string): Promise<string | null>;
}

export type ManagedCodexLinkKind = 'auth' | 'skill' | 'plugin';

export interface ManagedCodexLinksFs {
  lstat(path: string, options: { bigint: true }): Promise<BigIntStats>;
  readlink(path: string): Promise<string>;
  realpath(path: string): Promise<string>;
  stat(path: string, options: { bigint: true }): Promise<BigIntStats>;
}

export interface ManagedCodexLinksOptions {
  appDataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  io?: Partial<ManagedCodexLinksFs>;
  platform?: NodeJS.Platform;
}

type ManagedCodexLinkDiagnosticStage =
  | 'readlink'
  | 'auth-stat'
  | 'auth-lstat'
  | 'directory-realpath'
  | 'directory-target-lstat'
  | 'directory-link-lstat'
  | 'plugin-overlay-marker-lstat';

interface ManagedCodexLinkDiagnostic {
  operation: 'verify-managed-codex-link';
  stage: ManagedCodexLinkDiagnosticStage;
  code: AdmissionDiagnosticCode | 'UNKNOWN';
}

const log = createLogger('host:managed-codex-links');

const DEFAULT_FS: ManagedCodexLinksFs = { lstat, readlink, realpath, stat };

const WIN32_SIBLING_CINDY_PROFILE_NAME_RE = /^cindy(?:global|dev)?(?:[-.][a-z0-9._-]+)?$/;
const POSIX_SIBLING_CINDY_PROFILE_NAME_RE = /^Cindy(?:Global|Dev)?(?:[-.][A-Za-z0-9._-]+)?$/;

const CODEX_ACCOUNT_OWNER_RE = /^[a-f0-9]{64}$/;
const CODEX_ACCOUNT_PROVIDER_RE = /^[a-z0-9_-]{1,40}$/;
const CODEX_PLUGIN_OVERLAY_MARKER = '.cindy-capability-routing.json';

function pathOpsFor(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix;
}

function siblingCindyProfilePattern(platform: NodeJS.Platform): RegExp {
  return platform === 'win32'
    ? WIN32_SIBLING_CINDY_PROFILE_NAME_RE
    : POSIX_SIBLING_CINDY_PROFILE_NAME_RE;
}

function failWithDiagnostic(stage: ManagedCodexLinkDiagnosticStage, error: unknown): never {
  const diagnostic: ManagedCodexLinkDiagnostic = {
    operation: 'verify-managed-codex-link',
    stage,
    code: admissionDiagnosticCode(error) ?? 'UNKNOWN',
  };
  log.warn('managed codex link verification failed', JSON.stringify(diagnostic));
  throw refuseProfile(diagnostic);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function stripWindowsNamespace(value: string, isWin32: boolean): string {
  return isWin32
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
}

function comparable(value: string, platform: NodeJS.Platform): string {
  const isWin32 = platform === 'win32';
  const resolved = pathOpsFor(platform).resolve(stripWindowsNamespace(value, isWin32));
  return isWin32 ? resolved.toLowerCase() : resolved;
}

export function isSafeManagedCodexTarget(
  value: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!value || value.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value)) {
    return false;
  }
  if (platform === 'win32') {
    const plain = stripWindowsNamespace(value, true);
    return /^[A-Za-z]:[\\/]/.test(plain) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(plain);
  }
  return posix.isAbsolute(value);
}

function isSameOrInside(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const pathOps = pathOpsFor(platform);
  const rel = pathOps.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !pathOps.isAbsolute(rel));
}

function configuredAppDataDir(): string | undefined {
  try { return getAppDataDir(); } catch { return undefined; }
}

function sameEntry(before: BigIntStats, after: BigIntStats): boolean {
  return after.isSymbolicLink() && before.dev === after.dev && before.ino === after.ino &&
    before.birthtimeNs === after.birthtimeNs && before.ctimeNs === after.ctimeNs && before.mode === after.mode;
}

async function canonicalEntryKey(
  value: string,
  io: ManagedCodexLinksFs,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const pathOps = pathOpsFor(platform);
  const parent = await io.realpath(pathOps.dirname(value)).catch(() => undefined);
  return parent === undefined ? undefined : comparable(pathOps.join(parent, pathOps.basename(value)), platform);
}

function uniqueComparable(values: readonly (string | undefined)[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const key = comparable(value, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

function splitRelativeSegments(root: string, target: string, platform: NodeJS.Platform): string[] | null {
  const pathOps = pathOpsFor(platform);
  const rel = pathOps.relative(comparable(root, platform), comparable(target, platform));
  if (!rel || rel.startsWith('..') || pathOps.isAbsolute(rel)) return null;
  const depth = rel.split(pathOps.sep).length;
  const parts: string[] = [];
  let current = pathOps.resolve(stripWindowsNamespace(target, platform === 'win32'));
  for (let i = 0; i < depth; i += 1) {
    parts.unshift(pathOps.basename(current));
    current = pathOps.dirname(current);
  }
  return parts;
}

interface LocatedCodexEntry {
  codexHome: string;
  isPrimary: boolean;
  rest: string[];
}

function locateManagedCodexEntry(
  entryPath: string,
  profileRootPaths: readonly string[],
  platform: NodeJS.Platform,
): LocatedCodexEntry | null {
  const pathOps = pathOpsFor(platform);
  for (const root of profileRootPaths) {
    const segments = splitRelativeSegments(root, entryPath, platform);
    if (!segments) continue;
    if (segments[0] === 'codex-home' && segments.length >= 2) {
      return {
        codexHome: pathOps.join(root, 'codex-home'),
        isPrimary: true,
        rest: segments.slice(1),
      };
    }
    if (
      segments[0] === 'codex-accounts' &&
      segments.length >= 4 &&
      CODEX_ACCOUNT_OWNER_RE.test(segments[1]!) &&
      CODEX_ACCOUNT_PROVIDER_RE.test(segments[2]!)
    ) {
      return {
        codexHome: pathOps.join(root, 'codex-accounts', segments[1]!, segments[2]!),
        isPrimary: false,
        rest: segments.slice(3),
      };
    }
  }
  return null;
}

export function classifyManagedCodexLinkPath(
  profileRoot: string,
  entryPath: string,
  platform: NodeJS.Platform = process.platform,
): ManagedCodexLinkKind | null {
  const located = locateManagedCodexEntry(entryPath, [profileRoot], platform);
  if (!located) return null;
  const { isPrimary, rest } = located;
  if (isPrimary && rest.length === 1 && rest[0] === 'auth.json') return 'auth';
  if (rest.length === 2 && rest[0] === 'skills') {
    const name = rest[1]!;
    if (
      name === CODEX_LEGACY_CODEX_SKILLS_LINK_NAME ||
      name === CODEX_SHARED_AGENTS_SKILLS_LINK_NAME ||
      (name.startsWith('cindy-') && name.length > 'cindy-'.length)
    ) {
      return 'skill';
    }
    return null;
  }
  if (rest.length === 3 && rest[0] === 'plugins' && rest[1] === 'cache') {
    const marketplace = rest[2]!;
    return marketplace && !marketplace.startsWith('.') ? 'plugin' : null;
  }
  if (rest.length === 4 && rest[0] === 'plugins' && rest[1] === 'cache') {
    const marketplace = rest[2]!;
    const pluginName = rest[3]!;
    if (!marketplace || marketplace.startsWith('.') || !pluginName || pluginName === CODEX_PLUGIN_OVERLAY_MARKER) {
      return null;
    }
    return 'plugin';
  }
  return null;
}

async function expandExactTargetKeys(
  candidates: readonly string[],
  io: ManagedCodexLinksFs,
  platform: NodeJS.Platform,
): Promise<Set<string>> {
  const allowed = new Set<string>();
  for (const candidate of candidates) {
    if (!isSafeManagedCodexTarget(candidate, platform)) continue;
    allowed.add(comparable(candidate, platform));
    const canonical = await canonicalEntryKey(candidate, io, platform);
    if (canonical !== undefined) allowed.add(canonical);
  }
  return allowed;
}

async function expandContainerKeys(
  directory: string,
  io: ManagedCodexLinksFs,
  platform: NodeJS.Platform,
): Promise<string[]> {
  const realDir = await io.realpath(directory).catch(() => undefined);
  return uniqueComparable([directory, realDir], platform);
}

function isProfileManagedSkillSegments(innerSegments: readonly string[]): boolean {
  const [first, second, third, fourth] = innerSegments;
  if (first === 'shared-system-skills' || first === 'system-skills') {
    return innerSegments.length >= 2;
  }
  if (first === 'managed-agent-skills' && second === 'cindy') {
    return innerSegments.length >= 3;
  }
  if (
    first === 'ghost-install-state' &&
    (second === 'skill-snapshots' || second === 'agent-skills')
  ) {
    return innerSegments.length >= 3;
  }
  if (
    first === 'owners' &&
    Boolean(second) &&
    third === 'ghost-install-state' &&
    (fourth === 'skill-snapshots' || fourth === 'agent-skills')
  ) {
    return innerSegments.length >= 5;
  }
  return false;
}

function isAllowedCindySkillTarget(
  target: string,
  profileRoots: readonly string[],
  sharedRoots: readonly string[],
  appDataRoots: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const pathOps = pathOpsFor(platform);
  const siblingPattern = siblingCindyProfilePattern(platform);
  const normalized = comparable(target, platform);
  for (const profileRoot of profileRoots) {
    const rel = pathOps.relative(profileRoot, normalized);
    if (!rel || rel.startsWith('..') || pathOps.isAbsolute(rel)) continue;
    if (isProfileManagedSkillSegments(rel.split(pathOps.sep))) return true;
  }
  for (const sharedRoot of sharedRoots) {
    const rel = pathOps.relative(sharedRoot, normalized);
    if (rel && !rel.startsWith('..') && !pathOps.isAbsolute(rel)) return true;
  }
  for (const appDataRoot of appDataRoots) {
    const rel = pathOps.relative(appDataRoot, normalized);
    if (!rel || rel.startsWith('..') || pathOps.isAbsolute(rel)) continue;
    const [profileName, ...innerSegments] = rel.split(pathOps.sep);
    if (!profileName || !siblingPattern.test(profileName)) continue;
    if (isProfileManagedSkillSegments(innerSegments)) return true;
  }
  return false;
}

async function verifyDirectoryLinkDestination(
  entryPath: string,
  entryStat: BigIntStats,
  containerKeys: readonly string[],
  io: ManagedCodexLinksFs,
  platform: NodeJS.Platform,
  validateDestination?: (destination: string) => boolean,
): Promise<void> {
  const destination = await io.realpath(entryPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null;
    failWithDiagnostic('directory-realpath', error);
  });
  if (destination !== null) {
    const comparableDestination = comparable(destination, platform);
    if (containerKeys.some((dir) => isSameOrInside(comparableDestination, dir, platform))) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    if (validateDestination && !validateDestination(destination)) {
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    }
    const landed = await io.lstat(destination, { bigint: true }).catch((error: unknown) => {
      failWithDiagnostic('directory-target-lstat', error);
    });
    if (!landed.isDirectory()) throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
  const after = await io.lstat(entryPath, { bigint: true }).catch((error: unknown) => {
    failWithDiagnostic('directory-link-lstat', error);
  });
  if (!sameEntry(entryStat, after)) throw new AdmissionError('HANDOVER_UNVERIFIED');
}

function sharedSkillsRootForPlatform(appDataDir: string, platform: NodeJS.Platform): string {
  return platform === process.platform
    ? sharedBuiltInSkillsRoot(appDataDir)
    : pathOpsFor(platform).join(appDataDir, 'Cindy', 'shared-system-skills');
}

let cachedHomeDir = '';

function resolveDefaultHomeDir(): string {
  try {
    const resolved = os.homedir();
    if (resolved) cachedHomeDir = resolved;
    return resolved;
  } catch {
    return cachedHomeDir;
  }
}

export async function readManagedCodexLinks(
  profile: string,
  options: ManagedCodexLinksOptions = {},
): Promise<ManagedCodexLinks> {
  const platform = options.platform ?? process.platform;
  const pathOps = pathOpsFor(platform);
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? resolveDefaultHomeDir();
  const appDataDir = options.appDataDir ?? configuredAppDataDir();
  const io: ManagedCodexLinksFs = {
    lstat: options.io?.lstat ?? DEFAULT_FS.lstat,
    readlink: options.io?.readlink ?? DEFAULT_FS.readlink,
    realpath: options.io?.realpath ?? DEFAULT_FS.realpath,
    stat: options.io?.stat ?? DEFAULT_FS.stat,
  };

  const [realProfile, realHomeDir, realAppDataDir] = await Promise.all([
    io.realpath(profile).catch(() => undefined),
    isSafeManagedCodexTarget(homeDir, platform) ? io.realpath(homeDir).catch(() => undefined) : Promise.resolve(undefined),
    appDataDir && isSafeManagedCodexTarget(appDataDir, platform) ? io.realpath(appDataDir).catch(() => undefined) : Promise.resolve(undefined),
  ]);

  const profileRootPaths = realProfile && comparable(realProfile, platform) !== comparable(profile, platform)
    ? [profile, realProfile]
    : [profile];
  const profileRoots = uniqueComparable(profileRootPaths, platform);
  const appDataRoots = uniqueComparable([
    appDataDir && isSafeManagedCodexTarget(appDataDir, platform) ? appDataDir : undefined,
    realAppDataDir,
  ], platform);
  const sharedRootCandidates = [
    ...(appDataDir && isSafeManagedCodexTarget(appDataDir, platform) ? [sharedSkillsRootForPlatform(appDataDir, platform)] : []),
    ...(realAppDataDir ? [sharedSkillsRootForPlatform(realAppDataDir, platform)] : []),
  ];
  const realSharedRoots = await Promise.all(
    sharedRootCandidates.map((root) => io.realpath(root).catch(() => undefined)),
  );
  const sharedRoots = uniqueComparable([...sharedRootCandidates, ...realSharedRoots], platform);

  const authLinkKeys = new Set(profileRoots.map((root) => comparable(pathOps.join(root, 'codex-home', 'auth.json'), platform)));

  const sourceCodexHomes: string[] = [];
  if (isSafeManagedCodexTarget(homeDir, platform)) {
    sourceCodexHomes.push(pathOps.join(homeDir, '.codex'));
    if (realHomeDir) sourceCodexHomes.push(pathOps.join(realHomeDir, '.codex'));
  }
  if (env.CODEX_HOME && isSafeManagedCodexTarget(env.CODEX_HOME, platform)) {
    const configuredHome = platform === process.platform
      ? codexHomeDir(env, homeDir)
      : env.CODEX_HOME;
    sourceCodexHomes.push(configuredHome);
    const realConfiguredHome = await io.realpath(configuredHome).catch(() => undefined);
    if (realConfiguredHome) sourceCodexHomes.push(realConfiguredHome);
  }

  const agentsSkillCandidates: string[] = [];
  if (isSafeManagedCodexTarget(homeDir, platform)) {
    agentsSkillCandidates.push(pathOps.join(homeDir, '.agents', 'skills'));
    if (realHomeDir) agentsSkillCandidates.push(pathOps.join(realHomeDir, '.agents', 'skills'));
  }

  const sourcePluginCacheDirs = sourceCodexHomes.map((dir) => pathOps.join(dir, 'plugins', 'cache'));

  const [allowedAuthTargets, allowedLegacyCodexSkillTargets, allowedAgentsSkillTargets] = await Promise.all([
    expandExactTargetKeys(sourceCodexHomes.map((dir) => pathOps.join(dir, 'auth.json')), io, platform),
    expandExactTargetKeys(sourceCodexHomes.map((dir) => pathOps.join(dir, 'skills')), io, platform),
    expandExactTargetKeys(agentsSkillCandidates, io, platform),
  ]);

  return {
    async verify(entryPath, entryStat, ioPath = entryPath) {
      if (!entryStat.isSymbolicLink()) return null;
      const located = locateManagedCodexEntry(entryPath, profileRootPaths, platform);
      if (!located) return null;

      const { codexHome, isPrimary, rest } = located;
      const isAuthLink = isPrimary && rest.length === 1 && rest[0] === 'auth.json';
      const isSkillLink = rest.length === 2 && rest[0] === 'skills';
      const isDirectMarketplaceLink = rest.length === 3 && rest[0] === 'plugins' && rest[1] === 'cache';
      const isOverlayPluginLink = rest.length === 4 && rest[0] === 'plugins' && rest[1] === 'cache';
      if (!isAuthLink && !isSkillLink && !isDirectMarketplaceLink && !isOverlayPluginLink) {
        return null;
      }

      const raw = await io.readlink(ioPath).catch((error: unknown) => {
        failWithDiagnostic('readlink', error);
      });
      if (!isSafeManagedCodexTarget(raw, platform)) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const comparableRaw = comparable(raw, platform);

      if (isAuthLink) {
        if (authLinkKeys.has(comparableRaw) || !allowedAuthTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const landed = await io.stat(ioPath, { bigint: true }).catch((error: unknown) => {
          if (isErrnoCode(error, 'ENOENT')) return null;
          failWithDiagnostic('auth-stat', error);
        });
        if (landed !== null && !landed.isFile()) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const after = await io.lstat(ioPath, { bigint: true }).catch((error: unknown) => {
          failWithDiagnostic('auth-lstat', error);
        });
        if (!sameEntry(entryStat, after)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        return raw;
      }

      if (isSkillLink) {
        const name = rest[1]!;
        const isLegacyCodex = name === CODEX_LEGACY_CODEX_SKILLS_LINK_NAME;
        const isAgents = name === CODEX_SHARED_AGENTS_SKILLS_LINK_NAME;
        const isCindySkill = name.startsWith('cindy-') && name.length > 'cindy-'.length;
        if (!isLegacyCodex && !isAgents && !isCindySkill) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const skillsDirKeys = await expandContainerKeys(pathOps.join(codexHome, 'skills'), io, platform);
        if (skillsDirKeys.some((dir) => isSameOrInside(comparableRaw, dir, platform))) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isLegacyCodex && !allowedLegacyCodexSkillTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isAgents && !allowedAgentsSkillTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isCindySkill && !isAllowedCindySkillTarget(raw, profileRoots, sharedRoots, appDataRoots, platform)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        await verifyDirectoryLinkDestination(
          ioPath,
          entryStat,
          skillsDirKeys,
          io,
          platform,
          isCindySkill
            ? (destination) => isAllowedCindySkillTarget(destination, profileRoots, sharedRoots, appDataRoots, platform)
            : undefined,
        );
        return raw;
      }

      const marketplace = rest[2]!;
      if (!marketplace || marketplace.startsWith('.')) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      const cacheDirKeys = await expandContainerKeys(pathOps.join(codexHome, 'plugins', 'cache'), io, platform);
      if (cacheDirKeys.some((dir) => isSameOrInside(comparableRaw, dir, platform))) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }

      if (isDirectMarketplaceLink) {
        const allowedTargets = await expandExactTargetKeys(
          sourcePluginCacheDirs.map((dir) => pathOps.join(dir, marketplace)),
          io,
          platform,
        );
        if (!allowedTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        await verifyDirectoryLinkDestination(ioPath, entryStat, cacheDirKeys, io, platform);
        return raw;
      }

      const pluginName = rest[3]!;
      if (!pluginName || pluginName === CODEX_PLUGIN_OVERLAY_MARKER) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      const markerStat = await io.lstat(pathOps.join(pathOps.dirname(ioPath), CODEX_PLUGIN_OVERLAY_MARKER), { bigint: true }).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) throw new AdmissionError('HANDOVER_UNVERIFIED');
        failWithDiagnostic('plugin-overlay-marker-lstat', error);
      });
      if (!markerStat.isFile() || markerStat.nlink !== 1n) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      const allowedTargets = await expandExactTargetKeys(
        sourcePluginCacheDirs.map((dir) => pathOps.join(dir, marketplace, pluginName)),
        io,
        platform,
      );
      if (!allowedTargets.has(comparableRaw)) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      await verifyDirectoryLinkDestination(ioPath, entryStat, cacheDirKeys, io, platform);
      return raw;
    },
  };
}
