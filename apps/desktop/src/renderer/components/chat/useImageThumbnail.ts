import { useLayoutEffect, useState, type RefObject } from 'react';
import { COMPOSER_IMAGE_PREVIEW_LONG_EDGE } from '../../../shared/composerImagePreview';
import { containImageSize, type ImageDimensions } from './imageDisplaySize';

export function fitThumbnail(
  thumbnail: ImageDimensions,
  original: ImageDimensions | null,
  maxWidth: number,
  maxHeight: number,
): ImageDimensions | null {
  if (original) return containImageSize(original, maxWidth, maxHeight);
  const downscaled = Math.max(thumbnail.width, thumbnail.height) >= COMPOSER_IMAGE_PREVIEW_LONG_EDGE;
  const grow = downscaled
    ? Math.max(1, maxWidth / thumbnail.width, maxHeight / thumbnail.height)
    : 1;
  return containImageSize(
    { width: thumbnail.width * grow, height: thumbnail.height * grow },
    maxWidth,
    maxHeight,
  );
}

export function useImageThumbnail(
  src: string,
  thumbnailUrl: string | undefined,
  fullImage: RefObject<HTMLImageElement | null>,
) {
  const [pendingSrc, setPendingSrc] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ url: string; size: ImageDimensions } | null>(null);

  useLayoutEffect(() => {
    const image = fullImage.current;
    const ready = Boolean(image?.getAttribute('src') && image.complete && image.naturalWidth > 0);
    setPendingSrc(ready ? null : src);
  }, [src, fullImage]);

  const url = pendingSrc === src ? thumbnailUrl : undefined;
  const size = url !== undefined && loaded?.url === url ? loaded.size : null;

  function onThumbnailLoad(image: HTMLImageElement) {
    if (url === undefined || image.naturalWidth <= 0 || image.naturalHeight <= 0) return;
    setLoaded({ url, size: { width: image.naturalWidth, height: image.naturalHeight } });
  }

  function onFullImageLoad(image: HTMLImageElement) {
    const reveal = () => setPendingSrc((current) => (current === src ? null : current));
    if (size && typeof image.decode === 'function') void image.decode().then(reveal, reveal);
    else reveal();
  }

  return { url, size, onThumbnailLoad, onFullImageLoad };
}
