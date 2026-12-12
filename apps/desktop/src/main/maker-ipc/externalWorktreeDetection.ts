import { constants as fsConstants } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';
import { isUnavailableFilesystemError } from './workingDirectoryRecovery.js';

export type ExternalWorktreeProbeResult = 'worktree-missing' | 'ordinary' | 'unavailable';

export type LinkedGitWorktreeObservation =
  | { status: 'linked'; root: string; isRoot: boolean }
  | { status: 'ordinary' }
  | { status: 'unavailable' };

export type ExternalWorktreeMarkerReadResult =
  | { status: 'missing' }
  | { status: 'unavailable' }
  | { status: 'ok'; worktreeRoot: string; observedWorkingDir: string; observedIsWorktreeRoot: boolean };

export const EXTERNAL_WORKTREE_PROBE_TIMEOUT_MS = 1_500;
export const MAX_GIT_WORKTREE_ENTRIES = 128;
export const MAX_GITDIR_FILE_BYTES = 512;

const LINKED_WORKTREE_GITDIR_RE = /^gitdir:\s*(.+?)\s*$/m;
const LINKED_WORKTREE_SEGMENT_RE = /(?:^|[\\/])worktrees[\\/][^\\/]+$/i;
const GIT_SUBMODULE_SEGMENT_RE = /(?:^|[\\/])modules[\\/]/i;

export interface ExternalWorktreeSessionMeta {
  worktreePath?: string | null;
  projectDir?: string | null;
}

export interface ExternalWorktreeProbeDeps {
  readSessionMeta?: (sessionId: string) => Promise<ExternalWorktreeSessionMeta | null | undefined>;
  readWorktreeMarker?: (sessionId: string) => Promise<ExternalWorktreeMarkerReadResult>;
  runBounded?: typeof runBoundedWorkdirOperation;
  timeoutMs?: number;
  maxEntries?: number;
  maxBytes?: number;
}

function normalizeComparablePath(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictDescendantComparable(candidateComparable: string, ancestorComparable: string): boolean {
  const rel = path.relative(ancestorComparable, candidateComparable);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function resolveCanonicalComparablePath(
  rawPath: string,
  deadline: number,
): Promise<{ status: 'ok'; canonicalPath: string; comparablePath: string } | { status: 'unavailable' }> {
  let probe = path.resolve(rawPath);
  const missingSegments: string[] = [];
  for (;;) {
    if (Date.now() >= deadline) return { status: 'unavailable' };
    try {
      const real = await fsp.realpath(probe);
      missingSegments.reverse();
      const canonicalPath = missingSegments.length > 0
        ? path.join(real, ...missingSegments)
        : real;
      const comparablePath = process.platform === 'win32'
        ? canonicalPath.toLowerCase()
        : canonicalPath;
      return { status: 'ok', canonicalPath, comparablePath };
    } catch (error) {
      if (!isMissingFsError(error)) return { status: 'unavailable' };
      if (Date.now() >= deadline) return { status: 'unavailable' };
      try {
        await fsp.lstat(probe);
        return { status: 'unavailable' };
      } catch (lstatError) {
        if (!isMissingFsError(lstatError)) return { status: 'unavailable' };
      }
      const parent = path.dirname(probe);
      if (parent === probe) return { status: 'unavailable' };
      missingSegments.push(path.basename(probe));
      probe = parent;
    }
  }
}

async function readPrefixUtf8(
  filePath: string,
  maxBytes: number,
  deadline: number,
): Promise<{ status: 'ok'; text: string } | { status: 'missing' } | { status: 'truncated' } | { status: 'unavailable' }> {
  if (Date.now() >= deadline) return { status: 'unavailable' };
  let handle: fsp.FileHandle | undefined;
  try {
    if (!(await fsp.lstat(filePath)).isFile()) return { status: 'unavailable' };
    if (Date.now() >= deadline) return { status: 'unavailable' };
    const flags = process.platform === 'win32'
      ? fsConstants.O_RDONLY
      : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW;
    handle = await fsp.open(filePath, flags);
    if (Date.now() >= deadline) return { status: 'unavailable' };
    if (!(await handle.stat()).isFile()) return { status: 'unavailable' };
    if (Date.now() >= deadline) return { status: 'unavailable' };
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes + 1, 0);
    if (bytesRead > maxBytes) return { status: 'truncated' };
    return { status: 'ok', text: buffer.subarray(0, bytesRead).toString('utf8') };
  } catch (error) {
    if (isMissingFsError(error)) return { status: 'missing' };
    return { status: 'unavailable' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function resolveLinkedGitWorktreeRoot(
  workingDir: string,
  deps: Pick<ExternalWorktreeProbeDeps, 'runBounded' | 'timeoutMs' | 'maxBytes'> = {},
): Promise<LinkedGitWorktreeObservation> {
  const timeoutMs = deps.timeoutMs ?? EXTERNAL_WORKTREE_PROBE_TIMEOUT_MS;
  const maxBytes = deps.maxBytes ?? MAX_GITDIR_FILE_BYTES;
  const runBounded = deps.runBounded ?? runBoundedWorkdirOperation;
  const deadline = Date.now() + timeoutMs;
  try {
    return await runBounded(workingDir, Symbol('linked-git-worktree-observe'), timeoutMs, async () => {
      if (Date.now() >= deadline) return { status: 'unavailable' };
      let dir: string;
      try {
        dir = await fsp.realpath(path.resolve(workingDir));
      } catch {
        return { status: 'unavailable' };
      }
      if (Date.now() >= deadline) return { status: 'unavailable' };
      try {
        if (!(await fsp.stat(dir)).isDirectory()) return { status: 'unavailable' };
      } catch {
        return { status: 'unavailable' };
      }
      let ancestorDepth = 0;
      let incomplete = false;
      while (true) {
        if (Date.now() >= deadline) return { status: 'unavailable' };
        const dotGit = path.join(dir, '.git');
        let entry: { isDirectory(): boolean; isFile(): boolean } | null = null;
        try {
          entry = await fsp.lstat(dotGit);
        } catch (error) {
          if (!isMissingFsError(error)) incomplete = true;
        }
        if (entry) {
          if (!entry.isDirectory()) {
            if (!entry.isFile()) {
              incomplete = true;
            } else {
              const content = await readPrefixUtf8(dotGit, maxBytes, deadline);
              if (content.status !== 'ok') {
                incomplete = true;
              } else {
                const match = LINKED_WORKTREE_GITDIR_RE.exec(content.text);
                if (match?.[1]) {
                  const gitDirPath = match[1].trim().replace(/[\\/]+$/, '');
                  if (!GIT_SUBMODULE_SEGMENT_RE.test(gitDirPath) && LINKED_WORKTREE_SEGMENT_RE.test(gitDirPath)) {
                    if (Date.now() >= deadline) return { status: 'unavailable' };
                    try {
                      const root = await fsp.realpath(dir);
                      return { status: 'linked', root, isRoot: ancestorDepth === 0 };
                    } catch {
                      return { status: 'unavailable' };
                    }
                  }
                }
              }
            }
          }
        }
        const parent = path.dirname(dir);
        if (parent === dir) return incomplete ? { status: 'unavailable' } : { status: 'ordinary' };
        dir = parent;
        ancestorDepth += 1;
      }
    });
  } catch {
    return { status: 'unavailable' };
  }
}

export async function probeLinkedGitWorktree(
  workingDir: string,
  deps: Pick<ExternalWorktreeProbeDeps, 'runBounded' | 'timeoutMs' | 'maxBytes'> = {},
): Promise<boolean> {
  return (await resolveLinkedGitWorktreeRoot(workingDir, deps)).status === 'linked';
}

async function resolveCommonGitDir(
  repoDir: string,
  maxBytes: number,
  deadline: number,
): Promise<{ status: 'ok'; commonGitDir: string } | { status: 'missing' } | { status: 'unavailable' }> {
  if (Date.now() >= deadline) return { status: 'unavailable' };
  const dotGit = path.join(repoDir, '.git');
  let entry: { isDirectory(): boolean; isFile(): boolean };
  try {
    entry = await fsp.lstat(dotGit);
  } catch (error) {
    return isMissingFsError(error) ? { status: 'missing' } : { status: 'unavailable' };
  }
  if (entry.isDirectory()) return { status: 'ok', commonGitDir: dotGit };
  if (!entry.isFile()) return { status: 'missing' };
  const pointer = await readPrefixUtf8(dotGit, maxBytes, deadline);
  if (pointer.status === 'missing') return { status: 'missing' };
  if (pointer.status !== 'ok') return { status: 'unavailable' };
  const match = LINKED_WORKTREE_GITDIR_RE.exec(pointer.text);
  if (!match?.[1]) return { status: 'missing' };
  const gitDir = path.resolve(repoDir, match[1].trim());
  const commonFile = await readPrefixUtf8(path.join(gitDir, 'commondir'), maxBytes, deadline);
  if (commonFile.status === 'missing') return { status: 'ok', commonGitDir: gitDir };
  if (commonFile.status !== 'ok') return { status: 'unavailable' };
  const commonRel = commonFile.text.trim();
  return { status: 'ok', commonGitDir: commonRel ? path.resolve(gitDir, commonRel) : gitDir };
}

async function checkWorktreeRootMissing(
  rootPath: string,
  deadline: number,
): Promise<ExternalWorktreeProbeResult> {
  if (Date.now() >= deadline) return 'unavailable';
  try {
    const entry = await fsp.stat(rootPath);
    return entry.isDirectory() ? 'ordinary' : 'unavailable';
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'worktree-missing';
    return 'unavailable';
  }
}

async function awaitWithTimeout<T>(
  work: () => Promise<T>,
  timeoutMs: number,
): Promise<{ status: 'ok'; value: T } | { status: 'unavailable' }> {
  if (timeoutMs <= 0) return { status: 'unavailable' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const guarded = Promise.resolve()
      .then(work)
      .then(
        (value) => ({ status: 'ok' as const, value }),
        () => ({ status: 'unavailable' as const }),
      );
    const timeout = new Promise<{ status: 'unavailable' }>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'unavailable' }), timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    return await Promise.race([guarded, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function probeMissingExternalWorktree(
  sessionId: string,
  workingDir: string,
  deps: ExternalWorktreeProbeDeps = {},
): Promise<ExternalWorktreeProbeResult> {
  const timeoutMs = deps.timeoutMs ?? EXTERNAL_WORKTREE_PROBE_TIMEOUT_MS;
  const maxEntries = deps.maxEntries ?? MAX_GIT_WORKTREE_ENTRIES;
  const maxBytes = deps.maxBytes ?? MAX_GITDIR_FILE_BYTES;
  const runBounded = deps.runBounded ?? runBoundedWorkdirOperation;
  const resolvedTarget = path.resolve(workingDir);
  const deadline = Date.now() + timeoutMs;

  let meta: ExternalWorktreeSessionMeta | null | undefined;
  if (deps.readSessionMeta) {
    const metaResult = await awaitWithTimeout(
      () => deps.readSessionMeta!(sessionId),
      deadline - Date.now(),
    );
    if (metaResult.status !== 'ok') return 'unavailable';
    meta = metaResult.value;
  }
  let marker: ExternalWorktreeMarkerReadResult = { status: 'missing' };
  if (deps.readWorktreeMarker) {
    const markerResult = await awaitWithTimeout(
      () => deps.readWorktreeMarker!(sessionId),
      deadline - Date.now(),
    );
    marker = markerResult.status === 'ok' ? markerResult.value : { status: 'unavailable' };
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return 'unavailable';

  try {
    return await runBounded(resolvedTarget, Symbol('external-git-worktree-probe'), remainingMs, async () => {
      if (Date.now() >= deadline) return 'unavailable';
      const canonicalTarget = await resolveCanonicalComparablePath(resolvedTarget, deadline);
      if (canonicalTarget.status !== 'ok') return 'unavailable';
      const projectDir = meta?.projectDir;

      if (meta?.worktreePath?.trim()) {
        const wtRoot = path.resolve(meta.worktreePath);
        const canonicalWt = await resolveCanonicalComparablePath(wtRoot, deadline);
        if (canonicalWt.status !== 'ok') return 'unavailable';
        if (canonicalTarget.comparablePath === canonicalWt.comparablePath) return 'worktree-missing';
        if (isStrictDescendantComparable(canonicalTarget.comparablePath, canonicalWt.comparablePath)) {
          const result = await checkWorktreeRootMissing(canonicalWt.canonicalPath, deadline);
          if (result !== 'ordinary') return result;
        }
      }

      if (marker.status === 'unavailable') return 'unavailable';
      if (marker.status === 'ok') {
        const canonicalMarkerRoot = await resolveCanonicalComparablePath(marker.worktreeRoot, deadline);
        if (canonicalMarkerRoot.status !== 'ok') return 'unavailable';
        if (canonicalTarget.comparablePath === canonicalMarkerRoot.comparablePath) return 'worktree-missing';
        const matchesObserved =
          normalizeComparablePath(resolvedTarget) === normalizeComparablePath(marker.observedWorkingDir);
        if (matchesObserved && marker.observedIsWorktreeRoot) return 'worktree-missing';
        const isWithinMarkerRoot =
          isStrictDescendantComparable(canonicalTarget.comparablePath, canonicalMarkerRoot.comparablePath);
        if (matchesObserved && !isWithinMarkerRoot) return 'worktree-missing';
        if (
          isWithinMarkerRoot ||
          matchesObserved
        ) {
          const result = await checkWorktreeRootMissing(canonicalMarkerRoot.canonicalPath, deadline);
          if (result !== 'ordinary') return result;
        }
      }

      const parent1 = path.dirname(resolvedTarget);
      const parent2 = path.dirname(parent1);
      const canonicalParent1 = path.dirname(canonicalTarget.canonicalPath);
      const canonicalParent2 = path.dirname(canonicalParent1);
      const candidateRepos: string[] = [];
      const seenRepos = new Set<string>();
      for (const raw of [projectDir, parent1, parent2, canonicalParent1, canonicalParent2]) {
        if (!raw?.trim()) continue;
        const resolved = path.resolve(raw);
        if (path.dirname(resolved) === resolved) continue;
        const key = normalizeComparablePath(resolved);
        if (seenRepos.has(key)) continue;
        seenRepos.add(key);
        candidateRepos.push(resolved);
      }

      let sawIncomplete = false;
      const seenCommonGitDirs = new Set<string>();
      for (const repoDir of candidateRepos) {
        if (Date.now() >= deadline) return 'unavailable';
        const resolvedGit = await resolveCommonGitDir(repoDir, maxBytes, deadline);
        if (resolvedGit.status === 'unavailable') {
          sawIncomplete = true;
          continue;
        }
        if (resolvedGit.status !== 'ok') continue;
        const canonicalCommon = await resolveCanonicalComparablePath(resolvedGit.commonGitDir, deadline);
        if (canonicalCommon.status !== 'ok') {
          sawIncomplete = true;
          continue;
        }
        if (seenCommonGitDirs.has(canonicalCommon.comparablePath)) continue;
        seenCommonGitDirs.add(canonicalCommon.comparablePath);

        const worktreesDir = path.join(canonicalCommon.canonicalPath, 'worktrees');
        let entries: string[];
        try {
          entries = await fsp.readdir(worktreesDir);
        } catch (error) {
          if (isMissingFsError(error)) continue;
          sawIncomplete = true;
          continue;
        }
        if (entries.length > maxEntries) sawIncomplete = true;
        const limit = Math.min(entries.length, maxEntries);
        for (let i = 0; i < limit; i += 1) {
          if (Date.now() >= deadline) return 'unavailable';
          const entryDir = path.join(worktreesDir, entries[i]!);
          const gitdirContent = await readPrefixUtf8(path.join(entryDir, 'gitdir'), maxBytes, deadline);
          if (gitdirContent.status === 'missing') continue;
          if (gitdirContent.status !== 'ok') {
            sawIncomplete = true;
            continue;
          }
          const rawGitFile = gitdirContent.text.trim();
          if (!rawGitFile) continue;
          const resolvedGitFile = path.resolve(entryDir, rawGitFile);
          const registeredRoot = path.basename(resolvedGitFile).toLowerCase() === '.git'
            ? path.dirname(resolvedGitFile)
            : resolvedGitFile;
          const canonicalRegistered = await resolveCanonicalComparablePath(registeredRoot, deadline);
          if (canonicalRegistered.status !== 'ok') {
            sawIncomplete = true;
            continue;
          }
          if (canonicalTarget.comparablePath === canonicalRegistered.comparablePath) return 'worktree-missing';
          if (isStrictDescendantComparable(canonicalTarget.comparablePath, canonicalRegistered.comparablePath)) {
            const result = await checkWorktreeRootMissing(canonicalRegistered.canonicalPath, deadline);
            if (result !== 'ordinary') return result;
          }
        }
      }

      return sawIncomplete ? 'unavailable' : 'ordinary';
    });
  } catch (error) {
    if (isUnavailableFilesystemError(error)) return 'unavailable';
    return 'unavailable';
  }
}
