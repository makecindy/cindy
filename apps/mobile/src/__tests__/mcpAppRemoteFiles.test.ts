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

it('ramps to bounded concurrency after validating the first two blocks, preserves out-of-order bytes, and caps multi-resource concurrency at 3', async () => {
  const viewId = 'view-window';
  const size = MCP_APP_FILE_BLOCK_BYTES * 6;
  const tokens = [
    '10000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
  ];
  const raw = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const blockIdx = Math.floor(i / MCP_APP_FILE_BLOCK_BYTES);
    raw[i] = (i * 17 + blockIdx * 53 + 3) & 0xff;
  }
  const blockData = (offset: number) => Buffer.from(raw.subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES)).toString('base64');

  let active = 0;
  let peak = 0;
  const seen: string[] = [];
  const pending = new Map<string, () => void>();

  const read = vi.fn(async (fileToken: string, offset: number) => {
    const key = `${fileToken}:${offset}`;
    seen.push(key);
    active += 1;
    if (active > peak) peak = active;
    if (offset >= MCP_APP_FILE_BLOCK_BYTES * 2) {
      await new Promise<void>((resolve) => {
        pending.set(key, resolve);
      });
    }
    active -= 1;
    return { offset, size, mimeType: 'application/octet-stream', data: blockData(offset) };
  });

  const files = new McpAppRemoteFiles(viewId, read);
  const p1 = files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokens[0]}`));
  const p2 = files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokens[1]}`));

  await vi.waitFor(() => expect(pending.size).toBe(3));
  expect(peak).toBe(3);

  let released = 0;
  while (released < 8) {
    await vi.waitFor(() => expect(pending.size).toBeGreaterThan(0));
    const key = [...pending.keys()].reverse()[0];
    const done = pending.get(key)!;
    pending.delete(key);
    done();
    released += 1;
  }

  const [r1, r2] = await Promise.all([p1, p2]);
  const expectedUrl = `data:application/octet-stream;base64,${Buffer.from(raw).toString('base64')}`;
  expect(fileOf(r1)['cindy/file']?.url).toBe(expectedUrl);
  expect(fileOf(r2)['cindy/file']?.url).toBe(expectedUrl);
  expect(peak).toBeLessThanOrEqual(3);
  expect(active).toBe(0);
  expect(seen.length).toBe(12);
});

it.each(['reject', 'invalid'] as const)(
  'does not dispatch queued blocks after a sibling block fails via %s before slot handoff',
  async (mode) => {
    const viewId = 'view-handoff-fail';
    const size = MCP_APP_FILE_BLOCK_BYTES * 4;
    const tokenA = '20000000-0000-4000-8000-000000000001';
    const tokenB = '20000000-0000-4000-8000-000000000002';
    const raw = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      const blockIdx = Math.floor(i / MCP_APP_FILE_BLOCK_BYTES);
      raw[i] = (i * 17 + blockIdx * 53 + 3) & 0xff;
    }
    const blockData = (offset: number) => Buffer.from(raw.subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES)).toString('base64');

    let active = 0;
    let peak = 0;
    let bBlock4Dispatched = false;
    const pending = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();

    const read = vi.fn(async (fileToken: string, offset: number) => {
      if (fileToken === tokenB && offset === MCP_APP_FILE_BLOCK_BYTES * 3) {
        bBlock4Dispatched = true;
      }
      active += 1;
      if (active > peak) peak = active;
      const key = `${fileToken}:${offset}`;
      if (offset >= MCP_APP_FILE_BLOCK_BYTES * 2) {
        try {
          await new Promise<void>((resolve, reject) => pending.set(key, { resolve, reject }));
        } finally {
          active -= 1;
        }
        if (mode === 'invalid' && fileToken === tokenB && offset === MCP_APP_FILE_BLOCK_BYTES * 2) {
          return { offset, size, mimeType: 'application/octet-stream', data: 'AA==' };
        }
        return { offset, size, mimeType: 'application/octet-stream', data: blockData(offset) };
      }
      active -= 1;
      return { offset, size, mimeType: 'application/octet-stream', data: blockData(offset) };
    });

    const files = new McpAppRemoteFiles(viewId, read);
    const pA = files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokenA}`));
    const pB = files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokenB}`));

    await vi.waitFor(() => expect(pending.size).toBe(3));
    expect(peak).toBe(3);

    const bKey = `${tokenB}:${MCP_APP_FILE_BLOCK_BYTES * 2}`;
    const bEntry = pending.get(bKey)!;
    pending.delete(bKey);
    if (mode === 'reject') bEntry.reject(new Error('MCP_APP_FILE_NOT_AUTHORIZED'));
    else bEntry.resolve();

    const rB = await pB;
    expect(fileOf(rB)['cindy/file']).toBeUndefined();
    expect(bBlock4Dispatched).toBe(false);

    for (const [key, entry] of pending) {
      pending.delete(key);
      entry.resolve();
    }
    const rA = await pA;
    expect(fileOf(rA)['cindy/file']?.url).toBe(`data:application/octet-stream;base64,${Buffer.from(raw).toString('base64')}`);
    expect(peak).toBeLessThanOrEqual(3);
    expect(active).toBe(0);
  },
);

it.each([
  ['undefined', undefined],
  ['error', new Error('FIRST_HIGH_OFFSET')],
] as const)(
  'waits for all in-flight rejections before refunding budget and allows retry when higher offset fails first with %s',
  async (_label, firstReason) => {
    const viewId = 'view-dual-reject';
    const size = MCP_APP_FILE_BLOCK_BYTES * 5;
    const tokenA = '30000000-0000-4000-8000-000000000001';
    const tokenB = '30000000-0000-4000-8000-000000000002';
    const data = () => 'A'.repeat(Math.ceil(MCP_APP_FILE_BLOCK_BYTES / 3) * 4);
    const pending = new Map<number, (err: unknown) => void>();
    let allowSuccess = false;
    let callsAfterFirstFail = 0;
    let firstFailed = false;

    const read = vi.fn(async (fileToken: string, offset: number) => {
      if (firstFailed && !allowSuccess && fileToken === tokenA) callsAfterFirstFail += 1;
      if (!allowSuccess && fileToken === tokenA && (offset === MCP_APP_FILE_BLOCK_BYTES * 2 || offset === MCP_APP_FILE_BLOCK_BYTES * 3)) {
        await new Promise<void>((_res, rej) => pending.set(offset, rej));
      }
      return { offset, size, mimeType: 'application/octet-stream', data: data() };
    });

    const files = new McpAppRemoteFiles(viewId, read);
    const pA = files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokenA}`));
    await vi.waitFor(() => expect(pending.size).toBe(2));

    firstFailed = true;
    pending.get(MCP_APP_FILE_BLOCK_BYTES * 3)!(firstReason);
    await Promise.resolve();
    pending.get(MCP_APP_FILE_BLOCK_BYTES * 2)!(new Error('LATER_LOW_OFFSET'));

    const rA = await pA;
    expect(fileOf(rA)['cindy/file']).toBeUndefined();
    expect(callsAfterFirstFail).toBe(0);

    allowSuccess = true;
    const retryA = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokenA}`));
    const rB = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokenB}`));
    expect(fileOf(retryA)['cindy/file']?.url).toMatch(/^data:application\/octet-stream;base64,A+$/);
    expect(fileOf(rB)['cindy/file']?.url).toMatch(/^data:application\/octet-stream;base64,A+$/);
  },
);
