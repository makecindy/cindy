import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { installPluginUsageForegroundInput } from '../foregroundInput.js';
import { PluginUsageOperations } from '../operations.js';

const state = vi.hoisted(() => ({ locked: false, trusted: true, idleState: vi.fn(() => 'active') }));
vi.mock('electron', () => ({ powerMonitor: { getSystemIdleState: state.idleState } }));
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
  state.idleState.mockImplementation(() => state.locked ? 'locked' : 'active');
  installPluginUsageForegroundInput(win, observe, () => true);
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

it('skips every window and power query after sampling and checks again on a new UTC day or roster revision', async () => {
  const webContents = new EventEmitter();
  const queryWindow = vi.fn();
  const win = {
    webContents,
    isDestroyed: () => { queryWindow(); return false; },
    isVisible: () => { queryWindow(); return true; },
    isFocused: () => { queryWindow(); return true; },
    isMinimized: () => { queryWindow(); return false; },
  } as unknown as BrowserWindow;
  let now = Date.parse('2026-12-04T23:59:59.999Z');
  let admitted = false;
  const queue = new PluginUsageOperations({
    scope: () => ({ key: 'owner', organizationId: null }), allowed: () => true,
    now: () => now, target: () => null, supports: async () => 'legacy', installationPermission: () => null,
    send: async () => ({ format: 'usage-operations-v1', accepted: [], duplicate: [], rejected: [] }),
  });
  const read = vi.fn(async () => ({ identities: [], complete: true }));
  state.idleState.mockClear();
  installPluginUsageForegroundInput(win, () => queue.observeForegroundInput(read),
    () => admitted && queue.needsEnabledSample());
  const keyDown = () => webContents.emit('before-input-event', {}, { type: 'keyDown', isAutoRepeat: false });
  keyDown();
  expect(queryWindow).not.toHaveBeenCalled();
  expect(state.idleState).not.toHaveBeenCalled();
  admitted = true;
  keyDown();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  keyDown();
  webContents.emit('before-mouse-event', {}, { type: 'mouseDown' });
  expect(queryWindow).toHaveBeenCalledTimes(4);
  expect(state.idleState).toHaveBeenCalledOnce();
  now++;
  keyDown();
  expect(state.idleState).toHaveBeenCalledTimes(2);
  read.mockRejectedValueOnce(new Error('roster unavailable'));
  await vi.waitFor(() => expect(queue.needsEnabledSample()).toBe(true));
  keyDown();
  expect(state.idleState).toHaveBeenCalledTimes(3);
  queue.invalidateEnabledSample();
  keyDown();
  expect(state.idleState).toHaveBeenCalledTimes(4);
});
