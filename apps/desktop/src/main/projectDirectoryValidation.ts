import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProjectDirectory } from '@cindy/maker-shared/project-alias-sync';
import { throwIpcError } from './utils/ipcValidate.js';

type RemoteDirectoryProbe = (host: string, directory: string) => Promise<string>;
let remoteProbe: RemoteDirectoryProbe | undefined;
export function configureProjectDirectoryProbe(probe: RemoteDirectoryProbe): void {
  remoteProbe = probe;
}

export function sameProjectDirectory(a: string, b: string, remote = false): boolean {
  return (remote ? path.posix : path).relative(a, b) === '';
}

export function requireCanonicalProjectDirectory(
  requested: string,
  actual: string,
  remote = false,
): void {
  if (!sameProjectDirectory(requested, actual, remote))
    throwIpcError(
      'WRITABLE_DIRECTORY_TARGET_CHANGED',
      `Select or submit the actual directory: ${actual}`,
    );
}

export interface SkippedProjectDirectory {
  path: string;
  access: ProjectDirectory['access'];
  code: string;
}

export interface RuntimeProjectDirectoryValidation {
  directories: ProjectDirectory[];
  skipped: SkippedProjectDirectory[];
}

type DirectoryResolution =
  | { status: 'resolved'; resolved: string }
  | { status: 'missing'; code: string };

function missingDirectoryErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? code : null;
}

async function hasRedirectedPathComponent(directory: string): Promise<boolean> {
  let current = path.resolve(directory);
  for (;;) {
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return true;
      if (stat.isDirectory()) {
        const real = await fs.realpath(current);
        return !sameProjectDirectory(current, real, false);
      }
    } catch (error) {
      if (!missingDirectoryErrorCode(error)) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

async function resolveDirectory(
  host: string | null,
  directory: string,
  allowMissing = false,
): Promise<DirectoryResolution> {
  const paths = host ? path.posix : path;
  if (!paths.isAbsolute(directory) || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(directory))
    throwIpcError('INVALID_PARAMS', 'Invalid project directory path');
  let resolved: string;
  if (host) {
    if (!remoteProbe) throwIpcError('UNSUPPORTED_CAPABILITY', 'SSH directory access unavailable');
    try {
      resolved = await remoteProbe(host, directory);
    } catch (error) {
      const code = allowMissing ? missingDirectoryErrorCode(error) : null;
      if (code) return { status: 'missing', code };
      throw error;
    }
  } else {
    try {
      resolved = await fs.realpath(directory);
    } catch (error) {
      const code = allowMissing ? missingDirectoryErrorCode(error) : null;
      if (code) {
        if (await hasRedirectedPathComponent(directory))
          throwIpcError(
            'WRITABLE_DIRECTORY_TARGET_CHANGED',
            'Project directory target changed',
          );
        return { status: 'missing', code };
      }
      throw error;
    }
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch (error) {
      const code = allowMissing ? missingDirectoryErrorCode(error) : null;
      if (code && sameProjectDirectory(directory, resolved, false))
        return { status: 'missing', code };
      throw error;
    }
    if (!stat.isDirectory())
      throwIpcError('INVALID_PARAMS', 'Not a directory');
  }
  if (
    !paths.isAbsolute(resolved) ||
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(resolved) ||
    resolved !== resolved.trim()
  )
    throwIpcError('INVALID_PARAMS', 'Invalid resolved project directory');
  return { status: 'resolved', resolved };
}

export function assertDisjointProjectPaths(selections: readonly string[][], remote: boolean): void {
  const paths = remote ? path.posix : path;
  const contains = (parent: string, child: string) => {
    const relative = paths.relative(parent, child);
    return (
      !relative ||
      (!paths.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${paths.sep}`))
    );
  };
  const seen: string[] = [];
  for (const paths of selections) {
    if (paths.some((p) => seen.some((q) => contains(p, q) || contains(q, p))))
      throwIpcError('INVALID_PARAMS', 'Project directories must not overlap');
    seen.push(...paths);
  }
}

async function validateProjectDirectoriesInternal(
  projectKey: string,
  directories: readonly ProjectDirectory[],
  options: { confirmResolved: boolean; skipMissing: boolean },
): Promise<RuntimeProjectDirectoryValidation> {
  if (!directories.length) return { directories: [], skipped: [] };
  const remote = projectKey.startsWith('remote:');
  const separator = remote ? projectKey.indexOf(':', 7) : -1;
  const host = remote ? decodeURIComponent(projectKey.slice(7, separator)) : null;
  const root = remote ? projectKey.slice(separator + 1) : projectKey.slice(6);
  const rootOutcome = root ? await resolveDirectory(host, root, false) : null;
  const selections = root && rootOutcome?.status === 'resolved' ? [[root, rootOutcome.resolved]] : [];
  const result: ProjectDirectory[] = [];
  const requested: ProjectDirectory[] = [];
  const skipped: SkippedProjectDirectory[] = [];
  for (const directory of directories) {
    const outcome = await resolveDirectory(host, directory.path, options.skipMissing);
    if (outcome.status === 'missing') {
      selections.push([directory.path]);
      skipped.push({ path: directory.path, access: directory.access, code: outcome.code });
      continue;
    }
    selections.push([directory.path, outcome.resolved]);
    requested.push(directory);
    result.push({ path: outcome.resolved, access: directory.access });
  }
  assertDisjointProjectPaths(selections, remote);
  if (!options.confirmResolved)
    result.forEach((item, i) =>
      requireCanonicalProjectDirectory(requested[i]!.path, item.path, remote),
    );
  return { directories: result, skipped };
}

export async function validateProjectDirectories(
  projectKey: string,
  directories: readonly ProjectDirectory[],
  confirmResolved = false,
): Promise<ProjectDirectory[]> {
  return (
    await validateProjectDirectoriesInternal(projectKey, directories, {
      confirmResolved,
      skipMissing: false,
    })
  ).directories;
}

export async function validateProjectDirectoriesForRuntime(
  projectKey: string,
  directories: readonly ProjectDirectory[],
): Promise<RuntimeProjectDirectoryValidation> {
  return validateProjectDirectoriesInternal(projectKey, directories, {
    confirmResolved: false,
    skipMissing: true,
  });
}
