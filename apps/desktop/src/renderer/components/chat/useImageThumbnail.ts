import { useLayoutEffect, useState, type RefObject } from 'react';
import { containImageSize, type ImageDimensions } from './imageDisplaySize';

export function fitThumbnail(
  thumbnail: ImageDimensions,
  original: ImageDimensions | null,
  maxWidth: number,
  maxHeight: number,
): ImageDimensions | null {
  return containImageSize(original ?? thumbnail, maxWidth, maxHeight);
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
