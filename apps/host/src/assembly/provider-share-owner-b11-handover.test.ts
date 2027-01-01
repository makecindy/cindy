import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  REMOTE_AGENT_CHANNEL,
  isProviderSharePeer,
  providerShareGuestPeer,
  type ProviderShareOwned,
} from '@cindy/device-link';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  ownerScopedUserDataPath,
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
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  OWNER_DOMAIN_PARITY_ENDPOINT,
  attachHoldLifecycleSync,
  buildRemoteOpenPayload,
  connectOwnerDomainGuest,
  connectOwnerDomainNormal,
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
import {
  createHostShareGuestRuntime,
  type HostShareGuestJournalSources,
  type HostShareGuestRuntimeSources,
} from './provider-share-guest-runtime.js';
import { createHostProviderShareOwnerAccess, type HostShareOwnerAccessScope } from './provider-share-owner-access.js';
import { createHostShareOwnerDomain } from './provider-share-owner-domain.js';
import { createHostProviderShareOwnerInbound } from './provider-share-owner-inbound.js';
import type { BoundGuests } from './provider-share-wiring.js';
import { createHostShareWriter, shareDeliveryScope } from './provider-share-writer.js';

const J1 = '2026-12-26T00:00:00.000Z';
const J2 = '2026-12-26T01:00:00.000Z';
const PROVIDER_BUILTIN = 'provider-b11-rehearsal-builtin';
const PROVIDER_NORMAL = 'provider-b11-rehearsal-normal';
const SHARE_ID = 'share-b11-rehearsal-1';
const MEMBER_A = 'member-alice';
const MEMBER_B = 'member-bob';
const OWNER_DEVICE = 'b11-owner-pc';
const NORMAL_DEVICE = 'b11-normal-pc';

function digest(value: string, size: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, size);
}

function pausePoint() {
  const reached = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    held: held.promise,
    hit: reached.resolve,
    release: held.resolve,
  };
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function setupEnv(t: TestContext) {
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-owner-b11-handover-')));
  configureUserDataDir(profileDir);
  t.after(() => {
    fs.rmSync(profileDir, { recursive: true, force: true });
  });
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
  });
  const ownedShares: ProviderShareOwned[] = [{
    shareId: SHARE_ID,
    providerId: PROVIDER_BUILTIN,
    providerLabel: 'B11 Rehearsal Share',
    hostDeviceId: OWNER_DEVICE,
    createdAt: J1,
    requests: [],
    members: [
      { memberId: MEMBER_A, displayName: 'Alice', avatarUrl: null, region: 'global', status: 'active', joinedAt: J1 },
      { memberId: MEMBER_B, displayName: 'Bob', avatarUrl: null, region: 'global', status: 'active', joinedAt: J1 },
    ],
  }];
  t.mock.method(hostOutbound, 'outboundFetch', async (url: string, request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    if (url.endsWith('/received')) return Response.json({ shares: [] });
    if (request.method && request.method !== 'GET') throw new Error(`Unexpected fetch ${url}`);
    return Response.json({ shares: structuredClone(ownedShares) });
  });
  const relay = await createOwnerDomainRelay(t);
  return { profileDir, relay, ownedShares };
}

interface OwnerRehearsalOptions {
  readonly profileDir: string;
  readonly relay: Awaited<ReturnType<typeof createOwnerDomainRelay>>;
  readonly owner: string;
  readonly groupRelayForget?: (deviceId: string, relayKey: string) => Promise<void>;
}

async function createOwnerRehearsalNode(t: TestContext, opts: OwnerRehearsalOptions) {
  const { profileDir, relay, owner } = opts;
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
    warnings: [] as string[],
    purgedTranscripts: [] as Array<{ hostSessionIds: string[]; nativeIds: string[] }>,
    onPurgeTranscripts: null as ((hostSessionIds: readonly string[], nativeIds: readonly string[]) => Promise<void> | void) | null,
    onUsageTransact: null as (() => Promise<void>) | null,
  };

  const shareOwnerKey = () => `cloud:${owner}`;
  const ownerDeviceId = () => OWNER_DEVICE;
  const fakeMaker = createOwnerDomainFakeMaker({ inputPerTurn: 10, outputPerTurn: 5 });
  const boundaries = new Set<() => void>();
  const relayListeners = new Set<() => void>();

  const models = createRemoteModelAccessStore({
    filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
    scopeKey: shareOwnerKey,
  });
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], undefined, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], MEMBER_A, () => {});
  await models.set(PROVIDER_BUILTIN, ['model-allowed'], MEMBER_B, () => {});
  await models.set(PROVIDER_NORMAL, ['model-normal'], undefined, () => {});

  const lease = {
    profile: profileDir,
    assertCurrent() { if (!state.current) throw new Error('Host owner authority lost'); },
    assertDeliveryCurrent() { if (!state.current) throw new Error('Host owner delivery authority lost'); },
  };
  const serverApi = createHostServerApi({
    token: () => `synthetic-token:${owner}`,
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
  const lifecycle = {
    userDataDir: profileDir,
    connected: () => state.connected,
    onBoundary: (listener: () => void) => { boundaries.add(listener); return () => boundaries.delete(listener); },
    onMembershipChange: () => () => {},
    lists,
    owned: {
      profileHoldGeneration: () => state.holdGeneration,
      selfDeviceId: ownerDeviceId,
      remoteControlEnabled: () => state.remoteControlEnabled,
      providerRemote: (id: string) => id === PROVIDER_BUILTIN,
    },
    directory: {
      revocation: () => null,
      read: async () => { throw new Error('unexpected directory read'); },
    },
  };
  const relayPort = {
    online: () => state.online,
    onChanged: (listener: () => void) => { relayListeners.add(listener); return () => relayListeners.delete(listener); },
  };
  const builtinHosting = createHostBuiltinRemoteHosting({
    getMaker: () => fakeMaker.maker as never,
    readProviders: async () => [makeOwnerDomainProviderView(PROVIDER_NORMAL, ['model-normal'])],
    isRemoteProviderInvocationAllowed: id => id === PROVIDER_NORMAL,
    modelAccess: () => models as never,
    piAgentHome: () => path.join(profileDir, `pi-agent-home-${owner}`),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    purge: {
      claudeTranscripts: async () => {},
      claudeArtifacts: async () => {},
      piSubagentRuns: async () => {},
    },
  });

  let remoteAgentHost!: ReturnType<typeof createRemoteAgentHost>;
  let writerInstances = 0;
  let serviceCloseCalls = 0;
  let writerCloseCalls = 0;

  const domain = createHostShareOwnerDomain({
    factories: {
      wireShares: (guests: (
        attribution: { party: ReturnType<typeof createHostShareAttribution> },
        binding: Parameters<NonNullable<Parameters<typeof wireHostShares>[1]['guests']>>[1],
      ) => BoundGuests) => {
        const wired = wireHostShares(
          {
            lifecycle,
            relay: relayPort,
            authority: { lease: () => lease, leaseProfile: () => profileDir },
          },
          {
            admission: () => lease,
            writer: input => {
              writerInstances++;
              const inner = createHostShareWriter(input);
              const wrappedTransact: typeof inner.transact = async (file, work, options) => {
                if (state.onUsageTransact) await state.onUsageTransact();
                return inner.transact(file, work, options);
              };
              const wrappedClose = () => {
                writerCloseCalls++;
                return inner.close();
              };
              return { ...inner, transact: wrappedTransact, close: wrappedClose };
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
            vault: createOwnerDomainVaultConfig({ owner, ownerDevice: OWNER_DEVICE }),
            deliveryScope: shareDeliveryScope,
            partyGrant: createHostPartyUsageGrant,
          },
        );
        return {
          ...wired,
          close: () => {
            serviceCloseCalls++;
            return wired.close();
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
      }) => createHostShareGuestRuntime({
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
        pluginRemoteUse: {
          isOfferedToGuests: () => false,
          isModelTurnedOff: () => false,
        },
        builtin: builtinHosting,
        guestHosting: { getMaker: () => fakeMaker.maker as never },
        ...(opts.groupRelayForget ? {
          startGuestHosted: input => fakeMaker.maker.startHostedAgentSession(input.kind, {
            sessionId: input.hostSessionId,
            providerId: input.options.providerId,
            model: input.options.model,
          }),
        } : {}),
      }),
    },
    sources: {
      ownerScope: shareOwnerKey,
      ownerDeviceId,
      models,
      policyRevision: () => state.policyRevision,
      modelAvailable: (_providerId, model) => model !== 'model-unavailable',
      buildAccessInput({ active, lifecycle: accessLifecycle, ownerScope }): HostShareOwnerAccessScope {
        return {
          lifecycle: accessLifecycle,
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
          providerAllowed: id => id === PROVIDER_BUILTIN,
          readProviders: async () => [makeOwnerDomainProviderView(PROVIDER_BUILTIN, ['model-allowed'])],
          modelAvailable: (_id, model) => model !== 'model-unavailable',
          reshares: {
            read: readProviderShareReshares,
            sync: syncProviderShareReshare,
            prune: pruneProviderShareReshares,
            abortRuns: (match, key) => remoteAgentHost.abortReshare(match, key),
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
      warn: msg => { state.warnings.push(msg); },
    },
    cleanup: { maxRetries: 2, retryDelayMs: 5 },
  });

  const runsRoot = path.join(profileDir, 'remote-agent');
  remoteAgentHost = createRemoteAgentHost({
    checkHostedReserve: builtinHosting.checkHostedReserve,
    ...domain.inbound.remoteAgentHostDeps,
    purgeHostedTranscripts: async (hostSessionIds, nativeIds) => {
      state.purgedTranscripts.push({ hostSessionIds: [...hostSessionIds], nativeIds: [...nativeIds] });
      await state.onPurgeTranscripts?.(hostSessionIds, nativeIds);
    },
    ...(opts.groupRelayForget ? {
      groupRelay: {
        plan: async () => null,
        noteStartFailure: () => {},
        forget: opts.groupRelayForget,
      } as never,
    } : {}),
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    controllerTrust: controller => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    captureOwner: () => ({ owner: shareOwnerKey() }),
    isOwnerCurrent: () => state.current,
    runsRoot,
    log: { info: () => {}, warn: (m: string, meta?: unknown) => { state.warnings.push(`host:${m}:${JSON.stringify(meta)}`); }, debug: () => {} },
  });
  domain.attachRunHost(remoteAgentHost);
  const remoteAgentHandler = domain.inbound.createRemoteAgentHandler(remoteAgentHost);

  const dispatch = createOwnerDomainDispatch({
    dispatchDelegationPorts: domain.inbound.dispatchDelegationPorts as unknown as Record<string, unknown>,
    isControllerAuthorized: domain.inbound.isControllerAuthorized,
    providerShareAccess: domain.inbound.providerShareAccess,
    remoteAgentHandler,
    ownerDevice: OWNER_DEVICE,
    shareOwnerKey,
    isCurrent: () => state.current,
    isRemoteControlEnabled: () => state.remoteControlEnabled,
  });
  const detachHoldSync = attachHoldLifecycleSync({
    subscribe: listener => { boundaries.add(listener); return () => boundaries.delete(listener); },
    isHeld: () => state.held,
    settled: () => domain.service.current()?.settled(),
    syncOnHold: () => domain.syncGeneration(),
    syncOnUnhold: () => domain.syncAccess(),
  });
  const ownerClient = relay.spawnClient(OWNER_DEVICE);
  const unbind = dispatch.wireInboundDispatch(ownerClient);

  let tornDown = false;
  async function teardown() {
    if (tornDown) return;
    tornDown = true;
    await runCleanupSteps([
      () => detachHoldSync(),
      () => unbind(),
      () => dispatch.dropAllControllers(ownerClient, 'shutdown', []),
      () => ownerClient.stop(),
      () => dispatch.setRemoteAgentHandler(null),
      () => dispatch.setProviderShareAccess(null),
      () => domain.attachRunHost(null),
      () => remoteAgentHost.dispose(),
      () => domain.close(),
    ]);
  }
  t.after(teardown);

  await waitUntil(() => ownerClient.getStatus() === 'online', 'owner client online');

  const openPayload = (opts2: { sessionId: string; providerId: string; model: string }) =>
    buildRemoteOpenPayload(profileDir, { ...opts2, agentKind: 'claude-code' });
  const connectGuest = (deviceId: string, memberId: string) =>
    connectOwnerDomainGuest(relay, { deviceId, shareId: SHARE_ID, memberId, ownerDevice: OWNER_DEVICE });
  const connectNormal = () =>
    connectOwnerDomainNormal(relay, { normalDevice: NORMAL_DEVICE, ownerDevice: OWNER_DEVICE });

  async function runGuestTurn(deviceId: string, memberId: string, sessionId: string) {
    const guest = await connectGuest(deviceId, memberId);
    const req = openPayload({ sessionId, providerId: PROVIDER_BUILTIN, model: 'model-allowed' });
    const countBefore = fakeMaker.runs.length;
    assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] })).ok, true);
    await waitUntil(() => fakeMaker.runs.length === countBefore + 1, `guest run ${sessionId} started`);
    const run = fakeMaker.runs[countBefore]!;
    assert.equal((await guest.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: sessionId }] } }],
    })).ok, true);
    await pollUntil(guest.invoke, req.runId, [/reply:1/], { throwOnTimeout: true });
    assert.equal((await guest.invoke({
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
    })).ok, true);
    await waitUntil(() => run.closed, `guest run ${sessionId} closed`);
    await domain.service.guests!.settled();
    return { guest, run };
  }

  const indexFile = path.join(runsRoot, 'guest-sessions.json');
  function readGuestIndex(): Record<string, { controller: string; hostSessionIds?: string[]; nativeIds?: string[]; forgetPending?: string[]; relayDevices?: string[] }> {
    if (!fs.existsSync(indexFile)) return {};
    return JSON.parse(fs.readFileSync(indexFile, 'utf8')) as Record<string, {
      controller: string;
      hostSessionIds?: string[];
      nativeIds?: string[];
      forgetPending?: string[];
      relayDevices?: string[];
    }>;
  }

  return {
    owner,
    state,
    runsRoot,
    indexFile,
    readGuestIndex,
    domain,
    remoteAgentHost,
    remoteAgentHandler,
    fakeMaker,
    openPayload,
    connectGuest,
    connectNormal,
    runGuestTurn,
    teardown,
    writerInstances: () => writerInstances,
    serviceCloseCalls: () => serviceCloseCalls,
    writerCloseCalls: () => writerCloseCalls,
    emitBoundary: () => { for (const fn of [...boundaries]) fn(); },
  };
}

test('real owner domain + B11 guard-rejected requeue + member-rejoin strict guest-index cleanup preserves absorbed record on recovery', async context => {
  const t = lifoCleanup(context);
  const env = await setupEnv(t);
  const owner = `b11-requeue-${randomUUID().slice(0, 8)}`;
  commitVolatileAppSession('cloud', owner, true);
  const node = await createOwnerRehearsalNode(t, { profileDir: env.profileDir, relay: env.relay, owner });
  assert.equal(await node.domain.start(), true);
  assert.equal(node.domain.service.guests!.admission.state().phase, 'ready');

  const guestADev1 = 'b11-guest-a-1';
  const guestADev2 = 'b11-guest-a-2';
  const guestADev3 = 'b11-guest-a-3';
  const guestBDev1 = 'b11-guest-b-1';
  const guestAPeer1 = providerShareGuestPeer(SHARE_ID, MEMBER_A, guestADev1);
  const guestAPeer2 = providerShareGuestPeer(SHARE_ID, MEMBER_A, guestADev2);
  const guestAPeer3 = providerShareGuestPeer(SHARE_ID, MEMBER_A, guestADev3);
  const guestBPeer1 = providerShareGuestPeer(SHARE_ID, MEMBER_B, guestBDev1);

  await node.runGuestTurn(guestADev1, MEMBER_A, 'sess-a-1');
  await node.runGuestTurn(guestBDev1, MEMBER_B, 'sess-b-1');
  await waitUntil(() => {
    const controllers = Object.values(node.readGuestIndex()).map(row => row.controller);
    return controllers.includes(guestAPeer1) && controllers.includes(guestBPeer1);
  }, 'initial guest-sessions.json populated for A1 and B1');

  const memberBDirs = ['workspaces', 'attachments', 'guest-homes'].map(kind =>
    path.join(node.runsRoot, kind, digest(guestBPeer1, 16)));
  for (const dir of memberBDirs) fs.mkdirSync(dir, { recursive: true });

  const holdWrite1 = pausePoint();
  const transcriptsReached = pausePoint();
  let stage: 'idle' | 'hold-first' | 'watch-lost' | 'done' = 'idle';
  let writesWhileHeld = 0;
  const origWriteFile = fsp.writeFile.bind(fsp);
  t.mock.method(fsp, 'writeFile', async (target: Parameters<typeof fsp.writeFile>[0], ...rest: unknown[]) => {
    const isIdx = String(target).startsWith(node.indexFile + '.');
    if (isIdx && stage === 'hold-first') {
      stage = 'watch-lost';
      holdWrite1.hit();
      await holdWrite1.held;
    } else if (isIdx && stage === 'watch-lost' && node.state.held) {
      writesWhileHeld++;
    }
    return (origWriteFile as (...args: unknown[]) => Promise<void>)(target, ...rest);
  });

  const guestA2 = await node.connectGuest(guestADev2, MEMBER_A);
  const guestA3 = await node.connectGuest(guestADev3, MEMBER_A);

  const reqA3 = node.openPayload({ sessionId: 'sess-a-3', providerId: PROVIDER_BUILTIN, model: 'model-allowed' });
  const runsBeforeA3 = node.fakeMaker.runs.length;
  assert.equal((await guestA3.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [reqA3] })).ok, true);
  await waitUntil(() => node.fakeMaker.runs.length === runsBeforeA3 + 1, 'guest A3 live run started');
  const runA3 = node.fakeMaker.runs[runsBeforeA3]!;
  await waitUntil(() => {
    const row = Object.values(node.readGuestIndex()).find(r => r.controller === guestAPeer3);
    return !!row && (row.nativeIds?.length ?? 0) > 0;
  }, 'guest A3 initial index written before holdWrite1');

  stage = 'hold-first';
  const reqA2 = node.openPayload({ sessionId: 'sess-a-2', providerId: PROVIDER_BUILTIN, model: 'model-allowed' });
  const openA2 = guestA2.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [reqA2] });
  await holdWrite1.reached;

  env.ownedShares[0]!.members[1]!.joinedAt = J2;
  node.state.onPurgeTranscripts = async () => {
    transcriptsReached.hit();
  };
  const failedRefresh = node.domain.service.current()!.refresh();
  await transcriptsReached.reached;
  await flushAsync();

  const absorbedNativeId = 'req-a3-absorbed-under-hold';
  runA3.setRequestSessionId(absorbedNativeId);
  await flushAsync();

  node.state.held = true;
  holdWrite1.release();
  assert.equal(await failedRefresh, false);
  assert.equal((await openA2).ok, true);
  await flushAsync();

  const diskAfterHoldReject = fs.readFileSync(node.indexFile, 'utf8');
  const parsedAfterReject = JSON.parse(diskAfterHoldReject) as Record<string, { controller: string; nativeIds?: string[] }>;
  const controllersAfterReject = Object.values(parsedAfterReject).map(row => row.controller).sort();
  const a3BeforeRecovery = Object.values(parsedAfterReject).find(row => row.controller === guestAPeer3);
  assert.equal(writesWhileHeld, 0, 'guard-rejected write must not trigger any unguarded flush while held');
  assert.deepEqual(
    controllersAfterReject,
    [guestAPeer1, guestAPeer2, guestAPeer3, guestBPeer1].sort(),
    'B1 must remain unpurged on disk while held',
  );
  assert.equal(
    a3BeforeRecovery?.nativeIds?.includes(absorbedNativeId) ?? false,
    false,
    'absorbed A3 requestSessionId batch must stay off disk while held',
  );
  assert.equal(node.domain.service.current()!.reconciled(), false);
  assert.notEqual(node.domain.service.guests!.admission.state().phase, 'ready');

  stage = 'done';
  node.state.onPurgeTranscripts = null;
  node.state.held = false;
  node.state.holdGeneration++;
  node.emitBoundary();
  assert.equal(await node.domain.service.current()!.refresh(), true);
  assert.equal(node.domain.service.guests!.admission.state().phase, 'ready');

  const afterRecoveryIndex = node.readGuestIndex();
  const controllersAfterRecovery = Object.values(afterRecoveryIndex).map(row => row.controller).sort();
  assert.deepEqual(
    controllersAfterRecovery,
    [guestAPeer1, guestAPeer2, guestAPeer3].sort(),
    'recovery must purge rejoined B1 and persist the previously absorbed A3 record without loss',
  );
  const a3Record = Object.values(afterRecoveryIndex).find(row => row.controller === guestAPeer3);
  assert.equal(
    a3Record?.nativeIds?.includes(absorbedNativeId) ?? false,
    true,
    'absorbed A3 requestSessionId record must survive recovery',
  );
  for (const dir of memberBDirs) {
    assert.equal(fs.existsSync(dir), false, `member B directory ${dir} must be purged on recovery`);
  }
  assert.equal(
    node.domain.service.usage.reader().listPendingMemberCleanup(`cloud:${owner}`, OWNER_DEVICE).length,
    0,
    'member B pending cleanup must be acknowledged in B6 usage ledger after strict purge succeeds',
  );
  assert.equal(
    node.state.purgedTranscripts.some(entry => entry.hostSessionIds.length > 0 && entry.nativeIds.length > 0),
    true,
    'strict cleanup must forward B1 hostSessionIds and nativeIds to purgeHostedTranscripts',
  );

  await node.runGuestTurn('b11-guest-b-rejoined', MEMBER_B, 'sess-b-after-rejoin');
  assert.deepEqual(
    readRecordedTurns(node.domain.service.writer.usageFile, SHARE_ID, MEMBER_B),
    { turns: 2, tokens: 30 },
  );
});

test('real owner domain + createRemoteAgentHandler.purgeControllers enforces write guard and keeps non-strict forgetPending unmutated on mid-flight hold', async context => {
  const t = lifoCleanup(context);
  const env = await setupEnv(t);
  const owner = `b11-handler-purge-${randomUUID().slice(0, 8)}`;
  commitVolatileAppSession('cloud', owner, true);
  const forgets: string[] = [];
  const node = await createOwnerRehearsalNode(t, {
    profileDir: env.profileDir,
    relay: env.relay,
    owner,
  });
  assert.equal(await node.domain.start(), true);

  const guestBDev = 'b11-handler-guest-b';
  const guestBPeer = providerShareGuestPeer(SHARE_ID, MEMBER_B, guestBDev);
  await node.runGuestTurn(guestBDev, MEMBER_B, 'sess-handler-b');
  await waitUntil(() => Object.values(node.readGuestIndex()).some(r => r.controller === guestBPeer), 'guest B indexed');

  await node.teardown();

  const raw = JSON.parse(fs.readFileSync(node.indexFile, 'utf8')) as Record<string, Record<string, unknown>>;
  const [guestBDigest, guestBEntry] = Object.entries(raw).find(([, entry]) => entry.controller === guestBPeer)!;
  guestBEntry.relayDevices = ['relay-dev-1'];
  fs.writeFileSync(node.indexFile, JSON.stringify(raw));

  const node2 = await createOwnerRehearsalNode(t, {
    profileDir: env.profileDir,
    relay: env.relay,
    owner,
    groupRelayForget: async deviceId => { forgets.push(deviceId); },
  });
  assert.equal(await node2.domain.start(), true);

  const diskBeforeHold = fs.readFileSync(node2.indexFile, 'utf8');
  node2.state.held = true;
  await assert.rejects(
    () => node2.remoteAgentHandler.purgeControllers!(peer => peer === guestBPeer, false),
    /Profile held|PRECONDITION_FAILED/,
  );
  node2.state.held = false;
  node2.state.current = false;
  await assert.rejects(
    () => node2.remoteAgentHandler.purgeControllers!(peer => peer === guestBPeer, false),
    /Host owner changed|PRECONDITION_FAILED/,
  );
  node2.state.current = true;
  assert.equal(fs.readFileSync(node2.indexFile, 'utf8'), diskBeforeHold);

  const writePaused = pausePoint();
  let armWritePause = false;
  const origWriteFile = fsp.writeFile.bind(fsp);
  t.mock.method(fsp, 'writeFile', async (target: Parameters<typeof fsp.writeFile>[0], ...rest: unknown[]) => {
    if (armWritePause && String(target).startsWith(node2.indexFile + '.')) {
      armWritePause = false;
      writePaused.hit();
      await writePaused.held;
    }
    return (origWriteFile as (...args: unknown[]) => Promise<void>)(target, ...rest);
  });

  node2.state.onPurgeTranscripts = async () => {
    throw new Error('simulated transcript purge failure');
  };
  armWritePause = true;
  const purging = node2.remoteAgentHandler.purgeControllers!(peer => peer === guestBPeer, false);
  await Promise.race([
    writePaused.reached,
    purging.then(() => { throw new Error('purgeControllers resolved before hitting index write'); }, error => { throw error; }),
  ]);
  node2.state.held = true;
  writePaused.release();
  await assert.rejects(() => purging, /Profile held|PERMISSION_DENIED/);
  await flushAsync();
  assert.equal(fs.readFileSync(node2.indexFile, 'utf8'), diskBeforeHold);
  assert.deepEqual(forgets, []);

  node2.state.onPurgeTranscripts = null;
  node2.state.held = false;
  node2.state.holdGeneration++;
  node2.emitBoundary();
  assert.equal(await node2.domain.service.current()!.refresh(), true);

  const otherGuestDev = 'b11-handler-guest-other';
  const otherGuestPeer = providerShareGuestPeer(SHARE_ID, MEMBER_A, otherGuestDev);
  await node2.runGuestTurn(otherGuestDev, MEMBER_A, 'sess-handler-other');
  await waitUntil(() => Object.values(node2.readGuestIndex()).some(r => r.controller === otherGuestPeer), 'other guest flushed index');

  const afterDisk = node2.readGuestIndex();
  assert.equal(afterDisk[guestBDigest]?.forgetPending, undefined, 'guard-rejected non-strict cleanup must not pollute in-memory forgetPending');
  assert.deepEqual(afterDisk[guestBDigest]?.relayDevices, ['relay-dev-1']);
});

test('real owner domain: expired guests across same-scope handover, stop/start fresh runtimeKey, and logout/relogin with single B6 usage writer', async context => {
  const t = lifoCleanup(context);
  const env = await setupEnv(t);
  const owner = `b11-expiry-usage-${randomUUID().slice(0, 8)}`;
  commitVolatileAppSession('cloud', owner, true);
  const node = await createOwnerRehearsalNode(t, { profileDir: env.profileDir, relay: env.relay, owner });
  assert.equal(await node.domain.start(), true);
  assert.equal(node.writerInstances(), 1);
  const usageFile = node.domain.service.writer.usageFile;

  await node.runGuestTurn('b11-exp-g1', MEMBER_A, 'exp-turn-1');
  assert.deepEqual(readRecordedTurns(usageFile, SHARE_ID, MEMBER_A), { turns: 1, tokens: 15 });

  const normal = await node.connectNormal();
  const normalReq = node.openPayload({ sessionId: 'normal-stay-alive', providerId: PROVIDER_NORMAL, model: 'model-normal' });
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] })).ok, true);
  await waitUntil(() => node.fakeMaker.runs.some(r => r.providerId === PROVIDER_NORMAL), 'normal peer started');
  const normalRun = node.fakeMaker.runs.find(r => r.providerId === PROVIDER_NORMAL)!;

  const gen1Guest = await node.connectGuest('b11-exp-g1-live', MEMBER_A);
  const gen1Req = node.openPayload({ sessionId: 'exp-gen1-live', providerId: PROVIDER_BUILTIN, model: 'model-allowed' });
  const runsBeforeGen1Live = node.fakeMaker.runs.length;
  assert.equal((await gen1Guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [gen1Req] })).ok, true);
  await waitUntil(() => node.fakeMaker.runs.length === runsBeforeGen1Live + 1, 'gen-1 live guest started');
  const gen1LiveRun = node.fakeMaker.runs[runsBeforeGen1Live]!;

  const runtimeKey1 = node.domain.session.live()!.runtimeKey();
  const stamp1 = node.domain.service.guests!.admission.view.accessStamp();
  assert.ok(runtimeKey1);
  assert.ok(stamp1);
  const gen1Exec = node.domain.inbound.remoteAgentHostDeps.captureGuestExecution!(gen1Guest.peer);
  const gen1Route = await node.domain.inbound.remoteAgentHostDeps.bindGuestProviderRoute!({
    hostSessionId: randomUUID(),
    sessionId: 'exp-gen1-live',
    controller: gen1Guest.peer,
    providerId: PROVIDER_BUILTIN,
    kind: 'claude-code',
    isCurrent: () => true,
  });
  assert.ok(gen1Route);
  assert.equal(await gen1Route.allowsModel!('model-allowed'), true);

  const usageGate = pausePoint();
  let holdUsageOnce = true;
  node.state.onUsageTransact = async () => {
    if (!holdUsageOnce) return;
    holdUsageOnce = false;
    usageGate.hit();
    await usageGate.held;
  };
  gen1Exec.recordGuestUsage(gen1Guest.peer, {
    kind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    memberKey: MEMBER_A,
    samples: [{
      model: 'model-allowed',
      turns: 1,
      inputTokens: 99,
      outputTokens: 99,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    }],
  }, 'queued-gen1-before-handover');
  await usageGate.reached;

  const genBeforeHandover = node.domain.service.writer.state().generation;
  const handoverTask = node.domain.handover({
    confirmRetired: async (round: { assertCurrent(): void }) => {
      round.assertCurrent();
      return true;
    },
  });
  await flushAsync();
  usageGate.release();
  assert.equal(await handoverTask, true);
  node.state.onUsageTransact = null;

  await waitUntil(() => gen1LiveRun.closed, 'gen-1 running guest aborted on handover');
  assert.equal(normalRun.closed, false, 'normal same-account peer must stay alive across handover');
  assert.equal(node.domain.service.writer.state().generation, genBeforeHandover + 1);
  const runtimeKey2 = node.domain.session.live()!.runtimeKey();
  const stamp2 = node.domain.service.guests!.admission.view.accessStamp();
  assert.ok(runtimeKey2 && runtimeKey2 !== runtimeKey1);
  assert.ok(stamp2 && stamp2 !== stamp1);
  assert.equal(gen1Exec.current(), false);
  assert.equal(await gen1Route.allowsModel!('model-allowed'), false);
  gen1Route.release();
  assert.throws(() => gen1Exec.recordGuestUsage(gen1Guest.peer, {
    kind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    memberKey: MEMBER_A,
    samples: [{
      model: 'model-allowed',
      turns: 1,
      inputTokens: 50,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    }],
  }, 'late-gen1-after-handover'));
  assert.deepEqual(
    readRecordedTurns(usageFile, SHARE_ID, MEMBER_A),
    { turns: 1, tokens: 15 },
    'paused and late gen-1 usage must write zero rows to single B6 ledger',
  );

  await node.runGuestTurn('b11-exp-g2', MEMBER_A, 'exp-turn-2');
  assert.deepEqual(readRecordedTurns(usageFile, SHARE_ID, MEMBER_A), { turns: 2, tokens: 30 });

  const gen2Guest = await node.connectGuest('b11-exp-g2-live', MEMBER_A);
  const gen2Req = node.openPayload({ sessionId: 'exp-gen2-live', providerId: PROVIDER_BUILTIN, model: 'model-allowed' });
  const runsBeforeGen2Live = node.fakeMaker.runs.length;
  assert.equal((await gen2Guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [gen2Req] })).ok, true);
  await waitUntil(() => node.fakeMaker.runs.length === runsBeforeGen2Live + 1, 'gen-2 live guest started');
  const gen2LiveRun = node.fakeMaker.runs[runsBeforeGen2Live]!;
  const gen2Exec = node.domain.inbound.remoteAgentHostDeps.captureGuestExecution!(gen2Guest.peer);

  assert.equal(await node.domain.stop(), true);
  await waitUntil(() => gen2LiveRun.closed, 'gen-2 running guest aborted on stop');
  assert.equal(await node.domain.start(), true);

  const runtimeKey3 = node.domain.session.live()!.runtimeKey();
  const stamp3 = node.domain.service.guests!.admission.view.accessStamp();
  assert.equal(node.domain.service.writer.state().generation, genBeforeHandover + 1, 'stop/start keeps writer generation while advancing lifecycle runtimeKey');
  assert.ok(runtimeKey3 && runtimeKey3 !== runtimeKey2);
  assert.ok(stamp3 && stamp3 !== stamp2);
  assert.equal(gen2Exec.current(), false);
  assert.throws(() => gen2Exec.recordGuestUsage(gen2Guest.peer, {
    kind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    memberKey: MEMBER_A,
    samples: [{
      model: 'model-allowed',
      turns: 1,
      inputTokens: 40,
      outputTokens: 40,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    }],
  }, 'late-gen2-after-stop-start'));
  assert.deepEqual(readRecordedTurns(usageFile, SHARE_ID, MEMBER_A), { turns: 2, tokens: 30 });

  await node.runGuestTurn('b11-exp-g3', MEMBER_A, 'exp-turn-3');
  assert.deepEqual(readRecordedTurns(usageFile, SHARE_ID, MEMBER_A), { turns: 3, tokens: 45 });
  const gen3Exec = node.domain.inbound.remoteAgentHostDeps.captureGuestExecution!(gen2Guest.peer);

  commitVolatileAppSession('signed-out', null, true);
  node.state.authenticated = false;
  node.emitBoundary();
  commitVolatileAppSession('cloud', owner, true);
  node.state.authenticated = true;
  node.emitBoundary();

  assert.equal(gen3Exec.current(), false);
  assert.throws(() => gen3Exec.recordGuestUsage(gen2Guest.peer, {
    kind: 'claude-code',
    providerId: PROVIDER_BUILTIN,
    memberKey: MEMBER_A,
    samples: [{
      model: 'model-allowed',
      turns: 1,
      inputTokens: 30,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      sdkCostUsd: 0,
    }],
  }, 'late-gen3-after-logout-relogin'));
  await assert.rejects(
    () => node.remoteAgentHandler.purgeControllers!(peer => peer === gen2Guest.peer, false),
    /PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  assert.equal(normalRun.closed, false, 'normal same-account peer must stay alive across handover and stop/start');
  await node.teardown();
  assert.equal(node.serviceCloseCalls(), 1);
  assert.equal(node.writerCloseCalls(), 1);
  assert.deepEqual(readRecordedTurns(usageFile, SHARE_ID, MEMBER_A), { turns: 3, tokens: 45 });

  const reloginNode = await createOwnerRehearsalNode(t, { profileDir: env.profileDir, relay: env.relay, owner });
  assert.equal(await reloginNode.domain.start(), true);
  assert.equal(reloginNode.writerInstances(), 1);
  assert.equal(reloginNode.domain.service.writer.usageFile, usageFile);
  await reloginNode.runGuestTurn('b11-exp-relogin', MEMBER_A, 'exp-turn-4');
  assert.deepEqual(readRecordedTurns(usageFile, SHARE_ID, MEMBER_A), { turns: 4, tokens: 60 });
});
