import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildAgentNetSharingInvitation } from '@cindy/agent-net';
import { buildProviderShareLink, type ProviderShareReceived } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderShareGuestSession } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';
import {
  createProviderShareGuestLocal,
  type ProviderShareGuestLocalNetwork,
  type ProviderShareGuestLocalPrefs,
  type ProviderShareGuestLocalSources,
} from './providerShareGuestLocalCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const server = 'https://device-link.fixture.invalid';
const invitation = 'B'.repeat(43);
const link = buildProviderShareLink(invitation, server);
const share = { shareId: 'share-1', memberId: 'member-1', owner: { region: 'global' } } as unknown as ProviderShareReceived;

const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function fixture(overrides: Partial<ProviderShareGuestLocalSources> = {}) {
  const log: string[] = [];
  let held = false, encrypted = false, notifies = true, active = false;
  const session: ProviderShareGuestSession = {
    pending: new Map(),
    current: () => true,
    active: () => active,
    refreshMembership: async () => {},
    settled: state => { log.push(`settled:${state.status}`); },
    shareOfMember: memberId => memberId === share.memberId ? share.shareId : null,
    noteLeft: () => {},
    dropMember: memberId => { log.push(`drop:${memberId}`); },
  };
  const requests: ReturnType<HostReceivedShareAccess['requests']> = {
    notifies: () => notifies,
    session: () => session,
    refresh: async reason => { log.push(`refresh:${reason}`); },
    refreshAfterCurrent: async reason => { log.push(`refreshAfter:${reason}`); },
    find: shareId => shareId === share.shareId ? share : null,
    directoryRegion: () => 'cn',
  };
  let scopeLive = true;
  const view = { requests: () => { if (!scopeLive) throw createIpcError('PRECONDITION_FAILED', 'Provider share scope changed'); return requests; } } as unknown as HostReceivedShareAccess;
  const responses: Record<string, unknown> = {
    'POST /api/device-link/provider-shares/preview': {
      shareId: share.shareId, providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
      owner: { displayName: 'O', avatarUrl: null, region: 'global' }, expiresAt: '2030-01-01T00:00:00.000Z',
    },
    'POST /api/device-link/provider-shares/requests': { requestId: 'request-1', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' },
    'GET /api/device-link/provider-shares/requests/request-1': { requestId: 'request-1', status: 'approved', pairingCode: '1234', expiresAt: '2030-01-01T00:00:00.000Z' },
    'POST /api/device-link/provider-shares/requests/request-1/withdraw': {},
    'POST /api/device-link/provider-shares/received/member-1/leave': {},
  };
  let card: unknown = 'card';
  let failure: unknown;
  const gaps = { request: (_path: string) => {}, served: (_path: string) => {}, prefs: () => {} };
  let network: ProviderShareGuestLocalNetwork = {
    endpoint: () => server,
    encryptedSharing: () => encrypted,
    async request(requestPath, init) {
      gaps.request(requestPath);
      init.beforeDispatch();
      log.push(`${init.method} ${requestPath}`);
      gaps.served(requestPath);
      if (failure) throw failure;
      return responses[`${init.method} ${requestPath}`];
    },
    async identityCard(nonce, beforeDispatch) {
      beforeDispatch();
      log.push(`card:${nonce}`);
      return card;
    },
  };
  const prefs: ProviderShareGuestLocalPrefs = {
    async forget(shareId, guard) { gaps.prefs(); guard(); log.push(`forget:${shareId}`); },
    async setCredentialConsent(shareId, region, skip, guard) { gaps.prefs(); guard(); log.push(`consent:${shareId}:${region}:${skip}`); },
    credentialConsentSkipped: () => true,
  };
  const sources: ProviderShareGuestLocalSources = {
    receivedShares: () => view,
    network: () => network,
    prefs,
    sha256Hex: value => `sha(${value.length})`,
    assertCurrent: () => {},
    pollMs: 5,
    ...overrides,
  };
  const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent: () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'held'); } };
  const port = createProviderShareGuestLocal(sources);
  return {
    log, scope, port, sources, gaps,
    hold: () => { held = true; },
    encrypt: () => { encrypted = true; },
    mute: () => { notifies = false; },
    activate: (value: boolean) => { active = value; },
    card: (value: unknown) => { card = value; },
    fail: (value: unknown) => { failure = value; },
    swapScope: () => { scopeLive = false; },
    swapNetwork: () => { network = { ...network }; },
    prepare: (raw: Record<string, unknown>) => port(registration, String(raw.action))!.prepare(raw, scope),
  };
}

async function commit(prepared: Awaited<ReturnType<ReturnType<typeof fixture>['prepare']>>, check: () => void = () => {}) {
  assert.ok('commit' in prepared, 'expected a write');
  return prepared.commit(check);
}

test('the guest request actions are assembled but no production module loads them yet', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        if (text.includes('provider-share-guest-local') || (text.includes('providerShareGuestLocalCore') && !file.endsWith('provider-share-guest-local.ts'))) {
          importers.push(path.relative(src, file));
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(importers, []);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('only guest request actions are claimed and a mismatched payload is refused', async () => {
  const f = fixture();
  for (const action of ['received', 'owned', 'set-visibility', 'retry-model-catalog']) assert.equal(f.port(registration, action), undefined);
  await assert.rejects(f.port(registration, 'preview')!.prepare({ action: 'withdraw', requestId: 'r' }, f.scope), code('INVALID_PARAMS'));
  await assert.rejects(f.prepare({ action: 'leave' }), code('INVALID_PARAMS'));
  assert.deepEqual(f.log, []);
});

test('missing received shares, service or preferences refuse before any request or write', async () => {
  const cases: Array<[Partial<ProviderShareGuestLocalSources>, Record<string, unknown>]> = [
    [{ receivedShares: () => null }, { action: 'set-credential-consent', shareId: 'share-1', skip: true }],
    [{ receivedShares: () => null }, { action: 'preview', link }],
    [{ network: undefined }, { action: 'preview', link }],
    [{ network: () => null }, { action: 'withdraw', requestId: 'request-1' }],
    [{ prefs: undefined }, { action: 'leave', memberId: 'member-1' }],
    [{ prefs: undefined }, { action: 'set-credential-consent', shareId: 'share-1', skip: true }],
  ];
  for (const [overrides, raw] of cases) {
    const f = fixture(overrides);
    await assert.rejects(f.prepare(raw), code('PRECONDITION_FAILED'), JSON.stringify(raw));
    assert.deepEqual(f.log, []);
  }
  const quiet = fixture();
  quiet.mute();
  await assert.rejects(quiet.prepare({ action: 'send-request', link }), code('PRECONDITION_FAILED'));
  assert.deepEqual(quiet.log, []);
});

test('cross-region, encrypted and non-link invitations are refused explicitly', async () => {
  const foreign = fixture();
  await assert.rejects(foreign.prepare({ action: 'preview', link: buildProviderShareLink(invitation, 'https://other.fixture.invalid') }), code('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(commit(await foreign.prepare({ action: 'send-request', link: buildProviderShareLink(invitation, 'https://other.fixture.invalid') })), code('UNSUPPORTED_CAPABILITY'));
  const agentNet = buildAgentNetSharingInvitation({
    v: 2, kind: 'provider-share', invitation, networkId: 'network-1', rootPublicKey: 'A'.repeat(43),
    resourceId: 'share-1', hostDeviceId: 'host-1', region: 'global',
  }, server);
  await assert.rejects(foreign.prepare({ action: 'preview', link: agentNet }), code('UNSUPPORTED_CAPABILITY'));
  await assert.rejects(foreign.prepare({ action: 'preview', link: 'not a link' }), code('INVALID_PARAMS'));
  assert.deepEqual(foreign.log, []);
  const encrypted = fixture();
  encrypted.encrypt();
  for (const raw of [{ action: 'preview', link }, { action: 'get-request', requestId: 'request-1' }, { action: 'leave', memberId: 'member-1' }]) {
    await assert.rejects(encrypted.prepare(raw), code('UNSUPPORTED_CAPABILITY'));
  }
  assert.deepEqual(encrypted.log, []);
});

test('preview and request status are reads; send, withdraw, leave and consent are commits', async () => {
  const f = fixture();
  const preview = await f.prepare({ action: 'preview', link });
  assert.ok('result' in preview);
  assert.equal((preview.result as { shareId: string }).shareId, 'share-1');
  const status = await f.prepare({ action: 'get-request', requestId: 'request-1' });
  assert.ok('result' in status);
  assert.equal((status.result as { status: string }).status, 'approved');
  for (const raw of [
    { action: 'send-request', link }, { action: 'withdraw', requestId: 'request-1' },
    { action: 'leave', memberId: 'member-1' }, { action: 'set-credential-consent', shareId: 'share-1', skip: true },
  ]) {
    const before = f.log.length;
    const prepared = await f.prepare(raw);
    assert.equal(f.log.length, before, `${raw.action} must not touch anything before commit`);
    await commit(prepared);
  }
  assert.deepEqual(f.log, [
    'POST /api/device-link/provider-shares/preview',
    'GET /api/device-link/provider-shares/requests/request-1',
    'POST /api/device-link/provider-shares/preview', `card:sha(${invitation.length})`, 'POST /api/device-link/provider-shares/requests',
    'POST /api/device-link/provider-shares/requests/request-1/withdraw',
    'forget:share-1', 'POST /api/device-link/provider-shares/received/member-1/leave', 'drop:member-1', 'refresh:left',
    'consent:share-1:cn:true',
  ]);
});

test('a hold that starts at any check stops the commit before the next dispatch or preference write', async () => {
  const commands = [
    { action: 'send-request', link }, { action: 'withdraw', requestId: 'request-1' },
    { action: 'leave', memberId: 'member-1' }, { action: 'set-credential-consent', shareId: 'share-1', skip: false },
  ];
  for (const raw of commands) {
    const probe = fixture();
    let checks = 0;
    const checkedAt: number[] = [];
    const push = probe.log.push.bind(probe.log);
    probe.log.push = (...entries: string[]) => { checkedAt.push(...entries.map(() => checks)); return push(...entries); };
    await commit(await probe.prepare(raw), () => { checks++; });
    assert.ok(checks > 1);
    for (let failAt = 1; failAt <= checks; failAt++) {
      const f = fixture();
      const prepared = await f.prepare(raw);
      let seen = 0;
      await assert.rejects(commit(prepared, () => { if (++seen >= failAt) throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
      assert.deepEqual(f.log, probe.log.filter((_, index) => checkedAt[index] < failAt), `${raw.action} hold from check ${failAt} of ${checks}`);
    }
  }
});

test('reads re-check the document scope around the request', async () => {
  const f = fixture();
  f.hold();
  await assert.rejects(f.prepare({ action: 'preview', link }), code('PRECONDITION_FAILED'));
  assert.deepEqual(f.log, []);
});

test('a scope or service change after prepare refuses the commit', async () => {
  const scoped = fixture();
  const leave = await scoped.prepare({ action: 'leave', memberId: 'member-1' });
  scoped.swapScope();
  await assert.rejects(commit(leave), code('PRECONDITION_FAILED'));
  assert.deepEqual(scoped.log, []);
  const service = fixture();
  const withdraw = await service.prepare({ action: 'withdraw', requestId: 'request-1' });
  service.swapNetwork();
  await assert.rejects(commit(withdraw), code('PRECONDITION_FAILED'));
  assert.deepEqual(service.log, []);
});

test('server refusals keep their provider share codes and a bad identity card is rejected', async () => {
  const used = fixture();
  used.fail(Object.assign(new Error('used'), { code: 'PROVIDER_SHARE_LINK_USED' }));
  await assert.rejects(commit(await used.prepare({ action: 'send-request', link })), code('PROVIDER_SHARE_LINK_USED'));
  const offline = fixture();
  offline.fail(Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }));
  await assert.rejects(offline.prepare({ action: 'get-request', requestId: 'request-1' }), code('DEVICE_LINK_NOT_CONNECTED'));
  for (const value of [undefined, '', 'x'.repeat(8193)]) {
    const f = fixture();
    f.card(value);
    await assert.rejects(commit(await f.prepare({ action: 'send-request', link })), code('PROVIDER_SHARE_IDENTITY_INVALID'));
    assert.equal(f.log.includes('POST /api/device-link/provider-shares/requests'), false);
  }
});

test('leaving an unknown membership refreshes once and reports it missing', async () => {
  const f = fixture();
  await assert.rejects(commit(await f.prepare({ action: 'leave', memberId: 'member-x' })), code('NOT_FOUND'));
  assert.deepEqual(f.log, ['refreshAfter:leave-lookup']);
  const missing = fixture();
  await assert.rejects(commit(await missing.prepare({ action: 'set-credential-consent', shareId: 'share-x', skip: true })), code('NOT_FOUND'));
  assert.deepEqual(missing.log, []);
});

test('a hold that lands between the last check and the dispatch or file write is still caught', async () => {
  for (const [raw, gap] of [
    [{ action: 'withdraw', requestId: 'request-1' }, 'request'],
    [{ action: 'send-request', link }, 'request'],
    [{ action: 'leave', memberId: 'member-1' }, 'prefs'],
    [{ action: 'set-credential-consent', shareId: 'share-1', skip: true }, 'prefs'],
  ] as const) {
    const f = fixture();
    let held = false;
    if (gap === 'request') f.gaps.request = requestPath => { if (!requestPath.endsWith('/preview')) held = true; };
    else f.gaps.prefs = () => { held = true; };
    await assert.rejects(commit(await f.prepare(raw), () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'held'); }), code('PRECONDITION_FAILED'));
    assert.deepEqual(f.log.filter(entry => !entry.includes('/preview') && !entry.startsWith('card:')), [], raw.action);
  }
  const read = fixture();
  read.gaps.request = () => { read.hold(); };
  await assert.rejects(read.prepare({ action: 'get-request', requestId: 'request-1' }), code('PRECONDITION_FAILED'));
});

test('a write the server already accepted is not reported as failed when the caller guard changes afterwards', async () => {
  for (const [raw, path, expected] of [
    [{ action: 'leave', memberId: 'member-1' }, '/received/member-1/leave', { ok: true }],
    [{ action: 'withdraw', requestId: 'request-1' }, '/requests/request-1/withdraw', { ok: true }],
    [{ action: 'send-request', link }, '/requests', { requestId: 'request-1', status: 'pending' }],
  ] as const) {
    const f = fixture();
    let accepted = false;
    f.gaps.served = requestPath => { if (requestPath.endsWith(path)) accepted = true; };
    const result = await commit(await f.prepare(raw), () => { if (accepted) throw createIpcError('PRECONDITION_FAILED', 'list changed'); });
    assert.deepEqual(JSON.parse(JSON.stringify(result, (key, value) => key === 'pairingCode' || key === 'expiresAt' ? undefined : value)), expected);
    if (raw.action === 'leave') assert.deepEqual(f.log.slice(-2), ['drop:member-1', 'refresh:left']);
  }
});

test('polling a pending request survives a new hold generation and settles once the service is back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const drain = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const f = fixture();
  f.activate(true);
  let paused = true;
  f.gaps.request = requestPath => { if (paused && requestPath.endsWith('/requests/request-1')) throw createIpcError('PRECONDITION_FAILED', 'held'); };
  await commit(await f.prepare({ action: 'send-request', link }));
  f.swapNetwork();
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(5); await drain(); }
  assert.equal(f.log.includes('settled:approved'), false);
  paused = false;
  t.mock.timers.tick(5);
  await drain();
  f.activate(false);
  assert.deepEqual(f.log.filter(entry => entry.startsWith('GET ') || entry.startsWith('settled') || entry.startsWith('refresh')),
    ['GET /api/device-link/provider-shares/requests/request-1', 'refresh:approved', 'settled:approved']);
});
