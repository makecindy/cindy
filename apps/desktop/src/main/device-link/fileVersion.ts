import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { FILE_INLINE_MAX_BYTES } from '@cindy/device-link';

function fileVersion(absPath: string, stat: Stats, sourceVersion?: string, bytes?: Buffer): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        sourceVersion !== undefined
          ? [sourceVersion, stat.size]
          : [absPath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs],
      ),
    )
    .update(bytes ?? Buffer.alloc(0))
    .digest('hex');
}

export async function readFileBytes(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) throw new Error('FILE_PEER_CHANGED');
    offset += bytesRead;
  }
  return bytes;
}

export async function readFileVersion(
  file: FileHandle, absPath: string, stat: Stats, sourceVersion?: string,
): Promise<{ version: string; bytes?: Buffer }> {
  let bytes: Buffer | undefined;
  if (sourceVersion === undefined && stat.size <= FILE_INLINE_MAX_BYTES) {
    bytes = await readFileBytes(file, stat.size);
    const after = await file.stat();
    if (fileVersion(absPath, stat) !== fileVersion(absPath, after))
      throw new Error('FILE_PEER_CHANGED');
  }
  return { version: fileVersion(absPath, stat, sourceVersion, bytes), bytes };
}
