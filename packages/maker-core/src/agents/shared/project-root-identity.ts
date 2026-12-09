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

export async function captureProjectRoot(root: string, allowSystemAlias = true): Promise<ProjectRootIdentity> {
  if (!path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw registrationError();
  const absolute = path.resolve(root);
  const alias = process.platform === 'darwin' && /^\/(tmp|var|etc)(?:\/|$)/.exec(absolute);
  const ancestors: string[] = [];
  let physical = absolute;
  if (alias) {
    const systemPath = '/' + alias[1];
    const entry = await lstat(systemPath, { bigint: true });
    if (entry.isSymbolicLink()) {
      if (!allowSystemAlias || await realpath(systemPath) !== '/private' + systemPath) throw registrationError();
      ancestors.push(entry.dev + ':' + entry.ino);
      physical = '/private' + absolute;
    }
  }
  const volume = path.parse(physical).root;
  let current = volume;
  for (const part of ['', ...physical.slice(volume.length).split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    const stat = await lstat(current, { bigint: true });
    if (!stat.isDirectory() || stat.ino === 0n) throw registrationError();
    ancestors.push(stat.dev + ':' + stat.ino);
  }
  const canonical = await realpath(absolute);
  if (path.relative(physical, canonical)) throw registrationError();
  return { path: root, canonical, ancestors };
}

export async function assertProjectRoot(root: ProjectRootIdentity): Promise<void> {
  const now = await captureProjectRoot(root.path).catch(() => { throw registrationError(); });
  if (now.canonical !== root.canonical || now.ancestors.length !== root.ancestors.length
    || now.ancestors.some((id, i) => id !== root.ancestors[i])) throw registrationError();
}
