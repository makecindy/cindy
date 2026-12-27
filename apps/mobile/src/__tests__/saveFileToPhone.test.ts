import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  saveFileAs: undefined as undefined | ((...args: unknown[]) => Promise<string>),
  download: vi.fn(),
  deleted: [] as string[],
  log: vi.fn(),
}));

vi.mock('@/session/nativeFileSave', () => ({
  nativeFileSave: () => mocks.saveFileAs,
  safeSaveFileName: (name: string) => {
    const cleaned = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
  },
}));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ downloadRemoteMediaShareTemp: mocks.download }));
vi.mock('expo-file-system', () => ({
  File: class {
    uri: string;
    parentDirectory: { name: string; exists: boolean; list(): unknown[]; delete(): void };
    constructor(uri: string) {
      this.uri = uri;
      const slash = uri.lastIndexOf('/');
      const parentUri = slash >= 0 ? uri.slice(0, slash) : '';
      this.parentDirectory = {
        name: parentUri.split('/').pop() ?? '',
        exists: true,
        list: () => [],
        delete: () => { mocks.deleted.push(parentUri); },
      };
    }
    get exists() { return !mocks.deleted.includes(this.uri); }
    delete() { mocks.deleted.push(this.uri); }
  },
}));
vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: mocks.log }));

import { removeShareTempFile, saveMediaUrlToPhone } from '@/session/saveFileToPhone';
import { __testing as authTesting, invalidateMobileAuthOwnerForSwitch, setMobileAuthOwner } from '@/auth/authOwnerGeneration';

beforeEach(() => {
  authTesting.reset();
  mocks.saveFileAs = vi.fn().mockResolvedValue('saved');
  mocks.download.mockReset();
  mocks.deleted = [];
  mocks.log.mockReset();
});

it('downloads with the safe original name and MIME fallback, then removes the temp file and empty folder', async () => {
  mocks.download.mockResolvedValueOnce('file:///cache/share/tmp/release.crx');
  await expect(saveMediaUrlToPhone('https://example.invalid/release.crx', '  ', 'a/b:release.crx'))
    .resolves.toBe('saved');
  expect(mocks.download).toHaveBeenCalledExactlyOnceWith(
    'https://example.invalid/release.crx',
    'application/octet-stream',
    'a_b_release.crx',
    expect.any(AbortSignal),
  );
  expect(mocks.saveFileAs).toHaveBeenCalledExactlyOnceWith(
    'file:///cache/share/tmp/release.crx',
    'a_b_release.crx',
    'application/octet-stream',
  );
  expect(mocks.deleted).toEqual(['file:///cache/share/tmp/release.crx', 'file:///cache/share/tmp']);
});

it('returns cancelled without writing when the picker is cancelled', async () => {
  mocks.saveFileAs = vi.fn().mockResolvedValue('cancelled');
  mocks.download.mockResolvedValueOnce('file:///cache/share/tmp/release.crx');
  await expect(saveMediaUrlToPhone('file:///source/release.crx', 'application/x-chrome-extension', 'release.crx'))
    .resolves.toBe('cancelled');
  expect(mocks.deleted).toEqual(['file:///cache/share/tmp/release.crx', 'file:///cache/share/tmp']);
});

it('rejects an unknown native outcome and still cleans the temp file', async () => {
  mocks.saveFileAs = vi.fn().mockResolvedValue('weird');
  mocks.download.mockResolvedValueOnce('file:///cache/share/tmp/release.crx');
  await expect(saveMediaUrlToPhone('file:///source/release.crx', 'application/octet-stream', 'release.crx'))
    .rejects.toThrow('FILE_SAVE_FAILED');
  expect(mocks.deleted).toContain('file:///cache/share/tmp/release.crx');
});

it('rejects a real bridge write failure and still cleans the temp file', async () => {
  mocks.saveFileAs = vi.fn().mockRejectedValue(new Error('disk full'));
  mocks.download.mockResolvedValueOnce('file:///cache/share/tmp/release.crx');
  await expect(saveMediaUrlToPhone('file:///source/release.crx', 'application/octet-stream', 'release.crx'))
    .rejects.toThrow('disk full');
  expect(mocks.deleted).toContain('file:///cache/share/tmp/release.crx');
});

it('rejects when the cache download fails and never calls the bridge', async () => {
  mocks.download.mockResolvedValueOnce(null);
  await expect(saveMediaUrlToPhone('https://example.invalid/release.crx', 'application/octet-stream', 'release.crx'))
    .rejects.toThrow('FILE_DOWNLOAD_FAILED');
  expect(mocks.saveFileAs).not.toHaveBeenCalled();
});

it('does not start a download or write after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(saveMediaUrlToPhone('https://example.invalid/release.crx', 'application/octet-stream', 'release.crx', controller.signal))
    .resolves.toBe('cancelled');
  expect(mocks.download).not.toHaveBeenCalled();
  expect(mocks.saveFileAs).not.toHaveBeenCalled();
});

it('does not delete the shared parent folder or logs cleanup failures', () => {
  removeShareTempFile('file:///cache/remote-media-share/file.bin');
  expect(mocks.deleted).toEqual(['file:///cache/remote-media-share/file.bin']);
  removeShareTempFile(null);
  expect(mocks.log).not.toHaveBeenCalled();
});

it('refuses to write after the account switches during the download and cleans the temp file', async () => {
  setMobileAuthOwner('account-a');
  mocks.download.mockImplementationOnce(async () => {
    invalidateMobileAuthOwnerForSwitch();
    return 'file:///cache/share/tmp/release.crx';
  });
  await expect(saveMediaUrlToPhone('file:///source/release.crx', 'application/octet-stream', 'release.crx'))
    .rejects.toThrow('FILE_SAVE_CANCELLED');
  expect(mocks.saveFileAs).not.toHaveBeenCalled();
  expect(mocks.deleted).toEqual(['file:///cache/share/tmp/release.crx', 'file:///cache/share/tmp']);
});
