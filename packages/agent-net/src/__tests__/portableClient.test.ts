import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createPrivateNetwork, generateIdentity, signature, verifyCertificate, verifySignature } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { MEDIA_ENCRYPTED_HEADER_BYTES as HEADER, PROVIDER_SHARE_MEMBERSHIPS_FEATURE, resetAgentNetClockOffsets, type DelegationRequest } from '@cindy/agent-net-protocol';
import { PortableAgentNetClient, type BinarySocket } from '../portableClient.js';
import { AgentNetSharingClient } from '../sharingClient.js';
import { createProviderShareMembershipReader } from '../sharingMemberships.js';
import { syncAgentNetSharingOrigins } from '../sharingOrigins.js';
import { readNativeMedia } from '../nativeMedia.js';
import type { NativeEnginePort } from '../nativeTransport.js';

afterEach(() => {
  vi.useRealTimers();
  resetAgentNetClockOffsets();
});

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
  ['detects an exclusively silent controller path early', 'probe-open'],
  ['escalates a pending relay probe without sending a duplicate', 'probe-escalate'],
  ['keeps the original timeout when an escalated probe loses focus', 'probe-escalate-blur'],
  ['keeps a relay carrying other valid traffic', 'probe-traffic'],
  ['keeps the regular deadline on a shared relay when early recovery becomes unsafe', 'probe-changed'],
  ['accepts a late pong between the two deadlines', 'probe-late-pong'],
  ['cancels both deadlines on inbound traffic after the early check', 'probe-late-traffic'],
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
      if (mode.startsWith('probe-escalate')) {
        const result = vi.fn();
        uplink.probeRelay?.();
        await vi.advanceTimersByTimeAsync(3410);
        const controller = { allowRecovery: () => mode === 'probe-escalate', onResult: result };
        uplink.probeRelay?.(controller);
        uplink.probeRelay?.(controller);
        expect(send).toHaveBeenCalledExactlyOnceWith('{"type":"relay-probe"}');
        await vi.advanceTimersByTimeAsync(2999);
        expect(closed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(closed).toHaveBeenCalledTimes(mode === 'probe-escalate' ? 1 : 0);
        await vi.advanceTimersByTimeAsync(8590);
        expect(closed).toHaveBeenCalledOnce();
        expect(result.mock.calls).toEqual([['started'], ['timeout']]);
        return;
      }
      if (mode === 'probe-open' || mode === 'probe-traffic' || mode === 'probe-changed' || mode.startsWith('probe-late-')) {
        let allowed = true;
        const result = vi.fn();
        uplink.probeRelay?.({ allowRecovery: () => allowed, onResult: result });
        expect(send).toHaveBeenCalledExactlyOnceWith('{"type":"relay-probe"}');
        await vi.advanceTimersByTimeAsync(2999);
        expect(closed).not.toHaveBeenCalled();
        if (mode === 'probe-changed' || mode.startsWith('probe-late-')) allowed = false;
        if (mode === 'probe-traffic') ws.onmessage!({ data: JSON.stringify({ type: 'directory', devices: [
          { certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] },
        ], delegations: [] }) });
        await vi.advanceTimersByTimeAsync(1);
        expect(closed).toHaveBeenCalledTimes(mode === 'probe-open' ? 1 : 0);
        if (!allowed) {
          expect(result.mock.calls).toEqual([['started']]);
          uplink.probeRelay?.();
          expect(send).toHaveBeenCalledOnce();
        }
        await vi.advanceTimersByTimeAsync(11_999);
        expect(closed).toHaveBeenCalledTimes(mode === 'probe-open' ? 1 : 0);
        if (mode === 'probe-late-pong') ws.onmessage!({ data: '{"type":"relay-pong"}' });
        if (mode === 'probe-late-traffic') ws.onmessage!({ data: JSON.stringify({ type: 'directory', devices: [
          { certificate: bootstrap.ownerCertificate, name: 'Phone', online: true, remoteControlEnabled: false, capabilities: [] },
        ], delegations: [] }) });
        await vi.advanceTimersByTimeAsync(1);
        const timedOut = mode === 'probe-open' || mode === 'probe-changed';
        expect(closed).toHaveBeenCalledTimes(timedOut ? 1 : 0);
        expect(result.mock.calls).toEqual([['started'], [timedOut ? 'timeout' : mode === 'probe-late-pong' ? 'answered' : 'kept']]);
        return;
      }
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

it('waits longer for a probe answer once the relay round trip is known to be slow', async () => {
  vi.useFakeTimers();
  try {
    const identity = generateIdentity('portable-slow-rtt');
    const { bootstrap } = createPrivateNetwork('Slow relay client', identity);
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
    const closed = vi.fn();
    uplink.once('close', closed);
    try {
      expect(uplink.relayProbeAgeMs?.()).toBeNull();
      uplink.probeRelay?.();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(uplink.relayProbeAgeMs?.()).toBe(9_000);
      ws.onmessage!({ data: '{"type":"relay-pong"}' });
      await vi.advanceTimersByTimeAsync(0);
      expect(uplink.relayProbeAgeMs?.()).toBeNull();
      expect(uplink.relayRttMs).toBe(9_000);

      await vi.advanceTimersByTimeAsync(15_000);
      const probes = send.mock.calls.length;
      uplink.probeRelay?.();
      expect(send.mock.calls.length).toBeGreaterThanOrEqual(probes);
      const age = uplink.relayProbeAgeMs?.() ?? 0;
      await vi.advanceTimersByTimeAsync(35_900 - age);
      expect(closed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(closed).toHaveBeenCalledExactlyOnceWith(1006);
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

it.each(['portable', 'node'] as const)('reuses synced clock offset across newly constructed %s clients when local clock is 135s fast', async kind => {
  vi.useFakeTimers();
  const baseNow = new Date('2026-12-23T00:00:00.000Z').getTime();
  const fastSkewMs = 135_000;
  vi.setSystemTime(baseNow + fastSkewMs);
  const relayUrl = `https://skew-reuse-${kind}.example.test`;
  const identity = generateIdentity(`skew-${kind}`);
  const { bootstrap } = createPrivateNetwork('Clock reuse', identity);
  const attempts: Array<{ clientIndex: number; status: number; at: number }> = [];
  let activeClient = 1;
  const fetchStub: typeof globalThis.fetch = vi.fn(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
    const serverNow = Date.now() - fastSkewMs;
    const valid = Math.abs(decoded.proof.at - serverNow) <= 90_000;
    const status = valid ? 200 : 401;
    attempts.push({ clientIndex: activeClient, status, at: decoded.proof.at });
    if (!valid) {
      return Response.json(
        { error: { code: 'PROOF_INVALID', message: 'Invalid signature' } },
        { status: 401, headers: { date: new Date(serverNow).toUTCString() } },
      );
    }
    return Response.json({ devices: [] }, { headers: { date: new Date(serverNow).toUTCString() } });
  });
  const makeClient = () => kind === 'node'
    ? new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub })
    : new PortableAgentNetClient(relayUrl, {
        identity,
        sign: async text => signature(identity.signingPrivateKey, text),
        random: async () => Buffer.alloc(32, 23).toString('base64url'),
      }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
        verifyCertificate,
        assertCurrent() {},
        fetch: fetchStub,
        sha256: value => createHash('sha256').update(value).digest('base64url'),
        createWebSocket() { throw new Error('unused'); },
      });

  activeClient = 1;
  await expect(makeClient().request('GET', '/directory')).resolves.toEqual({ devices: [] });
  activeClient = 2;
  await expect(makeClient().request('GET', '/directory')).resolves.toEqual({ devices: [] });

  expect(attempts.map(entry => [entry.clientIndex, entry.status])).toEqual([
    [1, 401],
    [1, 200],
    [2, 200],
  ]);
});

it.each(['portable', 'node'] as const)('isolates clock offsets per relay, clears offset when clock returns accurate, and preserves accurate behavior (%s)', async kind => {
  vi.useFakeTimers();
  let serverTimeA = new Date('2026-12-23T01:00:00.000Z').getTime();
  const serverTimeB = serverTimeA;
  vi.setSystemTime(serverTimeA + 135_000);
  const relayA = `https://relay-a-${kind}.example.test`;
  const relayB = `https://relay-b-${kind}.example.test`;
  const identity = generateIdentity(`iso-${kind}`);
  const { bootstrap } = createPrivateNetwork('Relay isolation', identity);
  const log: Array<{ host: string; at: number; status: number }> = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async (url, init) => {
    const host = new URL(String(url)).host;
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
    const serverNow = host.startsWith('relay-a-') ? serverTimeA : serverTimeB + 135_000;
    const valid = Math.abs(decoded.proof.at - serverNow) <= 90_000;
    const status = valid ? 200 : 401;
    log.push({ host, at: decoded.proof.at, status });
    if (!valid) {
      return Response.json(
        { error: { code: 'PROOF_INVALID' } },
        { status: 401, headers: { date: new Date(serverNow).toUTCString() } },
      );
    }
    return Response.json({ devices: [] }, { headers: { date: new Date(serverNow).toUTCString() } });
  });
  const makeClient = (base: string) => kind === 'node'
    ? new AgentNetClient(base, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub })
    : new PortableAgentNetClient(base, {
        identity,
        sign: async text => signature(identity.signingPrivateKey, text),
        random: async () => Buffer.alloc(32, 29).toString('base64url'),
      }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
        verifyCertificate,
        assertCurrent() {},
        fetch: fetchStub,
        sha256: value => createHash('sha256').update(value).digest('base64url'),
        createWebSocket() { throw new Error('unused'); },
      });

  await expect(makeClient(relayA).request('GET', '/directory')).resolves.toEqual({ devices: [] });
  await expect(makeClient(relayA).request('GET', '/directory')).resolves.toEqual({ devices: [] });
  await expect(makeClient(relayB).request('GET', '/directory')).resolves.toEqual({ devices: [] });
  expect(log.map(entry => [entry.host.slice(0, 7), entry.status])).toEqual([
    ['relay-a', 401],
    ['relay-a', 200],
    ['relay-a', 200],
    ['relay-b', 200],
  ]);
  expect(log[3]!.at).toBe(Date.now());

  serverTimeA = Date.now();
  await expect(makeClient(relayA).request('GET', '/directory')).resolves.toEqual({ devices: [] });
  await expect(makeClient(relayA).request('GET', '/directory')).resolves.toEqual({ devices: [] });
  expect(log.at(-1)!.status).toBe(200);
  expect(log.at(-1)!.at).toBe(Date.now());
});

it.each(['portable', 'node'] as const)('calibrates clock offset and retries once on cold-start %s websocket upgrade 401', async kind => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T02:00:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const relayUrl = `https://ws-skew-${kind}.example.test`;
  const identity = generateIdentity(`ws-skew-${kind}`);
  const { bootstrap } = createPrivateNetwork('WS skew', identity);
  const devices = [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: false, capabilities: [] }];
  const wsAttempts: number[] = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async () => Response.json(
    { protocolVersion: 2, mode: 'official' },
    { status: 200, headers: { date: new Date(serverNow).toUTCString() } },
  ));
  const createClient = () => kind === 'node'
    ? new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, {
        fetch: fetchStub,
        createWebSocket: (_url, options) => {
          const auth = String((options.headers as Record<string, string>).authorization ?? '');
          const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
          wsAttempts.push(decoded.proof.at);
          const ws = Object.assign(new EventEmitter(), {
            readyState: 1, bufferedAmount: 0,
            send() {}, close() {}, terminate() {},
          });
          ws.on('newListener', (event) => {
            if (event !== 'message') return;
            queueMicrotask(() => {
              if (Math.abs(decoded.proof.at - serverNow) > 90_000) {
                ws.emit('unexpected-response', {}, {
                  statusCode: 401,
                  headers: { date: new Date(serverNow).toUTCString() },
                  resume() {},
                });
              } else {
                ws.emit('message', Buffer.from(JSON.stringify({
                  type: 'hello', deviceId: identity.deviceId, protocolVersion: 2, devices, delegations: [],
                })), false);
              }
            });
          });
          return ws as never;
        },
      })
    : new PortableAgentNetClient(relayUrl, {
        identity,
        sign: async text => signature(identity.signingPrivateKey, text),
        random: async () => Buffer.alloc(32, 31).toString('base64url'),
      }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
        verifyCertificate,
        assertCurrent() {},
        fetch: fetchStub,
        sha256: value => createHash('sha256').update(value).digest('base64url'),
        createWebSocket: (_url, headers) => {
          const auth = headers.authorization ?? '';
          const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
          wsAttempts.push(decoded.proof.at);
          let receive: BinarySocket['onmessage'] = null;
          let fail: BinarySocket['onerror'] = null;
          let dispatched = false;
          const dispatch = () => {
            if (dispatched) return;
            if (Math.abs(decoded.proof.at - serverNow) > 90_000) {
              if (!fail) return;
              dispatched = true;
              queueMicrotask(() => fail?.({ message: 'HTTP 401 Unauthorized' }));
            } else {
              if (!receive) return;
              dispatched = true;
              queueMicrotask(() => receive?.({
                data: JSON.stringify({
                  type: 'hello', deviceId: identity.deviceId, protocolVersion: 2, devices, delegations: [],
                }),
              }));
            }
          };
          return {
            readyState: 1, bufferedAmount: 0, binaryType: '', onclose: null,
            get onmessage() { return receive; },
            set onmessage(cb) { receive = cb; dispatch(); },
            get onerror() { return fail; },
            set onerror(cb) { fail = cb; dispatch(); },
            send() {},
            close() {},
          };
        },
      });

  const first = await createClient().connect();
  first.close();
  const second = await createClient().connect();
  second.close();
  expect(wsAttempts).toHaveLength(3);
  expect(Math.abs(wsAttempts[1]! - serverNow)).toBeLessThanOrEqual(2_000);
  expect(Math.abs(wsAttempts[2]! - serverNow)).toBeLessThanOrEqual(2_000);
});

it.each(['portable', 'node'] as const)('handles concurrent cold-start requests under 135s fast clock without dropping the second caller (%s)', async kind => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T02:15:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const relayUrl = `https://concurrent-skew-${kind}.example.test`;
  const identity = generateIdentity(`concurrent-${kind}`);
  const { bootstrap } = createPrivateNetwork('Concurrent skew', identity);
  const pending: Array<() => void> = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
    const valid = Math.abs(decoded.proof.at - serverNow) <= 90_000;
    if (!valid && pending.length < 2) {
      await new Promise<void>(resolve => {
        pending.push(resolve);
        if (pending.length === 2) {
          for (const release of pending) release();
        }
      });
    }
    const headers = { date: new Date(serverNow).toUTCString() };
    if (!valid) return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers });
    return Response.json({ devices: [] }, { headers });
  });
  const makeClient = () => kind === 'node'
    ? new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub })
    : new PortableAgentNetClient(relayUrl, {
        identity,
        sign: async text => signature(identity.signingPrivateKey, text),
        random: async () => Buffer.alloc(32, 37).toString('base64url'),
      }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
        verifyCertificate,
        assertCurrent() {},
        fetch: fetchStub,
        sha256: value => createHash('sha256').update(value).digest('base64url'),
        createWebSocket() { throw new Error('unused'); },
      });

  const [first, second] = await Promise.all([
    makeClient().request('GET', '/directory'),
    makeClient().request('GET', '/directory'),
  ]);
  expect(first).toEqual({ devices: [] });
  expect(second).toEqual({ devices: [] });
  expect(fetchStub).toHaveBeenCalledTimes(4);
});

it('falls back to /api/agent-net/info on node websocket upgrade 401 when the upgrade response omits Date', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T02:30:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const relayUrl = 'https://ws-nodate-node.example.test';
  const identity = generateIdentity('ws-nodate');
  const { bootstrap } = createPrivateNetwork('WS no-date', identity);
  const devices = [{ certificate: bootstrap.ownerCertificate, name: 'Host', online: true, remoteControlEnabled: false, capabilities: [] }];
  const wsAttempts: number[] = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async (url, init) => {
    expect(String(url)).toBe(relayUrl + '/api/agent-net/info');
    expect(init?.redirect).toBe('error');
    return Response.json({ protocolVersion: 2 }, { status: 200, headers: { date: new Date(serverNow).toUTCString() } });
  });
  const client = new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, {
    fetch: fetchStub,
    createWebSocket: (_url, options) => {
      const auth = String((options.headers as Record<string, string>).authorization ?? '');
      const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
      wsAttempts.push(decoded.proof.at);
      const ws = Object.assign(new EventEmitter(), {
        readyState: 1, bufferedAmount: 0,
        send() {}, close() {}, terminate() {},
      });
      ws.on('newListener', (event) => {
        if (event !== 'message') return;
        queueMicrotask(() => {
          if (Math.abs(decoded.proof.at - serverNow) > 90_000) {
            ws.emit('unexpected-response', {}, { statusCode: 401, headers: {}, resume() {} });
          } else {
            ws.emit('message', Buffer.from(JSON.stringify({
              type: 'hello', deviceId: identity.deviceId, protocolVersion: 2, devices, delegations: [],
            })), false);
          }
        });
      });
      return ws as never;
    },
  });

  const uplink = await client.connect();
  uplink.close();
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(wsAttempts).toHaveLength(2);
  expect(Math.abs(wsAttempts[1]! - serverNow)).toBeLessThanOrEqual(2_000);
});

it.each(['portable', 'node'] as const)('calibrates and retries media read and putMediaChunk independently from cold start on 401 PROOF_INVALID (%s)', async kind => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T02:45:00.000Z').getTime();
  vi.setSystemTime(serverNow + 135_000);
  const readRelayUrl = `https://media-read-skew-${kind}.example.test`;
  const uploadRelayUrl = `https://media-upload-skew-${kind}.example.test`;
  const identity = generateIdentity(`media-skew-${kind}`);
  const { bootstrap } = createPrivateNetwork('Media skew', identity);
  const readStatuses: number[] = [];
  const uploadStatuses: number[] = [];
  const fetchStub: typeof globalThis.fetch = vi.fn(async (_url, init) => {
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const decoded = JSON.parse(Buffer.from(auth.slice('AgentNet '.length), 'base64url').toString('utf8')) as { proof: { at: number } };
    const headers = { date: new Date(serverNow).toUTCString() };
    const isPut = init?.method === 'PUT';
    const target = isPut ? uploadStatuses : readStatuses;
    if (Math.abs(decoded.proof.at - serverNow) > 90_000) {
      target.push(401);
      return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers });
    }
    target.push(200);
    if (isPut) return Response.json({ received: 4, complete: true }, { headers });
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers });
  });
  if (kind === 'node') {
    const reader = new AgentNetClient(readRelayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub });
    const res = await reader.mediaResponse('m1');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const uploader = new AgentNetClient(uploadRelayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub });
    await expect(uploader.putMediaChunk('m2', 0, new Uint8Array([5, 6, 7, 8]))).resolves.toEqual({ received: 4, complete: true });
    expect(readStatuses).toEqual([401, 200]);
    expect(uploadStatuses).toEqual([401, 200]);
  } else {
    const makePortable = (base: string) => new PortableAgentNetClient(base, {
      identity,
      sign: async text => signature(identity.signingPrivateKey, text),
      random: async () => Buffer.alloc(32, 41).toString('base64url'),
    }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
      verifyCertificate,
      assertCurrent() {},
      fetch: fetchStub,
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket() { throw new Error('unused'); },
    });
    const bytes = await makePortable(readRelayUrl).withMediaResponse('m1', 'bytes=0-3', async res => new Uint8Array(await res.arrayBuffer()));
    expect(bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    await expect(makePortable(uploadRelayUrl).putMediaChunk('m2', 0, new Uint8Array([5, 6, 7, 8]))).resolves.toEqual({ received: 4, complete: true });
    expect(readStatuses).toEqual([401, 200]);
    expect(uploadStatuses).toEqual([401, 200]);
  }
});

it('starts portable media 60s timeout only at first fetch dispatch and shares remaining monotonic budget on retry', async () => {
  vi.useFakeTimers();
  const serverNow = new Date('2026-12-23T02:50:00.000Z').getTime();
  vi.setSystemTime(serverNow);
  const identity = generateIdentity('media-timeout');
  const { bootstrap } = createPrivateNetwork('Media timeout', identity);
  const abortableDelay = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  const slowSignClient = new PortableAgentNetClient('https://media-slow-sign.example.test', {
    identity,
    sign: async text => {
      await abortableDelay(40_000);
      return signature(identity.signingPrivateKey, text);
    },
    random: async () => Buffer.alloc(32, 43).toString('base64url'),
  }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
    verifyCertificate,
    assertCurrent() {},
    fetch: vi.fn(async (_url, init) => {
      await abortableDelay(30_000, init?.signal ?? undefined);
      return Response.json({ received: 4, complete: true });
    }),
    sha256: value => createHash('sha256').update(value).digest('base64url'),
    createWebSocket() { throw new Error('unused'); },
  });
  const slowSignPromise = slowSignClient.putMediaChunk('m-slow', 0, new Uint8Array([1, 2, 3, 4]));
  await vi.advanceTimersByTimeAsync(40_000);
  await vi.advanceTimersByTimeAsync(30_000);
  await expect(slowSignPromise).resolves.toEqual({ received: 4, complete: true });

  vi.setSystemTime(serverNow + 135_000);
  let attempt = 0;
  let firstDispatchAt = 0;
  let retryAbortedAt = 0;
  const retryBudgetClient = new PortableAgentNetClient('https://media-retry-budget.example.test', {
    identity,
    sign: async text => signature(identity.signingPrivateKey, text),
    random: async () => Buffer.alloc(32, 47).toString('base64url'),
  }, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
    verifyCertificate,
    assertCurrent() {},
    fetch: vi.fn(async (_url, init) => {
      attempt++;
      if (attempt === 1) {
        firstDispatchAt = performance.now();
        await abortableDelay(45_000, init?.signal ?? undefined);
        vi.setSystemTime(Date.now() + 120_000);
        return Response.json(
          { error: { code: 'PROOF_INVALID' } },
          { status: 401, headers: { date: new Date(serverNow).toUTCString() } },
        );
      }
      try {
        await abortableDelay(30_000, init?.signal ?? undefined);
      } catch (error) {
        retryAbortedAt = performance.now();
        throw error;
      }
      return Response.json({ received: 4, complete: true });
    }),
    sha256: value => createHash('sha256').update(value).digest('base64url'),
    createWebSocket() { throw new Error('unused'); },
  });
  const retryPromise = retryBudgetClient.putMediaChunk('m-retry', 0, new Uint8Array([1, 2, 3, 4]));
  const caught = retryPromise.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(45_000);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await caught).toMatchObject({ code: 'AGENT_NET_REQUEST_TIMEOUT' });
  expect(attempt).toBe(2);
  expect(retryAbortedAt - firstDispatchAt).toBe(60_000);
});

it.each([
  'node-request',
  'portable-request',
  'node-media-read',
  'portable-media-read',
  'node-media-upload',
  'portable-media-upload',
  'node-connect',
  'node-connect-info',
  'portable-connect',
  'sharing-client',
  'sharing-memberships',
  'sharing-origins-401',
  'sharing-origins-400',
] as const)('caps clock skew retries at 1 for %s even when every rejection shifts Date by >60s', async pathCase => {
  vi.useFakeTimers();
  const baseNow = new Date('2026-12-23T03:30:00.000Z').getTime();
  vi.setSystemTime(baseNow - 600_000);
  const identity = generateIdentity(`cap-${pathCase}`);
  const { bootstrap } = createPrivateNetwork(`Cap ${pathCase}`, identity);
  vi.setSystemTime(baseNow);
  const relayUrl = `https://retry-cap-${pathCase}.example.test`;
  let shift = 0;
  const nextDateHeader = () => {
    shift += 120_000;
    return { date: new Date(baseNow - shift).toUTCString() };
  };
  let attempts = 0;
  const signer = {
    identity,
    sign: async (text: string) => signature(identity.signingPrivateKey, text),
    random: async () => Buffer.alloc(32, 53).toString('base64url'),
  };
  const makeCard = async () => {
    const iat = Math.floor(baseNow / 1000);
    const card = ['e30', Buffer.from(JSON.stringify({ iat, exp: iat + 300 })).toString('base64url'), 'sig'].join('.');
    return { card, expiresAt: new Date((iat + 300) * 1000).toISOString() };
  };

  if (pathCase === 'node-request' || pathCase === 'node-media-read' || pathCase === 'node-media-upload') {
    const fetchStub: typeof globalThis.fetch = vi.fn(async () => {
      attempts++;
      return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers: nextDateHeader() });
    });
    const client = new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub });
    const run = pathCase === 'node-request'
      ? client.request('GET', '/directory')
      : pathCase === 'node-media-read'
        ? client.mediaResponse('m1')
        : client.putMediaChunk('m1', 0, new Uint8Array([1, 2, 3, 4]));
    await expect(run).rejects.toMatchObject({ status: 401, code: 'PROOF_INVALID' });
    expect(attempts).toBe(2);
    return;
  }

  if (pathCase === 'portable-request' || pathCase === 'portable-media-read' || pathCase === 'portable-media-upload') {
    const fetchStub: typeof globalThis.fetch = vi.fn(async () => {
      attempts++;
      return Response.json({ error: { code: 'PROOF_INVALID' } }, { status: 401, headers: nextDateHeader() });
    });
    const client = new PortableAgentNetClient(relayUrl, signer, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
      verifyCertificate,
      assertCurrent() {},
      fetch: fetchStub,
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket() { throw new Error('unused'); },
    });
    const run = pathCase === 'portable-request'
      ? client.request('GET', '/directory')
      : pathCase === 'portable-media-read'
        ? client.withMediaResponse('m1', 'bytes=0-3', async res => new Uint8Array(await res.arrayBuffer()))
        : client.putMediaChunk('m1', 0, new Uint8Array([1, 2, 3, 4]));
    await expect(run).rejects.toMatchObject({ status: 401, code: 'PROOF_INVALID' });
    expect(attempts).toBe(2);
    return;
  }

  if (pathCase === 'node-connect' || pathCase === 'node-connect-info') {
    const fetchStub: typeof globalThis.fetch = vi.fn(async () => Response.json(
      { protocolVersion: 2 },
      { status: 200, headers: nextDateHeader() },
    ));
    const client = new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, {
      fetch: fetchStub,
      createWebSocket: () => {
        attempts++;
        const ws = Object.assign(new EventEmitter(), {
          readyState: 1, bufferedAmount: 0,
          send() {}, close() {}, terminate() {},
        });
        ws.on('newListener', (event) => {
          if (event !== 'message') return;
          queueMicrotask(() => ws.emit('unexpected-response', {}, {
            statusCode: 401,
            headers: pathCase === 'node-connect' ? nextDateHeader() : {},
            resume() {},
          }));
        });
        return ws as never;
      },
    });
    await expect(client.connect()).rejects.toThrow('AGENT_NET_UPGRADE_401');
    expect(attempts).toBe(2);
    return;
  }

  if (pathCase === 'portable-connect') {
    const fetchStub: typeof globalThis.fetch = vi.fn(async () => Response.json(
      { protocolVersion: 2 },
      { status: 200, headers: nextDateHeader() },
    ));
    const client = new PortableAgentNetClient(relayUrl, signer, bootstrap.ownerCertificate, bootstrap.rootPublicKey, {
      verifyCertificate,
      assertCurrent() {},
      fetch: fetchStub,
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket: () => {
        attempts++;
        let fail: BinarySocket['onerror'] = null;
        return {
          readyState: 1, bufferedAmount: 0, binaryType: '', onmessage: null, onclose: null,
          get onerror() { return fail; },
          set onerror(cb) { fail = cb; if (cb) queueMicrotask(() => cb({ message: 'HTTP 401 Unauthorized' })); },
          send() {}, close() {},
        };
      },
    });
    await expect(client.connect()).rejects.toThrow('AGENT_NET_UPGRADE_401');
    expect(attempts).toBe(2);
    return;
  }

  if (pathCase === 'sharing-client') {
    const fetchStub: typeof globalThis.fetch = vi.fn(async () => {
      attempts++;
      return Response.json({ error: { code: 'ACCOUNT_AUTH_INVALID' } }, { status: 401, headers: nextDateHeader() });
    });
    const client = new AgentNetSharingClient({
      base: relayUrl,
      networkId: bootstrap.networkId,
      rootPublicKey: bootstrap.rootPublicKey,
      signer,
      assertCurrent() {},
      hash: bytes => createHash('sha256').update(bytes).digest(),
      getIdentityCard: makeCard,
      fetch: fetchStub,
    });
    try {
      await expect(client.request('/api/device-link/shared-tasks', { method: 'GET' })).rejects.toMatchObject({ status: 401, code: 'ACCOUNT_AUTH_INVALID' });
      expect(attempts).toBe(2);
    } finally {
      client.close();
    }
    return;
  }

  if (pathCase === 'sharing-memberships') {
    const fetchStub: typeof globalThis.fetch = vi.fn(async (url) => {
      if (new URL(String(url)).pathname === '/api/agent-net/info') {
        return Response.json({ features: [PROVIDER_SHARE_MEMBERSHIPS_FEATURE] });
      }
      attempts++;
      return Response.json({ error: { code: 'ACCOUNT_AUTH_INVALID' } }, { status: 401, headers: nextDateHeader() });
    });
    const reader = createProviderShareMembershipReader({
      signer,
      hash: bytes => createHash('sha256').update(bytes).digest(),
      getIdentityCard: makeCard,
      assertCurrent() {},
      fetch: fetchStub,
    });
    await expect(reader.read(relayUrl)).rejects.toMatchObject({ status: 401, code: 'ACCOUNT_AUTH_INVALID' });
    expect(attempts).toBe(2);
    return;
  }

  const origin = { server: 'https://friend.example.test', networkId: 'private:friend', rootPublicKey: bootstrap.rootPublicKey, region: 'global' as const };
  const is401 = pathCase === 'sharing-origins-401';
  const fetchStub: typeof globalThis.fetch = vi.fn(async () => {
    attempts++;
    return Response.json(
      { error: { code: is401 ? 'PROOF_INVALID' : 'INVALID_SHARING_ORIGINS' } },
      { status: is401 ? 401 : 400, headers: nextDateHeader() },
    );
  });
  const client = new AgentNetClient(relayUrl, identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, { fetch: fetchStub });
  await expect(syncAgentNetSharingOrigins({
    client,
    signer,
    origins: [origin],
    assertCurrent() {},
    verifyCertificate,
    verifySignature,
  })).rejects.toMatchObject({ status: is401 ? 401 : 400 });
  expect(attempts).toBe(2);
});

it.each(['portable', 'node'] as const)('names the running %s client to the relay and reports its reconnect notice', async kind => {
  const identity = generateIdentity('switching-client'), { bootstrap } = createPrivateNetwork('Reconnect notice', identity);
  const hello = JSON.stringify({ type: 'hello', deviceId: identity.deviceId, protocolVersion: 2, devices: [], delegations: [] });
  const notice = JSON.stringify({ type: 'reconnect' });
  const headers: Array<Record<string, string>> = [];
  const open = async (options: { instance?: string } | undefined, messages: string[]) => {
    if (kind === 'node') {
      const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send() {}, close() {}, terminate() {} });
      const pending = new AgentNetClient('https://relay.example.test', identity, bootstrap.ownerCertificate, bootstrap.rootPublicKey, undefined, {
        createWebSocket: (_url, socketOptions) => { headers.push(socketOptions.headers as Record<string, string>); return ws as never; },
      }).connect(options);
      queueMicrotask(() => { for (const message of messages) ws.emit('message', Buffer.from(message), false); });
      return { uplink: await pending, receive: (message: string) => { ws.emit('message', Buffer.from(message), false); } };
    }
    const ws: BinarySocket = { readyState: 1, bufferedAmount: 0, binaryType: '', onmessage: null, onerror: null, onclose: null, send() {}, close() {} };
    const pending = new PortableAgentNetClient('https://relay.example.test', { identity,
      sign: async text => signature(identity.signingPrivateKey, text), random: async () => Buffer.alloc(32, 7).toString('base64url') },
    bootstrap.ownerCertificate, bootstrap.rootPublicKey, { verifyCertificate, assertCurrent() {},
      sha256: value => createHash('sha256').update(value).digest('base64url'),
      createWebSocket: (_url, socketHeaders) => { headers.push(socketHeaders); return ws; } }).connect(options);
    await vi.waitFor(() => expect(ws.onmessage).not.toBeNull());
    for (const message of messages) ws.onmessage!({ data: message });
    return { uplink: await pending, receive: (message: string) => { ws.onmessage!({ data: message }); } };
  };

  const { uplink, receive } = await open({ instance: 'running-client-0001' }, [hello]);
  const reconnect = vi.fn(), closed = vi.fn();
  uplink.on('reconnect', reconnect);
  uplink.once('close', closed);
  expect(uplink.reconnectRequested).toBe(false);
  receive(notice);
  await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
  expect(uplink.reconnectRequested).toBe(true);
  expect(closed).not.toHaveBeenCalled();
  uplink.close();

  const early = await open(undefined, [hello, notice]);
  await vi.waitFor(() => expect(early.uplink.reconnectRequested).toBe(true));
  early.uplink.close();
  await expect(open(undefined, [notice, hello])).rejects.toThrow(/^(UNTRUSTED_DIRECTORY|INVALID_CONTROL)$/);
  expect(headers.map(sent => sent['x-agent-net-instance'])).toEqual(['running-client-0001', undefined, undefined]);
});
