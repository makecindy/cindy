import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ fromWebContents: vi.fn() }));
const ipcMain = new EventEmitter();
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: electron.fromWebContents },
  get ipcMain() { return ipcMain; },
}));

import { markAppContentWindow } from '../windowFocusClassifier';
import { WindowManualDragController } from '../windowManualDrag';
import { registerWindowManualDragIpc } from '../windowManualDragIpc';

// #15211 review: exercise the production event listeners and real sender guard.
// Controller/guard suites separately missed an assertion escaping ipcMain.on.
// Minimal failure: a disposed senderFrame getter on a late stop. tier: unit.
// Separate fixture because this tests Electron IPC registration and authorization;
// windowManualDrag.test.ts intentionally has no Electron dependency.
describe('manual window drag IPC', () => {
  const cursor = { x: 500, y: 300 };
  const controller = new WindowManualDragController({
    getCursorScreenPoint: () => ({ ...cursor }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  });

  function windowEvent(trusted = true) {
    const frame = { url: 'http://127.0.0.1:5173/', parent: null };
    const sender = { mainFrame: frame };
    const win = {
      isDestroyed: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      getBounds: () => ({ x: 100, y: 100, width: 800, height: 600 }),
      setBounds: vi.fn(),
    };
    if (trusted) markAppContentWindow(win as never);
    electron.fromWebContents.mockImplementation((contents) => contents === sender ? win : null);
    return { event: { sender, senderFrame: frame }, win };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://127.0.0.1:5173/');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    cursor.x = 500;
    cursor.y = 300;
    registerWindowManualDragIpc(controller);
  });
  afterEach(() => {
    controller.stop();
    ipcMain.removeAllListeners();
    electron.fromWebContents.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each(['start', 'stop'])('ignores a disposed frame on %s without throwing or changing an active drag', (action) => {
    const { event, win } = windowEvent();
    ipcMain.emit('window-drag-move-start', event);
    const lateEvent = { sender: event.sender, get senderFrame() { throw new Error('Render frame was disposed'); } };
    expect(() => ipcMain.emit(`window-drag-move-${action}`, lateEvent)).not.toThrow();
    cursor.x += 40;
    vi.advanceTimersByTime(16);
    expect(win.setBounds).toHaveBeenCalledExactlyOnceWith({ x: 140, y: 100, width: 800, height: 600 }, false);
  });

  it.each(['start', 'stop'])('rejects an unregistered window on %s without moving it', (action) => {
    const { event, win } = windowEvent(false);
    expect(() => ipcMain.emit(`window-drag-move-${action}`, event)).not.toThrow();
    cursor.x += 40;
    vi.advanceTimersByTime(16);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(controller.isDragging()).toBe(false);
  });

  it('moves and stops only the trusted sender window', () => {
    const { event, win } = windowEvent();
    ipcMain.emit('window-drag-move-start', event);
    cursor.x += 40;
    vi.advanceTimersByTime(16);
    expect(win.setBounds).toHaveBeenCalledExactlyOnceWith({ x: 140, y: 100, width: 800, height: 600 }, false);
    ipcMain.emit('window-drag-move-stop', event);
    cursor.x += 40;
    vi.advanceTimersByTime(16);
    expect(win.setBounds).toHaveBeenCalledTimes(1);
    expect(controller.isDragging()).toBe(false);
  });
});
