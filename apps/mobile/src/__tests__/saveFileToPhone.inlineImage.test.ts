import { beforeEach, expect, it, vi } from 'vitest';

const io = vi.hoisted(() => {
  const sizes = new Map<string, number>();
  return {
    saveFileAs: vi.fn(),
    savePreviewImage: vi.fn(),
    sizes,
    remove: vi.fn((uri: string) => { sizes.delete(uri); }),
    writeBase64: vi.fn(async (uri: string, base64: string) => {
      sizes.set(uri, Math.floor((base64.length * 3) / 4));
    }),
    resumable: vi.fn(),
    cancel: vi.fn(async () => undefined),
    deleteAsync: vi.fn(async () => undefined),
  };
});

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => ({ saveFileAs: io.saveFileAs }) }));

vi.mock('expo-file-system/legacy', () => ({
  createDownloadResumable: () => ({ downloadAsync: () => io.resumable(), cancelAsync: io.cancel }),
  deleteAsync: io.deleteAsync,
  writeAsStringAsync: io.writeBase64,
  EncodingType: { Base64: 'base64' },
}));

vi.mock('expo-file-system', () => ({
  Paths: { cache: 'file:///app/cache' },
  Directory: class {
    uri: string;
    constructor(parent: { uri: string } | string, name: string) {
      this.uri = `${typeof parent === 'string' ? parent : parent.uri}/${name}`;
    }
    create() {}
    get exists() { return true; }
    list() { return []; }
    delete() {}
  },
  File: class {
    uri: string;
    constructor(parent: { uri: string } | string, name?: string) {
      this.uri = typeof parent === 'string' ? parent : `${parent.uri}/${name}`;
    }
    get parentDirectory() {
      const parentUri = this.uri.slice(0, this.uri.lastIndexOf('/'));
      return {
        name: parentUri.split('/').pop() ?? '',
        exists: true,
        list: () => [],
        delete: () => {},
      };
    }
    create(options?: { overwrite?: boolean }) {
      if (io.sizes.has(this.uri) && !options?.overwrite) throw new Error('file already exists');
      io.sizes.set(this.uri, 0);
    }
    async copy(target: { uri: string }) { io.sizes.set(target.uri, this.size); }
    get size() { return io.sizes.get(this.uri) ?? 5; }
    get exists() { return true; }
    writeSync(value: string | Uint8Array) { io.sizes.set(this.uri, value.length); }
    delete() { io.sizes.delete(this.uri); io.remove(this.uri); }
  },
}));

vi.mock('@/session/savePreviewImage', () => ({ savePreviewImage: io.savePreviewImage }));

vi.mock('@/debug/mobileDebugLog', () => ({ mobileDebugLog: vi.fn() }));

import { saveMediaUrlToPhone } from '@/session/saveFileToPhone';
import { __testing as authTesting, invalidateMobileAuthOwnerForSwitch, setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const LARGE_INLINE_PNG = `data:image/png;base64,${'A'.repeat(1024 * 1024 + 4)}`;

beforeEach(() => {
  authTesting.reset();
  io.sizes.clear();
  io.sizes.set('file:///source/release.crx', 12);
  io.saveFileAs.mockReset().mockResolvedValue('saved');
  io.savePreviewImage.mockReset().mockResolvedValue(true);
  io.remove.mockClear();
  io.writeBase64.mockClear();
  io.resumable.mockReset().mockResolvedValue({ status: 200 });
  io.cancel.mockClear();
  io.deleteAsync.mockClear();
});

it('saves an inline PNG larger than 1 MiB through the image saver', async () => {
  await expect(saveMediaUrlToPhone(LARGE_INLINE_PNG, 'image/png', 'photo.png')).resolves.toBe('saved');
  expect(io.savePreviewImage).toHaveBeenCalledExactlyOnceWith(LARGE_INLINE_PNG, 'image/png', 'photo.png');
  expect(io.saveFileAs).not.toHaveBeenCalled();
  expect(io.resumable).not.toHaveBeenCalled();
});

it('returns cancelled when the inline image saver is cancelled', async () => {
  io.savePreviewImage.mockResolvedValueOnce(false);
  await expect(saveMediaUrlToPhone('data:image/png;base64,AAAA', 'image/png', 'photo.png'))
    .resolves.toBe('cancelled');
  expect(io.savePreviewImage).toHaveBeenCalledOnce();
  expect(io.saveFileAs).not.toHaveBeenCalled();
});

it('rejects when saving an inline image fails', async () => {
  io.savePreviewImage.mockRejectedValueOnce(new Error('UNKNOWN_IMAGE_FORMAT'));
  await expect(saveMediaUrlToPhone('data:image/png;base64,AAAA', 'image/png', 'photo.png'))
    .rejects.toThrow('UNKNOWN_IMAGE_FORMAT');
  expect(io.saveFileAs).not.toHaveBeenCalled();
});

it('does not save an inline image after cancellation', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(saveMediaUrlToPhone(LARGE_INLINE_PNG, 'image/png', 'photo.png', controller.signal))
    .resolves.toBe('cancelled');
  expect(io.savePreviewImage).not.toHaveBeenCalled();
});

it('does not save an inline image after the account switches', async () => {
  setMobileAuthOwner('account-a');
  invalidateMobileAuthOwnerForSwitch();
  await expect(saveMediaUrlToPhone(LARGE_INLINE_PNG, 'image/png', 'photo.png'))
    .rejects.toThrow('FILE_SAVE_CANCELLED');
  expect(io.savePreviewImage).not.toHaveBeenCalled();
});

it('rejects when the account switches while the inline image is saving', async () => {
  setMobileAuthOwner('account-a');
  io.savePreviewImage.mockImplementationOnce(async () => {
    invalidateMobileAuthOwnerForSwitch();
    return true;
  });
  await expect(saveMediaUrlToPhone(LARGE_INLINE_PNG, 'image/png', 'photo.png'))
    .rejects.toThrow('FILE_SAVE_CANCELLED');
});

it.each(['http', 'https'])('keeps the %s download path unchanged', async scheme => {
  const url = `${scheme}://example.invalid/photo.png`;
  await expect(saveMediaUrlToPhone(url, 'image/png', 'photo.png')).resolves.toBe('saved');
  expect(io.savePreviewImage).not.toHaveBeenCalled();
  expect(io.resumable).toHaveBeenCalledOnce();
  const [uri, name, mime] = io.saveFileAs.mock.calls[0]!;
  expect(uri).toMatch(/^file:\/\/\/app\/cache\/remote-media-share\/[^/]+\/photo\.png$/);
  expect([name, mime]).toEqual(['photo.png', 'image/png']);
  expect(io.remove).toHaveBeenCalledWith(uri);
});

it('keeps the file:// download path unchanged', async () => {
  await expect(saveMediaUrlToPhone('file:///source/release.crx', 'application/x-chrome-extension', 'release.crx'))
    .resolves.toBe('saved');
  expect(io.savePreviewImage).not.toHaveBeenCalled();
  const [uri, name, mime] = io.saveFileAs.mock.calls[0]!;
  expect(uri).toMatch(/^file:\/\/\/app\/cache\/remote-media-share\/[^/]+\/release\.crx$/);
  expect([name, mime]).toEqual(['release.crx', 'application/x-chrome-extension']);
});

it('keeps the inline PDF download path unchanged', async () => {
  const url = 'data:application/pdf;base64,JVBERi0xLjQ=';
  await expect(saveMediaUrlToPhone(url, 'application/pdf', 'report.pdf')).resolves.toBe('saved');
  expect(io.savePreviewImage).not.toHaveBeenCalled();
  const [uri, name, mime] = io.saveFileAs.mock.calls[0]!;
  expect(uri).toMatch(/^file:\/\/\/app\/cache\/remote-media-share\/[^/]+\/report\.pdf$/);
  expect([name, mime]).toEqual(['report.pdf', 'application/pdf']);
});

it('keeps the inline text download path unchanged', async () => {
  const url = 'data:text/plain;base64,aGVsbG8=';
  await expect(saveMediaUrlToPhone(url, 'text/plain', 'note.txt')).resolves.toBe('saved');
  expect(io.savePreviewImage).not.toHaveBeenCalled();
  const [uri, name, mime] = io.saveFileAs.mock.calls[0]!;
  expect(uri).toMatch(/^file:\/\/\/app\/cache\/remote-media-share\/[^/]+\/note\.txt$/);
  expect([name, mime]).toEqual(['note.txt', 'text/plain']);
});
