import { beforeEach, expect, it, vi } from 'vitest';
import { ClipboardSync, type RemoteDesktopRequest } from '@cindy/device-link';
const h = vi.hoisted(() => ({
  text: 'text',
  read: vi.fn(),
  release: vi.fn(),
  gnome: false,
  gnomeClear: vi.fn(),
}));
vi.mock('../linuxClipboardNative', () => ({
  readLinuxClipboardSnapshot: async () => {
    h.read();
    if (h.text.length > 512000) throw new Error('CLIPBOARD_TOO_LONG');
    return h.text
      ? { formats: ['text/plain'], content: { text: h.text } }
      : { formats: [], content: {} };
  },
  releaseLinuxClipboard: h.release,
}));
vi.mock('../linuxGnomeClipboard', () => ({
  gnomeClipboardReady: () => h.gnome,
  clearGnomeClipboard: h.gnomeClear,
}));
import { clearLinuxClipboard, linuxClipboardVersion, linuxSelection } from '../linuxClipboard';
beforeEach(() => {
  h.text = 'text';
  h.read.mockClear();
  h.release.mockReset();
  h.gnome = false;
});
it('clears by releasing the content Cindy still owns', async () => {
  const version = await linuxClipboardVersion();
  h.release.mockImplementation(async () => {
    h.text = '';
    return true;
  });
  const cleared = await clearLinuxClipboard(version, () => {});
  expect(cleared).not.toBe(version);
  expect(cleared).toBe(await linuxClipboardVersion());
});
it.each([
  ['before the check', 0],
  ['after the check, taking ownership from Cindy', 1],
  ['while Cindy lets go', 2],
])('keeps newer content and reports no clear when it arrives %s', async (_when, stage) => {
  const version = await linuxClipboardVersion();
  if (stage === 0) h.text = 'newer';
  h.release.mockImplementation(async () => {
    h.text = 'newer';
    return stage === 2;
  });
  await expect(clearLinuxClipboard(version, () => {})).rejects.toThrow(
    'DESKTOP_CLIPBOARD_CHANGED',
  );
  expect(h.text).toBe('newer');
  expect(h.release).toHaveBeenCalledTimes(stage === 0 ? 0 : 1);
});
it('leaves the check and the clear to the GNOME helper as one request', async () => {
  h.gnome = true;
  h.gnomeClear.mockResolvedValue('9');
  const check = () => {};
  await expect(clearLinuxClipboard('8', check)).resolves.toBe('9');
  expect(h.gnomeClear).toHaveBeenCalledExactlyOnceWith('8', check);
  expect(h.release).not.toHaveBeenCalled();
});
it('changes the opaque generation when clipboard contents change', async () => {
  const before = await linuxClipboardVersion();
  expect(await linuxClipboardVersion()).toBe(before);
  expect(before).toMatch(/^\d{1,128}$/);
  h.text = 'different';
  expect(await linuxClipboardVersion()).not.toBe(before);
});
it('feeds the existing cross-device sync engine in both directions without changing its wire contract', async () => {
  let local = JSON.stringify({ text: 'controller baseline' });
  let counter = 1;
  const writeLocal = vi.fn(async (json: string, version: string) => {
    expect(version).toBe(String(counter));
    local = json;
    return String(++counter);
  });
  const writes: string[] = [];
  const request = async <T>(message: RemoteDesktopRequest): Promise<T> => {
    if (message.op === 'clipboardVersion') return { version: await linuxClipboardVersion() } as T;
    if (message.op !== 'clipboardContent') throw new Error('unexpected operation');
    expect(message.sync).toBe(true);
    expect(message.version).toBe(await linuxClipboardVersion());
    if (message.action === 'copy') {
      const data = JSON.stringify({ text: h.text });
      return { length: data.length, data } as T;
    }
    if (message.action !== 'paste') throw new Error('unexpected clipboard action');
    h.text = JSON.parse(message.data).text;
    writes.push(h.text);
    return { version: await linuxClipboardVersion() } as T;
  };
  const sync = new ClipboardSync({
    lease: 'test-lease',
    current: () => true,
    inline: true,
    digest: (json) => json,
    request,
    localVersion: async () => String(counter),
    readLocal: async () => local,
    writeLocal,
  });
  await sync.tick();
  expect(writeLocal).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  h.text = 'Linux → controller 中文 😀';
  await sync.tick();
  expect(JSON.parse(local).text).toBe(h.text);
  expect(writeLocal).toHaveBeenCalledOnce();
  local = JSON.stringify({ text: 'controller → Linux 中文 👩‍💻' });
  counter++;
  await sync.tick();
  expect(writes).toEqual(['controller → Linux 中文 👩‍💻']);
  await sync.tick();
  expect(writes).toHaveLength(1);
  expect(writeLocal).toHaveBeenCalledOnce();
});
it('bounds content and returns no sampled text in an error', async () => {
  h.text = 'private'.repeat(100000);
  await expect(linuxClipboardVersion()).rejects.toThrow('CLIPBOARD_TOO_LONG');
});
it('rejects oversized primary selections with CLIPBOARD_TOO_LONG', async () => {
  h.text = 'a'.repeat(16385);
  await expect(linuxSelection()).rejects.toThrow('CLIPBOARD_TOO_LONG');
});
