import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions.js';
import { createLogger } from '../logger.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const transferIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxAgeMs = 24 * 60 * 60 * 1000;
const log = createLogger('media-handover');

export interface SessionImageTransfer {
  sessionId: string;
  transferId: string;
  digest: string;
  ext: string;
  mimeType: string;
  name: string;
}

async function transferDirectory(profileDir: string, create: boolean) {
  const directory = path.join(await fs.realpath(profileDir), 'media-handover');
  if (create) {
    try { await fs.mkdir(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const stat = await fs.lstat(directory, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory() || await fs.realpath(directory) !== directory) {
    throwIpcError('PRECONDITION_FAILED', 'Image transfer directory unavailable');
  }
  return { path: directory, stat };
}

type TransferDirectory = Awaited<ReturnType<typeof transferDirectory>>;

function canCleanDirectory(stat: BigIntStats) {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if (process.platform === 'win32') return true;
  const uid = process.getuid?.();
  return uid !== undefined && stat.uid === BigInt(uid) && (stat.mode & 0o7077n) === 0n;
}

function sameIdentity(first: BigIntStats, second: BigIntStats) {
  return first.ino !== 0n && first.ino === second.ino && first.dev === second.dev;
}

async function removeTransfer(directory: TransferDirectory, file: string, expected: BigIntStats, kind: 'created' | 'expired') {
  try {
    const parent = await fs.lstat(directory.path, { bigint: true });
    if (!canCleanDirectory(parent) || !sameIdentity(directory.stat, parent)) {
      log.warn('Image transfer directory changed; cleanup deferred');
      return false;
    }
  } catch {
    log.warn('Image transfer directory unavailable; cleanup deferred');
    return false;
  }
  try {
    const current = await fs.lstat(file, { bigint: true });
    if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1n && sameIdentity(expected, current)
      && (kind === 'created' || (expected.size === current.size && expected.mtimeNs === current.mtimeNs))) {
      await fs.unlink(file);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('Image transfer cleanup deferred');
  }
  return true;
}

export async function cleanExpiredSessionImageTransfers(
  profileDir: string,
  options?: { signal?: AbortSignal },
) {
  const signal = options?.signal;
  if (signal?.aborted) return;
  let directory: TransferDirectory;
  try { directory = await transferDirectory(profileDir, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('Image transfer directory unavailable; cleanup deferred');
    return;
  }
  if (signal?.aborted) return;
  if (!canCleanDirectory(directory.stat) || directory.stat.ino === 0n) {
    log.warn('Cannot confirm private image transfer directory; cleanup deferred');
    return;
  }
  const cutoff = BigInt(Date.now() - maxAgeMs);
  for await (const entry of await fs.opendir(directory.path)) {
    if (signal?.aborted) break;
    if (entry.isSymbolicLink() || !entry.isFile() || !transferIdPattern.test(entry.name)) continue;
    const file = path.join(directory.path, entry.name);
    try {
      const stat = await fs.lstat(file, { bigint: true });
      if (signal?.aborted) break;
      if (!stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1n && stat.mtimeMs < cutoff
        && !await removeTransfer(directory, file, stat, 'expired')) return;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export async function withSessionImageTransfer<T>(profileDir: string, image: { buffer: Buffer; mimeType: string; name: string; ext: string },
  sessionId: string, invoke: (transfer: SessionImageTransfer) => Promise<T>,
  bind?: (transfer: SessionImageTransfer) => string): Promise<T> {
  const transferId = randomUUID();
  const digest = createHash('sha256').update(image.buffer).digest('hex');
  const transfer = { sessionId, transferId, digest, name: image.name, ext: image.ext, mimeType: image.mimeType };
  const filename = bind ? bind(transfer) : transferId;
  if (!transferIdPattern.test(filename)) throwIpcError('INVALID_PARAMS', 'Invalid transfer identity');
  const directory = await transferDirectory(profileDir, true);
  const file = path.join(directory.path, filename);
  const handle = await fs.open(file, 'wx', 0o600);
  let created: BigIntStats | undefined;
  try {
    created = await handle.stat({ bigint: true });
    await handle.writeFile(image.buffer);
    return await invoke(transfer);
  } finally {
    try {
      if (created) await removeTransfer(directory, file, created, 'created');
    } finally { await handle.close(); }
  }
}

export async function readSessionImageTransfer(profileDir: string, transfer: SessionImageTransfer): Promise<Buffer> {
  if (!transferIdPattern.test(transfer.transferId)) throwIpcError('INVALID_PARAMS', 'Invalid image transfer');
  let directory: TransferDirectory;
  try { directory = await transferDirectory(profileDir, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throwIpcError('PRECONDITION_FAILED', 'Image transfer unavailable');
    throw error;
  }
  const bytes = await readBoundedFileNoFollow(path.join(directory.path, transfer.transferId), REMOTE_IMAGE_MAX_BYTES, {
    nonBlocking: true, rejectHardLinks: true, containWithin: directory.path,
  });
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== transfer.digest) {
    throwIpcError('PRECONDITION_FAILED', 'Image transfer changed');
  }
  return bytes;
}
