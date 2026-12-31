import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  REMOTE_AGENT_CHANNEL,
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
import { HOST_SHARE_DELEGATION_PORT_CLASSES } from '../agent/wave4/providerShareOwnerInboundCore.js';
import type { StandbyGuestsScope } from '../agent/wave4/providerShareStandbyGuestsCore.js';
import { HOST_DISPATCH_PORTS_WHILE_HELD } from '../device-link.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  DELEGATION_PARITY_ENDPOINT,
  attachDelegationHoldSync,
  buildDelegationOpenPayload,
  connectDelegationGuest,
  createDelegationDispatch,
  createDelegationFakeMaker,
  createDelegationLocalRelay,
  createDelegationVaultConfig,
  makeDelegationProviderView,
  pollUntil,
  readRecordedTurns,
  runCleanupSteps,
  waitUntil,
} from '../test-support/provider-share-owner-delegation.fixture.js';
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
import { createHostShareOwnerDelegationFactory } from './provider-share-owner-delegation.js';
import { createHostShareOwnerDomain } from './provider-share-owner-domain.js';
import { createHostProviderShareOwnerInbound } from './provider-share-owner-inbound.js';
import { createNodeStandbyFileIo } from './provider-share-standby-file-io.js';
import { createHostStandbyGuests } from './provider-share-standby-guests.js';
import { createHostStandbyMembers } from './provider-share-standby-members.js';
import type { BoundGuests } from './provider-share-wiring.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';

const OWNER_DEVICE = 'deleg-factory-owner-dev';
const NORMAL_DEVICE = 'deleg-factory-normal-dev';
const GUEST_DEV_A = 'deleg-factory-guest-a';
const DELEG_OWNER_DEVICE = 'remote-deleg-owner-pc';
const DELEG_GUEST_DEVICE = 'remote-deleg-guest-pc';
const STANDBY_GUEST_DEVICE = 'remote-standby-guest-pc';
const SHARE_BUILTIN_ID = 'share-df-builtin-1';
const SHARE_DELEG_ID = 'share-df-deleg-1';
const SHARE_STANDBY_ID = 'share-df-standby-1';
const MEMBER_A = 'member-alice';
const MEMBER_DELEG = 'member-deleg';
const MEMBER_STANDBY = 'member-standby';
const PROVIDER_BUILTIN = 'provider-df-builtin';
const PROVIDER_DELEG = 'provider-df-deleg';
const PROVIDER_NORMAL = 'provider-df-normal';
const JOINED_AT = '2026-12-25T00:00:00.000Z';
const DELEG_PEER = providerShareGuestPeer(SHARE_DELEG_ID, MEMBER_DELEG, DELEG_GUEST_DEVICE);
const STANDBY_PEER = providerShareGuestPeer(SHARE_STANDBY_ID, MEMBER_STANDBY, STANDBY_GUEST_DEVICE);

let harnessSeq = 0;

async function createRealDelegationFactoryHarness(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'b14b-deleg-factory-')));
  const owner = `deleg-factory-${++harnessSeq}`;
  const standbyMembersFile = path.join(dir, 'provider-share-standby-members.json');
  configureUserDataDir(dir);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  commitVolatileAppSession('cloud', owner, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
  });

  const relay = await createDelegationLocalRelay(t);
  const fakeMaker = createDelegationFakeMaker({ inputPerTurn: 15, outputPerTurn: 10, scaleByTurn: true });
  const state = {
    current: true,
    connected: true,
    authenticated: true,
    held: false,
    holdGeneration: 0,
    boundary: false,
    online: true,
    ownerScopeOverride: null as string | null,
    ownerDeviceOverride: null as string | null,
    remoteControlEnabled: true,
    controlEpoch: 1,
    revokedDelegOwner: false,
    providerAllowed: true,
    providerEpoch: 'deleg-ep-1',
    policyRevision: 1,
    delegProofId: 'secret-factory-proof-id-777',
    delegProofActive: true,
    delegGeneration: randomUUID(),
    standbyGeneration: randomUUID(),
    standbyPrepareCalls: 0,
    standbyCleanupCalls: 0,
    standbyWriterTransactions: 0,
    originWrites: 0,
    receiveWrites: 0,
    suppressWrites: 0,
    delegationFactoryBuilds: 0,
    bounceHoldOnReceive: false,
    bounceHoldOnCheck: false,
    warnings: [] as string[],
    ownedShares: [
      {
        shareId: SHARE_BUILTIN_ID,
        providerId: PROVIDER_BUILTIN,
        providerLabel: 'Factory Shared Builtin',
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
    return Response.json({ shares: structuredClone(state.ownedShares) });
  });

  const shareOwnerKey = () => state.ownerScopeOverride ?? `cloud:${owner}`;
  const ownerDeviceId = () => state.ownerDeviceOverride ?? OWNER_DEVICE;
  const models = createRemoteModelAccessStore({
    filePath: () => path.join(dir, 'remote-model-access.json'),
    scopeKey: shareOwnerKey,
  });
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], undefined, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], MEMBER_A, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});

  const standbyMembers = createHostStandbyMembers(createNodeStandbyFileIo(() => standbyMembersFile));
  const relayListeners = new Set<() => void>();
  const boundaries = new Set<() => void>();
  const lease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const serverApi = createHostServerApi({
    token: () => 'synthetic-factory-owner-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'en',
  });
  const lists = {
    serverApi,
    endpoint: () => DELEGATION_PARITY_ENDPOINT,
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
    readProviders: async () => [makeDelegationProviderView(PROVIDER_NORMAL, ['model-normal'])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER_NORMAL,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(dir, 'pi-agent-home'),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
  });

  let remoteAgentHost!: ReturnType<typeof createRemoteAgentHost>;
  let singleWriter: ReturnType<typeof createHostShareWriter> | null = null;
  let writerInstances = 0;

  const createDelegationSession = createHostShareOwnerDelegationFactory({
    factories: {
      createDelegation: createHostShareDelegation,
      createLease: createHostShareLease,
    },
    sources: {
      policyRevision: () => state.policyRevision,
      fence: peer => standbyMembers.members.fence(peer),
      authorization: {
        control: () => ({
          enabled: state.remoteControlEnabled,
          epoch: state.controlEpoch,
          revoked: id => state.revokedDelegOwner && id === DELEG_OWNER_DEVICE,
        }),
        provider: id => ({
          allowed: state.providerAllowed && id === PROVIDER_DELEG,
          epoch: state.providerEpoch,
        }),
      },
      delegation: () => {
        state.delegationFactoryBuilds++;
        const readProof = () => (state.delegProofActive
          ? {
            generation: state.delegGeneration,
            ownerDeviceId: DELEG_OWNER_DEVICE,
            expiresAt: Date.now() + 3_600_000,
            delegation: { id: state.delegProofId },
          }
          : null);
        return {
          allowLegacy: () => true,
          legacyEndpoint: () => DELEGATION_PARITY_ENDPOINT,
          origin: () => null,
          writer: () => ({
            private: { grant: async () => null, revoke: async () => false },
            linked: { grant: async () => null, revoke: async () => false },
          }),
          routes: { proof: () => null, check: async () => null },
          private: {
            proof: () => readProof(),
            wait: async () => {
              if (state.bounceHoldOnCheck) {
                state.bounceHoldOnCheck = false;
                state.held = true;
                state.holdGeneration++;
                for (const fn of [...boundaries]) fn();
                state.held = false;
                for (const fn of [...boundaries]) fn();
                await domain.service.current()!.refresh();
                return {
                  generation: state.delegGeneration,
                  ownerDeviceId: DELEG_OWNER_DEVICE,
                  expiresAt: Date.now() + 3_600_000,
                  delegation: { id: state.delegProofId },
                };
              }
              return readProof();
            },
          },
          linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
          legacy: { grant: async () => ({}), revoke: async () => {}, check: async () => ({ active: false }) },
          cleanup: async () => {},
        };
      },
      lease: () => ({
        running: async () => new Map(),
        origin(_peer, _id, _owner, beforeWrite) { beforeWrite(); state.originWrites++; },
        receive: async (_peer, _id, _owner, _policy, beforeWrite) => {
          if (state.bounceHoldOnReceive) {
            state.bounceHoldOnReceive = false;
            state.held = true;
            state.holdGeneration++;
            for (const fn of [...boundaries]) fn();
            state.held = false;
            for (const fn of [...boundaries]) fn();
            await domain.service.current()!.refresh();
          }
          beforeWrite();
          state.receiveWrites++;
        },
        suppress(_peer, _id, _owner, _group, beforeWrite) { beforeWrite(); state.suppressWrites++; },
      }),
      standby: ({ active, ownerScope, ownerDeviceId: boundDevice, signal, lease: boundLease, isCurrent }) => {
        const standbyScope: StandbyGuestsScope = {
          owner: ownerScope,
          device: boundDevice,
          endpoint: DELEGATION_PARITY_ENDPOINT,
          signal,
          guard: () => ({
            signal,
            current: () => { if (!isCurrent()) throw new Error('standby scope rotated'); },
            check: () => {
              if (!isCurrent()) throw new Error('standby scope rotated');
              active.check();
            },
          }),
          route: peer => (peer === STANDBY_PEER ? { ownerDeviceId: DELEG_OWNER_DEVICE, revision: 'rev-1' } : null),
          enabled: () => state.remoteControlEnabled && !state.held,
          pending: () => standbyMembers.ports.pending(),
          read: peer => standbyMembers.ports.read(peer),
          replace: async (peer, version, member, beforeWrite) => {
            assert.ok(singleWriter, 'standby replace must use single service writer');
            const receipt = await singleWriter.transact<string>(standbyMembersFile, async tx => {
              const check = () => {
                beforeWrite();
                tx.check();
                active.check();
              };
              check();
              state.standbyWriterTransactions++;
              const nextVersion = await standbyMembers.ports.replace(peer, version, member, check);
              tx.check();
              active.check();
              tx.committed(nextVersion);
              return nextVersion;
            });
            return receipt.reply();
          },
          cleanup: async (_peer, _reapproved, guard) => {
            guard.check();
            state.standbyCleanupCalls++;
          },
          prepare: async (_shareId, _identity, options) => {
            options.beforeSend();
            state.standbyPrepareCalls++;
            return {
              joinedAt: 1_700_000_000_000,
              ownerDeviceId: DELEG_OWNER_DEVICE,
              groupProviderId: PROVIDER_DELEG,
              allowFast: false,
              revision: 1,
              assignments: [{
                shareId: SHARE_STANDBY_ID,
                memberId: MEMBER_STANDBY,
                guestDeviceId: STANDBY_GUEST_DEVICE,
                executorDeviceId: boundDevice,
                sessionId: 'standby-sess-1',
                providerId: PROVIDER_DELEG,
                model: 'codex-deleg',
                generation: state.standbyGeneration,
                expiresAt: Date.now() + 600_000,
              }],
            };
          },
          accept: async (_shareId, _input, options) => { options.beforeSend(); },
          complete: async (_shareId, _input, options) => { options.beforeSend(); },
        };
        return createHostStandbyGuests(standbyScope, () => (isCurrent() ? standbyScope : null), () => boundLease);
      },
    },
  });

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
              selfDeviceId: ownerDeviceId,
              remoteControlEnabled: () => state.remoteControlEnabled,
              providerRemote: id => id === PROVIDER_BUILTIN,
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
          writer: input => {
            writerInstances++;
            singleWriter = createHostShareWriter(input);
            return singleWriter;
          },
          attribution: ({ writer, usage, grant }) => ({
            party: createHostShareAttribution({
              writer,
              usage,
              grant,
              selfDeviceId: ownerDeviceId,
              holdGeneration: () => state.holdGeneration,
              isProfileHeld: () => state.held,
              recordFailed: () => {},
              session: { providerOf: () => PROVIDER_BUILTIN, bindingOf: () => null },
            }),
          }),
          guests,
          vault: createDelegationVaultConfig({ owner, ownerDevice: OWNER_DEVICE }),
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
      createDelegationSession,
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
          supportsHostToolsOnly: () => true,
          isOffered: () => false,
        },
        pluginRemoteUse: { isOfferedToGuests: () => false, isModelTurnedOff: () => false },
        builtin: builtinHosting,
        guestHosting: { getMaker: () => fakeMaker.maker as never },
      }),
    },
    sources: {
      ownerScope: shareOwnerKey,
      ownerDeviceId,
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model !== 'model-unavailable',
      buildAccessInput({ active, lifecycle, ownerScope }): HostShareOwnerAccessScope {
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
        return {
          models,
          policyRevision: () => state.policyRevision,
          ownerLifetime: getDataOwnerLifetime,
          captureOwner: active.command.owner.capture,
          providerAllowed: (id: string) => id === PROVIDER_BUILTIN,
          readProviders: async () => [makeDelegationProviderView(PROVIDER_BUILTIN, ['model-allowed'])],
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

  const dispatch = createDelegationDispatch({
    dispatchDelegationPorts: domain.inbound.dispatchDelegationPorts as unknown as Record<string, unknown>,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    providerShareAccess: domain.inbound.providerShareAccess,
    remoteAgentHandler: domain.inbound.createRemoteAgentHandler(remoteAgentHost),
    deviceName: OWNER_DEVICE,
    shareOwnerKey,
    isCurrent: () => state.current,
    isRemoteControlEnabled: () => state.remoteControlEnabled,
  });
  t.after(() => runCleanupSteps([
    () => dispatch.setRemoteAgentHandler(null),
    () => dispatch.setProviderShareAccess(null),
  ]));

  assert.equal(await domain.start(), true, 'owner domain with real delegation factory must start');

  const detachHoldSync = attachDelegationHoldSync({
    boundaries,
    isHeld: () => state.held,
    settled: () => domain.service.current()?.settled(),
    syncOnHold: () => domain.syncGeneration(),
    syncOnUnhold: () => domain.syncAccess(),
  });
  t.after(detachHoldSync);

  const ownerClient = relay.spawnClient(OWNER_DEVICE);
  await waitUntil(() => ownerClient.getStatus() === 'online', 'owner client online');
  const unbind = dispatch.wireInboundDispatch(ownerClient);
  t.after(() => runCleanupSteps([
    () => unbind(),
    () => dispatch.dropAllControllers(ownerClient, 'shutdown', []),
  ]));

  return {
    dir,
    standbyMembersFile,
    state,
    domain,
    fakeMaker,
    connectGuest: (deviceId: string, shareId: string, memberId: string) =>
      connectDelegationGuest(relay, { deviceId, shareId, memberId, hostDevice: OWNER_DEVICE }),
    openPayload: (opts: { sessionId: string; agentKind: string; providerId: string; model: string }) =>
      buildDelegationOpenPayload(dir, opts),
    writerInstances: () => writerInstances,
    emitBoundary: () => { for (const fn of [...boundaries]) fn(); },
  };
}

test('owner delegation factory is loaded only by the cutover execution and creates no second writer', async context => {
  const t = lifoCleanup(context);
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-share-owner-delegation|providerShareOwnerDelegationCore|createHostShareOwnerDelegationFactory|createProviderShareOwnerDelegationCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(
    readers.sort(),
    ['agent/wave4/providerShareOwnerDelegationCore.ts', 'assembly/provider-share-cutover-execution.ts', 'assembly/provider-share-owner-delegation.ts'].map(f => path.normalize(f)),
  );
  for (const file of readers) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|registerHost|hostIpcEntries|hostIpcDomains|setProviderShareAccess|installProviderShareUsageStore|setProviderShareReshareEvents/,
    );
  }
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  for (const key of Object.keys(HOST_SHARE_DELEGATION_PORT_CLASSES) as Array<keyof typeof HOST_SHARE_DELEGATION_PORT_CLASSES>) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[key], 'unbound');
    assert.equal(HOST_SHARE_DELEGATION_PORT_CLASSES[key], 'read');
  }
  assert.throws(() => createHostShareOwnerDelegationFactory({} as never), /requires all factories and sources/);

  const h = await createRealDelegationFactoryHarness(t);
  assert.equal(h.writerInstances(), 1);
  assert.equal(h.state.delegationFactoryBuilds, 1);
});

test('real delegation factory reuses disk standby fence, proof, and authorization sources end to end', async context => {
  const t = lifoCleanup(context);
  const h = await createRealDelegationFactoryHarness(t);
  const deleg = h.domain.currentDelegation();
  assert.ok(deleg);
  const guard = { current() {}, check() {}, signal: deleg.signal };

  await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'df-sess-1',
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

  const rows = ports.delegatedProviderShareLeases();
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes(h.state.delegProofId), false);
  assert.equal('token' in rows[0]!.lease, false);
  assert.equal('proofId' in rows[0]!.lease, false);

  fs.writeFileSync(h.standbyMembersFile, JSON.stringify({ members: { [DELEG_PEER]: { joinedAt: 100 } } }));
  assert.equal(deleg.port.fence(DELEG_PEER), 'clean');
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
  assert.ok(ports.delegatedProviderShareGuestAccess(DELEG_PEER));

  fs.writeFileSync(h.standbyMembersFile, JSON.stringify({ members: { [DELEG_PEER]: { joinedAt: 100, pendingCleanup: true } } }));
  assert.equal(deleg.port.fence(DELEG_PEER), 'pending_cleanup');
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(h.domain.inbound.providerShareAccess.denial?.(DELEG_PEER), 'delegation-blocked');
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);

  const corruptBytes = '{not-valid-json';
  fs.writeFileSync(h.standbyMembersFile, corruptBytes);
  assert.equal(deleg.port.fence(DELEG_PEER), 'unreadable');
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(h.domain.inbound.providerShareAccess.denial?.(DELEG_PEER), 'delegation-blocked');
  assert.equal(fs.readFileSync(h.standbyMembersFile, 'utf8'), corruptBytes);

  fs.rmSync(h.standbyMembersFile, { force: true });
  assert.equal(deleg.port.fence(DELEG_PEER), 'none');
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);

  h.state.remoteControlEnabled = false;
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(h.domain.inbound.providerShareAccess.denial?.(DELEG_PEER), 'remote-control-off');
  h.state.remoteControlEnabled = true;

  h.state.revokedDelegOwner = true;
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(h.domain.inbound.providerShareAccess.denial?.(DELEG_PEER), 'delegation-owner-revoked');
  h.state.revokedDelegOwner = false;

  h.state.providerEpoch = 'deleg-ep-2';
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(h.domain.inbound.providerShareAccess.denial?.(DELEG_PEER), 'provider-not-remote');
});

test('real standby availability prepare runs through single writer and profile hold allows read-only revocation with zero disk writes', async context => {
  const t = lifoCleanup(context);
  const h = await createRealDelegationFactoryHarness(t);
  const deleg = h.domain.currentDelegation();
  assert.ok(deleg);
  assert.equal(typeof deleg.port.prepareAvailability, 'function');
  const guard = { current() {}, check() {}, signal: deleg.signal };

  await h.domain.inbound.providerShareAccess.ensureKnown(STANDBY_PEER);
  assert.equal(h.state.standbyPrepareCalls, 1);
  assert.equal(h.state.standbyWriterTransactions, 1);
  assert.equal(h.writerInstances(), 1);
  assert.equal(fs.existsSync(h.standbyMembersFile), true);
  assert.deepEqual(h.domain.inbound.dispatchDelegationPorts.delegatedProviderShareGuestAccess(STANDBY_PEER), {
    shareId: SHARE_STANDBY_ID,
    memberId: MEMBER_STANDBY,
    providerId: PROVIDER_DELEG,
  });

  await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'df-hold-direct',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 2,
  }, guard);

  const ports = h.domain.inbound.dispatchDelegationPorts;
  assert.equal(ports.delegatedProviderShareLeases().length, 2);

  const usageFile = h.domain.service.writer.usageFile;
  const usageBefore = fs.existsSync(usageFile) ? fs.readFileSync(usageFile) : null;
  const standbyBefore = fs.readFileSync(h.standbyMembersFile);
  const standbyMtimeBefore = fs.statSync(h.standbyMembersFile).mtimeMs;
  const originWritesBeforeHold = h.state.originWrites;

  h.state.held = true;
  h.state.holdGeneration++;
  h.emitBoundary();

  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER), null);
  assert.equal(ports.delegatedProviderShareGuestAccess(STANDBY_PEER), null);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);

  await assert.rejects(
    () => deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_DELEG_ID,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId: 'df-hold-blocked',
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: h.state.delegGeneration,
      cleanupEpoch: 2,
    }, guard),
  );
  await assert.rejects(() => deleg.port.prepareAvailability!(STANDBY_PEER));
  assert.equal(h.state.standbyPrepareCalls, 1);
  assert.equal(h.state.originWrites, originWritesBeforeHold);

  const heldRows = ports.delegatedProviderShareLeases();
  assert.equal(heldRows.length, 2);
  for (const row of heldRows) {
    ports.invalidateProviderShareDelegation(row.peer, row.sessionId, row.lease.nonce);
  }
  assert.equal(ports.delegatedProviderShareLeases().length, 0);

  const usageAfter = fs.existsSync(usageFile) ? fs.readFileSync(usageFile) : null;
  assert.deepEqual(usageAfter, usageBefore);
  assert.deepEqual(fs.readFileSync(h.standbyMembersFile), standbyBefore);
  assert.equal(fs.statSync(h.standbyMembersFile).mtimeMs, standbyMtimeBefore);

  h.state.held = false;
  h.emitBoundary();
  assert.equal(await h.domain.service.current()!.refresh(), true);
  assert.equal(ports.delegatedProviderShareLeases().length, 0);

  await deleg.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'df-post-hold',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 2,
  }, guard);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
});

test('handover, owner/device rotation, and stop/start invalidate all old leases immediately with zero double writes', async context => {
  const t = lifoCleanup(context);
  const h = await createRealDelegationFactoryHarness(t);
  const d1 = h.domain.currentDelegation()!;
  const g1 = { current() {}, check() {}, signal: d1.signal };
  await d1.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'df-gen-1',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 1,
  }, g1);
  const receipt1 = d1.lease.captureReceipt(DELEG_PEER, 'df-gen-1');
  assert.ok(receipt1);
  const row1 = d1.port.leases()[0]!;
  assert.ok(row1);

  assert.equal(await h.domain.handover({ confirmRetired: () => true }), true);
  assert.equal(d1.signal.aborted, true);
  assert.deepEqual(d1.port.leases(), []);
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  assert.equal(d1.port.locallyProven?.(DELEG_PEER), false);
  assert.equal(d1.port.fence(DELEG_PEER), 'unreadable');
  assert.equal(receipt1(), null);
  assert.throws(() => d1.lease.leases());
  assert.throws(() => d1.port.invalidate(row1.peer, row1.sessionId, row1.nonce, g1));
  await assert.rejects(() => d1.port.prepareAvailability!(STANDBY_PEER));

  const d2 = h.domain.currentDelegation()!;
  assert.notEqual(d2, d1);
  assert.equal(d2.signal.aborted, false);
  assert.deepEqual(d2.port.leases(), []);
  assert.equal(h.state.delegationFactoryBuilds, 2);

  const g2 = { current() {}, check() {}, signal: d2.signal };
  await d2.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'df-gen-2',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 1,
  }, g2);
  const receipt2 = d2.lease.captureReceipt(DELEG_PEER, 'df-gen-2');
  assert.ok(receipt2);
  const row2 = d2.port.leases()[0]!;

  h.state.ownerDeviceOverride = 'rotated-other-device';
  assert.deepEqual(d2.port.leases(), []);
  assert.equal(d2.signal.aborted, true);
  assert.equal(d2.port.signal.aborted, true);
  assert.equal(d2.port.guestAccess(DELEG_PEER), null);
  assert.equal(d2.port.fence(DELEG_PEER), 'unreadable');
  assert.equal(receipt2(), null);
  assert.throws(() => d2.port.invalidate(row2.peer, row2.sessionId, row2.nonce, g2));

  await h.domain.syncGeneration();
  assert.equal(d2.signal.aborted, true);
  h.state.ownerDeviceOverride = null;

  assert.equal(await h.domain.stop(), true);
  assert.equal(h.domain.currentDelegation(), null);
  assert.equal(await h.domain.start(), true);

  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A);
  const req = h.openPayload({
    sessionId: 'df-live-guest-turn',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'guest started after rotation');
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hello-factory' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, req.runId, [/reply:1/]);
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs[0]!.closed, 'guest closed');
  await h.domain.service.guests!.settled();

  assert.equal(h.writerInstances(), 1);
  assert.deepEqual(
    readRecordedTurns(h.domain.service.writer.usageFile, SHARE_BUILTIN_ID, MEMBER_A),
    { turns: 1, tokens: 25 },
  );
});

test('real owner domain: transient identity dip aborts derived handle signal and mid-grant hold bounce writes zero', async context => {
  const t = lifoCleanup(context);
  const h = await createRealDelegationFactoryHarness(t);
  const d1 = h.domain.currentDelegation()!;
  const readGuard = { current() {}, check() {}, signal: d1.signal };
  const captureWriteGuard = () => {
    const ownerCheck = h.domain.service.current()!.command.owner.capture();
    return {
      current() { ownerCheck(); },
      check() { ownerCheck(); },
      signal: d1.signal,
    };
  };

  h.state.delegProofActive = false;
  h.state.bounceHoldOnCheck = true;
  const originBefore = h.state.originWrites;
  await assert.rejects(
    () => d1.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_DELEG_ID,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId: 'df-hold-bounce-check',
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: h.state.delegGeneration,
      cleanupEpoch: 1,
    }, readGuard),
  );
  assert.equal(h.state.originWrites, originBefore);
  assert.equal(d1.port.leases().length, 0);

  h.state.delegProofActive = true;
  h.state.bounceHoldOnReceive = true;
  await assert.rejects(
    () => d1.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_DELEG_ID,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId: 'df-hold-bounce-receive',
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: h.state.delegGeneration,
      cleanupEpoch: 1,
      fastPolicy: { group: PROVIDER_DELEG, revision: 1, allowFast: false },
    }, captureWriteGuard()),
  );
  assert.equal(h.state.receiveWrites, 0);
  assert.equal(h.state.suppressWrites, 0);
  assert.equal(h.state.originWrites, originBefore);
  assert.equal(d1.port.leases().length, 0);

  await d1.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: 'df-normal-after-bounce',
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: h.state.delegGeneration,
    cleanupEpoch: 1,
    fastPolicy: { group: PROVIDER_DELEG, revision: 1, allowFast: false },
  }, captureWriteGuard());
  assert.equal(h.state.receiveWrites, 1);
  assert.equal(h.state.originWrites, originBefore + 1);
  assert.equal(d1.port.leases().length, 1);

  h.state.ownerScopeOverride = '';
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  assert.equal(d1.signal.aborted, true);
  assert.equal(d1.port.signal.aborted, true);

  h.state.ownerScopeOverride = null;
  assert.equal(d1.signal.aborted, true);
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
});

test('cross-generation late release/revoke never harms new generation lease, while real guest disconnect and current revocation fail closed', async context => {
  const t = lifoCleanup(context);
  const h = await createRealDelegationFactoryHarness(t);
  const sharedSessionId = 'df-cross-gen-same-session';

  const d1 = h.domain.currentDelegation()!;
  const g1 = { current() {}, check() {}, signal: d1.signal };
  const gen1 = h.state.delegGeneration;
  await d1.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: sharedSessionId,
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: gen1,
    cleanupEpoch: 1,
  }, g1);
  const row1 = d1.port.leases()[0]!;
  assert.ok(row1);
  const nonce1 = row1.nonce;

  assert.equal(await h.domain.handover({ confirmRetired: () => true }), true);
  assert.equal(d1.signal.aborted, true);

  const d2 = h.domain.currentDelegation()!;
  assert.notEqual(d2, d1);
  const g2 = { current() {}, check() {}, signal: d2.signal };
  const gen2 = randomUUID();
  h.state.delegGeneration = gen2;
  await d2.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: sharedSessionId,
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: gen2,
    cleanupEpoch: 2,
  }, g2);
  const row2 = d2.port.leases()[0]!;
  assert.ok(row2);
  const nonce2 = row2.nonce;
  assert.notEqual(nonce2, nonce1);
  const receipt2 = d2.lease.captureReceipt(DELEG_PEER, sharedSessionId);
  assert.ok(receipt2);

  assert.throws(() => d1.port.invalidate(DELEG_PEER, sharedSessionId, nonce1, g1));
  d2.port.invalidate(DELEG_PEER, sharedSessionId, nonce1, g2);
  await assert.rejects(() => d1.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'revoke',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: sharedSessionId,
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: gen1,
  }, g1));
  await d2.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'revoke',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: sharedSessionId,
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: gen1,
  }, g2);

  assert.equal(d2.port.leases().length, 1);
  assert.equal(d2.port.leases()[0]!.nonce, nonce2);
  assert.deepEqual(d2.port.guestAccess(DELEG_PEER), {
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    providerId: PROVIDER_DELEG,
  });
  assert.deepEqual(h.domain.inbound.dispatchDelegationPorts.delegatedProviderShareGuestAccess(DELEG_PEER), {
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    providerId: PROVIDER_DELEG,
  });
  assert.ok(receipt2());

  const guest1 = await h.connectGuest(DELEG_GUEST_DEVICE, SHARE_DELEG_ID, MEMBER_DELEG);
  guest1.client.stop();
  await assert.rejects(() => guest1.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] }));
  assert.equal(d2.port.leases().length, 1);
  assert.equal(d2.port.leases()[0]!.nonce, nonce2);

  const guest2 = await h.connectGuest(DELEG_GUEST_DEVICE, SHARE_DELEG_ID, MEMBER_DELEG);
  guest2.client.stop();

  await d2.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
    op: 'delegate',
    action: 'revoke',
    shareId: SHARE_DELEG_ID,
    memberId: MEMBER_DELEG,
    guestDeviceId: DELEG_GUEST_DEVICE,
    sessionId: sharedSessionId,
    providerId: PROVIDER_DELEG,
    model: 'codex-deleg',
    generation: gen2,
  }, g2);
  assert.equal(d2.port.leases().length, 0);
  assert.equal(d2.port.guestAccess(DELEG_PEER), null);
  assert.deepEqual(receipt2(), { ownerDeviceId: DELEG_OWNER_DEVICE, generation: gen2 });
  await assert.rejects(() => h.connectGuest(DELEG_GUEST_DEVICE, SHARE_DELEG_ID, MEMBER_DELEG));

  assert.equal(await h.domain.handover({ confirmRetired: () => true }), true);
  assert.equal(receipt2(), null);
});
