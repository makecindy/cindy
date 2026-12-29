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
