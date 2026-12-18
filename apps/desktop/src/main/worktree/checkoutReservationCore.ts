import fs from 'node:fs/promises';
import path from 'node:path';
import { devNull } from 'node:os';
import { gitExec } from './gitExec.js';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { physicalWorktreeKey } from './resourceLock.js';
import type { WorktreeMeta } from './types.js';

function projectDirectories(root: string, subdir: string): string[] {
  const parts = subdir.split('/');
  if (parts.some(part => !part || /[\\:\p{Cc}\p{Cf}]|[. ]$/u.test(part) || /^(?:\.git|git~1)$/i.test(part))) {
    throw new Error('Invalid worktree project directory');
  }
  const directories: string[] = [];
  for (const part of parts) directories.push(path.join(directories.at(-1) ?? root, part));
  return directories;
}

export async function checkProjectDirectory(root: string, subdir: string): Promise<void> {
  for (const directory of projectDirectories(root, subdir)) {
    if (!(await fs.lstat(directory)).isDirectory()) throw new Error('The worktree project directory changed');
  }
}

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
    await fs.lstat(meta.path);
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
  const directories = meta.projectSubdir ? projectDirectories(meta.path, meta.projectSubdir) : [];
  await fs.mkdir(meta.path, { mode: 0o700 });
  const made: string[] = [];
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
    for (const directory of directories) {
      guard();
      await fs.mkdir(directory, { mode: 0o700 });
      made.push(directory);
    }
    guard();
    await fs.writeFile(path.join(meta.path, '.git'), value, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (created) await forgetReservationRef(meta, guard).catch(() => undefined);
    for (const directory of made.reverse()) await fs.rmdir(directory).catch(() => undefined);
    await fs.rmdir(meta.path).catch(() => undefined);
    throw error;
  }
}

export async function checkReservation(meta: WorktreeMeta): Promise<void> {
  await checkPath(meta);
  const file = path.join(meta.path, '.git');
  if (meta.projectSubdir) await checkProjectDirectory(meta.path, meta.projectSubdir);
  const stat = await fs.lstat(file);
  if (!(await fs.lstat(meta.path)).isDirectory() || !stat.isFile() || stat.size > 100 ||
      await fs.readFile(file, 'utf8') !== marker(meta) || !(await reservationRef(meta)).present) {
    throw new Error('The project snapshot reservation changed');
  }
}

export async function releaseCheckout(meta: WorktreeMeta, guard: () => void): Promise<void> {
  await checkReservation(meta);
  const directories = meta.projectSubdir ? projectDirectories(meta.path, meta.projectSubdir) : [];
  const chain = [meta.path, ...directories];
  for (const [index, directory] of chain.entries()) {
    const expected = Number(index === 0) + Number(index < directories.length);
    if ((await fs.readdir(directory)).length !== expected) throw new Error('The reserved directory contains files');
  }
  guard();
  const file = path.join(meta.path, '.git');
  const removed: string[] = [];
  try {
    for (const directory of directories.reverse()) {
      await fs.rmdir(directory);
      removed.push(directory);
    }
    await fs.unlink(file);
    await fs.rmdir(meta.path);
  } catch (error) {
    for (const directory of removed.reverse()) await fs.mkdir(directory, { mode: 0o700 });
    await fs.writeFile(file, marker(meta), { flag: 'wx' }).catch(() => undefined);
    throw error;
  }
}
