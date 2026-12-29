import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { matchesSearchText, normalizeSearchText } from '@cindy/maker-shared/search-text';

import type {
  AgentSlashCommand,
  AtResourceItem,
  ScanAtResourcesResult,
} from '../../types/palette.js';
import { parseFrontmatter } from './customization-scanner.js';
import { shouldPruneSkillScanDirectory } from './skill-scan-limits.js';
import { WorkspaceDirectoryCache } from './workspace-directory-cache.js';
import {
  type DirectoryIgnoreScope,
  evaluateDirectoryIgnoreScopes,
  findPresentIgnoreFiles,
  loadDirectoryIgnoreScope,
} from './workspace-ignore.js';

import { assertProjectRoot, type ProjectRootIdentity } from './project-root-identity.js';
export {
  assertProjectRoot,
  assertProjectRootSync,
  captureProjectRoot,
  resolvePersistedProjectRoot,
  resolvePersistedProjectRootSync,
  sameProjectRootIdentity,
  type ProjectRootAssertionOptions,
  type ProjectRootIdentity,
} from './project-root-identity.js';

const MAX_SCAN_ITEMS = 2_000;
const PROJECT_AGENT_DESCRIPTION_MAX_LENGTH = 500;
const IGNORE_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'build',
  'dist',
  'out',
  'obj',
  '.next',
  '.turbo',
  '.vite',
  'Library',
  'Temp',
  'Logs',
  'UserSettings',
  'AssetDepotOutput',
  'ChuangXiangEditorCache',
]);

function clampCap(cap: number | undefined): number {
  return Math.max(0, Math.min(cap ?? MAX_SCAN_ITEMS, MAX_SCAN_ITEMS));
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function toPosixRel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

function normalizeQuery(query: string | undefined): string {
  return normalizeSearchText(query?.trim() ?? '');
}

function fuzzyInOrder(hay: string, needle: string): boolean {
  if (!needle) return true;
  let i = 0;
  for (const ch of hay) {
    if (ch === needle[i]) i++;
    if (i === needle.length) return true;
  }
  return false;
}

function matchesResourceQuery(name: string, relPath: string, query: string): boolean {
  if (!query) return true;
  const storedPath = relPath.toLowerCase();
  const searchPath = normalizeSearchText(relPath);
  return (
    matchesResourceText(normalizeSearchText(name), searchPath, query) ||
    (storedPath !== searchPath && matchesResourceText(name.toLowerCase(), storedPath, query))
  );
}

function matchesResourceText(nameLower: string, relLower: string, query: string): boolean {
  return (
    nameLower.includes(query) ||
    relLower.includes(query) ||
    fuzzyInOrder(nameLower, query) ||
    fuzzyInOrder(relLower, query)
  );
}

function stripYamlQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractDescriptionFromFrontmatter(raw: string, maxLength = 200): string | undefined {
  if (!raw.startsWith('---')) return undefined;
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return undefined;

  const endIdx = lines.findIndex((line, idx) => idx > 0 && line.trim() === '---');
  if (endIdx < 0) return undefined;
  const fmLines = lines.slice(1, endIdx);
  for (let i = 0; i < fmLines.length; i += 1) {
    const match = fmLines[i]?.match(/^description\s*:\s*(.*)$/);
    if (!match) continue;

    const value = match[1]?.trim() ?? '';
    if (/^[|>][+-]?$/.test(value)) {
      const block: string[] = [];
      for (let j = i + 1; j < fmLines.length; j += 1) {
        const line = fmLines[j] ?? '';
        if (/^\S/.test(line) && line.includes(':')) break;
        if (line.trim()) block.push(line.trim());
      }
      const desc = block.join(value.startsWith('>') ? ' ' : '\n').trim();
      return desc ? desc.slice(0, maxLength) : undefined;
    }

    const desc = stripYamlQuotes(value);
    return desc ? desc.slice(0, maxLength) : undefined;
  }
  return undefined;
}

function extractDescription(raw: string, maxLength = 200): string | undefined {
  const frontmatterDesc = extractDescriptionFromFrontmatter(raw, maxLength);
  if (frontmatterDesc) return frontmatterDesc;

  const bodyStart = raw.startsWith('---')
    ? raw.indexOf('\n---', 3)
    : -1;
  const body = bodyStart >= 0 ? raw.slice(bodyStart + 4) : raw;
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith('#') && line !== '---');
  return firstLine?.slice(0, maxLength);
}

const PALETTE_SCAN_CONCURRENCY = 4;
const DESCRIPTION_CACHE_MAX_ENTRIES = 512;

interface CachedDescriptionEntry {
  stamp: string;
  description: string | undefined;
}

const markdownDescriptionCache = new Map<string, CachedDescriptionEntry>();

type ConcurrencyLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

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
  limiter: ConcurrencyLimiter,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  return Promise.all(items.map((item, index) => limiter(() => fn(item, index))));
}

function statStamp(stat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function readMarkdownDescription(
  filePath: string,
  knownStamp?: string,
): Promise<string | undefined> {
  try {
    const stamp = knownStamp ?? statStamp(await fs.stat(filePath, { bigint: true }));
    const cached = markdownDescriptionCache.get(filePath);
    if (cached && cached.stamp === stamp) {
      markdownDescriptionCache.delete(filePath);
      markdownDescriptionCache.set(filePath, cached);
      return cached.description;
    }
    const description = extractDescription(await fs.readFile(filePath, 'utf8'));
    markdownDescriptionCache.delete(filePath);
    markdownDescriptionCache.set(filePath, { stamp, description });
    while (markdownDescriptionCache.size > DESCRIPTION_CACHE_MAX_ENTRIES) {
      markdownDescriptionCache.delete(markdownDescriptionCache.keys().next().value!);
    }
    return description;
  } catch {
    return undefined;
  }
}

const projectDirectories = new WorkspaceDirectoryCache();

interface WorkspaceFileOptions {
  skipRelDirs?: Iterable<string>;
  query?: string;
  assertDirectory?: (dir: string) => Promise<void>;
  signal?: AbortSignal;
  current?: () => void;
  cached?: { key: string; directories: WorkspaceDirectoryCache };
}

async function canListCachedDirectory(directory: string): Promise<boolean> {
  if (await fs.realpath(directory) !== directory) return false;
  const handle = await fs.opendir(directory, { bufferSize: 1 });
  try {
    await handle.read();
    return true;
  } finally {
    await handle.close();
  }
}

async function matchesCachedType(file: string, type: 'file' | 'dir'): Promise<boolean> {
  if (await fs.realpath(file) !== file) return false;
  const stat = await fs.lstat(file, { bigint: true });
  return type === 'dir' ? stat.isDirectory() : stat.isFile();
}

async function validateCachedMatches(
  items: AtResourceItem[], reusedDirectories: Map<string, string>,
  cached: NonNullable<WorkspaceFileOptions['cached']>, checkCurrent: () => void,
): Promise<boolean> {
  const checks: (() => Promise<boolean>)[] = [];
  const ancestors = new Set<string>();
  for (const { type, relPath, name } of items) {
    if (type !== 'file' && type !== 'dir') continue;
    const relativeParent = path.posix.dirname(relPath);
    const parent = reusedDirectories.get(relativeParent);
    if (parent) checks.push(async () => {
      const file = path.join(parent, name);
      if (await matchesCachedType(file, type).catch(() => false)) return true;
      cached.directories.invalidate(cached.key, parent);
      if (type === 'dir') cached.directories.invalidate(cached.key, file, true);
      return false;
    });
    for (let ancestor = relativeParent; !ancestors.has(ancestor); ancestor = path.posix.dirname(ancestor)) {
      ancestors.add(ancestor);
      const directory = reusedDirectories.get(ancestor);
      if (directory) checks.push(async () => {
        if (await canListCachedDirectory(directory).catch(() => false)) return true;
        cached.directories.invalidate(cached.key, directory, true);
        return false;
      });
    }
  }
  let valid = true;
  for (let start = 0; start < checks.length; start += 32) {
    checkCurrent();
    const batch = await Promise.all(checks.slice(start, start + 32).map(check => check()));
    if (batch.includes(false)) valid = false;
  }
  return valid;
}

export async function scanWorkspaceFileResources(
  workingDir: string,
  cap?: number,
  opts?: WorkspaceFileOptions,
): Promise<ScanAtResourcesResult> {
  const signal = opts?.signal;
  signal?.throwIfAborted();
  const max = clampCap(cap);
  const query = normalizeQuery(opts?.query);
  if (!workingDir || !path.isAbsolute(workingDir) || !(await isDirectory(workingDir))) {
    throw new Error('workingDir not found');
  }
  if (max === 0) return { items: [], truncated: true };

  const skipRelDirs = new Set(opts?.skipRelDirs ?? []);
  const items: AtResourceItem[] = [];
  const queue: Array<{ dir: string; scopes: readonly DirectoryIgnoreScope[] }> = [
    { dir: workingDir, scopes: [] },
  ];
  const reusedDirectories = new Map<string, string>();
  let truncated = false;

  while (queue.length > 0 && items.length < max) {
    signal?.throwIfAborted();
    opts?.current?.();
    const { dir: cur, scopes } = queue.shift()!;
    const relativeDirectory = cur === workingDir ? '.' : toPosixRel(workingDir, cur);
    const prefix = relativeDirectory === '.' ? '' : relativeDirectory + '/';
    let entries: import('node:fs').Dirent[];
    try {
      const read = async () => {
        await opts?.assertDirectory?.(cur);
        if (!opts?.cached) signal?.throwIfAborted();
        const found = await fs.readdir(cur, { withFileTypes: true });
        await opts?.assertDirectory?.(cur);
        if (!opts?.cached) signal?.throwIfAborted();
        return found.sort((first, second) => first.name.localeCompare(second.name));
      };
      const page = opts?.cached?.directories.read(opts.cached.key, cur, read);
      entries = await (page?.entries ?? read());
      if (page?.reused) reusedDirectories.set(relativeDirectory, cur);
    } catch {
      signal?.throwIfAborted();
      continue;
    }
    signal?.throwIfAborted();
    opts?.current?.();

    let activeScopes = scopes;
    const presentIgnoreFiles = findPresentIgnoreFiles(entries);
    if (presentIgnoreFiles.length > 0) {
      const loaded = await loadDirectoryIgnoreScope(cur, prefix, presentIgnoreFiles, {
        assertDirectory: opts?.assertDirectory,
        signal,
        current: opts?.current,
      });
      if (!loaded.ok) {
        opts?.cached?.directories.invalidate(opts.cached.key, cur, true);
        continue;
      }
      if (loaded.scope) activeScopes = [...scopes, loaded.scope];
    }

    for (const ent of entries) {
      if (items.length >= max) {
        truncated = true;
        break;
      }
      if (ent.name.startsWith('.') && ent.name !== '.claude') continue;

      const rel = prefix + ent.name;
      if (ent.isDirectory()) {
        if (skipRelDirs.has(rel)) continue;
        const decision = evaluateDirectoryIgnoreScopes(activeScopes, rel, true);
        if (decision === 'ignored') continue;
        if (decision === 'none' && IGNORE_DIRS.has(ent.name)) continue;
        const abs = path.join(cur, ent.name);
        if (matchesResourceQuery(ent.name, rel, query)) {
          items.push({ type: 'dir', name: ent.name, relPath: rel });
        }
        queue.push({ dir: abs, scopes: activeScopes });
      } else if (ent.isFile()) {
        if (evaluateDirectoryIgnoreScopes(activeScopes, rel, false) === 'ignored') continue;
        if (matchesResourceQuery(ent.name, rel, query)) {
          items.push({ type: 'file', name: ent.name, relPath: rel });
        }
      }
    }
  }

  if (items.length >= max && queue.length > 0) truncated = true;
  const cached = opts?.cached;
  if (cached && reusedDirectories.size && items.length) {
    const valid = await validateCachedMatches(items, reusedDirectories, cached, () => {
      signal?.throwIfAborted();
      opts?.current?.();
    });
    if (!valid) return scanWorkspaceFileResources(workingDir, cap, { ...opts, skipRelDirs, cached: undefined });
  }
  signal?.throwIfAborted();
  return { items, truncated };
}

export async function scanClaudeAgentResources(
  workingDir: string,
  cap?: number,
  query?: string,
  signal?: AbortSignal,
): Promise<ScanAtResourcesResult> {
  signal?.throwIfAborted();
  const max = clampCap(cap);
  const normalizedQuery = normalizeQuery(query);
  if (!workingDir || !path.isAbsolute(workingDir) || !(await isDirectory(workingDir))) {
    return { items: [], truncated: false };
  }
  if (max === 0) return { items: [], truncated: true };

  const agentsDir = path.join(workingDir, '.claude', 'agents');
  if (!(await isDirectory(agentsDir))) return { items: [], truncated: false };

  const items: AtResourceItem[] = [];
  let truncated = false;
  try {
    const found = await fs.readdir(agentsDir, { withFileTypes: true });
    signal?.throwIfAborted();
    const entries = found
      .filter((ent) => ent.isFile() && ent.name.endsWith('.md'))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (items.length >= max) {
        truncated = true;
        break;
      }
      const name = ent.name.replace(/\.md$/, '');
      signal?.throwIfAborted();
      const relPath = path.posix.join('.claude', 'agents', ent.name);
      if (!matchesResourceQuery(name, relPath, normalizedQuery)) continue;
      items.push({
        type: 'agent',
        name,
        relPath,
        description: await readMarkdownDescription(path.join(agentsDir, ent.name)),
      });
    }
  } catch {
    signal?.throwIfAborted();
    return { items: [], truncated: false };
  }
  signal?.throwIfAborted();
  return { items, truncated };
}

export async function scanClaudeAtResources(
  workingDir: string,
  cap?: number,
  query?: string,
  signal?: AbortSignal,
): Promise<ScanAtResourcesResult> {
  const max = clampCap(cap);
  const agents = await scanClaudeAgentResources(workingDir, max, query, signal);
  if (agents.items.length >= max) {
    return { items: agents.items, truncated: true };
  }
  const common = await scanWorkspaceFileResources(workingDir, max - agents.items.length, {
    skipRelDirs: ['.claude/agents'],
    query,
    signal,
  });
  return {
    items: [...agents.items, ...common.items],
    truncated: agents.truncated || common.truncated,
  };
}

async function readProjectAgentDescription(file: string, checkDirectory: () => Promise<void>) {
  try {
    await checkDirectory();
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const actual = await handle.stat({ bigint: true });
      if (!actual.isFile()) return;
      await checkDirectory();
      const expected = await fs.lstat(file, { bigint: true });
      if (!expected.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) return;
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      await checkDirectory();
      const raw = buffer.toString('utf8', 0, bytesRead);
      const description = (/^---[ \t]*\r?\n/.test(raw) ? parseFrontmatter(raw).description : undefined)
        ?? extractDescription(raw, PROJECT_AGENT_DESCRIPTION_MAX_LENGTH);
      return description?.replace(/\s+/g, ' ').trim().slice(0, PROJECT_AGENT_DESCRIPTION_MAX_LENGTH);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

export async function scanProjectAtResources(
  root: ProjectRootIdentity, includeAgents: boolean, cap: number, query: string | undefined, assertCurrent: () => void,
  signal?: AbortSignal,
): Promise<ScanAtResourcesResult> {
  const physicalRoot = root.canonical;
  const checkRoot = async () => {
    signal?.throwIfAborted();
    assertCurrent();
    await assertProjectRoot(root);
    signal?.throwIfAborted();
    assertCurrent();
  };
  const checkDirectory = async (dir: string) => {
    await checkRoot();
    if (await fs.realpath(dir) !== dir) throw new Error('Project directory changed');
  };
  await checkRoot();
  const agents: AtResourceItem[] = [];
  const dir = path.join(physicalRoot, '.claude', 'agents');
  const needle = normalizeQuery(query);
  if (includeAgents && cap > 0) {
    let entries: import('node:fs').Dirent[] = [];
    try {
      await checkDirectory(dir);
      const found = await fs.readdir(dir, { withFileTypes: true });
      await checkDirectory(dir);
      entries = found.filter(ent => ent.isFile() && ent.name.endsWith('.md')).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      await checkRoot();
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      const file = path.join(dir, entry.name);
      const name = entry.name.slice(0, -3);
      const relPath = path.posix.join('.claude/agents', entry.name);
      const description = await readProjectAgentDescription(file, () => checkDirectory(dir));
      if (!matchesResourceQuery(name, relPath, needle) && !(description && matchesSearchText(description, needle))) continue;
      agents.push({ type: 'agent', name, relPath, ...(description ? { description } : {}) });
      if (agents.length === cap) break;
    }
  }
  const common = await scanWorkspaceFileResources(physicalRoot, cap - agents.length, {
    skipRelDirs: ['.claude/agents'], query, signal, current: assertCurrent,
    cached: { key: JSON.stringify([root.path, root.canonical, root.ancestors]), directories: projectDirectories },
    assertDirectory: async directory => {
      await assertProjectRoot(root);
      if (await fs.realpath(directory) !== directory) throw new Error('Project directory changed');
    },
  });
  await checkRoot();
  return { items: [...agents, ...common.items], truncated: common.truncated };
}

async function scanClaudeCommandFiles(
  dirPath: string,
  scope: 'global' | 'project',
  limiter: ConcurrencyLimiter,
): Promise<AgentSlashCommand[]> {
  if (!(await limiter(() => isDirectory(dirPath)))) return [];
  const entries = (await limiter(() => fs.readdir(dirPath, { withFileTypes: true })))
    .filter((ent) => ent.isFile() && ent.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name));

  return mapWithLimiter(entries, limiter, async (ent) => {
    const filePath = path.join(dirPath, ent.name);
    return {
      name: ent.name.replace(/\.md$/, ''),
      description: await readMarkdownDescription(filePath),
      source: 'user' as const,
      path: filePath,
      scope,
    };
  });
}

async function isSymlinkDirectory(target: string): Promise<boolean> {
  try {
    return (await fs.lstat(target)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function findSkillFile(dir: string): Promise<{ name: string; stamp: string } | null> {
  for (const name of ['SKILL.md', 'skill.md']) {
    try {
      const stat = await fs.stat(path.join(dir, name), { bigint: true });
      if (stat.isFile()) return { name, stamp: statStamp(stat) };
    } catch {
    }
  }
  return null;
}

async function scanClaudeSkillDirs(
  dirPath: string,
  scope: 'global' | 'project',
  limiter: ConcurrencyLimiter,
): Promise<AgentSlashCommand[]> {
  if (!(await limiter(() => isDirectory(dirPath)))) return [];
  const entries = (await limiter(() => fs.readdir(dirPath, { withFileTypes: true })))
    .filter((ent) => (ent.isDirectory() || ent.isSymbolicLink())
      && !ent.name.startsWith('.')
      && !/\.bak\.\d+$/.test(ent.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  type TopOutcome =
    | { kind: 'skill'; command: AgentSlashCommand }
    | { kind: 'namespace'; subDir: string }
    | { kind: 'ignore' };

  const topOutcomes = await mapWithLimiter(
    entries,
    limiter,
    async (ent): Promise<TopOutcome> => {
      const subDir = path.join(dirPath, ent.name);
      const skillFile = await findSkillFile(subDir);
      if (skillFile) {
        const skillPath = path.join(subDir, skillFile.name);
        return {
          kind: 'skill',
          command: {
            name: ent.name,
            description: await readMarkdownDescription(skillPath, skillFile.stamp),
            source: 'skill',
            path: skillPath,
            scope,
          },
        };
      }
      const isSymlink = ent.isSymbolicLink() || (ent.isDirectory() && await isSymlinkDirectory(subDir));
      if (isSymlink || shouldPruneSkillScanDirectory(ent.name)) return { kind: 'ignore' };
      return { kind: 'namespace', subDir };
    },
  );

  const results: AgentSlashCommand[] = [];
  const seenNames = new Set<string>();
  const namespaces: string[] = [];
  for (const outcome of topOutcomes) {
    if (outcome.kind === 'skill') {
      results.push(outcome.command);
      seenNames.add(outcome.command.name);
    } else if (outcome.kind === 'namespace') {
      namespaces.push(outcome.subDir);
    }
  }

  const namespaceListings = await mapWithLimiter(
    namespaces,
    limiter,
    async (subDir) => {
      let nestedEntries;
      try {
        nestedEntries = await fs.readdir(subDir, { withFileTypes: true });
      } catch {
        return [] as Array<{ nestedDir: string; name: string }>;
      }
      return nestedEntries
        .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink())
          && !entry.name.startsWith('.')
          && !/\.bak\.\d+$/.test(entry.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((entry) => ({ nestedDir: path.join(subDir, entry.name), name: entry.name }));
    },
  );

  const nestedCandidates: Array<{ nestedDir: string; name: string }> = [];
  for (const listing of namespaceListings) {
    for (const candidate of listing) {
      if (seenNames.has(candidate.name)) continue;
      nestedCandidates.push(candidate);
    }
  }

  const nestedCommands = await mapWithLimiter(
    nestedCandidates,
    limiter,
    async (candidate): Promise<AgentSlashCommand | null> => {
      const nestedFile = await findSkillFile(candidate.nestedDir);
      if (!nestedFile) return null;
      const skillPath = path.join(candidate.nestedDir, nestedFile.name);
      return {
        name: candidate.name,
        description: await readMarkdownDescription(skillPath, nestedFile.stamp),
        source: 'skill',
        path: skillPath,
        scope,
      };
    },
  );

  for (const command of nestedCommands) {
    if (!command || seenNames.has(command.name)) continue;
    seenNames.add(command.name);
    results.push(command);
  }
  return results;
}

export async function scanClaudeSlashCommands(workingDir?: string): Promise<AgentSlashCommand[]> {
  const home = os.homedir();
  const limiter = createConcurrencyLimiter(PALETTE_SCAN_CONCURRENCY);
  const hasProjectDir = Boolean(workingDir && path.isAbsolute(workingDir) && await isDirectory(workingDir));
  const [globalCommands, globalSkills, projectCommands, projectSkills] = await Promise.all([
    scanClaudeCommandFiles(path.join(home, '.claude', 'commands'), 'global', limiter),
    scanClaudeSkillDirs(path.join(home, '.claude', 'skills'), 'global', limiter),
    hasProjectDir ? scanClaudeCommandFiles(path.join(workingDir!, '.claude', 'commands'), 'project', limiter) : Promise.resolve([]),
    hasProjectDir ? scanClaudeSkillDirs(path.join(workingDir!, '.claude', 'skills'), 'project', limiter) : Promise.resolve([]),
  ]);

  const merged = new Map<string, AgentSlashCommand>();
  for (const cmd of [...globalCommands, ...globalSkills, ...projectCommands, ...projectSkills]) {
    merged.set(cmd.name, cmd);
  }
  return Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name));
}
