import { describe, expect, it } from 'vitest';
import {
  USER_IMAGE_TILE_DEFAULT_RATIO,
  USER_IMAGE_TILE_MAX_RATIO,
  USER_IMAGE_TILE_MIN_RATIO,
  resolveUserImageTileGeometry,
  userImageTileHeight,
  userImageTileMinWidth,
} from '../userImageStrip';

// 用户附图条（Desktop UserMessage / Mobile AttachmentStrip 共用）：一行等高、按张数定高、
// 比例夹在 0.7–2.4、长图顶裁、横幅居中裁、小图不放大。此前没有任何测试约束附图排版。
describe('userImageTileHeight', () => {
  it.each([
    [0, 176],
    [1, 176],
    [2, 132],
    [3, 104],
    [5, 104],
    [12, 104],
  ])('%i image(s) share a %ipx row', (count, height) => {
    expect(userImageTileHeight(count)).toBe(height);
  });
});

describe('resolveUserImageTileGeometry', () => {
  it('holds the default shape before the image reports a size, so the row never changes height', () => {
    for (const size of [null, undefined, { width: 0, height: 100 }, { width: 100, height: -1 }, { width: Number.NaN, height: 10 }]) {
      const geometry = resolveUserImageTileGeometry(size, 104);
      expect(geometry).toEqual({
        width: Math.round(104 * USER_IMAGE_TILE_DEFAULT_RATIO),
        height: 104,
        fit: 'cover',
        anchor: 'center',
        imageWidth: Math.round(104 * USER_IMAGE_TILE_DEFAULT_RATIO),
        imageHeight: 104,
      });
    }
  });

  it('keeps every tile in a row at the row height whatever the image shape', () => {
    const sizes = [
      { width: 64, height: 64 },
      { width: 780, height: 1688 },
      { width: 1600, height: 300 },
      { width: 1920, height: 1080 },
      { width: 300, height: 40 },
    ];
    for (const tileHeight of [176, 132, 104]) {
      for (const size of sizes) expect(resolveUserImageTileGeometry(size, tileHeight).height).toBe(tileHeight);
    }
  });

  it('crops a phone screenshot from the top at the narrowest ratio', () => {
    const geometry = resolveUserImageTileGeometry({ width: 780, height: 1688 }, 104);
    expect(geometry.fit).toBe('cover');
    expect(geometry.anchor).toBe('top');
    expect(geometry.width).toBe(Math.round(104 * USER_IMAGE_TILE_MIN_RATIO));
  });

  it('crops a banner from the sides at the widest ratio instead of stretching the row', () => {
    const geometry = resolveUserImageTileGeometry({ width: 1600, height: 300 }, 132);
    expect(geometry).toMatchObject({ fit: 'cover', anchor: 'center', width: Math.round(132 * USER_IMAGE_TILE_MAX_RATIO) });
  });

  it('follows the image ratio inside the clamp', () => {
    expect(resolveUserImageTileGeometry({ width: 1920, height: 1080 }, 176)).toMatchObject({
      fit: 'cover', anchor: 'center', width: Math.round(176 * (1920 / 1080)),
    });
    // 0.7 本身不裁顶：刚好在区间内的图完整显示。
    expect(resolveUserImageTileGeometry({ width: 700, height: 1000 }, 176).anchor).toBe('center');
  });

  it('shows a small icon at its own size in a square well instead of enlarging it', () => {
    const geometry = resolveUserImageTileGeometry({ width: 64, height: 64 }, 176);
    expect(geometry).toEqual({ width: 176, height: 176, fit: 'natural', anchor: 'center', imageWidth: 64, imageHeight: 64 });
  });

  it('shrinks a small strip that is wider than its well, never enlarging it', () => {
    const geometry = resolveUserImageTileGeometry({ width: 300, height: 40 }, 104);
    expect(geometry.fit).toBe('natural');
    expect(geometry.width).toBe(Math.round(104 * USER_IMAGE_TILE_MAX_RATIO));
    expect(geometry.imageWidth).toBeLessThanOrEqual(geometry.width);
    expect(geometry.imageHeight).toBeLessThanOrEqual(40);
    expect(geometry.imageWidth / geometry.imageHeight).toBeCloseTo(300 / 40, 0);
  });

  it('crops a scaled-down preview of a long screenshot rather than treating it as an icon', () => {
    const geometry = resolveUserImageTileGeometry({ width: 64, height: 1024 }, 104);
    expect(geometry).toMatchObject({ fit: 'cover', anchor: 'top' });
  });

  it('fills the tile with a modestly smaller photo instead of boxing it', () => {
    expect(resolveUserImageTileGeometry({ width: 200, height: 150 }, 176).fit).toBe('cover');
  });

  it('falls back to the many-image height for an invalid row height', () => {
    expect(resolveUserImageTileGeometry(null, 0).height).toBe(104);
  });
});

describe('userImageTileMinWidth', () => {
  it('lets a crowded tile give up at most a quarter of its width', () => {
    expect(userImageTileMinWidth(200, 104)).toBe(150);
    expect(userImageTileMinWidth(73, 104)).toBe(73);
  });
});
