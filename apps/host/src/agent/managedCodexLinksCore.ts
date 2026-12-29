import type { BigIntStats } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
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

export interface ManagedCodexLinksOptions {
  appDataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

const SIBLING_CINDY_PROFILE_NAME_RE =
  process.platform === 'win32'
    ? /^cindy(?:global|dev)?(?:[-.][a-z0-9._-]+)?$/
    : /^Cindy(?:Global|Dev)?(?:[-.][A-Za-z0-9._-]+)?$/;

function comparable(value: string): string {
  const plain = process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
  const resolved = resolve(plain);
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

async function canonicalEntryKey(value: string): Promise<string | undefined> {
  const parent = await realpath(dirname(value)).catch(() => undefined);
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

async function expandExactTargetKeys(candidates: readonly string[]): Promise<Set<string>> {
  const allowed = new Set<string>();
  for (const candidate of candidates) {
    if (!isSafeAbsolutePath(candidate)) continue;
    allowed.add(comparable(candidate));
    const canonical = await canonicalEntryKey(candidate);
    if (canonical !== undefined) allowed.add(canonical);
  }
  return allowed;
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

export async function readManagedCodexLinks(
  profile: string,
  options: ManagedCodexLinksOptions = {},
): Promise<ManagedCodexLinks> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const appDataDir = options.appDataDir ?? configuredAppDataDir();

  const [realProfile, realHomeDir, realAppDataDir] = await Promise.all([
    realpath(profile).catch(() => undefined),
    isSafeAbsolutePath(homeDir) ? realpath(homeDir).catch(() => undefined) : Promise.resolve(undefined),
    appDataDir && isSafeAbsolutePath(appDataDir) ? realpath(appDataDir).catch(() => undefined) : Promise.resolve(undefined),
  ]);

  const profileRoots = uniqueComparable([profile, realProfile]);
  const appDataRoots = uniqueComparable([
    appDataDir && isSafeAbsolutePath(appDataDir) ? appDataDir : undefined,
    realAppDataDir,
  ]);
  const sharedRootCandidates = [
    ...(appDataDir && isSafeAbsolutePath(appDataDir) ? [sharedBuiltInSkillsRoot(appDataDir)] : []),
    ...(realAppDataDir ? [sharedBuiltInSkillsRoot(realAppDataDir)] : []),
  ];
  const realSharedRoots = await Promise.all(
    sharedRootCandidates.map((root) => realpath(root).catch(() => undefined)),
  );
  const sharedRoots = uniqueComparable([...sharedRootCandidates, ...realSharedRoots]);

  const authLinkKeys = new Set(profileRoots.map((root) => comparable(join(root, 'codex-home', 'auth.json'))));
  const skillsDirKeys = uniqueComparable(profileRoots.map((root) => join(root, 'codex-home', 'skills')));
  const skillsDirKeySet = new Set(skillsDirKeys);

  const sourceCodexHomes: string[] = [];
  if (isSafeAbsolutePath(homeDir)) {
    sourceCodexHomes.push(join(homeDir, '.codex'));
    if (realHomeDir) sourceCodexHomes.push(join(realHomeDir, '.codex'));
  }
  if (env.CODEX_HOME && isSafeAbsolutePath(env.CODEX_HOME)) {
    const configuredHome = codexHomeDir(env, homeDir);
    sourceCodexHomes.push(configuredHome);
    const realConfiguredHome = await realpath(configuredHome).catch(() => undefined);
    if (realConfiguredHome) sourceCodexHomes.push(realConfiguredHome);
  }

  const agentsSkillCandidates: string[] = [];
  if (isSafeAbsolutePath(homeDir)) {
    agentsSkillCandidates.push(join(homeDir, '.agents', 'skills'));
    if (realHomeDir) agentsSkillCandidates.push(join(realHomeDir, '.agents', 'skills'));
  }

  const [allowedAuthTargets, allowedLegacyCodexSkillTargets, allowedAgentsSkillTargets] = await Promise.all([
    expandExactTargetKeys(sourceCodexHomes.map((dir) => join(dir, 'auth.json'))),
    expandExactTargetKeys(sourceCodexHomes.map((dir) => join(dir, 'skills'))),
    expandExactTargetKeys(agentsSkillCandidates),
  ]);

  return {
    async verify(entryPath, entryStat) {
      if (!entryStat.isSymbolicLink()) return null;
      const entryKey = comparable(entryPath);
      const isAuthLink = authLinkKeys.has(entryKey);
      const isSkillLink = skillsDirKeySet.has(comparable(dirname(entryPath)));
      if (!isAuthLink && !isSkillLink) return null;

      const raw = await readlink(entryPath).catch(() => {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      });
      if (!isSafeAbsolutePath(raw)) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const comparableRaw = comparable(raw);

      if (isAuthLink) {
        if (authLinkKeys.has(comparableRaw) || !allowedAuthTargets.has(comparableRaw)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const landed = await stat(entryPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        });
        if (landed !== null && !landed.isFile()) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const after = await lstat(entryPath, { bigint: true }).catch(() => {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        });
        if (!sameEntry(entryStat, after)) throw new AdmissionError('HANDOVER_UNVERIFIED');
        return raw;
      }

      const name = basename(entryPath);
      const isLegacyCodex = name === CODEX_LEGACY_CODEX_SKILLS_LINK_NAME;
      const isAgents = name === CODEX_SHARED_AGENTS_SKILLS_LINK_NAME;
      const isCindySkill = name.startsWith('cindy-') && name.length > 'cindy-'.length;
      if (!isLegacyCodex && !isAgents && !isCindySkill) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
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

      const destination = await realpath(entryPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      });
      if (destination !== null) {
        const comparableDestination = comparable(destination);
        if (skillsDirKeys.some((dir) => isSameOrInside(comparableDestination, dir))) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isCindySkill && !isAllowedCindySkillTarget(destination, profileRoots, sharedRoots, appDataRoots)) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        const landed = await lstat(destination, { bigint: true }).catch(() => {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        });
        if (!landed.isDirectory()) throw new AdmissionError('HANDOVER_UNVERIFIED');
      }

      const after = await lstat(entryPath, { bigint: true }).catch(() => {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      });
      if (!sameEntry(entryStat, after)) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return raw;
    },
  };
}
