import fs from 'node:fs';

import { readWindowBehaviorSettingsStrict } from '../window-behavior-settings-store';
import {
  parseClientWallpaperUrl,
  resolveHashRef,
} from '../cindy-media/blobStore.desktop';

export function privacyScreenBackgroundUrl(): string {
  let url: string;
  try {
    url = readWindowBehaviorSettingsStrict().privacyScreenImageUrl;
  } catch {
    return '';
  }
  const parsed = parseClientWallpaperUrl(url);
  if (parsed?.ext !== '.webp') return '';
  try {
    return fs
      .lstatSync(resolveHashRef(parsed.hash, parsed.ext, 'client-wallpaper').absPath)
      .isFile()
      ? url
      : '';
  } catch {
    return '';
  }
}
