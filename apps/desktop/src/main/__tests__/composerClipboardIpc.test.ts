import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  on: vi.fn(), handle: vi.fn(), windows: [] as Array<{ webContents: { send: ReturnType<typeof vi.fn> }; trusted: boolean }>, trusted: true,
}));
vi.mock('electron', () => ({
  ipcMain: { on: mocks.on, handle: mocks.handle },
  BrowserWindow: { getAllWindows: () => mocks.windows },
}));
vi.mock('../security/trustedAppRenderer.js', () => ({
  guardTrustedAppRendererIpcOnEvent: () => mocks.trusted,
  assertTrustedAppRendererEvent: () => { if (!mocks.trusted) throw new Error('PERMISSION_DENIED'); },
  isTrustedAppRendererWindow: (win: { trusted: boolean }) => win.trusted,
}));

import { registerComposerClipboardIpc } from '../composerClipboardIpc';

const entry = { id: 'a'.repeat(32), kind: 'chips', content: '<p>copy</p>', createdAt: Date.now() };
const testWindow = (trusted = true) => ({ webContents: { send: vi.fn() }, trusted });

beforeEach(() => {
  mocks.on.mockReset();
  mocks.handle.mockReset();
  mocks.trusted = true;
  registerComposerClipboardIpc();
});

const register = (sender: unknown, value: unknown) => mocks.on.mock.calls[0][1]({ sender }, value);
const list = () => mocks.handle.mock.calls[0][1]({});

it('shares a registered copy with the other Cindy windows only', () => {
  const [source, other, outside] = mocks.windows = [testWindow(), testWindow(), testWindow(false)];
  register(source.webContents, entry);
  expect(other.webContents.send).toHaveBeenCalledExactlyOnceWith('clipboard:composer-registered', { ...entry, createdAt: expect.any(Number) });
  expect(source.webContents.send).not.toHaveBeenCalled();
  expect(outside.webContents.send).not.toHaveBeenCalled();
  expect(list()).toEqual([{ ...entry, createdAt: expect.any(Number) }]);
  register(source.webContents, { ...entry, content: 'replacement' });
  expect(other.webContents.send).toHaveBeenCalledOnce();
});

it('rejects untrusted senders and malformed copies', () => {
  const [source, other] = mocks.windows = [testWindow(), testWindow()];
  register(source.webContents, { ...entry, id: 'guess' });
  expect(list()).toEqual([]);
  mocks.trusted = false;
  register(source.webContents, entry);
  expect(list).toThrow('PERMISSION_DENIED');
  mocks.trusted = true;
  expect(list()).toEqual([]);
  expect(other.webContents.send).not.toHaveBeenCalled();
});
