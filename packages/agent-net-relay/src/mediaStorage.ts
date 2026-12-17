import { createReadStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import type { DirectMediaRequest } from '@cindy/agent-net-protocol';

export interface RelayMediaStorage {
  length(id: string): Promise<number>;
  append(id: string, offset: number, data: Uint8Array): Promise<number>;
  read(id: string, start: number, end: number): Promise<Readable>;
  remove(id: string): Promise<void>;
  direct?: RelayDirectMedia;
}
export const DIRECT_GRANT_MAX_MS = 10 * 60_000;
export interface RelayDirectMedia {
  append(id: string, offset: number, size: number, contentMd5: string): Promise<DirectMediaRequest>;
  read(id: string): Promise<DirectMediaRequest>;
  appendAccelerate?(id: string, offset: number, size: number, contentMd5: string): Promise<DirectMediaRequest | undefined>;
  readAccelerate?(id: string): Promise<DirectMediaRequest | undefined>;
}
export class RelayMediaStorageError extends Error {
  constructor(readonly code: 'MEDIA_OFFSET_MISMATCH' | 'MEDIA_DATA_MISSING') { super(code); }
}
export class RelayMediaStorageUnavailableError extends Error {
  constructor(readonly reason: unknown) { super('MEDIA_STORAGE_UNAVAILABLE'); }
}
export function guardMediaStorage(storage: RelayMediaStorage): RelayMediaStorage {
  const guard = <A extends unknown[], R>(call: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    try { return await call(...args); } catch (error) {
      if (error instanceof RelayMediaStorageError || error instanceof RelayMediaStorageUnavailableError) throw error;
      throw new RelayMediaStorageUnavailableError(error);
    }
  };
  const direct = storage.direct;
  return {
    length: guard(id => storage.length(id)), append: guard((id, offset, data) => storage.append(id, offset, data)),
    read: guard((id, start, end) => storage.read(id, start, end)), remove: guard(id => storage.remove(id)),
    ...(direct ? {
      direct: {
        append: guard((id, offset, size, md5) => direct.append(id, offset, size, md5)),
        read: guard(id => direct.read(id)),
        ...(direct.appendAccelerate ? { appendAccelerate: guard((id, offset, size, md5) => direct.appendAccelerate!(id, offset, size, md5)) } : {}),
        ...(direct.readAccelerate ? { readAccelerate: guard(id => direct.readAccelerate!(id)) } : {}),
      },
    } : {}),
  };
}

export async function createLocalMediaStorage(dir: string): Promise<RelayMediaStorage> {
  if (!path.isAbsolute(dir)) throw new Error('MEDIA_DIR_MUST_BE_ABSOLUTE');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = (id: string) => path.join(dir, id);
  return {
    async length(id) {
      try { return (await stat(file(id))).size; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error; }
    },
    async append(id, offset, data) {
      const handle = await open(file(id), 'r+').catch((error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' && offset === 0 ? open(file(id), 'wx+', 0o600) : Promise.reject(error));
      try {
        if ((await handle.stat()).size < offset) throw new RelayMediaStorageError('MEDIA_DATA_MISSING');
        await handle.truncate(offset);
        let written = 0;
        while (written < data.length) written += (await handle.write(data, written, data.length - written, offset + written)).bytesWritten;
        await handle.sync();
        return offset + data.length;
      } finally { await handle.close(); }
    },
    async read(id, start, end) { return createReadStream(file(id), { start, end }); },
    async remove(id) { await rm(file(id), { force: true }); },
  };
}
