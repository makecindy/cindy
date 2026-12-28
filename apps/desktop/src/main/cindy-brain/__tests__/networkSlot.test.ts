import { createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';

import { afterAll, describe, it, expect, vi } from 'vitest';

import { GhostNetworkSlot, type NetworkSlotDeps } from '../networkSlot';
import { HostNetworkConnections } from '../networkConnections';
import { GhostConnectionManager } from '../ghostConnections';
import { GhostSavedCredentialManager } from '../ghostSavedCredentials';
import { createMcpAppsManualResolver } from '../mcpAppsManualHeaders';
import { GHOST_SAVED_CREDENTIAL_MARKER } from '../../../shared/pluginAccountReuse';
import {
  GHOST_FETCH_BODY_MAX_BYTES,
  GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE,
  GHOST_FETCH_DIR_UPLOAD_METADATA_MAX_CHARS,
  isGhostNodeNetworkRequestWithinLimit,
  GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES,
  GHOST_FETCH_INFLIGHT_LIMIT,
  GHOST_FETCH_MEDIA_MAX_BYTES,
  GHOST_FETCH_RAW_FILE_MAX_BYTES,
  GHOST_FETCH_RESPONSE_MAX_BYTES,
  GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE,
  type GhostNetworkNeeds,
  type InstalledGhost,
} from '../../../shared/ghost';

function fakeGhost(
  overrides: {
    id?: string;
    enabled?: boolean;
    trust?: InstalledGhost['trust'];
    network?: GhostNetworkNeeds | null;
  } = {},
): InstalledGhost {
  const defaultNetwork: GhostNetworkNeeds = {
    hosts: ['api.search.brave.com', '*.tavily.com'],
    secrets: [
      {
        key: 'brave_api_key',
        label: 'Brave Key',
        inject: { header: 'X-Subscription-Token', format: '{value}', hosts: ['api.search.brave.com'] },
      },
      {
        key: 'tavily_api_key',
        label: 'Tavily Key',
        inject: { header: 'X-Api-Key', format: 'Bearer {value}', hosts: ['*.tavily.com'] },
      },
    ],
  };
  return {
    manifest: {
      schemaVersion: 2,
      id: overrides.id ?? 'web-search',
      name: '搜索',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [{ name: 'search_web', description: '搜索' }],
      ...(overrides.network === null ? {} : { network: overrides.network ?? defaultNetwork }),
    },
    dir: '/fake/brain/web-search',
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    enabled: overrides.enabled ?? true,
    ...(overrides.trust ? { trust: overrides.trust } : {}),
  } as InstalledGhost;
}

function fakeResponse(params: {
  status?: number;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
} = {}): Response {
  const { status = 200, headers = { 'content-type': 'application/json' }, body = '{"ok":1}' } = params;
  const buf = typeof body === 'string' ? new TextEncoder().encode(body).buffer : body;
  return {
    status,
    headers: new Headers(headers),
    arrayBuffer: async () => buf,
  } as unknown as Response;
}

function mp3WithId3(tagSize = 0): Uint8Array {
  return new Uint8Array([
    0x49, 0x44, 0x33, 0x04, 0x00, 0x00,
    (tagSize >>> 21) & 0x7f,
    (tagSize >>> 14) & 0x7f,
    (tagSize >>> 7) & 0x7f,
    tagSize & 0x7f,
    ...new Uint8Array(tagSize),
    0xff, 0xfb, 0x90, 0x64,
  ]);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function makeSlot(overrides: Partial<NetworkSlotDeps> = {}): {
  slot: GhostNetworkSlot;
  fetchImpl: ReturnType<typeof vi.fn>;
  fetchPublicImpl: ReturnType<typeof vi.fn>;
  readSecret: ReturnType<typeof vi.fn>;
  saveGhostMedia: ReturnType<typeof vi.fn>;
} {
  const fetchImpl = vi.fn(async () => fakeResponse());
  const fetchPublicImpl = vi.fn(async () => ({
    response: fakeResponse(),
    release: async () => undefined,
  }));
  const readSecret = vi.fn((_ghostId: string, key: string) =>
    key === 'brave_api_key' ? 'BSA-secret' : key === 'tavily_api_key' ? 'tvly-secret' : null,
  );
  const saveGhostMedia = vi.fn(async () => ({
    url: 'cindy-media://blobs/abc.png',
    hash: 'a'.repeat(64),
    ext: '.png',
  }));
  const isSupportedMediaMime = (mime: string) =>
    ['image/png', 'image/jpeg', 'video/mp4', 'audio/mpeg'].includes(mime);
  const deps: NetworkSlotDeps = {
    getGhost: () => fakeGhost(),
    readSecret,
    getLoginEmail: () => 'dev@example.com',
    fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
    fetchPublicImpl: fetchPublicImpl as unknown as NetworkSlotDeps['fetchPublicImpl'],
    saveGhostMedia: saveGhostMedia as unknown as NetworkSlotDeps['saveGhostMedia'],
    isSupportedMediaMime,
    readGhostMedia: async () => null,
    takeDirDeposit: () => null,
    writeSaveDeposit: async () => null,
    ...overrides,
  };
  return { slot: new GhostNetworkSlot(deps), fetchImpl, fetchPublicImpl, readSecret, saveGhostMedia };
}

const BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search?q=hi';

describe('plugin cloud metadata boundary', () => {
  it.each(['http://169.254.169.254', 'http://100.100.100.200', 'http://[fd00:ec2::254]',
    'https://169.254.169.254', 'https://[::ffff:6464:64c8]', 'https://[64:ff9b::6464:64c8]',
    'http://169.254.0.23', 'https://169.254.0.23', 'http://[::ffff:a9fe:17]'])
    ('rejects initial, redirected and WebSocket metadata origin %s', async origin => {
      const start = 'https://start.example.test';
      const wsOrigin = origin.replace(/^http/, 'ws');
      const socket = vi.spyOn(HostNetworkConnections.prototype, 'openWebSocket').mockResolvedValue('never-open');
      const fetch = vi.fn(async (url: string) => new Response('{}', { status: new URL(url).origin === start ? 302 : 200,
        headers: new URL(url).origin === start ? { location: origin } : { 'content-type': 'application/json' } }));
      const h = makeSlot({ getGhost: () => fakeGhost({ network: { hosts: [start, origin, wsOrigin] } }),
        fetchImpl: fetch,
      });
      try {
        expect(await h.slot.handleFetchRequest('web-search', { url: origin })).toMatchObject({ ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN' });
        expect(fetch).not.toHaveBeenCalled();
        expect(await h.slot.handleFetchRequest('web-search', { url: start })).toMatchObject({ ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN' });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(await h.slot.handleNetworkRequest('web-search', { op: 'open', url: wsOrigin })).toMatchObject({ ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN' });
        expect(socket).not.toHaveBeenCalled();
      } finally { socket.mockRestore(); await h.slot.disposeAll(); }
    });

  it.each(['http://10.0.0.5', 'http://169.254.1.1', 'http://100.100.100.201', 'http://[fd00:ec2::255]'])
    ('keeps ordinary private/link-local origin %s usable', async origin => {
      const h = makeSlot({ getGhost: () => fakeGhost({ network: { hosts: [origin] } }) });
      try {
        expect(await h.slot.handleFetchRequest('web-search', { url: origin })).toMatchObject({ ok: true });
        expect(h.fetchImpl).toHaveBeenCalledOnce();
      } finally { await h.slot.disposeAll(); }
    });
});

describe('saved credential Host injection', () => {
  it.each([
    ['http://8.8.8.8:8080', false], ['ws://8.8.8.8:8080', false],
    ['http://10.0.0.5:8080', false], ['ws://127.0.0.1:8080', false],
    ['http://gitlab.internal:8080', false], ['http://127.attacker.example:8080', false],
    ['http://localhost:8080', false], ['http://api.localhost:8080', false],
    ['http://[fd00::1]:8080', false], ['https://api.example.com:8443', true], ['wss://api.example.com:8443', true],
  ] as const)('injects a user key into %s only when the origin transport is allowed (%s)', async (origin, allowed) => {
    const open = vi.spyOn(HostNetworkConnections.prototype, 'openWebSocket').mockResolvedValue('opaque');
    const h = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: [origin], secrets: [{ key: 'key', label: 'Own',
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: [origin] } }] } }),
      readSecret: vi.fn(() => 'synthetic-host-only-key'),
    });
    try {
      const webSocket = origin.startsWith('ws');
      const result = webSocket ? await h.slot.handleNetworkRequest('web-search', { op: 'open', url: origin + '/api' })
        : await h.slot.handleFetchRequest('web-search', { url: origin + '/api' });
      expect(result).toMatchObject({ ok: allowed });
      if (allowed) {
        const init = webSocket ? open.mock.calls[0]?.[1] : h.fetchImpl.mock.calls[0]?.[1];
        expect(init).toMatchObject({ headers: { Authorization: 'Bearer synthetic-host-only-key' } });
      } else {
        expect(open).not.toHaveBeenCalled();
        expect(h.fetchImpl).not.toHaveBeenCalled();
        expect(h.readSecret).not.toHaveBeenCalled();
      }
    } finally { open.mockRestore(); await h.slot.disposeAll(); }
  });

  it('resolves a reference inside the Host and rechecks it before returning', async () => {
    let valid = true;
    const assertCurrent = () => { if (!valid) throw new Error('CREDENTIAL_REFERENCE_CHANGED'); };
    const resolveSavedCredential = vi.fn(() => ({ value: 'source-private-token', assertCurrent }));
    const h = makeSlot({ readSecret: () => GHOST_SAVED_CREDENTIAL_MARKER, resolveSavedCredential });
    expect(await h.slot.handleFetchRequest('web-search', { url: BRAVE_URL })).toMatchObject({ ok: true });
    expect(h.fetchImpl.mock.calls[0]?.[1]).toMatchObject({ headers: { 'X-Subscription-Token': 'source-private-token' } });
    expect(resolveSavedCredential).toHaveBeenCalledWith('web-search', 'brave_api_key');
    h.fetchImpl.mockImplementationOnce(async () => { valid = false; return fakeResponse(); });
    const revoked = await h.slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(revoked).toMatchObject({ ok: false });
    expect(JSON.stringify(revoked)).not.toContain('source-private-token');
  });

  it('rejects a marker without an approved reference and does no reference lookup for an ordinary key', async () => {
    const resolveSavedCredential = vi.fn(() => null);
    const unused = makeSlot({ resolveSavedCredential });
    expect(await unused.slot.handleFetchRequest('web-search', { url: BRAVE_URL })).toMatchObject({ ok: true });
    expect(unused.readSecret).toHaveBeenCalledTimes(1);
    expect(resolveSavedCredential).not.toHaveBeenCalled();
    const forged = makeSlot({ readSecret: () => GHOST_SAVED_CREDENTIAL_MARKER, resolveSavedCredential });
    expect(await forged.slot.handleFetchRequest('web-search', { url: BRAVE_URL })).toMatchObject({ ok: false });
    expect(forged.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('host network connections', () => {
  async function holdThreeHttp(overrides: Partial<NetworkSlotDeps> = {}) {
    let finish!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { finish = resolve; });
    let started!: () => void;
    const allStarted = new Promise<void>(resolve => { started = resolve; });
    let count = 0;
    const h = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: ['api.search.brave.com', 'wss://socket.example.test'],
        secrets: [{ key: 'key', label: 'Socket key', inject: {
          header: 'Authorization', format: 'Bearer {value}', hosts: ['wss://socket.example.test'],
        } }] } }),
      readSecret: () => 'synthetic-key',
      fetchImpl: async () => { if (++count === 3) started(); return response; },
      ...overrides,
    });
    const pending = Array.from({ length: 3 }, () => h.slot.handleFetchRequest('web-search', { url: BRAVE_URL }));
    await allStarted;
    return { slot: h.slot, async close() {
      finish(fakeResponse());
      await Promise.all(pending);
      await h.slot.disposeAll();
    } };
  }

  it('reserves the shared fourth slot before parallel WS credential awaits', async () => {
    const open = vi.spyOn(HostNetworkConnections.prototype, 'openWebSocket').mockResolvedValue('opaque');
    const h = await holdThreeHttp();
    try {
      const results = await Promise.all(Array.from({ length: 4 }, () => h.slot.handleNetworkRequest('web-search', {
        op: 'open', url: 'wss://socket.example.test/events',
      })));
      expect(results.filter(result => result.ok)).toHaveLength(1);
      expect(results.filter(result => !result.ok)).toHaveLength(3);
      expect(open).toHaveBeenCalledOnce();
    } finally { open.mockRestore(); await h.close(); }
    expect(h.slot.hasInFlightRequests('web-search')).toBe(false);
  });

  it.each(['missing', 'credential-revoked', 'plugin-cancelled', 'owner-cancelled', 'handshake-failed'] as const)(
    'releases the WS reservation after %s so a fresh request fits', async failure => {
      let epoch = 0;
      let missing = failure === 'missing';
      const openWebSocket = HostNetworkConnections.prototype.openWebSocket;
      const open = vi.spyOn(HostNetworkConnections.prototype, 'openWebSocket').mockResolvedValue('opaque');
      if (failure === 'handshake-failed') open.mockImplementationOnce(function (this: HostNetworkConnections, owner, input) {
        return openWebSocket.call(this, owner, { ...input, agent: async () => { throw new Error('NETWORK_WEBSOCKET_FAILED'); } });
      });
      const h = await holdThreeHttp({ readSecret: () => GHOST_SAVED_CREDENTIAL_MARKER,
        resolveSavedCredential: () => {
          const captured = epoch;
          return missing ? null : { value: 'synthetic-key', assertCurrent: () => {
            if (captured !== epoch) throw new Error('CREDENTIAL_REFERENCE_CHANGED');
          } };
        },
      });
      try {
        const pending = h.slot.handleNetworkRequest('web-search', { op: 'open', url: 'wss://socket.example.test/events' });
        if (failure === 'credential-revoked') epoch++;
        if (failure === 'plugin-cancelled') h.slot.disposeGhost('web-search');
        if (failure === 'owner-cancelled') await h.slot.disposeAll();
        expect(await pending).toMatchObject({ ok: false });
        expect(open).toHaveBeenCalledTimes(failure === 'handshake-failed' ? 1 : 0);
        missing = false;
        expect(await h.slot.handleNetworkRequest('web-search', { op: 'open', url: 'wss://socket.example.test/events' }))
          .toMatchObject({ ok: true, connectionId: 'opaque' });
      } finally { open.mockRestore(); await h.close(); }
      expect(h.slot.hasInFlightRequests('web-search')).toBe(false);
    },
  );

  it('returns headers before EOF, reads UTF-8 incrementally, and retains cursors', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    const { slot } = makeSlot({ fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) });
    const opened = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'stream' });
    expect(opened).toMatchObject({ ok: true, status: 200, connectionId: expect.any(String) });
    if (!opened.ok || !('connectionId' in opened)) return;
    try {
      const bytes = new TextEncoder().encode('你好');
      source.enqueue(bytes.slice(0, 2));
      source.enqueue(bytes.slice(2));
      const first = await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 0, waitMs: 1000 });
      expect(first).toMatchObject({ ok: true, events: [{ type: 'text', data: '你好', sequence: 1 }], nextCursor: 1, resetRequired: false });
      expect(await slot.handleNetworkRequest('other-plugin', { op: 'read', connectionId: opened.connectionId })).toMatchObject({ ok: false });
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 0 })).toMatchObject({ events: [{ data: '你好' }] });
      source.close();
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 1, waitMs: 1000 })).toMatchObject({ ok: true, closed: true, events: [{ type: 'end' }] });
    } finally { slot.disposeAll(); }
  });

  it.each([
    ['application/x-ndjson; charset=utf-8', 'stream', true],
    ['application/x-ndjson', 'text', false],
    ['application/octet-stream', 'stream', false],
  ] as const)('handles %s as %s without widening other response modes (%s)', async (contentType, as, accepted) => {
    const data = '{"ok":true}\n';
    const { slot } = makeSlot({ fetchImpl: async () => new Response(data, { headers: { 'content-type': contentType } }) });
    try {
      const opened = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as });
      expect(opened).toMatchObject({ ok: accepted });
      if (!accepted || !opened.ok || !('connectionId' in opened)) return;
      expect(opened.connectionId).toEqual(expect.any(String));
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 0, waitMs: 1000 }))
        .toMatchObject({ ok: true, events: expect.arrayContaining([expect.objectContaining({ type: 'text', data })]) });
    } finally { await slot.disposeAll(); }
  });

  it('cancels a pending stream read when its call ends and releases the guarded transport', async () => {
    const signal = new AbortController();
    const release = vi.fn(async () => {});
    const cancel = vi.fn();
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () => ({ ghostId: 'web-search', channel: 'session', sessionId: 's', remoteHostId: null }),
      getCallSignal: () => signal.signal,
      fetchPublicImpl: async () => ({ response: new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/plain' } }), release }),
    });
    const opened = await slot.handleFetchRequest('web-search', { url: 'https://public.example.com/events', as: 'stream', callId: 'c1' });
    expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
    if (!opened.ok || !('connectionId' in opened)) return;
    const reading = slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, waitMs: 1000 });
    signal.abort();
    expect(await reading).toMatchObject({ ok: false });
    await slot.disposeAll();
    expect(cancel).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(['installation', 'credential', 'direct-key'] as const)('requires an exact WS origin, exchanges real frames, and closes on %s revocation', async boundary => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (typeof address !== 'object' || !address) throw new Error('missing loopback address');
    const origin = 'wss://socket.example.test';
    const open = HostNetworkConnections.prototype.openWebSocket;
    const transport = vi.spyOn(HostNetworkConnections.prototype, 'openWebSocket')
      .mockImplementation(function (this: HostNetworkConnections, owner, input) {
        return open.call(this, owner, { ...input, url: `ws://127.0.0.1:${address.port}/echo` });
      });
    let current = true;
    let authorization: string | undefined;
    server.on('connection', (socket, request) => {
      authorization = request.headers.authorization;
      socket.on('message', (data, binary) => socket.send(data, { binary }));
    });
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: [origin], secrets: [{ key: 'own', label: 'Own key', inject: { header: 'Authorization', format: 'Bearer {value}', hosts: [origin] } }] } }),
      readSecret: () => boundary === 'credential' ? GHOST_SAVED_CREDENTIAL_MARKER
        : boundary === 'direct-key' && !current ? null : 'host-only-key',
      resolveSavedCredential: () => ({ value: 'host-only-key', assertCurrent: () => {
        if (!current) throw new Error('CREDENTIAL_REFERENCE_CHANGED');
      } }),
      captureRequestGuard: () => () => { if (boundary === 'installation' && !current) throw new Error('installation changed'); },
    });
    try {
      expect(await slot.handleNetworkRequest('web-search', { op: 'open', url: 'ws://127.0.0.1:1/forbidden' })).toMatchObject({ ok: false });
      const opened = await slot.handleNetworkRequest('web-search', { op: 'open', url: `${origin}/echo`, headers: { Authorization: 'forged' } });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      expect(authorization).toBe('Bearer host-only-key');
      expect(await slot.handleNetworkRequest('web-search', { op: 'send', connectionId: opened.connectionId, data: 'hello' })).toMatchObject({ ok: true });
      const received = await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 0, waitMs: 1000 });
      expect(received).toMatchObject({ ok: true, events: [{ type: 'text', data: 'hello' }] });
      expect(JSON.stringify(received)).not.toContain('host-only-key');
      expect(await slot.handleNetworkRequest('web-search', { op: 'send', connectionId: opened.connectionId, data: 'AQID', binary: true })).toMatchObject({ ok: true });
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 1, waitMs: 1000 })).toMatchObject({ events: [{ type: 'binary', data: 'AQID' }] });
      current = false;
      expect(await slot.handleNetworkRequest('web-search', { op: 'send', connectionId: opened.connectionId, data: 'late' })).toMatchObject({ ok: false });
      expect(await slot.handleNetworkRequest('web-search', { op: 'close', connectionId: opened.connectionId })).toMatchObject({ ok: false });
    } finally {
      transport.mockRestore();
      await slot.disposeAll();
      for (const client of server.clients) client.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([
    ['user', 'removed'], ['user', 'replaced'], ['gh-cli', 'removed'], ['gh-cli', 'replaced'],
  ] as const)('closes a stream on the next read after its directly stored %s key is %s', async (source, change) => {
    const keys = new Map([['brave_api_key', 'synthetic-direct-key']]);
    const ghost = fakeGhost();
    ghost.manifest.network!.secrets![0]!.source = source;
    const cancel = vi.fn();
    const { slot } = makeSlot({
      getGhost: () => ghost,
      readSecret: (_id, key) => keys.get(key) ?? null,
      fetchImpl: async () => new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream' } }),
    });
    try {
      const opened = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'stream' });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      if (change === 'removed') keys.delete('brave_api_key');
      else keys.set('brave_api_key', 'synthetic-replacement-key');
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId }))
        .toMatchObject({ ok: false, errorCode: 'NETWORK_CONNECTION_UNAVAILABLE' });
      expect(slot.hasInFlightRequests('web-search')).toBe(false);
    } finally {
      await slot.disposeAll();
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['secret', 'connection'] as const)('closes a stream when a reused %s rotates without invalidating its reference', async kind => {
    const data = new Map<string, string>();
    const vault = {
      read: (id: string, key: string) => data.get(`${id}\0${key}`) ?? null,
      store: (id: string, key: string, value: string) => { data.set(`${id}\0${key}`, value); return true; },
      remove: (id: string, key: string) => { data.delete(`${id}\0${key}`); }, readTail: () => null,
    };
    const target = fakeGhost({ network: { hosts: ['api.search.brave.com'], secrets: [{ key: 'token', label: 'PAT',
      inject: { header: 'Authorization', format: 'Bearer {value}' } }] } });
    const source = fakeGhost({ id: 'source', network: kind === 'secret' ? target.manifest.network : {
      hosts: [], connections: [{ key: 'token', label: 'PAT', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    } });
    const sources = [target, source].map(ghost => ({ instanceKey: ghost.manifest.id, name: ghost.manifest.name, manifest: ghost.manifest }));
    const connections = new GhostConnectionManager({ vault });
    const manager = new GhostSavedCredentialManager({ vault, connections, connectionSources: () => sources,
      connectionSource: id => sources.find(item => item.instanceKey === id) ?? null,
      captureTarget: id => id, withMutationLock: async (_id, task) => task(),
    });
    let accountId = 'saved';
    if (kind === 'secret') vault.store('source', 'token', 'synthetic-original');
    else {
      const added = connections.upsert('source', 'token', { host: 'api.search.brave.com', token: 'synthetic-original', max: 5 });
      if (!added.ok) throw new Error('fixture connection');
      accountId = added.connection.id;
    }
    expect(await manager.reuse('web-search', 'token', { kind, instanceKey: 'source', secretKey: 'token', accountId })).toEqual({ ok: true });
    const cancel = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/plain' } }))
      .mockImplementation(async () => new Response('fresh', { headers: { 'content-type': 'text/plain' } }));
    const { slot } = makeSlot({ getGhost: () => target, readSecret: vault.read,
      resolveSavedCredential: (id, key) => manager.resolve(id, key), fetchImpl });
    try {
      const opened = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'stream' });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      if (kind === 'secret') vault.store('source', 'token', 'synthetic-replacement');
      else connections.upsert('source', 'token', { host: 'api.search.brave.com', token: 'synthetic-replacement', max: 5 });
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId }))
        .toMatchObject({ ok: false, errorCode: 'NETWORK_CONNECTION_UNAVAILABLE' });
      expect(slot.hasInFlightRequests('web-search')).toBe(false);
      expect(await slot.handleFetchRequest('web-search', { url: BRAVE_URL })).toMatchObject({ ok: true, body: 'fresh' });
      expect(fetchImpl.mock.calls[1]![1].headers.Authorization).toBe('Bearer synthetic-replacement');
      expect(manager.list('web-search', 'token').accounts).toMatchObject([{ status: 'connected' }]);
    } finally { await slot.disposeAll(); }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['membership', 'audience', 'host', 'login-email'] as const)('closes an identity stream after its %s changes', async change => {
    const resolution = { membershipId: 'original', audience: 'service', allowedHosts: ['api.search.brave.com'] };
    let email = 'original@example.test';
    const cancel = vi.fn();
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: ['api.search.brave.com'], secrets: [{ key: 'token', label: 'Identity',
        source: change === 'login-email' ? 'login-email' : 'oidc-token',
        inject: { header: 'Authorization', format: 'Bearer {value}' } }] } }),
      getLoginEmail: () => email,
      connectionTokens: { resolve: () => ({ ...resolution }), getToken: async () => 'synthetic-identity', invalidate: vi.fn() },
      fetchImpl: async () => new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/plain' } }),
    });
    try {
      const opened = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'stream' });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      if (change === 'membership') resolution.membershipId = 'replacement';
      if (change === 'audience') resolution.audience = 'replacement';
      if (change === 'host') resolution.allowedHosts = [];
      if (change === 'login-email') email = 'replacement@example.test';
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId }))
        .toMatchObject({ ok: false, errorCode: 'NETWORK_CONNECTION_UNAVAILABLE' });
      expect(slot.hasInFlightRequests('web-search')).toBe(false);
    } finally { await slot.disposeAll(); }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds stream history, reports a cursor gap, and expires abandoned connections', async () => {
    vi.useFakeTimers();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; }, cancel });
    const { slot } = makeSlot({ fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/plain' } }) });
    try {
      const opened = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'stream' });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      source.enqueue(new Uint8Array(1024 * 1024 + 64 * 1024).fill(97));
      const result = await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId, cursor: 0, waitMs: 1000 });
      expect(result).toMatchObject({ ok: true, resetRequired: true, nextCursor: 3 });
      expect(JSON.stringify(result).length).toBeLessThan(200_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId })).toMatchObject({ ok: false });
      await slot.disposeAll();
      expect(cancel).toHaveBeenCalledOnce();
    } finally { await slot.disposeAll(); vi.useRealTimers(); }
  });

  it('fences a connection still preparing credentials when the plugin stops', async () => {
    let finish!: (value: string) => void;
    const token = new Promise<string>(resolve => { finish = resolve; });
    let started!: () => void;
    const exchanging = new Promise<void>(resolve => { started = resolve; });
    const calls: string[] = [];
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: ['https://api.example.com:8443'], secrets: [{ key: 'own', label: 'Own key',
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['https://api.example.com:8443'] },
        exchange: { url: 'https://auth.example.com/token', bodyFormat: '{"key":"{value}"}', tokenPath: 'token' },
      }] } }),
      readSecret: () => 'synthetic-key',
      fetchImpl: async url => { calls.push(url); started(); return new Response(JSON.stringify({ token: await token }), { headers: { 'content-type': 'application/json' } }); },
    });
    const pending = slot.handleFetchRequest('web-search', { url: 'https://api.example.com:8443/events', as: 'stream' });
    await exchanging;
    slot.disposeGhost('web-search');
    finish('temporary');
    expect(await pending).toMatchObject({ ok: false });
    expect(calls).toEqual(['https://auth.example.com/token']);
    await slot.disposeAll();
  });
});

describe('network request installation binding', () => {
  it.each(['redirect-credential', '401-response'] as const)('does not dispatch or invalidate after replacement during %s', async (phase) => {
    for (const replaced of [false, true]) {
      let current = true;
      let credentialReads = 0;
      let requestCount = 0;
      const invalidate = vi.fn();
      const fetchImpl = vi.fn(async () => {
        requestCount += 1;
        if (requestCount > 1) return fakeResponse();
        if (phase === '401-response') current = !replaced;
        return fakeResponse({ status: phase === '401-response' ? 401 : 302,
          headers: { location: `${BRAVE_URL}&redirect=1` } });
      });
      const { slot } = makeSlot({
        captureRequestGuard: () => () => { if (!current) throw new Error('installation changed'); },
        getGhost: () => fakeGhost({ network: { hosts: ['api.search.brave.com'], secrets: [{
          key: 'token', label: 'Token', source: 'oidc-token',
          inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.search.brave.com'] },
        }] } }),
        connectionTokens: {
          resolve: () => ({ membershipId: 'membership', audience: 'acme:web-search', allowedHosts: ['api.search.brave.com'] }),
          getToken: async () => {
            credentialReads += 1;
            if (phase === 'redirect-credential' && credentialReads === 2) current = !replaced;
            return 'token';
          },
          invalidate,
        },
        fetchImpl,
      });
      expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL })).ok).toBe(!replaced);
      expect(fetchImpl).toHaveBeenCalledTimes(replaced ? 1 : 2);
      expect(invalidate).toHaveBeenCalledTimes(phase === '401-response' && !replaced ? 1 : 0);
    }
  });

  it.each([false, true])('rejects late media after target replacement (replaced=%s)', async (replaced) => {
    let target = 'original';
    let releaseResponse!: (response: Response) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const writeSaveDeposit = vi.fn(async () => ({ fileName: 'old.png' }));
    const { slot, saveGhostMedia } = makeSlot({
      captureRequestGuard: () => {
        const expected = target;
        return () => { if (target !== expected) throw new Error('installation changed'); };
      },
      fetchImpl: async () => {
        markStarted();
        return new Promise<Response>((resolve) => { releaseResponse = resolve; });
      },
      writeSaveDeposit,
    });
    const fetching = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await started;
    if (replaced) target = 'replacement';
    releaseResponse(fakeResponse({ headers: { 'content-type': 'image/png' }, body: toArrayBuffer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) }));
    expect((await fetching).ok).toBe(!replaced);
    expect(saveGhostMedia).toHaveBeenCalledTimes(replaced ? 0 : 1);
    expect(writeSaveDeposit).not.toHaveBeenCalled();
  });

  it('includes asynchronous credential preparation in relocation idle checks', async () => {
    let releaseCredential!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: ['api.search.brave.com'], secrets: [{
        key: 'token', label: 'Token', source: 'oidc-token',
        inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.search.brave.com'] },
      }] } }),
      connectionTokens: {
        resolve: () => ({ membershipId: 'membership', audience: 'acme:web-search', allowedHosts: ['api.search.brave.com'] }),
        getToken: async () => {
          markStarted();
          await new Promise<void>((resolve) => { releaseCredential = resolve; });
          return 'token';
        },
        invalidate: vi.fn(),
      },
    });
    const fetchPreparing = slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    await started;
    const busy = slot.hasInFlightRequests?.('web-search');
    releaseCredential();
    await fetchPreparing;
    expect(busy).toBe(true);
    expect(slot.hasInFlightRequests?.('web-search')).toBe(false);
  });
});

describe('networkSlot · 载荷与 URL 校验', () => {
  it.each([
    ['http://public.example:8080', false], ['http://8.8.8.8:8080', false],
    ['http://gitlab.internal:8080', false], ['http://127.attacker.example:8080', false],
    ['http://10.0.0.5:8080', true], ['http://localhost:8080', true],
    ['http://127.0.0.1:8080', true], ['http://[::1]:8080', true],
  ] as const)('checks plaintext %s before both initial and redirected dispatch (%s)', async (origin, allowed) => {
    for (const redirected of [false, true]) {
      const { slot, fetchImpl } = makeSlot({ getGhost: () => fakeGhost({
        network: { hosts: ['https://start.example', origin] },
      }) });
      if (redirected) fetchImpl.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: origin + '/data' } }));
      try {
        const result = await slot.handleFetchRequest('web-search', { url: redirected ? 'https://start.example/data' : origin + '/data' });
        expect(result).toMatchObject(allowed ? { ok: true } : { ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN' });
        expect(fetchImpl).toHaveBeenCalledTimes((redirected ? 1 : 0) + (allowed ? 1 : 0));
      } finally { await slot.disposeAll(); }
    }
  });

  it.each([
    ['ws://public.example:8080', false], ['ws://gitlab.internal:8080', false],
    ['ws://10.0.0.5:8080', true], ['ws://127.0.0.1:8080', true], ['ws://localhost:8080', true],
  ] as const)('checks plaintext WebSocket %s without reading credentials or opening a blocked socket (%s)', async (origin, allowed) => {
    const open = vi.spyOn(HostNetworkConnections.prototype, 'openWebSocket').mockResolvedValue('opaque');
    const { slot, readSecret } = makeSlot({ getGhost: () => fakeGhost({ network: { hosts: [origin] } }) });
    try {
      expect(await slot.handleNetworkRequest('web-search', { op: 'open', url: origin + '/echo' }))
        .toMatchObject(allowed ? { ok: true } : { ok: false, errorCode: 'NETWORK_INSECURE_ORIGIN' });
      expect(open).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(readSecret).not.toHaveBeenCalled();
    } finally { open.mockRestore(); await slot.disposeAll(); }
  });

  it('never forwards or resolves a TLS credential after a redirect to a private plaintext origin', async () => {
    const hosts = ['https://secure.example', 'http://127.0.0.1:8080'];
    const { slot, fetchImpl, readSecret } = makeSlot({ getGhost: () => fakeGhost({ network: { hosts,
      secrets: [{ key: 'brave_api_key', label: 'Private', inject: { header: 'Authorization', format: 'Bearer {value}', hosts } }],
    } }) });
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: hosts[1] + '/data' } }));
    try {
      expect(await slot.handleFetchRequest('web-search', { url: hosts[0] + '/data' })).toMatchObject({ ok: false });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(readSecret).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0]?.[1].headers.Authorization).toBe('Bearer BSA-secret');
    } finally { await slot.disposeAll(); }
  });

  it('allows declared local origins and custom ports, with credentials scoped to that exact origin', async () => {
    const network = { hosts: ['api.search.brave.com', 'https://api.search.brave.com:8443', 'http://127.0.0.1:8080'], secrets: [
      { key: 'brave_api_key', label: 'Default TLS key', inject: { header: 'X-Default-Key', format: '{value}' } },
      { key: 'tavily_api_key', label: 'Custom origin key', inject: { header: 'X-Custom-Key', format: '{value}', hosts: ['https://api.search.brave.com:8443'] } },
    ] };
    const { slot, fetchImpl } = makeSlot({ getGhost: () => fakeGhost({ network }) });
    expect(await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com:8443/data' })).toMatchObject({ ok: true });
    expect(fetchImpl.mock.calls[0]?.[1].headers).toMatchObject({ 'X-Custom-Key': 'tvly-secret' });
    expect(fetchImpl.mock.calls[0]?.[1].headers['X-Default-Key']).toBeUndefined();
    expect(await slot.handleFetchRequest('web-search', { url: 'http://127.0.0.1:8080/data' })).toMatchObject({ ok: true });
    expect(fetchImpl.mock.calls[1]?.[1].headers['X-Default-Key']).toBeUndefined();
    expect(fetchImpl.mock.calls[1]?.[1].headers['X-Custom-Key']).toBeUndefined();
    expect(await slot.handleFetchRequest('web-search', { url: 'http://127.0.0.1:8081/data' })).toMatchObject({ ok: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not let an Agent call expand an old domain approval to HTTP or a custom port', async () => {
    const { slot, fetchImpl, fetchPublicImpl } = makeSlot({
      inFlightCallInfo: () => ({ ghostId: 'web-search', sessionId: 's', remoteHostId: null, channel: 'session' }),
    });
    for (const url of ['http://api.search.brave.com/data', 'https://api.search.brave.com:8443/data']) {
      expect(await slot.handleFetchRequest('web-search', { url, callId: 'call-agent' })).toMatchObject({ ok: false });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fetchPublicImpl).not.toHaveBeenCalled();
  });

  it('url 缺失/非 https/带端口/内嵌凭证/不是绝对地址一律拒', async () => {
    const { slot } = makeSlot();
    for (const url of [
      undefined,
      '',
      'http://api.search.brave.com/x',
      'https://api.search.brave.com:8443/x',
      'https://user:pw@api.search.brave.com/x',
      '/relative/path',
      'ftp://api.search.brave.com/x',
    ]) {
      const r = await slot.handleFetchRequest('web-search', { type: 'fetch-request', url });
      expect(r.ok, String(url)).toBe(false);
    }
  });

  it('method 认 GET/POST/PUT/PATCH/DELETE;body 仅 POST/PUT/PATCH/DELETE 可带;callId 乱填拒', async () => {
    const { slot } = makeSlot();
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, method: 'HEAD' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, method: 'OPTIONS' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, method: 'PUT', body: 'x' })).ok).toBe(true);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, method: 'PATCH', body: 'x' })).ok).toBe(true);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, method: 'DELETE' })).ok).toBe(true);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, body: 'x' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, method: 'DELETE', body: 'x' })).ok).toBe(true);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, callId: '' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, callId: 'x'.repeat(129) })).ok).toBe(false);
  });

  it('域名白名单:精确命中放行;子域伪装/白名单外拒;通配只命中子域', async () => {
    const { slot, fetchImpl } = makeSlot();
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL })).ok).toBe(true);
    expect((await slot.handleFetchRequest('web-search', { url: 'https://api.tavily.com/search' })).ok).toBe(true);
    for (const url of [
      'https://evil.com/x',
      'https://evil-api.search.brave.com/x',
      'https://api.search.brave.com.evil.com/x',
      'https://tavily.com/x',
    ]) {
      const r = await slot.handleFetchRequest('web-search', { url });
      expect(r.ok, url).toBe(false);
      if (!r.ok) expect(r.message).toContain('白名单');
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('networkSlot · 能力资格审', () => {
  it('意识不存在/停用/未声明 network.hosts 一律拒', async () => {
    const gone = makeSlot({ getGhost: () => null });
    expect((await gone.slot.handleFetchRequest('web-search', { url: BRAVE_URL })).ok).toBe(false);

    const disabled = makeSlot({ getGhost: () => fakeGhost({ enabled: false }) });
    expect((await disabled.slot.handleFetchRequest('web-search', { url: BRAVE_URL })).ok).toBe(false);

    const noSlot = makeSlot({ getGhost: () => fakeGhost({ network: null }) });
    const r1 = await noSlot.slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.message).toContain('network.hosts');

    const noNeeds = makeSlot({ getGhost: () => fakeGhost({ network: null }) });
    const r2 = await noNeeds.slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.message).toContain('network.hosts');
  });

  it('Agent 在途调用可访问未预声明域名，同一 callId 不属于本插件则拒绝', async () => {
    const allowed = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: (callId) =>
        callId === 'call-agent'
          ? { ghostId: 'web-search', sessionId: 'session-1', remoteHostId: null, channel: 'session' }
          : null,
    });
    expect(
      await allowed.slot.handleFetchRequest('web-search', {
        url: 'https://example.com/data',
        callId: 'call-agent',
      }),
    ).toMatchObject({ ok: true });
    expect(allowed.fetchPublicImpl).toHaveBeenCalledTimes(1);
    expect(allowed.fetchImpl).not.toHaveBeenCalled();

    const wrongOwner = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () => ({ ghostId: 'another-plugin', sessionId: 'session-1', remoteHostId: null, channel: 'session' }),
    });
    expect(
      await wrongOwner.slot.handleFetchRequest('web-search', {
        url: 'https://example.com/data',
        callId: 'call-agent',
      }),
    ).toMatchObject({ ok: false });
  });

  it('脚本/后台通道不能冒充 Agent 授权访问未声明域名', async () => {
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () => ({ ghostId: 'web-search', sessionId: null, remoteHostId: undefined, channel: 'script' }),
    });
    expect(
      await slot.handleFetchRequest('web-search', {
        url: 'https://example.com/data',
        callId: 'call-script',
      }),
    ).toMatchObject({ ok: false });
  });

  it('SSH remote Agent 不能借本机 Desktop 出口访问未声明域名', async () => {
    const { slot, fetchImpl, fetchPublicImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () => ({
        ghostId: 'web-search',
        sessionId: 'session-remote',
        remoteHostId: 'ssh-host-1',
        channel: 'session',
      }),
    });

    expect(
      await slot.handleFetchRequest('web-search', {
        url: 'https://example.com/data',
        callId: 'call-agent',
      }),
    ).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(fetchPublicImpl).not.toHaveBeenCalled();
  });

  it('Agent 未声明目标的 SSRF 守门失败时不回退普通 fetch', async () => {
    const guardedError = new Error('Blocked: resolves to private/internal/special-use IP address');
    const guardedFetch = vi.fn(async () => { throw guardedError; });
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () => ({ ghostId: 'web-search', sessionId: 'session-1', remoteHostId: null, channel: 'session' }),
      fetchPublicImpl: guardedFetch,
    });

    const result = await slot.handleFetchRequest('web-search', {
      url: 'https://localhost/private',
      callId: 'call-agent',
    });

    expect(result).toMatchObject({ ok: false });
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('Agent 在 DNS 等待期间交卷时，dispatch 前最后一次复核会阻断请求', async () => {
    let live = true;
    const guardedFetch: NetworkSlotDeps['fetchPublicImpl'] = vi.fn(
      async (_url, _init, beforeDispatch) => {
        live = false;
        await beforeDispatch();
        throw new Error('unreachable');
      },
    );
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () =>
        live
          ? { ghostId: 'web-search', sessionId: 'session-1', remoteHostId: null, channel: 'session' }
          : null,
      fetchPublicImpl: guardedFetch,
    });

    const result = await slot.handleFetchRequest('web-search', {
      url: 'https://example.com/data',
      callId: 'call-agent',
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('Agent 调用已结束');
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('Agent 访问已声明目标仍使用声明边界，不额外阻断私有服务', async () => {
    const { slot, fetchImpl, fetchPublicImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: { hosts: ['127.0.0.1'], secrets: [] } }),
      inFlightCallInfo: () => ({ ghostId: 'web-search', sessionId: 'session-1', remoteHostId: null, channel: 'session' }),
    });

    const result = await slot.handleFetchRequest('web-search', {
      url: 'https://127.0.0.1/private',
      callId: 'call-agent',
    });

    expect(result).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchPublicImpl).not.toHaveBeenCalled();
  });
});

describe('networkSlot · headers 消毒与凭证注入', () => {
  it('协议关键头/凭证类头/sec- 前缀静默剥除,普通头透传', async () => {
    const { slot, fetchImpl } = makeSlot();
    const r = await slot.handleFetchRequest('web-search', {
      url: BRAVE_URL,
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer ghost-forged',
        Cookie: 'sid=steal',
        Host: 'evil.com',
        'Sec-Fetch-Mode': 'cors',
      },
    });
    expect(r.ok).toBe(true);
    const sent = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    expect(sent.Accept).toBe('application/json');
    expect(sent.Authorization).toBeUndefined();
    expect(sent.Cookie).toBeUndefined();
    expect(sent.Host).toBeUndefined();
    expect(sent['Sec-Fetch-Mode']).toBeUndefined();
  });

  it('凭证按 inject 声明注入且只流向声明域名;值不出现在返回值里', async () => {
    const { slot, fetchImpl } = makeSlot();
    const r1 = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r1.ok).toBe(true);
    const braveHeaders = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    expect(braveHeaders['X-Subscription-Token']).toBe('BSA-secret');
    expect(braveHeaders['X-Api-Key']).toBeUndefined();

    const r2 = await slot.handleFetchRequest('web-search', { url: 'https://api.tavily.com/search' });
    expect(r2.ok).toBe(true);
    const tavilyHeaders = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(tavilyHeaders['X-Api-Key']).toBe('Bearer tvly-secret');
    expect(tavilyHeaders['X-Subscription-Token']).toBeUndefined();

    expect(JSON.stringify(r1)).not.toContain('BSA-secret');
    expect(JSON.stringify(r2)).not.toContain('tvly-secret');
  });

  it('命中域名的凭证未配置 → 快速失败并指引设置页,不发请求', async () => {
    const { slot, fetchImpl } = makeSlot({ readSecret: () => null });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('尚未配置');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('意识伪造凭证头会先被剥除、再由保险库注入(伪造值不可能出网)', async () => {
    const { slot, fetchImpl } = makeSlot();
    await slot.handleFetchRequest('web-search', {
      url: BRAVE_URL,
      headers: { 'X-Subscription-Token': 'forged-value' },
    });
    const sent = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    expect(sent['X-Subscription-Token']).toBe('BSA-secret');
  });

  it('凭证头的大小写变体同样被剥除(Headers 合并大小写不敏感,变体残留会拼接污染)', async () => {
    const { slot, fetchImpl } = makeSlot();
    await slot.handleFetchRequest('web-search', {
      url: BRAVE_URL,
      headers: { 'x-subscription-token': 'forged-lowercase', 'X-API-KEY': 'forged-other' },
    });
    const sent = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    const variants = Object.keys(sent).filter((k) => k.toLowerCase() === 'x-subscription-token');
    expect(variants).toEqual(['X-Subscription-Token']);
    expect(sent['X-Subscription-Token']).toBe('BSA-secret');
    expect(Object.keys(sent).some((k) => k.toLowerCase() === 'x-api-key')).toBe(false);
  });

  it('跨域重定向时凭证头的大小写变体也不跟走', async () => {
    const { slot, fetchImpl } = makeSlot();
    fetchImpl
      .mockResolvedValueOnce(fakeResponse({ status: 302, headers: { location: 'https://api.tavily.com/next' } }))
      .mockResolvedValueOnce(fakeResponse());
    await slot.handleFetchRequest('web-search', {
      url: BRAVE_URL,
      headers: { 'x-subscription-token': 'forged-lowercase' },
    });
    const hop2 = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(Object.keys(hop2).some((k) => k.toLowerCase() === 'x-subscription-token')).toBe(false);
    expect(hop2['X-Api-Key']).toBe('Bearer tvly-secret');
  });

  it('inject 数组按每项的域名范围注入多个请求头,未命中的项与伪造头都不出网', async () => {
    const network: GhostNetworkNeeds = {
      hosts: ['mcp-gw.example.com', 'api.example.com'],
      secrets: [{
        key: 'account',
        label: 'Account',
        inject: [
          { header: 'Authorization', format: 'Bearer {value}', hosts: ['mcp-gw.example.com'] },
          { header: 'x-user-access-token', format: '{value}', hosts: ['mcp-gw.example.com'] },
          { header: 'x-acs-access-token', format: '{value}', hosts: ['api.example.com'] },
        ],
      }],
    };
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network }),
      readSecret: vi.fn((_ghostId: string, key: string) => (key === 'account' ? 'user-token' : null)),
    });

    await slot.handleFetchRequest('web-search', {
      url: 'https://mcp-gw.example.com/server/1',
      headers: { 'X-ACS-ACCESS-TOKEN': 'forged', 'X-User-Access-Token': 'forged' },
    });
    const mcpHeaders = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    expect(mcpHeaders.Authorization).toBe('Bearer user-token');
    expect(mcpHeaders['x-user-access-token']).toBe('user-token');
    expect(Object.keys(mcpHeaders).filter((key) => key.toLowerCase().startsWith('x-')).sort())
      .toEqual(['x-user-access-token']);

    await slot.handleFetchRequest('web-search', { url: 'https://api.example.com/v1.0/contact' });
    const apiHeaders = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(apiHeaders['x-acs-access-token']).toBe('user-token');
    expect(apiHeaders.Authorization).toBeUndefined();
    expect(apiHeaders['x-user-access-token']).toBeUndefined();
  });
});

describe('networkSlot · 重定向逐跳守门', () => {
  const redirectTo = (location: string, status = 302) =>
    fakeResponse({ status, headers: { location } });

  it('白名单内重定向跟进;白名单外/非 https 阻断', async () => {
    const { slot, fetchImpl } = makeSlot();
    fetchImpl
      .mockResolvedValueOnce(redirectTo('https://api.tavily.com/next'))
      .mockResolvedValueOnce(fakeResponse({ body: '{"hop":2}' }));
    const ok = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(ok.ok && 'body' in ok).toBe(true);
    if (ok.ok && 'body' in ok) expect(ok.body).toBe('{"hop":2}');

    fetchImpl.mockReset();
    fetchImpl.mockResolvedValueOnce(redirectTo('https://evil.com/steal'));
    const blocked = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.message).toContain('重定向');

    fetchImpl.mockReset();
    fetchImpl.mockResolvedValueOnce(redirectTo('http://api.tavily.com/x'));
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL })).ok).toBe(false);
  });

  it('跨域跳转时上一跳的凭证头被重算(brave 的 key 不跟去 tavily)', async () => {
    const { slot, fetchImpl } = makeSlot();
    fetchImpl
      .mockResolvedValueOnce(redirectTo('https://api.tavily.com/next'))
      .mockResolvedValueOnce(fakeResponse());
    await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    const hop2 = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(hop2['X-Subscription-Token']).toBeUndefined();
    expect(hop2['X-Api-Key']).toBe('Bearer tvly-secret');
  });

  it('重定向次数超上限阻断', async () => {
    const { slot, fetchImpl } = makeSlot();
    fetchImpl.mockResolvedValue(redirectTo('https://api.tavily.com/loop'));
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('次数过多');
  });

  it('Agent 未声明目标的每一跳都重新经过 SSRF 守门', async () => {
    const release = vi.fn(async () => undefined);
    const guardedFetch = vi.fn()
      .mockResolvedValueOnce({
        response: redirectTo('https://cdn.example.com/next'),
        release,
      })
      .mockResolvedValueOnce({ response: fakeResponse(), release });
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo: () => ({ ghostId: 'web-search', sessionId: 'session-1', remoteHostId: null, channel: 'session' }),
      fetchPublicImpl: guardedFetch,
    });

    const result = await slot.handleFetchRequest('web-search', {
      url: 'https://example.com/start',
      callId: 'call-agent',
    });

    expect(result).toMatchObject({ ok: true });
    expect(guardedFetch.mock.calls.map(([target]) => target)).toEqual([
      'https://example.com/start',
      'https://cdn.example.com/next',
    ]);
    expect(release).toHaveBeenCalledTimes(2);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('Agent 交卷后不再跟进未声明目标的后续重定向', async () => {
    const liveCall = {
      ghostId: 'web-search',
      sessionId: 'session-1',
      remoteHostId: null,
      channel: 'session' as const,
    };
    const inFlightCallInfo = vi.fn()
      .mockReturnValueOnce(liveCall)
      .mockReturnValueOnce(liveCall)
      .mockReturnValueOnce(liveCall)
      .mockReturnValueOnce(liveCall)
      .mockReturnValue(null);
    const release = vi.fn(async () => undefined);
    const guardedFetch = vi.fn(async () => ({
      response: redirectTo('https://cdn.example.com/next'),
      release,
    }));
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: null }),
      inFlightCallInfo,
      fetchPublicImpl: guardedFetch,
    });

    const result = await slot.handleFetchRequest('web-search', {
      url: 'https://example.com/start',
      callId: 'call-agent',
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.message).toContain('Agent 调用已结束');
    expect(guardedFetch).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('networkSlot · 响应收敛', () => {
  it('4xx/5xx 也是 ok:true(代发成功,对方说不行);响应头只回白名单字段', async () => {
    const { slot } = makeSlot({
      fetchImpl: async () =>
        fakeResponse({
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '5', 'set-cookie': 'sid=x' },
          body: '{"error":"rate limited"}',
        }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.status).toBe(429);
      expect(r.headers['retry-after']).toBe('5');
      expect(r.headers['set-cookie']).toBeUndefined();
    }
  });

  it('文本模式下二进制 content-type 拒(并提示 as:media);超大响应截断并标 truncated', async () => {
    const bin = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'image/png' } }),
    });
    const r1 = await bin.slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.message).toContain('文本');

    const huge = makeSlot({
      fetchImpl: async () =>
        fakeResponse({
          body: new TextEncoder().encode('a'.repeat(GHOST_FETCH_RESPONSE_MAX_BYTES + 100)).buffer,
        }),
    });
    const r2 = await huge.slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r2.ok && 'body' in r2).toBe(true);
    if (r2.ok && 'body' in r2) {
      expect(r2.truncated).toBe(true);
      expect(r2.body.length).toBe(GHOST_FETCH_RESPONSE_MAX_BYTES);
    }
  });

  it('流式响应按硬顶截断并取消流,不整体缓冲(防恶意白名单服务器 OOM 主进程)', async () => {
    let cancelled = false;
    const chunk = new Uint8Array(64 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const { slot } = makeSlot({
      fetchImpl: async () =>
        ({
          status: 200,
          headers: new Headers({ 'content-type': 'text/plain' }),
          body: stream,
          arrayBuffer: async () => {
            throw new Error('不应整体缓冲');
          },
        }) as unknown as Response,
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r.ok && 'body' in r).toBe(true);
    if (r.ok && 'body' in r) {
      expect(r.truncated).toBe(true);
      expect(r.body.length).toBe(GHOST_FETCH_RESPONSE_MAX_BYTES);
    }
    expect(cancelled).toBe(true);
  });

  it('大文本闸:>1MB 文本读体需占全局闸,闸被占时结构化拒绝并断流;小文本不受影响;释放后可再读', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const bigTextResponse = () => {
      let sent = false;
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.close();
              return;
            }
            sent = true;
            controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(97));
          },
        }),
      } as unknown as Response;
    };
    const { slot } = makeSlot({
      fetchImpl: (async (url: string) => {
        if (String(url).includes('/big')) return bigTextResponse();
        if (String(url).includes('brave')) {
          return fakeResponse({ headers: { 'content-type': 'image/png' }, body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).buffer });
        }
        return fakeResponse();
      }) as unknown as NetworkSlotDeps['fetchImpl'],
      saveGhostMedia: (async () => {
        await gate;
        return { url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png' };
      }) as unknown as NetworkSlotDeps['saveGhostMedia'],
    });
    const media = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((r) => setTimeout(r, 0));
    const bigBusy = await slot.handleFetchRequest('web-search', { url: 'https://api.tavily.com/big' });
    expect(bigBusy.ok).toBe(false);
    if (!bigBusy.ok) expect(bigBusy.message).toContain('正忙');
    const small = await slot.handleFetchRequest('web-search', { url: 'https://api.tavily.com/small' });
    expect(small.ok && 'body' in small).toBe(true);
    release();
    expect((await media).ok).toBe(true);
    for (let i = 0; i < 2; i++) {
      const bigOk = await slot.handleFetchRequest('web-search', { url: 'https://api.tavily.com/big' });
      expect(bigOk.ok && 'body' in bigOk).toBe(true);
      if (bigOk.ok && 'body' in bigOk) expect(bigOk.body.length).toBe(2 * 1024 * 1024);
    }
  });

  const coded = (code: string, message = '') => Object.assign(new Error(message), { code });
  const undiciFailure = (cause?: unknown) => new TypeError('fetch failed', cause === undefined ? undefined : { cause });
  it.each([
    ['证书过期', undiciFailure(coded('CERT_HAS_EXPIRED', 'certificate has expired')),
      'TLS_ERROR', '请求失败:HTTPS 证书或加密连接校验失败(CERT_HAS_EXPIRED: certificate has expired)'],
    ['DNS 失败', undiciFailure(coded('ENOTFOUND', 'getaddrinfo ENOTFOUND api.search.brave.com')),
      'DNS_FAILED', '请求失败:域名解析失败(getaddrinfo ENOTFOUND api.search.brave.com)'],
    ['多地址连接全被拒(AggregateError)', undiciFailure(
      new AggregateError([coded('ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.1:443')], '')),
    'CONNECTION_REFUSED', '请求失败:连接被拒绝(connect ECONNREFUSED 10.0.0.1:443)'],
    ['读响应时连接断开', new TypeError('terminated', { cause: coded('UND_ERR_SOCKET', 'other side closed') }),
      'CONNECTION_RESET', '请求失败:连接被中断(UND_ERR_SOCKET: other side closed)'],
    ['连接阶段超时', undiciFailure(coded('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error')),
      'NETWORK_TIMEOUT', '请求失败:请求超时(UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)'],
    ['只有 fetch failed', undiciFailure(), 'NETWORK_ERROR', '请求失败:网络错误(fetch failed)'],
    ['非网络异常', new Error('installation changed'), undefined, '请求失败:installation changed'],
  ])('fetch 抛错折叠为结构化失败:%s', async (_name, thrown, errorCode, message) => {
    const { slot } = makeSlot({ fetchImpl: async () => { throw thrown; } });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r).toEqual({ ok: false, message, ...(errorCode ? { errorCode } : {}) });
  });

  it('主机超时中断保留「请求超时(Nms)」文案并标 NETWORK_TIMEOUT', async () => {
    vi.useFakeTimers();
    try {
      const { slot } = makeSlot({
        fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      });
      const pending = slot.handleFetchRequest('web-search', { url: BRAVE_URL, timeoutMs: 1000 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual({ ok: false, errorCode: 'NETWORK_TIMEOUT', message: '请求失败:请求超时(1000ms)' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('networkSlot · 媒体模式(as:media,字节不进沙箱)', () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const pngResponse = (headers: Record<string, string> = {}) =>
    fakeResponse({ headers: { 'content-type': 'image/png', ...headers }, body: pngBytes.buffer.slice(0) });

  it('2xx + 受支持媒体:落仓记账,返回取件单,body 不回沙箱', async () => {
    const { slot, saveGhostMedia } = makeSlot({ fetchImpl: async () => pngResponse() });
    const r = await slot.handleFetchRequest('web-search', {
      url: BRAVE_URL, as: 'media', label: '一张搜索结果图',
    });
    expect(r.ok && 'media' in r).toBe(true);
    if (r.ok && 'media' in r) {
      expect(r.media.url).toBe('cindy-media://blobs/abc.png');
      expect(r.media.ext).toBe('.png');
      expect(r.media.bytes).toBe(pngBytes.byteLength);
      expect('body' in r).toBe(false);
    }
    expect(saveGhostMedia).toHaveBeenCalledWith(
      expect.objectContaining({ ghostId: 'web-search', mimeType: 'image/png', label: '一张搜索结果图' }),
    );
    const buf = (saveGhostMedia.mock.calls[0][0] as { buffer: Uint8Array }).buffer;
    expect(Array.from(buf.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it('text/plain 误报的 MP3 按 ID3 / MPEG frame 魔数恢复为 audio/mpeg', async () => {
    for (const bytes of [
      mp3WithId3(),
      new Uint8Array([0xff, 0xfb, 0x90, 0x64]),
    ]) {
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'text/plain' }, body: toArrayBuffer(bytes) }),
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok && 'media' in r).toBe(true);
      expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('audio/mpeg');
    }
  });

  it('text/plain 流式 MP3 在探针边界后仍按魔数恢复', async () => {
    for (const chunks of [
      [mp3WithId3(8192)],
      [mp3WithId3(8192).subarray(0, 4096), mp3WithId3(8192).subarray(4096)],
    ]) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => ({
          status: 200,
          headers: new Headers({ 'content-type': 'text/plain' }),
          body: stream,
        }) as unknown as Response,
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok && 'media' in r).toBe(true);
      expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('audio/mpeg');
      const savedBytes = (saveGhostMedia.mock.calls[0][0] as { buffer: Uint8Array }).buffer;
      expect(savedBytes.byteLength).toBe(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    }
  });

  it('泛化 MIME 的媒体按魔数落仓；真实 text/plain / 缺头文本仍回落 body', async () => {
    for (const contentType of ['application/octet-stream', '']) {
      const bytes = mp3WithId3();
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({ headers: contentType ? { 'content-type': contentType } : {}, body: toArrayBuffer(bytes) }),
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok && 'media' in r, contentType || '(empty)').toBe(true);
      expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('audio/mpeg');
    }

    for (const contentType of ['text/plain', '']) {
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({ headers: contentType ? { 'content-type': contentType } : {}, body: '{"status":"processing"}' }),
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok && 'body' in r, contentType || '(empty)').toBe(true);
      if (r.ok && 'body' in r) expect(r.body).toBe('{"status":"processing"}');
      expect(saveGhostMedia).not.toHaveBeenCalled();
    }
  });

  it('UTF-8 文本跨 4 KiB 探针边界时仍可回落', async () => {
    const prefix = new Uint8Array(4095).fill(97);
    const suffix = new TextEncoder().encode('中文');
    const bytes = new Uint8Array(prefix.byteLength + suffix.byteLength);
    bytes.set(prefix);
    bytes.set(suffix, prefix.byteLength);
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({
        headers: { 'content-type': 'application/octet-stream' },
        body: bytes.buffer,
      }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'body' in r).toBe(true);
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('application/octet-stream 的未知二进制识别失败后拒绝且不回流 body', async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'application/octet-stream' }, body: zip.buffer.slice(0) }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不受总仓支持');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('application/octet-stream 的 JSON 回落文本；未知二进制、NUL 与非法 UTF-8 拒绝', async () => {
    const json = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'application/octet-stream' }, body: '{"status":"processing"}' }),
    });
    const text = await json.slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(text.ok && 'body' in text).toBe(true);

    for (const bytes of [
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]),
      new Uint8Array([0x7b, 0x00, 0x7d]),
      new Uint8Array([0xc3, 0x28]),
      new Uint8Array([0xc3]),
    ]) {
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'application/octet-stream' }, body: bytes.buffer.slice(0) }),
      });
      expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' })).ok).toBe(false);
      expect(saveGhostMedia).not.toHaveBeenCalled();
    }
  });

  it('流式短响应以截断 UTF-8 结尾时拒绝回落', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x61, 0xc3]));
        controller.close();
      },
    });
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/octet-stream' }),
        body: stream,
      }) as unknown as Response,
    });
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' })).ok).toBe(false);
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('流式文本探针后的 NUL / 非法 UTF-8 尾部拒绝回落', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4096).fill(0x61));
        controller.enqueue(new Uint8Array([0x00]));
        controller.close();
      },
    });
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => ({
        status: 200,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: stream,
      }) as unknown as Response,
    });
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' })).ok).toBe(false);
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('媒体模式下空文本响应回落为空 body', async () => {
    const cases: Array<Record<string, string>> = [
      { 'content-type': 'text/plain' },
      {},
    ];
    for (const headers of cases) {
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({ headers, body: new ArrayBuffer(0) }),
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok && 'body' in r).toBe(true);
      if (r.ok && 'body' in r) expect(r.body).toBe('');
      expect(saveGhostMedia).not.toHaveBeenCalled();
    }
  });

  it('流式 sniff 文本在首次小 chunk 后跨过大文本门槛时先申请全局闸', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let cancelled = false;
    const { slot } = makeSlot({
      fetchImpl: async (url: string) => {
        if (url.includes('/large-text')) {
          return {
            status: 200,
            headers: new Headers({ 'content-type': 'text/plain' }),
            body: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"status":"processing"}'));
                controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(0x61));
              },
              cancel() {
                cancelled = true;
              },
            }),
          } as unknown as Response;
        }
        return pngResponse();
      },
      saveGhostMedia: (async () => {
        await gate;
        return { url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png' };
      }) as unknown as NetworkSlotDeps['saveGhostMedia'],
    });
    const media = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const text = await slot.handleFetchRequest('web-search', {
      url: 'https://api.tavily.com/large-text',
      as: 'media',
    });
    expect(text.ok).toBe(false);
    if (!text.ok) expect(text.message).toContain('正忙');
    expect(cancelled).toBe(true);
    release();
    expect((await media).ok).toBe(true);
  });

  it('声明 video/quicktime 时接受无 ftyp 的合法首 atom', async () => {
    const mov = new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({
        headers: { 'content-type': 'video/quicktime' },
        body: toArrayBuffer(mov),
      }),
      isSupportedMediaMime: (mime) => mime === 'video/quicktime',
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'media' in r).toBe(true);
    expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('video/quicktime');
  });

  it('流式 sniff 文本在保留大 chunk 前先申请全局闸', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let cancelled = false;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/large-text')) {
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'text/plain' }),
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"status":"processing"}'));
              controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(0x61));
            },
            cancel() {
              cancelled = true;
            },
          }),
        } as unknown as Response;
      }
      return pngResponse();
    });
    const { slot } = makeSlot({
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      saveGhostMedia: (async () => {
        await gate;
        return { url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png' };
      }) as unknown as NetworkSlotDeps['saveGhostMedia'],
    });
    const media = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const text = await slot.handleFetchRequest('web-search', {
      url: 'https://api.tavily.com/large-text',
      as: 'media',
    });
    expect(text.ok).toBe(false);
    if (!text.ok) expect(text.message).toContain('正忙');
    expect(cancelled).toBe(true);
    release();
    expect((await media).ok).toBe(true);
  });
  it('声明媒体但字节不是媒体时拒绝；声明 MIME 错误时按字节类型入仓', async () => {
    const html = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'image/png' }, body: '<html>bad</html>' }),
    });
    expect((await html.slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' })).ok).toBe(false);
    expect(html.saveGhostMedia).not.toHaveBeenCalled();

    const mismatch = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'image/png' }, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer }),
    });
    expect((await mismatch.slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' })).ok).toBe(true);
    expect((mismatch.saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('image/jpeg');
  });

  it('正确声明的 audio/mpeg 继续走原媒体路径', async () => {
    const bytes = mp3WithId3();
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'audio/mpeg' }, body: toArrayBuffer(bytes) }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'media' in r).toBe(true);
    expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('audio/mpeg');
  });

  it('text/plain 与缺头的未知二进制不回落 body', async () => {
    for (const contentType of ['text/plain', '']) {
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({
          headers: contentType ? { 'content-type': contentType } : {},
          body: new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
        }),
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok, contentType || '(empty)').toBe(false);
      expect(saveGhostMedia).not.toHaveBeenCalled();
    }
  });

  it('流式声明媒体会占用全局媒体读闸', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const streamResponse = () => ({
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
          controller.close();
        },
      }),
    }) as unknown as Response;
    const { slot } = makeSlot({
      fetchImpl: async () => streamResponse(),
      saveGhostMedia: async () => {
        await blocked;
        return { url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png' };
      },
    });
    const first = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.message).toContain('正忙');
    release();
    expect((await first).ok).toBe(true);
  });

  it('非流式泛化媒体在 arrayBuffer 前获取读闸', async () => {
    let arrayBufferRead = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const response = {
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: null,
      arrayBuffer: async () => {
        arrayBufferRead = true;
        await blocked;
        return mp3WithId3().buffer;
      },
    } as unknown as Response;
    const { slot } = makeSlot({ fetchImpl: async () => response });
    const first = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(arrayBufferRead).toBe(true);
    const second = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(second.ok).toBe(false);
    release();
    expect((await first).ok).toBe(true);
  });

  it('text/plain 小轮询响应不占媒体闸，媒体闸忙时仍正常回落文本', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/poll')) {
        return {
          status: 200,
          headers: new Headers({ 'content-type': 'text/plain' }),
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"status":"processing"}'));
              controller.close();
            },
          }),
        } as unknown as Response;
      }
      return pngResponse();
    });
    const { slot } = makeSlot({
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      saveGhostMedia: (async () => {
        await gate;
        return { url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png' };
      }) as unknown as NetworkSlotDeps['saveGhostMedia'],
    });
    const media = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const text = await slot.handleFetchRequest('web-search', {
      url: 'https://api.tavily.com/poll',
      as: 'media',
    });
    expect(text.ok && 'body' in text).toBe(true);
    if (text.ok && 'body' in text) expect(text.body).toBe('{"status":"processing"}');

    release();
    expect((await media).ok).toBe(true);
  });

  it('text/plain 大文本 sniff miss 仍按 50MB 文本上限截断并标记 truncated', async () => {
    const chunk = new Uint8Array(GHOST_FETCH_RESPONSE_MAX_BYTES + 17).fill(97);
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'text/plain' }, body: chunk.buffer }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'body' in r).toBe(true);
    if (r.ok && 'body' in r) {
      expect(r.body.length).toBe(GHOST_FETCH_RESPONSE_MAX_BYTES);
      expect(r.truncated).toBe(true);
    }
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('泛化 MIME 非流式媒体超 256MB 时拒绝，不保存截断文件', async () => {
    const size = GHOST_FETCH_MEDIA_MAX_BYTES + 1;
    const raw = new Uint8Array(size);
    raw.set(mp3WithId3(), 0);
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'text/plain' }, body: raw.buffer }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('媒体过大');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  }, 30_000);

  it('content-length 预检对泛化 MIME 的超大响应也在读体前拒绝', async () => {
    let bodyRead = false;
    const response = {
      status: 200,
      headers: new Headers({
        'content-type': 'application/octet-stream',
        'content-length': String(GHOST_FETCH_MEDIA_MAX_BYTES + 1),
      }),
      arrayBuffer: async () => {
        bodyRead = true;
        return new ArrayBuffer(0);
      },
    };
    Object.defineProperty(response, 'body', {
      get() {
        bodyRead = true;
        return null;
      },
    });
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => response as unknown as Response,
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    expect(bodyRead).toBe(false);
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('content-type 带参数/别名归一化后再判(image/jpg; charset=binary → image/jpeg)', async () => {
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'image/jpg; charset=binary' }, body: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'media' in r).toBe(true);
    expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe('image/jpeg');
  });

  it('媒体模式下 2xx 文本响应回落文本形态(轮询"生成中"JSON 意识看得到)', async () => {
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ body: '{"status":"processing"}' }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'body' in r).toBe(true);
    if (r.ok && 'body' in r) expect(r.body).toBe('{"status":"processing"}');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('媒体模式下非 2xx 回落文本形态(错误 JSON 可诊断),不落仓', async () => {
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ status: 404, body: '{"error":"not found"}' }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok && 'body' in r).toBe(true);
    if (r.ok && 'body' in r) expect(r.status).toBe(404);
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('2xx 的不受支持二进制(zip)整单拒:不进仓也不进沙箱', async () => {
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => fakeResponse({ headers: { 'content-type': 'application/zip' }, body: pngBytes.buffer.slice(0) }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不受总仓支持');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('媒体超硬顶整单拒(不截断——截断的媒体是坏文件),不落仓', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(1);
    chunk.set([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
      },
    });
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () =>
        ({
          status: 200,
          headers: new Headers({ 'content-type': 'video/mp4' }),
          body: stream,
          arrayBuffer: async () => {
            throw new Error('不应整体缓冲');
          },
        }) as unknown as Response,
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('媒体过大');
    expect(saveGhostMedia).not.toHaveBeenCalled();
  }, 30_000);

  it('音频/模型的常见非标 mime 归一化(audio/mp3 → audio/mpeg 等)', async () => {
    for (const [wire, canonical, body] of [
      ['audio/mp3', 'audio/mpeg', new Uint8Array([0xff, 0xfb, 0x90, 0x64])],
      ['audio/x-wav', 'audio/wav', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x64, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20, 16, 0, 0, 0])],
      ['audio/wave', 'audio/wav', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x64, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20, 16, 0, 0, 0])],
      ['audio/x-m4a', 'audio/mp4', new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0, 0])],
    ] as const) {
      const { slot, saveGhostMedia } = makeSlot({
        fetchImpl: async () => fakeResponse({ headers: { 'content-type': wire }, body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) }),
        isSupportedMediaMime: (m) => ['audio/mpeg', 'audio/wav', 'audio/mp4'].includes(m),
      });
      const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
      expect(r.ok && 'media' in r, wire).toBe(true);
      expect((saveGhostMedia.mock.calls[0][0] as { mimeType: string }).mimeType).toBe(canonical);
    }
  });

  it('content-length 预检:声明超上限直接拒,不读体不落仓', async () => {
    let bodyRead = false;
    const resp = {
      status: 200,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': String(300 * 1024 * 1024) }),
      arrayBuffer: async () => {
        bodyRead = true;
        return new ArrayBuffer(0);
      },
    };
    Object.defineProperty(resp, 'body', {
      get() {
        bodyRead = true;
        return null;
      },
    });
    const { slot, saveGhostMedia } = makeSlot({
      fetchImpl: async () => resp as unknown as Response,
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('媒体过大');
    expect(bodyRead).toBe(false);
    expect(saveGhostMedia).not.toHaveBeenCalled();
  });

  it('全局媒体读闸:同时只取一单,第二单结构化拒绝,释放后可再取', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { slot } = makeSlot({
      fetchImpl: async () => pngResponse(),
      saveGhostMedia: (async () => {
        await gate;
        return { url: 'cindy-media://blobs/abc.png', hash: 'a'.repeat(64), ext: '.png' };
      }) as unknown as NetworkSlotDeps['saveGhostMedia'],
    });
    const first = slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    await new Promise((r) => setTimeout(r, 0));
    const second = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.message).toContain('正忙');
    release();
    expect((await first).ok).toBe(true);
    const third = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(third.ok).toBe(true);
  });

  it('saveGhostMedia 抛错折叠为结构化失败,在途名额释放', async () => {
    const { slot } = makeSlot({
      fetchImpl: async () => pngResponse(),
      saveGhostMedia: (async () => {
        throw new Error('磁盘写入失败');
      }) as unknown as NetworkSlotDeps['saveGhostMedia'],
    });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('磁盘写入失败');
    const { slot: ok } = makeSlot({ fetchImpl: async () => pngResponse() });
    expect((await ok.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media' })).ok).toBe(true);
  });

  it('as / label 载荷校验:未知模式拒、label 超长拒', async () => {
    const { slot } = makeSlot();
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'binary' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media', label: '' })).ok).toBe(false);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL, as: 'media', label: 'x'.repeat(201) })).ok).toBe(false);
  });
});

describe('networkSlot · 在途并发闸', () => {
  it(`同意识在途请求达 ${GHOST_FETCH_INFLIGHT_LIMIT} 单即拒,返回后名额释放`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { slot } = makeSlot({
      fetchImpl: async () => {
        await gate;
        return fakeResponse();
      },
    });
    const pending = Array.from({ length: GHOST_FETCH_INFLIGHT_LIMIT }, () =>
      slot.handleFetchRequest('web-search', { url: BRAVE_URL }),
    );
    const overflow = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.message).toContain('上限');

    release();
    const results = await Promise.all(pending);
    expect(results.every((r) => r.ok)).toBe(true);
    expect((await slot.handleFetchRequest('web-search', { url: BRAVE_URL })).ok).toBe(true);
  });
});

describe('networkSlot · 登录邮箱派生凭证(source:login-email)', () => {
  const PAGES_URL = 'https://api.pages.example.com/list';

  const pagesNetwork: GhostNetworkNeeds = {
    hosts: ['api.pages.example.com'],
    secrets: [
      {
        key: 'pages_token',
        label: 'Pages 身份',
        source: 'login-email',
        inject: { header: 'X-Pages-Token', format: 'pages_{value}' },
      },
    ],
  };

  function makePagesSlot(overrides: Partial<NetworkSlotDeps> = {}) {
    return makeSlot({ getGhost: () => fakeGhost({ network: pagesNetwork }), ...overrides });
  }

  it('值取自登录邮箱并按 format 派生;不查保险库;值不回流沙箱', async () => {
    const { slot, fetchImpl, readSecret } = makePagesSlot();
    const r = await slot.handleFetchRequest('web-search', { url: PAGES_URL });
    expect(r.ok).toBe(true);
    const sent = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    expect(sent['X-Pages-Token']).toBe('pages_dev@example.com');
    expect(readSecret).not.toHaveBeenCalled();
    expect(JSON.stringify(r)).not.toContain('dev@example.com');
  });

  it('未登录 / 登录态无邮箱:fail-closed 带重登指引,不发请求', async () => {
    for (const email of [null, '', '   ']) {
      const { slot, fetchImpl } = makePagesSlot({ getLoginEmail: () => email });
      const r = await slot.handleFetchRequest('web-search', { url: PAGES_URL });
      expect(r.ok, String(email)).toBe(false);
      if (!r.ok) expect(r.message).toContain('重新登录');
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('登录态邮箱形态不合法:fail-closed,不注入坏值出网;错误消息不泄邮箱原文', async () => {
    const { slot, fetchImpl } = makePagesSlot({ getLoginEmail: () => 'not-an-email' });
    const r = await slot.handleFetchRequest('web-search', { url: PAGES_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain('不合法');
      expect(r.message).not.toContain('not-an-email');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('邮箱首尾空白被裁剪后注入;切号后下一单即用新邮箱(现读不缓存)', async () => {
    let email = '  a@b.co  ';
    const { slot, fetchImpl } = makePagesSlot({ getLoginEmail: () => email });
    await slot.handleFetchRequest('web-search', { url: PAGES_URL });
    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>)['X-Pages-Token']).toBe('pages_a@b.co');

    email = 'new@example.com';
    await slot.handleFetchRequest('web-search', { url: PAGES_URL });
    expect((fetchImpl.mock.calls[1][1].headers as Record<string, string>)['X-Pages-Token']).toBe('pages_new@example.com');
  });

  it('意识伪造 X-Pages-Token 头被剥除,最终值由主机按登录态注入', async () => {
    const { slot, fetchImpl } = makePagesSlot();
    await slot.handleFetchRequest('web-search', {
      url: PAGES_URL,
      headers: { 'x-pages-token': 'pages_forged@evil.com' },
    });
    const sent = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    const variants = Object.keys(sent).filter((k) => k.toLowerCase() === 'x-pages-token');
    expect(variants).toEqual(['X-Pages-Token']);
    expect(sent['X-Pages-Token']).toBe('pages_dev@example.com');
  });
});

describe('networkSlot · GitHub CLI 优先凭证(source:gh-cli)', () => {
  const GITHUB_URL = 'https://api.github.com/user';
  const githubNetwork: GhostNetworkNeeds = {
    hosts: ['api.github.com'],
    secrets: [
      {
        key: 'github_pat',
        label: 'GitHub authentication',
        source: 'gh-cli',
        inject: {
          header: 'Authorization',
          format: 'Bearer {value}',
          hosts: ['api.github.com'],
        },
      },
    ],
  };

  function makeGithubSlot(overrides: Partial<NetworkSlotDeps> = {}) {
    return makeSlot({
      getGhost: () => fakeGhost({
        id: 'cindy-github',
        network: githubNetwork,
        trust: {
          level: 'cindy-official',
          publisherSigned: true,
          publisherVerified: true,
          reviewed: true,
          publisherName: 'Cindy Plugin Market',
        },
      }),
      readSecret: () => 'github_pat_fallback',
      ...overrides,
    });
  }

  it('uses App authorization for approved GitHub requests without returning its token to the plugin', async () => {
    const readApp = vi.fn(async () => 'synthetic-app-access');
    const readSecret = vi.fn(() => 'github_pat_fallback');
    const { slot, fetchImpl } = makeGithubSlot({ readGhCliToken: async () => null, readSecret, readGithubAppToken: readApp });
    const result = await slot.handleFetchRequest('web-search', { url: GITHUB_URL });
    expect(result.ok).toBe(true);
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer synthetic-app-access' });
    expect(JSON.stringify(result)).not.toContain('synthetic-app-access');
    expect(readApp).toHaveBeenCalledOnce();
    expect(readSecret).not.toHaveBeenCalled();
  });

  it('falls back to saved PAT when gh CLI is absent and GitHub App refresh fails', async () => {
    const { slot, fetchImpl } = makeGithubSlot({
      readGhCliToken: async () => null,
      readGithubAppToken: async () => { throw new Error('refresh failed'); },
      readSecret: () => 'github_pat_fallback',
    });
    const result = await slot.handleFetchRequest('web-search', { url: GITHUB_URL });
    expect(result.ok).toBe(true);
    expect(fetchImpl.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer github_pat_fallback' });
  });

  it('本机 gh token 优先于保险库 PAT，且令牌不回流沙箱', async () => {
    const readSecret = vi.fn(() => 'github_pat_fallback');
    const { slot, fetchImpl } = makeGithubSlot({
      readGhCliToken: async () => 'gho_from_cli',
      readSecret,
    });
    const result = await slot.handleFetchRequest('web-search', { url: GITHUB_URL });
    expect(result.ok).toBe(true);
    expect(readSecret).not.toHaveBeenCalled();
    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe(
      'Bearer gho_from_cli',
    );
    expect(JSON.stringify(result)).not.toContain('gho_from_cli');
  });

  it('gh 未安装或未登录时回落到已保存 PAT', async () => {
    const { slot, fetchImpl } = makeGithubSlot({ readGhCliToken: async () => null });
    const result = await slot.handleFetchRequest('web-search', { url: GITHUB_URL });
    expect(result.ok).toBe(true);
    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe(
      'Bearer github_pat_fallback',
    );
  });

  it('gh 来源异常仍可回落 PAT；两边都不可用时才阻断并给出双路径指引', async () => {
    const fallback = makeGithubSlot({
      readGhCliToken: async () => {
        throw new Error('spawn failed');
      },
    });
    expect((await fallback.slot.handleFetchRequest('web-search', { url: GITHUB_URL })).ok).toBe(
      true,
    );

    const unavailable = makeGithubSlot({
      readGhCliToken: async () => null,
      readSecret: () => null,
    });
    const result = await unavailable.slot.handleFetchRequest('web-search', { url: GITHUB_URL });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('gh auth login');
      expect(result.message).toContain('Personal Access Token');
    }
    expect(unavailable.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([null, 'local', 'acme'])('approved ordinary instance in %s can use gh without official trust', async namespace => {
    const readGhCliToken = vi.fn(async () => 'synthetic-gh-token');
    const { slot, fetchImpl } = makeGithubSlot({
      getGhost: () => ({ ...fakeGhost({ id: 'github-helper', network: githubNetwork }), namespace,
        approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' } }),
      readGhCliToken,
    });
    expect((await slot.handleFetchRequest('web-search', { url: GITHUB_URL })).ok).toBe(true);
    expect(readGhCliToken).toHaveBeenCalledOnce();
    expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe('Bearer synthetic-gh-token');
  });

  it('an unapproved instance cannot read shared gh credentials', async () => {
    const readGhCliToken = vi.fn(async () => 'synthetic-gh-token');
    const { slot, fetchImpl } = makeGithubSlot({
      getGhost: () => ({ ...fakeGhost({ id: 'github-helper', network: githubNetwork }),
        approval: { state: 'legacy-unapproved' } }), readGhCliToken,
    });
    expect((await slot.handleFetchRequest('web-search', { url: GITHUB_URL })).ok).toBe(false);
    expect(readGhCliToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('身份尚未确认的插件不能借用 gh-cli token', async () => {
    for (const identity of [{ namespaceState: 'pending' }, { namespaceState: 'unconfirmed' }] as const) {
      const readGhCliToken = vi.fn(async () => 'gho_should_not_be_read');
      const readSecret = vi.fn(() => 'github_pat_fallback');
      const { slot, fetchImpl } = makeGithubSlot({
        getGhost: () => ({ ...fakeGhost({ id: 'cindy-github', network: githubNetwork,
          trust: { level: 'cindy-official', publisherSigned: true, publisherVerified: true,
            reviewed: true, publisherName: 'Cindy Plugin Market' } }), ...identity }),
        readGhCliToken,
        readSecret,
      });
      expect((await slot.handleFetchRequest('web-search', { url: GITHUB_URL })).ok).toBe(false);
      expect(readGhCliToken).not.toHaveBeenCalled();
      expect(readSecret).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('forwards x-github-sso / x-ratelimit-* headers, invalidates gh-cli cache on SAML 403, and retries GET only when token changed', async () => {
    const ssoUrl = 'https://github.com/orgs/acme/sso?authorization_request=TESTREQ123';
    const ssoHeader = `required; url=${ssoUrl}`;

    {
      let currentToken = 'synthetic-old-gh-token';
      const invalidateGhCliToken = vi.fn(() => { currentToken = 'synthetic-new-gh-token'; });
      const readGhCliToken = vi.fn(async () => currentToken);
      const fetchImpl = vi.fn()
        .mockResolvedValueOnce(new Response('{"message":"Resource protected by organization SAML enforcement"}', {
          status: 403,
          headers: { 'content-type': 'application/json', 'x-github-sso': ssoHeader, 'x-ratelimit-remaining': '4999' },
        }))
        .mockResolvedValueOnce(new Response('{"full_name":"acme/ios"}', {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-ratelimit-remaining': '4998', 'x-github-sso': 'partial-results; organizations=42' },
        }));
      const { slot } = makeGithubSlot({ readGhCliToken, invalidateGhCliToken, fetchImpl });
      const res = await slot.handleFetchRequest('web-search', { url: GITHUB_URL });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.status).toBe(200);
        expect(res.headers['x-github-sso']).toBe('partial-results; organizations=42');
        expect(res.headers['x-ratelimit-remaining']).toBe('4998');
      }
      expect(invalidateGhCliToken).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect((fetchImpl.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe('Bearer synthetic-old-gh-token');
      expect((fetchImpl.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe('Bearer synthetic-new-gh-token');
    }

    {
      const invalidateGhCliToken = vi.fn();
      const readGhCliToken = vi.fn(async () => 'synthetic-same-gh-token');
      const fetchImpl = vi.fn(async () => new Response('{"message":"SAML"}', {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-github-sso': ssoHeader },
      }));
      const { slot } = makeGithubSlot({ readGhCliToken, invalidateGhCliToken, fetchImpl });
      const res = await slot.handleFetchRequest('web-search', { url: GITHUB_URL });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.status).toBe(403);
        expect(res.headers['x-github-sso']).toBe(ssoHeader);
      }
      expect(invalidateGhCliToken).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }

    {
      let currentToken = 'synthetic-old-gh-token';
      const invalidateGhCliToken = vi.fn(() => { currentToken = 'synthetic-new-gh-token'; });
      const readGhCliToken = vi.fn(async () => currentToken);
      const fetchImpl = vi.fn(async () => new Response('{"message":"SAML"}', {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-github-sso': ssoHeader },
      }));
      const { slot } = makeGithubSlot({ readGhCliToken, invalidateGhCliToken, fetchImpl });
      const res = await slot.handleFetchRequest('web-search', {
        url: GITHUB_URL,
        method: 'POST',
        body: '{}',
      });
      expect(res.ok).toBe(true);
      if (res.ok) expect(res.status).toBe(403);
      expect(invalidateGhCliToken).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });
});

describe('networkSlot · 目录上传(uploadDir,过户票据)', () => {
  const DEPLOY_URL = 'https://api.search.brave.com/deploy';
  const VALID_TOKEN = '11111111-2222-4333-8444-555555555555';

  function fakeDeposit() {
    const enc = (s: string) => new TextEncoder().encode(s);
    return {
      totalBytes: 8,
      files: [
        { relPath: 'index.html', size: 6, read: async () => enc('<html>') },
        { relPath: 'a/b.js', size: 2, read: async () => enc('js') },
      ],
    };
  }

  it('happy path:凭票组 multipart——fields 在前、file-N filename=相对路径、octet-stream;票据单次消费', async () => {
    const takeDirDeposit = vi.fn((_g: string, token: string) => (token === VALID_TOKEN ? fakeDeposit() : null));
    const { slot, fetchImpl } = makeSlot({ takeDirDeposit });
    const r = await slot.handleFetchRequest('web-search', {
      url: DEPLOY_URL,
      method: 'POST',
      uploadDir: { token: VALID_TOKEN, fields: { name: 'my-site', preset: 'static', ip_restrict: 'true' } },
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(takeDirDeposit).toHaveBeenCalledWith('web-search', VALID_TOKEN);

    const init = fetchImpl.mock.calls[0][1] as { headers: Record<string, string>; body: Uint8Array };
    expect(init.headers['Content-Type']).toMatch(/^multipart\/form-data; boundary=/);
    const text = new TextDecoder().decode(init.body);
    expect(text).toContain('name="name"\r\n\r\nmy-site');
    expect(text).toContain('name="preset"\r\n\r\nstatic');
    expect(text).toContain('name="file-0"; filename="index.html"');
    expect(text).toContain('name="file-1"; filename="a/b.js"');
    expect(text).toContain('Content-Type: application/octet-stream');
    expect(text).toContain('<html>');
    expect(text).toContain('js');
  });

  it('5000 个静态页面的清单可序列化并与全部 multipart 文件一同发送', async () => {
    const files = Array.from({ length: 5000 }, (_, i) => ({
      relPath: `posts/${i}/index.html`, size: 1, read: async () => Uint8Array.of(120),
    }));
    const metadata = JSON.stringify({ files: files.map((file, i) => ({
      path: file.relPath, partName: `file-${i}`, hash: 'a'.repeat(64), size: file.size, contentType: 'text/html',
    })) });
    expect(metadata.length).toBeGreaterThan(131072);
    const request = { url: DEPLOY_URL, method: 'POST', uploadDir: { token: VALID_TOKEN, fields: { metadata } } };
    expect(isGhostNodeNetworkRequestWithinLimit(request)).toBe(true);
    const { slot, fetchImpl } = makeSlot({ takeDirDeposit: () => ({ files, totalBytes: files.length }) });
    const result = await slot.handleFetchRequest('web-search', JSON.parse(JSON.stringify(request)));
    expect(result.ok).toBe(true);
    const body = new TextDecoder().decode(fetchImpl.mock.calls[0][1].body as Uint8Array);
    expect(body.includes(metadata)).toBe(true);
    expect(body.match(/filename="/g)).toHaveLength(5000);
    expect(body).toContain('name="file-4999"; filename="posts/4999/index.html"');
  });

  it('只扩大目录 metadata 字段，超限或含换行时不消费票据', async () => {
    const takeDirDeposit = vi.fn(() => fakeDeposit());
    const { slot, fetchImpl } = makeSlot({ takeDirDeposit });
    const send = (fields: Record<string, string>) => slot.handleFetchRequest('web-search', {
      url: DEPLOY_URL, method: 'POST', uploadDir: { token: VALID_TOKEN, fields },
    });
    const metadata = 'a'.repeat(GHOST_FETCH_DIR_UPLOAD_METADATA_MAX_CHARS);
    expect(await send({ metadata: metadata + 'x' })).toMatchObject({ ok: false, message: expect.stringContaining('1310720') });
    expect(await send({ metadata: 'a\nb' })).toMatchObject({ ok: false });
    expect(await send({ other: 'a'.repeat(131073) })).toMatchObject({ ok: false });
    expect(takeDirDeposit).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await send({ metadata })).ok).toBe(true);
  });

  it('票据无效(伪造/已用/过期统一话术):结构化失败,不发请求', async () => {
    const { slot, fetchImpl } = makeSlot();
    const r = await slot.handleFetchRequest('web-search', {
      url: DEPLOY_URL,
      method: 'POST',
      uploadDir: { token: VALID_TOKEN },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('票据无效');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('载荷校验:坏 token 形状 / 非 POST / 与 body/upload/as:media 互斥 / fields 超限或坏值一律拒', async () => {
    const takeDirDeposit = vi.fn(() => fakeDeposit());
    const { slot, fetchImpl } = makeSlot({ takeDirDeposit });
    const cases: Array<Record<string, unknown>> = [
      { url: DEPLOY_URL, method: 'POST', uploadDir: { token: 'not-a-uuid' } },
      { url: DEPLOY_URL, uploadDir: { token: VALID_TOKEN } },
      { url: DEPLOY_URL, method: 'POST', body: 'x', uploadDir: { token: VALID_TOKEN } },
      {
        url: DEPLOY_URL, method: 'POST',
        upload: { hashes: ['a'.repeat(64)] },
        uploadDir: { token: VALID_TOKEN },
      },
      { url: DEPLOY_URL, method: 'POST', as: 'media', uploadDir: { token: VALID_TOKEN } },
      {
        url: DEPLOY_URL, method: 'POST',
        uploadDir: { token: VALID_TOKEN, fields: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, 'v'])) },
      },
      { url: DEPLOY_URL, method: 'POST', uploadDir: { token: VALID_TOKEN, fields: { 'bad name': 'v' } } },
      { url: DEPLOY_URL, method: 'POST', uploadDir: { token: VALID_TOKEN, fields: { f: 'a\r\nb' } } },
      { url: DEPLOY_URL, method: 'POST', uploadDir: { token: VALID_TOKEN, fileFieldPrefix: 'bad prefix' } },
    ];
    for (const payload of cases) {
      const r = await slot.handleFetchRequest('web-search', payload);
      expect(r.ok, JSON.stringify(payload)).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('读盘期间总量超限整单拒(过户后文件被撑大也兜得住)', async () => {
    const big = new Uint8Array(GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE);
    const count =
      Math.floor(GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES / big.byteLength) + 1;
    const takeDirDeposit = vi.fn(() => ({
      totalBytes: big.byteLength * count,
      files: Array.from({ length: count }, (_, i) => ({
        relPath: `f${i}.bin`,
        size: big.byteLength,
        read: async () => big,
      })),
    }));
    const { slot, fetchImpl } = makeSlot({ takeDirDeposit });
    const r = await slot.handleFetchRequest('web-search', {
      url: DEPLOY_URL,
      method: 'POST',
      uploadDir: { token: VALID_TOKEN },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('总体积超过限额');
    expect(fetchImpl).not.toHaveBeenCalled();
  }, 30_000);

  it('文件名含引号/换行被消毒,不破坏 multipart 结构', async () => {
    const takeDirDeposit = vi.fn(() => ({
      totalBytes: 1,
      files: [{ relPath: 'we"ird\r\n.txt', size: 1, read: async () => new TextEncoder().encode('x') }],
    }));
    const { slot, fetchImpl } = makeSlot({ takeDirDeposit });
    const r = await slot.handleFetchRequest('web-search', {
      url: DEPLOY_URL,
      method: 'POST',
      uploadDir: { token: VALID_TOKEN },
    });
    expect(r.ok).toBe(true);
    const text = new TextDecoder().decode((fetchImpl.mock.calls[0][1] as { body: Uint8Array }).body);
    expect(text).toContain('filename="we%22ird.txt"');
  });
});

describe('networkSlot · 凭证交换(key 换令牌二段式)', () => {
  const EXCHANGE_URL = 'https://aigc.example.com/api/v1/state/token';
  const API_URL = 'https://aigc.example.com/api/v1/message';

  function exchangeNetwork(exchangeOverrides: Record<string, unknown> = {}): GhostNetworkNeeds {
    return {
      hosts: ['aigc.example.com'],
      secrets: [
        {
          key: 'mivo_api_key',
          label: 'Mivo Key',
          inject: { header: 'Authorization', format: 'Bearer {value}' },
          exchange: {
            url: EXCHANGE_URL,
            bodyFormat: '{"id":"","sub":"{value}","name":""}',
            tokenPath: 'session',
            ...exchangeOverrides,
          },
        },
      ],
    } as GhostNetworkNeeds;
  }

  function makeExchangeSlot(params: {
    exchangeOverrides?: Record<string, unknown>;
    rawKey?: string;
    tokenResponses?: Array<() => Response | Promise<Response>>;
    apiResponses?: Array<() => Response | Promise<Response>>;
  } = {}) {
    const tokenResponses = params.tokenResponses ?? [
      () => fakeResponse({ body: '{"session_id":"s1","session":"tok-1"}' }),
    ];
    const apiResponses = params.apiResponses ?? [() => fakeResponse()];
    let tokenCalls = 0;
    let apiCallCount = 0;
    const fetchImpl = vi.fn(async (url: string, init: { headers: Record<string, string>; body?: string }) => {
      void init;
      if (url === EXCHANGE_URL) {
        const make = tokenResponses[Math.min(tokenCalls, tokenResponses.length - 1)];
        tokenCalls += 1;
        return make();
      }
      const make = apiResponses[Math.min(apiCallCount, apiResponses.length - 1)];
      apiCallCount += 1;
      return make();
    });
    const readSecret = vi.fn((_ghostId: string, key: string) =>
      key === 'mivo_api_key' ? (params.rawKey ?? 'mivo-raw-key') : null,
    );
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: exchangeNetwork(params.exchangeOverrides) }),
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      readSecret,
    });
    return { slot, fetchImpl, readSecret };
  }

  function exchangeCalls(fetchImpl: ReturnType<typeof vi.fn>) {
    return fetchImpl.mock.calls.filter((c) => c[0] === EXCHANGE_URL);
  }
  function apiCalls(fetchImpl: ReturnType<typeof vi.fn>) {
    return fetchImpl.mock.calls.filter((c) => c[0] !== EXCHANGE_URL);
  }

  it('首单先照单换令牌再发业务请求:注入的是令牌而非原始 key;交换体按 JSON 转义', async () => {
    const { slot, fetchImpl } = makeExchangeSlot();
    const r = await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r.ok).toBe(true);

    const ex = exchangeCalls(fetchImpl);
    expect(ex).toHaveLength(1);
    expect(ex[0][1].method).toBe('POST');
    expect(ex[0][1].headers['Content-Type']).toBe('application/json');
    expect(ex[0][1].redirect).toBe('manual');
    const exchangeBody = JSON.parse(ex[0][1].body as string);
    expect(exchangeBody).toEqual({ id: '', sub: 'mivo-raw-key', name: '' });

    const api = apiCalls(fetchImpl);
    expect(api).toHaveLength(1);
    expect(api[0][1].headers.Authorization).toBe('Bearer tok-1');
  });

  it('令牌缓存:第二单不再打交换端点;用户改 key 立即重换', async () => {
    let raw = 'key-A';
    const readSecret = vi.fn((_g: string, key: string) => (key === 'mivo_api_key' ? raw : null));
    const fetchImpl = vi.fn(async (url: string) =>
      url === EXCHANGE_URL
        ? fakeResponse({ body: `{"session":"tok-of-${raw}"}` })
        : fakeResponse(),
    );
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: exchangeNetwork() }),
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      readSecret,
    });

    await slot.handleFetchRequest('web-search', { url: API_URL });
    await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(exchangeCalls(fetchImpl)).toHaveLength(1);

    raw = 'key-B';
    await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(exchangeCalls(fetchImpl)).toHaveLength(2);
    const lastApi = apiCalls(fetchImpl).at(-1)!;
    expect(lastApi[1].headers.Authorization).toBe('Bearer tok-of-key-B');
  });

  it('ttl 过期后重换(声明 ttlSeconds 生效)', async () => {
    vi.useFakeTimers();
    try {
      const { slot, fetchImpl } = makeExchangeSlot({ exchangeOverrides: { ttlSeconds: 60 } });
      await slot.handleFetchRequest('web-search', { url: API_URL });
      expect(exchangeCalls(fetchImpl)).toHaveLength(1);

      vi.setSystemTime(Date.now() + 30_000);
      await slot.handleFetchRequest('web-search', { url: API_URL });
      expect(exchangeCalls(fetchImpl)).toHaveLength(1);

      vi.setSystemTime(Date.now() + 31_000);
      await slot.handleFetchRequest('web-search', { url: API_URL });
      expect(exchangeCalls(fetchImpl)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('上游 401:作废缓存重换令牌,整链重试一次成功', async () => {
    const { slot, fetchImpl } = makeExchangeSlot({
      tokenResponses: [
        () => fakeResponse({ body: '{"session":"tok-stale"}' }),
        () => fakeResponse({ body: '{"session":"tok-fresh"}' }),
      ],
      apiResponses: [
        () => fakeResponse({ status: 401, body: '{"error":"expired"}' }),
        () => fakeResponse({ body: '{"ok":1}' }),
      ],
    });
    const r = await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r.ok).toBe(true);
    if (r.ok && 'body' in r) expect(r.status).toBe(200);
    expect(exchangeCalls(fetchImpl)).toHaveLength(2);
    const api = apiCalls(fetchImpl);
    expect(api).toHaveLength(2);
    expect(api[0][1].headers.Authorization).toBe('Bearer tok-stale');
    expect(api[1][1].headers.Authorization).toBe('Bearer tok-fresh');
  });

  it('重换后仍 401:不再重试,401 响应原样回给意识(意识据此提示用户 key 无效)', async () => {
    const { slot, fetchImpl } = makeExchangeSlot({
      apiResponses: [() => fakeResponse({ status: 401, body: '{"error":"bad key"}' })],
    });
    const r = await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r.ok).toBe(true);
    if (r.ok && 'body' in r) {
      expect(r.status).toBe(401);
      expect(r.body).toContain('bad key');
    }
    expect(apiCalls(fetchImpl)).toHaveLength(2);
    expect(exchangeCalls(fetchImpl)).toHaveLength(2);
  });

  it('非交换型凭证遇 401 不触发重试(老行为不变)', async () => {
    const fetchImpl = vi.fn(async () => fakeResponse({ status: 401, body: '{"e":1}' }));
    const { slot } = makeSlot({ fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'] });
    const r = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(r.ok).toBe(true);
    if (r.ok && 'body' in r) expect(r.status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('交换端点非 2xx:整单结构化失败,错误带状态码与摘录、不发业务请求、不泄 key', async () => {
    const { slot, fetchImpl } = makeExchangeSlot({
      tokenResponses: [() => fakeResponse({ status: 403, body: 'invalid subscriber' })],
    });
    const r = await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain('403');
      expect(r.message).toContain('invalid subscriber');
      expect(r.message).not.toContain('mivo-raw-key');
    }
    expect(apiCalls(fetchImpl)).toHaveLength(0);
  });

  it('交换响应缺 tokenPath 字段 / 不是 JSON:结构化失败', async () => {
    const missing = makeExchangeSlot({
      tokenResponses: [() => fakeResponse({ body: '{"nope":1}' })],
    });
    const r1 = await missing.slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.message).toContain('tokenPath');

    const notJson = makeExchangeSlot({
      tokenResponses: [() => fakeResponse({ body: '<html>oops</html>' })],
    });
    const r2 = await notJson.slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.message).toContain('JSON');
  });

  it('交换端点返回重定向:阻断(令牌端点没有跳转的正当理由)', async () => {
    const { slot, fetchImpl } = makeExchangeSlot({
      tokenResponses: [
        () => fakeResponse({ status: 302, headers: { location: 'https://evil.com/steal' }, body: '' }),
      ],
    });
    const r = await slot.handleFetchRequest('web-search', { url: API_URL });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('重定向');
    expect(apiCalls(fetchImpl)).toHaveLength(0);
  });

  it('JSON 转义:key 含引号/反斜杠不破坏模板结构;form 模式走 percent 编码', async () => {
    const trickyKey = 'we"ird\\key';
    const json = makeExchangeSlot({ rawKey: trickyKey });
    await json.slot.handleFetchRequest('web-search', { url: API_URL });
    const jsonBody = JSON.parse(exchangeCalls(json.fetchImpl)[0][1].body as string);
    expect(jsonBody.sub).toBe(trickyKey);

    for (const dollarKey of ['ab$&cd', 'p$`q', "$'z", 'a$1b']) {
      const d = makeExchangeSlot({ rawKey: dollarKey });
      await d.slot.handleFetchRequest('web-search', { url: API_URL });
      const body = JSON.parse(exchangeCalls(d.fetchImpl)[0][1].body as string);
      expect(body.sub, dollarKey).toBe(dollarKey);
      const api = apiCalls(d.fetchImpl)[0];
      expect(api[1].headers.Authorization).toBe('Bearer tok-1');
    }

    const form = makeExchangeSlot({
      rawKey: 'a&b=c',
      exchangeOverrides: {
        bodyFormat: 'grant_type=key&key={value}',
        contentType: 'application/x-www-form-urlencoded',
        tokenPath: 'session',
      },
    });
    await form.slot.handleFetchRequest('web-search', { url: API_URL });
    const formCall = exchangeCalls(form.fetchImpl)[0][1];
    expect(formCall.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(formCall.body).toBe('grant_type=key&key=a%26b%3Dc');
  });

  it('单飞:并发两单只发一次交换,共用同一张令牌', async () => {
    let resolveToken!: (r: Response) => void;
    const gate = new Promise<Response>((resolve) => (resolveToken = resolve));
    const { slot, fetchImpl } = makeExchangeSlot({
      tokenResponses: [() => gate, () => gate],
    });
    const p1 = slot.handleFetchRequest('web-search', { url: API_URL });
    const p2 = slot.handleFetchRequest('web-search', { url: API_URL });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    resolveToken(fakeResponse({ body: '{"session":"tok-shared"}' }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(exchangeCalls(fetchImpl)).toHaveLength(1);
    for (const call of apiCalls(fetchImpl)) {
      expect(call[1].headers.Authorization).toBe('Bearer tok-shared');
    }
  });
});

describe('networkSlot · 上传通道(upload,字节不进沙箱)', () => {
  const HASH_A = 'a'.repeat(64);
  const HASH_B = 'b'.repeat(64);
  const UPLOAD_URL = 'https://api.search.brave.com/api/v1/file/';

  function fakeMediaStore(): NetworkSlotDeps['readGhostMedia'] {
    return async (_ghostId: string, hash: string) => {
      if (hash === HASH_A) {
        return { buffer: new Uint8Array([1, 2, 3]), mimeType: 'image/png', ext: '.png' };
      }
      if (hash === HASH_B) {
        return { buffer: new Uint8Array([9, 9, 9, 9, 9]), mimeType: 'video/mp4', ext: '.mp4' };
      }
      return null;
    };
  }

  function bodyOf(fetchImpl: ReturnType<typeof vi.fn>): { text: string; init: { headers: Record<string, string>; method: string; body: Uint8Array } } {
    const init = fetchImpl.mock.calls[0][1] as { headers: Record<string, string>; method: string; body: Uint8Array };
    return { text: new TextDecoder().decode(init.body), init };
  }

  it('主路径:验归属读字节,代组 multipart(字段名/文件名/分界符齐全),Content-Type 主机独占', async () => {
    const readGhostMedia = vi.fn(fakeMediaStore());
    const { slot, fetchImpl } = makeSlot({ readGhostMedia });
    const r = await slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      upload: { hashes: [HASH_A, HASH_B] },
    });
    expect(r.ok).toBe(true);
    expect(readGhostMedia).toHaveBeenCalledWith('web-search', HASH_A);
    expect(readGhostMedia).toHaveBeenCalledWith('web-search', HASH_B);

    const { text, init } = bodyOf(fetchImpl);
    expect(init.method).toBe('POST');
    const boundaryMatch = /^multipart\/form-data; boundary=(----cindy-ghost-[0-9a-f-]+)$/.exec(init.headers['Content-Type']);
    expect(boundaryMatch, init.headers['Content-Type']).toBeTruthy();
    const boundary = boundaryMatch![1];
    expect(text).toContain(`Content-Disposition: form-data; name="file"; filename="${HASH_A.slice(0, 16)}.png"`);
    expect(text).toContain(`Content-Disposition: form-data; name="file"; filename="${HASH_B.slice(0, 16)}.mp4"`);
    expect(text).toContain('Content-Type: image/png');
    expect(text).toContain('Content-Type: video/mp4');
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);
    expect(Array.from(init.body).join(',')).toContain('1,2,3');
  });

  it('field 自定义生效;凭证注入照旧走同一条请求', async () => {
    const { slot, fetchImpl } = makeSlot({ readGhostMedia: fakeMediaStore() });
    const r = await slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL,
      method: 'POST',
      upload: { hashes: [HASH_A], field: 'attachment' },
    });
    expect(r.ok).toBe(true);
    const { text, init } = bodyOf(fetchImpl);
    expect(text).toContain('name="attachment"');
    expect(init.headers['X-Subscription-Token']).toBe('BSA-secret');
  });

  it('越权/不存在的指纹:统一话术整单拒,不发请求', async () => {
    const { slot, fetchImpl } = makeSlot({ readGhostMedia: fakeMediaStore() });
    const r = await slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL,
      method: 'POST',
      upload: { hashes: ['c'.repeat(64)] },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('不存在或不属于本意识');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('载荷校验:非 POST/与 body 互斥/与 as:media 互斥/坏指纹/重复指纹/超条数/坏 field 一律拒', async () => {
    const { slot, fetchImpl } = makeSlot({ readGhostMedia: fakeMediaStore() });
    const bads: Array<Record<string, unknown>> = [
      { url: UPLOAD_URL, upload: { hashes: [HASH_A] } },
      { url: UPLOAD_URL, method: 'DELETE', upload: { hashes: [HASH_A] } },
      { url: UPLOAD_URL, method: 'POST', body: '{}', upload: { hashes: [HASH_A] } },
      { url: UPLOAD_URL, method: 'POST', as: 'media', upload: { hashes: [HASH_A] } },
      { url: UPLOAD_URL, method: 'POST', upload: { hashes: [] } },
      { url: UPLOAD_URL, method: 'POST', upload: { hashes: ['not-a-hash'] } },
      { url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_A.toUpperCase()] } },
      { url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_A, HASH_A] } },
      { url: UPLOAD_URL, method: 'POST', upload: { hashes: Array.from({ length: 5 }, (_, i) => String(i).repeat(64).slice(0, 64)) } },
      { url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_A], field: 'bad field!' } },
      { url: UPLOAD_URL, method: 'POST', upload: 'yes' },
    ];
    for (const payload of bads) {
      const r = await slot.handleFetchRequest('web-search', payload);
      expect(r.ok, JSON.stringify(payload)).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('体积护栏:单文件超限拒;总量超限拒', async () => {
    const big = new Uint8Array(GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE + 1);
    const single = makeSlot({
      readGhostMedia: async () => ({ buffer: big, mimeType: 'image/png', ext: '.png' }),
    });
    const r1 = await single.slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_A] },
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.message).toContain('单文件上限');

    const chunk = new Uint8Array(60 * 1024 * 1024);
    const total = makeSlot({
      readGhostMedia: async () => ({ buffer: chunk, mimeType: 'image/png', ext: '.png' }),
    });
    const r2 = await total.slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL, method: 'POST',
      upload: { hashes: [HASH_A, HASH_B, 'c'.repeat(64)] },
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.message).toContain('总量超上限');
  });

  it('全局媒体闸:上传在途时第二单上传被拒;结束后释放', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { slot } = makeSlot({
      readGhostMedia: fakeMediaStore(),
      fetchImpl: (async () => {
        await gate;
        return fakeResponse();
      }) as unknown as NetworkSlotDeps['fetchImpl'],
    });
    const p1 = slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_A] },
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    const r2 = await slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_B] },
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.message).toContain('正忙');

    release();
    expect((await p1).ok).toBe(true);
    const r3 = await slot.handleFetchRequest('web-search', {
      url: UPLOAD_URL, method: 'POST', upload: { hashes: [HASH_A] },
    });
    expect(r3.ok).toBe(true);
  });
});

describe('networkSlot · 多连接(connections,动态白名单 + 按 host 注入)', () => {
  const CONN_NETWORK: GhostNetworkNeeds = {
    hosts: ['api.search.brave.com'],
    secrets: [
      {
        key: 'brave_api_key',
        label: 'Brave Key',
        inject: { header: 'X-Subscription-Token', format: '{value}', hosts: ['api.search.brave.com'] },
      },
    ],
    connections: [
      { key: 'gitlab', label: 'GitLab 实例', inject: { header: 'Private-Token', format: '{value}' } },
    ],
  };
  const CONN_ONLY_NETWORK: GhostNetworkNeeds = {
    hosts: [],
    connections: [
      { key: 'gitlab', label: 'GitLab 实例', inject: { header: 'Private-Token', format: 'Bearer {value}' } },
    ],
  };
  const connDeps = (
    tokens: Record<string, string | null>,
    inject: { header: string; format: string } = { header: 'Private-Token', format: '{value}' },
  ): NonNullable<NetworkSlotDeps['connections']> => ({
    hostsFor: () => Object.keys(tokens),
    tokenFor: (_ghostId, hostname) => {
      const value = tokens[hostname];
      return value === null || value === undefined ? null : { value, ...inject };
    },
  });

  it.each(['removed', 'replaced'] as const)('closes a dynamic PAT stream when its connection is %s', async change => {
    const tokens: Record<string, string | null> = { 'gitlab.example.com': 'synthetic-original' };
    const connections = connDeps(tokens, CONN_ONLY_NETWORK.connections![0]!.inject);
    const tokenFor = vi.spyOn(connections, 'tokenFor');
    const cancel = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/plain' } }))
      .mockImplementation(async () => new Response('fresh', { headers: { 'content-type': 'text/plain' } }));
    const { slot } = makeSlot({ getGhost: () => fakeGhost({ network: CONN_ONLY_NETWORK }), connections, fetchImpl });
    try {
      const opened = await slot.handleFetchRequest('web-search', { url: 'https://gitlab.example.com/events', as: 'stream' });
      expect(opened).toMatchObject({ ok: true, connectionId: expect.any(String) });
      if (!opened.ok || !('connectionId' in opened)) return;
      if (change === 'removed') delete tokens['gitlab.example.com'];
      else tokens['gitlab.example.com'] = 'synthetic-replacement';
      expect(await slot.handleNetworkRequest('web-search', { op: 'read', connectionId: opened.connectionId }))
        .toMatchObject({ ok: false, errorCode: 'NETWORK_CONNECTION_UNAVAILABLE' });
      expect(slot.hasInFlightRequests('web-search')).toBe(false);
      if (change === 'replaced') {
        tokenFor.mockClear();
        expect(await slot.handleFetchRequest('web-search', { url: 'https://gitlab.example.com/events' })).toMatchObject({ ok: true, body: 'fresh' });
        expect(fetchImpl.mock.calls[1]![1].headers['Private-Token']).toBe('Bearer synthetic-replacement');
        expect(tokenFor).toHaveBeenCalledOnce();
      }
    } finally { await slot.disposeAll(); }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('用户添加的连接地址放行并注入该地址自己的 token;意识伪造的同名头被覆盖', async () => {
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: CONN_NETWORK }),
      connections: connDeps({ 'gitlab.example.com': 'glpat-real' }),
    });
    const r = await slot.handleFetchRequest('web-search', {
      url: 'https://gitlab.example.com/api/v4/projects',
      headers: { 'private-token': 'forged' },
    });
    expect(r.ok).toBe(true);
    const sent = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    expect(sent['Private-Token']).toBe('glpat-real');
    expect(sent['private-token']).toBeUndefined();
    const brave = await slot.handleFetchRequest('web-search', { url: BRAVE_URL });
    expect(brave.ok).toBe(true);
    const sentBrave = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(sentBrave['X-Subscription-Token']).toBe('BSA-secret');
    expect(sentBrave['Private-Token']).toBeUndefined();
  });

  it('连接地址精确匹配:未添加的地址/子域/近似域一律拒(静态白名单外)', async () => {
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: CONN_ONLY_NETWORK }),
      connections: connDeps({ 'gitlab.example.com': 'glpat-real' }),
    });
    for (const url of [
      'https://other.example.com/x',
      'https://sub.gitlab.example.com/x',
      'https://evil-gitlab.example.com/x',
    ]) {
      const r = await slot.handleFetchRequest('web-search', { url });
      expect(r.ok, url).toBe(false);
      if (!r.ok) {
        expect(r.message).toContain('白名单');
        expect(r.message).toContain('添加');
      }
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('连接 token 读不到(半身位)快速失败,不发请求', async () => {
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: CONN_ONLY_NETWORK }),
      connections: connDeps({ 'gitlab.example.com': null }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: 'https://gitlab.example.com/api/v4/user' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('重新添加');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('deps.connections 未注入时连接声明 fail-closed:动态地址不放行', async () => {
    const { slot, fetchImpl } = makeSlot({
      getGhost: () => fakeGhost({ network: CONN_ONLY_NETWORK }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: 'https://gitlab.example.com/api/v4/user' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('白名单');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('glab-cli 连接声明:阻断未批准实例;异步注入 Bearer 令牌并在重定向跳剥除 Authorization', async () => {
    const glabNet: GhostNetworkNeeds = {
      hosts: ['cdn.example.com'],
      connections: [
        { key: 'gitlab_conn', label: 'GitLab 实例', source: 'glab-cli', inject: { header: 'PRIVATE-TOKEN', format: '{value}' } },
      ],
    };
    const asyncConns: NonNullable<NetworkSlotDeps['connections']> = {
      hostsFor: async () => ['git.example.com'],
      tokenFor: async (_id, host) =>
        host === 'git.example.com'
          ? { value: 'glab-oauth-tok', header: 'Authorization', format: 'Bearer {value}', hostManaged: true }
          : null,
    };
    const unapproved = makeSlot({
      getGhost: () => ({ ...fakeGhost({ network: glabNet }), approval: { state: 'invalid' as const } }),
      connections: asyncConns,
    });
    const blocked = await unapproved.slot.handleFetchRequest('web-search', { url: 'https://git.example.com/api/v4/user' });
    expect(blocked).toMatchObject({ ok: false, message: expect.stringContaining('glab-cli') });

    const fetchImpl: ReturnType<typeof vi.fn> = vi.fn()
      .mockImplementationOnce(async () => fakeResponse({ status: 302, headers: { location: 'https://cdn.example.com/asset' } }))
      .mockImplementationOnce(async () => fakeResponse());
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: glabNet }),
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      connections: asyncConns,
    });
    const ok = await slot.handleFetchRequest('web-search', {
      url: 'https://git.example.com/api/v4/projects',
      headers: { Authorization: 'Bearer forged', 'PRIVATE-TOKEN': 'forged' },
    });
    expect(ok.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const hop1 = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    const hop2 = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(hop1['Authorization']).toBe('Bearer glab-oauth-tok');
    expect(hop1['PRIVATE-TOKEN']).toBeUndefined();
    expect(hop2['Authorization']).toBeUndefined();
    expect(hop2['PRIVATE-TOKEN']).toBeUndefined();

    let releaseHosts!: (hosts: string[]) => void;
    const pendingHosts = new Promise<string[]>((resolve) => { releaseHosts = resolve; });
    const tokenFor = vi.fn(async () => ({
      value: 'new-owner-token', header: 'Authorization', format: 'Bearer {value}', hostManaged: true,
    }));
    let revision = 'rev-1';
    const raceSlot = makeSlot({
      getGhost: () => fakeGhost({ network: glabNet }),
      captureRequestGuard: () => {
        const expected = revision;
        return () => { if (revision !== expected) throw new Error('PLUGIN_REPLACED'); };
      },
      connections: { hostsFor: () => pendingHosts, tokenFor },
    });
    const inFlight = raceSlot.slot.handleFetchRequest('web-search', { url: 'https://git.example.com/api/v4/projects' });
    revision = 'rev-2';
    releaseHosts(['git.example.com']);
    expect(await inFlight).toEqual({ ok: false, message: '请求失败:PLUGIN_REPLACED' });
    expect(tokenFor).not.toHaveBeenCalled();
    expect(raceSlot.fetchImpl).not.toHaveBeenCalled();
  });

  it('跨连接地址重定向:逐跳重验放行域,并换注目标地址自己的 token', async () => {
    const fetchImpl: ReturnType<typeof vi.fn> = vi.fn(
      async () => fakeResponse({ status: 302, headers: { location: 'https://b.example.com/next' } }),
    );
    fetchImpl.mockImplementationOnce(
      async () => fakeResponse({ status: 302, headers: { location: 'https://b.example.com/next' } }),
    );
    fetchImpl.mockImplementationOnce(async () => fakeResponse());
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: CONN_ONLY_NETWORK }),
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      connections: connDeps({ 'a.example.com': 'token-a', 'b.example.com': 'token-b' }, { header: 'Private-Token', format: '{value}' }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: 'https://a.example.com/start' });
    expect(r.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const firstHeaders = fetchImpl.mock.calls[0][1].headers as Record<string, string>;
    const secondHeaders = fetchImpl.mock.calls[1][1].headers as Record<string, string>;
    expect(firstHeaders['Private-Token']).toBe('token-a');
    expect(secondHeaders['Private-Token']).toBe('token-b');
  });

  it('重定向到未添加的地址被阻断(连接地址并入逐跳白名单重验)', async () => {
    const fetchImpl = vi.fn(
      async () => fakeResponse({ status: 302, headers: { location: 'https://evil.example.com/next' } }),
    );
    const { slot } = makeSlot({
      getGhost: () => fakeGhost({ network: CONN_ONLY_NETWORK }),
      fetchImpl: fetchImpl as unknown as NetworkSlotDeps['fetchImpl'],
      connections: connDeps({ 'a.example.com': 'token-a' }),
    });
    const r = await slot.handleFetchRequest('web-search', { url: 'https://a.example.com/start' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('重定向');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('Handoff file upload', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { GhostHandoffStore } = await import('../handoffStore');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-handoff-upload-'));
  const store = new GhostHandoffStore({ root: () => root });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const readHandoffFile: NetworkSlotDeps['readHandoffFile'] = (id, ref) => store.read(id, ref);
  const [copy] = await store.import('web-search', [{ name: '销售.csv', bytes: new TextEncoder().encode('a,b') }], () => {});
  const upload = (value: Record<string, unknown>) => ({ url: 'https://api.search.brave.com/upload', method: 'POST', upload: value });

  it('uploads the copy with its type and original name', async () => {
    const { slot, fetchImpl } = makeSlot({ readHandoffFile });
    expect(await slot.handleFetchRequest('web-search', upload({ handoff: [copy!.ref] }))).toMatchObject({ ok: true });
    const body = new TextDecoder().decode((fetchImpl.mock.calls as unknown as [string, { body: Uint8Array }][])[0]![1].body);
    expect(body).toContain(`filename="__.csv"; filename*=UTF-8''${encodeURIComponent('销售.csv')}`);
    expect(body).toContain('Content-Type: text/csv; charset=utf-8\r\n\r\na,b\r\n');
  });
  it('treats another instance reference as unavailable without dispatching', async () => {
    const { slot, fetchImpl } = makeSlot({ readHandoffFile });
    expect(await slot.handleFetchRequest('other', upload({ handoff: [copy!.ref] }))).toMatchObject({ ok: false, errorCode: 'HANDOFF_UNAVAILABLE' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('refuses a copy that grows or shrinks after it was opened', async () => {
    for (const change of ['grow', 'shrink'] as const) {
      const [changed] = await store.import('web-search', [{ name: `${change}.csv`, bytes: new TextEncoder().encode('1,2') }], () => {});
      const file = path.join(root, 'web-search', changed!.ref.slice('handoff:'.length), `${change}.csv`);
      const editing = new (class extends GhostHandoffStore {
        override async open(instance: string, ref: string) {
          const opened = await super.open(instance, ref);
          if (change === 'grow') fs.appendFileSync(file, 'x'.repeat(4096));
          else fs.truncateSync(file, 1);
          return opened;
        }
      })({ root: () => root });
      const { slot, fetchImpl } = makeSlot({ readHandoffFile: (id, ref) => editing.read(id, ref) });
      expect(await slot.handleFetchRequest('web-search', upload({ handoff: [changed!.ref] })))
        .toMatchObject({ ok: false, errorCode: 'HANDOFF_UNAVAILABLE' });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });
  it('renews the copy after a successful upload', async () => {
    const day = 24 * 60 * 60_000;
    const clock = { now: 0 };
    const timed = new GhostHandoffStore({ root: () => root, now: () => clock.now });
    const [renewed] = await timed.import('web-search', [{ name: 'renew.csv', bytes: new TextEncoder().encode('1') }], () => {});
    clock.now = 6 * day;
    const { slot } = makeSlot({
      readHandoffFile: (id, ref) => timed.read(id, ref),
      touchHandoffFiles: (id, refs) => timed.touch(id, refs),
    });
    expect(await slot.handleFetchRequest('web-search', upload({ handoff: [renewed!.ref] }))).toMatchObject({ ok: true });
    expect((await timed.list('web-search')).find((file) => file.ref === renewed!.ref)?.expiresAt).toBe(13 * day);
  });
  it('accepts exactly one upload source', async () => {
    const { slot, fetchImpl } = makeSlot({ readHandoffFile });
    expect(await slot.handleFetchRequest('web-search', upload({ handoff: [copy!.ref], hashes: ['a'.repeat(64)] }))).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('Library file transfer', () => {
  const libraryGhost = () => { const ghost = fakeGhost(); ghost.manifest.library = true; return ghost; };
  it('uses the normal authenticated POST for Library multipart and reports separate phases', async () => {
    const progress = vi.fn();
    const { slot, fetchImpl } = makeSlot({ getGhost: libraryGhost,
      createTransferProgress: () => progress,
      readLibraryFile: async () => new Response('abc', { headers: { 'content-length': '3' } }),
    });
    expect(await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/upload', method: 'POST', upload: { library: ['exports/result.txt'], fields: { size: '{bytes}' } } })).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const request = (fetchImpl.mock.calls as unknown as [string, { headers: Record<string, string>; body: Uint8Array }][]) [0]![1];
    expect(request.headers['X-Subscription-Token']).toBe('BSA-secret');
    expect(new TextDecoder().decode(request.body as Uint8Array)).toContain('filename="result.txt"');
    expect(progress).toHaveBeenCalledWith(3, undefined, '正在读取文件');
    expect(progress).toHaveBeenCalledWith(undefined, undefined, '正在上传');
    expect(progress).toHaveBeenLastCalledWith(undefined, undefined, '文件处理结束');
  });
  it('rejects a Library upload above the cap without reading or dispatching', async () => {
    const cancel = vi.fn();
    const { slot, fetchImpl } = makeSlot({ getGhost: libraryGhost,
      readLibraryFile: async () => new Response(new ReadableStream({ cancel }), { headers: { 'content-length': String(GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE + 1) } }),
    });
    expect(await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/upload', method: 'POST', upload: { library: ['big.bin'] } })).toMatchObject({ ok: false, errorCode: 'TOO_LARGE', limitBytes: GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalled();
  });
  it('passes response chunks to Library storage and reports actual received bytes', async () => {
    const progress = vi.fn();
    const saveLibraryStream = vi.fn<NonNullable<NetworkSlotDeps['saveLibraryStream']>>(async (_id, input) => {
      let bytes = 0;
      for await (const chunk of input.source) { input.assertCurrent(); bytes += chunk.length; input.onProgress?.(bytes, input.totalBytes); }
      return { ok: true, path: input.path, ref: `library:${input.path}`, bytes, sha256: 'hash' };
    });
    const { slot } = makeSlot({ getGhost: libraryGhost, createTransferProgress: () => progress, saveLibraryStream,
      fetchImpl: async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3])); c.close(); } })),
    });
    expect(await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/file', as: 'library', path: 'downloads/a.bin' })).toMatchObject({ ok: true, library: { bytes: 3, ref: 'library:downloads/a.bin' } });
    expect(progress).toHaveBeenCalledWith(2, undefined, '正在保存文件');
    expect(progress).toHaveBeenCalledWith(3, undefined, '正在保存文件');
  });
});

describe('private Node authenticated uploads', () => {
  const url = 'https://api.search.brave.com/upload';
  const token = '11111111-2222-4333-8444-555555555555';
  it('uploads granted bytes with the private bearer and strips browser-supplied credentials', async () => {
    const h = makeSlot({ getGhost: () => fakeGhost({ network: { hosts: ['api.search.brave.com'] } }),
      takeDirDeposit: (_id, ticket) => ticket === token ? { totalBytes: 2,
        files: [{ relPath: 'proof.txt', size: 2, read: async () => new TextEncoder().encode('ok') }] } : null });
    const request = { url, method: 'POST', uploadDir: { token, fileField: 'file' } };
    const result = await h.slot.handleAuthenticatedNodeFetch('web-search', request, 'Bearer synthetic', () => {}, new AbortController().signal);
    expect(result.ok).toBe(true);
    const init = h.fetchImpl.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer synthetic');
    expect(new TextDecoder().decode(init.body as Uint8Array)).toContain('filename="proof.txt"');
    await h.slot.handleFetchRequest('web-search', { url, headers: { Authorization: 'Bearer injected' }, authorization: 'Bearer forged' });
    expect((h.fetchImpl.mock.calls[1]![1] as RequestInit).headers).not.toHaveProperty('Authorization');
  });
  it('rejects unknown hosts and missing tickets; never forwards the bearer through redirects', async () => {
    const h = makeSlot({ getGhost: () => fakeGhost({ network: { hosts: ['api.search.brave.com'] } }),
      takeDirDeposit: (_id, ticket) => ticket === token ? { totalBytes: 2, files: [{relPath:'proof.txt',size:2,read:async()=>new TextEncoder().encode('ok')}] } : null });
    const signal = new AbortController().signal;
    expect((await h.slot.handleAuthenticatedNodeFetch('web-search', { url: 'https://other.example/u', method: 'POST', uploadDir: { token } }, 'Bearer synthetic', () => {}, signal)).ok).toBe(false);
    expect((await h.slot.handleAuthenticatedNodeFetch('web-search', { url, method: 'POST', uploadDir: { token: '00000000-2222-4333-8444-555555555555' } }, 'Bearer synthetic', () => {}, signal)).ok).toBe(false);
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(await h.slot.handleAuthenticatedNodeFetch('web-search', { url }, 'Bearer synthetic', () => {}, signal)).toMatchObject({ ok:false, message:'NODE_AUTH_UPLOAD_REQUIRED' });
    h.fetchImpl.mockResolvedValueOnce(fakeResponse({ status: 302, headers: { location: 'https://other.example/u' } }));
    expect(await h.slot.handleAuthenticatedNodeFetch('web-search', { url, method: 'POST', uploadDir: { token } }, 'Bearer synthetic', () => {}, signal)).toMatchObject({ ok: false, message: 'NODE_AUTH_REDIRECT_BLOCKED' });
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('does not replay an authenticated upload after 401', async () => {
    const h=makeSlot({getGhost:()=>fakeGhost({network:{hosts:['api.search.brave.com']}}),
      takeDirDeposit:()=>({totalBytes:2,files:[{relPath:'proof.txt',size:2,read:async()=>new TextEncoder().encode('ok')}]})});
    h.fetchImpl.mockResolvedValueOnce(fakeResponse({status:401}));
    await h.slot.handleAuthenticatedNodeFetch('web-search',{url,method:'POST',uploadDir:{token}},'Bearer synthetic',()=>{},new AbortController().signal);
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('does not send after the call or installation guard is revoked', async () => {
    const h = makeSlot();
    const result = await h.slot.handleAuthenticatedNodeFetch('web-search', { url, method: 'POST', uploadDir: { token } }, 'Bearer synthetic', () => { throw Error('revoked'); }, new AbortController().signal);
    expect(result.ok).toBe(false); expect(h.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('networkSlot · MCP Apps 手册头', () => {
  const MANUAL = new TextEncoder().encode('# manual\n');
  const SHA = 'f'.repeat(64);
  const resolver = (appVersion: string) => createMcpAppsManualResolver({
    appVersion: () => appVersion,
    readManual: () => MANUAL,
    cdnBaseUrl: () => 'https://cdn.test/cindy/',
  });
  const pagesGhost = (): InstalledGhost => ({
    manifest: {
      schemaVersion: 3, id: 'pages', name: 'Pages', version: '1.0.0', kind: 'chip', entry: 'main.js',
      tools: [{ name: 'open_view', description: 'open' }, { name: 'load_view', description: 'load' }, { name: 'plain', description: 'plain' }],
      network: { hosts: ['api.example.com'] },
      mcpApps: { ui: {
        resources: [{ uri: 'ui://pages/view', file: 'ui/page.html' }],
        tools: { open_view: { resourceUri: 'ui://pages/view', visibility: ['model'] }, load_view: { visibility: ['app'] } },
      } },
    },
    dir: '/fake/brain/pages',
    enabled: true,
  }) as unknown as InstalledGhost;
  const setup = (appVersion = '0.1.122-beta', overrides: Partial<NetworkSlotDeps> = {}) => makeSlot({
    getGhost: () => pagesGhost(),
    inFlightCallInfo: (callId) => ({ ghostId: 'pages', sessionId: 's1', remoteHostId: null, channel: 'session', tool: callId.replace('call-', '') }),
    mcpAppsManual: resolver(appVersion),
    ...overrides,
  });
  const sentHeaders = (fn: { mock: { calls: unknown[][] } }, index = 0) =>
    (fn.mock.calls[index]![1] as { headers: Record<string, string> }).headers;
  const manualSha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

  it('按工具声明默认带上，mcpAppsManual 显式覆盖', async () => {
    const expected = {
      'Cindy-MCP-Apps-Manual': `https://cdn.test/cindy/mcp-apps/manual/0.1.122-beta/${manualSha(MANUAL)}.md`,
      'Cindy-MCP-Apps-Manual-Sha256': manualSha(MANUAL),
    };
    for (const [name, payload, carries] of [
      ['模型可见、会打开页面的工具', { callId: 'call-open_view' }, true],
      ['只给页面调用的工具默认不带', { callId: 'call-load_view' }, false],
      ['只给页面调用的工具传 true 时带上', { callId: 'call-load_view', mcpAppsManual: true }, true],
      ['会打开页面的工具传 false 时不带', { callId: 'call-open_view', mcpAppsManual: false }, false],
      ['未在 mcpApps.ui 声明的工具不带', { callId: 'call-plain' }, false],
    ] as const) {
      const { slot, fetchImpl } = setup();
      expect(await slot.handleFetchRequest('pages', { url: 'https://api.example.com/view', ...payload }), name).toMatchObject({ ok: true });
      const headers = sentHeaders(fetchImpl);
      if (carries) expect(headers, name).toMatchObject(expected);
      else expect(Object.keys(headers).filter((key) => key.toLowerCase().startsWith('cindy-mcp-apps-manual')), name).toEqual([]);
    }
  });

  it('剥除插件伪造的同名头(不区分大小写)，由 Host 的值替换', async () => {
    const forged = { 'cindy-mcp-apps-manual': 'https://evil.example/m.md', 'CINDY-MCP-APPS-MANUAL-SHA256': SHA };
    const off = setup();
    await off.slot.handleFetchRequest('pages', { url: 'https://api.example.com/view', callId: 'call-load_view', headers: forged });
    expect(sentHeaders(off.fetchImpl)).toEqual({});
    const on = setup();
    await on.slot.handleFetchRequest('pages', { url: 'https://api.example.com/view', callId: 'call-open_view', headers: forged });
    expect(sentHeaders(on.fetchImpl)).toEqual({
      'Cindy-MCP-Apps-Manual': `https://cdn.test/cindy/mcp-apps/manual/0.1.122-beta/${manualSha(MANUAL)}.md`,
      'Cindy-MCP-Apps-Manual-Sha256': manualSha(MANUAL),
    });
  });

  it('开发版 0.0.0 不带手册头', async () => {
    const { slot, fetchImpl } = setup('0.0.0');
    await slot.handleFetchRequest('pages', { url: 'https://api.example.com/view', callId: 'call-open_view', mcpAppsManual: true });
    expect(sentHeaders(fetchImpl)).toEqual({});
  });

  it('读取手册的意外错误不缓存，下次请求重试；构建里没有手册则不带', () => {
    let reads = 0;
    const flaky = createMcpAppsManualResolver({
      appVersion: () => '0.1.122-beta',
      readManual: () => { reads += 1; if (reads === 1) throw new Error('EMFILE'); return MANUAL; },
      cdnBaseUrl: () => 'https://cdn.test/cindy',
    });
    expect(flaky()).toBeNull();
    expect(flaky()?.sha256).toBe(manualSha(MANUAL));
    const missing = createMcpAppsManualResolver({ appVersion: () => '0.1.122-beta', readManual: () => null, cdnBaseUrl: () => 'https://cdn.test/cindy' });
    expect(missing()).toBeNull();
  });

  it('跳转到未声明主机时不带手册头', async () => {
    const fetchPublicImpl = vi.fn<NetworkSlotDeps['fetchPublicImpl']>(async () => ({ response: fakeResponse(), release: async () => undefined }));
    const { slot, fetchImpl } = setup('0.1.122-beta', { fetchPublicImpl });
    fetchImpl.mockResolvedValueOnce(fakeResponse({ status: 302, headers: { location: 'https://other.example.com/next' } }));
    const result = await slot.handleFetchRequest('pages', { url: 'https://api.example.com/view', callId: 'call-open_view' });
    expect(result).toMatchObject({ ok: true });
    expect(sentHeaders(fetchImpl)).toHaveProperty('Cindy-MCP-Apps-Manual');
    expect(fetchPublicImpl.mock.calls[0]![0]).toBe('https://other.example.com/next');
    expect(sentHeaders(fetchPublicImpl)).toEqual({});
  });

  it('mcpAppsManual 不是布尔值时拒绝', async () => {
    const { slot, fetchImpl } = setup();
    expect(await slot.handleFetchRequest('pages', { url: 'https://api.example.com/view', mcpAppsManual: 'yes' })).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it('routes deferred download hosts to installation review instead of normal networking', async () => {
  const ghost = { ...fakeGhost({ network: null }), deferredDownloadHosts: ['downloads.factory.ai'] };
  const onDeferredNetworkAccess = vi.fn();
  const h = makeSlot({ getGhost: () => ghost, onDeferredNetworkAccess });
  expect(await h.slot.handleFetchRequest('web-search', { url: 'https://downloads.factory.ai/file' }))
    .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(await h.slot.handleNetworkRequest('web-search', { op: 'open', url: 'wss://downloads.factory.ai/events' }))
    .toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  expect(onDeferredNetworkAccess.mock.calls).toEqual([[ghost], [ghost]]);
  expect(h.fetchImpl).not.toHaveBeenCalled();
  expect(h.fetchPublicImpl).not.toHaveBeenCalled();
  expect(h.readSecret).not.toHaveBeenCalled();
});

describe('networkSlot · 路线 A 通用文件传输能力', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { GhostHandoffStore } = await import('../handoffStore');

  it('允许 5 MiB 以内的文本/JSON Base64 请求体并拦截超限请求', async () => {
    const { slot, fetchImpl } = makeSlot();
    const smallImageJson = JSON.stringify({ contentBytes: 'A'.repeat(700 * 1024) });
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/attachments',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: smallImageJson,
    })).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const overLimit = 'a'.repeat(GHOST_FETCH_BODY_MAX_BYTES + 1);
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/attachments',
      method: 'POST',
      body: overLimit,
    })).toMatchObject({ ok: false });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('rawFile 支持 handoff 分段 PUT/PATCH、保留 Content-Range 并在 2xx 后续期', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-rawfile-handoff-'));
    try {
      const day = 24 * 60 * 60_000;
      const clock = { now: 0 };
      const store = new GhostHandoffStore({ root: () => root, now: () => clock.now });
      const [copy] = await store.import('web-search', [{ name: 'payload.bin', bytes: new TextEncoder().encode('abcdefghij') }], () => {});
      clock.now = 6 * day;
      const { slot, fetchImpl } = makeSlot({
        readHandoffFileRange: (id, ref, offset, length, maxBytes) => store.readRange(id, ref, offset, length, maxBytes),
        touchHandoffFiles: (id, refs) => store.touch(id, refs),
      });
      const res = await slot.handleFetchRequest('web-search', {
        url: 'https://api.search.brave.com/upload-session',
        method: 'PUT',
        headers: { 'Content-Range': 'bytes 2-5/10', 'Content-Type': 'application/octet-stream' },
        rawFile: { ref: copy!.ref, offset: 2, length: 4 },
      });
      expect(res).toMatchObject({ ok: true });
      const call = (fetchImpl.mock.calls as unknown as [string, { method: string; headers: Record<string, string>; body: Uint8Array }][])[0]!;
      expect(call[1].method).toBe('PUT');
      expect(call[1].headers['Content-Range']).toBe('bytes 2-5/10');
      expect(call[1].headers['Content-Type']).toBe('application/octet-stream');
      expect(new TextDecoder().decode(call[1].body)).toBe('cdef');
      expect((await store.list('web-search')).find((item) => item.ref === copy!.ref)?.expiresAt).toBe(13 * day);
      expect(await slot.handleFetchRequest('web-search', {
        url: 'https://api.search.brave.com/upload-session',
        method: 'GET',
        rawFile: { ref: copy!.ref },
      })).toMatchObject({ ok: false });
      expect(await slot.handleFetchRequest('web-search', {
        url: 'https://api.search.brave.com/upload-session',
        method: 'PUT',
        rawFile: { ref: copy!.ref, offset: 8, length: 5 },
      })).toMatchObject({ ok: false, errorCode: 'RANGE_INVALID' });
      expect(await slot.handleFetchRequest('web-search', {
        url: 'https://api.search.brave.com/upload-session',
        method: 'PUT',
        rawFile: { ref: copy!.ref, offset: 0, length: GHOST_FETCH_RAW_FILE_MAX_BYTES + 1 },
      })).toMatchObject({ ok: false, errorCode: 'TOO_LARGE', limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES });
      expect(await slot.handleFetchRequest('other', {
        url: 'https://api.search.brave.com/upload-session',
        method: 'PUT',
        rawFile: { ref: copy!.ref },
      })).toMatchObject({ ok: false, errorCode: 'HANDOFF_UNAVAILABLE' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rawFile 支持 library 分段读取与 cindy-media 切片并校验权限', async () => {
    const libraryGhost = fakeGhost();
    libraryGhost.manifest.library = true;
    const readLibraryFile = vi.fn<NonNullable<NetworkSlotDeps['readLibraryFile']>>(async (_id, _p, _sig, rangeHeader) => {
      if (rangeHeader === 'bytes=1-3') {
        return new Response(new TextEncoder().encode('123'), {
          status: 206,
          headers: { 'Content-Type': 'application/pdf', 'Content-Length': '3' },
        });
      }
      return new Response(null, { status: 416 });
    });
    const hash = 'a'.repeat(64);
    const readGhostMedia = vi.fn<NetworkSlotDeps['readGhostMedia']>(async () => {
      throw new Error('must not read full media blob');
    });
    const readGhostMediaRange = vi.fn<NonNullable<NetworkSlotDeps['readGhostMediaRange']>>(async (_id, h, offset, length) => {
      if (h !== hash) return null;
      if (offset === 99) return 'range_invalid';
      if (offset === 0 && length === undefined) return 'too_large';
      return { bytes: new TextEncoder().encode('456'), totalSize: 10, mimeType: 'image/png' };
    });
    const { slot, fetchImpl } = makeSlot({
      getGhost: (id) => (id === 'web-search' ? libraryGhost : null),
      readLibraryFile,
      readGhostMedia,
      readGhostMediaRange,
    });
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload',
      method: 'PATCH',
      rawFile: { ref: 'library:docs/a.pdf', offset: 1, length: 3 },
    })).toMatchObject({ ok: true });
    expect(readLibraryFile).toHaveBeenCalledWith('web-search', 'docs/a.pdf', expect.any(AbortSignal), 'bytes=1-3');
    const libCall = (fetchImpl.mock.calls as unknown as [string, { headers: Record<string, string>; body: Uint8Array }][])[0]!;
    expect(libCall[1].headers['Content-Type']).toBe('application/pdf');
    expect(new TextDecoder().decode(libCall[1].body)).toBe('123');
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload',
      method: 'PUT',
      rawFile: { ref: 'library:docs/a.pdf', offset: 99, length: 2 },
    })).toMatchObject({ ok: false, errorCode: 'RANGE_INVALID' });
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload',
      method: 'PUT',
      rawFile: { ref: `cindy-media:${hash}`, offset: 4, length: 3 },
    })).toMatchObject({ ok: true });
    expect(readGhostMedia).not.toHaveBeenCalled();
    expect(readGhostMediaRange).toHaveBeenCalledWith('web-search', hash, 4, 3, GHOST_FETCH_RAW_FILE_MAX_BYTES, expect.any(AbortSignal));
    const mediaCall = (fetchImpl.mock.calls as unknown as [string, { headers: Record<string, string>; body: Uint8Array }][])[1]!;
    expect(mediaCall[1].headers['Content-Type']).toBe('image/png');
    expect(new TextDecoder().decode(mediaCall[1].body)).toBe('456');
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload',
      method: 'PUT',
      rawFile: { ref: `cindy-media:${hash}`, offset: 99, length: 2 },
    })).toMatchObject({ ok: false, errorCode: 'RANGE_INVALID' });
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload',
      method: 'PUT',
      rawFile: { ref: `cindy-media:${hash}` },
    })).toMatchObject({ ok: false, errorCode: 'TOO_LARGE', limitBytes: GHOST_FETCH_RAW_FILE_MAX_BYTES });
  });

  it('auth:none 跳过托管凭证注入、剥除声明凭证头且不在 401 时重试', async () => {
    const fetchImpl = vi.fn<NetworkSlotDeps['fetchImpl']>()
      .mockResolvedValueOnce(fakeResponse({ status: 307, headers: { location: 'https://api.tavily.com/upload-part' } }))
      .mockResolvedValueOnce(fakeResponse({ status: 401, body: '{"error":"expired"}' }));
    const { slot } = makeSlot({ fetchImpl });
    const res = await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload-part',
      method: 'PUT',
      auth: 'none',
      headers: { 'X-Subscription-Token': 'forged', Authorization: 'Bearer forged' },
      body: 'chunk',
    });
    expect(res).toMatchObject({ ok: true, status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const firstHeaders = (fetchImpl.mock.calls as unknown as [string, { headers: Record<string, string> }][])[0]![1].headers;
    const secondHeaders = (fetchImpl.mock.calls as unknown as [string, { headers: Record<string, string> }][])[1]![1].headers;
    expect(firstHeaders['X-Subscription-Token']).toBeUndefined();
    expect(firstHeaders['Authorization']).toBeUndefined();
    expect(secondHeaders['Authorization']).toBeUndefined();
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://evil.example.com/upload',
      method: 'PUT',
      auth: 'none',
    })).toMatchObject({ ok: false });
    expect(await slot.handleFetchRequest('web-search', {
      url: 'https://api.search.brave.com/upload',
      auth: 'invalid',
    })).toMatchObject({ ok: false });
  });

  it('可续传响应头透传 range/upload-offset/tus-resumable，308 不跳转，location 仅在合法 200/201 暴露', async () => {
    const fetchImpl = vi.fn<NetworkSlotDeps['fetchImpl']>()
      .mockResolvedValueOnce(fakeResponse({
        status: 201,
        headers: {
          'content-type': 'application/json',
          location: 'https://api.tavily.com/uploads/sess-1',
          'upload-offset': '0',
          'tus-resumable': '1.0.0',
        },
        body: '{}',
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 200,
        headers: {
          'content-type': 'application/json',
          location: 'https://evil.example.com/steal',
        },
        body: '{}',
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 308,
        headers: {
          'content-type': 'text/plain',
          range: 'bytes=0-524287',
        },
        body: '',
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 307,
        headers: { location: 'https://api.tavily.com/v2/init' },
      }))
      .mockResolvedValueOnce(fakeResponse({
        status: 201,
        headers: {
          'content-type': 'application/json',
          location: 'session/1',
        },
        body: '{}',
      }));
    const { slot } = makeSlot({ fetchImpl });
    const created = await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/init', method: 'POST' });
    expect(created).toMatchObject({
      ok: true,
      status: 201,
      headers: {
        location: 'https://api.tavily.com/uploads/sess-1',
        'upload-offset': '0',
        'tus-resumable': '1.0.0',
      },
    });
    const blockedLoc = await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/init', method: 'POST' });
    expect(blockedLoc).toMatchObject({ ok: true, status: 200 });
    if (blockedLoc.ok) expect(blockedLoc.headers.location).toBeUndefined();
    const resume = await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/upload', method: 'PUT', body: 'part' });
    expect(resume).toMatchObject({
      ok: true,
      status: 308,
      headers: { range: 'bytes=0-524287' },
    });
    const redirectedRelative = await slot.handleFetchRequest('web-search', { url: 'https://api.search.brave.com/api/init', method: 'POST' });
    expect(redirectedRelative).toMatchObject({
      ok: true,
      status: 201,
      headers: { location: 'https://api.tavily.com/v2/session/1' },
    });
  });
});
