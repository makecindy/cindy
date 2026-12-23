import { describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  on: vi.fn(),
  removeListener: vi.fn(),
  expose: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  sendSync: vi.fn(),
  getPathForFile: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: {
    invoke: bridge.invoke,
    on: bridge.on,
    removeListener: bridge.removeListener,
    send: bridge.send,
    sendSync: bridge.sendSync,
  },
  webUtils: { getPathForFile: bridge.getPathForFile },
}));

describe('sidebarWindowPreload drop classification contract', () => {
  it('exposes localDb.sessionShare.classifyPath without exposing share import mutations', async () => {
    await import('../sidebarWindowPreload');
    const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
    expect(api).toBeDefined();
    expect(api.localDb.sessionShare.classifyPath).toBeTypeOf('function');
    expect(api.localDb.sessionShare.prepare).toBeUndefined();
    expect(api.localDb.sessionShare.commit).toBeUndefined();
    expect(api.localDb.sessionShare.cancel).toBeUndefined();

    bridge.invoke.mockClear().mockResolvedValueOnce({ kind: 'directory' });
    const result = await api.localDb.sessionShare.classifyPath({ path: '/tmp/folder' });
    expect(result).toEqual({ kind: 'directory' });
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('local-db:session-share:classify-path', {
      path: '/tmp/folder',
    });
  });

  it('exposes attachment caching and staging bridges needed for detached thread drops', async () => {
    await import('../sidebarWindowPreload');
    const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
    expect(api.cacheImageFromPath).toBeTypeOf('function');
    expect(api.cleanupCachedImages).toBeTypeOf('function');
    expect(api.readFileForAttachment).toBeTypeOf('function');
    expect(api.peekFileHeader).toBeTypeOf('function');
    expect(api.stageChatAttachment).toBeTypeOf('function');
    expect(api.cleanupStagedChatAttachments).toBeTypeOf('function');
  });

  it('exposes group prompt prediction through the same local IPC entry as the main window', async () => {
    await import('../sidebarWindowPreload');
    const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
    expect(api.maker.predictGroupPrompt).toBeTypeOf('function');

    const request = { groupContext: [{ role: 'assistant', content: '还有两张票' }] };
    bridge.invoke.mockClear().mockResolvedValueOnce({ prompt: '几点发车？' });
    await expect(api.maker.predictGroupPrompt(request)).resolves.toEqual({ prompt: '几点发车？' });
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith('maker:predict-prompt', request);
  });
});
