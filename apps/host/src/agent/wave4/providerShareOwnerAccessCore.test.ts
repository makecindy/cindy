import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, type ProviderShareOwned } from '@cindy/device-link';
import { createProviderShareOwnerAccessCore, type OwnerAccessScope } from './providerShareOwnerAccessCore.js';

const peer = providerShareGuestPeer('share-a', 'member-a', 'guest-one');
const another = providerShareGuestPeer('share-a', 'member-a', 'guest-two');
const unknown = providerShareGuestPeer('share-other', 'member-b', 'guest-two');
const request = { version: 1, includeUsage: true };
const access = { providerId: 'private-provider', shareId: 'share-a', memberId: 'member-a' };
const engine = 'acp-plugin:my-plugin:sample';

function setup() {
  const values = {
    owner: 'first', lifetime: 1, member: 1, snapshot: 1, policy: 1, now: 0, active: true, enabled: true,
    blocked: false, held: false, online: true, throws: false, loaded: true, offered: true,
    visibility: { quota: true, usage: true, revision: 1 },
  };
  const shares: ProviderShareOwned[] = [{
    shareId: access.shareId, providerId: access.providerId, providerLabel: 'Local', createdAt: '2026-11-01',
    hostDeviceId: 'private-device', requests: [],
    members: [{ memberId: access.memberId, status: 'active', displayName: 'Alice', avatarUrl: null,
      region: 'global', joinedAt: '2026-11-01' }],
  }];
  const calls = { history: 0, quota: 0, refresh: 0, plugin: 0, policy: [] as string[], members: [] as string[] };
  const wait = { history: async () => {}, quota: async () => {}, refresh: async () => {}, member: async () => {} };
  const scope: OwnerAccessScope = {
    scopeKey: () => values.owner,
    policyRevision: () => values.policy,
    remoteControlEnabled: () => values.enabled,
    captureOwner() {
      const epoch = values.lifetime;
      return () => { if (values.held || values.lifetime !== epoch) throw new Error('scope expired'); };
    },
    lifecycle: {
      loaded: () => values.loaded ? shares : null,
      accessStamp: () => String(values.snapshot),
      guestAccess(controller) {
        if (values.throws) throw new Error('authority unavailable');
        if (!values.loaded) return { denied: 'snapshot-not-loaded' };
        if (values.blocked) return { denied: 'member-cleanup-pending' };
        const parsed = parseProviderSharePeer(controller);
        if (parsed?.role !== 'guest' || !values.active || parsed.memberId !== access.memberId ||
            parsed.shareId !== access.shareId) return { denied: 'member-not-active' };
        return { access: { ...access } };
      },
      captureGuest(controller) {
        const grant = this.guestAccess(controller);
        if ('denied' in grant) throw new Error('no permission');
        const member = values.member;
        return { access: grant.access, assertCurrent() {
          if (!values.active || values.blocked || member !== values.member) throw new Error('retired member');
        } };
      },
      async refresh() { calls.refresh++; await wait.refresh(); },
    },
    models: {
      read() {
        if (values.throws) throw new Error('not readable');
        return { providerModels: ['model'] };
      },
      allows(provider, model, member) {
        calls.policy.push(member);
        return model === 'model' && member === access.memberId && provider === access.providerId;
      },
    },
    plugin: { offered: id => values.offered && id === engine, refresh() { calls.plugin++; } },
    insights: {
      owner: () => ({ displayName: values.owner, avatarUrl: null }),
      visibility: () => ({ ...values.visibility }),
      async history(providerId) {
        calls.history++;
        await wait.history();
        return {
          providerId, todayKey: '2026-11-04', coverageStart: null, self: { lastUsedAt: null, days: [] },
          members: [], relays: [],
        };
      },
      async quota() {
        calls.quota++;
        await wait.quota();
        return { group: false, partial: false, accounts: [] };
      },
      async budget(provider, member) {
        calls.members.push(provider + '/' + member);
        await wait.member();
        return { state: 'recorded', enabled: true, windowStart: '2026-11-01', windowEnd: '2026-11-07',
          nextWindowAt: 100, totalTokens: 5, recommendedModel: null, rules: [], modelUsage: [{ model: 'secret', tokens: 5 }] };
      },
      async tokenLimit(provider, member) {
        calls.members.push(provider + '/' + member);
        return { state: 'empty', enabled: false, windowStart: '2026-11-01', windowEnd: '2026-11-30',
          nextWindowAt: 100, usedTokens: 0, limitTokens: null, wouldBlock: false, blocked: false };
      },
    },
  };
  let live = scope;
  const port = createProviderShareOwnerAccessCore(() => values.online ? live : null, () => values.now);
  return { values, calls, wait, port, scope, replace() { live = { ...scope }; } };
}

test('only the authenticated guest gets its member policy and redacted insights', async () => {
  const { port, calls } = setup();
  assert.deepEqual(port.guestAccess(peer), access);
  assert.deepEqual(port.catalogGuestAccess(peer), access);
  assert.equal(port.denial(peer), null);
  assert.equal(port.hasShares(), true);
  assert.equal(port.modelAllowed(peer, 'other', 'model'), false);
  assert.equal(port.modelAllowed(unknown, access.providerId, 'model'), false);
  assert.equal(port.modelAllowed(peer, access.providerId, 'model'), true);
  assert.equal(port.modelAllowed(peer, access.providerId, 'other'), false);
  assert.equal(port.hasExplicitModelSelection(peer, access.providerId), true);
  assert.equal(port.hasExplicitModelSelection(peer, 'other'), false);
  assert.equal(port.hasExplicitModelSelection(unknown, access.providerId), false);
  assert.deepEqual(calls.policy, [access.memberId, access.memberId]);
  assert.deepEqual(port.remoteModels(access.providerId), ['model']);
  const result = await port.insights(peer, request);
  assert.equal(result.memberBudget?.totalTokens, 5);
  assert.equal(result.memberTokenLimit, null);
  assert.equal(result.usage?.parties.find(person => person.isYou)?.displayName, 'Alice');
  assert.equal(result.usage?.parties.find(person => person.isOwner)?.displayName, 'first');
  assert.doesNotMatch(JSON.stringify(result), /member-a|share-a|private-provider|private-device|modelUsage|secret/);
  assert.deepEqual(calls.members, ['private-provider/member-a', 'private-provider/member-a']);
  assert.equal(port.insightsCurrent(peer, result), true);
  assert.equal(port.insightsCurrent(another, result), false);
  assert.equal(port.insightsCurrent(peer, { ...result }), false);
  assert.equal(port.insightsCurrent(peer, null), false);
});

test('invalid requests and untrusted peers cannot select another provider or trigger a read', async () => {
  const { port, calls } = setup();
  for (const raw of [null, [], { version: 2, includeUsage: true }, { ...request, providerId: 'other' },
    { ...request, memberId: 'other' }, { version: 1, includeUsage: 1 }]) {
    await assert.rejects(port.insights(peer, raw), /INVALID_PARAMS/);
  }
  for (const controller of ['ordinary', providerShareHostPeer('share-a', 'self'), unknown]) {
    assert.equal(port.guestAccess(controller), null);
    assert.equal(port.catalogGuestAccess(controller), null);
    await assert.rejects(port.insights(controller, request));
  }
  assert.equal(calls.history + calls.quota + calls.members.length, 0);
});

test('missing runtime, stale scope, missing models and failed reads deny instead of exposing defaults', async () => {
  for (const key of ['online', 'held', 'enabled', 'throws', 'models'] as const) {
    const { values, port, scope } = setup();
    if (key === 'models') Reflect.deleteProperty(scope, 'models');
    else values[key] = !values[key];
    assert.equal(port.guestAccess(peer), null, key);
    assert.equal(port.catalogGuestAccess(peer), null, key);
    assert.equal(port.modelAllowed(peer, access.providerId, 'model'), false);
    assert.equal(port.hasExplicitModelSelection(peer, access.providerId), false);
    assert.deepEqual(port.remoteModels(access.providerId), []);
    await assert.rejects(port.insights(peer, request));
  }
});

test('missing insights sources deny before any history or quota reads', async () => {
  for (const key of ['visibility', 'owner', 'history', 'quota', 'budget', 'tokenLimit', 'insights']) {
    const { port, calls, scope } = setup();
    Reflect.deleteProperty(key === 'insights' ? scope : scope.insights!, key);
    await assert.rejects(port.insights(peer, request), /PERMISSION_DENIED/);
    assert.equal(calls.history + calls.quota + calls.members.length, 0);
  }
});

test('an unready roster and a blocked member retain their distinct recoverable denials', async () => {
  const { port, values } = setup();
  values.loaded = false;
  assert.equal(port.denial(peer), 'snapshot-not-loaded');
  assert.equal(port.hasShares(), false);
  values.loaded = true;
  values.blocked = true;
  assert.equal(port.denial(peer), 'member-cleanup-pending');
  assert.equal(port.catalogGuestAccess(peer), null);
  await assert.rejects(port.insights(peer, request));
  values.enabled = false;
  assert.equal(port.denial(peer), 'remote-control-off');
});

test('visibility restricts independently requested fields without disabling personal limits', async () => {
  const { port, values, calls } = setup();
  values.visibility.usage = false;
  values.visibility.quota = false;
  const hidden = await port.insights(peer, request);
  assert.deepEqual(hidden.status, { usage: 'disabled', quota: 'disabled' });
  assert.equal(hidden.memberBudget?.totalTokens, 5);
  assert.equal(calls.history + calls.quota, 0);
  values.visibility = { quota: true, usage: true, revision: 2 };
  const summary = await port.insights(peer, { ...request, includeUsage: false });
  assert.deepEqual(summary.status, { usage: 'not-requested', quota: 'ready' });
  assert.equal(calls.history, 0);
  assert.equal(calls.quota, 1);
});

test('a backend failure never includes the raw error or invalidates still authorized fields', async () => {
  const { port, wait } = setup();
  wait.history = async () => { throw new Error('private history failed'); };
  wait.quota = async () => { throw new Error('private quota failed'); };
  const result = await port.insights(peer, request);
  assert.deepEqual(result.status, { usage: 'unavailable', quota: 'unavailable' });
  assert.equal(result.usage, null);
  assert.equal(result.quota, null);
  assert.equal(result.memberBudget?.totalTokens, 5);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

const changes: Record<string, (f: ReturnType<typeof setup>) => void> = {
  revoke: f => { f.values.active = false; },
  cleanup: f => { f.values.blocked = true; },
  rejoin: f => { f.values.member++; },
  scope: f => { f.values.owner = 'second'; },
  accountABA: f => { f.values.lifetime++; },
  replacement: f => f.replace(),
  disconnect: f => { f.values.online = false; },
  hold: f => { f.values.held = true; },
  permission: f => { f.values.enabled = false; },
  policy: f => { f.values.policy++; },
  snapshot: f => { f.values.snapshot++; },
  visibilityABA: f => { f.values.visibility.revision += 2; },
};

for (const [kind, change] of Object.entries(changes)) {
  test('revokes in-flight and queued owner insights on ' + kind, async () => {
    const f = setup();
    const delivered = await f.port.insights(peer, request);
    const gate = Promise.withResolvers<void>();
    f.wait.quota = () => gate.promise;
    const pending = f.port.insights(peer, request);
    assert.equal(f.calls.quota, 2);
    change(f);
    gate.resolve();
    await assert.rejects(pending);
    assert.equal(f.port.insightsCurrent(peer, delivered), false);
  });
}

test('usage and member reads also retain their guest capture across suspension', async () => {
  for (const key of ['history', 'member'] as const) {
    const f = setup();
    const gate = Promise.withResolvers<void>();
    f.wait[key] = () => gate.promise;
    const pending = f.port.insights(peer, request);
    f.values.member++;
    gate.resolve();
    await assert.rejects(pending, /retired member/);
  }
});

test('concurrent readers share history only inside the same grant and owner generation', async () => {
  const { port, calls, values, replace } = setup();
  await Promise.all([port.insights(peer, request), port.insights(another, request)]);
  assert.equal(calls.history, 1);
  values.snapshot++;
  await port.insights(peer, request);
  assert.equal(calls.history, 2);
  values.policy++;
  await port.insights(peer, request);
  assert.equal(calls.history, 3);
  replace();
  await port.insights(peer, request);
  assert.equal(calls.history, 4);
  values.lifetime++;
  await port.insights(peer, request);
  assert.equal(calls.history, 5);
});

test('only eligible plugin providers on a live scope can request a refresh', () => {
  const { port, values, calls } = setup();
  port.refreshPluginEngine(engine);
  port.refreshPluginEngine('ordinary');
  values.offered = false;
  port.refreshPluginEngine(engine);
  values.offered = true;
  values.held = true;
  port.refreshPluginEngine(engine);
  assert.equal(calls.plugin, 1);
});

test('unknown guests share one demand refresh and observe the five second throttle', async () => {
  const { port, calls, values, wait } = setup();
  await port.ensureKnown('not-a-guest');
  await port.ensureKnown(providerShareHostPeer('share-a', 'host-one'));
  await port.ensureKnown(peer);
  assert.equal(calls.refresh, 0);
  const gate = Promise.withResolvers<void>();
  wait.refresh = () => gate.promise;
  const a = port.ensureKnown(unknown);
  const b = port.ensureKnown(unknown);
  assert.equal(calls.refresh, 1);
  gate.resolve();
  await Promise.all([a, b]);
  values.now = 4999;
  await port.ensureKnown(unknown);
  assert.equal(calls.refresh, 1);
  values.now++;
  await port.ensureKnown(unknown);
  assert.equal(calls.refresh, 2);
  values.enabled = false;
  values.now += 5000;
  await port.ensureKnown(unknown);
  assert.equal(calls.refresh, 2);
});

test('a pending demand refresh cannot authorize a different owner or poison its retry', async () => {
  const { port, wait, values, calls } = setup();
  const gate = Promise.withResolvers<void>();
  wait.refresh = () => gate.promise;
  const a = port.ensureKnown(unknown);
  values.owner = 'second';
  gate.resolve();
  await assert.rejects(a);
  wait.refresh = async () => { throw new Error('offline'); };
  await assert.rejects(port.ensureKnown(unknown), /offline/);
  wait.refresh = async () => {};
  await port.ensureKnown(unknown);
  assert.equal(calls.refresh, 3);
  values.lifetime++;
  await port.ensureKnown(unknown);
  assert.equal(calls.refresh, 4);
});
