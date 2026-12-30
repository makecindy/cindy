import { expect, it, vi } from 'vitest';
import '../preload';
import '../sidebarWindowPreload';

const ipc = vi.hoisted(() => ({ expose: vi.fn(), sendSync: vi.fn(() => ({})) }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  webUtils: { getPathForFile: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), send: vi.fn(), sendSync: ipc.sendSync },
}));

const bridges = ipc.expose.mock.calls.filter(([key]) => key === 'electronAPI').map(([, api]) => api);

it('keeps the list argument-free and exposes the narrow draft check only to the app renderer', () => {
  expect(bridges).toHaveLength(2);
  const [app, sidebar] = bridges;
  ipc.sendSync.mockClear();
  const request = { op: 'check-draft-append-v1', instanceId: 'fixture', approvalRevision: 'one', sessionId: 'task',
    contributionId: 'plain', stateRevision: null, ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 } };
  const list = { ghosts: [] };
  const answer = { op: request.op, ok: true, text: 'A' };
  ipc.sendSync.mockReturnValueOnce(list).mockReturnValueOnce(answer);
  expect(app.ghosts.listSync()).toBe(list);
  expect(app.ghosts.checkDraftAppendSync(request)).toBe(answer);
  expect(ipc.sendSync.mock.calls).toEqual([['ghosts:list'], ['ghosts:list', request]]);
  expect(sidebar.ghosts.checkDraftAppendSync).toBeUndefined();
});
