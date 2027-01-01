import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pinTransferEntry } from '../../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import { restorePeerWorkspace, type readPeerWorkspace } from '../../../../desktop/src/main/task-migration/peerWorkspaceCore.js';
import { assertDiskCapacity, assertMemoryCapacity } from '../../../../desktop/src/main/task-migration/resources.js';
import { samePersistedDigest } from '../../../../desktop/src/main/restartStableIdentityCore.js';
import { maxRepository, reservedTaskPath, taskGitStamp } from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import { createRecoveryArchive } from '../../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { captureRepository, localRepository, restoreRepository } from './taskRepositoryCore.js';

type Check = () => void;
export const maxProject = 64 * 1024 ** 2;
export const maxWorkspaceArchive = 72 * 1024 ** 2;
function unsupported(): never { throw new Error('MIGRATION_TASK_UNSUPPORTED'); }
function changed(): never { throw new Error('MIGRATION_WORKSPACE_CHANGED'); }
function unknownTarget(): never { throw new Error('MIGRATION_TARGET_UNKNOWN'); }

export function overlap(a: string, b: string) {
  const rel = path.relative(a, b);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function revision(file: string) {
  const s = lstatSync(file, { bigint: true });
  if (!s.ino || !(s.isDirectory() || (s.isFile() && s.nlink === 1n))) unsupported();
  return { dev: s.dev, ino: s.ino, created: s.birthtimeNs, changed: s.ctimeNs, size: s.size, directory: s.isDirectory() };
}

export async function inventoryProject(root: string, check: Check) {
  const initial = revision(root);
  if (!initial.directory) unsupported();
  let bytes = 0;
  const entries = new Map([[root, initial]]);
  const walk = async (dir: string, depth: number) => {
    if (depth > 64) unsupported();
    check();
    for (const name of await fs.readdir(dir)) {
      if (dir === root && name === '.git') continue;
      if (reservedTaskPath(name) || entries.size > 4096) unsupported();
      const file = path.join(dir, name);
      const stat = revision(file);
      if (stat.dev !== initial.dev || !overlap(root, realpathSync.native(file))) unsupported();
      entries.set(file, stat);
      if (stat.directory) await walk(file, depth + 1);
      else if ((bytes += Number(stat.size)) > maxProject) unsupported();
    }
  };
  await walk(root, 0);
  return { entries, bytes };
}

export async function readOwned(file: string, limit: number, check: Check) {
  check();
  const before = revision(file);
  if (before.directory || before.size > limit) unsupported();
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    check();
    const s = await handle.stat({ bigint: true });
    if (!s.isFile() || s.ino !== before.ino || s.dev !== before.dev || s.nlink !== 1n || s.size !== before.size) changed();
    const data = await handle.readFile();
    check();
    if (!isDeepStrictEqual(before, revision(file)) || data.length !== Number(s.size)) changed();
    return data;
  } finally { await handle.close(); }
}

function repositoryBudget(project: string) {
  let bytes = 1024 ** 2, count = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (++count > 4096) changed();
      const file = path.join(dir, name);
      const stat = lstatSync(file, { bigint: true });
      if (stat.isDirectory()) walk(file);
      else bytes += Number(stat.size);
      if (bytes > maxRepository) return;
    }
  };
  walk(path.join(project, '.git'));
  return 3 * Math.min(bytes, maxRepository);
}

export function openTaskProject(projectDir: string, profileDir: string, moving: boolean, check: Check) {
  check();
  const pin = pinTransferEntry(projectDir, true);
  const project = realpathSync.native(projectDir);
  const profile = realpathSync.native(profileDir);
  if (overlap(project, profile) || overlap(profile, project)) unsupported();
  const stamp = localRepository(project);
  if (stamp && !moving) unsupported();
  const verify = () => {
    check();
    pin();
    if (!!stamp !== !!lstatSync(path.join(project, '.git'), { bigint: true, throwIfNoEntry: false })) changed();
    if (!stamp) {
      for (let dir = path.dirname(project); ; dir = path.dirname(dir)) {
        if (lstatSync(path.join(dir, '.git'), { bigint: true, throwIfNoEntry: false })) unsupported();
        if (dir === path.dirname(dir)) break;
      }
    }
  };
  verify();
  return { project, stamp, verify };
}

export async function captureTaskWorkspace(
  opened: ReturnType<typeof openTaskProject>, stage: string, handoffId: string, extraBytes = 0,
) {
  const { project, stamp, verify } = opened;
  const snapshot = await inventoryProject(project, verify);
  verify();
  const budget = extraBytes + 2 * snapshot.bytes + (stamp ? repositoryBudget(project) : 0);
  assertMemoryCapacity(budget);
  await assertDiskCapacity([{ path: stage, bytes: budget }]);
  const guard = pinTransferEntry(stage, true);
  const current = () => { verify(); guard(); };
  const key = randomBytes(32);
  try {
    current();
    const repo = stamp ? await captureRepository(project, stamp, stage, handoffId, current, readOwned) : undefined;
    const archive = await createRecoveryArchive(project, randomUUID(), stage, key, '', randomBytes(12),
      maxProject, [], (files, unsupportedEntries) => {
        current();
        if (unsupportedEntries.length || Object.values(files).some(file => file.kind === 'link')) unsupported();
        return { files, skipped: [] };
      });
    current();
    archive.files = Object.fromEntries(Object.entries(archive.files).map(([file, data]) =>
      [file.split(path.sep).join('/'), data]));
    const workspace = await readOwned(path.join(stage, archive.file), maxWorkspaceArchive, current);
    const checkRepository = () => {
      if (stamp && taskGitStamp(project) !== stamp) changed();
    };
    const confirm = async () => {
      if (!isDeepStrictEqual(snapshot, await inventoryProject(project, verify))) changed();
      checkRepository();
      verify();
    };
    await confirm();
    return {
      description: {
        version: 1 as const, archive, key: key.toString('base64'), unpackedBytes: snapshot.bytes,
        ...(repo && { git: repo.git }),
      },
      workspace, repository: repo?.repository, entries: snapshot.entries.size - 1, confirm, checkRepository,
    };
  } finally {
    key.fill(0);
    guard();
  }
}

export function trackTaskDirectory(dir: string, check: Check) {
  const root = pinTransferEntry(dir, true);
  const owned = new Map<string, { pin(): void; directory: boolean; stamp: { content: string; changed: bigint } }>();
  function stamp(file: string) {
    const s = lstatSync(file, { bigint: true });
    return { content: [s.size, s.mtimeNs].join(':'), changed: s.ctimeNs };
  }
  function capture(file: string, directory: boolean) {
    check();
    root();
    if (!file.startsWith(dir + path.sep) || path.resolve(file) !== file) unknownTarget();
    const prior = owned.get(file);
    if (prior) {
      prior.pin();
      if (!directory && prior.stamp.content !== stamp(file).content) unknownTarget();
    }
    owned.set(file, { directory, pin: pinTransferEntry(file, directory), stamp: stamp(file) });
  }
  function verify() {
    root();
    for (const [file, entry] of owned) {
      entry.pin();
      if (!entry.directory) {
        const now = stamp(file);
        if (entry.stamp.changed !== now.changed || entry.stamp.content !== now.content) unknownTarget();
      }
    }
  }
  function clean(guard: Check = check) {
    for (const [file, entry] of [...owned].reverse()) {
      guard();
      root();
      for (let p = path.dirname(file); p !== dir; p = path.dirname(p)) (owned.get(p) ?? unknownTarget()).pin();
      entry.pin();
      if (entry.directory) rmdirSync(file);
      else {
        const now = stamp(file);
        if (entry.stamp.changed !== now.changed || entry.stamp.content !== now.content) unknownTarget();
        unlinkSync(file);
      }
    }
    guard();
    root();
    rmdirSync(dir);
  }
  return { dir, check: root, capture, clean, verify };
}

function treeSnapshot(dir: string) {
  const root = lstatSync(dir, { bigint: true });
  let stableEligible = process.platform !== 'win32' && root.isDirectory() && root.ino !== 0n && root.birthtimeNs > 0n;
  const entries: Array<{ file: string; strict: string; stable: string }> = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      const file = path.join(current, name);
      const s = lstatSync(file, { bigint: true });
      if (s.dev !== root.dev || s.birthtimeNs <= 0n || !s.ino) stableEligible = false;
      const strict = s.isDirectory()
        ? ['d', s.dev, s.ino].join(':')
        : ['f', s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
      const stable = s.isDirectory()
        ? ['d', s.ino, s.birthtimeNs].join(':')
        : ['f', s.ino, s.birthtimeNs, s.size, s.mtimeNs, s.ctimeNs].join(':');
      entries.push({ file, strict, stable });
      if (s.isDirectory()) walk(file);
    }
  };
  walk(dir);
  entries.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  const legacyDigest = createHash('sha256')
    .update(JSON.stringify(entries.map(({ file, strict }) => [path.relative(dir, file), strict])))
    .digest('hex');
  const stableDigest = stableEligible
    ? createHash('sha256')
        .update(JSON.stringify([
          ['r', root.ino.toString(), root.birthtimeNs.toString()],
          ...entries.map(({ file, stable }) => [path.relative(dir, file), stable]),
        ]))
        .digest('hex')
    : legacyDigest;
  return { entries, legacyDigest, stableDigest };
}

export function taskTreeDigest(dir: string) {
  return treeSnapshot(dir).stableDigest;
}

export function removeTaskTree(dir: string, expected: string, check: Check) {
  check();
  const { entries, legacyDigest, stableDigest } = treeSnapshot(dir);
  if (!samePersistedDigest(stableDigest, legacyDigest, expected)) return false;
  try {
    for (const { file, strict: seen } of entries.reverse()) {
      check();
      const s = lstatSync(file, { bigint: true });
      const now = s.isDirectory() ? ['d', s.dev, s.ino].join(':') : ['f', s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
      if (now !== seen) return false;
      if (s.isDirectory()) rmdirSync(file);
      else unlinkSync(file);
    }
    check();
    rmdirSync(dir);
    return true;
  } catch (error) {
    if (['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

export function createFreshTaskDirectory(parent: string, check: Check) {
  check();
  return trackTaskDirectory(mkdtempSync(path.join(parent, 'project-')), check);
}

export async function restoreTaskWorkspace(
  workspace: ReturnType<typeof readPeerWorkspace>, payload: Buffer, repository: Buffer | undefined,
  handoffId: string, stage: string, target: ReturnType<typeof trackTaskDirectory>, check: Check,
) {
  if (!!workspace.git !== !!repository) unsupported();
  const current = () => { check(); target.check(); };
  current();
  await restorePeerWorkspace(workspace, payload, target.dir, current, target.capture);
  current();
  const stamp = repository && workspace.git
    ? await restoreRepository(stage, repository, workspace.git, handoffId, target.dir, current, readOwned, target.capture)
    : undefined;
  current();
  target.verify();
  if (stamp && taskGitStamp(target.dir) !== stamp) changed();
  return stamp;
}
