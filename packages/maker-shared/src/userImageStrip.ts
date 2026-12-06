/**
 * 用户消息附图条的几何（Desktop `UserMessage` 与 Mobile `AttachmentStrip` 共用）。
 *
 * 同一条消息里的图片排成一行等高磁贴：行高只看张数，加载前、加载中、加载后不变，
 * 所以图片到达时不会把下方气泡和聊天流顶跳；只有磁贴宽度随图片比例变化。
 * 单位在 Desktop 是 CSS px，在 Mobile 是 pt。
 */

/** 1 张 / 2 张 / 3 张及以上的磁贴高度：图越少，每张越大。 */
export const USER_IMAGE_TILE_HEIGHTS = { one: 176, two: 132, many: 104 } as const;

/** 磁贴宽高比的夹紧区间：更窄的长图从顶部裁，更宽的横幅从两侧裁。 */
export const USER_IMAGE_TILE_MIN_RATIO = 0.7;
export const USER_IMAGE_TILE_MAX_RATIO = 2.4;

/** 尚未拿到图片尺寸时磁贴的宽高比。 */
export const USER_IMAGE_TILE_DEFAULT_RATIO = 4 / 3;

/** 放大超过这个倍数小图就会糊，改为在底色框里按原始尺寸居中。 */
const MAX_UPSCALE = 1.5;

/** 拥挤时每张磁贴最多让出四分之一宽度，再挤才横向滚动。 */
export const USER_IMAGE_TILE_MIN_WIDTH_FACTOR = 0.75;

/** 磁贴之间的间距。 */
export const USER_IMAGE_TILE_GAP = 6;

export interface UserImageNaturalSize {
  width: number;
  height: number;
}

export interface UserImageTileGeometry {
  /** 磁贴宽度（已取整）。 */
  width: number;
  /** 磁贴高度，等于传入的行高。 */
  height: number;
  /** `cover` 铺满磁贴；`natural` 在底色框里按原始尺寸居中（不放大）。 */
  fit: 'cover' | 'natural';
  /** 被裁的高窄图保留顶部（截图的导航与标题在上面）；其余居中裁。 */
  anchor: 'top' | 'center';
  /** `natural` 时图片自身的显示尺寸（不超过磁贴）；`cover` 时等于磁贴尺寸。 */
  imageWidth: number;
  imageHeight: number;
}

/** 这一条消息里图片磁贴的统一高度。 */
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

/**
 * 按图片自然尺寸算出磁贴形状、填充方式与裁切锚点。
 * 尺寸未知（未加载 / 无效）时按默认比例占位，铺满居中。
 */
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
  // 「小」要求两边都小：长截图的缩略预览虽然窄，长边仍够长，照常裁切而不当成图标。
  const small = Math.max(size.width, size.height) <= Math.max(coverWidth, height) * MAX_UPSCALE;
  if (small && upscale > MAX_UPSCALE) {
    // 小图的框至少是方的，图标不会只剩一条窄缝；图本身只缩不放。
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

/** 拥挤时磁贴可以收窄到的最小宽度。 */
export function userImageTileMinWidth(width: number, height: number): number {
  return Math.round(Math.max(height * USER_IMAGE_TILE_MIN_RATIO, width * USER_IMAGE_TILE_MIN_WIDTH_FACTOR));
}
