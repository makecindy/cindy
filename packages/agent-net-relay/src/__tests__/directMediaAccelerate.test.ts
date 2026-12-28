import { createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECT_ACCELERATE_PREFERENCE_TTL_MS,
  DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS,
  DIRECT_UPLOAD_PROBE_CHUNK_BYTES,
  DirectMediaRouteState,
  MEDIA_TRANSFER_DIRECT,
  MEDIA_TRANSFER_HEADER,
} from '@cindy/agent-net-protocol';
import { AgentNetClient, approveJoin, createJoinRequest, pollJoin, submitJoin } from '../client.js';
import { generateIdentity, issueCertificate, publicBytes } from '../identity.js';
import { openEncryptedMedia, uploadEncryptedMedia } from '../media.js';
import { RelayMediaStorageError, type RelayMediaStorage } from '../mediaStorage.js';
import { startAgentNetRelay } from '../server.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function createAccelerateDirectStorage() {
  const objects = new Map<string, Buffer>();
  const secret = randomBytes(16);
  const counts = { primaryAppends: 0, accelerateAppends: 0, primaryReads: 0, accelerateReads: 0, relayAppends: 0, relayReads: 0 };
  const sign = (parts: string[]) => createHmac('sha256', secret).update(parts.join('\0')).digest('base64url');
  const startEndpoint = async (kind: 'primary' | 'accelerate') => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://storage');
      const id = url.pathname.slice('/objects/'.length);
      const expires = url.searchParams.get('expires') ?? '';
      const done = (status: number, headers: Record<string, string | number> = {}, body?: Buffer) => { res.writeHead(status, headers); res.end(body); };
      if (!(Number(expires) > Date.now())) return done(403);
      if (req.method === 'POST') {
        const position = url.searchParams.get('position') ?? '', md5 = String(req.headers['content-md5'] ?? '');
        const length = url.searchParams.get('length') ?? '';
        if (url.searchParams.get('sig') !== sign([kind, 'append', id, position, length, md5, expires])) return done(403);
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks), current = objects.get(id) ?? Buffer.alloc(0);
          if (body.length !== Number(length)) return done(403);
          if (createHash('md5').update(body).digest('base64') !== md5) return done(400);
          if (current.length !== Number(position)) return done(409);
          objects.set(id, Buffer.concat([current, body]));
          if (kind === 'primary') counts.primaryAppends++; else counts.accelerateAppends++;
          done(200);
        });
        return;
      }
      if (req.method !== 'GET') return done(405);
      if (url.searchParams.get('sig') !== sign([kind, 'read', id, expires])) return done(403);
      const object = objects.get(id);
      if (!object) return done(404);
      if (kind === 'primary') counts.primaryReads++; else counts.accelerateReads++;
      const match = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (!match) return done(200, { 'content-length': object.length }, object);
      const start = Number(match[1]), end = Math.min(object.length - 1, match[2] ? Number(match[2]) : object.length - 1);
      if (start >= object.length) return done(416);
      done(206, { 'content-range': `bytes ${start}-${end}/${object.length}`, 'content-length': end - start + 1 }, object.subarray(start, end + 1));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/objects/`;
  };
  const primaryBase = await startEndpoint('primary');
  const accelerateBase = await startEndpoint('accelerate');
  const flags = { invalidAccelerateExpiry: false };
  const makeAppendGrant = (kind: 'primary' | 'accelerate', id: string, offset: number, size: number, contentMd5: string) => {
    const base = kind === 'primary' ? primaryBase : accelerateBase;
    const expiresAt = Date.now() + (kind === 'accelerate' && flags.invalidAccelerateExpiry ? 60 * 60_000 : 60_000);
    const sig = sign([kind, 'append', id, String(offset), String(size), contentMd5, String(expiresAt)]);
    return { method: 'POST' as const, url: `${base}${id}?position=${offset}&length=${size}&expires=${expiresAt}&sig=${sig}`, headers: { 'content-md5': contentMd5 }, expiresAt };
  };
  const makeReadGrant = (kind: 'primary' | 'accelerate', id: string) => {
    const base = kind === 'primary' ? primaryBase : accelerateBase;
    const expiresAt = Date.now() + (kind === 'accelerate' && flags.invalidAccelerateExpiry ? 60 * 60_000 : 60_000);
    const sig = sign([kind, 'read', id, String(expiresAt)]);
    return { method: 'GET' as const, url: `${base}${id}?expires=${expiresAt}&sig=${sig}`, headers: {}, expiresAt };
  };
  const storage: RelayMediaStorage = {
    async length(id) { return objects.get(id)?.length ?? 0; },
    async append(id, offset, data) {
      counts.relayAppends++;
      const current = objects.get(id) ?? Buffer.alloc(0);
      if (current.length === offset + data.length) return current.length;
      if (current.length !== offset) throw new RelayMediaStorageError('MEDIA_OFFSET_MISMATCH');
      objects.set(id, Buffer.concat([current, Buffer.from(data)]));
      return offset + data.length;
    },
    async read(id, start, end) {
      counts.relayReads++;
      const { Readable } = await import('node:stream');
      return Readable.from([objects.get(id)!.subarray(start, end + 1)]);
    },
    async remove(id) { objects.delete(id); },
    direct: {
      append: async (id, offset, size, md5) => makeAppendGrant('primary', id, offset, size, md5),
      appendAccelerate: async (id, offset, size, md5) => makeAppendGrant('accelerate', id, offset, size, md5),
      read: async (id) => makeReadGrant('primary', id),
      readAccelerate: async (id) => makeReadGrant('accelerate', id),
    },
  };
  return { objects, counts, primaryBase, accelerateBase, flags, storage };
}

async function setupRelayFixture(
  mediaStorage: RelayMediaStorage,
  preferMediaAccelerate?: Parameters<typeof startAgentNetRelay>[0]['preferMediaAccelerate'],
) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-acc-'));
  cleanups.push(async () => {
    if (!path.resolve(dataDir).startsWith(path.join(tmpdir(), 'cindy-agent-net-acc-'))) throw new Error('UNSAFE_TEST_CLEANUP');
    await rm(dataDir, { recursive: true, force: true });
  });
  const root = generateKeyPairSync('ed25519').privateKey;
  const owner = generateIdentity('owner');
  const rootPublicKey = publicBytes(root);
  const certificate = issueCertificate(root, { networkId: 'private-net', subject: 'household', identity: owner, role: 'owner' });
  const bootstrap = { networkId: certificate.networkId, name: 'Lab', rootPublicKey, ownerCertificate: certificate };
  const relay = await startAgentNetRelay({ dataDir, bootstrap, udpPort: 0, mediaStorage, preferMediaAccelerate });
  cleanups.push(() => relay.close());
  const ownerClient = new AgentNetClient(relay.url, owner, certificate, rootPublicKey);
  const member = generateIdentity('member');
  const { joinCode } = await ownerClient.request<{ joinCode: string }>('POST', '/join-codes');
  const secret = randomBytes(32).toString('base64url');
  const joinReq = createJoinRequest(member, certificate.networkId, joinCode, 'member', secret);
  const submitted = await submitJoin(relay.url, joinReq);
  const memberCert = approveJoin(root, joinReq, secret, certificate.subject);
  await ownerClient.request('POST', '/join-requests/' + joinReq.requestId + '/approve', { certificate: memberCert });
  await pollJoin(relay.url, rootPublicKey, certificate.networkId, joinReq.requestId, submitted.pollToken);
  return { relay, owner, member, bootstrap, memberCert };
}

describe('desktop AgentNetClient direct media acceleration and pipelining', () => {
  it('switches upload from failing or timed-out primary to accelerate, remembers it, and resets on resetMediaRoutes', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    let now = Date.now();
    let failPrimary = true;
    const hitUrls: string[] = [];
    const client = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      now: () => now,
      directUploadPrimaryCutoffMs: () => 50,
      fetch: async (input, init) => {
        const url = String(input);
        hitUrls.push(url);
        if (url.startsWith(direct.primaryBase) && failPrimary) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return fetch(input, init);
      },
    });
    const first = randomBytes(16_384);
    const up1 = await uploadEncryptedMedia(client, 'member', f.member.transportKey, first.length, async (o, n) => first.subarray(o, o + n));
    expect(direct.counts.primaryAppends).toBe(0);
    expect(direct.counts.accelerateAppends).toBe(1);

    hitUrls.length = 0;
    const second = randomBytes(8_192);
    await uploadEncryptedMedia(client, 'member', f.member.transportKey, second.length, async (o, n) => second.subarray(o, o + n));
    expect(hitUrls.some(u => u.startsWith(direct.primaryBase))).toBe(false);
    expect(direct.counts.accelerateAppends).toBe(2);

    failPrimary = false;
    client.resetMediaRoutes();
    hitUrls.length = 0;
    const third = randomBytes(8_192);
    await uploadEncryptedMedia(client, 'member', f.member.transportKey, third.length, async (o, n) => third.subarray(o, o + n));
    expect(hitUrls.some(u => u.startsWith(direct.primaryBase))).toBe(true);
    expect(direct.counts.primaryAppends).toBe(1);

    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey);
    const downloaded = await openEncryptedMedia(reader, up1.id, up1.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(first);
  });

  it('probes 1 MiB first chunk on large uncalibrated uploads, promotes slow primary to accelerate, and pipelines remaining 8 MiB batches', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    let now = Date.now();
    const chunkSizes: number[] = [];
    const progress: number[] = [];
    const beforeReceipt: number[][] = [];
    const routes: Array<'primary' | 'accelerate'> = [];
    const client = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      now: () => now,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase) || url.startsWith(direct.accelerateBase)) beforeReceipt.push([...progress]);
        if (url.startsWith(direct.primaryBase)) {
          routes.push('primary');
          chunkSizes.push((init?.body as Uint8Array).byteLength);
          now += 10_000;
        } else if (url.startsWith(direct.accelerateBase)) {
          routes.push('accelerate');
          chunkSizes.push((init?.body as Uint8Array).byteLength);
        }
        return fetch(input, init);
      },
    });
    const plain = randomBytes(3 * 1024 * 1024);
    const uploaded = await uploadEncryptedMedia(client, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n),
      { onProgress: bytes => progress.push(bytes) });
    expect(beforeReceipt).toEqual([[0], [0, 1024 * 1024]]);
    expect(progress).toEqual([0, 1024 * 1024, plain.length]);
    expect(routes).toEqual(['primary', 'accelerate']);
    expect(chunkSizes[0]).toBe(DIRECT_UPLOAD_PROBE_CHUNK_BYTES);
    expect(chunkSizes[1]).toBe(2 * (1024 * 1024 + 16));

    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey);
    const downloaded = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await downloaded.arrayBuffer()).equals(plain)).toBe(true);
  });

  it('hedges slow direct downloads to accelerate, aborts primary, remembers accelerate, and falls back if accelerate fails', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    let now = Date.now();
    const uploader = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey);
    const plain = randomBytes(4096);
    const uploaded = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));

    let primarySlow = true;
    let primaryAborted = false;
    let failAccelerate = false;
    const readRoutes: Array<'primary' | 'accelerate'> = [];
    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey, undefined, {
      now: () => now,
      directReadHedgeDelayMs: 30,
      directReadTimeoutMs: 400,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          readRoutes.push('primary');
          if (primarySlow) {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => { primaryAborted = true; reject(new Error('aborted')); }, { once: true });
            });
          }
        } else if (url.startsWith(direct.accelerateBase)) {
          readRoutes.push('accelerate');
          if (failAccelerate) throw new TypeError('accelerate down');
        }
        return fetch(input, init);
      },
    });
    const res1 = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'image/png');
    expect(Buffer.from(await res1.arrayBuffer())).toEqual(plain);
    expect(readRoutes).toEqual(['primary', 'accelerate']);
    expect(primaryAborted).toBe(true);

    readRoutes.length = 0;
    const res2 = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'image/png');
    expect(Buffer.from(await res2.arrayBuffer())).toEqual(plain);
    expect(readRoutes).toEqual(['accelerate']);

    primarySlow = false;
    failAccelerate = true;
    readRoutes.length = 0;
    const res3 = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'image/png');
    expect(Buffer.from(await res3.arrayBuffer())).toEqual(plain);
    expect(readRoutes).toEqual(['accelerate', 'primary']);

    now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS + 1;
    failAccelerate = false;
    readRoutes.length = 0;
    const res4 = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'image/png');
    expect(Buffer.from(await res4.arrayBuffer())).toEqual(plain);
    expect(readRoutes).toEqual(['primary']);
  });

  it('omits over-long accelerate grants on the server without breaking primary direct transfer', async () => {
    const direct = await createAccelerateDirectStorage();
    direct.flags.invalidAccelerateExpiry = true;
    const f = await setupRelayFixture(direct.storage);
    const client = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey);
    const plain = randomBytes(4096);
    const uploaded = await uploadEncryptedMedia(client, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    const memberClient = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey);
    const resource = memberClient.path('/media/' + uploaded.id);
    const granted = await fetch(f.relay.url + resource, {
      headers: { authorization: memberClient.header('GET', resource), [MEDIA_TRANSFER_HEADER]: MEDIA_TRANSFER_DIRECT },
    });
    const payload = await granted.json() as { request?: unknown; accelerate?: unknown };
    expect(payload.request).toBeDefined();
    expect(payload.accelerate).toBeUndefined();
    expect(direct.counts.primaryAppends).toBe(1);
    expect(direct.counts.accelerateAppends).toBe(0);
  });

  it('falls back to healthy primary and clears preference when accelerate refuses uploads or downloads with 403', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    let blockPrimary = true;
    let refuseAccelerate = false;
    const uploadRoutes: Array<'primary' | 'accelerate'> = [];
    const uploader = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      directUploadPrimaryCutoffMs: () => 50,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          uploadRoutes.push('primary');
          if (blockPrimary) throw new TypeError('primary blocked');
        } else if (url.startsWith(direct.accelerateBase)) {
          uploadRoutes.push('accelerate');
          if (refuseAccelerate) return new Response('AccessDenied', { status: 403 });
        }
        return fetch(input, init);
      },
    });
    const plain = randomBytes(4096);
    const up1 = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['primary', 'accelerate']);

    blockPrimary = false;
    refuseAccelerate = true;
    uploadRoutes.length = 0;
    const up2 = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['accelerate', 'primary']);

    uploadRoutes.length = 0;
    await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['primary']);

    let blockPrimaryRead = true;
    let refuseAccelerateRead = false;
    const readRoutes: Array<'primary' | 'accelerate'> = [];
    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey, undefined, {
      directReadHedgeDelayMs: 25,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          readRoutes.push('primary');
          if (blockPrimaryRead) throw new TypeError('primary blocked');
        } else if (url.startsWith(direct.accelerateBase)) {
          readRoutes.push('accelerate');
          if (refuseAccelerateRead) return new Response('AccessDenied', { status: 403 });
        }
        return fetch(input, init);
      },
    });
    const res1 = await openEncryptedMedia(reader, up1.id, up1.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await res1.arrayBuffer())).toEqual(plain);
    expect(readRoutes).toEqual(['primary', 'accelerate']);

    blockPrimaryRead = false;
    refuseAccelerateRead = true;
    readRoutes.length = 0;
    const res2 = await openEncryptedMedia(reader, up2.id, up2.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await res2.arrayBuffer())).toEqual(plain);
    expect(readRoutes).toEqual(['accelerate', 'primary']);
  });

  it('switches to accelerate when primary sends 206 headers quickly but body stalls before first byte or mid-stream', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    const uploader = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey);
    const plain = randomBytes(8192);
    const uploaded = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));

    let stallMode: 'before-first-byte' | 'mid-body' = 'before-first-byte';
    let primaryStreamCancelled = false;
    const readRoutes: Array<'primary' | 'accelerate'> = [];
    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey, undefined, {
      directReadHedgeDelayMs: 30,
      directReadTimeoutMs: 120,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          readRoutes.push('primary');
          const real = await fetch(input, init);
          const allBytes = new Uint8Array(await real.arrayBuffer());
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              if (stallMode === 'mid-body' && allBytes.byteLength > 64) {
                controller.enqueue(allBytes.subarray(0, 64));
              }
            },
            cancel() { primaryStreamCancelled = true; },
          });
          return new Response(body, { status: real.status, statusText: real.statusText, headers: real.headers });
        }
        if (url.startsWith(direct.accelerateBase)) readRoutes.push('accelerate');
        return fetch(input, init);
      },
    });

    const firstRead = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await firstRead.arrayBuffer())).toEqual(plain);
    expect(primaryStreamCancelled).toBe(true);
    expect(readRoutes).toEqual(['primary', 'accelerate']);

    reader.resetMediaRoutes();
    stallMode = 'mid-body';
    primaryStreamCancelled = false;
    readRoutes.length = 0;
    const secondRead = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await secondRead.arrayBuffer())).toEqual(plain);
    expect(primaryStreamCancelled).toBe(true);
    expect(readRoutes).toEqual(['primary', 'accelerate']);
  });

  it('keeps the original 600s upload timeout without accelerate and shares route memory across client instances', async () => {
    const direct = await createAccelerateDirectStorage();
    const withoutAccelerate: RelayMediaStorage = {
      ...direct.storage,
      direct: {
        append: direct.storage.direct!.append,
        read: direct.storage.direct!.read,
      },
    };
    const fNoAcc = await setupRelayFixture(withoutAccelerate);
    const seenTimeouts: number[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const client = new AgentNetClient(fNoAcc.relay.url, fNoAcc.owner, fNoAcc.bootstrap.ownerCertificate, fNoAcc.bootstrap.rootPublicKey, undefined, {
        fetch: async (input, init) => {
          if (String(input).startsWith(direct.primaryBase)) {
            for (const call of setTimeoutSpy.mock.calls) {
              if (typeof call[1] === 'number') seenTimeouts.push(call[1]);
            }
          }
          return fetch(input, init);
        },
      });
      const plain = randomBytes(4096);
      await uploadEncryptedMedia(client, 'member', fNoAcc.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    } finally {
      setTimeoutSpy.mockRestore();
    }
    expect(seenTimeouts).toContain(DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS);

    const fAcc = await setupRelayFixture(direct.storage);
    const sharedRoute = new DirectMediaRouteState();
    let blockPrimary = true;
    const routes: Array<'primary' | 'accelerate'> = [];
    const makeClient = () => new AgentNetClient(fAcc.relay.url, fAcc.owner, fAcc.bootstrap.ownerCertificate, fAcc.bootstrap.rootPublicKey, undefined, {
      mediaRoute: sharedRoute,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          routes.push('primary');
          if (blockPrimary) throw new TypeError('blocked');
        } else if (url.startsWith(direct.accelerateBase)) {
          routes.push('accelerate');
        }
        return fetch(input, init);
      },
    });
    const payload = randomBytes(4096);
    await uploadEncryptedMedia(makeClient(), 'member', fAcc.member.transportKey, payload.length, async (o, n) => payload.subarray(o, o + n));
    expect(routes).toEqual(['primary', 'accelerate']);

    routes.length = 0;
    await uploadEncryptedMedia(makeClient(), 'member', fAcc.member.transportKey, payload.length, async (o, n) => payload.subarray(o, o + n));
    expect(routes).toEqual(['accelerate']);

    blockPrimary = false;
    sharedRoute.reset();
    routes.length = 0;
    await uploadEncryptedMedia(makeClient(), 'member', fAcc.member.transportKey, payload.length, async (o, n) => payload.subarray(o, o + n));
    expect(routes).toEqual(['primary']);
  });

  it('preserves relay fallback and writes once when primary is unreachable and accelerate returns 403', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    const plain1 = randomBytes(4096);
    const uploadRoutes1: Array<'primary' | 'accelerate'> = [];
    const uploader1 = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      directUploadPrimaryCutoffMs: () => 50,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          uploadRoutes1.push('primary');
          throw new TypeError('primary unreachable');
        }
        if (url.startsWith(direct.accelerateBase)) {
          uploadRoutes1.push('accelerate');
          return new Response('AccessDenied', { status: 403 });
        }
        return fetch(input, init);
      },
    });
    const uploaded1 = await uploadEncryptedMedia(uploader1, 'member', f.member.transportKey, plain1.length, async (o, n) => plain1.subarray(o, o + n));
    expect(uploadRoutes1).toEqual(['primary', 'accelerate']);
    expect(direct.counts.primaryAppends).toBe(0);
    expect(direct.counts.accelerateAppends).toBe(0);
    expect(direct.counts.relayAppends).toBe(1);

    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey);
    const read1 = await openEncryptedMedia(reader, uploaded1.id, uploaded1.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await read1.arrayBuffer()).equals(plain1)).toBe(true);

    let refuseAccelerate = false;
    const uploadRoutes2: Array<'primary' | 'accelerate'> = [];
    const uploader2 = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      directUploadPrimaryCutoffMs: () => 50,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          uploadRoutes2.push('primary');
          throw new TypeError('primary unreachable');
        }
        if (url.startsWith(direct.accelerateBase)) {
          uploadRoutes2.push('accelerate');
          if (refuseAccelerate) return new Response('AccessDenied', { status: 403 });
        }
        return fetch(input, init);
      },
    });
    const warmPlain = randomBytes(2048);
    await uploadEncryptedMedia(uploader2, 'member', f.member.transportKey, warmPlain.length, async (o, n) => warmPlain.subarray(o, o + n));
    expect(uploadRoutes2).toEqual(['primary', 'accelerate']);

    refuseAccelerate = true;
    uploadRoutes2.length = 0;
    const relayBefore = direct.counts.relayAppends;
    const plain2 = randomBytes(4096);
    const uploaded2 = await uploadEncryptedMedia(uploader2, 'member', f.member.transportKey, plain2.length, async (o, n) => plain2.subarray(o, o + n));
    expect(uploadRoutes2).toEqual(['accelerate', 'primary']);
    expect(direct.counts.relayAppends).toBe(relayBefore + 1);
    const read2 = await openEncryptedMedia(reader, uploaded2.id, uploaded2.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await read2.arrayBuffer()).equals(plain2)).toBe(true);
  });

  it('resumes from healthy primary by exact Range and clears preference when preferred accelerate stalls mid-body', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage);
    const uploader = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey);
    const plain = randomBytes(8192);
    const uploaded = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));

    let blockPrimary = true;
    let stallAccelerateMidBody = false;
    let accelerateStreamCancelled = false;
    let lastStalledLength = 0;
    const readRoutes: Array<'primary' | 'accelerate'> = [];
    const primaryRanges: Array<string | null> = [];
    const accelerateRanges: Array<string | null> = [];
    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey, undefined, {
      directReadHedgeDelayMs: 25,
      directReadTimeoutMs: 120,
      fetch: async (input, init) => {
        const url = String(input);
        const rangeHeader = new Headers(init?.headers).get('range');
        if (url.startsWith(direct.primaryBase)) {
          readRoutes.push('primary');
          primaryRanges.push(rangeHeader);
          if (blockPrimary) throw new TypeError('primary blocked');
        } else if (url.startsWith(direct.accelerateBase)) {
          readRoutes.push('accelerate');
          accelerateRanges.push(rangeHeader);
          if (stallAccelerateMidBody) {
            const real = await fetch(input, init);
            const allBytes = new Uint8Array(await real.arrayBuffer());
            lastStalledLength = allBytes.byteLength;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                if (allBytes.byteLength > 64) {
                  controller.enqueue(allBytes.subarray(0, 64));
                } else {
                  controller.enqueue(allBytes);
                  controller.close();
                }
              },
              cancel() { accelerateStreamCancelled = true; },
            });
            return new Response(body, { status: real.status, statusText: real.statusText, headers: real.headers });
          }
        }
        return fetch(input, init);
      },
    });

    const warm = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await warm.arrayBuffer()).equals(plain)).toBe(true);

    blockPrimary = false;
    stallAccelerateMidBody = true;
    readRoutes.length = 0;
    primaryRanges.length = 0;
    accelerateRanges.length = 0;
    const resumed = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await resumed.arrayBuffer()).equals(plain)).toBe(true);
    expect(accelerateStreamCancelled).toBe(true);
    expect(accelerateRanges.length).toBe(1);
    expect(primaryRanges[0]).toBe(`bytes=64-${lastStalledLength - 1}`);
    expect(readRoutes).toEqual(['accelerate', 'primary']);

    readRoutes.length = 0;
    primaryRanges.length = 0;
    const nextRead = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await nextRead.arrayBuffer()).equals(plain)).toBe(true);
    expect(readRoutes).toEqual(['primary']);

    blockPrimary = true;
    stallAccelerateMidBody = false;
    const warmRange = await reader.mediaResponse(uploaded.id, 'bytes=100-511');
    const expectedRangeBytes = Buffer.from(await warmRange.arrayBuffer());
    expect(expectedRangeBytes.length).toBe(412);

    blockPrimary = false;
    stallAccelerateMidBody = true;
    accelerateStreamCancelled = false;
    readRoutes.length = 0;
    primaryRanges.length = 0;
    accelerateRanges.length = 0;
    const resumedRange = await reader.mediaResponse(uploaded.id, 'bytes=100-511');
    expect(Buffer.from(await resumedRange.arrayBuffer()).equals(expectedRangeBytes)).toBe(true);
    expect(accelerateStreamCancelled).toBe(true);
    expect(accelerateRanges).toEqual(['bytes=100-511']);
    expect(primaryRanges).toEqual(['bytes=164-511']);
    expect(readRoutes).toEqual(['accelerate', 'primary']);
  });

  it('uses accelerate on packet 1 without 1 MiB probe when server hints preferAccelerate, returns to primary when hint clears, and ignores throwing hints', async () => {
    const direct = await createAccelerateDirectStorage();
    let preferHint = true;
    const f = await setupRelayFixture(direct.storage, () => preferHint);
    const uploadRoutes: Array<'primary' | 'accelerate'> = [];
    const uploadSizes: number[] = [];
    const uploader = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          uploadRoutes.push('primary');
          uploadSizes.push((init?.body as Uint8Array).byteLength);
        } else if (url.startsWith(direct.accelerateBase)) {
          uploadRoutes.push('accelerate');
          uploadSizes.push((init?.body as Uint8Array).byteLength);
        }
        return fetch(input, init);
      },
    });
    const largePlain = randomBytes(3 * 1024 * 1024);
    const uploaded = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, largePlain.length, async (o, n) => largePlain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['accelerate']);
    expect(uploadSizes).toEqual([221 + 3 * (1024 * 1024 + 16)]);

    const readRoutes: Array<'primary' | 'accelerate'> = [];
    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey, undefined, {
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) readRoutes.push('primary');
        else if (url.startsWith(direct.accelerateBase)) readRoutes.push('accelerate');
        return fetch(input, init);
      },
    });
    const read1 = await openEncryptedMedia(reader, uploaded.id, uploaded.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await read1.arrayBuffer()).equals(largePlain)).toBe(true);
    expect(readRoutes).toEqual(['accelerate']);

    preferHint = false;
    uploadRoutes.length = 0;
    const smallPlain = randomBytes(4096);
    const uploaded2 = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, smallPlain.length, async (o, n) => smallPlain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['primary']);

    readRoutes.length = 0;
    const read2 = await openEncryptedMedia(reader, uploaded2.id, uploaded2.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await read2.arrayBuffer()).equals(smallPlain)).toBe(true);
    expect(readRoutes).toEqual(['primary']);

    const fThrow = await setupRelayFixture(direct.storage, () => {
      throw new Error('geoip lookup boom');
    });
    const throwRoutes: Array<'primary' | 'accelerate'> = [];
    const throwClient = new AgentNetClient(fThrow.relay.url, fThrow.owner, fThrow.bootstrap.ownerCertificate, fThrow.bootstrap.rootPublicKey, undefined, {
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) throwRoutes.push('primary');
        else if (url.startsWith(direct.accelerateBase)) throwRoutes.push('accelerate');
        return fetch(input, init);
      },
    });
    await uploadEncryptedMedia(throwClient, 'member', fThrow.member.transportKey, smallPlain.length, async (o, n) => smallPlain.subarray(o, o + n));
    expect(throwRoutes).toEqual(['primary']);
  });

  it('suppresses persistent server preferAccelerate hint after accelerate 403 and recovers after resetMediaRoutes', async () => {
    const direct = await createAccelerateDirectStorage();
    const f = await setupRelayFixture(direct.storage, () => true);
    let now = Date.now();
    let refuseAccelerate = true;
    let slowPrimaryUpload = false;
    const uploadRoutes: Array<'primary' | 'accelerate'> = [];
    const uploader = new AgentNetClient(f.relay.url, f.owner, f.bootstrap.ownerCertificate, f.bootstrap.rootPublicKey, undefined, {
      now: () => now,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          uploadRoutes.push('primary');
          if (slowPrimaryUpload) now += 5_000;
        } else if (url.startsWith(direct.accelerateBase)) {
          uploadRoutes.push('accelerate');
          if (refuseAccelerate) return new Response('AccessDenied', { status: 403 });
        }
        return fetch(input, init);
      },
    });
    const plain = randomBytes(4096);
    const up1 = await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['accelerate', 'primary']);

    slowPrimaryUpload = true;
    uploadRoutes.length = 0;
    await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['primary']);

    uploadRoutes.length = 0;
    await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['primary']);

    slowPrimaryUpload = false;
    refuseAccelerate = false;
    uploader.resetMediaRoutes();
    uploadRoutes.length = 0;
    await uploadEncryptedMedia(uploader, 'member', f.member.transportKey, plain.length, async (o, n) => plain.subarray(o, o + n));
    expect(uploadRoutes).toEqual(['accelerate']);

    let refuseAccelerateRead = true;
    const readRoutes: Array<'primary' | 'accelerate'> = [];
    const reader = new AgentNetClient(f.relay.url, f.member, f.memberCert, f.bootstrap.rootPublicKey, undefined, {
      now: () => now,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.startsWith(direct.primaryBase)) {
          readRoutes.push('primary');
        } else if (url.startsWith(direct.accelerateBase)) {
          readRoutes.push('accelerate');
          if (refuseAccelerateRead) return new Response('AccessDenied', { status: 403 });
        }
        return fetch(input, init);
      },
    });
    const r1 = await openEncryptedMedia(reader, up1.id, up1.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await r1.arrayBuffer()).equals(plain)).toBe(true);
    expect(readRoutes).toEqual(['accelerate', 'primary']);

    readRoutes.length = 0;
    const r2 = await openEncryptedMedia(reader, up1.id, up1.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await r2.arrayBuffer()).equals(plain)).toBe(true);
    expect(readRoutes).toEqual(['primary']);

    refuseAccelerateRead = false;
    now += DIRECT_ACCELERATE_PREFERENCE_TTL_MS + 1;
    readRoutes.length = 0;
    const r3 = await openEncryptedMedia(reader, up1.id, up1.headerSha256, undefined, 'application/octet-stream');
    expect(Buffer.from(await r3.arrayBuffer()).equals(plain)).toBe(true);
    expect(readRoutes).toEqual(['accelerate']);
  });
});
