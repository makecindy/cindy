import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildProviderShareLink, parseProviderShareLink } from '@cindy/device-link';
import { crossRegionParityShare } from '../../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.ts';
import { createHostCrossRegionGuest, type HostCrossRegionGuestPorts } from './providerShareGuestCrossRegionCore.ts';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const PEER = 'https://peer.fixture.invalid';
const CREDENTIAL = 'C'.repeat(43);
const TOKEN = 'T'.repeat(43);
const INVITATION = 'I'.repeat(43);
const START = Date.parse('2030-01-01T00:00:00.000Z');
const share = crossRegionParityShare('share-x', 'cn');

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function fixture(t: TestContext, overrides: Partial<HostCrossRegionGuestPorts> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cross-guest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'remote-agent', 'provider-share-regions.json');
  const log: string[] = [];
  const bodies: Array<{ path: string; body: unknown; credential?: string }> = [];
  const listeners = new Set<() => void>();
  const state = {
    account: 'a'.repeat(64) as string | null, epoch: 'e1' as string | null, wall: START, mono: 0,
    shares: [share], credential: CREDENTIAL as string | null, expiresAt: '2030-01-01T01:00:00.000Z',
    sessionFailure: undefined as unknown, failure: {} as Record<string, unknown>, markerHeld: false,
    before: {} as Record<string, () => void | Promise<void>>,
  };
  const handlers: Record<string, () => unknown> = {
    '/session': () => {
      if (state.sessionFailure) throw state.sessionFailure;
      return { shares: state.shares, credential: state.shares.length ? state.credential : null, expiresAt: state.expiresAt };
    },
    '/preview': () => ({
      shareId: share.shareId, providerId: 'openai', providerLabel: 'P', deviceName: 'Desk', state: 'unused',
      owner: { displayName: 'O', avatarUrl: null, region: 'cn' }, expiresAt: '2030-01-02T00:00:00.000Z',
    }),
    '/requests': () => ({ requestId: 'request-x', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:10:00.000Z', requestToken: TOKEN }),
    '/requests/request-x': () => ({ requestId: 'request-x', status: 'approved', pairingCode: '1234', expiresAt: '2030-01-01T00:10:00.000Z' }),
    '/requests/request-x/withdraw': () => ({}),
    [`/received/${share.memberId}/leave`]: () => { state.shares = []; return {}; },
  };
  const ports: HostCrossRegionGuestPorts = {
    account: () => state.account,
    epoch: () => state.epoch,
    onScopeChange: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    peerRegion: () => 'cn',
    clock: { wall: () => state.wall, mono: () => state.mono },
    markerFile: () => marker,
    assertMarkerWritable: () => { if (state.markerHeld) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    changed: () => { log.push('changed'); },
    async peerBase(region) { return region === 'cn' ? PEER : assert.fail('only the peer region is asked'); },
    async peerRequest(base, requestPath, body, init) {
      assert.equal(base, PEER);
      await state.before[requestPath]?.();
      init.beforeDispatch();
      log.push(`POST ${requestPath}${init.credential ? ' +credential' : ''}`);
      bodies.push({ path: requestPath, body, ...(init.credential ? { credential: init.credential } : {}) });
      if (state.failure[requestPath]) throw state.failure[requestPath];
      const handler = handlers[requestPath] ?? assert.fail(`no route ${requestPath}`);
      return handler() as Record<string, unknown>;
    },
    async identityCard(purpose, nonce, beforeDispatch) {
      await state.before[`card:${purpose}`]?.();
      beforeDispatch();
      log.push(`card:${purpose}:${nonce}`);
      return 'card';
    },
    device: () => ({ id: 'device-1', name: 'Desk', platform: 'linux' }),
    sha256Hex: value => `sha(${value.slice(0, 8)})`,
    recoveryIntervalMs: 1_000,
    ...overrides,
  };
  const guest = createHostCrossRegionGuest(ports);
  return {
    guest, log, bodies, state, handlers,
    marker: () => fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) as { accounts: Record<string, string[]> } : null,
    scopeChanged: () => { for (const listener of listeners) listener(); },
    posts: () => log.filter(entry => entry.startsWith('POST ')),
  };
}

test('the cross-region guest core and its assembly are dormant: nothing in production loads them', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)) {
        let text = fs.readFileSync(file, 'utf8');
        if (['provider-share-session-hooks.ts', 'provider-share-local-domain.ts'].some(name => path.relative(src, file) === path.join('assembly', name))) {
          text = text.replace("import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';", '');
        }
        if ((text.includes('providerShareGuestCrossRegionCore') && !file.endsWith('provider-share-guest-cross-region.ts'))
          || (text.includes('provider-share-guest-cross-region') && !file.endsWith('provider-share-guest-cross-region-live.ts') && !file.endsWith('provider-share-guest-joint.ts'))
          || (text.includes('provider-share-guest-cross-region-live') && !file.endsWith('provider-share-guest-joint.ts'))
          || text.includes('provider-share-guest-joint')) importers.push(path.relative(src, file));
      }
    }
  };
  walk(src);
  assert.deepEqual(importers, [path.join('assembly', 'provider-share-host-sources.ts')]);
});

test('a cross-region request goes to the peer region with an identity card, keeps its token and marks the region', async t => {
  const f = fixture(t);
  const guards: string[] = [];
  const crossing = f.guest.requests(() => { guards.push('guard'); }, () => { guards.push('background'); });
  const sent = await crossing.sendRequest('cn', INVITATION);
  assert.equal(sent.state.status, 'pending');
  assert.equal(sent.requestToken, TOKEN);
  assert.deepEqual(f.log, ['card:share-request:sha(IIIIIIII)', 'POST /requests']);
  assert.deepEqual(f.bodies[0]?.body, { invitation: INVITATION, identityCard: 'card' });
  assert.deepEqual(f.marker()?.accounts, { ['a'.repeat(64)]: ['cn'] });
  assert.deepEqual(guards, ['guard', 'guard']);

  const status = await crossing.getRequest('cn', 'request-x', TOKEN);
  assert.equal(status.status, 'approved');
  await crossing.withdraw('cn', 'request-x', TOKEN);
  assert.deepEqual(f.bodies.slice(1).map(entry => [entry.path, entry.body]), [
    ['/requests/request-x', { requestToken: TOKEN }],
    ['/requests/request-x/withdraw', { requestToken: TOKEN }],
  ]);
  assert.deepEqual(guards, ['guard', 'guard', 'background', 'guard']);
});

test('the caller guard stops a request, withdrawal or departure before it is sent; a status poll only needs the scope', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  const refused = () => { throw createIpcError('PRECONDITION_FAILED', 'held'); };
  const crossing = f.guest.requests(refused);
  await assert.rejects(crossing.sendRequest('cn', INVITATION), code('PRECONDITION_FAILED'));
  await assert.rejects(crossing.withdraw('cn', 'request-x', TOKEN), code('PRECONDITION_FAILED'));
  await assert.rejects(crossing.leave(share.memberId, () => assert.fail('not left')), code('PRECONDITION_FAILED'));
  await assert.rejects(crossing.preview('cn', INVITATION), code('PRECONDITION_FAILED'));
  assert.deepEqual(f.posts(), ['POST /session']);
  assert.equal((await crossing.getRequest('cn', 'request-x', TOKEN)).status, 'approved');
  assert.equal(f.guest.received.received().length, 1, 'a refused departure keeps the share');
});

test('switching account or scope mid-request refuses before sending and writes no marker', async t => {
  const f = fixture(t);
  f.state.before['card:share-request'] = () => { f.state.account = 'b'.repeat(64); };
  await assert.rejects(f.guest.requests(() => {}).sendRequest('cn', INVITATION), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(f.posts(), []);
  assert.equal(f.marker(), null);

  const g = fixture(t);
  g.state.before['/requests'] = () => { g.state.epoch = 'e2'; };
  await assert.rejects(g.guest.requests(() => {}).sendRequest('cn', INVITATION), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(g.posts(), []);
  assert.equal(g.marker(), null);

  const h = fixture(t);
  h.state.account = null;
  await assert.rejects(h.guest.requests(() => {}).preview('cn', INVITATION), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(h.log, []);
});

test('an account switch after the peer accepted the request skips the marker but still reports the switch', async t => {
  const f = fixture(t);
  f.handlers['/requests'] = () => {
    f.state.account = 'b'.repeat(64);
    return { requestId: 'request-x', status: 'pending', pairingCode: '1234', expiresAt: '2030-01-01T00:10:00.000Z', requestToken: TOKEN };
  };
  await assert.rejects(f.guest.requests(() => {}).sendRequest('cn', INVITATION), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(f.posts(), ['POST /requests']);
  assert.equal(f.marker(), null);
});

test('a marker the writer may not touch does not fail an accepted request', async t => {
  const f = fixture(t);
  f.state.markerHeld = true;
  const sent = await f.guest.requests(() => {}).sendRequest('cn', INVITATION);
  assert.equal(sent.requestToken, TOKEN);
  assert.equal(f.marker(), null);
});

test('a preview that finds an existing membership re-reads the peer region and marks it before reporting', async t => {
  const f = fixture(t);
  f.state.failure['/preview'] = createIpcError('PROVIDER_SHARE_ALREADY_MEMBER', 'member');
  await assert.rejects(f.guest.requests(() => {}).preview('cn', INVITATION), code('PROVIDER_SHARE_ALREADY_MEMBER'));
  assert.deepEqual(f.posts(), ['POST /preview', 'POST /session']);
  assert.deepEqual(f.marker()?.accounts, { ['a'.repeat(64)]: ['cn'] });
  assert.deepEqual(f.guest.received.received().map(row => row.shareId), ['share-x']);
});

test('leaving a cross-region share uses the region credential, drops the share only after the peer confirms the list', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  const crossing = f.guest.requests(() => {});
  assert.equal(await crossing.leave('member-unknown', () => assert.fail('not ours')), false);
  let left = 0;
  f.state.failure['/session'] = new Error('temporarily unavailable');
  f.state.sessionFailure = new Error('temporarily unavailable');
  assert.equal(await crossing.leave(share.memberId, () => { left++; }), true);
  assert.equal(left, 1);
  assert.deepEqual(f.posts(), ['POST /session', `POST /received/${share.memberId}/leave +credential`, 'POST /session']);
  assert.equal(f.bodies[1]?.credential, CREDENTIAL);
  assert.deepEqual(f.guest.received.received().map(row => row.shareId), ['share-x'], 'a failed re-read keeps the row');
  assert.equal(f.guest.received.isShareListUnavailable('share-x'), true);
  assert.equal(f.guest.received.absenceConfirmed('cn', 'share-x'), false);
  f.state.sessionFailure = undefined;
  delete f.state.failure['/session'];
  await f.guest.received.refresh('cn');
  assert.deepEqual(f.guest.received.received(), []);
  assert.equal(f.guest.received.absenceConfirmed('cn', 'share-x'), true);
});

test('an expired or missing credential re-reads the region first and refuses to leave when it cannot reconnect', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  f.state.wall = Date.parse('2030-01-01T02:00:00.000Z');
  f.state.sessionFailure = new Error('temporarily unavailable');
  await assert.rejects(f.guest.requests(() => {}).leave(share.memberId, () => assert.fail('not left')), code('DEVICE_LINK_NOT_CONNECTED'));
  assert.deepEqual(f.posts(), ['POST /session', 'POST /session']);
  assert.deepEqual(f.guest.received.received().map(row => row.shareId), ['share-x']);

  f.state.sessionFailure = undefined;
  f.state.expiresAt = '2030-01-01T03:00:00.000Z';
  assert.equal(await f.guest.requests(() => {}).leave(share.memberId, () => {}), true);
  assert.deepEqual(f.posts().slice(2), ['POST /session', `POST /received/${share.memberId}/leave +credential`, 'POST /session']);
});

test('a scope change hides the old list and credential; a departure uses only the credential read under the new scope', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  f.state.epoch = 'e2';
  f.scopeChanged();
  assert.deepEqual(f.guest.received.received(), []);
  assert.equal(await f.guest.requests(() => {}).leave(share.memberId, () => assert.fail('not left')), false);
  assert.deepEqual(f.posts(), ['POST /session']);
  f.state.credential = 'D'.repeat(43);
  await f.guest.received.refresh('cn');
  assert.equal(await f.guest.requests(() => {}).leave(share.memberId, () => {}), true);
  assert.equal(f.bodies.find(entry => entry.path.endsWith('/leave'))?.credential, 'D'.repeat(43));
});

test('an authoritative denial clears the region and its credential; a network failure keeps both', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  f.state.sessionFailure = new Error('temporarily unavailable');
  await f.guest.received.refresh('cn');
  assert.deepEqual(f.guest.received.received().map(row => row.shareId), ['share-x']);
  assert.equal(await f.guest.guestCrossRegion.waitForReceived(), false);
  f.state.sessionFailure = Object.assign(new Error('forbidden'), { statusCode: 403 });
  f.state.mono += 5_000;
  await f.guest.received.refresh('cn');
  assert.deepEqual(f.guest.received.received(), []);
  f.state.sessionFailure = undefined;
  f.state.shares = [share];
  f.state.failure['/session'] = new Error('temporarily unavailable');
  await f.guest.received.refresh('cn');
  assert.equal(await f.guest.requests(() => {}).leave(share.memberId, () => {}), false, 'a cleared region is not left blindly');
});

test('directory recovery reads the peer region on demand at most once per interval and reuses a read in flight', async t => {
  const f = fixture(t);
  const cross = f.guest.guestCrossRegion;
  cross.ensureReceivedForFavorites(['global']);
  assert.deepEqual(f.posts(), []);
  cross.ensureReceivedForFavorites(['cn']);
  cross.ensureReceivedForFavorites(['cn']);
  await f.guest.received.refresh('cn');
  assert.deepEqual(f.posts(), ['POST /session']);
  cross.ensureReceivedForFavorites(['cn']);
  assert.deepEqual(f.posts(), ['POST /session'], 'a loaded region is not re-read for favourites');

  f.state.sessionFailure = new Error('temporarily unavailable');
  f.state.mono += 2_000;
  await f.guest.received.refresh('cn');
  assert.equal(cross.isShareListUnavailable('share-x'), true);
  assert.equal(cross.retryReceivedForShare('share-unknown'), undefined);
  await cross.retryReceivedForShare('share-x');
  assert.equal(cross.retryReceivedForShare('share-x'), undefined, 'a second retry inside the interval waits');
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(f.posts().length, 3);
  f.state.sessionFailure = undefined;
  f.state.mono += 1_000;
  assert.equal(await cross.waitForReceived(), true);
  assert.equal(await cross.waitForReceived(), true);
  assert.equal(f.posts().length, 4);
});

test('restoring a remote group marks and re-reads the peer region once, and skips shares it already has', async t => {
  const f = fixture(t);
  const cross = f.guest.guestCrossRegion;
  await cross.restoreReceivedForRemoteGroup([]);
  assert.deepEqual(f.posts(), []);
  const first = cross.restoreReceivedForRemoteGroup(['share-x']);
  assert.equal(cross.restoreReceivedForRemoteGroup(['share-x']), first);
  await first;
  assert.deepEqual(f.posts(), ['POST /session']);
  assert.deepEqual(f.marker()?.accounts, { ['a'.repeat(64)]: ['cn'] });
  await cross.restoreReceivedForRemoteGroup(['share-x']);
  await cross.restoreReceivedForRemoteGroup(['share-y']);
  assert.deepEqual(f.posts(), ['POST /session'], 'already present or inside the interval');
  f.state.mono += 1_000;
  await cross.restoreReceivedForRemoteGroup(['share-y']);
  assert.deepEqual(f.posts(), ['POST /session', 'POST /session']);
  f.state.account = null;
  f.state.mono += 1_000;
  await cross.restoreReceivedForRemoteGroup(['share-y']);
  assert.equal(await cross.waitForReceived(), false);
  assert.deepEqual(f.posts().length, 2);
});

test('a link is cross-region only when it names the peer service; an unknown peer endpoint is a region mismatch', async t => {
  const peerLink = parseProviderShareLink(buildProviderShareLink(INVITATION, PEER))!;
  const otherLink = parseProviderShareLink(buildProviderShareLink(INVITATION, 'https://other.fixture.invalid'))!;
  assert.equal(await fixture(t).guest.resolve(peerLink), 'cn');
  await assert.rejects(fixture(t).guest.resolve(otherLink), code('INVALID_PARAMS'));
  const broken = fixture(t, { peerBase: async () => { throw new Error('no manifest'); } });
  await assert.rejects(broken.guest.resolve(peerLink), code('REGION_MISMATCH'));
});

test('stopping drops the region view, the credential and the recovery throttle', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  f.guest.guestCrossRegion.stop();
  assert.deepEqual(f.guest.received.received(), []);
  assert.equal(await f.guest.requests(() => {}).leave(share.memberId, () => {}), false);
  await f.guest.guestCrossRegion.restoreReceivedForRemoteGroup(['share-x']);
  assert.deepEqual(f.posts(), ['POST /session', 'POST /session']);
});

test('guest recovery joins favourites, group and simultaneous waiters before considering the throttle', async t => {
  for (const origin of ['wait', 'group', 'favourite']) {
    const f = fixture(t);
    const cross = f.guest.guestCrossRegion;
    if (origin === 'group') void cross.restoreReceivedForRemoteGroup(['share-x']);
    if (origin === 'favourite') cross.ensureReceivedForFavorites(['cn']);
    assert.deepEqual(await Promise.all([cross.waitForReceived(), cross.waitForReceived()]), [true, true], origin);
    assert.deepEqual(f.posts(), ['POST /session']);
  }
});

test('guest recovery retries join the same pending read even inside the cooldown and recover after failure', async t => {
  const f = fixture(t);
  const cross = f.guest.guestCrossRegion;
  await f.guest.received.refresh('cn');
  f.state.sessionFailure = new Error('offline');
  await f.guest.received.refresh('cn');
  const first = cross.retryReceivedForShare('share-x');
  assert.ok(first);
  assert.equal(cross.retryReceivedForShare('share-x'), first);
  assert.equal(await cross.waitForReceived(), false);
  await first;
  assert.equal(cross.retryReceivedForShare('share-x'), undefined);
  assert.equal(f.posts().length, 3);
  f.state.sessionFailure = undefined;
  const explicit = f.guest.received.refresh('cn');
  const joined = cross.retryReceivedForShare('share-x');
  assert.ok(joined);
  assert.equal(cross.retryReceivedForShare('share-x'), joined);
  assert.equal(await cross.waitForReceived(), true);
  await joined;
  await explicit;
  assert.equal(f.posts().length, 4);
  f.state.sessionFailure = new Error('offline');
  const failing = f.guest.received.refresh('cn');
  assert.equal(await cross.waitForReceived(), false);
  await failing;
  f.state.sessionFailure = undefined;
  f.state.mono += 1000;
  const retry = cross.retryReceivedForShare('share-x');
  assert.ok(retry);
  assert.equal(await cross.waitForReceived(), true);
  assert.equal(f.posts().length, 6);
});

for (const change of ['account', 'epoch', 'rebuild', 'boundary', 'region']) {
  test('guest recovery isolates a pending group read across ' + change, async t => {
    let region: 'global' | 'cn' = 'cn';
    const f = fixture(t, { peerRegion: () => region, peerBase: async () => PEER });
    const cross = f.guest.guestCrossRegion;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state.before['/session'] = () => { entered.resolve(); return resume.promise; };
    const old = cross.restoreReceivedForRemoteGroup(['share-x']);
    const waiting = cross.waitForReceived();
    await entered.promise;
    delete f.state.before['/session'];
    if (change === 'account') f.state.account = 'b'.repeat(64);
    if (change === 'epoch') f.state.epoch = 'e2';
    if (change === 'rebuild') cross.stop();
    if (change === 'boundary') f.scopeChanged();
    if (change === 'region') region = 'global';
    f.state.shares = [crossRegionParityShare('share-new', region)];
    const fresh = cross.restoreReceivedForRemoteGroup(['share-new']);
    assert.notEqual(fresh, old);
    const ready = cross.waitForReceived();
    await fresh;
    resume.resolve();
    await old;
    assert.equal(await waiting, false);
    assert.equal(await ready, true);
    assert.deepEqual(cross.received().map(item => item.shareId), ['share-new']);
    assert.deepEqual(f.posts(), ['POST /session']);
  });
}

test('guest recovery waits for a fresh list after leave even when a read starts before acknowledgement', async t => {
  const f = fixture(t);
  await f.guest.received.refresh('cn');
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const route = '/received/' + share.memberId + '/leave';
  f.state.before[route] = () => { entered.resolve(); return resume.promise; };
  const left = Promise.withResolvers<void>();
  const leaving = f.guest.requests(() => {}).leave(share.memberId, left.resolve);
  await entered.promise;
  const waiting = f.guest.guestCrossRegion.waitForReceived();
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.state.before['/session'] = () => { reading.resolve(); return release.promise; };
  const stale = f.guest.received.refresh('cn');
  await reading.promise;
  delete f.state.before['/session'];
  f.handlers[route] = () => { f.state.shares = []; f.state.sessionFailure = new Error('offline'); return {}; };
  resume.resolve();
  await left.promise;
  release.resolve();
  await stale;
  assert.ok(await leaving);
  assert.equal(await waiting, false);
  assert.equal(f.guest.received.absenceConfirmed('cn', share.shareId), false);
  assert.equal(f.guest.received.isShareListUnavailable(share.shareId), true);
  f.state.sessionFailure = undefined;
  await f.guest.guestCrossRegion.retryReceivedForShare(share.shareId);
  assert.equal(f.guest.received.absenceConfirmed('cn', share.shareId), true);
  assert.equal(f.posts().filter(post => post.includes('/leave')).length, 1);
});

test('guest recovery joins the queued replacement after invalidation without returning the superseded read', async t => {
  const f = fixture(t);
  const cross = f.guest.guestCrossRegion;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.state.before['/session'] = () => { entered.resolve(); return resume.promise; };
  cross.ensureReceivedForFavorites(['cn']);
  await entered.promise;
  f.guest.received.invalidate('cn');
  delete f.state.before['/session'];
  const fresh = f.guest.received.refresh('cn');
  const waiting = cross.waitForReceived();
  resume.resolve();
  await fresh;
  assert.equal(await waiting, true);
  assert.deepEqual(f.posts(), ['POST /session']);
});

test('guest recovery drops confirmed rows at the writer boundary, joins explicit refresh inside cooldown and isolates handover', async t => {
  const f = fixture(t);
  const cross = f.guest.guestCrossRegion;
  assert.deepEqual(await Promise.all([cross.waitForReceived(), cross.waitForReceived()]), [true, true]);
  assert.equal(f.posts().length, 1);
  f.state.epoch = null;
  f.scopeChanged();
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(f.posts().length, 1);
  f.state.epoch = 'e2';
  f.state.sessionFailure = new Error('peer offline');
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(f.posts().length, 2);
  f.state.sessionFailure = undefined;
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(f.posts().length, 2);
  const explicit = f.guest.received.refresh('cn');
  assert.equal(await cross.waitForReceived(), true);
  await explicit;
  assert.equal(f.posts().length, 3);
  f.state.epoch = 'e3';
  f.scopeChanged();
  const staleWaiter = cross.waitForReceived();
  assert.equal(await staleWaiter, true);
  assert.equal(f.posts().length, 4);
  cross.stop();
  f.state.epoch = null;
  assert.equal(await cross.waitForReceived(), false);
  assert.equal(f.posts().length, 4);
});

test('recovery wait and share retry follow a queued replacement after an already-joined read or group recovery is invalidated', async t => {
  for (const kind of ['read', 'group'] as const) {
    const f = fixture(t);
    const cross = f.guest.guestCrossRegion;
    if (kind === 'read') {
      await f.guest.received.refresh('cn');
      f.state.sessionFailure = new Error('offline');
      await f.guest.received.refresh('cn');
      assert.equal(cross.isShareListUnavailable('share-x'), true);
      f.state.sessionFailure = undefined;
    }

    const entered1 = Promise.withResolvers<void>();
    const resume1 = Promise.withResolvers<void>();
    const entered2 = Promise.withResolvers<void>();
    const resume2 = Promise.withResolvers<void>();
    let call = 0;
    f.state.before['/session'] = () => {
      call += 1;
      if (call === 1) {
        entered1.resolve();
        return resume1.promise;
      }
      entered2.resolve();
      return resume2.promise;
    };

    const first = kind === 'read'
      ? f.guest.received.refresh('cn')
      : cross.restoreReceivedForRemoteGroup(['share-x']);
    await entered1.promise;

    const retry = kind === 'read' ? cross.retryReceivedForShare('share-x') : undefined;
    const waiting = cross.waitForReceived();
    let firstSettled = false;
    let waitSettled = false;
    let retrySettled = false;
    void first.then(() => { firstSettled = true; });
    void waiting.then(() => { waitSettled = true; });
    if (retry) void retry.then(() => { retrySettled = true; });

    f.guest.received.invalidate('cn');
    const replacement = f.guest.received.refresh('cn');
    resume1.resolve();
    if (kind === 'read') await first;
    await entered2.promise;
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(waitSettled, false, kind + ': waitForReceived must not settle before queued replacement');
    if (retry) assert.equal(retrySettled, false, 'retryReceivedForShare must not settle before queued replacement');
    if (kind === 'group') assert.equal(firstSettled, false, 'restoreReceivedForRemoteGroup must not settle before queued replacement');

    resume2.resolve();
    await replacement;
    await first;
    if (retry) await retry;
    assert.equal(await waiting, true, kind);
    assert.equal(cross.isShareListUnavailable('share-x'), false, kind);
  }
});

test('leave records its departure barrier before refreshing an expired credential and clears it on failure', async t => {
  for (const order of ['wait-first', 'leave-first'] as const) {
    const f = fixture(t);
    const cross = f.guest.guestCrossRegion;
    await f.guest.received.refresh('cn');

    f.state.wall = Date.parse('2030-01-01T02:00:00.000Z');
    f.state.expiresAt = '2030-01-01T03:00:00.000Z';
    const refreshEntered = Promise.withResolvers<void>();
    const refreshResume = Promise.withResolvers<void>();
    const leaveEntered = Promise.withResolvers<void>();
    const leaveResume = Promise.withResolvers<void>();
    const route = '/received/' + share.memberId + '/leave';
    f.state.before['/session'] = () => { refreshEntered.resolve(); return refreshResume.promise; };
    f.state.before[route] = () => { leaveEntered.resolve(); return leaveResume.promise; };

    let left = 0;
    let waiting: Promise<boolean>;
    let restoring: Promise<void>;
    let leaving: Promise<boolean>;
    if (order === 'wait-first') {
      f.guest.received.invalidate('cn');
      f.state.mono += 1_000;
      waiting = cross.waitForReceived();
      restoring = cross.restoreReceivedForRemoteGroup(['share-missing']);
      await refreshEntered.promise;
      leaving = f.guest.requests(() => {}).leave(share.memberId, () => { left += 1; });
    } else {
      leaving = f.guest.requests(() => {}).leave(share.memberId, () => { left += 1; });
      await refreshEntered.promise;
      waiting = cross.waitForReceived();
      restoring = cross.restoreReceivedForRemoteGroup(['share-missing']);
    }

    let waitSettled = false;
    let restoreSettled = false;
    void waiting.then(() => { waitSettled = true; });
    void restoring.then(() => { restoreSettled = true; });

    delete f.state.before['/session'];
    refreshResume.resolve();
    await leaveEntered.promise;
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(waitSettled, false, order + ': waitForReceived must not settle during leave credential refresh');
    assert.equal(restoreSettled, false, order + ': restoreReceivedForRemoteGroup must not settle during leave credential refresh');

    leaveResume.resolve();
    assert.equal(await leaving, true, order);
    assert.equal(left, 1, order);
    assert.equal(await waiting, true, order);
    await restoring;
    assert.deepEqual(cross.received(), [], order);
    assert.equal(f.guest.received.absenceConfirmed('cn', share.shareId), true, order);
  }

  const f2 = fixture(t);
  const cross2 = f2.guest.guestCrossRegion;
  await f2.guest.received.refresh('cn');
  f2.state.wall = Date.parse('2030-01-01T02:00:00.000Z');
  f2.state.sessionFailure = new Error('refresh offline');
  const failEntered = Promise.withResolvers<void>();
  const failResume = Promise.withResolvers<void>();
  f2.state.before['/session'] = () => { failEntered.resolve(); return failResume.promise; };

  const failingLeave = f2.guest.requests(() => {}).leave(share.memberId, () => {});
  await failEntered.promise;
  const waiter2 = cross2.waitForReceived();
  delete f2.state.before['/session'];
  failResume.resolve();
  await assert.rejects(failingLeave, code('DEVICE_LINK_NOT_CONNECTED'));
  assert.equal(await waiter2, false);

  f2.state.sessionFailure = undefined;
  f2.state.expiresAt = '2030-01-01T03:00:00.000Z';
  f2.state.mono += 1_000;
  assert.equal(await cross2.waitForReceived(), true);
});

test('readPeerList rejects mixed or all foreign-region rows without saving credential or clearing existing members, and recovers on next normal read', async t => {
  const BAD_CRED_1 = 'X'.repeat(43);
  const BAD_CRED_2 = 'Y'.repeat(43);
  const GOOD_CRED_2 = 'G'.repeat(43);
  const foreignRow = crossRegionParityShare('share-foreign', 'global');
  const secondCnRow = crossRegionParityShare('share-cn-2', 'cn');

  const f = fixture(t);
  f.state.shares = [share, foreignRow];
  f.state.credential = BAD_CRED_1;
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'failed');
  assert.deepEqual(f.guest.received.received(), []);
  assert.equal(f.marker(), null);

  f.state.shares = [share];
  f.state.credential = CREDENTIAL;
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'confirmed');
  assert.deepEqual(f.guest.received.received().map(item => item.shareId), ['share-x']);

  f.state.shares = [share, foreignRow];
  f.state.credential = BAD_CRED_1;
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'failed');
  assert.deepEqual(f.guest.received.received().map(item => item.shareId), ['share-x']);
  assert.equal(f.guest.received.isShareListUnavailable('share-x'), true);
  assert.equal(f.guest.received.absenceConfirmed('cn', 'share-x'), false);

  f.state.shares = [foreignRow];
  f.state.credential = BAD_CRED_2;
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'failed');
  assert.deepEqual(f.guest.received.received().map(item => item.shareId), ['share-x']);
  assert.equal(f.guest.received.isShareListUnavailable('share-x'), true);
  assert.equal(f.guest.received.absenceConfirmed('cn', 'share-x'), false);

  f.state.shares = [share, secondCnRow];
  f.state.credential = GOOD_CRED_2;
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'confirmed');
  assert.deepEqual(f.guest.received.received().map(item => item.shareId), ['share-x', 'share-cn-2']);
  assert.equal(f.guest.received.isShareListUnavailable('share-x'), false);

  const left = await f.guest.requests(() => {}).leave(share.memberId, () => {});
  assert.equal(left, true);
  const leaveCall = f.bodies.find(entry => entry.path.endsWith('/leave'));
  assert.equal(leaveCall?.credential, GOOD_CRED_2);

  const fExpired = fixture(t);
  await fExpired.guest.received.refresh('cn');
  fExpired.state.wall = Date.parse('2030-01-01T02:00:00.000Z');
  fExpired.state.shares = [share, foreignRow];
  fExpired.state.credential = BAD_CRED_1;
  fExpired.state.expiresAt = '2030-01-01T04:00:00.000Z';
  await fExpired.guest.received.refresh('cn');
  assert.equal(fExpired.guest.received.status('cn'), 'failed');
  await assert.rejects(fExpired.guest.requests(() => {}).leave(share.memberId, () => {}));
  assert.equal(fExpired.bodies.some(entry => entry.credential === BAD_CRED_1), false);
});

test('readPeerList clears superseded old credential once /session responds even if validation fails, while keeping it on network errors', async t => {
  const BAD_CRED = 'Z'.repeat(43);
  const FRESH_CRED = 'F'.repeat(43);
  const foreignRow = crossRegionParityShare('share-foreign', 'global');

  const f = fixture(t);
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'confirmed');

  f.state.shares = [share, foreignRow];
  f.state.credential = BAD_CRED;
  await f.guest.received.refresh('cn');
  assert.equal(f.guest.received.status('cn'), 'failed');

  f.state.shares = [share];
  f.state.credential = FRESH_CRED;
  const sessionsBeforeLeave = f.bodies.filter(entry => entry.path.endsWith('/session')).length;
  const left = await f.guest.requests(() => {}).leave(share.memberId, () => {});
  assert.equal(left, true);
  assert.ok(f.bodies.filter(entry => entry.path.endsWith('/session')).length > sessionsBeforeLeave);
  const leaveCall = f.bodies.find(entry => entry.path.endsWith('/leave'));
  assert.equal(leaveCall?.credential, FRESH_CRED);

  const fBadSecret = fixture(t);
  await fBadSecret.guest.received.refresh('cn');
  fBadSecret.state.credential = 'short';
  await fBadSecret.guest.received.refresh('cn');
  assert.equal(fBadSecret.guest.received.status('cn'), 'failed');
  fBadSecret.state.credential = FRESH_CRED;
  const leftBadSecret = await fBadSecret.guest.requests(() => {}).leave(share.memberId, () => {});
  assert.equal(leftBadSecret, true);
  assert.equal(fBadSecret.bodies.find(entry => entry.path.endsWith('/leave'))?.credential, FRESH_CRED);

  const fNet = fixture(t);
  await fNet.guest.received.refresh('cn');
  fNet.state.failure['/session'] = new Error('[DEVICE_LINK_NOT_CONNECTED] offline');
  await fNet.guest.received.refresh('cn');
  assert.equal(fNet.guest.received.status('cn'), 'failed');
  delete fNet.state.failure['/session'];
  const sessionsBeforeNetLeave = fNet.bodies.filter(entry => entry.path.endsWith('/session')).length;
  const leftNet = await fNet.guest.requests(() => {}).leave(share.memberId, () => {});
  assert.equal(leftNet, true);
  assert.equal(fNet.bodies.filter(entry => entry.path.endsWith('/session')).length, sessionsBeforeNetLeave + 1);
  assert.equal(fNet.bodies.find(entry => entry.path.endsWith('/leave'))?.credential, CREDENTIAL);
});
