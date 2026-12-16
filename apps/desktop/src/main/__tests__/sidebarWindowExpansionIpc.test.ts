import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ handle: vi.fn(), guard: vi.fn(), from: vi.fn(), update: vi.fn(), settle: vi.fn(), setScope: vi.fn(), recordUserResize: vi.fn(), appOn: vi.fn(), trusted: vi.fn(), windows: vi.fn(() => []) }));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle },
  BrowserWindow: { fromWebContents: mocks.from, getAllWindows: mocks.windows },
  app: { on: mocks.appOn },
  screen: { getDisplayMatching: () => ({ workArea: {} }) },
}));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: mocks.guard, isTrustedAppRendererWindow: mocks.trusted }));
vi.mock('../sidebarWindowExpansion', () => ({
  sidebarWindowExpansion: {
    update: mocks.update,
    settle: mocks.settle,
    setScope: mocks.setScope,
    recordUserResize: mocks.recordUserResize,
  },
}));
import { registerSidebarWindowExpansionIpc } from '../sidebarWindowExpansionIpc';
beforeEach(() => { vi.resetAllMocks(); mocks.windows.mockReturnValue([]); registerSidebarWindowExpansionIpc(); });
it('rejects untrusted frames before touching a window', () => {
  mocks.guard.mockImplementation(() => { throw new Error('untrusted'); });
  expect(() => mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-expansion')![1]({}, 400)).toThrow('untrusted');
  expect(mocks.from).not.toHaveBeenCalled();
});
it.each([NaN, Infinity, -1, 16001, '400', null])('rejects invalid width %s', (width) => {
  expect(() => mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-expansion')![1]({}, width)).toThrow();
  expect(mocks.from).not.toHaveBeenCalled();
});
it('settles only the sending window when navigation hides the sidebar', () => {
  const settleHandler = mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-settle')![1];
  const sender = {};
  const win = { isDestroyed: () => false };
  mocks.from.mockReturnValue(win);
  settleHandler({ sender });
  expect(mocks.from).toHaveBeenCalledWith(sender);
  expect(mocks.settle).toHaveBeenCalledWith(win);
  mocks.guard.mockImplementation(() => { throw new Error('untrusted'); });
  expect(() => settleHandler({ sender })).toThrow('untrusted');
  expect(mocks.settle).toHaveBeenCalledTimes(1);
});
it('uses only the sending window', () => {
  const sender = {};
  const win = { isDestroyed: () => false, getBounds: () => ({}), webContents: { getZoomFactor: () => 1 } };
  mocks.from.mockReturnValue(win);
  mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-expansion')![1]({ sender }, 400);
  expect(mocks.from).toHaveBeenCalledWith(sender);
  expect(mocks.update).toHaveBeenCalledWith(win, 400, {}, expect.anything());
});
it('validates restoration and shrink inputs before accessing native windows', () => {
  const handle = mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-expansion')![1];
  for (const invalid of [NaN, Infinity, -1, 16001, '300', null]) {
    expect(() => handle({}, 0, invalid)).toThrow();
  }
  expect(() => handle({}, 0, 300, 'true')).toThrow();
  expect(mocks.from).not.toHaveBeenCalled();
  const win = { isDestroyed: () => false, getBounds: () => ({}), webContents: { getZoomFactor: () => 1 } };
  mocks.from.mockReturnValue(win);
  handle({}, 0, 301, true);
  expect(mocks.update).toHaveBeenCalledWith(win, 301, {}, expect.anything());
});

it('converts CSS pixels to native pixels at the IPC boundary under page zoom', () => {
  const win = { isDestroyed: () => false, getBounds: () => ({}), webContents: { getZoomFactor: () => 2 } };
  mocks.from.mockReturnValue(win);
  mocks.update.mockReturnValue(400);
  expect(mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-expansion')![1]({}, 200, 100)).toBe(200);
  expect(mocks.update).toHaveBeenCalledWith(win, 400, {}, expect.anything());
});

it('only reports explicit horizontal resizing, not programmatic/fullscreen changes', () => {
  const events = new Map<string, (...args: any[]) => void>();
  const send = vi.fn();
  const win = { on: (event: string, callback: (...args: any[]) => void) => events.set(event, callback),
    getBounds: () => ({ width: 1000 }), isDestroyed: () => false,
    isMaximized: vi.fn(() => false), isFullScreen: () => false, isSimpleFullScreen: () => false,
    webContents: { send },
  };
  mocks.trusted.mockReturnValue(true);
  mocks.appOn.mock.calls[0][1]({}, win);
  events.get('resized')!();
  expect(send).not.toHaveBeenCalled();
  expect(mocks.recordUserResize).not.toHaveBeenCalled();
  events.get('will-resize')!({}, { width: 1200 });
  events.get('resized')!();
  expect(send).toHaveBeenCalledOnce();
  expect(mocks.recordUserResize).toHaveBeenCalledOnce();
  expect(mocks.recordUserResize).toHaveBeenCalledWith(win);
  events.get('will-resize')!({}, { width: 1400 });
  win.isMaximized.mockReturnValue(true);
  events.get('resized')!();
  expect(send).toHaveBeenCalledOnce();
  expect(mocks.recordUserResize).toHaveBeenCalledOnce();
});

it('validates and forwards optional expansion scope before accessing native windows', () => {
  const handle = mocks.handle.mock.calls.find((call) => call[0] === 'window-sidebar-expansion')![1];
  for (const invalid of ['unknown', 123, null, {}]) {
    expect(() => handle({}, 360, undefined, undefined, invalid)).toThrow();
  }
  for (const invalid of ['true', 1, null, {}]) {
    expect(() => handle({}, 0, undefined, undefined, 'group', invalid)).toThrow();
  }
  expect(mocks.from).not.toHaveBeenCalled();
  const win = { isDestroyed: () => false, getBounds: () => ({}), webContents: { getZoomFactor: () => 1 } };
  mocks.from.mockReturnValue(win);
  handle({}, 541, undefined, undefined, 'group');
  expect(mocks.update).toHaveBeenCalledWith(win, 541, {}, expect.anything(), 'group');
  expect(handle({}, 0, undefined, undefined, 'partner', true)).toBe(0);
  expect(mocks.setScope).toHaveBeenCalledWith(win, 'partner');
  expect(mocks.update).toHaveBeenCalledTimes(1);
});
