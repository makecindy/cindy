import { nativeImage, type NativeImage } from 'electron';

import { createVideoCoverLoader } from './videoCover.js';

const COVER_SIZE = { width: 256, height: 256 };
const COVER_QUALITY = 80;

function isMacFileTypeIcon(image: NativeImage): boolean {
  return process.platform === 'darwin' && image.toBitmap()[3] !== 255;
}

export const loadVideoCover = createVideoCoverLoader(async (absPath) => {
  const image = await nativeImage.createThumbnailFromPath(absPath, COVER_SIZE);
  return image.isEmpty() || isMacFileTypeIcon(image) ? null : image.toJPEG(COVER_QUALITY);
});
