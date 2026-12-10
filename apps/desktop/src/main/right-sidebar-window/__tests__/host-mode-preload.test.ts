import { expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn(), sendSync: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: { invoke: bridge.invoke, on: vi.fn(), sendSync: bridge.sendSync },
  webUtils: { getPathForFile: vi.fn() },
}));

const argv = process.argv;
try {
  process.argv = [...argv, '--cindy-host-client-mode'];
  await import('../../../preload/sidebarWindowPreload');
} finally {
  process.argv = argv;
}

it('forwards the detached Host window move with its original account stamp', async () => {
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  expect(api.hostClientMode).toBe(true);
  const owner = { dataOwnerId: 'original', ownerGeneration: 5 };
  await api.maker.input.move('task', 'b', 0, undefined, owner);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:input:move', 'task', 'b', 0, undefined, owner);
});
