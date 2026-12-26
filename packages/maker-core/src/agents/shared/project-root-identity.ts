import { lstatSync, readdirSync, realpathSync, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export interface ProjectRootIdentity {
  path: string;
  canonical: string;
  ancestors: string[];
}

export interface ProjectRootAssertionOptions {
  allowDeviceDrift?: boolean;
}

function registrationError(): Error {
  return new Error('Project directory changed or is unavailable. Register it again to scan resources.');
}

function resolveProjectPath(root: string): string {
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw registrationError();
  return path.resolve(root);
}

function systemAlias(absolute: string): string | undefined {
  const match = process.platform === 'darwin' && /^\/(tmp|var|etc)(?:\/|$)/.exec(absolute);
  return match ? '/' + match[1] : undefined;
}

function* directoryPaths(physical: string) {
  const volume = path.parse(physical).root;
  let current = volume;
  for (const part of ['', ...physical.slice(volume.length).split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    yield current;
  }
}

function directoryIdentity(stat: BigIntStats, directory: string): string {
  const windowsVolumeRoot = process.platform === 'win32' && /^[a-z]:\\$/i.test(directory) && stat.dev !== 0n;
  if (!stat.isDirectory() || (stat.ino === 0n && !windowsVolumeRoot)) throw registrationError();
  return stat.dev + ':' + stat.ino;
}

function parseAncestorIdentity(value: unknown): { dev: string; ino: string } | null {
  if (typeof value !== 'string') return null;
  const sep = value.indexOf(':');
  if (sep <= 0 || sep === value.length - 1 || value.indexOf(':', sep + 1) !== -1) return null;
  const dev = value.slice(0, sep);
  const ino = value.slice(sep + 1);
  if (!/^-?\d+$/.test(dev) || !/^[1-9]\d*$/.test(ino)) return null;
  return { dev, ino };
}

function ancestorsMatch(
  expected: readonly string[],
  current: readonly string[],
  allowDeviceDrift: boolean,
  hasSystemAlias: boolean,
): boolean {
  if (expected.length === 0 || expected.length !== current.length) return false;
  if (expected.every((id, index) => id === current[index])) return true;
  if (!allowDeviceDrift || process.platform !== 'darwin') return false;
  const oldToNew = new Map<string, string>();
  const newToOld = new Map<string, string>();
  for (let index = 0; index < expected.length; index += 1) {
    const previous = parseAncestorIdentity(expected[index]!);
    const next = parseAncestorIdentity(current[index]!);
    if (!previous || !next) return false;
    if (!(hasSystemAlias && index === 0) && previous.ino !== next.ino) return false;
    const mappedNew = oldToNew.get(previous.dev);
    if (mappedNew !== undefined && mappedNew !== next.dev) return false;
    const mappedOld = newToOld.get(next.dev);
    if (mappedOld !== undefined && mappedOld !== previous.dev) return false;
    oldToNew.set(previous.dev, next.dev);
    newToOld.set(next.dev, previous.dev);
  }
  return true;
}

function isWindowsShortName(segment: string): boolean {
  if (segment.includes(':')) return false;
  const [stem, ext, extra] = segment.split('.');
  return extra === undefined && stem!.length <= 8 && (ext === undefined || (ext.length > 0 && ext.length <= 3))
    && /^[^\\/*?"<>|\s]+~\d+$/.test(stem!);
}

function windowsCanonicalPlan(physical: string, canonical: string, expected: readonly string[]) {
  if (process.platform !== 'win32') return null;
  const physRoot = path.parse(physical).root, canonRoot = path.parse(canonical).root;
  if (physRoot.toLowerCase() !== canonRoot.toLowerCase()) return null;
  const physParts = physical.slice(physRoot.length).split(path.sep).filter(Boolean);
  const canonParts = canonical.slice(canonRoot.length).split(path.sep).filter(Boolean);
  if (physParts.length !== canonParts.length || expected.length !== canonParts.length + 1) return null;
  const steps: Array<{ parent: string; current: string; rawSegment: string; expectedId: string; alias: boolean }> = [];
  let parent = canonRoot;
  for (let i = 0; i < canonParts.length; i += 1) {
    const rawSegment = physParts[i]!, canonSegment = canonParts[i]!, current = path.join(parent, canonSegment);
    const alias = rawSegment.toLowerCase() !== canonSegment.toLowerCase();
    if (alias && !isWindowsShortName(rawSegment)) return null;
    steps.push({ parent, current, rawSegment, expectedId: expected[i + 1]!, alias });
    parent = current;
  }
  return { canonRoot, steps };
}

function collectParentLinks(entries: readonly Dirent[], rawSegment: string): Dirent[] | null {
  const lower = rawSegment.toLowerCase();
  const links: Dirent[] = [];
  for (const entry of entries) {
    if (entry.name.toLowerCase() === lower) return null;
    if (entry.isSymbolicLink()) links.push(entry);
  }
  return links;
}

async function sameWindowsAncestors(physical: string, canonical: string, expected: readonly string[]): Promise<boolean> {
  const plan = windowsCanonicalPlan(physical, canonical, expected);
  if (!plan || directoryIdentity(await lstat(plan.canonRoot, { bigint: true }), plan.canonRoot) !== expected[0]) return false;
  for (const { parent, current, rawSegment, expectedId, alias } of plan.steps) {
    if (directoryIdentity(await lstat(current, { bigint: true }), current) !== expectedId) return false;
    if (!alias) continue;
    let links: Dirent[] | null;
    try { links = collectParentLinks(await readdir(parent, { withFileTypes: true }), rawSegment); } catch { return false; }
    if (!links) return false;
    for (const entry of links) {
      try {
        const link = await lstat(path.join(parent, entry.name), { bigint: true });
        if (!link.isSymbolicLink() && (link.ino === 0n || link.dev + ':' + link.ino === expectedId)) return false;
      } catch { return false; }
    }
  }
  return true;
}

function sameWindowsAncestorsSync(physical: string, canonical: string, expected: readonly string[]): boolean {
  const plan = windowsCanonicalPlan(physical, canonical, expected);
  if (!plan || directoryIdentity(lstatSync(plan.canonRoot, { bigint: true }), plan.canonRoot) !== expected[0]) return false;
  for (const { parent, current, rawSegment, expectedId, alias } of plan.steps) {
    if (directoryIdentity(lstatSync(current, { bigint: true }), current) !== expectedId) return false;
    if (!alias) continue;
    let links: Dirent[] | null;
    try { links = collectParentLinks(readdirSync(parent, { withFileTypes: true }), rawSegment); } catch { return false; }
    if (!links) return false;
    for (const entry of links) {
      try {
        const link = lstatSync(path.join(parent, entry.name), { bigint: true });
        if (!link.isSymbolicLink() && (link.ino === 0n || link.dev + ':' + link.ino === expectedId)) return false;
      } catch { return false; }
    }
  }
  return true;
}

async function captureProjectRootWithMeta(
  root: string,
  allowSystemAlias = true,
): Promise<{ identity: ProjectRootIdentity; hasSystemAlias: boolean }> {
  const absolute = resolveProjectPath(root);
  const alias = systemAlias(absolute);
  const ancestors: string[] = [];
  let physical = absolute;
  let hasSystemAlias = false;
  if (alias) {
    const entry = await lstat(alias, { bigint: true });
    if (entry.isSymbolicLink()) {
      if (!allowSystemAlias || entry.ino === 0n || await realpath(alias) !== '/private' + alias) throw registrationError();
      ancestors.push(entry.dev + ':' + entry.ino);
      physical = '/private' + absolute;
      hasSystemAlias = true;
    }
  }
  for (const directory of directoryPaths(physical)) {
    ancestors.push(directoryIdentity(await lstat(directory, { bigint: true }), directory));
  }
  const canonical = await realpath(absolute);
  if (path.relative(physical, canonical) && !(await sameWindowsAncestors(physical, canonical, ancestors))) {
    throw registrationError();
  }
  return { identity: { path: root, canonical, ancestors }, hasSystemAlias };
}

function captureProjectRootSyncWithMeta(
  root: string,
  allowSystemAlias = true,
): { identity: ProjectRootIdentity; hasSystemAlias: boolean } {
  const absolute = resolveProjectPath(root);
  const alias = systemAlias(absolute);
  const ancestors: string[] = [];
  let physical = absolute;
  let hasSystemAlias = false;
  if (alias) {
    const entry = lstatSync(alias, { bigint: true });
    if (entry.isSymbolicLink()) {
      if (!allowSystemAlias || entry.ino === 0n || realpathSync.native(alias) !== '/private' + alias) throw registrationError();
      ancestors.push(entry.dev + ':' + entry.ino);
      physical = '/private' + absolute;
      hasSystemAlias = true;
    }
  }
  for (const directory of directoryPaths(physical)) {
    ancestors.push(directoryIdentity(lstatSync(directory, { bigint: true }), directory));
  }
  const canonical = realpathSync.native(absolute);
  if (path.relative(physical, canonical) && !sameWindowsAncestorsSync(physical, canonical, ancestors)) {
    throw registrationError();
  }
  return { identity: { path: root, canonical, ancestors }, hasSystemAlias };
}

export function sameProjectRootIdentity(left: ProjectRootIdentity, right: ProjectRootIdentity): boolean {
  return left.path === right.path && left.canonical === right.canonical
    && left.ancestors.length === right.ancestors.length
    && left.ancestors.every((identity, index) => identity === right.ancestors[index]);
}

export async function captureProjectRoot(root: string, allowSystemAlias = true): Promise<ProjectRootIdentity> {
  return (await captureProjectRootWithMeta(root, allowSystemAlias)).identity;
}

async function resolveProjectRoot(root: ProjectRootIdentity, allowDeviceDrift: boolean): Promise<ProjectRootIdentity> {
  if (!Array.isArray(root.ancestors)) throw registrationError();
  const { identity: now, hasSystemAlias } = await captureProjectRootWithMeta(root.path).catch(() => {
    throw registrationError();
  });
  if (now.canonical !== root.canonical || !ancestorsMatch(root.ancestors, now.ancestors, allowDeviceDrift, hasSystemAlias)) {
    throw registrationError();
  }
  return now;
}

function resolveProjectRootSync(root: ProjectRootIdentity, allowDeviceDrift: boolean): ProjectRootIdentity {
  if (!Array.isArray(root.ancestors)) throw registrationError();
  let captured: { identity: ProjectRootIdentity; hasSystemAlias: boolean };
  try {
    captured = captureProjectRootSyncWithMeta(root.path);
  } catch {
    throw registrationError();
  }
  if (
    captured.identity.canonical !== root.canonical
    || !ancestorsMatch(root.ancestors, captured.identity.ancestors, allowDeviceDrift, captured.hasSystemAlias)
  ) {
    throw registrationError();
  }
  return captured.identity;
}

export async function resolvePersistedProjectRoot(root: ProjectRootIdentity): Promise<ProjectRootIdentity> {
  return resolveProjectRoot(root, true);
}

export function resolvePersistedProjectRootSync(root: ProjectRootIdentity): ProjectRootIdentity {
  return resolveProjectRootSync(root, true);
}

export async function assertProjectRoot(root: ProjectRootIdentity, options?: ProjectRootAssertionOptions): Promise<void> {
  await resolveProjectRoot(root, options?.allowDeviceDrift === true);
}

export function assertProjectRootSync(root: ProjectRootIdentity, options?: ProjectRootAssertionOptions): void {
  resolveProjectRootSync(root, options?.allowDeviceDrift === true);
}
