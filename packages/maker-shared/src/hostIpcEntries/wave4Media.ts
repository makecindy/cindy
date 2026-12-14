import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const urls = { type: 'array', items: text, maxItems: 1000 } as const;
const windowScope = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer', documentScope: 'connection',
} as const;

export const WAVE4_MEDIA_IPC = [
  {
    ...windowScope, channel: 'cindy-media:report-draft-urls', access: 'write', ipcKind: 'event',
    params: [urls], result: { type: 'void' },
  },
  {
    ...windowScope, channel: 'cindy-media:storage-scan', access: 'read',
    params: [object({ draftUrls: urls, scope: { ...text, enum: ['remote-media'], optional: true } })],
    result: object({
      success: boolean, error: { ...text, optional: true }, protectionComplete: { ...boolean, optional: true },
      zeroRef: object({ count: number, bytes: number, hashes: { type: 'array', items: text }, protectedCount: number }),
      cache: object({
        totalBytes: number, count: number, limitBytes: number, excessBytes: number,
        evictable: { type: 'array', items: object({ hash: text, ext: text, bytes: number }) },
      }),
      tmpFileCount: number,
      deadDirs: { type: 'array', maxItems: 3, items: object({
        name: text, exists: boolean, bytes: number, fileCount: number, newestMtimeMs: number, eligible: boolean,
      }) },
    }),
  },
] as const satisfies readonly HostIpcEntry[];
