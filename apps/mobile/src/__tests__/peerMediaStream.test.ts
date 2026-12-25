import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  peer: vi.fn(), bytes: vi.fn(), release: vi.fn(), create: vi.fn(),
  bridge: vi.fn(), available: vi.fn(), receipt: vi.fn(),
}));
vi.mock('expo-file-system', () => ({ File: class { bytes = h.bytes; } }));
vi.mock('expo-crypto', () => ({ getRandomBytesAsync: async () => new Uint8Array(32), randomUUID: () => 'test-player' }));
vi.mock('@cindy/agent-net/portable', () => ({ openNativeByteStream: h.bridge, toBase64Url: () => 'random-ephemeral-seed' }));
vi.mock('../device-link/agentNetNative', () => ({ MobileAgentNetEngine: { available: h.available, create: h.create } }));
vi.mock('../device-link/peerFileRegistry', () => ({
  tryMobilePeerFileRange: h.peer, peerMediaUri: () => 'file:///temporary-range',
  releasePeerMedia: h.release, recordPeerMediaPlayback: h.receipt,
}));
import { peerVideoDownload } from '../device-link/peerVideoDownload';
import { openPeerMediaStream } from '../device-link/peerMediaStream';
import { watchPeerPlaybackStart } from '../device-link/peerPlaybackStart';
const metadata = { ossKey: '', size: 2 * 1024 * 1024, mimeType: 'video/mp4', version: 'a'.repeat(64) };
const destroy = vi.fn(async () => {});
beforeEach(() => {
  vi.clearAllMocks();
  h.available.mockReturnValue(true);
  h.create.mockResolvedValue({ destroy });
  h.peer.mockImplementation(async (_device, _url, range) => {
    h.bytes.mockResolvedValueOnce(new Uint8Array(range.end - range.start + 1));
    return { ...metadata, size: range.end - range.start + 1 };
  });
  h.bridge.mockResolvedValue({ isOpen: () => false });
});
const open = (current = () => true, signal?: AbortSignal) => openPeerMediaStream('device', 'cindy-media://video', metadata, current, signal);
it('uses the verified probe and shares repeated native tail requests without retransfer', async () => {
  const result = await open();
  expect(result).toEqual(metadata);
  const reader = await h.bridge.mock.calls[0][2]({});
  const write = vi.fn();
  await reader.read(0, 1, write);
  expect(write.mock.calls[0][0]).toEqual(new Uint8Array(2));
  expect(h.peer).toHaveBeenCalledTimes(1);
  await Promise.all([
    reader.read(metadata.size - 3, metadata.size - 1, write),
    reader.read(metadata.size - 3, metadata.size - 1, write),
  ]);
  await reader.read(metadata.size - 3, metadata.size - 1, write);
  expect(h.peer).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledTimes(4);
  expect(h.peer.mock.calls[1][2]).toEqual({ start: metadata.size - 3, end: metadata.size - 1, version: metadata.version });
  expect(h.release).toHaveBeenCalledTimes(2);
  expect(h.receipt).toHaveBeenCalledWith(result, expect.any(Object));
  expect(h.create.mock.calls[0][0].udp).toBe(false);
});
it('falls back without opening a native engine when the peer cannot serve ranges', async () => {
  expect(await openPeerMediaStream('device', 'video',
    { ...metadata, size: 2 * 1024 ** 3 + 1 }, () => true)).toBeNull();
  expect(h.peer).not.toHaveBeenCalled();
  h.peer.mockResolvedValue(null);
  expect(await open()).toBeNull();
  expect(h.create).not.toHaveBeenCalled();
});
it('releases mismatched staging data and never publishes its bytes', async () => {
  h.peer.mockResolvedValue({ ...metadata, size: 1024 * 1024, version: 'b'.repeat(64) });
  await expect(open()).rejects.toThrow('FILE_PEER_CHANGED');
  expect(h.release).toHaveBeenCalledOnce();
  expect(h.receipt).not.toHaveBeenCalled();
});
it('refuses cached bytes after owner revocation and tears down a failed native bridge', async () => {
  let current = true;
  await open(() => current);
  const reader = await h.bridge.mock.calls[0][2]({});
  current = false;
  const write = vi.fn();
  await expect(reader.read(0, 1, write)).rejects.toThrow('FILE_PEER_CANCELLED');
  expect(write).not.toHaveBeenCalled();
  h.bridge.mockRejectedValueOnce(new Error('native unavailable'));
  await expect(open()).rejects.toThrow('native unavailable');
  expect(destroy).toHaveBeenCalledOnce();
});
it('reserves the four native slots while probes are still pending', async () => {
  const finish: Array<(value: null) => void> = [];
  h.peer.mockImplementation(() => new Promise(resolve => finish.push(resolve)));
  const pending = Array.from({ length: 4 }, () => open());
  expect(await open()).toBeNull();
  expect(h.peer).toHaveBeenCalledTimes(4);
  finish.forEach(resolve => resolve(null));
  await Promise.all(pending);
  h.peer.mockResolvedValue(null);
  expect(await open()).toBeNull();
  expect(h.peer).toHaveBeenCalledTimes(5);
});

it('shares file queue/progress with duplicate readers and cancels only the last consumer', async () => {
  await open();
  const reader = await h.bridge.mock.calls[0][2]({});
  let finish!: (value: any) => void;
  h.peer.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const one = new AbortController(), two = new AbortController();
  const activity1 = Object.assign(vi.fn(), { signal: one.signal });
  const activity2 = Object.assign(vi.fn(), { signal: two.signal });
  const write1 = vi.fn(), write2 = vi.fn();
  const pending1 = reader.read(metadata.size - 4, metadata.size - 1, write1, activity1);
  const rejected = expect(pending1).rejects.toThrow('FILE_PEER_CANCELLED');
  const pending2 = reader.read(metadata.size - 4, metadata.size - 1, write2, activity2);
  expect(activity1).toHaveBeenLastCalledWith('queued', 0);
  expect(activity2).toHaveBeenLastCalledWith('queued', 0);
  const call = h.peer.mock.calls[1];
  call[5](); call[4](2, 4);
  expect(activity1).toHaveBeenLastCalledWith('active', 2);
  expect(activity2).toHaveBeenLastCalledWith('active', 2);
  one.abort(); await rejected;
  expect(call[3].aborted).toBe(false);
  h.bytes.mockResolvedValueOnce(new Uint8Array(4));
  finish({ ...metadata, size: 4 }); await pending2;
  expect(write1).not.toHaveBeenCalled(); expect(write2).toHaveBeenCalledOnce();
  expect(h.peer).toHaveBeenCalledTimes(2);

  h.peer.mockImplementationOnce((_d, _u, _r, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('FILE_PEER_CANCELLED')));
  }));
  const three = new AbortController(), activity3 = Object.assign(vi.fn(), { signal: three.signal });
  const pending3 = reader.read(1024 * 1024, 1024 * 1024 + 1, vi.fn(), activity3);
  const rejected3 = expect(pending3).rejects.toThrow('FILE_PEER_CANCELLED');
  three.abort(); await rejected3;
  expect(h.peer.mock.calls[2][3].aborted).toBe(true);
});

it('publishes the prepared prefix immediately and only fetches missing bytes for older native ranges', async () => {
  const prefix = 128 * 1024;
  const fast = Object.assign(vi.fn(async (start: number, end: number) =>
    new Uint8Array(end - start + 1).fill(start ? 9 : 7)), { close: vi.fn() });
  await openPeerMediaStream('device', 'video', metadata, () => true, undefined, undefined, fast);
  expect(fast).toHaveBeenCalledOnce();
  expect(fast).toHaveBeenCalledWith(0, prefix - 1, expect.anything(), expect.any(Function));
  const reader = await h.bridge.mock.calls[0][2]({});
  expect(reader).toMatchObject({ prefixBytes: prefix, blockBytes: 256 * 1024 });
  const output = new Uint8Array(6);
  const write = (bytes: Uint8Array, offset: number) => output.set(bytes, offset);
  await reader.read(prefix - 2, prefix + 3, write);
  expect(output).toEqual(Uint8Array.of(7, 7, 9, 9, 9, 9));
  expect(fast).toHaveBeenLastCalledWith(prefix, prefix + 3, expect.anything(), expect.any(Function));
  await reader.read(0, 5, write);
  expect(output).toEqual(new Uint8Array(6).fill(7));
  expect(fast).toHaveBeenCalledTimes(2);
  expect(h.peer).not.toHaveBeenCalled();
  await reader.close();
  expect(fast.close).toHaveBeenCalledOnce();
});

it.each([true, false])('lets the start watcher see forwarded ranges only while a fast-read stream is open (fast reader: %s)', async withFastReader => {
  const url = `http://127.0.0.1:5678/${withFastReader ? 'f' : 'n'}`;
  h.bridge.mockResolvedValueOnce({ isOpen: () => false, url });
  const fast = Object.assign(vi.fn(async (start: number, end: number) => new Uint8Array(end - start + 1)), { close: vi.fn() });
  await openPeerMediaStream('device', 'video', metadata, () => true, undefined, undefined, withFastReader ? fast : undefined);
  const reader = await h.bridge.mock.calls[0][2]({});
  const watcher = watchPeerPlaybackStart(url, () => 10, () => false);
  try {
    expect(watcher.stage()).toBe(withFastReader ? 'none' : 'unwatched');
    reader.served?.(0, 99);
    expect(watcher.stage()).toBe(withFastReader ? 'opening' : 'unwatched');
  } finally {
    watcher.stop();
    await reader.close();
  }
  expect(watcher.stage()).toBe('unwatched');
});

it('rejects a corrupt prepared prefix and falls back only when the fast reader declines', async () => {
  const fast = Object.assign(vi.fn().mockResolvedValueOnce(new Uint8Array(1)).mockResolvedValue(null), { close: vi.fn() });
  const start = () => openPeerMediaStream('device', 'video', metadata, () => true, undefined, undefined, fast);
  await expect(start()).rejects.toThrow('FILE_PEER_SIZE');
  expect(h.peer).not.toHaveBeenCalled();
  expect(h.create).not.toHaveBeenCalled();
  await start();
  expect(h.peer).toHaveBeenCalledOnce();
  expect(h.peer.mock.calls[0][2]).toEqual({ start: 0, end: 128 * 1024 - 1, version: metadata.version });
});

it('does not start a legacy transfer after a pending fast probe is cancelled', async () => {
  const controller = new AbortController();
  const fast = Object.assign(vi.fn(async () => { controller.abort(); return null; }), { close: vi.fn() });
  await expect(openPeerMediaStream('device', 'video', metadata, () => true, controller.signal, undefined, fast))
    .rejects.toThrow('FILE_PEER_CANCELLED');
  expect(h.peer).not.toHaveBeenCalled();
  expect(h.create).not.toHaveBeenCalled();
});

it('lets playback finish first, downloads only the hole and shares the completed local video', async () => {
  const url = 'http://127.0.0.1:3000/clip';
  const release = vi.fn();
  h.bridge.mockResolvedValueOnce({ url, size: metadata.size, isOpen: () => true, retain: () => release });
  const prefix = metadata.size / 2;
  const hole = prefix + 12;
  let front = 0;
  const cache = {
    snapshot: () => ({
      bytes: front + 12, start: front, limit: metadata.size - 12,
      uri: front === metadata.size - 12 ? 'file:///full.part' : undefined,
    }),
    write: (start: number, data: Uint8Array) => { expect(start).toBe(front); front += data.length; },
    read: () => undefined, close: vi.fn(),
  };
  await openPeerMediaStream('device', 'video', metadata, () => true, undefined, undefined, undefined, cache);
  const reader = await h.bridge.mock.calls[0][2]({});
  const playing = reader.read(prefix, hole - 1, vi.fn());
  const copy = vi.fn(async () => 'file:///share/video.mp4');
  const progress = vi.fn();
  const download = peerVideoDownload(url)!;
  const pending = download(new AbortController().signal, progress, copy);
  expect(h.peer).toHaveBeenCalledTimes(2);
  await playing;
  expect(await pending).toBe('file:///share/video.mp4');
  expect(progress).toHaveBeenNthCalledWith(1, prefix + 12, metadata.size);
  expect(progress).toHaveBeenLastCalledWith(metadata.size, metadata.size);
  expect(copy).toHaveBeenCalledWith('file:///full.part');
  expect(release).toHaveBeenCalledOnce();
  expect(h.peer.mock.calls[2][2].start).toBe(hole);
  expect(h.peer.mock.calls.at(-1)![2].end).toBe(metadata.size - 13);
  const count = h.peer.mock.calls.length;
  await download(new AbortController().signal, progress, copy);
  expect(h.peer).toHaveBeenCalledTimes(count);
  await reader.close();
  expect(peerVideoDownload(url)).toBeUndefined();
});

it('releases a cancelled video export without waiting for playback or aborting its read', async () => {
  const url = 'http://127.0.0.1:3000/cancel-export';
  const release = vi.fn();
  h.bridge.mockResolvedValueOnce({ url, size: metadata.size, isOpen: () => true, retain: () => release });
  const cache = {
    snapshot: () => ({ bytes: 12, start: 0, limit: metadata.size - 12 }),
    write: vi.fn(), read: () => undefined, close: vi.fn(),
  };
  await openPeerMediaStream('device', 'video', metadata, () => true, undefined, undefined, undefined, cache);
  const reader = await h.bridge.mock.calls[0][2]({});
  let completePlayback!: (value: typeof metadata) => void;
  h.peer.mockImplementationOnce(() => new Promise(resolve => { completePlayback = resolve; }));
  const write = vi.fn();
  const playing = reader.read(metadata.size - 4, metadata.size - 1, write);
  const controller = new AbortController();
  const copy = vi.fn(async () => 'file:///share/clip.mp4');
  const progress = vi.fn();
  const pending = peerVideoDownload(url)!(controller.signal, progress, copy);
  const outcome = expect(pending).rejects.toThrow('FILE_PEER_CANCELLED');
  try {
    expect(progress).toHaveBeenCalledOnce();
    controller.abort();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce(), { timeout: 100, interval: 10 });
    await outcome;
    expect(h.peer.mock.calls[1][3].aborted).toBe(false);
    expect(h.peer).toHaveBeenCalledTimes(2);
    expect(copy).not.toHaveBeenCalled();
  } finally {
    h.bytes.mockResolvedValueOnce(new Uint8Array(4));
    completePlayback({ ...metadata, size: 4 });
    await playing;
    await outcome;
    await reader.close();
  }
  expect(write).toHaveBeenCalledOnce();
});
