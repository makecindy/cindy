import { promises as fs } from 'node:fs';
import path from 'node:path';

import { runGit } from './gitRunner.js';
import { hasReviewFileExecutionBackend } from './reviewFileRunner.js';
import type {
  FileStatus,
  GitIndexStatus,
  GitInProgressState,
  GitOperationKind,
  GitWorktreeStatus,
  ReviewScope,
  ReviewStatus,
} from './types.js';

const STATUS_MAX_STDOUT_BYTES = 128 * 1024 * 1024;
const GITFILE_MAX_BYTES = 64 * 1024;

export interface PorcelainObjectOids {
  headOid: string | null;
  indexOid: string | null;
}

const porcelainObjectOids = new WeakMap<ReviewStatus, ReadonlyMap<string, PorcelainObjectOids>>();

export function getPorcelainObjectOids(status: ReviewStatus): ReadonlyMap<string, PorcelainObjectOids> | undefined {
  return porcelainObjectOids.get(status);
}

function normalizePorcelainOid(raw: string | undefined): string | null {
  if (!raw || !/^[0-9a-f]{4,64}$/iu.test(raw) || /^0+$/u.test(raw)) return null;
  return raw;
}

function indexStatusFromCode(code: string): GitIndexStatus {
  switch (code) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'typechange';
    case 'U':
      return 'unmerged';
    default:
      return null;
  }
}

function worktreeStatusFromCode(code: string): GitWorktreeStatus {
  switch (code) {
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'T':
      return 'typechange';
    case 'U':
      return 'unmerged';
    default:
      return null;
  }
}

function splitFixedFields(record: string, fieldCount: number): { fields: string[]; rest: string } | null {
  const fields: string[] = [];
  let start = 0;
  for (let i = 0; i < fieldCount; i += 1) {
    const idx = record.indexOf(' ', start);
    if (idx < 0) return null;
    fields.push(record.slice(start, idx));
    start = idx + 1;
  }
  return { fields, rest: record.slice(start) };
}

function isSubmoduleField(sub: string): boolean {
  return sub.length > 0 && sub[0] === 'S';
}

function makeSources(indexStatus: GitIndexStatus, worktreeStatus: GitWorktreeStatus, isUntracked: boolean): Array<'staged' | 'unstaged'> {
  const sources: Array<'staged' | 'unstaged'> = [];
  if (indexStatus) sources.push('staged');
  if (worktreeStatus || isUntracked) sources.push('unstaged');
  return sources;
}

export function parsePorcelainV2Status(stdout: string, baseScope: ReviewScope): ReviewStatus {
  const records = stdout.split('\0');
  const files: FileStatus[] = [];
  const objectOids = new Map<string, PorcelainObjectOids>();
  const scope = { ...baseScope, aheadBehind: { ...baseScope.aheadBehind } };
  let i = 0;
  while (i < records.length) {
    const record = records[i];
    i += 1;
    if (!record) continue;

    if (record.startsWith('# ')) {
      const line = record.slice(2);
      if (line.startsWith('branch.oid ')) {
        const oid = line.slice('branch.oid '.length).trim();
        scope.headOid = oid === '(initial)' ? null : oid;
        scope.isUnborn = oid === '(initial)';
      } else if (line.startsWith('branch.head ')) {
        const head = line.slice('branch.head '.length).trim();
        scope.isDetached = head === '(detached)';
        scope.branch = scope.isDetached ? null : head;
      } else if (line.startsWith('branch.upstream ')) {
        scope.aheadBehind.upstream = line.slice('branch.upstream '.length).trim() || null;
      } else if (line.startsWith('branch.ab ')) {
        const m = /\+(\d+)\s+-(\d+)/.exec(line.slice('branch.ab '.length));
        if (m) {
          scope.aheadBehind.ahead = Number(m[1]);
          scope.aheadBehind.behind = Number(m[2]);
          scope.aheadBehind.stale = true;
        }
      }
      continue;
    }

    const tag = record[0];
    if (tag === '1') {
      const parsed = splitFixedFields(record, 8);
      if (!parsed) continue;
      const [, xy, sub] = parsed.fields;
      const indexStatus = indexStatusFromCode(xy[0] ?? '.');
      const worktreeStatus = worktreeStatusFromCode(xy[1] ?? '.');
      const isSubmodule = isSubmoduleField(sub);
      files.push({
        path: parsed.rest,
        oldPath: null,
        indexStatus,
        worktreeStatus,
        isUntracked: false,
        isUnmerged: indexStatus === 'unmerged' || worktreeStatus === 'unmerged',
        isSubmodule,
        sources: makeSources(indexStatus, worktreeStatus, false),
        rawXY: xy,
      });
      if (!isSubmodule) {
        objectOids.set(parsed.rest, {
          headOid: normalizePorcelainOid(parsed.fields[6]),
          indexOid: normalizePorcelainOid(parsed.fields[7]),
        });
      }
      continue;
    }

    if (tag === '2') {
      const parsed = splitFixedFields(record, 9);
      if (!parsed) continue;
      const [, xy, sub] = parsed.fields;
      const newPath = parsed.rest;
      const oldPath = records[i] || null;
      i += 1;
      const indexStatus = indexStatusFromCode(xy[0] ?? '.');
      const worktreeStatus = worktreeStatusFromCode(xy[1] ?? '.');
      const isSubmodule = isSubmoduleField(sub);
      files.push({
        path: newPath,
        oldPath,
        indexStatus,
        worktreeStatus,
        isUntracked: false,
        isUnmerged: indexStatus === 'unmerged' || worktreeStatus === 'unmerged',
        isSubmodule,
        sources: makeSources(indexStatus, worktreeStatus, false),
        rawXY: xy,
      });
      if (!isSubmodule) {
        objectOids.set(newPath, {
          headOid: normalizePorcelainOid(parsed.fields[6]),
          indexOid: normalizePorcelainOid(parsed.fields[7]),
        });
      }
      continue;
    }

    if (tag === '?') {
      const filePath = record.slice(2);
      if (!filePath || filePath.endsWith('/')) continue;
      files.push({
        path: filePath,
        oldPath: null,
        indexStatus: null,
        worktreeStatus: 'untracked',
        isUntracked: true,
        isUnmerged: false,
        isSubmodule: false,
        sources: ['unstaged'],
        rawXY: '??',
      });
      continue;
    }

    if (tag === 'u') {
      const parsed = splitFixedFields(record, 10);
      if (!parsed) continue;
      const [, xy, sub] = parsed.fields;
      const isSubmodule = isSubmoduleField(sub);
      files.push({
        path: parsed.rest,
        oldPath: null,
        indexStatus: 'unmerged',
        worktreeStatus: 'unmerged',
        isUntracked: false,
        isUnmerged: true,
        isSubmodule,
        sources: ['staged', 'unstaged'],
        rawXY: xy,
      });
      if (!isSubmodule) {
        const h1 = normalizePorcelainOid(parsed.fields[7]);
        const h2 = normalizePorcelainOid(parsed.fields[8]);
        const h3 = normalizePorcelainOid(parsed.fields[9]);
        objectOids.set(parsed.rest, {
          headOid: h1,
          indexOid: h3 ?? h2 ?? h1,
        });
      }
    }
  }

  const stagedCount = files.filter((f) => f.sources.includes('staged')).length;
  const unstagedCount = files.filter((f) => f.sources.includes('unstaged')).length;
  const untrackedCount = files.filter((f) => f.isUntracked).length;
  const unmergedCount = files.filter((f) => f.isUnmerged).length;
  const writeDisabledReasons: string[] = [];
  if (scope.isDetached) writeDisabledReasons.push('detached');
  if (scope.isUnborn) writeDisabledReasons.push('unborn');
  if (unmergedCount > 0) writeDisabledReasons.push('unmerged');
  if (scope.source === 'remote') writeDisabledReasons.push('remote-ssh');

  const status: ReviewStatus = {
    scope,
    files,
    stagedCount,
    unstagedCount,
    untrackedCount,
    unmergedCount,
    inProgress: [],
    writeDisabledReasons,
    dirty: stagedCount + unstagedCount > 0,
  };
  porcelainObjectOids.set(status, objectOids);
  return status;
}

const OPERATION_MARKERS: Array<{ name: string; kind: GitOperationKind }> = [
  { name: 'MERGE_HEAD', kind: 'merge' },
  { name: 'REBASE_HEAD', kind: 'rebase' },
  { name: 'rebase-merge', kind: 'rebase' },
  { name: 'rebase-apply', kind: 'rebase' },
  { name: 'CHERRY_PICK_HEAD', kind: 'cherry-pick' },
  { name: 'SQUASH_MSG', kind: 'squash' },
];

function hasGitDirEnvOverride(): boolean {
  return Object.keys(process.env).some(
    (key) => /^(?:GIT_DIR|GIT_COMMON_DIR)$/i.test(key) && Boolean(process.env[key]?.trim()),
  );
}

async function resolveDirectGitDir(repoRoot: string): Promise<string | null> {
  if (hasGitDirEnvOverride() || hasReviewFileExecutionBackend()) return null;
  const dotGitPath = path.join(repoRoot, '.git');
  try {
    const stat = await fs.stat(dotGitPath);
    if (stat.isDirectory()) return path.resolve(dotGitPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > GITFILE_MAX_BYTES) return null;
    const raw = await fs.readFile(dotGitPath, 'utf8');
    const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(raw);
    if (!match) return null;
    const target = match[1];
    if (!target || target.startsWith(' ') || target.endsWith(' ')) return null;
    const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(repoRoot, target);
    const targetStat = await fs.stat(resolved);
    return targetStat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

async function readGitPath(repoRoot: string, marker: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['rev-parse', '--git-path', marker], { cwd: repoRoot });
    const p = stdout.trim();
    if (!p) return null;
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(repoRoot, p);
  } catch {
    return null;
  }
}

async function resolveGitPathsViaRevParse(
  repoRoot: string,
  markers: readonly string[],
): Promise<Array<string | null>> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(
      ['rev-parse', ...markers.flatMap((marker) => ['--git-path', marker])],
      { cwd: repoRoot },
    ));
  } catch {
    return markers.map(() => null);
  }
  const trimmed = stdout.replace(/\r?\n$/u, '');
  const lines = trimmed ? trimmed.split(/\r?\n/u) : [];
  const usable = stdout.endsWith('\n')
    && lines.length === markers.length
    && lines.every((value, index) => value.length > 0 && !value.includes('\0') && path.basename(value) === markers[index]);
  if (usable) {
    return lines.map((line) => (path.isAbsolute(line) ? path.resolve(line) : path.resolve(repoRoot, line)));
  }
  return Promise.all(markers.map((marker) => readGitPath(repoRoot, marker)));
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function readInProgressState(repoRoot: string): Promise<GitInProgressState[]> {
  const directGitDir = await resolveDirectGitDir(repoRoot);
  const markerPaths = directGitDir
    ? OPERATION_MARKERS.map((marker) => path.join(directGitDir, marker.name))
    : await resolveGitPathsViaRevParse(repoRoot, OPERATION_MARKERS.map((marker) => marker.name));
  const present = await Promise.all(
    markerPaths.map((gitPath) => (gitPath ? exists(gitPath) : Promise.resolve(false))),
  );
  const result: GitInProgressState[] = [];
  for (let i = 0; i < OPERATION_MARKERS.length; i += 1) {
    const gitPath = markerPaths[i];
    if (gitPath && present[i]) {
      result.push({ kind: OPERATION_MARKERS[i].kind, marker: OPERATION_MARKERS[i].name, path: gitPath });
    }
  }
  return result;
}

function emptyDisabledStatus(scope: ReviewScope): ReviewStatus {
  return {
    scope,
    files: [],
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    unmergedCount: 0,
    inProgress: [],
    writeDisabledReasons: ['disabled'],
    dirty: false,
  };
}

interface StagedRenameOrigin {
  oldPath: string;
  status: 'renamed' | 'copied';
  code: 'R' | 'C';
  headOid: string | null;
  indexOid: string | null;
}

function parseStagedRenameOrigin(stdout: string, targetPath: string): StagedRenameOrigin | null {
  const chunks = stdout.split('\0');
  let i = 0;
  while (i < chunks.length) {
    const header = chunks[i];
    i += 1;
    if (!header || !header.startsWith(':')) continue;
    const fields = header.split(' ');
    if (fields.length < 5) continue;
    const statusCode = fields[4] ?? '';
    if (!statusCode.startsWith('R') && !statusCode.startsWith('C')) {
      i += 1;
      continue;
    }
    const oldPath = chunks[i] ?? '';
    const newPath = chunks[i + 1] ?? '';
    i += 2;
    if (newPath !== targetPath || !oldPath) continue;
    const code = statusCode.startsWith('C') ? 'C' : 'R';
    return {
      oldPath,
      status: code === 'C' ? 'copied' : 'renamed',
      code,
      headOid: normalizePorcelainOid(fields[2]),
      indexOid: normalizePorcelainOid(fields[3]),
    };
  }
  return null;
}

async function resolveStagedRenameOrigin(repoRoot: string, targetPath: string): Promise<StagedRenameOrigin | null> {
  const { stdout } = await runGit([
    'diff',
    '--cached',
    '--raw',
    '--no-abbrev',
    '--no-ext-diff',
    '-z',
    '-M',
    '--ignore-submodules=none',
    '--diff-filter=RC',
  ], {
    cwd: repoRoot,
    maxStdoutBytes: STATUS_MAX_STDOUT_BYTES,
  });
  return parseStagedRenameOrigin(stdout, targetPath);
}

export async function readFileStatus(
  scope: ReviewScope,
  target: { path: string; oldPath: string | null },
): Promise<ReviewStatus> {
  if (!scope.repoRoot) return emptyDisabledStatus(scope);
  const pathspecs = Array.from(new Set(
    [target.oldPath, target.path]
      .filter((value): value is string => Boolean(value))
      .map((value) => `:(top,literal)${value}`),
  ));
  const { stdout } = await runGit([
    'status',
    '--porcelain=2',
    '-z',
    '--branch',
    '--renames',
    '--untracked-files=all',
    '--ignore-submodules=none',
    '--',
    ...pathspecs,
  ], {
    cwd: scope.repoRoot,
    maxStdoutBytes: STATUS_MAX_STDOUT_BYTES,
  });
  const status = parsePorcelainV2Status(stdout, scope);
  if (target.oldPath === null && !status.scope.isUnborn) {
    const addedEntry = status.files.find(
      (item) => item.path === target.path && item.indexStatus === 'added',
    );
    if (addedEntry) {
      const origin = await resolveStagedRenameOrigin(scope.repoRoot, target.path);
      if (origin) {
        addedEntry.oldPath = origin.oldPath;
        addedEntry.indexStatus = origin.status;
        addedEntry.rawXY = `${origin.code}${addedEntry.rawXY.slice(1)}`;
        if (!addedEntry.isSubmodule) {
          const nextOids = new Map(porcelainObjectOids.get(status));
          const existingOid = nextOids.get(addedEntry.path);
          nextOids.set(addedEntry.path, {
            headOid: origin.headOid,
            indexOid: origin.indexOid ?? existingOid?.indexOid ?? null,
          });
          porcelainObjectOids.set(status, nextOids);
        }
      }
    }
  }
  return status;
}

export async function readStatus(scope: ReviewScope): Promise<ReviewStatus> {
  if (!scope.repoRoot) return emptyDisabledStatus(scope);
  const { stdout } = await runGit(['status', '--porcelain=2', '-z', '--branch', '--renames', '--untracked-files=all', '--ignore-submodules=none'], {
    cwd: scope.repoRoot,
    maxStdoutBytes: STATUS_MAX_STDOUT_BYTES,
    settleAfterExit: true,
    keepStdoutLimitAfterExit: true,
  });
  const status = parsePorcelainV2Status(stdout, scope);
  status.inProgress = scope.source === 'remote' ? [] : await readInProgressState(scope.repoRoot);
  if (status.inProgress.length > 0) status.writeDisabledReasons.push('in-progress');
  return status;
}
