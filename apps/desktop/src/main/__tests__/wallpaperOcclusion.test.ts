import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { watchMacWindowOcclusion } from '../macosDesktopBlur';
import { installWallpaperOcclusion } from '../wallpaperOcclusion';
import { WALLPAPER_OCCLUSION_CHANNEL } from '../../shared/wallpaperOcclusion';

function fixture() {
  const contents = Object.assign(new EventEmitter(), {
    send: vi.fn(),
    isDestroyed: vi.fn(() => false),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: vi.fn(() => false),
    getNativeWindowHandle: vi.fn(() => Buffer.alloc(8)),
  });
  const window = win as unknown as BrowserWindow;
  const stop = vi.fn();
  const watch = vi.fn((_win: BrowserWindow, _callback: (value: boolean) => void) => stop);
  const install = () => installWallpaperOcclusion(window, watch);
  const notify = (value: boolean) => watch.mock.calls[0]![1](value);
  return { win, window, contents, stop, notify, install };
}

describe('wallpaper window occlusion', () => {
  it('replays the initial state on load and reload and sends only wallpaper changes', () => {
    const { install, notify, contents } = fixture();
    const project = install();
    notify(true);
    notify(true);
    contents.emit('did-finish-load');
    project(true);
    notify(false);
    notify(true);
    contents.emit('did-finish-load');
    project(false);
    notify(false);
    expect(contents.send.mock.calls).toEqual(
      [true, true, false, false, true, false].map((value) => [WALLPAPER_OCCLUSION_CHANNEL, value]),
    );
  });

  it.each(['closed', 'destroyed'])(
    'releases once on %s and ignores stale callbacks after replacement',
    (event) => {
      const first = fixture();
      const project = first.install();
      first.notify(true);
      const next = fixture();
      next.install();
      if (event === 'closed') first.win.emit('closed');
      else first.contents.emit('destroyed');
      expect(first.stop).toHaveBeenCalledOnce();
      expect(first.contents.listenerCount('did-finish-load')).toBe(0);
      expect(first.contents.listenerCount('destroyed')).toBe(0);
      expect(first.win.listenerCount('closed')).toBe(0);
      first.notify(false);
      project(true);
      first.contents.emit('did-finish-load');
      next.notify(false);
      expect(first.contents.send.mock.calls).toEqual([[WALLPAPER_OCCLUSION_CHANNEL, true]]);
      expect(next.contents.send.mock.calls).toEqual([[WALLPAPER_OCCLUSION_CHANNEL, false]]);
      expect(next.stop).not.toHaveBeenCalled();
    },
  );

  it('degrades to the existing visibility signals without a working native bridge', () => {
    const { window, win, contents } = fixture();
    const load = vi.fn(() => null);
    expect(watchMacWindowOcclusion(window, vi.fn(), load, 'linux')).toBeNull();
    expect(load).not.toHaveBeenCalled();
    const legacy = { apply: vi.fn(), setSidebar: vi.fn() };
    expect(watchMacWindowOcclusion(window, vi.fn(), () => legacy, 'darwin')).toBeNull();
    const project = installWallpaperOcclusion(window, (target, callback) =>
      watchMacWindowOcclusion(target, callback, load, 'darwin'),
    );
    project(true);
    contents.emit('did-finish-load');
    expect(contents.send).not.toHaveBeenCalled();
    expect(win.getNativeWindowHandle).not.toHaveBeenCalled();
    expect(win.listenerCount('closed')).toBe(0);
  });

  it('does not send on a destroyed window or webContents', () => {
    const { install, notify, win, contents } = fixture();
    install();
    win.isDestroyed.mockReturnValue(true);
    notify(true);
    win.isDestroyed.mockReturnValue(false);
    contents.isDestroyed.mockReturnValue(true);
    notify(false);
    expect(contents.send).not.toHaveBeenCalled();
  });
});
