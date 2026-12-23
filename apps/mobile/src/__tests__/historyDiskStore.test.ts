import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import { HistoryDiskStore, HISTORY_DISK_BUDGET_BYTES, HISTORY_DISK_DOCUMENT_BUDGET_BYTES, HISTORY_DISK_ITEM_BYTES, historyExactValueBytes, historyValueBytes, measureAndDigestUtf8, type HistoryDiskIO } from '../session/historyDiskStore';

const sha256 = async (text: string) => createHash('sha256').update(text).digest('hex');
function fixture(budget = HISTORY_DISK_BUDGET_BYTES) {
  const files = new Map<string, string>();
  const io: HistoryDiskIO = {
    read: vi.fn(async name => files.get(name) ?? null),
    write: vi.fn(async (name, text) => { files.set(name, text); }),
    remove: vi.fn(async name => { files.delete(name); }),
    files: vi.fn(async () => [...files.keys()]),
  };
  return { files, io, cache: new HistoryDiskStore(io, sha256, budget) };
}
const current = () => true;
describe('history disk cache', () => {
  it('budgets six JSON escape bytes per Unicode line separator near the item limit', () => {
    const text = '\u2028\u2029'.repeat(Math.floor(HISTORY_DISK_ITEM_BYTES / 12));
    expect(historyExactValueBytes(text, HISTORY_DISK_ITEM_BYTES - 8)).toBe(Infinity);
  });
  it('bounds nested accounting without copying or visiting the remaining details', () => {
    const late = vi.fn(() => 'must not visit');
    const value = ['x'.repeat(1000), { get content() { return late(); } }];
    expect(historyValueBytes(value, 100)).toBe(Infinity);
    expect(late).not.toHaveBeenCalled();
    const small = { text: '\u0000中😀', values: [null, true, 1] };
    expect(historyValueBytes(small, 10000)).toBeGreaterThan(new TextEncoder().encode(JSON.stringify(small)).length);
    const fiveMibAscii = 'a'.repeat(5 * 1024 * 1024);
    expect(historyValueBytes(fiveMibAscii, HISTORY_DISK_ITEM_BYTES)).toBeLessThanOrEqual(HISTORY_DISK_ITEM_BYTES);
    expect(historyValueBytes('a'.repeat(HISTORY_DISK_ITEM_BYTES + 1), HISTORY_DISK_ITEM_BYTES)).toBe(Infinity);
  });
  it('rejects a giant string before encoding and does not read oversized legacy bodies', async () => {
    const h = fixture(HISTORY_DISK_BUDGET_BYTES);
    await h.cache.write('big', 'x'.repeat(HISTORY_DISK_ITEM_BYTES + 1), current);
    expect(h.io.write).not.toHaveBeenCalled();
    h.files.set('index.json', JSON.stringify({ old: { file: 'view-old.json', bytes: HISTORY_DISK_ITEM_BYTES + 1, accessed: 1 } }));
    h.files.set('view-old.json', 'large legacy body');
    expect(await new HistoryDiskStore(h.io, sha256).read('old', current)).toBeNull();
    expect(h.io.read).not.toHaveBeenCalledWith('view-old.json');
  });
  it('has no total quota and survives a new store without reading every body', async () => {
    expect(HISTORY_DISK_BUDGET_BYTES).toBe(Infinity);
    const h = fixture();
    await h.cache.write('first', 'hello', current);
    await h.cache.write('second', 'world', current);
    vi.mocked(h.io.read).mockClear();
    const restarted = new HistoryDiskStore(h.io, sha256);
    expect(await restarted.read('first', current)).toBe('hello');
    expect(h.io.read).toHaveBeenCalledTimes(2);
  });
  it('reads cached conversations without index writes, but persists missing-file cleanup', async () => {
    const h = fixture();
    await h.cache.write('chat', 'saved conversation', current);
    vi.mocked(h.io.write).mockClear();
    for (let i = 0; i < 20; i++) expect(await h.cache.read('chat', current)).toBe('saved conversation');
    expect(h.io.write).not.toHaveBeenCalled();
    const index = JSON.parse(h.files.get('index.json')!);
    h.files.delete(index.chat.file);
    expect(await h.cache.read('chat', current)).toBeNull();
    expect(JSON.parse(h.files.get('index.json')!)).not.toHaveProperty('chat');
  });
  it('retains existing history above the old GiB quota when adding another view', async () => {
    const h = fixture();
    const index: Record<string, unknown> = {};
    for (let i = 0; i < 140; i++) {
      const file = `view-${i}.json`;
      h.files.set(file, 'existing');
      index[String(i)] = { file, bytes: HISTORY_DISK_ITEM_BYTES, accessed: i };
    }
    h.files.set('index.json', JSON.stringify(index));
    await h.cache.write('new', 'new body', current);
    expect(await h.cache.read('0', current)).toBe('existing');
    expect(h.io.remove).not.toHaveBeenCalled();
  });
  it('retains more than eight views and evicts by actual UTF-8 bytes', async () => {
    const h = fixture(30);
    for (let i = 0; i < 10; i++) await h.cache.write(String(i), '中', current);
    expect(await h.cache.read('0', current)).toBe('中');
    await h.cache.write('big', '中'.repeat(10), current);
    expect(await h.cache.read('0', current)).toBeNull();
    expect(await h.cache.read('big', current)).toBe('中'.repeat(10));
  });
  it('does not replace a good snapshot with an oversized write', async () => {
    const h = fixture(5);
    expect(await h.cache.write('s', 'good', current)).toBe(true);
    expect(await h.cache.write('s', 'oversized', current)).toBe(false);
    expect(await h.cache.read('s', current)).toBe('good');
  });
  it('clears only the selected scope and survives restart', async () => {
    const h = fixture();
    await h.cache.write('a', 'one', current);
    await h.cache.write('b', 'two', current);
    await h.cache.clear(key => key === 'a');
    const restarted = new HistoryDiskStore(h.io, sha256);
    expect(await restarted.read('a', current)).toBeNull();
    expect(await restarted.read('b', current)).toBe('two');
  });
  it('revokes an in-flight body write before clear can run', async () => {
    const h = fixture();
    let release!: () => void;
    const original = h.io.write;
    h.io.write = vi.fn(async (name, text) => {
      if (name.startsWith('view-')) await new Promise<void>(done => { release = done; });
      await original(name, text);
    });
    const write = h.cache.write('s', 'secret', current);
    await vi.waitFor(() => expect(release).toBeDefined());
    const clear = h.cache.clear();
    release();
    await Promise.all([write, clear]);
    expect(await write).toBe(false);
    expect(await h.cache.read('s', current)).toBeNull();
    expect([...h.files.keys()]).toEqual(['index.json']);
  });
  it('does not deliver a late read after its owner changes', async () => {
    const h = fixture();
    await h.cache.write('s', 'old owner', current);
    let active = true;
    const original = h.io.read;
    h.io.read = async name => { const value = await original(name); active = false; return value; };
    expect(await h.cache.read('s', () => active)).toBeNull();
  });
  it('retries a failed index warmup without sweeping valid history or overwriting the index', async () => {
    const h = fixture();
    await h.cache.write('a', 'first', current);
    await h.cache.write('b', 'second', current);
    const restarted = new HistoryDiskStore(h.io, sha256);
    vi.mocked(h.io.files).mockClear();
    vi.mocked(h.io.write).mockClear();
    vi.mocked(h.io.read).mockRejectedValueOnce(Error('temporarily unavailable'));
    await restarted.warm();
    expect(h.io.files).not.toHaveBeenCalled();
    expect(h.io.remove).not.toHaveBeenCalled();
    expect(h.io.write).not.toHaveBeenCalled();
    expect(restarted.peek('a')).toBeNull();
    expect(await restarted.read('a', current)).toBe('first');
    expect(await restarted.read('b', current)).toBe('second');
    expect(h.io.files).toHaveBeenCalledTimes(1);
  });
  it('preserves unrelated history on a failed scoped clear and allows a full clear without a readable index', async () => {
    const h = fixture();
    await h.cache.write('a', 'first', current);
    await h.cache.write('b', 'second', current);
    const restarted = new HistoryDiskStore(h.io, sha256);
    const read = vi.mocked(h.io.read).mockClear();
    read.mockRejectedValueOnce(Error('busy')).mockRejectedValueOnce(Error('busy'));
    await expect(restarted.clear(key => key === 'a')).rejects.toThrow('busy');
    expect(read).toHaveBeenCalledTimes(2);
    expect(h.io.remove).not.toHaveBeenCalled();
    read.mockRejectedValueOnce(Error('busy'));
    await restarted.clear(key => key === 'a');
    expect(await restarted.read('a', current)).toBeNull();
    expect(await restarted.read('b', current)).toBe('second');
    read.mockClear().mockRejectedValue(Error('busy'));
    await new HistoryDiskStore(h.io, sha256).clear();
    expect(read).not.toHaveBeenCalled();
    expect([...h.files.keys()]).toEqual(['index.json']);
    expect(h.files.get('index.json')).toBe('{}');
  });
  it.each([null, '{'])('recovers and removes orphaned bodies with index %j', async index => {
    const h = fixture();
    if (index !== null) h.files.set('index.json', index);
    h.files.set('view-orphan.json', 'discard');
    expect(await h.cache.read('s', current)).toBeNull();
    expect(h.files.has('view-orphan.json')).toBe(false);
    expect(await h.cache.write('s', 'new', current)).toBe(true);
    expect(await h.cache.read('s', current)).toBe('new');
  });
  it('keeps the previous body if committing the new index fails', async () => {
    const h = fixture();
    await h.cache.write('s', 'old', current);
    const original = h.io.write;
    h.io.write = async (name, text) => { if (name === 'index.json') throw Error('disk full'); await original(name, text); };
    expect(await h.cache.write('s', 'new', current)).toBe(false);
    h.io.write = original;
    expect(await h.cache.read('s', current)).toBe('old');
  });
  it('retries a failed body deletion without losing its index entry', async () => {
    const h = fixture();
    await h.cache.write('s', 'private', current);
    vi.mocked(h.io.remove).mockRejectedValueOnce(Error('temporarily busy'));
    await expect(h.cache.clear()).rejects.toThrow('temporarily busy');
    await h.cache.clear();
    expect(await new HistoryDiskStore(h.io, sha256).read('s', current)).toBeNull();
    expect([...h.files.keys()]).toEqual(['index.json']);
  });
  it('delivers cold cached history before hashing finishes and still deduplicates the next write', async () => {
    const h = fixture();
    const body = '{"messages":["cached"]}';
    await h.cache.write('chat', body, current);
    vi.mocked(h.io.write).mockClear();
    let finishDigest!: (digest: string) => void;
    const pendingDigest = new Promise<string>(resolve => { finishDigest = resolve; });
    const digest = vi.fn(async () => 'same-body').mockReturnValueOnce(pendingDigest);
    const restarted = new HistoryDiskStore(h.io, digest);
    expect(await restarted.read('chat', current)).toBe(body);
    let settled = false;
    const duplicate = restarted.write('chat', body, current).finally(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      expect(settled).toBe(false);
    } finally {
      finishDigest('same-body');
      await duplicate;
    }
    expect(await duplicate).toBe(true);
    expect(h.io.write).not.toHaveBeenCalled();
  });
  it.each(['global', 'scoped'])('allows reads and %s cleanup while a write waits for its digest', async scope => {
    const h = fixture();
    await h.cache.write('other', 'cached', current);
    await h.cache.write('task', 'before clear', current);
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<string>();
    const cache = new HistoryDiskStore(h.io, text => {
      if (text !== 'pending') return sha256(text);
      started.resolve();
      return held.promise;
    });
    const pending = cache.write('task', 'pending', current);
    await started.promise;
    let read: string | null | undefined;
    let cleared = false;
    const reading = cache.read('other', current).then(value => { read = value; });
    const checkpoint = () => new Promise<void>(resolve => setImmediate(resolve));
    let clearing: Promise<void> | undefined;
    let next: Promise<boolean> | undefined;
    try {
      await checkpoint();
      expect(read).toBe('cached');
      clearing = cache.clear(scope === 'scoped' ? key => key === 'task' : undefined)
        .then(() => { cleared = true; });
      await checkpoint();
      expect(cleared).toBe(true);
      expect(await cache.read('task', current)).toBeNull();
      let saved: boolean | undefined;
      next = cache.write('task', 'new owner', current).then(result => {
        saved = result;
        return result;
      });
      await checkpoint();
      expect(saved).toBe(true);
    } finally {
      held.resolve('held');
      await Promise.all([pending, reading, clearing, next]);
    }
    expect(await pending).toBe(false);
    expect(await cache.read('other', current)).toBe(scope === 'scoped' ? 'cached' : null);
    expect(await cache.read('task', current)).toBe('new owner');
  });
  it('skips redundant view and index disk writes when content is unchanged', async () => {
    const h = fixture();
    expect(await h.cache.write('s', '{"messages":["a"]}', current)).toBe(true);
    const writesAfterFirst = vi.mocked(h.io.write).mock.calls.length;
    expect(await h.cache.write('s', '{"messages":["a"]}', current)).toBe(true);
    expect(vi.mocked(h.io.write).mock.calls.length).toBe(writesAfterFirst);
    expect(await h.cache.write('s', '{"messages":["a","b"]}', current)).toBe(true);
    expect(vi.mocked(h.io.write).mock.calls.length).toBeGreaterThan(writesAfterFirst);
    expect(await h.cache.read('s', current)).toBe('{"messages":["a","b"]}');
  });
  it('persists an edit at any position of a very long snapshot instead of treating it as unchanged', async () => {
    const h = fixture();
    const base = 'a'.repeat(100_000);
    const edited = `${base.slice(0, 2_049)}b${base.slice(2_050)}`;
    expect(edited.length).toBe(base.length);
    expect(measureAndDigestUtf8(edited).digest).not.toBe(measureAndDigestUtf8(base).digest);
    expect(await h.cache.write('long', base, current)).toBe(true);
    expect(await h.cache.write('long', edited, current)).toBe(true);
    expect(await new HistoryDiskStore(h.io, sha256).read('long', current)).toBe(edited);
  });
  it('supports index-only membership checks and hides entries synchronously during clear', async () => {
    const h = fixture();
    expect(h.cache.peek('s')).toBeNull();
    expect(await h.cache.write('s', '{"messages":["a"]}', current)).toBe(true);
    expect(h.cache.peek('s')).toBe(true);
    expect(h.cache.peek('missing')).toBe(false);

    const restarted = new HistoryDiskStore(h.io, sha256);
    expect(restarted.peek('s')).toBeNull();
    vi.mocked(h.io.read).mockClear();
    expect(await restarted.has('s', current)).toBe(true);
    expect(vi.mocked(h.io.read)).toHaveBeenCalledExactlyOnceWith('index.json');
    expect(restarted.peek('s')).toBe(true);

    let releaseRemove!: () => void;
    const originalRemove = h.io.remove;
    h.io.remove = async name => {
      await new Promise<void>(resolve => { releaseRemove = resolve; });
      await originalRemove(name);
    };
    const clearing = restarted.clear(key => key === 's');
    expect(restarted.peek('s')).toBe(false);
    await vi.waitFor(() => expect(releaseRemove).toBeDefined());
    releaseRemove();
    await clearing;
    expect(restarted.peek('s')).toBe(false);
    expect(await restarted.has('s', current)).toBe(false);
  });
  it('returns false from queued has() and synchronous peek() for matching keys during scoped clear while keeping unrelated keys visible', async () => {
    const h = fixture(HISTORY_DISK_DOCUMENT_BUDGET_BYTES);
    await h.cache.write('a', 'val-a', current);
    await h.cache.write('b', 'val-b', current);

    let releaseRead!: () => void;
    const originalRead = h.io.read;
    let held = false;
    h.io.read = vi.fn(async name => {
      if (!held && name !== 'index.json') {
        held = true;
        await new Promise<void>(resolve => { releaseRead = resolve; });
      }
      return originalRead(name);
    });
    const inFlightRead = h.cache.read('b', current);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(releaseRead).toBeTypeOf('function');

    const hasA = h.cache.has('a', current);
    const hasB = h.cache.has('b', current);
    const clearA = h.cache.clear(key => key === 'a');
    expect(h.cache.peek('a')).toBe(false);
    expect(h.cache.peek('b')).toBe(true);

    releaseRead();
    const [readVal, aPresent, bPresent] = await Promise.all([inFlightRead, hasA, hasB, clearA]);
    expect(readVal).toBe('val-b');
    expect(aPresent).toBe(false);
    expect(bPresent).toBe(true);
    expect(h.cache.peek('a')).toBe(false);
    expect(h.cache.peek('b')).toBe(true);
  });
  it('bounds persistent document store to 512 MiB LRU and defers throttled access-time index writes off read()', async () => {
    expect(HISTORY_DISK_DOCUMENT_BUDGET_BYTES).toBe(512 * 1024 * 1024);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
      const h = fixture(HISTORY_DISK_DOCUMENT_BUDGET_BYTES);
      await h.cache.write('chat', 'saved', current);
      vi.mocked(h.io.write).mockClear();
      for (let i = 0; i < 5; i += 1) {
        expect(await h.cache.read('chat', current)).toBe('saved');
      }
      expect(h.io.write).not.toHaveBeenCalled();

      vi.advanceTimersByTime(6 * 60_000);
      let releaseIndexWrite!: () => void;
      const originalWrite = h.io.write;
      h.io.write = vi.fn(async (name, text) => {
        if (name === 'index.json') await new Promise<void>(resolve => { releaseIndexWrite = resolve; });
        await originalWrite(name, text);
      });
      expect(await h.cache.read('chat', current)).toBe('saved');
      await Promise.resolve();
      expect(releaseIndexWrite).toBeTypeOf('function');
      releaseIndexWrite();
      await Promise.resolve();
      expect(h.io.write).toHaveBeenCalledWith('index.json', expect.any(String));

      vi.advanceTimersByTime(6 * 60_000);
      h.io.write = vi.fn(async (name, text) => {
        if (name === 'index.json') throw new Error('disk temporarily busy');
        await originalWrite(name, text);
      });
      expect(await h.cache.read('chat', current)).toBe('saved');
    } finally {
      vi.useRealTimers();
    }
  });
  it('invalidates the exact committed file after quota eviction and reinsertion', async () => {
    const { cache } = fixture(4);
    const first = (await cache.writeWithFile('a', 'old', current))!;
    expect(cache.isResident('a', first)).toBe(true);
    expect(await cache.readWithFile('a', current)).toEqual({ text: 'old', file: first });
    await cache.write('b', 'new', current);
    expect(cache.isResident('a', first)).toBe(false);
    expect(await cache.readWithFile('a', current)).toBeNull();
    const latest = (await cache.writeWithFile('a', 'now', current))!;
    expect(cache.peek('a')).toBe(true);
    expect(cache.isResident('a', first)).toBe(false);
    expect(cache.isResident('a', latest)).toBe(true);
    expect(await cache.readWithFile('a', current)).toEqual({ text: 'now', file: latest });
  });
  it('scopes clear(matches) to matching keys so clearing one task never cancels an unrelated in-flight write', async () => {
    const h = fixture(HISTORY_DISK_DOCUMENT_BUDGET_BYTES);
    await h.cache.write('a', 'old-a', current);
    await h.cache.write('b', 'old-b', current);

    let releaseB!: () => void;
    const originalWrite = h.io.write;
    let held = false;
    h.io.write = vi.fn(async (name, text) => {
      if (!held && name !== 'index.json' && text === 'new-b') {
        held = true;
        await new Promise<void>(resolve => { releaseB = resolve; });
      }
      await originalWrite(name, text);
    });
    const writeB = h.cache.write('b', 'new-b', current);
    const writeA = h.cache.write('a', 'new-a', current);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(releaseB).toBeTypeOf('function');
    const clearA = h.cache.clear(key => key === 'a');
    releaseB();
    const [bSaved, aSaved] = await Promise.all([writeB, writeA, clearA]);
    expect(bSaved).toBe(true);
    expect(aSaved).toBe(false);
    expect(await h.cache.read('b', current)).toBe('new-b');
    expect(await h.cache.read('a', current)).toBeNull();
  });
  it('never evicts the newly written key itself during LRU eviction even when timestamps tie', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
      const h = fixture(12);
      h.files.set('view-newer.json', '12345678');
      h.files.set('index.json', JSON.stringify({
        newer: { file: 'view-newer.json', bytes: 8, accessed: Date.now() + 60_000 },
      }));
      expect(await h.cache.write('incoming', 'abcdefgh', current)).toBe(true);
      expect(await h.cache.read('incoming', current)).toBe('abcdefgh');
      expect(await h.cache.read('newer', current)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
  it('rejects an over-budget UTF-8 body before hashing and preserves the previous file', async () => {
    const h = fixture();
    const digest = vi.fn(sha256);
    const cache = new HistoryDiskStore(h.io, digest, 4);
    expect(await cache.write('task', '🚀', current)).toBe(true);
    expect(await cache.write('task', '🚀a', current)).toBe(false);
    expect(digest).toHaveBeenCalledExactlyOnceWith('🚀');
    expect(await cache.read('task', current)).toBe('🚀');
  });
  it('computes exact UTF-8 byte lengths and deduplicates writes after reads across Unicode and unpaired surrogates', async () => {
    const encoder = new TextEncoder();
    const samples = [
      '',
      'ascii-only-payload',
      'éñü café',
      '中文消息内容',
      'emoji 🚀🎉👨‍👩‍👧‍👦',
      '\ud800',
      '\udc00',
      '\ud800a',
      '\ud800\ud800\udc00',
      '\ud83d\ude00\udc00',
      '\udc00\ud800',
    ];
    const h = fixture();
    for (const sample of samples) {
      expect(measureAndDigestUtf8(sample).bytes).toBe(encoder.encode(sample).byteLength);
      expect(await h.cache.write('sample', sample, current)).toBe(true);
      expect(JSON.parse(h.files.get('index.json')!).sample.bytes).toBe(encoder.encode(sample).byteLength);
    }
    const payload = JSON.stringify({ text: 'Hello 世界 🚀 \ud800' });
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const firstFile = await h.cache.writeWithFile('s-uni', payload, current);
      expect(firstFile).not.toBeNull();
      expect(encodeSpy).not.toHaveBeenCalled();
      const restarted = new HistoryDiskStore(h.io, sha256);
      expect(await restarted.read('s-uni', current)).toBe(payload);
      vi.mocked(h.io.write).mockClear();
      const secondFile = await restarted.writeWithFile('s-uni', payload, current);
      expect(secondFile).toBe(firstFile);
      expect(h.io.write).not.toHaveBeenCalled();
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }
  });
});
