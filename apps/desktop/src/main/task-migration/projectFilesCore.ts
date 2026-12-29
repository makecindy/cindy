import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pinDirectory } from '../utils/pinnedDirectory.js';
import { gitExec } from '../worktree/gitExec.js';
import { inventoryWorktree } from '../worktree/recoveryArchiveIO.js';
import { compareProjectFiles } from './projectComparisonCore.js';
import {
  managedWorktreeExclusions,
  restoreWorkspace,
  snapshotWorkspace,
  unbornHeadRef,
} from './workspace.js';

export async function repositoryState(root: string) {
  const git = await fs.lstat(path.join(root, '.git')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!git) return null;
  if (git.isSymbolicLink()) throw new Error('MIGRATION_INVALID_REPOSITORY');
  const read = async (args: string[]) => (await gitExec(args, root)).stdout;
  const stage = await read(['ls-files', '--stage', '-z']);
  const unborn = stage ? undefined : await unbornHeadRef(root);
  if (unborn) return JSON.stringify([null, unborn, stage]);
  return JSON.stringify([
    await read(['rev-parse', 'HEAD']),
    await read(['rev-parse', '--abbrev-ref', 'HEAD']),
    stage,
  ]);
}

export async function publishMissing(
  root: string,
  staged: string,
  snapshot: Awaited<ReturnType<typeof snapshotWorkspace>>,
  missing: string[],
  check: () => void,
) {
  for (const name of missing) {
    const entry = snapshot.archive.files[name];
    if (entry.kind === 'link') continue;
    check();
    const pin = pinDirectory(root, path.dirname(path.join(root, name)), {
      allowChildChanges: true,
    });
    try {
      const dest = path.join(pin.path, path.basename(name));
      if (entry.kind === 'directory') {
        await fs.mkdir(dest, { mode: entry.mode });
      } else {
        await fs.copyFile(path.join(staged, name), dest, fs.constants.COPYFILE_EXCL);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      pin.close();
    }
  }
}

export async function restoreProjectFiles(
  from: string,
  to: string,
  scratch: string,
  check: () => void,
) {
  check();
  const excluded = await managedWorktreeExclusions(from);
  const original = await repositoryState(from);
  const snapshot = await snapshotWorkspace(from, scratch, randomUUID());
  check();
  const wasEmpty = !(await fs.readdir(to)).length;
  const before = await inventoryWorktree(to);
  const plan = compareProjectFiles(snapshot, before);
  const compatible = wasEmpty || original === (await repositoryState(to));
  check();
  if (wasEmpty) {
    await restoreWorkspace(snapshot, scratch, to);
  } else if (compatible && plan.missing.length) {
    const staged = await fs.mkdtemp(path.join(scratch, 'workspace-'));
    await restoreWorkspace(snapshot, scratch, staged);
    check();
    await publishMissing(to, staged, snapshot, plan.missing, check);
  }
  check();
  const verify = async () => {
    check();
    const after = await inventoryWorktree(to);
    const verified = compareProjectFiles(snapshot, after);
    const sourceNow = compareProjectFiles(
      snapshot,
      await inventoryWorktree(from, undefined, excluded),
    );
    const repositoryMatches = compatible && original === (await repositoryState(to));
    const sourceChanged =
      original !== (await repositoryState(from)) ||
      !!(
        sourceNow.conflicts.length ||
        sourceNow.missing.length ||
        sourceNow.targetOnly.some(
          (name) =>
            !snapshot.skipped.some(
              (item) => item.path === name || name.startsWith(item.path + '/'),
            ),
        )
      );
    const added = verified.identical.filter(
      (name) => !Object.hasOwn(before, name.split('/').join(path.sep)),
    );
    const addedSet = new Set(added);
    return {
      ...verified,
      added,
      identical: verified.identical.filter((name) => !addedSet.has(name)),
      repositoryMatches,
      sourceChanged,
      excluded,
    };
  };
  return { ...(await verify()), verify };
}
