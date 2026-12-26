import { spawn } from 'node:child_process';
import { constants, promises as fs, lstatSync, statSync } from 'node:fs';
import path from 'node:path';

import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { checkGitReviewDispatch, GitRunError, runGit } from './gitRunner.js';
import { readFileDiff } from './diffReader.js';
import { formatPatchForSelection, PatchFormatError } from './patchFormatter.js';
import { readStatus } from './statusReader.js';
import type {
  DiffSelection,
  DiffLine,
  FileDiff,
  FileStatus,
  ReviewDiffReadOptions,
  ReviewFileTarget,
  ReviewScope,
  ReviewStageAction,
  ReviewStageOperationSummary,
  ReviewStatus,
} from './types.js';

export class GitReviewStageError extends Error {
  readonly stderr?: string;
  readonly kind: 'stale' | 'generic';

  constructor(message: string, stderr?: string, kind: 'stale' | 'generic' = 'generic') {
    super(message);
    this.name = 'GitReviewStageError';
    this.stderr = stderr;
    this.kind = kind;
  }
}

function literalPathspec(gitPath: string): string {
  return `:(top,literal)${gitPath}`;
}

function targetLabel(target: Pick<ReviewFileTarget, 'path'>): string {
  return target.path;
}

function assertWritable(scope: ReviewScope, status: ReviewStatus): string {
  if (scope.disabledReason || !scope.repoRoot) {
    throw new GitReviewStageError(scope.disabledMessage ?? 'git review is unavailable');
  }
  if (status.writeDisabledReasons.length > 0) {
    throw new GitReviewStageError(`git write is disabled: ${status.writeDisabledReasons.join(', ')}`);
  }
  return scope.repoRoot;
}

function pathspecsForTarget(target: ReviewFileTarget): string[] {
  return [target.oldPath, target.path]
    .filter((p): p is string => Boolean(p))
    .map(literalPathspec);
}

function currentPathspecForTarget(target: ReviewFileTarget): string[] {
  return [literalPathspec(target.path)];
}

function findFileForTarget(
  status: ReviewStatus,
  source: 'staged' | 'unstaged',
  target: ReviewFileTarget,
): FileStatus | null {
  if (target.source !== source) return null;
  return status.files.find((file) =>
    file.path === target.path &&
    file.oldPath === target.oldPath &&
    file.sources.includes(source),
  ) ?? null;
}

function assertFreshFileTarget(
  status: ReviewStatus,
  source: 'staged' | 'unstaged',
  target: ReviewFileTarget,
): FileStatus {
  const file = findFileForTarget(status, source, target);
  if (!file) throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  return file;
}

function targetFromStatus(file: FileStatus, source: 'staged' | 'unstaged'): ReviewFileTarget {
  return {
    path: file.path,
    oldPath: file.oldPath,
    source,
  };
}

function toRepoFsPath(repoRoot: string, gitPath: string): string {
  if (!gitPath || path.isAbsolute(gitPath)) {
    throw new GitReviewStageError(`invalid git path: ${gitPath}`);
  }
  const abs = path.resolve(repoRoot, ...gitPath.split('/'));
  const rel = path.relative(repoRoot, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new GitReviewStageError(`refusing to modify path outside repository: ${gitPath}`);
  }
  return abs;
}

const discardFromPinnedParent = String.raw`
use strict;
use warnings;
use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW);
my ($root_dev, $root_ino, $parent_dev, $parent_ino, @parts) = @ARGV;
my $leaf = pop @parts;
sub same_dir {
  my ($dev, $ino) = @_;
  my @st = stat('.');
  return @st && "$st[0]" eq $dev && "$st[1]" eq $ino;
}
same_dir($root_dev, $root_ino) or exit 1;
for my $part (@parts) {
  sysopen(my $dir, $part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW) or exit 1;
  chdir($dir) or exit 1;
}
same_dir($parent_dev, $parent_ino) or exit 1;
$| = 1;
print "ready\n";
my $grant = <STDIN>;
exit 1 unless defined($grant) && $grant eq "discard\n";
lstat($leaf) && (-f _ || -l _) or exit 1;
unlink($leaf) == 1 or exit 1;
`;

const pinWindowsDiscardParent = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class GitReviewDirectory {
  public const uint FILE_SHARE_READ = 0x00000001;
  public const uint FILE_SHARE_WRITE = 0x00000002;
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
    IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass,
    ref byte deleteFile, uint size);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass,
    ref uint flags, uint size);
}
'@
$pins = @()
$ancestorShare = [GitReviewDirectory]::FILE_SHARE_READ -bor [GitReviewDirectory]::FILE_SHARE_WRITE
try {
  $path = $env:CINDY_GIT_REVIEW_PARENT
  $prefix = [IO.Path]::GetPathRoot($path)
  $parts = $path.Substring($prefix.Length).Split('\', [StringSplitOptions]::RemoveEmptyEntries)
  foreach ($name in (@('') + $parts)) {
    if ($name) { $prefix = [IO.Path]::Combine($prefix, $name) }
    $pin = [GitReviewDirectory]::CreateFileW($prefix, 128, $ancestorShare, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
    if ($pin.IsInvalid) { throw 'directory unavailable' }
    $pins += $pin
    $attr = [IO.File]::GetAttributes($prefix)
    if (($attr -band 0x400) -or -not ($attr -band 0x10)) { throw 'unexpected directory' }
  }
  [Console]::WriteLine('ready')
  [Console]::Out.Flush()
  if ([Console]::ReadLine() -ne 'discard') { exit 1 }
  $target = [IO.Path]::Combine($path, $env:CINDY_GIT_REVIEW_LEAF)
  $leaf = [GitReviewDirectory]::CreateFileW($target, 0x10080, 1, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
  if ($leaf.IsInvalid) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -in 5, 32, 33) { exit 2 }
    throw 'file unavailable'
  }
  $pins += $leaf
  $attrs = [IO.File]::GetAttributes($target)
  if (($attrs -band 0x10) -and -not ($attrs -band 0x400)) { throw 'refusing to discard a directory' }
  [uint32]$flags = 0x13
  if (-not [GitReviewDirectory]::SetFileInformationByHandle($leaf, 21, [ref]$flags, 4)) {
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($err -in 1, 50, 87) {
      [byte]$delete = 1
      if ([GitReviewDirectory]::SetFileInformationByHandle($leaf, 4, [ref]$delete, 1)) { exit 0 }
      $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    }
    if ($err -in 5, 32, 33) { exit 2 }
    throw 'unlink failed'
  }
} finally { foreach ($pin in $pins) { $pin.Dispose() } }
`;

async function discardUntracked(repoRoot: string, gitPath: string): Promise<void> {
  const root = await fs.realpath(repoRoot);
  const parts = gitPath.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || (process.platform === 'win32' && /[\\:]/.test(part))))
    throw new GitReviewStageError('invalid untracked path');
  const target = toRepoFsPath(root, gitPath);
  const parent = path.dirname(target);
  const rootId = await fs.stat(root, { bigint: true });
  const parentId = await fs.lstat(parent, { bigint: true });
  if (!parentId.isDirectory() || !rootId.ino || !parentId.ino)
    throw new GitReviewStageError('refusing to discard path outside repository');
  const authorize = () => {
    checkGitReviewDispatch(repoRoot, ['discard-untracked', gitPath]);
    const currentRoot = statSync(root, { bigint: true });
    const currentParent = statSync(parent, { bigint: true });
    if (currentRoot.dev !== rootId.dev || currentRoot.ino !== rootId.ino
      || currentParent.dev !== parentId.dev || currentParent.ino !== parentId.ino)
      throw new GitReviewStageError('discard parent changed');
  };
  if (process.platform === 'linux') {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const handles = [await fs.open(root, flags)];
    try {
      const openedRoot = await handles[0]!.stat({ bigint: true });
      if (openedRoot.dev !== rootId.dev || openedRoot.ino !== rootId.ino) throw new GitReviewStageError('discard root changed');
      for (const part of parts.slice(0, -1))
        handles.push(await fs.open('/proc/self/fd/' + handles.at(-1)!.fd + '/' + part, flags));
      const directory = handles.at(-1)!;
      const pinned = await directory.stat({ bigint: true });
      if (pinned.dev !== parentId.dev || pinned.ino !== parentId.ino) throw new GitReviewStageError('discard parent changed');
      const leaf = '/proc/self/fd/' + directory.fd + '/' + parts.at(-1)!;
      const entry = lstatSync(leaf, { bigint: true });
      if (!entry.isFile() && !entry.isSymbolicLink()) throw new GitReviewStageError('refusing to discard a non-file');
      authorize();
      await fs.unlink(leaf);
    } finally {
      await Promise.all(handles.map(handle => handle.close()));
    }
    return;
  }
  const windows = process.platform === 'win32';
  const program = windows
    ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
    : '/usr/bin/perl';
  const args = windows
    ? ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(pinWindowsDiscardParent, 'utf16le').toString('base64')]
    : ['-e', discardFromPinnedParent, '--', String(rootId.dev), String(rootId.ino), String(parentId.dev), String(parentId.ino), ...parts];
  const child = spawn(program, args, { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: windows ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
      PATH: process.env.PATH, CINDY_GIT_REVIEW_PARENT: parent, CINDY_GIT_REVIEW_LEAF: parts.at(-1) } : { PATH: '/usr/bin:/bin' } });
  const closed = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new GitReviewStageError(
      windows && code === 2
        ? 'cannot discard file: it is in use, read-only, or you do not have permission to delete it'
        : 'refusing to discard path outside repository or changed parent',
    )));
  });
  child.stdin.on('error', () => {});
  try {
    const ready = async () => {
      let message = '';
      for await (const chunk of child.stdout) {
        message += String(chunk);
        if (message.trimEnd() === 'ready' && message.endsWith('\n')) return;
      }
      throw new GitReviewStageError('refusing to discard path outside repository or changed parent');
    };
    await Promise.race([ready(), closed]);
    authorize();
    child.stdin.end('discard\n');
    await closed;
  } finally {
    child.stdin.destroy();
    await closed.catch(() => {});
  }
}

async function restoreStaged(repoRoot: string, target: ReviewFileTarget): Promise<void> {
  const pathspecs = pathspecsForTarget(target);
  try {
    await runGit(['restore', '--staged', '--', ...pathspecs], { cwd: repoRoot });
  } catch (err) {
    if (!(err instanceof GitRunError)) throw err;
    await runGit(['reset', '-q', 'HEAD', '--', ...pathspecs], { cwd: repoRoot });
  }
}

export async function stageFile(scope: ReviewScope, status: ReviewStatus, target: ReviewFileTarget): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  const file = assertFreshFileTarget(status, target.source, target);
  const freshTarget = targetFromStatus(file, target.source);
  if (freshTarget.oldPath) {
    await runGit(['rm', '--cached', '--ignore-unmatch', '-q', '--', literalPathspec(freshTarget.oldPath)], {
      cwd: repoRoot,
    });
  }
  await runGit(['add', '--', literalPathspec(freshTarget.path)], { cwd: repoRoot });
}

export async function unstageFile(scope: ReviewScope, status: ReviewStatus, target: ReviewFileTarget): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  const file = assertFreshFileTarget(status, 'staged', target);
  await restoreStaged(repoRoot, targetFromStatus(file, 'staged'));
}

interface RawDiffEntry { oldMode: string; newMode: string; oldOid: string; newOid: string; status: string }

function parseRawDiffEntries(stdout: string) {
  const entries = new Map<string, RawDiffEntry>();
  const parts = stdout.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const filePath = parts[i + 1];
    if (!meta?.startsWith(':') || !filePath) continue;
    const [oldMode, newMode, oldOid, newOid, status] = meta.slice(1).split(' ');
    if (oldMode && newMode && oldOid && newOid && status) {
      entries.set(filePath, { oldMode, newMode, oldOid, newOid, status });
    }
  }
  return entries;
}

function isIntentToAddEntry(entry: RawDiffEntry | undefined): boolean {
  return Boolean(
    entry && entry.status === 'A' && entry.oldMode === '000000' && entry.newMode !== '000000'
    && entry.newMode !== '160000' && /^0+$/.test(entry.oldOid) && /^0+$/.test(entry.newOid),
  );
}

async function assertParentsNotOccupied(root: string, gitPath: string): Promise<void> {
  let current = root;
  for (const part of gitPath.split('/').slice(0, -1)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (!stat) return;
    if (!stat.isDirectory()) {
      throw new GitReviewStageError(`refusing to overwrite existing file at ${path.relative(root, current)}`, undefined, 'stale');
    }
  }
}

async function withIndexLock(repoRoot: string, update: (lockedIndex: string) => Promise<void>): Promise<void> {
  const { stdout } = await runGit(['rev-parse', '--git-path', 'index'], { cwd: repoRoot });
  const indexPath = await fs.realpath(path.resolve(repoRoot, stdout.replace(/\r?\n$/, '')));
  const lockPath = `${indexPath}.lock`;
  checkGitReviewDispatch(repoRoot, ['lock-index']);
  const lock = await fs.open(lockPath, 'wx').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'EEXIST') throw new GitReviewStageError('git index is locked by another process; try again after it finishes');
    throw err;
  });
  const nestedLockPath = `${lockPath}.lock`;
  let committed = false;
  try {
    try {
      await fs.rm(nestedLockPath, { force: true, maxRetries: 3 });
      const indexTime = Number((await fs.stat(indexPath, { bigint: true })).mtimeNs / 1_000_000_000n);
      await lock.writeFile(await fs.readFile(indexPath));
      await lock.utimes(indexTime, indexTime);
    } finally {
      await lock.close();
    }
    await update(lockPath);
    renameSyncWithRetry(lockPath, indexPath, true, () => checkGitReviewDispatch(repoRoot, ['commit-index']));
    committed = true;
  } finally {
    if (!committed) {
      await fs.rm(nestedLockPath, { force: true, maxRetries: 3 }).catch(() => undefined);
      await fs.rm(lockPath, { force: true, maxRetries: 3 });
    }
  }
}

async function discardIntentToAddRename(repoRoot: string, file: FileStatus): Promise<void> {
  const oldPath = file.oldPath;
  if (!oldPath || oldPath === file.path || file.isSubmodule) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  const root = await fs.realpath(repoRoot);
  const oldAbs = toRepoFsPath(root, oldPath);
  const newAbs = toRepoFsPath(root, file.path);
  await assertParentsNotOccupied(root, oldPath);
  const oldStat = await fs.lstat(oldAbs, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (oldStat) {
    throw new GitReviewStageError(`refusing to overwrite existing file at ${oldPath}`, undefined, 'stale');
  }
  const newStat = await fs.lstat(newAbs, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    throw err;
  });
  if (!newStat.isFile() && !newStat.isSymbolicLink()) {
    throw new GitReviewStageError('refusing to discard a non-file');
  }
  await withIndexLock(repoRoot, async (lockedIndex) => {
    const options = { cwd: repoRoot, extraEnv: { GIT_INDEX_FILE: lockedIndex } };
    const readEntries = async () => parseRawDiffEntries((await runGit(
      ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--', literalPathspec(oldPath), literalPathspec(file.path)],
      options,
    )).stdout);
    const entries = await readEntries();
    const oldEntry = entries.get(oldPath);
    const isZero = (oid: string) => /^0+$/.test(oid);
    const oldValid = Boolean(
      oldEntry && oldEntry.status === 'D' && oldEntry.oldMode !== '000000' && oldEntry.oldMode !== '160000'
      && oldEntry.newMode === '000000' && !isZero(oldEntry.oldOid) && isZero(oldEntry.newOid),
    );
    if (!oldValid || !isIntentToAddEntry(entries.get(file.path))) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    await runGit(['checkout-index', '-u', '--', oldPath], options).catch((err: unknown) => {
      if (err instanceof GitRunError && /already exists|File exists/.test(err.stderr)) {
        throw new GitReviewStageError(`refusing to overwrite existing file at ${oldPath}`, err.stderr, 'stale');
      }
      throw err;
    });
    const verify = await readEntries();
    const restoredStat = await fs.lstat(oldAbs, { bigint: true }).catch(() => null);
    if (verify.has(oldPath) || !restoredStat) {
      throw new GitReviewStageError(`failed to verify restored file at ${oldPath}`);
    }
    if (!isIntentToAddEntry(verify.get(file.path))) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    await runGit(['rm', '--cached', '-q', '--', literalPathspec(file.path)], options);
  });
  await discardUntracked(repoRoot, file.path);
}

export async function discardFile(scope: ReviewScope, status: ReviewStatus, target: ReviewFileTarget): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  const file = assertFreshFileTarget(status, 'unstaged', target);

  if (file.isUntracked) {
    await discardUntracked(repoRoot, file.path);
    return;
  }

  if (file.worktreeStatus === 'renamed') {
    await discardIntentToAddRename(repoRoot, file);
    return;
  }

  await runGit(['restore', '--', ...currentPathspecForTarget(targetFromStatus(file, 'unstaged'))], { cwd: repoRoot });
}

function findStatusForTarget(status: ReviewStatus, source: 'staged' | 'unstaged', diff: FileDiff): FileStatus | null {
  return status.files.find((file) =>
    file.path === diff.path &&
    file.sources.includes(source) &&
    (diff.oldPath ? file.oldPath === diff.oldPath : true),
  ) ?? null;
}

function isPartialForbidden(diff: FileDiff): string | null {
  if (diff.kind !== 'text') return diff.kind;
  if (diff.isSubmodule) return 'submodule';
  if (diff.isBinary) return 'binary';
  if (diff.status === 'renamed' || diff.status === 'copied') return 'rename';
  if (diff.status === 'typechange') return 'typechange';
  if (
    diff.mode.old &&
    diff.mode.new &&
    diff.mode.old !== '000000' &&
    diff.mode.new !== '000000' &&
    diff.mode.old !== diff.mode.new
  ) {
    return 'typechange';
  }
  return null;
}

function selectionCoversAllSelectable(diff: FileDiff, selection: DiffSelection): boolean {
  const selectedByHunk = new Map(selection.lines.map((item) => [item.hunkIndex, new Set(item.lineIndices)]));
  let sawSelectable = false;
  for (const hunk of diff.hunks) {
    const selected = selectedByHunk.get(hunk.index) ?? new Set<number>();
    for (const lineIndex of hunk.selectableLines) {
      sawSelectable = true;
      if (!selected.has(lineIndex)) return false;
    }
  }
  return sawSelectable;
}

function assertFreshDiff(expected: FileDiff, current: FileDiff): void {
  if (
    expected.rawPatch !== current.rawPatch ||
    expected.index.oldOid !== current.index.oldOid ||
    expected.index.newOid !== current.index.newOid ||
    expected.kind !== current.kind
  ) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
}

async function readCurrentDiff(
  scope: ReviewScope,
  source: 'staged' | 'unstaged',
  expected: FileDiff,
  options: ReviewDiffReadOptions = {},
): Promise<FileDiff> {
  if (!scope.repoRoot) throw new GitReviewStageError('No git repository');
  const status = await readStatus(scope);
  const file = findStatusForTarget(status, source, expected);
  if (!file) throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  return readFileDiff(status.scope, source, file, options);
}

function normalizedContent(content: string): string {
  return content.replace(/\s+/g, '');
}

function selectedLineKeys(diff: FileDiff, selection: DiffSelection): Array<{
  type: DiffLine['type'];
  lineNumber: number | null;
  normalized: string;
}> {
  const keys: Array<{ type: DiffLine['type']; lineNumber: number | null; normalized: string }> = [];
  for (const item of selection.lines) {
    const hunk = diff.hunks.find((candidate) => candidate.index === item.hunkIndex);
    if (!hunk) continue;
    const selected = new Set(item.lineIndices);
    for (const line of hunk.lines) {
      if (!line.selectable || !selected.has(line.index)) continue;
      keys.push({
        type: line.type,
        lineNumber: line.type === 'add' ? line.newLineNumber : line.oldLineNumber,
        normalized: normalizedContent(line.content),
      });
    }
  }
  return keys;
}

function mapWhitespaceHiddenStageSelection(filteredDiff: FileDiff, fullDiff: FileDiff, selection: DiffSelection): DiffSelection {
  const keys = selectedLineKeys(filteredDiff, selection);
  if (keys.length === 0) return selection;

  const matchedByHunk = new Map<number, number[]>();
  const used = new Set<string>();
  for (const key of keys) {
    let matched: { hunkIndex: number; lineIndex: number } | null = null;
    for (const hunk of fullDiff.hunks) {
      for (const line of hunk.lines) {
        const id = `${hunk.index}:${line.index}`;
        if (used.has(id) || !line.selectable || line.type !== key.type) continue;
        const lineNumber = line.type === 'add' ? line.newLineNumber : line.oldLineNumber;
        if (lineNumber !== key.lineNumber) continue;
        if (normalizedContent(line.content) !== key.normalized) continue;
        matched = { hunkIndex: hunk.index, lineIndex: line.index };
        used.add(id);
        break;
      }
      if (matched) break;
    }
    if (!matched) {
      throw new GitReviewStageError('cannot map hidden-whitespace hunk to the current diff; refresh and retry', undefined, 'stale');
    }
    const lines = matchedByHunk.get(matched.hunkIndex) ?? [];
    lines.push(matched.lineIndex);
    matchedByHunk.set(matched.hunkIndex, lines);
  }

  return {
    lines: Array.from(matchedByHunk.entries()).map(([hunkIndex, lineIndices]) => ({
      hunkIndex,
      lineIndices,
    })),
  };
}

async function resolvePatchDiffAndSelection(
  scope: ReviewScope,
  source: 'staged' | 'unstaged',
  action: ReviewStageAction,
  currentDiff: FileDiff,
  selection: DiffSelection,
  options: ReviewDiffReadOptions,
): Promise<{ diff: FileDiff; selection: DiffSelection }> {
  if (!options.ignoreWhitespace || action !== 'stage') {
    return { diff: currentDiff, selection };
  }

  const fullDiff = await readCurrentDiff(scope, source, currentDiff, { ignoreWhitespace: false });
  const forbidden = isPartialForbidden(fullDiff);
  if (forbidden) throw new GitReviewStageError(`partial ${action} is not supported for ${forbidden} files`);
  return {
    diff: fullDiff,
    selection: mapWhitespaceHiddenStageSelection(currentDiff, fullDiff, selection),
  };
}

export async function applyHunkSelection(
  scope: ReviewScope,
  status: ReviewStatus,
  action: ReviewStageAction,
  expectedDiff: FileDiff,
  selection: DiffSelection,
  options: ReviewDiffReadOptions = {},
): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  const source = action === 'stage' || action === 'discard' ? 'unstaged' : 'staged';
  if (expectedDiff.source !== source) {
    throw new GitReviewStageError(`cannot ${action} ${expectedDiff.source} diff`);
  }

  const currentDiff = await readCurrentDiff(scope, source, expectedDiff, options);
  assertFreshDiff(expectedDiff, currentDiff);
  const forbidden = isPartialForbidden(currentDiff);
  if (forbidden) throw new GitReviewStageError(`partial ${action} is not supported for ${forbidden} files`);

  if (
    action === 'unstage' &&
    currentDiff.status === 'added' &&
    selectionCoversAllSelectable(currentDiff, selection)
  ) {
    await restoreStaged(repoRoot, {
      path: currentDiff.path,
      oldPath: currentDiff.oldPath,
      source: 'staged',
    });
    return;
  }

  const patchInput = await resolvePatchDiffAndSelection(scope, source, action, currentDiff, selection, options);
  const formatDiff = action === 'unstage' && patchInput.diff.status === 'added'
    ? { ...patchInput.diff, status: 'modified' as const }
    : patchInput.diff;
  let patch: string;
  try {
    patch = formatPatchForSelection(formatDiff, patchInput.selection);
  } catch (err) {
    if (err instanceof PatchFormatError) throw new GitReviewStageError(err.message);
    throw err;
  }

  const args = ['apply'];
  if (action !== 'discard') args.push('--cached');
  if (action === 'unstage' || action === 'discard') args.push('-R');
  args.push('--unidiff-zero', '--whitespace=nowarn', '-');
  try {
    await runGit(args, { cwd: repoRoot, stdin: patch });
  } catch (err) {
    if (err instanceof GitRunError) {
      throw new GitReviewStageError('diff is stale; refresh and retry', err.stderr || err.message, 'stale');
    }
    throw err;
  }
}

async function runFileAction(
  scope: ReviewScope,
  status: ReviewStatus,
  action: ReviewStageAction,
  target: ReviewFileTarget,
): Promise<void> {
  if (action === 'stage') await stageFile(scope, status, target);
  else if (action === 'unstage') await unstageFile(scope, status, target);
  else await discardFile(scope, status, target);
}

export async function applyFileBatch(
  scope: ReviewScope,
  status: ReviewStatus,
  action: ReviewStageAction,
  targets: ReviewFileTarget[],
): Promise<ReviewStageOperationSummary> {
  assertWritable(scope, status);
  const summary: ReviewStageOperationSummary = {
    action,
    succeeded: [],
    failed: [],
    partial: false,
  };
  for (const target of targets) {
    try {
      await runFileAction(scope, status, action, target);
      summary.succeeded.push(targetLabel(target));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      summary.failed.push({
        path: targetLabel(target),
        error: message,
        stderr: err instanceof GitReviewStageError ? err.stderr : err instanceof GitRunError ? err.stderr : undefined,
      });
      summary.partial = summary.succeeded.length > 0;
      if (!(err instanceof GitReviewStageError && err.kind === 'stale')) break;
    }
  }
  return summary;
}
