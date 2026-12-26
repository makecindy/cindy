import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GitExecError } from '../worktree/gitExec';
import { gitPathOutput } from '../worktree/gitPathOutput';
import { chunkPathspecArgs } from './gitSnapshotService';
import { isolatedGitExec } from './isolatedGitExec';

const SYMLINK_MODE = '120000';

interface TreeEntry {
  mode: string;
  type: string;
}

function parentDirectories(gitPath: string): string[] {
  const parts = gitPath.split('/').slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

async function readTreeEntries(
  repoRoot: string,
  commit: string,
  paths: Iterable<string>,
): Promise<Map<string, TreeEntry>> {
  const entries = new Map<string, TreeEntry>();
  for (const chunk of chunkPathspecArgs([...paths].map((file) => `:(literal)${file}`))) {
    const { stdout } = await isolatedGitExec(['ls-tree', '-t', '-z', commit, '--', ...chunk], repoRoot);
    for (const record of stdout.split('\0')) {
      const tab = record.indexOf('\t');
      if (tab <= 0) continue;
      const [mode, type] = record.slice(0, tab).split(' ');
      entries.set(record.slice(tab + 1), { mode, type });
    }
  }
  return entries;
}

async function isFileWithoutLinkedParents(repoRoot: string, file: string): Promise<boolean> {
  const lstat = (target: string) =>
    fs.lstat(path.join(repoRoot, target)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
  for (const directory of parentDirectories(file)) {
    if (!(await lstat(directory))?.isDirectory()) return false;
  }
  return (await lstat(file))?.isFile() ?? false;
}

async function copyIgnoreFilesMissingFromSnapshot(
  repoRoot: string,
  workTree: string,
  ignoreFiles: readonly string[],
): Promise<string[]> {
  const copied: string[] = [];
  for (const file of ignoreFiles) {
    if (!(await isFileWithoutLinkedParents(repoRoot, file))) continue;
    await fs.mkdir(path.dirname(path.join(workTree, file)), { recursive: true });
    await fs.copyFile(path.join(repoRoot, file), path.join(workTree, file));
    copied.push(file);
  }
  return copied;
}

async function checkIgnoreAtSnapshot(
  repoRoot: string,
  snapshotCommit: string,
  ignoreFiles: { inSnapshot: readonly string[]; missing: readonly string[] },
  paths: readonly string[],
): Promise<Set<string>> {
  const gitDir = gitPathOutput(
    (await isolatedGitExec(['rev-parse', '--absolute-git-dir'], repoRoot)).stdout,
  );
  const excludesFile = gitPathOutput(
    (await isolatedGitExec(
      ['config', '--type=path', '--default', '', '--get', 'core.excludesFile'],
      repoRoot,
    )).stdout,
  );
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-snapshot-ignore-'));
  try {
    const workTree = path.join(dir, 'tree');
    await fs.mkdir(workTree);
    const extraEnv = {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: workTree,
      GIT_INDEX_FILE: path.join(dir, 'index'),
    };
    await isolatedGitExec(['read-tree', snapshotCommit], repoRoot, { extraEnv });
    const resolveExcludesFile = async (configured: string): Promise<string> => {
      const current = path.resolve(repoRoot, configured);
      const file = path.relative(repoRoot, current).split(path.sep).join('/');
      if (!file || /^\.\.(?:\/|$)/.test(file) || path.isAbsolute(file)) return current;
      const entry = (await readTreeEntries(repoRoot, snapshotCommit, [file])).get(file);
      if (entry?.type !== 'blob' || entry.mode === SYMLINK_MODE) return current;
      await isolatedGitExec(['checkout-index', '--', file], repoRoot, { extraEnv });
      return path.join(workTree, file);
    };
    const excludesArgs = excludesFile
      ? ['-c', `core.excludesFile=${await resolveExcludesFile(excludesFile)}`]
      : [];
    if (ignoreFiles.inSnapshot.length > 0) {
      await isolatedGitExec(['update-index', '--skip-worktree', '-z', '--stdin'], repoRoot, {
        extraEnv,
        input: `${ignoreFiles.inSnapshot.join('\0')}\0`,
      });
    }
    const readIgnored = async (files: readonly string[]) => {
      try {
        const { stdout } = await isolatedGitExec(
          [...excludesArgs, 'check-ignore', '-z', '--stdin'],
          repoRoot,
          { extraEnv, input: files.map((file) => `./${file}\0`).join('') },
        );
        return stdout.split('\0').filter(Boolean).map((file) => file.slice(2));
      } catch (error) {
        if (error instanceof GitExecError && error.args.includes('check-ignore') && error.exitCode === 1) {
          return [];
        }
        throw error;
      }
    };
    const ignored = new Set(await readIgnored(paths));
    let extraRules = await copyIgnoreFilesMissingFromSnapshot(repoRoot, workTree, ignoreFiles.missing);
    while (extraRules.length > 0) {
      const selfIgnored = new Set(await readIgnored(extraRules));
      const visible = extraRules.filter((file) => !selfIgnored.has(file));
      if (visible.length === 0) {
        for (const file of await readIgnored(paths)) ignored.add(file);
        break;
      }
      for (const file of visible) await fs.rm(path.join(workTree, file));
      extraRules = extraRules.filter((file) => selfIgnored.has(file));
    }
    return ignored;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function listPathsHiddenFromSnapshot(
  repoRoot: string,
  snapshotCommit: string,
  paths: readonly string[],
): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const ignoreFileOf = (directory: string) => (directory ? `${directory}/.gitignore` : '.gitignore');
  const lookup = new Set<string>();
  for (const file of paths) {
    lookup.add(file);
    lookup.add(ignoreFileOf(''));
    for (const directory of parentDirectories(file)) {
      lookup.add(directory);
      lookup.add(ignoreFileOf(directory));
    }
  }
  const entries = await readTreeEntries(repoRoot, snapshotCommit, lookup);
  const absent = paths.filter((file) =>
    !entries.has(file) &&
    parentDirectories(file).every((directory) => (entries.get(directory)?.type ?? 'tree') === 'tree'));
  if (absent.length === 0) return new Set();
  const ignoreFiles = [...new Set(absent.flatMap((file) =>
    ['', ...parentDirectories(file)].map(ignoreFileOf)))];
  const requested = new Set(paths);
  const isRuleFile = (file: string) => {
    const entry = entries.get(file);
    return entry?.type === 'blob' && entry.mode !== SYMLINK_MODE;
  };
  return checkIgnoreAtSnapshot(repoRoot, snapshotCommit, {
    inSnapshot: ignoreFiles.filter(isRuleFile),
    missing: ignoreFiles.filter((file) => !entries.has(file) && !requested.has(file)),
  }, absent);
}
