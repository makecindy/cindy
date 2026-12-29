import { promises as fs } from 'node:fs';
import path from 'node:path';

export type RepoContainedPathErrorKind = 'missing' | 'outside';

export class RepoContainedPathError extends Error {
  readonly kind: RepoContainedPathErrorKind;

  constructor(kind: RepoContainedPathErrorKind, message: string) {
    super(message);
    this.name = 'RepoContainedPathError';
    this.kind = kind;
  }
}

export interface RepoContainedPathDeps {
  realpath: (filePath: string) => Promise<string>;
}

const defaultDeps: RepoContainedPathDeps = {
  realpath: fs.realpath,
};

export function repoRelativeFsPath(repoRoot: string, gitPath: string): string {
  const pathApi = path.posix.isAbsolute(repoRoot) ? path.posix : path;
  return pathApi.join(repoRoot, ...gitPath.split('/'));
}

export function isPathInside(parent: string, child: string): boolean {
  const pathApi = path.posix.isAbsolute(parent) ? path.posix : path;
  const relative = pathApi.relative(parent, child);
  if (relative === '') return true;
  return relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative);
}

export async function resolveRepoContainedRealPath(
  repoRoot: string,
  gitPath: string,
  depsInput: Partial<RepoContainedPathDeps> = {},
): Promise<{ repoRootReal: string; targetReal: string; candidate: string }> {
  const deps = { ...defaultDeps, ...depsInput };
  const repoRootReal = await deps.realpath(repoRoot);
  const candidate = repoRelativeFsPath(repoRoot, gitPath);
  let targetReal: string;
  try {
    targetReal = await deps.realpath(candidate);
  } catch {
    throw new RepoContainedPathError('missing', 'File does not exist in the working tree');
  }
  if (!isPathInside(repoRootReal, targetReal)) {
    throw new RepoContainedPathError('outside', 'File resolves outside the repository');
  }
  return { repoRootReal, targetReal, candidate };
}
