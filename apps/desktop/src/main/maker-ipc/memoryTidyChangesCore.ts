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
const ALLOWED_ROOTS = [
  { prefix: '.cindy/memory', segments: ['.cindy', 'memory'] as const },
  { prefix: '.agents/skills', segments: ['.agents', 'skills'] as const },
] as const;
const RUN_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const BRIEF_LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const BRIEF_LOCK_BACKOFF_MS = [10, 20, 40, 80, 160];
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;

export type TidyChangeStatus = 'recorded' | 'unavailable';
export type TidyFileChangeStatus = 'added' | 'modified' | 'deleted';

export type TidyUndoSkipReason =
  | 'modified-after-tidy'
  | 'missing-after-tidy'
  | 'exists-after-delete'
  | 'symlink'
  | 'invalid-path'
  | 'too-large'
  | 'concurrent-activity'
  | 'bot-missing'
  | 'workspace-missing'
  | 'write-failed';

export type TidyUndoBlockedReason =
  | 'bot-missing'
  | 'workspace-missing'
  | 'concurrent-activity'
  | 'too-large'
  | 'tidy-running'
  | 'undo-running';

export interface TidyFileChangeRecord {
  relativePath: string;
  status: TidyFileChangeStatus;
  beforeContent?: string;
  afterContent?: string;
  tooLarge?: boolean;
  undoable: boolean;
}

export interface TidyBotChangeRecord {
  botId: string;
  displayName: string;
  workspace: string;
  concurrentActivity: boolean;
  files: TidyFileChangeRecord[];
}

export interface TidyBotChangeView {
  botId: string;
  displayName: string;
  concurrentActivity: boolean;
  files: TidyFileChangeRecord[];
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
  | { kind: 'text'; content: string }
  | { kind: 'too-large'; size: bigint; mtimeNs: bigint };

export type TeammateSnapshotMap = Map<string, Map<string, FileSnapshotEntry>>;

export type CaptureSnapshotResult =
  | { ok: true; bots: TeammateSnapshotMap }
  | { ok: false };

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
  'concurrent-activity',
  'bot-missing',
  'workspace-missing',
  'write-failed',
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
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isInsideDir(baseReal: string, candidateReal: string): boolean {
  const base = process.platform === 'win32' ? baseReal.toLowerCase() : baseReal;
  const target = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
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

function decodeUtf8Strict(buffer: Buffer): string | null {
  if (buffer.includes(0)) return null;
  try {
    return UTF8_DECODER.decode(buffer);
  } catch {
    return null;
  }
}

async function readTextSnapshotEntry(fullPath: string): Promise<FileSnapshotEntry | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(fullPath, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isMissingError(error) || isSymlinkError(error)) return null;
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return null;
    if (stat.size > BigInt(TIDY_CHANGE_MAX_FILE_BYTES)) {
      const probe = Buffer.alloc(BINARY_PROBE_BYTES);
      const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
      if (probe.subarray(0, bytesRead).includes(0)) return null;
      return { kind: 'too-large', size: stat.size, mtimeNs: stat.mtimeNs };
    }
    const contentBuf = await handle.readFile();
    const text = decodeUtf8Strict(contentBuf);
    if (text === null) return null;
    return { kind: 'text', content: text };
  } finally {
    await handle.close();
  }
}

async function verifyUnlinkedDirectoryChain(workspace: string, segments: readonly string[]): Promise<string | null> {
  let current = workspace;
  for (const seg of segments) {
    current = path.join(current, seg);
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(current, { bigint: true });
    } catch (error) {
      if (isMissingError(error)) return null;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  }
  return current;
}

async function captureRootFiles(
  workspace: string,
  workspaceReal: string,
  root: (typeof ALLOWED_ROOTS)[number],
  out: Map<string, FileSnapshotEntry>,
  assertCurrent?: () => void,
): Promise<void> {
  assertCurrent?.();
  const rootDir = await verifyUnlinkedDirectoryChain(workspace, root.segments);
  if (!rootDir) return;
  const rootReal = await fs.realpath(rootDir).catch((error) => {
    if (isMissingError(error)) return null;
    throw error;
  });
  if (!rootReal || !isInsideDir(workspaceReal, rootReal)) return;

  const queue: Array<[string, string]> = [[rootDir, root.prefix]];
  let visited = 0;
  for (let i = 0; i < queue.length && visited < WALK_ENTRY_BUDGET; i += 1) {
    assertCurrent?.();
    const [dir, relPrefix] = queue[i]!;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (isMissingError(error)) return [];
      throw error;
    });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++visited > WALK_ENTRY_BUDGET) break;
      if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name) || entry.name.endsWith('.pyc')) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = `${relPrefix}/${entry.name}`;
      if (!isAllowedTidyRelativePath(relPath)) continue;
      if (entry.isDirectory()) {
        const dirStat = await fs.lstat(fullPath, { bigint: true }).catch(() => null);
        if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
          queue.push([fullPath, relPath]);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (out.size >= TIDY_CHANGE_MAX_FILES_PER_BOT) break;
      const snapshot = await readTextSnapshotEntry(fullPath);
      if (snapshot) out.set(relPath, snapshot);
    }
  }
}

export async function captureTeammatesTidySnapshot(
  candidates: readonly TidySnapshotCandidate[],
  assertCurrent?: () => void,
): Promise<CaptureSnapshotResult> {
  const bots: TeammateSnapshotMap = new Map();
  try {
    for (const candidate of candidates) {
      assertCurrent?.();
      let wsStat: BigIntStats;
      try {
        wsStat = await fs.lstat(candidate.workspace, { bigint: true });
      } catch (error) {
        if (isMissingError(error)) {
          bots.set(candidate.botId, new Map());
          continue;
        }
        throw error;
      }
      if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
        return { ok: false };
      }
      const workspaceReal = await fs.realpath(candidate.workspace);
      const files = new Map<string, FileSnapshotEntry>();
      for (const root of ALLOWED_ROOTS) {
        await captureRootFiles(candidate.workspace, workspaceReal, root, files, assertCurrent);
      }
      bots.set(candidate.botId, files);
    }
    assertCurrent?.();
    return { ok: true, bots };
  } catch (error) {
    if (isAbortError(error)) throw error;
    return { ok: false };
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
    const beforeFiles = input.before.get(candidate.botId) ?? new Map<string, FileSnapshotEntry>();
    const afterFiles = input.after.get(candidate.botId) ?? new Map<string, FileSnapshotEntry>();
    const allPaths = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].sort((a, b) => a.localeCompare(b));
    const concurrentActivity = input.concurrentByBot.get(candidate.botId) ?? true;
    const files: TidyFileChangeRecord[] = [];

    for (const relativePath of allPaths) {
      if (!isAllowedTidyRelativePath(relativePath)) continue;
      const beforeEntry = beforeFiles.get(relativePath);
      const afterEntry = afterFiles.get(relativePath);
      if (sameSnapshotEntry(beforeEntry, afterEntry)) continue;

      const status: TidyFileChangeStatus = !beforeEntry ? 'added' : !afterEntry ? 'deleted' : 'modified';
      const entryTooLarge = beforeEntry?.kind === 'too-large' || afterEntry?.kind === 'too-large';
      if (entryTooLarge) {
        files.push({ relativePath, status, tooLarge: true, undoable: false });
        changedFileCount += 1;
        continue;
      }

      const beforeContent = beforeEntry?.kind === 'text' ? beforeEntry.content : undefined;
      const afterContent = afterEntry?.kind === 'text' ? afterEntry.content : undefined;
      const deltaBytes =
        (beforeContent !== undefined ? Buffer.byteLength(beforeContent, 'utf8') : 0)
        + (afterContent !== undefined ? Buffer.byteLength(afterContent, 'utf8') : 0);

      if (storedBytes + deltaBytes > TIDY_CHANGE_MAX_RUN_BYTES) {
        files.push({ relativePath, status, tooLarge: true, undoable: false });
        changedFileCount += 1;
        continue;
      }

      storedBytes += deltaBytes;
      const undoable = !concurrentActivity;
      files.push({
        relativePath,
        status,
        ...(beforeContent !== undefined ? { beforeContent } : {}),
        ...(afterContent !== undefined ? { afterContent } : {}),
        undoable,
      });
      changedFileCount += 1;
      if (undoable) undoableFileCount += 1;
    }

    if (files.length > 0) {
      bots.push({
        botId: candidate.botId,
        displayName: candidate.displayName,
        workspace: candidate.workspace,
        concurrentActivity,
        files,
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

async function writeFileAtomicNoFollow(target: string, content: string, beforeReplace?: () => Promise<void> | void): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await beforeReplace?.();
  await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  try {
    await renameRetryingBriefLocks(tmp, target, beforeReplace);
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
  await fs.mkdir(dir, { recursive: true });
  const file = tidyChangeDetailPath(ownerRoot, detail.runId);
  await writeFileAtomicNoFollow(file, `${JSON.stringify(detail, null, 2)}\n`, assertCurrent);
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
  const { relativePath, status, beforeContent, afterContent, tooLarge, undoable } = value as Record<string, unknown>;
  if (typeof relativePath !== 'string' || !relativePath) return null;
  if (requireAllowedPath && !isAllowedTidyRelativePath(relativePath)) return null;
  if (status !== 'added' && status !== 'modified' && status !== 'deleted') return null;
  const isTooLarge = tooLarge === true;
  if (!isTooLarge) {
    if ((status === 'modified' || status === 'deleted') && typeof beforeContent !== 'string') return null;
    if ((status === 'added' || status === 'modified') && typeof afterContent !== 'string') return null;
  }
  return {
    relativePath,
    status,
    ...(typeof beforeContent === 'string' && !isTooLarge ? { beforeContent } : {}),
    ...(typeof afterContent === 'string' && !isTooLarge ? { afterContent } : {}),
    ...(isTooLarge ? { tooLarge: true } : {}),
    undoable: !isTooLarge && undoable === true,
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
    const { botId, displayName, workspace, concurrentActivity, files } = bot as Record<string, unknown>;
    if (typeof botId !== 'string' || !botId) return null;
    if (typeof displayName !== 'string') return null;
    if (typeof workspace !== 'string' || !workspace) return null;
    if (typeof concurrentActivity !== 'boolean') return null;
    if (!Array.isArray(files)) return null;
    const parsedFiles: TidyFileChangeRecord[] = [];
    for (const file of files) {
      const parsedFile = parseFileChangeRecord(file, requireAllowedPath);
      if (parsedFile) {
        parsedFiles.push({
          ...parsedFile,
          undoable: parsedFile.undoable && !concurrentActivity,
        });
      }
    }
    if (parsedFiles.length > 0) {
      parsedBots.push({ botId, displayName, workspace, concurrentActivity, files: parsedFiles });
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
): Promise<TidyRunChangeDetail | null> {
  if (!isValidTidyRunId(runId)) return null;
  assertCurrent?.();
  const file = tidyChangeDetailPath(ownerRoot, runId);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isMissingError(error) || isSymlinkError(error)) return null;
    throw error;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return null;
    const raw = await handle.readFile({ encoding: 'utf8' });
    assertCurrent?.();
    const parsed: unknown = JSON.parse(raw);
    return parseDetailPayload(parsed, runId, requireAllowedPath);
  } catch (error) {
    if (isAbortError(error)) throw error;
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
      files,
    })),
    ...(detail.undo ? { undo: detail.undo } : {}),
  };
}

export async function readTidyRunChangeDetailView(
  ownerRoot: string,
  runId: string,
  assertCurrent?: () => void,
): Promise<TidyRunChangeDetailView | null> {
  const detail = await readDetailFile(ownerRoot, runId, true, assertCurrent);
  return detail ? toTidyRunChangeDetailView(detail) : null;
}

async function inspectSafeTargetParent(
  workspace: string,
  workspaceReal: string,
  relativePath: string,
  createMissing: boolean,
  assertCurrent?: () => void,
): Promise<{ ok: true; targetPath: string; rootDir: string } | { ok: false; reason: 'symlink' | 'invalid-path' | 'missing-after-tidy' | 'write-failed' }> {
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
      if (!isMissingError(error)) return { ok: false, reason: 'write-failed' };
    }
    if (!stat) {
      if (!createMissing) return { ok: false, reason: 'missing-after-tidy' };
      try {
        await fs.mkdir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          return { ok: false, reason: 'write-failed' };
        }
      }
      stat = await fs.lstat(current, { bigint: true }).catch(() => null);
      if (!stat) return { ok: false, reason: 'write-failed' };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!stat.isDirectory()) return { ok: false, reason: 'symlink' };
  }

  const parentReal = await fs.realpath(current).catch(() => null);
  if (!parentReal || !isInsideDir(workspaceReal, parentReal)) {
    return { ok: false, reason: 'symlink' };
  }

  const targetPath = path.join(current, segments[segments.length - 1]!);
  return { ok: true, targetPath, rootDir };
}

async function readCurrentFileExact(targetPath: string): Promise<
  | { ok: true; content: string; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }
  | { ok: false; reason: 'missing-after-tidy' | 'symlink' | 'modified-after-tidy' }
> {
  let stat: BigIntStats;
  try {
    stat = await fs.lstat(targetPath, { bigint: true });
  } catch (error) {
    if (isMissingError(error)) return { ok: false, reason: 'missing-after-tidy' };
    return { ok: false, reason: 'symlink' };
  }
  if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  if (!stat.isFile()) return { ok: false, reason: 'modified-after-tidy' };

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(targetPath, constants.O_RDONLY | NOFOLLOW_FLAG);
  } catch (error) {
    if (isMissingError(error)) return { ok: false, reason: 'missing-after-tidy' };
    if (isSymlinkError(error)) return { ok: false, reason: 'symlink' };
    return { ok: false, reason: 'modified-after-tidy' };
  }
  try {
    const fstat = await handle.stat({ bigint: true });
    if (!fstat.isFile() || fstat.dev !== stat.dev || fstat.ino !== stat.ino) {
      return { ok: false, reason: 'modified-after-tidy' };
    }
    const content = await handle.readFile({ encoding: 'utf8' });
    return { ok: true, content, dev: fstat.dev, ino: fstat.ino, size: fstat.size, mtimeNs: fstat.mtimeNs };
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

export async function undoTidyRunChanges(input: {
  ownerRoot: string;
  runId: string;
  liveTeammates: readonly TidySnapshotCandidate[];
  assertCurrent: () => void;
  now: () => number;
}): Promise<TidyRunUndoResult> {
  const { ownerRoot, runId, liveTeammates, assertCurrent, now } = input;
  const detail = await readDetailFile(ownerRoot, runId, false, assertCurrent);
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
  const undoableFiles = allFiles.filter(({ bot, file }) => !bot.concurrentActivity && file.undoable);
  if (undoableFiles.length === 0) {
    const blockedReason: TidyUndoBlockedReason = detail.bots.some((bot) => bot.concurrentActivity)
      ? 'concurrent-activity'
      : 'too-large';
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

    const liveBot = liveById.get(bot.botId);
    if (!liveBot) {
      for (const file of bot.files) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: file.tooLarge ? 'too-large' : 'bot-missing',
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
          reason: file.tooLarge ? 'too-large' : 'workspace-missing',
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
          reason: file.tooLarge ? 'too-large' : wsReason,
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
          reason: file.tooLarge ? 'too-large' : 'workspace-missing',
        });
      }
      continue;
    }

    for (const file of bot.files) {
      assertCurrent();
      if (!file.undoable) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: file.tooLarge ? 'too-large' : 'concurrent-activity',
        });
        continue;
      }

      if (!isAllowedTidyRelativePath(file.relativePath)) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'invalid-path',
        });
        continue;
      }

      const parentCheck = await inspectSafeTargetParent(
        liveBot.workspace,
        workspaceReal,
        file.relativePath,
        file.status === 'deleted',
        assertCurrent,
      );
      if (!parentCheck.ok) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: parentCheck.reason,
        });
        continue;
      }

      const { targetPath, rootDir } = parentCheck;

      if (file.status === 'modified') {
        const current = await readCurrentFileExact(targetPath);
        if (!current.ok) {
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: current.reason,
          });
          continue;
        }
        if (current.content !== file.afterContent) {
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: 'modified-after-tidy',
          });
          continue;
        }
        try {
          await writeFileAtomicNoFollow(targetPath, file.beforeContent ?? '', async () => {
            assertCurrent();
            const recheck = await fs.lstat(targetPath, { bigint: true });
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
          });
          restoredCount += 1;
        } catch (error) {
          if (isAbortError(error)) throw error;
          const skipReason = (error as { tidySkipReason?: TidyUndoSkipReason } | null)?.tidySkipReason ?? 'write-failed';
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: skipReason,
          });
        }
        continue;
      }

      if (file.status === 'added') {
        const current = await readCurrentFileExact(targetPath);
        if (!current.ok) {
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: current.reason,
          });
          continue;
        }
        if (current.content !== file.afterContent) {
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: 'modified-after-tidy',
          });
          continue;
        }
        try {
          assertCurrent();
          const recheck = await fs.lstat(targetPath, { bigint: true });
          if (
            recheck.isSymbolicLink()
            || !recheck.isFile()
            || recheck.dev !== current.dev
            || recheck.ino !== current.ino
            || recheck.size !== current.size
            || recheck.mtimeNs !== current.mtimeNs
          ) {
            skippedFiles.push({
              botId: bot.botId,
              displayName: bot.displayName,
              relativePath: file.relativePath,
              reason: recheck.isSymbolicLink() ? 'symlink' : 'modified-after-tidy',
            });
            continue;
          }
          await fs.unlink(targetPath);
          await removeEmptyDirsUpToRoot(path.dirname(targetPath), rootDir, assertCurrent);
          restoredCount += 1;
        } catch (error) {
          if (isAbortError(error)) throw error;
          skippedFiles.push({
            botId: bot.botId,
            displayName: bot.displayName,
            relativePath: file.relativePath,
            reason: 'write-failed',
          });
        }
        continue;
      }

      const existing = await fs.lstat(targetPath, { bigint: true }).catch((error) => {
        if (isMissingError(error)) return null;
        return 'error' as const;
      });
      if (existing === 'error') {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: 'write-failed',
        });
        continue;
      }
      if (existing !== null) {
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: existing.isSymbolicLink() ? 'symlink' : 'exists-after-delete',
        });
        continue;
      }
      try {
        assertCurrent();
        await fs.writeFile(targetPath, file.beforeContent ?? '', { encoding: 'utf8', flag: 'wx' });
        restoredCount += 1;
      } catch (error) {
        if (isAbortError(error)) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        skippedFiles.push({
          botId: bot.botId,
          displayName: bot.displayName,
          relativePath: file.relativePath,
          reason: code === 'EEXIST' ? 'exists-after-delete' : 'write-failed',
        });
      }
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
    .filter((r) => r !== 'concurrent-activity' && r !== 'too-large');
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
