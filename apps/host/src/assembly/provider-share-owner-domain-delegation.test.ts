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
import type { StandbyGuestsScope } from '../agent/wave4/providerShareStandbyGuestsCore.js';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  DELEGATION_PARITY_ENDPOINT,
  answerPluginMcpHandshake,
  attachDelegationHoldSync,
  buildDelegationOpenPayload,
  connectDelegationGuest,
  connectDelegationNormal,
  createDelegationDispatch,
  createDelegationFakeMaker,
  createDelegationHostRunProxy,
  createDelegationLocalRelay,
  createDelegationVaultConfig,
  makeDelegationProviderView,
  pollUntil,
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

const OWNER_DEVICE = 'joint-d6d8-owner-dev';
const NORMAL_DEVICE = 'joint-d6d8-normal-dev';
const NORMAL_DEVICE_2 = 'joint-d6d8-normal-dev-2';
const GUEST_DEV_A = 'joint-d6d8-guest-a';
const GUEST_DEV_B = 'joint-d6d8-guest-b';
const DELEG_OWNER_DEVICE = 'joint-d6d8-deleg-owner';
const DELEG_GUEST_DEVICE = 'joint-d6d8-deleg-guest';
const STANDBY_GUEST_DEVICE = 'joint-d6d8-standby-guest';
const SHARE_BUILTIN_ID = 'share-joint-builtin-1';
const SHARE_PLUGIN_ID = 'share-joint-plugin-1';
const SHARE_DELEG_ID = 'share-joint-deleg-1';
const SHARE_STANDBY_ID = 'share-joint-standby-1';
const MEMBER_A = 'member-alice';
const MEMBER_PAUSED = 'member-paused';
const MEMBER_DELEG = 'member-deleg';
const MEMBER_STANDBY = 'member-standby';
const PROVIDER_BUILTIN = 'provider-joint-builtin';
const PROVIDER_PLUGIN = 'provider-joint-plugin';
const PROVIDER_DELEG = 'provider-joint-deleg';
const PROVIDER_NORMAL = 'provider-joint-normal';
const JOINED_AT = '2026-12-26T00:00:00.000Z';
const DELEG_PEER = providerShareGuestPeer(SHARE_DELEG_ID, MEMBER_DELEG, DELEG_GUEST_DEVICE);
const STANDBY_PEER = providerShareGuestPeer(SHARE_STANDBY_ID, MEMBER_STANDBY, STANDBY_GUEST_DEVICE);

function makeOwnedShares(deviceId: string): ProviderShareOwned[] {
  return [
    {
      shareId: SHARE_BUILTIN_ID,
      providerId: PROVIDER_BUILTIN,
      providerLabel: 'Joint Builtin',
      hostDeviceId: deviceId,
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
      providerLabel: 'Joint Plugin',
      hostDeviceId: deviceId,
      createdAt: JOINED_AT,
      requests: [],
      members: [
        {
          memberId: MEMBER_A,
          displayName: 'Alice',
          avatarUrl: null,
          region: 'global' as const,
          status: 'active' as const,
          joinedAt: JOINED_AT,
        },
        {
          memberId: MEMBER_PAUSED,
          displayName: 'Paused Guest',
          avatarUrl: null,
          region: 'global' as const,
          status: 'paused' as const,
          joinedAt: JOINED_AT,
        },
      ],
    },
  ];
}

async function createJointDomainDelegationHarness(t: TestContext) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-joint-d6d8-')));
  const owner = `joint-d6d8-owner-${randomUUID().slice(0, 8)}`;
  configureUserDataDir(dir);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  commitVolatileAppSession('cloud', owner, true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
  });

  const state = {
    current: true,
    authenticated: true,
    boundary: false,
    held: false,
    holdGeneration: 1,
    policyRevision: 1,
    connected: true,
    online: true,
    remoteControlEnabled: true,
    guestPluginOffered: true,
    ownerScopeOverride: null as string | null,
    ownerDeviceOverride: null as string | null,
    controlEpoch: 1,
    providerAllowed: true,
    providerEpoch: 'prov-ep-1',
    delegProofActive: true,
    delegGeneration: randomUUID(),
    delegProofId: 'proof-joint-1',
    delegationFactoryBuilds: 0,
    originWrites: 0,
    receiveWrites: 0,
    suppressWrites: 0,
    standbyPrepareCalls: 0,
    listGate: null as (() => Promise<void>) | null,
    warnings: [] as string[],
  };

  const shareOwnerKey = () => (state.ownerScopeOverride !== null ? state.ownerScopeOverride : `cloud:${owner}`);
  const ownerDeviceId = () => (state.ownerDeviceOverride !== null ? state.ownerDeviceOverride : OWNER_DEVICE);

  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error('Unexpected fetch ' + url);
    if (state.listGate) await state.listGate();
    return Response.json({ shares: structuredClone(makeOwnedShares(ownerDeviceId())) });
  });

  const fakeMaker = createDelegationFakeMaker({ inputPerTurn: 10, outputPerTurn: 5 });
  const relay = await createDelegationLocalRelay(t);
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();

  const models = createRemoteModelAccessStore({
    filePath: () => path.join(dir, 'remote-model-access.json'),
    scopeKey: shareOwnerKey,
  });
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], undefined, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], MEMBER_A, () => {});
  await models.set(PROVIDER_PLUGIN, ['plugin-ok'], undefined, () => {});
  await models.set(PROVIDER_PLUGIN, ['plugin-ok'], MEMBER_A, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});

  const standbyMembersFile = path.join(dir, 'standby-members.json');
  const standbyMembers = createHostStandbyMembers(createNodeStandbyFileIo(() => standbyMembersFile));

  const lease = { profile: dir, assertCurrent() {}, assertDeliveryCurrent() {} };
  const serverApi = createHostServerApi({
    token: () => 'synthetic-joint-owner-token',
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

  let host1!: ReturnType<typeof createRemoteAgentHost>;
  let host2!: ReturnType<typeof createRemoteAgentHost>;
  let singleWriter: ReturnType<typeof createHostShareWriter> | null = null;
  let writerInstances = 0;
  let serviceCloseCalls = 0;
  let writerCloseCalls = 0;
  const clearCounts = new WeakMap<object, number>();
  const createdDelegations: object[] = [];

  const createDelegationSession = createHostShareOwnerDelegationFactory({
    factories: {
      createDelegation: live => {
        const inner = createHostShareDelegation(live);
        const origClear = inner.clear.bind(inner);
        const wrapped = {
          ...inner,
          clear() {
            clearCounts.set(wrapped, (clearCounts.get(wrapped) ?? 0) + 1);
            return origClear();
          },
        };
        clearCounts.set(wrapped, 0);
        createdDelegations.push(wrapped);
        return wrapped;
      },
      createLease: createHostShareLease,
    },
    sources: {
      policyRevision: () => state.policyRevision,
      fence: peer => standbyMembers.members.fence(peer),
      authorization: {
        control: () => ({
          enabled: state.remoteControlEnabled,
          epoch: state.controlEpoch,
          revoked: () => false,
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
          private: { proof: () => readProof(), wait: async () => readProof() },
          linked: { proof: () => null, connected: () => false, wait: async () => ({ active: false }) },
          legacy: { grant: async () => ({}), revoke: async () => {}, check: async () => ({ active: false }) },
          cleanup: async () => {},
        };
      },
      lease: () => ({
        running: async () => new Map(),
        origin(_peer, _id, _owner, beforeWrite) { beforeWrite(); state.originWrites++; },
        receive: async (_peer, _id, _owner, _policy, beforeWrite) => { beforeWrite(); state.receiveWrites++; },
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
              const nextVersion = await standbyMembers.ports.replace(peer, version, member, check);
              tx.check();
              active.check();
              tx.committed(nextVersion);
              return nextVersion;
            });
            return receipt.reply();
          },
          cleanup: async (_peer, _reapproved, guard) => { guard.check(); },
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
                sessionId: 'standby-joint-1',
                providerId: PROVIDER_DELEG,
                model: 'codex-deleg',
                generation: state.delegGeneration,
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
      ) => BoundGuests) => {
        const wired = wireHostShares(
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
            writer: input => {
              writerInstances++;
              const realWriter = createHostShareWriter(input);
              const origWriterClose = realWriter.close.bind(realWriter);
              singleWriter = {
                ...realWriter,
                close() {
                  writerCloseCalls++;
                  return origWriterClose();
                },
              };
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
        );
        const origServiceClose = wired.close.bind(wired);
        return {
          ...wired,
          close() {
            serviceCloseCalls++;
            return origServiceClose();
          },
        };
      },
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
        isControllerAuthorized: c => c === NORMAL_DEVICE || c === NORMAL_DEVICE_2,
        remoteModels: providerId => models.read(providerId).models ?? null,
        pluginEngines: {
          getMaker: () => fakeMaker.maker as never,
          supportsHostToolsOnly: () => true,
          isOffered: id => id === PROVIDER_PLUGIN,
        },
        pluginRemoteUse: {
          isOfferedToGuests: id => id === PROVIDER_PLUGIN && state.guestPluginOffered,
          isModelTurnedOff: () => false,
        },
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
          providerAllowed: (id: string) => id === PROVIDER_BUILTIN || id === PROVIDER_PLUGIN,
          readProviders: async () => [
            makeDelegationProviderView(PROVIDER_BUILTIN, ['model-allowed']),
            makeDelegationProviderView(PROVIDER_PLUGIN, ['plugin-ok']),
          ],
          modelAvailable: (_id: string, model: string) => model !== 'model-unavailable',
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match: (controller: string) => boolean, key: string) => host1.abortReshare(match, key),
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
    cleanup: { maxRetries: 1, retryDelayMs: 10 },
  });

  t.after(async () => {
    await domain.close();
  });

  const makeRunHost = (runsSubdir: string) => createRemoteAgentHost({
    checkHostedReserve: builtinHosting.checkHostedReserve,
    ...domain.inbound.remoteAgentHostDeps,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    controllerTrust: controller => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    captureOwner: () => ({ owner: shareOwnerKey() }),
    isOwnerCurrent: () => state.current,
    runsRoot: path.join(dir, runsSubdir),
    log: { info: () => {}, warn: (m: string, meta?: unknown) => { state.warnings.push(`host:${m}:${JSON.stringify(meta)}`); }, debug: () => {} },
  });

  host1 = makeRunHost('remote-agent-1');
  host2 = makeRunHost('remote-agent-2');
  domain.attachRunHost(host1);
  t.after(() => runCleanupSteps([
    () => domain.attachRunHost(null),
    () => host1.dispose(),
    () => host2.dispose(),
  ]));

  const wireDispatchFor = (deviceId: string, runHost: ReturnType<typeof createRemoteAgentHost>) => {
    const dispatch = createDelegationDispatch({
      dispatchDelegationPorts: domain.inbound.dispatchDelegationPorts as unknown as Record<string, unknown>,
      isControllerAuthorized: domain.inbound.isControllerAuthorized,
      providerShareAccess: domain.inbound.providerShareAccess,
      remoteAgentHandler: domain.inbound.createRemoteAgentHandler(runHost),
      deviceName: deviceId,
      shareOwnerKey,
      isCurrent: () => state.current,
      isRemoteControlEnabled: () => state.remoteControlEnabled,
    });
    const ownerClient = relay.spawnClient(deviceId);
    const unbind = dispatch.wireInboundDispatch(ownerClient);
    t.after(() => runCleanupSteps([
      () => unbind(),
      () => dispatch.dropAllControllers(ownerClient, 'shutdown', []),
      () => dispatch.setRemoteAgentHandler(null),
      () => dispatch.setProviderShareAccess(null),
    ]));
    return { ownerClient };
  };

  assert.equal(await domain.start(), true, 'owner domain with real D8 delegation factory must start');

  const detachHoldSync = attachDelegationHoldSync({
    boundaries,
    isHeld: () => state.held,
    settled: () => domain.service.current()?.settled(),
    syncOnHold: () => domain.syncGeneration(),
    syncOnUnhold: () => domain.syncAccess(),
  });
  t.after(detachHoldSync);

  const { ownerClient: ownerClient1 } = wireDispatchFor(OWNER_DEVICE, host1);
  const { ownerClient: ownerClient2 } = wireDispatchFor(`${OWNER_DEVICE}-2`, host2);
  await waitUntil(() => ownerClient1.getStatus() === 'online' && ownerClient2.getStatus() === 'online', 'both owner clients online');

  async function grantOnHandle(
    handle: NonNullable<ReturnType<typeof domain.currentDelegation>>,
    sessionId: string,
    cleanupEpoch = 1,
  ) {
    return handle.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_DELEG_ID,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId,
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: state.delegGeneration,
      cleanupEpoch,
      fastPolicy: { group: PROVIDER_DELEG, revision: 1, allowFast: false },
    }, { current() {}, check() {}, signal: handle.signal });
  }

  async function revokeOnHandle(
    handle: NonNullable<ReturnType<typeof domain.currentDelegation>>,
    sessionId: string,
  ) {
    return handle.lease.delegation.delegate(DELEG_OWNER_DEVICE, {
      op: 'delegate',
      action: 'revoke',
      shareId: SHARE_DELEG_ID,
      memberId: MEMBER_DELEG,
      guestDeviceId: DELEG_GUEST_DEVICE,
      sessionId,
      providerId: PROVIDER_DELEG,
      model: 'codex-deleg',
      generation: state.delegGeneration,
    }, { current() {}, check() {}, signal: handle.signal });
  }

  return {
    dir,
    state,
    domain,
    host1,
    host2,
    fakeMaker,
    connectGuest: (deviceId: string, shareId: string, memberId: string, hostDevice = OWNER_DEVICE) =>
      connectDelegationGuest(relay, { deviceId, shareId, memberId, hostDevice }),
    connectNormal: (deviceId = NORMAL_DEVICE, targetDevice = OWNER_DEVICE) =>
      connectDelegationNormal(relay, { deviceId, targetDevice }),
    openPayload: (opts: { sessionId: string; agentKind: string; providerId: string; model: string }) =>
      buildDelegationOpenPayload(dir, opts),
    grantOnHandle,
    revokeOnHandle,
    writerInstances: () => writerInstances,
    serviceCloseCalls: () => serviceCloseCalls,
    writerCloseCalls: () => writerCloseCalls,
    clearCalls: (handle: NonNullable<ReturnType<typeof domain.currentDelegation>>) => clearCounts.get(handle.delegation) ?? 0,
    allClearCalls: () => createdDelegations.map(d => clearCounts.get(d) ?? 0),
    emitBoundary: () => { for (const fn of [...boundaries]) fn(); },
    emitRelay: () => { for (const fn of [...relayListeners]) fn(); },
  };
}

test('joint domain + real delegation factory: transient identity dip self-aborts old handle without resurrection, blocks old lease writes, and rebuilds exactly one handle', async context => {
  const t = lifoCleanup(context);
  const h = await createJointDomainDelegationHarness(t);
  const ports = h.domain.inbound.dispatchDelegationPorts;
  assert.equal(h.writerInstances(), 1);
  assert.equal(h.state.delegationFactoryBuilds, 1);

  const d1 = h.domain.currentDelegation()!;
  assert.ok(d1);
  assert.equal(h.state.delegationFactoryBuilds, 1);

  await h.grantOnHandle(d1, 'joint-dip-1');
  assert.equal(h.state.originWrites, 1);
  assert.equal(h.state.receiveWrites, 1);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER)?.shareId, SHARE_DELEG_ID);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);

  h.state.ownerScopeOverride = '';
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  assert.equal(d1.signal.aborted, true);
  assert.equal(d1.port.signal.aborted, true);

  h.state.ownerScopeOverride = null;
  assert.equal(d1.signal.aborted, true);
  assert.equal(d1.port.signal.aborted, true);
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  assert.deepEqual(d1.port.leases(), []);
  assert.equal(d1.port.locallyProven?.(DELEG_PEER), false);

  const originBeforeStaleWrite = h.state.originWrites;
  const receiveBeforeStaleWrite = h.state.receiveWrites;
  const suppressBeforeStaleWrite = h.state.suppressWrites;
  await assert.rejects(() => h.grantOnHandle(d1, 'joint-dip-stale-1'));
  await assert.rejects(() => d1.port.prepareAvailability!(STANDBY_PEER));
  assert.equal(h.state.originWrites, originBeforeStaleWrite);
  assert.equal(h.state.receiveWrites, receiveBeforeStaleWrite);
  assert.equal(h.state.suppressWrites, suppressBeforeStaleWrite);

  const d2 = h.domain.currentDelegation()!;
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(d2.signal.aborted, false);
  assert.equal(h.state.delegationFactoryBuilds, 2);
  assert.equal(h.domain.currentDelegation(), d2);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(h.state.delegationFactoryBuilds, 2);

  await assert.rejects(() => h.grantOnHandle(d1, 'joint-dip-stale-2'));
  assert.equal(h.state.originWrites, originBeforeStaleWrite);
  assert.equal(h.state.receiveWrites, receiveBeforeStaleWrite);

  await h.grantOnHandle(d2, 'joint-dip-2');
  assert.equal(h.state.originWrites, originBeforeStaleWrite + 1);
  assert.equal(h.state.receiveWrites, receiveBeforeStaleWrite + 1);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER)?.shareId, SHARE_DELEG_ID);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);
  assert.equal(h.writerInstances(), 1);
});

test('joint domain + real delegation factory: hold, stop draining, and handover draining never rebuild delegation handle and block old lease writes', async context => {
  const t = lifoCleanup(context);
  const h = await createJointDomainDelegationHarness(t);
  const ports = h.domain.inbound.dispatchDelegationPorts;
  const d1 = h.domain.currentDelegation()!;
  await h.grantOnHandle(d1, 'joint-hold-pre');
  assert.equal(h.state.delegationFactoryBuilds, 1);

  h.state.held = true;
  h.state.holdGeneration++;
  h.emitBoundary();

  assert.equal(h.domain.currentDelegation(), d1);
  assert.equal(ports.delegatedProviderShareLeases().length, 1);
  assert.equal(h.state.delegationFactoryBuilds, 1);
  const writesBeforeHold = { o: h.state.originWrites, r: h.state.receiveWrites, s: h.state.suppressWrites };
  await assert.rejects(() => h.grantOnHandle(d1, 'joint-hold-write-blocked'));
  assert.deepEqual({ o: h.state.originWrites, r: h.state.receiveWrites, s: h.state.suppressWrites }, writesBeforeHold);

  h.state.ownerScopeOverride = '';
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  h.state.ownerScopeOverride = null;
  assert.equal(d1.signal.aborted, true);

  assert.equal(h.domain.currentDelegation(), null, 'must not rebuild self-aborted handle while held');
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  await h.domain.syncAccess();
  await h.domain.syncGeneration();
  assert.equal(h.domain.currentDelegation(), null);
  assert.equal(h.state.delegationFactoryBuilds, 1);

  h.state.held = false;
  h.emitBoundary();
  assert.equal(await h.domain.service.current()!.refresh(), true);
  const d2 = h.domain.currentDelegation()!;
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(h.state.delegationFactoryBuilds, 2);
  assert.equal(h.domain.currentDelegation(), d2);
  assert.equal(h.state.delegationFactoryBuilds, 2);

  await h.grantOnHandle(d2, 'joint-stop-pre');
  let releaseStopDrain!: () => void;
  h.state.listGate = () => new Promise<void>(resolve => { releaseStopDrain = resolve; });
  const pendingRefreshForStop = h.domain.service.current()!.refresh();
  await waitUntil(() => typeof releaseStopDrain === 'function', 'stop drain gate entered');

  const stopping = h.domain.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d2.signal.aborted, true);
  assert.equal(h.domain.currentDelegation(), null, 'must not rebuild delegation handle during stop() draining');
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(h.state.delegationFactoryBuilds, 2);
  const writesBeforeStop = { o: h.state.originWrites, r: h.state.receiveWrites };
  await assert.rejects(() => h.grantOnHandle(d2, 'joint-stop-stale'));
  assert.deepEqual({ o: h.state.originWrites, r: h.state.receiveWrites }, writesBeforeStop);

  h.state.listGate = null;
  releaseStopDrain();
  await pendingRefreshForStop.catch(() => {});
  assert.equal(await stopping, true);
  assert.equal(h.domain.currentDelegation(), null);
  assert.equal(h.state.delegationFactoryBuilds, 2);

  assert.equal(await h.domain.start(), true);
  const d3 = h.domain.currentDelegation()!;
  assert.ok(d3);
  assert.notEqual(d3, d2);
  assert.equal(h.state.delegationFactoryBuilds, 3);

  await h.grantOnHandle(d3, 'joint-handover-pre');
  let releaseHandoverDrain!: () => void;
  h.state.listGate = () => new Promise<void>(resolve => { releaseHandoverDrain = resolve; });
  const pendingRefreshForHandover = h.domain.service.current()!.refresh();
  await waitUntil(() => typeof releaseHandoverDrain === 'function', 'handover drain gate entered');

  const handingOver = h.domain.handover({ confirmRetired: () => true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(d3.signal.aborted, true);
  assert.equal(h.domain.currentDelegation(), null, 'must not rebuild delegation handle during handover() draining');
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(h.state.delegationFactoryBuilds, 3);
  const writesBeforeHandover = { o: h.state.originWrites, r: h.state.receiveWrites };
  await assert.rejects(() => h.grantOnHandle(d3, 'joint-handover-stale'));
  assert.deepEqual({ o: h.state.originWrites, r: h.state.receiveWrites }, writesBeforeHandover);

  h.state.listGate = null;
  releaseHandoverDrain();
  await pendingRefreshForHandover.catch(() => {});
  assert.equal(await handingOver, true);
  const d4 = h.domain.currentDelegation()!;
  assert.ok(d4);
  assert.notEqual(d4, d3);
  assert.equal(h.state.delegationFactoryBuilds, 4);
  assert.equal(h.domain.currentDelegation(), d4);
  assert.equal(h.state.delegationFactoryBuilds, 4);
});

test('joint domain + real delegation factory: revocation cleanup retry and mid-flight host swaps terminate stale guests without cross-generation leak or affecting normal peers', async context => {
  const t = lifoCleanup(context);
  const h = await createJointDomainDelegationHarness(t);
  const ports = h.domain.inbound.dispatchDelegationPorts;
  const d1 = h.domain.currentDelegation()!;
  await h.grantOnHandle(d1, 'joint-rev-deleg-1');
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEG_PEER)?.shareId, SHARE_DELEG_ID);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), true);

  const normal1 = await h.connectNormal(NORMAL_DEVICE, OWNER_DEVICE);
  const normal2 = await h.connectNormal(NORMAL_DEVICE_2, `${OWNER_DEVICE}-2`);
  const normalReq1 = h.openPayload({
    sessionId: 'joint-normal-h1',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  const normalReq2 = h.openPayload({
    sessionId: 'joint-normal-h2',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal1.client.invoke(normal1.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalReq1] })).ok, true);
  assert.equal((await normal2.client.invoke(normal2.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalReq2] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'both normal same-account peers running');
  const normalRun1 = h.fakeMaker.runs[0]!;
  const normalRun2 = h.fakeMaker.runs[1]!;

  h.fakeMaker.setCompletePluginMcpHandshake(true);
  const guest1 = await h.connectGuest(GUEST_DEV_A, SHARE_PLUGIN_ID, MEMBER_A, OWNER_DEVICE);
  const guestReq1 = h.openPayload({
    sessionId: 'joint-guest-h1-retry',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guest1.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq1] })).ok, true);
  await answerPluginMcpHandshake(guest1.client, guest1.target, guestReq1.runId, 3);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'guest1 plugin run started on host1');
  const guestRun1 = h.fakeMaker.runs[2]!;
  assert.equal((await guest1.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: guestReq1.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hi-h1' }] } }],
  })).ok, true);
  await pollUntil(guest1.invoke, guestReq1.runId, [/reply:1/]);
  assert.equal(
    guestRun1.closed,
    false,
    `guestRun1 must be open before syncGeneration; warnings=${JSON.stringify(h.state.warnings)} active=${JSON.stringify(h.host1.activeControllers())}`,
  );
  const rotatedBeforeRevoke = await h.domain.syncGeneration();
  assert.equal(rotatedBeforeRevoke, false, 'syncGeneration before revoke must not rotate');
  assert.equal(guestRun1.closed, false, 'guestRun1 must stay open after syncGeneration');

  let failHost1 = true;
  let holdHost1: (() => void) | null = null;
  let holdHost1Mode: 'none' | 'fail' | 'succeed' = 'none';
  const wrappedHost1 = createDelegationHostRunProxy(h.host1, async () => {
    if (holdHost1Mode !== 'none') {
      await new Promise<void>(resolve => { holdHost1 = resolve; });
      const mode = holdHost1Mode;
      holdHost1Mode = 'none';
      if (mode === 'fail') throw new Error('host1-swap-fail');
      return h.host1.revalidateModelAccess();
    }
    if (failHost1) throw new Error('host1-transient-fail');
    return h.host1.revalidateModelAccess();
  });
  h.domain.attachRunHost(wrappedHost1);

  h.state.guestPluginOffered = false;
  h.state.delegProofActive = false;
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
  const firstFail = await h.domain.syncAccess();
  assert.equal(firstFail.ok, false);
  assert.equal(firstFail.pending, true);
  assert.equal(h.domain.cleanupState().pending, true);
  assert.equal(guestRun1.closed, false);

  await waitUntil(
    () => h.domain.cleanupState().pending && !h.domain.cleanupState().retryScheduled && h.domain.cleanupState().failures >= 2,
    'bounded retry budget exhausts under persistent host1 failure',
  );
  assert.equal(guestRun1.closed, false, 'revoked guest remains active while failure persists through retry exhaustion');

  failHost1 = false;
  const retriggered = await h.domain.syncAccess();
  assert.equal(retriggered.ok, true);
  assert.equal(retriggered.pending, false);
  await waitUntil(() => guestRun1.closed, 're-trigger after retry exhaustion terminates revoked guest1 on host1');
  await waitUntil(() => !h.domain.cleanupState().pending, 're-trigger clears pending state');
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEG_PEER), false);
  assert.equal(normalRun1.closed, false);
  assert.equal(normalRun2.closed, false);

  h.state.guestPluginOffered = true;
  const guest2 = await h.connectGuest(GUEST_DEV_B, SHARE_PLUGIN_ID, MEMBER_A, `${OWNER_DEVICE}-2`);
  const guestReq2 = h.openPayload({
    sessionId: 'joint-guest-h2-swap-fail',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guest2.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq2] })).ok, true);
  await answerPluginMcpHandshake(guest2.client, guest2.target, guestReq2.runId, 3);
  await waitUntil(() => h.fakeMaker.runs.length === 4, 'guest2 plugin run started on host2');
  const guestRun2 = h.fakeMaker.runs[3]!;
  assert.equal(h.host2.activeControllers().includes(providerShareGuestPeer(SHARE_PLUGIN_ID, MEMBER_A, GUEST_DEV_B)), true);

  holdHost1 = null;
  holdHost1Mode = 'fail';
  h.state.guestPluginOffered = false;
  const swapAfterFail = h.domain.syncAccess();
  await waitUntil(() => holdHost1 !== null, 'host1 entered failing revalidateModelAccess');
  h.domain.attachRunHost(h.host2);
  const releaseFail: () => void = holdHost1!;
  releaseFail();
  const swapFailRes = await swapAfterFail;
  assert.equal(swapFailRes.ok, true);
  assert.equal(swapFailRes.pending, false);
  assert.equal(h.domain.cleanupState().lastError, undefined, 'host1 error must not leak onto host2');
  await waitUntil(() => guestRun2.closed, 'host2 receives immediate cleanup after mid-flight swap from failing host1');
  assert.equal(normalRun1.closed, false);
  assert.equal(normalRun2.closed, false);

  h.state.guestPluginOffered = true;
  const guestReq3 = h.openPayload({
    sessionId: 'joint-guest-h2-swap-gen',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guest2.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq3] })).ok, true);
  await answerPluginMcpHandshake(guest2.client, guest2.target, guestReq3.runId, 3);
  await waitUntil(() => h.fakeMaker.runs.length === 5, 'guest3 plugin run started on host2');
  const guestRun3 = h.fakeMaker.runs[4]!;
  const guestPeer2 = providerShareGuestPeer(SHARE_PLUGIN_ID, MEMBER_A, GUEST_DEV_B);
  assert.equal(h.host2.activeControllers().includes(guestPeer2), true);

  h.domain.attachRunHost(wrappedHost1);
  holdHost1 = null;
  holdHost1Mode = 'succeed';
  h.state.policyRevision++;
  const swapAfterGenRotate = h.domain.syncGeneration();
  await waitUntil(() => holdHost1 !== null, 'host1 entered generation-rotation revalidateModelAccess');
  h.domain.attachRunHost(h.host2);
  const releaseSucceed: () => void = holdHost1!;
  releaseSucceed();
  assert.equal(await swapAfterGenRotate, true);
  assert.equal(h.domain.cleanupState().pending, false);
  await waitUntil(() => guestRun3.closed, 'host2 must still terminate stale guest3 after host1 advanced observedGenerationEpoch');
  assert.equal(h.host2.activeControllers().includes(guestPeer2), false);
  assert.equal(normalRun1.closed, false, 'normal same-account peer on host1 remains unaffected');
  assert.equal(normalRun2.closed, false, 'normal same-account peer on host2 remains unaffected');
});

test('joint domain + real delegation factory: owner relay reconnect rotates generation without ABA, lease returns strictly once, and concurrent close drains once', async context => {
  const t = lifoCleanup(context);
  const h = await createJointDomainDelegationHarness(t);
  const ports = h.domain.inbound.dispatchDelegationPorts;
  const session = h.domain.session.live()!;
  assert.ok(session);
  const rkBefore = session.runtimeKey();
  assert.ok(rkBefore);
  const writableBefore = session.captureWritable();
  writableBefore();

  const normal1 = await h.connectNormal(NORMAL_DEVICE, OWNER_DEVICE);
  const normalReq = h.openPayload({
    sessionId: 'joint-reconnect-normal',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal1.client.invoke(normal1.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'normal run started before reconnect');
  const normalRun = h.fakeMaker.runs[0]!;

  h.fakeMaker.setCompletePluginMcpHandshake(true);
  const guest1 = await h.connectGuest(GUEST_DEV_A, SHARE_PLUGIN_ID, MEMBER_A, OWNER_DEVICE);
  const guestReq1 = h.openPayload({
    sessionId: 'joint-reconnect-guest-1',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guest1.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq1] })).ok, true);
  await answerPluginMcpHandshake(guest1.client, guest1.target, guestReq1.runId, 3);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest1 started before reconnect');
  const guestRun1 = h.fakeMaker.runs[1]!;

  const d1 = h.domain.currentDelegation()!;
  assert.ok(d1);
  assert.equal(h.clearCalls(d1), 0);
  await h.grantOnHandle(d1, 'joint-return-once-1');
  assert.equal(ports.delegatedProviderShareLeases().length, 1);

  assert.equal(await h.revokeOnHandle(d1, 'joint-return-once-1'), true, 'first lease return succeeds once');
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(await h.revokeOnHandle(d1, 'joint-return-once-1'), false, 'second return of same lease is a no-op');

  await h.grantOnHandle(d1, 'joint-return-once-2');
  assert.equal(ports.delegatedProviderShareLeases().length, 1);

  h.state.online = false;
  h.emitRelay();
  assert.equal(session.runtimeKey(), null, 'relay disconnect immediately drops runtimeKey');
  assert.throws(() => writableBefore(), /Shared provider joint session expired|unavailable/i);

  h.state.online = true;
  h.emitRelay();
  await waitUntil(() => h.domain.session.live()?.runtimeKey() !== null, 'relay reconnect recovers admission');
  const rkAfter = h.domain.session.live()!.runtimeKey();
  assert.ok(rkAfter);
  assert.notEqual(rkAfter, rkBefore, 'owner relay reconnect must advance runtimeKey generation without ABA');
  assert.throws(() => writableBefore(), /Shared provider joint session expired|unavailable/i, 'pre-reconnect writable guard stays fenced after reconnect');

  assert.equal(await h.domain.syncGeneration(), true);
  await waitUntil(() => guestRun1.closed, 'stale pre-reconnect guest terminated on generation sync');
  assert.equal(normalRun.closed, false, 'normal same-account peer unaffected by share relay reconnect');

  const guestReq2 = h.openPayload({
    sessionId: 'joint-reconnect-guest-2',
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    providerId: PROVIDER_PLUGIN,
    model: 'plugin-ok',
  });
  assert.equal((await guest1.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq2] })).ok, true);
  await answerPluginMcpHandshake(guest1.client, guest1.target, guestReq2.runId, 3);
  await waitUntil(() => h.fakeMaker.runs.length === 3, 'fresh post-reconnect guest admitted');
  const guestRun2 = h.fakeMaker.runs[2]!;
  assert.equal(guestRun2.closed, false);

  const pausedPeer = providerShareGuestPeer(SHARE_PLUGIN_ID, MEMBER_PAUSED, 'paused-guest-dev');
  assert.equal(h.domain.inbound.isControllerAuthorized(pausedPeer), false);
  assert.equal(h.domain.inbound.remoteAgentHostDeps.pluginEngines!.canUse!(pausedPeer), false);
  assert.throws(
    () => h.domain.inbound.remoteAgentHostDeps.pluginEngines!.assertBudget!(PROVIDER_PLUGIN, pausedPeer),
    /REMOTE_AGENT_PROVIDER_NOT_ALLOWED/,
  );
  await assert.rejects(() => h.connectGuest('paused-guest-dev', SHARE_PLUGIN_ID, MEMBER_PAUSED, OWNER_DEVICE));
  assert.equal(h.fakeMaker.runs.length, 3, 'paused member cannot enter through real inbound entry');

  h.state.ownerScopeOverride = '';
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  h.state.ownerScopeOverride = null;
  assert.equal(d1.signal.aborted, true);
  assert.equal(h.clearCalls(d1), 1, 'self-abort clears delegation queue strictly once');
  const d2 = h.domain.currentDelegation()!;
  assert.ok(d2);
  assert.notEqual(d2, d1);
  await h.grantOnHandle(d2, 'joint-close-drain-1');
  assert.equal(ports.delegatedProviderShareLeases().length, 1);

  const [c1, c2] = await Promise.all([h.domain.close(), h.domain.close()]);
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  const c3 = await h.domain.close();
  assert.equal(c3.ok, true);

  assert.equal(h.serviceCloseCalls(), 1, 'concurrent and repeated close drains wiredService strictly once');
  assert.equal(h.writerCloseCalls(), 1, 'single writer closes strictly once');
  assert.equal(h.domain.currentDelegation(), null);
  assert.equal(h.domain.session.live(), null);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
  assert.equal(d2.signal.aborted, true);
  assert.deepEqual(h.allClearCalls(), [1, 1], 'every delegation handle clears strictly once across abort and close');
  await waitUntil(() => guestRun2.closed, 'close drain terminates active guest run');
  assert.equal(normalRun.closed, false, 'normal same-account peer remains unaffected after share domain close');
});

test('joint domain + real delegation factory wiring: enter-hold and unhold events each auto-trigger cleanup and sync without manual sync calls', async context => {
  const t = lifoCleanup(context);
  const h = await createJointDomainDelegationHarness(t);
  let revalidateCalls = 0;
  h.domain.attachRunHost(createDelegationHostRunProxy(h.host1, () => {
    revalidateCalls++;
    return h.host1.revalidateModelAccess();
  }));

  const d1 = h.domain.currentDelegation()!;
  await h.grantOnHandle(d1, 'joint-event-hold-1');

  const normal = await h.connectNormal(NORMAL_DEVICE, OWNER_DEVICE);
  const normalReq = h.openPayload({
    sessionId: 'joint-event-hold-normal',
    agentKind: 'claude-code',
    providerId: PROVIDER_NORMAL,
    model: 'model-normal',
  });
  assert.equal((await normal.client.invoke(normal.target, { channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 1, 'normal peer running before hold');
  const normalRun = h.fakeMaker.runs[0]!;

  const guest = await h.connectGuest(GUEST_DEV_A, SHARE_BUILTIN_ID, MEMBER_A, OWNER_DEVICE);
  const guestReq = h.openPayload({
    sessionId: 'joint-event-hold-guest',
    agentKind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    model: 'model-allowed',
  });
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [guestReq] })).ok, true);
  await waitUntil(() => h.fakeMaker.runs.length === 2, 'guest running before hold');
  const guestRun = h.fakeMaker.runs[1]!;

  revalidateCalls = 0;
  h.state.held = true;
  h.state.holdGeneration++;
  h.emitBoundary();

  await waitUntil(() => guestRun.closed, 'enter-hold event alone aborts running guest without manual syncGeneration');
  await waitUntil(() => revalidateCalls >= 1, 'enter-hold event alone triggers cleanup revalidation');
  await waitUntil(() => !h.domain.cleanupState().pending, 'enter-hold cleanup settled');
  assert.equal(normalRun.closed, false, 'normal peer stays alive during hold');
  assert.equal(h.domain.inbound.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);

  h.state.ownerScopeOverride = '';
  assert.equal(d1.port.guestAccess(DELEG_PEER), null);
  h.state.ownerScopeOverride = null;
  assert.equal(d1.signal.aborted, true);
  assert.equal(h.domain.currentDelegation(), null, 'self-aborted delegation must not rebuild during hold');
  const buildsBeforeUnhold = h.state.delegationFactoryBuilds;
  assert.equal(buildsBeforeUnhold, 1);

  revalidateCalls = 0;
  h.state.held = false;
  h.emitBoundary();

  await waitUntil(() => revalidateCalls >= 1, 'unhold event alone triggers syncAccess without manual sync call');
  await waitUntil(() => !h.domain.cleanupState().pending, 'unhold cleanup settled');
  await waitUntil(
    () => h.state.delegationFactoryBuilds === buildsBeforeUnhold + 1,
    'unhold event alone rebuilds delegation handle without lazy currentDelegation call',
  );
  assert.notEqual(h.domain.currentDelegation(), null, 'rebuilt delegation handle is live after unhold');
  assert.equal(h.state.delegationFactoryBuilds, buildsBeforeUnhold + 1, 'reading currentDelegation reuses event-rebuilt handle');
  await waitUntil(() => h.domain.service.guests!.admission.state().phase === 'ready', 'unhold recovers guest admission');
  assert.equal(normalRun.closed, false, 'normal peer stays alive after unhold');
});
