import { promises as files } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  InvokeScheduler,
  resolveInvokePriority,
  resolveRemoteInvokeTimeoutMs,
  sharedTaskHostPeer,
} from '@cindy/device-link';

vi.mock('electron', () => ({
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  app: { getPath: () => '/tmp' },
}));
const owner = vi.hoisted(() => ({ key: 'owner:1' }));
const versions = vi.hoisted(() => ({ root: '' }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => owner.key,
  getActiveAppSession: () => ({ dataOwnerId: versions.root ? owner.key : null, mode: 'cloud' }),
}));
vi.mock('../../file-browser/remote-file-cache', () => ({
  getRemoteFileCacheRoot: () => versions.root,
  readVersionedRemoteFile: async (source: string) => {
    const file = path.join(versions.root, source);
    return (await files.stat(file).catch(() => null)) ? file : null;
  },
  writeVersionedRemoteFile: (source: string, _version: string, bytes: Buffer) =>
    files.writeFile(path.join(versions.root, source), bytes),
  scheduleVideoCacheTrim: vi.fn(),
}));
vi.mock('../../cindy-media/integrationCache', () => ({ integrationCacheGet: vi.fn(), integrationCachePut: vi.fn() }));
vi.mock('../remoteMediaPersistentCache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remoteMediaPersistentCache')>()),
  remoteMediaPersistentCache: () => null,
  remoteMediaPreviewPersistentCache: () => null,
}));
vi.mock('../broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => owner.key,
  isDataOwnerBroadcastScopeCurrent: (captured: string) => captured === owner.key,
}));
vi.mock('../filePeer', () => ({ tryPeerFile: vi.fn(async () => null), tryPeerFileRange: vi.fn(async () => null) }));
const remoteInvoke = vi.hoisted(() => vi.fn());
vi.mock('../index', () => ({ remoteInvoke }));
const openMediaStream = vi.hoisted(() => vi.fn());
const downloadToBuffer = vi.hoisted(() => vi.fn());
const downloadToFile = vi.hoisted(() => vi.fn());
const removeRemote = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../mediaTransfer.desktop', () => ({
  downloadToBuffer, downloadToFile, openMediaStream, removeRemote,
}));
vi.mock('../remoteMediaCacheStore', () => ({
  lookup: () => undefined,
  recordLocal: (_device: string, _url: string, bytes: Buffer, mimeType: string) => ({ kind: 'local', bytes, mimeType }),
  recordStream: (_device: string, _url: string, ossKey: string, mimeType: string, size: number) =>
    ({ kind: 'stream', ossKey, mimeType, size }),
  retainStream: vi.fn(),
  releaseStream: vi.fn(),
  evictEntry: () => true,
  sweepIdleStreams: vi.fn(),
  sweepIdleLocalEntries: vi.fn(),
  __testing: { STREAM_TTL_MS: 1000 },
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() }),
}));
vi.mock('../../file-browser/ssh-media', () => ({ serveSshRemoteMedia: vi.fn() }));
vi.mock('../../cindy-media/blobStore.desktop', () => ({ resolveSafe: () => { throw new Error('ENOENT'); } }));
vi.mock('../../cindy-media/ledger', () => ({ touchBlob: vi.fn(), hasNonCacheBlob: vi.fn(async () => false) }));

import { __testing, openRemoteMediaForSave } from '../remoteMediaProtocol';
import { createMediaTransfer, type MediaTransferPorts } from '../mediaTransfer';
import { installAgentNetMediaBackend } from '../agentNetMediaRouting';
import { invalidateFilePeerScopes } from '../filePeerScope';
import { invalidateRemoteMediaPersistentWrites } from '../remoteMediaPersistentCache';
import { __testing as turns } from '../remoteMediaTurns';
import { buildRemoteMediaUrl, toRemoteMediaPreviewUrl, toRequestedRemoteMediaUrl } from '../../../shared/remoteMediaUrl';
import { svgPreviewUrl } from '../../../shared/svgPreviewUrl';

const { handleRemoteMedia } = __testing;
const MEDIA = 'device-link:media:fetch';
const VERSION = '1'.repeat(64);
const image = (device: string, name: string) =>
  buildRemoteMediaUrl({ kind: 'device', deviceId: device }, `xdt-image://s/${name}.png`);
const thumbnail = (device: string, name: string) => toRemoteMediaPreviewUrl(image(device, name));

interface Call { device: string; channel: string; request: Record<string, unknown>; waitedMs: number }

function connect(roundTripMs: number) {
  const scheduler = new InvokeScheduler();
  const calls: Call[] = [];
  let peakMedia = 0;
  let media = 0;
  const invoke = (device: string, channel: string, args: unknown[]) => {
    const asked = performance.now();
    const budget = Math.min(resolveRemoteInvokeTimeoutMs(channel, args) ?? 30_000, 30_000);
    return scheduler.run(device, resolveInvokePriority(channel, undefined, args), budget, async () => {
      calls.push({ device, channel, request: args[0] as Record<string, unknown>, waitedMs: performance.now() - asked });
      if (channel === MEDIA) peakMedia = Math.max(peakMedia, ++media);
      await new Promise((resolve) => setTimeout(resolve, roundTripMs));
      if (channel === MEDIA) media--;
      const { metadataOnly } = (args[0] ?? {}) as { metadataOnly?: boolean };
      return { ok: true, result: metadataOnly
        ? { ossKey: '', size: 3, mimeType: 'image/png', version: VERSION, transferRequired: true }
        : { ossKey: '', size: 3, mimeType: 'image/png', version: VERSION, inlineBase64: 'AQID' } };
    }, { channel, request: 'burst', source: 'main' });
  };
  remoteInvoke.mockImplementation(invoke);
  return { calls, invoke, peakMedia: () => peakMedia,
    waited: (channel: string) => calls.find((call) => call.channel === channel)?.waitedMs };
}

function uploadsInstead(link: ReturnType<typeof connect>, size = 3, mimeType = 'image/png') {
  remoteInvoke.mockImplementation(async (device: string, channel: string, args: [Record<string, unknown>]) => {
    await link.invoke(device, channel, args);
    const { url, skipCache } = args[0];
    return { ok: true, result: { ossKey: `${String(url)}${skipCache ? '#again' : ''}`, size, mimeType } };
  });
}

const downloadsFrom = (storage: (url: string) => Promise<Response>) => createMediaTransfer({
  fetch: storage,
  deviceLinkApiFetch: async (_path: string, init: { body: { key: string } }) => ({ getUrl: init.body.key }),
  requireAppCapability: () => {},
} as unknown as MediaTransferPorts).downloadToBuffer;
const noHeaders = () => new Promise<never>(() => {});
const stuckDownload = downloadsFrom(noHeaders);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  owner.key = 'owner:1';
});
afterEach(() => {
  vi.useRealTimers();
  expect(turns.laneCount()).toBe(0);
});

describe('a burst of remote images', () => {
  it.each([[120, 270], [170, 270], [120, 2_000], [170, 2_000]])('leaves room for the task list, opening a task and sending (%i images, %ims round trips)', async (count, roundTripMs) => {
    const device = `burst-${count}-${roundTripMs}`;
    const link = connect(roundTripMs);
    const images = Promise.all(Array.from({ length: count }, (_, i) => handleRemoteMedia(thumbnail(device, `${i}`), null)));
    await vi.advanceTimersByTimeAsync(50);
    const tasks = Promise.allSettled([
      link.invoke(device, 'local-db:sessions:list', []),
      link.invoke(device, 'local-db:messages:view-intent', ['task', []]),
      link.invoke(device, 'maker:send', ['task']),
    ]);
    await vi.runAllTimersAsync();
    const outcome = {
      listMs: link.waited('local-db:sessions:list'),
      openMs: link.waited('local-db:messages:view-intent'),
      sendMs: link.waited('maker:send'),
      failedImages: (await images).filter((response) => response.status !== 200).length,
    };
    expect((await tasks).map((task) => task.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(outcome).toMatchObject({ listMs: 0, openMs: 0, sendMs: 0, failedImages: 0 });
  });

  it('starts an opened image, a save and an SVG preview while thumbnails hold their places', async () => {
    const link = connect(5_000);
    const thumbnails = Array.from({ length: 40 }, (_, i) => handleRemoteMedia(image('busy', `${i}`), null));
    await vi.advanceTimersByTimeAsync(50);
    const wanted = [
      handleRemoteMedia(toRequestedRemoteMediaUrl(image('busy', '0-original')), null),
      handleRemoteMedia(svgPreviewUrl(buildRemoteMediaUrl({ kind: 'device', deviceId: 'busy' }, 'xdt-file://open?path=%2Fa.svg')), null),
    ];
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(10_000);
    const saved = openRemoteMediaForSave(image('busy', 'saved'), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls.at(-1)?.request.url).toBe('xdt-image://s/saved.png');
    await vi.runAllTimersAsync();
    for (const response of await Promise.all([...wanted, saved, ...thumbnails])) expect(response.status).toBe(200);
  });

  it('moves a queued picture to the free place as soon as it is opened, without reading it twice', async () => {
    const link = connect(5_000);
    const reads = Array.from({ length: 30 }, (_, i) => handleRemoteMedia(image('joined', `${i}`), null));
    await vi.advanceTimersByTimeAsync(50);
    expect(link.calls.map((call) => call.request.url)).not.toContain('xdt-image://s/7.png');
    const opened = handleRemoteMedia(toRequestedRemoteMediaUrl(image('joined', '7')), null);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls).toHaveLength(4);
    expect(link.calls[3]?.request.url).toBe('xdt-image://s/7.png');
    await vi.runAllTimersAsync();
    expect((await Promise.all([opened, ...reads])).every((response) => response.status === 200)).toBe(true);
    expect(link.calls.filter((call) => call.request.url === 'xdt-image://s/7.png' && call.request.metadataOnly)).toHaveLength(1);
  });

  it('sends nothing for queued pictures once access to the computer changes', async () => {
    const link = connect(1_000);
    const reads = Array.from({ length: 30 }, (_, i) => handleRemoteMedia(thumbnail('revoked', `${i}`), null));
    await vi.advanceTimersByTimeAsync(50);
    expect(link.calls).toHaveLength(3);
    invalidateFilePeerScopes('revoked');
    await vi.runAllTimersAsync();
    expect((await Promise.all(reads)).every((response) => response.status === 502)).toBe(true);
    expect(link.calls).toHaveLength(3);
  });

  it('does not make a new account wait for pictures the previous account queued', async () => {
    const link = connect(1_000);
    const before = Array.from({ length: 30 }, (_, i) => handleRemoteMedia(thumbnail('switched', `${i}`), null));
    await vi.advanceTimersByTimeAsync(50);
    owner.key = 'owner:2';
    const after = handleRemoteMedia(thumbnail('switched', 'next'), null);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls).toHaveLength(4);
    await vi.runAllTimersAsync();
    expect((await after).status).toBe(200);
    expect((await Promise.all(before)).every((response) => response.status === 502)).toBe(true);
    expect(link.calls.filter((call) => call.request.url !== 'xdt-image://s/next.png')).toHaveLength(3);
  });

  it.each([
    'xdt-video://s/v.mp4',
    'xdt-file://local/?path=%2Fw%2Fa.mp4&sessionId=s&remoteHostId=h&workdir=%2Fw',
    'xdt-file://local/?path=%2Fw%2Fa.mkv',
    'xdt-file://local/?path=%2Fw%2Fa.ogv',
  ])('starts a video while thumbnails hold their places (%s)', async (video) => {
    const link = connect(5_000);
    const thumbnails = Array.from({ length: 10 }, (_, i) => handleRemoteMedia(thumbnail('player', `${i}`), null));
    await vi.advanceTimersByTimeAsync(50);
    const played = handleRemoteMedia(buildRemoteMediaUrl({ kind: 'device', deviceId: 'player' }, video), null);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls.at(-1)?.request.url).toBe(video);
    await vi.runAllTimersAsync();
    for (const response of await Promise.all([played, ...thumbnails])) expect(response.status).toBe(200);
  });

  it('still plays a queued video after the image cache is cleared', async () => {
    const link = connect(1_000);
    const { invoke } = link;
    remoteInvoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      await invoke(device, channel, args);
      return { ok: true, result: { ossKey: 'object/video', size: 9, mimeType: 'video/mp4' } };
    });
    openMediaStream.mockImplementation(async () => new Response('video', { status: 206 }));
    const play = (name: string) =>
      handleRemoteMedia(buildRemoteMediaUrl({ kind: 'device', deviceId: 'cleared' }, `xdt-video://s/${name}.mp4`), 'bytes=0-');
    const running = Array.from({ length: 4 }, (_, i) => play(`${i}`));
    await vi.advanceTimersByTimeAsync(50);
    const queued = play('queued');
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls).toHaveLength(4);
    invalidateRemoteMediaPersistentWrites();
    await vi.runAllTimersAsync();
    expect((await queued).status).toBe(206);
    await Promise.all(running);
  });

  it('keeps re-uploads of oversized pictures within the same places', async () => {
    const link = connect(1_000);
    const { invoke } = link;
    remoteInvoke.mockImplementation(async (device: string, channel: string, args: [Record<string, unknown>]) => {
      await invoke(device, channel, args);
      return { ok: true, result: { ossKey: `object/${String(args[0].skipCache)}`, size: 65 * 1024 * 1024, mimeType: 'image/png' } };
    });
    openMediaStream.mockImplementation(async (key: string) => {
      if (key === 'object/undefined') throw new Error('404');
      return new Response('png', { status: 200 });
    });
    const reads = Array.from({ length: 30 }, (_, i) => handleRemoteMedia(image('oversized', `${i}`), null));
    await vi.runAllTimersAsync();
    expect((await Promise.all(reads)).every((response) => response.status === 200)).toBe(true);
    expect(link.calls.filter((call) => call.request.skipCache)).toHaveLength(30);
    expect(link.peakMedia()).toBe(3);
  });

  it('keeps reading while downloads from storage are stuck', async () => {
    const link = connect(1_000);
    uploadsInstead(link);
    downloadToBuffer.mockImplementation((key: string) =>
      key.includes('stuck-') ? stuckDownload(key) : Promise.resolve({ bytes: Buffer.from('png') }));
    for (let i = 0; i < 4; i++) void handleRemoteMedia(toRequestedRemoteMediaUrl(image('stuck', `stuck-${i}`)), null);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(downloadToBuffer).toHaveBeenCalledTimes(4);
    const later = [
      handleRemoteMedia(image('stuck', 'thumbnail'), null),
      handleRemoteMedia(toRequestedRemoteMediaUrl(image('stuck', 'opened')), null),
    ];
    const shown: number[] = [];
    for (const read of later) void read.then((response) => shown.push(response.status));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shown).toEqual([200, 200]);
    await vi.runAllTimersAsync();
  });

  it('waits for a place again before asking for another upload, and gives it back while that downloads', async () => {
    const link = connect(1_000);
    uploadsInstead(link);
    downloadToBuffer.mockImplementation((key: string) =>
      key.endsWith('#again') ? stuckDownload(key) : Promise.reject(new Error('404')));
    for (let i = 0; i < 30; i++) void handleRemoteMedia(image('again', `${i}`), null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(downloadToBuffer.mock.calls.filter(([key]) => key.endsWith('#again')).length).toBeGreaterThan(3);
    await vi.runAllTimersAsync();
    expect(link.calls.filter((call) => call.request.skipCache)).toHaveLength(30);
    expect(link.peakMedia()).toBe(3);
  });

  it('gives the place back while the replacement of an oversized picture downloads', async () => {
    const link = connect(1_000);
    remoteInvoke.mockImplementation(async (device: string, channel: string, args: [Record<string, unknown>]) => {
      await link.invoke(device, channel, args);
      return { ok: true, result: { ossKey: 'object', size: args[0].skipCache ? 3 : 65 * 1024 * 1024, mimeType: 'image/png' } };
    });
    openMediaStream.mockRejectedValue(new Error('404'));
    downloadToBuffer.mockImplementation(stuckDownload);
    for (let i = 0; i < 10; i++) void handleRemoteMedia(image('replaced', `${i}`), null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(downloadToBuffer.mock.calls.length).toBeGreaterThan(3);
    await vi.runAllTimersAsync();
    expect(downloadToBuffer).toHaveBeenCalledTimes(10);
    expect(link.peakMedia()).toBe(3);
  });

  it.each([
    ['xdt-file://open?path=%2Fmodel.glb', 'model/gltf-binary', 4],
    ['xdt-audio://local/?path=%2Fvoice', 'audio/mpeg', 5],
  ])('only asks for a queued file whose result can still be used after the image cache is cleared (%s)', async (url, mimeType, asked) => {
    const link = connect(1_000);
    uploadsInstead(link, 3, mimeType);
    openMediaStream.mockImplementation(async () => new Response('bytes', { status: 200 }));
    downloadToBuffer.mockResolvedValue({ bytes: Buffer.from('bytes') });
    for (let i = 0; i < 4; i++) void handleRemoteMedia(toRequestedRemoteMediaUrl(image('kinds', `${i}`)), null);
    await vi.advanceTimersByTimeAsync(50);
    const queued = handleRemoteMedia(buildRemoteMediaUrl({ kind: 'device', deviceId: 'kinds' }, url), null);
    await vi.advanceTimersByTimeAsync(0);
    invalidateRemoteMediaPersistentWrites();
    await vi.runAllTimersAsync();
    expect(link.calls).toHaveLength(asked);
    expect((await queued).status).toBe(asked === 5 ? 200 : 502);
    expect(warn).not.toHaveBeenCalled();
  });

  it('starts an audio file addressed by path while thumbnails hold their places', async () => {
    const link = connect(5_000);
    const url = 'xdt-audio://local/?path=%2Fvoice';
    const thumbnails = Array.from({ length: 10 }, (_, i) => handleRemoteMedia(thumbnail('audio', `${i}`), null));
    await vi.advanceTimersByTimeAsync(50);
    const played = handleRemoteMedia(buildRemoteMediaUrl({ kind: 'device', deviceId: 'audio' }, url), null);
    await vi.advanceTimersByTimeAsync(0);
    expect(link.calls.at(-1)?.request.url).toBe(url);
    await vi.runAllTimersAsync();
    await Promise.all([played, ...thumbnails]);
  });

  describe('with files already cached', () => {
    const file = (device: string, i: number) =>
      buildRemoteMediaUrl({ kind: 'device', deviceId: device }, `xdt-file://open?path=%2F${i}.txt`);
    const answer = { ok: true, result: { ossKey: '', size: 3, mimeType: 'text/plain', version: VERSION, inlineBase64: 'AQID' } };
    const reload = async (device: string, count: number) => {
      const responses = await Promise.all(Array.from({ length: count }, (_, i) => handleRemoteMedia(file(device, i), null)));
      for (const response of responses) expect(response.status).toBe(200);
    };
    const fill = async (device: string, count: number) => {
      remoteInvoke.mockResolvedValue(answer);
      for (let i = 0; i < count; i++) expect((await handleRemoteMedia(file(device, i), null)).status).toBe(200);
      remoteInvoke.mockClear();
    };
    const hold = () => {
      const held: Array<() => void> = [];
      remoteInvoke.mockImplementation(() => new Promise((resolve) => held.push(() => resolve(answer))));
      return held;
    };
    beforeEach(async () => {
      vi.useRealTimers();
      versions.root = await files.mkdtemp(path.join(os.tmpdir(), 'remote-media-burst-'));
    });
    afterEach(async () => {
      await files.rm(versions.root, { recursive: true, force: true });
      versions.root = '';
    });

    it('gives the place back while a changed file downloads in the background', async () => {
      await fill('changed', 5);
      remoteInvoke.mockResolvedValue({ ok: true, result: { ossKey: 'object', size: 4, mimeType: 'text/plain', version: '2'.repeat(64) } });
      downloadToFile.mockReturnValue(new Promise(() => {}));
      await reload('changed', 5);
      await vi.waitFor(() => expect(downloadToFile).toHaveBeenCalledTimes(5));
      expect(turns.laneCount()).toBe(0);
    });

    it('checks again after a reconnect although an outdated check is still queued', async () => {
      await fill('reconnected', 4);
      const held = hold();
      await reload('reconnected', 4);
      await vi.waitFor(() => expect(held).toHaveLength(3));
      invalidateFilePeerScopes('reconnected');
      await reload('reconnected', 4);
      for (let released = 0; released < 7; released++) {
        await vi.waitFor(() => expect(held.length).toBeGreaterThan(released));
        held[released]!();
      }
      await vi.waitFor(() => expect(turns.laneCount()).toBe(0));
      expect(remoteInvoke).toHaveBeenCalledTimes(7);
    });

    it('does not warn about checks dropped because the image cache was cleared', async () => {
      await fill('emptied', 4);
      const held = hold();
      await reload('emptied', 4);
      await vi.waitFor(() => expect(held).toHaveLength(3));
      invalidateRemoteMediaPersistentWrites();
      for (const release of held) release();
      await vi.waitFor(() => expect(turns.laneCount()).toBe(0));
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('checks cached files for changes within the same places', async () => {
    vi.useRealTimers();
    versions.root = await files.mkdtemp(path.join(os.tmpdir(), 'remote-media-burst-'));
    const file = (i: number) => buildRemoteMediaUrl({ kind: 'device', deviceId: 'cached' }, `xdt-file://open?path=%2F${i}.txt`);
    const answer = { ok: true, result: { ossKey: '', size: 3, mimeType: 'text/plain', version: VERSION, inlineBase64: 'AQID' } };
    const reload = () => Promise.all(Array.from({ length: 20 }, (_, i) => handleRemoteMedia(file(i), null)));
    try {
      remoteInvoke.mockResolvedValue(answer);
      for (let i = 0; i < 20; i++) expect((await handleRemoteMedia(file(i), null)).status).toBe(200);
      const held: Array<() => void> = [];
      remoteInvoke.mockClear();
      remoteInvoke.mockImplementation(() => new Promise((resolve) => held.push(() => resolve(answer))));
      expect((await reload()).every((response) => response.status === 200)).toBe(true);
      await vi.waitFor(() => expect(held).toHaveLength(3));
      await reload();
      expect(held).toHaveLength(3);
      for (let released = 0; released < 20; released++) {
        await vi.waitFor(() => expect(held.length).toBeGreaterThan(released));
        held[released]!();
      }
      await vi.waitFor(() => expect(turns.laneCount()).toBe(0));
      expect(remoteInvoke).toHaveBeenCalledTimes(20);
      expect(warn).not.toHaveBeenCalled();
      remoteInvoke.mockRejectedValue(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out reading /private/path'));
      await reload();
      await vi.waitFor(() => expect(turns.laneCount()).toBe(0));
      expect(warn.mock.calls).toEqual([['remote media recheck failed: INVOKE_TIMEOUT']]);
    } finally {
      await files.rm(versions.root, { recursive: true, force: true });
      versions.root = '';
    }
  });

  it('counts a computer reached through a shared task as the same computer', async () => {
    const link = connect(1_000);
    const shared = sharedTaskHostPeer('shared', 'studio');
    const reads = ['studio', shared].flatMap((device) =>
      Array.from({ length: 10 }, (_, i) => handleRemoteMedia(thumbnail(device, `${i}`), null)));
    await vi.runAllTimersAsync();
    expect((await Promise.all(reads)).every((response) => response.status === 200)).toBe(true);
    expect(link.peakMedia()).toBe(3);
  });
});

describe('a remote image whose download from storage stops', () => {
  const storage = vi.fn<(url: string) => Promise<Response>>();
  const halfBody = () => new Response(new ReadableStream({ start: (c) => c.enqueue(Uint8Array.of(1)) }));
  const picture = () => Promise.resolve(new Response('png'));

  beforeEach(() => {
    storage.mockReset();
    downloadToBuffer.mockImplementation(downloadsFrom((url) => storage(url)));
  });

  it.each([['no response headers', noHeaders], ['half a body', halfBody]])('asks the other computer again and shows the image (%s)', async (_case, stop) => {
    const link = connect(1_000);
    uploadsInstead(link);
    storage.mockImplementation((url) => url.endsWith('#again') ? picture() : Promise.resolve(stop()));
    const opened = handleRemoteMedia(toRequestedRemoteMediaUrl(image('stopped', 'once')), null);
    await vi.advanceTimersByTimeAsync(20_000);
    const response = await Promise.race([opened, Promise.resolve(undefined)]);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe('png');
    expect(link.calls.filter((call) => call.request.skipCache)).toHaveLength(1);
  });

  it('fails in bounded time and reads again when the image is reopened', async () => {
    const link = connect(1_000);
    uploadsInstead(link);
    storage.mockImplementation(noHeaders);
    const url = toRequestedRemoteMediaUrl(image('stopped', 'reopened'));
    const first = handleRemoteMedia(url, null);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await Promise.race([first, Promise.resolve(undefined)]))?.status).toBe(502);
    expect(storage).toHaveBeenCalledTimes(2);
    storage.mockImplementation(picture);
    const second = handleRemoteMedia(url, null);
    await vi.advanceTimersByTimeAsync(5_000);
    const response = await second;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('png');
    expect(storage).toHaveBeenCalledTimes(3);
  });

  it('does not mistake waiting for a free connection for a stopped download', async () => {
    const link = connect(100);
    uploadsInstead(link);
    let open = 0;
    const queued: Array<() => void> = [];
    const release = () => { open--; queued.shift()?.(); };
    storage.mockImplementation(async () => {
      if (open >= 6) await new Promise<void>((resolve) => queued.push(resolve));
      open++;
      let sent = 0;
      return new Response(new ReadableStream({
        pull: (c) => new Promise<void>((resolve) => setTimeout(() => {
          if (sent++ < 3) c.enqueue(Uint8Array.of(sent));
          else { c.close(); release(); }
          resolve();
        }, 10_000)),
      }, { highWaterMark: 0 }));
    });
    const reads = Array.from({ length: 20 }, (_, i) => handleRemoteMedia(image('slow', `${i}`), null));
    await vi.runAllTimersAsync();
    expect((await Promise.all(reads)).every((response) => response.status === 200)).toBe(true);
    expect(link.calls.filter((call) => call.request.skipCache)).toHaveLength(0);
  });

  it('opens an encrypted image while six ordinary downloads are stuck', async () => {
    const link = connect(100);
    installAgentNetMediaBackend({
      guard: () => () => {}, available: () => true, cacheScope: () => 'test',
      upload: async () => null, remove: async () => {}, open: picture,
    });
    try {
      remoteInvoke.mockImplementation(async (device: string, channel: string, args: [Record<string, unknown>]) => {
        await link.invoke(device, channel, args);
        const url = String(args[0].url);
        return { ok: true, result: { ossKey: url.includes('encrypted') ? 'agent-net-v3/encrypted-reference' : url, size: 3, mimeType: 'image/png' } };
      });
      storage.mockImplementation(noHeaders);
      for (let i = 0; i < 6; i++) void handleRemoteMedia(image('mixed', `${i}`), null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(storage).toHaveBeenCalledTimes(6);
      const encrypted = handleRemoteMedia(image('mixed', 'encrypted'), null);
      await vi.advanceTimersByTimeAsync(1_000);
      expect((await Promise.race([encrypted, Promise.resolve(undefined)]))?.status).toBe(200);
      await vi.runAllTimersAsync();
    } finally {
      installAgentNetMediaBackend(null);
    }
  });

  it('still removes an encrypted image from storage when its route settles during the download', async () => {
    const link = connect(100);
    let route = 'recovering';
    installAgentNetMediaBackend({
      guard: () => { const selected = route; return () => { if (route !== selected) throw new Error('AGENT_NET_OWNER_CHANGED'); }; },
      available: () => true, cacheScope: () => 'test',
      upload: async () => null, remove: async () => {},
      open: async () => { route = 'recovered'; return new Response('png'); },
    });
    try {
      remoteInvoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
        await link.invoke(device, channel, args);
        return { ok: true, result: { ossKey: 'agent-net-v3/encrypted-reference', size: 3, mimeType: 'image/png' } };
      });
      const opened = handleRemoteMedia(image('recovered', 'encrypted'), null);
      await vi.runAllTimersAsync();
      expect((await opened).status).toBe(200);
      expect(removeRemote).toHaveBeenCalledExactlyOnceWith('agent-net-v3/encrypted-reference', undefined);
    } finally {
      installAgentNetMediaBackend(null);
    }
  });

  it.each(['account', 'relay'])('never downloads a queued image after the %s changes', async (changed) => {
    const link = connect(100);
    uploadsInstead(link);
    let relay = 'first';
    installAgentNetMediaBackend({
      guard: () => { const selected = relay; return () => { if (relay !== selected) throw new Error('AGENT_NET_OWNER_CHANGED'); }; },
      available: () => false, cacheScope: () => 'test',
      upload: async () => null, remove: async () => {}, open: picture,
    });
    try {
      storage.mockImplementation(noHeaders);
      const reads = Array.from({ length: 9 }, (_, i) => handleRemoteMedia(image(`changed-${changed}`, `${i}`), null));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(storage).toHaveBeenCalledTimes(6);
      const before = new Set(storage.mock.calls.map(([url]) => url));
      if (changed === 'account') owner.key = 'owner:2';
      else relay = 'second';
      storage.mockImplementation(picture);
      await vi.runAllTimersAsync();
      const statuses = (await Promise.all(reads)).map((response) => response.status);
      const after = storage.mock.calls.slice(6).map(([url]) => url);
      expect(before.size).toBe(6);
      expect(after.filter((url) => !url.endsWith('#again'))).toEqual([]);
      expect(after).toHaveLength(changed === 'account' ? 0 : 9);
      expect(statuses.every((status) => status === (changed === 'account' ? 502 : 200))).toBe(true);
    } finally {
      installAgentNetMediaBackend(null);
    }
  });
});
