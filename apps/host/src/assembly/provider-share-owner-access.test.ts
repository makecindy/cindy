import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MetadataContinuityReader, providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createInboundDispatch, type InboundDispatchPorts } from '../../../desktop/src/main/device-link/dispatch.js';
import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import { createProviderShareVisibilityStore } from '../../../desktop/src/main/device-link/providerShareVisibility.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { parseProviderShareInsights, PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../desktop/src/shared/providerShareInsights.js';
import type { ProviderGroupMember } from '../../../desktop/src/shared/providerGroup.js';
import { createHostOwnedShareSnapshot } from '../agent/provider-share-owned.js';
import { createShareLifecycleCore } from '../agent/wave4/providerShareLifecycleCore.js';
import {
  createHostProviderShareOwnerAccess, type HostShareInsightsSources, type HostShareOwnerAccessScope,
} from './provider-share-owner-access.js';

const peer = providerShareGuestPeer('id-one', 'member-one', 'device-guest');
const request = { version: 1, includeUsage: true };
const payload = { channel: PROVIDER_SHARE_INSIGHTS_CHANNEL, args: [request] };
const provider = 'anthropic';
const member = 'member-one';
const joined = '2026-10-07T01:00:00Z';

function route(kind: ProviderGroupMember['kind'], providerId: string): ProviderGroupMember {
  return { kind, providerId, key: kind + providerId, weight: 1, limit: 1, paused: false,
    agentDeviceId: kind === 'device' ? 'device-secret' : null };
}

function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-share-access-'));
  const state = {
    owner: 'account-one', lifetime: 1, hold: 1, policy: 0, held: false, remote: true,
    providerRemote: true, connected: true, requests: 0, modelAvailable: true,
  };
  const rows: ProviderShareOwned[] = [{
    shareId: 'id-one', providerId: provider, providerLabel: 'provider-secret', hostDeviceId: 'owner-device',
    createdAt: joined, requests: [],
    members: [{ memberId: member, displayName: 'Guest', avatarUrl: null, region: 'global', status: 'active', joinedAt: joined }],
  }];
  const key = () => JSON.stringify([state.owner, state.lifetime, state.hold]);
  const live = () => !state.held && state.connected;
  const captureOwner = () => {
    const owner = key();
    return () => { if (!live() || key() !== owner) throw new Error('retired owner'); };
  };
  const usageFile = path.join(dir, 'remote-agent', 'provider-share-usage.json');
  const lifecycle = createShareLifecycleCore({
    userDataDir: dir,
    connected: live,
    scope: () => live() ? { key: key(), ownerScope: state.owner, deviceId: 'owner-device' } : null,
    onBoundary: () => () => {},
    onMembershipChange: () => () => {},
    effects: {
      activeControllers: () => [],
      async abortControllers() {},
      async purgeControllers(_match, _strict, check) { check(); },
      async forgetDirect(_target, check) { check(); return true; },
      async pruneReshares(_match, check) { check(); },
      async reconcileLinked(_roster, check) { check(); },
      async withWriter(work) { await work(captureOwner()); },
    },
    openUsage: transactionCheck => createProviderShareUsageStore(usageFile, { transactionCheck }),
    openSnapshot: hooks => createHostOwnedShareSnapshot({
      lifecycle: hooks, memberReady: hooks.events.memberReady,
      selfDeviceId: () => 'owner-device',
      remoteControlEnabled: () => state.remote,
      providerRemote: id => id === provider && state.providerRemote,
      profileHoldGeneration: () => state.hold,
      isProfileHeld: () => state.held,
      ownerScopeKey: key, shareOwnerKey: () => state.owner,
      ownerLifetime: () => state.lifetime,
      isAuthenticated: hooks.current,
      isBoundaryPending: () => false,
      async listOwned() { state.requests++; return structuredClone(rows); },
    }),
  });
  const usage = createProviderShareUsageStore(usageFile);
  const visibility = createProviderShareVisibilityStore({ filePath: () => path.join(dir, 'visibility.json'), scopeKey: key });
  const models = createRemoteModelAccessStore({ filePath: () => path.join(dir, 'models.json'), scopeKey: key });
  const calls: string[] = [];
  const group: ProviderGroupMember[] = [];
  const deferred = { read: async () => {} };
  const data: HostShareInsightsSources = {
    owner: () => ({ displayName: 'Owner', avatarUrl: null }),
    visibility, usage,
    partyUsage: createProviderPartyUsageStore(path.join(dir, 'party.json')),
    pricing: { gateway: async () => null, reference: () => { throw Error('unused'); }, overrides: () => ({}) },
    modelAvailable: () => state.modelAvailable,
    quota: {
      quotaAccounts: {
        reader: new MetadataContinuityReader({ retryable: () => false }),
        captureScope() {
          const assertCurrent = captureOwner();
          return { key: key(), current: () => { try { assertCurrent(); return true; } catch { return false; } },
            signalingAvailable: () => true, assertCurrent };
        },
        async accounts(id) {
          calls.push('account/' + id);
          await deferred.read();
          return [{ state: 'ready', updatedAt: 1, windows: [], balance: null }];
        },
      },
      readGroup: () => group.length ? { members: structuredClone(group) } : null,
      async remoteAccounts(deviceId, id) {
        calls.push(deviceId + '/' + id);
        await deferred.read();
        if (id === 'offline') throw Error('NOT_CONNECTED device-secret');
        if (id === 'old') throw Error('CHANNEL_NOT_ALLOWED');
        return {
          state: 'ready', updatedAt: 3, balance: null, privateKey: 'not-for-guest',
          windows: [{ kind: 'week', label: 'week', remainingPercent: 120, resetsAt: null, windowMinutes: 5 }],
        };
      },
    },
  };
  const scope: HostShareOwnerAccessScope = {
    lifecycle, models, scopeKey: key, captureOwner, policyRevision: () => state.policy,
    remoteControlEnabled: () => state.remote, insights: data,
  };
  const port = createHostProviderShareOwnerAccess(() => live() ? scope : null);
  t.after(async () => {
    await lifecycle.stop();
    await usage.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { lifecycle, state, rows, port, scope, models, visibility, usage, data, calls, group, deferred, dir };
}

test('owner access assembly is loaded only by the cutover and the owner activation, without a writer, implicit registration or poll', async t => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-owner-access|createHostProviderShareOwnerAccess|createProviderShareOwnerAccessCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), ['agent/wave4/providerShareOwnerAccessCore.ts', 'assembly/provider-share-cutover.ts', 'assembly/provider-share-owner-access.ts', 'assembly/provider-share-owner-activation.ts']
    .map(file => path.normalize(file)));
  for (const file of readers) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /setProviderShareAccess|installProviderShareUsageStore/);
  }
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), true);
  const f = setup(t);
  assert.equal(f.port.hasShares(), false);
  assert.equal(f.port.guestAccess(peer), null);
  await assert.rejects(f.port.insights(peer, request));
  assert.equal(f.state.requests, 0);
  assert.deepEqual(fs.readdirSync(f.dir), []);
});

test('real share lifecycle opens only its own active roster and stops authorizing after retirement', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  const { port, state } = f;
  assert.equal(port.hasShares(), true);
  assert.deepEqual(port.guestAccess(peer), { shareId: 'id-one', memberId: member, providerId: provider });
  await port.ensureKnown(peer);
  assert.equal(state.requests, 1);
  const result = await port.insights(peer, request);
  const rev = port.revision();
  await f.lifecycle.refresh();
  assert.equal(port.revision(), rev);
  assert.equal(port.insightsCurrent(peer, result), true);
  state.providerRemote = false;
  assert.equal(port.guestAccess(peer), null);
  assert.equal(port.denial(peer), 'provider-not-remote');
  state.providerRemote = true;
  await f.lifecycle.stop();
  assert.equal(port.catalogGuestAccess(peer), null);
  assert.equal(port.insightsCurrent(peer, result), false);
  assert.notEqual(port.revision(), rev);
});

test('a replacement member with the same ids cannot receive the earlier response', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  await f.visibility.set(provider, { quota: false }, () => {});
  const previous = await f.port.insights(peer, request);
  const pending = Promise.withResolvers<void>();
  await f.visibility.set(provider, { quota: true }, () => {});
  f.deferred.read = () => pending.promise;
  const reading = f.port.insights(peer, request);
  f.rows[0]!.members[0]!.joinedAt = '2026-12-01T00:00:00Z';
  await f.lifecycle.refresh();
  pending.resolve();
  await assert.rejects(reading);
  assert.ok(f.port.guestAccess(peer));
  assert.equal(f.port.insightsCurrent(peer, previous), false);
});

test('member budget and token limits come from this share and member only', async t => {
  const { dir, lifecycle, models, port, usage, state } = setup(t);
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', state.owner, true);
  t.after(() => { commitVolatileAppSession('signed-out', null, true); });
  await lifecycle.start();
  assert.equal(port.hasExplicitModelSelection(peer, provider), false);
  await models.set(provider, ['allowed'], undefined, () => {});
  assert.equal(port.hasExplicitModelSelection(peer, provider), true);
  await models.set(provider, null, undefined, () => {});
  assert.equal(port.hasExplicitModelSelection(peer, provider), false);
  await models.set(provider, ['allowed'], member, () => {});
  assert.equal(port.hasExplicitModelSelection(peer, provider), true);
  await models.set(provider, ['allowed'], undefined, () => {});
  await models.set(provider, ['allowed'], member, () => {}, {
    basis: 'member-input-output-7d', enabled: true, recommendedModel: 'allowed',
    rules: [{ id: 'rule', models: ['premium'], maxPercent: 50 }],
  });
  await models.setTokenLimit(provider, member, { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 }, () => {});
  for (const [id, who] of [['id-one', member], ['id-two', member], ['id-one', 'unknown']] as const) {
    usage.record(id, who, { kind: 'codex', providerId: provider, memberKey: 'local-secret',
      samples: [{ model: 'premium', turns: 1, inputTokens: 80, outputTokens: 30, cacheReadTokens: 500,
        cacheCreateTokens: 500, sdkCostUsd: 0 }] });
  }
  assert.deepEqual(port.remoteModels(provider), ['allowed']);
  assert.equal(port.modelAllowed(peer, provider, 'allowed'), true);
  assert.equal(port.modelAllowed(peer, provider, 'premium'), false);
  const result = await port.insights(peer, request);
  assert.equal(result.memberBudget?.recommendedModel, 'allowed');
  assert.equal(result.memberBudget?.totalTokens, 110);
  assert.equal(result.memberTokenLimit?.usedTokens, 110);
  assert.equal(result.memberTokenLimit?.blocked, true);
  assert.doesNotMatch(JSON.stringify(result), /modelUsage|local-secret/);
  state.modelAvailable = false;
  state.policy++;
  assert.equal(port.insightsCurrent(peer, result), false);
  assert.equal((await port.insights(peer, request)).memberBudget?.recommendedModel, null);
});

test('owner group quota skips shared routes when the reshare reader is absent', async t => {
  const { lifecycle, port, visibility, calls, group } = setup(t);
  await lifecycle.start();
  group.push(route('local', 'local'), route('device', 'other'), route('share', 'foreign'),
    route('device', 'old'), route('device', 'offline'));
  await visibility.set(provider, { quota: true, usage: true }, () => {});
  const result = await port.insights(peer, request);
  assert.deepEqual(result.status, { quota: 'ready', usage: 'ready' });
  assert.ok(parseProviderShareInsights(result));
  assert.equal(result.quota?.partial, true);
  assert.equal(result.quota?.group, true);
  assert.deepEqual(result.quota?.accounts.map(account => account.state), ['ready', 'ready', 'needs-update', 'offline']);
  assert.equal(result.quota?.accounts[1]?.windows[0]?.remainingPercent, 100);
  assert.deepEqual(calls, ['account/local', 'device-secret/other', 'device-secret/old', 'device-secret/offline']);
  assert.doesNotMatch(JSON.stringify(result), /device-secret|not-for-guest|id-one|owner-device|member-one/);
  assert.equal(result.usage?.parties.filter(entry => entry.isYou).length, 1);
  await port.insights(peer, request);
  assert.equal(calls.length, 4);
});

test('an approved reshare reads only the local provider and rechecks permission at delivery', async t => {
  const { lifecycle, port, visibility, group, calls, data } = setup(t);
  await lifecycle.start();
  await visibility.set(provider, { quota: true, usage: true }, () => {});
  group.push(route('device', 'other'), route('share', 'foreign'));
  const reshare = { version: 1, includeUsage: false, reshareKey: 'ab'.repeat(16) };
  await assert.rejects(port.insights(peer, reshare), /PERMISSION_DENIED/);
  data.reshareAllows = (controller, key) => controller === peer && key === reshare.reshareKey;
  await assert.rejects(port.insights(peer, { ...reshare, reshareKey: 'cd'.repeat(16) }), /PERMISSION_DENIED/);
  assert.deepEqual(calls, []);
  const result = await port.insights(peer, reshare);
  assert.deepEqual(calls, ['account/' + provider]);
  assert.equal(result.quota?.accounts.length, 1);
  assert.equal(result.usage, null);
  assert.equal('memberBudget' in result || 'memberTokenLimit' in result, false);
  assert.equal(port.insightsCurrent(peer, result), true);
  data.reshareAllows = () => false;
  assert.equal(port.insightsCurrent(peer, result), false);
});

test('group quota passes only the authorized viewer to the shared route', async t => {
  const { lifecycle, port, visibility, group, data } = setup(t);
  const reads: unknown[] = [];
  data.quota.readReshare = async (device, viewer) => {
    reads.push([device, viewer]);
    return {
      version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
      quota: { group: false, partial: false, accounts: [{ state: 'ready', updatedAt: 7, windows: [], balance: null }] },
    };
  };
  await lifecycle.start();
  await visibility.set(provider, { quota: true }, () => {});
  group.push({ ...route('share', 'foreign'), agentDeviceId: 'share:foreign' });
  const result = await port.insights(peer, request);
  assert.deepEqual(reads, [['share:foreign', { shareId: 'id-one', memberId: member }]]);
  assert.equal(result.quota?.accounts[0]?.updatedAt, 7);
  assert.doesNotMatch(JSON.stringify(result.quota), /foreign|id-one|member-one/);
});

test('the original group cannot become a ready quota after its configuration changes', async t => {
  const { lifecycle, port, visibility, deferred, group } = setup(t);
  await lifecycle.start();
  await visibility.set(provider, { quota: true }, () => {});
  group.push(route('local', 'source'));
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  deferred.read = async () => { entered.resolve(); await gate.promise; };
  const pending = port.insights(peer, request);
  await entered.promise;
  group.push(route('device', 'added'));
  gate.resolve();
  const result = await pending;
  assert.equal(result.status.quota, 'unavailable');
  assert.equal(result.quota, null);
});

test('quota delivery rechecks persisted visibility even if disabled and re-enabled', async t => {
  const { lifecycle, port, visibility } = setup(t);
  await lifecycle.start();
  await visibility.set(provider, { quota: true }, () => {});
  const result = await port.insights(peer, request);
  assert.equal(result.status.quota, 'ready');
  await visibility.set(provider, { quota: false }, () => {});
  await visibility.set(provider, { quota: true }, () => {});
  assert.equal(port.insightsCurrent(peer, result), false);
});

for (const boundary of ['hold', 'switch', 'offline', 'revoked'] as const) {
  test('the lifecycle drops delayed quota across ' + boundary, async t => {
    const { lifecycle, port, visibility, deferred, state, rows } = setup(t);
    await lifecycle.start();
    await visibility.set(provider, { quota: true }, () => {});
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    deferred.read = async () => { entered.resolve(); await gate.promise; };
    const pending = port.insights(peer, request);
    await entered.promise;
    if (boundary === 'hold') { state.held = true; state.hold++; }
    if (boundary === 'switch') { state.lifetime++; state.owner = 'account-two'; }
    if (boundary === 'offline') state.connected = false;
    if (boundary === 'revoked') {
      rows[0]!.members[0]!.status = 'paused';
      await lifecycle.refresh();
    }
    gate.resolve();
    await assert.rejects(pending);
    assert.equal(port.guestAccess(peer), null);
  });
}

test('a missing insights port refuses remote dispatch without affecting another dispatch instance', async t => {
  const { lifecycle, port, scope } = setup(t);
  await lifecycle.start();
  const dispatch = createInboundDispatch({} as InboundDispatchPorts);
  const other = createInboundDispatch({} as InboundDispatchPorts);
  dispatch.setProviderShareAccess(port);
  t.after(() => dispatch.setProviderShareAccess(null));
  const ok = await dispatch.runInvoke(peer, payload);
  assert.equal(ok.ok, true);
  assert.equal((await other.runInvoke(peer, payload)).ok, false);
  const detached = createHostProviderShareOwnerAccess(() => ({ ...scope, insights: undefined }));
  dispatch.setProviderShareAccess(detached);
  assert.deepEqual(await dispatch.runInvoke(peer, payload), {
    ok: false, error: { code: 'IPC_ERROR', message: '[PERMISSION_DENIED] Provider share insights are unavailable or access changed' },
  });
  assert.equal((await dispatch.runInvoke(peer, { channel: payload.channel, args: [request, request] })).ok, false);
  assert.equal((await dispatch.runInvoke(peer, { channel: 'provider-share:command', args: [] })).ok, false);
});

test('a missing quota or usage adapter denies insights before reading any account', async t => {
  const f = setup(t);
  await f.lifecycle.start();
  await f.visibility.set(provider, { quota: true, usage: true }, () => {});
  for (const key of ['quota', 'partyUsage', 'usage', 'pricing', 'modelAvailable', 'owner', 'visibility']) {
    const inputs = { ...f.scope.insights!, [key]: undefined };
    const scope = { ...f.scope, insights: inputs };
    const port = createHostProviderShareOwnerAccess(() => scope);
    await assert.rejects(port.insights(peer, request), /unavailable or access changed/);
    assert.equal(f.calls.length, 0);
  }
});

test('reopening remote control or provider sharing requires a new delivery receipt', async t => {
  const { lifecycle, port, state } = setup(t);
  await lifecycle.start();
  for (const permission of ['remote', 'providerRemote'] as const) {
    const reply = await port.insights(peer, request);
    state[permission] = false;
    state.policy++;
    assert.equal(port.guestAccess(peer), null);
    state[permission] = true;
    state.policy++;
    assert.equal(port.insightsCurrent(peer, reply), false);
    assert.equal(port.insightsCurrent(peer, await port.insights(peer, request)), true);
  }
});
