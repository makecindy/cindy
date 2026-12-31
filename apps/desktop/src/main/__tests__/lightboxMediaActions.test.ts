import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { openNoFollowLocalSaveSource, registerLightboxMediaIpc } from '../lightboxMediaIpc';
import { markAppContentWindow } from '../windowFocusClassifier';
import * as path from 'node:path';
import { buildRemoteMediaUrl } from '../../shared/remoteMediaUrl';

import {
  classifyLightboxMediaUrl,
  collectStreamWithLimit,
  decodeDataImageOrThrow,
  sniffImageMime,
  createLightboxMediaHandlers,
  extForMimeType,
  mimeTypeForExt,
  suggestSaveFileName,
  REMOTE_IMAGE_MAX_BYTES,
  type LightboxMediaDeps,
} from '../lightboxMediaActions';

const localFileUrl = (p: string) => `xdt-file://local/?path=${encodeURIComponent(path.resolve(p))}`;

describe('classifyLightboxMediaUrl', () => {
  it('classifies xdt-image URLs as image-cache without resolving', () => {
    expect(classifyLightboxMediaUrl('xdt-image://sess-1/img.png')).toEqual({
      kind: 'image-cache',
      url: 'xdt-image://sess-1/img.png',
    });
  });

  it('extracts the absolute path from an xdt-file URL', () => {
    const abs = path.resolve('/tmp/pic.png');
    const url = `xdt-file://local/?path=${encodeURIComponent(abs)}`;
    expect(classifyLightboxMediaUrl(url)).toEqual({ kind: 'local-file', absPath: abs });
  });

  it('rejects relative paths; traversal segments are collapsed (isPathAllowed is the real boundary)', () => {
    expect(
      classifyLightboxMediaUrl('xdt-file://local/?path=relative%2Fpic.png').kind,
    ).toBe('unsupported');
    const traversal =
      process.platform === 'win32' ? 'C:\\tmp\\..\\etc\\passwd.png' : '/tmp/../etc/passwd.png';
    expect(
      classifyLightboxMediaUrl(
        `xdt-file://local/?path=${encodeURIComponent(traversal)}`,
      ),
    ).toEqual({ kind: 'local-file', absPath: path.resolve(traversal) });
  });

  it('rejects xdt-file URLs whose extension is not an image', () => {
    expect(
      classifyLightboxMediaUrl(
        localFileUrl('/tmp/movie.mp4'),
      ).kind,
    ).toBe('unsupported');
  });

  it('classifies http(s) and base64 data URLs', () => {
    expect(classifyLightboxMediaUrl('https://example.com/a.png')).toEqual({
      kind: 'http',
      url: 'https://example.com/a.png',
    });
    expect(classifyLightboxMediaUrl('data:image/png;base64,AAAA')).toEqual({
      kind: 'data',
      mimeType: 'image/png',
      base64: 'AAAA',
    });
  });

  it('rejects non-base64 data URLs, non-image data URLs and unknown schemes', () => {
    expect(classifyLightboxMediaUrl('data:text/plain;base64,AAAA').kind).toBe('unsupported');
    expect(classifyLightboxMediaUrl('data:image/png,rawtext').kind).toBe('unsupported');
    expect(classifyLightboxMediaUrl('data:image/png;base64,').kind).toBe('unsupported');
    expect(classifyLightboxMediaUrl('data:image/png;base64,AA\nAA').kind).toBe('unsupported');
    expect(classifyLightboxMediaUrl('blob:https://x/y').kind).toBe('unsupported');
    expect(classifyLightboxMediaUrl('').kind).toBe('unsupported');
  });

  it('classifies multi-megabyte (> 2^22 chars) data URLs without overflowing the regexp stack', () => {
    const payload = 'A'.repeat(4_500_000);
    const classified = classifyLightboxMediaUrl(`data:image/png;base64,${payload}`);
    expect(classified.kind).toBe('data');
    if (classified.kind === 'data') {
      expect(classified.mimeType).toBe('image/png');
      expect(classified.base64).toHaveLength(payload.length);
    }
  });
});

describe('suggestSaveFileName', () => {
  const NOW = 1720000000000;

  it('uses the source file basename for local sources', () => {
    expect(
      suggestSaveFileName({ kind: 'image-cache', url: 'xdt-image://s/i.png' }, '/cache/s/i.png', NOW),
    ).toBe('i.png');
  });

  it('uses the URL basename for http sources when it looks like an image', () => {
    expect(
      suggestSaveFileName({ kind: 'http', url: 'https://x.com/a/b/photo.webp?v=1' }, null, NOW),
    ).toBe('photo.webp');
  });

  it('falls back to a timestamp name for extension-less http URLs', () => {
    expect(
      suggestSaveFileName({ kind: 'http', url: 'https://x.com/render?id=3' }, null, NOW),
    ).toBe(`image-${NOW}.png`);
  });

  it('derives the extension from the mime type for data URLs', () => {
    expect(
      suggestSaveFileName({ kind: 'data', mimeType: 'image/webp', base64: 'AA' }, null, NOW),
    ).toBe(`image-${NOW}.webp`);
  });
});

describe('decodeDataImageOrThrow', () => {
  it('decodes within the cap and rejects oversized payloads before allocating', () => {
    expect(decodeDataImageOrThrow(Buffer.from('hello').toString('base64')).toString()).toBe(
      'hello',
    );
    const oversizedLen = Math.ceil(((REMOTE_IMAGE_MAX_BYTES + 1024) * 4) / 3);
    const oversized = 'A'.repeat(oversizedLen);
    expect(() => decodeDataImageOrThrow(oversized)).toThrow(/\[INVALID_PARAMS\]/);
  });
});

describe('mime helpers', () => {
  it('maps ext <-> mime with png fallback', () => {
    expect(mimeTypeForExt('.webp')).toBe('image/webp');
    expect(mimeTypeForExt('.weird')).toBe('image/png');
    expect(extForMimeType('image/jpeg')).toBe('.jpg');
    expect(extForMimeType('application/pdf')).toBe('.png');
  });
});

function makeDeps(overrides: Partial<LightboxMediaDeps> = {}): LightboxMediaDeps {
  return {
    realpath: vi.fn(async (filePath: string) => filePath),
    isPathAllowed: () => true,
    resolveImageCacheUrl: (url) => ({
      absPath: `/cache/${url.replace('xdt-image://', '')}`,
      mimeType: 'image/png',
    }),
    cacheImageFromPath: vi.fn(async () => ({ url: 'xdt-image://target/new.png', filename: 'new.png' })),
    cacheImageFromBuffer: vi.fn(async () => ({ url: 'xdt-image://target/new.png', filename: 'new.png' })),
    showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: '/downloads/out.png' })),
    openPath: vi.fn(async () => ''),
    fetchRemoteImage: vi.fn(async () => ({
      buffer: Buffer.from('remote-bytes'),
      mimeType: 'image/webp',
    })),
    fetchRemoteMediaImage: vi.fn(async () => ({
      buffer: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('remote-media')]),
      mimeType: 'image/jpeg',
    })),
    saveRemoteMedia: vi.fn(async () => undefined),
    getTempDir: () => '/tmp-dir',
    fileExists: () => true,
    statSize: async () => 1234,
    copyFile: vi.fn(async () => undefined),
    writeFile: vi.fn(async () => undefined),
    readFile: vi.fn(async () => Buffer.from('local-bytes')),
    getDownloadsDir: () => '/downloads',
    now: () => 1720000000000,
    ...overrides,
  };
}

describe('openWithDefaultApp', () => {
  it('resolves an xdt-image URL and opens the cached file', async () => {
    const deps = makeDeps();
    await createLightboxMediaHandlers(deps).openWithDefaultApp({
      url: 'xdt-image://s/i.png',
    });
    expect(deps.openPath).toHaveBeenCalledWith('/cache/s/i.png');
  });

  it('rejects remote sources with INVALID_PARAMS', async () => {
    await expect(
      createLightboxMediaHandlers(makeDeps()).openWithDefaultApp({
        url: 'https://x.com/a.png',
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });

  it('rejects disallowed paths with PERMISSION_DENIED', async () => {
    await expect(
      createLightboxMediaHandlers(makeDeps({ isPathAllowed: () => false })).openWithDefaultApp({
        url: 'xdt-image://s/i.png',
      }),
    ).rejects.toThrow(/\[PERMISSION_DENIED\]/);
  });

  it('rejects missing files with NOT_FOUND', async () => {
    await expect(
      createLightboxMediaHandlers(makeDeps({ fileExists: () => false })).openWithDefaultApp({
        url: 'xdt-image://s/i.png',
      }),
    ).rejects.toThrow(/\[NOT_FOUND\]/);
  });

  it('surfaces shell.openPath error strings as INTERNAL', async () => {
    await expect(
      createLightboxMediaHandlers(
        makeDeps({ openPath: vi.fn(async () => 'no handler registered') }),
      ).openWithDefaultApp({ url: 'xdt-image://s/i.png' }),
    ).rejects.toThrow(/\[INTERNAL\] no handler registered/);
  });
});

describe('saveAs', () => {
  it.each(['report.pdf', 'clip.mp4', 'archive.zip'])(
    'saves the original %s without image decoding',
    async (name) => {
      const file = path.resolve('/tmp', name);
      const deps = makeDeps();
      const handlers = createLightboxMediaHandlers(deps);
      await expect(handlers.saveAs({ url: localFileUrl(file) })).resolves.toMatchObject({
        canceled: false,
      });
      expect(deps.showSaveDialog).toHaveBeenCalledWith({
        defaultPath: path.join('/downloads', name),
      });
      expect(deps.copyFile).toHaveBeenCalledWith(file, '/downloads/out.png');
      await expect(handlers.readImageBytes({ url: localFileUrl(file) })).rejects.toThrow();
    },
  );
  it('rejects an allowed-looking file that resolves to a blocked path before offering save', async () => {
    const blocked = path.resolve('/private/key');
    const deps = makeDeps({
      realpath: vi.fn(async () => blocked),
      isPathAllowed: (value) => value !== blocked,
    });
    await expect(
      createLightboxMediaHandlers(deps).saveAs({ url: localFileUrl('/tmp/document.pdf') }),
    ).rejects.toThrow();
    expect(deps.showSaveDialog).not.toHaveBeenCalled();
    expect(deps.copyFile).not.toHaveBeenCalled();
  });

  it('copies a local source to the chosen path', async () => {
    const deps = makeDeps();
    const result = await createLightboxMediaHandlers(deps).saveAs({
      url: 'xdt-image://s/i.png',
    });
    expect(result).toEqual({ canceled: false, savedPath: '/downloads/out.png' });
    expect(deps.showSaveDialog).toHaveBeenCalledWith({
      defaultPath: path.join('/downloads', 'i.png'),
    });
    expect(deps.copyFile).toHaveBeenCalledWith('/cache/s/i.png', '/downloads/out.png');
  });

  it('returns canceled without touching bytes when the dialog is dismissed', async () => {
    const deps = makeDeps({ showSaveDialog: vi.fn(async () => ({ canceled: true })) });
    const result = await createLightboxMediaHandlers(deps).saveAs({
      url: 'https://x.com/a.png',
    });
    expect(result).toEqual({ canceled: true });
    expect(deps.fetchRemoteImage).not.toHaveBeenCalled();
  });

  it('downloads http sources only after the dialog is confirmed', async () => {
    const deps = makeDeps();
    const result = await createLightboxMediaHandlers(deps).saveAs({
      url: 'https://x.com/photo.png',
    });
    expect(result.canceled).toBe(false);
    expect(deps.saveRemoteMedia).toHaveBeenCalledWith(
      { kind: 'http', url: 'https://x.com/photo.png' }, '/downloads/out.png',
    );
    expect(deps.fetchRemoteImage).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
  });

  it.each([false, true])('offers remote filename before any fetch (canceled=%s)', async (canceled) => {
    const url = buildRemoteMediaUrl({ kind: 'device', deviceId: 'device' },
      'xdt-file://local/?path=' + encodeURIComponent('C:\\clips\\movie.mp4'));
    const deps = makeDeps();
    deps.showSaveDialog = vi.fn(async ({ defaultPath }) => {
      expect(defaultPath).toBe(path.join('/downloads', 'movie.mp4'));
      expect(deps.fetchRemoteMediaImage).not.toHaveBeenCalled();
      expect(deps.saveRemoteMedia).not.toHaveBeenCalled();
      return { canceled, filePath: '/downloads/movie.mp4' };
    });
    const result = await createLightboxMediaHandlers(deps).saveAs({ url });
    expect(result.canceled).toBe(canceled);
    expect(deps.fetchRemoteMediaImage).not.toHaveBeenCalled();
    expect(deps.saveRemoteMedia).toHaveBeenCalledTimes(canceled ? 0 : 1);
  });

  it.each(['evil.exe', '%2Ftmp%2Fclip.mp4', 'NUL.mp4', 'clip.mp4%20', '..']) (
    'uses an inert suggestion for unsafe URL name %s', async (name) => {
      const deps = makeDeps({ showSaveDialog: vi.fn(async () => ({ canceled: true })) });
      await createLightboxMediaHandlers(deps).saveAs({ url: `https://example.test/${name}` });
      expect(deps.showSaveDialog).toHaveBeenCalledWith({
        defaultPath: path.join('/downloads', 'media-1720000000000.bin'),
      });
      expect(deps.saveRemoteMedia).not.toHaveBeenCalled();
    },
  );

  it('decodes data URLs to bytes', async () => {
    const deps = makeDeps();
    const payload = Buffer.from('hello').toString('base64');
    await createLightboxMediaHandlers(deps).saveAs({
      url: `data:image/png;base64,${payload}`,
    });
    expect(deps.writeFile).toHaveBeenCalledWith('/downloads/out.png', Buffer.from('hello'));
  });

  it('rejects unsupported sources with INVALID_PARAMS', async () => {
    await expect(
      createLightboxMediaHandlers(makeDeps()).saveAs({ url: 'blob:https://x/y' }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });

  it('wraps write failures as INTERNAL', async () => {
    await expect(
      createLightboxMediaHandlers(
        makeDeps({ copyFile: vi.fn(async () => Promise.reject(new Error('disk full'))) }),
      ).saveAs({ url: 'xdt-image://s/i.png' }),
    ).rejects.toThrow(/\[INTERNAL\] disk full/);
  });

  it('copies from the opened handle after verifying dev/ino identity and rejects swapped or symlinked sources', async () => {
    const file = path.resolve('/tmp/report.html');
    const copyTo = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const matchingDeps = makeDeps({
      statSource: vi.fn(async (p) => {
        if (p === file) return { dev: 7n, ino: 42n, isFile: () => true };
        const err = new Error('missing') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }),
      openSource: vi.fn(async () => ({
        readStat: vi.fn(async () => ({ dev: 7n, ino: 42n, isFile: () => true })),
        copyTo,
        close,
      })),
    });
    await expect(
      createLightboxMediaHandlers(matchingDeps).saveAs({ url: localFileUrl(file), exactPath: true }),
    ).resolves.toEqual({ canceled: false, savedPath: '/downloads/out.png' });
    expect(copyTo).toHaveBeenCalledWith('/downloads/out.png');
    expect(close).toHaveBeenCalledOnce();
    expect(matchingDeps.copyFile).not.toHaveBeenCalled();

    const swappedCopy = vi.fn(async () => {});
    const swappedClose = vi.fn(async () => {});
    const swappedDeps = makeDeps({
      statSource: vi.fn(async () => ({ dev: 7n, ino: 42n, isFile: () => true })),
      openSource: vi.fn(async () => ({
        readStat: vi.fn(async () => ({ dev: 7n, ino: 99n, isFile: () => true })),
        copyTo: swappedCopy,
        close: swappedClose,
      })),
    });
    await expect(
      createLightboxMediaHandlers(swappedDeps).saveAs({ url: localFileUrl(file), exactPath: true }),
    ).rejects.toThrow(/\[PERMISSION_DENIED\]/);
    expect(swappedCopy).not.toHaveBeenCalled();
    expect(swappedClose).toHaveBeenCalledOnce();

    const eloopDeps = makeDeps({
      statSource: vi.fn(async () => ({ dev: 7n, ino: 42n, isFile: () => true })),
      openSource: vi.fn(async () => {
        const err = new Error('symlink loop') as NodeJS.ErrnoException;
        err.code = 'ELOOP';
        throw err;
      }),
    });
    await expect(
      createLightboxMediaHandlers(eloopDeps).saveAs({ url: localFileUrl(file), exactPath: true }),
    ).rejects.toThrow(/\[PERMISSION_DENIED\]/);
  });

  it('treats saving over the same file as a no-op without truncating or copying', async () => {
    const file = path.resolve('/downloads/report.html');
    const copyTo = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const sameInodeDeps = makeDeps({
      showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: file })),
      statSource: vi.fn(async () => ({ dev: 7n, ino: 42n, isFile: () => true })),
      openSource: vi.fn(async () => ({
        readStat: vi.fn(async () => ({ dev: 7n, ino: 42n, isFile: () => true })),
        copyTo,
        close,
      })),
    });
    await expect(
      createLightboxMediaHandlers(sameInodeDeps).saveAs({ url: localFileUrl(file), exactPath: true }),
    ).resolves.toEqual({ canceled: false, savedPath: file });
    expect(copyTo).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('disables percent-decoding fallback when exactPath is set', async () => {
    const encodedNamePath = path.resolve('/tmp/report%20final.pdf');
    const decodedSiblingPath = path.resolve('/tmp/report final.pdf');
    const deps = makeDeps({
      fileExists: (candidate) => path.resolve(candidate) === decodedSiblingPath,
    });
    await expect(
      createLightboxMediaHandlers(deps).saveAs({ url: localFileUrl(encodedNamePath), exactPath: true }),
    ).rejects.toThrow(/\[NOT_FOUND\]/);
    expect(deps.showSaveDialog).not.toHaveBeenCalled();
    expect(deps.copyFile).not.toHaveBeenCalled();
  });

  it('preserves restrictive source permissions when copying via openNoFollowLocalSaveSource', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-save-perm-'));
    try {
      const src = path.join(dir, 'private.html');
      const freshDst = path.join(dir, 'copied-new.html');
      const existingDst = path.join(dir, 'copied-existing.html');
      await fs.writeFile(src, 'secret-html', { mode: 0o600 });
      await fs.writeFile(existingDst, 'old-public', { mode: 0o644 });
      if (process.platform !== 'win32') {
        await fs.chmod(src, 0o600);
        await fs.chmod(existingDst, 0o644);
      } else {
        await fs.writeFile(`${src}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
      }

      const opened = await openNoFollowLocalSaveSource(src);
      try {
        await opened.copyTo(freshDst);
        await opened.copyTo(existingDst);
      } finally {
        await opened.close();
      }

      expect(await fs.readFile(freshDst, 'utf8')).toBe('secret-html');
      expect(await fs.readFile(existingDst, 'utf8')).toBe('secret-html');
      if (process.platform !== 'win32') {
        const freshStat = await fs.stat(freshDst, { bigint: true });
        const existingStat = await fs.stat(existingDst, { bigint: true });
        expect(Number(freshStat.mode & 0o777n)).toBe(0o600);
        expect(Number(existingStat.mode & 0o777n)).toBe(0o600);
      } else {
        expect(await fs.readFile(`${freshDst}:Zone.Identifier`, 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n');
        expect(await fs.readFile(`${existingDst}:Zone.Identifier`, 'utf8')).toBe('[ZoneTransfer]\r\nZoneId=3\r\n');

        const hugeZoneSrc = path.join(dir, 'huge-zone.html');
        const hugeZoneDst = path.join(dir, 'huge-zone-copy.html');
        await fs.writeFile(hugeZoneSrc, 'body');
        await fs.writeFile(`${hugeZoneSrc}:Zone.Identifier`, Buffer.alloc(70 * 1024, 0x41));
        const hugeOpened = await openNoFollowLocalSaveSource(hugeZoneSrc);
        try {
          await hugeOpened.copyTo(hugeZoneDst);
        } finally {
          await hugeOpened.close();
        }
        expect(await fs.readFile(hugeZoneDst, 'utf8')).toBe('body');
        await expect(fs.readFile(`${hugeZoneDst}:Zone.Identifier`)).rejects.toThrow();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('collectStreamWithLimit', () => {
  function readerOf(chunks: Uint8Array[]) {
    let i = 0;
    return {
      read: async () =>
        i < chunks.length ? { done: false, value: chunks[i++] } : { done: true as const },
    };
  }

  it('concatenates chunks under the limit', async () => {
    const buf = await collectStreamWithLimit(
      readerOf([new Uint8Array([1, 2]), new Uint8Array([3])]),
      10,
    );
    expect([...buf]).toEqual([1, 2, 3]);
  });

  it('preserves exact byte ranges for Uint8Array views with non-zero byteOffset and empty chunks', async () => {
    const backing = new Uint8Array([99, 10, 11, 12, 88, 77, 20, 21, 66]);
    const sliceA = backing.subarray(1, 4);
    const sliceB = backing.subarray(6, 8);
    const empty = backing.subarray(4, 4);
    const buf = await collectStreamWithLimit(readerOf([sliceA, empty, sliceB]), 5);
    backing.fill(0);
    expect([...buf]).toEqual([10, 11, 12, 20, 21]);
  });

  it('detaches single non-zero byteOffset chunk from its backing buffer', async () => {
    const backing = new Uint8Array([55, 1, 2, 3, 4, 66]);
    const sub = backing.subarray(1, 5);
    const buf = await collectStreamWithLimit(readerOf([sub]), 4);
    backing.fill(9);
    expect([...buf]).toEqual([1, 2, 3, 4]);
    expect(buf.buffer).not.toBe(backing.buffer);
  });

  it('throws as soon as accumulated bytes exceed the limit without draining the stream', async () => {
    let reads = 0;
    const endless = {
      read: async () => {
        reads += 1;
        return { done: false, value: new Uint8Array(1024) };
      },
    };
    await expect(collectStreamWithLimit(endless, 4096)).rejects.toThrow();
    expect(reads).toBeLessThanOrEqual(5);
  });
});

describe('sniffImageMime', () => {
  it('recognizes png / jpeg / gif / webp magic bytes', () => {
    expect(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('GIF89a'))).toBe('image/gif');
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    expect(sniffImageMime(webp)).toBe('image/webp');
  });

  it('returns null for unknown bytes', () => {
    expect(sniffImageMime(Buffer.from('<svg xmlns="..."/>'))).toBeNull();
    expect(sniffImageMime(Buffer.alloc(0))).toBeNull();
  });
});

describe('remote-media source', () => {
  it('classifies cindy-remote-media urls', () => {
    expect(classifyLightboxMediaUrl('cindy-remote-media://m/abc/def').kind).toBe('remote-media');
  });

  it('caches remote-media bytes for session sends', async () => {
    const deps = makeDeps();
    const result = await createLightboxMediaHandlers(deps).cacheForSession({
      url: 'cindy-remote-media://m/abc/def',
      sessionId: 'target',
    });
    expect(deps.fetchRemoteMediaImage).toHaveBeenCalled();
    expect(result.mimeType).toBe('image/jpeg');
  });

  it('save-as streams remote media to the chosen path without image collection', async () => {
    const deps = makeDeps();
    const result = await createLightboxMediaHandlers(deps).saveAs({
      url: 'cindy-remote-media://m/abc/def',
    });
    expect(result.canceled).toBe(false);
    expect(deps.saveRemoteMedia).toHaveBeenCalledWith(
      { kind: 'remote-media', url: 'cindy-remote-media://m/abc/def' }, '/downloads/out.png',
    );
    expect(deps.fetchRemoteMediaImage).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
  });

  it('open-with-default-app drops remote bytes into a temp file and opens it', async () => {
    const deps = makeDeps();
    await createLightboxMediaHandlers(deps).openWithDefaultApp({
      url: 'cindy-remote-media://m/abc/def',
    });
    const written = (deps.writeFile as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(written.startsWith(path.normalize('/tmp-dir/'))).toBe(true);
    expect(written.endsWith('.jpg')).toBe(true);
    expect(deps.openPath).toHaveBeenCalledWith(written);
  });

  it('open-with-default-app reuses a stable per-URL temp path (no unbounded growth)', async () => {
    const deps = makeDeps();
    const handlers = createLightboxMediaHandlers(deps);
    await handlers.openWithDefaultApp({ url: 'cindy-remote-media://m/abc/def' });
    await handlers.openWithDefaultApp({ url: 'cindy-remote-media://m/abc/def' });
    await handlers.openWithDefaultApp({ url: 'cindy-remote-media://m/abc/other' });
    const writes = (deps.writeFile as ReturnType<typeof vi.fn>).mock.calls.map(
      (c) => c[0] as string,
    );
    expect(writes[0]).toBe(writes[1]);
    expect(writes[2]).not.toBe(writes[0]);
  });

  it('readImageBytes serves http and remote-media, rejects image-cache sources', async () => {
    const deps = makeDeps();
    const handlers = createLightboxMediaHandlers(deps);
    const remote = await handlers.readImageBytes({ url: 'cindy-remote-media://m/abc/def' });
    expect(remote.mimeType).toBe('image/jpeg');
    await expect(handlers.readImageBytes({ url: 'xdt-image://s/i.png' })).rejects.toThrow(
      /\[INVALID_PARAMS\]/,
    );
  });

  it('readImageBytes serves local files with ext-derived mime, no attachment cap', async () => {
    const deps = makeDeps({ statSize: async () => 50 * 1024 * 1024 });
    const res = await createLightboxMediaHandlers(deps).readImageBytes({
      url: localFileUrl('/pics/diagram.svg'),
    });
    expect(res.mimeType).toBe('image/svg+xml');
    expect(Buffer.from(res.base64, 'base64').toString()).toBe('local-bytes');
  });

  it('readImageBytes wraps local fs errors as [INTERNAL] (TOCTOU ENOENT etc.)', async () => {
    const deps = makeDeps({
      readFile: vi.fn(async () => {
        throw new Error('ENOENT: no such file or directory');
      }),
    });
    await expect(
      createLightboxMediaHandlers(deps).readImageBytes({
        url: localFileUrl('/pics/gone.png'),
      }),
    ).rejects.toThrow(/\[INTERNAL\]/);
  });

  it('readImageBytes rejects oversized local files and non-image extensions', async () => {
    const over = makeDeps({ statSize: async () => 101 * 1024 * 1024 });
    await expect(
      createLightboxMediaHandlers(over).readImageBytes({
        url: localFileUrl('/pics/big.png'),
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
    await expect(
      createLightboxMediaHandlers(makeDeps()).readImageBytes({
        url: localFileUrl('/pics/data.txt'),
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });
});

describe('cacheForSession', () => {
  it('re-caches a local source into the target session with draft lifecycle', async () => {
    const deps = makeDeps();
    const result = await createLightboxMediaHandlers(deps).cacheForSession({
      url: 'xdt-image://s/i.png',
      sessionId: 'target',
    });
    expect(deps.cacheImageFromPath).toHaveBeenCalledWith({
      sessionId: 'target',
      sourcePath: '/cache/s/i.png',
      originalName: 'i.png',
      lifecycle: 'draft',
    });
    expect(result).toEqual({
      url: 'xdt-image://target/new.png',
      name: 'i.png',
      ext: '.png',
      mimeType: 'image/png',
      size: 1234,
    });
  });

  it('downloads http sources and caches the buffer', async () => {
    const deps = makeDeps();
    const result = await createLightboxMediaHandlers(deps).cacheForSession({
      url: 'https://x.com/photo.webp',
      sessionId: 'target',
    });
    expect(deps.cacheImageFromBuffer).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'target',
        mimeType: 'image/webp',
        lifecycle: 'draft',
      }),
    );
    expect(result.ext).toBe('.webp');
    expect(result.size).toBe(Buffer.from('remote-bytes').byteLength);
  });

  it('sniffs the mime from bytes when the http response has no trusted content-type', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('rest')]);
    const deps = makeDeps({
      fetchRemoteImage: vi.fn(async () => ({ buffer: jpeg, mimeType: undefined })),
    });
    const result = await createLightboxMediaHandlers(deps).cacheForSession({
      url: 'https://x.com/render?id=3',
      sessionId: 'target',
    });
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.ext).toBe('.jpg');
    expect(deps.cacheImageFromBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ mimeType: 'image/jpeg' }),
    );
  });

  it('rejects http bytes that cannot be identified as a supported image', async () => {
    const deps = makeDeps({
      fetchRemoteImage: vi.fn(async () => ({ buffer: Buffer.from('<html>not an image'), mimeType: undefined })),
    });
    await expect(
      createLightboxMediaHandlers(deps).cacheForSession({
        url: 'https://x.com/page',
        sessionId: 'target',
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
    expect(deps.cacheImageFromBuffer).not.toHaveBeenCalled();
  });

  it('requires a sessionId', async () => {
    await expect(
      createLightboxMediaHandlers(makeDeps()).cacheForSession({
        url: 'xdt-image://s/i.png',
        sessionId: '',
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
  });

  it('keeps IpcError codes from local resolution failures', async () => {
    await expect(
      createLightboxMediaHandlers(makeDeps({ fileExists: () => false })).cacheForSession({
        url: 'xdt-image://s/i.png',
        sessionId: 'target',
      }),
    ).rejects.toThrow(/\[NOT_FOUND\]/);
  });

  it('rejects local sources whose extension the image cache would corrupt (svg/bmp/ico)', async () => {
    const deps = makeDeps();
    const svgUrl = localFileUrl('/tmp/logo.svg');
    await expect(
      createLightboxMediaHandlers(deps).cacheForSession({ url: svgUrl, sessionId: 'target' }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
    expect(deps.cacheImageFromPath).not.toHaveBeenCalled();
  });

  it('rejects non-cacheable data URL mimes (svg)', async () => {
    const deps = makeDeps();
    await expect(
      createLightboxMediaHandlers(deps).cacheForSession({
        url: `data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`,
        sessionId: 'target',
      }),
    ).rejects.toThrow(/\[INVALID_PARAMS\]/);
    expect(deps.cacheImageFromBuffer).not.toHaveBeenCalled();
  });

  it('wraps Node fs errors (string code, not an IpcErrorCode) as INTERNAL', async () => {
    const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    await expect(
      createLightboxMediaHandlers(
        makeDeps({ cacheImageFromPath: vi.fn(async () => Promise.reject(enospc)) }),
      ).cacheForSession({ url: 'xdt-image://s/i.png', sessionId: 'target' }),
    ).rejects.toThrow(/\[INTERNAL\] no space left on device/);
  });

  it('wraps cache write failures as INTERNAL', async () => {
    await expect(
      createLightboxMediaHandlers(
        makeDeps({
          cacheImageFromPath: vi.fn(async () => Promise.reject(new Error('cache dir gone'))),
        }),
      ).cacheForSession({ url: 'xdt-image://s/i.png', sessionId: 'target' }),
    ).rejects.toThrow(/\[INTERNAL\] cache dir gone/);
  });

  it('falls back to percent-decoded local path on missing literal %20 while enforcing isPathAllowed', async () => {
    const encoded = path.resolve('/tmp/Application%20Support/shot.png');
    const decoded = path.resolve('/tmp/Application Support/shot.png');
    const deps = makeDeps({
      fileExists: vi.fn((p: string) => p === decoded),
      realpath: vi.fn(async (p: string) => p),
    });
    const handlers = createLightboxMediaHandlers(deps);
    await handlers.openWithDefaultApp({ url: localFileUrl(encoded) });
    expect(deps.openPath).toHaveBeenCalledWith(decoded);

    const deniedDeps = makeDeps({
      fileExists: vi.fn((p: string) => p === decoded),
      isPathAllowed: vi.fn((p: string) => p !== decoded),
    });
    await expect(
      createLightboxMediaHandlers(deniedDeps).openWithDefaultApp({ url: localFileUrl(encoded) }),
    ).rejects.toThrow(/\[PERMISSION_DENIED\]/);
  });
});

const { windows, handlers, ingestPath, ingestBuffer } = vi.hoisted(() => ({
  ingestPath: vi.fn(async () => ({ url: 'cindy-media://fixture/path', filename: 'photo.png' })),
  ingestBuffer: vi.fn(async () => ({ url: 'cindy-media://fixture/bytes', filename: 'remote.webp' })),
  windows: new WeakMap<object, object>(),
  handlers: new Map<string, Parameters<IpcMain['handle']>[1]>(),
}));
vi.mock('../cindy-media/chatAttachments', () => ({ ingestChatImageFromPath: ingestPath, ingestChatImageBuffer: ingestBuffer }));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: (sender: object) => windows.get(sender) },
  ipcMain: { handle: (name: string, handler: Parameters<IpcMain['handle']>[1]) => handlers.set(name, handler) },
}));

function senderEvent(route: string, frame: 'top' | 'child' = 'top', registered = true): IpcMainInvokeEvent {
  const mainFrame = { url: new URL(route, 'http://127.0.0.1:5173').href, parent: null };
  const sender = { mainFrame };
  const window = { isDestroyed: () => false };
  windows.set(sender, window);
  if (registered) markAppContentWindow(window as never);
  return { sender, senderFrame: frame === 'child' ? { ...mainFrame, parent: mainFrame } : mainFrame } as unknown as IpcMainInvokeEvent;
}

function mediaIpc(deps: LightboxMediaDeps) {
  registerLightboxMediaIpc(deps);
  return (name: string, event: IpcMainInvokeEvent, params: unknown) => handlers.get(name)!(event, params);
}

it('admit media reads and cache writes only from the content window that owns the top frame', async () => {
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://127.0.0.1:5173');
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  try {
    const deps = makeDeps();
    const invoke = mediaIpc(deps);
    const params = { url: localFileUrl('/fixture/photo.png'), sessionId: 'chat' };
    for (const event of [senderEvent('/', 'child'), senderEvent('https://foreign.invalid'), senderEvent('/', 'top', false)]) {
      for (const channel of ['media:cache-for-session', 'media:read-image-bytes']) {
        await expect(async () => invoke(channel, event, params)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      }
    }
    expect(deps.realpath).not.toHaveBeenCalled();
    expect(deps.readFile).not.toHaveBeenCalled();
    expect(ingestPath).not.toHaveBeenCalled();
    for (const route of ['/', '/?secondaryWindow=1#/cc-agent/boot', '/#/sidebar-window']) {
      const event = senderEvent(route);
      await expect(invoke('media:read-image-bytes', event, params)).resolves.toMatchObject({ mimeType: 'image/png' });
      await expect(invoke('media:cache-for-session', event, params)).resolves.toMatchObject({ name: 'photo.png' });
    }
    expect(deps.readFile).toHaveBeenCalledTimes(3);
    expect(ingestPath).toHaveBeenCalledTimes(3);
    expect(ingestPath).toHaveBeenLastCalledWith({
      sessionId: 'chat', lifecycle: 'draft', sourcePath: path.resolve('/fixture/photo.png'), originalName: 'photo.png',
    });
    await invoke('media:cache-for-session', senderEvent('/'), { sessionId: 'other-chat', url: 'https://image.example/remote.webp' });
    expect(ingestBuffer).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'other-chat', lifecycle: 'draft', mimeType: 'image/webp', buffer: Buffer.from('remote-bytes'),
    }));
  } finally {
    vi.unstubAllGlobals();
  }
});
