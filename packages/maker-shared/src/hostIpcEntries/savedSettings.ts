import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const number = { type: 'number' } as const;
const maybeText = { ...text, nullable: true } as const;
const optionalNumber = { ...number, optional: true, nullable: true } as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const android = object({ defaultDeviceSerial: maybeText, adbPathOverride: maybeText });
const wallpaper = object({
  wallpaperId: { ...text, optional: true }, wallpaperMotion: { ...text, enum: ['static', 'dynamic'], optional: true },
  wallpaperOverlay: { ...number, optional: true }, wallpaperVisibility: optionalNumber,
  desktopVisibility: optionalNumber, wallpaperBlur: optionalNumber, customWallpaperUrl: { ...text, optional: true },
});
const read = { contractVersion: 1, nativeOnly: true, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [] } as const;

export const SAVED_SETTINGS_IPC = [
  { ...read, channel: 'companion-wallpapers:get', result: { type: 'record', maxEntries: 256, values: wallpaper } },
  { ...read, channel: 'maker:android:get-config', result: object({
    value: android, defaults: android, isCustomized: bool, customizedKeys: { type: 'array', items: text },
  }) },
  { ...read, channel: 'maker:lsp-mode:get', result: object({ enabled: bool }) },
  { ...read, channel: 'provider-share:read-received-notes',
    params: [object({ dataOwnerId: text, ownerGeneration: { ...number, integer: true } })],
    result: { type: 'record', values: { ...text, maxLength: 80 }, maxKeyLength: 128 } },
  { ...read, channel: 'wechatBot:get-channel-settings', result: object({
    version: { ...number, integer: true }, workingDir: maybeText, companionBotId: { ...text, optional: true }, workingDirAvailable: bool,
  }) },
  { ...read, channel: 'wechatBot:get-channel-settings:v2', result: object({
    version: { ...number, integer: true }, workingDir: maybeText, companionBotId: { ...text, optional: true },
    syncDesktopReplies: { ...bool, optional: true }, longTaskProcessingNotice: { ...bool, optional: true }, workingDirAvailable: bool,
  }) },
] as const satisfies readonly HostIpcEntry[];
