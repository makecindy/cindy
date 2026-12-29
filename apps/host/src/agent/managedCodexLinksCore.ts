import type { BigIntStats } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AdmissionError,
  admissionDiagnosticCode,
  type AdmissionDiagnosticCode,
} from '@cindy/maker-core/handover-gate';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { sharedBuiltInSkillsRoot } from '../../../desktop/src/main/maker-host/built-in-skill-activation.js';
import {
  CODEX_LEGACY_CODEX_SKILLS_LINK_NAME,
  CODEX_SHARED_AGENTS_SKILLS_LINK_NAME,
} from '../../../desktop/src/main/maker-host/codex-global-skills.js';
import { getAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { codexHomeDir } from '../../../desktop/src/shared/codexHome.js';

export interface ManagedCodexLinks {
  verify(path: string, stat: BigIntStats): Promise<string | null>;
}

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

const SIBLING_CINDY_PROFILE_NAME_RE =
  process.platform === 'win32'
    ? /^cindy(?:global|dev)?(?:[-.][a-z0-9._-]+)?$/
    : /^Cindy(?:Global|Dev)?(?:[-.][A-Za-z0-9._-]+)?$/;

const CODEX_ACCOUNT_OWNER_RE = /^[a-f0-9]{64}$/;
const CODEX_ACCOUNT_PROVIDER_RE = /^[a-z0-9_-]{1,40}$/;
const CODEX_PLUGIN_OVERLAY_MARKER = '.cindy-capability-routing.json';

function failWithDiagnostic(stage: ManagedCodexLinkDiagnosticStage, error: unknown): never {
  const diagnostic: ManagedCodexLinkDiagnostic = {
    operation: 'verify-managed-codex-link',
    stage,
    code: admissionDiagnosticCode(error) ?? 'UNKNOWN',
  };
  log.warn('managed codex link verification failed', JSON.stringify(diagnostic));
  throw new AdmissionError('HANDOVER_UNVERIFIED');
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function stripWindowsNamespace(value: string): string {
  return process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
}

function comparable(value: string): string {
  const resolved = resolve(stripWindowsNamespace(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSafeAbsolutePath(value: string): boolean {
  return Boolean(value) && !value.includes('\0') && isAbsolute(value) &&
    !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(value);
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function configuredAppDataDir(): string | undefined {
  try { return getAppDataDir(); } catch { return undefined; }
}

function sameEntry(before: BigIntStats, after: BigIntStats): boolean {
  return after.isSymbolicLink() && before.dev === after.dev && before.ino === after.ino &&
    before.birthtimeNs === after.birthtimeNs && before.ctimeNs === after.ctimeNs && before.mode === after.mode;
}

async function canonicalEntryKey(value: string, io: ManagedCodexLinksFs): Promise<string | undefined> {
  const parent = await io.realpath(dirname(value)).catch(() => undefined);
  return parent === undefined ? undefined : comparable(join(parent, basename(value)));
}

function uniqueComparable(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const key = comparable(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}

function splitRelativeSegments(root: string, target: string): string[] | null {
  const rel = relative(comparable(root), comparable(target));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const depth = rel.split(sep).length;
  const parts: string[] = [];
  let current = resolve(stripWindowsNamespace(target));
  for (let i = 0; i < depth; i += 1) {
    parts.unshift(basename(current));
    current = dirname(current);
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
): LocatedCodexEntry | null {
  for (const root of profileRootPaths) {
    const segments = splitRelativeSegments(root, entryPath);
    if (!segments) continue;
    if (segments[0] === 'codex-home' && segments.length >= 2) {
      return {
        codexHome: join(root, 'codex-home'),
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
        codexHome: join(root, 'codex-accounts', segments[1]!, segments[2]!),
        isPrimary: false,
        rest: segments.slice(3),
      };
    }
  }
  return null;
}

async function expandExactTargetKeys(candidates: readonly string[], io: ManagedCodexLinksFs): Promise<Set<string>> {
  const allowed = new Set<string>();
  for (const candidate of candidates) {
    if (!isSafeAbsolutePath(candidate)) continue;
    allowed.add(comparable(candidate));
    const canonical = await canonicalEntryKey(candidate, io);
    if (canonical !== undefined) allowed.add(canonical);
  }
  return allowed;
}

async function expandContainerKeys(directory: string, io: ManagedCodexLinksFs): Promise<string[]> {
  const realDir = await io.realpath(directory).catch(() => undefined);
  return uniqueComparable([directory, realDir]);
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
): boolean {
  const normalized = comparable(target);
  for (const profileRoot of profileRoots) {
    const rel = relative(profileRoot, normalized);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (isProfileManagedSkillSegments(rel.split(sep))) return true;
  }
  for (const sharedRoot of sharedRoots) {
    const rel = relative(sharedRoot, normalized);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return true;
  }
  for (const appDataRoot of appDataRoots) {
    const rel = relative(appDataRoot, normalized);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    const [profileName, ...innerSegments] = rel.split(sep);
    if (!profileName || !SIBLING_CINDY_PROFILE_NAME_RE.test(profileName)) continue;
    if (isProfileManagedSkillSegments(innerSegments)) return true;
  }
  return false;
}

async function verifyDirectoryLinkDestination(
  entryPath: string,
  entryStat: BigIntStats,
  containerKeys: readonly string[],
  io: ManagedCodexLinksFs,
  validateDestination?: (destination: string) => boolean,
): Promise<void> {
  const destination = await io.realpath(entryPath).catch((error: unknown) => {
    if (isErrnoCode(error, 'ENOENT')) return null;
    failWithDiagnostic('directory-realpath', error);
  });
  if (destination !== null) {
    const comparableDestination = comparable(destination);
    if (containerKeys.some((dir) => isSameOrInside(comparableDestination, dir))) {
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

export async function readManagedCodexLinks(
  profile: string,
  options: ManagedCodexLinksOptions = {},
): Promise<ManagedCodexLinks> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const appDataDir = options.appDataDir ?? configuredAppDataDir();
  const io: ManagedCodexLinksFs = {
    lstat: options.io?.lstat ?? DEFAULT_FS.lstat,
    readlink: options.io?.readlink ?? DEFAULT_FS.readlink,
    realpath: options.io?.realpath ?? DEFAULT_FS.realpath,
    stat: options.io?.stat ?? DEFAULT_FS.stat,
  };

  const [realProfile, realHomeDir, realAppDataDir] = await Promise.all([
    io.realpath(profile).catch(() => undefined),
    isSafeAbsolutePath(homeDir) ? io.realpath(homeDir).catch(() => undefined) : Promise.resolve(undefined),
    appDataDir && isSafeAbsolutePath(appDataDir) ? io.realpath(appDataDir).catch(() => undefined) : Promise.resolve(undefined),
  ]);

  const profileRootPaths = realProfile && comparable(realProfile) !== comparable(profile)
    ? [profile, realProfile]
    : [profile];
  const profileRoots = uniqueComparable(profileRootPaths);
  const appDataRoots = uniqueComparable([
    appDataDir && isSafeAbsolutePath(appDataDir) ? appDataDir : undefined,
    realAppDataDir,
  ]);
  const sharedRootCandidates = [
    ...(appDataDir && isSafeAbsolutePath(appDataDir) ? [sharedBuiltInSkillsRoot(appDataDir)] : []),
    ...(realAppDataDir ? [sharedBuiltInSkillsRoot(realAppDataDir)] : []),
  ];
  const realSharedRoots = await Promise.all(
    sharedRootCandidates.map((root) => io.realpath(root).catch(() => undefined)),
  );
  const sharedRoots = uniqueComparable([...sharedRootCandidates, ...realSharedRoots]);

  const authLinkKeys = new Set(profileRoots.map((root) => comparable(join(root, 'codex-home', 'auth.json'))));

  const sourceCodexHomes: string[] = [];
  if (isSafeAbsolutePath(homeDir)) {
    sourceCodexHomes.push(join(homeDir, '.codex'));
    if (realHomeDir) sourceCodexHomes.push(join(realHomeDir, '.codex'));
  }
  if (env.CODEX_HOME && isSafeAbsolutePath(env.CODEX_HOME)) {
    const configuredHome = codexHomeDir(env, homeDir);
    sourceCodexHomes.push(configuredHome);
    const realConfiguredHome = await io.realpath(configuredHome).catch(() => undefined);
    if (realConfiguredHome) sourceCodexHomes.push(realConfiguredHome);
  }

  const agentsSkillCandidates: string[] = [];
  if (isSafeAbsolutePath(homeDir)) {
    agentsSkillCandidates.push(join(homeDir, '.agents', 'skills'));
    if (realHomeDir) agentsSkillCandidates.push(join(realHomeDir, '.agents', 'skills'));
  }

  const sourcePluginCacheDirs = sourceCodexHomes.map((dir) => join(dir, 'plugins', 'cache'));

  const [allowedAuthTargets, allowedLegacyCodexSkillTargets, allowedAgentsSkillTargets] = await Promise.all([
    expandExactTargetKeys(sourceCodexHomes.map((dir) => join(dir, 'auth.json')), io),
    expandExactTargetKeys(sourceCodexHomes.map((dir) => join(dir, 'skills')), io),
    expandExactTargetKeys(agentsSkillCandidates, io),
  ]);

  return {
    async verify(entryPath, entryStat) {
      if (!entryStat.isSymbolicLink()) return null;
      const located = locateManagedCodexEntry(entryPath, profileRootPaths);
      if (!located) return null;

      const { codexHome, isPrimary, rest } = located;
      const isAuthLink = isPrimary && rest.length === 1 && rest[0] === 'auth.json';
      const isSkillLink = rest.length === 2 && rest[0] === 'skills';
      const isDirectMarketplaceLink = rest.length === 3 && rest[0] === 'plugins' && rest[1] === 'cache';
      const isOverlayPluginLink = rest.length === 4 && rest[0] === 'plugins' && rest[1] === 'cache';
      if (!isAuthLink && !isSkillLink && !isDirectMarketplaceLink && !isOverlayPluginLink) {
        return null;
      }

      const raw = await io.readlink(entryPath).catch((error: unknown) => {
        failWithDiagnostic('readlink', error);
      });
      if (!isSafeAbsolutePath(raw)) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const comparableRaw = comparable(raw);

      if (isAuthLink) {
        if (authLinkKeys.has(comparableRaw) || !allowedAuthTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const landed = await io.stat(entryPath, { bigint: true }).catch((error: unknown) => {
          if (isErrnoCode(error, 'ENOENT')) return null;
          failWithDiagnostic('auth-stat', error);
        });
        if (landed !== null && !landed.isFile()) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const after = await io.lstat(entryPath, { bigint: true }).catch((error: unknown) => {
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
        const skillsDirKeys = await expandContainerKeys(join(codexHome, 'skills'), io);
        if (skillsDirKeys.some((dir) => isSameOrInside(comparableRaw, dir))) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isLegacyCodex && !allowedLegacyCodexSkillTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isAgents && !allowedAgentsSkillTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isCindySkill && !isAllowedCindySkillTarget(raw, profileRoots, sharedRoots, appDataRoots)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        await verifyDirectoryLinkDestination(
          entryPath,
          entryStat,
          skillsDirKeys,
          io,
          isCindySkill
            ? (destination) => isAllowedCindySkillTarget(destination, profileRoots, sharedRoots, appDataRoots)
            : undefined,
        );
        return raw;
      }

      const marketplace = rest[2]!;
      if (!marketplace || marketplace.startsWith('.')) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      const cacheDirKeys = await expandContainerKeys(join(codexHome, 'plugins', 'cache'), io);
      if (cacheDirKeys.some((dir) => isSameOrInside(comparableRaw, dir))) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }

      if (isDirectMarketplaceLink) {
        const allowedTargets = await expandExactTargetKeys(
          sourcePluginCacheDirs.map((dir) => join(dir, marketplace)),
          io,
        );
        if (!allowedTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        await verifyDirectoryLinkDestination(entryPath, entryStat, cacheDirKeys, io);
        return raw;
      }

      const pluginName = rest[3]!;
      if (!pluginName || pluginName === CODEX_PLUGIN_OVERLAY_MARKER) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      const markerStat = await io.lstat(join(dirname(entryPath), CODEX_PLUGIN_OVERLAY_MARKER), { bigint: true }).catch((error: unknown) => {
        if (isErrnoCode(error, 'ENOENT')) throw new AdmissionError('HANDOVER_UNVERIFIED');
        failWithDiagnostic('plugin-overlay-marker-lstat', error);
      });
      if (!markerStat.isFile() || markerStat.nlink !== 1n) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      const allowedTargets = await expandExactTargetKeys(
        sourcePluginCacheDirs.map((dir) => join(dir, marketplace, pluginName)),
        io,
      );
      if (!allowedTargets.has(comparableRaw)) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      await verifyDirectoryLinkDestination(entryPath, entryStat, cacheDirKeys, io);
      return raw;
    },
  };
}
