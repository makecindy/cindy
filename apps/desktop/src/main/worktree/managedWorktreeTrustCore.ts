import fs from 'node:fs/promises';
import path from 'node:path';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { decodeStrictUtf8, gitPathOutput } from './gitPathOutput.js';

const MAX_POINTER_BYTES = 4_096;

interface CanonicalPath {
  path: string;
  bytes: Buffer;
}

interface ResolvedPointer {
  rawPath: string;
  realPath: string;
  realBytes: Buffer;
}

interface RegisteredWorktreeAdmin {
  adminDir: string;
  declaredCommonBytes: Buffer;
}

async function strictRealpath(target: string): Promise<CanonicalPath | null> {
  const bytes = await fs.realpath(target, { encoding: 'buffer' });
  const decoded = decodeStrictUtf8(bytes);
  return decoded === null ? null : { path: decoded, bytes };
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
  const nativeReal = await strictRealpath(rawPath);
  if (!nativeReal) return null;
  const lexicalReal = await strictRealpath(path.resolve(baseDir, pointer));
  if (!lexicalReal || !nativeReal.bytes.equals(lexicalReal.bytes)) return null;
  return { rawPath, realPath: nativeReal.path, realBytes: nativeReal.bytes };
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
  const realGitFile = await strictRealpath(gitFile);
  if (!realGitFile) return null;
  const registered = await resolvePointer(admin.realPath, gitdirPointer);
  const rawRegistered = await resolvePointer(admin.rawPath, gitdirPointer);
  if (
    !registered
    || !rawRegistered
    || !registered.realBytes.equals(realGitFile.bytes)
    || !rawRegistered.realBytes.equals(realGitFile.bytes)
  ) {
    return null;
  }
  const commonPointer = await readCommonDirPointer(admin.realPath);
  const declared = await resolvePointer(admin.realPath, commonPointer);
  const rawDeclared = await resolvePointer(admin.rawPath, commonPointer);
  if (!declared || !rawDeclared || !declared.realBytes.equals(rawDeclared.realBytes)) return null;
  return { adminDir: admin.realPath, declaredCommonBytes: declared.realBytes };
}

export async function isManagedWorktreeOfTrustedRepository(
  worktreePath: string,
  readCommonDir: (repo: string) => Promise<string | Buffer | null>,
): Promise<boolean> {
  const baseRepo = getManagedWorktreeBasePath(worktreePath.replace(/\\/g, '/'));
  if (!baseRepo) return false;
  if (!(await strictRealpath(baseRepo).catch(() => null))) return false;
  const admin = await readRegisteredAdmin(worktreePath).catch(() => null);
  if (!admin) return false;
  const rawOutput = await readCommonDir(baseRepo);
  if (rawOutput === null) return false;
  const output = Buffer.isBuffer(rawOutput) ? decodeStrictUtf8(rawOutput) : rawOutput;
  if (output === null || output.includes('\0')) return false;
  const commonDir = await resolvePointer(baseRepo, gitPathOutput(output)).catch(() => null);
  return commonDir !== null
    && Buffer.from(path.dirname(admin.adminDir), 'utf8').equals(
      Buffer.from(path.join(commonDir.realPath, 'worktrees'), 'utf8'),
    )
    && admin.declaredCommonBytes.equals(commonDir.realBytes);
}
