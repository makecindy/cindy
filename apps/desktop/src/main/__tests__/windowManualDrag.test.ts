import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DragWindowLike, ScreenLike } from '../windowManualDrag';
import { WindowManualDragController } from '../windowManualDrag';

function makeScreen(workAreaY = 25) {
  const cursor = { x: 500, y: 300 };
  const screen: ScreenLike = {
    getCursorScreenPoint: () => ({ ...cursor }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: workAreaY, width: 1512, height: 900 } }),
  };
  return { screen, cursor };
}

function makeWindow(x = 100, y = 100) {
  const win = {
    destroyed: false,
    maximized: false,
    fullScreen: false,
    position: [x, y] as [number, number],
    size: [813, 607] as [number, number],
    isDestroyed() {
      return this.destroyed;
    },
    isMaximized() {
      return this.maximized;
    },
    isFullScreen() {
      return this.fullScreen;
    },
    getPosition() {
      return [...this.position];
    },
    setPosition(nx: number, ny: number) {
      this.position = [nx, ny];
    },
    getBounds() {
      return { x: this.position[0], y: this.position[1], width: this.size[0], height: this.size[1] };
    },
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.position = [bounds.x, bounds.y];
      this.size = [bounds.width, bounds.height];
    },
  };
  return win satisfies DragWindowLike & Record<string, unknown>;
}

describe('WindowManualDragController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('follows the cursor keeping the grab offset', () => {
    const { screen, cursor } = makeScreen();
    const win = makeWindow(100, 100);
    const controller = new WindowManualDragController(screen, 16);

    controller.start(win);
    expect(controller.isDragging()).toBe(true);

    cursor.x = 700;
    cursor.y = 400;
    vi.advanceTimersByTime(16);
    expect(win.position).toEqual([300, 200]);

    controller.stop();
    expect(controller.isDragging()).toBe(false);

    cursor.x = 900;
    vi.advanceTimersByTime(64);
    expect(win.position).toEqual([300, 200]);
  });

  it('preserves the starting size through movement and stationary polling at fractional DPI', () => {
    const { screen, cursor } = makeScreen();
    const win = makeWindow();
    const updates = vi.spyOn(win, 'setBounds');
    win.setPosition = (x, y) => {
      win.position = [x, y];
      win.size = [win.size[0] + 1, win.size[1] + 1];
    };
    const controller = new WindowManualDragController(screen, 16);

    controller.start(win);
    cursor.x += 40;
    cursor.y += 20;
    vi.advanceTimersByTime(16);
    expect(win.position).toEqual([140, 120]);
    expect(win.size).toEqual([813, 607]);
    vi.advanceTimersByTime(160);
    expect(win.size).toEqual([813, 607]);
    expect(updates).toHaveBeenCalledTimes(1);
    controller.stop();

    win.size = [901, 701];
    controller.start(win);
    cursor.x += 20;
    vi.advanceTimersByTime(32);
    expect(win.position).toEqual([160, 120]);
    expect(win.size).toEqual([901, 701]);
    controller.stop();
  });

  it('delegates native movement until stop or native failure, without writing DIP bounds', () => {
    const { screen } = makeScreen();
    const win = makeWindow();
    const bounds = vi.spyOn(win, 'setBounds');
    const follow = vi.fn(() => true);
    const controller = new WindowManualDragController(screen, 16, 1000, () => follow);
    controller.start(win);
    vi.advanceTimersByTime(16);
    expect(follow).toHaveBeenCalledTimes(1);
    controller.stop();
    vi.advanceTimersByTime(32);
    expect(follow).toHaveBeenCalledTimes(1);

    controller.start(win);
    follow.mockReturnValue(false);
    vi.advanceTimersByTime(16);
    expect(controller.isDragging()).toBe(false);
    expect(bounds).not.toHaveBeenCalled();
  });

  it('hands a system move to the OS without polling or overwriting its snapped bounds', () => {
    const { screen, cursor } = makeScreen();
    const win = makeWindow();
    const bounds = vi.spyOn(win, 'setBounds');
    const controller = new WindowManualDragController(screen, 16, 1000, () => 'system');
    controller.start(win);
    win.position = [0, 0];
    win.size = [960, 1040];
    cursor.x = 0;
    vi.advanceTimersByTime(1100);
    controller.stop(win);
    expect(bounds).not.toHaveBeenCalled();
    expect(win.getBounds()).toEqual({ x: 0, y: 0, width: 960, height: 1040 });
    expect(controller.isDragging()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to fixed bounds when native drag initialization throws', () => {
    const { screen, cursor } = makeScreen();
    const win = makeWindow();
    const error = new Error('GetCursorPos failed');
    const report = vi.fn();
    const controller = new WindowManualDragController(screen, 16, 1000, () => {
      throw error;
    }, report);

    expect(() => controller.start(win)).not.toThrow();
    expect(report).toHaveBeenCalledWith(error);
    cursor.x += 40;
    cursor.y += 20;
    vi.advanceTimersByTime(16);
    expect(win.position).toEqual([140, 120]);
    expect(win.size).toEqual([813, 607]);
    controller.stop(win);
    cursor.x += 40;
    vi.advanceTimersByTime(16);
    expect(win.position).toEqual([140, 120]);
    expect(controller.isDragging()).toBe(false);
  });

  it('clamps window y to the display workArea top (menu bar)', () => {
    const { screen, cursor } = makeScreen(25);
    const win = makeWindow(100, 100);
    const controller = new WindowManualDragController(screen, 16);

    controller.start(win);
    cursor.y = 0;
    vi.advanceTimersByTime(16);
    expect(win.position[1]).toBe(25);
    controller.stop();
  });

  it('ignores start on maximized / fullscreen / destroyed windows', () => {
    const { screen } = makeScreen();
    const controller = new WindowManualDragController(screen, 16);

    const maximized = makeWindow();
    maximized.maximized = true;
    controller.start(maximized);
    expect(controller.isDragging()).toBe(false);

    const fullscreen = makeWindow();
    fullscreen.fullScreen = true;
    controller.start(fullscreen);
    expect(controller.isDragging()).toBe(false);

    const destroyed = makeWindow();
    destroyed.destroyed = true;
    controller.start(destroyed);
    expect(controller.isDragging()).toBe(false);
  });

  it('stops automatically when the window is destroyed mid-drag', () => {
    const { screen, cursor } = makeScreen();
    const win = makeWindow(100, 100);
    const controller = new WindowManualDragController(screen, 16);

    controller.start(win);
    win.destroyed = true;
    cursor.x = 700;
    vi.advanceTimersByTime(32);
    expect(controller.isDragging()).toBe(false);
    expect(win.position).toEqual([100, 100]);
  });

  it('stops after the max-duration fuse when stop never arrives', () => {
    const { screen } = makeScreen();
    const win = makeWindow(100, 100);
    const controller = new WindowManualDragController(screen, 16, 1000);

    controller.start(win);
    vi.advanceTimersByTime(1100);
    expect(controller.isDragging()).toBe(false);
  });

  it('ignores stop from a window that does not own the active drag', () => {
    const { screen, cursor } = makeScreen();
    const winA = makeWindow(100, 100);
    const winB = makeWindow(0, 0);
    const controller = new WindowManualDragController(screen, 16);

    controller.start(winB);
    controller.stop(winA);
    expect(controller.isDragging()).toBe(true);
    cursor.x = 600;
    vi.advanceTimersByTime(16);
    expect(winB.position).toEqual([100, 25]);

    controller.stop(winB);
    expect(controller.isDragging()).toBe(false);

    controller.stop(winA);
    expect(controller.isDragging()).toBe(false);
  });

  it('rejects a start from another window while a drag is active (no preemption)', () => {
    const { screen, cursor } = makeScreen();
    const winA = makeWindow(100, 100);
    const winB = makeWindow(0, 0);
    const controller = new WindowManualDragController(screen, 16);

    controller.start(winB);
    controller.start(winA);

    cursor.x = 600;
    cursor.y = 350;
    vi.advanceTimersByTime(16);
    expect(winA.position).toEqual([100, 100]);
    expect(winB.position).toEqual([100, 50]);

    controller.stop(winB);
    expect(controller.isDragging()).toBe(false);
  });

  it('same-window restart replaces the previous drag (lost-stop self-heal)', () => {
    const { screen, cursor } = makeScreen();
    const win = makeWindow(100, 100);
    const controller = new WindowManualDragController(screen, 16);

    controller.start(win);
    win.position = [200, 200];
    controller.start(win);

    cursor.x = 600;
    cursor.y = 350;
    vi.advanceTimersByTime(16);
    expect(win.position).toEqual([300, 250]);
    controller.stop();
  });
});
