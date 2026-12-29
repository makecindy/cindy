import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import type { MobilePdfRuntime } from './webviewRuntimeAssets.types';

export type { MobilePdfRuntime } from './webviewRuntimeAssets.types';

let cachedMermaid: string | null = null;
let cachedDrawio: string | null = null;
let cachedPdf: MobilePdfRuntime | null = null;
let cachedModelViewer: string | null = null;
let cachedRecap: string | null = null;

function readCompressedRuntimeSync(filename: string): string {
  const filePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../assets/webview-runtimes',
    filename,
  );
  return gunzipSync(readFileSync(filePath)).toString('utf8');
}

export function getCachedMermaidRuntime(): string | null {
  if (cachedMermaid === null) {
    cachedMermaid = readCompressedRuntimeSync('mermaid.cgz');
  }
  return cachedMermaid;
}

export async function loadMermaidRuntime(): Promise<string> {
  return getCachedMermaidRuntime() ?? '';
}

export function getCachedDrawioRuntime(): string | null {
  if (cachedDrawio === null) {
    cachedDrawio = readCompressedRuntimeSync('drawio.cgz');
  }
  return cachedDrawio;
}

export async function loadDrawioRuntime(): Promise<string> {
  return getCachedDrawioRuntime() ?? '';
}

export function getCachedPdfRuntime(): MobilePdfRuntime | null {
  if (cachedPdf === null) {
    cachedPdf = JSON.parse(readCompressedRuntimeSync('pdf.cgz')) as MobilePdfRuntime;
  }
  return cachedPdf;
}

export async function loadPdfRuntime(): Promise<MobilePdfRuntime> {
  return getCachedPdfRuntime()!;
}

export function getCachedModelViewerRuntime(): string | null {
  if (cachedModelViewer === null) {
    cachedModelViewer = readCompressedRuntimeSync('model-viewer.cgz');
  }
  return cachedModelViewer;
}

export async function loadModelViewerRuntime(): Promise<string> {
  return getCachedModelViewerRuntime() ?? '';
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
}

export async function loadRecapRuntime(): Promise<string> {
  cachedRecap ??= readCompressedRuntimeSync('year-recap.cgz');
  return cachedRecap;
}
