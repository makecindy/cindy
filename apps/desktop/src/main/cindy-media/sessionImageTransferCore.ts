import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REMOTE_IMAGE_MAX_BYTES } from '../lightboxMediaActions.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface SessionImageTransfer {
  sessionId: string;
  transferId: string;
  digest: string;
  ext: string;
  mimeType: string;
  name: string;
}

function transferPath(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throwIpcError('INVALID_PARAMS', 'Invalid image transfer');
  }
  return path.join(os.tmpdir(), 'cindy-session-image-' + id);
}

export async function withSessionImageTransfer<T>(image: { buffer: Buffer; mimeType: string; name: string; ext: string },
  sessionId: string, invoke: (transfer: SessionImageTransfer) => Promise<T>): Promise<T> {
  const transferId = randomUUID();
  const file = transferPath(transferId);
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    try { await handle.writeFile(image.buffer); } finally { await handle.close(); }
    const digest = createHash('sha256').update(image.buffer).digest('hex');
    return await invoke({ sessionId, transferId, digest, name: image.name, ext: image.ext, mimeType: image.mimeType });
  } finally {
    await fs.unlink(file);
  }
}

export async function readSessionImageTransfer(transfer: SessionImageTransfer): Promise<Buffer> {
  const bytes = await readBoundedFileNoFollow(transferPath(transfer.transferId), REMOTE_IMAGE_MAX_BYTES, {
    nonBlocking: true, rejectHardLinks: true, containWithin: await fs.realpath(os.tmpdir()),
  });
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== transfer.digest) {
    throwIpcError('PRECONDITION_FAILED', 'Image transfer changed');
  }
  return bytes;
}
