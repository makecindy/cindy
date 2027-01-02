import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer, type ProviderShareApi } from '@cindy/device-link';
import { createProviderShareAliasApi } from '../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createProviderShareAvailabilityGate } from '../agent/wave4/providerShareAvailabilityGateCore.js';
import { LINKED_SHARES_LIMITS, type LinkedSharesVault } from '../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import type { ShareOwnerHandle } from '../agent/wave4/providerShareLifecycleCore.js';
import { hostProviderShareOwnerRuntime } from '../agent/wave4/providerShareOwnerWriteHostCore.js';
import { createProviderShareOwnerWriteLocal } from '../agent/wave4/providerShareOwnerWriteLocalCore.js';
import type { DocumentRegistration } from './request-document.js';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import type { ShareVaultEpoch } from '../agent/wave4/providerShareVaultCore.js';
import type { ShareVaultRoster } from '../agent/wave4/providerShareVaultLinkedCore.js';
import type { ShareMemberEffects } from '../agent/wave4/providerShareMembershipCore.js';
import { createShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import { linkedSharesFile } from './provider-share-linked-host.js';
import { createHostShareVault, type HostShareVaultSources } from './provider-share-vault.js';
import { createHostShareWriter } from './provider-share-writer.js';

const check = () => {};
const base = 'https://relay.example';
const owner = 'owner-a', device = 'owner-device';
const root = generateIdentity('network');
const share = 'share-a', member = 'member-a';
const controller = providerShareGuestPeer(share, member, 'guest-device');
const other = providerShareGuestPeer(share, 'member-b', 'guest-device');
const remove = '/api/device-link/provider-shares/linked/' + share + '/remove';
const wait = LINKED_SHARES_LIMITS.unlinkRetryMs;
const keys = (id: string) => {
  const identity = generateIdentity(id);
  return { version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey };
};
const first = keys('guest-a'), second = keys('guest-b');

function gate() {
  let resume!: () => void;
  const ready = new Promise<void>(resolve => { resume = resolve; });
  return { resume, ready };
}

function fixture(t: TestContext, account = owner, existing?: string) {
  const profile = existing ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'linked-share-vault-')));
  if (!existing) t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const file = linkedSharesFile(profile, account);
  const lease = { profile, assertCurrent: check };
  const life = new AbortController();
  const state = {
    loaded: true, complete: true, paused: false, cleanup: false, failPublication: false, joined: '2026-12-01',
    now: 1000, fail: 0, support: true, held: false, policy: 0, permitted: true, authenticated: true,
    admission: true, ownerGeneration: 1, failedRetries: 0, close: 0, ready: true,
    onEncrypt: check, onCommit: check, onGet: check, onRequest: async (_path: string) => {},
    beforeSend: check, key: 'key-a', cipherWrites: 0,
  };
  const codec = {
    encrypt(plain: string) {
      state.onEncrypt();
      if (state.fail > 0) { state.fail--; throw new Error('codec disabled'); }
      state.cipherWrites++;
      return state.key + ':' + Buffer.from(plain).toString('base64');
    },
    decrypt(cipher: string) {
      if (!cipher.startsWith(state.key + ':')) throw new Error('unreadable');
      return Buffer.from(cipher.slice(state.key.length + 1), 'base64').toString();
    },
  };
  const owned = (...ids: string[]) => new Map([[share, new Set(ids)]]);
  const epoch = { owner: account, ownerGeneration: state.ownerGeneration, device, codec, signal: life.signal };
  const current = {
    epoch: epoch as ShareVaultEpoch | null,
    roster: null as ShareVaultRoster | null,
  };
  const deleted: string[] = [], calls: string[] = [], invalidations: string[][] = [];
  const requests: Array<() => void> = [];
  const grants = [
    { id: 'grant:a', kind: 'provider-share', resourceId: share, scope: { memberId: member }, guestDeviceId: 'guest-device' },
    { id: 'grant:b', kind: 'provider-share', resourceId: share, scope: { memberId: 'member-b' }, guestDeviceId: 'guest-device' },
  ];
  const api = {
    base, certificate: { networkId: 'account:owner', deviceId: device, signature: 'sig' },
    identity: { deviceId: device }, rootPublicKey: root.signingKey,
    async request(method: string, path: string) {
      if (method === 'GET' && path === '/grants') { state.onGet(); return { grants }; }
      if (method === 'DELETE') { deleted.push(path); return {}; }
      throw new Error('unexpected grant request');
    },
  } as unknown as AgentNetClient;
  const admission = { profile, assertCurrent() { if (!state.admission) throw new Error('lost profile'); } };
  const authority = createShareWriteAuthority({
    lease: () => lease, leaseProfile: () => profile, shareScope: () => 'owner-scope',
    deliveryScope: () => 'delivery', ownerStamp: () => ({ dataOwnerId: account, ownerGeneration: state.ownerGeneration }),
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => false,
    holdGeneration: () => 1, policyGeneration: () => state.policy, isProfileHeld: () => state.held,
  });
  const writer = createHostShareWriter({ authority, admission: () => admission, userDataDir: profile });
  const timers: Array<{ at: number; cancelled: boolean; run(): Promise<void> }> = [];
  const roster = (data: Map<string, Set<string>>, verify = check) => {
    current.roster = {
      epoch, check: verify,
      complete: () => !state.loaded || !state.complete ? null : [...data].map(([shareId, ids]) => ({
        shareId, hostDeviceId: device,
        members: [...ids].map(memberId => ({
          memberId, joinedAt: state.joined, status: state.paused && memberId === member ? 'paused' : 'active',
        })),
      })),
      guestAccess: peer => state.cleanup ? { denied: 'member-cleanup-pending' }
        : { access: { shareId: share, memberId: peer === controller ? member : 'member-b', providerId: 'provider' } },
    };
    return data;
  };
  roster(owned(member, 'member-b'));
  const sources: HostShareVaultSources = {
    linkedSharesFile,
    profileAdmission: () => admission,
    writer, profile, current: () => current.epoch,
    routes: {
      captureRead() {
        const policy = state.policy;
        return () => { if (policy !== state.policy || !state.authenticated) throw new Error('boundary'); };
      },
      network: {
        service: () => null, encryptedActive: () => false, allowLegacy: () => false, member: () => null,
        realm: 'global', serverRoot: base, app: 'cindy', displayName: () => null,
        fetch: async () => { throw new Error('no transport'); },
        createWebSocket: () => { throw new Error('no socket'); },
        identityCard: async () => { throw new Error('no identity card'); },
      },
      legacy() { throw new Error('no legacy'); },
      extras: { failed(error) { throw error; }, identityCard: async () => 'fake' },
    },
    linked: {
      createLinked: inputs => createProviderShareLinkedHost({
        ...inputs,
        vault(scope) {
          const disk = inputs.vault(scope);
          return {
            ...disk,
            write(cipher, verify) {
              if (state.failPublication) throw new Error('write failed');
              disk.write(cipher, verify);
            },
          };
        },
      }),
      member: () => state.ready ? api : null,
      official: () => base, realm: () => 'global', supportsLinked: () => state.support,
      now: () => state.now, roster: () => current.roster,
      schedule(at, run) {
        const item = { at, run, cancelled: false };
        timers.push(item);
        return () => { item.cancelled = true; };
      },
      retryFailed() { state.failedRetries++; },
      authorizeGuest(peer) {
        const verify = () => {
          if (!state.permitted || (peer !== controller && peer !== other)) throw new Error('guest denied');
        };
        return { check: verify, receipt: verify };
      },
      executors: {
        invalidate(id, subject, guest) {
          invalidations.push([id, subject ?? '*', guest ?? '*']);
          state.onCommit();
        },
      },
      business: (_route, client, _seed, current) => ({
        async request(path) {
          assert.equal(client, api);
          requests.push(current);
          state.beforeSend();
          current();
          calls.push(path);
          await state.onRequest(path);
          return {};
        },
        close() { state.close++; },
      }),
    },
  };
  let vault = createHostShareVault(sources);
  t.after(() => vault.retire());
  const link = (peer = controller, input = first) => vault.link(peer, input, check);
  const reconcile = (data: Map<string, Set<string>> = new Map()) => vault.reconcileLinked(roster(data), check);
  const restart = () => { vault.retire(); vault = createHostShareVault(sources); };
  const cipher = () => fs.readFileSync(file, 'utf8');
  const saved = () => JSON.parse(codec.decrypt(cipher())) as LinkedSharesVault;
  const tick = async (timer = timers.at(-1)!) => {
    assert.ok(timer);
    state.now = timer.at;
    await timer.run();
  };
  const arm = async () => {
    assert.ok('route' in await link());
    state.onRequest = async () => { throw new Error('offline'); };
    await reconcile();
    state.onRequest = async () => {};
    assert.equal(saved().hosted[0].pendingUnlink, true);
    assert.equal(timers.length, 1);
    return timers[0];
  };
  const effects: Pick<ShareMemberEffects, 'reconcileLinked'> = { reconcileLinked: vault.reconcileLinked };
  const admit = (input = first) => vault.admission({
    id: 'req', kind: 'provider-share', resourceId: share, networkId: api.certificate.networkId, hostDeviceId: device,
    scope: { memberId: member, guestSubject: 'guest', memberVersion: 1 }, guestDeviceId: 'guest-device',
    guestSigningKey: input.signingKey, guestTransportKey: input.transportKey, requestedAt: 1, expiresAt: 5000,
  } satisfies DelegationRequest, check);
  return { admit, profile, sources, epoch, life, writer, current, api, owned, roster, deleted, calls, requests, invalidations, timers,
    state, file, link, restart, cipher, saved, tick, arm, reconcile, effects, get vault() { return vault; } };
}

test('guest registration and key replacement preserve the linked seed across restart and invalidate old proofs', async t => {
  const f = fixture(t);
  assert.ok('route' in await f.link());
  const old = f.saved();
  assert.equal(old.hosted[0].guests[0].signingKey, first.signingKey);
  await f.link(other);
  f.restart();
  await f.link(controller, second);
  const saved = f.saved();
  assert.equal(saved.seed, old.seed);
  assert.equal(saved.hosted[0].guests.length, 2);
  assert.equal(saved.hosted[0].guests.find(g => g.memberId === member)?.transportKey, second.transportKey);
  assert.deepEqual(f.invalidations.at(-1), [share, member, 'guest-device']);
  assert.equal(f.state.close, 3);
  assert.throws(f.requests[0]);
});

test('the linked lane preserves both simultaneous registrations', async t => {
  const f = fixture(t);
  const entered = gate(), resume = gate();
  f.state.onRequest = async () => { entered.resume(); await resume.ready; };
  const a = f.link();
  await entered.ready;
  const b = f.link(other, second);
  assert.equal(f.calls.length, 1);
  resume.resume();
  await Promise.all([a, b]);
  assert.deepEqual(f.saved().hosted[0].guests.map(row => row.memberId).sort(), [member, 'member-b']);
  assert.equal(f.writer.state().writers, 0);
});

test('revocation overtakes a delayed registration and a queued registration for the same peer', async t => {
  const f = fixture(t);
  const entered = gate(), resume = gate();
  f.state.onRequest = async () => { entered.resume(); await resume.ready; };
  const firstLink = f.link();
  await entered.ready;
  const secondLink = f.link(controller, second);
  const revoke = f.vault.revokeGuests(peer => peer === controller, check);
  resume.resume();
  await Promise.all([assert.rejects(firstLink), assert.rejects(secondLink), revoke]);
  assert.equal(f.calls.length, 1);
  assert.equal(fs.existsSync(f.file), false);
});

test('only the revoked guest loses its local key and matching grant', async t => {
  const f = fixture(t);
  await f.link();
  await f.link(other);
  await f.vault.revokeGuests(peer => peer === controller, check);
  assert.deepEqual(f.deleted, ['/grants/grant%3Aa']);
  assert.deepEqual(f.saved().hosted[0].guests.map(row => row.memberId), ['member-b']);
  assert.deepEqual(f.invalidations.at(-1), [share, member, 'guest-device']);
  assert.equal(f.timers.length, 0);
});

test('the membership effect removes missing members without unlinking a still owned share', async t => {
  const f = fixture(t);
  await f.link();
  await f.link(other);
  const members = f.owned('member-b');
  f.roster(members);
  await f.effects.reconcileLinked(f.owned('member-b'), check);
  assert.deepEqual(f.deleted, ['/grants/grant%3Aa']);
  assert.equal(f.saved().hosted[0].guests.length, 1);
  assert.equal(f.saved().hosted[0].pendingUnlink, undefined);
  assert.equal(f.calls.includes(remove), false);
});

test('losing authority after the grant list stops the DELETE without restoring the revoked key', async t => {
  const f = fixture(t);
  await f.link();
  f.state.onGet = () => { f.state.policy++; };
  await assert.rejects(f.vault.revokeGuests(() => true, check));
  assert.equal(f.deleted.length, 0);
  assert.deepEqual(f.saved().hosted[0].guests, []);
});

test('failure to persist a revocation retains the tombstone and schedules a fresh write', async t => {
  const f = fixture(t);
  await f.link();
  f.state.fail = 1;
  await f.vault.revokeGuests(() => true, check);
  assert.equal(f.saved().hosted[0].guests.length, 1);
  assert.deepEqual(f.invalidations.at(-1), [share, member, 'guest-device']);
  assert.deepEqual(f.deleted, ['/grants/grant%3Aa']);
  assert.equal(f.timers[0].at, f.state.now + wait);
  await f.tick();
  assert.deepEqual(f.saved().hosted[0].guests, []);
  f.restart();
  await f.reconcile(f.owned(member));
  assert.deepEqual(f.saved().hosted[0].guests, []);
});

test('a pending unlink is durable before send and retries once without a writer held between calls', async t => {
  const f = fixture(t);
  const timer = await f.arm();
  assert.equal(timer.at, f.state.now + wait);
  assert.equal(f.writer.state().writers, 0);
  assert.equal(f.writer.state().lanes, 0);
  await f.reconcile();
  assert.equal(f.calls.filter(path => path === remove).length, 1);
  assert.equal(f.timers.length, 1);
  f.state.onRequest = async path => {
    assert.equal(path, remove);
    assert.equal(f.saved().hosted[0].pendingUnlink, true);
  };
  await f.tick(timer);
  assert.deepEqual(f.saved().hosted, []);
  await f.tick(timer);
  assert.equal(f.calls.filter(path => path === remove).length, 2);
});

test('an unsuccessful pending mark never contacts the relay until the mark is stored', async t => {
  const f = fixture(t);
  await f.link();
  f.state.fail = 1;
  await f.reconcile();
  assert.equal(f.calls.includes(remove), false);
  assert.equal(f.saved().hosted[0].pendingUnlink, undefined);
  assert.deepEqual(f.invalidations.at(-1), [share, '*', '*']);
  await f.tick();
  assert.equal(f.calls.at(-1), remove);
  assert.deepEqual(f.saved().hosted, []);
});

test('successful removal with failed local cleanup only flushes the local change on retry', async t => {
  const f = fixture(t);
  await f.link();
  f.state.onRequest = async () => { f.state.fail = 1; };
  await f.reconcile();
  assert.equal(f.saved().hosted[0].pendingUnlink, true);
  f.state.onRequest = async () => {};
  await f.tick();
  assert.deepEqual(f.saved().hosted, []);
  assert.equal(f.calls.filter(path => path === remove).length, 1);
});

test('restart reopens a pending unlink and an old timer cannot remove a second time', async t => {
  const f = fixture(t);
  const old = await f.arm();
  f.restart();
  assert.equal(old.cancelled, true);
  await f.tick(old);
  assert.equal(f.calls.length, 2);
  await f.reconcile();
  assert.deepEqual(f.saved().hosted, []);
  assert.equal(f.calls.length, 3);
});

test('an owned share returning before retry blocks the persisted unlink and a fresh registration restores it', async t => {
  const f = fixture(t);
  await f.arm();
  f.roster(f.owned(member));
  await f.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.timers.length, 1);
  await f.link(controller, second);
  assert.equal(f.saved().hosted[0].pendingUnlink, undefined);
  assert.equal(f.saved().hosted[0].guests[0].signingKey, second.signingKey);
});

test('loss of the direct account client defers removal until the next retry', async t => {
  const f = fixture(t);
  await f.link();
  f.state.ready = false;
  await f.reconcile();
  assert.equal(f.calls.length, 1);
  assert.equal(f.saved().hosted[0].pendingUnlink, true);
  f.state.ready = true;
  await f.tick();
  assert.deepEqual(f.saved().hosted, []);
});

test('a replacement vault is reloaded under the writer before the old retry can remove a restored link', async t => {
  const f = fixture(t);
  await f.link();
  const restored = f.cipher();
  f.state.onRequest = async () => { throw new Error('offline'); };
  await f.reconcile();
  fs.writeFileSync(f.file, restored);
  f.roster(f.owned(member));
  await f.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(f.cipher(), restored);
});

for (const kind of ['missing', 'incomplete', 'foreign', 'stale', 'mutated'] as const) {
  test('roster must be complete and current before every effect: ' + kind, async t => {
    const f = fixture(t);
    await f.link();
    const before = f.cipher();
    const empty = new Map<string, Set<string>>();
    if (kind === 'missing') f.current.roster = null;
    if (kind === 'incomplete') f.state.complete = false;
    if (kind === 'stale') f.roster(empty, () => { throw new Error('not current'); });
    if (kind === 'mutated') f.roster(empty, () => { empty.set(share, new Set([member])); });
    await assert.rejects(f.vault.reconcileLinked(empty, check));
    assert.equal(f.cipher(), before);
    assert.equal(f.calls.length, 1);
    assert.equal(f.invalidations.length, 1);
  });
}

for (const kind of ['retire', 'abort', 'handover', 'hold', 'expired', 'replaced', 'missing roster', 'unreadable'] as const) {
  test('a scheduled unlink reacquires authority and rejects ' + kind, async t => {
    const f = fixture(t);
    const timer = await f.arm();
    if (kind === 'retire') f.vault.retire();
    if (kind === 'abort') f.life.abort();
    if (kind === 'handover') await f.writer.handover({ confirmRetired: () => true });
    if (kind === 'hold') f.state.held = true;
    if (kind === 'expired') f.state.admission = false;
    if (kind === 'replaced') f.current.epoch = { ...f.epoch };
    if (kind === 'missing roster') f.current.roster = null;
    if (kind === 'unreadable') f.state.key = 'wrong';
    const before = f.cipher();
    await f.tick(timer);
    assert.equal(f.cipher(), before);
    assert.equal(f.calls.length, 2);
    assert.equal(f.timers.length, 1);
    if (kind === 'retire' || kind === 'abort') assert.equal(timer.cancelled, true);
    if (['hold', 'expired', 'missing roster', 'unreadable'].includes(kind)) assert.equal(f.state.failedRetries, 1);
  });
}

for (const kind of ['foreign', 'not listed', 'invalid keys', 'guest permission', 'lost login', 'held', 'wrong stamp'] as const) {
  test('registration has no local identity fallback: ' + kind, async t => {
    const f = fixture(t);
    const peer = kind === 'foreign' ? providerShareGuestPeer(share, member, 'unknown') : controller;
    if (kind === 'not listed') f.roster(f.owned());
    if (kind === 'guest permission') f.state.permitted = false;
    if (kind === 'lost login') f.state.authenticated = false;
    if (kind === 'held') f.state.held = true;
    if (kind === 'wrong stamp') f.state.ownerGeneration++;
    const input = kind === 'invalid keys' ? { ...first, signingKey: first.transportKey } : first;
    await assert.rejects(f.link(peer, input));
    assert.equal(f.calls.length, 0);
    assert.equal(fs.existsSync(f.file), false);
  });
}

for (const kind of ['new membership', 'withdrawn', 'hold', 'policy', 'profile', 'expired epoch', 'rekey', 'retired'] as const) {
  test('a delayed relay reply cannot install a guest after ' + kind, async t => {
    const f = fixture(t);
    f.state.onRequest = async () => {
      if (kind === 'new membership') f.roster(f.owned(member));
      if (kind === 'withdrawn') f.state.permitted = false;
      if (kind === 'hold') f.state.held = true;
      if (kind === 'policy') f.state.policy++;
      if (kind === 'profile') f.state.admission = false;
      if (kind === 'expired epoch') f.current.epoch = null;
      if (kind === 'rekey') f.current.epoch = { ...f.epoch, codec: { ...f.epoch.codec } };
      if (kind === 'retired') f.life.abort();
    };
    await assert.rejects(f.link());
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.file), false);
  });
}

test('a roster replacement during remove authorization blocks the actual send', async t => {
  const f = fixture(t);
  await f.link();
  f.state.beforeSend = () => { f.roster(f.owned(member)); };
  await assert.rejects(f.reconcile());
  assert.equal(f.calls.length, 1);
  assert.equal(f.saved().hosted[0].pendingUnlink, true);
});

test('new ciphertext arriving while a link response is in flight survives unchanged', async t => {
  const f = fixture(t);
  await f.link();
  const prior = f.cipher();
  await f.link(other);
  f.state.onRequest = async () => { fs.writeFileSync(f.file, prior); };
  const response = await f.link(controller, second);
  assert.deepEqual(response, { unavailable: 'link-failed' });
  assert.equal(f.cipher(), prior);
});

test('loss of guest authorization at delivery hides the receipt without replaying the committed write', async t => {
  const f = fixture(t);
  f.state.onCommit = () => { f.state.permitted = false; };
  await assert.rejects(f.link(), /guest denied/);
  assert.equal(f.saved().hosted[0].guests[0].signingKey, first.signingKey);
  assert.equal(f.calls.length, 1);
});

test('pure hold after durable guest registration still delivers its receipt', async t => {
  const f = fixture(t);
  f.state.onCommit = () => { f.state.held = true; };
  assert.ok('route' in await f.link());
  assert.equal(f.saved().hosted.length, 1);
});

test('malformed linked ciphertext remains untouched even after the store was previously readable', async t => {
  const f = fixture(t);
  await f.link();
  fs.writeFileSync(f.file, 'broken');
  await assert.rejects(f.vault.revokeGuests(() => true, check), /UNREADABLE/);
  await assert.rejects(f.reconcile(), /UNREADABLE/);
  f.roster(f.owned(member));
  await assert.rejects(f.link(), /UNREADABLE/);
  assert.equal(f.cipher(), 'broken');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.deleted, []);
});

test('an early timer rearms for its deadline without a speculative reconcile', async t => {
  const f = fixture(t);
  const firstTimer = await f.arm();
  f.state.now = firstTimer.at - 1;
  f.current.roster = null;
  await firstTimer.run();
  assert.equal(f.state.failedRetries, 0);
  assert.equal(f.timers.length, 2);
  assert.equal(f.timers[1].at, firstTimer.at);
  assert.equal(f.calls.length, 2);
  f.roster(new Map());
  await firstTimer.run();
  assert.equal(f.calls.length, 2);
  await f.tick();
  assert.deepEqual(f.saved().hosted, []);
});

test('reownership cancels an undurable unlink without scheduling further work', async t => {
  const f = fixture(t);
  await f.link();
  f.state.fail = 1;
  await f.reconcile();
  f.roster(f.owned(member));
  await f.tick();
  assert.equal(f.calls.length, 1);
  assert.equal(f.timers.length, 1);
  assert.equal(f.saved().hosted[0].guests.length, 1);
});

test('a released view cannot cancel a valid registration owned by another document', async t => {
  const f = fixture(t);
  const entered = gate(), resume = gate();
  const view = f.writer.openView();
  f.state.onRequest = async () => { entered.resume(); await resume.ready; };
  const registration = f.link();
  await entered.ready;
  view.release();
  await assert.rejects(f.vault.revokeGuests(() => true, check, view));
  resume.resume();
  assert.ok('route' in await registration);
  assert.equal(f.saved().hosted[0].guests.length, 1);
});

async function failRemoval(f: ReturnType<typeof fixture>) {
  await f.link();
  const saved = f.cipher();
  f.state.failPublication = true;
  try { await f.vault.revokeGuests(peer => peer === controller, check); }
  finally { f.state.failPublication = false; }
  assert.equal(f.cipher(), saved);
  assert.equal(f.timers[0].at, f.state.now + wait);
}

for (const kind of ['removed', 'paused', 'unloaded', 'incomplete', 'cleanup', 'active'] as const) {
  test('restart after failed removal uses current membership: ' + kind, async t => {
    const f = fixture(t);
    await failRemoval(f);
    f.restart();
    assert.equal(f.timers[0].cancelled, true);
    f.roster(kind === 'removed' ? f.owned('member-b') : f.owned(member));
    f.state.paused = kind === 'paused';
    f.state.loaded = kind !== 'unloaded';
    f.state.complete = kind !== 'incomplete';
    f.state.cleanup = kind === 'cleanup';
    const disk = f.cipher();
    assert.equal(await f.admit(), kind === 'active');
    if (kind !== 'active') {
      await assert.rejects(f.link(controller, second));
      assert.equal(f.cipher(), disk);
      assert.equal(f.calls.length, 1);
    }
  });
}

test('an in-process tombstone blocks the old key until fresh active registration succeeds', async t => {
  const f = fixture(t);
  await failRemoval(f);
  assert.equal(await f.admit(), false);
  f.state.paused = true;
  await assert.rejects(f.link(controller, second));
  f.state.paused = false;
  f.roster(f.owned(member));
  assert.ok('route' in await f.link(controller, second));
  assert.equal(await f.admit(), false);
  assert.equal(await f.admit(second), true);
  await f.tick();
  assert.equal(await f.admit(second), true);
});

test('a temporary loss of the roster allows registration after recovery', async t => {
  const f = fixture(t);
  await f.link();
  f.current.roster = null;
  await f.vault.revokeGuests(() => true, check);
  assert.equal(await f.admit(), false);
  await assert.rejects(f.link());
  f.roster(f.owned(member));
  assert.ok('route' in await f.link());
  assert.equal(await f.admit(), true);
});

test('an account switch cannot borrow a roster or keys in the same profile', async t => {
  const a = fixture(t);
  await a.link();
  a.vault.retire();
  const b = fixture(t, 'owner-b', a.profile);
  assert.notEqual(a.file, b.file);
  assert.equal(await b.admit(), false);
  await b.link(controller, second);
  b.current.roster = a.current.roster;
  assert.equal(await b.admit(second), false);
  await assert.rejects(b.link());
  await assert.rejects(b.vault.reconcileLinked(b.owned(member, 'member-b'), check));
  assert.equal(b.saved().hosted[0].guests[0].signingKey, second.signingKey);
  a.restart();
  assert.equal(await a.admit(), true);
  assert.equal(await a.admit(second), false);
});

test('startup retains suspended members but removes absent members and shares', async t => {
  const f = fixture(t);
  await f.link();
  await f.link(other);
  f.restart();
  f.state.paused = true;
  await f.reconcile(f.owned(member));
  assert.deepEqual(f.saved().hosted[0].guests.map(g => g.memberId), [member]);
  assert.equal(await f.admit(), false);
  f.restart();
  await f.reconcile();
  assert.deepEqual(f.saved().hosted, []);
});

test('an old roster cannot authorize the next login by the same owner', async t => {
  const f = fixture(t);
  await f.link();
  f.current.roster = { ...f.current.roster!, epoch: { ...f.epoch, ownerGeneration: 0 } };
  assert.equal(await f.admit(), false);
  await assert.rejects(f.link());
  await assert.rejects(f.vault.reconcileLinked(f.owned(member, 'member-b'), check));
});

for (const kind of ['paused', 'cleanup', 'incomplete', 'rejoined'] as const) {
  test('membership changes during registration prevent publication: ' + kind, async t => {
    const f = fixture(t);
    f.state.onRequest = async () => {
      if (kind === 'paused') f.state.paused = true;
      if (kind === 'cleanup') f.state.cleanup = true;
      if (kind === 'incomplete') f.state.complete = false;
      if (kind === 'rejoined') f.state.joined = '2026-12-02';
    };
    await assert.rejects(f.link());
    assert.equal(f.calls.length, 1);
    assert.equal(fs.existsSync(f.file), false);
  });
}

test('losing active status at delivery hides an already committed registration', async t => {
  const f = fixture(t);
  f.state.onCommit = () => { f.state.paused = true; };
  await assert.rejects(f.link());
  assert.equal(f.saved().hosted[0].guests.length, 1);
  assert.equal(await f.admit(), false);
});

function routeFixture(t: TestContext) {
  const f = fixture(t);
  const { routeView } = f.vault;
  const network = f.sources.routes.network;
  network.allowLegacy = () => true;
  const gate = createProviderShareAvailabilityGate({
    routes: () => routeView, listSource: () => 'legacy', executorProof: () => 'legacy',
  });
  const file = (v: 2 | 3) => ownerScopedPath(f.profile, owner, 'device-link-relay', 'agent-net', 'sharing-v' + v + '.enc');
  const route = (v: 2 | 3, resourceId = share) => ({
    v, resourceId, kind: 'provider-share' as const, server: base, networkId: v === 2 ? 'public:test' : 'private:test',
    rootPublicKey: root.signingKey, hostDeviceId: device, region: 'global' as const,
  });
  const save = (v: 2 | 3, id: string, alias: string) => {
    const row = { ...route(v, id), aliases: { members: [alias] } };
    fs.mkdirSync(path.dirname(file(v)), { recursive: true });
    fs.writeFileSync(file(v), f.epoch.codec.encrypt(JSON.stringify({ version: v, seed: 'A'.repeat(43), routes: [row] })));
  };
  return { f, routeView, gate, file, network, route, save };
}

for (const version of [2, 3] as const) {
  test('the availability gate sees a fresh keyless marker inside both write lanes for v' + version, async t => {
    const { f, routeView, gate, network, route, file } = routeFixture(t);
    assert.equal(routeView.route(share), null);
    assert.equal(gate.blocked(share), null);
    assert.ok(!fs.existsSync(file(2)) && !fs.existsSync(file(3)));
    network.allowLegacy = () => false;
    assert.equal(gate.blocked(share), 'route');
    network.allowLegacy = () => true;
    await f.vault.withRoutes(check, async ports => {
      const aliases = ports.guest.routes(check).providerShareAliasPorts({} as ProviderShareApi, f.sources.routes.extras);
      const keys = aliases.rememberGuest(route(version), member);
      assert.ok(keys.seed);
      assert.equal(f.writer.state().lanes, 2);
      const before = f.state.cipherWrites;
      assert.equal(routeView.route(share), true);
      assert.equal(routeView.route('other'), null);
      assert.equal(gate.blocked(share), 'route');
      assert.equal(gate.blocked('other'), null);
      assert.equal(f.state.cipherWrites, before);
    });
    assert.equal(f.writer.state().lanes, 0);
    assert.equal(routeView.route(share), true);
  });

  test('a concurrent replacement of v' + version + ' during the two reads aborts the decision', t => {
    const { f, routeView, save } = routeFixture(t);
    save(2, 'other', 'm');
    const decrypt = f.epoch.codec.decrypt;
    f.epoch.codec.decrypt = cipher => {
      f.epoch.codec.decrypt = decrypt;
      save(version, share, 'n');
      return decrypt(cipher);
    };
    assert.throws(() => routeView.route(share));
    assert.equal(routeView.route(share), true);
  });
}

test('the route view tells where a share, a new link and every readable list belong, by the identity the desktop records', t => {
  const { f, routeView, network, route, save } = routeFixture(t);
  const legacy = '["legacy","global"]', encrypted = JSON.stringify([2, 'public:test', root.signingKey, 'global']);
  const list = '/api/device-link/provider-shares';
  assert.deepEqual([routeView.source(share), routeView.nextSource()], [legacy, legacy]);
  assert.deepEqual(routeView.lists(base), [{ source: legacy, key: list + ':legacy:' + base }]);
  save(2, share, 'm');
  network.member = () => ({ base, rootPublicKey: root.signingKey, certificate: { networkId: 'public:test' } }) as AgentNetClient;
  assert.deepEqual([routeView.source(share), routeView.source('other'), routeView.nextSource()], [encrypted, legacy, legacy]);
  network.service = () => ({ ...route(2), resourceId: 'pending-resource' });
  assert.equal(routeView.nextSource(), encrypted);
  assert.deepEqual(routeView.lists(base).map(item => item.source), [encrypted, legacy]);
  network.allowLegacy = () => false;
  assert.deepEqual(routeView.lists(base), [{ source: encrypted, key: list + JSON.stringify([2, base, 'public:test', root.signingKey]) }]);
  f.state.held = true;
  for (const read of [() => routeView.source(share), () => routeView.nextSource(), () => routeView.lists(base)]) assert.throws(read);
});

for (const reason of ['hold', 'retired', 'aborted', 'handover', 'logout', 'account', 'ABA', 'device', 'codec', 'signal'] as const) {
  test('the retained route view closes for ' + reason, async t => {
    const { f, routeView, gate } = routeFixture(t);
    assert.equal(gate.blocked(share), null);
    if (reason === 'hold') f.state.held = true;
    if (reason === 'retired') f.vault.retire();
    if (reason === 'aborted') f.life.abort();
    if (reason === 'handover') await f.writer.handover({ confirmRetired: () => true });
    if (reason === 'logout') f.state.authenticated = false;
    if (reason === 'account') f.current.epoch = { ...f.epoch, owner: 'other' };
    if (reason === 'ABA') {
      f.current.epoch = { ...f.epoch, owner: 'other' };
      f.current.epoch = { ...f.epoch };
    }
    if (reason === 'device') f.epoch.device = 'other-device';
    if (reason === 'codec') f.epoch.codec = { ...f.epoch.codec };
    if (reason === 'signal') f.epoch.signal = new AbortController().signal;
    assert.throws(() => routeView.allowsLegacy());
    assert.throws(() => routeView.route(share));
    assert.equal(gate.blocked(share), 'route');
  });
}

for (const reason of ['cipher', 'key', 'route', 'alias'] as const) {
  test('both synchronous methods reject a bad ' + reason + ' even for an unrelated share', t => {
    const { f, routeView, gate, file, save } = routeFixture(t);
    save(2, 'other', 'm');
    save(3, reason === 'route' ? 'other' : 'another', reason === 'alias' ? 'm' : 'n');
    if (reason === 'cipher') fs.writeFileSync(file(3), 'broken');
    if (reason === 'key') f.state.key = 'wrong';
    assert.throws(() => routeView.route(share), /UNREADABLE|CONFLICT/);
    assert.throws(() => routeView.allowsLegacy(), /UNREADABLE|CONFLICT/);
    assert.equal(gate.blocked(share), 'route');
  });
}

test('legacy policy cannot return a stale permission after new ciphertext or hold', t => {
  const { f, routeView, network, save } = routeFixture(t);
  assert.equal(routeView.allowsLegacy(), true);
  network.allowLegacy = () => { save(2, share, 'm'); return true; };
  assert.throws(() => routeView.allowsLegacy());
  network.allowLegacy = () => { f.state.held = true; return true; };
  assert.throws(() => routeView.allowsLegacy());
});

for (const reason of ['expired', 'absent', 'foreign', 'replaced'] as const) {
  test('the route view requires the same live profile admission: ' + reason, t => {
    const { f, routeView, network, gate } = routeFixture(t);
    assert.equal(gate.blocked(share), null);
    if (reason === 'expired') f.state.admission = false;
    if (reason === 'absent') f.sources.profileAdmission = () => null;
    if (reason === 'foreign') f.sources.profileAdmission = () => ({ profile: 'foreign', assertCurrent: check });
    if (reason === 'replaced') {
      const next = { profile: f.profile, assertCurrent: check };
      network.allowLegacy = () => { f.sources.profileAdmission = () => next; return true; };
      assert.throws(() => routeView.allowsLegacy());
      assert.equal(routeView.allowsLegacy(), true);
      return;
    }
    assert.throws(() => routeView.route(share));
    assert.throws(() => routeView.allowsLegacy());
    assert.equal(gate.blocked(share), 'route');
  });
}

const ownerPosts = ['revoke', 'approve', 'reject', 'member', 'create-link'] as const;
type OwnerPost = typeof ownerPosts[number];

function ownerRequest(t: TestContext, action: OwnerPost) {
  const { f, network, route, file } = routeFixture(t);
  const target = route(3);
  const linkId = 'a'.repeat(64);
  const invitation = 'i'.repeat(43);
  const events: string[] = [], notifications: string[] = [];
  const hooks = { signing: async () => {}, response: async () => {} };
  const result = {
    revoke: { linkId, status: 'withdrawn' }, approve: { shareId: share, memberId: 'approved' }, reject: {},
    member: { memberId: member, status: 'paused' },
    'create-link': { shareId: 'new-share', invitation, expiresAt: '2027-01-01T00:00:00.000Z' },
  }[action];
  const client = {
    base, rootPublicKey: root.signingKey, certificate: { networkId: target.networkId },
    header: async () => { await hooks.signing(); return 'synthetic'; },
  } as unknown as AgentNetClient;
  network.service = () => target;
  network.member = () => client;
  network.fetch = async (_url, options) => {
    assert.equal(options?.method, 'POST');
    events.push('POST');
    await hooks.response();
    return new Response(JSON.stringify(result));
  };
  f.sources.routes.legacy = () => ({} as ProviderShareApi);
  f.sources.routes.extras.captureMemberCommit = () => status => {
    events.push('commit:' + status);
    return { isCurrent: () => true, allowsResume: () => false };
  };
  const seed = () => f.vault.withRoutes(check, async ports => {
    const aliases = ports.link.aliasPorts(check);
    aliases.rememberAliases(target, { members: [member], requests: ['req'], invitations: [linkId] });
  });
  const run = () => f.vault.withRoutes(check, async ports => {
    const api = createProviderShareAliasApi(ports.link.aliasPorts(check, error => notifications.push(error.action)));
    if (action === 'member') {
      const reply = await api.setMember(member, 'remove');
      assert.equal(reply.status, 'paused');
      assert.equal(reply.authorityCommit.isCurrent(), true);
      assert.equal(reply.authorityCommit.allowsResume(), false);
    }
    if (action === 'reject') await api.reject('req');
    if (action === 'approve') assert.deepEqual(await api.approve('req'), result);
    if (action === 'revoke') assert.deepEqual(await api.revokeLink(linkId), result);
    if (action === 'create-link') await api.createLink({ providerId: 'provider', providerLabel: 'label', deviceName: 'host' });
    events.push('settled');
  });
  const cipher = () => fs.readFileSync(file(3), 'utf8');
  return { f, network, file, target, seed, run, events, hooks, cipher, notifications };
}

for (const action of ownerPosts) {
  test('owner POST without handover settles ' + action, async t => {
    const { seed, run, events, f } = ownerRequest(t, action);
    await seed();
    await run();
    assert.deepEqual(events, action === 'member' ? ['POST', 'commit:paused', 'settled'] : ['POST', 'settled']);
    await f.vault.withRoutes(check, async ports => {
      if (action === 'approve') assert.equal(ports.agentNet.alias('members', 'approved')?.resourceId, share);
      if (action === 'create-link') assert.equal(ports.agentNet.route('new-share')?.aliases?.invitations?.length, 1);
    });
  });

  for (const timing of ['signing', 'response'] as const) {
    test('owner POST handover during ' + timing + ' for ' + action, async t => {
      const { seed, run, events, hooks, f, cipher, notifications } = ownerRequest(t, action);
      const entered = gate(), resume = gate();
      await seed();
      hooks[timing] = async () => { entered.resume(); await resume.ready; };
      const pending = run();
      await Promise.race([entered.ready, pending.then(() => assert.fail('missing boundary'))]);
      const before = cipher();
      const takeover = f.writer.handover({ stopOld: f.vault.retire, confirmRetired: () => true });
      resume.resume();
      const local = action === 'create-link' || action === 'approve';
      if (timing === 'response' && local) {
        await assert.rejects(pending, { code: 'SHARE_VAULT_ALIAS_PENDING', serverApplied: true, retryable: false, action });
      } else await assert.rejects(pending);
      assert.equal(await takeover, 'handed');
      assert.equal(cipher(), before);
      assert.deepEqual(notifications, timing === 'response' && local ? [action] : []);
      assert.deepEqual(events, timing === 'signing' ? [] : local ? ['POST']
        : action === 'member' ? ['POST', 'commit:paused', 'settled'] : ['POST', 'settled']);
    });
  }
}

for (const reason of ['owner', 'device', 'profile', 'stamp', 'route', 'service', 'realm'] as const) {
  test('owner POST refuses a changed ' + reason + ' before settlement', async t => {
    const { seed, run, events, hooks, f, file, network, target } = ownerRequest(t, reason === 'service' ? 'create-link' : 'member');
    await seed();
    hooks.response = async () => {
      if (reason === 'owner') f.current.epoch = { ...f.epoch, owner: 'other' };
      if (reason === 'device') f.epoch.device = 'other';
      if (reason === 'profile') f.state.admission = false;
      if (reason === 'stamp') f.state.ownerGeneration++;
      if (reason === 'route') fs.writeFileSync(file(3), 'changed');
      if (reason === 'realm') network.realm = 'cn';
      if (reason === 'service') network.service = () => ({ ...target, networkId: 'private:other' });
    };
    await assert.rejects(run(), error => !(error instanceof Error && 'serverApplied' in error));
    assert.deepEqual(events, ['POST']);
  });
}

for (const action of ['create-link', 'approve'] as const) {
  test('owner POST reports a failed local alias save for ' + action, async t => {
    const { seed, run, events, hooks, f, notifications } = ownerRequest(t, action);
    await seed();
    hooks.response = async () => { f.state.fail = 1; };
    await assert.rejects(run(), { code: 'SHARE_VAULT_ALIAS_PENDING', serverApplied: true, retryable: false, action });
    assert.deepEqual(events, ['POST']);
    assert.deepEqual(notifications, [action]);
  });
}

test('owner POST never gives a later dispatch or escaped proof settlement authority', async t => {
  const { f, seed, events } = ownerRequest(t, 'member');
  await seed();
  const proof = await f.vault.withRoutes(check, async ports => {
    const api = createProviderShareAliasApi(ports.link.aliasPorts(check));
    const reply = await api.setMember(member, 'remove');
    await assert.rejects(api.reject('req'));
    return reply.authorityCommit;
  });
  assert.equal(proof.isCurrent(), false);
  assert.deepEqual(events, ['POST', 'commit:paused']);
});

test('a successor cannot admit from the previous complete owner list before refresh and reconciliation', async t => {
  const f = fixture(t);
  assert.ok('route' in await f.link());
  assert.equal(await f.admit(), true);
  assert.equal(await f.writer.handover({ stopOld: f.vault.retire, confirmRetired: () => true }), 'handed');
  f.restart();
  assert.equal(await f.admit(), false);
  await assert.rejects(f.link(controller, second));
  await assert.rejects(f.vault.refreshAfterHandover(async () => f.current.roster!, check));
  await f.vault.reconcileLinked(f.owned(member, 'member-b'), check);
  assert.equal(await f.admit(), false);
  const fresh = async () => { f.roster(f.owned(member)); return f.current.roster!; };
  f.state.complete = false;
  await assert.rejects(f.vault.refreshAfterHandover(fresh, check));
  assert.equal(await f.admit(), false);
  f.state.complete = true;
  const entered = gate(), resume = gate();
  const pending = f.vault.refreshAfterHandover(async () => {
    const snapshot = await fresh();
    entered.resume();
    await resume.ready;
    return snapshot;
  }, check);
  await Promise.race([entered.ready, pending.then(() => assert.fail('missing refresh'))]);
  assert.equal(f.writer.state().lanes, 0);
  assert.equal(await f.admit(), false);
  resume.resume();
  await pending;
  assert.equal(await f.admit(), true);
});

type LocalOwner = ReturnType<typeof createProviderShareOwnerWriteLocal>;
type OwnerBinding = (writer: ReturnType<typeof createHostShareWriter>, document: DocumentRegistration, live: ShareOwnerHandle) => {
  view: ReturnType<ReturnType<typeof createHostShareWriter>['openView']>;
  local(inner: LocalOwner): LocalOwner;
  owner(): ShareOwnerHandle | null;
  approvalWindows: { clearRequestQuiet(providerId: string): Promise<void> };
};

const commands = {
  revoke: { action: 'revoke-link', linkId: 'a'.repeat(64) },
  member: { action: 'set-member', memberId: member, status: 'remove' },
  approve: { action: 'approve', requestId: 'req' },
  reject: { action: 'reject', requestId: 'req' },
  'create-link': { action: 'create-link', providerId: 'provider' },
};

async function ownerContract(t: TestContext, action: OwnerPost, attach: OwnerBinding) {
  const fixture = ownerRequest(t, action);
  const { f, notifications, seed, events } = fixture;
  await seed();
  const lifetime = new AbortController();
  const registration = {
    connection: Symbol('vault'), document: 'vault', signal: lifetime.signal,
    owner: { dataOwnerId: owner, ownerGeneration: f.state.ownerGeneration },
  };
  const live: ShareOwnerHandle = {
    usage: () => null,
    running: () => true,
    complete: () => [],
    refresh: async () => {},
    captureMemberWrite: () => check,
    captureMemberCommit: () => status => {
      events.push('authority:' + status);
      return { isCurrent: () => true, allowsResume: () => false };
    },
    applyMemberChange(id, status, proof) {
      assert.equal(id, member);
      assert.equal(proof?.isCurrent(), true);
      assert.equal(proof?.allowsResume(), false);
      events.push('member:' + status);
    },
    applyLinkRevocation: id => { assert.equal(id, commands.revoke.linkId); events.push('revoke'); },
    applyRequestDecision: id => { assert.equal(id, 'req'); events.push(action); },
    markActive: () => { events.push('create-link'); },
  };
  const binding = attach(f.writer, registration, live);
  t.after(() => lifetime.abort());
  const unused = async (): Promise<never> => { throw new Error('unexpected legacy write'); };
  const scopes: Array<() => void> = [];
  const command = commands[action];
  const perform = () => f.vault.withRoutes(check, async ports => {
    for (const expired of scopes) expired();
    const inner = createProviderShareOwnerWriteLocal({
      owner() {
        const handle = binding.owner();
        return handle && hostProviderShareOwnerRuntime(handle);
      },
      api: { revokeLink: unused, approve: unused, reject: unused, setMember: unused },
      link: {
        remoteControlEnabled: () => true, remoteInvocationAllowed: () => true, pluginEngineOffered: () => false,
        pluginEngineView: () => undefined, deviceId: () => device, linkFor: () => assert.fail('legacy link'),
        listProviders: async () => [{
          id: 'provider', name: 'Provider', connected: true, agents: ['codex'], source: 'builtin',
          auth: { method: 'oauth' }, models: {}, routing: {},
        }],
      },
      agentNet: ports.agentNet,
      ownerLinks: {
        aliasPorts(before) {
          const aliases = ports.link.aliasPorts(before, error => notifications.push(error.action));
          const scope = aliases.captureScope();
          scopes.push(() => {
            assert.throws(ports.check);
            assert.throws(() => ports.agentNet.route(share));
            assert.throws(() => aliases.alias('members', member));
            assert.equal(scope.isCurrent(), false);
          });
          return aliases;
        },
        linkFor: ports.link.linkFor,
      },
      approvalWindows: binding.approvalWindows, captureOwner: () => check, assertCurrent: check,
    });
    const local = binding.local(inner)(registration, command.action);
    assert.ok(local);
    const prepared = await local.prepare(command, { registration, signal: registration.signal, assertCurrent: check });
    assert.ok('commit' in prepared);
    return prepared.commit(check);
  }, binding.view);
  function expired(count: number) {
    assert.equal(scopes.length, count);
    for (const stale of scopes) stale();
    assert.equal(f.writer.state().lanes, 0);
  }
  return { ...fixture, perform, expired, lifetime };
}

export function vaultOwnerContract(name: string, attach: OwnerBinding) {
  test(name + ' opens fresh ports per call and invalidates them on exit', async t => {
    const { perform, expired, events } = await ownerContract(t, 'member', attach);
    await perform();
    expired(1);
    await perform();
    expired(2);
    assert.deepEqual(events, Array(2).fill(['POST', 'authority:paused', 'member:paused']).flat());
  });

  test(name + ' refuses the stale active guest after settlement until the new writer reconciles', async t => {
    const { f, perform, hooks, expired, events } = await ownerContract(t, 'member', attach);
    await f.link();
    assert.equal(await f.admit(), true);
    const entered = gate(), resume = gate();
    hooks.response = async () => { entered.resume(); await resume.ready; };
    const pending = perform();
    await Promise.race([entered.ready, pending.then(() => assert.fail('missing POST'))]);
    const handover = f.writer.handover({ stopOld: f.vault.retire, confirmRetired: () => true });
    resume.resume();
    await assert.rejects(pending);
    assert.equal(await handover, 'handed');
    assert.deepEqual(events, ['POST', 'authority:paused', 'member:paused']);
    expired(1);
    f.restart();
    assert.equal(await f.admit(), false);
    await assert.rejects(f.vault.refreshAfterHandover(async () => { throw new Error('offline'); }, check), /offline/);
    assert.equal(await f.admit(), false);
    await f.vault.refreshAfterHandover(async () => {
      f.state.paused = true;
      f.roster(f.owned(member));
      return f.current.roster!;
    }, check);
    assert.equal(await f.admit(), false);
    f.state.paused = false;
    f.roster(f.owned(member));
    assert.equal(await f.admit(), true);
  });

  test(name + ' loses the document during signing without sending', async t => {
    const { perform, expired, hooks, events, lifetime } = await ownerContract(t, 'member', attach);
    hooks.signing = async () => lifetime.abort();
    await assert.rejects(perform());
    expired(1);
    assert.deepEqual(events, []);
  });

  for (const action of ownerPosts) {
    for (const stage of ['signing', 'response'] as const) {
      test(name + ' handover during ' + stage + ' for ' + action, async t => {
        const { f, perform, expired, hooks, events, notifications, cipher } = await ownerContract(t, action, attach);
        const entered = gate(), resume = gate();
        hooks[stage] = async () => { entered.resume(); await resume.ready; };
        const pending = perform();
        await Promise.race([entered.ready, pending.then(() => assert.fail('missing dispatch boundary'))]);
        const disk = cipher();
        const takeover = f.writer.handover({ stopOld: f.vault.retire, confirmRetired: () => true });
        resume.resume();
        await assert.rejects(pending);
        assert.equal(await takeover, 'handed');
        expired(1);
        assert.equal(cipher(), disk);
        const local = action === 'create-link' || action === 'approve';
        assert.deepEqual(notifications, stage === 'response' && local ? [action] : []);
        assert.deepEqual(events, stage === 'signing' ? [] : local ? ['POST']
          : action === 'member' ? ['POST', 'authority:paused', 'member:paused'] : ['POST', action]);
      });
    }
  }
}

vaultOwnerContract('vault owner local', (writer, registration, live) => {
  const view = writer.openView();
  registration.signal.addEventListener('abort', () => view.release(), { once: true });
  return { view, owner: () => live, local: inner => inner, approvalWindows: { clearRequestQuiet: async () => {} } };
});

function listFixture(t: TestContext) {
  const fixture = routeFixture(t);
  const { f, network, route } = fixture;
  const target = route(3);
  const hooks = { requests: 0, async response() {}, shares: [] as unknown[] };
  const client = {
    base, rootPublicKey: root.signingKey, certificate: { networkId: target.networkId },
    header: async () => 'synthetic',
  } as unknown as AgentNetClient;
  network.member = () => client;
  network.service = () => target;
  network.fetch = async (_url, init) => {
    assert.equal(init?.method, 'GET');
    hooks.requests++;
    await hooks.response();
    return Response.json({ shares: hooks.shares });
  };
  const access = f.vault.access;
  const query = () => access.open(check).request(target, '/api/device-link/provider-shares', { method: 'GET' });
  return { ...fixture, access, target, hooks, query };
}

test('opening and requesting without a seed never writes or sends, even on the executor route', async t => {
  const { f, access, file, hooks, query, target } = listFixture(t);
  const read = access.open(check);
  assert.deepEqual(read.known(), []);
  assert.equal(read.device(), device);
  assert.equal(read.selected()?.networkId, target.networkId);
  assert.ok(read.hosts(target));
  assert.equal(read.active(), false);
  assert.equal(read.allowsLegacy(), true);
  assert.deepEqual(read.services(), []);
  await assert.rejects(query(), /SEED/);
  assert.equal(hooks.requests, 0);
  assert.equal(f.state.cipherWrites, 0);
  for (const v of [2, 3] as const) assert.equal(fs.existsSync(file(v)), false);
});

test('read request leaves the two files unlocked and tolerates an intervening alias commit', async t => {
  const { f, access, file, hooks, target, query } = listFixture(t);
  await access.commit(check, ports => { ports.persistSeed(2); ports.persistSeed(3); });
  const old = fs.readFileSync(file(2));
  hooks.response = async () => {
    assert.equal(f.writer.state().writers, 0);
    await access.commit(check, ports => {
      ports.rememberHost(share, target);
      ports.rememberAliases(target, () => ({ invitations: ['late'] }));
    });
  };
  assert.deepEqual(await query(), { shares: [] });
  assert.equal(hooks.requests, 1);
  await access.commit(check, ports => {
    assert.equal(ports.known()[0]?.resourceId, share);
    ports.rememberAliases(target, latest => ({ invitations: [...latest.aliases?.invitations ?? [], 'next'] }));
  });
  assert.deepEqual(access.open(check).known()[0]?.aliases?.invitations, ['late', 'next']);
  assert.deepEqual(fs.readFileSync(file(2)), old);
});

for (const reason of ['account', 'profile', 'handover', 'policy', 'signal'] as const) {
  test('read response is refused after ' + reason + ' changed while outside the locks', async t => {
    const { f, access, query, hooks } = listFixture(t);
    await access.commit(check, ports => ports.persistSeed(3));
    const opened = access.open(check);
    hooks.response = async () => {
      if (reason === 'account') f.current.epoch = { ...f.epoch, owner: 'another' };
      if (reason === 'profile') f.sources.profileAdmission = () => ({ profile: f.profile, assertCurrent: check });
      if (reason === 'handover') await f.writer.handover({ confirmRetired: () => true });
      if (reason === 'policy') f.state.policy++;
      if (reason === 'signal') f.life.abort();
    };
    await assert.rejects(query());
    assert.equal(hooks.requests, 1);
    assert.throws(opened.known);
  });
}

test('concurrent list commits recheck origin and aliases under both locks and expose no usable port afterward', async t => {
  const { f, access, target, route } = listFixture(t);
  const entered: Array<() => unknown> = [];
  const results = await Promise.allSettled([target, route(2)].map(source => access.commit(check, ports => {
    assert.equal(f.writer.state().writers, 2);
    entered.push(ports.known);
    const host = ports.rememberHost(share, source);
    ports.rememberAliases(host, () => ({ members: [member] }));
  })));
  assert.equal(entered.length, 2);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(String(results.find(item => item.status === 'rejected')?.reason), /CONFLICT/);
  for (const old of entered) assert.throws(old);
  const [saved] = access.open(check).known();
  assert.ok(saved);
  assert.deepEqual(saved.aliases?.members, [member]);
  const other = route(2, 'second');
  const guest = await access.commit(check, ports => ports.rememberGuest(other, 'guest'));
  await assert.rejects(access.commit(check, ports => ports.rememberAliases(guest, () => ({ members: [member] }))), /CONFLICT/);
  await access.commit(check, ports => ports.retireGuest('second'));
  assert.equal(access.open(check).known().find(row => row.resourceId === 'second')?.retired, true);
});

test('a late list response cannot write aliases or retire a newly admitted guest', async t => {
  const { access, route } = listFixture(t);
  const source = route(2);
  const old = await access.commit(check, ports => ports.rememberGuest(source, 'former'));
  await access.commit(check, ports => ports.rememberGuest(source, 'current'));
  await assert.rejects(access.commit(check, ports => ports.rememberAliases(old, () => ({ requests: ['late'] }))), /CONFLICT/);
  await assert.rejects(access.commit(check, ports => ports.retireGuest(share, old)), /CONFLICT/);
  const [latest] = access.open(check).known();
  assert.equal(latest.memberId, 'current');
  assert.equal(latest.retired, false);
  assert.equal(latest.aliases, undefined);
});

test('a guest request borrows just one locked port and a list change cannot await a network call', async t => {
  const { access, f } = listFixture(t);
  let retained!: () => unknown;
  await access.withRoutes(check, async routes => {
    assert.equal(f.writer.state().writers, 2);
    retained = () => routes.invitationRoute('bad', 'provider-share');
    await assert.rejects(access.commit(check, tx => tx.known()), /already open/);
  });
  assert.throws(retained);
  await assert.rejects(access.commit(check, async tx => tx.persistSeed(3)), /SYNCHRONOUS/);
  assert.equal(f.state.cipherWrites, 0);
  await assert.rejects(access.commit(check, () => Promise.resolve()), /SYNCHRONOUS/);
  assert.equal(f.writer.state().writers, 0);
});

test('list reads survive hold while write and availability ports stay fenced', async t => {
  const { f, access, query, hooks } = listFixture(t);
  await access.commit(check, ports => ports.persistSeed(3));
  const writes = f.state.cipherWrites;
  hooks.response = async () => { f.state.held = true; };
  await query();
  assert.ok(access.open(check).seedPersisted(3));
  await query();
  await assert.rejects(access.commit(check, tx => tx.persistSeed(2)));
  await assert.rejects(access.withRoutes(check, async () => {}));
  assert.throws(f.vault.routeView.allowsLegacy);
  assert.equal(f.state.cipherWrites, writes);
});

test('corrupt ciphertext leaves metadata available for fallback but exposes no stored routes', async t => {
  const { f, access, file, save, hooks, target } = listFixture(t);
  save(2, 'other', 'a');
  save(3, share, 'b');
  fs.writeFileSync(file(3), 'broken');
  const files = () => [fs.readFileSync(file(2)), fs.readFileSync(file(3))];
  const before = files();
  const writes = f.state.cipherWrites;
  const view = access.open(check);
  assert.equal(view.device(), device);
  assert.equal(view.selected()?.networkId, target.networkId);
  assert.equal(view.active(), false);
  assert.equal(view.allowsLegacy(), true);
  assert.throws(view.known, /UNREADABLE/);
  assert.throws(() => view.seedPersisted(2), /UNREADABLE/);
  assert.throws(f.vault.routeView.allowsLegacy);
  assert.equal(hooks.requests, 0);
  assert.equal(f.state.cipherWrites, writes);
  assert.deepEqual(files(), before);
});

test('hold leaves a missing seed absent until a writable short transaction persists it', async t => {
  const { f, file, hooks, access, query } = listFixture(t);
  await access.commit(check, ports => ports.persistSeed(2));
  const before = fs.readFileSync(file(2));
  f.state.held = true;
  assert.equal(access.open(check).seedPersisted(3), false);
  await assert.rejects(access.commit(check, ports => ports.persistSeed(3)));
  await assert.rejects(query(), /SEED/);
  assert.equal(fs.existsSync(file(3)), false);
  assert.equal(hooks.requests, 0);
  f.state.held = false;
  await access.commit(check, ports => ports.persistSeed(3));
  assert.equal(access.open(check).seedPersisted(3), true);
  assert.deepEqual(fs.readFileSync(file(2)), before);
  const files = () => [fs.readFileSync(file(2)), fs.readFileSync(file(3))];
  const pinned = files();
  const writes = f.state.cipherWrites;
  hooks.response = async () => { f.state.held = true; };
  await query();
  await query();
  assert.equal(hooks.requests, 2);
  assert.equal(f.state.cipherWrites, writes);
  assert.deepEqual(files(), pinned);
});
