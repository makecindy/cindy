// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { exposePluginPageModelPicker } from '../ghostPageModelPickerBridge';

const electron = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  listen: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.expose },
  ipcRenderer: { invoke: electron.invoke, send: electron.send, on: electron.listen },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('exposes the logic window API as cindy rather than the visible page API', async () => {
  await import('../ghostPreload');
  expect(electron.expose).toHaveBeenCalledExactlyOnceWith('cindy', expect.objectContaining({
    ping: expect.any(Function),
  }));
});

it('exposes no model picker to a subframe', () => {
  vi.stubGlobal('process', Object.assign(Object.create(process), { isMainFrame: false }));
  exposePluginPageModelPicker();
  expect(electron.expose).not.toHaveBeenCalled();
});

it.each([false, true])('cancels an in-flight page model picker only when hidden, decisions=%s', async decisions => {
  vi.stubGlobal('process', Object.assign(Object.create(process), { isMainFrame: true }));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const deferred = Promise.withResolvers<unknown>();
  electron.invoke.mockReturnValueOnce(deferred.promise);
  exposePluginPageModelPicker();
  expect(electron.expose).toHaveBeenCalledExactlyOnceWith('cindyUI', {
    supportsClearOption: true, pickModel: expect.any(Function), pickDecisionModel: expect.any(Function),
  });

  const api = electron.expose.mock.calls[0][1];
  const options = { anchor: { x: 10, y: 15, width: 40, height: 20 } };
  const result = decisions ? api.pickDecisionModel(options) : api.pickModel(options);
  expect(electron.invoke).toHaveBeenCalledExactlyOnceWith(
    'ghost-page:pick-model', decisions ? { ...options, kind: 'decisions' } : options,
  );
  document.dispatchEvent(new Event('visibilitychange'));
  expect(electron.send).not.toHaveBeenCalled();
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(electron.send).toHaveBeenCalledExactlyOnceWith('ghost-page:cancel-model-picker');

  deferred.resolve(null);
  await expect(result).resolves.toBeNull();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(electron.send).toHaveBeenCalledOnce();
});
