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

it('shares each in-flight read and reuses only the successful read after a rejection', async () => {
  const read = blocks(Buffer.from([1, 2, 3])).mockRejectedValueOnce(new Error('MCP_APP_FILE_NOT_AUTHORIZED'));
  const files = new McpAppRemoteFiles(viewId, read);
  const resolvePair = () => Promise.all([files.resolve(link()), files.resolve(link())]);

  for (const result of await resolvePair()) expect(fileOf(result)).toEqual({ keep: true });
  expect(read).toHaveBeenCalledOnce();
  for (const result of await resolvePair()) expect(fileOf(result)['cindy/file'].url).toBe('data:image/png;base64,AQID');
  expect(fileOf(await files.resolve(link()))['cindy/file'].url).toBe('data:image/png;base64,AQID');
  expect(read.mock.calls).toEqual([[token, 0], [token, 0]]);
});

it('keeps media type parameters in data URLs and rejects malformed values', async () => {
  const body = Buffer.from('hello');
  const files = new McpAppRemoteFiles(viewId, vi.fn(async (_token: string, offset: number) => ({
    offset, size: body.length, mimeType: 'text/plain; charset=utf-8', data: body.toString('base64'),
  })));
  const resolved = await files.resolve(link());
  expect(fileOf(resolved)['cindy/file'].url).toBe(`data:text/plain;charset=utf-8;base64,${body.toString('base64')}`);
  const unsafe = new McpAppRemoteFiles(viewId, vi.fn(async (_token: string, offset: number) => ({
    offset, size: 1, mimeType: 'text/plain\r\nX-Test: 1', data: 'AA==',
  })));
  expect(fileOf(await unsafe.resolve(link()))['cindy/file'].url).toBe('data:application/octet-stream;base64,AA==');
});

it('leaves foreign URLs untouched and drops files it cannot deliver', async () => {
  const read = vi.fn(async () => ({ offset: 0, size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1, mimeType: 'video/mp4', data: '' }));
  const files = new McpAppRemoteFiles(viewId, read);
  const foreign = link(`cindy-mcp-app://other-view/__cindy/files/${token}`);
  expect(await files.resolve(foreign)).toBe(foreign);
  expect(fileOf(await files.resolve(link()))).toEqual({ keep: true });
  expect(fileOf(await files.resolve(link()))).toEqual({ keep: true });
  expect(read).toHaveBeenCalledOnce();

  const broken = new McpAppRemoteFiles(viewId, vi.fn(async () => ({ offset: 0, size: 3, mimeType: 'image/png', data: 'AAAAAAAA' })));
  expect(fileOf(await broken.resolve(link()))).toEqual({ keep: true });
  const denied = vi.fn(async () => { throw new Error('MCP_APP_FILE_NOT_AUTHORIZED'); });
  const failed = new McpAppRemoteFiles(viewId, denied);
  expect(fileOf(await failed.resolve(link()))).toEqual({ keep: true });
  expect(fileOf(await failed.resolve(link()))).toEqual({ keep: true });
  expect(denied).toHaveBeenCalledTimes(2);
});

it('returns the view budget after a later block fails and charges the retry once', async () => {
  const size = MCP_APP_REMOTE_FILE_MAX_BYTES;
  const tokens = ['1', '2', '3'].map(last => `00000000-0000-4000-8000-00000000000${last}`);
  let failNextBlock = true;
  const read = vi.fn(async (fileToken: string, offset: number) => {
    if (fileToken === tokens[0] && offset > 0 && failNextBlock) {
      failNextBlock = false;
      throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
    }
    return { offset, size, mimeType: 'video/mp4', data: 'A'.repeat(Math.ceil(Math.min(MCP_APP_FILE_BLOCK_BYTES, size - offset) / 3) * 4) };
  });
  const files = new McpAppRemoteFiles(viewId, read);
  const urls = [];
  for (const fileToken of [tokens[0], ...tokens]) {
    const resolved = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${fileToken}`));
    urls.push(fileOf(resolved)['cindy/file']?.url);
  }
  expect(urls[0]).toBeUndefined();
  expect(urls[1]).toMatch(/^data:video\/mp4;base64,A+$/);
  expect(urls[2]).toMatch(/^data:video\/mp4;base64,A+$/);
  expect(urls[3]).toBeUndefined();
  expect(read.mock.calls.slice(0, 3)).toEqual([[tokens[0], 0], [tokens[0], MCP_APP_FILE_BLOCK_BYTES], [tokens[0], 0]]);
});
