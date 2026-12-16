import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { recycleJournalRoot, type WorktreeRecycleRecord } from './recycleJournal';

type Snapshot = NonNullable<WorktreeRecycleRecord['snapshot']>;
export type LfsRecoveryFile = { mode: string; relPath: string; oid: string; size: number };

const noFilters = [
  '-c', 'filter.lfs.process=', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.required=false',
];

export function lfsRecoveryDirectory(snapshot: Snapshot): string {
  return path.join(recycleJournalRoot(), 'lfs-' + createHash('sha256').update(snapshot.ref).digest('hex'));
}

async function privateObjects(directory: string, snapshot: Snapshot): Promise<Record<string, string>> {
  const objects = lfsRecoveryDirectory(snapshot);
  const original = (await gitExec(['rev-parse', '--path-format=absolute', '--git-path', 'objects'], directory)).stdout.trimEnd();
  if (!path.isAbsolute(original) || !(await fs.lstat(objects)).isDirectory()) throw new Error('Invalid LFS recovery directory');
  const database = path.join(objects, 'recovery.git');
  const stat = await fs.lstat(database).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) {
    const format = snapshot.tree.length === 64 ? 'sha256' : 'sha1';
    await gitExec(['init', '--bare', '--quiet', '--template=', '--object-format=' + format, database], directory);
  } else if (!stat.isDirectory()) {
    throw new Error('Invalid LFS recovery Git directory');
  }
  return {
    GIT_DIR: database, GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: original.includes(path.delimiter) ? JSON.stringify(original) : original,
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  };
}

export async function releaseLfsRecovery(snapshot: Snapshot): Promise<void> {
  const objects = lfsRecoveryDirectory(snapshot);
  if (!(await fs.lstat(recycleJournalRoot())).isDirectory() || !(await fs.lstat(objects)).isDirectory()) return;
  const receipt = await fs.readFile(path.join(objects, 'receipt'), 'utf8');
  if (receipt.startsWith(snapshot.commit + '\n')) await fs.rm(objects, { recursive: true, force: true });
}

export async function lfsRecoveryEnv(directory: string, snapshot: Snapshot, tree: string): Promise<Record<string, string>> {
  const extraEnv = await privateObjects(directory, snapshot);
  const receipt = await fs.readFile(path.join(extraEnv.GIT_OBJECT_DIRECTORY, 'receipt'), 'utf8');
  if (receipt !== snapshot.commit + '\n' + tree) throw new Error('Mismatched LFS recovery record');
  await gitExec(['cat-file', '-e', tree + '^{tree}'], directory, { extraEnv });
  return extraEnv;
}

async function withRawIndex<T>(directory: string, tree: string, objects: Record<string, string>, run: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-lfs-recovery-'));
  try {
    const extraEnv = {
      ...objects,
      GIT_INDEX_FILE: path.join(temp, 'index'), GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    };
    await gitExec(['read-tree', tree], directory, { extraEnv });
    return await run(extraEnv);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export async function pinLfsRecovery(
  directory: string, snapshot: Snapshot, files: readonly LfsRecoveryFile[],
): Promise<string> {
  const objects = lfsRecoveryDirectory(snapshot);
  await fs.mkdir(recycleJournalRoot(), { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(recycleJournalRoot())).isDirectory()) throw new Error('Invalid LFS recovery root');
  await fs.mkdir(objects, { mode: 0o700 });
  try {
    const env = await privateObjects(directory, snapshot);
    return await withRawIndex(directory, snapshot.tree, env, async (extraEnv) => {
      const space = await fs.statfs(objects, { bigint: true });
      const unique = new Map(files.map(file => [file.oid, file]));
      const bytes = [...unique.values()].reduce((sum, file) => sum + BigInt(file.size) + 4096n, 0n);
      if (space.bavail * space.bsize < bytes + bytes / 100n + 64n * 1024n ** 2n) throw new Error('Not enough space to preserve LFS content');
      const privateEnv = { ...extraEnv, GIT_ALTERNATE_OBJECT_DIRECTORIES: '' };
      const entries = [...unique.values()];
      for (let at = 0; at < entries.length;) {
        const batch: LfsRecoveryFile[] = [];
        let size = 0;
        do {
          const entry = entries[at++];
          size += Buffer.byteLength(entry.relPath) + 3;
          batch.push(entry);
        } while (at < entries.length && size < 12_000 && batch.length < 128);
        const result = await gitExec(
          ['-c', 'core.bigFileThreshold=8m', 'hash-object', '-w', '--no-filters', '--', ...batch.map(file => file.relPath)],
          directory, { extraEnv: privateEnv },
        );
        const hashes = result.stdout.trim().split(/\r?\n/);
        if (hashes.length !== batch.length || batch.some((file, i) => hashes[i] !== file.oid)) {
          throw new Error('LFS content changed while backing up the worktree');
        }
      }
      await gitExec(['fsck', '--full', '--no-reflogs', '--no-progress', '--no-dangling', entries[0].oid], directory, {
        extraEnv: privateEnv,
      });
      await gitExec(['update-index', '-z', '--index-info'], directory, {
        extraEnv,
        input: files.map(file => file.mode + ' ' + file.oid + '\t' + file.relPath + '\0').join(''),
      });
      const tree = (await gitExec(['write-tree'], directory, { extraEnv })).stdout.trim();
      await gitExec(['rev-list', '--objects', '--quiet', '--missing=error', tree], directory, { extraEnv });
      await fs.writeFile(path.join(objects, 'receipt'), snapshot.commit + '\n' + tree, { flag: 'wx', mode: 0o600, flush: true });
      return tree;
    });
  } catch (error) {
    await fs.rm(objects, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function restoreLfsFiles(
  directory: string, tree: string, objects: Record<string, string>, posixUmask: number | undefined, guardHeld: () => boolean,
  shouldRestore?: (relPath: string) => boolean,
): Promise<void> {
  await withRawIndex(directory, tree, objects, async (indexEnv) => {
    const extraEnv = { ...indexEnv, GIT_WORK_TREE: directory };
    const { stdout: missing } = await gitExec(['ls-files', '--deleted', '-z'], directory, {
      extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER,
    });
    const paths = shouldRestore ? missing.split('\0').filter(relPath => relPath && shouldRestore(relPath)) : undefined;
    if (!missing || paths?.length === 0) return;
    await gitExec([...noFilters, 'checkout-index', '--stdin', '-z'], directory, {
      extraEnv, posixUmask, input: paths ? paths.join('\0') + '\0' : missing,
      assertBeforeSpawn: () => {
        if (!guardHeld()) throw new Error('Worktree recovery lost write admission');
      },
    });
  });
}
