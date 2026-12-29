import { Asset } from 'expo-asset';
import { File } from 'expo-file-system';
import { gunzipBase64OffThread } from '@/utils/gunzipOffThread';
import type { MobilePdfRuntime } from './webviewRuntimeAssets.types';

export type { MobilePdfRuntime } from './webviewRuntimeAssets.types';

const MAX_MERMAID_RUNTIME_CHARS = 12 * 1024 * 1024;
const MAX_DRAWIO_RUNTIME_CHARS = 12 * 1024 * 1024;
const MAX_PDF_RUNTIME_CHARS = 16 * 1024 * 1024;
const MAX_MODEL_VIEWER_RUNTIME_CHARS = 8 * 1024 * 1024;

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

async function readCompressedAssetText(assetModule: number, maxChars: number): Promise<string> {
  const asset = Asset.fromModule(assetModule);
  await asset.downloadAsync();
  const uri = asset.localUri ?? asset.uri;
  if (!uri) {
    throw new Error('Failed to resolve bundled WebView runtime asset URI');
  }
  try {
    const base64 = await new File(uri).base64();
    return await gunzipBase64OffThread(base64, maxChars);
  } catch (error) {
    if (asset.downloaded && asset.uri) {
      asset.downloaded = false;
      asset.localUri = null;
    }
    throw error;
  }
}

export function getCachedMermaidRuntime(): string | null {
  return cachedMermaid;
}

export async function loadMermaidRuntime(): Promise<string> {
  if (cachedMermaid !== null) return cachedMermaid;
  if (!pendingMermaid) {
    const assetModule = require('../../assets/webview-runtimes/mermaid.cgz') as number;
    pendingMermaid = readCompressedAssetText(assetModule, MAX_MERMAID_RUNTIME_CHARS)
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
    const assetModule = require('../../assets/webview-runtimes/drawio.cgz') as number;
    pendingDrawio = readCompressedAssetText(assetModule, MAX_DRAWIO_RUNTIME_CHARS)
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
    const assetModule = require('../../assets/webview-runtimes/pdf.cgz') as number;
    pendingPdf = readCompressedAssetText(assetModule, MAX_PDF_RUNTIME_CHARS)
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
    const assetModule = require('../../assets/webview-runtimes/model-viewer.cgz') as number;
    pendingModelViewer = readCompressedAssetText(assetModule, MAX_MODEL_VIEWER_RUNTIME_CHARS)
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
    const assetModule = require('../../assets/webview-runtimes/year-recap.cgz') as number;
    pendingRecap = readCompressedAssetText(assetModule, 8 * 1024 * 1024)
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
