import { describe, expect, it, vi } from "vitest";
import { localAgentNetMediaReceipt } from '@/device-link/agentNetLocalMediaReceipt';
import { createRemoteMediaResolveQueue } from '@/session/remoteMediaResolveQueue';
import {
  cacheInlineRemoteMedia,
  canPreviewResolvedRemoteMedia,
  formatRemoteMediaSize,
  mediaLoadFailureKey,
  isDesktopLocalMediaUrl,
  isDirectPreviewableMediaUrl,
  isResolvedRemoteMediaFresh,
  localCopyResolvedMedia,
  REMOTE_MEDIA_NEVER_EXPIRES,
  resolveMobileRemoteMedia,
  type MobileRemoteMediaResolverDeps,
} from "@/session/remoteMedia";

describe("mobile remote media", () => {
  it('plays a local file-channel stream without copying the whole video or presigning', async () => {
    const { recordPeerMediaPlayback } = await import('@/device-link/peerFileRegistry');
    const fetched = { ossKey: '', size: 2_000_000, mimeType: 'video/mp4' };
    let available = true;
    const close = vi.fn(async () => { available = false; });
    recordPeerMediaPlayback(fetched, { url: 'http://127.0.0.1:10000/opaque', isOpen: () => available, close });
    const retainLocalVideo = vi.fn(), presignGet = vi.fn(), fetchRemoteMedia = vi.fn(async () => fetched);
    const result = await resolveMobileRemoteMedia({ kind: 'video', url: 'xdt-file://open?path=/movie.mp4' },
      { fetchRemoteMedia, retainLocalVideo, presignGet });
    expect(result.url).toBe('http://127.0.0.1:10000/opaque');
    expect(fetchRemoteMedia).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ playback: true }));
    expect(retainLocalVideo).not.toHaveBeenCalled(); expect(presignGet).not.toHaveBeenCalled();
    expect(isResolvedRemoteMediaFresh(result)).toBe(true);
    const releaseA = result.protectLocalFile!(), releaseB = result.protectLocalFile!();
    releaseA(); releaseA(); result.closeUnusedStream!(); expect(close).not.toHaveBeenCalled();
    releaseB(); expect(close).toHaveBeenCalledOnce();
    expect(isResolvedRemoteMediaFresh(result)).toBe(false);
  });
  it.each([false, true])('retains a peer original image, with URL fallback on copy failure (%s)', async (fails) => {
    const { recordPeerMedia } = await import('@/device-link/peerFileRegistry');
    const staged = { ossKey: '', mimeType: 'image/png', size: 100_000 };
    const dispose = vi.fn();
    recordPeerMedia(staged, 'file:///staging/original.png', dispose);
    const fetchRemoteMedia = vi.fn(async (_url, opts) => opts?.stream === false
      ? staged : { ...staged, ossKey: 'oss/original' });
    const presignGet = vi.fn(async () => ({ getUrl: 'https://oss/original', expiresAt: '2099-01-01T00:00:00Z' }));
    const retainLocalImage = vi.fn(async (media: import('@/session/remoteMedia').MobileResolvedRemoteMedia) => {
      expect(dispose).not.toHaveBeenCalled();
      if (fails) throw new Error('disk full');
      return { ...media, url: 'file:///retained/original.png', expiresAt: REMOTE_MEDIA_NEVER_EXPIRES };
    });
    const result = await resolveMobileRemoteMedia({ kind: 'image', url: 'xdt-file://open?path=/original.png' }, {
      fetchRemoteMedia, presignGet, retainLocalImage,
    });
    expect(result.url).toBe(fails ? 'https://oss/original' : 'file:///retained/original.png');
    expect(fetchRemoteMedia).toHaveBeenNthCalledWith(1, expect.any(String), expect.objectContaining({ stream: false }));
    expect(fetchRemoteMedia).toHaveBeenCalledTimes(fails ? 2 : 1);
    expect(presignGet).toHaveBeenCalledTimes(fails ? 1 : 0);
    expect(retainLocalImage).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('keeps inline thumbnails and reuses an existing cloud URL if retaining its copy fails', async () => {
    const { recordPeerMedia } = await import('@/device-link/peerFileRegistry');
    const retainLocalImage = vi.fn(async () => { throw new Error('disk full'); });
    const presignGet = vi.fn(async () => ({ getUrl: 'https://oss/original', expiresAt: '2099-01-01T00:00:00Z' }));
    const media = { kind: 'image' as const, url: 'xdt-file://open?path=/original.png' };
    const thumbnailFetch = vi.fn(async () => ({ ossKey: '', size: 3, mimeType: 'image/png', inlineBase64: 'YWJj' }));
    const thumbnail = await resolveMobileRemoteMedia(media, { fetchRemoteMedia: thumbnailFetch, presignGet, retainLocalImage }, { thumbnail: true });
    expect(thumbnail.url).toBe('data:image/png;base64,YWJj');
    expect(thumbnailFetch).toHaveBeenCalledWith(media.url, { thumbnail: true });
    expect(retainLocalImage).not.toHaveBeenCalled();
    const staged = { ossKey: '', size: 100_000, mimeType: 'image/png' };
    const dispose = vi.fn();
    recordPeerMedia(staged, 'file:///staging/cloud.png', dispose);
    const fetchRemoteMedia = vi.fn(async () => ({ ...staged, ossKey: 'oss/original', cacheDownload: async () => staged }));
    const result = await resolveMobileRemoteMedia(media, { fetchRemoteMedia, presignGet, retainLocalImage });
    expect(result).toMatchObject({ url: 'https://oss/original', ossKey: 'oss/original' });
    expect(fetchRemoteMedia).toHaveBeenCalledOnce();
    expect(presignGet).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('accepts only native-owned local media receipts and preserves the file protection lease', async () => {
    const protectLocalFile = vi.fn(() => () => undefined);
    const native = localAgentNetMediaReceipt({ getUrl: 'file:///cache/authenticated.mp4', expiresAt: '2099-01-01T00:00:00Z', protectLocalFile });
    const fetched = { ossKey: 'agent-net-v3/unit-fixture', mimeType: 'video/mp4', size: 3 };
    const fetchRemoteMedia = vi.fn(async () => fetched);
    const result = await resolveMobileRemoteMedia({ kind: 'video', url: 'xdt-file://open?path=/host/movie.mp4' }, {
      fetchRemoteMedia, presignGet: async () => native,
    });
    expect(result.url).toBe(native.getUrl);
    expect(result.protectLocalFile).toBe(protectLocalFile);
    await expect(resolveMobileRemoteMedia({ kind: 'video', url: 'xdt-file://open?path=/host/another.mp4' }, {
      fetchRemoteMedia, presignGet: async () => ({ ...native }),
    })).rejects.toThrow();
  });
  it.each([false, true])('owns peer video playback beyond its staging lifetime (copy fails=%s)', async (fails) => {
    const { recordPeerMedia } = await import('@/device-link/peerFileRegistry');
    const staged = { ossKey: '', mimeType: 'video/mp4', size: 3 };
    const dispose = vi.fn();
    recordPeerMedia(staged, 'file:///staging/clip.mp4', dispose);
    const fetchRemoteMedia = vi.fn(async () => staged);
    const retainLocalVideo = vi.fn(async (media: import('@/session/remoteMedia').MobileResolvedRemoteMedia) => {
      expect(dispose).not.toHaveBeenCalled();
      if (fails) throw new Error('disk full');
      return { ...media, url: 'file:///retained/clip.mp4', expiresAt: REMOTE_MEDIA_NEVER_EXPIRES };
    });
    const result = resolveMobileRemoteMedia({ kind: 'video', url: 'xdt-file://open?path=/clip.mp4' }, {
      fetchRemoteMedia, presignGet: vi.fn(), retainLocalVideo,
    });
    if (fails) await expect(result).rejects.toThrow('disk full');
    else await expect(result).resolves.toMatchObject({ url: 'file:///retained/clip.mp4', previewable: true });
    expect(fetchRemoteMedia).toHaveBeenCalledWith('xdt-file://open?path=/clip.mp4', expect.objectContaining({ stream: false, revalidate: true }));
    expect(dispose).toHaveBeenCalledOnce();
  });
  it('retains a background fallback and releases its staging copy and cloud object', async () => {
    const { recordPeerMedia } = await import('@/device-link/peerFileRegistry');
    const local = { ossKey: '', mimeType: 'application/pdf', size: 3 };
    const dispose = vi.fn();
    recordPeerMedia(local, 'file:///background/pdf', dispose);
    let retain!: NonNullable<import('@/session/remoteMedia').MobileRemoteMediaFetchOptions['retainBackground']>;
    const discardBackgroundOssKey = vi.fn();
    await resolveMobileRemoteMedia({ kind: 'file', url: 'xdt-file://open?path=/a.pdf' }, {
      fetchRemoteMedia: async (_url, options) => {
        retain = options!.retainBackground!;
        return { ...local, inlineBase64: 'YWJj' };
      },
      presignGet: async () => ({ getUrl: 'https://oss/new', expiresAt: '2099-01-01T00:00:00Z' }),
    }, { stream: false, discardBackgroundOssKey });
    const cacheDownload = vi.fn(async () => local);
    await retain({ ...local, ossKey: 'oss/new', cacheDownload });
    expect(cacheDownload).toHaveBeenCalledWith('https://oss/new');
    expect(dispose).toHaveBeenCalledOnce();
    expect(discardBackgroundOssKey).toHaveBeenCalledWith('oss/new');
  });
  it('returns a completed fallback copy while preserving ownership of the OSS object', async () => {
    const { recordPeerMedia, releasePeerMedia } = await import('@/device-link/peerFileRegistry');
    const local = { ossKey: '', mimeType: 'application/pdf', size: 3 };
    recordPeerMedia(local, 'file:///cached/pdf', () => {});
    const cacheDownload = vi.fn(async () => local);
    const onOssKey = vi.fn();
    try {
      const result = await resolveMobileRemoteMedia({ kind: 'file', url: 'xdt-file://open?path=/a.pdf' }, {
        fetchRemoteMedia: async () => ({ ossKey: 'oss/file', size: 3, mimeType: local.mimeType, cacheDownload }),
        presignGet: async () => ({ getUrl: 'https://oss/file', expiresAt: '2099-01-01T00:00:00Z' }),
      }, { stream: false, onOssKey });
      expect(result).toMatchObject({ url: 'file:///cached/pdf', ossKey: 'oss/file' });
      expect(cacheDownload).toHaveBeenCalledWith('https://oss/file');
      expect(onOssKey).toHaveBeenCalledExactlyOnceWith('oss/file');
    } finally { releasePeerMedia('file:///cached/pdf'); }
  });
  it.each([false, true])('reads a retained sent image offline (thumbnail=%s), with forced repair bypass', async (thumbnail) => {
    const findLocalImage = vi.fn(async () => ({ uri: 'file:///doc/sent.png', size: 100, mimeType: 'image/png' }));
    const fetchRemoteMedia = vi.fn(async () => { throw new Error('NOT_CONNECTED'); });
    const presignGet = vi.fn();
    const media = { kind: 'image' as const, url: `cindy-media://blobs/${'a'.repeat(64)}.png` };
    const deps = { findLocalImage, fetchRemoteMedia, presignGet };
    await expect(resolveMobileRemoteMedia(media, deps, { thumbnail })).resolves.toMatchObject({
      url: 'file:///doc/sent.png', size: 100, ossKey: '', expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
    });
    expect(fetchRemoteMedia).not.toHaveBeenCalled();
    expect(presignGet).not.toHaveBeenCalled();
    await expect(resolveMobileRemoteMedia(media, deps, { skipCache: true })).rejects.toThrow('NOT_CONNECTED');
    expect(findLocalImage).toHaveBeenCalledOnce();
    findLocalImage.mockRejectedValueOnce(new Error('unreadable local file'));
    await expect(resolveMobileRemoteMedia(media, deps)).rejects.toThrow('NOT_CONNECTED');
  });

  it.each(['DEVICE_OFFLINE', 'NOT_CONNECTED', 'DEVICE_LINK_NOT_CONNECTED', 'PEER_OFFLINE'])(
    'recognizes the structured %s code even when its message has no code', (code) => {
      expect(mediaLoadFailureKey(Object.assign(new Error('remote device is unavailable'), { code }))).toBe('message.lightbox.deviceOffline');
      expect(mediaLoadFailureKey({ code, message: 'unavailable' })).toBe('message.lightbox.deviceOffline');
    },
  );
  it('does not misclassify permission, timeout or configuration errors as offline', () => {
    for (const code of ['REMOTE_DISABLED', 'PERMISSION_DENIED', 'TIMEOUT', 'VERSION_MISMATCH']) {
      expect(mediaLoadFailureKey(Object.assign(new Error('request failed'), { code }))).toBe('message.lightbox.loadFailed');
    }
    expect(mediaLoadFailureKey({ code: 'MEDIA_SOURCE_MISSING' })).toBe('message.lightbox.sourceMissing');
    expect(mediaLoadFailureKey(new Error('[NOT_CONNECTED] relay closed'))).toBe('message.lightbox.deviceOffline');
  });
  it('classifies stable failure codes without exposing paths or assuming every failure is a missing file', () => {
    expect(mediaLoadFailureKey(new Error('[MEDIA_SOURCE_MISSING] missing'))).toBe('message.lightbox.sourceMissing');
    expect(mediaLoadFailureKey(new Error('[DEVICE_LINK_NOT_CONNECTED]'))).toBe('message.lightbox.deviceOffline');
    expect(mediaLoadFailureKey(new Error('ENOENT /private/user.png'))).toBe('message.lightbox.loadFailed');
    expect(mediaLoadFailureKey(new Error('timeout'))).toBe('message.lightbox.loadFailed');
  });
  it('classifies the remote media Agent-Net failure from the transported error message', () => {
    expect(mediaLoadFailureKey(new Error('media:fetch IPC_ERROR: AGENT_NET_MEDIA_PEER_UNAVAILABLE')))
      .toBe('message.lightbox.agentNetUnavailable');
    const failure = { code: 'AGENT_NET_MEDIA_PEER_UNAVAILABLE' };
    expect(mediaLoadFailureKey(failure)).toBe('message.lightbox.agentNetUnavailable');
    expect(mediaLoadFailureKey(failure, 'thumbnail')).toBe('message.lightbox.checkAgentNet');
    expect(mediaLoadFailureKey({ code: 'MEDIA_SOURCE_MISSING' }, 'thumbnail')).toBe('message.lightbox.sourceMissing');
    expect(mediaLoadFailureKey(new Error('AGENT_NET_MEDIA_PEER_UNAVAILABLE_SUFFIX')))
      .toBe('message.lightbox.loadFailed');
  });
  it("accepts inline audio and video data URLs for the media player", () => {
    expect(isDirectPreviewableMediaUrl("https://example.com/a.mp4")).toBe(true);
    expect(isDirectPreviewableMediaUrl("data:image/png;base64,aaa")).toBe(true);
    expect(isDirectPreviewableMediaUrl("data:audio/mpeg;base64,aaa")).toBe(true);
    expect(isDirectPreviewableMediaUrl("data:video/mp4;base64,aaa")).toBe(true);
    expect(isDirectPreviewableMediaUrl("data:text/plain;base64,aaa")).toBe(false);
  });

  it("recognizes desktop-local media schemes only", () => {
    expect(isDesktopLocalMediaUrl("xdt-image://cache/a.png")).toBe(true);
    expect(isDesktopLocalMediaUrl("xdt-video://cache/a.mp4")).toBe(true);
    expect(isDesktopLocalMediaUrl("xdt-audio://cache/a.mp3")).toBe(true);
    expect(isDesktopLocalMediaUrl("xdt-file://m?path=/tmp/a.pdf")).toBe(true);
    expect(isDesktopLocalMediaUrl("https://example.com/a.png")).toBe(false);
    expect(isDesktopLocalMediaUrl("xdt-model://asset.glb")).toBe(false);
  });

  it("resolves desktop media through device-link fetch plus server presign-get", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "cindy/device-link/user-1/a.png",
      mimeType: "image/png",
      size: 2048,
    }));
    const presignGet = vi.fn(async () => ({
      getUrl: "https://oss.example/a.png?signature=1",
      expiresAt: "2026-06-16T10:05:00.000Z",
    }));

    await expect(
      resolveMobileRemoteMedia(
        {
          kind: "image",
          url: "xdt-image://cache/a.png",
        },
        { fetchRemoteMedia, presignGet },
      ),
    ).resolves.toEqual({
      url: "https://oss.example/a.png?signature=1",
      ossKey: "cindy/device-link/user-1/a.png",
      mimeType: "image/png",
      size: 2048,
      expiresAt: "2026-06-16T10:05:00.000Z",
      previewable: true,
    });
    expect(fetchRemoteMedia).toHaveBeenCalledWith(
      "xdt-image://cache/a.png",
      undefined,
    );
    expect(presignGet).toHaveBeenCalledWith("cindy/device-link/user-1/a.png");
  });

  it("resolves a plugin file for export without treating it as a picture", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({ ossKey: "files/report.pdf", mimeType: "application/pdf", size: 100 }));
    const presignGet = vi.fn(async () => ({ getUrl: "https://oss.example/report.pdf", expiresAt: "2026-10-01T00:00:00Z" }));
    const result = await resolveMobileRemoteMedia({ kind: "file", url: "xdt-file://open?path=%2Ftmp%2Freport.pdf" }, { fetchRemoteMedia, presignGet });
    expect(result).toMatchObject({ previewable: false, mimeType: "application/pdf", url: "https://oss.example/report.pdf" });
    expect(fetchRemoteMedia).toHaveBeenCalledWith("xdt-file://open?path=%2Ftmp%2Freport.pdf", undefined);
  });

  it("hands the ossKey to onOssKey before presign, so a presign failure is still recoverable", async () => {
    const order: string[] = [];
    const fetchRemoteMedia = vi.fn(async () => {
      order.push("upload");
      return {
        ossKey: "cindy/device-link/user-1/a.png",
        mimeType: "image/png",
        size: 2048,
      };
    });
    const presignGet = vi.fn(async () => {
      order.push("presign");
      throw new Error("relay down");
    });
    const seen: string[] = [];

    await expect(
      resolveMobileRemoteMedia(
        { kind: "image", url: "xdt-image://cache/a.png" },
        { fetchRemoteMedia, presignGet },
        {
          onOssKey: (key) => {
            order.push("onOssKey");
            seen.push(key);
          },
        },
      ),
    ).rejects.toThrow("relay down");

    expect(seen).toEqual(["cindy/device-link/user-1/a.png"]);
    expect(order).toEqual(["upload", "onOssKey", "presign"]);
  });

  it("accepts a zero-byte file and hands out its OSS key before presign", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "cindy/device-link/user-1/empty.css",
      mimeType: "text/css",
      size: 0,
    }));
    const seen: string[] = [];

    await expect(
      resolveMobileRemoteMedia(
        { kind: "image", url: "xdt-image://cache/empty.css" },
        {
          fetchRemoteMedia,
          presignGet: vi.fn(async () => ({
            getUrl: "https://example.com/empty",
            expiresAt: "2099-01-01T00:00:00Z",
          })),
        },
        { onOssKey: (key) => seen.push(key) },
      ),
    ).resolves.toMatchObject({ size: 0, url: "https://example.com/empty" });

    expect(seen).toEqual(["cindy/device-link/user-1/empty.css"]);
  });

  it("does not call onOssKey when there is no object at all (empty key)", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "",
      mimeType: "text/css",
      size: 0,
    }));
    const onOssKey = vi.fn();
    await expect(
      resolveMobileRemoteMedia(
        { kind: "image", url: "xdt-image://cache/x.css" },
        { fetchRemoteMedia, presignGet: vi.fn() },
        { onOssKey },
      ),
    ).rejects.toThrow();
    expect(onOssKey).not.toHaveBeenCalled();
  });

  it("does not call onOssKey for inline results (no OSS object to reclaim)", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "",
      mimeType: "image/webp",
      size: 5,
      inlineBase64: "aGVsbG8=",
    }));
    const onOssKey = vi.fn();

    await resolveMobileRemoteMedia(
      { kind: "image", url: "xdt-image://cache/a.png" },
      { fetchRemoteMedia, presignGet: vi.fn() },
      { thumbnail: true, onOssKey },
    );
    expect(onOssKey).not.toHaveBeenCalled();
  });

  it("returns inline thumbnail bytes as a data uri without touching presign", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "",
      mimeType: "image/webp",
      size: 5,
      inlineBase64: "aGVsbG8=",
    }));
    const presignGet = vi.fn();

    await expect(
      resolveMobileRemoteMedia(
        {
          kind: "image",
          url: "xdt-image://cache/a.png",
        },
        { fetchRemoteMedia, presignGet },
        { thumbnail: true },
      ),
    ).resolves.toMatchObject({
      url: "data:image/webp;base64,aGVsbG8=",
      ossKey: "",
      mimeType: "image/webp",
      size: 5,
      previewable: true,
      inlineBase64: "aGVsbG8=",
    });
    expect(fetchRemoteMedia).toHaveBeenCalledWith("xdt-image://cache/a.png", {
      thumbnail: true,
    });
    expect(presignGet).not.toHaveBeenCalled();
  });

  it.each([
    ["audio", "audio/mpeg"],
    ["video", "video/mp4"],
  ] as const)("turns inline %s bytes into a player-accepted data URL", async (kind, mimeType) => {
    const inlineBase64 = "aGVsbG8=";
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "",
      mimeType,
      size: 5,
      inlineBase64,
    }));
    const presignGet = vi.fn();
    const resolved = await resolveMobileRemoteMedia(
      { kind, url: `cindy-media://blobs/${"a".repeat(64)}.bin` },
      { fetchRemoteMedia, presignGet },
    );
    expect(resolved.url).toBe(`data:${mimeType};base64,${inlineBase64}`);
    expect(isDirectPreviewableMediaUrl(resolved.url)).toBe(true);
    expect(resolved.previewable).toBe(true);
    expect(presignGet).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "audio", mimeType: "audio/wav", diskHit: true },
    { kind: "image", mimeType: "image/webp", diskHit: true },
    { kind: "image", mimeType: "image/webp", diskHit: false },
  ] as const)("keeps a usable inline $kind URL after cache handling (hit=$diskHit)", async ({ kind, mimeType, diskHit }) => {
    const inlineBase64 = "UklGRg==";
    const resolved = await resolveMobileRemoteMedia(
      { kind, url: `cindy-media://blobs/${"a".repeat(64)}.bin` },
      { fetchRemoteMedia: async () => ({ ossKey: "", mimeType, size: 4, inlineBase64 }), presignGet: vi.fn() },
      kind === "image" ? { thumbnail: true } : undefined,
    );
    const fileUri = "file:///cache/delivered-media";
    const diskCache = {
      storeBytes: vi.fn(async () => diskHit),
      lookup: vi.fn(async () => diskHit ? { uri: fileUri, mimeType, size: 4 } : null),
    };
    const output = await cacheInlineRemoteMedia(kind, resolved, diskCache, "source-key");

    expect(output.url).toBe(kind === "image" && diskHit ? fileUri : `data:${mimeType};base64,${inlineBase64}`);
    expect(output.previewable).toBe(true);
    if (kind === "audio") {
      expect(diskCache.storeBytes).not.toHaveBeenCalled();
      expect(diskCache.lookup).not.toHaveBeenCalled();
    } else {
      expect(diskCache.storeBytes).toHaveBeenCalledExactlyOnceWith("source-key", inlineBase64, mimeType);
      expect(output).not.toHaveProperty("inlineBase64");
    }
  });

  it("falls back to the presign path when an old desktop ignores the thumbnail flag", async () => {
    const fetchRemoteMedia = vi.fn(async () => ({
      ossKey: "cindy/device-link/user-1/a.png",
      mimeType: "image/png",
      size: 2048,
    }));
    const presignGet = vi.fn(async () => ({
      getUrl: "https://oss.example/a.png?signature=1",
      expiresAt: "2026-06-16T10:05:00.000Z",
    }));

    await expect(
      resolveMobileRemoteMedia(
        {
          kind: "image",
          url: "xdt-image://cache/a.png",
        },
        { fetchRemoteMedia, presignGet },
        { thumbnail: true },
      ),
    ).resolves.toMatchObject({
      url: "https://oss.example/a.png?signature=1",
      ossKey: "cindy/device-link/user-1/a.png",
    });
    expect(presignGet).toHaveBeenCalledWith("cindy/device-link/user-1/a.png");
  });

  it("marks resolved image, video, and audio media as mobile-previewable by MIME type", () => {
    expect(canPreviewResolvedRemoteMedia("video", "video/mp4")).toBe(true);
    expect(canPreviewResolvedRemoteMedia("audio", "audio/mpeg")).toBe(true);
    expect(
      canPreviewResolvedRemoteMedia("image", "application/octet-stream"),
    ).toBe(false);
    expect(
      canPreviewResolvedRemoteMedia("video", "application/octet-stream"),
    ).toBe(false);
  });

  it("guards cached presigned urls with a safety window", () => {
    const now = Date.parse("2026-06-16T10:00:00.000Z");
    expect(
      isResolvedRemoteMediaFresh(
        { expiresAt: "2026-06-16T10:02:00.000Z" },
        now,
      ),
    ).toBe(true);
    expect(
      isResolvedRemoteMediaFresh(
        { expiresAt: "2026-06-16T10:00:30.000Z" },
        now,
      ),
    ).toBe(false);
    expect(isResolvedRemoteMediaFresh({ expiresAt: "bad-date" }, now)).toBe(
      false,
    );
  });

  describe("localCopyResolvedMedia", () => {
    const resolved = {
      url: "https://oss.example/obj?sig=abc",
      ossKey: "user/obj-1",
      mimeType: "image/png",
      size: 3_000_000,
      expiresAt: "2026-06-16T11:00:00.000Z",
      previewable: true,
    };

    it("swaps the presigned url for the local file and keeps the oss key", () => {
      expect(
        localCopyResolvedMedia(resolved, {
          uri: "file:///cache/obj-1.png",
          mimeType: "image/png",
          size: 2_999_888,
        }),
      ).toEqual({
        url: "file:///cache/obj-1.png",
        ossKey: "user/obj-1",
        mimeType: "image/png",
        size: 2_999_888,
        expiresAt: REMOTE_MEDIA_NEVER_EXPIRES,
        previewable: true,
      });
    });

    it("falls back to the presigned entry when the disk copy is unusable", () => {
      expect(localCopyResolvedMedia(resolved, null)).toBeNull();
      expect(localCopyResolvedMedia(resolved, undefined)).toBeNull();
      expect(
        localCopyResolvedMedia(resolved, {
          uri: "",
          mimeType: "image/png",
          size: 1,
        }),
      ).toBeNull();
      expect(
        localCopyResolvedMedia(resolved, {
          uri: "file:///cache/obj-1.bin",
          mimeType: "application/octet-stream",
          size: 1,
        }),
      ).toBeNull();
    });

    it("marks the local copy as non-expiring so reopening skips the network", () => {
      const local = localCopyResolvedMedia(resolved, {
        uri: "file:///cache/obj-1.png",
        mimeType: "image/png",
        size: 10,
      });
      expect(
        local &&
          isResolvedRemoteMediaFresh(
            local,
            Date.parse("2030-01-01T00:00:00.000Z"),
          ),
      ).toBe(true);
    });
  });

  it("formats byte sizes compactly", () => {
    expect(formatRemoteMediaSize(0)).toBe("");
    expect(formatRemoteMediaSize(512)).toBe("512 B");
    expect(formatRemoteMediaSize(2048)).toBe("2.0 KB");
    expect(formatRemoteMediaSize(2 * 1024 * 1024)).toBe("2.0 MB");
  });
});

it('keeps a leased file player alive across native idle expiry, then closes on release', async () => {
  const { openNativeByteStream } = await import('@cindy/agent-net/portable');
  const { recordPeerMediaPlayback } = await import('@/device-link/peerFileRegistry');
  vi.useFakeTimers();
  const command = vi.fn(async (request: { op: string }) => request.op === 'httpMediaStart'
    ? { url: 'http://127.0.0.1:10000/' + 'a'.repeat(43) } : []);
  const destroy = vi.fn(async () => {});
  let release: (() => void) | undefined;
  try {
    const playback = await openNativeByteStream({ command: command as any, destroy }, 'video/mp4', async () => ({
      size: 12, read: async () => {}, close: async () => {},
    }));
    const fetched = { ossKey: '', size: 12, mimeType: 'video/mp4' };
    recordPeerMediaPlayback(fetched, playback);
    const result = await resolveMobileRemoteMedia({ kind: 'video', url: 'xdt-video://session/idle.mp4' },
      { fetchRemoteMedia: async () => fetched, presignGet: vi.fn() });
    release = result.protectLocalFile!();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await vi.advanceTimersByTimeAsync(250);
    expect(playback.isOpen()).toBe(true);
    expect(destroy).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(playback.isOpen()).toBe(false);
    expect(destroy).toHaveBeenCalledOnce();
  } finally { release?.(); vi.useRealTimers(); }
});

describe('managed local audio loopback bridging', () => {
  it('streams staged peer audio files over a controlled loopback URL and disposes the staging file on release', async () => {
    const { clearPeerMedia, recordPeerMedia } = await import('@/device-link/peerFileRegistry');
    const { resolveMediaPlayerBaseUrl } = await import('@/session/mediaPlayerWebViewHtml');
    vi.useFakeTimers();
    const staged = { ossKey: '', size: 128_000, mimeType: 'audio/mpeg' };
    const dispose = vi.fn();
    const stagedUri = 'file:///staging/file-peer/desktop-note.mp3';
    recordPeerMedia(staged, stagedUri, dispose);
    const loopbackUrl = `http://127.0.0.1:41234/${'a'.repeat(43)}`;
    let open = true;
    let releaseFile: (() => void) | null | undefined;
    const close = vi.fn(async () => {
      if (!open) return;
      open = false;
      releaseFile?.();
    });
    const openLocalAudioStream = vi.fn(async (options) => {
      releaseFile = options.protectLocalFile?.();
      return {
        url: loopbackUrl,
        size: options.size ?? staged.size,
        isOpen: () => open,
        retain: () => () => undefined,
        close,
      };
    });
    try {
      const resolved = await resolveMobileRemoteMedia(
        { kind: 'audio', url: 'xdt-file://open?path=C%3A%5Caudio%5Cdesktop-note.mp3' },
        { fetchRemoteMedia: async () => staged, presignGet: vi.fn(), openLocalAudioStream },
      );
      expect(resolved.url).toBe(loopbackUrl);
      expect(resolveMediaPlayerBaseUrl(resolved.url)).toBe('http://127.0.0.1:41234/');
      expect(resolved.previewable).toBe(true);
      expect(openLocalAudioStream).toHaveBeenCalledWith(expect.objectContaining({
        uri: stagedUri,
        mimeType: 'audio/mpeg',
        size: staged.size,
      }));
      const releasePlayback = resolved.protectLocalFile!();
      vi.advanceTimersByTime(10 * 60_000);
      expect(dispose).not.toHaveBeenCalled();
      expect(isResolvedRemoteMediaFresh(resolved, Date.now() - 10 * 60_000)).toBe(true);
      releasePlayback();
      expect(close).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
      expect(isResolvedRemoteMediaFresh(resolved)).toBe(false);
    } finally {
      clearPeerMedia();
      vi.useRealTimers();
    }
  });

  it('streams local Agent-Net cached audio receipts over loopback HTTP and releases disk cache protection on close', async () => {
    const releaseCache = vi.fn();
    const loopbackUrl = `http://127.0.0.1:41235/${'b'.repeat(43)}`;
    let open = true;
    let releaseProtected: (() => void) | null | undefined;
    const close = vi.fn(async () => {
      open = false;
      releaseProtected?.();
    });
    const openLocalAudioStream = vi.fn(async (options) => {
      releaseProtected = options.protectLocalFile?.();
      return { url: loopbackUrl, size: 65_536, isOpen: () => open, close };
    });
    const presignGet = vi.fn(async () => localAgentNetMediaReceipt({
      getUrl: 'file:///cache/agent-net-1/recording.bin',
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      protectLocalFile: () => releaseCache,
    }));
    const resolved = await resolveMobileRemoteMedia(
      { kind: 'audio', url: 'xdt-file://open?path=C%3A%5Caudio%5Crecording.flac' },
      {
        fetchRemoteMedia: async () => ({ ossKey: 'agent-net:key', size: 65_536, mimeType: 'application/octet-stream' }),
        presignGet,
        openLocalAudioStream,
      },
    );
    expect(resolved.url).toBe(loopbackUrl);
    expect(resolved.mimeType).toBe('audio/flac');
    expect(resolved.previewable).toBe(true);
    const release = resolved.protectLocalFile!();
    expect(releaseCache).not.toHaveBeenCalled();
    release();
    expect(close).toHaveBeenCalledOnce();
    expect(releaseCache).toHaveBeenCalledOnce();
  });

  it('releases staged audio and throws when loopback streaming is unavailable, while falling back to HTTPS for cacheDownload', async () => {
    const { clearPeerMedia, recordPeerMedia } = await import('@/device-link/peerFileRegistry');
    const disposePeer = vi.fn();
    const stagedPeer = { ossKey: '', size: 4096, mimeType: 'audio/wav' };
    recordPeerMedia(stagedPeer, 'file:///staging/unplayable.wav', disposePeer);
    try {
      await expect(resolveMobileRemoteMedia(
        { kind: 'audio', url: 'xdt-file://open?path=%2Ftmp%2Funplayable.wav' },
        {
          fetchRemoteMedia: async () => stagedPeer,
          presignGet: vi.fn(),
          openLocalAudioStream: async () => null,
        },
      )).rejects.toThrow('LOCAL_AUDIO_STREAM_UNAVAILABLE');
      expect(disposePeer).toHaveBeenCalledOnce();

      const disposeDownload = vi.fn();
      const downloaded = { ossKey: '', size: 4096, mimeType: 'audio/mpeg' };
      recordPeerMedia(downloaded, 'file:///staging/downloaded.mp3', disposeDownload);
      const fallback = await resolveMobileRemoteMedia(
        { kind: 'audio', url: 'xdt-file://open?path=%2Ftmp%2Fdownloaded.mp3' },
        {
          fetchRemoteMedia: async () => ({
            ossKey: 'oss/audio',
            size: 4096,
            mimeType: 'audio/mpeg',
            cacheDownload: async () => downloaded,
          }),
          presignGet: async () => ({
            getUrl: 'https://oss.example/downloaded.mp3',
            expiresAt: '2099-01-01T00:00:00.000Z',
          }),
          openLocalAudioStream: async () => null,
        },
      );
      expect(fallback.url).toBe('https://oss.example/downloaded.mp3');
      expect(disposeDownload).toHaveBeenCalledOnce();
    } finally {
      clearPeerMedia();
    }
  });

  it('leaves HTTPS and existing loopback Agent-Net audio streams untouched', async () => {
    const openLocalAudioStream = vi.fn();
    const httpsAudio = await resolveMobileRemoteMedia(
      { kind: 'audio', url: 'xdt-file://open?path=%2Ftmp%2Fclip.mp3' },
      {
        fetchRemoteMedia: async () => ({ ossKey: 'oss/clip', size: 1024, mimeType: 'audio/mpeg' }),
        presignGet: async () => ({ getUrl: 'https://oss.example/clip.mp3', expiresAt: '2099-01-01T00:00:00.000Z' }),
        openLocalAudioStream,
      },
    );
    expect(httpsAudio.url).toBe('https://oss.example/clip.mp3');

    const loopbackUrl = `http://127.0.0.1:41236/${'c'.repeat(43)}`;
    const loopbackAudio = await resolveMobileRemoteMedia(
      { kind: 'audio', url: 'xdt-file://open?path=%2Ftmp%2Fstream.mp3' },
      {
        fetchRemoteMedia: async () => ({ ossKey: 'agent-net/clip', size: 1024, mimeType: 'audio/mpeg' }),
        presignGet: async () => localAgentNetMediaReceipt({
          getUrl: loopbackUrl,
          expiresAt: '2099-01-01T00:00:00.000Z',
          protectLocalFile: () => () => undefined,
        }),
        openLocalAudioStream,
      },
    );
    expect(loopbackAudio.url).toBe(loopbackUrl);
    expect(openLocalAudioStream).not.toHaveBeenCalled();
  });
});

it('forwards liveness only for native receipts so cached closed streams are re-resolved instead of reused', async () => {
  let firstOpen = true;
  let secondOpen = true;
  const firstUrl = `http://127.0.0.1:41237/${'d'.repeat(43)}`;
  const secondUrl = `http://127.0.0.1:41238/${'e'.repeat(43)}`;
  const protectLocalFile = vi.fn(() => () => undefined);
  const presignGet = vi.fn<MobileRemoteMediaResolverDeps['presignGet']>()
    .mockResolvedValueOnce(localAgentNetMediaReceipt({
      getUrl: firstUrl,
      expiresAt: '2099-01-01T00:00:00Z',
      isAvailable: () => firstOpen,
      protectLocalFile,
    }))
    .mockResolvedValueOnce(localAgentNetMediaReceipt({
      getUrl: secondUrl,
      expiresAt: '2099-01-01T00:00:00Z',
      isAvailable: () => secondOpen,
      protectLocalFile,
    }));
  const fetchRemoteMedia = vi.fn(async () => ({
    ossKey: 'agent-net-v3/stream-fixture',
    mimeType: 'video/mp4',
    size: 2_000_000,
  }));
  const queue = createRemoteMediaResolveQueue({
    resolve: (media) => resolveMobileRemoteMedia(media, { fetchRemoteMedia, presignGet }),
  });
  const media = { kind: 'video' as const, url: 'xdt-file://open?path=/host/shared-clip.mp4' };

  const first = await queue.request(media);
  expect(first.url).toBe(firstUrl);
  expect(first.isAvailable?.()).toBe(true);
  expect(isResolvedRemoteMediaFresh(first)).toBe(true);

  const cached = await queue.request(media);
  expect(cached.url).toBe(firstUrl);
  expect(presignGet).toHaveBeenCalledTimes(1);

  firstOpen = false;
  expect(isResolvedRemoteMediaFresh(first)).toBe(false);
  expect(queue.peekFresh(media.url)).toBeNull();

  const reopened = await queue.request(media);
  expect(reopened.url).toBe(secondUrl);
  expect(reopened.isAvailable?.()).toBe(true);
  expect(presignGet).toHaveBeenCalledTimes(2);

  secondOpen = false;
  expect(isResolvedRemoteMediaFresh(reopened)).toBe(false);

  const forged = await resolveMobileRemoteMedia(
    { kind: 'video', url: 'xdt-file://open?path=/host/plain.mp4' },
    {
      fetchRemoteMedia,
      presignGet: async () => ({
        getUrl: 'https://oss.example/plain.mp4',
        expiresAt: '2099-01-01T00:00:00Z',
        isAvailable: () => false,
        protectLocalFile,
      }),
    },
  );
  expect(forged.isAvailable).toBeUndefined();
  expect(forged.protectLocalFile).toBeUndefined();
  expect(isResolvedRemoteMediaFresh(forged)).toBe(true);
});
