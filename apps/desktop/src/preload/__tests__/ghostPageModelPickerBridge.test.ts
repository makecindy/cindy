// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { exposePluginPageModelPicker } from '../ghostPageModelPickerBridge';
import { NATIVE_PLUGIN_MODEL_PICKER_ARG, NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE, NATIVE_PLUGIN_MODEL_PICKER_CONTROL } from '../../shared/pluginModelPicker';

const electron = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  listen: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.expose },
  ipcRenderer: { invoke: electron.invoke, send: electron.send, on: electron.listen, removeListener: electron.removeListener },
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

it('carries a native avoidance receipt for one visibility event and keeps the public methods unchanged', async () => {
  vi.stubGlobal('process', Object.assign(Object.create(process), {
    isMainFrame: true, argv: [NATIVE_PLUGIN_MODEL_PICKER_ARG],
  }));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const deferred = Promise.withResolvers<unknown>();
  electron.invoke.mockReturnValueOnce(deferred.promise);
  exposePluginPageModelPicker();
  const api = electron.expose.mock.calls[0][1];
  const options = { anchor: { x: 1, y: 1, width: 4, height: 2 } };
  const selection = api.pickModel(options);
  const { callId } = electron.invoke.mock.calls[0][1];
  const arm = electron.listen.mock.calls[0][1];
  expect(electron.invoke).toHaveBeenCalledExactlyOnceWith('ghost-page:pick-model', { callId, options });
  const receipt = { callId, requestId: 'selection', generation: 3, reason: 'picker-avoidance' };
  arm({}, { ...receipt, callId: 'other' });
  expect(electron.send).not.toHaveBeenCalled();
  arm({}, receipt);
  expect(electron.send).toHaveBeenCalledExactlyOnceWith(NATIVE_PLUGIN_MODEL_PICKER_CONTROL, callId, 'armed', receipt);
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
  expect(electron.send.mock.calls.slice(1)).toEqual([
    [NATIVE_PLUGIN_MODEL_PICKER_CONTROL, callId, 'hidden', receipt],
    [NATIVE_PLUGIN_MODEL_PICKER_CONTROL, callId, 'hidden', undefined],
  ]);
  deferred.resolve(null);
  await selection;
  expect(electron.removeListener).toHaveBeenCalledExactlyOnceWith(NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE, arm);
});
