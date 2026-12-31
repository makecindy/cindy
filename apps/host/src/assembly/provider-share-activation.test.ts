import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireHostAdmission, enterLegacyWriter } from '@cindy/maker-core/handover-gate';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_HOST_COMMAND as COMMAND, PROVIDER_SHARE_IPC } from '@cindy/maker-shared/provider-share-host-contract';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { crossRegionParityShare } from '../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { configureProviderShareGuestPrefs, isProviderShareCredentialConsentSkipped } from '../../../desktop/src/main/device-link/providerShareGuestPrefs.ts';
import { PROVIDER_SHARE_IPC as PUSH } from '../../../desktop/src/shared/providerShare.ts';
import { BEFORE_SWITCH, RECEIVED_CATALOGS, RELEASED, shareActivationFixture, SWITCHED_ON, type ShareActivationFixture } from '../test-support/provider-share-activation-fixture.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { CrossRegionPeer } from '../test-support/provider-share-cross-region-peer.ts';
import { until } from '../test-support/provider-share-relay.ts';
import type { ShareWindow } from '../test-support/provider-share-window.ts';
import { DEVICE, INSIGHTS, latch, LINK, PROVIDER, received, receivedIn, request, SAMPLE, shareEndpoint } from '../test-support/provider-share-world.ts';
import { createHostProviderShareActivation, type HostProviderShareActivationOwner } from './provider-share-activation.ts';
import { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.ts';

const refused = { code: 'PRECONDITION_FAILED' };
const NOT_READY = 'Provider sharing is not ready on this computer';
const run = (window: ShareWindow, action: string, change: Record<string, unknown> = {}) => window.send(COMMAND, [{ action, ...SAMPLE[action], ...change }]);
const untouchable = <T extends object>(label: string) => new Proxy({} as T, { get: (_target, key) => assert.fail(`${label}.${String(key)} was read`) });
async function turn() { for (let round = 0; round < 32; round++) await new Promise<void>(resolve => { setImmediate(resolve); }); }

function record(f: ShareActivationFixture) {
  const events: Array<{ channel?: string; ownerStamp?: { dataOwnerId: string | null; ownerGeneration: number } }> = [];
  f.hub.subscribe((event: (typeof events)[number]) => { events.push(event); });
  return events;
}

function effects(f: ShareActivationFixture) {
  return {
    files: f.files([f.profile]), posts: [...f.seen.posts], reads: f.seen.reads, pushes: [...f.seen.pushes], sequence: f.hub.currentSeq(),
    linked: f.relay.connected(DEVICE), peers: f.peer.opened.length, listeners: f.listeners(),
  };
}

function guestPrefsElsewhere(f: ShareActivationFixture) {
  const file = path.join(f.profile, 'elsewhere.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, shares: { [received.shareId]: { region: 'global', skipCredentialConsent: true } } }));
  configureProviderShareGuestPrefs({ resolvePath: () => file });
  assert.equal(isProviderShareCredentialConsentSkipped(received.shareId), true);
}

function ask(f: ShareActivationFixture, requestId: string) {
  f.state.requests = [...f.state.requests, { ...f.state.requests[0], requestId }];
}

const ownerFiles = (f: ShareActivationFixture) => Object.fromEntries(Object.entries(f.files([f.profile])).filter(([file]) => file.startsWith('owners')));

async function working(f: ShareActivationFixture, window: ShareWindow) {
  for (const action of ['received', 'set-visibility', 'set-credential-consent']) {
    const reply = await run(window, action);
    assert.equal(reply.ok, true, `${action} ${JSON.stringify(reply)}`);
  }
  assert.ok(f.activation.entry());
}

async function nothingLeft(f: ShareActivationFixture, idle: ReturnType<typeof effects>) {
  const before = effects(f);
  assert.deepEqual([before.listeners, before.linked, f.activation.entry(), f.activation.directory()!.active(), f.activation.directory()!.shareSession()],
    [idle.listeners, f.link.current !== null, null, false, null]);
  assert.equal(isProviderShareCredentialConsentSkipped(received.shareId), false);
  ask(f, `late-${f.state.requests.length}`);
  f.notify();
  await turn();
  assert.deepEqual(effects(f), before);
}

test('the contract that ships declares both share channels, and sharing is refused instead of half opened until the provider group owner is up', async t => {
  const f = await shareActivationFixture(t, { evidence: null });
  f.control.group = null;
  assert.deepEqual(PROVIDER_SHARE_IPC.filter(entry => !HOST_IPC_ENTRIES.some(item => item.channel === entry.channel)), []);
  const before = effects(f);
  assert.deepEqual(f.activation.decide(), { state: 'refused', reason: 'group-not-switched' });
  await assert.rejects(f.activation.open(untouchable<HostProviderShareActivationOwner>('owner')), { ...refused, message: /group-not-switched/ });
  assert.equal(f.activation.entry(), null);
  assert.deepEqual(effects(f), before);
});

test('with a contract from before the switch, opening share activation reads nothing, writes nothing and starts nothing', async t => {
  const f = await shareActivationFixture(t, { evidence: BEFORE_SWITCH });
  guestPrefsElsewhere(f);
  Object.defineProperty(f.control, 'admission', { get: () => assert.fail('the admission was read') });
  const before = effects(f);
  assert.equal(await f.activation.open(f.ownerSources()), null);
  assert.equal(await f.activation.open(untouchable<HostProviderShareActivationOwner>('owner')), null);
  assert.deepEqual([f.activation.decide(), f.activation.directory(), f.activation.entry()], [{ state: 'off' }, null, null]);
  await f.activation.retire();
  await f.activation.close();
  f.notify();
  await turn();
  assert.deepEqual(effects(f), before);
  assert.equal(isProviderShareCredentialConsentSkipped(received.shareId), true);
});

test('activation refuses with no side effects until the old desktop writer is known to be gone, then starts normally', async context => {
  const t = lifoCleanup(context);
  const f = await shareActivationFixture(context);
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'share-legacy-writer-'));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  const gate = { async verifyRetirement() {}, async fenceDatabases() {} };
  const legacy = enterLegacyWriter(shared);
  t.after(() => legacy.release());
  await assert.rejects(acquireHostAdmission(shared, gate, true));
  const beside = await acquireHostAdmission(shared, gate);
  t.after(() => beside.release());
  assert.equal(beside.admission, null);

  guestPrefsElsewhere(f);
  const [command, roster] = PROVIDER_SHARE_IPC;
  const gone = { profile: f.exclusive.profile, assertCurrent() { throw new Error('HANDOVER_UNVERIFIED'); } };
  const cases = [
    ['contract-incomplete', { entries: [command] }, f.exclusive], ['contract-incomplete', { entries: [roster] }, f.exclusive],
    ['group-not-switched', { entries: PROVIDER_SHARE_IPC }, f.exclusive],
    ['release-unverified', { release: () => null }, f.exclusive], ['release-unverified', { release: () => ({ ...RELEASED, version: '0.0.0' }) }, f.exclusive],
    ['release-unverified', { release: () => { throw new Error('unreadable'); } }, f.exclusive],
    ['desktop-not-retired', {}, beside.admission], ['desktop-not-retired', {}, gone], ['desktop-not-retired', {}, { ...f.exclusive, profile: shared }],
  ] as const;
  const before = effects(f);
  for (const [reason, evidence, admission] of cases) {
    f.control.admission = admission;
    const activation = createHostProviderShareActivation(f.sources, { ...SWITCHED_ON, ...evidence });
    assert.deepEqual(activation.decide(), { state: 'refused', reason });
    await assert.rejects(activation.open(untouchable<HostProviderShareActivationOwner>('owner')), { ...refused, message: new RegExp(reason) });
    assert.equal(activation.entry(), null);
    await activation.close();
  }
  f.control.admission = f.exclusive;
  f.control.group = null;
  assert.deepEqual(f.activation.decide(), { state: 'refused', reason: 'group-not-switched' });
  await assert.rejects(f.activation.open(untouchable<HostProviderShareActivationOwner>('owner')), { ...refused, message: /group-not-switched/ });
  f.control.group = {};
  f.hold();
  const during = effects(f);
  await assert.rejects(f.activation.open(f.ownerSources()), { ...refused, message: /desktop-not-retired/ });
  f.release();
  assert.deepEqual([effects(f), during], [before, before]);
  assert.equal(isProviderShareCredentialConsentSkipped(received.shareId), true);

  await f.start();
  await working(f, await f.openWindow());
});

test('one entry starts the whole domain: windows, saved choices, host events, the received directory and the shared computer all work', async t => {
  const f = await shareActivationFixture(t);
  const events = record(f);
  const window = await f.openWindow();
  const prepared = await f.open();
  assert.deepEqual([(await run(window, 'received')).message, f.activation.entry()], [NOT_READY, null]);
  const opened = await prepared.start();
  assert.equal(opened.reconciled, true);
  assert.equal(await prepared.start(), opened);
  await working(f, window);
  const root = path.dirname(Object.keys(f.files())[0]);
  assert.deepEqual(Object.keys(f.files()), ['provider-share-guest-prefs.json', 'provider-share-visibility.json'].map(name => path.join(root, name)));
  assert.equal(isProviderShareCredentialConsentSkipped(received.shareId), true);

  if (f.trusted) {
    const insights = await run(window, 'insights');
    assert.equal(insights.ok, true, JSON.stringify(insights));
    assert.equal(f.peer.opened.length, 1);
    const directory = await window.send(RECEIVED_CATALOGS, [{ includeCatalog: true }]);
    assert.deepEqual([directory.ok, (directory.result as { shares: { shareId: string }[] }).shares.map(share => share.shareId)],
      [true, [received.shareId]], JSON.stringify(directory));
  }

  events.length = 0;
  ask(f, 'request-new');
  await prepared.shares.current()!.refresh();
  assert.deepEqual(events.filter(event => event.channel === PUSH.REQUESTED).map(event => event.ownerStamp), [getActiveDataOwnerPushStamp()]);
});

test('requests on shares managed elsewhere, Fast policy notices and shares of the other region all run through the one entry and end with it', async t => {
  const f = await shareActivationFixture(t);
  const group = {}, clients: CrossRegionPeer[] = [];
  let told = 0;
  const events = record(f);
  const elsewhere = { ...crossRegionParityShare('share-cross', 'cn'), providerId: PROVIDER } as typeof received;
  f.state.cross = [elsewhere];
  const watch = { hostDeviceId: 'managed-desk', providerId: PROVIDER, linkId: LINK, until: Date.now() + 5 * 60_000 };
  const windows = ownerScopedUserDataPath('provider-share-approval-windows.json');
  fs.mkdirSync(path.dirname(windows), { recursive: true });
  fs.writeFileSync(windows, JSON.stringify({ version: 1, quietUntil: {}, watches: [watch] }));
  const { domain } = f.ownerSources();
  const region = (realm: 'cn' | 'global') => ({ authApiBaseUrl: `https://account.${realm}.invalid`, deviceLinkApiBaseUrl: shareEndpoint(realm) });
  const opened = await f.start({ domain: {
    ...domain,
    remoteManage: () => ({ captureConnection: () => () => {} }),
    groupOwner: () => ({ identity: group, async notifyFastPolicyChanged() { told++; } }),
    deviceLink() {
      const link = domain.deviceLink();
      return link && { ...link, async invokeRemote(_deviceId, _channel, _args, options) {
        options?.preSend?.();
        const shares = [{ shareId: 'share-managed', providerId: PROVIDER, providerLabel: 'Anthropic', requests: [{ ...request('request-managed'), linkId: LINK }] }];
        return { ok: true, result: { result: { ready: true, shares }, respondedAt: Date.now() } };
      } };
    },
    crossRegion: input => createHostProviderShareGuestCrossRegionLive({
      ...input, authRealm: () => 'global', userId: () => f.owner, device: () => ({ id: DEVICE, name: 'Desk', platform: 'darwin' }), changed() {}, appVersion: () => '1.0.0',
      endpoints: region,
      createClient() {
        const client = new CrossRegionPeer(async () => ({ ok: true, result: INSIGHTS }));
        clients.push(client);
        return client;
      },
    }),
  } });
  const window = await f.openWindow();
  const watched = async () => ((await run(window, 'owned')).result as { watchedRequests: Array<{ request: { requestId: string } }> }).watchedRequests.map(row => row.request.requestId);

  opened.remoteManage.onApprovalWatchRegistered({ ...watch, readShares: () => assert.fail('the captured reader must not be used') });
  await opened.shares.current()!.refresh();
  await turn();
  assert.deepEqual(await watched(), ['request-managed']);
  assert.equal(events.filter(event => event.channel === PUSH.REQUESTED && JSON.stringify(event).includes('request-managed')).length, 1);

  assert.equal((await run(window, 'set-fast-policy')).ok, true);
  assert.equal(told, 1);

  await opened.crossRegion()!.live.refresh('cn');
  const insights = await run(window, 'insights', { shareId: elsewhere.shareId });
  assert.deepEqual([insights.ok, f.peer.opened.length, clients.map(client => client.status)], [true, 0, ['online']], JSON.stringify(insights));

  await f.activation.retire();
  assert.deepEqual([opened.crossRegion(), opened.session(), clients.map(client => client.status)], [null, null, ['stopped']]);
  const quiet = events.length;
  opened.remoteManage.onApprovalWatchRegistered({ ...watch, linkId: 'b'.repeat(64), readShares: () => assert.fail('nothing is read after the stop') });
  f.notify();
  await turn();
  assert.deepEqual([events.length, told], [quiet, 1]);
});

const broken = (step: string): never => { throw new Error(`${step} broke`); };
const FAILURES: Array<[string, (f: ShareActivationFixture) => HostProviderShareActivationOwner, RegExp, boolean?]> = [
  ['the account watch', f => { const owner = f.ownerSources();
    return { ...owner, domain: { ...owner.domain, lifecycle: { ...owner.domain.lifecycle, onBoundary: () => broken('watch') } } }; }, /watch broke/],
  ['the local domain', f => { const owner = f.ownerSources();
    return { ...owner, domain: Object.defineProperty({ ...owner.domain }, 'crossRegion', { enumerable: true, get: () => broken('domain') }) }; }, /domain broke/],
  ['the share service', f => { const owner = f.ownerSources(), { lifecycle } = owner.domain;
    return { ...owner, domain: { ...owner.domain, lifecycle: { ...lifecycle, owned: { ...lifecycle.owned, selfDeviceId: () => null } } } }; }, /Share service unavailable/],
  ['the owner composition', f => ({ ...f.ownerSources(), compose(wire) { wire(); return broken('compose'); } }), /compose broke/],
  ['the received directory', f => Object.defineProperty(f.ownerSources(), 'directoryLink', { get: () => broken('directoryLink') }), /directoryLink broke/],
  ['the window entry', f => Object.defineProperty(f.ownerSources(), 'entry', { get: () => broken('entry') }), /entry broke/, true],
  ['the first read', f => ({ ...f.ownerSources(), compose(wire) {
    const service = wire();
    return { ...service, async start() { assert.equal(await service.start(), true); return broken('start'); } };
  } }), /start broke/, true],
];

for (const [step, sources, error, linked = false] of FAILURES) {
  test(`a failure at ${step} leaves no sharing running, spares the device link, and the next start works`, async t => {
    const f = await shareActivationFixture(t);
    const idle = effects(f);
    await assert.rejects(f.openOwner(sources(f)).then(prepared => prepared.start()), error);
    assert.deepEqual([f.files(), f.seen.posts, f.link.current !== null], [{}, [], linked]);
    await nothingLeft(f, idle);
    const events = record(f);
    await f.start();
    await working(f, await f.openWindow());
    const requested = events.filter(event => event.channel === PUSH.REQUESTED).length;
    assert.equal(requested, f.state.requests.length);
  });
}

test('parts stop in the agreed order: channels, directory, device link, share service, and choices the guest saved stay readable for ordinary tasks', async t => {
  const f = await shareActivationFixture(t);
  const trace: string[] = [];
  const skipped = () => isProviderShareCredentialConsentSkipped(received.shareId);
  await f.start({
    async stopLink() {
      trace.push('link');
      assert.deepEqual([f.activation.entry(), f.activation.directory()!.active(), f.activation.directory()!.shareSession(), skipped()], [null, false, null, true]);
      await f.stopLink();
    },
    compose(wire) {
      const service = wire();
      return { ...service, async close() {
        trace.push('service');
        assert.deepEqual([f.link.current, skipped()], [null, true]);
        await service.close();
        assert.equal(service.current(), undefined);
      } };
    },
  });
  await working(f, await f.openWindow());
  await f.activation.retire();
  assert.deepEqual([trace, skipped()], [['link', 'service'], true]);
});

test('a hold refuses writes and stays silent, and the same instance and window carry on after it', async t => {
  const f = await shareActivationFixture(t);
  const window = await f.openWindow();
  const opened = await f.start();
  await working(f, window);
  const service = opened.shares.current();
  const gate = latch();
  f.state.beforePost = gate.pass;
  const inflight = run(window, 'create-link');
  await gate.reached;
  f.state.beforePost = async () => {};
  f.hold();
  gate.release();
  assert.equal((await inflight).ok, false);
  await turn();
  const before = effects(f);
  ask(f, 'request-hold');
  f.notify();
  for (const action of ['set-visibility', 'set-credential-consent', 'set-member-note', 'approve']) assert.equal((await run(window, action)).ok, false, action);
  await turn();
  assert.deepEqual(effects(f), before);

  const events = record(f);
  f.release();
  assert.equal(await opened.shares.current()!.settled(), true);
  assert.equal(opened.shares.current(), service);
  await working(f, window);
  assert.equal(events.filter(event => event.channel === PUSH.REQUESTED).length, 1);
  assert.equal((await run(window, 'set-member-note')).ok, true);
});

test('switching accounts cuts the old instance off before anyone is told, and switching back starts cleanly with that account’s own choices', async t => {
  const f = await shareActivationFixture(t);
  const first = await f.start();
  const firstWindow = await f.openWindow();
  await working(f, firstWindow);
  const saved = ownerFiles(f);
  const events = record(f);
  const stale = first.events.reshare;
  const gate = latch();
  f.state.beforePost = gate.pass;
  const inflight = run(firstWindow, 'create-link');
  await gate.reached;
  f.state.beforePost = async () => {};

  f.changeAccount('share-activation-second');
  assert.deepEqual([f.activation.entry(), f.activation.directory()!.active(), first.shareSession()], [null, false, null]);
  await f.enter('share-activation-second');
  gate.release();
  assert.equal((await inflight).ok, false);
  await f.activation.retire();
  assert.equal(stale.changed(), false);
  assert.deepEqual([ownerFiles(f), f.files(), events], [saved, {}, []]);

  await f.start();
  const secondWindow = await f.openWindow();
  assert.deepEqual((await run(secondWindow, 'get-credential-consent')).result, { skip: false });
  await working(f, secondWindow);
  assert.equal((await run(firstWindow, 'set-visibility')).ok, false);
  const second = getActiveDataOwnerPushStamp();
  assert.ok(events.length > 0 && events.every(event => event.ownerStamp?.dataOwnerId === second.dataOwnerId && event.ownerStamp.ownerGeneration === second.ownerGeneration));
  for (const [file, content] of Object.entries(saved)) assert.equal(ownerFiles(f)[file], content, file);

  await f.enter(f.owner);
  await f.start();
  const back = await f.openWindow();
  assert.deepEqual((await run(back, 'get-credential-consent')).result, { skip: true });
  assert.equal(((await run(back, 'set-visibility')).result as { revision: number }).revision, 2);
});

test('switching region under the same account also ends the old instance, and the new region starts on its own', async t => {
  const f = await shareActivationFixture(t);
  const opened = await f.start();
  const old = await f.openWindow();
  await working(f, old);
  const gate = latch();
  t.after(gate.release);
  f.state.beforePeerReply = gate.pass;
  let ended = !f.trusted;
  const reading = f.trusted ? old.send(RECEIVED_CATALOGS, [{ includeCatalog: true }]) : null;
  void reading?.then(reply => { ended = !reply.ok; });
  if (reading) await gate.reached;
  f.state.realm = 'cn';
  assert.deepEqual([f.activation.entry(), f.activation.directory()!.active()], [null, false]);
  const events = record(f);
  const before = f.files();
  f.notify();
  await opened.retire();
  await until(() => ended, 'the read to be refused without waiting for the other computer', 5_000);
  assert.deepEqual([f.files(), events, f.link.current?.relay.online()], [before, [], true]);
  f.state.beforePeerReply = async () => {};
  gate.release();

  await f.enter(f.owner, 'cn');
  await f.start();
  const window = await f.openWindow();
  assert.deepEqual(((await run(window, 'received')).result as { owner: { region: string } }[]).map(share => share.owner.region), [receivedIn('cn').owner.region]);
  await working(f, window);
  assert.equal(f.activation.directory()!.activeRealm(), 'cn');
});

test('closing is final and safe to repeat, even while the first read is still running', async t => {
  const f = await shareActivationFixture(t);
  const idle = effects(f);
  let stops = 0;
  const change = { stopLink() { stops++; return f.stopLink(); } };
  const gate = latch();
  f.state.beforeRoster = gate.pass;
  const starting = f.start(change);
  await gate.reached;
  const closing = f.activation.close();
  assert.equal(f.activation.close(), closing);
  gate.release();
  await assert.rejects(starting, refused);
  await Promise.all([closing, f.activation.close(), f.activation.retire(), f.activation.lifecycle.retire()]);
  assert.equal(stops, 1);
  await until(() => !f.relay.connected(DEVICE), 'the device link to disconnect');
  await nothingLeft(f, idle);
  await assert.rejects(f.activation.open(f.ownerSources()), refused);
  assert.deepEqual(f.files(), {});
});

test('the share activation is loaded only by the cutover and its sources, and it alone loads the parts it starts', () => {
  const root = path.join(import.meta.dirname, '..');
  const users = (pattern: RegExp) => fs.readdirSync(root, { recursive: true }).map(String)
    .filter(file => /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') && file !== 'desktop-module-setters.ts' && pattern.test(fs.readFileSync(path.join(root, file), 'utf8'))).sort();
  const own = [path.join('agent', 'wave4', 'providerShareActivationCore.ts'), path.join('assembly', 'provider-share-activation.ts')];
  const beside = ['provider-share-cutover-execution.ts', 'provider-share-cutover.ts', 'provider-share-host-sources.ts', 'provider-share-startup.ts'].map(file => path.join('assembly', file));
  assert.deepEqual(users(/provider-share-activation|providerShareActivationCore|createHostProviderShareActivation/), [...own.slice(1), ...beside]);
  assert.deepEqual(users(/createShareActivation\b/), own);
  for (const factory of ['wireHostShares', 'createHostProviderShareLocalDomain', 'createHostProviderShareEntry', 'createHostProviderShareDirectory']) {
    assert.deepEqual(users(new RegExp(`^import \\{[^}]*\\b${factory}\\b[^}]*\\} from`, 'm')), own.slice(1), factory);
  }
});
