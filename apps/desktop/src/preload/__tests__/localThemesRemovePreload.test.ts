import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  expose: vi.fn(),
  sendSync: vi.fn(),
  invoke: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  webUtils: { getPathForFile: vi.fn() },
  ipcRenderer: {
    sendSync: mocks.sendSync,
    invoke: mocks.invoke,
    send: vi.fn(),
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      const listeners = mocks.listeners.get(channel) ?? new Set();
      listeners.add(listener);
      mocks.listeners.set(channel, listeners);
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      mocks.listeners.get(channel)?.delete(listener);
    },
  },
}));

describe('main preload local theme removal', () => {
  it('invokes the local-themes:remove channel with the theme ID and returns its result', async () => {
    mocks.sendSync.mockReturnValue({});
    const result = { success: true, id: 'mist-light-local', packageRemoved: false };
    mocks.invoke.mockResolvedValue(result);
    await import('../preload');
    const api = mocks.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1] as {
      localThemes: { remove?: (id: string) => Promise<unknown> };
    };
    expect(api.localThemes.remove).toBeTypeOf('function');
    await expect(api.localThemes.remove!('mist-light-local')).resolves.toEqual(result);
    expect(mocks.invoke).toHaveBeenLastCalledWith('local-themes:remove', 'mist-light-local');
  }, 120_000);
});
