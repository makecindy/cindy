import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

import { localMemoryPathIdentity } from './scope-resolver.js';
import { memoryScopeDirName, type MemoryStorageMeta } from './storage.js';
import { MemoryError } from './types.js';
import { createConsoleLogger } from '../interfaces/logger.js';

const log = createConsoleLogger('memory');
let nextWarning = 0;

export class MemoryScopeDirectoryError extends MemoryError {
  constructor() {
    super('invalid-scope', 'Cannot verify memory directory ownership');
  }
}

function invalidScope(reason = 'owner-mismatch'): MemoryScopeDirectoryError {
  if (Date.now() >= nextWarning) {
    nextWarning = Date.now() + 60_000;
    log.warn('Cannot verify memory directory ownership', { stage: 'read-metadata', reason });
  }
  return new MemoryScopeDirectoryError();
}

function alternateName(scope: string): string {
  return '-local-' + createHash('sha256').update(localMemoryPathIdentity(scope)).digest('hex').slice(0, 32);
}

export function matchesScopeDirectory(name: string, scope: string): boolean {
  const legacy = memoryScopeDirName(scope);
  if (name === legacy || (process.platform === 'win32' && name.toLowerCase() === legacy.toLowerCase())) return true;
  return name.startsWith('-local-') && path.isAbsolute(scope) && name === alternateName(scope);
}

interface ScopeOwner {
  scope: string;
  stat: fs.BigIntStats;
}

function readOwnerFile(dir: string): ScopeOwner | null {
  const directory = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!directory || directory.isFile()) return null;
  if (!directory.isDirectory()) throw invalidScope('not-directory');
  const file = path.join(dir, 'meta.json');
  let stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (!entries.some(entry => entry.name === 'meta.json')) {
      if (entries.some(entry => !entry.isDirectory() && (entry.name.endsWith('.md') || entry.name === 'fts.db'))) {
        throw invalidScope('metadata-missing');
      }
      return null;
    }
    stat = fs.lstatSync(file, { bigint: true });
  }
  if (!stat.isFile() || stat.size > 16n * 1024n) throw invalidScope('metadata-invalid');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) throw invalidScope();
    const bytes = Buffer.alloc(Number(opened.size));
    if (fs.readSync(fd, bytes) !== bytes.length) throw invalidScope();
    const meta: unknown = JSON.parse(bytes.toString('utf8'));
    if (meta && typeof meta === 'object' && 'absPath' in meta && typeof meta.absPath === 'string' && meta.absPath) {
      return { scope: meta.absPath, stat: opened };
    }
  } finally {
    fs.closeSync(fd);
  }
  throw invalidScope('missing-path');
}

function ownerRecord(dir: string): ScopeOwner | null {
  try {
    return readOwnerFile(dir);
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    throw invalidScope(error instanceof SyntaxError ? 'invalid-json' : 'read-failed');
  }
}

export function readScopeOwner(dir: string): string | null {
  return ownerRecord(dir)?.scope ?? null;
}

function inspectDirectory(memoryRoot: string, scope: string): { dir: string; owned: boolean } {
  const name = memoryScopeDirName(scope);
  if (name === '.' || name === '..') throw invalidScope();
  if (fs.lstatSync(memoryRoot, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) throw invalidScope('linked-root');
  const owner = localMemoryPathIdentity(scope);
  const legacy = path.join(memoryRoot, name);
  const alternate = path.isAbsolute(scope) ? path.join(memoryRoot, alternateName(scope)) : null;
  if (alternate) {
    const existing = readScopeOwner(alternate);
    if (existing !== null) {
      if (localMemoryPathIdentity(existing) !== owner) throw invalidScope();
      return { dir: alternate, owned: true };
    }
  }
  const original = readScopeOwner(legacy);
  if (original === null) return { dir: !name && alternate ? alternate : legacy, owned: false };
  if (localMemoryPathIdentity(original) === owner) return { dir: legacy, owned: true };
  if (!alternate) throw invalidScope();
  return { dir: alternate, owned: false };
}

export function bindScopeOwner(dir: string, scope: string): () => boolean {
  const initial = ownerRecord(dir);
  if (!initial || localMemoryPathIdentity(initial.scope) !== localMemoryPathIdentity(scope)) throw invalidScope();
  return () => {
    try {
      const current = ownerRecord(dir);
      return current?.scope === initial.scope && current.stat.dev === initial.stat.dev
        && current.stat.ino === initial.stat.ino && current.stat.birthtimeNs === initial.stat.birthtimeNs;
    } catch (error) {
      if (error instanceof MemoryError) return false;
      throw error;
    }
  };
}

export interface MemoryScopeDirectory {
  dir: string;
  isCurrent: () => boolean;
}

export function findMemoryScopeDirectory(memoryRoot: string, scope: string): MemoryScopeDirectory | null {
  const dir = findMemoryScopePath(memoryRoot, scope);
  return dir ? { dir, isCurrent: bindScopeOwner(dir, scope) } : null;
}

export function findMemoryScopePath(memoryRoot: string, scope: string): string | null {
  const { dir, owned } = inspectDirectory(memoryRoot, scope);
  return owned ? dir : null;
}

export function claimMemoryScopeDirectory(
  memoryRoot: string,
  scope: string,
  admit?: (directory: string, opening: boolean) => void,
): string {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { dir } = inspectDirectory(memoryRoot, scope);
    admit?.(dir, true);
    fs.mkdirSync(dir, { recursive: true });
    const owner = readScopeOwner(dir);
    if (owner !== null) {
      if (localMemoryPathIdentity(owner) === localMemoryPathIdentity(scope)) return dir;
      continue;
    }
    const now = new Date().toISOString();
    const meta: MemoryStorageMeta = { absPath: scope, createdAt: now, lastUsedAt: now };
    const staged = path.join(memoryRoot, '.memory-' + randomUUID() + '.tmp');
    fs.writeFileSync(staged, JSON.stringify(meta, null, 2), { flag: 'wx', mode: 0o600 });
    try {
      publishExclusive(staged, path.join(dir, 'meta.json'));
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const winner = readScopeOwner(dir);
      if (winner && localMemoryPathIdentity(winner) === localMemoryPathIdentity(scope)) return dir;
    } finally {
      fs.rmSync(staged, { force: true });
    }
  }
  throw invalidScope();
}

export function publishExclusive(staged: string, target: string): void {
  try {
    fs.linkSync(staged, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOTSUP' && code !== 'EPERM' && code !== 'ENOSYS') throw error;
    fs.copyFileSync(staged, target, fs.constants.COPYFILE_EXCL);
  }
}
