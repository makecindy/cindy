export const USER_IMAGE_TILE_HEIGHTS = { one: 176, two: 132, many: 104 } as const;

export const USER_IMAGE_TILE_MIN_RATIO = 0.7;
export const USER_IMAGE_TILE_MAX_RATIO = 2.4;

export const USER_IMAGE_TILE_DEFAULT_RATIO = 4 / 3;

const MAX_UPSCALE = 1.5;

export const USER_IMAGE_TILE_MIN_WIDTH_FACTOR = 0.75;

export const USER_IMAGE_TILE_GAP = 6;

export interface UserImageNaturalSize {
  width: number;
  height: number;
}

export interface UserImageTileGeometry {
  width: number;
  height: number;
  fit: 'cover' | 'natural';
  anchor: 'top' | 'center';
  imageWidth: number;
  imageHeight: number;
}

export function userImageTileHeight(count: number): number {
  if (count <= 1) return USER_IMAGE_TILE_HEIGHTS.one;
  if (count === 2) return USER_IMAGE_TILE_HEIGHTS.two;
  return USER_IMAGE_TILE_HEIGHTS.many;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function validSize(size: UserImageNaturalSize | null | undefined): size is UserImageNaturalSize {
  return !!size && Number.isFinite(size.width) && Number.isFinite(size.height) && size.width > 0 && size.height > 0;
}

export function resolveUserImageTileGeometry(
  size: UserImageNaturalSize | null | undefined,
  tileHeight: number,
): UserImageTileGeometry {
  const height = tileHeight > 0 && Number.isFinite(tileHeight) ? tileHeight : USER_IMAGE_TILE_HEIGHTS.many;
  if (!validSize(size)) {
    const width = Math.round(height * USER_IMAGE_TILE_DEFAULT_RATIO);
    return { width, height, fit: 'cover', anchor: 'center', imageWidth: width, imageHeight: height };
  }
  const aspect = size.width / size.height;
  const ratio = clamp(aspect, USER_IMAGE_TILE_MIN_RATIO, USER_IMAGE_TILE_MAX_RATIO);
  const coverWidth = ratio * height;
  const upscale = Math.max(coverWidth / size.width, height / size.height);
  const small = Math.max(size.width, size.height) <= Math.max(coverWidth, height) * MAX_UPSCALE;
  if (small && upscale > MAX_UPSCALE) {
    const width = Math.round(clamp(aspect, 1, USER_IMAGE_TILE_MAX_RATIO) * height);
    const scale = Math.min(1, width / size.width, height / size.height);
    return {
      width,
      height,
      fit: 'natural',
      anchor: 'center',
      imageWidth: Math.max(1, Math.round(size.width * scale)),
      imageHeight: Math.max(1, Math.round(size.height * scale)),
    };
  }
  const width = Math.round(coverWidth);
  return {
    width,
    height,
    fit: 'cover',
    anchor: aspect < USER_IMAGE_TILE_MIN_RATIO ? 'top' : 'center',
    imageWidth: width,
    imageHeight: height,
  };
}

export function userImageTileMinWidth(width: number, height: number): number {
  return Math.round(Math.max(height * USER_IMAGE_TILE_MIN_RATIO, width * USER_IMAGE_TILE_MIN_WIDTH_FACTOR));
}
