import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';
import { LINKED_SHARES_LIMITS, type LinkedSharesVault } from '../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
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
    writer, profile, current: () => current.epoch,
    routes: {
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
