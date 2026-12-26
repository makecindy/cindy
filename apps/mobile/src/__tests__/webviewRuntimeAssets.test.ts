import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearWebViewRuntimeCache,
  getCachedDrawioRuntime,
  getCachedMermaidRuntime,
  getCachedModelViewerRuntime,
  getCachedPdfRuntime,
  loadDrawioRuntime,
  loadMermaidRuntime,
  loadModelViewerRuntime,
  loadPdfRuntime,
  resetWebViewRuntimeCacheForTests,
} from '@/session/webviewRuntimeAssets';

const nativeLoaderMocks = vi.hoisted(() => ({
  assetState: {
    uri: 'https://ota.example/mermaid.cgz',
    localUri: 'file:///cache/mermaid.cgz' as string | null,
    downloaded: true,
    downloadCalls: 0,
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
        nativeLoaderMocks.assetState.downloadCalls += 1;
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

const nodeRequire = createRequire(import.meta.url);
const cgzExtensions = (nodeRequire as unknown as { extensions: Record<string, (mod: { exports: unknown }, filename: string) => void> }).extensions;

function countNonAscii(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 127) count += 1;
  }
  return count;
}

afterEach(() => {
  nativeLoaderMocks.fileBase64.mockReset();
  nativeLoaderMocks.gunzip.mockReset();
  nativeLoaderMocks.assetState.uri = 'https://ota.example/mermaid.cgz';
  nativeLoaderMocks.assetState.localUri = 'file:///cache/mermaid.cgz';
  nativeLoaderMocks.assetState.downloaded = true;
  nativeLoaderMocks.assetState.downloadCalls = 0;
});

describe('webviewRuntimeAssets', () => {
  it('loads and caches all externalized compressed WebView runtimes with deterministic gzip headers', async () => {
    resetWebViewRuntimeCacheForTests();
    const [mermaid, drawio, pdf, modelViewer] = await Promise.all([
      loadMermaidRuntime(),
      loadDrawioRuntime(),
      loadPdfRuntime(),
      loadModelViewerRuntime(),
    ]);

    expect(mermaid.length).toBeGreaterThan(100_000);
    expect(getCachedMermaidRuntime()).toBe(mermaid);

    expect(drawio.length).toBeGreaterThan(100_000);
    expect(countNonAscii(drawio)).toBe(0);
    expect(getCachedDrawioRuntime()).toBe(drawio);

    expect(pdf.js.length).toBeGreaterThan(100_000);
    expect(countNonAscii(pdf.js)).toBe(0);
    expect(pdf.css.length).toBeGreaterThan(1_000);
    expect(Object.keys(pdf.binaryAssets.cMapUrl ?? {}).length).toBeGreaterThan(10);
    expect(Object.keys(pdf.binaryAssets.standardFontDataUrl ?? {}).length).toBeGreaterThan(5);
    expect(getCachedPdfRuntime()).toBe(pdf);

    expect(modelViewer.length).toBeGreaterThan(100_000);
    expect(countNonAscii(modelViewer)).toBe(0);
    expect(getCachedModelViewerRuntime()).toBe(modelViewer);

    for (const filename of ['mermaid.cgz', 'drawio.cgz', 'pdf.cgz', 'model-viewer.cgz']) {
      const header = readFileSync(resolve(process.cwd(), 'assets/webview-runtimes', filename));
      expect(header[0]).toBe(0x1f);
      expect(header[1]).toBe(0x8b);
      expect(header[9]).toBe(0xff);
    }
  });

  it('starts cold on native, deduplicates concurrent loads, and resets stale asset cache on failure', async () => {
    const previousExtension = cgzExtensions['.cgz'];
    cgzExtensions['.cgz'] = (mod) => {
      mod.exports = 101;
    };
    try {
      const nativeRuntime = await import('@/session/webviewRuntimeAssets.native');
      nativeRuntime.resetWebViewRuntimeCacheForTests();
      expect(nativeRuntime.getCachedMermaidRuntime()).toBeNull();
      expect(nativeRuntime.getCachedPdfRuntime()).toBeNull();

      nativeLoaderMocks.fileBase64.mockRejectedValueOnce(new Error('ENOENT evicted cache'));
      await expect(nativeRuntime.loadMermaidRuntime()).rejects.toThrow('ENOENT evicted cache');
      expect(nativeLoaderMocks.assetState.downloaded).toBe(false);
      expect(nativeLoaderMocks.assetState.localUri).toBeNull();
      expect(nativeRuntime.getCachedMermaidRuntime()).toBeNull();

      nativeLoaderMocks.fileBase64.mockResolvedValue('H4sIA');
      nativeLoaderMocks.gunzip.mockResolvedValue('window.mermaid = {};');
      const [first, second] = await Promise.all([
        nativeRuntime.loadMermaidRuntime(),
        nativeRuntime.loadMermaidRuntime(),
      ]);
      expect(first).toBe('window.mermaid = {};');
      expect(second).toBe(first);
      expect(nativeLoaderMocks.fileBase64).toHaveBeenCalledTimes(2);
      expect(nativeRuntime.getCachedMermaidRuntime()).toBe('window.mermaid = {};');

      nativeLoaderMocks.gunzip.mockResolvedValueOnce('not-json');
      await expect(nativeRuntime.loadPdfRuntime()).rejects.toThrow();
      expect(nativeRuntime.getCachedPdfRuntime()).toBeNull();
    } finally {
      if (previousExtension) cgzExtensions['.cgz'] = previousExtension;
      else delete cgzExtensions['.cgz'];
    }
  });

  it('clears cached runtimes without disrupting in-flight loads and reloads on demand across platforms', async () => {
    const previousExtension = cgzExtensions['.cgz'];
    cgzExtensions['.cgz'] = (mod) => {
      mod.exports = 101;
    };
    try {
      const nativeRuntime = await import('@/session/webviewRuntimeAssets.native');
      const webRuntime = await import('@/session/webviewRuntimeAssets.web');
      expect(typeof clearWebViewRuntimeCache).toBe('function');
      expect(typeof webRuntime.clearWebViewRuntimeCache).toBe('function');

      nativeRuntime.resetWebViewRuntimeCacheForTests();
      nativeLoaderMocks.fileBase64.mockResolvedValue('H4sIA');
      nativeLoaderMocks.gunzip
        .mockResolvedValueOnce('window.mermaid = { v: 1 };')
        .mockResolvedValueOnce('window.GraphViewer = { v: 1 };')
        .mockResolvedValueOnce(JSON.stringify({ js: 'pdf1', css: 'css1', binaryAssets: {} }))
        .mockResolvedValueOnce('window.ModelViewer = { v: 1 };');

      await Promise.all([
        nativeRuntime.loadMermaidRuntime(),
        nativeRuntime.loadDrawioRuntime(),
        nativeRuntime.loadPdfRuntime(),
        nativeRuntime.loadModelViewerRuntime(),
      ]);

      expect(nativeRuntime.getCachedMermaidRuntime()).toBe('window.mermaid = { v: 1 };');
      expect(nativeRuntime.getCachedDrawioRuntime()).toBe('window.GraphViewer = { v: 1 };');
      expect(nativeRuntime.getCachedPdfRuntime()?.js).toBe('pdf1');
      expect(nativeRuntime.getCachedModelViewerRuntime()).toBe('window.ModelViewer = { v: 1 };');

      nativeRuntime.clearWebViewRuntimeCache();
      expect(nativeRuntime.getCachedMermaidRuntime()).toBeNull();
      expect(nativeRuntime.getCachedDrawioRuntime()).toBeNull();
      expect(nativeRuntime.getCachedPdfRuntime()).toBeNull();
      expect(nativeRuntime.getCachedModelViewerRuntime()).toBeNull();

      let resolvePending!: (value: string) => void;
      let markGunzipEntered!: () => void;
      const gunzipEntered = new Promise<void>((resolve) => { markGunzipEntered = resolve; });
      nativeLoaderMocks.gunzip.mockImplementationOnce(
        () => new Promise<string>((resolve) => {
          resolvePending = resolve;
          markGunzipEntered();
        }),
      );
      const inFlightFirst = nativeRuntime.loadMermaidRuntime();
      await gunzipEntered;
      nativeRuntime.clearWebViewRuntimeCache();
      const inFlightSecond = nativeRuntime.loadMermaidRuntime();
      resolvePending('window.mermaid = { v: 2 };');

      const [first, second] = await Promise.all([inFlightFirst, inFlightSecond]);
      expect(first).toBe('window.mermaid = { v: 2 };');
      expect(second).toBe(first);
      expect(nativeLoaderMocks.gunzip).toHaveBeenCalledTimes(5);
      expect(nativeRuntime.getCachedMermaidRuntime()).toBe('window.mermaid = { v: 2 };');
    } finally {
      if (previousExtension) cgzExtensions['.cgz'] = previousExtension;
      else delete cgzExtensions['.cgz'];
    }
  });
});
