import { CHAT_ATTACHMENT_IPC, IMAGE_CACHE_IPC } from './attachmentIngress.js';
import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const WALLPAPER_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const WALLPAPER_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
export const WALLPAPER_IMAGE_BASE64_LIMIT = 4 * Math.ceil(WALLPAPER_IMAGE_MAX_BYTES / 3);
export const WALLPAPER_VIDEO_BASE64_LIMIT = 4 * Math.ceil(WALLPAPER_VIDEO_MAX_BYTES / 3);
export const WALLPAPER_IMPORT_BODY_LIMIT = WALLPAPER_VIDEO_BASE64_LIMIT + WALLPAPER_IMAGE_BASE64_LIMIT + 65_536;
export const WALLPAPER_UPLOAD_CHANNELS = ['appearance-settings:import-wallpaper', 'appearance-settings:select-theme', 'companion-wallpapers:import-wallpaper'] as const;

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const urls = { type: 'array', items: text, maxItems: 1000 } as const;
const hashes = { type: 'array', items: { ...text, maxLength: 64 }, maxItems: 10_000 } as const;
const removal = object({ deleted: number, freedBytes: number, skipped: number });
const windowScope = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer', documentScope: 'connection',
} as const;

const write = { ...windowScope, access: 'write' } as const;
const key = { ...text, nonBlank: true, maxLength: 256 } as const;
const optionalNumber = { ...number, optional: true, nullable: true } as const;
const optionalText = { ...text, optional: true } as const;
const optionalResource = { type: 'json', optional: true } as const;
const wallpaperMedia = object({ data: { ...text, nonBlank: true, maxLength: WALLPAPER_VIDEO_BASE64_LIMIT }, mimeType: { ...text, enum: ['image/webp', 'video/mp4'] } });
const wallpaperImageMedia = object({ data: { ...text, nonBlank: true, maxLength: WALLPAPER_IMAGE_BASE64_LIMIT }, mimeType: { ...text, enum: ['image/webp'] } });
const themeSelection = { ...object({ defaults: optionalResource, wallpaper: { ...wallpaperMedia, optional: true }, fallbackWallpaper: { ...wallpaperImageMedia, optional: true } }), nullable: true } as const;
const resetFields = { type: 'array', maxItems: 32, items: { ...text, nonBlank: true, maxLength: 64 } } as const;
const wallpaper = {
  wallpaperOverlay: { ...number, optional: true }, wallpaperVisibility: optionalNumber,
  desktopVisibility: optionalNumber, wallpaperBlur: optionalNumber,
  wallpaperMotion: { ...text, enum: ['static', 'dynamic'], optional: true },
} as const;
const patch = object({ ...wallpaper, wallpaperId: { ...optionalText, nullable: true } });
const entries = { type: 'record', maxEntries: 256, maxKeyLength: 256,
  values: object({ ...wallpaper, wallpaperId: optionalText, customWallpaperUrl: optionalText }) } as const;
const appearance = object({
  ...wallpaper, wallpaperOverlay: number, wallpaperMotion: { ...text, enum: ['static', 'dynamic'] },
  wallpaperId: text, customWallpaperUrl: optionalText, customWallpaperFallbackUrl: optionalText,
  singleWallpaperUrlDuringPlaylist: optionalText, customizedKeys: { type: 'array', items: text, optional: true },
  density: number, motion: number, uiSize: number, codeSize: number, terminalSize: number, windowZoom: number,
  uiFamily: text, codeFamily: text, terminalFamily: text, appIcon: text,
  terminalFontResource: optionalResource, uiFontResource: optionalResource, codeFontResource: optionalResource,
  bodyFontResource: optionalResource, uiFontTraits: optionalResource, codeFontTraits: optionalResource,
  bodyFont: optionalResource, reading: optionalResource, contentStyle: optionalResource, themeColors: optionalResource,
});

export const WAVE4_MEDIA_IPC = [
  { ...write, timeoutMs: 120_000, channel: 'appearance-settings:import-wallpaper', params: [wallpaperMedia], result: appearance },
  { ...write, channel: 'appearance-settings:remove-wallpaper', params: [], result: appearance },
  { ...write, channel: 'appearance-settings:reset-fields', params: [resetFields], result: appearance },
  { ...write, timeoutMs: 120_000, channel: 'appearance-settings:select-theme', params: [themeSelection], result: appearance },
  ...CHAT_ATTACHMENT_IPC,
  {
    ...write, channel: 'cindy-media:chat-attachments-clear', awaitsAcceptedWork: 'write',
    params: [], result: object({ cleared: boolean }),
  },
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
  {
    ...write, channel: 'cindy-media:storage-cleanup', awaitsAcceptedWork: 'write', timeoutMs: 120_000,
    params: [object({
      draftUrls: urls, scope: { ...text, enum: ['remote-media'], optional: true }, zeroRefHashes: hashes, evictCacheHashes: hashes,
      deadDirNames: { type: 'array', items: { ...text, maxLength: 64 }, maxItems: 8 }, cleanTmpFiles: boolean,
    })],
    result: object({
      protectionComplete: { ...boolean, optional: true }, zeroRef: removal, cacheEvicted: removal,
      deadDirs: object({ removed: { type: 'array', items: text }, skipped: { type: 'array', items: text }, freedBytes: number }),
      tmpFilesRemoved: number, tmpFilesSkipped: number, freedBytes: number,
    }),
  },
  { ...write, channel: 'companion-wallpapers:delete-entry', params: [key], result: { type: 'void' } },
  { ...write, timeoutMs: 120_000, channel: 'companion-wallpapers:import-wallpaper', params: [key, wallpaperMedia], result: entries },
  { ...write, channel: 'companion-wallpapers:remove-wallpaper', params: [key], result: entries },
  { ...write, channel: 'companion-wallpapers:reset', params: [key], result: entries },
  { ...write, channel: 'companion-wallpapers:set-patch', params: [key, patch], result: entries },
  ...IMAGE_CACHE_IPC,
] as const satisfies readonly HostIpcEntry[];
