import { beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(async (): Promise<unknown> => null),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mocks.expose },
  ipcRenderer: {
    sendSync: vi.fn(() => null),
    send: vi.fn(),
    invoke: mocks.invoke,
    on: vi.fn(),
    removeListener: vi.fn(),
    once: vi.fn(),
  },
  webUtils: { getPathForFile: vi.fn(() => '') },
}));

type PasteEvent = { isTrusted: boolean; clipboardData: { items: Array<{ kind: string; type: string }> } };
const pasteListeners: Array<(event: PasteEvent) => void> = [];

function pasteEvent(trusted: boolean): PasteEvent {
  return { isTrusted: trusted, clipboardData: { items: [{ kind: 'file', type: 'image/png' }] } };
}

describe('sidebar window clipboard image paste fallback', () => {
  let api: Record<string, (...args: unknown[]) => unknown>;
  beforeAll(async () => {
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: unknown) => {
        if (type === 'paste' && typeof listener === 'function') pasteListeners.push(listener as (event: PasteEvent) => void);
      },
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    await import('../sidebarWindowPreload');
    api = mocks.expose.mock.calls.at(-1)![1] as Record<string, (...args: unknown[]) => unknown>;
  }, 120_000);

  it('exposes the native clipboard reader and ignores pastes that are not trusted image pastes', async () => {
    expect(typeof api.readImageFromClipboard).toBe('function');
    expect(pasteListeners).toHaveLength(1);
    mocks.invoke.mockClear();
    await expect(api.readImageFromClipboard()).resolves.toBeNull();
    pasteListeners[0]!(pasteEvent(false));
    await expect(api.readImageFromClipboard()).resolves.toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('reads the native clipboard image once after a trusted image paste', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71]).buffer;
    mocks.invoke.mockClear();
    mocks.invoke.mockResolvedValueOnce(bytes);
    pasteListeners[0]!(pasteEvent(true));
    await expect(api.readImageFromClipboard()).resolves.toBe(bytes);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith('clipboard:read-image');
    await expect(api.readImageFromClipboard()).resolves.toBeNull();
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });
});
