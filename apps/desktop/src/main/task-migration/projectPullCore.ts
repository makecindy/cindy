import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import {
  buildPeerAttachmentRef,
  FILE_PEER_MAX_BYTES,
  PROJECT_READ_BYTES,
  type MigrationFile,
  type MigrationFileRef,
} from '@cindy/device-link';

interface Range {
  file: string;
  start: number;
  size: number;
  identity: string;
}

function identity(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size <= 0n || stat.size > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error('MIGRATION_INVALID_FILE');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

async function read(handle: FileHandle, position: number, size: number) {
  const bytes = Buffer.alloc(size);
  if ((await handle.read(bytes, 0, size, position)).bytesRead !== size)
    throw new Error('MIGRATION_WORKSPACE_CHANGED');
  return bytes;
}

export function createProjectPull(directory: string) {
  const token = randomUUID();
  const ranges = new Map<string, Range>();
  const open = (file: string) => fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  async function register(file: string, check: () => void): Promise<MigrationFile> {
    check();
    const root = await fs.realpath(directory);
    const real = await fs.realpath(file);
    if (!real.startsWith(root + path.sep) || !(await fs.lstat(file, { bigint: true })).isFile())
      throw new Error('MIGRATION_INVALID_FILE');
    const handle = await open(real);
    try {
      const stat = await handle.stat({ bigint: true });
      const pin = identity(stat);
      const size = Number(stat.size);
      const parts: MigrationFileRef[] = [];
      for (let start = 0; start < size; start += FILE_PEER_MAX_BYTES) {
        const length = Math.min(FILE_PEER_MAX_BYTES, size - start);
        const hash = createHash('sha256');
        for (let i = 0; i < length; i += PROJECT_READ_BYTES) {
          check();
          hash.update(await read(handle, start + i, Math.min(length - i, PROJECT_READ_BYTES)));
        }
        const ticket = randomUUID();
        const info = { size: length, sha256: hash.digest('hex') };
        ranges.set(ticket, { file: real, start, size: length, identity: pin });
        parts.push({ ...info, ref: buildPeerAttachmentRef({ ...info, ticket }) });
      }
      if (identity(await handle.stat({ bigint: true })) !== pin)
        throw new Error('MIGRATION_WORKSPACE_CHANGED');
      check();
      return parts.length === 1 ? parts[0] : { size, parts };
    } finally {
      await handle.close();
    }
  }
  async function block(ticket: string, offset: number, check: () => void) {
    check();
    const range = ranges.get(ticket);
    if (!range || !Number.isSafeInteger(offset) || offset < 0 || offset >= range.size || offset % PROJECT_READ_BYTES)
      throw new Error('MIGRATION_ACCESS_REVOKED');
    const handle = await open(range.file);
    try {
      const verify = async () => {
        if (identity(await handle.stat({ bigint: true })) !== range.identity)
          throw new Error('MIGRATION_WORKSPACE_CHANGED');
        check();
      };
      await verify();
      const bytes = await read(handle, range.start + offset, Math.min(range.size - offset, PROJECT_READ_BYTES));
      await verify();
      return { offset, data: bytes.toString('base64') };
    } finally {
      await handle.close();
    }
  }
  return { token, register, block };
}
