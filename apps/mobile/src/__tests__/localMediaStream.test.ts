import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeMediaStream } from '@cindy/agent-net/portable';

interface TestByteReader {
  size: number;
  read(start: number, end: number, write: (bytes: Uint8Array, offset: number) => Promise<void>): Promise<unknown>;
  close(): Promise<void>;
}

const h = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  maxChunk: Infinity,
  available: true,
  engineDestroy: vi.fn(async () => undefined),
  create: vi.fn(),
  openStream: vi.fn(),
  reader: null as TestByteReader | null,
  streamCloseHooks: [] as Array<() => Promise<void>>,
}));

vi.mock('expo-file-system', () => ({
  File: class {
    constructor(readonly uri: string) {}
    get exists() { return h.files.has(this.uri); }
    get size() { return h.files.get(this.uri)?.length ?? 0; }
    open() {
      const data = h.files.get(this.uri);
      if (!data) throw new Error('ENOENT');
      let pos = 0;
      let open = true;
      return {
        get offset() { return pos; },
        set offset(next: number) { pos = next; },
        async readBytes(length: number) {
          if (!open) throw new Error('CLOSED');
          const take = Math.min(length, h.maxChunk, Math.max(0, data.length - pos));
          const slice = data.slice(pos, pos + take);
          pos += slice.length;
          return slice;
        },
        close() { open = false; },
      };
    }
  },
}));

vi.mock('expo-crypto', () => ({
  getRandomBytesAsync: async (n: number) => new Uint8Array(n).fill(7),
  randomUUID: () => '00000000-0000-4000-8000-000000000001',
}));

vi.mock('@/device-link/agentNetNative', () => ({
  MobileAgentNetEngine: {
    available: () => h.available,
    create: (...args: unknown[]) => h.create(...args),
  },
}));

vi.mock('@cindy/agent-net/portable', () => ({
  toBase64Url: () => 'ephemeral-seed',
  openNativeByteStream: (...args: unknown[]) => h.openStream(...args),
}));

import { inferAudioMimeType, openLocalMediaPlaybackStream } from '@/device-link/localMediaStream';
import { resolveMediaPlayerBaseUrl } from '@/session/mediaPlayerWebViewHtml';

describe('localMediaStream', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.files.clear();
    h.maxChunk = Infinity;
    h.available = true;
    h.reader = null;
    h.streamCloseHooks = [];
    h.create.mockImplementation(async () => ({ destroy: h.engineDestroy }));
    h.openStream.mockImplementation(
      async (
        _engine: unknown,
        _contentType: string,
        openReader: () => Promise<TestByteReader>,
        opts?: { signal?: AbortSignal },
      ): Promise<NativeMediaStream> => {
        const reader = await openReader();
        h.reader = reader;
        let open = true;
        const close = async () => {
          if (!open) return;
          open = false;
          await reader.close();
          await h.engineDestroy();
        };
        opts?.signal?.addEventListener('abort', () => { void close(); }, { once: true });
        h.streamCloseHooks.push(close);
        return {
          url: `http://127.0.0.1:42100/${'a'.repeat(43)}`,
          size: reader.size,
          isOpen: () => open,
          retain: () => () => undefined,
          close,
        };
      },
    );
  });

  afterEach(async () => {
    for (const close of h.streamCloseHooks.splice(0)) await close();
  });

  it('infers concrete audio MIME types when desktop metadata falls back to octet-stream', () => {
    expect(inferAudioMimeType('audio/mpeg; charset=binary')).toBe('audio/mpeg');
    expect(inferAudioMimeType('application/octet-stream', 'xdt-file://open?path=C%3A%5Caudio%5Cclip.flac')).toBe('audio/flac');
    expect(inferAudioMimeType('application/octet-stream', 'xdt-file://open?path=%2Ftmp%2Fvoice.opus')).toBe('audio/opus');
    expect(inferAudioMimeType(undefined, 'xdt-file://open?path=%2Ftmp%2Fsample.aac')).toBe('audio/aac');
    expect(inferAudioMimeType('application/octet-stream', 'xdt-file://open?path=%2Ftmp%2Fblob')).toBe('application/octet-stream');
  });

  it('returns null when the native agent-net module is unavailable', async () => {
    h.available = false;
    const protect = vi.fn();
    await expect(openLocalMediaPlaybackStream({
      uri: 'file:///cache/sample.mp3',
      mimeType: 'audio/mpeg',
      protectLocalFile: protect,
    })).resolves.toBeNull();
    expect(protect).not.toHaveBeenCalled();
  });

  it('serves exact local byte ranges across chunked reads over a loopback URL and releases protection on close', async () => {
    const uri = 'file:///cache/file-peer/track.mp3';
    const payload = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
    h.files.set(uri, payload);
    h.maxChunk = 3;
    const releaseProtection = vi.fn();
    const stream = await openLocalMediaPlaybackStream({
      uri,
      mimeType: 'audio/mpeg',
      size: payload.length,
      protectLocalFile: () => releaseProtection,
    });
    expect(stream).not.toBeNull();
    expect(resolveMediaPlayerBaseUrl(stream!.url)).toBe('http://127.0.0.1:42100/');
    expect(stream!.size).toBe(16);
    expect(releaseProtection).not.toHaveBeenCalled();

    const received: Uint8Array[] = [];
    await h.reader!.read(4, 11, async (bytes) => { received.push(bytes); });
    expect(received).toHaveLength(1);
    expect(Array.from(received[0]!)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);

    await stream!.close();
    expect(releaseProtection).toHaveBeenCalledTimes(1);
    expect(h.engineDestroy).toHaveBeenCalledTimes(1);
  });

  it('rejects non-file URIs, traversal paths, missing files, and size mismatches without leaking protection', async () => {
    const releaseA = vi.fn();
    await expect(openLocalMediaPlaybackStream({
      uri: 'https://example.invalid/a.mp3',
      mimeType: 'audio/mpeg',
      protectLocalFile: () => releaseA,
    })).rejects.toThrow('INVALID_LOCAL_MEDIA_URI');
    expect(releaseA).not.toHaveBeenCalled();

    await expect(openLocalMediaPlaybackStream({
      uri: 'file:///cache/../../etc/passwd',
      mimeType: 'audio/mpeg',
    })).rejects.toThrow('INVALID_LOCAL_MEDIA_URI');

    const releaseMissing = vi.fn();
    await expect(openLocalMediaPlaybackStream({
      uri: 'file:///cache/missing.mp3',
      mimeType: 'audio/mpeg',
      protectLocalFile: () => releaseMissing,
    })).rejects.toThrow('MEDIA_SOURCE_MISSING');
    expect(releaseMissing).toHaveBeenCalledTimes(1);

    const uri = 'file:///cache/size-mismatch.mp3';
    h.files.set(uri, new Uint8Array([1, 2, 3, 4]));
    const releaseMismatch = vi.fn();
    await expect(openLocalMediaPlaybackStream({
      uri,
      mimeType: 'audio/mpeg',
      size: 10,
      protectLocalFile: () => releaseMismatch,
    })).rejects.toThrow('FILE_PEER_SIZE');
    expect(releaseMismatch).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent local streams and frees capacity on close', async () => {
    const uri = 'file:///cache/bounded.wav';
    h.files.set(uri, new Uint8Array([1, 2, 3, 4]));
    const opened: NativeMediaStream[] = [];
    for (let i = 0; i < 4; i++) {
      const stream = await openLocalMediaPlaybackStream({ uri, mimeType: 'audio/wav' });
      expect(stream).not.toBeNull();
      opened.push(stream!);
    }
    await expect(openLocalMediaPlaybackStream({ uri, mimeType: 'audio/wav' })).rejects.toThrow('MEDIA_SESSION_LIMIT');
    await opened[0]!.close();
    const fifth = await openLocalMediaPlaybackStream({ uri, mimeType: 'audio/wav' });
    expect(fifth).not.toBeNull();
    for (const stream of [...opened.slice(1), fifth!]) await stream.close();
  });

  it('destroys the engine and releases file protection when stream startup fails or is aborted', async () => {
    const uri = 'file:///cache/abort.mp3';
    h.files.set(uri, new Uint8Array([9, 8, 7]));
    const release = vi.fn();
    h.openStream.mockRejectedValueOnce(new Error('BIND_FAILED'));
    await expect(openLocalMediaPlaybackStream({
      uri,
      mimeType: 'audio/mpeg',
      protectLocalFile: () => release,
    })).rejects.toThrow('BIND_FAILED');
    expect(release).toHaveBeenCalledTimes(1);
    expect(h.engineDestroy).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    controller.abort();
    const releaseAborted = vi.fn();
    await expect(openLocalMediaPlaybackStream({
      uri,
      mimeType: 'audio/mpeg',
      signal: controller.signal,
      protectLocalFile: () => releaseAborted,
    })).rejects.toThrow('FILE_PEER_CANCELLED');
    expect(releaseAborted).not.toHaveBeenCalled();
  });
});
