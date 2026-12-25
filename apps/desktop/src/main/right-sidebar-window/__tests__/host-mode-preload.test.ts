import { expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  sendSync: vi.fn(),
  getPathForFile: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: { invoke: bridge.invoke, on: bridge.on, sendSync: bridge.sendSync },
  webUtils: { getPathForFile: bridge.getPathForFile },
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

it('remembers and consumes dropped attachments in host client mode and clears on auth change', async () => {
  const api = bridge.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
  bridge.invoke.mockClear();

  const file = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' });
  bridge.getPathForFile.mockReturnValue('/tmp/pic.png');
  expect(api.getFilePath(file)).toBe('/tmp/pic.png');

  bridge.invoke.mockResolvedValueOnce({ url: 'xdt-image://cached/pic.png', filename: 'pic.png' });
  await api.cacheImageFromPath({
    sessionId: 'bot-group:g1:thread:r1',
    sourcePath: '/tmp/pic.png',
    originalName: 'pic.png',
  });
  expect(bridge.invoke).toHaveBeenCalledWith(
    'image-cache:from-path',
    expect.objectContaining({
      selectedPath: '/tmp/pic.png',
      name: 'pic.png',
      sessionId: 'bot-group:g1:thread:r1',
      buffer: expect.any(Uint8Array),
    }),
  );

  const dangerous = new File([new Uint8Array([4, 5])], 'bad;name.pdf', { type: 'application/pdf' });
  bridge.getPathForFile.mockReturnValue('/tmp/bad;name.pdf');
  expect(api.getFilePath(dangerous)).toBe('/tmp/bad;name.pdf');

  for (const [channel, listener] of bridge.on.mock.calls) {
    if (channel === 'auth:state-change') {
      (listener as (event: unknown, payload: unknown) => void)({}, { isAuthenticated: false });
    }
  }
  await expect(
    api.stageChatAttachment({ sourcePath: '/tmp/bad;name.pdf', suggestedName: 'bad;name.pdf' }),
  ).rejects.toThrow('Original file selection required');
});
