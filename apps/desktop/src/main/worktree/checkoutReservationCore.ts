import fs from 'node:fs/promises';
import path from 'node:path';
import { devNull } from 'node:os';
import { ReservationConflictError } from '@cindy/maker-shared/worktree-paths';
import { gitExec } from './gitExec.js';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { physicalWorktreeKey } from './resourceLock.js';
import type { WorktreeMeta } from './types.js';

function marker(meta: WorktreeMeta): string {
  if (!meta.generation || !/^[0-9a-f-]{36}$/.test(meta.generation) ||
    !meta.pendingCommit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(meta.pendingCommit)) {
    throw new Error('Invalid project snapshot');
  }
  return 'gitdir: .cindy-pending-' + meta.generation + '\n';
}

async function checkPath(meta: WorktreeMeta): Promise<void> {
  const parent = path.join(await physicalWorktreeKey(meta.baseRepo), MANAGED_WORKTREE_DIR_NAME);
  if (path.basename(meta.path) !== meta.name || path.dirname(await physicalWorktreeKey(meta.path)) !== parent ||
      path.join(meta.baseRepo, MANAGED_WORKTREE_DIR_NAME, meta.name) !== meta.path) {
    throw new Error('The reserved project directory changed');
  }
}

function reservationGit(meta: WorktreeMeta, args: string[], guard?: () => void) {
  return gitExec(['--no-replace-objects', '-c', 'core.hooksPath=' + devNull, ...args], meta.baseRepo, {
    assertBeforeSpawn: guard, disableAutoMaintenance: true, disableFsMonitor: true, repairSafeDirectory: false,
    extraEnv: { GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

async function reservationRef(meta: WorktreeMeta, guard?: () => void) {
  marker(meta);
  const ref = 'refs/cindy/pending/' + meta.generation;
  const { stdout } = await reservationGit(meta, ['for-each-ref', '--format=%(refname) %(objectname) %(objecttype) %(symref)', ref], guard);
  if (stdout && stdout.trim() !== ref + ' ' + meta.pendingCommit + ' commit') {
    throw new Error('The reserved project commit changed');
  }
  return { ref, present: !!stdout };
}

export async function forgetReservationRef(meta: WorktreeMeta, guard: () => void): Promise<void> {
  await checkPath(meta);
  const { ref, present } = await reservationRef(meta, guard);
  if (present) await reservationGit(meta, ['update-ref', '--no-deref', '-d', ref, meta.pendingCommit!], guard);
}

export async function isReservationReleased(meta: WorktreeMeta, guard: () => void): Promise<boolean> {
  await checkPath(meta);
  try {
    await fs.lstat(meta.path, { bigint: true });
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return !(await reservationRef(meta, guard)).present;
}

export async function reserveCheckout(meta: WorktreeMeta, guard: () => void): Promise<void> {
  const value = marker(meta);
  await checkPath(meta);
  guard();
  await fs.mkdir(meta.path, { mode: 0o700 });
  let created = false;
  try {
    await checkPath(meta);
    const { ref, present } = await reservationRef(meta, guard);
    if (!present) {
      const commit = meta.pendingCommit!;
      if ((await reservationGit(meta, ['cat-file', '-t', commit], guard)).stdout.trim() !== 'commit') {
        throw new Error('The reserved project requires a commit');
      }
      await reservationGit(meta, ['update-ref', '--no-deref', ref, commit, '0'.repeat(commit.length)], guard);
      created = true;
    }
    guard();
    await fs.writeFile(path.join(meta.path, '.git'), value, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (created) await forgetReservationRef(meta, guard).catch(() => undefined);
    await fs.rmdir(meta.path).catch(() => undefined);
    throw error;
  }
}

export async function checkReservation(meta: WorktreeMeta): Promise<void> {
  await checkPath(meta);
  const file = path.join(meta.path, '.git');
  const stat = await fs.lstat(file, { bigint: true });
  if (!(await fs.lstat(meta.path, { bigint: true })).isDirectory() || !stat.isFile() || stat.size > 100n ||
      await fs.readFile(file, 'utf8') !== marker(meta) || !(await reservationRef(meta)).present) {
    throw new Error('The project snapshot reservation changed');
  }
}

export async function releaseCheckout(meta: WorktreeMeta, guard: () => void): Promise<void> {
  const reserved = await fs.lstat(meta.path, { bigint: true });
  const checkDirectory = async () => {
    await checkPath(meta);
    const current = await fs.lstat(meta.path, { bigint: true });
    if (!current.isDirectory() || current.dev !== reserved.dev || current.ino !== reserved.ino) {
      throw new Error('The reserved project directory changed');
    }
  };
  await checkReservation(meta);
  await checkDirectory();
  const entries = await fs.readdir(meta.path);
  if (!entries.includes('.git')) throw new Error('The project snapshot reservation changed');
  if (entries.length !== 1) throw new ReservationConflictError();
  guard();
  const file = path.join(meta.path, '.git');
  await fs.unlink(file);
  try {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0 && !(await reservationRef(meta, guard)).present) {
        throw new Error('The project snapshot reservation changed');
      }
      await checkDirectory();
      if ((await fs.readdir(meta.path)).length !== 0) throw new ReservationConflictError();
      guard();
      try {
        await fs.rmdir(meta.path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') throw new ReservationConflictError();
        if (process.platform !== 'win32' || attempt >= 3 || (code !== 'EBUSY' && code !== 'EPERM')) throw error;
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  } catch (error) {
    await checkDirectory()
      .then(() => fs.writeFile(file, marker(meta), { flag: 'wx', mode: 0o600 }))
      .catch(() => {
        if (error instanceof ReservationConflictError) throw new Error('The project snapshot reservation changed');
      });
    throw error;
  }
}
