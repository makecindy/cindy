import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FILE_PEER_CHUNK_BYTES } from '@cindy/device-link';
import { getSharp } from '../../utils/lazySharp';

const mock = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  settings: { remoteControlEnabled: true, revokedControllers: [] as string[] },
  ownerToken: {} as object,
  currentOwner: {} as object,
  resolve: vi.fn(),
  iceConfig: vi.fn(async () => []),
  commandReply: vi.fn((_action: string): string | undefined => 'v=0'),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (key: string, fn: (...args: any[]) => any) => mock.handlers.set(key, fn) },
  app: {
    on: vi.fn(),
    getPath: () => os.tmpdir(),
  },
}));
vi.mock('../../appSessionState', () => ({
  getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'preview-owner' }),
  activeOwnerScopeKey: () => 'preview-owner:0',
}));
vi.mock('../mediaTransfer.desktop', () => ({ removeRemote: vi.fn() }));
vi.mock('../mediaFetch.desktop', () => ({ resolveAuthorizedMedia: mock.resolve }));
vi.mock('../settings-store.desktop', () => ({ readDeviceLinkSettings: () => mock.settings }));
vi.mock('../broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => mock.currentOwner,
  isDataOwnerBroadcastScopeCurrent: (captured: object) => captured === mock.currentOwner,
}));
vi.mock('../../remote-desktop/iceConfig', () => ({ loadDesktopIceServers: mock.iceConfig }));
vi.mock('../../remote-desktop/captureWindow', () => ({
  DesktopCaptureWindow: class {
    private liveContents: any = null;
    get contents() {
      return this.liveContents;
    }
    async start() {
      this.liveContents = {
        isDestroyed: () => false,
        send: (_channel: string, id: string, c: { action: string }) => {
          if (c.action === 'close') return;
          mock.handlers.get('file-peer:host:reply')!({}, id, true, mock.commandReply(c.action));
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
  __filePeerTesting,
  registerFilePeerIpc,
  requestFilePeer,
  stopFilePeers,
} from '../filePeer';
import {
  createImagePreviewCache,
  THUMB_RENDER_TIMEOUT_MS,
} from '../chatThumbnail';
import {
  __videoCompatTesting,
  setDesktopWebmTranscoder,
} from '../videoCompatCacheCore';

async function createPatternedPng(width: number, height: number): Promise<Buffer> {
  const sharp = getSharp();
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      raw[idx] = (x * 7 + y * 3 + ((x ^ y) & 0x3f)) & 0xff;
      raw[idx + 1] = (x * 5 + y * 11 + (((x * y) >> 3) & 0x3f)) & 0xff;
      raw[idx + 2] = (x * 13 + y * 2 + ((x + y) & 0x7f)) & 0xff;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer();
}

describe('filePeer WebP preview transcoding and cache isolation', () => {
  let dir: string;
  let largePngPath: string;
  let largePngBytes: Buffer;
  let tinyPngPath: string;
  let tinyPngBytes: Buffer;
  let gifPath: string;
  let gifBytes: Buffer;
  let textPath: string;

  beforeAll(async () => {
    largePngBytes = await createPatternedPng(1600, 1200);
    tinyPngBytes = await getSharp()({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 100, b: 200 } },
    })
      .png()
      .toBuffer();
    gifBytes = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(FILE_PEER_CHUNK_BYTES + 256, 1)]);
  });

  beforeEach(async () => {
    mock.currentOwner = {};
    mock.settings = { remoteControlEnabled: true, revokedControllers: [] };
    mock.handlers.clear();
    __filePeerTesting.setPreviewRenderer(null);
    __filePeerTesting.previewCache.clear();
    registerFilePeerIpc();

    dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-file-peer-preview-'));
    largePngPath = path.join(dir, 'screenshot.png');
    await writeFile(largePngPath, largePngBytes);

    tinyPngPath = path.join(dir, 'tiny.png');
    await writeFile(tinyPngPath, tinyPngBytes);

    gifPath = path.join(dir, 'anim.gif');
    await writeFile(gifPath, gifBytes);

    textPath = path.join(dir, 'notes.txt');
    await writeFile(textPath, Buffer.alloc(FILE_PEER_CHUNK_BYTES + 256, 65));

    mock.resolve.mockReset().mockResolvedValue({
      absPath: largePngPath,
      mimeType: 'image/png',
      maxBytes: 10 * 1024 * 1024,
    });
  });

  afterEach(async () => {
    __filePeerTesting.setPreviewRenderer(null);
    stopFilePeers();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  const readChunk = (connection: string, ticket: string, offset: number, size = FILE_PEER_CHUNK_BYTES) =>
    mock.handlers.get('file-peer:host:read')!({}, connection, ticket, offset, size) as Promise<string>;

  async function drainAllChunks(
    connection: string,
    ticket: string,
    chunkSize = FILE_PEER_CHUNK_BYTES,
    viaStream = false,
  ): Promise<Buffer> {
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const b64 = viaStream
        ? ((await requestFilePeer('mobile-1', {
            action: 'stream-read',
            connection,
            ticket,
            offset,
            maxBytes: chunkSize,
          })) as string)
        : await readChunk(connection, ticket, offset, chunkSize);
      if (b64 === '') break;
      const buf = Buffer.from(b64, 'base64');
      parts.push(buf);
      offset += buf.byteLength;
    }
    return Buffer.concat(parts);
  }

  it.each([false, true])(
    'transcodes large PNG to compact WebP via real sharp and streams consistent chunks (streamTransport=%s)',
    async (viaStream) => {
      expect(largePngBytes.byteLength).toBeGreaterThan(__filePeerTesting.FILE_PEER_PREVIEW_MIN_SOURCE_BYTES);
      const { connection } = (await requestFilePeer(
        'mobile-1',
        viaStream ? { action: 'stream-open' } : { action: 'offer', sdp: 'v=0' },
      )) as { connection: string };

      const opened = (await requestFilePeer('mobile-1', {
        action: 'open',
        connection,
        url: 'xdt-image://sess/screenshot.png',
        preview: { maxWidth: 1024, format: 'webp' },
      })) as { ticket: string; size: number; mimeType: string; version?: string; preview?: boolean };

      expect(opened.mimeType).toBe('image/webp');
      expect(opened.preview).toBe(true);
      expect(opened.version).toBeUndefined();
      expect(opened.size).toBeGreaterThan(0);
      expect(opened.size).toBeLessThan(largePngBytes.byteLength);

      const received = await drainAllChunks(connection, opened.ticket, FILE_PEER_CHUNK_BYTES, viaStream);
      expect(received.byteLength).toBe(opened.size);
      expect(received.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(received.subarray(8, 12).toString('ascii')).toBe('WEBP');

      const meta = await getSharp()(received).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(1024);
      expect(meta.height).toBe(768);
      expect(__filePeerTesting.openSourceCount()).toBe(0);
    },
  );

  it('returns the exact lossless original PNG when preview is omitted', async () => {
    const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as {
      connection: string;
    };
    const opened = (await requestFilePeer('mobile-1', {
      action: 'open',
      connection,
      url: 'xdt-image://sess/screenshot.png',
    })) as { ticket: string; size: number; mimeType: string; version?: string; preview?: boolean };

    expect(opened.mimeType).toBe('image/png');
    expect(opened.preview).toBeUndefined();
    expect(opened.version).toMatch(/^[a-f0-9]{64}$/);
    expect(opened.size).toBe(largePngBytes.byteLength);

    const received = await drainAllChunks(connection, opened.ticket);
    expect(received.equals(largePngBytes)).toBe(true);
  });

  it('skips transcoding and falls back cleanly for small images, GIFs, and non-images', async () => {
    const renderer = vi.fn(async () => Buffer.from('should-not-run'));
    __filePeerTesting.setPreviewRenderer(renderer);
    const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as {
      connection: string;
    };

    const cases: Array<[string, string, number]> = [
      [tinyPngPath, 'image/png', tinyPngBytes.byteLength],
      [gifPath, 'image/gif', gifBytes.byteLength],
      [textPath, 'text/plain', FILE_PEER_CHUNK_BYTES + 256],
    ];
    for (const [absPath, mimeType, expectedSize] of cases) {
      mock.resolve.mockResolvedValueOnce({ absPath, mimeType, maxBytes: 10 * 1024 * 1024 });
      const opened = (await requestFilePeer('mobile-1', {
        action: 'open',
        connection,
        url: 'xdt-file://local/?path=' + encodeURIComponent(absPath),
        preview: { maxWidth: 1024, format: 'webp' },
      })) as { ticket: string; size: number; mimeType: string; preview?: boolean; version?: string };
      expect(opened.mimeType).toBe(mimeType);
      expect(opened.size).toBe(expectedSize);
      expect(opened.preview).toBeUndefined();
      expect(opened.version).toMatch(/^[a-f0-9]{64}$/);
      await drainAllChunks(connection, opened.ticket);
    }
    expect(renderer).not.toHaveBeenCalled();
  });

  it.each(['null', 'throw', 'larger-than-source', 'timeout'] as const)(
    'falls back silently to the original file when preview render results in %s',
    async (mode) => {
      if (mode === 'timeout') vi.useFakeTimers();
      let markRenderStarted!: () => void;
      const renderStarted = new Promise<void>((resolve) => {
        markRenderStarted = resolve;
      });
      __filePeerTesting.setPreviewRenderer(async () => {
        markRenderStarted();
        if (mode === 'null') return null;
        if (mode === 'throw') throw new Error('sharp decode failed');
        if (mode === 'larger-than-source') return Buffer.alloc(largePngBytes.byteLength + 100, 1);
        return new Promise<Buffer | null>(() => {
        });
      });
      const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as {
        connection: string;
      };
      const pending = requestFilePeer('mobile-1', {
        action: 'open',
        connection,
        url: 'xdt-image://sess/screenshot.png',
        preview: { maxWidth: 1024, format: 'webp' },
      }) as Promise<{ ticket: string; size: number; mimeType: string; preview?: boolean; version?: string }>;
      if (mode === 'timeout') {
        await renderStarted;
        await vi.advanceTimersByTimeAsync(THUMB_RENDER_TIMEOUT_MS + 1);
      }
      const opened = await pending;
      expect(opened.mimeType).toBe('image/png');
      expect(opened.size).toBe(largePngBytes.byteLength);
      expect(opened.preview).toBeUndefined();
      expect(opened.version).toMatch(/^[a-f0-9]{64}$/);
      expect(__filePeerTesting.previewCache.size()).toBe(0);
    },
  );

  it('reuses cached previews across opens, invalidates on file change or owner switch, and cleans up on close', async () => {
    const renderer = vi.fn(async (_input: Buffer, opts?: { maxEdge?: number }) =>
      Buffer.from(`webp-${opts?.maxEdge ?? 1024}`),
    );
    __filePeerTesting.setPreviewRenderer(renderer);
    const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as {
      connection: string;
    };

    const first = (await requestFilePeer('mobile-1', {
      action: 'open',
      connection,
      url: 'xdt-image://sess/screenshot.png',
      preview: { maxWidth: 1024, format: 'webp' },
    })) as { ticket: string; size: number; preview?: boolean };
    expect(first.preview).toBe(true);
    expect(renderer).toHaveBeenCalledTimes(1);
    expect(Buffer.isBuffer(renderer.mock.calls[0]?.[0]) && renderer.mock.calls[0][0].equals(largePngBytes)).toBe(true);
    await drainAllChunks(connection, first.ticket);

    const second = (await requestFilePeer('mobile-1', {
      action: 'open',
      connection,
      url: 'xdt-image://sess/screenshot.png',
      preview: { maxWidth: 1024, format: 'webp' },
    })) as { ticket: string; size: number; preview?: boolean };
    expect(second.preview).toBe(true);
    expect(renderer).toHaveBeenCalledTimes(1);
    await requestFilePeer('mobile-1', { action: 'close', connection });
    expect(__filePeerTesting.openSourceCount()).toBe(0);

    const conn2 = (
      (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as { connection: string }
    ).connection;
    const resized = (await requestFilePeer('mobile-1', {
      action: 'open',
      connection: conn2,
      url: 'xdt-image://sess/screenshot.png',
      preview: { maxWidth: 512, format: 'webp' },
    })) as { ticket: string; size: number };
    expect(renderer).toHaveBeenCalledTimes(2);
    expect((await drainAllChunks(conn2, resized.ticket)).toString('utf8')).toBe('webp-512');

    await writeFile(largePngPath, Buffer.concat([largePngBytes, Buffer.from([1, 2, 3, 4])]));
    const updated = (await requestFilePeer('mobile-1', {
      action: 'open',
      connection: conn2,
      url: 'xdt-image://sess/screenshot.png',
      preview: { maxWidth: 1024, format: 'webp' },
    })) as { ticket: string };
    expect(renderer).toHaveBeenCalledTimes(3);
    await drainAllChunks(conn2, updated.ticket);

    mock.currentOwner = {};
    const conn3 = (
      (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as { connection: string }
    ).connection;
    const afterSwitch = (await requestFilePeer('mobile-1', {
      action: 'open',
      connection: conn3,
      url: 'xdt-image://sess/screenshot.png',
      preview: { maxWidth: 1024, format: 'webp' },
    })) as { ticket: string };
    expect(renderer).toHaveBeenCalledTimes(4);
    await drainAllChunks(conn3, afterSwitch.ticket);

    stopFilePeers();
    expect(__filePeerTesting.previewCache.size()).toBe(0);
  });

  it('invalidates a cached large preview when only its input bytes change', async () => {
    const frozenStat = await fs.stat(largePngPath);
    const openFile = fs.open;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await openFile(...args);
      vi.spyOn(file, 'stat').mockResolvedValue(frozenStat);
      return file;
    });
    const renderer = vi.fn(async (input: Buffer) => Buffer.from([input[input.length - 1]]));
    __filePeerTesting.setPreviewRenderer(renderer);
    try {
      const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as { connection: string };
      const openPreview = () => requestFilePeer('mobile-1', {
        action: 'open', connection, url: 'xdt-image://sess/screenshot.png', preview: { maxWidth: 1024 },
      }) as Promise<{ ticket: string; preview?: boolean }>;
      const first = await openPreview();
      expect(first.preview).toBe(true);
      const firstBytes = await drainAllChunks(connection, first.ticket);

      const updated = Buffer.from(largePngBytes);
      updated[updated.length - 1] ^= 1;
      await writeFile(largePngPath, updated);
      const second = await openPreview();
      expect(second.preview).toBe(true);
      expect(await drainAllChunks(connection, second.ticket)).toEqual(Buffer.from([firstBytes[0] ^ 1]));
      expect(renderer).toHaveBeenCalledTimes(2);
    } finally {
      openSpy.mockRestore();
    }
  });

  it.each(['rendered', 'failed'])('falls back to a fresh original after a %s preview of a changed file', async (outcome) => {
    __filePeerTesting.setPreviewRenderer(async () => {
      await writeFile(largePngPath, tinyPngBytes);
      if (outcome === 'failed') throw new Error('sharp decode failed');
      return Buffer.from('webp');
    });
    const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as { connection: string };
    const opened = (await requestFilePeer('mobile-1', {
      action: 'open', connection, url: 'xdt-image://sess/screenshot.png', preview: { maxWidth: 1024 },
    })) as { ticket: string; size: number; preview?: boolean; version?: string };
    expect(opened.preview).toBeUndefined();
    expect(opened.size).toBe(tinyPngBytes.length);
    expect(opened.version).toMatch(/^[a-f0-9]{64}$/);
    expect(await drainAllChunks(connection, opened.ticket)).toEqual(tinyPngBytes);
    expect(__filePeerTesting.previewCache.size()).toBe(0);
  });

  it.each(['validation', 'close'] as const)('does not publish a preview invalidated during %s', async (stage) => {
    const { connection } = (await requestFilePeer('mobile-1', { action: 'offer', sdp: 'v=0' })) as {
      connection: string;
    };
    const renderer = vi.fn(async () => Buffer.from('webp'));
    __filePeerTesting.setPreviewRenderer(renderer);
    const openFile = fs.open;
    const openSpy = vi.spyOn(fs, 'open').mockImplementationOnce(async (...args) => {
      const file = await openFile(...args);
      if (stage === 'validation') {
        const stat = file.stat.bind(file);
        vi.spyOn(file, 'stat').mockImplementation(async (...statArgs) => {
          if (renderer.mock.calls.length) mock.currentOwner = {};
          return stat(...statArgs);
        });
      } else {
        const close = file.close.bind(file);
        vi.spyOn(file, 'close').mockImplementationOnce(async () => {
          await requestFilePeer('mobile-1', { action: 'close', connection });
          await close();
        });
      }
      return file;
    });
    try {
      await expect(requestFilePeer('mobile-1', {
        action: 'open',
        connection,
        url: 'xdt-image://sess/screenshot.png',
        preview: { maxWidth: 1024, format: 'webp' },
      })).rejects.toThrow('FILE_PEER_CLOSED');
      expect(renderer).toHaveBeenCalledTimes(1);
      expect(__filePeerTesting.openSourceCount()).toBe(0);
      expect(__filePeerTesting.previewCache.size()).toBe(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('bounds preview cache by maxEntries, maxBytes, and TTL expiry', async () => {
    vi.useFakeTimers();
    let now = 1_000;
    const cache = createImagePreviewCache({
      maxEntries: 2,
      maxBytes: 10,
      ttlMs: 5_000,
      now: () => now,
    });

    expect(cache.set('a', Buffer.alloc(6, 1))).toBe(true);
    expect(cache.set('b', Buffer.alloc(4, 2))).toBe(true);
    expect(cache.size()).toBe(2);
    expect(cache.bytes()).toBe(10);

    expect(cache.get('a')).toBeDefined();
    expect(cache.set('c', Buffer.alloc(4, 3))).toBe(true);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBeDefined();
    expect(cache.get('c')).toBeDefined();
    expect(cache.bytes()).toBe(10);

    expect(cache.set('huge', Buffer.alloc(11, 9))).toBe(false);
    expect(cache.size()).toBe(2);

    now += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(cache.size()).toBe(0);
    expect(cache.bytes()).toBe(0);
    cache.clear();
  });

  it('expires preview cache entries on TTL when the wall clock moves backward', async () => {
    vi.useFakeTimers();
    try {
      const cache = createImagePreviewCache({ ttlMs: 5_000 });
      expect(cache.set('a', Buffer.alloc(4, 1))).toBe(true);
      vi.setSystemTime(Date.now() - 30 * 86_400_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(cache.size()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves videoCompat mp4 chunks and ranges over filePeer even when transcoded MP4 is larger than original WebM maxBytes', async () => {
    const webmPath = path.join(dir, 'drizzle-cross.webm');
    const rawWebm = Buffer.from('tiny-webm-source');
    const mp4Payload = Buffer.alloc(FILE_PEER_CHUNK_BYTES + 512, 0x42);
    await writeFile(webmPath, rawWebm);

    __videoCompatTesting.reset();
    __videoCompatTesting.setFfmpegBinary(null);
    setDesktopWebmTranscoder(async (_input, output) => {
      await writeFile(output, mp4Payload);
    });
    mock.resolve.mockResolvedValue({
      absPath: webmPath,
      mimeType: 'video/webm',
      uploadExtHint: '.webm',
      maxBytes: rawWebm.byteLength,
    });

    try {
      const { connection } = (await requestFilePeer('mobile-1', {
        action: 'offer',
        sdp: 'v=0',
      })) as { connection: string };

      const opened = (await requestFilePeer('mobile-1', {
        action: 'open',
        connection,
        url: `xdt-file://local/?path=${encodeURIComponent(webmPath)}`,
        videoCompat: 'mp4',
      })) as { ticket: string; size: number; mimeType: string; version: string };
      expect(opened.mimeType).toBe('video/mp4');
      expect(opened.size).toBe(mp4Payload.byteLength);
      expect(opened.version).toMatch(/^[a-f0-9]{64}$/);

      const fullReceived = await drainAllChunks(connection, opened.ticket);
      expect(fullReceived.equals(mp4Payload)).toBe(true);
      expect(__filePeerTesting.openSourceCount()).toBe(0);

      const ranged = (await requestFilePeer('mobile-1', {
        action: 'open',
        connection,
        url: `xdt-file://local/?path=${encodeURIComponent(webmPath)}`,
        videoCompat: 'mp4',
        range: { start: 100, end: 199, version: opened.version },
      })) as { ticket: string; size: number; mimeType: string; version: string };
      expect(ranged.size).toBe(100);
      expect(ranged.version).toBe(opened.version);
      const rangeReceived = await drainAllChunks(connection, ranged.ticket);
      expect(rangeReceived.equals(mp4Payload.subarray(100, 200))).toBe(true);
      expect(__filePeerTesting.openSourceCount()).toBe(0);
    } finally {
      __videoCompatTesting.reset();
      setDesktopWebmTranscoder(null);
    }
  });
});
