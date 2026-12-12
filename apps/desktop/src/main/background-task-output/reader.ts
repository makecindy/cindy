import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import {
  BACKGROUND_TASK_OUTPUT_EXTENSION,
  BACKGROUND_TASK_OUTPUT_TAIL_MAX_BYTES,
  type BackgroundTaskOutputTailResult,
} from '../../shared/backgroundTaskOutput.js';
import { buildSystemPathBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';

const SYSTEM_PATH_BLOCKLIST = buildSystemPathBlocklist();
const OPEN_NO_FOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);

function isAllowedOutputPath(filePath: string): boolean {
  return (
    path.isAbsolute(filePath) &&
    path.extname(filePath) === BACKGROUND_TASK_OUTPUT_EXTENSION &&
    isPathAllowedAgainst(filePath, SYSTEM_PATH_BLOCKLIST)
  );
}

function missingOr(error: unknown, fallback: 'forbidden' | 'read_failed') {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? ('not_found' as const) : fallback;
}

export async function readBackgroundTaskOutputTail(
  filePath: unknown,
  maxBytes = BACKGROUND_TASK_OUTPUT_TAIL_MAX_BYTES,
): Promise<BackgroundTaskOutputTailResult> {
  if (typeof filePath !== 'string' || !isAllowedOutputPath(filePath)) {
    return { ok: false, reason: 'forbidden' };
  }
  let realPath: string;
  let handle: fs.FileHandle;
  let expected: { dev: bigint; ino: bigint };
  try {
    realPath = await fs.realpath(filePath);
    if (!isAllowedOutputPath(realPath)) return { ok: false, reason: 'forbidden' };
    expected = await fs.stat(realPath, { bigint: true });
  } catch (error) {
    return { ok: false, reason: missingOr(error, 'read_failed') };
  }
  try {
    handle = await fs.open(realPath, OPEN_NO_FOLLOW);
  } catch (error) {
    return { ok: false, reason: missingOr(error, 'forbidden') };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      expected.ino === 0n ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino
    ) {
      return { ok: false, reason: 'forbidden' };
    }
    const size = Number(stat.size);
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } =
      length > 0 ? await handle.read(buffer, 0, length, start) : { bytesRead: 0 };
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    const truncated = start > 0;
    if (truncated) {
      const firstNewline = text.indexOf('\n');
      const rest = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
      text = rest.trim() ? rest : text.replace(/^\uFFFD+/, '');
    }
    const ageMs = Math.max(0, Date.now() - Number(stat.mtimeMs));
    return { ok: true, text, size, ageMs, truncated };
  } catch {
    return { ok: false, reason: 'read_failed' };
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface BackgroundTaskOutputSource {
  listBackgroundTasks(): ReadonlyArray<{ taskId: string; outputFile?: string }>;
  findBackgroundTaskOutputFile?(taskId: string): string | undefined;
}

export async function readSessionBackgroundTaskOutputTail(
  source: BackgroundTaskOutputSource | undefined,
  taskId: unknown,
): Promise<BackgroundTaskOutputTailResult> {
  if (typeof taskId !== 'string' || !taskId) return { ok: false, reason: 'forbidden' };
  const outputFile =
    source?.findBackgroundTaskOutputFile?.(taskId) ??
    source?.listBackgroundTasks().find((task) => task.taskId === taskId)?.outputFile;
  if (!outputFile) return { ok: false, reason: 'unavailable' };
  return readBackgroundTaskOutputTail(outputFile);
}
