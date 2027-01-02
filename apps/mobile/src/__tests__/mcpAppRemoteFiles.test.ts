import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  MCP_APP_FILE_BLOCK_BYTES,
  MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE,
  MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT,
  type McpAppRemoteFileError,
} from '@cindy/maker-shared/mcp-apps';
import {
  MCP_APP_REMOTE_FILE_CONCURRENCY,
  MCP_APP_REMOTE_FILE_MAX_BYTES,
  MCP_APP_REMOTE_VIEW_MAX_BYTES,
  McpAppRemoteFiles,
  type ReadMcpAppFileBlockOptions,
} from '../session/mcpAppRemoteFiles';
import type { McpAppFileCache } from '../session/mcpAppFileDiskCache';

const viewId = 'remote-view';
const token = '00000000-0000-4000-8000-000000000001';
const link = (url = `cindy-mcp-app://${viewId}-view/__cindy/files/${token}`, uri = 'library:a.png') => ({
  jsonrpc: '2.0', id: 2, result: { content: [
    { type: 'resource_link', uri, name: 'a', _meta: { keep: true, 'cindy/file': { url, mimeType: 'image/png', size: 3 } } },
  ] },
});
const blocks = (bytes: Buffer) => vi.fn(async (_token: string, offset: number) => ({
  offset, size: bytes.length, mimeType: 'image/png',
  data: bytes.subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES).toString('base64'),
}));
const fileOf = (message: unknown) => (message as ReturnType<typeof link>).result.content[0]._meta as Record<string, any>;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function createInMemoryFileCache(): McpAppFileCache & { store: Map<string, { base64: string; mimeType: string; size: number; version: string }> } {
  const store = new Map<string, { base64: string; mimeType: string; size: number; version: string }>();
  return {
    store,
    async peek(uri) {
      const entry = store.get(uri);
      return entry ? { version: entry.version, size: entry.size } : null;
    },
    async readBase64(uri, version, expectedSize) {
      const entry = store.get(uri);
      if (!entry || entry.version !== version || entry.size !== expectedSize) return null;
      return entry.base64;
    },
    async storeBase64(uri, base64, mimeType, size, version) {
      store.set(uri, { base64, mimeType, size, version });
      return true;
    },
    async remove(uri) {
      store.delete(uri);
    },
  };
}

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

it('leaves foreign URLs untouched, reports structured limit errors without url, and drops undeliverable files', async () => {
  const limits: McpAppRemoteFileError[] = [];
  const read = vi.fn(async () => ({ offset: 0, size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1, mimeType: 'video/mp4', data: '' }));
  const files = new McpAppRemoteFiles(viewId, read, { onLimitError: error => limits.push(error) });
  const foreign = link(`cindy-mcp-app://other-view/__cindy/files/${token}`);
  expect(await files.resolve(foreign)).toBe(foreign);

  const expectedOversized = {
    keep: true,
    'cindy/file': {
      mimeType: 'video/mp4',
      size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1,
      error: {
        code: MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE,
        size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1,
        maxBytes: MCP_APP_REMOTE_FILE_MAX_BYTES,
      },
    },
  };
  expect(fileOf(await files.resolve(link()))).toEqual(expectedOversized);
  expect(fileOf(await files.resolve(link()))).toEqual(expectedOversized);
  expect(read).toHaveBeenCalledOnce();
  expect(limits).toEqual([{
    code: MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE,
    size: MCP_APP_REMOTE_FILE_MAX_BYTES + 1,
    maxBytes: MCP_APP_REMOTE_FILE_MAX_BYTES,
  }]);

  const broken = new McpAppRemoteFiles(viewId, vi.fn(async () => ({ offset: 0, size: 3, mimeType: 'image/png', data: 'AAAAAAAA' })));
  expect(fileOf(await broken.resolve(link()))).toEqual({ keep: true });
  const denied = vi.fn(async () => { throw new Error('MCP_APP_FILE_NOT_AUTHORIZED'); });
  const failed = new McpAppRemoteFiles(viewId, denied);
  expect(fileOf(await failed.resolve(link()))).toEqual({ keep: true });
  expect(fileOf(await failed.resolve(link()))).toEqual({ keep: true });
  expect(denied).toHaveBeenCalledTimes(2);
});

it('returns the view budget after a later block fails, aborts remaining blocks, and reports view budget overflow', async () => {
  const size = MCP_APP_REMOTE_FILE_MAX_BYTES;
  const tokens = ['1', '2', '3'].map(last => `00000000-0000-4000-8000-00000000000${last}`);
  let failNextBlock = true;
  const limits: McpAppRemoteFileError[] = [];
  const read = vi.fn(async (fileToken: string, offset: number) => {
    if (fileToken === tokens[0] && offset > 0 && failNextBlock) {
      failNextBlock = false;
      throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
    }
    return { offset, size, mimeType: 'video/mp4', data: 'A'.repeat(Math.ceil(Math.min(MCP_APP_FILE_BLOCK_BYTES, size - offset) / 3) * 4) };
  });
  const files = new McpAppRemoteFiles(viewId, read, { onLimitError: error => limits.push(error) });
  const firstAttempt = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokens[0]}`));
  expect(fileOf(firstAttempt)['cindy/file']).toBeUndefined();
  const callsBeforeRetry = read.mock.calls.length;
  expect(callsBeforeRetry).toBeLessThanOrEqual(1 + MCP_APP_REMOTE_FILE_CONCURRENCY);

  const retryAttempt = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokens[0]}`));
  const secondFile = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokens[1]}`));
  const thirdFile = await files.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${tokens[2]}`));

  expect(fileOf(retryAttempt)['cindy/file']?.url).toMatch(/^data:video\/mp4;base64,A+$/);
  expect(fileOf(secondFile)['cindy/file']?.url).toMatch(/^data:video\/mp4;base64,A+$/);
  expect(fileOf(thirdFile)['cindy/file']).toEqual({
    mimeType: 'video/mp4',
    size,
    error: {
      code: MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT,
      size,
      maxBytes: MCP_APP_REMOTE_VIEW_MAX_BYTES,
    },
  });
  expect(read.mock.calls[callsBeforeRetry]).toEqual([tokens[0], 0]);
  expect(limits).toEqual([{
    code: MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT,
    size,
    maxBytes: MCP_APP_REMOTE_VIEW_MAX_BYTES,
  }]);
});

it('fetches remaining blocks concurrently within the window and assembles out-of-order replies deterministically', async () => {
  const totalBlocks = 10;
  const bytes = Buffer.alloc((totalBlocks - 1) * MCP_APP_FILE_BLOCK_BYTES + 123);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) % 256;
  let inFlight = 0;
  let maxInFlight = 0;
  const pending = new Map<number, () => void>();

  const read = vi.fn(async (_token: string, offset: number) => {
    if (offset === 0) {
      return {
        offset: 0,
        size: bytes.length,
        mimeType: 'model/gltf-binary',
        data: bytes.subarray(0, MCP_APP_FILE_BLOCK_BYTES).toString('base64'),
      };
    }
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise<void>(resolve => { pending.set(offset, resolve); });
    inFlight -= 1;
    return {
      offset,
      size: bytes.length,
      mimeType: 'model/gltf-binary',
      data: bytes.subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES).toString('base64'),
    };
  });

  const files = new McpAppRemoteFiles(viewId, read, { concurrency: 4 });
  const resolving = files.resolve(link(undefined, 'library:scene.glb'));
  await vi.waitFor(() => expect(pending.size).toBe(4));
  expect(maxInFlight).toBe(4);

  while (pending.size > 0) {
    const offsets = [...pending.keys()].sort((a, b) => b - a);
    for (const offset of offsets) {
      const release = pending.get(offset)!;
      pending.delete(offset);
      release();
    }
    await Promise.resolve();
    await Promise.resolve();
  }

  const resolved = await resolving;
  expect(maxInFlight).toBe(4);
  expect(read).toHaveBeenCalledTimes(totalBlocks);
  expect(fileOf(resolved)['cindy/file'].url).toBe(`data:model/gltf-binary;base64,${bytes.toString('base64')}`);
});

it('reuses disk cache with zero body bytes across reopened views, charges view budget, and handles mutation or revocation', async () => {
  const cache = createInMemoryFileCache();
  const payload = Buffer.alloc(5 * 1024 * 1024, 0x3b);
  const version1 = sha(payload);
  let currentBytes = payload;
  let currentVersion = version1;
  let authorized = true;
  let bodyBytesSent = 0;

  const desktopRead = vi.fn(async (_token: string, offset: number, options?: ReadMcpAppFileBlockOptions) => {
    if (!authorized) throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
    if (offset === 0 && options?.ifNoneMatch === currentVersion) {
      return { offset: 0, size: currentBytes.length, mimeType: 'model/gltf-binary', data: '', version: currentVersion, notModified: true };
    }
    const slice = currentBytes.subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES);
    bodyBytesSent += slice.byteLength;
    return {
      offset,
      size: currentBytes.length,
      mimeType: 'model/gltf-binary',
      data: slice.toString('base64'),
      ...(offset === 0 ? { version: currentVersion } : {}),
    };
  });

  const view1 = new McpAppRemoteFiles('view-1', desktopRead, { cache, fileCacheEnabled: true });
  const token1 = '00000000-0000-4000-8000-000000000011';
  const first = await view1.resolve(link(`cindy-mcp-app://view-1-view/__cindy/files/${token1}`, 'library:model.glb'));
  expect(fileOf(first)['cindy/file'].url).toBe(`data:model/gltf-binary;base64,${payload.toString('base64')}`);
  expect(bodyBytesSent).toBe(payload.length);
  expect(desktopRead).toHaveBeenCalledTimes(Math.ceil(payload.length / MCP_APP_FILE_BLOCK_BYTES));

  desktopRead.mockClear();
  bodyBytesSent = 0;
  const view2 = new McpAppRemoteFiles('view-2', desktopRead, { cache, fileCacheEnabled: true });
  const token2 = '00000000-0000-4000-8000-000000000022';
  const second = await view2.resolve(link(`cindy-mcp-app://view-2-view/__cindy/files/${token2}`, 'library:model.glb'));
  expect(fileOf(second)['cindy/file'].url).toBe(`data:model/gltf-binary;base64,${payload.toString('base64')}`);
  expect(bodyBytesSent).toBe(0);
  expect(desktopRead.mock.calls).toEqual([[token2, 0, { ifNoneMatch: version1 }]]);

  desktopRead.mockClear();
  bodyBytesSent = 0;
  cache.store.get('library:model.glb')!.base64 = 'CORRUPT';
  const readBase64Spy = vi.spyOn(cache, 'readBase64').mockResolvedValueOnce(null);
  const view3 = new McpAppRemoteFiles('view-3', desktopRead, { cache, fileCacheEnabled: true });
  const token3 = '00000000-0000-4000-8000-000000000033';
  const healed = await view3.resolve(link(`cindy-mcp-app://view-3-view/__cindy/files/${token3}`, 'library:model.glb'));
  expect(fileOf(healed)['cindy/file'].url).toBe(`data:model/gltf-binary;base64,${payload.toString('base64')}`);
  expect(desktopRead.mock.calls[0]).toEqual([token3, 0, { ifNoneMatch: version1 }]);
  expect(desktopRead.mock.calls[1]).toEqual([token3, 0]);
  readBase64Spy.mockRestore();

  desktopRead.mockClear();
  bodyBytesSent = 0;
  const mutated = Buffer.alloc(payload.length, 0x7e);
  currentBytes = mutated;
  currentVersion = sha(mutated);
  const view4 = new McpAppRemoteFiles('view-4', desktopRead, { cache, fileCacheEnabled: true });
  const token4 = '00000000-0000-4000-8000-000000000044';
  const refreshed = await view4.resolve(link(`cindy-mcp-app://view-4-view/__cindy/files/${token4}`, 'library:model.glb'));
  expect(fileOf(refreshed)['cindy/file'].url).toBe(`data:model/gltf-binary;base64,${mutated.toString('base64')}`);
  expect(bodyBytesSent).toBe(mutated.length);
  expect(cache.store.get('library:model.glb')?.version).toBe(currentVersion);

  authorized = false;
  const view5 = new McpAppRemoteFiles('view-5', desktopRead, { cache, fileCacheEnabled: true });
  const token5 = '00000000-0000-4000-8000-000000000055';
  const revoked = await view5.resolve(link(`cindy-mcp-app://view-5-view/__cindy/files/${token5}`, 'library:model.glb'));
  expect(fileOf(revoked)).toEqual({ keep: true });
  expect(cache.store.has('library:model.glb')).toBe(false);
});

it('rejects mid-transfer content mismatch without caching and skips ifNoneMatch for legacy desktop', async () => {
  const cache = createInMemoryFileCache();
  const original = Buffer.alloc(MCP_APP_FILE_BLOCK_BYTES + 16, 0x11);
  const altered = Buffer.alloc(MCP_APP_FILE_BLOCK_BYTES + 16, 0x22);
  const mismatchRead = vi.fn(async (_token: string, offset: number) => ({
    offset,
    size: original.length,
    mimeType: 'application/octet-stream',
    data: (offset === 0 ? original : altered).subarray(offset, offset + MCP_APP_FILE_BLOCK_BYTES).toString('base64'),
    ...(offset === 0 ? { version: sha(original) } : {}),
  }));
  const mismatchFiles = new McpAppRemoteFiles(viewId, mismatchRead, { cache, fileCacheEnabled: true });
  expect(fileOf(await mismatchFiles.resolve(link()))).toEqual({ keep: true });
  expect(cache.store.size).toBe(0);

  await cache.storeBase64('library:a.png', original.toString('base64'), 'image/png', original.length, sha(original));
  const legacyRead = blocks(original);
  const legacyFiles = new McpAppRemoteFiles(viewId, legacyRead, { cache, fileCacheEnabled: false });
  const resolved = await legacyFiles.resolve(link());
  expect(fileOf(resolved)['cindy/file'].url).toBe(`data:image/png;base64,${original.toString('base64')}`);
  expect(legacyRead.mock.calls.every(call => call.length === 2)).toBe(true);
});

it('aborts in-flight chunk reads cleanly when the view closes and charges cached hits against view budget', async () => {
  const abort = new AbortController();
  const bytes = Buffer.alloc(MCP_APP_FILE_BLOCK_BYTES * 6, 0x41);
  let block1Started!: () => void;
  const started = new Promise<void>(resolve => { block1Started = resolve; });
  const read = vi.fn(async (_token: string, offset: number, options?: ReadMcpAppFileBlockOptions) => {
    if (offset === 0) {
      return { offset: 0, size: bytes.length, mimeType: 'application/octet-stream', data: bytes.subarray(0, MCP_APP_FILE_BLOCK_BYTES).toString('base64') };
    }
    block1Started();
    await new Promise<void>((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('MCP_APP_VIEW_UNAVAILABLE')), { once: true });
    });
    return null;
  });
  const files = new McpAppRemoteFiles(viewId, read, { signal: abort.signal, concurrency: 2 });
  const pending = files.resolve(link());
  await started;
  abort.abort();
  expect(fileOf(await pending)).toEqual({ keep: true });
  expect(read.mock.calls.length).toBeLessThanOrEqual(3);

  const cache = createInMemoryFileCache();
  const chunk = Buffer.alloc(16 * 1024 * 1024, 0x55);
  const chunkVersion = sha(chunk);
  const chunkBase64 = chunk.toString('base64');
  for (const uri of ['library:one.bin', 'library:two.bin', 'library:three.bin']) {
    await cache.storeBase64(uri, chunkBase64, 'application/octet-stream', chunk.length, chunkVersion);
  }
  const hitRead = vi.fn(async () => ({
    offset: 0, size: chunk.length, mimeType: 'application/octet-stream', data: '', version: chunkVersion, notModified: true,
  }));
  const budgeted = new McpAppRemoteFiles(viewId, hitRead, { cache, fileCacheEnabled: true });
  const t1 = '00000000-0000-4000-8000-000000000101';
  const t2 = '00000000-0000-4000-8000-000000000102';
  const t3 = '00000000-0000-4000-8000-000000000103';
  const r1 = await budgeted.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${t1}`, 'library:one.bin'));
  const r2 = await budgeted.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${t2}`, 'library:two.bin'));
  const r3 = await budgeted.resolve(link(`cindy-mcp-app://${viewId}-view/__cindy/files/${t3}`, 'library:three.bin'));
  expect(fileOf(r1)['cindy/file']?.url).toMatch(/^data:application\/octet-stream;base64,/);
  expect(fileOf(r2)['cindy/file']?.url).toMatch(/^data:application\/octet-stream;base64,/);
  expect(fileOf(r3)['cindy/file']?.error).toEqual({
    code: MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT,
    size: chunk.length,
    maxBytes: MCP_APP_REMOTE_VIEW_MAX_BYTES,
  });
});
