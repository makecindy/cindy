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
    // Nothing was remembered, so the next request carries no validator for the cleared result.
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

  // 门槛按 UTF-8 字节、与标签分开（INVOKE_TRANSFER_MIN_GZIP_BYTES）：正文复用 / 增量读取后的 1–4 KB 结果
  // 原来原样发送并在可靠层被二次转义；现在压缩，但不带标签、不占控制端 128 条缓存。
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
    // 不打标签的结果不进缓存：下一次请求不会带 ifNoneMatch。
    expect(cache.prepare('peer', { channel: 'c', args: [] }).payload.transfer).toEqual({ gzip: 1 });
    // 控制端没声明 gzip 时照旧原样。
    expect(encodeInvokeResultTransfer({}, payload, codec)).toBe(payload);
  });

  it('drops a cached large result once the same read comes back small and untagged', () => {
    // 同一读取从 4096 字符以上缩到 1–4 KB：旧标签再也对不上，不能继续占缓存位、每次白带 ifNoneMatch。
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

  // Regression: UTF-16 length understates Chinese wire bytes; an otherwise useful
  // gzip result was discarded. Unit tier, real encoder/decoder, bounded fixture.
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
    // Evicting everything after the request was sent must not lose the snapshot.
    cache.clear();
    expect(second.decode({ ok: true, result: null, transfer: { tag, notModified: true } }))
      .toEqual({ ok: true, result: large });
    // Another peer or other args never reuse this entry.
    expect(cache.prepare('laptop', request).payload.transfer?.ifNoneMatch).toBeUndefined();
  });

  it('turns an unexpected notModified into an error instead of returning stale data', () => {
    const cache = new InvokeResultCache(codec);
    const prepared = cache.prepare('desktop', { channel: 'c', args: [] });
    expect(prepared.decode({ ok: true, result: null, transfer: { tag: 'other', notModified: true } }))
      .toMatchObject({ ok: false, error: { code: 'IPC_ERROR' } });
  });

  // 测试价值
  // - 生产入口与可观察结果：InvokeResultCache.prepare/decode。缓存条数上限提升至 128 后，
  //   交错查询 40–128 条列表/元数据不再互相挤出 ifNoneMatch，超过 128 条按 LRU 淘汰最旧条目，
  //   同时 4 MiB 字符内存上限仍严格生效。
  // - Bug／规则依据：航班弱网下 32 条缓存被快速挤出导致反复全量重拉；engineering-conventions.md 缓存有界约束。
  // - 现有覆盖缺口：原测试仅插入 40 条校验 32 条上限，未验证 128 条保留、129 条 LRU 淘汰与 4 MiB 字符总上限。
  // - 最小失败输入：129 条 5 KiB 条目验证条数上限 + 5 条 1 MiB 条目验证字符总上限。
  // - tier：unit（纯内存编解码，<50ms）。
  it('bounds the controller cache at 128 entries while enforcing the 4 MiB char memory ceiling', () => {
    const cache = new InvokeResultCache(codec);
    const medium = { rows: 'a'.repeat(INVOKE_TRANSFER_MIN_CHARS + 512) };
    const encodedMedium = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: medium }, codec);
    for (let i = 0; i < 128; i += 1) {
      const prepared = cache.prepare('desktop', { channel: 'c', args: [i] });
      prepared.decode(encodedMedium);
    }
    // All 128 distinct metadata/list queries stay cached (previously evicted past 32).
    expect(cache.prepare('desktop', { channel: 'c', args: [0] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(cache.prepare('desktop', { channel: 'c', args: [39] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(cache.prepare('desktop', { channel: 'c', args: [127] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));

    // 129th entry evicts the LRU oldest entry (args: [0]).
    cache.prepare('desktop', { channel: 'c', args: [128] }).decode(encodedMedium);
    expect(cache.prepare('desktop', { channel: 'c', args: [0] }).payload.transfer?.ifNoneMatch).toBeUndefined();
    expect(cache.prepare('desktop', { channel: 'c', args: [1] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));
    expect(cache.prepare('desktop', { channel: 'c', args: [128] }).payload.transfer?.ifNoneMatch).toEqual(expect.any(String));

    // Char ceiling (4 MiB) still bounds memory even when entry count << 128.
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
    // Host and controller through their real entries, as client.sendInvokeResult / invoke run them.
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
    // One changed row of ~1.8 KB UTF-8: the patch sits between 1 KiB and the 4096-character tag threshold.
    const changed = rows.map((row, i) => (i === 7 ? { ...row, preview: '进度更新'.repeat(150) } : row));
    const medium = roundTrip(changed);
    const mediumDelta = (medium.sent as { transfer?: { delta?: { gzipBase64?: string; patch?: unknown } } }).transfer?.delta;
    expect(mediumDelta?.gzipBase64).toEqual(expect.any(String));
    expect(mediumDelta?.patch).toBeUndefined();
    expect(medium.decoded).toEqual({ ok: true, result: changed });
    // A patch under 1 KiB stays plain: gzip + base64 would not pay for its wrapper.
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
    // One plain (re-serialized) base plus deltas: the ninth read goes without a base.
    expect(sent.slice(0, 7)).toEqual(['t0', 't1', 't2', 't3', 't4', 't5', 't6']);
    expect(sent.at(-1)).toBeUndefined();
  });

  it('rejects a same-length rebuild with rows out of place on a controller that cannot hash', () => {
    // Mobile injects gunzip only: length and the sampled digest are its whole check.
    const cache = new InvokeResultCache({ gunzipBase64: codec.gunzipBase64 });
    const request = { channel: 'local-db:sessions:list', args: [200, 'active'] };
    const rows = [{ id: 'a', title: 'x'.repeat(40) }, { id: 'b', title: 'y'.repeat(40) }];
    cache.prepare('desktop', request).decode({ ok: true, result: rows, transfer: { tag: 'base' } });
    const expected = JSON.stringify([rows[1], rows[0], { id: 'c', title: 'z'.repeat(40) }]);
    const prepared = cache.prepare('desktop', request);
    expect(prepared.payload.transfer).toEqual({ gzip: 1, ifNoneMatch: 'base', delta: 1 });
    // Indices swapped against the expected order: same length, different text.
    expect(prepared.decode({ ok: true, result: null, transfer: { tag: 'next', delta: {
      base: 'base', length: expected.length, sample: sampleInvokeResultText(expected),
      patch: { a: [0, 1, [{ id: 'c', title: 'z'.repeat(40) }]] } } } })).toMatchObject({ ok: false });
    expect(prepared.retryWithoutBase()).toBe(true);
    expect(cache.prepare('desktop', request).payload.transfer?.ifNoneMatch).toBeUndefined();
  });

  it('refuses a patch that repeats a large base element past the decode limit', () => {
    // Each index reuses one 1 MB element; 8 references would rebuild 8 MB from a few bytes.
    const base = JSON.stringify([{ body: 'x'.repeat(1024 * 1024) }]);
    expect(() => applyInvokeResultPatch(base, { a: Array(8).fill(0) }, INVOKE_TRANSFER_MAX_CHARS))
      .toThrow('delta result too large');
  });

  // 测试价值
  // - 生产入口与可观察结果：InvokeResultCache.prepare/decode + InboundInvokeTransferOptions + encodeInvokeResultTransfer + RetiredInvokeTracker。
  //   弱网滞后期间前一次增量尚未送达控制端时，后续携带旧 ifNoneMatch 的重试与 fresh/非 fresh 混合读取仍命中已确认基准回小增量，不退回连续 200+ KiB 全文。
  // - Bug／规则依据：64 帧可靠窗口积压事故（6 条 sessions:list 共 1385 KiB 全量快照）；engineering-conventions.md §8 客户端读取性能。
  // - 现有覆盖缺口：原有测试每次串行收到响应才发下一笔，未覆盖「中间响应滞留在慢队列、控制端仍持旧 tag 重试」及 fresh 参数导致的缓存键分裂。
  // - 最小失败输入：基准 tag-0 已确认后连续发生 3 次单行更新，控制端仍持 tag-0 并切换 fresh:true 读取。
  // - tier：unit（真实 zlib/sha256 编解码，<20ms）。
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

    // Simulate 3 unacknowledged refreshes (including fresh:true) before req-1..req-3 reach the phone:
    // every request still carries tag-0 as ifNoneMatch, and every response must stay a compact delta.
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

  // 测试价值
  // - 生产入口与可观察结果：InvokeResultCache.prepare/decode + InboundInvokeTransferOptions + encodeInvokeResultTransfer + InvokeDeltaBases。
  //   `maker:schedule:list-sidebar-index-runs` 在数百条运行中仅 1 条变更时返回小增量补丁并逐字还原；
  //   同一控制端同时持有 `local-db:sessions:list` 与 `maker:schedule:list-sidebar-index-runs`（含 `[]` 与 `[{ compact: true }]`）时互不淘汰且参数键严格隔离。
  // - Bug／规则依据：航班弱网实测 `maker:schedule:list-sidebar-index-runs` 占手机流量 75.7%（未入 INVOKE_DELTA_CHANNELS 导致单条触发即重下整份快照）；protocol-compatibility.md。
  // - 现有覆盖缺口：此前仅测试 `local-db:sessions:list` 的顶层数组补丁，未覆盖顶层对象 `{ runs, inflightRunIds, inflightPolicies }` 与多通道同对端基准备存。
  // - 最小失败输入：300 条 sidebar runs 中更新 1 条并变更 `inflightPolicies`，同时交错读取 `sessions:list` 与非 compact 索引。
  // - tier：unit（真实 zlib/sha256 编解码，<30ms）。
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

    // Populate other per-peer delta slots (sessions:list + non-compact schedule index) to verify
    // the shared per-peer budget holds all of them without evicting compact schedule index.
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

    // Mutate 1 of 300 runs + inflightPolicies: must emit a tiny delta instead of a full response.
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

    // Identical third read short-circuits with notModified.
    const third = roundTrip(compactReq, updatedSnapshot);
    expect(third.sent).toMatchObject({ ok: true, result: null, transfer: { notModified: true } });
    expect(third.decoded).toEqual({ ok: true, result: updatedSnapshot });

    // sessions:list base is still intact (not evicted by schedule index reads).
    const updatedSessions = bigSessions.map((row, i) => (i === 5 ? { ...row, title: 'Updated Task 5' } : row));
    const sessionsDelta = roundTrip(sessionsReq, updatedSessions);
    expect(sessionsDelta.sent.ok && sessionsDelta.sent.transfer?.delta).toBeDefined();
    expect(sessionsDelta.decoded).toEqual({ ok: true, result: updatedSessions });

    // Non-compact key stays isolated from compact key.
    const nonCompactSecond = roundTrip({ channel: 'maker:schedule:list-sidebar-index-runs', args: [{ compact: false }] }, fullSnapshot);
    expect(nonCompactSecond.sent).toMatchObject({ ok: true, result: null, transfer: { notModified: true } });
  });

  // - 生产入口与可观察结果：InvokeResultCache.prepare/decode + InboundInvokeTransferOptions + encodeInvokeResultTransfer + InvokeDeltaBases，
  //   针对 maker:remote-resources:list 的真实 RemoteCollectionListResponse 形状验证增量补丁、notModified 短路、结构变化/大改回退全文、
  //   新旧端双向兼容与同对端多集合基准共存。
  // - Bug／规则依据：2026-12-07 航班弱网日志实测 maker:remote-resources:list 单次回包 774 KB 且反复全量重传；protocol-compatibility.md 向前/向后兼容要求。
  // - 现有覆盖缺口：此前仅对顶层数组 local-db:sessions:list 测过 delta，未覆盖顶层对象含 revision + items[] + 可选 nextCursor 的列表结构与多集合同 peer 槽位共存。
  // - 最小失败输入：30 项 RemoteCollectionListResponse 单项变更、nextCursor 出现/消失、旧端不带 delta:1、单 peer 同时持有 6 个列表基准。
  // - tier：unit（真实 zlib/sha256 编解码，<30ms）。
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

    // 1) First pull declares delta: 1 and receives full snapshot + tag.
    const initial = makeCollection(-1, '0');
    const first = roundTrip(initial);
    expect(first.prepared.payload.transfer).toEqual({ gzip: 1, delta: 1 });
    expect(first.sent.ok && first.sent.transfer?.tag).toEqual(expect.any(String));
    expect(first.sent.ok && first.sent.transfer?.delta).toBeUndefined();
    expect(first.decoded).toEqual({ ok: true, result: initial });
    const fullWireBytes = Buffer.byteLength(JSON.stringify(first.sent));

    // 2) Unchanged pull hits notModified.
    const unchanged = roundTrip(initial);
    expect(unchanged.sent).toEqual({ ok: true, result: null, transfer: { tag: first.sent.ok ? first.sent.transfer?.tag : undefined, notModified: true } });
    expect(unchanged.decoded).toEqual({ ok: true, result: initial });

    // 3) Single-item change produces a compact delta patch << full response and decodes identically.
    const oneChanged = makeCollection(5, '1');
    const second = roundTrip(oneChanged);
    expect(second.sent.ok && second.sent.transfer?.delta).toBeDefined();
    expect(second.sent.ok && second.sent.transfer?.gzipBase64).toBeUndefined();
    expect(second.decoded).toEqual({ ok: true, result: oneChanged });
    const deltaWireBytes = Buffer.byteLength(JSON.stringify(second.sent));
    expect(deltaWireBytes).toBeLessThan(fullWireBytes * 0.25);

    // 4) Key-shape change (nextCursor appears) safely falls back to full result instead of broken patch.
    const paged = makeCollection(5, '2', 'cursor-2');
    const third = roundTrip(paged);
    expect(third.sent.ok && third.sent.transfer?.delta).toBeUndefined();
    expect(third.decoded).toEqual({ ok: true, result: paged });

    // 5) Over 50% items changed safely falls back to full result.
    const mostlyChanged = {
      ...paged,
      revision: 'rev-3',
      items: paged.items.map((item, idx) => ({ ...item, revision: `bulk-${idx}` })),
    };
    const fourth = roundTrip(mostlyChanged);
    expect(fourth.sent.ok && fourth.sent.transfer?.delta).toBeUndefined();
    expect(fourth.decoded).toEqual({ ok: true, result: mostlyChanged });

    // 6) Corrupted delta triggers retryWithoutBase() and drops stale base for clean full re-fetch.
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

    // 7) Forward/backward compatibility:
    // Legacy controller omits delta: 1 -> new host never emits delta.
    const legacyInbound = new InboundInvokeTransferOptions();
    legacyInbound.record('old-phone', 'leg-1', { ...request, transfer: { gzip: 1 } });
    const legFirst = encodeInvokeResultTransfer(legacyInbound.get('old-phone', 'leg-1')!, { ok: true, result: initial }, codec, { src: 'old-phone', bases });
    expect(legFirst.ok && legFirst.transfer?.delta).toBeUndefined();
    legacyInbound.record('old-phone', 'leg-2', { ...request, transfer: { gzip: 1, ifNoneMatch: legFirst.ok ? legFirst.transfer?.tag : undefined } });
    const legSecond = encodeInvokeResultTransfer(legacyInbound.get('old-phone', 'leg-2')!, { ok: true, result: oneChanged }, codec, { src: 'old-phone', bases });
    expect(legSecond.ok && legSecond.transfer?.delta).toBeUndefined();
    // Legacy host ignores delta: 1 and sends full gzip -> new controller accepts seamlessly.
    const compatCache = new InvokeResultCache(codec);
    const compatReq = compatCache.prepare('old-host', request);
    expect(compatReq.payload.transfer).toEqual({ gzip: 1, delta: 1 });
    const oldHostWire = encodeInvokeResultTransfer({ gzip: 1 }, { ok: true, result: initial }, codec);
    expect(compatReq.decode(oldHostWire)).toEqual({ ok: true, result: initial });

    // 8) Same peer holding session lists, remote resources, and both schedule projections.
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
});
