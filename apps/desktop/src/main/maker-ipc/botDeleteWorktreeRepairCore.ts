import { randomUUID } from 'node:crypto';
import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  isWindowsPathLike,
  normalizeWorkingDirForStorage,
  workingDirComparisonKey,
  workingDirEquals,
} from '../../shared/workingDir.js';
import { isRealPathWithinRoot, readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const MAX_GIT_LINK_BYTES = 16_384;
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100];

function replaceFileWithoutBakSync(filePath: string, contents: string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tempPath = path.join(dir, `.${base}.cindy-wt-${process.pid}-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = fsSync.openSync(tempPath, 'wx', 0o600);
    created = true;
    try {
      fsSync.writeFileSync(fd, contents, 'utf8');
    } finally {
      fsSync.closeSync(fd);
    }
    let lastError: unknown;
    for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        fsSync.renameSync(tempPath, filePath);
        created = false;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error;
        lastError = error;
        const delayMs = RENAME_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined) break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
      }
    }
    throw lastError;
  } finally {
    if (created) {
      try {
        fsSync.rmSync(tempPath, { force: true });
      } catch {
      }
    }
  }
}

function isWindowsComparable(a: string, b: string): boolean {
  return process.platform === 'win32' || isWindowsPathLike(a) || isWindowsPathLike(b);
}

function isAbsoluteGitPath(rawPath: string): boolean {
  return rawPath.startsWith('/') || isWindowsPathLike(rawPath);
}

function stripLineEnding(raw: string): string {
  return raw.replace(/\r?\n$/, '').trim();
}

function extractRelativeUnderPrefix(candidate: string, prefix: string): string | null {
  const normalizedCandidate = normalizeWorkingDirForStorage(candidate);
  if (!normalizedCandidate) return null;
  const windows = isWindowsComparable(normalizedCandidate, prefix);
  if (prefix.endsWith('/')) {
    if (
      normalizedCandidate.length <= prefix.length ||
      !workingDirEquals(normalizedCandidate.slice(0, prefix.length), prefix, { windows })
    ) {
      return null;
    }
    return normalizedCandidate.slice(prefix.length);
  }
  if (
    normalizedCandidate.length <= prefix.length + 1 ||
    normalizedCandidate[prefix.length] !== '/' ||
    !workingDirEquals(normalizedCandidate.slice(0, prefix.length), prefix, { windows })
  ) {
    return null;
  }
  return normalizedCandidate.slice(prefix.length + 1);
}

function parseContainedWorktreeDotGitSegments(relativePath: string): string[] | null {
  const segments = relativePath.split('/');
  if (segments.length < 2) return null;
  if (segments[0] === '.git' || segments[segments.length - 1] !== '.git') return null;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.includes('\\') || segment.includes('\0')) {
      return null;
    }
  }
  return segments;
}

function isAbsentPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isIgnorableLinkReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR' || code === 'ELOOP';
}

async function isRealDirectoryNoFollow(dirPath: string): Promise<boolean> {
  const stat = await fs.lstat(dirPath, { bigint: true }).catch((error: unknown) => {
    if (isAbsentPathError(error)) return null;
    throw error;
  });
  return Boolean(stat && !stat.isSymbolicLink() && stat.isDirectory());
}

async function verifyContainedDirChain(realRoot: string, dirSegments: readonly string[]): Promise<boolean> {
  let cursor = realRoot;
  for (const segment of dirSegments) {
    cursor = path.join(cursor, segment);
    if (!(await isRealDirectoryNoFollow(cursor))) return false;
  }
  return true;
}

export interface RepairMovedRepoWorktreeLinksOptions {
  containmentRoot?: string;
  oldContainmentPrefixes?: readonly string[];
}

function normalizeUniquePrefixes(prefixes: readonly string[], excludePosix: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const prefix of prefixes) {
    const normalized = normalizeWorkingDirForStorage(prefix);
    if (!normalized) continue;
    const windows = isWindowsComparable(normalized, excludePosix);
    if (workingDirEquals(normalized, excludePosix, { windows })) continue;
    const key = workingDirComparisonKey(normalized, { windows }) ?? normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalized);
  }
  result.sort((a, b) => b.length - a.length);
  return result;
}

export async function repairMovedRepoWorktreeLinks(
  repoDir: string,
  oldRepoPrefixes: readonly string[],
  assertCurrent: () => void,
  options?: RepairMovedRepoWorktreeLinksOptions,
): Promise<number> {
  assertCurrent();
  const realRepoDir = await fs.realpath(repoDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (!realRepoDir) return 0;

  const repoGitPosix = normalizeWorkingDirForStorage(realRepoDir);
  if (!repoGitPosix) return 0;

  const normalizedOldPrefixes = normalizeUniquePrefixes(oldRepoPrefixes, repoGitPosix);
  if (normalizedOldPrefixes.length === 0) return 0;

  let realContainmentRoot = realRepoDir;
  if (options?.containmentRoot) {
    const resolvedRoot = await fs.realpath(options.containmentRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (resolvedRoot && isRealPathWithinRoot(realRepoDir, resolvedRoot)) {
      realContainmentRoot = resolvedRoot;
    }
  }

  const dotGitPath = path.join(realRepoDir, '.git');
  let resolvedGitDir: string | null = null;
  let oldGitDirPrefixes: string[] = [];
  if (await isRealDirectoryNoFollow(dotGitPath)) {
    resolvedGitDir = dotGitPath;
    oldGitDirPrefixes = normalizedOldPrefixes.map((prefix) => `${prefix}/.git`);
  } else {
    const dotGitFileBuf = await readBoundedFileNoFollow(dotGitPath, MAX_GIT_LINK_BYTES, {
      containWithin: realContainmentRoot,
      rejectHardLinks: true,
      nonBlocking: true,
    }).catch((error: unknown) => {
      if (isIgnorableLinkReadError(error)) return null;
      throw error;
    });
    if (!dotGitFileBuf) return 0;
    const match = /^gitdir:\s*(.+)$/.exec(stripLineEnding(dotGitFileBuf.toString('utf8')));
    if (!match) return 0;
    const rawTarget = match[1]!.trim();
    if (!rawTarget || isAbsoluteGitPath(rawTarget)) return 0;
    const candidateGitDir = path.resolve(realRepoDir, rawTarget);
    const realCandidateGitDir = await fs.realpath(candidateGitDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (
      !realCandidateGitDir ||
      !isRealPathWithinRoot(realCandidateGitDir, realContainmentRoot) ||
      !(await isRealDirectoryNoFollow(realCandidateGitDir))
    ) {
      return 0;
    }
    const relGitDir = path.relative(realContainmentRoot, realCandidateGitDir).split(path.sep).join('/');
    if (!relGitDir || relGitDir.startsWith('..')) return 0;
    const containmentPosix = normalizeWorkingDirForStorage(realContainmentRoot);
    if (!containmentPosix) return 0;
    const oldRootPrefixes = normalizeUniquePrefixes(
      options?.oldContainmentPrefixes ?? oldRepoPrefixes,
      containmentPosix,
    );
    resolvedGitDir = realCandidateGitDir;
    oldGitDirPrefixes = oldRootPrefixes.map((prefix) => `${prefix}/${relGitDir}`);
  }

  const resolvedGitDirPosix = normalizeWorkingDirForStorage(resolvedGitDir);
  if (!resolvedGitDirPosix || oldGitDirPrefixes.length === 0) return 0;

  const worktreesDir = path.join(resolvedGitDir, 'worktrees');
  if (!(await isRealDirectoryNoFollow(worktreesDir))) return 0;

  const entries = await fs.readdir(worktreesDir, { withFileTypes: true }).catch((error: unknown) => {
    if (isAbsentPathError(error)) return null;
    throw error;
  });
  if (!entries) return 0;

  let repairedCount = 0;
  for (const dirent of entries) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
    const id = dirent.name;
    if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
      continue;
    }
    const gitdirFile = path.join(worktreesDir, id, 'gitdir');
    const gitdirBuf = await readBoundedFileNoFollow(gitdirFile, MAX_GIT_LINK_BYTES, {
      containWithin: realContainmentRoot,
      rejectHardLinks: true,
      nonBlocking: true,
    }).catch((error: unknown) => {
      if (isIgnorableLinkReadError(error)) return null;
      throw error;
    });
    if (!gitdirBuf) continue;

    const rawGitdir = stripLineEnding(gitdirBuf.toString('utf8'));
    if (!rawGitdir || !isAbsoluteGitPath(rawGitdir)) continue;

    let relativePath: string | null = null;
    let matchedOldPrefix = false;
    for (const oldPrefix of normalizedOldPrefixes) {
      const extracted = extractRelativeUnderPrefix(rawGitdir, oldPrefix);
      if (extracted !== null) {
        relativePath = extracted;
        matchedOldPrefix = true;
        break;
      }
    }
    if (relativePath === null) {
      relativePath = extractRelativeUnderPrefix(rawGitdir, repoGitPosix);
    }
    if (relativePath === null) continue;

    const segments = parseContainedWorktreeDotGitSegments(relativePath);
    if (!segments) continue;
    if (!(await verifyContainedDirChain(realRepoDir, segments.slice(0, -1)))) continue;

    const candidateDotGit = path.join(realRepoDir, ...segments);
    const dotGitBuf = await readBoundedFileNoFollow(candidateDotGit, MAX_GIT_LINK_BYTES, {
      containWithin: realRepoDir,
      rejectHardLinks: true,
      nonBlocking: true,
    }).catch((error: unknown) => {
      if (isIgnorableLinkReadError(error)) return null;
      throw error;
    });
    if (!dotGitBuf) continue;

    const dotGitLine = stripLineEnding(dotGitBuf.toString('utf8'));
    const gitdirMatch = /^gitdir:\s*(.+)$/.exec(dotGitLine);
    if (!gitdirMatch) continue;

    const currentBacklink = gitdirMatch[1]!.trim();
    if (!isAbsoluteGitPath(currentBacklink)) continue;
    const normalizedBacklink = normalizeWorkingDirForStorage(currentBacklink);
    if (!normalizedBacklink) continue;

    const expectedGitdirTarget = `${repoGitPosix}/${segments.join('/')}`;
    const expectedBacklink = `${resolvedGitDirPosix}/worktrees/${id}`;
    const backlinkWindows = isWindowsComparable(normalizedBacklink, expectedBacklink);
    const matchesOldBacklink = oldGitDirPrefixes.some((prefix) =>
      workingDirEquals(normalizedBacklink, `${prefix}/worktrees/${id}`, {
        windows: isWindowsComparable(normalizedBacklink, prefix),
      }),
    );
    const matchesExpectedBacklink = workingDirEquals(normalizedBacklink, expectedBacklink, {
      windows: backlinkWindows,
    });
    if (!matchesOldBacklink && !matchesExpectedBacklink) continue;

    const targetWindows = isWindowsComparable(rawGitdir, expectedGitdirTarget);
    const needsGitdirUpdate =
      matchedOldPrefix && !workingDirEquals(rawGitdir, expectedGitdirTarget, { windows: targetWindows });
    const needsBacklinkUpdate = matchesOldBacklink && !matchesExpectedBacklink;

    if (needsGitdirUpdate) {
      assertCurrent();
      replaceFileWithoutBakSync(gitdirFile, `${expectedGitdirTarget}\n`);
    }
    if (needsBacklinkUpdate) {
      assertCurrent();
      replaceFileWithoutBakSync(candidateDotGit, `gitdir: ${expectedBacklink}\n`);
    }
    if (needsGitdirUpdate || needsBacklinkUpdate) {
      repairedCount += 1;
    }
  }
  return repairedCount;
}
