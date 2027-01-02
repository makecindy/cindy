import fs from 'node:fs/promises';
import path from 'node:path';
import { isReviewSensitiveCredentialPath } from '@cindy/maker-core/sensitive-credential-paths';
import { MANAGED_WORKTREE_DIR_NAMES } from '@cindy/maker-shared/worktree-paths';

export function isSafeProjectSubdir(value: string): boolean {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 2048 || /[\\:\p{Cc}\p{Cf}\uFFFD]/u.test(value)) return false;
  if (value.split('/').some(part => !part || /[. ]$/.test(part) || /^(?:\.git|git~1)$/i.test(part))) return false;
  return !isReviewSensitiveCredentialPath('/' + value);
}

async function physicalPath(value: string): Promise<string> {
  const resolved = path.resolve(value);
  try {
    return await fs.realpath(resolved);
  } catch {
    return resolved;
  }
}

function relativeInside(root: string, target: string): string | null {
  const relative = path.relative(root, target);
  if (relative === '') return '';
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}

function isManagedWorktreePath(relative: string): boolean {
  const first = relative.split('/')[0];
  return MANAGED_WORKTREE_DIR_NAMES.some(name => name === first);
}

type WorktreeRoots = readonly string[] | (() => Promise<readonly string[]>);

export async function relativeProjectSubdir(
  baseRepo: string,
  directory: string | null | undefined,
  worktreeRoots: WorktreeRoots = [],
): Promise<string | undefined> {
  if (typeof directory !== 'string' || !directory || directory.includes('\0') || !path.isAbsolute(directory)) return undefined;
  const target = await physicalPath(directory);
  const direct = relativeInside(await physicalPath(baseRepo), target);
  if (direct && !isManagedWorktreePath(direct) && isSafeProjectSubdir(direct)) return direct;
  if (direct !== null && !isManagedWorktreePath(direct)) return undefined;
  const roots = typeof worktreeRoots === 'function' ? await worktreeRoots() : worktreeRoots;
  for (const root of roots) {
    const relative = relativeInside(await physicalPath(root), target);
    if (relative === null) continue;
    if (relative && !isManagedWorktreePath(relative) && isSafeProjectSubdir(relative)) return relative;
    return undefined;
  }
  return undefined;
}

export function worktreeSubdirPath(worktreePath: string, subdir: string | undefined): string {
  return subdir ? path.join(worktreePath, ...subdir.split('/')) : worktreePath;
}
