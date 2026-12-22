import { expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn(), send: vi.fn() }));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.expose },
  ipcRenderer: { invoke: electron.invoke, send: electron.send },
}));

it('exposes exactly the visible page model picker from the preload entry', async () => {
  vi.stubGlobal('process', Object.assign(Object.create(process), { isMainFrame: true }));
  try {
    await import('../ghostPagePreload');
    expect(electron.expose).toHaveBeenCalledExactlyOnceWith('cindyUI', {
      supportsClearOption: true,
      pickModel: expect.any(Function),
      pickDecisionModel: expect.any(Function),
    });
    expect(electron.invoke).not.toHaveBeenCalled();
    expect(electron.send).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
