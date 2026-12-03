/**
 * remote-watch.test.ts — SSH 会话 watch 注册表的失败清理回归。
 *
 * 锁的不变量:切「显示被忽略的目录」会在同一个 key 上 stop→start,而两个
 * watchStart 请求都是异步的。旧请求迟到 reject 时只能回收**它自己装上的**
 * 注册,不能顺手删掉同 key 上的替换注册 —— 否则新注册变成孤儿:后续 stop()
 * 提前返回、事件 / 重连 listener 泄漏,daemon 侧 watch 也不会停,反复切换
 * 会累积重复订阅。
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

import type { RemoteFileBrowserManager } from '../remote.js';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { RemoteWatchRegistry } from '../remote-watch';

function makeWindow(id = 1): BrowserWindow {
  return Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => false,
  }) as unknown as BrowserWindow;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const events = new EventEmitter();
  const request = vi.fn(async (): Promise<unknown> => undefined);
  // 每次订阅返回独立的退订 spy:断言必须分清「哪次 start 装上的 listener 被拆了」。
  const eventOffs: Array<ReturnType<typeof vi.fn>> = [];
  const reconnectOffs: Array<ReturnType<typeof vi.fn>> = [];
  const mgr = {
    request,
    onHostEvent: vi.fn(
      (host: string, cb: Parameters<RemoteFileBrowserManager['onHostEvent']>[1]) => {
        events.on(host, cb);
        const off = vi.fn(() => {
          events.off(host, cb);
        });
        eventOffs.push(off);
        return off;
      },
    ),
    onHostConnected: vi.fn(() => {
      const off = vi.fn();
      reconnectOffs.push(off);
      return off;
    }),
  } as unknown as RemoteFileBrowserManager;
  return { registry: new RemoteWatchRegistry(mgr), request, eventOffs, reconnectOffs, events };
}

describe('RemoteWatchRegistry 失败清理', () => {
  it('旧 watchStart 迟到失败不回收同 key 上的替换注册', async () => {
    const { registry, request, eventOffs, reconnectOffs, events } = setup();
    const win = makeWindow();
    const first = deferred();
    request.mockImplementationOnce(() => first.promise);

    const oldReceiver = vi.fn();
    const newReceiver = vi.fn();
    const oldStart = registry.start(
      win,
      'host-1',
      '/repo',
      { showIgnoredDirs: false },
      oldReceiver,
    );
    // 开关切换:先停旧注册,再用新选项装一份替换注册(同一 key)。
    await registry.stop(win.id, 'host-1', '/repo');
    await registry.start(win, 'host-1', '/repo', { showIgnoredDirs: true }, newReceiver);
    expect(eventOffs).toHaveLength(2);

    first.reject(new Error('host unreachable'));
    await expect(oldStart).rejects.toThrow('host unreachable');
    expect(win.listenerCount('closed')).toBe(1);
    const data = { workdir: '/repo', type: 'add', relPath: 'a.txt' };
    events.emit('host-1', { event: 'fileTree', data });
    expect(newReceiver).toHaveBeenCalledExactlyOnceWith(data);
    expect(oldReceiver).not.toHaveBeenCalled();

    // 替换注册仍在册:stop 能拆掉它,并给 daemon 发 watchStop。
    await registry.stop(win.id, 'host-1', '/repo');
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });
    // 旧注册自己装的那对 listener:stop 拆一次 + 迟到失败清理一次。
    expect(eventOffs[0]).toHaveBeenCalledTimes(2);
    expect(reconnectOffs[0]).toHaveBeenCalledTimes(2);
    // 替换注册的那对:由最后的 stop 拆掉(旧 catch 不能替它做主)。
    expect(eventOffs[1]).toHaveBeenCalledTimes(1);
    expect(reconnectOffs[1]).toHaveBeenCalledTimes(1);
  });

  it('启动失败且没有替换注册:注册被回收,后续 stop 是 no-op', async () => {
    const { registry, request, eventOffs, reconnectOffs } = setup();
    const win = makeWindow();
    request.mockRejectedValueOnce(new Error('boom'));

    await expect(registry.start(win, 'host-1', '/repo', {}, vi.fn())).rejects.toThrow('boom');
    expect(win.listenerCount('closed')).toBe(0);
    expect(eventOffs[0]).toHaveBeenCalledTimes(1);
    expect(reconnectOffs[0]).toHaveBeenCalledTimes(1);

    request.mockClear();
    await registry.stop(win.id, 'host-1', '/repo');
    expect(request).not.toHaveBeenCalled();
    win.on('closed', vi.fn());
    for (let cycle = 0; cycle < 20; cycle++) {
      await registry.start(win, 'host-1', '/repo', {}, vi.fn());
      await registry.stop(win.id, 'host-1', '/repo');
    }
    expect(win.listenerCount('closed')).toBe(1);
    await registry.start(win, 'host-1', '/repo', {}, vi.fn());
    request.mockClear();
    win.emit('closed');
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', expect.anything());
  });

  /**
   * 评审 P1：同 (host, workdir) 的多个窗口共用一个 consumerId，而 stop 侧有引用
   * 计数（还有别窗在 watch 就不发 watchStop）。两个替换 start 同时失败时，本地
   * 条目全被删、daemon 侧却会留着注册与重建出来的 watcher（没有客户端再 stop
   * 它）。必须由**最后一个**失败者撤回。
   */
  it('同 workdir 两个窗口的 start 都失败:最后一个失败者撤回 daemon 注册', async () => {
    const { registry, request } = setup();
    const w1 = makeWindow(1);
    const w2 = makeWindow(2);
    const first = deferred();
    const second = deferred();
    request.mockImplementationOnce(() => first.promise);
    request.mockImplementationOnce(() => second.promise);

    const start1 = registry.start(w1, 'host-1', '/repo', { showIgnoredDirs: true }, vi.fn());
    const start2 = registry.start(w2, 'host-1', '/repo', { showIgnoredDirs: true }, vi.fn());

    // 先失败的窗口还看到另一个本地条目 → 不能撤（对方可能站起来）。
    first.reject(new Error('boom-1'));
    await expect(start1).rejects.toThrow('boom-1');
    expect(request).not.toHaveBeenCalledWith('host-1', 'watchStop', expect.anything());

    // 最后一个失败者：本地再无同 (host, workdir) 条目 → 撤注册。
    second.reject(new Error('boom-2'));
    await expect(start2).rejects.toThrow('boom-2');
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });
  });

  /**
   * 评审 P1：workdir 是合法 POSIX 路径，可以包含 `::`（如 `/srv/foo::bar`）。旧实现
   * 把引用计数扫描建立在 `${windowId}::${hostId}::${workdir}` 的字符串拆分上 ——
   * 拆分会把路径截断，于是认不出另一个窗口在看同一 workdir，停一个窗口会误发
   * watchStop 把另一个也停掉。现在 hostId / workdir 结构化存在 entry 上。
   */
  it('workdir 含 :: 时引用计数仍准确:停一个窗口不误发 watchStop', async () => {
    const { registry, request } = setup();
    const w1 = makeWindow(1);
    const w2 = makeWindow(2);
    const workdir = '/srv/foo::bar';

    await registry.start(w1, 'host-1', workdir, {}, vi.fn());
    await registry.start(w2, 'host-1', workdir, {}, vi.fn());
    request.mockClear();

    await registry.stop(w1.id, 'host-1', workdir);
    // 另一个窗口还在看 → 不能发 watchStop。
    expect(request).not.toHaveBeenCalledWith('host-1', 'watchStop', expect.anything());

    await registry.stop(w2.id, 'host-1', workdir);
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir,
      consumerId: 'desktop-tree',
    });
  });

  /**
   * 回归(#14944)：真实 Electron BrowserWindow 销毁后访问 .id 或 removeListener 会抛
   * TypeError('Object has been destroyed')。已销毁窗口调用 start 必须直接跳过；
   * watchStart 在途或正常启动后窗口销毁时也必须使用预捕获 windowId 完成清理而不抛错。
   */
  it('已销毁窗口调用 start 直接跳过，watchStart 在途或关闭销毁后不触碰已销毁窗口 API', async () => {
    class DestroyableBrowserWindow extends EventEmitter {
      private destroyed = false;
      constructor(private readonly _id: number) {
        super();
      }
      get id(): number {
        if (this.destroyed) throw new TypeError('Object has been destroyed');
        return this._id;
      }
      isDestroyed(): boolean {
        return this.destroyed;
      }
      override removeListener(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
        if (this.destroyed) throw new TypeError('Object has been destroyed');
        return super.removeListener(eventName, listener);
      }
      markDestroyed(): void {
        this.destroyed = true;
      }
      closeAndDestroy(): void {
        const listeners = this.rawListeners('closed');
        this.removeAllListeners('closed');
        this.destroyed = true;
        for (const fn of listeners) {
          const target = (fn as { listener?: () => void }).listener ?? (fn as () => void);
          target.call(this);
        }
      }
    }

    // 1. 启动前窗口已销毁：直接 no-op，不读 .id、不发 watchStart。
    const s1 = setup();
    const alreadyDestroyed = new DestroyableBrowserWindow(7);
    alreadyDestroyed.markDestroyed();
    await expect(
      s1.registry.start(alreadyDestroyed as unknown as BrowserWindow, 'host-1', '/repo', {}, vi.fn()),
    ).resolves.toBeUndefined();
    expect(s1.request).not.toHaveBeenCalled();

    // 2. watchStart 在途期间窗口关闭销毁：RPC 返回后不因读 window.id 抛错，且已撤回 watchStop。
    const s2 = setup();
    const inFlight = deferred();
    s2.request.mockImplementationOnce(() => inFlight.promise);
    const closingDuringStart = new DestroyableBrowserWindow(8);
    const startPending = s2.registry.start(
      closingDuringStart as unknown as BrowserWindow,
      'host-1',
      '/repo',
      {},
      vi.fn(),
    );
    closingDuringStart.closeAndDestroy();
    inFlight.resolve();
    await expect(startPending).resolves.toBeUndefined();
    expect(s2.request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });

    // 3. 正常启动后窗口关闭销毁：不读 .id、不调已销毁窗口的 removeListener，正常撤回 watchStop。
    const s3 = setup();
    const liveWin = new DestroyableBrowserWindow(9);
    await s3.registry.start(liveWin as unknown as BrowserWindow, 'host-1', '/repo', {}, vi.fn());
    s3.request.mockClear();
    liveWin.closeAndDestroy();
    await Promise.resolve();
    expect(s3.request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });
  });
});
