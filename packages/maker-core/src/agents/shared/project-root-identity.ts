import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

export interface ProjectRootIdentity {
  path: string;
  canonical: string;
  ancestors: string[];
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

function directoryIdentity(stat: BigIntStats): string {
  if (!stat.isDirectory() || stat.ino === 0n) throw registrationError();
  return stat.dev + ':' + stat.ino;
}

export async function captureProjectRoot(root: string, allowSystemAlias = true): Promise<ProjectRootIdentity> {
  const absolute = resolveProjectPath(root);
  const alias = systemAlias(absolute);
  const ancestors: string[] = [];
  let physical = absolute;
  if (alias) {
    const entry = await lstat(alias, { bigint: true });
    if (entry.isSymbolicLink()) {
      if (!allowSystemAlias || await realpath(alias) !== '/private' + alias) throw registrationError();
      ancestors.push(entry.dev + ':' + entry.ino);
      physical = '/private' + absolute;
    }
  }
  for (const directory of directoryPaths(physical)) {
    ancestors.push(directoryIdentity(await lstat(directory, { bigint: true })));
  }
  const canonical = await realpath(absolute);
  if (path.relative(physical, canonical)) throw registrationError();
  return { path: root, canonical, ancestors };
}

export function captureProjectRootSync(root: string, allowSystemAlias = true): ProjectRootIdentity {
  const absolute = resolveProjectPath(root);
  const alias = systemAlias(absolute);
  const ancestors: string[] = [];
  let physical = absolute;
  if (alias) {
    const entry = lstatSync(alias, { bigint: true });
    if (entry.isSymbolicLink()) {
      if (!allowSystemAlias || realpathSync.native(alias) !== '/private' + alias) throw registrationError();
      ancestors.push(entry.dev + ':' + entry.ino);
      physical = '/private' + absolute;
    }
  }
  for (const directory of directoryPaths(physical)) {
    ancestors.push(directoryIdentity(lstatSync(directory, { bigint: true })));
  }
  const canonical = realpathSync.native(absolute);
  if (path.relative(physical, canonical)) throw registrationError();
  return { path: root, canonical, ancestors };
}

export async function assertProjectRoot(root: ProjectRootIdentity): Promise<void> {
  const now = await captureProjectRoot(root.path).catch(() => { throw registrationError(); });
  if (now.canonical !== root.canonical || now.ancestors.length !== root.ancestors.length
    || now.ancestors.some((id, i) => id !== root.ancestors[i])) throw registrationError();
}

export function assertProjectRootSync(root: ProjectRootIdentity): void {
  const absolute = resolveProjectPath(root.path);
  const alias = systemAlias(absolute);
  let physical = absolute;
  let index = 0;
  if (alias) {
    const entry = lstatSync(alias, { bigint: true });
    if (entry.isSymbolicLink()) {
      if (realpathSync.native(alias) !== '/private' + alias || entry.dev + ':' + entry.ino !== root.ancestors[index++]) {
        throw registrationError();
      }
      physical = '/private' + absolute;
    }
  }
  for (const directory of directoryPaths(physical)) {
    if (directoryIdentity(lstatSync(directory, { bigint: true })) !== root.ancestors[index++]) throw registrationError();
  }
  const canonical = realpathSync.native(absolute);
  if (index !== root.ancestors.length || canonical !== root.canonical || path.relative(physical, canonical)) throw registrationError();
}
