import type { HostIpcEntry } from '../hostIpcRegistry.js';

const ensure = {
  contractVersion: 1,
  audience: ['local'],
  nativeOnly: true,
  sender: 'trusted-app-renderer',
  documentScope: 'connection',
  access: 'write',
  awaitsAcceptedWork: true,
  timeoutMs: 150_000,
  params: [{ type: 'string', nonBlank: true, maxLength: 256 }],
  result: { type: 'string', nullable: true },
} as const;

export const WAVE4_WALLPAPER_IPC = [
  { ...ensure, channel: 'appearance-settings:ensure-wallpaper-image' },
  { ...ensure, channel: 'appearance-settings:ensure-wallpaper-video' },
] as const satisfies readonly HostIpcEntry[];
