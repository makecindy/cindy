import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, truncate } from 'node:fs/promises';
import { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const mock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  settings: { remoteControlEnabled: true, revokedControllers: [] as string[] },
  current: true,
  resolve: vi.fn(),
  iceConfig: vi.fn(async () => []),
  ready: vi.fn(async () => {}),
  replyDelay: 0,
  sent: [] as string[],
  commands: [] as Record<string, any>[],
  commandReply: vi.fn((_action: string): string | undefined => 'v=0'),
  now: undefined as number | undefined,
  userData: '',
  receiving: undefined as undefined | { sink: string; reply: () => void },
  closeCommands: [] as string[],
  contentsMode: 'live' as 'live' | 'destroyed-getter' | 'send-throws' | 'destroyed-contents',
  appOn: vi.fn(),
}));
vi.mock('@cindy/device-link', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/device-link')>();
  return {
    ...actual,
    createPeerTransferCooldown: () =>
      actual.createPeerTransferCooldown(() => mock.now ?? Date.now()),
  };
});
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, createHash: vi.fn(actual.createHash) };
});
vi.mock('electron', () => ({
  ipcMain: { handle: (key: string, fn: (...args: any[]) => any) => mock.handlers.set(key, fn) },
  app: {
    on: mock.appOn,
    getPath: (kind: string) => kind === 'userData' && mock.userData ? mock.userData : os.tmpdir(),
  },
}));
vi.mock('../../appSessionState', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'cache-owner' }),
  activeOwnerScopeKey: () => 'cache-owner:0',
}));
vi.mock('../mediaTransfer.desktop', () => ({ removeRemote: vi.fn() }));
vi.mock('../mediaFetch.desktop', () => ({ resolveAuthorizedMedia: mock.resolve }));
vi.mock('../settings-store.desktop', () => ({ readDeviceLinkSettings: () => mock.settings }));
vi.mock('../broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}),
  isDataOwnerBroadcastScopeCurrent: () => mock.current,
}));
vi.mock('../../remote-desktop/iceConfig', () => ({ loadDesktopIceServers: mock.iceConfig }));
vi.mock('../../remote-desktop/captureWindow', () => ({
  DesktopCaptureWindow: class {
    private liveContents: any = null;
    get contents() {
      if (mock.contentsMode === 'destroyed-getter') throw new TypeError('Object has been destroyed');
      return this.liveContents;
    }
    async start() {
      await mock.ready();
      this.liveContents = {
        isDestroyed: () => mock.contentsMode === 'destroyed-contents',
        send: (_channel: string, id: string, c: { action: string; connection?: string; sink?: string }) => {
          if (mock.contentsMode === 'send-throws') throw new TypeError('Object has been destroyed');
          if (c.action === 'close') {
            if (c.connection) mock.closeCommands.push(c.connection);
            return;
          }
          mock.sent.push(c.action);
          mock.commands.push(c);
          const reply = () =>
            mock.handlers.get('file-peer:host:reply')!({}, id, true, mock.commandReply(c.action));
          if (c.action === 'receive') {
            mock.receiving = { sink: c.sink!, reply };
            return;
          }
          if (mock.replyDelay) setTimeout(reply, mock.replyDelay);
          else reply();
        },
      };
    }
    dispose() {
      this.liveContents = null;
    }
    assertSender() {}
    retiringSender() {
      return false;
    }
    registered() {}
  },
}));
import {
  registerFilePeerIpc,
  requestFilePeer,
  setFilePeerStreamTransport,
  stopFilePeerStreams,
  stopFilePeers,
  tryPeerInvoke,
  tryPeerFile,
  tryPeerFileRange,
  tryUploadPeerAttachment,
  releaseUploadedPeerAttachment,
} from '../filePeer';
import { readRemoteDeviceFile } from '../fileAccess';
import { DesktopCaptureWindow } from '../../remote-desktop/captureWindow';
import { createHash } from 'node:crypto';
import { isSourceFileAccessError } from '../sourceFileError';

describe('peer attachment upload preflight', () => {
  it.each(['EPERM', 'EACCES'])('keeps the peer usable after source open fails with %s', async code => {
    const source = path.resolve('unreadable-inventory.xlsx');
    const error = Object.assign(new Error(`${code}: open '${source}'`), { code, syscall: 'open', path: source });
    const open = vi.spyOn(fsPromises, 'open').mockRejectedValueOnce(error);
    const invoke = vi.fn(async () => ({ ok: true, result: { version: 1 } }));
    const peer = `source-access-${code}`;
    try {
      const failure = await tryUploadPeerAttachment(peer, source, undefined, invoke).catch(error => error);
      expect(failure).toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
      expect(String(failure)).not.toContain(source);
      expect(failure).not.toHaveProperty('path');
      expect(failure).not.toHaveProperty('cause');
      expect(invoke).not.toHaveBeenCalled();
      await tryUploadPeerAttachment(peer, Buffer.from('readable copy'), undefined, invoke);
      expect(invoke).toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('checks the peer before reading a large file and never connects to an old peer', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-peer-upload-'));
    try {
      const file = path.join(dir, 'movie.mov');
      await writeFile(file, '');
      await truncate(file, 3 * 1024 ** 3);
      const invoke = vi.fn(async () => ({
        ok: true,
        result: { version: 1, streaming: true, attachments: true },
      }));
      vi.mocked(createHash).mockClear();
      expect(await tryUploadPeerAttachment('old-large-peer', file, 'video/quicktime', invoke)).toBeNull();
      expect(invoke.mock.calls.map((call) => (call as unknown[])[2])).toEqual([[{ action: 'caps' }]]);
      expect(createHash).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('authorized file peer source', () => {
  it.each(['direct', 'relay', 'failed', 'cancel', 'revoked'] as const)(
    'reprobes between slow files and preserves the usable connection when candidate is %s',
    async candidatePath => {
      const realNow = Date.now.bind(Date);
      let offset = 0, offers = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
      const abort = new AbortController();
      const closed: string[] = [];
      const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
        const request = args[0] as { action: string; connection?: string };
        if (request.action === 'caps') return { ok: true, result: { version: 1, streaming: true, sessionBound: true } };
        if (request.action === 'close') { closed.push(request.connection!); return { ok: true }; }
        if (request.action === 'open') return { ok: true, result: { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain' } };
        offers++;
        if (offers === 2 && candidatePath === 'failed') throw new Error('offer failed');
        if (offers === 2 && candidatePath === 'cancel') abort.abort();
        if (offers === 2 && candidatePath === 'revoked') stopFilePeers('route-peer');
        return { ok: true, result: { connection: offers === 1 ? 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' : 'cccccccc-cccc-cccc-cccc-cccccccccccc', sdp: 'v=0' } };
      });
      mock.commandReply.mockImplementation(action => action === 'stats'
        ? JSON.stringify({ path: offers > 1 ? candidatePath : 'relay' }) : 'v=0');
      const finish = async () => {
        await vi.waitFor(() => expect(mock.receiving).toBeDefined());
        await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, 'aGVsbG8=');
        mock.receiving!.reply();
        mock.receiving = undefined;
      };
      try {
        const first = tryPeerFile('route-peer', 'xdt-file://test', invoke);
        await vi.waitFor(() => expect(mock.receiving).toBeDefined());
        offset += 16_000;
        await finish();
        await (await first)?.dispose();
        const other = await connect('other-peer');
        const oldConnection = mock.commands.find(c => c.action === 'receive')!.connection;
        const second = tryPeerFile('route-peer', 'xdt-file://test', invoke, abort.signal);
        if (candidatePath === 'cancel' || candidatePath === 'revoked') {
          await expect(second).rejects.toThrow('FILE_PEER_CANCELLED');
          expect(mock.commands.filter(c => c.action === 'receive')).toHaveLength(1);
          expect(closed).toContain('cccccccc-cccc-cccc-cccc-cccccccccccc');
          const source = await open(other.connection, 'other-peer');
          expect(await read(other.connection, source.ticket, 0)).toBe('aGVsbG8=');
          return;
        }
        await finish();
        await (await second)?.dispose();
        expect(offers).toBe(2);
        const source = await open(other.connection, 'other-peer');
        expect(await read(other.connection, source.ticket, 0)).toBe('aGVsbG8=');
        const current = mock.commands.filter(c => c.action === 'receive').at(-1)!.connection;
        expect(current === oldConnection).toBe(candidatePath !== 'direct');
        expect(closed.includes('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(candidatePath === 'direct');
        if (candidatePath === 'direct') offset += 61_000;
        const third = tryPeerFile('route-peer', 'xdt-file://test', invoke);
        await finish();
        await (await third)?.dispose();
        expect(offers).toBe(2);
      } finally { clock.mockRestore(); }
    },
  );
  it.each([0, 15_001])(
    'preserves a file receive after concurrent RPC failure (reply delay %i)',
    async (delay) => {
      const peer = 'concurrent-read-peer';
      const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
        const action = (args[0] as { action: string }).action;
        return {
          ok: true,
          result:
            action === 'caps'
              ? { version: 1, streaming: true }
              : action === 'open'
                ? {
                    ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
                    size: 5,
                    mimeType: 'text/plain',
                  }
                : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
        };
      });
      const progress = vi.fn().mockImplementationOnce(() => {
        throw new Error('observer failed');
      });
      const transfer = tryPeerFile(peer, 'xdt-file://test', invoke, undefined, progress);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      expect(progress).toHaveBeenLastCalledWith(0, 5);
      mock.replyDelay = delay;
      let next = 0;
      const chunks = ['aA==', 'ZQ==', 'bA=='];
      const flowing = delay ? setInterval(() => {
        const offset = next++;
        if (offset < chunks.length)
          void mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, offset, chunks[offset]);
      }, 4000) : undefined;
      expect(
        await tryPeerInvoke(peer, 'file-browser:remote-op', [{ op: 'readFile' }], invoke),
      ).toBeNull();
      clearInterval(flowing);
      if (!delay) await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, 'aGU=');
      expect(progress).toHaveBeenLastCalledWith(delay ? 3 : 2, 5);
      await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, delay ? 3 : 2, delay ? 'bG8=' : 'bGxv');
      expect(progress).toHaveBeenLastCalledWith(5, 5);
      mock.receiving!.reply();
      const result = await transfer;
      expect(result?.size).toBe(5);
      await result?.dispose();
      expect(progress.mock.calls.map(([received]) => received)).toEqual(delay ? [0, 1, 2, 3, 5] : [0, 2, 5]);
    },
    20_000,
  );
  it.each(['abort', 'owner'] as const)(
    'stops receive progress after %s invalidation',
    async (reason) => {
      const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
        const action = (args[0] as { action: string }).action;
        return {
          ok: true,
          result:
            action === 'caps'
              ? { version: 1, streaming: true }
              : action === 'open'
                ? {
                    ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
                    size: 5,
                    mimeType: 'text/plain',
                  }
                : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
        };
      });
      const abort = new AbortController();
      const progress = vi.fn();
      const pending = tryPeerFile(
        `invalidated-${reason}`,
        'xdt-file://test',
        invoke,
        abort.signal,
        progress,
      );
      const rejected = expect(pending).rejects.toThrow('FILE_PEER_CANCELLED');
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      const receive = mock.receiving!;
      await mock.handlers.get('file-peer:host:write')!({}, receive.sink, 0, 'aGU=');
      if (reason === 'abort') {
        abort.abort();
        await expect(
          mock.handlers.get('file-peer:host:write')!({}, receive.sink, 2, 'bGxv'),
        ).rejects.toThrow('FILE_PEER_BLOCK');
      } else {
        mock.current = false;
        await expect(
          mock.handlers.get('file-peer:host:write')!({}, receive.sink, 2, 'bGxv'),
        ).rejects.toThrow('FILE_PEER_CLOSED');
        receive.reply();
      }
      await rejected;
      expect(progress.mock.calls).toEqual([
        [0, 5],
        [2, 5],
      ]);
    },
  );
  it('reuses file connections for reads, preserves application errors and cools down transport failures', async () => {
    const peer = 'warm-recovery-peer';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      const action = (args[0] as { action: string }).action;
      return {
        ok: true,
        result:
          action === 'caps'
            ? { version: 1, streaming: true }
            : action === 'open' ? { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain' }
            : {
                connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
                sdp: 'v=0',
              },
      };
    });
    const read = () => tryPeerInvoke(peer, 'file-browser:remote-op', [{ op: 'readFile' }], invoke);
    const fetchFile = async () => {
      mock.receiving = undefined;
      const promise = tryPeerFile(peer, 'test-file', invoke);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, Buffer.from('hello').toString('base64'));
      mock.receiving!.reply();
      const result = await promise;
      expect(result).not.toBeNull();
      await result!.dispose();
    };
    mock.commandReply.mockImplementation((action) =>
      action === 'invoke' ? JSON.stringify({ ok: false, error: 'FILE_NOT_FOUND' }) : 'v=0',
    );
    expect(await read()).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    await fetchFile();
    await vi.waitFor(() => expect(mock.commandReply).toHaveBeenCalledWith('stats'));
    expect(await read()).toEqual({ ok: false, error: 'FILE_NOT_FOUND' });
    expect(invoke.mock.calls.filter((call) => (call[2][0] as any).action === 'caps')).toHaveLength(
      1,
    );
    mock.commandReply.mockReturnValue('broken-json');
    expect(await read()).toBeNull();
    for (let i = 0; i < 3; i++) expect(await read()).toBeNull();
    expect(invoke.mock.calls.filter((call) => (call[2][0] as any).action === 'caps')).toHaveLength(
      1,
    );
    mock.now = Date.now() + 30_001;
    try {
      mock.commandReply
        .mockClear()
        .mockImplementation((action) =>
          action === 'invoke' ? JSON.stringify({ ok: true, result: 'recovered' }) : 'v=0',
        );
      expect(await read()).toBeNull();
      await fetchFile();
      await vi.waitFor(() => expect(mock.commandReply).toHaveBeenCalledWith('stats'));
      expect(await read()).toEqual({ ok: true, result: 'recovered' });
      expect(
        invoke.mock.calls.filter((call) => (call[2][0] as any).action === 'caps'),
      ).toHaveLength(2);
    } finally {
      mock.now = undefined;
    }
  });
  it('does not create a file connection for ordinary cold reads', async () => {
    const invoke = vi.fn();
    expect(
      await tryPeerInvoke('cold-peer', 'file-browser:remote-op', [{ op: 'listDir' }], invoke),
    ).toBeNull();
    expect(
      await tryPeerInvoke('cold-peer', 'file-browser:remote-op', [{ op: 'readFile' }], invoke),
    ).toBeNull();
    expect(
      await tryPeerInvoke('cold-peer', 'file-browser:remote-op', [{ op: 'listDir' }], invoke),
    ).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
  it('reuses host dispatch for peer reads and rechecks revocation without closing another peer', async () => {
    const invoke = vi.fn(async () => ({ ok: true, result: 'preview' }));
    const { connection } = (await requestFilePeer(
      'a',
      { action: 'offer', sdp: 'v=0' },
      invoke,
    )) as { connection: string };
    const read = (channel: string, args: unknown[]) =>
      mock.handlers.get('file-peer:host:invoke')!(
        {},
        connection,
        JSON.stringify({ channel, args }),
      );
    expect(JSON.parse(await read('file-browser:remote-op', [{ op: 'readFile' }]))).toEqual({
      ok: true,
      result: 'preview',
    });
    await expect(read('maker:send', [{}])).rejects.toThrow('DENIED');
    mock.settings.revokedControllers.push('a');
    await expect(read('file-browser:remote-op', [{ op: 'readFile' }])).rejects.toThrow('REVOKED');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  let directory: string, file: string;
  let disposeFilePeers: () => void;
  beforeEach(async () => {
    mock.current = true;
    mock.receiving = undefined;
    mock.now = undefined;
    mock.sent.length = 0;
    mock.commands.length = 0;
    mock.closeCommands.length = 0;
    mock.contentsMode = 'live';
    mock.iceConfig.mockReset().mockResolvedValue([]);
    mock.ready.mockReset().mockResolvedValue();
    mock.replyDelay = 0;
    mock.commandReply.mockReset().mockReturnValue('v=0');
    mock.settings = { remoteControlEnabled: true, revokedControllers: [] };
    mock.handlers.clear();
    mock.appOn.mockClear();
    disposeFilePeers = registerFilePeerIpc();
    directory = await mkdtemp(path.join(os.tmpdir(), 'cindy-file-peer-test-'));
    file = path.join(directory, 'input');
    await writeFile(file, 'hello');
    mock.resolve
      .mockReset()
      .mockResolvedValue({ absPath: file, mimeType: 'text/plain', maxBytes: 100 });
  });
  afterEach(async () => {
    stopFilePeers();
    await rm(directory, { recursive: true, force: true });
  });
  async function connect(peer = 'device-a') {
    return (await requestFilePeer(peer, { action: 'offer', sdp: 'v=0' })) as { connection: string };
  }
  async function open(connection: string, peer = 'device-a') {
    return (await requestFilePeer(peer, {
      action: 'open',
      connection,
      url: 'xdt-file://local/?path=/test',
    })) as { ticket: string; size: number; version: string };
  }
  it.each([['.mp4', 'video/mp4'], ['.MP4', 'video/mp4'], ['mp4', 'video/mp4'], ['.webm', 'video/webm'], ['.html', 'text/html']])(
    'returns playable direct-file metadata for extension %s', async (uploadExtHint, mimeType) => {
      mock.resolve.mockResolvedValue({ absPath: file, uploadExtHint, maxBytes: 100 });
      const { connection } = await connect();
      await expect(open(connection)).resolves.toMatchObject({ mimeType, size: 5 });
    },
  );
  const read = (connection: string, ticket: string, offset: number, requestedBytes?: number) =>
    mock.handlers.get('file-peer:host:read')!({}, connection, ticket, offset, requestedBytes);
  it('keeps negotiated connections until release, isolates transport failure and still expires stalled files', async () => {
    vi.useFakeTimers();
    try {
      const bind = async (peer: string) => (await requestFilePeer(peer, { action: 'offer', sdp: 'v=0', sessionBound: true })) as { connection: string };
      const a = await bind('device-a'), b = await bind('device-b');
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await mock.handlers.get('file-peer:host:closed')!({}, a.connection);
      await expect(open(a.connection)).rejects.toThrow('FILE_PEER_CLOSED');
      const source = await open(b.connection, 'device-b');
      expect(await read(b.connection, source.ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
      await vi.advanceTimersByTimeAsync(60_001);
      await expect(read(b.connection, source.ticket, 5)).rejects.toThrow();
      const c = await bind('device-c');
      stopFilePeers('device-c');
      await expect(open(c.connection, 'device-c')).rejects.toThrow('FILE_PEER_CLOSED');
    } finally { vi.useRealTimers(); }
  });
  const receiveInvoke = (version?: string) => vi.fn(async (_peer: string, _channel: string, [request]: any[]) => ({
    ok: true,
    result: request.action === 'caps' ? { version: 1, streaming: true, idleMs: 300_000 }
      : request.action === 'open' ? { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain', version }
      : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
  }));
  it.each([false, true])('cancels pending caps and queued reads on release (all=%s), without reconnecting', async (all) => {
    let answer!: (value: any) => void;
    const invoke = vi.fn(() => new Promise<any>(resolve => { answer = resolve; }));
    const first = tryPeerFile('released-peer', 'first', invoke);
    const second = tryPeerFile('released-peer', 'second', invoke);
    const failures = Promise.all([
      expect(first).rejects.toThrow('FILE_PEER_CANCELLED'),
      expect(second).rejects.toThrow('FILE_PEER_CANCELLED'),
    ]);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    stopFilePeers(all ? undefined : 'released-peer');
    answer({ ok: true, result: { version: 1, sessionBound: true } });
    await failures;
    expect(invoke).toHaveBeenCalledOnce();
    expect(mock.sent).not.toContain('offer');
    const fresh = receiveInvoke();
    const read = tryPeerFile('released-peer', 'third', fresh);
    await vi.waitFor(() => expect(mock.receiving).toBeDefined());
    await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, 'aGVsbG8=');
    mock.receiving!.reply();
    const result = await read;
    expect(result?.size).toBe(5);
    await result?.dispose();
  });
  it.each(
    (['offer', 'receive', 'idle'] as const).flatMap(stage =>
      (['abort', 'stop', 'owner'] as const).map(reason => ({ stage, reason }))),
  )('closes only the original owner connection after $reason during $stage', async ({ stage, reason }) => {
    const peer = `adapter-close-${stage}-${reason}`;
    const remote = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    let answer!: (value: { ok: boolean; result: unknown }) => void;
    const invoke = vi.fn(async (_peer: string, channel: string, [request]: any[]) => {
      if (channel === 'device-link:media:fetch')
        return { ok: true, result: { ossKey: '', size: 5, mimeType: 'text/plain', transferRequired: true } };
      if (request.action === 'caps') return { ok: true, result: { version: 1, sessionBound: true } };
      if (request.action === 'offer' && stage === 'offer')
        return new Promise<{ ok: boolean; result: unknown }>(resolve => { answer = resolve; });
      if (request.action === 'open')
        return { ok: true, result: { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain' } };
      return { ok: true, result: { connection: remote, sdp: 'v=0' } };
    });
    const abort = new AbortController();
    const fallback = vi.fn();
    const pending = readRemoteDeviceFile(peer, 'xdt-file://test', invoke, { signal: abort.signal, fallback });
    const rejected = stage === 'idle' ? undefined : expect(pending).rejects.toThrow('FILE_PEER_CANCELLED');
    if (stage === 'offer') await vi.waitFor(() => expect(answer).toBeDefined());
    else {
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      if (stage === 'idle') {
        await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, 'aGVsbG8=');
        mock.receiving!.reply();
        const result = await pending;
        if ('dispose' in result) await result.dispose();
      }
    }
    if (reason === 'owner') mock.current = false;
    if (reason === 'abort') abort.abort();
    if (reason !== 'abort' || stage === 'idle') stopFilePeers(peer);
    if (stage === 'offer') answer({ ok: true, result: { connection: remote, sdp: 'v=0' } });
    await rejected;
    const closes = invoke.mock.calls.filter(([, channel, [request]]) =>
      channel === 'device-link:file-peer' && request.action === 'close');
    if (reason === 'owner') expect(closes).toHaveLength(0);
    else expect(closes.length).toBeGreaterThan(0);
    for (const [target, , requests] of closes)
      expect([target, requests]).toEqual([peer, [{ action: 'close', connection: remote }]]);
    if (stage === 'offer') {
      expect(mock.sent).not.toContain('answer');
      expect(invoke.mock.calls.some(([, , [request]]) => request.action === 'open')).toBe(false);
    }
    expect(fallback).not.toHaveBeenCalled();
  });

  it('falls back a stalled file while another peer keeps writing and completes', async () => {
    vi.useFakeTimers();
    try {
      const invoke = receiveInvoke();
      const stalled = tryPeerFile('slow-file', 'url', invoke);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      mock.receiving = undefined;
      const healthy = tryPeerFile('healthy-file', 'url', invoke);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      const sink = mock.receiving!;
      for (let offset = 0; offset < 5; offset++) {
        await mock.handlers.get('file-peer:host:write')!({}, sink.sink, offset, 'YQ==');
        await vi.advanceTimersByTimeAsync(3200);
      }
      await expect(stalled).resolves.toBeNull();
      sink.reply();
      const result = await healthy;
      expect(await fsPromises.readFile(result!.path, 'utf8')).toBe('aaaaa');
      await result!.dispose();
      const calls = invoke.mock.calls.length;
      await expect(tryPeerFile('slow-file', 'next', invoke)).resolves.toBeNull();
      expect(invoke.mock.calls.length).toBe(calls);
    } finally { vi.useRealTimers(); }
  });
  it('delivers a validated cache hit while another file owns the peer connection', async () => {
    mock.userData = await mkdtemp(path.join(os.tmpdir(), 'peer-busy-cache-'));
    const metadata = { version: 'a'.repeat(64), size: 5, mimeType: 'text/plain' };
    const invoke = receiveInvoke(metadata.version);
    const peer = 'cache-while-busy';
    const finish = async () => {
      await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, Buffer.from('hello').toString('base64'));
      mock.receiving!.reply();
    };
    try {
      const original = tryPeerFile(peer, 'cached', invoke, undefined, undefined, metadata);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      await finish();
      await (await original)?.dispose();
      mock.receiving = undefined;
      const large = tryPeerFile(peer, 'large', invoke);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      const calls = invoke.mock.calls.length;
      const hit = await tryPeerFile(peer, 'cached', invoke, undefined, undefined, metadata);
      expect(await readFile(hit!.path, 'utf8')).toBe('hello');
      expect(invoke).toHaveBeenCalledTimes(calls);
      await hit!.dispose();
      await finish();
      await (await large)?.dispose();
    } finally {
      await rm(mock.userData, { recursive: true, force: true });
      mock.userData = '';
    }
  });

  it('keeps verified copies after consumer disposal, revalidates versions and isolates devices', async () => {
    mock.userData = await mkdtemp(path.join(os.tmpdir(), 'peer-file-cache-'));
    const version = 'a'.repeat(64), changed = 'b'.repeat(64);
    const invoke = receiveInvoke(version);
    const fetch = async (peer: string, expected = version, content = 'hello', skipCache = false) => {
      mock.receiving = undefined;
      const transfer = tryPeerFile(peer, 'cache-url', invoke, undefined, undefined, { version: expected, size: 5, mimeType: 'text/plain', skipCache });
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, Buffer.from(content).toString('base64'));
      mock.receiving!.reply();
      return (await transfer)!;
    };
    try {
      const first = await fetch('cache-a'); await first.dispose();
      const before = invoke.mock.calls.length;
      const hit = await tryPeerFile('cache-a', 'cache-url', invoke, undefined, undefined, { version, size: 5, mimeType: 'text/plain' });
      expect(invoke.mock.calls.length).toBe(before);
      expect(await fsPromises.readFile(hit!.path, 'utf8')).toBe('hello');
      await hit!.dispose();
      const otherDevice = await fetch('cache-b'); await otherDevice.dispose();
      invoke.mockImplementation(receiveInvoke(changed));
      const newer = await fetch('cache-a', changed, 'world');
      expect(await fsPromises.readFile(newer.path, 'utf8')).toBe('world');
      await newer.dispose();
      const refreshed = await fetch('cache-a', changed, 'fixed', true);
      await refreshed.dispose();
      const callsAfterRefresh = invoke.mock.calls.length;
      const repaired = await tryPeerFile('cache-a', 'cache-url', invoke, undefined, undefined,
        { version: changed, size: 5, mimeType: 'text/plain' });
      expect(await fsPromises.readFile(repaired!.path, 'utf8')).toBe('fixed');
      expect(invoke.mock.calls.length).toBe(callsAfterRefresh);
      await repaired!.dispose();
    } finally {
      mock.current = false;
      await expect(tryPeerFile('cache-a', 'cache-url', invoke)).rejects.toThrow('FILE_PEER_CANCELLED');
      mock.current = true;
      await rm(mock.userData, { recursive: true, force: true });
      mock.userData = '';
    }
  });
  it('retains an idle incoming connection past one minute but expires it after five', async () => {
    vi.useFakeTimers();
    try {
      const { connection } = await connect();
      await vi.advanceTimersByTimeAsync(120_000);
      const { ticket } = await open(connection);
      await read(connection, ticket, 0); await read(connection, ticket, 5);
      await vi.advanceTimersByTimeAsync(301_000);
      await expect(open(connection)).rejects.toThrow('FILE_PEER_CLOSED');
    } finally { vi.useRealTimers(); }
  });
  it('fits slow config, cold host and command reply within the 30s offer RPC', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mock.iceConfig.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve([]), 8_000)),
      );
      mock.ready.mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(resolve, 10_000)),
      );
      mock.replyDelay = 14_000;
      let settled = false;
      const result = connect().then((value) => {
        settled = true;
        return value;
      });
      await vi.advanceTimersByTimeAsync(23_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect((await result).connection).toEqual(expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not let one stopped config request close another peer', async () => {
    let finish!: (value: never[]) => void;
    mock.iceConfig.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const slow = connect('device-a');
    const rejected = expect(slow).rejects.toThrow('CLOSED');
    const healthy = await connect('device-b');
    stopFilePeers('device-a');
    finish([]);
    await rejected;
    const source = await open(healthy.connection, 'device-b');
    expect(await read(healthy.connection, source.ticket, 0)).toBe(
      Buffer.from('hello').toString('base64'),
    );
  });
  it('reads bounded bytes and consumes the ticket only after verified EOF', async () => {
    const { connection } = await connect(),
      { ticket, size } = await open(connection);
    expect(size).toBe(5);
    expect(mock.resolve).toHaveBeenCalledWith(expect.anything(), 2147483648);
    expect(await read(connection, ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
    expect(await read(connection, ticket, 5)).toBe('');
    await expect(read(connection, ticket, 5)).rejects.toThrow();
    expect((await open(connection)).ticket).not.toBe(ticket);
  });
  it('accepts a sparse 2 GiB source and rejects one byte above the transport limit', async () => {
    const limit = 2 * 1024 * 1024 * 1024;
    await truncate(file, limit);
    mock.resolve.mockResolvedValue({
      absPath: file,
      mimeType: 'application/octet-stream',
      maxBytes: limit,
    });
    expect(await requestFilePeer('device-a', { action: 'caps' })).toEqual({
      version: 1,
      maxBytes: limit,
      streaming: true,
      attachments: true,
      largeAttachments: true,
      streamAttachments: true,
      rangeReads: true,
      idleMs: 300_000,
      sessionBound: true,
      streamTransport: true,
    });
    const first = await connect();
    expect((await open(first.connection)).size).toBe(limit);
    stopFilePeers();
    await truncate(file, limit + 1);
    const second = await connect();
    await expect(open(second.connection)).rejects.toThrow('SIZE');
  });
  it('hands a streamed block body to the attachment write as raw bytes, never to other requests', async () => {
    const invoke = vi.fn(async (_channel: string, args: unknown[]) => ({ ok: true, args }));
    const { connection } = (await requestFilePeer(
      'device-a',
      { action: 'offer', sdp: 'v=0' },
      invoke as never,
    )) as { connection: string };
    const handle = mock.handlers.get('file-peer:host:invoke')!;
    const payload = (request: Record<string, unknown>) =>
      JSON.stringify({
        channel: 'device-link:file-peer',
        args: [{ action: 'attachment', connection, request }],
      });
    const body = new Uint8Array(Buffer.from('hi'));
    await handle({}, connection, payload({ op: 'write', ticket: 't', offset: 0 }), body);
    const data = (invoke.mock.calls[0][1][0] as { request: { data: unknown } }).request.data;
    expect(Buffer.isBuffer(data) && data.toString()).toBe('hi');
    for (const [text, bytes] of [
      [payload({ op: 'finish', ticket: 't' }), body],
      [payload({ op: 'write', ticket: 't', offset: 0, data: 'aGk=' }), body],
      [payload({ op: 'write', ticket: 't', offset: 0 }), new Uint8Array(1024 * 1024 + 1)],
      [payload({ op: 'write', ticket: 't', offset: 0 }), 'aGk='],
      [JSON.stringify({ channel: 'file-browser:remote-op', args: [{ op: 'readFile' }] }), body],
    ] as const)
      await expect(handle({}, connection, text, bytes)).rejects.toThrow('DENIED');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['stream-peer', true],
    ['old-attachment-peer', false],
  ])('uploads blocks to %s with the advertised write format', async (peer, stream) => {
    const source = path.join(directory, 'upload');
    await writeFile(source, Buffer.alloc(2.5 * 1024 * 1024, 7));
    const ticket = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => ({
      ok: true,
      result:
        (args[0] as { action: string }).action === 'caps'
          ? { version: 1, streaming: true, attachments: true, streamAttachments: stream }
          : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
    }));
    mock.commandReply.mockImplementation((action) =>
      action === 'invoke'
        ? JSON.stringify({
            ok: true,
            result:
              JSON.parse(mock.commands.at(-1)!.payload).args[0].request.op === 'begin'
                ? { ticket }
                : {},
          })
        : 'v=0',
    );
    const ref = await tryUploadPeerAttachment(peer, source, 'application/octet-stream', invoke);
    expect(ref).toContain(ticket);
    const writes = mock.commands
      .filter((c) => c.action === 'invoke')
      .map((c) => ({
        body: c.body as string | undefined,
        timeoutMs: c.timeoutMs as number | undefined,
        request: JSON.parse(c.payload).args[0].request,
      }))
      .filter((c) => c.request.op === 'write');
    expect(writes.map((c) => c.request.offset)).toEqual([0, 1024 * 1024, 2 * 1024 * 1024]);
    for (const c of writes) {
      expect(c.body !== undefined).toBe(stream);
      expect(c.request.data !== undefined).toBe(!stream);
      expect(c.timeoutMs).toBe(stream ? 45_000 : undefined);
    }
    expect(Buffer.from(writes[2].body ?? writes[2].request.data, 'base64')).toEqual(
      Buffer.alloc(0.5 * 1024 * 1024, 7),
    );
  });
  it('negotiates a package-only Host from the plugin picker and skips ordinary attachments', async () => {
    const peer = 'package-host';
    const connection = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const ticket = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const invoke = vi.fn(async (_peer: string, _channel: string, [request]: unknown[]) => ({
      ok: true,
      result: (request as { action: string }).action === 'caps'
        ? { version: 1, streaming: true, pluginPackages: true }
        : { connection, sdp: 'v=0' },
    }));
    mock.commandReply.mockImplementation(action => action === 'invoke'
      ? JSON.stringify({ ok: true, result: { ticket } })
      : 'v=0');
    const bytes = Buffer.from('package fixture');
    const mime = 'application/octet-stream';
    await expect(tryUploadPeerAttachment(peer, bytes, mime, invoke)).resolves.toBeNull();
    expect(invoke.mock.calls.map(call => call[2][0])).toEqual([{ action: 'caps' }]);
    await expect(tryUploadPeerAttachment(peer, bytes, mime, invoke, undefined, undefined, 'plugin-package'))
      .resolves.toContain(ticket);
    expect(invoke).toHaveBeenCalledWith(peer, 'device-link:file-peer', [
      { action: 'offer', sdp: 'v=0', purpose: 'plugin-package' },
    ]);
    expect(invoke).toHaveBeenCalledWith(peer, 'device-link:file-peer', [{ action: 'close', connection }]);
  });
  it('releases a task-copy stream the Host rejects after setup so an immediate plugin upload to it still lands', async () => {
    const peer = 'task-copy-then-package-host';
    const taskConnection = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const packageConnection = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const ticket = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    let taskCaps = 0;
    const invoke = vi.fn(async (_peer: string, _channel: string, [request]: unknown[]) => {
      const { action, purpose } = request as { action: string; purpose?: string };
      if (action === 'caps' && purpose === 'task-copy') {
        taskCaps += 1;
        return { ok: true, result: { version: 1, streaming: true, streamTransport: true, purpose: 'task-copy', attachments: taskCaps === 1 } };
      }
      if (action === 'caps') return { ok: true, result: { version: 1, streaming: true, pluginPackages: true } };
      if (action === 'stream-open') return { ok: true, result: { connection: taskConnection } };
      if (action === 'close') return { ok: true, result: {} };
      return { ok: true, result: { connection: packageConnection, sdp: 'v=0' } };
    });
    mock.commandReply.mockImplementation(action => action === 'invoke'
      ? JSON.stringify({ ok: true, result: { ticket } })
      : 'v=0');
    const bytes = Buffer.from('package fixture');
    const mime = 'application/octet-stream';
    setFilePeerStreamTransport(() => true);
    try {
      await expect(tryUploadPeerAttachment(peer, bytes, mime, invoke, undefined, undefined, 'task-copy')).resolves.toBeNull();
      expect(invoke).toHaveBeenCalledWith(peer, 'device-link:file-peer', [{ action: 'stream-open', purpose: 'task-copy' }]);
      expect(invoke).toHaveBeenCalledWith(peer, 'device-link:file-peer', [{ action: 'close', connection: taskConnection }]);
      await expect(tryUploadPeerAttachment(peer, bytes, mime, invoke, undefined, undefined, 'plugin-package'))
        .resolves.toContain(ticket);
      expect(invoke).toHaveBeenCalledWith(peer, 'device-link:file-peer', [
        { action: 'offer', sdp: 'v=0', purpose: 'plugin-package' },
      ]);
    } finally {
      setFilePeerStreamTransport(() => false);
    }
  });
  it('carries a download and an upload over the Agent-Net session instead of WebRTC, with the same checks', async () => {
    const big = Buffer.alloc(700 * 1024, 7);
    big.write('start', 0);
    big.write('end', big.length - 3);
    await writeFile(file, big);
    mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/octet-stream', maxBytes: 4 * 1024 * 1024 });
    const ticket = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const attachmentWrites: Array<{ offset: unknown; bytes: number }> = [];
    const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
      const request = args[0] as { action: string; request?: { op: string; offset?: unknown; data?: unknown } };
      if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
      if (request.action !== 'attachment') return requestFilePeer('device-ctl', request, hostInvoke);
      if (request.request!.op === 'begin') return { ok: true, result: { ticket } };
      if (request.request!.op === 'write') attachmentWrites.push({ offset: request.request!.offset,
        bytes: Buffer.isBuffer(request.request!.data) ? request.request!.data.length : -1 });
      return { ok: true, result: {} };
    };
    const actions: string[] = [];
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      actions.push((args[0] as { action: string }).action);
      try { return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) }; }
      catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: String(error) } }; }
    });
    setFilePeerStreamTransport(() => true);
    try {
      const received = await tryPeerFile('device-host', 'xdt-file://local/?path=/test', invoke);
      expect(received?.size).toBe(big.length);
      expect(Buffer.compare(await readFile(received!.path), big)).toBe(0);
      await received?.dispose();
      expect(mock.sent).toEqual([]);
      expect(mock.iceConfig).not.toHaveBeenCalled();
      expect(actions.slice(0, 3)).toEqual(['caps', 'stream-open', 'open']);
      expect(actions.filter((action) => action === 'stream-read')).toHaveLength(Math.ceil(big.length / (256 * 1024)) + 1);
      const ref = await tryUploadPeerAttachment('device-host', Buffer.alloc(1.5 * 1024 * 1024, 9), 'application/octet-stream', invoke);
      expect(ref).toContain(ticket);
      expect(attachmentWrites).toEqual([{ offset: 0, bytes: 1024 * 1024 }, { offset: 1024 * 1024, bytes: 512 * 1024 }]);
      expect(mock.sent).toEqual([]);
      mock.settings = { remoteControlEnabled: true, revokedControllers: ['device-ctl'] };
      expect(await tryPeerFile('device-host', 'xdt-file://local/?path=/test', invoke)).toBeNull();
    } finally {
      setFilePeerStreamTransport(() => false);
    }
  });
  it.each([
    ['relay' as const, 2, null],
    ['direct' as const, 4, 10],
    ['direct' as const, 2, 320],
  ])('starts desktop stream-read on %s with %d blocks at %s ms RTT', async (routePath, expectedMaxInFlight, rtt) => {
    const big = Buffer.alloc(1.5 * 1024 * 1024, 3);
    await writeFile(file, big);
    mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/octet-stream', maxBytes: 4 * 1024 * 1024 });
    let activeReads = 0;
    let maxInFlight = 0;
    let gateOpen = false;
    const pendingReads: Array<() => void> = [];
    const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
      if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
      return requestFilePeer('device-ctl', args[0], hostInvoke);
    };
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { action: string };
      if (req.action === 'stream-read') {
        activeReads += 1;
        maxInFlight = Math.max(maxInFlight, activeReads);
        try {
          if (!gateOpen) {
            await new Promise<void>((resolve) => {
              pendingReads.push(resolve);
            });
          }
          return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
        } finally {
          activeReads -= 1;
        }
      }
      try { return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) }; }
      catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: String(error) } }; }
    });
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    setFilePeerStreamTransport(() => true, () => routePath, () => rtt);
    try {
      const transfer = tryPeerFile(`device-pipe-${routePath}`, 'xdt-file://local/?path=/test', invoke);
      await vi.waitFor(() => expect(pendingReads.length).toBe(expectedMaxInFlight));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(pendingReads.length).toBe(expectedMaxInFlight);
      pendingReads.shift()!();
      await vi.waitFor(() => expect(pendingReads.length).toBe(6));
      gateOpen = true;
      for (const release of pendingReads.splice(0)) release();
      const received = await transfer;
      expect(received?.size).toBe(big.length);
      expect(Buffer.compare(await readFile(received!.path), big)).toBe(0);
      await received?.dispose();
      expect(maxInFlight).toBeGreaterThan(expectedMaxInFlight);
      expect(maxInFlight).toBeLessThanOrEqual(6);
      if (rtt === 320) {
        const reads = invoke.mock.calls.map(call => call[2][0] as { action: string; offset: number; maxBytes: number })
          .filter(request => request.action === 'stream-read');
        expect(reads.slice(0, 2)).toMatchObject([{ offset: 0, maxBytes: 65536 }, { offset: 65536, maxBytes: 65536 }]);
        expect(reads.at(-1)).toMatchObject({ offset: big.length, maxBytes: 1 });
      }
    } finally {
      now.mockRestore();
      gateOpen = true;
      for (const release of pendingReads.splice(0)) release();
      setFilePeerStreamTransport(() => false);
      stopFilePeers();
    }
  });
  it.each(['resume', 'replaced', 'changed', 'revoked', 'offline', 'twice', 'cancelled'] as const)(
    'continues only the verified tail of an interrupted stream once (%s)', async mode => {
      const source = Buffer.alloc(256 * 1024);
      for (let i = 0; i < source.length; i++) source[i] = i % 251;
      await writeFile(file, source);
      mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/octet-stream', maxBytes: 1024 * 1024 });
      const peer = 'resume-' + mode, abort = new AbortController();
      const ranges: Array<{ start: number; end: number; version: string }> = [];
      const progress: number[] = [];
      const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
        if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
        return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
      };
      let disconnected = false, opens = 0;
      const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
        const req = args[0] as { action: string; offset: number; payload: string };
        if (req.action === 'stream-open') opens++;
        if (req.action === 'stream-rpc') ranges.push(JSON.parse(req.payload).args[0].range);
        const interrupts = req.action === 'stream-read' && !disconnected && req.offset === 65536;
        if (interrupts) await vi.waitFor(() => expect(progress.at(-1)).toBe(65536));
        if (interrupts || (req.action === 'stream-read' && disconnected && mode === 'twice')) {
          if (!disconnected && mode === 'changed') await writeFile(file, Buffer.alloc(source.length, 7));
          disconnected = true;
          if (mode === 'cancelled') abort.abort();
          if (mode === 'replaced') stopFilePeerStreams(peer);
          throw Object.assign(new Error('connection interrupted'), { code: mode === 'revoked' ? 'ACCESS_REVOKED' : 'DEVICE_OFFLINE' });
        }
        return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
      });
      setFilePeerStreamTransport(() => mode !== 'offline' || !disconnected, () => 'direct', () => 320);
      try {
        const transfer = tryPeerFile(peer, 'xdt-file://local/?path=/test', invoke, abort.signal, n => progress.push(n));
        if (mode === 'cancelled') {
          await expect(transfer).rejects.toThrow('FILE_PEER_CANCELLED');
          expect(opens).toBe(1);
          return;
        }
        const result = await transfer;
        if (mode === 'resume' || mode === 'replaced') {
          expect(result?.size).toBe(source.length);
          expect((await readFile(result!.path)).equals(source)).toBe(true);
          expect(progress).toEqual([...new Set(progress)].sort((a, b) => a - b));
          await result?.dispose();
        } else expect(result).toBeNull();
        if (mode === 'revoked' || mode === 'offline') {
          expect(ranges).toEqual([]);
          expect(opens).toBe(1);
        } else {
          expect(ranges).toEqual([{ start: 65536, end: source.length - 1, version: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
          expect(opens).toBe(2);
        }
      } finally {
        setFilePeerStreamTransport(() => false);
        stopFilePeers();
      }
    },
  );

  it.each(['cancelled', 'interrupted', 'gives way'] as const)('hands over what a large download received when it is %s', async mode => {
    const MB = 1024 * 1024;
    const big = Buffer.alloc(16 * MB);
    for (let i = 0; i < 16; i++) big.fill(i + 1, i * MB, (i + 1) * MB);
    await writeFile(file, big);
    mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/zip', maxBytes: 64 * MB });
    const peer = 'partial-' + mode.replace(' ', '-'), abort = new AbortController();
    const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
      if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
      return requestFilePeer('device-ctl', args[0], hostInvoke);
    };
    const order: string[] = [];
    let other: Promise<unknown> | undefined;
    let dropped = false;
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { action: string; offset: number; url?: string };
      if (req.action === 'open') order.push(req.url!);
      if (req.action === 'stream-read' && req.offset >= 6 * MB && !other && !dropped) {
        if (mode === 'cancelled') abort.abort();
        dropped = true;
        if (mode !== 'gives way') throw Object.assign(new Error('connection interrupted'), { code: 'DEVICE_OFFLINE' });
        other = tryPeerFile(peer, 'xdt-file://local/?path=/preview', invoke).then(result => result?.dispose());
      }
      return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
    });
    setFilePeerStreamTransport(() => true, () => 'direct', () => 5);
    try {
      let kept: { received: number; intact: boolean; size: number } | undefined;
      let keptPath = '';
      const keep = vi.fn(async (staged: string, received: number, from: { size: number }) => {
        keptPath = staged;
        kept = { received, size: from.size, intact: (await readFile(staged)).subarray(0, received).equals(big.subarray(0, received)) };
      });
      const transfer = tryPeerFile(peer, 'xdt-file://local/?path=/big', invoke, abort.signal, undefined, undefined, undefined,
        { yieldsToReads: true, keep });
      if (mode === 'cancelled') await expect(transfer).rejects.toThrow('FILE_PEER_CANCELLED');
      else expect(await transfer).toBeNull();
      expect(keep).toHaveBeenCalledOnce();
      expect(kept).toMatchObject({ intact: true, size: big.length });
      expect(kept!.received).toBeGreaterThanOrEqual(4 * MB);
      expect(kept!.received).toBeLessThan(big.length);
      await expect(readFile(keptPath)).rejects.toThrow('ENOENT');
      if (mode === 'gives way') {
        await other;
        expect(order).toEqual(['xdt-file://local/?path=/big', 'xdt-file://local/?path=/preview']);
      }
      if (mode !== 'cancelled') {
        const again = await tryPeerFile(peer, 'xdt-file://local/?path=/big', invoke);
        expect(again?.size).toBe(big.length);
        await again?.dispose();
      }
    } finally {
      await other;
      setFilePeerStreamTransport(() => false);
      stopFilePeers();
    }
  });

  it.each(['session-closed', 'revoked'] as const)(
    'avoids peer cooldown only when a staged stream transfer stops on session close (%s)',
    async mode => {
      const MB = 1024 * 1024;
      const big = Buffer.alloc(3 * MB);
      for (let i = 0; i < 3; i++) big.fill(i + 1, i * MB, (i + 1) * MB);
      await writeFile(file, big);
      mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/zip', maxBytes: 8 * MB });
      const peer = 'session-drop-' + mode;
      const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
        if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
        return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
      };
      let sessionOnline = true;
      let dropped = false;
      let written = 0;
      const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
        const req = args[0] as { action: string; offset: number };
        if (req.action === 'stream-read' && written >= MB && !dropped) {
          dropped = true;
          if (mode === 'session-closed') {
            stopFilePeerStreams(peer);
            sessionOnline = false;
            throw Object.assign(new Error('session closed'), { code: 'DEVICE_OFFLINE' });
          }
          throw Object.assign(new Error('access revoked'), { code: 'ACCESS_REVOKED' });
        }
        return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
      });
      setFilePeerStreamTransport(() => sessionOnline, () => 'direct', () => 5);
      try {
        let kept: { received: number; version?: string } | undefined;
        const keep = vi.fn(async (_staged: string, received: number, source: { version?: string }) => {
          kept = { received, version: source.version };
        });
        const first = await tryPeerFile(
          peer,
          'xdt-file://local/?path=/big',
          invoke,
          undefined,
          received => { written = received; },
          undefined,
          undefined,
          { keep },
        );
        expect(first).toBeNull();
        expect(keep).toHaveBeenCalledOnce();
        expect(kept!.received).toBeGreaterThanOrEqual(MB);
        sessionOnline = true;
        const rangeEnd = Math.min(big.length - 1, kept!.received + MB - 1);
        const tail = await tryPeerFileRange(
          peer,
          'xdt-file://local/?path=/big',
          invoke,
          { start: kept!.received, end: rangeEnd, version: kept!.version! },
        );
        if (mode === 'session-closed') {
          expect(tail?.size).toBe(rangeEnd - kept!.received + 1);
          expect((await readFile(tail!.path)).equals(big.subarray(kept!.received, rangeEnd + 1))).toBe(true);
          await tail?.dispose();
          const next = await tryPeerFile(peer, 'xdt-file://local/?path=/big', invoke);
          expect(next?.size).toBe(big.length);
          await next?.dispose();
        } else {
          expect(tail).toBeNull();
        }
      } finally {
        setFilePeerStreamTransport(() => false);
        stopFilePeers();
      }
    },
  );

  it('adjusts desktop stream-read pipelining dynamically when route switches between direct and relay', async () => {
    const block = 256 * 1024;
    const blocks = 10;
    const big = Buffer.alloc(blocks * block);
    for (let i = 0; i < blocks; i += 1) big.fill((i + 1) & 0xff, i * block, (i + 1) * block);
    await writeFile(file, big);
    mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/octet-stream', maxBytes: 4 * 1024 * 1024 });
    let routePath: 'direct' | 'relay' = 'direct';
    let pathReads = 0;
    let gateOpen = false;
    const pendingReads: Array<() => void> = [];
    const issuedOffsets: number[] = [];
    const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
      if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
      return requestFilePeer('device-ctl', args[0], hostInvoke);
    };
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      const req = args[0] as { action: string; offset?: number };
      if (req.action === 'stream-read') {
        issuedOffsets.push(req.offset ?? -1);
        if (!gateOpen) {
          await new Promise<void>((resolve) => {
            pendingReads.push(resolve);
          });
        }
        return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) };
      }
      try { return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) }; }
      catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: String(error) } }; }
    });
    setFilePeerStreamTransport(() => true, () => {
      pathReads += 1;
      return routePath;
    });
    try {
      const transfer = tryPeerFile('device-pipe-switch', 'xdt-file://local/?path=/test', invoke);
      await vi.waitFor(() => expect(pendingReads.length).toBe(4));
      expect(pathReads).toBe(1);
      expect(issuedOffsets).toEqual([0, block, 2 * block, 3 * block]);

      routePath = 'relay';
      pendingReads.shift()!();
      await vi.waitFor(() => expect(pathReads).toBe(2));
      expect(pendingReads.length).toBe(3);
      expect(issuedOffsets.length).toBe(4);

      pendingReads.shift()!();
      await vi.waitFor(() => expect(pathReads).toBe(3));
      expect(pendingReads.length).toBe(2);
      expect(issuedOffsets.length).toBe(4);

      pendingReads.shift()!();
      await vi.waitFor(() => expect(pathReads).toBe(4));
      expect(pendingReads.length).toBe(2);
      expect(issuedOffsets).toEqual([0, block, 2 * block, 3 * block, 4 * block]);

      routePath = 'direct';
      pendingReads.shift()!();
      await vi.waitFor(() => expect(pathReads).toBe(5));
      expect(pendingReads.length).toBe(4);
      expect(issuedOffsets).toEqual([0, block, 2 * block, 3 * block, 4 * block, 5 * block, 6 * block, 7 * block]);

      gateOpen = true;
      for (const release of pendingReads.splice(0)) release();
      const received = await transfer;
      expect(received?.size).toBe(big.length);
      expect(Buffer.compare(await readFile(received!.path), big)).toBe(0);
      expect(issuedOffsets).toEqual([...Array.from({ length: blocks }, (_, i) => i * block), big.length]);
      await received?.dispose();
    } finally {
      gateOpen = true;
      for (const release of pendingReads.splice(0)) release();
      setFilePeerStreamTransport(() => false);
      stopFilePeers();
    }
  });
  it('carries the next download on a reused session connection with that download\'s own calls', async () => {
    const content = Buffer.alloc(300 * 1024, 5);
    await writeFile(file, content);
    mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'application/octet-stream', maxBytes: 4 * 1024 * 1024 });
    const hostInvoke = async (channel: string, args: unknown[]): Promise<unknown> => {
      if (channel !== 'device-link:file-peer') throw new Error('unexpected channel');
      return requestFilePeer('device-ctl', args[0], hostInvoke);
    };
    const transfer = () => {
      let done = false;
      const actions: string[] = [];
      const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
        if (done) throw new Error('FILE_PEER_CANCELLED');
        actions.push((args[0] as { action: string }).action);
        try { return { ok: true, result: await requestFilePeer('device-ctl', args[0], hostInvoke) }; }
        catch (error) { return { ok: false, error: { code: 'IPC_ERROR', message: String(error) } }; }
      });
      return { invoke, actions, finish: () => { done = true; } };
    };
    setFilePeerStreamTransport(() => true);
    try {
      const first = transfer();
      const a = await tryPeerFile('device-host-reuse', 'xdt-file://local/?path=/test', first.invoke);
      first.finish();
      expect(a?.size).toBe(content.length);
      await a?.dispose();
      const second = transfer();
      const b = await tryPeerFile('device-host-reuse', 'xdt-file://local/?path=/test', second.invoke);
      expect(b?.size).toBe(content.length);
      expect(Buffer.compare(await readFile(b!.path), content)).toBe(0);
      await b?.dispose();
      expect(second.actions[0]).toBe('open');
      expect(second.actions.filter((action) => action === 'stream-read').length).toBeGreaterThan(1);
      expect(mock.sent).toEqual([]);
    } finally {
      setFilePeerStreamTransport(() => false);
      stopFilePeers();
    }
  });
  it('ends a peer\'s session file connections with its Agent-Net session and frees their slots', async () => {
    const open = async (peer: string) => (await requestFilePeer(peer, { action: 'stream-open', sessionBound: true },
      async () => ({ ok: true, result: {} }))) as { connection: string };
    const kept = await open('device-other');
    const leaked = [await open('device-gone'), await open('device-gone'), await open('device-gone')];
    await expect(open('device-gone')).rejects.toThrow('FILE_PEER_BUSY');
    stopFilePeerStreams('device-gone');
    await expect(requestFilePeer('device-gone', { action: 'stream-rpc', connection: leaked[0].connection, payload: '{}' },
      async () => ({ ok: true, result: {} }))).rejects.toThrow('FILE_PEER_CLOSED');
    const reopened = await open('device-gone');
    expect(reopened.connection).toMatch(/^[a-f0-9-]{36}$/);
    await expect(requestFilePeer('device-other', { action: 'stream-rpc', connection: kept.connection, payload: '{}' },
      async () => ({ ok: true, result: {} }))).rejects.not.toThrow('FILE_PEER_CLOSED');
    stopFilePeers();
  });
  it.each([
    ['stat', 'EPERM'],
    ['hash', 'EACCES'],
    ['transfer', 'EPERM'],
  ] as const)('preserves the peer after pathless %s denial (%s)', async (phase, code) => {
    const peer = `fd-denial-${phase}`;
    const ticket = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => ({
      ok: true,
      result: (args[0] as { action: string }).action === 'caps'
        ? { version: 1, streaming: true, attachments: true }
        : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
    }));
    const ops = () => mock.commands.filter(c => c.action === 'invoke')
      .map(c => JSON.parse(c.payload).args[0].request.op as string);
    mock.commandReply.mockImplementation(action => action === 'invoke'
      ? JSON.stringify({ ok: true, result: ops().at(-1) === 'begin' ? { ticket } : {} })
      : 'v=0');
    expect(await tryUploadPeerAttachment(peer, Buffer.from('hello'), undefined, invoke)).toContain(ticket);
    const offers = mock.sent.filter(action => action === 'offer').length;
    mock.commands.length = 0;
    const handle = await fsPromises.open(file, 'r');
    const close = vi.spyOn(handle, 'close');
    const denial = Object.assign(new Error('fd access denied'), {
      code, syscall: phase === 'stat' ? 'fstat' : 'read',
    });
    if (phase === 'stat') vi.spyOn(handle, 'stat').mockRejectedValueOnce(denial);
    else {
      const read = handle.read.bind(handle);
      let reads = 0;
      vi.spyOn(handle, 'read').mockImplementation(async (...args: any[]) => {
        if (++reads === (phase === 'hash' ? 1 : 2)) throw denial;
        return (read as (...args: any[]) => Promise<any>)(...args);
      });
    }
    const openSource = vi.spyOn(fsPromises, 'open').mockResolvedValueOnce(handle);
    try {
      let caught: unknown;
      try {
        await tryUploadPeerAttachment(peer, file, undefined, invoke);
      } catch (error) { caught = error; }
      expect(isSourceFileAccessError(caught, file)).toBe(true);
      expect(caught).toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
      expect(caught).not.toHaveProperty('path');
      expect(caught).not.toHaveProperty('cause');
      expect(close).toHaveBeenCalledOnce();
      if (phase === 'transfer') expect(ops()).toEqual(['begin', 'cancel']);
      else expect(ops()).toEqual([]);
      expect(await tryUploadPeerAttachment(peer, Buffer.from('copy'), undefined, invoke)).toContain(ticket);
      expect(mock.sent.filter(action => action === 'offer')).toHaveLength(offers);
    } finally {
      openSource.mockRestore();
      await handle.close();
    }
  });

  it.each(['network', 'other-file'] as const)('retains fallback for %s permission failures', async kind => {
    const denial = Object.assign(new Error('permission denied'), kind === 'network'
      ? { code: 'EACCES', syscall: 'connect' }
      : { code: 'EPERM', syscall: 'fstat', path: path.join(directory, 'another-file') });
    const handle = await fsPromises.open(file, 'r');
    if (kind === 'other-file') vi.spyOn(handle, 'stat').mockRejectedValueOnce(denial);
    const openSource = vi.spyOn(fsPromises, 'open').mockResolvedValueOnce(handle);
    const invoke = vi.fn().mockRejectedValue(denial);
    try {
      expect(await tryUploadPeerAttachment(`non-source-${kind}`, file, undefined, invoke)).toBeNull();
    } finally {
      openSource.mockRestore();
      await handle.close();
    }
  });

  it('stops a cancelled upload mid-file, discards the staging and keeps the peer usable', async () => {
    const peer = 'cancel-upload-peer';
    const source = path.join(directory, 'upload');
    await writeFile(source, Buffer.alloc(5 * 1024 * 1024, 3));
    const ticket = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => ({
      ok: true,
      result:
        (args[0] as { action: string }).action === 'caps'
          ? { version: 1, streaming: true, attachments: true, streamAttachments: true }
          : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
    }));
    const abort = new AbortController();
    const ops = () =>
      mock.commands
        .filter((c) => c.action === 'invoke')
        .map((c) => JSON.parse(c.payload).args[0].request.op as string);
    mock.commandReply.mockImplementation((action) => {
      if (action !== 'invoke') return 'v=0';
      const op = JSON.parse(mock.commands.at(-1)!.payload).args[0].request.op;
      if (op === 'write' && ops().filter((o) => o === 'write').length === 2) abort.abort();
      return JSON.stringify({ ok: true, result: op === 'begin' ? { ticket } : {} });
    });
    await expect(
      tryUploadPeerAttachment(peer, source, undefined, invoke, undefined, abort.signal),
    ).rejects.toThrow('FILE_PEER_CANCELLED');
    await vi.waitFor(() => expect(ops().at(-1)).toBe('cancel'));
    expect(ops().filter((o) => o === 'write').length).toBeLessThanOrEqual(4);
    mock.commands.length = 0;
    expect(await tryUploadPeerAttachment(peer, source, undefined, invoke)).toContain(ticket);
    expect(ops().at(-1)).toBe('finish');
  });
  it('returns at once when cancelled while a block reply is still pending', async () => {
    const peer = 'pending-reply-cancel-peer';
    const source = path.join(directory, 'upload');
    await writeFile(source, Buffer.alloc(3 * 1024 * 1024, 5));
    const ticket = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => ({
      ok: true,
      result:
        (args[0] as { action: string }).action === 'caps'
          ? { version: 1, streaming: true, attachments: true, streamAttachments: true }
          : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
    }));
    const abort = new AbortController();
    const ops = () =>
      mock.commands
        .filter((c) => c.action === 'invoke')
        .map((c) => JSON.parse(c.payload).args[0].request.op as string);
    mock.commandReply.mockImplementation((action) => {
      if (action !== 'invoke') return 'v=0';
      const op = JSON.parse(mock.commands.at(-1)!.payload).args[0].request.op;
      if (op === 'write' && !mock.replyDelay) {
        mock.replyDelay = 4_000;
        setTimeout(() => abort.abort(), 10);
      }
      return JSON.stringify({ ok: true, result: op === 'begin' ? { ticket } : {} });
    });
    const startedAt = Date.now();
    await expect(
      tryUploadPeerAttachment(peer, source, undefined, invoke, undefined, abort.signal),
    ).rejects.toThrow('FILE_PEER_CANCELLED');
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    await vi.waitFor(() => expect(ops().at(-1)).toBe('cancel'));
  });
  it('releases a finished upload over the open connection only, and only for its own scope', async () => {
    const peer = 'release-peer';
    const ticket = 'abababab-abab-abab-abab-abababababab';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => ({
      ok: true,
      result: (args[0] as { action: string }).action === 'caps'
        ? { version: 1, streaming: true, attachments: true }
        : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
    }));
    const requests = () => mock.commands.filter((c) => c.action === 'invoke')
      .map((c) => JSON.parse(c.payload).args[0].request as { op: string; ticket?: string });
    mock.commandReply.mockImplementation((action) => action === 'invoke'
      ? JSON.stringify({ ok: true, result: requests().at(-1)!.op === 'begin' ? { ticket } : {} }) : 'v=0');
    const ref = (await tryUploadPeerAttachment(peer, Buffer.from('hello'), 'image/png', invoke))!;
    expect(requests().map(({ op }) => op)).toEqual(['begin', 'write', 'finish']);
    await releaseUploadedPeerAttachment('other-peer', ref);
    await releaseUploadedPeerAttachment(peer, 'cindy-attach://not-a-ticket');
    expect(requests()).toHaveLength(3);
    await releaseUploadedPeerAttachment(peer, ref);
    expect(requests().slice(3)).toEqual([{ op: 'cancel', ticket }]);
    const calls = invoke.mock.calls.length;
    stopFilePeers();
    await releaseUploadedPeerAttachment(peer, ref);
    expect(requests()).toHaveLength(4);
    expect(invoke.mock.calls.slice(calls).map((call) => (call[2][0] as { action: string }).action)).not.toContain('offer');
  });
  it('returns at once when cancelled during the capability probe, with the source already closed', async () => {
    const source = path.join(directory, 'upload');
    await writeFile(source, 'hello');
    const opened = vi.spyOn(fsPromises, 'open');
    let answer!: (value: unknown) => void;
    const invoke = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const abort = new AbortController();
    const upload = tryUploadPeerAttachment(
      'silent-peer',
      source,
      undefined,
      invoke as never,
      undefined,
      abort.signal,
    );
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    const handle = await (opened.mock.results[0].value as ReturnType<typeof fsPromises.open>);
    const close = handle.close.bind(handle);
    let closed = false;
    handle.close = async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      await close();
      closed = true;
    };
    abort.abort();
    const settled = await upload.then(
      () => ({ error: '', closed }),
      (error: Error) => ({ error: error.message, closed }),
    );
    opened.mockRestore();
    expect(settled).toEqual({ error: 'FILE_PEER_CANCELLED', closed: true });
    answer({ ok: true, result: { version: 1, streaming: true, attachments: true } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(mock.commands.filter((c) => c.action === 'invoke')).toEqual([]);
  });
  it('drops the ticket of a begin answered only after the upload was cancelled', async () => {
    const peer = 'late-begin-peer';
    const source = path.join(directory, 'upload');
    await writeFile(source, 'hello');
    const ticket = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => ({
      ok: true,
      result:
        (args[0] as { action: string }).action === 'caps'
          ? { version: 1, streaming: true, attachments: true, streamAttachments: true }
          : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
    }));
    const abort = new AbortController();
    const requests = () =>
      mock.commands
        .filter((c) => c.action === 'invoke')
        .map((c) => JSON.parse(c.payload).args[0].request as { op: string; ticket?: string });
    mock.commandReply.mockImplementation((action) => {
      if (action === 'answer') mock.replyDelay = 50;
      if (action !== 'invoke') return 'v=0';
      const op = JSON.parse(mock.commands.at(-1)!.payload).args[0].request.op;
      return JSON.stringify({ ok: true, result: op === 'begin' ? { ticket } : {} });
    });
    const upload = tryUploadPeerAttachment(peer, source, undefined, invoke, undefined, abort.signal);
    await vi.waitFor(() => expect(requests().map((r) => r.op)).toContain('begin'));
    abort.abort();
    await expect(upload).rejects.toThrow('FILE_PEER_CANCELLED');
    await vi.waitFor(() => expect(requests().at(-1)).toEqual({ op: 'cancel', ticket }));
    expect(requests().filter((r) => r.op === 'write')).toEqual([]);
  });
  it('cancelling an upload during connection setup leaves another peer and its transfer untouched', async () => {
    const source = path.join(directory, 'upload');
    await writeFile(source, 'hello');
    const invokeB = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      const action = (args[0] as { action: string }).action;
      return {
        ok: true,
        result:
          action === 'caps'
            ? { version: 1, streaming: true }
            : action === 'open'
              ? { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain' }
              : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
      };
    });
    const download = tryPeerFile('fault-radius-peer-b', 'xdt-file://test', invokeB);
    await vi.waitFor(() => expect(mock.receiving).toBeDefined());
    const inFlightB = mock.receiving!;
    const invokeA = vi.fn(async (_peer: string, _channel: string, args: unknown[]) =>
      (args[0] as { action: string }).action === 'caps'
        ? {
            ok: true,
            result: { version: 1, streaming: true, attachments: true, streamAttachments: true },
          }
        : new Promise<never>(() => {}),
    );
    const abort = new AbortController();
    const upload = tryUploadPeerAttachment(
      'fault-radius-peer-a',
      source,
      undefined,
      invokeA as never,
      undefined,
      abort.signal,
    );
    await vi.waitFor(() =>
      expect(invokeA.mock.calls.map((call) => (call[2][0] as { action: string }).action)).toContain(
        'offer',
      ),
    );
    abort.abort();
    await expect(upload).rejects.toThrow('FILE_PEER_CANCELLED');
    await mock.handlers.get('file-peer:host:write')!({}, inFlightB.sink, 0, 'aGVsbG8=');
    inFlightB.reply();
    const result = await download;
    expect(result?.size).toBe(5);
    await result?.dispose();
    expect(invokeB.mock.calls.map((call) => (call[2][0] as { action: string }).action)).not.toContain(
      'close',
    );
  });
  it('drops a cancelled upload still queued behind another transfer on the same peer', async () => {
    const peer = 'queued-cancel-peer';
    const source = path.join(directory, 'upload');
    await writeFile(source, 'hello');
    const invoke = vi.fn(async (_peer: string, _channel: string, args: unknown[]) => {
      const action = (args[0] as { action: string }).action;
      return {
        ok: true,
        result:
          action === 'caps'
            ? { version: 1, streaming: true, attachments: true, streamAttachments: true }
            : action === 'open'
              ? { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain' }
              : { connection: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', sdp: 'v=0' },
      };
    });
    const download = tryPeerFile(peer, 'xdt-file://test', invoke);
    await vi.waitFor(() => expect(mock.receiving).toBeDefined());
    const abort = new AbortController();
    const upload = tryUploadPeerAttachment(
      peer,
      source,
      undefined,
      invoke,
      undefined,
      abort.signal,
    );
    abort.abort();
    await expect(upload).rejects.toThrow('FILE_PEER_CANCELLED');
    await mock.handlers.get('file-peer:host:write')!({}, mock.receiving!.sink, 0, 'aGVsbG8=');
    mock.receiving!.reply();
    const result = await download;
    expect(result?.size).toBe(5);
    await result?.dispose();
  });
  it('drops late replies and close notices from the transport window it is closing, while data calls stay denied', async () => {
    type CaptureEvent = Parameters<DesktopCaptureWindow['assertSender']>[0];
    const closing = { closing: true } as unknown as CaptureEvent;
    const foreign = { foreign: true } as unknown as CaptureEvent;
    const retiring = vi.spyOn(DesktopCaptureWindow.prototype, 'retiringSender')
      .mockImplementation(event => event === closing);
    const assertSender = vi.spyOn(DesktopCaptureWindow.prototype, 'assertSender')
      .mockImplementation(event => {
        if (event === closing || event === foreign) throw new Error('PERMISSION_DENIED');
      });
    try {
      const { connection } = await connect();
      expect(mock.handlers.get('file-peer:host:reply')!(closing, 'late', 'not-a-boolean')).toBeUndefined();
      expect(mock.handlers.get('file-peer:host:closed')!(closing, connection, 'closed')).toBeUndefined();
      expect(mock.handlers.get('file-peer:host:closed')!(closing, 'not-a-connection')).toBeUndefined();
      await expect(open(connection)).resolves.toMatchObject({ size: 5 });
      for (const channel of ['file-peer:host:reply', 'file-peer:host:closed'])
        expect(() => mock.handlers.get(channel)!(foreign, connection)).toThrow('PERMISSION_DENIED');
      for (const channel of ['file-peer:host:read', 'file-peer:host:write', 'file-peer:host:invoke'])
        await expect(mock.handlers.get(channel)!(closing, connection, 'ticket', 0)).rejects.toThrow('PERMISSION_DENIED');
    } finally {
      retiring.mockRestore();
      assertSender.mockRestore();
    }
  });
  it('rejects another peer using a connection handle', async () => {
    const { connection } = await connect();
    await expect(open(connection, 'device-b')).rejects.toThrow('DENIED');
  });
  it('reserves open before filesystem awaits', async () => {
    const { connection } = await connect();
    let finish!: (value: unknown) => void;
    mock.resolve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const first = open(connection);
    await expect(open(connection)).rejects.toThrow('BUSY');
    finish({ absPath: file, maxBytes: 100 });
    await first;
  });
  it('rechecks the requested limit on the opened file descriptor', async () => {
    const { connection } = await connect();
    mock.resolve.mockResolvedValueOnce({ absPath: file, maxBytes: 4 });
    await expect(open(connection)).rejects.toThrow('SIZE');
  });
  it('serves a version-bound range through the existing file read endpoint', async () => {
    const metadata = await fsPromises.stat(file);
    const openFile = fsPromises.open.bind(fsPromises);
    const opened = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      vi.spyOn(handle, 'stat').mockResolvedValue(metadata);
      return handle;
    });
    try {
      const { connection } = await connect();
      const initial = await open(connection);
      await read(connection, initial.ticket, 0); await read(connection, initial.ticket, 5);
      const request = { action: 'open', connection, url: 'xdt-file://test',
        range: { start: 1, end: 3, version: initial.version } };
      const part = await requestFilePeer('device-a', request) as { ticket: string; size: number };
      expect(part.size).toBe(3);
      expect(Buffer.from(await read(connection, part.ticket, 0), 'base64').toString()).toBe('ell');
      expect(await read(connection, part.ticket, 3)).toBe('');
      await expect(requestFilePeer('device-a', { ...request, range: { ...request.range, end: 5 } })).rejects.toThrow('CHANGED');
      await writeFile(file, 'world');
      await expect(requestFilePeer('device-a', request)).rejects.toThrow('CHANGED');
      const updated = await open(connection);
      expect(updated.version).not.toBe(initial.version);
      await writeFile(file, 'hello');
      await expect(read(connection, updated.ticket, 0)).rejects.toThrow('CHANGED');
    } finally {
      opened.mockRestore();
    }
  });
  it.each([65_536, 65_537])('bounds content version reads at the inline limit (%s bytes)', async (size) => {
    await truncate(file, size);
    mock.resolve.mockResolvedValue({ absPath: file, maxBytes: size });
    const openFile = fsPromises.open.bind(fsPromises);
    const handles: Awaited<ReturnType<typeof fsPromises.open>>[] = [];
    const opened = vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await openFile(...args);
      vi.spyOn(handle, 'read');
      handles.push(handle);
      return handle;
    });
    try {
      const { connection } = await connect();
      const initial = await open(connection);
      if (size === 65_537) expect(handles[0].read).not.toHaveBeenCalled();
      else expect(handles[0].read).toHaveBeenCalledOnce();
      await read(connection, initial.ticket, 0, size);
      await read(connection, initial.ticket, size);
      const part = await requestFilePeer('device-a', { action: 'open', connection,
        url: 'xdt-file://test', range: { start: 1, end: 3, version: initial.version },
      }) as { ticket: string };
      if (size === 65_537) expect(handles[1].read).not.toHaveBeenCalled();
      expect(Buffer.from(await read(connection, part.ticket, 0), 'base64').toString()).toBe('ell');
      if (size === 65_537) expect(handles[1].read).toHaveBeenCalledWith(expect.any(Buffer), 0, 3, 1);
    } finally {
      opened.mockRestore();
    }
  });
  it('rejects changed files and subsequent reads on the stopped connection', async () => {
    const { connection } = await connect(),
      { ticket } = await open(connection);
    await writeFile(file, 'changed');
    await expect(read(connection, ticket, 0)).rejects.toThrow('CHANGED');
    await expect(read(connection, ticket, 0)).rejects.toThrow();
  });
  it.each([false, true])('handles LRU touches only for versioned cache sources (%s)', async (versionedCache) => {
    mock.resolve.mockResolvedValue({ absPath: file, maxBytes: 100, sourceVersion: versionedCache ? 'remote-version-a' : undefined });
    const { connection } = await connect();
    const first = await open(connection);
    await fsPromises.utimes(file, new Date(1_000), new Date(1_000));
    if (!versionedCache) {
      await expect(read(connection, first.ticket, 0)).rejects.toThrow('CHANGED');
      return;
    }
    expect(await read(connection, first.ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
    await fsPromises.utimes(file, new Date(2_000), new Date(2_000));
    expect(await read(connection, first.ticket, 5)).toBe('');
    const second = await open(connection);
    expect(second.version).toBe(first.version);
    await read(connection, second.ticket, 0);
    await read(connection, second.ticket, 5);
    const relocated = `${file}-new-generation`;
    await fsPromises.copyFile(file, relocated);
    mock.resolve.mockResolvedValue({ absPath: relocated, maxBytes: 100, sourceVersion: 'remote-version-a' });
    const third = await open(connection);
    expect(third.version).toBe(first.version);
    await read(connection, third.ticket, 0);
    await read(connection, third.ticket, 5);
    mock.resolve.mockResolvedValue({ absPath: relocated, maxBytes: 100, sourceVersion: 'remote-version-b' });
    const changed = await open(connection);
    expect(changed.version).not.toBe(first.version);
    await truncate(relocated, 4);
    await expect(read(connection, changed.ticket, 0)).rejects.toThrow('CHANGED');
  });
  it('rejects revoked or old-owner chunks without affecting a second peer', async () => {
    const a = await connect(),
      b = await connect('device-b');
    const fa = await open(a.connection),
      fb = await open(b.connection, 'device-b');
    mock.settings.revokedControllers.push('device-a');
    await expect(read(a.connection, fa.ticket, 0)).rejects.toThrow('REVOKED');
    expect(await read(b.connection, fb.ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
    mock.current = false;
    await expect(read(b.connection, fb.ticket, 5)).rejects.toThrow('CLOSED');
  });
  it('finishes every local cleanup when the stored invoke throws on the close notice', async () => {
    const opened = vi.spyOn(fsPromises, 'open');
    const dispose = vi.spyOn(DesktopCaptureWindow.prototype, 'dispose');
    try {
      const peer = 'stopped-desktop-peer';
      const remote = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      const invoke = vi.fn((_peer: string, _channel: string, args: unknown[]) => {
        const action = (args[0] as { action: string }).action;
        if (action === 'close') throw new Error('DESKTOP_STOPPED');
        return Promise.resolve({
          ok: true,
          result:
            action === 'caps'
              ? { version: 1, streaming: true }
              : action === 'open'
                ? { ticket: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', size: 5, mimeType: 'text/plain' }
                : { connection: remote, sdp: 'v=0' },
        });
      });
      const tracked = async (index: number) => {
        const handle = await (opened.mock.results[index].value as ReturnType<
          typeof fsPromises.open
        >);
        const close = handle.close.bind(handle);
        const state = { closed: false };
        handle.close = async () => {
          await close();
          state.closed = true;
        };
        return state;
      };
      const transfer = tryPeerFile(peer, 'xdt-file://test', invoke);
      await vi.waitFor(() => expect(mock.receiving).toBeDefined());
      const receive = mock.receiving!;
      await mock.handlers.get('file-peer:host:write')!({}, receive.sink, 0, 'aGU=');
      const sink = await tracked(opened.mock.calls.findIndex((call) => call[1] === 'wx'));
      const other = await connect('device-b');
      const before = opened.mock.calls.length;
      const { ticket } = await open(other.connection, 'device-b');
      const source = await tracked(before);

      expect(() => stopFilePeers()).not.toThrow();

      expect(invoke).toHaveBeenCalledWith(peer, expect.any(String), [
        { action: 'close', connection: remote },
      ]);
      await expect(transfer).rejects.toThrow('FILE_PEER_CANCELLED');
      await vi.waitFor(() => expect(sink.closed && source.closed).toBe(true));
      await expect(read(other.connection, ticket, 0)).rejects.toThrow();
      await expect(
        mock.handlers.get('file-peer:host:write')!({}, receive.sink, 2, 'bGxv'),
      ).rejects.toThrow('FILE_PEER_BLOCK');
      expect(dispose).toHaveBeenCalled();
    } finally {
      opened.mockRestore();
      dispose.mockRestore();
    }
  });
  it('keeps a connection alive while a long attachment request is handled, then idles out', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      let finish!: (value: unknown) => void;
      const invoke = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
      const { connection } = (await requestFilePeer(
        'device-a',
        { action: 'offer', sdp: 'v=0' },
        invoke as never,
      )) as { connection: string };
      const payload = JSON.stringify({
        channel: 'device-link:file-peer',
        args: [{ action: 'attachment', connection, request: { op: 'finish' } }],
      });
      const handled = mock.handlers.get('file-peer:host:invoke')!({}, connection, payload);
      await vi.advanceTimersByTimeAsync(150_000);
      finish({ ok: true });
      await expect(handled).resolves.toBe(JSON.stringify({ ok: true }));
      await vi.advanceTimersByTimeAsync(301_000);
      await expect(
        mock.handlers.get('file-peer:host:invoke')!({}, connection, payload),
      ).rejects.toThrow('FILE_PEER_CLOSED');
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps only the stalled peer alive; another controller link and in-flight request are unaffected', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      let finishA!: (value: unknown) => void;
      let finishB!: (value: unknown) => void;
      const invokeA = vi.fn(() => new Promise((resolve) => { finishA = resolve; }));
      const invokeB = vi.fn(() => new Promise((resolve) => { finishB = resolve; }));
      const offer = async (peer: string, invoke: unknown) =>
        ((await requestFilePeer(peer, { action: 'offer', sdp: 'v=0' }, invoke as never)) as {
          connection: string;
        }).connection;
      const a = await offer('device-a', invokeA);
      const b = await offer('device-b', invokeB);
      const handle = (connection: string) =>
        mock.handlers.get('file-peer:host:invoke')!(
          {},
          connection,
          JSON.stringify({
            channel: 'device-link:file-peer',
            args: [{ action: 'attachment', connection, request: { op: 'finish' } }],
          }),
        );
      const stalledA = handle(a);
      const inflightB = handle(b);
      await vi.advanceTimersByTimeAsync(20_000);
      finishB({ ok: 'b' });
      await expect(inflightB).resolves.toBe(JSON.stringify({ ok: 'b' }));
      await vi.advanceTimersByTimeAsync(301_000);
      await expect(handle(b)).rejects.toThrow('FILE_PEER_CLOSED');
      finishA({ ok: 'a' });
      await expect(stalledA).resolves.toBe(JSON.stringify({ ok: 'a' }));
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps a stalled transfer alive past 30 seconds, renews on progress and closes after 60 idle seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { connection } = await connect();
      const { ticket } = await open(connection);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await read(connection, ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await read(connection, ticket, 5)).toBe('');
      const next = await open(connection);
      await vi.advanceTimersByTimeAsync(61_000);
      await expect(read(connection, next.ticket, 0)).rejects.toThrow('FILE_PEER_BLOCK');
    } finally {
      vi.useRealTimers();
    }
  });
  it('samples send progress without renewing the idle deadline and stops with the connection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const { connection } = await connect();
      const { ticket } = await open(connection);
      mock.commandReply.mockClear();
      await vi.advanceTimersByTimeAsync(3_000);
      const samples = () => mock.commandReply.mock.calls.filter(([action]) => action === 'stats');
      expect(samples().length).toBeGreaterThanOrEqual(3);
      await vi.advanceTimersByTimeAsync(58_000);
      await expect(read(connection, ticket, 0)).rejects.toThrow('FILE_PEER_BLOCK');
      mock.commandReply.mockClear();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(samples()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps a transfer usable when a diagnostics stats probe stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const { connection } = await connect();
      mock.replyDelay = 20_000;
      const { ticket } = await open(connection);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await read(connection, ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
      expect(await read(connection, ticket, 5)).toBe('');
      expect((await open(connection)).ticket).toEqual(expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps sampling after a failed stats probe while the transfer runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const { connection } = await connect();
      mock.replyDelay = 20_000;
      const { ticket } = await open(connection);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mock.sent.filter((action) => action === 'stats').length).toBeGreaterThanOrEqual(5);
      expect(await read(connection, ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
    } finally {
      vi.useRealTimers();
    }
  });
  it('does not let transfer chunks stretch a stalled stats probe past its budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await truncate(file, 100_000);
      mock.resolve.mockResolvedValue({ absPath: file, mimeType: 'text/plain', maxBytes: 100_000 });
      const { connection } = await connect();
      mock.replyDelay = 20_000;
      const { ticket, size } = await open(connection);
      expect(size).toBe(100_000);
      for (let offset = 0; ; offset += 16_384) {
        await vi.advanceTimersByTimeAsync(3_000);
        const base64 = await read(connection, ticket, Math.min(offset, size));
        if (!base64) break;
      }
      expect(mock.sent.filter((action) => action === 'stats').length).toBeGreaterThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });
  it('attributes channel drain to one file at a time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      mock.commandReply.mockImplementation((action) =>
        action === 'stats' ? JSON.stringify({ channel: { bufferedAmount: 5 } }) : 'v=0',
      );
      const { connection } = await connect();
      const first = await open(connection);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await read(connection, first.ticket, 0)).toBe(Buffer.from('hello').toString('base64'));
      expect(await read(connection, first.ticket, 5)).toBe('');
      await vi.advanceTimersByTimeAsync(1_000);
      await open(connection);
      mock.sent.length = 0;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(mock.sent.filter((action) => action === 'stats').length).toBeLessThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['destroyed-getter', 'send-throws', 'destroyed-contents'] as const)(
    'finishes multi-connection cleanup via the quit disposer when capture window is %s',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const opened = vi.spyOn(fsPromises, 'open');
      const dispose = vi.spyOn(DesktopCaptureWindow.prototype, 'dispose');
      try {
        const invoke = receiveInvoke();
        const tracked = async (index: number) => {
          const handle = await (opened.mock.results[index].value as ReturnType<
            typeof fsPromises.open
          >);
          const close = handle.close.bind(handle);
          const state = { closed: false };
          handle.close = async () => {
            await close();
            state.closed = true;
          };
          return state;
        };

        const transfer = tryPeerFile('quit-peer-a', 'xdt-file://test', invoke);
        await vi.waitFor(() => expect(mock.receiving).toBeDefined());
        const receive = mock.receiving!;
        await mock.handlers.get('file-peer:host:write')!({}, receive.sink, 0, 'aGU=');
        const sink = await tracked(opened.mock.calls.findIndex((call) => call[1] === 'wx'));

        const other = await connect('quit-peer-b');
        const before = opened.mock.calls.length;
        const { ticket } = await open(other.connection, 'quit-peer-b');
        const source = await tracked(before);

        mock.contentsMode = mode;
        expect(mock.appOn).not.toHaveBeenCalledWith('before-quit', expect.any(Function));
        expect(disposeFilePeers).not.toThrow();

        await expect(transfer).rejects.toThrow('FILE_PEER_CANCELLED');
        await vi.waitFor(() => expect(sink.closed && source.closed).toBe(true));
        await expect(read(other.connection, ticket, 0)).rejects.toThrow();
        await expect(
          mock.handlers.get('file-peer:host:write')!({}, receive.sink, 2, 'bGxv'),
        ).rejects.toThrow('FILE_PEER_BLOCK');
        expect(dispose).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        mock.contentsMode = 'live';
        opened.mockRestore();
        dispose.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('still sends the close command to a live capture window when another connection remains open', async () => {
    const a = await connect('live-peer-a');
    const b = await connect('live-peer-b');

    stopFilePeers('live-peer-a');

    expect(mock.closeCommands).toEqual([a.connection]);
    await expect(open(a.connection, 'live-peer-a')).rejects.toThrow('FILE_PEER_CLOSED');
    await expect(open(b.connection, 'live-peer-b')).resolves.toMatchObject({ size: 5 });
  });

  it.each(['destroyed-contents', 'send-throws'] as const)(
    'cleans up pending reply timers when sendCommand hits a %s capture window',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        await connect('healthy-peer');
        mock.contentsMode = mode;
        await expect(connect('dying-send-peer')).rejects.toThrow('FILE_PEER_CLOSED');
        mock.contentsMode = 'live';
        stopFilePeers();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        mock.contentsMode = 'live';
        vi.useRealTimers();
      }
    },
  );

  it('aborts a hanging stream-read immediately on signal cancellation and sends close exactly once', async () => {
    const peer = 'stream-abort-peer';
    setFilePeerStreamTransport((target) => target === peer, () => 'direct');
    const remote = '11111111-1111-4111-8111-111111111111';
    const ticket = '22222222-2222-4222-8222-222222222222';
    const closeCalls: unknown[] = [];
    let streamReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => { streamReadStarted = resolve; });
    const invoke = vi.fn(async (_peer: string, _channel: string, [request]: unknown[]) => {
      const req = request as { action: string };
      if (req.action === 'caps') return { ok: true, result: { version: 1, streamTransport: true, rangeReads: true } };
      if (req.action === 'stream-open') return { ok: true, result: { connection: remote } };
      if (req.action === 'open') return { ok: true, result: { ticket, size: 1024 * 1024, mimeType: 'video/mp4' } };
      if (req.action === 'stream-read') {
        streamReadStarted();
        return new Promise<{ ok: boolean; result?: unknown }>(() => {});
      }
      if (req.action === 'close') {
        closeCalls.push(req);
        return { ok: true, result: { ok: true } };
      }
      return { ok: false };
    });

    const controller = new AbortController();
    const transfer = tryPeerFile(peer, 'cindy-media://blobs/video.mp4', invoke, controller.signal);
    await readStarted;
    controller.abort();
    await expect(transfer).rejects.toThrow('FILE_PEER_CANCELLED');
    expect(closeCalls).toEqual([{ action: 'close', connection: remote }]);
  });

  it('aborts a sustained trickle stream-read via slow watchdog without waiting for hung blocks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const peer = 'stream-slow-peer';
    setFilePeerStreamTransport((target) => target === peer, () => 'direct');
    const remote = '33333333-3333-4333-8333-333333333333';
    const ticket = '44444444-4444-4444-8444-444444444444';
    const closeCalls: unknown[] = [];
    let resolveFirstBlock!: (res: { ok: boolean; result?: unknown }) => void;
    let firstReadReady!: () => void;
    const firstReady = new Promise<void>((resolve) => { firstReadReady = resolve; });
    const invoke = vi.fn((_peer: string, _channel: string, [request]: unknown[]) => {
      const req = request as { action: string; offset?: number };
      if (req.action === 'caps') return Promise.resolve({ ok: true, result: { version: 1, streamTransport: true } });
      if (req.action === 'stream-open') return Promise.resolve({ ok: true, result: { connection: remote } });
      if (req.action === 'open') return Promise.resolve({ ok: true, result: { ticket, size: 1024 * 1024, mimeType: 'image/png' } });
      if (req.action === 'stream-read' && req.offset === 0) {
        firstReadReady();
        return new Promise<{ ok: boolean; result?: unknown }>((resolve) => { resolveFirstBlock = resolve; });
      }
      if (req.action === 'stream-read') {
        return new Promise<{ ok: boolean; result?: unknown }>(() => {});
      }
      if (req.action === 'close') {
        closeCalls.push(req);
        return Promise.resolve({ ok: true, result: { ok: true } });
      }
      return Promise.resolve({ ok: false });
    });

    try {
      const transfer = tryPeerFile(peer, 'xdt-image://sess/large.png', invoke);
      await firstReady;
      await vi.advanceTimersByTimeAsync(10_000);
      resolveFirstBlock({ ok: true, result: Buffer.alloc(256 * 1024, 1).toString('base64') });
      await vi.advanceTimersByTimeAsync(6_000);
      await expect(transfer).resolves.toBeNull();
      expect(closeCalls).toEqual([{ action: 'close', connection: remote }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards preview options on open and returns preview flag without caching as original', async () => {
    const peer = 'stream-preview-peer';
    setFilePeerStreamTransport((target) => target === peer, () => 'direct');
    const remote = '55555555-5555-4555-8555-555555555555';
    const ticket = '66666666-6666-4666-8666-666666666666';
    const webp = Buffer.from('RIFF\x00\x00\x00\x00WEBP');
    const openRequests: unknown[] = [];
    const invoke = vi.fn(async (_peer: string, _channel: string, [request]: unknown[]) => {
      const req = request as { action: string; offset?: number };
      if (req.action === 'caps') return { ok: true, result: { version: 1, streamTransport: true } };
      if (req.action === 'stream-open') return { ok: true, result: { connection: remote } };
      if (req.action === 'open') {
        openRequests.push(req);
        return { ok: true, result: { ticket, size: webp.length, mimeType: 'image/webp', preview: true } };
      }
      if (req.action === 'stream-read') {
        return { ok: true, result: req.offset === 0 ? webp.toString('base64') : '' };
      }
      return { ok: true, result: { ok: true } };
    });

    const received = await tryPeerFile(
      peer,
      'xdt-image://sess/shot.png',
      invoke,
      undefined,
      undefined,
      { version: 'a'.repeat(64), size: 2 * 1024 * 1024, mimeType: 'image/png' },
      { maxWidth: 1024, format: 'webp' },
    );
    expect(received).toMatchObject({ size: webp.length, mimeType: 'image/webp', preview: true });
    expect(openRequests).toEqual([
      {
        action: 'open',
        connection: remote,
        url: 'xdt-image://sess/shot.png',
        preview: { maxWidth: 1024, format: 'webp' },
      },
    ]);
    await received?.dispose();
  });
});
