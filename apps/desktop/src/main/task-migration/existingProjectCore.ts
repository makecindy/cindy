import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { taskProjectRegistration } from '../localDb/taskProjectRegistrationCore.js';
import { samePersistedDigest, samePersistedIdentity } from '../restartStableIdentityCore.js';
import type { IncomingMigration } from './journal.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { pinDirectory } from '../utils/pinnedDirectory.js';

type Scope = { db: Pick<DbClient, 'withMemberDatabase'>; assertCurrent(): void };
export type ProjectPlacement = {
  project: string;
  parent: string;
  stableParent: string;
  targetDeviceId?: string;
  children: Array<[string, string]>;
  worktree?: [string, string];
};

function changed(): never {
  throw new Error('MIGRATION_TARGET_UNKNOWN');
}

function identity(stat: fs.BigIntStats) {
  if (!stat.ino) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function stableStatIdentity(stat: fs.BigIntStats) {
  if (!stat.ino) changed();
  return [stat.ino, stat.birthtimeNs].join(':');
}

function directoryStat(name: string) {
  const stat = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !stat.ino) changed();
  return stat;
}

function directory(name: string) {
  return identity(directoryStat(name));
}

function hasPositiveBirthtime(value: string | number | bigint | undefined) {
  if (typeof value === 'bigint') return value > 0n;
  if (typeof value === 'string') return /^[1-9]\d*$/.test(value);
  return false;
}

function fingerprint(project: string, root: string, original: string, link: string, row: (string | number)[]) {
  return createHash('sha256').update(JSON.stringify([project, root, original, link, row])).digest('hex');
}

function parentDigests(
  project: string,
  root: string,
  rootStat: fs.BigIntStats,
  linkStat: fs.BigIntStats,
  row: (string | number)[],
) {
  const legacy = fingerprint(project, root, identity(rootStat), identity(linkStat), row);
  const stableEligible =
    process.platform !== 'win32' &&
    rootStat.birthtimeNs > 0n &&
    linkStat.birthtimeNs > 0n &&
    hasPositiveBirthtime(row[3]);
  if (!stableEligible) return { stable: legacy, legacy };
  const stableRow = [row[0], ...row.slice(2)];
  const stable = fingerprint(project, root, stableStatIdentity(rootStat), stableStatIdentity(linkStat), stableRow);
  return { stable, legacy };
}

function sameChildDirectory(name: string, expected: string, allowPersistedDeviceDrift: boolean) {
  const live = directory(name);
  if (!allowPersistedDeviceDrift) return live === expected;
  return samePersistedIdentity(live, expected, { expectedParts: 3, requirePositiveBirthtimeIndex: 2 });
}

function verifyProjectChildren(proof: ProjectPlacement, allowPersistedDeviceDrift: boolean) {
  if (proof.worktree && !sameChildDirectory(proof.worktree[0], proof.worktree[1], allowPersistedDeviceDrift)) changed();
  for (const [name, expected] of proof.children) {
    if (path.dirname(name) !== path.resolve(proof.project) || !sameChildDirectory(name, expected, allowPersistedDeviceDrift)) changed();
  }
}

export function captureExistingProject(scope: Scope, project: string, previous?: ProjectPlacement) {
  function registered() {
    scope.assertCurrent();
    const row = taskProjectRegistration(scope.db, project);
    if (!row) changed();
    return row;
  }
  if (!path.isAbsolute(project) || (previous && previous.project !== project)) changed();
  const initial = registered();
  const root = fs.realpathSync.native(project);
  const rootStat = directoryStat(root);
  const original = identity(rootStat);
  const linkStat = fs.lstatSync(project, { bigint: true });
  const link = identity(linkStat);
  const registration = (row = registered()) => {
    const digest = fingerprint(project, root, original, link, row);
    if (fs.realpathSync.native(project) !== root || directory(root) !== original ||
        identity(fs.lstatSync(project, { bigint: true })) !== link) changed();
    return digest;
  };
  const liveRegistration = registration(initial);
  const initialParent = parentDigests(project, root, rootStat, linkStat, initial);
  const initialStableParent = parentDigests(project, root, rootStat, linkStat, initial.slice(0, -1));
  const proof: ProjectPlacement = {
    project, parent: initialParent.stable, children: [],
    stableParent: initialStableParent.stable,
  };
  if (previous && !samePersistedDigest(initialParent.stable, initialParent.legacy, previous.parent)) changed();
  const created = new Set<string>();
  function check() {
    if (registration() !== liveRegistration) changed();
    verifyProjectChildren(proof, false);
  }
  function leaf(dir: string) {
    if (path.dirname(dir) !== path.resolve(project) || path.basename(dir) === '..' || path.basename(dir) === '.') changed();
    return path.basename(dir);
  }
  function create(dir: string) {
    const name = leaf(dir);
    check();
    const parent = pinDirectory(root, root, { allowChildChanges: true });
    try {
      if (identity(parent.stat) !== original) changed();
      const pinned = path.join(parent.path, name);
      fs.mkdirSync(pinned);
      proof.children.push([dir, directory(pinned)]);
      created.add(dir);
    } finally {
      parent.close();
    }
  }
  function reuse(dir: string) {
    const entry = previous?.children.find(([name]) => name === dir);
    if (!entry) return false;
    leaf(dir);
    check();
    const live = directory(dir);
    if (!samePersistedIdentity(live, entry[1], { expectedParts: 3, requirePositiveBirthtimeIndex: 2 })) changed();
    proof.children.push([dir, live]);
    return true;
  }
  async function restore(dir: string, work: (target: string) => Promise<void>) {
    check();
    const expected = proof.children.find(([name]) => name === dir)?.[1] ?? changed();
    const pin = pinDirectory(root, path.join(root, leaf(dir)), { allowChildChanges: true });
    try {
      if (identity(pin.stat) !== expected || fs.readdirSync(pin.path).length) changed();
      const target = process.platform === 'linux' ? pin.path.replace('/proc/self/', `/proc/${process.pid}/`) : pin.path;
      if (identity(fs.statSync(target, { bigint: true })) !== expected) changed();
      await work(target);
    } finally {
      pin.close();
    }
    check();
  }
  function rollbackEmpty() {
    if (!created.size || registration() !== liveRegistration) return;
    const parent = pinDirectory(root, root, { allowChildChanges: true });
    try {
      if (identity(parent.stat) !== original) changed();
      for (const [dir, expected] of proof.children) {
        if (!created.has(dir)) continue;
        const pinned = path.join(parent.path, leaf(dir));
        if (directory(pinned) !== expected) continue;
        try {
          fs.rmdirSync(pinned);
        } catch (error) {
          if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
    } finally {
      parent.close();
    }
  }
  function trackWorktree(dir: string) {
    proof.worktree = [dir, directory(dir)];
    check();
  }
  return { proof, check, create, reuse, restore, rollbackEmpty, trackWorktree };
}

export function verifyActiveProject(scope: Scope, record: IncomingMigration) {
  const proof = record.selectedProject;
  if (!proof) return;
  scope.assertCurrent();
  const members = [record, ...(record.workers ?? [])];
  const { project } = proof;
  const row = taskProjectRegistration(scope.db, project, members);
  if (!row) changed();
  const root = fs.realpathSync.native(project);
  const rootStat = directoryStat(root);
  const linkStat = fs.lstatSync(project, { bigint: true });
  const liveStableParent = parentDigests(project, root, rootStat, linkStat, row.slice(0, -1));
  if (!samePersistedDigest(liveStableParent.stable, liveStableParent.legacy, proof.stableParent)) changed();
  verifyProjectChildren(proof, true);
  const owned = new Set(proof.children.map(([name]) => name));
  if (proof.worktree) owned.add(proof.worktree[0]);
  if (members.some(member => !owned.has(member.workingDir))) changed();
  scope.assertCurrent();
}
