import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { CINDY_BUILT_IN_SKILL_NAMES } from '../../shared/cindyBuiltInSkills';
import { validActiveBundle } from './built-in-skill-activation.js';

import {
  ensureDirectoryLink,
  isDirectory,
  isSameOrInside,
  normalizeForCompare,
  realPathOrNull,
  removeManagedLink,
  type ManagedLinkStatus,
} from './managed-dir-links.js';

export const CODEX_LEGACY_CODEX_SKILLS_LINK_NAME = 'xdt-codex';
export const CODEX_SHARED_AGENTS_SKILLS_LINK_NAME = 'xdt-agents';

type SourceName = 'codex' | 'agents' | `cindy-${string}`;
type LinkStatus = ManagedLinkStatus;

export interface CodexGlobalSkillSourceResult {
  name: SourceName;
  source: string;
  link: string;
  status: LinkStatus;
  reason?: string;
}

export interface CodexGlobalSkillsPrepareResult {
  codexHome: string;
  skillsDir: string;
  changed: boolean;
  sources: CodexGlobalSkillSourceResult[];
  warnings: string[];
}

interface PrepareOptions {
  homeDir?: string;
  sourceCodexHome?: string;
  managedRoots?: readonly string[];
  appDataDir?: string;
  managedSkills?: readonly { path?: string; claudeCommandName: string }[];
}

export function codexManagedSkillLinkName(command: string): `cindy-${string}` {
  return `cindy-${encodeURIComponent(command)}`;
}

const SIBLING_CINDY_PROFILE_NAME_RE =
  process.platform === 'win32'
    ? /^cindy(?:global|dev)?(?:[-.][a-z0-9._-]+)?$/
    : /^Cindy(?:Global|Dev)?(?:[-.][A-Za-z0-9._-]+)?$/;

function hasManagedSkillLayout(segments: readonly string[]): boolean {
  return (
    segments.includes('shared-system-skills') ||
    segments.some(
      (segment, index) =>
        (segment === 'ghost-install-state' &&
          ['skill-snapshots', 'agent-skills'].includes(segments[index + 1] ?? '')) ||
        (segment === 'managed-agent-skills' && segments[index + 1] === 'cindy'),
    )
  );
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

function isSiblingProfileManagedSkillTarget(
  normalizedTarget: string,
  siblingAppDataRoots: readonly string[],
): boolean {
  for (const appDataRoot of siblingAppDataRoots) {
    const normalizedRoot = normalizeForCompare(appDataRoot);
    if (!isSameOrInside(normalizedTarget, normalizedRoot)) continue;
    const relative = path.relative(normalizedRoot, normalizedTarget);
    if (!relative) continue;
    const [profileName, ...innerSegments] = relative.split(path.sep);
    if (!profileName || !SIBLING_CINDY_PROFILE_NAME_RE.test(profileName)) continue;
    if (isProfileManagedSkillSegments(innerSegments)) return true;
  }
  return false;
}

function isManagedSkillTarget(
  target: string,
  roots: readonly string[],
  siblingAppDataRoots: readonly string[] = [],
): boolean {
  const normalized = normalizeForCompare(target);
  if (
    roots.some((root) => {
      const normalizedRoot = normalizeForCompare(root);
      if (!isSameOrInside(normalized, normalizedRoot)) return false;
      if (hasManagedSkillLayout(normalized.split(path.sep))) return true;
      const inner = path.relative(normalizedRoot, normalized).split(path.sep);
      return inner.length === 3 && inner[0] === '.versions' && validActiveBundle(inner[1]!)
        && (CINDY_BUILT_IN_SKILL_NAMES as readonly string[]).includes(inner[2]!);
    })
  ) {
    return true;
  }
  return isSiblingProfileManagedSkillTarget(normalized, siblingAppDataRoots);
}

async function cleanupLegacyAggregate(codexHome: string): Promise<void> {
  const legacyScanEntry = path.join(codexHome, 'skills', 'xdt-global');
  await removeManagedLink(legacyScanEntry);

  const legacyAggregateDir = path.join(codexHome, 'global_skills');
  let entries: string[];
  try {
    entries = await fsp.readdir(legacyAggregateDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }

  const removableNames = new Set(['codex', 'agents']);
  for (const entry of entries) {
    if (!removableNames.has(entry)) return;
    const entryPath = path.join(legacyAggregateDir, entry);
    try {
      const stat = await fsp.lstat(entryPath);
      if (!stat.isSymbolicLink()) return;
    } catch {
      return;
    }
  }

  for (const entry of entries) {
    await removeManagedLink(path.join(legacyAggregateDir, entry));
  }
  await fsp.rmdir(legacyAggregateDir).catch(() => undefined);
}

export function codexGlobalSkillsPaths(codexHome: string, homeDir = os.homedir(), sourceCodexHome = path.join(homeDir, '.codex')) {
  const skillsDir = path.join(codexHome, 'skills');
  return {
    codexHome,
    skillsDir,
    legacyCodexSkillsLink: path.join(skillsDir, CODEX_LEGACY_CODEX_SKILLS_LINK_NAME),
    sharedAgentsSkillsLink: path.join(skillsDir, CODEX_SHARED_AGENTS_SKILLS_LINK_NAME),
    legacyCodexSkillsDir: path.join(sourceCodexHome, 'skills'),
    sharedAgentsSkillsDir: path.join(homeDir, '.agents', 'skills'),
  };
}

const CODEX_SKILL_LINK_CONCURRENCY = 4;

type RealPathCache = Map<string, Promise<string | null>>;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function cachedRealPathOrNull(value: string, cache: RealPathCache): Promise<string | null> {
  const key = normalizeForCompare(value);
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = realPathOrNull(value).then((resolved) => {
    if (resolved === null && cache.get(key) === pending) cache.delete(key);
    return resolved;
  });
  cache.set(key, pending);
  return pending;
}

export async function prepareCodexGlobalSkillsLinks(
  codexHome: string,
  opts: PrepareOptions = {},
): Promise<CodexGlobalSkillsPrepareResult> {
  const paths = codexGlobalSkillsPaths(codexHome, opts.homeDir, opts.sourceCodexHome);
  await fsp.mkdir(paths.codexHome, { recursive: true });
  await fsp.mkdir(paths.skillsDir, { recursive: true });

  const warnings: string[] = [];
  let changed = false;
  await cleanupLegacyAggregate(paths.codexHome);

  const realPathCache: RealPathCache = new Map();
  const appDataDir =
    opts.appDataDir && path.isAbsolute(opts.appDataDir) ? opts.appDataDir : undefined;
  const [skillsDirReal, existingEntries, resolvedAppDataDir] = await Promise.all([
    cachedRealPathOrNull(paths.skillsDir, realPathCache),
    fsp.readdir(paths.skillsDir),
    appDataDir ? cachedRealPathOrNull(appDataDir, realPathCache) : Promise.resolve(null),
  ]);
  const resolvedOwnedRoots = await mapWithConcurrency(
    opts.managedRoots ?? [],
    CODEX_SKILL_LINK_CONCURRENCY,
    (root) => cachedRealPathOrNull(root, realPathCache),
  );
  const sourceDefs: Array<{ name: SourceName; source: string; link: string }> = [
    { name: 'codex', source: paths.legacyCodexSkillsDir, link: paths.legacyCodexSkillsLink },
    { name: 'agents', source: paths.sharedAgentsSkillsDir, link: paths.sharedAgentsSkillsLink },
    ...(opts.managedSkills ?? []).flatMap((skill) =>
      skill.path
        ? [
            {
              name: codexManagedSkillLinkName(skill.claudeCommandName),
              source: path.dirname(skill.path),
              link: path.join(paths.skillsDir, codexManagedSkillLinkName(skill.claudeCommandName)),
            },
          ]
        : [],
    ),
  ];

  const desiredLinks = new Set(sourceDefs.map((source) => source.link));
  const ownedRoots = [...(opts.managedRoots ?? [])];
  for (const realRoot of resolvedOwnedRoots) {
    if (realRoot) ownedRoots.push(realRoot);
  }
  const siblingAppDataRoots = appDataDir
    ? [...new Set([appDataDir, ...(resolvedAppDataDir ? [resolvedAppDataDir] : [])])]
    : [];
  const cindyEntries = existingEntries.filter((entry) => entry.startsWith('cindy-'));
  const entryChecks = await mapWithConcurrency(
    cindyEntries,
    CODEX_SKILL_LINK_CONCURRENCY,
    async (entry) => {
      const link = path.join(paths.skillsDir, entry);
      if (!(await fsp.lstat(link)).isSymbolicLink()) return { kind: 'ignore' as const, link };
      const rawTarget = await fsp.readlink(link);
      const target = path.resolve(paths.skillsDir, rawTarget);
      let managed = isManagedSkillTarget(target, ownedRoots, siblingAppDataRoots);
      if (!managed) {
        const resolvedTarget = await cachedRealPathOrNull(link, realPathCache);
        managed =
          resolvedTarget !== null &&
          isManagedSkillTarget(resolvedTarget, ownedRoots, siblingAppDataRoots);
      }
      if (!managed) return { kind: 'foreign' as const, link };
      if (!desiredLinks.has(link)) return { kind: 'obsolete' as const, link, rawTarget };
      return { kind: 'keep' as const, link };
    },
  );
  const foreignLinks = new Set<string>();
  for (const check of entryChecks) {
    if (check.kind === 'foreign') {
      foreignLinks.add(check.link);
    } else if (check.kind === 'obsolete' && (await fsp.readlink(check.link)) === check.rawTarget) {
      if (await removeManagedLink(check.link)) {
        changed = true;
        realPathCache.clear();
      }
    }
  }

  type SourcePrecheck =
    | { kind: 'resolved'; result: CodexGlobalSkillSourceResult; warning?: string }
    | { kind: 'missing'; sourceDef: (typeof sourceDefs)[number] }
    | { kind: 'needs-link'; sourceDef: (typeof sourceDefs)[number] };

  const prechecks = await mapWithConcurrency(
    sourceDefs,
    CODEX_SKILL_LINK_CONCURRENCY,
    async (sourceDef): Promise<SourcePrecheck> => {
      if (foreignLinks.has(sourceDef.link)) {
        return {
          kind: 'resolved',
          result: { ...sourceDef, status: 'conflict', reason: 'foreign skill link is preserved' },
          warning: `cannot link Codex ${sourceDef.name} skills: foreign skill link is preserved`,
        };
      }
      if (!(await isDirectory(sourceDef.source))) {
        return { kind: 'missing', sourceDef };
      }
      const [sourceReal, existingReal] = await Promise.all([
        cachedRealPathOrNull(sourceDef.source, realPathCache),
        cachedRealPathOrNull(sourceDef.link, realPathCache),
      ]);
      if (sourceReal && skillsDirReal && isSameOrInside(sourceReal, skillsDirReal)) {
        return {
          kind: 'resolved',
          result: { ...sourceDef, status: 'skipped', reason: 'source would create a scan cycle' },
        };
      }
      if (existingReal && sourceReal && existingReal === sourceReal) {
        return {
          kind: 'resolved',
          result: { ...sourceDef, status: 'kept' },
        };
      }
      return { kind: 'needs-link', sourceDef };
    },
  );

  const sources: CodexGlobalSkillSourceResult[] = [];
  for (const check of prechecks) {
    if (check.kind === 'resolved') {
      sources.push(check.result);
      if (check.warning) warnings.push(check.warning);
      continue;
    }
    const { sourceDef } = check;
    if (check.kind === 'missing') {
      changed = (await removeManagedLink(sourceDef.link)) || changed;
      sources.push({ ...sourceDef, status: 'missing', reason: 'source directory does not exist' });
      continue;
    }
    const result = await ensureDirectoryLink(sourceDef.link, sourceDef.source);
    changed = changed || result.changed;
    const reason = sourceDef.name.startsWith('cindy-') && result.symlinkErrorCode === 'EISDIR'
      ? 'EISDIR creating a link in CODEX_HOME/skills. Back up the Codex history home and restore it on a drive that supports directory links (NTFS on Windows), then retry.'
      : result.reason;
    sources.push({ ...sourceDef, status: result.status, reason });
    if (result.status === 'conflict' || result.status === 'error') {
      warnings.push(
        `cannot link Codex ${sourceDef.name} skills from ${sourceDef.source}: ${result.reason ?? result.status}`,
      );
    }
  }

  const failedManagedSource = sources.find(
    (source) => source.name.startsWith('cindy-') && !['linked', 'kept'].includes(source.status),
  );
  if (failedManagedSource) {
    throw new Error(
      `Cannot prepare Codex managed Skill ${failedManagedSource.name}: ${failedManagedSource.reason ?? failedManagedSource.status}`,
    );
  }

  return {
    codexHome: paths.codexHome,
    skillsDir: paths.skillsDir,
    changed,
    sources,
    warnings,
  };
}
