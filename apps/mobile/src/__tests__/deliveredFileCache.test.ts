import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ files: new Map<string, Uint8Array>(), downloads: [] as string[], seq: 0 }));
vi.mock('@/config/env', async importOriginal => ({
  ...await importOriginal<typeof import('@/config/env')>(), getActiveMobileSessionRealm: () => 'global',
}));
vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (_algorithm: string, text: string) => createHash('sha256').update(text).digest('hex'),
  randomUUID: () => `copy-${++disk.seq}`,
}));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-file-system', async () => (await import('./fixtures/memoryFileSystem')).memoryFileSystem(disk));
vi.mock('expo-file-system/legacy', async () => (await import('./fixtures/memoryFileSystem')).memoryLegacyFileSystem(disk));

import { File } from 'expo-file-system';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { getMobileAuthOwner, setMobileAuthOwner, __testing as authOwnerTesting } from '@/auth/authOwnerGeneration';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { createPeerFileCache } from '@/device-link/peerFileCache';
import { clearPeerMedia, installPeerFileDownload } from '@/device-link/peerFileRegistry';
import { createCachedRemoteMediaQueue } from '@/session/cachedRemoteMediaQueue';
import { exportRemoteFileToUrl } from '@/session/fileBrowserExport';
import { createFileBrowserMediaResolver } from '@/session/fileBrowserMedia';
import { copyRemoteFile } from '@/session/remoteMediaDiskCacheExpo';

const SIZE = 200_000;
const request = { kind: 'file' as const, url: 'xdt-file://open?path=/out/clip.mp4' };
let version = 'a'.repeat(64);
let uninstall = () => {};
beforeEach(() => {
  version = 'a'.repeat(64);
  setMobileAuthOwner('delivery-owner-' + ++disk.seq);
  uninstall = installPeerFileDownload(async (device, url, _signal, _trace, metadata) =>
    (await createPeerFileCache(JSON.stringify(['global', getMobileAuthOwner().accountId]))).read(device, url, metadata, () => true));
  disk.files.set('https://oss/clip', new Uint8Array(SIZE).fill(7));
});
afterEach(() => {
  uninstall();
  clearPeerMedia();
  authOwnerTesting.reset();
  disk.files.clear();
  disk.downloads.length = 0;
});

function computer(options: { presignFails?: boolean; device?: string; offline?: boolean; notRunning?: boolean; mimeType?: string } = {}) {
  const uploads = vi.fn();
  const removed = vi.fn();
  let polls = 0;
  const invoke = vi.fn(async (_device: string, _channel: string, [args]: any[]) => {
    if (options.offline) throw new Error('DEVICE_OFFLINE');
    if (options.notRunning) throw new Error('CINDY_UPSTREAM_DISCONNECTED');
    if (args.op === 'caps') return { fileRead: true };
    if (args.op === 'fileUrl') return { ok: true, url: request.url };
    if (args.op === 'exportFileStart') { uploads(); return { ok: true, transferId: 't', size: SIZE }; }
    if (args.op === 'exportFileStatus') return { ok: true, state: 'done', key: 'oss-clip', size: SIZE };
    const metadata = { size: SIZE, version, mimeType: options.mimeType ?? 'video/mp4', ossKey: '' };
    if (args.prepareOnly) return { ...metadata, transferRequired: true, supportsFileExport: true };
    if (!args.fileExport) { uploads(); return { ...metadata, ossKey: 'oss-clip' }; }
    if (args.fileExport.action === 'start') { uploads(); polls = 0; return { transferId: 't', uploaded: 0 }; }
    if (args.fileExport.action === 'status') return ++polls === 1
      ? { transferId: 't', uploaded: SIZE / 2 } : { ...metadata, ossKey: 'oss-clip' };
    return { ok: true };
  });
  const maker = createMobileMakerTransport({ deviceId: options.device ?? 'mac', invoke: invoke as unknown as RemoteInvoke });
  const cloud = {
    openLink: async () => {},
    deleteOssObject: (key: string) => { removed(key); },
    presignGet: async () => ({ getUrl: 'https://oss/clip', expiresAt: '2099-01-01T00:00:00Z' }),
  };
  const open = () => createCachedRemoteMediaQueue(() => ({
    fetchRemoteMedia: maker.fetchRemoteMedia,
    diskSource: url => 'mac:' + url,
    apiFetch: (async (path: string, init: { method: string; body: { key: string } }) => {
      if (init.method === 'DELETE') { removed(init.body.key); return {}; }
      if (options.presignFails) throw new Error('NETWORK_UNAVAILABLE');
      return { getUrl: 'https://oss/clip', expiresAt: '2099-01-01T00:00:00Z' };
    }) as never,
  }));
  const browse = () => createFileBrowserMediaResolver(() => ({ ...cloud, fetchRemoteMedia: maker.fetchRemoteMedia }));
  const shareFromFiles = () => exportRemoteFileToUrl({ ...cloud, maker, deviceId: 'mac', latest: true }, '/out', 'clip.mp4', 1);
  return { invoke, open, uploads, removed, browse, shareFromFiles, options };
}

async function save(queue: ReturnType<ReturnType<typeof computer>['open']>['queue'], name: string, onProgress?: (loaded: number, total: number) => void) {
  const media = await queue.request(request, { front: true, onProgress });
  const release = media.protectLocalFile?.();
  try { return (await copyRemoteFile(media.url, new File('file:///saved', name))).size; }
  finally { release?.(); }
}

it.each([
  ['own computer', 'mac'], ['shared task', sharedTaskHostPeer('shared', 'mac')],
])('serves a delivered file from the phone on the next tap and after reopening the conversation: %s', async (_name, device) => {
  const { open, uploads } = computer({ device });
  const first = open();
  expect(await save(first.queue, 'one.mp4')).toBe(SIZE);
  expect(await save(first.queue, 'two.mp4')).toBe(SIZE);
  first.releaseAll();
  expect(await save(open().queue, 'three.mp4')).toBe(SIZE);
  expect(uploads).toHaveBeenCalledOnce();
  expect(disk.downloads).toEqual(['https://oss/clip']);
});

it('downloads again once the file has changed on the computer', async () => {
  const { open, uploads } = computer();
  const { queue } = open();
  await save(queue, 'old.mp4');
  version = 'b'.repeat(64);
  await save(queue, 'new.mp4');
  expect(uploads).toHaveBeenCalledTimes(2);
  expect(disk.downloads).toHaveLength(2);
});

it('advances one continuous percentage across the cloud upload and download', async () => {
  const progress = vi.fn();
  await save(computer().open().queue, 'progress.mp4', progress);
  const seen = progress.mock.calls.filter(([, total]) => total > 0).map(([loaded, total]) => loaded / total);
  expect(seen).toEqual([0.25, 0.75]);
});

it('gives every concurrent export its own complete copy', async () => {
  const { open, uploads } = computer();
  const { queue } = open();
  expect(await Promise.all([save(queue, 'card.mp4'), save(queue, 'sheet.mp4')])).toEqual([SIZE, SIZE]);
  expect(uploads).toHaveBeenCalledOnce();
});

it('removes the cloud copy when the phone cannot collect it', async () => {
  const { open, removed } = computer({ presignFails: true });
  await expect(open().queue.request(request)).rejects.toThrow('NETWORK_UNAVAILABLE');
  expect(removed).toHaveBeenCalledExactlyOnceWith('oss-clip');
});

it('shares the phone copy while the computer is unreachable, except for a shared task', async () => {
  const own = computer();
  await save(own.open().queue, 'online.mp4');
  own.options.offline = true;
  expect(await save(own.open().queue, 'offline.mp4')).toBe(SIZE);
  expect(own.uploads).toHaveBeenCalledOnce();

  const shared = computer({ device: sharedTaskHostPeer('shared', 'mac') });
  await save(shared.open().queue, 'shared.mp4');
  shared.options.offline = true;
  await expect(save(shared.open().queue, 'revoked.mp4')).rejects.toThrow('DEVICE_OFFLINE');
});

it('falls back to the phone copy after two retries while the app on the computer is not running', async () => {
  const own = computer();
  await save(own.open().queue, 'online.mp4');
  own.options.notRunning = true;
  own.invoke.mockClear();
  vi.useFakeTimers();
  try {
    const saved = save(own.open().queue, 'closed.mp4');
    await vi.advanceTimersByTimeAsync(1_750);
    await vi.advanceTimersByTimeAsync(100);
    await expect(saved).resolves.toBe(SIZE);
    expect(own.invoke).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('shares the changed file from the file manager and reuses an unchanged one', async () => {
  const { shareFromFiles, uploads } = computer();
  await shareFromFiles();
  await shareFromFiles();
  expect(uploads).toHaveBeenCalledOnce();
  version = 'b'.repeat(64);
  await shareFromFiles();
  expect(uploads).toHaveBeenCalledTimes(2);
});

it('reopens a full-size image from the phone and leaves no cloud or temporary copy behind', async () => {
  const image = { kind: 'image' as const, url: 'xdt-file://open?path=/out/photo.png&v=1', previewable: false };
  const { browse, uploads, removed } = computer({ mimeType: 'image/png' });
  const first = browse();
  const opened = await first.resolve(image);
  expect(opened.url).toMatch(/\/photo\.png$/);
  expect(await first.resolve(image)).toBe(opened);
  first.release();
  expect(disk.files.has(opened.url)).toBe(false);
  expect(opened.isAvailable?.()).toBe(false);

  const second = browse();
  await second.resolve(image);
  expect(uploads).toHaveBeenCalledOnce();
  expect(removed).toHaveBeenCalledExactlyOnceWith('oss-clip');

  version = 'b'.repeat(64);
  await second.resolve(image, { latest: true });
  expect(uploads).toHaveBeenCalledTimes(2);
});

it('keeps the copy of an image open when the same image is opened again at the same time', async () => {
  const image = { kind: 'image' as const, url: 'xdt-file://open?path=/out/photo.png&v=1', previewable: false };
  const { browse, uploads } = computer({ mimeType: 'image/png' });
  const files = browse();
  const [one, two] = await Promise.all([files.resolve(image), files.resolve(image)]);
  expect(two).toBe(one);
  expect(one.isAvailable?.()).toBe(true);
  expect(disk.files.has(one.url)).toBe(true);
  expect(uploads).toHaveBeenCalledOnce();
});

it('keeps a recently opened image while many others are opened, and drops it once idle', async () => {
  const photo = (index: number) => ({ kind: 'image' as const, url: `xdt-file://open?path=/out/photo-${index}.png&v=1`, previewable: false });
  const { browse } = computer({ mimeType: 'image/png' });
  const files = browse();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const first = await files.resolve(photo(0));
    for (let index = 1; index <= 17; index++) await files.resolve(photo(index));
    expect(first.isAvailable?.()).toBe(true);
    vi.setSystemTime(Date.now() + 61_000);
    await files.resolve(photo(18));
    expect(first.isAvailable?.()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the displayed copy of an image available when revalidating it with latest: true after idle', async () => {
  const photo = (index: number) => ({ kind: 'image' as const, url: `xdt-file://open?path=/out/lightbox-${index}.png&v=1`, previewable: false });
  const { browse } = computer({ mimeType: 'image/png' });
  const files = browse();
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const displayed = await files.resolve(photo(0));
    for (let index = 1; index <= 16; index++) await files.resolve(photo(index));
    vi.setSystemTime(Date.now() + 61_000);
    const latest = await files.resolve(photo(0), { latest: true });
    expect(latest.isAvailable?.()).toBe(true);
    expect(displayed.isAvailable?.()).toBe(true);
    expect(disk.files.has(displayed.url)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('revalidates overwritten PDFs at the same path and refreshes stale fileUrl maxBytes when the file grows', async () => {
  const uploads = vi.fn();
  const fileUrlCalls = vi.fn();
  let currentSize = 100_000;
  let currentVersion = 'a'.repeat(64);
  let currentOssKey = 'oss-pdf-v1';
  disk.files.set('https://oss/oss-pdf-v1', new Uint8Array(100_000).fill(1));
  disk.files.set('https://oss/oss-pdf-v2', new Uint8Array(100_000).fill(2));
  disk.files.set('https://oss/oss-pdf-v3', new Uint8Array(177_041).fill(3));

  const invoke = vi.fn(async (_device: string, channel: string, [args]: any[]) => {
    if (args.op === 'caps') return { fileRead: true };
    if (args.op === 'fileUrl') {
      fileUrlCalls();
      return {
        ok: true,
        url: `xdt-file://open?path=${encodeURIComponent('/out/report.pdf')}&baseDir=${encodeURIComponent('/out')}&maxBytes=${currentSize}`,
      };
    }
    if (args.op === 'exportFileStart') {
      uploads(currentOssKey);
      return { ok: true, transferId: 't-pdf', size: currentSize };
    }
    if (args.op === 'exportFileStatus') {
      return { ok: true, state: 'done', key: currentOssKey, size: currentSize, mimeType: 'application/pdf' };
    }
    if (channel === 'device-link:media:fetch') {
      const maxBytesParam = new URL(args.url).searchParams.get('maxBytes');
      if (maxBytesParam && currentSize > Number(maxBytesParam)) {
        throw new Error(`资源超出取件大小上限(${currentSize} > ${maxBytesParam} 字节)`);
      }
      const metadata = { size: currentSize, version: currentVersion, mimeType: 'application/pdf', ossKey: '' };
      if (args.prepareOnly) return { ...metadata, transferRequired: true };
      uploads(currentOssKey);
      return { ...metadata, ossKey: currentOssKey };
    }
    return { ok: true };
  });

  const maker = createMobileMakerTransport({ deviceId: 'mac', invoke: invoke as unknown as RemoteInvoke });
  const readPdf = async () => {
    const uri = await exportRemoteFileToUrl(
      {
        maker,
        deviceId: 'mac',
        stream: false,
        latest: true,
        openLink: async () => {},
        presignGet: async (ossKey) => ({ getUrl: `https://oss/${ossKey}`, expiresAt: '2099-01-01T00:00:00Z' }),
      },
      '/out',
      'report.pdf',
      1,
    );
    return disk.files.get(uri);
  };

  const first = await readPdf();
  expect(first?.byteLength).toBe(100_000);
  expect(first?.[0]).toBe(1);
  expect(uploads).toHaveBeenCalledTimes(1);
  expect(fileUrlCalls).toHaveBeenCalledTimes(1);

  const unchanged = await readPdf();
  expect(unchanged?.byteLength).toBe(100_000);
  expect(unchanged?.[0]).toBe(1);
  expect(uploads).toHaveBeenCalledTimes(1);
  expect(fileUrlCalls).toHaveBeenCalledTimes(1);

  currentVersion = 'b'.repeat(64);
  currentOssKey = 'oss-pdf-v2';
  const sameSizeOverwrite = await readPdf();
  expect(sameSizeOverwrite?.byteLength).toBe(100_000);
  expect(sameSizeOverwrite?.[0]).toBe(2);
  expect(uploads).toHaveBeenCalledTimes(2);
  expect(fileUrlCalls).toHaveBeenCalledTimes(1);

  currentSize = 177_041;
  currentVersion = 'c'.repeat(64);
  currentOssKey = 'oss-pdf-v3';
  const largerOverwrite = await readPdf();
  expect(largerOverwrite?.byteLength).toBe(177_041);
  expect(largerOverwrite?.[0]).toBe(3);
  expect(uploads).toHaveBeenCalledTimes(3);
  expect(fileUrlCalls).toHaveBeenCalledTimes(2);

  const cachedLarger = await readPdf();
  expect(cachedLarger?.byteLength).toBe(177_041);
  expect(cachedLarger?.[0]).toBe(3);
  expect(uploads).toHaveBeenCalledTimes(3);
  expect(fileUrlCalls).toHaveBeenCalledTimes(2);
});

it('rethrows oversize without repeating media fetch when refreshed fileUrl is unchanged', async () => {
  let rejectOversize = false;
  let mediaFetches = 0;
  disk.files.set('https://oss/oss-pdf-cap', new Uint8Array(100_000).fill(5));
  const invoke = vi.fn(async (_device: string, channel: string, [args]: any[]) => {
    if (args.op === 'caps') return { fileRead: true };
    if (args.op === 'fileUrl') {
      return {
        ok: true,
        url: `xdt-file://open?path=${encodeURIComponent('/out/capped.pdf')}&baseDir=${encodeURIComponent('/out')}&maxBytes=100000`,
      };
    }
    if (args.op === 'exportFileStart') return { ok: true, transferId: 't-cap', size: 100_000 };
    if (args.op === 'exportFileStatus') {
      return { ok: true, state: 'done', key: 'oss-pdf-cap', size: 100_000, mimeType: 'application/pdf' };
    }
    if (channel === 'device-link:media:fetch') {
      mediaFetches += 1;
      if (rejectOversize) throw new Error('REMOTE_FILE_TOO_LARGE');
      const metadata = { size: 100_000, version: 'a'.repeat(64), mimeType: 'application/pdf', ossKey: '' };
      if (args.prepareOnly) return { ...metadata, transferRequired: true };
      return { ...metadata, ossKey: 'oss-pdf-cap' };
    }
    return { ok: true };
  });

  const maker = createMobileMakerTransport({ deviceId: 'mac', invoke: invoke as unknown as RemoteInvoke });
  const readCapped = () => exportRemoteFileToUrl(
    {
      maker,
      deviceId: 'mac',
      stream: false,
      latest: true,
      openLink: async () => {},
      presignGet: async (ossKey) => ({ getUrl: `https://oss/${ossKey}`, expiresAt: '2099-01-01T00:00:00Z' }),
    },
    '/out',
    'capped.pdf',
    1,
  );

  await readCapped();
  const callsAfterFirst = mediaFetches;
  rejectOversize = true;
  await expect(readCapped()).rejects.toThrow('REMOTE_FILE_TOO_LARGE');
  expect(mediaFetches).toBe(callsAfterFirst + 1);
});
