import { expect, it, vi } from 'vitest';
import { MCP_APP_FILE_BLOCK_BYTES } from '@cindy/maker-shared/mcp-apps';
import { MCP_APP_REMOTE_FILE_MAX_BYTES, McpAppRemoteFiles } from '../session/mcpAppRemoteFiles';

const viewId = 'remote-view';
const token = '00000000-0000-4000-8000-000000000001';
const link = (url = `cindy-mcp-app://${viewId}-view/__cindy/files/${token}`) => ({
  jsonrpc: '2.0', id: 2, result: { content: [
    { type: 'resource_link', uri: 'library:a.png', name: 'a', _meta: { keep: true, 'cindy/file': { url, mimeType: 'image/png', size: 3 } } },
  ] },
});
const blocks = (bytes: Buffer) => vi.fn(async (_token: string, offset: number) => ({
  offset, size: bytes.length, mimeType: 'image/png',
  data: bytes.subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES).toString('base64'),
}));
const fileOf = (message: unknown) => (message as ReturnType<typeof link>).result.content[0]._meta;

it('turns granted file URLs into data URLs from ordered blocks and reuses them', async () => {
  const bytes = Buffer.from(Array.from({ length: MCP_APP_FILE_BLOCK_BYTES + 5 }, (_, index) => index % 255));
  const read = blocks(bytes);
  const files = new McpAppRemoteFiles(viewId, read);
  const resolved = await files.resolve(link());
  expect(fileOf(resolved)['cindy/file'].url).toBe(`data:image/png;base64,${bytes.toString('base64')}`);
  expect(fileOf(resolved).keep).toBe(true);
  await files.resolve(link());
  expect(read.mock.calls.map(call => call[1])).toEqual([0, MCP_APP_FILE_BLOCK_BYTES]);
});

it('leaves foreign URLs untouched and drops files it cannot deliver', async () => {
  const read = vi.fn(async () => ({ offset: 0, size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1, mimeType: 'video/mp4', data: '' }));
  const files = new McpAppRemoteFiles(viewId, read);
  const foreign = link(`cindy-mcp-app://other-view/__cindy/files/${token}`);
  expect(await files.resolve(foreign)).toBe(foreign);
  expect(fileOf(await files.resolve(link()))).toEqual({ keep: true });

  const broken = new McpAppRemoteFiles(viewId, vi.fn(async () => ({ offset: 0, size: 3, mimeType: 'image/png', data: 'AAAAAAAA' })));
  expect(fileOf(await broken.resolve(link()))).toEqual({ keep: true });
  const failed = new McpAppRemoteFiles(viewId, vi.fn(async () => { throw new Error('MCP_APP_FILE_NOT_AUTHORIZED'); }));
  expect(fileOf(await failed.resolve(link()))).toEqual({ keep: true });
});

it('returns the view budget held by a file whose later block fails', async () => {
  const size = MCP_APP_REMOTE_FILE_MAX_BYTES;
  const tokens = ['1', '2', '3'].map(last => `00000000-0000-4000-8000-00000000000${last}`);
  const read = vi.fn(async (fileToken: string, offset: number) => {
    if (fileToken === tokens[0] && offset > 0) throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
    return { offset, size, mimeType: 'video/mp4', data: 'A'.repeat(Math.ceil(Math.min(MCP_APP_FILE_BLOCK_BYTES, size - offset) / 3) * 4) };
  });
  const files = new McpAppRemoteFiles(viewId, read);
  const urls = [];
  for (const fileToken of tokens) {
    const resolved = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${fileToken}`));
    urls.push(fileOf(resolved)['cindy/file']?.url);
  }
  expect(urls[0]).toBeUndefined();
  expect(urls[1]).toMatch(/^data:video\/mp4;base64,A+$/);
  expect(urls[2]).toMatch(/^data:video\/mp4;base64,A+$/);
});
