/**
 * Pi filesystem customization scanner.
 *
 * Pi reads user skills from ~/.agents/skills in Cindy sessions. Project skills
 * live in {cwd}/.pi/skills and in every .agents/skills directory from cwd up to
 * the nearest Git repository root. Project discovery is only a preview until
 * Pi's runtime catalog confirms a skill was loaded.
 */

import fs, { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  AgentCustomization,
  ListCustomizationsOptions,
  ListCustomizationsResult,
} from '../../types/customizations.js';
import {
  scanCustomizationSourcesAsync,
  type CustomizationRealPathCache,
  type SourceDef,
} from '../shared/customization-scanner.js';

function canonicalDirectory(dir: string): string {
  const resolved = path.resolve(dir);
  if (!fs.existsSync(resolved)) return resolved;
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isExistingDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function hasGitMarker(dir: string): boolean {
  try {
    const marker = fs.statSync(path.join(dir, '.git'));
    return marker.isDirectory() || marker.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

function findNearestGitRoot(workingDir: string): string | null {
  let current = canonicalDirectory(workingDir);
  while (true) {
    if (hasGitMarker(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function agentSkillAncestors(workingDir: string): string[] {
  const start = canonicalDirectory(workingDir);
  const repoRoot = findNearestGitRoot(start);
  const result: string[] = [];
  let current = start;

  while (true) {
    result.push(current);
    if (!repoRoot || current === repoRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return result;
}

export function buildPiSources(workingDirs: string[]): SourceDef[] {
  const sources: SourceDef[] = [
    { engine: 'pi', kind: 'skill', scope: 'user', dir: path.join(os.homedir(), '.agents', 'skills') },
  ];
  const seen = new Set<string>();

  for (const input of workingDirs) {
    if (!input || !path.isAbsolute(input) || !isExistingDirectory(input)) continue;
    // Scan through the physical directory so Git-boundary discovery is stable,
    // but preserve the caller's lexical root for project ownership. Two project
    // entries may intentionally refer to the same checkout through different
    // symlink paths and must remain distinguishable to SkillHub.
    const workingDir = path.resolve(input);
    const scanRoot = canonicalDirectory(input);
    const projectBoundary = findNearestGitRoot(scanRoot) ?? scanRoot;
    const addProjectSource = (dir: string): void => {
      const key = `${workingDir}\0${canonicalDirectory(dir)}`;
      if (seen.has(key)) return;
      seen.add(key);
      sources.push({
        engine: 'pi',
        kind: 'skill',
        scope: 'repo',
        dir,
        workingDir,
        runtimeStatus: 'discovered',
        skillContainWithin: projectBoundary,
      });
    };

    addProjectSource(path.join(scanRoot, '.pi', 'skills'));
    for (const ancestor of agentSkillAncestors(scanRoot)) {
      addProjectSource(path.join(ancestor, '.agents', 'skills'));
    }
  }
  return sources;
}

const PI_SCAN_CONCURRENCY = 4;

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

async function canonicalDirectoryAsync(
  dir: string,
  realPathCache: CustomizationRealPathCache,
): Promise<string> {
  const resolved = path.resolve(dir);
  const existing = realPathCache.get(resolved);
  if (existing) return (await existing) ?? resolved;
  const pending = fsp.realpath(resolved).catch(() => null);
  realPathCache.set(resolved, pending);
  return (await pending) ?? resolved;
}

async function isExistingDirectoryAsync(dir: string): Promise<boolean> {
  try {
    return (await fsp.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function hasGitMarkerAsync(dir: string): Promise<boolean> {
  try {
    const marker = await fsp.stat(path.join(dir, '.git'));
    return marker.isDirectory() || marker.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

async function findNearestGitRootAsync(
  workingDir: string,
  realPathCache: CustomizationRealPathCache,
): Promise<string | null> {
  let current = await canonicalDirectoryAsync(workingDir, realPathCache);
  while (true) {
    if (await hasGitMarkerAsync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function agentSkillAncestorsFromRoot(start: string, repoRoot: string | null): string[] {
  const result: string[] = [];
  let current = start;
  while (true) {
    result.push(current);
    if (!repoRoot || current === repoRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return result;
}

async function buildPiSourcesAsync(
  workingDirs: string[],
  realPathCache: CustomizationRealPathCache,
): Promise<SourceDef[]> {
  const sources: SourceDef[] = [
    { engine: 'pi', kind: 'skill', scope: 'user', dir: path.join(os.homedir(), '.agents', 'skills') },
  ];
  const seen = new Set<string>();

  for (const input of workingDirs) {
    if (!input || !path.isAbsolute(input) || !(await isExistingDirectoryAsync(input))) continue;
    const workingDir = path.resolve(input);
    const scanRoot = await canonicalDirectoryAsync(input, realPathCache);
    const repoRoot = await findNearestGitRootAsync(scanRoot, realPathCache);
    const projectBoundary = repoRoot ?? scanRoot;
    const candidateDirs = [
      path.join(scanRoot, '.pi', 'skills'),
      ...agentSkillAncestorsFromRoot(scanRoot, repoRoot).map((ancestor) =>
        path.join(ancestor, '.agents', 'skills'),
      ),
    ];
    // Bound ancestor candidate canonicalization to 4 concurrent realpath lanes (§8.7).
    const canonicalDirs = await mapWithConcurrency(
      candidateDirs,
      PI_SCAN_CONCURRENCY,
      (dir) => canonicalDirectoryAsync(dir, realPathCache),
    );
    for (let i = 0; i < candidateDirs.length; i += 1) {
      const dir = candidateDirs[i]!;
      const key = `${workingDir}\0${canonicalDirs[i]!}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push({
        engine: 'pi',
        kind: 'skill',
        scope: 'repo',
        dir,
        workingDir,
        runtimeStatus: 'discovered',
        skillContainWithin: projectBoundary,
      });
    }
  }
  return sources;
}

async function dedupePiItemsAsync(
  items: AgentCustomization[],
  realPathCache: CustomizationRealPathCache,
): Promise<AgentCustomization[]> {
  // Bound realpath lookups for symlinked user skills to 4 concurrent lanes (§8.4 / §8.7).
  const canonicals = await mapWithConcurrency(
    items,
    PI_SCAN_CONCURRENCY,
    (item) => canonicalDirectoryAsync(item.absolutePath, realPathCache),
  );
  const seen = new Set<string>();
  return items.filter((item, index) => {
    const key = [item.scope, item.workingDir ?? '', canonicals[index]!].join('\0');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function scanPiCustomizations(
  opts: ListCustomizationsOptions,
  scanOptions?: { includeFiles?: boolean },
): Promise<ListCustomizationsResult> {
  if (opts.kinds && opts.kinds.length > 0 && !opts.kinds.includes('skill')) {
    return { items: [], errors: [] };
  }

  const realPathCache: CustomizationRealPathCache = new Map();
  const sources = await buildPiSourcesAsync(opts.workingDirs ?? [], realPathCache);
  const result = await scanCustomizationSourcesAsync(sources, null, {
    includeFiles: scanOptions?.includeFiles ?? true,
    realPathCache,
  });
  result.items = await dedupePiItemsAsync(result.items, realPathCache);
  result.items.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    // 同名时直接项优先：`<root>/<skill>` 比 `<root>/<namespace>/<skill>` 浅，下游
    // mergeCommands 保留名单里靠前的那条。按路径字典序排会把命名空间(bar/foo)排在
    // 前面，面板就显示嵌套项的描述与详情路径，而共享投影 / 远程扫描 / `/learn` 选直接项。
    const depth = (value: string) => value.split(/[\\/]/).length;
    const depthDiff = depth(a.absolutePath) - depth(b.absolutePath);
    if (depthDiff !== 0) return depthDiff;
    return a.absolutePath.localeCompare(b.absolutePath);
  });
  return result;
}
