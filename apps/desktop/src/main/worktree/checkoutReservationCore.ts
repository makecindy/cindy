import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { devNull } from 'node:os';
import { ReservationConflictError } from '@cindy/maker-shared/worktree-paths';
import { gitExec } from './gitExec.js';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { physicalWorktreeKey } from './resourceLock.js';
import type { WorktreeMeta } from './types.js';

function projectSubdirParts(subdir: string): string[] {
  const parts = subdir.split('/');
  if (parts.some(part => !part || /[\\:\p{Cc}\p{Cf}]|[. ]$/u.test(part) || /^(?:\.git|git~1)$/i.test(part))) {
    throw new Error('Invalid worktree project directory');
  }
  return parts;
}

function projectDirectories(root: string, subdir: string): string[] {
  const directories: string[] = [];
  for (const part of projectSubdirParts(subdir)) directories.push(path.join(directories.at(-1) ?? root, part));
  return directories;
}

export async function checkProjectDirectory(root: string, subdir: string): Promise<void> {
  for (const directory of projectDirectories(root, subdir)) {
    if (!(await fs.lstat(directory, { bigint: true })).isDirectory()) throw new Error('The worktree project directory changed');
  }
}

export async function resolveCanonicalProjectSubdir(
  baseRepo: string,
  projectDir: string,
  deps: {
    platform?: NodeJS.Platform;
    realpath?: (target: string) => Promise<string>;
    checkDirectory?: (root: string, subdir: string) => Promise<void>;
  } = {},
): Promise<string | undefined> {
  const platform = deps.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const toSubdir = (root: string, target: string): string => {
    const relative = pathApi.relative(root, target);
    return relative ? relative.split(pathApi.sep).join('/') : '';
  };
  const requestedSubdir = toSubdir(baseRepo, projectDir);
  if (!requestedSubdir) return undefined;
  projectSubdirParts(requestedSubdir);
  const checkDirectory = deps.checkDirectory ?? checkProjectDirectory;
  await checkDirectory(baseRepo, requestedSubdir);
  const realpathFn = deps.realpath ?? ((target: string) => fs.realpath(target));
  const [physicalBase, physicalProject] = await Promise.all([
    realpathFn(baseRepo),
    realpathFn(projectDir),
  ]);
  const canonicalSubdir = toSubdir(physicalBase, physicalProject);
  const normalize = (value: string) => (platform === 'win32' ? value.toLowerCase() : value);
  if (!canonicalSubdir || normalize(canonicalSubdir) !== normalize(requestedSubdir)) {
    throw new Error('The worktree project directory changed');
  }
  projectSubdirParts(canonicalSubdir);
  await checkDirectory(physicalBase, canonicalSubdir);
  return canonicalSubdir;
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
  const stat = await fs.lstat(file, { bigint: true });
  if (!(await fs.lstat(meta.path, { bigint: true })).isDirectory() || !stat.isFile() || stat.size > 100n ||
      await fs.readFile(file, 'utf8') !== marker(meta) || !(await reservationRef(meta)).present) {
    throw new Error('The project snapshot reservation changed');
  }
}

const markerSidecar = '._.git';

async function isAppleDoubleMarkerSidecar(directory: string): Promise<boolean> {
  const sidecar = path.join(directory, markerSidecar);
  if (!(await fs.lstat(sidecar, { bigint: true })).isFile()) return false;
  const handle = await fs.open(sidecar, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return false;
    const header = Buffer.alloc(50);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead !== header.length || header.readUInt32BE(0) !== 0x00051607 ||
        header.readUInt32BE(4) !== 0x00020000 || header.readUInt16BE(24) !== 2) return false;
    const finderInfoOffset = header.readUInt32BE(30);
    const finderInfoLength = header.readUInt32BE(34);
    const resourceForkOffset = header.readUInt32BE(42);
    const resourceForkLength = header.readUInt32BE(46);
    return header.readUInt32BE(26) === 9 && finderInfoOffset === header.length && finderInfoLength >= 32 &&
      header.readUInt32BE(38) === 2 && resourceForkOffset >= finderInfoOffset + finderInfoLength &&
      BigInt(resourceForkOffset + resourceForkLength) <= stat.size;
  } finally {
    await handle.close();
  }
}

type ReservedDirectory = { directory: string; identity: BigIntStats };

async function checkDirectoryChain(meta: WorktreeMeta, pending: ReservedDirectory[]): Promise<void> {
  await checkPath(meta);
  for (const { directory, identity } of pending) {
    const current = await fs.lstat(directory, { bigint: true });
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error('The worktree project directory changed');
    }
  }
}

export async function recoverCheckoutReservation(meta: WorktreeMeta, guard: () => void): Promise<boolean> {
  const subdir = meta.activatingBranch && meta.projectSubdir;
  const root = subdir ? { ...meta, projectSubdir: undefined } : meta;
  if (!(await checkReservation(root).then(() => true, () => false))) return false;
  if (!subdir) return true;

  const chain = [{ directory: meta.path, identity: await fs.lstat(meta.path, { bigint: true }) }];
  for (const directory of projectDirectories(meta.path, subdir)) {
    await checkDirectoryChain(meta, chain);
    const existing = await fs.lstat(directory, { bigint: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!existing) {
      await checkReservation(root);
      await checkDirectoryChain(meta, chain);
      guard();
      await fs.mkdir(directory, { mode: 0o700 });
    }
    const identity = existing ?? await fs.lstat(directory, { bigint: true });
    if (!identity.isDirectory()) throw new Error('The worktree project directory changed');
    chain.push({ directory, identity });
  }
  return true;
}

export async function releaseCheckout(meta: WorktreeMeta, guard: () => void): Promise<void> {
  if (!meta.projectSubdir) return releaseRoot(meta, guard);
  await checkReservation(meta);
  const directories = [meta.path, ...projectDirectories(meta.path, meta.projectSubdir)];
  const pending = await Promise.all(directories.map(async directory => ({
    directory, identity: await fs.lstat(directory, { bigint: true }),
  })));
  const checkRemaining = () => checkDirectoryChain(meta, pending);
  const removed: string[] = [];
  try {
    while (pending.length > 1) {
      await checkRemaining();
      const { directory } = pending[pending.length - 1];
      guard();
      await fs.rmdir(directory);
      pending.pop();
      removed.push(directory);
    }
    await checkRemaining();
    await releaseRoot({ ...meta, projectSubdir: undefined }, guard);
  } catch (error) {
    for (const directory of removed.reverse()) {
      await checkRemaining();
      await fs.mkdir(directory, { mode: 0o700 });
      pending.push({ directory, identity: await fs.lstat(directory, { bigint: true }) });
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') throw new ReservationConflictError();
    throw error;
  }
}

async function releaseRoot(meta: WorktreeMeta, guard: () => void): Promise<void> {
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
  if (entries.length !== 1) {
    if (process.platform !== 'darwin' || entries.length !== 2 ||
        !entries.includes(markerSidecar) || !(await isAppleDoubleMarkerSidecar(meta.path))) {
      throw new ReservationConflictError();
    }
    await checkReservation(meta);
    await checkDirectory();
  }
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
    await checkDirectory().then(async () => {
      if (process.platform === 'darwin' && (await fs.readdir(meta.path)).includes(markerSidecar)) return;
      await fs.writeFile(file, marker(meta), { flag: 'wx', mode: 0o600 });
    }).catch(() => {
      if (error instanceof ReservationConflictError) throw new Error('The project snapshot reservation changed');
    });
    throw error;
  }
}
