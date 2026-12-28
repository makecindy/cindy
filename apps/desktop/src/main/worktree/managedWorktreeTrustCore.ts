import fs from 'node:fs/promises';
import path from 'node:path';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { gitPathOutput } from './gitPathOutput.js';

const MAX_POINTER_BYTES = 4_096;

interface RegisteredWorktreeAdmin {
  adminDir: string;
  declaredCommonDir: string;
  lexicalCommonDir: string;
}

async function readPointer(file: string): Promise<string> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) throw new Error('Unexpected worktree pointer');
  const value = (await fs.readFile(file, 'utf8')).replace(/\r?\n$/, '');
  if (!value.trim() || /[\r\n\0]/.test(value)) throw new Error('Invalid worktree pointer');
  return value;
}

async function readCommonDirPointer(adminDir: string): Promise<string> {
  const value = await readPointer(path.join(adminDir, 'commondir'));
  if (value !== value.trim()) throw new Error('Invalid commondir pointer');
  return value;
}

async function readRegisteredAdmin(worktreePath: string): Promise<RegisteredWorktreeAdmin | null> {
  const gitFile = path.join(worktreePath, '.git');
  const pointer = /^gitdir: (.+)$/.exec(await readPointer(gitFile))?.[1];
  if (!pointer || !pointer.trim()) return null;
  const resolvedAdminDir = path.resolve(worktreePath, pointer);
  if (!(await fs.lstat(resolvedAdminDir)).isDirectory()) return null;
  const adminDir = await fs.realpath(resolvedAdminDir);
  const registered = path.resolve(adminDir, await readPointer(path.join(adminDir, 'gitdir')));
  if (await fs.realpath(registered) !== await fs.realpath(gitFile)) return null;
  const commonPointer = await readCommonDirPointer(adminDir);
  const declaredCommonDir = await fs.realpath(path.resolve(adminDir, commonPointer));
  const lexicalCommonDir = await fs.realpath(path.resolve(resolvedAdminDir, commonPointer));
  return { adminDir, declaredCommonDir, lexicalCommonDir };
}

export async function isManagedWorktreeOfTrustedRepository(
  worktreePath: string,
  readCommonDir: (repo: string) => Promise<string | null>,
): Promise<boolean> {
  const baseRepo = getManagedWorktreeBasePath(worktreePath.replace(/\\/g, '/'));
  if (!baseRepo) return false;
  const admin = await readRegisteredAdmin(worktreePath).catch(() => null);
  if (!admin) return false;
  const output = await readCommonDir(baseRepo);
  if (output === null) return false;
  const commonDir = await fs.realpath(path.resolve(baseRepo, gitPathOutput(output))).catch(() => null);
  return commonDir !== null
    && path.dirname(admin.adminDir) === path.join(commonDir, 'worktrees')
    && admin.declaredCommonDir === commonDir
    && admin.lexicalCommonDir === commonDir;
}
