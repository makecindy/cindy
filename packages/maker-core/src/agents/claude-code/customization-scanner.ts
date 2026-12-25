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

export interface ScanClaudeRuntimeSkillsOptions {
  bypassCache?: boolean;
}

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

async function pathAccessible(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

export function __clearClaudeRuntimeSkillsCacheForTests(): void {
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
): Promise<ListCustomizationsResult> {
  let current = await fsp.realpath(workingDir);
  const workingDirs: string[] = [];
  while (true) {
    workingDirs.unshift(current);
    if (await pathAccessible(path.join(current, '.git'))) {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const sources = buildClaudeSources(workingDirs, configDir);
  return sortCustomizations(
    await scanCustomizationSourcesAsync(sources, new Set(['skill', 'command']), {
      includeFiles: false,
    }),
  );
}

export async function scanClaudeRuntimeSkills(
  workingDir: string,
  configDir = path.join(os.homedir(), '.claude'),
  options?: ScanClaudeRuntimeSkillsOptions,
): Promise<ListCustomizationsResult> {
  if (options?.bypassCache) {
    return cloneCustomizationsResult(await scanClaudeRuntimeSkillsUncached(workingDir, configDir));
  }
  const cacheKey = `${normalizeCachePath(workingDir)}\0${normalizeCachePath(configDir)}`;
  const pending = runtimeSkillsInFlight.get(cacheKey);
  if (pending) {
    return cloneCustomizationsResult(await pending);
  }
  const run = scanClaudeRuntimeSkillsUncached(workingDir, configDir);
  runtimeSkillsInFlight.set(cacheKey, run);
  try {
    return cloneCustomizationsResult(await run);
  } finally {
    if (runtimeSkillsInFlight.get(cacheKey) === run) {
      runtimeSkillsInFlight.delete(cacheKey);
    }
  }
}
