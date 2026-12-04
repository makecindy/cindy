/**
 * 引擎无关的 customization 文件系统扫描器。
 *
 * 提供通用的目录扫描、SKILL.md 解析、frontmatter 提取能力。
 * 各 agent 通过提供自己的 SourceDef[] (路径 + engine 标签) 复用本模块。
 */

import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { observeFileRead, observePromptSource } from '../../work-observation.js';

import type {
  AgentCustomization,
  AgentCustomizationFile,
  ListCustomizationsResult,
} from '../../types/customizations.js';
import { shouldPruneSkillScanDirectory } from './skill-scan-limits.js';

const CUSTOMIZATION_SCAN_CONCURRENCY = 4;
const FRONTMATTER_CACHE_MAX_ENTRIES = 512;

type ParsedFrontmatter = {
  description?: string;
  frontmatter?: Record<string, unknown>;
  parseError?: string;
};

interface CachedFrontmatterEntry {
  stamp: string;
  parsed: ParsedFrontmatter;
}

/**
 * Bounded LRU cache of parsed SKILL.md / command frontmatter, validated on every
 * hit against the file's `(dev, ino, size, mtimeNs, ctimeNs)` stat stamp.
 */
const parsedFrontmatterCache = new Map<string, CachedFrontmatterEntry>();

function fileStatStamp(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function getCachedFrontmatter(mdPath: string, stamp: string): ParsedFrontmatter | null {
  const cached = parsedFrontmatterCache.get(mdPath);
  if (!cached || cached.stamp !== stamp) return null;
  parsedFrontmatterCache.delete(mdPath);
  parsedFrontmatterCache.set(mdPath, cached);
  return cached.parsed;
}

function setCachedFrontmatter(mdPath: string, stamp: string, parsed: ParsedFrontmatter): void {
  parsedFrontmatterCache.delete(mdPath);
  parsedFrontmatterCache.set(mdPath, { stamp, parsed });
  while (parsedFrontmatterCache.size > FRONTMATTER_CACHE_MAX_ENTRIES) {
    parsedFrontmatterCache.delete(parsedFrontmatterCache.keys().next().value!);
  }
}

type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

/** Shared permit semaphore so nested directory/file scans stay strictly within 4 I/O lanes. */
function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  const max = Math.max(1, limit);
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await fn();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}

function mapWithLimiter<T, R>(
  items: readonly T[],
  limit: ConcurrencyLimiter,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  return Promise.all(items.map((item, index) => limit(() => fn(item, index))));
}

export type CustomizationRealPathCache = Map<string, Promise<string | null>>;

export interface AsyncCustomizationScanOptions {
  /** Skip reading child file lists inside skill folders when caller only needs palette metadata. */
  includeFiles?: boolean;
  /** Optional per-run realpath dedup cache shared across callers in the same scan. */
  realPathCache?: CustomizationRealPathCache;
}

export interface SourceDef {
  engine: 'claude-code' | 'codex' | 'pi';
  kind: 'skill' | 'command' | 'agent';
  scope: string;
  dir: string;
  workingDir?: string;
  runtimeStatus?: AgentCustomization['runtimeStatus'];
  /** Optional physical root that the skill source, folder, and SKILL.md must stay inside. */
  skillContainWithin?: string;
}

export function parseFrontmatter(raw: string): {
  description?: string;
  frontmatter?: Record<string, unknown>;
  parseError?: string;
} {
  try {
    const parsed = matter(raw);
    if (parsed.data && typeof parsed.data === 'object') {
      const fm = parsed.data as Record<string, unknown>;
      const desc = fm.description;
      return {
        frontmatter: fm,
        ...(typeof desc === 'string' && desc.trim()
          ? { description: desc.trim().slice(0, 500) }
          : {}),
      };
    }
    return {};
  } catch (err) {
    return { parseError: err instanceof Error ? err.message : String(err) };
  }
}

function readChildKind(parent: string, dirent: fs.Dirent): AgentCustomizationFile['kind'] {
  if (dirent.isDirectory()) return 'dir';
  if (!dirent.isSymbolicLink()) return 'file';

  try {
    return fs.statSync(path.join(parent, dirent.name)).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'file';
  }
}

function readFolderSkill(source: SourceDef, folder: string, mdPath: string): AgentCustomization {
  const name = path.basename(folder);

  let description: string | undefined;
  let frontmatter: Record<string, unknown> | undefined;
  let parseError: string | undefined;
  try {
    const raw = observeFileRead('skill.discovery', mdPath, 'sync', () => fs.readFileSync(mdPath, 'utf-8'));
    observePromptSource('skill', mdPath, raw);
    ({ description, frontmatter, parseError } = parseFrontmatter(raw));
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  let files: AgentCustomizationFile[] = [];
  try {
    files = fs.readdirSync(folder, { withFileTypes: true })
      .map((s) => ({ name: s.name, kind: readChildKind(folder, s) }))
      .sort((a, b) => {
        if (a.name === 'SKILL.md') return -1;
        if (b.name === 'SKILL.md') return 1;
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  } catch {
    // best-effort
  }

  return {
    engine: source.engine,
    kind: source.kind,
    scope: source.scope,
    name,
    description,
    absolutePath: folder,
    mdPath,
    files,
    frontmatter,
    parseError,
    ...(source.workingDir ? { workingDir: source.workingDir } : {}),
    ...(source.runtimeStatus ? { runtimeStatus: source.runtimeStatus } : {}),
  };
}

function readFileCustomization(source: SourceDef, mdPath: string): AgentCustomization {
  const name = path.basename(mdPath, path.extname(mdPath));

  let description: string | undefined;
  let frontmatter: Record<string, unknown> | undefined;
  let parseError: string | undefined;
  try {
    const raw = observeFileRead('customization.discovery', mdPath, 'sync', () => fs.readFileSync(mdPath, 'utf-8'));
    observePromptSource(source.kind, mdPath, raw);
    ({ description, frontmatter, parseError } = parseFrontmatter(raw));
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  return {
    engine: source.engine,
    kind: source.kind,
    scope: source.scope,
    name,
    description,
    absolutePath: mdPath,
    mdPath,
    files: [],
    frontmatter,
    parseError,
    ...(source.workingDir ? { workingDir: source.workingDir } : {}),
    ...(source.runtimeStatus ? { runtimeStatus: source.runtimeStatus } : {}),
  };
}

type PathContainmentApi = Pick<typeof path, 'relative' | 'isAbsolute'>;

export function isCustomizationPathInside(
  parent: string,
  child: string,
  pathApi: PathContainmentApi = path,
): boolean {
  const relative = pathApi.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !pathApi.isAbsolute(relative));
}

function realPathInside(parentRealPath: string, candidate: string): boolean {
  try {
    return isCustomizationPathInside(parentRealPath, fs.realpathSync(candidate));
  } catch {
    return false;
  }
}

function isSymlinkDirectory(target: string): boolean {
  try {
    return fs.lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function findSkillMd(folder: string): string | null {
  for (const name of ['SKILL.md', 'skill.md']) {
    const candidate = path.join(folder, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // A missing or inaccessible candidate is not a skill folder.
    }
  }
  return null;
}

function scanSkillFolders(
  source: SourceDef,
  containmentRoot: string | null,
  items: AgentCustomization[],
  errors: Array<{ path?: string; message: string }>,
): void {
  const pushSkill = (folder: string, mdPath: string): void => {
    if (
      containmentRoot &&
      (!realPathInside(containmentRoot, folder) || !realPathInside(containmentRoot, mdPath))
    ) {
      return;
    }
    items.push(readFolderSkill(source, folder, mdPath));
  };

  const readDir = (dir: string): fs.Dirent[] | null => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      errors.push({ path: dir, message: err instanceof Error ? err.message : String(err) });
      return null;
    }
  };

  const topLevelEntries = readDir(source.dir);
  if (!topLevelEntries) return;
  topLevelEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of topLevelEntries) {
    if (ent.name.startsWith('.') || /\.bak\.\d+$/.test(ent.name)) continue;
    const folder = path.join(source.dir, ent.name);
    const mdPath = findSkillMd(folder);
    if (mdPath) {
      pushSkill(folder, mdPath);
      // A skill's child directories are resources, not discoverable skills.
      continue;
    }

    // Dirent can report a Windows junction as a directory; lstat keeps the
    // no-recursive-symlink guarantee consistent across platforms.
    const isSymlink = ent.isSymbolicLink() || (ent.isDirectory() && isSymlinkDirectory(folder));
    if (isSymlink || !ent.isDirectory() || shouldPruneSkillScanDirectory(ent.name)) continue;

    // At most one namespace/author level: <root>/<namespace>/<skill>.
    const namespaceEntries = readDir(folder);
    if (!namespaceEntries) continue;
    namespaceEntries.sort((a, b) => a.name.localeCompare(b.name));
    for (const nested of namespaceEntries) {
      if (nested.name.startsWith('.') || /\.bak\.\d+$/.test(nested.name)) continue;
      const nestedFolder = path.join(folder, nested.name);
      const nestedMd = findSkillMd(nestedFolder);
      if (nestedMd) pushSkill(nestedFolder, nestedMd);
    }
  }
}

function scanOneSource(source: SourceDef): {
  items: AgentCustomization[];
  errors: Array<{ path?: string; message: string }>;
} {
  const errors: Array<{ path?: string; message: string }> = [];
  try {
    if (!fs.existsSync(source.dir)) return { items: [], errors };
    const stat = fs.statSync(source.dir);
    if (!stat.isDirectory()) return { items: [], errors };
    let containmentRoot: string | null = null;
    if (source.skillContainWithin) {
      try {
        containmentRoot = fs.realpathSync(source.skillContainWithin);
      } catch {
        return { items: [], errors };
      }
      if (!realPathInside(containmentRoot, source.dir)) return { items: [], errors };
    }

    const items: AgentCustomization[] = [];
    if (source.kind === 'skill') {
      scanSkillFolders(source, containmentRoot, items, errors);
      return { items, errors };
    }

    const entries = fs.readdirSync(source.dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      if (/\.bak\.\d+$/.test(ent.name)) continue;
      if (!ent.isFile()) continue;
      if (!ent.name.toLowerCase().endsWith('.md')) continue;
      items.push(readFileCustomization(source, path.join(source.dir, ent.name)));
    }

    return { items, errors };
  } catch (err) {
    errors.push({ path: source.dir, message: err instanceof Error ? err.message : String(err) });
    return { items: [], errors };
  }
}

/**
 * 通用文件系统扫描入口。
 *
 * 接受预构建的 SourceDef[]，逐目录扫描并返回合并结果（不排序）。
 * 各引擎 wrapper 负责构建 sources 并对结果排序。
 */
export function scanCustomizationSources(
  sources: SourceDef[],
  kindFilter?: Set<string> | null,
): ListCustomizationsResult {
  const filtered = kindFilter
    ? sources.filter((s) => kindFilter.has(s.kind))
    : sources;

  const items: AgentCustomization[] = [];
  const errors: Array<{ path?: string; message: string }> = [];

  for (const src of filtered) {
    const r = scanOneSource(src);
    items.push(...r.items);
    errors.push(...r.errors);
  }

  return { items, errors };
}

function cachedRealPathAsync(
  candidate: string,
  cache: CustomizationRealPathCache,
): Promise<string | null> {
  const existing = cache.get(candidate);
  if (existing) return existing;
  const pending = fsp.realpath(candidate).catch(() => null);
  cache.set(candidate, pending);
  return pending;
}

async function realPathInsideAsync(
  parentRealPath: string,
  candidate: string,
  cache: CustomizationRealPathCache,
): Promise<boolean> {
  const resolved = await cachedRealPathAsync(candidate, cache);
  return resolved !== null && isCustomizationPathInside(parentRealPath, resolved);
}

async function isSymlinkDirectoryAsync(target: string): Promise<boolean> {
  try {
    return (await fsp.lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function findSkillMdAsync(
  folder: string,
): Promise<{ mdPath: string; stamp: string; isSymlink: boolean } | null> {
  for (const name of ['SKILL.md', 'skill.md']) {
    const candidate = path.join(folder, name);
    try {
      const lstat = await fsp.lstat(candidate, { bigint: true });
      if (lstat.isFile()) {
        return { mdPath: candidate, stamp: fileStatStamp(lstat), isSymlink: false };
      }
      if (lstat.isSymbolicLink()) {
        const stat = await fsp.stat(candidate, { bigint: true });
        if (stat.isFile()) {
          return { mdPath: candidate, stamp: fileStatStamp(stat), isSymlink: true };
        }
      }
    } catch {
      // A missing or inaccessible candidate is not a skill folder.
    }
  }
  return null;
}

async function readParsedFrontmatterAsync(
  mdPath: string,
  knownStamp?: string,
): Promise<ParsedFrontmatter> {
  try {
    const stamp = knownStamp ?? fileStatStamp(await fsp.stat(mdPath, { bigint: true }));
    const cached = getCachedFrontmatter(mdPath, stamp);
    if (cached) return cached;
    const raw = await fsp.readFile(mdPath, 'utf-8');
    const parsed = parseFrontmatter(raw);
    setCachedFrontmatter(mdPath, stamp, parsed);
    return parsed;
  } catch (err) {
    return { parseError: err instanceof Error ? err.message : String(err) };
  }
}

async function readChildKindAsync(
  parent: string,
  dirent: fs.Dirent,
): Promise<AgentCustomizationFile['kind']> {
  if (dirent.isDirectory()) return 'dir';
  if (!dirent.isSymbolicLink()) return 'file';
  try {
    return (await fsp.stat(path.join(parent, dirent.name))).isDirectory() ? 'dir' : 'file';
  } catch {
    return 'file';
  }
}

async function readFolderSkillAsync(
  source: SourceDef,
  folder: string,
  mdPath: string,
  mdStamp: string,
  includeFiles: boolean,
): Promise<AgentCustomization> {
  const name = path.basename(folder);
  const readFiles = async (): Promise<AgentCustomizationFile[]> => {
    if (!includeFiles) return [];
    try {
      const dirents = await fsp.readdir(folder, { withFileTypes: true });
      // Caller already holds one of the 4 shared I/O permits; inspect symlink kinds
      // sequentially inside this lane to stay strictly <= 4 concurrent ops with no deadlock.
      const files: AgentCustomizationFile[] = [];
      for (const s of dirents) {
        files.push({ name: s.name, kind: await readChildKindAsync(folder, s) });
      }
      return files.sort((a, b) => {
        if (a.name === 'SKILL.md') return -1;
        if (b.name === 'SKILL.md') return 1;
        if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    } catch {
      return [];
    }
  };

  const [{ description, frontmatter, parseError }, files] = await Promise.all([
    readParsedFrontmatterAsync(mdPath, mdStamp),
    readFiles(),
  ]);

  return {
    engine: source.engine,
    kind: source.kind,
    scope: source.scope,
    name,
    description,
    absolutePath: folder,
    mdPath,
    files,
    frontmatter,
    parseError,
    ...(source.workingDir ? { workingDir: source.workingDir } : {}),
    ...(source.runtimeStatus ? { runtimeStatus: source.runtimeStatus } : {}),
  };
}

async function readFileCustomizationAsync(
  source: SourceDef,
  mdPath: string,
): Promise<AgentCustomization> {
  const name = path.basename(mdPath, path.extname(mdPath));
  const { description, frontmatter, parseError } = await readParsedFrontmatterAsync(mdPath);
  return {
    engine: source.engine,
    kind: source.kind,
    scope: source.scope,
    name,
    description,
    absolutePath: mdPath,
    mdPath,
    files: [],
    frontmatter,
    parseError,
    ...(source.workingDir ? { workingDir: source.workingDir } : {}),
    ...(source.runtimeStatus ? { runtimeStatus: source.runtimeStatus } : {}),
  };
}

async function scanSkillFoldersAsync(
  source: SourceDef,
  containmentRoot: string | null,
  includeFiles: boolean,
  realPathCache: CustomizationRealPathCache,
  limiter: ConcurrencyLimiter,
  items: AgentCustomization[],
  errors: Array<{ path?: string; message: string }>,
): Promise<void> {
  const sourceRealDir = await limiter(() => cachedRealPathAsync(source.dir, realPathCache));

  const loadContainedSkill = async (
    folder: string,
    folderIsSymlink: boolean,
    mdPath: string,
    mdStamp: string,
    mdIsSymlink: boolean,
  ): Promise<AgentCustomization | null> => {
    // Non-symlink child directories inherit source.dir's resolved physical path,
    // avoiding per-skill realpath syscalls on Windows while seeding realPathCache for dedup.
    let folderReal: string | null;
    if (!folderIsSymlink && sourceRealDir) {
      const rel = path.relative(source.dir, folder);
      folderReal = path.join(sourceRealDir, rel);
      if (!realPathCache.has(folder)) {
        realPathCache.set(folder, Promise.resolve(folderReal));
      }
    } else if (containmentRoot) {
      folderReal = await cachedRealPathAsync(folder, realPathCache);
    } else {
      folderReal = null;
    }

    if (containmentRoot) {
      if (!folderReal || !isCustomizationPathInside(containmentRoot, folderReal)) return null;
      const mdReal = mdIsSymlink
        ? await cachedRealPathAsync(mdPath, realPathCache)
        : path.join(folderReal, path.basename(mdPath));
      if (!mdReal || !isCustomizationPathInside(containmentRoot, mdReal)) return null;
    }
    return readFolderSkillAsync(source, folder, mdPath, mdStamp, includeFiles);
  };

  let topLevelEntries: fs.Dirent[];
  try {
    topLevelEntries = await limiter(() => fsp.readdir(source.dir, { withFileTypes: true }));
  } catch (err) {
    errors.push({ path: source.dir, message: err instanceof Error ? err.message : String(err) });
    return;
  }

  const candidates = topLevelEntries
    .filter((ent) => !ent.name.startsWith('.') && !/\.bak\.\d+$/.test(ent.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  type TopResult =
    | { kind: 'skill'; item: AgentCustomization }
    | { kind: 'namespace'; folder: string }
    | { kind: 'ignore' };

  const topResults = await mapWithLimiter(
    candidates,
    limiter,
    async (ent): Promise<TopResult> => {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) return { kind: 'ignore' };
      const folder = path.join(source.dir, ent.name);
      // Dirent can report a Windows junction as a directory; lstat keeps the
      // no-recursive-symlink guarantee and realpath derivation consistent across platforms.
      const [isSymlink, found] = await Promise.all([
        ent.isSymbolicLink() ? Promise.resolve(true) : isSymlinkDirectoryAsync(folder),
        findSkillMdAsync(folder),
      ]);
      if (found) {
        const item = await loadContainedSkill(folder, isSymlink, found.mdPath, found.stamp, found.isSymlink);
        return item ? { kind: 'skill', item } : { kind: 'ignore' };
      }

      if (isSymlink || !ent.isDirectory() || shouldPruneSkillScanDirectory(ent.name)) {
        return { kind: 'ignore' };
      }
      return { kind: 'namespace', folder };
    },
  );

  // Preserve exact top-level + namespace traversal order (matching synchronous scanSkillFolders).
  const namespaceFolders = topResults
    .filter((res): res is Extract<TopResult, { kind: 'namespace' }> => res.kind === 'namespace')
    .map((res) => res.folder);

  const namespaceItemsByFolder = new Map<string, AgentCustomization[]>();
  const namespaceErrorsByFolder = new Map<string, { path?: string; message: string }>();

  const namespaceEntriesList = await mapWithLimiter(
    namespaceFolders,
    limiter,
    async (namespaceFolder) => {
      try {
        const nestedEntries = await fsp.readdir(namespaceFolder, { withFileTypes: true });
        return {
          namespaceFolder,
          nestedCandidates: nestedEntries
            .filter((nested) =>
              !nested.name.startsWith('.')
              && !/\.bak\.\d+$/.test(nested.name)
              && (nested.isDirectory() || nested.isSymbolicLink()),
            )
            .sort((a, b) => a.name.localeCompare(b.name)),
        };
      } catch (err) {
        namespaceErrorsByFolder.set(namespaceFolder, {
          path: namespaceFolder,
          message: err instanceof Error ? err.message : String(err),
        });
        return { namespaceFolder, nestedCandidates: [] as fs.Dirent[] };
      }
    },
  );

  // Run nested skill scans through the same shared 4-lane limiter (no nested permit holding).
  await Promise.all(
    namespaceEntriesList.map(async ({ namespaceFolder, nestedCandidates }) => {
      if (nestedCandidates.length === 0) return;
      const nestedItems = await mapWithLimiter(
        nestedCandidates,
        limiter,
        async (nested) => {
          const nestedFolder = path.join(namespaceFolder, nested.name);
          const [nestedIsSymlink, nestedFound] = await Promise.all([
            nested.isSymbolicLink() ? Promise.resolve(true) : isSymlinkDirectoryAsync(nestedFolder),
            findSkillMdAsync(nestedFolder),
          ]);
          if (!nestedFound) return null;
          return loadContainedSkill(
            nestedFolder,
            nestedIsSymlink,
            nestedFound.mdPath,
            nestedFound.stamp,
            nestedFound.isSymlink,
          );
        },
      );
      namespaceItemsByFolder.set(
        namespaceFolder,
        nestedItems.filter((item): item is AgentCustomization => item !== null),
      );
    }),
  );

  for (const res of topResults) {
    if (res.kind === 'skill') {
      items.push(res.item);
    } else if (res.kind === 'namespace') {
      const err = namespaceErrorsByFolder.get(res.folder);
      if (err) errors.push(err);
      const nestedItems = namespaceItemsByFolder.get(res.folder);
      if (nestedItems) items.push(...nestedItems);
    }
  }
}

async function scanOneSourceAsync(
  source: SourceDef,
  includeFiles: boolean,
  realPathCache: CustomizationRealPathCache,
  limiter: ConcurrencyLimiter,
): Promise<{
  items: AgentCustomization[];
  errors: Array<{ path?: string; message: string }>;
}> {
  const errors: Array<{ path?: string; message: string }> = [];
  try {
    let stat: fs.Stats;
    try {
      stat = await limiter(() => fsp.stat(source.dir));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { items: [], errors };
      throw err;
    }
    if (!stat.isDirectory()) return { items: [], errors };
    let containmentRoot: string | null = null;
    if (source.skillContainWithin) {
      containmentRoot = await limiter(() => cachedRealPathAsync(source.skillContainWithin!, realPathCache));
      if (!containmentRoot) return { items: [], errors };
      if (!(await limiter(() => realPathInsideAsync(containmentRoot!, source.dir, realPathCache)))) {
        return { items: [], errors };
      }
    }

    const items: AgentCustomization[] = [];
    if (source.kind === 'skill') {
      await scanSkillFoldersAsync(source, containmentRoot, includeFiles, realPathCache, limiter, items, errors);
      return { items, errors };
    }

    const entries = await limiter(() => fsp.readdir(source.dir, { withFileTypes: true }));
    const mdEntries = entries.filter(
      (ent) =>
        !ent.name.startsWith('.')
        && !/\.bak\.\d+$/.test(ent.name)
        && ent.isFile()
        && ent.name.toLowerCase().endsWith('.md'),
    );
    const loaded = await mapWithLimiter(
      mdEntries,
      limiter,
      (ent) => readFileCustomizationAsync(source, path.join(source.dir, ent.name)),
    );
    items.push(...loaded);
    return { items, errors };
  } catch (err) {
    errors.push({ path: source.dir, message: err instanceof Error ? err.message : String(err) });
    return { items: [], errors };
  }
}

/**
 * 异步文件系统扫描入口（非阻塞 + 共享 4 路有界并发 + 基于文件 stat 校验的 frontmatter 缓存）。
 */
export async function scanCustomizationSourcesAsync(
  sources: SourceDef[],
  kindFilter?: Set<string> | null,
  options: AsyncCustomizationScanOptions = {},
): Promise<ListCustomizationsResult> {
  const filtered = kindFilter
    ? sources.filter((s) => kindFilter.has(s.kind))
    : sources;
  const includeFiles = options.includeFiles ?? true;
  const realPathCache = options.realPathCache ?? new Map<string, Promise<string | null>>();
  const limiter = createConcurrencyLimiter(CUSTOMIZATION_SCAN_CONCURRENCY);

  // Leaf I/O operations share one 4-permit limiter without outer-loop permit nesting (no deadlock).
  const results = await Promise.all(
    filtered.map((src) => scanOneSourceAsync(src, includeFiles, realPathCache, limiter)),
  );

  const items: AgentCustomization[] = [];
  const errors: Array<{ path?: string; message: string }> = [];
  for (const r of results) {
    items.push(...r.items);
    errors.push(...r.errors);
  }
  return { items, errors };
}
