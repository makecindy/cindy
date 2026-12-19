import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { apiFetchRaw } from '@/api/client';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { i18n } from '@/i18n';
import { uploadMobileAttachmentFromFile } from '@/session/mobileAttachmentUpload';

const fsMock = vi.hoisted(() => ({
  cacheDirectory: 'file:///app/cache/',
  copyAsync: vi.fn(),
  getInfoAsync: vi.fn(),
  deleteAsync: vi.fn(),
  readAsStringAsync: vi.fn(),
  EncodingType: { Base64: 'base64' },
}));

vi.mock('expo-file-system/legacy', () => fsMock);

const nativeFileMock = vi.hoisted(() => ({
  bytes: new Uint8Array([1, 2, 3, 4]),
  close: vi.fn(),
}));

vi.mock('expo-file-system', () => ({
  File: class {
    open() {
      let offset = 0;
      return {
        get offset() { return offset; },
        set offset(next: number | null) { offset = next ?? 0; },
        readBytes: async (length: number) => nativeFileMock.bytes.slice(offset, offset + length),
        close: nativeFileMock.close,
      };
    }
  },
}));

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

beforeEach(() => {
  setMobileAuthOwner('alice');
  fsMock.cacheDirectory = 'file:///app/cache/';
  fsMock.copyAsync.mockReset().mockResolvedValue(undefined);
  fsMock.getInfoAsync.mockReset().mockResolvedValue({ exists: true, size: 4 });
  fsMock.deleteAsync.mockReset().mockResolvedValue(undefined);
  nativeFileMock.close.mockReset();
});

describe('uploadMobileAttachmentFromFile alreadySnapshotted copy skip', () => {
  it('skips FileSystem.copyAsync for cache-resident exclusive files and preserves the file for caller staging/retry', async () => {
    const uploadFile = vi.fn(async () => ({ status: 200 }));
    const retainImage = vi.fn(async () => undefined);
    const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example/put', key: 'uploads/img.jpg' }));
    const cachedUri = 'file:///app/cache/ImageManipulator/out-1.jpg';

    await uploadMobileAttachmentFromFile(
      { name: 'img.jpg', size: 4, mimeType: 'image/jpeg' },
      cachedUri,
      {
        token: 'token-1',
        alreadySnapshotted: true,
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          retainImage,
        },
      },
    );

    expect(fsMock.copyAsync).not.toHaveBeenCalled();
    expect(fsMock.getInfoAsync).toHaveBeenCalledWith(cachedUri);
    expect(uploadFile).toHaveBeenCalledWith('https://oss.example/put', cachedUri, expect.any(Object), expect.any(Object));
    expect(retainImage).toHaveBeenCalledWith(expect.any(String), cachedUri);
    expect(fsMock.deleteAsync).not.toHaveBeenCalled();
  });

  it('still snapshots and cleans up temporary copies for external URIs, path traversal URIs, or unmarked uploads', async () => {
    const uploadFile = vi.fn(async () => ({ status: 200 }));
    const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example/put', key: 'uploads/doc.pdf' }));

    for (const [uri, alreadySnapshotted] of [
      ['file:///external/photos/shot.png', true],
      ['file:///app/cache/../documents/secret.pdf', true],
      ['file:///app/cache/ImageManipulator/out-2.jpg', false],
    ] as const) {
      fsMock.copyAsync.mockClear();
      fsMock.deleteAsync.mockClear();
      await uploadMobileAttachmentFromFile(
        { name: 'doc.pdf', size: 4, mimeType: 'application/pdf' },
        uri,
        {
          token: 'token-1',
          alreadySnapshotted,
          deps: {
            apiFetch: apiFetch as unknown as typeof apiFetchRaw,
            uploadFile,
            retainImage: vi.fn(async () => undefined),
          },
        },
      );
      expect(fsMock.copyAsync).toHaveBeenCalledTimes(1);
      expect(fsMock.copyAsync.mock.calls[0]?.[0]?.from).toBe(uri);
      expect(fsMock.deleteAsync).toHaveBeenCalledTimes(1);
      expect(fsMock.deleteAsync.mock.calls[0]?.[0]).not.toBe(uri);
    }
  });

  it('works with encrypted upload path without copying cache-resident exclusive files or deleting them on failure', async () => {
    const uninstall = installMobileAgentNetMedia({
      available: (device) => device === 'host-1',
      requiresEncryption: () => true,
      async upload() {
        throw new Error('network failed');
      },
    });
    const cachedUri = 'file:///app/cache/DocumentPicker/spec.pdf';
    try {
      await expect(uploadMobileAttachmentFromFile(
        { name: 'spec.pdf', size: 4, mimeType: 'application/pdf' },
        cachedUri,
        { token: 'token-1', deviceId: 'host-1', alreadySnapshotted: true },
      )).rejects.toThrow('network failed');
      expect(fsMock.copyAsync).not.toHaveBeenCalled();
      expect(fsMock.deleteAsync).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });
});
