import { hostIpcPath, WALLPAPER_IMPORT_BODY_LIMIT, WALLPAPER_UPLOAD_CHANNELS } from '@cindy/maker-shared/host-ipc-registry';

const uploadPaths = new Set<string>(WALLPAPER_UPLOAD_CHANNELS.map(channel => hostIpcPath(channel)));

export function wallpaperUploadLimit(pathname: string, isTrustedNativeClient: () => boolean) {
  return uploadPaths.has(pathname) && isTrustedNativeClient() ? WALLPAPER_IMPORT_BODY_LIMIT : undefined;
}
