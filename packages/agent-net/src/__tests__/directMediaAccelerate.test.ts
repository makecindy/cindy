import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECT_ACCELERATE_PREFERENCE_TTL_MS,
  DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS,
  DIRECT_UPLOAD_PROBE_CHUNK_BYTES,
  DirectMediaRouteState,
  MEDIA_ENCRYPTED_HEADER_BYTES,
  MEDIA_PLAINTEXT_CHUNK_BYTES,
  MEDIA_TRANSFER_DIRECT,
  MEDIA_TRANSFER_HEADER,
} from '@cindy/agent-net-protocol';
import { createPrivateNetwork, generateIdentity, signature, verifyCertificate } from '@cindy/agent-net-relay';
import { openNativeMediaReader, uploadNativeMedia, type NativeMediaApi } from '../nativeMedia.js';
import type { NativeEnginePort } from '../nativeTransport.js';
import { PortableAgentNetClient } from '../portableClient.js';

const StreamingResponse = globalThis.Response;
class ReactNativeFileReader {
  result: ArrayBuffer | null = null;
  error: unknown = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then(
      result => { this.result = result; this.onload?.(); },
      error => { this.error = error; this.onerror?.(); },
    );
  }
}
vi.stubGlobal('FileReader', ReactNativeFileReader);
const { Response: ReactNativeResponse, Headers: ReactNativeHeaders } = createRequire(import.meta.url)('whatwg-fetch') as {
  Response: typeof Response;
  Headers: typeof Headers;
};
vi.unstubAllGlobals();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function createPortableAccelerateFixture(options: {
  onStorage?: (kind: 'primary' | 'accelerate', url: URL, init: RequestInit, stored: Map<string, Buffer>) => Promise<Response | undefined> | Response | undefined;
  now?: () => number;
  mediaRoute?: DirectMediaRouteState;
  grantAccelerate?: boolean;
  preferAccelerate?: () => boolean;
  directReadHedgeDelayMs?: number;
  directReadHeaderTimeoutMs?: number;
  directReadBodyTimeoutMs?: number;
  directUploadTimeoutMs?: number;
  directUploadPrimaryCutoffMs?: (bytes: number) => number;
  directUpload?: (
    target: { method: string; url: string; headers: Record<string, string> },
    body: Uint8Array,
    options: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<{ status: number }>;
} = {}) {
  const identity = generateIdentity('mobile');
  const { bootstrap } = createPrivateNetwork('MobileNet', identity);
  const stored = new Map<string, Buffer>();
  const calls: string[] = [];
  let relayedReads = 0;
  let totalExpected = 10;
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url.host}${url.pathname}`);
    if (url.host === 'storage.example.test' || url.host === 'storage-acc.example.test') {
      const kind = url.host === 'storage-acc.example.test' ? 'accelerate' : 'primary';
      const custom = await options.onStorage?.(kind, url, init ?? {}, stored);
      if (custom) return custom;
      const id = url.pathname.slice(1);
      if (method === 'POST') {
        const position = Number(url.searchParams.get('position'));
        const body = Buffer.from(init!.body as Uint8Array);
        const current = stored.get(id) ?? Buffer.alloc(0);
        if (current.length !== position) return new Response(null, { status: 409 });
        stored.set(id, Buffer.concat([current, body]));
        return new Response(null, { status: 200 });
      }
      const object = stored.get(id)!;
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec((init!.headers as Record<string, string>).range)!.map(Number);
      return new Response(new Uint8Array(object.subarray(start, end + 1)), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${object.length}` } });
    }
    const id = url.pathname.split('/')[4];
    if (method === 'POST' && url.pathname.endsWith('/media')) {
      const body = JSON.parse(String(init!.body));
      totalExpected = body.size;
      const prefer = options.grantAccelerate !== false && options.preferAccelerate?.() === true;
      return jsonResponse({
        id: 'obj-1',
        chunkBytes: 8 * 1024 * 1024,
        ...(body.transfer === MEDIA_TRANSFER_DIRECT
          ? { transfer: MEDIA_TRANSFER_DIRECT, ...(prefer ? { preferAccelerate: true } : {}) }
          : {}),
      });
    }
    if (url.pathname.endsWith('/upload')) {
      const body = JSON.parse(String(init!.body));
      const expiresAt = (options.now?.() ?? Date.now()) + 60_000;
      const prefer = options.grantAccelerate !== false && options.preferAccelerate?.() === true;
      return jsonResponse({
        request: { method: 'POST', url: `https://storage.example.test/${id}?position=${body.offset}`, headers: { 'content-md5': body.md5 }, expiresAt },
        ...(options.grantAccelerate !== false
          ? {
            accelerate: { method: 'POST', url: `https://storage-acc.example.test/${id}?position=${body.offset}`, headers: { 'content-md5': body.md5 }, expiresAt },
            ...(prefer ? { preferAccelerate: true } : {}),
          }
          : {}),
      });
    }
    if (url.pathname.endsWith('/commit')) {
      const received = stored.get(id)?.length ?? 0;
      return jsonResponse({ received, complete: received === totalExpected });
    }
    if (method === 'PUT') {
      stored.set(id, Buffer.concat([stored.get(id) ?? Buffer.alloc(0), Buffer.from(init!.body as Uint8Array)]));
      const received = stored.get(id)!.length;
      return jsonResponse({ received, complete: received === totalExpected });
    }
    const headers = init!.headers as Record<string, string>;
    if (headers[MEDIA_TRANSFER_HEADER] !== MEDIA_TRANSFER_DIRECT) {
      relayedReads++;
      const object = stored.get(id)!;
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!.map(Number);
      return new Response(new Uint8Array(object.subarray(start, end + 1)), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${object.length}` } });
    }
    const expiresAt = (options.now?.() ?? Date.now()) + 60_000;
    const prefer = options.grantAccelerate !== false && options.preferAccelerate?.() === true;
    return jsonResponse(
      {
        transfer: MEDIA_TRANSFER_DIRECT,
        size: stored.get(id)?.length ?? 10,
        request: { method: 'GET', url: `https://storage.example.test/${id}`, headers: {}, expiresAt },
        ...(options.grantAccelerate !== false
          ? {
            accelerate: { method: 'GET', url: `https://storage-acc.example.test/${id}`, headers: {}, expiresAt },
            ...(prefer ? { preferAccelerate: true } : {}),
          }
          : {}),
      },
      { [MEDIA_TRANSFER_HEADER]: MEDIA_TRANSFER_DIRECT },
    );
  };
  const api = new PortableAgentNetClient(
    'https://relay.example.test',
    {
      identity,
      sign: async text => signature(identity.signingPrivateKey, text),
      random: async () => Buffer.alloc(32, 7).toString('base64url'),
    },
    bootstrap.ownerCertificate,
    bootstrap.rootPublicKey,
    {
      verifyCertificate,
      assertCurrent() {},
      fetch: fetchStub,
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      md5: value => new Uint8Array(createHash('md5').update(value).digest()),
      createWebSocket() { throw new Error('No WebSocket'); },
      now: options.now,
      mediaRoute: options.mediaRoute,
      directReadHedgeDelayMs: options.directReadHedgeDelayMs,
      directReadHeaderTimeoutMs: options.directReadHeaderTimeoutMs,
      directReadBodyTimeoutMs: options.directReadBodyTimeoutMs,
      directUploadTimeoutMs: options.directUploadTimeoutMs,
      directUploadPrimaryCutoffMs: options.directUploadPrimaryCutoffMs,
      directUpload: options.directUpload,
    },
  );
  return { api, stored, calls, relayedReads: () => relayedReads };
}

describe('mobile PortableAgentNetClient direct media acceleration and nativeMedia pipelining', () => {
  it('cuts off slow primary upload, switches to accelerate, remembers it, and resets on resetMediaRoutes', async () => {
    vi.useFakeTimers();
    let now = 100_000;
    let primaryStalls = true;
    const f = createPortableAccelerateFixture({
      now: () => now,
      directUploadPrimaryCutoffMs: () => 6_000,
      onStorage: (kind, _url, init) => {
        if (kind === 'primary' && primaryStalls) {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return undefined;
      },
    });
    const created = await f.api.createMedia('peer', 10);
    const firstChunk = f.api.putMediaChunk(created.id, 0, Buffer.from('hello'));
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(firstChunk).resolves.toEqual({ received: 5, complete: false });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual([
      'POST storage.example.test/obj-1',
      'POST storage-acc.example.test/obj-1',
    ]);

    f.calls.length = 0;
    await expect(f.api.putMediaChunk(created.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage-acc.example.test/obj-1']);

    primaryStalls = false;
    f.api.resetMediaRoutes();
    f.stored.clear();
    f.calls.length = 0;
    const next = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(next.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage.example.test/obj-1']);
  });

  it('promotes to accelerate after a slow but successful primary upload', async () => {
    let now = 200_000;
    const f = createPortableAccelerateFixture({
      now: () => now,
      onStorage: (kind) => {
        if (kind === 'primary') now += 5_000;
        return undefined;
      },
    });
    const created = await f.api.createMedia('peer', 10);
    await expect(f.api.putMediaChunk(created.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: false });
    f.calls.length = 0;
    await expect(f.api.putMediaChunk(created.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage-acc.example.test/obj-1']);
  });

  it('hedges slow mobile direct reads after hedgeDelay, locks accelerate, and falls back to primary then relay on failures', async () => {
    vi.useFakeTimers();
    let now = 300_000;
    let primaryStalls = true;
    let primaryAborted = false;
    let accelerateFails = false;
    const f = createPortableAccelerateFixture({
      now: () => now,
      directReadHedgeDelayMs: 1_500,
      directReadHeaderTimeoutMs: 6_000,
      onStorage: (kind, _url, init) => {
        if (kind === 'primary' && primaryStalls) {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => { primaryAborted = true; reject(new Error('aborted')); }, { once: true });
          });
        }
        if (kind === 'accelerate' && accelerateFails) throw new TypeError('accelerate unreachable');
        return undefined;
      },
    });
    f.stored.set('obj-1', Buffer.from('helloworld'));

    const read1 = f.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text());
    await vi.advanceTimersByTimeAsync(1_499);
    expect(f.calls.filter(c => c.includes('storage-acc'))).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(read1).resolves.toBe('hello');
    expect(primaryAborted).toBe(true);

    f.calls.length = 0;
    await expect(f.api.withMediaResponse('obj-1', 'bytes=5-9', r => r.text())).resolves.toBe('world');
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['GET storage-acc.example.test/obj-1']);

    primaryStalls = false;
    accelerateFails = true;
    f.calls.length = 0;
    await expect(f.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text())).resolves.toBe('hello');
    expect(f.calls.filter(c => c.includes('storage'))).toEqual([
      'GET storage-acc.example.test/obj-1',
      'GET storage.example.test/obj-1',
    ]);

    primaryStalls = true;
    accelerateFails = true;
    now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS + 1;
    const readRelay = f.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text());
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(readRelay).resolves.toBe('hello');
    expect(f.relayedReads()).toBe(1);
  });

  it('pipelines nativeMedia encryption with in-flight chunk uploads and respects first-chunk probe size', async () => {
    const events: string[] = [];
    const uploadedOffsets: Array<{ offset: number; length: number }> = [];
    let releaseFirstUpload!: () => void;
    const firstUploadStarted = new Promise<void>(resolve => { releaseFirstUpload = resolve; });
    let holdFirstUpload!: () => void;
    const firstUploadGate = new Promise<void>(resolve => { holdFirstUpload = resolve; });
    const header = Buffer.alloc(MEDIA_ENCRYPTED_HEADER_BYTES, 1);
    const totalSize = 3 * MEDIA_PLAINTEXT_CHUNK_BYTES;
    const encryptedTotal = MEDIA_ENCRYPTED_HEADER_BYTES + totalSize + 3 * 16;
    const engine: NativeEnginePort = {
      async command<T>(input: Record<string, unknown>): Promise<T> {
        if (input.op === 'mediaCreateUpload') {
          return { id: 1, header: header.toString('base64url'), size: totalSize, encryptedSize: encryptedTotal, headerSha256: 'a'.repeat(64) } as T;
        }
        if (input.op === 'mediaEncrypt') {
          events.push('encrypt');
          const plain = Buffer.from(String(input.data), 'base64url');
          return Buffer.concat([plain, Buffer.alloc(16, 2)]).toString('base64url') as T;
        }
        if (input.op === 'mediaFinish') return { sha256: 'b'.repeat(64) } as T;
        return undefined as T;
      },
      async destroy() {},
    };
    const api: NativeMediaApi = {
      async request<T>() { return undefined as T; },
      async createMedia() { return { id: '11111111-1111-4111-8111-111111111111', chunkBytes: 8 * 1024 * 1024 }; },
      directUploadChunkLimit(_id, chunkBytes, _total, written) {
        return written === 0 ? DIRECT_UPLOAD_PROBE_CHUNK_BYTES : chunkBytes;
      },
      async putMediaChunk(_id, offset, bytes) {
        events.push(`upload-start:${offset}`);
        uploadedOffsets.push({ offset, length: bytes.byteLength });
        if (offset === 0) {
          releaseFirstUpload();
          await firstUploadGate;
        }
        events.push(`upload-end:${offset}`);
        return { received: offset + bytes.byteLength, complete: offset + bytes.byteLength === encryptedTotal };
      },
      async withMediaResponse() { throw new Error('unused'); },
    };
    const uploadPromise = uploadNativeMedia(
      api,
      engine,
      'peer',
      'key',
      totalSize,
      async (_offset, length) => new Uint8Array(length),
    );
    await firstUploadStarted;
    await Promise.resolve();
    await Promise.resolve();
    const encryptCountBeforeFirstUploadEnds = events.filter(e => e === 'encrypt').length;
    expect(encryptCountBeforeFirstUploadEnds).toBeGreaterThanOrEqual(2);
    holdFirstUpload();
    const result = await uploadPromise;
    expect(result.sha256).toBe('b'.repeat(64));
    expect(uploadedOffsets).toEqual([
      { offset: 0, length: DIRECT_UPLOAD_PROBE_CHUNK_BYTES },
      { offset: DIRECT_UPLOAD_PROBE_CHUNK_BYTES, length: 2 * (MEDIA_PLAINTEXT_CHUNK_BYTES + 16) },
    ]);
  });

  it('falls back to healthy primary when accelerate refuses with 403, switches on stalled 206 body, preserves 600s timeout without accelerate, and shares route state', async () => {
    let blockPrimary = true;
    let refuseAccelerate = false;
    const f = createPortableAccelerateFixture({
      directReadHedgeDelayMs: 25,
      directReadBodyTimeoutMs: 80,
      onStorage: async (kind) => {
        if (kind === 'primary' && blockPrimary) throw new TypeError('primary blocked');
        if (kind === 'accelerate' && refuseAccelerate) return new Response('AccessDenied', { status: 403 });
        return undefined;
      },
    });
    const created1 = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(created1.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });

    blockPrimary = false;
    refuseAccelerate = true;
    f.calls.length = 0;
    const created2 = await f.api.createMedia('peer', 10);
    await expect(f.api.putMediaChunk(created2.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual([
      'POST storage-acc.example.test/obj-1',
      'POST storage.example.test/obj-1',
    ]);

    blockPrimary = true;
    refuseAccelerate = false;
    await expect(f.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text())).resolves.toBe('hello');

    blockPrimary = false;
    refuseAccelerate = true;
    f.calls.length = 0;
    await expect(f.api.withMediaResponse('obj-1', 'bytes=5-9', r => r.text())).resolves.toBe('world');
    expect(f.calls.filter(c => c.includes('storage'))).toEqual([
      'GET storage-acc.example.test/obj-1',
      'GET storage.example.test/obj-1',
    ]);

    let stallPrimaryBody = true;
    const fStall = createPortableAccelerateFixture({
      directReadHedgeDelayMs: 25,
      directReadHeaderTimeoutMs: 120,
      directReadBodyTimeoutMs: 80,
      onStorage: async (kind, _url, init, stored) => {
        if (kind === 'primary' && init.method !== 'POST' && stallPrimaryBody) {
          const body = new ReadableStream<Uint8Array>({
            start() {},
          });
          return new Response(body, { status: 206, headers: { 'content-range': `bytes 0-4/${stored.get('obj-1')!.length}` } });
        }
        return undefined;
      },
    });
    fStall.stored.set('obj-1', Buffer.from('helloworld'));
    await expect(fStall.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text())).resolves.toBe('hello');
    expect(fStall.calls.filter(c => c.includes('storage'))).toEqual([
      'GET storage.example.test/obj-1',
      'GET storage-acc.example.test/obj-1',
    ]);

    stallPrimaryBody = false;
    fStall.calls.length = 0;
    await expect(fStall.api.withMediaResponse('obj-1', 'bytes=5-9', r => r.text())).resolves.toBe('world');
    expect(fStall.calls.filter(c => c.includes('storage'))).toEqual(['GET storage-acc.example.test/obj-1']);

    const seenTimeouts: number[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const fNoAcc = createPortableAccelerateFixture({
        grantAccelerate: false,
        onStorage: () => {
          for (const call of setTimeoutSpy.mock.calls) {
            if (typeof call[1] === 'number') seenTimeouts.push(call[1]);
          }
          return undefined;
        },
      });
      const created = await fNoAcc.api.createMedia('peer', 5);
      await fNoAcc.api.putMediaChunk(created.id, 0, Buffer.from('hello'));
    } finally {
      setTimeoutSpy.mockRestore();
    }
    expect(seenTimeouts).toContain(DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS);

    const sharedRoute = new DirectMediaRouteState();
    let failSharedPrimary = true;
    const f1 = createPortableAccelerateFixture({
      mediaRoute: sharedRoute,
      onStorage: (kind) => { if (kind === 'primary' && failSharedPrimary) throw new TypeError('blocked'); return undefined; },
    });
    const c1 = await f1.api.createMedia('peer', 5);
    await f1.api.putMediaChunk(c1.id, 0, Buffer.from('hello'));
    const f2 = createPortableAccelerateFixture({
      mediaRoute: sharedRoute,
      onStorage: (kind) => { if (kind === 'primary' && failSharedPrimary) throw new TypeError('blocked'); return undefined; },
    });
    const c2 = await f2.api.createMedia('peer', 5);
    await f2.api.putMediaChunk(c2.id, 0, Buffer.from('hello'));
    expect(f2.calls.filter(c => c.includes('storage'))).toEqual(['POST storage-acc.example.test/obj-1']);

    failSharedPrimary = false;
    sharedRoute.reset();
    f2.calls.length = 0;
    const c3 = await f2.api.createMedia('peer', 10);
    await f2.api.putMediaChunk(c3.id, 5, Buffer.from('world'));
    expect(f2.calls.filter(c => c.includes('storage'))).toEqual(['POST storage.example.test/obj-1']);
  });

  it('preserves relay upload fallback when primary is unreachable and accelerate returns 403, and falls back on preferred accelerate mid-body stall', async () => {
    const fRelay1 = createPortableAccelerateFixture({
      directUploadPrimaryCutoffMs: () => 50,
      onStorage: (kind) => {
        if (kind === 'primary') throw new TypeError('primary unreachable');
        return new Response('AccessDenied', { status: 403 });
      },
    });
    const c1 = await fRelay1.api.createMedia('peer', 5);
    await expect(fRelay1.api.putMediaChunk(c1.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(fRelay1.calls.filter(c => c.includes('storage'))).toEqual([
      'POST storage.example.test/obj-1',
      'POST storage-acc.example.test/obj-1',
    ]);
    expect(fRelay1.calls.filter(c => c.startsWith('PUT '))).toEqual(['PUT relay.example.test/api/agent-net/media/obj-1']);
    expect(fRelay1.stored.get('obj-1')?.toString('utf8')).toBe('hello');

    let refuseAcc = false;
    const fRelay2 = createPortableAccelerateFixture({
      directUploadPrimaryCutoffMs: () => 50,
      onStorage: (kind) => {
        if (kind === 'primary') throw new TypeError('primary unreachable');
        if (refuseAcc) return new Response('AccessDenied', { status: 403 });
        return undefined;
      },
    });
    const warm = await fRelay2.api.createMedia('peer', 5);
    await fRelay2.api.putMediaChunk(warm.id, 0, Buffer.from('hello'));
    refuseAcc = true;
    fRelay2.calls.length = 0;
    const c2 = await fRelay2.api.createMedia('peer', 10);
    await expect(fRelay2.api.putMediaChunk(c2.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
    expect(fRelay2.calls.filter(c => c.includes('storage'))).toEqual([
      'POST storage-acc.example.test/obj-1',
      'POST storage.example.test/obj-1',
    ]);
    expect(fRelay2.calls.filter(c => c.startsWith('PUT '))).toEqual(['PUT relay.example.test/api/agent-net/media/obj-1']);
    expect(fRelay2.stored.get('obj-1')?.toString('utf8')).toBe('helloworld');

    let blockPrimaryRead = true;
    let stallAccelerateRead = false;
    const fRead = createPortableAccelerateFixture({
      directReadHedgeDelayMs: 25,
      directReadHeaderTimeoutMs: 120,
      directReadBodyTimeoutMs: 80,
      onStorage: (kind, _url, init, stored) => {
        if (kind === 'primary' && blockPrimaryRead) throw new TypeError('primary blocked');
        if (kind === 'accelerate' && init.method !== 'POST' && stallAccelerateRead) {
          const object = stored.get('obj-1')!;
          const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec((init.headers as Record<string, string>).range)!.map(Number);
          const slice = object.subarray(start, end + 1);
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(slice.subarray(0, 2)));
            },
          });
          return new Response(body, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${object.length}` } });
        }
        return undefined;
      },
    });
    fRead.stored.set('obj-1', Buffer.from('helloworld'));
    await expect(fRead.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text())).resolves.toBe('hello');

    blockPrimaryRead = false;
    stallAccelerateRead = true;
    fRead.calls.length = 0;
    await expect(fRead.api.withMediaResponse('obj-1', 'bytes=5-9', r => r.text())).resolves.toBe('world');
    expect(fRead.calls.filter(c => c.includes('storage'))).toEqual([
      'GET storage-acc.example.test/obj-1',
      'GET storage.example.test/obj-1',
    ]);

    fRead.calls.length = 0;
    await expect(fRead.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text())).resolves.toBe('hello');
    expect(fRead.calls.filter(c => c.includes('storage'))).toEqual([
      'GET storage.example.test/obj-1',
    ]);
  });

  it('passes standalone ArrayBuffer chunks directly to fetch without copying while slicing subarray views safely', async () => {
    const receivedBodies: Array<{ kind: 'primary' | 'accelerate'; body: unknown }> = [];
    let failPrimary = true;
    const f = createPortableAccelerateFixture({
      onStorage: (kind, _url, init) => {
        receivedBodies.push({ kind, body: init.body });
        if (kind === 'primary' && failPrimary) {
          failPrimary = false;
          return new Response('ServiceUnavailable', { status: 503 });
        }
        return undefined;
      },
    });
    const created = await f.api.createMedia('peer', 9);
    const standalone = new Uint8Array([104, 101, 108, 108, 111]);
    await expect(f.api.putMediaChunk(created.id, 0, standalone)).resolves.toEqual({ received: 5, complete: false });
    expect(receivedBodies).toHaveLength(2);
    expect(receivedBodies[0]!.body).toBe(standalone);
    expect(receivedBodies[1]!.body).toBe(standalone);

    const backing = new Uint8Array([0, 0, 119, 111, 114, 108, 0, 0]);
    const view = backing.subarray(2, 6);
    await expect(f.api.putMediaChunk(created.id, 5, view)).resolves.toEqual({ received: 9, complete: true });
    const thirdBody = receivedBodies[2]!.body as Uint8Array;
    expect(thirdBody).not.toBe(view);
    expect(thirdBody.byteOffset).toBe(0);
    expect(thirdBody.byteLength).toBe(4);
    expect(thirdBody.buffer.byteLength).toBe(4);
    expect(f.stored.get('obj-1')?.toString('utf8')).toBe('helloworl');
  });

  it('uses accelerate on packet 1 for mobile upload and download when server hints preferAccelerate, returns to primary when hint clears, and suppresses broken accelerate', async () => {
    let now = 500_000;
    let preferHint = true;
    let refuseAccelerate = false;
    let slowPrimary = false;
    const f = createPortableAccelerateFixture({
      now: () => now,
      preferAccelerate: () => preferHint,
      onStorage: (kind) => {
        if (kind === 'primary' && slowPrimary) now += 5_000;
        if (kind === 'accelerate' && refuseAccelerate) return new Response('AccessDenied', { status: 403 });
        return undefined;
      },
    });
    const created1 = await f.api.createMedia('peer', 3 * MEDIA_PLAINTEXT_CHUNK_BYTES);
    expect(f.api.directUploadChunkLimit(created1.id, created1.chunkBytes, 3 * MEDIA_PLAINTEXT_CHUNK_BYTES, 0)).toBe(created1.chunkBytes);
    await expect(f.api.putMediaChunk(created1.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: false });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage-acc.example.test/obj-1']);

    f.stored.set('obj-1', Buffer.from('helloworld'));
    f.calls.length = 0;
    await expect(f.api.withMediaResponse('obj-1', 'bytes=0-4', r => r.text())).resolves.toBe('hello');
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['GET storage-acc.example.test/obj-1']);

    preferHint = false;
    f.stored.clear();
    f.calls.length = 0;
    const created2 = await f.api.createMedia('peer', 3 * MEDIA_PLAINTEXT_CHUNK_BYTES);
    expect(f.api.directUploadChunkLimit(created2.id, created2.chunkBytes, 3 * MEDIA_PLAINTEXT_CHUNK_BYTES, 0)).toBe(DIRECT_UPLOAD_PROBE_CHUNK_BYTES);
    await expect(f.api.putMediaChunk(created2.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: false });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage.example.test/obj-1']);

    f.api.resetMediaRoutes();
    preferHint = true;
    refuseAccelerate = true;
    f.stored.clear();
    f.calls.length = 0;
    const created3 = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(created3.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual([
      'POST storage-acc.example.test/obj-1',
      'POST storage.example.test/obj-1',
    ]);

    slowPrimary = true;
    f.stored.clear();
    f.calls.length = 0;
    const created4 = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(created4.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage.example.test/obj-1']);

    f.stored.clear();
    f.calls.length = 0;
    const created4b = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(created4b.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage.example.test/obj-1']);

    slowPrimary = false;
    refuseAccelerate = false;
    now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS + 1;
    f.stored.clear();
    f.calls.length = 0;
    const created5 = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(created5.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(f.calls.filter(c => c.includes('storage'))).toEqual(['POST storage-acc.example.test/obj-1']);
  });

  it('delegates direct uploads to options.directUpload and preserves accelerate fallback on retryable status', async () => {
    const seenUrls: string[] = [];
    const f = createPortableAccelerateFixture({
      directUpload: async (target, body) => {
        seenUrls.push(target.url);
        if (target.url.includes('storage.example.test')) {
          return { status: 503 };
        }
        const id = new URL(target.url).pathname.slice(1);
        const existing = f.stored.get(id) ?? Buffer.alloc(0);
        f.stored.set(id, Buffer.concat([existing, Buffer.from(body)]));
        return { status: 200 };
      },
    });
    const created = await f.api.createMedia('peer', 5);
    await expect(f.api.putMediaChunk(created.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: true });
    expect(seenUrls).toEqual([
      'https://storage.example.test/obj-1?position=0',
      'https://storage-acc.example.test/obj-1?position=0',
    ]);
    expect(f.stored.get('obj-1')?.toString('utf8')).toBe('hello');
  });

  describe('with the React Native Response polyfill', () => {
    const size = 1_318_319;
    const plain = Buffer.alloc(size, 'synthetic-audio');
    const encryptedSize = MEDIA_ENCRYPTED_HEADER_BYTES + size + 2 * 16;
    const object = Buffer.concat([
      Buffer.alloc(MEDIA_ENCRYPTED_HEADER_BYTES, 1),
      plain.subarray(0, MEDIA_PLAINTEXT_CHUNK_BYTES), Buffer.alloc(16, 2),
      plain.subarray(MEDIA_PLAINTEXT_CHUNK_BYTES), Buffer.alloc(16, 2),
    ]);
    const engine: NativeEnginePort = {
      async command<T>(input: Record<string, unknown>): Promise<T> {
        if (input.op === 'mediaOpen') return { id: 1, header: '', size, encryptedSize, headerSha256: 'a'.repeat(64) } as T;
        if (input.op === 'mediaDecrypt') return Buffer.from(String(input.data), 'base64url').subarray(0, -16).toString('base64url') as T;
        return undefined as T;
      },
      async destroy() {},
    };
    function stubReactNativeResponse(): void {
      vi.stubGlobal('Response', ReactNativeResponse);
      vi.stubGlobal('FileReader', ReactNativeFileReader);
    }
    function streamed(init: RequestInit, dropBytes = 0): Response {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec((init.headers as Record<string, string>).range)!.map(Number);
      const bytes = object.subarray(start, end + 1 - dropBytes);
      const middle = Math.floor(bytes.length / 2);
      const response = new StreamingResponse(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes.subarray(0, middle)));
          controller.enqueue(new Uint8Array(bytes.subarray(middle)));
          controller.close();
        },
      }), { status: 206 });
      return Object.defineProperty(response, 'headers', {
        value: new ReactNativeHeaders({ 'content-range': `bytes ${start}-${end}/${object.length}` }),
      });
    }

    it.each([
      { route: 'primary', preferAccelerate: false },
      { route: 'accelerate', preferAccelerate: true },
    ] as const)('reads a two-block file through the $route route', async ({ route, preferAccelerate }) => {
      stubReactNativeResponse();
      const routes: string[] = [];
      const f = createPortableAccelerateFixture({
        preferAccelerate: () => preferAccelerate,
        onStorage: (kind, _url, init) => { routes.push(kind); return streamed(init); },
      });
      f.stored.set('obj-1', object);
      const reader = await openNativeMediaReader(f.api, engine, 'obj-1', 'a'.repeat(64));
      const output = Buffer.alloc(size);
      await reader.read(0, size - 1, async (bytes, offset) => { output.set(bytes, offset); });
      await reader.close();
      expect(output.equals(plain)).toBe(true);
      expect(routes).toEqual([route, route, route]);
    });

    it('still rejects a truncated body on every route', async () => {
      stubReactNativeResponse();
      const routes: string[] = [];
      const f = createPortableAccelerateFixture({
        onStorage: (kind, _url, init) => { routes.push(kind); return streamed(init, 1); },
      });
      f.stored.set('obj-1', object);
      await expect(openNativeMediaReader(f.api, engine, 'obj-1', 'a'.repeat(64))).rejects.toThrow('MEDIA_INCOMPLETE');
      expect(routes).toEqual(['primary', 'accelerate']);
    });

    it('exposes the streamed bytes to whole-body consumers', async () => {
      stubReactNativeResponse();
      const f = createPortableAccelerateFixture({ onStorage: (_kind, _url, init) => streamed(init) });
      f.stored.set('obj-1', object);
      const range = `bytes=${MEDIA_ENCRYPTED_HEADER_BYTES}-${MEDIA_ENCRYPTED_HEADER_BYTES + 14}`;
      await expect(f.api.withMediaResponse('obj-1', range, r => r.text())).resolves.toBe('synthetic-audio');
      await expect(f.api.withMediaResponse('obj-1', range, async r => Buffer.from(await r.arrayBuffer()).toString())).resolves.toBe('synthetic-audio');
    });
  });

  describe.each([
    { platform: 'native', polyfilled: false },
    { platform: 'React Native', polyfilled: true },
  ] as const)('response contract with the $platform Response', ({ polyfilled }) => {
    const payload = '{"kind":"synthetic"}';
    function readPayload<T>(consume: (response: Response) => Promise<T>): Promise<T> {
      if (polyfilled) {
        vi.stubGlobal('Response', ReactNativeResponse);
        vi.stubGlobal('FileReader', ReactNativeFileReader);
      }
      const f = createPortableAccelerateFixture({
        onStorage: () => {
          const response = new StreamingResponse(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(payload.slice(0, 7)));
              controller.enqueue(new TextEncoder().encode(payload.slice(7)));
              controller.close();
            },
          }), { status: 206, headers: { 'content-type': 'application/json' } });
          return polyfilled
            ? Object.defineProperty(response, 'headers', { value: new ReactNativeHeaders({ 'content-type': 'application/json' }) })
            : response;
        },
      });
      return f.api.withMediaResponse('obj-1', `bytes=0-${payload.length - 1}`, consume);
    }

    it.each([
      ['arrayBuffer', async (r: Response) => Buffer.from(await r.arrayBuffer()).toString()],
      ['text', (r: Response) => r.text()],
      ['json', async (r: Response) => JSON.stringify(await r.json())],
      ['blob', async (r: Response) => (await r.blob()).text()],
    ] as const)('reads the whole body once with %s', async (_method, read) => {
      await readPayload(async response => {
        expect(response.status).toBe(206);
        expect(response.bodyUsed).toBe(false);
        const pending = read(response);
        expect(response.bodyUsed).toBe(true);
        await expect(pending).resolves.toBe(payload);
        await expect(read(response)).rejects.toBeInstanceOf(TypeError);
        expect(() => response.clone()).toThrow(TypeError);
      });
    });

    it('marks the body used after a partial stream read', async () => {
      await readPayload(async response => {
        const reader = response.body!.getReader();
        await expect(response.text()).rejects.toBeInstanceOf(TypeError);
        expect(response.bodyUsed).toBe(false);
        await reader.read();
        reader.releaseLock();
        expect(response.bodyUsed).toBe(true);
        await expect(response.text()).rejects.toBeInstanceOf(TypeError);
      });
    });

    it('marks the body used after cancellation', async () => {
      await readPayload(async response => {
        await response.body!.cancel();
        expect(response.bodyUsed).toBe(true);
        await expect(response.arrayBuffer()).rejects.toBeInstanceOf(TypeError);
      });
    });

    it('clones independently readable responses', async () => {
      await readPayload(async response => {
        const copy = response.clone();
        expect([copy.status, copy.headers.get('content-type')]).toEqual([206, 'application/json']);
        await expect(copy.text()).resolves.toBe(payload);
        expect([copy.bodyUsed, response.bodyUsed]).toEqual([true, false]);
        await expect(response.clone().json()).resolves.toEqual({ kind: 'synthetic' });
        await expect(response.text()).resolves.toBe(payload);
      });
    });

    if (!polyfilled) {
      it('keeps the platform methods untouched', async () => {
        await readPayload(async response => {
          expect(response).toBeInstanceOf(StreamingResponse);
          expect(Object.getOwnPropertyNames(response)).toEqual([]);
        });
      });
    }
  });
});
