import fs from 'node:fs';

import { readWindowBehaviorSettings } from '../window-behavior-settings-store';
import {
  parseClientWallpaperUrl,
  resolveHashRef,
} from '../cindy-media/blobStore.desktop';

/** Cover artwork chosen in Settings → General → While away; empty keeps the default. */
export function privacyScreenBackgroundUrl(): string {
  const url = readWindowBehaviorSettings().privacyScreenImageUrl;
  const parsed = parseClientWallpaperUrl(url);
  if (parsed?.ext !== '.webp') return '';
  try {
    // A deleted or replaced media file must show the bundled cover, never a black page.
    return fs
      .lstatSync(resolveHashRef(parsed.hash, parsed.ext, 'client-wallpaper').absPath)
      .isFile()
      ? url
      : '';
  } catch {
    return '';
  }
}
