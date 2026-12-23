import type { Dirent, Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { parseFrontmatter } from '../shared/customization-scanner.js';

export interface DiscoveredSubagent {
  name: string;
  filePath: string;
  scope: 'project' | 'user';
  declaredModel?: string;
  frontmatter: Record<string, unknown>;
}

export class SubagentScanBudgetError extends Error {
  constructor(readonly budget: string) {
    super(`subagent definition scan exceeded budget: ${budget}`);
    this.name = 'SubagentScanBudgetError';
  }
}

const MAX_DEPTH = 8;
const MAX_FILES = 200;
const MAX_DIRS = 200;
const MAX_DIR_ENTRIES = 500;
const MAX_FRONTMATTER_BYTES = 32 * 1024;
const MAX_ELAPSED_MS = 1_500;
const SUBAGENT_CACHE_TTL_MS = 4_000;
const SUBAGENT_CACHE_MAX_ENTRIES = 128;

interface CachedSubagentsEntry {
  value: DiscoveredSubagent[];
  expiresAt: number;
}

const subagentScanCache = new Map<string, CachedSubagentsEntry>();
const subagentScanInFlight = new Map<string, Promise<DiscoveredSubagent[]>>();

function normalizeCachePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cloneDiscoveredSubagents(items: readonly DiscoveredSubagent[]): DiscoveredSubagent[] {
  return items.map((item) => ({
    ...item,
    frontmatter: { ...item.frontmatter },
  }));
}

function evictSubagentCache(nowMs: number): void {
  for (const [key, entry] of subagentScanCache) {
    if (entry.expiresAt <= nowMs) subagentScanCache.delete(key);
  }
  while (subagentScanCache.size >= SUBAGENT_CACHE_MAX_ENTRIES) {
    const oldest = subagentScanCache.keys().next().value;
    if (oldest === undefined) break;
    subagentScanCache.delete(oldest);
  }
}

export function __clearSubagentDefinitionsCacheForTests(): void {
  subagentScanCache.clear();
  subagentScanInFlight.clear();
}

class ScanBudget {
  private files = 0;
  private dirs = 0;
  constructor(
    private readonly startedAt: number,
    private readonly deadlineMs: number,
    readonly maxDepth: number,
    readonly maxFiles: number,
    readonly maxDirEntries: number,
  ) {}

  countDir(): void {
    if (++this.dirs > MAX_DIRS) throw new SubagentScanBudgetError(`dirs>${MAX_DIRS}`);
    this.checkTime();
  }

  countFile(): void {
    if (++this.files > this.maxFiles) {
      throw new SubagentScanBudgetError(`files>${this.maxFiles}`);
    }
    this.checkTime();
  }

  checkTime(): void {
    if (Date.now() - this.startedAt > this.deadlineMs) {
      throw new SubagentScanBudgetError(`elapsed>${this.deadlineMs}ms`);
    }
  }
}

async function withDeadline<T>(work: Promise<T>, deadlineMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new SubagentScanBudgetError(`deadline>${deadlineMs}ms`)),
          deadlineMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function userAgentsDir(childEnv: NodeJS.ProcessEnv, hostEnv: NodeJS.ProcessEnv): string {
  const configDir = childEnv.CLAUDE_CONFIG_DIR?.trim() || hostEnv.CLAUDE_CONFIG_DIR?.trim();
  const base = configDir && configDir.length > 0 ? configDir : path.join(os.homedir(), '.claude');
  return path.join(base, 'agents');
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readDirEntriesBounded(dir: string, budget: ScanBudget): Promise<Dirent[]> {
  let handle: Awaited<ReturnType<typeof fs.opendir>>;
  try {
    handle = await fs.opendir(dir);
  } catch {
    return [];
  }
  const entries: Dirent[] = [];
  for await (const ent of handle) {
    if (entries.length >= budget.maxDirEntries) {
      throw new SubagentScanBudgetError(`dirEntries>${budget.maxDirEntries}`);
    }
    entries.push(ent);
    budget.checkTime();
  }
  return entries;
}

type EntryKind = 'directory' | 'file' | 'other';

export async function classifySubagentEntry(
  ent: Pick<Dirent, 'isDirectory' | 'isFile' | 'isSymbolicLink'>,
  fullPath: string,
  statEntry: (entryPath: string) => Promise<Pick<Stats, 'isDirectory' | 'isFile'>> = (entryPath) =>
    fs.stat(entryPath),
): Promise<EntryKind | undefined> {
  let isDir = ent.isDirectory();
  let isFile = ent.isFile();
  if (ent.isSymbolicLink()) {
    try {
      const st = await statEntry(fullPath);
      isDir = st.isDirectory();
      isFile = st.isFile();
    } catch {
      return undefined;
    }
  }
  if (isDir) return 'directory';
  if (isFile) return 'file';
  return 'other';
}

async function collectMarkdownFiles(
  dir: string,
  budget: ScanBudget,
  visitedDirs: Set<string>,
  depth = 0,
): Promise<string[]> {
  if (depth > budget.maxDepth) {
    throw new SubagentScanBudgetError(`depth>${budget.maxDepth}`);
  }
  let real: string;
  try {
    real = await fs.realpath(dir);
  } catch {
    return [];
  }
  if (visitedDirs.has(real)) return [];
  visitedDirs.add(real);
  budget.countDir();
  const entries = await readDirEntriesBounded(dir, budget);
  const files: string[] = [];
  const sorted = entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of sorted) {
    if (ent.name.startsWith('.') || /\.bak\.\d+$/.test(ent.name)) continue;
    const full = path.join(dir, ent.name);
    const kind = await classifySubagentEntry(ent, full);
    if (kind === undefined) continue;
    if (kind === 'directory') {
      files.push(...(await collectMarkdownFiles(full, budget, visitedDirs, depth + 1)));
    } else if (kind === 'file' && ent.name.toLowerCase().endsWith('.md')) {
      budget.countFile();
      files.push(full);
    }
  }
  return files;
}

async function projectAgentsDirs(workingDir: string): Promise<string[]> {
  if (!workingDir || !path.isAbsolute(workingDir)) return [];
  const dirs: string[] = [];
  let cur = workingDir;
  try {
    cur = await fs.realpath(workingDir);
  } catch {
  }
  for (;;) {
    const candidate = path.join(cur, '.claude', 'agents');
    if (await isDirectory(candidate)) dirs.push(candidate);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

const MAX_DECLARED_MODEL_CHARS = 256;

function normalizeDeclaredModel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.toLowerCase() === 'inherit') return undefined;
  return trimmed.length > MAX_DECLARED_MODEL_CHARS
    ? trimmed.slice(0, MAX_DECLARED_MODEL_CHARS)
    : trimmed;
}

async function readFilePrefix(filePath: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(MAX_FRONTMATTER_BYTES);
    const { bytesRead } = await handle.read(buf, 0, MAX_FRONTMATTER_BYTES, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

const FRONTMATTER_OPEN = /^\uFEFF?\s*---\r?\n/;

async function readSubagentFile(
  filePath: string,
  scope: DiscoveredSubagent['scope'],
): Promise<DiscoveredSubagent | null> {
  const raw = await readFilePrefix(filePath);
  if (raw === null) return null;
  if (FRONTMATTER_OPEN.test(raw) && !/\n---\s*(\r?\n|$)/.test(raw.replace(FRONTMATTER_OPEN, '\n'))) {
    throw new SubagentScanBudgetError(`frontmatter>${MAX_FRONTMATTER_BYTES}B`);
  }
  const parsed = parseFrontmatter(raw);
  if (parsed.parseError || !parsed.frontmatter) return null;
  const fm = parsed.frontmatter;
  if (Object.keys(fm).length === 0) return null;
  const name = typeof fm.name === 'string' && fm.name.length > 0 ? fm.name : '';
  const hasDescription = typeof fm.description === 'string' && fm.description.length > 0;
  if (name.length === 0 || !hasDescription) return null;
  return {
    name,
    filePath,
    scope,
    declaredModel: normalizeDeclaredModel(fm.model),
    frontmatter: fm,
  };
}

export interface DiscoverSubagentsOptions {
  workingDir: string;
  env: NodeJS.ProcessEnv;
  hostEnv?: NodeJS.ProcessEnv;
  deadlineMs?: number;
  now?: () => number;
  maxDepth?: number;
  maxFiles?: number;
  maxDirEntries?: number;
}

function resolveBudgetLimit(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= fallback
    ? value
    : fallback;
}

export async function discoverSubagentDefinitions(
  opts: DiscoverSubagentsOptions,
): Promise<DiscoveredSubagent[]> {
  const deadlineMs = opts.deadlineMs ?? MAX_ELAPSED_MS;
  if (opts.now !== undefined) {
    return await withDeadline(scanSubagentDefinitions(opts, deadlineMs), deadlineMs);
  }
  const resolvedMaxDepth = resolveBudgetLimit(opts.maxDepth, MAX_DEPTH);
  const resolvedMaxFiles = resolveBudgetLimit(opts.maxFiles, MAX_FILES);
  const resolvedMaxDirEntries = resolveBudgetLimit(opts.maxDirEntries, MAX_DIR_ENTRIES);
  const userDir = userAgentsDir(opts.env, opts.hostEnv ?? process.env);
  const normalizedWorkingDir = opts.workingDir && path.isAbsolute(opts.workingDir)
    ? normalizeCachePath(opts.workingDir)
    : opts.workingDir;
  const cacheKey = [
    normalizedWorkingDir,
    normalizeCachePath(userDir),
    String(deadlineMs),
    String(resolvedMaxDepth),
    String(resolvedMaxFiles),
    String(resolvedMaxDirEntries),
  ].join('\0');
  const nowMs = Date.now();
  const cached = subagentScanCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > nowMs) {
      subagentScanCache.delete(cacheKey);
      subagentScanCache.set(cacheKey, cached);
      return cloneDiscoveredSubagents(cached.value);
    }
    subagentScanCache.delete(cacheKey);
  }
  const pending = subagentScanInFlight.get(cacheKey);
  if (pending) {
    return cloneDiscoveredSubagents(await pending);
  }
  const run = withDeadline(scanSubagentDefinitions(opts, deadlineMs), deadlineMs);
  subagentScanInFlight.set(cacheKey, run);
  try {
    const result = await run;
    const completedAt = Date.now();
    evictSubagentCache(completedAt);
    subagentScanCache.set(cacheKey, {
      value: cloneDiscoveredSubagents(result),
      expiresAt: completedAt + SUBAGENT_CACHE_TTL_MS,
    });
    return cloneDiscoveredSubagents(result);
  } finally {
    if (subagentScanInFlight.get(cacheKey) === run) {
      subagentScanInFlight.delete(cacheKey);
    }
  }
}

async function scanSubagentDefinitions(
  opts: DiscoverSubagentsOptions,
  deadlineMs: number,
): Promise<DiscoveredSubagent[]> {
  const budget = new ScanBudget(
    (opts.now ?? Date.now)(),
    deadlineMs,
    resolveBudgetLimit(opts.maxDepth, MAX_DEPTH),
    resolveBudgetLimit(opts.maxFiles, MAX_FILES),
    resolveBudgetLimit(opts.maxDirEntries, MAX_DIR_ENTRIES),
  );
  const visitedDirs = new Set<string>();
  const scoped: Array<{ dir: string; scope: DiscoveredSubagent['scope'] }> = [
    ...(await projectAgentsDirs(opts.workingDir)).map((dir) => ({ dir, scope: 'project' as const })),
    { dir: userAgentsDir(opts.env, opts.hostEnv ?? process.env), scope: 'user' as const },
  ];

  const byName = new Map<string, { def: DiscoveredSubagent; rootIndex: number }>();
  for (const [rootIndex, { dir, scope }] of scoped.entries()) {
    if (!(await isDirectory(dir))) continue;
    for (const filePath of await collectMarkdownFiles(dir, budget, visitedDirs)) {
      budget.checkTime();
      const found = await readSubagentFile(filePath, scope);
      if (!found) continue;
      const existing = byName.get(found.name);
      if (!existing) {
        byName.set(found.name, { def: found, rootIndex });
        continue;
      }
      if (existing.rootIndex !== rootIndex) continue;
      if (existing.def.declaredModel === undefined && found.declaredModel !== undefined) {
        byName.set(found.name, { def: found, rootIndex });
      }
    }
  }
  return [...byName.values()].map((e) => e.def);
}
