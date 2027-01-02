import { beforeAll, describe, expect, it, vi } from 'vitest';

import { endRemoteAccess } from '@cindy/maker-shared/remote-access-scope';
import { i18n } from '@/i18n';
import { localTextPages } from '@/session/textPreviewPages';
import {
  adaptTextFilePreviewResult,
  fetchRemoteAbsFileToMedia,
  fetchRemoteAbsFileToUrl,
  fetchRemoteAbsFileOnce,
  readRemoteTextFilePreview,
  type RemoteAbsFileFetchDeps,
} from '@/session/remoteAbsFileFetch';
import type { RemoteTextFilePreviewResult } from '@/device-link/mobileMakerTransport';
import { clearPeerMedia, recordPeerMedia } from '@/device-link/peerFileRegistry';
const textIO = vi.hoisted(() => ({ size: 5, text: 'hello', read: vi.fn(), whole: vi.fn(), close: vi.fn() }));
vi.mock('expo-file-system', () => ({ FileMode: { ReadOnly: 'r' } }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({
  withDownloadedRemoteMediaFile: async (_url: string, _mime: string, _max: number, read: (file: unknown) => unknown) => {
    textIO.read();
    return read({
      size: textIO.size, text: async () => { textIO.whole(); return textIO.text; },
      open: () => ({ readBytes: async (length: number) => new Uint8Array(length).fill(97), close: textIO.close }),
    });
  },
}));

describe('large text preview', () => {
  const setup = () => {
    const { deps, fetchRemoteMedia, presignGet } = makeDeps();
    const readPreview = vi.fn<() => Promise<RemoteTextFilePreviewResult>>(async () => ({ success: true, transferRequired: true, size: 5 }));
    const deleteOssObject = vi.fn();
    textIO.size = 5; textIO.text = 'hello'; textIO.read.mockClear(); textIO.whole.mockClear(); textIO.close.mockClear();
    fetchRemoteMedia.mockResolvedValue({ ossKey: 'oss/text', size: 5, mimeType: 'text/plain' });
    return { deps: { ...deps, readPreview, deleteOssObject, isCurrent: () => true }, fetchRemoteMedia, presignGet, readPreview, deleteOssObject };
  };
  it.each([false, true])('reads and cleans transferred text, legacy error=%s', async legacy => {
    const h = setup();
    if (legacy) h.readPreview.mockRejectedValue(Object.assign(new Error('too large'), { code: 'PAYLOAD_TOO_LARGE' }));
    expect(await readRemoteTextFilePreview(h.deps, '/tmp/text.txt')).toEqual({ success: true, data: 'hello', size: 5 });
    const fileUrl = new URL(h.fetchRemoteMedia.mock.calls[0][0]);
    expect(fileUrl.searchParams.get('maxBytes')).toBe(legacy ? null : '5');
    expect(h.deleteOssObject).toHaveBeenCalledExactlyOnceWith('oss/text');
  });
  it('uses a bounded local page when the desktop declines an oversized inline read', async () => {
    const h = setup();
    const size = 10 * 1024 * 1024 + 1;
    textIO.size = size;
    h.readPreview.mockResolvedValue({ success: false, reason: 'oversize', size, limitMb: 10 });
    h.fetchRemoteMedia.mockResolvedValue({ ossKey: 'oss/large', size, mimeType: 'text/plain' });
    const value = await readRemoteTextFilePreview(h.deps, '/report.txt', new AbortController().signal);
    expect(value.success).toBe(true);
    expect(value.data).toHaveLength(65536);
    expect(value[localTextPages]?.count).toBeGreaterThan(1);
    expect(textIO.whole).not.toHaveBeenCalled();
    expect(textIO.close).toHaveBeenCalledOnce();
    expect(h.deleteOssObject).toHaveBeenCalledExactlyOnceWith('oss/large');
    expect(h.fetchRemoteMedia.mock.calls[0][0]).toContain('maxBytes=' + size);
  });
  it.each(['forbidden', 'not_found', 'read_failed'] as const)('does not transfer after host returns %s', async reason => {
    const h = setup();
    const result = { success: false, reason, size: 12 };
    h.readPreview.mockResolvedValue(result);
    expect(await readRemoteTextFilePreview(h.deps, '/tmp/text.txt')).toBe(result);
    expect(h.fetchRemoteMedia).not.toHaveBeenCalled();
  });
  it('keeps small text inline and does not retry connection failures as file reads', async () => {
    const h = setup();
    h.readPreview.mockResolvedValue({ success: true, data: '', size: 0 });
    expect(await readRemoteTextFilePreview(h.deps, '/tmp/text.txt')).toMatchObject({ data: '' });
    h.readPreview.mockRejectedValue(new Error('offline'));
    await expect(readRemoteTextFilePreview(h.deps, '/tmp/text.txt')).rejects.toThrow('offline');
    expect(h.fetchRemoteMedia).not.toHaveBeenCalled();
  });
  it('stops before transferring when cancelled during the RPC', async () => {
    const h = setup();
    const abort = new AbortController();
    h.readPreview.mockImplementation(async () => { abort.abort(); return { success: true, transferRequired: true, size: 5 }; });
    await expect(readRemoteTextFilePreview(h.deps, '/tmp/text.txt', abort.signal)).rejects.toThrow('PREVIEW_CANCELLED');
    expect(h.fetchRemoteMedia).not.toHaveBeenCalled();
  });
  it('cleans an uploaded object even when presigning fails', async () => {
    const h = setup();
    h.presignGet.mockRejectedValue(new Error('offline'));
    await expect(readRemoteTextFilePreview(h.deps, '/tmp/text.txt')).rejects.toThrow('offline');
    expect(h.deleteOssObject).toHaveBeenCalledExactlyOnceWith('oss/text');
  });
  it('rejects truncated data and releases the direct transfer staging file', async () => {
    const h = setup();
    const media = { ossKey: '', size: 6, mimeType: 'text/plain' };
    const dispose = vi.fn();
    recordPeerMedia(media, 'file:///text-staged', dispose);
    h.fetchRemoteMedia.mockResolvedValue(media);
    await expect(readRemoteTextFilePreview(h.deps, '/tmp/text.txt')).rejects.toThrow('PREVIEW_CHANGED');
    expect(dispose).toHaveBeenCalledOnce();
  });
});

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function makeDeps(overrides: Partial<{
  ossKey: string;
  getUrl: string;
  expiresAt: string;
}> = {}) {
  const fetchRemoteMedia = vi.fn<RemoteAbsFileFetchDeps['maker']['fetchRemoteMedia']>(async () => ({
    ossKey: overrides.ossKey ?? 'oss/abc',
    mimeType: 'image/png',
    size: 1234,
  }));
  const presignGet = vi.fn(async () => ({
    getUrl: overrides.getUrl ?? 'https://oss.example/get/abc',
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  }));
  const openLink = vi.fn(async () => undefined);
  const deps: RemoteAbsFileFetchDeps = {
    maker: { fetchRemoteMedia },
    deviceId: `dev-${Math.random().toString(36).slice(2)}`,
    openLink,
    presignGet,
  };
  return { deps, fetchRemoteMedia, presignGet, openLink };
}

describe.each([
  ['a streamed preview', (deps: RemoteAbsFileFetchDeps, path: string) => fetchRemoteAbsFileToMedia(deps, path)],
  ['a downloaded preview', (deps: RemoteAbsFileFetchDeps, path: string) => fetchRemoteAbsFileOnce(deps, path)],
] as const)('retrying the download address of %s', (_name, fetch) => {
  it.each([
    ['another computer is closed', 'another-computer', 2],
    ['this computer is closed', 'this-computer', 1],
  ] as const)('decides by the computer that owns the file when %s', async (_case, closed, attempts) => {
    vi.useFakeTimers();
    try {
      const { deps, presignGet } = makeDeps();
      presignGet.mockImplementationOnce(async () => {
        setTimeout(() => endRemoteAccess(closed), 100);
        throw new Error('NETWORK_UNAVAILABLE');
      });
      const result = fetch({ ...deps, deviceId: 'this-computer' }, `/tmp/${closed}.png`).then(() => 'ready', (error: Error) => error.message);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await result).toBe(attempts === 2 ? 'ready' : 'NETWORK_UNAVAILABLE');
      expect(presignGet).toHaveBeenCalledTimes(attempts);
    } finally { vi.useRealTimers(); }
  });
});

describe('fetchRemoteAbsFileToUrl', () => {
  it.each([true, false])('reclaims the cloud object only after a local copy is available: %s', async (downloaded) => {
    const { deps } = makeDeps();
    const local = { ossKey: '', size: 3, mimeType: 'image/png' };
    const uri = 'file:///cached-absolute.png';
    const dispose = vi.fn();
    recordPeerMedia(local, uri, dispose);
    const deleteOssObject = vi.fn();
    const cacheDownload = vi.fn(async () => {
      expect(deleteOssObject).not.toHaveBeenCalled();
      return downloaded ? local : null;
    });
    deps.maker.fetchRemoteMedia = vi.fn(async () => ({
      ...local, ossKey: 'absolute/cloud-key', cacheDownload,
    }));
    try {
      const url = await fetchRemoteAbsFileToUrl({ ...deps, stream: false, deleteOssObject }, '/tmp/shot.png');
      expect(url).toBe(downloaded ? uri : 'https://oss.example/get/abc');
      expect(cacheDownload).toHaveBeenCalledWith('https://oss.example/get/abc');
      expect(deleteOssObject.mock.calls).toEqual(downloaded ? [['absolute/cloud-key']] : []);
      expect(dispose).not.toHaveBeenCalled();
    } finally { clearPeerMedia(); }
  });

  it('does not start a preview file read after cancellation during link setup', async () => {
    const { deps, openLink, fetchRemoteMedia } = makeDeps();
    const controller = new AbortController();
    openLink.mockImplementation(async () => { controller.abort(); });
    await expect(fetchRemoteAbsFileOnce(deps, '/page.html', undefined, undefined, undefined, controller.signal))
      .rejects.toThrow('PREVIEW_CANCELLED');
    expect(fetchRemoteMedia).not.toHaveBeenCalled();
    expect(openLink).toHaveBeenCalledOnce();
  });
  it('revalidates complete files while retaining streaming URLs', async () => {
    for (const first of [true, false]) {
      const { deps, fetchRemoteMedia } = makeDeps();
      await fetchRemoteAbsFileToUrl({ ...deps, stream: first }, '/media.mp4');
      await fetchRemoteAbsFileToUrl({ ...deps, stream: !first }, '/media.mp4');
      await fetchRemoteAbsFileToUrl({ ...deps, stream: first }, '/media.mp4');
      expect(fetchRemoteMedia).toHaveBeenCalledTimes(first ? 2 : 3);
      expect(fetchRemoteMedia.mock.calls.map((call) => ((call as unknown[])[1] as { stream?: boolean }).stream)).toEqual(
        first ? [undefined, false] : [false, undefined, false],
      );
    }
  });
  it('aborts an in-flight fetch once the caller cancels and does not retry', async () => {
    const { deps, fetchRemoteMedia, presignGet } = makeDeps();
    let cancelled = false;
    let seenSignal: AbortSignal | undefined;
    fetchRemoteMedia.mockImplementation(
      (...args: unknown[]) =>
        new Promise((_resolve, reject) => {
          seenSignal = (args[1] as { signal?: AbortSignal } | undefined)?.signal;
          seenSignal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const pending = fetchRemoteAbsFileToUrl(
      { ...deps, stream: false, isCancelled: () => cancelled },
      '/tmp/big.zip',
    );
    await vi.waitFor(() => expect(seenSignal).toBeDefined());
    cancelled = true;
    await expect(pending).rejects.toThrow();
    expect(seenSignal?.aborted).toBe(true);
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(1);
    expect(presignGet).not.toHaveBeenCalled();
  });
  it('走 media:fetch 绝对路径通道并 presign 出下载地址', async () => {
    const { deps, fetchRemoteMedia, presignGet } = makeDeps();
    const url = await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
    expect(url).toBe('https://oss.example/get/abc');
    expect(fetchRemoteMedia).toHaveBeenCalledWith(
      `xdt-file://open?path=${encodeURIComponent('/tmp/shot.png')}`,
      expect.objectContaining({ beforeFetch: expect.any(Function) }),
    );
    expect(presignGet).toHaveBeenCalledWith('oss/abc');
  });

  it('短 TTL 内同 deviceId+absPath 命中缓存,不重复取件', async () => {
    const { deps, fetchRemoteMedia } = makeDeps();
    await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
    await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(1);
  });

  it('超过短 TTL 后重新取件(同路径覆写不吃旧字节的保障)', async () => {
    vi.useFakeTimers({ now: Date.now() });
    try {
      const { deps, fetchRemoteMedia } = makeDeps({
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
      });
      await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
      vi.advanceTimersByTime(61 * 1000);
      await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
      expect(fetchRemoteMedia).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('缓存条目数超上限时按插入序淘汰最旧', async () => {
    const { deps, fetchRemoteMedia } = makeDeps();
    for (let i = 0; i < 65; i += 1) {
      await fetchRemoteAbsFileToUrl(deps, `/tmp/file-${i}.png`);
    }
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(65);
    await fetchRemoteAbsFileToUrl(deps, '/tmp/file-0.png');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(66);
    await fetchRemoteAbsFileToUrl(deps, '/tmp/file-64.png');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(66);
  });

  it('presign 已临期(安全窗内)时重新取件', async () => {
    const { deps, fetchRemoteMedia } = makeDeps({
      expiresAt: new Date(Date.now() + 30 * 1000).toISOString(),
    });
    await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
    await fetchRemoteAbsFileToUrl(deps, '/tmp/shot.png');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(2);
  });

  it('Windows 被控端绝对路径同样按 path 参数编码', async () => {
    const { deps, fetchRemoteMedia } = makeDeps();
    await fetchRemoteAbsFileToUrl(deps, 'C:\\tmp\\shot.png');
    expect(fetchRemoteMedia).toHaveBeenCalledWith(
      `xdt-file://open?path=${encodeURIComponent('C:\\tmp\\shot.png')}`,
      expect.objectContaining({ beforeFetch: expect.any(Function) }),
    );
  });

  it('forwards mediaKind video, videoCompat mp4, reusable true, and reuses ossKey across transient presign failures', async () => {
    const fetchRemoteMedia = vi.fn<RemoteAbsFileFetchDeps['maker']['fetchRemoteMedia']>(async () => ({
      ossKey: 'oss/webm-compat',
      mimeType: 'video/mp4',
      size: 4096,
    }));
    const presignGet = vi.fn()
      .mockRejectedValueOnce(new Error('presign timeout'))
      .mockResolvedValueOnce({
        getUrl: 'https://oss.example/get/webm-compat.mp4',
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });
    const deps: RemoteAbsFileFetchDeps = {
      maker: { fetchRemoteMedia },
      deviceId: `dev-video-${Math.random().toString(36).slice(2)}`,
      openLink: vi.fn(async () => undefined),
      presignGet,
      mediaKind: 'video',
      videoCompat: 'mp4',
    };

    await expect(fetchRemoteAbsFileToMedia(deps, '/tmp/drizzle-cross.webm')).rejects.toThrow('presign timeout');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(1);
    expect(fetchRemoteMedia).toHaveBeenCalledWith(
      `xdt-file://open?path=${encodeURIComponent('/tmp/drizzle-cross.webm')}`,
      expect.objectContaining({
        playback: true,
        reusable: true,
        videoCompat: 'mp4',
      }),
    );

    const media = await fetchRemoteAbsFileToMedia(deps, '/tmp/drizzle-cross.webm');
    expect(media.url).toBe('https://oss.example/get/webm-compat.mp4');
    expect(media.mimeType).toBe('video/mp4');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(1);
    expect(presignGet).toHaveBeenCalledTimes(2);
  });
});

describe('adaptTextFilePreviewResult', () => {
  it('成功回包映射 readFile 同构 ok 结果(纯文本,无 gzip)', () => {
    const res: RemoteTextFilePreviewResult = { success: true, data: 'hello\nworld', size: 11 };
    expect(adaptTextFilePreviewResult('/tmp/a.txt', res)).toEqual({
      ok: true,
      data: { relPath: '/tmp/a.txt', content: 'hello\nworld', size: 11, mtimeMs: 0 },
    });
  });

  it('oversize 映射 OVERSIZE + stat(供「超上限,可下载」占位显示 size)', () => {
    const res: RemoteTextFilePreviewResult = { success: false, reason: 'oversize', size: 99_999_999 };
    expect(adaptTextFilePreviewResult('/tmp/big.log', res)).toEqual({
      ok: false,
      code: 'OVERSIZE',
      stat: { relPath: '/tmp/big.log', type: 'file', size: 99_999_999, mtimeMs: 0 },
    });
  });

  it.each([
    ['not_found', '文件不存在'],
    ['forbidden', '该路径不允许读取'],
  ] as const)('%s 映射 READ_FAILED 与对应文案', (reason, message) => {
    const res: RemoteTextFilePreviewResult = { success: false, reason, size: 0 };
    expect(adaptTextFilePreviewResult('/tmp/a.txt', res)).toEqual({
      ok: false,
      code: 'READ_FAILED',
      message,
    });
  });

  it('read_failed 优先透出被控端 error 文本', () => {
    const res: RemoteTextFilePreviewResult = {
      success: false,
      reason: 'read_failed',
      error: 'EACCES: permission denied',
      size: 0,
    };
    expect(adaptTextFilePreviewResult('/tmp/a.txt', res)).toEqual({
      ok: false,
      code: 'READ_FAILED',
      message: 'EACCES: permission denied',
    });
  });
});

describe('readRemoteTextFilePreview (SSH outside-workdir)', () => {
  const ssh = { sessionId: 'sess-ssh', remoteHostId: 'host-1', workdir: '/home/u/proj' };

  it('skips local readPreview and decodes inline SSH text bytes via media:fetch', async () => {
    const text = '# remote outside note\nhello';
    const raw = Buffer.from(text, 'utf8');
    const readPreview = vi.fn();
    const fetchRemoteMedia = vi.fn().mockResolvedValue({
      ossKey: '',
      mimeType: 'text/markdown',
      size: raw.byteLength,
      inlineBase64: raw.toString('base64'),
    });
    const res = await readRemoteTextFilePreview(
      {
        deviceId: 'host-desktop',
        maker: { fetchRemoteMedia },
        openLink: vi.fn().mockResolvedValue(undefined),
        presignGet: vi.fn(),
        readPreview,
        isCurrent: () => true,
      },
      '/tmp/outside.md',
      new AbortController().signal,
      ssh,
    );
    expect(readPreview).not.toHaveBeenCalled();
    expect(fetchRemoteMedia).toHaveBeenCalledWith(
      expect.stringContaining('sessionId=sess-ssh&remoteHostId=host-1'),
      expect.objectContaining({ stream: false, revalidate: true }),
    );
    expect(res).toEqual({ success: true, data: text, size: raw.byteLength });
  });

  it('maps [MEDIA_SOURCE_MISSING] to not_found and [PERMISSION_DENIED] to forbidden on SSH', async () => {
    const makeBase = (err: Error) => ({
      deviceId: 'host-desktop',
      maker: { fetchRemoteMedia: vi.fn().mockRejectedValue(err) },
      openLink: vi.fn().mockResolvedValue(undefined),
      presignGet: vi.fn(),
      readPreview: vi.fn(),
      isCurrent: () => true,
    });
    expect(
      await readRemoteTextFilePreview(
        makeBase(new Error('[MEDIA_SOURCE_MISSING] not found')),
        '/tmp/missing.md',
        new AbortController().signal,
        ssh,
      ),
    ).toMatchObject({ success: false, reason: 'not_found' });

    expect(
      await readRemoteTextFilePreview(
        makeBase(new Error('[PERMISSION_DENIED] blocked')),
        '/etc/passwd',
        new AbortController().signal,
        ssh,
      ),
    ).toMatchObject({ success: false, reason: 'forbidden' });

    expect(
      await readRemoteTextFilePreview(
        makeBase(new Error('[PERMISSION_DENIED] SSH 媒体取回失败（403）：资源超出取件大小上限')),
        '/tmp/large.md',
        new AbortController().signal,
        ssh,
      ),
    ).toMatchObject({ success: false, reason: 'oversize' });
  });
});

describe('fetchRemoteAbsFileToMedia expired URL refresh vs skipCache', () => {
  it('re-checks desktop reusable cache without skipCache when a signed URL expires, and passes skipCache when forced', async () => {
    const fetchRemoteMedia = vi
      .fn()
      .mockResolvedValueOnce({
        ossKey: 'oss/abs-reusable',
        mimeType: 'video/mp4',
        size: 64_000,
      })
      .mockResolvedValueOnce({
        ossKey: 'oss/abs-reusable',
        mimeType: 'video/mp4',
        size: 64_000,
      })
      .mockResolvedValueOnce({
        ossKey: 'oss/abs-forced',
        mimeType: 'video/mp4',
        size: 64_000,
      });
    const presignGet = vi
      .fn()
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/abs-v1.mp4',
        expiresAt: new Date(Date.now() - 10_000).toISOString(),
      })
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/abs-v2.mp4',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .mockResolvedValueOnce({
        getUrl: 'https://cdn.example/abs-v3.mp4',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    const baseDeps = {
      maker: { fetchRemoteMedia },
      deviceId: 'abs-refresh-dev',
      mediaKind: 'video' as const,
      videoCompat: 'mp4' as const,
      openLink: vi.fn().mockResolvedValue(undefined),
      presignGet,
    };

    const first = await fetchRemoteAbsFileToMedia(baseDeps, '/tmp/abs-refresh.webm');
    expect(first.url).toBe('https://cdn.example/abs-v1.mp4');

    const refreshed = await fetchRemoteAbsFileToMedia(baseDeps, '/tmp/abs-refresh.webm');
    expect(refreshed.url).toBe('https://cdn.example/abs-v2.mp4');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(2);
    expect(fetchRemoteMedia.mock.calls[1]?.[1]).toMatchObject({ reusable: true });
    expect(fetchRemoteMedia.mock.calls[1]?.[1]?.skipCache).toBeUndefined();

    const forced = await fetchRemoteAbsFileToMedia({ ...baseDeps, skipCache: true }, '/tmp/abs-refresh.webm');
    expect(forced.url).toBe('https://cdn.example/abs-v3.mp4');
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(3);
    expect(fetchRemoteMedia.mock.calls[2]?.[1]).toMatchObject({ skipCache: true });
  });

  it('streams pending-upload local Agent-Net audio over loopback HTTP and closes cleanly when cancelled', async () => {
    const { localAgentNetMediaReceipt } = await import('@/device-link/agentNetLocalMediaReceipt');
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: 'agent-net/pending-audio',
      mimeType: 'application/octet-stream',
      size: 16_384,
    }));
    const releaseCache = vi.fn();
    const presignGet = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary presign timeout'))
      .mockResolvedValueOnce(localAgentNetMediaReceipt({
        getUrl: 'file:///cache/agent-net/pending.flac',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        protectLocalFile: () => releaseCache,
      }));
    const loopbackUrl = `http://127.0.0.1:41240/${'g'.repeat(43)}`;
    let open = true;
    let releaseProtected: (() => void) | null | undefined;
    const close = vi.fn(async () => {
      open = false;
      releaseProtected?.();
    });
    const openLocalAudioStream = vi.fn(async (options) => {
      releaseProtected = options.protectLocalFile?.();
      return { url: loopbackUrl, size: 16_384, isOpen: () => open, close };
    });
    const deps = {
      maker: { fetchRemoteMedia },
      deviceId: 'abs-pending-audio',
      mediaKind: 'audio' as const,
      openLink: vi.fn().mockResolvedValue(undefined),
      presignGet,
      openLocalAudioStream,
    };
    const path = '/tmp/pending-audio-retry.flac';
    await expect(fetchRemoteAbsFileToMedia(deps, path)).rejects.toThrow('temporary presign timeout');
    const recovered = await fetchRemoteAbsFileToMedia(deps, path);
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(1);
    expect(recovered.url).toBe(loopbackUrl);
    expect(recovered.mimeType).toBe('audio/flac');
    const release = recovered.protectLocalFile!();
    release();
    expect(close).toHaveBeenCalledOnce();
    expect(releaseCache).toHaveBeenCalledOnce();

    let cancelled = false;
    const closeAborted = vi.fn(async () => undefined);
    const retainAborted = vi.fn(() => { throw new Error('MEDIA_CLOSED'); });
    const abortedDeps = {
      maker: {
        fetchRemoteMedia: vi.fn(async () => ({
          ossKey: 'agent-net/aborted-audio',
          mimeType: 'audio/mpeg',
          size: 4096,
        })),
      },
      deviceId: 'abs-aborted-audio',
      mediaKind: 'audio' as const,
      openLink: vi.fn().mockResolvedValue(undefined),
      isCancelled: () => cancelled,
      presignGet: vi.fn(async () => localAgentNetMediaReceipt({
        getUrl: 'file:///cache/agent-net/aborted.mp3',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        protectLocalFile: () => () => undefined,
      })),
      openLocalAudioStream: vi.fn(async () => {
        cancelled = true;
        return {
          url: `http://127.0.0.1:41241/${'h'.repeat(43)}`,
          size: 4096,
          isOpen: () => false,
          retain: retainAborted,
          close: closeAborted,
        };
      }),
    };
    await expect(fetchRemoteAbsFileToMedia(abortedDeps, '/tmp/aborted-audio.mp3')).rejects.toThrow('已离开页面，导出中止');
    expect(retainAborted).not.toHaveBeenCalled();
    expect(closeAborted).toHaveBeenCalledOnce();
  });
});
