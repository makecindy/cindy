import fs from 'node:fs/promises';
import path from 'node:path';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { decodeStrictUtf8, gitPathOutput } from './gitPathOutput.js';

const MAX_POINTER_BYTES = 4_096;

interface ResolvedPointer {
  rawPath: string;
  realPath: string;
}

interface RegisteredWorktreeAdmin {
  adminDir: string;
  declaredCommonDir: string;
}

function stripTrailingSeparators(target: string): string {
  const trimmed = target.replace(/[\\/]+$/, '');
  if (!trimmed || /^[a-zA-Z]:$/.test(trimmed)) return target;
  return trimmed;
}

function joinRawPath(baseDir: string, pointer: string): string {
  if (path.isAbsolute(pointer)) return pointer;
  const sep = baseDir.endsWith('/') || baseDir.endsWith('\\') ? '' : path.sep;
  return `${baseDir}${sep}${pointer}`;
}

function countLeadingParentTraversals(pointer: string): number | null {
  if (process.platform === 'win32' && /^[a-zA-Z]:(?![\\/])/.test(pointer)) return null;
  const segments = pointer.split(/[\\/]+/);
  let leadingParents = 0;
  let seenNonParent = path.isAbsolute(pointer);
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (seenNonParent) return null;
      leadingParents += 1;
      continue;
    }
    seenNonParent = true;
  }
  return leadingParents;
}

async function resolvePointer(
  baseDir: string,
  pointer: string,
  requireRealDirectory = false,
): Promise<ResolvedPointer | null> {
  const leadingParents = countLeadingParentTraversals(pointer);
  if (leadingParents === null) return null;
  let current = stripTrailingSeparators(baseDir);
  for (let step = 0; step < leadingParents; step += 1) {
    if (!(await fs.lstat(current)).isDirectory()) return null;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  const rawPath = joinRawPath(baseDir, pointer);
  if (requireRealDirectory && !(await fs.lstat(stripTrailingSeparators(rawPath))).isDirectory()) {
    return null;
  }
  const nativeReal = await fs.realpath(rawPath);
  const lexicalReal = await fs.realpath(path.resolve(baseDir, pointer));
  return nativeReal === lexicalReal ? { rawPath, realPath: nativeReal } : null;
}

async function readPointer(file: string): Promise<string> {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > MAX_POINTER_BYTES) throw new Error('Unexpected worktree pointer');
  const raw = await fs.readFile(file);
  if (raw.length > MAX_POINTER_BYTES) throw new Error('Invalid worktree pointer');
  const decoded = decodeStrictUtf8(raw);
  if (decoded === null) throw new Error('Invalid worktree pointer');
  const value = decoded.replace(/\r?\n$/, '');
  if (!value.trim() || /[\r\n\0]/.test(value)) throw new Error('Invalid worktree pointer');
  return value;
}

async function readCommonDirPointer(adminDir: string): Promise<string> {
  const value = await readPointer(path.join(adminDir, 'commondir'));
  if (value !== value.trim()) throw new Error('Invalid commondir pointer');
  return value;
}

async function readRegisteredAdmin(worktreePath: string): Promise<RegisteredWorktreeAdmin | null> {
  if (!(await fs.lstat(stripTrailingSeparators(worktreePath))).isDirectory()) return null;
  const gitFile = path.join(worktreePath, '.git');
  const pointer = /^gitdir: (.+)$/.exec(await readPointer(gitFile))?.[1];
  if (!pointer || !pointer.trim()) return null;
  const admin = await resolvePointer(worktreePath, pointer, true);
  if (!admin) return null;
  const gitdirPointer = await readPointer(path.join(admin.realPath, 'gitdir'));
  const realGitFile = await fs.realpath(gitFile);
  const registered = await resolvePointer(admin.realPath, gitdirPointer);
  const rawRegistered = await resolvePointer(admin.rawPath, gitdirPointer);
  if (!registered || !rawRegistered || registered.realPath !== realGitFile || rawRegistered.realPath !== realGitFile) {
    return null;
  }
  const commonPointer = await readCommonDirPointer(admin.realPath);
  const declared = await resolvePointer(admin.realPath, commonPointer);
  const rawDeclared = await resolvePointer(admin.rawPath, commonPointer);
  if (!declared || !rawDeclared || declared.realPath !== rawDeclared.realPath) return null;
  return { adminDir: admin.realPath, declaredCommonDir: declared.realPath };
}

export async function isManagedWorktreeOfTrustedRepository(
  worktreePath: string,
  readCommonDir: (repo: string) => Promise<string | Buffer | null>,
): Promise<boolean> {
  const baseRepo = getManagedWorktreeBasePath(worktreePath.replace(/\\/g, '/'));
  if (!baseRepo) return false;
  const admin = await readRegisteredAdmin(worktreePath).catch(() => null);
  if (!admin) return false;
  const rawOutput = await readCommonDir(baseRepo);
  if (rawOutput === null) return false;
  const output = Buffer.isBuffer(rawOutput) ? decodeStrictUtf8(rawOutput) : rawOutput;
  if (output === null || output.includes('\0')) return false;
  const commonDir = await resolvePointer(baseRepo, gitPathOutput(output)).catch(() => null);
  return commonDir !== null
    && path.dirname(admin.adminDir) === path.join(commonDir.realPath, 'worktrees')
    && admin.declaredCommonDir === commonDir.realPath;
}
