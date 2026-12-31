import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateIdentity } from '@cindy/agent-net-relay';
import type { ProviderShareApi } from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import type { SharingVaultFile } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import type { ProviderShareAliasPorts } from '../../../../desktop/src/main/device-link/providerShareAliasApiCore.js';
import { createHostAgentNetShareRoutes } from './agentNetShareRoutesCore.js';
import type { ProviderShareGuestLocalAgentNet } from './providerShareGuestLocalCore.js';
import type { ProviderShareOwnerAgentNet, ProviderShareOwnerLinkRoutes } from './providerShareOwnerWriteLocalCore.js';
import { createShareWriteAuthority } from './providerShareWriteAuthorityCore.js';
import { createShareWriter } from './providerShareWriterCore.js';
import { createShareVaultSession, type ShareVaultEpoch } from './providerShareVaultCore.js';
import { createVaultRoutes, type VaultRouteSources } from './providerShareVaultRoutesCore.js';

const root = generateIdentity('network');
const base: AgentNetSharingRoute = {
  v: 2, kind: 'provider-share', resourceId: 'share-1', server: 'https://relay.example',
  networkId: 'public:test', rootPublicKey: root.signingKey, hostDeviceId: 'device-a', region: 'global',
};
const privateRoute: AgentNetSharingRoute = { ...base, v: 3, networkId: 'private:test', resourceId: 'share-2' };
const check = () => {};
const legacy = {} as ProviderShareApi;

function gate() {
  let pass!: () => void;
  const ready = new Promise<void>(resolve => { pass = resolve; });
  return { pass, ready };
}

function fixture(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sharing-lane-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const state = {
    held: false, hold: 0, policy: 0, owner: 'owner', ownerGeneration: 2, admitted: true,
    encrypt: check, corrupt: false, key: 'fake-a', forgotten: [] as string[], legacySends: 0,
  };
  const admission = {
    profile,
    assertCurrent() { if (!state.admitted) throw new Error('lease lost'); },
  };
  const authority = createShareWriteAuthority({
    lease: () => admission, leaseProfile: () => profile, isProfileHeld: () => state.held,
    shareScope: () => 'scope', deliveryScope: () => 'delivery',
    ownerStamp: () => ({ dataOwnerId: state.owner, ownerGeneration: state.ownerGeneration }),
    policyGeneration: () => state.policy, holdGeneration: () => state.hold,
    isAuthenticated: () => true, isBoundaryPending: () => false,
  });
  const writer = createShareWriter({ authority, admission: () => admission });
  const codec = {
    encrypt(plain: string) {
      state.encrypt();
      return state.corrupt ? 'damaged' : state.key + ':' + Buffer.from(plain).toString('base64');
    },
    decrypt(cipher: string) {
      if (!cipher.startsWith(state.key + ':')) throw new Error('synthetic key mismatch');
      return Buffer.from(cipher.slice(state.key.length + 1), 'base64').toString();
    },
  };
  const life = new AbortController();
  const owner = state.owner, device = 'device-b';
  const current = { epoch: { owner, ownerGeneration: 2, device, codec, signal: life.signal } as ShareVaultEpoch | null };
  const session = createShareVaultSession({ writer, current: () => current.epoch });
  t.after(session.retire);
  const file = (version: 2 | 3) => ownerScopedPath(profile, owner, 'device-link-relay', 'agent-net', 'sharing-v' + version + '.enc');
  const network: VaultRouteSources['network'] = {
    service: () => base, allowLegacy: () => false, encryptedActive: () => true,
    member: () => null, app: 'cindy', realm: 'global', displayName: () => null,
    serverRoot: 'https://service.example',
    fetch: async () => { throw new Error('unexpected fetch'); },
    createWebSocket: () => { throw new Error('unexpected socket'); },
    identityCard: async () => { throw new Error('unexpected identity request'); },
  };
  const sources: VaultRouteSources = {
    network, captureRead: () => check,
    legacy: guard => ({
      async revokeLink() { guard(); state.legacySends++; },
    }) as unknown as ProviderShareApi,
    extras: {
      identityCard: async () => 'synthetic',
      failed(error) { throw error; },
      forgetMember(id) { state.forgotten.push(id); },
    },
  };
  const use = createVaultRoutes(session, profile, [file(2), file(3)], sources, () => admission.assertCurrent);
  const saved = (version: 2 | 3 = 2) => JSON.parse(codec.decrypt(fs.readFileSync(file(version), 'utf8'))) as SharingVaultFile;
  const aliases = (write: (ports: ProviderShareAliasPorts) => void) => use(check, async ports => write(ports.link.aliasPorts(check)));
  const tasks = (guard = check) => createHostAgentNetShareRoutes({ profile, owner, device, codec, network, check: guard });
  return { writer, life, session, state, use, aliases, tasks, saved, file, current, codec, sources };
}

test('the shared task lane serializes the entire read modify write for both vault versions', async t => {
  for (const route of [base, privateRoute]) {
    const f = fixture(t);
    const inside = gate(), resume = gate();
    const task = f.writer.transact(f.file(route.v), async tx => {
      const core = f.tasks(tx.check);
      core.routes('shared-task');
      inside.pass();
      await resume.ready;
      core.remember({ ...route, kind: 'shared-task' });
    });
    await inside.ready;
    let ran = false;
    const queued = f.aliases(ports => {
      ran = true;
      ports.rememberHost(route.resourceId, route);
    });
    await Promise.resolve();
    assert.equal(ran, false);
    resume.pass();
    await Promise.all([task, queued]);
    assert.deepEqual(f.saved(route.v).routes.map(row => row.kind), ['shared-task', 'provider-share']);
    assert.equal(f.writer.state().lanes, 0);
  }
});

test('a waiting share writer observes the previous alias and preserves unrelated services', async t => {
  const f = fixture(t);
  const inside = gate(), resume = gate();
  const first = f.use(check, async ports => {
    const p = ports.link.aliasPorts(check);
    p.rememberService(base);
    p.rememberHost(base.resourceId, base);
    inside.pass();
    await resume.ready;
    p.rememberAliases(base, { invitations: ['a'] });
  });
  await inside.ready;
  const second = f.aliases(p => {
    assert.equal(p.alias('invitations', 'a')?.resourceId, base.resourceId);
    p.rememberAliases(base, { invitations: ['b', 'a'], requests: ['r'] });
  });
  resume.pass();
  await Promise.all([first, second]);
  const doc = f.saved();
  assert.equal(doc.services?.length, 1);
  assert.deepEqual(doc.routes[0].aliases, { invitations: ['a', 'b'], requests: ['r'] });
});

test('owner link and guest invitation use the existing alias API and keep the guest seed until retirement', async t => {
  const f = fixture(t);
  await f.use(check, async ports => {
    const owner: ProviderShareOwnerAgentNet = ports.agentNet;
    const guestRoutes: ProviderShareGuestLocalAgentNet = ports.guest;
    const linkRoutes: ProviderShareOwnerLinkRoutes = ports.link;
    assert.equal(owner.active(), true);
    assert.equal(ports.agentNet.allowsLegacy(), false);
    assert.equal(ports.guest.allowLegacy(), false);
    const guest = guestRoutes.routes(check);
    const invitation = 'A'.repeat(43);
    const link = linkRoutes.linkFor(base, invitation);
    const parsed = guest.invitationRoute(link, 'provider-share');
    assert.equal(parsed?.invitation, invitation);
    const p = guest.providerShareAliasPorts(legacy, f.sources.extras);
    const member = p.rememberGuest(parsed!.route, 'member-a');
    assert.ok(member.seed);
    p.rememberAliases(member, { members: ['member-a'] });
    assert.equal(p.rememberGuest(parsed!.route, 'member-a').seed, member.seed);
    assert.deepEqual(ports.agentNet.alias('members', 'member-a'), p.route(base.resourceId));
    p.forgetMember('member-a', member);
    p.retireGuest(base.resourceId);
    assert.equal(p.route(base.resourceId)?.retired, true);
    assert.notEqual(p.rememberGuest(parsed!.route, 'member-a').seed, member.seed);
  });
  assert.deepEqual(f.state.forgotten, ['member-a']);
  assert.equal(f.saved().routes[0].retired, false);
});

test('rotating a guest membership produces a fresh seed without replacing the shared vault key', async t => {
  const f = fixture(t);
  await f.aliases(p => p.rememberGuest(base, 'member-a'));
  const before = f.saved();
  await f.aliases(p => p.rememberGuest(base, 'member-b'));
  const after = f.saved();
  assert.equal(after.seed, before.seed);
  assert.notEqual(after.routes[0].seed, before.routes[0].seed);
  assert.equal(after.routes[0].memberId, 'member-b');
});

test('cross-version alias collisions and changed origins cannot steal an existing alias', async t => {
  const f = fixture(t);
  await f.aliases(p => p.rememberAliases(base, { requests: ['r'] }));
  await assert.rejects(f.aliases(p => p.rememberAliases(privateRoute, { requests: ['r'] })), /ROUTE_CONFLICT/);
  await assert.rejects(f.aliases(p => p.rememberAliases({ ...base, hostDeviceId: 'foreign' }, { requests: ['x'] })), /ROUTE_CONFLICT/);
  await assert.rejects(f.aliases(p => p.rememberGuest({ ...privateRoute, aliases: { requests: ['r'] } })), /ROUTE_CONFLICT/);
  assert.equal(fs.existsSync(f.file(3)), false);
  assert.deepEqual(f.saved().routes[0].aliases?.requests, ['r']);
});

test('conflicting aliases already on disk fail closed before command dispatch', async t => {
  const f = fixture(t);
  const aliases = { members: ['id'] };
  f.tasks().remember({ ...base, aliases });
  f.tasks().remember({ ...privateRoute, aliases });
  let called = false;
  await assert.rejects(f.use(check, async () => { called = true; }), /ROUTE_CONFLICT/);
  assert.equal(called, false);
});

test('a view released while queued cannot read or write under a fresh document', async t => {
  const f = fixture(t), view = f.writer.openView();
  const entered = gate(), resume = gate();
  const task = f.writer.transact(f.file(2), async () => { entered.pass(); await resume.ready; });
  await entered.ready;
  let called = false;
  const work = f.use(check, async () => { called = true; }, view);
  view.release();
  resume.pass();
  await task;
  await assert.rejects(work);
  assert.equal(called, false);
  await f.aliases(p => p.rememberHost(base.resourceId, base));
});

test('same-file recursion refuses immediately and releases both lanes for a later command', async t => {
  const f = fixture(t);
  await f.use(check, async () => {
    await assert.rejects(f.use(check, async () => undefined), /already open/);
  });
  assert.equal(f.writer.state().lanes, 0);
  await f.aliases(p => p.rememberService(base));
  assert.equal(f.saved().services?.length, 1);
});

test('a writer bound to a different owner generation never enters the callback', async t => {
  const f = fixture(t);
  f.state.ownerGeneration++;
  await assert.rejects(f.use(check, async () => assert.fail()), /UNAVAILABLE/);
  assert.equal(f.writer.state().lanes, 0);
});

test('a replaced ciphertext inside encryption cannot be overwritten by an automatic alias retry', async t => {
  const f = fixture(t);
  await f.aliases(p => p.rememberHost(base.resourceId, base));
  const newer = f.codec.encrypt(JSON.stringify({ ...f.saved(), services: [base] }));
  f.state.encrypt = () => fs.writeFileSync(f.file(2), newer);
  await assert.rejects(f.aliases(p => p.rememberAliases(base, { requests: ['late'] })), /ROUTE_CHANGED/);
  assert.equal(fs.readFileSync(f.file(2), 'utf8'), newer);
});

for (const failure of ['other key', 'malformed', 'bad ciphertext', 'duplicate resource'] as const) {
  test('both versions are checked before fallback or dispatch: ' + failure, async t => {
    const f = fixture(t);
    await f.aliases(p => p.rememberHost(privateRoute.resourceId, privateRoute));
    if (failure === 'other key') f.state.key = 'fake-b';
    if (failure === 'malformed') fs.writeFileSync(f.file(3), f.codec.encrypt('{"version":3}'));
    if (failure === 'bad ciphertext') fs.writeFileSync(f.file(3), 'invalid');
    if (failure === 'duplicate resource') {
      const doc = { version: 2, seed: 'A'.repeat(43), routes: [{ ...base, resourceId: privateRoute.resourceId }] };
      fs.writeFileSync(f.file(2), f.codec.encrypt(JSON.stringify(doc)));
    }
    const before = fs.readFileSync(f.file(3));
    let entered = false;
    await assert.rejects(f.use(check, async () => { entered = true; }), /UNREADABLE|CONFLICT/);
    assert.equal(entered, false);
    assert.deepEqual(fs.readFileSync(f.file(3)), before);
    assert.equal(f.state.legacySends, 0);
  });
}

for (const failure of ['hold', 'hold cycle', 'policy', 'lease', 'owner', 'key epoch', 'bad encryption', 'retired', 'caller'] as const) {
  test('the last publication check rejects ' + failure, async t => {
    const f = fixture(t);
    await f.aliases(p => p.rememberHost(base.resourceId, base));
    const before = fs.readFileSync(f.file(2));
    let allowed = true;
    f.state.encrypt = () => {
      switch (failure) {
        case 'hold': f.state.held = true; break;
        case 'hold cycle': f.state.hold++; break;
        case 'policy': f.state.policy++; break;
        case 'lease': f.state.admitted = false; break;
        case 'owner': f.state.owner = 'other'; break;
        case 'key epoch': f.current.epoch = { ...f.current.epoch! }; break;
        case 'bad encryption': f.state.corrupt = true; break;
        case 'retired': f.life.abort(); break;
        case 'caller': allowed = false; break;
      }
    };
    const caller = () => { if (!allowed) throw new Error('closed'); };
    await assert.rejects(f.use(caller, async ports => {
      ports.link.aliasPorts(check).rememberAliases(base, { members: ['late'] });
    }));
    assert.deepEqual(fs.readFileSync(f.file(2)), before);
    assert.equal(f.writer.state().lanes, 0);
  });
}

test('a committed alias receipt survives a pure hold but not ownership replacement', async t => {
  const f = fixture(t);
  const outcome = await f.use(check, async ports => {
    ports.link.aliasPorts(check).rememberHost(base.resourceId, base);
    f.state.held = true;
    f.state.hold++;
    return 'published';
  });
  assert.equal(outcome, 'published');
  await assert.rejects(f.use(check, async () => 1));
  f.state.held = false;
  await assert.rejects(f.use(check, async ports => {
    ports.link.aliasPorts(check).rememberService(base);
    f.state.ownerGeneration++;
    return 'stale';
  }));
  assert.equal(f.saved().services?.length, 1);
});

test('an escaped alias adapter, dispatch check, and legacy API cannot outlive their transaction', async t => {
  const f = fixture(t);
  const stale = await f.use(check, async ports => {
    const p = ports.link.aliasPorts(check);
    return { p, scope: p.captureScope(), check: ports.check, guest: ports.guest };
  });
  assert.equal(stale.scope.isCurrent(), false);
  assert.throws(stale.check);
  assert.throws(() => stale.p.rememberHost(base.resourceId, base));
  assert.throws(() => stale.guest.allowLegacy());
  await assert.rejects(stale.p.legacy.revokeLink('invitation'));
  assert.equal(f.state.legacySends, 0);
});

test('the owner dispatch check can query aliases again and blocks late writes', async t => {
  const f = fixture(t);
  let allow = true;
  await f.use(check, async ports => {
    const p = ports.link.aliasPorts(() => {
      ports.agentNet.alias('requests', 'request-a');
      if (!allow) throw new Error('lost caller');
    });
    p.rememberAliases(base, { requests: ['request-a'] });
    allow = false;
    assert.throws(() => p.rememberAliases(base, { requests: ['request-b'] }), /lost caller/);
  });
  assert.deepEqual(f.saved().routes[0].aliases?.requests, ['request-a']);
});

test('writer handover keeps old queued callbacks out of a replacement vault', async t => {
  const f = fixture(t);
  const entered = gate(), resume = gate();
  const inFlight = f.use(check, async ports => {
    entered.pass();
    await resume.ready;
    ports.link.aliasPorts(check).rememberService(base);
  });
  await entered.ready;
  const next = f.writer.handover({ stopOld: f.session.retire, confirmRetired: () => true });
  resume.pass();
  await assert.rejects(inFlight);
  assert.equal(await next, 'handed');
  assert.equal(fs.existsSync(f.file(2)), false);
  await assert.rejects(f.use(check, async () => true));
});

test('the same selected service is pinned for owner proof and link dispatch, with legacy blocked', async t => {
  const f = fixture(t);
  await f.use(check, async ports => {
    const links = ports.link.aliasPorts(check);
    assert.deepEqual(links.selectedRoute(), ports.agentNet.selectedRoute());
    await assert.rejects(links.legacy.revokeLink('invitation'), /CONFLICT/);
    assert.equal(f.state.legacySends, 0);
  });
});
