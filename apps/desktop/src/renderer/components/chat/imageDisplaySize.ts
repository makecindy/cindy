export interface ImageDimensions {
  width: number;
  height: number;
}

export function containImageSize(
  natural: ImageDimensions,
  maxWidth: number,
  maxHeight: number,
): ImageDimensions | null {
  if (
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    !Number.isFinite(maxWidth) ||
    !Number.isFinite(maxHeight) ||
    natural.width <= 0 ||
    natural.height <= 0 ||
    maxWidth <= 0 ||
    maxHeight <= 0
  ) {
    return null;
  }

  const scale = Math.min(1, maxWidth / natural.width, maxHeight / natural.height);
  return {
    width: natural.width * scale,
    height: natural.height * scale,
  };
}
