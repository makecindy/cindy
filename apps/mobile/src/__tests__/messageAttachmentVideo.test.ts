import { expect, it, vi } from 'vitest';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { installPeerFileDownload, recordPeerMedia, recordPeerMediaPlayback } from '@/device-link/peerFileRegistry';
import { openPeerMediaStream } from '@/device-link/peerMediaStream';
import { buildFilePayload, buildMediaPayload, resolveAttachmentPreviewSource } from '@/session/messagePayload';
import { resolveMobileRemoteMedia, type MobileResolvedRemoteMedia } from '@/session/remoteMedia';

vi.mock('@/device-link/peerMediaStream', () => ({ openPeerMediaStream: vi.fn() }));

const path = 'D:\\clips\\sample.mp4';
const url = `xdt-file://open?path=${encodeURIComponent(path)}`;
const streamUrl = 'http://127.0.0.1/stream';
const cachedUrl = 'file:///cache/sample.mp4';
const signedUrl = 'https://fixture.invalid/sample.mp4';

it.each([
  { route: 'range', payload: buildFilePayload('clip', url), expected: streamUrl },
  { route: 'file', payload: buildFilePayload('sample.mp4', path), expected: cachedUrl },
  { route: 'upload', payload: buildMediaPayload({ kind: 'video', url, previewable: false }, 'clip'), expected: signedUrl },
])('resolves a Windows MP4 message attachment via $route', async ({ route, payload, expected }) => {
  const metadata = { ossKey: '', mimeType: 'video/mp4', size: 163 * 1024 * 1024, version: 'a'.repeat(64) };
  const invoke = vi.fn(async (_device, _channel, [request]) => request.prepareOnly
    ? { ...metadata, transferRequired: true }
    : { ...metadata, ossKey: 'fixture/video' });
  const maker = createMobileMakerTransport({ deviceId: 'desktop', invoke: invoke as RemoteInvoke });
  const playback = { url: streamUrl, isOpen: () => true, close: vi.fn(async () => {}) };
  const stream = { ...metadata };
  recordPeerMediaPlayback(stream, playback);
  vi.mocked(openPeerMediaStream).mockReset().mockResolvedValueOnce(route === 'range' ? stream : null);
  const dispose = vi.fn();
  const peer = vi.fn(async () => {
    if (route !== 'file') return null;
    recordPeerMedia(metadata, 'file:///staging/sample.mp4', dispose);
    return metadata;
  });
  const uninstall = installPeerFileDownload(peer);
  const presignGet = vi.fn(async () => ({ getUrl: signedUrl, expiresAt: '2099-01-01T00:00:00Z' }));
  const retainLocalVideo = vi.fn(async (media: MobileResolvedRemoteMedia) => ({ ...media, url: cachedUrl }));
  const deps = { fetchRemoteMedia: maker.fetchRemoteMedia, presignGet, retainLocalVideo };
  try {
    const result = await resolveAttachmentPreviewSource(
      payload,
      (media, options) => resolveMobileRemoteMedia(media, deps, options),
      new AbortController().signal,
    );
    expect(invoke.mock.calls[0]).toEqual(['desktop', 'device-link:media:fetch', [{ url, prepareOnly: true, metadataOnly: true }]]);
    expect(result.url).toBe(expected);
    expect(openPeerMediaStream).toHaveBeenCalledOnce();
    expect(peer).toHaveBeenCalledTimes(route === 'range' ? 0 : 1);
    expect(invoke).toHaveBeenCalledTimes(route === 'upload' ? 2 : 1);
    expect(presignGet).toHaveBeenCalledTimes(route === 'upload' ? 1 : 0);
    expect(dispose).toHaveBeenCalledTimes(route === 'file' ? 1 : 0);
  } finally {
    uninstall();
  }
});

it('keeps the compatibility request and refresh when only the attachment name identifies the video', async () => {
  const source = 'xdt-file://open?path=%2Fclips%2Fopaque';
  const resolve = vi.fn();
  const signal = new AbortController().signal;
  await resolveAttachmentPreviewSource(buildFilePayload('clip.webm', source), resolve, signal, true, 'mp4');
  expect(resolve).toHaveBeenCalledExactlyOnceWith(
    { kind: 'video', url: source, previewable: false, videoCompat: 'mp4' },
    { front: true, signal, forceRefresh: true },
  );
});

it.each([
  { name: 'archive.zip', mimeType: 'application/zip', directHit: true },
  { name: 'archive.zip', mimeType: 'application/zip', directHit: false },
  { name: 'sample.mp4', mimeType: 'video/mp4', directHit: true, exportOnly: true },
  { name: 'sample.mp4', mimeType: 'video/mp4', directHit: false, exportOnly: true },
])('routes $name (directHit=$directHit) through direct peer first then async export over 30s', async ({ name, mimeType, directHit, exportOnly }) => {
  vi.useFakeTimers();
  const filePath = `/clips/${name}`;
  const fileUrl = `xdt-file://open?path=${encodeURIComponent(filePath)}`;
  const version = 'b'.repeat(64);
  const totalSize = 163 * 1024 * 1024;
  const metadata = { ossKey: '', mimeType, size: totalSize, version, supportsFileExport: true };
  const actions: string[] = [];
  const began = Date.now();
  const invoke = vi.fn(async (_device, _channel, [request]) => {
    if (request.prepareOnly) return { ...metadata, transferRequired: true };
    const action = request.fileExport?.action;
    if (!action) throw new Error('unexpected sync media:fetch upload');
    actions.push(action);
    if (action === 'start') return { transferId: 'exp-1', uploaded: 0 };
    if (action === 'accept') return { ok: true };
    const elapsed = Date.now() - began;
    if (elapsed < 35_000) return { transferId: 'exp-1', uploaded: Math.floor(totalSize * elapsed / 35_000) };
    return { size: totalSize, version, mimeType, ossKey: 'fixture/exported' };
  });
  const maker = createMobileMakerTransport({ deviceId: 'desktop', invoke: invoke as RemoteInvoke });
  const dispose = vi.fn();
  const peer = vi.fn(async () => {
    if (!directHit) return null;
    recordPeerMedia(metadata, `file:///staging/${name}`, dispose);
    return metadata;
  });
  const uninstall = installPeerFileDownload(peer);
  const presignGet = vi.fn(async () => ({ getUrl: signedUrl, expiresAt: '2099-01-01T00:00:00Z' }));
  const deps = { fetchRemoteMedia: maker.fetchRemoteMedia, presignGet };
  try {
    const promise = resolveAttachmentPreviewSource(
      buildFilePayload(name, filePath),
      (media, options) => resolveMobileRemoteMedia(media, deps, { ...options, ...(media.stream !== undefined ? { stream: media.stream } : {}) }),
      new AbortController().signal,
      false,
      undefined,
      exportOnly ? { stream: false } : undefined,
    );
    if (!directHit) await vi.advanceTimersByTimeAsync(36_000);
    const result = await promise;
    expect(peer).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]).toEqual(['desktop', 'device-link:media:fetch', [{ url: fileUrl, prepareOnly: true, metadataOnly: true }]]);
    if (directHit) {
      expect(result.url).toBe(`file:///staging/${name}`);
      expect(presignGet).not.toHaveBeenCalled();
      expect(actions).toEqual([]);
      expect(invoke).toHaveBeenCalledOnce();
    } else {
      expect(result.url).toBe(signedUrl);
      expect(presignGet).toHaveBeenCalledExactlyOnceWith('fixture/exported');
      expect(actions.filter((a) => a === 'start')).toHaveLength(1);
      expect(actions).toContain('accept');
    }
  } finally {
    uninstall();
    vi.useRealTimers();
  }
});

it('keeps small file attachments inline without starting peer or async export', async () => {
  const inlineBase64 = Buffer.from('hello').toString('base64');
  const metadata = { ossKey: '', mimeType: 'text/plain', size: 5, version: 'c'.repeat(64), inlineBase64 };
  const invoke = vi.fn(async () => metadata);
  const maker = createMobileMakerTransport({ deviceId: 'desktop', invoke: invoke as RemoteInvoke });
  const peer = vi.fn(async () => null);
  const uninstall = installPeerFileDownload(peer);
  const presignGet = vi.fn();
  try {
    const result = await resolveAttachmentPreviewSource(
      buildFilePayload('note.txt', '/tmp/note.txt'),
      (media, options) => resolveMobileRemoteMedia(media, { fetchRemoteMedia: maker.fetchRemoteMedia, presignGet }, { ...options, ...(media.stream !== undefined ? { stream: media.stream } : {}) }),
      new AbortController().signal,
    );
    expect(result.url).toBe(`data:text/plain;base64,${inlineBase64}`);
    expect(peer).not.toHaveBeenCalled();
    expect(presignGet).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledOnce();
  } finally {
    uninstall();
  }
});
