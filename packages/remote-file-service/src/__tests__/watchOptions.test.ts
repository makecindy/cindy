import { describe, expect, it, vi, beforeEach } from 'vitest';

type FsWatchCallback = (eventType: string, filename: string | null) => void;

interface FakeWatcher {
  on: (event: string, cb: (err: Error | null, filename: string | null) => void) => void;
  close: () => void;
}

const h = vi.hoisted(() => {
  const created: Array<{
    dir: string;
    watcher: FakeWatcher;
    closed: boolean;
    cb: FsWatchCallback | null;
  }> = [];
  return {
    created,
    matcherOpts: [] as Array<Record<string, unknown>>,
    failNext: 0,
    gate: null as Promise<void> | null,
    lstatGate: null as Promise<void> | null,
    watchSpy: vi.fn((dir: string, _opts: unknown, cb: FsWatchCallback) => {
      const watcher: FakeWatcher = { on: vi.fn(), close: vi.fn() };
      const record = { dir, watcher, closed: false, cb };
      (watcher.close as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
        record.closed = true;
      });
      created.push(record);
      return watcher;
    }),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    watch: h.watchSpy,
    promises: {
      ...actual.promises,
      lstat: vi.fn(async (...args: Parameters<typeof actual.promises.lstat>) => {
        const gate = h.lstatGate;
        if (gate) {
          h.lstatGate = null;
          await gate;
          return {} as Awaited<ReturnType<typeof actual.promises.lstat>>;
        }
        return actual.promises.lstat(...args);
      }),
    },
  };
});

vi.mock('@cindy/file-browser-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/file-browser-core')>();
  return {
    createEventIgnoreMatcher: actual.createEventIgnoreMatcher,
    WATCH_ALWAYS_IGNORE: actual.WATCH_ALWAYS_IGNORE,
    XDT_TMP_SUFFIX: actual.XDT_TMP_SUFFIX,
    scopedLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    loadIgnoreMatcher: vi.fn(async (_workdir: string, opts: Record<string, unknown>) => {
      h.matcherOpts.push(opts);
      if (h.failNext > 0) {
        h.failNext -= 1;
        throw new Error('matcher load failed');
      }
      const gate = h.gate;
      if (gate) {
        h.gate = null;
        await gate;
      }
      return { ignores: (rel: string) => rel.startsWith('hidden/') };
    }),
  };
});

import { WorkdirWatchManager } from '../watch';
import type { RemoteFileTreeEvent } from '../watch';

async function fireEvent(
  record: (typeof h.created)[number],
  eventType: string,
  filename: string,
): Promise<RemoteFileTreeEvent[]> {
  record.cb?.(eventType, filename);
  // real-wait: 等 coalesce 窗口真实计时器把批次吐出
  await new Promise((resolve) => setTimeout(resolve, 120));
  return emitted;
}

let emitted: RemoteFileTreeEvent[] = [];

describe('WorkdirWatchManager 过滤开关', () => {
  beforeEach(() => {
    h.created.length = 0;
    h.matcherOpts.length = 0;
    h.failNext = 0;
    h.gate = null;
    h.lstatGate = null;
    h.watchSpy.mockClear();
    emitted = [];
  });

  it('同 workdir 同选项重复 start 幂等,不重建原生 watcher', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', { hideMetaFiles: true, showIgnoredDirs: false });
    await manager.start('/repo', { hideMetaFiles: true, showIgnoredDirs: false });
    expect(h.watchSpy).toHaveBeenCalledTimes(1);
    expect(h.matcherOpts).toHaveLength(1);
    expect(h.created[0].closed).toBe(false);
    manager.stopAll();
  });

  it('showIgnoredDirs 变化触发重建:旧 watcher 关闭 + matcher 用新开关重建', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', { showIgnoredDirs: false });
    await manager.start('/repo', { showIgnoredDirs: true });

    expect(h.created[0].closed).toBe(true);
    expect(h.watchSpy).toHaveBeenCalledTimes(2);
    expect(h.matcherOpts[0].showIgnoredDirs).toBe(false);
    expect(h.matcherOpts[1].showIgnoredDirs).toBe(true);
    manager.stopAll();
  });

  it('start 的过滤开关原样落到 matcher(hideMetaFiles 默认 true)', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', {});
    expect(h.matcherOpts[0]).toMatchObject({ hideMetaFiles: true, showIgnoredDirs: false });
    manager.stopAll();
  });

  it('启动窗口内 stop + 带新选项 start:收敛到新选项且留下活着的 watcher', async () => {
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    let release = (): void => {};
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = manager.start('/repo', { showIgnoredDirs: false });
    const stopped = Promise.resolve(manager.stop('/repo'));
    const second = manager.start('/repo', { showIgnoredDirs: true });

    release();
    await Promise.all([first, stopped, second]);

    expect(h.created).toHaveLength(1);
    expect(h.created[0].closed).toBe(false);
    expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(true);

    const emittedEvents = await fireEvent(h.created[0], 'change', 'build/app.js');
    expect(emittedEvents.some((e) => e.relPath === 'build/app.js')).toBe(true);
    manager.stopAll();
  });

  it('启动窗口内 stop 后没有新 start:不留 watcher,也不复活', async () => {
    const manager = new WorkdirWatchManager(() => {});
    let release = (): void => {};
    h.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = manager.start('/repo', { showIgnoredDirs: true });
    manager.stop('/repo');
    release();
    await first;

    expect(h.created.every((c) => c.closed)).toBe(true);
    manager.stopAll();
  });

  it('开关打开也不推 node_modules / Library 的事件,但放行 build / dist', async () => {
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    await manager.start('/repo', { showIgnoredDirs: true });
    const record = h.created[0];

    for (const rel of ['node_modules/react/index.js', 'Library/ScriptAssemblies/a.dll']) {
      expect(await fireEvent(record, 'change', rel), rel).toHaveLength(0);
    }
    const buildEvents = await fireEvent(record, 'change', 'build/app.js');
    expect(buildEvents.map((e) => e.relPath)).toEqual(['build/app.js']);
    manager.stopAll();
  });

  it('大小写变体的恒真目录：自身事件放行、内部事件仍然丢', async () => {
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    await manager.start('/repo', { showIgnoredDirs: true });
    const record = h.created[0];

    const own = await fireEvent(record, 'change', 'NODE_MODULES');
    expect(own.map((e) => e.relPath)).toEqual(['NODE_MODULES']);

    const afterInside = await fireEvent(record, 'change', 'NODE_MODULES/react/index.js');
    expect(afterInside).toHaveLength(1);
    expect(afterInside[0].relPath).toBe('NODE_MODULES');
    manager.stopAll();
  });

  it('工作区 matcher 仍然生效(hidden/ 前缀被丢)', async () => {
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    await manager.start('/repo', { showIgnoredDirs: true });
    expect(await fireEvent(h.created[0], 'change', 'hidden/x.ts')).toHaveLength(0);
    manager.stopAll();
  });

  it('多消费者取可见性并集:后到的隐藏态需求不覆盖先到的 reveal', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    await manager.start('/repo', { hideMetaFiles: true }, 'device-link');

    expect(h.created).toHaveLength(1);
    expect(h.created[0].closed).toBe(false);
    expect(h.matcherOpts).toHaveLength(1);
    expect(h.matcherOpts[0]).toMatchObject({ showIgnoredDirs: true });
    manager.stopAll();
  });

  it('部分消费者 stop:按剩余并集收敛,收窄为隐藏且 watcher 仍在', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    await manager.start('/repo', { showIgnoredDirs: false }, 'device-link');
    expect(h.created).toHaveLength(1);

    manager.stop('/repo', 'desktop-tree');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.created).toHaveLength(2);
    expect(h.created[0].closed).toBe(true);
    expect(h.created[1].closed).toBe(false);
    expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);
    manager.stopAll();
  });

  it('重建 watcher 前先转发 pending 事件：并集收窄不丢已入队事件', async () => {
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    await manager.start('/repo', { showIgnoredDirs: false }, 'device-link');
    expect(h.created).toHaveLength(1);

    h.created[0].cb?.('change', 'src/app.ts');
    expect(emitted).toHaveLength(0);

    manager.stop('/repo', 'desktop-tree');

    expect(emitted.map((e) => e.relPath)).toEqual(['src/app.ts']);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.created).toHaveLength(2);
    expect(h.created.at(-1)?.closed).toBe(false);
    expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);
    manager.stopAll();
  });

  it('最后一个消费者 stop 才拆 watcher', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    await manager.start('/repo', { showIgnoredDirs: true }, 'device-link');

    manager.stop('/repo', 'desktop-tree');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.created.every((c) => c.closed)).toBe(false);

    manager.stop('/repo', 'device-link');
    expect(h.created.every((c) => c.closed)).toBe(true);
    manager.stopAll();
  });

  it('开关打开时恒真忽略目录自身的事件仍推,只丢其后代', async () => {
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    await manager.start('/repo', { showIgnoredDirs: true });
    const record = h.created[0];

    await fireEvent(record, 'rename', 'node_modules');
    expect(emitted.map((e) => e.relPath)).toEqual(['node_modules']);

    const before = emitted.length;
    for (const rel of ['node_modules/react/index.js', 'foo/node_modules/a.js', 'foo/Library/x.dll']) {
      await fireEvent(record, 'change', rel);
    }
    expect(emitted.length).toBe(before);
    manager.stopAll();
  });

  it('watcher 出错时保留消费者意图并重建,不静默冻结', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    expect(h.created).toHaveLength(1);

    const onSpy = h.created[0].watcher.on as unknown as ReturnType<typeof vi.fn>;
    const handler = onSpy.mock.calls.find(([evt]) => evt === 'error')?.[1] as (err: Error) => void;
    handler(new Error('boom'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.created).toHaveLength(2);
    expect(h.created[0].closed).toBe(true);
    expect(h.created[1].closed).toBe(false);
    manager.stopAll();
  });

  it('watcher 出错后收敛失败:退避重试直到恢复', async () => {
    vi.useFakeTimers();
    try {
      const manager = new WorkdirWatchManager(() => {});
      await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
      expect(h.created).toHaveLength(1);

      let failWith = (_err: Error): void => {};
      h.gate = new Promise<void>((_resolve, reject) => {
        failWith = reject;
      });
      const onSpy = h.created[0].watcher.on as unknown as ReturnType<typeof vi.fn>;
      const handler = onSpy.mock.calls.find(([evt]) => evt === 'error')?.[1] as (err: Error) => void;
      handler(new Error('boom'));
      failWith(new Error('reconcile failed'));
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(600);
      expect(h.created.length).toBeGreaterThanOrEqual(2);
      expect(h.created.at(-1)?.closed).toBe(false);
      manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('持续失败超过退避窗口后仍会继续重建（不永久停摆）', async () => {
    vi.useFakeTimers();
    try {
      const manager = new WorkdirWatchManager(() => {});
      await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
      expect(h.created).toHaveLength(1);

      h.failNext = Number.MAX_SAFE_INTEGER;
      const onSpy = h.created[0].watcher.on as unknown as ReturnType<typeof vi.fn>;
      const handler = onSpy.mock.calls.find(([evt]) => evt === 'error')?.[1] as (err: Error) => void;
      handler(new Error('boom'));

      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.created.at(-1)?.closed).toBe(true);

      h.failNext = 0;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(h.created.at(-1)?.closed).toBe(false);
      manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('回滚后的恢复失败:退避重试直到恢复', async () => {
    vi.useFakeTimers();
    try {
      const manager = new WorkdirWatchManager(() => {});
      await manager.start('/repo', {}, 'desktop-tree');
      expect(h.created).toHaveLength(1);

      h.failNext = 2;
      await expect(
        manager.start('/repo', { showIgnoredDirs: true }, 'device-link'),
      ).rejects.toThrow('matcher load failed');
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(600);
      expect(h.created.at(-1)?.closed).toBe(false);
      expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);
      manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('部分停止后的重建失败:退避重试直到恢复', async () => {
    vi.useFakeTimers();
    try {
      const manager = new WorkdirWatchManager(() => {});
      await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
      await manager.start('/repo', {}, 'device-link');
      expect(h.created).toHaveLength(1);

      h.failNext = 1;
      manager.stop('/repo', 'desktop-tree');
      await vi.advanceTimersByTimeAsync(0);
      expect(h.created.at(-1)?.closed).toBe(true);

      await vi.advanceTimersByTimeAsync(600);
      expect(h.created.at(-1)?.closed).toBe(false);
      expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);
      manager.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it('启动失败回滚本次消费者意图:不抬高别的消费者并集,也不留孤儿 watcher', async () => {
    const manager = new WorkdirWatchManager(() => {});
    let failWith = (_err: Error): void => {};
    h.gate = new Promise<void>((_resolve, reject) => {
      failWith = reject;
    });

    const failing = manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    failWith(new Error('matcher load failed'));
    await expect(failing).rejects.toThrow('matcher load failed');
    expect(h.created).toHaveLength(0);

    await manager.start('/repo', {}, 'device-link');
    expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);

    manager.stop('/repo', 'device-link');
    expect(h.created.every((c) => c.closed)).toBe(true);
    manager.stopAll();
  });

  it('启动失败回滚后按恢复的意图重建原有消费者的 watcher', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', {}, 'desktop-tree');
    expect(h.created).toHaveLength(1);

    let failWith = (_err: Error): void => {};
    h.gate = new Promise<void>((_resolve, reject) => {
      failWith = reject;
    });
    const failing = manager.start('/repo', { showIgnoredDirs: true }, 'device-link');
    failWith(new Error('matcher load failed'));
    await expect(failing).rejects.toThrow('matcher load failed');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.created).toHaveLength(2);
    expect(h.created[0].closed).toBe(true);
    expect(h.created[1].closed).toBe(false);
    expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);
    manager.stopAll();
  });

  it('同一 consumerId 的重叠 start 都失败:不复活失败注册,不留活着的孤儿 watcher', async () => {
    const manager = new WorkdirWatchManager(() => {});
    let failWith = (_err: Error): void => {};
    h.gate = new Promise<void>((_resolve, reject) => {
      failWith = reject;
    });

    const first = manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    const second = manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    failWith(new Error('matcher load failed'));
    await expect(first).rejects.toThrow('matcher load failed');
    await expect(second).rejects.toThrow('matcher load failed');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.created.every((c) => c.closed)).toBe(true);

    await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    expect(h.created.at(-1)?.closed).toBe(false);
    manager.stopAll();
  });

  it('已有生效注册的消费者改选项失败:回滚到已生效值', async () => {
    const manager = new WorkdirWatchManager(() => {});
    await manager.start('/repo', {}, 'desktop-tree');
    expect(h.created).toHaveLength(1);

    let failWith = (_err: Error): void => {};
    h.gate = new Promise<void>((_resolve, reject) => {
      failWith = reject;
    });
    const failing = manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
    failWith(new Error('matcher load failed'));
    await expect(failing).rejects.toThrow('matcher load failed');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.matcherOpts.at(-1)?.showIgnoredDirs).toBe(false);
    expect(h.created.at(-1)?.closed).toBe(false);
    manager.stopAll();
  });

  it('stop 与 stopAll 发生在 loadIgnoreMatcher 期间: 取消启动且不调用 fs.watch 打开目录句柄', async () => {
    const manager = new WorkdirWatchManager(() => {});
    let releaseFirst = () => {};
    h.gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStart = manager.start('/repo');
    manager.stop('/repo');
    releaseFirst();
    await firstStart;
    expect(h.watchSpy).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(0);

    let releaseSecond = () => {};
    h.gate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const secondStart = manager.start('/repo-all');
    manager.stopAll();
    releaseSecond();
    await secondStart;
    expect(h.watchSpy).not.toHaveBeenCalled();
    expect(h.created).toHaveLength(0);
  });

  it('stopAll 发生在 rename 异步 lstat 在途期间: 不再补入队、不泄漏 flushTimer 且不推送事件', async () => {
    vi.useFakeTimers();
    let releaseLstat = () => {};
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    try {
      await manager.start('/repo');
      h.lstatGate = new Promise<void>((resolve) => {
        releaseLstat = resolve;
      });
      h.created[0].cb?.('rename', 'src/a.ts');
      manager.stopAll();
      releaseLstat();
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(emitted).toEqual([]);
    } finally {
      releaseLstat();
      manager.stopAll();
      vi.useRealTimers();
    }
  });

  it('stop 丢弃未冲刷待发批次并拦截关闭后迟到的原生回调', async () => {
    vi.useFakeTimers();
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    try {
      await manager.start('/repo');
      const firstRecord = h.created[0];
      firstRecord.cb?.('change', 'src/queued.ts');
      manager.stop('/repo');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(emitted).toEqual([]);

      await manager.start('/repo-idle');
      const idleRecord = h.created[1];
      manager.stop('/repo-idle');
      idleRecord.cb?.('change', 'src/late.ts');
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(emitted).toEqual([]);
    } finally {
      manager.stopAll();
      vi.useRealTimers();
    }
  });

  it('部分停止重建 watcher 期间 rename 异步 lstat 完成: 保留存活消费者事件, 彻底停止后仍丢弃', async () => {
    vi.useFakeTimers();
    let releaseFirstLstat = () => {};
    let releaseSecondLstat = () => {};
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    try {
      await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
      await manager.start('/repo', {}, 'device-link');

      h.lstatGate = new Promise<void>((resolve) => {
        releaseFirstLstat = resolve;
      });
      h.created[0].cb?.('rename', 'src/new-file.ts');
      manager.stop('/repo', 'desktop-tree');
      await Promise.resolve();
      await Promise.resolve();

      releaseFirstLstat();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(200);
      expect(emitted).toContainEqual({
        workdir: '/repo',
        type: 'add',
        relPath: 'src/new-file.ts',
      });

      emitted = [];
      await manager.start('/repo', { showIgnoredDirs: true }, 'desktop-tree');
      h.lstatGate = new Promise<void>((resolve) => {
        releaseSecondLstat = resolve;
      });
      h.created.at(-1)?.cb?.('rename', 'src/stale-after-full-stop.ts');
      manager.stop('/repo', 'desktop-tree');
      manager.stop('/repo', 'device-link');
      await manager.start('/repo', {}, 'fresh-consumer');

      releaseSecondLstat();
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(emitted).toEqual([]);
    } finally {
      releaseFirstLstat();
      releaseSecondLstat();
      manager.stopAll();
      vi.useRealTimers();
    }
  });

  it('监听说不清哪个文件变了时请控制端重读；持续通知每分钟最多一次，停止后不再发', async () => {
    vi.useFakeTimers();
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    try {
      await manager.start('/repo', {});
      const unknownChange = () => h.created.at(-1)!.cb?.('rename', null);
      unknownChange();
      expect(emitted).toEqual([{ workdir: '/repo', type: 'rescan', relPath: '' }]);

      for (let second = 0; second < 600; second += 1) {
        unknownChange();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(emitted).toHaveLength(11);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(emitted).toHaveLength(11);

      unknownChange();
      unknownChange();
      await manager.start('/repo', { showIgnoredDirs: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(emitted).toHaveLength(13);

      unknownChange();
      manager.stop('/repo');
      await vi.advanceTimersByTimeAsync(600_000);
      expect(emitted).toHaveLength(13);
      expect(emitted.every((event) => event.type === 'rescan')).toBe(true);
    } finally {
      manager.stopAll();
      vi.useRealTimers();
    }
  });

  it('并发启动失败回滚最后一个消费者时清除待补发 rescan，且重新订阅后首次通知立即发送', async () => {
    vi.useFakeTimers();
    const manager = new WorkdirWatchManager((event) => emitted.push(event));
    try {
      await manager.start('/repo', {}, 'consumer-a');
      h.created.at(-1)!.cb?.('rename', null);
      h.created.at(-1)!.cb?.('rename', null);
      expect(emitted).toEqual([{ workdir: '/repo', type: 'rescan', relPath: '' }]);

      let failB = (_err: Error): void => {};
      h.gate = new Promise<void>((_resolve, reject) => {
        failB = reject;
      });
      const startB = manager.start('/repo', { showIgnoredDirs: true }, 'consumer-b');
      manager.stop('/repo', 'consumer-a');
      failB(new Error('matcher load failed'));
      await expect(startB).rejects.toThrow('matcher load failed');
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(emitted).toHaveLength(1);

      emitted = [];
      await manager.start('/repo', {}, 'consumer-c');
      h.created.at(-1)!.cb?.('rename', null);
      h.created.at(-1)!.cb?.('rename', null);
      expect(emitted).toEqual([{ workdir: '/repo', type: 'rescan', relPath: '' }]);

      let failD = (_err: Error): void => {};
      h.gate = new Promise<void>((_resolve, reject) => {
        failD = reject;
      });
      const startD = manager.start('/repo', { showIgnoredDirs: true }, 'consumer-d');
      manager.stop('/repo', 'consumer-c');
      failD(new Error('matcher load failed'));
      await expect(startD).rejects.toThrow('matcher load failed');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(emitted).toHaveLength(1);

      await manager.start('/repo', {}, 'consumer-e');
      h.created.at(-1)!.cb?.('rename', null);
      expect(emitted).toHaveLength(2);
      expect(emitted[1]).toEqual({ workdir: '/repo', type: 'rescan', relPath: '' });
    } finally {
      manager.stopAll();
      vi.useRealTimers();
    }
  });
});
