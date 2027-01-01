import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const directory = object({ bytes: number, fileCount: number });
const deadDirectory = object({ name: text, exists: boolean, bytes: number, fileCount: number, newestMtimeMs: number, eligible: boolean });
const samples = { type: 'array', items: text, maxItems: 5 } as const;

export const CINDY_MEDIA_IPC = [
  {
    channel: 'cindy-media:storage-reconcile',
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    access: 'read',
    params: [],
    result: object({
      success: boolean, error: { ...text, optional: true },
      orphanCount: number, orphanBytes: number, missingCount: number, strayCount: number, tmpFileCount: number,
      orphanSamples: samples, missingSamples: samples, orphanScanIncomplete: { ...boolean, optional: true },
    }),
  },
  {
    channel: 'cindy-media:storage-stats',
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    access: 'read',
    params: [],
    result: object({
      success: boolean, error: { ...text, optional: true },
      blobs: object({ totalCount: number, totalBytes: number, cacheCount: number, cacheBytes: number }),
      remoteMedia: { ...directory, optional: true },
      legacy: directory,
      fixedCaches: object({ legacyImages: directory, chatAttachments: directory }),
      deadDirs: { type: 'array', items: deadDirectory, maxItems: 3 },
    }),
  },
  {
    channel: 'image-cache:preview-size',
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    access: 'read',
    params: [object({ url: { ...text, nonBlank: true, maxLength: 4096 } })],
    result: object({ width: number, height: number }),
  },
  {
    channel: 'image-cache:read-base64',
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    access: 'read',
    params: [object({ url: { ...text, nonBlank: true, maxLength: 4096 } })],
    result: object({ base64: text, mimeType: text }),
  },
] as const satisfies readonly HostIpcEntry[];
