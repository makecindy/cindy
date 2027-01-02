import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, promises as fs, lstatSync, statSync } from 'node:fs';
import path from 'node:path';

import { checkGitReviewDispatch, GitRunError, runGit, runGitBuffer } from './gitRunner.js';
import { parseGitDiff } from './diffParser.js';
import { LARGE_TEXT_THRESHOLD_BYTES, readFileDiff } from './diffReader.js';
import { formatPatchForSelection, PatchFormatError } from './patchFormatter.js';
import { lstatReviewWorktreePath } from './reviewFileRunner.js';
import { getPorcelainObjectOids, readStatus } from './statusReader.js';
import { computeEmptyWorktreeDirOid, computeWorktreeContentOid, sameRepoRoot, worktreePathExists } from './worktreeFingerprint.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';
import { sha256Hex } from '../../shared/gitReviewDiscardSnapshot.js';
import type {
  DiffChangeKind,
  DiffSelection,
  DiffLine,
  FileDiff,
  FileStatus,
  ReviewDiffReadOptions,
  ReviewFileDiscardSnapshot,
  ReviewFileOperationOptions,
  ReviewFileTarget,
  ReviewScope,
  ReviewStageAction,
  ReviewStageOperationSummary,
  ReviewStatus,
} from './types.js';

type StageErrorKind = 'generic' | 'stale' | 'path-local';

export class GitReviewStageError extends Error {
  readonly stderr?: string;
  readonly kind: StageErrorKind;

  constructor(message: string, stderr?: string, kind: StageErrorKind = 'generic') {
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
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new GitReviewStageError(`refusing to modify path outside repository: ${gitPath}`);
  }
  return abs;
}

const restorePathDenials = new Map([
  ['EBUSY', 'resource busy'],
  ['EPERM', 'operation not permitted'],
  ['EACCES', 'permission denied'],
]);

function throwRestorePathError(error: NodeJS.ErrnoException, action: string, gitPath: string): never {
  const reason = error.code && restorePathDenials.get(error.code);
  if (!reason) throw error;
  throw new GitReviewStageError(
    `restore blocked: cannot ${action} ${gitPath}: ${reason} (${error.code})`,
    undefined,
    'path-local',
  );
}

async function isGitlink(repoRoot: string, gitPath: string): Promise<boolean> {
  return (await runGit(['ls-files', '--stage', '-z', '--', literalPathspec(gitPath)], { cwd: repoRoot })).stdout.startsWith('160000 ');
}

async function assertRestorePathUnoccupied(repoRoot: string, gitPath: string): Promise<void> {
  const parts = gitPath.split('/');
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const prefix = parts.slice(0, depth).join('/');
    const current = toRepoFsPath(repoRoot, prefix);
    const entry = await fs.lstat(current, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throwRestorePathError(error, 'inspect', prefix);
    });
    if (!entry) return;
    let occupant: string | null = null;
    if (depth < parts.length) {
      if (!entry.isDirectory()) occupant = `${entry.isSymbolicLink() ? 'a link' : 'a file'}, not a directory`;
    } else if (entry.isDirectory() && !(await isGitlink(repoRoot, gitPath))) {
      const inside = await fs.readdir(current, { recursive: true, withFileTypes: true })
        .catch((error: NodeJS.ErrnoException) => throwRestorePathError(error, 'read directory', prefix));
      if (inside.some((item) => !item.isDirectory())) occupant = 'a directory with files in it';
    }
    if (occupant) throw new GitReviewStageError(`restore blocked: ${prefix} is ${occupant}`, undefined, 'stale');
  }
}

async function parkWindowsLink(repoRoot: string, target: string, gitPath: string): Promise<string> {
  const parent = path.dirname(target);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const aside = path.join(parent, '.cindy-link-' + randomUUID());
    const occupied = await fs.lstat(aside, { bigint: true }).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throwRestorePathError(error, 'check the temporary link name for', gitPath);
    });
    if (occupied) continue;
    checkGitReviewDispatch(repoRoot, ['restore', '--', literalPathspec(gitPath)]);
    await fs.rename(target, aside)
      .catch((error: NodeJS.ErrnoException) => throwRestorePathError(error, 'temporarily move the link at', gitPath));
    return aside;
  }
  throw new GitReviewStageError('restore blocked: could not find a free temporary link name', undefined, 'path-local');
}

async function restoreOverWindowsLink(repoRoot: string, gitPath: string, restore: (parked: boolean) => Promise<unknown>): Promise<void> {
  const target = toRepoFsPath(repoRoot, gitPath);
  const isLink = process.platform === 'win32' && await fs.lstat(target, { bigint: true }).then((entry) => entry.isSymbolicLink(), () => false);
  if (!isLink || await isGitlink(repoRoot, gitPath)) return void await restore(false);
  const aside = await parkWindowsLink(repoRoot, target, gitPath);
  await restore(true).catch(async (error: Error) => {
    const vacant = await fs.lstat(target, { bigint: true }).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT');
    if (vacant && await fs.rename(aside, target).then(() => true, () => false)) throw error;
    throw new GitReviewStageError(
      `${error.message}; the original link was not put back and is kept as ${path.basename(aside)}`,
      error instanceof GitRunError ? error.stderr : undefined,
    );
  });
  await fs.unlink(aside).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return;
    throw new GitReviewStageError(
      `file restored, but the original link could not be removed and is kept as ${path.basename(aside)}: ${error.message}`,
      undefined,
      'path-local',
    );
  });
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
    await runGit(['restore', '--staged', '--', ...pathspecs], { cwd: repoRoot, settleAfterExit: true });
  } catch (err) {
    if (!(err instanceof GitRunError)) throw err;
    await runGit(['reset', '-q', 'HEAD', '--', ...pathspecs], { cwd: repoRoot, settleAfterExit: true });
  }
}

export async function stageFile(scope: ReviewScope, status: ReviewStatus, target: ReviewFileTarget): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  const file = assertFreshFileTarget(status, target.source, target);
  const freshTarget = targetFromStatus(file, target.source);
  if (freshTarget.oldPath) {
    await runGit(['rm', '--cached', '--ignore-unmatch', '-q', '--', literalPathspec(freshTarget.oldPath)], {
      cwd: repoRoot,
      settleAfterExit: true,
    });
  }
  await runGit(['add', '--', literalPathspec(freshTarget.path)], { cwd: repoRoot, settleAfterExit: true });
}

export async function unstageFile(scope: ReviewScope, status: ReviewStatus, target: ReviewFileTarget): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  const file = assertFreshFileTarget(status, 'staged', target);
  await restoreStaged(repoRoot, targetFromStatus(file, 'staged'));
}

function normalizeOid(oid: string | null | undefined): string | null {
  if (!oid || /^0+$/u.test(oid)) return null;
  return oid.toLowerCase();
}

function sameOid(expected: string | null | undefined, actual: string | null | undefined): boolean {
  const a = normalizeOid(expected);
  const b = normalizeOid(actual);
  if (a === null || b === null) return a === b;
  if (a === b) return true;
  if (a.length !== b.length && Math.min(a.length, b.length) < 40) {
    return a.length < b.length ? b.startsWith(a) : a.startsWith(b);
  }
  return false;
}

function normalizeDiscardStatus(status: DiffChangeKind, file: FileStatus): DiffChangeKind {
  if (!file.isUntracked && file.worktreeStatus === 'typechange' && (status === 'added' || status === 'typechange')) {
    return 'typechange';
  }
  return status;
}

function unstagedStatusFromFile(file: FileStatus): DiffChangeKind {
  if (file.isUntracked) return 'untracked';
  const status = file.worktreeStatus ?? file.indexStatus;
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

async function readIndexStageOid(repoRoot: string, gitPath: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(['ls-files', '-s', '-z', '--', literalPathspec(gitPath)], {
      cwd: repoRoot,
      maxStdoutBytes: 1024 * 1024,
    });
    const record = stdout.split('\0').find(Boolean);
    if (!record) return null;
    const tab = record.indexOf('\t');
    if (tab < 0) return null;
    const oid = record.slice(0, tab).trim().split(/\s+/u)[1] ?? '';
    return /^[0-9a-f]{4,64}$/iu.test(oid) ? normalizeOid(oid) : null;
  } catch {
    return null;
  }
}

async function readWorktreeStatSize(repoRoot: string, gitPath: string): Promise<number | null> {
  try {
    return (await lstatReviewWorktreePath(repoRoot, gitPath)).size;
  } catch {
    return null;
  }
}

async function assertDeletedWorktreeOccupantMatches(
  repoRoot: string,
  gitPath: string,
  expectedNewOid: string | null | undefined,
): Promise<void> {
  const expectedDirOid = normalizeOid(expectedNewOid);
  if (expectedDirOid) {
    const currentDirOid = await computeEmptyWorktreeDirOid(repoRoot, gitPath);
    if (!currentDirOid || currentDirOid !== expectedDirOid) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    return;
  }
  if (await worktreePathExists(repoRoot, gitPath)) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
}

async function assertFreshDiscardTarget(
  scope: ReviewScope,
  status: ReviewStatus,
  file: FileStatus,
  expected: ReviewFileDiscardSnapshot,
  options: ReviewFileOperationOptions,
): Promise<void> {
  const repoRoot = scope.repoRoot;
  if (!repoRoot) throw new GitReviewStageError('No git repository');
  const porcelainOids = getPorcelainObjectOids(status);
  if ((expected.status === 'untracked') !== file.isUntracked) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  if (expected.kind === 'too-large') {
    if (file.isSubmodule) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    const currentStatus = unstagedStatusFromFile(file);
    if (normalizeDiscardStatus(expected.status, file) !== normalizeDiscardStatus(currentStatus, file)) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    const currentOldOid = file.isUntracked
      ? null
      : (normalizeOid(porcelainOids?.get(file.path)?.indexOid ?? null) ?? await readIndexStageOid(repoRoot, file.path));
    if (!sameOid(expected.oldOid, currentOldOid)) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    if (expected.status === 'deleted') {
      await assertDeletedWorktreeOccupantMatches(repoRoot, file.path, expected.newOid);
      return;
    }
    const currentSize = await readWorktreeStatSize(repoRoot, file.path);
    if (expected.size !== currentSize) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    const expectedNewOid = normalizeOid(expected.newOid);
    const currentNewOid = await computeWorktreeContentOid(repoRoot, file.path);
    if (!expectedNewOid || !currentNewOid || expectedNewOid !== currentNewOid) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    return;
  }
  if (expected.status === 'deleted') {
    await assertDeletedWorktreeOccupantMatches(repoRoot, file.path, expected.newOid);
  } else if (!file.isSubmodule) {
    const currentSize = await readWorktreeStatSize(repoRoot, file.path);
    if (expected.size !== currentSize) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
  }
  const currentDiff = await readFileDiff(scope, 'unstaged', file, {
    ignoreWhitespace: options.ignoreWhitespace === true,
  });
  const currentOldOid =
    normalizeOid(currentDiff.index.oldOid) ??
    (file.isUntracked ? null : normalizeOid(porcelainOids?.get(file.path)?.indexOid ?? null));

  if (normalizeDiscardStatus(expected.status, file) !== normalizeDiscardStatus(currentDiff.status, file)) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  if (!sameOid(expected.oldOid, currentOldOid)) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  if (expected.status === 'deleted') {
    if (expected.kind === 'text' && expected.rawPatchSha256) {
      if (currentDiff.kind !== 'text') {
        throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
      }
      if (sha256Hex(currentDiff.rawPatch) !== expected.rawPatchSha256) {
        throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
      }
      if (expected.modeOld !== undefined && expected.modeOld !== currentDiff.mode.old) {
        throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
      }
      if (expected.modeNew !== undefined && expected.modeNew !== currentDiff.mode.new) {
        throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
      }
    } else if (expected.kind !== currentDiff.kind) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    await assertDeletedWorktreeOccupantMatches(repoRoot, file.path, expected.newOid);
    return;
  }
  if (expected.size !== currentDiff.size) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }

  if (expected.kind === 'text' && expected.rawPatchSha256) {
    if (currentDiff.kind !== 'text') {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    if (sha256Hex(currentDiff.rawPatch) !== expected.rawPatchSha256) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    if (expected.modeOld !== undefined && expected.modeOld !== currentDiff.mode.old) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    if (expected.modeNew !== undefined && expected.modeNew !== currentDiff.mode.new) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    const currentNewOid = normalizeOid(currentDiff.index.newOid);
    if (!sameOid(expected.newOid, currentNewOid)) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    return;
  }

  if (expected.kind !== currentDiff.kind) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  if (file.isSubmodule) {
    if (expected.rawPatchSha256 && sha256Hex(currentDiff.rawPatch) !== expected.rawPatchSha256) {
      throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
    }
    return;
  }
  const expectedNewOid = normalizeOid(expected.newOid);
  const currentNewOid =
    currentDiff.kind !== 'text' && normalizeOid(currentDiff.index.newOid)
      ? normalizeOid(currentDiff.index.newOid)
      : await computeWorktreeContentOid(repoRoot, file.path);
  if (!expectedNewOid || !currentNewOid || expectedNewOid !== currentNewOid) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
}

async function validateDiscardTarget(
  scope: ReviewScope,
  status: ReviewStatus,
  target: ReviewFileTarget,
  options: ReviewFileOperationOptions,
): Promise<FileStatus> {
  const file = assertFreshFileTarget(status, 'unstaged', target);
  if (target.expected) {
    await assertFreshDiscardTarget(scope, status, file, target.expected, options);
  }
  return file;
}

async function executeDiscardFile(repoRoot: string, file: FileStatus): Promise<void> {
  const paths = [file.path, file.oldPath]
    .filter((entry): entry is string => Boolean(entry))
    .map((entry) => path.resolve(repoRoot, ...entry.split('/')));
  await trackManualTeammateWrite({ paths }, async () => {
    if (file.isUntracked) {
      await discardUntracked(repoRoot, file.path);
      return;
    }
    await assertRestorePathUnoccupied(repoRoot, file.path);
    await restoreOverWindowsLink(repoRoot, file.path, (parked) =>
      runGit(['restore', '--', ...currentPathspecForTarget(targetFromStatus(file, 'unstaged'))], {
        cwd: repoRoot,
        settleAfterExit: !parked,
      }));
  });
}

export async function discardFile(
  scope: ReviewScope,
  status: ReviewStatus,
  target: ReviewFileTarget,
  options: ReviewFileOperationOptions = {},
): Promise<void> {
  const repoRoot = assertWritable(scope, status);
  if (options.expectedRepoRoot && !(await sameRepoRoot(repoRoot, options.expectedRepoRoot))) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  const file = await validateDiscardTarget(scope, status, target, options);
  await executeDiscardFile(repoRoot, file);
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

function sameHunkLayout(preview: FileDiff, patch: FileDiff): boolean {
  return preview.hunks.length === patch.hunks.length && preview.hunks.every((hunk, i) => {
    const other = patch.hunks[i];
    return hunk.index === other.index &&
      hunk.oldStart === other.oldStart && hunk.newStart === other.newStart &&
      hunk.oldLines === other.oldLines && hunk.newLines === other.newLines &&
      hunk.selectableLines.length === other.selectableLines.length &&
      hunk.selectableLines.every((index, j) => index === other.selectableLines[j]) &&
      hunk.lines.length === other.lines.length && hunk.lines.every((line, j) => {
        const target = other.lines[j];
        return line.index === target.index && line.type === target.type &&
          line.oldLineNumber === target.oldLineNumber && line.newLineNumber === target.newLineNumber &&
          line.selectable === target.selectable && line.noTrailingNewLine === target.noTrailingNewLine;
      });
  });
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
): Promise<{ diff: FileDiff; bytes?: Buffer }> {
  if (!scope.repoRoot) throw new GitReviewStageError('No git repository');
  const status = await readStatus(scope);
  const file = findStatusForTarget(status, source, expected);
  if (!file) throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  let bytes: Buffer | undefined;
  const diff = await readFileDiff(status.scope, source, file, options, (raw) => { bytes = raw; });
  return { diff, bytes };
}

function normalizedContent(content: string): string {
  return content.replace(/\s+/g, '');
}

function splitLinesPreserveEol(text: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (!text) return { lines: [], hasTrailingNewline: false };
  const hasTrailingNewline = text.endsWith('\n');
  return { lines: (hasTrailingNewline ? text.slice(0, -1) : text).split('\n'), hasTrailingNewline };
}

function rejectHiddenWhitespaceMapping(stderr?: string): never {
  throw new GitReviewStageError('cannot map hidden-whitespace hunk to the current diff; refresh and retry', stderr, 'stale');
}

type PushHunkLine = (line: Omit<DiffLine, 'index'>, pick: boolean) => void;

function pushSynthesizedNewlinePair(
  pushLine: PushHunkLine,
  line: DiffLine,
  base: string,
  useCr: boolean,
  reverse: boolean,
): void {
  const withEol = !base.endsWith('\r') && useCr ? `${base}\r` : base;
  const delContent = reverse ? withEol : base;
  const addContent = reverse ? base : withEol;
  pushLine({ ...line, type: 'delete', raw: `-${delContent}`, content: delContent, newLineNumber: null, selectable: true, noTrailingNewLine: !reverse }, true);
  pushLine({ ...line, type: 'add', raw: `+${addContent}`, content: addContent, oldLineNumber: null, selectable: true, noTrailingNewLine: reverse }, true);
}

function remapSelectedHunks(
  diff: FileDiff,
  selection: DiffSelection,
  visit: (hunk: FileDiff['hunks'][number], selected: ReadonlySet<number>, pushLine: PushHunkLine) => void,
): { diff: FileDiff; selection: DiffSelection } {
  const selectedByHunk = new Map(selection.lines.map((item) => [item.hunkIndex, new Set(item.lineIndices)]));
  const nextSelectionLines: DiffSelection['lines'] = [];
  const nextHunks = diff.hunks.map((hunk) => {
    const selected = selectedByHunk.get(hunk.index);
    if (!selected || selected.size === 0) return hunk;
    const nextLines: DiffLine[] = [];
    const nextSelectable: number[] = [];
    const nextSelected: number[] = [];
    const pushLine: PushHunkLine = (line, pick) => {
      const index = nextLines.length;
      nextLines.push({ ...line, index });
      if (line.selectable) nextSelectable.push(index);
      if (pick) nextSelected.push(index);
    };
    visit(hunk, selected, pushLine);
    nextSelectionLines.push({ hunkIndex: hunk.index, lineIndices: nextSelected });
    return { ...hunk, lines: nextLines, selectableLines: nextSelectable };
  });
  return { diff: { ...diff, hunks: nextHunks }, selection: { lines: nextSelectionLines } };
}

function hydrateWhitespaceHiddenStageDiff(
  diff: FileDiff,
  selection: DiffSelection,
  oldText: string,
): { diff: FileDiff; selection: DiffSelection } {
  const { lines: oldLines, hasTrailingNewline } = splitLinesPreserveEol(oldText);
  return remapSelectedHunks(diff, selection, (hunk, selected, pushLine) => {
    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i]!;
      if (line.type === 'add') {
        pushLine(line, line.selectable && selected.has(line.index));
        continue;
      }
      if (line.oldLineNumber === null || line.oldLineNumber < 1 || line.oldLineNumber > oldLines.length) {
        rejectHiddenWhitespaceMapping();
      }
      const oldContent = oldLines[line.oldLineNumber - 1]!;
      if (line.type === 'delete' ? oldContent !== line.content : normalizedContent(oldContent) !== normalizedContent(line.content)) {
        rejectHiddenWhitespaceMapping();
      }
      const isOldEofNoNl = !hasTrailingNewline && line.oldLineNumber === oldLines.length;
      if (line.type === 'delete' && line.selectable && selected.has(line.index)) {
        pushLine({ ...line, noTrailingNewLine: isOldEofNoNl }, true);
        continue;
      }
      if (isOldEofNoNl && hunk.lines.slice(i + 1).some((later) => later.type === 'add' && selected.has(later.index))) {
        const useCr = oldLines.length > 1
          ? oldLines[oldLines.length - 2]!.endsWith('\r')
          : hunk.lines.some((l) => (l.type === 'context' || (l.type === 'add' && selected.has(l.index))) && l.content.endsWith('\r'));
        pushSynthesizedNewlinePair(pushLine, line, oldContent, useCr, false);
        continue;
      }
      pushLine({ ...line, raw: line.type === 'context' ? ` ${oldContent}` : line.raw, content: oldContent, noTrailingNewLine: isOldEofNoNl }, false);
    }
  });
}

function hydrateWhitespaceHiddenReverseDiff(
  diff: FileDiff,
  selection: DiffSelection,
): { diff: FileDiff; selection: DiffSelection } {
  return remapSelectedHunks(diff, selection, (hunk, selected, pushLine) => {
    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i]!;
      if (line.type === 'context' && line.noTrailingNewLine && hunk.lines.slice(i + 1).some((later) => later.type === 'delete' && selected.has(later.index))) {
        const prev = hunk.lines.slice(0, i).filter((l) => l.type !== 'delete').at(-1);
        const useCr = prev ? prev.content.endsWith('\r') : hunk.lines.some((l) => l.content.endsWith('\r'));
        pushSynthesizedNewlinePair(pushLine, line, line.content, useCr, true);
        continue;
      }
      pushLine(line, line.selectable && selected.has(line.index));
    }
  });
}

async function resolvePatchDiffAndSelection(
  scope: ReviewScope,
  byteMode: boolean,
  action: ReviewStageAction,
  currentDiff: FileDiff,
  selection: DiffSelection,
  options: ReviewDiffReadOptions,
): Promise<{ diff: FileDiff; selection: DiffSelection }> {
  if (!options.ignoreWhitespace) return { diff: currentDiff, selection };
  if (action !== 'stage') return hydrateWhitespaceHiddenReverseDiff(currentDiff, selection);
  const selectedHunks = new Set(selection.lines.filter((item) => item.lineIndices.length > 0).map((item) => item.hunkIndex));
  if (!currentDiff.hunks.some((hunk) => selectedHunks.has(hunk.index) && hunk.lines.some((line) => line.type !== 'add'))) {
    return { diff: currentDiff, selection };
  }
  if (!scope.repoRoot) throw new GitReviewStageError('No git repository');
  const oldObject = currentDiff.index.oldOid && !/^0+$/.test(currentDiff.index.oldOid)
    ? currentDiff.index.oldOid
    : `:0:${currentDiff.path}`;
  try {
    const readOptions = { cwd: scope.repoRoot, maxStdoutBytes: LARGE_TEXT_THRESHOLD_BYTES };
    const { stdout: size } = await runGit(['cat-file', '-s', '--end-of-options', oldObject], readOptions);
    if (!/^\d+$/.test(size.trim())) rejectHiddenWhitespaceMapping();
    if (Number(size) > LARGE_TEXT_THRESHOLD_BYTES) {
      throw new GitReviewStageError('partial stage is not supported for large-text files');
    }
    const read = byteMode ? runGitBuffer : runGit;
    const { stdout } = await read(['cat-file', 'blob', '--end-of-options', oldObject], readOptions);
    const oldText = typeof stdout === 'string' ? stdout : stdout.toString('latin1');
    return hydrateWhitespaceHiddenStageDiff(currentDiff, selection, oldText);
  } catch (err) {
    if (err instanceof GitRunError) rejectHiddenWhitespaceMapping(err.stderr || err.message);
    throw err;
  }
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

  const { diff: currentDiff, bytes } = await readCurrentDiff(scope, source, expectedDiff, options);
  assertFreshDiff(expectedDiff, currentDiff);
  const forbidden = isPartialForbidden(currentDiff);
  if (forbidden) throw new GitReviewStageError(`partial ${action} is not supported for ${forbidden} files`);
  const start = bytes?.indexOf('\0\0') ?? -1;
  if (!bytes || bytes.includes(0, start < 0 ? 0 : start + 2)) {
    throw new GitReviewStageError(`partial ${action} is not supported for binary files`);
  }

  const raw = isUtf8(bytes) ? null : bytes.toString('latin1');
  const diff = raw === null ? currentDiff : { ...currentDiff, hunks: parseGitDiff(raw, { source }).hunks };
  if (raw !== null && !sameHunkLayout(currentDiff, diff)) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  if (raw && diff.hunks[0]?.lines.some((line) =>
    (line.oldLineNumber === 1 || line.newLineNumber === 1) && /^(?:\xff\xfe|\xfe\xff)/.test(line.content),
  )) throw new GitReviewStageError(`partial ${action} is not supported for binary files`);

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

  const patchInput = await resolvePatchDiffAndSelection(scope, raw !== null, action, diff, selection, options);
  const reverse = action !== 'stage';
  let patch: string;
  try {
    const patchDiff = raw !== null ? { ...patchInput.diff, path: Buffer.from(diff.path).toString('latin1') } : patchInput.diff;
    patch = formatPatchForSelection(patchDiff, patchInput.selection, reverse);
  } catch (err) {
    if (err instanceof PatchFormatError) throw new GitReviewStageError(err.message);
    throw err;
  }

  const args = ['apply'];
  if (action !== 'discard') args.push('--cached');
  if (reverse) args.push('-R');
  args.push('--unidiff-zero', '--whitespace=nowarn', '-');
  try {
    const applyPatch = () => runGit(args, { cwd: repoRoot, stdin: raw !== null ? Buffer.from(patch, 'latin1') : patch, settleAfterExit: true });
    if (action === 'discard') {
      await trackManualTeammateWrite({ path: path.resolve(repoRoot, ...diff.path.split('/')) }, applyPatch);
    } else {
      await applyPatch();
    }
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
  options: ReviewFileOperationOptions = {},
): Promise<void> {
  if (action === 'stage') await stageFile(scope, status, target);
  else if (action === 'unstage') await unstageFile(scope, status, target);
  else await discardFile(scope, status, target, options);
}

export async function applyFileBatch(
  scope: ReviewScope,
  status: ReviewStatus,
  action: ReviewStageAction,
  targets: ReviewFileTarget[],
  options: ReviewFileOperationOptions = {},
): Promise<ReviewStageOperationSummary> {
  const repoRoot = assertWritable(scope, status);
  if (action === 'discard' && options.expectedRepoRoot && !(await sameRepoRoot(repoRoot, options.expectedRepoRoot))) {
    throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
  }
  const summary: ReviewStageOperationSummary = {
    action,
    succeeded: [],
    failed: [],
    partial: false,
  };
  if (action === 'discard') {
    const validated: Array<{ target: ReviewFileTarget; file: FileStatus }> = [];
    for (const target of targets) {
      try {
        const file = await validateDiscardTarget(scope, status, target, options);
        validated.push({ target, file });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        summary.failed.push({
          path: targetLabel(target),
          error: message,
          stderr: err instanceof GitReviewStageError ? err.stderr : err instanceof GitRunError ? err.stderr : undefined,
        });
        if (!(err instanceof GitReviewStageError && (err.kind === 'stale' || err.kind === 'path-local'))) break;
      }
    }
    for (const { target, file } of validated) {
      try {
        await executeDiscardFile(repoRoot, file);
        summary.succeeded.push(targetLabel(target));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        summary.failed.push({
          path: targetLabel(target),
          error: message,
          stderr: err instanceof GitReviewStageError ? err.stderr : err instanceof GitRunError ? err.stderr : undefined,
        });
        if (!(err instanceof GitReviewStageError && (err.kind === 'stale' || err.kind === 'path-local'))) break;
      }
    }
    summary.partial = summary.succeeded.length > 0 && summary.failed.length > 0;
    return summary;
  }
  for (const target of targets) {
    try {
      await runFileAction(scope, status, action, target, options);
      summary.succeeded.push(targetLabel(target));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      summary.failed.push({
        path: targetLabel(target),
        error: message,
        stderr: err instanceof GitReviewStageError ? err.stderr : err instanceof GitRunError ? err.stderr : undefined,
      });
      if (!(err instanceof GitReviewStageError && (err.kind === 'stale' || err.kind === 'path-local'))) break;
    }
  }
  summary.partial = summary.succeeded.length > 0 && summary.failed.length > 0;
  return summary;
}
