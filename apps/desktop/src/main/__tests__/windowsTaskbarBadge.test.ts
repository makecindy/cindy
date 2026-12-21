import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const mocks = vi.hoisted(() => {
  const rendered = new Map<string, Buffer>();
  const labelOf = (count: number) => (count > 99 ? '99+' : String(count));
  const state = {
    gate: null as Promise<void> | null,
    failure: null as Error | null,
  };
  const collect = (count: number, scales: readonly number[]) => {
    const images = new Map<number, Buffer>();
    for (const scale of scales) {
      const png = rendered.get(`${labelOf(count)}@${scale}`);
      if (!png) return null;
      images.set(scale, png);
    }
    return images;
  };
  return {
    rendered,
    state,
    load: vi.fn(),
    warn: vi.fn(),
    displays: vi.fn(),
    fork: vi.fn(),
    cached: vi.fn(collect),
    render: vi.fn(async (count: number, scales: readonly number[]) => {
      if (state.gate) await state.gate;
      if (state.failure) throw state.failure;
      for (const scale of scales) {
        rendered.set(`${labelOf(count)}@${scale}`, Buffer.from(`${labelOf(count)}@${scale}`));
      }
      return collect(count, scales)!;
    }),
  };
});
const { screen } = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  return { screen: new EventEmitter() };
});
vi.mock('electron', () => ({ screen: Object.assign(screen, { getAllDisplays: mocks.displays }) }));
vi.mock('../logger', () => ({ createLogger: () => ({ warn: mocks.warn }) }));
vi.mock('../windowsTaskbarNative', () => ({ loadWindowsTaskbarNative: mocks.load }));
vi.mock('../windowsBadgeRenderHost', () => ({ forkWindowsBadgeRenderProcess: mocks.fork }));
vi.mock('../windowsBadgeIcon', () => ({
  WINDOWS_BADGE_SCALE_FACTORS: [1, 1.25, 1.5, 2, 3],
  createWindowsBadgeRenderer: () => ({ cached: mocks.cached, render: mocks.render }),
  createWindowsBadgeIcon: (images: Map<number, Buffer>) => `fallback:${images.get(1)?.toString()}`,
}));
import { setWindowsTaskbarBadge } from '../windowsTaskbarBadge';

class Window extends EventEmitter {
  destroyed = false;
  setOverlayIcon = vi.fn();
  getNativeWindowHandle = () => Buffer.alloc(8, 1);
  isDestroyed = () => this.destroyed;
  hookWindowMessage = vi.fn();
  badge(count: number, description = `Attention: ${count}`) {
    setWindowsTaskbarBadge(this as unknown as BrowserWindow, count, count ? description : '');
  }
  close() {
    this.destroyed = true;
    this.emit('closed');
  }
}
const native = { setOverlayIcon: vi.fn(), taskbarButtonCreatedMessage: () => 0xc123 };
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};
function hold(): () => void {
  let release!: () => void;
  mocks.state.gate = new Promise<void>((resolve) => {
    release = () => {
      mocks.state.gate = null;
      resolve();
    };
  });
  return release;
}
const platform = process.platform;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rendered.clear();
  mocks.state.gate = null;
  mocks.state.failure = null;
  screen.removeAllListeners();
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  mocks.displays.mockReturnValue([{ scaleFactor: 1.5 }]);
  mocks.load.mockResolvedValue(native);
  native.setOverlayIcon.mockReset();
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
});

describe('DPI-aware Windows taskbar badge', () => {
  it('delivers the densest monitor image to the Shell from the isolated renderer with the exact count description', async () => {
    mocks.displays.mockReturnValue([{ scaleFactor: 1.25 }, { scaleFactor: 2.5 }]);
    const win = new Window();
    win.badge(123);
    expect(mocks.render).toHaveBeenLastCalledWith(123, [1, 1.25, 1.5, 2, 3, 2.5]);
    await flush();
    expect(win.setOverlayIcon).toHaveBeenCalledWith('fallback:99+@1', 'Attention: 123');
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('99+@2.5'),
      'Attention: 123',
    );
    win.setOverlayIcon.mockClear();
    win.badge(124);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('99+@2.5'),
      'Attention: 124',
    );
    win.badge(12);
    await flush();
    expect(win.setOverlayIcon).not.toHaveBeenCalled();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('12@2.5'),
      'Attention: 12',
    );
  });

  it('keeps one render in flight and paints only the latest count, including a clear', async () => {
    const release = hold();
    const win = new Window();
    win.badge(3);
    win.badge(4);
    win.badge(0);
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith(null, '');
    release();
    await flush();
    expect(mocks.render).toHaveBeenCalledTimes(1);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith(null, '');

    const second = hold();
    win.badge(5);
    win.badge(6);
    second();
    await flush();
    expect(mocks.render.mock.calls.map(([count]) => count)).toEqual([3, 5, 6]);
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('6@1.5'),
      'Attention: 6',
    );
  });

  it('does not render or load native code for an empty badge, nor repaint a destroyed window', async () => {
    const empty = new Window();
    empty.badge(0);
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    const win = new Window();
    win.badge(1);
    win.close();
    await flush();
    expect(native.setOverlayIcon).not.toHaveBeenCalled();
    expect(win.setOverlayIcon).not.toHaveBeenCalled();
    expect(win.hookWindowMessage).not.toHaveBeenCalled();
    empty.close();
    expect(screen.eventNames()).toEqual([]);
  });

  it('redraws after display and Shell changes without changing or flashing the count', async () => {
    const win = new Window();
    win.badge(7);
    await flush();
    mocks.displays.mockReturnValue([{ scaleFactor: 1.75 }]);
    screen.emit('display-metrics-changed');
    await flush();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('7@1.75'),
      'Attention: 7',
    );
    mocks.displays.mockReturnValue([{ scaleFactor: Number.NaN }, { scaleFactor: 1.75 }]);
    expect(() => screen.emit('display-added')).not.toThrow();
    native.setOverlayIcon.mockClear();
    win.hookWindowMessage.mock.calls[0][1]();
    await flush();
    expect(native.setOverlayIcon).toHaveBeenCalledTimes(1);
    expect(native.setOverlayIcon).not.toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.anything(),
    );
    win.close();
    expect(screen.eventNames()).toEqual([]);
  });

  it('clears instead of showing a stale number when the isolated renderer fails, and retries once the count changes, even back through zero', async () => {
    const win = new Window();
    win.badge(2);
    await flush();
    mocks.state.failure = new Error('renderer exited with code 3221225477');
    win.badge(3);
    await flush();
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      null,
      'Attention: 3',
    );
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    win.badge(3);
    screen.emit('display-metrics-changed');
    await flush();
    expect(mocks.render).toHaveBeenCalledTimes(2);
    mocks.state.failure = null;
    win.badge(0);
    win.badge(3);
    await flush();
    expect(mocks.render).toHaveBeenCalledTimes(3);
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('3@1.5'),
      'Attention: 3',
    );
    mocks.state.failure = new Error('renderer timed out');
    win.badge(4);
    await flush();
    mocks.state.failure = null;
    win.badge(4);
    await flush();
    expect(mocks.render).toHaveBeenCalledTimes(4);
    win.badge(5);
    await flush();
    expect(mocks.render).toHaveBeenCalledTimes(5);
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
      win.getNativeWindowHandle(),
      Buffer.from('5@1.5'),
      'Attention: 5',
    );
  });

  it('falls back after native load failure without repeated builds or warnings', async () => {
    mocks.load.mockRejectedValue(new Error('unavailable'));
    const win = new Window();
    win.badge(3);
    await flush();
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith('fallback:3@1', 'Attention: 3');
    win.badge(4);
    await flush();
    win.badge(0);
    expect(mocks.load).toHaveBeenCalledTimes(1);
    expect(mocks.warn).toHaveBeenCalledTimes(1);
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith(null, '');
  });

  it('recovers from a transient native failure and can still clear the badge', async () => {
    const win = new Window();
    win.badge(2);
    await flush();
    native.setOverlayIcon.mockImplementationOnce(() => {
      throw new Error('Shell restarting');
    });
    win.badge(2, 'Attention again');
    expect(win.setOverlayIcon).toHaveBeenLastCalledWith('fallback:2@1', 'Attention again');
    win.badge(0);
    expect(native.setOverlayIcon).toHaveBeenLastCalledWith(win.getNativeWindowHandle(), null, '');
  });

  it('leaves non-Windows platforms untouched', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    const win = new Window();
    win.badge(2);
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.load).not.toHaveBeenCalled();
    expect(win.setOverlayIcon).not.toHaveBeenCalled();
    expect(screen.eventNames()).toEqual([]);
  });
});
