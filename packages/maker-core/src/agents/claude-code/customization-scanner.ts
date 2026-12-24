import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  ListCustomizationsOptions,
  ListCustomizationsResult,
} from '../../types/customizations.js';
import {
  scanCustomizationSources,
  scanCustomizationSourcesAsync,
  type SourceDef,
} from '../shared/customization-scanner.js';

type Kind = 'skill' | 'command' | 'agent';
type Scope = 'global' | 'project';

const RUNTIME_SKILLS_CACHE_TTL_MS = 4_000;
const RUNTIME_SKILLS_CACHE_MAX_ENTRIES = 128;

interface CachedRuntimeSkillsEntry {
  result: ListCustomizationsResult;
  expiresAt: number;
  seq: number;
  resolvedWorkingDir: string;
  resolvedConfigDir: string;
  gitBoundaryPath: string | null;
  checkedGitMarkers: string[];
}

export interface ScanClaudeRuntimeSkillsOptions {
  bypassCache?: boolean;
}

let runtimeSkillsScanSeq = 0;

const runtimeSkillsCache = new Map<string, CachedRuntimeSkillsEntry>();
const runtimeSkillsInFlight = new Map<string, Promise<ListCustomizationsResult>>();

function normalizeCachePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cloneCustomizationsResult(result: ListCustomizationsResult): ListCustomizationsResult {
  return {
    items: result.items.map((item) => ({
      ...item,
      ...(item.files ? { files: item.files.map((file) => ({ ...file })) } : {}),
      ...(item.frontmatter ? { frontmatter: { ...item.frontmatter } } : {}),
    })),
    errors: result.errors.map((err) => ({ ...err })),
  };
}

function evictRuntimeSkillsCache(nowMs: number): void {
  for (const [key, entry] of runtimeSkillsCache) {
    if (entry.expiresAt <= nowMs) runtimeSkillsCache.delete(key);
  }
  while (runtimeSkillsCache.size >= RUNTIME_SKILLS_CACHE_MAX_ENTRIES) {
    const oldest = runtimeSkillsCache.keys().next().value;
    if (oldest === undefined) break;
    runtimeSkillsCache.delete(oldest);
  }
}

async function pathAccessible(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function realpathOrResolved(target: string): Promise<string> {
  try {
    return await fsp.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

async function isGitBoundaryStillValid(
  workingDir: string,
  configDir: string,
  entry: CachedRuntimeSkillsEntry,
): Promise<boolean> {
  let currentWorkingDir: string;
  try {
    currentWorkingDir = await fsp.realpath(workingDir);
  } catch {
    return false;
  }
  if (currentWorkingDir !== entry.resolvedWorkingDir) return false;
  if ((await realpathOrResolved(configDir)) !== entry.resolvedConfigDir) return false;
  const accessStates = await Promise.all(
    entry.checkedGitMarkers.map((marker) => pathAccessible(marker)),
  );
  for (let i = 0; i < entry.checkedGitMarkers.length; i += 1) {
    const expectedAccessible = entry.checkedGitMarkers[i] === entry.gitBoundaryPath;
    if (accessStates[i] !== expectedAccessible) return false;
  }
  return true;
}

export function __clearClaudeRuntimeSkillsCacheForTests(): void {
  runtimeSkillsCache.clear();
  runtimeSkillsInFlight.clear();
}

function buildClaudeSources(
  workingDirs: string[],
  configDir = path.join(os.homedir(), '.claude'),
): SourceDef[] {
  const sources: SourceDef[] = [
    { engine: 'claude-code', kind: 'skill',   scope: 'global', dir: path.join(configDir, 'skills') },
    { engine: 'claude-code', kind: 'command', scope: 'global', dir: path.join(configDir, 'commands') },
    { engine: 'claude-code', kind: 'agent',   scope: 'global', dir: path.join(configDir, 'agents') },
  ];
  for (const wd of workingDirs) {
    if (!wd || !path.isAbsolute(wd)) continue;
    sources.push(
      { engine: 'claude-code', kind: 'skill',   scope: 'project', dir: path.join(wd, '.claude', 'skills'),   workingDir: wd },
      { engine: 'claude-code', kind: 'command', scope: 'project', dir: path.join(wd, '.claude', 'commands'), workingDir: wd },
      { engine: 'claude-code', kind: 'agent',   scope: 'project', dir: path.join(wd, '.claude', 'agents'),   workingDir: wd },
    );
  }
  return sources;
}

const SCOPE_ORDER: Record<Scope, number> = { global: 0, project: 1 };
const KIND_ORDER: Record<Kind, number> = { skill: 0, command: 1, agent: 2 };

function sortCustomizations(result: ListCustomizationsResult): ListCustomizationsResult {
  result.items.sort((a, b) => {
    const sa = SCOPE_ORDER[a.scope as Scope] ?? 99;
    const sb = SCOPE_ORDER[b.scope as Scope] ?? 99;
    if (sa !== sb) return sa - sb;
    const ka = KIND_ORDER[a.kind as Kind] ?? 99;
    const kb = KIND_ORDER[b.kind as Kind] ?? 99;
    if (ka !== kb) return ka - kb;
    return a.name.localeCompare(b.name);
  });
  return result;
}

export async function scanClaudeCustomizations(
  opts: ListCustomizationsOptions,
): Promise<ListCustomizationsResult> {
  return scanClaudeCustomizationsAtConfig(opts, path.join(os.homedir(), '.claude'));
}

function scanClaudeCustomizationsAtConfig(
  opts: ListCustomizationsOptions,
  configDir: string,
): ListCustomizationsResult {
  const workingDirs = opts.workingDirs ?? [];
  const kindFilter = opts.kinds && opts.kinds.length > 0 ? new Set(opts.kinds) : null;

  const sources = buildClaudeSources(workingDirs, configDir);
  return sortCustomizations(scanCustomizationSources(sources, kindFilter));
}

async function scanClaudeRuntimeSkillsUncached(
  workingDir: string,
  configDir: string,
): Promise<{
  result: ListCustomizationsResult;
  resolvedWorkingDir: string;
  resolvedConfigDir: string;
  gitBoundaryPath: string | null;
  checkedGitMarkers: string[];
}> {
  const [resolvedWorkingDir, resolvedConfigDir] = await Promise.all([
    fsp.realpath(workingDir),
    realpathOrResolved(configDir),
  ]);
  let current = resolvedWorkingDir;
  const workingDirs: string[] = [];
  const checkedGitMarkers: string[] = [];
  let gitBoundaryPath: string | null = null;
  while (true) {
    workingDirs.unshift(current);
    const marker = path.join(current, '.git');
    checkedGitMarkers.push(marker);
    if (await pathAccessible(marker)) {
      gitBoundaryPath = marker;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const sources = buildClaudeSources(workingDirs, configDir);
  const result = sortCustomizations(
    await scanCustomizationSourcesAsync(sources, new Set(['skill', 'command']), {
      includeFiles: false,
    }),
  );
  return {
    result,
    resolvedWorkingDir,
    resolvedConfigDir,
    gitBoundaryPath,
    checkedGitMarkers,
  };
}

function storeRuntimeSkillsCache(
  cacheKey: string,
  scanSeq: number,
  scanned: Awaited<ReturnType<typeof scanClaudeRuntimeSkillsUncached>>,
): void {
  const completedAt = Date.now();
  evictRuntimeSkillsCache(completedAt);
  const existing = runtimeSkillsCache.get(cacheKey);
  if (existing && existing.seq > scanSeq) return;
  runtimeSkillsCache.set(cacheKey, {
    result: cloneCustomizationsResult(scanned.result),
    expiresAt: completedAt + RUNTIME_SKILLS_CACHE_TTL_MS,
    seq: scanSeq,
    resolvedWorkingDir: scanned.resolvedWorkingDir,
    resolvedConfigDir: scanned.resolvedConfigDir,
    gitBoundaryPath: scanned.gitBoundaryPath,
    checkedGitMarkers: scanned.checkedGitMarkers,
  });
}

export async function scanClaudeRuntimeSkills(
  workingDir: string,
  configDir = path.join(os.homedir(), '.claude'),
  options?: ScanClaudeRuntimeSkillsOptions,
): Promise<ListCustomizationsResult> {
  const cacheKey = `${normalizeCachePath(workingDir)}\0${normalizeCachePath(configDir)}`;
  if (options?.bypassCache) {
    const scanSeq = ++runtimeSkillsScanSeq;
    const scanned = await scanClaudeRuntimeSkillsUncached(workingDir, configDir);
    storeRuntimeSkillsCache(cacheKey, scanSeq, scanned);
    return cloneCustomizationsResult(scanned.result);
  }
  const nowMs = Date.now();
  const cached = runtimeSkillsCache.get(cacheKey);
  if (cached) {
    if (
      cached.expiresAt > nowMs &&
      (await isGitBoundaryStillValid(workingDir, configDir, cached))
    ) {
      runtimeSkillsCache.delete(cacheKey);
      runtimeSkillsCache.set(cacheKey, cached);
      return cloneCustomizationsResult(cached.result);
    }
    runtimeSkillsCache.delete(cacheKey);
  }
  const pending = runtimeSkillsInFlight.get(cacheKey);
  if (pending) {
    return cloneCustomizationsResult(await pending);
  }
  const scanSeq = ++runtimeSkillsScanSeq;
  const run = (async (): Promise<ListCustomizationsResult> => {
    const scanned = await scanClaudeRuntimeSkillsUncached(workingDir, configDir);
    storeRuntimeSkillsCache(cacheKey, scanSeq, scanned);
    return scanned.result;
  })();
  runtimeSkillsInFlight.set(cacheKey, run);
  try {
    return cloneCustomizationsResult(await run);
  } finally {
    if (runtimeSkillsInFlight.get(cacheKey) === run) {
      runtimeSkillsInFlight.delete(cacheKey);
    }
  }
}
