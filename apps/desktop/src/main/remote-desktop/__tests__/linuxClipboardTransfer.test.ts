import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RemoteClipboardContent } from '@cindy/device-link';
const h = vi.hoisted(() => ({
  content: {} as RemoteClipboardContent,
  x11: false,
  gnome: false,
  hyprland: false,
  formats: [] as string[],
  has: vi.fn(),
  clear: vi.fn(),
  write: vi.fn(),
  version: vi.fn(),
}));
vi.mock('../linuxX11Clipboard', () => ({ isX11Clipboard: () => h.x11 }));
vi.mock('../linuxGnomeClipboard', () => ({ gnomeClipboardReady: () => h.gnome }));
vi.mock('electron', () => ({
  clipboard: { has: h.has },
  nativeImage: { createEmpty: () => ({ isEmpty: () => true }) },
}));
vi.mock('../inputHost', () => ({
  readDesktopSelection: async () => '',
  readDesktopClipboardVersion: h.version,
}));
vi.mock('../linuxClipboardNative', () => ({
  supportsLinuxClipboard: () => true,
  readLinuxClipboardSnapshot: async () => ({
    formats: h.formats,
    content: h.content,
  }),
  writeLinuxClipboard: h.write,
  supportsHyprlandClipboard: () => h.hyprland,
  stopLinuxClipboardWriter: vi.fn(),
}));
vi.mock('../linuxClipboard', () => ({ clearLinuxClipboard: h.clear }));
import {
  desktopClipboardCanClear,
  desktopClipboardEmptyIsCleared,
  transferDesktopClipboardContent,
} from '../clipboard';
const platform = process.platform;
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  h.x11 = false;
  h.gnome = false;
  h.hyprland = false;
  h.formats = ['text/plain', 'text/html'];
  h.has.mockReset().mockReturnValue(false);
  h.clear.mockReset().mockResolvedValue('cleared');
  h.content = { text: 'hello', html: '<b>hello</b>' };
  h.version.mockReset().mockResolvedValue('version');
  h.write.mockReset().mockImplementation(async (value) => {
    h.content = value;
  });
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
});
it.each(['wayland', 'x11'])('keeps password manager content on %s out of automatic sync', async (backend) => {
  const hint = 'x-kde-passwordManagerHint';
  if (backend === 'x11') {
    h.x11 = true;
    h.has.mockImplementation((format: string) => format === hint);
  } else h.formats = ['text/plain', hint];
  const copy = (options: { sync?: boolean; concealed?: boolean }) =>
    transferDesktopClipboardContent('copy', undefined, () => true, vi.fn(), options);
  await expect(copy({ sync: true })).rejects.toThrow('CLIPBOARD_CONCEALED');
  await expect(copy({ sync: true, concealed: true })).resolves.toEqual(h.content);
});
it('treats an empty result as cleared only where every format is listed', () => {
  expect(desktopClipboardEmptyIsCleared()).toBe(false);
  h.hyprland = true;
  expect(desktopClipboardEmptyIsCleared()).toBe(true);
  h.gnome = true;
  expect(desktopClipboardEmptyIsCleared()).toBe(false);
});
it.each([
  ['wayland', false],
  ['x11', true],
])('clears on %s only where ownership can be checked', async (_backend, x11) => {
  h.x11 = x11;
  expect(desktopClipboardCanClear()).toBe(!x11);
  const result = transferDesktopClipboardContent('clear', undefined, () => true, vi.fn(), {
    sync: true,
    version: 'version',
  });
  if (x11) await expect(result).rejects.toThrow('CLIPBOARD_UNSUPPORTED');
  else await expect(result).resolves.toEqual({ version: 'cleared' });
  expect(h.clear).toHaveBeenCalledTimes(x11 ? 0 : 1);
});
it('copies portable alternatives without consulting Electron clipboard', async () => {
  expect(
    await transferDesktopClipboardContent('copy', undefined, () => true, vi.fn(), { sync: true }),
  ).toEqual(h.content);
});
it('writes all formats and returns the verified generation without typing during sync', async () => {
  const input = vi.fn();
  const content = { text: 'updated', html: '<b>updated</b>', rtf: '{\\rtf1 updated}' };
  expect(
    await transferDesktopClipboardContent('paste', content, () => true, input, { sync: true }),
  ).toEqual({ version: 'version' });
  expect(h.write).toHaveBeenCalledWith(content, expect.any(Function));
  expect(input).not.toHaveBeenCalled();
});
it('does not inject paste after revocation while native writing completes', async () => {
  let current = true;
  h.write.mockImplementation(async (value) => {
    h.content = value;
    current = false;
  });
  const input = vi.fn().mockResolvedValue(true);
  await expect(
    transferDesktopClipboardContent('paste', { text: 'hello' }, () => current, input),
  ).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(input).toHaveBeenCalledExactlyOnceWith([{ kind: 'release' }]);
});

it.each(['x11', 'gnome'] as const)(
  'uses Shift+Insert paste shortcut on %s for terminals and browsers, but never while syncing',
  async (backend) => {
    h.x11 = backend === 'x11';
    h.gnome = backend === 'gnome';
    const input = vi.fn().mockResolvedValue(true);
    await transferDesktopClipboardContent('paste', { text: '中文 😀' }, () => true, input);
    expect(input.mock.calls.at(-1)?.[0]).toEqual([
      { kind: 'release' },
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'Insert', down: true },
      { kind: 'key', code: 'Insert', down: false },
      { kind: 'key', code: 'ShiftLeft', down: false },
    ]);
    input.mockClear();
    await transferDesktopClipboardContent('paste', { text: '同步' }, () => true, input, {
      sync: true,
    });
    expect(input).not.toHaveBeenCalled();
  },
);
