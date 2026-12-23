import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  CHUNK_TRANSFER_VERSION, chunkAt, chunkCount, chunkProbePart, parseChunkJournal, reusableChunkReceipts,
  runChunkWindow,
  type AdaptiveWindow, type ChunkJournal, type ChunkProbePart, type ChunkReceipt,
  type MigrationFile, type MigrationFileRef,
} from '@cindy/device-link';
import { assertDiskCapacity } from './resources';

export interface PartResume {
  journal: string;
  probe?: (parts: ChunkProbePart[], signal?: AbortSignal) => Promise<Set<string>>;
  window?: AdaptiveWindow;
  onReused?: (bytes: number) => void;
  now?: () => number;
}

function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('MIGRATION_CANCELLED'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function partJournalPath(file: string): string {
  return file + '.parts.json';
}

async function readJournal(file: string): Promise<ChunkJournal | null> {
  return parseChunkJournal(await fs.readFile(file, 'utf8').catch(() => null));
}

function createJournalWriter(file: string, base: Omit<ChunkJournal, 'receipts'>) {
  let tail: Promise<void> = Promise.resolve();
  let latest: ChunkReceipt[] | null = null;
  return (receipts: ChunkReceipt[]) => {
    const queued = latest !== null;
    latest = receipts.filter(Boolean);
    if (queued) return tail;
    tail = tail.then(async () => {
      const snapshot: ChunkJournal = { ...base, receipts: latest! };
      latest = null;
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(snapshot), { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    return tail;
  };
}

async function confirmedReceipts(
  file: string,
  size: number,
  mtimeMs: number,
  maxPartBytes: number,
  resume: PartResume | undefined,
  signal?: AbortSignal,
): Promise<ChunkReceipt[]> {
  if (!resume?.probe) return [];
  signal?.throwIfAborted();
  const reusable = reusableChunkReceipts(await readJournal(resume.journal), { size, mtimeMs }, maxPartBytes);
  const candidates = reusable.flatMap((receipt) => {
    const part = chunkProbePart(receipt);
    return part ? [{ receipt, part }] : [];
  });
  if (!candidates.length) return [];
  const present = await abortable(
    resume.probe(candidates.map(({ part }) => part), signal),
    signal,
  ).catch(() => new Set<string>());
  signal?.throwIfAborted();
  return candidates.filter(({ part }) => present.has(part.ticket)).map(({ receipt }) => receipt);
}

export async function sendParts(
  file: string,
  maxPartBytes: number,
  send: (file: string) => Promise<MigrationFileRef>,
  signal?: AbortSignal,
  resume?: PartResume,
): Promise<MigrationFile> {
  const stat = await fs.stat(file);
  const size = stat.size;
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes < 1)
    throw new Error('MIGRATION_NO_SPACE');
  const confirmed = await confirmedReceipts(file, size, stat.mtimeMs, maxPartBytes, resume, signal);
  const receipts: ChunkReceipt[] = [];
  for (const receipt of confirmed) receipts[receipt.index] = receipt;
  const persist = resume
    ? createJournalWriter(resume.journal, {
        version: CHUNK_TRANSFER_VERSION,
        source: { size, mtimeMs: stat.mtimeMs },
        chunkBytes: maxPartBytes,
      })
    : undefined;
  await persist?.(receipts);
  const reusedBytes = confirmed.reduce((sum, receipt) => sum + receipt.size, 0);
  if (reusedBytes) resume?.onReused?.(reusedBytes);
  const count = chunkCount(size, maxPartBytes);
  if (count <= 1) {
    const reused = receipts[0];
    if (reused) return { ref: reused.ref, size: reused.size, sha256: reused.sha256 };
    const sent = await send(file);
    if (sent.size !== size) throw new Error('MIGRATION_WORKSPACE_CHANGED');
    receipts[0] = { index: 0, offset: 0, size, sha256: sent.sha256, ref: sent.ref };
    await persist?.(receipts);
    return sent;
  }
  const missing: number[] = [];
  for (let index = 0; index < count; index++) if (!receipts[index]) missing.push(index);
  const directory = missing.length ? await fs.mkdtemp(path.join(path.dirname(file), 'parts-')) : undefined;
  const now = resume?.now ?? Date.now;
  try {
    await runChunkWindow(missing, () => resume?.window?.current() ?? 1, async (index) => {
      const slice = chunkAt(size, maxPartBytes, index);
      await assertDiskCapacity([{ path: directory!, bytes: slice.size }]);
      const part = path.join(directory!, `part-${index}`);
      await pipeline(
        createReadStream(file, { start: slice.offset, end: slice.offset + slice.size - 1 }),
        createWriteStream(part, { flags: 'wx', mode: 0o600 }),
        { signal },
      );
      const startedAt = now();
      const sent = await send(part);
      resume?.window?.record(now() - startedAt);
      if (sent.size !== slice.size) throw new Error('MIGRATION_WORKSPACE_CHANGED');
      receipts[index] = { ...slice, sha256: sent.sha256, ref: sent.ref };
      await persist?.(receipts);
      await fs.unlink(part);
    }, () => signal?.throwIfAborted());
  } catch (error) {
    resume?.window?.fail();
    throw error;
  } finally {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
  const after = await fs.stat(file);
  if (after.size !== size || after.mtimeMs !== stat.mtimeMs) {
    if (resume) await fs.rm(resume.journal, { force: true });
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  }
  return {
    size,
    parts: receipts.map(({ ref, size: partSize, sha256 }) => ({ ref, size: partSize, sha256 })),
  };
}

export async function receiveParts(
  file: MigrationFile,
  destination: string,
  receive: (part: MigrationFileRef, destination: string) => Promise<void>,
): Promise<void> {
  if (!('parts' in file)) return receive(file, destination);
  const part = destination + '.part';
  let size = 0;
  try {
    await fs.writeFile(destination, '', { flag: 'wx', mode: 0o600 });
    for (const item of file.parts) {
      await assertDiskCapacity([
        { path: path.dirname(destination), bytes: file.size - size + item.size },
      ]);
      await receive(item, part);
      if ((await fs.stat(part)).size !== item.size) throw new Error('MIGRATION_INVALID_FILE');
      await pipeline(createReadStream(part), createWriteStream(destination, { flags: 'a' }));
      size += item.size;
      await fs.unlink(part);
    }
    if (size !== file.size) throw new Error('MIGRATION_INVALID_FILE');
  } finally {
    await fs.rm(part, { force: true });
  }
}
