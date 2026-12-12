import path from 'node:path';
import { promises as fsPromises } from 'node:fs';

import { runGit } from '../git-review/gitRunner.js';
import { isPathInside } from '../git-review/fsPathGuard.js';
import {
  readStagedIndexIdentity,
  splitIntoBatches,
  type IndexIdentityBatchLimits,
} from '../git-review/indexIdentityReader.js';
import { fingerprintReviewCappedWorkspaceFiles } from './reviewCappedWorkspaceFingerprint.js';

const MAX_SUBMODULE_RECURSION_DEPTH = 5;
const MAX_SUBMODULE_DIRTY_ENTRIES = 10_000;
const MAX_MANIFEST_CONTENT_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_CONTENT_PATHS = 10_000;

interface ManifestContentBudget {
  remainingBytes: number;
  remainingPaths: number;
}

function consumePathBudget(budget: ManifestContentBudget, count: number): void {
  budget.remainingPaths -= count;
  if (budget.remainingPaths < 0) {
    throw new ReviewSubmoduleIdentityError(
      `Review submodule manifest exceeds the shared content-path budget of ${MAX_MANIFEST_CONTENT_PATHS}`,
    );
  }
}

export class ReviewSubmoduleIdentityError extends Error {}

export interface ReviewSubmoduleIdentity {
  path: string;
  indexRecord: string;
  headRecord: string;
  subHead: string;
  stagedIdentity: string[];
  statusRecords: string[];
  dirtyContentFingerprint: string | null;
  nested: ReviewSubmoduleIdentity[];
}

export interface ReviewSubmoduleIdentityResult {
  identities: ReviewSubmoduleIdentity[];
  hashedContent: boolean;
}

function literalPathspec(gitPath: string): string {
  return `:(top,literal)${gitPath}`;
}

async function fsRealpath(p: string): Promise<string> {
  return fsPromises.realpath(p);
}

async function readParentRecords(
  repoRoot: string,
  subPath: string,
): Promise<{ indexRecord: string; headRecord: string }> {
  const { stdout: stageOut } = await runGit(
    ['ls-files', '--stage', '-z', '--', literalPathspec(subPath)],
    { cwd: repoRoot, maxStdoutBytes: 1024 * 1024 },
  );
  const indexRows: string[] = [];
  for (const record of stageOut.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0 || record.slice(tab + 1) !== subPath) continue;
    const [mode, oid, stage] = record.slice(0, tab).trim().split(/\s+/);
    if (mode && oid && stage) indexRows.push(`${mode} ${stage} ${oid}`);
  }
  const indexRecord = indexRows.length > 0 ? indexRows.sort().join(',') : 'absent';

  const { stdout: treeOut } = await runGit(
    ['ls-tree', '-z', 'HEAD', '--', literalPathspec(subPath)],
    { cwd: repoRoot, maxStdoutBytes: 1024 * 1024, allowedExitCodes: [0, 128] },
  );
  let headRecord = 'absent';
  for (const record of treeOut.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0 || record.slice(tab + 1) !== subPath) continue;
    const [mode, type, oid] = record.slice(0, tab).trim().split(/\s+/);
    if (mode && type && oid) headRecord = `${mode} ${type} ${oid}`;
  }
  return { indexRecord, headRecord };
}

interface SubStatusEntry {
  staged: boolean;
  worktree: boolean;
  untracked: boolean;
  xy: string;
  path: string;
}

async function readSubStatus(subRoot: string): Promise<SubStatusEntry[]> {
  const { stdout } = await runGit(
    ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none'],
    { cwd: subRoot, maxStdoutBytes: 16 * 1024 * 1024 },
  );
  const entries: SubStatusEntry[] = [];
  for (const record of stdout.split('\0')) {
    if (record.length < 4) continue;
    const x = record[0];
    const y = record[1];
    const entryPath = record.slice(3);
    if (!entryPath) continue;
    if (x === '?' && y === '?') {
      entries.push({ staged: false, worktree: true, untracked: true, xy: '??', path: entryPath });
      continue;
    }
    entries.push({
      staged: x !== ' ' && x !== '?',
      worktree: y !== ' ',
      untracked: false,
      xy: `${x}${y}`,
      path: entryPath,
    });
  }
  if (entries.length > MAX_SUBMODULE_DIRTY_ENTRIES) {
    throw new ReviewSubmoduleIdentityError(
      `Review cannot bind a submodule with more than ${MAX_SUBMODULE_DIRTY_ENTRIES} dirty entries`,
    );
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function readGitlinkPaths(
  subRoot: string,
  candidates: readonly string[],
  batch?: IndexIdentityBatchLimits,
): Promise<Set<string>> {
  if (candidates.length === 0) return new Set();
  const gitlinks = new Set<string>();
  for (const group of splitIntoBatches(candidates, batch)) {
    const { stdout } = await runGit(
      ['ls-files', '--stage', '-z', '--', ...group.map(literalPathspec)],
      { cwd: subRoot, maxStdoutBytes: Math.max(1024 * 1024, group.length * 512) },
    );
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const mode = record.slice(0, tab).trim().split(/\s+/)[0];
      if (mode === '160000') gitlinks.add(record.slice(tab + 1));
    }
    const { stdout: treeOut } = await runGit(
      ['ls-tree', '-z', 'HEAD', '--', ...group.map(literalPathspec)],
      {
        cwd: subRoot,
        maxStdoutBytes: Math.max(1024 * 1024, group.length * 512),
        allowedExitCodes: [0, 128],
      },
    );
    for (const record of treeOut.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      if (tab < 0) continue;
      const mode = record.slice(0, tab).trim().split(/\s+/)[0];
      if (mode === '160000') gitlinks.add(record.slice(tab + 1));
    }
  }
  return gitlinks;
}

function stripTrailingSlash(p: string): string {
  return p.endsWith('/') ? p.slice(0, -1) : p;
}

async function readOneSubmoduleIdentity(
  repoRoot: string,
  subPath: string,
  depth: number,
  budget: ManifestContentBudget,
  batch?: IndexIdentityBatchLimits,
  authorizeRepository?: (root: string) => Promise<void>,
): Promise<{ identity: ReviewSubmoduleIdentity; hashedContent: boolean }> {
  if (depth > MAX_SUBMODULE_RECURSION_DEPTH) {
    throw new ReviewSubmoduleIdentityError(
      `Review cannot bind submodules nested deeper than ${MAX_SUBMODULE_RECURSION_DEPTH} levels`,
    );
  }
  consumePathBudget(budget, 1);
  const { indexRecord, headRecord } = await readParentRecords(repoRoot, subPath);
  const subRoot = path.join(repoRoot, ...subPath.split('/'));

  const uninitialized = {
    identity: {
      path: subPath,
      indexRecord,
      headRecord,
      subHead: 'uninitialized',
      stagedIdentity: [],
      statusRecords: [],
      dirtyContentFingerprint: null,
      nested: [],
    },
    hashedContent: false,
  };
  let subHead: string;
  let subEntry;
  try {
    subEntry = await fsPromises.lstat(subRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return uninitialized;
    throw new ReviewSubmoduleIdentityError(
      `Review cannot stat submodule worktree ${subPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!subEntry.isDirectory()) {
    consumePathBudget(budget, 1);
    const typechangeFingerprint = await fingerprintReviewCappedWorkspaceFiles(
      repoRoot,
      [subPath],
      { byteBudget: budget, symlinkMode: 'link-text' },
    );
    return {
      identity: {
        path: subPath,
        indexRecord,
        headRecord,
        subHead: 'typechange',
        stagedIdentity: [],
        statusRecords: [],
        dirtyContentFingerprint: typechangeFingerprint,
        nested: [],
      },
      hashedContent: true,
    };
  }
  await authorizeRepository?.(subRoot);
  const { stdout: toplevelOut } = await runGit(['rev-parse', '--show-toplevel'], {
    cwd: subRoot,
    maxStdoutBytes: 4096,
  });
  const [toplevelReal, subRootReal] = await Promise.all([
    fsRealpath(toplevelOut.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '')),
    fsRealpath(subRoot),
  ]);
  const repoRootReal = await fsRealpath(repoRoot);
  if (!isPathInside(repoRootReal, subRootReal)) {
    throw new ReviewSubmoduleIdentityError(
      `Review cannot bind submodule ${subPath}: worktree resolves outside its parent repository`,
    );
  }
  if (toplevelReal !== subRootReal) {
    const entries = await fsPromises.readdir(subRoot);
    if (entries.length === 0) return uninitialized;
    throw new ReviewSubmoduleIdentityError(
      `Review cannot bind submodule ${subPath}: worktree directory has no git identity but is not empty`,
    );
  }
  {
    const { stdout } = await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], {
      cwd: subRoot,
      maxStdoutBytes: 1024,
      allowedExitCodes: [0, 1],
    });
    subHead = stdout.trim() || 'unborn';
  }

  const entries = await readSubStatus(subRoot);
  const gitlinkPaths = await readGitlinkPaths(
    subRoot,
    [...new Set(entries.map((entry) => stripTrailingSlash(entry.path)))],
    batch,
  );

  const stagedPaths = entries
    .filter((entry) => entry.staged && !gitlinkPaths.has(stripTrailingSlash(entry.path)))
    .map((entry) => entry.path);
  const worktreePaths = entries
    .filter((entry) => entry.worktree && !gitlinkPaths.has(stripTrailingSlash(entry.path)))
    .map((entry) => entry.path);
  const nestedPaths = [...new Set(
    entries
      .filter((entry) => gitlinkPaths.has(stripTrailingSlash(entry.path)))
      .map((entry) => stripTrailingSlash(entry.path)),
  )];

  consumePathBudget(budget, stagedPaths.length);
  const stagedIdentity = await readStagedIndexIdentity(subRoot, stagedPaths, batch);
  let dirtyContentFingerprint: string | null = null;
  let hashedContent = false;
  if (worktreePaths.length > 0) {
    consumePathBudget(budget, worktreePaths.length);
    dirtyContentFingerprint = await fingerprintReviewCappedWorkspaceFiles(subRoot, worktreePaths, {
      byteBudget: budget,
      symlinkMode: 'link-text',
    });
    hashedContent = true;
  }

  const nested: ReviewSubmoduleIdentity[] = [];
  for (const nestedPath of nestedPaths) {
    const child = await readOneSubmoduleIdentity(subRoot, nestedPath, depth + 1, budget, batch, authorizeRepository);
    nested.push(child.identity);
    hashedContent = hashedContent || child.hashedContent;
  }

  return {
    identity: {
      path: subPath,
      indexRecord,
      headRecord,
      subHead,
      stagedIdentity,
      statusRecords: entries.map((entry) => `${entry.xy} ${entry.path}`).sort(),
      dirtyContentFingerprint,
      nested,
    },
    hashedContent,
  };
}

export async function readReviewSubmoduleIdentity(
  repoRoot: string,
  rawPaths: readonly string[],
  limits?: { maxContentBytes?: number; maxContentPaths?: number; batch?: IndexIdentityBatchLimits },
  authorizeRepository?: (root: string) => Promise<void>,
): Promise<ReviewSubmoduleIdentityResult> {
  const paths = [...new Set(rawPaths)]
    .filter((p) => p.length > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const budget: ManifestContentBudget = {
    remainingBytes: limits?.maxContentBytes ?? MAX_MANIFEST_CONTENT_BYTES,
    remainingPaths: limits?.maxContentPaths ?? MAX_MANIFEST_CONTENT_PATHS,
  };
  const identities: ReviewSubmoduleIdentity[] = [];
  let hashedContent = false;
  for (const subPath of paths) {
    const one = await readOneSubmoduleIdentity(repoRoot, subPath, 1, budget, limits?.batch, authorizeRepository);
    identities.push(one.identity);
    hashedContent = hashedContent || one.hashedContent;
  }
  return { identities, hashedContent };
}
