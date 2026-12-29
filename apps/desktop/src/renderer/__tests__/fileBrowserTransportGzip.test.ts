import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '../contexts/dataOwnerGeneration';
import { __testing as remoteDataOwnerPushFenceTesting } from '../lib/remoteDataOwnerPushFence';

type InvokeMock = ReturnType<typeof vi.fn>;
type RemotePush = {
  deviceId: string;
  channel: string;
  payload: unknown;
  ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number };
};

const BIG = 'markdown 正文内容\n'.repeat(8000);
const SMALL = 'short content';

let invokeMock: InvokeMock;
let remotePushHandler: ((push: RemotePush, localOwnerStamp?: unknown) => void) | undefined;
let transport: typeof import('../lib/fileBrowserTransport');

function opArgs(n: number): Record<string, unknown> {
  return invokeMock.mock.calls[n][2][0] as Record<string, unknown>;
}

beforeEach(async () => {
  invokeMock = vi.fn();
  remotePushHandler = undefined;
  dataOwnerGenerationTesting.reset();
  remoteDataOwnerPushFenceTesting.reset();
  vi.stubGlobal('window', {
    electronAPI: {
      deviceLink: {
        invoke: invokeMock,
        onRemotePush: (handler: (push: RemotePush, localOwnerStamp?: unknown) => void) => {
          remotePushHandler = handler;
          return () => {
            if (remotePushHandler === handler) remotePushHandler = undefined;
          };
        },
      },
    },
  });
  transport = await import('../lib/fileBrowserTransport');
});

afterEach(() => {
  remoteDataOwnerPushFenceTesting.reset();
  dataOwnerGenerationTesting.reset();
  vi.unstubAllGlobals();
});

let seq = 0;
const freshDevice = () => `dev-${Date.now().toString(36)}-${seq++}`;

describe('fileBrowserTransport gzip write gate', () => {
  it('compresses large writes only after caps confirms, and caches the probe', async () => {
    const deviceId = freshDevice();
    invokeMock.mockImplementation(async (_d: string, _c: string, [args]: [Record<string, unknown>]) => {
      if (args.op === 'caps') return { ok: true, gzip: true };
      if (args.op === 'writeFile') return { ok: true, size: 144_000, mtimeMs: 1 };
      throw new Error(`unexpected op ${String(args.op)}`);
    });
    const api = transport.fileBrowserApiFor(deviceId);
    const res = await api.writeFile({ workdir: '/w', relPath: 'a.md', content: BIG });
    expect(res).toMatchObject({ ok: true });

    expect(opArgs(0).op).toBe('caps');
    const write = opArgs(1);
    expect(write.op).toBe('writeFile');
    expect(write.content).toBeUndefined();
    expect(gunzipSync(Buffer.from(write.contentGz as string, 'base64')).toString('utf8')).toBe(BIG);

    await api.writeFile({ workdir: '/w', relPath: 'a.md', content: BIG });
    const opsAfter = invokeMock.mock.calls.map((c) => (c[2][0] as { op: string }).op);
    expect(opsAfter.filter((o) => o === 'caps')).toHaveLength(1);
  });

  it('old target (unknown op: caps) gets plaintext writes, negative-cached', async () => {
    const deviceId = freshDevice();
    invokeMock.mockImplementation(async (_d: string, _c: string, [args]: [Record<string, unknown>]) => {
      if (args.op === 'caps') return { ok: false, message: 'unknown op: caps' };
      if (args.op === 'writeFile') return { ok: true, size: 144_000, mtimeMs: 1 };
      throw new Error(`unexpected op ${String(args.op)}`);
    });
    const api = transport.fileBrowserApiFor(deviceId);
    await api.writeFile({ workdir: '/w', relPath: 'a.md', content: BIG });
    const write = opArgs(1);
    expect(write.op).toBe('writeFile');
    expect(write.content).toBe(BIG);
    expect(write.contentGz).toBeUndefined();
  });

  it('self-heals when stale caps hits a downgraded target (size=0 → plaintext resend + negative cache)', async () => {
    const deviceId = freshDevice();
    invokeMock.mockImplementation(async (_d: string, _c: string, [args]: [Record<string, unknown>]) => {
      if (args.op === 'caps') return { ok: true, gzip: true };
      if (args.op === 'writeFile') {
        return typeof args.contentGz === 'string'
          ? { ok: true, size: 0, mtimeMs: 1 }
          : { ok: true, size: 144_000, mtimeMs: 2 };
      }
      throw new Error(`unexpected op ${String(args.op)}`);
    });
    const api = transport.fileBrowserApiFor(deviceId);
    const res = (await api.writeFile({ workdir: '/w', relPath: 'a.md', content: BIG })) as {
      ok: boolean;
      size: number;
    };
    expect(res.ok).toBe(true);
    expect(res.size).toBe(144_000);
    const ops = invokeMock.mock.calls.map((c) => c[2][0] as Record<string, unknown>);
    const writes = ops.filter((a) => a.op === 'writeFile');
    expect(writes).toHaveLength(2);
    expect(typeof writes[0].contentGz).toBe('string');
    expect(writes[1].content).toBe(BIG);

    await api.writeFile({ workdir: '/w', relPath: 'a.md', content: BIG });
    const afterOps = invokeMock.mock.calls.map((c) => c[2][0] as Record<string, unknown>);
    const lastWrite = afterOps[afterOps.length - 1];
    expect(lastWrite.op).toBe('writeFile');
    expect(lastWrite.content).toBe(BIG);
    expect(lastWrite.contentGz).toBeUndefined();
    expect(afterOps.filter((a) => a.op === 'caps')).toHaveLength(1);
  });

  it('falls back to plaintext when compressed payload exceeds the frame budget', async () => {
    const deviceId = freshDevice();
    const incompressible = randomBytes(1_400_000).toString('base64');
    invokeMock.mockImplementation(async (_d: string, _c: string, [args]: [Record<string, unknown>]) => {
      if (args.op === 'caps') return { ok: true, gzip: true };
      if (args.op === 'writeFile') return { ok: true, size: incompressible.length, mtimeMs: 1 };
      throw new Error(`unexpected op ${String(args.op)}`);
    });
    const api = transport.fileBrowserApiFor(deviceId);
    const res = await api.writeFile({ workdir: '/w', relPath: 'noise.txt', content: incompressible });
    expect(res).toMatchObject({ ok: true });
    const writes = invokeMock.mock.calls
      .map((c) => c[2][0] as Record<string, unknown>)
      .filter((a) => a.op === 'writeFile');
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toBe(incompressible);
    expect(writes[0].contentGz).toBeUndefined();
  });

  it.each([
    ['compressed', BIG],
    ['over-budget plaintext', randomBytes(1_400_000).toString('base64')],
  ])('surfaces a failed %s write without sending the file again', async (_label, content) => {
    const failure = new Error('invoke timeout');
    let writes = 0;
    invokeMock.mockImplementation(async (_d: string, _c: string, [args]: [Record<string, unknown>]) => {
      if (args.op === 'caps') return { ok: true, gzip: true };
      writes += 1;
      if (writes === 1) throw failure;
      return { ok: true, size: content.length, mtimeMs: 2 };
    });
    const api = transport.fileBrowserApiFor(freshDevice());
    await expect(api.writeFile({ workdir: '/w', relPath: 'a.md', content })).rejects.toBe(failure);
    expect(writes).toBe(1);
  });

  it('writes plaintext once when local compression fails', async () => {
    invokeMock.mockImplementation(async (_d: string, _c: string, [args]: [Record<string, unknown>]) =>
      args.op === 'caps' ? { ok: true, gzip: true } : { ok: true, size: 144_000, mtimeMs: 1 },
    );
    vi.stubGlobal('CompressionStream', class {
      constructor() {
        throw new Error('gzip unavailable');
      }
    });
    const api = transport.fileBrowserApiFor(freshDevice());
    await expect(api.writeFile({ workdir: '/w', relPath: 'a.md', content: BIG })).resolves.toMatchObject({ ok: true });
    const writes = invokeMock.mock.calls
      .map((c) => c[2][0] as Record<string, unknown>)
      .filter((a) => a.op === 'writeFile');
    expect(writes).toHaveLength(1);
    expect(writes[0].content).toBe(BIG);
    expect(writes[0].contentGz).toBeUndefined();
  });

  it('small writes skip probing and compression entirely', async () => {
    const deviceId = freshDevice();
    invokeMock.mockImplementation(async () => ({ ok: true, size: 13, mtimeMs: 1 }));
    const api = transport.fileBrowserApiFor(deviceId);
    await api.writeFile({ workdir: '/w', relPath: 'a.md', content: SMALL });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(opArgs(0)).toMatchObject({ op: 'writeFile', content: SMALL });
  });
});

describe('fileBrowserTransport gzip read decode', () => {
  it('requests acceptGzip and transparently decodes gzip-encoded content', async () => {
    const deviceId = freshDevice();
    const original = '中文大文档内容。\n'.repeat(1000);
    const gzB64 = gzipSync(Buffer.from(original, 'utf8')).toString('base64');
    invokeMock.mockResolvedValue({
      ok: true,
      data: { relPath: 'a.md', content: gzB64, contentEncoding: 'gzip', size: 999, mtimeMs: 1, truncated: false },
    });
    const api = transport.fileBrowserApiFor(deviceId);
    const res = (await api.readFile({ workdir: '/w', relPath: 'a.md' })) as {
      ok: true;
      data: { content: string; truncated: boolean } & { contentEncoding?: string };
    };
    expect(opArgs(0)).toMatchObject({ op: 'readFile', acceptGzip: true });
    expect(res.ok).toBe(true);
    expect(res.data.content).toBe(original);
    expect(res.data.contentEncoding).toBeUndefined();
    expect(res.data.truncated).toBe(false);
  });

  it('passes plaintext read results through untouched', async () => {
    const deviceId = freshDevice();
    invokeMock.mockResolvedValue({
      ok: true,
      data: { relPath: 'a.md', content: 'plain', size: 5, mtimeMs: 1, truncated: false },
    });
    const api = transport.fileBrowserApiFor(deviceId);
    const res = (await api.readFile({ workdir: '/w', relPath: 'a.md' })) as { ok: true; data: { content: string } };
    expect(res.data.content).toBe('plain');
  });
});

describe('fileBrowserTransport text encoding', () => {
  it.each([
    { from: 'reported by the device', data: { content: 'a\uFFFD', notUtf8: false }, expected: false },
    { from: 'missing from an older device with damaged text', data: { content: 'a\uFFFD' }, expected: true },
    { from: 'missing from an older device with clean text', data: { content: '你好' }, expected: false },
  ])('uses the encoding flag $from', async ({ data, expected }) => {
    invokeMock.mockResolvedValue({ ok: true, data: { relPath: 'a.txt', size: 1, mtimeMs: 1, truncated: false, ...data } });
    const res = await transport.fileBrowserApiFor(freshDevice()).readFile({ workdir: '/w', relPath: 'a.txt' });
    expect(res).toMatchObject({ ok: true, data: { content: data.content, notUtf8: expected } });
  });
});

describe('fileBrowserTransport owner fence', () => {
  it('rejects stale local-owner frames before they can advance the remote fence', () => {
    const cb = vi.fn();
    setDataOwnerGeneration('owner-b', 8);
    transport.onFileTreeEventFor('device-1', cb);

    const stalePush = {
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload: {
        workdir: '/w',
        type: 'change' as const,
        relPath: 'src/a.ts',
      },
      ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 5 },
    };
    remotePushHandler?.(stalePush, { dataOwnerId: 'owner-b', ownerGeneration: 7 });
    expect(cb).not.toHaveBeenCalled();

    remotePushHandler?.(
      {
        ...stalePush,
        ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 1 },
      },
      { dataOwnerId: 'owner-b', ownerGeneration: 8 },
    );
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('tracks remote generations per device and closes legacy downgrade after a stamp', () => {
    const cb = vi.fn();
    setDataOwnerGeneration('owner-b', 8);
    transport.onFileTreeEventFor('device-1', cb);

    const payload = {
      workdir: '/w',
      type: 'change' as const,
      relPath: 'src/a.ts',
    };
    remotePushHandler?.({
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload,
    });
    remotePushHandler?.({
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload,
      ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 1 },
    });
    expect(cb).toHaveBeenCalledTimes(2);

    remotePushHandler?.({
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload,
    });
    remotePushHandler?.({
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload,
      ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 0 },
    });
    remotePushHandler?.({
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload,
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 9 },
    });
    expect(cb).toHaveBeenCalledTimes(2);

    remotePushHandler?.({
      deviceId: 'device-1',
      channel: 'maker:file-browser:event',
      payload,
      ownerStamp: { dataOwnerId: 'owner-b', ownerGeneration: 2 },
    });
    expect(cb).toHaveBeenCalledTimes(3);
  });
});
