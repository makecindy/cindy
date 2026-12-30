import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.ts';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.ts';
import {
  pruneProviderShareReshares, readProviderShareReshares, syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createProviderShareVisibilityStore } from '../../../desktop/src/main/device-link/providerShareVisibility.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { providerShareOwnedReadSequence } from '../agent/provider-share-owned.js';
import { createShareWriteAuthority } from '../agent/wave4/providerShareWriteAuthorityCore.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostProviderShareCommand, type HostProviderShareCommand } from './provider-share-command.js';
import {
  createHostShareGuestRuntime, type HostShareGuestHandover, type HostShareGuestJournalSources,
} from './provider-share-guest-runtime.js';
import { createHostProviderShareOwnerAccess, type HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostShareUsageLedger, type HostShareUsageLedger } from './provider-share-usage.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';

const DEVICE = 'host-integration-device';
const SHARE = 'share-a';
const MEMBER = 'member-a';
const PROVIDER = 'anthropic';
const JOINED = '2026-12-01T00:00:00.000Z';
const GUEST = providerShareGuestPeer(SHARE, MEMBER, 'guest-pc');
const view = {
  id: PROVIDER, name: 'Anthropic', agents: ['claude-code'], connected: true, auth: { method: 'oauth', native: 'claude' },
  models: { 'claude-code': [{ id: 'opus', name: 'opus', disabled: false, efforts: [], defaultEffort: null }] }, routing: { 'claude-code': {} },
} as unknown as ProviderView;

async function until(predicate: () => boolean, rounds = 200) {
  for (let i = 0; i < rounds; i++) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return predicate();
}

let counter = 0;

function compose(t: TestContext, existing?: { dir: string; owner: string }) {
  const dir = existing?.dir ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-guest-integration-')));
  const owner = existing?.owner ?? 'integration-owner-' + ++counter;
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', owner, true);
  const state = {
    connected: true, authenticated: true, held: false, hold: 0, boundary: false, policy: 0, online: true,
    listFail: false, listHold: null as Promise<void> | null, listReads: 0, status: 'active', aborts: 0,
  };
  const relayListeners = new Set<() => void>();
  const boundaries = new Set<() => void>();
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error('Unexpected request ' + url);
    state.listReads++;
    const status = state.status;
    const hold = state.listHold;
    if (hold) await hold;
    if (state.listFail) throw new Error('owner list offline');
    return Response.json({ shares: [{
      shareId: SHARE, providerId: PROVIDER, providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: JOINED, requests: [],
      members: [{ memberId: MEMBER, displayName: 'Guest', avatarUrl: null, region: 'global', status, joinedAt: JOINED }],
    }] });
  });

  let command!: HostProviderShareCommand;
  let ledger!: HostShareUsageLedger;
  const lease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const ownedSources = { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => state.hold };
  const lists = {
    serverApi: createHostServerApi({ token: () => 'synthetic-integration-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global' as const,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held, encryptedSharing: () => false, sharingPolicyGeneration: () => state.policy,
  };
  const authoritySources = {
    lease: () => lease, leaseProfile: () => dir, ownerStamp: getActiveDataOwnerPushStamp,
    shareScope: () => command.lifecycle.runtimeKey(), holdGeneration: () => state.hold, policyGeneration: () => state.policy,
    isAuthenticated: () => state.authenticated, isBoundaryPending: () => state.boundary, isProfileHeld: () => state.held,
  };
  const usage: Pick<HostShareUsageLedger, 'preload' | 'reader' | 'transact' | 'withWriter' | 'openUsage'> = {
    preload: () => ledger.preload(), reader: () => ledger.reader(),
    transact: work => ledger.transact(work), withWriter: work => ledger.withWriter(work), openUsage: check => ledger.openUsage(check),
  };
  const models = createRemoteModelAccessStore({ filePath: () => path.join(dir, 'models.json'), scopeKey: () => owner });
  const visibility = createProviderShareVisibilityStore({ filePath: () => path.join(dir, 'visibility.json'), scopeKey: () => owner });

  const shareKey = () => command?.lifecycle.runtimeKey() ?? null;
  const captureOwner = () => {
    const at = shareKey();
    return () => { if (!at || shareKey() !== at) throw new Error('retired owner'); };
  };
  const journal: HostShareGuestJournalSources = {
    captureOwner, policyRevision: () => state.policy, executorAllowed: () => false, targetAllowed: () => false, standbyLimit: () => 1,
    transport: {
      async forget(_device, _request, guard) { guard.check(); return true; },
      async renew() { throw new Error('unexpected renewal'); },
      async grant() {}, async disarm() {}, async revoke() {}, async revokePair() {},
    },
  };
  const execution = {
    models, captureOwner, ownerLifetime: getDataOwnerLifetime, policyRevision: () => state.policy,
    readProviders: async () => [view], providerAllowed: (id: string) => id === PROVIDER, modelAvailable: () => true,
    reshares: {
      read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
      requested() {}, changed() {}, async abortRuns() {}, warn() {},
    },
  };

  const admissionLease = { profile: dir, assertCurrent() {} };

  const handoverState = { pending: false, refreshes: 0 };
  const handover: HostShareGuestHandover = {
    generation: () => writer.state().generation,
    pending: () => handoverState.pending,
    async settle(check) {
      handoverState.refreshes++;
      await command.lifecycle.refresh('vault-handover');
      check();
      if (command.lifecycle.complete() === null) throw new Error('handover roster is not complete');
      handoverState.pending = false;
    },
  };
  const guestRuntime = createHostShareGuestRuntime({
    scope: () => {
      const key = shareKey();
      return key ? { key, ownerScope: lists.shareOwnerKey(), ownerDeviceId: DEVICE } : null;
    },
    usage,
    runHost: () => host,
    captureWritable() {
      const generation = writer.state().generation;
      return () => { if (writer.state().generation !== generation || writer.state().phase !== 'open') throw new Error('writer expired'); };
    },
    access: gated => {
      let entry: { key: string; scope: HostShareOwnerAccessScope } | null = null;
      return createHostProviderShareOwnerAccess(() => {
        const key = shareKey();
        if (!key) return (entry = null);
        if (entry?.key !== key) {
          entry = { key, scope: {
            lifecycle: gated, models, scopeKey: () => key, captureOwner, policyRevision: () => state.policy, remoteControlEnabled: () => true,
          } };
        }
        return entry.scope;
      });
    },
    execution: () => execution,
    journal: () => journal,
    async reconcileLinked(_owned, check) { check(); },
    handover,
    warn() {},
  });

  command = createHostProviderShareCommand({
    lifecycle: {
      userDataDir: dir, connected: () => state.connected,
      effects: guestRuntime.lifecycle.effects,
      onBoundary(listener) { boundaries.add(listener); return () => { boundaries.delete(listener); }; },
      onMembershipChange: () => () => undefined,
      lists,
      owned: ownedSources,
      directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
    },
    authority: { lease: () => lease, leaseProfile: () => dir },
    quota: { quota: { result: async providerId => ({ providerId }) as never, accounts: async () => [] } },
    relay: {
      online: () => state.online,
      onChanged(listener) { relayListeners.add(listener); return () => { relayListeners.delete(listener); }; },
    },
  });
  const shareAuthority = createShareWriteAuthority({ ...authoritySources, deliveryScope: shareDeliveryScope(lists, ownedSources) });
  const writer = createHostShareWriter({ authority: shareAuthority, admission: () => admissionLease, userDataDir: dir });
  ledger = createHostShareUsageLedger({ writer, epoch: shareKey });
  const host = (() => {
    const remote = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      ...guestRuntime.guest, isAgentAvailable: () => true,
      startHosted: async () => { throw new Error('unexpected start'); },
      captureOwner: () => shareKey() ?? 'held', isOwnerCurrent: at => at === shareKey(),
      isControllerAuthorized: id => guestRuntime.admission.access.guestAccess(id) !== null,
      controllerTrust: () => 'guest', runsRoot: path.join(dir, 'remote-agent'),
      async purgeHostedTranscripts() {},
    });
    return {
      remote,
      activeControllers: () => remote.activeControllers(),
      async abortControllers(match: (controller: string) => boolean) { if (match(GUEST)) state.aborts++; await remote.abortControllers(match); },
      purgeControllers: (match: (controller: string) => boolean, strict?: boolean, guard?: () => void) => remote.purgeControllers(match, strict, guard),
    };
  })();
  guestRuntime.bind({ lifecycle: command.lifecycle, open: command.reconnect.open, readSequence: providerShareOwnedReadSequence });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    guestRuntime.close();
    await command.stop();
    await guestRuntime.settled();
    host.remote.dispose();
  };
  t.after(async () => {
    await stop();
    if (!existing) {
      commitVolatileAppSession('signed-out', null, true);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    dir, owner, state, command, writer, guestRuntime, handoverState, stop,
    get ledger() { return ledger; },
    admitted: () => 'access' in guestRuntime.admission.view.guestAccess(GUEST),
    bumpPolicy() { state.policy++; for (const listener of [...boundaries]) listener(); },
    relay(online: boolean) { state.online = online; for (const listener of [...relayListeners]) listener(); },
    async handover() {
      assert.equal(await writer.handover({ stopOld: () => {}, confirmRetired: () => true }), 'handed');
      handoverState.pending = writer.state().generation !== 0;
    },
  };
}

test('the real reconnect gate closes B11 admission on a relay drop and only reopens after a fresh owner list', async t => {
  const f = compose(t);
  await f.command.start();
  await f.guestRuntime.admission.recover();
  assert.equal(f.admitted(), true);
  const grant = f.guestRuntime.admission.view.captureGuest(GUEST);
  assert.equal(f.ledger.state().ready, true, 'recovery preloaded the B6 usage instance for this scope');

  f.relay(false);
  assert.equal(f.admitted(), false);
  assert.throws(() => grant.assertCurrent(), /expired/);
  assert.throws(() => f.guestRuntime.admission.view.captureGuest(GUEST));
  assert.ok(await until(() => f.state.aborts > 0), 'the gate aborted guest runs on the same runHost');

  f.state.listFail = true;
  const reads = f.state.listReads;
  f.relay(true);
  assert.ok(await until(() => f.state.listReads >= reads + 2), 'the gate refreshed the owner list after reconnecting');
  assert.equal(f.command.reconnect.open(), false);
  assert.equal(f.admitted(), false, 'a reconnect without a fresh complete owner list keeps guests refused');
  f.state.listFail = false;
  await f.command.lifecycle.refresh('test');
  assert.ok(await until(() => f.admitted()));
  assert.equal(f.guestRuntime.admission.state().phase, 'ready', 'the same scope does not need a second recovery');
  assert.throws(() => grant.assertCurrent(), /expired/, 'a grant captured before the drop stays expired after reopening');
  f.guestRuntime.admission.view.captureGuest(GUEST).assertCurrent();
});

test('a same-account writer handover refuses B11 admission and recovery until the handover port settles on a fresh owner list', async t => {
  const f = compose(t);
  await f.command.start();
  await f.guestRuntime.admission.recover();
  const grant = f.guestRuntime.admission.view.captureGuest(GUEST);

  await f.handover();
  assert.equal(f.handoverState.pending, true, 'a non-zero writer generation waits for a fresh roster');
  assert.equal(f.admitted(), false);
  assert.throws(() => grant.assertCurrent(), /expired/);

  f.state.listFail = true;
  await assert.rejects(f.guestRuntime.admission.recover());
  assert.equal(f.admitted(), false);
  assert.equal(f.handoverState.pending, true);
  f.state.listFail = false;
  await f.guestRuntime.admission.recover();
  assert.equal(f.handoverState.pending, false);
  assert.ok(f.handoverState.refreshes >= 1);
  assert.equal(f.admitted(), true);
  assert.equal(f.ledger.state().ready, true, 'the new writer generation recovered its own usage instance');
});

test('with generation zero after a restart B11 still waits for its own fresh, settled owner list before admitting', async t => {
  const first = compose(t);
  await first.command.start();
  await first.guestRuntime.admission.recover();
  await first.stop();

  const f = compose(t, { dir: first.dir, owner: first.owner });
  assert.equal(f.writer.state().generation, 0);
  assert.equal(f.handoverState.pending, false, 'the handover port does not apply at generation zero');
  await f.command.start();
  assert.equal(f.admitted(), false, 'nothing is admitted before B11 recovery');

  let release!: () => void;
  f.state.listHold = new Promise(resolve => { release = resolve; });
  const reads = f.state.listReads;
  const recovering = f.guestRuntime.admission.recover();
  recovering.catch(() => undefined);
  assert.ok(await until(() => f.state.listReads > reads), 'recovery started a new owner read');
  assert.equal(f.admitted(), false, 'still refused while the authoritative read is in flight');
  f.state.listFail = true;
  release();
  f.state.listHold = null;
  await assert.rejects(recovering);
  assert.equal(f.admitted(), false, 'a failed fresh read keeps guests refused even though the lifecycle had an older complete list');
  f.state.listFail = false;
  await f.guestRuntime.admission.recover();
  assert.equal(f.admitted(), true);
});

test('losing the scope in the middle of recovery fails that recovery, and the next scope recovers on its own', async t => {
  const f = compose(t);
  await f.command.start();
  let release!: () => void;
  f.state.listHold = new Promise(resolve => { release = resolve; });
  const reads = f.state.listReads;
  const recovering = f.guestRuntime.admission.recover();
  recovering.catch(() => undefined);
  assert.ok(await until(() => f.state.listReads > reads));
  f.bumpPolicy();
  release();
  f.state.listHold = null;
  await assert.rejects(recovering);
  assert.equal(f.admitted(), false);
  assert.ok(await until(() => f.command.lifecycle.runtimeKey() !== null));
  await f.guestRuntime.admission.recover();
  assert.equal(f.admitted(), true);

  f.state.status = 'paused';
  f.bumpPolicy();
  assert.ok(await until(() => f.command.lifecycle.runtimeKey() !== null));
  await f.guestRuntime.admission.recover().catch(() => undefined);
  assert.equal(f.admitted(), false, 'a paused member from the fresh list is refused after recovery');
});

test('an owner read already in flight when recovery starts cannot vouch for a member the server has since paused', async t => {
  const f = compose(t);
  await f.command.start();
  assert.equal(f.admitted(), false);
  let release!: () => void;
  f.state.listHold = new Promise(resolve => { release = resolve; });
  const reads = f.state.listReads;
  const stale = f.command.lifecycle.refresh('stale-before-recovery');
  assert.ok(await until(() => f.state.listReads > reads), 'an owner read started before recovery');
  f.state.status = 'paused';
  const recovering = f.guestRuntime.admission.recover();
  recovering.catch(() => undefined);
  f.state.listHold = null;
  release();
  await stale;
  await recovering.catch(() => undefined);
  assert.equal(f.admitted(), false, 'the member paused after the stale read started is not admitted');
  assert.ok(f.state.listReads >= reads + 2, 'recovery read the owner list again after it began');
});
