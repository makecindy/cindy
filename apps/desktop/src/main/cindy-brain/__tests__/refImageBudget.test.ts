import { describe, expect, it, vi } from 'vitest';

import {
  GHOST_FETCH_MEDIA_MAX_BYTES,
  GHOST_VIDEO_REF_IMAGE_MAX_TOTAL_BYTES_BY_REF_MODE,
} from '../../../shared/ghost.js';
import {
  assertRefImagesWithinBudget,
  readRefImagesWithinBudget,
} from '../refImageBudget.js';

const MB = 1024 * 1024;

function fakeStat(size: number, seen: string[] = []) {
  return async (p: string) => {
    seen.push(p);
    return size;
  };
}

describe('reference_image:总字节闸生效', () => {
  it('总量在预算内 → 放行', async () => {
    const paths = ['/a.png', '/b.png', '/c.png'];
    await expect(
      assertRefImagesWithinBudget(paths, 'reference_image', { statSize: fakeStat(5 * MB) }),
    ).resolves.toBeUndefined();
  });

  it('张数没超但总量超 → 拒(9 张小图与 2 张巨图是不同的失败面)', async () => {
    const paths = ['/big1.png', '/big2.png'];
    await expect(
      assertRefImagesWithinBudget(paths, 'reference_image', { statSize: fakeStat(80 * MB) }),
    ).rejects.toThrow(/参考图总大小 160\.0MB 超过单次上限 100\.0MB\(本次 2 张\)/);
  });

  it('恰好等于上限 → 放行(闸是 >,不是 >=)', async () => {
    const budget = GHOST_VIDEO_REF_IMAGE_MAX_TOTAL_BYTES_BY_REF_MODE.reference_image;
    expect(budget).not.toBeNull();
    await expect(
      assertRefImagesWithinBudget(['/exact.png'], 'reference_image', {
        statSize: fakeStat(budget as number),
      }),
    ).resolves.toBeUndefined();
  });

  it('空数组直接放行(文生视频没有参考图,不该被这道闸拦)', async () => {
    const statSize = vi.fn();
    await expect(
      assertRefImagesWithinBudget([], 'reference_image', { statSize: statSize as never }),
    ).resolves.toBeUndefined();
    expect(statSize).not.toHaveBeenCalled();
  });

  it('预算可注入(便于按型号收紧,不写死常量)', async () => {
    await expect(
      assertRefImagesWithinBudget(['/a.png'], 'reference_image', {
        statSize: fakeStat(10 * MB),
        maxTotalBytes: 8 * MB,
      }),
    ).rejects.toThrow(/超过单次上限 8\.0MB/);
  });
});

describe('first_and_last_frame:不设闸,存量行为原样', () => {
  it('该模式预算为 null(给它加任何有限预算都会收紧存量,改这里就在这炸)', () => {
    expect(GHOST_VIDEO_REF_IMAGE_MAX_TOTAL_BYTES_BY_REF_MODE.first_and_last_frame).toBeNull();
  });

  it('两张顶格画廊图(2 × 256MB)→ 放行(改之前能跑,现在也得能跑)', async () => {
    const paths = ['/first.png', '/last.png'];
    await expect(
      assertRefImagesWithinBudget(paths, 'first_and_last_frame', {
        statSize: fakeStat(GHOST_FETCH_MEDIA_MAX_BYTES),
      }),
    ).resolves.toBeUndefined();
  });

  it('不设闸时连 stat 都不做(不给存量路径添 IO)', async () => {
    const statSize = vi.fn();
    await expect(
      assertRefImagesWithinBudget(['/a.png', '/b.png'], 'first_and_last_frame', {
        statSize: statSize as never,
      }),
    ).resolves.toBeUndefined();
    expect(statSize).not.toHaveBeenCalled();
  });

  it('显式注入预算仍然生效(不设闸是表里的缺省,不是硬编码短路)', async () => {
    await expect(
      assertRefImagesWithinBudget(['/a.png'], 'first_and_last_frame', {
        statSize: fakeStat(10 * MB),
        maxTotalBytes: 8 * MB,
      }),
    ).rejects.toThrow(/超过单次上限 8\.0MB/);
  });
});

describe('过闸→读取一体入口', () => {
  it('9 张 50MB 参考图 → 拒,且 readOne 一次都没被调用', async () => {
    const paths = Array.from({ length: 9 }, (_, i) => `/huge${i}.png`);
    const seen: string[] = [];
    const readOne = vi.fn(async (p: string) => `bytes:${p}`);

    await expect(
      readRefImagesWithinBudget(paths, readOne, 'reference_image', {
        statSize: fakeStat(50 * MB, seen),
      }),
    ).rejects.toThrow(/超过单次上限/);
    expect(seen).toHaveLength(9);
    expect(readOne).not.toHaveBeenCalled();
  });

  it('未超限 → 按入参顺序返回读取结果(顺序有语义:首/尾帧、[Image N])', async () => {
    const paths = ['/one.png', '/two.png', '/three.png'];
    const delays: Record<string, number> = { '/one.png': 6, '/two.png': 3, '/three.png': 0 };
    const readOne = async (p: string) => {
      await new Promise((r) => setTimeout(r, delays[p]));
      return `bytes:${p}`;
    };

    await expect(
      readRefImagesWithinBudget(paths, readOne, 'reference_image', {
        statSize: fakeStat(1 * MB),
      }),
    ).resolves.toEqual(['bytes:/one.png', 'bytes:/two.png', 'bytes:/three.png']);
  });

  it('首尾帧模式:直接读,不 stat(存量路径一字节 IO 都不多加)', async () => {
    const statSize = vi.fn();
    const readOne = vi.fn(async (p: string) => `bytes:${p}`);

    await expect(
      readRefImagesWithinBudget(['/first.png', '/last.png'], readOne, 'first_and_last_frame', {
        statSize: statSize as never,
      }),
    ).resolves.toEqual(['bytes:/first.png', 'bytes:/last.png']);
    expect(statSize).not.toHaveBeenCalled();
    expect(readOne).toHaveBeenCalledTimes(2);
  });
});
