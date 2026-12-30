export const LONG_IMAGE_RATIO = 3;
export const COMPOSER_IMAGE_PREVIEW_LONG_EDGE = 1024;

const PREVIEW_SUFFIX = '?composer-preview=1';
const PREVIEWABLE_BLOB = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|webp)$/;

export function composerImagePreviewUrl(source: string): string {
  return PREVIEWABLE_BLOB.test(source) ? source + PREVIEW_SUFFIX : source;
}

export function composerImagePreviewSource(url: string): string | null {
  if (!url.endsWith(PREVIEW_SUFFIX)) return null;
  const source = url.slice(0, -PREVIEW_SUFFIX.length);
  return PREVIEWABLE_BLOB.test(source) ? source : null;
}
