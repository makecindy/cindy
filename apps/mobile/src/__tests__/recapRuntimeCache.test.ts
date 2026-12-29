import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  clearWebViewRuntimeCache,
  loadRecapRuntime,
  resetWebViewRuntimeCacheForTests,
} from '@/session/webviewRuntimeAssets';
import * as nativeRuntime from '@/session/webviewRuntimeAssets.native';
import * as webRuntime from '@/session/webviewRuntimeAssets.web';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const nativeLoaderMocks = vi.hoisted(() => ({
  assetState: {
    uri: 'https://ota.example/year-recap.cgz',
    localUri: 'file:///cache/year-recap.cgz' as string | null,
    downloaded: true,
  },
  fileBase64: vi.fn<() => Promise<string>>(),
  gunzip: vi.fn<(base64: string, maxChars: number) => Promise<string>>(),
}));

vi.mock('expo-asset', () => ({
  Asset: {
    fromModule: () => ({
      get uri() {
        return nativeLoaderMocks.assetState.uri;
      },
      get localUri() {
        return nativeLoaderMocks.assetState.localUri;
      },
      set localUri(value: string | null) {
        nativeLoaderMocks.assetState.localUri = value;
      },
      get downloaded() {
        return nativeLoaderMocks.assetState.downloaded;
      },
      set downloaded(value: boolean) {
        nativeLoaderMocks.assetState.downloaded = value;
      },
      downloadAsync: async () => {
        if (!nativeLoaderMocks.assetState.downloaded) {
          nativeLoaderMocks.assetState.downloaded = true;
          nativeLoaderMocks.assetState.localUri = 'file:///cache/redownloaded.cgz';
        }
      },
    }),
  },
}));

vi.mock('expo-file-system', () => ({
  File: class {
    base64() {
      return nativeLoaderMocks.fileBase64();
    }
  },
}));

vi.mock('@/utils/gunzipOffThread', () => ({
  gunzipBase64OffThread: (base64: string, maxChars: number) =>
    nativeLoaderMocks.gunzip(base64, maxChars),
}));

const RECAP_SCRIPT = 'window.loadRecap = (seed) => { window.recapSeed = seed; };';
const RECAP_MAX_CHARS = 8 * 1024 * 1024;
const readSpy = vi.mocked(readFileSync);

type CgzExtensionHook = (mod: { exports: unknown }, filename: string) => void;
const nodeRequire = createRequire(import.meta.url);
const cgzExtensions = (nodeRequire as unknown as { extensions: Record<string, CgzExtensionHook> }).extensions;
let previousCgzExtension: CgzExtensionHook | undefined;

beforeEach(() => {
  previousCgzExtension = cgzExtensions['.cgz'];
  cgzExtensions['.cgz'] = (mod) => {
    mod.exports = 2027;
  };
  resetWebViewRuntimeCacheForTests();
  nativeRuntime.resetWebViewRuntimeCacheForTests();
  webRuntime.resetWebViewRuntimeCacheForTests();
  readSpy.mockClear();
  nativeLoaderMocks.fileBase64.mockReset();
  nativeLoaderMocks.gunzip.mockReset();
  nativeLoaderMocks.assetState.localUri = 'file:///cache/year-recap.cgz';
  nativeLoaderMocks.assetState.downloaded = true;
});

afterEach(() => {
  if (previousCgzExtension) cgzExtensions['.cgz'] = previousCgzExtension;
  else delete cgzExtensions['.cgz'];
  vi.unstubAllGlobals();
});

describe('webviewRuntimeAssets recap runtime cache', () => {
  describe('platform-neutral loader', () => {
    it('reads and inflates the recap script once and hands every load the same string', async () => {
      const first = await loadRecapRuntime();
      const second = await loadRecapRuntime();

      expect(first.length).toBeGreaterThan(100_000);
      expect(first).toContain('window.loadRecap');
      expect(second).toBe(first);
      expect(readSpy).toHaveBeenCalledTimes(1);
    });

    it('reads again after the test reset hook or the memory-pressure release clears the cache', async () => {
      const first = await loadRecapRuntime();
      await loadRecapRuntime();
      expect(readSpy).toHaveBeenCalledTimes(1);

      resetWebViewRuntimeCacheForTests();
      await expect(loadRecapRuntime()).resolves.toBe(first);
      expect(readSpy).toHaveBeenCalledTimes(2);

      clearWebViewRuntimeCache();
      await loadRecapRuntime();
      expect(readSpy).toHaveBeenCalledTimes(3);
    });

    it('does not keep a failed read, so a later load reads again', async () => {
      readSpy.mockImplementationOnce(() => {
        throw new Error('EIO year-recap.cgz');
      });
      await expect(loadRecapRuntime()).rejects.toThrow('EIO year-recap.cgz');

      await expect(loadRecapRuntime()).resolves.toContain('window.loadRecap');
      expect(readSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('native loader', () => {
    beforeEach(() => {
      nativeLoaderMocks.fileBase64.mockResolvedValue('H4sIA');
      nativeLoaderMocks.gunzip.mockResolvedValue(RECAP_SCRIPT);
    });

    it('reads and inflates the recap asset once and hands every load the same script', async () => {
      const first = await nativeRuntime.loadRecapRuntime();
      const second = await nativeRuntime.loadRecapRuntime();

      expect(first).toBe(RECAP_SCRIPT);
      expect(second).toBe(first);
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(1);
      expect(nativeLoaderMocks.gunzip).toHaveBeenCalledTimes(1);
      expect(nativeLoaderMocks.gunzip).toHaveBeenCalledWith('H4sIA', RECAP_MAX_CHARS);
    });

    it('shares one read between callers that load at the same time', async () => {
      const [first, second] = await Promise.all([
        nativeRuntime.loadRecapRuntime(),
        nativeRuntime.loadRecapRuntime(),
      ]);

      expect(first).toBe(RECAP_SCRIPT);
      expect(second).toBe(first);
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(1);
    });

    it('reads again after the test reset hook or the memory-pressure release clears the cache', async () => {
      await nativeRuntime.loadRecapRuntime();
      await nativeRuntime.loadRecapRuntime();
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(1);

      nativeRuntime.resetWebViewRuntimeCacheForTests();
      await expect(nativeRuntime.loadRecapRuntime()).resolves.toBe(RECAP_SCRIPT);
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(2);

      nativeRuntime.clearWebViewRuntimeCache();
      await nativeRuntime.loadRecapRuntime();
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(3);
    });

    it('does not keep a failed load, so Retry reads the asset again', async () => {
      nativeLoaderMocks.fileBase64.mockRejectedValueOnce(new Error('ENOENT evicted cache'));
      await expect(nativeRuntime.loadRecapRuntime()).rejects.toThrow('ENOENT evicted cache');
      expect(nativeLoaderMocks.assetState.downloaded).toBe(false);
      expect(nativeLoaderMocks.assetState.localUri).toBeNull();

      await expect(nativeRuntime.loadRecapRuntime()).resolves.toBe(RECAP_SCRIPT);
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(2);
    });
  });

  describe('web loader', () => {
    let fetchMock: Mock<() => Promise<Response>>;

    beforeEach(() => {
      fetchMock = vi.fn(async () => new Response(new Uint8Array(gzipSync(Buffer.from(RECAP_SCRIPT)))));
      vi.stubGlobal('fetch', fetchMock);
    });

    it('fetches and inflates the recap asset once and hands every load the same script', async () => {
      const first = await webRuntime.loadRecapRuntime();
      const second = await webRuntime.loadRecapRuntime();

      expect(first).toBe(RECAP_SCRIPT);
      expect(second).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('shares one fetch between callers that load at the same time', async () => {
      const [first, second] = await Promise.all([
        webRuntime.loadRecapRuntime(),
        webRuntime.loadRecapRuntime(),
      ]);

      expect(first).toBe(RECAP_SCRIPT);
      expect(second).toBe(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('reads again after the test reset hook or the memory-pressure release clears the cache', async () => {
      await webRuntime.loadRecapRuntime();
      await webRuntime.loadRecapRuntime();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      webRuntime.resetWebViewRuntimeCacheForTests();
      await expect(webRuntime.loadRecapRuntime()).resolves.toBe(RECAP_SCRIPT);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      webRuntime.clearWebViewRuntimeCache();
      await webRuntime.loadRecapRuntime();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('does not keep a failed load, so a later load fetches the asset again', async () => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
      await expect(webRuntime.loadRecapRuntime()).rejects.toThrow(
        'Failed to fetch WebView runtime asset: 500',
      );

      await expect(webRuntime.loadRecapRuntime()).resolves.toBe(RECAP_SCRIPT);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
