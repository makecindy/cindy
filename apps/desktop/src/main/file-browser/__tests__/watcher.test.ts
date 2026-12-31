import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import type { Matcher } from '@cindy/file-browser-core';

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const h = vi.hoisted(() => ({
  matcherIgnores: vi.fn<Matcher['ignores']>(() => false),
}));

vi.mock('@cindy/file-browser-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/file-browser-core')>();
  return {
    XDT_TMP_SUFFIX: actual.XDT_TMP_SUFFIX,
    WATCH_ALWAYS_IGNORE: actual.WATCH_ALWAYS_IGNORE,
    loadIgnoreMatcher: vi.fn(async () => ({ ignores: h.matcherIgnores })),
  };
});

import { WatcherManager, type WatcherSubscribeFn } from '../watcher';
import type { WatchedFsEvent } from '../../watcher-host/protocol';

function makeWindow(id = 1, opts?: { destroyed?: boolean; withWebContents?: boolean }): BrowserWindow {
  const destroyed = opts?.destroyed ?? false;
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

function setup() {
  const unsubscribe = vi.fn(async () => undefined);
  const calls: Array<{ dir: string; ignore: string[]; onEvents: (e: WatchedFsEvent[]) => void }> =
    [];
  const subscribeFn: WatcherSubscribeFn = vi.fn(async (dir, ignore, onEvents) => {
    calls.push({ dir, ignore, onEvents });
    return { unsubscribe };
  });
  const manager = new WatcherManager(subscribeFn);
  return { manager, subscribeFn, unsubscribe, calls };
}

describe('WatcherManager stop 宽限期', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.matcherIgnores.mockReset();
    h.matcherIgnores.mockReturnValue(false);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('start→stop→start 同 key 宽限期内:只 subscribe 一次,从不 unsubscribe(崩溃场景回归)', async () => {
    const { manager, subscribeFn, unsubscribe } = setup();
    const win = makeWindow();
    await manager.start(win, 'D:/repo', {}, vi.fn());
    await manager.stop(win.id, 'D:/repo');
    await vi.advanceTimersByTimeAsync(10);
    await manager.start(win, 'D:/repo', {}, vi.fn());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(win.listenerCount('closed')).toBe(1);
  });

  it('stop 宽限过后真正 unsubscribe;再 start 重新 subscribe', async () => {
    const { manager, subscribeFn, unsubscribe, calls } = setup();
    const win = makeWindow();
    win.on('closed', vi.fn());
    const onEvent = vi.fn();
    for (let cycle = 0; cycle < 20; cycle++) {
      await manager.start(win, 'D:/repo', {}, onEvent);
      await manager.stop(win.id, 'D:/repo');
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(win.listenerCount('closed')).toBe(1);
    await manager.start(win, 'D:/repo', {}, onEvent);
    calls[20].onEvents([{ type: 'create', path: 'D:/repo/a.txt' }]);
    expect(onEvent).toHaveBeenCalledOnce();
    win.emit('closed');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).toHaveBeenCalledTimes(21);
    expect(subscribeFn).toHaveBeenCalledTimes(21);
  });

  it('宽限定时器触发后再 start → 先停旧订阅再重新 subscribe', async () => {
    const { manager, subscribeFn, unsubscribe } = setup();
    const win = makeWindow();
    await manager.start(win, 'D:/repo', {}, vi.fn());
    await manager.stop(win.id, 'D:/repo');
    vi.advanceTimersByTime(1_500);
    await manager.start(win, 'D:/repo', {}, vi.fn());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribeFn).toHaveBeenCalledTimes(2);
  });

  it('重复 stop 幂等(不叠加定时器)', async () => {
    const { manager, unsubscribe } = setup();
    const win = makeWindow();
    await manager.start(win, 'D:/repo', {}, vi.fn());
    await manager.stop(win.id, 'D:/repo');
    await manager.stop(win.id, 'D:/repo');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('订阅失败时队列清理 promise 不产生 unhandled rejection', async () => {
    const err = new Error('boom');
    const subscribeFn: WatcherSubscribeFn = vi.fn(async () => {
      throw err;
    });
    const manager = new WatcherManager(subscribeFn);
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);

    await expect(manager.start(makeWindow(), 'D:/repo', {}, vi.fn())).rejects.toThrow('boom');
    await vi.advanceTimersByTimeAsync(10);

    expect(unhandled).not.toHaveBeenCalled();
    process.off('unhandledRejection', unhandled);
  });

  it('start 未完成前到达的 stop 会排队保留停止意图', async () => {
    const unsubscribe = vi.fn(async () => undefined);
    let resolveSubscribe!: (handle: { unsubscribe: () => Promise<void> }) => void;
    const subscribeFn: WatcherSubscribeFn = vi.fn(
      () =>
        new Promise<{ unsubscribe: () => Promise<void> }>((resolve) => {
          resolveSubscribe = resolve;
        }),
    );
    const manager = new WatcherManager(subscribeFn);
    const win = makeWindow();

    const startPromise = manager.start(win, 'D:/repo', {}, vi.fn());
    const stopPromise = manager.stop(win.id, 'D:/repo');
    await vi.advanceTimersByTimeAsync(10);
    expect(unsubscribe).not.toHaveBeenCalled();

    resolveSubscribe({ unsubscribe });
    await startPromise;
    await stopPromise;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('窗口在订阅启动期间关闭，立即释放迟到的句柄', async () => {
    const win = makeWindow();
    const unsubscribe = vi.fn(async () => undefined);
    const manager = new WatcherManager(async () => {
      vi.spyOn(win, 'isDestroyed').mockReturnValue(true);
      win.emit('closed');
      return { unsubscribe };
    });

    await manager.start(win, 'D:/repo', {}, vi.fn());

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(win.listenerCount('closed')).toBe(0);
    await manager.stop(win.id, 'D:/repo');
    await vi.runAllTimersAsync();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('hideMetaFiles 变化触发完整重建(先拆后建,不吃宽限复用)', async () => {
    const { manager, subscribeFn, unsubscribe } = setup();
    const win = makeWindow();
    await manager.start(win, 'D:/repo', { hideMetaFiles: true }, vi.fn());
    await manager.start(win, 'D:/repo', { hideMetaFiles: false }, vi.fn());
    expect(win.listenerCount('closed')).toBe(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribeFn).toHaveBeenCalledTimes(2);
  });

  it('showIgnoredDirs 变化同样触发重建,相同则复用', async () => {
    const { manager, subscribeFn, unsubscribe } = setup();
    const win = makeWindow();
    await manager.start(win, 'D:/repo', { showIgnoredDirs: false }, vi.fn());
    await manager.start(win, 'D:/repo', { showIgnoredDirs: false }, vi.fn());
    expect(subscribeFn).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();

    await manager.start(win, 'D:/repo', { showIgnoredDirs: true }, vi.fn());
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(subscribeFn).toHaveBeenCalledTimes(2);
  });

  it('ALWAYS 目录当前不存在也进 ignore 名单(开关打开时)', async () => {
    const { manager, calls } = setup();
    const workdir = path.join(path.sep, 'no-such-workdir-reveal');
    await manager.start(makeWindow(), workdir, { showIgnoredDirs: true }, vi.fn());
    expect(calls[0].ignore).toEqual(
      expect.arrayContaining([
        '**/[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]/*',
        '**/[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]/**/*',
        '**/[lL][iI][bB][rR][aA][rR][yY]/*',
        '**/[lL][iI][bB][rR][aA][rR][yY]/**/*',
        '**/.[gG][iI][tT]/*',
        '**/.[gG][iI][tT]/**/*',
      ]),
    );
    expect(calls[0].ignore).not.toContain('**/[dD][iI][sS][tT]/*');
  });

  it('开关关闭时同样无条件带上 ALWAYS(目录稍后才出现也不漏)', async () => {
    const { manager, calls } = setup();
    const workdir = path.join(path.sep, 'no-such-workdir-hidden');
    await manager.start(makeWindow(), workdir, { showIgnoredDirs: false }, vi.fn());
    expect(calls[0].ignore).toEqual(
      expect.arrayContaining([
        '**/[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]/*',
        '**/[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]/**/*',
        '**/[lL][iI][bB][rR][aA][rR][yY]/*',
        '**/[lL][iI][bB][rR][aA][rR][yY]/**/*',
        '**/[dD][iI][sS][tT]/*',
        '**/[dD][iI][sS][tT]/**/*',
      ]),
    );
  });

  it('预过滤用 glob 覆盖任意层级,且不吞目录自身事件', async () => {
    const { manager, calls } = setup();
    await manager.start(makeWindow(), 'D:/repo', { showIgnoredDirs: false }, vi.fn());
    expect(calls[0].ignore).toContain('**/[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]/*');
    expect(calls[0].ignore).toContain('**/[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]/**/*');
    expect(calls[0].ignore).toContain('**/[lL][iI][bB][rR][aA][rR][yY]/*');
    expect(calls[0].ignore).toContain('**/[lL][iI][bB][rR][aA][rR][yY]/**/*');
    expect(calls[0].ignore).not.toContain('**/node_modules/**');
    expect(calls[0].ignore).not.toContain(path.join('D:/repo', 'node_modules'));
  });

  it('在原生订阅前排除隐藏目录的子树，显示忽略目录时恢复监听', async () => {
    const { manager, calls } = setup();
    const win = makeWindow();
    const workdir = path.resolve('repo');
    await manager.start(win, workdir, {}, vi.fn());
    await manager.start(win, workdir, { showIgnoredDirs: true }, vi.fn());

    const filtered = (index: number, relPath: string) =>
      calls[index].ignore.some((pattern) => path.posix.matchesGlob(relPath, pattern));
    for (const dir of ['.venv', 'pkg/TARGET', 'tools/.cache', 'src/__pycache__', 'vendor', 'out']) {
      expect(filtered(0, dir)).toBe(false);
      expect(filtered(0, `${dir}/child`)).toBe(true);
      expect(filtered(0, `${dir}/child/nested`)).toBe(true);
      expect(filtered(1, `${dir}/child/nested`)).toBe(false);
    }
    for (const index of [0, 1]) {
      expect(filtered(index, 'pkg/targeted/src')).toBe(false);
      expect(filtered(index, 'pkg/node_modules/dep')).toBe(true);
    }
  });

  it('预过滤 glob 折叠大小写:变体目录名同样命中', async () => {
    const { manager, calls } = setup();
    await manager.start(makeWindow(), 'D:/repo', { showIgnoredDirs: true }, vi.fn());
    const ignore = calls[0].ignore;
    for (const name of [
      '[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]',
      '[lL][iI][bB][rR][aA][rR][yY]',
    ]) {
      expect(ignore).toContain(`**/${name}/*`);
      expect(ignore).toContain(`**/${name}/**/*`);
    }
    expect(ignore).not.toContain('**/node_modules/*');
    expect(ignore).not.toContain('**/Library/*');
  });

  it('不同 window 同 workdir 互不干扰(key 维度 window×workdir)', async () => {
    const { manager, subscribeFn, unsubscribe } = setup();
    await manager.start(makeWindow(1), 'D:/repo', {}, vi.fn());
    await manager.start(makeWindow(2), 'D:/repo', {}, vi.fn());
    expect(subscribeFn).toHaveBeenCalledTimes(2);
    await manager.stop(1, 'D:/repo');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('已销毁窗口调用 start 直接跳过, 不触发底层订阅也不残留监听', async () => {
    const { manager, subscribeFn } = setup();
    const win = makeWindow(1, { destroyed: true, withWebContents: true });

    await manager.start(win, 'D:/repo', {}, vi.fn());

    expect(subscribeFn).not.toHaveBeenCalled();
    expect(win.listenerCount('closed')).toBe(0);
    expect((win.webContents as unknown as EventEmitter).listenerCount('render-process-gone')).toBe(0);
  });

  it('长生命周期窗口渲染进程崩溃或主框架跨文档导航提交时立即释放本地监听, 未提交/同文档/子框架导航不误停', async () => {
    const { manager, subscribeFn, unsubscribe, calls } = setup();
    const win = makeWindow(1, { withWebContents: true });
    const wc = win.webContents as unknown as EventEmitter;
    const onEvent = vi.fn();
    const workdir = path.join(path.sep, 'repo');

    await manager.start(win, workdir, {}, onEvent);
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    wc.emit('did-navigate-in-page', {}, 'https://app.local/#section', true);
    wc.emit('did-frame-navigate', {}, 'https://sub.local/', 200, 'OK', false);
    expect(unsubscribe).not.toHaveBeenCalled();

    calls[0].onEvents([{ type: 'create', path: path.join(workdir, 'keep.txt') }]);
    expect(onEvent).toHaveBeenCalledTimes(1);

    wc.emit('did-navigate', {}, 'https://app.local/');
    await vi.waitFor(() => {
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
    expect(win.listenerCount('closed')).toBe(0);
    expect(wc.listenerCount('did-navigate')).toBe(0);
    expect(wc.listenerCount('render-process-gone')).toBe(0);

    calls[0].onEvents([{ type: 'create', path: path.join(workdir, 'stale.txt') }]);
    expect(onEvent).toHaveBeenCalledTimes(1);

    const onEventAfterReload = vi.fn();
    await manager.start(win, workdir, {}, onEventAfterReload);
    expect(subscribeFn).toHaveBeenCalledTimes(2);
    wc.emit('render-process-gone');
    await vi.waitFor(() => {
      expect(unsubscribe).toHaveBeenCalledTimes(2);
    });
    calls[1].onEvents([{ type: 'create', path: path.join(workdir, 'after-crash.txt') }]);
    expect(onEventAfterReload).not.toHaveBeenCalled();
    expect(win.listenerCount('closed')).toBe(0);
    expect(wc.listenerCount('render-process-gone')).toBe(0);
  });

  it('订阅启动期间渲染进程崩溃, 立即释放迟到句柄且不泄漏窗口与 webContents 监听', async () => {
    const win = makeWindow(1, { withWebContents: true });
    const wc = win.webContents as unknown as EventEmitter;
    const unsubscribe = vi.fn(async () => undefined);
    const manager = new WatcherManager(async () => {
      wc.emit('render-process-gone');
      return { unsubscribe };
    });

    await manager.start(win, 'D:/repo', {}, vi.fn());

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(win.listenerCount('closed')).toBe(0);
    expect(wc.listenerCount('render-process-gone')).toBe(0);
    expect(wc.listenerCount('did-navigate')).toBe(0);
    expect(wc.listenerCount('destroyed')).toBe(0);
  });
});

describe('WatcherManager 事件映射与过滤', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    h.matcherIgnores.mockReset();
    h.matcherIgnores.mockReturnValue(false);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('create/update/delete → add/change/unlink,相对路径 POSIX 化', async () => {
    const { manager, calls } = setup();
    const onEvent = vi.fn();
    const workdir = path.join(path.sep, 'repo');
    await manager.start(makeWindow(), workdir, {}, onEvent);
    calls[0].onEvents([
      { type: 'create', path: path.join(workdir, 'src', 'a.ts') },
      { type: 'update', path: path.join(workdir, 'b.md') },
      { type: 'delete', path: path.join(workdir, 'c.txt') },
    ]);
    expect(onEvent).toHaveBeenCalledTimes(3);
    expect(onEvent).toHaveBeenNthCalledWith(1, { workdir, type: 'add', relPath: 'src/a.ts' });
    expect(onEvent).toHaveBeenNthCalledWith(2, { workdir, type: 'change', relPath: 'b.md' });
    expect(onEvent).toHaveBeenNthCalledWith(3, { workdir, type: 'unlink', relPath: 'c.txt' });
  });

  it('删除事件仅转换系统目录分隔符，保留 POSIX 文件名中的反斜杠', async () => {
    const { manager, calls } = setup();
    const workdir = path.join(path.sep, 'repo');
    const onEvent = vi.fn();
    const name = 'notes\\draft.md';
    await manager.start(makeWindow(), workdir, {}, onEvent);
    calls[0].onEvents([
      { type: 'delete', path: path.join(workdir, name) },
      { type: 'delete', path: path.join(workdir, 'notes', 'draft.md') },
    ]);

    const expected = path.sep === '/' ? name : 'notes/draft.md';
    expect(h.matcherIgnores).toHaveBeenNthCalledWith(1, expected, false);
    expect(onEvent.mock.calls).toEqual([
      [{ workdir, type: 'unlink', relPath: expected }],
      [{ workdir, type: 'unlink', relPath: 'notes/draft.md' }],
    ]);
  });

  it('.xdt-tmp 中间产物 / workdir 外路径 / matcher 命中 → 全部拦截', async () => {
    const { manager, calls } = setup();
    const onEvent = vi.fn();
    const workdir = path.join(path.sep, 'repo');
    await manager.start(makeWindow(), workdir, {}, onEvent);
    h.matcherIgnores.mockImplementation((rel: string) => rel === 'debug.log');
    calls[0].onEvents([
      { type: 'create', path: path.join(workdir, `x${'.xdt-tmp'}`) },
      { type: 'create', path: path.join(path.sep, 'elsewhere', 'y.txt') },
      { type: 'create', path: path.join(workdir, 'debug.log') },
    ]);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('asks no reloaded, crashed or destroyed page to reread, and asks the replacement once', async () => {
    const resyncs: Array<() => void> = [];
    const unsubscribe = vi.fn(async () => undefined);
    const manager = new WatcherManager(async (_dir, _ignore, _onEvents, _onError, onResync) => {
      resyncs.push(onResync!);
      return { unsubscribe };
    });
    for (const [index, leave] of ['did-navigate', 'render-process-gone', 'destroyed'].entries()) {
      const win = makeWindow(index + 1, { withWebContents: true });
      const wc = win.webContents as unknown as EventEmitter;
      const before = vi.fn();
      const after = vi.fn();
      await manager.start(win, 'D:/repo', {}, before);
      const stale = resyncs.at(-1)!;
      wc.emit(leave);
      stale();
      await manager.start(win, 'D:/repo', {}, after);
      stale();
      expect(before).not.toHaveBeenCalled();
      expect(after).not.toHaveBeenCalled();
      resyncs.at(-1)!();
      expect(after).toHaveBeenCalledExactlyOnceWith({ workdir: 'D:/repo', type: 'rescan', relPath: '' });
    }
    expect(resyncs).toHaveLength(6);
    expect(unsubscribe).toHaveBeenCalledTimes(3);
  });

  it('asks nothing of a page whose contents are destroyed before the window is', async () => {
    let resync!: () => void;
    const manager = new WatcherManager(async (_dir, _ignore, _onEvents, _onError, onResync) => {
      resync = onResync!;
      return { unsubscribe: async () => undefined };
    });
    const win = makeWindow(1, { withWebContents: true });
    const onEvent = vi.fn();
    await manager.start(win, 'D:/repo', {}, onEvent);
    (win.webContents as unknown as { isDestroyed(): boolean }).isDestroyed = () => true;
    resync();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('turns a resync into one rescan event and keeps other watcher errors as log only', async () => {
    let fail!: (message: string) => void;
    let resync!: () => void;
    const manager = new WatcherManager(async (_dir, _ignore, _onEvents, onError, onResync) => {
      fail = onError;
      resync = onResync!;
      return { unsubscribe: async () => undefined };
    });
    const onEvent = vi.fn();
    await manager.start(makeWindow(), 'D:/repo', {}, onEvent);
    fail('watcher host degraded');
    expect(onEvent).not.toHaveBeenCalled();
    resync();
    expect(onEvent).toHaveBeenCalledExactlyOnceWith({ workdir: 'D:/repo', type: 'rescan', relPath: '' });
  });
});
