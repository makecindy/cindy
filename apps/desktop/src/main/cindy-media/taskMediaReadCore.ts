import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { and, eq, sql } from 'drizzle-orm';

import { messages } from '../localDb/schema';
import { sessionCanRead, type LedgerDb } from './ledger';

export const TASK_MEDIA_WRITE_MAX_BYTES = 64 * 1024 * 1024;
export const TASK_MEDIA_ARRIVAL_WAIT_MS = 15_000;
const TASK_MEDIA_POLL_MS = 250;

export interface TaskMediaReadPorts {
  parseBlobUrl(url: string): { hash: string; ext: string } | null;
  sessionHasMedia(sessionId: string, url: string, hash: string): Promise<boolean>;
  openBlobFile(url: string): Promise<{ file: FileHandle; totalSize: number; mimeType: string }>;
  delay?(ms: number, signal?: AbortSignal): Promise<void>;
  now?(): number;
}

export async function sessionHoldsTaskMedia(db: LedgerDb, sessionId: string, url: string, hash: string): Promise<boolean> {
  if (await sessionCanRead(hash, sessionId, db)) return true;
  const rows = await db
    .select({ one: sql`1` })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), sql`instr(${messages.content}, ${url}) > 0`))
    .limit(1)
    .all();
  return rows.length > 0;
}

export interface TaskMediaReadOptions {
  waitMs?: number;
  pollMs?: number;
  maxBytes?: number;
}

export function createTaskMediaReader(ports: TaskMediaReadPorts, options: TaskMediaReadOptions = {}) {
  const waitMs = options.waitMs ?? TASK_MEDIA_ARRIVAL_WAIT_MS;
  const pollMs = options.pollMs ?? TASK_MEDIA_POLL_MS;
  const maxBytes = options.maxBytes ?? TASK_MEDIA_WRITE_MAX_BYTES;
  const delay = ports.delay ?? ((ms: number, signal?: AbortSignal) => sleep(ms, undefined, { signal }));
  const now = ports.now ?? Date.now;

  return async function readTaskMedia(
    sessionId: string,
    url: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; mimeType: string }> {
    const parsed = ports.parseBlobUrl(url);
    if (!parsed) throw new Error(`${url} is not a cindy-media://blobs/ address.`);
    const deadline = now() + waitMs;
    while (!(await ports.sessionHasMedia(sessionId, url, parsed.hash))) {
      signal?.throwIfAborted();
      if (now() >= deadline) throw new Error(`${url} is not media of this task.`);
      await delay(pollMs, signal);
    }
    let opened: Awaited<ReturnType<TaskMediaReadPorts['openBlobFile']>>;
    try {
      opened = await ports.openBlobFile(url);
    } catch {
      throw new Error(`${url} is no longer stored on this computer.`);
    }
    try {
      if (opened.totalSize > maxBytes) {
        throw new Error(`${url} is larger than ${Math.floor(maxBytes / (1024 * 1024))} MiB and cannot be written.`);
      }
      const bytes = await opened.file.readFile();
      if (bytes.byteLength > maxBytes || createHash('sha256').update(bytes).digest('hex') !== parsed.hash) {
        throw new Error(`${url} could not be read intact.`);
      }
      return { bytes, mimeType: opened.mimeType };
    } finally {
      await opened.file.close();
    }
  };
}
