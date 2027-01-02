import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

import type { RemoteFileBrowserManager } from '../remote.js';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { getRemoteWatchRegistry, RemoteWatchRegistry } from '../remote-watch';

function makeWindow(id = 1, opts?: { destroyed?: boolean; withWebContents?: boolean }): BrowserWindow {
  let destroyed = opts?.destroyed ?? false;
  const webContents = opts?.withWebContents
    ? Object.assign(new EventEmitter(), {
        isDestroyed: () => destroyed,
      })
    : undefined;
  return Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => destroyed,
    ...(webContents ? { webContents } : {}),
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
  const reconnects = new EventEmitter();
  const request = vi.fn(async (): Promise<unknown> => undefined);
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
    onHostConnected: vi.fn((host: string, cb: () => void) => {
      reconnects.on(host, cb);
      const off = vi.fn(() => {
        reconnects.off(host, cb);
      });
      reconnectOffs.push(off);
      return off;
    }),
  } as unknown as RemoteFileBrowserManager;
  return { registry: new RemoteWatchRegistry(mgr), mgr, request, eventOffs, reconnectOffs, events, reconnects };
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

    await registry.stop(win.id, 'host-1', '/repo');
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });
    expect(eventOffs[0]).toHaveBeenCalledTimes(2);
    expect(reconnectOffs[0]).toHaveBeenCalledTimes(2);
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

    first.reject(new Error('boom-1'));
    await expect(start1).rejects.toThrow('boom-1');
    expect(request).not.toHaveBeenCalledWith('host-1', 'watchStop', expect.anything());

    second.reject(new Error('boom-2'));
    await expect(start2).rejects.toThrow('boom-2');
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });
  });

  it('workdir 含 :: 时引用计数仍准确:停一个窗口不误发 watchStop', async () => {
    const { registry, request } = setup();
    const w1 = makeWindow(1);
    const w2 = makeWindow(2);
    const workdir = '/srv/foo::bar';

    await registry.start(w1, 'host-1', workdir, {}, vi.fn());
    await registry.start(w2, 'host-1', workdir, {}, vi.fn());
    request.mockClear();

    await registry.stop(w1.id, 'host-1', workdir);
    expect(request).not.toHaveBeenCalledWith('host-1', 'watchStop', expect.anything());

    await registry.stop(w2.id, 'host-1', workdir);
    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir,
      consumerId: 'desktop-tree',
    });
  });

  it('stop 发生在 watchStart 在途期间: 迟到成功后补发 watchStop 且不访问已销毁窗口 id', async () => {
    const { registry, request } = setup();
    const win = makeWindow(1);
    const inFlight = deferred();
    request.mockImplementationOnce(() => inFlight.promise);

    const startPromise = registry.start(win, 'host-1', '/repo', {}, vi.fn());
    await registry.stop(win.id, 'host-1', '/repo');
    vi.spyOn(win, 'isDestroyed').mockReturnValue(true);
    Object.defineProperty(win, 'id', {
      get: () => {
        throw new Error('Object has been destroyed');
      },
    });
    request.mockClear();

    inFlight.resolve();
    await startPromise;

    expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: '/repo',
      consumerId: 'desktop-tree',
    });
  });

  it('重连回放 watchStart 在途期间调用 stop: 迟到成功后补发 watchStop; 仍有同目录监听时不误停', async () => {
    const { registry, request, reconnects } = setup();
    const w1 = makeWindow(1);
    await registry.start(w1, 'host-1', '/repo', {}, vi.fn());

    const replay1 = deferred();
    request.mockImplementationOnce(() => replay1.promise);
    reconnects.emit('host-1');
    await registry.stop(w1.id, 'host-1', '/repo');
    request.mockClear();

    replay1.resolve();
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
        workdir: '/repo',
        consumerId: 'desktop-tree',
      });
    });

    const w2 = makeWindow(2);
    const w3 = makeWindow(3);
    await registry.start(w2, 'host-1', '/repo', {}, vi.fn());
    await registry.start(w3, 'host-1', '/repo', {}, vi.fn());
    request.mockClear();

    const replay2 = deferred();
    request.mockImplementationOnce(() => replay2.promise);
    reconnects.emit('host-1');
    await registry.stop(w2.id, 'host-1', '/repo');
    request.mockClear();

    replay2.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(request).not.toHaveBeenCalledWith('host-1', 'watchStop', expect.anything());
  });

  it('已销毁窗口调用 start 直接跳过, 不注册监听也不发起 watchStart', async () => {
    const { registry, request, eventOffs, reconnectOffs } = setup();
    const win = makeWindow(1, { destroyed: true, withWebContents: true });

    await registry.start(win, 'host-1', '/repo', {}, vi.fn());

    expect(request).not.toHaveBeenCalled();
    expect(eventOffs).toHaveLength(0);
    expect(reconnectOffs).toHaveLength(0);
    expect(win.listenerCount('closed')).toBe(0);
  });

  it('长生命周期窗口渲染进程崩溃或主框架跨文档导航提交时自动清理远端监听, 未提交/同文档/子框架导航不误停', async () => {
    const { registry, request, events } = setup();
    const win = makeWindow(1, { withWebContents: true });
    const wc = win.webContents as unknown as EventEmitter;
    const onEvent = vi.fn();

    await registry.start(win, 'host-1', '/repo', {}, onEvent);
    request.mockClear();

    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    wc.emit('did-navigate-in-page', {}, 'https://app.local/#section', true);
    wc.emit('did-frame-navigate', {}, 'https://sub.local/', 200, 'OK', false);
    expect(request).not.toHaveBeenCalled();

    const keepEvent = { workdir: '/repo', type: 'add', relPath: 'keep.txt' };
    events.emit('host-1', { event: 'fileTree', data: keepEvent });
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(keepEvent);

    wc.emit('did-navigate', {}, 'https://app.local/');
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
        workdir: '/repo',
        consumerId: 'desktop-tree',
      });
    });
    expect(win.listenerCount('closed')).toBe(0);
    expect(wc.listenerCount('did-navigate')).toBe(0);
    expect(wc.listenerCount('render-process-gone')).toBe(0);

    events.emit('host-1', {
      event: 'fileTree',
      data: { workdir: '/repo', type: 'add', relPath: 'stale.txt' },
    });
    expect(onEvent).toHaveBeenCalledTimes(1);

    const onEventReloaded = vi.fn();
    await registry.start(win, 'host-1', '/repo', {}, onEventReloaded);
    request.mockClear();
    wc.emit('render-process-gone');
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith('host-1', 'watchStop', {
        workdir: '/repo',
        consumerId: 'desktop-tree',
      });
    });
    events.emit('host-1', {
      event: 'fileTree',
      data: { workdir: '/repo', type: 'add', relPath: 'after-crash.txt' },
    });
    expect(onEventReloaded).not.toHaveBeenCalled();
  });

  it('getRemoteWatchRegistry 在底层 manager 重建后切换到新实例', () => {
    const first = setup();
    const second = setup();
    const reg1 = getRemoteWatchRegistry(first.mgr);
    const reg1Again = getRemoteWatchRegistry(first.mgr);
    const reg2 = getRemoteWatchRegistry(second.mgr);
    expect(reg1Again).toBe(reg1);
    expect(reg2).not.toBe(reg1);
  });
});
