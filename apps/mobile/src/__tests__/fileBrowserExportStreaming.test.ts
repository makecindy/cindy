import { describe, expect, it, vi } from 'vitest';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { exportRemoteFile, exportRemoteFileToUrl } from '@/session/fileBrowserExport';
import { __testing as fileBrowserCacheTesting } from '@/session/fileBrowserCache';
import { localAgentNetMediaReceipt } from '@/device-link/agentNetLocalMediaReceipt';
import {
  clearPeerMedia,
  installPeerFileDownload,
  recordPeerMedia,
  recordPeerMediaPlayback,
} from '@/device-link/peerFileRegistry';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }));

describe('file browser playback and download', () => {
  it.each([true, false])('reclaims the cloud object only after a local copy is available: %s', async (downloaded) => {
    const local = { ossKey: '', size: 3, mimeType: 'application/pdf' };
    const uri = 'file:///cached-export.pdf';
    const dispose = vi.fn();
    recordPeerMedia(local, uri, dispose);
    const deleteOssObject = vi.fn();
    const cacheDownload = vi.fn(async () => {
      expect(deleteOssObject).not.toHaveBeenCalled();
      return downloaded ? local : null;
    });
    const maker = createMobileMakerTransport({ deviceId: 'cleanup-export', invoke: vi.fn() });
    vi.spyOn(maker.fileBrowser, 'readBytes').mockResolvedValue({
      ...local, ossKey: 'export/cloud-key', cacheDownload,
    });
    try {
      const url = await exportRemoteFileToUrl({
        maker, deviceId: 'cleanup-export', stream: false,
        openLink: vi.fn(async () => {}),
        presignGet: vi.fn(async () => ({ getUrl: 'https://example.test/export', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })),
        deleteOssObject,
      }, '/p', 'file.pdf', 1);
      expect(url).toBe(downloaded ? uri : 'https://example.test/export');
      expect(cacheDownload).toHaveBeenCalledWith('https://example.test/export');
      expect(deleteOssObject.mock.calls).toEqual(downloaded ? [['export/cloud-key']] : []);
      expect(dispose).not.toHaveBeenCalled();
    } finally { clearPeerMedia(); }
  });

  it.each(['audio/mpeg', 'video/mp4', 'image/png', 'application/pdf', 'application/octet-stream'])('keeps %s previews off cached peer downloads in either order', async (mimeType) => {
    for (const first of [false, true]) {
      const direct = { ossKey: '', size: 70_000, mimeType };
      const local = 'file:///preview-staging';
      recordPeerMedia(direct, local, () => {});
      const peer = vi.fn(async () => direct);
      const uninstall = installPeerFileDownload(peer);
      const invoke = vi.fn(async (_device, _channel, args) => {
        if (args[0].op === 'caps') return { fileRead: true };
        if (args[0].op === 'fileUrl') return { ok: true, url: 'xdt-file://open?path=/media' };
        if (args[0].op === 'exportFileStart') return { ok: true, transferId: 'export', size: direct.size };
        if (args[0].op === 'exportFileStatus') return { ok: true, state: 'done', key: 'stream/key' };
        return { ...direct, transferRequired: true };
      });
      const deps = {
        deviceId: `stream-${mimeType}-${first}`,
        maker: createMobileMakerTransport({ deviceId: `stream-${mimeType}-${first}`, invoke: invoke as RemoteInvoke }),
        openLink: vi.fn(async () => {}),
        presignGet: vi.fn(async () => ({ getUrl: 'https://example.test/stream', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })),
      };
      try {
        for (const stream of [first, !first, first, !first]) {
          expect(await exportRemoteFileToUrl({ ...deps, stream }, '/p', 'media', 1))
            .toBe(stream ? 'https://example.test/stream' : local);
        }
        expect(peer).toHaveBeenCalledTimes(2);
        expect(deps.presignGet).toHaveBeenCalledOnce();
      } finally { uninstall(); clearPeerMedia(); }
    }
  });

  it.each([true, false])('keeps spaces in folder and file names distinct when reusing a stream (fresh URL: %s)', async fresh => {
    const deviceId = `stream-spaces-${fresh}`;
    const maker = createMobileMakerTransport({ deviceId, invoke: vi.fn() });
    const read = vi.spyOn(maker.fileBrowser, 'readBytes')
      .mockResolvedValueOnce({ ossKey: 'first', mimeType: 'video/mp4', size: 10 })
      .mockResolvedValueOnce({ ossKey: 'second', mimeType: 'video/mp4', size: 20 });
    const presignGet = vi.fn(async (key: string) => ({
      getUrl: `https://example.test/${key}`,
      expiresAt: new Date(Date.now() + (fresh ? 3_600_000 : 1_000)).toISOString(),
    }));
    const deps = { maker, deviceId, stream: true, openLink: vi.fn(), presignGet };
    const first = () => exportRemoteFileToUrl(deps, '/clips live', 'demo.mp4', 42);
    const second = () => exportRemoteFileToUrl(deps, '/clips', 'live demo.mp4', 42);
    expect(await first()).toBe('https://example.test/first');
    expect(await second()).toBe('https://example.test/second');
    expect(await first()).toBe('https://example.test/first');
    expect(await second()).toBe('https://example.test/second');
    expect(read).toHaveBeenCalledTimes(2);
    expect(presignGet).toHaveBeenCalledTimes(fresh ? 2 : 4);
  });

  it('reports host upload progress while a video is staged for streaming', async () => {
    const statuses = [
      { ok: true, state: 'uploading', uploaded: 0 },
      { ok: true, state: 'uploading', uploaded: 400 },
      { ok: true, state: 'uploading', uploaded: 5000 },
      { ok: true, state: 'done', key: 'stream/key', uploaded: 1000 },
    ];
    const invoke = vi.fn(async (_device, _channel, args) => {
      if (args[0].op === 'caps') return { fileRead: true };
      if (args[0].op === 'fileUrl') return { ok: true, url: 'xdt-file://open?path=/movie' };
      if (args[0].op === 'exportFileStart') return { ok: true, transferId: 'export', size: 1000 };
      if (args[0].op === 'exportFileStatus') return statuses.shift();
      return { ossKey: '', size: 1000, mimeType: 'video/mp4', transferRequired: true };
    });
    const onProgress = vi.fn();
    vi.useFakeTimers();
    try {
      const pending = exportRemoteFileToUrl({
        deviceId: 'progress-device',
        maker: createMobileMakerTransport({ deviceId: 'progress-device', invoke: invoke as RemoteInvoke }),
        openLink: vi.fn(async () => {}),
        presignGet: vi.fn(async () => ({ getUrl: 'https://example.test/movie', expiresAt: new Date(Date.now() + 3_600_000).toISOString() })),
        stream: true,
        onProgress,
      }, '/p', 'movie.mp4', 1);
      await vi.runAllTimersAsync();
      expect(await pending).toBe('https://example.test/movie');
    } finally { vi.useRealTimers(); }
    expect(onProgress.mock.calls).toEqual([[0, 1000], [400, 1000], [1000, 1000]]);
  });

  it('returns P2P peerMediaPlayback stream handles with refcounted protection and cleanup', async () => {
    const close = vi.fn(async () => undefined);
    const releaseIdle = vi.fn();
    const retain = vi.fn(() => releaseIdle);
    const mediaResult = { ossKey: '', size: 4096, mimeType: 'video/mp4' };
    recordPeerMediaPlayback(mediaResult, {
      url: 'http://127.0.0.1:43210/stream',
      isOpen: () => true,
      retain,
      close,
    });
    const maker = createMobileMakerTransport({ deviceId: 'p2p-playback-dev', invoke: vi.fn() });
    const readSpy = vi.spyOn(maker.fileBrowser, 'readBytes').mockResolvedValue(mediaResult);
    try {
      const exported = await exportRemoteFile({
        maker,
        deviceId: 'p2p-playback-dev',
        stream: true,
        playback: true,
        videoCompat: 'mp4',
        openLink: vi.fn(async () => undefined),
        presignGet: vi.fn(),
      }, '/repo', 'drizzle-cross.webm', 99);
      expect(readSpy).toHaveBeenCalledWith(
        '/repo',
        'drizzle-cross.webm',
        expect.any(AbortSignal),
        expect.any(Function),
        expect.objectContaining({ stream: true, playback: true, videoCompat: 'mp4' }),
      );
      expect(exported.url).toBe('http://127.0.0.1:43210/stream');
      expect(exported.mimeType).toBe('video/mp4');
      expect(exported.isAvailable?.()).toBe(true);
      const releaseA = exported.protectLocalFile?.();
      const releaseB = exported.protectLocalFile?.();
      expect(retain).toHaveBeenCalledTimes(2);
      releaseA?.();
      expect(close).not.toHaveBeenCalled();
      releaseB?.();
      expect(releaseIdle).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
    } finally {
      clearPeerMedia();
    }
  });

  it('reuses cached ossKey across transient presign failures and re-uploads with skipCache on permanent key errors', async () => {
    fileBrowserCacheTesting.exportUploadMemory.clear();
    fileBrowserCacheTesting.exportUrlMemory.clear();
    const maker = createMobileMakerTransport({ deviceId: 'presign-retry-dev', invoke: vi.fn() });
    const readSpy = vi.spyOn(maker.fileBrowser, 'readBytes')
      .mockResolvedValueOnce({ ossKey: 'oss/uploaded-once', size: 2048, mimeType: 'video/mp4' })
      .mockResolvedValueOnce({ ossKey: 'oss/uploaded-fresh', size: 2048, mimeType: 'video/mp4' });
    const presignGet = vi.fn()
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/video-1.mp4',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    const deps = {
      maker,
      deviceId: 'presign-retry-dev',
      stream: true,
      videoCompat: 'mp4' as const,
      openLink: vi.fn(async () => undefined),
      presignGet,
    };

    await expect(exportRemoteFile(deps, '/repo', 'clip.webm', 7)).rejects.toThrow('network timeout');
    expect(readSpy).toHaveBeenCalledTimes(1);

    const recovered = await exportRemoteFile(deps, '/repo', 'clip.webm', 7);
    expect(recovered.url).toBe('https://cdn.example/video-1.mp4');
    expect(recovered.mimeType).toBe('video/mp4');
    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(presignGet).toHaveBeenCalledTimes(2);

    fileBrowserCacheTesting.exportUrlMemory.clear();
    const permMaker = createMobileMakerTransport({ deviceId: 'presign-404-dev', invoke: vi.fn() });
    const permRead = vi.spyOn(permMaker.fileBrowser, 'readBytes')
      .mockResolvedValueOnce({ ossKey: 'oss/stale-key', size: 2048, mimeType: 'video/mp4' })
      .mockResolvedValueOnce({ ossKey: 'oss/fresh-key', size: 2048, mimeType: 'video/mp4' });
    const permPresign = vi.fn()
      .mockRejectedValueOnce(new Error('temporary offline'))
      .mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }))
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/fresh.mp4',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    const permDeps = {
      maker: permMaker,
      deviceId: 'presign-404-dev',
      stream: true,
      videoCompat: 'mp4' as const,
      openLink: vi.fn(async () => undefined),
      presignGet: permPresign,
    };
    await expect(exportRemoteFile(permDeps, '/repo', 'clip.webm', 9)).rejects.toThrow('temporary offline');
    const fresh = await exportRemoteFile(permDeps, '/repo', 'clip.webm', 9);
    expect(fresh.url).toBe('https://cdn.example/fresh.mp4');
    expect(permRead).toHaveBeenCalledTimes(2);
    expect(permRead.mock.calls[1]?.[4]).toMatchObject({ skipCache: true });
  });

  it('retains cached ossKey after presignGet succeeds so expired URLs refresh without re-uploading', async () => {
    const readBytes = vi
      .fn()
      .mockResolvedValueOnce({
        ossKey: 'oss/retained-key',
        mimeType: 'video/mp4',
        size: 120_000,
      })
      .mockResolvedValueOnce({
        ossKey: 'oss/forced-new-key',
        mimeType: 'video/mp4',
        size: 120_000,
      });
    const maker = { fileBrowser: { readBytes, cacheScope: 'refresh-scope' } } as any;
    const presignGet = vi
      .fn()
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/v1.mp4',
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      })
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/v2.mp4',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/v3.mp4',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    const baseDeps = {
      maker,
      deviceId: 'refresh-dev',
      stream: true,
      videoCompat: 'mp4' as const,
      openLink: vi.fn(async () => undefined),
      presignGet,
    };

    const first = await exportRemoteFile(baseDeps, '/repo', 'clip.webm', 15);
    expect(first.url).toBe('https://cdn.example/v1.mp4');
    expect(readBytes).toHaveBeenCalledTimes(1);

    const refreshed = await exportRemoteFile(baseDeps, '/repo', 'clip.webm', 15);
    expect(refreshed.url).toBe('https://cdn.example/v2.mp4');
    expect(readBytes).toHaveBeenCalledTimes(1);
    expect(presignGet).toHaveBeenNthCalledWith(2, 'oss/retained-key');

    const forced = await exportRemoteFile({ ...baseDeps, skipCache: true }, '/repo', 'clip.webm', 15);
    expect(forced.url).toBe('https://cdn.example/v3.mp4');
    expect(readBytes).toHaveBeenCalledTimes(2);
    expect(readBytes.mock.calls[1]?.[4]).toMatchObject({ skipCache: true });
  });

  it('streams cached local Agent-Net audio over loopback HTTP for stream previews while keeping downloads as file URIs', async () => {
    fileBrowserCacheTesting.exportUploadMemory.clear();
    fileBrowserCacheTesting.exportUrlMemory.clear();
    const maker = createMobileMakerTransport({ deviceId: 'audio-local-receipt', invoke: vi.fn() });
    vi.spyOn(maker.fileBrowser, 'readBytes').mockResolvedValue({
      ossKey: 'agent-net/audio',
      size: 8192,
      mimeType: 'application/octet-stream',
    });
    const releaseCache = vi.fn();
    const presignGet = vi.fn(async () => localAgentNetMediaReceipt({
      getUrl: 'file:///cache/agent-net/voice.flac',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      protectLocalFile: () => releaseCache,
    }));
    const loopbackUrl = `http://127.0.0.1:41237/${'d'.repeat(43)}`;
    let open = true;
    let releaseProtected: (() => void) | null | undefined;
    const close = vi.fn(async () => {
      open = false;
      releaseProtected?.();
    });
    const openLocalAudioStream = vi.fn(async (options) => {
      releaseProtected = options.protectLocalFile?.();
      return { url: loopbackUrl, size: 8192, isOpen: () => open, close };
    });

    const preview = await exportRemoteFile({
      maker,
      deviceId: 'audio-local-receipt',
      stream: true,
      openLink: vi.fn(async () => undefined),
      presignGet,
      openLocalAudioStream,
    }, '/repo', 'voice.flac', 42);
    expect(preview.url).toBe(loopbackUrl);
    expect(preview.mimeType).toBe('audio/flac');
    expect(preview.isAvailable?.()).toBe(true);
    const release = preview.protectLocalFile?.();
    release?.();
    expect(close).toHaveBeenCalledOnce();
    expect(releaseCache).toHaveBeenCalledOnce();

    const download = await exportRemoteFile({
      maker,
      deviceId: 'audio-local-receipt',
      stream: false,
      openLink: vi.fn(async () => undefined),
      presignGet,
      openLocalAudioStream,
    }, '/repo', 'voice.flac', 42);
    expect(download.url).toBe('file:///cache/agent-net/voice.flac');
    expect(openLocalAudioStream).toHaveBeenCalledTimes(1);
  });
});
