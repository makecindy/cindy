import { createHash } from 'node:crypto';
import fs, { type FileHandle } from 'node:fs/promises';
import { constants, type BigIntStats } from 'node:fs';
import { isMcpAppFileVersion } from '@cindy/maker-shared/mcp-apps';
import { ghostCanRead } from '../cindy-media/ledger.js';
import { buildRangedFileResponse } from '../cindy-media/rangeResponse.js';
import { restrictSvg } from '../cindy-media/svgDocument.js';
import {
  MCP_APP_CONTENT_HASH_MAX_HEADER,
  MCP_APP_FILE_VERSION_HEADER,
  type PluginFileAccess,
} from './pluginFiles.js';

const HASH_CHUNK_BYTES = 64 * 1024;

interface OpenedPluginFile {
  file: FileHandle;
  size: number;
  mimeType: string;
  etag?: string;
  libraryStat?: BigIntStats;
}

function parseContentHashMaxBytes(header: string | null): number | undefined {
  if (!header || !/^\d+$/.test(header)) return undefined;
  const parsed = Number(header);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

async function hashVerifiedLibraryFile(
  file: FileHandle,
  size: number,
  expectedStat: BigIntStats,
  signal: AbortSignal,
): Promise<string | null> {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, size)));
  let offset = 0;
  while (offset < size) {
    if (signal.aborted) return null;
    const toRead = Math.min(buffer.byteLength, size - offset);
    const { bytesRead } = await file.read(buffer, 0, toRead, offset);
    if (bytesRead <= 0) return null;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  if (signal.aborted) return null;
  const after = await file.stat({ bigint: true });
  if (
    !after.isFile() ||
    after.dev !== expectedStat.dev ||
    after.ino !== expectedStat.ino ||
    after.size !== expectedStat.size ||
    after.mtimeNs !== expectedStat.mtimeNs ||
    after.ctimeNs !== expectedStat.ctimeNs
  ) {
    return null;
  }
  return hash.digest('hex');
}

export function createPluginFileAccessCore(media: {
  resolveSafe(uri: string): { hash: string };
  openBlobFile(uri: string): Promise<{ file: FileHandle; totalSize: number; mimeType: string }>;
}, deps: {
  libraryPath(instance: string, relativePath: string): Promise<string | null>;
  libraryMime(relativePath: string): string;
  openHandoff?(instance: string, ref: string): Promise<{ file: FileHandle; size: number; mimeType: string; etag?: string } | null>;
}): PluginFileAccess {
  const open = async (instance: string, uri: string): Promise<OpenedPluginFile | null> => {
    let path: string | null = null,
      mimeType: string;
    if (uri.startsWith('handoff:')) return (await deps.openHandoff?.(instance, uri)) ?? null;
    if (uri.startsWith('cindy-media:')) {
      const blob = media.resolveSafe(uri);
      if (!(await ghostCanRead(blob.hash, instance))) return null;
      const opened = await media.openBlobFile(uri);
      return { file: opened.file, size: opened.totalSize, mimeType: opened.mimeType, etag: blob.hash };
    } else if (uri.startsWith('library:')) {
      const relativePath = uri.slice('library:'.length);
      path = await deps.libraryPath(instance, relativePath);
      mimeType = deps.libraryMime(relativePath);
    } else return null;
    if (!path) return null;
    const file = await fs.open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat({ bigint: true });
      const freshPath = await deps.libraryPath(instance, uri.slice('library:'.length));
      const current = freshPath === path ? await fs.lstat(path, { bigint: true }) : null;
      if (
        !stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER) ||
        !current?.isFile() ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino
      ) {
        await file.close();
        return null;
      }
      return {
        file,
        size: Number(stat.size),
        mimeType,
        etag: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`,
        libraryStat: stat,
      };
    } catch (error) {
      await file.close();
      throw error;
    }
  };
  return {
    async describe(instance, uri) {
      try {
        const info = await open(instance, uri);
        if (!info) return null;
        await info.file.close();
        return { size: info.size, mimeType: info.mimeType };
      } catch {
        return null;
      }
    },
    async read(instance, uri, request) {
      let openedFile: FileHandle | undefined;
      try {
        const info = await open(instance, uri);
        if (!info) return new Response(null, { status: 404 });
        openedFile = info.file;
        if (request.method === 'HEAD') {
          openedFile = undefined;
          await info.file.close();
          return new Response(null, {
            headers: {
              'Content-Type': info.mimeType,
              'Content-Length': String(info.size),
              ...(info.etag ? { ETag: info.etag } : {}),
            },
          });
        }
        const hashMaxBytes = request.method === 'GET'
          ? parseContentHashMaxBytes(request.headers.get(MCP_APP_CONTENT_HASH_MAX_HEADER))
          : undefined;
        let contentVersion: string | undefined;
        if (hashMaxBytes !== undefined) {
          if (info.libraryStat) {
            if (info.size <= hashMaxBytes) {
              const hashed = await hashVerifiedLibraryFile(info.file, info.size, info.libraryStat, request.signal);
              if (!hashed) {
                openedFile = undefined;
                await info.file.close();
                return new Response(null, { status: 404 });
              }
              contentVersion = hashed;
            }
          } else if (isMcpAppFileVersion(info.etag)) {
            contentVersion = info.etag;
          }
          const ifNoneMatch = request.headers.get('if-none-match');
          if (contentVersion && ifNoneMatch && ifNoneMatch === contentVersion) {
            openedFile = undefined;
            await info.file.close();
            return new Response(null, {
              status: 304,
              headers: {
                'Content-Type': info.mimeType,
                'Content-Length': String(info.size),
                [MCP_APP_FILE_VERSION_HEADER]: contentVersion,
                ...(info.etag ? { ETag: info.etag } : {}),
              },
            });
          }
        }
        openedFile = undefined;
        const response = await buildRangedFileResponse({
          file: info.file,
          totalSize: info.size,
          mimeType: info.mimeType,
          rangeHeader: request.headers.get('range'),
          cacheControl: 'no-store',
          signal: request.signal,
          ...(info.etag ? { etag: info.etag } : {}),
        });
        const finalResponse = uri.startsWith('cindy-media:') ? restrictSvg(response) : response;
        if (contentVersion) finalResponse.headers.set(MCP_APP_FILE_VERSION_HEADER, contentVersion);
        return finalResponse;
      } catch {
        if (openedFile) await openedFile.close().catch(() => {});
        return new Response(null, { status: 404 });
      }
    },
  };
}
