import {
  HOOK_CHAT_WORKSPACE_ALIAS,
  HOOK_WORKSPACE_ALIAS_RE,
} from '../../shared/hookControlIpc.js';
import { projectKeyComparisonKey } from '../../shared/projectKeys.js';

export interface ProjectCatalogEntry {
  path: string;
  name: string;
  lastUsedAtMs?: number;
}

export interface ProjectWorkspaceRename {
  from: string;
  to: string;
}

export interface ProjectRemovalChange {
  directory: string;
  removed: boolean;
}

export interface ProjectWorkspacePlan {
  workspaces: Record<string, string>;
  retired: Record<string, string>;
  removed: Record<string, string>;
  renames: ProjectWorkspaceRename[];
  changed: boolean;
  mappingChanged: boolean;
}

const MAX_NAME_CODE_POINTS = 32;
const SERVER_PICKER_WINDOW = 24;
const RESERVED_NAMES = new Set([
  HOOK_CHAT_WORKSPACE_ALIAS,
  '__proto__',
  'prototype',
  'constructor',
]);

function truncate(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('').trim();
}

export function projectWorkspaceBaseName(name: string): string {
  let value = name
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\/+/, '');
  if (/^[A-Za-z]:\//.test(value) || /^file:/i.test(value)) value = value.replace(/:/g, ' ');
  value = truncate(value.replace(/\s+/g, ' '), MAX_NAME_CODE_POINTS);
  return value || 'project';
}

function parentSegment(directory: string): string | null {
  const segments = directory.split(/[\\/]/).filter(Boolean);
  return segments.length >= 2 ? (segments[segments.length - 2] ?? null) : null;
}

function isUsableName(name: string): boolean {
  return HOOK_WORKSPACE_ALIAS_RE.test(name) && !RESERVED_NAMES.has(name);
}

function isIndexKey(name: string): boolean {
  return /^(0|[1-9]\d*)$/.test(name);
}

function withParent(project: ProjectCatalogEntry, base: string): string | null {
  const parent = parentSegment(project.path);
  if (!parent) return null;
  const candidate = `${projectWorkspaceBaseName(parent)}/${base}`;
  return Array.from(candidate).length <= MAX_NAME_CODE_POINTS && isUsableName(candidate)
    ? candidate
    : null;
}

function numbered(base: string, index: number): string {
  const suffix = ` ${index}`;
  return `${truncate(base, MAX_NAME_CODE_POINTS - suffix.length)}${suffix}`;
}

function stillFits(alias: string, project: ProjectCatalogEntry, base: string): boolean {
  if (alias === base || alias === withParent(project, base)) return true;
  const match = /^(.*) (\d+)$/.exec(alias);
  return match !== null && Number(match[2]) >= 2 && numbered(base, Number(match[2])) === alias;
}

function pickName(
  project: ProjectCatalogEntry,
  base: string,
  isFree: (name: string) => boolean,
): string {
  if (isUsableName(base) && !isIndexKey(base) && isFree(base)) return base;
  const parent = withParent(project, base);
  if (parent !== null && isFree(parent)) return parent;
  for (let index = 2; ; index += 1) {
    const candidate = numbered(base, index);
    if (isUsableName(candidate) && isFree(candidate)) return candidate;
  }
}

function sameRecord(a: Record<string, string>, b: Record<string, string>, ordered: boolean): boolean {
  const left = Object.entries(a);
  const right = Object.entries(b);
  if (left.length !== right.length) return false;
  if (ordered) return left.every(([key, value], index) => right[index]?.[0] === key && right[index]?.[1] === value);
  return left.every(([key, value]) => Object.hasOwn(b, key) && b[key] === value);
}

export function planProjectWorkspaces(input: {
  current: Readonly<Record<string, string>>;
  retired: Readonly<Record<string, string>>;
  projects: readonly ProjectCatalogEntry[];
  removed?: Readonly<Record<string, string>>;
  change?: ProjectRemovalChange;
  isRegistered?: (directory: string) => boolean;
  platform?: NodeJS.Platform;
}): ProjectWorkspacePlan {
  const platform = input.platform ?? process.platform;
  const keyOf = (directory: string): string =>
    projectKeyComparisonKey(`local:${directory}`, platform) ?? directory;

  const previouslyRemoved = Object.entries(input.removed ?? {});
  const changedKey = input.change ? keyOf(input.change.directory) : null;
  const registeredKeys = new Set(input.projects.map((project) => keyOf(project.path)));
  const removed: Record<string, string> = {};
  const removedKeys = new Set<string>();
  const markRemoved = (alias: string, directory: string): void => {
    const key = keyOf(directory);
    if (removedKeys.has(key) || !isUsableName(alias)) return;
    removedKeys.add(key);
    removed[alias] = directory;
  };
  for (const [alias, directory] of previouslyRemoved) {
    const key = keyOf(directory);
    if (key === changedKey && !input.change!.removed) continue;
    if (registeredKeys.has(key) || input.isRegistered?.(directory)) markRemoved(alias, directory);
  }
  if (input.change?.removed) {
    for (const [alias, directory] of Object.entries(input.current)) {
      if (keyOf(directory) === changedKey) markRemoved(alias, directory);
    }
  }
  const known = [
    ...Object.entries(input.current),
    ...previouslyRemoved.filter(([, directory]) => !removedKeys.has(keyOf(directory))),
  ];

  const projects: ProjectCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const project of input.projects) {
    const key = keyOf(project.path);
    if (seen.has(key) || removedKeys.has(key)) continue;
    seen.add(key);
    projects.push(project);
  }

  const currentAliasByKey = new Map<string, string>();
  for (const [alias, directory] of known) {
    const key = keyOf(directory);
    if (!currentAliasByKey.has(key)) currentAliasByKey.set(key, alias);
  }

  const catalogKeys = new Set(projects.map((project) => keyOf(project.path)));
  const ownerOfName = new Map<string, string>();
  for (const [alias, directory] of [...Object.entries(input.retired), ...known]) {
    const key = keyOf(directory);
    if (catalogKeys.has(key)) ownerOfName.set(alias, key);
  }
  for (const [alias, directory] of Object.entries(removed)) ownerOfName.set(alias, keyOf(directory));

  const bases = projects.map((project) => projectWorkspaceBaseName(project.name));
  const assigned = new Map<number, string>();
  const taken = new Set<string>();
  const isFreeFor = (projectKey: string) => (name: string): boolean =>
    !taken.has(name) && (ownerOfName.get(name) ?? projectKey) === projectKey;
  projects.forEach((project, index) => {
    const existing = currentAliasByKey.get(keyOf(project.path));
    if (
      existing !== undefined &&
      isUsableName(existing) &&
      !isIndexKey(existing) &&
      !taken.has(existing) &&
      stillFits(existing, project, bases[index]!)
    ) {
      assigned.set(index, existing);
      taken.add(existing);
    }
  });
  projects.forEach((project, index) => {
    if (assigned.has(index)) return;
    const name = pickName(project, bases[index]!, isFreeFor(keyOf(project.path)));
    assigned.set(index, name);
    taken.add(name);
  });
  const nameByKey = new Map(projects.map((project, index) => [keyOf(project.path), assigned.get(index)!] as const));
  const renames: ProjectWorkspaceRename[] = [];
  for (const [alias, directory] of known) {
    const name = nameByKey.get(keyOf(directory));
    if (name !== undefined && name !== alias) renames.push({ from: alias, to: name });
  }

  const workspaces: Record<string, string> = {};
  projects.forEach((project, index) => {
    workspaces[assigned.get(index)!] = project.path;
  });

  const pathByKey = new Map(projects.map((project) => [keyOf(project.path), project.path] as const));
  const retiredEntries: Array<[string, string]> = [];
  const pushRetired = (alias: string, directory: string): void => {
    const current = pathByKey.get(keyOf(directory));
    if (current === undefined || Object.hasOwn(workspaces, alias) || !isUsableName(alias)) return;
    const at = retiredEntries.findIndex(([name]) => name === alias);
    if (at !== -1) retiredEntries.splice(at, 1);
    retiredEntries.push([alias, current]);
  };
  for (const [alias, directory] of Object.entries(input.retired)) pushRetired(alias, directory);
  for (const [alias, directory] of known) pushRetired(alias, directory);
  const retired: Record<string, string> = {};
  for (const [alias, directory] of retiredEntries) retired[alias] = directory;

  const shown = (record: Readonly<Record<string, string>>): string =>
    Object.keys(record).slice(0, SERVER_PICKER_WINDOW).sort().join('\n');
  const mappingChanged =
    !sameRecord(workspaces, input.current, false) || shown(workspaces) !== shown(input.current);
  return {
    workspaces,
    retired,
    removed,
    renames,
    changed:
      !sameRecord(workspaces, input.current, true) ||
      !sameRecord(retired, input.retired, false) ||
      !sameRecord(removed, input.removed ?? {}, false),
    mappingChanged,
  };
}

export function lookupWorkspaces(
  workspaces: Readonly<Record<string, string>>,
  retired: Readonly<Record<string, string>>,
): Record<string, string> {
  const lookup: Record<string, string> = { ...workspaces };
  for (const [alias, directory] of Object.entries(retired)) {
    if (!Object.hasOwn(lookup, alias)) lookup[alias] = directory;
  }
  return lookup;
}

export function retiredAliasPairs(
  workspaces: Readonly<Record<string, string>>,
  retired: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): ProjectWorkspaceRename[] {
  const keyOf = (directory: string): string =>
    projectKeyComparisonKey(`local:${directory}`, platform) ?? directory;
  const currentByKey = new Map(
    Object.entries(workspaces).map(([alias, directory]) => [keyOf(directory), alias] as const),
  );
  const pairs: ProjectWorkspaceRename[] = [];
  for (const [alias, directory] of Object.entries(retired)) {
    const to = currentByKey.get(keyOf(directory));
    if (to !== undefined && to !== alias) pairs.push({ from: alias, to });
  }
  return pairs;
}

interface ProjectNameHolders {
  workspaces: Readonly<Record<string, string>>;
  retired: Readonly<Record<string, string>>;
  removed?: Readonly<Record<string, string>>;
}

export function releasedProjectNames(
  before: ProjectNameHolders,
  after: ProjectNameHolders,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const keyOf = (directory: string): string =>
    projectKeyComparisonKey(`local:${directory}`, platform) ?? directory;
  const previous = lookupWorkspaces(before.workspaces, { ...before.retired, ...before.removed });
  const next = lookupWorkspaces(after.workspaces, { ...after.retired, ...after.removed });
  return Object.entries(previous)
    .filter(([name, directory]) => !Object.hasOwn(next, name) || keyOf(next[name]!) !== keyOf(directory))
    .map(([name]) => name);
}
