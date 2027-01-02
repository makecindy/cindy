import { DirectMediaRouteState } from '@cindy/agent-net-protocol';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { endRemoteAccess } from '@cindy/maker-shared/remote-access-scope';
import { endSharedTaskAccess } from '@/device-link/remoteAccessTargets';
import { __testing as authOwnerTesting, rememberMobileAccessToken, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { apiFetchRaw, registerAccountUnavailableHandler } from '@/api/client';
import { clearMobileAgentNetMediaRoutes, resetMobileAgentNetMediaRoutes } from '@/device-link/agentNetMediaRouteStore';
import { installPeerStreamTransport, installPeerUpload } from '@/device-link/peerFileRegistry';
import { installMobileAgentNetMedia } from '@/device-link/agentNetMediaRegistry';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { buildPeerAttachmentRef, parsePeerAttachmentRef, sharedTaskHostPeer } from '@cindy/device-link';
import { DEVICE_LINK_API_BASE_URL, getOfficialDeviceLinkApiBaseUrl, setDeviceLinkApiBaseOverride } from '@/config/env';
import { i18n } from '@/i18n';
import { buildAttachmentOssRef, parseAttachmentOssRef } from '@/session/attachmentOssRef';
import { attachmentFailureDiagnostic, attachmentFailureMessage } from '@/session/attachmentUploadFailure';
import { configureNativeBackgroundUploadRuntime } from '@/session/nativeBackgroundUpload';
import {
  deleteMobileAttachmentUpload,
  discardMobileUploadedAttachment,
  presignMobileAttachmentUpload,
  putMobileAttachmentUpload,
  putMobileAttachmentUploadFromFile,
  uploadMobileAttachment,
  uploadMobileAttachmentFromFile,
} from '@/session/mobileAttachmentUpload';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

const readFileChunk = vi.fn(async (_uri: string, _position: number, length: number) =>
  Buffer.alloc(length, 0x78).toString('base64'),
);
beforeEach(() => {
  setMobileAuthOwner('alice');
  setActiveSelfHostedRelay(null);
  clearMobileAgentNetMediaRoutes();
});

describe('mobileAttachmentUpload', () => {
  it.each((['body', 'file'] as const).flatMap(path => [false, true].map(onlyEncrypted => ({ path, onlyEncrypted }))))
    ('keeps shared-task $path uploads encrypted (onlyEncrypted=$onlyEncrypted)', async ({ path, onlyEncrypted }) => {
      const deviceId = sharedTaskHostPeer('unit-shared-task', 'host'), legacy = vi.fn();
      const off = installMobileAgentNetMedia({ available: device => device === deviceId, requiresEncryption: () => onlyEncrypted,
        async upload(options) {
          expect(options.deviceId).toBe(deviceId);
          expect(await options.read(0, 3)).toEqual(new Uint8Array([120, 120, 120]));
          return { key: 'agent-net-v3/unit-shared-fixture', sha256: 'a'.repeat(64) };
        } });
      try {
        const options = { token: 'unit-unused-token', deviceId, sharedTaskId: 'unit-shared-task',
          deps: { apiFetch: legacy, fetch: legacy, readFileChunk: async () => 'eHh4' } };
        const candidate = { name: 'note.txt', size: 3, mimeType: 'text/plain' };
        const attachment = path === 'body'
          ? await uploadMobileAttachment(candidate, new Uint8Array([120, 120, 120]).buffer, options)
          : await uploadMobileAttachmentFromFile(candidate, 'file:///unit-note', options);
        expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('agent-net-v3/unit-shared-fixture');
        expect(legacy).not.toHaveBeenCalled();
      } finally { off(); }
    });
  it.each(['success', 'failure', 'unavailable'] as const)('keeps an encrypted upload on its selected adapter (native result=%s)', async (result) => {
    const legacy = vi.fn(), readFileChunk = vi.fn(async () => 'eHh4');
    const off = installMobileAgentNetMedia({ available: device => device === 'paired-v2', requiresEncryption: () => result !== 'unavailable',
      async upload(options) {
        expect(await options.read(0, 3)).toEqual(new Uint8Array([120, 120, 120]));
        if (result === 'failure') throw new Error('NATIVE_UPLOAD_FAILED');
        if (result === 'unavailable') return null;
        return { key: 'agent-net-v3/unit-public-fixture', sha256: 'a'.repeat(64) };
      } });
    try {
      const work = uploadMobileAttachmentFromFile({ name: 'note.txt', size: 3, mimeType: 'text/plain' }, 'file:///unit-note', {
        token: 'unit-unused-account-token', deviceId: 'paired-v2', deps: { apiFetch: legacy, readFileChunk },
      });
      if (result === 'failure') await expect(work).rejects.toThrow('NATIVE_UPLOAD_FAILED');
      else if (result === 'unavailable') await expect(work).rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
      else expect(parseAttachmentOssRef((await work).path)?.ossKey).toBe('agent-net-v3/unit-public-fixture');
      expect(legacy).not.toHaveBeenCalled();
    } finally { off(); }
  });
  it.each(['cancelled', 'outbox-removed', 'account-switched'] as const)('rejects and does not retain a late upload after %s', async (reason) => {
    const abort = new AbortController();
    let active = true;
    const retainImage = vi.fn();
    const off = installPeerUpload(async (_device, _uri, metadata) => {
      if (reason === 'cancelled') abort.abort();
      if (reason === 'outbox-removed') active = false;
      if (reason === 'account-switched') { setMobileAuthOwner('bob'); setMobileAuthOwner('alice'); }
      return buildPeerAttachmentRef({ ...metadata, ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' });
    });
    try {
      await expect(uploadMobileAttachmentFromFile({ name: 'photo.png', size: 4, mimeType: 'image/png' }, 'file:///source', {
        token: 'token', deviceId: 'computer', signal: abort.signal, isActive: () => active,
        deps: { readFileChunk, retainImage },
      })).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
      expect(retainImage).not.toHaveBeenCalled();
    } finally { off(); }
  });
  it.each(['oss', 'peer'] as const)('retains the sent %s image snapshot before cleanup', async (transport) => {
    const order: string[] = [];
    let retained: { ref: string; uri: string } | undefined;
    const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example/upload', key: 'uploads/photo.png' }));
    const off = installPeerUpload(async (_device, _uri, metadata) => transport === 'peer'
      ? buildPeerAttachmentRef({ ...metadata, ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }) : null);
    try {
      const attachment = await uploadMobileAttachmentFromFile({ name: 'photo.png', size: 4, mimeType: 'image/png' }, 'file:///draft', {
        deviceId: 'computer', token: 'token', deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          readFileChunk, uploadFile: async () => ({ status: 200 }),
          snapshotFile: async () => ({ uri: 'file:///snapshot', size: 4, cleanup: async () => { order.push('cleanup'); } }),
          retainImage: async (ref, uri) => { retained = { ref, uri }; order.push('retain'); },
        },
      });
      expect(retained).toEqual({ ref: attachment.url ?? attachment.path, uri: 'file:///snapshot' });
      expect(order).toEqual(['retain', 'cleanup']);
    } finally { off(); }
  });

  it('uploads prepared bytes to the captured peer without presigning OSS', async () => {
    const apiFetch = vi.fn();
    const peer = vi.fn(async (_device, _uri, metadata) => buildPeerAttachmentRef({ ...metadata, ticket: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }));
    const off = installPeerUpload(peer);
    try {
      const attachment = await uploadMobileAttachmentFromFile({ name: 'a.txt', size: 4, mimeType: 'text/plain' }, 'file:///source', {
        deviceId: 'host-a', token: 'token', deps: { apiFetch, readFileChunk },
      });
      expect(peer.mock.calls[0][0]).toBe('host-a');
      expect(parsePeerAttachmentRef(attachment.path)?.size).toBe(4);
      expect(apiFetch).not.toHaveBeenCalled();
    } finally { off(); }
  });
  it('never starts OSS after a cancelled peer upload', async () => {
    const apiFetch = vi.fn();
    const off = installPeerUpload(async () => { throw new Error('FILE_PEER_CANCELLED'); });
    try {
      await expect(uploadMobileAttachmentFromFile({ name: 'a.txt', size: 4 }, 'file:///source', {
        deviceId: 'host-a', token: 'token', deps: { apiFetch, readFileChunk },
      })).rejects.toThrow('CANCELLED');
      expect(apiFetch).not.toHaveBeenCalled();
    } finally { off(); }
  });
  it('falls back to OSS when the peer adapter declines an upload', async () => {
    const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example/upload', key: 'cindy/device-link/u/a.txt' }));
    const uploadFile = vi.fn(async () => ({ status: 200 }));
    const off = installPeerUpload(async () => null);
    try {
      const attachment = await uploadMobileAttachmentFromFile({ name: 'a.txt', size: 4 }, 'file:///source', {
        deviceId: 'host-a', token: 'token', deps: { apiFetch: apiFetch as unknown as typeof apiFetchRaw, uploadFile, readFileChunk },
      });
      expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('cindy/device-link/u/a.txt');
      expect(uploadFile).toHaveBeenCalledOnce();
    } finally { off(); }
  });
  it('presigns against the captured shared task rather than the private account namespace', async () => {
    const apiFetch = vi.fn(async () => ({ putUrl: 'https://oss.example/upload', key: 'cindy/device-link/shared-task/task/u/file.png', expiresAt: '2026-09-16T12:00:00Z' }));
    await presignMobileAttachmentUpload({ name: 'file.png', size: 10, mimeType: 'image/png' }, {
      token: 'token', sharedTaskId: 'task', deps: { apiFetch: apiFetch as unknown as typeof apiFetchRaw },
    });
    expect(apiFetch).toHaveBeenCalledWith('/api/device-link/media/presign-put', expect.objectContaining({
      body: { size: 10, ext: 'png', contentType: 'image/png', sharedTaskId: 'task' },
    }));
  });
  it.each([
    ['another computer is revoked', undefined, () => endRemoteAccess('other-device'), 2],
    ['the shared task is left', 'shared-1', () => endSharedTaskAccess('shared-1'), 1],
    ['another shared task is left', 'shared-1', () => endSharedTaskAccess('shared-2'), 2],
  ] as const)('decides whether to retry a presign when %s', async (_name, sharedTaskId, change, attempts) => {
    const apiFetch = vi.fn(async () => {
      if (apiFetch.mock.calls.length === 1) setTimeout(change, 0);
      throw new Error('NETWORK_UNAVAILABLE');
    });
    await expect(presignMobileAttachmentUpload({ name: 'file.png', size: 10, mimeType: 'image/png' }, {
      token: 'synthetic', sharedTaskId, deps: { apiFetch: apiFetch as never },
    })).rejects.toThrow('NETWORK_UNAVAILABLE');
    expect(apiFetch).toHaveBeenCalledTimes(attempts);
  });

  it('requests a device-link media presign-put with desktop-compatible file metadata', async () => {
    const apiFetch = vi.fn(async () => ({
      putUrl: 'https://oss.example/upload',
      key: 'cindy/device-link/user-1/spec.pdf',
      expiresAt: '2026-06-16T00:00:00.000Z',
    }));

    const result = await presignMobileAttachmentUpload(
      {
        name: 'spec.pdf',
        size: 4096,
        mimeType: 'application/pdf',
      },
      {
        token: 'token-1',
        deps: { apiFetch: apiFetch as unknown as typeof apiFetchRaw },
      },
    );

    expect(apiFetch).toHaveBeenCalledWith('/api/device-link/media/presign-put', {
      baseUrl: DEVICE_LINK_API_BASE_URL,
      method: 'POST',
      token: 'token-1',
      timeoutMs: 12_000,
      body: {
        size: 4096,
        contentType: 'application/pdf',
        ext: 'pdf',
      },
    });
    expect(result.key).toBe('cindy/device-link/user-1/spec.pdf');
  });

  it('uploads bytes with the signed PUT url', async () => {
    const fetchPut = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
    } as Response));
    const data = new Blob(['hello'], { type: 'text/plain' });

    await putMobileAttachmentUpload('https://oss.example/upload', data, 'text/plain', {
      fetch: fetchPut,
    });

    expect(fetchPut).toHaveBeenCalledWith('https://oss.example/upload', {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/plain',
        'x-oss-object-acl': 'private',
      },
      body: data,
      signal: expect.any(AbortSignal),
    });
  });

  it('returns an OSS-ref attachment after successful upload', async () => {
    const apiFetch = vi.fn(async () => ({
      putUrl: 'https://oss.example/upload',
      key: 'cindy/device-link/user-1/photo.png',
      expiresAt: '2026-06-16T00:00:00.000Z',
    }));
    const fetchPut = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
    } as Response));

    const attachment = await uploadMobileAttachment(
      {
        name: 'photo.png',
        size: 5,
        mimeType: 'image/png',
      },
      new Blob(['image'], { type: 'image/png' }),
      {
        token: 'token-1',
        id: 'mobile-upload-1',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          fetch: fetchPut,
        },
      },
    );

    expect(attachment).toMatchObject({
      id: 'mobile-upload-1',
      name: 'photo.png',
      category: 'image',
      mimeType: 'image/png',
      size: 5,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(attachment.url).toBe(attachment.path);
    expect(parseAttachmentOssRef(attachment.path)).toEqual({
      ossKey: 'cindy/device-link/user-1/photo.png',
      mimeType: 'image/png',
      originalName: 'photo.png',
      size: 5,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('rejects a file beyond the OSS limit before any presign or PUT (no orphaned OSS object)', async () => {
    const apiFetch = vi.fn();
    const fetchPut = vi.fn();

    await expect(
      uploadMobileAttachment(
        {
          name: 'archive.zip',
          size: 2 * 1024 * 1024 * 1024 + 1,
          mimeType: 'application/zip',
        },
        new Blob(['zip'], { type: 'application/zip' }),
        {
          token: 'token-1',
          deps: {
            apiFetch: apiFetch as unknown as typeof apiFetchRaw,
            fetch: fetchPut,
          },
        },
      ),
    ).rejects.toThrow('文件超过 2 GB，只能在与电脑直连时发送');

    expect(apiFetch).not.toHaveBeenCalled();
    expect(fetchPut).not.toHaveBeenCalled();
  });

  it('fails when OSS PUT does not accept the upload, surfacing the OSS error code', async () => {
    const fetchPut = vi.fn(async () => ({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: async () => '<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code></Error>',
    } as unknown as Response));

    await expect(putMobileAttachmentUpload('https://oss.example/upload', new Blob(['x']), 'text/plain', {
      fetch: fetchPut,
    })).rejects.toThrow('附件上传失败：HTTP 403 (SignatureDoesNotMatch)');
  });

  it('still reports the bare status when the OSS error body is unavailable', async () => {
    const fetchPut = vi.fn(async () => ({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
    } as Response));

    await expect(putMobileAttachmentUpload('https://oss.example/upload', new Blob(['x']), 'text/plain', {
      fetch: fetchPut,
    })).rejects.toThrow('附件上传失败：HTTP 403');
  });

  it('uploads a local file natively with the signed PUT url and OSS headers', async () => {
    const uploadFile = vi.fn(async () => ({ status: 200 }));

    await putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/photo.png', 'image/png', {
      uploadFile,
    });

    expect(uploadFile).toHaveBeenCalledWith('https://oss.example/upload', 'file:///tmp/photo.png', {
      'Content-Type': 'image/png',
      'x-oss-object-acl': 'private',
    }, { signal: expect.any(AbortSignal), onProgress: expect.any(Function) });
  });

  it('uploads a Chat Server file without adding unsigned OSS headers', async () => {
    const uploadFile = vi.fn(async (_url: string, _uri: string, headers: Record<string, string>) =>
      Object.keys(headers).length === 1 && headers['Content-Type'] === 'image/png'
        ? { status: 200 }
        : { status: 403, body: '<Error><Code>SignatureDoesNotMatch</Code></Error>' });
    await expect(putMobileAttachmentUploadFromFile('https://chat-upload.example/signed', 'file:///photo.png', 'image/png',
      { uploadFile }, { signedHeaders: { 'Content-Type': 'image/png' } })).resolves.toBeUndefined();
    expect(uploadFile).toHaveBeenCalledOnce();
  });

  it('returns an OSS-ref attachment after successful native file upload', async () => {
    const apiFetch = vi.fn(async () => ({
      putUrl: 'https://oss.example/upload',
      key: 'cindy/device-link/user-1/photo.png',
      expiresAt: '2026-06-16T00:00:00.000Z',
    }));
    const uploadFile = vi.fn(async () => ({ status: 200 }));

    const attachment = await uploadMobileAttachmentFromFile(
      {
        name: 'photo.png',
        size: 12,
        mimeType: 'image/png',
      },
      'file:///tmp/photo.png',
      {
        token: 'token-1',
        id: 'mobile-upload-2',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          readFileChunk,
        },
      },
    );

    expect(uploadFile).toHaveBeenCalledWith('https://oss.example/upload', 'file:///tmp/photo.png', {
      'Content-Type': 'image/png',
      'x-oss-object-acl': 'private',
    }, { signal: expect.any(AbortSignal), onProgress: expect.any(Function) });
    expect(attachment).toMatchObject({
      id: 'mobile-upload-2',
      name: 'photo.png',
      category: 'image',
      mimeType: 'image/png',
      size: 12,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(parseAttachmentOssRef(attachment.path)).toEqual({
      ossKey: 'cindy/device-link/user-1/photo.png',
      mimeType: 'image/png',
      originalName: 'photo.png',
      size: 12,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it.each(['copy', 'stat'])('keeps uncoded snapshot %s errors out of the composer and cleans up only the snapshot', async stage => {
    const source = 'file:///cache/DocumentPicker/private.xlsx';
    const cause = new Error(`Cannot copy ${source} into file:///cache/device-link-upload-1`);
    const copyAsync = vi.fn(async (_paths: { from: string; to: string }) => {
      if (stage === 'copy') throw cause;
    });
    const deleteAsync = vi.fn(async () => undefined);
    vi.doMock('expo-file-system/legacy', () => ({
      cacheDirectory: 'file:///cache/',
      getInfoAsync: async (uri: string) => {
        if (uri === source) return { exists: true, isDirectory: false, size: 4 };
        throw cause;
      },
      copyAsync,
      deleteAsync,
    }));
    try {
      const apiFetch = vi.fn();
      const error: unknown = await uploadMobileAttachmentFromFile(
        { name: 'private.xlsx', size: 4 }, source, { token: null, deps: { apiFetch } },
      ).catch((failure: unknown) => failure);
      expect(attachmentFailureMessage(error, key => key)).toBe('composer.upload.copyFailed');
      const diagnostic = attachmentFailureDiagnostic(error, key => key);
      expect(diagnostic.report && diagnostic.error).toBe(cause);
      expect(copyAsync).toHaveBeenCalledExactlyOnceWith({ from: source, to: expect.stringMatching(/^file:\/\/\/cache\/device-link-upload-/) });
      expect(deleteAsync).toHaveBeenCalledExactlyOnceWith(copyAsync.mock.calls[0][0].to, { idempotent: true });
      expect(apiFetch).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('expo-file-system/legacy');
    }
  });

  it('hashes and uploads the same immutable snapshot file', async () => {
    const apiFetch = vi.fn(async () => ({
      putUrl: 'https://oss.example/upload',
      key: 'xdt-maker/device-link/user-1/photo.png',
      expiresAt: '2026-06-16T00:00:00.000Z',
    }));
    const uploadFile = vi.fn(async () => ({ status: 200 }));
    const cleanup = vi.fn(async () => undefined);
    const snapshotFile = vi.fn(async () => ({
      uri: 'file:///cache/upload-snapshot.png',
      size: 12,
      cleanup,
    }));
    const snapshotRead = vi.fn(async (uri: string, _position: number, length: number) => {
      expect(uri).toBe('file:///cache/upload-snapshot.png');
      return Buffer.alloc(length, 0x78).toString('base64');
    });

    await uploadMobileAttachmentFromFile(
      { name: 'photo.png', size: 12, mimeType: 'image/png' },
      'file:///tmp/mutable-photo.png',
      {
        token: 'token-1',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          readFileChunk: snapshotRead,
          snapshotFile,
        },
      },
    );

    expect(snapshotFile).toHaveBeenCalledWith('file:///tmp/mutable-photo.png');
    expect(uploadFile).toHaveBeenCalledWith(
      'https://oss.example/upload',
      'file:///cache/upload-snapshot.png',
      expect.any(Object),
      { signal: expect.any(AbortSignal), onProgress: expect.any(Function) },
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('falls back to application/octet-stream in BOTH presign and PUT headers when mimeType is missing', async () => {
    const apiFetch = vi.fn(async () => ({
      putUrl: 'https://oss.example/upload',
      key: 'cindy/device-link/user-1/file.pdf',
      expiresAt: '2026-06-16T00:00:00.000Z',
    }));
    const uploadFile = vi.fn(async () => ({ status: 200 }));

    await uploadMobileAttachmentFromFile(
      {
        name: 'scan.pdf',
        size: 128,
        mimeType: undefined,
      },
      'file:///tmp/scan.pdf',
      {
        token: 'token-1',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          readFileChunk,
        },
      },
    );

    expect(apiFetch).toHaveBeenCalledWith(
      '/api/device-link/media/presign-put',
      expect.objectContaining({
        body: expect.objectContaining({
          contentType: 'application/octet-stream',
        }),
      }),
    );
    expect(uploadFile).toHaveBeenCalledWith(
      'https://oss.example/upload',
      'file:///tmp/scan.pdf',
      {
        'Content-Type': 'application/octet-stream',
        'x-oss-object-acl': 'private',
      },
      { signal: expect.any(AbortSignal), onProgress: expect.any(Function) },
    );
  });

  it('surfaces the OSS error code from the native file PUT failure body', async () => {
    const uploadFile = vi.fn(async () => ({
      status: 403,
      body: '<?xml version="1.0"?><Error><Code>SignatureDoesNotMatch</Code></Error>',
    }));

    await expect(putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', {
      uploadFile,
    })).rejects.toThrow('附件上传失败：HTTP 403 (SignatureDoesNotMatch)');
  });

  it('rejects a file beyond the OSS limit before hashing or presign when no direct connection is possible', async () => {
    const apiFetch = vi.fn();
    const uploadFile = vi.fn();

    await expect(
      uploadMobileAttachmentFromFile(
        {
          name: 'archive.zip',
          size: 2 * 1024 * 1024 * 1024 + 1,
          mimeType: 'application/zip',
        },
        'file:///tmp/archive.zip',
        {
          token: 'token-1',
          deps: {
            apiFetch: apiFetch as unknown as typeof apiFetchRaw,
            uploadFile,
          },
        },
      ),
    ).rejects.toThrow('文件超过 2 GB，只能在与电脑直连时发送');

    expect(apiFetch).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('fails when the native file PUT does not accept the upload', async () => {
    const uploadFile = vi.fn(async () => ({ status: 403 }));

    await expect(putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', {
      uploadFile,
    })).rejects.toThrow('附件上传失败：HTTP 403');
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it('retries once after a native transport error and succeeds', async () => {
    const uploadFile = vi.fn()
      .mockRejectedValueOnce(new Error("Unable to upload the file: 'Error Domain=NSURLErrorDomain Code=-1'"))
      .mockResolvedValueOnce({ status: 200 });

    await putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', {
      uploadFile,
    });

    expect(uploadFile).toHaveBeenCalledTimes(2);
  });

  it('wraps repeated native transport errors into a readable Chinese message', async () => {
    const nativeMessage = "Unable to upload the file: 'Error Domain=NSURLErrorDomain Code=-1 \"unknown error\"'";
    const uploadFile = vi.fn(async () => {
      throw new Error(nativeMessage);
    });

    await expect(putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', {
      uploadFile,
    })).rejects.toThrow('附件上传失败：网络传输异常，请检查网络后重试。');
    expect(uploadFile).toHaveBeenCalledTimes(2);
  });

  it('settles after bounded automatic recovery even when native upload ignores abort', async () => {
    vi.useFakeTimers();
    try {
      const uploadFile = vi.fn(() => new Promise<{ status: number }>(() => {}));

      const pending = putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', {
        uploadFile,
      });
      const expectation = expect(pending).rejects.toThrow('附件上传超时，请检查网络后重试。');
      await vi.advanceTimersByTimeAsync(120_800);
      await expectation;
      expect(uploadFile).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('automatically recovers a stuck PUT using the same bytes and ignores its late success', async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst!: (value: { status: number }) => void;
      const uploadFile = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
        .mockResolvedValueOnce({ status: 200 });
      const onLateSuccess = vi.fn();
      const pending = putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', { uploadFile }, { onLateSuccess });
      await vi.advanceTimersByTimeAsync(60_800);
      await pending;
      expect(uploadFile).toHaveBeenCalledTimes(2);
      expect(uploadFile.mock.calls[0].slice(0, 3)).toEqual(uploadFile.mock.calls[1].slice(0, 3));
      expect(uploadFile.mock.calls[0][3].signal.aborted).toBe(true);
      resolveFirst({ status: 200 });
      await vi.advanceTimersByTimeAsync(0);
      expect(onLateSuccess).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('reclaims a late native success after all attempts failed', async () => {
    vi.useFakeTimers();
    try {
      let resolveFirst!: (value: { status: number }) => void;
      const uploadFile = vi.fn()
        .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
        .mockResolvedValueOnce({ status: 403 });
      const onLateSuccess = vi.fn();
      const pending = putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', { uploadFile }, { onLateSuccess });
      const failed = expect(pending).rejects.toThrow('HTTP 403');
      await vi.advanceTimersByTimeAsync(60_800);
      await failed;
      resolveFirst({ status: 200 });
      await vi.advanceTimersByTimeAsync(0);
      expect(onLateSuccess).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it.each([408, 429, 503])('automatically recovers a temporary HTTP %s failure', async (status) => {
    const uploadFile = vi.fn().mockResolvedValueOnce({ status }).mockResolvedValueOnce({ status: 200 });
    await putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', { uploadFile });
    expect(uploadFile).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'file: retry via accelerate route', path: 'file', accelerateUrl: 'https://bucket.oss-accelerate.example/upload', first: 'network', urls: ['put', 'accelerate'], ok: true },
    { name: 'memory: retry via accelerate route', path: 'body', accelerateUrl: 'https://bucket.oss-accelerate.example/upload', first: 'network', urls: ['put', 'accelerate'], ok: true },
    { name: '403 never uses accelerate route', path: 'file', accelerateUrl: 'https://bucket.oss-accelerate.example/upload', first: 403, urls: ['put'], ok: false },
    { name: 'no accelerate: retry signed URL', path: 'file', accelerateUrl: undefined, first: 'network', urls: ['put', 'put'], ok: true },
    { name: 'malformed accelerate is ignored', path: 'body', accelerateUrl: 'ftp://oss.example/upload', first: 'network', urls: ['put', 'put'], ok: true },
    { name: 'invalid HTTPS accelerate preserves the normal retry', path: 'file', accelerateUrl: 'https://[bad', first: 'network', urls: ['put', 'put'], ok: true },
  ] as const)('$name', async ({ path, accelerateUrl, first, urls, ok }) => {
    vi.useFakeTimers();
    try {
      const putUrl = 'https://oss.example/upload';
      const key = 'cindy/device-link/u/accelerate.txt';
      const apiFetch = vi.fn(async (endpoint: string) => endpoint === '/api/device-link/media/presign-put'
        ? { putUrl, key, expiresAt: 'x', ...(accelerateUrl ? { accelerateUrl } : {}) }
        : { deleted: true });
      const seen: string[] = [];
      const respond = (url: string) => {
        seen.push(url === putUrl ? 'put' : url === accelerateUrl ? 'accelerate' : url);
        if (seen.length > 1) return 200;
        if (first === 'network') throw new Error('The network connection was lost.');
        return first;
      };
      const uploadFile = vi.fn(async (url: string) => ({ status: respond(url) }));
      const fetchPut = vi.fn(async (url: string) => {
        const status = respond(url);
        return { ok: status === 200, status, text: async () => '' } as unknown as Response;
      });
      const candidate = { name: 'accelerate.txt', size: 3, mimeType: 'text/plain' };
      const options = { token: 'token', deps: { apiFetch: apiFetch as unknown as typeof apiFetchRaw, uploadFile, fetch: fetchPut as unknown as typeof fetch, readFileChunk: async () => 'eHh4' } };
      const pending = path === 'file'
        ? uploadMobileAttachmentFromFile(candidate, 'file:///accelerate.txt', options)
        : uploadMobileAttachment(candidate, new Uint8Array([120, 120, 120]).buffer, options);
      const settled = pending.then((attachment) => ({ attachment }), (error: Error) => ({ error }));
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await settled;
      if (ok) {
        expect('attachment' in result && parseAttachmentOssRef(result.attachment.path)?.ossKey).toBe(key);
      } else {
        expect('error' in result && result.error.message).toContain('HTTP 403');
        expect(apiFetch).toHaveBeenCalledWith('/api/device-link/media', expect.objectContaining({ body: { key } }));
      }
      expect(seen).toEqual(urls);
    } finally { vi.useRealTimers(); }
  });

  it('bounds Blob uploads even when fetch ignores abort', async () => {
    vi.useFakeTimers();
    try {
      const fetchPut = vi.fn(() => new Promise<Response>(() => {}));
      const pending = putMobileAttachmentUpload('https://oss.example/upload', new Blob(['x']), 'text/plain', { fetch: fetchPut });
      const failed = expect(pending).rejects.toThrow('附件上传超时');
      await vi.advanceTimersByTimeAsync(240_800);
      await failed;
      expect(fetchPut).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('lets a slow native upload continue while bytes advance and retires its progress callback', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { status: number }) => void;
      let progress!: (bytes: number) => void;
      let signal!: AbortSignal;
      const uploadFile = vi.fn((_url, _uri, _headers, opts) => {
        progress = opts.onProgress;
        signal = opts.signal;
        return new Promise<{ status: number }>((resolve) => { finish = resolve; });
      });
      const pending = putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', { uploadFile });
      await vi.advanceTimersByTimeAsync(50_000);
      progress(100);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(signal.aborted).toBe(false);
      expect(uploadFile).toHaveBeenCalledTimes(1);
      finish({ status: 200 });
      await pending;
      progress(200);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('has no fixed total deadline for a large native upload that keeps progressing', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: { status: number }) => void;
      let progress!: (bytes: number) => void;
      let signal!: AbortSignal;
      const uploadFile = vi.fn((_url, _uri, _headers, opts) => {
        progress = opts.onProgress;
        signal = opts.signal;
        return new Promise<{ status: number }>((resolve) => { finish = resolve; });
      });
      const pending = putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/big.mov', 'video/quicktime', { uploadFile });
      for (let minute = 1; minute <= 10; minute += 1) {
        await vi.advanceTimersByTimeAsync(50_000);
        progress(minute * 100 * 1024 * 1024);
      }
      expect(signal.aborted).toBe(false);
      expect(uploadFile).toHaveBeenCalledTimes(1);
      finish({ status: 200 });
      await pending;
    } finally { vi.useRealTimers(); }
  });

  it('duplicate progress events cannot keep a stalled native upload alive', async () => {
    vi.useFakeTimers();
    try {
      let progress!: (bytes: number) => void;
      const uploadFile = vi.fn()
        .mockImplementationOnce((_url, _uri, _headers, opts) => {
          progress = opts.onProgress;
          return new Promise(() => {});
        })
        .mockResolvedValueOnce({ status: 200 });
      const pending = putMobileAttachmentUploadFromFile('https://oss.example/upload', 'file:///tmp/x.png', 'image/png', { uploadFile });
      progress(100);
      await vi.advanceTimersByTimeAsync(50_000);
      progress(100);
      await vi.advanceTimersByTimeAsync(10_800);
      await pending;
      expect(uploadFile).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each(['resume-progress', 'background-completion', 'resume-stall'] as const)(
    'uses foreground observations for a managed file upload: %s', async scenario => {
      vi.useFakeTimers();
      let state = 'active';
      let stateListener: ((value: string) => void) | undefined;
      const setState = (value: string) => { state = value; stateListener?.(value); };
      configureNativeBackgroundUploadRuntime({
        platform: 'android', native: { startUpload: vi.fn() }, getAppState: () => state,
        addAppStateListener: callback => { stateListener = callback; return { remove() { stateListener = undefined; } }; },
      });
      const urls: string[] = [];
      let progress!: (sent: number) => void;
      let finish!: (value: { status: number }) => void;
      const route = new DirectMediaRouteState();
      const primary = 'https://oss.example/primary';
      const accelerateUrl = 'https://oss.example/accelerate';
      const sizeBytes = 2 * 1024 * 1024;
      try {
        const pending = putMobileAttachmentUploadFromFile(primary, 'file:///clip.bin', undefined, {
          uploadFile: (url, _uri, _headers, opts) => {
            urls.push(url);
            if (url !== primary) return Promise.resolve({ status: 200 });
            progress = opts!.onProgress!;
            return new Promise(resolve => { finish = resolve; });
          },
        }, { sizeBytes, backgroundManaged: true, accelerateUrl, mediaRoute: route });
        progress(256 * 1024);
        await vi.advanceTimersByTimeAsync(1_000);
        setState('background');
        await vi.advanceTimersByTimeAsync(120_000);
        expect(urls).toEqual([primary]);
        if (scenario === 'background-completion') {
          progress(sizeBytes);
          finish({ status: 200 });
        } else {
          setState('active');
          await vi.advanceTimersByTimeAsync(200);
          if (scenario === 'resume-progress') {
            progress(512 * 1024);
            finish({ status: 200 });
          } else {
            setState('active');
            await vi.advanceTimersByTimeAsync(5_800);
            expect(urls).toEqual([primary, accelerateUrl]);
          }
        }
        await pending;
        expect(urls).toEqual(scenario === 'resume-stall' ? [primary, accelerateUrl] : [primary]);
        expect(route.prefersAccelerate()).toBe(scenario === 'resume-stall');
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        finish?.({ status: 200 });
        configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
        vi.useRealTimers();
      }
    },
  );

  it('persists the new native attempt before switching to the accelerate URL', async () => {
    const ids: string[] = [];
    const startUpload = vi.fn(async ({ transferId }: { transferId: string }) => {
      expect(transferId).toBe(ids.at(-1));
      return { transferId, status: ids.length === 1 ? 503 : 200 };
    });
    const acknowledgeUpload = vi.fn(async () => {});
    configureNativeBackgroundUploadRuntime({ platform: 'ios', native: { startUpload, acknowledgeUpload } });
    try {
      await putMobileAttachmentUploadFromFile('https://oss.example/primary', 'file:///photo.png', 'image/png', {}, {
        accelerateUrl: 'https://oss.example/accelerate',
        onTransferAttempt: async id => { ids.push(id); },
      });
      expect(new Set(ids).size).toBe(2);
      expect(startUpload).toHaveBeenNthCalledWith(1, expect.objectContaining({ url: 'https://oss.example/primary', transferId: ids[0] }));
      expect(startUpload).toHaveBeenNthCalledWith(2, expect.objectContaining({ url: 'https://oss.example/accelerate', transferId: ids[1] }));
      expect(acknowledgeUpload.mock.calls).toEqual([[ids[0]]]);
    } finally {
      configureNativeBackgroundUploadRuntime({ platform: 'unknown', native: null });
    }
  });

  it('propagates external cancellation without retrying', async () => {
    const outer = new AbortController();
    const uploadFile = vi.fn((_url: string, _fileUri: string, _headers: Record<string, string>, opts?: { signal?: AbortSignal }) =>
      new Promise<{ status: number }>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('附件上传已取消。')));
      }));

    const pending = putMobileAttachmentUploadFromFile(
      'https://oss.example/upload',
      'file:///tmp/x.png',
      'image/png',
      { uploadFile },
      { signal: outer.signal },
    );
    const expectation = expect(pending).rejects.toThrow('附件上传已取消。');
    outer.abort();
    await expectation;
    expect(uploadFile).toHaveBeenCalledTimes(1);
  });

  it('rejects immediately when called with an already-aborted signal', async () => {
    const outer = new AbortController();
    outer.abort();
    const uploadFile = vi.fn();

    await expect(putMobileAttachmentUploadFromFile(
      'https://oss.example/upload',
      'file:///tmp/x.png',
      'image/png',
      { uploadFile },
      { signal: outer.signal },
    )).rejects.toThrow('附件上传已取消。');
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it('deletes the staged OSS object when an uploaded attachment is discarded before send', async () => {
    const apiFetch = vi.fn(async () => ({ deleted: true }));
    const path = buildAttachmentOssRef({ ossKey: 'cindy/device-link/user-1/photo.png', mimeType: 'image/png' });

    discardMobileUploadedAttachment({ path }, {
      getToken: async () => 'token-1',
      deps: { apiFetch: apiFetch as unknown as typeof apiFetchRaw },
    });
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalled());

    expect(apiFetch).toHaveBeenCalledWith('/api/device-link/media', {
      baseUrl: DEVICE_LINK_API_BASE_URL,
      method: 'DELETE',
      token: 'token-1',
      body: { key: 'cindy/device-link/user-1/photo.png' },
    });
  });

  it('does not sign out the new account when discarding with the old token reports it unavailable', async () => {
    const signOut = vi.fn();
    const dispose = registerAccountUnavailableHandler(signOut);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'ACCOUNT_UNAVAILABLE' } }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const path = buildAttachmentOssRef({ ossKey: 'cindy/device-link/user-1/photo.png' });
    const discard = async (token: string) => {
      fetchMock.mockClear();
      discardMobileUploadedAttachment({ path }, { getToken: async () => token });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    try {
      setMobileAuthOwner('account-a');
      rememberMobileAccessToken('token-a');
      setMobileAuthOwner('account-b');
      rememberMobileAccessToken('token-b');
      await discard('token-a');
      expect(signOut).not.toHaveBeenCalled();
      await discard('token-b');
      expect(signOut).toHaveBeenCalledOnce();
    } finally {
      dispose();
      authOwnerTesting.reset();
      vi.unstubAllGlobals();
    }
  });

  it('does not call the media DELETE endpoint for non-OSS attachments or when delete fails', async () => {
    const apiFetch = vi.fn(async () => ({ deleted: true }));
    discardMobileUploadedAttachment({ path: '/Users/me/docs/spec.pdf' }, {
      getToken: async () => 'token-1',
      deps: { apiFetch: apiFetch as unknown as typeof apiFetchRaw },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(apiFetch).not.toHaveBeenCalled();

    const failingFetch = vi.fn(async () => {
      throw new Error('network down');
    });
    const path = buildAttachmentOssRef({
      ossKey: 'cindy/device-link/user-1/photo.png',
    });
    discardMobileUploadedAttachment(
      { path },
      {
        getToken: async () => 'token-1',
        deps: { apiFetch: failingFetch as unknown as typeof apiFetchRaw },
      },
    );
    await vi.waitFor(() => expect(failingFetch).toHaveBeenCalled());
  });
});

describe('deleteMobileAttachmentUpload', () => {
  it('deletes shared-task objects on the official service and others on the current relay', async () => {
    const apiFetch = vi.fn(async (_path: string, _options: { baseUrl?: string }) => ({ deleted: true }));
    const deps = { apiFetch: apiFetch as unknown as typeof apiFetchRaw };
    setDeviceLinkApiBaseOverride('https://relay.home.example');
    try {
      await deleteMobileAttachmentUpload('cindy/device-link/shared-task/task/member/a.png', { token: 'token', deps });
      await deleteMobileAttachmentUpload('cindy/device-link/account/a.png', { token: 'token', deps });
    } finally {
      setDeviceLinkApiBaseOverride(null);
    }
    expect(apiFetch.mock.calls.map(([, options]) => options.baseUrl)).toEqual([
      getOfficialDeviceLinkApiBaseUrl(),
      'https://relay.home.example',
    ]);
  });
});

describe('Agent-Net preferences readiness before attachment upload', () => {
  it('awaits backend.prepare before checking encryption requirements on cold start', async () => {
    let ready = false;
    const prepare = vi.fn(async () => {
      await Promise.resolve();
      ready = true;
    });
    const uninstall = installMobileAgentNetMedia({
      prepare,
      available: () => false,
      requiresEncryption: () => !ready,
      upload: async () => null,
    });
    const apiFetch = vi.fn(async () => ({
      putUrl: 'https://oss.example.test/put',
      key: 'cindy/device-link/u1/cold-start.pdf',
      expiresAt: '2026-12-01T00:00:00Z',
    }));
    const uploadFile = vi.fn(async () => ({ status: 200 }));
    try {
      const attachment = await uploadMobileAttachmentFromFile(
        { name: 'cold-start.pdf', size: 4, mimeType: 'application/pdf' },
        'file:///share/cold-start.pdf',
        {
          token: 'token-1',
          deviceId: 'mac-1',
          deps: {
            apiFetch: apiFetch as unknown as typeof apiFetchRaw,
            uploadFile,
            readFileChunk: async () => Buffer.from('%PDF').toString('base64'),
          },
        },
      );
      expect(prepare).toHaveBeenCalled();
      expect(attachment.name).toBe('cold-start.pdf');
      expect(uploadFile).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });

  it('reads file:// encrypted uploads directly through a single binary handle and closes it afterwards', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const close = vi.fn();
    const openFile = vi.fn(() => {
      let currentOffset = 0;
      return {
        get offset() { return currentOffset; },
        set offset(next: number | null) { currentOffset = next ?? 0; },
        async readBytes(length: number) {
          return payload.subarray(currentOffset, currentOffset + length);
        },
        close,
      };
    });
    const uninstall = installMobileAgentNetMedia({
      available: device => device === 'mac-native',
      requiresEncryption: () => true,
      async upload(options) {
        expect(await options.read(0, 4)).toEqual(new Uint8Array([1, 2, 3, 4]));
        expect(await options.read(4, 2)).toEqual(new Uint8Array([5, 6]));
        return { key: 'agent-net-v3/native-binary-read', sha256: 'c'.repeat(64) };
      },
    });
    try {
      const attachment = await uploadMobileAttachmentFromFile(
        { name: 'clip.bin', size: 6, mimeType: 'application/octet-stream' },
        'file:///cache/clip.bin',
        {
          token: 'token-1',
          deviceId: 'mac-native',
          deps: {
            snapshotFile: async uri => ({ uri, size: 6 }),
            openFile,
          },
        },
      );
      expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('agent-net-v3/native-binary-read');
      expect(openFile).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });
});

describe('retryable upload error metadata', () => {
  it('marks transport and 5xx upload errors as retryable without setting a wire .code prefix, while keeping 403 permanent', async () => {
    vi.useFakeTimers();
    try {
      const captureError = async (work: () => Promise<void>) => {
        const pending = work().then(() => null, (err) => err as Error & { retryable?: boolean; code?: string });
        await vi.advanceTimersByTimeAsync(1_000);
        return pending;
      };

      const transportErr = await captureError(() => putMobileAttachmentUploadFromFile(
        'https://oss.example/upload',
        'file:///tmp/x.png',
        'image/png',
        { uploadFile: vi.fn(async () => { throw new Error('The network connection was lost.'); }) },
      ));
      expect(transportErr).not.toBeNull();
      expect(transportErr?.retryable).toBe(true);
      expect(transportErr?.code).toBeUndefined();

      const http503Err = await captureError(() => putMobileAttachmentUploadFromFile(
        'https://oss.example/upload',
        'file:///tmp/x.png',
        'image/png',
        { uploadFile: vi.fn(async () => ({ status: 503 })) },
      ));
      expect(http503Err).not.toBeNull();
      expect(http503Err?.retryable).toBe(true);
      expect(http503Err?.code).toBeUndefined();

      const http403Err = await captureError(() => putMobileAttachmentUploadFromFile(
        'https://oss.example/upload',
        'file:///tmp/x.png',
        'image/png',
        { uploadFile: vi.fn(async () => ({ status: 403 })) },
      ));
      expect(http403Err).not.toBeNull();
      expect(http403Err?.retryable).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('OSS upload parallelization and accelerate route memory', () => {
  it('runs presign and sha256 concurrently when Peer upload is not attempted and settles sha256 before cleanup on presign failure', async () => {
    let releasePresign!: () => void;
    let releaseHash!: () => void;
    let presignStarted = false;
    let hashStarted = false;
    let bothOverlapped = false;

    const apiFetch = vi.fn(async () => {
      presignStarted = true;
      if (hashStarted) bothOverlapped = true;
      await new Promise<void>((resolve) => { releasePresign = resolve; });
      return {
        putUrl: 'https://oss.example/upload',
        key: 'cindy/device-link/u/parallel.bin',
        expiresAt: '2026-12-01T00:00:00Z',
      };
    });
    const readChunk = vi.fn(async () => {
      hashStarted = true;
      if (presignStarted) bothOverlapped = true;
      await new Promise<void>((resolve) => { releaseHash = resolve; });
      return Buffer.from('abcd').toString('base64');
    });
    const uploadFile = vi.fn(async () => ({ status: 200 }));

    const offPeer = installPeerUpload(async () => null, () => false);
    try {
      const pending = uploadMobileAttachmentFromFile(
        { name: 'parallel.bin', size: 4, mimeType: 'application/octet-stream' },
        'file:///parallel.bin',
        {
          token: 'token',
          deviceId: 'mac-in-cooldown',
          deps: {
            apiFetch: apiFetch as unknown as typeof apiFetchRaw,
            readFileChunk: readChunk,
            uploadFile,
          },
        },
      );
      await vi.waitFor(() => expect(presignStarted && hashStarted).toBe(true));
      expect(bothOverlapped).toBe(true);
      releasePresign();
      releaseHash();
      const attachment = await pending;
      expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('cindy/device-link/u/parallel.bin');
    } finally {
      offPeer();
    }

    const events: string[] = [];
    let releaseChunk!: () => void;
    const failApiFetch = vi.fn(async () => {
      throw new Error('PRESIGN_FAILED');
    });
    const slowOpenFile = vi.fn(() => ({
      offset: 0 as number | null,
      async readBytes(length: number) {
        events.push('read-start');
        await new Promise<void>((resolve) => { releaseChunk = resolve; });
        events.push('read-end');
        return new Uint8Array(length);
      },
      close() {
        events.push('handle-close');
      },
    }));
    const cleanup = vi.fn(async () => {
      events.push('snapshot-cleanup');
    });
    const failed = uploadMobileAttachmentFromFile(
      { name: 'abort.bin', size: 2 * 1024 * 1024, mimeType: 'application/octet-stream' },
      'file:///abort.bin',
      {
        token: 'token',
        deps: {
          apiFetch: failApiFetch as unknown as typeof apiFetchRaw,
          snapshotFile: async (uri) => ({ uri, size: 2 * 1024 * 1024, cleanup }),
          openFile: slowOpenFile,
        },
      },
    ).catch((err: Error) => err);
    await vi.waitFor(() => expect(events).toContain('read-start'));
    expect(events).not.toContain('snapshot-cleanup');
    releaseChunk();
    const err = await failed;
    expect(err).toBeInstanceOf(Error);
    expect(events.indexOf('handle-close')).toBeGreaterThan(-1);
    expect(events.indexOf('snapshot-cleanup')).toBeGreaterThan(events.indexOf('handle-close'));
  });

  it('switches a stalled primary PUT to accelerate at primary cutoff, remembers accelerate, falls back on accelerate 403, and resets on account, relay, or network change', async () => {
    vi.useFakeTimers();
    try {
      const putUrl = 'https://oss.example/upload';
      const accelerateUrl = 'https://bucket.oss-accelerate.example/upload';
      const apiFetch = vi.fn(async (endpoint: string) =>
        endpoint === '/api/device-link/media/presign-put'
          ? { putUrl, accelerateUrl, key: 'cindy/device-link/u/route.bin', expiresAt: 'x' }
          : { deleted: true },
      );

      const seen: string[] = [];
      let mode: 'stall-primary' | 'healthy-acc' | 'acc-403' | 'healthy-primary' = 'stall-primary';
      const uploadFile = vi.fn((url: string, _uri: string, _headers: Record<string, string>, opts?: { signal?: AbortSignal }) => {
        const kind = url === accelerateUrl ? 'accelerate' : 'put';
        seen.push(kind);
        if (mode === 'stall-primary' && kind === 'put') {
          return new Promise<{ status: number }>(() => {});
        }
        if (mode === 'acc-403' && kind === 'accelerate') {
          return Promise.resolve({ status: 403 });
        }
        expect(opts?.signal?.aborted).toBe(false);
        return Promise.resolve({ status: 200 });
      });

      const candidate = { name: 'route.bin', size: 512 * 1024, mimeType: 'application/octet-stream' };
      const makeOpts = () => ({
        token: 'token',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          snapshotFile: async (uri: string) => ({ uri, size: candidate.size }),
          readFileChunk: async (_uri: string, _pos: number, len: number) => Buffer.alloc(len, 1).toString('base64'),
        },
      });

      const first = uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      await vi.advanceTimersByTimeAsync(6_000);
      await first;
      expect(seen).toEqual(['put', 'accelerate']);
      expect(vi.getTimerCount()).toBe(0);

      seen.length = 0;
      mode = 'healthy-acc';
      await uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      expect(seen).toEqual(['accelerate']);

      seen.length = 0;
      mode = 'acc-403';
      await uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      expect(seen).toEqual(['accelerate', 'put']);

      seen.length = 0;
      mode = 'stall-primary';
      const warmAgain = uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      await vi.advanceTimersByTimeAsync(6_000);
      await warmAgain;
      expect(seen).toEqual(['put', 'accelerate']);

      seen.length = 0;
      mode = 'healthy-primary';
      resetMobileAgentNetMediaRoutes();
      await uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      expect(seen).toEqual(['put']);

      seen.length = 0;
      mode = 'stall-primary';
      const warmForRelay = uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      await vi.advanceTimersByTimeAsync(6_000);
      await warmForRelay;
      setActiveSelfHostedRelay({
        relayId: '11111111-1111-4111-8111-111111111111',
        name: 'Self Hosted',
        baseUrl: 'https://relay.example.test',
        credential: 'unit-cred',
        signing: null,
      });
      seen.length = 0;
      mode = 'healthy-primary';
      await uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      expect(seen).toEqual(['put']);

      seen.length = 0;
      mode = 'stall-primary';
      const warmForOwner = uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      await vi.advanceTimersByTimeAsync(6_000);
      await warmForOwner;
      setMobileAuthOwner('bob');
      seen.length = 0;
      mode = 'healthy-primary';
      await uploadMobileAttachmentFromFile(candidate, 'file:///route.bin', makeOpts());
      expect(seen).toEqual(['put']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches a crawling primary PUT below 128 KiB/s to accelerate after the 6s slow probe window', async () => {
    vi.useFakeTimers();
    try {
      const putUrl = 'https://oss.example/upload';
      const accelerateUrl = 'https://bucket.oss-accelerate.example/upload';
      const apiFetch = vi.fn(async () => ({
        putUrl,
        accelerateUrl,
        key: 'cindy/device-link/u/slow.bin',
        expiresAt: 'x',
      }));
      const seen: string[] = [];
      let progress!: (bytes: number) => void;
      const uploadFile = vi.fn((url: string, _uri: string, _headers: Record<string, string>, opts?: { onProgress?: (bytes: number) => void }) => {
        const kind = url === accelerateUrl ? 'accelerate' : 'put';
        seen.push(kind);
        if (kind === 'put') {
          progress = opts!.onProgress!;
          return new Promise<{ status: number }>(() => {});
        }
        return Promise.resolve({ status: 200 });
      });
      const candidate = { name: 'slow.bin', size: 2 * 1024 * 1024, mimeType: 'application/octet-stream' };
      const pending = uploadMobileAttachmentFromFile(candidate, 'file:///slow.bin', {
        token: 'token',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          snapshotFile: async (uri: string) => ({ uri, size: candidate.size }),
          readFileChunk: async (_uri: string, _pos: number, len: number) => Buffer.alloc(len, 1).toString('base64'),
        },
      });
      await vi.waitFor(() => expect(typeof progress).toBe('function'));
      progress(64 * 1024);
      await vi.advanceTimersByTimeAsync(3_000);
      progress(128 * 1024);
      await vi.advanceTimersByTimeAsync(3_000);
      await pending;
      expect(seen).toEqual(['put', 'accelerate']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives primary a full normal timeout budget after a short primary probe times out and accelerate returns 403 or fails', async () => {
    vi.useFakeTimers();
    try {
      const putUrl = 'https://oss.example/upload';
      const accelerateUrl = 'https://bucket.oss-accelerate.example/upload';
      const apiFetch = vi.fn(async (endpoint: string) =>
        endpoint === '/api/device-link/media/presign-put'
          ? { putUrl, accelerateUrl, key: 'cindy/device-link/u/probe-fallback.bin', expiresAt: 'x' }
          : { deleted: true },
      );

      const seen: string[] = [];
      let resolveThird!: (value: { status: number }) => void;
      let thirdSignal!: AbortSignal;
      const uploadFile = vi.fn((url: string, _uri: string, _headers: Record<string, string>, opts?: { signal?: AbortSignal }) => {
        const kind = url === accelerateUrl ? 'accelerate' : 'put';
        seen.push(kind);
        if (seen.length === 1) {
          return new Promise<{ status: number }>(() => {});
        }
        if (seen.length === 2) {
          return Promise.resolve({ status: 403 });
        }
        thirdSignal = opts!.signal!;
        return new Promise<{ status: number }>((resolve) => { resolveThird = resolve; });
      });

      const candidate = { name: 'probe-fallback.bin', size: 512 * 1024, mimeType: 'application/octet-stream' };
      const pending = uploadMobileAttachmentFromFile(candidate, 'file:///probe-fallback.bin', {
        token: 'token',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile,
          snapshotFile: async (uri: string) => ({ uri, size: candidate.size }),
          readFileChunk: async (_uri: string, _pos: number, len: number) => Buffer.alloc(len, 1).toString('base64'),
        },
      });

      await vi.advanceTimersByTimeAsync(6_000);
      await vi.waitFor(() => expect(seen).toEqual(['put', 'accelerate', 'put']));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(thirdSignal.aborted).toBe(false);
      resolveThird({ status: 200 });
      const attachment = await pending;
      expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('cindy/device-link/u/probe-fallback.bin');
      expect(vi.getTimerCount()).toBe(0);

      seen.length = 0;
      const nextUpload = vi.fn(async (url: string) => {
        seen.push(url === accelerateUrl ? 'accelerate' : 'put');
        return { status: 200 };
      });
      await uploadMobileAttachmentFromFile(candidate, 'file:///probe-fallback.bin', {
        token: 'token',
        deps: {
          apiFetch: apiFetch as unknown as typeof apiFetchRaw,
          uploadFile: nextUpload,
          snapshotFile: async (uri: string) => ({ uri, size: candidate.size }),
          readFileChunk: async (_uri: string, _pos: number, len: number) => Buffer.alloc(len, 1).toString('base64'),
        },
      });
      expect(seen).toEqual(['put']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes successful presigns when parallel hashing fails or cancels before or after presign settles, unless owner or relay changed', async () => {
    const deletedKeys: string[] = [];
    const makeApiFetch = (key: string, gate?: Promise<void>) => vi.fn(async (endpoint: string, init?: { method?: string; body?: { key?: string } }) => {
      if (endpoint === '/api/device-link/media/presign-put') {
        if (gate) await gate;
        return { putUrl: 'https://oss.example/upload', key, expiresAt: '2026-12-01T00:00:00Z' };
      }
      if (endpoint === '/api/device-link/media' && init?.method === 'DELETE' && init.body?.key) {
        deletedKeys.push(init.body.key);
      }
      return { deleted: true };
    });

    const earlyKey = 'cindy/device-link/u/early-presign.bin';
    let releaseEarlyHash!: () => void;
    const earlyApiFetch = makeApiFetch(earlyKey);
    const earlyAbort = new AbortController();
    const earlyPending = uploadMobileAttachmentFromFile(
      { name: 'early.bin', size: 4, mimeType: 'application/octet-stream' },
      'file:///early.bin',
      {
        token: 'token',
        signal: earlyAbort.signal,
        deps: {
          apiFetch: earlyApiFetch as unknown as typeof apiFetchRaw,
          snapshotFile: async (uri) => ({ uri, size: 4 }),
          readFileChunk: async () => {
            await new Promise<void>((resolve) => { releaseEarlyHash = resolve; });
            return Buffer.from('abcd').toString('base64');
          },
        },
      },
    );
    await vi.waitFor(() => expect(earlyApiFetch).toHaveBeenCalledWith('/api/device-link/media/presign-put', expect.anything()));
    await vi.waitFor(() => expect(typeof releaseEarlyHash).toBe('function'));
    earlyAbort.abort();
    releaseEarlyHash();
    await expect(earlyPending).rejects.toThrow();
    expect(deletedKeys).toEqual([earlyKey]);

    deletedKeys.length = 0;
    const lateKey = 'cindy/device-link/u/late-presign.bin';
    let releaseLatePresign!: () => void;
    const lateApiFetch = makeApiFetch(lateKey, new Promise<void>((resolve) => { releaseLatePresign = resolve; }));
    await expect(uploadMobileAttachmentFromFile(
      { name: 'late.bin', size: 4, mimeType: 'application/octet-stream' },
      'file:///late.bin',
      {
        token: 'token',
        deps: {
          apiFetch: lateApiFetch as unknown as typeof apiFetchRaw,
          snapshotFile: async (uri) => ({ uri, size: 4 }),
          readFileChunk: async () => { throw new Error('READ_IO_FAILED'); },
        },
      },
    )).rejects.toThrow('READ_IO_FAILED');
    expect(deletedKeys).toEqual([]);
    releaseLatePresign();
    await vi.waitFor(() => expect(deletedKeys).toEqual([lateKey]));

    deletedKeys.length = 0;
    const cancelInFlightKey = 'cindy/device-link/u/cancel-inflight.bin';
    let releaseCancelPresign!: () => void;
    let releaseCancelHash!: () => void;
    let cancelPresignStarted = false;
    const cancelApiFetch = vi.fn(async (endpoint: string, init?: { method?: string; body?: { key?: string } }) => {
      if (endpoint === '/api/device-link/media/presign-put') {
        cancelPresignStarted = true;
        await new Promise<void>((resolve) => { releaseCancelPresign = resolve; });
        return { putUrl: 'https://oss.example/upload', key: cancelInFlightKey, expiresAt: '2026-12-01T00:00:00Z' };
      }
      if (endpoint === '/api/device-link/media' && init?.method === 'DELETE' && init.body?.key) {
        deletedKeys.push(init.body.key);
      }
      return { deleted: true };
    });
    const cancelAbort = new AbortController();
    const cancelPending = uploadMobileAttachmentFromFile(
      { name: 'cancel.bin', size: 4, mimeType: 'application/octet-stream' },
      'file:///cancel.bin',
      {
        token: 'token',
        signal: cancelAbort.signal,
        deps: {
          apiFetch: cancelApiFetch as unknown as typeof apiFetchRaw,
          snapshotFile: async (uri) => ({ uri, size: 4 }),
          readFileChunk: async () => {
            await new Promise<void>((resolve) => { releaseCancelHash = resolve; });
            return Buffer.from('abcd').toString('base64');
          },
        },
      },
    );
    await vi.waitFor(() => expect(cancelPresignStarted && typeof releaseCancelHash === 'function').toBe(true));
    cancelAbort.abort();
    releaseCancelHash();
    await expect(cancelPending).rejects.toThrow();
    expect(deletedKeys).toEqual([]);
    releaseCancelPresign();
    await vi.waitFor(() => expect(deletedKeys).toEqual([cancelInFlightKey]));

    deletedKeys.length = 0;
    const switchedKey = 'cindy/device-link/u/owner-switched.bin';
    let releaseSwitchedPresign!: () => void;
    const switchedApiFetch = makeApiFetch(switchedKey, new Promise<void>((resolve) => { releaseSwitchedPresign = resolve; }));
    await expect(uploadMobileAttachmentFromFile(
      { name: 'switched.bin', size: 4, mimeType: 'application/octet-stream' },
      'file:///switched.bin',
      {
        token: 'token',
        deps: {
          apiFetch: switchedApiFetch as unknown as typeof apiFetchRaw,
          snapshotFile: async (uri) => ({ uri, size: 4 }),
          readFileChunk: async () => { throw new Error('READ_IO_FAILED'); },
        },
      },
    )).rejects.toThrow('READ_IO_FAILED');
    setMobileAuthOwner('bob');
    releaseSwitchedPresign();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deletedKeys).toEqual([]);

    setMobileAuthOwner('alice');
    deletedKeys.length = 0;
    const bodyKey = 'cindy/device-link/u/body-hash-fail.bin';
    const bodyApiFetch = makeApiFetch(bodyKey);
    const brokenBlob = new Blob(['abcd']);
    vi.spyOn(brokenBlob, 'slice').mockReturnValueOnce({
      arrayBuffer: () => Promise.reject(new Error('BLOB_READ_FAILED')),
    } as unknown as Blob);
    const bodyFetch = vi.fn();
    await expect(uploadMobileAttachment(
      { name: 'body.bin', size: 4, mimeType: 'application/octet-stream' },
      brokenBlob,
      {
        token: 'token',
        deps: { apiFetch: bodyApiFetch as unknown as typeof apiFetchRaw, fetch: bodyFetch as unknown as typeof fetch },
      },
    )).rejects.toThrow('BLOB_READ_FAILED');
    expect(bodyFetch).not.toHaveBeenCalled();
    expect(deletedKeys).toEqual([bodyKey]);
  });
});

describe('Agent-Net LAN direct encrypted upload', () => {
  it('prefers encrypted LAN direct peer upload over cloud OSS when Agent-Net direct stream is active', async () => {
    const legacy = vi.fn();
    const cloudUpload = vi.fn(async () => ({ key: 'agent-net-v3/should-not-use', sha256: 'b'.repeat(64) }));
    const onProgress = vi.fn();
    const peer = vi.fn(async (_device, _uri, metadata, _signal, progress) => {
      progress?.(metadata.size, metadata.size);
      return buildPeerAttachmentRef({ ...metadata, ticket: '11111111-1111-4111-8111-111111111111' });
    });
    const offMedia = installMobileAgentNetMedia({
      available: device => device === 'host-lan',
      requiresEncryption: () => true,
      upload: cloudUpload,
    });
    const offStream = installPeerStreamTransport(
      device => device === 'host-lan',
      device => device === 'host-lan' ? 'direct' : null,
    );
    const offPeer = installPeerUpload(peer);
    try {
      const attachment = await uploadMobileAttachmentFromFile(
        { name: 'lan-photo.png', size: 4, mimeType: 'image/png' },
        'file:///lan-photo.png',
        {
          deviceId: 'host-lan',
          token: 'unit-unused-token',
          onProgress,
          deps: { apiFetch: legacy as unknown as typeof apiFetchRaw, readFileChunk },
        },
      );
      expect(peer).toHaveBeenCalledOnce();
      expect(peer).toHaveBeenCalledWith(
        'host-lan',
        'file:///lan-photo.png',
        expect.objectContaining({ size: 4, mimeType: 'image/png', originalName: 'lan-photo.png' }),
        undefined,
        onProgress,
        { requireDirectStream: true, assertCurrent: expect.any(Function) },
      );
      expect(parsePeerAttachmentRef(attachment.path)?.ticket).toBe('11111111-1111-4111-8111-111111111111');
      expect(onProgress).toHaveBeenCalledWith(4, 4);
      expect(cloudUpload).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      offPeer();
      offStream();
      offMedia();
    }
  });

  it.each([
    ['relay', 0, 'AGENT_NET_REQUEST_TIMEOUT', 4, true],
    ['relay', 0, 'AGENT_NET_NETWORK_ERROR', 4, true],
    ['relay', 403, 'AGENT_NET_REQUEST_TIMEOUT', 4, false],
    ['relay', 0, 'AGENT_NET_OWNER_CHANGED', 4, false],
    ['relay', 0, 'AGENT_NET_REQUEST_TIMEOUT', 256 * 1024 + 1, false],
    ['offline', 0, 'AGENT_NET_REQUEST_TIMEOUT', 4, false],
    ['shared', 0, 'AGENT_NET_REQUEST_TIMEOUT', 4, false],
  ] as const)('limits encrypted session fallback after a cloud failure (%s, %i, %s, %i)', async (mode, status, code, size, fallback) => {
    const deviceId = mode === 'shared' ? sharedTaskHostPeer('unit-shared-task', 'host') : 'host-remote';
    const legacy = vi.fn();
    const failure = Object.assign(new Error(code), { status, code });
    const peer = vi.fn(async (_device, _uri, metadata) =>
      buildPeerAttachmentRef({ ...metadata, ticket: '22222222-2222-4222-8222-222222222222' }));
    const offMedia = installMobileAgentNetMedia({
      available: () => true, requiresEncryption: () => true,
      upload: async () => { throw failure; },
    });
    const offStream = installPeerStreamTransport(() => true, () => mode === 'offline' ? null : 'relay');
    const offPeer = installPeerUpload(peer);
    try {
      const pending = uploadMobileAttachmentFromFile(
        { name: 'doc.txt', size, mimeType: 'text/plain' }, 'file:///doc.txt',
        { deviceId, token: null, deps: { apiFetch: legacy as unknown as typeof apiFetchRaw, readFileChunk } },
      );
      if (fallback) {
        expect(parsePeerAttachmentRef((await pending).path)?.ticket).toBe('22222222-2222-4222-8222-222222222222');
        expect(peer).toHaveBeenCalledWith(deviceId, expect.any(String), expect.anything(), undefined, undefined,
          { requireAgentNetStream: true, assertCurrent: expect.any(Function) });
      } else {
        await expect(pending).rejects.toBe(failure);
        expect(peer).not.toHaveBeenCalled();
      }
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      offPeer();
      offStream();
      offMedia();
    }
  });

  it.each(['direct', 'relay'] as const)('does not retry the same failed direct path and releases the file before changing to %s', async path => {
    let route: 'direct' | 'relay' = 'direct';
    let handles = 0;
    const openFile = vi.fn(() => {
      handles++;
      return { offset: 0, readBytes: async () => new Uint8Array(4), close: () => { handles--; } };
    });
    const failure = Object.assign(new Error('offline'), { status: 0, code: 'AGENT_NET_NETWORK_ERROR' });
    const peer = vi.fn(async (_device, _uri, metadata) => {
      expect(handles).toBe(0);
      if (route === 'direct') return null;
      return buildPeerAttachmentRef({ ...metadata, ticket: '22222222-2222-4222-8222-222222222222' });
    });
    const offMedia = installMobileAgentNetMedia({
      available: () => true, requiresEncryption: () => true,
      upload: async options => { await options.read(0, 4); route = path; throw failure; },
    });
    const offStream = installPeerStreamTransport(() => true, () => route);
    const offPeer = installPeerUpload(peer);
    try {
      const pending = uploadMobileAttachmentFromFile(
        { name: 'doc.txt', size: 4, mimeType: 'text/plain' }, 'file:///doc.txt',
        { deviceId: 'host', token: null, deps: { snapshotFile: async uri => ({ uri, size: 4 }), openFile } },
      );
      if (path === 'relay') expect(parsePeerAttachmentRef((await pending).path)?.ticket).toBe('22222222-2222-4222-8222-222222222222');
      else await expect(pending).rejects.toBe(failure);
      expect(peer).toHaveBeenCalledTimes(path === 'relay' ? 2 : 1);
      expect(openFile).toHaveBeenCalledTimes(2);
      expect(handles).toBe(0);
    } finally {
      offPeer();
      offStream();
      offMedia();
    }
  });

  it.each(['relay', 'null', 'shared-task'] as const)(
    'skips peer upload and uses encrypted cloud OSS when mode is %s',
    async (mode) => {
      const deviceId = mode === 'shared-task' ? sharedTaskHostPeer('unit-shared-task', 'host') : 'host-remote';
      const legacy = vi.fn();
      const peer = vi.fn(async (_device, _uri, metadata) =>
        buildPeerAttachmentRef({ ...metadata, ticket: '22222222-2222-4222-8222-222222222222' }));
      const cloudUpload = vi.fn(async () => ({ key: 'agent-net-v3/cloud-path', sha256: 'c'.repeat(64) }));
      const offMedia = installMobileAgentNetMedia({
        available: device => device === deviceId,
        requiresEncryption: () => true,
        upload: cloudUpload,
      });
      const offStream = installPeerStreamTransport(
        device => device === deviceId,
        () => (mode === 'relay' ? 'relay' : mode === 'null' ? null : 'direct'),
      );
      const offPeer = installPeerUpload(peer);
      try {
        const attachment = await uploadMobileAttachmentFromFile(
          { name: 'doc.txt', size: 4, mimeType: 'text/plain' },
          'file:///doc.txt',
          {
            deviceId,
            ...(mode === 'shared-task' ? { sharedTaskId: 'unit-shared-task' } : {}),
            token: 'unit-unused-token',
            deps: { apiFetch: legacy as unknown as typeof apiFetchRaw, readFileChunk },
          },
        );
        expect(peer).not.toHaveBeenCalled();
        expect(cloudUpload).toHaveBeenCalledOnce();
        expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('agent-net-v3/cloud-path');
        expect(legacy).not.toHaveBeenCalled();
      } finally {
        offPeer();
        offStream();
        offMedia();
      }
    },
  );

  it('falls back to encrypted cloud OSS without touching legacy OSS when direct encrypted peer returns null', async () => {
    const legacy = vi.fn();
    const peer = vi.fn(async () => null);
    const cloudUpload = vi.fn(async () => ({ key: 'agent-net-v3/fallback-cloud', sha256: 'd'.repeat(64) }));
    const offMedia = installMobileAgentNetMedia({
      available: device => device === 'host-lan',
      requiresEncryption: () => true,
      upload: cloudUpload,
    });
    const offStream = installPeerStreamTransport(
      device => device === 'host-lan',
      () => 'direct',
    );
    const offPeer = installPeerUpload(peer);
    try {
      const attachment = await uploadMobileAttachmentFromFile(
        { name: 'note.txt', size: 4, mimeType: 'text/plain' },
        'file:///note.txt',
        {
          deviceId: 'host-lan',
          token: 'unit-unused-token',
          deps: { apiFetch: legacy as unknown as typeof apiFetchRaw, readFileChunk },
        },
      );
      expect(peer).toHaveBeenCalledOnce();
      expect(peer).toHaveBeenCalledWith(
        'host-lan',
        'file:///note.txt',
        expect.objectContaining({ size: 4, mimeType: 'text/plain', originalName: 'note.txt' }),
        undefined,
        undefined,
        { requireDirectStream: true, assertCurrent: expect.any(Function) },
      );
      expect(cloudUpload).toHaveBeenCalledOnce();
      expect(parseAttachmentOssRef(attachment.path)?.ossKey).toBe('agent-net-v3/fallback-cloud');
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      offPeer();
      offStream();
      offMedia();
    }
  });

  it('rejects rather than falling back to legacy OSS if encrypted backend disappears after direct peer declines', async () => {
    let available = true;
    const legacy = vi.fn();
    const cloudUpload = vi.fn();
    const peer = vi.fn(async () => {
      available = false;
      return null;
    });
    const offMedia = installMobileAgentNetMedia({
      available: device => device === 'host-lan' && available,
      requiresEncryption: () => true,
      upload: cloudUpload,
    });
    const offStream = installPeerStreamTransport(
      device => device === 'host-lan',
      () => 'direct',
    );
    const offPeer = installPeerUpload(peer);
    try {
      await expect(uploadMobileAttachmentFromFile(
        { name: 'secret.txt', size: 4, mimeType: 'text/plain' },
        'file:///secret.txt',
        {
          deviceId: 'host-lan',
          token: 'unit-unused-token',
          deps: { apiFetch: legacy as unknown as typeof apiFetchRaw, readFileChunk },
        },
      )).rejects.toThrow('AGENT_NET_ENCRYPTED_MEDIA_REQUIRED');
      expect(peer).toHaveBeenCalledOnce();
      expect(cloudUpload).not.toHaveBeenCalled();
      expect(legacy).not.toHaveBeenCalled();
    } finally {
      offPeer();
      offStream();
      offMedia();
    }
  });

  it.each(['cancelled', 'signal-aborted', 'owner-changed', 'relay-changed'] as const)(
    'aborts immediately without cloud fallback when direct encrypted peer stops due to %s',
    async (cause) => {
      const legacy = vi.fn();
      const cloudUpload = vi.fn(async () => ({ key: 'agent-net-v3/unexpected', sha256: 'e'.repeat(64) }));
      const abort = new AbortController();
      const peer = vi.fn(async () => {
        if (cause === 'cancelled') throw new Error('FILE_PEER_CANCELLED');
        if (cause === 'signal-aborted') {
          abort.abort();
          return null;
        }
        if (cause === 'owner-changed') {
          setMobileAuthOwner('bob');
          return null;
        }
        setActiveSelfHostedRelay({
          relayId: 'relay-next',
          name: 'Relay Next',
          baseUrl: 'https://relay.example',
          credential: null,
          signing: null,
        });
        return null;
      });
      const offMedia = installMobileAgentNetMedia({
        available: device => device === 'host-lan',
        requiresEncryption: () => true,
        upload: cloudUpload,
      });
      const offStream = installPeerStreamTransport(
        device => device === 'host-lan',
        () => 'direct',
      );
      const offPeer = installPeerUpload(peer);
      try {
        await expect(uploadMobileAttachmentFromFile(
          { name: 'abort.txt', size: 4, mimeType: 'text/plain' },
          'file:///abort.txt',
          {
            deviceId: 'host-lan',
            token: 'unit-unused-token',
            signal: abort.signal,
            deps: { apiFetch: legacy as unknown as typeof apiFetchRaw, readFileChunk },
          },
        )).rejects.toThrow(cause === 'cancelled' ? 'FILE_PEER_CANCELLED' : 'AGENT_NET_OWNER_CHANGED');
        expect(peer).toHaveBeenCalledOnce();
        expect(cloudUpload).not.toHaveBeenCalled();
        expect(legacy).not.toHaveBeenCalled();
      } finally {
        offPeer();
        offStream();
        offMedia();
      }
    },
  );
});
