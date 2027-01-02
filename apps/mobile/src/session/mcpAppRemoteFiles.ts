import {
  MCP_APP_FILE_BLOCK_BYTES,
  collectMcpAppFileTokens,
  mcpAppFileMimeType,
  rewriteMcpAppFileUrls,
} from '@cindy/maker-shared/mcp-apps';

export const MCP_APP_REMOTE_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const MCP_APP_REMOTE_VIEW_MAX_BYTES = 40 * 1024 * 1024;
export const MCP_APP_REMOTE_FILE_CONCURRENCY = 3;

export type ReadMcpAppFileBlock = (token: string, offset: number) => Promise<unknown>;

const base64 = /^[A-Za-z0-9+/]*={0,2}$/;

export class McpAppRemoteFiles {
  private readonly urls = new Map<string, Promise<string | undefined>>();
  private reserved = 0;
  private activeReads = 0;
  private readonly readQueue: Array<() => void> = [];

  constructor(private readonly viewId: string, private readonly read: ReadMcpAppFileBlock) {}

  hasTokens(message: unknown): boolean {
    return collectMcpAppFileTokens(message, this.viewId).size > 0;
  }

  async resolve<T>(message: T): Promise<T> {
    const tokens = collectMcpAppFileTokens(message, this.viewId);
    if (!tokens.size) return message;
    const resolved = new Map<string, string | undefined>();
    for (const token of tokens) resolved.set(token, await this.url(token));
    return rewriteMcpAppFileUrls(message, (_url, token) => resolved.get(token), this.viewId);
  }

  private url(token: string): Promise<string | undefined> {
    let pending = this.urls.get(token);
    if (!pending) {
      pending = this.fetch(token).catch(() => {
        this.urls.delete(token);
        return undefined;
      });
      this.urls.set(token, pending);
    }
    return pending;
  }

  private releaseSlot(): void {
    const next = this.readQueue.shift();
    if (next) next();
    else this.activeReads -= 1;
  }

  private async readBlock<T>(
    token: string,
    offset: number,
    options?: { isCancelled?: () => boolean; parse?: (raw: unknown) => T; onFail?: (error: unknown) => void },
  ): Promise<T> {
    if (this.activeReads >= MCP_APP_REMOTE_FILE_CONCURRENCY || this.readQueue.length > 0) {
      await new Promise<void>((resolve) => this.readQueue.push(resolve));
    } else {
      this.activeReads += 1;
    }
    if (options?.isCancelled?.()) {
      this.releaseSlot();
      throw new Error('MCP_APP_CANCELLED');
    }
    try {
      const raw = await this.read(token, offset);
      return options?.parse ? options.parse(raw) : (raw as T);
    } catch (error) {
      options?.onFail?.(error);
      throw error;
    } finally {
      this.releaseSlot();
    }
  }

  private validateHeader(block: unknown, offset: number, expectedSize?: number) {
    const b = block as Record<string, unknown> | null;
    if (!b || b.offset !== offset || typeof b.data !== 'string' || typeof b.mimeType !== 'string' ||
        typeof b.size !== 'number' || !Number.isSafeInteger(b.size) || b.size < 0 || !base64.test(b.data))
      throw new Error('MCP_APP_INVALID_FILE_BLOCK');
    if (expectedSize !== undefined && b.size !== expectedSize) throw new Error('MCP_APP_INVALID_FILE_BLOCK');
    return b as { offset: number; data: string; mimeType: string; size: number };
  }

  private assertBlockLength(data: string, offset: number, size: number): void {
    const expected = Math.min(MCP_APP_FILE_BLOCK_BYTES, size - offset);
    if (data.length !== Math.ceil(expected / 3) * 4) throw new Error('MCP_APP_INVALID_FILE_BLOCK');
  }

  private async fetch(token: string): Promise<string | undefined> {
    let held = 0;
    try {
      const first = this.validateHeader(await this.readBlock(token, 0), 0);
      const size = first.size;
      const type = mcpAppFileMimeType(first.mimeType).replace(/;\s+/g, ';');
      if (size > MCP_APP_REMOTE_FILE_MAX_BYTES || this.reserved + size > MCP_APP_REMOTE_VIEW_MAX_BYTES) return undefined;
      this.reserved += size;
      held = size;
      this.assertBlockLength(first.data, 0, size);
      if (size <= MCP_APP_FILE_BLOCK_BYTES) return `data:${type};base64,${first.data}`;

      const second = this.validateHeader(await this.readBlock(token, MCP_APP_FILE_BLOCK_BYTES), MCP_APP_FILE_BLOCK_BYTES, size);
      this.assertBlockLength(second.data, MCP_APP_FILE_BLOCK_BYTES, size);
      if (size <= MCP_APP_FILE_BLOCK_BYTES * 2) return `data:${type};base64,${first.data}${second.data}`;

      const offsets: number[] = [];
      for (let offset = MCP_APP_FILE_BLOCK_BYTES * 2; offset < size; offset += MCP_APP_FILE_BLOCK_BYTES) {
        offsets.push(offset);
      }
      const chunks = new Array<string>(offsets.length + 2);
      chunks[0] = first.data;
      chunks[1] = second.data;
      let nextIdx = 0;
      let failed = false;
      let firstError: unknown;
      const workers = Array.from({ length: Math.min(MCP_APP_REMOTE_FILE_CONCURRENCY, offsets.length) }, async () => {
        while (!failed && nextIdx < offsets.length) {
          const idx = nextIdx++;
          const offset = offsets[idx];
          const block = await this.readBlock(token, offset, {
            isCancelled: () => failed,
            parse: (raw) => {
              const parsed = this.validateHeader(raw, offset, size);
              this.assertBlockLength(parsed.data, offset, size);
              return parsed;
            },
            onFail: (error) => {
              if (!failed) {
                failed = true;
                firstError = error;
              }
            },
          });
          chunks[idx + 2] = block.data;
        }
      });
      await Promise.allSettled(workers);
      if (failed) throw firstError;
      return `data:${type};base64,${chunks.join('')}`;
    } catch (error) {
      this.reserved -= held;
      throw error;
    }
  }
}
