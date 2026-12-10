import { describe, it, expect, vi, beforeEach } from 'vitest';

const createThumbnailFromPath = vi.fn();

vi.mock('electron', () => ({
  nativeImage: {
    createThumbnailFromPath: (...args: unknown[]) => createThumbnailFromPath(...args),
  },
}));

const stat = vi.fn();
const realpath = vi.fn();
vi.mock('node:fs/promises', () => ({
  stat: (...args: unknown[]) => stat(...args),
  realpath: (...args: unknown[]) => realpath(...args),
}));

const isPathAllowedAgainst = vi.fn();
vi.mock('../filePathPolicy', () => ({
  isPathAllowedAgainst: (...args: unknown[]) => isPathAllowedAgainst(...args),
  getSensitiveMediaBlocklist: () => ['/Users/x/Library/Keychains'],
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { readFileThumbnail, __clearFileThumbnailCacheForTest } from '../fileThumbnail';

const TIMEOUT_MS = 4000;

function okImage(dataUrl = 'data:image/png;base64,AAA') {
  return { isEmpty: () => false, toDataURL: () => dataUrl };
}

async function withPlatform<T>(platform: NodeJS.Platform, run: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try {
    return await run();
  } finally {
    if (descriptor) Object.defineProperty(process, 'platform', descriptor);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  __clearFileThumbnailCacheForTest();
  isPathAllowedAgainst.mockReturnValue(true);
  realpath.mockImplementation(async (p: string) => p);
  stat.mockResolvedValue({ isFile: () => true, mtimeMs: 1, size: 10, ino: 1, dev: 1 });
  createThumbnailFromPath.mockResolvedValue(okImage());
});

describe('readFileThumbnail — 授权边界', () => {
  it('命中敏感目录 blocklist 时不出图,也不去碰系统服务', async () => {
    isPathAllowedAgainst.mockReturnValue(false);
    await expect(readFileThumbnail({ path: '/Users/x/Library/Keychains/a.pdf', size: 80 })).resolves.toBeNull();
    expect(createThumbnailFromPath).not.toHaveBeenCalled();
  });

  it('相对路径 / 空路径直接拒绝', async () => {
    await expect(readFileThumbnail({ path: 'a.pdf', size: 80 })).resolves.toBeNull();
    await expect(readFileThumbnail({ path: '', size: 80 })).resolves.toBeNull();
    expect(createThumbnailFromPath).not.toHaveBeenCalled();
  });

  it('尺寸越界或非数字一律拒绝(不让 renderer 用尺寸放大资源占用)', async () => {
    for (const size of [0, 8, 129, 512, 4096, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(readFileThumbnail({ path: '/tmp/a.pdf', size })).resolves.toBeNull();
    }
    expect(createThumbnailFromPath).not.toHaveBeenCalled();
  });

  it('软链指向敏感目录时,按真实目标拒绝(词法路径看着无害也不放行)', async () => {
    realpath.mockResolvedValue('/Users/x/Library/Keychains/login.keychain');
    isPathAllowedAgainst.mockImplementation((p: string) => !p.includes('Keychains'));
    await expect(readFileThumbnail({ path: '/tmp/harmless-link.pdf', size: 80 })).resolves.toBeNull();
    expect(createThumbnailFromPath).not.toHaveBeenCalled();
  });

  it('realpath 失败(断链 / 软链环 / EACCES)时不出图', async () => {
    realpath.mockRejectedValue(new Error('ELOOP'));
    await expect(readFileThumbnail({ path: '/tmp/loop.pdf', size: 80 })).resolves.toBeNull();
    expect(createThumbnailFromPath).not.toHaveBeenCalled();
  });

  it('stat 与取图都用 realpath 后的真实路径(关掉 check→open 的 TOCTOU 窗口)', async () => {
    realpath.mockResolvedValue('/tmp/real-target.pdf');
    await readFileThumbnail({ path: '/tmp/link.pdf', size: 80 });
    expect(stat).toHaveBeenCalledWith('/tmp/real-target.pdf');
    expect(createThumbnailFromPath).toHaveBeenCalledWith('/tmp/real-target.pdf', expect.anything());
  });

  it('目录与不存在的文件不出图', async () => {
    stat.mockResolvedValueOnce({ isFile: () => false, mtimeMs: 1, size: 0, ino: 1, dev: 1 });
    await expect(readFileThumbnail({ path: '/tmp/dir', size: 80 })).resolves.toBeNull();
    stat.mockRejectedValueOnce(new Error('ENOENT'));
    await expect(readFileThumbnail({ path: '/tmp/missing.pdf', size: 80 })).resolves.toBeNull();
    expect(createThumbnailFromPath).not.toHaveBeenCalled();
  });
});

describe('readFileThumbnail — 兜底与缓存', () => {
  it.each(['.md', '.markdown', '.mdown', '.mkd', '.mdx', '.MD'])(
    'Windows Markdown %s 不进入会阻塞窗口的 Shell 缩略图链,保留字节数供现有图标 fallback 使用',
    async (ext) => {
      await withPlatform('win32', async () => {
        await expect(readFileThumbnail({ path: `/tmp/notes${ext}`, size: 80 })).resolves.toEqual({
          dataUrl: null,
          byteSize: 10,
        });
      });
      expect(createThumbnailFromPath).not.toHaveBeenCalled();
    },
  );

  it('macOS Markdown 继续走 QuickLook 内容预览', async () => {
    await withPlatform('darwin', async () => {
      await expect(readFileThumbnail({ path: '/tmp/notes.md', size: 80 })).resolves.toEqual({
        dataUrl: 'data:image/png;base64,AAA',
        byteSize: 10,
      });
    });
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('系统服务抛错时 dataUrl 为 null,不把异常抛给 renderer', async () => {
    createThumbnailFromPath.mockRejectedValue(new Error('unsupported'));
    await expect(readFileThumbnail({ path: '/tmp/a.zzz', size: 80 })).resolves.toEqual({
      dataUrl: null,
      byteSize: 10,
    });
  });

  it('空图当作拿不到', async () => {
    createThumbnailFromPath.mockResolvedValue({ isEmpty: () => true, toDataURL: () => '' });
    await expect(readFileThumbnail({ path: '/tmp/a.pdf', size: 80 })).resolves.toEqual({
      dataUrl: null,
      byteSize: 10,
    });
  });

  it('回传复核那一刻的当前字节数(卡片据此刷新「类型 · 大小」)', async () => {
    stat.mockResolvedValue({ isFile: () => true, mtimeMs: 7, size: 4242, ino: 1, dev: 1 });
    await expect(readFileThumbnail({ path: '/tmp/a.pdf', size: 80 })).resolves.toEqual({
      dataUrl: 'data:image/png;base64,AAA',
      byteSize: 4242,
    });
  });

  it('同一文件重复请求只问一次系统服务', async () => {
    const first = await readFileThumbnail({ path: '/tmp/a.pdf', size: 80 });
    const second = await readFileThumbnail({ path: '/tmp/a.pdf', size: 80 });
    expect(first?.dataUrl).toBe('data:image/png;base64,AAA');
    expect(second?.dataUrl).toBe(first?.dataUrl);
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('出不了图的文件进负缓存,不必每次重挂载都再撞一次昂贵的原生调用', async () => {
    createThumbnailFromPath.mockResolvedValue({ isEmpty: () => true, toDataURL: () => '' });
    expect((await readFileThumbnail({ path: '/tmp/a.zzz', size: 80 }))?.dataUrl).toBeNull();
    expect((await readFileThumbnail({ path: '/tmp/a.zzz', size: 80 }))?.dataUrl).toBeNull();
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('负结果只短期缓存,瞬时失败之后还能重试', async () => {
    createThumbnailFromPath.mockRejectedValueOnce(new Error('transient'));
    expect((await readFileThumbnail({ path: '/tmp/t.pdf', size: 80 }))?.dataUrl).toBeNull();
    expect((await readFileThumbnail({ path: '/tmp/t.pdf', size: 80 }))?.dataUrl).toBeNull();
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
    const realNow = Date.now;
    try {
      const t0 = realNow();
      Date.now = () => t0 + 61_000;
      createThumbnailFromPath.mockResolvedValue(okImage());
      expect((await readFileThumbnail({ path: '/tmp/t.pdf', size: 80 }))?.dataUrl).toBe(
        'data:image/png;base64,AAA',
      );
    } finally {
      Date.now = realNow;
    }
  });

  it('正结果也有软过期(粗时间戳文件系统上同尺寸改写撞 key 时能自愈)', async () => {
    expect((await readFileThumbnail({ path: '/tmp/p.pdf', size: 80 }))?.dataUrl).toBe(
      'data:image/png;base64,AAA',
    );
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
    const realNow = Date.now;
    try {
      const t0 = realNow();
      Date.now = () => t0 + 11 * 60_000;
      await readFileThumbnail({ path: '/tmp/p.pdf', size: 80 });
      expect(createThumbnailFromPath).toHaveBeenCalledTimes(2);
    } finally {
      Date.now = realNow;
    }
  });

  it('缓存 key 含 dev/ino:同路径换成另一个 inode 不会吃旧图', async () => {
    await readFileThumbnail({ path: '/tmp/id.pdf', size: 80 });
    stat.mockResolvedValue({ isFile: () => true, mtimeMs: 1, size: 10, ino: 2, dev: 1 });
    await readFileThumbnail({ path: '/tmp/id.pdf', size: 80 });
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(2);
  });

  it('revalidate 跳过正缓存重新生成,但仍尊重负缓存', async () => {
    await readFileThumbnail({ path: '/tmp/rv.pdf', size: 80 });
    await readFileThumbnail({ path: '/tmp/rv.pdf', size: 80 });
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
    await readFileThumbnail({ path: '/tmp/rv.pdf', size: 80, revalidate: true });
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(2);

    __clearFileThumbnailCacheForTest();
    vi.clearAllMocks();
    createThumbnailFromPath.mockResolvedValue({ isEmpty: () => true, toDataURL: () => '' });
    await readFileThumbnail({ path: '/tmp/neg.zzz', size: 80 });
    await readFileThumbnail({ path: '/tmp/neg.zzz', size: 80, revalidate: true });
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('缓存按字节预算限界,不只按条数(尺寸进 key,同路径换 size 就是新条目)', async () => {
    const big = 'data:image/png;base64,' + 'A'.repeat(4 * 1024 * 1024);
    createThumbnailFromPath.mockResolvedValue({ isEmpty: () => false, toDataURL: () => big });
    for (let px = 16; px <= 26; px++) {
      await readFileThumbnail({ path: '/tmp/big.pdf', size: px });
    }
    vi.clearAllMocks();
    createThumbnailFromPath.mockResolvedValue(okImage());
    await readFileThumbnail({ path: '/tmp/big.pdf', size: 16 });
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('取图后目标被掉包(dev/ino/mtime/size 变了)则丢弃结果,不交给 renderer', async () => {
    stat
      .mockResolvedValueOnce({ isFile: () => true, mtimeMs: 1, size: 10, ino: 1, dev: 1 })
      .mockResolvedValue({ isFile: () => true, mtimeMs: 1, size: 10, ino: 999, dev: 1 });
    expect((await readFileThumbnail({ path: '/tmp/swap.pdf', size: 80 }))?.dataUrl).toBeNull();
  });

  it('复验也比 size:mtime 没动但尺寸变了同样算被掉包', async () => {
    __clearFileThumbnailCacheForTest();
    stat
      .mockResolvedValueOnce({ isFile: () => true, mtimeMs: 1, size: 10, ino: 1, dev: 1 })
      .mockResolvedValue({ isFile: () => true, mtimeMs: 1, size: 4242, ino: 1, dev: 1 });
    expect((await readFileThumbnail({ path: '/tmp/resize.pdf', size: 80 }))?.dataUrl).toBeNull();
  });

  it('系统 API 同步抛(Linux 没有这个 API)时释放名额,不把闸门占死', async () => {
    createThumbnailFromPath.mockImplementation(() => {
      throw new TypeError('createThumbnailFromPath is not a function');
    });
    for (let i = 0; i < 6; i++) {
      expect((await readFileThumbnail({ path: `/tmp/lin${i}.pdf`, size: 80 }))?.dataUrl).toBeNull();
    }
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(6);
  });

  it('一张图只编码一次 dataURL(race 与迟到回调共用结果)', async () => {
    const toDataURL = vi.fn(() => 'data:image/png;base64,AAA');
    createThumbnailFromPath.mockResolvedValue({ isEmpty: () => false, toDataURL });
    await readFileThumbnail({ path: '/tmp/once.pdf', size: 80 });
    await Promise.resolve();
    await Promise.resolve();
    expect(toDataURL).toHaveBeenCalledTimes(1);
  });

  it('超时后名额不放行,直到原生任务真正 settle(否则闸门形同虚设)', async () => {
    const gates: (() => void)[] = [];
    let active = 0;
    let peak = 0;
    createThumbnailFromPath.mockImplementation(
      () =>
        new Promise((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          gates.push(() => {
            active -= 1;
            resolve(okImage());
          });
        }),
    );
    vi.useFakeTimers();
    try {
      const calls = Array.from({ length: 5 }, (_, i) =>
        readFileThumbnail({ path: `/tmp/hang${i}.pdf`, size: 80 }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(peak).toBe(4);
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 100);
      expect((await Promise.all(calls.slice(0, 4))).map((r) => r?.dataUrl)).toEqual([
        null, null, null, null,
      ]);
      expect(peak).toBe(4);
      expect(createThumbnailFromPath).toHaveBeenCalledTimes(4);
      expect((await calls[4])?.dataUrl).toBeNull();
      expect(createThumbnailFromPath).toHaveBeenCalledTimes(4);
      while (gates.length) {
        gates.shift()?.();
        await vi.advanceTimersByTimeAsync(0);
      }
      await Promise.all(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('名额被挂死任务占满时,排队请求超时回落而不是无限挂起', async () => {
    const gates: (() => void)[] = [];
    createThumbnailFromPath.mockImplementation(
      () => new Promise((resolve) => gates.push(() => resolve(okImage()))),
    );
    vi.useFakeTimers();
    try {
      const hung = Array.from({ length: 4 }, (_, i) =>
        readFileThumbnail({ path: `/tmp/block${i}.pdf`, size: 80 }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(createThumbnailFromPath).toHaveBeenCalledTimes(4);
      const queued = readFileThumbnail({ path: '/tmp/queued.pdf', size: 80 });
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 100);
      expect((await queued)?.dataUrl).toBeNull();
      expect(createThumbnailFromPath).toHaveBeenCalledTimes(4);
      while (gates.length) {
        gates.shift()?.();
        await vi.advanceTimersByTimeAsync(0);
      }
      await Promise.all(hung);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超时后迟到的原生结果仍写进缓存,下次挂载直接命中', async () => {
    let resolveNative: ((v: unknown) => void) | undefined;
    createThumbnailFromPath.mockReturnValue(
      new Promise((resolve) => {
        resolveNative = resolve;
      }),
    );
    vi.useFakeTimers();
    let first: ReturnType<typeof readFileThumbnail>;
    try {
      first = readFileThumbnail({ path: '/tmp/late.pdf', size: 80 });
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 100);
      expect((await first)?.dataUrl).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    resolveNative?.(okImage());
    await Promise.resolve();
    await Promise.resolve();
    expect((await readFileThumbnail({ path: '/tmp/late.pdf', size: 80 }))?.dataUrl).toBe(
      'data:image/png;base64,AAA',
    );
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('原生任务卡住期间不重复点火;它真失败后才落负缓存', async () => {
    let rejectNative: ((e: unknown) => void) | undefined;
    createThumbnailFromPath.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectNative = reject;
      }),
    );
    vi.useFakeTimers();
    let first: ReturnType<typeof readFileThumbnail>;
    try {
      first = readFileThumbnail({ path: '/tmp/slow.pdf', size: 80 });
      await vi.advanceTimersByTimeAsync(TIMEOUT_MS + 100);
      expect((await first)?.dataUrl).toBeNull();
      expect((await readFileThumbnail({ path: '/tmp/slow.pdf', size: 80 }))?.dataUrl).toBeNull();
      expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
    rejectNative?.(new Error('unsupported'));
    await Promise.resolve();
    await Promise.resolve();
    expect((await readFileThumbnail({ path: '/tmp/slow.pdf', size: 80 }))?.dataUrl).toBeNull();
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('同一文件的并发请求合并成一次原生调用', async () => {
    let resolveImage: ((v: unknown) => void) | undefined;
    createThumbnailFromPath.mockReturnValue(
      new Promise((resolve) => {
        resolveImage = resolve;
      }),
    );
    const all = Promise.all([
      readFileThumbnail({ path: '/tmp/same.pdf', size: 80 }),
      readFileThumbnail({ path: '/tmp/same.pdf', size: 80 }),
      readFileThumbnail({ path: '/tmp/same.pdf', size: 80 }),
    ]);
    await Promise.resolve();
    resolveImage?.(okImage());
    const results = await all;
    expect(results.map((r) => r?.dataUrl)).toEqual(Array(3).fill('data:image/png;base64,AAA'));
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(1);
  });

  it('并发闸限制同时在飞的原生任务数(超时取消不了底层任务,只能限流)', async () => {
    let peak = 0;
    let active = 0;
    const gates: (() => void)[] = [];
    createThumbnailFromPath.mockImplementation(
      () =>
        new Promise((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          gates.push(() => {
            active -= 1;
            resolve(okImage());
          });
        }),
    );
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
    const all = Promise.all(
      Array.from({ length: 10 }, (_, i) => readFileThumbnail({ path: `/tmp/f${i}.pdf`, size: 80 })),
    );
    await tick();
    expect(peak).toBeLessThanOrEqual(4);
    for (let i = 0; i < 10; i++) {
      await tick();
      gates.shift()?.();
    }
    await all;
    expect(peak).toBeLessThanOrEqual(4);
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(10);
  });

  it('文件被改写(mtime/size 变化)后重新出图,不吃旧缓存', async () => {
    await readFileThumbnail({ path: '/tmp/a.pdf', size: 80 });
    stat.mockResolvedValue({ isFile: () => true, mtimeMs: 999, size: 20, ino: 1, dev: 1 });
    createThumbnailFromPath.mockResolvedValue(okImage('data:image/png;base64,BBB'));
    expect((await readFileThumbnail({ path: '/tmp/a.pdf', size: 80 }))?.dataUrl).toBe(
      'data:image/png;base64,BBB',
    );
    expect(createThumbnailFromPath).toHaveBeenCalledTimes(2);
  });
});
