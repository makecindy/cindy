import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  isProviderSharePeer,
  providerShareGuestPeer,
  type ProviderShareOwned,
} from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
} from '../../../desktop/src/main/appSessionState.ts';
import {
  pruneProviderShareReshares,
  readProviderShareReshares,
  syncProviderShareReshare,
} from '../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createHostBuiltinRemoteHosting } from '../agent/remote-agent-builtin-hosting.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import type { DelegationScope } from '../agent/wave4/providerShareDelegationCore.js';
import type { ShareLeaseScope } from '../agent/wave4/providerShareLeaseCore.js';
import { HOST_SHARE_DELEGATION_PORT_CLASSES } from '../agent/wave4/providerShareOwnerInboundCore.js';
import { HOST_DISPATCH_PORTS_WHILE_HELD } from '../device-link.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  OWNER_DOMAIN_PARITY_ENDPOINT,
  answerPluginMcpHandshake,
  answerPluginPrewarm,
  attachHoldLifecycleSync,
  buildRemoteOpenPayload,
  connectOwnerDomainGuest,
  connectOwnerDomainNormal,
  createHostRunProxy,
  createOwnerDomainDispatch,
  createOwnerDomainFakeMaker,
  createOwnerDomainRelay,
  createOwnerDomainVaultConfig,
  makeOwnerDomainProviderView,
  pollUntil,
  readRecordedTurns,
  runCleanupSteps,
  waitUntil,
} from '../test-support/provider-share-owner-domain.fixture.js';
import { createHostPartyUsageGrant, createHostShareAttribution } from './provider-share-attribution.js';
import { wireHostShares } from './provider-share-command.js';
import { createHostShareDelegation } from './provider-share-delegation.js';
import {
  createHostShareGuestRuntime,
  type HostShareGuestJournalSources,
  type HostShareGuestRuntimeSources,
} from './provider-share-guest-runtime.js';
import { createHostShareLease } from './provider-share-lease.js';
import { createHostProviderShareOwnerAccess, type HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostShareOwnerDomain } from './provider-share-owner-domain.js';
import { createHostProviderShareOwnerInbound } from './provider-share-owner-inbound.js';
import type { BoundGuests } from './provider-share-wiring.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';

const OWNER_DEVICE = 'domain-owner-device';
const NORMAL_DEVICE = 'domain-normal-device';
const GUEST_DEV_A = 'domain-guest-device-a';
const DELEG_OWNER_DEVICE = 'remote-deleg-owner-pc';
const DELEG_GUEST_DEVICE = 'remote-deleg-guest-pc';
const SHARE_BUILTIN_ID = 'share-domain-builtin-1';
const SHARE_PLUGIN_ID = 'share-domain-plugin-1';
const SHARE_DELEG_ID = 'share-domain-deleg-1';
const MEMBER_A = 'member-alice';
const MEMBER_DELEG = 'member-deleg';
const PROVIDER_BUILTIN = 'provider-domain-builtin';
const PROVIDER_PLUGIN = 'provider-domain-plugin';
const PROVIDER_DELEG = 'provider-domain-deleg';
const PROVIDER_NORMAL = 'provider-domain-normal';
const PROVIDER_PLUGIN_NORMAL = 'provider-domain-plugin-normal';
const JOINED_AT = '2026-12-25T00:00:00.000Z';
const DELEG_PEER = providerShareGuestPeer(SHARE_DELEG_ID, MEMBER_DELEG, DELEG_GUEST_DEVICE);

let domainSeq = 0;

async function createRealOwnerDomainHarness(
  t: TestContext,
  opts?: { cleanup?: { maxRetries?: number; retryDelayMs?: number } },
) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'b14b-owner-domain-')));
  const owner = `owner-domain-${++domainSeq}`;
  configureUserDataDir(dir);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  commitVolatileAppSession('cloud', owner, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
  });

  const relay = await createOwnerDomainRelay(t);
  const fakeMaker = createOwnerDomainFakeMaker({ inputPerTurn: 15, outputPerTurn: 10 });
  const state = {
    current: true,
    connected: true,
    authenticated: true,
    held: false,
    holdGeneration: 0,
    boundary: false,
    online: true,
    listFail: false,
    listReads: 0,
    remoteControlEnabled: true,
    policyRevision: 1,
    guestPluginOffered: true,
    normalPluginOffered: true,
    delegFence: 'none' as ReturnType<ShareLeaseScope['fence']>,
    delegProofId: 'secret-deleg-proof-id-999',
    delegProofActive: true,
    delegGeneration: randomUUID(),
    warnings: [] as string[],
    cacheBuilds: { access: 0, execution: 0, journal: 0, delegation: 0 },
    ownedShares: [
      {
        shareId: SHARE_BUILTIN_ID,
        providerId: PROVIDER_BUILTIN,
        providerLabel: 'Domain Shared Builtin',
        hostDeviceId: OWNER_DEVICE,
        createdAt: JOINED_AT,
        requests: [],
        members: [{
          memberId: MEMBER_A,
          displayName: 'Alice',
          avatarUrl: null,
          region: 'global' as const,
          status: 'active' as const,
          joinedAt: JOINED_AT,
        }],
      },
      {
        shareId: SHARE_PLUGIN_ID,
        providerId: PROVIDER_PLUGIN,
        providerLabel: 'Domain Shared Plugin',
        hostDeviceId: OWNER_DEVICE,
        createdAt: JOINED_AT,
        requests: [],
        members: [{
          memberId: MEMBER_A,
          displayName: 'Alice',
          avatarUrl: null,
          region: 'global' as const,
          status: 'active' as const,
          joinedAt: JOINED_AT,
        }],
      },
    ] as ProviderShareOwned[],
  };

  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error('Unexpected fetch ' + url);
    state.listReads++;
    if (state.listFail) throw new Error('owner list offline');
    return Response.json({ shares: structuredClone(state.ownedShares) });
  });

  const shareOwnerKey = () => `cloud:${owner}`;
  const models = createRemoteModelAccessStore({
    filePath: () => path.join(dir, 'remote-model-access.json'),
    scopeKey: shareOwnerKey,
  });
  await models.set(PROVIDER_BUILTIN, ['model-allowed', 'model-kept'], undefined, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed', 'model-kept'], MEMBER_A, () => {});
  await models.set(PROVIDER_PLUGIN, ['plugin-ok'], MEMBER_A, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});
  await models.set(PROVIDER_PLUGIN_NORMAL, ['plugin-normal-ok'], undefined, () => {});

  const relayListeners = new Set<() => void>();
  const boundaries = new Set<() => void>();
  const profileHolds = createProfileHoldNotifier();
  const lease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const serverApi = createHostServerApi({
    token: () => 'synthetic-domain-owner-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });
  const lists = {
    serverApi,
    endpoint: () => OWNER_DOMAIN_PARITY_ENDPOINT,
    authorityOwnerKey: () => owner,
    ownerLifetime: getDataOwnerLifetime,
    ownerScopeKey: activeOwnerScopeKey,
    ownerPushStamp: getActiveDataOwnerPushStamp,
    shareOwnerKey,
    authRealm: () => 'global' as const,
    isAuthenticated: () => state.authenticated,
    isBoundaryPending: () => state.boundary,
    isProfileHeld: () => state.held,
    encryptedSharing: () => false,
    sharingPolicyGeneration: () => state.policyRevision,
  };
  const builtinHosting = createHostBuiltinRemoteHosting({
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeOwnerDomainProviderView(PROVIDER_NORMAL, ['model-normal'])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER_NORMAL,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(dir, 'pi-agent-home'),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  let remoteAgentHost!: ReturnType<typeof createRemoteAgentHost>;

  const domain = createHostShareOwnerDomain({
    factories: {
      wireShares: (guests: (
        attribution: { party: ReturnType<typeof createHostShareAttribution> },
        binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1],
      ) => BoundGuests) => wireHostShares(
        {
          lifecycle: {
            userDataDir: dir,
            connected: () => state.connected,
            onBoundary: listener => { boundaries.add(listener); return () => boundaries.delete(listener); },
            onMembershipChange: () => () => {},
            lists,
            owned: {
              profileHoldGeneration: () => state.holdGeneration,
              selfDeviceId: () => OWNER_DEVICE,
              remoteControlEnabled: () => state.remoteControlEnabled,
              providerRemote: id => id === PROVIDER_BUILTIN || id === PROVIDER_PLUGIN,
            },
            directory: {
              revocation: () => null,
              read: async () => { throw new Error('unexpected directory read'); },
            },
          },
          authority: { lease: () => lease, leaseProfile: () => dir },
          relay: {
            online: () => state.online,
            onChanged: listener => { relayListeners.add(listener); return () => relayListeners.delete(listener); },
          },
        },
        {
          admission: () => lease,
          writer: input => createHostShareWriter(input),
          attribution: ({ writer, usage, grant }) => ({
            party: createHostShareAttribution({
              writer,
              usage,
              grant,
              selfDeviceId: () => OWNER_DEVICE,
              holdGeneration: () => state.holdGeneration,
              isProfileHeld: () => state.held,
              recordFailed: () => {},
              session: { providerOf: () => PROVIDER_BUILTIN, bindingOf: () => null },
            }),
          }),
          guests,
          vault: createOwnerDomainVaultConfig({ owner, ownerDevice: OWNER_DEVICE }),
          deliveryScope: shareDeliveryScope,
          partyGrant: createHostPartyUsageGrant,
        },
      ),
      createGuestRuntime: ({ binding, runHost, access, execution, journal, warn }: {
        readonly attribution: { party: ReturnType<typeof createHostShareAttribution> };
        readonly binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1];
        runHost(): ReturnType<typeof createRemoteAgentHost> | null;
        access: HostShareGuestRuntimeSources['access'];
        execution: HostShareGuestRuntimeSources['execution'];
        journal: HostShareGuestRuntimeSources['journal'];
        warn: HostShareGuestRuntimeSources['warn'];
      }) =>
        createHostShareGuestRuntime({
          scope: binding.scope,
          usage: binding.usage,
          captureWritable: binding.captureWritable,
          reconcileLinked: binding.reconcileLinked,
          handover: binding.handover,
          runHost,
          access,
          execution,
          journal,
          warn,
        }),
      createOwnerAccess: (live: () => HostShareOwnerAccessScope | null) => createHostProviderShareOwnerAccess(live),
      createDelegationSession({ signal, ownerScope, ownerDeviceId, isCurrent }) {
        state.cacheBuilds.delegation++;
        const readProof = () => (state.delegProofActive
          ? {
            generation: state.delegGeneration,
            ownerDeviceId: DELEG_OWNER_DEVICE,
            expiresAt: Date.now() + 3_600_000,
            delegation: { id: state.delegProofId },
          }
          : null);
        const delegScope: DelegationScope = {
          owner: ownerScope,
          device: ownerDeviceId,
          revision: state.policyRevision,
          allowLegacy: () => true,
          legacyEndpoint: () => OWNER_DOMAIN_PARITY_ENDPOINT,
          origin: () => null,
          capture: () => ({
            current: () => isCurrent(),
            admit: () => { if (!isCurrent()) throw new Error('delegation expired'); },
          }),
          writer: () => ({
            private: { grant: async () => null, revoke: async () => false },
            linked: { grant: async () => null, revoke: async () => false },
          }),
          routes: { proof: () => null, check: async () => null },
          private: { proof: () => readProof(), wait: () => Promise.resolve(readProof()) },
          linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
          legacy: { grant: async () => ({}), revoke: async () => {}, check: async () => ({ active: false }) },
          cleanup: async () => {},
        };
        const delegationCore = createHostShareDelegation(() => (isCurrent() ? delegScope : null));
        const leaseScope: ShareLeaseScope = {
          owner: ownerScope,
          device: ownerDeviceId,
          signal,
          control: () => ({ enabled: state.remoteControlEnabled, epoch: 1, revoked: () => false }),
          provider: id => ({ allowed: id === PROVIDER_DELEG, epoch: 'deleg-ep-1' }),
          fence: () => state.delegFence,
          proof: (input, gen, linked) => delegationCore.proof(input, gen, linked),
          check: (input, gen, opts) => delegationCore.check(input, gen, opts),
          running: async () => new Map(),
          origin(_peer, _id, _owner, admit) { admit(); },
          receive: async (_peer, _id, _owner, _policy, admit) => { admit(); },
          suppress(_peer, _id, _owner, _group, admit) { admit(); },
          availability: { prepare: async () => {}, accept: async () => {}, complete: async () => {} },
        };
        const leaseCore = createHostShareLease(leaseScope, () => (isCurrent() ? leaseScope : null));
        return {
          signal,
          delegation: delegationCore,
          lease: leaseCore,
          port: {
            signal,
            guestAccess: peer => leaseCore.guestAccess(peer),
            taskAccess: (peer, sessionId) => leaseCore.taskAccess(peer, sessionId),
            denial: peer => leaseCore.denial(peer),
            fence: () => state.delegFence,
            leases: () => leaseCore.leases(),
            invalidate: (peer, sessionId, nonce, guard) => leaseCore.invalidate(peer, sessionId, nonce, guard),
            proof: (input, gen, linked) => delegationCore.proof(input, gen, linked),
            locallyProven: peer => leaseCore.locallyProven(peer),
          },
        };
      },
      createInbound: live => createHostProviderShareOwnerInbound({
        live,
        current: () => state.current,
        assertCurrent: () => { if (!state.current) throw new Error('Host owner changed'); },
        refuseWhileHeld: () => { if (state.held) throw new Error('[PRECONDITION_FAILED] Profile held'); },
        businessWriteHold: () => state.held,
        isControllerAuthorized: controller => controller === NORMAL_DEVICE,
        remoteModels: providerId => models.read(providerId).models ?? null,
        pluginEngines: {
          getMaker: () => fakeMaker.maker as never,
          supportsHostToolsOnly: id => id === PROVIDER_PLUGIN_NORMAL,
          isOffered: providerId => state.normalPluginOffered && providerId === PROVIDER_PLUGIN_NORMAL,
        },
        pluginRemoteUse: {
          isOfferedToGuests: providerId => state.guestPluginOffered && providerId === PROVIDER_PLUGIN,
          isModelTurnedOff: () => false,
        },
        builtin: builtinHosting,
        guestHosting: { getMaker: () => fakeMaker.maker as never },
      }),
    },
    sources: {
      ownerScope: shareOwnerKey,
      ownerDeviceId: () => OWNER_DEVICE,
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model !== 'model-unavailable',
      buildAccessInput({ active, lifecycle, ownerScope }): HostShareOwnerAccessScope {
        state.cacheBuilds.access++;
        return {
          lifecycle,
          scopeKey: () => ownerScope,
          policyRevision: () => state.policyRevision,
          captureOwner: active.command.owner.capture,
          remoteControlEnabled: () => state.remoteControlEnabled,
          models,
        };
      },
      buildExecutionInput({ active }): NonNullable<ReturnType<HostShareGuestRuntimeSources['execution']>> {
        state.cacheBuilds.execution++;
        return {
          models,
          policyRevision: () => state.policyRevision,
          ownerLifetime: getDataOwnerLifetime,
          captureOwner: active.command.owner.capture,
          providerAllowed: (id: string) => id === PROVIDER_BUILTIN || id === PROVIDER_PLUGIN,
          readProviders: async () => [makeOwnerDomainProviderView(PROVIDER_BUILTIN, ['model-allowed', 'model-kept'])],
          modelAvailable: (_id: string, model: string) => model !== 'model-unavailable',
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match: (controller: string) => boolean, key: string) => remoteAgentHost.abortReshare(match, key),
            requested: () => {},
            changed: () => {},
            warn: () => {},
          },
        };
      },
      buildJournalInput({ active }): HostShareGuestJournalSources {
        state.cacheBuilds.journal++;
        return {
          captureOwner: active.command.owner.capture,
          policyRevision: () => state.policyRevision,
          executorAllowed: () => false,
          targetAllowed: () => false,
          standbyLimit: () => null,
          transport: {
            forget: async () => true,
            renew: async () => { throw new Error('unexpected direct renew'); },
            grant: async () => {},
            disarm: async () => {},
            revoke: async () => {},
            revokePair: async () => {},
          },
        };
      },
      warn: msg => { state.warnings.push(`domain:${msg}`); },
    },
    ...(opts?.cleanup ? { cleanup: opts.cleanup } : {}),
  });

  t.after(async () => {
    await domain.close();
  });

  remoteAgentHost = createRemoteAgentHost({
    checkHostedReserve: builtinHosting.checkHostedReserve,
    ...domain.inbound.remoteAgentHostDeps,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    controllerTrust: controller => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    captureOwner: () => ({ owner: shareOwnerKey() }),
    isOwnerCurrent: () => state.current,
    runsRoot: path.join(dir, 'remote-agent'),
    log: { info: () => {}, warn: (m: string, meta?: unknown) => { state.warnings.push(`host:${m}:${JSON.stringify(meta)}`); }, debug: () => {} },
  });
  domain.attachRunHost(remoteAgentHost);
  t.after(() => runCleanupSteps([
    () => domain.attachRunHost(null),
    () => remoteAgentHost.dispose(),
  ]));

  const dispatch = createOwnerDomainDispatch({
    dispatchDelegationPorts: domain.inbound.dispatchDelegationPorts as unknown as Record<string, unknown>,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    providerShareAccess: domain.inbound.providerShareAccess,
    remoteAgentHandler: domain.inbound.createRemoteAgentHandler(remoteAgentHost),
    ownerDevice: OWNER_DEVICE,
    shareOwnerKey,
    isCurrent: () => state.current,
    isRemoteControlEnabled: () => state.remoteControlEnabled,
  });
  t.after(() => runCleanupSteps([
    () => dispatch.setRemoteAgentHandler(null),
    () => dispatch.setProviderShareAccess(null),
  ]));

  assert.equal(await domain.start(), true, 'real B13/B14b owner domain must start and reconcile');

  const detachProfileHoldSync = attachHoldLifecycleSync({
    subscribe: profileHolds.subscribe,
    isHeld: () => state.held,
    settled: () => domain.service.current()?.settled(),
    syncOnHold: () => domain.syncGeneration(),
    syncOnUnhold: () => domain.syncAccess(),
  });
  t.after(detachProfileHoldSync);
  const detachBoundaryHoldSync = attachHoldLifecycleSync({
    subscribe: listener => { boundaries.add(listener); return () => boundaries.delete(listener); },
    isHeld: () => state.held,
    settled: () => domain.service.current()?.settled(),
    syncOnHold: () => domain.syncGeneration(),
    syncOnUnhold: () => domain.syncAccess(),
  });
  t.after(detachBoundaryHoldSync);

  const ownerClient = relay.spawnClient(OWNER_DEVICE);
  await waitUntil(() => ownerClient.getStatus() === 'online', 'owner client online');
  const unbind = dispatch.wireInboundDispatch(ownerClient);
  t.after(() => runCleanupSteps([
    () => unbind(),
    () => dispatch.dropAllControllers(ownerClient, 'shutdown', []),
  ]));

  return {
    dir,
    state,
    models,
    domain,
    fakeMaker,
    remoteAgentHost,
    dispatch,
    connectGuest: (deviceId: string, shareId: string, memberId: string) =>
      connectOwnerDomainGuest(relay, { deviceId, shareId, memberId, ownerDevice: OWNER_DEVICE }),
    connectNormal: () =>
      connectOwnerDomainNormal(relay, { normalDevice: NORMAL_DEVICE, ownerDevice: OWNER_DEVICE }),
    openPayload: (opts: { sessionId: string; agentKind: string; providerId: string; model: string; hostToolsOnly?: boolean }) =>
      buildRemoteOpenPayload(dir, opts),
    emitBoundary: () => { for (const fn of [...boundaries]) fn(); },
    emitProfileHold: () => { profileHolds.notify(); },
    emitRelay: (online: boolean) => { state.online = online; for (const fn of [...relayListeners]) fn(); },
  };
}

test('owner domain assembly is loaded only by the owner activation and caches per-active sources once', async context => {
  const t = lifoCleanup(context);
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-domain|providerShareOwnerDomainCore|createHostShareOwnerDomain|createProviderShareOwnerDomainCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(
    readers.sort(),
    ['agent/wave4/providerShareOwnerActivationCore.ts', 'agent/wave4/providerShareOwnerDomainCore.ts',
      'assembly/provider-share-owner-activation.ts', 'assembly/provider-share-owner-domain.ts'].map(f => path.normalize(f)),
  );
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  for (const key of Object.keys(HOST_SHARE_DELEGATION_PORT_CLASSES) as Array<keyof typeof HOST_SHARE_DELEGATION_PORT_CLASSES>) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[key], 'unbound');
    assert.equal(HOST_SHARE_DELEGATION_PORT_CLASSES[key], 'read');
  }
  assert.throws(() => createHostShareOwnerDomain({} as never), /requires all factories and sources/);

  const h = await createRealOwnerDomainHarness(t);
  const live = h.domain.session.live();
  assert.ok(live);
  assert.equal(live.access, h.domain.service.guests!.admission.access);
  assert.equal(live.guest, h.domain.service.guests!.guest);
  assert.equal(live.pruneReshares, h.domain.service.guests!.lifecycle.effects.pruneReshares);
  assert.equal(h.domain.session.live(), live);
  assert.deepEqual(h.state.cacheBuilds, { access: 1, execution: 1, journal: 1, delegation: 1 });
});

test('real owner domain: guest start/continue/abort/close persists through single usage writer and enforces member token limit', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t);
  await h.models.setTokenLimit(PROVIDER_PLUGIN, MEMBER_A, { basis: 'member-input-output-30d', enabled: true, maxTokens: 50 }, () => {});
  await h.models.setTokenLimit(PROVIDER_BUILTIN, MEMBER_A, { basis: 'member-input-output-30d', enabled: true, maxTokens: 50 }, () => {});

  const guestBuiltin = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A);
  const guestPlugin = await h.connectGuest('domain-guest-plugin', SHARE_PLUGIN_ID, MEMBER_A);
  const normal = await h.connectNormal();

  const req = h.openPayload({
    sessionId: 'domain-builtin-flow',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guestBuiltin.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest builtin started');

  for (const text of ['turn one', 'turn two']) {
    const sent = await guestBuiltin.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: text }] } }],
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
  }
  const output = await pollUntil(guestBuiltin.invoke, req.runId, [/reply:1/, /reply:2/]);
  assert.match(output, /reply:1/);
  assert.match(output, /reply:2/);

  const aborted = await guestBuiltin.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'abort', payload: { json: [] } }],
  });
  assert.equal(aborted.ok, true, JSON.stringify(aborted));
  await waitUntil(() => h.fakeMaker.runs[0]!.aborts === 1, 'guest abort delivered');
  assert.equal((await guestBuiltin.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs[0]!.closed, 'guest builtin closed');

  await h.domain.service.guests!.settled();
  assert.equal(fs.existsSync(h.domain.service.writer.usageFile), true);
  assert.deepEqual(
    readRecordedTurns(h.domain.service.writer.usageFile, SHARE_BUILTIN_ID, MEMBER_A),
    { turns: 2, tokens: 50 },
  );
  const snap = h.domain.service.usage.reader().memberTokenSnapshot(new Set([SHARE_BUILTIN_ID]), PROVIDER_BUILTIN, MEMBER_A, Date.now(), 30);
  assert.equal(snap.available, true);

  const pluginUnder = h.openPayload({
    sessionId: 'domain-plugin-under',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guestPlugin.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [pluginUnder] })).ok, true);
  await answerPluginPrewarm(guestPlugin.client, guestPlugin.target, pluginUnder.runId);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest plugin started under budget');
  assert.equal((await guestPlugin.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: pluginUnder.runId, mode: 'close', reason: 'navigation' }] })).ok, true);

  await h.domain.service.usage.transact(async (store, tx) => {
    tx.check();
    store.record(SHARE_PLUGIN_ID, MEMBER_A, {
      providerId: PROVIDER_PLUGIN,
      kind: 'claude-code',
      memberKey: 'local',
      samples: [{ model: 'plugin-ok', inputTokens: 40, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0, turns: 1, sdkCostUsd: 0 }],
    });
    store.record(SHARE_BUILTIN_ID, MEMBER_A, {
      providerId: PROVIDER_BUILTIN,
      kind: 'claude-code',
      memberKey: 'local',
      samples: [{ model: 'model-allowed', inputTokens: 40, outputTokens: 20, cacheReadTokens: 0, cacheCreateTokens: 0, turns: 1, sdkCostUsd: 0 }],
    });
    await store.flush();
  });

  const pluginExhausted = await guestPlugin.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'domain-plugin-exhausted',
      agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
      providerId: PROVIDER_PLUGIN,
      model: 'plugin-ok',
    })],
  });
  assert.equal(pluginExhausted.ok, false);
  assert.match(JSON.stringify(pluginExhausted), /REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED/);

  const builtinExhausted = await guestBuiltin.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'domain-builtin-exhausted',
      agentKind: 'claude-code',
      providerId: PROVIDER_BUILTIN,
      model: 'model-allowed',
    })],
  });
  assert.equal(builtinExhausted.ok, false);
  assert.match(JSON.stringify(builtinExhausted), /REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED/);

  const normalPlugin = h.openPayload({
    sessionId: 'domain-normal-plugin',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN_NORMAL,
    model: 'plugin-normal-ok',
  });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalPlugin] })).ok, true);
  await answerPluginPrewarm(normal.client, normal.target, normalPlugin.runId);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'normal peer plugin unaffected');
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalPlugin.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
});

test('real owner domain: wired delegation and lease expose read-only metadata, per-lease locallyProven, hold invalidation, and rotation abort', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t);
  const deleg = h.domain.currentDelegation();
  assert.ok(deleg);
  const guard = { current() {}, check() {}, signal: deleg.signal };

  await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'deleg-sess-1',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 2,
    standby: { agentKind: 'codex', limit: 2, only: true },
  }, guard);

  const ports = h.domain.inbound.dispatchDelegationPorts;
  assert.deepEqual(ports.delegatedProviderShareGuestAccess(DELEG_PEER), {
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    providerId: PROVIDER_DELEG,
  });
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);

  h.state.delegFence = 'clean';
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
  h.state.delegFence = 'none';
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);

  h.state.delegProofId = 'rotated-proof-id';
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
  h.state.delegProofId = 'secret-deleg-proof-id-999';
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);

  const rows = ports.delegatedProviderShareLeases();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.lease.access, { shareId: SHARE_DELEG_ID, memberId: MEMBER_DELEG, providerId: PROVIDER_DELEG });
  assert.equal(rows[0]!.lease.model, 'codex-deleg');
  assert.ok(rows[0]!.lease.wallUntil > Date.now());
  assert.ok(rows[0]!.lease.monoUntil > 0);
  assert.equal(JSON.stringify(rows).includes('secret-deleg-proof-id-999'), false);
  assert.equal('token' in rows[0]!.lease, false);
  assert.equal('proofId' in rows[0]!.lease, false);

  const usageFile = h.domain.service.writer.usageFile;
  const beforeStat = fs.existsSync(usageFile) ? fs.statSync(usageFile) : null;
  h.state.held = true;
  h.state.holdGeneration++;
  h.emitBoundary();
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
  const heldRows = ports.delegatedProviderShareLeases();
  assert.equal(heldRows.length, 1);
  assert.equal(heldRows[0]!.peer, DELEG_PEER);
  assert.equal(heldRows[0]!.lease.nonce, rows[0]!.lease.nonce);
  ports.invalidateProviderShareDelegation(heldRows[0]!.peer, heldRows[0]!.sessionId, heldRows[0]!.lease.nonce);
  assert.equal(ports.delegatedProviderShareLeases().length, 0);
  const duringStat = fs.existsSync(usageFile) ? fs.statSync(usageFile) : null;
  assert.equal(duringStat?.mtimeMs ?? null, beforeStat?.mtimeMs ?? null);

  h.state.held = false;
  h.emitBoundary();
  assert.equal(await h.domain.service.current()!.refresh(), true);

  await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'deleg-sess-2',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 2,
  }, guard);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);

  assert.equal(await h.domain.stop(), true);
  assert.equal(deleg.signal.aborted, true);
  assert.equal(h.domain.currentDelegation(), null);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
});

test('real owner domain: revocation, stop/start rotation, and handover invalidate all old grants with zero double writes', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t);
  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A);
  const normal = await h.connectNormal();

  const normalReq = h.openPayload({
    sessionId: 'domain-normal-running',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'normal peer started');

  const guestReq = h.openPayload({
    sessionId: 'domain-guest-revoke',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest started');

  const s1 = h.domain.session.live()!;
  const d1 = h.domain.currentDelegation()!;
  const oldOwner = s1.captureOwner();
  const oldWritable = s1.captureWritable();
  const oldGuest = h.domain.service.guests!.admission.view.captureGuest(
    providerShareGuestPeer(SHARE_BUILTIN_ID, MEMBER_A, GUEST_DEV_A),
  );

  h.state.ownedShares[0] = { ...h.state.ownedShares[0]!, members: [] };
  await h.domain.service.current()!.refresh();
  await h.domain.inbound.enforceAccessChange(h.remoteAgentHost);
  await waitUntil(() => h.fakeMaker.runs[1]!.closed, 'revoked guest aborted immediately');
  assert.equal(h.fakeMaker.runs[0]!.closed, false);
  assert.throws(() => oldGuest.assertCurrent());

  h.state.ownedShares[0] = {
    ...h.state.ownedShares[0]!,
    members: [{
      memberId: MEMBER_A,
      displayName: 'Alice',
      avatarUrl: null,
      region: 'global',
      status: 'active',
      joinedAt: JOINED_AT,
    }],
  };

  assert.equal(await h.domain.handover({ confirmRetired: () => true }), true);
  assert.equal(d1.signal.aborted, true);
  assert.throws(() => oldOwner());
  assert.throws(() => oldWritable());
  assert.throws(() => oldGuest.assertCurrent());

  const s2 = h.domain.session.live();
  assert.ok(s2);
  assert.notEqual(s2, s1);
  assert.equal(h.state.cacheBuilds.execution, 2);
  assert.equal(h.state.cacheBuilds.journal, 2);
  assert.equal(h.state.cacheBuilds.delegation, 2);
  assert.equal(h.fakeMaker.runs[0]!.closed, false);

  const d2 = h.domain.currentDelegation()!;
  const s2Owner = s2.captureOwner();
  const s2Writable = s2.captureWritable();
  assert.equal(await h.domain.stop(), true);
  assert.equal(d2.signal.aborted, true);
  assert.equal(h.domain.session.live(), null);
  assert.throws(() => s2Owner());
  assert.throws(() => s2Writable());

  assert.equal(await h.domain.start(), true);
  const s3 = h.domain.session.live();
  assert.ok(s3);
  assert.notEqual(s3, s2);
  assert.equal(h.state.cacheBuilds.execution, 3);
  assert.equal(h.state.cacheBuilds.journal, 3);

  const guestAfter = await h.connectGuest('domain-guest-after-rot', SHARE_BUILTIN_ID, MEMBER_A);
  const freshReq = h.openPayload({
    sessionId: 'domain-guest-post-rot',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guestAfter.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [freshReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'fresh guest allowed after rotation');
  assert.equal((await guestAfter.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: freshReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'after-rot' }] } }],
  })).ok, true);
  await pollUntil(guestAfter.invoke, freshReq.runId, [/reply:1/]);
  assert.equal((await guestAfter.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: freshReq.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs[2]!.closed, 'post-rotation guest closed');
  await h.domain.service.guests!.settled();

  assert.deepEqual(
    readRecordedTurns(h.domain.service.writer.usageFile, SHARE_BUILTIN_ID, MEMBER_A),
    { turns: 1, tokens: 25 },
    'single turn recorded exactly once with zero double write',
  );
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalReq.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
});

test('real owner domain: profile hold and relay disconnect/reconnect block stale grants with zero disk writes and recover cleanly', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t);
  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A);

  const preReq = h.openPayload({
    sessionId: 'domain-pre-hold',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [preReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest started before hold');
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: preReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'pre' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, preReq.runId, [/reply:1/]);
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: preReq.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs[0]!.closed, 'pre-hold guest closed');
  await h.domain.service.guests!.settled();

  const usageFile = h.domain.service.writer.usageFile;
  const beforeHoldStat = fs.statSync(usageFile);
  const beforeHoldBytes = fs.readFileSync(usageFile);

  h.state.held = true;
  h.state.holdGeneration++;
  h.emitBoundary();
  assert.equal(h.domain.session.live()?.runtimeKey() ?? null, null);

  let holdRejected = false;
  try {
    const res = await guest.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [h.openPayload({
        sessionId: 'domain-during-hold',
        agentKind: 'claude-code',
        providerId: PROVIDER_BUILTIN,
        model: 'model-allowed',
      })],
    });
    holdRejected = !res.ok;
  } catch (err) {
    holdRejected = /closed|NOT_CONNECTED|denied|held/i.test(err instanceof Error ? err.message : String(err));
  }
  assert.equal(holdRejected, true, 'guest must be rejected during profile hold');
  assert.equal(fs.statSync(usageFile).mtimeMs, beforeHoldStat.mtimeMs);
  assert.deepEqual(fs.readFileSync(usageFile), beforeHoldBytes);

  h.state.held = false;
  h.emitBoundary();
  assert.equal(await h.domain.service.current()!.refresh(), true);
  await waitUntil(() => (h.domain.session.live()?.runtimeKey() ?? null) !== null, 'recovered after hold');

  const guestReconnect = await h.connectGuest('domain-guest-reconnect', SHARE_BUILTIN_ID, MEMBER_A);
  const activeReq = h.openPayload({
    sessionId: 'domain-during-reconnect',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guestReconnect.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [activeReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest running before relay drop');

  const preDropGrant = h.domain.service.guests!.admission.view.captureGuest(
    providerShareGuestPeer(SHARE_BUILTIN_ID, MEMBER_A, 'domain-guest-reconnect'),
  );
  preDropGrant.assertCurrent();

  h.emitRelay(false);
  await waitUntil(() => h.fakeMaker.runs[1]!.closed, 'running guest aborted on relay disconnect');
  assert.equal(h.domain.session.live()?.runtimeKey() ?? null, null);
  assert.throws(() => preDropGrant.assertCurrent());

  const beforeReconnectBytes = fs.readFileSync(usageFile);
  const readsBeforeReconnect = h.state.listReads;
  h.state.listFail = true;
  h.emitRelay(true);
  await waitUntil(() => h.state.listReads >= readsBeforeReconnect + 2, 'reconnect gate attempted failed owner list reads');
  await h.domain.service.current()!.settled();
  assert.equal(h.domain.session.live()?.runtimeKey() ?? null, null, 'must stay closed while owner list fails during reconnect');
  assert.throws(() => preDropGrant.assertCurrent());
  assert.deepEqual(fs.readFileSync(usageFile), beforeReconnectBytes);

  h.state.listFail = false;
  assert.equal(await h.domain.service.current()!.refresh(), true);
  await waitUntil(() => (h.domain.session.live()?.runtimeKey() ?? null) !== null, 'recovered after fresh reconnect read');
  assert.throws(() => preDropGrant.assertCurrent(), 'pre-disconnect grant must remain invalid after reconnect');

  const guestPostReconnect = await h.connectGuest('domain-guest-post-reconnect', SHARE_BUILTIN_ID, MEMBER_A);
  const postReq = h.openPayload({
    sessionId: 'domain-post-reconnect',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guestPostReconnect.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [postReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'guest allowed after reconnect recovery');
  assert.equal((await guestPostReconnect.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: postReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'post-reconnect' }] } }],
  })).ok, true);
  await pollUntil(guestPostReconnect.invoke, postReq.runId, [/reply:1/]);
  assert.equal((await guestPostReconnect.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: postReq.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs[2]!.closed, 'post-reconnect guest closed');
  await h.domain.service.guests!.settled();

  assert.deepEqual(
    readRecordedTurns(h.domain.service.writer.usageFile, SHARE_BUILTIN_ID, MEMBER_A),
    { turns: 2, tokens: 50 },
    'exactly two completed turns recorded with zero double write',
  );
});

test('real owner domain: revoked running guest keeps running if single cleanup fails (P1), survives retry exhaustion until re-triggered, and terminates without affecting normal peer', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t, { cleanup: { maxRetries: 1, retryDelayMs: 10 } });
  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_PLUGIN_ID, MEMBER_A);
  const normal = await h.connectNormal();

  const normalReq = h.openPayload({
    sessionId: 'domain-cleanup-normal',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'normal peer started');

  h.fakeMaker.setCompletePluginMcpHandshake(true);
  const guestReq = h.openPayload({
    sessionId: 'domain-cleanup-guest-plugin',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq] })).ok, true);
  await answerPluginMcpHandshake(guest.client, guest.target, guestReq.runId, 3);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest plugin engine run started');
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: guestReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn-before-revoke' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, guestReq.runId, [/reply:1/]);

  const guestPeer = providerShareGuestPeer(SHARE_PLUGIN_ID, MEMBER_A, GUEST_DEV_A);
  assert.equal(h.remoteAgentHost.activeControllers().includes(guestPeer), true);
  assert.equal(h.fakeMaker.runs[1]!.closed, false);
  await h.domain.syncGeneration();

  let failRevalidate = true;
  h.domain.attachRunHost(createHostRunProxy(h.remoteAgentHost, () => {
    if (failRevalidate) return Promise.reject(new Error('transient-revalidate-failure'));
    return h.remoteAgentHost.revalidateModelAccess();
  }));

  h.state.guestPluginOffered = false;

  const firstAttempt = await h.domain.syncAccess();
  assert.equal(firstAttempt.ok, false);
  assert.equal(firstAttempt.pending, true);
  assert.equal(h.domain.cleanupState().pending, true);
  assert.ok(h.state.warnings.some(msg => msg.includes('transient-revalidate-failure')));
  assert.equal(
    h.remoteAgentHost.activeControllers().includes(guestPeer),
    true,
    'proves P1: revoked running guest remains active on real RemoteAgentHost immediately after a failed cleanup',
  );
  assert.equal(h.fakeMaker.runs[1]!.closed, false);
  assert.equal(
    await h.domain.inbound.noteGenerationChange(h.remoteAgentHost),
    false,
    'without domain pending tracking, noteGenerationChange does not compensate when generationEpoch did not change',
  );
  assert.equal(h.fakeMaker.runs[1]!.closed, false);

  await waitUntil(
    () => h.domain.cleanupState().pending && !h.domain.cleanupState().retryScheduled && h.domain.cleanupState().failures >= 2,
    'bounded retry exhausts while revalidate failure persists',
  );
  assert.equal(h.fakeMaker.runs[1]!.closed, false, 'revoked guest remains active when retry budget is exhausted under persistent failure');

  failRevalidate = false;
  const retriggered = await h.domain.syncAccess();
  assert.equal(retriggered.ok, true);
  assert.equal(retriggered.pending, false);
  await waitUntil(() => h.fakeMaker.runs[1]!.closed, 're-trigger after retry exhaustion terminates revoked guest on real RemoteAgentHost');
  assert.equal(h.domain.cleanupState().pending, false);
  assert.equal(h.remoteAgentHost.activeControllers().includes(guestPeer), false);
  assert.equal(h.fakeMaker.runs[0]!.closed, false, 'normal same-account peer stays unaffected');
});

test('real owner domain wiring: enter-hold event alone triggers generation cleanup, aborts guest, fences old grant, and keeps delegation read-only query available', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t);
  let revalidateCalls = 0;
  h.domain.attachRunHost(createHostRunProxy(h.remoteAgentHost, () => {
    revalidateCalls++;
    return h.remoteAgentHost.revalidateModelAccess();
  }));

  const deleg = h.domain.currentDelegation();
  assert.ok(deleg);
  await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'domain-enter-hold-deleg',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 1,
  }, { current() {}, check() {}, signal: deleg.signal });

  const normal = await h.connectNormal();
  const normalReq = h.openPayload({
    sessionId: 'domain-enter-hold-normal',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'normal peer running before hold');
  const normalRun = h.fakeMaker.runs[0]!;

  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A);
  const guestReq = h.openPayload({
    sessionId: 'domain-enter-hold-guest',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest running before hold');
  const guestRun = h.fakeMaker.runs[1]!;
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: guestReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'pre-hold' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, guestReq.runId, [/reply:1/]);
  await h.domain.service.guests!.settled();

  const oldGrant = h.domain.service.guests!.admission.view.captureGuest(
    providerShareGuestPeer(SHARE_BUILTIN_ID, MEMBER_A, GUEST_DEV_A),
  );
  oldGrant.assertCurrent();
  revalidateCalls = 0;

  h.state.held = true;
  h.state.holdGeneration++;
  h.emitProfileHold();

  await waitUntil(() => guestRun.closed, 'enter-hold event alone must abort running guest without manual syncGeneration');
  await waitUntil(() => revalidateCalls >= 1, 'enter-hold event alone must trigger cleanup revalidation');
  await waitUntil(() => !h.domain.cleanupState().pending, 'enter-hold cleanup completes cleanly');
  assert.equal(normalRun.closed, false, 'normal same-account peer must stay alive during hold');
  assert.throws(() => oldGrant.assertCurrent(), /expired|unavailable/i);
  assert.equal(deleg.signal.aborted, false, 'existing live delegation handle stays readable during hold');
  assert.equal(h.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);
  assert.equal(h.domain.inbound.isControllerAuthorized(providerShareGuestPeer(SHARE_BUILTIN_ID, MEMBER_A, GUEST_DEV_A)), false);
});

test('real owner domain wiring: unhold event alone triggers syncAccess to complete revalidateModelAccess and enforce post-hold access without manual sync', async context => {
  const t = lifoCleanup(context);
  const h = await createRealOwnerDomainHarness(t);
  let revalidateCalls = 0;
  h.domain.attachRunHost(createHostRunProxy(h.remoteAgentHost, () => {
    revalidateCalls++;
    return h.remoteAgentHost.revalidateModelAccess();
  }));

  const normal = await h.connectNormal();
  const normalReq = h.openPayload({
    sessionId: 'domain-unhold-normal',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'normal peer running before hold');
  const normalRun = h.fakeMaker.runs[0]!;

  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A);
  const guestReq = h.openPayload({
    sessionId: 'domain-unhold-guest',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest running before hold');
  const guestRun = h.fakeMaker.runs[1]!;
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: guestReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'before-unhold-test' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, guestReq.runId, [/reply:1/]);
  await h.domain.service.guests!.settled();

  const oldGrant = h.domain.service.guests!.admission.view.captureGuest(
    providerShareGuestPeer(SHARE_BUILTIN_ID, MEMBER_A, GUEST_DEV_A),
  );
  oldGrant.assertCurrent();

  h.state.held = true;
  h.state.holdGeneration++;
  h.emitBoundary();
  await waitUntil(() => guestRun.closed, 'enter-hold aborts pre-hold guest');
  await waitUntil(() => !h.domain.cleanupState().pending, 'hold cleanup settled');

  await h.models.set(PROVIDER_BUILTIN, ['model-kept'], MEMBER_A, () => {});
  revalidateCalls = 0;

  h.state.held = false;
  h.emitBoundary();

  await waitUntil(() => revalidateCalls >= 1, 'unhold event alone must trigger revalidateModelAccess via syncAccess without manual call');
  await waitUntil(() => h.domain.service.guests!.admission.state().phase === 'ready', 'unhold boundary recovers admission automatically');
  await waitUntil(() => !h.domain.cleanupState().pending, 'unhold syncAccess finishes cleanly');
  assert.throws(() => oldGrant.assertCurrent(), /expired|unavailable/i, 'pre-hold grant must stay invalid after unhold recovery');
  assert.equal(normalRun.closed, false, 'normal same-account peer must stay alive across hold and unhold');

  const guestRetry = await h.connectGuest('domain-unhold-guest-retry', SHARE_BUILTIN_ID, MEMBER_A);
  const narrowedRes = await guestRetry.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload({
      sessionId: 'domain-unhold-narrowed',
      agentKind: 'claude-code',
      providerId: PROVIDER_BUILTIN,
      model: 'model-allowed',
    })],
  });
  assert.equal(narrowedRes.ok, false);
  assert.match(JSON.stringify(narrowedRes), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/);

  const keptReq = h.openPayload({
    sessionId: 'domain-unhold-kept',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-kept',
  });
  assert.equal((await guestRetry.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [keptReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'still-allowed model can run after unhold recovery');
  assert.equal((await guestRetry.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: keptReq.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
});
