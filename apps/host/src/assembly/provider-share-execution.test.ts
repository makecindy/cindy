import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import {
  decideProviderShareReshare, pruneProviderShareReshares, readProviderShareReshares, syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost, type RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { captureGuestRequestUsage, guestProviderRouteForToken } from '../../../desktop/src/main/maker-host/guest-provider-route-store.js';
import { createHostOwnedShareSnapshot } from '../agent/provider-share-owned.js';
import { createShareLifecycleCore } from '../agent/wave4/providerShareLifecycleCore.js';
import type { ShareExecutionScope } from '../agent/wave4/providerShareExecutionCore.js';
import { createHostProviderShareOwnerAccess } from './provider-share-owner-access.js';
import { createHostProviderShareExecution } from './provider-share-execution.js';

const provider = 'openai';
const member = 'member-one';
const share = 'share-one';
const peer = providerShareGuestPeer(share, member, 'guest-device');
const other = providerShareGuestPeer(share, member, 'other-device');
const carol = { key: 'a'.repeat(32), name: 'Carol' };
const david = { key: 'b'.repeat(32), name: 'David' };
const batch = { id: 'd'.repeat(24), count: 2, index: 0 };
const joined = '2026-10-07T01:00:00Z';
const view = {
  id: provider, name: 'OpenAI', agents: ['codex'], connected: true, auth: { method: 'oauth', native: 'codex' },
  models: { codex: ['allowed', 'premium', 'hidden'].map(id => ({ id, name: id, disabled: id === 'hidden', efforts: [], defaultEffort: null })) },
  routing: { codex: {} },
} as unknown as ProviderView;
const sample = {
  kind: 'codex' as const, providerId: provider, memberKey: 'local',
  samples: [{ model: 'premium', inputTokens: 80, outputTokens: 30, turns: 1, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }],
};
const route = {
  controller: peer, kind: 'codex' as const, providerId: provider, sessionId: 'guest-session',
  hostSessionId: 'host-session', isCurrent: () => true,
};

function barrier() {
  let release!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  return { open, release };
}

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-execution-'));
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'owner-test', true);
  const state = { owner: 1, hold: 1, writer: 1, held: false, policy: 0, enabled: true, remote: true, online: true };
  const rows: ProviderShareOwned[] = [{
    shareId: share, providerId: provider, providerLabel: 'private', hostDeviceId: 'owner-device',
    createdAt: joined, requests: [],
    members: [{ memberId: member, displayName: 'Guest', avatarUrl: null, region: 'global', status: 'active', joinedAt: joined }],
  }];
  const calls: string[] = [];
  const key = () => 'owner-' + state.owner;
  const captureOwner = () => {
    const owner = key();
    return () => { if (owner !== key() || !state.online) throw new Error('retired owner'); };
  };
  const usageFile = path.join(dir, 'remote-agent', 'provider-share-usage.json');
  const usage = createProviderShareUsageStore(usageFile);
  const models = createRemoteModelAccessStore({ filePath: () => path.join(dir, 'models.json'), scopeKey: key });
  const lifecycle = createShareLifecycleCore({
    userDataDir: dir,
    connected: () => state.online,
    scope: () => ({ key: key(), ownerScope: key(), deviceId: 'owner-device' }),
    onBoundary: () => () => {},
    onMembershipChange: () => () => {},
    effects: {
      activeControllers: () => [],
      async abortControllers() {},
      async purgeControllers(_match, _strict, check) { check(); },
      async forgetDirect(_target, check) { check(); return true; },
      async pruneReshares(match, check) { await execution.membership.pruneReshares(match, check); },
      async reconcileLinked(_roster, check) { check(); },
      async withWriter(work) { await work(captureOwner()); },
    },
    openUsage: transactionCheck => createProviderShareUsageStore(usageFile, { transactionCheck }),
    openSnapshot: hooks => createHostOwnedShareSnapshot({
      lifecycle: hooks, memberReady: hooks.events.memberReady,
      selfDeviceId: () => 'owner-device', remoteControlEnabled: () => state.remote,
      providerRemote: id => id === provider && state.enabled,
      profileHoldGeneration: () => state.hold, isProfileHeld: () => state.held,
      ownerScopeKey: key, shareOwnerKey: key, ownerLifetime: () => state.owner,
      isAuthenticated: hooks.current, isBoundaryPending: () => false,
      async listOwned() { return structuredClone(rows); },
    }),
  });
  const base = { lifecycle, models, scopeKey: key, captureOwner, policyRevision: () => state.policy, remoteControlEnabled: () => state.remote };
  const access = createHostProviderShareOwnerAccess(() => base);
  const scope: ShareExecutionScope = {
    lifecycle, models, access, usage, captureOwner, ownerLifetime: () => state.owner, policyRevision: base.policyRevision,
    captureWritable() {
      const writer = state.writer;
      return () => { if (state.held || state.writer !== writer) throw new Error('writer expired'); };
    },
    readProviders: async () => [view],
    providerAllowed: id => state.enabled && id === provider,
    modelAvailable: () => true,
    reshares: {
      read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
      requested(records) { calls.push('request-' + records.length); },
      changed() { calls.push('changed'); },
      async abortRuns(match, id) {
        assert.equal(match(peer), true);
        assert.equal(match(other), false);
        calls.push('abort-' + id);
      },
      warn() { calls.push('warn'); },
    },
  };
  let live: ShareExecutionScope | null = scope;
  const execution = createHostProviderShareExecution(() => live);
  const host = (decisions?: RemoteAgentHostDeps['decisions']) => {
    const remote = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      ...execution.guest, decisions, isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unexpected start'); },
      captureOwner: key, isOwnerCurrent: owner => owner === key(),
      isControllerAuthorized: id => access.guestAccess(id) !== null,
      controllerTrust: () => 'guest', runsRoot: path.join(dir, 'runs'),
    });
    t.after(() => remote.dispose());
    return remote;
  };
  t.after(async () => {
    await lifecycle.stop();
    await usage.flush();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await lifecycle.start();
  assert.equal(access.guestAccess(peer)?.providerId, provider);
  return {
    ...execution.guest, state, rows, models, scope, usage, lifecycle, calls, host, membership: execution.membership,
    replace: (next: ShareExecutionScope | null) => { live = next; },
    totals: () => usage.memberTokenSnapshot(new Set([share]), provider, member).models,
  };
}

test('execution assembly has no production importer, registered channel or installed writer', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-execution|createHostProviderShareExecution|createProviderShareExecutionCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['agent/wave4/providerShareExecutionCore.ts', 'assembly/provider-share-execution.ts',
    'assembly/provider-share-guest-runtime.ts'].map(file => path.normalize(file)));
  for (const file of readers) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /setProviderShareAccess|installProviderShareUsageStore|setProviderShareReshareEvents/);
  }
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  const { guest } = createHostProviderShareExecution(() => null);
  assert.equal(guest.providerAccess.isAllowed(provider, peer, 'allowed'), false);
  assert.equal(guest.reshare.canUse(peer), false);
  assert.throws(() => guest.captureGuestExecution(peer));
});

test('execution pins the shared provider and applies both model selections', async t => {
  const f = await setup(t);
  const a = f.providerAccess;
  assert.equal(await a.resolve('codex', 'allowed', null, peer), provider);
  assert.equal(await a.resolve('codex', 'other', null, peer), null);
  assert.equal(await a.resolve('codex', 'allowed', 'other', peer), null);
  assert.equal(a.isAllowed(provider, 'owner-device', 'allowed'), false);
  assert.equal(a.isAllowed(provider, providerShareGuestPeer('unknown', member, 'other'), 'allowed'), false);
  assert.equal(a.restricted(provider, peer), false);
  await f.models.set(provider, ['allowed', 'premium'], undefined, () => {});
  await f.models.set(provider, ['allowed'], member, () => {});
  assert.equal(a.isAllowed(provider, peer, 'premium'), false);
  assert.equal(a.restricted(provider, peer), true);
  assert.deepEqual(await a.models('codex', provider, peer), ['allowed']);
  assert.deepEqual(await a.models('codex', 'other', peer), []);
  f.scope.providerAllowed = () => false;
  assert.equal(a.isAllowed(provider, peer, 'allowed'), false);
});

test('usage is attributed to the exact guest and the original provider, enforcing 30-day caps', async t => {
  const f = await setup(t);
  const receipt = f.captureGuestExecution(peer);
  assert.throws(() => receipt.recordGuestUsage(other, sample));
  assert.throws(() => receipt.recordGuestUsage(peer, { ...sample, providerId: 'other' }));
  assert.deepEqual(f.totals(), []);
  await f.models.setTokenLimit(provider, member, { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 }, () => {});
  receipt.recordGuestUsage(peer, sample);
  assert.deepEqual(f.totals(), [{ model: 'premium', tokens: 110 }]);
  assert.throws(() => f.providerAccess.isAllowed(provider, peer, 'allowed'), /MEMBER_TOKEN_LIMIT_PAUSED/);
  await assert.rejects(f.providerAccess.resolve('codex', 'allowed', provider, peer), /MEMBER_TOKEN_LIMIT_PAUSED/);
});

test('7-day budget denial does not block an unrelated model', async t => {
  const f = await setup(t);
  await f.models.set(provider, ['allowed', 'premium'], member, () => {}, {
    basis: 'member-input-output-7d', enabled: true, recommendedModel: 'allowed',
    rules: [{ id: 'rule', models: ['premium'], maxPercent: 50 }],
  });
  f.captureGuestExecution(peer).recordGuestUsage(peer, sample);
  assert.throws(() => f.providerAccess.isAllowed(provider, peer, 'premium'), /MEMBER_BUDGET_PAUSED/);
  assert.equal(f.providerAccess.isAllowed(provider, peer, 'allowed'), true);
});

test('the actual guest route meters a request only once and releases its token', async t => {
  const f = await setup(t);
  const bound = await f.bindGuestProviderRoute(route);
  assert.ok(bound);
  t.after(() => bound.release());
  assert.equal(bound.receiptMetering, true);
  assert.deepEqual(bound.modelIds, ['allowed', 'premium']);
  assert.equal(await bound.allowsModel?.('allowed'), true);
  const receipt = captureGuestRequestUsage(route.hostSessionId, 'allowed');
  assert.ok(receipt);
  const frame = { usage: { input_tokens: 10, output_tokens: 4 } };
  receipt(frame);
  receipt(frame);
  assert.deepEqual(f.totals(), [{ model: 'allowed', tokens: 14 }]);
  const late = captureGuestRequestUsage(route.hostSessionId, 'premium');
  f.state.writer++;
  late?.(frame);
  assert.equal(await bound.allowsModel?.('allowed'), false);
  assert.deepEqual(f.totals(), [{ model: 'allowed', tokens: 14 }]);
  bound.release();
  assert.equal(guestProviderRouteForToken(bound.routeToken), null);
});

for (const boundary of ['owner', 'policy', 'member', 'scope', 'stop'] as const) {
  test('in-flight lookup, route and receipt expire across ' + boundary, async t => {
    const f = await setup(t);
    const read = barrier();
    f.scope.readProviders = async () => { await read.open; return [view]; };
    const receipt = f.captureGuestExecution(peer);
    const lookup = f.providerAccess.resolve('codex', 'allowed', provider, peer);
    const list = f.providerAccess.models('codex', provider, peer);
    const bind = f.bindGuestProviderRoute(route);
    if (boundary === 'owner') f.state.owner++;
    if (boundary === 'policy') f.state.policy++;
    if (boundary === 'scope') f.replace({ ...f.scope });
    if (boundary === 'member') {
      f.rows[0]!.members[0]!.joinedAt = '2026-11-08T00:00:00Z';
      await f.lifecycle.refresh();
    }
    if (boundary === 'stop') await f.lifecycle.stop();
    read.release();
    assert.equal(await lookup, null);
    assert.deepEqual(await list, []);
    assert.equal(await bind, null);
    assert.equal(receipt.current(), false);
    assert.throws(() => receipt.recordGuestUsage(peer, sample));
    assert.deepEqual(f.totals(), []);
  });
}

test('delayed relay model approval cannot override a revoked share', async t => {
  const f = await setup(t);
  const started = barrier(), reply = barrier();
  const bound = await f.bindGuestProviderRoute({
    ...route, relayModelAccess: { models: ['allowed'], async allows() { started.release(); await reply.open; return true; } },
  });
  assert.ok(bound);
  t.after(() => bound.release());
  assert.deepEqual(bound.modelIds, ['allowed']);
  const allowed = bound.allowsModel!('allowed');
  await started.open;
  f.state.policy++;
  reply.release();
  assert.equal(await allowed, false);
});

test('missing authorization, writer or usage ports never default to owner access', async t => {
  const f = await setup(t);
  for (const field of ['captureWritable', 'readProviders', 'models', 'usage', 'access', 'lifecycle'] as const) {
    f.replace({ ...f.scope, [field]: undefined } as unknown as ShareExecutionScope);
    assert.equal(await f.bindGuestProviderRoute(route), null);
    assert.equal(f.providerAccess.restricted(provider, peer), true);
    assert.throws(() => f.captureGuestExecution(peer));
  }
  f.replace({ ...f.scope, access: { ...f.scope.access, modelAllowed: undefined } });
  assert.equal(f.providerAccess.isAllowed(provider, peer, 'allowed'), false);
  f.replace({ ...f.scope, policyRevision: undefined } as unknown as ShareExecutionScope);
  assert.equal(f.reshare.canUse(peer), false);
});

test('runHost uses the actual store and only allows explicitly approved people on the reporting device', async t => {
  const f = await setup(t);
  const host = f.host();
  const sync = (entries: typeof carol[]) => host.handle(peer, { op: 'reshare', entries });
  assert.deepEqual(await sync([carol]), { entries: [{ key: carol.key, state: 'pending' }] });
  assert.equal(f.reshare.allows(peer, carol.key), false);
  await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
  assert.equal(f.reshare.allows(peer, carol.key), true);
  assert.equal(f.reshare.allows(other, carol.key), false);
  assert.equal(f.reshare.allows(peer, undefined), false);
  f.state.enabled = false;
  assert.equal(f.reshare.allows(peer, carol.key), false);
  f.state.enabled = true;
  await sync([]);
  assert.equal(f.reshare.allows(peer, carol.key), false);
  assert.deepEqual(f.calls, ['request-1', 'abort-' + carol.key, 'changed']);
});

test('out of order batches commit once and conflicting duplicates cannot publish', async t => {
  const f = await setup(t);
  const src = { ...david };
  const last = { ...batch, index: 1 };
  const partial = f.reshare.sync(peer, [src], last);
  src.name = 'changed after submission';
  assert.equal((await partial).batch?.complete, false);
  await assert.rejects(f.reshare.sync(peer, [carol], last), /conflicting/);
  assert.equal(readProviderShareReshares().length, 0);
  const result = await f.reshare.sync(peer, [carol], batch);
  assert.equal(result.batch?.complete, true);
  assert.deepEqual(readProviderShareReshares().map(record => record.name), ['Carol', 'David']);
  assert.equal((await f.reshare.sync(peer, [david], last)).batch?.complete, true);
  assert.deepEqual(f.calls, ['request-2']);
});

test('new membership and policy epochs cannot finish previous partial reshares', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol], batch);
  f.state.policy++;
  assert.equal((await f.reshare.sync(peer, [david], { ...batch, index: 1 })).batch?.complete, false);
  f.rows[0]!.members[0]!.joinedAt = '2026-11-08T00:00:00Z';
  await f.lifecycle.refresh();
  assert.equal((await f.reshare.sync(peer, [carol], batch)).batch?.complete, false);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(readProviderShareReshares(), []);
});

test('a writer generation invalidates incomplete and completed reshare batches', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol], batch);
  f.state.writer++;
  const last = { ...batch, index: 1 };
  assert.equal((await f.reshare.sync(peer, [david], last)).batch?.complete, false);
  assert.deepEqual(readProviderShareReshares(), []);
  assert.equal((await f.reshare.sync(peer, [carol], batch)).batch?.complete, true);
  f.state.writer++;
  assert.equal((await f.reshare.sync(peer, [david], last)).batch?.complete, false);
});

test('a smaller newer snapshot cancels any earlier partial batch', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol], batch);
  await f.reshare.sync(peer, []);
  assert.equal((await f.reshare.sync(peer, [david], { ...batch, index: 1 })).batch?.complete, false);
  assert.deepEqual(readProviderShareReshares(), []);
});

for (const boundary of ['hold', 'store', 'policy', 'rejoin'] as const) {
  test('deferred and queued writes lose admission after ' + boundary, async t => {
    const f = await setup(t);
    const started = barrier(), unlock = barrier();
    let writes = 0;
    f.scope.reshares.sync = async (...args) => {
      writes++;
      started.release();
      await unlock.open;
      return syncProviderShareReshare(...args);
    };
    const first = f.reshare.sync(peer, [carol]);
    await started.open;
    const second = f.reshare.sync(peer, [david]);
    if (boundary === 'hold') f.state.writer++;
    if (boundary === 'store') f.scope.reshares = { ...f.scope.reshares };
    if (boundary === 'policy') f.state.policy++;
    if (boundary === 'rejoin') {
      f.rows[0]!.members[0]!.joinedAt = '2026-11-01T00:00:00Z';
      await f.lifecycle.refresh();
    }
    unlock.release();
    await Promise.all([assert.rejects(first), assert.rejects(second)]);
    assert.equal(writes, 1);
    assert.deepEqual(readProviderShareReshares(), []);
    assert.deepEqual(f.calls, []);
  });
}

test('after publication, a stale request cannot notify the new owner or deliver its answer', async t => {
  const f = await setup(t);
  f.scope.reshares.sync = async (...args) => {
    const result = await syncProviderShareReshare(...args);
    f.state.owner++;
    return result;
  };
  await assert.rejects(f.reshare.sync(peer, [carol]));
  assert.equal(readProviderShareReshares().length, 1);
  assert.deepEqual(f.calls, []);
});

test('revoked members cannot keep an approved route and cleanup waits for abort', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol]);
  await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
  const entered = barrier(), release = barrier();
  f.scope.reshares.abortRuns = async (match, key) => {
    assert.equal(key, carol.key);
    assert.ok(match(peer));
    entered.release();
    await release.open;
  };
  let done = false;
  const cleanup = f.membership.pruneReshares(item => item.memberId === member, () => {}).then(() => { done = true; });
  await entered.open;
  assert.equal(done, false);
  assert.equal(f.reshare.allows(peer, carol.key), false);
  release.release();
  await cleanup;
  assert.deepEqual(f.calls, ['request-1', 'changed']);
});

test('unavailable abort and expired cleanup guards refuse before changing consent', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol]);
  const store = f.scope.reshares;
  f.scope.reshares = { ...store, abortRuns: undefined } as unknown as typeof store;
  assert.equal(f.reshare.canUse(peer), false);
  await assert.rejects(f.reshare.sync(peer, []));
  f.scope.reshares = store;
  store.prune = async (...args) => {
    f.state.writer++;
    return pruneProviderShareReshares(...args);
  };
  await assert.rejects(f.membership.pruneReshares(() => true, () => {}));
  assert.equal(readProviderShareReshares().length, 1);
});

test('runHost discards the result of a decision list after sharing is disabled and reopened', async t => {
  const f = await setup(t);
  const started = barrier(), done = barrier();
  const host = f.host({
    async list() { started.release(); await done.open; return []; },
    async run() { throw new Error('unexpected run'); },
  });
  const job = host.handle(peer, { op: 'decisions', action: 'list' });
  await started.open;
  f.state.policy++;
  done.release();
  await assert.rejects(job);
});

test('replacing a guest route cannot reactivate a previous binding for the same task', async t => {
  const f = await setup(t);
  const first = await f.bindGuestProviderRoute(route);
  assert.ok(first);
  t.after(() => first.release());
  const second = await f.bindGuestProviderRoute(route);
  assert.ok(second);
  t.after(() => second.release());
  assert.equal(await first.allowsModel?.('allowed'), false);
  first.release();
  assert.equal(await second.allowsModel?.('allowed'), true);
});

test('runHost does not admit a guest open whose captured writer changed during provider lookup', async t => {
  const f = await setup(t);
  const started = barrier(), reply = barrier();
  f.scope.readProviders = async () => { started.release(); await reply.open; return [view]; };
  const host = f.host();
  const job = host.handle(peer, {
    op: 'open', runId: '11111111-1111-4111-8111-111111111111', agentKind: 'codex',
    payload: { json: {
      sessionId: 'task-1', virtualWorkspace: true, options: { model: 'allowed', providerId: provider },
      workspace: { workingDir: '/guest/proj', platform: 'darwin', shell: 'zsh' },
      projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
    } },
  });
  await started.open;
  f.state.writer++;
  reply.release();
  await assert.rejects(job, /REMOTE_AGENT_PROVIDER_NOT_ALLOWED|REMOTE_AGENT_UNAVAILABLE/);
  assert.deepEqual(f.totals(), []);
});

for (const stale of [false, true]) {
  test('runHost records only the captured generation of a decision, stale=' + stale, async t => {
    const f = await setup(t);
    const started = barrier(), reply = barrier(), recorded = barrier();
    const host = f.host({
      async list() { return []; },
      async run(_request, assertAllowed, _signal, onUsage) {
        assertAllowed();
        started.release();
        await reply.open;
        onUsage({ kind: 'codex', samples: sample.samples });
        recorded.release();
        return { ok: true, providerId: provider, model: 'allowed', answers: { q: { type: 'noul', noul: 0.9 } } };
      },
    });
    const requestId = '22222222-2222-4222-8222-222222222222';
    await host.handle(peer, {
      op: 'decisions', action: 'start', requestId, providerId: provider, model: 'allowed',
      questions: { q: { type: 'noul', instructions: 'Check' } }, state: 'hello',
    });
    await started.open;
    if (stale) f.state.policy++;
    reply.release();
    await recorded.open;
    assert.deepEqual(f.totals(), stale ? [] : [{ model: 'premium', tokens: 110 }]);
    if (stale) await assert.rejects(host.handle(peer, { op: 'decisions', action: 'read', requestId }));
  });
}

test('unrelated roster metadata must not end a task, reject its route or drop its receipt', async t => {
  const f = await setup(t);
  const receipt = f.captureGuestExecution(peer);
  const bound = await f.bindGuestProviderRoute(route);
  assert.ok(bound);
  t.after(() => bound.release());
  f.rows[0]!.providerLabel = 'new display label';
  f.rows[0]!.members[0]!.displayName = 'Updated';
  await f.lifecycle.refresh();
  assert.equal(receipt.current(), true);
  assert.equal(await bound.allowsModel?.('allowed'), true);
  receipt.recordGuestUsage(peer, sample);
  assert.deepEqual(f.totals(), [{ model: 'premium', tokens: 110 }]);
});

test('pausing and resuming the same membership invalidates previously admitted writes', async t => {
  const f = await setup(t);
  const receipt = f.captureGuestExecution(peer);
  f.rows[0]!.members[0]!.status = 'paused';
  await f.lifecycle.refresh();
  f.rows[0]!.members[0]!.status = 'active';
  await f.lifecycle.refresh();
  assert.equal(receipt.current(), false);
  assert.throws(() => receipt.recordGuestUsage(peer, sample));
  assert.ok(f.captureGuestExecution(peer).current());
});

test('a committed batch keeps its acknowledgment if only writer admission rotates afterwards', async t => {
  const f = await setup(t);
  f.scope.reshares.sync = async (...args) => {
    const result = await syncProviderShareReshare(...args);
    f.state.writer++;
    return result;
  };
  const result = await f.reshare.sync(peer, [carol], { ...batch, count: 1 });
  assert.equal(result.batch?.complete, true);
  assert.deepEqual(result.entries, [{ key: carol.key, state: 'pending' }]);
  assert.equal(readProviderShareReshares().length, 1);
  assert.deepEqual(f.calls, ['request-1']);
});

test('decisions list delivery rechecks the specific reshare consent', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol]);
  await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
  const started = barrier(), reply = barrier();
  const host = f.host({
    async list() { started.release(); await reply.open; return []; },
    async run() { throw new Error('unexpected run'); },
  });
  const list = host.handle(peer, { op: 'decisions', action: 'list', relay: david.key, reshareKey: carol.key });
  await started.open;
  await f.reshare.sync(peer, []);
  reply.release();
  await assert.rejects(list);
});

for (const revoked of [true, false]) {
  test('relay release settles once but returns no stale usage, revoked=' + revoked, async t => {
    const f = await setup(t);
    await f.reshare.sync(peer, [carol]);
    await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
    const complete = barrier();
    const host = f.host({
      async list() { return []; },
      async run(_request, assertAllowed, _signal, onUsage) {
        assertAllowed();
        onUsage({ kind: 'codex', samples: sample.samples });
        complete.release();
        return { ok: true, providerId: provider, model: 'allowed', answers: { q: { type: 'noul', noul: 0.9 } } };
      },
    });
    const key = { op: 'decisions', requestId: '33333333-3333-4333-8333-333333333333', relay: david.key };
    await host.handle(peer, {
      ...key, action: 'start', reshareKey: carol.key, providerId: provider, model: 'allowed',
      questions: { q: { type: 'noul', instructions: 'Check' } }, state: 'hello',
    });
    await complete.open;
    if (revoked) await f.reshare.sync(peer, []);
    const result = await host.handle(peer, { ...key, action: 'release' });
    assert.equal(Object.hasOwn(result as object, 'usage'), !revoked);
    assert.deepEqual(await host.handle(peer, { ...key, action: 'release' }), {});
  });
}

async function approvedReshare(t: TestContext) {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol]);
  await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
  const attempts: string[] = [];
  f.scope.reshares.abortRuns = async (match, id) => {
    assert.equal(match(peer), true);
    assert.equal(match(other), false);
    attempts.push(id);
    if (attempts.length === 1) throw new Error('interrupted');
  };
  return { ...f, attempts };
}

test('member cleanup retries failed aborts after the approval has already been deleted', async t => {
  const f = await approvedReshare(t);
  const prune = (id: string) => f.membership.pruneReshares(row => row.memberId === id, () => {});
  await assert.rejects(prune(member), /interrupted/);
  assert.deepEqual(readProviderShareReshares(), []);
  await prune('other');
  assert.deepEqual(f.attempts, [carol.key]);
  await prune(member);
  await prune(member);
  assert.deepEqual(f.attempts, [carol.key, carol.key]);
});

test('completed batch replay retries an interrupted abort without publishing twice', async t => {
  const f = await approvedReshare(t);
  const block = { ...batch, count: 1 };
  await f.reshare.sync(peer, [], block);
  assert.equal(f.reshare.allows(peer, carol.key), false);
  assert.deepEqual(f.attempts, [carol.key]);
  await f.reshare.sync(peer, [], block);
  await f.reshare.sync(peer, [], block);
  assert.deepEqual(f.attempts, [carol.key, carol.key]);
  assert.equal(f.calls.filter(x => x === 'changed').length, 1);
});

test('retry only the original controller and owner, never the next owner', async t => {
  const f = await approvedReshare(t);
  await f.reshare.sync(peer, []);
  await f.reshare.sync(other, []);
  assert.deepEqual(f.attempts, [carol.key]);
  f.state.owner++;
  await f.membership.pruneReshares(() => true, () => {});
  assert.deepEqual(f.attempts, [carol.key]);
});

test('an unconfirmed abort fences reapproval until the old run stops', async t => {
  const f = await approvedReshare(t);
  await f.reshare.sync(peer, []);
  const original = readProviderShareReshares();
  assert.deepEqual(original, []);
  await syncProviderShareReshare({ shareId: share, memberId: member, deviceId: 'guest-device' }, [carol]);
  await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
  assert.equal(f.reshare.allows(peer, carol.key), false);
  await f.reshare.sync(peer, [carol]);
  assert.equal(f.reshare.allows(peer, carol.key), true);
  assert.deepEqual(f.attempts, [carol.key, carol.key]);
});

test('concurrent cleanup joins one in-flight abort and clears only on success', async t => {
  const f = await approvedReshare(t);
  const entered = barrier(), release = barrier();
  let attempts = 0, complete = false;
  f.scope.reshares.abortRuns = async () => { attempts++; entered.release(); await release.open; };
  const prune = () => f.membership.pruneReshares(() => true, () => {});
  const first = prune();
  await entered.open;
  const second = prune().then(() => { complete = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(complete, false);
  release.release();
  await Promise.all([first, second]);
  await prune();
  assert.equal(attempts, 1);
});

test('a writer change while retrying cannot publish new consent', async t => {
  const f = await approvedReshare(t);
  await f.reshare.sync(peer, []);
  const entered = barrier(), resume = barrier();
  f.scope.reshares.abortRuns = async () => { entered.release(); await resume.open; };
  const second = f.reshare.sync(peer, [carol]);
  await Promise.race([entered.open, second]);
  f.state.writer++;
  resume.release();
  await assert.rejects(second, /writer expired/);
  assert.deepEqual(readProviderShareReshares(), []);
});

test('partial abort failures retain only the unconfirmed key', async t => {
  const f = await setup(t);
  await f.reshare.sync(peer, [carol, david]);
  for (const record of readProviderShareReshares()) await decideProviderShareReshare(record.id, 'approve');
  const calls: string[] = [];
  f.scope.reshares.abortRuns = async (_match, key) => {
    calls.push(key);
    if (key === david.key && calls.length === 2) throw new Error('interrupted');
  };
  const prune = () => f.membership.pruneReshares(() => true, () => {});
  await assert.rejects(prune(), /interrupted/);
  await prune();
  assert.deepEqual(calls, [carol.key, david.key, david.key]);
});

for (const path of ['sync', 'prune']) {
  test('temporary outage after committed ' + path + ' preserves the abort and fence', async t => {
    const f = await approvedReshare(t);
    const store = f.scope.reshares;
    const { sync, prune } = store;
    store.sync = async (...args) => {
      const result = await sync(...args);
      f.state.online = false;
      return result;
    };
    store.prune = async (...args) => {
      const result = await prune(...args);
      f.state.online = false;
      return result;
    };
    const cleanup = () => f.membership.pruneReshares(() => true, () => {});
    await assert.rejects(path === 'sync' ? f.reshare.sync(peer, []) : cleanup());
    assert.deepEqual(readProviderShareReshares(), []);
    assert.deepEqual(f.attempts, []);
    store.sync = sync;
    store.prune = prune;
    f.state.online = true;
    await syncProviderShareReshare({ shareId: share, memberId: member, deviceId: 'guest-device' }, [carol]);
    await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
    assert.equal(f.reshare.allows(peer, carol.key), false);
    await f.reshare.sync(peer, [carol]);
    assert.equal(f.reshare.allows(peer, carol.key), false);
    await f.reshare.sync(peer, [carol]);
    assert.equal(f.reshare.allows(peer, carol.key), true);
    assert.deepEqual(f.attempts, [carol.key, carol.key]);
  });
}

test('an interrupted owner check while stopping another key preserves earlier withdrawals', async t => {
  const f = await approvedReshare(t);
  await f.reshare.sync(peer, []);
  const store = f.scope.reshares;
  const prune = store.prune;
  store.prune = async (...args) => {
    const result = await prune(...args);
    f.state.online = false;
    return result;
  };
  await assert.rejects(f.membership.pruneReshares(() => false, () => {}));
  store.prune = prune;
  f.state.online = true;
  await f.membership.pruneReshares(() => true, () => {});
  assert.deepEqual(f.attempts, [carol.key, carol.key]);
});

for (const mode of ['failed', 'stalled']) {
  test('a ' + mode + ' retry does not block withdrawing another approved key', async t => {
    const f = await setup(t);
    await f.reshare.sync(peer, [carol, david]);
    for (const record of readProviderShareReshares()) await decideProviderShareReshare(record.id, 'approve');
    const calls: string[] = [];
    const resume = barrier(), submitted = barrier();
    f.scope.reshares.abortRuns = async (_match, key) => {
      calls.push(key);
      if (key !== carol.key) return;
      if (calls.length === 1 || mode === 'failed') throw new Error('interrupted');
      await resume.open;
    };
    await f.reshare.sync(peer, [david]);
    assert.equal(f.reshare.allows(peer, david.key), true);
    const sync = f.scope.reshares.sync;
    f.scope.reshares.sync = (...args) => { submitted.release(); return sync(...args); };
    const withdrawing = f.reshare.sync(peer, []);
    try {
      if (mode === 'stalled') {
        const reached = await Promise.race([submitted.open.then(() => true), new Promise<boolean>(resolve => setImmediate(() => resolve(false)))]);
        assert.equal(reached, true);
      }
      await withdrawing;
      assert.equal(f.reshare.allows(peer, david.key), false);
      assert.deepEqual(calls, [carol.key, carol.key, david.key]);
    } finally {
      resume.release();
      await withdrawing.catch(() => {});
    }
  });
}

test('a delayed removal receipt cannot target the replacement owner', async t => {
  const f = await approvedReshare(t);
  const sync = f.scope.reshares.sync;
  f.scope.reshares.sync = async (...args) => {
    const result = await sync(...args);
    f.state.owner++;
    return result;
  };
  await assert.rejects(f.reshare.sync(peer, []));
  await f.membership.pruneReshares(() => true, () => {});
  assert.deepEqual(f.attempts, []);
});

test('an unconfirmed stop hides renewed approval on full and replayed snapshots', async t => {
  const f = await approvedReshare(t);
  await f.reshare.sync(peer, []);
  await syncProviderShareReshare({ shareId: share, memberId: member, deviceId: 'guest-device' }, [carol]);
  await decideProviderShareReshare(readProviderShareReshares()[0]!.id, 'approve');
  f.scope.reshares.abortRuns = async () => { throw new Error('still active'); };
  const block = { ...batch, count: 1 };
  for (const b of [undefined, block, block]) {
    const result = await f.reshare.sync(peer, [carol], b);
    assert.deepEqual(result.entries, [{ key: carol.key, state: 'pending' }]);
  }
  f.scope.reshares.abortRuns = async () => {};
  assert.equal((await f.reshare.sync(peer, [carol])).entries[0]?.state, 'approved');
});

test('an unknown owner lifetime blocks cleanup without forgetting old attempts', async t => {
  const f = await approvedReshare(t);
  await f.reshare.sync(peer, []);
  Object.defineProperty(f.scope, 'ownerLifetime', { configurable: true, value: () => NaN });
  assert.equal(f.reshare.canUse(peer), false);
  const prune = () => f.membership.pruneReshares(() => true, () => {});
  await assert.rejects(prune());
  assert.deepEqual(f.attempts, [carol.key]);
  Object.defineProperty(f.scope, 'ownerLifetime', { value: () => f.state.owner });
  await prune();
  assert.deepEqual(f.attempts, [carol.key, carol.key]);
});
