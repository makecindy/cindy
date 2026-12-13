import { beforeEach, expect, it, vi } from 'vitest';
const peer = vi.hoisted(() => vi.fn());
const bytes = vi.hoisted(() => vi.fn());
vi.mock('../filePeer', () => ({ tryPeerFileRange: peer }));
vi.mock('node:fs', () => ({ promises: { readFile: bytes } }));
import { openRemotePeerMediaStream, PEER_STREAM_INITIAL_PROBE_BYTES } from '../peerMediaStream';
const metadata = { ossKey: '', size: 3 * 1024 * 1024 + 9, mimeType: 'video/mp4', version: 'a'.repeat(64) };
const dispose = vi.fn(async () => {});
beforeEach(() => {
  vi.clearAllMocks();
  peer.mockImplementation(async (_device, _url, _invoke, range) => ({ path: range, dispose }));
  bytes.mockImplementation(async range => Buffer.alloc(range.end - range.start + 1, range.start % 251));
});
const open = (current = () => true, signal?: AbortSignal) =>
  openRemotePeerMediaStream('device', 'cindy-media://video', vi.fn(), metadata, current, signal);
it('serves a tail seek without fetching the intervening video and preserves the initial probe buffer', async () => {
  const stream = (await open())!;
  expect(peer).toHaveBeenCalledTimes(1);
  expect(peer.mock.calls[0][3]).toEqual({
    start: 0,
    end: PEER_STREAM_INITIAL_PROBE_BYTES - 1,
    version: metadata.version,
  });
  const initial = await stream.serve('bytes=0-1');
  expect(Array.from(new Uint8Array(await initial.arrayBuffer()))).toEqual([0, 0]);
  expect(peer).toHaveBeenCalledTimes(1);
  const response = await stream.serve('bytes=-9');
  expect(response.status).toBe(206);
  expect(response.headers.get('content-range')).toBe(`bytes ${metadata.size - 9}-${metadata.size - 1}/${metadata.size}`);
  expect((await response.arrayBuffer()).byteLength).toBe(9);
  expect(peer.mock.calls[1][3]).toEqual({ start: metadata.size - 9, end: metadata.size - 1, version: metadata.version });
  expect(dispose).toHaveBeenCalledTimes(2);
  const backToStart = await stream.serve('bytes=0-15');
  expect((await backToStart.arrayBuffer()).byteLength).toBe(16);
  expect(peer).toHaveBeenCalledTimes(2);
});
it('serves an open-ended metadata probe from the initial buffer without triggering extra peer reads', async () => {
  const stream = (await open())!;
  expect(peer).toHaveBeenCalledTimes(1);
  const response = await stream.serve('bytes=0-');
  const reader = response.body!.getReader();
  const firstChunk = await reader.read();
  expect(firstChunk.done).toBe(false);
  expect(firstChunk.value?.byteLength).toBe(PEER_STREAM_INITIAL_PROBE_BYTES);
  expect(peer).toHaveBeenCalledTimes(1);
  await reader.cancel();
  expect(peer).toHaveBeenCalledTimes(1);
  expect(stream.isAvailable()).toBe(true);
});
it('prefetches one range ahead during sequential playback and cancels cleanly if abandoned', async () => {
  const stream = (await open())!;
  const response = await stream.serve('bytes=0-');
  const reader = response.body!.getReader();
  const c0 = await reader.read();
  expect(c0.value?.byteLength).toBe(PEER_STREAM_INITIAL_PROBE_BYTES);
  expect(peer).toHaveBeenCalledTimes(1);

  let resolvePrefetch!: (value: unknown) => void;
  peer
    .mockImplementationOnce(async (_device, _url, _invoke, range) => ({ path: range, dispose }))
    .mockImplementationOnce(() => new Promise(resolve => { resolvePrefetch = resolve; }));

  const c1 = await reader.read();
  expect(c1.value?.byteLength).toBe(1024 * 1024);
  expect(peer).toHaveBeenCalledTimes(3);
  expect(peer.mock.calls[1][3]).toEqual({
    start: PEER_STREAM_INITIAL_PROBE_BYTES,
    end: PEER_STREAM_INITIAL_PROBE_BYTES + 1024 * 1024 - 1,
    version: metadata.version,
  });
  expect(peer.mock.calls[2][3]).toEqual({
    start: PEER_STREAM_INITIAL_PROBE_BYTES + 1024 * 1024,
    end: PEER_STREAM_INITIAL_PROBE_BYTES + 2 * 1024 * 1024 - 1,
    version: metadata.version,
  });
  const prefetchSignal = peer.mock.calls[2][4] as AbortSignal;
  await reader.cancel();
  expect(prefetchSignal.aborted).toBe(true);
  resolvePrefetch(null);
  await Promise.resolve();
  expect(stream.isAvailable()).toBe(true);
});
it('rejects an unsatisfiable range without another transfer', async () => {
  const stream = (await open())!;
  expect((await stream.serve(`bytes=${metadata.size}-`)).status).toBe(416);
  expect(peer).toHaveBeenCalledTimes(1);
});
it('returns null for an old or unavailable peer before publishing an HTTP stream', async () => {
  expect(await openRemotePeerMediaStream('device', 'video', vi.fn(),
    { ...metadata, size: 2 * 1024 ** 3 + 1 }, () => true)).toBeNull();
  expect(peer).not.toHaveBeenCalled();
  peer.mockResolvedValue(null);
  expect(await open()).toBeNull();
  expect(bytes).not.toHaveBeenCalled();
});
it('rejects a revoked owner and disposes a pending range completed after cancellation', async () => {
  let current = true;
  const stream = (await open(() => current))!;
  current = false;
  await expect(stream.serve(null)).rejects.toThrow('FILE_PEER_CANCELLED');
  const abort = new AbortController();
  bytes.mockImplementationOnce(async () => { abort.abort(); return Buffer.alloc(PEER_STREAM_INITIAL_PROBE_BYTES); });
  await expect(open(() => true, abort.signal)).rejects.toThrow('FILE_PEER_CANCELLED');
  expect(dispose).toHaveBeenCalledTimes(2);
});
it('cancels the active file read when the player abandons its response', async () => {
  const stream = (await open())!;
  let complete!: (value: unknown) => void;
  peer.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const response = await stream.serve('bytes=1048576-1048580');
  const reader = response.body!.getReader();
  const pending = reader.read();
  await Promise.resolve();
  const signal = peer.mock.calls[1][4] as AbortSignal;
  await reader.cancel();
  expect(signal.aborted).toBe(true);
  complete({ path: {}, dispose });
  await pending;
  expect(stream.isAvailable()).toBe(true);
});
it('hands off seamlessly to fallbackStream when a subsequent range fails after the 256 KiB probe succeeds', async () => {
  const probeSize = PEER_STREAM_INITIAL_PROBE_BYTES;
  const totalSize = probeSize + 16;
  const videoMeta = { ...metadata, size: totalSize };
  const probeData = Buffer.alloc(probeSize, 0x11);
  const tailData = Buffer.alloc(16, 0x22);
  bytes.mockResolvedValueOnce(probeData);
  peer
    .mockImplementationOnce(async (_device, _url, _invoke, range) => ({ path: range, dispose }))
    .mockResolvedValueOnce(null);

  const fallbackStream = vi.fn(async (rangeHeader: string) => {
    expect(rangeHeader).toBe(`bytes=${probeSize}-${totalSize - 1}`);
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(tailData.subarray(0, 8));
        controller.enqueue(tailData.subarray(8));
        controller.close();
      },
    });
  });

  const stream = (await openRemotePeerMediaStream(
    'device',
    'cindy-media://video',
    vi.fn(),
    videoMeta,
    () => true,
    undefined,
    fallbackStream,
  ))!;
  const response = await stream.serve('bytes=0-');
  expect(response.status).toBe(206);
  expect(response.headers.get('content-length')).toBe(String(totalSize));
  const received = Buffer.from(await response.arrayBuffer());
  expect(received.equals(Buffer.concat([probeData, tailData]))).toBe(true);
  expect(fallbackStream).toHaveBeenCalledTimes(1);
  expect(stream.isAvailable()).toBe(false);
});
it('cancels the fallbackStream reader when the player abandons the response mid-handoff', async () => {
  const probeSize = PEER_STREAM_INITIAL_PROBE_BYTES;
  const totalSize = probeSize + 64;
  const videoMeta = { ...metadata, size: totalSize };
  bytes.mockResolvedValueOnce(Buffer.alloc(probeSize, 0x33));
  peer
    .mockImplementationOnce(async (_device, _url, _invoke, range) => ({ path: range, dispose }))
    .mockResolvedValueOnce(null);

  const cancelFallback = vi.fn();
  const fallbackStream = vi.fn(async () => new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Buffer.alloc(16, 0x44));
    },
    cancel: cancelFallback,
  }));

  const stream = (await openRemotePeerMediaStream(
    'device',
    'cindy-media://video',
    vi.fn(),
    videoMeta,
    () => true,
    undefined,
    fallbackStream,
  ))!;
  const response = await stream.serve('bytes=0-');
  const reader = response.body!.getReader();
  expect((await reader.read()).value?.byteLength).toBe(probeSize);
  expect((await reader.read()).value?.byteLength).toBe(16);
  await reader.cancel();
  expect(cancelFallback).toHaveBeenCalledTimes(1);
  expect(stream.isAvailable()).toBe(false);
});
