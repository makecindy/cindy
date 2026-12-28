import fs from 'node:fs/promises';
import path from 'node:path';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { gitPathOutput } from './gitPathOutput.js';

const MAX_POINTER_BYTES = 4_096;

async function readPointer(file: string): Promise<string> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) throw new Error('Unexpected worktree pointer');
  return (await fs.readFile(file, 'utf8')).replace(/\r?\n$/, '');
}

async function readRegisteredAdminDir(worktreePath: string): Promise<string | null> {
  const gitFile = path.join(worktreePath, '.git');
  const pointer = /^gitdir: (.+)$/.exec(await readPointer(gitFile))?.[1];
  if (!pointer) return null;
  const adminDir = await fs.realpath(path.resolve(worktreePath, pointer));
  const registered = path.resolve(adminDir, await readPointer(path.join(adminDir, 'gitdir')));
  return await fs.realpath(registered) === await fs.realpath(gitFile) ? adminDir : null;
}

export async function isManagedWorktreeOfTrustedRepository(
  worktreePath: string,
  readCommonDir: (repo: string) => Promise<string | null>,
): Promise<boolean> {
  const baseRepo = getManagedWorktreeBasePath(worktreePath.replace(/\\/g, '/'));
  if (!baseRepo) return false;
  const adminDir = await readRegisteredAdminDir(worktreePath).catch(() => null);
  if (!adminDir) return false;
  const output = await readCommonDir(baseRepo);
  if (output === null) return false;
  const commonDir = await fs.realpath(path.resolve(baseRepo, gitPathOutput(output))).catch(() => null);
  return commonDir !== null && path.dirname(adminDir) === path.join(commonDir, 'worktrees');
}
