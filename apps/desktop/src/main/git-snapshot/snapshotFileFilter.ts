import { promises as nativeFs } from 'node:fs';
import { operationFileSystem } from '../utils/operationFileSystem';
import { operationCheckpoint, operationYield } from '../utils/operationBudget';
import path from 'node:path';
import { engineObservationEnabled, observationFingerprint, observationHasher, observeEngineEvent, observeEngineSpan,
  observedMeasurement } from '@cindy/maker-core/observability';

import { detectSensitivePath } from '../security/sensitivePath';
import { GitExecError } from '../worktree/gitExec';
import { isolatedGitExec } from './isolatedGitExec';

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const fs = operationFileSystem(nativeFs);
const DEFAULT_MAX_CONTENT_SCAN_BYTES = DEFAULT_MAX_FILE_BYTES;

/** Reason a dirty file is excluded from an automatic snapshot commit. */
export type SnapshotSkippedFileReason =
  | 'large-file'
  | 'ignored-os-metadata'
  | 'sensitive-path'
  | 'sensitive-content'
  | 'sensitive-diff'
  | 'nested-git-repo'
  | 'scan-failed'
  | 'conflict';

/** A file intentionally left out of a snapshot commit. */
export interface SnapshotSkippedFile {
  path: string;
  oldPath?: string;
  reason: SnapshotSkippedFileReason;
  sizeBytes?: number;
  detector?: string;
  /** Literal Git pathspecs. Do not pass raw paths to staging commands. */
  pathsForPathspec?: string[];
}

/** A file group that can be safely staged and committed. */
export interface SnapshotIncludedFile {
  path: string;
  oldPath?: string;
  /** Literal Git pathspecs. Do not pass raw paths to staging commands. */
  pathsForPathspec: string[];
}

/** Tunable limits for snapshot safety filtering. */
export interface SnapshotFileFilterOptions {
  maxFileBytes: number;
  maxContentScanBytes: number;
  /** Whole-capture limits. Exceeding one aborts the plan, never truncates it. */
  maxFiles?: number;
  maxTotalBytes?: number;
  /** Monotonic deadline shared with Git status and staging. */
  deadlineAtMs?: number;
}

export class SnapshotCaptureBudgetExceededError extends Error {
  constructor(readonly reason: 'file-count' | 'total-bytes' | 'deadline') {
    super(`Automatic snapshot capture budget exceeded: ${reason}`);
    this.name = 'SnapshotCaptureBudgetExceededError';
  }
}

export function checkSnapshotCaptureDeadline(deadlineAtMs?: number): void {
  if (deadlineAtMs !== undefined && performance.now() >= deadlineAtMs) {
    throw new SnapshotCaptureBudgetExceededError('deadline');
  }
}

interface FilePlanScan {
  gitMarkers: Map<string, boolean>;
  totalBytes: number;
  version?: ReturnType<typeof observationHasher>;
}

/** A parsed `git status --porcelain=v1 -z` entry. */
export interface SnapshotStatusEntry {
  code: string;
  path: string;
  oldPath?: string;
}

/** The full safe/unsafe plan for the current dirty worktree. */
export interface SnapshotFilePlan {
  includedFiles: SnapshotIncludedFile[];
  skippedFiles: SnapshotSkippedFile[];
  /**
   * `git status` output overflowed the exec buffer: the dirty-file view is
   * unknown, not empty. Legacy branch-commit snapshots keep their historical
   * "degrade to no-op" behavior, but shadow savepoint consumers must fail
   * closed — an empty plan here would record a baseline that silently misses
   * every dirty file and let readers treat unprotected paths as safe.
   */
  statusTruncated?: true;
}

function withDefaults(opts?: Partial<SnapshotFileFilterOptions>): SnapshotFileFilterOptions {
  return {
    ...opts,
    maxFileBytes: opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
    maxContentScanBytes: opts?.maxContentScanBytes ?? DEFAULT_MAX_CONTENT_SCAN_BYTES,
  };
}

const IGNORED_OS_METADATA_BASENAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function normalizeGitPath(gitPath: string): string | null {
  const normalized = gitPath;
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
    return null;
  }

  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function toLiteralPathspec(gitPath: string): string {
  return `:(literal)${gitPath}`;
}

/** Resolves a Git path only when it stays inside the repository root. */
export function resolveSnapshotGitPath(repoPath: string, gitPath: string): string | null {
  const normalized = normalizeGitPath(gitPath);
  if (!normalized) return null;

  const repoRoot = path.resolve(repoPath);
  const abs = path.resolve(repoRoot, ...normalized.split('/'));
  const rel = path.relative(repoRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

/** Returns a detector name when a path is too sensitive for automatic snapshots. */
export function detectSensitiveSnapshotPath(gitPath: string): string | null {
  return detectSensitivePath(gitPath, { allowEnvTemplates: true });
}

function hasConflictStatus(code: string): boolean {
  return code.includes('U') || code === 'AA' || code === 'DD';
}

function rawPathsFor(entry: SnapshotStatusEntry): string[] {
  return entry.oldPath ? [entry.oldPath, entry.path] : [entry.path];
}

function basenameForGitPath(gitPath: string): string {
  const parts = gitPath.split(/[\\/]/);
  return parts[parts.length - 1] ?? gitPath;
}

function isIgnoredOsMetadataPath(gitPath: string): boolean {
  return IGNORED_OS_METADATA_BASENAMES.has(basenameForGitPath(gitPath));
}

function pathspecPathsFor(entry: SnapshotStatusEntry): string[] {
  return [toLiteralPathspec(entry.path)];
}

/** Parses `git status --porcelain=v1 -z` output into status entries. */
export function parseStatusPorcelainZ(output: string): SnapshotStatusEntry[] {
  const parts = output.split('\0').filter((part) => part.length > 0);
  const entries: SnapshotStatusEntry[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (i % 256 === 0) operationCheckpoint();
    const part = parts[i];
    if (part.length < 4) continue;

    const code = part.slice(0, 2);
    const filePath = part.slice(3);
    if (!filePath) continue;

    if (code[0] === 'R' || code[0] === 'C') {
      const oldPath = parts[i + 1];
      if (oldPath) {
        entries.push({ code, path: filePath, oldPath });
        i += 1;
        continue;
      }
    }

    entries.push({ code, path: filePath });
  }
  return entries;
}

async function readStatusEntries(
  repoPath: string,
  deadlineAtMs?: number,
): Promise<{ entries: SnapshotStatusEntry[]; truncated: boolean }> {
  try {
    const { stdout } = await isolatedGitExec(
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      repoPath,
      { deadlineAtMs },
    );
    return { entries: parseStatusPorcelainZ(stdout), truncated: false };
  } catch (err) {
    if (isGitStatusOutputTooLargeError(err)) return { entries: [], truncated: true };
    throw err;
  }
}

function isGitStatusOutputTooLargeError(err: unknown): boolean {
  if (!(err instanceof GitExecError)) return false;
  return err.cause?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(err.message);
}

async function hasGitMarker(dir: string, cache: Map<string, boolean>): Promise<boolean> {
  const cached = cache.get(dir);
  if (cached !== undefined) return cached;
  const exists = await fs.lstat(path.join(dir, '.git')).then(
    () => true,
    () => false,
  );
  cache.set(dir, exists);
  return exists;
}

async function isInsideNestedGitRepo(
  repoPath: string, gitPath: string, scan: FilePlanScan, opts: SnapshotFileFilterOptions,
): Promise<boolean> {
  const abs = resolveSnapshotGitPath(repoPath, gitPath);
  if (!abs) return false;

  let stat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
  try {
    stat = await fs.lstat(abs);
  } catch {
    stat = null;
  }

  const repoRoot = path.resolve(repoPath);
  let cur = stat?.isDirectory() ? abs : path.dirname(abs);
  while (path.resolve(cur) !== repoRoot) {
    checkSnapshotCaptureDeadline(opts.deadlineAtMs);
    const rel = path.relative(repoRoot, cur);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
    if (await hasGitMarker(cur, scan.gitMarkers)) return true;

    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return false;
}

async function scanWorktreeFileSize(
  repoPath: string,
  gitPath: string,
  opts: SnapshotFileFilterOptions,
  scan: FilePlanScan,
): Promise<SnapshotSkippedFile | null> {
  const abs = resolveSnapshotGitPath(repoPath, gitPath);
  if (!abs) {
    return { path: gitPath, reason: 'scan-failed', detector: 'path-traversal' };
  }

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    return { path: gitPath, reason: 'scan-failed' };
  }

  if (!stat.isFile()) return null;
  scan.version?.update(JSON.stringify([gitPath, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]));
  if (stat.size > opts.maxFileBytes) {
    return { path: gitPath, reason: 'large-file', sizeBytes: stat.size };
  }
  scan.totalBytes += stat.size;
  if (scan.totalBytes > (opts.maxTotalBytes ?? Infinity)) {
    throw new SnapshotCaptureBudgetExceededError('total-bytes');
  }
  return null;
}

async function classifyEntry(
  repoPath: string,
  entry: SnapshotStatusEntry,
  opts: SnapshotFileFilterOptions,
  scan: FilePlanScan,
): Promise<SnapshotSkippedFile | null> {
  if (hasConflictStatus(entry.code)) return { path: entry.path, reason: 'conflict' };

  for (const gitPath of rawPathsFor(entry)) {
    if (!resolveSnapshotGitPath(repoPath, gitPath)) {
      return { path: entry.path, reason: 'scan-failed', detector: 'path-traversal' };
    }

    if (isIgnoredOsMetadataPath(gitPath)) {
      return {
        path: entry.path,
        reason: 'ignored-os-metadata',
        detector: basenameForGitPath(gitPath),
      };
    }

    const detector = detectSensitiveSnapshotPath(gitPath);
    if (detector) return { path: entry.path, reason: 'sensitive-path', detector };
  }

  for (const gitPath of rawPathsFor(entry)) {
    if (await isInsideNestedGitRepo(repoPath, gitPath, scan, opts)) {
      return { path: entry.path, reason: 'nested-git-repo' };
    }
  }

  return scanWorktreeFileSize(repoPath, entry.path, opts, scan);
}

/** Builds a safe/unsafe file plan from already parsed status entries. */
export async function buildSnapshotFilePlanFromEntries(
  repoPath: string,
  entries: readonly SnapshotStatusEntry[],
  opts?: Partial<SnapshotFileFilterOptions>,
): Promise<SnapshotFilePlan> {
  const options = withDefaults(opts);
  checkSnapshotCaptureDeadline(options.deadlineAtMs);
  if (entries.length > (options.maxFiles ?? Infinity)) {
    throw new SnapshotCaptureBudgetExceededError('file-count');
  }
  // Only this scan owns the cache: a newly created nested repository must be
  // detected on the next snapshot, including after a failed capture.
  const scan: FilePlanScan = { gitMarkers: new Map(), totalBytes: 0,
    ...(engineObservationEnabled('snapshot.scan.result') ? { version: observationHasher() } : {}) };
  const includedFiles: SnapshotIncludedFile[] = [];
  const skippedFiles: SnapshotSkippedFile[] = [];

  let scanIndex = 0;
  for (const entry of entries) {
    await operationYield(scanIndex++);
    checkSnapshotCaptureDeadline(options.deadlineAtMs);
    const pathsForPathspec = pathspecPathsFor(entry);
    const oldPath = entry.oldPath && entry.code[0] === 'R' ? { oldPath: entry.oldPath } : {};
    const skip = await classifyEntry(repoPath, entry, options, scan);
    if (skip) {
      skippedFiles.push({ ...skip, ...oldPath, pathsForPathspec });
      continue;
    }

    includedFiles.push({ path: entry.path, ...oldPath, pathsForPathspec });
  }

  checkSnapshotCaptureDeadline(options.deadlineAtMs);
  if (engineObservationEnabled('snapshot.scan.result')) observeEngineEvent('snapshot.scan.result', 'D12', 'snapshot.file-filter',
    { statusFingerprint: observationFingerprint(JSON.stringify(entries)), inputVersion: scan.version?.digest('hex') ?? null,
      inputVersionKind: 'eligible-file-lstat-metadata-not-content', source: 'existing-status-and-lstat',
      contentRead: false },
    [observedMeasurement('statusEntries', entries.length, 'count'),
      observedMeasurement('untrackedFiles', entries.filter(entry => entry.code === '??').length, 'count'),
      observedMeasurement('includedFiles', includedFiles.length, 'count'),
      observedMeasurement('skippedFiles', skippedFiles.length, 'count'),
      observedMeasurement('eligibleFileBytes', scan.totalBytes, 'bytes')]);
  return { includedFiles, skippedFiles };
}

/** Builds a conservative safe/unsafe file plan for the current worktree. */
export async function buildSnapshotFilePlan(
  repoPath: string,
  opts?: Partial<SnapshotFileFilterOptions>,
): Promise<SnapshotFilePlan> {
  return observeEngineSpan('snapshot.scan', 'D12', 'snapshot.file-filter', async () => {
  checkSnapshotCaptureDeadline(opts?.deadlineAtMs);
  const { entries, truncated } = await readStatusEntries(repoPath, opts?.deadlineAtMs);
  const plan = await buildSnapshotFilePlanFromEntries(repoPath, entries, opts);
  return truncated ? { ...plan, statusTruncated: true } : plan;
  });
}
