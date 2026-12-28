import { Asset } from 'expo-asset';
import { ungzip } from 'pako';
import type { MobilePdfRuntime } from './webviewRuntimeAssets.types';

export type { MobilePdfRuntime } from './webviewRuntimeAssets.types';

let cachedMermaid: string | null = null;
let pendingMermaid: Promise<string> | null = null;

let cachedDrawio: string | null = null;
let pendingDrawio: Promise<string> | null = null;

let cachedPdf: MobilePdfRuntime | null = null;
let pendingPdf: Promise<MobilePdfRuntime> | null = null;

let cachedModelViewer: string | null = null;
let pendingModelViewer: Promise<string> | null = null;

let cachedRecap: string | null = null;
let pendingRecap: Promise<string> | null = null;

async function fetchCompressedAssetText(assetModule: number | string): Promise<string> {
  const asset = Asset.fromModule(assetModule);
  await asset.downloadAsync();
  const uri = asset.localUri ?? asset.uri;
  if (!uri) {
    throw new Error('Failed to resolve bundled WebView runtime asset URI');
  }
  const response = await fetch(uri);
  if (!response.ok) {
    throw new Error(`Failed to fetch WebView runtime asset: ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return ungzip(bytes, { to: 'string' });
}

export function getCachedMermaidRuntime(): string | null {
  return cachedMermaid;
}

export async function loadMermaidRuntime(): Promise<string> {
  if (cachedMermaid !== null) return cachedMermaid;
  if (!pendingMermaid) {
    const assetModule = require('../../assets/webview-runtimes/mermaid.cgz') as number | string;
    pendingMermaid = fetchCompressedAssetText(assetModule)
      .then((text) => {
        cachedMermaid = text;
        return text;
      })
      .finally(() => {
        pendingMermaid = null;
      });
  }
  return pendingMermaid;
}

export function getCachedDrawioRuntime(): string | null {
  return cachedDrawio;
}

export async function loadDrawioRuntime(): Promise<string> {
  if (cachedDrawio !== null) return cachedDrawio;
  if (!pendingDrawio) {
    const assetModule = require('../../assets/webview-runtimes/drawio.cgz') as number | string;
    pendingDrawio = fetchCompressedAssetText(assetModule)
      .then((text) => {
        cachedDrawio = text;
        return text;
      })
      .finally(() => {
        pendingDrawio = null;
      });
  }
  return pendingDrawio;
}

export function getCachedPdfRuntime(): MobilePdfRuntime | null {
  return cachedPdf;
}

export async function loadPdfRuntime(): Promise<MobilePdfRuntime> {
  if (cachedPdf !== null) return cachedPdf;
  if (!pendingPdf) {
    const assetModule = require('../../assets/webview-runtimes/pdf.cgz') as number | string;
    pendingPdf = fetchCompressedAssetText(assetModule)
      .then((text) => {
        const parsed = JSON.parse(text) as MobilePdfRuntime;
        cachedPdf = parsed;
        return parsed;
      })
      .finally(() => {
        pendingPdf = null;
      });
  }
  return pendingPdf;
}

export function getCachedModelViewerRuntime(): string | null {
  return cachedModelViewer;
}

export async function loadModelViewerRuntime(): Promise<string> {
  if (cachedModelViewer !== null) return cachedModelViewer;
  if (!pendingModelViewer) {
    const assetModule = require('../../assets/webview-runtimes/model-viewer.cgz') as number | string;
    pendingModelViewer = fetchCompressedAssetText(assetModule)
      .then((text) => {
        cachedModelViewer = text;
        return text;
      })
      .finally(() => {
        pendingModelViewer = null;
      });
  }
  return pendingModelViewer;
}

export function clearWebViewRuntimeCache(): void {
  cachedMermaid = null;
  cachedDrawio = null;
  cachedPdf = null;
  cachedModelViewer = null;
  cachedRecap = null;
}

export function resetWebViewRuntimeCacheForTests(): void {
  clearWebViewRuntimeCache();
  pendingMermaid = null;
  pendingDrawio = null;
  pendingPdf = null;
  pendingModelViewer = null;
  pendingRecap = null;
}

export async function loadRecapRuntime(): Promise<string> {
  if (cachedRecap !== null) return cachedRecap;
  if (!pendingRecap) {
    pendingRecap = fetchCompressedAssetText(require('../../assets/webview-runtimes/year-recap.cgz'))
      .then((text) => {
        cachedRecap = text;
        return text;
      })
      .finally(() => {
        pendingRecap = null;
      });
  }
  return pendingRecap;
}
