import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rmdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { connect as connectTcp, Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  acceptRelayDeviceCert,
  buildRelayJoinLink,
  computeRelayPairProof,
  createRelayJoinIdentity,
  createRelayPairSecret,
  createRelaySigningKey,
  fetchRelayCertificates,
  fetchRelayInfo,
  issueRelayDeviceCert,
  parseRelayJoinLink,
  parseDesktopIceConfig,
  RelayJoinError,
  remoteDesktopVideoIcePath,
  resolveDesktopVideoIceConfig,
  selectDesktopAnswerIce,
  submitRelayPairRequest,
  waitForRelayApproval,
  type RelayFetch,
} from '@cindy/device-link';
import { nodeRelayAuthCrypto as crypto } from '@cindy/device-link/node-relay-crypto';
import type { Envelope } from '@cindy/device-link-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { createDeviceCredential, initializeRelay, startRelayServer, type RelayServerHandle } from '../index';
import { startChallengeServer } from '../certificates';
import { turnIceConfig } from '../turn';
import { DEFAULT_MEDIA_LIMITS, MediaStore } from '../media';
import { RelayStore, STATE_FILE } from '../store';

const OWNER_USER = 'user-owner';
const OWNER_DEVICE = 'owner-desktop';
const HOUR = 60 * 60 * 1000;

interface Harness {
  base: string;
  relayId: string;
  ownerCredential: string;
  ownerKey: { seed: string; publicKey: string };
  dataDir: string;
  clock: { now: number };
  handle: RelayServerHandle;
  restart(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: { publicUrl?: string; trustProxyHeaders?: boolean; agentNet?: boolean;
  turnUrl?: string; turnReady?: (relayId: string) => Promise<boolean> } = {}): Promise<Harness> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-test-'));
  const owner = createDeviceCredential();
  const ownerKey = createRelaySigningKey(crypto);
  const relayId = randomUUID();
  await initializeRelay({
    dataDir,
    name: 'Test relay',
    ownerUserId: OWNER_USER,
    ownerDeviceId: OWNER_DEVICE,
    ownerDeviceName: 'Owner Mac',
    ownerCredentialHash: owner.credentialHash,
    relayId,
    ownerPublicKey: ownerKey.publicKey,
    ownerCert: issueRelayDeviceCert(crypto, ownerKey.seed, {
      relayId,
      deviceId: OWNER_DEVICE,
      publicKey: ownerKey.publicKey,
      role: 'owner',
      issuedAt: 1,
    }),
  });
  const clock = { now: Date.UTC(2026, 9, 28) };
  const start = () => startRelayServer({ ...options, dataDir, port: 0, now: () => clock.now });
  const harness: Harness = {
    base: '',
    relayId,
    ownerCredential: owner.credential,
    ownerKey,
    dataDir,
    clock,
    handle: await start(),
    async restart() {
      await harness.handle.close();
      harness.handle = await start();
      harness.base = harness.handle.localUrl;
    },
  };
  harness.base = harness.handle.localUrl;
  cleanups.push(async () => {
    await harness.handle.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return harness;
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: { credential?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.credential) headers.authorization = `CindyRelay ${options.credential}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function deviceKeys(h: Harness, deviceId: string) {
  const key = createRelaySigningKey(crypto);
  const proof = computeRelayPairProof(crypto, createRelayPairSecret(crypto), { relayId: h.relayId, deviceId, publicKey: key.publicKey });
  return { publicKey: key.publicKey, proof };
}

function memberCert(h: Harness, deviceId: string, publicKey: string) {
  return issueRelayDeviceCert(crypto, h.ownerKey.seed, { relayId: h.relayId, deviceId, publicKey, role: 'member', issuedAt: 2 });
}

async function pair(h: Harness, deviceId: string): Promise<string> {
  const code = await api(h.base, 'POST', '/api/device-link/relay/admin/join-codes', { credential: h.ownerCredential });
  const keys = deviceKeys(h, deviceId);
  const submitted = await api(h.base, 'POST', '/api/device-link/relay/pair', {
    body: { code: code.json.code, deviceId, deviceName: deviceId, platform: 'ios', appVersion: '1.0.0', accountUserId: OWNER_USER, ...keys },
  });
  expect(submitted.status).toBe(200);
  await api(h.base, 'POST', `/api/device-link/relay/admin/pair-requests/${submitted.json.requestId}/approve`, {
    credential: h.ownerCredential,
    body: { cert: memberCert(h, deviceId, keys.publicKey) },
  });
  const polled = await api(h.base, 'GET', `/api/device-link/relay/pair/${submitted.json.requestId}`, {
    headers: { 'x-cindy-relay-poll-token': submitted.json.pollToken },
  });
  expect(polled.json.status).toBe('approved');
  return polled.json.credential as string;
}

interface Peer {
  ws: WebSocket;
  frames: Envelope[];
  waitFor(match: (env: Envelope) => boolean): Promise<Envelope>;
  closed: Promise<{ code: number; reason: string }>;
  send(env: Record<string, unknown>): void;
}

function openSocket(base: string, authorization?: string): { ws: WebSocket; peer: Peer } {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/device-link/ws`, {
    headers: authorization ? { authorization } : {},
  });
  ws.on('error', () => undefined);
  const frames: Envelope[] = [];
  const waiters: Array<{ match: (env: Envelope) => boolean; resolve: (env: Envelope) => void }> = [];
  ws.on('message', (data) => {
    const env = JSON.parse(String(data)) as Envelope;
    frames.push(env);
    for (const waiter of [...waiters]) {
      if (!waiter.match(env)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(env);
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  cleanups.push(async () => {
    ws.terminate();
  });
  const peer: Peer = {
    ws,
    frames,
    closed,
    waitFor(match) {
      const existing = frames.find(match);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
    send(env) {
      ws.send(JSON.stringify(env));
    },
  };
  return { ws, peer };
}

async function connect(h: Harness, credential: string, remoteControlEnabled: boolean): Promise<Peer> {
  const { ws, peer } = openSocket(h.base, `CindyRelay ${credential}`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade rejected ${res.statusCode}`)));
  });
  peer.send({
    v: 1,
    kind: 'hello',
    payload: { deviceName: 'Device', platform: 'darwin', appVersion: '0.0.0-test', remoteControlEnabled, busy: false },
  });
  await peer.waitFor((env) => env.kind === 'hello-ack');
  return peer;
}

function upgradeStatus(base: string, authorization?: string): Promise<number> {
  const { ws } = openSocket(base, authorization);
  return new Promise((resolve) => {
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.once('open', () => resolve(101));
  });
}

function rawRequest(port: number, upgrade = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: '127.0.0.1', port }, () => {
      socket.end(`GET http://[ HTTP/1.1\r\nHost: relay.invalid\r\nConnection: ${upgrade ? 'Upgrade' : 'close'}\r\n${upgrade ? 'Upgrade: websocket\r\n' : ''}\r\n`);
    });
    let response = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => { response += chunk; });
    socket.once('error', reject);
    socket.once('end', () => resolve(response));
  });
}

describe('device-link relay wire contract', () => {
  it('issues the password accepted by the pinned eturnal TURN REST verifier', () => {
    const result = turnIceConfig('turns:relay.example.test:443?transport=tcp',
      'interop-fixture-key', 'test-device', Date.UTC(2030, 0, 1));
    expect(result.iceServers[0]).toMatchObject({
      username: '1893459600:d2c0f957e8a9d9ff5cb17ea8',
      credential: 'e601L2VheqM4W5GgQvXRAnhtXfg=',
    });
  });
  it('issues scoped ICE tickets to paired devices only after media is ready', async () => {
    let ready = false;
    const endpoint = 'turns:relay.example.test:443?transport=tcp';
    const h = await setup({ turnUrl: endpoint, turnReady: async () => ready });
    const get = (credential?: string) => api(h.base, 'GET', '/api/device-link/ice-servers', { credential });
    expect((await get(h.ownerCredential)).status).toBe(404);
    ready = true;
    expect((await get()).status).toBe(401);
    const member = await pair(h, 'media-viewer');
    const owner = await get(h.ownerCredential), viewer = await get(member);
    const entries = parseDesktopIceConfig(viewer.json, h.clock.now);
    expect(entries[0].urls).toContain(endpoint);
    expect(entries[0].urls.some(url => url.startsWith('stun:'))).toBe(true);
    expect(entries[0].credential).not.toBe(owner.json.iceServers[0].credential);
    expect((await get(member)).json).toEqual(viewer.json);
    expect((await api(h.base, 'GET', remoteDesktopVideoIcePath('test-device'), { credential: member })).json)
      .toEqual(viewer.json);
    await api(h.base, 'DELETE', '/api/device-link/devices/media-viewer', { credential: h.ownerCredential });
    expect((await get(member)).status).toBe(401);
  });
  it('authenticates the peer-scoped ICE route and retains its deliberate 404 fallback', async () => {
    const h = await setup();
    const route = remoteDesktopVideoIcePath('peer+/=');
    expect((await api(h.base, 'GET', route)).status).toBe(401);
    const response = await api(h.base, 'GET', route, { credential: h.ownerCredential });
    expect(response.status).toBe(404);
    const configured = await resolveDesktopVideoIceConfig(async () => {
      throw Object.assign(new Error('API response'), { status: response.status });
    });
    expect(selectDesktopAnswerIce(configured).kind).toBe('stun');
    expect(selectDesktopAnswerIce(configured, undefined, 'relay')).toMatchObject({
      kind: 'stun',
      iceTransportPolicy: 'all',
      hasTurn: false,
    });
  });
  it('keeps in-flight uploads in the storage quota until completion or failure', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-quota-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let now = 1;
    const store = new MediaStore(dir, 'test-signing-key', { ...DEFAULT_MEDIA_LIMITS, maxTotalBytes: 100 }, () => now);
    await store.init();
    const input = { size: 100, ext: 'bin', contentType: 'application/octet-stream' };
    const target = store.presignPut(input, 'http://relay.invalid');
    const stream = Object.assign(new PassThrough(), { method: 'PUT', headers: { 'content-length': '100' } });
    const response = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;
    const uploading = store.handleBlobRequest(stream as unknown as IncomingMessage, response, new URL(target.putUrl));
    expect(store.stats).toEqual({ usedBytes: 0, reservedBytes: 100 });
    now += DEFAULT_MEDIA_LIMITS.urlTtlMs + 1;
    expect(() => store.presignPut(input, 'http://relay.invalid')).toThrow(expect.objectContaining({ code: 'QUOTA_EXCEEDED' }));
    stream.end(Buffer.alloc(100));
    await uploading;
    expect(store.stats).toEqual({ usedBytes: 100, reservedBytes: 0 });
    await store.delete(target.key);
    const retry = store.presignPut(input, 'http://relay.invalid');
    const failing = Object.assign(new PassThrough(), { method: 'PUT', headers: { 'content-length': '100' } });
    const failed = store.handleBlobRequest(failing as unknown as IncomingMessage, response, new URL(retry.putUrl));
    const rejected = expect(failed).rejects.toMatchObject({ code: 'INTERNAL' });
    failing.destroy(new Error('upload interrupted'));
    await rejected;
    expect(store.stats).toEqual({ usedBytes: 0, reservedBytes: 0 });
    expect(() => store.presignPut(input, 'http://relay.invalid')).not.toThrow();
  });
  it('releases an object quota once when deletes overlap the expiry sweep', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-relay-delete-quota-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let now = 1;
    const store = new MediaStore(dir, 'test-signing-key', { ...DEFAULT_MEDIA_LIMITS, maxTotalBytes: 200 }, () => now);
    await store.init();
    const base = 'http://relay.invalid';
    const upload = async () => {
      const target = store.presignPut({ size: 100, ext: 'bin', contentType: 'application/octet-stream' }, base);
      const stream = Object.assign(new PassThrough(), { method: 'PUT', headers: { 'content-length': '100' } });
      const response = { writeHead: () => {}, end: () => {} } as unknown as ServerResponse;
      const uploading = store.handleBlobRequest(stream as unknown as IncomingMessage, response, new URL(target.putUrl));
      stream.end(Buffer.alloc(100));
      await uploading;
      return target.key;
    };
    const expired = await upload();
    now += DEFAULT_MEDIA_LIMITS.objectTtlMs + 1;
    const retained = await upload();
    await Promise.all([...Array.from({ length: 16 }, () => store.delete(expired)), store.sweep()]);
    expect(store.stats).toEqual({ usedBytes: 100, reservedBytes: 0 });
    await expect(store.presignGet(retained, base)).resolves.toMatchObject({ getUrl: expect.any(String) });
    expect(() => store.presignPut({ size: 200, ext: 'bin', contentType: 'application/octet-stream' }, base))
      .toThrow(expect.objectContaining({ code: 'QUOTA_EXCEEDED' }));
    expect(() => store.presignPut({ size: 100, ext: 'bin', contentType: 'application/octet-stream' }, base)).not.toThrow();
  });

  it('rejects malformed HTTP targets on relay, WebSocket and ACME ports without stopping the servers', async () => {
    const h = await setup();
    expect(await rawRequest(h.handle.port)).toMatch(/^HTTP\/1\.1 400 /);
    expect(await rawRequest(h.handle.port, true)).toMatch(/^HTTP\/1\.1 400 /);
    expect((await fetch(h.base + '/api/device-link/relay/info')).status).toBe(200);
    const challenge = await startChallengeServer({ host: '127.0.0.1', port: 0, challenges: new Map([['test-token', 'test-answer']]) });
    cleanups.push(() => challenge.close());
    expect(await rawRequest(challenge.port)).toMatch(/^HTTP\/1\.1 400 /);
    const response = await fetch(`http://127.0.0.1:${challenge.port}/.well-known/acme-challenge/test-token`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('test-answer');
  });
  it('authenticates with CindyRelay credentials only and binds identity to the credential', async () => {
    const h = await setup();
    expect(await upgradeStatus(h.base)).toBe(401);
    expect(await upgradeStatus(h.base, `CindyRelay ${'x'.repeat(43)}`)).toBe(401);
    expect(await upgradeStatus(h.base, `Bearer ${h.ownerCredential}`)).toBe(401);

    const owner = await connect(h, h.ownerCredential, true);
    const ack = owner.frames.find((env) => env.kind === 'hello-ack')!;
    expect(ack.payload).toEqual({
      serverProtocolVersion: 1,
      deviceId: OWNER_DEVICE,
      userId: OWNER_USER,
      capabilities: [],
    });
    const rest = await api(h.base, 'GET', '/api/device-link/devices', { credential: 'y'.repeat(43) });
    expect(rest.status).toBe(401);
    expect(rest.json.error.code).toBe('RELAY_CREDENTIAL_INVALID');
  });

  it('routes tunnel frames with a relay-assigned src and reports routing failures', async () => {
    const h = await setup();
    const phoneCredential = await pair(h, 'phone-1');
    const host = await connect(h, h.ownerCredential, true);
    const phone = await connect(h, phoneCredential, false);

    const auth = { t: 1, b: 'boot-id-0123456789', c: 1, s: 'sig' };
    phone.send({ v: 1, kind: 'invoke', id: 'req-1', src: 'forged-device', dst: OWNER_DEVICE, payload: { channel: 'x', args: [] }, auth });
    const delivered = await host.waitFor((env) => env.kind === 'invoke' && env.id === 'req-1');
    expect(delivered.src).toBe('phone-1');
    expect(delivered.payload).toEqual({ channel: 'x', args: [] });
    expect((delivered as Envelope & { auth?: unknown }).auth).toEqual(auth);

    const editablePayload = {
      channel: 'device-link:remote-desktop:v1',
      args: [{ op: 'editableClick', lease: 'desktop-lease', sequence: 7 }],
    };
    phone.send({ v: 1, kind: 'invoke', id: 'editable-click', dst: OWNER_DEVICE, payload: editablePayload, auth });
    const editableRequest = await host.waitFor(env => env.kind === 'invoke' && env.id === 'editable-click');
    expect(editableRequest.payload).toEqual(editablePayload);
    expect((editableRequest as Envelope & { auth?: unknown }).auth).toEqual(auth);
    for (const editable of [false, true]) {
      const id = `editable-result-${editable}`;
      host.send({ v: 1, kind: 'invoke-result', id, dst: 'phone-1', payload: { ok: true, result: { editable } } });
      const response = await phone.waitFor(env => env.kind === 'invoke-result' && env.id === id);
      expect(response.payload).toEqual({ ok: true, result: { editable } });
    }

    for (const [index, result] of [
      { prompt: null }, { prompt: null, retryable: true }, { prompt: 'Recovered recommendation' },
    ].entries()) {
      const id = `prediction-result-${index}`;
      host.send({ v: 1, kind: 'invoke-result', id, dst: 'phone-1', payload: { ok: true, result } });
      const response = await phone.waitFor(env => env.kind === 'invoke-result' && env.id === id);
      expect(response.src).toBe(OWNER_DEVICE);
      expect(response.payload).toEqual({ ok: true, result });
    }

    const cases: Array<{ frame: Record<string, unknown>; code: string }> = [
      { frame: { v: 1, kind: 'invoke', id: 'req-2', dst: 'nobody', payload: {} }, code: 'DEVICE_OFFLINE' },
      { frame: { v: 1, kind: 'link-open', id: 'req-3', dst: 'phone-1', payload: {} }, code: 'REMOTE_DISABLED' },
      {
        frame: { v: 1, kind: 'invoke', id: 'req-4', dst: OWNER_DEVICE, sharedTask: { taskId: 't' }, payload: {} },
        code: 'BAD_REQUEST',
      },
      { frame: { v: 1, kind: 'invoke', id: 'req-5', dst: OWNER_DEVICE, payload: {}, auth: 'not-an-object' }, code: 'BAD_REQUEST' },
    ];
    for (const { frame, code } of cases) {
      const sender = frame.dst === 'phone-1' ? host : phone;
      sender.send(frame);
      const error = await sender.waitFor((env) => env.kind === 'relay-error' && env.id === frame.id);
      expect((error.payload as { code: string }).code).toBe(code);
    }
    host.send({ v: 1, kind: 'push', id: 'push-1', dst: 'phone-1', payload: { channel: 'evt' } });
    expect((await phone.waitFor((env) => env.kind === 'push' && env.id === 'push-1')).src).toBe(OWNER_DEVICE);
    expect(host.frames.some((env) => env.kind === 'invoke' && env.id === 'req-4')).toBe(false);
  });

  it('closes on protocol version mismatch with a reason clients classify as version', async () => {
    const h = await setup();
    const { ws, peer } = openSocket(h.base, `CindyRelay ${h.ownerCredential}`);
    await new Promise((resolve) => ws.once('open', resolve));
    peer.send({ v: 2, kind: 'hello', payload: {} });
    const closed = await peer.closed;
    expect(closed.code).toBe(4400);
    expect(closed.reason).toContain('version');
  });
});

describe('pairing and administration', () => {
  it.each([
    [true, '203.0.113.20', '203.0.113.21', 200, undefined],
    [false, '203.0.113.20', '203.0.113.21', 429, undefined],
    [true, '203.0.113.20, 127.0.0.1', '203.0.113.21, 127.0.0.1', 429, undefined],
    [true, '203.0.113.20', '203.0.113.21', 429, '198.51.100.2'],
  ] as const)('isolates pairing sources only for explicit trusted proxies (%s, %s, %s, %s, peer=%s)', async (trustProxyHeaders, attacker, visitor, expected, peer) => {
    const h = await setup({ trustProxyHeaders });
    if (peer) {
      const transport = Socket.prototype as unknown as { _getpeername(): { address: string } };
      vi.spyOn(transport, '_getpeername').mockReturnValue({ address: peer });
    }
    for (let i = 0; i < 20; i++) {
      expect((await api(h.base, 'POST', '/api/device-link/relay/pair', {
        body: {}, headers: { 'x-forwarded-for': attacker },
      })).status).toBe(400);
    }
    const code = (await api(h.base, 'POST', '/api/device-link/relay/admin/join-codes', { credential: h.ownerCredential })).json.code;
    const result = await api(h.base, 'POST', '/api/device-link/relay/pair', {
      headers: { 'x-forwarded-for': visitor },
      body: { code, deviceId: 'source-check', deviceName: 'Phone', accountUserId: OWNER_USER, ...deviceKeys(h, 'source-check') },
    });
    expect(result.status).toBe(expected);
  });

  it('admits a device only through a one-time join code and the owner approval', async () => {
    const h = await setup();
    const code = (await api(h.base, 'POST', '/api/device-link/relay/admin/join-codes', { credential: h.ownerCredential })).json.code;
    const keys = deviceKeys(h, 'laptop-2');
    const request = { code, deviceId: 'laptop-2', deviceName: 'Laptop', platform: 'win32', appVersion: '1.0.0', ...keys };

    const wrongAccount = await api(h.base, 'POST', '/api/device-link/relay/pair', { body: { ...request, accountUserId: 'someone-else' } });
    expect(wrongAccount.json.error.code).toBe('ACCOUNT_MISMATCH');
    const submitted = await api(h.base, 'POST', '/api/device-link/relay/pair', { body: { ...request, accountUserId: OWNER_USER } });
    expect(submitted.status).toBe(200);
    expect(submitted.json.verifyCode).toMatch(/^\d{4}$/);
    const reused = await api(h.base, 'POST', '/api/device-link/relay/pair', { body: { ...request, accountUserId: OWNER_USER } });
    expect(reused.status).toBe(403);

    const pollPath = `/api/device-link/relay/pair/${submitted.json.requestId}`;
    const pollHeaders = { 'x-cindy-relay-poll-token': submitted.json.pollToken };
    expect((await api(h.base, 'GET', pollPath, { headers: pollHeaders })).json).toEqual({ status: 'pending' });
    expect((await api(h.base, 'GET', pollPath, { headers: { 'x-cindy-relay-poll-token': 'wrong' } })).status).toBe(403);

    const pending = await api(h.base, 'GET', '/api/device-link/relay/admin/pair-requests', { credential: h.ownerCredential });
    expect(pending.json.requests).toMatchObject([{ deviceId: 'laptop-2', verifyCode: submitted.json.verifyCode, ...keys }]);
    const approvePath = `/api/device-link/relay/admin/pair-requests/${submitted.json.requestId}/approve`;
    expect((await api(h.base, 'POST', approvePath, { credential: h.ownerCredential, body: {} })).status).toBe(400);
    const otherKey = createRelaySigningKey(crypto).publicKey;
    expect(
      (await api(h.base, 'POST', approvePath, { credential: h.ownerCredential, body: { cert: memberCert(h, 'laptop-2', otherKey) } })).status,
    ).toBe(400);
    expect((await api(h.base, 'GET', pollPath, { headers: pollHeaders })).json).toEqual({ status: 'pending' });
    await api(h.base, 'POST', approvePath, { credential: h.ownerCredential, body: { cert: memberCert(h, 'laptop-2', keys.publicKey) } });
    const approved = await api(h.base, 'GET', pollPath, { headers: pollHeaders });
    expect(approved.json.status).toBe('approved');
    expect(approved.json.cert).toMatchObject({ deviceId: 'laptop-2', publicKey: keys.publicKey, role: 'member' });
    expect((await api(h.base, 'GET', pollPath, { headers: pollHeaders })).json).toEqual({ status: 'expired' });
    const devices = await api(h.base, 'GET', '/api/device-link/devices', { credential: approved.json.credential });
    expect(devices.json.devices.map((d: { deviceId: string; isSelf: boolean }) => [d.deviceId, d.isSelf])).toEqual([
      [OWNER_DEVICE, false],
      ['laptop-2', true],
    ]);
  });

  it('gives nothing for rejected requests and expired join codes', async () => {
    const h = await setup();
    const codes = [];
    for (let i = 0; i < 2; i++) {
      codes.push((await api(h.base, 'POST', '/api/device-link/relay/admin/join-codes', { credential: h.ownerCredential })).json.code);
    }
    const body = { deviceId: 'phone-x', deviceName: 'Phone', accountUserId: OWNER_USER, ...deviceKeys(h, 'phone-x') };
    const submitted = await api(h.base, 'POST', '/api/device-link/relay/pair', { body: { ...body, code: codes[0] } });
    await api(h.base, 'POST', `/api/device-link/relay/admin/pair-requests/${submitted.json.requestId}/reject`, {
      credential: h.ownerCredential,
    });
    const polled = await api(h.base, 'GET', `/api/device-link/relay/pair/${submitted.json.requestId}`, {
      headers: { 'x-cindy-relay-poll-token': submitted.json.pollToken },
    });
    expect(polled.json).toEqual({ status: 'rejected' });

    h.clock.now += 11 * 60 * 1000;
    const expired = await api(h.base, 'POST', '/api/device-link/relay/pair', { body: { ...body, code: codes[1] } });
    expect(expired.status).toBe(403);
    const devices = await api(h.base, 'GET', '/api/device-link/devices', { credential: h.ownerCredential });
    expect(devices.json.devices).toHaveLength(1);
  });

  it('lets only the owner manage the relay and disconnects removed devices for good', async () => {
    const h = await setup();
    const memberA = await pair(h, 'member-a');
    const memberB = await pair(h, 'member-b');
    for (const [method, pathname] of [
      ['POST', '/api/device-link/relay/admin/join-codes'],
      ['GET', '/api/device-link/relay/admin/pair-requests'],
      ['GET', '/api/device-link/relay/admin/status'],
      ['DELETE', '/api/device-link/devices/member-b'],
      ['DELETE', `/api/device-link/devices/${OWNER_DEVICE}`],
    ]) {
      expect((await api(h.base, method, pathname, { credential: memberA })).status).toBe(403);
    }

    const socketB = await connect(h, memberB, false);
    const removed = await api(h.base, 'DELETE', '/api/device-link/devices/member-b', { credential: h.ownerCredential });
    expect(removed.json).toEqual({ deviceId: 'member-b', deleted: true });
    expect((await socketB.closed).code).toBe(4410);
    expect(await upgradeStatus(h.base, `CindyRelay ${memberB}`)).toBe(401);
    expect((await api(h.base, 'DELETE', '/api/device-link/devices/member-a', { credential: memberA })).status).toBe(200);
  });

  it('keeps credentials and device names across a restart', async () => {
    const h = await setup();
    const member = await pair(h, 'member-p');
    await api(h.base, 'PATCH', '/api/device-link/devices/member-p', { credential: h.ownerCredential, body: { name: 'Work phone' } });
    await h.restart();
    const devices = await api(h.base, 'GET', '/api/device-link/devices', { credential: member });
    expect(devices.status).toBe(200);
    expect(devices.json.devices.find((d: { deviceId: string }) => d.deviceId === 'member-p').name).toBe('Work phone');
  });
});

describe('joining through the shared client helpers (Desktop / Mobile path)', () => {
  const relayFetch: RelayFetch = (url, init) => fetch(url, init);
  const device = { deviceId: 'phone-j', deviceName: 'Phone', platform: 'ios', appVersion: '1.0.0', accountUserId: OWNER_USER };

  async function joinLink(h: Harness, ownerPublicKey = h.ownerKey.publicKey) {
    const code = (await api(h.base, 'POST', '/api/device-link/relay/admin/join-codes', { credential: h.ownerCredential })).json.code;
    const pairSecret = createRelayPairSecret(crypto);
    return parseRelayJoinLink(buildRelayJoinLink({ baseUrl: h.base, code, ownerPublicKey, pairSecret, app: 'cindycn' }))!;
  }

  async function approveAsOwner(h: Harness, requestId: string, deviceId: string) {
    const pending = await api(h.base, 'GET', '/api/device-link/relay/admin/pair-requests', { credential: h.ownerCredential });
    const request = pending.json.requests.find((r: { requestId: string }) => r.requestId === requestId);
    await api(h.base, 'POST', `/api/device-link/relay/admin/pair-requests/${requestId}/approve`, {
      credential: h.ownerCredential,
      body: { cert: memberCert(h, deviceId, request.publicKey) },
    });
  }

  it('joins after approval, reports typed errors, and tells members when the relay is retired', async () => {
    const h = await setup();
    const info = await fetchRelayInfo(relayFetch, h.base);
    expect(info.name).toBe('Test relay');

    const link = await joinLink(h);
    const identity = createRelayJoinIdentity(crypto, link, info.relayId, device.deviceId);
    const signed = { ...device, publicKey: identity.publicKey, proof: identity.proof };
    await expect(submitRelayPairRequest(relayFetch, link, { ...signed, accountUserId: 'other' })).rejects.toMatchObject({
      code: 'ACCOUNT_MISMATCH',
    });
    const request = await submitRelayPairRequest(relayFetch, link, signed);
    const approval = waitForRelayApproval(relayFetch, link, request);
    await approveAsOwner(h, request.requestId, device.deviceId);
    const result = await approval;
    expect(result.deviceId).toBe('phone-j');
    const cert = acceptRelayDeviceCert(crypto, link, { relayId: info.relayId, deviceId: 'phone-j', publicKey: identity.publicKey, cert: result.cert });
    const certs = await fetchRelayCertificates(relayFetch, h.base, result.credential);
    expect(certs).toContainEqual(cert);
    await expect(submitRelayPairRequest(relayFetch, link, signed)).rejects.toMatchObject({ code: 'CODE_INVALID' });

    const declinedLink = await joinLink(h);
    const declined = await submitRelayPairRequest(relayFetch, declinedLink, { ...signed, deviceId: 'phone-k' });
    const declinedWait = waitForRelayApproval(relayFetch, declinedLink, declined);
    await api(h.base, 'POST', `/api/device-link/relay/admin/pair-requests/${declined.requestId}/reject`, { credential: h.ownerCredential });
    await expect(declinedWait).rejects.toBeInstanceOf(RelayJoinError);
    await expect(declinedWait).rejects.toMatchObject({ code: 'REJECTED' });

    const member = await connect(h, result.credential, false);
    await h.handle.close({ retire: true });
    expect((await member.closed).code).toBe(4410);
  });

  it('refuses a certificate from an owner other than the one in the join link', async () => {
    const h = await setup();
    const info = await fetchRelayInfo(relayFetch, h.base);
    const link = await joinLink(h, createRelaySigningKey(crypto).publicKey);
    const identity = createRelayJoinIdentity(crypto, link, info.relayId, device.deviceId);
    const request = await submitRelayPairRequest(relayFetch, link, { ...device, publicKey: identity.publicKey, proof: identity.proof });
    const approval = waitForRelayApproval(relayFetch, link, request);
    await approveAsOwner(h, request.requestId, device.deviceId);
    const result = await approval;
    expect(() =>
      acceptRelayDeviceCert(crypto, link, { relayId: info.relayId, deviceId: device.deviceId, publicKey: identity.publicKey, cert: result.cert }),
    ).toThrow(expect.objectContaining({ code: 'OWNER_MISMATCH' }));
  });

  it('reports an unreachable address without hanging', async () => {
    const h = await setup();
    const port = h.handle.port;
    await h.handle.close();
    await expect(fetchRelayInfo(relayFetch, `http://127.0.0.1:${port}`)).rejects.toMatchObject({ code: 'UNREACHABLE' });
  });
});

describe('media relay', () => {
  it('uses the configured public address for signed uploads, downloads and byte ranges', async () => {
    const publicUrl = 'https://relay.home.example/relay';
    const h = await setup({ publicUrl });
    const proxyFetch = (url: string | URL, init?: RequestInit) => {
      const parsed = new URL(url);
      return fetch(h.base + parsed.pathname.slice('/relay'.length) + parsed.search, init);
    };
    const bytes = Buffer.from('hello self-hosted relay');
    const put = await api(h.base, 'POST', '/api/device-link/media/presign-put', {
      credential: h.ownerCredential,
      body: { size: bytes.length, ext: 'txt', contentType: 'text/plain' },
      headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'untrusted.example' },
    });
    expect(put.status).toBe(200);
    expect(put.json.putUrl.startsWith(publicUrl + '/api/device-link/relay/blob/')).toBe(true);
    const uploaded = await proxyFetch(put.json.putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'x-oss-object-acl': 'private' },
      body: bytes,
    });
    expect(uploaded.status).toBe(200);
    expect((await proxyFetch(put.json.putUrl, { method: 'PUT', body: bytes })).status).toBe(409);

    const get = await api(h.base, 'POST', '/api/device-link/media/presign-get', {
      credential: h.ownerCredential, body: { key: put.json.key },
      headers: { 'x-forwarded-proto': 'http', 'x-forwarded-host': 'untrusted.example' },
    });
    expect(get.json.getUrl.startsWith(publicUrl + '/api/device-link/relay/blob/')).toBe(true);
    const full = await proxyFetch(get.json.getUrl);
    expect(full.headers.get('content-type')).toBe('text/plain');
    expect(await full.text()).toBe('hello self-hosted relay');
    const ranged = await proxyFetch(get.json.getUrl, { headers: { Range: 'bytes=6-9' } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(`bytes 6-9/${bytes.length}`);
    expect(await ranged.text()).toBe('self');

    const tampered = new URL(get.json.getUrl);
    tampered.searchParams.set('sig', '0'.repeat(64));
    expect((await proxyFetch(tampered)).status).toBe(403);
    h.clock.now += 2 * HOUR;
    expect((await proxyFetch(get.json.getUrl)).status).toBe(403);
  });

  it('rejects uploads larger than the presigned size without keeping a partial object', async () => {
    const h = await setup();
    const put = await api(h.base, 'POST', '/api/device-link/media/presign-put', {
      credential: h.ownerCredential,
      body: { size: 4, ext: 'bin', contentType: 'application/octet-stream' },
    });
    const res = await fetch(put.json.putUrl, { method: 'PUT', body: Buffer.alloc(16) });
    expect(res.status).toBe(413);
    const stored = (await readdir(path.join(h.dataDir, 'media'))).filter((name) => !name.startsWith('.'));
    expect(stored).toEqual([]);
    const get = await api(h.base, 'POST', '/api/device-link/media/presign-get', { credential: h.ownerCredential, body: { key: put.json.key } });
    expect(get.status).toBe(404);
  });
});

function agentNetFrame(deviceId: string, datagrams: Buffer[]): Buffer {
  const id = Buffer.from(deviceId, 'utf8');
  const parts = datagrams.flatMap((datagram) => [Buffer.from([datagram.length >> 8, datagram.length & 0xff]), datagram]);
  return Buffer.concat([Buffer.from([1, id.length]), id, ...parts]);
}

interface AgentNetPeer {
  ws: WebSocket;
  frames: Buffer[];
  next(): Promise<Buffer>;
  closed: Promise<number>;
}

async function openAgentNet(h: Harness, credential: string): Promise<AgentNetPeer> {
  const ws = new WebSocket(`${h.base.replace(/^http/, 'ws')}/api/device-link/agent-net`, { headers: { authorization: `CindyRelay ${credential}` } });
  ws.on('error', () => undefined);
  const frames: Buffer[] = [];
  const waiters: Array<(frame: Buffer) => void> = [];
  ws.on('message', (data) => {
    const frame = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else frames.push(frame);
  });
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  cleanups.push(async () => {
    ws.terminate();
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade rejected ${res.statusCode}`)));
  });
  return {
    ws,
    frames,
    closed,
    next: () => (frames.length > 0 ? Promise.resolve(frames.shift()!) : new Promise((resolve) => waiters.push(resolve))),
  };
}

function agentNetUpgradeStatus(base: string, authorization?: string): Promise<number> {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/api/device-link/agent-net`, { headers: authorization ? { authorization } : {} });
  ws.on('error', () => undefined);
  cleanups.push(async () => {
    ws.terminate();
  });
  return new Promise((resolve) => {
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.once('open', () => resolve(101));
  });
}

describe('agent-net datagram relay (experimental)', () => {
  it('stays off unless enabled: no feature in /relay/info and no upgrade path', async () => {
    const h = await setup();
    const info = await api(h.base, 'GET', '/api/device-link/relay/info');
    expect(info.json.features).toEqual(['pairing-v1', 'device-signatures-v1']);
    expect(await agentNetUpgradeStatus(h.base, `CindyRelay ${h.ownerCredential}`)).toBe(404);
  });

  it('forwards datagram batches with the relay-assigned sender and drops what it cannot deliver', async () => {
    const h = await setup({ agentNet: true });
    const info = await api(h.base, 'GET', '/api/device-link/relay/info');
    expect(info.json.features).toContain('agent-net-relay-v1');
    expect(await agentNetUpgradeStatus(h.base)).toBe(401);
    expect(await agentNetUpgradeStatus(h.base, 'Bearer whatever')).toBe(401);

    const member = await pair(h, 'member-phone');
    const owner = await openAgentNet(h, h.ownerCredential);
    const phone = await openAgentNet(h, member);
    const batch = [Buffer.from([0xa0, 1, 2, 3]), Buffer.alloc(1400, 7)];
    owner.ws.send(agentNetFrame('member-phone', batch));
    expect(await phone.next()).toEqual(agentNetFrame(OWNER_DEVICE, batch));

    phone.ws.send(agentNetFrame('nobody', [Buffer.from([1])]));
    phone.ws.send(agentNetFrame('member-phone', [Buffer.from([1])]));
    phone.ws.send('{"kind":"push"}');
    phone.ws.send(Buffer.from([1, 40, 0x6f]));
    phone.ws.send(agentNetFrame(OWNER_DEVICE, [Buffer.from([9, 9])]));
    expect(await owner.next()).toEqual(agentNetFrame('member-phone', [Buffer.from([9, 9])]));
    expect(phone.frames).toEqual([]);

    const again = await openAgentNet(h, member);
    expect(await phone.closed).toBe(4409);
    owner.ws.send(agentNetFrame('member-phone', [Buffer.from([5])]));
    expect(await again.next()).toEqual(agentNetFrame(OWNER_DEVICE, [Buffer.from([5])]));
  });

  it('disconnects a removed device at once and refuses its credential afterwards', async () => {
    const h = await setup({ agentNet: true });
    const member = await pair(h, 'member-laptop');
    const laptop = await openAgentNet(h, member);
    const removed = await api(h.base, 'DELETE', '/api/device-link/devices/member-laptop', { credential: h.ownerCredential });
    expect(removed.status).toBe(200);
    expect(await laptop.closed).toBe(4410);
    expect(await agentNetUpgradeStatus(h.base, `CindyRelay ${member}`)).toBe(401);
  });

  it('forwards optional remoteDesktopEnabled in presence and /devices while omitting it for legacy clients', async () => {
    const h = await setup();
    const member = await pair(h, 'member-desktop');
    const owner = await connect(h, h.ownerCredential, false);
    const { ws, peer: target } = openSocket(h.base, `CindyRelay ${member}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade rejected ${res.statusCode}`)));
    });
    target.send({
      v: 1,
      kind: 'hello',
      payload: {
        deviceName: 'Desktop',
        platform: 'win32',
        appVersion: '0.1.150',
        remoteControlEnabled: true,
        remoteDesktopEnabled: false,
        busy: false,
      },
    });
    await target.waitFor((env) => env.kind === 'hello-ack');
    const initial = await owner.waitFor(
      (env) => env.kind === 'presence-changed' && (env.payload as { deviceId?: string })?.deviceId === 'member-desktop',
    );
    expect(initial.payload).toMatchObject({ remoteControlEnabled: true, remoteDesktopEnabled: false });

    const listedBefore = await api(h.base, 'GET', '/api/device-link/devices', { credential: h.ownerCredential });
    const devicesBefore = (listedBefore.json as { devices: Array<Record<string, unknown>> }).devices;
    expect(devicesBefore.find((d) => d.deviceId === 'member-desktop')).toMatchObject({ remoteDesktopEnabled: false });
    expect(devicesBefore.find((d) => d.deviceId === OWNER_DEVICE)).not.toHaveProperty('remoteDesktopEnabled');

    target.send({ v: 1, kind: 'presence-set', payload: { remoteDesktopEnabled: true } });
    const updated = await owner.waitFor(
      (env) =>
        env.kind === 'presence-changed' &&
        (env.payload as { deviceId?: string; remoteDesktopEnabled?: boolean })?.deviceId === 'member-desktop' &&
        (env.payload as { remoteDesktopEnabled?: boolean })?.remoteDesktopEnabled === true,
    );
    expect(updated.payload).toMatchObject({ remoteDesktopEnabled: true });

    const listedAfter = await api(h.base, 'GET', '/api/device-link/devices', { credential: h.ownerCredential });
    const devicesAfter = (listedAfter.json as { devices: Array<Record<string, unknown>> }).devices;
    expect(devicesAfter.find((d) => d.deviceId === 'member-desktop')).toMatchObject({ remoteDesktopEnabled: true });
  });
});

describe('relay state store', () => {
  async function failingSaves() {
    const h = await setup();
    await h.handle.close();
    const file = path.join(h.dataDir, STATE_FILE);
    const original = await readFile(file, 'utf8');
    const failed = vi.fn();
    const store = await RelayStore.open(h.dataDir, failed);
    const saved = async () => (JSON.parse(await readFile(file, 'utf8')) as { devices: Array<{ deviceId: string; customName: string | null }> })
      .devices.find((device) => device.deviceId === OWNER_DEVICE)?.customName;
    await rm(file);
    await mkdir(file);
    return {
      dataDir: h.dataDir, store, failed, saved,
      restore: async () => { await rmdir(file); await writeFile(file, original, 'utf8'); },
    };
  }

  it('retries a failed state save without waiting for the next change', async () => {
    const f = await failingSaves();
    vi.useFakeTimers();
    try {
      f.store.update(OWNER_DEVICE, { customName: 'Renamed owner' });
      await vi.advanceTimersByTimeAsync(200);
      await vi.waitFor(() => expect(f.failed).toHaveBeenCalledTimes(1));
      await f.restore();
      expect(await f.saved()).not.toBe('Renamed owner');
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(async () => expect(await f.saved()).toBe('Renamed owner'));
      expect(f.failed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry after the closing flush, so a store reopened on the same directory is not overwritten', async () => {
    const f = await failingSaves();
    vi.useFakeTimers();
    try {
      f.store.update(OWNER_DEVICE, { customName: 'Stale change' });
      await f.store.flush();
      expect(f.failed).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await f.restore();
      const reopened = await RelayStore.open(f.dataDir, () => undefined);
      reopened.update(OWNER_DEVICE, { customName: 'Fresh change' });
      await vi.advanceTimersByTimeAsync(200);
      await vi.waitFor(async () => expect(await f.saved()).toBe('Fresh change'));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await f.saved()).toBe('Fresh change');
      expect(f.failed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a save that was still in flight when the store was closed', async () => {
    const f = await failingSaves();
    vi.useFakeTimers();
    try {
      f.store.update(OWNER_DEVICE, { customName: 'Stale change' });
      await vi.advanceTimersByTimeAsync(200);
      await f.store.flush();
      expect(f.failed).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops retrying after five failed attempts and writes once per later change', async () => {
    const f = await failingSaves();
    vi.useFakeTimers();
    try {
      f.store.update(OWNER_DEVICE, { customName: 'First change' });
      await vi.advanceTimersByTimeAsync(200);
      await vi.waitFor(() => expect(f.failed).toHaveBeenCalledTimes(1));
      for (const [wait, attempts] of [[1_000, 2], [2_000, 3], [4_000, 4], [8_000, 5], [16_000, 6]] as const) {
        await vi.advanceTimersByTimeAsync(wait);
        await vi.waitFor(() => expect(f.failed).toHaveBeenCalledTimes(attempts));
      }
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.failed).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
      f.store.update(OWNER_DEVICE, { customName: 'Second change' });
      await vi.advanceTimersByTimeAsync(200);
      await vi.waitFor(() => expect(f.failed).toHaveBeenCalledTimes(7));
      await vi.advanceTimersByTimeAsync(120_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
