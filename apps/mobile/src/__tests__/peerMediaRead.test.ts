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
