import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginSessionDragPreview,
  beginSidebarTabDragPreview,
  endSessionDragPreview,
  endSidebarTabDragPreview,
} from '../session-drag-preview';
import { markAppContentWindow } from '../windowFocusClassifier';

const { createWindow, getAllWindows, cursor, warn } = vi.hoisted(() => ({
  createWindow: vi.fn(),
  getAllWindows: vi.fn(),
  cursor: { x: 100, y: 100 },
  warn: vi.fn(),
}));

vi.mock('electron', () => ({
  BrowserWindow: Object.assign(createWindow, { getAllWindows }),
  screen: {
    getCursorScreenPoint: () => cursor,
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 720 } }),
  },
}));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn }) }));
vi.mock('../secondary-windows.js', () => ({ openSessionInNewWindowIfDroppedOutside: vi.fn() }));
vi.mock('../sessionDragReleaseNativeHost.js', () => ({
  SessionDragReleaseNativeHost: class {
    arm = vi.fn();
    disarm = vi.fn();
  },
}));

const palette = { surface: '#fff', border: '#ccc', text: '#111' };
const owner = {
  isDestroyed: () => false,
  isVisible: () => true,
  isMinimized: () => false,
  getBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
} as BrowserWindow;

function queuePreview(load = Promise.resolve()) {
  const preview = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(),
    loadURL: () => load,
    isDestroyed: vi.fn(() => false),
    setIgnoreMouseEvents: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setPosition: vi.fn(),
    setOpacity: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
    close: vi.fn(),
    destroy: vi.fn(),
  });
  preview.destroy.mockImplementation(() => {
    preview.isDestroyed.mockReturnValue(true);
    preview.emit('closed');
  });
  createWindow.mockReturnValueOnce(preview);
  return preview;
}

describe('drag preview BrowserWindow lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    markAppContentWindow(owner);
    getAllWindows.mockReturnValue([owner]);
    cursor.x = 900;
  });

  afterEach(() => {
    endSessionDragPreview(owner);
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('reuses the click-through preview inside one drag without forwarding mouse moves', async () => {
    const preview = queuePreview();
    beginSessionDragPreview(owner, 'Task', 'session', null, palette);
    preview.webContents.emit('did-finish-load');
    await Promise.resolve();
    expect(preview.showInactive).toHaveBeenCalledOnce();
    cursor.x = 100;
    vi.advanceTimersByTime(32);
    expect(preview.hide).toHaveBeenCalledOnce();
    expect(preview.destroy).not.toHaveBeenCalled();
    cursor.x = 900;
    vi.advanceTimersByTime(16);
    expect(preview.showInactive).toHaveBeenCalledTimes(2);
    expect(createWindow).toHaveBeenCalledOnce();
    expect(preview.setIgnoreMouseEvents.mock.calls).toEqual([[true]]);
  });

  it('releases only the stopped preview even when another drag starts before teardown', () => {
    const first = queuePreview();
    beginSessionDragPreview(owner, 'Task', 'session', null, palette);
    expect(createWindow).toHaveBeenCalledWith(expect.objectContaining({ closable: false }));
    endSessionDragPreview(owner);
    endSessionDragPreview(owner);
    expect(first.hide).toHaveBeenCalledOnce();
    expect(first.destroy).not.toHaveBeenCalled();
    const next = queuePreview();
    beginSidebarTabDragPreview(owner, 'Tab', palette);
    vi.advanceTimersByTime(0);
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(first.close).not.toHaveBeenCalled();
    expect(next.destroy).not.toHaveBeenCalled();
    endSidebarTabDragPreview(owner);
    vi.advanceTimersByTime(0);
    expect(next.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroys a hidden tab preview after the 30 second safety timeout', () => {
    cursor.x = 100;
    const preview = queuePreview();
    beginSidebarTabDragPreview(owner, 'Tab', palette);
    vi.advanceTimersByTime(30_032);
    expect(preview.showInactive).not.toHaveBeenCalled();
    expect(preview.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ERR_FAILED', 'ERR_ABORTED'])('ignores %s only for a disposed preview', async (code) => {
    const failure = Object.assign(new Error('load failed'), { code });
    const load = Promise.withResolvers<void>();
    const preview = queuePreview(load.promise);
    beginSidebarTabDragPreview(owner, 'Tab', palette);
    endSidebarTabDragPreview(owner);
    vi.advanceTimersByTime(0);
    load.reject(failure);
    await Promise.resolve();
    expect(preview.showInactive).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    queuePreview(Promise.reject(failure));
    beginSidebarTabDragPreview(owner, 'Tab', palette);
    await Promise.resolve();
    expect(warn).toHaveBeenCalledExactlyOnceWith('session drag preview failed to load', {
      errorName: 'Error',
    });
  });

  it('still reports unrelated failures after teardown', async () => {
    const load = Promise.withResolvers<void>();
    queuePreview(load.promise);
    beginSidebarTabDragPreview(owner, 'Tab', palette);
    endSidebarTabDragPreview(owner);
    vi.advanceTimersByTime(0);
    load.reject(new TypeError('unexpected failure'));
    await Promise.resolve();
    expect(warn).toHaveBeenCalledExactlyOnceWith('session drag preview failed to load', {
      errorName: 'TypeError',
    });
  });
});
