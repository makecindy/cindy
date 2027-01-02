import { runGit, runGitBuffer, GitRunError } from './gitRunner.js';
import { findGitPatchStart, IGNORE_WHITESPACE_PATCH_ARGS, parseGitDiff, parseGitDiffs } from './diffParser.js';
import {
  hasReviewFileExecutionBackend,
  lstatReviewWorktreePath,
  readReviewWorktreeFile,
  readReviewWorktreePrefix,
} from './reviewFileRunner.js';
import { computeEmptyWorktreeDirOid, computeWorktreeContentOid } from './worktreeFingerprint.js';
import {
  buildCappedDiffData,
  createDiffSummaryEntry,
  mapWithConcurrency,
  maxPatchLineBytes,
  parseNumstat,
  readBlobSizeMap,
  readObjectSizeMap,
  SINGLE_FILE_CHANGED_BYTES_THRESHOLD,
  SINGLE_FILE_MAX_LINE_BYTES_THRESHOLD,
  type GitObjectSizeItem,
  type ParsedNumstat,
  singleFileTooLargeReason,
} from './cappedDiff.js';
import { getPorcelainObjectOids, type PorcelainObjectOids } from './statusReader.js';
import type { FileDiff, FileStatus, ReviewCappedDiffData, ReviewDiffReadOptions, ReviewDiffSummaryEntry, ReviewScope, ReviewStatus } from './types.js';

export const LARGE_TEXT_THRESHOLD_BYTES = Math.floor(4.4 * 1024 * 1024);
const TOO_LARGE_THRESHOLD_BYTES = 70 * 1024 * 1024;
const BULK_DIFF_MAX_STDOUT_BYTES = 128 * 1024 * 1024;
const REVIEW_DIFF_IO_CONCURRENCY = 8;
const MAX_SCOPED_NUMSTAT_PATHSPECS = 64;

export { mapWithConcurrency } from './cappedDiff.js';

type FileClassification = Pick<FileDiff, 'kind' | 'size' | 'error'>;

interface ClassificationHints {
  sizeMap?: ReadonlyMap<string, number>;
  numstat?: ReadonlyMap<string, ParsedNumstat>;
  mergeBinary?: ReadonlySet<string>;
  untrackedNulMap?: ReadonlyMap<string, boolean>;
  precomputedClassification?: FileClassification;
  porcelainOids?: ReadonlyMap<string, PorcelainObjectOids>;
}

function isEmptyOid(oid: string | null): boolean {
  return !oid || /^0+$/u.test(oid);
}

async function populateUnstagedDiscardIdentity(
  repoRoot: string,
  file: FileStatus,
  diff: FileDiff,
  porcelainOids?: ReadonlyMap<string, PorcelainObjectOids>,
): Promise<FileDiff> {
  if (diff.source !== 'unstaged' || file.isSubmodule || hasReviewFileExecutionBackend()) {
    return diff;
  }
  let oldOid = diff.index.oldOid;
  let newOid = diff.index.newOid;
  if (!file.isUntracked && isEmptyOid(oldOid)) {
    oldOid = porcelainOids?.get(file.path)?.indexOid ?? oldOid;
  }
  if (diff.status !== 'deleted' && isEmptyOid(newOid)) {
    const worktreeOid = await computeWorktreeContentOid(repoRoot, file.path);
    if (worktreeOid) newOid = worktreeOid;
  }
  if (diff.status === 'deleted' && isEmptyOid(newOid)) {
    const emptyDirOid = await computeEmptyWorktreeDirOid(repoRoot, file.path);
    if (emptyDirOid) newOid = emptyDirOid;
  }
  if (oldOid === diff.index.oldOid && newOid === diff.index.newOid) return diff;
  return {
    ...diff,
    index: { oldOid, newOid },
  };
}

interface DiffSummaryData {
  entries: ReviewDiffSummaryEntry[];
  numstat: Map<string, ParsedNumstat>;
  classificationSizeMap: Map<string, number>;
  changedBytesMap: Map<string, number>;
  untrackedNulMap: Map<string, boolean>;
}

function literalPathspec(gitPath: string): string {
  return `:(top,literal)${gitPath}`;
}

function uniquePathspecsForFiles(files: readonly FileStatus[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const file of files) {
    for (const rawPath of [file.oldPath, file.path]) {
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      out.push(literalPathspec(rawPath));
    }
  }
  return out;
}

async function lstatWorktreePath(repoRoot: string, gitPath: string): Promise<{ size: number | null; isSymlink: boolean }> {
  try {
    return await lstatReviewWorktreePath(repoRoot, gitPath);
  } catch {
    return { size: null, isSymlink: false };
  }
}

async function statSize(repoRoot: string, gitPath: string): Promise<number | null> {
  return (await lstatWorktreePath(repoRoot, gitPath)).size;
}

async function hasNulByte(repoRoot: string, gitPath: string): Promise<boolean> {
  try {
    if ((await lstatWorktreePath(repoRoot, gitPath)).isSymlink) return false;
    return (await readReviewWorktreePrefix(repoRoot, gitPath, 8192)).includes(0);
  } catch {
    return false;
  }
}

async function isMergeBinary(repoRoot: string, gitPath: string): Promise<boolean> {
  try {
    const { stdout } = await runGit(['check-attr', '-z', '--stdin', 'merge'], {
      cwd: repoRoot,
      stdin: `${gitPath}\0`,
      maxStdoutBytes: 1024 * 1024,
    });
    const parts = stdout.split('\0').filter(Boolean);
    return parts[1] === 'merge' && parts[2] === 'binary';
  } catch {
    return false;
  }
}

async function isBinaryByNumstat(repoRoot: string, source: 'staged' | 'unstaged', file: FileStatus): Promise<boolean> {
  if (file.isUntracked) return false;
  try {
    const args = ['diff', '--numstat', '-z', '-M'];
    if (source === 'staged') args.push('--cached');
    args.push('--', ...uniquePathspecsForFiles([file]));
    const { stdout } = await runGit(args, { cwd: repoRoot });
    return parseNumstat(stdout).get(file.path)?.isBinary === true || stdout.startsWith('-\t-');
  } catch {
    return false;
  }
}

async function bulkMergeBinaryPaths(repoRoot: string, files: readonly FileStatus[]): Promise<Set<string>> {
  if (files.length === 0) return new Set();
  const uniquePaths = Array.from(new Set(files.map((file) => file.path)));
  try {
    const { stdout } = await runGit(['check-attr', '-z', '--stdin', 'merge'], {
      cwd: repoRoot,
      stdin: `${uniquePaths.join('\0')}\0`,
      maxStdoutBytes: Math.max(1024 * 1024, uniquePaths.length * 256),
    });
    const parts = stdout.split('\0').filter(Boolean);
    const out = new Set<string>();
    for (let i = 0; i + 2 < parts.length; i += 3) {
      if (parts[i + 1] === 'merge' && parts[i + 2] === 'binary') out.add(parts[i]);
    }
    return out;
  } catch {
    return new Set();
  }
}

async function readNumstatMap(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  options: ReviewDiffReadOptions = {},
  scopedFiles?: readonly FileStatus[],
): Promise<Map<string, ParsedNumstat>> {
  const pathspecs = scopedFiles ? uniquePathspecsForFiles(scopedFiles.filter((file) => !file.isUntracked)) : [];
  if (scopedFiles && pathspecs.length === 0) return new Map();
  try {
    const whitespaceArgs = options.ignoreWhitespace ? ['-w'] : [];
    const args = ['diff', ...whitespaceArgs, '--numstat', '-z', '-M'];
    if (source === 'staged') args.push('--cached');
    if (scopedFiles && pathspecs.length <= MAX_SCOPED_NUMSTAT_PATHSPECS) {
      args.push('--', ...pathspecs);
    }
    const { stdout } = await runGit(args, { cwd: repoRoot, maxStdoutBytes: 32 * 1024 * 1024, settleAfterExit: true, keepStdoutLimitAfterExit: true });
    return parseNumstat(stdout);
  } catch {
    return new Map();
  }
}

function changeKind(file: FileStatus, source: 'staged' | 'unstaged'): FileDiff['status'] {
  if (file.isUntracked) return 'untracked';
  const status = source === 'unstaged'
    ? file.worktreeStatus ?? file.indexStatus
    : file.indexStatus ?? file.worktreeStatus;
  switch (status) {
    case 'added':
    case 'modified':
    case 'deleted':
    case 'renamed':
    case 'copied':
    case 'typechange':
      return status;
    default:
      return 'unknown';
  }
}

function emptyDiff(source: 'staged' | 'unstaged', file: FileStatus, patch: Partial<FileDiff>): FileDiff {
  return {
    id: `${source}:${file.path}`,
    source,
    path: file.path,
    oldPath: file.oldPath,
    status: changeKind(file, source),
    kind: patch.kind ?? 'unrenderable',
    size: patch.size ?? null,
    additions: 0,
    deletions: 0,
    isBinary: patch.kind === 'binary',
    isSubmodule: file.isSubmodule,
    isTooLarge: patch.kind === 'too-large',
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [],
    error: patch.error ?? null,
  };
}

async function classify(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  file: FileStatus,
  hints?: ClassificationHints,
): Promise<FileClassification> {
  if (hints?.precomputedClassification) return hints.precomputedClassification;
  if (file.isSubmodule) return { kind: 'submodule', size: null, error: 'Submodule diff is not rendered in M1' };
  const size = hints?.sizeMap
    ? (hints.sizeMap.get(file.path) ?? null)
    : ((await readClassificationSizeMap(repoRoot, source, [file])).get(file.path) ?? null);
  if (size !== null && size > TOO_LARGE_THRESHOLD_BYTES) {
    return { kind: 'too-large', size, error: 'File is too large to render' };
  }
  const numstatBinary = file.isUntracked
    ? false
    : hints?.numstat
      ? hints.numstat.get(file.path)?.isBinary === true
      : null;
  if (numstatBinary === true) return { kind: 'binary', size, error: 'Binary file' };
  const knownUntrackedNul = source === 'unstaged' ? hints?.untrackedNulMap?.get(file.path) : undefined;
  if (knownUntrackedNul === true) return { kind: 'binary', size, error: 'Binary file' };
  const mergeBin = hints?.mergeBinary
    ? hints.mergeBinary.has(file.path)
    : await isMergeBinary(repoRoot, file.path);
  if (mergeBin) return { kind: 'binary', size, error: 'Binary file' };
  if (numstatBinary === null && await isBinaryByNumstat(repoRoot, source, file)) {
    return { kind: 'binary', size, error: 'Binary file' };
  }
  if (source === 'unstaged' && knownUntrackedNul === undefined && (await hasNulByte(repoRoot, file.path))) {
    return { kind: 'binary', size, error: 'Binary file' };
  }
  if (size !== null && size > LARGE_TEXT_THRESHOLD_BYTES) {
    return { kind: 'large-text', size, error: 'Large text diff is not rendered automatically in M1' };
  }
  return { kind: 'text', size, error: null };
}

async function classifyMany(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  files: readonly FileStatus[],
  hints: ClassificationHints,
): Promise<Map<string, FileClassification>> {
  const [mergeBinary, sizeMap] = await Promise.all([
    hints.mergeBinary ? Promise.resolve(hints.mergeBinary) : bulkMergeBinaryPaths(repoRoot, files),
    hints.sizeMap ? Promise.resolve(hints.sizeMap) : readClassificationSizeMap(repoRoot, source, files),
  ]);
  const numstat = hints.numstat ?? await readNumstatMap(repoRoot, source);
  const out = new Map<string, FileClassification>();
  await mapWithConcurrency(files, REVIEW_DIFF_IO_CONCURRENCY, async (file) => {
    if (file.isSubmodule) {
      out.set(file.path, { kind: 'submodule', size: null, error: 'Submodule diff is not rendered in M1' });
      return;
    }
    const size = sizeMap.get(file.path) ?? null;
    if (size !== null && size > TOO_LARGE_THRESHOLD_BYTES) {
      out.set(file.path, { kind: 'too-large', size, error: 'File is too large to render' });
      return;
    }
    if (mergeBinary.has(file.path) || numstat.get(file.path)?.isBinary === true) {
      out.set(file.path, { kind: 'binary', size, error: 'Binary file' });
      return;
    }
    if (source === 'unstaged') {
      const knownNul = hints.untrackedNulMap?.get(file.path);
      if (knownNul === true || (knownNul === undefined && await hasNulByte(repoRoot, file.path))) {
        out.set(file.path, { kind: 'binary', size, error: 'Binary file' });
        return;
      }
    }
    if (size !== null && size > LARGE_TEXT_THRESHOLD_BYTES) {
      out.set(file.path, { kind: 'large-text', size, error: 'Large text diff is not rendered automatically in M1' });
      return;
    }
    out.set(file.path, { kind: 'text', size, error: null });
  });
  return out;
}

async function inspectUntrackedTextFile(
  repoRoot: string,
  gitPath: string,
  size: number | null,
): Promise<{ lines: number; hasNul: boolean; checkedNul: boolean }> {
  if (size === null || size > SINGLE_FILE_CHANGED_BYTES_THRESHOLD) {
    return { lines: 0, hasNul: false, checkedNul: false };
  }
  try {
    if ((await lstatWorktreePath(repoRoot, gitPath)).isSymlink) {
      return { lines: 0, hasNul: false, checkedNul: true };
    }
    const content = await readReviewWorktreeFile(repoRoot, gitPath, SINGLE_FILE_CHANGED_BYTES_THRESHOLD);
    if (content.includes(0)) return { lines: 0, hasNul: true, checkedNul: true };
    if (content.length === 0) return { lines: 0, hasNul: false, checkedNul: true };
    let lines = 0;
    for (const byte of content) {
      if (byte === 10) lines += 1;
    }
    return { lines: content[content.length - 1] === 10 ? lines : lines + 1, hasNul: false, checkedNul: true };
  } catch {
    return { lines: 0, hasNul: false, checkedNul: false };
  }
}

function parseLsFilesStageRecord(record: string): { oid: string; path: string } | null {
  const tab = record.indexOf('\t');
  if (tab < 0) return null;
  const meta = record.slice(0, tab).trim().split(/\s+/);
  const oid = meta[1] ?? '';
  const filePath = record.slice(tab + 1);
  return /^[0-9a-f]{4,64}$/iu.test(oid) && filePath ? { oid, path: filePath } : null;
}

async function readIndexBlobSize(repoRoot: string, gitPath: string): Promise<number | null> {
  try {
    const { stdout } = await runGit(['ls-files', '-s', '-z', '--', literalPathspec(gitPath)], {
      cwd: repoRoot,
      maxStdoutBytes: 1024 * 1024,
    });
    const record = stdout.split('\0').find(Boolean);
    const oid = record ? parseLsFilesStageRecord(record)?.oid ?? null : null;
    if (!oid) return null;
    const { stdout: sizeOut } = await runGit(['cat-file', '-s', '--end-of-options', oid], { cwd: repoRoot });
    const size = Number(sizeOut.trim());
    return Number.isFinite(size) ? size : null;
  } catch {
    return null;
  }
}

async function readIndexBlobSizeMapFromLsFiles(
  repoRoot: string,
  files: readonly FileStatus[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const nonSubmodules = files.filter((file) => !file.isSubmodule);
  if (nonSubmodules.length === 0) return out;
  const batchEligible = nonSubmodules.filter((file) => !file.path.includes('\n') && !file.path.includes('\r'));
  const batchEligiblePaths = new Set(batchEligible.map((file) => file.path));
  const pathspecs = batchEligible.map((file) => literalPathspec(file.path));
  let batchSucceeded = false;
  const oidByPath = new Map<string, string>();
  if (pathspecs.length > 0) {
    try {
      const { stdout } = await runGit(['ls-files', '-s', '-z', '--', ...pathspecs], {
        cwd: repoRoot,
        maxStdoutBytes: Math.max(1024 * 1024, pathspecs.length * 256),
      });
      batchSucceeded = true;
      const records = stdout.split('\0').filter(Boolean);
      for (const record of records) {
        const parsed = parseLsFilesStageRecord(record);
        if (parsed) oidByPath.set(parsed.path, parsed.oid);
      }
      const batchSizes = await readObjectSizeMap(repoRoot, batchEligible.map((file) => ({
        key: file.path,
        objectName: oidByPath.get(file.path) ?? null,
      })), REVIEW_DIFF_IO_CONCURRENCY);
      for (const [key, size] of batchSizes) out.set(key, size);
    } catch {
    }
  }
  const fallbackFiles = nonSubmodules.filter((file) =>
    !out.has(file.path) && (
      !batchEligiblePaths.has(file.path)
      || !batchSucceeded
      || oidByPath.has(file.path)
    ));
  await mapWithConcurrency(fallbackFiles, REVIEW_DIFF_IO_CONCURRENCY, async (file) => {
    const size = await readIndexBlobSize(repoRoot, file.path);
    if (size !== null) out.set(file.path, size);
  });
  return out;
}

async function readIndexBlobSizeMap(
  repoRoot: string,
  files: readonly FileStatus[],
  porcelainOids?: ReadonlyMap<string, PorcelainObjectOids>,
): Promise<Map<string, number>> {
  const nonSubmodules = files.filter((file) => !file.isSubmodule);
  if (nonSubmodules.length === 0) return new Map();
  if (!porcelainOids) return readIndexBlobSizeMapFromLsFiles(repoRoot, nonSubmodules);
  const out = new Map<string, number>();
  const batchItems: GitObjectSizeItem[] = [];
  const unknownFiles: FileStatus[] = [];
  for (const file of nonSubmodules) {
    const oids = porcelainOids.get(file.path);
    if (!oids) {
      unknownFiles.push(file);
      continue;
    }
    if (oids.indexOid) batchItems.push({ key: file.path, objectName: oids.indexOid });
  }
  if (batchItems.length > 0) {
    const sizes = await readObjectSizeMap(repoRoot, batchItems, REVIEW_DIFF_IO_CONCURRENCY);
    for (const [key, size] of sizes) out.set(key, size);
  }
  if (unknownFiles.length > 0) {
    const fallbackSizes = await readIndexBlobSizeMapFromLsFiles(repoRoot, unknownFiles);
    for (const [key, size] of fallbackSizes) out.set(key, size);
  }
  return out;
}

async function readWorktreeStatSizeMap(repoRoot: string, files: readonly FileStatus[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  await mapWithConcurrency(files, REVIEW_DIFF_IO_CONCURRENCY, async (file) => {
    const size = await statSize(repoRoot, file.path);
    if (size !== null) out.set(file.path, size);
  });
  return out;
}

async function readClassificationSizeMap(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  files: readonly FileStatus[],
  porcelainOids?: ReadonlyMap<string, PorcelainObjectOids>,
): Promise<Map<string, number>> {
  return source === 'staged'
    ? readIndexBlobSizeMap(repoRoot, files, porcelainOids)
    : readWorktreeStatSizeMap(repoRoot, files);
}

async function readSummarySizeMaps(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  files: readonly FileStatus[],
  porcelainOids?: ReadonlyMap<string, PorcelainObjectOids>,
): Promise<{ classificationSizeMap: Map<string, number>; changedBytesMap: Map<string, number> }> {
  const classificationSizeMap = new Map<string, number>();
  const changedBytesMap = new Map<string, number>();
  if (files.length === 0) return { classificationSizeMap, changedBytesMap };
  if (source === 'staged') {
    const nonSubmodules = files.filter((file) => !file.isSubmodule);
    if (porcelainOids) {
      const batchItems: GitObjectSizeItem[] = [];
      const unknownFiles: FileStatus[] = [];
      for (const file of nonSubmodules) {
        const oids = porcelainOids.get(file.path);
        if (!oids) {
          unknownFiles.push(file);
          continue;
        }
        if (oids.indexOid) {
          batchItems.push({ key: `i:${file.path}`, objectName: oids.indexOid });
        } else if (oids.headOid) {
          batchItems.push({ key: `h:${file.path}`, objectName: oids.headOid });
        }
      }
      if (batchItems.length > 0) {
        const sizes = await readObjectSizeMap(repoRoot, batchItems, REVIEW_DIFF_IO_CONCURRENCY);
        for (const [key, size] of sizes) {
          if (key.startsWith('i:')) {
            const filePath = key.slice(2);
            classificationSizeMap.set(filePath, size);
            changedBytesMap.set(filePath, size);
          } else if (key.startsWith('h:')) {
            changedBytesMap.set(key.slice(2), size);
          }
        }
      }
      if (unknownFiles.length > 0) {
        const fallbackIndex = await readIndexBlobSizeMapFromLsFiles(repoRoot, unknownFiles);
        for (const [key, size] of fallbackIndex) {
          classificationSizeMap.set(key, size);
          changedBytesMap.set(key, size);
        }
        const fallbackHead = unknownFiles.filter((file) => !changedBytesMap.has(file.path));
        if (fallbackHead.length > 0) {
          const headSizes = await readBlobSizeMap(repoRoot, fallbackHead.map((file) => ({
            key: file.path,
            treeish: 'HEAD',
            gitPath: file.oldPath ?? file.path,
          })), REVIEW_DIFF_IO_CONCURRENCY);
          for (const [key, size] of headSizes) changedBytesMap.set(key, size);
        }
      }
      return { classificationSizeMap, changedBytesMap };
    }
    const indexSizeMap = await readIndexBlobSizeMapFromLsFiles(repoRoot, nonSubmodules);
    for (const [key, size] of indexSizeMap) {
      classificationSizeMap.set(key, size);
      changedBytesMap.set(key, size);
    }
    const fallback = nonSubmodules.filter((file) => !changedBytesMap.has(file.path));
    if (fallback.length > 0) {
      const headSizeMap = await readBlobSizeMap(repoRoot, fallback.map((file) => ({
        key: file.path,
        treeish: 'HEAD',
        gitPath: file.oldPath ?? file.path,
      })), REVIEW_DIFF_IO_CONCURRENCY);
      for (const [key, size] of headSizeMap) changedBytesMap.set(key, size);
    }
    return { classificationSizeMap, changedBytesMap };
  }

  const worktreeSizeMap = await readWorktreeStatSizeMap(repoRoot, files);
  for (const [key, size] of worktreeSizeMap) {
    classificationSizeMap.set(key, size);
    changedBytesMap.set(key, size);
  }
  const missingInWorktree = files.filter((file) => !file.isSubmodule && !changedBytesMap.has(file.path));
  if (missingInWorktree.length > 0) {
    if (porcelainOids) {
      const batchItems: GitObjectSizeItem[] = [];
      const fallbackFiles: FileStatus[] = [];
      for (const file of missingInWorktree) {
        const oids = porcelainOids.get(file.path);
        const oid = oids?.headOid ?? oids?.indexOid ?? null;
        if (oid) batchItems.push({ key: file.path, objectName: oid });
        else if (!oids) fallbackFiles.push(file);
      }
      if (batchItems.length > 0) {
        const sizes = await readObjectSizeMap(repoRoot, batchItems, REVIEW_DIFF_IO_CONCURRENCY);
        for (const [key, size] of sizes) changedBytesMap.set(key, size);
      }
      if (fallbackFiles.length > 0) {
        const headSizeMap = await readBlobSizeMap(repoRoot, fallbackFiles.map((file) => ({
          key: file.path,
          treeish: 'HEAD',
          gitPath: file.oldPath ?? file.path,
        })), REVIEW_DIFF_IO_CONCURRENCY);
        for (const [key, size] of headSizeMap) changedBytesMap.set(key, size);
      }
    } else {
      const headSizeMap = await readBlobSizeMap(repoRoot, missingInWorktree.map((file) => ({
        key: file.path,
        treeish: 'HEAD',
        gitPath: file.oldPath ?? file.path,
      })), REVIEW_DIFF_IO_CONCURRENCY);
      for (const [key, size] of headSizeMap) changedBytesMap.set(key, size);
    }
  }
  return { classificationSizeMap, changedBytesMap };
}

async function readDiffSummaryData(
  scope: ReviewScope,
  status: ReviewStatus,
  source: 'staged' | 'unstaged',
  options: ReviewDiffReadOptions = {},
  filesOverride?: readonly FileStatus[],
): Promise<DiffSummaryData> {
  if (!scope.repoRoot) {
    return {
      entries: [],
      numstat: new Map(),
      classificationSizeMap: new Map(),
      changedBytesMap: new Map(),
      untrackedNulMap: new Map(),
    };
  }
  const files = (filesOverride ?? status.files).filter((file) => file.sources.includes(source));
  if (files.length === 0) {
    return {
      entries: [],
      numstat: new Map(),
      classificationSizeMap: new Map(),
      changedBytesMap: new Map(),
      untrackedNulMap: new Map(),
    };
  }
  const trackedFiles = files.filter((file) => !file.isUntracked);
  const porcelainOids = getPorcelainObjectOids(status);
  const [numstat, { classificationSizeMap, changedBytesMap }] = await Promise.all([
    trackedFiles.length > 0
      ? readNumstatMap(scope.repoRoot, source, options, filesOverride ? trackedFiles : undefined)
      : Promise.resolve(new Map<string, ParsedNumstat>()),
    readSummarySizeMaps(scope.repoRoot, source, files, porcelainOids),
  ]);
  const untrackedNulMap = new Map<string, boolean>();
  const entries = await mapWithConcurrency(files, REVIEW_DIFF_IO_CONCURRENCY, async (file) => {
    const stats = numstat.get(file.path);
    if (options.ignoreWhitespace && changeKind(file, source) === 'modified' && !stats) return null;
    const changedBytes = changedBytesMap.get(file.path) ?? 0;
    let untrackedLines = 0;
    if (file.isUntracked) {
      const inspected = await inspectUntrackedTextFile(scope.repoRoot!, file.path, changedBytes);
      untrackedLines = inspected.lines;
      if (inspected.checkedNul) untrackedNulMap.set(file.path, inspected.hasNul);
    }
    return createDiffSummaryEntry({
      source,
      path: file.path,
      oldPath: file.oldPath,
      status: changeKind(file, source),
      additions: stats?.additions ?? (file.isUntracked ? untrackedLines : 0),
      deletions: stats?.deletions ?? 0,
      changedBytes,
      isBinary: stats?.isBinary ?? false,
      isSubmodule: file.isSubmodule,
    });
  });
  return {
    entries: entries
      .filter((entry): entry is ReviewDiffSummaryEntry => entry !== null)
      .sort((a, b) => a.path.localeCompare(b.path)),
    numstat,
    classificationSizeMap,
    changedBytesMap,
    untrackedNulMap,
  };
}

export async function readDiffSummaryEntries(
  scope: ReviewScope,
  status: ReviewStatus,
  source: 'staged' | 'unstaged',
  options: ReviewDiffReadOptions = {},
  filesOverride?: readonly FileStatus[],
): Promise<ReviewDiffSummaryEntry[]> {
  return (await readDiffSummaryData(scope, status, source, options, filesOverride)).entries;
}

async function readRawDiff(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  file: FileStatus,
  options: ReviewDiffReadOptions = {},
  includeNumstat = false,
  capture?: (raw: Buffer) => void,
): Promise<string> {
  const read = async (args: string[], allowedExitCodes?: number[]): Promise<string> => {
    const opts = { cwd: repoRoot, allowedExitCodes, maxStdoutBytes: BULK_DIFF_MAX_STDOUT_BYTES };
    if (!capture) return (await runGit(args, opts)).stdout;
    const { stdout } = await runGitBuffer(args, opts);
    capture(stdout);
    return stdout.toString();
  };
  const whitespaceArgs = options.ignoreWhitespace ? IGNORE_WHITESPACE_PATCH_ARGS : [];
  if (file.isUntracked) {
    return read(
      ['diff', ...whitespaceArgs, '--no-ext-diff', '--patch-with-raw', '-z', '--no-color', '--no-index', '--', '/dev/null', file.path],
      [0, 1],
    );
  }

  const args = ['diff', ...whitespaceArgs, '--no-ext-diff', '--patch-with-raw', '--submodule=short'];
  if (includeNumstat) args.push('--numstat');
  args.push('-z', '--no-color', '-M');
  if (source === 'staged') args.push('--cached');
  args.push('--', ...uniquePathspecsForFiles([file]));
  return read(args);
}

async function readRawDiffs(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  options: ReviewDiffReadOptions = {},
): Promise<string> {
  const whitespaceArgs = options.ignoreWhitespace ? IGNORE_WHITESPACE_PATCH_ARGS : [];
  const args = ['diff', ...whitespaceArgs, '--no-ext-diff', '--patch-with-raw', '--diff-filter=u', '--submodule=short', '-z', '--no-color', '-M'];
  if (source === 'staged') args.push('--cached');
  const { stdout } = await runGit(args, { cwd: repoRoot, maxStdoutBytes: BULK_DIFF_MAX_STDOUT_BYTES });
  return stdout;
}

function rawDiffIsBinary(raw: string): boolean {
  return /\nBinary files .+ differ\n?/.test(raw) || /\nGIT binary patch\n/.test(raw);
}

function parseRawDiffHeaderNumstat(raw: string, filePath: string, patchStart: number): ParsedNumstat | null {
  const prefix = patchStart >= 0 ? raw.slice(0, patchStart) : raw;
  const chunks = prefix.split('\0');
  let i = 0;
  while (i < chunks.length) {
    const chunk = chunks[i];
    if (!chunk) {
      i += 1;
      continue;
    }
    if (!chunk.startsWith(':')) break;
    const fields = chunk.split(' ');
    const statusCode = fields[4] ?? '';
    i += statusCode.startsWith('R') || statusCode.startsWith('C') ? 3 : 2;
  }
  const numstatPart = chunks.slice(i).join('\0');
  return parseNumstat(numstatPart).get(filePath) ?? null;
}

async function readTrackedDiffs(
  scope: ReviewScope,
  source: 'staged' | 'unstaged',
  files: readonly FileStatus[],
  options: ReviewDiffReadOptions,
  hints: ClassificationHints,
): Promise<FileDiff[]> {
  if (!scope.repoRoot || files.length === 0) return [];
  const classifications = await classifyMany(scope.repoRoot, source, files, hints);
  const needsRawDiff = files.some((file) => {
    if (changeKind(file, source) === 'typechange') return false;
    return (classifications.get(file.path)?.kind ?? 'text') === 'text';
  });
  let parsedByPath = new Map<string, FileDiff>();
  if (needsRawDiff) {
    try {
      const raw = await readRawDiffs(scope.repoRoot, source, options);
      parsedByPath = new Map(parseGitDiffs(raw, { source, kind: 'text' }).map((diff) => [diff.path, diff]));
    } catch {
      const fallback: FileDiff[] = [];
      for (const file of files) {
        fallback.push(await readFileDiffWithHints(scope, source, file, options, {
          precomputedClassification: classifications.get(file.path),
          porcelainOids: hints.porcelainOids,
        }));
      }
      return fallback;
    }
  }

  const diffs: FileDiff[] = [];
  for (const file of files) {
    const classification = classifications.get(file.path) ?? { kind: 'text' as const, size: null, error: null };
    if (changeKind(file, source) === 'typechange') {
      diffs.push(await readFileDiffWithHints(scope, source, file, options, {
        precomputedClassification: classification,
        porcelainOids: hints.porcelainOids,
      }));
      continue;
    }
    if (classification.kind !== 'text') {
      diffs.push(await populateUnstagedDiscardIdentity(
        scope.repoRoot,
        file,
        emptyDiff(source, file, classification),
        hints.porcelainOids,
      ));
      continue;
    }
    const parsed = parsedByPath.get(file.path);
    if (!parsed || !parsed.rawPatch.trim() || !parsed.rawPatch.includes('diff --git')) {
      diffs.push(await populateUnstagedDiscardIdentity(
        scope.repoRoot,
        file,
        emptyDiff(source, file, { kind: 'text', size: classification.size }),
        hints.porcelainOids,
      ));
      continue;
    }
    const isBinary = rawDiffIsBinary(parsed.rawPatch);
    if (isBinary) {
      diffs.push(await populateUnstagedDiscardIdentity(
        scope.repoRoot,
        file,
        emptyDiff(source, file, { kind: 'binary', size: classification.size, error: 'Binary file' }),
        hints.porcelainOids,
      ));
      continue;
    }
    diffs.push(await populateUnstagedDiscardIdentity(
      scope.repoRoot,
      file,
      {
        ...parsed,
        oldPath: file.oldPath ?? parsed.oldPath,
        status: parsed.status === 'unknown' ? changeKind(file, source) : parsed.status,
        kind: 'text',
        size: classification.size,
        isBinary: false,
        error: null,
      },
      hints.porcelainOids,
    ));
  }
  return diffs;
}

async function readFileDiffWithHints(
  scope: ReviewScope,
  source: 'staged' | 'unstaged',
  file: FileStatus,
  options: ReviewDiffReadOptions = {},
  hints?: ClassificationHints,
  capture?: (raw: Buffer) => void,
): Promise<FileDiff> {
  if (!scope.repoRoot) return emptyDiff(source, file, { kind: 'unrenderable', error: 'No git repository' });
  const classification = await classify(scope.repoRoot, source, file, hints);
  if (classification.kind !== 'text') {
    return populateUnstagedDiscardIdentity(
      scope.repoRoot,
      file,
      emptyDiff(source, file, classification),
      hints?.porcelainOids,
    );
  }
  try {
    const raw = await readRawDiff(scope.repoRoot, source, file, options, false, capture);
    if (!raw.trim() || !raw.includes('diff --git')) {
      return populateUnstagedDiscardIdentity(
        scope.repoRoot,
        file,
        emptyDiff(source, file, { kind: 'text', size: classification.size }),
        hints?.porcelainOids,
      );
    }
    if (rawDiffIsBinary(raw)) {
      return populateUnstagedDiscardIdentity(
        scope.repoRoot,
        file,
        emptyDiff(source, file, { kind: 'binary', size: classification.size, error: 'Binary file' }),
        hints?.porcelainOids,
      );
    }
    const parsed = parseGitDiff(raw, {
      source,
      pathHint: file.path,
      oldPathHint: file.oldPath,
      kind: 'text',
      size: classification.size,
      isSubmodule: file.isSubmodule,
      isUntracked: file.isUntracked,
    });
    return populateUnstagedDiscardIdentity(scope.repoRoot, file, parsed, hints?.porcelainOids);
  } catch (err) {
    const message = err instanceof GitRunError ? err.stderr || err.message : err instanceof Error ? err.message : String(err);
    return populateUnstagedDiscardIdentity(
      scope.repoRoot,
      file,
      emptyDiff(source, file, { kind: 'unrenderable', size: classification.size, error: message }),
      hints?.porcelainOids,
    );
  }
}

export async function readFileDiff(
  scope: ReviewScope,
  source: 'staged' | 'unstaged',
  file: FileStatus,
  options: ReviewDiffReadOptions = {},
  capture?: (raw: Buffer) => void,
): Promise<FileDiff> {
  return readFileDiffWithHints(scope, source, file, options, undefined, capture);
}

function tooLargeDiff(source: 'staged' | 'unstaged', file: FileStatus, size: number | null, reason: string): FileDiff {
  return emptyDiff(source, file, {
    kind: 'too-large',
    size,
    error: reason,
  });
}

function applyPostReadTooLargeLimit(
  source: 'staged' | 'unstaged',
  file: FileStatus,
  diff: FileDiff,
  changedBytes: number,
): FileDiff {
  const maxLineBytes = maxPatchLineBytes(diff.rawPatch);
  const postReadTooLarge = singleFileTooLargeReason({
    changedLines: diff.additions + diff.deletions,
    changedBytes: diff.size ?? changedBytes,
    maxLineBytes,
  });
  if (postReadTooLarge) {
    return tooLargeDiff(source, file, diff.size ?? changedBytes, `File is too large to render (${postReadTooLarge})`);
  }
  return diff;
}

async function readCombinedTrackedSingleDiff(
  repoRoot: string,
  source: 'staged' | 'unstaged',
  file: FileStatus,
  classificationSize: number | null,
  changedBytes: number,
  options: ReviewDiffReadOptions,
): Promise<FileDiff> {
  if (await isMergeBinary(repoRoot, file.path)) {
    return emptyDiff(source, file, { kind: 'binary', size: classificationSize, error: 'Binary file' });
  }
  try {
    const raw = await readRawDiff(repoRoot, source, file, options, true);
    const patchStart = findGitPatchStart(raw);
    if (!raw.trim() || patchStart < 0) {
      return emptyDiff(source, file, { kind: 'text', size: classificationSize });
    }
    const headerNumstat = parseRawDiffHeaderNumstat(raw, file.path, patchStart);
    if (headerNumstat?.isBinary === true) {
      return emptyDiff(source, file, { kind: 'binary', size: classificationSize, error: 'Binary file' });
    }
    const effectiveBytes = classificationSize ?? changedBytes;
    const preParseChangedLines = headerNumstat ? headerNumstat.additions + headerNumstat.deletions : 0;
    const preParseTooLarge = singleFileTooLargeReason({
      changedLines: preParseChangedLines,
      changedBytes: effectiveBytes,
    });
    if (preParseTooLarge) {
      return tooLargeDiff(source, file, effectiveBytes, `File is too large to render (${preParseTooLarge})`);
    }
    const patchText = raw.slice(patchStart);
    if (rawDiffIsBinary(patchText)) {
      return emptyDiff(source, file, { kind: 'binary', size: classificationSize, error: 'Binary file' });
    }
    if (patchText.length * 3 > SINGLE_FILE_MAX_LINE_BYTES_THRESHOLD) {
      const preParseLineByteTooLarge = singleFileTooLargeReason({
        changedLines: preParseChangedLines,
        changedBytes: effectiveBytes,
        maxLineBytes: maxPatchLineBytes(patchText),
      });
      if (preParseLineByteTooLarge) {
        return tooLargeDiff(source, file, effectiveBytes, `File is too large to render (${preParseLineByteTooLarge})`);
      }
    }
    const diff = parseGitDiff(raw, {
      source,
      pathHint: file.path,
      oldPathHint: file.oldPath,
      kind: 'text',
      size: classificationSize,
      isSubmodule: file.isSubmodule,
      isUntracked: file.isUntracked,
    });
    return applyPostReadTooLargeLimit(source, file, diff, changedBytes);
  } catch (err) {
    const message = err instanceof GitRunError ? err.stderr || err.message : err instanceof Error ? err.message : String(err);
    return emptyDiff(source, file, { kind: 'unrenderable', size: classificationSize, error: message });
  }
}

export async function readCappedFileDiff(
  scope: ReviewScope,
  status: ReviewStatus,
  source: 'staged' | 'unstaged',
  target: { path: string; oldPath: string | null },
  options: ReviewDiffReadOptions = {},
): Promise<FileDiff | null> {
  if (!scope.repoRoot) return null;
  const repoRoot = scope.repoRoot;
  const file = status.files.find((item) =>
    item.sources.includes(source) &&
    item.path === target.path &&
    (target.oldPath === null || item.oldPath === target.oldPath));
  if (!file) return null;
  const diff = await readCappedFileDiffRaw(scope, status, repoRoot, source, file, options);
  if (!diff || source !== 'unstaged') return diff;
  return populateUnstagedDiscardIdentity(repoRoot, file, diff, getPorcelainObjectOids(status));
}

async function readCappedFileDiffRaw(
  scope: ReviewScope,
  status: ReviewStatus,
  repoRoot: string,
  source: 'staged' | 'unstaged',
  file: FileStatus,
  options: ReviewDiffReadOptions = {},
): Promise<FileDiff | null> {
  if (file.isSubmodule) {
    return emptyDiff(source, file, { kind: 'submodule', size: null, error: 'Submodule diff is not rendered in M1' });
  }

  if (file.isUntracked) {
    const size = await statSize(repoRoot, file.path);
    const changedBytes = size ?? 0;
    const inspected = await inspectUntrackedTextFile(repoRoot, file.path, changedBytes);
    const preReadTooLarge = singleFileTooLargeReason({
      changedLines: inspected.lines,
      changedBytes,
    });
    if (preReadTooLarge) {
      return tooLargeDiff(source, file, changedBytes, `File is too large to render (${preReadTooLarge})`);
    }
    const diff = await readFileDiffWithHints(scope, source, file, options, {
      sizeMap: size !== null ? new Map([[file.path, size]]) : new Map(),
      untrackedNulMap: inspected.checkedNul ? new Map([[file.path, inspected.hasNul]]) : undefined,
    });
    return applyPostReadTooLargeLimit(source, file, diff, changedBytes);
  }

  const porcelainOids = getPorcelainObjectOids(status)?.get(file.path);

  if (source === 'staged') {
    let classificationSize: number | null = null;
    let headSize: number | null = null;
    let changedBytes = 0;
    let bothSidesWithinLimit = false;

    if (porcelainOids) {
      const batchItems: GitObjectSizeItem[] = [];
      if (porcelainOids.indexOid) batchItems.push({ key: 'index', objectName: porcelainOids.indexOid });
      if (porcelainOids.headOid) batchItems.push({ key: 'head', objectName: porcelainOids.headOid });
      const sizes = batchItems.length > 0
        ? await readObjectSizeMap(repoRoot, batchItems, 2)
        : new Map<string, number>();
      classificationSize = porcelainOids.indexOid ? (sizes.get('index') ?? null) : null;
      headSize = porcelainOids.headOid ? (sizes.get('head') ?? null) : null;
      changedBytes = classificationSize ?? headSize ?? 0;
      bothSidesWithinLimit =
        changedBytes <= SINGLE_FILE_CHANGED_BYTES_THRESHOLD &&
        (headSize === null || headSize <= SINGLE_FILE_CHANGED_BYTES_THRESHOLD);
    } else {
      const { classificationSizeMap, changedBytesMap } = await readSummarySizeMaps(repoRoot, 'staged', [file]);
      classificationSize = classificationSizeMap.get(file.path) ?? null;
      changedBytes = changedBytesMap.get(file.path) ?? 0;
    }

    const byteTooLarge = singleFileTooLargeReason({ changedLines: 0, changedBytes });
    if (byteTooLarge) {
      return tooLargeDiff(source, file, changedBytes, `File is too large to render (${byteTooLarge})`);
    }
    if (bothSidesWithinLimit) {
      return readCombinedTrackedSingleDiff(repoRoot, source, file, classificationSize, changedBytes, options);
    }
    const numstat = await readNumstatMap(repoRoot, 'staged', options, [file]);
    const stats = numstat.get(file.path);
    const preReadTooLarge = singleFileTooLargeReason({
      changedLines: stats ? stats.additions + stats.deletions : 0,
      changedBytes,
    });
    if (preReadTooLarge) {
      return tooLargeDiff(source, file, changedBytes, `File is too large to render (${preReadTooLarge})`);
    }
    const diff = await readFileDiffWithHints(scope, 'staged', file, options, {
      sizeMap: classificationSize !== null ? new Map([[file.path, classificationSize]]) : new Map(),
      numstat,
    });
    return applyPostReadTooLargeLimit(source, file, diff, changedBytes);
  }

  const worktreeStat = await lstatWorktreePath(repoRoot, file.path);
  if (worktreeStat.size === null) {
    let changedBytes = 0;
    const baseOid = porcelainOids?.headOid ?? porcelainOids?.indexOid ?? null;
    if (baseOid) {
      const sizes = await readObjectSizeMap(repoRoot, [{ key: file.path, objectName: baseOid }], 1);
      changedBytes = sizes.get(file.path) ?? 0;
    } else if (!porcelainOids) {
      const headMap = await readBlobSizeMap(repoRoot, [{
        key: file.path,
        treeish: 'HEAD',
        gitPath: file.oldPath ?? file.path,
      }], 1);
      changedBytes = headMap.get(file.path) ?? 0;
    }
    const byteTooLarge = singleFileTooLargeReason({ changedLines: 0, changedBytes });
    if (byteTooLarge) {
      return tooLargeDiff(source, file, changedBytes, `File is too large to render (${byteTooLarge})`);
    }
    return readCombinedTrackedSingleDiff(repoRoot, 'unstaged', file, null, changedBytes, options);
  }

  const changedBytes = worktreeStat.size;
  const byteTooLarge = singleFileTooLargeReason({ changedLines: 0, changedBytes });
  if (byteTooLarge) {
    return tooLargeDiff(source, file, changedBytes, `File is too large to render (${byteTooLarge})`);
  }
  const numstat = await readNumstatMap(repoRoot, 'unstaged', options, [file]);
  const stats = numstat.get(file.path);
  const preReadTooLarge = singleFileTooLargeReason({
    changedLines: stats ? stats.additions + stats.deletions : 0,
    changedBytes,
  });
  if (preReadTooLarge) {
    return tooLargeDiff(source, file, changedBytes, `File is too large to render (${preReadTooLarge})`);
  }
  const diff = await readFileDiffWithHints(scope, 'unstaged', file, options, {
    sizeMap: new Map([[file.path, worktreeStat.size]]),
    numstat,
  });
  return applyPostReadTooLargeLimit(source, file, diff, changedBytes);
}

function collectFilesNeedingMergeAttrCheck(
  stagedTracked: readonly FileStatus[],
  stagedSummaryData: DiffSummaryData,
  unstagedTracked: readonly FileStatus[],
  unstagedUntracked: readonly FileStatus[],
  unstagedSummaryData: DiffSummaryData,
): FileStatus[] {
  const seen = new Set<string>();
  const out: FileStatus[] = [];
  const consider = (files: readonly FileStatus[], summaryData: DiffSummaryData) => {
    for (const file of files) {
      if (file.isSubmodule || seen.has(file.path)) continue;
      const size = summaryData.classificationSizeMap.get(file.path) ?? null;
      if (size !== null && size > TOO_LARGE_THRESHOLD_BYTES) continue;
      if (!file.isUntracked && summaryData.numstat.get(file.path)?.isBinary === true) continue;
      if (file.isUntracked && summaryData.untrackedNulMap.get(file.path) === true) continue;
      seen.add(file.path);
      out.push(file);
    }
  };
  consider(stagedTracked, stagedSummaryData);
  consider(unstagedTracked, unstagedSummaryData);
  consider(unstagedUntracked, unstagedSummaryData);
  return out;
}

export async function readDiffs(
  scope: ReviewScope,
  status: ReviewStatus,
  options: ReviewDiffReadOptions = {},
): Promise<{ staged: FileDiff[]; unstaged: FileDiff[]; capped?: { staged: ReviewCappedDiffData | null; unstaged: ReviewCappedDiffData | null } }> {
  const stagedFiles = status.files.filter((file) => file.sources.includes('staged'));
  const unstagedFiles = status.files.filter((file) => file.sources.includes('unstaged'));
  const [stagedSummaryData, unstagedSummaryData] = await Promise.all([
    readDiffSummaryData(scope, status, 'staged', options),
    readDiffSummaryData(scope, status, 'unstaged', options),
  ]);
  const capped = {
    staged: buildCappedDiffData(stagedSummaryData.entries),
    unstaged: buildCappedDiffData(unstagedSummaryData.entries),
  };
  const stagedTracked = capped.staged ? [] : stagedFiles.filter((file) => !file.isUntracked);
  const unstagedTracked = capped.unstaged ? [] : unstagedFiles.filter((file) => !file.isUntracked);
  const unstagedUntracked = capped.unstaged ? [] : unstagedFiles.filter((file) => file.isUntracked);
  const attrFiles = collectFilesNeedingMergeAttrCheck(
    stagedTracked,
    stagedSummaryData,
    unstagedTracked,
    unstagedUntracked,
    unstagedSummaryData,
  );
  const mergeBinary = scope.repoRoot && attrFiles.length > 0
    ? await bulkMergeBinaryPaths(scope.repoRoot, attrFiles)
    : new Set<string>();
  const porcelainOids = getPorcelainObjectOids(status);
  const [staged, trackedUnstaged] = await Promise.all([
    capped.staged
      ? Promise.resolve([])
      : readTrackedDiffs(scope, 'staged', stagedTracked, options, {
        sizeMap: stagedSummaryData.classificationSizeMap,
        numstat: stagedSummaryData.numstat,
        mergeBinary,
      }),
    capped.unstaged
      ? Promise.resolve([])
      : readTrackedDiffs(scope, 'unstaged', unstagedTracked, options, {
        sizeMap: unstagedSummaryData.classificationSizeMap,
        numstat: unstagedSummaryData.numstat,
        mergeBinary,
        porcelainOids,
      }),
  ]);
  const untracked = capped.unstaged
    ? []
    : await mapWithConcurrency(
      unstagedUntracked,
      REVIEW_DIFF_IO_CONCURRENCY,
      (file) => readFileDiffWithHints(scope, 'unstaged', file, options, {
        sizeMap: unstagedSummaryData.classificationSizeMap,
        mergeBinary,
        untrackedNulMap: unstagedSummaryData.untrackedNulMap,
        porcelainOids,
      }),
    );
  const unstaged = trackedUnstaged.concat(untracked);
  staged.sort((a, b) => a.path.localeCompare(b.path));
  unstaged.sort((a, b) => a.path.localeCompare(b.path));
  return { staged, unstaged, capped };
}
