import childProcess from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { simpleGit } from 'simple-git';

const GUARD_FILENAME = 'project-context-lock.db';
const SQLITE_BUSY = 5;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_SOURCE = `const { DatabaseSync } = require('node:sqlite');
try {
  new DatabaseSync(process.argv[1]).exec('BEGIN IMMEDIATE');
  process.exit(1);
} catch (error) {
  process.exit((error.errcode & 0xff) === ${SQLITE_BUSY} ? 0 : 2);
}`;

export interface LockAttempt {
  release: (() => void) | null;
  hint: string;
}

export async function acquireLock(repoRoot: string, lockPath: string): Promise<LockAttempt> {
  const gitDir = path.resolve(repoRoot, (await simpleGit(repoRoot).revparse(['--git-dir'])).trim());
  const guardPath = path.join(gitDir, GUARD_FILENAME);
  const guard = holdGuard(guardPath);
  if (guard === 'busy') return { release: null, hint: '' };

  let release: (() => void) | null = null;
  try {
    const token = randomBytes(16).toString('hex');
    const identity = guard ? guardIdentity(guardPath) : undefined;
    const content = JSON.stringify({ guard: identity, host: digest(hostname()), pid: process.pid, token });
    let created = createLock(gitDir, lockPath, content);
    if (!created && identity && wasLeftUnder(lockPath, identity) && isGuardEnforced(guardPath)) {
      created = removeIfPossible(lockPath) && createLock(gitDir, lockPath, content);
    }
    if (created) {
      release = () => {
        try {
          removeOwnLock(lockPath, content);
        } finally {
          guard?.close();
        }
      };
    }
    return { release, hint: release ? '' : manualRemovalHint(lockPath) };
  } finally {
    if (!release) guard?.close();
  }
}

function holdGuard(guardPath: string): DatabaseSync | 'busy' | null {
  let database: DatabaseSync | undefined;
  try {
    const sqlite = process.getBuiltinModule('node:sqlite');
    database = new sqlite.DatabaseSync(guardPath);
    database.exec('BEGIN IMMEDIATE');
    return database;
  } catch (error) {
    database?.close();
    const { errcode = 0 } = error as { errcode?: number };
    return (errcode & 0xff) === SQLITE_BUSY ? 'busy' : null;
  }
}

function guardIdentity(guardPath: string): string {
  return digest(`${fs.realpathSync.native(guardPath)}:${fs.statSync(guardPath, { bigint: true }).ino}`);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isGuardEnforced(guardPath: string): boolean {
  const probe = childProcess.spawnSync(process.execPath, ['--no-warnings', '-e', PROBE_SOURCE, guardPath], {
    stdio: 'ignore',
    timeout: PROBE_TIMEOUT_MS,
  });
  return probe.status === 0;
}

function wasLeftUnder(lockPath: string, identity: string): boolean {
  try {
    const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { guard?: unknown; host?: unknown } | null;
    return owner?.guard === identity && owner.host === digest(hostname());
  } catch {
    return false;
  }
}

function createLock(gitDir: string, lockPath: string, content: string): boolean {
  const draftPath = path.join(gitDir, `project-context-lock.${randomBytes(16).toString('hex')}.tmp`);
  try {
    writeNewFile(draftPath, content);
    fs.linkSync(draftPath, lockPath);
    return true;
  } catch (error) {
    if (alreadyExists(error)) return false;
    return createInPlace(lockPath, content);
  } finally {
    removeIfPossible(draftPath);
  }
}

function createInPlace(lockPath: string, content: string): boolean {
  try {
    writeNewFile(lockPath, content);
    return true;
  } catch (error) {
    if (alreadyExists(error)) return false;
    throw error;
  }
}

function writeNewFile(filePath: string, content: string): void {
  const handle = fs.openSync(filePath, 'wx');
  let written = false;
  try {
    fs.writeFileSync(handle, content);
    fs.fsyncSync(handle);
    written = true;
  } finally {
    fs.closeSync(handle);
    if (!written) fs.rmSync(filePath, { force: true });
  }
}

function alreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'EEXIST';
}

function removeIfPossible(filePath: string): boolean {
  try {
    fs.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function removeOwnLock(lockPath: string, content: string): void {
  try {
    if (fs.readFileSync(lockPath, 'utf8') === content) fs.unlinkSync(lockPath);
  } catch {
    return;
  }
}

function manualRemovalHint(lockPath: string): string {
  return (
    `Lock file: ${lockPath}. It cannot be cleared automatically. Make sure no other project-context command ` +
    'is running in this repository or a worktree that shares it, then delete that file.'
  );
}
