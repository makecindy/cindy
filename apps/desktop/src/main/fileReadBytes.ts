import * as nodePath from 'node:path';

import { throwIpcError } from './utils/ipcValidate.js';

export const READ_FILE_BYTES_CAP = 30 * 1024 * 1024;

export interface FileIdentityStat {
  dev: bigint;
  ino: bigint;
  size: bigint;
  isFile(): boolean;
}

export interface FileHandleLike {
  stat: () => Promise<FileIdentityStat>;
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<{ bytesRead: number }>;
  close: () => Promise<void>;
}

export interface ReadFileBytesDeps {
  isPathAllowed: (filePath: string) => boolean;
  realpath: (filePath: string) => Promise<string>;
  stat: (filePath: string) => Promise<FileIdentityStat>;
  open: (filePath: string) => Promise<FileHandleLike>;
}

function isSameFileObject(expected: FileIdentityStat, actual: FileIdentityStat): boolean {
  return expected.ino !== 0n && expected.dev === actual.dev && expected.ino === actual.ino;
}

export async function readFileBytesForPreview(
  params: unknown,
  deps: ReadFileBytesDeps,
): Promise<{ bytes: Uint8Array; size: number }> {
  if (typeof params !== 'object' || params === null) {
    throwIpcError('INVALID_PARAMS', 'params must be an object');
  }
  const { filePath, maxSize: rawMaxSize } = params as { filePath?: unknown; maxSize?: unknown };

  const requested = Number(rawMaxSize);
  const maxSize =
    Number.isFinite(requested) && requested > 0
      ? Math.min(requested, READ_FILE_BYTES_CAP)
      : READ_FILE_BYTES_CAP;

  if (typeof filePath !== 'string' || !nodePath.isAbsolute(filePath)) {
    throwIpcError('INVALID_PARAMS', 'filePath must be an absolute path');
  }
  if (!deps.isPathAllowed(filePath)) {
    throwIpcError('PERMISSION_DENIED', 'path is not allowed');
  }

  const realPath = await deps
    .realpath(filePath)
    .catch(() => throwIpcError('NOT_FOUND', 'file not found'));
  if (!deps.isPathAllowed(realPath)) {
    throwIpcError('PERMISSION_DENIED', 'path is not allowed');
  }

  const expected = await deps
    .stat(realPath)
    .catch(() => throwIpcError('NOT_FOUND', 'file not found'));

  const handle = await deps
    .open(realPath)
    .catch(() => throwIpcError('NOT_FOUND', 'file not found'));
  try {
    const st = await handle.stat().catch(() => throwIpcError('INTERNAL', 'failed to stat file'));
    if (!st.isFile()) {
      throwIpcError('INVALID_PARAMS', 'not a regular file');
    }
    if (!isSameFileObject(expected, st)) {
      throwIpcError('PRECONDITION_FAILED', 'file changed during read');
    }
    const size = Number(st.size);
    if (size > maxSize) {
      throwIpcError('PRECONDITION_FAILED', 'file exceeds the preview size limit');
    }
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle
        .read(buffer, offset, size - offset, offset)
        .catch(() => throwIpcError('INTERNAL', 'failed to read file'));
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const bytes = new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + offset));
    return { bytes, size: offset };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
