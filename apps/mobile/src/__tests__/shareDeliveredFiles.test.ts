import { unzipSync } from 'fflate';
import { beforeEach, expect, it, vi } from 'vitest';
import { distinctShareNames, shareDeliveredFiles } from '@/session/shareDeliveredFiles';

const mock = vi.hoisted(() => ({
  native: vi.fn(), single: vi.fn(), remove: vi.fn(), release: vi.fn(), ready: true,
  module: true, files: new Map<string, Uint8Array>(),
}));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ switching: false }), isMobileAuthOwnerCurrent: () => mock.ready,
}));
vi.mock('@/device-link/peerFileRegistry', () => ({ releasePeerMedia: mock.release }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => mock.module ? { shareFiles: mock.native } : {} }));
vi.mock('expo-sharing', () => ({ shareAsync: mock.single }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({
  copyRemoteFile: async (url: string, target: { uri: string }) => {
    mock.files.set(target.uri, new TextEncoder().encode(url.slice(-1)));
    return target;
  },
}));
vi.mock('expo-file-system', () => {
  class Directory {
    uri: string;
    constructor(root: Directory, name: string) { this.uri = root.uri + '/' + name; }
    create() {}
    list() { return []; }
    delete() { mock.remove(); }
  }
  class File {
    uri: string;
    name: string;
    constructor(dir: Directory, name: string) { this.name = name; this.uri = dir.uri + '/' + name; }
    create() { mock.files.set(this.uri, new Uint8Array()); }
    get size() { return mock.files.get(this.uri)!.length; }
    open() {
      return {
        readBytes: async () => mock.files.get(this.uri),
        writeBytesSync: (bytes: Uint8Array) => mock.files.set(this.uri, new Uint8Array([...mock.files.get(this.uri)!, ...bytes])),
        close() {},
      };
    }
  }
  return { Directory, File, Paths: { cache: { uri: 'file://cache' } }, FileMode: { ReadOnly: 1, WriteOnly: 2 } };
});

const files = ['1', '2'].map(url => ({ title: '报告.pdf', url }));
const resolve = async ({ url }: { url: string }) => ({
  url: 'file://source/' + url, size: 1, mimeType: 'application/pdf', ossKey: '', expiresAt: '', previewable: true,
});
const send = (list = files) => shareDeliveredFiles(list, resolve, new AbortController().signal, vi.fn());
beforeEach(() => {
  vi.clearAllMocks();
  mock.ready = true;
  mock.module = true;
  mock.files.clear();
});

it('passes two distinct originals to one share sheet and releases each source', async () => {
  await send();
  expect(mock.native).toHaveBeenCalledOnce();
  expect(mock.native).toHaveBeenCalledWith([expect.stringMatching(/\/报告\.pdf$/), expect.stringMatching(/\/报告 \(2\)\.pdf$/)]);
  expect(mock.single).not.toHaveBeenCalled();
  expect(mock.release).toHaveBeenCalledTimes(2);
  expect(distinctShareNames([{ title: 'A/B', url: '' }, { title: 'a_b', url: '' }])).toEqual(['A_B', 'a_b (2)']);
});

it('uses a real ZIP with both originals when the installed module has no shareFiles method', async () => {
  mock.module = false;
  await send();
  expect(mock.single).toHaveBeenCalledWith(expect.stringMatching(/\.zip$/), { mimeType: 'application/zip' });
  const zip = unzipSync(mock.files.get(mock.single.mock.calls[0]![0])!);
  expect(Object.keys(zip)).toEqual(['报告.pdf', '报告 (2).pdf']);
  expect([...zip['报告.pdf']!, ...zip['报告 (2).pdf']!]).toEqual([49, 50]);
});

it('never zips a single file', async () => {
  await send(files.slice(0, 1));
  expect(mock.single).toHaveBeenCalledWith(expect.stringMatching(/报告\.pdf$/), { mimeType: 'application/pdf' });
});

it('cancels the whole share on account change and discards staged files', async () => {
  await expect(shareDeliveredFiles(files, async file => {
    mock.ready = false;
    return resolve(file);
  }, new AbortController().signal, vi.fn())).rejects.toThrow('SHARE_CANCELLED');
  expect(mock.native).not.toHaveBeenCalled();
  expect(mock.single).not.toHaveBeenCalled();
  expect(mock.release).toHaveBeenCalledOnce();
  expect(mock.remove).toHaveBeenCalledOnce();
});

it.each([
  ['a'.repeat(251) + '.pdf', 'a'.repeat(247) + ' (2).pdf'],
  ['文'.repeat(83) + 'ab.pdf', '文'.repeat(82) + ' (2).pdf'],
  ['🌐'.repeat(62) + 'abc.pdf', '🌐'.repeat(61) + ' (2).pdf'],
])('keeps both distinct delivered originals shareable within 255 UTF-8 bytes', async (original, numbered) => {
  await send([{ title: original, url: 'folder-a/1' }, { title: original, url: 'folder-b/2' }]);
  const uris = mock.native.mock.calls[0]![0] as string[];
  expect(uris.map(uri => uri.split('/').pop())).toEqual([original, numbered]);
  expect(uris.map(uri => Array.from(mock.files.get(uri)!))).toEqual([[49], [50]]);
});

it('rechecks the shortened name when a real file already uses it', () => {
  const stem = 'a'.repeat(251);
  const reserved = 'a'.repeat(247) + ' (2).pdf';
  const names = [stem + '.pdf', reserved, stem + '.pdf'].map((title, index) => ({ title, url: String(index) }));
  expect(distinctShareNames(names)).toEqual([stem + '.pdf', reserved, 'a'.repeat(247) + ' (3).pdf']);
});

it('bounds an overlong source component, preserves a normal extension and leaves simple names unchanged', () => {
  const names = ['文'.repeat(100) + '.docx', 'photo.jpg', '.env', '备份', 'A/B', 'a_b'];
  expect(distinctShareNames(names.map((title, index) => ({ title, url: String(index) }))))
    .toEqual(['文'.repeat(83) + '.docx', 'photo.jpg', '.env', '备份', 'A_B', 'a_b (2)']);
});

it('numbers dotfiles and two-digit collisions without splitting Unicode code points', () => {
  const title = '.' + '🌐'.repeat(63);
  const result = distinctShareNames(Array.from({ length: 12 }, (_, i) => ({ title, url: String(i) })));
  expect(result[0]).toBe(title);
  expect(result[9]).toBe('.' + '🌐'.repeat(62) + ' (10)');
  expect(result.every(name => Buffer.byteLength(name) <= 255 && !name.includes('�'))).toBe(true);
  expect(new Set(result).size).toBe(12);
});

it('retains the start of the source name and the suffix if the extension itself cannot fit', () => {
  const title = 'a.' + 'x'.repeat(253);
  expect(distinctShareNames([{ title, url: '1' }, { title, url: '2' }])).toEqual([title, title.slice(0, 251) + ' (2)']);
});
