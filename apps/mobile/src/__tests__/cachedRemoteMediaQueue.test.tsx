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
