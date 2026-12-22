import { EventEmitter, getEventListeners } from 'node:events';
import type { BrowserWindow, OpenDialogReturnValue } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resetPluginOpenPanelCacheForTest, showPluginOpenDialog } from '../pluginOpenPanel';

const mocks = vi.hoisted(() => ({
  loadNative: vi.fn(),
  openOwnedPanel: vi.fn(),
  showOpenDialog: vi.fn<() => Promise<OpenDialogReturnValue>>(),
  warn: vi.fn(),
}));

vi.mock('node:module', async importOriginal => ({
  ...await importOriginal<typeof import('node:module')>(),
  createRequire: () => mocks.loadNative,
}));
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/fixture' },
  dialog: { showOpenDialog: mocks.showOpenDialog },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: mocks.warn }),
}));

const cancelled = { canceled: true, filePaths: [] };
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

beforeEach(() => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
  resetPluginOpenPanelCacheForTest();
  mocks.loadNative.mockReset();
  mocks.loadNative.mockImplementation(() => mocks.openOwnedPanel);
  mocks.openOwnedPanel.mockReset();
  mocks.showOpenDialog.mockReset();
  mocks.warn.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

function fixtureWindow() {
  const events = Object.assign(new EventEmitter(), {
    getNativeWindowHandle: () => Buffer.alloc(8),
    isDestroyed: (): boolean => false,
  });
  return { events, parent: events as unknown as BrowserWindow };
}

it('discards a cancelled waiter when the existing sheet ends', async () => {
  const { events, parent } = fixtureWindow();
  const caller = new AbortController();
  mocks.openOwnedPanel
    .mockReturnValueOnce(null)
    .mockImplementation((_handle, open: () => Promise<OpenDialogReturnValue>) => ({ promise: open() }));
  mocks.showOpenDialog.mockResolvedValue(cancelled);

  const result = showPluginOpenDialog(parent, { properties: ['openDirectory'] }, caller.signal);
  expect(mocks.openOwnedPanel).toHaveBeenCalledOnce();
  caller.abort();
  expect(events.listenerCount('sheet-end')).toBe(0);
  expect(events.listenerCount('closed')).toBe(0);
  events.emit('sheet-end');
  await expect(result).resolves.toEqual(cancelled);

  expect(mocks.showOpenDialog).not.toHaveBeenCalled();
});

it('cancels the owned panel and waits for the native promise to settle', async () => {
  const { parent } = fixtureWindow();
  const caller = new AbortController();
  const removeAbortListener = vi.spyOn(caller.signal, 'removeEventListener');
  let finish!: (result: OpenDialogReturnValue) => void;
  mocks.showOpenDialog.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const cancel = vi.fn();
  mocks.openOwnedPanel.mockImplementation((_handle, open: () => Promise<OpenDialogReturnValue>) => ({
    promise: open(),
    cancel,
  }));

  const settled = vi.fn();
  const result = showPluginOpenDialog(parent, { properties: ['openFile'] }, caller.signal);
  void result.then(settled);
  caller.abort();
  await nextTurn();
  expect(cancel).toHaveBeenCalledOnce();
  expect(settled).not.toHaveBeenCalled();
  expect(removeAbortListener).not.toHaveBeenCalled();

  finish(cancelled);
  await expect(result).resolves.toEqual(cancelled);
  expect(removeAbortListener).toHaveBeenCalledWith('abort', cancel);
});

it('does not open a dialog for an already cancelled call', async () => {
  const { parent } = fixtureWindow();
  await expect(showPluginOpenDialog(parent, {}, AbortSignal.abort())).resolves.toEqual(cancelled);
  expect(mocks.openOwnedPanel).not.toHaveBeenCalled();
  expect(mocks.showOpenDialog).not.toHaveBeenCalled();
});

it('discards a waiting request when its parent closes', async () => {
  const { events, parent } = fixtureWindow();
  const caller = new AbortController();
  mocks.openOwnedPanel.mockReturnValueOnce(null);
  const result = showPluginOpenDialog(parent, {}, caller.signal);
  expect(events.listenerCount('closed')).toBe(1);
  events.isDestroyed = () => true;
  events.emit('closed');
  await expect(result).resolves.toEqual(cancelled);
  expect(mocks.openOwnedPanel).toHaveBeenCalledOnce();
  expect(mocks.showOpenDialog).not.toHaveBeenCalled();
  expect(events.listenerCount('sheet-end')).toBe(0);
  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
});

it.each(['resolve', 'reject'] as const)('opens once after sheet-end and removes cancellation on %s', async outcome => {
  const { events, parent } = fixtureWindow();
  const caller = new AbortController();
  const cancel = vi.fn();
  const opened = Promise.withResolvers<void>();
  const panel = Promise.withResolvers<OpenDialogReturnValue>();
  mocks.openOwnedPanel.mockReturnValueOnce(null)
    .mockImplementation((_handle, open: () => Promise<OpenDialogReturnValue>) => ({ promise: open(), cancel }));
  mocks.showOpenDialog.mockImplementation(() => {
    opened.resolve();
    return panel.promise;
  });

  const result = showPluginOpenDialog(parent, {}, caller.signal);
  await nextTurn();
  expect(mocks.showOpenDialog).not.toHaveBeenCalled();
  events.emit('sheet-end');
  await opened.promise;
  expect(mocks.openOwnedPanel).toHaveBeenCalledTimes(2);
  expect(mocks.showOpenDialog).toHaveBeenCalledOnce();
  expect(events.listenerCount('closed')).toBe(0);
  expect(events.listenerCount('sheet-end')).toBe(0);
  expect(getEventListeners(caller.signal, 'abort')).toEqual([cancel]);

  if (outcome === 'resolve') {
    const selection = { canceled: false, filePaths: ['/selected'] };
    panel.resolve(selection);
    await expect(result).resolves.toEqual(selection);
  } else {
    const error = new Error('Dialog failed');
    panel.reject(error);
    await expect(result).rejects.toBe(error);
  }
  expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
  caller.abort();
  expect(cancel).not.toHaveBeenCalled();
});

it.each(['MODULE_NOT_FOUND', 'ENOENT'] as const)(
  'falls back silently without warning when the native panel module is absent (%s)',
  async code => {
    mocks.loadNative.mockImplementation(() => {
      throw Object.assign(new Error('Cannot find module /Users/secret/cindy-plugin-open-panel.node'), { code });
    });
    const selection = { canceled: false, filePaths: ['/picked'] };
    mocks.showOpenDialog.mockResolvedValue(selection);
    const { parent } = fixtureWindow();

    await expect(showPluginOpenDialog(parent, {}, new AbortController().signal)).resolves.toEqual(selection);
    await expect(showPluginOpenDialog(parent, {}, new AbortController().signal)).resolves.toEqual(selection);

    expect(mocks.loadNative).toHaveBeenCalledOnce();
    expect(mocks.showOpenDialog).toHaveBeenCalledTimes(2);
    expect(mocks.warn).not.toHaveBeenCalled();
  },
);

it.each([
  ['ERR_DLOPEN_FAILED', 'DLOPEN_FAILED'],
  ['EACCES', 'ACCESS_DENIED'],
  ['EPERM', 'ACCESS_DENIED'],
  ['EIO', 'LOAD_FAILED'],
  [undefined, 'LOAD_FAILED'],
] as const)(
  'logs a one-time controlled warning and falls back on unexpected native panel load failure (%s -> %s)',
  async (rawCode, expectedCode) => {
    mocks.loadNative.mockImplementation(() => {
      const error = new Error('dlopen(/Users/secret/cindy-plugin-open-panel.node): incompatible ABI');
      if (rawCode !== undefined) {
        throw Object.assign(error, { code: rawCode });
      }
      throw error;
    });
    const selection = { canceled: false, filePaths: ['/picked'] };
    mocks.showOpenDialog.mockResolvedValue(selection);
    const { parent } = fixtureWindow();

    await expect(showPluginOpenDialog(parent, {}, new AbortController().signal)).resolves.toEqual(selection);
    await expect(showPluginOpenDialog(parent, {}, new AbortController().signal)).resolves.toEqual(selection);

    expect(mocks.loadNative).toHaveBeenCalledOnce();
    expect(mocks.showOpenDialog).toHaveBeenCalledTimes(2);
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.warn).toHaveBeenCalledWith(
      'Native plugin open panel unavailable; falling back to Electron dialog',
      { operation: 'pluginOpenPanel', stage: 'load_native_addon', code: expectedCode },
    );
    const logged = JSON.stringify(mocks.warn.mock.calls);
    expect(logged).not.toContain('/Users/secret');
    expect(logged).not.toContain('incompatible ABI');
  },
);
