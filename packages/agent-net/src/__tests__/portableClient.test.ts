import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, signature, verifyCertificate } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { MEDIA_ENCRYPTED_HEADER_BYTES as HEADER, type DelegationRequest } from '@cindy/agent-net-protocol';
import { PortableAgentNetClient, type BinarySocket } from '../portableClient.js';
import { readNativeMedia } from '../nativeMedia.js';
import type { NativeEnginePort } from '../nativeTransport.js';

afterEach(() => vi.useRealTimers());

it('sends the App label in portable presence and accepts additive directory metadata', async () => {
  const identity = generateIdentity('app-controller'), { bootstrap } = createPrivateNetwork('App metadata', identity);
  let receive: BinarySocket['onmessage'] = null, ready!: () => void;
  const listening = new Promise<void>(resolve => { ready = resolve; });
  const send = vi.fn();
  const ws: BinarySocket = { readyState: 1, bufferedAmount: 0, binaryType: '', onerror: null, onclose: null,
    get onmessage() { return receive; }, set onmessage(callback) { receive = callback; ready(); }, send, close() {} };
  const api = new PortableAgentNetClient('https://relay.example.test', { identity,
    sign: async text => signature(identity.signingPrivateKey, text), random: async () => Buffer.alloc(32, 17).toString('base64url') },
    bootstrap.ownerCertificate, bootstrap.rootPublicKey, { verifyCertificate, assertCurrent() {},
      sha256: value => createHash('sha256').update(value).digest('base64url'), createWebSocket: () => ws });
  const connected = api.connect();
  await listening;
  ws.onmessage!({ data: JSON.stringify({ type: 'hello', deviceId: identity.deviceId, protocolVersion: 2,
    devices: [{ certificate: bootstrap.ownerCertificate, name: 'Phone', app: 'cindy', online: true, remoteControlEnabled: false, capabilities: [] }], delegations: [] }) });
  const uplink = await connected;
  try {
    uplink.presence(false, [], { platform: 'ios', app: 'cindy' });
    expect(JSON.parse(send.mock.calls.at(-1)![0] as string)).toMatchObject({ type: 'presence', app: 'cindy', platform: 'ios' });
    expect(uplink.devices[0].app).toBe('cindy');
  } finally { uplink.close(); }
});

it('accepts >128 up to 512 delegationRequests in both node and portable clients and rejects >512', async () => {
  const identity = generateIdentity('host-owner'), { bootstrap } = createPrivateNetwork('Delegation batch', identity);
  const now = Date.now();
  const makeRequest = (i: number): DelegationRequest => {
    const key = (tag: number) => {
      const buf = Buffer.alloc(32, tag);
      buf.writeUInt32BE(i + 1, 0);
      return buf.toString('base64url');
    };
    return {
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      kind: 'provider-share',
      resourceId: 'share-1',
      networkId: bootstrap.ownerCertificate.networkId,
      hostDeviceId: identity.deviceId,
      guestDeviceId: 'guest-' + i,
      guestSigningKey: key(11),
      guestTransportKey: key(22),
      scope: { memberId: 'member-' + i, guestSubject: 'guest-account', memberVersion: 1 },
      requestedAt: now,
      expiresAt: now + 60_000,
    };
  };
  const batch200 = Array.from({ length: 200 }, (_, i) => makeRequest(i));
  const batch513 = Array.from({ length: 513 }, (_, i) => makeRequest(i));
  const devices = [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: false, capabilities: [] }];

  const portable = new PortableAgentNetClient('https://relay.example.test', { identity,
    sign: async text => signature(identity.signingPrivateKey, text), random: async () => Buffer.alloc(32, 19).toString('base64url') },
    bootstrap.ownerCertificate, bootstrap.rootPublicKey, { verifyCertificate, assertCurrent() {},
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket() { throw new Error('unused'); } });
  expect(portable.trustedDirectory(devices, [], batch200)).toBe(true);
  expect(portable.trustedDirectory(devices, [], batch513)).toBe(false);

  const openWith = (delegationRequests: DelegationRequest[]) => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, bufferedAmount: 0,
      send() {}, close() {}, terminate() {},
    });
    const client = new AgentNetClient('https://relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, {
      createWebSocket: () => ws as never,
    });
    const pending = client.connect();
    queueMicrotask(() => {
      ws.emit('message', Buffer.from(JSON.stringify({
        type: 'hello', deviceId: identity.deviceId, protocolVersion: 2, devices, delegations: [], delegationRequests,
      })), false);
    });
    return pending;
  };
  const uplink = await openWith(batch200);
  try {
    expect(uplink.delegationRequests).toHaveLength(200);
  } finally { uplink.close(); }
  await expect(openWith(batch513)).rejects.toThrow('UNTRUSTED_DELEGATION_REQUEST');
});
function fixture(complete = false, kind: 'portable' | 'node' = 'portable', requestFetch?: typeof fetch, assertCurrent = () => {}, direct = false) {
  const identity = generateIdentity('media-controller'), { bootstrap } = createPrivateNetwork('Media cancellation', identity);
  let upstream!: AbortSignal, source!: ReadableStreamDefaultController<Uint8Array>;
  let noteRead!: () => void;
  const reading = new Promise<void>(resolve => { noteRead = resolve; });
  const fetchResponse: typeof fetch = async (_url, init) => {
      if (direct && String(_url).startsWith('https://relay.example.test')) return Response.json({ request: {
        method: 'GET', url: 'https://storage.example.test/object', headers: {}, expiresAt: Date.now() + 600_000,
      } }, { headers: { 'x-agent-net-media-transfer': 'direct-v1' } });
      upstream = init!.signal as AbortSignal;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        source = controller;
        upstream.addEventListener('abort', () => { try { controller.error(upstream.reason); } catch {} }, { once: true });
        if (complete) { controller.enqueue(new Uint8Array(HEADER)); controller.close(); }
      }, pull() { noteRead(); } }, { highWaterMark: 0 }),
      { status: 206, headers: { 'content-range': `bytes 0-${HEADER - 1}/${HEADER}` } });
    };
  const api = kind === 'node' ? new AgentNetClient('https://relay.example.test', identity,
    bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: requestFetch ?? fetchResponse })
    : new PortableAgentNetClient('https://relay.example.test', { identity,
      sign: async text => signature(identity.signingPrivateKey, text), random: async () => Buffer.alloc(32, 17).toString('base64url') },
    bootstrap.ownerCertificate, bootstrap.rootPublicKey, { verifyCertificate, assertCurrent, fetch: requestFetch ?? fetchResponse,
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket() { throw new Error('No WebSocket in this fixture'); } });
  const command = vi.fn(async <T = unknown>(value: unknown): Promise<T> => ((value as { op: string }).op === 'mediaOpen'
    ? { id: 1, size: 0, encryptedSize: HEADER, header: '', headerSha256: '0'.repeat(64) } : true) as T);
  const engine = { command: command as NativeEnginePort['command'], destroy: async () => undefined };
  return { api, engine, reading, signal: () => upstream, push(bytes: Uint8Array) { source.enqueue(bytes); }, finish() { source.close(); }, stop() { try { source.error(new Error('fixture cleanup')); } catch {} } };
}

it.each(['portable', 'node'] as const)('cancels a %s native range read after Fetch has already returned its headers', async kind => {
  const value = fixture(false, kind), caller = new AbortController();
  const outcome = readNativeMedia(value.api, value.engine, 'unit-object', '0'.repeat(64), async () => undefined,
    { signal: caller.signal }).catch(error => error);
  try {
    await value.reading; expect(value.signal().aborted).toBe(false);
    caller.abort();
    expect(value.signal().aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
    expect(value.engine.command).not.toHaveBeenCalled();
  } finally { value.stop(); await outcome; }
});

it.each(['portable', 'node'] as const)('keeps the %s media deadline armed while the response stream is stalled', async kind => {
  vi.useFakeTimers();
  const value = fixture(false, kind);
  const outcome = readNativeMedia(value.api, value.engine, 'unit-object', '0'.repeat(64), async () => undefined).catch(error => error);
  try {
    await value.reading;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(value.signal().aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
    expect(vi.getTimerCount()).toBe(0);
  } finally { value.stop(); await outcome; }
});

const mediaRoutes = (['portable', 'node'] as const).flatMap(kind => [false, true].map(direct => ({ kind, direct })));
it.each(mediaRoutes)('keeps $kind media alive on slow bytes (direct=$direct)', async ({ kind, direct }) => {
  vi.useFakeTimers();
  const value = fixture(false, kind, undefined, undefined, direct);
  const outcome = readNativeMedia(value.api, value.engine, 'unit-object', '0'.repeat(64), async () => undefined).catch(error => error);
  try {
    await value.reading;
    value.push(new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(40_000);
    value.push(new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(value.signal().aborted).toBe(false);
    value.push(new Uint8Array(HEADER - 2)); value.finish();
    expect(await outcome).toMatchObject({ size: 0 });
    expect(vi.getTimerCount()).toBe(0);
  } finally { value.stop(); await outcome; }
});

it.each(mediaRoutes)('expires $kind media after no new bytes (direct=$direct)', async ({ kind, direct }) => {
  vi.useFakeTimers();
  const value = fixture(false, kind, undefined, undefined, direct);
  const outcome = readNativeMedia(value.api, value.engine, 'unit-object', '0'.repeat(64), async () => undefined).catch(error => error);
  try {
    await value.reading;
    await vi.advanceTimersByTimeAsync(40_000); value.push(new Uint8Array(1));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(value.signal().aborted).toBe(false);
    value.push(new Uint8Array(0));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(value.signal().aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
    expect(value.engine.command).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { value.stop(); await outcome; }
});

it('removes the caller listener and deadline after the complete body has been consumed', async () => {
  vi.useFakeTimers();
  const value = fixture(true), caller = new AbortController();
  const remove = vi.spyOn(caller.signal, 'removeEventListener');
  expect(await readNativeMedia(value.api, value.engine, 'unit-object', '0'.repeat(64), async () => undefined,
    { signal: caller.signal })).toMatchObject({ size: 0 });
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
  expect(value.engine.command).toHaveBeenCalledWith({ op: 'mediaClose', id: 1 });
});

it('also cancels an upload acknowledgement whose JSON body stalls after headers', async () => {
  const value = fixture(), caller = new AbortController();
  const outcome = value.api.putMediaChunk('unit-object', 0, new Uint8Array([1]), caller.signal).catch(error => error);
  try {
    await value.reading; caller.abort();
    expect(value.signal().aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(Error);
  } finally { value.stop(); await outcome; }
});

it.each(['headers', 'body', 'deadline', 'denied', 'cancel', 'malformed', 'stale'] as const)(
  'classifies only transport failures of a media PUT without replaying it (%s)', async mode => {
    vi.useFakeTimers();
    const caller = new AbortController();
    let current = true;
    const requestFetch = vi.fn<typeof fetch>(async (_url, init) => {
      if (mode === 'stale') current = false;
      if (mode === 'cancel') caller.abort();
      if (mode === 'denied') return Response.json({ error: { code: 'CERTIFICATE_INVALID' } }, { status: 403 });
      if (mode === 'malformed') return new Response('incomplete');
      if (mode === 'deadline') return new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
      });
      if (mode === 'body') return new Response(new ReadableStream({ start(c) { c.error(new TypeError('lost')); } }));
      throw new TypeError('lost');
    });
    const { api } = fixture(false, 'portable', requestFetch);
    const outcome = api.putMediaChunk('unit-object', 0, Uint8Array.of(1), caller.signal, () => {
      if (!current) throw new Error('OWNER_CHANGED');
    }).catch(error => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await outcome;
    if (mode === 'denied') expect(error).toMatchObject({ status: 403, code: 'CERTIFICATE_INVALID' });
    else if (mode === 'malformed') expect(error).toBeInstanceOf(SyntaxError);
    else if (mode === 'cancel') expect(error).toMatchObject({ message: 'MEDIA_CANCELLED' });
    else if (mode === 'stale') expect(error).toMatchObject({ message: 'OWNER_CHANGED' });
    else expect(error).toMatchObject({ status: 0, code: mode === 'deadline' ? 'AGENT_NET_REQUEST_TIMEOUT' : 'AGENT_NET_NETWORK_ERROR' });
    expect(requestFetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

const requestCases = (['portable', 'node'] as const).flatMap(kind => (['headers', 'body'] as const).map(stage => ({ kind, stage })));
it.each(requestCases)('classifies a $kind network failure during $stage as an unavailable request', async ({ kind, stage }) => {
  const requestFetch = vi.fn<typeof fetch>(async () => {
    if (stage === 'headers') throw new TypeError('Network request failed');
    return new Response(new ReadableStream({ start(controller) { controller.error(new TypeError('Network request failed')); } }));
  });
  const value = fixture(false, kind, requestFetch);
  await expect(value.api.request('GET', '/directory')).rejects.toMatchObject({ status: 0, code: 'AGENT_NET_NETWORK_ERROR' });
  expect(requestFetch).toHaveBeenCalledTimes(1);
});

it.each(requestCases)('classifies the $kind request deadline during $stage without waiting in real time', async ({ kind, stage }) => {
  vi.useFakeTimers();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const requestFetch: typeof fetch = async (_url, init) => {
    const signal = init!.signal!;
    started();
    if (stage === 'headers') return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return new Response(new ReadableStream({ start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    } }));
  };
  const value = fixture(false, kind, requestFetch);
  const outcome = value.api.request('GET', '/directory').catch(error => error);
  await ready;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await outcome).toMatchObject({ status: 0, code: 'AGENT_NET_REQUEST_TIMEOUT' });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['portable', 'node'] as const)('preserves %s certificate denial and malformed JSON as terminal failures', async kind => {
  const denied = fixture(false, kind, async () => Response.json({ error: { code: 'CERTIFICATE_INVALID' } }, { status: 403 }));
  await expect(denied.api.request('GET', '/directory')).rejects.toMatchObject({ status: 403, code: 'CERTIFICATE_INVALID' });
  const malformed = fixture(false, kind, async () => new Response('not JSON'));
  await expect(malformed.api.request('GET', '/directory')).rejects.toBeInstanceOf(SyntaxError);
  const unreadableDenial = fixture(false, kind, async () => new Response(new ReadableStream({ start(controller) {
    controller.error(new TypeError('Network request failed'));
  } }), { status: 403 }));
  await expect(unreadableDenial.api.request('GET', '/directory')).rejects.toMatchObject({ status: 403 });
});

it.each(['portable', 'node'] as const)('does not reclassify %s caller cancellation as a transient outage', async kind => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const value = fixture(false, kind, async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }); started();
  }));
  const caller = new AbortController(), outcome = value.api.request('GET', '/directory', undefined, { signal: caller.signal }).catch(error => error);
  await ready; caller.abort();
  const error = await outcome;
  expect(error.name).toBe('AbortError');
  expect(error.status).toBeUndefined();
});

it.each(['portable', 'node'] as const)('preserves a %s service outage status when a proxy returns non-JSON', async kind => {
  const value = fixture(false, kind, async () => new Response('Service unavailable', { status: 503 }));
  await expect(value.api.request('GET', '/directory')).rejects.toMatchObject({ status: 503 });
});

it('keeps an owner change terminal when Fetch fails at the same time', async () => {
  let changed = false;
  const value = fixture(false, 'portable', async () => { changed = true; throw new TypeError('Network request failed'); },
    () => { if (changed) throw new Error('AGENT_NET_OWNER_CHANGED'); });
  await expect(value.api.request('GET', '/directory')).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
});

it.each([
  [429, 'MEDIA_UPLOAD_BUSY', '1', 1000],
  [503, 'SERVER_CLOSING', 'Wed, 07 Oct 2026 06:00:10 GMT', 1500],
] as const)('retries one rejected chunk at its original offset after %i %s', async (status, code, retryAfter, delay) => {
  vi.useFakeTimers();
  const writes: { url: string; bytes: Uint8Array }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    writes.push({ url: String(url), bytes: new Uint8Array(init?.body as Uint8Array) });
    if (writes.length === 1) return Response.json({ error: { code } }, {
      status, headers: { 'retry-after': retryAfter, date: 'Wed, 07 Oct 2026 06:00:00 GMT' },
    });
    return Response.json({ received: 6, complete: true });
  });
  const { api } = fixture(false, 'portable', fetch);
  const work = api.putMediaChunk('busy-peer-object', 4, Uint8Array.of(5, 6)).catch(error => error);
  await vi.advanceTimersByTimeAsync(delay - 1);
  expect(writes).toHaveLength(1);
  await api.putMediaChunk('other-peer-object', 4, Uint8Array.of(1, 2));
  await vi.advanceTimersByTimeAsync(1);
  expect(await work).toEqual({ received: 6, complete: true });
  expect(writes).toHaveLength(3);
  expect(writes[2]).toEqual(writes[0]);
});

it.each([
  ['PUT', 503, 'MEDIA_STORAGE_UNAVAILABLE', 'MEDIA_STORAGE_UNAVAILABLE'],
  ['PUT', 503, 'CLUSTER_STATE_UNAVAILABLE', 'CLUSTER_STATE_UNAVAILABLE'],
  ['PUT', 503, 'REPLICA_UNAVAILABLE', 'REPLICA_UNAVAILABLE'],
  ['PUT', 429, 'MEDIA_QUOTA', 'MEDIA_QUOTA'],
  ['PUT', 503, 'unsafe/body', 'AGENT_NET_MEDIA_REQUEST_FAILED'],
  ['POST', 503, 'SERVER_CLOSING', 'SERVER_CLOSING'],
] as const)('keeps the safe error and sends %s once for %i %s', async (method, status, code, expected) => {
  const fetch = vi.fn(async () => Response.json({ error: { code } }, { status }));
  const { api } = fixture(false, 'portable', fetch);
  const result = method === 'PUT' ? api.putMediaChunk('object', 0, Uint8Array.of(1)) : api.createMedia('peer', 1);
  await expect(result).rejects.toMatchObject({ code: expected, status });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['again', 'MEDIA_UPLOAD_BUSY'], ['cancel', 'MEDIA_CANCELLED'], ['owner', 'OWNER_CHANGED'], ['lost', 'AGENT_NET_NETWORK_ERROR'],
] as const)('stops a chunk retry on %s', async (mode, reason) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let current = true;
  const fetch = vi.fn(async () => {
    if (mode === 'lost') throw new TypeError('Network request failed');
    return Response.json({ error: { code: 'MEDIA_UPLOAD_BUSY' } }, { status: 429 });
  });
  const { api } = fixture(false, 'portable', fetch);
  const result = api.putMediaChunk('object', 0, Uint8Array.of(1), controller.signal, () => {
    if (!current) throw new Error('OWNER_CHANGED');
  }).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  if (mode === 'cancel') controller.abort();
  if (mode === 'owner') current = false;
  await vi.advanceTimersByTimeAsync(2000);
  expect(await result).toMatchObject({ message: reason });
  expect(fetch).toHaveBeenCalledTimes(mode === 'again' ? 2 : 1);
  expect(vi.getTimerCount()).toBe(0);
});

function directFixture(withMd5 = true,
  intercept?: (url: URL, init: RequestInit, stored: Map<string, Buffer>) => Response | void | Promise<Response | void>) {
  const identity = generateIdentity('direct-owner'), { bootstrap } = createPrivateNetwork('Direct media', identity);
  const stored = new Map<string, Buffer>(), calls: string[] = [];
  let grants = 0, dropNextStorageReply = false, revokedGrants = 0, blocked = false, blockedCalls = 0, relayedReads = 0;
  const offers: boolean[] = [];
  const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    calls.push(method + ' ' + url.host + url.pathname);
    const injected = await intercept?.(url, init ?? {}, stored);
    if (injected) return injected;
    if (url.host === 'storage.example.test') {
      if (blocked) { blockedCalls++; throw new TypeError('fetch failed'); }
      const id = url.pathname.slice(1);
      if (method === 'POST') {
        const body = Buffer.from(init!.body as Uint8Array);
        if (Number(url.searchParams.get('position')) !== (stored.get(id)?.length ?? 0)) return new Response(null, { status: 409 });
        if ((init!.headers as Record<string, string>)['content-md5'] !== createHash('md5').update(body).digest('base64')) return new Response(null, { status: 400 });
        stored.set(id, Buffer.concat([stored.get(id) ?? Buffer.alloc(0), body]));
        if (dropNextStorageReply) { dropNextStorageReply = false; throw new TypeError('fetch failed'); }
        return new Response(null, { status: 200 });
      }
      if (Number(url.searchParams.get('grant')) <= revokedGrants) return new Response(null, { status: 403 });
      const object = stored.get(id)!, [, start, end] = /^bytes=(\d+)-(\d+)$/.exec((init!.headers as Record<string, string>).range)!.map(Number);
      return new Response(new Uint8Array(object.subarray(start, end + 1)), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${object.length}` } });
    }
    const id = url.pathname.split('/')[4];
    if (method === 'POST' && url.pathname.endsWith('/media')) {
      const body = JSON.parse(String(init!.body));
      offers.push(body.transfer === 'direct-v1');
      return json({ id: 'object-1', chunkBytes: 8 * 1024 * 1024, ...(body.transfer === 'direct-v1' ? { transfer: 'direct-v1' } : {}) });
    }
    if (url.pathname.endsWith('/upload')) {
      const body = JSON.parse(String(init!.body));
      return json({ request: { method: 'POST', url: `https://storage.example.test/${id}?position=${body.offset}`, headers: { 'content-md5': body.md5 }, expiresAt: Date.now() + 60_000 } });
    }
    if (url.pathname.endsWith('/commit')) return json({ received: stored.get(id)?.length ?? 0, complete: (stored.get(id)?.length ?? 0) === 10 });
    if (method === 'PUT') {
      stored.set(id, Buffer.concat([stored.get(id) ?? Buffer.alloc(0), Buffer.from(init!.body as Uint8Array)]));
      return json({ received: stored.get(id)!.length, complete: stored.get(id)!.length === 10 });
    }
    const headers = init!.headers as Record<string, string>;
    if (headers['x-agent-net-media-transfer'] !== 'direct-v1') {
      relayedReads++;
      const object = stored.get(id)!, [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!.map(Number);
      return new Response(new Uint8Array(object.subarray(start, end + 1)), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${object.length}` } });
    }
    grants++;
    return json({ transfer: 'direct-v1', size: 10, request: { method: 'GET', url: `https://storage.example.test/${id}?grant=${grants}`, headers: {}, expiresAt: Date.now() + 60_000 } },
      { 'x-agent-net-media-transfer': 'direct-v1' });
  };
  const api = new PortableAgentNetClient('https://relay.example.test', { identity,
    sign: async text => signature(identity.signingPrivateKey, text), random: async () => Buffer.alloc(32, 17).toString('base64url') },
  bootstrap.ownerCertificate, bootstrap.rootPublicKey, { verifyCertificate, assertCurrent() {}, fetch: fetchStub,
    sha256: value => createHash('sha256').update(value).digest('base64url'),
    ...(withMd5 ? { md5: (value: Uint8Array) => new Uint8Array(createHash('md5').update(value).digest()) } : {}),
    createWebSocket() { throw new Error('No WebSocket in this fixture'); } });
  return { api, stored, calls, offers, dropReply() { dropNextStorageReply = true; }, refuse() { revokedGrants = grants; },
    block() { blocked = true; }, blockedCalls: () => blockedCalls, relayedReads: () => relayedReads };
}

it.each([
  ['upload', 429, 0, 'upload upload storage commit', 'helloworld', undefined],
  ['storage', 503, 0, 'upload storage commit upload storage commit', 'helloworld', undefined],
  ['storage', 503, 5, 'upload storage commit', 'helloworld', undefined],
  ['storage', 429, 2, 'upload storage commit', 'hellowo', 'MEDIA_STORAGE_REJECTED'],
  ['commit', 503, 0, 'upload storage commit', 'helloworld', 'AGENT_NET_REQUEST_FAILED'],
] as const)('reconciles direct %s returning %i with %i bytes appended in the rejected write', async (rejection, status, appended, sequence, bytes, error) => {
  vi.useFakeTimers();
  const operations: string[] = [];
  const value = directFixture(true, (url, init, stored) => {
    if (url.pathname.endsWith('/media')) return;
    const phase = url.host === 'storage.example.test' ? 'storage' : url.pathname.endsWith('/upload') ? 'upload' : 'commit';
    operations.push(phase);
    if (phase === 'upload') expect(JSON.parse(String(init.body))).toMatchObject({ offset: 5, size: 5 });
    if (phase !== rejection || operations.indexOf(phase) !== operations.length - 1) return;
    if (appended) stored.set('object-1', Buffer.concat([stored.get('object-1')!, Buffer.from(init.body as Uint8Array).subarray(0, appended)]));
    return new Response(null, { status, headers: { 'retry-after': '0' } });
  });
  const { id } = await value.api.createMedia('recipient', 10);
  value.stored.set(id, Buffer.from('hello'));
  const result = value.api.putMediaChunk(id, 5, Buffer.from('world')).catch(e => e);
  await vi.advanceTimersByTimeAsync(200);
  if (error) expect(await result).toMatchObject({ status, code: error });
  else expect(await result).toEqual({ received: 10, complete: true });
  expect(operations.join(' ')).toBe(sequence);
  expect(value.stored.get(id)?.toString()).toBe(bytes);
});

it.each(['read', 'write'] as const)('bounds the direct %s header wait independently of body progress', async operation => {
  vi.useFakeTimers();
  let storageSignal: AbortSignal | undefined, release!: () => void;
  const value = directFixture(true, async (url, init) => {
    if (url.host !== 'storage.example.test') return;
    storageSignal = init.signal!;
    await new Promise<void>((resolve, reject) => {
      release = resolve;
      storageSignal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  const { id } = await value.api.createMedia('recipient', 10);
  value.stored.set(id, Buffer.from(operation === 'read' ? 'helloworld' : 'hello'));
  const result = operation === 'read' ? value.api.withMediaResponse(id, 'bytes=3-6', response => response.text())
    : value.api.putMediaChunk(id, 5, Buffer.from('world'));
  await vi.advanceTimersByTimeAsync(5999);
  expect(storageSignal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  if (operation === 'read') {
    expect(await result).toBe('lowo');
    expect(value.relayedReads()).toBe(1);
  } else {
    expect(storageSignal?.aborted).toBe(false);
    release();
    expect(await result).toEqual({ received: 10, complete: true });
    expect(value.stored.get(id)?.toString()).toBe('helloworld');
  }
});

it('sends media chunks and range reads straight to the granted storage, confirming each write through the relay', async () => {
  const value = directFixture();
  const created = await value.api.createMedia('recipient', 10);
  value.dropReply();
  await expect(value.api.putMediaChunk(created.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: false });
  await expect(value.api.putMediaChunk(created.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
  expect(value.stored.get('object-1')!.toString()).toBe('helloworld');
  expect(value.calls.filter(call => call.startsWith('PUT'))).toEqual([]);
  const read = () => value.api.withMediaResponse('object-1', 'bytes=3-6', async response => Buffer.from(await response.arrayBuffer()).toString());
  await expect(read()).resolves.toBe('lowo');
  const relayReads = () => value.calls.filter(call => call === 'GET relay.example.test/api/agent-net/media/object-1').length;
  await expect(read()).resolves.toBe('lowo');
  expect(relayReads()).toBe(1);
  value.refuse();
  await expect(read()).resolves.toBe('lowo');
  expect(relayReads()).toBe(2);
  expect(value.relayedReads()).toBe(0);
});

it('keeps media working through the relay when this network cannot reach the storage', async () => {
  const upload = directFixture();
  upload.block();
  const created = await upload.api.createMedia('recipient', 10);
  await expect(upload.api.putMediaChunk(created.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: false });
  await expect(upload.api.putMediaChunk(created.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
  expect(upload.stored.get('object-1')!.toString()).toBe('helloworld');
  expect(upload.blockedCalls()).toBe(1);
  await upload.api.createMedia('recipient', 10);
  expect(upload.offers).toEqual([true, false]);
  const download = directFixture();
  download.stored.set('object-1', Buffer.from('helloworld'));
  download.block();
  const read = () => download.api.withMediaResponse('object-1', 'bytes=3-6', async response => Buffer.from(await response.arrayBuffer()).toString());
  await expect(read()).resolves.toBe('lowo');
  await expect(read()).resolves.toBe('lowo');
  expect(download.blockedCalls()).toBe(1);
  expect(download.relayedReads()).toBe(2);
});

it('keeps media on the relay when the client cannot bind chunks with MD5', async () => {
  const value = directFixture(false);
  const created = await value.api.createMedia('recipient', 1);
  await value.api.putMediaChunk(created.id, 0, Buffer.from('x'));
  expect(value.calls).toEqual(['POST relay.example.test/api/agent-net/media', 'PUT relay.example.test/api/agent-net/media/object-1']);
});

it.each([
  ['verifies a stalled request against a silent relay', 'probe-silent'],
  ['keeps the relay after a probe reply', 'probe-answered'],
  ['closes the half-open socket after 45 s', 'dead'],
  ['recovers once bufferedAmount drains', 'drains'],
  ['keeps sending when bufferedAmount is undefined (React Native)', 'undefined'],
  ['still emits close once when ws.onerror fires after handshake', 'onerror'],
] as const)(
  'handles WebSocket send-buffer tracking: %s', async (_label, mode) => {
    vi.useFakeTimers();
    const identity = generateIdentity('uplink-stall'), { bootstrap } = createPrivateNetwork('Uplink stall', identity);
    let receive: BinarySocket['onmessage'] = null, ready!: () => void;
    const listening = new Promise<void>(resolve => { ready = resolve; });
    let stalled = mode !== 'undefined' && mode !== 'onerror';
    const send = vi.fn((payload: string | Uint8Array) => {
      if (stalled && payload instanceof Uint8Array) ws.bufferedAmount += payload.byteLength;
    });
    const close = vi.fn(() => {
      if (mode === 'onerror') {
        ws.readyState = 3;
        ws.onclose?.({ code: 1006 });
      }
    });
    const ws: BinarySocket = { readyState: 1, bufferedAmount: (mode === 'undefined' ? undefined : 0) as unknown as number,
      binaryType: '', onerror: null, onclose: null,
      get onmessage() { return receive; }, set onmessage(callback) { receive = callback; ready(); }, send, close };
    const api = new PortableAgentNetClient('https://relay.example.test', { identity,
      sign: async text => signature(identity.signingPrivateKey, text), random: async () => Buffer.alloc(32, 19).toString('base64url') },
      bootstrap.ownerCertificate, bootstrap.rootPublicKey, { verifyCertificate, assertCurrent() {},
        sha256: value => createHash('sha256').update(value).digest('base64url'), createWebSocket: () => ws });
    const connected = api.connect();
    await listening;
    ws.onmessage!({ data: JSON.stringify({ type: 'hello', deviceId: identity.deviceId, protocolVersion: 2,
      relayProbe: mode.startsWith('probe-'),
      devices: [{ certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] }], delegations: [] }) });
    const uplink = await connected;
    const closed = vi.fn(() => uplink.once('close', closed));
    uplink.once('close', closed);
    try {
      uplink.probeRelay?.();
      uplink.probeRelay?.();
      if (mode === 'probe-silent' || mode === 'probe-answered') {
        expect(send).toHaveBeenCalledExactlyOnceWith('{"type":"relay-probe"}');
        if (mode === 'probe-answered') ws.onmessage!({ data: '{"type":"relay-pong"}' });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(closed).toHaveBeenCalledTimes(mode === 'probe-silent' ? 1 : 0);
        return;
      }
      expect(send).not.toHaveBeenCalled();
      uplink.send('peer-a', Uint8Array.of(1, 2, 3));
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(1);

      if (mode === 'onerror') {
        ws.onerror!({ message: 'socket reset' });
        await Promise.resolve();
        expect(close).toHaveBeenCalledOnce();
        expect(closed).toHaveBeenCalledExactlyOnceWith(1006);
        return;
      }

      if (mode === 'undefined') {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(close).not.toHaveBeenCalled();
        expect(closed).not.toHaveBeenCalled();
        uplink.send('peer-a', Uint8Array.of(4, 5, 6));
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledTimes(2);
        return;
      }

      expect(ws.bufferedAmount).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(1_100);
      uplink.send('peer-a', Uint8Array.of(4, 5, 6));
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();

      if (mode === 'drains') {
        await vi.advanceTimersByTimeAsync(20_000);
        stalled = false;
        ws.bufferedAmount = 0;
        ws.onmessage!({ data: JSON.stringify({ type: 'directory', deviceId: identity.deviceId,
          devices: [{ certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] }], delegations: [] }) });
        await vi.advanceTimersByTimeAsync(40_000);
        expect(close).not.toHaveBeenCalled();
        expect(closed).not.toHaveBeenCalled();
        uplink.send('peer-a', Uint8Array.of(7, 8));
        await vi.advanceTimersByTimeAsync(0);
        expect(send).toHaveBeenCalledTimes(2);
      } else {
        await vi.advanceTimersByTimeAsync(44_000);
        expect(close).toHaveBeenCalledOnce();
        expect(closed).toHaveBeenCalledExactlyOnceWith(1006);
      }
    } finally {
      uplink.close();
      expect(vi.getTimerCount()).toBe(0);
    }
  });

it('widens handshake timeout after consecutive timeouts, probes idle sockets periodically, and closes CLOSING zombies on error', async () => {
  vi.useFakeTimers();
  try {
    const identity = generateIdentity('portable-weak-net');
    const { bootstrap } = createPrivateNetwork('Weak net client', identity);
    const sockets: Array<{ ws: BinarySocket; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const makeSocket = () => {
      let receive: BinarySocket['onmessage'] = null;
      const send = vi.fn();
      const close = vi.fn(() => { ws.readyState = 2; });
      const ws: BinarySocket = {
        readyState: 1,
        bufferedAmount: 0,
        binaryType: '',
        onerror: null,
        onclose: null,
        get onmessage() { return receive; },
        set onmessage(cb) { receive = cb; },
        send,
        close,
      };
      const entry = { ws, send, close };
      sockets.push(entry);
      return entry;
    };
    const api = new PortableAgentNetClient('https://relay.example.test', {
      identity,
      sign: async (text) => signature(identity.signingPrivateKey, text),
      random: async () => Buffer.alloc(32, 23).toString('base64url'),
    }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
      verifyCertificate,
      assertCurrent() {},
      sha256: (value) => createHash('sha256').update(value).digest('base64url'),
      createWebSocket: () => makeSocket().ws,
    });
    const helloPayload = JSON.stringify({
      type: 'hello',
      deviceId: identity.deviceId,
      protocolVersion: 2,
      relayProbe: true,
      devices: [{ certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] }],
      delegations: [],
    });

    const attempt1 = api.connect().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await attempt1).toBe('AGENT_NET_HANDSHAKE_TIMEOUT');

    const attempt2 = api.connect().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await attempt2).toBe('AGENT_NET_HANDSHAKE_TIMEOUT');

    const attempt3 = api.connect();
    await vi.advanceTimersByTimeAsync(15_000);
    const s3 = sockets[2]!;
    s3.ws.onmessage!({ data: helloPayload });
    const uplink = await attempt3;
    const closed = vi.fn();
    uplink.once('close', closed);

    await vi.advanceTimersByTimeAsync(24_999);
    expect(s3.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(s3.send).toHaveBeenCalledExactlyOnceWith('{"type":"relay-probe"}');
    s3.ws.onmessage!({ data: '{"type":"relay-pong"}' });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(closed).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(s3.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(closed).toHaveBeenCalledExactlyOnceWith(1006);
    expect(vi.getTimerCount()).toBe(0);

    const attempt4 = api.connect().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await attempt4).toBe('AGENT_NET_HANDSHAKE_TIMEOUT');

    const attempt5 = api.connect();
    await vi.advanceTimersByTimeAsync(0);
    const s5 = sockets[4]!;
    s5.ws.onmessage!({ data: helloPayload });
    const uplink5 = await attempt5;
    const closed5 = vi.fn();
    uplink5.once('close', closed5);
    s5.ws.onerror!({ message: 'ECONNRESET' });
    expect(s5.ws.readyState).toBe(2);
    await Promise.resolve();
    expect(closed5).toHaveBeenCalledExactlyOnceWith(1006);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('measures relayRttMs from relay-probe to relay-pong and ignores unsolicited pongs', async () => {
  vi.useFakeTimers();
  try {
    const identity = generateIdentity('portable-rtt');
    const { bootstrap } = createPrivateNetwork('Relay RTT client', identity);
    let receive: BinarySocket['onmessage'] = null;
    const send = vi.fn();
    const ws: BinarySocket = {
      readyState: 1,
      bufferedAmount: 0,
      binaryType: '',
      onerror: null,
      onclose: null,
      get onmessage() { return receive; },
      set onmessage(cb) { receive = cb; },
      send,
      close() {},
    };
    const api = new PortableAgentNetClient('https://relay.example.test', {
      identity,
      sign: async (text) => signature(identity.signingPrivateKey, text),
      random: async () => Buffer.alloc(32, 29).toString('base64url'),
    }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
      verifyCertificate,
      assertCurrent() {},
      sha256: (value) => createHash('sha256').update(value).digest('base64url'),
      createWebSocket: () => ws,
    });
    const pending = api.connect();
    await vi.advanceTimersByTimeAsync(0);
    ws.onmessage!({ data: JSON.stringify({
      type: 'hello',
      deviceId: identity.deviceId,
      protocolVersion: 2,
      relayProbe: true,
      devices: [{ certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] }],
      delegations: [],
    }) });
    const uplink = await pending;
    try {
      expect(uplink.relayRttMs).toBeNull();
      ws.onmessage!({ data: '{"type":"relay-pong"}' });
      await vi.advanceTimersByTimeAsync(0);
      expect(uplink.relayRttMs).toBeNull();

      uplink.probeRelay?.();
      expect(send).toHaveBeenCalledExactlyOnceWith('{"type":"relay-probe"}');
      await vi.advanceTimersByTimeAsync(750);
      ws.onmessage!({ data: '{"type":"relay-pong"}' });
      await vi.advanceTimersByTimeAsync(0);
      expect(uplink.relayRttMs).toBe(750);
    } finally {
      uplink.close();
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each(['portable', 'node'] as const)('syncs clock offset from Date header and retries once on %s 401 PROOF_INVALID', async kind => {
  const serverSkewMs = 180_000;
  const timestamps: number[] = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const raw = auth.slice('AgentNet '.length);
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { proof: { at: number } };
    timestamps.push(decoded.proof.at);
    if (timestamps.length === 1) {
      return Response.json(
        { error: { code: 'PROOF_INVALID', message: 'Invalid signature' } },
        { status: 401, headers: { date: new Date(Date.now() + serverSkewMs).toUTCString() } },
      );
    }
    return Response.json({ devices: [] });
  });
  const value = fixture(false, kind, fetchStub);
  await expect(value.api.request('GET', '/directory')).resolves.toEqual({ devices: [] });
  expect(timestamps).toHaveLength(2);
  expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(serverSkewMs - 2_000);
});
