import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { on, once } from 'node:events';
import type { AddressInfo, Socket } from 'node:net';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { createHmac } from 'node:crypto';
import { MEDIA_ENCRYPTED_HEADER_BYTES, MEDIA_TRANSFER_DIRECT, MEDIA_TRANSFER_HEADER } from '@cindy/agent-net-protocol';
import { DIRECT_GRANT_MAX_MS, RelayMediaStorageError, type RelayMediaStorage } from '../mediaStorage.js';
import WebSocket from 'ws';
import { API, AgentNetClockOffsetStore, encodeDatagrams, sharingOriginsPayload, delegationPayload, MAX_CONTROL_BYTES, PROVIDER_SHARE_MEMBERSHIPS_FEATURE, providerShareMembershipsValid, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { startAgentNetRelay, type Bootstrap, type RelayHandle, type RelayOptions } from '../server.js';
import { Store } from '../store.js';
import { RelayStateUnavailableError } from '../clusterStore.js';
import { generateIdentity, issueCertificate, publicBytes, createJoinRequest, approveJoin, createDelegation, createRequestProof, signature, type Identity,
  createTenantJoinRequest, verifyTenantPairingProof, tenantVerifyCode } from '../identity.js';
import { AppError } from '@cindy/device-link-sharing/errors';
import { AgentNetClient, authorization, submitJoin, pollJoin, submitTenantJoin, pollTenantJoin, encryptMedia, decryptMedia, type AgentNetUplink } from '../client.js';
import { uploadEncryptedMedia, openEncryptedMedia } from '../media.js';
import { UDP_RELAY_PROBE_BYTES, UDP_RELAY_PROBE_FEATURE, encodeUdpProbe, encodeUdpRegister, encodeUdpUp, udpRelayPeerHash,
  verifyUdpDown, verifyUdpProbeAck, verifyUdpRegisterAck, type UdpRelayCredentials } from '../udpRelay.js';
import { createHash } from 'node:crypto';

it('advertises a configured STUN host next to the bound UDP port', async () => {
  const plain = await fixture();
  const plainInfo = await (await fetch(plain.relay.url + API + '/info')).json() as Record<string, unknown>;
  expect(plainInfo.udpPort).toBe(plain.relay.udpAddress?.port); expect(plainInfo).not.toHaveProperty('stunHost');
  const split = await fixture({ stunHost: 'agent-net-stun.example.test' });
  expect(await (await fetch(split.relay.url + API + '/info')).json())
    .toMatchObject({ udpPort: split.relay.udpAddress?.port, stunHost: 'agent-net-stun.example.test' });
  await expect(startAgentNetRelay({ dataDir: split.dataDir, udpPort: 0, stunHost: 'agent-net-stun.example.test:3479' })).rejects.toThrow('INVALID_STUN_HOST');
});

it('limits sharing per verified device and per forwarded client, answers with Retry-After and logs redacted', async () => {
  let networkId = '';
  const warnings: Record<string, unknown>[] = [];
  const f = await fixture({ logger: { info() {}, error() {}, warn: fields => { warnings.push(fields); } }, sharing: {
    async authenticate(req) {
      const device = req.headers['x-unit-device'];
      if (typeof device !== 'string') throw new AppError('UNAUTHORIZED', 401, 'No scoped card');
      return { accountId: 'owner-account', deviceId: device, networkId };
    },
    providers: { hostCapability: 'provider-share-v1', identityCards: {
      async verify() { throw new Error('Unused'); }, async inspect() { throw new Error('Unused'); },
    } },
  } });
  networkId = f.bootstrap.networkId;
  const request = (client: string, device?: string) => fetch(f.relay.url + API + '/sharing/shared-tasks', {
    headers: { 'x-forwarded-for': '198.51.100.9, ' + client, ...(device ? { 'x-unit-device': device } : {}) },
  });
  const burst = async (count: number, client: string, device?: string) => {
    const statuses: number[] = [];
    for (let sent = 0; sent < count; sent += 100) statuses.push(...await Promise.all(
      Array.from({ length: Math.min(100, count - sent) }, () => request(client, device).then(r => r.status))));
    return statuses;
  };
  expect(await burst(180, '192.0.2.1', 'device-a')).not.toContain(429);
  const refused = await request('192.0.2.3', 'device-a');
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(60);
  expect((await request('192.0.2.1', 'device-b')).status).not.toBe(429);
  expect(await burst(1019, '192.0.2.1')).toEqual(Array(1019).fill(401));
  expect((await request('192.0.2.1')).status).toBe(429);
  expect((await request('192.0.2.2')).status).toBe(401);
  expect(warnings).toEqual(expect.arrayContaining([
    expect.objectContaining({ limit: 'sharing-device', maximum: 180 }),
    expect.objectContaining({ limit: 'sharing', subject: '192.0.2.0/24', maximum: 1200 }),
  ]));
  expect(JSON.stringify(warnings)).not.toMatch(/device-a|owner-account|192\.0\.2\.1\b/);
});

it('streams authenticated attachments to both endpoints, supports seeks and rejects relay substitutions', async () => {
  const f = await fixture(), member = await f.join();
  const plain = randomBytes(1024 * 1024 + 5311);
  const uploaded = await uploadEncryptedMedia(f.client, 'member', member.identity.transportKey, plain.length,
    async (offset, size) => plain.subarray(offset, offset + size));
  expect(uploaded.sha256).toBe(createHash('sha256').update(plain).digest('hex'));
  const stored = await readFile(path.join(f.dataDir, 'media', uploaded.id));
  expect(stored.includes(plain.subarray(100, 200))).toBe(false);
  for (const client of [f.client, member.client]) {
    const whole = await openEncryptedMedia(client, uploaded.id, uploaded.headerSha256, undefined, 'video/mp4');
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(plain);
    const start = 1024 * 1024 - 13, end = start + 35;
    const seek = await openEncryptedMedia(client, uploaded.id, uploaded.headerSha256, `bytes=${start}-${end}`, 'video/mp4');
    expect(seek.status).toBe(206); expect(seek.headers.get('content-range')).toBe(`bytes ${start}-${end}/${plain.length}`);
    expect(Buffer.from(await seek.arrayBuffer())).toEqual(plain.subarray(start, end + 1));
    expect((await openEncryptedMedia(client, uploaded.id, uploaded.headerSha256, 'bytes=-7', 'video/mp4')).status).toBe(206);
    expect((await openEncryptedMedia(client, uploaded.id, uploaded.headerSha256, 'bytes=99999999-', 'video/mp4')).status).toBe(416);
  }
  await expect(openEncryptedMedia(member.client, uploaded.id, '0'.repeat(64), undefined, 'video/mp4')).rejects.toThrow('INVALID_MEDIA_HEADER');
  stored[stored.length - 1] ^= 1;
  await writeFile(path.join(f.dataDir, 'media', uploaded.id), stored);
  const corrupted = await openEncryptedMedia(member.client, uploaded.id, uploaded.headerSha256, undefined, 'video/mp4');
  await expect(corrupted.arrayBuffer()).rejects.toThrow();
});

it('rejects truncated or trailing ciphertext and preserves the cause when cancelling a single read', async () => {
  const f = await fixture(), member = await f.join();
  const uploaded = await uploadEncryptedMedia(f.client, 'member', member.identity.transportKey, 1, async () => Buffer.from('x'));
  const stored = await readFile(path.join(f.dataDir, 'media', uploaded.id));
  const headers = { 'content-length': String(stored.length) };
  const serve = vi.spyOn(member.client, 'mediaResponse');
  const open = (options?: Parameters<typeof openEncryptedMedia>[5]) =>
    openEncryptedMedia(member.client, uploaded.id, uploaded.headerSha256, undefined, 'text/plain', options);
  for (const [chunks, error] of [
    [[stored.subarray(0, -1)], 'MEDIA_INCOMPLETE'],
    [[stored, Uint8Array.of(0)], 'MEDIA_STREAM_OVERFLOW'],
  ] as const) {
    serve.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }), { headers }));
    await expect((await open()).arrayBuffer()).rejects.toThrow(error);
  }
  const reason = new Error('progress observer failed');
  const cancel = vi.fn().mockRejectedValue(new Error('cleanup failed'));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(stored.subarray(0, MEDIA_ENCRYPTED_HEADER_BYTES));
      controller.enqueue(stored.subarray(MEDIA_ENCRYPTED_HEADER_BYTES));
    },
    cancel,
  });
  serve.mockResolvedValueOnce(new Response(stream, { headers }));
  const response = await open({ onByteProgress(bytes) { if (bytes !== MEDIA_ENCRYPTED_HEADER_BYTES) throw reason; } });
  await expect(response.arrayBuffer()).rejects.toBe(reason);
  expect(cancel).toHaveBeenCalledWith(reason);
  expect(stream.locked).toBe(false);

  const caller = new AbortController();
  const stalled = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(stored.subarray(0, MEDIA_ENCRYPTED_HEADER_BYTES)); },
    cancel,
  });
  serve.mockResolvedValueOnce(new Response(stalled, { headers }));
  const waiting = await open({ signal: caller.signal });
  caller.abort();
  await expect(waiting.arrayBuffer()).rejects.toBe(caller.signal.reason);
  expect(cancel).toHaveBeenCalledWith(caller.signal.reason);
});

it('authenticates binary uploads before accepting bytes and cleans up a changing source', async () => {
  const f = await fixture(), member = await f.join();
  const created = await f.client.request<{ id: string }>('POST', '/media', { recipient: 'member', size: 5, chunkFormat: 'binary-v1' });
  const resource = f.client.path('/media/' + created.id + '?offset=0');
  const signed = Buffer.from('hello');
  const response = await fetch(f.relay.url + resource, { method: 'PUT', headers: {
    authorization: f.client.header('PUT', resource, signed), 'content-type': 'application/octet-stream',
    'x-agent-net-content-sha256': createHash('sha256').update(signed).digest('base64url'),
  }, body: Buffer.from('other') });
  expect(response.status).toBe(401);
  await expect(uploadEncryptedMedia(f.client, 'member', member.identity.transportKey, 4,
    async () => Buffer.from('bad'))).rejects.toThrow('MEDIA_SOURCE_CHANGED');
  const state = JSON.parse(await readFile(path.join(f.dataDir, 'agent-net-state.json'), 'utf8'));
  expect(Object.keys(state.networks['private-net'].media)).toEqual([created.id]);
});

describe('direct media transfer', () => {
  it('moves ciphertext between clients and storage without the relay, and still serves clients that cannot', async () => {
    const direct = await directStorage();
    const f = await fixture({ mediaStorage: direct.storage }), member = await f.join();
    expect((await (await fetch(f.relay.url + API + '/info')).json() as { features: string[] }).features).toContain('media-direct-v1');
    const plain = randomBytes(1024 * 1024 + 5311);
    const uploaded = await uploadEncryptedMedia(f.client, 'member', member.identity.transportKey, plain.length,
      async (offset, size) => plain.subarray(offset, offset + size));
    expect(direct.counts).toMatchObject({ relayAppends: 0 });
    expect(direct.counts.storageAppends).toBeGreaterThan(0);
    expect(direct.objects.get(uploaded.id)!.includes(plain.subarray(100, 200))).toBe(false);
    let received = 0;
    const whole = await openEncryptedMedia(member.client, uploaded.id, uploaded.headerSha256, undefined, 'video/mp4', {
      onByteProgress(bytes) { received += bytes; },
    });
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(plain);
    expect(direct.counts.storageReads).toBe(1);
    expect(received).toBe(direct.objects.get(uploaded.id)!.length);
    direct.flags.chunkedFullRead = true;
    const chunked = await openEncryptedMedia(member.client, uploaded.id, uploaded.headerSha256, undefined, 'video/mp4');
    expect(Buffer.from(await chunked.arrayBuffer()).equals(plain)).toBe(true);
    expect(direct.counts.storageReads).toBe(4);
    const start = 1024 * 1024 - 13, end = start + 35;
    const seek = await openEncryptedMedia(member.client, uploaded.id, uploaded.headerSha256, `bytes=${start}-${end}`, 'video/mp4');
    expect(seek.status).toBe(206);
    expect(Buffer.from(await seek.arrayBuffer())).toEqual(plain.subarray(start, end + 1));
    expect(direct.counts.relayReads).toBe(0);
    const resource = member.client.path('/media/' + uploaded.id);
    const legacy = await fetch(f.relay.url + resource, { headers: { authorization: member.client.header('GET', resource), range: 'bytes=0-9' } });
    expect(legacy.status).toBe(206); expect(legacy.headers.get(MEDIA_TRANSFER_HEADER)).toBeNull();
    expect(Buffer.from(await legacy.arrayBuffer())).toEqual(direct.objects.get(uploaded.id)!.subarray(0, 10));
    expect(direct.counts.relayReads).toBe(1);
    const created = await f.client.request<{ id: string; transfer?: string }>('POST', '/media', { recipient: 'member', size: 3, chunkFormat: 'binary-v1' });
    expect(created.transfer).toBeUndefined();
    await expect(f.client.putMediaChunk(created.id, 0, Buffer.from('abc'))).resolves.toEqual({ received: 3, complete: true });
    expect(direct.counts.relayAppends).toBe(1);
    expect(Buffer.from(await (await member.client.mediaResponse(created.id)).arrayBuffer()).toString()).toBe('abc');
    expect(direct.counts.relayReads).toBe(1);
    await f.client.request('DELETE', '/media/' + uploaded.id);
    expect(direct.objects.has(uploaded.id)).toBe(false);
  });

  it('authorizes every direct request and confirms progress from the storage, not from the client', async () => {
    const direct = await directStorage();
    const f = await fixture({ mediaStorage: direct.storage }), member = await f.join();
    const created = await f.client.createMedia('member', 10);
    const resource = '/media/' + created.id;
    const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('base64');
    await expect(member.client.request('POST', resource + '/upload', { offset: 0, size: 5, md5: md5(Buffer.from('hello')) })).rejects.toThrow('FORBIDDEN');
    await expect(f.client.request('POST', resource + '/upload', { offset: 5, size: 5, md5: md5(Buffer.from('hello')) })).rejects.toThrow('MEDIA_OFFSET_MISMATCH');
    await expect(f.client.request('POST', resource + '/upload', { offset: 0, size: 5, md5: 'not-md5' })).rejects.toThrow('MEDIA_CHUNK_INVALID');
    await expect(f.client.request('POST', resource + '/commit')).resolves.toEqual({ received: 0, complete: false });
    let dropReply = true;
    const lossy = new AgentNetClient(f.relay.url, f.owner, f.certificate, f.rootPublicKey, undefined, { fetch: async (input, init) => {
      const response = await fetch(input, init);
      if (String(input).startsWith(direct.base) && init?.method === 'POST' && dropReply) { dropReply = false; throw new TypeError('fetch failed'); }
      return response;
    } });
    const recreated = await lossy.createMedia('member', 10);
    await expect(lossy.putMediaChunk(recreated.id, 0, Buffer.from('hello'))).resolves.toEqual({ received: 5, complete: false });
    await expect(lossy.putMediaChunk(recreated.id, 5, Buffer.from('world'))).resolves.toEqual({ received: 10, complete: true });
    await expect(member.client.downloadMedia(recreated.id)).resolves.toEqual(new Uint8Array(Buffer.from('helloworld')));
    direct.flags.broken = true;
    await expect(f.client.request('POST', resource + '/commit')).rejects.toMatchObject({ status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' });
    const relayed = member.client.path('/media/' + recreated.id);
    const failed = await fetch(f.relay.url + relayed, { headers: { authorization: member.client.header('GET', relayed) } });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: { code: 'MEDIA_STORAGE_UNAVAILABLE' } });
    direct.flags.broken = false;
    direct.objects.set(created.id, Buffer.alloc(11));
    await expect(f.client.request('POST', resource + '/commit')).rejects.toThrow('MEDIA_SIZE_MISMATCH');
    expect(direct.objects.has(created.id)).toBe(false);
    await expect(f.client.request('POST', resource + '/commit')).rejects.toThrow('NOT_FOUND');
  });

  it('asks the relay again when a cached storage read is refused, and rejects unsafe storage requests', async () => {
    const direct = await directStorage();
    const f = await fixture({ mediaStorage: direct.storage }), member = await f.join();
    const plain = randomBytes(4096);
    const uploaded = await uploadEncryptedMedia(f.client, 'member', member.identity.transportKey, plain.length, async (offset, size) => plain.subarray(offset, offset + size));
    const read = async () => Buffer.from(await (await openEncryptedMedia(member.client, uploaded.id, uploaded.headerSha256, undefined, 'image/png')).arrayBuffer());
    expect(await read()).toEqual(plain);
    direct.rotate();
    expect(await read()).toEqual(plain);
    const resource = member.client.path('/media/' + uploaded.id);
    const granted = await fetch(f.relay.url + resource, { headers: { authorization: member.client.header('GET', resource), [MEDIA_TRANSFER_HEADER]: MEDIA_TRANSFER_DIRECT } });
    expect(granted.headers.get(MEDIA_TRANSFER_HEADER)).toBe(MEDIA_TRANSFER_DIRECT);
    expect(await granted.json()).toMatchObject({ transfer: MEDIA_TRANSFER_DIRECT, size: direct.objects.get(uploaded.id)!.length });
    direct.flags.refuseReads = true;
    const refused = new AgentNetClient(f.relay.url, member.identity, member.certificate, f.rootPublicKey);
    await expect(refused.mediaResponse(uploaded.id)).rejects.toMatchObject({ status: 403, code: 'MEDIA_STORAGE_READ_FAILED' });
    direct.flags.refuseReads = false;
    direct.flags.unsafeReads = true;
    const fresh = new AgentNetClient(f.relay.url, member.identity, member.certificate, f.rootPublicKey);
    await expect(fresh.mediaResponse(uploaded.id)).rejects.toThrow('INVALID_DIRECT_MEDIA_REQUEST');
  });

  it('removes an object again when a write granted before its deletion lands afterwards', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let at = Date.now();
      const direct = await directStorage();
      const f = await fixture({ mediaStorage: direct.storage, now: () => at }), member = await f.join();
      const body = Buffer.from('hello'), created = await f.client.createMedia('member', body.length);
      const { request } = await f.client.request<{ request: { method: string; url: string; headers: Record<string, string> } }>('POST',
        '/media/' + created.id + '/upload', { offset: 0, size: body.length, md5: createHash('md5').update(body).digest('base64') });
      await f.client.request('DELETE', '/media/' + created.id);
      expect(direct.objects.has(created.id)).toBe(false);
      expect((await fetch(request.url, { method: request.method, headers: request.headers, body: new Uint8Array(body) })).status).toBe(200);
      expect(direct.objects.has(created.id)).toBe(true);
      await expect(member.client.downloadMedia(created.id)).rejects.toThrow('NOT_FOUND');
      await expect(f.client.request('POST', '/media/' + created.id + '/upload', { offset: 5, size: 1, md5: request.headers['content-md5'] })).rejects.toThrow('NOT_FOUND');
      at += DIRECT_GRANT_MAX_MS - 60_000;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(direct.objects.has(created.id)).toBe(true);
      at += 2 * 60_000;
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.waitFor(() => expect(direct.objects.has(created.id)).toBe(false));
    } finally { vi.useRealTimers(); }
  });

  it('keeps a network that reaches the relay but not the storage working through the relay', async () => {
    const direct = await directStorage();
    const f = await fixture({ mediaStorage: direct.storage }), member = await f.join();
    let blocked = 0;
    const transport = { fetch: (async (input, init) => {
      if (String(input).startsWith(direct.base)) {
        blocked++;
        if (init?.method === 'GET') {
          vi.advanceTimersByTime(6_000);
          return fetch(input, init);
        }
        throw new TypeError('fetch failed');
      }
      return fetch(input, init);
    }) as typeof fetch };
    const owner = new AgentNetClient(f.relay.url, f.owner, f.certificate, f.rootPublicKey, undefined, transport);
    const plain = randomBytes(1024 * 1024 + 99);
    const uploaded = await uploadEncryptedMedia(owner, 'member', member.identity.transportKey, plain.length, async (offset, size) => plain.subarray(offset, offset + size));
    expect(blocked).toBe(1);
    expect(direct.counts.storageAppends).toBe(0); expect(direct.counts.relayAppends).toBe(1);
    await uploadEncryptedMedia(owner, 'member', member.identity.transportKey, 3, async (offset, size) => Buffer.from('abc').subarray(offset, offset + size));
    expect(blocked).toBe(1);
    const reader = new AgentNetClient(f.relay.url, member.identity, member.certificate, f.rootPublicKey, undefined, transport);
    const read = async () => Buffer.from(await (await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'video/mp4')).arrayBuffer());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      expect(await read()).toEqual(plain);
      expect(await read()).toEqual(plain);
    } finally { vi.useRealTimers(); }
    expect(blocked).toBe(2);
    expect(direct.counts.storageReads).toBe(0); expect(direct.counts.relayReads).toBeGreaterThan(0);
  });
});

async function directStorage() {
  const objects = new Map<string, Buffer>();
  const secret = randomBytes(16); let generation = 0;
  const counts = { relayAppends: 0, relayReads: 0, storageAppends: 0, storageReads: 0 };
  const sign = (parts: string[]) => createHmac('sha256', secret).update([generation, ...parts].join('\0')).digest('base64url');
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://storage'), id = url.pathname.slice('/objects/'.length);
    const expires = url.searchParams.get('expires') ?? '';
    const done = (status: number, headers: Record<string, string | number> = {}, body?: Buffer) => { res.writeHead(status, headers); res.end(body); };
    if (!(Number(expires) > Date.now())) return done(403);
    if (req.method === 'POST') {
      const position = url.searchParams.get('position') ?? '', md5 = String(req.headers['content-md5'] ?? '');
      const length = url.searchParams.get('length') ?? '';
      if (url.searchParams.get('sig') !== sign(['append', id, position, length, md5, expires])) return done(403);
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks), current = objects.get(id) ?? Buffer.alloc(0);
        if (body.length !== Number(length)) return done(403);
        if (createHash('md5').update(body).digest('base64') !== md5) return done(400);
        if (current.length !== Number(position)) return done(409);
        objects.set(id, Buffer.concat([current, body])); counts.storageAppends++; done(200);
      });
      return;
    }
    if (req.method !== 'GET') return done(405);
    if (url.searchParams.get('sig') !== sign(['read', id, expires]) || flags.refuseReads) return done(403);
    const object = objects.get(id);
    if (!object) return done(404);
    counts.storageReads++;
    const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (!match && flags.chunkedFullRead) return done(200, { 'transfer-encoding': 'chunked' }, object);
    if (!match) return done(200, { 'content-length': object.length }, object);
    const start = Number(match[1]), end = Math.min(object.length - 1, match[2] ? Number(match[2]) : object.length - 1);
    if (start >= object.length) return done(416);
    done(206, { 'content-range': `bytes ${start}-${end}/${object.length}`, 'content-length': end - start + 1 }, object.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/objects/`;
  const flags = { unsafeReads: false, broken: false, refuseReads: false, chunkedFullRead: false };
  return {
    objects, counts, base, flags,
    rotate() { generation++; },
    storage: {
      async length(id) { if (flags.broken) throw new Error('storage unreachable'); return objects.get(id)?.length ?? 0; },
      async append(id, offset, data) {
        counts.relayAppends++;
        const current = objects.get(id) ?? Buffer.alloc(0);
        if (current.length === offset + data.length) return current.length;
        if (current.length !== offset) throw new RelayMediaStorageError('MEDIA_OFFSET_MISMATCH');
        objects.set(id, Buffer.concat([current, Buffer.from(data)])); return offset + data.length;
      },
      async read(id, start, end) {
        if (flags.broken) throw new Error('storage unreachable');
        counts.relayReads++; return Readable.from([objects.get(id)!.subarray(start, end + 1)]);
      },
      async remove(id) { objects.delete(id); },
      direct: {
        async append(id, offset, size, contentMd5) {
          const expiresAt = Date.now() + 60_000;
          return { method: 'POST' as const, url: `${base}${id}?position=${offset}&length=${size}&expires=${expiresAt}&sig=${sign(['append', id, String(offset), String(size), contentMd5, String(expiresAt)])}`,
            headers: { 'content-md5': contentMd5, 'content-type': 'application/octet-stream' }, expiresAt };
        },
        async read(id) {
          const expiresAt = Date.now() + 60_000;
          return { method: 'GET' as const, url: `${base}${id}?expires=${expiresAt}&sig=${sign(['read', id, String(expiresAt)])}`,
            headers: (flags.unsafeReads ? { authorization: 'Bearer stolen' } : {}) as Record<string, string>, expiresAt };
        },
      },
    } satisfies RelayMediaStorage,
  };
}

const cleanups: Array<() => Promise<unknown> | void> = [];
it('persists signed public sharing origins for paired devices and fences substituted or revoked publishers', async () => {
  const f = await fixture(), member = await f.join();
  const plain = { v: 2 as const, networkId: f.certificate.networkId, certificate: member.certificate, issuedAt: Date.now(),
    origins: [{ server: 'https://friend.example.test', networkId: 'private:friend', rootPublicKey: f.rootPublicKey, region: 'global' as const }] };
  const doc = { ...plain, signature: signature(member.identity.signingPrivateKey, sharingOriginsPayload(plain)) };
  await member.client.request('POST', '/sharing-origins', doc);
  await expect(f.client.request('GET', '/sharing-origins')).resolves.toEqual({ origins: [doc] });
  await expect(member.client.request('POST', '/sharing-origins', { ...doc, origins: [{ ...doc.origins[0], server: 'https://substitution.example.test' }] })).rejects.toThrow('INVALID_SHARING_ORIGINS');
  await f.restart();
  await expect(f.client.request('GET', '/sharing-origins')).resolves.toEqual({ origins: [doc] });
  await f.client.request('DELETE', '/devices/member');
  await expect(f.client.request('GET', '/sharing-origins')).resolves.toEqual({ origins: [] });
  await expect(member.client.request('POST', '/sharing-origins', doc)).rejects.toThrow();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});
async function fixture(extra: Partial<RelayOptions> = {}) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-test-'));
  cleanups.push(async () => {
    if (!path.resolve(dataDir).startsWith(path.join(tmpdir(), 'cindy-agent-net-test-'))) throw new Error('UNSAFE_TEST_CLEANUP');
    await rm(dataDir, { recursive: true, force: true });
  });
  const root = generateKeyPairSync('ed25519').privateKey;
  const owner = generateIdentity('owner');
  const rootPublicKey = publicBytes(root);
  const certificate = issueCertificate(root, { networkId: 'private-net', subject: extra.sharing ? 'owner-account' : 'household', identity: owner, role: 'owner' });
  const bootstrap: Bootstrap = { networkId: certificate.networkId, name: 'Private network', rootPublicKey, ownerCertificate: certificate };
  let relay: RelayHandle = await startAgentNetRelay({ dataDir, bootstrap, udpPort: 0, ...extra });
  cleanups.push(() => relay.close());
  let client = new AgentNetClient(relay.url, owner, certificate, rootPublicKey);
  const uplinks: AgentNetUplink[] = [];
  cleanups.push(() => { for (const u of uplinks) u.close(); });
  return {
    root, owner, certificate, bootstrap, dataDir, rootPublicKey, uplinks,
    get relay() { return relay; }, get client() { return client; },
    async restart() {
      await relay.close();
      relay = await startAgentNetRelay({ dataDir, udpPort: 0, ...extra });
      client = new AgentNetClient(relay.url, owner, certificate, rootPublicKey);
    },
    async join(deviceId = 'member') {
      const identity = generateIdentity(deviceId);
      const { joinCode } = await client.request<{ joinCode: string }>('POST', '/join-codes');
      const secret = randomBytes(32).toString('base64url');
      const request = createJoinRequest(identity, certificate.networkId, joinCode, deviceId, secret);
      const submitted = await submitJoin(relay.url, request);
      const approved = approveJoin(root, request, secret, certificate.subject);
      await client.request('POST', '/join-requests/' + request.requestId + '/approve', { certificate: approved });
      const polled = await pollJoin(relay.url, rootPublicKey, certificate.networkId, request.requestId, submitted.pollToken);
      expect(polled.certificate).toEqual(approved);
      return { identity, certificate: approved, client: new AgentNetClient(relay.url, identity, approved, rootPublicKey), request, submitted };
    },
  };
}
function nextPacket(uplink: AgentNetUplink): Promise<[string, Uint8Array]> {
  return new Promise((resolve) => uplink.onDatagram((source, packet) => resolve([source, packet])));
}

describe('independent V2 relay', () => {
  it('validates self-reported App labels without restricting unknown Apps or old clients', async () => {
    const f = await fixture();
    for (const app of [null, 42, {}, '', '-bad', 'bad app', 'a'.repeat(65)]) {
      const uplink = await f.client.connect(); f.uplinks.push(uplink);
      const closed = once(uplink, 'close');
      uplink.presence(false, [], { app: app as string });
      expect((await closed)[0]).toBe(1008);
      expect((await f.client.directory())[0].app).toBeUndefined();
    }
    const app = 'A'.repeat(55) + '._:@/-001';
    const uplink = await f.client.connect(); f.uplinks.push(uplink);
    uplink.presence(false, [], { platform: 'darwin', app });
    await vi.waitFor(async () => expect((await f.client.directory())[0].app).toBe(app));
    await f.restart();
    expect((await f.client.directory())[0]).toMatchObject({ online: false, app });
    const legacy = await f.client.connect(); f.uplinks.push(legacy);
    legacy.presence(false, [], { platform: 'darwin' });
    await vi.waitFor(async () => expect((await f.client.directory())[0]).toMatchObject({ online: true, platform: 'darwin', app }));
  });
  it('rejects an oversized executor directory before persisting it and preserves existing grants', async () => {
    const f = await fixture(), executors = [];
    for (let i = 0; i < 32; i++) executors.push((await f.join('executor-' + i)).certificate);
    const guest = generateIdentity('external-person'); let accepted = 0, limited = false;
    for (let i = 0; i < 128; i++) {
      const original = createDelegation(f.owner, f.certificate, { kind: 'provider-share', resourceId: 'share-' + i, guest,
        scope: { memberId: 'unit-member-' + i, memberVersion: 1, guestSubject: 'unit-guest' } });
      const plain = { ...original, executors: executors.map(certificate => ({ certificate, generation: 'generation-' + i, expiresAt: original.expiresAt })) };
      const delegation = { ...plain, signature: signature(f.owner.signingPrivateKey, delegationPayload(plain)) };
      try { await f.client.request('POST', '/grants', { delegation }); accepted++; }
      catch (error) { expect(error).toMatchObject({ status: 429, code: 'GRANT_DIRECTORY_LIMIT' }); limited = true; break; }
    }
    expect(limited).toBe(true); expect(accepted).toBeGreaterThan(0);
    const directory = await f.client.request<{ delegations: unknown[] }>('GET', '/directory');
    expect(directory.delegations).toHaveLength(accepted);
    const snapshot = await f.client.directorySnapshot();
    expect(snapshot.delegations).toHaveLength(accepted);
    expect(snapshot.devices.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(directory))).toBeLessThan(MAX_CONTROL_BYTES);
    await f.restart();
    expect((await f.client.request<{ delegations: unknown[] }>('GET', '/directory')).delegations).toHaveLength(accepted);
  });
  it.each(['shared-task', 'provider-share', 'device-share'] as const)('persists %s membership and immediately fences revoked transport credentials', async kind => {
    let at = Date.now();
    const actors = { 'Bearer unit-owner': { accountId: 'owner-account', deviceId: 'owner' },
      'Bearer unit-guest': { accountId: 'guest-account', deviceId: 'external-visitor' } };
    let identityNetwork = '';
    const f = await fixture({ now: () => at++, sharing: {
      async authenticate(req) { const actor = actors[req.headers.authorization as keyof typeof actors];
        if (!actor) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected'); return { ...actor, networkId: identityNetwork }; },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify(card) { if (card !== 'unit-verified-card') throw new AppError('PROVIDER_SHARE_IDENTITY_INVALID', 400, 'Invalid fixture card');
          return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    const visitor = generateIdentity('external-visitor');
    identityNetwork = f.certificate.networkId;
    const call = async (path: string, method: string, input: unknown, owner = false, proof = owner, applicant = false) => {
      const target = API + '/sharing' + path, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(f.relay.url + target, { method, headers: {
        authorization: owner ? 'Bearer unit-owner' : 'Bearer unit-guest', ...(body ? { 'content-type': 'application/json' } : {}),
        ...(proof ? { 'x-agent-net-authorization': f.client.header(method, target, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(visitor, method, target, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await call('/shared-tasks', 'POST', { sessionId: 'private-task', title: 'Private task' }, true, false)).status).toBe(401);
    let resourceId: string, memberId: string;
    if (kind === 'shared-task') {
      const created = await call('/shared-tasks', 'POST', { sessionId: 'private-task', title: 'Private task' }, true);
      expect(created.status).toBe(200); resourceId = created.body.sharedTaskId;
      const invite = await call('/shared-tasks/' + resourceId + '/invites', 'POST', {}, true);
      const joined = await call('/shared-tasks/join', 'POST', { invitation: invite.body.invitation, displayName: 'Unit guest' });
      expect(joined.body.status).toBe('joined'); memberId = joined.body.memberId;
    } else if (kind === 'device-share') {
      expect((await call('/device-shares', 'POST', { deviceName: 'Host' }, true, false)).status).toBe(401);
      const created = await call('/device-shares', 'POST', { deviceName: 'Host' }, true);
      expect(created.status).toBe(200);
      resourceId = created.body.shareId;
      const input = { invitation: created.body.invitation };
      expect((await call('/device-shares/join', 'POST', input, true)).status).toBe(404);
      const attempts = await Promise.all([call('/device-shares/join', 'POST', input), call('/device-shares/join', 'POST', input)]);
      expect(attempts.map(a => a.status).sort()).toEqual([200, 404]);
      const joined = attempts.find(a => a.status === 200)!.body;
      expect(joined).toMatchObject({ shareId: resourceId, hostDeviceId: 'owner', guestSubject: 'guest-account', memberVersion: 1 });
      memberId = joined.memberId;
      expect((await call('/device-shares', 'GET', undefined, true)).body).toEqual({ shares: [joined] });
      expect((await call('/device-shares/received', 'GET', undefined)).body).toEqual({ shares: [joined] });
      expect((await call('/device-shares/' + resourceId + '/revoke', 'POST', {})).status).toBe(401);
      expect((await call('/device-shares/received', 'GET', undefined, true)).body).toEqual({ shares: [] });
    } else {
      const revokedLink = await call('/provider-shares/links', 'POST', { providerId: 'unit-provider', providerLabel: 'Provider',
        deviceName: 'Host', identityCard: 'unit-verified-card' }, true);
      expect(revokedLink.status).toBe(200);
      const revoked = await call('/provider-shares/links/' + revokedLink.body.linkId + '/revoke', 'POST', {}, true);
      expect(revoked.status).toBe(200); expect(revoked.body).toEqual({ linkId: revokedLink.body.linkId, status: 'withdrawn' });
      const blocked = await call('/provider-shares/requests', 'POST', { invitation: revokedLink.body.invitation, identityCard: 'unit-verified-card' });
      expect(blocked.status).toBe(409);

      const link = await call('/provider-shares/links', 'POST', { providerId: 'unit-provider', providerLabel: 'Provider',
        deviceName: 'Host', identityCard: 'unit-verified-card' }, true);
      expect(link.status).toBe(200); resourceId = link.body.shareId;
      const request = await call('/provider-shares/requests', 'POST', { invitation: link.body.invitation, identityCard: 'unit-verified-card' });
      expect(request.status).toBe(200); expect(request.body.status).toBe('approved');
      expect(request.body.shareId).toBe(resourceId); memberId = request.body.memberId;
      const approved = await call('/provider-shares/requests/' + request.body.requestId + '/approve', 'POST', {}, true);
      expect(approved.status).toBe(200); expect(approved.body).toEqual({ shareId: resourceId, memberId });
    }
    const csr = { kind, resourceId, memberId, signingKey: visitor.signingKey, transportKey: visitor.transportKey };
    identityNetwork = 'private:another-network';
    expect((await call('/transport', 'POST', csr, false, false, true)).status).toBe(404);
    expect((await call('/shared-tasks', 'POST', { sessionId: 'other-scope', title: 'Other scope' }, true)).status).toBe(403);
    identityNetwork = f.certificate.networkId;
    expect((await call('/transport', 'POST', csr)).status).toBe(403);
    const submitted = await call('/transport', 'POST', csr, false, false, true);
    expect(submitted.body.status).toBe('pending');
    const directory = await f.client.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
    const requested = directory.delegationRequests[0];
    expect(requested).toMatchObject({ kind, resourceId, scope: { memberId, guestSubject: 'guest-account' } });
    const hostUplink = await f.client.connect(); f.uplinks.push(hostUplink);
    expect(hostUplink.delegationRequests).toEqual([requested]);
    const delegation = await f.client.acceptDelegationRequest(requested, () => undefined);
    expect((await call('/transport/status', 'POST', { id: requested.id, signingKey: visitor.signingKey, transportKey: visitor.transportKey }, false, false, true)).body)
      .toMatchObject({ status: 'ready', delegation: { signature: delegation.signature } });
    const guest = new AgentNetClient(f.relay.url, visitor, f.certificate, f.rootPublicKey, delegation);
    const uplink = await guest.connect(); f.uplinks.push(uplink);
    const closed = once(uplink, 'close');
    const revoked = kind === 'shared-task' ? await call('/shared-tasks/' + resourceId + '/members/' + memberId + '/remove', 'POST', {}, true)
      : kind === 'device-share' ? await call('/device-shares/' + resourceId + '/revoke', 'POST', {}, true)
      : await call('/provider-shares/members/' + memberId + '/pause', 'POST', {}, true);
    expect(revoked.status).toBe(200); expect(await closed).toEqual([4410, expect.any(String), undefined]);
    await expect(guest.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
    expect((await f.client.directory()).some(view => view.certificate.deviceId === 'owner')).toBe(true);
    await f.restart();
    const rows = kind === 'device-share' ? await call('/device-shares/received', 'GET', undefined)
      : kind === 'shared-task' ? await call('/shared-tasks/' + resourceId, 'GET', undefined, true)
      : await call('/provider-shares/received', 'GET', undefined);
    expect(rows.status).toBe(200);
    if (kind === 'shared-task') expect(rows.body.guests).toHaveLength(0);
    else if (kind === 'device-share') expect(rows.body.shares).toEqual([]);
    else expect(rows.body.shares[0].status).toBe('paused');
    await expect(f.client.request('POST', '/grants', { delegation })).rejects.toMatchObject({ code: 'GRANT_INVALID' });
  });
  it('lets another computer of the guest account find and connect a provider share without any network identity', async () => {
    const networkActors = { 'Bearer unit-owner': { accountId: 'owner-account', deviceId: 'owner' },
      'Bearer accepting-computer': { accountId: 'guest-account', deviceId: 'accepting-computer' },
      'Bearer second-computer': { accountId: 'guest-account', deviceId: 'second-computer' } };
    const accountActors = { 'AgentNetAccount second-computer': { accountId: 'guest-account', deviceId: 'second-computer' },
      'AgentNetAccount stranger': { accountId: 'stranger-account', deviceId: 'stranger-computer' } };
    let identityNetwork = '';
    const f = await fixture({ sharing: {
      async authenticate(req) { const actor = networkActors[req.headers.authorization as keyof typeof networkActors];
        if (!actor) throw new AppError('AUTH_REQUIRED', 401, 'Unit network auth rejected'); return { ...actor, networkId: identityNetwork }; },
      async authenticateAccount(req) { const actor = accountActors[req.headers.authorization as keyof typeof accountActors];
        if (!actor) throw new AppError('AUTH_REQUIRED', 401, 'Unit account auth rejected'); return actor; },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify(card) { if (card !== 'unit-verified-card') throw new AppError('PROVIDER_SHARE_IDENTITY_INVALID', 400, 'Invalid fixture card');
          return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    identityNetwork = f.certificate.networkId;
    const second = generateIdentity('second-computer');
    const call = async (path: string, method: string, input: unknown, authorization: string, proof = false, applicant?: Identity) => {
      const target = API + '/sharing' + path, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(f.relay.url + target, { method, headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}),
        ...(proof ? { 'x-agent-net-authorization': f.client.header(method, target, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(applicant, method, target, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const memberships = (authorization = 'AgentNetAccount second-computer') => call('/provider-shares/memberships', 'GET', undefined, authorization);
    const info = await fetch(f.relay.url + API + '/info').then(response => response.json()) as { features: string[] };
    expect(info.features).toContain(PROVIDER_SHARE_MEMBERSHIPS_FEATURE);
    expect(await memberships()).toEqual({ status: 200, body: { memberships: [] } });
    const link = await call('/provider-shares/links', 'POST', { providerId: 'unit-provider', providerLabel: 'Provider',
      deviceName: 'Host', identityCard: 'unit-verified-card' }, 'Bearer unit-owner', true);
    const request = await call('/provider-shares/requests', 'POST', { invitation: link.body.invitation, identityCard: 'unit-verified-card' }, 'Bearer accepting-computer');
    const approved = await call('/provider-shares/requests/' + request.body.requestId + '/approve', 'POST', {}, 'Bearer unit-owner', true);
    expect(approved.status).toBe(200);
    const shareId: string = link.body.shareId, memberId: string = approved.body.memberId;

    const found = await memberships();
    expect(found).toEqual({ status: 200, body: { memberships: [{ shareId, networkId: f.certificate.networkId, rootPublicKey: f.rootPublicKey }] } });
    expect(providerShareMembershipsValid(found.body)).toBe(true);
    expect((await memberships('AgentNetAccount stranger')).body).toEqual({ memberships: [] });
    expect((await memberships('Bearer second-computer')).status).toBe(401);
    expect((await call('/provider-shares/received', 'GET', undefined, 'AgentNetAccount second-computer')).status).toBe(401);
    expect((await call('/provider-shares/memberships', 'POST', {}, 'AgentNetAccount second-computer')).status).toBe(404);

    identityNetwork = found.body.memberships[0].networkId;
    const received = await call('/provider-shares/received', 'GET', undefined, 'Bearer second-computer');
    expect(received.body.shares).toMatchObject([{ shareId, memberId, status: 'active' }]);
    const transport = await call('/transport', 'POST', { kind: 'provider-share', resourceId: shareId, memberId,
      signingKey: second.signingKey, transportKey: second.transportKey }, 'Bearer second-computer', false, second);
    expect(transport.body).toMatchObject({ status: 'pending', networkId: f.certificate.networkId });
    const directory = await f.client.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
    expect(directory.delegationRequests).toMatchObject([{ resourceId: shareId, guestDeviceId: 'second-computer', scope: { memberId, guestSubject: 'guest-account' } }]);

    expect((await call('/provider-shares/members/' + memberId + '/pause', 'POST', {}, 'Bearer unit-owner', true)).status).toBe(200);
    expect((await memberships()).body.memberships).toHaveLength(1);
    expect((await call('/provider-shares/members/' + memberId + '/remove', 'POST', {}, 'Bearer unit-owner', true)).status).toBe(200);
    expect((await memberships()).body).toEqual({ memberships: [] });
  });
  it('fences linked Device Link provider shares: native IDs, other accounts, the private book, restarts and waiting guests', async () => {
    const actor = (token: string) => token === 'Bearer unit-owner' ? { accountId: 'owner-account', deviceId: 'owner' }
      : token === 'Bearer other-owner' ? { accountId: 'other-account', deviceId: 'owner' }
      : token === 'Bearer impostor' ? { accountId: 'impostor-account', deviceId: 'guest-device-0' }
      : token === 'Bearer second-host' ? { accountId: 'owner-account', deviceId: 'second' }
      : /^Bearer guest-\d+$/.test(token) ? { accountId: 'guest-account', deviceId: 'guest-device-' + token.slice(13) } : null;
    const clock = Date.now();
    const f = await fixture({ now: () => clock, sharing: {
      async authenticate(req) { const found = actor(String(req.headers.authorization));
        if (!found) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected'); return { ...found, networkId: f.certificate.networkId }; },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify() { return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    const guests = new Map<string, Identity>();
    const call = async (target: string, method: string, input: unknown, token = 'Bearer unit-owner',
      proof: boolean | AgentNetClient = token === 'Bearer unit-owner', applicant?: Identity) => {
      const resource = API + target, body = input === undefined ? '' : JSON.stringify(input);
      const signer = proof === true ? f.client : proof || null;
      const response = await fetch(f.relay.url + resource, { method, headers: { authorization: token, ...(body ? { 'content-type': 'application/json' } : {}),
        ...(signer ? { 'x-agent-net-authorization': signer.header(method, resource, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(applicant, method, resource, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    const ask = (n: number, resourceId = 'v1-share', fresh = false) => {
      const identity = !fresh && guests.get(String(n)) || generateIdentity('guest-device-' + n); guests.set(String(n), identity);
      return call('/sharing/transport', 'POST', { kind: 'provider-share', resourceId, memberId: 'v1-member-' + n,
        signingKey: identity.signingKey, transportKey: identity.transportKey }, 'Bearer guest-' + n, false, identity);
    };
    expect((await call('/info', 'GET', undefined)).body.features).toContain('linked-provider-shares-v1');
    expect((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share' }, 'Bearer unit-owner', false)).status).toBe(401);
    expect((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share' })).body).toEqual({ shareId: 'v1-share', linked: true });
    const native = await call('/sharing/provider-shares/links', 'POST', { providerId: 'unit-provider', providerLabel: 'Provider',
      deviceName: 'Host', identityCard: 'unit-verified-card' });
    expect(native.status).toBe(200);
    expect(await call('/sharing/provider-shares/linked', 'POST', { shareId: native.body.shareId }))
      .toMatchObject({ status: 409, body: { error: { code: 'PROVIDER_SHARE_LINK_CONFLICT' } } });
    expect([403, 409]).toContain((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share' }, 'Bearer other-owner', true)).status);
    const foreignRemove = await call('/sharing/provider-shares/linked/v1-share/remove', 'POST', {}, 'Bearer other-owner', true);
    expect(foreignRemove.status === 403 || foreignRemove.body.removed === false).toBe(true);
    const privateTarget = API + '/private-sharing/provider-shares/linked', privateBody = JSON.stringify({ shareId: 'v1-share' });
    expect((await fetch(f.relay.url + privateTarget, { method: 'POST', headers: { 'content-type': 'application/json',
      'x-agent-net-authorization': f.client.header('POST', privateTarget, privateBody) }, body: privateBody })).status).toBe(404);
    await f.restart();
    const first = await ask(0);
    expect(first.body).toMatchObject({ status: 'pending' });
    const directory = await f.client.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
    expect(directory.delegationRequests).toEqual([expect.objectContaining({ kind: 'provider-share', resourceId: 'v1-share', hostDeviceId: 'owner',
      guestDeviceId: 'guest-device-0', scope: { memberId: 'v1-member-0', guestSubject: 'guest-account', memberVersion: expect.any(Number) } })]);
    expect((await ask(0)).body.id).toBe(first.body.id);
    const delegation = await f.client.acceptDelegationRequest(directory.delegationRequests[0], () => undefined);
    const signed = new AgentNetClient(f.relay.url, guests.get('0')!, f.certificate, f.rootPublicKey, delegation);
    await expect(signed.directory()).resolves.toBeDefined();
    const impostor = generateIdentity('guest-device-0');
    expect((await call('/sharing/transport', 'POST', { kind: 'provider-share', resourceId: 'v1-share', memberId: 'v1-member-0',
      signingKey: impostor.signingKey, transportKey: impostor.transportKey }, 'Bearer impostor', false, impostor)).body).toMatchObject({ status: 'pending' });
    await expect(signed.directory()).resolves.toBeDefined();
    expect((await ask(1)).status).toBe(200);
    expect((await ask(0)).status).toBe(200);
    expect((await ask(1)).status).toBe(200);
    expect((await call('/sharing/provider-shares/linked/v1-share/remove', 'POST', {})).body).toEqual({ removed: true });
    await expect(signed.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
    expect((await ask(0)).status).toBe(404);
    expect((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share' })).status).toBe(200);
    await expect(signed.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
    const again = await ask(0);
    expect(again.body.id).not.toBe(first.body.id);
    expect((await ask(70)).status).toBe(200);
    const second = await f.join('second');
    expect((await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-share' }, 'Bearer second-host', second.client)).status).toBe(200);
    const moved = await ask(0);
    expect(moved.body.id).not.toBe(again.body.id);
    const handed = (await second.client.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory'))
      .delegationRequests.find(request => request.id === moved.body.id)!;
    expect(handed).toMatchObject({ hostDeviceId: 'second', guestDeviceId: 'guest-device-0' });
    await expect(second.client.acceptDelegationRequest(handed, () => undefined)).resolves.toMatchObject({ hostDeviceId: 'second' });
  });
  it('isolates linked Device Link provider shares per network so a guest squatting a share ID cannot block the real host', async () => {
    const root = generateKeyPairSync('ed25519').privateKey, rootPublicKey = publicBytes(root);
    const guestHostId = generateIdentity('guest-pc'), realHostId = generateIdentity('host-pc');
    const guestCert = issueCertificate(root, { networkId: 'account:guest', subject: 'guest-account', identity: guestHostId, role: 'owner' });
    const hostCert = issueCertificate(root, { networkId: 'account:host', subject: 'host-account', identity: realHostId, role: 'owner' });
    const actors: Record<string, { accountId: string; deviceId: string; networkId: string }> = {
      'Bearer squatter': { accountId: 'guest-account', deviceId: 'guest-pc', networkId: 'account:guest' },
      'Bearer squatter-on-host': { accountId: 'guest-account', deviceId: 'guest-pc', networkId: 'account:host' },
      'Bearer real-host': { accountId: 'host-account', deviceId: 'host-pc', networkId: 'account:host' },
      'Bearer approved-guest': { accountId: 'guest-account', deviceId: 'guest-laptop', networkId: 'account:host' },
    };
    const f = await fixture({ mode: 'official', bootstrap: undefined, enroll: async (req) => {
      const c = req.headers['x-test-device'] === 'host-pc' ? hostCert : guestCert;
      return { certificate: c, rootPublicKey, networkId: c.networkId, name: 'Account network', deviceName: c.deviceId };
    }, sharing: {
      async authenticate(req) {
        const found = actors[String(req.headers.authorization)];
        if (!found) throw new AppError('UNAUTHORIZED', 401, 'Unit auth rejected');
        return found;
      },
      providers: { hostCapability: 'provider-share-v1', identityCards: {
        async verify() { return { displayName: 'Unit verified person', avatarUrl: null, region: 'global' as const }; },
        async inspect() { throw new Error('No cross-region fixture'); },
      } },
    } });
    for (const device of ['guest-pc', 'host-pc']) {
      expect((await fetch(f.relay.url + API + '/enroll', { method: 'POST', headers: { 'x-test-device': device }, body: '{}' })).status).toBe(200);
    }
    const squatterClient = new AgentNetClient(f.relay.url, guestHostId, guestCert, rootPublicKey);
    const hostClient = new AgentNetClient(f.relay.url, realHostId, hostCert, rootPublicKey);
    const call = async (target: string, method: string, input: unknown, token: string, signer?: AgentNetClient, applicant?: Identity) => {
      const resource = API + target, body = input === undefined ? '' : JSON.stringify(input);
      const response = await fetch(f.relay.url + resource, { method, headers: {
        authorization: token, ...(body ? { 'content-type': 'application/json' } : {}),
        ...(signer ? { 'x-agent-net-authorization': signer.header(method, resource, body) } : {}),
        ...(applicant ? { 'x-agent-net-applicant': Buffer.from(JSON.stringify(createRequestProof(applicant, method, resource, body))).toString('base64url') } : {}),
      }, ...(body ? { body } : {}) });
      return { status: response.status, body: await response.json() as any };
    };
    expect(await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-shared' }, 'Bearer squatter', squatterClient))
      .toEqual({ status: 200, body: { shareId: 'v1-shared', linked: true } });
    expect(await call('/sharing/provider-shares/linked', 'POST', { shareId: 'v1-shared' }, 'Bearer real-host', hostClient))
      .toEqual({ status: 200, body: { shareId: 'v1-shared', linked: true } });
    const visitor = generateIdentity('guest-laptop');
    expect((await call('/sharing/transport', 'POST', { kind: 'provider-share', resourceId: 'v1-shared', memberId: 'v1-member-1',
      signingKey: visitor.signingKey, transportKey: visitor.transportKey }, 'Bearer approved-guest', undefined, visitor)).body)
      .toMatchObject({ status: 'pending', networkId: 'account:host' });
    const squatterDir = await squatterClient.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
    expect(squatterDir.delegationRequests).toEqual([]);
    const hostDir = await hostClient.request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
    expect(hostDir.delegationRequests).toEqual([expect.objectContaining({ resourceId: 'v1-shared', networkId: 'account:host', hostDeviceId: 'host-pc' })]);
    const delegation = await hostClient.acceptDelegationRequest(hostDir.delegationRequests[0], () => undefined);
    const signed = new AgentNetClient(f.relay.url, visitor, hostCert, rootPublicKey, delegation);
    await expect(signed.directory()).resolves.toBeDefined();
    await f.restart();
    const signedAfterRestart = new AgentNetClient(f.relay.url, visitor, hostCert, rootPublicKey, delegation);
    await expect(signedAfterRestart.directory()).resolves.toBeDefined();
    expect((await call('/sharing/provider-shares/linked/v1-shared/remove', 'POST', {}, 'Bearer squatter', squatterClient)).body)
      .toEqual({ removed: true });
    expect((await call('/sharing/provider-shares/linked/v1-shared/remove', 'POST', {}, 'Bearer squatter-on-host', squatterClient)).status)
      .toBe(403);
    await expect(signedAfterRestart.directory()).resolves.toBeDefined();
    expect((await call('/sharing/provider-shares/linked/v1-shared/remove', 'POST', {}, 'Bearer real-host', hostClient)).body)
      .toEqual({ removed: true });
    await expect(signedAfterRestart.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
  });
  it('drops in-flight datagrams for a removed member without disconnecting healthy peers on the same uplink', async () => {
    const f = await fixture(), removed = await f.join('removed'), healthy = await f.join('healthy');
    const a = await f.client.connect(), c = await healthy.client.connect(); f.uplinks.push(a, c);
    await f.client.request('DELETE', '/devices/' + removed.identity.deviceId);
    const packet = randomBytes(96), received = nextPacket(c);
    a.send(removed.identity.deviceId, packet); a.send(healthy.identity.deviceId, packet);
    expect(await received).toEqual(['owner', packet]);
  });
  it('requires a fresh owner approval to replace a member and invalidates the earlier identity', async () => {
    const f = await fixture(); const old = await f.join('replaceable');
    await f.client.request('DELETE', '/devices/replaceable');
    await expect(old.client.directory()).rejects.toMatchObject({ status: 401 });
    const replacement = await f.join('replaceable');
    expect((await replacement.client.directory()).some((d) => d.certificate.deviceId === 'replaceable')).toBe(true);
    await expect(old.client.directory()).rejects.toMatchObject({ status: 401 });
  });
  it('drains an accepted notification before shutdown completes and makes close idempotent', async () => {
    let release!: () => void, started!: () => void, delivered = false;
    const pendingDelivery = new Promise<void>((resolve) => { release = resolve; });
    const deliveryStarted = new Promise<void>((resolve) => { started = resolve; });
    const f = await fixture({ notify: async () => { started(); await pendingDelivery; delivered = true; } });
    const m = await f.join();
    await m.client.request('PUT', '/push-token', { provider: 'bridge', token: 'test-token', appVariant: 'global', apnsEnv: null });
    const notify = f.client.request('POST', '/notify', { to: 'member', ciphertext: 'test-ciphertext' }).catch(() => undefined);
    await deliveryStarted;
    let finished = false;
    const close = f.relay.close(); close.then(() => { finished = true; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);
    } finally { release(); await close; await notify; }
    expect(delivered).toBe(true); expect(f.relay.close()).toBe(close);
  });
  it('isolates account networks and allows removing an old owner device while retaining an active owner', async () => {
    const root = generateKeyPairSync('ed25519').privateKey;
    const first = generateIdentity('first'), second = generateIdentity('second'), other = generateIdentity('other');
    const certificate = (identity: Identity, networkId: string) => issueCertificate(root, { networkId, subject: networkId, identity, role: 'owner' });
    const certificates = [certificate(first, 'account:first'), certificate(second, 'account:first'), certificate(other, 'account:other')];
    const f = await fixture({ mode: 'official', bootstrap: undefined, enroll: async (req) => {
      const index = Number(req.headers['x-test-account']);
      const c = certificates[index];
      return { certificate: c, rootPublicKey: publicBytes(root), networkId: c.networkId, name: 'Account network', deviceName: c.deviceId };
    } });
    for (let i = 0; i < certificates.length; i++) {
      expect((await fetch(f.relay.url + API + '/enroll', { method: 'POST', headers: { 'x-test-account': String(i) }, body: '{}' })).status).toBe(200);
    }
    const a = new AgentNetClient(f.relay.url, first, certificates[0], publicBytes(root));
    const b = new AgentNetClient(f.relay.url, other, certificates[2], publicBytes(root));
    expect((await a.directory()).map((d) => d.certificate.deviceId)).toEqual(['first', 'second']);
    expect((await b.directory()).map((d) => d.certificate.deviceId)).toEqual(['other']);
    await expect(a.request('POST', '/media', { recipient: 'other', size: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await a.request('DELETE', '/devices/second');
    await expect(a.request('DELETE', '/devices/first')).rejects.toMatchObject({ code: 'OWNER_CANNOT_BE_REMOVED' });
  });
  it('lets a removed device rejoin only when it asks to and keeps its certificate from before the removal void', async () => {
    const root = generateKeyPairSync('ed25519').privateKey, rootPublicKey = publicBytes(root);
    const identities: Record<string, Identity> = { first: generateIdentity('first'), phone: generateIdentity('phone') };
    let signedAt: number | undefined;
    const f = await fixture({ mode: 'official', bootstrap: undefined, enroll: async (req) => {
      const identity = identities[String(req.headers['x-test-device'])];
      const issueWithSerial = (serial?: string) => issueCertificate(root, { networkId: 'account:one', subject: 'account:one', identity, role: 'owner', now: signedAt, serial });
      const certificate = issueWithSerial();
      return { certificate, rootPublicKey, networkId: certificate.networkId, name: 'Account network', deviceName: identity.deviceId, issueWithSerial };
    } });
    const enroll = async (device: string, body: Record<string, unknown> = {}) => {
      const response = await fetch(f.relay.url + API + '/enroll', { method: 'POST', headers: { 'x-test-device': device }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as { certificate: ReturnType<typeof issueCertificate>; error?: { code: string } } };
    };
    const first = new AgentNetClient(f.relay.url, identities.first, (await enroll('first')).body.certificate, rootPublicKey);
    const beforeCertificate = (await enroll('phone')).body.certificate;
    const before = new AgentNetClient(f.relay.url, identities.phone, beforeCertificate, rootPublicKey);
    await first.request('PATCH', '/devices/phone', { name: 'My phone' });
    await first.request('DELETE', '/devices/phone');
    await expect(before.directory()).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
    expect(await enroll('phone')).toMatchObject({ status: 403, body: { error: { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' } } });
    expect((await first.directory()).map((d) => d.certificate.deviceId)).toEqual(['first']);
    signedAt = beforeCertificate.issuedAt - 1;
    expect(await enroll('phone', { rejoin: true })).toMatchObject({ status: 409, body: { error: { code: 'CERTIFICATE_NOT_NEWER' } } });
    await expect(before.directory()).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
    signedAt = undefined;

    await new Promise((resolve) => setTimeout(resolve, 5));
    const rejoined = await enroll('phone', { rejoin: true });
    expect(rejoined.status).toBe(200);
    const after = new AgentNetClient(f.relay.url, identities.phone, rejoined.body.certificate, rootPublicKey);
    expect((await after.directory()).map((d) => d.certificate.deviceId).sort()).toEqual(['first', 'phone']);
    expect((await first.directory()).find((d) => d.certificate.deviceId === 'phone')?.name).toBe('My phone');
    await expect(before.directory()).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
    identities.first = generateIdentity('first');
    expect(await enroll('first', { rejoin: true })).toMatchObject({ status: 403, body: { error: { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' } } });
  });
  it('admits another account into an isolated network only after relay-owner approval and revokes it', async () => {
    const f = await fixture(), m = await f.join();
    expect((await (await fetch(f.relay.url + API + '/info')).json()).features).toContain('tenants-v1');
    await expect(m.client.request('POST', '/tenant-invites')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const guestRoot = generateKeyPairSync('ed25519').privateKey, guestRootKey = publicBytes(guestRoot);
    const guest = generateIdentity('guest-pc'), networkId = 'private:' + randomUUID(), secret = randomBytes(32).toString('base64url');
    const ask = async (requestNetwork = networkId) => {
      const { inviteCode } = await f.client.request<{ inviteCode: string }>('POST', '/tenant-invites');
      const request = createTenantJoinRequest({ root: guestRoot, identity: guest, networkId: requestNetwork, subject: 'owner:guest', name: 'Bob',
        accountName: 'Bob', deviceName: 'Bob PC', inviteCode, pairingSecret: secret });
      return { request, submitted: await submitTenantJoin(f.relay.url, request) };
    };
    const rejected = await ask('private:' + randomUUID());
    await f.client.request('POST', '/tenant-requests/' + rejected.request.requestId + '/reject');
    expect(await pollTenantJoin(f.relay.url, rejected.request.requestId, rejected.submitted.pollToken)).toEqual({ status: 'rejected' });
    const { request, submitted } = await ask();
    await expect(submitTenantJoin(f.relay.url, { ...request, requestId: randomUUID() })).rejects.toMatchObject({ code: 'TENANT_INVITE_INVALID' });
    expect(await pollTenantJoin(f.relay.url, request.requestId, submitted.pollToken)).toEqual({ status: 'pending' });
    const pending = (await f.client.request<{ requests: { request: typeof request }[] }>('GET', '/tenant-requests')).requests;
    expect(pending.map(p => p.request.requestId)).toEqual([request.requestId]);
    expect(verifyTenantPairingProof(pending[0].request, secret)).toBe(true);
    expect(verifyTenantPairingProof(pending[0].request, randomBytes(32).toString('base64url'))).toBe(false);
    expect(tenantVerifyCode(pending[0].request)).toBe(tenantVerifyCode(request));
    const guestClient = new AgentNetClient(f.relay.url, guest, request.bootstrap.ownerCertificate, guestRootKey);
    await expect(guestClient.directory()).rejects.toMatchObject({ code: 'NETWORK_UNKNOWN' });
    await expect(m.client.request('POST', '/tenant-requests/' + request.requestId + '/approve')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await f.client.request('POST', '/tenant-requests/' + request.requestId + '/approve');
    expect(await pollTenantJoin(f.relay.url, request.requestId, submitted.pollToken)).toEqual({ status: 'approved' });
    const phone = generateIdentity('guest-phone'), phoneSecret = randomBytes(32).toString('base64url');
    const { joinCode } = await guestClient.request<{ joinCode: string }>('POST', '/join-codes');
    const phoneRequest = createJoinRequest(phone, networkId, joinCode, 'guest-phone', phoneSecret);
    const phoneSubmitted = await submitJoin(f.relay.url, phoneRequest);
    const phoneCertificate = approveJoin(guestRoot, phoneRequest, phoneSecret, 'owner:guest');
    await guestClient.request('POST', '/join-requests/' + phoneRequest.requestId + '/approve', { certificate: phoneCertificate });
    expect((await pollJoin(f.relay.url, guestRootKey, networkId, phoneRequest.requestId, phoneSubmitted.pollToken)).certificate).toEqual(phoneCertificate);
    await expect(guestClient.request('POST', '/tenant-invites')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(guestClient.request('GET', '/tenants')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await guestClient.directory()).map(d => d.certificate.deviceId)).toEqual(['guest-pc', 'guest-phone']);
    expect((await f.client.directory()).map(d => d.certificate.deviceId)).toEqual(['owner', 'member']);
    await expect(guestClient.request('POST', '/media', { recipient: 'member', size: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.client.request('POST', '/media', { recipient: 'guest-pc', size: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const file = path.join(f.dataDir, 'agent-net-state.json');
    await f.relay.close();
    const saved = JSON.parse(await readFile(file, 'utf8')); delete saved.primaryNetworkId;
    const linkedRow = (shareId: string, network: string) => ({ shareId, networkId: network, hostDeviceId: 'host', ownerAccountId: 'account', linkedAt: 1, generation: 1 });
    saved.sharing = { version: 1, tasks: [], invitations: [], shares: [], links: [], requests: [], credentials: [], bindings: [],
      ...saved.sharing, linkedShares: [linkedRow('tenant-share', networkId), linkedRow('owner-share', f.certificate.networkId)] };
    await writeFile(file, JSON.stringify(saved));
    await f.restart();
    expect((await f.client.request<{ tenants: unknown[] }>('GET', '/tenants')).tenants).toEqual([
      expect.objectContaining({ networkId, accountName: 'Bob', devices: 2 })]);
    const revived = new AgentNetClient(f.relay.url, guest, request.bootstrap.ownerCertificate, guestRootKey);
    const createPrivateTask = async (client: AgentNetClient) => {
      const target = API + '/private-sharing/shared-tasks';
      const body = JSON.stringify({ sessionId: 'tenant-task', title: 'Tenant task' });
      const response = await fetch(f.relay.url + target, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-agent-net-authorization': client.header('POST', target, body),
      }, body });
      expect(response.status).toBe(200);
      return (await response.json() as { sharedTaskId: string }).sharedTaskId;
    };
    const retainedTask = await createPrivateTask(f.client);
    await createPrivateTask(revived);
    const uplink = await revived.connect(); f.uplinks.push(uplink);
    const closed = once(uplink, 'close');
    await f.client.request('DELETE', '/tenants/' + encodeURIComponent(networkId));
    expect(await closed).toEqual([4410, expect.any(String), undefined]);
    expect(JSON.parse(await readFile(file, 'utf8')).privateSharing).toMatchObject({
      tasks: [{ sharedTaskId: retainedTask }], bindings: [{ networkId: f.certificate.networkId }],
    });
    expect(JSON.parse(await readFile(file, 'utf8')).sharing.linkedShares).toEqual([expect.objectContaining({ shareId: 'owner-share' })]);
    await expect(revived.directory()).rejects.toMatchObject({ code: 'NETWORK_UNKNOWN' });
    expect((await f.client.request<{ tenants: unknown[] }>('GET', '/tenants')).tenants).toEqual([]);
    await expect(f.client.request('DELETE', '/tenants/' + encodeURIComponent(f.certificate.networkId))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('pairs through owner approval, pins identities, rejects replays and never contacts an official service', async () => {
    const realFetch = globalThis.fetch;
    const hosts: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input)); hosts.push(url.hostname);
      if (!['127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('OFFICIAL_NETWORK_DISABLED');
      return realFetch(input, init);
    });
    const f = await fixture();
    const m = await f.join();
    expect((await m.client.directory()).map((d) => d.certificate.deviceId)).toEqual(['owner', 'member']);
    const signedPath = API + '/directory';
    const header = authorization(m.identity, m.certificate, 'GET', signedPath);
    expect((await fetch(f.relay.url + signedPath, { headers: { authorization: header } })).status).toBe(200);
    const replay = await fetch(f.relay.url + signedPath, { headers: { authorization: header } });
    expect(replay.status).toBe(401);
    expect(await replay.json()).toMatchObject({ error: { code: 'REQUEST_REPLAYED' } });
    await expect(m.client.request('POST', '/join-codes')).rejects.toMatchObject({ code: 'OWNER_REQUIRED' });
    await expect(pollJoin(f.relay.url, f.rootPublicKey, 'private-net', m.request.requestId, 'wrong')).rejects.toMatchObject({ code: 'POLL_TOKEN_INVALID' });
    const forged = { ...m.certificate, signingKey: f.owner.signingKey };
    const forgedHeader = authorization(f.owner, forged, 'GET', signedPath);
    expect((await fetch(f.relay.url + signedPath, { headers: { authorization: forgedHeader } })).status).toBe(401);
    const state = await readFile(path.join(f.dataDir, 'agent-net-state.json'), 'utf8');
    expect(state).not.toContain('PRIVATE KEY'); expect(state).not.toContain('signingPrivateKey');
    const renamePath = API + '/devices/member', validBody = '{"name":"�"}';
    const signedRename = authorization(m.identity, m.certificate, 'PATCH', renamePath, validBody);
    const invalidUtf8 = Buffer.concat([Buffer.from('{"name":"'), Buffer.from([255]), Buffer.from('"}')]);
    expect((await fetch(f.relay.url + renamePath, { method: 'PATCH', headers: { authorization: signedRename }, body: invalidUtf8 })).status).toBe(401);
    expect(hosts.length).toBeGreaterThan(8); expect(new Set(hosts)).toEqual(new Set(['127.0.0.1']));
  });

  it('forwards opaque datagrams with authenticated source, supports presence and recovers after restart', async () => {
    const f = await fixture();
    const m = await f.join();
    const a = await f.client.connect(); const b = await m.client.connect(); f.uplinks.push(a, b);
    const received = nextPacket(b);
    const opaque = randomBytes(1200);
    a.send('member', opaque);
    expect(await received).toEqual(['owner', opaque]);
    a.presence(false, [], { platform: 'win32', deviceName: 'My workstation' });
    b.presence(true, ['remote-control', 'files', 'tasks'], { platform: 'ios', app: 'cindy-friend', appVersion: 'unit', busy: true, deviceName: 'My phone' });
    await vi.waitFor(async () => expect((await f.client.directory()).find((d) => d.certificate.deviceId === 'member')).toMatchObject({
      online: true, remoteControlEnabled: true, platform: 'ios', app: 'cindy-friend', appVersion: 'unit', busy: true }));
    b.close();
    await vi.waitFor(async () => expect((await f.client.directory()).find(d => d.certificate.deviceId === 'member'))
      .toMatchObject({ online: false, app: 'cindy-friend', capabilities: [] }));
    await m.client.request('PATCH', '/devices/owner', { name: 'Work desk' });
    expect((await f.client.directory()).find(d => d.certificate.deviceId === 'owner')).toMatchObject({ name: 'Work desk', selfName: 'My workstation' });
    await expect(m.client.request('DELETE', '/devices/owner')).rejects.toThrow('OWNER_REQUIRED');
    await expect(f.client.request('DELETE', '/devices/owner')).rejects.toThrow('OWNER_CANNOT_BE_REMOVED');
    await f.restart();
    const client = new AgentNetClient(f.relay.url, m.identity, m.certificate, f.rootPublicKey);
    expect((await client.directory()).map((d) => d.online)).toEqual([false, false]);
    expect((await client.directory()).find(d => d.certificate.deviceId === 'member')).toMatchObject({ platform: 'ios', app: 'cindy-friend', appVersion: 'unit', busy: false });
    expect((await client.directory()).find(d => d.certificate.deviceId === 'owner')).toMatchObject({ name: 'Work desk', selfName: 'My workstation' });
    expect(await client.request('PATCH', '/devices/owner', { name: null })).toMatchObject({ name: 'My workstation' });
    const recoveredOwner = await f.client.connect(); const recoveredMember = await client.connect(); f.uplinks.push(recoveredOwner, recoveredMember);
    const after = nextPacket(recoveredOwner); recoveredMember.send('owner', opaque);
    expect(await after).toEqual(['member', opaque]);
  });

  it.each(['timeout', 'two peers', 'reconnected', 'inherited', 'unannounced', 'close'])(
    'publishes the final directory once per visible change during a heartbeat sweep: %s', async scenario => {
      const start = Date.now();
      let clock = start;
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const f = await fixture({ now: () => clock });
        const connect = async (client: AgentNetClient, report = true) => {
          const link = await client.connect();
          f.uplinks.push(link);
          if (report) {
            const published = once(link, 'directory');
            link.presence(true, ['files']);
            await published;
          }
          return link;
        };
        const member = await f.join();
        const second = scenario === 'two peers' ? await f.join('second') : undefined;
        let peer = await connect(member.client, scenario !== 'unannounced');
        if (scenario === 'inherited') {
          const replaced = once(peer, 'close');
          peer = await connect(member.client, false);
          expect((await replaced)[0]).toBe(4409);
        }
        const expiring = [peer];
        if (second) expiring.push(await connect(second.client));
        clock += 5_000;
        const owner = await connect(f.client);
        const online = () => owner.devices.filter(d => d.online).map(d => d.certificate.deviceId).sort();
        if (scenario === 'reconnected') {
          const replaced = once(peer, 'close');
          const updated = once(owner, 'directory');
          await connect(member.client);
          expect((await replaced)[0]).toBe(4409);
          await updated;
          expiring.length = 0;
        }
        if (scenario !== 'unannounced' && scenario !== 'inherited') expect(online()).toContain('member');
        const views: string[][] = [];
        owner.on('directory', () => views.push(online()));
        const closed = expiring.map(link => once(link, 'close'));
        const txSpy = vi.spyOn(Store.prototype, 'transaction');
        if (scenario === 'close') {
          const offline = once(owner, 'directory');
          peer.close();
          await offline;
        } else {
          clock = start + 90_001;
          await vi.advanceTimersByTimeAsync(30_000);
        }
        for (const result of await Promise.all(closed)) {
          expect(result[0]).toBe(scenario === 'close' ? 1000 : 1001);
        }
        const sweepTransactions = txSpy.mock.calls.length;
        txSpy.mockRestore();
        if (scenario === 'two peers' || scenario === 'timeout' || scenario === 'inherited' || scenario === 'unannounced') {
          expect(sweepTransactions).toBe(1);
          await vi.waitFor(async () => {
            const list = await f.client.directory();
            expect(list.find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(start + 90_001);
            if (second) expect(list.find(d => d.certificate.deviceId === 'second')?.lastSeenAt).toBe(start + 90_001);
          });
        } else if (scenario === 'reconnected') {
          expect(sweepTransactions).toBe(0);
        }
        owner.presence(true, ['after-sweep']);
        await vi.waitFor(() => expect(owner.devices.find(d => d.certificate.deviceId === 'owner')?.capabilities)
          .toContain('after-sweep'));
        const final = scenario === 'reconnected' ? ['member', 'owner'] : ['owner'];
        expect(views.pop()).toEqual(final);
        expect(views).toEqual(scenario === 'reconnected' || scenario === 'unannounced' ? [] : [final]);
      } finally { vi.useRealTimers(); }
    },
  );

  it.each(['normal-close', 'http-delete', 'cert-expiry', 'grant-expiry', 'grant-expiry-offline', 'access-revoked', 'access-invalidated', 'heartbeat-timeout'] as const)(
    'notifies peers and updates lastSeenAt consistently on sweep disconnect: %s',
    async (mode) => {
      const start = Date.now();
      let clock = start;
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        const f = await fixture({ now: () => clock });
        const clockFetch: typeof fetch = async (input, init) => {
          const response = await fetch(input, init);
          const headers = new Headers(response.headers);
          headers.set('date', new Date(clock).toUTCString());
          return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        };
        const clockOffsets = new AgentNetClockOffsetStore(() => clock);
        const ownerApi = new AgentNetClient(f.relay.url, f.owner, f.certificate, f.rootPublicKey, undefined, { fetch: clockFetch, clockOffsets });
        const openRaw = async (
          identity: Identity,
          certificate: DeviceCertificate,
          options?: { autoPong?: boolean },
        ) => {
          const ws = new WebSocket(f.relay.url.replace(/^http/, 'ws') + API + '/ws', {
            headers: { authorization: authorization(identity, certificate, 'GET', API + '/ws', '', clock) },
            autoPong: options?.autoPong ?? true,
          });
          cleanups.push(() => { if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.terminate(); });
          const frames: Array<{ type: string; devices?: Array<{ certificate: DeviceCertificate; online: boolean; lastSeenAt?: number }>; delegations?: unknown[] }> = [];
          const waiters: Array<() => void> = [];
          ws.on('message', (raw, isBinary) => {
            if (isBinary) return;
            const parsed = JSON.parse(raw.toString('utf8')) as { type: string; devices?: Array<{ certificate: DeviceCertificate; online: boolean; lastSeenAt?: number }>; delegations?: unknown[] };
            if (parsed.type === 'hello' || parsed.type === 'directory') {
              frames.push(parsed);
              for (const wake of waiters.splice(0)) wake();
            }
          });
          await once(ws, 'open');
          const waitForFrame = async (predicate: (frame: (typeof frames)[number]) => boolean) => {
            const hit = frames.find(predicate);
            if (hit) return hit;
            return await new Promise<(typeof frames)[number]>((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('timed out waiting for directory frame')), 2_000);
              const check = () => {
                const found = frames.find(predicate);
                if (found) {
                  clearTimeout(timer);
                  resolve(found);
                } else {
                  waiters.push(check);
                }
              };
              waiters.push(check);
            });
          };
          await waitForFrame(frame => frame.type === 'hello');
          return { ws, frames, waitForFrame };
        };

        const ownerSock = await openRaw(f.owner, f.certificate);
        ownerSock.ws.send(JSON.stringify({ type: 'presence', remoteControlEnabled: true, capabilities: [] }));
        await ownerSock.waitForFrame(frame => frame.type === 'directory');

        if (mode === 'grant-expiry' || mode === 'grant-expiry-offline') {
          const guest = generateIdentity('guest-exp');
          const delegation = createDelegation(f.owner, f.certificate, {
            kind: 'shared-task',
            resourceId: 'task-exp',
            guest,
            now: clock,
            lifetimeMs: 40_000,
          });
          await ownerApi.request('POST', '/grants', { delegation });
          await ownerSock.waitForFrame(frame => frame.type === 'directory' && (frame.delegations?.length ?? 0) === 1);
          ownerSock.frames.length = 0;

          let closed: Promise<unknown[]> | null = null;
          if (mode === 'grant-expiry') {
            const guestWs = new WebSocket(f.relay.url.replace(/^http/, 'ws') + API + '/guest/ws', {
              headers: {
                authorization: 'AgentNetGuest ' + Buffer.from(JSON.stringify({
                  delegation,
                  proof: createRequestProof(guest, 'GET', API + '/guest/ws', '', clock),
                })).toString('base64url'),
              },
            });
            cleanups.push(() => { if (guestWs.readyState === WebSocket.OPEN || guestWs.readyState === WebSocket.CONNECTING) guestWs.terminate(); });
            await once(guestWs, 'message');
            closed = once(guestWs, 'close');
          }

          const txSpy = vi.spyOn(Store.prototype, 'transaction');
          clock += 45_000;
          await vi.advanceTimersByTimeAsync(30_000);
          if (closed) expect((await closed)[0]).toBe(4408);
          const updated = await ownerSock.waitForFrame(frame => frame.type === 'directory' && (frame.delegations?.length ?? 0) === 0);
          expect(updated.delegations).toEqual([]);
          expect(txSpy).toHaveBeenCalledTimes(1);
          await txSpy.mock.results[0].value;
          txSpy.mockRestore();
          await vi.waitFor(async () => {
            const saved = JSON.parse(await readFile(path.join(f.dataDir, 'agent-net-state.json'), 'utf8')) as {
              networks: Record<string, { grants: Record<string, unknown>; devices: Record<string, { lastSeenAt?: number }> }>;
            };
            expect(Object.keys(saved.networks[f.certificate.networkId]?.grants ?? {})).toEqual([]);
            expect(saved.networks[f.certificate.networkId]?.devices.owner?.lastSeenAt).toBe(start);
          });
          return;
        }

        const memberId = generateIdentity('member');
        const { joinCode } = await ownerApi.request<{ joinCode: string }>('POST', '/join-codes');
        const secret = randomBytes(32).toString('base64url');
        const req = createJoinRequest(memberId, f.certificate.networkId, joinCode, 'member', secret);
        await submitJoin(f.relay.url, req);
        const memberCert = issueCertificate(f.root, {
          networkId: f.certificate.networkId,
          subject: f.certificate.subject,
          identity: memberId,
          role: 'member',
          now: clock,
          lifetimeMs: mode === 'cert-expiry' ? 40_000 : 3_600_000,
        });
        await ownerApi.request('POST', '/join-requests/' + req.requestId + '/approve', { certificate: memberCert });
        const memberSock = await openRaw(memberId, memberCert, { autoPong: mode !== 'heartbeat-timeout' });
        const presenceWrite = vi.spyOn(Store.prototype, 'transaction');
        memberSock.ws.send(JSON.stringify({ type: 'presence', remoteControlEnabled: true, capabilities: [] }));
        await ownerSock.waitForFrame(
          frame => frame.type === 'directory' && !!frame.devices?.some(d => d.certificate.deviceId === 'member' && d.online),
        );
        await presenceWrite.mock.results[0].value;
        presenceWrite.mockRestore();
        await vi.waitFor(async () => {
          const saved = JSON.parse(await readFile(path.join(f.dataDir, 'agent-net-state.json'), 'utf8')) as { networks: Record<string, { devices: Record<string, { lastSeenAt?: number }> }> };
          expect(saved.networks[f.certificate.networkId]?.devices.member?.lastSeenAt).toBe(start);
        });
        ownerSock.frames.length = 0;

        if (mode === 'normal-close') {
          const closed = once(memberSock.ws, 'close');
          clock += 10_000;
          memberSock.ws.close(1000, 'bye');
          await closed;
          await ownerSock.waitForFrame(
            frame => frame.type === 'directory' && !!frame.devices?.some(d => d.certificate.deviceId === 'member' && !d.online),
          );
          await vi.waitFor(async () => {
            const devices = await ownerApi.directory();
            expect(devices.find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(clock);
          });
          return;
        }

        if (mode === 'http-delete') {
          const closed = once(memberSock.ws, 'close');
          await ownerApi.request('DELETE', '/devices/member');
          expect((await closed)[0]).toBe(4410);
          await ownerSock.waitForFrame(
            frame => frame.type === 'directory' && !frame.devices?.some(d => d.certificate.deviceId === 'member'),
          );
          return;
        }

        if (mode === 'cert-expiry') {
          const txSpy = vi.spyOn(Store.prototype, 'transaction');
          const closed = once(memberSock.ws, 'close');
          clock += 45_000;
          await vi.advanceTimersByTimeAsync(30_000);
          expect((await closed)[0]).toBe(4408);
          await ownerSock.waitForFrame(
            frame => frame.type === 'directory' && !!frame.devices?.some(d => d.certificate.deviceId === 'member' && !d.online),
          );
          expect(txSpy).toHaveBeenCalledTimes(1);
          txSpy.mockRestore();
          await vi.waitFor(async () => {
            const devices = await ownerApi.directory();
            expect(devices.find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(clock);
          });
          return;
        }

        if (mode === 'access-revoked' || mode === 'access-invalidated') {
          const spy = vi.spyOn(Store.prototype, 'peekNetwork').mockImplementation(function (this: Store, id: string) {
            const net = Store.prototype.network.call(this, id);
            if (!net) return net;
            return {
              ...net,
              devices: {
                ...net.devices,
                member: mode === 'access-revoked'
                  ? { ...net.devices.member, revokedAt: clock - 1 }
                  : { ...net.devices.member, notBefore: memberCert.issuedAt + 1 },
              },
            };
          });
          const txSpy = vi.spyOn(Store.prototype, 'transaction');
          const closed = once(memberSock.ws, 'close');
          clock += 10_000;
          await vi.advanceTimersByTimeAsync(30_000);
          expect((await closed)[0]).toBe(4410);
          await ownerSock.waitForFrame(
            frame => frame.type === 'directory' && !!frame.devices?.some(d => d.certificate.deviceId === 'member' && !d.online),
          );
          if (mode === 'access-revoked') {
            expect(txSpy).not.toHaveBeenCalled();
          } else {
            expect(txSpy).toHaveBeenCalledTimes(1);
          }
          spy.mockRestore();
          txSpy.mockRestore();
          await vi.waitFor(async () => {
            const devices = await ownerApi.directory();
            expect(devices.find(d => d.certificate.deviceId === 'member')?.lastSeenAt)
              .toBe(mode === 'access-revoked' ? start : clock);
          });
          return;
        }

        const ping1 = once(ownerSock.ws, 'ping');
        clock += 30_000;
        await vi.advanceTimersByTimeAsync(30_000);
        await ping1;
        await ownerApi.directory();

        const ping2 = once(ownerSock.ws, 'ping');
        clock += 35_000;
        await vi.advanceTimersByTimeAsync(30_000);
        await ping2;
        await ownerApi.directory();

        const txSpy = vi.spyOn(Store.prototype, 'transaction');
        const closed = once(memberSock.ws, 'close');
        clock += 35_000;
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await closed)[0]).toBe(1001);
        await ownerSock.waitForFrame(
          frame => frame.type === 'directory' && !!frame.devices?.some(d => d.certificate.deviceId === 'member' && !d.online),
        );
        expect(txSpy).toHaveBeenCalledTimes(1);
        txSpy.mockRestore();
        await vi.waitFor(async () => {
          const devices = await ownerApi.directory();
          expect(devices.find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(clock);
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ['a listed code', () => Object.assign(new Error("ENOSPC: no space left on device, open '/private/relay-secret'"), { code: 'ENOSPC' }), 'ENOSPC'],
    ['an unlisted error', () => Object.assign(new Error('/private/relay-secret'), { code: '/private/relay-secret' }), 'unknown'],
    ['unavailable cluster state', () => new RelayStateUnavailableError('STATE_UNAVAILABLE', { cause: new Error('/private/relay-secret') }), 'STATE_UNAVAILABLE'],
  ])('logs only a controlled diagnostic when the follow-up lastSeenAt write fails with %s', async (_label, failure, code) => {
    let clock = Date.now();
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const record = (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const f = await fixture({ now: () => clock, logger: { info: record, warn: record, error: record } });
      const first = await f.join('first-device');
      const second = await f.join('second-device');
      const clockFetch: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        const headers = new Headers(response.headers);
        headers.set('date', new Date(clock).toUTCString());
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      };
      const clockOffsets = new AgentNetClockOffsetStore(() => clock);
      const connect = async (member: typeof first) => {
        const api = new AgentNetClient(f.relay.url, member.identity, member.certificate, f.rootPublicKey, undefined, { fetch: clockFetch, clockOffsets });
        const link = await api.connect();
        f.uplinks.push(link);
        const published = once(link, 'directory');
        link.presence(true, ['files']);
        await published;
        return link;
      };

      const origTx = Store.prototype.transaction;
      let mode: 'pass' | 'hold' | 'fail' = 'pass';
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const txSpy = vi.spyOn(Store.prototype, 'transaction').mockImplementation(function (this: Store, update) {
        const current = mode;
        mode = 'pass';
        if (current === 'fail') return Promise.reject(failure());
        if (current === 'hold') return gate.then(() => origTx.call(this, update));
        return origTx.call(this, update);
      });

      const firstClosed = once(await connect(first), 'close');
      clock += 90_001;
      mode = 'hold';
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await firstClosed)[0]).toBe(1001);

      const secondClosed = once(await connect(second), 'close');
      clock += 90_001;
      mode = 'fail';
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await secondClosed)[0]).toBe(1001);

      await vi.waitFor(() => expect(logged.filter(entry => entry.message === 'agent-net state cleanup failed'))
        .toEqual([{ fields: { stage: 'last-seen', code }, message: 'agent-net state cleanup failed' }]));
      for (const secret of ['relay-secret', 'no space left', 'second-device']) expect(JSON.stringify(logged)).not.toContain(secret);
      release();
      await Promise.allSettled(txSpy.mock.results.map(result => result.value as Promise<unknown>));
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a listed code', () => Object.assign(new Error("ENOSPC: no space left on device, open '/private/relay-secret'"), { code: 'ENOSPC' }), 'ENOSPC'],
    ['an unlisted error', () => Object.assign(new Error('/private/relay-secret'), { code: '/private/relay-secret' }), 'unknown'],
    ['unavailable cluster state', () => new RelayStateUnavailableError('STATE_UNAVAILABLE', { cause: new Error('/private/relay-secret') }), 'STATE_UNAVAILABLE'],
  ])('logs a controlled diagnostic when a regular sweep cannot write lastSeenAt because of %s', async (_label, failure, code) => {
    let clock = Date.now();
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const record = (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const f = await fixture({ now: () => clock, logger: { info: record, warn: record, error: record } });
      const member = await f.join('quiet-device');
      const clockFetch: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        const headers = new Headers(response.headers);
        headers.set('date', new Date(clock).toUTCString());
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      };
      const api = new AgentNetClient(f.relay.url, member.identity, member.certificate, f.rootPublicKey, undefined,
        { fetch: clockFetch, clockOffsets: new AgentNetClockOffsetStore(() => clock) });
      const link = await api.connect();
      f.uplinks.push(link);
      const published = once(link, 'directory');
      link.presence(true, ['files']);
      await published;

      const txSpy = vi.spyOn(Store.prototype, 'transaction').mockImplementationOnce(() => Promise.reject(failure()));
      const closed = once(link, 'close');
      clock += 90_001;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await closed)[0]).toBe(1001);

      await vi.waitFor(() => expect(logged.filter(entry => entry.message === 'agent-net state cleanup failed'))
        .toEqual([{ fields: { stage: 'last-seen', code }, message: 'agent-net state cleanup failed' }]));
      expect(txSpy).toHaveBeenCalledTimes(1);
      for (const secret of ['relay-secret', 'no space left', 'quiet-device']) expect(JSON.stringify(logged)).not.toContain(secret);
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs the expired stage and code when a sweep cannot remove stale entries', async () => {
    let clock = Date.now();
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const record = (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const f = await fixture({ now: () => clock, logger: { info: record, warn: record, error: record } });
      await f.client.request('POST', '/join-codes');
      vi.spyOn(Store.prototype, 'transaction')
        .mockImplementationOnce(() => Promise.reject(Object.assign(new Error('/private/relay-secret'), { code: 'EACCES' })));
      clock += 300_001;
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.waitFor(() => expect(logged.filter(entry => entry.message === 'agent-net state cleanup failed'))
        .toEqual([{ fields: { stage: 'expired', code: 'EACCES' }, message: 'agent-net state cleanup failed' }]));
      expect(JSON.stringify(logged)).not.toContain('relay-secret');
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs the media stage and code when a sweep cannot remove an expired upload', async () => {
    let clock = Date.now();
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const record = (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const f = await fixture({ now: () => clock, logger: { info: record, warn: record, error: record } });
      const member = await f.join();
      await f.client.request('POST', '/media', { recipient: member.certificate.deviceId, size: 1 });
      const txSpy = vi.spyOn(Store.prototype, 'transaction')
        .mockImplementation(() => Promise.reject(Object.assign(new Error('/private/relay-secret'), { code: 'EIO' })));
      clock += 24 * 60 * 60 * 1000 + 1;
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.waitFor(() => expect(logged.filter(entry => entry.message === 'agent-net media cleanup failed'))
        .toEqual([{ fields: { stage: 'media', code: 'EIO' }, message: 'agent-net media cleanup failed' }]));
      expect(JSON.stringify(logged)).not.toContain('relay-secret');
      txSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('logs the wrapped media storage error code when removing an expired upload file fails', async () => {
    let clock = Date.now();
    const logged: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const record = (fields: Record<string, unknown>, message: string) => { logged.push({ fields, message }); };
    const leakedPath = '/private/relay-secret/expired-upload';
    const remove = vi.fn().mockRejectedValue(Object.assign(new Error(`EACCES: permission denied, unlink '${leakedPath}'`), { code: 'EACCES' }));
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const f = await fixture({ now: () => clock, logger: { info: record, warn: record, error: record }, mediaStorage: {
        length: async () => 0,
        append: async () => 0,
        read: async () => Readable.from([]),
        remove,
      } });
      const member = await f.join();
      const created = await f.client.request<{ id: string }>('POST', '/media', { recipient: member.certificate.deviceId, size: 1 });
      clock += 24 * 60 * 60 * 1000 + 1;
      await vi.advanceTimersByTimeAsync(30_000);

      await vi.waitFor(() => expect(logged.filter(entry => entry.message === 'agent-net media cleanup failed'))
        .toEqual([{ fields: { stage: 'media', code: 'EACCES' }, message: 'agent-net media cleanup failed' }]));
      expect(remove).toHaveBeenCalledWith(created.id);
      expect(JSON.stringify(logged)).not.toContain(leakedPath);
      expect(JSON.stringify(logged)).not.toContain('relay-secret');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves broadcast when lastSeenAt write fails and guards fast reconnect against stale sweep writes', async () => {
    const start = Date.now();
    let clock = start;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const f = await fixture({ now: () => clock });
      const member = await f.join();
      const clockFetch: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        const headers = new Headers(response.headers);
        headers.set('date', new Date(clock).toUTCString());
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      };
      const clockOffsets = new AgentNetClockOffsetStore(() => clock);
      const ownerApi = new AgentNetClient(f.relay.url, f.owner, f.certificate, f.rootPublicKey, undefined, { fetch: clockFetch, clockOffsets });
      const memberApi = new AgentNetClient(f.relay.url, member.identity, member.certificate, f.rootPublicKey, undefined, { fetch: clockFetch, clockOffsets });
      const connect = async (client: AgentNetClient) => {
        const link = await client.connect();
        f.uplinks.push(link);
        const published = once(link, 'directory');
        link.presence(true, ['files']);
        await published;
        return link;
      };
      const presenceWrite = vi.spyOn(Store.prototype, 'transaction');
      const firstMember = await connect(memberApi);
      await presenceWrite.mock.results[0].value;
      presenceWrite.mockRestore();
      await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(path.join(f.dataDir, 'agent-net-state.json'), 'utf8')) as { networks: Record<string, { devices: Record<string, { lastSeenAt?: number }> }> };
        expect(saved.networks[f.certificate.networkId]?.devices.member?.lastSeenAt).toBe(start);
      });
      clock += 5_000;
      const owner = await connect(ownerApi);

      const origTx = Store.prototype.transaction;
      let mode: 'fail' | 'defer' | 'pass' = 'fail';
      let releaseDeferred: (() => void) | undefined;
      const deferredEntered = new Promise<void>(resolve => { releaseDeferred = resolve; });
      let continueDeferred!: () => void;
      const gate = new Promise<void>(resolve => { continueDeferred = resolve; });
      const txSpy = vi.spyOn(Store.prototype, 'transaction').mockImplementation(function (this: Store, update) {
        if (mode === 'fail') return Promise.reject(new Error('ENOSPC'));
        if (mode === 'defer') {
          mode = 'pass';
          releaseDeferred?.();
          return gate.then(() => origTx.call(this, update));
        }
        return origTx.call(this, update);
      });

      const offlineOnFailure = once(owner, 'directory');
      const firstClosed = once(firstMember, 'close');
      clock = start + 90_001;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await firstClosed)[0]).toBe(1001);
      await offlineOnFailure;
      expect(owner.devices.find(d => d.certificate.deviceId === 'member')?.online).toBe(false);
      expect((await ownerApi.directory()).find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(start);

      mode = 'pass';
      clock += 2_000;
      const secondMemberConnectedAt = clock;
      const secondMember = await connect(memberApi);
      await vi.waitFor(() => expect(owner.devices.find(d => d.certificate.deviceId === 'member')?.online).toBe(true));

      clock += 5_000;
      const replacedOwner = once(owner, 'close');
      const liveOwner = await connect(ownerApi);
      expect((await replacedOwner)[0]).toBe(4409);

      mode = 'defer';
      const secondClosed = once(secondMember, 'close');
      const offlineBeforeReconnect = once(liveOwner, 'directory');
      const timeoutAt = secondMemberConnectedAt + 90_001;
      clock = timeoutAt;
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await secondClosed)[0]).toBe(1001);
      await offlineBeforeReconnect;
      await deferredEntered;
      const deferredWrite = txSpy.mock.results.at(-1)!.value;

      clock = timeoutAt + 5_000;
      const reconnectedAt = clock;
      const thirdMember = await connect(memberApi);
      await vi.waitFor(() => expect(liveOwner.devices.find(d => d.certificate.deviceId === 'member')?.online).toBe(true));

      const staleViews: boolean[] = [];
      liveOwner.on('directory', () => {
        const m = liveOwner.devices.find(d => d.certificate.deviceId === 'member');
        if (m) staleViews.push(m.online);
      });
      continueDeferred();
      await deferredWrite;
      await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(path.join(f.dataDir, 'agent-net-state.json'), 'utf8')) as { networks: Record<string, { devices: Record<string, { lastSeenAt?: number }> }> };
        expect(saved.networks[f.certificate.networkId]?.devices.member?.lastSeenAt).toBe(reconnectedAt);
        const devices = await ownerApi.directory();
        expect(devices.find(d => d.certificate.deviceId === 'member')?.online).toBe(true);
      });
      expect(staleViews.every(Boolean)).toBe(true);

      const thirdClosed = once(thirdMember, 'close');
      clock = reconnectedAt + 2_000;
      thirdMember.close();
      await thirdClosed;
      await vi.waitFor(async () => {
        const devices = await ownerApi.directory();
        expect(devices.find(d => d.certificate.deviceId === 'member')?.lastSeenAt).toBe(reconnectedAt + 2_000);
      });
      txSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('withholds online status until the first valid presence frame while still forwarding datagrams and handling replacement close', async () => {
    const f = await fixture();
    const m = await f.join();
    const nextDirectory = (uplink: AgentNetUplink, match: (devices: typeof uplink.devices) => boolean): Promise<void> =>
      new Promise((resolve) => {
        const onDirectory = () => {
          if (!match(uplink.devices)) return;
          uplink.off('directory', onDirectory);
          resolve();
        };
        uplink.on('directory', onDirectory);
      });
    const owner = await f.client.connect(); f.uplinks.push(owner);
    const ownerOnline = nextDirectory(owner, (devices) => devices.some((d) => d.certificate.deviceId === 'owner' && d.online));
    owner.presence(true, ['remote-control'], { platform: 'darwin' });
    await ownerOnline;
    expect(owner.devices.find((d) => d.certificate.deviceId === 'owner')).toMatchObject({ online: true, remoteControlEnabled: true });

    const observedMemberBroadcasts: Array<{ online: boolean; remoteControlEnabled: boolean; capabilities: string[] }> = [];
    owner.on('directory', () => {
      const view = owner.devices.find((d) => d.certificate.deviceId === 'member');
      if (view) observedMemberBroadcasts.push({ online: view.online, remoteControlEnabled: view.remoteControlEnabled, capabilities: [...view.capabilities] });
    });

    const first = await m.client.connect(); f.uplinks.push(first);
    const received = nextPacket(first);
    const payload = randomBytes(256);
    owner.send('member', payload);
    expect(await received).toEqual(['owner', payload]);
    expect((await f.client.directory()).find((d) => d.certificate.deviceId === 'member')).toMatchObject({
      online: false, remoteControlEnabled: false, capabilities: [],
    });

    const invalidClosed = once(first, 'close');
    first.presence(true, ['remote-control'], { app: 'invalid app with spaces' });
    expect(await invalidClosed).toEqual([1008, 'invalid control', undefined]);
    expect((await f.client.directory()).find((d) => d.certificate.deviceId === 'member')).toMatchObject({
      online: false, remoteControlEnabled: false, capabilities: [],
    });

    const second = await m.client.connect(); f.uplinks.push(second);
    const memberOnline = nextDirectory(owner, (devices) => devices.some((d) => d.certificate.deviceId === 'member' && d.online));
    second.presence(true, ['remote-control', 'tasks'], { platform: 'win32' });
    await memberOnline;
    expect(owner.devices.find((d) => d.certificate.deviceId === 'member')).toMatchObject({
      online: true, remoteControlEnabled: true, capabilities: ['remote-control', 'tasks'], platform: 'win32',
    });
    expect(observedMemberBroadcasts).toEqual([
      { online: true, remoteControlEnabled: true, capabilities: ['remote-control', 'tasks'] },
    ]);

    const replacedClosed = once(second, 'close');
    const replacement = await m.client.connect(); f.uplinks.push(replacement);
    expect(await replacedClosed).toEqual([4409, 'replaced', undefined]);
    expect((await f.client.directory()).find((d) => d.certificate.deviceId === 'member')).toMatchObject({
      online: false, remoteControlEnabled: false, capabilities: [],
    });
    const memberOffline = nextDirectory(owner, (devices) => devices.some((d) => d.certificate.deviceId === 'member' && !d.online));
    replacement.close();
    await memberOffline;
    expect(owner.devices.find((d) => d.certificate.deviceId === 'member')).toMatchObject({
      online: false, remoteControlEnabled: false, capabilities: [],
    });
    expect(observedMemberBroadcasts.some((entry) => entry.online && !entry.remoteControlEnabled)).toBe(false);
  });

  it('drops datagrams toward a device whose connection stopped moving, without disconnecting it', async () => {
    const warnings: string[] = [];
    let movedAgain!: () => void;
    const moved = new Promise<void>((resolve) => { movedAgain = resolve; });
    const f = await fixture({ datagramQueueDelayMs: 30, logger: { error() {}, warn: (_fields, message) => { warnings.push(message); },
      info: (_fields, message) => { if (message.includes('moving again')) movedAgain(); } } });
    const m = await f.join();
    let memberSocket!: Socket;
    const member = new AgentNetClient(f.relay.url, m.identity, m.certificate, f.rootPublicKey, undefined, {
      createWebSocket: (url, options) => {
        const ws = new WebSocket(url, options);
        ws.once('upgrade', (response) => { memberSocket = response.socket as Socket; });
        return ws;
      } });
    const a = await f.client.connect(); const b = await member.connect(); f.uplinks.push(a, b);
    const tags = new Map<number, number>();
    b.onDatagram((_source, packet) => { tags.set(packet[0], (tags.get(packet[0]) ?? 0) + 1); });
    const send = (tag: number, count: number, size: number) => {
      for (let i = 0; i < count; i++) { const packet = new Uint8Array(size); packet[0] = tag; a.send('member', packet); }
    };
    const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

    memberSocket.pause();
    for (let i = 0; i < 80 && warnings.length === 0; i++) { send(1, 4, 60_000); await sleep(35); }
    expect(warnings).toEqual(['agent-net session send queue has not moved; dropping datagrams to it until it does']);
    send(2, 8, 1_000);
    await sleep(20);
    memberSocket.resume();
    await moved;
    send(3, 1, 1_000);
    await vi.waitFor(() => expect(tags.has(3)).toBe(true));
    expect(tags.has(2)).toBe(false);
  });

  it('forwards over UDP only to devices that proved their address and confirmed receiving it, and keeps the WebSocket otherwise', async () => {
    const f = await fixture(); const m = await f.join();
    const a = await f.client.connect(); const b = await m.client.connect(); f.uplinks.push(a, b);
    expect(a.udp?.key).toHaveLength(32); expect(b.udp?.session).toHaveLength(8);
    const udp = async (credentials: UdpRelayCredentials) => {
      const socket = createSocket('udp4'); cleanups.push(() => { socket.close(); });
      await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
      const received: Buffer[] = []; socket.on('message', (packet) => received.push(packet));
      const send = (packet: Uint8Array) => socket.send(packet, f.relay.udpAddress!.port, '127.0.0.1');
      const acks = () => received.map((packet) => verifyUdpRegisterAck(packet, credentials)).filter((ack) => ack !== null);
      const downs = () => received.map((packet) => verifyUdpDown(packet, credentials.key)).filter((down) => down !== null);
      return { received, send, acks, downs };
    };
    const tagged = (tag: number, size = 1200) => { const packet = randomBytes(size); packet[0] = tag; return packet; };
    const wsTags: number[] = []; b.onDatagram((_source, packet) => wsTags.push(packet[0]));
    const memberHash = udpRelayPeerHash('member');

    a.send('member', tagged(1));
    const member = await udp(b.udp!), owner = await udp(a.udp!), elsewhere = await udp(b.udp!);
    member.send(encodeUdpRegister(b.udp!, 5n, true));
    await vi.waitFor(() => expect(member.acks().map((ack) => [ack.counter, ack.proven])).toEqual([[5n, false]]));
    const cookie = member.acks()[0].cookie;
    a.send('member', tagged(2));
    await vi.waitFor(() => expect(wsTags).toEqual([1, 2]));
    elsewhere.send(encodeUdpRegister(b.udp!, 6n, true, cookie));
    await vi.waitFor(() => expect(elsewhere.acks().map((ack) => [ack.counter, ack.proven])).toEqual([[6n, false]]));
    a.send('member', tagged(3));
    await vi.waitFor(() => expect(wsTags).toEqual([1, 2, 3]));

    member.send(encodeUdpRegister(b.udp!, 7n, false, cookie));
    await vi.waitFor(() => expect(member.acks().at(-1)).toMatchObject({ counter: 7n, proven: true }));
    a.send('member', tagged(4));
    await vi.waitFor(() => expect(wsTags).toEqual([1, 2, 3, 4]));

    member.send(encodeUdpRegister(b.udp!, 8n, true, cookie)); owner.send(encodeUdpRegister(a.udp!, 1n, true));
    await vi.waitFor(() => { expect(member.acks().at(-1)).toMatchObject({ counter: 8n, proven: true }); expect(owner.acks()).toHaveLength(1); });
    owner.send(encodeUdpRegister(a.udp!, 2n, true, owner.acks()[0].cookie));
    await vi.waitFor(() => expect(owner.acks().at(-1)).toMatchObject({ counter: 2n, proven: true }));
    member.send(encodeUdpRegister(b.udp!, 8n, false, cookie));
    a.send('member', tagged(5));
    const forged = encodeUdpUp(a.udp!, 1n, memberHash, tagged(9)); forged[forged.length - 1] ^= 1;
    owner.send(forged);
    owner.send(encodeUdpUp({ session: a.udp!.session, key: b.udp!.key }, 2n, memberHash, tagged(8)));
    const uplink = encodeUdpUp(a.udp!, 10n, memberHash, tagged(6));
    owner.send(uplink);
    await vi.waitFor(() => expect(member.downs().map((down) => down.datagram[0]).sort()).toEqual([5, 6]));
    expect(member.downs().every((down) => down.srcHash.equals(udpRelayPeerHash('owner')))).toBe(true);
    expect(member.acks().map((ack) => ack.counter)).toEqual([5n, 7n, 8n]);
    owner.send(uplink); owner.send(encodeUdpUp(a.udp!, 9n, memberHash, tagged(7)));
    await vi.waitFor(() => expect(member.downs().map((down) => down.datagram[0]).sort()).toEqual([5, 6, 7]));
    a.send('member', tagged(10, 10)); a.send('member', tagged(11, 1400));
    await vi.waitFor(() => expect(wsTags).toEqual([1, 2, 3, 4, 10, 11]));
    b.send('owner', tagged(12));
    await vi.waitFor(() => expect(owner.downs().map((down) => down.datagram[0])).toEqual([12]));

    member.send(encodeUdpRegister(b.udp!, 9n, false, cookie));
    await vi.waitFor(() => expect(member.acks().map((ack) => ack.counter)).toEqual([5n, 7n, 8n, 9n]));
    a.send('member', tagged(13));
    await vi.waitFor(() => expect(wsTags).toEqual([1, 2, 3, 4, 10, 11, 13]));
    expect(member.downs().map((down) => down.datagram[0]).sort()).toEqual([5, 6, 7]);
    expect(elsewhere.downs()).toEqual([]);
  });

  it('answers full-size UDP probes only for proven addresses with non-amplifying acks and rejects replays or tampering', async () => {
    const f = await fixture();
    const info = await (await fetch(f.relay.url + API + '/info')).json() as { features: string[] };
    expect(info.features).toContain(UDP_RELAY_PROBE_FEATURE);
    const a = await f.client.connect(); f.uplinks.push(a);
    expect(a.udp?.probe).toBe(true);

    const openUdp = async (credentials: UdpRelayCredentials) => {
      const socket = createSocket('udp4'); cleanups.push(() => { socket.close(); });
      await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
      const received: Buffer[] = []; socket.on('message', (packet) => received.push(packet));
      const send = (packet: Uint8Array) => socket.send(packet, f.relay.udpAddress!.port, '127.0.0.1');
      const regAcks = () => received.map((p) => verifyUdpRegisterAck(p, credentials)).filter((v) => v !== null);
      const probeAcks = () => received.map((p) => verifyUdpProbeAck(p, credentials)).filter((v) => v !== null);
      return { received, send, regAcks, probeAcks };
    };
    const owner = await openUdp(a.udp!);
    const elsewhere = await openUdp(a.udp!);

    owner.send(encodeUdpProbe(a.udp!, 1n));
    owner.send(encodeUdpRegister(a.udp!, 1n, false));
    await vi.waitFor(() => expect(owner.regAcks()).toHaveLength(1));
    expect(owner.probeAcks()).toEqual([]);

    owner.send(encodeUdpRegister(a.udp!, 2n, false, owner.regAcks()[0].cookie));
    await vi.waitFor(() => expect(owner.regAcks().at(-1)).toMatchObject({ counter: 2n, proven: true }));

    elsewhere.send(encodeUdpProbe(a.udp!, 2n));
    const tampered = encodeUdpProbe(a.udp!, 3n); tampered[tampered.length - 1] ^= 1;
    owner.send(tampered);
    owner.send(encodeUdpProbe({ session: a.udp!.session, key: Buffer.alloc(32, 9) }, 4n));
    const valid = encodeUdpProbe(a.udp!, 5n, UDP_RELAY_PROBE_BYTES);
    owner.send(valid);
    await vi.waitFor(() => expect(owner.probeAcks()).toHaveLength(1));
    expect(owner.probeAcks()[0]).toEqual({ counter: 5n, size: UDP_RELAY_PROBE_BYTES - 8 });
    expect(owner.probeAcks()[0].size).toBeLessThan(valid.length);

    owner.send(valid);
    owner.send(encodeUdpProbe(a.udp!, 4n));
    owner.send(encodeUdpProbe(a.udp!, 6n));
    await vi.waitFor(() => expect(owner.probeAcks().map((ack) => ack.counter)).toEqual([5n, 6n]));
    expect(elsewhere.received).toEqual([]);
  });

  it('answers the mobile relay probe on the authenticated socket', async () => {
    const f = await fixture();
    const ws = new WebSocket(f.relay.url.replace(/^http/, 'ws') + API + '/ws', {
      headers: { authorization: authorization(f.owner, f.certificate, 'GET', API + '/ws') },
    });
    cleanups.push(() => { ws.terminate(); });
    const messages = on(ws, 'message', { signal: AbortSignal.timeout(3_000) });
    try {
      const first = await messages.next();
      if (first.done) throw new Error('Relay closed before hello');
      const [hello] = first.value;
      expect(JSON.parse(hello.toString())).toMatchObject({ type: 'hello', relayProbe: true });
      ws.send('{"type":"relay-probe"}');
      for await (const [data] of messages) {
        const frame = JSON.parse(data.toString());
        if (frame.type === 'directory') continue;
        expect(frame).toEqual({ type: 'relay-pong' });
        return;
      }
      throw new Error('Relay message stream ended before relay-pong');
    } finally {
      await messages.return?.();
    }
  });

  it('hands out UDP credentials only over an encrypted or local connection', async () => {
    const f = await fixture();
    const hello = async (headers: Record<string, string>) => {
      const ws = new WebSocket(f.relay.url.replace(/^http/, 'ws') + API + '/ws',
        { headers: { authorization: authorization(f.owner, f.certificate, 'GET', API + '/ws'), ...headers } });
      cleanups.push(() => { ws.terminate(); });
      const [raw] = await once(ws, 'message') as [Buffer];
      ws.close();
      return JSON.parse(raw.toString('utf8')) as { type: string; udp?: unknown };
    };
    expect(await hello({ 'x-agent-net-udp': '2' })).toHaveProperty('udp');
    expect(await hello({ 'x-agent-net-udp': '2', 'x-forwarded-proto': 'https' })).toHaveProperty('udp');
    expect(await hello({ 'x-agent-net-udp': '2', 'x-forwarded-proto': 'http' })).not.toHaveProperty('udp');
    expect(await hello({ 'x-agent-net-udp': '1' })).not.toHaveProperty('udp');
    const asked: unknown[] = [];
    const lan = new AgentNetClient('http://192.0.2.10:8080', f.owner, f.certificate, f.rootPublicKey, undefined, { ownerPinnedHttp: true,
      createWebSocket: (url, options) => {
        asked.push(options.headers);
        return new WebSocket(url.replace('ws://192.0.2.10:8080', f.relay.url.replace(/^http/, 'ws')), options);
      } });
    const uplink = await lan.connect(); f.uplinks.push(uplink);
    expect(asked).toEqual([expect.not.objectContaining({ 'x-agent-net-udp': expect.anything() })]);
    expect(uplink.udp).toBeNull();
  });

  it.each(['provider-share', 'shared-task'] as const)('keeps %s independent and prevents a guest from accessing other devices', async (kind) => {
    const f = await fixture(); const m = await f.join();
    const guest = generateIdentity('external-person');
    const delegation = createDelegation(f.owner, f.certificate, { kind, resourceId: 'resource-1', guest });
    const registered = await f.client.request<{ guestRelayId: string }>('POST', '/grants', { delegation });
    const guestClient = new AgentNetClient(f.relay.url, guest, f.certificate, f.rootPublicKey, delegation);
    expect((await guestClient.directory()).map((d) => d.certificate.deviceId)).toEqual(['owner']);
    await expect(guestClient.request('POST', '/join-codes')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const a = await f.client.connect(); const g = await guestClient.connect(); f.uplinks.push(a, g);
    expect(a.delegations).toEqual([delegation]);
    const opaque = randomBytes(96); const received = nextPacket(a); g.send('owner', opaque);
    expect(await received).toEqual([registered.guestRelayId, opaque]);
    const reply = nextPacket(g); a.send(registered.guestRelayId, opaque); expect(await reply).toEqual(['owner', opaque]);
    await expect(m.client.request('POST', '/media', { recipient: registered.guestRelayId, size: 1 })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const ciphertext = encryptMedia(guest.transportKey, Buffer.from('private shared attachment'));
    const mediaId = await f.client.uploadMedia(registered.guestRelayId, ciphertext);
    expect(Buffer.from(decryptMedia(guest.transportPrivateKey, await guestClient.downloadMedia(mediaId))).toString()).toBe('private shared attachment');
    const closed = once(g, 'close');
    await f.client.request('DELETE', '/grants/' + delegation.id); expect(await closed).toEqual([4410, expect.any(String), undefined]);
    await expect(guestClient.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
    await expect(guestClient.downloadMedia(mediaId)).rejects.toMatchObject({ code: 'GRANT_INVALID' });
  });

  it('renews only the same scoped lease and retains revocation against delayed renewal after restart', async () => {
    let at = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => at);
    try {
      const f = await fixture({ now: () => at }), guest = generateIdentity('external-person');
      const scope = { memberId: 'unit-member', guestSubject: 'global:unit-guest', memberVersion: 1 };
      const initial = createDelegation(f.owner, f.certificate, { kind: 'shared-task', resourceId: 'unit-task', guest,
        scope, now: at, lifetimeMs: 60_000 });
      await f.client.request('POST', '/grants', { delegation: initial });
      at += 20_000;
      const renewed = createDelegation(f.owner, f.certificate, { kind: initial.kind, resourceId: initial.resourceId,
        guest, scope, id: initial.id, now: at, lifetimeMs: 120_000 });
      await f.client.request('POST', '/grants', { delegation: renewed });
      const api = new AgentNetClient(f.relay.url, guest, f.certificate, f.rootPublicKey, renewed);
      expect((await api.directory()).map(view => view.certificate.deviceId)).toEqual(['owner']);
      const changed = createDelegation(f.owner, f.certificate, { kind: initial.kind, resourceId: initial.resourceId,
        guest, scope: { ...scope, memberVersion: 2 }, id: initial.id, now: at, lifetimeMs: 120_000 });
      await expect(f.client.request('POST', '/grants', { delegation: changed })).rejects.toMatchObject({ code: 'GRANT_EXISTS' });
      const delayed = createDelegation(f.owner, f.certificate, { kind: initial.kind, resourceId: initial.resourceId,
        guest, scope, id: initial.id, now: at, lifetimeMs: 25 * 60_000 });
      await f.client.request('DELETE', '/grants/' + initial.id);
      at += 121_000;
      await f.restart();
      await expect(f.client.request('POST', '/grants', { delegation: delayed })).rejects.toMatchObject({ code: 'GRANT_EXISTS' });
    } finally { clock.mockRestore(); }
  });

  it('persists encrypted uploads and push registrations, rejects overlapping chunks and revoked devices', async () => {
    const delivered: unknown[] = [];
    const f = await fixture({ notify: async (event) => { delivered.push(event); } });
    const m = await f.join();
    const plaintext = Buffer.from('confidential attachment '.repeat(4000));
    const ciphertext = encryptMedia(m.identity.transportKey, plaintext);
    const created = await f.client.request<{ id: string }>('POST', '/media', { recipient: 'member', size: ciphertext.length });
    const chunk = { offset: 0, data: Buffer.from(ciphertext.subarray(0, 32768)).toString('base64url') };
    const results = await Promise.allSettled([f.client.request('PUT', '/media/' + created.id, chunk), f.client.request('PUT', '/media/' + created.id, chunk)]);
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((x) => x.status === 'rejected')).toMatchObject({ reason: { code: 'MEDIA_OFFSET_MISMATCH' } });
    await writeFile(path.join(f.dataDir, 'media', created.id), Buffer.concat([ciphertext.subarray(0, 32768), Buffer.from('uncommitted')]));
    await m.client.request('PUT', '/push-token', { provider: 'bridge', token: 'test-token', appVariant: 'global', apnsEnv: null });
    await f.restart();
    for (let offset = 32768; offset < ciphertext.length; offset += 32768) {
      await f.client.request('PUT', '/media/' + created.id, { offset, data: Buffer.from(ciphertext.subarray(offset, offset + 32768)).toString('base64url') });
    }
    const member = new AgentNetClient(f.relay.url, m.identity, m.certificate, f.rootPublicKey);
    expect(decryptMedia(m.identity.transportPrivateKey, await member.downloadMedia(created.id))).toEqual(plaintext);
    const range = await member.mediaResponse(created.id, 'bytes=123-400');
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 123-400/' + ciphertext.length);
    expect(Buffer.from(await range.arrayBuffer())).toEqual(Buffer.from(ciphertext.subarray(123, 401)));
    await expect(member.mediaResponse(created.id, 'bytes=999999-')).rejects.toMatchObject({ code: 'INVALID_MEDIA_RANGE' });
    expect((await readFile(path.join(f.dataDir, 'media', created.id))).includes(Buffer.from('confidential'))).toBe(false);
    await f.client.request('POST', '/notify', { to: 'member', ciphertext: 'encrypted-notification' });
    expect(delivered).toEqual([expect.objectContaining({ to: 'member', registration: expect.objectContaining({ token: 'test-token' }), ciphertext: 'encrypted-notification' })]);
    const uplink = await member.connect(); f.uplinks.push(uplink);
    const closed = once(uplink, 'close'); await f.client.request('DELETE', '/devices/member'); expect(await closed).toEqual([4410, expect.any(String), undefined]);
    await expect(member.directory()).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
    await f.restart(); await expect(new AgentNetClient(f.relay.url, m.identity, m.certificate, f.rootPublicKey).directory()).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
  });

  it.each(['expiry', 'shrink'] as const)('drops late WS and UDP executor traffic after %s without losing the other executor', async mode => {
    let at = Date.now();
    const f = await fixture({ now: () => at });
    const previous = await f.join('previous'), healthy = await f.join('healthy');
    const guest = generateIdentity('guest');
    const base = createDelegation(f.owner, f.certificate, { kind: 'provider-share', resourceId: 'share', guest,
      scope: { memberId: 'member', guestSubject: 'guest-subject', memberVersion: 1 } });
    at = base.issuedAt;
    const previousUntil = at + (mode === 'expiry' ? 10_000 : 120_000);
    const grant = (includePrevious: boolean) => {
      const plain = { ...base, executors: [
        { certificate: healthy.certificate, generation: 'healthy', expiresAt: base.expiresAt },
        ...(includePrevious ? [{ certificate: previous.certificate, generation: 'previous', expiresAt: previousUntil }] : []),
      ] };
      return { ...plain, signature: signature(f.owner.signingPrivateKey, delegationPayload(plain)) };
    };
    const initial = grant(true);
    await f.client.request('POST', '/grants', { delegation: initial });
    const old = await previous.client.connect(), good = await healthy.client.connect(), owner = await f.client.connect();
    const api = new AgentNetClient(f.relay.url, guest, f.certificate, f.rootPublicKey, initial);
    const g = await api.connect();
    f.uplinks.push(old, good, owner, g);
    const source = 'guest:' + initial.id;
    const first = nextPacket(old);
    g.send('previous', Buffer.of(1));
    expect(await first).toEqual([source, Buffer.of(1)]);
    const received = nextPacket(old);
    if (mode === 'expiry') at = previousUntil;
    else {
      const changed = once(g, 'directory');
      await f.client.request('POST', '/grants', { delegation: grant(false), previousSignature: initial.signature });
      await changed;
      expect(g.devices.map(view => view.certificate.deviceId)).not.toContain('previous');
    }
    at += 1_100;
    const socket = createSocket('udp4');
    cleanups.push(() => { socket.close(); });
    const sendUdp = (id: string, n: number) => socket.send(encodeUdpUp(g.udp!, BigInt(n), udpRelayPeerHash(id), Buffer.of(n)),
      f.relay.udpAddress!.port, '127.0.0.1');
    const check = async (forward: () => void, n: number) => {
      const delivered = nextPacket(good);
      forward();
      expect(await Promise.race([delivered, once(g, 'close')])).toEqual([source, Buffer.of(n)]);
    };
    await check(() => { sendUdp('previous', 2); sendUdp('healthy', 3); }, 3);
    await check(() => {
      for (let i = 0; i < 128; i++) g.send('previous', Buffer.of(4));
      g.send('healthy', Buffer.of(5));
    }, 5);
    owner.send('previous', Buffer.of(6));
    expect(await received).toEqual(['owner', Buffer.of(6)]);
    const closed = once(g, 'close');
    at += 1_900;
    if (mode === 'expiry') sendUdp('previous', 8);
    else g.send('previous', Buffer.of(7));
    expect(await closed).toEqual([1008, 'scope violation', undefined]);
    const replacement = await api.connect();
    f.uplinks.push(replacement);
    const denied = once(replacement, 'close');
    replacement.send('previous', Buffer.of(9));
    expect(await denied).toEqual([1008, 'scope violation', undefined]);
  });

  it('rejects malformed datagrams before forwarding and limits guests on the WebSocket and the UDP port as well', async () => {
    const f = await fixture(); const m = await f.join();
    const ws = new WebSocket(f.relay.url.replace(/^http/, 'ws') + API + '/ws', { headers: { authorization: authorization(f.owner, f.certificate, 'GET', API + '/ws') } });
    await once(ws, 'open'); const closed = once(ws, 'close');
    const valid = Buffer.from(encodeDatagrams('member', [Buffer.from([1, 2, 3])]));
    ws.send(Buffer.concat([valid, Buffer.from([0xff])])); expect((await closed)[0]).toBe(1008);
    const guest = generateIdentity('guest');
    const delegation = createDelegation(f.owner, f.certificate, { kind: 'shared-task', resourceId: 'task', guest });
    await f.client.request('POST', '/grants', { delegation });
    const g = await new AgentNetClient(f.relay.url, guest, f.certificate, f.rootPublicKey, delegation).connect(); f.uplinks.push(g);
    const guestClosed = once(g, 'close'); g.send('member', Buffer.from([1])); expect(await guestClosed).toEqual([1008, expect.any(String), undefined]);
    const member = await m.client.connect(); f.uplinks.push(member);
    const g2 = await new AgentNetClient(f.relay.url, guest, f.certificate, f.rootPublicKey, delegation).connect(); f.uplinks.push(g2);
    const socket = createSocket('udp4'); cleanups.push(() => { socket.close(); });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const acked = once(socket, 'message');
    socket.send(encodeUdpRegister(g2.udp!, 1n, true), f.relay.udpAddress!.port, '127.0.0.1');
    await acked;
    const udpClosed = once(g2, 'close');
    socket.send(encodeUdpUp(g2.udp!, 1n, udpRelayPeerHash('member'), Buffer.from([1])), f.relay.udpAddress!.port, '127.0.0.1');
    expect(await udpClosed).toEqual([1008, expect.any(String), undefined]);
  });

  it('serves STUN from its own UDP listener without an official traversal server', async () => {
    const f = await fixture(); const socket = createSocket('udp4'); cleanups.push(() => { socket.close(); });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const request = Buffer.alloc(20); request.writeUInt16BE(1, 0); request.writeUInt32BE(0x2112a442, 4); randomBytes(12).copy(request, 8);
    const response = once(socket, 'message'); socket.send(request, f.relay.udpAddress!.port, '127.0.0.1');
    const [bytes] = await response as [Buffer, unknown];
    expect(bytes.readUInt16BE(0)).toBe(0x0101); expect(bytes.subarray(8, 20)).toEqual(request.subarray(8, 20));
    expect(bytes.readUInt16BE(26) ^ 0x2112).toBe((socket.address() as { port: number }).port);
    expect([...bytes.subarray(28)].map((x, i) => x ^ request[4 + i]).join('.')).toBe('127.0.0.1');
  });
  it('uses an IPv6 UDP socket when an embedded host binds IPv6', async () => {
    const f = await fixture({ host: '::1' }), socket = createSocket('udp6');
    cleanups.push(() => { socket.close(); });
    await new Promise<void>((resolve) => socket.bind(0, '::1', resolve));
    const request = Buffer.alloc(20); request.writeUInt16BE(1); request.writeUInt32BE(0x2112a442, 4); randomBytes(12).copy(request, 8);
    const response = once(socket, 'message', { signal: AbortSignal.timeout(2_000) });
    socket.send(request, f.relay.udpAddress!.port, '::1');
    const [bytes] = await response as [Buffer];
    expect(bytes[25]).toBe(2); expect(bytes.readUInt16BE(26) ^ 0x2112).toBe((socket.address() as { port: number }).port);
    const mask = Buffer.concat([request.subarray(4, 8), request.subarray(8, 20)]);
    expect([...bytes.subarray(28)].map((x, i) => x ^ mask[i])).toEqual([...Buffer.alloc(15), 1]);
  });

  it('forwards optional remoteDesktopEnabled in presence and roster while keeping legacy omission and rejecting non-booleans', async () => {
    const f = await fixture();
    const a = await f.client.connect(); f.uplinks.push(a);
    const b = await f.join();
    const bUp = await b.client.connect(); f.uplinks.push(bUp);

    bUp.presence(true, [], { platform: 'win32', app: 'cindy', appVersion: '0.1.150', remoteDesktopEnabled: false });
    await vi.waitFor(async () => {
      const dir = await f.client.directory();
      expect(dir.find((d) => d.certificate.deviceId === b.identity.deviceId)?.remoteDesktopEnabled).toBe(false);
    });
    const dirFalse = await f.client.directory();
    expect(dirFalse.find((d) => d.certificate.deviceId === f.certificate.deviceId)).not.toHaveProperty('remoteDesktopEnabled');

    bUp.presence(true, [], { platform: 'win32', app: 'cindy', appVersion: '0.1.150', remoteDesktopEnabled: true });
    await vi.waitFor(async () => {
      const dir = await f.client.directory();
      expect(dir.find((d) => d.certificate.deviceId === b.identity.deviceId)?.remoteDesktopEnabled).toBe(true);
    });

    const badClosed = once(bUp, 'close');
    (bUp as unknown as { ws: { send(data: string): void } }).ws.send(
      JSON.stringify({ type: 'presence', remoteControlEnabled: true, capabilities: [], remoteDesktopEnabled: 'yes' }),
    );
    expect(await badClosed).toEqual([1008, expect.any(String), undefined]);
  });

  it('sends Date on WS upgrade 401 so a 135s-fast client calibrates once and subsequent clients succeed immediately', async () => {
    const f = await fixture();
    const fastClockOffsets = new AgentNetClockOffsetStore(() => Date.now() + 135_000);
    let upgradeRejects = 0;
    const rawFetch = fetch;
    const httpStatuses: number[] = [];
    const trackedFetch: typeof fetch = async (input, init) => {
      const response = await rawFetch(input, init);
      httpStatuses.push(response.status);
      return response;
    };
    const first = new AgentNetClient(f.relay.url, f.owner, f.certificate, f.bootstrap.rootPublicKey, undefined, {
      clockOffsets: fastClockOffsets,
      fetch: trackedFetch,
      createWebSocket: (url, options) => {
        const ws = new WebSocket(url, options);
        ws.once('unexpected-response', (_req, res) => {
          if (res.statusCode === 401 && typeof res.headers.date === 'string') upgradeRejects++;
        });
        return ws;
      },
    });
    const uplink = await first.connect();
    f.uplinks.push(uplink);
    expect(upgradeRejects).toBe(1);
    expect(Math.abs(fastClockOffsets.offsetMs(f.relay.url) + 135_000)).toBeLessThanOrEqual(5_000);

    const second = new AgentNetClient(f.relay.url, f.owner, f.certificate, f.bootstrap.rootPublicKey, undefined, {
      clockOffsets: fastClockOffsets,
      fetch: trackedFetch,
    });
    const directory = await second.directory();
    expect(directory.some((entry) => entry.certificate.deviceId === f.certificate.deviceId)).toBe(true);
    expect(httpStatuses).toEqual([200]);
  });
});

it('routes a pool guest over a native scoped socket with the group owner offline and fences revoked grants', async () => {
  const root = generateKeyPairSync('ed25519').privateKey;
  const identities = [generateIdentity('group'), generateIdentity('source'), generateIdentity('guest')];
  const certificates = identities.map(identity => issueCertificate(root, { networkId: 'account:' + identity.deviceId,
    subject: identity.deviceId, identity, role: 'owner' }));
  const f = await fixture({ mode: 'official', bootstrap: undefined, enroll: async req => {
    const certificate = certificates[Number(req.headers['x-test-device'])];
    return { certificate, rootPublicKey: publicBytes(root), networkId: certificate.networkId,
      name: 'Account network', deviceName: certificate.deviceId };
  }, sharing: {
    async authenticate(req) {
      const identity = identities[Number(req.headers['x-test-device'])];
      return { accountId: identity.deviceId, deviceId: identity.deviceId, networkId: String(req.headers['x-test-network']) };
    },
    providers: { hostCapability: 'provider-share-v1', identityCards: {
      async verify() { return { displayName: 'Unit guest', avatarUrl: null, region: 'global' as const }; },
      async inspect() { throw new Error('Unused'); },
    } },
  } });
  for (const i of [0, 1, 2]) {
    expect((await fetch(f.relay.url + API + '/enroll', { method: 'POST', headers: { 'x-test-device': String(i) }, body: '{}' })).status).toBe(200);
  }
  const clients = identities.map((identity, i) => new AgentNetClient(f.relay.url, identity, certificates[i], publicBytes(root)));
  const call = async (who: number, network: number, path: string, data?: unknown, status = 200) => {
    const target = API + '/sharing' + path, method = data ? 'POST' : 'GET';
    const body = data ? JSON.stringify(data) : '';
    const response = await fetch(f.relay.url + target, { method, headers: {
      'x-test-device': String(who), 'x-test-network': certificates[network].networkId,
      ...(who === network ? { 'x-agent-net-authorization': clients[who].header(method, target, body) } : {}),
      ...(path.startsWith('/transport') ? { 'x-agent-net-applicant':
        Buffer.from(JSON.stringify(createRequestProof(identities[who], method, target, body))).toString('base64url') } : {}),
    }, ...(body ? { body } : {}) });
    const result = await response.json();
    expect(response.status, path + ' ' + JSON.stringify(result.error)).toBe(status);
    return result;
  };
  async function share(owner: number, guest: number) {
    const link = await call(owner, owner, '/provider-shares/links', { providerId: 'unit-provider', providerLabel: 'Provider',
      deviceName: 'Host', identityCard: 'unit-card' });
    const request = await call(guest, owner, '/provider-shares/requests', { invitation: link.invitation, identityCard: 'unit-card' });
    return call(owner, owner, '/provider-shares/requests/' + request.requestId + '/approve', {});
  }
  const source = await share(1, 0);
  const { shareId, memberId } = await share(0, 2);
  const transport = (who: number, resourceId: string, member: string, status = 200) =>
    call(who, 1, '/transport', { kind: 'provider-share', resourceId, memberId: member,
      signingKey: identities[who].signingKey, transportKey: identities[who].transportKey }, status);
  await transport(0, source.shareId, source.memberId);
  const key = createHash('sha256').update('provider-group-reshare\0' + shareId + '\0' + memberId).digest('hex').slice(0, 32);
  const pin = { certificate: certificates[0], signature: signature(identities[0].signingPrivateKey,
    JSON.stringify(['cindy-agent-net/pool-route/1', shareId, memberId, certificates[1].networkId, publicBytes(root),
      'source', 'unit-provider'])) };
  const policy = { shareId, entries: [{ memberId, pin, sourceShareId: source.shareId, sourceMemberId: source.memberId,
    models: ['permitted'], limit: 1 }] };
  await call(0, 0, '/provider-shares/pool/publish', { shareId, entries: [{ ...policy.entries[0],
    pin: { ...pin, signature: signature(identities[1].signingPrivateKey, 'untrusted') } }] }, 403);
  await call(0, 0, '/provider-shares/pool/publish', policy);
  const list = () => call(2, 0, '/provider-shares/received');
  expect((await list()).shares[0]).not.toHaveProperty('poolRoutes');
  const approve = (sourceDeviceId: string, approvedAt = Date.now(), generation = 'decision-1') => call(1, 1, '/provider-shares/pool/approve', {
    sourceShareId: source.shareId, entries: [{ sourceMemberId: source.memberId, key, generation, approvedAt, sourceDeviceId }],
  });
  expect((await approve('other')).routes).toEqual([]);
  expect((await approve('group', 1)).routes).toEqual([]);
  const host = await clients[1].connect();
  f.uplinks.push(host);
  host.presence(true, ['provider-share-v1']);
  const { routes } = await approve('group');
  expect(routes).toMatchObject([{ memberId, key, guestSubject: 'guest', models: ['permitted'], limit: 1 }]);
  const { resourceId } = routes[0];
  expect((await approve('group')).routes[0].resourceId).toBe(resourceId);
  await expect.poll(async () => (await list()).shares[0]).toMatchObject({ hostOnline: false,
    poolRoutes: [{ resourceId, hostDeviceId: 'source', hostDeviceOnline: true, memberId, pin }] });
  await transport(0, resourceId, memberId, 404);
  await transport(2, source.shareId, source.memberId, 404);
  await transport(2, resourceId, memberId);
  const { delegationRequests } = await clients[1].request<{ delegationRequests: import('@cindy/agent-net-protocol').DelegationRequest[] }>('GET', '/directory');
  const csr = delegationRequests.find(item => item.resourceId === resourceId)!;
  expect(csr).toMatchObject({ hostDeviceId: 'source', scope: { memberId, guestSubject: 'guest' } });
  const grant = await clients[1].acceptDelegationRequest(csr, () => undefined);
  const visitor = new AgentNetClient(f.relay.url, identities[2], certificates[1], publicBytes(root), grant);
  const uplink = await visitor.connect();
  f.uplinks.push(uplink);
  const packet = randomBytes(64), received = nextPacket(host);
  uplink.send('source', packet);
  expect((await received)[1]).toEqual(packet);
  const closed = once(uplink, 'close');
  await call(1, 1, '/provider-shares/pool/approve', { sourceShareId: source.shareId, entries: [] });
  expect(await closed).toEqual([4410, 'access unavailable', undefined]);
  await expect(visitor.directory()).rejects.toMatchObject({ code: 'GRANT_INVALID' });
  expect((await list()).shares[0]).not.toHaveProperty('poolRoutes');
  expect((await approve('group')).routes).toEqual([]);
  const nextApproval = Date.now() + 1;
  const next = await approve('group', nextApproval, 'decision-2');
  expect(next.routes[0].resourceId).not.toBe(resourceId);
  await call(0, 0, '/provider-shares/pool/publish', { shareId, entries: [{ ...policy.entries[0], limit: 2 }] });
  await expect.poll(async () => (await list()).shares[0]).toMatchObject({ poolRoutes: [{ resourceId: next.routes[0].resourceId }] });
  const changed = await approve('group', nextApproval, 'decision-2');
  expect(changed.routes[0].resourceId).toBe(next.routes[0].resourceId);
  expect(changed.routes[0].limit).toBe(2);
  await transport(2, resourceId, memberId, 404);
  await call(0, 0, '/provider-shares/members/' + memberId + '/pause', {});
  expect((await list()).shares[0]).not.toHaveProperty('poolRoutes');
});
