import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, getDataOwnerLifetime } from '../../../desktop/src/main/appSessionState.js';
import { PARITY_ENDPOINT } from '../../../desktop/src/main/device-link/__tests__/providerShareReceivedParity.js';
import { configureProviderShareApprovalWindows } from '../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { readProviderShareReshares, syncProviderShareReshare, pruneProviderShareReshares } from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProviderShareLinkedHost } from '../agent/wave4/providerShareLinkedHostCore.js';
import { createProviderShareOwnerWriteLocal } from '../agent/wave4/providerShareOwnerWriteLocalCore.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { createHostPartyUsageGrant, createHostShareAttribution } from './provider-share-attribution.js';
import { wireHostShares, type HostProviderShareCommandDeps } from './provider-share-command.js';
import { createHostShareGuestRuntime } from './provider-share-guest-runtime.js';
import { linkedSharesFile } from './provider-share-linked-host.js';
import { createHostProviderShareOwnerAccess } from './provider-share-owner-access.js';
import { createHostProviderShareOwnerGate, type HostProviderShareOwnerGate } from './provider-share-owner-gate.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';

const DEVICE = 'late-pause-device';
const JOINED = '2026-12-01T00:00:00.000Z';
const SHARE = 'share-a', PAUSED = 'member-a', OTHER = 'member-b';
const guestView = {
  id: 'anthropic', name: 'Anthropic', agents: ['codex'], connected: true, auth: { method: 'oauth', native: 'codex' },
  models: { codex: [{ id: 'gpt', name: 'gpt', disabled: false, efforts: [], defaultEffort: null }] }, routing: { codex: {} },
} as unknown as ProviderView;

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(check: () => boolean, what: string) {
  const deadline = performance.now() + 20_000;
  while (!check()) {
    if (performance.now() > deadline) assert.fail('timed out waiting until ' + what);
    await turn();
  }
}

async function sharedOwner(t: TestContext, owner: string, reply: 'delivered' | 'lost') {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-share-late-pause-')));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', owner, true);
  const occupancy = await acquireHostAdmission(profile, {
    async verifyRetirement(dir) { assert.equal(dir, profile); },
    async fenceDatabases(dir) { assert.equal(dir, profile); },
  }, true);
  const lease = occupancy.admission;
  assert.ok(lease);

  const server = { status: 'active', reads: 0, sent: Promise.withResolvers<void>(), commit: Promise.withResolvers<void>() };
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    if (request.method === 'POST') {
      assert.ok(url.endsWith('/members/' + PAUSED + '/pause'));
      dispatch?.();
      server.sent.resolve();
      await server.commit.promise;
      server.status = 'paused';
      if (reply === 'lost') throw new Error('the reply was lost');
      return Response.json({ memberId: PAUSED, status: server.status });
    }
    assert.equal(request.method ?? 'GET', 'GET');
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    server.reads++;
    return Response.json({ shares: [{
      shareId: SHARE, providerId: 'anthropic', providerLabel: 'Anthropic', hostDeviceId: DEVICE, createdAt: JOINED, requests: [],
      members: [[PAUSED, 'Alice', server.status], [OTHER, 'Bob', 'active']].map(([memberId, displayName, status]) =>
        ({ memberId, displayName, status, avatarUrl: null, region: 'global', joinedAt: JOINED })),
    }] });
  });

  const delivery = { profile: lease.profile, assertCurrent: () => lease.assertCurrent(), assertDeliveryCurrent: () => lease.assertCurrent() };
  const boundaries = new Set<() => void>();
  const lists = {
    serverApi: createHostServerApi({ token: () => 'synthetic', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    endpoint: () => PARITY_ENDPOINT, authorityOwnerKey: () => owner, ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey, ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey: () => 'cloud:' + owner, authRealm: () => 'global' as const,
    isAuthenticated: () => true, isBoundaryPending: () => false,
    isProfileHeld: () => false, encryptedSharing: () => false, sharingPolicyGeneration: () => 0,
  };
  const deps: HostProviderShareCommandDeps = {
    lifecycle: {
      userDataDir: profile, connected: () => true, lists,
      effects: {
        activeControllers: () => [], async forgetDirect(_target, check) { check(); return false; },
        async abortControllers() {}, async purgeControllers(_match, _strict, check) { check(); },
        async pruneReshares(_match, check) { check(); },
        async reconcileLinked() { assert.fail('must use vault'); }, async withWriter() { assert.fail('must use ledger'); },
      },
      onBoundary(listener) { boundaries.add(listener); return () => boundaries.delete(listener); },
      onMembershipChange: () => () => {},
      owned: { selfDeviceId: () => DEVICE, remoteControlEnabled: () => true, providerRemote: () => true, profileHoldGeneration: () => 0 },
      directory: { revocation: () => null, read: async () => assert.fail('unexpected directory') },
    },
    authority: { lease: () => delivery, leaseProfile: () => profile },
    ownerWrite: { authEndpoint: () => PARITY_ENDPOINT, deviceId: () => DEVICE },
    relay: { online: () => true, onChanged: () => () => {} },
  };

  const models = createRemoteModelAccessStore({ filePath: () => path.join(profile, 'models.json'), scopeKey: activeOwnerScopeKey });
  const account = () => ({ key: owner, file: path.join(profile, 'provider-usage-by-party.json') });
  const codec = {
    encrypt: (value: string) => Buffer.from(value).toString('base64'),
    decrypt: (value: string) => Buffer.from(value, 'base64').toString(),
  };
  let gate!: HostProviderShareOwnerGate;
  let host: ReturnType<typeof createRemoteAgentHost> | undefined;
  const service = wireHostShares(deps, {
    admission: () => lease, deliveryScope: shareDeliveryScope, writer: createHostShareWriter,
    partyGrant: inputs => createHostPartyUsageGrant({ ...inputs, account }),
    attribution: inputs => createHostShareAttribution({
      policy: undefined, ...inputs, account, selfDeviceId: () => DEVICE,
      session: { providerOf: () => 'openai', bindingOf: () => null }, recordFailed() {},
    }),
    management: writer => {
      gate = createHostProviderShareOwnerGate({ writer });
      return { gate: gate.gate, onPending: assert.fail, create: createProviderShareOwnerWriteLocal };
    },
    guests: (_attribution, binding) => {
      const captureOwner = () => {
        const at = binding.scope()?.key;
        return () => { if (!at || binding.scope()?.key !== at) throw new Error('owner expired'); };
      };
      const execution = {
        models, captureOwner, ownerLifetime: getDataOwnerLifetime, policyRevision: () => 0,
        readProviders: async () => [guestView], providerAllowed: (id: string) => id === 'anthropic', modelAvailable: () => true,
        reshares: {
          read: readProviderShareReshares, sync: syncProviderShareReshare, prune: pruneProviderShareReshares,
          requested() {}, changed() {}, async abortRuns() {}, warn() {},
        },
      };
      const journal = {
        captureOwner, policyRevision: () => 0, executorAllowed: () => false, targetAllowed: () => false, standbyLimit: () => null,
        transport: {
          async forget(_device: string, _request: unknown, guard: { check(): void }) { guard.check(); return true; },
          renew: async () => assert.fail('unexpected renew'),
          async grant() {}, async disarm() {}, async revoke() {}, async revokePair() {},
        },
      };
      const runtime = createHostShareGuestRuntime({
        scope: binding.scope, usage: binding.usage, captureWritable: binding.captureWritable,
        reconcileLinked: binding.reconcileLinked, handover: binding.handover,
        runHost: () => host!, execution: () => execution, journal: () => journal, warn() {},
        access: lifecycle => {
          let entry: { key: string; scope: ReturnType<typeof scopeOf> } | null = null;
          const scopeOf = (key: string) => ({
            lifecycle, models, captureOwner, scopeKey: () => key, policyRevision: () => 0, remoteControlEnabled: () => true,
          });
          return createHostProviderShareOwnerAccess(() => {
            const key = binding.scope()?.key;
            if (!key) return (entry = null);
            if (entry?.key !== key) entry = { key, scope: scopeOf(key) };
            return entry.scope;
          });
        },
      });
      host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
        ...runtime.guest, isAgentAvailable: () => true, startHosted: async () => assert.fail('unexpected start'),
        captureOwner: () => binding.scope()?.key ?? 'held', isOwnerCurrent: key => key === binding.scope()?.key,
        isControllerAuthorized: id => runtime.admission.access.guestAccess(id) !== null, controllerTrust: () => 'guest',
        runsRoot: path.join(profile, 'remote-agent'), async purgeHostedTranscripts() {},
      });
      return runtime;
    },
    vault: {
      codec: () => codec,
      linkedSharesFile,
      routes: {
        network: {
          service: () => null, encryptedActive: () => false, allowLegacy: () => true, member: () => null,
          realm: 'global', serverRoot: PARITY_ENDPOINT, app: 'cindy', displayName: () => null,
          fetch: async () => assert.fail('unexpected transport'), createWebSocket: () => assert.fail('unexpected socket'),
          identityCard: async () => assert.fail('unexpected identity'),
        },
        legacy: () => assert.fail('unexpected legacy'),
        extras: { failed(error) { throw error; }, identityCard: async () => 'synthetic' },
      },
      linked: {
        createLinked: createProviderShareLinkedHost, member: () => null, official: () => null, realm: () => 'global',
        supportsLinked: () => false, now: Date.now, schedule: () => assert.fail('unexpected timer'),
        retryFailed: () => assert.fail(), executors: { invalidate() {} }, business: () => assert.fail('unexpected call'),
      },
    },
  });
  t.after(async () => {
    server.commit.resolve();
    await service.close();
    host?.dispose();
    configureProviderShareApprovalWindows(null);
    commitVolatileAppSession('signed-out', null, true);
    occupancy.release();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  return { service, server, gate: () => gate, boundary() { for (const listener of [...boundaries]) listener(); } };
}

for (const entry of ['local', 'remote'] as const) {
  for (const reply of ['delivered', 'lost'] as const) {
    test('a pause from the ' + entry + ' entry whose reply is ' + reply + ' after the runtime was replaced never admits that guest again, and the other guest recovers', async t => {
      const f = await sharedOwner(t, 'late-pause-' + entry + '-' + reply, reply);
      assert.equal(await f.service.start(), true);
      const live = f.service.current()!;
      const { lifecycle } = live.command;
      const pausedGuest = providerShareGuestPeer(SHARE, PAUSED, 'guest-a'), otherGuest = providerShareGuestPeer(SHARE, OTHER, 'guest-b');
      const admitted = (guest: string) => 'access' in lifecycle.guestAccess(guest);
      const listed = () => lifecycle.rawOwned()?.complete()?.[0]?.members.find(member => member.memberId === PAUSED)?.status;
      assert.deepEqual([admitted(pausedGuest), admitted(otherGuest)], [true, true]);

      const input = { action: 'set-member', memberId: PAUSED, status: 'pause' };
      const write = async () => {
        if (entry === 'remote') {
          const inbound = f.gate().inbound({
            local: live.command.local, owner: lifecycle.owner, ownerStamp: getActiveDataOwnerPushStamp, changed() {},
            peers: { remoteControlEnabled: () => true, controllerAllowed: id => id === 'laptop', linkEpoch: () => 0 },
          });
          return inbound.handle('laptop', { action: 'manage-share', command: input });
        }
        const registration = { connection: Symbol(), document: 'main', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal };
        const prepared = await live.command.local(registration, input.action)!.prepare(input, { registration, signal: registration.signal, assertCurrent() {} });
        assert.ok('commit' in prepared);
        return prepared.commit(() => {});
      };
      const written = write().then(() => 'accepted', (error: unknown) => (error as { code?: string }).code ?? String(error));
      await Promise.race([f.server.sent.promise, written.then(outcome => assert.fail('the pause ended before it was sent: ' + outcome))]);

      const before = lifecycle.runtimeKey(), readsBefore = f.server.reads;
      f.boundary();
      await until(() => lifecycle.runtimeKey() !== null && lifecycle.runtimeKey() !== before && f.server.reads >= readsBefore + 2 && listed() === 'active',
        'the new runtime and its recovery have both read the list from before the pause');
      for (let i = 0; i < 40; i++) await turn();
      assert.equal(live.reconciled(), false, 'the new runtime waits for the pause that is still on its way');

      const watch = { on: true, admitted: 0 };
      const look = () => {
        if (!watch.on) return;
        if (admitted(pausedGuest)) watch.admitted++;
        setImmediate(look);
      };
      const reads = f.server.reads;
      try {
        look();
        f.server.commit.resolve();
        assert.equal(await written, reply === 'lost' ? 'DEVICE_LINK_NOT_CONNECTED' : 'PRECONDITION_FAILED');
        await until(() => live.reconciled() && admitted(otherGuest), 'the other guest is admitted again');
        lifecycle.captureExecutionGuest(otherGuest).assertCurrent();
        for (let i = 0; i < 40; i++) await turn();
      } finally { watch.on = false; }

      assert.equal(watch.admitted, 0, 'the paused guest was admitted');
      assert.ok(f.server.reads > reads, 'guest recovery read the list again after the pause was committed');
      assert.equal(listed(), 'paused');
      assert.deepEqual(lifecycle.guestAccess(pausedGuest), { denied: 'member-not-active' });
      assert.throws(() => lifecycle.captureExecutionGuest(pausedGuest), /Share guest unavailable/);
      assert.ok(admitted(otherGuest));
    });
  }
}
