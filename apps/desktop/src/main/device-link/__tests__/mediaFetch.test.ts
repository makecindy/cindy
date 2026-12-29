import os from 'node:os';
import { generateIdentity, uploadEncryptedMedia, type AgentNetClient } from '@cindy/agent-net-relay/client';
import { sharedTaskHostPeer } from '@cindy/device-link';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const previewEncoder = vi.hoisted(() => vi.fn());
vi.mock('../mobileVideoPreview.js', () => ({ mobileVideoPreview: previewEncoder }));
const videoCover = vi.hoisted(() => vi.fn());
vi.mock('../../cindy-media/videoCover.desktop.js', () => ({ loadVideoCover: videoCover }));
const imageResolve = vi.hoisted(() => vi.fn());
const ownerScope = vi.hoisted(() => ({ value: 'owner-a' }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => ownerScope.value }));
const videoResolve = vi.hoisted(() => vi.fn());
const blobResolve = vi.hoisted(() => vi.fn());
vi.mock('../../imageCacheStore.desktop.js', () => ({ resolveSafe: imageResolve }));
vi.mock('../../videoCacheStore.js', () => ({ resolveSafe: videoResolve }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({ resolveSafe: blobResolve, parseBlobUrl: vi.fn() }));

const removeRemote = vi.hoisted(() => vi.fn());
const access = vi.hoisted(() => ({ revoked: false, revoke: (_scope: 'all' | { deviceId: string }) => {} }));
vi.mock('../remoteControlAccess.js', () => ({
  deviceAccessGeneration: () => 0,
  remoteControlAccessGeneration: () => 0,
  isControllerAccessAllowed: () => !access.revoked,
  onRemoteControlAccessChanged: (listener: typeof access.revoke) => {
    access.revoke = listener;
    return () => { access.revoke = () => {}; };
  },
}));
import { agentNetMediaDestination, installAgentNetMediaBackend, withAgentNetMediaTarget } from '../agentNetMediaRouting.js';
const uploadLocalFile = vi.hoisted(() => vi.fn());
vi.mock('../mediaTransfer.desktop.js', async () => ({
  uploadLocalFile, removeRemote,
  mimeOf: (await import('../mediaMime.js')).mimeOf,
}));

const materializeSshRemoteMedia = vi.hoisted(() => vi.fn());
vi.mock('../../file-browser/ssh-media.js', () => ({ materializeSshRemoteMedia }));

const getSessionFsSnapshot = vi.hoisted(() => vi.fn());
vi.mock('../../localDb/sessionFsSnapshot.js', () => ({ getSessionFsSnapshot }));

const logDebug = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: logDebug, warn: vi.fn(), error: vi.fn() }),
}));

const statMock = vi.hoisted(() => vi.fn());
const realpathMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ stat: statMock, realpath: realpathMock, open: openMock }));

const assertSharedTaskMedia = vi.hoisted(() => vi.fn());
vi.mock('../sharedTaskMediaAccess.js', () => ({ assertSharedTaskMedia }));

import { createMediaTransfer } from '../mediaTransfer.js';
import { fetchLocalMediaToOss, resolveAuthorizedMedia, __testing } from '../mediaFetch.desktop.js';
import { runDeviceLinkInvokeContext } from '../invoke-context.js';
import { sharedTaskMediaId } from '../sharedTaskMediaContext.js';
import type { SharedTaskPeerCapture } from '../sharedTaskDispatch.js';

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_THROW';
  } catch (e) {
    return (e as Error).message;
  }
}

beforeEach(() => {
  ownerScope.value = 'owner-a';
  access.revoked = false;
  previewEncoder.mockReset();
  vi.clearAllMocks();
  assertSharedTaskMedia.mockReset();
  __testing.uploadCache.clear();
  statMock.mockResolvedValue({ isFile: () => true, size: 42, mtimeMs: 1000 });
  openMock.mockReset().mockImplementation(async () => ({
    stat: () => statMock(),
    read: async (bytes: Buffer, offset: number, length: number) => {
      bytes.fill(7, offset, offset + length);
      return { bytesRead: length };
    },
    close: vi.fn(),
  }));
  realpathMock.mockImplementation(async (p: string) => p);
  uploadLocalFile.mockImplementation(async (_p: string, opts?: { contentType?: string }) => ({
    key: 'cindy/device-link/u/uuid.ext',
    size: 42,
    contentType: opts?.contentType ?? 'application/octet-stream',
  }));
  materializeSshRemoteMedia.mockResolvedValue({
    ok: true,
    cachePath: '/cache/ssh/plot.png',
    sourceVersion: 'ssh-source-a',
    size: 42,
    mime: 'image/png',
    relPath: 'artifacts/plot.png',
  });
  getSessionFsSnapshot.mockResolvedValue({
    workingDir: '/home/u/proj',
    permissionMode: 'default',
    planModeEnabled: false,
    remoteHostId: 'host-1',
  });
});

describe('same-account absolute file export', () => {
  const url = 'xdt-file://open?path=' + encodeURIComponent(path.resolve('work/video.mp4'));
  const size = Math.round(162.92 * 1024 * 1024);
  const file = { size, key: 'video', contentType: 'video/mp4' };
  const invoke = (arg: unknown, peer = 'phone') => withAgentNetMediaTarget(peer, () => fetchLocalMediaToOss(arg));
  const control = (transferId: string, action = 'status', peer?: string) => invoke({ fileExport: { action, transferId } }, peer);
  const start = async () => {
    const metadata = await invoke({ url, prepareOnly: true, metadataOnly: true });
    expect(metadata.supportsFileExport).toBe(true);
    const job = await invoke({ url, fileExport: { action: 'start', version: metadata.version } });
    expect(job.transferId).toBeTruthy();
    return { id: job.transferId!, metadata };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    access.revoked = false;
    statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 1000 });
    uploadLocalFile.mockResolvedValue(file);
  });
  it.each([
    { mib: 7, readMs: 10_000, receiptMs: 30_000 },
    { mib: 20, readMs: 10_000, receiptMs: 30_000 },
    { mib: 14, readMs: 0, receiptMs: 50_000 },
  ])('keeps a polled encrypted export alive across slow reads and receipts ($mib MiB)', async ({ mib, readMs, receiptMs }) => {
    const mb = 1024 * 1024;
    const total = mib * mb;
    const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    statMock.mockResolvedValue({ isFile: () => true, size: total, mtimeMs: 1000 });
    openMock.mockImplementation(async () => ({
      stat: () => statMock(), close: vi.fn(),
      read: async (_bytes: Buffer, _offset: number, length: number) => {
        await delay(readMs);
        return { bytesRead: length };
      },
    }));
    uploadLocalFile.mockImplementationOnce(createMediaTransfer({
      fetch: vi.fn(), uploadFetch: vi.fn(), deviceLinkApiFetch: vi.fn(), officialDeviceLinkApiFetch: vi.fn(),
      requireAppCapability: vi.fn(), mediaRouteForUpload: vi.fn(),
    }).uploadLocalFile);
    const api = {
      identity: generateIdentity(),
      createMedia: async () => ({ id: 'video', chunkBytes: 8 * mb }),
      putMediaChunk: async (_id: string, offset: number, body: Uint8Array) => {
        await delay(receiptMs);
        return { received: offset + body.length };
      },
      request: vi.fn(async () => {}),
    };
    installAgentNetMediaBackend({
      guard: () => () => {}, available: () => true, cacheScope: () => 'test',
      async upload(size, contentType, read, options) {
        const result = await uploadEncryptedMedia(api as unknown as AgentNetClient,
          'phone', generateIdentity().transportKey, size, read, options);
        return { size, contentType, key: result.id, sha256: result.sha256 };
      },
      open: vi.fn(), remove: vi.fn(),
    });
    try {
      const { id } = await start();
      let uploaded = 0;
      let lastProgress = Date.now();
      for (;;) {
        const pending = control(id).catch(error => error as Error);
        await vi.advanceTimersByTimeAsync(5000);
        const result = await pending;
        if (result instanceof Error) throw result;
        if (!result.transferId) {
          expect(result).toMatchObject({ size: total, ossKey: 'video' });
          await control(id, 'accept');
          break;
        }
        expect(result.uploaded).toBeGreaterThanOrEqual(uploaded);
        expect(result.uploaded).toBeLessThan(total);
        if (result.uploaded! > uploaded) lastProgress = Date.now();
        uploaded = result.uploaded!;
        expect(Date.now() - lastProgress).toBeLessThan(90_000);
      }
    } finally {
      installAgentNetMediaBackend(null);
    }
  });
  it('holds each poll briefly and transfers ownership once, only to the initiating device', async () => {
    uploadLocalFile.mockImplementationOnce(async (_, options) => {
      for (let i = 1; i <= 7; i++) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        options.onProgress(Math.floor(size * i / 7));
      }
      return file;
    });
    const { id, metadata } = await start();
    await expect(control(id, 'status', 'other')).rejects.toThrow('FILE_EXPORT_UNAVAILABLE');
    for (let i = 1; i <= 6; i++) {
      const pending = control(id);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await pending).toMatchObject({ transferId: id, uploaded: Math.floor(size * i / 7), ossKey: '' });
    }
    const pending = control(id);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toMatchObject({ size, version: metadata.version, ossKey: file.key, mimeType: 'video/mp4' });
    await control(id, 'accept');
    await expect(control(id)).rejects.toThrow('FILE_EXPORT_UNAVAILABLE');
    expect(uploadLocalFile).toHaveBeenCalledOnce();
    expect(removeRemote).not.toHaveBeenCalled();
  });
  it.each(['cancel', 'expire', 'revoke', 'switch', 'stall'])('aborts outstanding work on %s', async reason => {
    uploadLocalFile.mockImplementationOnce(async (_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }));
    const { id } = await start();
    const { signal } = uploadLocalFile.mock.calls[0][1];
    if (reason === 'cancel') await control(id, 'cancel');
    if (reason === 'expire') await vi.advanceTimersByTimeAsync(60_000);
    if (reason === 'revoke') {
      access.revoke({ deviceId: 'unrelated' });
      expect(signal.aborted).toBe(false);
      access.revoke({ deviceId: 'phone' });
    }
    if (reason === 'switch') {
      ownerScope.value = 'other';
      await expect(control(id)).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
    }
    if (reason === 'stall') {
      for (let i = 0; i < 17; i++) {
        const pending = control(id);
        await vi.advanceTimersByTimeAsync(5000);
        await pending;
      }
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(signal.aborted).toBe(true);
    await expect(control(id)).rejects.toThrow('FILE_EXPORT_UNAVAILABLE');
  });
  it('revalidates the authorized version at acceptance even after a successful poll', async () => {
    const { id } = await start();
    expect((await control(id)).ossKey).toBe(file.key);
    statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 2000 });
    await expect(control(id, 'accept')).rejects.toThrow('FILE_PEER_CHANGED');
    expect(removeRemote).toHaveBeenCalledOnce();
  });
  it.each(['changed', 'redirected', 'truncated', 'unclaimed', 'revoked'])('discards %s objects before handoff', async reason => {
    if (reason === 'truncated') uploadLocalFile.mockResolvedValueOnce({ ...file, size: size - 1 });
    const { id } = await start();
    if (reason === 'changed') statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 2000 });
    if (reason === 'redirected') realpathMock.mockResolvedValue(path.resolve('work/other.mp4'));
    if (reason === 'revoked') access.revoked = true;
    if (reason === 'unclaimed') {
      expect((await control(id)).ossKey).toBe(file.key);
      await vi.advanceTimersByTimeAsync(60_000);
    } else await expect(control(id)).rejects.toThrow(/FILE_PEER_CHANGED|ACCESS_REVOKED/);
    expect(removeRemote).toHaveBeenCalledExactlyOnceWith(file.key, expect.any(Function));
  });
  it('does not start for SSH, shared guests, videoCompat, changed versions or undersized files', async () => {
    const fileExport = { action: 'start', version: '0'.repeat(64) };
    await expect(invoke({ url: url + '&sessionId=s&remoteHostId=h&workdir=w', fileExport })).rejects.toThrow('FILE_EXPORT_UNAVAILABLE');
    await expect(invoke({ url, fileExport }, sharedTaskHostPeer('shared', 'phone'))).rejects.toThrow('FILE_EXPORT_UNAVAILABLE');
    await expect(invoke({ url, videoCompat: 'mp4', fileExport })).rejects.toThrow('FILE_EXPORT_UNAVAILABLE');
    expect(await invoke({ url, prepareOnly: true, metadataOnly: true, videoCompat: 'mp4' })).not.toHaveProperty('supportsFileExport');
    await expect(invoke({ url, fileExport })).rejects.toThrow('FILE_PEER_CHANGED');
    statMock.mockResolvedValue({ isFile: () => true, size: 42, mtimeMs: 1000 });
    expect(await invoke({ url, prepareOnly: true })).not.toHaveProperty('supportsFileExport');
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
});

it('rejects an account switch before uploading or returning private media', async () => {
  realpathMock.mockImplementationOnce(async (p: string) => { ownerScope.value = 'owner-b'; return p; });
  await expect(fetchLocalMediaToOss({ url: 'xdt-file://local/?path=%2Ftmp%2Fprivate.pdf' })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
  expect(uploadLocalFile).not.toHaveBeenCalled();
  ownerScope.value = 'owner-a';
  imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
  uploadLocalFile.mockImplementationOnce(async () => { ownerScope.value = 'owner-b'; return { key: 'old-key', size: 42, contentType: 'image/png' }; });
  await expect(fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png' })).rejects.toThrow('DEVICE_LINK_SCOPE_CHANGED');
});

it('reports a missing Host source without uploading or exposing its filesystem path', async () => {
  imageResolve.mockReturnValue({ absPath: '/private/missing.png', mimeType: 'image/png' });
  statMock.mockRejectedValueOnce(Object.assign(new Error('ENOENT /private/missing.png'), { code: 'ENOENT' }));
  await expect(fetchLocalMediaToOss({ url: 'xdt-image://s/missing.png' })).rejects.toThrow('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
  expect(uploadLocalFile).not.toHaveBeenCalled();
});

it.each([
  ['xdt-video://s/missing.mp4', () => videoResolve.mockReturnValue({ absPath: '/private/missing.mp4', mimeType: 'video/mp4' })],
  [`cindy-media://blobs/${'a'.repeat(64)}.mp4`, () => blobResolve.mockReturnValue({ absPath: '/private/missing-blob.mp4', mimeType: 'video/mp4' })],
  [`cindy-media://blobs/${'b'.repeat(64)}.mp3`, () => blobResolve.mockReturnValue({ absPath: '/private/missing-blob.mp3', mimeType: 'audio/mpeg' })],
  [`cindy-media://blobs/${'c'.repeat(64)}.glb`, () => blobResolve.mockReturnValue({ absPath: '/private/missing-blob.glb', mimeType: 'model/gltf-binary' })],
])('reports missing managed non-image media %s as [MEDIA_SOURCE_MISSING] without uploading or leaking path', async (url, setup) => {
  setup();
  const enoent = Object.assign(new Error('ENOENT /private/missing'), { code: 'ENOENT' });
  statMock.mockRejectedValueOnce(enoent);
  await expect(fetchLocalMediaToOss({ url, prepareOnly: false })).rejects.toThrow('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
  expect(uploadLocalFile).not.toHaveBeenCalled();

  statMock.mockRejectedValueOnce(enoent);
  const prepareError = await codeOf(() => fetchLocalMediaToOss({ url, prepareOnly: true, metadataOnly: true }));
  expect(prepareError).toBe('[MEDIA_SOURCE_MISSING] Media source is missing on this Host');
  expect(prepareError).not.toContain('/private/missing');
  expect(openMock).not.toHaveBeenCalled();

  statMock.mockResolvedValueOnce({ isFile: () => false, size: 0, mtimeMs: 1000 });
  await expect(fetchLocalMediaToOss({ url, prepareOnly: false })).rejects.toThrow('[MEDIA_SOURCE_MISSING] Media source is not a file');

  statMock.mockRejectedValueOnce(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
  await expect(fetchLocalMediaToOss({ url, prepareOnly: false })).rejects.toThrow('EACCES');
});

it.each(['EACCES', 'EPERM'])('redacts the managed video path when stat fails with %s', async (code) => {
  const absPath = '/private/blocked.mp4';
  videoResolve.mockReturnValue({ absPath, mimeType: 'video/mp4' });
  statMock.mockRejectedValueOnce(Object.assign(new Error(`${code}: stat '${absPath}'`), {
    code, syscall: 'stat', path: absPath,
  }));
  await expect(fetchLocalMediaToOss({ url: 'xdt-video://s/blocked.mp4', prepareOnly: false }))
    .rejects.toMatchObject({
      code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED',
      message: expect.not.stringContaining(absPath),
    });
  expect(uploadLocalFile).not.toHaveBeenCalled();
});

afterEach(() => {
  __testing.setThumbnailRenderer(null);
  vi.useRealTimers();
});

it.each(['metadata', 'content'])('does not cache an OSS upload when source %s changed during upload', async (change) => {
  const url = 'xdt-file://local?path=' + encodeURIComponent(path.resolve('work/report.pdf'));
  let content = 7;
  openMock.mockImplementation(async () => ({
    stat: () => statMock(),
    read: async (bytes: Buffer) => { bytes.fill(content); return { bytesRead: bytes.length }; },
    close: vi.fn(),
  }));
  uploadLocalFile.mockImplementation(async () => {
    if (change === 'metadata') statMock.mockResolvedValue({ isFile: () => true, size: 42, mtimeMs: 2000 });
    else content = 9;
    return { key: 'changed-source', size: 42, contentType: 'application/pdf' };
  });
  const result = await fetchLocalMediaToOss({ url });
  expect(result.ossKey).toBe('changed-source');
  expect(result.version).toBeUndefined();
});

describe('fetchLocalMediaToOss — scheme 路由', () => {
  it.each([
    ['index.html', 'text/html', 4096],
    ['index.HTML', 'text/html', 509137],
    ['index.htm', 'text/html', 42],
    ['style.css', 'text/css', 42],
    ['script.js', 'text/javascript', 42],
    ['module.mjs', 'text/javascript', 42],
    ['unknown.bin', 'application/octet-stream', 42],
  ])('prepares %s with its MIME and preserves the inline budget', async (name, mimeType, size) => {
    statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 1000 });
    const result = await fetchLocalMediaToOss({
      url: 'xdt-file://local?path=' + encodeURIComponent(path.resolve('site', name)),
      prepareOnly: true,
    });
    expect(result).toMatchObject({ mimeType, size });
    if (size <= 65_536) {
      expect(Buffer.from(result.inlineBase64!, 'base64')).toEqual(Buffer.alloc(size, 7));
      expect(result.transferRequired).toBeUndefined();
    } else {
      expect(result.transferRequired).toBe(true);
      expect(result.inlineBase64).toBeUndefined();
    }
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  const sharedTask: SharedTaskPeerCapture = {
    author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'guest', accountId: 'user', displayName: 'Guest' },
    isCurrent: () => true,
    authorize: () => true,
  };
  const shared = <T>(work: () => T) => runDeviceLinkInvokeContext({
    controllerDeviceId: 'guest-device', channel: 'device-link:media:fetch', sharedTask,
  }, work);

  it('checks task authorization in the shared resolver before inline reads or file transfer', async () => {
    assertSharedTaskMedia.mockRejectedValue(new Error('[PERMISSION_DENIED] Outside shared task'));
    const arg = { url: 'xdt-image://other/a.png', prepareOnly: true };
    await expect(shared(() => resolveAuthorizedMedia(arg, 1024))).rejects.toThrow('PERMISSION_DENIED');
    await expect(shared(() => fetchLocalMediaToOss(arg))).rejects.toThrow('PERMISSION_DENIED');
    expect(imageResolve).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('materializes exactly the referenced outside file and rejects a changed target', async () => {
    const file = path.resolve('deliveries/report.pdf');
    const arg = { url: 'xdt-file://local?path=' + encodeURIComponent(file) };
    assertSharedTaskMedia.mockResolvedValue({ file });
    await expect(shared(() => resolveAuthorizedMedia(arg))).resolves.toMatchObject({ absPath: file });
    realpathMock.mockResolvedValue(path.resolve('deliveries/private.pdf'));
    await expect(shared(() => fetchLocalMediaToOss(arg))).rejects.toThrow('PERMISSION_DENIED');
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('keeps allowOutsideWorkdir false for shared-task guests fetching SSH media', async () => {
    const url =
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fplot.png' +
      '&sessionId=task&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj';
    assertSharedTaskMedia.mockResolvedValueOnce({});
    await shared(() => fetchLocalMediaToOss({ url }));
    expect(materializeSshRemoteMedia).toHaveBeenCalledWith(
      { remoteHostId: 'host-1', workdir: '/home/u/proj' },
      url,
      undefined,
      { allowOutsideWorkdir: false, allowAnyMime: true },
    );
  });

  it('preserves upload size limits and isolates shared-task upload cache', async () => {
    const url = 'xdt-file://local?path=' + encodeURIComponent(path.resolve('work/a.png')) + '&maxBytes=100';
    let scope: string | undefined;
    uploadLocalFile.mockImplementation(async () => {
      scope = sharedTaskMediaId();
      return { key: 'shared-key', size: 42, contentType: 'image/png' };
    });
    await shared(() => fetchLocalMediaToOss({ url }));
    expect(scope).toBe('shared');
    expect(uploadLocalFile).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ maxBytes: 100 }));
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    const image = { url: 'xdt-image://task/a.png' };
    await fetchLocalMediaToOss(image);
    await shared(() => fetchLocalMediaToOss(image));
    await shared(() => fetchLocalMediaToOss(image));
    expect(uploadLocalFile).toHaveBeenCalledTimes(3);
    expect(scope).toBe('shared');
  });

  it.each([0, 65_536, 65_537])(
    'prepares %s bytes inline only within the shared limit',
    async (size) => {
      const read = vi.fn(async (buffer: Buffer) => {
        buffer.fill(7);
        return { bytesRead: buffer.length };
      });
      const close = vi.fn();
      openMock.mockResolvedValue({
        stat: async () => ({ isFile: () => true, size, mtimeMs: 1 }),
        read,
        close,
      });
      imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
      const result = await fetchLocalMediaToOss({
        url: 'xdt-image://sess/a.png',
        prepareOnly: true,
      });
      if (size <= 65_536)
        expect(Buffer.from(result.inlineBase64!, 'base64')).toEqual(Buffer.alloc(size, 7));
      else {
        expect(result.transferRequired).toBe(true);
        expect(read).not.toHaveBeenCalled();
      }
      expect(uploadLocalFile).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(logDebug.mock.calls.flat().join('\n')).not.toMatch(/xdt-|path=|\/cache\//);
    },
  );
  it('versions small-file contents while returning only authorized metadata', async () => {
    let content = 'hello';
    const read = vi.fn(async (bytes: Buffer) => {
      bytes.write(content);
      return { bytesRead: bytes.length };
    }), close = vi.fn();
    openMock.mockResolvedValue({ stat: async () => ({ isFile: () => true, size: 5, mtimeMs: 1 }), read, close });
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    const result = await fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png', prepareOnly: true, metadataOnly: true });
    expect(result).toMatchObject({ size: 5, transferRequired: true, version: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(result.inlineBase64).toBeUndefined();
    expect(read).toHaveBeenCalledOnce();
    expect(uploadLocalFile).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    content = 'world';
    const changed = await fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png', prepareOnly: true, metadataOnly: true });
    expect(changed.version).not.toBe(result.version);
  });
  it('revalidates source identity without reading/uploading bytes, including restored mtime', async () => {
    let ctimeMs = 1;
    const read = vi.fn();
    openMock.mockResolvedValue({
      stat: async () => ({ isFile: () => true, size: 100_000, mtimeMs: 1, ctimeMs, ino: 2, dev: 3 }),
      read, close: vi.fn(),
    });
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    const args = { url: 'xdt-image://sess/a.png', prepareOnly: true };
    const first = await fetchLocalMediaToOss(args);
    expect(first.version).toMatch(/^[a-f0-9]{64}$/);
    expect((await fetchLocalMediaToOss(args)).version).toBe(first.version);
    ctimeMs++;
    expect((await fetchLocalMediaToOss(args)).version).not.toBe(first.version);
    expect(read).not.toHaveBeenCalled(); expect(uploadLocalFile).not.toHaveBeenCalled();
  });
  it.each(['partial', 'truncated', 'changed'])('handles %s reads while preparing a small-file version', async (mode) => {
    let mtimeMs = 1;
    const close = vi.fn();
    openMock.mockResolvedValue({
      stat: async () => ({ isFile: () => true, size: 5, mtimeMs }),
      read: async (bytes: Buffer, offset: number, length: number, position: number) => {
        if (mode === 'truncated' && position > 0) return { bytesRead: 0 };
        if (mode === 'changed') mtimeMs++;
        const count = Math.min(2, length);
        Buffer.from('hello').copy(bytes, offset, position, position + count);
        return { bytesRead: count };
      },
      close,
    });
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    const prepared = fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png', prepareOnly: true });
    if (mode === 'partial') {
      expect((await prepared).inlineBase64).toBe(Buffer.from('hello').toString('base64'));
    } else {
      await expect(prepared).rejects.toThrow('FILE_PEER_CHANGED');
    }
    expect(close).toHaveBeenCalledOnce();
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
  it('xdt-image:// → imageCacheStore.resolveSafe,mime 透传给上传', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    const r = await fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png' });
    expect(imageResolve).toHaveBeenCalledWith('xdt-image://sess/a.png');
    expect(uploadLocalFile).toHaveBeenCalledWith('/cache/a.png', { contentType: 'image/png', assertCurrent: expect.any(Function) });
    expect(r).toEqual({ ossKey: 'cindy/device-link/u/uuid.ext', mimeType: 'image/png', size: 42 });
  });

  it.each([5, 100_000])('keeps SSH version stable across LRU touches and cache relocation (%s bytes)', async (size) => {
    let clock = 1;
    let sourceVersion = 'remote-version-a';
    let cachePath = path.join(os.tmpdir(), 'ssh-version-a.png');
    materializeSshRemoteMedia.mockImplementation(async () => ({
      ok: true, cachePath, sourceVersion, size, mime: 'image/png', relPath: 'artifacts/plot.png',
    }));
    openMock.mockResolvedValue({
      stat: async () => ({ isFile: () => true, size, mtimeMs: clock++, ctimeMs: clock++, ino: clock++, dev: 1 }),
      read: async (bytes: Buffer) => { bytes.fill(7); return { bytesRead: bytes.length }; },
      close: vi.fn(),
    });
    const args = { url: 'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fartifacts%2Fplot.png&sessionId=session-ssh&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj', prepareOnly: true };
    const first = await fetchLocalMediaToOss(args);
    expect(first.version).toMatch(/^[a-f0-9]{64}$/);
    expect((await fetchLocalMediaToOss(args)).version).toBe(first.version);
    cachePath = path.join(os.tmpdir(), 'ssh-version-b.png');
    expect((await fetchLocalMediaToOss(args)).version).toBe(first.version);
    sourceVersion = 'remote-version-b';
    expect((await fetchLocalMediaToOss(args)).version).not.toBe(first.version);
  });

  it('xdt-video:// → videoCacheStore.resolveSafe', async () => {
    videoResolve.mockReturnValue({ absPath: '/cache/v.mp4', mimeType: 'video/mp4' });
    const r = await fetchLocalMediaToOss({ url: 'xdt-video://sess/v.mp4' });
    expect(videoResolve).toHaveBeenCalledWith('xdt-video://sess/v.mp4');
    expect(r.mimeType).toBe('video/mp4');
  });

  it('xdt-file://local/?path= → 绝对路径,mime 由上传按 ext 推断(extHint 取请求扩展名)', async () => {
    const filePath = path.resolve('/tmp/x.pdf');
    await fetchLocalMediaToOss({ url: 'xdt-file://local/?path=%2Ftmp%2Fx.pdf' });
    expect(uploadLocalFile).toHaveBeenCalledWith(filePath, { extHint: '.pdf', assertCurrent: expect.any(Function) });
    expect(imageResolve).not.toHaveBeenCalled();
    expect(videoResolve).not.toHaveBeenCalled();
  });

  it('xdt-audio://local/?path= → 同 file', async () => {
    const audioPath = path.resolve('/tmp/s.mp3');
    await fetchLocalMediaToOss({ url: 'xdt-audio://local/?path=%2Ftmp%2Fs.mp3' });
    expect(uploadLocalFile).toHaveBeenCalledWith(audioPath, { extHint: '.mp3', assertCurrent: expect.any(Function) });
  });

  it('SSH xdt-file → 远程磁盘缓存→上传，不触发本机 realpath', async () => {
    const url =
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fartifacts%2Fplot.png' +
      '&sessionId=session-ssh&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj&v=message-1';
    const result = await fetchLocalMediaToOss({ url });

    expect(getSessionFsSnapshot).toHaveBeenCalledWith('session-ssh');
    expect(materializeSshRemoteMedia).toHaveBeenCalledWith(
      { remoteHostId: 'host-1', workdir: '/home/u/proj' },
      url,
      undefined,
      { allowOutsideWorkdir: true, allowAnyMime: true },
    );
    expect(realpathMock).not.toHaveBeenCalled();
    expect(uploadLocalFile).toHaveBeenCalledWith('/cache/ssh/plot.png', {
      contentType: 'image/png',
      assertCurrent: expect.any(Function),
    });
    expect(result).toEqual({
      ossKey: 'cindy/device-link/u/uuid.ext',
      mimeType: 'image/png',
      size: 42,
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it('SSH 远程图片复用本地缓存文件生成 inline 缩略图', async () => {
    __testing.setThumbnailRenderer(async (p) => {
      expect(p).toBe('/cache/ssh/plot.png');
      return Buffer.from([7, 8]);
    });
    const url =
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fartifacts%2Fplot.png' +
      '&sessionId=session-ssh&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj';
    const result = await fetchLocalMediaToOss({ url, thumbnail: true });

    expect(result.inlineBase64).toBe(Buffer.from([7, 8]).toString('base64'));
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
});

describe('fetchLocalMediaToOss — 校验', () => {
  it('缺 url → 抛错', async () => {
    expect(await codeOf(() => fetchLocalMediaToOss({}))).toMatch(/缺少 url/);
    expect(await codeOf(() => fetchLocalMediaToOss(null))).toMatch(/缺少 url/);
  });
  it('不支持的 scheme → 抛错', async () => {
    expect(await codeOf(() => fetchLocalMediaToOss({ url: 'https://x/y.png' }))).toMatch(/不支持/);
    expect(await codeOf(() => fetchLocalMediaToOss({ url: 'xdt-model://s/m.glb' }))).toMatch(
      /不支持/,
    );
  });
  it('file path 非绝对 → 抛错,不上传', async () => {
    expect(
      await codeOf(() => fetchLocalMediaToOss({ url: 'xdt-file://local/?path=rel.png' })),
    ).toMatch(/绝对路径/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
  it('file 缺 path → 抛错', async () => {
    expect(await codeOf(() => fetchLocalMediaToOss({ url: 'xdt-file://local/' }))).toMatch(
      /缺少 path/,
    );
  });
  it.each([
    'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png&remoteHostId=host-1',
    'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png&workdir=%2Fhome%2Fu%2Fproj',
    'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png&sessionId=session-ssh&remoteHostId=&workdir=',
    'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj',
  ])('SSH 参数缺失或为空 → 拒绝且不回落本机路径（%s）', async (url) => {
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/SSH 媒体参数不完整/);
    expect(materializeSshRemoteMedia).not.toHaveBeenCalled();
    expect(realpathMock).not.toHaveBeenCalled();
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
  it('SSH session 不存在 → 拒绝且不触碰远端文件服务', async () => {
    getSessionFsSnapshot.mockResolvedValueOnce(null);
    const url =
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png' +
      '&sessionId=missing&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj';
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/会话不存在/);
    expect(materializeSshRemoteMedia).not.toHaveBeenCalled();
  });
  it('本地 session 不能授权 SSH 媒体取件', async () => {
    getSessionFsSnapshot.mockResolvedValueOnce({
      workingDir: '/repo',
      permissionMode: 'default',
      planModeEnabled: false,
      remoteHostId: null,
    });
    const url =
      'xdt-file://open?path=%2Frepo%2Fa.png' +
      '&sessionId=session-local&remoteHostId=host-1&workdir=%2Frepo';
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/不是有效的 SSH 会话/);
    expect(materializeSshRemoteMedia).not.toHaveBeenCalled();
  });
  it.each([
    ['other-host', '/home/u/proj'],
    ['host-1', '/'],
  ])('SSH URL host/workdir 与会话记录不一致 → 拒绝（%s, %s）', async (remoteHostId, workdir) => {
    const url =
      'xdt-file://open?path=%2Fhome%2Fu%2Fproj%2Fa.png' +
      `&sessionId=session-ssh&remoteHostId=${encodeURIComponent(remoteHostId)}` +
      `&workdir=${encodeURIComponent(workdir)}`;
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/上下文与会话记录不一致/);
    expect(materializeSshRemoteMedia).not.toHaveBeenCalled();
  });
  it('SSH materialize 拒绝 → 403 带 [PERMISSION_DENIED]、404 带 [MEDIA_SOURCE_MISSING] 且不上传', async () => {
    materializeSshRemoteMedia.mockResolvedValueOnce({
      ok: false,
      status: 403,
      message: '禁止访问敏感路径',
    });
    const url =
      'xdt-file://open?path=%2Fetc%2Fpasswd' +
      '&sessionId=session-ssh&remoteHostId=host-1&workdir=%2Fhome%2Fu%2Fproj';
    const err403 = await codeOf(() => fetchLocalMediaToOss({ url }));
    expect(err403).toMatch(/\[PERMISSION_DENIED\]/);
    expect(err403).toMatch(/SSH 媒体取回失败（403）/);
    expect(realpathMock).not.toHaveBeenCalled();
    expect(uploadLocalFile).not.toHaveBeenCalled();

    materializeSshRemoteMedia.mockResolvedValueOnce({
      ok: false,
      status: 404,
      message: '远端文件不存在',
    });
    const err404 = await codeOf(() => fetchLocalMediaToOss({ url }));
    expect(err404).toMatch(/\[MEDIA_SOURCE_MISSING\]/);
    expect(err404).toMatch(/SSH 媒体取回失败（404）/);
  });
});

describe('fetchLocalMediaToOss — 敏感目录黑名单(与 xdt-file 协议同边界)', () => {
  const sshPng = path.join(os.homedir(), '.ssh', 'id_rsa.png');

  it('realpath 落在敏感目录 → 拒绝取件,不上传', async () => {
    const url = `xdt-file://local/?path=${encodeURIComponent(sshPng)}`;
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/敏感目录/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('symlink 逃逸进敏感目录(realpath 后命中)→ 拒绝', async () => {
    realpathMock.mockResolvedValue(sshPng);
    const url = 'xdt-file://local/?path=%2Ftmp%2Finnocent.png';
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/敏感目录/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('字面路径命中敏感目录但 realpath 指向别处(后建 symlink 根)→ 仍拒绝', async () => {
    realpathMock.mockResolvedValue(path.resolve('/mnt/secrets/id_rsa.png'));
    const url = `xdt-file://local/?path=${encodeURIComponent(sshPng)}`;
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/敏感目录/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('文件不存在(realpath ENOENT)→ 拒绝', async () => {
    realpathMock.mockRejectedValue(new Error('ENOENT'));
    const url = 'xdt-file://local/?path=%2Ftmp%2Fmissing.png';
    expect(await codeOf(() => fetchLocalMediaToOss({ url }))).toMatch(/不存在或不可读/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('正常路径放行,上传使用 realpath 结果(关 TOCTOU 窗口),ext 取请求路径', async () => {
    const realTarget = path.resolve('/mnt/vol/real.pdf');
    realpathMock.mockResolvedValue(realTarget);
    await fetchLocalMediaToOss({ url: 'xdt-file://local/?path=%2Ftmp%2Fx.pdf' });
    expect(uploadLocalFile).toHaveBeenCalledWith(realTarget, { extHint: '.pdf', assertCurrent: expect.any(Function) });
  });

  it('symlink 目标扩展名不同 → 上传按请求 URL 的扩展名(不因 realpath 目标退成 octet-stream)', async () => {
    realpathMock.mockResolvedValue(path.resolve('/mnt/blobstore/abc123'));
    await fetchLocalMediaToOss({ url: 'xdt-file://local/?path=%2Ftmp%2Ffoo.mp3' });
    expect(uploadLocalFile).toHaveBeenCalledWith(path.resolve('/mnt/blobstore/abc123'), {
      extHint: '.mp3',
      assertCurrent: expect.any(Function),
    });
  });

  it('xdt-image://(app 缓存解析)不经黑名单 realpath 校验', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    await fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png' });
    expect(realpathMock).not.toHaveBeenCalled();
  });
});

describe('fetchLocalMediaToOss — 图片上传去重', () => {
  const IMAGE_URL = 'xdt-image://sess/a.png';

  function nextUploadKey(key: string) {
    uploadLocalFile.mockImplementation(async (_p: string, opts?: { contentType?: string }) => ({
      key,
      size: 42,
      contentType: opts?.contentType ?? 'application/octet-stream',
    }));
  }

  beforeEach(() => {
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
  });

  it('mtime/size 未变、TTL 内 → 复用上次 ossKey,不重复上传', async () => {
    const first = await fetchLocalMediaToOss({ url: IMAGE_URL });
    nextUploadKey('key-2');
    const second = await fetchLocalMediaToOss({ url: IMAGE_URL });
    expect(second).toEqual({ ossKey: first.ossKey, mimeType: 'image/png', size: 42 });
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('skipCache → 强制重传并刷新缓存', async () => {
    await fetchLocalMediaToOss({ url: IMAGE_URL });
    nextUploadKey('key-2');
    const forced = await fetchLocalMediaToOss({ url: IMAGE_URL, skipCache: true });
    expect(forced.ossKey).toBe('key-2');
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
    nextUploadKey('key-3');
    const after = await fetchLocalMediaToOss({ url: IMAGE_URL });
    expect(after.ossKey).toBe('key-2');
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
  });

  it('源文件 mtime 变化 → 缓存失效重传', async () => {
    await fetchLocalMediaToOss({ url: IMAGE_URL });
    statMock.mockResolvedValue({ isFile: () => true, size: 42, mtimeMs: 2000 });
    nextUploadKey('key-2');
    const changed = await fetchLocalMediaToOss({ url: IMAGE_URL });
    expect(changed.ossKey).toBe('key-2');
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
  });

  it('TTL 过期 → 重传', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    await fetchLocalMediaToOss({ url: IMAGE_URL });
    vi.setSystemTime(__testing.UPLOAD_CACHE_TTL_MS + 1);
    nextUploadKey('key-2');
    const expired = await fetchLocalMediaToOss({ url: IMAGE_URL });
    expect(expired.ossKey).toBe('key-2');
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
  });

  it('非图片(xdt-video://)永不缓存', async () => {
    videoResolve.mockReturnValue({ absPath: '/cache/v.mp4', mimeType: 'video/mp4' });
    await fetchLocalMediaToOss({ url: 'xdt-video://sess/v.mp4' });
    await fetchLocalMediaToOss({ url: 'xdt-video://sess/v.mp4' });
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
    expect(__testing.uploadCache.size).toBe(0);
  });

  it('超出条目上限 FIFO 淘汰最旧', async () => {
    for (let i = 0; i < __testing.UPLOAD_CACHE_MAX + 1; i += 1) {
      imageResolve.mockReturnValue({ absPath: `/cache/${i}.png`, mimeType: 'image/png' });
      nextUploadKey(`key-${i}`);
      await fetchLocalMediaToOss({ url: `xdt-image://sess/${i}.png` });
    }
    expect(__testing.uploadCache.size).toBe(__testing.UPLOAD_CACHE_MAX);
    expect(__testing.uploadCache.has('owner-a\0xdt-image://sess/0.png')).toBe(false);
    expect(__testing.uploadCache.has(`owner-a\0xdt-image://sess/${__testing.UPLOAD_CACHE_MAX}.png`)).toBe(
      true,
    );
  });
});

it('retains the path budget at the uploader after authorization', async () => {
  await fetchLocalMediaToOss({ url: 'xdt-file://local/?path=%2Fabs%2Fx.pdf&maxBytes=100' });
  expect(uploadLocalFile).toHaveBeenCalledWith(
    path.resolve('/abs/x.pdf'),
    expect.objectContaining({ maxBytes: 100 }),
  );
});

describe('__testing.parsePathQuery', () => {
  it('POSIX / Windows 绝对路径放行', () => {
    expect(__testing.parsePathQuery('xdt-file://local/?path=%2Fabs%2Fx.pdf')).toBe(
      path.resolve('/abs/x.pdf'),
    );
    expect(__testing.parsePathQuery('xdt-file://local/?path=C%3A%5Cusers%5Cx.pdf')).toMatch(
      /x\.pdf$/,
    );
  });
});

describe('video cover', () => {
  const clip = path.resolve('work/clip.mp4');
  const request = { url: 'xdt-file://open?path=' + encodeURIComponent(clip), prepareOnly: true, metadataOnly: true, thumbnail: true };

  it('sends only the picture', async () => {
    videoCover.mockResolvedValue(Buffer.from('jpeg'));
    expect(await fetchLocalMediaToOss(request)).toEqual({
      ossKey: '', mimeType: 'image/jpeg', size: 4, inlineBase64: Buffer.from('jpeg').toString('base64'),
    });
    expect(videoCover).toHaveBeenCalledExactlyOnceWith(clip);
  });

  it.each([
    ['there is no picture', () => videoCover.mockResolvedValue(null)],
    ['rendering fails', () => videoCover.mockRejectedValue(new Error('boom'))],
  ])('never sends or uploads the video when %s', async (_reason, prepare) => {
    prepare();
    const out = await fetchLocalMediaToOss(request);
    expect(out).toMatchObject({ ossKey: '', mimeType: 'video/mp4', transferRequired: true });
    expect(out.inlineBase64).toBeUndefined();
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('leaves ordinary reads of a video alone', async () => {
    await fetchLocalMediaToOss({ ...request, thumbnail: undefined });
    expect(videoCover).not.toHaveBeenCalled();
  });
});

describe('thumbnail inline 回包', () => {
  afterEach(() => {
    __testing.setThumbnailRenderer(null);
  });

  it('图片 + thumbnail:true → 缩略图 inline base64 回包,不上传 OSS', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });
    __testing.setThumbnailRenderer(async () => Buffer.from([1, 2, 3]));
    const out = await fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png', thumbnail: true });
    expect(out).toEqual({
      ossKey: '',
      mimeType: 'image/webp',
      size: 3,
      inlineBase64: Buffer.from([1, 2, 3]).toString('base64'),
    });
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('渲染失败 / 放弃(null)/ 产物超限 → 回落原图上传路径', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/a.png', mimeType: 'image/png' });

    __testing.setThumbnailRenderer(async () => {
      throw new Error('sharp boom');
    });
    let out = await fetchLocalMediaToOss({ url: 'xdt-image://sess/a.png', thumbnail: true });
    expect(out.inlineBase64).toBeUndefined();
    expect(out.ossKey).not.toBe('');

    __testing.setThumbnailRenderer(async () => null);
    out = await fetchLocalMediaToOss({
      url: 'xdt-image://sess/a.png',
      thumbnail: true,
      skipCache: true,
    });
    expect(out.inlineBase64).toBeUndefined();

    __testing.setThumbnailRenderer(async () => Buffer.alloc(__testing.THUMB_INLINE_MAX_BYTES + 1));
    out = await fetchLocalMediaToOss({
      url: 'xdt-image://sess/a.png',
      thumbnail: true,
      skipCache: true,
    });
    expect(out.inlineBase64).toBeUndefined();
    expect(uploadLocalFile).toHaveBeenCalledTimes(3);
  });

  it('gif 动图不缩(静帧是语义损失),直接原图路径', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/anim.gif', mimeType: 'image/gif' });
    const renderer = vi.fn(async () => Buffer.from([1]));
    __testing.setThumbnailRenderer(renderer);
    const out = await fetchLocalMediaToOss({ url: 'xdt-image://sess/anim.gif', thumbnail: true });
    expect(renderer).not.toHaveBeenCalled();
    expect(out.inlineBase64).toBeUndefined();
  });

  it('xdt-file 无 mime 时按扩展名判定可缩', async () => {
    __testing.setThumbnailRenderer(async () => Buffer.from([9]));
    const out = await fetchLocalMediaToOss({
      url: 'xdt-file://local/?path=%2Fabs%2Fshot.PNG',
      thumbnail: true,
    });
    expect(out.inlineBase64).toBe(Buffer.from([9]).toString('base64'));
  });

  it('prepareOnly:true + thumbnail:true 缩略图超内联上限时返回 transferRequired 供 filePeer 预览传输而不提前上传 OSS', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/huge-thumb.png', mimeType: 'image/png' });
    statMock.mockResolvedValue({ isFile: () => true, size: 500_000, mtimeMs: 1000 });
    __testing.setThumbnailRenderer(async () => Buffer.alloc(__testing.THUMB_INLINE_MAX_BYTES + 1));
    const out = await fetchLocalMediaToOss({
      url: 'xdt-image://sess/huge-thumb.png',
      prepareOnly: true,
      thumbnail: true,
    });
    expect(out.transferRequired).toBe(true);
    expect(out.ossKey).toBe('');
    expect(out.size).toBe(500_000);
    expect(out.version).toMatch(/^[a-f0-9]{64}$/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
});

describe('thumbnail 护栏(输入体量 + 渲染超时)', () => {
  afterEach(() => {
    __testing.setThumbnailRenderer(null);
    vi.useRealTimers();
  });

  it('输入超过 48MB 上限 → 不调渲染器,直接原图路径', async () => {
    imageResolve.mockReturnValue({ absPath: '/cache/huge.png', mimeType: 'image/png' });
    statMock.mockResolvedValue({ isFile: () => true, size: __testing.THUMB_INPUT_MAX_BYTES + 1, mtimeMs: 1 });
    const renderer = vi.fn(async () => Buffer.from([1]));
    __testing.setThumbnailRenderer(renderer);
    const out = await fetchLocalMediaToOss({ url: 'xdt-image://sess/huge.png', thumbnail: true });
    expect(renderer).not.toHaveBeenCalled();
    expect(out.inlineBase64).toBeUndefined();
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('渲染超时 → 回退原图路径,invoke 不被挂住', async () => {
    vi.useFakeTimers();
    imageResolve.mockReturnValue({ absPath: '/cache/slow.png', mimeType: 'image/png' });
    statMock.mockResolvedValue({ isFile: () => true, size: 1000, mtimeMs: 1 });
    __testing.setThumbnailRenderer(
      () =>
        new Promise(() => {
        }),
    );
    const pending = fetchLocalMediaToOss({
      url: 'xdt-image://sess/slow.png',
      thumbnail: true,
      skipCache: true,
    });
    await vi.advanceTimersByTimeAsync(__testing.THUMB_RENDER_TIMEOUT_MS + 1);
    const out = await pending;
    expect(out.inlineBase64).toBeUndefined();
    expect(out.ossKey).not.toBe('');
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });
});

describe('fetchLocalMediaToOss — baseDir / maxBytes 服务端强制约束', () => {
  const urlFor = (p: string, q = ''): string =>
    `xdt-file://local/?path=${encodeURIComponent(p)}${q}`;

  it('资源 realpath 落在 baseDir realpath 子树内 → 放行', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    await fetchLocalMediaToOss({
      url: urlFor('/proj/out/assets/a.png', `&baseDir=${encodeURIComponent('/proj/out')}`),
    });
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('资源就是 baseDir 自己(相等)→ 放行', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    await fetchLocalMediaToOss({
      url: urlFor('/proj/out', `&baseDir=${encodeURIComponent('/proj/out')}`),
    });
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('产物目录里的软链指向 baseDir 之外 → 拒绝,且不上传(词法校验挡不住的那条)', async () => {
    realpathMock.mockImplementation(async (p: string) =>
      p === path.resolve('/proj/out/leak.png') ? path.resolve('/Users/me/private/notes.png') : p,
    );
    const msg = await codeOf(() =>
      fetchLocalMediaToOss({
        url: urlFor('/proj/out/leak.png', `&baseDir=${encodeURIComponent('/proj/out')}`),
      }),
    );
    expect(msg).toMatch(/不在允许的基目录内/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('baseDir 自身是软链(/tmp → /private/tmp)时不误拒:两侧都取 realpath', async () => {
    realpathMock.mockImplementation(async (p: string) =>
      p.startsWith('/tmp') ? p.replace('/tmp', '/private/tmp') : p,
    );
    await fetchLocalMediaToOss({
      url: urlFor('/tmp/out/a.png', `&baseDir=${encodeURIComponent('/tmp/out')}`),
    });
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('baseDir 解析不了 → fail-closed 拒绝,不上传', async () => {
    realpathMock.mockImplementation(async (p: string) => {
      if (p === path.resolve('/proj/gone')) throw new Error('ENOENT');
      return p;
    });
    const msg = await codeOf(() =>
      fetchLocalMediaToOss({
        url: urlFor('/proj/gone/a.png', `&baseDir=${encodeURIComponent('/proj/gone')}`),
      }),
    );
    expect(msg).toMatch(/基目录不存在或不可读/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('baseDir 畸形(非绝对 / 空)→ 抛错,不静默降级成"不约束"', async () => {
    expect(
      await codeOf(() =>
        fetchLocalMediaToOss({
          url: urlFor('/proj/out/a.png', '&baseDir=out'),
        }),
      ),
    ).toMatch(/baseDir 必须为绝对路径/);
    expect(
      await codeOf(() =>
        fetchLocalMediaToOss({
          url: urlFor('/proj/out/a.png', '&baseDir=%20'),
        }),
      ),
    ).toMatch(/baseDir 不能为空/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('maxBytes:stat 超限 → 上传之前就拒绝(流量一个字节都不花)', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    statMock.mockResolvedValue({ isFile: () => true, size: 5_000_000, mtimeMs: 1 });
    const msg = await codeOf(() =>
      fetchLocalMediaToOss({
        url: urlFor('/proj/out/big.css', '&maxBytes=2097152'),
      }),
    );
    expect(msg).toMatch(/超出取件大小上限/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('maxBytes:上限内正常放行', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    statMock.mockResolvedValue({ isFile: () => true, size: 1024, mtimeMs: 1 });
    await fetchLocalMediaToOss({ url: urlFor('/proj/out/a.css', '&maxBytes=2097152') });
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('maxBytes 畸形(非正整数)→ 抛错,不静默降级成"不约束"', async () => {
    for (const raw of ['0', '-1', 'abc', '1.5']) {
      expect(
        await codeOf(() =>
          fetchLocalMediaToOss({
            url: urlFor('/proj/out/a.png', `&maxBytes=${encodeURIComponent(raw)}`),
          }),
        ),
      ).toMatch(/maxBytes 必须为正整数/);
    }
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('两个参数都不带 → 行为不变(老控制端照旧取件)', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    statMock.mockResolvedValue({ isFile: () => true, size: 5_000_000, mtimeMs: 1 });
    await fetchLocalMediaToOss({ url: urlFor('/proj/out/big.css') });
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);
  });

  it('maxBytes + thumbnail:true: 静态大图优先缩略图 inline 回包; 缩图失败或不可缩(GIF)回退原图时在上传前拒绝超限', async () => {
    realpathMock.mockImplementation(async (p: string) => p);
    statMock.mockResolvedValue({ isFile: () => true, size: 5_000_000, mtimeMs: 1 });

    __testing.setThumbnailRenderer(async () => Buffer.from('tiny-webp'));
    const okThumb = await fetchLocalMediaToOss({
      url: urlFor('/proj/out/large.png', '&maxBytes=2097152'),
      thumbnail: true,
    });
    expect(okThumb.ossKey).toBe('');
    expect(okThumb.mimeType).toBe('image/webp');
    expect(okThumb.inlineBase64).toBe(Buffer.from('tiny-webp').toString('base64'));
    expect(uploadLocalFile).not.toHaveBeenCalled();

    __testing.setThumbnailRenderer(async () => null);
    expect(
      await codeOf(() =>
        fetchLocalMediaToOss({
          url: urlFor('/proj/out/large.png', '&maxBytes=2097152'),
          thumbnail: true,
        }),
      ),
    ).toMatch(/超出取件大小上限/);
    expect(uploadLocalFile).not.toHaveBeenCalled();

    expect(
      await codeOf(() =>
        fetchLocalMediaToOss({
          url: urlFor('/proj/out/anim.gif', '&maxBytes=2097152'),
          thumbnail: true,
        }),
      ),
    ).toMatch(/超出取件大小上限/);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('SSH 分支:两项约束原样下发给 materializeSshRemoteMedia(它 stat 完就会拉整份文件)', async () => {
    const url =
      'xdt-file://local/?path=' +
      encodeURIComponent('/home/u/proj/out/a.png') +
      '&sessionId=s1&remoteHostId=host-1&workdir=' +
      encodeURIComponent('/home/u/proj') +
      '&baseDir=' +
      encodeURIComponent('/home/u/proj/out') +
      '&maxBytes=2097152';
    await fetchLocalMediaToOss({ url });
    expect(materializeSshRemoteMedia).toHaveBeenCalledWith(
      { remoteHostId: 'host-1', workdir: '/home/u/proj' },
      url,
      undefined,
      {
        baseDir: '/home/u/proj/out',
        maxBytes: 2097152,
        allowOutsideWorkdir: true,
        allowAnyMime: true,
      },
    );
    expect(realpathMock).not.toHaveBeenCalled();
  });

  it('reusable:true caches xdt-file:// uploads separately from non-reusable transfers and deduplicates concurrent uploads', async () => {
    const abs = path.resolve('/proj/out/clip.mp4');
    const url = `xdt-file://local/?path=${encodeURIComponent(abs)}`;
    realpathMock.mockImplementation(async (p: string) => p);
    statMock.mockResolvedValue({ isFile: () => true, size: 512_000, mtimeMs: 42 });

    let release!: (val: { key: string; size: number; contentType: string }) => void;
    uploadLocalFile.mockReset();
    uploadLocalFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );

    const p1 = fetchLocalMediaToOss({ url, reusable: true });
    const p2 = fetchLocalMediaToOss({ url, reusable: true });
    await vi.waitFor(() => expect(uploadLocalFile).toHaveBeenCalledTimes(1));
    release({ key: 'oss/reusable-mp4', size: 512_000, contentType: 'video/mp4' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ossKey).toBe('oss/reusable-mp4');
    expect(r2.ossKey).toBe('oss/reusable-mp4');

    const r3 = await fetchLocalMediaToOss({ url, reusable: true });
    expect(r3.ossKey).toBe('oss/reusable-mp4');
    expect(uploadLocalFile).toHaveBeenCalledTimes(1);

    uploadLocalFile.mockResolvedValueOnce({
      key: 'oss/non-reusable-mp4',
      size: 512_000,
      contentType: 'video/mp4',
    });
    const nonReusable = await fetchLocalMediaToOss({ url });
    expect(nonReusable.ossKey).toBe('oss/non-reusable-mp4');
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);
  });
  it('falls back to percent-decoded path on ENOENT (e.g. Application%20Support) while blocking sensitive decoded paths and preserving literal %20 files', async () => {
    const encoded = path.resolve('/Users/test/Library/Application%20Support/CindyGlobal/preview.png');
    const decoded = path.resolve('/Users/test/Library/Application Support/CindyGlobal/preview.png');
    realpathMock.mockImplementation(async (p: string) => {
      if (p === encoded) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (p === decoded) return decoded;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const resolved = await resolveAuthorizedMedia({
      url: `xdt-file://local/?path=${encodeURIComponent(encoded)}`,
    });
    expect(resolved.absPath).toBe(decoded);
    expect(resolved.uploadExtHint).toBe('.png');

    const encodedSsh = path.join(os.homedir(), '%2essh', 'id_rsa.png');
    const decodedSsh = path.join(os.homedir(), '.ssh', 'id_rsa.png');
    realpathMock.mockClear();
    realpathMock.mockImplementation(async (p: string) => {
      if (p === encodedSsh) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return p;
    });
    await expect(
      resolveAuthorizedMedia({ url: `xdt-file://local/?path=${encodeURIComponent(encodedSsh)}` }),
    ).rejects.toThrow(/敏感目录/);
    expect(realpathMock).toHaveBeenCalledExactlyOnceWith(encodedSsh);
    expect(realpathMock).not.toHaveBeenCalledWith(decodedSsh);

    const literal = path.resolve('/tmp/report%20final.png');
    realpathMock.mockClear();
    realpathMock.mockImplementation(async (p: string) => p);
    const literalRes = await resolveAuthorizedMedia({
      url: `xdt-file://local/?path=${encodeURIComponent(literal)}`,
    });
    expect(literalRes.absPath).toBe(literal);
    expect(realpathMock).toHaveBeenCalledExactlyOnceWith(literal);
  });
});

describe('local reads for a requester without an encrypted relay recipient', () => {
  const url = 'xdt-image://sess/chat.png';
  const thumb = Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPVP8 tiny');
  const relay = { scope: null as string | null, ownerChanged: false, scopeLookups: 0 };
  const invoke = (arg: unknown) => withAgentNetMediaTarget('phone', () => fetchLocalMediaToOss(arg));
  beforeEach(() => {
    Object.assign(relay, { scope: null, ownerChanged: false, scopeLookups: 0 });
    installAgentNetMediaBackend({
      guard: () => () => { if (relay.ownerChanged) throw new Error('AGENT_NET_OWNER_CHANGED'); },
      available: () => relay.scope !== null,
      cacheScope: () => {
        agentNetMediaDestination();
        relay.scopeLookups++;
        if (relay.scope === null) throw new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
        return relay.scope;
      },
      upload: async () => null, open: async () => new Response(), remove: async () => {},
    });
    imageResolve.mockReturnValue({ absPath: '/cache/chat.png', mimeType: 'image/png' });
    __testing.setThumbnailRenderer(async () => thumb);
  });
  afterEach(() => installAgentNetMediaBackend(null));

  it('returns authorized inline thumbnails and local prepares before resolving a relay recipient', async () => {
    const inlineThumb = { ossKey: '', mimeType: 'image/webp', size: thumb.byteLength, inlineBase64: thumb.toString('base64') };
    expect(await invoke({ url, thumbnail: true })).toEqual(inlineThumb);
    expect(await invoke({ url, prepareOnly: true, thumbnail: true })).toEqual(inlineThumb);
    const prepared = await invoke({ url, prepareOnly: true });
    expect(prepared).toMatchObject({ ossKey: '', size: 42, mimeType: 'image/png', inlineBase64: Buffer.alloc(42, 7).toString('base64') });
    expect(prepared.version).toMatch(/^[a-f0-9]{64}$/);
    expect(await invoke({ url, prepareOnly: true, metadataOnly: true })).toMatchObject({ ossKey: '', transferRequired: true, version: prepared.version });
    expect(relay.scopeLookups).toBe(0);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('still requires the relay recipient before any upload cache lookup, upload or file export', async () => {
    await expect(invoke({ url })).rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    __testing.setThumbnailRenderer(async () => null);
    await expect(invoke({ url, thumbnail: true })).rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    const fileUrl = 'xdt-file://open?path=' + encodeURIComponent(path.resolve('work/clip.mp4'));
    statMock.mockResolvedValue({ isFile: () => true, size: 64 * 1024 * 1024, mtimeMs: 1000 });
    const metadata = await invoke({ url: fileUrl, prepareOnly: true, metadataOnly: true });
    expect(metadata.supportsFileExport).toBe(true);
    await expect(invoke({ url: fileUrl, fileExport: { action: 'start', version: metadata.version } }))
      .rejects.toThrow('AGENT_NET_MEDIA_PEER_UNAVAILABLE');
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('keeps upload cache entries isolated by relay recipient and cancels exports when it changes', async () => {
    relay.scope = 'relay-a';
    uploadLocalFile.mockResolvedValueOnce({ key: 'for-a', size: 42, contentType: 'image/png' })
      .mockResolvedValueOnce({ key: 'for-b', size: 42, contentType: 'image/png' });
    expect((await invoke({ url })).ossKey).toBe('for-a');
    relay.scope = 'relay-b';
    expect((await invoke({ url })).ossKey).toBe('for-b');
    relay.scope = 'relay-a';
    expect((await invoke({ url })).ossKey).toBe('for-a');
    expect(uploadLocalFile).toHaveBeenCalledTimes(2);

    const fileUrl = 'xdt-file://open?path=' + encodeURIComponent(path.resolve('work/clip.mp4'));
    const size = 64 * 1024 * 1024;
    statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 1000 });
    uploadLocalFile.mockResolvedValueOnce({ key: 'exported', size, contentType: 'video/mp4' });
    const metadata = await invoke({ url: fileUrl, prepareOnly: true, metadataOnly: true });
    const job = await invoke({ url: fileUrl, fileExport: { action: 'start', version: metadata.version } });
    await vi.waitFor(() => expect(uploadLocalFile).toHaveBeenCalledTimes(3));
    relay.scope = 'relay-b';
    await expect(invoke({ fileExport: { action: 'status', transferId: job.transferId } })).rejects.toThrow('ACCESS_REVOKED');
    expect(removeRemote).toHaveBeenCalledExactlyOnceWith('exported', expect.any(Function));
  });

  it('rechecks the Agent-Net owner and file authorization before inline reads', async () => {
    imageResolve.mockImplementationOnce(() => { relay.ownerChanged = true; return { absPath: '/cache/chat.png', mimeType: 'image/png' }; });
    await expect(invoke({ url, thumbnail: true })).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
    relay.ownerChanged = false;
    imageResolve.mockImplementationOnce(() => { relay.ownerChanged = true; return { absPath: '/cache/chat.png', mimeType: 'image/png' }; });
    await expect(invoke({ url, prepareOnly: true })).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
    relay.ownerChanged = false;
    const sensitive = 'xdt-file://local/?path=' + encodeURIComponent(path.join(os.homedir(), '.ssh', 'id_rsa.png'));
    await expect(invoke({ url: sensitive, thumbnail: true })).rejects.toThrow(/敏感目录/);
    await expect(invoke({ url: sensitive, prepareOnly: true })).rejects.toThrow(/敏感目录/);
    expect(openMock).not.toHaveBeenCalled();
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });
});

describe('__testing.isInsideRealDir', () => {
  it('子树内 / 相等 → true;越界 / 兄弟前缀 → false', () => {
    const inside = __testing.isInsideRealDir;
    expect(inside(path.resolve('/a/b/c.png'), path.resolve('/a/b'))).toBe(true);
    expect(inside(path.resolve('/a/b'), path.resolve('/a/b'))).toBe(true);
    expect(inside(path.resolve('/a/c.png'), path.resolve('/a/b'))).toBe(false);
    expect(inside(path.resolve('/a/bb/c.png'), path.resolve('/a/b'))).toBe(false);
  });
});

describe('same-account media first response and versioned playback', () => {
  const url = 'xdt-file://open?path=' + encodeURIComponent(path.resolve('work/video.mp4'));
  const prepare = { url, prepareOnly: true, metadataOnly: true };
  const size = 3 * 1024 * 1024;
  const invoke = (arg: object, peer = 'phone') => withAgentNetMediaTarget(peer, () => fetchLocalMediaToOss({ ...prepare, ...arg }));
  beforeEach(() => {
    statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 1000 });
  });

  it('isolates playback renditions from the original version, sharing, and normal exports', async () => {
    const version = 'f'.repeat(64);
    const bytes = Buffer.alloc(256 * 1024, 12);
    const quality = 'mobile';
    previewEncoder.mockResolvedValue({ version, quality, bytes });
    const first = await invoke({ mediaStart: 'video', playbackPreview: quality });
    expect(first).toMatchObject({ version, playbackPreview: quality, size: bytes.length, transferRequired: true });
    const playbackRange = { version, start: bytes.length - 11, end: bytes.length - 1 };
    const tail = await invoke({ playbackRange, playbackPreview: quality });
    expect(Buffer.from(tail.playbackBase64!, 'base64')).toEqual(bytes.subarray(-11));
    await expect(invoke({ playbackRange })).rejects.toThrow('FILE_PEER_CHANGED');
    expect((await invoke({ mediaStart: 'video' })).size).toBe(size);
    expect((await invoke({ playbackPreview: quality })).size).toBe(size);
    const shared = await invoke({ mediaStart: 'video', playbackPreview: quality }, sharedTaskHostPeer('task', 'phone'));
    expect(shared.playbackBase64).toBeUndefined();
    expect(previewEncoder).toHaveBeenCalledTimes(2);
    previewEncoder.mockResolvedValue(undefined);
    await expect(invoke({ playbackRange, playbackPreview: quality })).rejects.toThrow('FILE_PEER_CHANGED');
    expect((await invoke({ mediaStart: 'video', playbackPreview: quality })).size).toBe(size);
  });

  it('checks controller access again after conversion', async () => {
    previewEncoder.mockImplementationOnce(async () => { access.revoked = true; });
    await expect(invoke({ mediaStart: 'video', playbackPreview: 'compact' })).rejects.toThrow('ACCESS_REVOKED');
  });

  it('piggybacks only the requested prefix and honors the exact byte interval', async () => {
    const read = vi.fn(async (bytes: Buffer, offset: number, length: number, start: number) => {
      bytes.fill(start % 251, offset, offset + length);
      return { bytesRead: length };
    });
    const close = vi.fn();
    openMock.mockImplementation(async () => ({ stat: statMock, read, close }));
    const old = await invoke({});
    expect(old.playbackBase64).toBeUndefined();
    const first = await invoke({ mediaStart: 'video' });
    expect(first).toMatchObject({ transferRequired: true, version: old.version, size, playbackOffset: 0 });
    expect(Buffer.from(first.playbackBase64!, 'base64').length).toBe(128 * 1024);
    const start = size - 13;
    const tail = await invoke({ playbackRange: { start, end: size - 1, version: first.version } });
    expect(tail.playbackOffset).toBe(start);
    expect(Buffer.from(tail.playbackBase64!, 'base64')).toEqual(Buffer.alloc(13, start % 251));
    expect(read).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(3);
    expect(uploadLocalFile).not.toHaveBeenCalled();
  });

  it('rejects out-of-bounds ranges, oversized responses and version changes before or during reads', async () => {
    const { version } = await invoke({});
    for (const playbackRange of [
      { start: -1, end: 5, version }, { start: size - 1, end: size, version },
      { start: 0, end: 256 * 1024, version }, { start: 0, end: 1, version: 'a'.repeat(64) },
    ]) await expect(invoke({ playbackRange })).rejects.toThrow(/FILE_PEER_(RANGE|CHANGED)/);
    openMock.mockImplementationOnce(async () => ({
      stat: vi.fn().mockResolvedValueOnce({ isFile: () => true, size, mtimeMs: 1000 })
        .mockResolvedValueOnce({ isFile: () => true, size, mtimeMs: 2000 }),
      read: async () => ({ bytesRead: 12 }), close: vi.fn(),
    }));
    await expect(invoke({ playbackRange: { start: 0, end: 11, version } })).rejects.toThrow('FILE_PEER_CHANGED');
  });

  it('allows an explicitly requested original up to the mobile Base64 limit only on same-account reads', async () => {
    const request = { url: url.replace('mp4', 'png'), mediaStart: 'image', inlineOriginal: true };
    const size = 768 * 1024;
    statMock.mockResolvedValue({ isFile: () => true, size, mtimeMs: 1000 });
    expect((await invoke(request)).inlineBase64).toHaveLength(1024 * 1024);
    expect((await invoke(request, sharedTaskHostPeer('task', 'peer'))).inlineBase64).toBeUndefined();
    expect((await invoke({ ...request, inlineOriginal: 'true' })).inlineBase64).toBeUndefined();
    statMock.mockResolvedValue({ isFile: () => true, size: size + 1, mtimeMs: 1000 });
    expect(await invoke(request)).toMatchObject({ transferRequired: true });
  });

  it.each([112997, 152225, 386181, 508321, 524288])('sends a %i-byte image once and keeps validation and shared scope metadata-only', async bytes => {
    const request = { url: url.replace('mp4', 'png'), mediaStart: 'image' };
    statMock.mockResolvedValue({ isFile: () => true, size: bytes, mtimeMs: 1000 });
    const image = await invoke(request);
    expect(Buffer.from(image.inlineBase64!, 'base64').equals(Buffer.alloc(bytes, 7))).toBe(true);
    expect((await invoke({ url: request.url })).inlineBase64).toBeUndefined();
    expect((await invoke(request, sharedTaskHostPeer('task', 'peer'))).inlineBase64).toBeUndefined();
    statMock.mockResolvedValue({ isFile: () => true, size: 524289, mtimeMs: 1000 });
    expect(await invoke(request)).toMatchObject({ transferRequired: true });
  });
});
