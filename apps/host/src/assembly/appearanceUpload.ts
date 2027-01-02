import { hostIpcPath, WALLPAPER_IMPORT_BODY_LIMIT, WALLPAPER_UPLOAD_CHANNELS } from '@cindy/maker-shared/host-ipc-registry';

const uploadLimits = new Map<string, number>([
  ...WALLPAPER_UPLOAD_CHANNELS.map(channel => [hostIpcPath(channel), WALLPAPER_IMPORT_BODY_LIMIT] as const),
  [hostIpcPath('companion-import:import-grok-bot-text'), 33 * 1024 * 1024],
  [hostIpcPath('companion-import:start'), 4 * 1024 * 1024],
]);

export function desktopUploadLimit(pathname: string, isTrustedNativeClient: () => boolean) {
  const limit = uploadLimits.get(pathname);
  return limit !== undefined && isTrustedNativeClient() ? limit : undefined;
}
