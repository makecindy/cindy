import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';
import { createSoftwareCompositingSubscription } from '../../preload/softwareCompositing';
import { SOFTWARE_COMPOSITING_CHANGED } from '../../shared/windowBackdrop';
import { registerGpuCompositingBroadcast } from '../gpuCompositingBroadcast';

const mocks = vi.hoisted(() => ({
  status: vi.fn(), windows: vi.fn(), trusted: vi.fn(), warn: vi.fn(),
}));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), { getGPUFeatureStatus: mocks.status }),
    BrowserWindow: { getAllWindows: mocks.windows },
    ipcRenderer: new EventEmitter(),
  };
});
vi.mock('../security/trustedAppRenderer.js', () => ({ isTrustedAppRendererWindow: mocks.trusted }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn: mocks.warn }) }));

beforeEach(async () => {
  const { app, ipcRenderer } = await import('electron');
  app.removeAllListeners();
  ipcRenderer.removeAllListeners();
  vi.clearAllMocks();
});

async function setup() {
  const { app, ipcRenderer } = await import('electron');
  const send = vi.fn((channel: string, value: boolean) => ipcRenderer.emit(channel, {}, value));
  const query = vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue('ANGLE (Intel, Intel UHD Graphics, OpenGL)');
  const win = { webContents: Object.assign(new EventEmitter(), { send, executeJavaScriptInIsolatedWorld: query }) };
  const other = { webContents: { send: vi.fn() } };
  mocks.windows.mockReturnValue([win, other]);
  mocks.trusted.mockImplementation(candidate => candidate === win);
  registerGpuCompositingBroadcast();
  app.emit('browser-window-created', {}, win);
  const update = async (gpu_compositing: string) => {
    mocks.status.mockReturnValue({ gpu_compositing });
    app.emit('gpu-info-update');
    await Promise.resolve();
  };
  return { win, other, query, send, update };
}

it('waits for GPU updates and replays only confirmed changes to trusted windows and late subscribers', async () => {
  const { ipcRenderer } = await import('electron');
  const { win, other, send, update } = await setup();
  win.webContents.emit('did-finish-load');
  expect(mocks.status).not.toHaveBeenCalled();
  const subscribe = createSoftwareCompositingSubscription();
  await update('unknown');
  expect(send).not.toHaveBeenCalled();
  await update('disabled_software');
  const listener = vi.fn();
  const off = subscribe(listener);
  expect(listener.mock.calls).toEqual([[true]]);
  await update('unavailable_software');
  ipcRenderer.emit(SOFTWARE_COMPOSITING_CHANGED, {}, 'false');
  expect(send).toHaveBeenCalledTimes(1);
  await update('enabled');
  expect(listener.mock.calls).toEqual([[true], [false]]);
  off();
  await update('unavailable_software');
  expect(listener).toHaveBeenCalledTimes(2);
  const afterReload = vi.fn();
  createSoftwareCompositingSubscription()(afterReload);
  win.webContents.emit('did-finish-load');
  expect(afterReload.mock.calls).toEqual([[true]]);
  expect(other.webContents.send).not.toHaveBeenCalled();
});

it.each([
  'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)',
  'llvmpipe (LLVM 19.1, 256 bits)',
  'softpipe',
  'Software Rasterizer',
  'ANGLE (Microsoft, Microsoft Basic Render Driver, D3D11)',
])('keeps static snow for the actual CPU renderer %s even when compositing is enabled', async renderer => {
  const { query, send, win, update } = await setup();
  query.mockResolvedValue(renderer);
  await update('enabled');
  expect(send.mock.calls).toEqual([[SOFTWARE_COMPOSITING_CHANGED, true]]);
  const late = vi.fn();
  createSoftwareCompositingSubscription()(late);
  win.webContents.emit('did-finish-load');
  expect(late).toHaveBeenCalledWith(true);
  expect(query.mock.calls[0]?.[0]).toBe(998);
});

it('ignores stale renderer results after a newer GPU update or an unknown transition', async () => {
  const { query, send, update } = await setup();
  let finishOld!: (renderer: string) => void;
  query.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  await update('enabled');
  query.mockResolvedValue('SwiftShader');
  await update('enabled');
  finishOld('ANGLE (NVIDIA, GeForce, OpenGL)');
  await Promise.resolve();
  expect(send.mock.calls).toEqual([[SOFTWARE_COMPOSITING_CHANGED, true]]);
  query.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  await update('enabled');
  await update('unknown');
  finishOld('ANGLE (AMD, Radeon, OpenGL)');
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(1);
  query.mockResolvedValue('ANGLE (Apple, Apple M4, Metal)');
  await update('enabled');
  expect(send).toHaveBeenLastCalledWith(SOFTWARE_COMPOSITING_CHANGED, false);
});

it('preserves confirmed state on unavailable or failed probes and suppresses repeated diagnostics', async () => {
  const { query, send, update } = await setup();
  await update('disabled_software');
  query.mockResolvedValue(null);
  await update('enabled');
  query.mockRejectedValue(new Error('probe rejected'));
  await update('enabled');
  await update('enabled');
  expect(send.mock.calls).toEqual([[SOFTWARE_COMPOSITING_CHANGED, true]]);
  expect(mocks.warn).toHaveBeenCalledTimes(1);
  query.mockResolvedValue('ANGLE (Intel, Intel UHD Graphics, OpenGL)');
  await update('enabled');
  expect(send).toHaveBeenLastCalledWith(SOFTWARE_COMPOSITING_CHANGED, false);
});

it('waits for a trusted loaded window and rejects a result from a window that lost trust', async () => {
  const { win, query, send, update } = await setup();
  mocks.trusted.mockReturnValue(false);
  await update('enabled');
  expect(query).not.toHaveBeenCalled();
  mocks.trusted.mockImplementation(candidate => candidate === win);
  let finish!: (renderer: string) => void;
  query.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  win.webContents.emit('did-finish-load');
  mocks.trusted.mockReturnValue(false);
  finish('SwiftShader');
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
});
