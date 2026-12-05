import { describe, expect, it } from 'vitest';
import {
  UPLOAD_IMAGE_HARD_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_LONG_EDGE,
  UPLOAD_IMAGE_MAX_PIXELS,
  UPLOAD_IMAGE_MIN_SHORT_EDGE,
  planUploadImageResize,
} from '../uploadImageResize.js';

describe('planUploadImageResize', () => {
  it.each([
    ['尺寸未知', null, null],
    ['缺宽', null, 4000],
    ['缺高', 4000, 0],
    ['非法负值', -100, 3000],
    ['NaN', Number.NaN, 3000],
    ['未超长边', 1200, 900],
    ['恰好等于长边上限', UPLOAD_IMAGE_MAX_LONG_EDGE, 1536],
    ['窄长图且总像素与单边均未超限（不放大、不压缩短边）', 720, 12000],
    ['恰好等于短边下限与总像素上限边界', UPLOAD_IMAGE_MIN_SHORT_EDGE, 15000],
  ] as const)('无需缩放时返回 null：%s', (_label, width, height) => {
    expect(planUploadImageResize(width, height)).toBeNull();
  });

  it.each([
    ['4:3 拍照横图', 4032, 3024, { width: 2048, height: 1536, longEdge: 2048 }],
    ['3:4 拍照竖图', 3024, 4032, { width: 1536, height: 2048, longEdge: 2048 }],
    ['16:9 横图', 4000, 2250, { width: 2048, height: 1152, longEdge: 2048 }],
    ['iPhone 单屏截图', 1179, 2556, { width: 945, height: 2048, longEdge: 2048 }],
    ['Android 20:9 单屏截图', 1080, 2400, { width: 922, height: 2048, longEdge: 2048 }],
    ['21:9 宽屏截图', 3840, 1600, { width: 2048, height: 853, longEdge: 2048 }],
    ['方图', 3000, 3000, { width: 2048, height: 2048, longEdge: 2048 }],
  ] as const)('普通比例图片保持原长边 2048 缩图：%s', (_label, width, height, expected) => {
    expect(planUploadImageResize(width, height)).toEqual(expected);
  });

  it.each([
    ['1080×5000 两屏长截图保留短边 800', 1080, 5000, { width: 800, height: 3704, longEdge: 3704 }],
    ['1080×10000 四屏长截图保留短边 800', 1080, 10000, { width: 800, height: 7407, longEdge: 7407 }],
    ['1080×20000 反馈复现长截图保留短边 800', 1080, 20000, { width: 800, height: 14815, longEdge: 14815 }],
    ['20000×1080 宽幅全景对称保留短边 800', 20000, 1080, { width: 14815, height: 800, longEdge: 14815 }],
    ['2560×20000 高清网页长截图压到短边 800', 2560, 20000, { width: 800, height: 6250, longEdge: 6250 }],
  ] as const)('长图 / 全景保住短边下限以保证文字可读：%s', (_label, width, height, expected) => {
    const target = planUploadImageResize(width, height);
    expect(target).toEqual(expected);
    expect(Math.min(target!.width, target!.height)).toBeGreaterThanOrEqual(UPLOAD_IMAGE_MIN_SHORT_EDGE);
    expect(target!.width * target!.height).toBeLessThanOrEqual(UPLOAD_IMAGE_MAX_PIXELS);
  });

  it('超长图触及总像素上限时按 12MP 等比收敛，触及单边硬上限时不超过 16384', () => {
    // unit 回归：20:1 旧规划返回 775×15492，连续缩放虽满足预算，整数产物却会超限。
    const twentyToOne = planUploadImageResize(1080, 21600)!;
    expect(twentyToOne.width * twentyToOne.height).toBeLessThanOrEqual(UPLOAD_IMAGE_MAX_PIXELS);
    expect(twentyToOne.width).toBeGreaterThanOrEqual(770);
    expect(twentyToOne.longEdge).toBeLessThanOrEqual(UPLOAD_IMAGE_HARD_MAX_LONG_EDGE);

    // 1080×50000 (46:1): 触及 16384 单边硬上限
    const extreme = planUploadImageResize(1080, 50000);
    expect(extreme).toEqual({ width: 354, height: UPLOAD_IMAGE_HARD_MAX_LONG_EDGE, longEdge: UPLOAD_IMAGE_HARD_MAX_LONG_EDGE });
    expect(extreme!.width * extreme!.height).toBeLessThanOrEqual(UPLOAD_IMAGE_MAX_PIXELS);

    // 720×30000 (窄图但总像素 21.6MP > 12MP 且长边 > 16384): 仍受上限收敛
    const narrowExtreme = planUploadImageResize(720, 30000);
    expect(narrowExtreme).toEqual({ width: 393, height: UPLOAD_IMAGE_HARD_MAX_LONG_EDGE, longEdge: UPLOAD_IMAGE_HARD_MAX_LONG_EDGE });
  });

  it('自定义像素预算也约束长边未超常规上限的图片', () => {
    // unit 回归：旧规划仅检查长边，100×100 在 2500 像素预算下直接返回 null。
    expect(planUploadImageResize(100, 100, { maxPixels: 2500 }))
      .toEqual({ width: 50, height: 50, longEdge: 50 });
  });
});
