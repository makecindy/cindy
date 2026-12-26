import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildProviderShareLink, type ProviderShareRequestState } from '@cindy/device-link';
import { HOST_IPC_ENTRIES, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderShareGuestSession } from '../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { HostReceivedShareAccess } from '../agent/wave4/providerShareAccessCore.js';
import { pinShareLocal } from '../agent/wave4/providerShareCommandRoutesCore.js';
import {
  createProviderShareGuestLocal,
  type ProviderShareGuestLocalCrossRegion,
  type ProviderShareGuestLocalNetwork,
  type ProviderShareGuestLocalSources,
} from '../agent/wave4/providerShareGuestLocalCore.js';
import { bindHostShareGuestReceive } from './provider-share-guest-receive.js';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.js';

type Status = ProviderShareRequestState['status'];

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const server = 'https://device-link.fixture.invalid';
const invitation = 'B'.repeat(43);
const link = buildProviderShareLink(invitation, server);
const peerLink = buildProviderShareLink(invitation, 'https://peer.fixture.invalid');
const SEND = 'POST /api/device-link/provider-shares/requests';
const START = 1_000_000;

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

async function drain() {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

function account(log: string[]) {
  const state = { current: true, active: true };
  const session: ProviderShareGuestSession = {
    pending: new Map(),
    current: () => state.current,
    active: () => state.active,
    refreshMembership: async () => { log.push('membership'); },
    settled: request => { log.push(`settled:${request.requestId}:${request.status}`); },
    shareOfMember: () => null,
    noteLeft: () => {},
    dropMember: () => {},
  };
  let notifies = true;
  const requests: ReturnType<HostReceivedShareAccess['requests']> = {
    notifies: () => notifies,
    session: () => session,
    refresh: async reason => { log.push(`refresh:${reason}`); },
    refreshAfterCurrent: async () => {},
    find: () => null,
    directoryRegion: () => 'global',
  };
  return { state, session, requests, mute: () => { notifies = false; } };
}

function crossAdapter(log: string[], statuses: Status[]) {
  const token = 'T'.repeat(43);
  const adapter: ProviderShareGuestLocalCrossRegion = {
    async resolve() { log.push('cross:resolve'); return 'cn'; },
    requests: (guard, background) => ({
      async preview() {
        guard();
        log.push('cross:preview');
        return { shareId: 'share-x', providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
          owner: { displayName: 'O', avatarUrl: null, region: 'cn' }, expiresAt: '2030-01-01T00:00:00.000Z' };
      },
      async sendRequest() {
        guard();
        log.push('cross:send');
        return { state: { requestId: 'request-x', status: 'pending', pairingCode: '5150', expiresAt: '2030-01-01T00:00:00.000Z' }, requestToken: token };
      },
      async getRequest(_region, requestId, requestToken) {
        background();
        log.push(`cross:get:${requestToken === token}`);
        return { requestId, status: statuses.shift() ?? 'pending', pairingCode: '5150', expiresAt: '2030-01-01T00:00:00.000Z' };
      },
      async withdraw() { guard(); log.push('cross:withdraw'); },
      async leave() { return false; },
      async refresh(region) { log.push(`cross:refresh:${region}`); },
      async waitForReceived() { return true; },
    }),
  };
  return adapter;
}

interface FixtureOptions {
  overrides?: Partial<ProviderShareGuestLocalSources>;
  cross?: Status[];
}

function fixture(options: FixtureOptions = {}) {
  const log: string[] = [];
  let live = account(log);
  const view = { requests: () => live.requests } as unknown as HostReceivedShareAccess;
  const statuses = new Map<string, Status[]>();
  const next = { requestId: 'request-1', status: 'pending' as Status, expiresIn: 50_000 };
  let previewState = 'unused';
  const failures = new Map<string, unknown>();
  const gaps = { sent: () => {} };
  let held = false;
  const refuseHeld = () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'Provider sharing is no longer available'); };
  const network: ProviderShareGuestLocalNetwork = {
    endpoint: () => server,
    encryptedSharing: () => false,
    async request(requestPath, init) {
      refuseHeld();
      init.beforeDispatch();
      const entry = `${init.method} ${requestPath}`;
      log.push(entry);
      for (const [suffix, failure] of failures) if (requestPath.endsWith(suffix)) throw failure;
      if (requestPath.endsWith('/preview')) {
        return { shareId: 'share-1', providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: previewState,
          owner: { displayName: 'O', avatarUrl: null, region: 'global' }, expiresAt: '2030-01-01T00:00:00.000Z' };
      }
      if (entry === SEND) {
        gaps.sent();
        return { requestId: next.requestId, status: next.status, pairingCode: '4712', expiresAt: new Date(Date.now() + next.expiresIn).toISOString() };
      }
      const read = /\/requests\/([^/]+)$/.exec(requestPath);
      if (read && init.method === 'GET') {
        const id = decodeURIComponent(read[1]!);
        return { requestId: id, status: statuses.get(id)?.shift() ?? 'pending', pairingCode: '4712', expiresAt: '2030-01-01T00:00:00.000Z' };
      }
      if (requestPath.endsWith('/withdraw')) return {};
      throw new Error(`unexpected ${entry}`);
    },
    async identityCard(_nonce, beforeDispatch) {
      refuseHeld();
      beforeDispatch();
      log.push('card');
      return 'card';
    },
  };
  let generation = 0, pins = 0;
  const counters = { grantChecks: 0, grantFailFrom: Infinity, ownerReads: 0, ownerFlipFrom: Infinity };
  const grantLive = () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'Profile is held for desktop'); };
  const pin = () => {
    pins++;
    grantLive();
    const at = generation;
    return {
      check() {
        grantLive();
        if (++counters.grantChecks >= counters.grantFailFrom || generation !== at) throw createIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
      },
    };
  };
  let stamp: HostIpcOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const readStamp = () => ++counters.ownerReads >= counters.ownerFlipFrom ? { ...stamp, ownerGeneration: stamp.ownerGeneration + 1 } : stamp;
  const allowed = new Set(['phone', 'second-phone', 'another-phone']);
  const cross = options.cross ? crossAdapter(log, options.cross) : undefined;
  const sources: ProviderShareGuestLocalSources = {
    receivedShares: () => view,
    network: () => network,
    ...(cross ? { crossRegion: () => cross } : {}),
    sha256Hex: value => `sha(${value.length})`,
    assertCurrent: grantLive,
    pollMs: 4_000,
    warn: (message, meta) => { log.push(`warn:${message}:${String(meta.code ?? '')}`); },
    ...options.overrides,
  };
  const guest = createProviderShareGuestLocal(sources);
  const port = bindHostShareGuestReceive({ local: controller => pinShareLocal(guest.receive(controller), pin), ownerStamp: readStamp });
  assert.ok(port);
  const caller = (controller: string) => () => {
    if (!allowed.has(controller)) throw createIpcError('PERMISSION_DENIED', 'Remote control is off');
  };
  const registration: DocumentRegistration = {
    connection: Symbol('local'), document: 'local-doc', owner: stamp, signal: new AbortController().signal,
  };
  const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent: () => {} };
  return {
    log, statuses, next, failures, gaps, guest, port, allowed, counters,
    receive: (controller: string, raw: Record<string, unknown>, check: () => void = caller(controller)) =>
      port.receive(controller, { action: 'receive-share', ...raw }, check),
    status: (controller: string, requestId = 'request-1') =>
      port.receive(controller, { action: 'receive-share', operation: 'status', requestId }, caller(controller)),
    sends: () => log.filter(entry => entry === SEND).length,
    reads: () => log.filter(entry => entry.startsWith('GET ')).length,
    preview: (state: string) => { previewState = state; },
    hold: (value: boolean) => { held = value; },
    bump: () => { generation++; },
    pins: () => pins,
    switchAccount() {
      live.state.current = false;
      live.state.active = false;
      live = account(log);
    },
    mute: () => live.mute(),
    async withdrawLocally(requestId: string) {
      const prepared = await guest(registration, 'withdraw')!.prepare({ action: 'withdraw', requestId }, scope);
      assert.ok('commit' in prepared);
      return prepared.commit(() => {});
    },
    stop() { live.state.active = false; },
  };
}

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    await drain();
  };
}

test('the receive port is assembled with the share command only; no production module or channel loads it', () => {
  const importers = new Map<string, string[]>([['provider-share-guest-receive', []], ['providerShareGuestReceiveCore', []]]);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const [name, found] of importers) {
          if (text.includes(name) && !file.endsWith(`${name}.ts`)) found.push(path.relative(src, file));
        }
      }
    }
  };
  walk(src);
  assert.deepEqual(importers.get('provider-share-guest-receive'), [path.join('assembly', 'provider-share-command.ts')]);
  assert.deepEqual(importers.get('providerShareGuestReceiveCore'), [path.join('assembly', 'provider-share-guest-receive.ts')]);
  assert.equal(fs.readFileSync(path.join(src, 'main.ts'), 'utf8').includes('guestReceive'), false);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  assert.equal(bindHostShareGuestReceive(undefined), null);
});

test('preview answers like the desktop: owner and provider for an unused link, otherwise invalid, member or self', async () => {
  const f = fixture();
  assert.deepEqual(await f.receive('phone', { operation: 'preview', link }), { status: 'preview', owner: 'O', provider: 'P' });
  f.preview('used');
  assert.deepEqual(await f.receive('phone', { operation: 'preview', link }), { status: 'invalid' });
  assert.deepEqual(await f.receive('phone', { operation: 'preview', link: 'https://elsewhere.invalid/not-a-share' }), { status: 'invalid' });
  for (const [failure, status] of [
    ['PROVIDER_SHARE_ALREADY_MEMBER', 'member'], ['PROVIDER_SHARE_SELF', 'self'],
    ['PROVIDER_SHARE_LINK_EXPIRED', 'invalid'], ['PROVIDER_SHARE_LINK_USED', 'invalid'],
  ] as const) {
    const g = fixture();
    g.failures.set('/preview', Object.assign(new Error('refused'), { code: failure }));
    assert.deepEqual(await g.receive('phone', { operation: 'preview', link }), { status }, failure);
    assert.equal(g.log.includes('membership'), failure === 'PROVIDER_SHARE_ALREADY_MEMBER');
    assert.equal(g.sends(), 0);
  }
  assert.equal(f.sends(), 0);
});

test('other failures are trimmed to SHARE_UNAVAILABLE and malformed requests are refused before any request', async t => {
  clock(t);
  const offline = fixture();
  for (const suffix of ['/preview', '/requests']) {
    offline.failures.set(suffix, Object.assign(new Error('offline at 10.0.0.7'), { code: 'NETWORK_ERROR' }));
  }
  for (const operation of ['preview', 'accept']) {
    await assert.rejects(offline.receive('phone', { operation, link }),
      (error: { code?: string; message: string }) => error.code === 'SHARE_UNAVAILABLE' && !/offline|10\.0/.test(error.message));
  }
  assert.deepEqual(await offline.status('phone'), { status: 'unknown' });
  assert.deepEqual(offline.log.filter(entry => entry.startsWith('warn:')), [
    'warn:remote provider share failed:DEVICE_LINK_NOT_CONNECTED', 'warn:remote provider share failed:DEVICE_LINK_NOT_CONNECTED',
  ]);
  const f = fixture();
  for (const raw of [
    { operation: 'join', link }, { operation: 'preview' }, { operation: 'accept', link: '  ' }, { operation: 'accept', link: 'x'.repeat(8193) },
    { operation: 'status' }, { operation: 'status', requestId: 'r'.repeat(129) },
  ]) {
    await assert.rejects(f.receive('phone', raw), code('INVALID_PARAMS'), JSON.stringify(raw).slice(0, 60));
  }
  await assert.rejects(f.port.receive('phone', { action: 'manage-share', operation: 'status', requestId: 'request-1' }, () => {}), code('INVALID_PARAMS'));
  await assert.rejects(f.port.receive('phone', null, () => {}), code('INVALID_PARAMS'));
  assert.deepEqual(f.log, []);
  const unavailable: Array<[FixtureOptions, Record<string, unknown>]> = [
    [{ overrides: { receivedShares: () => null } }, { operation: 'status', requestId: 'request-1' }],
    [{ overrides: { receivedShares: () => null } }, { operation: 'accept', link }],
    [{ overrides: { network: () => null } }, { operation: 'preview', link }],
    [{ overrides: { network: undefined } }, { operation: 'accept', link }],
  ];
  for (const [options, raw] of unavailable) {
    const g = fixture(options);
    await assert.rejects(g.receive('phone', raw), code('SHARE_UNAVAILABLE'), JSON.stringify(raw));
    assert.deepEqual(g.log, []);
  }
  const malformed: Array<[FixtureOptions, Record<string, unknown>]> = [
    [{ overrides: { receivedShares: () => null } }, { operation: 'status', requestId: 'r'.repeat(129) }],
    [{ overrides: { receivedShares: () => null } }, { operation: 'accept', link: '  ' }],
    [{ overrides: { network: () => null } }, { operation: 'preview', link: ' \n ' }],
    [{ overrides: { network: () => null } }, { operation: 'accept', link: 'x'.repeat(8193) }],
  ];
  for (const [options, raw] of malformed) {
    const g = fixture(options);
    await assert.rejects(g.receive('phone', raw), code('INVALID_PARAMS'), JSON.stringify(raw).slice(0, 60));
    assert.deepEqual(g.log, []);
  }
  const quiet = fixture();
  quiet.mute();
  await assert.rejects(quiet.receive('phone', { operation: 'accept', link }), code('SHARE_UNAVAILABLE'));
  assert.deepEqual(quiet.log, []);
});

test('an accepted request stays visible across later calls to the controller that sent it, never to another', async t => {
  clock(t);
  const f = fixture();
  const expiresAt = new Date(START + 50_000).toISOString();
  assert.deepEqual(await f.receive('phone', { operation: 'accept', link }), { status: 'pending', pairingCode: '4712', requestId: 'request-1', expiresAt });
  assert.deepEqual(await f.status('phone'), { status: 'pending' });
  assert.deepEqual(await f.status('another-phone'), { status: 'unknown' });
  assert.deepEqual(await f.status('phone', 'request-9'), { status: 'unknown' });
  await f.receive('second-phone', { operation: 'accept', link });
  assert.deepEqual(await f.status('phone'), { status: 'pending' });
  assert.deepEqual(await f.status('second-phone'), { status: 'pending' });
  assert.deepEqual(await f.status('another-phone'), { status: 'unknown' });
  assert.equal(f.sends(), 2);
  assert.equal(f.reads(), 0);
  f.stop();
});

for (const status of ['approved', 'rejected', 'expired'] as const) {
  test(`polling reports ${status} to every controller that accepted, once, without a second service poll`, async t => {
    const advance = clock(t);
    const f = fixture();
    await f.receive('phone', { operation: 'accept', link });
    await f.receive('second-phone', { operation: 'accept', link });
    f.statuses.set('request-1', ['pending', status]);
    await advance(4_000);
    assert.deepEqual(await f.status('phone'), { status: 'pending' });
    assert.equal(f.reads(), 1);
    await advance(4_000);
    assert.deepEqual(await f.status('phone'), { status });
    assert.deepEqual(await f.status('second-phone'), { status });
    assert.deepEqual(await f.status('another-phone'), { status: 'unknown' });
    assert.equal(f.reads(), 2);
    assert.deepEqual(f.log.filter(entry => entry.startsWith('settled:')), [`settled:request-1:${status}`]);
    assert.equal(f.log.includes('refresh:approved'), status === 'approved');
    await advance(8_000);
    assert.equal(f.reads(), 2);
    f.switchAccount();
    assert.deepEqual(await f.status('phone'), { status: 'unknown' });
  });
}

test('a remembered request retires one minute after its deadline and at most 64 are kept', async t => {
  const advance = clock(t);
  const f = fixture();
  await f.receive('phone', { operation: 'accept', link });
  await advance(50_000 + 60_000 - 1);
  assert.deepEqual(await f.status('phone'), { status: 'pending' });
  await advance(1);
  assert.deepEqual(await f.status('phone'), { status: 'unknown' });
  f.stop();
  const many = fixture();
  for (let i = 0; i <= 64; i++) {
    many.next.requestId = `request-${i}`;
    await many.receive('phone', { operation: 'accept', link });
  }
  assert.deepEqual(await many.status('phone', 'request-0'), { status: 'unknown' });
  assert.deepEqual(await many.status('phone', 'request-1'), { status: 'pending' });
  assert.deepEqual(await many.status('phone', 'request-64'), { status: 'pending' });
  many.stop();
});

test('an approval returned at once is reported without polling or remembering the request', async t => {
  const advance = clock(t);
  const f = fixture();
  f.next.status = 'approved';
  assert.deepEqual(await f.receive('phone', { operation: 'accept', link }), { status: 'approved' });
  assert.deepEqual(f.log.filter(entry => entry.startsWith('refresh:')), ['refresh:approved']);
  assert.deepEqual(await f.status('phone'), { status: 'unknown' });
  await advance(8_000);
  assert.equal(f.reads(), 0);
});

test('withdrawing on this computer is reported to the controller as withdrawn and stops the poll', async t => {
  const advance = clock(t);
  const f = fixture();
  await f.receive('phone', { operation: 'accept', link });
  await f.withdrawLocally('request-1');
  assert.deepEqual(await f.status('phone'), { status: 'withdrawn' });
  await advance(8_000);
  assert.equal(f.reads(), 0);
});

test('a revoked controller, a replaced grant or a changed owner stops an accept before it is sent, and it is never sent twice', async t => {
  clock(t);
  const baseline = fixture();
  let callerChecks = 0;
  const atSend = { caller: 0, grant: 0, owner: 0 };
  baseline.gaps.sent = () => {
    atSend.caller = callerChecks;
    atSend.grant = baseline.counters.grantChecks;
    atSend.owner = baseline.counters.ownerReads;
  };
  await baseline.receive('phone', { operation: 'accept', link }, () => { callerChecks++; });
  baseline.stop();
  const total = { caller: callerChecks, grant: baseline.counters.grantChecks, owner: baseline.counters.ownerReads };
  for (const kind of ['caller', 'grant', 'owner'] as const) {
    assert.ok(atSend[kind] >= 2 && total[kind] > atSend[kind], `${kind} checks ${atSend[kind]}/${total[kind]}`);
    for (let failAt = kind === 'owner' ? 2 : 1; failAt <= total[kind]; failAt++) {
      const f = fixture();
      let seen = 0;
      const check = () => {
        if (kind === 'caller' && ++seen >= failAt) throw createIpcError('PERMISSION_DENIED', 'Remote control is off');
      };
      if (kind === 'grant') f.counters.grantFailFrom = failAt;
      if (kind === 'owner') f.counters.ownerFlipFrom = failAt;
      await assert.rejects(f.receive('phone', { operation: 'accept', link }, check),
        (error: { code?: string }) => ['PERMISSION_DENIED', 'PRECONDITION_FAILED', 'OWNER_CHANGED', 'SHARE_UNAVAILABLE'].includes(error.code ?? ''),
        `${kind} at ${failAt}`);
      assert.equal(f.sends(), failAt <= atSend[kind] ? 0 : 1, `${kind} at ${failAt} of ${total[kind]}`);
      f.stop();
    }
  }
});

test('an account switch forgets the requests and an accept still in flight is not reported as pending', async t => {
  clock(t);
  const f = fixture();
  await f.receive('phone', { operation: 'accept', link });
  f.switchAccount();
  assert.deepEqual(await f.status('phone'), { status: 'unknown' });
  const g = fixture();
  g.gaps.sent = () => g.switchAccount();
  await assert.rejects(g.receive('phone', { operation: 'accept', link }), code('SHARE_UNAVAILABLE'));
  assert.equal(g.sends(), 1);
  assert.deepEqual(await g.status('phone'), { status: 'unknown' });
  assert.deepEqual(g.log.filter(entry => entry.startsWith('warn:')), []);
  g.stop();
});

test('a hold or handover refuses new calls, keeps the earlier request, and the poll settles once the hold ends', async t => {
  const advance = clock(t);
  const f = fixture();
  await f.receive('phone', { operation: 'accept', link });
  f.statuses.set('request-1', ['approved']);
  f.hold(true);
  await advance(4_000);
  assert.equal(f.log.includes('settled:request-1:approved'), false);
  await assert.rejects(f.receive('phone', { operation: 'accept', link }), code('PRECONDITION_FAILED'));
  await assert.rejects(f.status('phone'), code('PRECONDITION_FAILED'));
  assert.equal(f.sends(), 1);
  f.hold(false);
  assert.deepEqual(await f.status('phone'), { status: 'pending' });
  await advance(4_000);
  assert.deepEqual(f.log.filter(entry => entry.startsWith('settled:') || entry.startsWith('refresh:')), ['refresh:approved', 'settled:request-1:approved']);
  assert.deepEqual(await f.status('phone'), { status: 'approved' });
});

test('a finished call leaves neither its caller check nor its grant to the next call or to the background poll', async t => {
  const advance = clock(t);
  const f = fixture();
  await f.receive('phone', { operation: 'accept', link });
  await f.receive('second-phone', { operation: 'accept', link });
  const pinned = f.pins();
  f.allowed.delete('phone');
  f.bump();
  f.statuses.set('request-1', ['approved']);
  await advance(4_000);
  assert.deepEqual(f.log.filter(entry => entry.startsWith('settled:')), ['settled:request-1:approved']);
  await assert.rejects(f.status('phone'), code('PERMISSION_DENIED'));
  assert.deepEqual(await f.status('second-phone'), { status: 'approved' });
  assert.equal(f.pins(), pinned + 1);
});

test('a prepared accept commits once', async t => {
  clock(t);
  const f = fixture();
  const registration: DocumentRegistration = {
    connection: Symbol('inbound'), document: 'receive:test', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, signal: new AbortController().signal,
  };
  const port = f.guest.receive('phone')(registration, 'receive-share');
  assert.ok(port);
  assert.equal(f.guest.receive('phone')(registration, 'preview'), undefined);
  assert.equal(f.guest(registration, 'receive-share'), undefined);
  const prepared = await port.prepare({ action: 'receive-share', operation: 'accept', link }, { registration, signal: registration.signal, assertCurrent: () => {} });
  assert.ok('commit' in prepared);
  assert.equal(f.sends(), 0);
  await prepared.commit(() => {});
  await assert.rejects(prepared.commit(() => {}), code('PRECONDITION_FAILED'));
  assert.equal(f.sends(), 1);
  f.stop();
});

test('a cross-region invitation is accepted through the peer adapter and its status follows the peer poll', async t => {
  const advance = clock(t);
  const f = fixture({ cross: ['pending', 'approved'] });
  assert.deepEqual(await f.receive('phone', { operation: 'preview', link: peerLink }), { status: 'preview', owner: 'O', provider: 'P' });
  const accepted = await f.receive('phone', { operation: 'accept', link: peerLink });
  assert.deepEqual(accepted, { status: 'pending', pairingCode: '5150', requestId: 'request-x', expiresAt: '2030-01-01T00:00:00.000Z' });
  assert.deepEqual(await f.status('phone', 'request-x'), { status: 'pending' });
  await advance(4_000);
  await advance(4_000);
  assert.deepEqual(await f.status('phone', 'request-x'), { status: 'approved' });
  assert.deepEqual(f.log.filter(entry => entry.startsWith('cross:') || entry.startsWith('settled:')), [
    'cross:resolve', 'cross:preview', 'cross:resolve', 'cross:preview', 'cross:send',
    'cross:get:true', 'cross:get:true', 'cross:refresh:cn', 'settled:request-x:approved',
  ]);
  assert.equal(f.sends(), 0);
});
