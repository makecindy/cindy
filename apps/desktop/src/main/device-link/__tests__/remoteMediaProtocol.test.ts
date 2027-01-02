import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { readRemoteDeviceFile } from '../fileAccess';
import { Readable } from 'node:stream';
import { promises as files } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceLinkError, MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS, resolveRemoteInvokeTimeoutMs } from '@cindy/device-link';

vi.mock('electron', () => ({
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  app: { getPath: () => '/tmp' },
}));

const tryPeerFile = vi.hoisted(() => vi.fn());
const tryPeerFileRange = vi.hoisted(() => vi.fn());
const persistentGet = vi.hoisted(() => vi.fn(async () => null));
const persistentPut = vi.hoisted(() => vi.fn(async () => {}));
const previewPersistentGet = vi.hoisted(() => vi.fn(async () => null));
const previewPersistentPut = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../cindy-media/integrationCache', () => ({ integrationCacheGet: vi.fn(), integrationCachePut: vi.fn() }));
const owner = vi.hoisted(() => ({ key: 'owner:1', current: true }));
const playback = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => owner.key,
  getActiveAppSession: () => ({ dataOwnerId: playback.root ? owner.key : null, mode: 'cloud' }),
}));
vi.mock('../../file-browser/remote-file-cache', () => ({
  getRemoteFileCacheRoot: () => playback.root,
  readVersionedRemoteFile: async (source: string, version: string, size: number) => {
    const file = path.join(playback.root, source + '-' + version);
    return (await files.stat(file).catch(() => null))?.size === size ? file : null;
  },
  writeVersionedRemoteFile: (source: string, version: string, file: string) =>
    files.copyFile(file, path.join(playback.root, source + '-' + version)),
  scheduleVideoCacheTrim: vi.fn(),
}));
vi.mock('../remoteMediaPersistentCache', async (importOriginal) => {
  const original = await importOriginal<typeof import('../remoteMediaPersistentCache')>();
  return {
    ...original,
    remoteMediaPersistentCache: () => ({ get: persistentGet, put: persistentPut }),
    remoteMediaPreviewPersistentCache: () => ({ get: previewPersistentGet, put: previewPersistentPut }),
  };
});
vi.mock('../broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}),
  isDataOwnerBroadcastScopeCurrent: () => owner.current,
}));
vi.mock('../filePeer', () => ({ tryPeerFile, tryPeerFileRange }));

const remoteInvoke = vi.hoisted(() => vi.fn());
vi.mock('../index', () => ({ remoteInvoke }));

const downloadToBuffer = vi.hoisted(() => vi.fn());
const openMediaStream = vi.hoisted(() => vi.fn());
const removeRemote = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../mediaTransfer.desktop', () => ({ downloadToBuffer, openMediaStream, removeRemote }));

const lookup = vi.hoisted(() => vi.fn());
const recordLocal = vi.hoisted(() => vi.fn());
const recordStream = vi.hoisted(() => vi.fn());
const retainStream = vi.hoisted(() => vi.fn());
const releaseStream = vi.hoisted(() => vi.fn());
const evictEntry = vi.hoisted(() => vi.fn());
vi.mock('../remoteMediaCacheStore', () => ({
  lookup,
  recordLocal,
  recordStream,
  retainStream,
  releaseStream,
  evictEntry,
  sweepIdleStreams: vi.fn(),
  sweepIdleLocalEntries: vi.fn(),
  __testing: { STREAM_TTL_MS: 1000 },
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() }),
}));

const serveSshRemoteMedia = vi.hoisted(() => vi.fn());
vi.mock('../../file-browser/ssh-media', () => ({ serveSshRemoteMedia }));

const blobResolveSafe = vi.hoisted(() => vi.fn());
const openBlobFile = vi.hoisted(() => vi.fn());
vi.mock('../../cindy-media/blobStore.desktop', () => ({ resolveSafe: blobResolveSafe, openBlobFile }));
const touchBlob = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../cindy-media/ledger', () => ({ touchBlob, hasNonCacheBlob: vi.fn(async () => true) }));
const fsReadFile = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({
  default: { readFile: fsReadFile },
  readFile: fsReadFile,
}));

vi.mock('../../lightboxMediaActions', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lightboxMediaActions')>();
  return { ...orig, REMOTE_IMAGE_MAX_BYTES: 16 };
});

import { protocol } from 'electron';
import { __testing, fetchRemoteMediaImageBytes, openRemoteMediaForSave, registerRemoteMediaProtocolHandler } from '../remoteMediaProtocol';
import {
  buildRemoteMediaUrl,
  parseRemoteMediaManualRetry,
  toRemoteMediaManualRetryUrl,
  toRemoteMediaPreviewUrl,
} from '../../../shared/remoteMediaUrl';
import { createMediaTransfer, type MediaTransferPorts } from '../mediaTransfer';
import { installAgentNetMediaBackend } from '../agentNetMediaRouting';
import { svgPreviewUrl } from '../../../shared/svgPreviewUrl';
import { videoCoverUrl } from '../../../shared/videoCoverUrl';
import { invalidateRemoteMediaPersistentWrites } from '../remoteMediaPersistentCache';
import { invalidateFilePeerScopes } from '../filePeerScope';

const { handleRemoteMedia } = __testing;
const URL_IMG = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, 'xdt-image://s/a.png');
const URL_VID = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, 'xdt-video://s/v.mp4');

beforeEach(() => {
  vi.clearAllMocks();
  __testing.clearActivePeerStreams();
  __testing.clearMissingMediaCache();
  invalidateFilePeerScopes();
  owner.current = true;
  owner.key = 'owner:1';
  persistentGet.mockResolvedValue(null);
  previewPersistentGet.mockResolvedValue(null);
  tryPeerFile.mockResolvedValue(null);
  tryPeerFileRange.mockResolvedValue(null);
  lookup.mockReturnValue(undefined);
  evictEntry.mockReturnValue(true);
  blobResolveSafe.mockImplementation((url: string) => ({
    absPath: `/tmp/blobs/${url.slice(-8)}`,
    mimeType: 'image/png',
    hash: 'h'.repeat(64),
  }));
  fsReadFile.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
});

describe('handleRemoteMedia', () => {
  it.each(['direct', 'relay', 'handoff'])('replays a rich answer video from disk and refetches changed versions (%s)', async route => {
    playback.root = await files.mkdtemp(path.join(os.tmpdir(), 'video-replay-'));
    const url = buildRemoteMediaUrl({ kind: 'device', deviceId: 'studio' }, 'xdt-file://open?path=%2Fexports%2Ftrailer.mp4');
    const size = 3 * 1024 ** 2 + 71;
    let version = '1'.repeat(64);
    let transferred = 0;
    const source = Buffer.alloc(size);
    for (let i = 0; i < size; i++) source[i] = i % 251;
    remoteInvoke.mockImplementation(async (_device, _channel, [request]) => ({
      ok: true, result: request.prepareOnly
        ? { ossKey: '', size, mimeType: 'video/mp4', version, transferRequired: true }
        : { ossKey: 'object/' + version, size, mimeType: 'video/mp4' },
    }));
    recordStream.mockImplementation((_device, _url, ossKey, mimeType, size) => ({ kind: 'stream', ossKey, mimeType, size }));
    openMediaStream.mockImplementation(async (_key, range: string) => {
      const [start, last] = range.slice(6).split('-');
      const end = last ? Number(last) : size - 1;
      const bytes = source.subarray(Number(start), end + 1);
      transferred += bytes.length;
      return new Response(new Uint8Array(bytes), { status: 206,
        headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + size, 'content-length': String(bytes.length) } });
    });
    tryPeerFileRange.mockImplementation(async (_device, _url, _invoke, range) => {
      if (route === 'relay' || (route === 'handoff' && range.start > 0)) return null;
      const block = path.join(playback.root, 'transfer-' + range.start);
      const data = source.subarray(range.start, range.end + 1);
      transferred += data.length;
      await files.writeFile(block, data);
      return { path: block, dispose: () => files.rm(block) };
    });
    const play = async (range: string) => {
      const response = await handleRemoteMedia(url, range);
      expect(response.status).toBe(206);
      return Buffer.from(await response.arrayBuffer());
    };
    try {
      expect((await play('bytes=0-')).equals(source)).toBe(true);
      expect(transferred).toBe(size);
      expect(openMediaStream).toHaveBeenCalledTimes(route === 'direct' ? 0 : 1);
      invalidateFilePeerScopes();
      __testing.clearActivePeerStreams();
      transferred = 0;
      expect((await play('bytes=700001-1500011')).equals(source.subarray(700001, 1500012))).toBe(true);
      expect((await play('bytes=0-')).equals(source)).toBe(true);
      expect(transferred).toBe(0);
      const saved = await readRemoteDeviceFile('studio',
        'xdt-file://local/?path=%2Fexports%2Ftrailer.mp4&baseDir=%2Fexports&maxBytes=9000000', remoteInvoke);
      expect('path' in saved).toBe(true);
      if ('path' in saved) {
        try { expect((await files.readFile(saved.path)).equals(source)).toBe(true); }
        finally { await saved.dispose(); }
      }
      expect(transferred).toBe(0);
      expect((await files.readdir(playback.root)).some(name => name.startsWith('video-'))).toBe(false);
      invalidateFilePeerScopes();
      __testing.clearActivePeerStreams();
      expect((await play('bytes=0-')).equals(source)).toBe(true);
      expect(transferred).toBe(0);
      version = '2'.repeat(64);
      source.fill(41);
      expect((await play('bytes=0-262143')).equals(source.subarray(0, 262144))).toBe(true);
      expect(transferred).toBe(262144);
      if (route === 'direct') {
        const partial = await readRemoteDeviceFile('studio', 'xdt-file://local/?path=%2Fexports%2Ftrailer.mp4', remoteInvoke);
        expect('path' in partial).toBe(true);
        if ('path' in partial) {
          try { expect((await files.readFile(partial.path)).equals(source)).toBe(true); }
          finally { await partial.dispose(); }
        }
        expect(transferred).toBe(size);
        invalidateFilePeerScopes();
        __testing.clearActivePeerStreams();
      }
      expect((await play('bytes=0-')).equals(source)).toBe(true);
      expect(transferred).toBe(size);
    } finally {
      invalidateFilePeerScopes();
      await files.rm(playback.root, { recursive: true, force: true });
      playback.root = '';
      openMediaStream.mockReset();
      recordStream.mockReset();
    }
  });

  it('opens a remote save stream beyond the image cap and releases it on cancellation', async () => {
    const cancel = vi.fn();
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 1024 });
    openMediaStream.mockResolvedValue(new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(32)); }, cancel,
    }), { headers: { 'Content-Type': 'video/mp4' } }));
    const signal = new AbortController().signal;
    const response = await openRemoteMediaForSave(URL_VID, signal);
    const reader = response.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(32);
    await reader.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    expect(releaseStream).toHaveBeenCalledOnce();
    const upstreamSignal = openMediaStream.mock.calls[0][2] as AbortSignal;
    expect(upstreamSignal).not.toBe(signal);
    expect(upstreamSignal.aborted).toBe(true);
    expect(signal.aborted).toBe(false);
  });

  it.each(['eof', 'error'] as const)('aborts the upstream request when its body reaches %s', async (ending) => {
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32 });
    openMediaStream.mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        if (ending === 'error') controller.error(new Error('upstream failed'));
        else { controller.enqueue(new Uint8Array([1])); controller.close(); }
      },
    })));

    const response = await handleRemoteMedia(URL_VID, null);
    if (ending === 'error') await expect(response.arrayBuffer()).rejects.toThrow('upstream failed');
    else expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1]));
    expect((openMediaStream.mock.calls[0][2] as AbortSignal).aborted).toBe(true);
    expect(releaseStream).toHaveBeenCalledOnce();
  });

  it('cancels one upstream without interrupting another range request for the same video', async () => {
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32 });
    openMediaStream.mockImplementation(async () => new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array([1])); },
    })));
    const [first, second] = await Promise.all([
      handleRemoteMedia(URL_VID, 'bytes=0-1'),
      handleRemoteMedia(URL_VID, 'bytes=2-3'),
    ]);
    await first.body!.cancel();
    expect((openMediaStream.mock.calls[0][2] as AbortSignal).aborted).toBe(true);
    expect((openMediaStream.mock.calls[1][2] as AbortSignal).aborted).toBe(false);
    const reader = second.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1]));
    await reader.cancel();
    expect(releaseStream).toHaveBeenCalledTimes(2);
  });

  describe('while a stream is being played', () => {
    const RELAYED = 'video';
    const ENCRYPTED = 'agent-net-v3/encrypted-reference';
    const play = async (ossKey: string) => {
      lookup.mockReturnValue({ kind: 'stream', ossKey, mimeType: 'video/mp4', size: 32 });
      let send!: (byte: number) => void;
      const open = async () => new Response(new ReadableStream({
        start(controller) { send = (byte) => controller.enqueue(Uint8Array.of(byte)); },
      }));
      installAgentNetMediaBackend({ guard: () => () => {}, available: () => true, cacheScope: () => 'test',
        upload: async () => null, remove: async () => {}, open });
      openMediaStream.mockImplementation(createMediaTransfer({
        fetch: open,
        deviceLinkApiFetch: async () => ({ getUrl: 'https://storage.example/video' }),
        requireAppCapability: () => {},
      } as unknown as MediaTransferPorts).openMediaStream);
      const response = await handleRemoteMedia(URL_VID, null);
      const reader = response.body!.getReader();
      const next = () => {
        const outcome: { byte?: number; error?: string } = {};
        void reader.read().then(({ value }) => { outcome.byte = value![0]; }, (error) => { outcome.error = error.code; });
        return outcome;
      };
      return { send, next, upstream: openMediaStream.mock.calls[0][2] as AbortSignal };
    };
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
    afterEach(() => {
      vi.useRealTimers();
      installAgentNetMediaBackend(null);
      openMediaStream.mockReset();
    });

    it('ends the response and frees the upstream when requested bytes stop arriving', async () => {
      const { send, next, upstream } = await play(RELAYED);
      send(1);
      const first = next();
      await vi.advanceTimersByTimeAsync(0);
      expect(first).toEqual({ byte: 1 });
      const second = next();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(second).toEqual({});
      await vi.advanceTimersByTimeAsync(1);
      expect(second).toEqual({ error: 'OSS_DOWNLOAD_STALLED' });
      expect(upstream.aborted).toBe(true);
      expect(releaseStream).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith('remote media stream ended early: OSS_DOWNLOAD_STALLED');
    });

    it('keeps playing when bytes arrive slowly or the player pauses for an hour', async () => {
      const { send, next, upstream } = await play(RELAYED);
      for (const byte of [1, 2, 3]) {
        const read = next();
        await vi.advanceTimersByTimeAsync(14_000);
        send(byte);
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toEqual({ byte });
      }
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(upstream.aborted).toBe(false);
      const resumed = next();
      send(4);
      await vi.advanceTimersByTimeAsync(0);
      expect(resumed).toEqual({ byte: 4 });
    });

    it('leaves encrypted media alone, whose blocks only appear once fully received', async () => {
      const { send, next } = await play(ENCRYPTED);
      const block = next();
      await vi.advanceTimersByTimeAsync(60_000);
      send(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(block).toEqual({ byte: 1 });
    });
  });

  it('checks a warm relay video version once per window and still replays it when the origin is unreachable', async () => {
    const version = 'c'.repeat(64);
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32, version });
    openMediaStream.mockImplementation(async () => new Response(new Uint8Array([1])));
    remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: '', size: 32, mimeType: 'video/mp4', version } });
    const versionChecks = () => remoteInvoke.mock.calls.filter(([, , [request]]) => request?.metadataOnly).length;
    for (const range of ['bytes=0-1', 'bytes=2-3', 'bytes=4-5']) await (await handleRemoteMedia(URL_VID, range)).arrayBuffer();
    expect(versionChecks()).toBe(1);
    const offline = 'd'.repeat(64);
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32, version: offline });
    remoteInvoke.mockRejectedValue(new DeviceLinkError('LINK_NOT_OPEN', 'origin offline'));
    const response = await handleRemoteMedia(URL_VID, 'bytes=0-1');
    expect(response.status).not.toBe(502);
    await response.arrayBuffer();
    expect(evictEntry).not.toHaveBeenCalled();
    const revoked = 'e'.repeat(64);
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32, version: revoked });
    remoteInvoke.mockResolvedValue({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    await (await handleRemoteMedia(URL_VID, 'bytes=0-1')).arrayBuffer().catch(() => {});
    expect(evictEntry).toHaveBeenCalled();
  });

  it('releases an idle response immediately when the caller aborts without reading it', async () => {
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32 });
    openMediaStream.mockResolvedValue(new Response(new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array([1])); },
    })));
    const caller = new AbortController();
    const response = await handleRemoteMedia(URL_VID, null, caller.signal);
    caller.abort();
    expect((openMediaStream.mock.calls[0][2] as AbortSignal).aborted).toBe(true);
    expect(releaseStream).toHaveBeenCalledOnce();
    await response.body!.cancel();
    expect(releaseStream).toHaveBeenCalledOnce();
  });

  it('does not open an upstream request for an already aborted caller', async () => {
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32 });
    const caller = new AbortController();
    caller.abort();
    expect((await handleRemoteMedia(URL_VID, null, caller.signal)).status).toBe(502);
    expect(openMediaStream).not.toHaveBeenCalled();
    expect(releaseStream).toHaveBeenCalledOnce();
  });

  it('discards a response that arrives after its caller has already aborted', async () => {
    lookup.mockReturnValue({ kind: 'stream', ossKey: 'video', mimeType: 'video/mp4', size: 32 });
    let opened!: (response: Response) => void;
    let started!: () => void;
    const opening = new Promise<void>((resolve) => { started = resolve; });
    openMediaStream.mockImplementation(() => new Promise<Response>((resolve) => { opened = resolve; started(); }));
    const caller = new AbortController();
    const pending = handleRemoteMedia(URL_VID, null, caller.signal);
    await opening;
    caller.abort();
    const cancel = vi.fn();
    opened(new Response(new ReadableStream({ cancel })));
    expect((await pending).status).toBe(502);
    expect(cancel).toHaveBeenCalledOnce();
    expect(releaseStream).toHaveBeenCalledOnce();
  });

  it('streams a locally owned blob through its verified handle instead of reading the whole file', async () => {
    const close = vi.fn(async () => {});
    openBlobFile.mockResolvedValue({
      file: { close, createReadStream: () => Readable.from([Buffer.alloc(32)], { objectMode: false }) },
      totalSize: 32, mimeType: 'video/mp4',
    });
    const url = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' },
      `cindy-media://blobs/${'a'.repeat(64)}.mp4`);
    const response = await openRemoteMediaForSave(url, new AbortController().signal);
    expect((await response.arrayBuffer()).byteLength).toBe(32);
    expect(openBlobFile).toHaveBeenCalledOnce();
    expect(fsReadFile).not.toHaveBeenCalled();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'inline', 'peer', 'download', 'retry'])('does not refill caches after clearing during %s', async (phase) => {
    let invokes = 0;
    remoteInvoke.mockImplementation(async () => {
      invokes++;
      if (phase === 'prepare' || phase === 'inline' || (phase === 'retry' && invokes === 2)) invalidateRemoteMediaPersistentWrites();
      return { ok: true, result: phase === 'peer'
        ? { ossKey: '', size: 3, mimeType: 'image/png', transferRequired: true }
        : phase === 'inline' ? { ossKey: '', size: 3, mimeType: 'image/png', inlineBase64: 'aW1n' }
        : { ossKey: 'image', size: 3, mimeType: 'image/png' } };
    });
    const dispose = vi.fn(async () => {});
    if (phase === 'peer') {
      tryPeerFile.mockImplementationOnce(async () => {
        invalidateRemoteMediaPersistentWrites();
        return { path: '/temporary', size: 3, mimeType: 'image/png', dispose };
      });
      fsReadFile.mockResolvedValueOnce(Buffer.from('img'));
    }
    downloadToBuffer.mockImplementation(async () => {
      if (phase === 'retry' && invokes === 1) throw new Error('stale OSS key');
      if (phase === 'download') invalidateRemoteMediaPersistentWrites();
      return { bytes: Buffer.from('img') };
    });
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(502);
    expect(recordLocal).not.toHaveBeenCalled();
    expect(persistentPut).not.toHaveBeenCalled();
    if (phase === 'peer') expect(dispose).toHaveBeenCalledOnce();
  });

  it('does not restore warm bytes from a disk read completed after cleanup', async () => {
    persistentGet.mockImplementationOnce(async () => {
      invalidateRemoteMediaPersistentWrites();
      return { bytes: Buffer.from('img'), mimeType: 'image/png' } as never;
    });
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(502);
    expect(recordLocal).not.toHaveBeenCalled();
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('serves a persisted image after the memory cache is empty without contacting the host', async () => {
    const bytes = Buffer.from('saved');
    persistentGet.mockResolvedValueOnce({ bytes, mimeType: 'image/png' } as never);
    recordLocal.mockReturnValue({ kind: 'local', bytes, mimeType: 'image/png' });
    const response = await handleRemoteMedia(URL_IMG, null);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(remoteInvoke).not.toHaveBeenCalled();
    expect(persistentPut).not.toHaveBeenCalled();
  });

  it('persists downloaded images even when the host only supports the OSS fallback', async () => {
    const bytes = Buffer.from('downloaded');
    remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: 'image', mimeType: 'image/png', size: bytes.length } });
    downloadToBuffer.mockResolvedValue({ bytes });
    recordLocal.mockReturnValue({ kind: 'local', bytes, mimeType: 'image/png' });
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(200);
    expect(persistentPut).toHaveBeenCalledWith(bytes, 'image/png');
  });

  it('revalidates mutable paths instead of serving their old warm image', async () => {
    lookup.mockReturnValue({ kind: 'local', bytes: Buffer.from('old'), mimeType: 'image/png' });
    const bytes = Buffer.from('new');
    remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: '', inlineBase64: bytes.toString('base64'), mimeType: 'image/png', size: bytes.length } });
    recordLocal.mockReturnValue({ kind: 'local', bytes, mimeType: 'image/png' });
    const url = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, 'xdt-file://local/?path=/image.png');
    const response = await handleRemoteMedia(url, null);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(remoteInvoke).toHaveBeenCalled();
  });

  it('rejects a download finishing after an account switch without publishing warm or disk bytes', async () => {
    remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: 'image', mimeType: 'image/png', size: 3 } });
    downloadToBuffer.mockImplementationOnce(async () => {
      owner.current = false;
      return { bytes: Buffer.from('old') };
    });
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(502);
    expect(recordLocal).not.toHaveBeenCalled();
    expect(persistentPut).not.toHaveBeenCalled();
  });

  it('peer image enters the existing cache and releases its temporary file without OSS', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: '', size: 3, mimeType: 'image/png', transferRequired: true },
    });
    const bytes = Buffer.from([1, 2, 3]);
    const dispose = vi.fn(async () => {});
    tryPeerFile.mockResolvedValue({
      path: '/tmp/peer-image',
      size: 3,
      mimeType: 'image/png',
      dispose,
    });
    fsReadFile.mockResolvedValue(bytes);
    recordLocal.mockReturnValue({ kind: 'local', bytes, mimeType: 'image/png' });
    const response = await handleRemoteMedia(URL_IMG, null);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(dispose).toHaveBeenCalledOnce();
    expect(remoteInvoke).toHaveBeenCalledOnce();
    expect(downloadToBuffer).not.toHaveBeenCalled();
  });

  it('releases peer staging even when reading the completed file fails', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: '', size: 3, mimeType: 'image/png', transferRequired: true },
    });
    const dispose = vi.fn(async () => {});
    tryPeerFile.mockResolvedValue({
      path: '/tmp/peer-image',
      size: 3,
      mimeType: 'image/png',
      dispose,
    });
    const response = await handleRemoteMedia(URL_IMG, null);
    expect(response.status).toBe(502);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('畸形 URL → 400', async () => {
    const r = await handleRemoteMedia('not-a-remote-media-url', null);
    expect(r.status).toBe(400);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('ssh token → 分流到 ssh-media,不触 device OSS 管线', async () => {
    serveSshRemoteMedia.mockResolvedValue(new Response(null, { status: 200 }));
    const sshOrigin = { kind: 'ssh', remoteHostId: 'h1', workdir: '/wd' } as const;
    const url = buildRemoteMediaUrl(sshOrigin, 'xdt-file://local/?path=%2Fwd%2Fa.png');
    const r = await handleRemoteMedia(url, 'bytes=0-1');
    expect(serveSshRemoteMedia).toHaveBeenCalledWith(
      sshOrigin,
      'xdt-file://local/?path=%2Fwd%2Fa.png',
      'bytes=0-1',
    );
    expect(remoteInvoke).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(r.status).toBe(200);
  });

  describe('cindy-media 本地优先', () => {
    const BLOB_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const URL_BLOB = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, BLOB_URL);

    it('本机字节仓命中 → 直接本地服务 200 + immutable,不触发远程取件', async () => {
      fsReadFile.mockResolvedValue(Buffer.from([1, 2, 3, 4]));
      const r = await handleRemoteMedia(URL_BLOB, null);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('image/png');
      expect(r.headers.get('cache-control')).toContain('immutable');
      expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([1, 2, 3, 4]);
      expect(blobResolveSafe).toHaveBeenCalledWith(BLOB_URL);
      expect(touchBlob).toHaveBeenCalledWith('h'.repeat(64));
      expect(remoteInvoke).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });

    it('本机命中 + range → 206 切片(照抄 cindyMediaProtocol 行为)', async () => {
      fsReadFile.mockResolvedValue(Buffer.from([10, 20, 30, 40]));
      const r = await handleRemoteMedia(URL_BLOB, 'bytes=1-2');
      expect(r.status).toBe(206);
      expect(r.headers.get('content-range')).toBe('bytes 1-2/4');
      expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([20, 30]);
      expect(remoteInvoke).not.toHaveBeenCalled();
    });

    it('媒体库里的 SVG 不论来自本机还是对端都禁用脚本和外部请求', async () => {
      registerRemoteMediaProtocolHandler();
      const serve = vi.mocked(protocol.handle).mock.lastCall![1];
      const open = (url: string) => serve(new Request(buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, url)) as never);
      const svg = `cindy-media://blobs/${'b'.repeat(64)}.svg`;
      fsReadFile.mockResolvedValueOnce(Buffer.from('<svg/>'));
      blobResolveSafe.mockReturnValueOnce({ absPath: '/blobs/original.svg', mimeType: 'image/svg+xml', hash: 'b'.repeat(64) });
      const local = await open(svg);
      expect(local.headers.get('content-security-policy')).toMatch(/^sandbox; default-src 'none';/);
      expect(remoteInvoke).not.toHaveBeenCalled();

      const remote = { bytes: Buffer.from('<svg/>'), mimeType: 'image/svg+xml' };
      remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: 'oss/b.svg', mimeType: remote.mimeType, size: 6 } });
      downloadToBuffer.mockResolvedValue({ bytes: remote.bytes, contentType: remote.mimeType });
      recordLocal.mockReturnValue({ kind: 'local', ...remote });
      expect((await open(svg)).headers.get('content-security-policy')).toMatch(/^sandbox; default-src 'none';/);
      expect((await open('xdt-file://local/?path=%2Fwork%2Fown.svg')).headers.has('content-security-policy')).toBe(false);
    });

    it('asks the other computer for a video cover and never for the video itself', async () => {
      registerRemoteMediaProtocolHandler();
      const serve = vi.mocked(protocol.handle).mock.lastCall![1];
      const video = 'xdt-file://local/?path=%2Fwork%2Fclip.mp4';
      const open = (url: string) => serve(new Request(videoCoverUrl(buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, url))) as never);
      const answer = (result: object) => remoteInvoke.mockResolvedValueOnce({ ok: true, result: { ossKey: '', size: 4, ...result } });

      answer({ mimeType: 'image/jpeg', inlineBase64: Buffer.from('jpeg').toString('base64') });
      const cover = await open(video);
      expect([cover.status, cover.headers.get('content-type'), await cover.text()]).toEqual([200, 'image/jpeg', 'jpeg']);
      expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith('dev-1', 'device-link:media:fetch', [
        { url: video, prepareOnly: true, metadataOnly: true, thumbnail: true },
      ]);

      answer({ mimeType: 'video/mp4', transferRequired: true });
      expect((await open(video)).status).toBe(422);
      answer({ mimeType: 'video/mp4', inlineBase64: 'dmlkZW8=' });
      expect((await open(video)).status).toBe(422);
      remoteInvoke.mockRejectedValueOnce(new Error('offline'));
      expect((await open(video)).status).toBe(422);
      remoteInvoke.mockClear();
      expect((await open(video + '&sessionId=s&remoteHostId=h&workdir=%2Fwork')).status).toBe(422);
      expect(remoteInvoke).not.toHaveBeenCalled();
      expect(downloadToBuffer).not.toHaveBeenCalled();
    });

    it('对端 SVG 的预览请求轮到时才取件，并且只返回渲染后的图片', async () => {
      const turns: Array<() => Promise<Response>> = [];
      const png = new Response('png', { headers: { 'Content-Type': 'image/png' } });
      const fromDownload = vi.fn(async (download: () => Promise<Response>) => { turns.push(download); return png; });
      registerRemoteMediaProtocolHandler({ fromDownload, fromFile: vi.fn() });
      const request = new Request(svgPreviewUrl(
        buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, 'xdt-file://local/?path=%2Fwork%2Flogo.svg'),
      ));
      expect(await vi.mocked(protocol.handle).mock.lastCall![1](request as never)).toBe(png);
      expect(remoteInvoke).not.toHaveBeenCalled();

      const remote = { bytes: Buffer.from('<svg/>'), mimeType: 'image/svg+xml' };
      remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: 'oss/logo.svg', mimeType: remote.mimeType, size: 6 } });
      downloadToBuffer.mockResolvedValue({ bytes: remote.bytes, contentType: remote.mimeType });
      recordLocal.mockReturnValue({ kind: 'local', ...remote });
      expect(await (await turns[0]()).text()).toBe('<svg/>');
    });

    it('本机无此 blob(ENOENT)→ 照常远程取件(发送端竞态之外的正常远端图)', async () => {
      remoteInvoke.mockResolvedValue({
        ok: true,
        result: { ossKey: 'oss/b.png', mimeType: 'image/png', size: 3 },
      });
      downloadToBuffer.mockResolvedValue({
        bytes: Buffer.from([7, 8, 9]),
        contentType: 'image/png',
      });
      recordLocal.mockReturnValue({
        kind: 'local',
        bytes: Buffer.from([7, 8, 9]),
        mimeType: 'image/png',
      });
      const r = await handleRemoteMedia(URL_BLOB, null);
      expect(remoteInvoke).toHaveBeenCalledWith('dev-1', 'device-link:media:fetch', [
        { url: BLOB_URL, prepareOnly: true, metadataOnly: true },
      ]);
      expect(r.status).toBe(200);
    });

    it('xdt-image:// 不做本地短路(session 级缓存地址两端不可互认)', async () => {
      remoteInvoke.mockResolvedValue({
        ok: true,
        result: { ossKey: 'oss/k.png', mimeType: 'image/png', size: 3 },
      });
      downloadToBuffer.mockResolvedValue({
        bytes: Buffer.from([7, 8, 9]),
        contentType: 'image/png',
      });
      recordLocal.mockReturnValue({
        kind: 'local',
        bytes: Buffer.from([7, 8, 9]),
        mimeType: 'image/png',
      });
      await handleRemoteMedia(URL_IMG, null);
      expect(blobResolveSafe).not.toHaveBeenCalled();
      expect(fsReadFile).not.toHaveBeenCalled();
      expect(remoteInvoke).toHaveBeenCalled();
    });
  });

  it.each([
    { range: null, expected: [1, 2, 3, 4] },
    { range: 'bytes=1-2', expected: [2, 3] },
  ])('serves only the requested view and isolates it from later writes ($range)', async ({ range, expected }) => {
    const bytes = Buffer.from([99, 1, 2, 3, 4, 99]).subarray(1, 5);
    lookup.mockReturnValue({ kind: 'local', bytes, mimeType: 'image/png' });
    const response = await handleRemoteMedia(URL_IMG, range);
    bytes.fill(0);
    expect(response.headers.get('content-length')).toBe(String(expected.length));
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(expected);
  });

  it('缓存命中 local(无 range)→ 200 整文件,不触发取件', async () => {
    lookup.mockReturnValue({
      kind: 'local',
      bytes: Buffer.from([1, 2, 3, 4]),
      mimeType: 'image/png',
    });
    const r = await handleRemoteMedia(URL_IMG, null);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([1, 2, 3, 4]);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('缓存命中 local + range → 206 + Content-Range', async () => {
    lookup.mockReturnValue({
      kind: 'local',
      bytes: Buffer.from([10, 20, 30, 40]),
      mimeType: 'image/png',
    });
    const r = await handleRemoteMedia(URL_IMG, 'bytes=1-2');
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 1-2/4');
    expect([...new Uint8Array(await r.arrayBuffer())]).toEqual([20, 30]);
  });

  it('未命中 + 图片 → media:fetch → 整下 → 删 OSS → recordLocal → 200', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/k.png', mimeType: 'image/png', size: 3 },
    });
    downloadToBuffer.mockResolvedValue({ bytes: Buffer.from([7, 8, 9]), contentType: 'image/png' });
    recordLocal.mockReturnValue({
      kind: 'local',
      bytes: Buffer.from([7, 8, 9]),
      mimeType: 'image/png',
    });

    const r = await handleRemoteMedia(URL_IMG, null);
    expect(remoteInvoke).toHaveBeenCalledWith('dev-1', 'device-link:media:fetch', [
      { url: 'xdt-image://s/a.png', prepareOnly: true, metadataOnly: true },
    ]);
    expect(downloadToBuffer).toHaveBeenCalledWith('oss/k.png');
    expect(removeRemote).toHaveBeenCalledWith('oss/k.png', expect.any(Function));
    expect(recordLocal).toHaveBeenCalledWith(
      'dev-1',
      'xdt-image://s/a.png',
      expect.any(Buffer),
      'image/png',
    );
    expect(r.status).toBe(200);
  });

  it.each([false, true])('视频保持流式播放，清理图片缓存不影响取件 (clear=%s)', async (clear) => {
    remoteInvoke.mockImplementation(async () => {
      if (clear) invalidateRemoteMediaPersistentWrites();
      return { ok: true, result: { ossKey: 'oss/v.mp4', mimeType: 'video/mp4', size: 1000 } };
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/v.mp4',
      mimeType: 'video/mp4',
      size: 1000,
    });
    openMediaStream.mockResolvedValue(
      new Response(new Uint8Array([1, 2]).buffer, {
        status: 206,
        headers: { 'content-range': 'bytes 0-1/1000', 'content-length': '2' },
      }),
    );

    const r = await handleRemoteMedia(URL_VID, 'bytes=0-1');
    expect(recordStream).toHaveBeenCalledWith(
      'dev-1',
      'xdt-video://s/v.mp4',
      'oss/v.mp4',
      'video/mp4',
      1000,
    );
    expect(openMediaStream).toHaveBeenCalledWith('oss/v.mp4', 'bytes=0-1', expect.any(AbortSignal));
    expect(downloadToBuffer).not.toHaveBeenCalled();
    expect(removeRemote).not.toHaveBeenCalled();
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 0-1/1000');
    expect(r.headers.get('content-type')).toBe('video/mp4');
  });

  it('大文件(非视频/音频,> 64MiB)→ 不整下进内存,走 OSS 流式', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/big.pdf', mimeType: 'application/pdf', size: 100 * 1024 * 1024 },
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/big.pdf',
      mimeType: 'application/pdf',
      size: 100 * 1024 * 1024,
    });
    openMediaStream.mockResolvedValue(
      new Response(new Uint8Array([1]).buffer, { status: 200, headers: {} }),
    );
    await handleRemoteMedia(
      buildRemoteMediaUrl(
        { kind: 'device', deviceId: 'dev-1' },
        'xdt-file://local/?path=%2Fbig.pdf',
      ),
      null,
    );
    expect(recordStream).toHaveBeenCalled();
    expect(downloadToBuffer).not.toHaveBeenCalled();
    expect(removeRemote).not.toHaveBeenCalled();
  });

  it('media:fetch 失败 → 502', async () => {
    remoteInvoke.mockResolvedValue({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: 'boom' },
    });
    const r = await handleRemoteMedia(URL_IMG, null);
    expect(r.status).toBe(502);
  });

  it('reproduces 5 missing images across 17 retry/focus rounds with HTTP 404 negative caching (5 RPCs instead of 85)', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
      remoteInvoke.mockResolvedValue({
        ok: false,
        error: {
          code: 'MEDIA_FETCH_FAILED',
          message: '[MEDIA_SOURCE_MISSING] Media source is missing on this Host',
        },
      });
      const previewUrls = Array.from({ length: 5 }, (_, idx) =>
        toRemoteMediaPreviewUrl(
          buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, `xdt-image://s/missing-${idx}.png`),
        ),
      );
      for (let round = 0; round < 17; round++) {
        const responses = await Promise.all(previewUrls.map((url) => handleRemoteMedia(url, null)));
        for (const response of responses) {
          expect(response.status).toBe(404);
          expect(response.headers.get('cache-control')).toBe('no-store');
        }
        vi.advanceTimersByTime(5_000);
      }
      expect(remoteInvoke).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps transient and path-injected errors as HTTP 502 without entering negative cache', async () => {
    remoteInvoke
      .mockResolvedValueOnce({
        ok: false,
        error: {
          code: 'MEDIA_FETCH_FAILED',
          message: '[PERMISSION_DENIED] path /tmp/[MEDIA_SOURCE_MISSING].png',
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'MEDIA_FETCH_FAILED', message: 'timeout' },
      });
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(502);
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(502);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(__testing.missingMediaCacheSize()).toBe(0);
  });

  it('shares negative cache between preview and original while honoring hard TTL, manual retry, save bypass, and replay guard', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
      const previewUrl = toRemoteMediaPreviewUrl(URL_IMG);
      remoteInvoke.mockResolvedValue({
        ok: false,
        error: {
          code: 'MEDIA_FETCH_FAILED',
          message: '[MEDIA_SOURCE_MISSING] Media source is missing on this Host',
        },
      });

      expect((await handleRemoteMedia(previewUrl, null)).status).toBe(404);
      expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(__testing.MISSING_MEDIA_TTL_MS - 1);
      expect((await handleRemoteMedia(previewUrl, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      const retry1 = toRemoteMediaManualRetryUrl(previewUrl, 'win1-1');
      expect(parseRemoteMediaManualRetry(retry1)).toBe('win1-1');
      expect((await handleRemoteMedia(retry1, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(2);

      expect((await handleRemoteMedia(retry1, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(2);

      const retry2 = toRemoteMediaManualRetryUrl(previewUrl, 'win2-1');
      const restoredBytes = Buffer.from('restored');
      remoteInvoke.mockResolvedValueOnce({
        ok: true,
        result: { ossKey: '', size: restoredBytes.length, mimeType: 'image/png', inlineBase64: restoredBytes.toString('base64') },
      });
      recordLocal.mockReturnValueOnce({ kind: 'local', bytes: restoredBytes, mimeType: 'image/png' });
      const recovered = await handleRemoteMedia(retry2, null);
      expect(recovered.status).toBe(200);
      expect(remoteInvoke).toHaveBeenCalledTimes(3);
      expect(__testing.missingMediaCacheSize()).toBe(0);

      remoteInvoke.mockResolvedValueOnce({
        ok: false,
        error: { code: 'MEDIA_SOURCE_MISSING', message: 'gone again' },
      });
      expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(4);

      remoteInvoke.mockResolvedValueOnce({
        ok: true,
        result: { ossKey: '', size: restoredBytes.length, mimeType: 'image/png', inlineBase64: restoredBytes.toString('base64') },
      });
      recordLocal.mockReturnValueOnce({ kind: 'local', bytes: restoredBytes, mimeType: 'image/png' });
      const saved = await openRemoteMediaForSave(URL_IMG, new AbortController().signal);
      expect(saved.status).toBe(200);
      expect(remoteInvoke).toHaveBeenCalledTimes(5);
      expect(__testing.missingMediaCacheSize()).toBe(0);

      remoteInvoke.mockResolvedValueOnce({
        ok: false,
        error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] gone' },
      });
      expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(6);

      vi.advanceTimersByTime(__testing.MISSING_MEDIA_TTL_MS - 1);
      expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(6);

      vi.advanceTimersByTime(1);
      remoteInvoke.mockResolvedValueOnce({
        ok: true,
        result: { ossKey: '', size: restoredBytes.length, mimeType: 'image/png', inlineBase64: restoredBytes.toString('base64') },
      });
      recordLocal.mockReturnValueOnce({ kind: 'local', bytes: restoredBytes, mimeType: 'image/png' });
      expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(200);
      expect(remoteInvoke).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears stale negative cache when a manual retry hits a transient 502 error', async () => {
    remoteInvoke
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] missing' },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'DEVICE_OFFLINE', message: 'offline' },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: '', size: 2, mimeType: 'image/png', inlineBase64: 'b2s=' },
      });
    recordLocal.mockReturnValueOnce({ kind: 'local', bytes: Buffer.from('ok'), mimeType: 'image/png' });

    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect((await handleRemoteMedia(toRemoteMediaManualRetryUrl(URL_IMG, 'r-1'), null)).status).toBe(502);
    expect(__testing.missingMediaCacheSize()).toBe(0);
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(200);
    expect(remoteInvoke).toHaveBeenCalledTimes(3);
  });

  it('isolates negative cache across account switches, cache cleanup, peer invalidation, and stale in-flight refills', async () => {
    remoteInvoke.mockResolvedValue({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] missing' },
    });

    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    owner.key = 'owner:2';
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);

    invalidateRemoteMediaPersistentWrites();
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(3);

    invalidateFilePeerScopes('dev-1');
    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(4);

    let finishOwnerSwitch!: (value: unknown) => void;
    const ownerSwitchStarted = Promise.withResolvers<void>();
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOwnerSwitch = resolve;
          ownerSwitchStarted.resolve();
        }),
    );
    invalidateRemoteMediaPersistentWrites();
    const pendingSwitch = handleRemoteMedia(URL_IMG, null);
    await ownerSwitchStarted.promise;
    owner.current = false;
    owner.key = 'owner:3';
    finishOwnerSwitch({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] stale' },
    });
    expect((await pendingSwitch).status).toBe(502);
    expect(__testing.missingMediaCacheSize()).toBe(0);

    owner.current = true;
    let finishCleared!: (value: unknown) => void;
    const clearedStarted = Promise.withResolvers<void>();
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCleared = resolve;
          clearedStarted.resolve();
        }),
    );
    const pendingCleared = handleRemoteMedia(URL_IMG, null);
    await clearedStarted.promise;
    invalidateRemoteMediaPersistentWrites();
    finishCleared({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] stale-after-clear' },
    });
    expect((await pendingCleared).status).toBe(404);
    expect(__testing.missingMediaCacheSize()).toBe(0);

    let finishSlowPreview!: (value: unknown) => void;
    const slowPreviewStarted = Promise.withResolvers<void>();
    const previewUrl = toRemoteMediaPreviewUrl(URL_IMG);
    const freshBytes = Buffer.from('fresh');
    remoteInvoke
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSlowPreview = resolve;
            slowPreviewStarted.resolve();
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: '', size: freshBytes.length, mimeType: 'image/png', inlineBase64: freshBytes.toString('base64') },
      });
    recordLocal.mockReturnValueOnce({ kind: 'local', bytes: freshBytes, mimeType: 'image/png' });
    const slowPreview = handleRemoteMedia(previewUrl, null);
    await slowPreviewStarted.promise;
    const fastSave = await openRemoteMediaForSave(URL_IMG, new AbortController().signal);
    expect(fastSave.status).toBe(200);
    finishSlowPreview({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] late' },
    });
    expect((await slowPreview).status).toBe(404);
    expect(__testing.missingMediaCacheSize()).toBe(0);
  });

  it('serves retained persistent preview when original is negatively cached while keeping original 404 cached', async () => {
    const thumbBytes = Buffer.from('retained-disk-webp-thumb');
    const previewUrl = toRemoteMediaPreviewUrl(URL_IMG);
    const cacheMap = new Map<string, { kind: 'local'; bytes: Buffer; mimeType: string }>();
    lookup.mockImplementation((dev: string, url: string) => cacheMap.get(`${dev}\0${url}`));
    recordLocal.mockImplementation((dev: string, url: string, bytes: Buffer, mimeType: string) => {
      const entry = { kind: 'local' as const, bytes, mimeType };
      cacheMap.set(`${dev}\0${url}`, entry);
      return entry;
    });
    remoteInvoke.mockResolvedValue({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] missing original' },
    });

    const firstOriginal = await handleRemoteMedia(URL_IMG, null);
    expect(firstOriginal.status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(__testing.missingMediaCacheSize()).toBe(1);

    previewPersistentGet.mockResolvedValue({ bytes: thumbBytes, mimeType: 'image/webp' } as never);

    const previewFromDisk = await handleRemoteMedia(previewUrl, null);
    expect(previewFromDisk.status).toBe(200);
    expect(previewFromDisk.headers.get('Content-Type')).toBe('image/webp');
    expect(Buffer.from(await previewFromDisk.arrayBuffer())).toEqual(thumbBytes);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(previewPersistentGet).toHaveBeenCalledTimes(1);
    expect(__testing.missingMediaCacheSize()).toBe(1);

    const secondOriginal = await handleRemoteMedia(URL_IMG, null);
    expect(secondOriginal.status).toBe(404);
    expect(secondOriginal.headers.get('Cache-Control')).toBe('no-store');
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    const previewFromMemory = await handleRemoteMedia(previewUrl, null);
    expect(previewFromMemory.status).toBe(200);
    expect(Buffer.from(await previewFromMemory.arrayBuffer())).toEqual(thumbBytes);
    expect(previewPersistentGet).toHaveBeenCalledTimes(1);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });

  it('serves retained persistent original when negative cache is populated and clears stale 404', async () => {
    const origBytes = Buffer.from('retained-disk-png-original');
    remoteInvoke.mockResolvedValue({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] missing' },
    });
    recordLocal.mockReturnValueOnce({ kind: 'local', bytes: origBytes, mimeType: 'image/png' });

    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(__testing.missingMediaCacheSize()).toBe(1);

    persistentGet.mockResolvedValueOnce({ bytes: origBytes, mimeType: 'image/png' } as never);

    const res = await handleRemoteMedia(URL_IMG, null);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(origBytes);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(__testing.missingMediaCacheSize()).toBe(0);
  });

  it('keeps original missing entry when concurrent thumbnail is served from local persistent preview', async () => {
    let finishOriginal!: (value: unknown) => void;
    const originalStarted = Promise.withResolvers<void>();
    const thumbBytes = Buffer.from('concurrent-disk-webp-thumb');
    const previewUrl = toRemoteMediaPreviewUrl(URL_IMG);
    remoteInvoke.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOriginal = resolve;
          originalStarted.resolve();
        }),
    );
    previewPersistentGet.mockResolvedValueOnce({ bytes: thumbBytes, mimeType: 'image/webp' } as never);
    recordLocal.mockReturnValueOnce({ kind: 'local', bytes: thumbBytes, mimeType: 'image/webp' });

    const originalReq = handleRemoteMedia(URL_IMG, null);
    await originalStarted.promise;

    const previewRes = await handleRemoteMedia(previewUrl, null);
    expect(previewRes.status).toBe(200);
    expect(Buffer.from(await previewRes.arrayBuffer())).toEqual(thumbBytes);

    finishOriginal({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] missing' },
    });
    expect((await originalReq).status).toBe(404);
    expect(__testing.missingMediaCacheSize()).toBe(1);

    expect((await handleRemoteMedia(URL_IMG, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });

  it.each(['cache-clear', 'peer-invalidate'] as const)(
    'does not let a newer request join an obsolete in-flight failure after %s',
    async (invalidation) => {
      let finishObsolete!: (value: unknown) => void;
      const obsoleteStarted = Promise.withResolvers<void>();
      let finishFresh!: (value: unknown) => void;
      const freshStarted = Promise.withResolvers<void>();
      const restoredBytes = Buffer.from('restored-after-invalidation');
      remoteInvoke
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishObsolete = resolve;
              obsoleteStarted.resolve();
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishFresh = resolve;
              freshStarted.resolve();
            }),
        );
      recordLocal.mockReturnValueOnce({
        kind: 'local',
        bytes: restoredBytes,
        mimeType: 'image/png',
      });

      const obsoleteRequest = handleRemoteMedia(URL_IMG, null);
      await obsoleteStarted.promise;

      if (invalidation === 'cache-clear') {
        invalidateRemoteMediaPersistentWrites();
      } else {
        invalidateFilePeerScopes('dev-1');
      }

      const freshRequest = handleRemoteMedia(URL_IMG, null);
      await freshStarted.promise;
      expect(remoteInvoke).toHaveBeenCalledTimes(2);

      finishObsolete({
        ok: false,
        error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] obsolete' },
      });
      const obsoleteRes = await obsoleteRequest;
      expect(obsoleteRes.status).toBe(404);
      expect(__testing.missingMediaCacheSize()).toBe(0);

      finishFresh({
        ok: true,
        result: {
          ossKey: '',
          size: restoredBytes.length,
          mimeType: 'image/png',
          inlineBase64: restoredBytes.toString('base64'),
        },
      });
      const freshRes = await freshRequest;
      expect(freshRes.status).toBe(200);
      expect(Buffer.from(await freshRes.arrayBuffer())).toEqual(restoredBytes);
      expect(__testing.missingMediaCacheSize()).toBe(0);
    },
  );

  it('bounds negative cache entries at MISSING_MEDIA_CACHE_MAX with FIFO/LRU eviction', async () => {
    remoteInvoke.mockResolvedValue({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] missing' },
    });
    const total = __testing.MISSING_MEDIA_CACHE_MAX + 8;
    for (let i = 0; i < total; i++) {
      const url = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, `xdt-image://s/cap-${i}.png`);
      expect((await handleRemoteMedia(url, null)).status).toBe(404);
    }
    expect(__testing.missingMediaCacheSize()).toBe(__testing.MISSING_MEDIA_CACHE_MAX);
    const evictedUrl = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, 'xdt-image://s/cap-0.png');
    const retainedUrl = buildRemoteMediaUrl(
      { kind: 'device', deviceId: 'dev-1' },
      `xdt-image://s/cap-${total - 1}.png`,
    );
    expect((await handleRemoteMedia(retainedUrl, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(total);
    expect((await handleRemoteMedia(evictedUrl, null)).status).toBe(404);
    expect(remoteInvoke).toHaveBeenCalledTimes(total + 1);
  });

  it('caches SSH 404 responses within TTL and allows manual retry and save bypass', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
      const sshOrigin = { kind: 'ssh', remoteHostId: 'h1', workdir: '/wd' } as const;
      const url = buildRemoteMediaUrl(sshOrigin, 'xdt-file://local/?path=%2Fwd%2Fmissing.png');
      serveSshRemoteMedia.mockResolvedValue(new Response(null, { status: 404 }));

      expect((await handleRemoteMedia(url, null)).status).toBe(404);
      expect((await handleRemoteMedia(url, null)).status).toBe(404);
      expect(serveSshRemoteMedia).toHaveBeenCalledTimes(1);

      serveSshRemoteMedia.mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
      expect((await handleRemoteMedia(toRemoteMediaManualRetryUrl(url, 'ssh-1'), null)).status).toBe(200);
      expect(serveSshRemoteMedia).toHaveBeenCalledTimes(2);
      expect(__testing.missingMediaCacheSize()).toBe(0);

      serveSshRemoteMedia.mockResolvedValueOnce(new Response(null, { status: 404 }));
      expect((await handleRemoteMedia(url, null)).status).toBe(404);
      serveSshRemoteMedia.mockResolvedValueOnce(new Response(new Uint8Array([2]), { status: 200 }));
      expect((await openRemoteMediaForSave(url, new AbortController().signal)).status).toBe(200);
      expect(serveSshRemoteMedia).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records negative cache when peer-stream OSS fallback hits [MEDIA_SOURCE_MISSING]', async () => {
    const hash = '7'.repeat(64);
    const blobVideo = `cindy-media://blobs/${hash}.mp4`;
    const remoteBlobVideo = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, blobVideo);
    const probeSize = 256 * 1024;
    const totalSize = probeSize + 32;
    const version = '6'.repeat(64);
    const probeBytes = Buffer.alloc(probeSize, 0x5a);
    const dispose = vi.fn(async () => {});
    const nodeFs = await import('node:fs');
    const readFileSpy = vi.spyOn(nodeFs.promises, 'readFile').mockImplementation(async (p: unknown) => {
      if (p === '/tmp/probe-missing') return probeBytes;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    tryPeerFileRange
      .mockResolvedValueOnce({ path: '/tmp/probe-missing', size: probeSize, mimeType: 'video/mp4', version, dispose })
      .mockResolvedValueOnce(null);
    remoteInvoke.mockImplementation(async (_dev: string, _ch: string, [req]: [{ prepareOnly?: boolean }]) => {
      if (req.prepareOnly) {
        return {
          ok: true,
          result: { ossKey: '', size: totalSize, mimeType: 'video/mp4', version, transferRequired: true },
        };
      }
      return {
        ok: false,
        error: { code: 'MEDIA_FETCH_FAILED', message: '[MEDIA_SOURCE_MISSING] Media source is missing on this Host' },
      };
    });
    try {
      const firstRes = await handleRemoteMedia(remoteBlobVideo, 'bytes=0-');
      expect(firstRes.status).toBe(206);
      await expect(firstRes.arrayBuffer()).rejects.toThrow();
      expect(remoteInvoke).toHaveBeenCalledTimes(2);

      const retryRes = await handleRemoteMedia(remoteBlobVideo, 'bytes=0-');
      expect(retryRes.status).toBe(404);
      expect(remoteInvoke).toHaveBeenCalledTimes(2);
    } finally {
      readFileSpy.mockRestore();
    }
  });

  it('下载失败(被控端去重缓存悬空 key)→ 带 skipCache 重取一次并成功', async () => {
    remoteInvoke
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/stale.png', mimeType: 'image/png', size: 3 },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/fresh.png', mimeType: 'image/png', size: 3 },
      });
    downloadToBuffer
      .mockRejectedValueOnce(new Error('OSS GET 失败 (404)'))
      .mockResolvedValueOnce({ bytes: Buffer.from([7, 8, 9]), contentType: 'image/png' });
    recordLocal.mockReturnValue({
      kind: 'local',
      bytes: Buffer.from([7, 8, 9]),
      mimeType: 'image/png',
    });

    const r = await handleRemoteMedia(URL_IMG, null);
    expect(remoteInvoke).toHaveBeenNthCalledWith(1, 'dev-1', 'device-link:media:fetch', [
      { url: 'xdt-image://s/a.png', prepareOnly: true, metadataOnly: true },
    ]);
    expect(remoteInvoke).toHaveBeenNthCalledWith(2, 'dev-1', 'device-link:media:fetch', [
      { url: 'xdt-image://s/a.png', prepareOnly: false, skipCache: true },
    ]);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', remoteInvoke.mock.calls[1]?.[2], 'desktop'))
      .toBe(MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS);
    expect(downloadToBuffer).toHaveBeenNthCalledWith(2, 'oss/fresh.png');
    expect(removeRemote).toHaveBeenCalledWith('oss/stale.png', expect.any(Function));
    expect(removeRemote).toHaveBeenCalledWith('oss/fresh.png', expect.any(Function));
    expect(r.status).toBe(200);
  });

  it('skipCache 重取后仍失败 → 502(不无限重试)', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/k.png', mimeType: 'image/png', size: 3 },
    });
    downloadToBuffer.mockRejectedValue(new Error('OSS GET 失败 (404)'));
    const r = await handleRemoteMedia(URL_IMG, null);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(r.status).toBe(502);
  });

  it('客户端取消大图首开(AbortError)→ 不逐出、不重传,按原语义 502', async () => {
    const BIG = 100 * 1024 * 1024;
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/big.png', mimeType: 'image/png', size: BIG },
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/big.png',
      mimeType: 'image/png',
      size: BIG,
    });
    openMediaStream.mockRejectedValue(new Error('AbortError: The operation was aborted'));
    const ctl = new AbortController();
    ctl.abort();

    const r = await handleRemoteMedia(URL_IMG, null, ctl.signal);
    expect(r.status).toBe(502);
    expect(evictEntry).not.toHaveBeenCalled();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });

  it('大图流式条目首开失败(悬空 key)→ 逐出坏条目 + skipCache 重取并成功', async () => {
    const BIG = 100 * 1024 * 1024;
    remoteInvoke
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/stale.png', mimeType: 'image/png', size: BIG },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/fresh.png', mimeType: 'image/png', size: BIG },
      });
    recordStream
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/stale.png',
        mimeType: 'image/png',
        size: BIG,
      })
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/fresh.png',
        mimeType: 'image/png',
        size: BIG,
      });
    openMediaStream
      .mockRejectedValueOnce(new Error('OSS GET 失败 (404)'))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]).buffer, { status: 200, headers: {} }),
      );

    const r = await handleRemoteMedia(URL_IMG, null);
    expect(remoteInvoke).toHaveBeenNthCalledWith(2, 'dev-1', 'device-link:media:fetch', [
      { url: 'xdt-image://s/a.png', prepareOnly: false, skipCache: true },
    ]);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', remoteInvoke.mock.calls[1]?.[2], 'desktop'))
      .toBe(MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS);
    expect(evictEntry).toHaveBeenCalledWith('dev-1', 'xdt-image://s/a.png', 'oss/stale.png');
    expect(openMediaStream).toHaveBeenNthCalledWith(2, 'oss/fresh.png', undefined, expect.any(AbortSignal));
    expect(r.status).toBe(200);
  });

  it('cindy-media 大图流式条目首开失败(悬空 key)→ 同 xdt-image 自愈(也进被控端去重缓存)', async () => {
    const BIG = 100 * 1024 * 1024;
    const URL_CINDY = buildRemoteMediaUrl(
      { kind: 'device', deviceId: 'dev-1' },
      'cindy-media://blobs/abcdef1234567890.png',
    );
    remoteInvoke
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/stale.png', mimeType: 'image/png', size: BIG },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/fresh.png', mimeType: 'image/png', size: BIG },
      });
    recordStream
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/stale.png',
        mimeType: 'image/png',
        size: BIG,
      })
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/fresh.png',
        mimeType: 'image/png',
        size: BIG,
      });
    openMediaStream
      .mockRejectedValueOnce(new Error('OSS GET 失败 (404)'))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]).buffer, { status: 200, headers: {} }),
      );

    const r = await handleRemoteMedia(URL_CINDY, null);
    expect(remoteInvoke).toHaveBeenNthCalledWith(2, 'dev-1', 'device-link:media:fetch', [
      { url: 'cindy-media://blobs/abcdef1234567890.png', prepareOnly: false, skipCache: true },
    ]);
    expect(evictEntry).toHaveBeenCalledWith(
      'dev-1',
      'cindy-media://blobs/abcdef1234567890.png',
      'oss/stale.png',
    );
    expect(r.status).toBe(200);
  });

  it('大图流式条目仍有 in-flight 消费者时首开失败 → 拒绝逐出,502 不重取', async () => {
    const BIG = 100 * 1024 * 1024;
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/live.png', mimeType: 'image/png', size: BIG },
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/live.png',
      mimeType: 'image/png',
      size: BIG,
    });
    openMediaStream.mockRejectedValue(new Error('aborted'));
    evictEntry.mockReturnValue(false);

    const r = await handleRemoteMedia(URL_IMG, null);
    expect(r.status).toBe(502);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });

  it('并发失败请求:条目已被并发自愈换成新对象 → 改服新条目,不误删不重传', async () => {
    const BIG = 100 * 1024 * 1024;
    remoteInvoke.mockResolvedValueOnce({
      ok: true,
      result: { ossKey: 'oss/stale.png', mimeType: 'image/png', size: BIG },
    });
    recordStream.mockReturnValueOnce({
      kind: 'stream',
      ossKey: 'oss/stale.png',
      mimeType: 'image/png',
      size: BIG,
    });
    openMediaStream
      .mockRejectedValueOnce(new Error('OSS GET 失败 (404)'))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([2]).buffer, { status: 200, headers: {} }),
      );
    evictEntry.mockReturnValueOnce(false);
    lookup
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/fresh.png',
        mimeType: 'image/png',
        size: BIG,
        inFlight: 0,
      });

    const r = await handleRemoteMedia(URL_IMG, null);
    expect(evictEntry).toHaveBeenCalledWith('dev-1', 'xdt-image://s/a.png', 'oss/stale.png');
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(openMediaStream).toHaveBeenNthCalledWith(2, 'oss/fresh.png', undefined, expect.any(AbortSignal));
    expect(r.status).toBe(200);
  });

  it('自愈重取挂在 inflight 上:窗口期并发请求并入,不再发起普通取件', async () => {
    const BIG = 100 * 1024 * 1024;
    let releaseSkipFetch: (v: unknown) => void = () => {};
    remoteInvoke
      .mockResolvedValueOnce({
        ok: true,
        result: { ossKey: 'oss/stale.png', mimeType: 'image/png', size: BIG },
      })
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            releaseSkipFetch = res;
          }),
      );
    recordStream
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/stale.png',
        mimeType: 'image/png',
        size: BIG,
      })
      .mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/fresh.png',
        mimeType: 'image/png',
        size: BIG,
      });
    openMediaStream
      .mockRejectedValueOnce(new Error('OSS GET 失败 (404)'))
      .mockImplementation(
        async () => new Response(new Uint8Array([1]).buffer, { status: 200, headers: {} }),
      );

    const p1 = handleRemoteMedia(URL_IMG, null);
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    const p2 = handleRemoteMedia(URL_IMG, null);
    await new Promise((r) => {
      setTimeout(r, 0);
    });
    releaseSkipFetch({
      ok: true,
      result: { ossKey: 'oss/fresh.png', mimeType: 'image/png', size: BIG },
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenNthCalledWith(2, 'dev-1', 'device-link:media:fetch', [
      { url: 'xdt-image://s/a.png', prepareOnly: false, skipCache: true },
    ]);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', remoteInvoke.mock.calls[1]?.[2], 'desktop'))
      .toBe(MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });

  it('视频流式首开失败 → 保持 502,不做 skipCache 重取(整段重传代价不值)', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/v.mp4', mimeType: 'video/mp4', size: 1000 },
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/v.mp4',
      mimeType: 'video/mp4',
      size: 1000,
    });
    openMediaStream.mockRejectedValue(new Error('OSS GET 失败 (404)'));

    const r = await handleRemoteMedia(URL_VID, 'bytes=0-1');
    expect(r.status).toBe(502);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(evictEntry).not.toHaveBeenCalled();
  });

  it('开流前先 retain,开流失败成对 release(开流窗口不可被并发自愈逐出)', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/v.mp4', mimeType: 'video/mp4', size: 1000 },
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/v.mp4',
      mimeType: 'video/mp4',
      size: 1000,
    });
    openMediaStream.mockRejectedValue(new Error('OSS GET 失败 (503)'));

    const r = await handleRemoteMedia(URL_VID, 'bytes=0-1');
    expect(r.status).toBe(502);
    expect(retainStream).toHaveBeenCalledTimes(1);
    expect(retainStream.mock.invocationCallOrder[0]).toBeLessThan(
      openMediaStream.mock.invocationCallOrder[0],
    );
    expect(releaseStream).toHaveBeenCalledTimes(1);
  });

  it('超大 xdt-file:// 流式首开失败 → 保持 502,不自愈(skipCache 对非图片无效,重传昂贵)', async () => {
    remoteInvoke.mockResolvedValue({
      ok: true,
      result: { ossKey: 'oss/big.pdf', mimeType: 'application/pdf', size: 100 * 1024 * 1024 },
    });
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/big.pdf',
      mimeType: 'application/pdf',
      size: 100 * 1024 * 1024,
    });
    openMediaStream.mockRejectedValue(new Error('OSS GET 失败 (503)'));

    const r = await handleRemoteMedia(
      buildRemoteMediaUrl(
        { kind: 'device', deviceId: 'dev-1' },
        'xdt-file://local/?path=%2Fbig.pdf',
      ),
      null,
    );
    expect(r.status).toBe(502);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    expect(evictEntry).not.toHaveBeenCalled();
  });

  it('同 key 并发首取 → media:fetch 只触发一次(inflight 去重)', async () => {
    let resolveFetch: (v: unknown) => void = () => {};
    remoteInvoke.mockReturnValue(
      new Promise((res) => {
        resolveFetch = res;
      }),
    );
    recordStream.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/v.mp4',
      mimeType: 'video/mp4',
      size: 1,
    });
    openMediaStream.mockResolvedValue(
      new Response(new Uint8Array([1]).buffer, { status: 206, headers: {} }),
    );

    const p1 = handleRemoteMedia(URL_VID, 'bytes=0-0');
    const p2 = handleRemoteMedia(URL_VID, 'bytes=0-0');
    resolveFetch({ ok: true, result: { ossKey: 'oss/v.mp4', mimeType: 'video/mp4', size: 1 } });
    await Promise.all([p1, p2]);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });
});

describe('fetchRemoteMediaImageBytes', () => {
  it('local 缓存命中 → 返回完整 buffer + mimeType', async () => {
    lookup.mockReturnValue({ kind: 'local', bytes: Buffer.from([1, 2, 3]), mimeType: 'image/png' });
    const { buffer, mimeType } = await fetchRemoteMediaImageBytes(URL_IMG);
    expect([...buffer]).toEqual([1, 2, 3]);
    expect(mimeType).toBe('image/png');
  });

  it('取件失败(非 2xx)→ 抛错', async () => {
    remoteInvoke.mockResolvedValue({
      ok: false,
      error: { code: 'MEDIA_FETCH_FAILED', message: 'boom' },
    });
    await expect(fetchRemoteMediaImageBytes(URL_IMG)).rejects.toThrow('HTTP 502');
  });

  it('stream 型条目超过字节上限 → 限流抛错,不整读进内存', async () => {
    const BIG = 100 * 1024 * 1024;
    lookup.mockReturnValue({
      kind: 'stream',
      ossKey: 'oss/big.png',
      mimeType: 'image/png',
      size: BIG,
    });
    openMediaStream.mockResolvedValue(
      new Response(new Uint8Array(32).buffer, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    await expect(fetchRemoteMediaImageBytes(URL_IMG)).rejects.toThrow('图片过大');
  });

  it('isolates preview cache from original cache and keeps save/fetchBytes on original', async () => {
    const previewUrl = toRemoteMediaPreviewUrl(URL_IMG);
    const thumbBytes = Buffer.from('webp-thumb');
    const origBytes = Buffer.from('full-png');
    const version = 'b'.repeat(64);
    const cacheMap = new Map<string, { kind: 'local'; bytes: Buffer; mimeType: string }>();
    lookup.mockImplementation((dev: string, url: string) => cacheMap.get(`${dev}\0${url}`));
    recordLocal.mockImplementation((dev: string, url: string, bytes: Buffer, mimeType: string) => {
      const entry = { kind: 'local' as const, bytes, mimeType };
      cacheMap.set(`${dev}\0${url}`, entry);
      return entry;
    });

    remoteInvoke.mockImplementation(async (_dev: string, _ch: string, [req]: [{ prepareOnly?: boolean; thumbnail?: boolean }]) => {
      if (req.prepareOnly) {
        return {
          ok: true,
          result: { ossKey: '', size: 2_000_000, mimeType: 'image/png', version, transferRequired: true },
        };
      }
      if (req.thumbnail) {
        return {
          ok: true,
          result: { ossKey: '', size: thumbBytes.length, mimeType: 'image/webp', inlineBase64: thumbBytes.toString('base64') },
        };
      }
      return {
        ok: true,
        result: { ossKey: 'oss/full', size: origBytes.length, mimeType: 'image/png', version },
      };
    });
    downloadToBuffer.mockResolvedValue({ bytes: origBytes });

    const previewRes = await handleRemoteMedia(previewUrl, null);
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get('Content-Type')).toBe('image/webp');
    expect(Buffer.from(await previewRes.arrayBuffer())).toEqual(thumbBytes);
    expect(persistentPut).not.toHaveBeenCalled();
    expect(cacheMap.has('dev-1\0xdt-image://s/a.png')).toBe(false);

    const fetched = await fetchRemoteMediaImageBytes(previewUrl);
    expect(fetched.mimeType).toBe('image/png');
    expect(fetched.buffer).toEqual(origBytes);
    expect(cacheMap.has('dev-1\0xdt-image://s/a.png')).toBe(true);
    expect(persistentPut).toHaveBeenCalledWith(origBytes, 'image/png');

    const saveRes = await openRemoteMediaForSave(previewUrl, new AbortController().signal);
    expect(saveRes.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await saveRes.arrayBuffer())).toEqual(origBytes);

    const previewAfterOriginal = await handleRemoteMedia(previewUrl, null);
    expect(previewAfterOriginal.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await previewAfterOriginal.arrayBuffer())).toEqual(origBytes);
  });

  it('reuses active peer-stream across range requests for immutable video blobs and evicts when unavailable', async () => {
    const hash = 'f'.repeat(64);
    const blobVideo = `cindy-media://blobs/${hash}.mp4`;
    const remoteBlobVideo = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, blobVideo);
    const version = 'e'.repeat(64);
    let streamAvailable = true;
    const serve = vi.fn(async (range: string | null) => {
      if (!streamAvailable) throw new Error('FILE_PEER_UNAVAILABLE');
      return new Response(new Uint8Array([1, 2]), {
        status: range ? 206 : 200,
        headers: { 'Content-Type': 'video/mp4' },
      });
    });
    const peerStreamEntry = {
      kind: 'peer-stream' as const,
      ossKey: '',
      size: 4 * 1024 * 1024,
      mimeType: 'video/mp4',
      version,
      isAvailable: () => streamAvailable,
      serve,
    };
    const fileAccess = await import('../fileAccess');
    const readSpy = vi.spyOn(fileAccess, 'readRemoteDeviceFile');
    readSpy.mockResolvedValueOnce(peerStreamEntry);

    try {
      const r1 = await handleRemoteMedia(remoteBlobVideo, 'bytes=0-1');
      expect(r1.status).toBe(206);
      const r2 = await handleRemoteMedia(remoteBlobVideo, 'bytes=2-3');
      expect(r2.status).toBe(206);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(serve).toHaveBeenCalledTimes(2);
      expect(persistentGet).not.toHaveBeenCalled();

      streamAvailable = false;
      readSpy.mockResolvedValueOnce({
        ossKey: 'oss/fallback.mp4',
        size: 4 * 1024 * 1024,
        mimeType: 'video/mp4',
      });
      recordStream.mockReturnValueOnce({
        kind: 'stream',
        ossKey: 'oss/fallback.mp4',
        mimeType: 'video/mp4',
        size: 4 * 1024 * 1024,
      });
      openMediaStream.mockResolvedValueOnce(
        new Response(new Uint8Array([3, 4]), { status: 206, headers: { 'content-type': 'video/mp4' } }),
      );
      const r3 = await handleRemoteMedia(remoteBlobVideo, 'bytes=4-5');
      expect(r3.status).toBe(206);
      expect(readSpy).toHaveBeenCalledTimes(2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('splices an active video stream seamlessly onto OSS when a post-probe peer range falls back due to slow speed', async () => {
    const hash = '9'.repeat(64);
    const blobVideo = `cindy-media://blobs/${hash}.mp4`;
    const remoteBlobVideo = buildRemoteMediaUrl({ kind: 'device', deviceId: 'dev-1' }, blobVideo);
    const probeSize = 256 * 1024;
    const totalSize = probeSize + 32;
    const version = '8'.repeat(64);
    const probeBytes = Buffer.alloc(probeSize, 0x5a);
    const tailBytes = Buffer.alloc(32, 0xa5);
    const dispose = vi.fn(async () => {});
    const cacheMap = new Map<string, { kind: 'stream'; ossKey: string; mimeType: string; size: number }>();

    lookup.mockImplementation((dev: string, url: string) => cacheMap.get(`${dev}\0${url}`));
    recordStream.mockImplementation((dev: string, url: string, ossKey: string, mimeType: string, size: number) => {
      const entry = { kind: 'stream' as const, ossKey, mimeType, size };
      cacheMap.set(`${dev}\0${url}`, entry);
      return entry;
    });
    const nodeFs = await import('node:fs');
    const readFileSpy = vi.spyOn(nodeFs.promises, 'readFile').mockImplementation(async (p: unknown) => {
      if (p === '/tmp/probe-block') return probeBytes;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    tryPeerFileRange
      .mockResolvedValueOnce({ path: '/tmp/probe-block', size: probeSize, mimeType: 'video/mp4', version, dispose })
      .mockResolvedValueOnce(null);
    remoteInvoke.mockImplementation(async (_dev: string, _ch: string, [req]: [{ prepareOnly?: boolean }]) => {
      if (req.prepareOnly) {
        return {
          ok: true,
          result: { ossKey: '', size: totalSize, mimeType: 'video/mp4', version, transferRequired: true },
        };
      }
      return {
        ok: true,
        result: { ossKey: 'oss/slow-fallback.mp4', size: totalSize, mimeType: 'video/mp4', version },
      };
    });
    openMediaStream.mockImplementation(async (_ossKey: string, range?: string) => {
      if (range === `bytes=${probeSize}-${totalSize - 1}`) {
        return new Response(new Uint8Array(tailBytes), {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes ${probeSize}-${totalSize - 1}/${totalSize}`,
            'Content-Length': String(tailBytes.byteLength),
          },
        });
      }
      return new Response(new Uint8Array(tailBytes.subarray(0, 8)), {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes ${probeSize}-${probeSize + 7}/${totalSize}`,
          'Content-Length': '8',
        },
      });
    });

    try {
      const firstRes = await handleRemoteMedia(remoteBlobVideo, 'bytes=0-');
      expect(firstRes.status).toBe(206);
      const full = Buffer.from(await firstRes.arrayBuffer());
      expect(full.equals(Buffer.concat([probeBytes, tailBytes]))).toBe(true);
      expect(tryPeerFileRange).toHaveBeenCalledTimes(2);
      expect(recordStream).toHaveBeenCalledWith('dev-1', blobVideo, 'oss/slow-fallback.mp4', 'video/mp4', totalSize);
      expect(releaseStream).toHaveBeenCalledTimes(1);

      const seekRes = await handleRemoteMedia(remoteBlobVideo, `bytes=${probeSize}-${probeSize + 7}`);
      expect(seekRes.status).toBe(206);
      expect(Buffer.from(await seekRes.arrayBuffer())).toEqual(tailBytes.subarray(0, 8));
      expect(tryPeerFileRange).toHaveBeenCalledTimes(2);
      expect(remoteInvoke).toHaveBeenCalledTimes(2);
      expect(remoteInvoke).toHaveBeenNthCalledWith(2, 'dev-1', 'device-link:media:fetch', [
        { url: blobVideo, prepareOnly: false },
      ]);
      expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', remoteInvoke.mock.calls[1]?.[2], 'desktop'))
        .toBe(MOBILE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS);
    } finally {
      readFileSpy.mockRestore();
    }
  });
});
