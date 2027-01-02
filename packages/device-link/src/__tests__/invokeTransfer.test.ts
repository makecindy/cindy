import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  INVOKE_TRANSFER_MAX_CHARS,
  INVOKE_TRANSFER_MIN_CHARS,
  InboundInvokeTransferOptions,
  InvokeResultCache,
  RetiredInvokeTracker,
  encodeInvokeResultTransfer,
  parseInvokeTransferOptions,
  type DeviceLinkTransferCodec,
} from '../invokeTransfer.js';
import { InvokeDeltaBases, applyInvokeResultPatch, sampleInvokeResultText } from '../invokeDelta.js';

const codec: Required<Omit<DeviceLinkTransferCodec, 'gunzipBase64Async' | 'deflateRawBase64' | 'inflateRawBase64'>> = {
  gzipBase64: (text) => gzipSync(Buffer.from(text, 'utf8')).toString('base64'),
  gunzipBase64: (base64, maxChars) => gunzipSync(Buffer.from(base64, 'base64'), { maxOutputLength: maxChars }).toString('utf8'),
  contentTag: (text) => createHash('sha256').update(text).digest('base64url'),
};
const large = { rows: 'a'.repeat(INVOKE_TRANSFER_MIN_CHARS * 4) };

describe('asynchronous gunzip', () => {
  const channel = { channel: 'c', args: [] };
  const encoded = () => encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: large }, codec);

  it('prefers the async decoder, reports timing and remembers the result for notModified', async () => {
    const gunzipBase64 = vi.fn(codec.gunzipBase64);
    const gunzipBase64Async = vi.fn(async (base64: string, maxChars: number) => codec.gunzipBase64(base64, maxChars));
    const cache = new InvokeResultCache({ gunzipBase64, gunzipBase64Async });
    const observe = vi.fn();
    const first = cache.prepare('peer', channel);
    expect(first.payload.transfer).toEqual({ gzip: 1 });
    const pending = first.decode(encoded(), observe);
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).resolves.toEqual({ ok: true, result: large });
    expect(gunzipBase64Async).toHaveBeenCalledWith(expect.any(String), INVOKE_TRANSFER_MAX_CHARS);
    expect(gunzipBase64).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledWith({ inflateMs: expect.any(Number), parseMs: expect.any(Number) });
    const tag = (encoded() as { transfer: { tag?: string } }).transfer.tag;
    expect(tag).toBeDefined();
    const second = cache.prepare('peer', channel);
    expect(second.payload.transfer).toEqual({ gzip: 1, ifNoneMatch: tag });
    expect(second.decode({ ok: true, result: null, transfer: { tag, notModified: true } }))
      .toEqual({ ok: true, result: large });
  });

  it('turns a failed async decode into the same invalid-transfer error', async () => {
    const cache = new InvokeResultCache({
      gunzipBase64: codec.gunzipBase64,
      gunzipBase64Async: async () => { throw new RangeError('decompressed text exceeds limit'); },
    });
    await expect(cache.prepare('peer', channel).decode(encoded())).resolves.toMatchObject({
      ok: false,
      error: { code: 'IPC_ERROR', message: expect.stringContaining('exceeds limit') },
    });
  });

  it('does not put a result back after clear() ran during a slow async decode', async () => {
    let release!: (text: string) => void;
    const cache = new InvokeResultCache({
      gunzipBase64: codec.gunzipBase64,
      gunzipBase64Async: () => new Promise<string>((resolve) => { release = resolve; }),
    });
    const pending = cache.prepare('peer', channel).decode(encoded());
    cache.clear();
    release(JSON.stringify(large));
    await expect(pending).resolves.toEqual({ ok: true, result: large });
    expect(cache.prepare('peer', channel).payload.transfer).toEqual({ gzip: 1 });
  });

  it('keeps cached results across fence() but drops a decode that was in flight', async () => {
    let release!: (text: string) => void;
    const cache = new InvokeResultCache({ ...codec, gunzipBase64Async: () => new Promise((resolve) => { release = resolve; }) });
    const kept = { channel: 'kept', args: [] };
    cache.prepare('desktop', kept).decode({ ok: true, result: large, transfer: { tag: 'kept' } });
    const late = cache.prepare('desktop', { channel: 'late', args: [] });
    const pending = late.decode({ ok: true, result: null, transfer: { tag: 'late', gzipBase64: 'x' } });
    cache.fence();
    release(JSON.stringify(large));
    await pending;
    expect(cache.prepare('desktop', kept).payload.transfer?.ifNoneMatch).toBe('kept');
    expect(cache.prepare('desktop', { channel: 'late', args: [] }).payload.transfer?.ifNoneMatch).toBeUndefined();
  });

  it('does not let a throwing observer lose the result', () => {
    const cache = new InvokeResultCache({ gunzipBase64: codec.gunzipBase64 });
    expect(cache.prepare('peer', channel).decode(encoded(), () => { throw new Error('metrics'); }))
      .toEqual({ ok: true, result: large });
  });
});

describe('invoke result transfer encoding', () => {
  it('accepts only the documented request options', () => {
    expect(parseInvokeTransferOptions(undefined)).toBeNull();
    expect(parseInvokeTransferOptions({ gzip: true })).toBeNull();
    expect(parseInvokeTransferOptions({ ifNoneMatch: '' })).toBeNull();
    expect(parseInvokeTransferOptions({ ifNoneMatch: 'x'.repeat(129) })).toBeNull();
    expect(parseInvokeTransferOptions({ gzip: 1, ifNoneMatch: 'tag', extra: 1 })).toEqual({ gzip: 1, ifNoneMatch: 'tag' });
  });

  it('leaves small results, errors and already-encoded results unchanged', () => {
    const small = { ok: true as const, result: { id: 1 } };
    expect(encodeInvokeResultTransfer({ gzip: 1 }, small, codec)).toBe(small);
    const failure = { ok: false as const, error: { code: 'IPC_ERROR' as const, message: 'x' } };
    expect(encodeInvokeResultTransfer({ gzip: 1 }, failure, codec)).toBe(failure);
    const encoded = { ok: true as const, result: null, transfer: { tag: 't', notModified: true as const } };
    expect(encodeInvokeResultTransfer({ gzip: 1 }, encoded, codec)).toBe(encoded);
  });

  it.each([
    ['below the gzip threshold', 'x'.repeat(600), false],
    ['1–4 KB of JSON rows', JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ id: `row-${i}`, status: 'idle' }))), true],
    ['Chinese text over 1 KiB of UTF-8 but far under 4096 characters', '弱网下的结果正文'.repeat(60), true],
  ])('compresses mid-size results by UTF-8 bytes without tagging them (%s)', (_label, value, compressed) => {
    const payload = { ok: true as const, result: { value } };
    const encoded = encodeInvokeResultTransfer({ gzip: 1 }, payload, codec);
    if (!compressed) {
      expect(encoded).toBe(payload);
      return;
    }
    expect(encoded).toMatchObject({ ok: true, result: null, transfer: { gzipBase64: expect.any(String) } });
    expect((encoded as { transfer: { tag?: string } }).transfer.tag).toBeUndefined();
    const cache = new InvokeResultCache(codec);
    expect(cache.prepare('peer', { channel: 'c', args: [] }).decode(encoded)).toEqual(payload);
    expect(cache.prepare('peer', { channel: 'c', args: [] }).payload.transfer).toEqual({ gzip: 1 });
    expect(encodeInvokeResultTransfer({}, payload, codec)).toBe(payload);
  });

  it('drops a cached large result once the same read comes back small and untagged', () => {
    const cache = new InvokeResultCache(codec);
    const request = { channel: 'c', args: [] };
    const first = cache.prepare('peer', request);
    first.decode(encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: large }, codec));
    expect(cache.prepare('peer', request).payload.transfer).toMatchObject({ ifNoneMatch: expect.any(String) });
    const smaller = { ok: true as const, result: { rows: '弱网'.repeat(300) } };
    const second = cache.prepare('peer', request);
    expect(second.decode(encodeInvokeResultTransfer({ gzip: 1 }, smaller, codec))).toEqual(smaller);
    expect(cache.prepare('peer', request).payload.transfer).toEqual({ gzip: 1 });
  });

  it('keeps an incompressible result plain but still tags it', () => {
    let seed = 1;
    const noise = Array.from({ length: INVOKE_TRANSFER_MIN_CHARS * 2 }, () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return String.fromCharCode(33 + (seed % 90));
    }).join('');
    const payload = { ok: true as const, result: noise };
    const out = encodeInvokeResultTransfer({ gzip: 1 }, payload, codec);
    expect(out).toEqual({ ok: true, result: noise, transfer: { tag: expect.any(String) } });
  });

  it('host without gzip support only tags, and answers a matching tag with notModified', () => {
    const tagOnly = { contentTag: codec.contentTag };
    const first = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: large }, tagOnly);
    expect(first.ok && first.result).toEqual(large);
    const tag = first.ok ? first.transfer?.tag : undefined;
    expect(tag).toEqual(expect.any(String));
    expect(encodeInvokeResultTransfer({ ifNoneMatch: tag }, { ok: true, result: large }, tagOnly))
      .toEqual({ ok: true, result: null, transfer: { tag, notModified: true } });
  });

  it('judges Chinese compression savings by UTF-8 bytes including base64 overhead', () => {
    let seed = 1;
    const text = Array.from({ length: 6000 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return String.fromCharCode(0x4e00 + ((seed >>> 16) % 1024));
    }).join('');
    const json = JSON.stringify(text);
    const base64 = codec.gzipBase64(json);
    expect(base64.length).toBeGreaterThan(json.length);
    expect(base64.length).toBeLessThan(Buffer.byteLength(json) * 0.9);
    const cache = new InvokeResultCache(codec);
    const request = cache.prepare('desktop', { channel: 'c', args: [] });
    const wire = encodeInvokeResultTransfer(request.payload.transfer!, { ok: true, result: text }, codec);
    expect(wire.ok && wire.transfer?.gzipBase64).toBe(base64);
    expect(request.decode(wire)).toEqual({ ok: true, result: text });
  });

  it('controller decodes against the snapshot fixed at request time', () => {
    const cache = new InvokeResultCache(codec);
    const request = { channel: 'maker:provider:list', args: [] };
    const first = cache.prepare('desktop', request);
    expect(first.payload).toEqual({ ...request, transfer: { gzip: 1 } });
    const encoded = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: large }, codec);
    expect(first.decode(encoded)).toEqual({ ok: true, result: large });

    const second = cache.prepare('desktop', request);
    const tag = second.payload.transfer?.ifNoneMatch;
    expect(tag).toEqual(expect.any(String));
    cache.clear();
    expect(second.decode({ ok: true, result: null, transfer: { tag, notModified: true } }))
      .toEqual({ ok: true, result: large });
    expect(cache.prepare('laptop', request).payload.transfer?.ifNoneMatch).toBeUndefined();
  });

  it('turns an unexpected notModified into an error instead of returning stale data', () => {
    const cache = new InvokeResultCache(codec);
    const prepared = cache.prepare('desktop', { channel: 'c', args: [] });
    expect(prepared.decode({ ok: true, result: null, transfer: { tag: 'other', notModified: true } }))
      .toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
  });

  it('bounds the controller cache at 128 entries while enforcing the 4 MiB char memory ceiling', () => {
    const cache = new InvokeResultCache(codec);
    const medium = { rows: 'a'.repeat(INVOKE_TRANSFER_MIN_CHARS + 512) };
    const encodedMedium = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: medium }, codec);
    for (let i = 0; i < 128; i += 1) {
      const prepared = cache.prepare('desktop', { channel: 'c', args: [i] });
      prepared.decode(encodedMedium);
    }
    expect(cache.prepare('desktop', { channel: 'c', args: [0] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(cache.prepare('desktop', { channel: 'c', args: [39] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(cache.prepare('desktop', { channel: 'c', args: [127] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));

    cache.prepare('desktop', { channel: 'c', args: [128] }).decode(encodedMedium);
    expect(cache.prepare('desktop', { channel: 'c', args: [0] }).payload.transfer?.ifNoneMatch).toBeUndefined();
    expect(cache.prepare('desktop', { channel: 'c', args: [1] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(cache.prepare('desktop', { channel: 'c', args: [128] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));

    const bigCache = new InvokeResultCache(codec);
    const oneMib = { rows: 'b'.repeat(1024 * 1024) };
    const encodedOneMib = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: oneMib }, codec);
    for (let i = 0; i < 5; i += 1) {
      bigCache.prepare('desktop', { channel: 'big', args: [i] }).decode(encodedOneMib);
    }
    expect(bigCache.prepare('desktop', { channel: 'big', args: [0] }).payload.transfer?.ifNoneMatch).toBeUndefined();
    expect(bigCache.prepare('desktop', { channel: 'big', args: [1] }).payload.transfer?.ifNoneMatch).toBeUndefined();
    expect(bigCache.prepare('desktop', { channel: 'big', args: [4] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
  });

  it('host keeps a bounded record of request options', () => {
    const inbound = new InboundInvokeTransferOptions();
    inbound.record('ios', 'old', { channel: 'c', args: [], transfer: { gzip: 1 } });
    inbound.record('ios', 'plain', { channel: 'c', args: [] });
    for (let i = 0; i < 512; i += 1) inbound.record('ios', `r-${i}`, { channel: 'c', args: [], transfer: { gzip: 1 } });
    expect(inbound.get('ios', 'old')).toBeUndefined();
    expect(inbound.get('ios', 'plain')).toBeUndefined();
    expect(inbound.get('ios', 'r-511')).toEqual({ gzip: 1 });
    expect(inbound.get('android', 'r-511')).toBeUndefined();
  });

  it('leaves results above the decode limit unencoded so the existing oversize path still applies', () => {
    const huge = { ok: true as const, result: 'a'.repeat(INVOKE_TRANSFER_MAX_CHARS + 1) };
    expect(encodeInvokeResultTransfer({ gzip: 1 }, huge, codec)).toBe(huge);
  });

  it('rejects a highly compressible result that expands past the limit instead of returning it', () => {
    const cache = new InvokeResultCache(codec);
    const prepared = cache.prepare('desktop', { channel: 'c', args: [] });
    const bomb = codec.gzipBase64(JSON.stringify('a'.repeat(INVOKE_TRANSFER_MAX_CHARS + 16)));
    expect(bomb.length).toBeLessThan(64 * 1024);
    expect(prepared.decode({ ok: true, result: null, transfer: { tag: 't', gzipBase64: bomb } }))
      .toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
    expect(cache.prepare('desktop', { channel: 'c', args: [] }).payload.transfer?.ifNoneMatch).toBeUndefined();
  });
});

describe('invoke result delta', () => {
  it('gzips a 1–4 KB list patch like a result and keeps smaller patches plain', () => {
    const bases = new InvokeDeltaBases();
    const inbound = new InboundInvokeTransferOptions();
    const cache = new InvokeResultCache(codec);
    const request = { channel: 'local-db:sessions:list', args: [200, 'active'] };
    let n = 0;
    const roundTrip = (rows: unknown) => {
      const prepared = cache.prepare('desktop', request);
      const id = `r${++n}`;
      inbound.record('phone', id, prepared.payload);
      const sent = encodeInvokeResultTransfer(inbound.get('phone', id)!, { ok: true, result: rows }, codec, { src: 'phone', bases });
      return { sent, decoded: prepared.decode(sent) };
    };
    const rows = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, preview: createHash('sha256').update(String(i)).digest('hex') }));
    roundTrip(rows);
    const changed = rows.map((row, i) => (i === 7 ? { ...row, preview: '进度更新'.repeat(150) } : row));
    const medium = roundTrip(changed);
    const mediumDelta = (medium.sent as { transfer?: { delta?: { gzipBase64?: string; patch?: unknown } } }).transfer?.delta;
    expect(mediumDelta?.gzipBase64).toEqual(expect.any(String));
    expect(mediumDelta?.patch).toBeUndefined();
    expect(medium.decoded).toEqual({ ok: true, result: changed });
    const small = changed.map((row, i) => (i === 3 ? { ...row, preview: 'x' } : row));
    const tiny = roundTrip(small);
    expect((tiny.sent as { transfer?: { delta?: { patch?: unknown } } }).transfer?.delta?.patch).toBeDefined();
    expect(tiny.decoded).toEqual({ ok: true, result: small });
  });

  it('reads one full result after a run of deltas the controller could not hash', () => {
    const cache = new InvokeResultCache({ gunzipBase64: codec.gunzipBase64 });
    const request = { channel: 'local-db:sessions:list', args: [200, 'active'] };
    let rows = [{ id: 'a', n: 0 }, { id: 'b', n: 0 }];
    cache.prepare('desktop', request).decode({ ok: true, result: rows, transfer: { tag: 't0' } });
    const sent: Array<string | undefined> = [];
    for (let n = 1; n <= 9; n++) {
      const prepared = cache.prepare('desktop', request);
      sent.push(prepared.payload.transfer?.ifNoneMatch);
      if (!prepared.payload.transfer?.ifNoneMatch) break;
      rows = [{ id: 'a', n }, rows[1]!];
      const text = JSON.stringify(rows);
      prepared.decode({ ok: true, result: null, transfer: { tag: `t${n}`, delta: {
        base: `t${n - 1}`, length: text.length, sample: sampleInvokeResultText(text), patch: { a: [[rows[0]], 1] } } } });
    }
    expect(sent.slice(0, 7)).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6']);
    expect(sent.at(-1)).toBeUndefined();
  });

  it('rejects a same-length rebuild with rows out of place on a controller that cannot hash', () => {
    const cache = new InvokeResultCache({ gunzipBase64: codec.gunzipBase64 });
    const request = { channel: 'local-db:sessions:list', args: [200, 'active'] };
    const rows = [{ id: 'a', title: 'x'.repeat(40) }, { id: 'b', title: 'y'.repeat(40) }];
    cache.prepare('desktop', request).decode({ ok: true, result: rows, transfer: { tag: 'base' } });
    const expected = JSON.stringify([rows[1], rows[0], { id: 'c', title: 'z'.repeat(40) }]);
    const prepared = cache.prepare('desktop', request);
    expect(prepared.payload.transfer).toEqual({ gzip: 1, ifNoneMatch: 'base', delta: 1 });
    expect(prepared.decode({ ok: true, result: null, transfer: { tag: 'next', delta: {
      base: 'base', length: expected.length, sample: sampleInvokeResultText(expected),
      patch: { a: [0, 1, [{ id: 'c', title: 'z'.repeat(40) }]] } } } })).toMatchObject({ ok: false });
    expect(prepared.retryWithoutBase()).toBe(true);
    expect(cache.prepare('desktop', request).payload.transfer?.ifNoneMatch).toBeUndefined();
  });

  it('refuses a patch that repeats a large base element past the decode limit', () => {
    const base = JSON.stringify([{ body: 'x'.repeat(1024 * 1024) }]);
    expect(() => applyInvokeResultPatch(base, { a: Array(8).fill(0) }, INVOKE_TRANSFER_MAX_CHARS))
      .toThrow('delta result too large');
  });

  it('retains the last client-confirmed delta base across unacknowledged updates and fresh toggles', () => {
    const bases = new InvokeDeltaBases();
    const inbound = new InboundInvokeTransferOptions();
    const cache = new InvokeResultCache(codec);
    const makeRows = (updatedRow: number, revision: number) =>
      Array.from({ length: 120 }, (_, i) => ({
        id: `sess-${i}`,
        title: `Session ${i}`,
        preview: i === updatedRow ? `rev-${revision}-${'更'.repeat(80)}` : 'steady-preview-'.repeat(12),
      }));

    const initialReq = cache.prepare('desktop', {
      channel: 'local-db:sessions:list',
      args: [20, 'all', { includePinned: true, tagCatalog: 1 }],
    });
    inbound.record('phone', 'req-0', initialReq.payload);
    const initialWire = encodeInvokeResultTransfer(
      inbound.get('phone', 'req-0')!,
      { ok: true, result: makeRows(0, 0) },
      codec,
      { src: 'phone', bases },
    );
    expect(initialReq.decode(initialWire)).toEqual({ ok: true, result: makeRows(0, 0) });

    for (let rev = 1; rev <= 3; rev++) {
      const retryReq = cache.prepare('desktop', {
        channel: 'local-db:sessions:list',
        args: [20, 'all', { includePinned: true, tagCatalog: 1, ...(rev % 2 === 1 ? { fresh: true } : {}) }],
      });
      expect(retryReq.payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
      inbound.record('phone', `req-${rev}`, retryReq.payload);
      const wire = encodeInvokeResultTransfer(
        inbound.get('phone', `req-${rev}`)!,
        { ok: true, result: makeRows(rev, rev) },
        codec,
        { src: 'phone', bases },
      );
      expect(wire.ok && wire.transfer?.delta).toBeDefined();
      expect(wire.ok && wire.transfer?.gzipBase64).toBeUndefined();
      if (rev === 3) {
        expect(retryReq.decode(wire)).toEqual({ ok: true, result: makeRows(3, 3) });
      }
    }

    const tracker = new RetiredInvokeTracker();
    for (let i = 0; i < 10; i++) tracker.note('desktop', `old-${i}`);
    expect(tracker.peek('desktop')).toEqual(['old-2', 'old-3', 'old-4', 'old-5', 'old-6', 'old-7', 'old-8', 'old-9']);
    expect(parseInvokeTransferOptions({ retired: ['a', '', 'a', 'x'.repeat(200), 'b'] })).toEqual({ retired: ['a', 'b'] });
    tracker.acknowledge('desktop', ['old-2', 'old-3']);
    expect(tracker.peek('desktop')).toEqual(['old-4', 'old-5', 'old-6', 'old-7', 'old-8', 'old-9']);
  });

  it('patches maker:schedule:list-sidebar-index-runs deltas accurately and coexists with sessions:list without mutual eviction', () => {
    const bases = new InvokeDeltaBases();
    const inbound = new InboundInvokeTransferOptions();
    const cache = new InvokeResultCache(codec);
    const compactReq = { channel: 'maker:schedule:list-sidebar-index-runs', args: [{ compact: true }] };
    const fullReq = { channel: 'maker:schedule:list-sidebar-index-runs', args: [] };
    const sessionsReq = { channel: 'local-db:sessions:list', args: [200, 'active', { includePinned: true }] };
    let seq = 0;
    const roundTrip = (request: { channel: string; args: unknown[] }, result: unknown) => {
      const prepared = cache.prepare('desktop', request);
      const id = `sched-${++seq}`;
      inbound.record('phone', id, prepared.payload);
      const sent = encodeInvokeResultTransfer(
        inbound.get('phone', id)!,
        { ok: true, result },
        codec,
        { src: 'phone', bases },
      );
      return { prepared, sent, decoded: prepared.decode(sent) };
    };

    const makeRuns = (mutatedIdx: number, revision: number) =>
      Array.from({ length: 300 }, (_, i) => ({
        runId: `run-${i}${i === mutatedIdx ? `-r${revision}` : ''}`,
        scheduleId: `sched-${i % 25}`,
        scheduleName: `Automation #${i % 25}`,
        scheduleStatus: 'active',
        nextFireAt: 1_700_000_000_000 + i * 60_000,
        sessionId: `sess-${i}`,
        status: i === mutatedIdx ? 'running' : 'success',
        ...(i === mutatedIdx ? {} : { readAt: 1_700_000_000_000 + i }),
        firedAt: 1_700_000_000_000 + i + (i === mutatedIdx ? revision : 0),
      }));

    const baseSnapshot = {
      runs: makeRuns(-1, 0),
      inflightRunIds: [] as string[],
      inflightPolicies: [] as Array<{ runId: string; sessionId: string; silenced: boolean }>,
    };
    const first = roundTrip(compactReq, baseSnapshot);
    expect(first.prepared.payload.transfer).toEqual({ gzip: 1, delta: 1 });
    expect(first.decoded).toEqual({ ok: true, result: baseSnapshot });
    const fullWireBytes = Buffer.byteLength(JSON.stringify(first.sent));

    const bigSessions = Array.from({ length: 200 }, (_, i) => ({
      id: `s-${i}`,
      title: `Task ${i}`,
      preview: 'preview-text-'.repeat(20),
    }));
    expect(roundTrip(sessionsReq, bigSessions).decoded).toEqual({ ok: true, result: bigSessions });
    const fullSnapshot = {
      ...baseSnapshot,
      runs: baseSnapshot.runs.map((row) => ({ ...row, workingDir: '/Users/dev/project/long-path' })),
    };
    expect(roundTrip(fullReq, fullSnapshot).decoded).toEqual({ ok: true, result: fullSnapshot });

    const updatedSnapshot = {
      runs: makeRuns(42, 1),
      inflightRunIds: [],
      inflightPolicies: [{ runId: 'run-42-r1', sessionId: 'sess-42', silenced: false }],
    };
    const second = roundTrip(compactReq, updatedSnapshot);
    expect(second.sent.ok && second.sent.transfer?.delta).toBeDefined();
    expect(second.sent.ok && second.sent.transfer?.gzipBase64).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(second.sent))).toBeLessThan(fullWireBytes * 0.4);
    expect(second.decoded).toEqual({ ok: true, result: updatedSnapshot });

    const third = roundTrip(compactReq, updatedSnapshot);
    expect(third.sent).toMatchObject({ ok: true, result: null, transfer: { notModified: true } });
    expect(third.decoded).toEqual({ ok: true, result: updatedSnapshot });

    const updatedSessions = bigSessions.map((row, i) => (i === 5 ? { ...row, title: 'Updated Task 5' } : row));
    const sessionsDelta = roundTrip(sessionsReq, updatedSessions);
    expect(sessionsDelta.sent.ok && sessionsDelta.sent.transfer?.delta).toBeDefined();
    expect(sessionsDelta.decoded).toEqual({ ok: true, result: updatedSessions });

    const nonCompactSecond = roundTrip({ channel: 'maker:schedule:list-sidebar-index-runs', args: [{ compact: false }] }, fullSnapshot);
    expect(nonCompactSecond.sent).toMatchObject({ ok: true, result: null, transfer: { notModified: true } });
  });

  describe('with a schedule index of several thousand rows', () => {
    const indexRead = { channel: 'maker:schedule:list-sidebar-index-runs', args: [] };
    const sessionsRead = { channel: 'local-db:sessions:list', args: [200, 'active', { includePinned: true }] };
    const runs = Array.from({ length: 4_400 }, (_, i) => ({
      runId: createHash('sha256').update(`run-${i}`).digest('hex').slice(0, 36),
      scheduleId: createHash('sha256').update(`schedule-${i % 250}`).digest('hex').slice(0, 36),
      scheduleName: `Follow-up automation ${i % 250}`,
      scheduleStatus: 'expired',
      scheduleSource: 'user',
      workingDir: '/Users/user/code/project-a',
      sessionId: createHash('sha256').update(`session-${i}`).digest('hex').slice(0, 36),
      status: 'success',
      costAttribution: 'exact',
      readAt: 1_790_000_000_000 + i * 977,
      firedAt: 1_790_000_000_000 + i * 971,
    }));
    const indexAt = (revision: number) => ({
      runs: runs.map((run, i) => (i === revision ? { ...run, readAt: run.readAt + revision } : run)),
      inflightRunIds: [],
      inflightPolicies: [],
    });
    const otherLists = [
      sessionsRead,
      { channel: 'maker:schedule:list', args: [null, { summaryOnly: true }] },
      { channel: 'maker:remote-resources:list', args: [{ collection: 'bots' }] },
    ];
    const rowsAt = (revision: number) => Array.from({ length: 560 }, (_, i) => ({
      id: `row-${i}`,
      title: i === revision ? `Renamed ${revision}` : `Task ${i}`,
      preview: 'preview text '.repeat(55),
    }));
    const connect = (bases = new InvokeDeltaBases(), cache = new InvokeResultCache(codec), src = 'controller') => {
      const inbound = new InboundInvokeTransferOptions();
      let seq = 0;
      const read = (request: { channel: string; args: unknown[] }, result: unknown) => {
        const prepared = cache.prepare('desktop', request);
        const id = `read-${++seq}`;
        inbound.record(src, id, prepared.payload);
        const sent = encodeInvokeResultTransfer(inbound.get(src, id)!, { ok: true, result }, codec, { src, bases });
        expect(prepared.decode(sent)).toEqual({ ok: true, result });
        return { transfer: sent.ok ? sent.transfer : undefined, tagged: prepared.payload.transfer?.ifNoneMatch !== undefined };
      };
      return { bases, cache, read };
    };

    it('keeps sending changes as patches while the other lists refresh in between', () => {
      const { read } = connect();
      read(indexRead, indexAt(0));
      for (const request of otherLists) read(request, rowsAt(0));
      for (let revision = 1; revision <= 4; revision += 1) {
        expect(read(indexRead, indexAt(revision)).transfer?.delta, `index ${revision}`).toBeDefined();
        for (const request of otherLists) {
          expect(read(request, rowsAt(revision)).transfer?.delta, `${request.channel} ${revision}`).toBeDefined();
        }
      }
    });

    it('keeps the newest index base of each controller when several are connected', () => {
      const bases = new InvokeDeltaBases();
      const controllers = ['laptop', 'tablet', 'phone'].map((src) => connect(bases, new InvokeResultCache(codec), src));
      for (const { read } of controllers) read(indexRead, indexAt(0));
      for (let revision = 1; revision <= 2; revision += 1) {
        for (const { read } of controllers) expect(read(indexRead, indexAt(revision)).transfer?.delta).toBeDefined();
      }
    });

    it('keeps list bases on the controller while many message pages are opened', () => {
      const { cache, read } = connect();
      read(indexRead, indexAt(0));
      const page = { rows: 'message text '.repeat(4_000) };
      for (let i = 0; i < 100; i += 1) {
        const prepared = cache.prepare('desktop', { channel: 'local-db:messages:view', args: [`session-${i}`] });
        prepared.decode(encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: page }, codec));
      }
      const reread = read(indexRead, indexAt(1));
      expect(reread.tagged).toBe(true);
      expect(reread.transfer?.delta).toBeDefined();
    });
  });

  it('applies row-level delta, fallbacks, legacy compat and multi-collection bases for maker:remote-resources:list', () => {
    const bases = new InvokeDeltaBases();
    const inbound = new InboundInvokeTransferOptions();
    const cache = new InvokeResultCache(codec);
    const request = {
      channel: 'maker:remote-resources:list',
      args: [{ client: { protocolVersion: 1, primitives: ['status', 'session-link'], locale: 'zh-CN' }, collectionId: 'plugins', limit: 200 }],
    };
    const deterministicIcon = (index: number) => {
      const buf = Buffer.alloc(1500);
      let state = (0x9e3779b9 ^ (index + 1)) >>> 0;
      for (let j = 0; j < buf.length; j++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        buf[j] = (state >>> 24) & 0xff;
      }
      return `data:image/webp;base64,${buf.toString('base64')}`;
    };
    const makeCollection = (updatedIdx: number, revisionSuffix: string, nextCursor?: string) => ({
      collectionId: 'plugins',
      revision: `rev-${revisionSuffix}`,
      items: Array.from({ length: 30 }, (_, i) => ({
        ref: { collectionId: 'plugins', kind: 'plugin', id: `plugin-${i}` },
        display: {
          title: `Plugin ${i}`,
          subtitle: i === updatedIdx ? `Updated ${revisionSuffix}` : `Description ${i}`,
          avatar: { kind: 'asset', value: deterministicIcon(i), fallbackText: 'P' },
          status: { label: 'enabled', tone: 'neutral' },
        },
        links: [],
        actions: [{ id: 'disable', label: 'Disable' }],
        revision: i === updatedIdx ? `item-${i}-${revisionSuffix}` : `item-${i}-0`,
      })),
      ...(nextCursor ? { nextCursor } : {}),
    });

    let reqSeq = 0;
    const roundTrip = (result: unknown, req = request) => {
      const prepared = cache.prepare('desktop', req);
      const id = `rr-${++reqSeq}`;
      inbound.record('phone', id, prepared.payload);
      const sent = encodeInvokeResultTransfer(inbound.get('phone', id)!, { ok: true, result }, codec, { src: 'phone', bases });
      return { prepared, sent, decoded: prepared.decode(sent) };
    };

    const initial = makeCollection(-1, '0');
    const first = roundTrip(initial);
    expect(first.prepared.payload.transfer).toEqual({ gzip: 1, delta: 1 });
    expect(first.sent.ok && first.sent.transfer?.tag).toEqual(expect.any(String));
    expect(first.sent.ok && first.sent.transfer?.delta).toBeUndefined();
    expect(first.decoded).toEqual({ ok: true, result: initial });
    const fullWireBytes = Buffer.byteLength(JSON.stringify(first.sent));

    const unchanged = roundTrip(initial);
    expect(unchanged.sent).toEqual({ ok: true, result: null, transfer: { tag: first.sent.ok ? first.sent.transfer?.tag : undefined, notModified: true } });
    expect(unchanged.decoded).toEqual({ ok: true, result: initial });

    const oneChanged = makeCollection(5, '1');
    const second = roundTrip(oneChanged);
    expect(second.sent.ok && second.sent.transfer?.delta).toBeDefined();
    expect(second.sent.ok && second.sent.transfer?.gzipBase64).toBeUndefined();
    expect(second.decoded).toEqual({ ok: true, result: oneChanged });
    const deltaWireBytes = Buffer.byteLength(JSON.stringify(second.sent));
    expect(deltaWireBytes).toBeLessThan(fullWireBytes * 0.25);

    const paged = makeCollection(5, '2', 'cursor-2');
    const third = roundTrip(paged);
    expect(third.sent.ok && third.sent.transfer?.delta).toBeUndefined();
    expect(third.decoded).toEqual({ ok: true, result: paged });

    const mostlyChanged = {
      ...paged,
      revision: 'rev-3',
      items: paged.items.map((item, idx) => ({ ...item, revision: `bulk-${idx}` })),
    };
    const fourth = roundTrip(mostlyChanged);
    expect(fourth.sent.ok && fourth.sent.transfer?.delta).toBeUndefined();
    expect(fourth.decoded).toEqual({ ok: true, result: mostlyChanged });

    const corruptPrepared = cache.prepare('desktop', request);
    const staleTag = corruptPrepared.payload.transfer?.ifNoneMatch;
    expect(staleTag).toEqual(expect.any(String));
    const corruptDecoded = corruptPrepared.decode({
      ok: true,
      result: null,
      transfer: {
        tag: 'bad-tag',
        delta: { base: staleTag!, length: 12, sample: 0, patch: { o: { revision: { s: 'x' } } } },
      },
    });
    expect(corruptDecoded).toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
    expect(corruptPrepared.retryWithoutBase()).toBe(true);
    expect(cache.prepare('desktop', request).payload.transfer?.ifNoneMatch).toBeUndefined();

    const legacyInbound = new InboundInvokeTransferOptions();
    legacyInbound.record('old-phone', 'leg-1', { ...request, transfer: { gzip: 1 } });
    const legFirst = encodeInvokeResultTransfer(legacyInbound.get('old-phone', 'leg-1')!, { ok: true, result: initial }, codec, { src: 'old-phone', bases });
    expect(legFirst.ok && legFirst.transfer?.delta).toBeUndefined();
    legacyInbound.record('old-phone', 'leg-2', { ...request, transfer: { gzip: 1, ifNoneMatch: legFirst.ok ? legFirst.transfer?.tag : undefined } });
    const legSecond = encodeInvokeResultTransfer(legacyInbound.get('old-phone', 'leg-2')!, { ok: true, result: oneChanged }, codec, { src: 'old-phone', bases });
    expect(legSecond.ok && legSecond.transfer?.delta).toBeUndefined();
    const compatCache = new InvokeResultCache(codec);
    const compatReq = compatCache.prepare('old-host', request);
    expect(compatReq.payload.transfer).toEqual({ gzip: 1, delta: 1 });
    const oldHostWire = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: initial }, codec);
    expect(compatReq.decode(oldHostWire)).toEqual({ ok: true, result: initial });

    const multiBases = new InvokeDeltaBases();
    const multiCache = new InvokeResultCache(codec);
    const multiInbound = new InboundInvokeTransferOptions();
    const multiRequests = [
      { channel: 'local-db:sessions:list', args: [20, 'active'] },
      { channel: 'local-db:sessions:list', args: [20, 'archived'] },
      { channel: 'local-db:sessions:list', args: [20, 'all'] },
      { channel: 'maker:remote-resources:list', args: [{ collectionId: 'teammates', limit: 200 }] },
      { channel: 'maker:remote-resources:list', args: [{ collectionId: 'bot-groups', limit: 200 }] },
      { channel: 'maker:remote-resources:list', args: [{ collectionId: 'plugins', limit: 200 }] },
      { channel: 'maker:remote-resources:list', args: [{ collectionId: 'skills', limit: 200 }] },
      { channel: 'maker:schedule:list-sidebar-index-runs', args: [{ compact: true }] },
      { channel: 'maker:schedule:list-sidebar-index-runs', args: [] },
    ];
    const makeMultiResult = (requestIndex: number, changed: boolean) => {
      const rows = Array.from({ length: 40 }, (_, row) => ({
        id: `s-${requestIndex}-${row}`,
        preview: changed && row === 0 ? 'changed' : 'p'.repeat(120),
      }));
      const channel = multiRequests[requestIndex]!.channel;
      if (channel === 'local-db:sessions:list') return rows;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: rows, inflightPolicies: [] };
      return makeCollection(changed ? 0 : -1, `${changed ? 'upd' : 'init'}-${requestIndex}`);
    };
    for (let i = 0; i < multiRequests.length; i++) {
      const req = multiRequests[i]!;
      const prep = multiCache.prepare('desktop', req);
      multiInbound.record('phone', `m-init-${i}`, prep.payload);
      const payload = makeMultiResult(i, false);
      const wire = encodeInvokeResultTransfer(multiInbound.get('phone', `m-init-${i}`)!, { ok: true, result: payload }, codec, { src: 'phone', bases: multiBases });
      expect(prep.decode(wire)).toEqual({ ok: true, result: payload });
    }
    for (let i = 0; i < multiRequests.length; i++) {
      const req = multiRequests[i]!;
      const prep = multiCache.prepare('desktop', req);
      multiInbound.record('phone', `m-upd-${i}`, prep.payload);
      const updated = makeMultiResult(i, true);
      const wire = encodeInvokeResultTransfer(multiInbound.get('phone', `m-upd-${i}`)!, { ok: true, result: updated }, codec, { src: 'phone', bases: multiBases });
      expect(wire.ok && wire.transfer?.delta).toBeDefined();
      expect(prep.decode(wire)).toEqual({ ok: true, result: updated });
    }
  });

  it('reuses notModified and row-level deltas for ghosts:composer-list across working directories while separating icon modes', () => {
    const bases = new InvokeDeltaBases();
    const inbound = new InboundInvokeTransferOptions();
    const cache = new InvokeResultCache(codec);
    const deterministicText = (seed: number, length: number) => {
      let state = (0x9e3779b9 ^ seed) >>> 0;
      let out = '';
      while (out.length < length) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        out += state.toString(36).padStart(7, '0');
      }
      return out.slice(0, length);
    };
    const makeEntries = (disabledIndex: number, includeIcons = false) =>
      Array.from({ length: 16 }, (_, index) => ({
        id: `plugin-${index}`,
        disabled: index === disabledIndex,
        iconRef: `${index.toString(16).padStart(32, 'a')}`,
        ...(includeIcons ? { iconDataUrl: `data:image/png;base64,${deterministicText(index + 100, 2400)}` } : {}),
        manifest: {
          name: `Plugin ${index}`,
          description: deterministicText(index + 1, 240),
          tools: Array.from({ length: 6 }, (_, toolIndex) => ({
            name: `tool_${index}_${toolIndex}`,
            description: deterministicText((index + 1) * 31 + toolIndex, 180),
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
          })),
        },
      }));

    let seq = 0;
    const roundTrip = (args: unknown[], result: unknown) => {
      const prepared = cache.prepare('desktop', { channel: 'ghosts:composer-list', args });
      const id = `composer-${++seq}`;
      inbound.record('laptop', id, prepared.payload);
      const sent = encodeInvokeResultTransfer(inbound.get('laptop', id)!, { ok: true, result }, codec, { src: 'laptop', bases });
      return { prepared, sent, decoded: prepared.decode(sent) };
    };

    const baseEntries = makeEntries(-1);
    const first = roundTrip(['/repo-a', { iconRefs: 1, knownIcons: ['a'.repeat(32)] }], baseEntries);
    expect(first.prepared.payload.transfer).toEqual({ gzip: 1, delta: 1 });
    expect(first.decoded).toEqual({ ok: true, result: baseEntries });
    const fullWireBytes = Buffer.byteLength(JSON.stringify(first.sent));

    const otherWorkdirSame = roundTrip(['/repo-b', { iconRefs: 1, knownIcons: ['b'.repeat(32), 'a'.repeat(32)] }], baseEntries);
    expect(otherWorkdirSame.sent).toEqual({
      ok: true,
      result: null,
      transfer: { tag: first.sent.ok ? first.sent.transfer?.tag : undefined, notModified: true },
    });
    expect(otherWorkdirSame.decoded).toEqual({ ok: true, result: baseEntries });

    const otherWorkdirDisabled = makeEntries(4);
    const deltaRun = roundTrip(['/repo-c', { iconRefs: 1, knownIcons: ['a'.repeat(32)] }], otherWorkdirDisabled);
    expect(deltaRun.sent.ok && deltaRun.sent.transfer?.delta).toBeDefined();
    expect(deltaRun.sent.ok && deltaRun.sent.transfer?.gzipBase64).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(deltaRun.sent))).toBeLessThan(fullWireBytes * 0.4);
    expect(deltaRun.decoded).toEqual({ ok: true, result: otherWorkdirDisabled });

    const omitIconsFirst = roundTrip(['/repo-c', { iconRefs: 1, omitIcons: true }], baseEntries);
    expect(omitIconsFirst.prepared.payload.transfer?.ifNoneMatch).toBeUndefined();
    expect(omitIconsFirst.decoded).toEqual({ ok: true, result: baseEntries });

    const legacyFirst = roundTrip(['/repo-c'], makeEntries(-1, true));
    expect(legacyFirst.prepared.payload.transfer?.ifNoneMatch).toBeUndefined();
    expect(legacyFirst.decoded).toEqual({ ok: true, result: makeEntries(-1, true) });
  });
});
