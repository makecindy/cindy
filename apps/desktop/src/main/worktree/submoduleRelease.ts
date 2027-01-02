import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listTrackedPathsMaskedByIndex } from './contentSnapshot';
import { gitExec, GitExecError } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { physicalWorktreeKey } from './resourceLock';
import { WorktreeSubmoduleError, type WorktreeSubmoduleErrorCode } from './resourceSafety';

const MAX_REPOSITORIES = 256;
const MAX_REPOSITORY_DEPTH = 16;
const MAX_EVIDENCE_COMMITS = 1_000;
const MAX_EVIDENCE_ENTRIES = 20_000;
const IN_PROGRESS_ENTRIES = [
  'worktrees', 'rebase-merge', 'rebase-apply', 'sequencer', 'MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
] as const;
const READ_OPTS = {
  disableFsMonitor: true,
  extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
  maxBuffer: GIT_LISTING_MAX_BUFFER,
} as const;

export interface WorktreeSubmodules {
  paths: string[];
  blocker: WorktreeSubmoduleErrorCode | null;
  evidence: string;
}

async function lstatOrNull(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function findRepositories(modulesDir: string): Promise<{ directories: string[]; complete: boolean }> {
  const directories: string[] = [];
  let complete = true;
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_REPOSITORY_DEPTH || directories.length >= MAX_REPOSITORIES) {
      complete = false;
      return;
    }
    if (depth > 0 && (await lstatOrNull(path.join(directory, 'HEAD')))?.isFile()) {
      directories.push(directory);
      const nested = path.join(directory, 'modules');
      if ((await lstatOrNull(nested))?.isDirectory()) await visit(nested, depth + 1);
      return;
    }
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const children = entries.filter((entry) => entry.isDirectory());
    if (children.length !== entries.length
      || (children.length === 0 && depth > 0 && path.basename(directory) !== 'modules')) complete = false;
    for (const child of children) await visit(path.join(directory, child.name), depth + 1);
  };
  const root = await lstatOrNull(modulesDir);
  if (!root) return { directories, complete };
  if (!root.isDirectory()) return { directories, complete: false };
  await visit(modulesDir, 0);
  return { directories, complete };
}

async function listGitlinks(checkout: string): Promise<string[]> {
  const { stdout } = await gitExec(['ls-files', '--stage', '-z'], checkout, READ_OPTS);
  const links = new Set<string>();
  for (const entry of stdout.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) throw new WorktreeSubmoduleError();
    links.add(entry.slice(tab + 1));
  }
  return [...links];
}

async function populatedCheckout(root: string, relative: string): Promise<'empty' | 'populated' | 'unsafe'> {
  const segments = relative.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('\\'))) return 'unsafe';
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const stat = await lstatOrNull(current);
    if (!stat) return 'empty';
    if (!stat.isDirectory()) return 'unsafe';
  }
  return (await fs.readdir(current)).length === 0 ? 'empty' : 'populated';
}

async function treeEvidence(root: string, relative: string, budget: { left: number }): Promise<unknown[]> {
  const stat = await lstatOrNull(path.join(root, relative));
  const entry: unknown[] = [relative, stat ? [stat.size, stat.mtimeMs, stat.ctimeMs] : null];
  if (!stat?.isDirectory()) return [entry];
  const evidence: unknown[] = [entry];
  const names = (await fs.readdir(path.join(root, relative))).sort();
  for (const name of names) {
    if (--budget.left < 0) throw new WorktreeSubmoduleError();
    evidence.push(...await treeEvidence(root, path.posix.join(relative, name), budget));
  }
  return evidence;
}

async function fileEvidence(checkout: string, files: readonly string[], deep = false): Promise<unknown[]> {
  const evidence: unknown[] = [];
  const budget = { left: MAX_EVIDENCE_ENTRIES };
  for (const file of files) {
    if (deep) {
      evidence.push(...await treeEvidence(checkout, file.replace(/\/+$/, ''), budget));
      continue;
    }
    const stat = await lstatOrNull(path.join(checkout, file));
    evidence.push([file, stat ? [stat.size, stat.mtimeMs, stat.ctimeMs] : null]);
  }
  return evidence;
}

function changedFiles(status: string): string[] {
  const fields = status.split('\0').filter(Boolean);
  const files: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    files.push(fields[index].slice(3));
    if (/^(?:[RC]|.[RC])/.test(fields[index])) index += 1;
  }
  return files;
}

async function commitsFetchedById(repository: string): Promise<string[]> {
  const content = await fs.readFile(path.join(repository, 'FETCH_HEAD'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const exact = content.matchAll(/^([a-f0-9]{64}|[a-f0-9]{40})\t[^\t\n]*\t'\1' of (?!\.$)/gm);
  return [...new Set([...exact].map((match) => match[1]))].slice(0, 64);
}

async function unpushedCommits(repository: string): Promise<string[]> {
  const { stdout } = await gitExec([
    `--git-dir=${repository}`, 'rev-list', `--max-count=${MAX_EVIDENCE_COMMITS}`,
    '--all', '--reflog', '--not', '--remotes', ...await commitsFetchedById(repository),
  ], repository, READ_OPTS);
  return stdout.split('\n').filter(Boolean);
}

export async function inspectWorktreeSubmodules(worktreePath: string): Promise<WorktreeSubmodules> {
  const { stdout: gitDir } = await gitExec(['rev-parse', '--path-format=absolute', '--git-dir'], worktreePath);
  const modulesDir = path.join(gitDir.trim(), 'modules');
  const repositories = await findRepositories(modulesDir);
  const known = new Set(await Promise.all(repositories.directories.map(physicalWorktreeKey)));
  const evidence: unknown[] = [];
  const blockers = new Set<WorktreeSubmoduleErrorCode>();
  const block = (code: WorktreeSubmoduleErrorCode, ...detail: unknown[]) => {
    blockers.add(code);
    evidence.push([code, ...detail]);
  };
  const verify = async (label: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      if (error instanceof WorktreeSubmoduleError) {
        block(error.code, label);
        return;
      }
      if (!(error instanceof GitExecError) || error.aborted) throw error;
      block('WORKTREE_SUBMODULE_UNSUPPORTED', label);
    }
  };

  const paths: string[] = [];
  const visited = new Set<string>();
  const examine = async (label: string, checkout: string, evidenceRoot: string, evidenceFile: string, unsafe: boolean): Promise<void> => {
    if (unsafe || !(await lstatOrNull(path.join(checkout, '.git')))?.isFile()) {
      block('WORKTREE_SUBMODULE_UNSUPPORTED', label, await fileEvidence(evidenceRoot, [evidenceFile]));
      return;
    }
    await verify(label, async () => {
      const { stdout: location } = await gitExec(
        ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir'], checkout, READ_OPTS,
      );
      const [topLevel, repository] = location.split(/\r?\n/);
      const repositoryKey = repository ? await physicalWorktreeKey(repository) : '';
      if (!topLevel || !repository
        || await physicalWorktreeKey(topLevel) !== await physicalWorktreeKey(checkout)
        || !known.has(repositoryKey)) {
        block('WORKTREE_SUBMODULE_UNSUPPORTED', label);
        return;
      }
      visited.add(repositoryKey);
      const { stdout: status } = await gitExec(
        ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], checkout, READ_OPTS,
      );
      const masked = await listTrackedPathsMaskedByIndex(checkout, READ_OPTS);
      if (status || masked.length > 0) {
        const [{ stdout: index }, { stdout: head }] = await Promise.all([
          gitExec(['ls-files', '--stage', '-z'], checkout, READ_OPTS),
          gitExec(['rev-parse', '--verify', 'HEAD'], checkout, READ_OPTS),
        ]);
        block('WORKTREE_SUBMODULE_DIRTY', label, status, index, head.trim(), await fileEvidence(checkout, [...changedFiles(status), ...masked], true));
      }
      await visit(checkout, `${label}/`);
    });
  };
  const visit = async (root: string, prefix: string): Promise<void> => {
    for (const relative of await listGitlinks(root)) {
      const state = await populatedCheckout(root, relative);
      if (state === 'empty') continue;
      if (prefix === '') paths.push(relative);
      await examine(`${prefix}${relative}`, path.join(root, ...relative.split('/')), root, relative, state === 'unsafe');
    }
  };
  await visit(worktreePath, '');

  const retainedCheckout = async (repository: string): Promise<string | null> => {
    const { stdout } = await gitExec(
      ['config', '--file', path.join(repository, 'config'), '--default', '', '--get', 'core.worktree'], repository, READ_OPTS,
    );
    return stdout.trim() ? path.resolve(repository, stdout.trim()) : null;
  };
  for (const repository of repositories.directories) {
    if (visited.has(await physicalWorktreeKey(repository))) continue;
    const label = path.relative(modulesDir, repository);
    await verify(label, async () => {
      const checkout = await retainedCheckout(repository);
      if (!checkout) return;
      const relative = path.relative(worktreePath, checkout);
      const stat = await lstatOrNull(checkout);
      if (!stat || (stat.isDirectory() && (await fs.readdir(checkout)).length === 0)) return;
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !stat.isDirectory()) {
        block('WORKTREE_SUBMODULE_UNSUPPORTED', label, 'retained-checkout');
        return;
      }
      const posix = relative.split(path.sep).join('/');
      if (!paths.includes(posix)) paths.push(posix);
      await examine(label, checkout, worktreePath, posix, false);
    });
  }

  if (!repositories.complete) block('WORKTREE_SUBMODULE_UNSUPPORTED', 'modules');
  for (const repository of repositories.directories) {
    const label = path.relative(modulesDir, repository);
    await verify(label, async () => {
      for (const entry of IN_PROGRESS_ENTRIES) {
        if (await lstatOrNull(path.join(repository, entry))) block('WORKTREE_SUBMODULE_UNSUPPORTED', label, entry);
      }
      const commits = await unpushedCommits(repository);
      if (commits.length > 0) block('WORKTREE_SUBMODULE_UNPUSHED', label, commits);
    });
  }

  const blocker = (['WORKTREE_SUBMODULE_UNSUPPORTED', 'WORKTREE_SUBMODULE_DIRTY', 'WORKTREE_SUBMODULE_UNPUSHED'] as const)
    .find((code) => blockers.has(code)) ?? null;
  return { paths, blocker, evidence: createHash('sha256').update(JSON.stringify(evidence)).digest('hex') };
}

export async function assertSubmodulesReleasable(worktreePath: string, discardEvidence?: string): Promise<string[]> {
  const submodules = await inspectWorktreeSubmodules(worktreePath);
  if (submodules.blocker && (submodules.blocker === 'WORKTREE_SUBMODULE_UNSUPPORTED' || submodules.evidence !== discardEvidence)) {
    throw new WorktreeSubmoduleError('submodule content is only stored in this worktree', submodules.blocker);
  }
  return submodules.paths;
}
