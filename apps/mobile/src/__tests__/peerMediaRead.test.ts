import { describe, expect, it, vi } from 'vitest';
import { FILE_PEER_START_BYTES as HEAD, FILE_PEER_WRITE_BATCH_BYTES as BLOCK, type FilePeerRange } from '@cindy/device-link';
import { createPlaybackReader } from '@/device-link/peerMediaRead';
import { installPeerStreamTransport } from '@/device-link/peerFileRegistry';

function sample(blocks = 5) {
  const data = Buffer.alloc(HEAD + BLOCK * blocks + 77);
  for (let index = 0; index < data.length; index++) data[index] = index % 251;
  const version = 'a'.repeat(64);
  const reply = (start: number, end: number) => ({
    size: data.length, version, mimeType: 'video/mp4', ossKey: '',
    playbackBase64: data.subarray(start, end + 1).toString('base64'), playbackOffset: start,
  });
  const fetch = vi.fn(async ({ start, end }: FilePeerRange, _signal: AbortSignal) => reply(start, end));
  const first = reply(0, HEAD - 1);
  return { data, reply, first, fetch };
}

describe('versioned playback windows', () => {
  it.each([['relay', 2], ['direct', 4]] as const)('reuses the prefix and limits speculative %s transfers', async (path, limit) => {
    const { first, data, fetch } = sample();
    const uninstall = installPeerStreamTransport(() => true, () => path);
    const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    try {
      expect(Buffer.from((await read(0, HEAD - 1))!).equals(data.subarray(0, HEAD))).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      const next = read(HEAD, HEAD + BLOCK - 1);
      expect(fetch).toHaveBeenCalledTimes(limit);
      const [firstBlock, overlapping] = await Promise.all([next, read(HEAD + 1, HEAD + 7)]);
      expect(Buffer.from(firstBlock!).equals(data.subarray(HEAD, HEAD + BLOCK))).toBe(true);
      expect(Buffer.from(overlapping!)).toEqual(data.subarray(HEAD + 1, HEAD + 8));
      for (let start = HEAD + BLOCK; start < data.length; start += BLOCK) {
        const end = Math.min(start + BLOCK, data.length) - 1;
        expect(Buffer.from((await read(start, end))!).equals(data.subarray(start, end + 1))).toBe(true);
      }
      expect(fetch.mock.calls.map(([r]) => r.start)).toEqual(Array.from({ length: 6 }, (_, i) => HEAD + BLOCK * i));
    } finally { read.close(); uninstall(); }
  });

  it('increases relay read-ahead only after sustained fast blocks and keeps adjacent blocks through a slowdown', async () => {
    const { first, data, fetch } = sample(16);
    const uninstall = installPeerStreamTransport(() => true, () => 'relay');
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    try {
      const requests = [];
      for (let i = 0; i < 10; i++) {
        const start = HEAD + i * BLOCK;
        const pending = read(start, start + BLOCK - 1);
        requests.push(fetch.mock.calls.length);
        now += i === 5 ? 1900 : 700;
        expect(Buffer.from((await pending)!).equals(data.subarray(start, start + BLOCK))).toBe(true);
      }
      expect(requests).toEqual([2, 3, 4, 6, 8, 9, 9, 9, 10, 11]);
      expect(fetch.mock.calls.map(([range]) => range.start)).toEqual(Array.from({ length: 11 }, (_, i) => HEAD + i * BLOCK));
    } finally { read.close(); clock.mockRestore(); uninstall(); }
  });

  it.each(['relay', null] as const)('keeps slow or unknown routes at two blocks (%s)', async path => {
    const { first, fetch } = sample(12);
    const uninstall = installPeerStreamTransport(() => true, () => path);
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    try {
      for (let i = 0; i < 9; i++) {
        const start = HEAD + i * BLOCK;
        const pending = read(start, start + BLOCK - 1);
        now += path && i % 2 === 0 ? 1300 : 500;
        await pending;
        expect(fetch).toHaveBeenCalledTimes(i + 2);
      }
    } finally { read.close(); clock.mockRestore(); uninstall(); }
  });

  it('does not carry increased read-ahead across route changes', async () => {
    const { first, fetch } = sample(20);
    let path: 'direct' | 'relay' = 'relay';
    const uninstall = installPeerStreamTransport(() => true, () => path);
    const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    const block = (index: number) => read(HEAD + index * BLOCK, HEAD + (index + 1) * BLOCK - 1);
    try {
      for (let i = 0; i < 5; i++) await block(i);
      expect(fetch).toHaveBeenCalledTimes(8);
      path = 'direct';
      await block(9);
      expect(fetch).toHaveBeenCalledTimes(12);
      path = 'relay';
      await block(14);
      expect(fetch).toHaveBeenCalledTimes(14);
    } finally { read.close(); uninstall(); }
  });

  it('supports legacy native 1 MiB requests spanning the prefix, unaligned seeks and short tails', async () => {
    const { first, data, fetch } = sample();
    const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    for (const [start, end] of [[0, 1048575], [data.length - 17, data.length - 1], [HEAD - 23, HEAD + BLOCK + 23]]) {
      expect(Buffer.from((await read(start, end))!).equals(data.subarray(start, end + 1))).toBe(true);
    }
    await expect(read(0, 1048576)).rejects.toThrow('FILE_PEER_RANGE');
    read.close();
    await expect(read(0, 1)).rejects.toThrow('FILE_PEER_CANCELLED');
  });

  it('does not accept bytes for other versions, offsets or sessions', async () => {
    const { first, reply, fetch } = sample();
    expect(createPlaybackReader('mac', { ...first, playbackBase64: undefined }, 1, () => true, fetch)).toBeUndefined();
    const block = reply(HEAD, HEAD + BLOCK - 1);
    for (const result of [{ ...block, version: 'b'.repeat(64) }, { ...block, playbackOffset: 0 },
      { ...block, playbackBase64: 'AA==' }]) {
      fetch.mockResolvedValueOnce(result);
      const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
      await expect(read(HEAD, HEAD + 10)).rejects.toThrow(/FILE_PEER_(BLOCK|CHANGED)/);
      read.close();
    }
    let current = true;
    const read = createPlaybackReader('mac', first, 1, () => current, fetch)!;
    const pending = read(HEAD, HEAD + BLOCK - 1);
    current = false;
    await expect(pending).rejects.toThrow('FILE_PEER_CANCELLED');
    read.close();
    const next = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    const late = next(HEAD, HEAD + BLOCK - 1);
    next.close();
    expect(fetch.mock.calls.at(-1)?.[1].aborted).toBe(true);
    await expect(late).rejects.toThrow('FILE_PEER_CANCELLED');
  });

  it('cancels obsolete reads and keeps overlapping consumers alive', async () => {
    const { first, fetch } = sample();
    const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
    const a = new AbortController();
    const b = new AbortController();
    const obsolete = read(HEAD, HEAD + 4, a.signal);
    const shared = read(HEAD + 1, HEAD + 4, b.signal);
    a.abort();
    expect(fetch.mock.calls[0][1].aborted).toBe(false);
    await expect(obsolete).rejects.toThrow('FILE_PEER_CANCELLED');
    expect(await shared).toHaveLength(4);
    const pending = read(HEAD + BLOCK, HEAD + BLOCK + 4, b.signal);
    b.abort();
    expect(fetch.mock.calls[1][1].aborted).toBe(true);
    await expect(pending).rejects.toThrow('FILE_PEER_CANCELLED');
    read.close();
  });
});

it('returns to ticketed reads once after reconnecting to an older host with the same file', async () => {
  const { first } = sample();
  const fetch = vi.fn(async () => ({ size: first.size, version: first.version, mimeType: first.mimeType, transferRequired: true, ossKey: '' }));
  const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
  expect(await read(HEAD, HEAD + 10)).toBeNull();
  expect(await read(HEAD + BLOCK, HEAD + BLOCK + 10)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  read.close();
});

it('prioritizes demand over lookahead and serves verified data again across a seek', async () => {
  const { first, data, reply } = sample(12);
  const uninstall = installPeerStreamTransport(() => true, () => 'relay');
  const fetch = vi.fn(async ({ start, end }: FilePeerRange, _signal: AbortSignal, _background?: boolean) => reply(start, end));
  const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
  try {
    await read(HEAD, HEAD + BLOCK - 1);
    expect(fetch.mock.calls.map(row => row[2])).toEqual([false, true]);
    await read(HEAD + BLOCK * 8, HEAD + BLOCK * 8 + 9);
    expect(fetch.mock.calls[2]![2]).toBe(false);
    expect((await read(HEAD, HEAD + 19))!).toEqual(new Uint8Array(data.subarray(HEAD, HEAD + 20)));
    expect(fetch).toHaveBeenCalledTimes(3);
  } finally { read.close(); uninstall(); }
  await expect(read(HEAD, HEAD + 10)).rejects.toThrow('FILE_PEER_CANCELLED');
});

it('bounds replay and refuses to splice original bytes into a rendition', async () => {
  const { first, fetch } = sample(17);
  const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
  try {
    for (let i = 0; i < 15; i++) await read(HEAD + BLOCK * i, HEAD + BLOCK * i + 1);
    await read(HEAD, HEAD + 1);
    expect(fetch).toHaveBeenCalledTimes(15);
    await read(HEAD + BLOCK * 2, HEAD + BLOCK * 2 + 1);
    expect(fetch).toHaveBeenCalledTimes(16);
  } finally { read.close(); }
  const preview = createPlaybackReader('mac', { ...first, playbackPreview: 'mobile' }, 1, () => true, fetch)!;
  try { await expect(preview(HEAD, HEAD + 1)).rejects.toThrow('FILE_PEER_CHANGED'); }
  finally { preview.close(); }
});

it('allows the next seek request to share a short range once it has been sent', async () => {
  const { first, reply } = sample();
  const off = installPeerStreamTransport(() => true, () => 'relay');
  const result = Promise.withResolvers<ReturnType<typeof reply>>();
  const fetch = vi.fn((_range: FilePeerRange, _signal: AbortSignal, _background?: boolean, dispatched?: () => void) => {
    dispatched?.();
    return result.promise;
  });
  const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
  try {
    const controller = new AbortController();
    const probe = read(HEAD + 2048, HEAD + 4095, controller.signal);
    controller.abort();
    const next = read(HEAD + 5120, HEAD + 5200);
    expect(fetch).toHaveBeenCalledOnce();
    result.resolve(reply(HEAD, HEAD + BLOCK - 1));
    await expect(probe).rejects.toThrow('FILE_PEER_CANCELLED');
    expect(await next).toHaveLength(81);
  } finally { read.close(); off(); }
});

it('keeps download cache fills in the background without prefetching or cancelling playback reads', async () => {
  const { first, reply } = sample(10);
  const off = installPeerStreamTransport(() => true, () => 'relay');
  const fetch = vi.fn(async ({ start, end }: FilePeerRange, _signal: AbortSignal, _background?: boolean) => reply(start, end));
  const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
  try {
    await read(HEAD, HEAD + BLOCK - 1);
    await read(HEAD + 7 * BLOCK, HEAD + 8 * BLOCK - 1, undefined, undefined, true);
    expect(fetch.mock.calls.map(([range, , background]) => [range.start, background])).toEqual([
      [HEAD, false], [HEAD + BLOCK, true], [HEAD + 7 * BLOCK, true],
    ]);
    expect(fetch.mock.calls[1][1].aborted).toBe(false);
  } finally { read.close(); off(); }
});

it.each(['ahead', 'download'])('promotes a queued %s block without a second fetch', async mode => {
  const { first, reply } = sample();
  const uninstall = installPeerStreamTransport(() => true, () => 'relay');
  const offset = mode === 'ahead' ? HEAD + BLOCK : HEAD;
  let deliver!: () => void;
  const pending = new Promise<void>(done => { deliver = done; });
  const fetch = vi.fn(async ({ start, end }: FilePeerRange, _signal: AbortSignal, _background?: boolean,
    _dispatched?: () => void, _demand?: () => boolean) => {
    if (start === offset) await pending;
    return reply(start, end);
  });
  const read = createPlaybackReader('mac', first, 1, () => true, fetch)!;
  const download = mode === 'download' ? read(offset, offset + BLOCK - 1, undefined, undefined, true) : undefined;
  if (!download) await read(HEAD, HEAD + BLOCK - 1);
  const called = fetch.mock.calls.find(([r]) => r.start === offset)!;
  const before = called[4]?.();
  const playback = read(offset, offset + 10);
  const promoted = called[4]?.();
  deliver();
  await Promise.all([download, playback]);
  read.close(); uninstall();
  expect(fetch.mock.calls.filter(([r]) => r.start === offset)).toHaveLength(1);
  expect([before, promoted]).toEqual([false, true]);
});
