import {
  MCP_APP_FILE_BLOCK_BYTES,
  collectMcpAppFileTokens,
  mcpAppFileMimeType,
  rewriteMcpAppFileUrls,
} from '@cindy/maker-shared/mcp-apps';

export const MCP_APP_REMOTE_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const MCP_APP_REMOTE_VIEW_MAX_BYTES = 40 * 1024 * 1024;

export type ReadMcpAppFileBlock = (token: string, offset: number) => Promise<unknown>;

const base64 = /^[A-Za-z0-9+/]*={0,2}$/;

export class McpAppRemoteFiles {
  private readonly urls = new Map<string, Promise<string | undefined>>();
  private reserved = 0;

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

  private async fetch(token: string): Promise<string | undefined> {
    const chunks: string[] = [];
    let size = 0;
    let type = '';
    let held = 0;
    try {
      for (let offset = 0; offset === 0 || offset < size; offset += MCP_APP_FILE_BLOCK_BYTES) {
        const block = (await this.read(token, offset)) as Record<string, unknown> | null;
        if (!block || block.offset !== offset || typeof block.data !== 'string' || typeof block.mimeType !== 'string' ||
            typeof block.size !== 'number' || !Number.isSafeInteger(block.size) || block.size < 0 || !base64.test(block.data))
          throw new Error('MCP_APP_INVALID_FILE_BLOCK');
        if (offset === 0) {
          size = block.size;
          type = mcpAppFileMimeType(block.mimeType).replace(/;\s+/g, ';');
          if (size > MCP_APP_REMOTE_FILE_MAX_BYTES || this.reserved + size > MCP_APP_REMOTE_VIEW_MAX_BYTES) return undefined;
          this.reserved += size;
          held = size;
        } else if (block.size !== size) throw new Error('MCP_APP_INVALID_FILE_BLOCK');
        const expected = Math.min(MCP_APP_FILE_BLOCK_BYTES, size - offset);
        if (block.data.length !== Math.ceil(expected / 3) * 4) throw new Error('MCP_APP_INVALID_FILE_BLOCK');
        chunks.push(block.data);
        if (size === 0) break;
      }
    } catch (error) {
      this.reserved -= held;
      throw error;
    }
    return `data:${type};base64,${chunks.join('')}`;
  }
}
