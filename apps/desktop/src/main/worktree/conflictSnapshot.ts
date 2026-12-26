import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { formatDirectoryIdentity } from './resourceSafety';

const OID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHORT_OID_PATTERN = /^[a-f0-9]{7,64}$/;
const UNMERGED_MODE_PATTERN = /^(?:100644|100755|120000|160000)$/;
const GIT_OP_TRIGGER_FILES = ['MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as const;
const GIT_OP_TRIGGER_DIRS = ['rebase-merge', 'rebase-apply', 'sequencer'] as const;
const GIT_OP_ORPHAN_HISTORY_FILES = ['REBASE_HEAD'] as const;
const GIT_OP_COMPANION_FILES = ['MERGE_MSG', 'MERGE_MODE', 'MERGE_RR', 'AUTO_MERGE', 'SQUASH_MSG', 'ORIG_HEAD', 'REBASE_HEAD'] as const;
const GIT_OP_SINGLE_FILES: ReadonlySet<string> = new Set([
  ...GIT_OP_TRIGGER_FILES,
  ...GIT_OP_COMPANION_FILES,
]);
const GIT_OP_DIR_SET: ReadonlySet<string> = new Set(GIT_OP_TRIGGER_DIRS);
const MAX_DOT_GIT_FILE_BYTES = 16 * 1024;
const COMMIT_OID_LINE_FILES: ReadonlySet<string> = new Set([
  'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'ORIG_HEAD',
  'rebase-merge/orig-head', 'rebase-merge/onto', 'rebase-merge/stopped-sha',
  'rebase-apply/orig-head', 'rebase-apply/onto',
  'sequencer/head', 'sequencer/abort-safety',
]);
const COMMIT_PAIR_FILES: ReadonlySet<string> = new Set([
  'rebase-merge/rewritten-list', 'rebase-merge/rewritten-pending',
  'rebase-merge/update-refs',
]);
const AUTOSTASH_FILES: ReadonlySet<string> = new Set(['MERGE_AUTOSTASH', 'rebase-merge/autostash', 'rebase-apply/autostash']);
const REWRITTEN_REF_PREFIX = 'refs/rewritten/';
const TODO_OID_FILES: ReadonlySet<string> = new Set([
  'rebase-merge/git-rebase-todo', 'rebase-merge/done', 'sequencer/todo',
]);
const TODO_OID_COMMANDS = new Set([
  'pick', 'p', 'reword', 'r', 'edit', 'e', 'squash', 's', 'fixup', 'f', 'drop', 'd', 'revert',
]);
const MAX_GIT_STATE_FILES = 512;
const MAX_GIT_STATE_BYTES = 16 * 1024 * 1024;
const MAX_HASH_OBJECT_BATCH = 100;
const MAX_COMMIT_PARENTS_PER_STEP = 32;
const CONFLICT_TREE_ENTRIES = new Set(['stage1', 'stage2', 'stage3', 'gitdir', 'auto-merge']);

export class WorktreeUnmergedIndexError extends Error {
  readonly code = 'WORKTREE_UNMERGED_INDEX';
  constructor(message = 'worktree index contains unmerged conflict entries') {
    super(message);
    this.name = 'WorktreeUnmergedIndexError';
  }
}

export class WorktreeGitStateLockedError extends Error {
  constructor(message = 'worktree git operation state is locked') {
    super(message);
    this.name = 'WorktreeGitStateLockedError';
  }
}

export class WorktreeHeadHistoryError extends Error {}

export interface UnmergedIndexEntry {
  mode: string;
  sha: string;
  stage: '1' | '2' | '3';
  path: string;
}

export function isValidGitOid(value: unknown): value is string {
  return typeof value === 'string' && OID_PATTERN.test(value);
}

export function isAllowedGitStatePath(relPosixPath: string): boolean {
  if (!relPosixPath || relPosixPath.startsWith('/') || relPosixPath.endsWith('/')
    || relPosixPath.includes('\\') || relPosixPath.includes('\0')
    || relPosixPath.endsWith('.lock')) {
    return false;
  }
  const segments = relPosixPath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false;
  if (segments.length === 1) return GIT_OP_SINGLE_FILES.has(segments[0]);
  return GIT_OP_DIR_SET.has(segments[0]) || relPosixPath.startsWith(REWRITTEN_REF_PREFIX);
}

function gitBlobSha(content: Buffer, oidLength: number): string {
  const algorithm = oidLength === 64 ? 'sha256' : 'sha1';
  return createHash(algorithm)
    .update(`blob ${content.byteLength}\0`)
    .update(content)
    .digest('hex');
}

export async function resolveWorktreeGitDir(
  worktreePath: string,
  opts?: Pick<GitExecOpts, 'repairSafeDirectory' | 'timeoutMs' | 'deadlineAtMs' | 'signal' | 'avoidMacGitInstallPrompt'>,
  exec: typeof gitExec = gitExec,
): Promise<string> {
  const { stdout } = await exec(
    ['rev-parse', '--path-format=absolute', '--git-dir'],
    worktreePath,
    { ...opts, avoidMacGitInstallPrompt: true, extraEnv: { GIT_OPTIONAL_LOCKS: '0' } },
  );
  const gitDir = stdout.trim();
  if (!gitDir) throw new Error('unable to resolve worktree git-dir');
  return gitDir;
}

export async function resolveWorktreeGitDirFast(worktreePath: string): Promise<string | null> {
  if (process.env.GIT_DIR) return null;
  const dotGitPath = path.join(worktreePath, '.git');
  try {
    const stat = await fs.lstat(dotGitPath);
    if (stat.isSymbolicLink()) return null;
    if (stat.isDirectory()) return dotGitPath;
    if (!stat.isFile() || stat.size > MAX_DOT_GIT_FILE_BYTES) return null;
    const raw = await fs.readFile(dotGitPath, 'utf8');
    const match = /^gitdir:\s*(.+?)\r?\n?$/.exec(raw);
    if (!match?.[1]) return null;
    const candidate = path.resolve(worktreePath, match[1].trim());
    const gdStat = await fs.lstat(candidate);
    if (gdStat.isSymbolicLink() || !gdStat.isDirectory()) return null;
    return candidate;
  } catch {
    return null;
  }
}

export async function readUnmergedIndexEntries(
  worktreePath: string,
  extraEnv: Record<string, string>,
): Promise<UnmergedIndexEntry[]> {
  const { stdout } = await gitExec(['ls-files', '--unmerged', '-z'], worktreePath, {
    extraEnv,
    maxBuffer: GIT_LISTING_MAX_BUFFER,
    disableFsMonitor: true,
  });
  if (stdout.length === 0) return [];
  const entries: UnmergedIndexEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) throw new WorktreeUnmergedIndexError('malformed unmerged index record');
    const [mode, sha, stage] = record.slice(0, tabIdx).split(' ');
    const filePath = record.slice(tabIdx + 1);
    if (!filePath || !UNMERGED_MODE_PATTERN.test(mode ?? '') || !OID_PATTERN.test(sha ?? '')
      || (stage !== '1' && stage !== '2' && stage !== '3')) {
      throw new WorktreeUnmergedIndexError('unsupported unmerged index entry');
    }
    entries.push({ mode, sha, stage, path: filePath });
  }
  return entries;
}

export async function resolveWorktreeIndexAndGitDir(
  worktreePath: string,
): Promise<{ indexPath: string; gitDir: string }> {
  const { stdout } = await gitExec(
    ['rev-parse', '--path-format=absolute', '--git-path', 'index', '--git-dir'],
    worktreePath,
    { extraEnv: { GIT_OPTIONAL_LOCKS: '0' } },
  );
  const [indexPath, gitDir] = stdout.trim().split(/\r?\n/);
  if (!indexPath || !gitDir) throw new Error('unable to resolve worktree git-dir');
  return { indexPath, gitDir };
}

export type GitOperationStateKind = 'none' | 'active' | 'orphan-rebase-head';

export async function inspectGitOperationStateInDir(gitDir: string): Promise<GitOperationStateKind> {
  for (const name of [...GIT_OP_TRIGGER_FILES, ...GIT_OP_TRIGGER_DIRS]) {
    try {
      await fs.lstat(path.join(gitDir, name));
      return 'active';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  for (const name of GIT_OP_ORPHAN_HISTORY_FILES) {
    try {
      await fs.lstat(path.join(gitDir, name));
      return 'orphan-rebase-head';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return 'none';
}

export async function inspectGitOperationState(
  worktreePath: string,
  opts?: Pick<GitExecOpts, 'repairSafeDirectory' | 'timeoutMs' | 'deadlineAtMs' | 'signal' | 'avoidMacGitInstallPrompt'>,
  exec: typeof gitExec = gitExec,
): Promise<GitOperationStateKind> {
  const gitDir = (await resolveWorktreeGitDirFast(worktreePath))
    ?? await resolveWorktreeGitDir(worktreePath, opts, exec);
  return inspectGitOperationStateInDir(gitDir);
}

export async function hasActiveGitOperationInDir(gitDir: string): Promise<boolean> {
  return (await inspectGitOperationStateInDir(gitDir)) === 'active';
}

export async function hasPreservableGitDirStateInDir(gitDir: string): Promise<boolean> {
  return (await inspectGitOperationStateInDir(gitDir)) !== 'none';
}

export async function hasActiveGitOperation(
  worktreePath: string,
  opts?: Pick<GitExecOpts, 'repairSafeDirectory' | 'timeoutMs' | 'deadlineAtMs' | 'signal' | 'avoidMacGitInstallPrompt'>,
  exec: typeof gitExec = gitExec,
): Promise<boolean> {
  return (await inspectGitOperationState(worktreePath, opts, exec)) === 'active';
}

interface GitOperationFilesResult {
  hasActiveOp: boolean;
  files: Map<string, Buffer>;
}

async function readRewrittenRefs(worktreePath: string): Promise<Map<string, string>> {
  const { stdout, stderr } = await gitExec(
    ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', REWRITTEN_REF_PREFIX],
    worktreePath,
    { extraEnv: { GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: MAX_GIT_STATE_BYTES, repairSafeDirectory: false },
  );
  if (stderr.trim()) throw new WorktreeUnmergedIndexError('unable to read all rebase label references');
  const refs = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [name, oid, symref] = line.split('\0');
    if (!name.startsWith(REWRITTEN_REF_PREFIX) || name.includes('\uFFFD')
      || !isAllowedGitStatePath(name) || !isValidGitOid(oid) || symref !== '') {
      throw new WorktreeUnmergedIndexError('invalid rebase label reference');
    }
    refs.set(name, oid);
  }
  return refs;
}

async function readGitOperationFiles(
  worktreePath: string,
  gitDir: string,
  {
    collectCompanions,
    collectOrphanHistory = false,
  }: { collectCompanions: boolean; collectOrphanHistory?: boolean },
): Promise<GitOperationFilesResult> {
  let hasActiveOp = false;
  const presentTriggerFiles: string[] = [];
  const presentTriggerDirs: string[] = [];

  for (const name of GIT_OP_TRIGGER_FILES) {
    try {
      const stat = await fs.lstat(path.join(gitDir, name));
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new WorktreeUnmergedIndexError(`unsupported git state entry: ${name}`);
      }
      hasActiveOp = true;
      presentTriggerFiles.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  for (const name of GIT_OP_TRIGGER_DIRS) {
    try {
      const stat = await fs.lstat(path.join(gitDir, name));
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new WorktreeUnmergedIndexError(`unsupported git state directory: ${name}`);
      }
      hasActiveOp = true;
      presentTriggerDirs.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  const files = new Map<string, Buffer>();
  let totalBytes = 0;
  const checkBudget = (byteLength: number): void => {
    if (files.size + 1 > MAX_GIT_STATE_FILES || totalBytes + byteLength > MAX_GIT_STATE_BYTES) {
      throw new WorktreeUnmergedIndexError('git operation state exceeds snapshot limit');
    }
  };
  const recordBytes = (name: string, content: Buffer): void => {
    checkBudget(content.byteLength);
    totalBytes += content.byteLength;
    files.set(name, content);
  };
  const recordFile = async (relPosix: string, absPath: string): Promise<void> => {
    if (relPosix.endsWith('.lock')) {
      throw new WorktreeGitStateLockedError(`git state lock present: ${relPosix}`);
    }
    if (!isAllowedGitStatePath(relPosix)) {
      throw new WorktreeUnmergedIndexError(`disallowed git state path: ${relPosix}`);
    }
    const stat = await fs.lstat(absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new WorktreeUnmergedIndexError(`unsupported git state entry: ${relPosix}`);
    }
    checkBudget(stat.size);
    recordBytes(relPosix, await fs.readFile(absPath));
  };

  if (!hasActiveOp && !collectCompanions) {
    if (collectOrphanHistory) {
      for (const name of GIT_OP_ORPHAN_HISTORY_FILES) {
        const absPath = path.join(gitDir, name);
        try {
          await fs.lstat(absPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        await recordFile(name, absPath);
      }
    }
    return { hasActiveOp: false, files };
  }

  for (const name of presentTriggerFiles) {
    await recordFile(name, path.join(gitDir, name));
  }

  for (const name of GIT_OP_COMPANION_FILES) {
    const absPath = path.join(gitDir, name);
    try {
      await fs.lstat(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    await recordFile(name, absPath);
  }

  const walkDir = async (relPrefix: string, absDir: string): Promise<void> => {
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPosix = `${relPrefix}/${entry.name}`;
      const absPath = path.join(absDir, entry.name);
      const stat = await fs.lstat(absPath);
      if (stat.isSymbolicLink()) {
        throw new WorktreeUnmergedIndexError(`symlink in git operation state: ${relPosix}`);
      }
      if (stat.isDirectory()) {
        await walkDir(relPosix, absPath);
      } else if (stat.isFile()) {
        await recordFile(relPosix, absPath);
      } else {
        throw new WorktreeUnmergedIndexError(`unsupported entry in git operation state: ${relPosix}`);
      }
    }
  };

  for (const name of presentTriggerDirs) {
    await walkDir(name, path.join(gitDir, name));
  }
  if (presentTriggerDirs.includes('rebase-merge')) {
    for (const [name, oid] of await readRewrittenRefs(worktreePath)) {
      recordBytes(name, Buffer.from(`${oid}\n`));
    }
  }

  return { hasActiveOp, files };
}

export async function computeStage0IndexTree(
  worktreePath: string,
  copiedIndexPath: string,
  unmergedEntries: readonly UnmergedIndexEntry[],
): Promise<string> {
  const extraEnv = { GIT_INDEX_FILE: copiedIndexPath, GIT_OPTIONAL_LOCKS: '0' };
  if (unmergedEntries.length > 0) {
    const uniquePaths = [...new Set(unmergedEntries.map((entry) => entry.path))];
    await gitExec(['update-index', '--force-remove', '-z', '--stdin'], worktreePath, {
      extraEnv,
      input: `${uniquePaths.join('\0')}\0`,
    });
  }
  const { stdout } = await gitExec(['write-tree'], worktreePath, { extraEnv });
  return stdout.trim();
}

async function buildTreeFromIndexEntries(
  worktreePath: string,
  tempDir: string,
  name: string,
  entries: ReadonlyArray<{ mode: string; sha: string; path: string }>,
): Promise<string> {
  const tempIndex = path.join(tempDir, `${name}.index`);
  const extraEnv = { GIT_INDEX_FILE: tempIndex, GIT_OPTIONAL_LOCKS: '0' };
  const payload = `${entries.map((entry) => `${entry.mode} ${entry.sha} 0\t${entry.path}`).join('\0')}\0`;
  await gitExec(['update-index', '-z', '--index-info'], worktreePath, { extraEnv, input: payload });
  const { stdout } = await gitExec(['write-tree'], worktreePath, { extraEnv });
  return stdout.trim();
}

async function buildGitDirStateTree(
  worktreePath: string,
  tempDir: string,
  files: ReadonlyMap<string, Buffer>,
): Promise<string> {
  const ordered = [...files.entries()].sort(([a], [b]) => a.localeCompare(b));
  const blobDir = path.join(tempDir, 'gitdir-blobs');
  await fs.mkdir(blobDir, { recursive: true });
  const tempPaths: string[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const tempFile = path.join(blobDir, `${i}.bin`);
    await fs.writeFile(tempFile, ordered[i][1]);
    tempPaths.push(tempFile);
  }
  const shas: string[] = [];
  for (let start = 0; start < tempPaths.length; start += MAX_HASH_OBJECT_BATCH) {
    const chunk = tempPaths.slice(start, start + MAX_HASH_OBJECT_BATCH);
    const { stdout } = await gitExec(
      ['hash-object', '-w', '--no-filters', '--', ...chunk],
      worktreePath,
      { extraEnv: { GIT_OPTIONAL_LOCKS: '0' } },
    );
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length !== chunk.length) {
      throw new WorktreeUnmergedIndexError('unexpected git hash-object output count');
    }
    shas.push(...lines);
  }
  const entries = ordered.map(([relPosix], index) => ({
    mode: '100644',
    sha: shas[index],
    path: relPosix,
  }));
  return buildTreeFromIndexEntries(worktreePath, tempDir, 'gitdir', entries);
}

function extractCandidateOids(files: ReadonlyMap<string, Buffer>): {
  commitCandidates: string[];
  requiredCommits: Set<string>;
  autoMergeCandidate: string | null;
} {
  const commitSet = new Set<string>();
  const requiredCommits = new Set<string>();
  let autoMergeCandidate: string | null = null;

  for (const [relPosix, content] of files) {
    const text = content.toString('utf8');
    if (AUTOSTASH_FILES.has(relPosix) || relPosix.startsWith(REWRITTEN_REF_PREFIX)) {
      const oid = text.trim();
      if (!isValidGitOid(oid)) throw new WorktreeUnmergedIndexError(`invalid Git operation commit: ${relPosix}`);
      commitSet.add(oid);
      requiredCommits.add(oid);
      continue;
    }
    if (relPosix === 'AUTO_MERGE') {
      const line = text.trim();
      if (OID_PATTERN.test(line)) autoMergeCandidate = line;
      continue;
    }
    if (COMMIT_OID_LINE_FILES.has(relPosix)) {
      for (const rawLine of text.split(/\r?\n/)) {
        const token = rawLine.trim();
        if (OID_PATTERN.test(token)) commitSet.add(token);
      }
      continue;
    }
    if (COMMIT_PAIR_FILES.has(relPosix)) {
      for (const rawLine of text.split(/\r?\n/)) {
        for (const token of rawLine.trim().split(/\s+/)) {
          if (OID_PATTERN.test(token)) commitSet.add(token);
        }
      }
      continue;
    }
    if (TODO_OID_FILES.has(relPosix)) {
      for (const rawLine of text.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 2 && TODO_OID_COMMANDS.has(parts[0]) && SHORT_OID_PATTERN.test(parts[1])) {
          commitSet.add(parts[1]);
        } else if (parts.length >= 3 && (parts[0] === 'merge' || parts[0] === 'm')
          && (parts[1] === '-C' || parts[1] === '-c') && SHORT_OID_PATTERN.test(parts[2])) {
          commitSet.add(parts[2]);
        }
      }
    }
  }

  return { commitCandidates: [...commitSet], requiredCommits, autoMergeCandidate };
}

async function resolvePinnedObjects(
  worktreePath: string,
  commitCandidates: readonly string[],
  requiredCommits: ReadonlySet<string>,
  autoMergeCandidate: string | null,
): Promise<{ pinnedCommits: string[]; autoMergeTree: string | null }> {
  const queries: string[] = commitCandidates.map((oid) => `${oid}^{commit}`);
  const autoMergeIndex = autoMergeCandidate ? queries.length : -1;
  if (autoMergeCandidate) queries.push(`${autoMergeCandidate}^{tree}`);
  if (queries.length === 0) return { pinnedCommits: [], autoMergeTree: null };

  const { stdout } = await gitExec(
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    worktreePath,
    {
      extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
      input: `${queries.join('\n')}\n`,
    },
  );
  const lines = stdout.split(/\r?\n/);
  const pinnedCommits = new Set<string>();
  let autoMergeTree: string | null = null;
  for (let i = 0; i < queries.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const [type, oid] = line.split(' ');
    if (i === autoMergeIndex) {
      if (type === 'tree' && OID_PATTERN.test(oid ?? '')) autoMergeTree = oid;
    } else if (type === 'commit' && OID_PATTERN.test(oid ?? '')) {
      pinnedCommits.add(oid);
    }
  }
  for (const oid of requiredCommits) {
    if (!pinnedCommits.has(oid)) throw new WorktreeUnmergedIndexError('missing Git operation commit');
  }
  return { pinnedCommits: [...pinnedCommits], autoMergeTree };
}

async function commitTreeWithBoundedParents(
  worktreePath: string,
  tree: string,
  parents: readonly string[],
  message: string,
  identityEnv: Record<string, string>,
): Promise<string> {
  if (parents.length <= MAX_COMMIT_PARENTS_PER_STEP) {
    const args = ['commit-tree', tree];
    for (const parent of parents) args.push('-p', parent);
    args.push('-m', message);
    const { stdout } = await gitExec(args, worktreePath, { extraEnv: identityEnv });
    return stdout.trim();
  }
  let carry = parents[0];
  const rest = parents.slice(1);
  for (let start = 0; start < rest.length; start += MAX_COMMIT_PARENTS_PER_STEP - 1) {
    const slice = rest.slice(start, start + MAX_COMMIT_PARENTS_PER_STEP - 1);
    const isLast = start + slice.length >= rest.length;
    const args = ['commit-tree', tree, '-p', carry];
    for (const parent of slice) args.push('-p', parent);
    args.push('-m', isLast ? message : `${message} (chain)`);
    const { stdout } = await gitExec(args, worktreePath, { extraEnv: identityEnv });
    carry = stdout.trim();
  }
  return carry;
}

export interface CapturedConflictState {
  conflictTree: string;
  conflictCommit: string;
}

export const WORKTREE_HEAD_HISTORY_PATHS = ['logs/HEAD', 'ORIG_HEAD', 'FETCH_HEAD'] as const;
const MAX_HEAD_HISTORY_BYTES = 2 * 1024 * 1024;
const MAX_HEAD_HISTORY_COMMITS = 4096;

type HeadHistoryPath = (typeof WORKTREE_HEAD_HISTORY_PATHS)[number];
export type WorktreeHeadHistory = ReadonlyMap<HeadHistoryPath, Buffer>;

function sameHistoryFile(before: BigIntStats, after: BigIntStats): boolean {
  return after.isFile() && formatDirectoryIdentity(before) === formatDirectoryIdentity(after)
    && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function readHeadHistoryFile(gitDir: string, name: HeadHistoryPath): Promise<Buffer | null> {
  const file = path.join(gitDir, name);
  let before: BigIntStats;
  try {
    if (name === 'logs/HEAD' && !(await fs.lstat(path.join(gitDir, 'logs'), { bigint: true })).isDirectory()) {
      throw new WorktreeGitStateLockedError('unsafe worktree reflog directory');
    }
    before = await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!before.isFile() || before.size > BigInt(MAX_HEAD_HISTORY_BYTES)) {
    throw new WorktreeHeadHistoryError('unsupported worktree history file');
  }
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameHistoryFile(before, await handle.stat({ bigint: true }))) throw new WorktreeGitStateLockedError();
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new WorktreeGitStateLockedError();
      offset += bytesRead;
    }
    if (!sameHistoryFile(before, await handle.stat({ bigint: true }))
      || !sameHistoryFile(before, await fs.lstat(file, { bigint: true }))) throw new WorktreeGitStateLockedError();
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readWorktreeHeadHistory(gitDir: string): Promise<WorktreeHeadHistory> {
  const history = new Map<HeadHistoryPath, Buffer>();
  for (const name of WORKTREE_HEAD_HISTORY_PATHS) {
    const bytes = await readHeadHistoryFile(gitDir, name);
    if (bytes !== null) history.set(name, bytes);
  }
  return history;
}

export async function worktreeHeadHistoryMatches(
  gitDir: string, expected: WorktreeHeadHistory, allowMissing = false,
): Promise<boolean> {
  try {
    const live = await readWorktreeHeadHistory(gitDir);
    return (allowMissing || live.size === expected.size)
      && [...live].every(([name, bytes]) => {
        const recorded = expected.get(name);
        return recorded !== undefined && bytes.equals(recorded);
      });
  } catch {
    return false;
  }
}

export async function captureWorktreeHeadHistory(
  worktreePath: string, tempDir: string, head: string, identity: Record<string, string>, history: WorktreeHeadHistory,
): Promise<CapturedConflictState> {
  const commits = new Set<string>();
  const remember = (oid: string) => {
    if (oid.length !== head.length || !isValidGitOid(oid)) throw new WorktreeHeadHistoryError('invalid worktree history object ID');
    if (!/^0+$/.test(oid)) commits.add(oid);
    if (commits.size > MAX_HEAD_HISTORY_COMMITS) throw new WorktreeHeadHistoryError('worktree history exceeds snapshot limit');
  };
  const originalHead = history.get('ORIG_HEAD');
  if (originalHead) remember(originalHead.toString('ascii').trim());
  const reflog = history.get('logs/HEAD');
  if (reflog?.length) {
    const lines = reflog.toString('latin1').split('\n');
    if (lines.pop() !== '') throw new WorktreeHeadHistoryError('incomplete worktree reflog');
    for (const line of lines) {
      const [oldHead, newHead = ''] = line.split(' ', 2);
      remember(oldHead);
      remember(newHead);
    }
  }
  const fetchedHead = history.get('FETCH_HEAD');
  if (fetchedHead?.length) {
    const lines = fetchedHead.toString('latin1').split('\n');
    if (lines.pop() !== '') throw new WorktreeHeadHistoryError('incomplete worktree FETCH_HEAD');
    for (const line of lines) {
      const [oid, marker, source] = line.split('\t', 3);
      if (!source || (marker !== '' && marker !== 'not-for-merge') || /^0+$/.test(oid)) {
        throw new WorktreeHeadHistoryError('invalid worktree FETCH_HEAD entry');
      }
      remember(oid);
    }
  }
  const { pinnedCommits } = await resolvePinnedObjects(worktreePath, [...commits], commits, null).catch((error: unknown) => {
    if (error instanceof WorktreeUnmergedIndexError) throw new WorktreeHeadHistoryError('worktree history references a missing or unsupported commit object');
    throw error;
  });
  const encoded = new Map([...history].map(([name, bytes]) => [name, Buffer.from(bytes.toString('base64'), 'ascii')]));
  const historyTree = await buildGitDirStateTree(worktreePath, tempDir, encoded);
  const { stdout } = await gitExec(['mktree'], worktreePath, { input: '040000 tree ' + historyTree + '\thead-history\n' });
  const conflictTree = stdout.trim();
  const conflictCommit = await commitTreeWithBoundedParents(
    worktreePath, conflictTree, [head, ...pinnedCommits.filter((oid) => oid !== head)], 'Worktree HEAD history recovery', identity,
  );
  return { conflictTree, conflictCommit };
}

export async function restoreWorktreeHeadHistory(
  worktreePath: string, historyTree: string, guardHeld: () => boolean,
): Promise<boolean> {
  const { stdout } = await gitExec(['ls-tree', '-z', historyTree], worktreePath);
  const [header, treePath, ...rest] = stdout.split(/\t|\0/);
  const [mode, type, tree] = header.split(' ');
  if (mode !== '040000' || type !== 'tree' || !isValidGitOid(tree) || treePath !== 'head-history'
    || rest.length !== 1 || rest[0] !== '') return false;
  const gitDir = await resolveWorktreeGitDir(worktreePath);
  const expected = new Map<HeadHistoryPath, Buffer>();
  for (const item of await listSubtreeBlobs(worktreePath, tree)) {
    const name = WORKTREE_HEAD_HISTORY_PATHS.find((candidate) => candidate === item.path);
    if (!name || item.mode !== '100644' || item.type !== 'blob') return false;
    const { stdout: base64 } = await gitExec(['cat-file', 'blob', item.sha], worktreePath, { maxBuffer: MAX_HEAD_HISTORY_BYTES * 2 });
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > MAX_HEAD_HISTORY_BYTES || bytes.toString('base64') !== base64) return false;
    expected.set(name, bytes);
  }
  if (!(await worktreeHeadHistoryMatches(gitDir, expected, true))) return false;
  for (const [name, bytes] of expected) {
    const current = await readHeadHistoryFile(gitDir, name);
    if (current !== null) {
      if (!current.equals(bytes)) return false;
      continue;
    }
    if (!guardHeld()) return false;
    const segments = name.split('/');
    const dir = await ensureSafeSubdir(gitDir, segments.slice(0, -1));
    const target = path.join(dir, segments[segments.length - 1]);
    const temp = path.join(dir, '.cindy-history-' + randomUUID());
    await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    try {
      if (!guardHeld()) return false;
      await fs.link(temp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    } finally {
      await fs.unlink(temp);
    }
  }
  return worktreeHeadHistoryMatches(gitDir, expected);
}

export async function captureWorktreeConflictState(
  worktreePath: string,
  tempDir: string,
  unmergedEntries: readonly UnmergedIndexEntry[],
  head: string,
  identityEnv: Record<string, string>,
  resolvedGitDir?: string,
): Promise<CapturedConflictState | null> {
  const gitDir = resolvedGitDir ?? await resolveWorktreeGitDir(worktreePath);
  const { hasActiveOp, files: gitdirFiles } = await readGitOperationFiles(worktreePath, gitDir, {
    collectCompanions: unmergedEntries.length > 0,
    collectOrphanHistory: true,
  });
  if (unmergedEntries.length === 0 && !hasActiveOp && gitdirFiles.size === 0) return null;

  const topEntries: Array<{ name: string; sha: string }> = [];

  for (const stage of ['1', '2', '3'] as const) {
    const stageEntries = unmergedEntries.filter((entry) => entry.stage === stage);
    if (stageEntries.length === 0) continue;
    const stageTree = await buildTreeFromIndexEntries(worktreePath, tempDir, `stage${stage}`, stageEntries);
    topEntries.push({ name: `stage${stage}`, sha: stageTree });
  }

  let pinnedCommits: string[] = [];
  if (gitdirFiles.size > 0) {
    const gitdirTree = await buildGitDirStateTree(worktreePath, tempDir, gitdirFiles);
    topEntries.push({ name: 'gitdir', sha: gitdirTree });
    const { commitCandidates, requiredCommits, autoMergeCandidate } = extractCandidateOids(gitdirFiles);
    const resolved = await resolvePinnedObjects(worktreePath, commitCandidates, requiredCommits, autoMergeCandidate);
    pinnedCommits = resolved.pinnedCommits;
    if (resolved.autoMergeTree) {
      topEntries.push({ name: 'auto-merge', sha: resolved.autoMergeTree });
    }
  }

  if (topEntries.length === 0) return null;

  topEntries.sort((a, b) => a.name.localeCompare(b.name));
  const mktreeInput = `${topEntries.map((entry) => `040000 tree ${entry.sha}\t${entry.name}`).join('\n')}\n`;
  const { stdout: conflictTreeRaw } = await gitExec(['mktree'], worktreePath, {
    extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
    input: mktreeInput,
  });
  const conflictTree = conflictTreeRaw.trim();
  const uniqueParents = [head, ...pinnedCommits.filter((sha) => sha !== head)];
  const conflictCommit = await commitTreeWithBoundedParents(
    worktreePath,
    conflictTree,
    uniqueParents,
    'Worktree conflict state recovery',
    identityEnv,
  );
  return { conflictTree, conflictCommit };
}

interface ParsedConflictTree {
  stages: Record<'1' | '2' | '3', Map<string, { mode: string; sha: string }>>;
  gitdirTreeSha: string | null;
  gitdirBlobs: Map<string, string>;
}

async function listSubtreeBlobs(
  worktreePath: string,
  treeSha: string,
): Promise<Array<{ mode: string; type: string; sha: string; path: string }>> {
  const { stdout } = await gitExec(['ls-tree', '-r', '-z', treeSha], worktreePath, {
    extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  });
  const items: Array<{ mode: string; type: string; sha: string; path: string }> = [];
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) throw new Error('malformed ls-tree entry');
    const [mode, type, sha] = record.slice(0, tabIdx).split(' ');
    const relPath = record.slice(tabIdx + 1);
    if (!mode || !type || !OID_PATTERN.test(sha ?? '') || !relPath) {
      throw new Error('invalid ls-tree entry');
    }
    items.push({ mode, type, sha, path: relPath });
  }
  return items;
}

async function readConflictTree(
  worktreePath: string,
  conflictTree: string,
): Promise<ParsedConflictTree> {
  if (!isValidGitOid(conflictTree)) throw new Error('invalid conflict tree oid');
  const { stdout } = await gitExec(['ls-tree', '-z', conflictTree], worktreePath, {
    extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
  });
  const topLevel = new Map<string, string>();
  for (const record of stdout.split('\0')) {
    if (!record) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx <= 0) throw new Error('malformed conflict tree header');
    const [mode, type, sha] = record.slice(0, tabIdx).split(' ');
    const name = record.slice(tabIdx + 1);
    if (mode !== '040000' || type !== 'tree' || !OID_PATTERN.test(sha ?? '') || !CONFLICT_TREE_ENTRIES.has(name)) {
      throw new Error(`unexpected conflict tree entry: ${name}`);
    }
    topLevel.set(name, sha);
  }

  const stages: ParsedConflictTree['stages'] = {
    '1': new Map(),
    '2': new Map(),
    '3': new Map(),
  };
  for (const stage of ['1', '2', '3'] as const) {
    const sha = topLevel.get(`stage${stage}`);
    if (!sha) continue;
    for (const item of await listSubtreeBlobs(worktreePath, sha)) {
      if (!UNMERGED_MODE_PATTERN.test(item.mode)) {
        throw new Error(`unexpected mode in stage${stage}: ${item.mode}`);
      }
      stages[stage].set(item.path, { mode: item.mode, sha: item.sha });
    }
  }

  const gitdirTreeSha = topLevel.get('gitdir') ?? null;
  const gitdirBlobs = new Map<string, string>();
  if (gitdirTreeSha) {
    for (const item of await listSubtreeBlobs(worktreePath, gitdirTreeSha)) {
      if (item.mode !== '100644' || item.type !== 'blob' || !isAllowedGitStatePath(item.path)) {
        throw new Error(`disallowed gitdir entry in conflict tree: ${item.path}`);
      }
      gitdirBlobs.set(item.path, item.sha);
    }
  }

  return { stages, gitdirTreeSha, gitdirBlobs };
}

export async function liveConflictStateMatches(
  worktreePath: string,
  expectedIndexTree: string,
  expectedConflictTree: string,
  oidLength = expectedConflictTree.length,
  { allowPartialRestore = false }: { allowPartialRestore?: boolean } = {},
): Promise<boolean> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-conflict-check-'));
  const copiedIndex = path.join(temp, 'index');
  try {
    const parsed = await readConflictTree(worktreePath, expectedConflictTree);
    const { indexPath, gitDir } = await resolveWorktreeIndexAndGitDir(worktreePath);
    const indexStat = await fs.stat(indexPath);
    await fs.copyFile(indexPath, copiedIndex);
    await fs.utimes(copiedIndex, Math.floor(indexStat.atimeMs / 1000), Math.floor(indexStat.mtimeMs / 1000));

    const extraEnv = { GIT_INDEX_FILE: copiedIndex, GIT_OPTIONAL_LOCKS: '0' };
    const liveUnmerged = await readUnmergedIndexEntries(worktreePath, extraEnv);
    const stage0OnlyDuringRestore = allowPartialRestore && liveUnmerged.length === 0;
    if (!stage0OnlyDuringRestore) {
      const liveStages: Record<'1' | '2' | '3', Map<string, { mode: string; sha: string }>> = {
        '1': new Map(),
        '2': new Map(),
        '3': new Map(),
      };
      for (const entry of liveUnmerged) {
        liveStages[entry.stage].set(entry.path, { mode: entry.mode, sha: entry.sha });
      }
      for (const stage of ['1', '2', '3'] as const) {
        const expected = parsed.stages[stage];
        const live = liveStages[stage];
        if (live.size !== expected.size) return false;
        for (const [filePath, exp] of expected) {
          const cur = live.get(filePath);
          if (!cur || cur.mode !== exp.mode || cur.sha !== exp.sha) return false;
        }
      }
    }

    const liveStage0 = await computeStage0IndexTree(worktreePath, copiedIndex, liveUnmerged);
    if (liveStage0 !== expectedIndexTree) return false;

    const { files: liveGitdir } = await readGitOperationFiles(worktreePath, gitDir, {
      collectCompanions: liveUnmerged.length > 0,
      collectOrphanHistory: true,
    });
    if (allowPartialRestore) {
      for (const [relPosix, liveBuf] of liveGitdir) {
        const expectedSha = parsed.gitdirBlobs.get(relPosix);
        if (!expectedSha || gitBlobSha(liveBuf, oidLength) !== expectedSha) return false;
      }
      return true;
    }
    if (liveGitdir.size !== parsed.gitdirBlobs.size) return false;
    for (const [relPosix, expectedSha] of parsed.gitdirBlobs) {
      const liveBuf = liveGitdir.get(relPosix);
      if (!liveBuf || gitBlobSha(liveBuf, oidLength) !== expectedSha) return false;
    }
    return true;
  } catch (error) {
    if (error instanceof GitExecError || error instanceof WorktreeUnmergedIndexError
      || error instanceof WorktreeGitStateLockedError) {
      return false;
    }
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function ensureSafeSubdir(rootDir: string, segments: readonly string[]): Promise<string> {
  let current = rootDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error(`unsafe git state directory: ${segment}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await fs.mkdir(current);
    }
  }
  return current;
}

export async function restoreWorktreeConflictState(
  worktreePath: string,
  indexTree: string,
  conflictTree: string,
): Promise<void> {
  if (!isValidGitOid(indexTree) || !isValidGitOid(conflictTree)) {
    throw new Error('invalid conflict restore snapshot oids');
  }
  const gitDir = await resolveWorktreeGitDir(worktreePath);
  const parsed = await readConflictTree(worktreePath, conflictTree);

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-conflict-restore-'));
  try {
    const extractedDir = path.join(temp, 'gitdir');
    if (parsed.gitdirTreeSha && parsed.gitdirBlobs.size > 0) {
      await fs.mkdir(extractedDir, { recursive: true });
      const tempIndex = path.join(temp, 'gitdir.index');
      const extractEnv = {
        GIT_DIR: gitDir,
        GIT_WORK_TREE: extractedDir,
        GIT_INDEX_FILE: tempIndex,
        GIT_OPTIONAL_LOCKS: '0',
      };
      await gitExec(['read-tree', parsed.gitdirTreeSha], extractedDir, { extraEnv: extractEnv });
      await gitExec(
        ['-c', 'core.autocrlf=false', '-c', 'core.symlinks=false', 'checkout-index', '--all', '--force'],
        extractedDir,
        { extraEnv: extractEnv },
      );
    }

    const writeGitDirFile = async (relPosix: string): Promise<void> => {
      const segments = relPosix.split('/');
      const parentDir = await ensureSafeSubdir(gitDir, segments.slice(0, -1));
      const targetPath = path.join(parentDir, segments[segments.length - 1]);
      try {
        const existing = await fs.lstat(targetPath);
        if (!existing.isFile() || existing.isSymbolicLink()) {
          throw new Error(`unsafe git state file: ${relPosix}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const sourcePath = path.join(extractedDir, ...segments);
      const bytes = await fs.readFile(sourcePath);
      const tmpTarget = path.join(parentDir, `.${segments[segments.length - 1]}.${randomUUID()}.tmp`);
      try {
        await fs.writeFile(tmpTarget, bytes);
        await fs.rename(tmpTarget, targetPath);
      } finally {
        await fs.rm(tmpTarget, { force: true });
      }
    };

    const companionPaths: string[] = [];
    const triggerPaths: string[] = [];
    const refUpdates: string[] = [];
    const liveRefs = [...parsed.gitdirBlobs.keys()].some((name) => name.startsWith(REWRITTEN_REF_PREFIX))
      ? await readRewrittenRefs(worktreePath)
      : new Map<string, string>();
    if (parsed.gitdirTreeSha && parsed.gitdirBlobs.size > 0) {
      for (const [relPosix, expectedSha] of parsed.gitdirBlobs) {
        if (relPosix.startsWith(REWRITTEN_REF_PREFIX)) {
          const bytes = await fs.readFile(path.join(extractedDir, ...relPosix.split('/')));
          const oid = bytes.toString('utf8').trim();
          if (!isValidGitOid(oid) || gitBlobSha(bytes, conflictTree.length) !== expectedSha) {
            throw new Error('invalid rebase label in conflict snapshot');
          }
          const existing = liveRefs.get(relPosix);
          if (existing === oid) continue;
          if (existing) throw new Error('rebase label changed during restore');
          refUpdates.push(`option no-deref\0create ${relPosix}\0${oid}\0`);
        } else if (GIT_OP_COMPANION_FILES.includes(relPosix as (typeof GIT_OP_COMPANION_FILES)[number])) {
          companionPaths.push(relPosix);
        } else {
          triggerPaths.push(relPosix);
        }
      }
    }

    for (const relPosix of companionPaths) {
      await writeGitDirFile(relPosix);
    }
    if (!parsed.gitdirBlobs.has('ORIG_HEAD')) {
      await fs.rm(path.join(gitDir, 'ORIG_HEAD'), { force: true });
    }

    await gitExec(['read-tree', indexTree], worktreePath);

    const unmergedLines: string[] = [];
    for (const stage of ['1', '2', '3'] as const) {
      for (const [filePath, { mode, sha }] of parsed.stages[stage]) {
        unmergedLines.push(`${mode} ${sha} ${stage}\t${filePath}`);
      }
    }
    if (unmergedLines.length > 0) {
      await gitExec(['update-index', '-z', '--index-info'], worktreePath, {
        input: `${unmergedLines.join('\0')}\0`,
      });
    }

    for (const relPosix of triggerPaths) {
      await writeGitDirFile(relPosix);
    }

    if (refUpdates.length > 0) {
      await gitExec(['update-ref', '--stdin', '-z'], worktreePath, { input: refUpdates.join('') });
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}
