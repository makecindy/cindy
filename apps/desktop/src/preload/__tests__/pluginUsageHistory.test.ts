import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { registerPluginUsageIpc } from '../../main/plugin-usage/ipc';

const ipc = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  webUtils: { getPathForFile: vi.fn() },
  ipcRenderer: { invoke: ipc.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn(), sendSync: () => ({}) },
}));

it('attached window rejects a valid installed instance summary and explicit clear-all before touching the ledger', async () => {
  const handlers = new Map<string, Parameters<IpcMain['handle']>[1]>();
  const identity = vi.fn();
  registerPluginUsageIpc({
    ipcMain: { handle: (key, handler) => { handlers.set(key, handler); } },
    assertTrusted() {}, service: () => null, identity, warn() {},
  });
  ipc.invoke.mockImplementation((channel, ...args) => handlers.get(channel)!({} as IpcMainInvokeEvent, ...args));
  await import('../preload');
  const api = ipc.expose.mock.calls.find(([name]) => name === 'electronAPI')![1].ghosts;
  for (const invoke of [() => api.usageSummary('installed-plugin'), () => api.clearUsage(null)]) {
    await expect(invoke()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] Plugin usage unavailable' });
  }
  expect(ipc.invoke.mock.calls).toEqual([['ghosts:usage-summary', 'installed-plugin'], ['ghosts:usage-clear', null]]);
  expect(identity).not.toHaveBeenCalled();
});
