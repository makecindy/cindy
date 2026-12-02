import os from 'node:os';
import path from 'node:path';
import fs, { promises as fsp } from 'node:fs';
import { shouldPruneSkillScanDirectory } from '@cindy/maker-core/skill-scan-limits';

type LinkStatus = 'linked' | 'kept' | 'conflict' | 'skipped' | 'error';

type SkillRootName = 'shared' | 'claude' | 'codex';

interface SkillEntry {
  name: string;
  root: SkillRootName;
  path: string;
  realPath: string;
  isSymlink: boolean;
  identity: string;
}

interface LinkAction {
  name: string;
  source: string;
  target: string;
  status: LinkStatus;
  reason?: string;
}

export interface SharedGlobalSkillLinksResult {
  homeDir: string;
  sharedSkillsDir: string;
  claudeSkillsDir: string;
  codexSkillsDir: string;
  changed: boolean;
  actions: LinkAction[];
  warnings: string[];
  /**
   * Subset of `warnings` that describe stable user-owned state rather than a failed
   * attempt: the cross-agent sync opt-out and user paths we deliberately never
   * overwrite. Retrying cannot clear them, so callers may cache past them and report
   * them once instead of on every run.
   */
  persistentWarnings: string[];
  /** True when a transient scan failure or held lease prevented full verification. */
  incomplete?: boolean;
}

export const SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE =
  'cross-agent global skill sync is disabled; set crossAgentSyncEnabled to opt in';

interface PrepareOptions {
  homeDir?: string;
  /** Optional owner-bound caller guard for Ghost-managed fanout. */
  assertOwnerStable?: () => void;
  /**
   * 跨 Agent 链接的显式 opt-in 判定（#2930）。缺省时读
   * shared-global-skills-settings（默认关）；注入用于单测确定性控制。
   */
  isCrossAgentSyncEnabled?: () => boolean;
}

export interface SharedProjectSkillLinksResult {
  workingDir: string;
  sharedSkillsDir: string;
  claudeSkillsDir: string;
  changed: boolean;
  actions: LinkAction[];
  warnings: string[];
  /** Full diagnostics remain in warnings; log only new conflicts and every I/O failure. */
  warningsToReport: string[];
  persistentWarnings: string[];
}

interface PrepareProjectOptions {
  workingDir: string;
}

const SKILL_SCAN_CONCURRENCY = 4;
const PROJECT_LINKS_CACHE_TTL_MS = 60_000;
const PROJECT_LINKS_CACHE_MAX_ENTRIES = 64;
const PROJECT_LINKS_MAX_WATCHED_SUBDIRS = 256;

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

// Keep read-only path helpers importable outside Electron. Actual mutations
// resolve the Main-owned lease only when they execute.
async function withLinkMutation<T>(names: string[], operation: () => Promise<T>): Promise<T | undefined> {
  const { withSkillMutation } = await import('../skillhub/sharedMutationLease');
  return withSkillMutation(names, operation);
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function sourceIdentity(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return JSON.stringify([
      normalizeForCompare(fs.realpathSync.native(file)),
      stat.dev.toString(),
      stat.ino.toString(),
      stat.birthtimeNs.toString(),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function linkIdentity(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true });
  return JSON.stringify([
    stat.dev.toString(),
    stat.ino.toString(),
    stat.birthtimeNs.toString(),
    fs.readlinkSync(file),
  ]);
}

async function linkIdentityAsync(file: string): Promise<string> {
  const [stat, target] = await Promise.all([
    fsp.lstat(file, { bigint: true }),
    fsp.readlink(file),
  ]);
  return JSON.stringify([
    stat.dev.toString(),
    stat.ino.toString(),
    stat.birthtimeNs.toString(),
    target,
  ]);
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function realPathOrNull(value: string, cache?: RealPathCache): Promise<string | null> {
  if (!cache) {
    try {
      return normalizeForCompare(await fsp.realpath(value));
    } catch {
      return null;
    }
  }
  const key = normalizeForCompare(value);
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = fsp.realpath(value).then(
    (resolved) => normalizeForCompare(resolved),
    () => {
      // Never retain negative lookups across potential link creations in the same run.
      if (cache.get(key) === pending) cache.delete(key);
      return null;
    },
  );
  cache.set(key, pending);
  return pending;
}

async function pathExists(value: string): Promise<boolean> {
  try {
    await fsp.access(value);
    return true;
  } catch {
    return false;
  }
}

async function isSymlinkDirectoryStatus(
  target: string,
): Promise<{ isSymlink: boolean; scanError: boolean }> {
  try {
    return { isSymlink: (await fsp.lstat(target)).isSymbolicLink(), scanError: false };
  } catch (error) {
    return { isSymlink: false, scanError: !isMissingPathError(error) };
  }
}

async function hasSkillFile(
  dirPath: string,
): Promise<{ present: boolean; scanError: boolean }> {
  const candidates = ['SKILL.md', 'skill.md'];
  let scanError = false;
  for (const name of candidates) {
    try {
      if ((await fsp.stat(path.join(dirPath, name))).isFile()) {
        return { present: true, scanError: false };
      }
    } catch (error) {
      if (!isMissingPathError(error)) scanError = true;
    }
  }
  return { present: false, scanError };
}

async function readSkillEntry(
  root: SkillRootName,
  skillPath: string,
  isSymlink: boolean,
  realPathCache?: RealPathCache,
): Promise<SkillEntry | null> {
  let stat: fs.BigIntStats;
  let realPath: string | null;
  try {
    [stat, realPath] = await Promise.all([
      fsp.stat(skillPath, { bigint: true }),
      realPathOrNull(skillPath, realPathCache),
    ]);
  } catch {
    return null;
  }
  if (!realPath) return null;
  const identity = JSON.stringify([
    realPath,
    stat.dev.toString(),
    stat.ino.toString(),
    stat.birthtimeNs.toString(),
  ]);
  return {
    name: path.basename(skillPath),
    root,
    path: skillPath,
    realPath,
    isSymlink,
    identity,
  };
}

export function sharedGlobalSkillsPaths(homeDir = os.homedir()) {
  return {
    homeDir,
    sharedSkillsDir: path.join(homeDir, '.agents', 'skills'),
    claudeSkillsDir: path.join(homeDir, '.claude', 'skills'),
    codexSkillsDir: path.join(homeDir, '.codex', 'skills'),
  };
}

/** Project skills keep their single source of truth under either supported discovery root. */
export function sharedProjectSkillsPaths(workingDir: string) {
  const resolvedWorkingDir = path.resolve(workingDir);
  return {
    workingDir: resolvedWorkingDir,
    sharedSkillsDir: path.join(resolvedWorkingDir, '.agents', 'skills'),
    claudeSkillsDir: path.join(resolvedWorkingDir, '.claude', 'skills'),
  };
}

/** Returns the project root for a Skill below a `.agents`/`.claude` discovery root. */
export function projectWorkingDirFromSkillPath(skillPath: string): string | null {
  const normalized = path.resolve(skillPath).replace(/\\/g, '/');
  const match = /(?:^|\/)\.(?:agents|claude)\/skills(?=\/|$)/i.exec(normalized);
  if (!match) return null;
  const skillsRoot = path.resolve(normalized.slice(0, (match.index ?? 0) + match[0].length));
  return path.dirname(path.dirname(skillsRoot));
}

async function listSkillEntries(
  root: SkillRootName,
  rootPath: string,
  realPathCache?: RealPathCache,
  watchedSubdirs?: string[],
): Promise<{ entries: SkillEntry[]; scanError: boolean }> {
  let rootStat: fs.Stats;
  try {
    rootStat = await fsp.stat(rootPath);
  } catch (error) {
    return { entries: [], scanError: !isMissingPathError(error) };
  }
  if (!rootStat.isDirectory()) return { entries: [], scanError: false };

  const skills: SkillEntry[] = [];
  const seenNames = new Set<string>();
  let scanError = false;

  let entries;
  try {
    entries = await fsp.readdir(rootPath, { withFileTypes: true });
  } catch (error) {
    return { entries: skills, scanError: !isMissingPathError(error) };
  }

  const candidateTopEntries = entries
    .filter((ent) => !ent.name.startsWith('.') && !/\.bak\.\d+$/.test(ent.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Direct Skills win over nested Skills with the same leaf name, matching the
  // `/` panel's priority; collect them before walking namespaces.
  type TopOutcome =
    | { kind: 'skill'; entry: SkillEntry; scanError: boolean }
    | { kind: 'namespace'; path: string; scanError: boolean }
    | { kind: 'watch-only'; path: string; scanError: boolean }
    | { kind: 'ignore'; scanError: boolean };

  const topOutcomes = await mapWithConcurrency(
    candidateTopEntries,
    SKILL_SCAN_CONCURRENCY,
    async (ent): Promise<TopOutcome> => {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) return { kind: 'ignore', scanError: false };
      const skillPath = path.join(rootPath, ent.name);
      // Dirent can report a Windows junction as a directory; lstat keeps the
      // no-recursive-symlink guarantee consistent across platforms.
      const [symlinkStatus, skillCheck] = await Promise.all([
        ent.isSymbolicLink()
          ? Promise.resolve({ isSymlink: true, scanError: false })
          : isSymlinkDirectoryStatus(skillPath),
        hasSkillFile(skillPath),
      ]);
      const itemError = symlinkStatus.scanError || skillCheck.scanError;
      if (skillCheck.present) {
        const entry = await readSkillEntry(root, skillPath, symlinkStatus.isSymlink, realPathCache);
        return entry
          ? { kind: 'skill', entry, scanError: itemError }
          : { kind: 'ignore', scanError: true };
      }
      // Direct symlinked Skills remain supported; a symlinked namespace is not walked,
      // but still watched so adding SKILL.md inside its target invalidates the cache.
      if (symlinkStatus.isSymlink) {
        return { kind: 'watch-only', path: skillPath, scanError: itemError };
      }
      if (!ent.isDirectory() || shouldPruneSkillScanDirectory(ent.name)) {
        return { kind: 'ignore', scanError: itemError };
      }
      return { kind: 'namespace', path: skillPath, scanError: itemError };
    },
  );

  const namespaces: string[] = [];
  for (const outcome of topOutcomes) {
    if (outcome.scanError) scanError = true;
    if (outcome.kind === 'skill') {
      skills.push(outcome.entry);
      seenNames.add(outcome.entry.name);
      watchedSubdirs?.push(outcome.entry.path);
    } else if (outcome.kind === 'namespace') {
      namespaces.push(outcome.path);
      watchedSubdirs?.push(outcome.path);
    } else if (outcome.kind === 'watch-only') {
      watchedSubdirs?.push(outcome.path);
    }
  }

  // At most one namespace/author level: <root>/<namespace>/<skill>.
  const namespaceListings = await mapWithConcurrency(
    namespaces,
    SKILL_SCAN_CONCURRENCY,
    async (namespacePath) => {
      let namespaceEntries;
      try {
        namespaceEntries = await fsp.readdir(namespacePath, { withFileTypes: true });
      } catch (error) {
        return {
          items: [] as Array<{ nestedPath: string; name: string; isDir: boolean; isSym: boolean }>,
          scanError: !isMissingPathError(error),
        };
      }
      return {
        items: namespaceEntries
          .filter((nested) =>
            !nested.name.startsWith('.')
            && !/\.bak\.\d+$/.test(nested.name)
            && (nested.isDirectory() || nested.isSymbolicLink()),
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((nested) => ({
            nestedPath: path.join(namespacePath, nested.name),
            name: nested.name,
            isDir: nested.isDirectory(),
            isSym: nested.isSymbolicLink(),
          })),
        scanError: false,
      };
    },
  );

  const nestedCandidates: Array<{ nestedPath: string; name: string; isDir: boolean; isSym: boolean }> = [];
  for (const listing of namespaceListings) {
    if (listing.scanError) scanError = true;
    for (const item of listing.items) {
      // Watch every candidate nested directory (including empty dirs awaiting SKILL.md)
      // so creating or removing SKILL.md inside <root>/<namespace>/<skill>/ invalidates cache.
      watchedSubdirs?.push(item.nestedPath);
      if (seenNames.has(item.name)) continue;
      nestedCandidates.push(item);
    }
  }

  const nestedOutcomes = await mapWithConcurrency(
    nestedCandidates,
    SKILL_SCAN_CONCURRENCY,
    async (item): Promise<{ entry: SkillEntry | null; scanError: boolean }> => {
      const skillCheck = await hasSkillFile(item.nestedPath);
      if (!skillCheck.present) return { entry: null, scanError: skillCheck.scanError };
      const symlinkStatus = item.isSym
        ? { isSymlink: true, scanError: false }
        : item.isDir
          ? await isSymlinkDirectoryStatus(item.nestedPath)
          : { isSymlink: false, scanError: false };
      const entry = await readSkillEntry(root, item.nestedPath, symlinkStatus.isSymlink, realPathCache);
      return { entry, scanError: skillCheck.scanError || symlinkStatus.scanError || entry === null };
    },
  );

  for (const outcome of nestedOutcomes) {
    if (outcome.scanError) scanError = true;
    if (!outcome.entry || seenNames.has(outcome.entry.name)) continue;
    seenNames.add(outcome.entry.name);
    skills.push(outcome.entry);
  }
  return { entries: skills, scanError };
}

function pointsInto(entry: SkillEntry, roots: string[]): boolean {
  return roots.some((root) => isSameOrInside(entry.realPath, normalizeForCompare(root)));
}

function matchesManagedSkillTargetShape(
  targetPath: string,
  skillName: string,
  discoveryRoots: string[],
): boolean {
  const equalsName = (actual: string, expected: string) =>
    process.platform === 'win32'
      ? actual.toLowerCase() === expected.toLowerCase()
      : actual === expected;
  const segments = path.resolve(targetPath).split(/[\\/]+/).filter(Boolean);
  const leaf = segments[segments.length - 1];
  if (!leaf || !equalsName(leaf, skillName)) return false;
  for (let index = 0; index + 2 < segments.length; index += 1) {
    const isDiscoveryRoot = discoveryRoots.some((root) => equalsName(segments[index], root));
    if (!isDiscoveryRoot || !equalsName(segments[index + 1], 'skills')) continue;
    // Only the shapes this module projects: flat `<skills>/<leaf>` and one
    // namespace level `<skills>/<namespace>/<leaf>`. Deeper paths are not ours.
    const levelsBelowSkills = segments.length - (index + 2);
    if (levelsBelowSkills === 1 || levelsBelowSkills === 2) return true;
  }
  return false;
}

async function cleanupBrokenManagedLinks(
  rootPath: string,
  managedRoots: string[],
  staleManagedDiscoveryRoots: string[] = [],
  assertMutationAllowed?: () => void,
  realPathCache?: RealPathCache,
): Promise<{ changed: boolean; leaseSkipped: boolean; scanError: boolean }> {
  let entries;
  try {
    entries = await fsp.readdir(rootPath, { withFileTypes: true });
  } catch (error) {
    return { changed: false, leaseSkipped: false, scanError: !isMissingPathError(error) };
  }

  const symlinkEntries = entries.filter((ent) => ent.isSymbolicLink());
  if (symlinkEntries.length === 0) return { changed: false, leaseSkipped: false, scanError: false };

  type InspectedBrokenLink =
    | { kind: 'candidate'; name: string; linkPath: string; identity: string; targetPath: string }
    | { kind: 'scan-error' }
    | null;

  const inspected = await mapWithConcurrency(
    symlinkEntries,
    SKILL_SCAN_CONCURRENCY,
    async (ent): Promise<InspectedBrokenLink> => {
      const linkPath = path.join(rootPath, ent.name);
      // Fast path: healthy symlinks (the common case) resolve cleanly and need no readlink/lstat.
      if (await realPathOrNull(linkPath, realPathCache)) return null;

      let identity: string;
      let rawTarget: string;
      try {
        [identity, rawTarget] = await Promise.all([
          linkIdentityAsync(linkPath),
          fsp.readlink(linkPath),
        ]);
      } catch (error) {
        return isMissingPathError(error) ? null : { kind: 'scan-error' };
      }

      const targetPath = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(rootPath, rawTarget);
      const targetCompare = normalizeForCompare(targetPath);
      const pointsIntoCurrentRoots = managedRoots.some((root) => isSameOrInside(targetCompare, root));
      const matchesMovedProjectLink = matchesManagedSkillTargetShape(
        targetPath,
        ent.name,
        staleManagedDiscoveryRoots,
      );
      if (!pointsIntoCurrentRoots && !matchesMovedProjectLink) return null;
      return { kind: 'candidate', name: ent.name, linkPath, identity, targetPath };
    },
  );

  let changed = false;
  let leaseSkipped = false;
  let scanError = false;
  for (const candidate of inspected) {
    if (!candidate) continue;
    if (candidate.kind === 'scan-error') {
      scanError = true;
      continue;
    }
    try {
      const removed = await withLinkMutation([candidate.name, path.basename(candidate.targetPath)], async () => {
        if (linkIdentity(candidate.linkPath) !== candidate.identity || sourceIdentity(candidate.linkPath) !== null) return false;
        assertMutationAllowed?.();
        fs.unlinkSync(candidate.linkPath);
        return true;
      });
      if (removed === undefined) {
        leaseSkipped = true;
      } else if (removed === true) {
        changed = true;
        realPathCache?.clear();
      }
    } catch (error) {
      // Replaced entries and inaccessible paths are not proof of a broken link,
      // but non-missing I/O failures must prevent caching this run as clean.
      if (!isMissingPathError(error)) scanError = true;
    }
  }
  return { changed, leaseSkipped, scanError };
}

async function inspectDirectoryLink(
  source: SkillEntry,
  targetPath: string,
  realPathCache?: RealPathCache,
): Promise<{ status: LinkStatus; changed: boolean; reason?: string } | null> {
  const targetReal = await realPathOrNull(targetPath, realPathCache);
  if (targetReal && targetReal === source.realPath) {
    return { status: 'kept', changed: false };
  }

  try {
    const stat = await fsp.lstat(targetPath);
    return {
      status: 'conflict',
      changed: false,
      reason: stat.isSymbolicLink()
        ? 'path exists as a symlink/junction to a different target'
        : 'path exists and is not a managed symlink/junction',
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { status: 'error', changed: false, reason: (err as Error).message };
    }
  }
  return null;
}

async function ensureDirectoryLink(
  source: SkillEntry,
  targetPath: string,
  useRelativeTarget = false,
  assertMutationAllowed?: () => void,
): Promise<{ status: LinkStatus; changed: boolean; reason?: string }> {
  const existing = await inspectDirectoryLink(source, targetPath);
  if (existing) return existing;

  assertMutationAllowed?.();
  try {
    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  } catch (err) {
    return { status: 'error', changed: false, reason: (err as Error).message };
  }

  assertMutationAllowed?.();
  try {
    const linkTarget = useRelativeTarget && process.platform !== 'win32'
      ? path.relative(path.dirname(targetPath), source.path)
      : source.path;
    await fsp.symlink(linkTarget, targetPath, process.platform === 'win32' ? 'junction' : 'dir');
    return { status: 'linked', changed: true };
  } catch (err) {
    return { status: 'error', changed: false, reason: (err as Error).message };
  }
}

async function linkEntriesIntoRoot(
  entries: SkillEntry[],
  targetRoot: string,
  useRelativeTarget = false,
  assertMutationAllowed?: () => void,
  realPathCache?: RealPathCache,
): Promise<{ actions: LinkAction[]; changed: boolean; warnings: string[]; persistentWarnings: string[] }> {
  const actions: LinkAction[] = [];
  const warnings: string[] = [];
  const persistentWarnings: string[] = [];
  let changed = false;
  const targetRootCompare = (await realPathOrNull(targetRoot, realPathCache)) ?? normalizeForCompare(targetRoot);

  // Reading existing links/conflicts needs no write authority or on-disk lease;
  // pre-inspect in bounded parallel and serialize only actual link mutations.
  const preInspected = await mapWithConcurrency(
    entries,
    SKILL_SCAN_CONCURRENCY,
    async (entry) => {
      const targetPath = path.join(targetRoot, entry.name);
      if (isSameOrInside(entry.realPath, targetRootCompare)) {
        return {
          entry,
          targetPath,
          alreadyInside: true as const,
          existing: null,
        };
      }
      return {
        entry,
        targetPath,
        alreadyInside: false as const,
        existing: await inspectDirectoryLink(entry, targetPath, realPathCache),
      };
    },
  );

  for (const item of preInspected) {
    const { entry, targetPath } = item;
    if (item.alreadyInside) {
      actions.push({
        name: entry.name,
        source: entry.path,
        target: targetPath,
        status: 'skipped',
        reason: 'source is already inside target root',
      });
      continue;
    }

    // Missing targets are inspected again inside the lease before any mutation.
    const result = item.existing ?? await withLinkMutation([entry.name, path.basename(entry.realPath)], async () => {
      if (sourceIdentity(entry.path) !== entry.identity) return { status: 'skipped' as const, changed: false };
      return ensureDirectoryLink(entry, targetPath, useRelativeTarget, () => {
        assertMutationAllowed?.();
        if (sourceIdentity(entry.path) !== entry.identity) throw new Error('Skill source changed during link projection');
      });
    }) ?? { status: 'skipped' as const, changed: false };
    if (result.changed) {
      changed = true;
      realPathCache?.clear();
    }
    const action: LinkAction = {
      name: entry.name,
      source: entry.path,
      target: targetPath,
      status: result.status,
      ...(result.reason ? { reason: result.reason } : {}),
    };
    actions.push(action);
    if (result.status === 'conflict' || result.status === 'error') {
      const warning = `cannot link skill ${entry.name} from ${entry.path} to ${targetPath}: ${result.reason ?? result.status}`;
      warnings.push(warning);
      // A conflict is a user-owned path we never overwrite; only I/O errors are retryable.
      if (result.status === 'conflict') persistentWarnings.push(warning);
    }
  }

  return { actions, changed, warnings, persistentWarnings };
}

/**
 * #9282：是否允许主动创建/写入 `~/.claude` 下的 Skill 投影。
 *
 * 显式 opt-in（`crossAgentSyncEnabled`，#2930）、本地已存在 `~/.claude`，或本进程
 * 已在拉起 Claude（`markClaudeSessionObserved`，首次会话不等 CLI 自己建目录）时才
 * 创建目录与链接；三者皆无时不创建（多引擎隔离的最小权限）。这里只决定「要不要
 * 主动建」——存量目录与链接一律不删。
 */
let claudeSessionObserved = false;

/** Cindy 即将/已经拉起 Claude Code CLI：视为用户在用 Claude，打开投影门。 */
export function markClaudeSessionObserved(): void {
  claudeSessionObserved = true;
}

/** 仅测试用：回到「未观察到 Claude 会话」的初始门状态。 */
export function resetClaudeSessionObservedForTest(): void {
  claudeSessionObserved = false;
}

export async function shouldProjectToClaudeSkills(
  opts: { homeDir?: string; isCrossAgentSyncEnabled?: () => boolean } = {},
): Promise<boolean> {
  if (claudeSessionObserved) return true;
  const homeDir = opts.homeDir ?? os.homedir();
  if (await pathExists(path.join(homeDir, '.claude'))) return true;
  if (opts.isCrossAgentSyncEnabled) return opts.isCrossAgentSyncEnabled();
  // 延迟 import：本模块是纯 Node（无 electron 静态依赖），settings store 引
  // electron 的 app.getPath，静态引入会拖坏单测环境。
  const { readSharedGlobalSkillsSettings } = await import('./shared-global-skills-settings.js');
  return readSharedGlobalSkillsSettings().crossAgentSyncEnabled;
}

/**
 * Makes global skills usable from Claude Code, Codex, and Pi without moving user data.
 *
 * Rules:
 * - ~/.agents/skills is the shared index that Cindy Codex and Pi scan.
 * - Existing ~/.claude/skills and ~/.codex/skills entries are linked into ~/.agents/skills.
 * - ~/.agents/skills and ~/.codex/skills entries are linked into ~/.claude/skills
 *   only when Claude projection is allowed (#9282: opt-in or ~/.claude already exists).
 * - Existing non-symlink paths are never overwritten.
 */
export async function prepareSharedGlobalSkillLinks(
  opts: PrepareOptions = {},
): Promise<SharedGlobalSkillLinksResult> {
  opts.assertOwnerStable?.();
  const paths = sharedGlobalSkillsPaths(opts.homeDir);
  // #2930：跨 Agent 的「拉入」默认关闭，必须显式 opt-in（Claude→shared、
  // Codex→Claude、Codex→shared）。Cindy 自有索引向 Claude 的投影（shared→Claude）
  // 曾为 Ghost skill 的 .claude 兼容链接无条件保留（#3031）；#9282 起与
  // shouldProjectToClaudeSkills 挂钩（Ghost 已收敛到私有投影，见 skillSlot.ts）。
  const crossAgentSyncEnabled = opts.isCrossAgentSyncEnabled
    ? opts.isCrossAgentSyncEnabled()
    : // 延迟 import：本模块是纯 Node（无 electron 静态依赖），settings store 引
      // electron 的 app.getPath，静态引入会拖坏单测环境。
      (await import('./shared-global-skills-settings.js'))
        .readSharedGlobalSkillsSettings().crossAgentSyncEnabled;
  const claudeProjectionEnabled = crossAgentSyncEnabled
    || claudeSessionObserved
    || await pathExists(path.join(paths.homeDir, '.claude'));
  opts.assertOwnerStable?.();
  await fsp.mkdir(paths.sharedSkillsDir, { recursive: true });
  opts.assertOwnerStable?.();
  if (claudeProjectionEnabled) {
    await fsp.mkdir(paths.claudeSkillsDir, { recursive: true });
  }
  const realPathCache: RealPathCache = new Map();
  const [sharedReal, claudeReal, codexReal] = await Promise.all([
    realPathOrNull(paths.sharedSkillsDir, realPathCache),
    realPathOrNull(paths.claudeSkillsDir, realPathCache),
    realPathOrNull(paths.codexSkillsDir, realPathCache),
  ]);
  const sharedRootCompare = sharedReal ?? normalizeForCompare(paths.sharedSkillsDir);
  const claudeRootCompare = claudeReal ?? normalizeForCompare(paths.claudeSkillsDir);
  const codexRootCompare = codexReal ?? normalizeForCompare(paths.codexSkillsDir);

  const warnings: string[] = [];
  const persistentWarnings: string[] = [];
  const actions: LinkAction[] = [];
  let changed = false;
  const managedRoots = Array.from(new Set([
    sharedRootCompare,
    claudeRootCompare,
    codexRootCompare,
    normalizeForCompare(paths.sharedSkillsDir),
    normalizeForCompare(paths.claudeSkillsDir),
    normalizeForCompare(paths.codexSkillsDir),
  ]));

  const sharedCleanup = await cleanupBrokenManagedLinks(
    paths.sharedSkillsDir,
    managedRoots,
    [],
    opts.assertOwnerStable,
    realPathCache,
  );
  changed = sharedCleanup.changed || changed;
  let incomplete = sharedCleanup.leaseSkipped || sharedCleanup.scanError;
  if (claudeProjectionEnabled) {
    const claudeCleanup = await cleanupBrokenManagedLinks(
      paths.claudeSkillsDir,
      managedRoots,
      [],
      opts.assertOwnerStable,
      realPathCache,
    );
    changed = claudeCleanup.changed || changed;
    incomplete = incomplete || claudeCleanup.leaseSkipped || claudeCleanup.scanError;
  }

  // 其它 Agent 根里、且不是「指向受管根」投影的用户技能，才是跨 Agent 拉入的对象。
  const [rawClaudeListing, rawCodexListing] = await Promise.all([
    listSkillEntries('claude', paths.claudeSkillsDir, realPathCache),
    listSkillEntries('codex', paths.codexSkillsDir, realPathCache),
  ]);
  incomplete = incomplete || rawClaudeListing.scanError || rawCodexListing.scanError;
  const claudeEntries = rawClaudeListing.entries
    .filter((entry) => !(entry.isSymlink && pointsInto(entry, [sharedRootCompare, codexRootCompare])));
  const codexEntries = rawCodexListing.entries
    .filter((entry) => !(entry.isSymlink && pointsInto(entry, [sharedRootCompare, claudeRootCompare])));

  if (crossAgentSyncEnabled) {
    const claudeToShared = await linkEntriesIntoRoot(
      claudeEntries,
      paths.sharedSkillsDir,
      false,
      opts.assertOwnerStable,
      realPathCache,
    );
    actions.push(...claudeToShared.actions);
    warnings.push(...claudeToShared.warnings);
    persistentWarnings.push(...claudeToShared.persistentWarnings);
    changed = changed || claudeToShared.changed;

    const codexToClaude = await linkEntriesIntoRoot(
      codexEntries,
      paths.claudeSkillsDir,
      false,
      opts.assertOwnerStable,
      realPathCache,
    );
    actions.push(...codexToClaude.actions);
    warnings.push(...codexToClaude.warnings);
    persistentWarnings.push(...codexToClaude.persistentWarnings);
    changed = changed || codexToClaude.changed;

    const codexToShared = await linkEntriesIntoRoot(
      codexEntries,
      paths.sharedSkillsDir,
      false,
      opts.assertOwnerStable,
      realPathCache,
    );
    actions.push(...codexToShared.actions);
    warnings.push(...codexToShared.warnings);
    persistentWarnings.push(...codexToShared.persistentWarnings);
    changed = changed || codexToShared.changed;
  } else if (claudeEntries.length > 0 || codexEntries.length > 0) {
    // 未 opt-in 且存在可同步的用户技能时才提示；纯 Ghost 对账不打扰。
    warnings.push(SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE);
    persistentWarnings.push(SHARED_GLOBAL_SKILL_SYNC_DISABLED_NOTICE);
  }

  if (claudeProjectionEnabled) {
    const sharedListing = await listSkillEntries('shared', paths.sharedSkillsDir, realPathCache);
    incomplete = incomplete || sharedListing.scanError;
    const sharedToClaude = await linkEntriesIntoRoot(
      sharedListing.entries,
      paths.claudeSkillsDir,
      false,
      opts.assertOwnerStable,
      realPathCache,
    );
    actions.push(...sharedToClaude.actions);
    warnings.push(...sharedToClaude.warnings);
    persistentWarnings.push(...sharedToClaude.persistentWarnings);
    changed = changed || sharedToClaude.changed;
  }

  if (actions.some((action) => action.status === 'skipped' && action.reason !== 'source is already inside target root')) {
    incomplete = true;
  }

  opts.assertOwnerStable?.();
  return {
    ...paths,
    changed,
    actions,
    warnings,
    persistentWarnings,
    ...(incomplete ? { incomplete: true } : {}),
  };
}

/**
 * Cheap inputs of `prepareSharedGlobalSkillLinks` for completion caches: the opt-in
 * setting, whether Claude projection is currently allowed (setting / observed Claude
 * session / existing `~/.claude`), plus each global root's mtime (adding, removing or
 * renaming a top-level skill entry bumps it). A cached run must not hide a settings
 * toggle, a first Claude launch, or a new/removed skill.
 */
export async function sharedGlobalSkillLinksFingerprint(
  opts: Pick<PrepareOptions, 'homeDir' | 'isCrossAgentSyncEnabled'> = {},
): Promise<string> {
  const paths = sharedGlobalSkillsPaths(opts.homeDir);
  let crossAgentSyncEnabled: boolean | null;
  try {
    crossAgentSyncEnabled = opts.isCrossAgentSyncEnabled
      ? opts.isCrossAgentSyncEnabled()
      : (await import('./shared-global-skills-settings.js')).readSharedGlobalSkillsSettings().crossAgentSyncEnabled;
  } catch {
    crossAgentSyncEnabled = null;
  }
  const [claudeDirExists, stamps] = await Promise.all([
    claudeSessionObserved || crossAgentSyncEnabled === true
      ? Promise.resolve(true)
      : pathExists(path.join(paths.homeDir, '.claude')),
    Promise.all(
      [paths.sharedSkillsDir, paths.claudeSkillsDir, paths.codexSkillsDir].map(async (dir) => {
        try {
          const stat = await fsp.stat(dir, { bigint: true });
          return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
        } catch {
          return null;
        }
      }),
    ),
  ]);
  const claudeProjectionAllowed =
    claudeSessionObserved ||
    crossAgentSyncEnabled === true ||
    claudeDirExists;
  return JSON.stringify([crossAgentSyncEnabled, claudeProjectionAllowed, ...stamps]);
}

/**
 * Returns a bigint stat stamp, `'missing'` for ENOENT/ENOTDIR, or `null` on a transient
 * read failure (which callers must treat as uncacheable rather than empty).
 */
async function statStamp(dirPath: string): Promise<string | null> {
  try {
    // Follow symlinks so symlinked roots and external symlinked skill targets
    // reflect target edits, retargets, or deletions in the fingerprint.
    const stat = await fsp.stat(dirPath, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    return isMissingPathError(error) ? 'missing' : null;
  }
}

async function rootDirFingerprint(dirPath: string): Promise<string | null> {
  const stamp = await statStamp(dirPath);
  if (stamp === null) return null;
  if (stamp === 'missing') return 'missing';
  try {
    const names = (await fsp.readdir(dirPath)).sort();
    return `${stamp}|${names.join('\0')}`;
  } catch (error) {
    return isMissingPathError(error) ? 'missing' : null;
  }
}

async function computeProjectRootsFingerprint(
  paths: ReturnType<typeof sharedProjectSkillsPaths>,
): Promise<string | null> {
  const [sharedFp, claudeFp] = await Promise.all([
    rootDirFingerprint(paths.sharedSkillsDir),
    rootDirFingerprint(paths.claudeSkillsDir),
  ]);
  if (sharedFp === null || claudeFp === null) return null;
  return JSON.stringify([sharedFp, claudeFp]);
}

async function computeProjectSkillLinksFingerprint(
  paths: ReturnType<typeof sharedProjectSkillsPaths>,
  watchedSubdirs: readonly string[],
): Promise<string | null> {
  const [rootsFp, subStamps] = await Promise.all([
    computeProjectRootsFingerprint(paths),
    mapWithConcurrency(watchedSubdirs, SKILL_SCAN_CONCURRENCY, statStamp),
  ]);
  if (rootsFp === null || subStamps.some((stamp) => stamp === null)) return null;
  return JSON.stringify([rootsFp, subStamps]);
}

function isCacheableLinkResult(result: {
  changed: boolean;
  actions: readonly LinkAction[];
  warnings: readonly string[];
  persistentWarnings: readonly string[];
}): boolean {
  // Never cache a mutating run (avoids post-scan TOCTOU poisoning; the next settled read caches).
  if (result.changed) return false;
  if (result.warnings.length !== result.persistentWarnings.length) return false;
  return result.actions.every((action) => (
    action.status === 'kept'
    || action.status === 'conflict'
    || (action.status === 'skipped' && action.reason === 'source is already inside target root')
  ));
}

interface CachedProjectSkillLinksEntry {
  isHomeDir: boolean;
  watchedSubdirs: string[];
  fingerprint: string;
  until: number;
  actions: LinkAction[];
  warnings: string[];
  persistentWarnings: string[];
}

/**
 * Bounded completion cache for `prepareSharedProjectSkillLinks` validated on every hit
 * against root stat + entry names + watched skill/namespace subdirs (or global fingerprint
 * when workingDir === homedir). Never caches mutating runs, retryable errors, or lease-skipped runs.
 */
const projectSkillLinksCache = new Map<string, CachedProjectSkillLinksEntry>();

/**
 * Makes project skills visible to both engines without copying or rewriting them.
 *
 * Rules:
 * - Codex discovers `<workingDir>/.agents/skills` and Claude Code discovers
 *   `<workingDir>/.claude/skills`.
 * - A real skill directory on either side is exposed to the other side with a link.
 * - Existing non-managed paths are never overwritten; conflicts are reported as warnings.
 * - Empty projects are left untouched, so merely opening a project does not create folders.
 * - The home directory is not a project: it is the global scope, so it goes through the
 *   gated global projection instead (#9282 — a Codex/Pi user without Claude must not
 *   get a `~/.claude` directory from merely opening a task in their home directory).
 */
async function prepareProjectSkillLinks(
  opts: PrepareProjectOptions,
): Promise<{
  result: Omit<SharedProjectSkillLinksResult, 'warningsToReport'>;
  watchedSubdirs: string[];
  isHomeDir: boolean;
  leaseSkipped: boolean;
  scanError: boolean;
}> {
  const paths = sharedProjectSkillsPaths(opts.workingDir);
  if (normalizeForCompare(paths.workingDir) === normalizeForCompare(os.homedir())) {
    const global = await prepareSharedGlobalSkillLinks({ homeDir: paths.workingDir });
    return {
      result: {
        ...paths,
        changed: global.changed,
        actions: global.actions,
        warnings: global.warnings,
        persistentWarnings: global.persistentWarnings,
      },
      watchedSubdirs: [],
      isHomeDir: true,
      leaseSkipped: false,
      scanError: Boolean(global.incomplete),
    };
  }

  // Fast path: projects with neither `.agents/skills` nor `.claude/skills` need zero scanning.
  // Transient read errors (`null`) must not be treated as a cacheable empty project.
  const [sharedStamp, claudeStamp] = await Promise.all([
    statStamp(paths.sharedSkillsDir),
    statStamp(paths.claudeSkillsDir),
  ]);
  let scanError = sharedStamp === null || claudeStamp === null;
  const sharedPresent = sharedStamp !== null && sharedStamp !== 'missing';
  const claudePresent = claudeStamp !== null && claudeStamp !== 'missing';
  if (!sharedPresent && !claudePresent) {
    return {
      result: { ...paths, changed: false, actions: [], warnings: [], persistentWarnings: [] },
      watchedSubdirs: [],
      isHomeDir: false,
      leaseSkipped: false,
      scanError,
    };
  }

  const realPathCache: RealPathCache = new Map();
  const [sharedReal, claudeReal] = await Promise.all([
    sharedPresent ? realPathOrNull(paths.sharedSkillsDir, realPathCache) : Promise.resolve(null),
    claudePresent ? realPathOrNull(paths.claudeSkillsDir, realPathCache) : Promise.resolve(null),
  ]);
  const sharedRootCompare = sharedReal ?? normalizeForCompare(paths.sharedSkillsDir);
  const claudeRootCompare = claudeReal ?? normalizeForCompare(paths.claudeSkillsDir);

  const managedRoots = Array.from(new Set([
    sharedRootCompare,
    claudeRootCompare,
    normalizeForCompare(paths.sharedSkillsDir),
    normalizeForCompare(paths.claudeSkillsDir),
  ]));
  let changed = false;
  let leaseSkipped = false;
  // Windows junctions use absolute targets. After a checkout moves, repair only broken links
  // whose target still has the exact opposite discovery-root + skill-name shape we create.
  if (sharedPresent) {
    const sharedCleanup = await cleanupBrokenManagedLinks(
      paths.sharedSkillsDir,
      managedRoots,
      ['.claude'],
      undefined,
      realPathCache,
    );
    changed = sharedCleanup.changed || changed;
    leaseSkipped = sharedCleanup.leaseSkipped || leaseSkipped;
    scanError = sharedCleanup.scanError || scanError;
  }
  if (claudePresent) {
    const claudeCleanup = await cleanupBrokenManagedLinks(
      paths.claudeSkillsDir,
      managedRoots,
      ['.agents'],
      undefined,
      realPathCache,
    );
    changed = claudeCleanup.changed || changed;
    leaseSkipped = claudeCleanup.leaseSkipped || leaseSkipped;
    scanError = claudeCleanup.scanError || scanError;
  }

  const watchedSubdirs: string[] = [];
  const [rawClaudeListing, rawSharedListing] = await Promise.all([
    claudePresent
      ? listSkillEntries('claude', paths.claudeSkillsDir, realPathCache, watchedSubdirs)
      : Promise.resolve({ entries: [] as SkillEntry[], scanError: false }),
    sharedPresent
      ? listSkillEntries('shared', paths.sharedSkillsDir, realPathCache, watchedSubdirs)
      : Promise.resolve({ entries: [] as SkillEntry[], scanError: false }),
  ]);
  scanError = scanError || rawClaudeListing.scanError || rawSharedListing.scanError;
  const initialClaudeEntries = rawClaudeListing.entries
    .filter((entry) => !(entry.isSymlink && pointsInto(entry, [sharedRootCompare])));
  const initialSharedEntries = rawSharedListing.entries
    .filter((entry) => !(entry.isSymlink && pointsInto(entry, [claudeRootCompare])));
  if (initialClaudeEntries.length === 0 && initialSharedEntries.length === 0) {
    return {
      result: { ...paths, changed, actions: [], warnings: [], persistentWarnings: [] },
      watchedSubdirs,
      isHomeDir: false,
      leaseSkipped,
      scanError,
    };
  }

  const actions: LinkAction[] = [];
  const warnings: string[] = [];

  const claudeToShared = await linkEntriesIntoRoot(
    initialClaudeEntries,
    paths.sharedSkillsDir,
    true,
    undefined,
    realPathCache,
  );
  actions.push(...claudeToShared.actions);
  warnings.push(...claudeToShared.warnings);
  changed = claudeToShared.changed || changed;

  const sharedToClaude = await linkEntriesIntoRoot(
    initialSharedEntries,
    paths.claudeSkillsDir,
    true,
    undefined,
    realPathCache,
  );
  actions.push(...sharedToClaude.actions);
  warnings.push(...sharedToClaude.warnings);
  changed = sharedToClaude.changed || changed;

  return {
    result: {
      ...paths, changed, actions, warnings,
      persistentWarnings: [...claudeToShared.persistentWarnings, ...sharedToClaude.persistentWarnings],
    },
    watchedSubdirs,
    isHomeDir: false,
    leaseSkipped,
    scanError,
  };
}

// Diagnostic history only: never suppress mutation failures.
// Each fresh scan replaces the previous conflict set, so resolved/reappearing
// conflicts are reported again. Bound history across projects and large skill sets.
const projectConflictWarnings = new Map<string, Set<string>>();
export async function prepareSharedProjectSkillLinks(
  opts: PrepareProjectOptions,
): Promise<SharedProjectSkillLinksResult> {
  const paths = sharedProjectSkillsPaths(opts.workingDir);
  const key = normalizeForCompare(paths.workingDir);
  const isHomeNow = key === normalizeForCompare(os.homedir());
  const cached = projectSkillLinksCache.get(key);
  const now = Date.now();
  if (cached && now < cached.until) {
    if (isHomeNow === cached.isHomeDir) {
      const currentFp = isHomeNow
        ? await sharedGlobalSkillLinksFingerprint({ homeDir: paths.workingDir })
        : await computeProjectSkillLinksFingerprint(paths, cached.watchedSubdirs);
      if (currentFp !== null && currentFp === cached.fingerprint) {
        // Refresh LRU position.
        projectSkillLinksCache.delete(key);
        projectSkillLinksCache.set(key, cached);
        return {
          ...paths,
          changed: false,
          actions: cached.actions.map((action) => ({ ...action })),
          warnings: [...cached.warnings],
          persistentWarnings: [...cached.persistentWarnings],
          warningsToReport: [],
        };
      }
    }
    projectSkillLinksCache.delete(key);
  }

  const preFp = isHomeNow
    ? await sharedGlobalSkillLinksFingerprint({ homeDir: paths.workingDir })
    : await computeProjectRootsFingerprint(paths);

  const { result, watchedSubdirs, isHomeDir, leaseSkipped, scanError } = await prepareProjectSkillLinks(opts);
  const previous = projectConflictWarnings.get(key);
  const persistent = new Set(result.persistentWarnings);
  const warningsToReport = result.warnings.filter(warning => !persistent.has(warning) || !previous?.has(warning));
  projectConflictWarnings.delete(key);
  if (persistent.size) projectConflictWarnings.set(key, new Set([...persistent].slice(0, 256)));
  while (projectConflictWarnings.size > 128) projectConflictWarnings.delete(projectConflictWarnings.keys().next().value!);

  if (
    !leaseSkipped
    && !scanError
    && preFp !== null
    && isCacheableLinkResult(result)
    && watchedSubdirs.length <= PROJECT_LINKS_MAX_WATCHED_SUBDIRS
  ) {
    const uniqueSubdirs = [...new Set(watchedSubdirs)].sort();
    const postRootFp = isHomeDir
      ? await sharedGlobalSkillLinksFingerprint({ homeDir: paths.workingDir })
      : await computeProjectRootsFingerprint(paths);
    // Only cache when root state did not drift while scanning (prevents post-scan TOCTOU poisoning).
    if (postRootFp !== null && postRootFp === preFp) {
      const subStamps = isHomeDir
        ? []
        : await mapWithConcurrency(uniqueSubdirs, SKILL_SCAN_CONCURRENCY, statStamp);
      if (isHomeDir || subStamps.every((stamp) => stamp !== null)) {
        const fingerprint = isHomeDir
          ? postRootFp
          : JSON.stringify([postRootFp, subStamps]);
        projectSkillLinksCache.delete(key);
        projectSkillLinksCache.set(key, {
          isHomeDir,
          watchedSubdirs: uniqueSubdirs,
          fingerprint,
          until: Date.now() + PROJECT_LINKS_CACHE_TTL_MS,
          actions: result.actions,
          warnings: result.warnings,
          persistentWarnings: result.persistentWarnings,
        });
        while (projectSkillLinksCache.size > PROJECT_LINKS_CACHE_MAX_ENTRIES) {
          projectSkillLinksCache.delete(projectSkillLinksCache.keys().next().value!);
        }
      } else {
        projectSkillLinksCache.delete(key);
      }
    } else {
      projectSkillLinksCache.delete(key);
    }
  } else {
    projectSkillLinksCache.delete(key);
  }

  return { ...result, warningsToReport };
}
