import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { AgentSessionHandle } from '@cindy/maker-core';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { HostBuiltinRemoteHosting } from '../remote-agent-builtin-hosting.js';
import {
  createProviderShareOwnerInboundCore,
  HOST_SHARE_DELEGATION_PORT_CLASSES,
  type OwnerInboundNormalPorts,
  type OwnerInboundRunHostControl,
  type OwnerInboundShareSession,
  type ShareDelegatedLeaseRow,
  type ShareDelegationProof,
  type ShareOwnerInboundDelegationPort,
} from './providerShareOwnerInboundCore.js';

const SHARE = 'share-alpha';
const MEMBER_A = 'member-a';
const MEMBER_B = 'member-b';
const PROVIDER = 'openai';
const PLUGIN_PROVIDER = 'plugin-engine-a';
const PEER_A = providerShareGuestPeer(SHARE, MEMBER_A, 'guest-dev-a');
const PEER_B = providerShareGuestPeer(SHARE, MEMBER_B, 'guest-dev-b');
const DELEGATED_PEER = providerShareGuestPeer('share-delegated', 'member-d', 'guest-dev-d');
const NORMAL_PEER = 'same-account-device-1';

function createHarness() {
  const state = {
    current: true,
    held: false,
    ownerGen: 1,
    writableGen: 1,
    runtimeKey: 'rk-1' as string | null,
    policyRevision: 1,
    accessRevision: 1,
    normalAuthorized: true,
    normalPluginOffered: true,
    guestPluginOffered: true,
    turnedOffModel: null as string | null,
    now: 100_000,
    liveEnabled: true,
    ownedGrants: new Map<string, { shareId: string; memberId: string; providerId: string }>([
      [PEER_A, { shareId: SHARE, memberId: MEMBER_A, providerId: PROVIDER }],
      [PEER_B, { shareId: SHARE, memberId: MEMBER_B, providerId: PLUGIN_PROVIDER }],
    ]),
    memberModels: new Map<string, Set<string>>([
      [`${PROVIDER}:${MEMBER_A}`, new Set(['gpt-5'])],
      [`${PLUGIN_PROVIDER}:${MEMBER_B}`, new Set(['plugin-model-ok'])],
    ]),
    delegatedGrants: new Map<string, { shareId: string; memberId: string; providerId: string }>(),
    delegatedTaskGrants: new Map<string, { shareId: string; memberId: string; providerId: string }>(),
    delegatedLeases: [] as ShareDelegatedLeaseRow[],
    delegatedFence: 'none' as 'none' | 'clean' | 'pending_cleanup' | 'unreadable',
    delegatedProof: null as ShareDelegationProof | null,
    delegatedDenial: null as string | null,
    ownedDenial: 'share-unknown' as string | null,
    budgetDeniedMember: null as string | null,
    ensureKnownCalls: 0,
    prepareAvailabilityCalls: 0,
    delegatedDenialThrows: false,
    remoteModelsMap: new Map<string, string[] | null>([[PROVIDER, ['gpt-5']]]),
    recordedUsage: [] as Array<{ peer: string; sample: unknown }>,
    invalidated: [] as Array<{ peer: string; sessionId: string; nonce: string }>,
    pruned: [] as string[],
    releasedRoutes: 0,
    closedHandles: 0,
    builtinStarts: 0,
    guestStarts: 0,
    pluginStarts: 0,
    forkCalls: 0,
    normalResolveCalls: 0,
    normalLimitReached: false,
    guestResolveCalls: 0,
    abortControllersLog: [] as string[][],
    purgeControllersLog: [] as Array<{ peers: string[]; requireComplete?: boolean }>,
    revalidateCalls: 0,
    abortReshareLog: [] as Array<{ peers: string[]; key: string }>,
  };

  const delegationController = new AbortController();
  const delegation: ShareOwnerInboundDelegationPort = {
    signal: delegationController.signal,
    guestAccess: peer => state.delegatedGrants.get(peer) ?? null,
    taskAccess: (peer, sessionId) => state.delegatedTaskGrants.get(`${peer}:${sessionId}`) ?? null,
    denial: () => {
      if (state.delegatedDenialThrows) throw new Error('Provider share delegation changed');
      return state.delegatedDenial;
    },
    fence: () => state.delegatedFence,
    leases: () => [...state.delegatedLeases],
    invalidate: (peer, sessionId, nonce, guard) => {
      guard.check();
      guard.current();
      state.invalidated.push({ peer, sessionId, nonce });
      state.delegatedLeases = state.delegatedLeases.filter(
        row => !(row.peer === peer && row.sessionId === sessionId && row.nonce === nonce),
      );
      if (!state.delegatedLeases.some(row => row.peer === peer)) state.delegatedGrants.delete(peer);
      state.delegatedTaskGrants.delete(`${peer}:${sessionId}`);
    },
    proof: () => state.delegatedProof,
    prepareAvailability: async () => {
      state.prepareAvailabilityCalls++;
    },
  };

  let beforeAgentNetLink: (() => Promise<void>) | null = null;
  let beforeReshareSync: (() => Promise<void>) | null = null;

  const access: ProviderShareAccessPort = {
    guestAccess: peer => state.ownedGrants.get(peer) ?? null,
    catalogGuestAccess: peer => state.ownedGrants.get(peer) ?? null,
    revision: () => state.accessRevision,
    ensureKnown: async () => {
      state.ensureKnownCalls++;
    },
    hasShares: () => state.ownedGrants.size > 0,
    denial: peer => (state.ownedGrants.has(peer) ? null : state.ownedDenial),
    remoteModels: providerId => (state.remoteModelsMap.has(providerId) ? state.remoteModelsMap.get(providerId)! : null),
    modelAllowed: (peer, providerId, model) => {
      const grant = state.ownedGrants.get(peer);
      if (!grant || grant.providerId !== providerId) return false;
      return state.memberModels.get(`${providerId}:${grant.memberId}`)?.has(model) === true;
    },
    hasExplicitModelSelection: () => true,
    refreshPluginEngine: () => {},
    insights: async (peer, req) => ({ peer, req }),
    insightsCurrent: () => true,
    agentNetLink: async (peer, req) => {
      await beforeAgentNetLink?.();
      return { peer, req };
    },
  };

  let beforeResolve: (() => Promise<void>) | null = null;
  let beforeBind: (() => Promise<void>) | null = null;
  let beforeGuestStart: (() => Promise<void>) | null = null;
  let beforePluginStart: (() => Promise<void>) | null = null;

  const makeHandle = (id: string): AgentSessionHandle => ({
    id,
    agentKind: 'claude-code',
    model: 'gpt-5',
    send: async () => {},
    steer: async () => {},
    abort: async () => {},
    close: async () => { state.closedHandles++; },
    setVendorOptions: async () => {},
    setExtraDirs: async () => {},
    setWritableDirs: async () => {},
    events: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ value: undefined as never, done: true }) }) }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver: () => {},
  });

  const makeSession = (tag: string): OwnerInboundShareSession => ({
    ownerScope: `owner-${tag}`,
    ownerDeviceId: 'owner-device',
    runtimeKey: () => state.runtimeKey,
    policyRevision: () => state.policyRevision,
    captureOwner: () => {
      const gen = state.ownerGen;
      return () => {
        if (gen !== state.ownerGen) throw new Error('owner rotated');
      };
    },
    captureWritable: () => {
      const gen = state.writableGen;
      if (state.held) throw new Error('held');
      return () => {
        if (state.held || gen !== state.writableGen) throw new Error('writable expired');
      };
    },
    access,
    guest: {
      providerAccess: {
        resolve: async (_kind, model, providerId, controller) => {
          state.guestResolveCalls++;
          await beforeResolve?.();
          const grant = state.ownedGrants.get(controller);
          if (!grant || (providerId && providerId !== grant.providerId)) return null;
          return state.memberModels.get(`${grant.providerId}:${grant.memberId}`)?.has(model) ? grant.providerId : null;
        },
        isAllowed: (providerId, controller, model) => {
          const grant = state.ownedGrants.get(controller);
          if (!grant || grant.providerId !== providerId) return false;
          return !model || state.memberModels.get(`${providerId}:${grant.memberId}`)?.has(model) === true;
        },
        models: async (_kind, providerId, controller) => {
          const grant = state.ownedGrants.get(controller);
          if (!grant || grant.providerId !== providerId) return [];
          return [...(state.memberModels.get(`${providerId}:${grant.memberId}`) ?? [])];
        },
        restricted: (providerId, controller) => state.ownedGrants.get(controller)?.providerId !== providerId,
      },
      bindGuestProviderRoute: async input => {
        if (!input.isCurrent()) return null;
        await beforeBind?.();
        return {
          routeToken: 'route-tok',
          modelIds: ['gpt-5'],
          allowsModel: async model => model === 'gpt-5',
          release: () => { state.releasedRoutes++; },
        };
      },
      captureGuestExecution: controller => ({
        current: () => state.ownedGrants.has(controller),
        recordGuestUsage: (peer, sample) => {
          state.recordedUsage.push({ peer, sample });
        },
      }),
      reshare: {
        canUse: controller => state.ownedGrants.has(controller),
        sync: async () => {
          await beforeReshareSync?.();
          return { entries: [] };
        },
        allows: () => true,
      },
    },
    pruneReshares: async (_match, check) => {
      check();
      state.pruned.push(tag);
    },
    models: {
      read: (providerId, memberId) => ({
        models: memberId ? [...(state.memberModels.get(`${providerId}:${memberId}`) ?? [])] : null,
        providerModels: null,
      }),
      allows: (providerId, model, memberId) =>
        memberId ? state.memberModels.get(`${providerId}:${memberId}`)?.has(model) === true : true,
    },
    assertPluginEngineBudget: (_providerId, memberId) => {
      if (state.budgetDeniedMember === memberId) throw new Error('[REMOTE_AGENT_BUDGET] member token limit exceeded');
    },
    delegation,
  });

  let activeSession: OwnerInboundShareSession | null = makeSession('s1');

  const builtin: HostBuiltinRemoteHosting = {
    isAgentAvailable: kind => kind === 'claude-code',
    startHosted: async input => {
      state.builtinStarts++;
      return makeHandle(`builtin-${input.hostSessionId}`);
    },
    forkHosted: async () => {
      state.forkCalls++;
      return { sessionId: 'forked-1', resumed: false } as never;
    },
    readHostedSessionProvider: () => 'provider-normal',
    bindOwnerProviderRoute: () => ({ release: () => {}, currentProvider: () => 'provider-normal', setProvider: () => {} }),
    ownerModelAllowed: () => true,
    purgeHostedTranscripts: async () => {},
    checkHostedReserve: async () => 'ok',
    providerAccess: {
      models: async () => ['normal-model'],
      restricted: () => false,
      resolve: async () => {
        state.normalResolveCalls++;
        return 'provider-normal';
      },
      isAllowed: (providerId, _controller, _model, _sessionId, purpose) => providerId === 'provider-normal' && (!state.normalLimitReached || purpose === 'text-result'),
    },
  };

  const normal: OwnerInboundNormalPorts = {
    current: () => state.current,
    assertCurrent: () => {
      if (!state.current) throw new Error('[PRECONDITION_FAILED] Host stopped');
    },
    refuseWhileHeld: () => {
      if (state.held) throw new Error('[PRECONDITION_FAILED] Profile held');
    },
    businessWriteHold: () => state.held,
    isControllerAuthorized: controller => state.current && state.normalAuthorized && controller === NORMAL_PEER,
    pluginEngines: {
      supportsHostToolsOnly: providerId => providerId === 'plugin-normal',
      isOffered: providerId => state.normalPluginOffered && providerId === 'plugin-normal',
      start: async input => {
        state.pluginStarts++;
        await beforePluginStart?.();
        return makeHandle(`plugin-${input.hostSessionId}`);
      },
    },
    pluginRemoteUse: {
      isOfferedToGuests: providerId => state.guestPluginOffered && providerId === PLUGIN_PROVIDER,
      isModelTurnedOff: (_providerId, model) => model !== undefined && model === state.turnedOffModel,
    },
    builtin,
    startGuestHosted: async input => {
      state.guestStarts++;
      await beforeGuestStart?.();
      return makeHandle(`guest-${input.hostSessionId}`);
    },
    now: () => state.now,
  };

  const inbound = createProviderShareOwnerInboundCore(() => (state.liveEnabled ? activeSession : null), normal);

  const runHostControl = (activePeers: string[]): OwnerInboundRunHostControl => ({
    revalidateModelAccess: async () => {
      state.revalidateCalls++;
    },
    abortControllers: async match => {
      state.abortControllersLog.push(activePeers.filter(match));
    },
    abortReshare: async (match, key) => {
      state.abortReshareLog.push({ peers: activePeers.filter(match), key });
    },
  });

  return {
    state,
    inbound,
    delegationController,
    makeSession,
    setSession: (next: OwnerInboundShareSession | null) => { activeSession = next; },
    setBeforeResolve: (fn: (() => Promise<void>) | null) => { beforeResolve = fn; },
    setBeforeBind: (fn: (() => Promise<void>) | null) => { beforeBind = fn; },
    setBeforeGuestStart: (fn: (() => Promise<void>) | null) => { beforeGuestStart = fn; },
    setBeforePluginStart: (fn: (() => Promise<void>) | null) => { beforePluginStart = fn; },
    setBeforeAgentNetLink: (fn: (() => Promise<void>) | null) => { beforeAgentNetLink = fn; },
    setBeforeReshareSync: (fn: (() => Promise<void>) | null) => { beforeReshareSync = fn; },
    runHostControl,
  };
}

test('R1 & R5 re-read guest access without caching and invalidate immediately on session/policy/runtimeKey change', () => {
  const h = createHarness();
  assert.equal(h.inbound.isControllerAuthorized(PEER_A), true);
  assert.equal(h.inbound.isControllerAuthorized(NORMAL_PEER), true);
  assert.equal(h.inbound.providerShareAccess.guestAccess(PEER_A)?.providerId, PROVIDER);
  assert.equal(h.inbound.providerShareAccess.catalogGuestAccess!(PEER_A)?.providerId, PROVIDER);

  const rev1 = h.inbound.providerShareAccess.revision!();
  h.state.policyRevision++;
  const rev2 = h.inbound.providerShareAccess.revision!();
  assert.ok(rev2 > rev1);

  h.state.ownedGrants.delete(PEER_A);
  assert.equal(h.inbound.isControllerAuthorized(PEER_A), false);
  assert.equal(h.inbound.providerShareAccess.guestAccess(PEER_A), null);
  assert.equal(h.inbound.isControllerAuthorized(NORMAL_PEER), true);

  h.state.liveEnabled = false;
  assert.equal(h.inbound.isControllerAuthorized(PEER_B), false);
  assert.equal(h.inbound.providerShareAccess.hasShares(), false);
  assert.equal(h.inbound.providerShareAccess.denial!(PEER_B), 'host-not-running');
  assert.equal(h.inbound.isControllerAuthorized(NORMAL_PEER), true);
});

test('R2 enforces guest plugin engine offer, member-specific model access, budget, hold, and preserves normal peers', async () => {
  const h = createHarness();
  const pe = h.inbound.remoteAgentHostDeps.pluginEngines!;
  assert.equal(pe.canUse!(PEER_B), true);
  assert.equal(pe.canUse!(PEER_A), false);
  assert.equal(pe.isOffered(PLUGIN_PROVIDER, PEER_B, 'plugin-model-ok'), true);
  assert.equal(pe.isOffered(PLUGIN_PROVIDER, PEER_B, 'plugin-model-denied'), false);
  assert.equal(pe.isOffered(PLUGIN_PROVIDER, PEER_A, 'plugin-model-ok'), false);

  h.state.turnedOffModel = 'plugin-model-ok';
  assert.equal(pe.isOffered(PLUGIN_PROVIDER, PEER_B, 'plugin-model-ok'), false);
  h.state.turnedOffModel = null;

  h.state.budgetDeniedMember = MEMBER_B;
  assert.throws(() => pe.assertBudget!(PLUGIN_PROVIDER, PEER_B), /REMOTE_AGENT_BUDGET/);
  assert.doesNotThrow(() => pe.assertBudget!('plugin-normal', NORMAL_PEER));
  h.state.budgetDeniedMember = null;

  assert.equal(pe.canUse!(NORMAL_PEER), true);
  assert.equal(pe.isOffered('plugin-normal', NORMAL_PEER, 'any'), true);
  assert.equal(pe.supportsHostToolsOnly!('plugin-normal'), true);

  h.state.held = true;
  assert.equal(pe.isOffered(PLUGIN_PROVIDER, PEER_B, 'plugin-model-ok'), false);
  assert.equal(pe.isOffered('plugin-normal', NORMAL_PEER, 'any'), false);
  await assert.rejects(
    pe.start({ guest: true, hostSessionId: 's1' } as never),
    /Profile held/,
  );
  h.state.held = false;

  h.setBeforePluginStart(async () => { h.state.runtimeKey = 'rk-2'; });
  await assert.rejects(
    pe.start({ guest: true, hostSessionId: 's2' } as never),
    /rotated/,
  );
  assert.equal(h.state.closedHandles, 1);
  h.setBeforePluginStart(null);
});

test('R3 splits providerAccess/startHosted cleanly, guards rotation & hold, and keeps normal peers unaffected', async () => {
  const h = createHarness();
  const deps = h.inbound.remoteAgentHostDeps;
  assert.equal(await deps.providerAccess!.resolve('claude-code', 'gpt-5', PROVIDER, PEER_A), PROVIDER);
  assert.equal(await deps.providerAccess!.resolve('claude-code', 'any', 'provider-normal', NORMAL_PEER), 'provider-normal');
  assert.equal(h.state.guestResolveCalls, 1);
  assert.equal(h.state.normalResolveCalls, 1);

  h.setBeforeResolve(async () => { h.state.policyRevision++; });
  assert.equal(await deps.providerAccess!.resolve('claude-code', 'gpt-5', PROVIDER, PEER_A), null);
  h.setBeforeResolve(null);

  const exec = deps.captureGuestExecution!(PEER_A);
  assert.equal(exec.current(), true);
  exec.recordGuestUsage(PEER_A, { kind: 'codex', providerId: PROVIDER, memberKey: 'local', samples: [] } as never);
  assert.equal(h.state.recordedUsage.length, 1);

  h.state.policyRevision++;
  assert.equal(exec.current(), false);
  assert.throws(
    () => exec.recordGuestUsage(PEER_A, { kind: 'codex', providerId: PROVIDER, memberKey: 'local', samples: [] } as never),
    /PERMISSION_DENIED/,
  );
  assert.equal(h.state.recordedUsage.length, 1);

  h.setBeforeBind(async () => { h.state.runtimeKey = 'rk-rotated'; });
  const bound = await deps.bindGuestProviderRoute!({
    controller: PEER_A, kind: 'codex', providerId: PROVIDER, sessionId: 's', hostSessionId: 'hs', isCurrent: () => true,
  });
  assert.equal(bound, null);
  assert.equal(h.state.releasedRoutes, 1);
  h.setBeforeBind(null);

  h.setBeforeGuestStart(async () => { h.state.held = true; });
  await assert.rejects(
    deps.startHosted({ guest: true, kind: 'claude-code', hostSessionId: 'g1', options: {} } as never),
    /rotated/,
  );
  assert.equal(h.state.closedHandles, 1);
  h.setBeforeGuestStart(null);
  h.state.held = false;

  h.state.liveEnabled = false;
  assert.equal(await deps.providerAccess!.resolve('claude-code', 'any', 'provider-normal', NORMAL_PEER), 'provider-normal');
  await deps.startHosted({ kind: 'claude-code', hostSessionId: 'n1', options: {} } as never);
  assert.equal(h.state.builtinStarts, 1);
  await deps.forkHosted!('claude-code', {} as never);
  assert.equal(h.state.forkCalls, 1);
  assert.throws(() => deps.captureGuestExecution!(PEER_A), /PRECONDITION_FAILED/);
  await assert.rejects(h.inbound.membership.pruneReshares(() => true, () => {}), /PRECONDITION_FAILED/);
});

test('once its limit is reached another computer of the account starts nothing new but still gets the text it already paid for', () => {
  const h = createHarness();
  const { isAllowed } = h.inbound.remoteAgentHostDeps.providerAccess!;
  assert.equal(isAllowed('provider-normal', NORMAL_PEER), true);
  h.state.normalLimitReached = true;
  assert.equal(isAllowed('provider-normal', NORMAL_PEER), false);
  assert.equal(isAllowed('provider-normal', NORMAL_PEER, undefined, undefined, 'text-result'), true);
});

test('R4 exposes all four delegation ports with read hold class, local proof checks, and hold-safe invalidation', () => {
  const h = createHarness();
  assert.deepEqual(h.inbound.delegationPortHoldClasses, HOST_SHARE_DELEGATION_PORT_CLASSES);
  assert.deepEqual(h.inbound.delegationPortHoldClasses, {
    delegatedProviderShareGuestAccess: 'read',
    locallyProvenProviderShareDelegation: 'read',
    delegatedProviderShareLeases: 'read',
    invalidateProviderShareDelegation: 'read',
  });

  const ports = h.inbound.dispatchDelegationPorts;
  h.state.delegatedGrants.set(DELEGATED_PEER, { shareId: 'share-delegated', memberId: 'member-d', providerId: PROVIDER });
  h.state.delegatedTaskGrants.set(`${DELEGATED_PEER}:sess-1`, { shareId: 'share-delegated', memberId: 'member-d', providerId: PROVIDER });
  h.state.delegatedLeases = [{
    peer: DELEGATED_PEER, sessionId: 'sess-1', ownerDeviceId: 'owner-origin',
    generation: 'gen-1', cleanupEpoch: 2, nonce: 'nonce-1', availability: false, standbyOnly: false,
  }];
  h.state.delegatedProof = {
    active: true, generation: 'gen-1', ownerDeviceId: 'owner-origin', expiresAt: h.state.now + 60_000, proofId: 'proof-1',
  };

  assert.equal(ports.delegatedProviderShareGuestAccess(DELEGATED_PEER)?.providerId, PROVIDER);
  assert.equal(h.inbound.isControllerAuthorized(DELEGATED_PEER), true);
  assert.equal(h.inbound.providerShareAccess.guestAccess(DELEGATED_PEER)?.providerId, PROVIDER);
  assert.equal(h.inbound.providerShareAccess.catalogGuestAccess!(DELEGATED_PEER), null);
  assert.equal(h.inbound.remoteAgentHostDeps.pluginEngines!.canUse!(DELEGATED_PEER), false);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEGATED_PEER), true);

  h.state.delegatedFence = 'pending_cleanup';
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEGATED_PEER), false);
  h.state.delegatedFence = 'none';

  h.state.delegatedProof = { ...h.state.delegatedProof, ownerDeviceId: 'wrong-owner' };
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEGATED_PEER), false);
  h.state.delegatedProof = {
    active: true, generation: 'gen-1', ownerDeviceId: 'owner-origin', expiresAt: h.state.now + 60_000, proofId: 'proof-1',
  };

  h.state.delegatedLeases[0] = { ...h.state.delegatedLeases[0]!, availability: true };
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEGATED_PEER), false);
  h.state.delegatedLeases[0] = { ...h.state.delegatedLeases[0]!, availability: false };

  const leases = ports.delegatedProviderShareLeases();
  assert.equal(leases.length, 1);
  assert.equal(leases[0]!.peer, DELEGATED_PEER);
  assert.equal(leases[0]!.lease.nonce, 'nonce-1');

  h.state.held = true;
  const heldLeases = ports.delegatedProviderShareLeases();
  assert.equal(heldLeases.length, 1);
  assert.equal(heldLeases[0]!.peer, DELEGATED_PEER);
  assert.equal(heldLeases[0]!.lease.nonce, 'nonce-1');
  ports.invalidateProviderShareDelegation(DELEGATED_PEER, 'sess-1', heldLeases[0]!.lease.nonce);
  assert.deepEqual(h.state.invalidated, [{ peer: DELEGATED_PEER, sessionId: 'sess-1', nonce: 'nonce-1' }]);
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEGATED_PEER), null);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEGATED_PEER), false);
  h.setSession(null);
  assert.deepEqual(ports.delegatedProviderShareLeases(), []);
});

test('enforceAccessChange, noteGenerationChange, and abortReshare revoke only share guests and never normal peers', async () => {
  const h = createHarness();
  const control = h.runHostControl([PEER_A, PEER_B, NORMAL_PEER]);

  assert.equal(await h.inbound.noteGenerationChange(control), false);
  assert.equal(h.state.abortControllersLog.length, 0);

  h.state.accessRevision++;
  assert.equal(await h.inbound.noteGenerationChange(control), false);
  assert.equal(h.state.abortControllersLog.length, 0);

  h.state.ownedGrants.delete(PEER_A);
  await h.inbound.enforceAccessChange(control);
  assert.deepEqual(h.state.abortControllersLog.at(-1), [PEER_A]);

  h.state.runtimeKey = 'rk-2';
  assert.equal(await h.inbound.noteGenerationChange(control), true);
  assert.deepEqual(h.state.abortControllersLog.at(-1), [PEER_A, PEER_B]);

  assert.equal(await h.inbound.noteGenerationChange(control), false);

  await h.inbound.abortReshare(control, () => true, 'reshare-key-1');
  assert.deepEqual(h.state.abortReshareLog, [{ peers: [PEER_A, PEER_B], key: 'reshare-key-1' }]);
});

test('review regressions: remoteModels preserves null, purgeControllers forwards, hold invalidates delegation with null runtimeKey, denial catches throws, and prune/reshare/agentNetLink guard post-await', async () => {
  const h = createHarness();

  assert.equal(h.inbound.providerShareAccess.remoteModels!('unrestricted-provider'), null);
  assert.deepEqual(h.inbound.providerShareAccess.remoteModels!(PROVIDER), ['gpt-5']);
  h.setSession(null);
  assert.equal(h.inbound.providerShareAccess.remoteModels!('unrestricted-provider'), null);
  h.setSession(h.makeSession('s2'));
  assert.equal(h.inbound.providerShareAccess.remoteModels!('unrestricted-provider'), null);

  const handler = h.inbound.createRemoteAgentHandler({
    handle: async () => ({ ok: true }),
    abortAll: async () => {},
    abortControllers: async () => {},
    purgeControllers: async (match: (c: string) => boolean, requireComplete?: boolean) => {
      h.state.purgeControllersLog.push({
        peers: [PEER_A, PEER_B, NORMAL_PEER].filter(match),
        requireComplete,
      });
    },
    abortReshare: async () => {},
    revalidateModelAccess: async () => {},
    activeControllers: () => [],
    limitUsage: () => ({}),
    turnRunningControllers: () => [],
  } as never);
  assert.equal(typeof handler.purgeControllers, 'function');
  await handler.purgeControllers!(peer => peer === PEER_A, true);
  assert.deepEqual(h.state.purgeControllersLog, [{ peers: [PEER_A], requireComplete: true }]);

  const insight = await h.inbound.providerShareAccess.insights!(PEER_A, { kind: 'summary' });
  assert.equal(h.inbound.providerShareAccess.insightsCurrent!(PEER_A, insight), true);
  h.state.accessRevision++;
  assert.equal(h.inbound.providerShareAccess.insightsCurrent!(PEER_A, insight), false);

  h.setBeforeAgentNetLink(async () => {
    h.state.ownedGrants.delete(PEER_A);
  });
  await assert.rejects(() => h.inbound.providerShareAccess.agentNetLink!(PEER_A, {}), /PERMISSION_DENIED/);
  h.setBeforeAgentNetLink(null);
  h.state.ownedGrants.set(PEER_A, { shareId: SHARE, memberId: MEMBER_A, providerId: PROVIDER });

  h.state.runtimeKey = null;
  h.state.held = true;
  h.inbound.dispatchDelegationPorts.invalidateProviderShareDelegation(DELEGATED_PEER, 'sess-1', 'nonce-1');
  assert.deepEqual(h.state.invalidated, [{ peer: DELEGATED_PEER, sessionId: 'sess-1', nonce: 'nonce-1' }]);

  const unknownPeer = providerShareGuestPeer(SHARE, 'member-ungranted', 'guest-dev-z');
  h.state.held = false;
  h.state.ownedDenial = 'snapshot-not-loaded';
  assert.equal(h.inbound.providerShareAccess.denial!(unknownPeer), 'snapshot-not-loaded');
  h.state.runtimeKey = 'rk-1';
  h.state.delegatedDenialThrows = true;
  assert.equal(h.inbound.providerShareAccess.denial!(unknownPeer), 'snapshot-not-loaded');
  h.state.delegatedDenialThrows = false;

  h.state.held = true;
  await assert.rejects(() => h.inbound.membership.pruneReshares(() => true, () => {}), /Profile held|PRECONDITION_FAILED/);
  h.state.held = false;

  h.setBeforeReshareSync(async () => {
    h.state.held = true;
  });
  await assert.rejects(() => h.inbound.remoteAgentHostDeps.reshare!.sync(PEER_A, [], undefined), /PERMISSION_DENIED|Profile held/);
  h.setBeforeReshareSync(null);
  h.state.held = false;
});

test('missing assertPluginEngineBudget blocks guest plugin engines without invalidating guest builtin or normal peers', async () => {
  const h = createHarness();
  const baseSession = h.makeSession('no-budget');
  const sessionWithoutBudget = {
    ...baseSession,
    assertPluginEngineBudget: undefined as never,
  };
  h.setSession(sessionWithoutBudget);
  const pluginPeer = providerShareGuestPeer('share-plugin', MEMBER_A, 'guest-dev-p');
  h.state.ownedGrants.set(pluginPeer, { shareId: 'share-plugin', memberId: MEMBER_A, providerId: PLUGIN_PROVIDER });

  assert.equal(h.inbound.isControllerAuthorized(PEER_A), true);
  assert.equal(h.inbound.isControllerAuthorized(pluginPeer), true);
  assert.equal(h.inbound.providerShareAccess.guestAccess(PEER_A)?.providerId, PROVIDER);

  const pe = h.inbound.remoteAgentHostDeps.pluginEngines!;
  assert.equal(pe.canUse!(pluginPeer), false);
  assert.equal(pe.isOffered(PLUGIN_PROVIDER, pluginPeer, 'plugin-m1'), false);
  assert.throws(() => pe.assertBudget!(PLUGIN_PROVIDER, pluginPeer), /REMOTE_AGENT_PROVIDER_NOT_ALLOWED|REMOTE_AGENT_BUDGET/);
  await assert.rejects(
    () => pe.start({
      guest: true,
      hostSessionId: 'hs-guest-plugin',
      options: { providerId: PLUGIN_PROVIDER, model: 'plugin-m1' },
    } as never),
    /REMOTE_AGENT_PROVIDER_NOT_ALLOWED|REMOTE_AGENT_BUDGET/,
  );

  assert.equal(
    await h.inbound.remoteAgentHostDeps.providerAccess!.resolve('claude-code', 'gpt-5', PROVIDER, PEER_A),
    PROVIDER,
  );
  const guestBuiltin = await h.inbound.remoteAgentHostDeps.startHosted({
    kind: 'claude-code',
    guest: true,
    hostSessionId: 'hs-guest-builtin',
    options: { providerId: PROVIDER, model: 'gpt-5' },
  } as never);
  assert.equal(guestBuiltin.id, 'guest-hs-guest-builtin');

  assert.equal(pe.canUse!(NORMAL_PEER), true);
  assert.equal(pe.isOffered('plugin-normal', NORMAL_PEER, 'plugin-m1'), true);
  assert.doesNotThrow(() => pe.assertBudget!('plugin-normal', NORMAL_PEER));
  const normalPlugin = await pe.start({
    hostSessionId: 'hs-normal-plugin',
    options: { providerId: 'plugin-normal', model: 'plugin-m1' },
  } as never);
  assert.equal(normalPlugin.id, 'plugin-hs-normal-plugin');
  const normalBuiltin = await h.inbound.remoteAgentHostDeps.startHosted({
    kind: 'claude-code',
    hostSessionId: 'hs-normal-builtin',
    options: { providerId: 'provider-normal', model: 'normal-model' },
  } as never);
  assert.equal(normalBuiltin.id, 'builtin-hs-normal-builtin');
});

test('noteGenerationChange retries after enforceAccessChange error, awaits abortControllers before rejecting, and preserves in-flight rotations', async () => {
  const h = createHarness();
  const activePeers = [PEER_A, PEER_B, NORMAL_PEER];

  assert.equal(h.inbound.isControllerAuthorized(PEER_A), true);
  h.setSession(h.makeSession('s2'));

  let abortDone = false;
  let releaseAbort!: () => void;
  const abortGate = new Promise<void>(resolve => {
    releaseAbort = resolve;
  });
  let revalidateShouldFail = true;
  let revalidateCalls = 0;
  const abortedBatches: string[][] = [];

  const flakyHost: OwnerInboundRunHostControl = {
    revalidateModelAccess: async () => {
      revalidateCalls++;
      if (revalidateShouldFail) throw new Error('revalidate boom');
    },
    abortControllers: async match => {
      const matched = activePeers.filter(match);
      if (!abortDone) await abortGate;
      abortDone = true;
      abortedBatches.push(matched);
    },
    abortReshare: async () => {},
  };

  let settled = false;
  const firstRun = h.inbound.noteGenerationChange(flakyHost).then(
    () => {
      settled = true;
      return 'resolved' as const;
    },
    error => {
      settled = true;
      return error as Error;
    },
  );
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(revalidateCalls, 1);
  assert.equal(settled, false);
  assert.equal(abortDone, false);

  releaseAbort();
  const firstOutcome = await firstRun;
  assert.equal(abortDone, true);
  assert.ok(firstOutcome instanceof Error);
  assert.match(firstOutcome.message, /revalidate boom/);
  assert.deepEqual(abortedBatches, [[PEER_A, PEER_B]]);

  revalidateShouldFail = false;
  assert.equal(await h.inbound.noteGenerationChange(flakyHost), true);
  assert.equal(revalidateCalls, 2);
  assert.deepEqual(abortedBatches, [[PEER_A, PEER_B], [PEER_A, PEER_B]]);
  assert.equal(await h.inbound.noteGenerationChange(flakyHost), false);

  h.setSession(h.makeSession('s3'));
  let releaseMidRotation!: () => void;
  const midRotationGate = new Promise<void>(resolve => {
    releaseMidRotation = resolve;
  });
  let enteredMidRotation!: () => void;
  const enteredMidRotationPromise = new Promise<void>(resolve => {
    enteredMidRotation = resolve;
  });
  let midRotationOnce = true;

  const rotatingHost: OwnerInboundRunHostControl = {
    revalidateModelAccess: async () => {
      revalidateCalls++;
    },
    abortControllers: async match => {
      abortedBatches.push(activePeers.filter(match));
      if (midRotationOnce) {
        midRotationOnce = false;
        enteredMidRotation();
        await midRotationGate;
      }
    },
    abortReshare: async () => {},
  };

  const inFlight = h.inbound.noteGenerationChange(rotatingHost);
  await enteredMidRotationPromise;
  h.setSession(h.makeSession('s4'));
  h.inbound.isControllerAuthorized(PEER_A);
  releaseMidRotation();
  assert.equal(await inFlight, true);

  assert.equal(await h.inbound.noteGenerationChange(rotatingHost), true);
  assert.equal(await h.inbound.noteGenerationChange(rotatingHost), false);
  for (const batch of abortedBatches) {
    assert.equal(batch.includes(NORMAL_PEER), false);
  }
});

test('guest pluginEngines.start and startHosted recheck assertStartupCurrent after await without rewriting error and close handle once', async () => {
  const h = createHarness();
  const pe = h.inbound.remoteAgentHostDeps.pluginEngines!;

  let pluginRevoked = false;
  const pluginRevokeError = Object.assign(
    new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] guest plugin access revoked during startup'),
    { code: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED' },
  );
  h.setBeforePluginStart(async () => {
    h.state.ownedGrants.delete(PEER_B);
    pluginRevoked = true;
  });
  await assert.rejects(
    () => pe.start({
      hostSessionId: 'guest-plugin-revoked-during-start',
      guest: true,
      assertStartupCurrent: () => {
        if (pluginRevoked) throw pluginRevokeError;
      },
    } as never),
    error => error === pluginRevokeError,
  );
  h.setBeforePluginStart(null);
  assert.equal(h.state.closedHandles, 1);

  let builtinRevoked = false;
  const builtinRevokeError = Object.assign(
    new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] guest builtin access revoked during startup'),
    { code: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED' },
  );
  h.setBeforeGuestStart(async () => {
    h.state.ownedGrants.delete(PEER_A);
    builtinRevoked = true;
  });
  await assert.rejects(
    () => h.inbound.remoteAgentHostDeps.startHosted({
      kind: 'claude-code',
      hostSessionId: 'guest-builtin-revoked-during-start',
      guest: true,
      assertStartupCurrent: () => {
        if (builtinRevoked) throw builtinRevokeError;
      },
    } as never),
    error => error === builtinRevokeError,
  );
  h.setBeforeGuestStart(null);
  assert.equal(h.state.closedHandles, 2);
});

test('delegatedProviderShareLeases forwards read-only access, model, and deadlines without exposing secrets and prefers delegation.locallyProven', () => {
  const h = createHarness();
  const baseSession = h.makeSession('lease-meta');
  let locallyProvenResult = false;
  const leaseRow = {
    peer: DELEGATED_PEER,
    sessionId: 'sess-meta',
    ownerDeviceId: 'remote-owner-pc',
    generation: 'gen-meta',
    cleanupEpoch: 4,
    nonce: 'nonce-meta',
    availability: false,
    standbyOnly: true,
    access: Object.freeze({ shareId: 'share-deleg', memberId: MEMBER_B, providerId: 'provider-meta' }),
    model: 'codex-mini',
    wallUntil: 2_000_000,
    monoUntil: 500_000,
    standby: Object.freeze({ only: true, limit: 2, agentKind: 'codex' as const }),
  };
  h.setSession({
    ...baseSession,
    delegation: {
      ...baseSession.delegation!,
      leases: () => [leaseRow],
      locallyProven: () => locallyProvenResult,
    },
  });

  const rows = h.inbound.dispatchDelegationPorts.delegatedProviderShareLeases();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].lease.access, { shareId: 'share-deleg', memberId: MEMBER_B, providerId: 'provider-meta' });
  assert.equal(rows[0].lease.model, 'codex-mini');
  assert.equal(rows[0].lease.wallUntil, 2_000_000);
  assert.equal(rows[0].lease.monoUntil, 500_000);
  assert.equal('token' in rows[0].lease, false);
  assert.equal('proofId' in rows[0].lease, false);

  assert.equal(h.inbound.dispatchDelegationPorts.locallyProvenProviderShareDelegation(DELEGATED_PEER), false);
  locallyProvenResult = true;
  assert.equal(h.inbound.dispatchDelegationPorts.locallyProvenProviderShareDelegation(DELEGATED_PEER), true);
});

test('createRemoteAgentHandler.purgeControllers enforces write guard before, during, and after host.purgeControllers', async () => {
  const h = createHarness();
  const observed: Array<{ peers: string[]; requireComplete?: boolean; hasGuard: boolean }> = [];
  let onHostPurge: ((guard?: () => void) => Promise<void> | void) | null = null;

  const handler = h.inbound.createRemoteAgentHandler({
    handle: async () => ({ ok: true }),
    abortAll: async () => {},
    abortControllers: async () => {},
    purgeControllers: async (match: (c: string) => boolean, requireComplete?: boolean, guard?: () => void) => {
      observed.push({
        peers: [PEER_A, PEER_B, NORMAL_PEER].filter(match),
        requireComplete,
        hasGuard: typeof guard === 'function',
      });
      await onHostPurge?.(guard);
    },
    abortReshare: async () => {},
    revalidateModelAccess: async () => {},
    activeControllers: () => [],
    limitUsage: () => ({}),
    turnRunningControllers: () => [],
  } as never);

  await handler.purgeControllers!(peer => peer === PEER_A, false);
  assert.deepEqual(observed, [{ peers: [PEER_A], requireComplete: false, hasGuard: true }]);

  h.state.held = true;
  await assert.rejects(() => handler.purgeControllers!(peer => peer === PEER_A, true), /Profile held|PRECONDITION_FAILED/);
  assert.equal(observed.length, 1);
  h.state.held = false;

  h.state.current = false;
  await assert.rejects(() => handler.purgeControllers!(peer => peer === PEER_A, false), /Owner changed|PRECONDITION_FAILED/);
  assert.equal(observed.length, 1);
  h.state.current = true;

  h.setSession(null);
  await assert.rejects(() => handler.purgeControllers!(peer => peer === PEER_A, false), /PRECONDITION_FAILED/);
  assert.equal(observed.length, 1);
  h.setSession(h.makeSession('s-purge-guard'));

  let guardError: unknown = null;
  onHostPurge = guard => {
    h.state.held = true;
    try {
      guard?.();
    } catch (error) {
      guardError = error;
      throw error;
    }
  };
  await assert.rejects(() => handler.purgeControllers!(peer => peer === PEER_B, false), /Profile held|PERMISSION_DENIED/);
  assert.ok(guardError instanceof Error);
  h.state.held = false;

  onHostPurge = () => {
    h.setSession(h.makeSession('s-purge-rotated'));
  };
  await assert.rejects(() => handler.purgeControllers!(peer => peer === PEER_B, true), /PERMISSION_DENIED/);
  onHostPurge = null;
});
