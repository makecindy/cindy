import fs from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { MakerMemoryManager } from '@cindy/maker-core';
import { withWorktreeResourceLocks } from '../worktree/resourceLock.js';
import { restoreProjectFiles } from './projectFilesCore.js';
import { restoreProjectMemory } from './projectMemoryCore.js';
import { restoreProjectSessions, type ProjectSessionPorts } from './projectSessionsCore.js';

export interface LocalProjectRestore {
  from: string;
  to: string;
  scratchParent: string;
  sourceMemory: MakerMemoryManager;
  targetMemory: MakerMemoryManager;
  sessions: ProjectSessionPorts;
  assertSourceCurrent(): void;
}

function contains(root: string, other: string) {
  const relative = path.relative(root, other);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function watch(directory: string) {
  const initial = lstatSync(directory, { bigint: true });
  if (!initial.isDirectory()) throw new Error('MIGRATION_INVALID_DIRECTORY');
  return () => {
    const live = lstatSync(directory, { bigint: true });
    if (!live.isDirectory() || live.dev !== initial.dev || live.ino !== initial.ino) {
      throw new Error('MIGRATION_DIRECTORY_CHANGED');
    }
  };
}

export async function restoreLocalProject(input: LocalProjectRestore) {
  return withWorktreeResourceLocks([input.from, input.to], () => restoreLocked(input));
}

async function restoreLocked(input: LocalProjectRestore) {
  const { sessions, sourceMemory, targetMemory } = input;
  const assertCurrent = () => {
    input.assertSourceCurrent();
    sessions.scope.assertStillValid();
  };
  assertCurrent();
  if (
    ![input.from, input.to, input.scratchParent].every(
      (dir) => path.isAbsolute(dir) && path.resolve(dir) === dir,
    ) ||
    sourceMemory === targetMemory ||
    sessions.sourceDb === sessions.scope.dbClient
  ) {
    throw new Error('MIGRATION_INVALID_TARGET');
  }
  const from = await fs.realpath(input.from);
  const parent = await fs.realpath(path.dirname(input.to));
  const to = path.join(parent, path.basename(input.to));
  const scratchParent = await fs.realpath(input.scratchParent);
  if (
    contains(from, to) ||
    contains(to, from) ||
    contains(from, scratchParent) ||
    contains(to, scratchParent)
  ) {
    throw new Error('MIGRATION_OVERLAPPING_DIRECTORIES');
  }
  const sourceCheck = watch(from);
  assertCurrent();
  await fs.mkdir(to, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err;
  });
  const targetCheck = watch(to);
  if ((await fs.realpath(to)) !== to) throw new Error('MIGRATION_INVALID_TARGET');
  const scratch = await fs.mkdtemp(path.join(scratchParent, 'project-copy-'));
  const scratchCheck = watch(scratch);
  const check = () => {
    assertCurrent();
    sourceCheck();
    targetCheck();
    scratchCheck();
  };
  try {
    const { verify, ...files } = await restoreProjectFiles(from, to, scratch, check);
    check();
    if (!files.repositoryMatches || files.sourceChanged) {
      return { complete: false, files, memory: null, sessions: null };
    }
    const memory = await restoreProjectMemory(from, to, sourceMemory, targetMemory, check);
    check();
    const history = await restoreProjectSessions(input.from, to, scratch, sessions, check);
    check();
    const final = await verify();
    check();
    const complete =
      !final.sourceChanged &&
      final.repositoryMatches &&
      !final.missing.length &&
      !final.skipped.length &&
      !final.conflicts.length &&
      !files.excluded.length &&
      !memory.conflicts.length &&
      !memory.unsupported.length &&
      !memory.sourceChanged &&
      !history.conflicts.length &&
      !history.incomplete.length &&
      !history.unsupported.length &&
      !history.sourceChanged;
    return { complete, files: final, memory, sessions: history };
  } finally {
    scratchCheck();
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
