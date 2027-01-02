import {
  MCP_APP_FILE_BLOCK_BYTES,
  MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE,
  MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT,
  collectMcpAppFileEntries,
  collectMcpAppFileTokens,
  isMcpAppFileVersion,
  mcpAppFileMimeType,
  rewriteMcpAppFileUrls,
  type McpAppFileRewriteResult,
  type McpAppRemoteFileError,
} from '@cindy/maker-shared/mcp-apps';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { base64ToUint8Array } from '../utils/gzipBase64';
import type { McpAppFileCache } from './mcpAppFileDiskCache';

export const MCP_APP_REMOTE_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const MCP_APP_REMOTE_VIEW_MAX_BYTES = 40 * 1024 * 1024;
export const MCP_APP_REMOTE_FILE_CONCURRENCY = 4;

export interface ReadMcpAppFileBlockOptions {
  ifNoneMatch?: string;
  signal?: AbortSignal;
}

export type ReadMcpAppFileBlock = (
  token: string,
  offset: number,
  options?: ReadMcpAppFileBlockOptions,
) => Promise<unknown>;

export interface McpAppRemoteFilesOptions {
  cache?: McpAppFileCache | null;
  fileCacheEnabled?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
  onLimitError?: (error: McpAppRemoteFileError) => void;
}

const base64 = /^[A-Za-z0-9+/]*={0,2}$/;

function expectedBase64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

function isAuthRefusal(error: unknown): boolean {
  return /\bMCP_APP_FILE_NOT_AUTHORIZED\b/.test(String(error));
}

function hashOrderedBase64Chunks(chunks: readonly string[]): string {
  const hasher = sha256.create();
  for (const chunk of chunks) {
    if (chunk.length > 0) hasher.update(base64ToUint8Array(chunk));
  }
  return bytesToHex(hasher.digest());
}

export class McpAppRemoteFiles {
  private readonly resolved = new Map<string, Promise<McpAppFileRewriteResult>>();
  private readonly cache: McpAppFileCache | null;
  private readonly fileCacheEnabled: boolean;
  private readonly concurrency: number;
  private readonly signal?: AbortSignal;
  private readonly onLimitError?: (error: McpAppRemoteFileError) => void;
  private reserved = 0;

  constructor(
    private readonly viewId: string,
    private readonly read: ReadMcpAppFileBlock,
    options: McpAppRemoteFilesOptions = {},
  ) {
    this.cache = options.cache ?? null;
    this.fileCacheEnabled = options.fileCacheEnabled === true;
    const requestedConcurrency = options.concurrency ?? MCP_APP_REMOTE_FILE_CONCURRENCY;
    this.concurrency = Number.isInteger(requestedConcurrency) && requestedConcurrency >= 1
      ? Math.min(requestedConcurrency, 8)
      : MCP_APP_REMOTE_FILE_CONCURRENCY;
    this.signal = options.signal;
    this.onLimitError = options.onLimitError;
  }

  hasTokens(message: unknown): boolean {
    return collectMcpAppFileTokens(message, this.viewId).size > 0;
  }

  async resolve<T>(message: T): Promise<T> {
    const entries = collectMcpAppFileEntries(message, this.viewId);
    if (!entries.size) return message;
    const results = new Map<string, McpAppFileRewriteResult>();
    for (const [token, entry] of entries) {
      results.set(token, await this.resolveEntry(token, entry.uri));
    }
    return rewriteMcpAppFileUrls(message, (_url, token) => results.get(token), this.viewId);
  }

  private resolveEntry(token: string, uri?: string): Promise<McpAppFileRewriteResult> {
    let pending = this.resolved.get(token);
    if (!pending) {
      pending = this.fetch(token, uri).catch(() => {
        this.resolved.delete(token);
        return undefined;
      });
      this.resolved.set(token, pending);
    }
    return pending;
  }

  private readBlock(
    token: string,
    offset: number,
    ifNoneMatch?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (ifNoneMatch === undefined && signal === undefined) {
      return this.read(token, offset);
    }
    const options: ReadMcpAppFileBlockOptions = {};
    if (ifNoneMatch !== undefined) options.ifNoneMatch = ifNoneMatch;
    if (signal !== undefined) options.signal = signal;
    return this.read(token, offset, options);
  }

  private limitFailure(
    code: McpAppRemoteFileError['code'],
    size: number,
    maxBytes: number,
    mimeType: string,
  ): McpAppFileRewriteResult {
    const error: McpAppRemoteFileError = { code, size, maxBytes };
    this.onLimitError?.(error);
    return { size, mimeType, error };
  }

  private async fetch(token: string, uri?: string, allowCache = true): Promise<McpAppFileRewriteResult> {
    if (this.signal?.aborted) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    const cache = allowCache && this.fileCacheEnabled && uri ? this.cache : null;
    const candidate = cache && uri ? await cache.peek(uri).catch(() => null) : null;
    if (this.signal?.aborted) throw new Error('MCP_APP_VIEW_UNAVAILABLE');

    let held = 0;
    try {
      const firstRaw = await this.readBlock(token, 0, candidate?.version, this.signal);
      if (this.signal?.aborted) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      const first = firstRaw as Record<string, unknown> | null;
      if (
        !first ||
        first.offset !== 0 ||
        typeof first.mimeType !== 'string' ||
        typeof first.size !== 'number' ||
        !Number.isSafeInteger(first.size) ||
        first.size < 0
      ) {
        throw new Error('MCP_APP_INVALID_FILE_BLOCK');
      }

      const size = first.size;
      const normalizedMime = mcpAppFileMimeType(first.mimeType);
      const dataUrlType = normalizedMime.replace(/;\s+/g, ';');
      if (size > MCP_APP_REMOTE_FILE_MAX_BYTES) {
        return this.limitFailure(MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE, size, MCP_APP_REMOTE_FILE_MAX_BYTES, normalizedMime);
      }
      if (this.reserved + size > MCP_APP_REMOTE_VIEW_MAX_BYTES) {
        return this.limitFailure(MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT, size, MCP_APP_REMOTE_VIEW_MAX_BYTES, normalizedMime);
      }

      if (first.notModified === true) {
        if (
          !cache ||
          !uri ||
          !candidate ||
          first.data !== '' ||
          first.version !== candidate.version ||
          size !== candidate.size
        ) {
          throw new Error('MCP_APP_INVALID_FILE_BLOCK');
        }
        this.reserved += size;
        held = size;
        const cachedBase64 = await cache.readBase64(uri, candidate.version, size).catch(() => null);
        if (this.signal?.aborted) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
        if (cachedBase64 !== null) {
          return `data:${dataUrlType};base64,${cachedBase64}`;
        }
        this.reserved -= held;
        held = 0;
        await cache.remove(uri).catch(() => {});
        return this.fetch(token, uri, false);
      }

      const firstExpected = Math.min(MCP_APP_FILE_BLOCK_BYTES, size);
      if (
        typeof first.data !== 'string' ||
        !base64.test(first.data) ||
        first.data.length !== expectedBase64Length(firstExpected)
      ) {
        throw new Error('MCP_APP_INVALID_FILE_BLOCK');
      }

      const version = this.fileCacheEnabled && isMcpAppFileVersion(first.version) ? first.version : undefined;
      this.reserved += size;
      held = size;

      const blockCount = size === 0 ? 1 : Math.ceil(size / MCP_APP_FILE_BLOCK_BYTES);
      const chunks = new Array<string>(blockCount);
      chunks[0] = first.data;

      if (blockCount > 1) {
        const batchAbort = new AbortController();
        const onParentAbort = () => batchAbort.abort(this.signal?.reason);
        this.signal?.addEventListener('abort', onParentAbort, { once: true });
        const workerSignal = this.signal ? batchAbort.signal : undefined;
        let nextIndex = 1;
        let failure: unknown = undefined;
        const hasFailed = () => failure !== undefined || batchAbort.signal.aborted || this.signal?.aborted === true;

        const worker = async () => {
          while (!hasFailed()) {
            const index = nextIndex++;
            if (index >= blockCount) return;
            const offset = index * MCP_APP_FILE_BLOCK_BYTES;
            try {
              const blockRaw = await this.readBlock(token, offset, undefined, workerSignal);
              if (hasFailed()) return;
              const block = blockRaw as Record<string, unknown> | null;
              const expected = Math.min(MCP_APP_FILE_BLOCK_BYTES, size - offset);
              if (
                !block ||
                block.offset !== offset ||
                block.size !== size ||
                typeof block.mimeType !== 'string' ||
                typeof block.data !== 'string' ||
                !base64.test(block.data) ||
                block.data.length !== expectedBase64Length(expected)
              ) {
                throw new Error('MCP_APP_INVALID_FILE_BLOCK');
              }
              chunks[index] = block.data;
            } catch (error) {
              if (failure === undefined) {
                failure = error;
                batchAbort.abort(error);
              }
              return;
            }
          }
        };

        try {
          const workerCount = Math.min(this.concurrency, blockCount - 1);
          await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
        } finally {
          this.signal?.removeEventListener('abort', onParentAbort);
        }

        if (failure !== undefined) throw failure;
        if (this.signal?.aborted) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      }

      if (version && size > 0 && (this.cache || blockCount > 1)) {
        const digest = hashOrderedBase64Chunks(chunks);
        if (digest !== version) throw new Error('MCP_APP_FILE_CHANGED');
      }

      const combined = chunks.join('');
      if (this.fileCacheEnabled && this.cache && uri && version && size > 0 && !this.signal?.aborted) {
        void this.cache.storeBase64(uri, combined, normalizedMime, size, version).catch(() => {});
      }
      return `data:${dataUrlType};base64,${combined}`;
    } catch (error) {
      this.reserved -= held;
      if (cache && uri && isAuthRefusal(error)) {
        await cache.remove(uri).catch(() => {});
      }
      throw error;
    }
  }
}
