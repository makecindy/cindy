import { constants, promises as fs, type BigIntStats } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

export const TIDY_CHANGE_HISTORY_LIMIT = 5;
export const TIDY_CHANGE_MAX_FILE_BYTES = 128 * 1024;
export const TIDY_CHANGE_MAX_RUN_BYTES = 1024 * 1024;
export const TIDY_CHANGE_MAX_FILES_PER_BOT = 200;
export const TIDY_CHANGES_DIR_NAME = 'global-memory-tidy-changes';

const WALK_ENTRY_BUDGET = 2000;
const BINARY_PROBE_BYTES = 8192;
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__', 'venv', '.venv']);
const IGNORED_FILES = new Set(['.DS_Store']);
const ALLOWED_ROOTS = [
  { prefix: '.cindy/memory', segments: ['.cindy', 'memory'] as const },
  { prefix: '.agents/skills', segments: ['.agents', 'skills'] as const },
] as const;
const RUN_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const BRIEF_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BRIEF_LOCK_BACKOFF_MS = [10, 20, 40, 80, 160];
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
const IS_WIN32 = process.platform === 'win32';
const POSIX_MODE_MASK = 0o777n;
const APPLY_STATUS_ORDER: Record<TidyFileChangeStatus, number> = {
  deleted: 0,
  modified: 1,
  added: 2,
};

export type TidyChangeStatus = 'recorded' | 'unavailable';
export type TidyFileChangeStatus = 'added' | 'modified' | 'deleted';

export type TidyUndoSkipReason =
  | 'modified-after-tidy'
  | 'missing-after-tidy'
  | 'exists-after-delete'
  | 'symlink'
  | 'invalid-path'
  | 'too-large'
  | 'unrecorded'
  | 'concurrent-activity'
  | 'bot-missing'
  | 'workspace-missing'
  | 'write-failed'
  | 'rollback-preserved';

export type TidyUndoBlockedReason =
  | 'bot-missing'
  | 'workspace-missing'
  | 'concurrent-activity'
  | 'too-large'
  | 'unrecorded'
  | 'tidy-running'
  | 'undo-running';

export interface TidyFileChangeRecord {
  relativePath: string;
  status: TidyFileChangeStatus;
  beforeContent?: string;
  afterContent?: string;
  beforeMode?: number;
  tooLarge?: boolean;
  unrecorded?: boolean;
  undoable: boolean;
}

export interface TidyFileChangeView {
  relativePath: string;
  status: TidyFileChangeStatus;
  beforeContent?: string;
  afterContent?: string;
  tooLarge?: boolean;
  unrecorded?: boolean;
  undoable: boolean;
}

export interface TidyBotChangeRecord {
  botId: string;
  displayName: string;
  workspace: string;
  concurrentActivity: boolean;
  snapshotTruncated?: boolean;
  files: TidyFileChangeRecord[];
}

export interface TidyBotChangeView {
  botId: string;
  displayName: string;
  concurrentActivity: boolean;
  files: TidyFileChangeView[];
}

export interface TidyUndoSkippedFile {
  botId: string;
  displayName: string;
  relativePath: string;
  reason: TidyUndoSkipReason;
}

export interface TidyRunUndoRecord {
  undoneAt: number;
  restoredCount: number;
  skippedCount: number;
  skippedFiles: TidyUndoSkippedFile[];
}

export interface TidyRunChangeDetail {
  version: 1;
  runId: string;
  startedAt: number;
  finishedAt: number;
  bots: TidyBotChangeRecord[];
  undo?: TidyRunUndoRecord;
}

export interface TidyRunChangeDetailView {
  runId: string;
  startedAt: number;
  finishedAt: number;
  bots: TidyBotChangeView[];
  undo?: TidyRunUndoRecord;
}

export interface TidyRunUndoResult {
  runId: string;
  status: 'undone' | 'already-undone' | 'none-restored' | 'not-found' | 'not-undoable' | 'busy';
  undoneAt: number | null;
  restoredCount: number;
  skippedCount: number;
  skippedFiles: TidyUndoSkippedFile[];
  blockedReason?: TidyUndoBlockedReason;
}

export interface TidySnapshotCandidate {
  botId: string;
  displayName: string;
  workspace: string;
}

type FileSnapshotEntry =
  | { kind: 'text'; content: string; mode?: number }
  | { kind: 'too-large'; size: bigint; mtimeNs: bigint; mode?: number }
  | { kind: 'unrecorded'; entryType: 'binary' | 'symlink' | 'hidden' | 'other'; size: bigint; mtimeNs: bigint };

export interface BotTidySnapshot {
  files: Map<string, FileSnapshotEntry>;
  truncated: boolean;
  incomplete: boolean;
}

export type TeammateSnapshotMap = Map<string, BotTidySnapshot>;

export type TidySnapshotFailureStage =
  | 'workspace-stat'
  | 'workspace-invalid'
  | 'workspace-realpath'
  | 'root-resolve'
  | 'root-unsafe'
  | 'root-realpath'
  | 'dir-read'
  | 'entry-stat'
  | 'entry-read'
  | 'unknown';

export type CaptureSnapshotResult =
  | { ok: true; bots: TeammateSnapshotMap }
  | { ok: false; stage: TidySnapshotFailureStage; code: string };

export type TidyDetailReadFailureStage = 'open' | 'stat' | 'read' | 'parse' | 'validate';

export interface TidyDetailReadFailure {
  stage: TidyDetailReadFailureStage;
  code: string;
}

export type TidyUndoWriteFailureStage =
  | 'preflight-read'
  | 'apply-recreate'
  | 'apply-revert'
  | 'apply-remove'
  | 'rollback-recreate'
  | 'rollback-revert'
  | 'rollback-remove'
  | 'rollback-backup'
  | 'rollback-restore';

export interface TidyUndoWriteFailure {
  stage: TidyUndoWriteFailureStage;
  code: string;
}

const CONTROLLED_ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,31}$/;

export function controlledSnapshotErrorCode(error: unknown): string {
  const raw = (error as { code?: unknown } | null)?.code;
  return typeof raw === 'string' && CONTROLLED_ERROR_CODE_RE.test(raw) ? raw : 'UNKNOWN';
}

export interface TidyRunSummaryLike {
  id?: string;
  changeStatus?: TidyChangeStatus;
  changedFileCount?: number;
  undoableFileCount?: number;
  undoneAt?: number;
}

const VALID_SKIP_REASONS: ReadonlySet<string> = new Set<TidyUndoSkipReason>([
  'modified-after-tidy',
  'missing-after-tidy',
  'exists-after-delete',
  'symlink',
  'invalid-path',
  'too-large',
  'unrecorded',
  'concurrent-activity',
  'bot-missing',
  'workspace-missing',
  'write-failed',
  'rollback-preserved',
]);

export function createTidyRunId(startedAt: number): string {
  return `tidy-${Math.max(0, Math.trunc(startedAt))}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function isValidTidyRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID_RE.test(value);
}

export function isAllowedTidyRelativePath(relativePath: string): boolean {
  if (typeof relativePath !== 'string' || !relativePath) return false;
  if (relativePath.includes('\0') || relativePath.includes('\\')) return false;
  if (relativePath.startsWith('/') || relativePath.endsWith('/')) return false;
  const segments = relativePath.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  for (const root of ALLOWED_ROOTS) {
    if (
      segments.length > root.segments.length
      && root.segments.every((seg, idx) => segments[idx] === seg)
    ) {
      return true;
    }
  }
  return false;
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return IS_WIN32 ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isInsideDir(baseReal: string, candidateReal: string): boolean {
  const base = IS_WIN32 ? baseReal.toLowerCase() : baseReal;
  const target = IS_WIN32 ? candidateReal.toLowerCase() : candidateReal;
  return target === base || target.startsWith(base + path.sep);
}

function isMissingError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isSymlinkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ELOOP' || code === 'EINVAL';
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.message === 'OWNER_CHANGED'
    || code === 'PRECONDITION_FAILED'
    || code === 'PERMISSION_DENIED'
    || code === 'WRITER_STILL_RUNNING'
    || error.name === 'AbortError';
}

function extractPosixMode(stat: BigIntStats): number | undefined {
  return IS_WIN32 ? undefined : Number(stat.mode & POSIX_MODE_MASK);
}

function isValidPosixMode(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0o777;
}

function decodeUtf8Strict(buffer: Buffer): string | null {
  if (buffer.includes(0)) return null;
  try {
    return UTF8_DECODER.decode(buffer);
  } catch {
    return null;
  }
}

async function readHiddenSnapshotEntry(fullPath: string): Promise<FileSnapshotEntry | null> {
  let lstat: BigIntStats;
  try {
    lstat = await fs.lstat(fullPath, { bigint: true });
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
  if (lstat.isSymbolicLink()) {
    return { kind: 'unrecorded', entryType: 'symlink', size: lstat.size, mtimeNs: lstat.mtimeNs };
  }
  if (lstat.isFile()) {
    return { kind: 'unrecorded', entryType: 'hidden', size: lstat.size, mtimeNs: lstat.mtimeNs };
  }
  return { kind: 'unrecorded', entryType: 'other', size: lstat.size, mtimeNs: lstat.mtimeNs };
}

async function readSnapshotEntry(fullPath: string): Promise<FileSnapshotEntry | null> {
  let lstat: BigIntStats;
  try {
    lstat = await fs.lstat(fullPath, { bigint: true });
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
  if (lstat.isSymbolicLink()) {
    return { kind: 'unrecorded', entryType: 'symlink', size: lstat.size, mtimeNs: lstat.mtimeNs };
  }
  if (!lstat.isFile()) {
    return { kind: 'unrecorded', entryType: 'other', size: lstat.size, mtimeNs: lstat.mtimeNs };
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(fullPath, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isMissingError(error)) return null;
    if (isSymlinkError(error)) {
      return { kind: 'unrecorded', entryType: 'symlink', size: lstat.size, mtimeNs: lstat.mtimeNs };
    }
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      return { kind: 'unrecorded', entryType: 'other', size: stat.size, mtimeNs: stat.mtimeNs };
    }
    const mode = extractPosixMode(stat);
    if (stat.size > BigInt(TIDY_CHANGE_MAX_FILE_BYTES)) {
      const probe = Buffer.alloc(BINARY_PROBE_BYTES);
      const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
      if (probe.subarray(0, bytesRead).includes(0)) {
        return { kind: 'unrecorded', entryType: 'binary', size: stat.size, mtimeNs: stat.mtimeNs };
      }
      return { kind: 'too-large', size: stat.size, mtimeNs: stat.mtimeNs, ...(mode !== undefined ? { mode } : {}) };
    }
    const contentBuf = await handle.readFile();
    const text = decodeUtf8Strict(contentBuf);
    if (text === null) {
      return { kind: 'unrecorded', entryType: 'binary', size: stat.size, mtimeNs: stat.mtimeNs };
    }
    return { kind: 'text', content: text, ...(mode !== undefined ? { mode } : {}) };
  } finally {
    await handle.close();
  }
}

async function resolveSafeRootDir(
  workspace: string,
  segments: readonly string[],
): Promise<{ status: 'ok'; dir: string } | { status: 'missing' } | { status: 'unsafe' }> {
  let current = workspace;
  for (const seg of segments) {
    current = path.join(current, seg);
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(current, { bigint: true });
    } catch (error) {
      if (isMissingError(error)) return { status: 'missing' };
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { status: 'unsafe' };
  }
  return { status: 'ok', dir: current };
}

interface WalkState {
  visited: number;
  truncated: boolean;
  incomplete: boolean;
  stage: TidySnapshotFailureStage;
}

type CaptureRootResult =
  | { ok: true }
  | { ok: false; stage: TidySnapshotFailureStage; code: string };

async function captureRootFiles(
  workspace: string,
  workspaceReal: string,
  root: (typeof ALLOWED_ROOTS)[number],
  out: Map<string, FileSnapshotEntry>,
  state: WalkState,
  assertCurrent?: () => void,
): Promise<CaptureRootResult> {
  assertCurrent?.();
  state.stage = 'root-resolve';
  const resolved = await resolveSafeRootDir(workspace, root.segments);
  if (resolved.status === 'missing') return { ok: true };
  if (resolved.status === 'unsafe') return { ok: false, stage: 'root-unsafe', code: 'UNSAFE_ROOT' };
  const rootDir = resolved.dir;
  state.stage = 'root-realpath';
  const rootReal = await fs.realpath(rootDir).catch((error) => {
    if (isMissingError(error)) return null;
    throw error;
  });
  if (!rootReal) return { ok: true };
  if (!isInsideDir(workspaceReal, rootReal)) {
    return { ok: false, stage: 'root-unsafe', code: 'ROOT_OUTSIDE_WORKSPACE' };
  }

  const isSkillsRoot = root.prefix === '.agents/skills';
  const queue: Array<[string, string, boolean]> = [[rootDir, root.prefix, false]];
  for (let i = 0; i < queue.length; i += 1) {
    if (state.visited >= WALK_ENTRY_BUDGET) {
      state.truncated = true;
      break;
    }
    assertCurrent?.();
    const [dir, relPrefix, insideHidden] = queue[i]!;
    state.stage = 'dir-read';
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (isMissingError(error)) return [];
      throw error;
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (state.visited >= WALK_ENTRY_BUDGET) {
        state.truncated = true;
        break;
      }
      state.visited += 1;
      if (IGNORED_FILES.has(entry.name)) continue;
      if (isSkillsRoot && entry.name.endsWith('.pyc') && !entry.isDirectory()) continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = `${relPrefix}/${entry.name}`;
      if (!isAllowedTidyRelativePath(relPath)) {
        state.incomplete = true;
        continue;
      }
      const isHidden = insideHidden || entry.name.startsWith('.');
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        state.stage = 'entry-stat';
        const dirStat = await fs.lstat(fullPath, { bigint: true }).catch((error) => {
          if (isMissingError(error)) return null;
          throw error;
        });
        if (!dirStat) continue;
        if (dirStat.isDirectory() && !dirStat.isSymbolicLink()) {
          if (isSkillsRoot && SKIPPED_DIRS.has(entry.name)) {
            if (entry.name === '__pycache__') continue;
            if (out.size >= TIDY_CHANGE_MAX_FILES_PER_BOT) {
              state.truncated = true;
              return { ok: true };
            }
            out.set(relPath, { kind: 'unrecorded', entryType: 'other', size: dirStat.size, mtimeNs: dirStat.mtimeNs });
            continue;
          }
          queue.push([fullPath, relPath, isHidden]);
          continue;
        }
        if (out.size >= TIDY_CHANGE_MAX_FILES_PER_BOT) {
          state.truncated = true;
          return { ok: true };
        }
        if (dirStat.isSymbolicLink()) {
          out.set(relPath, { kind: 'unrecorded', entryType: 'symlink', size: dirStat.size, mtimeNs: dirStat.mtimeNs });
          continue;
        }
      }
      if (out.size >= TIDY_CHANGE_MAX_FILES_PER_BOT) {
        state.truncated = true;
        return { ok: true };
      }
      state.stage = 'entry-read';
      const snapshot = isHidden ? await readHiddenSnapshotEntry(fullPath) : await readSnapshotEntry(fullPath);
      if (snapshot) out.set(relPath, snapshot);
    }
    if (state.truncated) break;
  }
  return { ok: true };
}

export async function captureTeammatesTidySnapshot(
  candidates: readonly TidySnapshotCandidate[],
  assertCurrent?: () => void,
): Promise<CaptureSnapshotResult> {
  const bots: TeammateSnapshotMap = new Map();
  let stage: TidySnapshotFailureStage = 'workspace-stat';
  try {
    for (const candidate of candidates) {
      assertCurrent?.();
      stage = 'workspace-stat';
      let wsStat: BigIntStats;
      try {
        wsStat = await fs.lstat(candidate.workspace, { bigint: true });
      } catch (error) {
        if (isMissingError(error)) {
          bots.set(candidate.botId, { files: new Map(), truncated: false, incomplete: false });
          continue;
        }
        throw error;
      }
      if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
        return {
          ok: false,
          stage: 'workspace-invalid',
          code: wsStat.isSymbolicLink() ? 'SYMLINK_WORKSPACE' : 'NOT_DIRECTORY',
        };
      }
      stage = 'workspace-realpath';
      const workspaceReal = await fs.realpath(candidate.workspace);
      const files = new Map<string, FileSnapshotEntry>();
      const state: WalkState = { visited: 0, truncated: false, incomplete: false, stage: 'root-resolve' };
      for (const root of ALLOWED_ROOTS) {
        let rootResult: CaptureRootResult;
        try {
          rootResult = await captureRootFiles(candidate.workspace, workspaceReal, root, files, state, assertCurrent);
        } catch (error) {
          stage = state.stage;
          throw error;
        }
        if (!rootResult.ok) return rootResult;
        if (state.truncated) break;
      }
      bots.set(candidate.botId, { files, truncated: state.truncated, incomplete: state.incomplete });
    }
    assertCurrent?.();
    return { ok: true, bots };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return { ok: false, stage, code: controlledSnapshotErrorCode(error) };
  }
}

function sameSnapshotEntry(a: FileSnapshotEntry | undefined, b: FileSnapshotEntry | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'text' && b.kind === 'text') return a.content === b.content;
  if (a.kind === 'too-large' && b.kind === 'too-large') {
    return a.size === b.size && a.mtimeNs === b.mtimeNs;
  }
  if (a.kind === 'unrecorded' && b.kind === 'unrecorded') {
    return a.entryType === b.entryType && a.size === b.size && a.mtimeNs === b.mtimeNs;
  }
  return false;
}

export function buildTidyRunChangeDetail(input: {
  runId: string;
  startedAt: number;
  finishedAt: number;
  candidates: readonly TidySnapshotCandidate[];
  before: TeammateSnapshotMap;
  after: TeammateSnapshotMap;
  concurrentByBot: ReadonlyMap<string, boolean>;
}): { detail: TidyRunChangeDetail | null; changedFileCount: number; undoableFileCount: number } {
  const bots: TidyBotChangeRecord[] = [];
  let changedFileCount = 0;
  let undoableFileCount = 0;
  let storedBytes = 0;

  for (const candidate of input.candidates) {
    const beforeSnap = input.before.get(candidate.botId) ?? { files: new Map<string, FileSnapshotEntry>(), truncated: false, incomplete: false };
    const afterSnap = input.after.get(candidate.botId) ?? { files: new Map<string, FileSnapshotEntry>(), truncated: false, incomplete: false };
    const snapshotTruncated = beforeSnap.truncated || afterSnap.truncated || beforeSnap.incomplete || afterSnap.incomplete;
    const beforeFiles = beforeSnap.files;
    const afterFiles = afterSnap.files;
    const allPaths = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].sort((a, b) => a.localeCompare(b));
    const concurrentActivity = input.concurrentByBot.get(candidate.botId) ?? true;
    const files: TidyFileChangeRecord[] = [];
    let botHasBlockingFile = false;

    for (const relativePath of allPaths) {
      if (!isAllowedTidyRelativePath(relativePath)) continue;
      const beforeEntry = beforeFiles.get(relativePath);
      const afterEntry = afterFiles.get(relativePath);
      if (sameSnapshotEntry(beforeEntry, afterEntry)) continue;
      if (!beforeEntry && beforeSnap.truncated) continue;
      if (!afterEntry && afterSnap.truncated) continue;

      const status: TidyFileChangeStatus = !beforeEntry ? 'added' : !afterEntry ? 'deleted' : 'modified';
      const entryUnrecorded = beforeEntry?.kind === 'unrecorded' || afterEntry?.kind === 'unrecorded';
      if (entryUnrecorded) {
        files.push({ relativePath, status, unrecorded: true, undoable: false });
        botHasBlockingFile = true;
        changedFileCount += 1;
        continue;
      }

      const entryTooLarge = beforeEntry?.kind === 'too-large' || afterEntry?.kind === 'too-large';
      if (entryTooLarge) {
        files.push({ relativePath, status, tooLarge: true, undoable: false });
        botHasBlockingFile = true;
        changedFileCount += 1;
        continue;
      }

      const beforeContent = beforeEntry?.kind === 'text' ? beforeEntry.content : undefined;
      const afterContent = afterEntry?.kind === 'text' ? afterEntry.content : undefined;
      const beforeMode = beforeEntry?.kind === 'text' ? beforeEntry.mode : undefined;
      const deltaBytes =
        (beforeContent ? Buffer.byteLength(beforeContent, 'utf8') : 0)
        + (afterContent ? Buffer.byteLength(afterContent, 'utf8') : 0);

      if (storedBytes + deltaBytes > TIDY_CHANGE_MAX_RUN_BYTES) {
        files.push({ relativePath, status, tooLarge: true, undoable: false });
        botHasBlockingFile = true;
        changedFileCount += 1;
        continue;
      }

      storedBytes += deltaBytes;
      files.push({
        relativePath,
        status,
        ...(beforeContent !== undefined ? { beforeContent } : {}),
        ...(afterContent !== undefined ? { afterContent } : {}),
        ...(beforeMode !== undefined ? { beforeMode } : {}),
        undoable: true,
      });
      changedFileCount += 1;
    }

    if (files.length > 0) {
      const botUndoable = !concurrentActivity && !snapshotTruncated && !botHasBlockingFile;
      const finalizedFiles = botUndoable
        ? files
        : files.map((file) => (file.undoable ? { ...file, undoable: false } : file));
      if (botUndoable) {
        undoableFileCount += finalizedFiles.length;
      }
      bots.push({
        botId: candidate.botId,
        displayName: candidate.displayName,
        workspace: candidate.workspace,
        concurrentActivity,
        ...(snapshotTruncated ? { snapshotTruncated: true } : {}),
        files: finalizedFiles,
      });
    }
  }

  if (bots.length === 0) {
    return { detail: null, changedFileCount: 0, undoableFileCount: 0 };
  }

  return {
    detail: {
      version: 1,
      runId: input.runId,
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      bots,
    },
    changedFileCount,
    undoableFileCount,
  };
}

export function tidyChangesDir(ownerRoot: string): string {
  return path.join(ownerRoot, TIDY_CHANGES_DIR_NAME);
}

export function tidyChangeDetailPath(ownerRoot: string, runId: string): string {
  if (!isValidTidyRunId(runId)) throw new Error('Invalid tidy runId');
  return path.join(tidyChangesDir(ownerRoot), `${runId}.json`);
}

async function renameRetryingBriefLocks(from: string, to: string, beforeReplace?: () => Promise<void> | void): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    await beforeReplace?.();
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const delay = BRIEF_LOCK_BACKOFF_MS[attempt];
      if (delay === undefined || !code || !BRIEF_LOCK_CODES.has(code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function writeNewFileExclusive(filePath: string, content: string, mode?: number): Promise<void> {
  const openMode = !IS_WIN32 && mode !== undefined ? mode : 0o666;
  const handle = await fs.open(
    filePath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
    openMode,
  );
  try {
    await handle.writeFile(content, 'utf8');
    if (!IS_WIN32 && mode !== undefined) {
      await handle.chmod(mode);
    }
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(filePath).catch(() => {});
    throw error;
  }
  await handle.close();
}

async function writeFileAtomicNoFollow(
  target: string,
  content: string,
  options?: { mode?: number; beforeReplace?: () => Promise<void> | void },
): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await options?.beforeReplace?.();
  await writeNewFileExclusive(tmp, content, options?.mode);
  try {
    await renameRetryingBriefLocks(tmp, target, options?.beforeReplace);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

export async function writeTidyRunChangeDetail(
  ownerRoot: string,
  detail: TidyRunChangeDetail,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const dir = tidyChangesDir(ownerRoot);
  await fs.mkdir(dir, IS_WIN32 ? { recursive: true } : { recursive: true, mode: 0o700 });
  if (!IS_WIN32) {
    await fs.chmod(dir, 0o700).catch(() => {});
  }
  const file = tidyChangeDetailPath(ownerRoot, detail.runId);
  await writeFileAtomicNoFollow(file, `${JSON.stringify(detail, null, 2)}\n`, {
    mode: 0o600,
    beforeReplace: assertCurrent,
  });
}

export async function pruneTidyRunChanges(
  ownerRoot: string,
  recentRuns: TidyRunSummaryLike[],
  assertCurrent?: () => void,
): Promise<void> {
  const retained = new Set<string>();
  for (const run of recentRuns) {
    if (run.changeStatus !== 'recorded' || !isValidTidyRunId(run.id)) continue;
    if (retained.size < TIDY_CHANGE_HISTORY_LIMIT) {
      retained.add(run.id);
    } else {
      delete run.changeStatus;
      delete run.changedFileCount;
      delete run.undoableFileCount;
    }
  }

  assertCurrent?.();
  const dir = tidyChangesDir(ownerRoot);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (isMissingError(error)) return [];
    throw error;
  });
  for (const entry of entries) {
    assertCurrent?.();
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (entry.name.endsWith('.json')) {
      const id = entry.name.slice(0, -'.json'.length);
      if (retained.has(id)) continue;
    } else if (!entry.name.endsWith('.tmp')) {
      continue;
    }
    await fs.unlink(path.join(dir, entry.name)).catch(() => {});
  }
}

function parseSkippedFiles(value: unknown): TidyUndoSkippedFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): TidyUndoSkippedFile[] => {
    if (!item || typeof item !== 'object') return [];
    const { botId, displayName, relativePath, reason } = item as Record<string, unknown>;
    if (typeof botId !== 'string' || !botId) return [];
    if (typeof displayName !== 'string') return [];
    if (typeof relativePath !== 'string' || !relativePath) return [];
    if (typeof reason !== 'string' || !VALID_SKIP_REASONS.has(reason)) return [];
    return [{ botId, displayName, relativePath, reason: reason as TidyUndoSkipReason }];
  });
}

function parseUndoRecord(value: unknown): TidyRunUndoRecord | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { undoneAt, restoredCount, skippedCount, skippedFiles } = value as Record<string, unknown>;
  if (typeof undoneAt !== 'number' || !Number.isFinite(undoneAt)) return undefined;
  if (typeof restoredCount !== 'number' || !Number.isInteger(restoredCount) || restoredCount < 0) return undefined;
  if (typeof skippedCount !== 'number' || !Number.isInteger(skippedCount) || skippedCount < 0) return undefined;
  return {
    undoneAt,
    restoredCount,
    skippedCount,
    skippedFiles: parseSkippedFiles(skippedFiles),
  };
}

function parseFileChangeRecord(value: unknown, requireAllowedPath: boolean): TidyFileChangeRecord | null {
  if (!value || typeof value !== 'object') return null;
  const {
    relativePath,
    status,
    beforeContent,
    afterContent,
    beforeMode,
    tooLarge,
    unrecorded,
    undoable,
  } = value as Record<string, unknown>;
  if (typeof relativePath !== 'string' || !relativePath) return null;
  if (requireAllowedPath && !isAllowedTidyRelativePath(relativePath)) return null;
  if (status !== 'added' && status !== 'modified' && status !== 'deleted') return null;
  const isUnrecorded = unrecorded === true;
  const isTooLarge = !isUnrecorded && tooLarge === true;
  if (!isUnrecorded && !isTooLarge) {
    if ((status === 'modified' || status === 'deleted') && typeof beforeContent !== 'string') return null;
    if ((status === 'added' || status === 'modified') && typeof afterContent !== 'string') return null;
  }
  const hasContent = !isUnrecorded && !isTooLarge;
  return {
    relativePath,
    status,
    ...(typeof beforeContent === 'string' && hasContent ? { beforeContent } : {}),
    ...(typeof afterContent === 'string' && hasContent ? { afterContent } : {}),
    ...(isValidPosixMode(beforeMode) && hasContent ? { beforeMode } : {}),
    ...(isTooLarge ? { tooLarge: true } : {}),
    ...(isUnrecorded ? { unrecorded: true } : {}),
    undoable: hasContent && undoable === true,
  };
}

function parseDetailPayload(raw: unknown, expectedRunId: string, requireAllowedPath: boolean): TidyRunChangeDetail | null {
  if (!raw || typeof raw !== 'object') return null;
  const { version, runId, startedAt, finishedAt, bots, undo } = raw as Record<string, unknown>;
  if (version !== 1 || runId !== expectedRunId) return null;
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
  if (typeof finishedAt !== 'number' || !Number.isFinite(finishedAt)) return null;
  if (!Array.isArray(bots)) return null;
  const parsedBots: TidyBotChangeRecord[] = [];
  for (const bot of bots) {
    if (!bot || typeof bot !== 'object') return null;
    const { botId, displayName, workspace, concurrentActivity, snapshotTruncated, files } = bot as Record<string, unknown>;
    if (typeof botId !== 'string' || !botId) return null;
    if (typeof displayName !== 'string') return null;
    if (typeof workspace !== 'string' || !workspace) return null;
    if (typeof concurrentActivity !== 'boolean') return null;
    if (!Array.isArray(files)) return null;
    const isTruncated = snapshotTruncated === true;
    const parsedFiles: TidyFileChangeRecord[] = [];
    for (const file of files) {
      const parsedFile = parseFileChangeRecord(file, requireAllowedPath);
      if (parsedFile) {
        parsedFiles.push(parsedFile);
      }
    }
    if (parsedFiles.length > 0) {
      const botUndoable = !concurrentActivity && !isTruncated && parsedFiles.every((file) => file.undoable);
      const normalizedFiles = botUndoable
        ? parsedFiles
        : parsedFiles.map((file) => (file.undoable ? { ...file, undoable: false } : file));
      parsedBots.push({
        botId,
        displayName,
        workspace,
        concurrentActivity,
        ...(isTruncated ? { snapshotTruncated: true } : {}),
        files: normalizedFiles,
      });
    }
  }
  const parsedUndo = parseUndoRecord(undo);
  return {
    version: 1,
    runId,
    startedAt,
    finishedAt,
    bots: parsedBots,
    ...(parsedUndo ? { undo: parsedUndo } : {}),
  };
}

async function readDetailFile(
  ownerRoot: string,
  runId: string,
  requireAllowedPath: boolean,
  assertCurrent?: () => void,
  onFailure?: (failure: TidyDetailReadFailure) => void,
): Promise<TidyRunChangeDetail | null> {
  if (!isValidTidyRunId(runId)) return null;
  assertCurrent?.();
  const file = tidyChangeDetailPath(ownerRoot, runId);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isMissingError(error)) return null;
    if (isSymlinkError(error)) {
      onFailure?.({ stage: 'open', code: controlledSnapshotErrorCode(error) });
      return null;
    }
    throw error;
  }
  let stage: TidyDetailReadFailureStage = 'stat';
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      onFailure?.({ stage: 'stat', code: 'NOT_REGULAR_FILE' });
      return null;
    }
    stage = 'read';
    const raw = await handle.readFile({ encoding: 'utf8' });
    assertCurrent?.();
    stage = 'parse';
    const parsed: unknown = JSON.parse(raw);
    stage = 'validate';
    const detail = parseDetailPayload(parsed, runId, requireAllowedPath);
    if (!detail) {
      onFailure?.({ stage: 'validate', code: 'INVALID_PAYLOAD' });
    }
    return detail;
  } catch (error) {
    if (isAbortError(error)) throw error;
    onFailure?.({
      stage,
      code: stage === 'parse' ? 'INVALID_JSON' : controlledSnapshotErrorCode(error),
    });
    return null;
  } finally {
    await handle.close();
  }
}

export function toTidyRunChangeDetailView(detail: TidyRunChangeDetail): TidyRunChangeDetailView {
  return {
    runId: detail.runId,
    startedAt: detail.startedAt,
    finishedAt: detail.finishedAt,
    bots: detail.bots.map(({ botId, displayName, concurrentActivity, files }) => ({
      botId,
      displayName,
      concurrentActivity,
      files: files.map(({ beforeMode: _beforeMode, ...view }) => view),
    })),
    ...(detail.undo ? { undo: detail.undo } : {}),
  };
}

export async function readTidyRunChangeDetailView(
  ownerRoot: string,
  runId: string,
  assertCurrent?: () => void,
  onFailure?: (failure: TidyDetailReadFailure) => void,
): Promise<TidyRunChangeDetailView | null> {
  const detail = await readDetailFile(ownerRoot, runId, true, assertCurrent, onFailure);
  return detail ? toTidyRunChangeDetailView(detail) : null;
}

async function inspectSafeTargetParentReadOnly(
  workspace: string,
  workspaceReal: string,
  relativePath: string,
  allowMissingDirs: boolean,
  assertCurrent?: () => void,
): Promise<
  | { ok: true; targetPath: string; rootDir: string; parentExists: boolean }
  | { ok: false; reason: 'symlink' | 'invalid-path' | 'missing-after-tidy' | 'write-failed'; code?: string }
> {
  if (!isAllowedTidyRelativePath(relativePath)) {
    return { ok: false, reason: 'invalid-path' };
  }
  const segments = relativePath.split('/');
  const parentSegments = segments.slice(0, -1);
  const rootDir = path.join(workspace, segments[0]!, segments[1]!);

  let current = workspace;
  let deepestExisting = workspace;
  let parentExists = true;
  for (const seg of parentSegments) {
    assertCurrent?.();
    current = path.join(current, seg);
    let stat: BigIntStats | null = null;
    try {
      stat = await fs.lstat(current, { bigint: true });
    } catch (error) {
      if (!isMissingError(error)) return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
    }
    if (!stat) {
      if (!allowMissingDirs) return { ok: false, reason: 'missing-after-tidy' };
      parentExists = false;
      break;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, reason: 'symlink' };
    deepestExisting = current;
  }

  const checkDirReal = await fs.realpath(deepestExisting).catch(() => null);
  if (!checkDirReal || !isInsideDir(workspaceReal, checkDirReal)) {
    return { ok: false, reason: 'symlink' };
  }

  const targetPath = path.join(workspace, ...segments);
  return { ok: true, targetPath, rootDir, parentExists };
}

async function inspectSafeTargetParent(
  workspace: string,
  workspaceReal: string,
  relativePath: string,
  createMissing: boolean,
  assertCurrent?: () => void,
): Promise<
  | { ok: true; targetPath: string; rootDir: string }
  | { ok: false; reason: 'symlink' | 'invalid-path' | 'missing-after-tidy' | 'write-failed'; code?: string }
> {
  if (!isAllowedTidyRelativePath(relativePath)) {
    return { ok: false, reason: 'invalid-path' };
  }
  const segments = relativePath.split('/');
  const parentSegments = segments.slice(0, -1);
  const rootDir = path.join(workspace, segments[0]!, segments[1]!);

  let current = workspace;
  for (const seg of parentSegments) {
    assertCurrent?.();
    current = path.join(current, seg);
    let stat: BigIntStats | null = null;
    try {
      stat = await fs.lstat(current, { bigint: true });
    } catch (error) {
      if (!isMissingError(error)) return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
    }
    if (!stat) {
      if (!createMissing) return { ok: false, reason: 'missing-after-tidy' };
      try {
        await fs.mkdir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
        }
      }
      try {
        stat = await fs.lstat(current, { bigint: true });
      } catch (error) {
        return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, reason: 'symlink' };
  }

  const parentReal = await fs.realpath(current).catch(() => null);
  if (!parentReal || !isInsideDir(workspaceReal, parentReal)) {
    return { ok: false, reason: 'symlink' };
  }

  const targetPath = path.join(current, segments[segments.length - 1]!);
  return { ok: true, targetPath, rootDir };
}

interface VerifiedFileState {
  content: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  mode?: number;
}

async function readCurrentFileExact(targetPath: string): Promise<
  | ({ ok: true } & VerifiedFileState)
  | { ok: false; reason: 'missing-after-tidy' | 'symlink' | 'modified-after-tidy' | 'write-failed'; code?: string }
> {
  let stat: BigIntStats;
  try {
    stat = await fs.lstat(targetPath, { bigint: true });
  } catch (error) {
    if (isMissingError(error)) return { ok: false, reason: 'missing-after-tidy' };
    if (isSymlinkError(error)) return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!stat.isFile()) return { ok: false, reason: 'modified-after-tidy' };

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(targetPath, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isMissingError(error)) return { ok: false, reason: 'missing-after-tidy' };
    if (isSymlinkError(error)) return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
  }
  try {
    const fstat = await handle.stat({ bigint: true });
    if (!fstat.isFile() || fstat.dev !== stat.dev || fstat.ino !== stat.ino) {
      return { ok: false, reason: 'modified-after-tidy' };
    }
    const raw = await handle.readFile();
    const content = decodeUtf8Strict(raw);
    if (content === null) {
      return { ok: false, reason: 'modified-after-tidy' };
    }
    const mode = extractPosixMode(fstat);
    return {
      ok: true,
      content,
      dev: fstat.dev,
      ino: fstat.ino,
      size: fstat.size,
      mtimeNs: fstat.mtimeNs,
      ...(mode !== undefined ? { mode } : {}),
    };
  } catch (error) {
    return { ok: false, reason: 'write-failed', code: controlledSnapshotErrorCode(error) };
  } finally {
    await handle.close();
  }
}

async function removeEmptyDirsUpToRoot(startDir: string, rootDir: string, assertCurrent?: () => void): Promise<void> {
  let current = path.resolve(startDir);
  const stopAt = path.resolve(rootDir);
  while (!samePath(current, stopAt) && isInsideDir(stopAt, current)) {
    assertCurrent?.();
    const stat = await fs.lstat(current, { bigint: true }).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) break;
    try {
      await fs.rmdir(current);
    } catch {
      break;
    }
    const parent = path.dirname(current);
    if (samePath(parent, current)) break;
    current = parent;
  }
}

function nonUndoableFileSkipReason(file: TidyFileChangeRecord, fallback: TidyUndoSkipReason): TidyUndoSkipReason {
  if (file.unrecorded) return 'unrecorded';
  if (file.tooLarge) return 'too-large';
  return fallback;
}

function isBotUndoable(bot: TidyBotChangeRecord): boolean {
  return !bot.concurrentActivity && !bot.snapshotTruncated && bot.files.length > 0 && bot.files.every((file) => file.undoable);
}

interface PlannedUndoFile {
  file: TidyFileChangeRecord;
  targetPath: string;
  rootDir: string;
  current?: VerifiedFileState;
}

interface WrittenIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

type AppliedUndoStep =
  | {
      kind: 'recreated';
      file: TidyFileChangeRecord;
      targetPath: string;
      rootDir: string;
      writtenContent: string;
      writtenStat: WrittenIdentity | null;
    }
  | {
      kind: 'reverted';
      file: TidyFileChangeRecord;
      targetPath: string;
      writtenContent: string;
      writtenStat: WrittenIdentity | null;
      priorContent: string;
      priorMode?: number;
    }
  | {
      kind: 'removed';
      file: TidyFileChangeRecord;
      targetPath: string;
      rootDir: string;
      priorContent: string;
      priorMode?: number;
    };

function matchesWrittenIdentity(stat: Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs'>, expected: WrittenIdentity | null): boolean {
  if (!expected) return true;
  return stat.dev === expected.dev
    && stat.ino === expected.ino
    && stat.size === expected.size
    && stat.mtimeNs === expected.mtimeNs;
}

async function captureWrittenIdentity(targetPath: string): Promise<WrittenIdentity | null> {
  const stat = await fs.lstat(targetPath, { bigint: true }).catch(() => null);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
}

async function rollbackAppliedSteps(
  workspace: string,
  workspaceReal: string,
  bot: TidyBotChangeRecord,
  completed: readonly AppliedUndoStep[],
  onWriteFailure?: (failure: TidyUndoWriteFailure) => void,
): Promise<TidyUndoSkippedFile[]> {
  const failed: TidyUndoSkippedFile[] = [];
  const needRevertedBackup = completed.filter((step) => step.kind === 'reverted').length > 1;
  const rolledBackReverted: Array<{
    step: Extract<AppliedUndoStep, { kind: 'reverted' }>;
    targetPath: string;
    backupPath: string;
    backupStat: WrittenIdentity | null;
    rolledBackStat: WrittenIdentity | null;
  }> = [];
  let revertedRollbackFailed = false;

  for (let i = completed.length - 1; i >= 0; i -= 1) {
    const step = completed[i]!;
    if (step.kind === 'recreated') {
      if (failed.length > 0) {
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: 'rollback-preserved',
        });
        continue;
      }
      const parentCheck = await inspectSafeTargetParentReadOnly(workspace, workspaceReal, step.file.relativePath, false);
      if (!parentCheck.ok) {
        if (parentCheck.reason === 'write-failed') {
          onWriteFailure?.({ stage: 'rollback-remove', code: parentCheck.code ?? 'UNKNOWN' });
        }
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: parentCheck.reason,
        });
        continue;
      }
      const current = await readCurrentFileExact(parentCheck.targetPath);
      if (!current.ok) {
        if (current.reason === 'write-failed') {
          onWriteFailure?.({ stage: 'rollback-remove', code: current.code ?? 'UNKNOWN' });
        }
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: current.reason,
        });
        continue;
      }
      if (!matchesWrittenIdentity(current, step.writtenStat) || current.content !== step.writtenContent) {
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: 'modified-after-tidy',
        });
        continue;
      }
      try {
        const recheck = await fs.lstat(parentCheck.targetPath, { bigint: true });
        if (
          recheck.isSymbolicLink()
          || !recheck.isFile()
          || recheck.dev !== current.dev
          || recheck.ino !== current.ino
          || recheck.size !== current.size
          || recheck.mtimeNs !== current.mtimeNs
        ) {
          failed.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: step.file.relativePath,
            reason: recheck.isSymbolicLink() ? 'symlink' : 'modified-after-tidy',
          });
          continue;
        }
        await fs.unlink(parentCheck.targetPath);
        await removeEmptyDirsUpToRoot(path.dirname(parentCheck.targetPath), step.rootDir);
      } catch (error) {
        onWriteFailure?.({ stage: 'rollback-remove', code: controlledSnapshotErrorCode(error) });
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: 'write-failed',
        });
      }
      continue;
    }

    if (step.kind === 'reverted') {
      if (failed.length > 0) {
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: 'rollback-preserved',
        });
        continue;
      }
      const parentCheck = await inspectSafeTargetParentReadOnly(workspace, workspaceReal, step.file.relativePath, false);
      if (!parentCheck.ok) {
        revertedRollbackFailed = true;
        if (parentCheck.reason === 'write-failed') {
          onWriteFailure?.({ stage: 'rollback-revert', code: parentCheck.code ?? 'UNKNOWN' });
        }
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: parentCheck.reason,
        });
        continue;
      }
      const current = await readCurrentFileExact(parentCheck.targetPath);
      if (!current.ok) {
        revertedRollbackFailed = true;
        if (current.reason === 'write-failed') {
          onWriteFailure?.({ stage: 'rollback-revert', code: current.code ?? 'UNKNOWN' });
        }
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: current.reason,
        });
        continue;
      }
      if (!matchesWrittenIdentity(current, step.writtenStat) || current.content !== step.writtenContent) {
        revertedRollbackFailed = true;
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: 'modified-after-tidy',
        });
        continue;
      }
      let backupPath: string | null = null;
      let backupStat: WrittenIdentity | null = null;
      if (needRevertedBackup) {
        backupPath = path.join(
          path.dirname(parentCheck.targetPath),
          `.${path.basename(parentCheck.targetPath)}.tidy-backup-${randomBytes(6).toString('hex')}`,
        );
        try {
          await writeNewFileExclusive(backupPath, step.writtenContent, current.mode);
          backupStat = await captureWrittenIdentity(backupPath);
        } catch (error) {
          revertedRollbackFailed = true;
          onWriteFailure?.({ stage: 'rollback-backup', code: controlledSnapshotErrorCode(error) });
          failed.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: step.file.relativePath,
            reason: 'write-failed',
          });
          continue;
        }
      }
      try {
        await writeFileAtomicNoFollow(parentCheck.targetPath, step.priorContent, {
          mode: step.priorMode,
          beforeReplace: async () => {
            const recheck = await fs.lstat(parentCheck.targetPath, { bigint: true });
            if (
              recheck.isSymbolicLink()
              || !recheck.isFile()
              || recheck.dev !== current.dev
              || recheck.ino !== current.ino
              || recheck.size !== current.size
              || recheck.mtimeNs !== current.mtimeNs
            ) {
              const err = new Error('Target changed before rollback') as Error & { tidySkipReason?: TidyUndoSkipReason };
              err.tidySkipReason = recheck.isSymbolicLink() ? 'symlink' : 'modified-after-tidy';
              throw err;
            }
          },
        });
        if (backupPath) {
          rolledBackReverted.push({
            step,
            targetPath: parentCheck.targetPath,
            backupPath,
            backupStat,
            rolledBackStat: await captureWrittenIdentity(parentCheck.targetPath),
          });
        }
      } catch (error) {
        revertedRollbackFailed = true;
        if (backupPath) {
          const bStat = await fs.lstat(backupPath, { bigint: true }).catch(() => null);
          if (bStat && !bStat.isSymbolicLink() && bStat.isFile() && matchesWrittenIdentity(bStat, backupStat)) {
            await fs.unlink(backupPath).catch(() => {});
          }
        }
        const explicitReason = (error as { tidySkipReason?: TidyUndoSkipReason } | null)?.tidySkipReason;
        if (!explicitReason) {
          onWriteFailure?.({ stage: 'rollback-revert', code: controlledSnapshotErrorCode(error) });
        }
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: explicitReason ?? 'write-failed',
        });
      }
      continue;
    }

    const parentReady = await inspectSafeTargetParent(workspace, workspaceReal, step.file.relativePath, true);
    if (!parentReady.ok) {
      if (parentReady.reason === 'write-failed') {
        onWriteFailure?.({ stage: 'rollback-recreate', code: parentReady.code ?? 'UNKNOWN' });
      }
      failed.push({
        botId: bot.botId,
        displayName: bot.displayName,
        relativePath: step.file.relativePath,
        reason: parentReady.reason,
      });
      continue;
    }
    let existing: BigIntStats | null = null;
    try {
      existing = await fs.lstat(parentReady.targetPath, { bigint: true });
    } catch (error) {
      if (!isMissingError(error)) {
        onWriteFailure?.({ stage: 'rollback-recreate', code: controlledSnapshotErrorCode(error) });
        failed.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: step.file.relativePath,
          reason: 'write-failed',
        });
        continue;
      }
    }
    if (existing !== null) {
      failed.push({
        botId: bot.botId,
        displayName: bot.displayName,
        relativePath: step.file.relativePath,
        reason: existing.isSymbolicLink() ? 'symlink' : 'exists-after-delete',
      });
      continue;
    }
    try {
      await writeNewFileExclusive(parentReady.targetPath, step.priorContent, step.priorMode);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        onWriteFailure?.({ stage: 'rollback-recreate', code: controlledSnapshotErrorCode(error) });
      }
      failed.push({
        botId: bot.botId,
        displayName: bot.displayName,
        relativePath: step.file.relativePath,
        reason: code === 'EEXIST' ? 'exists-after-delete' : 'write-failed',
      });
    }
  }

  if (revertedRollbackFailed && rolledBackReverted.length > 0) {
    for (const entry of rolledBackReverted) {
      try {
        const [targetStat, backupStat] = await Promise.all([
          fs.lstat(entry.targetPath, { bigint: true }),
          fs.lstat(entry.backupPath, { bigint: true }),
        ]);
        if (
          !targetStat.isSymbolicLink()
          && targetStat.isFile()
          && matchesWrittenIdentity(targetStat, entry.rolledBackStat)
          && !backupStat.isSymbolicLink()
          && backupStat.isFile()
          && matchesWrittenIdentity(backupStat, entry.backupStat)
        ) {
          await fs.rename(entry.backupPath, entry.targetPath);
        }
      } catch (error) {
        onWriteFailure?.({ stage: 'rollback-restore', code: controlledSnapshotErrorCode(error) });
      }
      failed.push({
        botId: bot.botId,
        displayName: bot.displayName,
        relativePath: entry.step.file.relativePath,
        reason: 'rollback-preserved',
      });
    }
  } else {
    for (const entry of rolledBackReverted) {
      const backupStat = await fs.lstat(entry.backupPath, { bigint: true }).catch(() => null);
      if (backupStat && !backupStat.isSymbolicLink() && backupStat.isFile() && matchesWrittenIdentity(backupStat, entry.backupStat)) {
        await fs.unlink(entry.backupPath).catch(() => {});
      }
    }
  }

  return failed;
}

export async function undoTidyRunChanges(input: {
  ownerRoot: string;
  runId: string;
  liveTeammates: readonly TidySnapshotCandidate[];
  assertCurrent: () => void;
  now: () => number;
  onDetailReadFailure?: (failure: TidyDetailReadFailure) => void;
  onWriteFailure?: (failure: TidyUndoWriteFailure) => void;
}): Promise<TidyRunUndoResult> {
  const { ownerRoot, runId, liveTeammates, assertCurrent, now, onDetailReadFailure, onWriteFailure } = input;
  const detail = await readDetailFile(ownerRoot, runId, false, assertCurrent, onDetailReadFailure);
  if (!detail) {
    return {
      runId,
      status: 'not-found',
      undoneAt: null,
      restoredCount: 0,
      skippedCount: 0,
      skippedFiles: [],
    };
  }

  if (detail.undo) {
    return {
      runId,
      status: 'already-undone',
      undoneAt: detail.undo.undoneAt,
      restoredCount: detail.undo.restoredCount,
      skippedCount: detail.undo.skippedCount,
      skippedFiles: detail.undo.skippedFiles,
    };
  }

  const allFiles = detail.bots.flatMap((bot) => bot.files.map((file) => ({ bot, file })));
  const undoableBots = detail.bots.filter(isBotUndoable);
  if (undoableBots.length === 0) {
    const blockedReason: TidyUndoBlockedReason = detail.bots.some((bot) => bot.concurrentActivity)
      ? 'concurrent-activity'
      : allFiles.some(({ file }) => file.tooLarge)
        ? 'too-large'
        : 'unrecorded';
    return {
      runId,
      status: 'not-undoable',
      undoneAt: null,
      restoredCount: 0,
      skippedCount: 0,
      skippedFiles: [],
      blockedReason,
    };
  }

  let restoredCount = 0;
  const skippedFiles: TidyUndoSkippedFile[] = [];
  const liveById = new Map(liveTeammates.map((bot) => [bot.botId, bot]));

  for (const bot of detail.bots) {
    assertCurrent();
    if (bot.concurrentActivity) {
      for (const file of bot.files) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'concurrent-activity',
        });
      }
      continue;
    }

    if (!isBotUndoable(bot)) {
      const explicitBlockers = bot.files.filter((file) => file.unrecorded || file.tooLarge);
      const reportFiles = explicitBlockers.length > 0 ? explicitBlockers : bot.files;
      for (const file of reportFiles) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: nonUndoableFileSkipReason(file, 'unrecorded'),
        });
      }
      continue;
    }

    const liveBot = liveById.get(bot.botId);
    if (!liveBot) {
      for (const file of bot.files) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'bot-missing',
        });
      }
      continue;
    }

    if (!samePath(liveBot.workspace, bot.workspace)) {
      for (const file of bot.files) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'workspace-missing',
        });
      }
      continue;
    }

    const wsStat = await fs.lstat(liveBot.workspace, { bigint: true }).catch(() => null);
    if (!wsStat || wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
      const wsReason: TidyUndoSkipReason = wsStat?.isSymbolicLink() ? 'symlink' : 'workspace-missing';
      for (const file of bot.files) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: wsReason,
        });
      }
      continue;
    }

    const workspaceReal = await fs.realpath(liveBot.workspace).catch(() => null);
    if (!workspaceReal) {
      for (const file of bot.files) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'workspace-missing',
        });
      }
      continue;
    }

    const blockers: TidyUndoSkippedFile[] = [];
    const planned: PlannedUndoFile[] = [];

    for (const file of bot.files) {
      assertCurrent();
      if (!isAllowedTidyRelativePath(file.relativePath)) {
        blockers.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'invalid-path',
        });
        continue;
      }

      const parentCheck = await inspectSafeTargetParentReadOnly(
        liveBot.workspace,
        workspaceReal,
        file.relativePath,
        file.status === 'deleted',
        assertCurrent,
      );
      if (!parentCheck.ok) {
        if (parentCheck.reason === 'write-failed') {
          onWriteFailure?.({ stage: 'preflight-read', code: parentCheck.code ?? 'UNKNOWN' });
        }
        blockers.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: parentCheck.reason,
        });
        continue;
      }

      if (file.status === 'modified' || file.status === 'added') {
        const current = await readCurrentFileExact(parentCheck.targetPath);
        if (!current.ok) {
          if (current.reason === 'write-failed') {
            onWriteFailure?.({ stage: 'preflight-read', code: current.code ?? 'UNKNOWN' });
          }
          blockers.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: current.reason,
          });
          continue;
        }
        if (current.content !== file.afterContent) {
          blockers.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: 'modified-after-tidy',
          });
          continue;
        }
        planned.push({
          file,
          targetPath: parentCheck.targetPath,
          rootDir: parentCheck.rootDir,
          current,
        });
        continue;
      }

      if (parentCheck.parentExists) {
        let existing: BigIntStats | null = null;
        let statFailed = false;
        try {
          existing = await fs.lstat(parentCheck.targetPath, { bigint: true });
        } catch (error) {
          if (!isMissingError(error)) {
            statFailed = true;
            onWriteFailure?.({ stage: 'preflight-read', code: controlledSnapshotErrorCode(error) });
          }
        }
        if (statFailed) {
          blockers.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: 'write-failed',
          });
          continue;
        }
        if (existing !== null) {
          blockers.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: existing.isSymbolicLink() ? 'symlink' : 'exists-after-delete',
          });
          continue;
        }
      }

      planned.push({
        file,
        targetPath: parentCheck.targetPath,
        rootDir: parentCheck.rootDir,
      });
    }

    if (blockers.length > 0) {
      skippedFiles.push(...blockers);
      continue;
    }

    const ordered = [...planned].sort(
      (a, b) =>
        APPLY_STATUS_ORDER[a.file.status] - APPLY_STATUS_ORDER[b.file.status]
        || a.file.relativePath.localeCompare(b.file.relativePath),
    );
    const completed: AppliedUndoStep[] = [];
    let botFailed = false;

    try {
      for (let idx = 0; idx < ordered.length; idx += 1) {
        assertCurrent();
        const item = ordered[idx]!;
        const { file } = item;
        let failReason: TidyUndoSkipReason | null = null;

        if (file.status === 'deleted') {
          const parentReady = await inspectSafeTargetParent(
            liveBot.workspace,
            workspaceReal,
            file.relativePath,
            true,
            assertCurrent,
          );
          if (!parentReady.ok) {
            if (parentReady.reason === 'write-failed') {
              onWriteFailure?.({ stage: 'apply-recreate', code: parentReady.code ?? 'UNKNOWN' });
            }
            failReason = parentReady.reason;
          } else {
            let existing: BigIntStats | null = null;
            let statFailed = false;
            try {
              existing = await fs.lstat(parentReady.targetPath, { bigint: true });
            } catch (error) {
              if (!isMissingError(error)) {
                statFailed = true;
                onWriteFailure?.({ stage: 'apply-recreate', code: controlledSnapshotErrorCode(error) });
              }
            }
            if (statFailed) {
              failReason = 'write-failed';
            } else if (existing !== null) {
              failReason = existing.isSymbolicLink() ? 'symlink' : 'exists-after-delete';
            } else {
              try {
                assertCurrent();
                const contentToWrite = file.beforeContent ?? '';
                await writeNewFileExclusive(parentReady.targetPath, contentToWrite, file.beforeMode);
                completed.push({
                  kind: 'recreated',
                  file,
                  targetPath: parentReady.targetPath,
                  rootDir: parentReady.rootDir,
                  writtenContent: contentToWrite,
                  writtenStat: await captureWrittenIdentity(parentReady.targetPath),
                });
              } catch (error) {
                if (isAbortError(error)) throw error;
                const code = (error as NodeJS.ErrnoException)?.code;
                if (code !== 'EEXIST') {
                  onWriteFailure?.({ stage: 'apply-recreate', code: controlledSnapshotErrorCode(error) });
                }
                failReason = code === 'EEXIST' ? 'exists-after-delete' : 'write-failed';
              }
            }
          }
        } else if (file.status === 'modified') {
          const current = item.current!;
          const contentToWrite = file.beforeContent ?? '';
          try {
            await writeFileAtomicNoFollow(item.targetPath, contentToWrite, {
              mode: current.mode,
              beforeReplace: async () => {
                assertCurrent();
                const recheck = await fs.lstat(item.targetPath, { bigint: true });
                if (
                  recheck.isSymbolicLink()
                  || !recheck.isFile()
                  || recheck.dev !== current.dev
                  || recheck.ino !== current.ino
                  || recheck.size !== current.size
                  || recheck.mtimeNs !== current.mtimeNs
                ) {
                  const err = new Error('Target changed before restore') as Error & { tidySkipReason?: TidyUndoSkipReason };
                  err.tidySkipReason = recheck.isSymbolicLink() ? 'symlink' : 'modified-after-tidy';
                  throw err;
                }
              },
            });
            completed.push({
              kind: 'reverted',
              file,
              targetPath: item.targetPath,
              writtenContent: contentToWrite,
              writtenStat: await captureWrittenIdentity(item.targetPath),
              priorContent: file.afterContent ?? '',
              priorMode: current.mode,
            });
          } catch (error) {
            if (isAbortError(error)) throw error;
            const explicitReason = (error as { tidySkipReason?: TidyUndoSkipReason } | null)?.tidySkipReason;
            if (!explicitReason) {
              onWriteFailure?.({ stage: 'apply-revert', code: controlledSnapshotErrorCode(error) });
            }
            failReason = explicitReason ?? 'write-failed';
          }
        } else {
          const current = item.current!;
          try {
            assertCurrent();
            const recheck = await fs.lstat(item.targetPath, { bigint: true });
            if (
              recheck.isSymbolicLink()
              || !recheck.isFile()
              || recheck.dev !== current.dev
              || recheck.ino !== current.ino
              || recheck.size !== current.size
              || recheck.mtimeNs !== current.mtimeNs
            ) {
              failReason = recheck.isSymbolicLink() ? 'symlink' : 'modified-after-tidy';
            } else {
              await fs.unlink(item.targetPath);
              completed.push({
                kind: 'removed',
                file,
                targetPath: item.targetPath,
                rootDir: item.rootDir,
                priorContent: file.afterContent ?? '',
                priorMode: current.mode,
              });
              await removeEmptyDirsUpToRoot(path.dirname(item.targetPath), item.rootDir, assertCurrent);
            }
          } catch (error) {
            if (isAbortError(error)) throw error;
            onWriteFailure?.({ stage: 'apply-remove', code: controlledSnapshotErrorCode(error) });
            failReason = 'write-failed';
          }
        }

        if (failReason !== null) {
          botFailed = true;
          const rollbackFailed = await rollbackAppliedSteps(liveBot.workspace, workspaceReal, bot, completed, onWriteFailure);
          skippedFiles.push(...rollbackFailed);
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: failReason,
          });
          for (let remainingIdx = idx + 1; remainingIdx < ordered.length; remainingIdx += 1) {
            const remaining = ordered[remainingIdx]!;
            skippedFiles.push({
              botId: bot.botId,
              displayName: bot.displayName,
              relativePath: remaining.file.relativePath,
              reason: 'write-failed',
            });
          }
          break;
        }
      }
    } catch (error) {
      if (completed.length > 0) {
        await rollbackAppliedSteps(liveBot.workspace, workspaceReal, bot, completed, onWriteFailure).catch(() => {});
      }
      throw error;
    }

    if (!botFailed) {
      restoredCount += completed.length;
    }
  }

  if (restoredCount > 0) {
    const undoneAt = now();
    const undoRecord: TidyRunUndoRecord = {
      undoneAt,
      restoredCount,
      skippedCount: skippedFiles.length,
      skippedFiles,
    };
    const sanitizedDetail: TidyRunChangeDetail = {
      ...detail,
      bots: detail.bots.map((bot) => ({
        ...bot,
        files: bot.files.filter((file) => isAllowedTidyRelativePath(file.relativePath)),
      })),
      undo: undoRecord,
    };
    await writeTidyRunChangeDetail(ownerRoot, sanitizedDetail, assertCurrent);
    return {
      runId,
      status: 'undone',
      undoneAt,
      restoredCount,
      skippedCount: skippedFiles.length,
      skippedFiles,
    };
  }

  const undoableReasons = skippedFiles
    .map((f) => f.reason)
    .filter((r) => r !== 'concurrent-activity' && r !== 'too-large' && r !== 'unrecorded');
  const blockedReason: TidyUndoBlockedReason | undefined =
    undoableReasons.length > 0 && undoableReasons.every((r) => r === 'bot-missing')
      ? 'bot-missing'
      : undoableReasons.length > 0 && undoableReasons.every((r) => r === 'workspace-missing')
        ? 'workspace-missing'
        : undefined;

  return {
    runId,
    status: 'none-restored',
    undoneAt: null,
    restoredCount: 0,
    skippedCount: skippedFiles.length,
    skippedFiles,
    ...(blockedReason ? { blockedReason } : {}),
  };
}
