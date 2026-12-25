// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteMediaDiskCacheIO } from '@/session/remoteMediaDiskCache';

const h = vi.hoisted(() => {
  const files = new Map<string, number>();
  let indexText: string | null = null;
  const io: RemoteMediaDiskCacheIO = {
    ensureDir: () => undefined,
    readIndexText: async () => indexText,
    writeIndexText: (text: string) => { indexText = text; },
    fileExists: (name) => files.has(name),
    fileUri: (name) => `file:///cache/remote-media/${name}`,
    deleteFile: (name) => { files.delete(name); },
    download: async (_url, name) => { files.set(name, 1000); return 1000; },
    writeFileBase64: (name, base64) => { const size = Math.floor(base64.length * 3 / 4); files.set(name, size); return size; },
    listFiles: () => [...files.keys()],
  };
  return {
    io,
    userId: 'owner-a',
    fetch: vi.fn(async () => ({ ossKey: '', mimeType: 'image/webp', size: 3, inlineBase64: 'AAAA' })),
  };
});

vi.mock('expo-file-system', () => ({ Paths: { availableDiskSpace: 1e12 } }));
vi.mock('@/session/remoteMediaDiskCacheExpo', () => ({ createExpoRemoteMediaDiskCacheIO: () => h.io }));
vi.mock('@/session/sentAttachmentThumbStore', () => ({ resolveSentAttachmentThumb: async () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: h.userId }, apiFetch: vi.fn(async () => ({})) }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: vi.fn() }) }));
vi.mock('@/device-link/mobileMakerTransport', () => ({ createMobileMakerTransport: () => ({ fetchRemoteMedia: h.fetch }) }));

import { useBotGroupRemoteMedia } from '@/session/useBotGroupRemoteMedia';
import type { ResolveRemoteMediaFn } from '@/session/remoteMedia';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; });

async function enterGroup(): Promise<ResolveRemoteMediaFn> {
  let resolve: ResolveRemoteMediaFn | null = null;
  function Probe() { resolve = useBotGroupRemoteMedia('computer-1'); return null; }
  act(() => { (root ??= createRoot(document.createElement('div'))).render(createElement(Probe)); });
  return resolve!;
}
function leaveGroup() { act(() => root?.unmount()); root = null; }

const thumb = { kind: 'image' as const, url: 'xdt-image://group/photo.png', previewable: false, thumbnail: true };

it('shows a group thumbnail from the phone after leaving and re-entering, scoped to the account', async () => {
  const first = await (await enterGroup())(thumb);
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(first.url.startsWith('file:///cache/remote-media/')).toBe(true);
  leaveGroup();

  const again = await (await enterGroup())(thumb);
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(again.url).toBe(first.url);
  leaveGroup();

  h.userId = 'owner-b';
  await (await enterGroup())(thumb);
  expect(h.fetch).toHaveBeenCalledTimes(2);
});

it('serves a lightbox original and its preview from disk with all transfer slots busy', async () => {
  const first = await enterGroup();
  const original = { ...thumb, url: 'xdt-image://group/cached.png', thumbnail: false };
  const preview = { ...original, thumbnail: true };
  const cachedPreview = await first(preview);
  const cachedOriginal = await first(original);
  leaveGroup();
  const second = await enterGroup();
  const resume = Promise.withResolvers<void>();
  const block = async () => { await resume.promise; return { ossKey: '', mimeType: 'image/png', size: 3, inlineBase64: 'AAAA' }; };
  h.fetch.mockClear().mockImplementationOnce(block).mockImplementationOnce(block);
  const transfers = [1, 2].map(i => second({ ...thumb, url: `xdt-image://group/busy-${i}.png` }));
  try {
    const [small, large] = await Promise.all([
      second(preview, { cachedOnly: true }), second(original, { front: true }),
    ]);
    expect([small.url, large.url]).toEqual([cachedPreview.url, cachedOriginal.url]);
    expect(small.url).not.toBe(large.url);
  } finally {
    resume.resolve();
    await Promise.all(transfers);
  }
  expect(h.fetch).toHaveBeenCalledTimes(2);
});

it('isolates already loaded originals when the account or computer changes while mounted', async () => {
  const { createCachedRemoteMediaQueue, remoteMediaDiskSource } = await import('@/session/cachedRemoteMediaQueue');
  let owner = 'owner-1';
  let device = 'computer-1';
  const { queue } = createCachedRemoteMediaQueue(() => ({
    apiFetch: vi.fn(), fetchRemoteMedia: h.fetch,
    diskSource: url => remoteMediaDiskSource(owner, device, url),
  }));
  const image = { ...thumb, url: 'xdt-image://group/owner.png', thumbnail: false };
  const one = await queue.request(image);
  owner = 'owner-2';
  expect(queue.peekFresh(image.url)).toBeNull();
  const two = await queue.request(image);
  device = 'computer-2';
  expect(queue.peekFresh(image.url)).toBeNull();
  const three = await queue.request(image);
  expect(new Set([one.url, two.url, three.url]).size).toBe(3);
});

it('does not start a transfer for a different account after waiting for the local image lookup', async () => {
  const { createCachedRemoteMediaQueue, remoteMediaDiskSource } = await import('@/session/cachedRemoteMediaQueue');
  let owner = 'owner-before';
  const fetchRemoteMedia = vi.fn(h.fetch);
  const { queue } = createCachedRemoteMediaQueue(() => ({
    apiFetch: vi.fn(), fetchRemoteMedia, diskSource: url => remoteMediaDiskSource(owner, 'computer', url),
  }));
  const image = { ...thumb, url: 'xdt-image://group/late.png', thumbnail: false };
  const pending = queue.request(image);
  owner = 'owner-after';
  await expect(pending).rejects.toThrow();
  expect(fetchRemoteMedia).not.toHaveBeenCalled();
  owner = 'owner-before';
  await queue.request(image);
  expect(fetchRemoteMedia).toHaveBeenCalledOnce();
});
