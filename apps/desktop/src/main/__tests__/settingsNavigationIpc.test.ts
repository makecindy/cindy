import { expect, it, vi } from 'vitest';
import { registerSettingsNavigationIpc } from '../settingsNavigationIpc';
const state = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, target: unknown) => unknown>(), remote: true, trusted: false, open: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: (event: unknown, target: unknown) => unknown) => { state.handlers.set(channel, fn); } } }));
vi.mock('../authManager', () => ({ getDeviceId: () => 'computer-a' }));
vi.mock('../deepLink', () => ({ openMainWindowSettingsNavigation: state.open }));
vi.mock('../security/trustedAppRenderer', () => ({ isTrustedAppRendererEvent: () => state.trusted }));
vi.mock('../device-link/invoke-context', () => ({ getDeviceLinkInvokeContext: () => state.remote ? { channel: 'maker:settings:navigate' } : null }));
vi.mock('../utils/ipcValidate', () => ({ throwIpcError: (code: string) => { throw new Error(code); } }));
it('accepts only a validated navigation intent for this computer', () => {
  registerSettingsNavigationIpc();
  const target = { tab: 'general', deviceId: 'computer-a' };
  const remoteHandler = state.handlers.get('maker:settings:navigate')!;
  expect(remoteHandler(null, target)).toEqual({ ok: true, deviceId: 'computer-a' });
  expect(state.open).toHaveBeenCalledWith(target);
  expect(() => remoteHandler(null, { ...target, deviceId: 'computer-b' })).toThrow('INVALID_PARAMS');
  expect(() => remoteHandler(null, { ...target, command: 'run' })).toThrow('INVALID_PARAMS');
  state.remote = false;
  expect(() => remoteHandler(null, target)).toThrow('PERMISSION_DENIED');
  expect(state.open).toHaveBeenCalledTimes(1);
});
it('allows a trusted app renderer to open local appearance settings', () => {
  registerSettingsNavigationIpc();
  state.trusted = true;
  const localHandler = state.handlers.get('maker:settings:open-local')!;
  expect(localHandler(null, 'appearance')).toEqual({ ok: true, deviceId: 'computer-a' });
  expect(state.open).toHaveBeenCalledWith({ tab: 'appearance', deviceId: 'computer-a' });
});
