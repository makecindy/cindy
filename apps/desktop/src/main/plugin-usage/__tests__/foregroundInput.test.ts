import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { installPluginUsageForegroundInput } from '../foregroundInput.js';

const state = vi.hoisted(() => ({ locked: false, trusted: true }));
vi.mock('electron', () => ({ powerMonitor: { getSystemIdleState: () => state.locked ? 'locked' : 'active' } }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ isTrustedAppRendererWindow: () => state.trusted }));

it('observes deliberate native input only in the visible, focused, trusted app', () => {
  const webContents = new EventEmitter();
  const observe = vi.fn();
  let visible = false;
  let focused = false;
  let minimized = false;
  const win = {
    webContents,
    isDestroyed: () => false,
    isVisible: () => visible,
    isFocused: () => focused,
    isMinimized: () => minimized,
  } as unknown as BrowserWindow;
  installPluginUsageForegroundInput(win, observe);
  const keyDown = (isAutoRepeat = false) => webContents.emit('before-input-event', {}, { type: 'keyDown', isAutoRepeat });
  keyDown();
  visible = true;
  keyDown();
  focused = true;
  minimized = true;
  keyDown();
  minimized = false;
  state.trusted = false;
  keyDown();
  state.trusted = true;
  state.locked = true;
  keyDown();
  state.locked = false;
  webContents.emit('focus');
  webContents.emit('before-mouse-event', {}, { type: 'mouseMove' });
  webContents.emit('before-input-event', {}, { type: 'keyUp' });
  keyDown(true);
  expect(observe).not.toHaveBeenCalled();
  keyDown();
  webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
  expect(observe).toHaveBeenCalledTimes(2);
});
