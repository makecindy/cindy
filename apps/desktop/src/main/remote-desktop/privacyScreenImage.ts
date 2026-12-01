import { dialog, type BrowserWindow } from 'electron';

import { ingestClientWallpaper } from '../cindy-media/ingest';
import { withClientWallpaperLock } from '../cindy-media/clientWallpaperLock';
import { recycleClientWallpapers } from '../cindy-media/recycler';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';
import { throwIpcError } from '../utils/ipcValidate';
import { prepareWallpaperImage, recycleAppearanceWallpapers } from '../custom-wallpaper';
import { ensureWallpaperImage } from '../wallpaper-video';
import { readReferencedClientWallpaperUrls } from '../custom-wallpaper-settings';
import {
  readWindowBehaviorSettings,
  writePrivacyScreenCustomImage,
  writePrivacyScreenImage,
} from '../window-behavior-settings-store';
import {
  formatPrivacyScreenImage,
  normalizePrivacyScreenImageUrl,
  type PrivacyScreenImage,
} from '../../shared/awayGuard';
import { createLogger } from '../logger';

const log = createLogger('remote-desktop:privacy-image');
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * Native picker only: the renderer never supplies a path. The prepared WebP is kept in
 * the client wallpaper scope so the privacy partition can serve it from the same
 * verified, content-addressed media store (docs/product-rules/privacy-screen.md).
 */
export async function importPrivacyScreenImage(parent: BrowserWindow): Promise<void> {
  const selected = await dialog.showOpenDialog(parent, {
    properties: ['openFile'],
    filters: [{ name: 'PNG / JPEG / WebP', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
  });
  if (selected.canceled || !selected.filePaths[0]) return;
  const bytes = await readBoundedFileNoFollow(selected.filePaths[0], MAX_IMAGE_BYTES, {
    nonBlocking: true,
  }).catch(() => {
    throwIpcError('INVALID_PARAMS', 'Choose a local image up to 20 MB');
  });
  if (!bytes) throwIpcError('INVALID_PARAMS', 'Choose a local image up to 20 MB');
  const prepared = await prepareWallpaperImage(bytes);
  await withClientWallpaperLock(async () => {
    const media = await ingestClientWallpaper({ buffer: prepared, mimeType: 'image/webp' });
    try {
      await writePrivacyScreenCustomImage(media.url);
    } catch (error) {
      // The bytes are already in the media store; release them before surfacing the write failure.
      try {
        await recycleClientWallpapers(readReferencedClientWallpaperUrls(), '.webp');
      } catch {
        log.warn('Unused privacy screen image cleanup deferred');
      }
      throw error;
    }
  });
  log.info('privacy screen custom image imported');
  await recycleAppearanceWallpapers();
}

/** Presets must already be usable media; a failed download is reported, never replaced. */
export async function setPrivacyScreenImage(image: PrivacyScreenImage): Promise<void> {
  const settings = readWindowBehaviorSettings();
  if (image.kind === 'custom') {
    const url = normalizePrivacyScreenImageUrl(settings.privacyScreenCustomImageUrl);
    if (!url) throwIpcError('INVALID_PARAMS', 'Choose an image first');
    await writePrivacyScreenImage(image, url);
  } else if (image.kind === 'wallpaper') {
    const url = await ensureWallpaperImage(image.id);
    if (!url) throwIpcError('INVALID_PARAMS', 'Wallpaper image unavailable');
    await writePrivacyScreenImage(image, url);
  } else {
    await writePrivacyScreenImage(image, '');
  }
  log.info('privacy screen image set', { image: formatPrivacyScreenImage(image) });
  await recycleAppearanceWallpapers();
}
