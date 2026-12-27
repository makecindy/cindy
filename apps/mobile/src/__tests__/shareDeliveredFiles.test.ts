import { unzipSync } from 'fflate';
import { beforeEach, expect, it, vi } from 'vitest';
import { distinctShareNames, shareDeliveredFiles, stageDeliveredFileForSave } from '@/session/shareDeliveredFiles';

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
    if (!url.endsWith('/missing')) mock.files.set(target.uri, new TextEncoder().encode(url.endsWith('/empty') ? '' : url.slice(-1)));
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
    get exists() { return mock.files.has(this.uri); }
    get size() { return mock.files.get(this.uri)?.length ?? 0; }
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

it.each(['single', 'multiple', 'zip'])('reports the %s handoff only after all files are staged', async mode => {
  mock.module = mode !== 'zip';
  const selection = mode === 'single' ? files.slice(0, 1) : files;
  const present = vi.fn(() => {
    expect(mock.files.size).toBe(selection.length + (mode === 'zip' ? 1 : 0));
    expect(mock.native).not.toHaveBeenCalled();
    expect(mock.single).not.toHaveBeenCalled();
  });
  await shareDeliveredFiles(selection, resolve, new AbortController().signal, vi.fn(), present);
  expect(present).toHaveBeenCalledOnce();
  expect(mode === 'multiple' ? mock.native : mock.single).toHaveBeenCalledOnce();
});

const empty = { title: 'empty.txt', url: 'empty' };
const resolveEmpty = async (file: { url: string }) => ({
  ...await resolve(file),
  size: file.url === 'empty' ? 0 : 1,
  mimeType: 'text/plain',
});

it('shares an existing, explicitly zero-byte delivery as an original', async () => {
  await shareDeliveredFiles([empty], resolveEmpty, new AbortController().signal, vi.fn());
  const uri = mock.single.mock.calls[0]![0];
  expect(uri).toMatch(/\/empty\.txt$/);
  expect(mock.files.get(uri)).toEqual(new Uint8Array(0));
  expect(mock.release).toHaveBeenCalledOnce();
  expect(mock.remove).not.toHaveBeenCalled();
});

it('shares mixed empty and nonempty delivery originals together', async () => {
  await shareDeliveredFiles([empty, files[0]!], resolveEmpty, new AbortController().signal, vi.fn());
  expect(mock.native).toHaveBeenCalledOnce();
  const uris: string[] = mock.native.mock.calls[0]![0];
  expect(uris.map(uri => mock.files.get(uri)?.length)).toEqual([0, 1]);
});

it('finalizes empty entries in the ZIP fallback, including an empty last entry', async () => {
  mock.module = false;
  await shareDeliveredFiles([empty, files[0]!, empty], resolveEmpty, new AbortController().signal, vi.fn());
  const zip = unzipSync(mock.files.get(mock.single.mock.calls[0]![0])!);
  expect(Object.keys(zip)).toEqual(['empty.txt', '报告.pdf', 'empty (2).txt']);
  expect([...zip['报告.pdf']!]).toEqual([49]);
  expect(zip['empty.txt']).toEqual(new Uint8Array(0));
  expect(zip['empty (2).txt']).toEqual(new Uint8Array(0));
});

it.each([
  { url: 'missing', size: 0 },
  { url: '1', size: 0 },
  { url: 'empty', size: 1 },
])('still refuses an absent or size-mismatched target: %j', async ({ url, size }) => {
  await expect(shareDeliveredFiles([{ title: 'file.txt', url }], async file => ({
    ...await resolve(file), size,
  }), new AbortController().signal, vi.fn())).rejects.toThrow('FILE_TRUNCATED');
  expect(mock.native).not.toHaveBeenCalled();
  expect(mock.single).not.toHaveBeenCalled();
  expect(mock.release).toHaveBeenCalledOnce();
  expect(mock.remove).toHaveBeenCalledOnce();
});

it('produces an archive whose entries are all empty', async () => {
  mock.module = false;
  await shareDeliveredFiles([empty, empty], resolveEmpty, new AbortController().signal, vi.fn());
  const zip = unzipSync(mock.files.get(mock.single.mock.calls[0]![0])!);
  expect(Object.keys(zip)).toEqual(['empty.txt', 'empty (2).txt']);
  expect(zip['empty.txt']).toEqual(new Uint8Array(0));
  expect(zip['empty (2).txt']).toEqual(new Uint8Array(0));
});

it('stages a delivered original for saving through the same download and validation path', async () => {
  const signal = new AbortController().signal;
  const progress = vi.fn();
  const resolver = vi.fn(async () => ({
    url: 'file://source/c',
    size: 1,
    mimeType: 'application/octet-stream',
    ossKey: '',
    expiresAt: '',
    previewable: false,
  }));
  const staged = await stageDeliveredFileForSave(
    { title: 'release.crx', name: 'release.crx', url: 'cindy-media://crx' },
    resolver,
    signal,
    progress,
  );
  expect(resolver).toHaveBeenCalledExactlyOnceWith(
    { kind: 'file', url: 'cindy-media://crx', previewable: false },
    expect.objectContaining({ signal, front: true, onProgress: expect.any(Function) }),
  );
  expect(staged.name).toBe('release.crx');
  expect(staged.mimeType).toBe('application/octet-stream');
  expect(staged.uri).toMatch(/\/save-\d+-.+\/release\.crx$/);
  expect(mock.files.get(staged.uri)).toEqual(new TextEncoder().encode('c'));
  staged.discard();
  expect(mock.remove).toHaveBeenCalledOnce();
});

it('refuses a truncated save staging copy and cleans up the save directory', async () => {
  await expect(stageDeliveredFileForSave(
    { title: 'release.crx', name: 'release.crx', url: '1' },
    async () => ({
      url: 'file://source/1',
      size: 2,
      mimeType: 'application/octet-stream',
      ossKey: '',
      expiresAt: '',
      previewable: false,
    }),
    new AbortController().signal,
  )).rejects.toThrow('FILE_TRUNCATED');
  expect(mock.remove).toHaveBeenCalledOnce();
});

it('enforces the account boundary while staging a save copy', async () => {
  await expect(stageDeliveredFileForSave(
    { title: 'release.crx', name: 'release.crx', url: '1' },
    async () => {
      mock.ready = false;
      return {
        url: 'file://source/1',
        size: 1,
        mimeType: 'application/octet-stream',
        ossKey: '',
        expiresAt: '',
        previewable: false,
      };
    },
    new AbortController().signal,
  )).rejects.toThrow('SHARE_CANCELLED');
  expect(mock.remove).toHaveBeenCalledOnce();
});
