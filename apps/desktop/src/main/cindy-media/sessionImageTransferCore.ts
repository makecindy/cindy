import { createHash, randomUUID } from 'node:crypto';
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
  if (!(await fs.lstat(directory)).isDirectory() || await fs.realpath(directory) !== directory) {
    throwIpcError('PRECONDITION_FAILED', 'Image transfer directory unavailable');
  }
  return directory;
}

async function removeTransfer(file: string) {
  try { await fs.unlink(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('Image transfer cleanup deferred'); }
}

export async function cleanExpiredSessionImageTransfers(profileDir: string) {
  let directory: string;
  try { directory = await transferDirectory(profileDir, false); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const cutoff = Date.now() - maxAgeMs;
  for await (const entry of await fs.opendir(directory)) {
    if (!entry.isFile() || !transferIdPattern.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    try {
      const stat = await fs.lstat(file);
      if (stat.isFile() && stat.nlink === 1 && stat.mtimeMs < cutoff && await fs.realpath(directory) === directory) {
        await removeTransfer(file);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

export async function withSessionImageTransfer<T>(profileDir: string, image: { buffer: Buffer; mimeType: string; name: string; ext: string },
  sessionId: string, invoke: (transfer: SessionImageTransfer) => Promise<T>): Promise<T> {
  const transferId = randomUUID();
  const directory = await transferDirectory(profileDir, true);
  const file = path.join(directory, transferId);
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    try { await handle.writeFile(image.buffer); } finally { await handle.close(); }
    const digest = createHash('sha256').update(image.buffer).digest('hex');
    return await invoke({ sessionId, transferId, digest, name: image.name, ext: image.ext, mimeType: image.mimeType });
  } finally {
    await removeTransfer(file);
  }
}

export async function readSessionImageTransfer(profileDir: string, transfer: SessionImageTransfer): Promise<Buffer> {
  if (!transferIdPattern.test(transfer.transferId)) throwIpcError('INVALID_PARAMS', 'Invalid image transfer');
  let directory: string;
  try { directory = await transferDirectory(profileDir, false); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throwIpcError('PRECONDITION_FAILED', 'Image transfer unavailable');
    throw error;
  }
  const bytes = await readBoundedFileNoFollow(path.join(directory, transfer.transferId), REMOTE_IMAGE_MAX_BYTES, {
    nonBlocking: true, rejectHardLinks: true, containWithin: directory,
  });
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== transfer.digest) {
    throwIpcError('PRECONDITION_FAILED', 'Image transfer changed');
  }
  return bytes;
}
